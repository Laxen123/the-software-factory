#!/usr/bin/env node
// scripts/coord/infra-debt-report.mjs (plan 4199) — shape + size + duplicate report for the
// rolling debt ledgers (`docs/handoff/infra-debt.md`, and any sibling domain ledger such as a grammar-debt.md via
// `--ledger`, which shares its write contract).
//
// The ledger is the sub-floor valve of plan 2531's severity floor and it had no drain: between the
// 2026-08-22 sweep and plan 4199 it grew from 589 to 1,615 entries, with a third of them carrying
// an off-contract tag, 66 newest-first inversions and whole duplicate clusters of shipped work,
// because nothing checked shape at filing time and board-pass had no scripted sweep step. This is
// that step: board-pass Phase 1 runs `--check` and proposes a sweep when it says one is due.
//
// READ-ONLY. It never edits a ledger — the ledgers are hand-edited on MASTER only (vetapp
// CLAUDE.md § Coordination), and a sweep's per-line delete verdicts need evidence this tool does
// not have. It reports; a human (or a heavy session) decides.
//
// CAUSE LIST (plan 8475, optional): a `## Causes` section above `## Entries` holds a
// `Read so far:` date range and one row per examined cause; an entry names its cause with a tag
// (`CAUSE_TAG_RX`). A ledger without the section reports exactly as it would without this feature.
//
// The TAG CONTRACT is read from the ledger's own header — every backticked `[tag]` token above
// `## Entries` — so the header stays the one place the allowed list lives. A ledger whose header
// names no tags (grammar-debt.md) gets every check except the tag ones. A header whose declared
// tags are ALL stage numbers (`N[.N...]`, e.g. pipeline-debt.md's `[6.3]` `[6.5.5]` `[6.7]` `[6]`)
// is STAGE-NUMBERED: the header only backticks a few examples ("spans several"), so an entry tag
// is checked against the real stage headings of the project's stage-map doc (`PIPELINE_DOC`,
// PIPELINE.md) instead of that literal list (plan 4335 task 3) — see `isStageTagOnContract`.
// "Real heading" is decided by a LOCAL COPY of the project's own stage-heading grammar (its
// `STAGE_HEADING_RES`; see `parsePipelineStageNumbers` below) rather than importing the project's
// parser (`extractStageHeadings`): this file lives under `scripts/coord/`, the generic core, and
// Rule 3 of `docs/coord/scripts-layout.md` (`scripts/assert-scripts-self-contained.mjs`) forbids
// a non-test module there from importing anything outside `scripts/coord/**` and `node:`
// builtins — the stage-map parser is project-layer, not core (plan 4335 review round 2, the push
// this local copy replaced an import with was refused). The project's parser stays the ONE OWNER
// of the heading grammar itself; this copy is pinned to it by a parity test that reads
// the real PIPELINE.md and asserts the two parsers agree, so the two cannot silently drift —
// a lettered sub-stage heading (`**6.6.7b The twin question …**`) counts as real here exactly
// when PIPELINE.md's own lint would also recognise it as a heading (plan 4335 review round 1,
// findings 67e5aa/1e1c8b) — a bare declared first segment (`[6]`) is likewise only on-contract
// when PIPELINE.md carries that stage as a real heading (`### Stage 6 — …`), never
// unconditionally (finding 51df2c).
//
// Usage:
//   node scripts/coord/infra-debt-report.mjs [--ledger <path>] [--json]
//   node scripts/coord/infra-debt-report.mjs --check [--ledger <path>] [--max-sweep-age-days N]
//   … --ref origin/master   reads the ledger committed at that ref instead of the working tree
//   … --unread new|older    prints the unread entries of a ledger with a cause list, newest first
//   A relative --ledger path resolves against the repo root (not the cwd), in both read modes.
//   … --no-sweep-date-ok    a header with no last-sweep date is not by itself a reason (grammar-debt.md)
// `--check` prints one verdict line (`INFRA-DEBT: OK …` / `INFRA-DEBT: SWEEP DUE …`) plus the
// reasons, and ALWAYS exits 0 — it is a warning for board-pass, never a gate.
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join, resolve, basename, relative, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { HEADING_LEVEL_RX, FENCE_DELIM_RX } from './build-index-lib.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
export const DEFAULT_LEDGER = join(REPO_ROOT, 'docs', 'handoff', 'infra-debt.md');
// The stage-number contract source for a stage-numbered ledger (task 3) — same repo-root
// resolution `--ledger` uses, never a hard-coded stage list (PIPELINE.md renumbers).
export const PIPELINE_DOC = join(REPO_ROOT, 'docs', 'PIPELINE.md');
export const DEFAULT_MAX_SWEEP_AGE_DAYS = 21;
// Near-duplicate CANDIDATES (a human confirms each): token-set Jaccard at or above this, over slugs of at least
// NEAR_DUP_MIN_TOKENS meaningful tokens (shorter slugs collide on vocabulary, not on subject).
export const NEAR_DUP_JACCARD = 0.55;
export const NEAR_DUP_MIN_TOKENS = 4;

const ENTRY_RX = /^- /;
const DATED_RX = /^- (?:~~)?(\d{4}-\d{2}-\d{2})\b/;
// grammar-debt.md's two older shapes: `- **DATE · title.**` and `- **slug** (DATE, …)`.
const BOLD_DATED_RX = /^- (?:~~)?\*\*(\d{4}-\d{2}-\d{2})\b(?:\s*·\s*([^*\n]+))?/;
const BOLD_SLUG_RX = /^- (?:~~)?\*\*([^*\n]+)\*\*\s*\((\d{4}-\d{2}-\d{2})\b/;
const TAG_RUN_RX = /^((?:\[[^\]\n]+\]\s*)*)/;
const SLUG_RX = /^(?:~~)?`([^`\n]+)`/;
// A STATUS marker leading the entry body (optionally bolded / check-marked / struck through), or a
// `RESOLVED-BY-<plan>` slug prefix. "NOT FIXED", "a FIXED path" and "the RESOLVED id" mid-sentence
// are deliberately NOT matched — only a marker the filer put in the status position.
const TERMINAL_BODY_RX = /^(?:✅\s*)?(?:~~)?(?:\*\*)?(?:RESOLVED|FIXED|SUPERSEDED|RETIRED)\b/;
const STOPWORDS = new Set(
  'a an and as at be by for from in is it its no not of on or the to when with'.split(' '),
);

const DAY_MS = 24 * 60 * 60 * 1000;

/** A real calendar date in YYYY-MM-DD form (rejects 2026-99-99 and 2026-02-31). */
export function isValidIsoDate(s) {
  const t = Date.parse(`${s}T00:00:00Z`);
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === s;
}

function daysBetween(fromIso, now) {
  return Math.floor((now.getTime() - Date.parse(`${fromIso}T00:00:00Z`)) / DAY_MS);
}

/**
 * The header is everything above `## Entries` (or above the first entry when there is no such
 * heading), and ends early at a `## Causes` line, so a row's text is never read as header text.
 */
function splitHeader(lines) {
  const entriesHeading = lines.findIndex((l) => /^##\s+Entries\s*$/.test(l));
  if (entriesHeading !== -1) {
    const causes = lines.slice(0, entriesHeading).indexOf('## Causes');
    const bodyStart = entriesHeading + 1;
    if (causes === -1) return { headerEnd: entriesHeading, bodyStart };
    return { headerEnd: causes, bodyStart, causes: { start: causes + 1, end: entriesHeading } };
  }
  const firstEntry = lines.findIndex((l) => ENTRY_RX.test(l));
  const end = firstEntry === -1 ? lines.length : firstEntry;
  return { headerEnd: end, bodyStart: end };
}

export function parseAllowedTags(headerText) {
  const tags = [...headerText.matchAll(/`\[([^\]`\n]+)\]`/g)].map((m) => m[1]);
  return tags.length > 0 ? [...new Set(tags)] : null;
}

// A stage number, and nothing else — `6`, `6.4`, `6.6.7`, never a lettered offshoot (`6.6.7b`) or a
// word tag (`pipeline`). Used ONLY to decide whether a ledger's HEADER declares an all-numeric tag
// contract (`isStageNumberedContract`) — the header's own backticked examples never carry a
// lettered sub-stage, so that detector stays this narrower, letters-never shape on purpose.
const STAGE_TAG_RX = /^\d+(?:\.\d+)*$/;
// An ENTRY's tag may additionally carry the single lowercase letter PIPELINE.md's own heading
// grammar allows on a final segment (`6.6.7b`, `6.6.6c` — see the project parser's
// `STAGE_HEADING_RES`), because a lettered sub-stage is a real heading a defect can live under,
// same as its numeric siblings (plan 4335 review round 1, finding 67e5aa/1e1c8b).
const ENTRY_STAGE_TAG_RX = /^\d+(?:\.\d+)*[a-z]?$/;

/** Whether a header's declared tags are ALL stage numbers — the pipeline-debt.md shape (task 3). */
export function isStageNumberedContract(allowedTags) {
  return !!allowedTags && allowedTags.length > 0 && allowedTags.every((t) => STAGE_TAG_RX.test(t));
}

// A LOCAL COPY of the project stage-map parser's `STAGE_HEADING_RES` — the top-level
// `### Stage N — …` form and the bold sub-stage lead (`**N.N… [a-z]? …**`, lettered offshoots
// included, e.g. `**6.6.7b …**`). Copied rather than imported because this module lives under
// `scripts/coord/`, the generic core, and Rule 3 (`docs/coord/scripts-layout.md`,
// `scripts/assert-scripts-self-contained.mjs`) forbids a non-test coord module from importing
// outside `scripts/coord/**` + `node:` builtins — that parser is project-layer. It remains the
// ONE OWNER of this grammar; a parity test reads the real PIPELINE.md and asserts this copy
// agrees with the project's `extractStageHeadings`, so the two cannot silently drift apart. Order matters: the `### Stage` form is tried first, same as `STAGE_HEADING_RES`.
const LOCAL_STAGE_HEADING_RES = [
  /^###\s+Stage\s+(\d+(?:\.\d+)*[a-z]?)\b/,
  /^\*\*(\d+\.\d[\d.]*[a-z]?)\s/,
];

/**
 * Every stage/sub-stage id PIPELINE.md (`PIPELINE_DOC`) declares as a real heading, via the local copy of
 * the doc's own heading parser (`LOCAL_STAGE_HEADING_RES`, above) rather than an import — so
 * this set stays parity-tested against what PIPELINE.md's own drift-lint recognises, and it
 * already carries both the top-level `### Stage 6 — …` form (id `6`) and a lettered offshoot
 * (`**6.6.7b The twin question …**`, id `6.6.7b`) as their own entries.
 */
export function parsePipelineStageNumbers(pipelineText) {
  if (!pipelineText) return new Set();
  const ids = new Set();
  for (const line of String(pipelineText).split('\n')) {
    for (const re of LOCAL_STAGE_HEADING_RES) {
      const m = line.match(re);
      if (m) {
        ids.add(m[1]);
        break;
      }
    }
  }
  return ids;
}

/**
 * A stage-numbered ledger checks each entry tag against PIPELINE.md (`PIPELINE_DOC`) instead of the header's
 * literal (example-only) tag list: on-contract iff the tag has the `N[.N...][a-z]?` shape (a real
 * stage id, letter offshoot included), its first segment is one of the header's declared first
 * segments (`6` for pipeline-debt.md), AND the full tag is a real PIPELINE.md stage heading id —
 * including the bare declared segment itself (`[6]`, declared for an entry that "spans several"
 * sub-stages, per the header): it is on-contract only when PIPELINE.md carries that stage as a
 * real heading too (`### Stage 6 — …`), never unconditionally (plan 4335 review round 1, finding
 * 51df2c).
 */
export function isStageTagOnContract(tag, declaredFirstSegments, pipelineStageNumbers) {
  if (!ENTRY_STAGE_TAG_RX.test(tag)) return false;
  if (!declaredFirstSegments.has(tag.split('.')[0])) return false;
  return pipelineStageNumbers.has(tag);
}

export function parseLastSweep(headerText) {
  const m = /last sweep[^0-9\n]{0,20}(\d{4}-\d{2}-\d{2})/i.exec(headerText);
  return m && isValidIsoDate(m[1]) ? m[1] : null;
}

/** Strip a status prefix off a slug so a `RESOLVED-BY-4192: foo` entry clusters with `foo`. */
export function normalizeSlug(slug) {
  return slug
    .replace(/^RESOLVED(?:-BY-\d+)?\s*[:—-]\s*/i, '')
    .trim()
    .toLowerCase();
}

export function slugTokens(slug) {
  return [
    ...new Set(
      normalizeSlug(slug)
        .split(/[^a-z0-9]+/)
        .filter((t) => t.length > 1 && !STOPWORDS.has(t)),
    ),
  ];
}

const SLUG = '[a-z0-9]+(?:-[a-z0-9]+)*';
/** The exact shape of an entry's cause tag. It may stand anywhere in the line; the last one counts. */
const CAUSE_TAG_RX = new RegExp(
  `\\bCause: \`(${SLUG})\` \\((still true|partly|fixed|cannot tell|no effect)\\)`,
  'g',
);
const CAUSE_MENTION_RX = /\bCause:\s*`([^`\n]+)`/g;
const PLAN_POINTER_RX = /\bPlan: ?(\d+)\b/g;
const OPEN_FINDINGS = new Set(['still true', 'partly', 'cannot tell']);
const READ_RX = /^Read so far: lines dated (\d{4}-\d{2}-\d{2}) to (\d{4}-\d{2}-\d{2})\b/;
const ROW_RX = new RegExp(`^- \`(${SLUG})\` — (.+)$`);
const ROW_FIELD_RES = [
  /^(.+)$/, // title
  /^examined (\d{4}-\d{2}-\d{2})$/,
  /^seen: (latent|observed \d{4}-\d{2}-\d{2})$/,
  /^decision: (plan \d+|wait until it happens \(operator \d{4}-\d{2}-\d{2}\)|not ranked)$/,
  /^found: (.+)$/,
];

function parseCauseRow(raw) {
  const head = ROW_RX.exec(raw);
  const fields = head ? head[2].split(' · ') : [];
  if (fields.length !== ROW_FIELD_RES.length) return null;
  const values = fields.map((f, i) => ROW_FIELD_RES[i].exec(f.trim())?.[1]);
  if (values.some((v) => v === undefined)) return null;
  const dates = values
    .slice(1, 4)
    .join(' ')
    .match(/\d{4}-\d{2}-\d{2}/g);
  if (!dates.every(isValidIsoDate)) return null;
  const [title, examined, seen, decision, found] = values;
  return { slug: head[1], title, examined, seen, decision, found };
}

/**
 * The lines of a `## Causes` section (heading excluded): the read range (null when missing or
 * unreadable), the rows, and the rows that are broken. `firstLine` is the file line of `lines[0]`.
 */
export function parseCauses(lines, firstLine = 1) {
  let readSoFar = null;
  const rows = [];
  const faults = [];
  const seen = new Set();
  lines.forEach((raw, i) => {
    const line = firstLine + i;
    const read = READ_RX.exec(raw);
    if (read && !readSoFar) {
      const [, from, to] = read;
      if (isValidIsoDate(from) && isValidIsoDate(to) && from <= to) readSoFar = { from, to };
    }
    if (!ENTRY_RX.test(raw)) return;
    const row = parseCauseRow(raw);
    if (!row) faults.push(`:${line} row does not parse: ${raw.slice(0, 80)}`);
    else if (seen.has(row.slug)) faults.push(`:${line} slug is there twice: \`${row.slug}\``);
    else {
      seen.add(row.slug);
      rows.push({ line, ...row });
    }
  });
  return { readSoFar, rows, faults };
}

/** What a ranking needs from a parsed ledger that has a cause list. */
function analyzeCauses({ causes, entries }) {
  const { readSoFar, rows } = causes;
  const faults = [...causes.faults];
  const linesOf = new Map(rows.map((r) => [r.slug, []]));
  const unread = { new: [], older: [], readWithoutCause: [] };
  for (const e of entries) {
    const tags = [...e.raw.matchAll(CAUSE_TAG_RX)];
    const plans = [...e.raw.matchAll(PLAN_POINTER_RX)].map((m) => m[1]);
    for (const m of e.raw.matchAll(CAUSE_MENTION_RX)) {
      if (linesOf.has(m[1]) && !tags.some((t) => t.index === m.index))
        faults.push(`:${e.line} tag is not in the exact shape: \`${m[1]}\``);
    }
    if (tags.length) {
      const [, slug, finding] = tags.at(-1);
      if (linesOf.has(slug)) linesOf.get(slug).push({ finding, plans });
      else faults.push(`:${e.line} tag names no row: \`${slug}\``);
    } else if (!plans.length && e.date && readSoFar) {
      const bucket =
        e.date > readSoFar.to ? 'new' : e.date < readSoFar.from ? 'older' : 'readWithoutCause';
      unread[bucket].push(e);
    }
  }
  for (const bucket of Object.values(unread)) bucket.sort((a, b) => b.date.localeCompare(a.date));

  const freeToRank = [];
  const nothingToFix = [];
  const seenAgain = [];
  const setAside = [];
  for (const { line, slug, title, seen, decision, found } of rows) {
    const lines = linesOf.get(slug);
    const waitSince = /^wait .*(\d{4}-\d{2}-\d{2})\)$/.exec(decision)?.[1];
    const plan = /^plan (\d+)$/.exec(decision)?.[1];
    if (waitSince) {
      const observed = /^observed (.+)$/.exec(seen)?.[1];
      if (observed > waitSince) seenAgain.push({ slug, title, seen, setAside: waitSince });
      else setAside.push({ slug, title });
      continue;
    }
    if (!lines.length) faults.push(`:${line} row has no standing line: \`${slug}\``);
    else if (plan) {
      if (!lines.some((l) => l.plans.includes(plan)))
        faults.push(`:${line} no line of \`${slug}\` carries Plan: ${plan}`);
    } else {
      const free = lines.filter((l) => OPEN_FINDINGS.has(l.finding) && !l.plans.length).length;
      if (free) freeToRank.push({ slug, title, seen, lines: free, found });
      else if (lines.every((l) => !OPEN_FINDINGS.has(l.finding)))
        nothingToFix.push({ slug, title });
    }
  }
  if (!readSoFar) faults.push('no readable `Read so far:` line');
  return {
    causes: rows.length,
    readSoFar,
    unread: readSoFar ? unread : null,
    freeToRank,
    nothingToFix,
    seenAgain,
    setAside,
    faults,
  };
}

/** The report's `causeList` key: the analysis with the unread entries as counts. */
function causeListSummary(parsed) {
  const list = analyzeCauses(parsed);
  const counts = list.unread && Object.entries(list.unread).map(([k, v]) => [k, v.length]);
  return { ...list, unread: counts && Object.fromEntries(counts) };
}

/** Parse a ledger's text into its header facts and one record per top-level entry. */
export function parseLedger(text) {
  const lines = text.split(/\r?\n/);
  const { headerEnd, bodyStart, causes } = splitHeader(lines);
  const headerText = lines.slice(0, headerEnd).join('\n');
  const entries = [];
  // A heading inside the body opens a new section (pipeline-debt.md's priority sections, plan
  // 5989); newest-first holds within a section, so each entry carries the section it sits in.
  // Fence-aware, tracked from line 0: a heading-shaped line inside a ``` block is content.
  let section = 0;
  let inFence = false;
  for (let i = 0; i < bodyStart; i++) if (FENCE_DELIM_RX.test(lines[i])) inFence = !inFence;
  for (let i = bodyStart; i < lines.length; i++) {
    const raw = lines[i];
    if (FENCE_DELIM_RX.test(raw)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue; // example text inside a fence is never an entry or a heading
    const heading = HEADING_LEVEL_RX.exec(raw);
    if (heading && heading[1].length >= 2) section++; // `##` and deeper; `#` is the doc title
    if (!ENTRY_RX.test(raw)) continue; // blank lines and indented continuation lines
    const lineNo = i + 1;
    const dated = DATED_RX.exec(raw);
    if (!dated) {
      // grammar-debt.md's older shapes. A bold-date TITLE is prose, not a slug, so it never feeds
      // duplicate matching; a bold SLUG does. Both get the same status-marker test as the rest.
      const boldDated = BOLD_DATED_RX.exec(raw);
      const boldSlug = boldDated ? null : BOLD_SLUG_RX.exec(raw);
      const date = boldDated ? boldDated[1] : boldSlug ? boldSlug[2] : null;
      const slug = boldSlug ? boldSlug[1].trim() : null;
      const title = boldDated ? (boldDated[2]?.trim() ?? '') : '';
      const valid = date !== null && isValidIsoDate(date);
      // Status lives in the struck-through prefix, a RESOLVED-BY slug prefix, the title, or the
      // body after the `(DATE, …)` parenthetical — never a bare slug word (`fixed-fee-rounding`).
      const body = boldSlug
        ? raw.slice(boldSlug[0].length).replace(/^[^)]*\)\s*[:—-]*\s*/, '')
        : '';
      const terminal =
        valid &&
        (/^- ~~/.test(raw) ||
          /^RESOLVED-BY-\d+/i.test(slug ?? '') ||
          TERMINAL_BODY_RX.test(title) ||
          TERMINAL_BODY_RX.test(body));
      entries.push({
        line: lineNo,
        section,
        date: valid ? date : null,
        tags: [],
        slug,
        terminal,
        raw,
      });
      continue;
    }
    if (!isValidIsoDate(dated[1])) {
      entries.push({
        line: lineNo,
        section,
        date: null,
        tags: [],
        slug: null,
        terminal: false,
        raw,
      });
      continue;
    }
    let rest = raw.slice(dated[0].length).replace(/^~~/, '').trimStart();
    const tagRun = TAG_RUN_RX.exec(rest)[1];
    const tags = [...tagRun.matchAll(/\[([^\]\n]+)\]/g)].map((m) => m[1]);
    rest = rest.slice(tagRun.length);
    const slugMatch = SLUG_RX.exec(rest);
    const slug = slugMatch ? slugMatch[1] : null;
    const body = slugMatch ? rest.slice(slugMatch[0].length).replace(/^[\s~]*[—:-]+\s*/, '') : rest;
    const terminal =
      /^- (?:~~|✅)/.test(raw) ||
      /^RESOLVED-BY-\d+/i.test(slug ?? '') ||
      TERMINAL_BODY_RX.test(body);
    entries.push({ line: lineNo, section, date: dated[1], tags, slug, terminal, raw });
  }
  return {
    headerText,
    allowedTags: parseAllowedTags(headerText),
    lastSweep: parseLastSweep(headerText),
    physicalLines: lines.length,
    entries,
    ...(causes && {
      causes: parseCauses(lines.slice(causes.start, causes.end), causes.start + 1),
    }),
  };
}

/** The area tag of the operator's review-finding noise families in docs/handoff/noise.md. */
export const NOISE_REVIEW_FINDINGS_TAG = 'review findings';

/**
 * The review-finding families of docs/handoff/noise.md (plan 6584): every live dated entry whose
 * area tag is `[review findings]`, as `{ date, slug, body }`. Any other entry (a line of any other
 * area), a struck-through entry, a fenced example and the header are not families. Text that is
 * missing or not a string gives no families, so an unreadable file can only mean "no marks".
 */
export function parseNoiseFamilies(text) {
  if (typeof text !== 'string' || !text.trim()) return [];
  const families = [];
  for (const entry of parseLedger(text).entries) {
    if (!entry.date || !entry.slug || entry.terminal) continue;
    if (!entry.tags.includes(NOISE_REVIEW_FINDINGS_TAG)) continue;
    const at = entry.raw.indexOf(`\`${entry.slug}\``);
    const body = entry.raw
      .slice(at + entry.slug.length + 2)
      .replace(/^[\s~]*[—:-]+\s*/, '')
      .trim();
    families.push({ date: entry.date, slug: entry.slug, body });
  }
  return families;
}

function jaccard(a, b) {
  let inter = 0;
  const small = a.length <= b.length ? a : b;
  const big = new Set(small === a ? b : a);
  for (const t of small) if (big.has(t)) inter++;
  return inter / (a.length + b.length - inter);
}

/** Group entries whose slugs are identical after normalisation, or near-identical as token sets. */
export function findDuplicateClusters(entries) {
  const withSlug = entries.filter((e) => e.slug);
  const parent = withSlug.map((_, i) => i);
  const find = (i) => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  const union = (a, b) => {
    parent[find(a)] = find(b);
  };
  const norm = withSlug.map((e) => normalizeSlug(e.slug));
  const toks = withSlug.map((e) => slugTokens(e.slug));
  for (let i = 0; i < withSlug.length; i++) {
    for (let j = i + 1; j < withSlug.length; j++) {
      if (norm[i] === norm[j]) {
        union(i, j);
      } else if (
        toks[i].length >= NEAR_DUP_MIN_TOKENS &&
        toks[j].length >= NEAR_DUP_MIN_TOKENS &&
        jaccard(toks[i], toks[j]) >= NEAR_DUP_JACCARD
      ) {
        union(i, j);
      }
    }
  }
  const groups = new Map();
  withSlug.forEach((e, i) => {
    const r = find(i);
    if (!groups.has(r)) groups.set(r, []);
    groups.get(r).push(i);
  });
  return [...groups.values()]
    .filter((g) => g.length > 1)
    .map((g) => ({
      kind: new Set(g.map((i) => norm[i])).size === 1 ? 'exact' : 'near',
      entries: g.map((i) => ({
        line: withSlug[i].line,
        date: withSlug[i].date,
        slug: withSlug[i].slug,
      })),
    }));
}

/** The full report object. `now` is injected so the age figures are a property of the input. */
export function buildReport(
  text,
  {
    now = new Date(),
    maxSweepAgeDays = DEFAULT_MAX_SWEEP_AGE_DAYS,
    sweepDateOptional = false,
    // The PIPELINE.md (`PIPELINE_DOC`) text — only consulted when the header's own declared tags are ALL
    // stage numbers (see `isStageNumberedContract`); an infra-debt.md/grammar-debt.md ledger never
    // reads this, so its report stays byte-identical with or without it.
    pipelineText = null,
  } = {},
) {
  const parsed = parseLedger(text);
  const dated = parsed.entries.filter((e) => e.date);
  const malformed = parsed.entries
    .filter((e) => !e.date)
    .map((e) => ({ line: e.line, text: e.raw.slice(0, 120) }));
  const allowed = parsed.allowedTags ? new Set(parsed.allowedTags) : null;
  const stageNumbered = isStageNumberedContract(parsed.allowedTags);
  const declaredFirstSegments = stageNumbered
    ? new Set(parsed.allowedTags.map((t) => t.split('.')[0]))
    : null;
  const pipelineStageNumbers = stageNumbered ? parsePipelineStageNumbers(pipelineText) : null;
  const offContractTags = [];
  const untagged = [];
  if (allowed) {
    for (const e of dated) {
      if (e.tags.length === 0) untagged.push({ line: e.line, date: e.date, slug: e.slug });
      for (const t of e.tags) {
        const onContract = stageNumbered
          ? isStageTagOnContract(t, declaredFirstSegments, pipelineStageNumbers)
          : allowed.has(t);
        if (!onContract) offContractTags.push({ line: e.line, tag: t, slug: e.slug });
      }
    }
  }
  const inversions = [];
  for (let i = 1; i < dated.length; i++) {
    if (dated[i].section !== dated[i - 1].section) continue; // a heading restarts the order
    if (dated[i].date > dated[i - 1].date) {
      inversions.push({ line: dated[i].line, date: dated[i].date, after: dated[i - 1].date });
    }
  }
  const tagHistogram = {};
  for (const e of dated) for (const t of e.tags) tagHistogram[t] = (tagHistogram[t] ?? 0) + 1;
  const oldestDate = dated.reduce((min, e) => (min === null || e.date < min ? e.date : min), null);
  const duplicateClusters = findDuplicateClusters(dated);
  const terminalMarkers = dated
    .filter((e) => e.terminal)
    .map((e) => ({ line: e.line, date: e.date, slug: e.slug }));
  const lastSweepAgeDays = parsed.lastSweep ? daysBetween(parsed.lastSweep, now) : null;

  // A header with no last-sweep date is a reason — unless the caller says this ledger carries none
  // by design (grammar-debt.md, via `--no-sweep-date-ok`), where a reason no sweep can clear would
  // make SWEEP DUE permanent. A ledger with ZERO dated entries is exempt regardless of that flag
  // (plan 4218 gap 2): a fresh coord-init skeleton (and any ledger a sweep has just emptied) has
  // nothing to sweep, so demanding a last-sweep date on it would make a brand-new project report
  // SWEEP DUE before its first entry is ever filed — a false positive, not a real debt signal.
  const reasons = [];
  if (lastSweepAgeDays === null) {
    if (!sweepDateOptional && dated.length > 0) reasons.push('header records no last-sweep date');
  } else if (lastSweepAgeDays > maxSweepAgeDays)
    reasons.push(
      `last sweep ${parsed.lastSweep} is ${lastSweepAgeDays}d old (> ${maxSweepAgeDays}d)`,
    );
  if (offContractTags.length) reasons.push(`${offContractTags.length} off-contract tag(s)`);
  if (untagged.length)
    reasons.push(`${untagged.length} untagged entr${untagged.length === 1 ? 'y' : 'ies'}`);
  if (inversions.length) reasons.push(`${inversions.length} newest-first date inversion(s)`);
  if (malformed.length) reasons.push(`${malformed.length} undated top-level line(s)`);
  if (duplicateClusters.length)
    reasons.push(`${duplicateClusters.length} duplicate slug cluster(s)`);
  if (terminalMarkers.length)
    reasons.push(`${terminalMarkers.length} terminal-marker line(s) awaiting verify-delete`);
  const causeList = parsed.causes ? causeListSummary(parsed) : null;
  if (causeList?.faults.length)
    reasons.push(`${causeList.faults.length} fault(s) in the cause list`);

  return {
    bytes: Buffer.byteLength(text, 'utf8'),
    physicalLines: parsed.physicalLines,
    entries: dated.length,
    oldestDate,
    oldestAgeDays: oldestDate ? daysBetween(oldestDate, now) : null,
    lastSweep: parsed.lastSweep,
    lastSweepAgeDays,
    allowedTags: parsed.allowedTags,
    tagHistogram,
    offContractTags,
    untagged,
    inversions,
    malformed,
    duplicateClusters,
    terminalMarkers,
    ...(causeList && { causeList }),
    sweepDue: reasons.length > 0,
    reasons,
  };
}

export function formatCheck(report, ledgerName) {
  const head =
    `INFRA-DEBT: ${report.sweepDue ? 'SWEEP DUE' : 'OK'} (${ledgerName}: ${report.entries} entries, ` +
    `${(report.bytes / 1024).toFixed(0)} KiB, oldest ${report.oldestDate ?? 'n/a'}` +
    `${report.oldestAgeDays === null ? '' : ` (${report.oldestAgeDays}d)`}, ` +
    `last sweep ${report.lastSweep ?? 'never'})`;
  const out = [head];
  const list = report.causeList;
  if (list) {
    const unread = list.unread ? `${list.unread.new} new, ${list.unread.older} older` : 'unknown';
    out.push(
      `  cause list: ${list.causes} cause(s), ${list.freeToRank.length} free to rank, ` +
        `${list.seenAgain.length} seen again, unread: ${unread}`,
    );
  }
  for (const r of report.reasons) {
    out.push(`  - ${r}`);
    if (r.endsWith('in the cause list')) out.push(...list.faults.map((f) => `      ${f}`));
  }
  return out.join('\n');
}

export function formatText(report, ledgerName) {
  const out = [formatCheck(report, ledgerName), ''];
  if (report.allowedTags) {
    out.push(`tag contract: ${report.allowedTags.map((t) => `[${t}]`).join(' ')}`);
    const hist = Object.entries(report.tagHistogram).sort((a, b) => b[1] - a[1]);
    out.push(`tag histogram: ${hist.map(([t, n]) => `[${t}] ${n}`).join(', ')}`);
  } else {
    out.push('tag contract: none declared in the header (tag checks skipped)');
  }
  const section = (title, rows, fmt) => {
    if (!rows.length) return;
    out.push('', `${title} (${rows.length}):`);
    for (const r of rows) out.push(`  ${fmt(r)}`);
  };
  section(
    'off-contract tags',
    report.offContractTags,
    (r) => `:${r.line} [${r.tag}] ${r.slug ?? ''}`,
  );
  section('untagged entries', report.untagged, (r) => `:${r.line} ${r.date} ${r.slug ?? ''}`);
  section(
    'date inversions (newer below older)',
    report.inversions,
    (r) => `:${r.line} ${r.date} after ${r.after}`,
  );
  section('undated top-level lines', report.malformed, (r) => `:${r.line} ${r.text}`);
  section(
    'terminal-marker lines',
    report.terminalMarkers,
    (r) => `:${r.line} ${r.date} ${r.slug ?? ''}`,
  );
  section(
    'duplicate slug clusters',
    report.duplicateClusters,
    (c) => `${c.kind}: ${c.entries.map((e) => `:${e.line} ${e.slug}`).join(' | ')}`,
  );
  const list = report.causeList;
  if (list) {
    const name = (c) => `\`${c.slug}\` — ${c.title}`;
    section(
      'free to rank',
      list.freeToRank,
      (c) => `${name(c)} · seen: ${c.seen} · ${c.lines} line(s) · found: ${c.found}`,
    );
    section('nothing to fix today', list.nothingToFix, name);
    section(
      'seen again',
      list.seenAgain,
      (c) => `${name(c)} · seen: ${c.seen} · set aside ${c.setAside}`,
    );
    section('set aside', list.setAside, name);
    const { unread, readSoFar } = list;
    if (unread)
      out.push(
        '',
        `not read yet: ${unread.new} new, ${unread.older} older, ` +
          `${unread.readWithoutCause} read without a cause (read so far ${readSoFar.from} to ${readSoFar.to})`,
      );
  }
  return out.join('\n');
}

export function parseArgs(argv) {
  const opts = {
    ledger: DEFAULT_LEDGER,
    ref: null,
    json: false,
    check: false,
    maxSweepAgeDays: DEFAULT_MAX_SWEEP_AGE_DAYS,
    sweepDateOptional: false,
    unread: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') opts.json = true;
    else if (a === '--check') opts.check = true;
    else if (a === '--unread') {
      opts.unread = argv[++i];
      if (!['new', 'older'].includes(opts.unread)) throw new Error('--unread needs new or older');
    } else if (a === '--no-sweep-date-ok') opts.sweepDateOptional = true;
    else if (a === '--help' || a === '-h') opts.help = true;
    else if (a === '--ledger') opts.ledger = resolve(REPO_ROOT, argv[++i] ?? '');
    else if (a === '--ref') {
      opts.ref = argv[++i];
      if (!opts.ref) throw new Error('--ref needs a git ref (e.g. origin/master)');
    } else if (a === '--max-sweep-age-days') {
      const n = Number(argv[++i]);
      if (!Number.isInteger(n) || n < 0)
        throw new Error(`--max-sweep-age-days needs a non-negative integer`);
      opts.maxSweepAgeDays = n;
    } else throw new Error(`unknown argument: ${a}`);
  }
  if (opts.unread && (opts.json || opts.check))
    throw new Error('--unread prints lines only; drop --json and --check');
  return opts;
}

const USAGE =
  'usage: node scripts/coord/infra-debt-report.mjs [--ledger <path>] [--ref <git-ref>] [--json | --check | --unread new|older] [--max-sweep-age-days N] [--no-sweep-date-ok]\n';

/**
 * The ledger text: the working-tree file, or — with `--ref` — the committed blob at that ref, so a
 * board-pass run from any checkout reads `origin/master`'s ledger rather than a stale local copy.
 */
export function readLedger(ledgerPath, ref, { repoRoot = REPO_ROOT, git = execFileSync } = {}) {
  if (!ref) {
    try {
      return readFileSync(ledgerPath, 'utf8');
    } catch {
      return null;
    }
  }
  const rel = relative(repoRoot, ledgerPath).split(sep).join('/');
  try {
    return git('git', ['-C', repoRoot, 'show', `${ref}:${rel}`], {
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return null;
  }
}

export function main(
  argv,
  { write = (s) => process.stdout.write(s), now = new Date(), git = execFileSync } = {},
) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (e) {
    process.stderr.write(`infra-debt-report: ${e.message}\n${USAGE}`);
    return 2;
  }
  if (opts.help) {
    write(USAGE);
    return 0;
  }
  const text = readLedger(opts.ledger, opts.ref, { git });
  if (text === null) {
    const ledgerRel = relative(REPO_ROOT, opts.ledger).split(sep).join('/');
    const where = opts.ref ? `${opts.ref}:${ledgerRel}` : opts.ledger;
    process.stderr.write(`infra-debt-report: no ledger at ${where}\n`);
    return 2;
  }
  const name = basename(opts.ledger);
  if (opts.unread) {
    const parsed = parseLedger(text);
    const unread = parsed.causes && analyzeCauses(parsed).unread;
    if (!unread) {
      const why = parsed.causes
        ? `${name} has no readable \`Read so far:\` line`
        : `--unread needs a \`## Causes\` section in ${name}`;
      process.stderr.write(`infra-debt-report: ${why}\n`);
      return 2;
    }
    for (const e of unread[opts.unread]) write(`${e.raw}\n`);
    return 0;
  }
  // PIPELINE.md is only read for a stage-numbered ledger (task 3) — an infra-debt.md/grammar-debt.md
  // run never touches it, so `git` (and any --ref lookup) is called exactly as before for those.
  const stageNumbered = isStageNumberedContract(parseLedger(text).allowedTags);
  let pipelineText = null;
  if (stageNumbered) {
    pipelineText = readLedger(PIPELINE_DOC, opts.ref, { git });
    // A stage-numbered ledger with no readable PIPELINE.md must not silently fall back to
    // treating every tag as off-contract (an empty pipelineStageNumbers set would do exactly
    // that) — report the real cause and bail, same shape as the missing-ledger case above (plan
    // 4335 review round 1, finding 9abb79/3b715d).
    if (pipelineText === null) {
      const pipelineRel = relative(REPO_ROOT, PIPELINE_DOC).split(sep).join('/');
      const pipelineWhere = opts.ref ? `${opts.ref}:${pipelineRel}` : PIPELINE_DOC;
      process.stderr.write(
        `infra-debt-report: no ${pipelineRel} at ${pipelineWhere} (needed for the stage-numbered tag contract of ${name})\n`,
      );
      return 2;
    }
  }
  const report = buildReport(text, {
    now,
    maxSweepAgeDays: opts.maxSweepAgeDays,
    sweepDateOptional: opts.sweepDateOptional,
    pipelineText,
  });
  if (opts.json) write(JSON.stringify({ ledger: name, ...report }, null, 2) + '\n');
  else if (opts.check) write(formatCheck(report, name) + '\n');
  else write(formatText(report, name) + '\n');
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2));
}
