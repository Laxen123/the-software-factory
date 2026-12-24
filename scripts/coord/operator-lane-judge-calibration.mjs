#!/usr/bin/env node
// scripts/coord/operator-lane-judge-calibration.mjs — plan 6032: label every entry into
// waiting-operator/ and waiting-grill/ in a date window from plan HISTORY (script rules only,
// never a model's opinion), run the operator-lane judge over the wrong parks and an equal-sized
// sample of the genuine ones, and write the agreement report.
//
// Usage: node scripts/coord/operator-lane-judge-calibration.mjs [--out <report.md>] [--no-judge]
//          [--from 2026-10-13] [--to 2026-11-12] [--limit N] [--budget-sec N] [--timeline <id,id>] [--ref-master origin/master]
//          [--ref-coord origin/coord/plans] [--labels <relabel-report.md>] [--rows-from <report.md>]
//
// --labels (plan 6048): read the hand re-label report's tables (every table whose header has a
// "B: today's rules" column), match each row to an entry on plan id + park date + lane, and use
// the B label for SCORING only (session -> wrong, operator -> genuine, mixed -> unclear). Rows are
// still CHOSEN by this script's own labels, so a re-run judges the same rows as the first run.
// --rows-from (plan 6048): judge exactly the rows an earlier report judged (its "## Entries"
// table, every row whose verdict is not "not judged", matched on plan id + entry date + lane),
// instead of this run's own wrong set + genuine sample. The history keeps growing, so the evenly
// spaced genuine sample drifts between runs; this keeps a before/after comparison on one row set.
// Those rows are also SCORED by the label that report gave them (before any --labels override),
// so a later change to this script's label rules cannot move the comparison either.
//
// Two modes of plan 8627 read no labels at all:
// --cases <file.json>: judge a fixed list of parks, each named by plan id and plan store commit
// (or written out in the file), --repeat times (default 2), and compare every answer with the
// one the file expects. Exits 1 when any answer differs or a call failed.
// --against-stamps [--from <date>] [--to <date>]: judge every park entered in the window that
// carries a `judged` stamp, and list each question whose verdict changed from its stamp's.
// --shard <i>/<n>: make only every n-th judge call, starting at the i-th (1 to n), and write no
// report. Start the n shards at the same time, then run the same command without --shard: it
// reads what the shards judged and writes the report.
// Every mode judges under the instructions the lane door uses (the general file plus the project's
// `operatorLaneJudge.rules`), and the verdict checkpoint is keyed by their fingerprint.
//
// Sources: origin/master plan files (docs/superpowers/plans/<folder>/<id>-*.md, moves are
// delete+add) up to the 2026-10-28 cutover, then origin/coord/plans records/<key>.json.

import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gitRepoIsolatedEnv } from './child-env.mjs';
import { readPlanRecord } from './plan-record.mjs';
import { blockedByText } from './blocked-by-lib.mjs';
import { hasFrontmatterKey } from './build-index-lib.mjs';
import { loadCoordConfig } from './coord-config.mjs';
import {
  instructionsFingerprint,
  judgeInstructions,
  judgePark,
  judgeRunnerFromEnv,
  laneQuestions,
  readVerdictStamp,
} from './operator-lane-judge.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..', '..');
const PLANS_DIR = 'docs/superpowers/plans';
const LANES = ['waiting-operator', 'waiting-grill'];
const WORKING_LANES = ['ready', 'in-progress', 'pending-approval'];
const MUST_WRONG = [4260, 5227, 5331, 5725, 5741, 5878, 5560, 5644, 5723, 5731, 5848, 5090, 5135];
const MUST_GENUINE = [6028];
const MUST_EXCLUDED = [5481, 4608];

function arg(name, dflt = null) {
  const i = process.argv.indexOf(name);
  return i < 0 ? dflt : process.argv[i + 1];
}
const FROM = arg('--from', '2026-10-13');
const TO = arg('--to', '2026-11-12');
const REF_MASTER = arg('--ref-master', 'origin/master');
const REF_COORD = arg('--ref-coord', 'origin/coord/plans');
const OUT = arg('--out', join(ROOT, 'output/reports/2026-11-operator-lane-judge-calibration.md'));
const NO_JUDGE = process.argv.includes('--no-judge');
const LABELS = arg('--labels');
const ROWS_FROM = arg('--rows-from');
const LIMIT = Number(arg('--limit', '0')) || 0;
const SCRATCH = join(ROOT, '.scratch');
const SHARD = parseShard(arg('--shard'));
const CHECKPOINT_NAME = 'operator-lane-judge-calibration-verdicts';
const CHECKPOINT = join(
  SCRATCH,
  SHARD ? `${CHECKPOINT_NAME}.${SHARD.i}-of-${SHARD.n}.json` : `${CHECKPOINT_NAME}.json`,
);
const FAIL_LOG = join(SCRATCH, 'operator-lane-judge-calibration-failures.json');

/** `2/6` as `{ i: 2, n: 6 }`; null for no value; throws on anything else. */
export function parseShard(value) {
  if (value == null) return null;
  const [, i, n] =
    String(value)
      .match(/^(\d+)\/(\d+)$/)
      ?.map(Number) ?? [];
  if (!(i >= 1 && i <= n))
    throw new Error(`--shard must be <i>/<n> with 1 <= i <= n (got "${value}")`);
  return { i, n };
}

/** This run's checkpoint, with what every shard has judged added. */
function loadVerdicts() {
  const store = loadJson(CHECKPOINT, { revisions: {} });
  if (!existsSync(SCRATCH)) return store;
  for (const f of readdirSync(SCRATCH))
    if (f.startsWith(`${CHECKPOINT_NAME}.`) && f.includes('-of-'))
      for (const [rev, verdicts] of Object.entries(loadJson(join(SCRATCH, f), {}).revisions ?? {}))
        store.revisions[rev] = { ...verdicts, ...store.revisions[rev] };
  return store;
}

function git(args, opts = {}) {
  return execFileSync('git', ['-C', ROOT, ...args], {
    encoding: 'utf8',
    maxBuffer: 1 << 30,
    env: gitRepoIsolatedEnv(),
    ...opts,
  });
}

/** Batch-read blobs by `<rev>:<path>` spec. Returns a Map spec -> text (missing -> null). */
function catBatch(specs) {
  const out = new Map();
  const CHUNK = 400;
  for (let i = 0; i < specs.length; i += CHUNK) {
    const part = specs.slice(i, i + CHUNK);
    const r = spawnSync('git', ['-C', ROOT, 'cat-file', '--batch'], {
      input: part.join('\n') + '\n',
      maxBuffer: 1 << 30,
      env: gitRepoIsolatedEnv(),
    });
    if (r.status !== 0) throw new Error(`cat-file failed: ${r.stderr}`);
    const buf = r.stdout;
    let pos = 0;
    for (const spec of part) {
      const nl = buf.indexOf(10, pos);
      const header = buf.subarray(pos, nl).toString('utf8');
      pos = nl + 1;
      if (/ missing$/.test(header)) {
        out.set(spec, null);
        continue;
      }
      const size = Number(header.split(' ')[2]);
      out.set(spec, buf.subarray(pos, pos + size).toString('utf8'));
      pos += size + 1;
    }
  }
  return out;
}

const idOf = (basename) => basename.match(/^(\d+)-/)?.[1] ?? null;

// ── History: per plan id, the ordered list of folder-change states ─────────────────────────
function masterStates() {
  const first = git([
    'log',
    REF_MASTER,
    '--reverse',
    '--since=2026-08-15',
    '--format=%H',
    '-1',
    '--',
    PLANS_DIR,
  ]).trim();
  const baseTree = git(['rev-parse', `${first}^`]).trim();
  const timeline = new Map(); // id -> [{folder, basename, date, commit}]
  const push = (id, st) => {
    const arr = timeline.get(id) ?? [];
    if (!arr.length || arr[arr.length - 1].folder !== st.folder) arr.push(st);
    else if (st.folder === null) return;
    timeline.set(id, arr);
  };
  for (const p of git(['ls-tree', '-r', '--name-only', baseTree, '--', PLANS_DIR]).split('\n')) {
    const m = p.match(/^docs\/superpowers\/plans\/([^/]+)\/([^/]+\.md)$/);
    if (m && idOf(m[2]))
      push(idOf(m[2]), {
        folder: m[1],
        basename: m[2],
        date: '0000-00-00',
        commit: baseTree,
        path: p,
        initial: true,
      });
  }
  const log = git([
    'log',
    REF_MASTER,
    '--reverse',
    '--since=2026-08-15',
    '--no-renames',
    '--name-status',
    '--format=C%x09%H%x09%cs',
    '--',
    PLANS_DIR,
  ]);
  let commit = null;
  let date = null;
  let live = new Map(); // id -> {adds, dels} for the current commit
  const flush = () => {
    for (const [id, c] of live) {
      if (c.add)
        push(id, {
          folder: c.add.folder,
          basename: c.add.basename,
          date,
          commit,
          path: c.add.path,
        });
      else if (c.del)
        push(id, { folder: null, basename: c.del.basename, date, commit, path: null });
    }
    live = new Map();
  };
  for (const line of log.split('\n')) {
    if (line.startsWith('C\t')) {
      flush();
      [, commit, date] = line.split('\t');
      continue;
    }
    const m = line.match(/^([AMD])\t(docs\/superpowers\/plans\/([^/]+)\/([^/]+\.md))$/);
    if (!m) continue;
    const id = idOf(m[4]);
    if (!id) continue;
    const c = live.get(id) ?? {};
    const info = { folder: m[3], basename: m[4], path: m[2] };
    if (m[1] === 'D') c.del = info;
    else c.add = info;
    live.set(id, c);
  }
  flush();
  return timeline;
}

/**
 * The touches a window needs: every one from `from` on, and each record's last one before it, which
 * says whether the record already stood in the lane. Input and output are oldest first.
 */
export function touchesFrom(touches, from) {
  const before = new Map();
  for (const t of touches) if (t.date < from) before.set(t.key, t);
  return touches.filter((t) => t.date >= from || before.get(t.key) === t);
}

function coordStates({ from } = {}) {
  const log = git([
    'log',
    REF_COORD,
    '--reverse',
    '--no-renames',
    '--name-status',
    '--format=C%x09%H%x09%cs',
    '--',
    'records',
  ]);
  let touches = []; // {key, commit, date}
  let commit = null;
  let date = null;
  for (const line of log.split('\n')) {
    if (line.startsWith('C\t')) [, commit, date] = line.split('\t');
    else {
      const m = line.match(/^[AM]\trecords\/([^/]+)\.json$/);
      if (m) touches.push({ key: m[1], commit, date });
    }
  }
  if (from) touches = touchesFrom(touches, from);
  const timeline = new Map();
  // Read in pieces, and only a state's own text is kept: the whole record history in memory is
  // several GB, which stopped seven of eight parallel shards on a 15 GB box (2026-12-24, plan 8627).
  const CHUNK = 400;
  let texts = new Map();
  for (const [k, t] of touches.entries()) {
    if (k % CHUNK === 0)
      texts = catBatch(touches.slice(k, k + CHUNK).map((x) => `${x.commit}:records/${x.key}.json`));
    const raw = texts.get(`${t.commit}:records/${t.key}.json`);
    if (!raw) continue;
    let rec;
    try {
      rec = JSON.parse(raw);
    } catch {
      continue;
    }
    const id = String(rec.id ?? t.key);
    const arr = timeline.get(id) ?? [];
    const last = arr[arr.length - 1];
    if (last && last.folder === rec.statusFolder) continue;
    arr.push({
      folder: rec.statusFolder,
      basename: rec.basename,
      date: t.date,
      commit: t.commit,
      text: rec.text,
    });
    timeline.set(id, arr);
  }
  return timeline;
}

function mergeTimelines(m, c) {
  const all = new Map();
  for (const id of new Set([...m.keys(), ...c.keys()])) {
    const arr = [...(m.get(id) ?? [])];
    for (const st of c.get(id) ?? []) {
      const last = arr[arr.length - 1];
      if (last && last.folder === st.folder) {
        // Same folder as master's last state: the coord copy only supplies a later body.
        continue;
      }
      arr.push(st);
    }
    all.set(
      id,
      arr.filter((s) => s.folder !== null || true),
    );
  }
  return all;
}

// ── Body reading ───────────────────────────────────────────────────────────────────────────
function fillMasterTexts(states) {
  const need = states.filter((s) => s.text === undefined && s.path);
  const got = catBatch(need.map((s) => `${s.commit}:${s.path}`));
  for (const s of need) s.text = got.get(`${s.commit}:${s.path}`);
}

const hasApprovalGates = (text) => hasFrontmatterKey(String(text ?? ''), 'approvalGates');

function sectionOf(text, headingRx) {
  const lines = String(text ?? '').split('\n');
  const out = [];
  let level = 0;
  let inSec = false;
  for (const line of lines) {
    const h = line.match(/^(#{1,6})\s+(.*)$/);
    if (h) {
      if (inSec && h[1].length <= level) inSec = false;
      if (!inSec && headingRx.test(h[2])) {
        inSec = true;
        level = h[1].length;
        continue;
      }
    }
    if (inSec) out.push(line);
  }
  return out;
}

const norm = (s) => String(s).replace(/\s+/g, ' ').trim();

// General rule: operator text is (a) the content of any section headed "Operator ruling(s)" /
// "Operator decision(s)" / "Operator answer(s)", and (b) any line that reports the operator
// ruling, deciding, answering or approving something, or carries a settled-grill marker.
const OP_HEADING = /operator\s+(rulings?|decisions?|answers?)\b|\bruled by the operator\b/i;
const OP_LINE =
  /\boperator(?:'s)?\s+(?:ruled|ruling|decided|decision|said|answered|answer|approved|chose|confirmed|picked|settled|instruction|go\b)|\b(?:ruled|decided|answered|approved|settled)\s+by\s+the\s+operator\b|\bper\s+the\s+operator\b|\bdecision\s*\(\s*operator\b/i;
// The settled-grill marker is the bracketed token, e.g. "[RULED]" (plan-record GRILL_ANSWERED_MARKERS).
const MARKER = /\[(?:RESOLVED|RULED|ANSWERED)\]/;

// A line that says the question was settled WITHOUT the operator is not operator text.
const NOT_OPERATOR =
  /\b(?:decided|settled|chosen|resolved)\s+in\s+(?:the\s+)?session\b|\bnot\s+(?:put|asked|taken)\s+to\s+the\s+operator\b|\bnot\s+an?\s+operator\s+(?:ruling|decision|call)\b|\bsession\s+decision\b/i;

// The judge's own stamp (`## Operator-lane judge`) is not operator text.
function withoutJudgeStamp(text) {
  const lines = String(text ?? '').split('\n');
  const out = [];
  let skipLevel = 0;
  for (const line of lines) {
    const h = line.match(/^(#{1,6})\s+(.*)$/);
    if (h) {
      if (skipLevel && h[1].length <= skipLevel) skipLevel = 0;
      if (!skipLevel && /^Operator-lane judge\b/i.test(h[2])) {
        skipLevel = h[1].length;
        continue;
      }
    }
    if (!skipLevel) out.push(line);
  }
  return out.join('\n');
}

function operatorLines(rawText) {
  const text = withoutJudgeStamp(rawText);
  const set = new Set();
  const keep = (l) => norm(l).length >= 12 && !NOT_OPERATOR.test(l);
  for (const l of sectionOf(text, OP_HEADING)) if (keep(l)) set.add(norm(l));
  for (const l of String(text ?? '').split('\n'))
    if ((OP_LINE.test(l) || MARKER.test(l)) && keep(l)) set.add(norm(l));
  return set;
}

function addedOperatorText(before, after) {
  const b = operatorLines(before);
  return [...operatorLines(after)].filter((l) => !b.has(l));
}

// A leaving plan's Blocked-by line is cleared by the move itself, so for an operator park
// "question unchanged" means only that no operator text was added. A grill park's questions stay in
// the body: unchanged means each one still reads the same at exit.
const grillQuestionsKept = (entryBody, exitBody) => {
  const exitNorm = norm(exitBody);
  const items = readPlanRecord(entryBody, { basename: 'x.md' }).grill.items;
  return items.every((i) => exitNorm.includes(norm(i.text).slice(0, 80)));
};

// A blocker names a plan only as `plan <id>` / `plans <id>`, never a bare number (a year, an amount).
const NAMES_PLAN = /\bplans?\s+#?\d{3,5}\b/i;

function label(entry) {
  const { lane, body, exit } = entry;
  if (hasApprovalGates(body)) return ['excluded', 'approvalGates frontmatter at entry'];
  if (!exit) return ['unclear', 'still in the lane'];
  const added = addedOperatorText(body, exit.body ?? '');
  if (added.length)
    return ['genuine', `operator text added (${added.length} line(s)): ${added[0].slice(0, 120)}`];
  const unchanged = lane === 'waiting-operator' || grillQuestionsKept(body, exit.body ?? '');
  if (exit.folder === 'waiting-blocked') {
    const bb = blockedByText(exit.body ?? '');
    if (NAMES_PLAN.test(bb))
      return ['wrong', 'left to waiting-blocked naming a plan, no operator text added'];
    return ['unclear', 'waiting-blocked without a named plan'];
  }
  if (WORKING_LANES.includes(exit.folder)) {
    if (unchanged)
      return ['wrong', `back to ${exit.folder}, question unchanged, no operator text added`];
    return ['unclear', `back to ${exit.folder}, question changed`];
  }
  if (exit.folder === 'archive')
    return ['wrong', 'archived with the question never answered, no operator text added'];
  return ['unclear', `exit to ${exit.folder}`];
}

// ── Entries ────────────────────────────────────────────────────────────────────────────────
function findEntries(all) {
  const entries = [];
  for (const [id, states] of all) {
    for (let i = 0; i < states.length; i++) {
      const s = states[i];
      if (!LANES.includes(s.folder)) continue;
      if (s.date < FROM || s.date > TO) continue;
      const prev = i > 0 ? states[i - 1] : null;
      if (prev && prev.folder === s.folder) continue;
      entries.push({
        id,
        lane: s.folder,
        date: s.date,
        commit: s.commit,
        basename: s.basename,
        st: s,
        next: states[i + 1] ?? null,
        prevFolder: prev?.folder ?? null,
      });
    }
  }
  return entries;
}

function shape(entries) {
  fillMasterTexts(entries.flatMap((e) => [e.st, e.next].filter(Boolean)));
  for (const e of entries) {
    e.body = e.st.text ?? '';
    e.blockedBy = blockedByText(e.body);
    e.exit = e.next
      ? { folder: e.next.folder, date: e.next.date, commit: e.next.commit, body: e.next.text ?? '' }
      : null;
    [e.label, e.reason] = label(e);
    // A hold / "operator go" park: the first question carries the hold axis or asks for the go.
    const q = laneQuestions(readPlanRecord(e.body, { basename: e.basename }), {
      to: e.lane,
      blockedBy: e.blockedBy,
    })[0];
    e.hold =
      q?.axis === 'hold' || /\boperator(?:'s)?\s+(?:own\s+|separate\s+)?go\b/i.test(q?.text ?? '');
  }
  entries.sort((a, b) => a.date.localeCompare(b.date) || Number(a.id) - Number(b.id));
  return entries;
}

// ── Judging ────────────────────────────────────────────────────────────────────────────────
function loadJson(p, dflt) {
  try {
    return JSON.parse(readFileSync(p, 'utf8'));
  } catch {
    return dflt;
  }
}
const saveJson = (p, v) => {
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, JSON.stringify(v, null, 1));
};

const keyOf = (e) => e.key ?? `${e.id}|${e.commit}|${e.lane}`;

function pickSample(entries, n) {
  const sorted = [...entries].sort(
    (a, b) => a.date.localeCompare(b.date) || Number(a.id) - Number(b.id),
  );
  if (sorted.length <= n) return sorted;
  const out = [];
  for (let i = 0; i < n; i++) out.push(sorted[Math.floor((i * sorted.length) / n)]);
  return out;
}

function summarize(v) {
  if (!v) return { text: 'not judged', kind: 'not-judged' };
  if (v.status !== 'judged') return { text: 'unjudged', kind: 'unjudged' };
  const total = v.items.length;
  const sess = v.items.filter((i) => i.verdict === 'session').length;
  if (sess === total) return { text: `session ${sess}/${total}`, kind: 'session' };
  return { text: `operator ${total - sess}/${total}`, kind: 'operator' };
}

const laneRules = () => loadCoordConfig(ROOT).operatorLaneJudge.rules;
const instructionsInForce = () =>
  instructionsFingerprint(judgeInstructions({ rules: laneRules() }));

// The checkpoint is keyed by the fingerprint of the full instructions, so a rerun after a change
// to the prompt file or to the project's rules never reuses old verdicts:
// { revisions: { <instructions fingerprint>: { <entry key>: verdict } } }.
function runJudge(toJudge, rev) {
  // The login and the project rules the lane door itself uses (plans 8304, 8627); mode, model and
  // timeout stay this run's own.
  const { loginFolder, rules } = loadCoordConfig(ROOT).operatorLaneJudge;
  const runner = judgeRunnerFromEnv({
    mode: 'stamp',
    model: 'sonnet',
    timeoutMs: 60000,
    loginFolder,
  });
  const store = loadVerdicts();
  const verdicts = (store.revisions[rev] ??= {});
  const failStore = loadJson(FAIL_LOG, { revisions: {} });
  const failures = (failStore.revisions[rev] ??= {});
  const save = () => {
    saveJson(CHECKPOINT, store);
    saveJson(FAIL_LOG, failStore);
  };
  let calls = 0;
  let sinceSave = 0;
  const started = Date.now();
  const budgetMs = (Number(arg('--budget-sec', '0')) || 0) * 1000;
  const mine = SHARD ? toJudge.filter((_, k) => k % SHARD.n === SHARD.i - 1) : toJudge;
  for (const e of mine) {
    if (budgetMs && Date.now() - started > budgetMs) {
      save();
      console.error(`budget reached after ${calls} calls; rerun to resume`);
      process.exit(2);
    }
    const k = keyOf(e);
    if (verdicts[k] && verdicts[k].status === 'judged') continue;
    const rec = readPlanRecord(e.body, { basename: e.basename });
    const v = judgePark(rec, {
      to: e.lane,
      blockedBy: e.blockedBy,
      runner,
      model: 'sonnet',
      rules,
    });
    calls++;
    verdicts[k] = v;
    if (v.status !== 'judged') failures[k] = { id: e.id, lane: e.lane, error: v.error };
    else delete failures[k];
    if (++sinceSave >= 25) {
      save();
      sinceSave = 0;
      console.error(`checkpoint: ${calls} calls this run`);
    }
  }
  save();
  if (SHARD) {
    console.error(
      `shard ${SHARD.i}/${SHARD.n}: ${calls} calls, ${Object.keys(failures).length} failed`,
    );
    process.exit(0);
  }
  return { store, failures, calls };
}

// ── Report ─────────────────────────────────────────────────────────────────────────────────
const pct = (a, b) => (b ? `${Math.round((100 * a) / b)}%` : '—');

function questionTexts(v) {
  return (v?.items ?? []).map((i) => `Q${i.n} ${i.verdict}: ${norm(i.question).slice(0, 260)}`);
}

/** Rows of one revision: a row counts as judged only when a verdict (even a failed one) exists. */
function rowsFor(entries, verdicts, sampled) {
  return entries.map((e) => {
    const v = sampled.has(keyOf(e)) ? (verdicts[keyOf(e)] ?? null) : null;
    const s = summarize(v);
    let agree = '—';
    if (v && (e.label === 'wrong' || e.label === 'genuine')) {
      if (s.kind === 'session') agree = e.label === 'wrong' ? 'yes' : 'no';
      else if (s.kind === 'operator') agree = e.label === 'genuine' ? 'yes' : 'no';
      else agree = 'no';
    }
    return { e, s, agree, v };
  });
}

function statLine(name, r) {
  const sess = r.filter((x) => x.s.kind === 'session').length;
  const op = r.filter((x) => x.s.kind === 'operator').length;
  const un = r.filter((x) => x.s.kind === 'unjudged').length;
  const ag = r.filter((x) => x.agree === 'yes').length;
  return `| ${name} | ${r.length} | ${sess} | ${op} | ${un} | ${pct(ag, r.length)} (${ag}/${r.length}) |`;
}

function tableFor(rows) {
  const judged = (pred) => rows.filter((x) => x.v && pred(x.e));
  return [
    '| class | rows judged | called session | called operator | unjudged | agreement |',
    '|---|---|---|---|---|---|',
    statLine(
      'wrong',
      judged((e) => e.label === 'wrong'),
    ),
    statLine(
      'wrong, hold/"operator go" park',
      judged((e) => e.label === 'wrong' && e.hold),
    ),
    statLine(
      'wrong, all other questions',
      judged((e) => e.label === 'wrong' && !e.hold),
    ),
    statLine(
      'genuine',
      judged((e) => e.label === 'genuine'),
    ),
  ];
}

const METHOD = (sourceMaster, sourceCoord) =>
  `Method. Window ${FROM}..${TO} (entry date). Sources: \`${sourceMaster}\` plan-file history (moves are delete+add) up to the 2026-10-28 cutover, then \`${sourceCoord}\` record history (\`records/<key>.json\`, field \`statusFolder\`). An entry is a state in \`waiting-operator/\` or \`waiting-grill/\` whose previous state was a different folder; its exit is the next state in a different folder. Labels come from script rules only: \`excluded\` = \`approvalGates:\` frontmatter at entry; \`genuine\` = operator-ruling text added between entry and exit (a new line under an "Operator rulings/decisions/answers" heading, a line reporting the operator ruled/decided/answered/approved, or a bracketed [RESOLVED]/[RULED]/[ANSWERED] marker; the judge's own \`## Operator-lane judge\` stamp and lines that say the question was decided in session or not put to the operator do not count); \`wrong\` = no operator text added and the plan went to \`waiting-blocked/\` with \`plan <id>\` / \`plans <id>\` in its Blocked-by, or back to \`ready/\`, \`in-progress/\` or \`pending-approval/\` with the parked question unchanged, or to \`archive/\` with the question never answered (a lane exit clears the Blocked-by line itself, so for an operator park "unchanged" means no operator text was added; a grill park's questions must still read the same); \`unclear\` = everything else (including still in the lane). The judge ran in \`stamp\` mode with model sonnet over every \`wrong\` entry and an equal-sized, evenly spaced sample of \`genuine\` entries (the refusal ships OFF in stamp mode, so this measures the verdicts only). Agreement: a wrong entry agrees when ALL its questions are called \`session\`; a genuine entry agrees when at least one is called \`operator\`; a failed call (\`unjudged\`) counts as a disagreement; a sampled row never reached by the run is "not judged" and is not counted. Target: at least 8 in 10 wrong parks called session, at most 1 in 20 genuine parks called session.`;

function report(entries, store, rev, sampled, meta) {
  const rows = rowsFor(entries, store.revisions[rev] ?? {}, sampled);
  const counts = {};
  for (const e of entries) counts[e.label] = (counts[e.label] ?? 0) + 1;
  const sampledN = rows.filter((x) => sampled.has(keyOf(x.e))).length;
  const judgedN = rows.filter((x) => x.v).length;
  const lines = [
    '# Operator-lane judge calibration (plan 6032)',
    '',
    METHOD(REF_MASTER, REF_COORD),
    '',
    `Entries found: ${entries.length} (${Object.entries(counts)
      .map(([k, v]) => `${k} ${v}`)
      .join(
        ', ',
      )}). Run ${meta.when}; ${meta.calls} judge calls this run; ${judgedN} of ${sampledN} sampled rows have a verdict for this revision; ${Object.keys(meta.failures).length} unjudged on record.`,
    '',
    `## Agreement by class (prompt revision \`${rev}\`)`,
    '',
    ...tableFor(rows),
    '',
    `Prompt revision: \`${rev}\` (the fingerprint of the full judge instructions, as a stamp prints it).`,
    '',
    'Label caveat: the history cannot see a go given in chat, so it cannot tell a wrong park from a genuine "operator go" hold that was answered verbally (the hold leaves the lane and no body text changes). A wrong row counts as a hold/"operator go" park when its first question carries the `[axis: hold]` tag or says "operator go" / "operator\'s go"; those rows are the likeliest label noise and are shown separately above.',
    '',
  ];
  for (const r of Object.keys(store.revisions).filter((x) => x !== rev)) {
    const er = rowsFor(entries, store.revisions[r], sampled);
    if (!er.some((x) => x.v)) continue;
    lines.push(
      `## Earlier revision \`${r}\``,
      '',
      'Same labels as above (the rules in this script), over the rows that revision judged.',
      '',
      ...tableFor(er),
      '',
    );
  }
  lines.push('## Named plans not derivable as wrong, with why', '');
  if (!meta.notDerivable.length)
    lines.push('None: every named plan landed in its expected set.', '');
  else {
    lines.push(
      'The script label for each is what the history shows; none was forced into `wrong`.',
      '',
    );
    for (const n of meta.notDerivable) lines.push(`- ${n}`);
    lines.push('');
  }
  const dis = rows.filter((x) => x.v && x.agree === 'no');
  if (dis.length) {
    lines.push('## Disagreements (questions as the judge saw them)', '');
    for (const x of dis) {
      lines.push(
        `- ${x.e.id} (${x.e.label}${x.e.hold ? ', hold' : ''}, ${x.e.lane}, ${x.e.date}): ${x.s.text}`,
      );
      for (const q of questionTexts(x.v)) lines.push(`  - ${q}`);
    }
    lines.push('');
  }
  lines.push(
    '## Entries',
    '',
    '| plan | entry date | lane | label | judge verdict | agree |',
    '|---|---|---|---|---|---|',
  );
  for (const x of rows)
    lines.push(
      `| ${x.e.id} | ${x.e.date} | ${x.e.lane} | ${x.e.label}${x.e.hold && x.e.label === 'wrong' ? ' (hold)' : ''} | ${x.s.text} | ${x.agree} |`,
    );
  lines.push('');
  return lines.join('\n');
}

// ── Re-label file (plan 6048) ─────────────────────────────────────────────────────────────
const B_TO_LABEL = { session: 'wrong', operator: 'genuine', mixed: 'unclear' };

/** Parse every table whose header carries a "B: today's rules" column. */
export function parseRelabelTables(md) {
  const rows = [];
  let cols = null;
  for (const line of String(md).split('\n')) {
    if (!line.startsWith('|')) {
      cols = null;
      continue;
    }
    const cells = line
      .split('|')
      .slice(1, -1)
      .map((c) => c.trim());
    if (!cols) {
      const lower = cells.map((c) => c.toLowerCase());
      const b = lower.findIndex((c) => c.startsWith("b: today's rules"));
      cols =
        b < 0
          ? { skip: true }
          : {
              plan: lower.indexOf('plan'),
              date: lower.indexOf('park date'),
              lane: lower.indexOf('lane'),
              script: lower.indexOf('script label'),
              b,
            };
      continue;
    }
    if (cols.skip || /^-+$/.test(cells[0].replace(/:/g, ''))) continue;
    rows.push({
      id: cells[cols.plan],
      date: cells[cols.date],
      lane: cells[cols.lane],
      script: cols.script < 0 ? null : (cells[cols.script] ?? null),
      b: String(cells[cols.b] ?? '').toLowerCase(),
    });
  }
  return rows;
}

/** Entries with the re-label's B label applied (copies; the inputs are not changed). */
export function applyRelabel(entries, rows) {
  const stats = { read: rows.length, applied: 0, unmatched: [], mixed: 0, unknown: [] };
  const over = new Map();
  // One row names ONE park: two rows for the same id+date+lane take the parks in order, the
  // same one-to-one rule selectRows uses, so a row never relabels a park it did not name.
  // Twins are told apart by the row's script-label column when it names one of them; a row
  // with an unknown B value still uses up its park so later rows keep their positions.
  const used = new Set();
  const bare = (l) =>
    String(l ?? '')
      .replace(/\s*\(hold\)$/, '')
      .trim();
  for (const r of rows) {
    const free = entries.filter(
      (e) => !used.has(e) && e.id === r.id && e.date === r.date && e.lane === r.lane,
    );
    const hit = free.find((e) => r.script && bare(e.label) === bare(r.script)) ?? free[0];
    if (hit) used.add(hit);
    const label = B_TO_LABEL[r.b];
    if (!label) {
      stats.unknown.push(`${r.id} ${r.date} ${r.lane} (${r.b})`);
      continue;
    }
    if (!hit) {
      stats.unmatched.push(`${r.id} ${r.date} ${r.lane}`);
      continue;
    }
    stats.applied++;
    if (r.b === 'mixed') stats.mixed++;
    over.set(hit, label);
  }
  return { entries: entries.map((e) => (over.has(e) ? { ...e, label: over.get(e) } : e)), stats };
}

/**
 * Every row of an earlier report's "## Entries" table, in order, as
 * { id, date, lane, label, judged }. Not-judged rows are kept so selectRows can pair twins
 * (two parks sharing id+date+lane) with the right entry by position.
 */
export function parseJudgedRows(md) {
  const out = [];
  let inEntries = false;
  for (const line of String(md).split('\n')) {
    if (/^## /.test(line)) inEntries = /^## Entries\b/.test(line);
    if (!inEntries || !/^\| [^|]+ \| \d{4}-\d{2}-\d{2} \|/.test(line)) continue;
    const [id, date, lane, label, verdict] = line
      .split('|')
      .slice(1, -1)
      .map((c) => c.trim());
    out.push({
      id,
      date,
      lane,
      label: label.replace(/\s*\(hold\)$/, ''),
      judged: verdict !== 'not judged',
    });
  }
  return out;
}

/**
 * Pick the entries the judged rows name. Every row (judged or not) consumes the next unused
 * entry with its id+date+lane, so twins pair by position; only judged rows are picked.
 */
export function selectRows(entries, rows) {
  const used = new Set();
  const picked = [];
  const labels = new Map();
  const unmatched = [];
  for (const r of rows) {
    const e = entries.find(
      (x) => !used.has(x) && x.id === r.id && x.date === r.date && x.lane === r.lane,
    );
    if (!e) {
      if (r.judged !== false) unmatched.push(`${r.id} ${r.date} ${r.lane}`);
      continue;
    }
    used.add(e);
    if (r.judged === false) continue;
    picked.push(e);
    if (r.label) labels.set(e, r.label);
  }
  return { picked, labels, unmatched };
}

// ── Fixed cases and stamped verdicts (plan 8627) ──────────────────────────────────────────

/**
 * The parks a case file names, as judgeable rows. `readRecord(plan, commit)` returns the stored
 * record `{ basename, statusFolder, text }` of that plan at that commit.
 */
export function caseRows(cases, readRecord) {
  return cases.map((c) => {
    const expect = Object.entries(c.expect ?? {}).map(([n, verdict]) => [Number(n), verdict]);
    if (!expect.length) throw new Error(`case ${c.name ?? c.plan}: no expected answer`);
    if (c.plan) {
      const rec = readRecord(c.plan, c.commit);
      return {
        id: c.plan,
        name: `${c.plan} \`${c.commit}\``,
        key: `case|${c.plan}|${c.commit}`,
        group: c.group,
        why: c.why,
        expect,
        lane: rec.statusFolder,
        basename: rec.basename,
        body: rec.text,
        blockedBy: blockedByText(rec.text),
      };
    }
    const body = `---\nsummary: ${JSON.stringify(c.summary)}\n---\n\n# ${c.title}\n`;
    return {
      id: 'written',
      name: c.name,
      key: `case|${c.name}|${c.question}|${body}`,
      group: c.group,
      why: c.why,
      expect,
      lane: c.lane,
      basename: '0000-Coord-written-case.md',
      body,
      blockedBy: c.question,
    };
  });
}

/** One line per case question: the expected answer, every answer given, and whether all agree. */
export function scoreCases(rows, verdictsOf) {
  return rows.flatMap((row) => {
    const runs = verdictsOf(row);
    return row.expect.map(([n, want]) => {
      const items = runs.map((v) =>
        v?.status === 'judged' ? v.items.find((i) => i.n === n) : undefined,
      );
      const got = items.map((i) => i?.verdict ?? 'unjudged');
      return { row, n, want, got, items, ok: got.length > 0 && got.every((g) => g === want) };
    });
  });
}

/** The questions of one park whose new verdict differs from the one its stamp holds. */
export function changedVerdicts(stamp, verdict) {
  if (stamp?.status !== 'judged' || verdict?.status !== 'judged') return [];
  return verdict.items
    .map((now) => ({ n: now.n, was: stamp.items.find((i) => i.n === now.n) ?? null, now }))
    .filter(({ was, now }) => was && was.verdict !== now.verdict);
}

const cell = (v) => norm(v ?? '').replaceAll('|', '\\|');

function writeReport(lines) {
  mkdirSync(dirname(OUT), { recursive: true });
  writeFileSync(OUT, `${lines.join('\n')}\n`);
  console.error(`report written to ${OUT}`);
}

function casesMain(file) {
  const repeat = Number(arg('--repeat', '2'));
  if (!Number.isInteger(repeat) || repeat < 1) throw new Error('--repeat must be 1 or more');
  const rows = caseRows(JSON.parse(readFileSync(file, 'utf8')).cases, (plan, commit) =>
    JSON.parse(git(['show', `${commit}:records/${plan}.json`])),
  );
  const runKey = (row, i) => `${row.key}|run ${i + 1}`;
  const times = [...Array(repeat).keys()];
  const rev = instructionsInForce();
  const { store, calls } = runJudge(
    rows.flatMap((row) => times.map((i) => ({ ...row, key: runKey(row, i) }))),
    rev,
  );
  const verdicts = store.revisions[rev];
  const scored = scoreCases(rows, (row) => times.map((i) => verdicts[runKey(row, i)]));
  const wrong = scored.filter((s) => !s.ok);
  writeReport([
    `Instructions \`${rev}\`; ${rows.length} cases, ${scored.length} questions, each judged ${repeat} times; ${scored.length - wrong.length} agree every time.`,
    '',
    '| group | plan and store commit | question | must be | answers | agree | the judge, first run |',
    '|---|---|---|---|---|---|---|',
    ...scored.map(
      ({ row, n, want, got, items, ok }) =>
        `| ${row.group} | ${cell(row.name)} (${cell(row.why)}) | ${n} | ${want} | ${got.join(', ')} | ${ok ? 'yes' : '**no**'} | ${cell(items[0]?.reason)} |`,
    ),
  ]);
  for (const s of wrong) console.error(`differs: ${s.row.name} Q${s.n}: ${s.got.join(', ')}`);
  console.error(`${scored.length - wrong.length} of ${scored.length} agree; judge calls ${calls}`);
  return wrong.length ? 1 : 0;
}

function againstStampsMain() {
  // Stamps exist only since the plan store holds the plans, so master's history is not walked.
  const entries = findEntries(coordStates({ from: FROM }))
    .map((e) => ({ ...e, body: e.st.text ?? '', blockedBy: blockedByText(e.st.text ?? '') }))
    .map((e) => ({ ...e, stamp: readVerdictStamp(e.body) }))
    .filter((e) => e.stamp?.status === 'judged')
    .sort((a, b) => a.date.localeCompare(b.date) || Number(a.id) - Number(b.id));
  const rev = instructionsInForce();
  const { store, calls } = runJudge(LIMIT ? entries.slice(0, LIMIT) : entries, rev);
  const verdicts = store.revisions[rev];
  const judged = entries.filter((e) => verdicts[keyOf(e)]?.status === 'judged');
  const items = judged.flatMap((e) => verdicts[keyOf(e)].items);
  const changed = judged.flatMap((e) =>
    changedVerdicts(e.stamp, verdicts[keyOf(e)]).map((c) => ({ e, ...c })),
  );
  const count = (list, verdict) => list.filter((i) => i.verdict === verdict).length;
  const stamped = judged.flatMap((e) => e.stamp.items);
  writeReport([
    `Instructions \`${rev}\`; parks with a \`judged\` stamp entered ${FROM} to ${TO}: ${entries.length}, judged now: ${judged.length}, questions: ${items.length}.`,
    '',
    `By their stamps ${count(stamped, 'operator')} are the operator's and ${count(stamped, 'session')} the session's. Under these instructions ${count(items, 'operator')} are the operator's and ${count(items, 'session')} the session's. ${changed.length} verdicts changed.`,
    '',
    '| plan | entered | lane | Q | axis | was | now | the judge now | the question |',
    '|---|---|---|---|---|---|---|---|---|',
    ...changed.map(
      ({ e, n, was, now }) =>
        `| ${e.id} \`${e.commit.slice(0, 11)}\` | ${e.date} | ${e.lane} | ${n} | ${now.axis ?? 'none'} | ${was.verdict} | ${now.verdict} | ${cell(now.reason)} | ${cell(now.question).slice(0, 400)} |`,
    ),
  ]);
  console.error(`${changed.length} changed of ${items.length} questions; judge calls ${calls}`);
  return judged.length === entries.length ? 0 : 1;
}

// ── Main ───────────────────────────────────────────────────────────────────────────────────
function main() {
  const cases = arg('--cases');
  if (cases) process.exit(casesMain(cases));
  if (process.argv.includes('--against-stamps')) process.exit(againstStampsMain());
  const t0 = Date.now();
  const ms = masterStates();
  console.error(`master states ${ms.size} ids (${Date.now() - t0} ms)`);
  const cs = coordStates();
  console.error(`coord states ${cs.size} ids (${Date.now() - t0} ms)`);
  const all = mergeTimelines(ms, cs);
  const tl = arg('--timeline');
  if (tl) {
    for (const id of tl.split(',')) {
      const sts = all.get(id) ?? [];
      fillMasterTexts(sts);
      console.error(`== ${id}`);
      for (const st of sts)
        console.error(
          `${st.date} ${st.folder} ${String(st.commit).slice(0, 9)} opLines=${operatorLines(st.text).size} rulings=${sectionOf(st.text, OP_HEADING).length} bb=${norm(blockedByText(st.text ?? '')).slice(0, 110)}`,
        );
    }
    return;
  }
  const found = findEntries(all);
  console.error(`found ${found.length} entries (${Date.now() - t0} ms)`);
  const entries = shape(found);
  const byLabel = (l) => entries.filter((e) => e.label === l);
  const notDerivable = [];
  const expect = (ids, l) => {
    for (const i of ids) {
      if (entries.some((e) => e.id === String(i) && e.label === l)) continue;
      const mine = entries.filter((e) => e.id === String(i));
      const why = mine.length
        ? mine.map((e) => `${e.date} ${e.lane} labelled ${e.label}: ${e.reason}`).join(' | ')
        : 'no entry into either lane in the window';
      notDerivable.push(`${i} (expected ${l}): ${why.slice(0, 420)}`);
    }
  };
  expect(MUST_WRONG, 'wrong');
  expect(MUST_GENUINE, 'genuine');
  expect(MUST_EXCLUDED, 'excluded');
  if (notDerivable.length)
    console.error(
      `WARNING: named plans not derivable in their expected set:\n  ${notDerivable.map((n) => n.slice(0, 160)).join('\n  ')}`,
    );
  console.error(
    `entries ${entries.length}: ` +
      ['excluded', 'genuine', 'wrong', 'unclear']
        .map((l) => `${l} ${byLabel(l).length}`)
        .join(', '),
  );

  const wrong = byLabel('wrong');
  const genuine = byLabel('genuine');
  let toJudge = [...wrong, ...pickSample(genuine, wrong.length)];
  let fromLabels = new Map();
  if (ROWS_FROM) {
    const rows = parseJudgedRows(readFileSync(ROWS_FROM, 'utf8'));
    const sel = selectRows(entries, rows);
    toJudge = sel.picked;
    fromLabels = sel.labels;
    console.error(
      `rows-from: ${rows.filter((r) => r.judged).length} judged rows read, ${sel.picked.length} matched, ${sel.unmatched.length} unmatched` +
        (sel.unmatched.length ? `\n  unmatched: ${sel.unmatched.join('; ')}` : ''),
    );
    // A partial match would compare fewer rows than the earlier report judged (a narrower
    // --from/--to, say), so the before/after numbers would not be like-for-like: refuse.
    if (sel.unmatched.length) {
      console.error('rows-from: refusing a partial match; widen --from/--to to the earlier run');
      process.exit(1);
    }
  }
  const sampled = new Set(toJudge.map(keyOf));
  const rev = instructionsInForce();
  let store = loadJson(CHECKPOINT, { revisions: {} });
  let calls = 0;
  let failures = loadJson(FAIL_LOG, { revisions: {} }).revisions[rev] ?? {};
  if (!NO_JUDGE)
    ({ store, failures, calls } = runJudge(LIMIT ? toJudge.slice(0, LIMIT) : toJudge, rev));
  let scored = entries.map((e) => (fromLabels.has(e) ? { ...e, label: fromLabels.get(e) } : e));
  if (LABELS) {
    const relabel = applyRelabel(scored, parseRelabelTables(readFileSync(LABELS, 'utf8')));
    scored = relabel.entries;
    const st = relabel.stats;
    console.error(
      `labels: ${st.read} rows read, ${st.applied} applied, ${st.unmatched.length} unmatched, ${st.mixed} mixed (left out of scoring)` +
        (st.unmatched.length ? `\n  unmatched: ${st.unmatched.join('; ')}` : '') +
        (st.unknown.length ? `\n  unknown B value: ${st.unknown.join('; ')}` : ''),
    );
  }
  const md = report(scored, store, rev, sampled, {
    calls,
    failures,
    notDerivable,
    when: new Date().toISOString().slice(0, 10),
  });
  mkdirSync(dirname(OUT), { recursive: true });
  writeFileSync(OUT, md);
  saveJson(
    join(SCRATCH, 'operator-lane-judge-calibration-entries.json'),
    entries.map((e) => ({
      id: e.id,
      date: e.date,
      lane: e.lane,
      label: e.label,
      hold: e.hold,
      reason: e.reason,
      added: addedOperatorText(e.body, e.exit?.body ?? ''),
      exit: e.exit && { folder: e.exit.folder, date: e.exit.date },
    })),
  );
  console.error(`report written to ${OUT}; judge calls ${calls}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
