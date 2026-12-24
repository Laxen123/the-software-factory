// scripts/coord/operator-lane-judge.mjs — the independent judge at the operator-lane door
// (plan 6032 D1).
//
// On a move into waiting-operator/ or waiting-grill/, move-plan (and the combined
// `stamp-exec-model … --move` form) asks a fresh model that did not write the parked questions
// whether each one is really the operator's. The call is made by the TOOL, not by the parking
// session, so the session can neither skip it nor answer it for itself.
//
// Placement (plan 6032 S4): this module computes a verdict; it never refuses anything itself.
// plan-record.mjs's `operator-lane-judge` gate reads the verdict through an injected thunk and
// refuses only in `refuse` mode. The CALLER builds the thunk with `makeLaneVerdictMemo`, so the
// model is called at most once per move (a newer-tip recompute reuses the verdict) and never
// inside the store write. The runner is a parameter: library callers default to "no runner",
// which yields `unjudged`; only a CLI entry point builds the real one (`judgeRunnerFromEnv`).
//
// Fail open (plan 6032 session decision 2): no binary, a timeout, a non-zero exit or output that
// does not parse all yield `unjudged`, and the move goes through. A judge failure never changes a
// move's exit code.

import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  WAITING_GRILL_FOLDER,
  WAITING_OPERATOR_FOLDER,
  readFrontmatterScalar,
} from './build-index-lib.mjs';
import { AXIS_TAG_RX } from './axis-tags.mjs';
import { cleanClaudeEnv } from './claude-env.mjs';
import { runNoToolClaudeSync } from './headless-claude.mjs';
import { isApprovalGatePark, readPlanRecord as readPlanRecordLeaf } from './plan-record.mjs';

export const JUDGED_LANES = Object.freeze([WAITING_OPERATOR_FOLDER, WAITING_GRILL_FOLDER]);
export const VERDICT_OPERATOR = 'operator';
export const VERDICT_SESSION = 'session';
export const STATUS_JUDGED = 'judged';
export const STATUS_UNJUDGED = 'unjudged';

// The env seam a CLI reads to pick its runner. `none` means no runner (every park `unjudged`);
// a path names a stub binary or `.mjs` script to run in place of `claude` (the isolated-plan-repo
// test scaffold sets this, so no test can ever reach a real `claude`).
export const JUDGE_COMMAND_ENV = 'COORD_OPERATOR_LANE_JUDGE_CMD';

export const STAMP_HEADING = '## Operator-lane judge';

const PROMPT_PATH = join(dirname(fileURLToPath(import.meta.url)), 'operator-lane-judge-prompt.md');

const PROJECT_RULES_HEADING =
  "This project's own rules. They say what the steps above mean here, and they count as part of them:";

/**
 * The judge's full instructions: the reviewable prompt file beside this module, then the
 * project's own rules (coord config `operatorLaneJudge.rules`, plan 8627).
 */
export function judgeInstructions({ rules } = {}) {
  const general = readFileSync(PROMPT_PATH, 'utf8');
  if (!rules?.length) return general;
  const list = rules.map((r) => `- ${r}`);
  return [general.trimEnd(), '', PROJECT_RULES_HEADING, '', ...list, ''].join('\n');
}

/** A short fingerprint of the full instructions, so a stamp can tell what it was judged under. */
export function instructionsFingerprint(instructions) {
  return createHash('sha1')
    .update(String(instructions).replace(/\r\n/g, '\n'))
    .digest('hex')
    .slice(0, 12);
}

const LEADING_AXIS_RX = new RegExp(`^\\s*${AXIS_TAG_RX.source}`, AXIS_TAG_RX.flags);

function axisOf(text) {
  const m = String(text ?? '').match(AXIS_TAG_RX);
  return m ? m[1].toLowerCase() : null;
}

function stripAxis(text) {
  return String(text ?? '')
    .replace(LEADING_AXIS_RX, '')
    .trim();
}

/**
 * Whether a move into `to` is one this judge reads. Only an approval-gate CARD park is skipped
 * (plan 5250; plan 6563 narrowed it from every park of a plan that declares gates). With no
 * `blockedBy` (the backstop's resting plan), the body's stored Blocked-by line is tested.
 */
export function isJudgedPark(record, to, { blockedBy } = {}) {
  if (!JUDGED_LANES.includes(to)) return false;
  return !isApprovalGatePark(record, { to, blockedBy });
}

/**
 * The parked questions, numbered from 1: the `--blocked-by` line for waiting-operator/, each
 * `## Grill questions` item (with its indented context) for waiting-grill/.
 */
export function laneQuestions(record, { to, blockedBy } = {}) {
  if (to === WAITING_OPERATOR_FOLDER) {
    const text = String(blockedBy ?? record.blockedBy?.text ?? '').trim();
    return text ? [{ n: 1, axis: axisOf(text), text: stripAxis(text), raw: text }] : [];
  }
  if (to === WAITING_GRILL_FOLDER)
    return record.grill.items.map((item, i) => ({
      n: i + 1,
      axis: axisOf(item.text),
      text: [stripAxis(item.text), item.context].filter(Boolean).join('\n'),
      raw: item.opener,
    }));
  return [];
}

function planTitle(text) {
  return (
    String(text ?? '')
      .match(/^# (.+)$/m)?.[1]
      ?.trim() ?? ''
  );
}

function planSummary(text) {
  let v = String(readFrontmatterScalar(String(text ?? ''), 'summary') ?? '').trim();
  if (/^['"]/.test(v)) v = v.slice(1, v.endsWith(v[0]) ? -1 : undefined).replace(/''/g, "'");
  return v;
}

/** A short fingerprint of the parked questions, so a stamp can tell it judged THESE questions. */
export function questionsFingerprint(questions) {
  const h = createHash('sha1');
  for (const q of questions) h.update(`${q.raw}\n${q.text}\n`);
  return h.digest('hex').slice(0, 12);
}

/** The user-turn text the judge reads (its instructions go in as the system prompt). */
export function buildJudgePrompt(record, questions, { to } = {}) {
  const lines = [
    `Plan: ${planTitle(record.text) || record.basename}`,
    `Summary: ${planSummary(record.text) || '(none)'}`,
    `Lane it would park in: ${to}/`,
    '',
    'Questions:',
  ];
  for (const q of questions) {
    const [first, ...rest] = q.text.split('\n');
    lines.push(`${q.n}. [axis: ${q.axis ?? 'none'}] ${first}`);
    for (const r of rest) lines.push(`   ${r.trim()}`);
  }
  return lines.join('\n');
}

/** Parse the judge's reply into `{ fits, items }`, one item per question, or throw. */
export function parseJudgeReply(text, questions) {
  const body = String(text ?? '');
  const start = body.indexOf('{');
  const end = body.lastIndexOf('}');
  if (start < 0 || end < start) throw new Error('no JSON object in the reply');
  const parsed = JSON.parse(body.slice(start, end + 1));
  const replied = Array.isArray(parsed?.items) ? parsed.items : null;
  if (!replied) throw new Error('reply has no items array');
  // Which of the two lanes fits is a side answer: missing or unknown, it is ignored (plan 8627).
  const lane = String(parsed.lane ?? '').replace(/\/$/, '');
  const fits = JUDGED_LANES.includes(lane) ? lane : null;
  const items = questions.map((q) => {
    const it = replied.find((x) => Number(x?.n) === q.n);
    if (!it) throw new Error(`reply has no verdict for question ${q.n}`);
    const verdict = String(it.verdict ?? '').toLowerCase();
    if (verdict !== VERDICT_OPERATOR && verdict !== VERDICT_SESSION)
      throw new Error(`question ${q.n}: verdict "${it.verdict}" is neither operator nor session`);
    return {
      n: q.n,
      axis: q.axis,
      question: q.raw,
      verdict,
      reason: oneLine(it.reason) || '(no reason given)',
      option: verdict === VERDICT_SESSION ? oneLine(it.option) || null : null,
    };
  });
  return { fits, items };
}

function oneLine(v) {
  return v == null ? '' : String(v).replace(/\s+/g, ' ').trim().slice(0, 300);
}

/**
 * Judge one park. `runner(prompt, { systemPrompt })` returns `{ ok, text }` or `{ ok:false, error }`
 * (headless-claude.mjs's shape); null/absent means no runner. Never throws.
 */
export function judgePark(
  record,
  { to, blockedBy, runner, model = null, rules, now = new Date() } = {},
) {
  const date = now.toISOString().slice(0, 10);
  const questions = laneQuestions(record, { to, blockedBy });
  const systemPrompt = judgeInstructions({ rules });
  const base = {
    model,
    date,
    lane: to,
    fingerprint: questionsFingerprint(questions),
    instructions: instructionsFingerprint(systemPrompt),
    fits: null,
  };
  if (!questions.length)
    return { ...base, status: STATUS_UNJUDGED, error: 'no question to judge', items: [] };
  if (typeof runner !== 'function')
    return { ...base, status: STATUS_UNJUDGED, error: 'no judge runner', items: [] };
  let reply;
  try {
    reply = runner(buildJudgePrompt(record, questions, { to }), { systemPrompt });
  } catch (e) {
    reply = { ok: false, error: e.message };
  }
  if (!reply?.ok)
    return {
      ...base,
      status: STATUS_UNJUDGED,
      error: oneLine(reply?.error) || 'runner failed',
      items: [],
    };
  try {
    return { ...base, status: STATUS_JUDGED, ...parseJudgeReply(reply.text, questions) };
  } catch (e) {
    return {
      ...base,
      status: STATUS_UNJUDGED,
      error: `unparseable reply: ${oneLine(e.message)}`,
      items: [],
    };
  }
}

/** The questions a verdict hands back to the session. */
export function sessionItems(verdict) {
  return (verdict?.items ?? []).filter((i) => i.verdict === VERDICT_SESSION);
}

/** One line for the mover when the judge finds that the other operator lane fits, else null. */
export function laneNote(verdict) {
  if (!verdict?.fits || verdict.fits === verdict.lane) return null;
  return (
    `note: the judge finds that ${verdict.fits}/ fits this plan better than ${verdict.lane}/ ` +
    '(waiting-operator/: one yes or no, one pick or one act; waiting-grill/: the operator must ' +
    'first say what they want). Nothing was stopped.'
  );
}

/**
 * A memo the caller hands the gate as its `operatorLaneVerdict` thunk: it calls the judge at most
 * once per question set, and after `freeze()` (the caller's read pass is done) it never calls the
 * runner again — a recompute on a newer tip inside the store write reuses the verdict, or reads
 * `unjudged` if the questions changed under it. `.last` is the verdict to stamp.
 */
export function makeLaneVerdictMemo({ runner, model, rules, now } = {}) {
  const cache = new Map();
  let frozen = false;
  const memo = (record, { to, blockedBy } = {}) => {
    if (!isJudgedPark(record, to, { blockedBy })) return null;
    const key = JSON.stringify([
      to,
      laneQuestions(record, { to, blockedBy }).map((q) => q.raw + q.text),
    ]);
    if (!cache.has(key))
      cache.set(
        key,
        judgePark(record, { to, blockedBy, runner: frozen ? null : runner, model, rules, now }),
      );
    memo.last = cache.get(key);
    return memo.last;
  };
  memo.last = null;
  memo.freeze = () => {
    frozen = true;
  };
  return memo;
}

/** A folder as a stamp may print it: `~/…` inside the home folder, so no full home path is stored. */
function tildeFolder(folder, home) {
  const rel = relative(home, folder);
  return !rel || rel.startsWith('..') || isAbsolute(rel)
    ? folder
    : `~/${rel.replaceAll('\\', '/')}`;
}

/**
 * The real runner for a CLI entry point, from coord config + env. Null when the mode is `off`
 * or the env seam says `none`.
 *
 * The login (plan 8304): a caller that set CLAUDE_CONFIG_DIR keeps it. Otherwise the configured
 * `loginFolder` is used when it exists; with neither, `claude` picks its own default folder. A
 * login that cannot be used is reported as a setup fault naming the folder, so the stamp does not
 * read like a judge that failed on the question.
 */
export function judgeRunnerFromEnv(
  judgeCfg,
  env = process.env,
  { home = homedir(), exists = existsSync } = {},
) {
  if (!judgeCfg || judgeCfg.mode === 'off') return null;
  const cmd = env[JUDGE_COMMAND_ENV];
  if (cmd === 'none') return null;
  let folder = env.CLAUDE_CONFIG_DIR || null;
  if (!folder && judgeCfg.loginFolder) {
    const configured = judgeCfg.loginFolder.replace(/^~(?=\/)/, () => home);
    if (exists(configured)) folder = join(configured);
  }
  const childEnv = cleanClaudeEnv(folder ? { ...env, CLAUDE_CONFIG_DIR: folder } : env);
  return (prompt, { systemPrompt } = {}) => {
    const reply = runNoToolClaudeSync(prompt, {
      systemPrompt,
      model: judgeCfg.model,
      timeoutMs: judgeCfg.timeoutMs,
      command: cmd || 'claude',
      env: childEnv,
    });
    if (reply.ok || !/failed to authenticate/i.test(reply.error)) return reply;
    const shown = folder ? tildeFolder(folder, home) : '~/.claude (the default folder)';
    return {
      ok: false,
      error: `setup fault: the login in ${shown} cannot be used: ${reply.error}`,
    };
  };
}

// ── The stamp ────────────────────────────────────────────────────────────────────────────────

/** The `## Operator-lane judge` section for a verdict (and an override, when one was given). */
export function renderVerdictStamp(verdict, { mode, operatorPark } = {}) {
  const head =
    verdict.status === STATUS_JUDGED
      ? `- Verdict: ${STATUS_JUDGED}`
      : `- Verdict: ${STATUS_UNJUDGED} (${verdict.error ?? 'not judged'})`;
  const meta = [
    verdict.model && `model ${verdict.model}`,
    verdict.date,
    mode && `mode ${mode}`,
    `lane ${verdict.lane}/`,
    verdict.fingerprint && `questions ${verdict.fingerprint}`,
    verdict.instructions && `instructions ${verdict.instructions}`,
  ]
    .filter(Boolean)
    .join(', ');
  const lines = [STAMP_HEADING, '', `${head} — ${meta}`];
  for (const i of verdict.items ?? []) {
    const pick = i.option ? ` (would pick: ${i.option})` : '';
    lines.push(`- Q${i.n} [axis: ${i.axis ?? 'none'}] ${i.verdict} — ${i.reason}${pick}`);
  }
  if (operatorPark) lines.push(`- Override: --operator-park "${oneLine(operatorPark)}"`);
  return lines.join('\n');
}

/** Write (or replace) the verdict section at the end of the body. */
export function stampVerdict(body, verdict, opts = {}) {
  const text = String(body ?? '');
  const section = renderVerdictStamp(verdict, opts);
  const start = text.indexOf(`\n${STAMP_HEADING}\n`);
  if (start < 0) return `${text.trimEnd()}\n\n${section}\n`;
  const next = text.indexOf('\n## ', start + STAMP_HEADING.length + 2);
  const tail = next < 0 ? '' : text.slice(next);
  return `${text.slice(0, start).trimEnd()}\n\n${section}\n${tail}`;
}

/**
 * Read a body's verdict stamp: `{ status, items, sessionCount, override, fingerprint,
 * instructions }` (the last two null when the stamp names none), or null when the plan was
 * never judged (a park from before plan 6032, or a mode-`off` repo). For board-pass, /unblock-lane
 * and the spec-sweep backstop.
 */
export function readVerdictStamp(body) {
  const text = String(body ?? '');
  const start = text.indexOf(`\n${STAMP_HEADING}\n`);
  if (start < 0) return null;
  const next = text.indexOf('\n## ', start + STAMP_HEADING.length + 2);
  const section = text.slice(start, next < 0 ? undefined : next);
  const status = section.match(/^- Verdict: (judged|unjudged)\b/m)?.[1] ?? null;
  const items = [
    ...section.matchAll(/^- Q(\d+) \[axis: ([^\]]*)\] (operator|session) — (.*)$/gm),
  ].map(([, n, axis, verdict, reason]) => ({ n: Number(n), axis, verdict, reason }));
  return {
    status,
    questions: items.length,
    items,
    sessionCount: items.filter((i) => i.verdict === VERDICT_SESSION).length,
    override: /^- Override: /m.test(section),
    fingerprint: section.match(/^- Verdict: .*\bquestions ([0-9a-f]{12})\b/m)?.[1] ?? null,
    instructions: section.match(/^- Verdict: .*\binstructions ([0-9a-f]{12})\b/m)?.[1] ?? null,
  };
}

/**
 * Whether a body carries a `judged` stamp for the questions it parks NOW (review 6bcee8/1531b0),
 * made under the instructions in force NOW (plan 8627): a question edited in place after the park,
 * or changed instructions, leave a stamp whose fingerprint no longer matches, which reads as not
 * judged. An `--operator-park` override always counts: a new verdict would drop its line, and the
 * operator said to park the plan.
 */
export function isStampCurrent(body, { to, rules } = {}) {
  const stamp = readVerdictStamp(body);
  if (stamp?.override) return true;
  if (stamp?.status !== STATUS_JUDGED || !stamp.fingerprint) return false;
  if (stamp.instructions !== instructionsFingerprint(judgeInstructions({ rules }))) return false;
  const record = readPlanRecordLeaf(body);
  return stamp.fingerprint === questionsFingerprint(laneQuestions(record, { to }));
}

// ── The backstop (plan 6032 D4) ──────────────────────────────────────────────────────────────
//
//   node scripts/coord/operator-lane-judge.mjs backstop [--limit <n>] [--out <dir>]
//
// The spec-sweep routine's pass over the operator lanes: every resident of waiting-operator/ or
// waiting-grill/ whose stamp is missing, `unjudged` or made under other instructions is judged
// now, and one with an `--operator-park` override never is (the same judge, the same
// prompt — one judge, two callers). For each, the stamped body is written to <out>/<id>.md and
// the `edit-plan.mjs … --body … --base-sha …` command that applies it is printed, so the write
// goes through the plan store's owning tool. The JSON report on stdout lists every plan whose
// questions all came back `session` (`allSession: true`) — in `stamp` mode the sweep lists them
// as proposals; in `refuse` mode it moves them out with the judge's pick as a session decision.
// Moves nothing itself.
export async function backstop(argv, { root = process.cwd(), env = process.env } = {}) {
  const { readPlanSnapshot, resolvePlanBase } = await import('./plan-store-ref.mjs');
  const { loadCoordConfig } = await import('./coord-config.mjs');
  const { readPlanRecord } = await import('./plan-record.mjs');
  const { mkdirSync, writeFileSync } = await import('node:fs');
  const flag = (name, dflt) => {
    const i = argv.indexOf(name);
    return i < 0 ? dflt : argv[i + 1];
  };
  // 25 per sweep: the repo's batch checkpoint size (CLAUDE.md § Batch ops, "checkpoint to a JSON
  // file every 25 items"), so one sweep is one checkpoint's worth of judge calls.
  const limit = Number(flag('--limit', 25));
  if (!Number.isInteger(limit) || limit < 1)
    throw new Error(`--limit must be a positive integer (got "${flag('--limit', 25)}")`);
  const out = flag('--out', join(root, '.scratch', 'operator-lane-judge'));
  const cfg = loadCoordConfig(root).operatorLaneJudge;
  if (cfg.mode === 'off') {
    console.log(JSON.stringify({ mode: cfg.mode, residentsUnjudged: null, judged: [] }, null, 2));
    return 0;
  }
  const runner = judgeRunnerFromEnv(cfg, env);
  const snapshot = readPlanSnapshot(root);
  const residents = snapshot
    .listPlans()
    .filter((p) => JUDGED_LANES.includes(p.statusFolder))
    .map((p) => ({ plan: p, text: p.text ?? snapshot.io.read(p.path) }))
    .map((r) => ({
      ...r,
      record: readPlanRecord(r.text, {
        basename: r.plan.basename,
        statusFolder: r.plan.statusFolder,
      }),
    }))
    // Approval-gate card parks are filtered BEFORE the limit (review c342e2), so they never use quota.
    .filter(({ plan, record }) => isJudgedPark(record, plan.statusFolder))
    .filter(({ plan, text }) => !isStampCurrent(text, { to: plan.statusFolder, rules: cfg.rules }));
  mkdirSync(out, { recursive: true });
  const report = { mode: cfg.mode, residentsUnjudged: residents.length, judged: [] };
  for (const { plan, text, record } of residents.slice(0, limit)) {
    const verdict = judgePark(record, {
      to: plan.statusFolder,
      runner,
      model: cfg.model,
      rules: cfg.rules,
    });
    const id = plan.basename.match(/^\d+/)?.[0] ?? plan.key;
    // An unjudged verdict is not written back: the plan stays "never judged" for the next sweep.
    let apply = null;
    if (verdict.status === STATUS_JUDGED) {
      const bodyPath = join(out, `${id}.md`);
      writeFileSync(bodyPath, stampVerdict(text, verdict, { mode: cfg.mode }));
      const { baseSha } = resolvePlanBase(root, plan.path, { snapshot });
      apply = `node scripts/edit-plan.mjs ${id} --body ${bodyPath} --base-sha ${baseSha} --message "docs(plans): lane-door judge stamp ${id}"`;
    }
    const session = sessionItems(verdict);
    report.judged.push({
      id,
      lane: plan.statusFolder,
      status: verdict.status,
      allSession: verdict.status === STATUS_JUDGED && session.length === verdict.items.length,
      items: verdict.items.map(({ n, verdict: v, reason, option }) => ({
        n,
        verdict: v,
        reason,
        option,
      })),
      ...(verdict.error ? { error: verdict.error } : {}),
      apply,
    });
  }
  console.log(JSON.stringify(report, null, 2));
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const [verb, ...rest] = process.argv.slice(2);
  if (verb !== 'backstop') {
    console.error(
      'usage: node scripts/coord/operator-lane-judge.mjs backstop [--limit <n>] [--out <dir>]',
    );
    process.exit(2);
  }
  backstop(rest).then(
    (c) => process.exit(c),
    (e) => {
      console.error(`operator-lane-judge: ${e.message}`);
      process.exit(1);
    },
  );
}
