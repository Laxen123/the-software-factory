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
// THE MONTHLY CHECK (plan 8664, `--all`, recheckAllLines) goes over every review line of the ledger:
// a free git step picks the lines whose named code line itself changed, the reader gets at most
// `--max-reads` of them, and a line that stays gets a mark, so it is read again only when its code
// changes.
//
// NOT FILED (plan 9443, `--not-filed`, takeOutNotFiled) takes out the standing lines about tidying or
// test cost, the kinds the parking step no longer files. No model, and no look at the code.
//
// NEVER A STOP. recheckParkedLines never throws; every failure is one line in `errors` and the
// ledger stays as it was. It is called at a review round end and as a best-effort land close-out
// extra; neither can fail because of it.
//
// Kit module: generic words only, imports `scripts/coord/**` and `node:` built-ins.

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { availableParallelism } from 'node:os';
import { pathToFileURL } from 'node:url';
import { readBlobsBatched } from './batch-paths.mjs';
import { GIT_MAXBUFFER, gitExec, gitRepoIsolatedEnv } from './child-env.mjs';
import { commitAvailable, publishToMaster, resolveMain } from './coord-git.mjs';
import { runNoToolClaudeSync } from './headless-claude.mjs';
import { parseLedger } from './infra-debt-report.mjs';
import { kindWithoutLedgerLine, KINDS_WITHOUT_A_LINE } from './review-markers.mjs';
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

// The monthly check (plan 8664). One run reads at most this many lines: the operator asked for a
// narrow check (2026-12-24, that plan's S3). `--max-reads` overrides it.
export const DEFAULT_MAX_READS = 200;
// No new read starts this long after the call began: the ten-minute limit of one command here, less
// one read already started (READ_TIMEOUT_MS) and 60 seconds for the publish (plan 8664).
export const ALL_BUDGET_MS = 480_000;
// The mark's fingerprint covers the named line and this many lines either side. Source: plan 8664
// § Measured, 2026-12-24: for 32 of 35 lines dropped on 2026-12-23 and 2026-12-24 something had
// changed within three lines of the named one.
export const MARK_LINES = 3;
// One cite check holds this many slugs. They go on the command line, and all of them at once would not
// fit on Windows, which stops at 32,767 characters; the longest slug is 160. Source: plan 8664 § Execution
// notes, Reading, measured 2026-12-24: 1.4 seconds for 50 slugs, 46 for all 1,850.
const CITE_CHUNK = 50;
// Where on master a cited slug keeps its line, beside the open plans.
const CITING_PATHS = [
  'docs/runbooks/',
  'docs/PIPELINE.md', // dangling-ok: the source project's pipeline spec, searched only where it exists
  'docs/handoff/pipeline-debt.md', // dangling-ok: the source project's sister ledger, same
  'docs/handoff/grammar-debt.md', // dangling-ok: the source project's sister ledger, same
  'wiki/',
  'CLAUDE.md',
];
// This many failed reads in a row end the call: a failed login must not cost a run (plan 8664 A4).
const MAX_FAILED_IN_A_ROW = 3;

// ── pure helpers ─────────────────────────────────────────────────────────────────────────────

const LINE_RX = /^- (\d{4}-\d{2}-\d{2}) \[[^\]]+\] `([^`]+)` — `([^`]+?):(\d+|\?)`:/;
const ORIGIN_RX = /Origin: plan (\S+) round-(\d+) finding `([^`]+)`/;
const SUMMARY_RX =
  /^ ([^`]+) \([^;`]+; kind [^)`]+\)\. Fix-now failed on clause \(b\): parked at review round end /;

// The exact shape of a cause tag, as `infra-debt-report.mjs` reads it (its own pattern is private).
const CAUSE_TAG_RX =
  /\bCause: `[a-z0-9]+(?:-[a-z0-9]+)*` \((?:still true|partly|fixed|cannot tell|no effect)\)/;
const MARK_RX =
  / ?Re-read \d{4}-\d{2}-\d{2}, code `([0-9a-f]{12})`: (?:still there|cannot tell)\./g;

// The finder's label, in the sentence the parking step writes after the summary.
const KIND_RX = /; kind ([^)`;]+)\)\. Fix-now failed on clause \(b\): parked at review round end /;

/** The fingerprint in a ledger line's mark, or null. */
export const markOf = (raw) => [...raw.matchAll(MARK_RX)].at(-1)?.[1] ?? null;

/** The line without its mark. */
export const stripMark = (raw) => raw.replace(MARK_RX, '');

/** The line with one mark at its end; an earlier mark is replaced. */
export const withMark = (raw, { date, code, verdict }) =>
  `${stripMark(raw)} Re-read ${date}, code \`${code}\`: ${verdict}.`;

/** Twelve characters that stand for the code at `line`, MARK_LINES either side included. */
export function codeFingerprint(text, line) {
  const code = text
    .split('\n')
    .slice(Math.max(0, line - 1 - MARK_LINES), line + MARK_LINES)
    .map((row) => row.trim())
    .join('\n');
  return createHash('sha256').update(code).digest('hex').slice(0, 12);
}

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
    kind: KIND_RX.exec(raw)?.[1] ?? null,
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
  // An earlier check's mark would steer the reader (plan 8664).
  const parts = [`Finding (ledger line):\n${stripMark(line.raw)}`, ''];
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

// One stored review record as `{ round, tip, fixedKeys, kindsWithoutLine }`, or null when it is not
// JSON. `kindsWithoutLine` maps each finding key to the kind that gets no ledger line, or to null.
function reviewVersionOf(text) {
  let rec;
  try {
    rec = JSON.parse(text);
  } catch {
    return null;
  }
  return {
    round: rec.round ?? null,
    tip: rec.tip ?? null,
    fixedKeys: (rec.findings ?? [])
      .filter((f) => f?.disposition?.type === 'fixed')
      .map((f) => f.key),
    kindsWithoutLine: new Map(
      (rec.findings ?? []).filter((f) => f?.key).map((f) => [f.key, kindWithoutLedgerLine(f)]),
    ),
  };
}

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
        let text;
        try {
          text = gitText(mainDir, ['show', `${commit}:${path}`]);
        } catch {
          continue;
        }
        const version = reviewVersionOf(text);
        if (version) versions.push(version);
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
    // S5: the slugs cited by an open plan's body (plans ref) or by the runbooks, pipeline doc, wiki,
    // project handbook and the two sister ledgers on master. Returns a Set of the slugs found.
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
      for (const hit of hits(grep('origin/master', CITING_PATHS), 'origin/master'))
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

// One read of one line: the code then and now, the prompt, the reader and the quote check. Shared by
// the step and the monthly check. Null when the code cannot be shown.
function readOneLine(seams, { line, anchor, at, where, now }) {
  const thenText = seams.showFn(anchor, line.file);
  const nowText = seams.showFn(at, where.path);
  if (thenText === null || nowText === null) return null;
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
  const answer = reply?.ok ? parseReaderAnswer(reply.text) : { verdict: 'CANNOT_TELL', quote: '' };
  let verdict = answer.verdict;
  if (verdict === 'FIXED' && !quoteFound(answer.quote, nowEx.text, thenText))
    verdict = 'CANNOT_TELL';
  const record = {
    slug: line.slug,
    round: line.round,
    file: line.file,
    line: line.line,
    verdict,
    quote: answer.quote,
    ms: now() - t0,
    costUsd: Number(reply?.costUsd) || 0,
  };
  return { reply, nowText, record };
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
      const got = readOneLine(seams, { line, anchor, at, where, now });
      if (!got) {
        result.left.push({ slug: line.slug, reason: 'code-missing' });
        continue;
      }
      const { reply, record } = got;
      const { verdict } = record;
      result.read++;
      result.costUsd += record.costUsd;
      if (!reply?.ok) fail(`read of ${line.slug}`, reply?.error ?? 'no reply');
      result.reads.push(record);
      if (verdict === 'FIXED') verdicts.push({ line, quote: record.quote.trim() });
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

// ── the monthly check over every review line (plan 8664) ─────────────────────────────────────

const LEFT_ALONE = [
  ['plan-pointer', 'left alone: carries a `Plan:` pointer'],
  ['cause-tag', 'left alone: carries a `Cause:` tag'],
  ['folded-repeat', 'left alone: carries a `Seen again` fold'],
  ['plan-not-landed', 'left alone: no record that its plan has landed (a batch has none)'],
  ['commit-not-here', 'left alone: the commit it was written at is not on this box'],
  ['no-line-number', 'left alone: names no line number'],
  ['file-gone', 'left alone: the named file is gone or was renamed'],
  ['unchanged', 'left alone: the named code line did not change'],
  ['read-before', 'left alone: read before, and its code is the same since'],
];
const JUDGED = [
  ['cited', 'left alone: an open plan or a doc cites it'],
  ['fixed', 'no longer true'],
  ['still-there', 'still true'],
  ['cannot-tell', 'the reader cannot tell'],
  ['read-failed', 'the read failed'],
  ['code-missing', 'its code could not be shown'],
  ['git-error', 'git could not compare its code'],
  ['edited-meanwhile', 'edited by someone during the run, left as it is'],
  ['publish-failed', 'judged, but the ledger could not be published'],
];

// One git read per argument list, a few at a time; each answer is the text or the Error. The picking
// step needs some three thousand. Four at a time is the measured case: 145 seconds one after another,
// 56 with four, on a box with four cores (2026-12-24, plan 8664 § Results, B2).
async function gitMany(mainDir, argLists) {
  const answers = [];
  let next = 0;
  const one = (args) =>
    new Promise((done) => {
      const env = gitRepoIsolatedEnv();
      // coord-git-repo-selector-waiver: env is gitRepoIsolatedEnv(), already isolated.
      execFile(
        'git',
        ['-C', mainDir, ...args],
        { encoding: 'utf8', env, maxBuffer: GIT_MAXBUFFER, windowsHide: true },
        (e, stdout) => done(e ?? stdout),
      );
    });
  const worker = async () => {
    while (next < argLists.length) {
      const i = next++;
      answers[i] = await one(argLists[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, availableParallelism()) }, worker));
  return answers;
}

// Git reads for the whole ledger at once. A cloud box is a partial clone: git fetches every blob it
// lacks one by one, about 0.4 seconds each (measured 2026-12-24, plan 8664), and a run needs
// thousands. So nothing here asks git for a blob before `localId` says it is on the box, and the
// blobs that are not come in one fetch. A missing COMMIT is never fetched.
function bulkSeams(mainDir) {
  let index = null; // every local object id, sorted, one per fixed-width row
  const fetched = new Set();
  const objects = () => {
    if (!index) {
      const args = ['cat-file', '--batch-all-objects', '--batch-check=%(objectname)'];
      const rows = Buffer.from(gitText(mainDir, args), 'latin1');
      index = { rows, width: rows.indexOf(10) + 1 };
    }
    return index;
  };
  /** The one local object `prefix` names, in full, or null. */
  const localId = (prefix) => {
    const { rows, width } = objects();
    if (!width) return null;
    const at = (i) => rows.toString('latin1', i * width, (i + 1) * width - 1);
    const count = rows.length / width;
    let lo = 0;
    let hi = count;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (at(mid) < prefix) lo = mid + 1;
      else hi = mid;
    }
    if (lo >= count || !at(lo).startsWith(prefix)) return null;
    return lo + 1 < count && at(lo + 1).startsWith(prefix) ? null : at(lo);
  };
  const ensureBlobs = (ids) => {
    const missing = [...new Set(ids)].filter((id) => !fetched.has(id) && !localId(id));
    if (!missing.length) return;
    gitExec(
      mainDir,
      [
        '-c',
        'fetch.negotiationAlgorithm=noop',
        'fetch',
        '--quiet',
        '--no-filter',
        '--no-tags',
        '--no-write-fetch-head',
        '--recurse-submodules=no',
        '--stdin',
        'origin',
      ],
      { input: `${missing.join('\n')}\n`, stdio: ['pipe', 'pipe', 'pipe'] },
    );
    for (const id of missing) fetched.add(id);
  };
  /** Each blob's text, by id, through one `cat-file --batch`. */
  const readBlobs = (ids) => {
    const wanted = [...new Set(ids)];
    const out = new Map();
    if (!wanted.length) return out;
    ensureBlobs(wanted);
    readBlobsBatched(mainDir, wanted).forEach((text, i) => {
      if (text === null) throw new Error(`git could not read ${wanted[i]}`);
      out.set(wanted[i], text);
    });
    return out;
  };
  /** Map of path to blob id under `paths` (the whole tree when none is given). */
  const treeOf = (rev, ...paths) => {
    const map = new Map();
    const text = gitText(mainDir, ['ls-tree', '-r', '-z', '--full-tree', rev, '--', ...paths]);
    for (const row of text.split('\0').filter(Boolean)) {
      const tab = row.indexOf('\t');
      const [, type, id] = row.slice(0, tab).split(' ');
      if (type === 'blob') map.set(row.slice(tab + 1), id);
    }
    return map;
  };
  /** The plan records of these subjects: Map of subject to record. A batch has none. */
  const planRecords = (subjects) => {
    const tree = treeOf(PLANS_TRACKING, 'records/');
    ensureBlobs(tree.values()); // the cite check searches the whole tree
    const idOf = new Map();
    for (const subject of subjects) {
      const id = tree.get(`records/${subject}.json`);
      if (id) idOf.set(subject, id);
    }
    const texts = readBlobs(idOf.values());
    return new Map([...idOf].map(([subject, id]) => [subject, JSON.parse(texts.get(id))]));
  };
  return {
    resolveAtFn: () => gitText(mainDir, ['rev-parse', '--verify', 'origin/master^{commit}']).trim(),
    /** Map of each commit name, short or full, to its full id, or null when it is not on the box. */
    commitsFn: (revs) => new Map([...new Set(revs)].map((rev) => [rev, localId(rev)])),
    /** The subjects whose plan record says archived with a merge. */
    landedFn(subjects) {
      const records = planRecords(subjects);
      const landed = (rec) => rec?.statusFolder === 'archive' && rec.metadata?.mergedSha;
      return new Set(subjects.filter((subject) => landed(records.get(subject))));
    },
    /**
     * The subjects whose plan is not archived (plan 9443). A plan with no record counts as open,
     * since nothing says it is closed; a batch never has one and does not.
     */
    openFn(subjects) {
      const records = planRecords(subjects);
      return new Set(
        subjects.filter(
          (subject) =>
            !subject.startsWith('batch-') && records.get(subject)?.statusFolder !== 'archive',
        ),
      );
    },
    /** `readHistoryFn` for many subjects in one pass: Map of subject to versions, newest first. */
    historiesFn(subjects) {
      const wanted = new Set(subjects);
      const rows = [];
      const history = gitText(mainDir, [
        'log',
        '--raw',
        '--no-abbrev',
        '--no-renames',
        '--format=',
        REVIEWS_TRACKING,
        '--',
        'records/*/review.json',
      ]);
      const ROW_RX = /^:\d+ \d+ [0-9a-f]+ ([0-9a-f]+) [AMT]\trecords\/([^/\n]+)\/review\.json$/gm;
      for (const m of history.matchAll(ROW_RX))
        if (wanted.has(m[2])) rows.push({ id: m[1], subject: m[2] });
      const versions = new Map();
      for (const [id, text] of readBlobs(rows.map((r) => r.id)))
        versions.set(id, reviewVersionOf(text));
      const out = new Map();
      for (const { id, subject } of rows) {
        if (!versions.get(id)) continue;
        if (!out.has(subject)) out.set(subject, []);
        out.get(subject).push(versions.get(id));
      }
      return out;
    },
    /**
     * What happened to each named file between its starting commit and `at`. `filesByAnchor` maps a
     * commit to its files; the answer maps `commit\0file` to `'gone'`, a hunk list or an Error.
     */
    async changesFn(filesByAnchor, at) {
      const nowTree = treeOf(at);
      const out = new Map();
      const put = (anchor, files, value) => {
        for (const f of files) out.set(`${anchor}\0${f}`, value);
      };
      const asked = [];
      for (const [anchor, files] of filesByAnchor) {
        const here = files.filter((f) => nowTree.has(f));
        put(anchor, files, 'gone');
        put(anchor, here, []);
        if (here.length) asked.push([anchor, here]);
      }
      const lists = await gitMany(
        mainDir,
        asked.map(([anchor, files]) => [
          '--literal-pathspecs',
          'diff-tree',
          '-r',
          '-z',
          '--no-renames',
          anchor,
          at,
          '--',
          ...files,
        ]),
      );
      const changed = [];
      const blobs = [];
      asked.forEach(([anchor, files], n) => {
        if (lists[n] instanceof Error) return put(anchor, files, lists[n]);
        const fields = lists[n].split('\0');
        const touched = [];
        for (let i = 0; i + 1 < fields.length; i += 2) {
          const [, , oldId, newId, status] = fields[i].split(' ');
          if (status === 'A' || !files.includes(fields[i + 1])) continue;
          blobs.push(oldId, newId);
          touched.push(fields[i + 1]);
        }
        if (touched.length) changed.push([anchor, touched]);
      });
      ensureBlobs(blobs);
      const diffs = await gitMany(
        mainDir,
        changed.map(([anchor, files]) => [
          '-c',
          'core.quotePath=false',
          '--literal-pathspecs',
          'diff',
          '-U0',
          '--no-renames',
          '--no-relative',
          '--text',
          '--no-ext-diff',
          '--no-textconv',
          '--no-color',
          '--src-prefix=a/',
          '--dst-prefix=b/',
          anchor,
          at,
          '--',
          ...files,
        ]),
      );
      changed.forEach(([anchor, files], n) => {
        if (diffs[n] instanceof Error) return put(anchor, files, diffs[n]);
        const sections = diffs[n].split(/^diff --git /m);
        const byHead = new Map(sections.map((s) => [s.slice(0, s.indexOf('\n')), s]));
        for (const f of files) {
          const section = byHead.get(`a/${f} b/${f}`);
          put(anchor, [f], section ? parseHunks(section) : new Error(`no diff of ${f}`));
        }
      });
      return out;
    },
  };
}

/** The standing review lines of the ledger, parsed, in ledger order. */
const standingLines = (ledgerText) =>
  parseLedger(ledgerText)
    .entries.filter((e) => !e.terminal)
    .map((e) => parseParkedLine(e.raw))
    .filter(Boolean);

/** Why a line is left alone by what it carries itself, or null. */
function carriedReason(line) {
  if (line.hasPlanPointer) return 'plan-pointer';
  if (CAUSE_TAG_RX.test(line.raw)) return 'cause-tag';
  return line.folded ? 'folded-repeat' : null;
}

/**
 * The free selecting step, no model: every standing review line gets one outcome (`reason`). A line
 * worth a read gets none, but its starting commit and its place in the code now.
 */
async function selectLines(ledgerText, at, seams, note) {
  const lines = standingLines(ledgerText).map((line) => ({ line, reason: carriedReason(line) }));
  const open = () => lines.filter((l) => !l.reason);
  const openSubjects = () => [...new Set(open().map((l) => l.line.subject))];
  const landed = seams.landedFn(openSubjects());
  for (const l of open()) if (!landed.has(l.line.subject)) l.reason = 'plan-not-landed';

  const histories = seams.historiesFn(openSubjects());
  const historyOf = (line) => histories.get(line.subject) ?? [];
  const commits = seams.commitsFn(
    open()
      .flatMap(({ line }) => [line.reviewedAt, ...historyOf(line).map((v) => v.tip)])
      .filter(Boolean),
  );
  const revExistsFn = (rev) => Boolean(commits.get(rev));
  const filesByAnchor = new Map();
  for (const l of open()) {
    l.anchor = commits.get(anchorTipOf(l.line, historyOf(l.line), { revExistsFn })) ?? null;
    if (!l.anchor) l.reason = 'commit-not-here';
    else if (!l.line.line) l.reason = 'no-line-number';
    else filesByAnchor.set(l.anchor, [...(filesByAnchor.get(l.anchor) ?? []), l.line.file]);
  }
  for (const [anchor, files] of filesByAnchor) filesByAnchor.set(anchor, [...new Set(files)]);
  const changes = await seams.changesFn(filesByAnchor, at);
  for (const l of open()) {
    const change = changes.get(`${l.anchor}\0${l.line.file}`);
    if (change === 'gone') l.reason = 'file-gone';
    else if (!Array.isArray(change)) {
      l.reason = 'git-error';
      note(`git test of ${l.line.slug}`, change);
    } else {
      // Only a hunk that changed or removed the named line itself counts (plan 8664 S7).
      const { line: mapped, exact } = mapLine(change, l.line.line);
      if (exact) l.reason = 'unchanged';
      else l.where = { status: 'changed', path: l.line.file, mapped, exact };
    }
  }
  for (const l of open()) {
    const mark = markOf(l.line.raw);
    const nowText = mark && seams.showFn(at, l.line.file);
    if (nowText && codeFingerprint(nowText, l.where.mapped) === mark) l.reason = 'read-before';
  }
  for (const l of open())
    l.markedFixed = historyOf(l.line).some((v) => v.fixedKeys.includes(l.line.key));
  return lines;
}

/** The lines a later review record marked fixed and the others in turn, each oldest first. */
function inReadingOrder(candidates) {
  const key = ({ line }) => `${line.date} ${line.slug}`;
  const sorted = [...candidates].sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
  const sure = sorted.filter((c) => c.markedFixed);
  const others = sorted.filter((c) => !c.markedFixed);
  const out = [];
  for (let i = 0; i < Math.max(sure.length, others.length); i++)
    out.push(...sure.slice(i, i + 1), ...others.slice(i, i + 1));
  return out;
}

/**
 * The monthly check: a standing review line of a landed plan is worth a read when its named code
 * line was changed or removed; at most `maxReads` are read. A line the reader proves fixed is taken
 * out, any other line it read gets a mark. One publish, after all reads. Never throws. Returns
 * `{ ok, read, counts, waiting, deleted, marked, errors, costUsd, reads }`.
 */
export async function recheckAllLines({
  at = null,
  maxReads = DEFAULT_MAX_READS,
  dry = false,
  mainDir = null,
  budgetMs = ALL_BUDGET_MS,
  now = Date.now,
  today = new Date().toISOString().slice(0, 10),
  log = console.log,
  error = console.error,
  ...overrides
} = {}) {
  const result = {
    ok: true,
    read: 0,
    counts: {},
    waiting: 0,
    deleted: [],
    marked: [],
    errors: [],
    costUsd: 0,
    reads: [],
  };
  const note = (what, e) => {
    const msg = `${what}: ${String(e?.message ?? e).split('\n')[0]}`;
    result.errors.push(msg);
    error(`debt ledger check: ${msg}`);
  };
  const fail = (what, e) => {
    result.ok = false;
    note(what, e);
  };
  const started = now();
  const outOfTime = () => now() - started >= budgetMs;
  let lines;
  let seams;
  try {
    const dir = mainDir ?? resolveMain();
    seams = { ...defaultSeams(dir), ...bulkSeams(dir), ...overrides };
    // Many lines name one file: its code now is read once.
    const { showFn } = seams;
    const nowTexts = new Map();
    seams.showFn = (rev, path) => {
      if (rev !== at) return showFn(rev, path);
      if (!nowTexts.has(path)) nowTexts.set(path, showFn(rev, path));
      return nowTexts.get(path);
    };
    seams.fetchFn();
    at ??= seams.resolveAtFn();
    lines = await selectLines(seams.readLedgerFn(), at, seams, note);
  } catch (e) {
    fail('picking the lines', e);
    return result;
  }

  const queue = inReadingOrder(lines.filter((l) => !l.reason));
  try {
    let failedInARow = 0;
    let cited = new Set();
    for (let i = 0; i < queue.length && result.read < maxReads && !outOfTime(); i++) {
      if (i % CITE_CHUNK === 0) {
        cited = seams.citeFn(queue.slice(i, i + CITE_CHUNK).map((l) => l.line.slug));
        if (outOfTime()) break;
      }
      const l = queue[i];
      if (cited.has(l.line.slug)) {
        l.reason = 'cited';
        continue;
      }
      const got = readOneLine(seams, { ...l, at, now });
      if (!got) {
        l.reason = 'code-missing';
        continue;
      }
      const { record } = got;
      result.read++;
      result.costUsd += record.costUsd;
      result.reads.push(record);
      if (!got.reply?.ok) {
        l.reason = 'read-failed';
        note(`read of ${record.slug}`, got.reply?.error ?? 'no reply');
        if (++failedInARow < MAX_FAILED_IN_A_ROW) continue;
        fail('stopped', `${MAX_FAILED_IN_A_ROW} reads failed in a row`);
        break;
      }
      failedInARow = 0;
      l.reason = { FIXED: 'fixed', STILL_THERE: 'still-there' }[record.verdict] ?? 'cannot-tell';
      l.quote = record.quote.trim();
      l.code = codeFingerprint(got.nowText, l.where.mapped);
      log(
        `read ${record.slug} (${record.file}:${record.line} at ${l.anchor.slice(0, 12)}) -> ` +
          `${l.reason}${l.reason === 'fixed' ? `: ${l.quote}` : ''}`,
      );
    }
  } catch (e) {
    fail('reading', e); // what was read before still gets published
  }

  const judged = lines.filter((l) => l.code);
  if (judged.length && !dry) publishJudged(judged, { seams, today, fail });
  for (const l of judged) {
    if (l.reason === 'fixed') result.deleted.push(l.line.slug);
    else if (!dry && VERDICT_WORDS[l.reason]) result.marked.push(l.line.slug);
  }
  for (const l of lines) {
    if (l.reason) result.counts[l.reason] = (result.counts[l.reason] ?? 0) + 1;
    else result.waiting++;
  }
  printCheck(result, { total: lines.length, maxReads, dry, log });
  return result;
}

const VERDICT_WORDS = { 'still-there': 'still there', 'cannot-tell': 'cannot tell' };

// One write: the proven lines out, a mark on the others. `mutate` runs again on a lost race, so it
// works from the exact text each line had when it was judged; a line edited since stays as it is.
function publishJudged(judged, { seams, today, fail }) {
  const fixed = judged.filter((l) => l.reason === 'fixed');
  const replacement = new Map(
    judged.map((l) => [
      l.line.raw,
      l.reason === 'fixed'
        ? null
        : withMark(l.line.raw, { date: today, code: l.code, verdict: VERDICT_WORDS[l.reason] }),
    ]),
  );
  let present = new Set();
  try {
    const published = seams.publishFn({
      mutate(reader) {
        const rows = reader.read(LEDGER_PATH).split('\n');
        present = new Set(rows.filter((row) => replacement.has(row)));
        if (!present.size) return {};
        const next = rows.map((row) => (replacement.has(row) ? replacement.get(row) : row));
        return { [LEDGER_PATH]: next.filter((row) => row !== null).join('\n') };
      },
      message:
        `docs(infra-debt): monthly check read ${judged.length} review line(s), ${fixed.length} no longer true\n\n` +
        fixed
          .map(
            (l) => `- ${l.line.slug} (plan ${l.line.subject}, finding ${l.line.key}): ${l.quote}`,
          )
          .join('\n'),
      tool: 'parked-line-recheck',
    });
    if (published && published.ok === false)
      throw new Error(`ledger publish failed: ${JSON.stringify(published)}`);
    for (const l of judged) if (!present.has(l.line.raw)) l.reason = 'edited-meanwhile';
  } catch (e) {
    fail('publishing the ledger', e);
    for (const l of judged) l.reason = 'publish-failed';
  }
}

function printCheck({ counts, read, waiting, costUsd }, { total, maxReads, dry, log }) {
  const n = (reason) => counts[reason] ?? 0;
  const row = (count, words) => log(`  ${String(count).padStart(5)}  ${words}`);
  log(`Review lines that stand in the debt ledger: ${total}`);
  for (const [reason, words] of LEFT_ALONE) row(n(reason), words);
  for (const [reason, words] of JUDGED) if (n(reason)) row(n(reason), words);
  row(waiting, 'worth a read, waiting');
  log(
    `Read ${read} line(s): ${n('fixed')} ${dry ? 'would be ' : ''}taken out, ` +
      `${n('still-there')} still true, ${n('cannot-tell')} cannot tell. ` +
      `${waiting} wait for a read. The reads cost $${costUsd.toFixed(2)}.`,
  );
  const rest = maxReads - read;
  if (!waiting) log('Nothing is left to read.');
  else if (rest > 0)
    log(
      `For the rest, run: node scripts/coord/parked-line-recheck.mjs --all --max-reads ${rest}` +
        (dry ? ' --dry (a dry run leaves no mark, so it starts over)' : ''),
    );
  else
    log(
      `Nothing is left of the ${maxReads} read(s) of this run; the waiting lines are for a later one.`,
    );
}

// ── the standing lines about tidying or test cost (plan 9443) ───────────────────────────────

const NOT_FILED_LEFT = [
  ...LEFT_ALONE.slice(0, 3),
  ['no-stored-finding', 'left alone: its finding is in no stored review record'],
  ['wrong-behaviour', 'left alone: about wrong behaviour, by its tag or a second finder'],
  ['plan-open', 'left alone: its plan is still open, or has no record'],
  JUDGED[0], // cited
];
const NOT_FILED_KINDS = [...KINDS_WITHOUT_A_LINE.values()];

/**
 * Takes out the standing review lines the parking step would not file today (`kindWithoutLedgerLine`,
 * read from every stored version of the finding). Each labelled line gets one outcome; the counts are
 * printed before the one publish. Never throws, and a failed check takes out nothing. Returns
 * `{ ok, total, counts, deleted, editedMeanwhile, errors }`.
 */
export async function takeOutNotFiled({
  dry = false,
  mainDir = null,
  log = console.log,
  error = console.error,
  ...overrides
} = {}) {
  const result = { ok: true, total: 0, counts: {}, deleted: [], editedMeanwhile: [], errors: [] };
  try {
    const dir = mainDir ?? resolveMain();
    const seams = { ...defaultSeams(dir), ...bulkSeams(dir), ...overrides };
    seams.fetchFn();
    const lines = standingLines(seams.readLedgerFn())
      .filter((line) => KINDS_WITHOUT_A_LINE.has(line.kind))
      .map((line) => ({ line, reason: carriedReason(line), goes: null }));
    const open = () => lines.filter((l) => !l.reason);
    const openSubjects = () => [...new Set(open().map((l) => l.line.subject))];

    const histories = seams.historiesFn(openSubjects());
    for (const l of open()) {
      const kinds = (histories.get(l.line.subject) ?? [])
        .filter((v) => v.kindsWithoutLine?.has(l.line.key))
        .map((v) => v.kindsWithoutLine.get(l.line.key));
      if (!kinds.length) l.reason = 'no-stored-finding';
      else if (!kinds.every(Boolean)) l.reason = 'wrong-behaviour';
      else l.goes = kinds[0];
    }
    const openPlans = seams.openFn(openSubjects());
    for (const l of open()) if (openPlans.has(l.line.subject)) l.reason = 'plan-open';
    const uncited = open();
    for (let i = 0; i < uncited.length; i += CITE_CHUNK) {
      const chunk = uncited.slice(i, i + CITE_CHUNK);
      const cited = seams.citeFn(chunk.map((l) => l.line.slug));
      for (const l of chunk) if (cited.has(l.line.slug)) l.reason = 'cited';
    }

    const going = open();
    result.total = lines.length;
    for (const l of lines) {
      const outcome = l.reason ?? l.goes;
      result.counts[outcome] = (result.counts[outcome] ?? 0) + 1;
    }
    const n = (outcome) => result.counts[outcome] ?? 0;
    const row = (outcome, words) => log(`  ${String(n(outcome)).padStart(5)}  ${words}`);
    log(`Review lines labelled tidying or test cost in the debt ledger: ${lines.length}`);
    for (const [reason, words] of NOT_FILED_LEFT) row(reason, words);
    for (const kind of NOT_FILED_KINDS) row(kind, `${dry ? 'would be ' : ''}taken out: ${kind}`);
    if (dry || !going.length) return result;

    const raws = going.map((l) => l.line.raw);
    let gone = new Set();
    const published = seams.publishFn({
      // Runs again after a lost race, so it goes by the exact text of each line.
      mutate(reader) {
        const out = dropLines(reader.read(LEDGER_PATH), raws);
        gone = new Set(out.removed);
        return out.removed.length ? { [LEDGER_PATH]: out.text } : {};
      },
      message:
        `docs(infra-debt): take out ${going.length} review line(s) about tidying or test cost\n\n` +
        `${NOT_FILED_KINDS.map((kind) => `${kind} ${n(kind)}`).join(', ')}. Their findings stay in the ` +
        'review records (docs/coord/review.md, Round-end parking).',
      tool: 'parked-line-recheck',
    });
    if (published && published.ok === false)
      throw new Error(`ledger publish failed: ${JSON.stringify(published)}`);
    for (const { line } of going)
      (gone.has(line.raw) ? result.deleted : result.editedMeanwhile).push(line.slug);
    log(
      `Taken out: ${result.deleted.length} line(s).` +
        (result.editedMeanwhile.length
          ? ` ${result.editedMeanwhile.length} edited by someone during the run, left as they are.`
          : ''),
    );
  } catch (e) {
    const msg = String(e?.message ?? e).split('\n')[0];
    result.ok = false;
    result.errors.push(msg);
    error(`debt ledger, lines not filed any more: ${msg}; nothing was taken out`);
  }
  return result;
}

// ── CLI ──────────────────────────────────────────────────────────────────────────────────────

const USAGE =
  'usage: node scripts/coord/parked-line-recheck.mjs <slug-or-subject> [--at <sha>] [--before-round <R>] [--dry] [--repo <path>]\n' +
  '       node scripts/coord/parked-line-recheck.mjs --all [--max-reads <N>] [--dry] [--repo <path>]\n' +
  '       node scripts/coord/parked-line-recheck.mjs --not-filed [--dry] [--repo <path>]';

export async function main(argv = process.argv.slice(2), deps = {}) {
  const log = deps.log ?? console.log;
  const error = deps.error ?? console.error;
  let subject = null;
  let at = null;
  let beforeRound = null;
  let repo = null;
  let dry = false;
  let all = false;
  let notFiled = false;
  let maxReads = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry') dry = true;
    else if (a === '--all') all = true;
    else if (a === '--not-filed') notFiled = true;
    else if (['--at', '--before-round', '--repo', '--max-reads'].includes(a)) {
      const v = argv[++i];
      if (!v || v.startsWith('--')) {
        error(USAGE);
        return 2;
      }
      if (a === '--at') at = v;
      else if (a === '--repo') repo = v;
      else if (a === '--max-reads') maxReads = v;
      else beforeRound = Number(v);
    } else if (!a.startsWith('--') && !subject) subject = a;
    else {
      error(USAGE);
      return 2;
    }
  }
  if (notFiled) {
    if (all || subject || at || beforeRound !== null || maxReads !== null) {
      error(USAGE);
      return 2;
    }
    const mainDir = repo ?? resolveMain();
    const result = await takeOutNotFiled({ dry, mainDir, log, error, ...(deps.seams ?? {}) });
    return result.ok ? 0 : 1;
  }
  if (all || maxReads !== null) {
    maxReads ??= String(DEFAULT_MAX_READS);
    if (!all || subject || at || beforeRound !== null || !/^\d+$/.test(maxReads)) {
      error(USAGE);
      return 2;
    }
    const result = await recheckAllLines({
      maxReads: Number(maxReads),
      dry,
      mainDir: repo ?? resolveMain(),
      log,
      error,
      ...(deps.seams ?? {}),
    });
    return result.ok ? 0 : 1;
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
