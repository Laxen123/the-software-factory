#!/usr/bin/env node
// scripts/coord/view-blocked.mjs — print the plans in waiting-blocked/ as one ASCII tree of
// what each one waits on (plan 6542). Read-only: the corpus comes from the lint's shared
// loader, and "is this blocker still open" is decided ONLY by blocked-by-lib's classifyBlocked
// with that loader's isShipped + landed-tick release check. This module never tests a folder
// name to decide that a blocker cleared.
//
//   node scripts/coord/view-blocked.mjs            the whole tree
//   node scripts/coord/view-blocked.mjs 4407       only the branch that holds plan 4407
//   node scripts/coord/view-blocked.mjs --reasons  each plan's stored reason under it
//
// Exit codes: 0 a tree (or a one-line answer) printed · 2 unreadable plan store or bad argument.

import { pathToFileURL } from 'node:url';
import {
  classifyBlocked,
  readDeliveryFact,
  liveBlockedByLines,
  blockedReasonFromText,
  STRIKETHROUGH_RX,
} from './blocked-by-lib.mjs';
import { loadCorpus, heartbeatReleaseFor } from './lint-stale-blocked.mjs';
import { parsePlanBasename, truncateText } from './batches-view.mjs';

const TITLE_MAX = 52;

// Plain-word lane labels for a blocker outside waiting-blocked/ (plan 6542 S4).
const LANE_LABEL = new Map([
  ['in-progress', 'in progress'],
  ['ready', 'ready, not started'],
  ['drafts', 'still being discussed'],
  ['pending-approval', 'pending approval'],
  ['waiting-operator', 'waiting on the operator'],
  ['waiting-grill', 'waiting on a grill sitting'],
  ['waiting-date', 'waiting on a date'],
  ['waiting-trip', 'waiting on a trip wire'],
  ['parked', 'parked'],
]);

const numeric = (id) => Number(id);
const byId = (a, b) => numeric(a) - numeric(b) || (a < b ? -1 : a > b ? 1 : 0);
const idOf = (basename) => parsePlanBasename(basename).id || null;

// The reason is read from the LIVE body line, by the same pair the frontmatter mirror is built
// from (liveBlockedByLines + blockedReasonFromText), never from the stored mirror key, which can
// be stale against the body.
const liveReason = (content) =>
  blockedReasonFromText(
    liveBlockedByLines(content).join(' ').replace(STRIKETHROUGH_RX, ' ').trim(),
  );
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

function safeContent(corpus, id) {
  try {
    return corpus.readBlockerContent(id);
  } catch {
    return null;
  }
}

/**
 * pure over the corpus: the tree as data.
 * @returns {{ total:number, roots:object[], children:Map<string,string[]>, nodes:Map<string,object>,
 *   parentOf:Map<string,string>, groups:{ ready:string[], notPlan:string[], cyclic:string[] },
 *   rootById:Map<string,object> }}
 */
export function buildBlockedTree(corpus) {
  const W = corpus.entries;
  const releaseFor = heartbeatReleaseFor(corpus);
  const entryById = new Map();
  for (const e of W) {
    const id = idOf(e.basename);
    if (id) entryById.set(id, e);
  }
  const inW = (id) => entryById.has(id);

  // Classify exactly as the stale-blocked lint does, then map each open blocker to the plan its
  // fold chain ends at (a fold that cannot be followed is shown as the blocker itself).
  const info = new Map();
  for (const [id, e] of entryById) {
    const c = classifyBlocked(
      e.content,
      corpus.statusOf,
      id,
      corpus.isShipped,
      releaseFor(e.content),
    );
    const shown = [];
    for (const open of c.openIds || []) {
      let target = open;
      if (corpus.statusOf(open) === 'archive') {
        const w = corpus.walkFold(open);
        if (w.chain.length && w.stop !== 'cycle' && w.stop !== 'malformed') {
          target = w.chain[w.chain.length - 1];
        }
      }
      // a fold that ends at the waiting plan itself stays as a self-edge (a cycle of one)
      if (!shown.includes(target)) shown.push(target);
    }
    shown.sort(byId);
    info.set(id, { kind: c.kind, shown });
  }

  // Cycle members: plans of W that reach themselves through shown edges inside W.
  const cycle = new Set();
  for (const id of entryById.keys()) {
    const seen = new Set();
    const stack = [...info.get(id).shown];
    while (stack.length) {
      const cur = stack.pop();
      if (cur === id) {
        cycle.add(id);
        break;
      }
      if (seen.has(cur) || !inW(cur)) continue;
      seen.add(cur);
      stack.push(...info.get(cur).shown);
    }
  }

  // Depth: 0 outside W, for a cycle member, and for an empty shown; otherwise 1 + deepest blocker.
  // Cycle members are 0 before the recursion starts, so it has no back edge.
  const depthMemo = new Map();
  const depthOf = (id) => {
    if (!inW(id) || cycle.has(id)) return 0;
    if (depthMemo.has(id)) return depthMemo.get(id);
    const shown = info.get(id).shown;
    let d = 0;
    if (shown.length) d = 1 + Math.max(...shown.map(depthOf));
    depthMemo.set(id, d);
    return d;
  };

  const parentOf = new Map();
  for (const [id, i] of info) {
    if (cycle.has(id) || !i.shown.length) continue;
    const ranked = [...i.shown].sort((a, b) => {
      const dd = depthOf(b) - depthOf(a);
      if (dd) return dd;
      const aa = corpus.statusOf(a) === 'archive' ? 1 : 0;
      const bb = corpus.statusOf(b) === 'archive' ? 1 : 0;
      return aa - bb || byId(a, b);
    });
    parentOf.set(id, ranked[0]);
  }

  // Everything a plan reaches through shown edges (for the `+` list's "already waits on" rule).
  const reach = (start) => {
    const out = new Set();
    const stack = [...(info.get(start)?.shown ?? [])];
    while (stack.length) {
      const cur = stack.pop();
      if (out.has(cur)) continue;
      out.add(cur);
      stack.push(...(info.get(cur)?.shown ?? []));
    }
    return out;
  };

  const title = (id) => {
    const base = inW(id) ? entryById.get(id).basename : corpus.basenameOf(id);
    return base ? truncateText(parsePlanBasename(base).rest, TITLE_MAX) : '';
  };
  const suffixOf = (id) => {
    const status = corpus.statusOf(id);
    if (status == null) return 'no such plan';
    if (status !== 'archive') return '';
    const fact = readDeliveryFact(safeContent(corpus, id) || '');
    if (fact === 'not-delivered') return 'not delivered';
    return fact === 'unverified' ? 'not verified' : 'closed';
  };

  const children = new Map();
  const nodes = new Map();
  for (const [id, e] of entryById) {
    const parent = parentOf.get(id);
    const i = info.get(id);
    const covered = parent ? reach(parent) : new Set();
    const extras = parent
      ? i.shown
          .filter((x) => x !== parent && !covered.has(x))
          .map((x) => ({ id: x, suffix: suffixOf(x) }))
      : [];
    nodes.set(id, {
      id,
      title: title(id),
      kind: i.kind,
      extras,
      waitsOn: i.shown.map((x) => ({ id: x, suffix: suffixOf(x) })),
      reason: liveReason(e.content),
    });
    if (parent) {
      if (!children.has(parent)) children.set(parent, []);
      children.get(parent).push(id);
    }
  }
  for (const list of children.values()) list.sort(byId);

  const size = (id) => {
    let n = 0;
    for (const k of children.get(id) ?? []) n += 1 + size(k);
    return n;
  };

  // Roots: parents outside W.
  const rootIds = [...new Set([...parentOf.values()].filter((p) => !inW(p)))];
  const laneLabel = (id) => {
    const status = corpus.statusOf(id);
    if (status == null) return 'no such plan';
    if (status !== 'archive') return LANE_LABEL.get(status) ?? status;
    const fact = readDeliveryFact(safeContent(corpus, id) || '');
    if (fact === 'not-delivered') return 'merged, work not delivered';
    if (fact === 'unverified') return 'merged, delivery not verified';
    const stop = corpus.walkFold(id).stop;
    if (stop === 'cycle' || stop === 'malformed') return 'folded, fold cannot be followed';
    return 'closed without landing';
  };
  const roots = rootIds
    .map((id) => ({ id, title: title(id), label: laneLabel(id), size: size(id) }))
    .sort((a, b) => b.size - a.size || byId(a.id, b.id));
  const rootById = new Map(roots.map((r) => [r.id, r]));

  // Side groups: a plan of W with no parent. Never dropped, so each plan prints exactly once.
  const groups = { ready: [], notPlan: [], cyclic: [] };
  for (const id of entryById.keys()) {
    if (parentOf.has(id)) continue;
    const kind = info.get(id).kind;
    if (kind === 'promotable' || kind === 'review') groups.ready.push(id);
    else if (kind === 'none') groups.notPlan.push(id);
    else groups.cyclic.push(id);
  }
  for (const g of Object.values(groups)) g.sort(byId);
  const groupOf = new Map();
  for (const [name, ids] of Object.entries(groups)) for (const id of ids) groupOf.set(id, name);

  // Every id some waiting plan lists as an open blocker, with its header facts and its waiters.
  const waiters = new Map();
  for (const [id, n] of nodes) {
    for (const w of n.waitsOn) {
      if (w.id === id) continue; // a plan is never its own waiter
      if (!waiters.has(w.id)) waiters.set(w.id, []);
      waiters.get(w.id).push(id);
    }
  }
  for (const list of waiters.values()) list.sort(byId);
  const blockerHeader = (id) =>
    rootById.get(id) ?? {
      id,
      title: title(id),
      label: laneLabel(id),
      size: waiters.get(id).length,
    };

  return {
    total: W.length,
    roots,
    children,
    nodes,
    parentOf,
    groups,
    groupOf,
    rootById,
    waiters,
    blockerHeader,
  };
}

const extrasText = (extras, lead) =>
  extras.length
    ? `  (${lead} ${extras.map((x) => (x.suffix ? `${x.id} ${x.suffix}` : x.id)).join(', ')})`
    : '';

const nodeText = (n) => `${n.id} ${n.title}`.trimEnd() + extrasText(n.extras, '+');
const rootText = (r) => `${r.id} ${r.title}`.trimEnd() + `  [${r.label}]  ${r.size} waiting`;

/** pure: the tree as printable lines. */
export function renderBlockedTree(tree, { reasons = false, onlyId = null } = {}) {
  const lines = [];
  const kids = (id) => tree.children.get(id) ?? [];

  const sub = (id, prefix) => {
    const list = kids(id);
    list.forEach((kid, idx) => {
      const last = idx === list.length - 1;
      const n = tree.nodes.get(kid);
      lines.push(`${prefix}${last ? '└─' : '├─'} ${nodeText(n)}`);
      const cp = `${prefix}${last ? '   ' : '│  '}`;
      if (reasons && n.reason) lines.push(`${cp}  reason: ${n.reason}`);
      sub(kid, cp);
    });
  };

  // The one header renderer for a plan that has no parent (a side-group top), shared by the full
  // tree and the single-plan view so both show the same advice and waiting-on text.
  const topHeader = (id) => {
    const group = tree.groupOf.get(id);
    const n = tree.nodes.get(id);
    const head = `${id} ${n.title}`.trimEnd();
    if (group === 'ready') {
      const advice =
        n.kind === 'review'
          ? 'review: a non-plan gate also remains'
          : `node scripts/move-plan.mjs ${id} ready`;
      lines.push(`${head}  [${advice}]`);
    } else if (group === 'cyclic') {
      lines.push(`${head}${extrasText(n.waitsOn, 'waiting on')}`);
    } else {
      lines.push(head);
    }
    if ((reasons || group === 'notPlan') && n.reason) lines.push(`   reason: ${n.reason}`);
  };

  const descendants = (id, acc = new Set()) => {
    for (const k of kids(id)) {
      acc.add(k);
      descendants(k, acc);
    }
    return acc;
  };
  // Plans that list `id` as a blocker but do not hang under it.
  const alsoWaited = (id) => {
    const inside = descendants(id);
    const rest = (tree.waiters.get(id) ?? []).filter((w) => !inside.has(w));
    if (!rest.length) return;
    lines.push('', 'Also waited on by:');
    for (const w of rest) lines.push(`  ${nodeText({ ...tree.nodes.get(w), extras: [] })}`);
  };

  if (onlyId !== null) {
    if (tree.rootById.has(onlyId)) {
      lines.push(rootText(tree.rootById.get(onlyId)));
      sub(onlyId, '');
      alsoWaited(onlyId);
      return lines;
    }
    if (!tree.nodes.has(onlyId)) {
      const all = tree.waiters.get(onlyId);
      if (!all) {
        lines.push(`Plan ${onlyId} is not blocked and blocks nothing.`);
        return lines;
      }
      // an open blocker that only shows in + lists: its header, then each plan that lists it
      lines.push(rootText(tree.blockerHeader(onlyId)));
      // a plan already printed inside another listed plan's subtree is not a sibling again
      const inside = new Set();
      for (const w of all) descendants(w, inside);
      const list = all.filter((w) => !inside.has(w));
      list.forEach((w, idx) => {
        const last = idx === list.length - 1;
        const n = tree.nodes.get(w);
        const head = `${w} ${n.title}`.trimEnd();
        lines.push(`${last ? '└─' : '├─'} ${head}${extrasText(n.waitsOn, 'waiting on')}`);
        sub(w, last ? '   ' : '│  ');
      });
      return lines;
    }
    const path = [onlyId];
    while (tree.parentOf.has(path[0])) path.unshift(tree.parentOf.get(path[0]));
    const top = path[0];
    let prefix = '';
    if (tree.rootById.has(top)) lines.push(rootText(tree.rootById.get(top)));
    else topHeader(top);
    for (const id of path.slice(1)) {
      const n = tree.nodes.get(id);
      lines.push(`${prefix}└─ ${nodeText(n)}`);
      prefix += '   ';
      if (reasons && n.reason) lines.push(`${prefix}  reason: ${n.reason}`);
    }
    sub(onlyId, prefix);
    alsoWaited(onlyId);
    return lines;
  }

  if (tree.total === 0) return ['Nothing is blocked.'];
  lines.push(
    `Blocked: ${plural(tree.total, 'plan', 'plans')} behind ${plural(tree.roots.length, 'open plan', 'open plans')}.`,
  );
  for (const r of tree.roots) {
    lines.push('');
    lines.push(rootText(r));
    sub(r.id, '');
  }
  const section = (heading, ids) => {
    if (!ids.length) return;
    lines.push('');
    lines.push(heading);
    for (const id of ids) {
      topHeader(id);
      sub(id, '');
    }
  };
  section('Nothing left blocking:', tree.groups.ready);
  section('Waiting on something that is not a plan:', tree.groups.notPlan);
  section('Blocked on each other:', tree.groups.cyclic);
  return lines;
}

/** `main(argv, deps)`: parse arguments, load the corpus, print, return the exit code. */
export function main(
  argv = process.argv.slice(2),
  { load = () => loadCorpus(), print = console.log, printErr = console.error } = {},
) {
  let reasons = false;
  let onlyId = null;
  for (const arg of argv) {
    if (arg === '--reasons' || arg === 'reasons') reasons = true;
    else if (/^\d{3,}$/.test(arg) && onlyId === null) onlyId = arg;
    else {
      printErr(`view-blocked: argument not understood: ${arg}`);
      printErr('usage: view-blocked.mjs [<plan id>] [--reasons]');
      return 2;
    }
  }
  let corpus;
  try {
    corpus = load();
  } catch (e) {
    printErr(`view-blocked: could not read the plan store: ${e.message}`);
    return 2;
  }
  let lines;
  try {
    lines = renderBlockedTree(buildBlockedTree(corpus), { reasons, onlyId });
  } catch (e) {
    printErr(`view-blocked: could not build the tree: ${e.message}`);
    return 2;
  }
  for (const line of lines) print(line);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(main(process.argv.slice(2)));
}
