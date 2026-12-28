#!/usr/bin/env node
// Publish explicit documentation paths through the object primitive; MAIN never commits a stack.
// A named spec brings the refreshed SPECS region into the same commit.
import { existsSync, lstatSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMainCheckout } from './check-coordination-branch.mjs';
import {
  settleMainMirror,
  errText,
  git,
  isAncestorRef,
  publishToMaster,
  treeReaderAt,
} from './coord-git.mjs';
import { loadCoordConfig } from './coord-config.mjs';
import { runPublishChecks } from './publish-checks.mjs';
import { movedDocFolder, splitByClass } from './main-checkout-allowlist.mjs';
import { isSpecPath, refreshedIndexText } from './build-index.mjs';
import { formatContents } from './format-transform.mjs';
import { ioFromReader, overlayIo } from './tree-io.mjs';

const INDEX_REL = 'docs/INDEX.md';

function refreshIndexForPublish({ dir, reader, changes, specPaths }) {
  const contents = Object.fromEntries(
    specPaths
      .filter((path) => changes[path] !== null)
      .map((path) => [path, changes[path].toString('utf8')]),
  );
  const formatted = formatContents(dir, { tree: reader.sha, contents });
  return refreshedIndexText(overlayIo(ioFromReader(reader), { ...changes, ...formatted }));
}

function out(dir, args) {
  return String(git(dir, args) ?? '').trim();
}

function tryOut(dir, args) {
  try {
    return out(dir, args);
  } catch {
    return '';
  }
}

// Settle only with Git's exclusive index lock and the same lossless mirror seam used by heal-main.
export function settleMainAfterPublish(dir, paths, sha, { _git = git } = {}) {
  if (!sha) return { settled: false, reason: 'no published commit' };
  try {
    return settle(dir, paths, sha, _git);
  } catch (e) {
    // The publish already succeeded; a failed probe only means MAIN stays where it was.
    return { settled: false, reason: `could not check MAIN: ${errText(e).split('\n')[0]}` };
  }
}

function settle(dir, paths, sha, _git) {
  const head = String(_git(dir, ['rev-parse', 'HEAD'])).trim();
  if (!isAncestorRef(dir, head, sha, { _git }))
    return { settled: false, reason: 'HEAD has local-only commits' };
  return settleMainMirror(dir, sha);
}

// plan 5781: the published blob can differ from the bytes read off disk (the publish formatted
// them, or merged them three-way onto a newer origin tip). Put the published bytes back on disk,
// through filters (`* text=auto`, core.autocrlf), for each path still holding exactly the bytes
// that were read, so the settle sees a blob origin has and MAIN can catch up. A path the session
// changed meanwhile is left alone. Returns the paths rewritten.
function writeBackPublished(dir, changes, sha, _git = git) {
  const written = [];
  if (!sha) return written;
  for (const [p, read] of Object.entries(changes)) {
    if (read === null) continue; // a published delete: nothing to put back
    const abs = join(dir, p);
    try {
      // Never through a symlink: the write would land wherever the link points.
      if (!lstatSync(abs).isFile()) continue;
      const now = readFileSync(abs);
      if (!now.equals(read)) continue;
      const published = Buffer.from(
        _git(dir, ['cat-file', '--filters', `--path=${p}`, `${sha}:${p}`], {
          encoding: 'buffer',
        }),
      );
      if (published.equals(now)) continue;
      writeFileSync(abs, published);
      written.push(p);
    } catch {
      // unreadable now, or absent from the published tree: leave the file as it is
    }
  }
  return written;
}

// ── append-only ledgers ───────────────────────────────────────────────────────────────────────
// A ledger is Markdown with one top-level `- ` bullet per entry, new entries at one agreed place.
// Two sessions that each add an entry therefore always clash there. After such a clash the caller's
// whole new entries are placed on origin's version; anything that is not provably just that (an
// entry changed, moved or removed, two texts for one slug, no clear place) stays a conflict.
// An entry is known by its slug; one without a slug is known by its exact text.

const ENTRY_KEY_RE = /^- (?:\d{4}-\d{2}-\d{2} )?(?:\[[^\]]+\] )?`([^`\s]+)`/;
const HEADING_RE = /^(#{1,6})\s/;
const isBlank = (line) => !line.trim();

// Blocks in file order, joined by '\n' they are the text again. An entry holds its bullet and every
// line that belongs to it; a blank, a heading and any other line are one block each. `section` is
// the chain of headings in force after the block.
function ledgerBlocks(text) {
  const lines = text.split('\n');
  const blocks = [];
  let headings = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    let type = 'text';
    let end = i;
    const heading = HEADING_RE.exec(line);
    if (isBlank(line)) type = 'blank';
    else if (heading) {
      type = 'heading';
      headings = headings.filter((h) => h.level < heading[1].length);
      headings.push({ level: heading[1].length, line });
    } else if (line.startsWith('- ')) {
      type = 'entry';
      for (let j = i + 1; j < lines.length; j++) {
        if (isBlank(lines[j])) continue; // counted only when an indented line follows
        const afterBlank = j > end + 1;
        if (afterBlank ? !/^\s/.test(lines[j]) : /^- |^#{1,6}\s/.test(lines[j])) break;
        end = j;
      }
    }
    blocks.push({
      type,
      text: lines.slice(i, end + 1).join('\n'),
      key: type === 'entry' ? (ENTRY_KEY_RE.exec(line)?.[1] ?? null) : null,
      section: headings.map((h) => h.line).join('\n'),
    });
    i = end;
  }
  return blocks;
}

// The entries `ours` adds to `base`, each with the base index it stands before; null when `ours`
// differs from `base` in any other way.
function ledgerAdditions(base, ours) {
  const additions = [];
  let at = 0;
  for (const block of ours) {
    if (at < base.length && block.text === base[at].text) at++;
    else if (block.type === 'entry') additions.push({ block, at });
    else return null;
  }
  return at === base.length ? additions : null;
}

// Where on `tip` the base position `at` is, from its nearest non-blank neighbours there; -1 when
// they are gone, doubled, reordered, split by other text or in another section.
function ledgerPosition(base, tip, at) {
  let before = at - 1;
  while (before >= 0 && base[before].type === 'blank') before--;
  let after = at;
  while (after < base.length && base[after].type === 'blank') after++;
  const locate = (block) => {
    if (!block) return { found: -1 };
    const same = (b) => b.text === block.text;
    const found = tip.findIndex(same);
    const doubled = base.filter(same).length > 1 || tip.filter(same).length > 1;
    return { found, doubled };
  };
  const above = locate(base[before]);
  const below = locate(base[after]);
  if (above.doubled || below.doubled || (above.found < 0 && below.found < 0)) return -1;
  if (above.found >= 0 && below.found >= 0) {
    if (above.found > below.found) return -1;
    const between = tip.slice(above.found + 1, below.found);
    if (between.some((b) => b.type !== 'entry' && b.type !== 'blank')) return -1;
  }
  let pos;
  if (above.found >= 0) {
    pos = above.found + 1;
    for (let gap = at - 1 - before; gap > 0 && tip[pos]?.type === 'blank'; gap--) pos++;
  } else {
    pos = below.found;
    for (let gap = after - at; gap > 0 && tip[pos - 1]?.type === 'blank'; gap--) pos--;
  }
  return (tip[pos - 1]?.section ?? '') === (base[at - 1]?.section ?? '') ? pos : -1;
}

// `tip` with the entries `ours` adds to `base`, or null when that cannot be proved safe. An entry
// whose text is already on the tip is not repeated, and one the base had is never brought back.
function placeLedgerEntries({ base, ours, tip }) {
  if (base === null || ours === null || tip === null) return null;
  const baseBlocks = ledgerBlocks(base);
  const tipBlocks = ledgerBlocks(tip);
  const additions = ledgerAdditions(baseBlocks, ledgerBlocks(ours));
  if (!additions) return null;
  const known = [...baseBlocks, ...tipBlocks].filter((b) => b.type === 'entry');
  const texts = new Set(known.map((b) => b.text));
  const keys = new Set(known.map((b) => b.key));
  const placed = [];
  for (const { block, at } of additions) {
    if (texts.has(block.text)) continue;
    if (block.key !== null && keys.has(block.key)) return null;
    const pos = ledgerPosition(baseBlocks, tipBlocks, at);
    if (pos < 0) return null;
    texts.add(block.text);
    keys.add(block.key);
    placed.push({ block, pos });
  }
  const joined = [];
  for (let i = 0; i <= tipBlocks.length; i++) {
    joined.push(...placed.filter((p) => p.pos === i).map((p) => p.block.text));
    if (i < tipBlocks.length) joined.push(tipBlocks[i].text);
  }
  return joined.join('\n');
}

// Strict UTF-8 text, or null: bytes that do not survive the round trip are never rewritten.
function strictText(buf) {
  if (!buf) return null;
  const text = buf.toString('utf8');
  return Buffer.from(text, 'utf8').equals(buf) ? text : null;
}

// ── what a publish did, in counts ─────────────────────────────────────────────────────────────

const MAX_NAMED_ENTRIES = 5; // the last line stays readable; the rest is a count
const SAFE_KEY_RE = /^[\w./:-]{1,120}$/;

// The blob git would store for these bytes at this path (its clean filters applied).
function storeBlob(dir, path, buf) {
  return String(
    git(dir, ['hash-object', '-w', '--stdin', `--path=${path}`], { input: buf }),
  ).trim();
}

function blobIdsAt(dir, commit, paths) {
  const ids = new Map();
  const listing = String(git(dir, ['ls-tree', '-z', '--full-tree', commit, '--', ...paths]) ?? '');
  for (const rec of listing.split('\0').filter(Boolean)) {
    const tab = rec.indexOf('\t');
    ids.set(rec.slice(tab + 1), rec.slice(0, tab).split(' ')[2]);
  }
  return ids;
}

function sumNumstat(text) {
  const total = { added: 0, removed: 0 };
  for (const rec of text.split(/[\0\n]/).filter(Boolean)) {
    const [added, removed] = rec.split('\t').map(Number);
    if (!Number.isInteger(added) || !Number.isInteger(removed)) return null; // a binary file
    total.added += added;
    total.removed += removed;
  }
  return total;
}

function capturedCounts(dir, pairs) {
  const total = { added: 0, removed: 0 };
  for (const [from, to] of pairs) {
    if (from === to) continue;
    const empty = () => String(git(dir, ['hash-object', '-w', '--stdin'], { input: '' })).trim();
    const args = ['diff', '--numstat', '--no-ext-diff', '--no-textconv'];
    const one = sumNumstat(String(git(dir, [...args, from ?? empty(), to ?? empty()])));
    if (!one) return null;
    total.added += one.added;
    total.removed += one.removed;
  }
  return total;
}

// `; entries: added a, b; removed c; 3 more` for the ledgers among the paths, '' for none.
function namedEntries(pairs) {
  const found = { added: [], changed: [], removed: [] };
  for (const [from, to] of pairs) {
    const entries = (text) => ledgerBlocks(text ?? '').filter((b) => b.type === 'entry');
    const [before, after] = [entries(from), entries(to)];
    const [had, has] = [before, after].map((list) => new Set(list.map((b) => b.text)));
    const gone = before.filter((b) => !has.has(b.text));
    const fresh = after.filter((b) => !had.has(b.text));
    const goneKeys = new Set(gone.map((b) => b.key).filter(Boolean));
    const changed = new Set(fresh.map((b) => b.key).filter((key) => goneKeys.has(key)));
    found.added.push(...fresh.map((b) => b.key).filter((key) => !changed.has(key)));
    found.changed.push(...changed);
    found.removed.push(...gone.map((b) => b.key).filter((key) => !changed.has(key)));
  }
  const total = Object.values(found).flat().length;
  let left = MAX_NAMED_ENTRIES;
  const parts = [];
  for (const [verb, keys] of Object.entries(found)) {
    const named = keys.filter((key) => key && SAFE_KEY_RE.test(key)).slice(0, left);
    left -= named.length;
    if (named.length) parts.push(`${verb} ${named.join(', ')}`);
  }
  const more = total - (MAX_NAMED_ENTRIES - left);
  if (more) parts.push(`${more} more`);
  return parts.length ? `; entries: ${parts.join('; ')}` : '';
}

const countText = (c) => (c ? `+${c.added} -${c.removed} lines` : 'line counts not available');
const short = (sha) => String(sha).slice(0, 9);

// Paths whose bytes on disk are no longer the ones that were read.
function pathsChangedSinceRead(dir, changes) {
  return Object.entries(changes)
    .filter(([p, read]) => {
      try {
        return read === null || !readFileSync(join(dir, p)).equals(read);
      } catch {
        return true;
      }
    })
    .map(([p]) => p)
    .filter((p) => changes[p] !== null || existsSync(join(dir, p)));
}

// Counts and, for a no-op, its reason per path: `unchanged` (the file read was the base's and
// origin's), `already-present` (origin has what was read) or `ambiguous-base` (origin is newer and
// differs from what was read, so a removal made on a newer copy cannot be told from an old file).
function reportOf({ dir, res, changes, base, ledgers, touched }) {
  const rel = Object.keys(changes);
  const report = { captured: null, published: null, entries: '', parent: null, unclear: [] };
  try {
    const atBase = blobIdsAt(dir, base, rel);
    const read = new Map(
      rel.map((p) => [p, changes[p] === null ? undefined : storeBlob(dir, p, changes[p])]),
    );
    report.captured = capturedCounts(
      dir,
      rel.map((p) => [atBase.get(p), read.get(p)]),
    );
    const named = rel.filter((p) => ledgers.includes(p));
    if (!res.noop) {
      report.parent = out(dir, ['rev-parse', `${res.sha}^`]);
      const numstat = ['diff-tree', '-r', '-z', '--numstat', '--no-renames', '--no-ext-diff'];
      report.published = sumNumstat(
        String(git(dir, [...numstat, report.parent, res.sha, '--', ...rel])),
      );
      const [from, to] = [report.parent, res.sha].map((sha) => treeReaderAt(dir, sha));
      report.entries = namedEntries(named.map((p) => [from.read(p), to.read(p)]));
      return report;
    }
    const atTip = blobIdsAt(dir, res.sha, rel);
    const from = treeReaderAt(dir, base);
    report.entries = namedEntries(
      named.map((p) => [from.read(p), changes[p] && changes[p].toString('utf8')]),
    );
    report.unclear = rel.filter(
      (p) => read.get(p) !== atTip.get(p) && (read.get(p) === atBase.get(p) || touched.includes(p)),
    );
    report.noopReason = report.unclear.length
      ? 'ambiguous-base'
      : rel.every((p) => read.get(p) === atBase.get(p))
        ? 'unchanged'
        : 'already-present';
  } catch {
    // The publish itself is settled; a count that could not be taken is reported as missing.
    if (res.noop) Object.assign(report, { noopReason: 'ambiguous-base', unclear: rel });
  }
  return report;
}

function outcomeLine({ res, rel, publishedPaths, base, report, changedSinceRead }) {
  const files = rel.join(', ');
  const held = `${countText(report.captured)} against its base ${short(base)}`;
  const later = changedSinceRead.length
    ? ` ${changedSinceRead.join(', ')} changed on disk after it was read; that later edit is not published.`
    : '';
  if (!res.noop)
    return (
      `push-master: published ${publishedPaths.join(', ')} as ${short(res.sha)} on origin/master: ` +
      `${countText(report.published)} against its parent ${short(report.parent ?? 'unknown')}${report.entries}. ` +
      `What was read from disk: ${held}.${later} Check that your own edit is among them.`
    );
  const check = ' Check that your own edit is on origin; if it is not, the file did not hold it.';
  if (report.noopReason === 'unchanged')
    return (
      `push-master: nothing to publish: ${files} held no edit when it was read ` +
      `(the same bytes as its base ${short(base)} and origin/master ${short(res.sha)}).${later}${check}`
    );
  if (report.noopReason === 'already-present')
    return (
      `push-master: nothing to publish: origin/master ${short(res.sha)} already carries ${files} ` +
      `as read from disk (${held}${report.entries}).${later}${check}`
    );
  return (
    `push-master: nothing to publish, and it is unclear whether your edit is on origin: ` +
    `${report.unclear.join(', ')} was compared with base ${short(base)} (${held}${report.entries}), but ` +
    `origin/master ${short(res.sha)} is newer and differs from what was read.${later} If you edited a newer copy, ` +
    `for example to remove a line, make that edit again on origin's current version and run the same ` +
    `command with --base ${res.sha}.${check}`
  );
}

function refuseWorktree(log) {
  log(
    'push-master: REFUSED — this is a linked worktree. A worktree branch lands through `node scripts/done-worktree.mjs <slug>`, never a hand push to master.',
  );
  return { code: 2, outcome: 'refused-worktree' };
}

function publishOutcome(res, log, what) {
  if (!res.ok) {
    log(
      `push-master: NOT published — origin/master changed the same lines of ${(res.conflict || []).join(', ')} ` +
        `since ${what} was made. Nothing was pushed. Do not write a whole copy of origin's file over the one on disk: ` +
        `it can hold lines another session has not published. Keep your own lines aside, ` +
        `undo only those in the file, let MAIN catch up (node scripts/heal-main.mjs), put them back ` +
        `and run the same command again.`,
    );
    return { code: 1, outcome: 'conflict', paths: res.conflict || [] };
  }
  return null;
}

// The transition stack mode is retired: docs publish by explicit path only.
export function pushMaster({ log = console.error } = {}) {
  log(
    'push-master: usage: node scripts/push-master.mjs <paths…> -m <message> [--base <commit>]; local commit stacks must be retained on a worktree branch',
  );
  return { code: 2, outcome: 'refused-usage' };
}

// The path-taking publish (see the header). `base` is the commit the edit was made from when that is
// newer than HEAD; it must be a commit id that origin/master contains.
export function publishPaths({
  mainDir = process.cwd(),
  paths = [],
  message,
  base: givenBase,
  log = (m) => console.error(m),
  _isMainCheckout = isMainCheckout,
  _publish = publishToMaster,
  _checks = runPublishChecks,
  _refreshIndex = refreshIndexForPublish,
  run,
  configPaths,
  ledgerPaths,
} = {}) {
  const dir = resolve(mainDir);
  if (!paths.length || !message) {
    log('push-master: usage: node scripts/push-master.mjs <paths…> -m <message> [--base <commit>]');
    return { code: 2, outcome: 'refused-usage' };
  }
  if (!_isMainCheckout(dir)) return refuseWorktree(log);
  // A detached HEAD is accepted (the base is whatever HEAD is); another branch is not.
  const branch = tryOut(dir, ['symbolic-ref', '--short', '-q', 'HEAD']);
  if (branch && branch !== 'master') {
    log(`push-master: REFUSED — the main checkout is on "${branch}", not master.`);
    return { code: 2, outcome: 'refused-branch' };
  }
  const rel = [];
  for (const raw of paths) {
    const r = relative(dir, isAbsolute(raw) ? raw : resolve(dir, raw)).replace(/\\/g, '/');
    if (!r || r === '..' || r.startsWith('../') || isAbsolute(r)) {
      log(`push-master: REFUSED — ${raw} is not inside the main checkout.`);
      return { code: 2, outcome: 'refused-usage' };
    }
    if (!rel.includes(r)) rel.push(r);
  }
  for (const path of rel) {
    const movedTo = movedDocFolder(path);
    if (!movedTo) continue;
    log(`push-master: REFUSED — ${path} is in a moved folder. Publish the file under ${movedTo}.`);
    return { code: 2, outcome: 'refused-moved-folder', paths: [path] };
  }
  const head = out(dir, ['rev-parse', 'HEAD']);
  let base = head;
  if (givenBase !== undefined) {
    // An id only: a name such as origin/master may have moved since the edit was made.
    const id = /^[0-9a-f]{7,64}$/i.test(givenBase)
      ? tryOut(dir, ['rev-parse', '--verify', '--quiet', `${givenBase}^{commit}`])
      : '';
    if (!id || !isAncestorRef(dir, id, 'origin/master')) {
      log(
        `push-master: REFUSED — --base "${givenBase}" is not the id of a commit on origin/master. ` +
          'Give the id of the commit your edit was made from, or leave --base out to compare with HEAD.',
      );
      return { code: 2, outcome: 'refused-usage' };
    }
    base = id;
  }
  const atBase = treeReaderAt(dir, base);
  const changes = {};
  for (const p of rel) {
    const abs = join(dir, p);
    if (existsSync(abs)) {
      if (!statSync(abs).isFile()) {
        log(`push-master: REFUSED — ${p} is not a file; name the files to publish.`);
        return { code: 2, outcome: 'refused-usage' };
      }
      changes[p] = readFileSync(abs);
    } else if (atBase.exists(p)) {
      changes[p] = null; // deleted on disk, tracked at the base: publish the delete
    } else {
      log(
        `push-master: REFUSED — ${p} is neither on disk nor tracked at ${base === head ? 'HEAD' : short(base)}.`,
      );
      return { code: 2, outcome: 'refused-usage' };
    }
  }
  const config = configPaths && ledgerPaths ? null : loadCoordConfig(dir);
  const { other: code } = splitByClass(rel, {
    configPaths: configPaths ?? config.mainCheckoutConfigPaths,
  });
  const ledgers = ledgerPaths ?? config.appendOnlyLedgers;
  if (code.length) {
    log(
      `push-master: REFUSED — ${code.length} non-doc path(s): ${code.join(', ')}. ` +
        'Code and data land through a plan worktree and the landing queue (cut a worktree, commit there, ' +
        '`node scripts/done-worktree.mjs <slug>`).',
    );
    return { code: 2, outcome: 'refused-code', paths: code };
  }
  // A detached mirror must have no commits absent from origin/master. Never publish against an unpublished base.
  if (!isAncestorRef(dir, head, 'origin/master')) {
    log(
      'push-master: REFUSED — HEAD has local-only commits; retain them on a worktree branch before publishing paths.',
    );
    return { code: 2, outcome: 'refused-ahead', paths: rel };
  }
  // The push table's publish checks run on the bytes about to be published, before anything is pushed.
  const { refused: checkRefusals } = _checks({ dir, paths: rel, log, captured: changes });
  if (checkRefusals.length) {
    log(
      `push-master: NOT published: the ${checkRefusals.map((r) => r.name).join(', ')} check refused ${rel.join(', ')}. ` +
        'Its lines above name each file, line and fix; fix them on disk and run the same command again. Nothing was pushed.',
    );
    return { code: 2, outcome: 'refused-check', paths: rel, checks: checkRefusals };
  }
  const specPaths = rel.filter(isSpecPath);
  let indexAdded = false;
  let indexNote = null;
  const mutate = (reader) => {
    indexAdded = false;
    indexNote = null;
    try {
      if (rel.includes(INDEX_REL) && reader.read(INDEX_REL) !== atBase.read(INDEX_REL)) {
        indexNote =
          'origin changed docs/INDEX.md since your base, so its SPECS region was not refreshed';
        return {};
      }
      const next = _refreshIndex({ dir, reader, changes, specPaths });
      if (next === null) return {};
      indexAdded = true;
      return { [INDEX_REL]: next };
    } catch (e) {
      indexNote = `its SPECS region was not refreshed (${errText(e).split('\n')[0]})`;
      return {};
    }
  };
  const refresh = specPaths.length ? mutate : null;
  const publish = (toMerge, mutateTip) =>
    _publish({
      repoDir: dir,
      changes: toMerge,
      base,
      message,
      tool: 'push-master',
      ...(mutateTip ? { mutate: mutateTip } : {}),
    });
  // The second publish after a clash in ledgers only: every attempt places the new entries on that
  // attempt's own tip, and stops as an ordinary conflict when it cannot.
  const publishLedgers = (clashed) => {
    const texts = clashed.map((p) => ({
      p,
      base: strictText(atBase.readBuffer(p)),
      ours: strictText(
        Buffer.from(
          git(dir, ['cat-file', 'blob', storeBlob(dir, p, changes[p])], { encoding: 'buffer' }),
        ),
      ),
    }));
    const others = Object.fromEntries(
      Object.entries(changes).filter(([p]) => !clashed.includes(p)),
    );
    let unplaced = [];
    try {
      return publish(others, (reader) => {
        const placed = texts.map(({ p, base: from, ours }) => [
          p,
          placeLedgerEntries({ base: from, ours, tip: strictText(reader.readBuffer(p)) }),
        ]);
        unplaced = placed.filter(([, text]) => text === null).map(([p]) => p);
        if (unplaced.length) throw new Error('ledger entries cannot be placed');
        return { ...refresh?.(reader), ...Object.fromEntries(placed) };
      });
    } catch (e) {
      if (unplaced.length) return { ok: false, conflict: unplaced };
      throw e;
    }
  };
  let res;
  let recovered = [];
  try {
    res = publish(changes, refresh);
    const clashed = res.ok ? [] : (res.conflict ?? []);
    if (clashed.length && clashed.every((p) => ledgers.includes(p) && changes[p] !== null)) {
      res = publishLedgers(clashed);
      if (res.ok) recovered = clashed;
    }
  } catch (e) {
    log(`push-master: the publish failed: ${e?.message ?? e}`);
    return { code: 1, outcome: 'publish-failed' };
  }
  const refused = publishOutcome(res, log, 'your edit');
  if (refused) return refused;
  const changedSinceRead = pathsChangedSinceRead(dir, changes);
  const report = reportOf({
    dir,
    res,
    changes,
    base,
    ledgers,
    touched: [...(res.merged ?? []), ...recovered],
  });
  const wroteBack = writeBackPublished(dir, changes, res.sha);
  const settle = settleMainAfterPublish(dir, rel, res.sha);
  const publishedPaths = indexAdded
    ? [...rel.filter((path) => path !== INDEX_REL), INDEX_REL]
    : rel;
  if (recovered.length)
    log(
      `push-master: origin/master had new text at the same place in ${recovered.join(', ')}; your new entries were placed on its version.`,
    );
  if (indexNote)
    log(
      `push-master: ${INDEX_REL}: ${indexNote}; run node scripts/build-index.mjs and publish docs/INDEX.md.`,
    );
  if (wroteBack.length)
    log(`push-master: wrote the bytes on origin/master of ${wroteBack.join(', ')} back to disk.`);
  log(
    settle.settled
      ? `push-master: MAIN fast-forwarded to ${short(res.sha)}; the tree is clean on those paths.`
      : `push-master: MAIN left as is (${settle.reason}); the files on disk stay as they are until the next pull.`,
  );
  log(outcomeLine({ res, rel, publishedPaths, base, report, changedSinceRead }));
  return {
    code: 0,
    outcome: res.noop ? 'nothing-to-publish' : 'published',
    ...(res.noop ? { noopReason: report.noopReason } : {}),
    sha: res.sha,
    base,
    captured: report.captured,
    published: report.published,
    recovered,
    changedSinceRead,
    settled: settle.settled,
    wroteBack,
    indexRefreshed: indexAdded,
  };
}

// argv: positional paths plus `-m <msg>` / `--message <msg>` / `--message=<msg>` and an optional
// `--base <commit>` / `--base=<commit>`. No argument at all is the stack mode.
export function parsePushMasterArgs(argv = []) {
  const paths = [];
  let message;
  let base;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-m' || a === '--message') message = argv[++i];
    else if (a.startsWith('--message=')) message = a.slice('--message='.length);
    else if (a === '--base') base = argv[++i] ?? '';
    else if (a.startsWith('--base=')) base = a.slice('--base='.length);
    else if (a === '--') {
      paths.push(...argv.slice(i + 1));
      break;
    } else paths.push(a);
  }
  return { paths, message, ...(base === undefined ? {} : { base }) };
}

// Exit 0: published. 1: a conflict or a failed publish. 2: refused before a publish. 3: completed
// with nothing to publish, so a caller can tell it from a published edit.
export function main(argv = process.argv.slice(2)) {
  if (!argv.length) return pushMaster().code;
  const { code, outcome } = publishPaths(parsePushMasterArgs(argv));
  return code === 0 && outcome === 'nothing-to-publish' ? 3 : code;
}

const isDirectRun = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) process.exitCode = main();
