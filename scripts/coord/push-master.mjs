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
        `since ${what} was made. Nothing was pushed; take origin's version into your edit and re-run.`,
    );
    return { code: 1, outcome: 'conflict', paths: res.conflict || [] };
  }
  return null;
}

// The transition stack mode is retired: docs publish by explicit path only.
export function pushMaster({ log = console.error } = {}) {
  log(
    'push-master: usage: node scripts/push-master.mjs <paths…> -m <message>; local commit stacks must be retained on a worktree branch',
  );
  return { code: 2, outcome: 'refused-usage' };
}

// The path-taking publish (see the header).
export function publishPaths({
  mainDir = process.cwd(),
  paths = [],
  message,
  log = (m) => console.error(m),
  _isMainCheckout = isMainCheckout,
  _publish = publishToMaster,
  _checks = runPublishChecks,
  _refreshIndex = refreshIndexForPublish,
  run,
  configPaths,
} = {}) {
  const dir = resolve(mainDir);
  if (!paths.length || !message) {
    log('push-master: usage: node scripts/push-master.mjs <paths…> -m <message>');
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
  const base = out(dir, ['rev-parse', 'HEAD']);
  const atHead = treeReaderAt(dir, base);
  const changes = {};
  for (const p of rel) {
    const abs = join(dir, p);
    if (existsSync(abs)) {
      if (!statSync(abs).isFile()) {
        log(`push-master: REFUSED — ${p} is not a file; name the files to publish.`);
        return { code: 2, outcome: 'refused-usage' };
      }
      changes[p] = readFileSync(abs);
    } else if (atHead.exists(p)) {
      changes[p] = null; // deleted on disk, tracked at HEAD: publish the delete
    } else {
      log(`push-master: REFUSED — ${p} is neither on disk nor tracked at HEAD.`);
      return { code: 2, outcome: 'refused-usage' };
    }
  }
  const { other: code } = splitByClass(rel, {
    configPaths: configPaths ?? loadCoordConfig(dir).mainCheckoutConfigPaths,
  });
  if (code.length) {
    log(
      `push-master: REFUSED — ${code.length} non-doc path(s): ${code.join(', ')}. ` +
        'Code and data land through a plan worktree and the landing queue (cut a worktree, commit there, ' +
        '`node scripts/done-worktree.mjs <slug>`).',
    );
    return { code: 2, outcome: 'refused-code', paths: code };
  }
  // A detached mirror must have no commits absent from origin/master. Never publish against an unpublished base.
  if (!isAncestorRef(dir, base, 'origin/master')) {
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
      if (rel.includes(INDEX_REL) && reader.read(INDEX_REL) !== atHead.read(INDEX_REL)) {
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
  let res;
  try {
    res = _publish({
      repoDir: dir,
      changes,
      base,
      message,
      tool: 'push-master',
      ...(specPaths.length ? { mutate } : {}),
    });
  } catch (e) {
    log(`push-master: the publish failed: ${e?.message ?? e}`);
    return { code: 1, outcome: 'publish-failed' };
  }
  const refused = publishOutcome(res, log, 'your edit');
  if (refused) return refused;
  const wroteBack = writeBackPublished(dir, changes, res.sha);
  const settle = settleMainAfterPublish(dir, rel, res.sha);
  const publishedPaths = indexAdded
    ? [...rel.filter((path) => path !== INDEX_REL), INDEX_REL]
    : rel;
  log(
    res.noop
      ? `push-master: origin/master already carries ${rel.join(', ')} — nothing to publish.`
      : `push-master: published ${publishedPaths.join(', ')} as ${String(res.sha).slice(0, 9)} on origin/master.`,
  );
  if (indexNote)
    log(
      `push-master: ${INDEX_REL}: ${indexNote}; run node scripts/build-index.mjs and publish docs/INDEX.md.`,
    );
  if (wroteBack.length)
    log(`push-master: wrote the published bytes of ${wroteBack.join(', ')} back to disk.`);
  log(
    settle.settled
      ? 'push-master: MAIN fast-forwarded to it; the tree is clean on those paths.'
      : `push-master: MAIN left as is (${settle.reason}); the published edits stay on disk until the next pull.`,
  );
  return {
    code: 0,
    outcome: res.noop ? 'nothing-to-publish' : 'published',
    sha: res.sha,
    settled: settle.settled,
    wroteBack,
    indexRefreshed: indexAdded,
  };
}

// argv: positional paths plus `-m <msg>` / `--message <msg>` / `--message=<msg>`. No argument at
// all is the stack mode.
export function parsePushMasterArgs(argv = []) {
  const paths = [];
  let message;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-m' || a === '--message') message = argv[++i];
    else if (a.startsWith('--message=')) message = a.slice('--message='.length);
    else if (a === '--') {
      paths.push(...argv.slice(i + 1));
      break;
    } else paths.push(a);
  }
  return { paths, message };
}

export function main(argv = process.argv.slice(2)) {
  if (!argv.length) return pushMaster().code;
  const { paths, message } = parsePushMasterArgs(argv);
  return publishPaths({ paths, message }).code;
}

const isDirectRun = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) process.exitCode = main();
