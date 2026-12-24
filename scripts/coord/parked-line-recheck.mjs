#!/usr/bin/env node
// scripts/coord/parked-line-recheck.mjs (plan 6868) — the parked-line re-check.
//
// A review finding that is not must-fix becomes one line in the rolling debt list at the end of a
// review round (plan 5836). Nothing used to go back to that line when a later round, or the land
// of the same subject, fixed the defect. This step goes back: it takes the subject's OWN standing
// lines, skips every line whose code did not change (a free git test, no model), gives each changed
// one to a no-tool Haiku reader, and deletes a line only when the reader says FIXED and quotes a
// code line this script finds word for word in the code it showed.
//
// It also owns the fold (computeFoldTargets): a repeat needs the same summary and a precise
// location match to a single earlier standing line of the same subject.
//
// NEVER A STOP. recheckParkedLines never throws; every failure is one line in `errors` and the
// ledger stays as it was. It is called at a review round end and as a best-effort land close-out
// extra; neither can fail because of it.
//
// Kit module: generic words only, imports `scripts/coord/**` and `node:` built-ins.

import { pathToFileURL } from 'node:url';
import { gitExec } from './child-env.mjs';
import { commitAvailable, publishToMaster, resolveMain } from './coord-git.mjs';
import { runNoToolClaudeSync } from './headless-claude.mjs';
import { parseLedger } from './infra-debt-report.mjs';
import {
  readReviewRecord,
  reviewSubjectId,
  REVIEWS_BRANCH,
  REVIEWS_REF,
} from './review-record-store.mjs';

export const LEDGER_PATH = 'docs/handoff/infra-debt.md';
const REVIEWS_TRACKING = `refs/remotes/origin/${REVIEWS_BRANCH}`;
const PLANS_TRACKING = 'refs/remotes/origin/coord/plans';

// S4: the free git test looks this many lines either side of the named line in the old file.
// Source: plan 6868 task 6 proof run, 2026-11-28 (a --dry run over 114 standing lines of 7 plans
// merged 2026-11-21 to 2026-11-28): of 27 FIXED verdicts the farthest the quoted fixing line lay
// from the named line's place in the code now was 24 lines, the farthest nearest-hunk distance was
// 11. 30 covers 24 with a margin and equals EXCERPT_LINES, so a hunk that makes a line a candidate
// is always inside the code the reader is shown. Plan body § The proof run holds the table.
export const WINDOW_LINES = 30;
// The excerpt each reader sees: this many lines either side of the named line, then and now.
// Chosen so one read stays near 6 KB of prompt; the proof run's reads cost $0.0050 each on average.
export const EXCERPT_LINES = 30;
// S9: one read waits this long (the lane-door judge's own timeoutMs, `coord.config.json`), and no
// new read starts after the step has run this long (the land's best-effort extra bound).
export const READ_TIMEOUT_MS = 60_000;
export const STEP_BUDGET_MS = 90_000;
// A quote shorter than this proves nothing (a lone brace is in every file).
const MIN_QUOTE_CHARS = 8;

// ── pure helpers ─────────────────────────────────────────────────────────────────────────────

const LINE_RX = /^- (\d{4}-\d{2}-\d{2}) \[[^\]]+\] `([^`]+)` — `([^`]+?):(\d+|\?)`:/;
const ORIGIN_RX = /Origin: plan (\S+) round-(\d+) finding `([^`]+)`/;
const SUMMARY_RX =
  /^ ([^`]+) \([^;`]+; kind [^)`]+\)\. Fix-now failed on clause \(b\): parked at review round end /;

export const normalizeReviewLedgerText = (value) =>
  String(value ?? '')
    .replace(/\s+/g, ' ')
    .replace(/`/g, "'")
    .trim();

/** One ledger line parsed, or null when it is not a review-parked line. */
export function parseParkedLine(raw) {
  const head = LINE_RX.exec(raw);
  const origin = ORIGIN_RX.exec(raw);
  if (!head || !origin) return null;
  return {
    raw,
    date: head[1],
    slug: head[2],
    file: head[3],
    line: head[4] === '?' ? null : Number(head[4]),
    subject: origin[1],
    round: Number(origin[2]),
    key: origin[3],
    hasPlanPointer: /\bPlan:/.test(raw),
    // A defect found again was folded into this line; a folded finding's wontfix pointer names it.
    folded: /Seen again in round \d+ as `/.test(raw),
    reviewedAt: /reviewed at `([0-9a-f]{7,40})`/.exec(raw)?.[1] ?? null,
  };
}

/**
 * The subject's own standing parked lines, ledger order. `beforeRound` null keeps every round (the
 * land); a number keeps rounds below it (a round end). Struck-through lines are not standing.
 */
export function ownEarlierLines(ledgerText, subject, beforeRound = null) {
  const out = [];
  for (const entry of parseLedger(ledgerText).entries) {
    if (entry.terminal) continue;
    const parsed = parseParkedLine(entry.raw);
    if (!parsed || parsed.subject !== String(subject)) continue;
    if (beforeRound !== null && parsed.round >= beforeRound) {
      out.push({ ...parsed, skip: 'round-not-earlier' });
      continue;
    }
    out.push(parsed);
  }
  return out;
}

/** Parse `git diff -U0` text into hunks `{ a, b, c, d }` (old start/count, new start/count). */
export function parseHunks(diffText) {
  const hunks = [];
  for (const m of String(diffText).matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm))
    hunks.push({
      a: Number(m[1]),
      b: m[2] === undefined ? 1 : Number(m[2]),
      c: Number(m[3]),
      d: m[4] === undefined ? 1 : Number(m[4]),
    });
  return hunks;
}

/** Does any hunk touch the window of `windowLines` either side of `line` (old numbering)? */
export function hunksOverlap(hunks, line, windowLines = WINDOW_LINES) {
  if (!hunks.length) return false;
  if (line === null || line === undefined) return true;
  const lo = line - windowLines;
  const hi = line + windowLines;
  return hunks.some((h) =>
    h.b > 0 ? h.a <= hi && h.a + h.b - 1 >= lo : h.a >= lo - 1 && h.a <= hi,
  );
}

/** Map an old line number to the new file. `exact` false means the line sat inside a hunk. */
export function mapLine(hunks, line) {
  let offset = 0;
  for (const h of [...hunks].sort((x, y) => x.a - y.a)) {
    const oldEnd = h.b > 0 ? h.a + h.b - 1 : h.a;
    if (h.b > 0 && line >= h.a && line <= oldEnd) {
      const mapped = h.d > 0 ? h.c + Math.min(line - h.a, h.d - 1) : h.c;
      return { line: Math.max(1, mapped), exact: false };
    }
    if (oldEnd < line) offset += h.d - h.b;
    else break;
  }
  return { line: Math.max(1, line + offset), exact: true };
}

/** The first JSON object in a reader reply, or null. Braces inside strings do not count. */
function firstJsonObject(text) {
  const s = String(text ?? '');
  for (let start = s.indexOf('{'); start >= 0; start = s.indexOf('{', start + 1)) {
    let depth = 0;
    let inString = false;
    for (let i = start; i < s.length; i++) {
      const ch = s[i];
      if (inString) {
        if (ch === '\\') i++;
        else if (ch === '"') inString = false;
      } else if (ch === '"') inString = true;
      else if (ch === '{') depth++;
      else if (ch === '}' && --depth === 0) {
        try {
          return JSON.parse(s.slice(start, i + 1));
        } catch {
          break;
        }
      }
    }
  }
  return null;
}

/** A reader reply as `{ verdict, quote }`; anything that is not the answer shape is CANNOT_TELL. */
export function parseReaderAnswer(text) {
  const obj = firstJsonObject(text);
  const verdict = obj && typeof obj.verdict === 'string' ? obj.verdict.trim().toUpperCase() : '';
  if (!['FIXED', 'STILL_THERE', 'CANNOT_TELL'].includes(verdict))
    return { verdict: 'CANNOT_TELL', quote: '' };
  return { verdict, quote: typeof obj.quote === 'string' ? obj.quote : '' };
}

/**
 * S5: the quote is one line, long enough to mean something, and sits word for word in the excerpt of
 * the code now. With `thenText` (the whole file as it was, never only its excerpt) it must also be
 * absent from the code then: a line that already stood anywhere in that file cannot show the fix.
 */
export function quoteFound(quote, excerptText, thenText = '') {
  const q = String(quote ?? '').trim();
  if (q.length < MIN_QUOTE_CHARS || /[\r\n]/.test(q)) return false;
  const has = (text) =>
    String(text ?? '')
      .split(/\r?\n/)
      .some((line) => line.includes(q));
  return has(excerptText) && !has(thenText);
}

/** The ledger text without the given exact lines; `removed` lists the lines that were present. */
export function dropLines(text, rawLines) {
  const drop = new Set(rawLines);
  const removed = [];
  const kept = [];
  for (const line of text.split('\n')) {
    if (drop.has(line)) removed.push(line);
    else kept.push(line);
  }
  return { text: kept.join('\n'), removed };
}

function numbered(text, from, to) {
  const lines = String(text).split('\n');
  const out = [];
  for (let n = Math.max(1, from); n <= Math.min(lines.length, to); n++)
    out.push(`${n}: ${lines[n - 1]}`);
  return out.join('\n');
}

function excerpt(text, center) {
  if (center === null)
    return { text: numbered(text, 1, EXCERPT_LINES * 2), from: 1, to: EXCERPT_LINES * 2 };
  const from = Math.max(1, center - EXCERPT_LINES);
  const to = center + EXCERPT_LINES;
  return { text: numbered(text, from, to), from, to };
}

// S1: the reader's system prompt, as written in the plan.
export const READER_SYSTEM_PROMPT =
  'You check whether one code-review finding still holds. You get the finding, the code around the line ' +
  'it named when it was written, and the same place in the code now. Answer with one JSON object and ' +
  'nothing else: {"verdict": "FIXED" | "STILL_THERE" | "CANNOT_TELL", "quote": "<one line copied exactly ' +
  'from the code now>"}. Say FIXED only when the code now plainly no longer has the defect the finding ' +
  'describes, and quote the line that shows it. When the finding names more than one defect, say FIXED ' +
  'only when all of them are gone. When the code the finding is about is no longer in the code you were ' +
  'shown, say CANNOT_TELL.';

/** The user prompt for one read; `then`/`now` are `{ rev, path, text, from, to }`. */
export function buildReaderPrompt(line, then, now, { moved = false, renamedFrom = null } = {}) {
  const parts = [`Finding (ledger line):\n${line.raw}`, ''];
  parts.push(
    `Code then (${then.path} at ${then.rev.slice(0, 12)}, lines ${then.from}-${then.to}):`,
    then.text,
    '',
  );
  const where = renamedFrom ? `${now.path}, renamed from ${renamedFrom}` : now.path;
  parts.push(`Code now (${where} at ${now.rev.slice(0, 12)}, lines ${now.from}-${now.to}):`);
  if (moved)
    parts.push(
      'Note: the named line itself was changed or removed, so this is the nearest surviving place.',
    );
  parts.push(now.text);
  return parts.join('\n');
}

// ── git and model seams (defaults) ───────────────────────────────────────────────────────────

const gitText = (mainDir, args) => String(gitExec(mainDir, args));

function defaultSeams(mainDir) {
  const revExists = new Map(); // asked several times per line, and in a partial clone each is a fetch
  return {
    fetchFn() {
      gitText(mainDir, [
        'fetch',
        '--quiet',
        '--no-tags',
        'origin',
        '+refs/heads/master:refs/remotes/origin/master',
      ]);
      gitText(mainDir, ['fetch', '--quiet', 'origin', `+${REVIEWS_REF}:${REVIEWS_TRACKING}`]);
      // The cite check reads open plans from this ref: fetch it before judging.
      try {
        gitText(mainDir, [
          'fetch',
          '--quiet',
          'origin',
          `+refs/heads/coord/plans:${PLANS_TRACKING}`,
        ]);
      } catch (e) {
        // No plans ref anywhere: the cite check fails closed on its own. A ref we hold but cannot
        // refresh is stale, and judging against it is the fault this fetch exists to stop.
        let held = true;
        try {
          gitText(mainDir, ['rev-parse', '--verify', '--quiet', PLANS_TRACKING]);
        } catch {
          held = false;
        }
        if (held) throw e;
      }
    },
    readLedgerFn: () => gitText(mainDir, ['show', `origin/master:${LEDGER_PATH}`]),
    // Every stored version of the subject's review record, newest first: `{ round, tip, fixedKeys }`.
    readHistoryFn(subjectId) {
      const path = `records/${subjectId}/review.json`;
      const commits = gitText(mainDir, ['log', '--format=%H', REVIEWS_TRACKING, '--', path])
        .split('\n')
        .filter(Boolean);
      const versions = [];
      for (const commit of commits) {
        let rec;
        try {
          rec = JSON.parse(gitText(mainDir, ['show', `${commit}:${path}`]));
        } catch {
          continue;
        }
        versions.push({
          round: rec.round ?? null,
          tip: rec.tip ?? null,
          fixedKeys: (rec.findings ?? [])
            .filter((f) => f?.disposition?.type === 'fixed')
            .map((f) => f.key),
        });
      }
      return versions;
    },
    // `git diff --name-status -M`: Map of old path to status and optional rename destination.
    nameStatusFn(anchor, current) {
      const map = new Map();
      const fields = gitText(mainDir, [
        'diff',
        '--name-status',
        '-z',
        '--no-relative',
        '-M',
        anchor,
        current,
        '--',
      ]).split('\0');
      for (let i = 0; i < fields.length - 1; ) {
        const status = fields[i++][0];
        const path = fields[i++];
        if (status === 'R') map.set(path, { status, to: fields[i++] });
        else if (status !== 'A') map.set(path, { status });
      }
      return map;
    },
    hunksFn(anchor, current, oldPath, newPath) {
      const paths = newPath && newPath !== oldPath ? [oldPath, newPath] : [oldPath];
      return parseHunks(
        gitText(mainDir, [
          '--literal-pathspecs',
          'diff',
          '-U0',
          '-M',
          '--no-relative',
          '--text',
          '--no-ext-diff',
          '--no-textconv',
          '--no-color',
          anchor,
          current,
          '--',
          ...paths,
        ]),
      );
    },
    showFn(rev, path) {
      try {
        return gitText(mainDir, ['show', `${rev}:${path}`]);
      } catch {
        return null;
      }
    },
    revExistsFn(rev) {
      if (!revExists.has(rev)) revExists.set(rev, commitAvailable(mainDir, rev));
      return revExists.get(rev);
    },
    readerFn: (prompt) =>
      runNoToolClaudeSync(prompt, {
        systemPrompt: READER_SYSTEM_PROMPT,
        model: 'haiku',
        timeoutMs: READ_TIMEOUT_MS,
      }),
    // S5: the slugs cited by an open plan's body (plans ref) or by the runbooks, pipeline doc, wiki
    // and project handbook on master. Returns a Set of the slugs found.
    citeFn(slugs) {
      const cited = new Set();
      if (!slugs.length) return cited;
      const patterns = slugs.flatMap((s) => ['-e', s]);
      const grep = (ref, paths) => {
        try {
          return gitText(mainDir, ['grep', '-F', '-o', ...patterns, ref, '--', ...paths]);
        } catch (e) {
          if (e?.status === 1) return ''; // no match
          throw e;
        }
      };
      const hits = (out, ref) =>
        out
          .split('\n')
          .filter(Boolean)
          .map((row) => {
            const rest = row.slice(ref.length + 1);
            const cut = rest.indexOf(':');
            return { path: rest.slice(0, cut), slug: rest.slice(cut + 1) };
          });
      for (const hit of hits(grep(PLANS_TRACKING, ['records/']), PLANS_TRACKING)) {
        if (cited.has(hit.slug)) continue;
        try {
          const rec = JSON.parse(gitText(mainDir, ['show', `${PLANS_TRACKING}:${hit.path}`]));
          if (rec.statusFolder !== 'archive') cited.add(hit.slug);
        } catch {
          cited.add(hit.slug); // cannot tell whether the plan is open: leave the line
        }
      }
      for (const hit of hits(
        grep('origin/master', ['docs/runbooks/', 'docs/PIPELINE.md', 'wiki/', 'CLAUDE.md']), // dangling-ok: the source project's pipeline spec, searched only where it exists
        'origin/master',
      ))
        cited.add(hit.slug);
      return cited;
    },
    publishFn: (opts) => publishToMaster({ repoDir: mainDir, ...opts }),
  };
}

// ── where a line's code is now ───────────────────────────────────────────────────────────────

// A cache of one diff per (anchor, current) pair, shared by the re-check and the fold.
function makeLocator(seams) {
  const tables = new Map();
  const hunkCache = new Map();
  return function locate(line, anchor, current) {
    const pair = `${anchor}..${current}`;
    if (!tables.has(pair)) tables.set(pair, seams.nameStatusFn(anchor, current));
    const entry = tables.get(pair).get(line.file);
    if (!entry) return { status: 'unchanged', path: line.file, hunks: [], mapped: line.line };
    if (entry.status === 'D') return { status: 'deleted', path: line.file, hunks: [] };
    const path = entry.status === 'R' ? entry.to : line.file;
    const cacheKey = `${pair}\0${line.file}`;
    if (!hunkCache.has(cacheKey))
      hunkCache.set(cacheKey, seams.hunksFn(anchor, current, line.file, path));
    const hunks = hunkCache.get(cacheKey);
    const mapped = line.line === null ? null : mapLine(hunks, line.line);
    return {
      status: hunksOverlap(hunks, line.line) ? 'changed' : 'unchanged',
      path,
      renamedFrom: path === line.file ? null : line.file,
      hunks,
      mapped: mapped?.line ?? null,
      exact: mapped?.exact ?? true,
      typeChanged: entry.status === 'T',
    };
  };
}

// The commit a line's numbers belong to: the one the line itself names (`reviewed at`), when it is in
// the clone; else the newest stored record of its round.
function anchorTipOf(line, history, seams) {
  if (line.reviewedAt && seams.revExistsFn(line.reviewedAt)) return line.reviewedAt;
  return history.find((v) => v.round === line.round && v.tip)?.tip ?? null;
}

/**
 * Match one earlier standing line with the same original summary and a precise location within
 * the corridor. Returns a Map key -> `{ date, slug, raw }` for revalidation at publication.
 * A git fault lets the caller fall back to separate lines.
 */
export function computeFoldTargets({
  mainDir,
  subject,
  round,
  tip,
  findings,
  ledgerText = null,
  windowLines = WINDOW_LINES,
  ...overrides
}) {
  const targets = new Map();
  if (!tip || !findings?.length) return targets;
  const seams = { ...defaultSeams(mainDir), ...overrides };
  const ledger = ledgerText ?? (seams.fetchFn(), seams.readLedgerFn());
  const standing = ownEarlierLines(ledger, subject, round).flatMap((line) => {
    if (line.skip) return [];
    const summary = normalizeReviewLedgerText(SUMMARY_RX.exec(line.raw.replace(LINE_RX, ''))?.[1]);
    return summary ? [{ ...line, summary }] : [];
  });
  const isEligibleLine = (line) =>
    !line.hasPlanPointer && Number.isSafeInteger(line.line) && line.line >= 1;
  if (!standing.some(isEligibleLine) || !seams.revExistsFn(tip)) return targets;
  const history = standing.some((line) => isEligibleLine(line) && !line.reviewedAt)
    ? seams.readHistoryFn(reviewSubjectId(subject) ?? String(subject))
    : [];
  const locate = makeLocator(seams);
  const blobs = new Map();
  const codeAt = (rev, file, line) => {
    const key = `${rev}:${file}`;
    if (!blobs.has(key)) {
      const code = seams.showFn(rev, file);
      blobs.set(key, code && !code.includes('\0') ? code.replace(/\n$/, '').split('\n') : []);
    }
    return blobs.get(key)[line - 1];
  };
  for (const finding of findings) {
    const summary = normalizeReviewLedgerText(finding.summary);
    if (!summary || !Number.isSafeInteger(finding.line) || finding.line < 1 || !finding.file)
      continue;
    const candidates = standing.filter(
      (line) => line.key !== finding.key && line.summary === summary,
    );
    if (candidates.length !== 1) continue;
    const [line] = candidates;
    if (!isEligibleLine(line)) continue;
    let anchor = line.reviewedAt;
    if (!anchor) {
      const tips = new Set(
        history.filter((v) => v.round === line.round && v.tip).map((v) => v.tip),
      );
      if (tips.size !== 1) continue;
      [anchor] = tips;
    }
    if (!anchor || !seams.revExistsFn(anchor)) continue;
    const where = locate(line, anchor, tip);
    if (
      where.path !== finding.file ||
      where.typeChanged ||
      where.exact === false ||
      where.mapped == null
    )
      continue;
    if (Math.abs(where.mapped - finding.line) > windowLines) continue;
    const oldCode = codeAt(anchor, line.file, line.line);
    if (
      oldCode === undefined ||
      oldCode !== codeAt(tip, where.path, where.mapped) ||
      codeAt(tip, finding.file, finding.line) === undefined
    )
      continue;
    targets.set(finding.key, { date: line.date, slug: line.slug, raw: line.raw });
  }
  return targets;
}

// ── the step ─────────────────────────────────────────────────────────────────────────────────

/**
 * Re-check the subject's own standing lines against the code at `at`. Never throws. Returns
 * `{ ok, read, deleted: [slug], left: [{ slug, reason }], errors: [string], costUsd, reads }`.
 */
export function recheckParkedLines(
  subject,
  {
    at,
    beforeRound = null,
    dry = false,
    mainDir = null,
    budgetMs = STEP_BUDGET_MS,
    now = Date.now,
    log = console.log,
    error = console.error,
    ...overrides
  } = {},
) {
  const result = { ok: true, read: 0, deleted: [], left: [], errors: [], costUsd: 0, reads: [] };
  const fail = (what, e) => {
    const msg = `${what}: ${String(e?.message ?? e).split('\n')[0]}`;
    result.errors.push(msg);
    result.ok = false;
    error(`parked-line recheck of ${subject}: ${msg}`);
  };
  try {
    const subjectId = reviewSubjectId(subject) ?? String(subject);
    const dir = mainDir ?? resolveMain();
    const seams = { ...defaultSeams(dir), ...overrides };
    if (!at) {
      log(`parked-line recheck of ${subjectId}: no reviewed commit given, nothing to check.`);
      return result;
    }
    const started = now();
    seams.fetchFn();
    const ledgerText = seams.readLedgerFn();
    const own = ownEarlierLines(ledgerText, subjectId, beforeRound);
    for (const l of own.filter((x) => x.skip)) result.left.push({ slug: l.slug, reason: l.skip });
    const standing = own.filter((l) => !l.skip);
    for (const l of standing.filter((x) => x.hasPlanPointer))
      result.left.push({ slug: l.slug, reason: 'plan-pointer' });
    for (const l of standing.filter((x) => !x.hasPlanPointer && x.folded))
      result.left.push({ slug: l.slug, reason: 'folded-repeat' });
    const pending = standing.filter((l) => !l.hasPlanPointer && !l.folded);
    if (!pending.length) return finish(result, subjectId, log, error);

    const history = seams.readHistoryFn(subjectId);
    const fixedKeys = new Set(history.flatMap((v) => v.fixedKeys));
    const locate = makeLocator(seams);
    const candidates = [];
    for (const line of pending) {
      const anchor = anchorTipOf(line, history, seams);
      if (!anchor || !seams.revExistsFn(anchor) || !seams.revExistsFn(at)) {
        result.left.push({ slug: line.slug, reason: 'no-anchor' });
        continue;
      }
      let where;
      try {
        where = locate(line, anchor, at);
      } catch (e) {
        fail(`git test of ${line.slug}`, e);
        result.left.push({ slug: line.slug, reason: 'git-error' });
        continue;
      }
      if (where.status === 'deleted') {
        result.left.push({ slug: line.slug, reason: 'file-deleted' });
        continue;
      }
      if (where.status === 'unchanged' && !fixedKeys.has(line.key)) {
        result.left.push({ slug: line.slug, reason: 'unchanged' });
        continue;
      }
      candidates.push({ line, anchor, where });
    }
    if (!candidates.length) return finish(result, subjectId, log, error);

    let cited = new Set();
    try {
      cited = seams.citeFn(candidates.map((c) => c.line.slug));
    } catch (e) {
      fail('cite check', e);
      for (const c of candidates)
        result.left.push({ slug: c.line.slug, reason: 'cite-check-failed' });
      return finish(result, subjectId, log, error);
    }

    const verdicts = [];
    // Oldest round first, so the bound cuts the youngest lines.
    candidates.sort((x, y) => x.line.round - y.line.round);
    for (const { line, anchor, where } of candidates) {
      if (cited.has(line.slug)) {
        result.left.push({ slug: line.slug, reason: 'cited' });
        continue;
      }
      if (now() - started >= budgetMs) {
        result.left.push({ slug: line.slug, reason: 'not-reached' });
        continue;
      }
      const thenText = seams.showFn(anchor, line.file);
      const nowText = seams.showFn(at, where.path);
      if (thenText === null || nowText === null) {
        result.left.push({ slug: line.slug, reason: 'code-missing' });
        continue;
      }
      const then = { rev: anchor, path: line.file, text: '', ...excerptOf(thenText, line.line) };
      const nowEx = {
        rev: at,
        path: where.path,
        ...excerptOf(nowText, where.status === 'unchanged' ? line.line : (where.mapped ?? null)),
      };
      const prompt = buildReaderPrompt(line, then, nowEx, {
        moved: where.exact === false,
        renamedFrom: where.renamedFrom ?? null,
      });
      const t0 = now();
      const reply = seams.readerFn(prompt);
      result.read++;
      result.costUsd += Number(reply?.costUsd) || 0;
      const answer = reply?.ok
        ? parseReaderAnswer(reply.text)
        : { verdict: 'CANNOT_TELL', quote: '' };
      if (!reply?.ok) fail(`read of ${line.slug}`, reply?.error ?? 'no reply');
      let verdict = answer.verdict;
      if (verdict === 'FIXED' && !quoteFound(answer.quote, nowEx.text, thenText))
        verdict = 'CANNOT_TELL';
      result.reads.push({
        slug: line.slug,
        round: line.round,
        file: line.file,
        line: line.line,
        verdict,
        quote: answer.quote,
        ms: now() - t0,
        costUsd: Number(reply?.costUsd) || 0,
      });
      if (verdict === 'FIXED') verdicts.push({ line, quote: answer.quote.trim() });
      else result.left.push({ slug: line.slug, reason: verdict.toLowerCase() });
    }

    if (verdicts.length) {
      if (dry) {
        result.deleted = verdicts.map((v) => v.line.slug);
        for (const v of verdicts)
          log(`[dry] would drop ${v.line.slug} (round ${v.line.round}): ${v.quote}`);
      } else {
        let removedLines = [];
        try {
          const message =
            `docs(infra-debt): drop ${verdicts.length} review line(s) of plan ${subjectId} that a later round or the land fixed\n\n` +
            verdicts
              .map(
                (v) =>
                  `- ${v.line.slug} (round ${v.line.round}, finding ${v.line.key}): ${v.quote}`,
              )
              .join('\n');
          const published = seams.publishFn({
            mutate(reader) {
              const out = dropLines(
                reader.read(LEDGER_PATH),
                verdicts.map((v) => v.line.raw),
              );
              removedLines = out.removed;
              return out.removed.length ? { [LEDGER_PATH]: out.text } : {};
            },
            message,
            tool: 'parked-line-recheck',
          });
          if (published && published.ok === false)
            throw new Error(`ledger publish failed: ${JSON.stringify(published)}`);
          const gone = new Set(removedLines);
          result.deleted = verdicts.filter((v) => gone.has(v.line.raw)).map((v) => v.line.slug);
          for (const v of verdicts)
            if (!gone.has(v.line.raw))
              result.left.push({ slug: v.line.slug, reason: 'edited-meanwhile' });
        } catch (e) {
          fail('publishing the ledger', e);
          for (const v of verdicts)
            result.left.push({ slug: v.line.slug, reason: 'publish-failed' });
        }
      }
    }
  } catch (e) {
    fail('step', e);
  }
  return finish(result, subject, log, error);
}

function excerptOf(text, center) {
  return excerpt(text, center);
}

function finish(result, subject, log, error) {
  const reasons = new Map();
  for (const l of result.left) reasons.set(l.reason, (reasons.get(l.reason) ?? 0) + 1);
  const tally = [...reasons].map(([r, n]) => `${r} ${n}`).join(', ');
  if (result.read || result.deleted.length || result.left.length) {
    const summary =
      `parked-line recheck of ${subject}: read ${result.read}, dropped ${result.deleted.length}` +
      (tally ? `, left ${result.left.length} (${tally})` : '');
    error(summary);
  }
  return result;
}

// ── CLI ──────────────────────────────────────────────────────────────────────────────────────

const USAGE =
  'usage: node scripts/coord/parked-line-recheck.mjs <slug-or-subject> [--at <sha>] [--before-round <R>] [--dry] [--repo <path>]';

export async function main(argv = process.argv.slice(2), deps = {}) {
  const log = deps.log ?? console.log;
  const error = deps.error ?? console.error;
  let subject = null;
  let at = null;
  let beforeRound = null;
  let repo = null;
  let dry = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry') dry = true;
    else if (a === '--at' || a === '--before-round' || a === '--repo') {
      const v = argv[++i];
      if (!v || v.startsWith('--')) {
        error(USAGE);
        return 2;
      }
      if (a === '--at') at = v;
      else if (a === '--repo') repo = v;
      else beforeRound = Number(v);
    } else if (!a.startsWith('--') && !subject) subject = a;
    else {
      error(USAGE);
      return 2;
    }
  }
  const id = reviewSubjectId(subject);
  if (!id || (beforeRound !== null && !Number.isInteger(beforeRound))) {
    error(USAGE);
    return 2;
  }
  const mainDir = repo ?? resolveMain();
  if (!at) {
    try {
      at = (deps.readRecordFn ?? readReviewRecord)(mainDir, id).record?.tip ?? null;
    } catch (e) {
      error(`parked-line recheck: could not read the review record: ${e.message}`);
      return 1;
    }
  }
  const result = recheckParkedLines(id, {
    at,
    beforeRound,
    dry,
    mainDir,
    log,
    error,
    ...(deps.seams ?? {}),
  });
  if (dry || result.reads.length)
    for (const r of result.reads)
      log(
        `read ${r.slug} round ${r.round} ${r.file}:${r.line ?? '?'} -> ${r.verdict} (${r.ms} ms, $${r.costUsd.toFixed(4)})`,
      );
  for (const l of result.left) log(`left ${l.slug}: ${l.reason}`);
  return result.ok ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(await main());
}
