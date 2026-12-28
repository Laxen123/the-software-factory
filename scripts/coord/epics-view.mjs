#!/usr/bin/env node
// scripts/coord/epics-view.mjs (plan 6858 tasks 7 and 8)
//
// READ-ONLY views of the epics and of the files many open plans name. An epic is one big goal held
// in its own file in the epics folder (named by its slug, read by epic-file.mjs); a task is a plan that
// names an epic with `epic: <slug>` (and the step it delivers with `epicStep: <n>`). Nothing here
// writes a plan, a claim or a file: the view only reads and prints, and warns about what looks off.
//
// Usage: node scripts/coord/epics-view.mjs [<slug> | --files [--plan <id>[,<id>...]]] [--json]
//   (no argument)  one row per open epic (its tasks by state, the step the work is at, the
//                  tasks waiting for the operator, whether an orchestrator holds it), one
//                  line per epic that is not open, then the count of stand-alone plans
//                  (`epic: none`) and of plans with no usable `epic:` key, then the warnings
//   <slug>         that epic in full: tasks waiting for the operator first, each step with its
//                  tasks, tasks with no step, files two or more of its open tasks name, the
//                  done-when lines, open questions and the next line. A slug with no epic file
//                  prints that, lists the plans that name it, and exits 0.
//   --files        the shared-surface view: per surface from config `sharedSurfaces[]`, every
//                  open plan whose `## Files this plan changes` names a file under it; then any
//                  other file two or more open plans name; then how many open plans list no files
//   --files --plan <id>
//                  one plan against the other open plans, for the review before a build (plan 8466):
//                  the plans whose file lists share a code file with its `## Files this plan changes`
//                  (those reached only through a `may change` list apart and marked), then shared
//                  data as folders with counts, then how many open plans list no files. Docs, the
//                  config's ignored paths and paths only mentioned in a plan's text are left out.
//                  A basename works for an id; a comma list gives one block each from one read
//   --json         the same data as JSON (`{ masterSha, plansSha, epics, parkedEpics, standAlone,
//                  noKey, warnings }`; `--files --json` prints the shared-surface data instead;
//                  with `--plan`, `{ masterSha, plansSha, plan, sharedCode, sharedData, noList,
//                  openPlans }`, where a comma list puts the per-plan keys in a `plans` array)
//
// Where the data comes from: plans through the plan store reader (`currentPlanIo`, which fetches
// the plans ref and master), epic files from master at the commit that read took its policy at
// (both commits are printed, so an old master is visible). A task's state comes from its folder,
// with `parked/` a state of its own; `archive/` is told landed / closed without landing / folded
// by the delivery fact the close-out records and the `foldedInto` key. The archive is read in
// one batch, and only by the modes that count landed work (never by `--files`).
//
// "Open" for the plan counts and for `--files` means every lane except `archive/`, `parked/`
// included. Exit codes: 0 whenever it printed (warnings included); 2 on a usage error (a `--plan`
// id that is not an open plan included); 1 only when the plan store cannot be read at all (printed
// as the fault, never as a partial board).
//
// Generic coord-kit core: no project vocabulary (the shared surfaces come from config).

import { pathToFileURL } from 'node:url';
import { currentPlanIo, planEntries, PLAN_READER_ROOT } from './plan-reader-io.mjs';
import { treeReaderAt } from './coord-git.mjs';
import { currentCheckoutRoot } from './child-env.mjs';
import {
  ALL_PLAN_FOLDERS,
  ARCHIVE_FOLDER,
  IN_PROGRESS_FOLDER,
  PARKED_FOLDER,
  DRAFTS_FOLDER,
  PENDING_APPROVAL_FOLDER,
  READY_FOLDER,
  WAITING_GRILL_FOLDER,
  WAITING_OPERATOR_FOLDER,
  readFrontmatterScalar,
} from './build-index-lib.mjs';
import { readPlanRecord, EPIC_NONE, EPIC_SLUG_RX } from './plan-record.mjs';
import { isShippedArchiveContent } from './blocked-by-lib.mjs';
import { readFoldTarget } from './queue-drain.mjs';
import {
  overlapIgnorePrefixes,
  overlapClassifyConfig,
  classifyOverlapPath,
} from './shared-code-files.mjs';
import { sharedChangedPaths } from './landing-queue-lib.mjs';
import { parseEpicFile, listEpicFiles, EPIC_FOLDER, EPIC_STATUSES } from './epic-file.mjs';
import { readEpicHolders } from './epic-claim.mjs';
import { coordinationSessionId } from './coord-session-id.mjs';

// The task states, in the order the views print them.
const TASK_STATES = Object.freeze([
  'landed',
  'building',
  'ready',
  'waiting',
  'unreviewed',
  'drafting',
  'parked',
  'closed',
  'folded',
]);
// A task in one of these states is open work: it keeps its step from counting as landed.
const OPEN_STATES = new Set(['building', 'ready', 'waiting', 'unreviewed', 'drafting']);
// Counted in an epic row's task total (a folded task's work lands with another plan).
const COUNTED_STATES = TASK_STATES.filter((s) => s !== 'folded');

const TITLE_WIDTH = 60;
const LIST_LIMIT = 8;

const USAGE = 'usage: epics-view.mjs [<slug> | --files [--plan <id>[,<id>...]]] [--json]';

// --- reading the board ------------------------------------------------------------------------

function stateOf(folder, content) {
  if (folder === ARCHIVE_FOLDER) {
    const fold = readFoldTarget(content);
    if (fold.id) return { state: 'folded', foldedInto: fold.id };
    return { state: isShippedArchiveContent(content) ? 'landed' : 'closed' };
  }
  if (folder === IN_PROGRESS_FOLDER) return { state: 'building' };
  if (folder === READY_FOLDER) return { state: 'ready' };
  if (folder === DRAFTS_FOLDER) return { state: 'drafting' };
  if (folder === PENDING_APPROVAL_FOLDER) return { state: 'unreviewed' };
  if (folder === PARKED_FOLDER) return { state: 'parked' };
  return { state: 'waiting' };
}

function titleOf(basename) {
  return basename.replace(/\.md$/i, '').replace(/^\d+-/, '');
}

/**
 * Read the plan store once. `archive` says whether the archive is read too (one batch). Returns
 * `{ masterSha, plansSha, source, cfg, reader, plans }`; a plan is
 * `{ id, basename, title, folder, state, record, content, ... }`. Throws the store's own fault.
 */
function loadBoard(repoDir, { archive }) {
  const io = currentPlanIo(repoDir);
  const root = io.plansRoot ?? PLAN_READER_ROOT;
  const plans = [];
  for (const folder of ALL_PLAN_FOLDERS) {
    if (folder === ARCHIVE_FOLDER && !archive) continue;
    for (const { path, content } of planEntries(io, `${root}/${folder}`)) {
      const basename = path.split('/').pop();
      const id = /^(\d+)-/.exec(basename)?.[1];
      if (!id) continue;
      const record = readPlanRecord(content, { basename, statusFolder: folder });
      const { state, foldedInto } = stateOf(folder, content);
      const plan = {
        id,
        basename,
        title: titleOf(basename),
        folder,
        state,
        record,
        content,
        open: folder !== ARCHIVE_FOLDER,
      };
      if (foldedInto) plan.foldedInto = foldedInto;
      plans.push(plan);
    }
  }
  return {
    masterSha: io.policySha,
    plansSha: io.sha,
    cfg: io.config(),
    reader: treeReaderAt(repoDir, io.policySha),
    plans,
  };
}

// --- the model --------------------------------------------------------------------------------

const sha7 = (sha) => String(sha ?? '').slice(0, 7) || '?';
const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 3)}...` : s);
const idList = (plans, limit = LIST_LIMIT) =>
  plans
    .slice(0, limit)
    .map((p) => p.id)
    .join(', ') + (plans.length > limit ? `, and ${plans.length - limit} more` : '');

function stateLabel(plan) {
  if (plan.state === 'drafting') return 'still being discussed';
  if (plan.state === 'waiting') {
    const why = plan.record.blockedBy.text;
    return `waiting in ${plan.folder}${why ? `: ${clip(why.replace(/\s+/g, ' '), 50)}` : ''}`;
  }
  if (plan.state === 'folded') return `folded into ${plan.foldedInto}`;
  if (plan.state === 'closed') return 'closed without landing';
  return plan.state;
}

function planSummary(plan) {
  return {
    id: plan.id,
    title: plan.title,
    state: plan.state,
    lane: plan.folder,
    epic: plan.record.epic,
    epicStep: plan.record.epicStep,
    market: (readFrontmatterScalar(plan.content, 'market') || '').replace(/^\[|\]$/g, '') || null,
  };
}

function holderOf(holders, slug, me = null) {
  if (holders === null) return { state: 'unknown' };
  const h = holders[slug];
  if (!h || !h.held) return { state: 'not-held' };
  return {
    state: 'held',
    session: h.session,
    host: h.host,
    at: h.at,
    mine: Boolean(me) && h.session === me,
  };
}

function holderText(h) {
  if (h.state === 'unknown') return 'unknown';
  if (h.state === 'not-held') return 'not held';
  if (h.mine) return `held by this session on ${h.host ?? '?'} since ${h.at ?? '?'}`;
  return `held by ${h.session ?? '?'} on ${h.host ?? '?'} since ${h.at ?? '?'}`;
}

function sharedWithin(plans, ignore) {
  // Files two or more of these plans both name, with the plans that name each (the drain's
  // file-against-folder matching, so a folder entry counts for a file inside it).
  const hits = new Map();
  const listed = plans.filter((p) => p.record.fileList.paths.length > 0);
  for (let i = 0; i < listed.length; i++)
    for (let j = i + 1; j < listed.length; j++)
      for (const path of sharedChangedPaths(
        listed[i].record.fileList.paths,
        listed[j].record.fileList.paths,
        ignore,
      )) {
        if (!hits.has(path)) hits.set(path, new Map());
        hits.get(path).set(listed[i].id, listed[i]);
        hits.get(path).set(listed[j].id, listed[j]);
      }
  return hits;
}

function buildEpic(slug, parsed, tasks, holders, board, me = null) {
  const fm = parsed.frontmatter ?? {};
  const status = fm.status && EPIC_STATUSES.includes(fm.status) ? fm.status : 'open';
  const counts = Object.fromEntries(TASK_STATES.map((s) => [s, 0]));
  for (const t of tasks) counts[t.state] += 1;
  const total = COUNTED_STATES.reduce((n, s) => n + counts[s], 0);
  const counted = tasks.filter((t) => t.state !== 'folded');
  const operatorQueue = counted
    .filter((t) => t.folder === WAITING_OPERATOR_FOLDER || t.folder === WAITING_GRILL_FOLDER)
    .map((t) => t.id);
  const steps = parsed.steps.map((s) => {
    const at = counted.filter((t) => t.record.epicStep === s.n);
    const landed =
      at.some((t) => t.state === 'landed') && !at.some((t) => OPEN_STATES.has(t.state));
    return { n: s.n, name: s.name, needs: s.needs, landed, taskIds: at.map((t) => t.id) };
  });
  const atStep = steps.find((s) => !s.landed) ?? null;
  const proofStep = steps.length ? steps[steps.length - 1] : null;
  // plan 6858 review (finding ca8c56): the overlaps are printed only by the `<slug>` mode and carried
  // in the JSON, so they are computed on first read (memoized), never for the text overview.
  let sharedFiles = null;
  const epic = {
    slug,
    title: fm.title || slug,
    summary: fm.summary ?? null,
    status,
    opened: fm.opened ?? null,
    market: fm.market ?? null,
    counts,
    taskTotal: total,
    atStep: atStep ? { n: atStep.n, name: atStep.name } : null,
    proofStep: proofStep
      ? { n: proofStep.n, name: proofStep.name, landed: proofStep.landed }
      : null,
    steps,
    operatorQueue,
    holder: holderOf(holders, slug, me),
    taskIds: tasks.map((t) => t.id),
    get sharedFiles() {
      sharedFiles ??= [
        ...sharedWithin(
          counted.filter((t) => t.open),
          overlapIgnorePrefixes(board.cfg.land),
        ),
      ]
        .map(([path, byId]) => ({ path, planIds: [...byId.keys()].sort() }))
        .sort((a, b) => a.path.localeCompare(b.path));
      return sharedFiles;
    },
    sections: parsed.sections,
    problems: parsed.problems,
  };
  return epic;
}

/**
 * Everything the text and JSON modes print, from one read. `holders` is readEpicHolders' value
 * (or null). Never throws on a malformed epic file or plan key: each is a warning.
 */
function buildModel(board, files, holders, me = null) {
  const warnings = [];
  const warn = (kind, text, extra = {}) => warnings.push({ kind, text, ...extra });

  for (const p of files.problems)
    warn('epic-file-problem', `epic folder: ${p.detail}`, { problemKind: p.kind });

  const slugged = (plan) => {
    const e = plan.record.epic;
    return e && e !== EPIC_NONE && EPIC_SLUG_RX.test(e) ? e : null;
  };
  const tasksBySlug = new Map();
  for (const plan of board.plans) {
    const slug = slugged(plan);
    if (slug) tasksBySlug.set(slug, [...(tasksBySlug.get(slug) ?? []), plan]);
  }

  const epics = [];
  const parkedEpics = [];
  const known = new Set();
  for (const file of files.files) {
    known.add(file.slug);
    const parsed = parseEpicFile(file.text, { basename: `${file.slug}.md` });
    for (const p of parsed.problems)
      warn('epic-file-problem', `${file.slug}.md: ${p.detail}`, {
        epic: file.slug,
        problemKind: p.kind,
      });
    const tasks = tasksBySlug.get(file.slug) ?? [];
    const epic = buildEpic(file.slug, parsed, tasks, holders, board, me);
    if (epic.status === 'open') epics.push(epic);
    else parkedEpics.push(epic);
  }
  epics.sort((a, b) => a.slug.localeCompare(b.slug));
  parkedEpics.sort((a, b) => a.slug.localeCompare(b.slug));

  // Warnings that need the epic and its tasks together.
  for (const epic of [...epics, ...parkedEpics]) {
    const tasks = (tasksBySlug.get(epic.slug) ?? []).filter((t) => t.state !== 'folded');
    const notArchived = tasks.filter((t) => t.open);
    if (epic.status !== 'open') {
      // A parked epic whose tasks are all themselves in parked/ is the healthy parked-market
      // case (plan 6859 sitting record, shortfall #3): no warning. A task in any other open lane
      // that names a non-open epic still warns.
      const stray = notArchived.filter((t) => t.folder !== 'parked');
      if (stray.length)
        warn(
          'epic-not-open',
          `epic "${epic.slug}" is ${epic.status}, and ${stray.length} of its tasks are not archived: ${idList(stray)}`,
          { epic: epic.slug },
        );
      continue;
    }
    const stepNumbers = new Set(epic.steps.map((s) => s.n));
    for (const t of notArchived) {
      if (t.record.epicStep === null) {
        // A malformed epicStep is already named by its own record problem.
        if (!t.record.problems.some((p) => p.field === 'epicStep'))
          warn('task-no-step', `plan ${t.id} names epic "${epic.slug}" but has no epicStep`, {
            epic: epic.slug,
          });
      } else if (!stepNumbers.has(t.record.epicStep))
        warn(
          'task-step-missing',
          `plan ${t.id} names step ${t.record.epicStep} of epic "${epic.slug}", which the epic file does not have`,
          { epic: epic.slug },
        );
    }
    const proof = epic.proofStep;
    if (proof) {
      const others = epic.steps.slice(0, -1);
      if (others.length > 0 && others.every((s) => s.landed) && !proof.landed)
        warn(
          'proof-step-left',
          `epic "${epic.slug}": every step but the proof step has landed (step ${proof.n}, ${proof.name})`,
          { epic: epic.slug },
        );
      if (proof.landed)
        warn(
          'proof-landed-epic-open',
          `epic "${epic.slug}": the proof step has landed and the epic is still open`,
          { epic: epic.slug },
        );
    }
    const openTasks = tasks.filter((t) => OPEN_STATES.has(t.state));
    if (openTasks.length === 0 && !(proof && proof.landed))
      warn(
        'open-epic-idle',
        `epic "${epic.slug}" is open with no open task and no landed proof step`,
        { epic: epic.slug },
      );
  }

  // Plans that name an epic with no file: one line per slug.
  const noFile = [];
  for (const [slug, tasks] of [...tasksBySlug].sort(([a], [b]) => a.localeCompare(b))) {
    if (known.has(slug)) continue;
    const named = tasks.filter((t) => t.open);
    if (named.length === 0) continue;
    noFile.push({ slug, planIds: named.map((t) => t.id) });
    warn(
      'epic-no-file',
      `epic "${slug}" has no file on master (${EPIC_FOLDER}/${slug}.md); named by ${named.length} plan(s): ${idList(named)}`,
      { epic: slug },
    );
  }

  // The two keys on each open plan: counts, and the record problems.
  let standAlone = 0;
  let noKey = 0;
  for (const plan of board.plans) {
    if (!plan.open) continue;
    for (const p of plan.record.problems)
      if (p.field === 'epic' || p.field === 'epicStep')
        warn('plan-key-problem', `plan ${plan.id}: ${p.field}: ${p.detail}`);
    if (plan.record.epic === EPIC_NONE) standAlone += 1;
    else if (!slugged(plan)) noKey += 1;
  }

  return { epics, parkedEpics, standAlone, noKey, warnings, noFile, tasksBySlug };
}

// --- text rendering ---------------------------------------------------------------------------

function countsText(epic) {
  return TASK_STATES.map((s) => `${s} ${epic.counts[s]}`).join(' | ');
}

function renderOverview(model, head) {
  const lines = [head, ''];
  lines.push(`OPEN EPICS (${model.epics.length})`);
  if (model.epics.length === 0 && model.parkedEpics.length === 0)
    lines.push('  there are no epic files on this master');
  for (const e of model.epics) {
    lines.push(`  ${e.slug}: ${e.title}`);
    lines.push(`    tasks ${e.taskTotal}: ${countsText(e)}`);
    const at = e.atStep
      ? `at step ${e.atStep.n} of ${e.steps.length} (${e.atStep.name})`
      : e.steps.length
        ? `all ${e.steps.length} steps landed`
        : 'no steps in the file';
    lines.push(
      `    ${at} | waiting for the operator ${e.operatorQueue.length} | holder: ${holderText(e.holder)}`,
    );
  }
  if (model.parkedEpics.length) {
    lines.push('', `EPICS NOT OPEN (${model.parkedEpics.length})`);
    for (const e of model.parkedEpics) {
      const notArchived = (model.tasksBySlug.get(e.slug) ?? []).filter(
        (t) => t.open && t.state !== 'folded',
      ).length;
      lines.push(
        `  ${e.slug}: ${e.title} | ${e.status} | tasks ${e.taskTotal} (${notArchived} not archived)`,
      );
    }
  }
  lines.push(
    '',
    `Stand-alone plans (epic: none): ${model.standAlone}`,
    `Plans with no usable epic: key: ${model.noKey}`,
  );
  return lines;
}

function renderWarnings(warnings) {
  if (warnings.length === 0) return ['', 'WARNINGS (0)'];
  return ['', `WARNINGS (${warnings.length})`, ...warnings.map((w) => `  [${w.kind}] ${w.text}`)];
}

function planLine(plan) {
  return `${plan.id} ${clip(plan.title, TITLE_WIDTH)}  [${stateLabel(plan)}]`;
}

function sectionLines(title, text) {
  if (!text) return [];
  return ['', `${title}:`, ...text.split('\n').map((l) => `  ${l}`.trimEnd())];
}

function renderEpic(model, epic, head) {
  const tasks = (model.tasksBySlug.get(epic.slug) ?? []).sort(
    (a, b) => Number(a.id) - Number(b.id),
  );
  const lines = [head, ''];
  lines.push(
    `epic ${epic.slug}: ${epic.title}`,
    `  status ${epic.status}${epic.opened ? ` | opened ${epic.opened}` : ''}${epic.market ? ` | market ${epic.market}` : ''}`,
    `  holder: ${holderText(epic.holder)}`,
    `  tasks ${epic.taskTotal}: ${countsText(epic)}`,
  );
  if (epic.summary) lines.push(`  ${epic.summary}`);
  const queued = tasks.filter((t) => epic.operatorQueue.includes(t.id));
  if (queued.length) {
    lines.push('', `WAITING FOR THE OPERATOR (${queued.length})`);
    for (const t of queued) lines.push(`  ${planLine(t)}`);
  }
  lines.push('', `STEPS (${epic.steps.length})`);
  if (epic.steps.length === 0) lines.push('  the epic file has no readable steps');
  const proofN = epic.proofStep?.n;
  for (const s of epic.steps) {
    lines.push(
      `  step ${s.n}: ${s.name}${s.n === proofN ? ' (proof step)' : ''} | ${s.landed ? 'landed' : 'not landed'} | needs ${s.needs.length ? s.needs.join(', ') : '-'}`,
    );
    const at = tasks.filter((t) => t.record.epicStep === s.n);
    if (at.length === 0) lines.push('    no task yet');
    for (const t of at) lines.push(`    ${planLine(t)}`);
  }
  const stepNumbers = new Set(epic.steps.map((s) => s.n));
  const loose = tasks.filter(
    (t) => t.record.epicStep === null || !stepNumbers.has(t.record.epicStep),
  );
  if (loose.length) {
    lines.push('', `TASKS WITH NO STEP, OR A STEP THE FILE LACKS (${loose.length})`);
    for (const t of loose)
      lines.push(
        `  ${planLine(t)}${t.record.epicStep !== null ? ` | names step ${t.record.epicStep}` : ''}`,
      );
  }
  if (epic.sharedFiles.length) {
    lines.push('', `FILES TWO OR MORE OF ITS OPEN TASKS NAME (${epic.sharedFiles.length})`);
    for (const f of epic.sharedFiles) lines.push(`  ${f.path}: plans ${f.planIds.join(', ')}`);
  }
  lines.push(...sectionLines('Done when', epic.sections.doneWhen));
  lines.push(...sectionLines('Open questions for the operator', epic.sections.openQuestions));
  lines.push(...sectionLines('Next', epic.sections.next));
  const mine = model.warnings.filter((w) => w.epic === epic.slug);
  lines.push(
    '',
    `WARNINGS FOR THIS EPIC (${mine.length})`,
    ...mine.map((w) => `  [${w.kind}] ${w.text}`),
  );
  return lines;
}

function renderNoFile(model, slug, head) {
  const plans = (model.tasksBySlug.get(slug) ?? []).sort((a, b) => Number(a.id) - Number(b.id));
  const lines = [head, '', `epic ${slug}: no file ${EPIC_FOLDER}/${slug}.md on this master`];
  if (plans.length === 0) lines.push('  no plan names this epic either');
  else {
    lines.push(`  ${plans.length} plan(s) name it:`);
    for (const p of plans) lines.push(`    ${planLine(p)}`);
  }
  return lines;
}

// --- the shared-surface view ------------------------------------------------------------------

function buildFilesModel(board) {
  const open = board.plans.filter((p) => p.open);
  const surfaces = board.cfg.sharedSurfaces ?? [];
  const byId = (a, b) => Number(a.id) - Number(b.id);
  const surfaceRows = surfaces.map((s) => {
    const listed = open.filter(
      (p) => sharedChangedPaths(p.record.fileList.paths, s.prefixes, []).length > 0,
    );
    // The file list is the only place a plan declares what it changes; a plan that names a path
    // under the surface only in its text is shown apart, as a plain substring match of the prefixes.
    const textOnly = open
      .filter((p) => !listed.includes(p) && s.prefixes.some((pre) => p.content.includes(pre)))
      .sort(byId)
      .map((p) => ({
        ...planSummary(p),
        fileList: !p.record.fileList.present
          ? 'none'
          : p.record.fileList.paths.length > 0
            ? 'other-files'
            : 'no-readable-entry',
      }));
    return {
      name: s.name,
      rule: s.rule,
      prefixes: s.prefixes,
      plans: listed.sort(byId).map(planSummary),
      textOnly,
    };
  });
  const ignore = overlapIgnorePrefixes(board.cfg.land);
  const underSurface = (path) =>
    surfaces.some((s) => s.prefixes.some((pre) => path.startsWith(pre)));
  const shared = [...sharedWithin(open, ignore)]
    .filter(([path]) => !underSurface(path))
    .map(([path, byId]) => ({
      path,
      plans: [...byId.values()].sort((a, b) => Number(a.id) - Number(b.id)).map(planSummary),
    }))
    .sort((a, b) => a.path.localeCompare(b.path));
  return {
    masterSha: board.masterSha,
    plansSha: board.plansSha,
    surfaces: surfaceRows,
    sharedFiles: shared,
    noList: noListOf(open),
    openPlans: open.length,
  };
}

const hasFileList = (plan) => plan.record.fileList.paths.length > 0;

function noListOf(plans) {
  const ids = plans.filter((p) => !hasFileList(p)).map((p) => p.id);
  return { count: ids.length, planIds: ids.sort((a, b) => Number(a) - Number(b)) };
}

function stateWord(s) {
  return s.state === 'waiting' ? `waiting in ${s.lane}` : s.state;
}

function summaryLine(s) {
  return `${s.id} ${clip(s.title, TITLE_WIDTH)} | epic ${s.epic ?? '-'} | market ${s.market ?? '-'} | ${stateWord(s)}`;
}

const TEXT_ONLY_WORDS = {
  none: 'no file list',
  'other-files': 'not in its file list',
  'no-readable-entry': 'its file list has no readable entry',
};

function renderFiles(fm, head) {
  const lines = [head, ''];
  for (const s of fm.surfaces) {
    lines.push(`SHARED SURFACE: ${s.name} (${s.prefixes.join(', ')})`, `  rule: ${s.rule}`);
    if (s.plans.length === 0 && s.textOnly.length === 0)
      lines.push('  no open plan names a file under it');
    else if (s.plans.length === 0) lines.push('  no open plan lists a file under it');
    for (const p of s.plans) lines.push(`  ${summaryLine(p)}`);
    if (s.textOnly.length) {
      lines.push(
        '  These open plans name a path under this surface in their text only, and may only mention it:',
      );
      for (const p of s.textOnly)
        lines.push(`    ${summaryLine(p)} | ${TEXT_ONLY_WORDS[p.fileList]}`);
    }
    lines.push('');
  }
  if (fm.surfaces.length === 0) lines.push('No shared surfaces are listed in config.', '');
  lines.push(`OTHER FILES TWO OR MORE OPEN PLANS NAME (${fm.sharedFiles.length})`);
  for (const f of fm.sharedFiles)
    lines.push(`  ${f.path} | ${f.plans.map((p) => `${p.id} (${stateWord(p)})`).join(', ')}`);
  lines.push(
    '',
    `Open plans that list no files: ${fm.noList.count} of ${fm.openPlans}${
      fm.noList.count ? ` (${idListIds(fm.noList.planIds)})` : ''
    }`,
  );
  return lines;
}

function idListIds(ids, limit = 40) {
  return (
    ids.slice(0, limit).join(', ') + (ids.length > limit ? `, and ${ids.length - limit} more` : '')
  );
}

// --- one plan against the others (plan 8466) --------------------------------------------------

/**
 * What `asked` shares with one other open plan, or null. A path is `possible` when only a
 * `may change` list (either plan's) puts it in common.
 */
function sharedWithPlan(asked, other, rules) {
  const a = asked.record.fileList;
  const b = other.record.fileList;
  const definite = new Set(sharedChangedPaths(a.definite, b.definite, []));
  const code = [];
  const folders = new Map();
  for (const path of sharedChangedPaths(a.paths, b.paths, [])) {
    const kind = classifyOverlapPath(path, rules);
    if (kind === 'left-out') continue;
    const possible = !definite.has(path);
    if (kind === 'code') {
      code.push({ path, possible });
      continue;
    }
    // Data is counted per folder: a reviewer asks which stores two plans share, not which files.
    const isFolder = path.endsWith('/');
    const folder = isFolder ? path : path.slice(0, path.lastIndexOf('/') + 1) || './';
    const row = folders.get(folder) ?? {
      folder,
      class: kind,
      files: 0,
      possibleFiles: 0,
      folderEntry: false,
    };
    if (isFolder) row.folderEntry = true;
    else {
      row.files += 1;
      if (possible) row.possibleFiles += 1;
    }
    folders.set(folder, row);
  }
  if (code.length === 0 && folders.size === 0) return null;
  return {
    code,
    folders: [...folders.values()].sort((x, y) => x.folder.localeCompare(y.folder)),
  };
}

function buildPlanBlock(asked, open, rules) {
  const sharedCode = [];
  const sharedData = [];
  for (const other of open) {
    if (other.id === asked.id) continue;
    const shared = sharedWithPlan(asked, other, rules);
    if (!shared) continue;
    const summary = planSummary(other);
    if (shared.code.length)
      sharedCode.push({
        ...summary,
        possibleOnly: shared.code.every((c) => c.possible),
        paths: shared.code,
      });
    if (shared.folders.length) sharedData.push({ ...summary, folders: shared.folders });
  }
  return {
    plan: { ...planSummary(asked), hasFileList: hasFileList(asked) },
    sharedCode,
    sharedData,
  };
}

/** The asked names as open plans, in the order given; the names that are none come back apart. */
function findOpenPlans(open, names) {
  const found = [];
  const missing = [];
  for (const name of names) {
    const id = /^\d+/.exec(name)[0];
    const plan = open.find(
      (p) => p.id === id && (name === id || p.basename === `${name.replace(/\.md$/, '')}.md`),
    );
    if (!plan) missing.push(name);
    else if (!found.includes(plan)) found.push(plan);
  }
  return { found, missing };
}

const planHead = (p) => `${p.id} ${clip(p.title, TITLE_WIDTH)} | ${stateWord(p)}`;

function folderText(f) {
  const parts = [];
  if (f.files) {
    const maybe = f.possibleFiles ? ` (${f.possibleFiles} through a may-change list)` : '';
    parts.push(`${f.files} file${f.files === 1 ? '' : 's'}${maybe}`);
  }
  if (f.folderEntry) parts.push('the folder itself is listed by both');
  return `${f.folder}: ${parts.join(', ')}`;
}

function renderPlanBlock({ plan, sharedCode, sharedData }) {
  const lines = [`PLAN ${planHead(plan)}`];
  if (!plan.hasFileList)
    return [
      ...lines,
      `  ${plan.id} has no file list or no readable entry: nothing to compare, so what it shares is unknown.`,
    ];
  const codeRows = (rows) =>
    rows.flatMap((p) => [
      `  ${planHead(p)}`,
      ...p.paths.map((c) => `    ${c.path}${c.possible ? ' (may change)' : ''}`),
    ]);
  const definite = sharedCode.filter((p) => !p.possibleOnly);
  const possible = sharedCode.filter((p) => p.possibleOnly);
  lines.push('', `SAME CODE FILES (${definite.length})`, ...codeRows(definite));
  if (sharedCode.length === 0) lines.push('  No other open plan shares a code file with it.');
  if (possible.length)
    lines.push('', `ONLY THROUGH A "MAY CHANGE" LIST (${possible.length})`, ...codeRows(possible));
  lines.push('', `SHARED DATA, by folder (${sharedData.length})`);
  if (sharedData.length === 0) lines.push('  No shared data.');
  for (const p of sharedData)
    lines.push(`  ${planHead(p)}`, ...p.folders.map((f) => `    ${folderText(f)}`));
  return lines;
}

/** The `--plan` mode: one block per asked plan, from the one store read. Returns the exit code. */
function printPlans(board, opts, { head, out, err }) {
  const open = board.plans.filter((p) => p.open).sort((a, b) => Number(a.id) - Number(b.id));
  const { found, missing } = findOpenPlans(open, opts.plans);
  if (missing.length) {
    err(`epics-view: not an open plan: ${missing.join(', ')}`);
    return 2;
  }
  const rules = overlapClassifyConfig(board.cfg);
  const blocks = found.map((p) => buildPlanBlock(p, open, rules));
  const noList = noListOf(open);
  if (opts.json) {
    const { masterSha, plansSha } = board;
    // The shape follows what was typed, so a list that repeats one id stays a list.
    const body = opts.plans.length > 1 ? { plans: blocks } : blocks[0];
    out(JSON.stringify({ masterSha, plansSha, ...body, noList, openPlans: open.length }, null, 2));
    return 0;
  }
  const count = noList.count ? ` (${idListIds(noList.planIds)})` : '';
  [
    head,
    ...blocks.flatMap((b) => ['', ...renderPlanBlock(b)]),
    '',
    `Open plans with no file list or no readable entry: ${noList.count} of ${open.length}${count}`,
  ].forEach((l) => out(l));
  return 0;
}

// --- entry ------------------------------------------------------------------------------------

// One `--plan` entry: an id, or a plan basename.
const PLAN_NAME_RX = /^\d+(-[^/\\]+)?$/;

function parseArgs(argv) {
  const opts = { files: false, json: false, slug: null, plans: null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--files') opts.files = true;
    else if (arg === '--plan') {
      if (opts.plans) return { error: '--plan can be given once (use a comma list)' };
      const value = argv[++i];
      if (value === undefined || value.startsWith('-')) return { error: '--plan needs a plan id' };
      opts.plans = value.split(',');
      const bad = opts.plans.find((p) => !PLAN_NAME_RX.test(p));
      if (bad !== undefined) return { error: `"${bad}" is not a plan id` };
    } else if (arg === '--json') opts.json = true;
    else if (arg.startsWith('-')) return { error: `unknown flag ${arg}` };
    else if (opts.slug !== null) return { error: 'only one slug can be given' };
    else opts.slug = arg;
  }
  if (opts.files && opts.slug !== null) return { error: '--files takes no slug' };
  if (opts.plans && !opts.files) return { error: '--plan goes with --files' };
  if (opts.slug !== null && !EPIC_SLUG_RX.test(opts.slug))
    return { error: `"${opts.slug}" is not an epic slug (lowercase words joined by dashes)` };
  return { opts };
}

/**
 * Run the view and return the exit code. `repoDir` is the checkout whose origin is read (default:
 * the current checkout); `out` / `err` take one line; `readHolders` is the epic-claim reader;
 * `sessionId` is the current session identity (default: the coordination session id of the
 * environment; a holder equal to it prints as "this session"); `cfgOverlay` lays config keys over the ones master carries, for a check run before a config
 * change has landed on master.
 */
export function main(
  argv = process.argv.slice(2),
  {
    repoDir,
    out = (s) => console.log(s),
    err = (s) => console.error(s),
    readHolders = readEpicHolders,
    sessionId = undefined,
    cfgOverlay = null,
  } = {},
) {
  const parsed = parseArgs(argv);
  if (parsed.error) {
    err(`epics-view: ${parsed.error}. ${USAGE}`);
    return 2;
  }
  const { opts } = parsed;
  try {
    const dir = repoDir ?? currentCheckoutRoot();
    const board = loadBoard(dir, { archive: !opts.files });
    if (cfgOverlay) board.cfg = { ...board.cfg, ...cfgOverlay };
    const head = `master ${sha7(board.masterSha)} | plans ${sha7(board.plansSha)}`;
    const emit = (lines) => lines.forEach((l) => out(l));

    if (opts.plans) return printPlans(board, opts, { head, out, err });

    if (opts.files) {
      const fm = buildFilesModel(board);
      if (opts.json) out(JSON.stringify(fm, null, 2));
      else emit(renderFiles(fm, head));
      return 0;
    }

    const files = listEpicFiles(board.reader);
    const holders = readHolders(dir);
    const me = sessionId === undefined ? coordinationSessionId(process.env) : sessionId;
    const model = buildModel(board, files, holders, me);

    if (opts.slug !== null) {
      const epic = [...model.epics, ...model.parkedEpics].find((e) => e.slug === opts.slug);
      const named = (model.tasksBySlug.get(opts.slug) ?? []).sort(
        (a, b) => Number(a.id) - Number(b.id),
      );
      if (opts.json) {
        out(
          JSON.stringify(
            {
              masterSha: board.masterSha,
              plansSha: board.plansSha,
              slug: opts.slug,
              file: Boolean(epic),
              epic: epic ? epic : null,
              plans: named.map(planSummary),
              warnings: epic ? model.warnings.filter((w) => w.epic === opts.slug) : [],
            },
            null,
            2,
          ),
        );
      } else emit(epic ? renderEpic(model, epic, head) : renderNoFile(model, opts.slug, head));
      return 0;
    }

    if (opts.json) {
      out(
        JSON.stringify(
          {
            masterSha: board.masterSha,
            plansSha: board.plansSha,
            epics: model.epics,
            parkedEpics: model.parkedEpics,
            standAlone: model.standAlone,
            noKey: model.noKey,
            warnings: model.warnings,
          },
          null,
          2,
        ),
      );
    } else emit([...renderOverview(model, head), ...renderWarnings(model.warnings)]);
    return 0;
  } catch (e) {
    err(
      `epics-view: the plan store could not be read${e?.code ? ` (${e.code})` : ''}: ${e?.message ?? e}`,
    );
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(main(process.argv.slice(2)));
}
