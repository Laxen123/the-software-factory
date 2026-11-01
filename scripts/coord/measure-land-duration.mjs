#!/usr/bin/env node
import { gitExec } from './child-env.mjs';
// scripts/coord/measure-land-duration.mjs — how long does a land actually take? (plan 2443)
//
// Read-only. Mines `origin/master`'s pushed history for the spine's own phase markers and
// reports per-phase wall-clock (see land-duration-lib.mjs for the marker contract and why the
// numbers are skew-free). Nothing is written, fetched, or mutated — run it from any checkout.
//
// TWO HISTORIES since plan 3973 (D5). The queue verbs (`coord(queue): enqueue/dequeue/
// mark-in-land …`) stopped committing to master on the cut-over and became commits on the coord
// ref `refs/heads/coord/landing-queue` (local view `refs/remotes/origin/coord/landing-queue`),
// each carrying the SAME subject and the queue doc as its one tree entry. So the marker timeline
// is the UNION of master's log (the merges, plus every pre-cut-over marker) and the ref's log
// (every post-cut-over marker), and a depth snapshot is read at `<sha>:landing-queue.md` for a
// ref commit and at `<sha>:docs/handoff/landing-queue.md` for a master one. The parsers are
// unchanged. A checkout whose tracking ref is missing (never fetched) simply contributes no
// post-cut-over markers — `git fetch origin` refreshes it on a full clone.
//
//   node scripts/coord/measure-land-duration.mjs                 # last 30 days, table + summary
//   node scripts/coord/measure-land-duration.mjs --days 7        # narrower window
//   node scripts/coord/measure-land-duration.mjs --json          # machine-readable
//   node scripts/coord/measure-land-duration.mjs --limit 20      # only the 20 newest lands in the table
//   node scripts/coord/measure-land-duration.mjs --by-shape      # SLOW: bucket tip→merge by diff shape
//   node scripts/coord/measure-land-duration.mjs --by-depth      # SLOW: split by depth-at-enqueue,
//                                                         #   + did a waiter ever arrive behind it
//
// SHALLOW CLONES. A cloud container clones shallow (~60 commits), which is far too little
// history to measure anything. The script says so rather than reporting a confident number off
// three samples: deepen first with `git fetch --deepen=4000 origin master`.
//
// THE SPLIT THIS CANNOT DO. `tip→merge` bundles the post-rebase force-push's gate battery with
// the ephemeral merge worktree's checkout; commit timestamps cannot separate them. For that
// split, read the `phases[]` block in `.scratch/done-worktree-<slug>.result.json` — the spine
// stamps its own step boundaries there (plan 2443), with `merge` naming the ephemeral-worktree
// term directly.

import { pathToFileURL } from 'node:url';
// plan 3973 D5: the queue ref's local view + the ONE place that knows the doc's name in its tree.
import { QUEUE_REF_LOCAL, readDocAtSha, readQueueDoc } from './landing-queue-ref.mjs';
import {
  DEPTH_BUCKETS,
  SHAPES,
  attributeLands,
  classifyDiffShape,
  fmtDuration,
  joinQueueDepth,
  parseCommitLog,
  parseQueueAudit,
  parseQueueDepth,
  slotAcquisitions,
  summarize,
  summarizeByDepth,
  summarizeByShape,
} from './land-duration-lib.mjs';

function git(args, cwd = process.cwd(), opts = {}) {
  return gitExec(cwd, args, opts);
}
// A probe whose failure is an expected answer (a path absent at that commit) must not print
// git's `fatal:` line for every pre-cut-over sha the ref-first read misses.
const QUIET = { stdio: ['ignore', 'pipe', 'pipe'] };

export function readLands({
  days = 30,
  cwd = process.cwd(),
  ref = 'origin/master',
  queueRef = QUEUE_REF_LOCAL,
} = {}) {
  const raw = git(['log', ref, `--since=${days}.days.ago`, '--format=%H|%ct|%P|%s'], cwd);
  const commits = parseCommitLog(raw);
  // The post-cut-over markers (plan 3973 D5). A missing tracking ref is "no such history here",
  // not an error — the master half still measures every pre-cut-over land.
  let queueCommits = [];
  if (queueRef) {
    try {
      queueCommits = parseCommitLog(
        git(['log', queueRef, `--since=${days}.days.ago`, '--format=%H|%ct|%P|%s'], cwd, QUIET),
      )
        // Where this commit's queue doc lives, carried forward so the depth join reads each
        // snapshot with ONE `git show` instead of probing the ref first for every pre-cut-over
        // sha and paying a guaranteed miss (plan 3973 review, key 0bb4be).
        .map((c) => ({ ...c, onQueueRef: true }));
    } catch {
      queueCommits = [];
    }
  }
  const all = [...commits, ...queueCommits];
  return { commits: all, lands: attributeLands(all), queueCommits: queueCommits.length };
}

export function main(argv) {
  const days = Number(
    argv.find((a) => a.startsWith('--days='))?.slice(7) ?? pairArg(argv, '--days') ?? 30,
  );
  const limit = Number(
    argv.find((a) => a.startsWith('--limit='))?.slice(8) ?? pairArg(argv, '--limit') ?? 30,
  );
  const json = argv.includes('--json');
  const byShapeWanted = argv.includes('--by-shape');
  const byDepthWanted = argv.includes('--by-depth');

  const { commits, lands: rawLands } = readLands({ days });
  // The depth join only ADDS fields, so it runs first and every downstream statistic reads the
  // same land records whether or not --by-depth was asked for.
  const depthReport = byDepthWanted ? measureDepth(rawLands, commits) : null;
  const lands = depthReport ? depthReport.lands : rawLands;
  const summary = summarize(lands);

  // Computed BEFORE the --json early-return: `--by-shape --json` used to emit a payload
  // byte-identical to a plain --json run, silently dropping the very data the flag was asked
  // for, because the json branch returned first (sonnet-review high, CONFIRMED).
  const shapeReport = byShapeWanted ? classifyLands(lands) : null;
  // Hand the grid the SAME probe classifyLands just built — one git-diff pass, two aggregations.
  const gridReport =
    byShapeWanted && byDepthWanted ? shapeDepthGrid(lands, { probe: shapeReport.probe }) : null;

  if (json) {
    process.stdout.write(
      JSON.stringify(
        {
          days,
          commits: commits.length,
          summary,
          byShape: shapeReport,
          byDepth: depthReport && { ...depthReport, lands: undefined },
          byShapeAndDepth: gridReport,
          lands,
        },
        null,
        2,
      ) + '\n',
    );
    return 0;
  }

  if (commits.length < 500) {
    process.stderr.write(
      `measure-land-duration: only ${commits.length} commits in the last ${days}d — this checkout is ` +
        `probably SHALLOW. Deepen first: git fetch --deepen=4000 origin master\n\n`,
    );
  }

  process.stdout.write(
    `Land duration over the last ${days}d — ${summary.lands} land(s) from ${commits.length} commits\n\n`,
  );
  const rows = lands.slice(0, limit);
  const w = Math.min(52, Math.max(12, ...rows.map((r) => r.slug.length)));
  process.stdout.write(
    `${'slug'.padEnd(w)}  ${'tip→merge'.padStart(10)}  ${'close-out'.padStart(10)}  ${'head-hold'.padStart(10)}  ${'enq→deq'.padStart(10)}\n`,
  );
  process.stdout.write(
    `${'-'.repeat(w)}  ${'-'.repeat(10)}  ${'-'.repeat(10)}  ${'-'.repeat(10)}  ${'-'.repeat(10)}\n`,
  );
  for (const l of rows) {
    const slug = l.slug.length > w ? `${l.slug.slice(0, w - 1)}…` : l.slug;
    const tip = l.classification ? `(${l.classification})` : fmtDuration(l.tipToMerge);
    process.stdout.write(
      `${slug.padEnd(w)}  ${tip.padStart(10)}  ${fmtDuration(l.closeOut).padStart(10)}  ` +
        `${fmtDuration(l.headHold).padStart(10)}  ${fmtDuration(l.enqueueToDequeue).padStart(10)}\n`,
    );
  }
  if (lands.length > rows.length) {
    process.stdout.write(`… ${lands.length - rows.length} older land(s) not shown (--limit)\n`);
  }

  process.stdout.write('\nPhase summary (p50 / p90 / max, n samples)\n');
  for (const [phase, s] of Object.entries(summary.phases)) {
    process.stdout.write(
      `  ${phase.padEnd(18)} ${fmtDuration(s.p50).padStart(8)} / ${fmtDuration(s.p90).padStart(8)} / ` +
        `${fmtDuration(s.max).padStart(8)}   (n=${s.n})\n`,
    );
  }
  if (shapeReport) {
    process.stdout.write('\ntip→merge by diff shape (the pre-push battery is diff-scoped)\n');
    for (const shape of SHAPES) {
      const s = shapeReport.byShape[shape];
      process.stdout.write(
        `  ${shape.padEnd(12)} ${fmtDuration(s.p50).padStart(8)} / ${fmtDuration(s.p90).padStart(8)}   (n=${s.n})\n`,
      );
    }
    if (shapeReport.unreachableParent) {
      process.stdout.write(
        `  ${shapeReport.unreachableParent} land(s) skipped — a merge parent is outside the fetched ` +
          `window (deepen the clone to include them)\n`,
      );
    }
    // A git failure that is NOT a missing parent is reported as itself. Reporting it under the
    // shallow-clone label sent the operator to `--deepen` for a problem deepening cannot fix
    // (sonnet-review high, CONFIRMED).
    for (const e of shapeReport.errors) {
      process.stderr.write(
        `measure-land-duration: could not classify ${e.mergeSha}: ${e.message}\n`,
      );
    }
  }

  if (depthReport) {
    process.stdout.write(
      '\ntip→merge by depth-at-enqueue — and whether a waiter ever arrived (plan 2467)\n',
    );
    for (const bucket of DEPTH_BUCKETS) {
      const s = depthReport.byDepth[bucket];
      // % is over the ATTRIBUTABLE lands (head-released ones are excluded from withWaiter), so
      // the denominator has to drop them too or the rate reads low for the wrong reason.
      const attributable = s.lands - s.headReleased;
      const pct = attributable ? ((100 * s.withWaiter) / attributable).toFixed(0) : '0';
      process.stdout.write(
        `  ${bucket.padEnd(6)} n=${String(s.lands).padStart(4)}  tip→merge ${fmtDuration(s.p50).padStart(7)} / ${fmtDuration(s.p90).padStart(7)}  ` +
          `slot ${fmtDuration(s.slotWindow.p50).padStart(7)} / ${fmtDuration(s.slotWindow.p90).padStart(7)}  ` +
          `waiter arrived ${String(s.withWaiter).padStart(4)} (${pct.padStart(2)}%)  ` +
          `waiter delay ${fmtDuration(s.waiterDelay.p50).padStart(7)} / ${fmtDuration(s.waiterDelay.p90).padStart(7)}  ` +
          `aggregate ${(s.aggregateWaitSec / 3600).toFixed(1)}h  ` +
          `(head-released, excluded: ${s.headReleased})\n`,
      );
    }
    process.stdout.write(
      `  ${depthReport.unresolved} land(s) have no resolvable depth (no enqueue/reenter commit in ` +
        `the window, or a snapshot predating the queue table) — excluded from both buckets.\n` +
        (depthReport.zeroDepth
          ? `  ${depthReport.zeroDepth} land(s) read a depth of ZERO at their own acquisition — ` +
            `impossible if the writer is correct (the acquiring row should be in the table it ` +
            `wrote), so treat it as a producer/parser bug, not an empty queue.\n`
          : '') +
        `  "empty" = this land WAS the queue (depth 1 at acquisition), so it held the head against\n` +
        `  nobody UNLESS a waiter arrived inside its slot window — which is what the last three\n` +
        `  columns size. Waiter numbers EXCLUDE head-released lands (demoted / requeued to tail /\n` +
        `  stolen from mid-window): those waiters were queued behind whoever took the head, not\n` +
        `  behind this land. That exclusion is the whole difference between a real number and a\n` +
        `  fake one — on 2026-07-26 eight head-released lands carried 90% of the raw aggregate.\n`,
    );
  }

  if (gridReport) {
    process.stdout.write('\ntip→merge by diff shape × depth-at-enqueue\n');
    for (const shape of SHAPES) {
      for (const bucket of DEPTH_BUCKETS) {
        const s = gridReport[shape][bucket];
        process.stdout.write(
          `  ${shape.padEnd(12)} ${bucket.padEnd(6)} n=${String(s.lands).padStart(4)}  ` +
            `${fmtDuration(s.p50).padStart(7)} / ${fmtDuration(s.p90).padStart(7)}  ` +
            `waiter arrived ${String(s.withWaiter).padStart(4)}  aggregate ${(s.aggregateWaitSec / 3600).toFixed(1)}h\n`,
        );
      }
    }
  }

  process.stdout.write(
    `\n  tip→merge excludes ${summary.noRebase} land(s) whose branch tip predates their own enqueue ` +
      `(no spine rebase — the window would measure idle time, not work)` +
      (summary.tipUnknown
        ? ` and ${summary.tipUnknown} whose tip is outside the fetched window`
        : '') +
      `.\n` +
      `  tip→merge = post-rebase force-push (.husky/pre-push battery) + ephemeral merge worktree +\n` +
      `  merge + push. To split THAT, read .scratch/done-worktree-<slug>.result.json's phases[].\n`,
  );
  return 0;
}

// Classify every measurable land by diff shape. Opt-in because it spawns one `git diff` per
// land (~700 on a 21d window, measured 4s end-to-end — bounded, but not free like the rest of
// the tool). Separates the two reasons a land can go unclassified instead of collapsing them:
// a merge parent genuinely outside the fetched window (expected on a shallow clone, fixable by
// deepening) versus any other git failure, which is surfaced verbatim.
// ONE diff-shape probe per land, run eagerly and returned as a merge-sha → shape map, so that
// `--by-shape --by-depth` — the combination plan 2467 needed, and the one an operator is most
// likely to run — pays the git-spawn cost ONCE instead of twice. It previously ran twice, and the
// two copies had already drifted: only this one probes the parents first (sonnet-review high,
// CONFIRMED by three independent finders).
export function shapeProbe(lands, { cwd = process.cwd() } = {}) {
  const errors = [];
  const shapes = new Map();
  let unreachableParent = 0;
  for (const l of lands) {
    if (shapes.has(l.mergeSha)) continue;
    // Probe the parents first, so a MISSING object is identified as such rather than inferred
    // from whatever the diff happens to throw.
    let reachable = true;
    for (const rev of [`${l.mergeSha}^1`, `${l.mergeSha}^2`]) {
      try {
        git(['rev-parse', '--verify', '--quiet', `${rev}^{commit}`], cwd);
      } catch {
        reachable = false;
        break;
      }
    }
    if (!reachable) {
      unreachableParent++;
      shapes.set(l.mergeSha, null);
      continue;
    }
    try {
      shapes.set(
        l.mergeSha,
        classifyDiffShape(
          git(['diff', '--name-only', `${l.mergeSha}^1...${l.mergeSha}^2`], cwd)
            .split('\n')
            .filter(Boolean),
        ),
      );
    } catch (e) {
      errors.push({ mergeSha: l.mergeSha, message: (e.stderr || e.message || String(e)).trim() });
      shapes.set(l.mergeSha, null);
    }
  }
  return { shapes, unreachableParent, errors };
}

// Classify every measurable land by diff shape. Opt-in because it spawns one `git diff` per
// land (~700 on a 21d window, measured 4s end-to-end — bounded, but not free like the rest of
// the tool). Separates the two reasons a land can go unclassified instead of collapsing them:
// a merge parent genuinely outside the fetched window (expected on a shallow clone, fixable by
// deepening) versus any other git failure, which is surfaced verbatim.
export function classifyLands(lands, { cwd = process.cwd(), probe = null } = {}) {
  const p = probe || shapeProbe(lands, { cwd });
  const byShape = summarizeByShape(lands, (l) => p.shapes.get(l.mergeSha) ?? null);
  return { byShape, unreachableParent: p.unreachableParent, errors: p.errors, probe: p };
}

// Join depth-at-enqueue onto every land. Opt-in because it spawns one `git show` per
// slot-acquisition commit (~920 on a 21d window) — the same cost class as --by-shape.
//
// The queue doc is read at the ACQUIRING commit, which is that session's own observation of the
// queue it just joined; see land-duration-lib.mjs § depth-at-enqueue for why the marker timeline
// is not a substitute. A snapshot whose sentinels are missing (a commit predating the table) and
// a genuinely empty queue are kept apart: the former yields null and lands in `unresolved`.
// plan 3973 D5: a post-cut-over acquisition is a commit on the queue REF, whose tree holds the
// doc under its own name; a pre-cut-over one is a master commit carrying the retired path. Which
// it is, is already known — `readLands` tagged the ref's commits — so each snapshot costs ONE
// `git show`, not a ref probe that is certain to miss followed by the real read. The other order
// is still tried for an untagged sha (a caller that built `commits` itself), so the fallback
// keeps working without making the common path pay for it.
export function measureDepth(lands, commits, { cwd = process.cwd() } = {}) {
  const acqs = slotAcquisitions(commits);
  const onQueueRef = new Set(commits.filter((c) => c && c.onQueueRef).map((c) => c.sha));
  const cache = new Map();
  const gitImpl = (dir, args, opts = {}) => git(args, dir, opts);
  const readOnRef = (sha) => {
    const r = readDocAtSha(cwd, sha, { gitImpl: (d, a) => gitImpl(d, a, QUIET) });
    return r.state === 'present' ? r.doc : null;
  };
  const readOnMaster = (sha) => {
    try {
      return git(['show', `${sha}:docs/handoff/landing-queue.md`], cwd, QUIET);
    } catch {
      return null; // the path did not exist at that commit
    }
  };
  const depthAt = (sha, slug) => {
    if (!cache.has(sha)) {
      cache.set(sha, onQueueRef.has(sha) ? readOnRef(sha) : (readOnMaster(sha) ?? readOnRef(sha)));
    }
    const text = cache.get(sha);
    return text == null ? null : parseQueueDepth(text, slug);
  };
  // The audit region is append-only, so the ref tip's copy carries every head release in the
  // window (the ref was seeded from the master doc at the cut-over, audit region included). A
  // checkout without the ref (or a doc without the region) simply yields no releases — the
  // waiter statistic then attributes everything, which is the pre-plan-2467 behaviour and is
  // reported as `auditEvents: 0` rather than passed off as "no land ever lost the head". No
  // fetch (this tool never fetches): the local tracking ref is the view.
  let audit = [];
  try {
    const q = readQueueDoc(cwd, { fetch: false, gitImpl });
    audit = q.fault ? [] : parseQueueAudit(q.doc);
  } catch {
    audit = [];
  }
  const joined = joinQueueDepth(lands, acqs, depthAt, { audit });
  return {
    lands: joined,
    acquisitions: acqs.length,
    reenters: acqs.filter((a) => a.kind === 'reenter').length,
    auditEvents: audit.length,
    unresolved: joined.filter((l) => !Number.isFinite(l.depthAtEnqueue)).length,
    // A snapshot with sentinels but ZERO rows is finite, so it is not `unresolved` — yet it
    // matches neither the empty (==1) nor busy (>1) bucket, so it would vanish from the printed
    // accounting with no diagnostic (sonnet-review high, CONFIRMED). Counted separately so
    // unresolved + zeroDepth + empty + busy always reconciles against the land total.
    zeroDepth: joined.filter((l) => l.depthAtEnqueue === 0).length,
    byDepth: summarizeByDepth(joined),
  };
}

// The cross-tab plan 2467 needed: the empty-queue bucket's composition by diff shape. The plan
// body's own prior reconstruction assumed the bucket was "dominated by gate-exempt docs/coord
// lands that never run the battery at all" — that assumption is exactly what a shape × depth
// grid either confirms or kills, and on 2026-07-26 it killed it (docsOnly was 5% of the bucket).
export function shapeDepthGrid(lands, { cwd = process.cwd(), probe = null } = {}) {
  // Reuses the caller's single probe when there is one (main() always passes classifyLands's),
  // so the combined --by-shape --by-depth path spawns one git diff per land, not two.
  const p = probe || shapeProbe(lands, { cwd });
  const shapeOf = (l) => p.shapes.get(l.mergeSha) ?? null;
  const out = {};
  for (const shape of SHAPES) out[shape] = { lands: [] };
  for (const l of lands) {
    const shape = shapeOf(l);
    if (shape && out[shape]) out[shape].lands.push(l);
  }
  const grid = {};
  for (const shape of SHAPES) grid[shape] = summarizeByDepth(out[shape].lands);
  return grid;
}

function pairArg(argv, flag) {
  const i = argv.indexOf(flag);
  return i >= 0 ? argv[i + 1] : undefined;
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  process.exit(main(process.argv.slice(2)));
}
