#!/usr/bin/env node
import { planStoreWrite as coordWrite } from './plan-store-ref.mjs';
// Project unclaimed cloud-drain marker branches into the plan-folder state machine.
// A drain that cannot push refs/claims/* can still execute on claude/drain-<slug>;
// plan 3659 makes that durable signal authoritative enough to move ready/ → in-progress/.

import { fileURLToPath } from 'node:url';
import { lsRemoteTimed, resolveMain } from './coord-git.mjs';
import { asIo, ioFromReader } from './tree-io.mjs';
import {
  claimedIdOfBasename,
  SEED_BANNER_RX,
  STATUS_LINE_RX,
  walkPlanStatusDir,
} from './build-index-lib.mjs';
import { stampPromotedStatus } from './plan-body-state.mjs';
// coord-refs.mjs imports nothing, so this adds no new cross-tree edge (plan 3756 step 2).
// Legacy constructors only — this step does not flip the namespace. `planIdFromClaimRef`
// already canonicalises a leading-zero plan id; the local strip below is retired in favour
// of routing through this seam (item 4).
import { heldClaimsMap } from './claim-plan.mjs';

const PLANS_PREFIX = 'docs/superpowers/plans/';
const MARKER_PREFIX = 'refs/heads/claude/drain-';
const UNCLAIMED_RX = /^\*\*Unclaimed-drain:\*\* .*$/m;

// `pattern` may be an array — lsRemoteTimed passes every pattern to one `git ls-remote`
// (claim refs read one namespace since plan 5364 retired the legacy `refs/claims/*` half).
function lsRemote(mainDir, pattern) {
  return lsRemoteTimed(mainDir, pattern)
    .split('\n')
    .map((line) => line.trim().split(/\s+/)[1])
    .filter(Boolean);
}

// plan 5400 Phase 2 step B: the walker's `readdir(segments)` seam served from an io listing (a
// tree reader has no directories of its own, only blob paths), Dirent-shaped so
// walkPlanStatusDir's files-then-dirs ordering is unchanged. `segments` is relative to `root`.
function readdirFromIo(io, root) {
  const all = io.list(root, { recursive: true }).map((p) => p.slice(root.length + 1));
  return (segments) => {
    const prefix = segments.length ? `${segments.join('/')}/` : '';
    const kinds = new Map(); // name -> isDirectory
    for (const p of all) {
      if (!p.startsWith(prefix)) continue;
      const rest = p.slice(prefix.length);
      const slash = rest.indexOf('/');
      kinds.set(slash < 0 ? rest : rest.slice(0, slash), slash >= 0);
    }
    return [...kinds].map(([name, isDir]) => ({
      name,
      isDirectory: () => isDir,
      isFile: () => !isDir,
    }));
  };
}

// `dirOrIo`: a checkout directory or an io (tree-io.mjs) — main() passes the tip reader's io.
function planRecordsById(dirOrIo) {
  const readdir = readdirFromIo(asIo(dirOrIo), PLANS_PREFIX.replace(/\/$/, ''));
  const byId = new Map();
  for (const entry of readdir([])) {
    if (!entry.isDirectory()) continue;
    const records = walkPlanStatusDir({
      statusFolder: entry.name,
      readdir: (segments) => readdir([entry.name, ...segments]),
    });
    for (const record of records) {
      const raw = claimedIdOfBasename(record.basename);
      if (!raw) continue;
      const id = raw.replace(/^0+(?=\d)/, '');
      const matches = byId.get(id) ?? [];
      matches.push(record);
      byId.set(id, matches);
    }
  }
  return byId;
}

function planIdFromSlug(slug) {
  const raw = slug.match(/^(\d{3,})-/)?.[1];
  return raw ? raw.replace(/^0+(?=\d)/, '') : null;
}

// plan 3756 review: HELD plan ids, not ref names. The old existence-based set counted a
// release tombstone as a live claim, which here does not merely misreport — `classifyMarker`
// skips a marker whose plan "has a live claim ref", so a released claim would have blocked
// that plan's drain-marker projection permanently.
// Not caught: an unreadable claim namespace must abort the pass, never fail open. This set is
// what stops a marker being projected over a plan somebody is actively holding, so an empty set
// would project every one of them (plan 3756 review).
function heldClaimIds(mainDir) {
  return new Set(Object.keys(heldClaimsMap(mainDir)));
}

function resolvePlan(recordsById, id) {
  if (!id) return null;
  const matches = recordsById.get(id) ?? [];
  return matches.find((p) => p.statusFolder === 'ready') ?? matches[0] ?? null;
}

export function setUnclaimedDrainMarker(body, branch) {
  const line = `**Unclaimed-drain:** ${branch}`;
  if (UNCLAIMED_RX.test(body)) return body.replace(UNCLAIMED_RX, () => line);
  const match = SEED_BANNER_RX.exec(body);
  if (!match) return null;
  const end = match.index + match[0].length;
  return `${body.slice(0, end)}\n\n${line}${body.slice(end)}`;
}

function classifyMarker(ref, recordsById, claimRefs) {
  const slug = ref.slice(MARKER_PREFIX.length);
  const id = planIdFromSlug(slug);
  const plan = resolvePlan(recordsById, id);
  if (!plan) return { ref, slug, id, action: 'skipped', reason: 'no plan file resolves for slug' };
  if (plan.statusFolder !== 'ready')
    return {
      ref,
      slug,
      id,
      plan,
      action: 'skipped',
      reason: `plan is in ${plan.statusFolder}/, not ready/`,
    };
  if (claimRefs.has(id))
    return { ref, slug, id, plan, action: 'skipped', reason: 'live claim ref exists' };
  return { ref, slug, id, plan, action: 'project' };
}

function report(item, dry = false) {
  if (item.action === 'project')
    console.log(`${item.ref}: ${dry ? 'would project' : 'projected'} ${item.plan.basename}`);
  else console.log(`${item.ref}: skipped — ${item.reason}`);
}

export async function main() {
  const dry = process.argv.slice(2).includes('--dry-run');
  const unknown = process.argv.slice(2).filter((arg) => arg !== '--dry-run');
  if (unknown.length) {
    console.error(`usage: reconcile-drain-markers.mjs [--dry-run]`);
    return 2;
  }
  const mainDir = resolveMain();
  const markerRefs = lsRemote(mainDir, `${MARKER_PREFIX}*`).sort();
  if (!markerRefs.length) return 0;

  // plan 5400 Phase 2 step B: ONE coordWrite, no checkout. `mutate` reads the exact
  // origin/master tip it would land on and is RE-RUN from scratch on the newer tip after a lease
  // rejection, so `decisions` always describes the attempt that published (or, for --dry-run, the
  // single read of the fresh tip: an empty map is a no-op and never pushes).
  let decisions = [];
  coordWrite(mainDir, {
    tool: 'reconcile-drain-markers',
    message: 'docs(plans): reconcile unclaimed drain markers',
    mutate: (reader) => {
      const io = reader.io ?? ioFromReader(reader);
      // plan 3659 race ruling: these reads happen against the fresh origin/master tip this
      // attempt publishes onto. Re-read BOTH folder state and claims here; a real claimant
      // racing the earlier marker enumeration therefore wins cleanly.
      // plan 3659 review A/H: walk the whole plan tree once and index it by canonical id. The
      // whole-tree view preserves the operational distinction between an unknown marker and a
      // known plan outside ready/, while only a ready/ match is eligible for projection.
      const records = planRecordsById(io);
      const claimRefs = heldClaimIds(mainDir);
      decisions = markerRefs.map((ref) => classifyMarker(ref, records, claimRefs));
      if (dry) return {};

      // plan 3659 review H: one fresh, post-classification remote snapshot serves every
      // projection below. It is deliberately distinct from the decision snapshot above, while
      // avoiding one serialized network round-trip per marker.
      const mutateClaimRefs = heldClaimIds(mainDir);
      const changes = {};
      for (const item of decisions) {
        if (item.action !== 'project') continue;
        const now = item.plan;
        const oldRel = `${PLANS_PREFIX}${now.rel}`;
        const newRel = `${PLANS_PREFIX}in-progress/${now.basename}`;
        // Re-check the exact READY path immediately before EACH projection: a second marker
        // for a plan an earlier marker already moved in this same write finds it gone.
        const body = oldRel in changes ? null : io.read(oldRel);
        if (body === null) {
          item.action = 'skipped';
          item.reason = 'plan is no longer resolvable in ready/';
          continue;
        }
        if (mutateClaimRefs.has(item.id)) {
          item.action = 'skipped';
          item.reason = 'live claim ref exists';
          continue;
        }
        const marked = setUnclaimedDrainMarker(body, item.ref.replace(/^refs\/heads\//, ''));
        if (marked === null) {
          item.action = 'skipped';
          item.reason = 'no SEED-WRITE banner found';
          continue;
        }
        const date = new Date().toISOString().slice(0, 10);
        const promoted = stampPromotedStatus(marked, {
          target: 'in-progress',
          fromStatus: 'ready',
          date,
        }).replace(
          STATUS_LINE_RX,
          () =>
            `**Status:** 🔄 IN PROGRESS — being executed by an unclaimed drain; re-filed ready→in-progress ${date}.`,
        );
        // A rename is a delete plus a create; the whole batch is ONE commit.
        changes[oldRel] = null;
        changes[newRel] = promoted;
      }
      if (!Object.keys(changes).length) return {};
      return changes;
    },
  });
  for (const item of decisions) report(item, dry);
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().then(
    (code) => process.exit(code),
    (error) => {
      console.error(`reconcile-drain-markers: ${error.message}`);
      process.exit(1);
    },
  );
}
