// scripts/queue-drain.test.mjs — unit tests for the read-only eligibility
// oracle. Pure functions only (no fs/git): parseDrainMeta / selectEligible /
// parseCost. Required scenarios (plan 231 Phase 1): empty / all-blocked /
// landing-mutex / operator-gated / 🟩-first sort / malformed Blocked-by.

import { test } from 'node:test';
import { localEligibility } from './queue-drain.mjs';

const localEntry = (slug, cloudExec, extra = {}) => ({
  slug,
  path: `${slug}.md`,
  cloudExec,
  lane: 'sol',
  ...extra,
});
const localOptions = { exists: () => true };

test('local view partitions stamps and preserves the resolved executor lane', () => {
  const result = localEligibility(
    {
      eligible: [
        localEntry('cloud', 'true'),
        localEntry('local', 'false'),
        localEntry('unset', 'unset'),
        localEntry('malformed', 'no-frontmatter'),
        localEntry('typo', 'yes'),
      ],
    },
    localOptions,
  );
  assert.deepEqual(
    result.localOnly.map((e) => e.slug),
    ['local', 'unset', 'malformed', 'typo'],
  );
  assert.deepEqual(result.droppedCloudEligible, [{ slug: 'cloud', lane: 'sol' }]);
  assert.ok(result.localOnly.every((e) => e.lane === 'sol'));
  assert.equal(result.warnings.length, 2);
  assert.match(result.warnings.join('\n'), /NO USABLE FRONTMATTER/);
  assert.match(result.warnings.join('\n'), /UNRECOGNIZED/);
});

test('local view drops land hand-offs except those requiring a local land', () => {
  const result = localEligibility(
    {
      eligible: [
        localEntry('handoff', 'false', { landOnly: true }),
        localEntry('local-land', 'true', { landOnly: true, landLocalOnly: true }),
      ],
    },
    localOptions,
  );
  assert.deepEqual(
    result.localOnly.map((e) => e.slug),
    ['local-land'],
  );
  assert.deepEqual(
    result.droppedCloudEligible.map((e) => e.slug),
    ['handoff'],
  );
});

test('local view distinguishes vanished plans from unreadable plans and wrong cwd', () => {
  const missing = Object.assign(new Error('gone'), { code: 'ENOENT' });
  const denied = Object.assign(new Error('denied'), { code: 'EACCES' });
  const eligible = [localEntry('gone', ''), localEntry('denied', '')];
  const result = localEligibility(
    { eligible },
    {
      exists: () => true,
      readFile: (p) => {
        throw p === 'gone.md' ? missing : denied;
      },
    },
  );
  assert.deepEqual(
    result.staleDropped.map((e) => e.slug),
    ['gone'],
  );
  assert.deepEqual(
    result.unreadable.map((e) => e.slug),
    ['denied'],
  );
  assert.equal(result.localOnly.length, 0);
  const wrongCwd = localEligibility(
    { eligible: [eligible[0]] },
    {
      exists: () => false,
      readFile: () => {
        throw missing;
      },
    },
  );
  assert.equal(wrongCwd.staleDropped.length, 0);
  assert.match(wrongCwd.unreadable[0].message, /WRONG CWD/);
});

test('local view checks existence even when the oracle supplied a stamp', () => {
  const result = localEligibility(
    { eligible: [localEntry('gone', 'false')] },
    { exists: () => false },
  );
  assert.equal(result.staleDropped.length, 1);
  assert.equal(result.localOnly.length, 0);
});

test('local batch view offers mixed batches with a warning and drops all-cloud batches', () => {
  const batch = (slug, stamps) => ({
    slug,
    members: ['1', '2'],
    memberPaths: ['1.md', '2.md'],
    memberCloudExec: stamps,
  });
  const result = localEligibility(
    {
      runnableBatches: [
        batch('mixed', ['true', 'false']),
        batch('cloud', ['true', 'true']),
        batch('local', ['unset', 'false']),
      ],
      skippedBatches: [{ slug: 'held', reason: 'blocked' }],
    },
    localOptions,
  );
  assert.deepEqual(
    result.localBatches.map((b) => b.slug),
    ['mixed', 'local'],
  );
  assert.deepEqual(
    result.droppedCloudEligibleBatches.map((b) => b.slug),
    ['cloud'],
  );
  assert.match(result.warnings[0], /MIXED cloudExec BATCH mixed/);
  assert.equal(result.skippedBatches[0].reason, 'blocked');
});

test('local batch view withholds a batch with a missing or unreadable member', () => {
  const batch = {
    slug: 'train',
    members: ['1'],
    memberPaths: ['1.md'],
    memberCloudExec: ['false'],
  };
  const result = localEligibility({ runnableBatches: [batch] }, { exists: () => false });
  assert.equal(result.localBatches.length, 0);
  assert.match(result.warnings[0], /unjudgeable/);
  const unreadable = localEligibility(
    { runnableBatches: [{ ...batch, memberCloudExec: [] }] },
    {
      exists: () => true,
      readFile: () => {
        throw Object.assign(new Error('denied'), { code: 'EACCES' });
      },
    },
  );
  assert.equal(unreadable.localBatches.length, 0);
  assert.match(unreadable.warnings[0], /EACCES/);
});

test('local CLI prints buckets and reports an oracle failure with a nonzero exit', () => {
  const dir = mkdtempSync(join(tmpdir(), 'queue-local-'));
  try {
    const cli = fileURLToPath(new URL('../queue-drain.mjs', import.meta.url));
    const result = spawnSync(process.execPath, [cli, '--local', '--ready', dir, '--no-heal'], {
      encoding: 'utf8',
    });
    const out = JSON.parse(result.stdout);
    for (const key of [
      'localOnly',
      'localBatches',
      'droppedCloudEligible',
      'staleDropped',
      'unreadable',
    ]) {
      assert.ok(Array.isArray(out[key]), key);
    }
    const failed = spawnSync(process.execPath, [cli, '--local', '--env', 'invalid', '--no-heal'], {
      encoding: 'utf8',
    });
    assert.notEqual(failed.status, 0);
    assert.match(failed.stderr, /ORACLE FAILURE/);
    assert.equal(failed.stdout, '');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
test('local direct CLI reports the oracle failure prefix exactly once', () => {
  const cli = fileURLToPath(new URL('./queue-drain.mjs', import.meta.url));
  const failed = spawnSync(process.execPath, [cli, '--local', '--env', 'invalid', '--no-heal'], {
    encoding: 'utf8',
  });
  assert.notEqual(failed.status, 0);
  assert.equal((failed.stderr.match(/ORACLE FAILURE:/g) || []).length, 1, failed.stderr);
  assert.equal(failed.stdout, '');
});

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  parseDrainMeta,
  selectEligible,
  parseCost,
  readReadyMetas,
  OPERATOR_GATE_RX,
  OPERATOR_INTERACTIVE_RX,
  operatorInteractiveReason,
  operatorInteractiveReasonInBody,
  operatorGatedByText,
  closeoutTailSpans,
  CLOUD_ENV_LANES,
  CLOUD_ENV_RUNGS,
  tailScopedBody,
  tailOnlyBlockedByLines,
  parseExecutionHeads,
  planIdsFromRemoteHeads,
  originExecutedPlanIds,
  collapseSameShaBranches,
  HANDS_OFF_VERDICT_REASONS,
  UNKNOWN_LIVENESS_VERDICT_REASONS,
  // plan 3443 review-fix tests (Fixes 1-7): the reaper's own step functions, exported +
  // dependency-injected (an optional `_exec` defaulting to the real execFileSync) so this file
  // can drive them without shelling out to real git/board.mjs.
  queueStateFor,
  branchProgressedSince,
  reapRowIfStale,
  reapStaleLandingRows,
  buildOverlapContext,
  overlapSeedConfig,
  overlapIgnorePrefixes,
  boardViews,
  overlapBlockerLine,
} from './queue-drain.mjs';
import { CLOUD_ENV_TIERS } from './cloud-env-rungs.mjs';
import { buildBoard, renderReadyBoard } from './ready-board.mjs';
// plan 4551: the claude lane's dispatch rule — the meta() fixture simulates parseDrainMeta's
// output, so it carries the same verdict parseDrainMeta computes from the body.
import { claudeLaneDispatch } from './claude-lane-dispatch.mjs';
import { parseFilesThisPlanChanges } from './plan-file-list.mjs';
import { canonicalPlanId } from './batch-paths.mjs';
import { formatLandingHeldLine, parseLandingHeldLine } from './board-lib.mjs';
import { readSeedMarker, MUTATION_BANNER_LABEL, ARCHIVE_FOLDER } from './build-index-lib.mjs';

// plan 3958: MUTATION_BANNER_LABEL self-resolves to 'SEED-WRITE' in vetapp's real checkout and
// the public coord-kit's neutral 'DATA-WRITE' default in the built kit — every fixture below that
// the parsers under test actually READ (not a test title, which is just a label) must use it
// instead of the literal 'SEED-WRITE' text, or it silently stops matching in the kit.
const sw = (s) => s.replaceAll('SEED-WRITE', MUTATION_BANNER_LABEL);
// plan 3962 P1: parseDrainMeta no longer carries its own cloudRepos valid-key set (that edge to
// the project registry was cut — see queue-drain.mjs's import comment); this TEST is a project
// file, so it supplies the real vetapp set explicitly, exactly as main() does from
// coord.config.json at runtime.
import { VALID_CLOUD_REPOS } from './cloud-repos-lib.mjs';
// plan 3960 review fix (findings 3/4/5/17): a REAL isolated repo (a fresh module graph, per
// build-index-lib.test.mjs's own precedent) proving a configured lanes.ready rename actually
// reaches queue-drain.mjs's module-scope-resolved READY_FOLDER — this test file's own
// already-imported module is vetapp's own unconfigured instance and would trivially "pass"
// without proving anything.
import { updatePlanStoreManifest } from './plan-store-ref.mjs'; // front-door-ok: plan 5518 prescribes flipping the retired-view manifest in fixtures.
import { makeIsolatedRepo, seedPlanStore } from '../test-helpers/isolated-plan-repo.mjs';
import { PLANS_REF } from './coord-refs.mjs';
import { DEAD_SEED_MIN_AGE_MS } from './coord-git.mjs';
// plan 3748: proves the split-banner gate behaviour THROUGH the existing,
// byte-identical shouldPauseForCost — no second gate, no drain-run.mjs edit.
import { shouldPauseForCost } from './drain-run.mjs';
import { repoRootFrom } from './scripts-anchor.mjs';
import { trackedMkdtempSync } from '../test-helpers/tracked-tmpdir.mjs';

const mkdtempSync = trackedMkdtempSync();

const SCRIPTS_DIR = dirname(fileURLToPath(import.meta.url));

// --- helpers -----------------------------------------------------------------

// Minimal plan body with a banner; extra clauses appended verbatim.
function plan({ seed = 'NO', extra = '' } = {}) {
  return `> ${seed === 'YES' ? '🟥' : '🟩'} **${MUTATION_BANNER_LABEL}: ${seed}** — test.\n\n# Test plan\n\n${extra}\n`;
}

// A parsed meta with explicit fields (bypasses parsing for selection tests).
// `cost` is a raw forecast string (e.g. '$3'); default null → unknown cost.
function meta({
  id,
  seedWrite = 'no',
  exclude = null,
  cost = null,
  staleBlockedBy = null,
  // plan 2556: `{ slug, otherwise }` on a batch-held plan (see parseDrainMeta) — the
  // input selectEligible's runnableBatches pass reads. Null on every other plan.
  batchHold = null,
  // plan 3111: the `adoptBranch:` stamp — the explicit assertion that the branch origin
  // carries for this id is DEAD work to inherit, not a live rival's marker.
  adoptBranch = null,
  // plan 3461 round 3: `toItem()` (queue-drain.mjs) no longer defaults a missing `lane` to
  // 'sonnet' — a real `parseDrainMeta` output always carries one (a non-null `execLaneInfo` by
  // construction), so a candidate meta reaching `toItem()` with no lane is now a thrown
  // invariant violation, not a silent default. This fixture SIMULATES parseDrainMeta's output,
  // so it must supply the field explicitly instead of relying on the removed implicit default.
  // 'claude' since plan 4551 (the resolved lane of an unstamped / sonnet / fable plan).
  lane = 'claude',
  // plan 4551: parseDrainMeta's claude-lane dispatch verdict; a body-less fixture reads as
  // orchestrator-held (no execution notes). toItem() refuses a claude-lane meta without one.
  dispatch = lane === 'claude' ? claudeLaneDispatch({ body: '' }) : null,
}) {
  return {
    id,
    slug: `${id}-X-test`,
    seedWrite,
    blockedBy: null,
    cost: parseCost(cost),
    exclude,
    staleBlockedBy,
    batchHold,
    adoptBranch,
    lane,
    dispatch,
  };
}

// plans 3111/3583: the origin-heads map carries branch names plus the fresh-stake discriminator.
function originMap(byId) {
  return new Map(
    Object.entries(byId).map(([id, branches]) => [
      id,
      []
        .concat(branches)
        .map((branch) => (typeof branch === 'string' ? { name: branch, fresh: false } : branch)),
    ]),
  );
}

// plan 2556: a batch-held meta + the roster entry that holds it, built together so a test
// cannot accidentally describe a member and a roster that disagree about the slug.
function heldMeta({ id, slug, otherwise = null, seedWrite = 'no' }) {
  return meta({ id, seedWrite, exclude: 'batch', batchHold: { slug, otherwise } });
}
const rosterEntry = (slug, members) => ({ slug, lane: '🟩', members: members.map(String) });

// --- parseCost ---------------------------------------------------------------

test('parseCost: explicit $0 / no-LLM is zero', () => {
  assert.equal(parseCost('$0 LLM beyond WebSearch').usd, 0);
  assert.equal(parseCost('~30 min focused work + test. No LLM spend.').usd, 0);
  assert.equal(parseCost('No LLM spend.').unknown, false);
  // A pure-$0 banner (no larger figure anywhere) still resolves to 0.
  assert.equal(parseCost('$0 — pure code + unit-test change; no LLM, no API.').usd, 0);
});

test('parseCost: max-of-figures — a leading $0 component does not mask the real total (335 shape)', () => {
  // Regression: parseCost used to short-circuit to usd:0 on the FIRST "$0" it
  // saw ("render $0"), under-reporting a plan whose true spend is ~$10–20 and
  // making it look Phase-3 auto-landable. Max-of-all-figures fixes it.
  const c = parseCost('full-crawl + render $0 … vision ≈ $3–4; extraction ≈ $6–18');
  assert.equal(c.usd, 18); // max of {0, 3, 4, 6, 18}, not the leading 0
  assert.equal(c.over, false); // dominant figure is a plain dollar, not a ceiling
  assert.equal(c.unknown, false);
});

test('parseCost: a $0 setup component before a real total takes the total', () => {
  assert.equal(parseCost('$0 setup, then ~$12 of claude -p').usd, 12);
});

test('parseCost: ceiling form flags over', () => {
  const c = parseCost('> $5 of claude -p');
  assert.equal(c.usd, 5);
  assert.equal(c.over, true);
});

test('parseCost: plain figure', () => {
  assert.equal(parseCost('~$3 per batch').usd, 3);
  // A "$8–$10" range resolves to its HIGH end (10) — max-of-range is the
  // conservative pause-gate reading; under-reporting is the dangerous
  // direction. (No gate-behavior change here: both 8 and 10 are > $5.)
  assert.equal(parseCost('$8–$10 of claude -p spend').usd, 10);
});

test('parseCost: absent / prose-only is unknown', () => {
  assert.equal(parseCost(null).unknown, true);
  assert.equal(parseCost('TBD — depends on cohort size').unknown, true);
});

// --- parseCost: split Cash/Claude grammar (plan 3748) -------------------------

test('parseCost: split banner — both axes with figures', () => {
  const c = parseCost('Cash $2 · Claude ~$1 — Google Geocoding (low-hundreds reqs).');
  assert.equal(c.usd, 2); // usd is the Cash figure, not the Claude one
  assert.equal(c.split, true);
  assert.equal(c.unknown, false);
  assert.deepEqual(c.claude, { usd: 1, over: false });
});

test('parseCost: split banner — Claude over $5, Cash $0 does not pause shouldPauseForCost', () => {
  const c = parseCost('Cash $0 · Claude ~$85 — a claude -p fan-out; no money leaves an account.');
  assert.equal(c.usd, 0);
  assert.equal(c.unknown, false);
  assert.deepEqual(c.claude, { usd: 85, over: false });
  assert.equal(shouldPauseForCost(c), false); // behaviour change: Claude spend never gates
});

test('parseCost: split banner — Cash over $5 still pauses shouldPauseForCost', () => {
  const c = parseCost('Cash ~$85 · Claude $0 — a paid scrape; no model spend.');
  assert.equal(c.usd, 85);
  assert.equal(shouldPauseForCost(c), true);
});

test('parseCost: split banner — a range in one part takes its high end, leaves the other axis alone', () => {
  const c = parseCost('Cash $0 · Claude ~$6–12 — Sol extraction over ~20 records, twice.');
  assert.equal(c.usd, 0);
  assert.deepEqual(c.claude, { usd: 12, over: false });
});

test('parseCost: split banner — a prose-tail figure does not leak into the Cash max', () => {
  const c = parseCost('Cash $0 · Claude ~$2 — Sol extraction at $0.025/call, ~80 calls.');
  assert.equal(c.usd, 0); // the $0.025 prose-tail figure must not become the Cash max
});

test('parseCost: half-written split is malformed, not a silent legacy fall-back', () => {
  assert.equal(parseCost('Cash $0 · Claude').unknown, true);
  assert.equal(parseCost('Claude ~$4').unknown, true); // no Cash label at all
});

// A LONE label only counts as a label when a figure actually follows it. Ordinary
// legacy prose that merely OPENS with the word "Claude" (or "Cash") is not a
// half-written split — it is the pre-3748 grammar and must keep parsing as such.
// Getting this wrong is repo-wide: an unparseable banner both pauses the drain
// (cost.unknown) and makes lint-plan-cost-forecast block EVERY session's next push.
test('parseCost: legacy prose opening with "Claude"/"Cash" is not a malformed split', () => {
  const fanout = parseCost('Claude -p fan-out over ~20 records, ~$12 total.');
  assert.equal(fanout.unknown, false, 'a "claude -p" legacy banner must still parse');
  assert.equal(fanout.split, false);
  assert.equal(fanout.claude, null);
  assert.equal(fanout.usd, 12); // legacy max-of-figures ("~20 records" carries no $)

  const outlay = parseCost('Cash outlay ~$3 for Google Places; nothing else.');
  assert.equal(outlay.unknown, false, 'a "Cash outlay" legacy banner must still parse');
  assert.equal(outlay.split, false);
  assert.equal(outlay.usd, 3);

  // The discriminator is "is the part NOTHING BUT label + figure", not "does a
  // figure follow the label" — prose continuing AFTER the figure is still prose.
  const withFigureThenProse = parseCost('Claude $85 fan-out; no cash leaves an account.');
  assert.equal(withFigureThenProse.unknown, false);
  assert.equal(withFigureThenProse.split, false);
  assert.equal(withFigureThenProse.usd, 85);
});

test('parseCost: a lone label with a no-dollar ceiling is still a malformed split', () => {
  // The legacy grammar accepts a bare "> 5" ceiling (CEIL_RX makes the $
  // optional), so the malformed-split guard must recognise that spelling too —
  // otherwise `Cash > 5` slips through to the legacy path and reads as a
  // FIGURE rather than the half-written split it is.
  assert.equal(parseCost('Cash > 5').unknown, true);
  assert.equal(parseCost('Claude ≥ 12').unknown, true);
});

test('parseCost: split labels are case-insensitive', () => {
  const c = parseCost('cash $2 · CLAUDE ~$1 — Google Geocoding.');
  assert.equal(c.usd, 2);
  assert.equal(c.split, true);
  assert.deepEqual(c.claude, { usd: 1, over: false });
});

test('parseCost: legacy single-figure banner parses byte-identically, claude null, split false', () => {
  const c = parseCost('~$2 — Google Geocoding (low-hundreds reqs, under $5).');
  assert.equal(c.usd, 5); // unchanged max-of-figures quirk on the legacy path
  assert.equal(c.split, false);
  assert.equal(c.claude, null);
  assert.equal(c.unknown, false);
});

test('parseCost: legacy "no LLM spend" prose zero is unchanged', () => {
  const c = parseCost('~30 min focused work + test. No LLM spend.');
  assert.equal(c.usd, 0);
  assert.equal(c.unknown, false);
  assert.equal(c.split, false);
  assert.equal(c.claude, null);
});

// --- parseDrainMeta -----------------------------------------------------------

test('parseDrainMeta: id + SEED-WRITE banner', () => {
  const m = parseDrainMeta('231-Other-autonomous-ready-queue-drain.md', plan({ seed: 'NO' }));
  assert.equal(m.id, 231);
  assert.equal(m.seedWrite, 'no');
  assert.equal(m.exclude, null);
});

test('parseDrainMeta: a 4-digit id is parsed; a full-date legacy plan stays Infinity (plan 1002)', () => {
  // the fix: a 4-digit id (plan 1000+) parses in full, not Infinity (was `/^(\d{3})-/` → no match)
  assert.equal(parseDrainMeta('1001-Other-acct-foo.md', plan({ seed: 'NO' })).id, 1001);
  // date-safety preserved: a legacy full-date plan (no NNN prefix) must NOT parse "2026" as an id
  assert.equal(
    parseDrainMeta('2026-05-16-card-ux-followups.md', plan({ seed: 'NO' })).id,
    Infinity,
  );
});

test('parseDrainMeta: 🟥 banner detected', () => {
  const m = parseDrainMeta('150-P07-seed-thing.md', plan({ seed: 'YES' }));
  assert.equal(m.seedWrite, 'yes');
});

// Banner-variant robustness (plan 948): the SEED-WRITE reader must tolerate
// markdown emphasis between the colon and the value. `**SEED-WRITE:** no`
// (colon INSIDE the bold, value OUTSIDE) used to parse seedWrite=null, which
// isSeedWrite() conservatively treats as 🟥 — so a genuine 🟩 docs/wiki plan
// got silently dropped by the LANDING mutex (observed live: plan 943).
test('parseDrainMeta: SEED-WRITE banner — colon+value both inside bold (**SEED-WRITE: no**)', () => {
  const m = parseDrainMeta('900-X-thing.md', sw('> 🟩 **SEED-WRITE: no** — test.\n'));
  assert.equal(m.seedWrite, 'no');
});

test('parseDrainMeta: SEED-WRITE banner — colon inside bold, value outside (**SEED-WRITE:** no)', () => {
  const m = parseDrainMeta('943-X-thing.md', sw('> 🟩 **SEED-WRITE:** no.\n'));
  assert.equal(m.seedWrite, 'no');
});

test('parseDrainMeta: SEED-WRITE banner — no markdown emphasis (🟥 SEED-WRITE yes)', () => {
  const m = parseDrainMeta('901-X-thing.md', sw('> 🟥 SEED-WRITE yes — mutates seed.\n'));
  assert.equal(m.seedWrite, 'yes');
});

test('parseDrainMeta: SEED-WRITE MAYBE parses (not null) so the mutex stays conservative 🟥', () => {
  // MAYBE is captured (not dropped to null); isSeedWrite() treats anything !=
  // 'no' as 🟥, so a "maybe" plan is conservatively withheld under the mutex.
  const m = parseDrainMeta('902-X-thing.md', sw('> **SEED-WRITE:** MAYBE — unsure.\n'));
  assert.equal(m.seedWrite, 'maybe');
});

// Cross-consistency (plan 1324): parseDrainMeta and readSeedMarker both route
// through the ONE shared parse (build-index-lib readSeedWriteValue), so across
// the full live-convention banner table they must never disagree in the
// mutex-relevant direction — a plan the drain mutexes as seed-write while the
// INDEX bullet renders it 🟩 (the 2026-07-02 1278/1282 drift), or vice versa.
// The one deliberate divergence stays: a MISSING banner is 🟩 on the display
// side but conservatively seed-write for the mutex (asserted separately below).
test('parseDrainMeta ⇄ readSeedMarker: agree across the live-convention banner table (plan 1324)', () => {
  // Every banner that carries SOME signal — a parseable value (YES/NO/MAYBE)
  // and/or an emoji. Signal-less mentions (no emoji + unparseable value) are
  // the missing-banner class, asserted in the divergence test below.
  const table = [];
  for (const emoji of ['🟥 ', '🟩 ', '']) {
    for (const value of emoji ? ['YES', 'no', 'MAYBE', 'conditional'] : ['YES', 'no', 'MAYBE']) {
      table.push(
        `> ${emoji}**${MUTATION_BANNER_LABEL}: ${value}** — colon+value inside bold\n`,
        `> ${emoji}**${MUTATION_BANNER_LABEL}:** ${value} — colon inside, value outside\n`,
        `> ${emoji}**${MUTATION_BANNER_LABEL}**: ${value} — colon outside bold\n`,
        `> ${emoji}${MUTATION_BANNER_LABEL}: ${value} — no bold\n`,
        `> ${emoji}***${MUTATION_BANNER_LABEL}:*** ${value} — bold+italic (pre-1324 drain grammar)\n`,
      );
    }
    if (emoji) table.push(`> ${emoji}**${MUTATION_BANNER_LABEL}** — bare form, no value\n`);
  }
  for (const body of table) {
    const drainSeedy = parseDrainMeta('900-X-t.md', body).seedWrite !== 'no'; // isSeedWrite()
    const marker = readSeedMarker(body);
    if (marker === '🟩' && drainSeedy)
      assert.fail(`drain mutexes as seed-write but INDEX renders 🟩: ${JSON.stringify(body)}`);
    if (marker === '🟥' && !drainSeedy)
      assert.fail(`INDEX renders 🟥 but drain lets it bypass the mutex: ${JSON.stringify(body)}`);
  }
});

test('no parseable signal: display defaults 🟩, mutex stays conservative (documented divergence)', () => {
  // Missing banner and signal-less mention (no emoji, unparseable value) are
  // the same class: no signal → 🟩 display default (plan 362), null → drain
  // treats as seed-write (unknown must not land during a LANDING).
  for (const body of [
    '# A plan with no banner at all\n',
    sw('> **SEED-WRITE: conditional** — no emoji\n'),
  ]) {
    assert.equal(readSeedMarker(body), '🟩');
    assert.equal(parseDrainMeta('901-X-t.md', body).seedWrite, null); // null ⇒ isSeedWrite() true
  }
});

test('parseDrainMeta: operator-gated body excluded (account-gated, like 221)', () => {
  const m = parseDrainMeta(
    '221-SEO-recon.md',
    plan({
      extra: 'Operator supplies the volume export (paid/account-gated, not agent-accessible).',
    }),
  );
  assert.equal(m.exclude, 'operator');
});

test('parseDrainMeta: cross-plan Blocked-by excluded as blocked', () => {
  const m = parseDrainMeta(
    '177-P07-thing.md',
    plan({ extra: '**Blocked-by:** 009-common-services-backfill-v2 landing' }),
  );
  assert.equal(m.exclude, 'blocked');
});

// --- Blocked-by / archive check (plan 1819) ----------------------------------
//
// A Blocked-by line naming a plan is verified against a precomputed
// `archivedIds` Set (parseDrainMeta stays pure — no fs read here) instead of
// being trusted at face value: archived ⇒ stale line, include + warn; not
// archived (still in flight elsewhere, or the id matches no plan file at all)
// ⇒ unchanged conservative exclude.

test('parseDrainMeta: Blocked-by naming an ARCHIVED plan is stale — included, with a staleBlockedBy warning (plan 1819)', () => {
  const m = parseDrainMeta(
    '1790-Other-downstream.md',
    plan({ extra: '**Blocked-by:** plan 1760 (in flight)' }),
    { archivedIds: new Set(['1760']) },
  );
  assert.equal(m.exclude, null);
  assert.match(m.staleBlockedBy, /1760/);
  assert.match(m.staleBlockedBy, /archived/);
});

test('parseDrainMeta: Blocked-by naming a plan still in flight (not in archivedIds) stays excluded as blocked — unchanged (plan 1819)', () => {
  const m = parseDrainMeta(
    '1790-Other-downstream.md',
    plan({ extra: '**Blocked-by:** plan 1760 (in flight)' }),
    { archivedIds: new Set(['1761']) }, // a DIFFERENT plan is archived — 1760 itself is not
  );
  assert.equal(m.exclude, 'blocked');
  assert.equal(m.staleBlockedBy, null);
});

test('parseDrainMeta: Blocked-by id matching no plan file anywhere stays excluded — conservative, unchanged (plan 1819)', () => {
  const m = parseDrainMeta(
    '1790-Other-downstream.md',
    plan({ extra: '**Blocked-by:** plan 9999 (unknown)' }),
    { archivedIds: new Set() },
  );
  assert.equal(m.exclude, 'blocked');
  assert.equal(m.staleBlockedBy, null);
});

test('parseDrainMeta: archivedIds omitted (default empty Set) is byte-identical to pre-1819 — plan-shaped Blocked-by still excludes (plan 1819)', () => {
  const m = parseDrainMeta(
    '177-P07-thing.md',
    plan({ extra: '**Blocked-by:** 009-common-services-backfill-v2 landing' }),
  );
  assert.equal(m.exclude, 'blocked');
  assert.equal(m.staleBlockedBy, null);
});

// Review fix: a multi-blocker line ("plan 1055 and plan 1541") is stale only
// when EVERY named blocker id is archived — a single still-open blocker keeps
// the whole line 'blocked', even though an earlier-named sibling already landed.
test('parseDrainMeta: multi-blocker line, only the FIRST-named id archived — stays excluded, not stale (plan 1819 review fix)', () => {
  const m = parseDrainMeta(
    '1790-Other-downstream.md',
    plan({
      extra:
        '**Blocked-by:** plan 1055 (SE national price re-extraction) and plan 1541 (NO+DK national price re-extraction)',
    }),
    { archivedIds: new Set(['1055']) }, // 1541 is still in flight
  );
  assert.equal(m.exclude, 'blocked');
  assert.equal(m.staleBlockedBy, null);
});

test('parseDrainMeta: multi-blocker line, only the SECOND-named id archived — stays excluded, not stale (plan 1819 review fix)', () => {
  const m = parseDrainMeta(
    '1790-Other-downstream.md',
    plan({
      extra:
        '**Blocked-by:** plan 1055 (SE national price re-extraction) and plan 1541 (NO+DK national price re-extraction)',
    }),
    { archivedIds: new Set(['1541']) }, // 1055 is still in flight
  );
  assert.equal(m.exclude, 'blocked');
  assert.equal(m.staleBlockedBy, null);
});

test('parseDrainMeta: multi-blocker line, ALL named ids archived — stale, included, warning names both (plan 1819 review fix)', () => {
  const m = parseDrainMeta(
    '1790-Other-downstream.md',
    plan({
      extra:
        '**Blocked-by:** plan 1055 (SE national price re-extraction) and plan 1541 (NO+DK national price re-extraction)',
    }),
    { archivedIds: new Set(['1055', '1541']) },
  );
  assert.equal(m.exclude, null);
  assert.match(m.staleBlockedBy, /1055/);
  assert.match(m.staleBlockedBy, /1541/);
});

// --- archived-but-not-shipped gets its OWN exclude reason (plan 2496) --------
//
// The drain oracle's archivedIds Set (readArchivedIds, plan 1836) already only
// holds SHIPPED archive ids — a blocker archived 🗄️ SUPERSEDED/abandoned, with no
// ✅ COMPLETED stamp, was NOT in archivedIds and so fell through to the generic
// `exclude: 'blocked'` bucket, indistinguishable from a blocker that is simply
// still open in ready/. That is exactly the standing divergence plan 2496 is
// about: the write-time board gate (blocked-by-lib.mjs's classifyBlocked) applies
// the SAME shipped-stamp test and hard-refuses the claim, every run, on a plan the
// oracle offered as merely 'blocked' — no different-looking than any other blocked
// plan. `archivedUnshippedIds` (the sibling Set to `archivedIds`, both produced by
// one readArchivedIds scan) lets parseDrainMeta name this case
// `blocker_archived_unshipped` instead, so the plan is excluded — never reaches
// the gate — WITH a reason distinct from "blocker still in flight".

test('parseDrainMeta: Blocked-by naming a plan ARCHIVED WITHOUT the shipped stamp gets its own exclude reason, not generic blocked (plan 2496)', () => {
  const m = parseDrainMeta(
    '1790-Other-downstream.md',
    plan({ extra: '**Blocked-by:** plan 1760 (superseded upstream)' }),
    { archivedIds: new Set(), archivedUnshippedIds: new Set(['1760']) },
  );
  assert.equal(m.exclude, 'blocker_archived_unshipped');
  assert.equal(m.staleBlockedBy, null);
  assert.match(m.excludeReason, /1760/);
  assert.match(m.excludeReason, /not-shipped/);
});

test('parseDrainMeta: Blocked-by naming a plan ARCHIVED WITH the shipped stamp still clears normally — no regression of plan 1819 (plan 2496)', () => {
  const m = parseDrainMeta(
    '1790-Other-downstream.md',
    plan({ extra: '**Blocked-by:** plan 1760 (landed upstream)' }),
    // A shipped id must win even when (by construction it never would, but this
    // pins the precedence explicitly) it were also present in archivedUnshippedIds:
    // the ALL-shipped branch is checked FIRST in parseDrainMeta.
    { archivedIds: new Set(['1760']), archivedUnshippedIds: new Set(['1760']) },
  );
  assert.equal(m.exclude, null);
  assert.match(m.staleBlockedBy, /1760/);
  assert.match(m.staleBlockedBy, /archived/);
});

test('parseDrainMeta: multi-blocker line, all archived but only SOME shipped — blocker_archived_unshipped, not stale (plan 2496)', () => {
  const m = parseDrainMeta(
    '1790-Other-downstream.md',
    plan({
      extra:
        '**Blocked-by:** plan 1055 (SE national price re-extraction) and plan 1541 (superseded)',
    }),
    { archivedIds: new Set(['1055']), archivedUnshippedIds: new Set(['1541']) },
  );
  assert.equal(m.exclude, 'blocker_archived_unshipped');
  assert.equal(m.staleBlockedBy, null);
});

test('parseDrainMeta: multi-blocker line, one archived-unshipped and one still fully open — stays generic blocked, not the new reason (plan 2496)', () => {
  const m = parseDrainMeta(
    '1790-Other-downstream.md',
    plan({
      extra:
        '**Blocked-by:** plan 1055 (superseded, archived) and plan 1541 (still in ready/, in flight)',
    }),
    { archivedIds: new Set(), archivedUnshippedIds: new Set(['1055']) }, // 1541 is not archived at all
  );
  assert.equal(m.exclude, 'blocked');
  assert.match(m.excludeReason, /1055/);
  assert.match(m.excludeReason, /1541/);
});

test('parseDrainMeta: archivedUnshippedIds omitted (default empty Set) is byte-identical to pre-2496 behaviour — still excludes as generic blocked', () => {
  const m = parseDrainMeta(
    '1790-Other-downstream.md',
    plan({ extra: '**Blocked-by:** plan 1760 (superseded upstream)' }),
    { archivedIds: new Set() }, // no archivedUnshippedIds passed at all
  );
  assert.equal(m.exclude, 'blocked');
  assert.equal(m.staleBlockedBy, null);
});

// --- strikethrough Blocked-by clearing (plan 2174) ---------------------------
//
// Spec-sweeps/board-passes "clear" a stale blocker by striking it through
// (`~~2123~~ CLEARED …`) instead of erasing it. Strip-then-classify: struck
// plan ids must not feed the shared id reader (no staleBlockedBy resurrection),
// and a struck bare-id line's remainder is judged on its own.

test('parseDrainMeta: a struck bare-id "(i)" — ~~2123~~ CLEARED … — classifies eligible with NO staleBlockedBy noise', () => {
  const m = parseDrainMeta(
    '2142-DQ-thing.md',
    plan({
      extra:
        '**Blocked-by:** ~~2123~~ CLEARED (spec-sweep 2026-07-20) — 2123 LANDED and is archived. Executable now.',
    }),
    { archivedIds: new Set(['2123']) },
  );
  assert.equal(m.exclude, null);
  assert.equal(m.staleBlockedBy, null);
});

test('parseDrainMeta: a struck "plan NNNN" reference "(ii)" classifies eligible with no staleBlockedBy', () => {
  const m = parseDrainMeta(
    '2143-DQ-thing.md',
    plan({ extra: '**Blocked-by:** ~~plan 2123~~ CLEARED — superseded by the national refresh.' }),
    { archivedIds: new Set(['2123']) },
  );
  assert.equal(m.exclude, null);
  assert.equal(m.staleBlockedBy, null);
});

test('parseDrainMeta: an UN-struck reference alongside a struck one "(iii)" still blocks — stripping loosens nothing else', () => {
  const m = parseDrainMeta(
    '2144-DQ-thing.md',
    plan({ extra: '**Blocked-by:** ~~plan 2123~~ now blocked by plan 2200' }),
    { archivedIds: new Set(['2123']) }, // 2200 is not archived
  );
  assert.equal(m.exclude, 'blocked');
  assert.match(m.excludeReason, /2200/);
});

test('parseDrainMeta: a bare struck-only line with NO annotation ("~~2123~~") stays conservatively malformed, not silently eligible', () => {
  // own-diff regression re-check: guarding the classification block on the STRIPPED
  // value's truthiness (rather than the raw line's) would make this empty-after-strip
  // case skip classification entirely and leave exclude=null — the dangerous
  // direction. A bare strikethrough with no "CLEARED …" annotation carries no
  // evidence at all and must stay excluded, same as pre-plan-2174 behavior.
  const m = parseDrainMeta('2147-DQ-thing.md', plan({ extra: '**Blocked-by:** ~~2123~~' }));
  assert.equal(m.exclude, 'malformed');
});

test('parseDrainMeta: sonnet-review regression — a CLEARED first clause does NOT mask a still-open blocker named LATER in the same line', () => {
  // review-flagged failure: "~~2123~~ CLEARED (spec-sweep) — 2123 landed. Still
  // blocked by plan 2200." must still block on 2200 — the leading "cleared" word
  // must not short-circuit classification before extraction sees the rest.
  const m = parseDrainMeta(
    '2146-DQ-thing.md',
    plan({
      extra:
        '**Blocked-by:** ~~2123~~ CLEARED (spec-sweep) — 2123 landed. Still blocked by plan 2200.',
    }),
    { archivedIds: new Set(['2123']) }, // 2200 is NOT archived
  );
  assert.equal(m.exclude, 'blocked');
  assert.match(m.excludeReason, /2200/);
});

// --- multi-line Blocked-by read (plan 2180) -----------------------------------
//
// A body can carry TWO SEPARATE **Blocked-by:** lines (a spec-sweep/board-pass
// appends a new line rather than editing the old one in place). The prior
// non-global BLOCKED_BY_LINE_RX read only the FIRST such line, so a cleared first
// line masked a genuinely open second line — this was strictly more dangerous
// after plan 2174 added BLOCKED_CLEARED_RX (a cleared-looking first line now
// resolves the whole plan as eligible before the second line is ever read).

test('parseDrainMeta: a cleared FIRST Blocked-by line does not mask an open blocker named on a SEPARATE second line', () => {
  const m = parseDrainMeta(
    '2180-DQ-thing.md',
    plan({
      extra:
        '**Blocked-by:** ~~2123~~ CLEARED (spec-sweep) — 2123 landed. Executable now.\n' +
        '> **Blocked-by:** still blocked by plan 2200 pending the schema change.',
    }),
    { archivedIds: new Set(['2123']) }, // 2200 is NOT archived
  );
  assert.equal(m.exclude, 'blocked');
  assert.match(m.excludeReason, /2200/);
});

test('parseDrainMeta: two plain Blocked-by lines both naming open blockers still block on either', () => {
  const m = parseDrainMeta(
    '2181-DQ-thing.md',
    plan({
      extra:
        '**Blocked-by:** plan 1055 (SE national price re-extraction)\n' +
        '**Blocked-by:** plan 1541 (NO+DK national price re-extraction)',
    }),
  );
  assert.equal(m.exclude, 'blocked');
  assert.match(m.excludeReason, /1055/);
  assert.match(m.excludeReason, /1541/);
});

test('parseDrainMeta: own-diff sonnet-review CONFIRMED regression — an explicit "none" FIRST Blocked-by line must not mask an open blocker named on a SEPARATE second line', () => {
  // BLOCKED_NONE_RX is only start-anchored (`^(none|n\/?a)\b`), designed when only a
  // single Blocked-by line was ever read. Joining "none" + "plan 1055 (still pending)"
  // produces "none plan 1055 (still pending)", which still matches `^none\b` — testing
  // the WHOLE joined text against it (before id-extraction ever ran) would let this
  // read as an explicit no-blocker and skip extraction entirely, exactly the class of
  // bug this plan exists to fix. Id-extraction now runs first, so a real plan-id
  // reference anywhere in the joined text always wins over a leading "none".
  const m = parseDrainMeta(
    '2182-DQ-thing.md',
    plan({
      extra: '**Blocked-by:** none\n' + '**Blocked-by:** plan 1055 (still pending schema change)',
    }),
  );
  assert.equal(m.exclude, 'blocked');
  assert.match(m.excludeReason, /1055/);
});

test('parseDrainMeta: an explicit "none" Blocked-by line with no plan id anywhere in the joined text stays eligible (unchanged)', () => {
  const m = parseDrainMeta(
    '2183-DQ-thing.md',
    plan({
      extra: '**Blocked-by:** none (392 has landed; this is its open follow-up).',
    }),
  );
  assert.equal(m.exclude, null);
});

test('parseDrainMeta: a bare "cleared" token (no `~~`) is treated as an explicit none, like "none"/"n/a"', () => {
  const m = parseDrainMeta(
    '2145-DQ-thing.md',
    plan({ extra: '**Blocked-by:** cleared — 2096 landed 2026-07-20 (build log).' }),
  );
  assert.equal(m.exclude, null);
});

test('parseDrainMeta: operator Blocked-by excluded as operator', () => {
  const m = parseDrainMeta(
    '300-X-thing.md',
    plan({ extra: '**Blocked-by:** operator green-light on cost' }),
  );
  assert.equal(m.exclude, 'operator');
});

test('parseDrainMeta: "Blocked-by: none (…)" is eligible, not malformed (407 regression)', () => {
  const m = parseDrainMeta(
    '407-DQ-thing.md',
    plan({ extra: '**Blocked-by:** none (392 has landed; this is its open follow-up).' }),
  );
  assert.equal(m.exclude, null);
});

test('parseDrainMeta: n/a and bare-dash Blocked-by are eligible', () => {
  assert.equal(parseDrainMeta('a.md', plan({ extra: '**Blocked-by:** n/a' })).exclude, null);
  assert.equal(parseDrainMeta('b.md', plan({ extra: '**Blocked-by:** —' })).exclude, null);
  assert.equal(
    parseDrainMeta('c.md', plan({ extra: '**Blocked-by:** none — ready.' })).exclude,
    null,
  );
});

test('parseDrainMeta: malformed Blocked-by excluded conservatively', () => {
  const m = parseDrainMeta(
    '301-X-thing.md',
    plan({ extra: '**Blocked-by:** ¯\\_(ツ)_/¯ something unparseable' }),
  );
  assert.equal(m.exclude, 'malformed');
});

test('parseDrainMeta: 203-shape is eligible with $0 cost', () => {
  const m = parseDrainMeta(
    '203-UI-animalband.md',
    plan({ extra: '**Cost forecast:** ~30 min focused work + test. No LLM spend.' }),
  );
  assert.equal(m.exclude, null);
  assert.equal(m.cost.usd, 0);
});

// --- cost-banner anchoring (plan 2360) ----------------------------------------
// The whole-file loose match used to take the FIRST occurrence of the phrase
// "Cost forecast" anywhere in the file — including a YAML frontmatter `summary:`
// field — instead of the real `> 💰 **Cost forecast:**` banner lower in the
// body. Live case: plan 2320's summary contained "operator-approved cost
// forecast, lean field mask…", which parsed as unknown-cost and blocked its
// promotion to ready/ three times despite a perfectly parseable $0 banner.

test('parseDrainMeta: anchored banner wins over an earlier frontmatter prose mention (2320 regression)', () => {
  const content = [
    '---',
    "summary: 'operator-approved cost forecast, lean field mask, ship it'",
    'stage: specced',
    '---',
    '',
    plan({ extra: '> 💰 **Cost forecast:** $0 — console checks only; no LLM/API spend.' }),
  ].join('\n');
  const m = parseDrainMeta('2320-Infra-thing.md', content);
  assert.equal(m.cost.unknown, false);
  assert.equal(m.cost.usd, 0);
});

test('parseDrainMeta: anchored banner tolerates a bracketed qualifier and picks the real total, not the frontmatter prose', () => {
  const content = [
    '---',
    "summary: 'this plan needed a real cost forecast before shipping'",
    '---',
    '',
    plan({
      extra: '> 💰 **Cost forecast (FIRMED):** ~$8–12 total across two batches.',
    }),
  ].join('\n');
  const m = parseDrainMeta('2321-Infra-thing.md', content);
  assert.equal(m.cost.unknown, false);
  assert.equal(m.cost.usd, 12);
});

test('parseDrainMeta: legacy plan with no anchored banner line still parses via the loose fallback (unchanged)', () => {
  const m = parseDrainMeta(
    '900-Legacy-thing.md',
    plan({ extra: 'Cost forecast: ~$4, one small batch.' }),
  );
  assert.equal(m.cost.unknown, false);
  assert.equal(m.cost.usd, 4);
});

test('parseDrainMeta: no cost-forecast mention anywhere is unknown', () => {
  const m = parseDrainMeta('901-Legacy-thing.md', plan({ extra: 'Just a plain plan body.' }));
  assert.equal(m.cost.unknown, true);
});

// Real banner-shape diversity (plan 2360 review, sonnet-review high): the first
// cut anchored strictly on `> 💰 **Cost forecast:**` (blockquote, bold opens
// right after the emoji, figure outside the bold run) and mis-parsed or missed
// three OTHER shapes actually in use across the plan corpus — the anchor only
// needs 💰 and "Cost forecast" to share a line; everything after the label is
// peeled with the same `[:*\s]*` the pre-2360 loose match always used.

test('parseDrainMeta: dollar figure INSIDE the bold run still parses (1059 shape)', () => {
  const m = parseDrainMeta(
    '1059-Other-thing.md',
    plan({ extra: '> 💰 **Cost forecast: ~$0** for Phase 1 (pure code).' }),
  );
  assert.equal(m.cost.unknown, false);
  assert.equal(m.cost.usd, 0);
});

test('parseDrainMeta: no-blockquote banner still parses (1268 shape)', () => {
  const m = parseDrainMeta(
    '1268-Infra-thing.md',
    plan({ extra: '**💰 Cost forecast:** $0 — small change.' }),
  );
  assert.equal(m.cost.unknown, false);
  assert.equal(m.cost.usd, 0);
});

test('parseDrainMeta: emoji-inside-bold banner still parses (1065 shape)', () => {
  const m = parseDrainMeta(
    '1065-Other-thing.md',
    plan({ extra: '> **💰 Cost forecast:** $0 (pure code + tests + docs).' }),
  );
  assert.equal(m.cost.unknown, false);
  assert.equal(m.cost.usd, 0);
});

test('parseDrainMeta: a frontmatter summary that quotes a 💰 banner VERBATIM does not shadow the real body banner', () => {
  // Adversarial beyond the 2320 shape: the summary doesn't just mention the
  // phrase, it quotes a whole (bogus) banner, 💰 included — stripFrontmatter
  // keeps the scan out of the frontmatter entirely, so only the real body
  // banner is ever a candidate.
  const content = [
    '---',
    "summary: 'see > 💰 **Cost forecast:** $999 — bogus, quoted verbatim'",
    '---',
    '',
    plan({ extra: '> 💰 **Cost forecast:** $0 — the real one.' }),
  ].join('\n');
  const m = parseDrainMeta('2322-Infra-thing.md', content);
  assert.equal(m.cost.unknown, false);
  assert.equal(m.cost.usd, 0);
});

// Round-2 review finding: the loose FALLBACK still scanned raw (unstripped)
// content, so a legacy plan with no real banner but a frontmatter mention was
// still shadowed via that path. Fixed by body-scoping it too.
//
// Round-2 ALSO tightened the primary anchor to require a `**` bold-open
// alongside 💰 (reasoning: plain prose could combine "cost forecast" with an
// unrelated 💰 on one line). Round 3 found this broke every real non-bold
// banner (common in the corpus — see the ANCHORED_COST_BANNER_RX comment); a
// corpus-wide diff (all 2339 plan files) proved the bold requirement changed
// NO real file's outcome while the reverted-to loose anchor's own failure
// mode requires a coincidence (💰 + literal "cost forecast" in ordinary
// prose) nothing in the corpus does today. The bold requirement was reverted;
// the test below documents the accepted trade-off explicitly rather than
// asserting behavior the corpus evidence doesn't support.

test('parseDrainMeta: KNOWN TRADE-OFF — contrived prose combining 💰 and "cost forecast" can still shadow a real banner below it (accepted: no real plan does this; see the corpus-diff comment on ANCHORED_COST_BANNER_RX)', () => {
  const content = plan({
    extra:
      'we debated whether to add a 💰 Cost forecast section up front, decided to add one below.\n\n' +
      '> 💰 **Cost forecast:** $50 — actual estimate.',
  });
  const m = parseDrainMeta('2323-Infra-thing.md', content);
  assert.equal(m.cost.unknown, true);
});

test('parseDrainMeta: a real non-bold banner shape (common in the corpus) still parses correctly', () => {
  const m = parseDrainMeta(
    '2311-DQ-thing.md',
    plan({ extra: '💰 Cost forecast: ~1 short session. No LLM/pipeline spend.' }),
  );
  assert.equal(m.cost.unknown, false);
  assert.equal(m.cost.usd, 0);
});

test('parseDrainMeta: the loose FALLBACK is body-scoped too — a legacy plan with no real banner is not shadowed by a frontmatter mention', () => {
  const content = [
    '---',
    "summary: 'legacy plan, real Cost forecast: $999 mentioned only here'",
    '---',
    '',
    plan({ extra: 'Some legacy plan with no banner at all.' }),
  ].join('\n');
  const m = parseDrainMeta('2324-Infra-thing.md', content);
  assert.equal(m.cost.unknown, true);
});

test('OPERATOR_GATE_RX matches account-gated but not benign operator mentions', () => {
  assert.ok(OPERATOR_GATE_RX.test('data is account-gated'));
  assert.ok(!OPERATOR_GATE_RX.test('the operator chose the calmer default'));
});

// --- operator-interactive exclusion (plan 443) -------------------------------

test('parseDrainMeta: claude-in-chrome body excluded operator-interactive (438 shape)', () => {
  // Marker isolated so the reason names it deterministically; the realistic 438
  // body also carries "operator's logged-in Chrome" (any one marker is enough).
  const m = parseDrainMeta(
    '438-DQ-social-media-liveness-monitor.md',
    plan({ extra: 'reads run via claude-in-chrome (no Graph API / no paid scrape).' }),
  );
  assert.equal(m.exclude, 'operator');
  assert.match(m.excludeReason, /operator-interactive/);
  assert.match(m.excludeReason, /claude-in-chrome/);
});

test('parseDrainMeta: Google Flow body excluded operator-interactive (437 shape)', () => {
  const m = parseDrainMeta(
    '437-UI-icon-system-unification.md',
    plan({
      extra:
        'image generation uses Google Flow (Nano Banana 2) on the operator’s Google AI Pro sub.',
    }),
  );
  assert.equal(m.exclude, 'operator');
  assert.match(m.excludeReason, /google flow/i);
});

test('parseDrainMeta: "operator approval checkpoint" body excluded operator-interactive', () => {
  const m = parseDrainMeta(
    '999-X-thing.md',
    plan({ extra: 'a mandatory chip-preview operator-approval checkpoint before wiring.' }),
  );
  assert.equal(m.exclude, 'operator');
  assert.match(m.excludeReason, /operator-interactive/);
});

test('parseDrainMeta: clean all-code body stays eligible (no false positive — 435 shape)', () => {
  const m = parseDrainMeta(
    '435-DQ-seed-price-row-orphan-dedupe.md',
    plan({ extra: '$0 — deterministic edits over seed; no LLM/API/scraping spend.' }),
  );
  assert.equal(m.exclude, null);
  assert.equal(m.excludeReason, null);
});

// --- cloud stamp and browser reader (plan 7011) ------------------------------

const browserBackground7011 =
  "Background: a tail describing the operator's logged-in browser trips the interactive gate.";
const cloudStamps7011 = ['cloudExec: true', 'cloudEnv: full'];

test('7011: a true cloud stamp keeps the skipped browser match on local and cloud oracle items', () => {
  const reason = operatorInteractiveReasonInBody(browserBackground7011);
  assert.ok(reason);
  for (const options of [{}, { cloudOnly: true, lane: 'full' }]) {
    const m = parseDrainMeta(
      '7011-Coord-browser-reader.md',
      planFm(cloudStamps7011, browserBackground7011),
      options,
    );
    assert.equal(m.exclude, null);
    assert.equal(m.browserWordsSilenced, reason);
    assert.equal(selectEligible([m]).next.browserWordsSilenced, reason);
  }
});

test('7011: loop: hitl keeps the browser reader active on a cloud-stamped plan', () => {
  for (const loop of ['hitl', 'HiTL']) {
    const m = parseDrainMeta(
      '7011-Coord-browser-reader.md',
      planFm([...cloudStamps7011, `loop: ${loop}`], browserBackground7011),
    );
    assert.equal(m.exclude, 'operator');
    assert.match(m.excludeReason, /operator-interactive/);
    assert.equal(m.browserWordsSilenced, null);
  }
});

test('7011: local-only and unstamped plans still report the browser exclusion and remedy', () => {
  const expectedReason =
    'operator-interactive: needs the operator\'s live browser/session (matched "operator\'s logged-in")' +
    '; if the plan needs no live operator: reword the line, stamp cloudExec: true through the spec pass, or stamp operatorGated: false';
  for (const content of [
    planFm(['cloudExec: false'], browserBackground7011),
    plan({ extra: browserBackground7011 }),
  ]) {
    const m = parseDrainMeta('7011-Coord-browser-reader.md', content);
    assert.equal(m.exclude, 'operator');
    assert.equal(m.excludeReason, expectedReason);
    assert.equal(m.browserWordsSilenced, null);
  }
});

test('7011: a cloud-stamped plan with no browser match omits the skipped match from the item', () => {
  const m = parseDrainMeta('7011-Coord-browser-reader.md', planFm(cloudStamps7011));
  assert.equal(m.exclude, null);
  assert.equal(m.browserWordsSilenced, null);
  assert.equal(Object.hasOwn(selectEligible([m]).next, 'browserWordsSilenced'), false);
});

test('7011: operator gate prose and operatorGated: true still exclude cloud-stamped plans', () => {
  for (const content of [
    planFm(cloudStamps7011, 'Operator supplies the volume export.'),
    planFm([...cloudStamps7011, 'operatorGated: true']),
  ]) {
    const m = parseDrainMeta('7011-Coord-browser-reader.md', content);
    assert.equal(m.exclude, 'operator');
    assert.match(m.excludeReason, /operator-gated/);
  }
});

// --- operator-gate SCOPING (plan 2368) ---------------------------------------
//
// Same frontmatter-shadow class plan 2360 closed for the banners: both operator
// regexes used to scan raw whole-file `content`. Three scopes now apply — no
// frontmatter, no close-out tails, and a declared-intent `operatorGated:` stamp
// that beats the text heuristic entirely.

test('parseDrainMeta: a frontmatter summary combining operator+suppl does not gate a body that needs no operator (plan 2368)', () => {
  // OPERATOR_GATE_RX's `[\s\S]{0,40}` window crosses newlines, so this could match
  // frontmatter→body as well as within the summary itself.
  const content = [
    '---',
    "summary: 'the operator must supply nothing here — describes the gate only'",
    '---',
    '',
    plan({ extra: 'Deterministic regex hardening + unit tests. No operator input at all.' }),
  ].join('\n');
  const m = parseDrainMeta('2368-Coord-thing.md', content);
  assert.equal(m.exclude, null);
  assert.equal(m.excludeReason, null);
});

test('parseDrainMeta: BOTH directions — a body that only QUOTES the gate phrases is not gated, one that states a real dependency still is (plan 2368)', () => {
  // The false-NEGATIVE direction is the dangerous one: a fix that silences
  // self-documentation by also silencing real operator dependencies would let an
  // operator-dependent plan into an unattended drain. Pin both.
  const quoting = parseDrainMeta(
    '2368-Coord-thing.md',
    plan({
      extra:
        'Background: a plan whose summary happens to combine "operator" and a "suppl*" word\n' +
        "inside the regex's 40-char window is silently dropped from both drain lanes.",
    }),
  );
  assert.equal(quoting.exclude, 'operator'); // unstamped prose still gates — see the stamp test below

  const real = parseDrainMeta(
    '221-SEO-recon.md',
    plan({ extra: 'Operator supplies the volume export (not agent-accessible).' }),
  );
  assert.equal(real.exclude, 'operator');
  assert.match(real.excludeReason, /operator-gated/);
});

test('parseDrainMeta: operatorGated: false beats the text heuristic; operatorGated: true forces the gate (plan 2368)', () => {
  // The declared-intent stamp is the only mechanism that separates "needs an
  // operator" from "talks about operator-gating" — this plan's own Background
  // sentence is the live case: writing down what the bug is trips the bug.
  const body = plan({
    extra:
      'Background: a summary combining "operator" and a "suppl*" word trips the gate, and a\n' +
      "tail describing the operator's logged-in browser trips the interactive gate.",
  });
  const gatedByProse = parseDrainMeta('2368-Coord-thing.md', body);
  assert.equal(gatedByProse.exclude, 'operator');

  const stampedFalse = parseDrainMeta(
    '2368-Coord-thing.md',
    ['---', 'operatorGated: false', '---', '', body].join('\n'),
  );
  assert.equal(stampedFalse.exclude, null);
  assert.equal(stampedFalse.excludeReason, null);

  // And the forcing direction: a plan with no gate LANGUAGE at all can still declare
  // that it needs the operator.
  const stampedTrue = parseDrainMeta(
    '999-X-thing.md',
    ['---', 'operatorGated: true', '---', '', plan({ extra: 'Deterministic code edits.' })].join(
      '\n',
    ),
  );
  assert.equal(stampedTrue.exclude, 'operator');
  assert.match(stampedTrue.excludeReason, /operator-gated/);
});

test("parseDrainMeta: a close-out tail describing the operator's session does not gate the drainable body (2403's real shape, plan 2368)", () => {
  // 2403 was structured per the repo's own split-don't-sink convention — the
  // operator-needing work carved into a named tail so the body CAN drain — and
  // OPERATOR_INTERACTIVE_RX excluded it anyway. Fixture mirrors 2403's real
  // section shape (heading text and the sentence that follows it).
  const content = plan({
    extra: [
      '## Scope',
      '',
      'Hoist the shared read into one primitive; unit tests only.',
      '',
      "## Close-out follow-up (operator-local tail — split-don't-sink)",
      '',
      "The sweep reads the operator's logged-in CDP Chrome tabs (`accountTabs`) — run it locally",
      'after the land. The unit-test acceptance below is the cloud-drainable body.',
      '',
      '## Verification',
      '',
      'node --test scripts/…',
    ].join('\n'),
  });
  const m = parseDrainMeta('2403-Infra-thing.md', content);
  assert.equal(m.exclude, null);
  assert.equal(m.excludeReason, null);

  // Control: the SAME marker in the drainable body (not in a tail) still gates.
  const inBody = parseDrainMeta(
    '2403-Infra-thing.md',
    plan({ extra: "## Scope\n\nThe sweep reads the operator's logged-in CDP Chrome tabs." }),
  );
  assert.equal(inBody.exclude, 'operator');
  assert.match(inBody.excludeReason, /operator-interactive/);
});

test('closeoutTailSpans: drops only the tail, ends at the next same-or-shallower heading (plan 2368)', () => {
  const body = [
    '## Scope',
    'keep me',
    '## Close-out follow-up (machine-local tail — split-don’t-sink)',
    'drop me',
    '### nested under the tail',
    'drop me too',
    '## Non-goals',
    'keep me as well',
  ].join('\n');
  const joined = closeoutTailSpans(body).join('\n');
  assert.match(joined, /keep me/);
  assert.match(joined, /keep me as well/);
  assert.match(joined, /## Non-goals/);
  assert.doesNotMatch(joined, /drop me/);
});

test('closeoutTailSpans: an H1 tail heading is a tail too — nothing enforces H2 (plan 2368 review finding)', () => {
  const body = [
    '# Close-out follow-up (operator-local tail — split-don’t-sink)',
    "run the sweep on the operator's logged-in Chrome after the land",
  ].join('\n');
  assert.deepEqual(closeoutTailSpans(body), []);
  assert.equal(operatorInteractiveReasonInBody(body), null);
});

test('closeoutTailSpans: only a heading that OPENS with the tail phrase is a tail (plan 2368 review finding)', () => {
  // Two ways an unanchored phrase-match over-reached: a heading DISCUSSING the
  // convention (plan 2368's own, which swallowed the rest of the plan), and an
  // unrelated heading that merely contains "<x>-local tail".
  for (const heading of [
    "### Second live instance: the heuristic defeats the split-don't-sink convention",
    '## Fixing the per-client-local tail latency bug',
  ]) {
    const body = [heading, "the operator's logged-in browser is genuinely needed here"].join('\n');
    assert.deepEqual(closeoutTailSpans(body), [body], heading);
    assert.ok(operatorInteractiveReasonInBody(body), heading);
  }
});

test('closeoutTailSpans: a tail heading QUOTED inside a fenced block is not a boundary (plan 2368 review finding)', () => {
  // The shared fence-aware literals (build-index-lib, plan 2052/2083) — a plan
  // documenting the convention by example must not lose its real body from the scan.
  const body = [
    '## Scope',
    '```markdown',
    '## Close-out follow-up (operator-local tail — split-don’t-sink)',
    '```',
    "the drainable body genuinely needs the operator's logged-in Chrome",
  ].join('\n');
  assert.deepEqual(closeoutTailSpans(body), [body]);
  assert.ok(operatorInteractiveReasonInBody(body));
});

test('closeoutTailSpans: SPANS, so dropping a section cannot fabricate adjacency across the seam (plan 2368 review finding)', () => {
  // Both gate regexes have a bounded cross-newline window, so a spliced-and-rejoined
  // body could match "operator" ↔ "approval checkpoint" text that was never adjacent.
  const body = [
    '## Scope',
    'the last sentence mentions the operator',
    '## Close-out follow-up (operator-local tail — split-don’t-sink)',
    'tail work, dropped',
    '## Verification',
    'approval checkpoint asserted by the suite',
  ].join('\n');
  // Two spans (before / after the tail), so neither regex sees them as one run.
  assert.equal(closeoutTailSpans(body).length, 2);
  assert.equal(operatorInteractiveReasonInBody(body), null);
  assert.equal(operatorGatedByText(body), false);
  // Control: spliced into ONE string, the fabricated adjacency DOES match — this is
  // what the span model prevents.
  assert.ok(operatorInteractiveReason(closeoutTailSpans(body).join('\n')));
});

test('parseDrainMeta: a Blocked-by line inside a frontmatter block scalar is not the plan’s own blocker (plan 2368)', () => {
  const content = [
    '---',
    'summary: |',
    '  quoting an earlier draft that said:',
    '  Blocked-by: plan 999 landing',
    '  …which is no longer true.',
    '---',
    '',
    plan({ extra: 'No blockers.' }),
  ].join('\n');
  const m = parseDrainMeta('2368-Coord-thing.md', content);
  assert.equal(m.blockedBy, null);
  assert.equal(m.exclude, null);
});

test('parseDrainMeta: a frontmatter block scalar containing a bare --- no longer truncates the strip (plan 2368)', () => {
  // stripFrontmatter used to terminate on the first line that TRIMMED to `---`, so
  // the embedded fence below ended the frontmatter early and the bogus banner quoted
  // after it parsed as the real one. The closing fence is now column-0 only.
  const content = [
    '---',
    'summary: |',
    '  quoting an old draft:',
    '  ---',
    '  > 💰 **Cost forecast:** $999 — bogus, still inside the frontmatter',
    '  more notes.',
    '---',
    '',
    plan({ extra: '> 💰 **Cost forecast:** $0 — the real one.' }),
  ].join('\n');
  const m = parseDrainMeta('2368-Coord-thing.md', content);
  assert.equal(m.cost.unknown, false);
  assert.equal(m.cost.usd, 0);
});

// ── plan 2446: the tail axis. A `**Blocked-by:**` line inside a `closeoutTailSpans`
// close-out tail declares a dependency of the deferred operator-local follow-up, not
// of the drainable body (same split-don't-sink reading plan 2368 already applies to
// the operator gates) — so it must not gate. The unsafe direction is answered with a
// loud `tailBlockedBySkipped` note, never silence. Fixture mirrors 2403's real
// close-out-tail section shape (archived plan 2403), same as the operator-gate test
// above.

// Shared close-out-tail fixture bodies (plan 2543 review fix: extracted so the
// parseDrainMeta tests below and the tailOnlyBlockedByLines threading test further
// down exercise the SAME literals instead of each re-typing near-identical copies —
// a future change to the close-out-tail heading shape now needs one edit, not four).
const TAIL_ONLY_BLOCKER_EXTRA = [
  '## Scope',
  '',
  'No real blockers in the body.',
  '',
  "## Close-out follow-up (operator-local tail — split-don't-sink)",
  '',
  '**Blocked-by:** plan 3000 (operator-local follow-up dependency only)',
  '',
  '## Verification',
  '',
  'node --test scripts/…',
].join('\n');
const TAIL_AND_BODY_BLOCKER_EXTRA = [
  '## Scope',
  '',
  '**Blocked-by:** plan 2199 must land first',
  '',
  "## Close-out follow-up (operator-local tail — split-don't-sink)",
  '',
  '**Blocked-by:** plan 3000 (tail-only, must not count)',
  '',
  '## Verification',
  '',
  'node --test scripts/…',
].join('\n');
const TAIL_NO_BLOCKER_EXTRA = [
  "## Close-out follow-up (operator-local tail — split-don't-sink)",
  '',
  'purely descriptive prose, no blocker.',
].join('\n');

test('parseDrainMeta: a Blocked-by line INSIDE a close-out tail does not gate the drainable body (plan 2446)', () => {
  const content = plan({ extra: TAIL_ONLY_BLOCKER_EXTRA });
  const m = parseDrainMeta('2446-Coord-thing.md', content, { archivedIds: new Set() });
  assert.equal(m.blockedBy, null, 'the tail-only line must not surface as the plan’s Blocked-by');
  assert.equal(m.exclude, null, 'must not gate the drainable body');
  assert.match(m.tailBlockedBySkipped, /3000/, 'but a loud note names what was skipped');
});

test('parseDrainMeta: a REAL body Blocked-by still gates even when the tail carries its OWN (unrelated) Blocked-by (plan 2446)', () => {
  const content = plan({ extra: TAIL_AND_BODY_BLOCKER_EXTRA });
  const m = parseDrainMeta('2446-Coord-thing.md', content, { archivedIds: new Set() });
  assert.equal(m.blockedBy, 'plan 2199 must land first');
  assert.equal(m.exclude, 'blocked');
  assert.match(m.excludeReason, /2199/);
  assert.match(m.tailBlockedBySkipped, /3000/);
});

test('parseDrainMeta: no tailBlockedBySkipped field at all when there is no close-out tail Blocked-by (plan 2446)', () => {
  const plain = parseDrainMeta('2446-Coord-thing.md', plan({ extra: 'No blockers.' }));
  assert.equal(plain.tailBlockedBySkipped, null);
  const withTailButNoBlocker = parseDrainMeta(
    '2446-Coord-thing.md',
    plan({ extra: TAIL_NO_BLOCKER_EXTRA }),
  );
  assert.equal(withTailButNoBlocker.tailBlockedBySkipped, null);
});

// ── plan 2543: tailScopedBody/tailOnlyBlockedByLines are now EXPORTED so
// blocked-by-lib.mjs imports them directly instead of keeping an independent copy
// of the tail-scoping wrapper + multiset-diff algorithm, and parseDrainMeta computes
// tailScopedBody ONCE per plan and threads it into both extractBlockedByLine and
// tailOnlyBlockedByLines instead of each re-deriving it. These tests pin that
// threading a precomputed scopedBody through tailOnlyBlockedByLines gives the exact
// same result as letting it compute one internally (the correctness property any
// caching/threading refactor must preserve) — reusing the SAME fixtures already
// exercised above (review fix: no re-typed copies) plus two bodies with no tail at
// all, the shape those fixtures don't cover.
test('2543: tailOnlyBlockedByLines(body, tailScopedBody(body)) matches tailOnlyBlockedByLines(body) with no second argument', () => {
  const bodies = [
    TAIL_ONLY_BLOCKER_EXTRA,
    TAIL_AND_BODY_BLOCKER_EXTRA,
    TAIL_NO_BLOCKER_EXTRA,
    'No close-out tail at all.\n\n**Blocked-by:** plan 477',
  ];
  for (const body of bodies) {
    assert.deepEqual(
      tailOnlyBlockedByLines(body, tailScopedBody(body)),
      tailOnlyBlockedByLines(body),
      `mismatch for body: ${JSON.stringify(body.slice(0, 40))}`,
    );
  }
});

test('OPERATOR_INTERACTIVE_RX matches live-session markers, not benign mentions', () => {
  assert.ok(OPERATOR_INTERACTIVE_RX.test('drive it via claude-in-chrome'));
  assert.ok(OPERATOR_INTERACTIVE_RX.test('generate via Google Flow'));
  assert.ok(OPERATOR_INTERACTIVE_RX.test("on the operator's logged-in session"));
  assert.ok(!OPERATOR_INTERACTIVE_RX.test('a deterministic HTML scrape, no browser'));
  assert.equal(operatorInteractiveReason('a deterministic HTML scrape'), null);
});

// --- selectEligible: reasons -------------------------------------------------

test('selectEligible: empty queue → reason empty', () => {
  const r = selectEligible([]);
  assert.equal(r.reason, 'empty');
});

test('selectEligible: all cross-plan-blocked → all_blocked', () => {
  const r = selectEligible(
    [meta({ id: 10, exclude: 'blocked' }), meta({ id: 11, exclude: 'blocked' })],
    {},
  );
  assert.equal(r.reason, 'all_blocked');
});

test('selectEligible: all operator-gated → all_need_operator', () => {
  const r = selectEligible([meta({ id: 10, exclude: 'operator' })]);
  assert.equal(r.reason, 'all_need_operator');
});

// plan 4532: the drain-start seed mutex is GONE. A 🟥 candidate is eligible while another 🟥
// plan is LANDING — lands serialize at land time (FIFO landing queue, plan 504; head-only merge,
// plan 5398), never at selection. selectEligible no longer takes a
// `landingHeld` input at all; passing the retired option must change nothing, so a future
// re-introduction of the start-time drop fails here.
test('selectEligible (plan 4532): a 🟥 candidate stays ELIGIBLE while a 🟥 land is in flight (landingHeld: true is inert)', () => {
  const r = selectEligible([meta({ id: 10, seedWrite: 'yes' })], { landingHeld: true });
  assert.equal(r.reason, undefined, 'never a nothing-runnable verdict for a lone 🟥 plan');
  assert.equal(r.next.slug, '10-X-test');
  assert.deepEqual(
    r.eligible.map((e) => e.slug),
    ['10-X-test'],
  );
});

test('selectEligible (plan 4532): 🟩 and 🟥 both stay eligible under an in-flight land — 🟩 still sorts first', () => {
  const r = selectEligible(
    [
      meta({ id: 10, seedWrite: 'yes' }),
      meta({ id: 11, seedWrite: 'no' }),
      meta({ id: 12, seedWrite: 'yes' }),
    ],
    { landingHeld: true },
  );
  assert.equal(r.next.slug, '11-X-test');
  assert.deepEqual(
    r.eligible.map((e) => e.slug),
    ['11-X-test', '10-X-test', '12-X-test'],
  );
});

test('selectEligible (plan 4532): both output shapes carry exactly their live keys — no dead mutex-bucket field left behind', () => {
  const ok = selectEligible([meta({ id: 10, seedWrite: 'yes' })]);
  const none = selectEligible([meta({ id: 10, exclude: 'blocked' })]);
  assert.deepEqual(Object.keys(ok).sort(), [
    'eligible',
    'excluded',
    'next',
    'runnableBatches',
    'skippedBatches',
  ]);
  assert.deepEqual(Object.keys(none).sort(), [
    'excluded',
    'reason',
    'runnableBatches',
    'skippedBatches',
  ]);
  assert.equal(none.reason, 'all_blocked');
});

test('selectEligible: malformed-only → all_blocked', () => {
  const r = selectEligible([meta({ id: 12, exclude: 'malformed' })]);
  assert.equal(r.reason, 'all_blocked');
});

// --- plan 3443 gpt-review round: Fixes 1-7 ---------------------------------------------
//
// plan 5741 task 4: the reaper reads the plans whose CLAIM is LANDING (`board.mjs landing-held`
// prints one board-lib grammar line per plan) and pauses a stale one on its claim
// (`board.mjs set-state <id> PAUSED --expect-holder <claim>`), then best-effort writes the REAPED
// note on the row (`board.mjs update <slug> --resume <note>`). These builders make the lines and
// the parsed `held` value the reaper takes, through board-lib's own grammar.
function landingHeldLine({
  planId = '3439',
  slug = `${planId}-Infra-x`,
  stateAt = '2026-08-25T06:00:00.000Z',
  claimSha = 'c1a1aaaa',
  batch = null,
} = {}) {
  return formatLandingHeldLine({ planId, stateAt, claimSha, batch }, slug);
}
const heldOf = (opts) => parseLandingHeldLine(landingHeldLine(opts));
const isPauseWrite = (cmd, args) => cmd === 'node' && args[1] === 'set-state';
const isNoteWrite = (cmd, args) => cmd === 'node' && args[1] === 'update';

// A rev-parse stub that always reports "ref does not resolve" (git exit 1) — the
// no-branch-progress case every Fix 3/4/5 test below wants as an inert default.
function noBranchProgress(cmd, args) {
  if (cmd === 'git' && args.includes('rev-parse')) {
    const e = new Error('not found');
    e.status = 1;
    throw e;
  }
  return undefined; // not handled — caller's dispatcher falls through
}

// --- Fix 1: queueStateFor must not turn an unreadable heartbeat into "stale" -----------

test('queueStateFor (Fix 1): a present queue entry with an ABSENT heartbeat -> queueHeartbeatFresh is null (unknown), never false', () => {
  const result = queueStateFor('/scripts', '3439-Infra-x', Date.now(), {
    _exec: () => JSON.stringify({ position: 1 }), // no heartbeatIso field at all
  });
  assert.equal(result.queueEntryPresent, true);
  assert.equal(
    result.queueHeartbeatFresh,
    null,
    'an absent heartbeat is UNKNOWN, not proof of staleness',
  );
});

test('queueStateFor (Fix 1): a present queue entry with an UNPARSEABLE heartbeat -> queueHeartbeatFresh is null, never false', () => {
  const result = queueStateFor('/scripts', '3439-Infra-x', Date.now(), {
    _exec: () => JSON.stringify({ position: 1, heartbeatIso: 'not-a-real-timestamp' }),
  });
  assert.equal(result.queueEntryPresent, true);
  assert.equal(result.queueHeartbeatFresh, null);
});

test('reapRowIfStale (Fix 1): a present queue entry with an absent heartbeat is NEVER reaped, even with a very old LANDING time and no branch progress', () => {
  const held = heldOf({ stateAt: '2026-08-25T00:00:00.000Z' });
  const nowMs = Date.parse('2026-08-25T08:00:00.000Z'); // 8h old — way past the 45m threshold
  let writeCalled = false;
  const reaped = reapRowIfStale('/scripts', '/repo', held, nowMs, {
    _exec: (cmd, args) => {
      if (cmd === 'node' && args[1] === 'status') return JSON.stringify({ position: 1 }); // present, no heartbeatIso
      if (isPauseWrite(cmd, args) || isNoteWrite(cmd, args)) {
        writeCalled = true;
        return '';
      }
      const r = noBranchProgress(cmd, args);
      if (r !== undefined) return r;
      throw new Error(`unexpected: ${cmd} ${JSON.stringify(args)}`);
    },
    log: () => {},
  });
  assert.equal(
    writeCalled,
    false,
    'an unreadable heartbeat must fail toward "leave it held", not toward reaping',
  );
  assert.equal(reaped, false);
});

test('reapRowIfStale (Fix 1): a present queue entry with an unparseable heartbeat is NEVER reaped', () => {
  const held = heldOf({ stateAt: '2026-08-25T00:00:00.000Z' });
  const nowMs = Date.parse('2026-08-25T08:00:00.000Z');
  let writeCalled = false;
  const reaped = reapRowIfStale('/scripts', '/repo', held, nowMs, {
    _exec: (cmd, args) => {
      if (cmd === 'node' && args[1] === 'status') {
        return JSON.stringify({ position: 1, heartbeatIso: 'garbage' });
      }
      if (isPauseWrite(cmd, args) || isNoteWrite(cmd, args)) {
        writeCalled = true;
        return '';
      }
      const r = noBranchProgress(cmd, args);
      if (r !== undefined) return r;
      throw new Error(`unexpected: ${cmd} ${JSON.stringify(args)}`);
    },
    log: () => {},
  });
  assert.equal(writeCalled, false);
  assert.equal(reaped, false);
});

// --- Fix 2: fetch origin ONCE before any staleness read ---------------------------------
// plan 4532: the drain no longer reads "is the seed lane held" at all; the reaper survives as
// board hygiene (reapStaleLandingRows), so these pin ITS fetch + fail-toward-not-reaping contract.

test('reapStaleLandingRows (Fix 2): runs ONE `git fetch --prune origin` before any staleness read, whenever a plan is LANDING', () => {
  const lines = [
    landingHeldLine({ planId: '3439', stateAt: '2026-08-25T00:00:00.000Z' }),
    landingHeldLine({ planId: '3440', slug: '3440-Infra-y', stateAt: '2026-08-25T00:00:00.000Z' }),
  ];
  const calls = [];
  reapStaleLandingRows({
    scriptsDir: '/scripts',
    repoRoot: '/repo',
    _exec: (cmd, args) => {
      calls.push([cmd, args]);
      if (cmd === 'node' && args[1] === 'landing-held') return lines.join('\n') + '\n';
      if (cmd === 'git' && args.includes('fetch')) return '';
      // a live queue entry with a fresh heartbeat — never stale, so nothing is written
      if (cmd === 'node' && args[1] === 'status') {
        return JSON.stringify({ position: 1, heartbeatIso: new Date().toISOString() });
      }
      const r = noBranchProgress(cmd, args);
      if (r !== undefined) return r;
      throw new Error(`unexpected: ${cmd} ${JSON.stringify(args)}`);
    },
    log: () => {},
  });
  const fetchCalls = calls.filter((c) => c[0] === 'git' && c[1].includes('fetch'));
  assert.equal(fetchCalls.length, 1, 'exactly one fetch for the whole call, never per-plan');
  // `--prune` (re-review round 2): a deleted execution branch must not leave a remote-tracking
  // ref behind for the branch probe to answer from.
  assert.deepEqual(fetchCalls[0][1], ['-C', '/repo', 'fetch', '--prune', 'origin']);
  const fetchIdx = calls.indexOf(fetchCalls[0]);
  const statusIdx = calls.findIndex((c) => c[0] === 'node' && c[1][1] === 'status');
  assert.ok(statusIdx !== -1, 'the staleness read did happen');
  assert.ok(fetchIdx < statusIdx, 'the fetch must run BEFORE any staleness read');
});

test('reapStaleLandingRows (Fix 2): a fetch failure reaps NOTHING — no reap machinery runs on unrefreshed refs', () => {
  const lines = [landingHeldLine()];
  const logs = [];
  const calls = [];
  const reaped = reapStaleLandingRows({
    scriptsDir: '/scripts',
    repoRoot: '/repo',
    _exec: (cmd, args) => {
      calls.push([cmd, args]);
      if (cmd === 'node' && args[1] === 'landing-held') return lines.join('\n') + '\n';
      if (cmd === 'git' && args.includes('fetch')) throw new Error('could not resolve host');
      throw new Error(`unexpected call reached reap machinery: ${cmd} ${JSON.stringify(args)}`);
    },
    log: (m) => logs.push(m),
  });
  assert.deepEqual(reaped, []);
  assert.ok(
    calls.some((c) => c[0] === 'git' && c[1].includes('fetch')),
    'a fetch WAS attempted',
  );
  assert.ok(
    !calls.some((c) => c[0] === 'node' && ['status', 'set-state', 'update'].includes(c[1][1])),
    'no reap machinery (queue status / claim pause / row note) ran once the fetch failed',
  );
  assert.ok(
    logs.some((m) => /fetch/i.test(m)),
    'logs a one-line notice about the failed fetch',
  );
});

test('reapStaleLandingRows: a provably-stale LANDING claim is paused on that claim and its plan id returned; nothing LANDING → nothing spawned past the board read', () => {
  const sha = 'c1a1aaaa';
  const line = landingHeldLine({ planId: '3439', claimSha: sha });
  const writes = [];
  const reaped = reapStaleLandingRows({
    scriptsDir: '/scripts',
    repoRoot: '/repo',
    _exec: (cmd, args) => {
      if (cmd === 'node' && args[1] === 'landing-held') return line + '\n';
      if (cmd === 'git' && args.includes('fetch')) return '';
      if (cmd === 'node' && args[1] === 'status') return JSON.stringify({ position: 0 });
      if (isPauseWrite(cmd, args) || isNoteWrite(cmd, args)) {
        writes.push(args.slice(1));
        return '';
      }
      const r = noBranchProgress(cmd, args);
      if (r !== undefined) return r;
      throw new Error(`unexpected: ${cmd} ${JSON.stringify(args)}`);
    },
    log: () => {},
  });
  assert.deepEqual(reaped, ['3439']);
  assert.equal(writes.length, 2);
  assert.deepEqual(writes[0], ['set-state', '3439', 'PAUSED', '--expect-holder', sha]);
  assert.deepEqual(writes[1].slice(0, 3), ['update', '3439-Infra-x', '--resume']);
  assert.match(writes[1][3], /^REAPED .* auto-paused by queue-drain$/);

  const calls = [];
  const none = reapStaleLandingRows({
    scriptsDir: '/scripts',
    repoRoot: '/repo',
    _exec: (cmd, args) => {
      calls.push([cmd, args]);
      const e = new Error('not held');
      e.status = 1; // board.mjs landing-held's documented "nothing is LANDING"
      throw e;
    },
    log: () => {},
  });
  assert.deepEqual(none, []);
  assert.equal(calls.length, 1, 'only the board read — no fetch, no reap machinery');
});

test('reapStaleLandingRows: an unparseable landing-held line is dropped, never reaped', () => {
  const calls = [];
  const reaped = reapStaleLandingRows({
    scriptsDir: '/scripts',
    repoRoot: '/repo',
    _exec: (cmd, args) => {
      calls.push([cmd, args]);
      if (cmd === 'node' && args[1] === 'landing-held') return '3439 LANDING since garbled\n';
      throw new Error(`unexpected: ${cmd} ${JSON.stringify(args)}`);
    },
    log: () => {},
  });
  assert.deepEqual(reaped, []);
  assert.equal(calls.length, 1, 'nothing readable is LANDING, so no fetch and no reap machinery');
});

// plan 3443 re-review round 2: a genuinely DEAD batch member must still be reapable.
//
// An earlier pass forced every batch member with no queue entry to "unknown" so a mis-resolved
// batch slug could never trigger a reap. That was wrong twice over: a LIVE batch is already
// protected by the branch probe (the test below pins that), and a dead batch's queue entry is
// gone permanently — so "unknown" never resolves and the plan becomes unreapable forever,
// re-creating the indefinite seed-lane wedge this plan exists to end, for batch members.
test('reapRowIfStale (re-review): a genuinely dead batch member IS reaped — "unknown" must not be permanent', () => {
  const opts = { batch: 'batch-2026-08-25-smalls', stateAt: '2026-08-25T00:00:00.000Z' };
  const line = landingHeldLine(opts);
  const nowMs = Date.parse('2026-08-25T08:00:00.000Z'); // 8h old, no queue entry, no branch
  let pauseCalled = false;
  const reaped = reapRowIfStale('/scripts', '/repo', heldOf(opts), nowMs, {
    _exec: (cmd, args) => {
      if (cmd === 'node' && args[1] === 'status') return JSON.stringify({ position: 0 }); // absent
      if (cmd === 'node' && args[1] === 'landing-held') return line + '\n'; // TOCTOU re-check
      if (isPauseWrite(cmd, args)) {
        pauseCalled = true;
        return '';
      }
      if (isNoteWrite(cmd, args)) return '';
      const r = noBranchProgress(cmd, args);
      if (r !== undefined) return r;
      throw new Error(`unexpected: ${cmd} ${JSON.stringify(args)}`);
    },
    log: () => {},
  });
  assert.equal(pauseCalled, true, 'a dead batch member must not be permanently unreapable');
  assert.equal(reaped, true);
});

// ...and the reason the guard above was unnecessary: a LIVE batch is protected by the BRANCH
// probe, which Fix 3 routed to the batch slug. The batch's execution branch exists and has moved
// since the LANDING time, so the plan is not stale no matter what the queue lookup says.
test('reapRowIfStale (re-review): a LIVE batch is protected by the batch-slug BRANCH probe, not by the queue answer', () => {
  const opts = { batch: 'batch-2026-08-25-smalls', stateAt: '2026-08-25T00:00:00.000Z' };
  const line = landingHeldLine(opts);
  const nowMs = Date.parse('2026-08-25T08:00:00.000Z');
  const probedRefs = [];
  let writeCalled = false;
  const reaped = reapRowIfStale('/scripts', '/repo', heldOf(opts), nowMs, {
    _exec: (cmd, args) => {
      if (cmd === 'node' && args[1] === 'status') return JSON.stringify({ position: 0 }); // absent
      if (cmd === 'node' && args[1] === 'landing-held') return line + '\n';
      if (isPauseWrite(cmd, args) || isNoteWrite(cmd, args)) {
        writeCalled = true;
        return '';
      }
      if (cmd === 'git' && args.includes('rev-parse')) {
        probedRefs.push(args[args.length - 1]);
        return 'deadbeef\n';
      }
      if (cmd === 'git' && args.includes('log')) {
        return `${Math.floor(Date.parse('2026-08-25T04:00:00.000Z') / 1000)}\n`; // after LANDING
      }
      throw new Error(`unexpected: ${cmd} ${JSON.stringify(args)}`);
    },
    log: () => {},
  });
  assert.equal(writeCalled, false, 'a live batch is never reaped');
  assert.equal(reaped, false);
  assert.ok(
    probedRefs.some((r) => r.includes('batch-2026-08-25-smalls')),
    'the branch probe used the BATCH slug, not the member plan slug',
  );
  assert.ok(
    !probedRefs.some((r) => r.includes('3439-Infra-x')),
    'the member slug is never used for a liveness probe',
  );
});

// An ORDINARY plan with no queue entry reads as genuinely absent — unchanged by any of the above.
test('reapRowIfStale (re-review): an ORDINARY plan with no queue entry is still reaped', () => {
  const opts = { stateAt: '2026-08-25T00:00:00.000Z' };
  const line = landingHeldLine(opts);
  const nowMs = Date.parse('2026-08-25T08:00:00.000Z');
  let pauseCalled = false;
  const reaped = reapRowIfStale('/scripts', '/repo', heldOf(opts), nowMs, {
    _exec: (cmd, args) => {
      if (cmd === 'node' && args[1] === 'status') return JSON.stringify({ position: 0 });
      if (cmd === 'node' && args[1] === 'landing-held') return line + '\n'; // TOCTOU re-check
      if (isPauseWrite(cmd, args)) {
        pauseCalled = true;
        return '';
      }
      if (isNoteWrite(cmd, args)) return '';
      const r = noBranchProgress(cmd, args);
      if (r !== undefined) return r;
      throw new Error(`unexpected: ${cmd} ${JSON.stringify(args)}`);
    },
    log: () => {},
  });
  assert.equal(pauseCalled, true);
  assert.equal(reaped, true);
});

// plan 3443 re-review round 2: a git commit timestamp is whole Unix SECONDS — `%ct` is an
// integer and `%cI` renders it as `2026-08-25T15:52:59+00:00`, never with a fraction. The LANDING
// time carries milliseconds. So a commit in the same second as the claim compares 00.000 against
// 00.812 and reads as "no progress" — toward reaping a live land. Truncating the STAMP to its
// second and comparing `>=` makes them comparable and rounds the shared second toward progress.
//
// The stub below emits REAL git output shapes (bare integer seconds). An earlier pass pinned
// this with `…:00.750Z`, which git cannot produce — so the test passed while the code did
// nothing.
test('branchProgressedSince (re-review): a commit in the SAME second as a ms-precision stamp counts as progress', () => {
  const landingIso = '2026-08-25T00:00:00.812Z'; // the real shape a LANDING stateAt carries
  const tipSec = Math.floor(Date.parse('2026-08-25T00:00:00.000Z') / 1000); // same second, "before"
  const progressed = branchProgressedSince('/repo', '3439-Infra-x', landingIso, {
    _exec: (cmd, args) => {
      if (args.includes('rev-parse')) return 'deadbeef\n';
      if (args.includes('log')) return `${tipSec}\n`;
      throw new Error(`unexpected: ${cmd} ${JSON.stringify(args)}`);
    },
  });
  assert.equal(progressed, true, 'same-second commits round toward progress, never toward reaping');
});

test('branchProgressedSince (re-review): a commit a full second BEFORE the stamp is still not progress', () => {
  const landingIso = '2026-08-25T00:00:05.812Z';
  const tipSec = Math.floor(Date.parse('2026-08-25T00:00:04.000Z') / 1000);
  const progressed = branchProgressedSince('/repo', '3439-Infra-x', landingIso, {
    _exec: (cmd, args) => {
      if (args.includes('rev-parse')) return 'deadbeef\n';
      if (args.includes('log')) return `${tipSec}\n`;
      throw new Error(`unexpected: ${cmd} ${JSON.stringify(args)}`);
    },
  });
  assert.equal(progressed, false, 'the rounding is one second wide, not unbounded');
});

// --- Fix 3: a batch MEMBER must not be reaped off its OWN slug -------------------------

test('reapRowIfStale (Fix 3): a batch MEMBER whose BATCH is live (queue entry + fresh heartbeat under the BATCH slug) is NEVER reaped', () => {
  const nowMs = Date.parse('2026-08-25T08:00:00.000Z');
  const held = heldOf({
    planId: '3309',
    slug: '3309-P02-member',
    batch: 'batch-2026-08-25-sonnet-smalls',
    stateAt: '2026-08-25T06:00:00.000Z', // 120m old — well past the 45m threshold
  });
  const statusCalls = [];
  const reaped = reapRowIfStale('/scripts', '/repo', held, nowMs, {
    _exec: (cmd, args) => {
      if (cmd === 'node' && args[1] === 'status') {
        statusCalls.push(args[2]);
        if (args[2] === 'batch-2026-08-25-sonnet-smalls') {
          return JSON.stringify({
            position: 1,
            heartbeatIso: new Date(nowMs - 60000).toISOString(), // fresh, 1m old
          });
        }
        return JSON.stringify({ position: 0 }); // the WRONG (member) slug has no entry
      }
      const r = noBranchProgress(cmd, args);
      if (r !== undefined) return r;
      throw new Error(`unexpected: ${cmd} ${JSON.stringify(args)}`);
    },
    log: () => {},
  });
  assert.deepEqual(
    statusCalls,
    ['batch-2026-08-25-sonnet-smalls'],
    'the queue lookup must use the BATCH slug, never the member plan slug',
  );
  assert.equal(reaped, false, 'a live batch must never be reaped via a member');
});

// plan 5741 task 4: the analogue of the old "unparseable batch= marker" case. A LANDING claim
// whose plan slug cannot be resolved and that names no batch (`plan=- batch=-`) has nothing to
// look the queue or branch up by: UNKNOWN, and never reaped.
test('reapRowIfStale (Fix 3): a LANDING claim with no resolvable slug and no batch is UNKNOWN without shelling out, and is never reaped', () => {
  const nowMs = Date.parse('2026-08-25T08:00:00.000Z');
  const line = landingHeldLine({ planId: '3309', slug: null, stateAt: '2026-08-25T06:00:00.000Z' });
  assert.match(line, / plan=- batch=-$/, 'the fixture is the unresolved-slug line shape');
  const calls = [];
  const logs = [];
  const reaped = reapRowIfStale('/scripts', '/repo', parseLandingHeldLine(line), nowMs, {
    _exec: (cmd, args) => {
      calls.push([cmd, args]);
      const e = new Error('must not be called');
      e.status = 1;
      throw e;
    },
    log: (m) => logs.push(m),
  });
  assert.equal(reaped, false);
  assert.deepEqual(
    calls,
    [],
    'an unresolved slug must short-circuit before any queue/branch shell-out',
  );
  assert.ok(
    logs.some((m) => /could not be resolved/.test(m) && /never reaping/.test(m)),
    'logs why the plan is being treated as unknown',
  );
});

// --- Fix 4: TOCTOU — re-check the claim immediately before the write -------------------

// The shared stale-plan exec for the Fix 4 tests: no queue entry, no branch, and `landing-held`
// answers with whatever the re-check should see.
function toctouExec({ recheck, onPause = () => '', onNote = () => '' }) {
  const seen = { landingHeld: 0, pause: 0, note: 0 };
  const _exec = (cmd, args) => {
    if (cmd === 'node' && args[1] === 'status') return JSON.stringify({ position: 0 });
    if (cmd === 'node' && args[1] === 'landing-held') {
      seen.landingHeld++;
      return recheck();
    }
    if (isPauseWrite(cmd, args)) {
      seen.pause++;
      return onPause(args);
    }
    if (isNoteWrite(cmd, args)) {
      seen.note++;
      return onNote(args);
    }
    const r = noBranchProgress(cmd, args);
    if (r !== undefined) return r;
    throw new Error(`unexpected: ${cmd} ${JSON.stringify(args)}`);
  };
  return { _exec, seen };
}

test('reapRowIfStale (Fix 4): the LANDING time changing between verdict and write ABORTS the reap', () => {
  const oldIso = '2026-08-25T06:00:00.000Z';
  const newIso = '2026-08-25T07:55:00.000Z'; // a resumed session re-entered LANDING moments ago
  const nowMs = Date.parse('2026-08-25T08:00:00.000Z');
  const logs = [];
  const { _exec, seen } = toctouExec({
    recheck: () => landingHeldLine({ stateAt: newIso }) + '\n',
  });
  const reaped = reapRowIfStale('/scripts', '/repo', heldOf({ stateAt: oldIso }), nowMs, {
    _exec,
    log: (m) => logs.push(m),
  });
  assert.equal(reaped, false, 'the reap must be aborted');
  assert.equal(seen.pause, 0, 'the claim pause must never fire once the LANDING time changed');
  assert.equal(seen.note, 0);
  assert.equal(seen.landingHeld, 1, 'a re-check landing-held read happens right before the write');
  assert.ok(logs.some((m) => /changed between the verdict and the write/.test(m)));
});

test('reapRowIfStale (Fix 4): the claim sha changing between verdict and write ABORTS the reap', () => {
  const nowMs = Date.parse('2026-08-25T08:00:00.000Z');
  const logs = [];
  // A takeover re-claimed the plan and re-entered LANDING with the same stamp text.
  const { _exec, seen } = toctouExec({
    recheck: () => landingHeldLine({ claimSha: 'beef2222' }) + '\n',
  });
  const reaped = reapRowIfStale('/scripts', '/repo', heldOf({ claimSha: 'c1a1aaaa' }), nowMs, {
    _exec,
    log: (m) => logs.push(m),
  });
  assert.equal(reaped, false);
  assert.equal(seen.pause, 0, "a different claim is never paused on another claim's verdict");
  assert.ok(logs.some((m) => /claim c1a1aaaa .*now claim beef2222/.test(m)));
});

test('reapRowIfStale (Fix 4): a plan no longer LANDING at write time ABORTS the reap', () => {
  const nowMs = Date.parse('2026-08-25T08:00:00.000Z');
  const logs = [];
  const { _exec, seen } = toctouExec({
    recheck: () => {
      const e = new Error('not held');
      e.status = 1; // nothing is LANDING any more
      throw e;
    },
  });
  const reaped = reapRowIfStale('/scripts', '/repo', heldOf(), nowMs, {
    _exec,
    log: (m) => logs.push(m),
  });
  assert.equal(reaped, false);
  assert.equal(seen.pause, 0);
  assert.ok(logs.some((m) => /no longer LANDING at write time/.test(m)));
});

test('reapRowIfStale (Fix 4): the same claim still LANDING since the same time at write time REAPS normally', () => {
  const nowMs = Date.parse('2026-08-25T08:00:00.000Z');
  const pauses = [];
  const { _exec, seen } = toctouExec({
    recheck: () => landingHeldLine() + '\n', // unchanged
    onPause: (args) => {
      pauses.push(args.slice(1));
      return '';
    },
  });
  const reaped = reapRowIfStale('/scripts', '/repo', heldOf(), nowMs, { _exec, log: () => {} });
  assert.equal(reaped, true, 'a genuinely stale, unchanged LANDING is still reaped');
  assert.deepEqual(pauses, [['set-state', '3439', 'PAUSED', '--expect-holder', 'c1a1aaaa']]);
  assert.equal(seen.note, 1, 'the REAPED note goes on the plan row');
});

test('reapRowIfStale: a refused claim pause is no reap and writes no note; a failed note still counts the reap', () => {
  const nowMs = Date.parse('2026-08-25T08:00:00.000Z');
  const refused = toctouExec({
    recheck: () => landingHeldLine() + '\n',
    onPause: () => {
      throw new Error('holder changed');
    },
  });
  assert.equal(
    reapRowIfStale('/scripts', '/repo', heldOf(), nowMs, { _exec: refused._exec, log: () => {} }),
    false,
  );
  assert.equal(refused.seen.note, 0, 'no REAPED note for a plan whose claim was not paused');

  const noteFails = toctouExec({
    recheck: () => landingHeldLine() + '\n',
    onNote: () => {
      throw new Error('board write lost a race');
    },
  });
  const logs = [];
  assert.equal(
    reapRowIfStale('/scripts', '/repo', heldOf(), nowMs, {
      _exec: noteFails._exec,
      log: (m) => logs.push(m),
    }),
    true,
    'the claim is paused; the row note is best effort',
  );
  assert.ok(logs.some((m) => /could not write the REAPED note/.test(m)));
});

// --- Fix 5: a LANDING with no readable time can never be proven stale -------------------
// plan 5741 task 4: the LANDING time is the claim's `stateAt`, so the old "stray landing@ token
// in the resume cell" case no longer exists; its analogue is a claim whose LANDING time is
// unknown (`since unknown`), which must never reap however stale everything else looks.

test('reapRowIfStale (Fix 5): a LANDING claim with an unknown LANDING time is never reaped', () => {
  const line = landingHeldLine({ stateAt: null });
  assert.match(line, / since unknown /, 'the fixture is the unknown-time line shape');
  const nowMs = Date.parse('2026-08-25T08:00:00.000Z');
  let writeCalled = false;
  const reaped = reapRowIfStale('/scripts', '/repo', parseLandingHeldLine(line), nowMs, {
    _exec: (cmd, args) => {
      if (cmd === 'node' && args[1] === 'status') return JSON.stringify({ position: 0 });
      if (cmd === 'node' && args[1] === 'landing-held') return line + '\n';
      if (isPauseWrite(cmd, args) || isNoteWrite(cmd, args)) {
        writeCalled = true;
        return '';
      }
      const r = noBranchProgress(cmd, args);
      if (r !== undefined) return r;
      throw new Error(`unexpected: ${cmd} ${JSON.stringify(args)}`);
    },
    log: () => {},
  });
  assert.equal(writeCalled, false, 'no LANDING time — staleness cannot be proven');
  assert.equal(reaped, false);
});

// --- Fix 6: `--ready` (repoRoot: null) reaps nothing and spawns nothing ------------------

test('reapStaleLandingRows (Fix 6): repoRoot: null spawns nothing and reaps nothing (no origin to judge staleness against)', () => {
  const calls = [];
  const logs = [];
  const reaped = reapStaleLandingRows({
    scriptsDir: '/scripts',
    repoRoot: null,
    _exec: (cmd, args) => {
      calls.push([cmd, args]);
      throw new Error(`unexpected: ${cmd} ${JSON.stringify(args)}`);
    },
    log: (m) => logs.push(m),
  });
  assert.deepEqual(reaped, []);
  assert.deepEqual(calls, []);
  assert.deepEqual(logs, []);
});

// The BATCH twin of the plan-4532 pin above: a 🟥 train is offered while a 🟥 land is in flight
// too — computeRunnableBatches carried the same start-time drop and lost it in the same change.
test('selectEligible (batch path, plan 4532): a 🟥 train IS offered while a 🟥 land is in flight (landingHeld: true is inert)', () => {
  const r = selectEligible(
    [
      heldMeta({ id: 20, slug: 'batch-seed', seedWrite: 'yes' }),
      heldMeta({ id: 21, slug: 'batch-seed' }),
    ],
    { landingHeld: true, batchRoster: [rosterEntry('batch-seed', [20, 21])] },
  );
  assert.equal(r.runnableBatches.length, 1);
  assert.equal(r.runnableBatches[0].slug, 'batch-seed');
  assert.equal(r.runnableBatches[0].seedWrite, 'yes');
  assert.deepEqual(r.skippedBatches, []);
});

// --- selectEligible: ordering ------------------------------------------------

test('selectEligible: 🟩 before 🟥, then id ascending', () => {
  const r = selectEligible([
    meta({ id: 233, seedWrite: 'no' }),
    meta({ id: 150, seedWrite: 'yes' }),
    meta({ id: 203, seedWrite: 'no' }),
    meta({ id: 100, seedWrite: 'yes' }),
  ]);
  assert.deepEqual(
    r.eligible.map((e) => e.slug),
    ['203-X-test', '233-X-test', '100-X-test', '150-X-test'],
  );
  assert.equal(r.next.slug, '203-X-test'); // lowest-id 🟩 first
});

test('selectEligible: within a seed group, cheaper cost sorts first', () => {
  const r = selectEligible([
    meta({ id: 100, seedWrite: 'no', cost: '$5' }),
    meta({ id: 200, seedWrite: 'no', cost: '$0' }),
    meta({ id: 300, seedWrite: 'no', cost: '$2' }),
  ]);
  assert.deepEqual(
    r.eligible.map((e) => e.slug),
    ['200-X-test', '300-X-test', '100-X-test'], // $0 < $2 < $5
  );
});

test('selectEligible: cost asc respects 🟩-first; unknown cost sorts last in group', () => {
  const r = selectEligible([
    meta({ id: 10, seedWrite: 'yes', cost: '$1' }), // 🟥 cheap
    meta({ id: 20, seedWrite: 'no', cost: null }), //  🟩 unknown cost → last in 🟩
    meta({ id: 30, seedWrite: 'no', cost: '$4' }), //  🟩 known cost
    meta({ id: 40, seedWrite: 'yes', cost: '$0' }), // 🟥 cheapest seed
  ]);
  // 🟩 group first (cost asc, unknown last): 30 ($4) then 20 (unknown);
  // 🟥 group next (cost asc): 40 ($0) then 10 ($1).
  assert.deepEqual(
    r.eligible.map((e) => e.slug),
    ['30-X-test', '20-X-test', '40-X-test', '10-X-test'],
  );
});

test('selectEligible: equal cost falls back to plan-id ascending', () => {
  const r = selectEligible([
    meta({ id: 300, seedWrite: 'no', cost: '$0' }),
    meta({ id: 100, seedWrite: 'no', cost: '$0' }),
    meta({ id: 200, seedWrite: 'no', cost: '$0' }),
  ]);
  assert.deepEqual(
    r.eligible.map((e) => e.slug),
    ['100-X-test', '200-X-test', '300-X-test'],
  );
});

// --- plan 2328: priority: high is the FIRST sort key -------------------------

test('selectEligible (plan 2328): priority beats a cheaper AND greener non-priority plan', () => {
  const r = selectEligible([
    meta({ id: 100, seedWrite: 'no', cost: '$0' }), // 🟩 free — normally first
    { ...meta({ id: 200, seedWrite: 'yes', cost: '$9' }), priority: true, priorityTier: 'high' }, // ⚡ 🟥 expensive
  ]);
  assert.equal(r.next.slug, '200-X-test'); // ⚡ wins over both lane and cost
  assert.equal(r.next.priority, true); // surfaced in the oracle item
  assert.equal(r.eligible[1].priority, undefined); // absent on a normal plan
});

test('selectEligible (plan 2328): hard gates still exclude a priority plan — priority never gates', () => {
  const r = selectEligible([
    {
      ...meta({ id: 200, seedWrite: 'no', exclude: 'blocked' }),
      priority: true,
      priorityTier: 'high',
    },
    meta({ id: 100, seedWrite: 'no', cost: '$0' }),
  ]);
  assert.equal(r.next.slug, '100-X-test'); // the excluded ⚡ plan never re-enters
  assert.equal(r.excluded[0].slug, '200-X-test');
});

test('selectEligible (plan 2328): two priority plans fall back to the normal chain between themselves', () => {
  const r = selectEligible([
    { ...meta({ id: 100, seedWrite: 'yes', cost: '$0' }), priority: true, priorityTier: 'high' }, // ⚡ 🟥
    { ...meta({ id: 300, seedWrite: 'no', cost: '$5' }), priority: true, priorityTier: 'high' }, // ⚡ 🟩 pricier
    { ...meta({ id: 200, seedWrite: 'no', cost: '$1' }), priority: true, priorityTier: 'high' }, // ⚡ 🟩 cheap
    meta({ id: 50, seedWrite: 'no', cost: '$0' }), // normal — behind every ⚡
  ]);
  // Within the ⚡ group the pre-2328 chain holds: 🟩 before 🟥, cost asc.
  assert.deepEqual(
    r.eligible.map((e) => e.slug),
    ['200-X-test', '300-X-test', '100-X-test', '50-X-test'],
  );
});

// --- plan 2520: three-tier priority — high > medium/unstamped > low ----------

test('selectEligible (plan 2520): high > medium/unstamped > low, tie-break unchanged below the tier', () => {
  const r = selectEligible([
    { ...meta({ id: 100, seedWrite: 'no', cost: '$0' }), priorityTier: 'low' }, // sinks last
    meta({ id: 200, seedWrite: 'no', cost: '$0' }), // unstamped = medium
    { ...meta({ id: 300, seedWrite: 'no', cost: '$0' }), priorityTier: 'medium' }, // explicit medium
    { ...meta({ id: 400, seedWrite: 'no', cost: '$5' }), priorityTier: 'high' },
  ]);
  assert.deepEqual(
    r.eligible.map((e) => e.slug),
    // high first; medium and unstamped tie at the SAME tier and fall back to the pre-2328
    // chain between themselves (both 🟩/$0 here, so id-asc); low sinks below all of them.
    ['400-X-test', '200-X-test', '300-X-test', '100-X-test'],
  );
});

test('selectEligible (plan 2520): low sinks BELOW the unstamped bulk, not merely "not high"', () => {
  const r = selectEligible([
    { ...meta({ id: 100, seedWrite: 'no', cost: '$9' }), priorityTier: 'low' }, // 🟩 cheap-lane but low tier
    meta({ id: 200, seedWrite: 'yes', cost: '$0' }), // 🟥 unstamped — would normally sort BEHIND 🟩
  ]);
  // Pre-2520 there was no way to push a plan below the unstamped bulk — a `low` stamp used to
  // read identically to no stamp at all. Now it sorts dead last regardless of the 🟩/🟥 chain.
  assert.deepEqual(
    r.eligible.map((e) => e.slug),
    ['200-X-test', '100-X-test'],
  );
});

test('selectEligible (plan 2520): an unrecognized/escaped priorityTier value falls back to the medium weight, not a crash', () => {
  const r = selectEligible([
    { ...meta({ id: 100, seedWrite: 'no', cost: '$0' }), priorityTier: 'normal' }, // escaped bad value
    { ...meta({ id: 200, seedWrite: 'no', cost: '$0' }), priorityTier: 'high' },
  ]);
  assert.deepEqual(
    r.eligible.map((e) => e.slug),
    ['200-X-test', '100-X-test'],
  );
});

test('selectEligible: null banner treated as 🟥 for sort/mutex', () => {
  const m = {
    id: 50,
    slug: '50-X-test',
    seedWrite: null,
    blockedBy: null,
    cost: parseCost(null),
    exclude: null,
    // plan 3461 round 3: toItem() no longer defaults a missing lane — this hand-built meta
    // (bypassing the meta() helper) must supply it explicitly, same as any real parseDrainMeta
    // output does, and (plan 4551) the claude lane's dispatch verdict with it.
    lane: 'claude',
    dispatch: claudeLaneDispatch({ body: '' }),
  };
  const r = selectEligible([m, meta({ id: 51, seedWrite: 'no' })]);
  assert.equal(r.next.slug, '51-X-test'); // 🟩 sorts ahead of unknown-banner plan
});

test('selectEligible: emits path + seedWrite + cost on next', () => {
  const r = selectEligible([meta({ id: 203, seedWrite: 'no' })]);
  assert.equal(r.next.path, 'docs/superpowers/plans/ready/203-X-test.md');
  assert.equal(r.next.seedWrite, 'no');
  assert.ok('usd' in r.next.cost);
});

test('selectEligible: a stale-Blocked-by plan surfaces staleBlockedBy on both next and eligible (plan 1819)', () => {
  const warning =
    'blocked-by plan 1760 is archived (landed) — stale Blocked-by line: "plan 1760 (in flight)"';
  const r = selectEligible([meta({ id: 1790, staleBlockedBy: warning })]);
  assert.equal(r.next.staleBlockedBy, warning);
  assert.equal(r.eligible[0].staleBlockedBy, warning);
});

test('selectEligible: a plan with no staleBlockedBy omits the field entirely (JSON shape unchanged — plan 1819)', () => {
  const r = selectEligible([meta({ id: 1791 })]);
  assert.equal('staleBlockedBy' in r.next, false);
});

test('selectEligible: returns excluded (slug+exclude+reason) on the success path (plan 443)', () => {
  const interactive = {
    id: 437,
    slug: '437-UI-test',
    seedWrite: 'no',
    blockedBy: null,
    cost: parseCost('$0'),
    exclude: 'operator',
    excludeReason:
      'operator-interactive: needs the operator\'s live browser/session (matched "google flow")',
  };
  const r = selectEligible([meta({ id: 435, seedWrite: 'yes' }), interactive], {});
  assert.equal(r.next.slug, '435-X-test'); // the eligible one runs
  assert.equal(r.excluded.length, 1); // ...and the skipped one is reported
  assert.equal(r.excluded[0].slug, '437-UI-test');
  assert.equal(r.excluded[0].exclude, 'operator');
  assert.match(r.excluded[0].reason, /operator-interactive/);
});

test('selectEligible: an excluded item carries cost too (plan 3955 — mirrors toItem())', () => {
  const interactive = {
    id: 437,
    slug: '437-UI-test',
    seedWrite: 'no',
    blockedBy: null,
    cost: parseCost('$0'),
    exclude: 'operator',
    excludeReason:
      'operator-interactive: needs the operator\'s live browser/session (matched "google flow")',
  };
  const r = selectEligible([meta({ id: 435, seedWrite: 'yes' }), interactive], {});
  assert.equal(r.excluded.length, 1);
  assert.ok(
    'usd' in r.excluded[0].cost,
    'the excluded item carries the same cost shape as eligible',
  );
});

test('selectEligible: seedLane off ⇒ no 🟩/🟥 sort bias', () => {
  const metas = [meta({ id: 231, seedWrite: 'no' }), meta({ id: 100, seedWrite: 'yes' })];
  const r = selectEligible(metas, { seedLane: false });
  assert.equal(r.next.slug, '100-X-test'); // lowest id first (no seed sort bias when seedLane off)
  assert.equal(r.eligible.length, 2);
});

// --- stage/execModel frontmatter gates (plan 1292) ---------------------------

// Full plan body with a leading YAML frontmatter block, so readFrontmatterKey
// actually has a `---`…`---` block to parse (the `plan()` helper above has none).
function planFm(frontmatterLines, extra = '') {
  const fm = ['---', ...frontmatterLines, '---'].join('\n');
  return `${fm}\n\n> 🟩 **${MUTATION_BANNER_LABEL}: NO** — test.\n\n# Test plan\n\n${extra}\n`;
}

test('parseDrainMeta: execModel: claude is eligible', () => {
  const m = parseDrainMeta(
    '1301-Other-sonnet-shape.md',
    planFm(['execModel: claude', 'stage: specced']),
  );
  assert.equal(m.execModel, 'claude');
  assert.equal(m.exclude, null);
});

test('parseDrainMeta: legacy plan with NO stage/execModel frontmatter fields is eligible (grandfather)', () => {
  const m = parseDrainMeta(
    '900-Other-legacy-plan.md',
    plan({ extra: '**Cost forecast:** $0 — no LLM spend.' }), // no frontmatter block at all
  );
  assert.equal(m.execModel, null);
  assert.equal(m.stage, null);
  assert.equal(m.specReview, null);
  assert.equal(m.exclude, null); // absent execModel ⇒ sonnet; absent stage ⇒ specced
});

test('parseDrainMeta: frontmatter present but WITHOUT execModel/stage keys is also eligible (grandfather)', () => {
  const m = parseDrainMeta('901-Other-partial-fm.md', planFm(['seedWrite: false']));
  assert.equal(m.execModel, null);
  assert.equal(m.stage, null);
  assert.equal(m.exclude, null);
});

test('parseDrainMeta (plan 2328): priority: high is read from frontmatter; other/absent values are normal', () => {
  const hi = parseDrainMeta('2340-DQ-urgent.md', planFm(['priority: high']));
  assert.equal(hi.priority, true);
  assert.equal(hi.priorityTier, 'high');
  assert.equal(hi.exclude, null); // the stamp never gates
  // The boolean flag (`priority`) stays `high`-only, byte-identical to pre-2520 — a `low` stamp,
  // a garbage value, and no frontmatter at all all read `priority: false` here.
  assert.equal(parseDrainMeta('a.md', planFm(['priority: low'])).priority, false);
  assert.equal(parseDrainMeta('b.md', planFm(['priority: true'])).priority, false);
  assert.equal(parseDrainMeta('c.md', plan({ seed: 'NO' })).priority, false);
});

test('parseDrainMeta (plan 2520): priorityTier carries the three-tier vocabulary — medium is the default for absent AND for an escaped bad value', () => {
  assert.equal(parseDrainMeta('a.md', planFm(['priority: low'])).priorityTier, 'low');
  assert.equal(parseDrainMeta('b.md', planFm(['priority: medium'])).priorityTier, 'medium');
  assert.equal(parseDrainMeta('c.md', plan({ seed: 'NO' })).priorityTier, 'medium'); // unstamped
  assert.equal(parseDrainMeta('d.md', planFm(['priority: normal'])).priorityTier, 'medium'); // illegal, warns
  assert.equal(parseDrainMeta('e.md', planFm(['priority: HIGH'])).priorityTier, 'high'); // case-insensitive
});

test('parseDrainMeta: stage: stub with no specReview is excluded with reason "stub"', () => {
  const m = parseDrainMeta('1304-Other-stub-plan.md', planFm(['stage: stub', 'execModel: claude']));
  assert.equal(m.stage, 'stub');
  assert.equal(m.specReview, null);
  assert.equal(m.exclude, 'stub');
  assert.match(m.excludeReason, /spec-pass/);
  assert.match(m.excludeReason, /exempt-mechanical/);
});

// ── plan 4202: specReviewBy: undeclared → exclude code 'provenance', never 'stub' ──────

test('parseDrainMeta: a real specReview stamped with specReviewBy: undeclared is excluded with reason "provenance" (plan 4202)', () => {
  const m = parseDrainMeta(
    '1320-Other-undeclared.md',
    planFm([
      'stage: specced',
      'specReview: 9f8e7d6',
      'specReviewBy: undeclared',
      'execModel: claude',
    ]),
  );
  assert.equal(m.exclude, 'provenance');
  assert.match(m.excludeReason, /specReviewBy: undeclared/);
});

test('parseDrainMeta: undeclared provenance excludes on stage: stub too — never the bare-stub "stub" code', () => {
  const m = parseDrainMeta(
    '1321-Other-undeclared-stub.md',
    planFm(['stage: stub', 'specReview: 9f8e7d6', 'specReviewBy: undeclared', 'execModel: claude']),
  );
  assert.equal(m.exclude, 'provenance');
  assert.doesNotMatch(m.excludeReason, /without a specReview stamp/);
});

test('parseDrainMeta: specReviewBy is case-insensitive; an absent specReviewBy (legacy) is never "provenance"', () => {
  const upper = parseDrainMeta(
    '1322-Other-undeclared-upper.md',
    planFm(['stage: specced', 'specReview: 9f8e7d6', 'specReviewBy: UNDECLARED']),
  );
  assert.equal(upper.exclude, 'provenance');

  const legacy = parseDrainMeta(
    '1323-Other-legacy.md',
    planFm(['stage: specced', 'specReview: 9f8e7d6']),
  );
  assert.equal(legacy.exclude, null);

  const declared = parseDrainMeta(
    '1324-Other-declared.md',
    planFm(['stage: specced', 'specReview: 9f8e7d6', 'specReviewBy: fable-5.1/xhigh']),
  );
  assert.equal(declared.exclude, null);
});

test('parseDrainMeta: exempt-mechanical is never excluded as "provenance", even with a garbage specReviewBy', () => {
  const m = parseDrainMeta(
    '1325-Other-exempt.md',
    planFm(['stage: stub', 'specReview: exempt-mechanical', 'specReviewBy: undeclared']),
  );
  assert.equal(m.exclude, null);
});

test('parseDrainMeta: stage: stub + specReview: exempt-mechanical is eligible', () => {
  const m = parseDrainMeta(
    '1305-Other-stub-exempt.md',
    planFm(['stage: stub', 'specReview: exempt-mechanical', 'execModel: claude']),
  );
  assert.equal(m.specReview, 'exempt-mechanical');
  assert.equal(m.exclude, null);
});

// plan 8296: a stub owes a review whatever sha it carries (only exempt-mechanical passes), because
// turning a plan back into a stub is the request for a new review of its text.
test('parseDrainMeta: stage: stub + specReview: <sha> is excluded as a stub', () => {
  const m = parseDrainMeta(
    '1306-Other-stub-sha.md',
    planFm(['stage: stub', 'specReview: a1b2c3d', 'execModel: claude']),
  );
  assert.equal(m.specReview, 'a1b2c3d');
  assert.equal(m.exclude, 'stub');
});

test('parseDrainMeta: a FABLE- filename segment with NO execModel frontmatter is still eligible — proves the filter reads frontmatter, never the filename', () => {
  const m = parseDrainMeta(
    '1307-FABLE-Category-heavy-model-looking-name.md',
    planFm(['stage: specced']), // deliberately no execModel key
  );
  assert.equal(m.execModel, null); // filename says FABLE, frontmatter says nothing
  assert.equal(m.exclude, null); // grandfathered to sonnet-eligible — filename is NOT read
});

// plan 1292 bugfix (plan 1015 shape): a comment-suffixed execModel value used to
// survive the raw readFrontmatterKey compare intact ("fable # umbrella tracker…"
// never equals the bare string 'fable'), so the plan silently escaped the fable
// exclusion. readFrontmatterScalar strips the comment before the compare.
test('parseDrainMeta: execModel with a trailing YAML comment (plan 1015 shape) still reads as the bare value', () => {
  const m = parseDrainMeta(
    '1015-Other-umbrella-tracker.md',
    planFm(['execModel: claude # umbrella tracker — NOT drain-eligible', 'stage: specced']),
  );
  assert.equal(m.execModel, 'claude');
  // plan 4551: the legacy fable stamp resolves to the claude lane (an unstripped comment would
  // have made it an unrecognized value, excluded as exec-lane-malformed).
  assert.equal(m.lane, 'claude');
  assert.equal(m.exclude, null);
});

// plan 1292 round-2 bugfix repro: a QUOTED-AND-commented value ("fable" # note) used to
// survive with its quotes intact — readFrontmatterKey's own unquote pass sees the raw
// `"fable" # note` (last char is comment text, not a closing quote, so it never fires),
// and the old readFrontmatterScalar only stripped the comment, leaving `"fable"` (with
// quotes) to fail the bare-string compare and silently escape the fable exclusion.
test('parseDrainMeta: execModel with a QUOTED value and a trailing YAML comment still reads as the bare value', () => {
  const m = parseDrainMeta(
    '1310-Other-quoted-fable.md',
    planFm(['execModel: "claude" # note', 'stage: specced']),
  );
  assert.equal(m.execModel, 'claude');
  assert.equal(m.lane, 'claude');
  assert.equal(m.exclude, null);
});

test('parseDrainMeta: stub exclusion is case-insensitive on stage and survives a comment on specReview', () => {
  const stubUpper = parseDrainMeta(
    '1308-Other-stub-upper.md',
    planFm(['stage: STUB', 'execModel: claude']),
  );
  assert.equal(stubUpper.exclude, 'stub');

  const stubWithComment = parseDrainMeta(
    '1309-Other-stub-comment.md',
    planFm([
      'stage: stub',
      'specReview: exempt-mechanical # no judgment call here',
      'execModel: claude',
    ]),
  );
  assert.equal(stubWithComment.specReview, 'exempt-mechanical');
  assert.equal(stubWithComment.exclude, null);
});

// --- selectEligible: all_fable_or_stub aggregate reason (plan 1292 bugfix) ---

test('selectEligible: all excluded by fable/stub only → all_fable_or_stub, not all_blocked', () => {
  const r = selectEligible([
    meta({ id: 10, exclude: 'other-lane' }),
    meta({ id: 11, exclude: 'stub' }),
  ]);
  assert.equal(r.reason, 'all_fable_or_stub');
});

test('selectEligible: a fable/stub mix WITH a genuine blocked plan still reports all_blocked', () => {
  const r = selectEligible([
    meta({ id: 10, exclude: 'other-lane' }),
    meta({ id: 11, exclude: 'blocked' }),
  ]);
  assert.equal(r.reason, 'all_blocked');
});

// plan 4202: an undeclared-provenance exclude ('provenance') joins the same "lifecycle,
// not blocked" mixed-pool set 'stub' already joined — see the mixed-pool `.every()` list's
// own comment in queue-drain.mjs for why.
test('selectEligible: an all-provenance pool (specReviewBy: undeclared) reports all_fable_or_stub, never all_blocked (plan 4202)', () => {
  const r = selectEligible([meta({ id: 10, exclude: 'provenance' })]);
  assert.equal(r.reason, 'all_fable_or_stub');
});

test('selectEligible: provenance MIXED with stub/fable still reports all_fable_or_stub', () => {
  const r = selectEligible([
    meta({ id: 10, exclude: 'provenance' }),
    meta({ id: 11, exclude: 'stub' }),
    meta({ id: 12, exclude: 'other-lane' }),
  ]);
  assert.equal(r.reason, 'all_fable_or_stub');
});

test('selectEligible: provenance MIXED with a genuine blocked plan still reports all_blocked', () => {
  const r = selectEligible([
    meta({ id: 10, exclude: 'provenance' }),
    meta({ id: 11, exclude: 'blocked' }),
  ]);
  assert.equal(r.reason, 'all_blocked');
});

// plan 2541: the operator bucket used to check .some() while every sibling bucket
// checked .every() — a fable+operator mix wrongly reported 'all_need_operator' even
// though the fable member isn't operator-gated at all. Now every bucket (including
// this one) requires the WHOLE excluded set to match before claiming its reason, so
// a mix that satisfies no single-cause bucket falls through to 'all_blocked'.
test('selectEligible: an operator/fable mix satisfies no single-cause bucket → all_blocked', () => {
  const r = selectEligible([
    meta({ id: 10, exclude: 'other-lane' }),
    meta({ id: 11, exclude: 'operator' }),
  ]);
  assert.equal(r.reason, 'all_blocked');
});

// plan 2541 regression: the original bug report's exact shape — one plan excluded
// 'operator', another excluded 'blocked' (or 'blocker_archived_unshipped') — must
// NOT report 'all_need_operator' since not every excluded plan is operator-gated.
test('selectEligible: operator mixed with a genuine blocked plan is NOT all_need_operator (plan 2541)', () => {
  const r = selectEligible([
    meta({ id: 10, exclude: 'operator' }),
    meta({ id: 11, exclude: 'blocked' }),
  ]);
  assert.equal(r.reason, 'all_blocked');
});

test('selectEligible: operator mixed with blocker_archived_unshipped is NOT all_need_operator (plan 2541)', () => {
  const r = selectEligible([
    meta({ id: 10, exclude: 'operator' }),
    meta({ id: 11, exclude: 'blocker_archived_unshipped' }),
  ]);
  assert.equal(r.reason, 'all_blocked');
});

// plan 2541 no-regression: a PURE all-operator pool must still report all_need_operator.
test('selectEligible: a pure all-operator pool still reports all_need_operator (plan 2541)', () => {
  const r = selectEligible([
    meta({ id: 10, exclude: 'operator' }),
    meta({ id: 11, exclude: 'operator' }),
  ]);
  assert.equal(r.reason, 'all_need_operator');
});

// --- plan 2459 Task 2: runnable-batch hold gate (leak B) ---------------------

test('parseDrainMeta: a member of a runnable batch (batchHeldBy has it) is excluded as batch, naming the slug + both legal moves', () => {
  const m = parseDrainMeta('2460-FABLE-x.md', plan({ extra: '> 💰 **Cost forecast:** $0' }), {
    batchHeldBy: new Map([['2460', 'batch-claim-projection']]),
  });
  assert.equal(m.exclude, 'batch');
  assert.match(m.excludeReason, /batch-claim-projection/);
  assert.match(m.excludeReason, /claim-plan\.mjs batch/);
  assert.match(m.excludeReason, /--override-batch-solo/);
});

test('parseDrainMeta: a ZERO-PADDED legacy plan id still matches its batch hold (plan 2459 review regression)', () => {
  // parseDrainMeta derives `id` as Number(...), so `007-…md` becomes 7. Before the fix the
  // lookup used String(id) === '7' against a map keyed on the roster's raw '007', missed, and
  // left exclude null — the guard failing OPEN for every legacy sub-100 id, which is precisely
  // the solo-claim dissolution it was built to stop. readRunnableBatchMembers now canonicalizes
  // its keys, so the map a real caller passes is keyed '7'.
  const m = parseDrainMeta(
    '007-P07-scrape-concurrency-sweep.md',
    plan({ extra: '> 💰 **Cost forecast:** $0' }),
    {
      batchHeldBy: new Map([['7', 'batch-legacy']]),
    },
  );
  assert.equal(m.exclude, 'batch');
  assert.match(m.excludeReason, /batch-legacy/);
});

test('parseDrainMeta: a plan NOT in batchHeldBy is unaffected — default empty Map is byte-identical to pre-2459', () => {
  const m = parseDrainMeta('2460-FABLE-x.md', plan({ extra: '> 💰 **Cost forecast:** $0' }));
  assert.equal(m.exclude, null);
});

test('parseDrainMeta: the stub/specReview gate wins over a batch hold — a stub still needs a spec-pass regardless of batch membership', () => {
  const m = parseDrainMeta('2460-FABLE-x.md', planFm(['stage: stub']), {
    batchHeldBy: new Map([['2460', 'batch-x']]),
  });
  assert.equal(m.exclude, 'stub');
});

test('parseDrainMeta: a batch hold wins over Blocked-by — it names an alternative claim path, not an upstream dependency', () => {
  const m = parseDrainMeta(
    '2460-FABLE-x.md',
    plan({ extra: '**Blocked-by:** plan 900 (still in flight)\n\n> 💰 **Cost forecast:** $0' }),
    { batchHeldBy: new Map([['2460', 'batch-x']]) },
  );
  assert.equal(m.exclude, 'batch');
});

test('parseDrainMeta: operator-gating still takes precedence over a batch hold (checked earlier in the chain)', () => {
  const m = parseDrainMeta(
    '2460-FABLE-x.md',
    plan({ extra: 'Operator supplies the export first.\n\n> 💰 **Cost forecast:** $0' }),
    { batchHeldBy: new Map([['2460', 'batch-x']]) },
  );
  assert.equal(m.exclude, 'operator');
});

// plan 2459's guarantee — a batch-held pool gets its OWN reason, never all_fable_or_stub or
// all_blocked — is preserved, but plan 2556's review SPLIT that reason in two: `all_batch_held`
// now PROMISES a takeable train, while `all_batch_held_none_runnable` says the members are held
// with nothing to take (e.g. one is blocked underneath the hold). Both halves are asserted here
// so 2459's intent stays visible and neither value can quietly become the other.
test('selectEligible: all excluded by batch hold, NO takeable train → all_batch_held_none_runnable (never all_fable_or_stub)', () => {
  const r = selectEligible([
    meta({ id: 10, exclude: 'batch' }),
    meta({ id: 11, exclude: 'batch' }),
  ]);
  assert.equal(r.reason, 'all_batch_held_none_runnable');
  assert.notEqual(r.reason, 'all_fable_or_stub');
  assert.deepEqual(r.runnableBatches, []);
});

test('selectEligible: all excluded by batch hold WITH a takeable train → all_batch_held', () => {
  const r = selectEligible(
    [heldMeta({ id: 10, slug: 'batch-a' }), heldMeta({ id: 11, slug: 'batch-a' })],
    { batchRoster: [rosterEntry('batch-a', [10, 11])] },
  );
  assert.equal(r.reason, 'all_batch_held');
  assert.equal(r.runnableBatches.length, 1, 'the reason promises a train — it must be there');
});

test('selectEligible: a batch-hold + fable/stub mix reports all_blocked — the two buckets never merge', () => {
  const r = selectEligible([
    meta({ id: 10, exclude: 'batch' }),
    meta({ id: 11, exclude: 'other-lane' }),
  ]);
  assert.equal(r.reason, 'all_blocked');
});

test('selectEligible: a batch-hold mix WITH a genuine blocked plan still reports all_blocked', () => {
  const r = selectEligible([
    meta({ id: 10, exclude: 'batch' }),
    meta({ id: 11, exclude: 'blocked' }),
  ]);
  assert.equal(r.reason, 'all_blocked');
});

// This test asserted `all_need_operator` while the operator bucket used `.some()`. Plan 2541
// changed that bucket to `.every()` (matching every sibling bucket) precisely so a MIXED pool
// stops claiming a reason that only one of its plans actually has — an operator reading
// `all_need_operator` for a pool that is half batch-held performs an operator action that
// unblocks nothing. Rewritten to the post-2541 truth, and kept rather than deleted because it
// is the one place BOTH invariants meet: a mixed operator+batch pool may claim NEITHER reason.
test('selectEligible: an operator + batch-hold mix claims neither reason — it falls through to all_blocked (plan 2541 .every())', () => {
  const r = selectEligible([
    meta({ id: 10, exclude: 'batch' }),
    meta({ id: 11, exclude: 'operator' }),
  ]);
  assert.equal(r.reason, 'all_blocked');
  assert.notEqual(r.reason, 'all_need_operator');
  assert.notEqual(r.reason, 'all_batch_held');
});

// The no-regression twin 2541 asks for, on THIS plan's axis: a PURE operator pool must still
// report all_need_operator even with the batch gate wired in (the batch map is consulted, but
// an operator-gated plan is excluded before it and the reason must not drift).
test('selectEligible: a pure operator pool still reports all_need_operator with the batch gate live', () => {
  const r = selectEligible([
    meta({ id: 10, exclude: 'operator' }),
    meta({ id: 11, exclude: 'operator' }),
  ]);
  assert.equal(r.reason, 'all_need_operator');
});

// --- plan 2556: batchHold + the runnableBatches surfacing --------------------
//
// THE GAP THIS CLOSES: the routine prompts' batch check asked whether "every id in the
// batch's `members` array appears in the oracle's `eligible` list" — which the plan-2459
// hold makes impossible by construction, since a batch-held member is EXCLUDED from
// `eligible`. The check was structurally dead in BOTH lanes. `runnableBatches` answers
// the question the prompt actually needed, without ever relaxing the hold.

test('parseDrainMeta: a batch-held plan with no Blocked-by carries batchHold {slug, otherwise:null} — otherwise-eligible', () => {
  const m = parseDrainMeta('2460-FABLE-x.md', plan({ extra: '> 💰 **Cost forecast:** $0' }), {
    batchHeldBy: new Map([['2460', 'batch-x']]),
  });
  assert.equal(m.exclude, 'batch');
  assert.deepEqual(m.batchHold, { slug: 'batch-x', otherwise: null });
});

// THE BUG THIS PINS: the batch gate is checked BEFORE Blocked-by, so a member that is
// BOTH batch-held and blocked-by an open upstream reports `exclude: 'batch'` — visually
// indistinguishable from a member that is merely waiting for its train. Reporting that
// batch as runnable would send a drain to claim a train one of whose cars cannot move.
test('parseDrainMeta: a batch-held plan that is ALSO blocked-by an open upstream records otherwise:blocked', () => {
  const m = parseDrainMeta(
    '2460-FABLE-x.md',
    plan({ extra: '**Blocked-by:** plan 900 (still in flight)\n\n> 💰 **Cost forecast:** $0' }),
    { batchHeldBy: new Map([['2460', 'batch-x']]) },
  );
  assert.equal(m.exclude, 'batch'); // the hold still WINS — unchanged from 2459
  assert.equal(m.batchHold.otherwise, 'blocked');
});

test('parseDrainMeta: a batch-held plan whose Blocked-by line is STALE is otherwise-eligible, and staleBlockedBy stays null (pre-2556 output preserved)', () => {
  const m = parseDrainMeta(
    '2460-FABLE-x.md',
    plan({ extra: '**Blocked-by:** plan 900\n\n> 💰 **Cost forecast:** $0' }),
    { batchHeldBy: new Map([['2460', 'batch-x']]), archivedIds: new Set(['900']) },
  );
  assert.equal(m.exclude, 'batch');
  assert.equal(m.batchHold.otherwise, null);
  // Deliberate: the classifier's staleBlockedBy is NOT adopted on the batch branch, so
  // every field that existed before plan 2556 is byte-identical to what 2459 emitted.
  assert.equal(m.staleBlockedBy, null);
});

test('parseDrainMeta: a plan no batch holds has batchHold null', () => {
  const m = parseDrainMeta('2460-FABLE-x.md', plan({ extra: '> 💰 **Cost forecast:** $0' }));
  assert.equal(m.batchHold, null);
});

test('selectEligible: a batch whose every member is held by IT and otherwise-eligible is reported runnable', () => {
  const r = selectEligible(
    [heldMeta({ id: 10, slug: 'batch-a' }), heldMeta({ id: 11, slug: 'batch-a' })],
    { batchRoster: [rosterEntry('batch-a', [10, 11])] },
  );
  assert.equal(r.reason, 'all_batch_held'); // exit code contract unchanged (decision D2)
  assert.equal(r.runnableBatches.length, 1);
  assert.equal(r.runnableBatches[0].slug, 'batch-a');
  assert.deepEqual(r.runnableBatches[0].members, ['10', '11']);
  assert.deepEqual(r.runnableBatches[0].memberSlugs, ['10-X-test', '11-X-test']);
  assert.equal(r.runnableBatches[0].seedWrite, 'no');
});

test('selectEligible: ONE member blocked underneath the hold withholds the whole batch', () => {
  const r = selectEligible(
    [
      heldMeta({ id: 10, slug: 'batch-a' }),
      heldMeta({ id: 11, slug: 'batch-a', otherwise: 'blocked' }),
    ],
    { batchRoster: [rosterEntry('batch-a', [10, 11])] },
  );
  assert.deepEqual(r.runnableBatches, []);
});

// A roster naming a member that has since archived/moved is stale — never a runnable
// train, and specifically never a train reported runnable off only the members that
// happen to still be in ready/.
test('selectEligible: a roster member absent from the ready/ pool withholds the batch', () => {
  const r = selectEligible([heldMeta({ id: 10, slug: 'batch-a' })], {
    batchRoster: [rosterEntry('batch-a', [10, 11])],
  });
  assert.deepEqual(r.runnableBatches, []);
});

// THE BUG THIS PINS: batch-paths.mjs resolves a double-listed id first-match-wins, so on
// a malformed roster only ONE batch actually holds the member. A bare `exclude === 'batch'`
// test would report BOTH batches runnable and let the loser's claim dissolve the winner.
test('selectEligible: a member held by a DIFFERENT batch does not make this batch runnable (double-listing tiebreak)', () => {
  const r = selectEligible(
    [heldMeta({ id: 10, slug: 'batch-a' }), heldMeta({ id: 11, slug: 'batch-a' })],
    {
      batchRoster: [rosterEntry('batch-a', [10, 11]), rosterEntry('batch-b', [11])],
    },
  );
  assert.deepEqual(
    r.runnableBatches.map((b) => b.slug),
    ['batch-a'],
  );
});

// seedLane off (a config-less / non-vetapp sibling): a 🟥-bannered member must not stamp the
// train seedWrite yes — mirrors the candidate sort, where nothing is seedy either.
test('selectEligible: seedLane off — a 🟥 member does not stamp the train seedWrite yes', () => {
  const r = selectEligible(
    [
      heldMeta({ id: 10, slug: 'batch-a', seedWrite: 'yes' }),
      heldMeta({ id: 11, slug: 'batch-a' }),
    ],
    { seedLane: false, batchRoster: [rosterEntry('batch-a', [10, 11])] },
  );
  assert.equal(r.runnableBatches.length, 1);
  assert.equal(r.runnableBatches[0].seedWrite, 'no');
});

test('selectEligible: runnableBatches sort by smallest member id — the tiebreak the routine prompts specify', () => {
  const r = selectEligible(
    [
      heldMeta({ id: 30, slug: 'batch-late' }),
      heldMeta({ id: 31, slug: 'batch-late' }),
      heldMeta({ id: 12, slug: 'batch-early' }),
      heldMeta({ id: 40, slug: 'batch-early' }),
    ],
    {
      batchRoster: [rosterEntry('batch-late', [30, 31]), rosterEntry('batch-early', [12, 40])],
    },
  );
  assert.deepEqual(
    r.runnableBatches.map((b) => b.slug),
    ['batch-early', 'batch-late'],
  );
});

// The shape must be stable across BOTH return branches (same contract `excluded` follows),
// so a consumer can read `.runnableBatches` without first branching on the exit code.
test('selectEligible: runnableBatches rides the SUCCESS shape too, and defaults to [] on every shape', () => {
  const withNext = selectEligible(
    [meta({ id: 9 }), heldMeta({ id: 10, slug: 'batch-a' }), heldMeta({ id: 11, slug: 'batch-a' })],
    { batchRoster: [rosterEntry('batch-a', [10, 11])] },
  );
  assert.equal(withNext.next.slug, '9-X-test');
  assert.equal(withNext.runnableBatches.length, 1);
  assert.deepEqual(selectEligible([meta({ id: 9 })]).runnableBatches, []);
  assert.deepEqual(selectEligible([]).runnableBatches, []);
  assert.deepEqual(selectEligible([meta({ id: 9, exclude: 'blocked' })]).runnableBatches, []);
});

// --- plan 1781: cloudExec axis + --cloud gating -------------------------------

// A plan body WITH a frontmatter block carrying an explicit cloudExec value
// (parseDrainMeta reads it from frontmatter only). `cloud` = 'true'|'false'|null.
function fmPlan({ cloud = null, extra = '' } = {}) {
  const fm = ['---', 'summary: test', ...(cloud === null ? [] : [`cloudExec: ${cloud}`]), '---'];
  return `${fm.join('\n')}\n\n> 🟩 **${MUTATION_BANNER_LABEL}: no** — test.\n\n# Test plan\n\n${extra}\n`;
}

test('parseDrainMeta: cloudExec is read from frontmatter (true/false/absent → normalized)', () => {
  assert.equal(parseDrainMeta('1000-X-t.md', fmPlan({ cloud: 'true' })).cloudExec, 'true');
  assert.equal(parseDrainMeta('1000-X-t.md', fmPlan({ cloud: 'false' })).cloudExec, 'false');
  assert.equal(parseDrainMeta('1000-X-t.md', fmPlan({ cloud: null })).cloudExec, null);
});

test('parseDrainMeta: off-cloud (default) NEVER cloud-excludes, whatever cloudExec says', () => {
  for (const c of ['true', 'false', null]) {
    const m = parseDrainMeta('1000-X-t.md', fmPlan({ cloud: c }));
    assert.notEqual(m.exclude, 'cloud');
  }
});

test('parseDrainMeta --cloud: only cloudExec:true is admitted; false and absent are excluded', () => {
  const yes = parseDrainMeta('1000-X-t.md', fmPlan({ cloud: 'true' }), { cloudOnly: true });
  assert.equal(yes.exclude, null);

  const no = parseDrainMeta('1000-X-t.md', fmPlan({ cloud: 'false' }), { cloudOnly: true });
  assert.equal(no.exclude, 'cloud');
  assert.match(no.excludeReason, /cloudExec: false/);

  const absent = parseDrainMeta('1000-X-t.md', fmPlan({ cloud: null }), { cloudOnly: true });
  assert.equal(absent.exclude, 'cloud');
  assert.match(absent.excludeReason, /unset/);
});

test('parseDrainMeta --cloud: the cloud gate fires FIRST, ahead of operator/blocked gates', () => {
  // A plan that is BOTH operator-gated AND not cloud-stamped reports the cloud reason.
  const body = fmPlan({ cloud: null, extra: 'Operator supplies the export first.' });
  const m = parseDrainMeta('1000-X-t.md', body, { cloudOnly: true });
  assert.equal(m.exclude, 'cloud');
});

test('selectEligible: all excluded by cloud only → all_not_cloud_eligible', () => {
  const r = selectEligible([
    meta({ id: 10, exclude: 'cloud' }),
    meta({ id: 11, exclude: 'cloud' }),
  ]);
  assert.equal(r.reason, 'all_not_cloud_eligible');
});

test('selectEligible: a cloud+fable/stub mix reports all_fable_or_stub (all lifecycle gates)', () => {
  const r = selectEligible([
    meta({ id: 10, exclude: 'cloud' }),
    meta({ id: 11, exclude: 'other-lane' }),
  ]);
  assert.equal(r.reason, 'all_fable_or_stub');
});

test('selectEligible: cloud mixed with a genuine blocked plan still reports all_blocked', () => {
  const r = selectEligible([
    meta({ id: 10, exclude: 'cloud' }),
    meta({ id: 11, exclude: 'blocked' }),
  ]);
  assert.equal(r.reason, 'all_blocked');
});

// --- plan 1781: CLI-level --cloud end-to-end (main() + parseFlags + readReadyMetas) ---

// A minimal eligible ready/ plan body; cloud = 'true'|'false'|null controls the axis.
function cliPlanBody({ cloud = null } = {}) {
  const fm = [
    '---',
    'summary: cli test',
    ...(cloud === null ? [] : [`cloudExec: ${cloud}`]),
    '---',
  ];
  return `${fm.join('\n')}\n\n> 🟩 **${MUTATION_BANNER_LABEL}: no** — test.\n> 💰 **Cost forecast:** $0 — no LLM.\n\n# CLI test plan\n\nBody.\n`;
}

// Invoke the real CLI against a throwaway ready/ dir. --no-heal keeps the reaper's board
// probe off (it needs a repo); --ready puts main() in repo-less mode.
function runQueueDrain(readyDir, extraArgs = []) {
  try {
    const stdout = execFileSync(
      'node',
      [join(SCRIPTS_DIR, 'queue-drain.mjs'), '--ready', readyDir, '--no-heal', ...extraArgs],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    );
    return { code: 0, json: JSON.parse(stdout) };
  } catch (e) {
    const stdout = e.stdout?.toString() ?? '';
    let json = null;
    try {
      json = JSON.parse(stdout);
    } catch {
      /* non-JSON error */
    }
    return { code: e.status ?? 1, json, stderr: e.stderr?.toString() ?? '' };
  }
}

function withReadyDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'qdrain-ready-'));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// plan 1819: readReadyMetas resolves the archive dir as the SIBLING of readyDir
// (`dirname(readyDir)/archive`) — mirror that layout with a throwaway `<root>/
// ready` + `<root>/archive` pair so the CLI end-to-end wiring (not just the pure
// parseDrainMeta call) is exercised.
function withPlansDirs(fn) {
  const root = mkdtempSync(join(tmpdir(), 'qdrain-plans-'));
  const readyDir = join(root, 'ready');
  const archiveDir = join(root, 'archive');
  mkdirSync(readyDir);
  mkdirSync(archiveDir);
  try {
    return fn({ readyDir, archiveDir });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// A ready/ plan body carrying an explicit Blocked-by line (cliPlanBody has no
// Blocked-by hook — this is the archive-check-specific twin).
function blockedPlanBody(blockedBy) {
  return `> 🟩 **${MUTATION_BANNER_LABEL}: no** — test.\n> 💰 **Cost forecast:** $0 — no LLM.\n\n**Blocked-by:** ${blockedBy}\n\n# CLI test plan\n\nBody.\n`;
}

test('CLI: a ready/ plan Blocked-by naming an ARCHIVED-AND-SHIPPED plan is ELIGIBLE with staleBlockedBy in the JSON (plan 1819)', () => {
  withPlansDirs(({ readyDir, archiveDir }) => {
    writeFileSync(
      join(archiveDir, '1760-Other-upstream-thing.md'),
      '# archived upstream\n\n**Status:** ✅ COMPLETED — archived 2026-07-01 (done-worktree).\n',
    );
    writeFileSync(
      join(readyDir, '1790-Other-downstream.md'),
      blockedPlanBody('plan 1760 (in flight)'),
    );
    const res = runQueueDrain(readyDir, []);
    assert.equal(res.code, 0, `expected exit 0; stderr=${res.stderr ?? ''}`);
    assert.equal(res.json.next.slug, '1790-Other-downstream');
    assert.match(res.json.next.staleBlockedBy, /1760/);
    assert.match(res.json.next.staleBlockedBy, /archived/);
  });
});

// Review fix (plan 1819): archive/ holds plans that are "shipped OR closed" — a
// blocker archived WITHOUT shipping (superseded/abandoned, no ✅ COMPLETED stamp)
// must NOT be treated as a satisfied blocker.
//
// plan 2496: this stays excluded (unchanged from 1819), but now gets its OWN named
// reason (`blocker_archived_unshipped`) instead of the generic 'blocked' bucket a
// still-in-flight or nonexistent blocker also uses — the whole point of 2496 is that
// this class is distinguishable from those at selection time, not just excluded.
test('CLI: a ready/ plan Blocked-by naming an ARCHIVED-BUT-NOT-SHIPPED plan stays excluded, with its own named reason (plan 1819 review fix; reason named by plan 2496)', () => {
  withPlansDirs(({ readyDir, archiveDir }) => {
    writeFileSync(
      join(archiveDir, '1760-Other-upstream-thing.md'),
      '# archived upstream\n\n**Status:** 🗄️ SUPERSEDED by plan 1900 — folded in, not executed standalone.\n',
    );
    writeFileSync(
      join(readyDir, '1790-Other-downstream.md'),
      blockedPlanBody('plan 1760 (in flight)'),
    );
    const res = runQueueDrain(readyDir, []);
    assert.equal(res.code, 1, `expected exit 1; stderr=${res.stderr ?? ''}`);
    assert.equal(res.json.reason, 'all_blocked');
    assert.equal(res.json.excluded[0].exclude, 'blocker_archived_unshipped');
    assert.match(res.json.excluded[0].reason, /1760/);
    assert.match(res.json.excluded[0].reason, /not.shipped|not-shipped/i);
  });
});

// Review fix (plan 1819): a multi-blocker line is stale only when EVERY named
// blocker has archived-and-shipped; a single still-open blocker must keep the
// whole line 'blocked' even though an earlier-named sibling already landed.
test('CLI: a ready/ plan Blocked-by naming TWO plans, only one archived, stays excluded (plan 1819 review fix)', () => {
  withPlansDirs(({ readyDir, archiveDir }) => {
    writeFileSync(
      join(archiveDir, '1055-Other-landed-thing.md'),
      '# archived, shipped\n\n**Status:** ✅ COMPLETED — archived 2026-07-01 (done-worktree).\n',
    );
    writeFileSync(
      join(readyDir, '1790-Other-downstream.md'),
      blockedPlanBody(
        'plan 1055 (SE national price re-extraction) and plan 1541 (NO+DK national price re-extraction)',
      ),
    );
    const res = runQueueDrain(readyDir, []);
    assert.equal(res.code, 1, `expected exit 1; stderr=${res.stderr ?? ''}`);
    assert.equal(res.json.reason, 'all_blocked');
    assert.equal(res.json.excluded[0].exclude, 'blocked');
  });
});

test('CLI: a ready/ plan Blocked-by naming TWO plans, BOTH archived-and-shipped, is ELIGIBLE (plan 1819 review fix)', () => {
  withPlansDirs(({ readyDir, archiveDir }) => {
    writeFileSync(
      join(archiveDir, '1055-Other-landed-thing.md'),
      '# archived, shipped\n\n**Status:** ✅ COMPLETED — archived 2026-07-01 (done-worktree).\n',
    );
    writeFileSync(
      join(archiveDir, '1541-Other-also-landed.md'),
      '# archived, shipped\n\n**Status:** ✅ COMPLETED — archived 2026-07-02 (done-worktree).\n',
    );
    writeFileSync(
      join(readyDir, '1790-Other-downstream.md'),
      blockedPlanBody(
        'plan 1055 (SE national price re-extraction) and plan 1541 (NO+DK national price re-extraction)',
      ),
    );
    const res = runQueueDrain(readyDir, []);
    assert.equal(res.code, 0, `expected exit 0; stderr=${res.stderr ?? ''}`);
    assert.equal(res.json.next.slug, '1790-Other-downstream');
    assert.match(res.json.next.staleBlockedBy, /1055/);
    assert.match(res.json.next.staleBlockedBy, /1541/);
  });
});

// plan 2496 end-to-end: a real archive/ scan (readArchivedIds) partitioning into
// shipped + unshipped, wired all the way through readReadyMetas/the CLI — not just
// the pure parseDrainMeta unit above.
test('CLI: a ready/ plan Blocked-by naming TWO plans, one archived-shipped and one archived-but-NOT-shipped, gets blocker_archived_unshipped (plan 2496)', () => {
  withPlansDirs(({ readyDir, archiveDir }) => {
    writeFileSync(
      join(archiveDir, '1055-Other-landed-thing.md'),
      '# archived, shipped\n\n**Status:** ✅ COMPLETED — archived 2026-07-01 (done-worktree).\n',
    );
    writeFileSync(
      join(archiveDir, '1541-Other-superseded.md'),
      '# archived, not shipped\n\n**Status:** 🗄️ SUPERSEDED by plan 1900 — folded in, not executed standalone.\n',
    );
    writeFileSync(
      join(readyDir, '1790-Other-downstream.md'),
      blockedPlanBody(
        'plan 1055 (SE national price re-extraction) and plan 1541 (NO+DK national price re-extraction)',
      ),
    );
    const res = runQueueDrain(readyDir, []);
    assert.equal(res.code, 1, `expected exit 1; stderr=${res.stderr ?? ''}`);
    assert.equal(res.json.reason, 'all_blocked');
    assert.equal(res.json.excluded[0].exclude, 'blocker_archived_unshipped');
    assert.match(res.json.excluded[0].reason, /1541/);
  });
});

test('CLI: a ready/ plan Blocked-by naming a plan NOT archived (still in flight) stays excluded — unchanged (plan 1819)', () => {
  withPlansDirs(({ readyDir }) => {
    // archiveDir exists but is empty — 1760 has NOT landed.
    writeFileSync(
      join(readyDir, '1790-Other-downstream.md'),
      blockedPlanBody('plan 1760 (in flight)'),
    );
    const res = runQueueDrain(readyDir, []);
    assert.equal(res.code, 1, `expected exit 1; stderr=${res.stderr ?? ''}`);
    assert.equal(res.json.reason, 'all_blocked');
    assert.equal(res.json.excluded[0].exclude, 'blocked');
  });
});

test('CLI --cloud: selects the cloudExec:true plan and excludes the unstamped one (exit 0)', () => {
  withReadyDir((dir) => {
    writeFileSync(join(dir, '2000-Infra-cloud-safe.md'), cliPlanBody({ cloud: 'true' }));
    writeFileSync(join(dir, '2001-Infra-unstamped.md'), cliPlanBody({ cloud: null }));
    const res = runQueueDrain(dir, ['--cloud']);
    assert.equal(res.code, 0, `expected exit 0; stderr=${res.stderr ?? ''}`);
    assert.equal(res.json.next.slug, '2000-Infra-cloud-safe');
    assert.equal(res.json.eligible.length, 1);
  });
});

test('CLI --cloud: a pool with no cloudExec:true plan exits 1 all_not_cloud_eligible', () => {
  withReadyDir((dir) => {
    writeFileSync(join(dir, '2001-Infra-unstamped.md'), cliPlanBody({ cloud: null }));
    writeFileSync(join(dir, '2002-Infra-false.md'), cliPlanBody({ cloud: 'false' }));
    const res = runQueueDrain(dir, ['--cloud']);
    assert.equal(res.code, 1, `expected exit 1; stderr=${res.stderr ?? ''}`);
    assert.equal(res.json.reason, 'all_not_cloud_eligible');
  });
});

test('CLI (no --cloud): the SAME pool is fully eligible — default path unchanged', () => {
  withReadyDir((dir) => {
    writeFileSync(join(dir, '2001-Infra-unstamped.md'), cliPlanBody({ cloud: null }));
    writeFileSync(join(dir, '2002-Infra-false.md'), cliPlanBody({ cloud: 'false' }));
    const res = runQueueDrain(dir, []);
    assert.equal(res.code, 0, `expected exit 0; stderr=${res.stderr ?? ''}`);
    assert.equal(res.json.eligible.length, 2);
  });
});

// plan 2421 [1]: toItem() now carries the richer cloudExec enum on every eligible[] entry —
// the exact value /queue-drain local view's readCloudExecStamp would compute itself, so the
// filter can trust it without a second file read. Exercised end-to-end (real files, real CLI),
// not just the pure toItem() unit, since the value crosses a JSON.stringify/parse boundary.
test('CLI: eligible[] entries carry the richer cloudExec enum (true/false/unset/no-frontmatter)', () => {
  withReadyDir((dir) => {
    writeFileSync(join(dir, '2100-Infra-cloud-true.md'), cliPlanBody({ cloud: 'true' }));
    writeFileSync(join(dir, '2101-Infra-cloud-false.md'), cliPlanBody({ cloud: 'false' }));
    writeFileSync(join(dir, '2102-Infra-unstamped.md'), cliPlanBody({ cloud: null }));
    writeFileSync(
      join(dir, '2103-Infra-no-frontmatter.md'),
      '# no frontmatter block at all\n\nBody.\n',
    );
    const res = runQueueDrain(dir, []); // off-cloud: nothing excluded, all four are eligible
    assert.equal(res.code, 0, `expected exit 0; stderr=${res.stderr ?? ''}`);
    const bySlug = Object.fromEntries(res.json.eligible.map((e) => [e.slug, e.cloudExec]));
    assert.equal(bySlug['2100-Infra-cloud-true'], 'true');
    assert.equal(bySlug['2101-Infra-cloud-false'], 'false');
    assert.equal(bySlug['2102-Infra-unstamped'], 'unset');
    assert.equal(bySlug['2103-Infra-no-frontmatter'], 'no-frontmatter');
  });
});

test('CLI: an unknown flag is rejected (parseFlags), not silently swallowed', () => {
  withReadyDir((dir) => {
    writeFileSync(join(dir, '2000-Infra-x.md'), cliPlanBody({ cloud: 'true' }));
    const res = runQueueDrain(dir, ['--claod']); // typo of --cloud
    assert.equal(res.code, 2, `expected exit 2; stderr=${res.stderr ?? ''}`);
    assert.match(res.stderr ?? '', /unknown flag --claod/);
  });
});

// --- plan 1810 / plan 4551: --lane claude — one claude pool, legacy lane names as aliases ---

// plan 4551 grandfather reads: every legacy stamp (sonnet, fable), an explicit claude stamp and
// an absent execModel all resolve to the ONE claude lane, under every requested lane spelling.
for (const requestedLane of [undefined, 'claude', 'sonnet', 'fable']) {
  for (const execModel of [null, 'claude']) {
    test(`parseDrainMeta (plan 4551): execModel ${execModel ?? '(absent)'} under requestedLane ${requestedLane ?? '(default)'} is the eligible claude lane`, () => {
      const m = parseDrainMeta(
        '1810-Infra-lane-shape.md',
        planFm([...(execModel ? [`execModel: ${execModel}`] : []), 'stage: specced']),
        requestedLane === undefined ? {} : { requestedLane },
      );
      assert.equal(m.execModel, execModel, 'the raw stamp is carried as written');
      assert.equal(m.lane, 'claude');
      assert.equal(m.exclude, null);
      assert.equal(m.dispatch.mode, 'orchestrator-held');
    });
  }
}

test('parseDrainMeta (plan 4551): an unknown requestedLane throws — never a silent default pool', () => {
  assert.throws(
    () =>
      parseDrainMeta('1811-Infra-x.md', planFm(['execModel: claude', 'stage: specced']), {
        requestedLane: 'opus',
      }),
    /unrecognized execModel/,
  );
});

test('parseDrainMeta (plan 4551): a sol plan carries no claude dispatch verdict', () => {
  const m = parseDrainMeta('1812-SOL-Infra-x.md', planFm(['execModel: sol', 'stage: specced']));
  assert.equal(m.lane, 'sol');
  assert.equal(m.exclude, null);
  assert.equal(m.dispatch, null);
});

test('parseDrainMeta: a stub with no specReview is STILL excluded as stub under any lane spelling — the stage gate is not bypassed', () => {
  const m = parseDrainMeta(
    '1813-Infra-fable-stub.md',
    planFm(['execModel: claude', 'stage: stub']),
    {
      requestedLane: 'fable',
    },
  );
  assert.equal(m.exclude, 'stub');
  assert.match(m.excludeReason, /spec-pass/);
});

test('parseDrainMeta: operator-gating still takes precedence over the lane gate', () => {
  const m = parseDrainMeta(
    '1814-Infra-fable-operator.md',
    planFm(['execModel: claude', 'stage: specced'], 'Operator supplies the export first.'),
    { requestedLane: 'fable' },
  );
  assert.equal(m.exclude, 'operator');
});

test('selectEligible: a pool holding only other-lane plans → all_fable_or_stub (not all_blocked)', () => {
  const r = selectEligible([
    meta({ id: 10, exclude: 'other-lane' }),
    meta({ id: 11, exclude: 'other-lane' }),
  ]);
  assert.equal(r.reason, 'all_fable_or_stub');
});

test('selectEligible: other-lane mixed with stub/cloud still reports all_fable_or_stub', () => {
  const r = selectEligible([
    meta({ id: 10, exclude: 'other-lane' }),
    meta({ id: 12, exclude: 'stub' }),
    meta({ id: 13, exclude: 'cloud' }),
  ]);
  assert.equal(r.reason, 'all_fable_or_stub');
});

test('selectEligible: other-lane mixed with a genuine cross-plan block still reports all_blocked', () => {
  const r = selectEligible([
    meta({ id: 10, exclude: 'other-lane' }),
    meta({ id: 11, exclude: 'blocked' }),
  ]);
  assert.equal(r.reason, 'all_blocked');
});

// A lane-test ready/ plan body for the CLI end-to-end tests below.
// `env` (plan 1925) adds a `cloudEnv:` frontmatter key when non-null; `body` (plan 4551) replaces
// the default one-line body, so a test can add `## Execution notes for the drain` or a spine path.
function cliFableLaneBody({
  execModel = null,
  stage = 'specced',
  cloud = null,
  env = null,
  body = 'Body.',
} = {}) {
  const fm = [
    '---',
    'summary: cli lane test',
    ...(execModel === null ? [] : [`execModel: ${execModel}`]),
    `stage: ${stage}`,
    ...(cloud === null ? [] : [`cloudExec: ${cloud}`]),
    ...(env === null ? [] : [`cloudEnv: ${env}`]),
    '---',
  ];
  return `${fm.join('\n')}\n\n> 🟩 **${MUTATION_BANNER_LABEL}: no** — test.\n> 💰 **Cost forecast:** $0 — no LLM.\n\n# CLI lane test plan\n\n${body}\n`;
}

// plan 4551: `--lane claude`, its legacy aliases `--lane sonnet` / `--lane fable`, and no `--lane`
// at all are ONE pool — byte-identical output for a pool mixing every claude-lane stamp.
test('CLI (plan 4551): --lane claude / sonnet / fable / omitted all select the SAME claude pool', () => {
  withReadyDir((dir) => {
    writeFileSync(join(dir, '2010-Infra-fable.md'), cliFableLaneBody({ execModel: 'claude' }));
    writeFileSync(join(dir, '2011-Infra-sonnet.md'), cliFableLaneBody({ execModel: 'claude' }));
    writeFileSync(join(dir, '2012-Infra-claude.md'), cliFableLaneBody({ execModel: 'claude' }));
    writeFileSync(join(dir, '2013-Infra-unstamped.md'), cliFableLaneBody());
    const outputs = [
      [],
      ['--lane', 'claude'],
      ['--lane', 'sonnet'],
      ['--lane', 'fable'],
      ['--lane=sonnet'],
      ['--lane', ' FABLE '],
    ].map((args) => {
      const res = runQueueDrain(dir, args);
      assert.equal(
        res.code,
        0,
        `expected exit 0 for ${args.join(' ')}; stderr=${res.stderr ?? ''}`,
      );
      return res.json;
    });
    assert.deepEqual(
      outputs[0].eligible.map((e) => [e.slug, e.lane]),
      [
        ['2010-Infra-fable', 'claude'],
        ['2011-Infra-sonnet', 'claude'],
        ['2012-Infra-claude', 'claude'],
        ['2013-Infra-unstamped', 'claude'],
      ],
    );
    assert.deepEqual(outputs[0].excluded, []);
    for (const out of outputs.slice(1)) assert.deepEqual(out.eligible, outputs[0].eligible);
  });
});

test('CLI --cloud --lane fable (plan 4551 alias): composes with the cloud gate — every cloudExec:true claude-lane plan survives', () => {
  withReadyDir((dir) => {
    writeFileSync(
      join(dir, '2012-Infra-fable-cloud.md'),
      cliFableLaneBody({ execModel: 'claude', cloud: 'true' }),
    );
    writeFileSync(
      join(dir, '2013-Infra-fable-nocloud.md'),
      cliFableLaneBody({ execModel: 'claude', cloud: null }),
    );
    writeFileSync(
      join(dir, '2014-Infra-sonnet-cloud.md'),
      cliFableLaneBody({ execModel: 'claude', cloud: 'true' }),
    );
    const res = runQueueDrain(dir, ['--cloud', '--lane', 'fable']);
    assert.equal(res.code, 0, `expected exit 0; stderr=${res.stderr ?? ''}`);
    assert.equal(res.json.next.slug, '2012-Infra-fable-cloud');
    assert.deepEqual(
      res.json.eligible.map((e) => e.slug),
      ['2012-Infra-fable-cloud', '2014-Infra-sonnet-cloud'],
    );
    assert.deepEqual(
      res.json.excluded.map((e) => [e.slug, e.exclude]),
      [['2013-Infra-fable-nocloud', 'cloud']],
    );
  });
});

// plan 4551: every picked claude-lane item carries the run-time dispatch verdict
// (claude-lane-dispatch.mjs). Execution notes alone make a plan `whole-plan-worker`; execution
// notes PLUS a coord spine path (the plan-1704 hard gate) keep it `orchestrator-held`.
test('CLI (plan 4551): each claude-lane item carries dispatch — a spine plan with execution notes is orchestrator-held, a non-spine one whole-plan-worker', () => {
  withReadyDir((dir) => {
    const notes =
      '## Execution notes for the drain\n\n- Every call is made: edit the file as written.';
    writeFileSync(
      join(dir, '2020-Infra-spine.md'),
      cliFableLaneBody({
        execModel: 'claude',
        body: `Touches \`scripts/coord/battery-lock.mjs\`.\n\n${notes}`,
      }),
    );
    writeFileSync(
      join(dir, '2021-Infra-plain.md'),
      cliFableLaneBody({ execModel: 'claude', body: `Touches \`scripts/x.mjs\`.\n\n${notes}` }),
    );
    writeFileSync(join(dir, '2022-Infra-no-notes.md'), cliFableLaneBody({ execModel: 'claude' }));
    const res = runQueueDrain(dir, ['--lane', 'claude']);
    assert.equal(res.code, 0, `expected exit 0; stderr=${res.stderr ?? ''}`);
    const bySlug = Object.fromEntries(res.json.eligible.map((e) => [e.slug, e.dispatch]));
    assert.equal(bySlug['2020-Infra-spine'].mode, 'orchestrator-held');
    assert.match(bySlug['2020-Infra-spine'].reason, /battery-lock\.mjs/);
    assert.equal(bySlug['2021-Infra-plain'].mode, 'whole-plan-worker');
    assert.equal(bySlug['2022-Infra-no-notes'].mode, 'orchestrator-held');
    assert.match(bySlug['2022-Infra-no-notes'].reason, /Execution notes for the drain/);
    assert.deepEqual(res.json.next.dispatch, bySlug['2020-Infra-spine']);
  });
});

test('CLI (plan 4551): a sol item carries no dispatch field', () => {
  withReadyDir((dir) => {
    writeFileSync(join(dir, '2030-SOL-Infra-sol.md'), cliFableLaneBody({ execModel: 'sol' }));
    const res = runQueueDrain(dir, []);
    assert.equal(res.code, 0, `expected exit 0; stderr=${res.stderr ?? ''}`);
    assert.equal(res.json.next.lane, 'sol');
    assert.equal('dispatch' in res.json.next, false);
  });
});

test('CLI --lane: an unsupported value is rejected with a clear error, not silently swallowed', () => {
  withReadyDir((dir) => {
    writeFileSync(join(dir, '2000-Infra-x.md'), cliPlanBody({ cloud: 'true' }));
    for (const bad of ['opus', 'sol']) {
      const res = runQueueDrain(dir, ['--lane', bad]);
      assert.equal(res.code, 2, `expected exit 2 for --lane "${bad}"; stderr=${res.stderr ?? ''}`);
      assert.match(res.stderr ?? '', /invalid --lane/);
      assert.match(res.stderr ?? '', /"claude"/);
    }
  });
});

// --- plan 2387: CLOUD_ENV_LANES — the LANE side of the admission gate, tabled ---
// (the other half of plan 2323's CLOUD_ENV_RUNGS table: adding a hypothetical
// intermediate lane is one row here, no edit to cloudEnvLaneRank or the CLI's
// --env validation — both derive from this table.)

test('CLOUD_ENV_LANES: the two legal --env CLI values, ranked (trusted is the implicit rank-0 floor, not a row)', () => {
  assert.deepEqual(CLOUD_ENV_LANES, [
    { value: 'full', rank: 1 },
    { value: 'browser', rank: Infinity },
  ]);
});

test('CLOUD_ENV_LANES (plan 5364): derived from CLOUD_ENV_TIERS, values unchanged from the pre-5364 literal', () => {
  assert.deepEqual(
    CLOUD_ENV_LANES,
    CLOUD_ENV_TIERS.filter((t) => t.value !== 'trusted').map(({ value, rank }) => ({
      value,
      rank,
    })),
  );
  // the old literal, restated once as the regression pin
  assert.deepEqual(CLOUD_ENV_LANES, [
    { value: 'full', rank: 1 },
    { value: 'browser', rank: Infinity },
  ]);
});

test('CLOUD_ENV_LANES: browser ranks Infinity, not a literal max-of-today number — it must admit a hypothetical rung ranked ABOVE every rung in CLOUD_ENV_RUNGS today, with no edit to this table', () => {
  const browser = CLOUD_ENV_LANES.find((l) => l.value === 'browser');
  const highestRungRankToday = Math.max(...CLOUD_ENV_RUNGS.map((r) => r.rank));
  assert.ok(
    browser.rank > highestRungRankToday,
    "browser lane rank must outrank every existing CLOUD_ENV_RUNGS row, not merely equal today's max",
  );
});

test('CLI --env: the unsupported-value error message is table-driven, not hardcoded — it names every CLOUD_ENV_LANES value', () => {
  withReadyDir((dir) => {
    writeFileSync(join(dir, '2048-Infra-x.md'), cliPlanBody({ cloud: 'true' }));
    const res = runQueueDrain(dir, ['--cloud', '--env', 'bogus']);
    assert.equal(res.code, 2, `expected exit 2; stderr=${res.stderr ?? ''}`);
    for (const l of CLOUD_ENV_LANES) {
      assert.match(res.stderr ?? '', new RegExp(`"${l.value}"`));
    }
  });
});

// --- plan 1925 / 2003: --env full — the cloudEnv environment-routing axis ------
// (plan 2003: the full lane is a SUPERSET — it excludes nothing on the cloudEnv
// axis and admits both cloudEnv: full AND trusted/absent plans; only the trusted
// lane still excludes cloudEnv: full. The old 'trusted-env' exclusion is retired.)

test('parseDrainMeta cloudOnly: cloudEnv: full is excluded as full-env from the default (trusted) pool', () => {
  const m = parseDrainMeta(
    '1925-Infra-full-shape.md',
    planFm(['stage: specced', 'cloudExec: true', 'cloudEnv: full']),
    { cloudOnly: true },
  );
  assert.equal(m.cloudEnv, 'full');
  assert.equal(m.exclude, 'full-env');
  assert.match(m.excludeReason, /Full-egress environment/);
});

test('parseDrainMeta cloudOnly: absent cloudEnv reads as trusted — eligible in the default pool (pre-1925 unchanged)', () => {
  const m = parseDrainMeta(
    '1926-Infra-trusted-shape.md',
    planFm(['stage: specced', 'cloudExec: true']),
    { cloudOnly: true },
  );
  assert.equal(m.cloudEnv, null);
  assert.equal(m.exclude, null);
});

test('parseDrainMeta cloudOnly+fullEnv: cloudEnv: full is eligible in the full lane', () => {
  const m = parseDrainMeta(
    '1927-Infra-full-lane.md',
    planFm(['stage: specced', 'cloudExec: true', 'cloudEnv: full']),
    { cloudOnly: true, lane: 'full' },
  );
  assert.equal(m.exclude, null);
});

test('parseDrainMeta cloudOnly+fullEnv: absent cloudEnv (trusted) is ELIGIBLE in the full superset lane (plan 2003 — was trusted-env)', () => {
  const m = parseDrainMeta(
    '1928-Infra-trusted-in-full.md',
    planFm(['stage: specced', 'cloudExec: true']),
    { cloudOnly: true, lane: 'full' },
  );
  assert.equal(m.exclude, null);
});

test('parseDrainMeta cloudOnly+fullEnv: an explicit cloudEnv: trusted is ELIGIBLE too (plan 2003 — the full lane is a superset)', () => {
  const m = parseDrainMeta(
    '1929-Infra-explicit-trusted.md',
    planFm(['stage: specced', 'cloudExec: true', 'cloudEnv: trusted']),
    { cloudOnly: true, lane: 'full' },
  );
  assert.equal(m.exclude, null);
});

test('parseDrainMeta cloudOnly+fullEnv: cloudExec unset/false still excludes as cloud FIRST — the safety gate precedes env routing', () => {
  const unstamped = parseDrainMeta(
    '1930-Infra-unstamped.md',
    planFm(['stage: specced', 'cloudEnv: full']),
    { cloudOnly: true, lane: 'full' },
  );
  assert.equal(unstamped.exclude, 'cloud');
  const falseStamped = parseDrainMeta(
    '1931-Infra-false.md',
    planFm(['stage: specced', 'cloudExec: false', 'cloudEnv: full']),
    { cloudOnly: true, lane: 'full' },
  );
  assert.equal(falseStamped.exclude, 'cloud');
});

test('parseDrainMeta: fullEnv is INERT without cloudOnly — a local drain reads the unchanged full pool', () => {
  const m = parseDrainMeta(
    '1932-Infra-local.md',
    planFm(['stage: specced', 'cloudExec: true', 'cloudEnv: full']),
    { lane: 'full' },
  );
  assert.equal(m.exclude, null);
});

test('parseDrainMeta (no cloudOnly): a cloudEnv: full plan stays eligible locally', () => {
  const m = parseDrainMeta(
    '1933-Infra-local-default.md',
    planFm(['stage: specced', 'cloudExec: true', 'cloudEnv: full']),
  );
  assert.equal(m.cloudEnv, 'full');
  assert.equal(m.exclude, null);
});

test('parseDrainMeta cloudOnly+fullEnv: a full-env stub with no specReview is STILL excluded as stub — the stage gate is not bypassed', () => {
  const m = parseDrainMeta(
    '1934-Infra-full-stub.md',
    planFm(['stage: stub', 'cloudExec: true', 'cloudEnv: full']),
    { cloudOnly: true, lane: 'full' },
  );
  assert.equal(m.exclude, 'stub');
});

test('selectEligible: a trusted pool excluded only by full-env routing → all_fable_or_stub (not all_blocked)', () => {
  const r = selectEligible([
    meta({ id: 10, exclude: 'full-env' }),
    meta({ id: 11, exclude: 'full-env' }),
  ]);
  assert.equal(r.reason, 'all_fable_or_stub');
});

test('CLI --cloud (default): excludes the cloudEnv: full plan as full-env, selects the trusted one', () => {
  withReadyDir((dir) => {
    writeFileSync(
      join(dir, '2020-Infra-full.md'),
      cliFableLaneBody({ execModel: 'claude', cloud: 'true', env: 'full' }),
    );
    writeFileSync(
      join(dir, '2021-Infra-trusted.md'),
      cliFableLaneBody({ execModel: 'claude', cloud: 'true' }),
    );
    const res = runQueueDrain(dir, ['--cloud']);
    assert.equal(res.code, 0, `expected exit 0; stderr=${res.stderr ?? ''}`);
    assert.equal(res.json.next.slug, '2021-Infra-trusted');
    assert.equal(res.json.eligible.length, 1);
    assert.equal(res.json.excluded[0].exclude, 'full-env');
  });
});

test('CLI --cloud --env full: SUPERSET — admits BOTH the cloudEnv: full and the trusted plan (plan 2003)', () => {
  withReadyDir((dir) => {
    writeFileSync(
      join(dir, '2020-Infra-full.md'),
      cliFableLaneBody({ execModel: 'claude', cloud: 'true', env: 'full' }),
    );
    writeFileSync(
      join(dir, '2021-Infra-trusted.md'),
      cliFableLaneBody({ execModel: 'claude', cloud: 'true' }),
    );
    const res = runQueueDrain(dir, ['--cloud', '--env', 'full']);
    assert.equal(res.code, 0, `expected exit 0; stderr=${res.stderr ?? ''}`);
    // both are eligible now; the trusted plan is NO LONGER excluded as trusted-env
    assert.equal(res.json.eligible.length, 2);
    assert.equal(res.json.excluded.length, 0);
    const eligibleSlugs = res.json.eligible.map((e) => e.slug).sort();
    assert.deepEqual(eligibleSlugs, ['2020-Infra-full', '2021-Infra-trusted']);
  });
});

test('CLI --cloud --env full --lane fable: SUPERSET — picks claude-lane plans of BOTH env kinds (plan 2003; one lane since plan 4551)', () => {
  withReadyDir((dir) => {
    writeFileSync(
      join(dir, '2022-Infra-fable-full.md'),
      cliFableLaneBody({ execModel: 'claude', cloud: 'true', env: 'full' }),
    );
    writeFileSync(
      join(dir, '2023-Infra-sonnet-full.md'),
      cliFableLaneBody({ execModel: 'claude', cloud: 'true', env: 'full' }),
    );
    writeFileSync(
      join(dir, '2024-Infra-fable-trusted.md'),
      cliFableLaneBody({ execModel: 'claude', cloud: 'true' }),
    );
    const res = runQueueDrain(dir, ['--cloud', '--env', 'full', '--lane', 'fable']);
    assert.equal(res.code, 0, `expected exit 0; stderr=${res.stderr ?? ''}`);
    // every plan (full AND trusted env, fable AND sonnet stamp) survives: one claude pool
    const eligibleSlugs = res.json.eligible.map((e) => e.slug).sort();
    assert.deepEqual(eligibleSlugs, [
      '2022-Infra-fable-full',
      '2023-Infra-sonnet-full',
      '2024-Infra-fable-trusted',
    ]);
    assert.deepEqual(res.json.excluded, []);
  });
});

test('CLI --cloud --env full: an UNSTAMPED-only pool still exits 1 all_not_cloud_eligible — the superset lane keeps the cloudExec gate', () => {
  withReadyDir((dir) => {
    // no cloudExec stamp → excluded as `cloud` before env routing is ever consulted
    writeFileSync(join(dir, '2025-Infra-unstamped.md'), cliFableLaneBody({ execModel: 'claude' }));
    const res = runQueueDrain(dir, ['--cloud', '--env', 'full']);
    assert.equal(res.code, 1, `expected exit 1; stderr=${res.stderr ?? ''}`);
    assert.equal(res.json.reason, 'all_not_cloud_eligible');
  });
});

test('CLI --env without --cloud is rejected with a clear error', () => {
  withReadyDir((dir) => {
    writeFileSync(join(dir, '2026-Infra-x.md'), cliPlanBody({ cloud: 'true' }));
    const res = runQueueDrain(dir, ['--env', 'full']);
    assert.equal(res.code, 2, `expected exit 2; stderr=${res.stderr ?? ''}`);
    assert.match(res.stderr ?? '', /--env requires --cloud/);
  });
});

test('CLI --env: an unsupported value is rejected with a clear error', () => {
  withReadyDir((dir) => {
    writeFileSync(join(dir, '2027-Infra-x.md'), cliPlanBody({ cloud: 'true' }));
    const res = runQueueDrain(dir, ['--cloud', '--env', 'trusted']);
    assert.equal(res.code, 2, `expected exit 2; stderr=${res.stderr ?? ''}`);
    assert.match(res.stderr ?? '', /unsupported --env value/);
  });
});

// --- plan 2250: --env browser — the cloudEnv: browser superset rung -----------
// (one level above `full`: needs verified live headless-Chromium egress, which the
// 2241 evidence shows a Full-egress environment does NOT establish on its own —
// `fullEnv` alone must never satisfy this gate.)

test('parseDrainMeta cloudOnly: cloudEnv: browser is excluded as browser-env from the default (trusted) pool', () => {
  const m = parseDrainMeta(
    '2250-Infra-browser-shape.md',
    planFm(['stage: specced', 'cloudExec: true', 'cloudEnv: browser']),
    { cloudOnly: true },
  );
  assert.equal(m.cloudEnv, 'browser');
  assert.equal(m.exclude, 'browser-env');
  assert.match(m.excludeReason, /verified live headless-Chromium egress/);
});

test('parseDrainMeta cloudOnly+fullEnv: cloudEnv: browser is STILL excluded — fullEnv alone does not satisfy it (the 2241 lesson)', () => {
  const m = parseDrainMeta(
    '2251-Infra-browser-in-full.md',
    planFm(['stage: specced', 'cloudExec: true', 'cloudEnv: browser']),
    { cloudOnly: true, lane: 'full' },
  );
  assert.equal(m.exclude, 'browser-env');
});

test('parseDrainMeta cloudOnly+browserEnv: cloudEnv: browser is eligible in the browser lane', () => {
  const m = parseDrainMeta(
    '2252-Infra-browser-lane.md',
    planFm(['stage: specced', 'cloudExec: true', 'cloudEnv: browser']),
    { cloudOnly: true, lane: 'browser' },
  );
  assert.equal(m.exclude, null);
});

test('parseDrainMeta cloudOnly+browserEnv: cloudEnv: full is ALSO eligible — browser is a superset of full', () => {
  const m = parseDrainMeta(
    '2253-Infra-full-in-browser.md',
    planFm(['stage: specced', 'cloudExec: true', 'cloudEnv: full']),
    { cloudOnly: true, lane: 'browser' },
  );
  assert.equal(m.exclude, null);
});

test('parseDrainMeta cloudOnly+browserEnv: absent cloudEnv (trusted) is ALSO eligible — browser is top of the superset ladder', () => {
  const m = parseDrainMeta(
    '2254-Infra-trusted-in-browser.md',
    planFm(['stage: specced', 'cloudExec: true']),
    { cloudOnly: true, lane: 'browser' },
  );
  assert.equal(m.exclude, null);
});

test('parseDrainMeta: browserEnv is INERT without cloudOnly — a local drain reads the unchanged full pool', () => {
  const m = parseDrainMeta(
    '2255-Infra-local-browser.md',
    planFm(['stage: specced', 'cloudExec: true', 'cloudEnv: browser']),
    { lane: 'browser' },
  );
  assert.equal(m.exclude, null);
});

test('selectEligible: a pool excluded only by browser-env routing → all_fable_or_stub (not all_blocked)', () => {
  const r = selectEligible([
    meta({ id: 10, exclude: 'browser-env' }),
    meta({ id: 11, exclude: 'browser-env' }),
  ]);
  assert.equal(r.reason, 'all_fable_or_stub');
});

test('CLI --cloud (default): excludes the cloudEnv: browser plan as browser-env, selects the trusted one', () => {
  withReadyDir((dir) => {
    writeFileSync(
      join(dir, '2030-Infra-browser.md'),
      cliFableLaneBody({ execModel: 'claude', cloud: 'true', env: 'browser' }),
    );
    writeFileSync(
      join(dir, '2031-Infra-trusted.md'),
      cliFableLaneBody({ execModel: 'claude', cloud: 'true' }),
    );
    const res = runQueueDrain(dir, ['--cloud']);
    assert.equal(res.code, 0, `expected exit 0; stderr=${res.stderr ?? ''}`);
    assert.equal(res.json.next.slug, '2031-Infra-trusted');
    assert.equal(res.json.eligible.length, 1);
    assert.equal(res.json.excluded[0].exclude, 'browser-env');
  });
});

test('CLI --cloud --env full: still excludes the cloudEnv: browser plan — full does not subsume browser', () => {
  withReadyDir((dir) => {
    writeFileSync(
      join(dir, '2032-Infra-browser.md'),
      cliFableLaneBody({ execModel: 'claude', cloud: 'true', env: 'browser' }),
    );
    writeFileSync(
      join(dir, '2033-Infra-full.md'),
      cliFableLaneBody({ execModel: 'claude', cloud: 'true', env: 'full' }),
    );
    const res = runQueueDrain(dir, ['--cloud', '--env', 'full']);
    assert.equal(res.code, 0, `expected exit 0; stderr=${res.stderr ?? ''}`);
    assert.equal(res.json.next.slug, '2033-Infra-full');
    assert.equal(res.json.eligible.length, 1);
    assert.equal(res.json.excluded[0].exclude, 'browser-env');
  });
});

test('CLI --cloud --env browser: SUPERSET — admits browser, full, AND trusted plans all at once', () => {
  withReadyDir((dir) => {
    writeFileSync(
      join(dir, '2034-Infra-browser.md'),
      cliFableLaneBody({ execModel: 'claude', cloud: 'true', env: 'browser' }),
    );
    writeFileSync(
      join(dir, '2035-Infra-full.md'),
      cliFableLaneBody({ execModel: 'claude', cloud: 'true', env: 'full' }),
    );
    writeFileSync(
      join(dir, '2036-Infra-trusted.md'),
      cliFableLaneBody({ execModel: 'claude', cloud: 'true' }),
    );
    const res = runQueueDrain(dir, ['--cloud', '--env', 'browser']);
    assert.equal(res.code, 0, `expected exit 0; stderr=${res.stderr ?? ''}`);
    assert.equal(res.json.eligible.length, 3);
    assert.equal(res.json.excluded.length, 0);
    const eligibleSlugs = res.json.eligible.map((e) => e.slug).sort();
    assert.deepEqual(eligibleSlugs, [
      '2034-Infra-browser',
      '2035-Infra-full',
      '2036-Infra-trusted',
    ]);
  });
});

test('CLI --cloud --env browser --lane fable: the legacy alias composes with the browser rung too (plan 4551)', () => {
  withReadyDir((dir) => {
    writeFileSync(
      join(dir, '2037-Infra-fable-browser.md'),
      cliFableLaneBody({ execModel: 'claude', cloud: 'true', env: 'browser' }),
    );
    writeFileSync(
      join(dir, '2038-Infra-sonnet-browser.md'),
      cliFableLaneBody({ execModel: 'claude', cloud: 'true', env: 'browser' }),
    );
    const res = runQueueDrain(dir, ['--cloud', '--env', 'browser', '--lane', 'fable']);
    assert.equal(res.code, 0, `expected exit 0; stderr=${res.stderr ?? ''}`);
    assert.deepEqual(
      res.json.eligible.map((e) => e.slug),
      ['2037-Infra-fable-browser', '2038-Infra-sonnet-browser'],
    );
    assert.deepEqual(res.json.excluded, []);
  });
});

// ── plan 2034: drain exclusion of waiting-grill/ ─────────────────────────────
// The drain's ONLY filesystem read of plan bodies is readdirSync(readyDir) inside
// readReadyMetas — a plan parked in waiting-grill/ (or any sibling lane) is invisible
// to it by construction. This pins that: a plans tree holding one ready/ plan and one
// waiting-grill/ plan yields exactly the ready/ meta, so the grill lane can never be
// auto-drained with its questions unanswered.
test('readReadyMetas: a waiting-grill/ plan is invisible to the drain (plan 2034)', () => {
  const root = mkdtempSync(join(tmpdir(), 'qd-grill-'));
  try {
    const readyDir = join(root, 'ready');
    mkdirSync(readyDir, { recursive: true });
    mkdirSync(join(root, 'waiting-grill'), { recursive: true });
    writeFileSync(
      join(readyDir, '900-Other-ok.md'),
      plan({ extra: '**Blocked-by:** none\n\n> 💰 **Cost forecast:** $0' }),
    );
    writeFileSync(
      join(root, 'waiting-grill', '901-Other-grilled.md'),
      plan({ extra: '## Grill questions\n\n1. Q?\n' }),
    );
    const metas = readReadyMetas(readyDir, { source: 'tree' });
    assert.equal(metas.length, 1, `expected only the ready/ plan, got: ${JSON.stringify(metas)}`);
    assert.match(String(metas[0].slug ?? metas[0].id), /900/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ── plan 2459 Task 2: readReadyMetas end-to-end batch-hold wiring ────────────
// Batches live TWO levels up from ready/ (…/plans/ready → …/plans → …/superpowers/
// {plans,batches}) — mirror that exact nesting so the real batchesDir derivation
// (not just the pure parseDrainMeta call above) is exercised.

function withSuperpowersDirs(fn) {
  const root = mkdtempSync(join(tmpdir(), 'qdrain-super-'));
  const readyDir = join(root, 'plans', 'ready');
  const batchesDir = join(root, 'batches');
  mkdirSync(readyDir, { recursive: true });
  mkdirSync(batchesDir, { recursive: true });
  try {
    return fn({ root, readyDir, batchesDir });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function writeBatchMdFixture(batchesDir, slug, { members, gate = null, status = 'proposed' }) {
  const dir = join(batchesDir, slug);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'batch.md'),
    [
      '---',
      `slug: ${slug}`,
      'lane: 🟩',
      `members: [${members.join(', ')}]`,
      `gate: ${gate == null ? 'null' : gate}`,
      `status: ${status}`,
      '---',
      '',
      `# ${slug}`,
      '',
      'Test batch.',
      '',
    ].join('\n'),
  );
}

test('readReadyMetas: a member of a runnable batch is excluded as batch, naming the slug + both legal moves (plan 2459 Task 2)', () => {
  withSuperpowersDirs(({ readyDir, batchesDir }) => {
    writeBatchMdFixture(batchesDir, 'batch-x', { members: ['2460'] });
    writeFileSync(
      join(readyDir, '2460-Infra-held.md'),
      plan({ extra: '> 💰 **Cost forecast:** $0' }),
    );
    const metas = readReadyMetas(readyDir, { source: 'tree' });
    assert.equal(metas.length, 1);
    assert.equal(metas[0].exclude, 'batch');
    assert.match(metas[0].excludeReason, /batch-x/);
    assert.match(metas[0].excludeReason, /claim-plan\.mjs batch/);
    assert.match(metas[0].excludeReason, /--override-batch-solo/);
  });
});

test('readReadyMetas: a gate:non-null batch never excludes its members (plan 2459 item 5)', () => {
  withSuperpowersDirs(({ readyDir, batchesDir }) => {
    writeBatchMdFixture(batchesDir, 'batch-gated', { members: ['2461'], gate: 'plan 2000 lands' });
    writeFileSync(
      join(readyDir, '2461-Infra-free.md'),
      plan({ extra: '> 💰 **Cost forecast:** $0' }),
    );
    const metas = readReadyMetas(readyDir, { source: 'tree' });
    assert.equal(metas.length, 1);
    assert.equal(metas[0].exclude, null);
  });
});

// The "known live edge case" plan 2459 pins: batch-claim-projection's real members are
// [2459, 2460] — 2459 (this very plan) is already in-progress/ (claimed via the normal
// pickup, not solo-claimable again anyway), 2460 still sits in ready/. The guard must
// still refuse 2460 solo, naming batch-claim-projection, even though its co-member is
// already gone from ready/.
test('readReadyMetas: batch-claim-projection shape — the still-ready co-member is refused even though its sibling already claimed', () => {
  withSuperpowersDirs(({ readyDir, batchesDir }) => {
    writeBatchMdFixture(batchesDir, 'batch-claim-projection', { members: ['2459', '2460'] });
    writeFileSync(
      join(readyDir, '2460-FABLE-other-half.md'),
      plan({ extra: '> 💰 **Cost forecast:** $0' }),
    );
    const metas = readReadyMetas(readyDir, { source: 'tree' });
    assert.equal(metas.length, 1);
    assert.equal(metas[0].exclude, 'batch');
    assert.match(metas[0].excludeReason, /batch-claim-projection/);
  });
});

// Stale-roster safety (plan 2459 item 6): a roster whose members have ALL long since
// archived must never refuse an UNRELATED ready/ plan — this holds by construction
// (readReadyMetas only ever consults the map for ids it is actually scanning in ready/).
test('readReadyMetas: a stale roster (members not in ready/ at all) excludes nothing — never refuses an unrelated plan', () => {
  withSuperpowersDirs(({ readyDir, batchesDir }) => {
    writeBatchMdFixture(batchesDir, 'batch-coord-smalls', { members: ['2421'] }); // long since landed
    writeFileSync(
      join(readyDir, '2500-Other-unrelated.md'),
      plan({ extra: '> 💰 **Cost forecast:** $0' }),
    );
    const metas = readReadyMetas(readyDir, { source: 'tree' });
    assert.equal(metas.length, 1);
    assert.equal(metas[0].exclude, null);
  });
});

// ── plan 3816: readReadyMetas source axis (origin default, tree explicit opt-in) ───────────
// CLAUDE.md § Coordination: "Fetch before judging a plan landed/blocked or a queue slot free:
// reason about origin/master, not drifting local refs" — applied to `readReadyMetas` the way
// plan 3247 already applied it to the in-progress/ read.

test('readReadyMetas: source "origin" (the default) throws without a repoRoot — the fixture escape hatch is explicit `source: "tree"`, never a silent origin no-op', () => {
  assert.throws(() => readReadyMetas('/some/ready/dir'), /requires repoRoot/);
});

// One `git cat-file --batch` stream builder — mirrors in-progress-board.test.mjs's own helper of
// the same name (that file's listPlansFromOrigin parses the identical byte-offset stream shape),
// ported here rather than imported since the two test files carry no import relationship.
function catFileStream(objects) {
  return Buffer.concat(
    objects.map((body) => {
      const buf = Buffer.from(body, 'utf8');
      return Buffer.concat([
        Buffer.from(`deadbeef blob ${buf.length}\n`, 'utf8'),
        buf,
        Buffer.from('\n', 'utf8'),
      ]);
    }),
  );
}

test('readReadyMetas: source "origin" fetches ONCE, resolves ONE commit sha via `rev-parse`, lists via ONE `ls-tree` PINNED TO THAT SHA (blob shas, NOT --name-only, NOT the mutable origin/master name), and reads ALL ready/ content via ONE `cat-file --batch` — never a per-file listing or a per-file git-show (plan 3816 fix round 1 Fix 1, fix round 2 Fix A)', () => {
  const calls = [];
  const lsTreeTargets = [];
  const RESOLVED_SHA = 'deadbeefcafe0000000000000000000000000000';
  const metas = readReadyMetas('/repo/docs/superpowers/plans/ready', {
    source: 'origin',
    repoRoot: '/repo',
    _exec: (cmd, args, opts) => {
      assert.equal(cmd, 'git');
      calls.push(args[2]); // args: ['-C', repoRoot, <subcommand>, ...]
      if (args[2] === 'ls-tree') lsTreeTargets.push(args[args.length - 1]);
      if (args[2] === 'fetch') return '';
      if (args[2] === 'rev-parse') {
        assert.deepEqual(args.slice(2), ['rev-parse', 'origin/master']);
        return RESOLVED_SHA + '\n';
      }
      if (args[2] === 'ls-tree') {
        assert.ok(
          !args.includes('--name-only'),
          'FIX 1: blob shas are required, not bare paths — --name-only must be gone',
        );
        assert.equal(
          args[4],
          RESOLVED_SHA,
          'FIX A: ls-tree must be pinned to the resolved COMMIT SHA, never the mutable ' +
            '"origin/master" ref name',
        );
        return (
          '100644 blob aaa\tdocs/superpowers/plans/ready/900-Other-ok.md\n' +
          '100644 blob bbb\tdocs/superpowers/plans/ready/infra/901-Infra-other.md\n'
        );
      }
      if (args[2] === 'cat-file') {
        assert.deepEqual(args.slice(2), ['cat-file', '--batch']);
        assert.equal(opts.input, 'aaa\nbbb\n', 'both shas fed to ONE batch call, ls-tree order');
        return catFileStream([
          plan({ extra: '> 💰 **Cost forecast:** $0' }),
          plan({ extra: '> 💰 **Cost forecast:** $1' }),
        ]);
      }
      throw new Error(`unexpected: git ${args.join(' ')}`);
    },
  });
  assert.equal(calls.filter((c) => c === 'fetch').length, 1, 'exactly one fetch per call');
  assert.equal(
    calls.filter((c) => c === 'rev-parse').length,
    1,
    'exactly one commit-sha resolve per call (Fix A)',
  );
  // plan 4246 review fix (b35525): the batch roster is now ALSO read at the resolved sha — one
  // more ls-tree, of the batches dir, pinned to the same RESOLVED_SHA (the mock's ls-tree branch
  // asserts that for every listing). Its (mock) listing names no batch folder, so it reads no
  // batch.md and adds no cat-file call.
  assert.deepEqual(
    lsTreeTargets,
    ['docs/superpowers/plans/ready', 'docs/superpowers/batches/'],
    'exactly one ready/ listing (never one per ready/ file), plus one roster listing',
  );
  assert.equal(
    calls.filter((c) => c === 'cat-file').length,
    1,
    'exactly one cat-file --batch call, never one per ready/ file',
  );
  assert.equal(
    calls.length,
    5,
    'N ready/ files still produce a FIXED call count (4 + the roster listing), not 3+N',
  );
  assert.equal(metas.length, 2);
  const flat = metas.find((m) => m.slug === '900-Other-ok');
  const nested = metas.find((m) => m.slug === '901-Infra-other');
  assert.equal(flat.category, null, 'a flat ready/ file carries no category');
  assert.equal(
    nested.category,
    'infra',
    'a one-level category subfolder (plan 2678) is derived off origin exactly as it is locally',
  );
  // Content comes back correctly ALIGNED per file (flat=$0, nested=$1 — never swapped).
  assert.equal(flat.cost.usd, 0);
  assert.equal(nested.cost.usd, 1);
});

test('readReadyMetas: source "origin" — the fetch, rev-parse, ls-tree and cat-file calls all carry a 15000ms timeout (Fix F)', () => {
  const seenOpts = {};
  readReadyMetas('/repo/docs/superpowers/plans/ready', {
    source: 'origin',
    repoRoot: '/repo',
    _exec: (cmd, args, opts) => {
      seenOpts[args[2]] = opts;
      if (args[2] === 'fetch') return '';
      if (args[2] === 'rev-parse') return 'deadbeefcafe0000000000000000000000000000\n';
      if (args[2] === 'ls-tree') {
        return '100644 blob aaa\tdocs/superpowers/plans/ready/900-Other-ok.md\n';
      }
      if (args[2] === 'cat-file') {
        return catFileStream([plan({ extra: '> 💰 **Cost forecast:** $0' })]);
      }
      throw new Error(`unexpected: git ${args.join(' ')}`);
    },
  });
  for (const sub of ['fetch', 'rev-parse', 'ls-tree', 'cat-file']) {
    assert.equal(
      seenOpts[sub]?.timeout,
      15000,
      `Fix F: git ${sub} must carry a 15000ms bound so a hung call cannot hang the oracle forever`,
    );
  }
});

// ── plan 3816 fix round 2, Fix A: readReadyMetas exposes which commit it read via onSnapshot ──
test('readReadyMetas: source "origin" invokes onSnapshot ONCE with the resolved commit sha and fetchFailed:false on a clean read (Fix A)', () => {
  const snapshots = [];
  const RESOLVED_SHA = 'cafefeed0000000000000000000000000000000f';
  readReadyMetas('/repo/docs/superpowers/plans/ready', {
    source: 'origin',
    repoRoot: '/repo',
    onSnapshot: (s) => snapshots.push(s),
    _exec: (cmd, args) => {
      if (args[2] === 'fetch') return '';
      if (args[2] === 'rev-parse') return RESOLVED_SHA + '\n';
      if (args[2] === 'ls-tree') {
        return '100644 blob aaa\tdocs/superpowers/plans/ready/900-Other-ok.md\n';
      }
      if (args[2] === 'cat-file') {
        return catFileStream([plan({ extra: '> 💰 **Cost forecast:** $0' })]);
      }
      throw new Error(`unexpected: git ${args.join(' ')}`);
    },
  });
  assert.equal(snapshots.length, 1, 'onSnapshot fires exactly once');
  assert.deepEqual(snapshots[0], {
    originSha: RESOLVED_SHA,
    fetchFailed: false,
    skippedUnreadable: 0,
  });
});

test('readReadyMetas: source "origin" reports fetchFailed:true through onSnapshot when the fetch failed but a local origin/master still resolves', () => {
  const snapshots = [];
  const RESOLVED_SHA = 'cafefeed0000000000000000000000000000000f';
  readReadyMetas('/repo/docs/superpowers/plans/ready', {
    source: 'origin',
    repoRoot: '/repo',
    onSnapshot: (s) => snapshots.push(s),
    log: () => {},
    _exec: (cmd, args) => {
      if (args[2] === 'fetch') throw new Error('simulated network blip');
      if (args[2] === 'rev-parse') return RESOLVED_SHA + '\n';
      if (args[2] === 'ls-tree') {
        return '100644 blob aaa\tdocs/superpowers/plans/ready/900-Other-ok.md\n';
      }
      if (args[2] === 'cat-file') {
        return catFileStream([plan({ extra: '> 💰 **Cost forecast:** $0' })]);
      }
      throw new Error(`unexpected: git ${args.join(' ')}`);
    },
  });
  assert.equal(snapshots.length, 1);
  assert.deepEqual(snapshots[0], {
    originSha: RESOLVED_SHA,
    fetchFailed: true,
    skippedUnreadable: 0,
  });
});

test('readReadyMetas: source "origin" never invokes onSnapshot when source is "tree" (fixture mode reports its own null default, not a callback)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'qdrain-tree-onsnapshot-'));
  try {
    writeFileSync(join(dir, '900-Other-ok.md'), plan({ extra: '> 💰 **Cost forecast:** $0' }));
    let fired = false;
    readReadyMetas(dir, { source: 'tree', onSnapshot: () => (fired = true) });
    assert.equal(fired, false, 'onSnapshot is an origin-only signal — tree mode never calls it');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── plan 3816 fix round 2, Fix B: a null/unreadable blob must never reach the string parsers ──
test('readReadyMetas: source "origin" — an unreadable (null) blob is SKIPPED, not passed to the string parsers, and logs one named stderr line naming the path + short sha (Fix B)', () => {
  const logs = [];
  const metas = readReadyMetas('/repo/docs/superpowers/plans/ready', {
    source: 'origin',
    repoRoot: '/repo',
    log: (msg) => logs.push(msg),
    _exec: (cmd, args) => {
      if (args[2] === 'fetch') return '';
      if (args[2] === 'rev-parse') return 'deadbeefcafe0000000000000000000000000000\n';
      if (args[2] === 'ls-tree') {
        return (
          '100644 blob aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\t' +
          'docs/superpowers/plans/ready/900-Other-missing.md\n' +
          '100644 blob bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\t' +
          'docs/superpowers/plans/ready/901-Other-ok.md\n'
        );
      }
      if (args[2] === 'cat-file') {
        // Simulates readBlobsBatched's own null-for-missing-blob contract directly, at the
        // readyEntriesFromOrigin boundary, by returning a cat-file stream that reports the
        // FIRST object missing (git cat-file --batch prints "<sha> missing" with no body).
        return Buffer.concat([
          Buffer.from('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa missing\n', 'utf8'),
          catFileStream([plan({ extra: '> 💰 **Cost forecast:** $2' })]),
        ]);
      }
      throw new Error(`unexpected: git ${args.join(' ')}`);
    },
  });
  assert.equal(
    metas.length,
    1,
    'the unreadable entry is skipped entirely — no crash, no null-content meta',
  );
  assert.equal(metas[0].slug, '901-Other-ok');
  assert.equal(logs.length, 1, 'exactly one warning logged for the skipped blob');
  assert.match(
    logs[0],
    /unreadable blob for docs\/superpowers\/plans\/ready\/900-Other-missing\.md/,
  );
  assert.match(logs[0], /\(aaaaaaa\)/, 'the SHORT (7-char) sha is named in the warning');
  assert.match(logs[0], /skipping this ready plan/);
});

// ── plan 3816 fix round 3 (review keys f5ba3e/1494a6): surface the unreadable-blob skip to the
// board via onSnapshot's new `skippedUnreadable` field, instead of leaving it stranded on the
// oracle child process's stderr where ready-board.mjs's runOracle silently discards it on a
// successful exit — see queue-drain.mjs's onSnapshot header comment and ready-board.mjs's
// originHeaderLine header comment for the full mechanism this closes.
test('readReadyMetas: source "origin" — a cat-file --batch reporting one blob missing among several good ones still returns every good plan, skips only the bad one, and reports skippedUnreadable:1 via onSnapshot (fix round 3)', () => {
  const logs = [];
  const snapshots = [];
  const metas = readReadyMetas('/repo/docs/superpowers/plans/ready', {
    source: 'origin',
    repoRoot: '/repo',
    log: (msg) => logs.push(msg),
    onSnapshot: (s) => snapshots.push(s),
    _exec: (cmd, args) => {
      if (args[2] === 'fetch') return '';
      if (args[2] === 'rev-parse') return 'deadbeefcafe0000000000000000000000000000\n';
      if (args[2] === 'ls-tree') {
        return (
          '100644 blob aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\t' +
          'docs/superpowers/plans/ready/900-Other-missing.md\n' +
          '100644 blob bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\t' +
          'docs/superpowers/plans/ready/901-Other-ok.md\n' +
          '100644 blob cccccccccccccccccccccccccccccccccccccccc\t' +
          'docs/superpowers/plans/ready/902-Other-ok2.md\n'
        );
      }
      if (args[2] === 'cat-file') {
        // The FIRST object ("900-Other-missing") reports missing (git cat-file --batch prints
        // "<sha> missing" with no body); the other two good ones stream normally.
        return Buffer.concat([
          Buffer.from('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa missing\n', 'utf8'),
          catFileStream([
            plan({ extra: '> 💰 **Cost forecast:** $1' }),
            plan({ extra: '> 💰 **Cost forecast:** $2' }),
          ]),
        ]);
      }
      throw new Error(`unexpected: git ${args.join(' ')}`);
    },
  });
  assert.equal(metas.length, 2, 'both good plans still come back');
  assert.deepEqual(metas.map((m) => m.slug).sort(), ['901-Other-ok', '902-Other-ok2']);
  assert.equal(logs.length, 1, 'exactly one warning logged for the one skipped blob');
  assert.equal(snapshots.length, 1, 'onSnapshot fires exactly once');
  assert.deepEqual(snapshots[0], {
    originSha: 'deadbeefcafe0000000000000000000000000000',
    fetchFailed: false,
    skippedUnreadable: 1,
  });
});

test('readReadyMetas: source "origin" — a clean read with no unreadable blobs reports skippedUnreadable:0 via onSnapshot (fix round 3)', () => {
  const snapshots = [];
  const metas = readReadyMetas('/repo/docs/superpowers/plans/ready', {
    source: 'origin',
    repoRoot: '/repo',
    onSnapshot: (s) => snapshots.push(s),
    _exec: (cmd, args) => {
      if (args[2] === 'fetch') return '';
      if (args[2] === 'rev-parse') return 'deadbeefcafe0000000000000000000000000000\n';
      if (args[2] === 'ls-tree') {
        return '100644 blob aaa\tdocs/superpowers/plans/ready/900-Other-ok.md\n';
      }
      if (args[2] === 'cat-file') {
        return catFileStream([plan({ extra: '> 💰 **Cost forecast:** $0' })]);
      }
      throw new Error(`unexpected: git ${args.join(' ')}`);
    },
  });
  assert.equal(metas.length, 1);
  assert.equal(snapshots.length, 1);
  assert.equal(snapshots[0].skippedUnreadable, 0, 'no skips on the clean path');
});

// ── plan 3816 fix round 2, Fix C: a failed fetch AND no local origin/master must fail soft ─────
test('readReadyMetas: source "origin" — rev-parse failing (no local origin/master at all, e.g. a fresh/partial clone) returns an EMPTY array instead of throwing, logs one named line, and reports originSha:null/fetchFailed:true via onSnapshot (Fix C)', () => {
  const logs = [];
  const snapshots = [];
  const metas = readReadyMetas('/repo/docs/superpowers/plans/ready', {
    source: 'origin',
    repoRoot: '/repo',
    log: (msg) => logs.push(msg),
    onSnapshot: (s) => snapshots.push(s),
    _exec: (cmd, args) => {
      if (args[2] === 'fetch') return ''; // fetch itself can succeed or fail — irrelevant here
      if (args[2] === 'rev-parse') throw new Error("fatal: ambiguous argument 'origin/master'");
      throw new Error(`unexpected: git ${args.join(' ')} (ls-tree/cat-file must NOT run)`);
    },
  });
  assert.deepEqual(
    metas,
    [],
    'an unresolvable origin/master degrades to an EMPTY ready set, never a throw',
  );
  assert.equal(logs.length, 1, 'exactly one warning logged');
  assert.match(logs[0], /no readable origin\/master/);
  assert.match(logs[0], /ambiguous argument 'origin\/master'/);
  assert.match(logs[0], /returning an EMPTY ready set/);
  assert.equal(snapshots.length, 1);
  assert.deepEqual(snapshots[0], { originSha: null, fetchFailed: true, skippedUnreadable: 0 });
});

test('readReadyMetas: source "origin" — rev-parse failing after a SUCCESSFUL fetch still fails soft to an empty set (the fetch guard alone is not enough, Fix C)', () => {
  const metas = readReadyMetas('/repo/docs/superpowers/plans/ready', {
    source: 'origin',
    repoRoot: '/repo',
    log: () => {},
    _exec: (cmd, args) => {
      if (args[2] === 'fetch') return ''; // fetch SUCCEEDS
      if (args[2] === 'rev-parse') throw new Error('fatal: no such ref');
      throw new Error(`unexpected: git ${args.join(' ')}`);
    },
  });
  assert.deepEqual(metas, []);
});

test('readReadyMetas: source "origin" — a git-fetch failure degrades to the LOCAL origin/master ref instead of throwing, logging to stderr ONLY (never stdout) (plan 3816 fix round, Fix 2)', () => {
  const logs = [];
  const metas = readReadyMetas('/repo/docs/superpowers/plans/ready', {
    source: 'origin',
    repoRoot: '/repo',
    log: (msg) => logs.push(msg),
    _exec: (cmd, args) => {
      if (args[2] === 'fetch') throw new Error('simulated network blip');
      if (args[2] === 'rev-parse') return 'deadbeefcafe0000000000000000000000000000\n';
      if (args[2] === 'ls-tree') {
        return '100644 blob aaa\tdocs/superpowers/plans/ready/900-Other-ok.md\n';
      }
      if (args[2] === 'cat-file') {
        return catFileStream([plan({ extra: '> 💰 **Cost forecast:** $0' })]);
      }
      throw new Error(`unexpected: git ${args.join(' ')}`);
    },
  });
  assert.equal(metas.length, 1, 'the origin metas still come back despite the fetch failure');
  assert.equal(metas[0].slug, '900-Other-ok');
  assert.equal(logs.length, 1, 'exactly one warning logged');
  assert.match(logs[0], /readReadyMetas — git fetch origin failed \(simulated network blip\)/);
  assert.match(logs[0], /reading ready\/ off the LOCAL origin\/master ref, which may lag origin/);
});

test('readReadyMetas: source "origin" — a git-fetch failure writes NOTHING to stdout (console.log) — only the injected log seam carries the warning (plan 3816 fix round, Fix 2)', () => {
  const stdoutLogs = [];
  const originalConsoleLog = console.log;
  console.log = (...args) => stdoutLogs.push(args.join(' '));
  try {
    readReadyMetas('/repo/docs/superpowers/plans/ready', {
      source: 'origin',
      repoRoot: '/repo',
      _exec: (cmd, args) => {
        if (args[2] === 'fetch') throw new Error('simulated network blip');
        if (args[2] === 'rev-parse') return 'deadbeefcafe0000000000000000000000000000\n';
        if (args[2] === 'ls-tree') {
          return '100644 blob aaa\tdocs/superpowers/plans/ready/900-Other-ok.md\n';
        }
        if (args[2] === 'cat-file') {
          return catFileStream([plan({ extra: '> 💰 **Cost forecast:** $0' })]);
        }
        throw new Error(`unexpected: git ${args.join(' ')}`);
      },
    });
  } finally {
    console.log = originalConsoleLog;
  }
  assert.deepEqual(stdoutLogs, [], 'stdout must stay parseable JSON — the warning is stderr-only');
});

test('readReadyMetas: source "origin" against a REAL temp git repo — a tree-only file and an origin-only file resolve to opposite sets per source (acceptance)', () => {
  const bareDir = mkdtempSync(join(tmpdir(), 'qdrain-origin-bare-'));
  const workDir = mkdtempSync(join(tmpdir(), 'qdrain-origin-work-'));
  try {
    execFileSync('git', ['init', '-q', '--bare', '-b', 'master', bareDir]);
    execFileSync('git', ['init', '-q', '-b', 'master', workDir]);
    execFileSync('git', ['-C', workDir, 'config', 'user.email', 't@t']);
    execFileSync('git', ['-C', workDir, 'config', 'user.name', 't']);
    execFileSync('git', ['-C', workDir, 'config', 'commit.gpgsign', 'false']);
    execFileSync('git', ['-C', workDir, 'remote', 'add', 'origin', bareDir]);

    const readyDir = join(workDir, 'docs', 'superpowers', 'plans', 'ready');
    mkdirSync(readyDir, { recursive: true });
    // Commit + push a plan that will live ONLY on origin/master once the working tree drops it.
    writeFileSync(
      join(readyDir, '910-Other-origin-only.md'),
      plan({ extra: '> 💰 **Cost forecast:** $0' }),
    );
    execFileSync('git', ['-C', workDir, 'add', '-A']);
    execFileSync('git', ['-C', workDir, 'commit', '-qm', 'origin-only plan']);
    execFileSync('git', ['-C', workDir, 'push', '-q', 'origin', 'master']);

    // Diverge the WORKING TREE from what was pushed: drop the origin-only file, add one that
    // was never pushed — the tree now disagrees with origin/master in both directions.
    rmSync(join(readyDir, '910-Other-origin-only.md'));
    writeFileSync(
      join(readyDir, '920-Other-tree-only.md'),
      plan({ extra: '> 💰 **Cost forecast:** $0' }),
    );

    const originSlugs = readReadyMetas(readyDir, { source: 'origin', repoRoot: workDir }).map(
      (m) => m.slug,
    );
    assert.deepEqual(
      originSlugs,
      ['910-Other-origin-only'],
      'origin mode reports the PUSHED set, unaffected by the un-pushed working-tree edits',
    );

    const treeSlugs = readReadyMetas(readyDir, { source: 'tree' }).map((m) => m.slug);
    assert.deepEqual(
      treeSlugs,
      ['920-Other-tree-only'],
      'tree mode (the explicit test opt-in) reports the LOCAL disk set, unaffected by origin',
    );
  } finally {
    rmSync(bareDir, { recursive: true, force: true });
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('CLI: a ready/ plan held by a runnable batch is excluded and a solo pool exits 1 all_batch_held (plan 2459 Task 2)', () => {
  withSuperpowersDirs(({ readyDir, batchesDir }) => {
    writeBatchMdFixture(batchesDir, 'batch-y', { members: ['2600'] });
    writeFileSync(join(readyDir, '2600-Infra-held.md'), cliPlanBody({}));
    const res = runQueueDrain(readyDir, []);
    assert.equal(res.code, 1, `expected exit 1; stderr=${res.stderr ?? ''}`);
    assert.equal(res.json.reason, 'all_batch_held');
    assert.equal(res.json.excluded[0].exclude, 'batch');
    assert.match(res.json.excluded[0].reason, /batch-y/);
  });
});

// --- plan 2556: runnableBatches, end to end through the real CLI -------------

test('CLI: an all-held pool exits 1 all_batch_held AND names the takeable train in runnableBatches (plan 2556)', () => {
  withSuperpowersDirs(({ readyDir, batchesDir }) => {
    writeBatchMdFixture(batchesDir, 'batch-y', { members: ['2600', '2601'] });
    writeFileSync(join(readyDir, '2600-Infra-held.md'), cliPlanBody({}));
    writeFileSync(join(readyDir, '2601-Infra-held.md'), cliPlanBody({}));
    const res = runQueueDrain(readyDir, []);
    // Exit code deliberately UNCHANGED (decision D2): "no SINGLE plan runnable" is still
    // true, and drain-run/queue-drain local view/orchestrate-dryrun all read exit 0 as
    // "`.next` exists". A batch-capable consumer reads runnableBatches regardless.
    assert.equal(res.code, 1, `expected exit 1; stderr=${res.stderr ?? ''}`);
    assert.equal(res.json.reason, 'all_batch_held');
    assert.equal(res.json.runnableBatches.length, 1);
    assert.equal(res.json.runnableBatches[0].slug, 'batch-y');
    assert.deepEqual(res.json.runnableBatches[0].members, ['2600', '2601']);
    assert.deepEqual(res.json.runnableBatches[0].memberPaths, [
      'docs/superpowers/plans/ready/2600-Infra-held.md',
      'docs/superpowers/plans/ready/2601-Infra-held.md',
    ]);
  });
});

test('CLI: a batch one of whose members is blocked-by an open upstream is NOT reported runnable', () => {
  withSuperpowersDirs(({ readyDir, batchesDir }) => {
    writeBatchMdFixture(batchesDir, 'batch-y', { members: ['2600', '2601'] });
    writeFileSync(join(readyDir, '2600-Infra-held.md'), cliPlanBody({}));
    writeFileSync(
      join(readyDir, '2601-Infra-held.md'),
      `${cliPlanBody({})}\n**Blocked-by:** plan 900 (still in flight)\n`,
    );
    const res = runQueueDrain(readyDir, []);
    assert.equal(res.code, 1);
    assert.deepEqual(res.json.runnableBatches, []);
  });
});

// A gated / already-claimed batch never guards its members (plan 2459 item 5), so it can
// never be reported runnable either — the ONE `isRunnableBatch` predicate decides both.
test('CLI: a gated batch guards nothing and is never reported runnable — its members drain solo', () => {
  withSuperpowersDirs(({ readyDir, batchesDir }) => {
    writeBatchMdFixture(batchesDir, 'batch-gated', { members: ['2600'], gate: 'plan 900 lands' });
    writeFileSync(join(readyDir, '2600-Infra-held.md'), cliPlanBody({}));
    const res = runQueueDrain(readyDir, []);
    assert.equal(res.code, 0, `expected exit 0; stderr=${res.stderr ?? ''}`);
    assert.equal(res.json.next.slug, '2600-Infra-held');
    assert.deepEqual(res.json.runnableBatches, []);
  });
});

// WORK ITEM 3, upgraded by the operator ruling from "verify the sonnet lane's check still
// works" to "GUARANTEE it works". The live board cannot exercise this: every current sonnet
// batch member is `cloudExec: false`, so the cloud gate (chain position 1) preempts the batch
// gate (position 7) and the batch never even reaches the batch branch. This fixture is the
// guarantee — a cloud-eligible SONNET batch IS reported to a --cloud drain.
test('CLI --cloud: a fully cloud-eligible SONNET batch is reported runnable (the item-3 guarantee)', () => {
  withSuperpowersDirs(({ readyDir, batchesDir }) => {
    writeBatchMdFixture(batchesDir, 'batch-cloudy', { members: ['2600', '2601'] });
    writeFileSync(join(readyDir, '2600-Infra-a.md'), cliPlanBody({ cloud: 'true' }));
    writeFileSync(join(readyDir, '2601-Infra-b.md'), cliPlanBody({ cloud: 'true' }));
    const res = runQueueDrain(readyDir, ['--cloud']);
    assert.equal(res.json.runnableBatches.length, 1, JSON.stringify(res.json));
    assert.equal(res.json.runnableBatches[0].slug, 'batch-cloudy');
    assert.deepEqual(res.json.skippedBatches, []);
  });
});

// RULING 1, end to end: ONE non-cloud-eligible member withholds the WHOLE train from the
// cloud lane, and the drain is told exactly which member and why — so it can log the skip and
// leave the train for the local lane instead of silently seeing "no batch".
test('CLI --cloud: one non-cloud-eligible member withholds the train and names itself in skippedBatches', () => {
  withSuperpowersDirs(({ readyDir, batchesDir }) => {
    writeBatchMdFixture(batchesDir, 'batch-mixed', { members: ['2600', '2601'] });
    writeFileSync(join(readyDir, '2600-Infra-a.md'), cliPlanBody({ cloud: 'true' }));
    writeFileSync(join(readyDir, '2601-Infra-b.md'), cliPlanBody({ cloud: 'false' }));
    const res = runQueueDrain(readyDir, ['--cloud']);
    assert.deepEqual(res.json.runnableBatches, []);
    assert.equal(res.json.skippedBatches.length, 1);
    assert.equal(res.json.skippedBatches[0].slug, 'batch-mixed');
    assert.deepEqual(res.json.skippedBatches[0].blockers, [{ id: '2601', cause: 'cloud' }]);
  });
});

// ...and the SAME roster IS takeable by the local lane, which is where the ruling says a
// mixed train belongs. Both halves in one place so the routing claim is not just asserted.
test('CLI (local): the very train the cloud lane withheld is runnable locally', () => {
  withSuperpowersDirs(({ readyDir, batchesDir }) => {
    writeBatchMdFixture(batchesDir, 'batch-mixed', { members: ['2600', '2601'] });
    writeFileSync(join(readyDir, '2600-Infra-a.md'), cliPlanBody({ cloud: 'true' }));
    writeFileSync(join(readyDir, '2601-Infra-b.md'), cliPlanBody({ cloud: 'false' }));
    const res = runQueueDrain(readyDir, []); // no --cloud: the local pool
    assert.deepEqual(
      res.json.runnableBatches.map((b) => b.slug),
      ['batch-mixed'],
    );
  });
});

// REVIEW FINDING 0 (plan 2556 /sonnet-review xhigh) — THE BUG THIS PINS: the roster read was
// demand-gated on `metas.some(m => m.exclude === 'batch')`. That predicate is FALSE in exactly
// the case that most needs reporting — a runnable batch ALL of whose members have left ready/
// (re-filed, claimed, archived, or the roster naming stale ids). No meta then reads 'batch', the
// roster was never read, and the batch appeared in NEITHER runnableBatches NOR skippedBatches:
// silently absent, which is precisely what the operator ruling's "logged reason" forbids, and
// nothing else in the system would ever surface a fully-stale roster entry. Every other test in
// this file exercises a batch with at least one member still in ready/, so the gap shipped
// untested until the review found it.
test('CLI: a runnable batch whose members have ALL left ready/ is still REPORTED in skippedBatches', () => {
  withSuperpowersDirs(({ readyDir, batchesDir }) => {
    writeBatchMdFixture(batchesDir, 'batch-stale', { members: ['2600', '2601'] });
    // Neither member exists in ready/ — only an unrelated plan does, so nothing is batch-held.
    writeFileSync(join(readyDir, '2700-Infra-unrelated.md'), cliPlanBody({}));
    const res = runQueueDrain(readyDir, []);
    assert.equal(res.code, 0, `expected exit 0; stderr=${res.stderr ?? ''}`);
    assert.deepEqual(res.json.runnableBatches, []);
    assert.equal(res.json.skippedBatches.length, 1, JSON.stringify(res.json.skippedBatches));
    assert.equal(res.json.skippedBatches[0].slug, 'batch-stale');
    assert.deepEqual(res.json.skippedBatches[0].blockers, [
      { id: '2600', cause: 'not-in-ready-pool' },
      { id: '2601', cause: 'not-in-ready-pool' },
    ]);
  });
});

// --- plan 4246: an archived batch member must not strand the rest of the train -----------
//
// THE DEADLOCK THESE PIN (live 2026-09-26): batch-2026-09-26-profile-ui listed [4187, 4233];
// 4187 landed solo and archived. The oracle then refused the train ("4187
// (not-in-ready-pool)", all-or-nothing) AND refused 4233 solo ("member of runnable batch"), so
// no drain would ever take it. The fixture archive lane sits beside ready/ under the configured
// ARCHIVE_FOLDER name, exactly where main()'s roster looks for it.
function archivePlan(readyDir, basename) {
  const dir = join(dirname(readyDir), ARCHIVE_FOLDER);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, basename), '# landed\n\n**Status:** ✅ COMPLETED — test.\n');
}

test('CLI: a 2-member batch with 1 ARCHIVED member dissolves — the survivor is solo-eligible and the batch is logged as dissolved (plan 4246)', () => {
  withSuperpowersDirs(({ readyDir, batchesDir }) => {
    writeBatchMdFixture(batchesDir, 'batch-profile-ui', { members: ['2600', '2601'] });
    archivePlan(readyDir, '2600-UI-landed-solo.md');
    writeFileSync(join(readyDir, '2601-App-survivor.md'), cliPlanBody({}));
    const res = runQueueDrain(readyDir, []);
    assert.equal(res.code, 0, `expected exit 0; stderr=${res.stderr ?? ''}`);
    assert.equal(res.json.next.slug, '2601-App-survivor');
    assert.deepEqual(
      res.json.eligible.map((e) => e.slug),
      ['2601-App-survivor'],
    );
    assert.deepEqual(res.json.runnableBatches, []);
    assert.equal(res.json.skippedBatches.length, 1, JSON.stringify(res.json.skippedBatches));
    assert.equal(res.json.skippedBatches[0].slug, 'batch-profile-ui');
    assert.match(
      res.json.skippedBatches[0].reason,
      /^dissolved: only 1 live member left \(2600 archived\)/,
    );
    assert.deepEqual(res.json.skippedBatches[0].blockers, [{ id: '2600', cause: 'archived' }]);
  });
});

test('readReadyMetas (tree): the survivor of a dissolved batch reads exclude null, not batch (plan 4246)', () => {
  withSuperpowersDirs(({ readyDir, batchesDir }) => {
    writeBatchMdFixture(batchesDir, 'batch-scripts-checks', { members: ['2611', '2627'] });
    archivePlan(readyDir, '2627-Infra-landed-solo.md');
    writeFileSync(join(readyDir, '2611-Infra-survivor.md'), cliPlanBody({}));
    const metas = readReadyMetas(readyDir, { source: 'tree' });
    assert.equal(metas.length, 1);
    assert.equal(metas[0].exclude, null, metas[0].excludeReason);
  });
});

test('CLI: a 3-member batch with 1 ARCHIVED member stays runnable with exactly the 2 live ids (plan 4246)', () => {
  withSuperpowersDirs(({ readyDir, batchesDir }) => {
    writeBatchMdFixture(batchesDir, 'batch-three', { members: ['2600', '2601', '2602'] });
    archivePlan(readyDir, '2600-Infra-landed-solo.md');
    writeFileSync(join(readyDir, '2601-Infra-b.md'), cliPlanBody({}));
    writeFileSync(join(readyDir, '2602-Infra-c.md'), cliPlanBody({}));
    const res = runQueueDrain(readyDir, []);
    assert.equal(res.json.runnableBatches.length, 1, JSON.stringify(res.json.skippedBatches));
    assert.equal(res.json.runnableBatches[0].slug, 'batch-three');
    assert.deepEqual(res.json.runnableBatches[0].members, ['2601', '2602']);
    assert.deepEqual(res.json.skippedBatches, []);
    // Still a live train: both survivors stay held from SOLO claims.
    const excluded = Object.fromEntries(res.json.excluded.map((e) => [e.slug, e.exclude]));
    assert.equal(excluded['2601-Infra-b'], 'batch');
    assert.equal(excluded['2602-Infra-c'], 'batch');
  });
});

test('CLI: a member merely out of ready/ (waiting-*, NOT archived) keeps the all-or-nothing hold (plan 4246 rule 4)', () => {
  withSuperpowersDirs(({ readyDir, batchesDir }) => {
    writeBatchMdFixture(batchesDir, 'batch-waiting', { members: ['2600', '2601'] });
    const waiting = join(dirname(readyDir), 'waiting-operator');
    mkdirSync(waiting, { recursive: true });
    writeFileSync(join(waiting, '2600-Infra-parked.md'), cliPlanBody({}));
    writeFileSync(join(readyDir, '2601-Infra-held.md'), cliPlanBody({}));
    const res = runQueueDrain(readyDir, []);
    assert.deepEqual(res.json.runnableBatches, []);
    assert.equal(res.json.skippedBatches.length, 1);
    assert.deepEqual(res.json.skippedBatches[0].blockers, [
      { id: '2600', cause: 'not-in-ready-pool' },
    ]);
    assert.equal(res.json.excluded[0].slug, '2601-Infra-held');
    assert.equal(res.json.excluded[0].exclude, 'batch');
  });
});

test('selectEligible: dissolvedBatches are logged in skippedBatches even with an empty runnable roster (plan 4246)', () => {
  const r = selectEligible([meta({ id: 10 })], {
    batchRoster: [],
    dissolvedBatches: [{ slug: 'batch-gone', members: ['10'], archivedMembers: ['9'] }],
  });
  assert.deepEqual(r.runnableBatches, []);
  assert.equal(r.skippedBatches.length, 1);
  assert.equal(r.skippedBatches[0].slug, 'batch-gone');
  assert.match(r.skippedBatches[0].reason, /^dissolved: only 1 live member left \(9 archived\)/);
});

// Review finding 23b124/4e915b: selectEligible's empty-metas fast path returned
// `skippedBatches: []` before the dissolved batches were merged in, so a dissolved batch vanished
// from the log exactly when ready/ held nothing at all.
test('selectEligible: an EMPTY ready pool still logs every dissolved batch in skippedBatches (plan 4246)', () => {
  const r = selectEligible([], {
    batchRoster: [],
    dissolvedBatches: [{ slug: 'batch-gone', members: ['10'], archivedMembers: ['9'] }],
  });
  assert.equal(r.reason, 'empty');
  assert.equal(r.skippedBatches.length, 1);
  assert.equal(r.skippedBatches[0].slug, 'batch-gone');
  assert.deepEqual(r.skippedBatches[0].blockers, [{ id: '9', cause: 'archived' }]);
});

test('CLI: an empty ready/ with a dissolved batch reports it (reason empty, skippedBatches carries it) (plan 4246)', () => {
  withSuperpowersDirs(({ readyDir, batchesDir }) => {
    writeBatchMdFixture(batchesDir, 'batch-empty-pool', { members: ['2600', '2601'] });
    archivePlan(readyDir, '2600-UI-landed-solo.md');
    const res = runQueueDrain(readyDir, []);
    assert.equal(res.json.reason, 'empty');
    assert.equal(res.json.skippedBatches.length, 1, JSON.stringify(res.json.skippedBatches));
    assert.match(
      res.json.skippedBatches[0].reason,
      /^dissolved: only 1 live member left \(2600 archived\)/,
    );
  });
});

// Review finding 47956f: ready/ is read at the ORIGIN commit, so the archive listing must be too —
// a member archived on origin but not yet pulled into the local checkout counts as archived, and
// an archive file that exists only on local disk (never pushed) does not.
test('readReadyMetas (origin): archive membership is read at the SAME origin commit as ready/, never local disk (plan 4246)', () => {
  const bareDir = mkdtempSync(join(tmpdir(), 'qdrain-arch-bare-'));
  const workDir = mkdtempSync(join(tmpdir(), 'qdrain-arch-work-'));
  try {
    const g = (...a) => execFileSync('git', ['-C', workDir, ...a], { encoding: 'utf8' });
    execFileSync('git', ['init', '-q', '--bare', '-b', 'master', bareDir]);
    g('init', '-q', '-b', 'master');
    g('config', 'user.email', 't@t');
    g('config', 'user.name', 't');
    g('config', 'commit.gpgsign', 'false');
    g('remote', 'add', 'origin', bareDir);
    const plansDir = join(workDir, 'docs', 'superpowers', 'plans');
    const readyDir = join(plansDir, 'ready');
    const archiveDir = join(plansDir, ARCHIVE_FOLDER);
    const batchesDir = join(workDir, 'docs', 'superpowers', 'batches');
    mkdirSync(readyDir, { recursive: true });
    mkdirSync(archiveDir, { recursive: true });
    // batch-origin: its co-member 2600 is archived ON ORIGIN only (removed from disk below).
    writeBatchMdFixture(batchesDir, 'batch-origin', { members: ['2600', '2601'] });
    writeFileSync(join(archiveDir, '2600-UI-landed-on-origin.md'), '# landed\n');
    writeFileSync(join(readyDir, '2601-App-survivor.md'), cliPlanBody({}));
    // batch-disk: its co-member 2700 is archived on local DISK only (never pushed).
    writeBatchMdFixture(batchesDir, 'batch-disk', { members: ['2700', '2701'] });
    writeFileSync(join(readyDir, '2701-App-held.md'), cliPlanBody({}));
    g('add', '-A');
    g('commit', '-qm', 'seed');
    g('push', '-q', 'origin', 'master');
    rmSync(join(archiveDir, '2600-UI-landed-on-origin.md'));
    writeFileSync(join(archiveDir, '2700-UI-archived-locally-only.md'), '# local\n');

    const metas = readReadyMetas(readyDir, { source: 'origin', repoRoot: workDir, log: () => {} });
    const bySlug = Object.fromEntries(metas.map((m) => [m.slug, m.exclude]));
    assert.equal(bySlug['2601-App-survivor'], null, 'archived on origin → batch dissolved');
    assert.equal(bySlug['2701-App-held'], 'batch', 'archived on disk only → still held');
  } finally {
    rmSync(bareDir, { recursive: true, force: true });
    rmSync(workDir, { recursive: true, force: true });
  }
});

// A real origin + work repo pair for the plan-4246 snapshot tests below. Returns the work dir and
// the plans / archive / ready / batches dirs inside it; `commitPush` commits everything and
// pushes, so later disk edits diverge from origin.
function makeOriginPair() {
  const bareDir = mkdtempSync(join(tmpdir(), 'qdrain-snap-bare-'));
  const workDir = mkdtempSync(join(tmpdir(), 'qdrain-snap-work-'));
  const g = (...a) => execFileSync('git', ['-C', workDir, ...a], { encoding: 'utf8' });
  execFileSync('git', ['init', '-q', '--bare', '-b', 'master', bareDir]);
  g('init', '-q', '-b', 'master');
  g('config', 'user.email', 't@t');
  g('config', 'user.name', 't');
  g('config', 'commit.gpgsign', 'false');
  g('remote', 'add', 'origin', bareDir);
  const plansDir = join(workDir, 'docs', 'superpowers', 'plans');
  const dirs = {
    readyDir: join(plansDir, 'ready'),
    archiveDir: join(plansDir, ARCHIVE_FOLDER),
    batchesDir: join(workDir, 'docs', 'superpowers', 'batches'),
  };
  mkdirSync(dirs.readyDir, { recursive: true });
  mkdirSync(dirs.archiveDir, { recursive: true });
  return {
    workDir,
    ...dirs,
    commitPush: () => {
      g('add', '-A');
      g('commit', '-qm', 'seed');
      g('push', '-q', 'origin', 'master');
    },
    cleanup: () => {
      rmSync(bareDir, { recursive: true, force: true });
      rmSync(workDir, { recursive: true, force: true });
    },
  };
}

// Review finding b35525: the batch.md roster is read at the SAME origin commit as ready/ and the
// archive. Origin lists 3 members with 1 archived (a live 2-car train, both survivors held); the
// stale LOCAL batch.md lists only 2 (which would read as dissolved) and must be ignored.
test('readReadyMetas (origin): a stale LOCAL batch.md is ignored — the origin roster decides the hold (plan 4246, review b35525)', () => {
  const r = makeOriginPair();
  try {
    writeBatchMdFixture(r.batchesDir, 'batch-three', { members: ['2600', '2601', '2602'] });
    writeFileSync(join(r.archiveDir, '2600-UI-landed.md'), '# landed\n');
    writeFileSync(join(r.readyDir, '2601-Infra-b.md'), cliPlanBody({}));
    writeFileSync(join(r.readyDir, '2602-Infra-c.md'), cliPlanBody({}));
    r.commitPush();
    writeBatchMdFixture(r.batchesDir, 'batch-three', { members: ['2600', '2601'] }); // stale, local
    const metas = readReadyMetas(r.readyDir, {
      source: 'origin',
      repoRoot: r.workDir,
      log: () => {},
    });
    const bySlug = Object.fromEntries(metas.map((m) => [m.slug, m.exclude]));
    assert.equal(bySlug['2601-Infra-b'], 'batch');
    assert.equal(bySlug['2602-Infra-c'], 'batch', 'the local roster (which drops 2602) is ignored');
  } finally {
    r.cleanup();
  }
});

// Review finding b89c44: Blocked-by archive status is read at the SAME origin commit too — a
// blocker archived+shipped on origin but not yet pulled is stale (plan eligible), and one shipped
// only on local disk (never pushed) is still an open blocker.
test('readReadyMetas (origin): Blocked-by archive status is read at the origin commit, not local disk (plan 4246, review b89c44)', () => {
  const r = makeOriginPair();
  try {
    const shipped = '# done\n\n**Status:** ✅ COMPLETED — test.\n';
    writeFileSync(join(r.archiveDir, '2650-Infra-shipped-on-origin.md'), shipped);
    writeFileSync(
      join(r.readyDir, '2651-Infra-waits-on-origin.md'),
      cliPlanBody({}) + '\n**Blocked-by:** plan 2650 (landing)\n',
    );
    writeFileSync(
      join(r.readyDir, '2661-Infra-waits-on-local.md'),
      cliPlanBody({}) + '\n**Blocked-by:** plan 2660 (landing)\n',
    );
    r.commitPush();
    rmSync(join(r.archiveDir, '2650-Infra-shipped-on-origin.md'));
    writeFileSync(join(r.archiveDir, '2660-Infra-shipped-locally-only.md'), shipped);
    const metas = readReadyMetas(r.readyDir, {
      source: 'origin',
      repoRoot: r.workDir,
      log: () => {},
    });
    const bySlug = Object.fromEntries(metas.map((m) => [m.slug, m]));
    assert.equal(bySlug['2651-Infra-waits-on-origin'].exclude, null);
    assert.match(bySlug['2651-Infra-waits-on-origin'].staleBlockedBy, /all archived/);
    assert.equal(bySlug['2661-Infra-waits-on-local'].exclude, 'blocked');
  } finally {
    r.cleanup();
  }
});

// Review round 3 (9adfd7): the DISK Blocked-by archive reader parses archive names with the shared
// planIdOfFilename, so a date-slugged shipped blocker (`029-2026-05-21-….md`) is recognized, and
// the lookup matches canonically (`plan 029` ↔ id 29).
test('readReadyMetas (tree): a DATE-slugged shipped archive blocker makes the Blocked-by line stale (plan 4246, review 9adfd7)', () => {
  withSuperpowersDirs(({ readyDir }) => {
    const archiveDir = join(dirname(readyDir), ARCHIVE_FOLDER);
    mkdirSync(archiveDir, { recursive: true });
    writeFileSync(
      join(archiveDir, '029-2026-05-21-landed-long-ago.md'),
      '# done\n\n**Status:** ✅ COMPLETED — test.\n',
    );
    writeFileSync(
      join(readyDir, '2670-Infra-waits.md'),
      cliPlanBody({}) + '\n**Blocked-by:** plan 029 (landing)\n',
    );
    const metas = readReadyMetas(readyDir, { source: 'tree' });
    assert.equal(metas[0].exclude, null, metas[0].excludeReason);
    assert.match(metas[0].staleBlockedBy, /plan 029 — all archived/);
  });
});

// Review round 3 (ca651e): the same, for the origin (at-ref) reader.
test('readReadyMetas (origin): a DATE-slugged shipped archive blocker makes the Blocked-by line stale (plan 4246, review ca651e)', () => {
  const r = makeOriginPair();
  try {
    writeFileSync(
      join(r.archiveDir, '029-2026-05-21-landed-long-ago.md'),
      '# done\n\n**Status:** ✅ COMPLETED — test.\n',
    );
    writeFileSync(
      join(r.readyDir, '2671-Infra-waits.md'),
      cliPlanBody({}) + '\n**Blocked-by:** plan 029 (landing)\n',
    );
    r.commitPush();
    const metas = readReadyMetas(r.readyDir, {
      source: 'origin',
      repoRoot: r.workDir,
      log: () => {},
    });
    assert.equal(metas[0].exclude, null, metas[0].excludeReason);
    assert.match(metas[0].staleBlockedBy, /plan 029 — all archived/);
  } finally {
    r.cleanup();
  }
});

// The same gate's second trigger path: members ARE in ready/ but every one is excluded by a gate
// ABOVE the batch gate, so again nothing reads 'batch'. The train must still be reported.
test('CLI --cloud: a batch whose members are ALL excluded before the batch gate is still reported', () => {
  withSuperpowersDirs(({ readyDir, batchesDir }) => {
    writeBatchMdFixture(batchesDir, 'batch-nocloud', { members: ['2600', '2601'] });
    writeFileSync(join(readyDir, '2600-Infra-a.md'), cliPlanBody({ cloud: 'false' }));
    writeFileSync(join(readyDir, '2601-Infra-b.md'), cliPlanBody({ cloud: 'false' }));
    const res = runQueueDrain(readyDir, ['--cloud']);
    assert.deepEqual(res.json.runnableBatches, []);
    assert.equal(res.json.skippedBatches.length, 1, JSON.stringify(res.json.skippedBatches));
    assert.deepEqual(res.json.skippedBatches[0].blockers, [
      { id: '2600', cause: 'cloud' },
      { id: '2601', cause: 'cloud' },
    ]);
  });
});

// The oracle hands the member stamps over so queue-drain local view need not re-read them
// (review finding 6). Pin the field so a future refactor cannot silently drop it and
// re-introduce the duplicated I/O.
test('CLI: a runnable batch carries memberCloudExec in member order', () => {
  withSuperpowersDirs(({ readyDir, batchesDir }) => {
    writeBatchMdFixture(batchesDir, 'batch-stamped', { members: ['2600', '2601'] });
    writeFileSync(join(readyDir, '2600-Infra-a.md'), cliPlanBody({ cloud: 'false' }));
    writeFileSync(join(readyDir, '2601-Infra-b.md'), cliPlanBody({}));
    const res = runQueueDrain(readyDir, []);
    assert.equal(res.json.runnableBatches.length, 1);
    assert.deepEqual(res.json.runnableBatches[0].memberCloudExec, ['false', 'unset']);
  });
});

test('CLI: runnableBatches is [] (never undefined) when no plan is batch-held at all', () => {
  withSuperpowersDirs(({ readyDir }) => {
    writeFileSync(join(readyDir, '2600-Infra-free.md'), cliPlanBody({}));
    const res = runQueueDrain(readyDir, []);
    assert.equal(res.code, 0, `expected exit 0; stderr=${res.stderr ?? ''}`);
    // Also the demand-gate's observable half: with nothing held, the roster walk is
    // skipped entirely (batchRoster stays null) and the field still renders as [].
    assert.deepEqual(res.json.runnableBatches, []);
  });
});

// --- plan 2556, operator ruling 2026-07-27 -----------------------------------
//
// (1) All-or-nothing per train, and a withheld train is SKIPPED WITH A LOGGED REASON —
//     never silently absent, or "no batch was runnable" and "a batch was withheld because
//     one member is not cloud-eligible HERE" become indistinguishable and a mixed train
//     rots instead of being routed to the lane that can take it.
// (2) A batch rides the priority of its BEST member: "the next eligible plan is
//     batch-held" means the train IS the next unit of work, not something to pass over.

test('selectEligible: a member excluded by a gate ABOVE the batch gate withholds the train AND logs why', () => {
  const r = selectEligible(
    [
      heldMeta({ id: 10, slug: 'batch-a' }),
      // In --cloud mode a member that is not cloud-eligible reads `cloud` here, never
      // `batch` — the cloud gate is chain position 1, the batch gate position 7.
      meta({ id: 11, exclude: 'cloud' }),
    ],
    { batchRoster: [rosterEntry('batch-a', [10, 11])] },
  );
  assert.deepEqual(r.runnableBatches, []);
  assert.equal(r.skippedBatches.length, 1);
  assert.equal(r.skippedBatches[0].slug, 'batch-a');
  assert.deepEqual(r.skippedBatches[0].blockers, [{ id: '11', cause: 'cloud' }]);
  assert.match(r.skippedBatches[0].reason, /11 \(cloud\)/);
  assert.match(r.skippedBatches[0].reason, /never claim a train partially/);
});

test('selectEligible: a roster member absent from the pool is logged as not-in-ready-pool', () => {
  const r = selectEligible([heldMeta({ id: 10, slug: 'batch-a' })], {
    batchRoster: [rosterEntry('batch-a', [10, 11])],
  });
  assert.deepEqual(r.skippedBatches[0].blockers, [{ id: '11', cause: 'not-in-ready-pool' }]);
});

test('selectEligible: a member blocked UNDER the hold is logged distinctly from one excluded above it', () => {
  const r = selectEligible(
    [
      heldMeta({ id: 10, slug: 'batch-a' }),
      heldMeta({ id: 11, slug: 'batch-a', otherwise: 'blocked' }),
    ],
    { batchRoster: [rosterEntry('batch-a', [10, 11])] },
  );
  assert.deepEqual(r.skippedBatches[0].blockers, [{ id: '11', cause: 'blocked-under-hold' }]);
});

test('selectEligible: a roster entry with no members is logged, never silently dropped', () => {
  const r = selectEligible([meta({ id: 9 })], {
    batchRoster: [rosterEntry('batch-empty', [])],
  });
  assert.equal(r.skippedBatches[0].slug, 'batch-empty');
  assert.match(r.skippedBatches[0].reason, /no members/);
});

// RULING 2. A high-priority member drags its whole train ahead of a batch of ordinary
// plans with lower ids — under the pre-ruling smallest-member-id sort the order was the
// exact opposite, which is what "not something to pass over" forbids.
test('selectEligible: a batch rides the priority of its BEST member, not its smallest id', () => {
  const hi = heldMeta({ id: 90, slug: 'batch-urgent' });
  hi.priorityTier = 'high';
  const r = selectEligible(
    [
      heldMeta({ id: 10, slug: 'batch-ordinary' }),
      heldMeta({ id: 11, slug: 'batch-ordinary' }),
      hi,
      heldMeta({ id: 91, slug: 'batch-urgent' }),
    ],
    {
      batchRoster: [rosterEntry('batch-ordinary', [10, 11]), rosterEntry('batch-urgent', [90, 91])],
    },
  );
  assert.deepEqual(
    r.runnableBatches.map((b) => b.slug),
    ['batch-urgent', 'batch-ordinary'],
  );
  assert.equal(r.runnableBatches[0].priority, true);
  assert.equal(r.runnableBatches[0].rankedBy.id, '90');
  assert.equal(r.runnableBatches[1].priority, false);
});

// The rank is the BEST member's, so one high-tier member is enough — the others do not dilute it.
test('selectEligible: rankedBy names the single best member of a mixed-priority train', () => {
  const hi = heldMeta({ id: 50, slug: 'batch-mixed-prio' });
  hi.priorityTier = 'high';
  const lo = heldMeta({ id: 51, slug: 'batch-mixed-prio' });
  lo.priorityTier = 'low';
  const r = selectEligible([hi, lo], {
    batchRoster: [rosterEntry('batch-mixed-prio', [50, 51])],
  });
  assert.equal(r.runnableBatches[0].rankedBy.id, '50');
  assert.equal(r.runnableBatches[0].priorityTier, 'high');
});

// The ranking handle must never leak into the JSON contract.
test('selectEligible: a runnableBatches entry exposes no internal _rank handle', () => {
  const r = selectEligible(
    [heldMeta({ id: 10, slug: 'batch-a' }), heldMeta({ id: 11, slug: 'batch-a' })],
    { batchRoster: [rosterEntry('batch-a', [10, 11])] },
  );
  assert.equal('_rank' in r.runnableBatches[0], false);
});

// ── plan 2313: cloudEnv: webkit — the DOM-only live-render rung ──────────────
// (between `full` and `browser` on the superset ladder: the acceptance needs a live
// browser-RENDERED page but consumes only DOM/HTML/anchors/http_status — WebKit
// satisfies it, and WebKit live egress WORKS in a Full-egress environment (the
// 2206/2269 production proof), so `--env full` admits it directly; there is no
// separate `--env webkit` CLI lane. Only the plain-cloud Trusted lane excludes it.)

test('parseDrainMeta cloudOnly: cloudEnv: webkit is excluded as webkit-env from the default (trusted) pool', () => {
  const m = parseDrainMeta(
    '2313-Infra-webkit-shape.md',
    planFm(['stage: specced', 'cloudExec: true', 'cloudEnv: webkit']),
    { cloudOnly: true },
  );
  assert.equal(m.cloudEnv, 'webkit');
  assert.equal(m.exclude, 'webkit-env');
  assert.match(m.excludeReason, /WebKit browser-render egress/);
});

test('parseDrainMeta cloudOnly+fullEnv: cloudEnv: webkit is ELIGIBLE — a Full-egress lane has WebKit live egress (the 2313 point)', () => {
  const m = parseDrainMeta(
    '2314-Infra-webkit-in-full.md',
    planFm(['stage: specced', 'cloudExec: true', 'cloudEnv: webkit']),
    { cloudOnly: true, lane: 'full' },
  );
  assert.equal(m.exclude, null);
});

test('parseDrainMeta cloudOnly+browserEnv: cloudEnv: webkit is ALSO eligible — browser is top of the superset ladder', () => {
  const m = parseDrainMeta(
    '2315-Infra-webkit-in-browser.md',
    planFm(['stage: specced', 'cloudExec: true', 'cloudEnv: webkit']),
    { cloudOnly: true, lane: 'browser' },
  );
  assert.equal(m.exclude, null);
});

test('parseDrainMeta cloudOnly+fullEnv: cloudEnv: browser stays excluded while webkit passes — the rungs stay distinct', () => {
  const mWebkit = parseDrainMeta(
    '2316-Infra-webkit.md',
    planFm(['stage: specced', 'cloudExec: true', 'cloudEnv: webkit']),
    { cloudOnly: true, lane: 'full' },
  );
  const mBrowser = parseDrainMeta(
    '2317-Infra-browser.md',
    planFm(['stage: specced', 'cloudExec: true', 'cloudEnv: browser']),
    { cloudOnly: true, lane: 'full' },
  );
  assert.equal(mWebkit.exclude, null);
  assert.equal(mBrowser.exclude, 'browser-env');
});

test('parseDrainMeta: cloudEnv: webkit is INERT without cloudOnly — a local drain reads the unchanged full pool', () => {
  const m = parseDrainMeta(
    '2318-Infra-local-webkit.md',
    planFm(['stage: specced', 'cloudExec: true', 'cloudEnv: webkit']),
    {},
  );
  assert.equal(m.exclude, null);
});

test('selectEligible: a pool excluded only by webkit-env routing → all_fable_or_stub (not all_blocked)', () => {
  const r = selectEligible([
    meta({ id: 20, exclude: 'webkit-env' }),
    meta({ id: 21, exclude: 'webkit-env' }),
  ]);
  assert.equal(r.reason, 'all_fable_or_stub');
});

test('CLI --cloud (default): excludes the cloudEnv: webkit plan as webkit-env, selects the trusted one', () => {
  withReadyDir((dir) => {
    writeFileSync(
      join(dir, '2040-Infra-webkit.md'),
      cliFableLaneBody({ execModel: 'claude', cloud: 'true', env: 'webkit' }),
    );
    writeFileSync(
      join(dir, '2041-Infra-trusted.md'),
      cliFableLaneBody({ execModel: 'claude', cloud: 'true' }),
    );
    const res = runQueueDrain(dir, ['--cloud']);
    assert.equal(res.code, 0, `expected exit 0; stderr=${res.stderr ?? ''}`);
    assert.equal(res.json.next.slug, '2041-Infra-trusted');
    assert.equal(res.json.eligible.length, 1);
    assert.equal(res.json.excluded[0].exclude, 'webkit-env');
  });
});

test('CLI --cloud --env full: admits webkit, full, AND trusted plans — still excludes browser', () => {
  withReadyDir((dir) => {
    writeFileSync(
      join(dir, '2042-Infra-webkit.md'),
      cliFableLaneBody({ execModel: 'claude', cloud: 'true', env: 'webkit' }),
    );
    writeFileSync(
      join(dir, '2043-Infra-full.md'),
      cliFableLaneBody({ execModel: 'claude', cloud: 'true', env: 'full' }),
    );
    writeFileSync(
      join(dir, '2044-Infra-trusted.md'),
      cliFableLaneBody({ execModel: 'claude', cloud: 'true' }),
    );
    writeFileSync(
      join(dir, '2045-Infra-browser.md'),
      cliFableLaneBody({ execModel: 'claude', cloud: 'true', env: 'browser' }),
    );
    const res = runQueueDrain(dir, ['--cloud', '--env', 'full']);
    assert.equal(res.code, 0, `expected exit 0; stderr=${res.stderr ?? ''}`);
    assert.equal(res.json.eligible.length, 3);
    const eligibleSlugs = res.json.eligible.map((e) => e.slug).sort();
    assert.deepEqual(eligibleSlugs, ['2042-Infra-webkit', '2043-Infra-full', '2044-Infra-trusted']);
    assert.equal(res.json.excluded.length, 1);
    assert.equal(res.json.excluded[0].exclude, 'browser-env');
  });
});

test('CLI --cloud --env browser: admits the webkit plan too — top rung of the ladder', () => {
  withReadyDir((dir) => {
    writeFileSync(
      join(dir, '2046-Infra-webkit.md'),
      cliFableLaneBody({ execModel: 'claude', cloud: 'true', env: 'webkit' }),
    );
    const res = runQueueDrain(dir, ['--cloud', '--env', 'browser']);
    assert.equal(res.code, 0, `expected exit 0; stderr=${res.stderr ?? ''}`);
    assert.equal(res.json.next.slug, '2046-Infra-webkit');
  });
});

test('CLI --env webkit is NOT a lane value — rejected like any unsupported --env (full admits the rung instead)', () => {
  withReadyDir((dir) => {
    writeFileSync(join(dir, '2047-Infra-x.md'), cliPlanBody({ cloud: 'true' }));
    const res = runQueueDrain(dir, ['--cloud', '--env', 'webkit']);
    assert.equal(res.code, 2, `expected exit 2; stderr=${res.stderr ?? ''}`);
    assert.match(res.stderr ?? '', /unsupported --env value/);
  });
});

// ───────────────── the cloudRepos axis (plan 2577) ─────────────────

// plan 3958: VALID_CLOUD_REPOS is read from THIS checkout's own coord.config.json — the public
// coord-kit ships a neutral config with no cloudRepos rows at all (cloud-repos-lib.mjs's own
// header comment: "a config-less repo therefore ships with no extra-repo registry at all"). The
// two tests below exercise real, checkout-specific registry data (vetapp's real key is
// 'hobby-main'), so an empty registry has nothing to validate against for that part — skip that
// part rather than fail, same posture as stamp-cloud-exec.test.mjs's equivalent tests.
const [FIRST_VALID_CLOUD_REPO_KEY] = VALID_CLOUD_REPOS;

test('parseDrainMeta (plan 2577): cloudRepos parses to a key list and NEVER gates', (t) => {
  if (!FIRST_VALID_CLOUD_REPO_KEY) {
    t.skip('this checkout configures no coord.config.json cloudRepos rows');
    return;
  }
  const key = FIRST_VALID_CLOUD_REPO_KEY;
  const m = parseDrainMeta('2531-Other-policy.md', planFm([`cloudRepos: ${key}`]), {
    validCloudRepoKeys: VALID_CLOUD_REPOS,
  });
  assert.deepEqual(m.cloudRepos, [key]);
  // Surfaced, not gated (decision D4): the oracle cannot see which secrets a drain
  // environment holds, so the capability check runs in the drain session at runtime.
  assert.equal(m.exclude, null);
});

test('parseDrainMeta (plan 2577): absent cloudRepos is an empty list, and an unknown key is DROPPED not thrown', (t) => {
  assert.deepEqual(
    parseDrainMeta('a.md', plan({ seed: 'NO' }), { validCloudRepoKeys: VALID_CLOUD_REPOS })
      .cloudRepos,
    [],
  );
  // Non-strict on the oracle side on purpose: one typo in one plan body must never take
  // the whole drain selection down (the stamp tool is the strict half that refuses it). Portable
  // regardless of the registry's contents — 'bogus-repo' is unknown in any registry, empty or not.
  assert.deepEqual(
    parseDrainMeta('b.md', planFm(['cloudRepos: bogus-repo']), {
      validCloudRepoKeys: VALID_CLOUD_REPOS,
    }).cloudRepos,
    [],
  );
  if (!FIRST_VALID_CLOUD_REPO_KEY) {
    t.skip(
      'this checkout configures no coord.config.json cloudRepos rows — cannot exercise the mixed known+unknown or case-folding cases',
    );
    return;
  }
  const key = FIRST_VALID_CLOUD_REPO_KEY;
  assert.deepEqual(
    parseDrainMeta('c.md', planFm([`cloudRepos: bogus-repo, ${key}`]), {
      validCloudRepoKeys: VALID_CLOUD_REPOS,
    }).cloudRepos,
    [key],
  );
  assert.deepEqual(
    parseDrainMeta('d.md', planFm([`cloudRepos: ${key.toUpperCase()}`]), {
      validCloudRepoKeys: VALID_CLOUD_REPOS,
    }).cloudRepos,
    [key],
  );
});

test('parseDrainMeta (plan 3962 P1): with no validCloudRepoKeys supplied, every token is dropped', () => {
  // The default ([]) — a core-destined parseDrainMeta carries no registry of its own; a direct
  // caller that supplies nothing gets the unconfigured-repo behaviour, not vetapp's real set.
  assert.deepEqual(parseDrainMeta('e.md', planFm(['cloudRepos: hobby-main'])).cloudRepos, []);
});

// --- plan 2863: the already-executed-on-origin gate ------------------------------------------
// Four independent cloud firings each executed plan 2855 end-to-end in ~70 minutes because nothing
// asked origin whether a branch for the slug already existed. These pin the gate that closes it.

test('planIdsFromRemoteHeads: extracts ids from BOTH execution-branch shapes, ignores everything else', () => {
  const out = [
    'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\trefs/heads/master',
    'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\trefs/heads/claude/drain-2855-FABLE-Coord-thing',
    'cccccccccccccccccccccccccccccccccccccccc\trefs/heads/worktree-2857-Infra-other-thing',
    'dddddddddddddddddddddddddddddddddddddddd\trefs/heads/backup/stale-local-master-2026',
    'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee\trefs/tags/v1',
    '',
  ].join('\n');
  const ids = planIdsFromRemoteHeads(out);
  assert.deepEqual([...ids.keys()].sort(), ['2855', '2857']);
  // plan 3111: the Map also carries the branch NAMES — what the adopt carve-out matches against.
  // plan 3767: and the sha (collapseSameShaBranches' discriminator).
  assert.deepEqual(ids.get('2855'), [
    {
      name: 'claude/drain-2855-FABLE-Coord-thing',
      sha: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      fresh: false,
      livenessUnknown: false,
      gateBlocked: false,
      status: null,
    },
  ]);
  assert.deepEqual(ids.get('2857'), [
    {
      name: 'worktree-2857-Infra-other-thing',
      sha: 'cccccccccccccccccccccccccccccccccccccccc',
      fresh: false,
      livenessUnknown: false,
      gateBlocked: false,
      status: null,
    },
  ]);
});

test('planIdsFromRemoteHeads: canonicalises ids so a zero-padded slug cannot miss its plan', () => {
  const ids = planIdsFromRemoteHeads(
    'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\trefs/heads/worktree-0912-X-padded',
  );
  assert.ok(ids.has(canonicalPlanId(912)), 'a 0912 branch must match plan 912');
});

test('planIdsFromRemoteHeads: a branch whose id prefix is too short is NOT a plan branch', () => {
  // `\d{3,}` — plan ids are 3+ digits, so `drain-12-…` is some other branch, never a plan execution.
  const ids = planIdsFromRemoteHeads(
    'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\trefs/heads/claude/drain-12-not-a-plan',
  );
  assert.equal(ids.size, 0);
});

test('parseExecutionHeads: keeps shas, de-dupes branch names, and ignores junk', () => {
  const fixture = [
    'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\trefs/heads/claude/drain-2855-X-one',
    'junk',
    '',
    'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\trefs/heads/worktree-2856-X-two',
    'cccccccccccccccccccccccccccccccccccccccc\trefs/tags/worktree-2857-X-tag',
    'dddddddddddddddddddddddddddddddddddddddd\trefs/heads/claude/drain-2855-X-one',
  ].join('\n');
  assert.deepEqual(parseExecutionHeads(fixture), [
    {
      sha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      name: 'claude/drain-2855-X-one',
      id: '2855',
    },
    {
      sha: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      name: 'worktree-2856-X-two',
      id: '2856',
    },
  ]);
});

// --- collapseSameShaBranches (plan 3767) --------------------------------------------------------
// N execution branches at ONE sha are one finished branch, not an unresolved rival: an override
// adopt's normalization push leaves its SOURCE branch on origin whenever the cloud sandbox proxy
// refuses the retirement delete (plan 3756), so a plan can carry e.g. a `claude/drain-<id>-…` AND
// a `worktree-<id>-…` at the IDENTICAL tip with nothing left to decide (the plan-3652 incident).

test('collapseSameShaBranches: a same-sha PAIR collapses to the worktree- name, the other as duplicate', () => {
  const list = [
    { name: 'claude/drain-3652-X', sha: 'abc123', fresh: false, gateBlocked: false, status: null },
    { name: 'worktree-3652-X', sha: 'abc123', fresh: false, gateBlocked: false, status: null },
  ];
  const { branches, duplicates } = collapseSameShaBranches(list);
  assert.deepEqual(branches, [list[1]], 'worktree- wins over claude/drain- among equal shas');
  assert.deepEqual(duplicates, [list[0]]);
});

test('collapseSameShaBranches: worktree- wins regardless of list order', () => {
  const list = [
    { name: 'worktree-3652-X', sha: 'abc123' },
    { name: 'claude/drain-3652-X', sha: 'abc123' },
  ];
  const { branches, duplicates } = collapseSameShaBranches(list);
  assert.deepEqual(branches, [list[0]]);
  assert.deepEqual(duplicates, [list[1]]);
});

test('collapseSameShaBranches: DIFFERENT shas are left UNCHANGED, no duplicates', () => {
  // plan 2855's genuine shape: three branches, three different tips — a human call, never
  // an unattended collapse.
  const list = [
    { name: 'claude/drain-2855-a', sha: 'aaa111' },
    { name: 'worktree-2855-b', sha: 'bbb222' },
  ];
  const r = collapseSameShaBranches(list);
  assert.deepEqual(r, { branches: list, duplicates: [] });
});

test("collapseSameShaBranches: a MISSING sha on ANY entry never collapses (today's behaviour, byte-for-byte)", () => {
  const list = [
    { name: 'claude/drain-3073-X', fresh: false, gateBlocked: false, status: null },
    { name: 'worktree-3073-X', fresh: false, gateBlocked: false, status: null },
  ];
  const r = collapseSameShaBranches(list);
  assert.deepEqual(r, { branches: list, duplicates: [] });
});

// gpt-review fix (plan 3767): a FRESH stake is a LIVE session, and two live sessions can
// legitimately sit at the same sha — a marker staked with `push origin origin/master:<branch>`
// carries the origin/master tip and NO commits of its own, so two rival stakes for one id are
// same-sha by construction while being exactly the "two sessions racing" case the ambiguity
// guard exists for. Same-sha means "one finished branch" only for DEAD heads; a fresh one is
// never folded away.
test('collapseSameShaBranches: a FRESH entry never collapses, even at an identical sha', () => {
  const list = [
    { name: 'claude/drain-3652-X', sha: 'abc123', fresh: true },
    { name: 'worktree-3652-X', sha: 'abc123', fresh: false },
  ];
  const r = collapseSameShaBranches(list);
  assert.deepEqual(r.branches, list, 'the list is returned UNCHANGED');
  assert.deepEqual(r.duplicates, []);
});

test('collapseSameShaBranches: two DEAD same-sha entries still collapse (fresh:false is not fresh)', () => {
  const list = [
    { name: 'claude/drain-3652-X', sha: 'abc123', fresh: false },
    { name: 'worktree-3652-X', sha: 'abc123', fresh: false },
  ];
  const r = collapseSameShaBranches(list);
  assert.deepEqual(
    r.branches.map((b) => b.name),
    ['worktree-3652-X'],
  );
  assert.deepEqual(
    r.duplicates.map((b) => b.name),
    ['claude/drain-3652-X'],
  );
});

test('selectEligible (plan 3767, 5741 S26): a FRESH same-sha pair is never collapsed — selected, the twin named as an alternative', () => {
  const onOriginIds = new Map([
    [
      '3652',
      [
        {
          name: 'claude/drain-3652-X',
          sha: 'abc123',
          fresh: true,
          livenessUnknown: false,
          gateBlocked: false,
          status: null,
        },
        { name: 'worktree-3652-X', sha: 'abc123', fresh: true, gateBlocked: false, status: null },
      ],
    ],
  ]);
  const r = selectEligible([meta({ id: 3652 })], { onOriginIds });
  assert.deepEqual(r.excluded, []);
  assert.equal(r.next.adoptBranch, 'worktree-3652-X');
  assert.deepEqual(
    r.next.adoptAlternatives,
    ['claude/drain-3652-X'],
    'a live stake is never folded away, so its twin stays visible as an alternative',
  );
});

test('collapseSameShaBranches: ONE entry with a sha is unchanged (nothing to collapse against)', () => {
  const list = [{ name: 'worktree-3073-X', sha: 'abc123' }];
  const r = collapseSameShaBranches(list);
  assert.deepEqual(r, { branches: list, duplicates: [] });
});

test('planIdsFromRemoteHeads: equals a hand fold of parseExecutionHeads on mixed input', () => {
  const fixture = [
    'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\trefs/heads/claude/drain-2855-X-one',
    'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\trefs/heads/worktree-2855-X-two',
    'cccccccccccccccccccccccccccccccccccccccc\trefs/heads/worktree-2856-X-three',
    'not an ls-remote line',
    '',
    'dddddddddddddddddddddddddddddddddddddddd\trefs/heads/worktree-2855-X-two',
  ].join('\n');
  const handFold = new Map();
  for (const { id, name, sha } of parseExecutionHeads(fixture)) {
    const branches = handFold.get(id);
    const head = {
      name,
      sha,
      fresh: false,
      livenessUnknown: false,
      gateBlocked: false,
      status: null,
    };
    if (branches) branches.push(head);
    else handFold.set(id, [head]);
  }
  assert.deepEqual(planIdsFromRemoteHeads(fixture), handFold);
});

test('selectEligible (plan 5741 S26): a candidate whose id is on origin is SELECTED with the branch to adopt', () => {
  const metas = [meta({ id: 2855 }), meta({ id: 2900 })];
  const r = selectEligible(metas, { onOriginIds: originMap({ 2855: 'worktree-2855-X-test' }) });
  assert.deepEqual(r.excluded, [], 'nothing is excluded for having a branch on origin');
  assert.equal(r.next.slug, '2855-X-test');
  assert.equal(r.next.adoptBranch, 'worktree-2855-X-test');
  assert.ok(!('adoptAlternatives' in r.next), 'one branch carries no alternatives');
  assert.ok(!('adoptStaleStamp' in r.next), 'no stamp carries no stale-stamp field');
  const clean = r.eligible.find((e) => e.slug === '2900-X-test');
  assert.ok(!('adoptBranch' in clean), 'a plan with no branch on origin adopts nothing');
});

test('selectEligible (plan 2863, 5741 S26): the adopt derivation does NOT mutate the caller metas (stays pure)', () => {
  const metas = [meta({ id: 2855 })];
  selectEligible(metas, { onOriginIds: originMap({ 2855: 'worktree-2855-X-test' }) });
  assert.equal(metas[0].exclude, null, 'the input meta must be untouched');
  assert.equal(metas[0].adoptBranch, null, 'the derived target lands on a copy only');
});

test('selectEligible (plan 2863): absent/empty id-set FAILS OPEN — nothing is excluded', () => {
  const metas = [meta({ id: 2855 })];
  // null = the ls-remote failed (or a non-cloud caller); empty = origin simply has no such branch.
  for (const onOriginIds of [null, undefined, new Map()]) {
    const r = selectEligible(metas, { onOriginIds });
    assert.equal(r.next.slug, '2855-X-test', `must stay eligible for ${onOriginIds}`);
    assert.deepEqual(r.excluded, []);
  }
});

test('selectEligible (plan 5741 S26): a pool whose every plan is on origin is fully selectable', () => {
  const r = selectEligible([meta({ id: 2855 }), meta({ id: 2858 })], {
    onOriginIds: originMap({ 2855: 'worktree-2855-X-test', 2858: 'worktree-2858-X-test' }),
  });
  assert.equal(r.reason, undefined, 'no nothing-runnable reason');
  assert.deepEqual(
    r.eligible.map((e) => [e.slug, e.adoptBranch]),
    [
      ['2855-X-test', 'worktree-2855-X-test'],
      ['2858-X-test', 'worktree-2858-X-test'],
    ],
  );
});

test('selectEligible (plan 5741 S26): an on-origin plan beside a stub is selected; the stub stays excluded', () => {
  const r = selectEligible([meta({ id: 2855 }), meta({ id: 2860, exclude: 'stub' })], {
    onOriginIds: originMap({ 2855: 'worktree-2855-X-test' }),
  });
  assert.equal(r.next.slug, '2855-X-test');
  assert.deepEqual(
    r.excluded.map((e) => e.exclude),
    ['stub'],
  );
});

test('selectEligible (plan 2863): the origin read never overrides an EXISTING exclusion', () => {
  // A plan already excluded for a stronger reason keeps that reason, and no adopt target is
  // derived for it — the derivation only ever touches plans that were otherwise runnable.
  const r = selectEligible([meta({ id: 2855, exclude: 'blocked' })], {
    onOriginIds: originMap({ 2855: 'worktree-2855-X-test' }),
  });
  assert.equal(r.excluded[0].exclude, 'blocked');
});

test('originExecutedPlanIds (plan 2863): reads origin ONCE and parses the id-set', () => {
  const calls = [];
  const ids = originExecutedPlanIds('/repo', {
    _exec: (cmd, args) => {
      calls.push([cmd, args]);
      return 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\trefs/heads/worktree-2861-X-y\n';
    },
    _deadSeed: () => ({ dead: false, ageMs: null, reason: 'carries-work' }),
    log: () => {},
  });
  assert.equal(calls.length, 1, 'ONE ls-remote per firing, never one per candidate');
  assert.deepEqual(calls[0][1], [
    '-C',
    '/repo',
    'ls-remote',
    '--heads',
    'origin',
    'refs/heads/claude/drain-*',
    'refs/heads/worktree-*',
    'refs/heads/claude/status/*',
  ]);
  assert.deepEqual([...ids.keys()], ['2861']);
  assert.deepEqual(ids.get('2861'), [
    {
      name: 'worktree-2861-X-y',
      sha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      fresh: false,
      livenessUnknown: false,
      gateBlocked: false,
      status: null,
    },
  ]);
});

test('originExecutedPlanIds (plan 6083): onlyPlanId judges only that plan heads, same answer for it', () => {
  const out =
    'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\trefs/heads/worktree-2861-X-y\n' +
    'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\trefs/heads/worktree-2862-X-z\n' +
    'cccccccccccccccccccccccccccccccccccccccc\trefs/heads/claude/drain-2861-X-y\n';
  const judged = [];
  const opts = {
    _exec: () => out,
    _deadSeed: (sha) => {
      judged.push(sha);
      return { dead: false, ageMs: null, reason: 'carries-work' };
    },
    log: () => {},
  };
  const all = originExecutedPlanIds('/repo', opts);
  judged.length = 0;
  const one = originExecutedPlanIds('/repo', { ...opts, onlyPlanId: '02861' });
  assert.deepEqual([...one.keys()], ['2861']);
  assert.deepEqual(one.get('2861'), all.get('2861'));
  assert.deepEqual(judged.sort(), [
    'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    'cccccccccccccccccccccccccccccccccccccccc',
  ]);
});

// plan 3619 adds `status-heartbeat` — a live drain publishing on the gate-exempt status channel.
// It is the STRONGEST of the three: the other two only fail to prove the session is gone, this one
// is the session actively saying it is alive and holding work it cannot push.
assert.deepEqual([...HANDS_OFF_VERDICT_REASONS].sort(), [
  'age-unknown',
  'fresh',
  'status-heartbeat',
]);

for (const reason of ['fresh', 'age-unknown', 'carries-work', 'git-error']) {
  test(`originExecutedPlanIds + selectEligible (plan 5741 S26): a ${reason} head is selected and adopted, never excluded`, () => {
    // Pre-R1 a fresh / age-unknown stake was excluded hands-off and a carries-work one was excluded
    // for adoption. Every run now claims first, so a live run's plan is not in ready/ at all; one
    // that IS in ready/ is handed out with the branch to adopt.
    const onOriginIds = originExecutedPlanIds('/repo', {
      _exec: () =>
        'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\trefs/heads/claude/drain-3583-Coord-live\n',
      _deadSeed: () => ({ dead: false, ageMs: reason === 'fresh' ? 2 * 60 * 1000 : null, reason }),
      log: () => {},
    });
    const result = selectEligible([meta({ id: 3583 })], { onOriginIds });
    assert.deepEqual(result.excluded, [], reason);
    assert.equal(result.next.adoptBranch, 'claude/drain-3583-Coord-live', reason);
  });
}

test('selectEligible (plan 5741 S26): mixed fresh and carrying branches adopt the worktree- branch, naming the other', () => {
  const fresh = 'claude/drain-3583-Coord-live';
  const work = 'worktree-3583-Coord-work';
  const result = selectEligible([meta({ id: 3583 })], {
    onOriginIds: originMap({
      3583: [
        { name: fresh, fresh: true },
        { name: work, fresh: false },
      ],
    }),
  });
  assert.deepEqual(result.excluded, []);
  assert.equal(result.next.adoptBranch, work);
  assert.deepEqual(result.next.adoptAlternatives, [fresh]);
});

test('originExecutedPlanIds (plan 2863): an ls-remote failure fails OPEN and warns LOUDLY', () => {
  const logs = [];
  const ids = originExecutedPlanIds('/repo', {
    _exec: () => {
      throw new Error('could not read from remote repository');
    },
    log: (m) => logs.push(m),
  });
  assert.equal(ids, null, 'null = gate off, never a brick-the-drain throw');
  assert.equal(logs.length, 1);
  assert.match(logs[0], /WARNING/);
  assert.match(logs[0], /gate is OFF/);
});

test('originExecutedPlanIds: the default dead-seed verdict receives the injected clock', () => {
  const clockValues = [];
  const ids = originExecutedPlanIds(repoRootFrom(SCRIPTS_DIR), {
    _exec: () => 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\trefs/heads/worktree-3517-Infra-clock\n',
    now: () => {
      clockValues.push(123);
      return 123;
    },
    log: () => {},
  });
  assert.deepEqual(
    clockValues,
    [123],
    'the default verdict wrapper must evaluate the injected now',
  );
  assert.deepEqual(ids.get('3517'), [
    {
      name: 'worktree-3517-Infra-clock',
      sha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      fresh: false,
      livenessUnknown: false,
      gateBlocked: false,
      status: null,
    },
  ]);
});

// plan 6155: 60 open heads cost two batched ancestry calls plus one age call per tip that IS on
// master, never one `merge-base` per head (47.6 s of 60 sequential calls on 2026-11-14).
test('originExecutedPlanIds (plan 6155): 60 heads take two batched ancestry calls, not 60', () => {
  const shas = Array.from({ length: 60 }, (_, i) => (i + 1).toString(16).padStart(40, '0'));
  const onMaster = new Set(shas.slice(0, 4)); // 4 of 60 dead seeds, as measured
  const calls = [];
  const oldCt = Math.floor((Date.parse('2026-11-14T00:00:00Z') - 7 * 3600 * 1000) / 1000);
  const _git = (_dir, args, opts) => {
    calls.push(args[0]);
    if (args[0] === 'cat-file') return shas.map((s) => `${s} commit`).join('\n');
    if (args[0] === 'rev-list') {
      assert.equal(opts.input.trim().split('\n').length, 60, 'ids go on stdin');
      return shas.filter((s) => !onMaster.has(s)).join('\n');
    }
    if (args[0] === 'log') return `${oldCt}\n`;
    throw new Error(`unexpected git ${args.join(' ')}`);
  };
  const logs = [];
  const ids = originExecutedPlanIds('/repo', {
    _exec: () => shas.map((s, i) => `${s}\trefs/heads/worktree-${4000 + i}-Infra-x`).join('\n'),
    _readStatuses: () => new Map(),
    _git,
    now: () => Date.parse('2026-11-14T00:00:00Z'),
    log: (l) => logs.push(l),
  });
  assert.equal(calls.filter((c) => c === 'merge-base').length, 0);
  assert.equal(calls.filter((c) => c === 'cat-file' || c === 'rev-list').length, 2);
  assert.equal(calls.filter((c) => c === 'log').length, 4, 'one age call per on-master tip');
  assert.equal(ids.size, 56);
  assert.equal(logs.filter((l) => /DEAD SEED/.test(l)).length, 4);
});

test('originExecutedPlanIds (plan 6155): a failed batch falls back to per-tip, never to dead', () => {
  const sha = 'a'.repeat(40);
  const calls = [];
  const logs = [];
  const ids = originExecutedPlanIds('/repo', {
    _exec: () => `${sha}\trefs/heads/worktree-4100-Infra-x\n`,
    _readStatuses: () => new Map(),
    _git: (_dir, args) => {
      calls.push(args[0]);
      if (args[0] === 'cat-file') throw new Error('cat-file died');
      if (args[0] === 'merge-base') throw new Error('exit 1'); // carries work
      throw new Error(`unexpected git ${args.join(' ')}`);
    },
    log: (l) => logs.push(l),
  });
  assert.deepEqual(calls, ['cat-file', 'merge-base']);
  assert.equal(ids.get('4100')[0].name, 'worktree-4100-Infra-x', 'the head survives');
  assert.match(logs[0], /batched ancestry check failed/);
});

test('originExecutedPlanIds: drops a dead seed and logs its exact cleanup line once', () => {
  const logs = [];
  const ids = originExecutedPlanIds('/repo', {
    _exec: () => 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\trefs/heads/worktree-3517-Infra-dead\n',
    _deadSeed: () => ({ dead: true, ageMs: 7 * 60 * 60 * 1000, reason: 'dead' }),
    now: () => 123,
    log: (line) => logs.push(line),
  });
  assert.ok(ids instanceof Map);
  assert.equal(ids.has('3517'), false);
  assert.deepEqual(logs, [
    'queue-drain: ignoring DEAD SEED worktree-3517-Infra-dead (no commits of its own, staked ≥7h ago) — delete it: git push origin --delete worktree-3517-Infra-dead',
  ]);
});

test('originExecutedPlanIds: memoizes a shared dead-seed sha but logs every branch', () => {
  const logs = [];
  const seen = [];
  const sha = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const ids = originExecutedPlanIds('/repo', {
    _exec: () =>
      [
        `${sha}\trefs/heads/claude/drain-3517-Infra-dead-a`,
        `${sha}\trefs/heads/claude/drain-3518-Infra-dead-b`,
      ].join('\n'),
    _deadSeed: (seenSha) => {
      seen.push(seenSha);
      return { dead: true, ageMs: 7 * 60 * 60 * 1000, reason: 'dead' };
    },
    log: (line) => logs.push(line),
  });
  assert.equal(ids.size, 0);
  assert.deepEqual(seen, [sha]);
  assert.equal(logs.length, 2);
  assert.match(logs[0], /claude\/drain-3517-Infra-dead-a/);
  assert.match(logs[1], /claude\/drain-3518-Infra-dead-b/);
});

for (const reason of ['carries-work', 'fresh', 'age-unknown', 'git-error']) {
  test(`originExecutedPlanIds: keeps a non-dead ${reason} head`, () => {
    const ids = originExecutedPlanIds('/repo', {
      _exec: () =>
        'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\trefs/heads/claude/drain-3517-Infra-live\n',
      _deadSeed: () => ({ dead: false, ageMs: reason === 'fresh' ? 1 : null, reason }),
      now: () => 123,
      log: () => {},
    });
    assert.deepEqual(ids.get('3517'), [
      {
        name: 'claude/drain-3517-Infra-live',
        sha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        fresh: HANDS_OFF_VERDICT_REASONS.has(reason),
        // plan 3767 r2: the "could not tell" axis, orthogonal to hands-off — `git-error` is
        // the one reason here that means the probe failed rather than that the head is done.
        livenessUnknown: UNKNOWN_LIVENESS_VERDICT_REASONS.has(reason),
        gateBlocked: false,
        status: null,
      },
    ]);
  });
}

test('originExecutedPlanIds: a verdict throw keeps its head and continues processing others', () => {
  const seen = [];
  const ids = originExecutedPlanIds('/repo', {
    _exec: () =>
      [
        'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\trefs/heads/worktree-3517-Infra-throws',
        'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\trefs/heads/worktree-3518-Infra-dead',
        'cccccccccccccccccccccccccccccccccccccccc\trefs/heads/worktree-3519-Infra-real',
      ].join('\n'),
    _deadSeed: (sha) => {
      seen.push(sha);
      if (sha.startsWith('a')) throw new Error('predicate failed');
      return { dead: sha.startsWith('b'), ageMs: 8 * 60 * 60 * 1000 };
    },
    now: () => 123,
    log: () => {},
  });
  assert.ok(ids instanceof Map, 'only ls-remote failure may return null');
  assert.deepEqual([...ids.keys()], ['3517', '3519']);
  assert.equal(seen.length, 3, 'a thrown verdict does not abort later heads');
});

test('originExecutedPlanIds + selectEligible: all-dead branches make the plan eligible', () => {
  const onOriginIds = originExecutedPlanIds('/repo', {
    _exec: () => 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\trefs/heads/worktree-3517-Infra-dead\n',
    _deadSeed: () => ({ dead: true, ageMs: 6 * 60 * 60 * 1000 }),
    now: () => 123,
    log: () => {},
  });
  const result = selectEligible([meta({ id: 3517 })], { onOriginIds });
  assert.equal(result.next.slug, '3517-X-test');
});

test('originExecutedPlanIds + selectEligible: dead+real adopts the real branch with no alternatives', () => {
  const real = 'worktree-3517-Infra-real';
  const onOriginIds = originExecutedPlanIds('/repo', {
    _exec: () =>
      [
        'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\trefs/heads/claude/drain-3517-Infra-dead',
        `bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\trefs/heads/${real}`,
      ].join('\n'),
    _deadSeed: (sha) => ({ dead: sha.startsWith('a'), ageMs: 7 * 60 * 60 * 1000 }),
    now: () => 123,
    log: () => {},
  });
  const result = selectEligible([meta({ id: 3517 })], { onOriginIds });
  assert.deepEqual(result.excluded, []);
  assert.equal(result.next.adoptBranch, real);
  assert.ok(!('adoptAlternatives' in result.next), 'the dropped dead seed is not an alternative');
  assert.deepEqual(onOriginIds.get('3517'), [
    {
      name: real,
      sha: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      fresh: false,
      livenessUnknown: false,
      gateBlocked: false,
      status: null,
    },
  ]);
});

test('originExecutedPlanIds + selectEligible: a stamp adopts the surviving real branch', () => {
  const real = 'worktree-3517-Infra-real';
  const onOriginIds = originExecutedPlanIds('/repo', {
    _exec: () =>
      [
        'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\trefs/heads/claude/drain-3517-Infra-dead',
        `bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\trefs/heads/${real}`,
      ].join('\n'),
    _deadSeed: (sha) => ({ dead: sha.startsWith('a'), ageMs: 7 * 60 * 60 * 1000 }),
    now: () => 123,
    log: () => {},
  });
  const result = selectEligible([meta({ id: 3517, adoptBranch: real })], { onOriginIds });
  assert.equal(result.next.adoptBranch, real);
  assert.deepEqual(result.excluded, []);
});

test('originExecutedPlanIds: emits exactly one log line for each dropped head', () => {
  const logs = [];
  originExecutedPlanIds('/repo', {
    _exec: () =>
      [
        'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\trefs/heads/worktree-3517-Infra-dead',
        'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\trefs/heads/worktree-3518-Infra-dead',
      ].join('\n'),
    _deadSeed: () => ({ dead: true, ageMs: 9 * 60 * 60 * 1000 }),
    now: () => 123,
    log: (line) => logs.push(line),
  });
  assert.equal(logs.length, 2);
  assert.equal(logs.filter((line) => line.includes('worktree-3517-Infra-dead')).length, 1);
  assert.equal(logs.filter((line) => line.includes('worktree-3518-Infra-dead')).length, 1);
});

// --- plan 2863 review round 1 -----------------------------------------------------------------

test('planIdsFromRemoteHeads: a LEGACY date-prefixed branch never poisons the id-set', () => {
  // The bug this pins: `\d{3,}` alone matches `worktree-2026-05-17-vetpris-…` and adds id 2026 —
  // while `parseDrainMeta` gives those legacy date-slugged plans id Infinity. The two sides disagree,
  // and `docs/superpowers/plans/archive/2026-FABLE-Price-…` is a REAL plan whose id is 2026, so one
  // unrelated date-slugged branch would have withheld it from every cloud firing.
  const ids = planIdsFromRemoteHeads(
    [
      'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\trefs/heads/worktree-2026-05-17-vetpris-retry',
      'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\trefs/heads/claude/drain-2026-05-23-record-split',
    ].join('\n'),
  );
  assert.equal(ids.size, 0, 'a date-slugged branch carries no plan id');
});

test('planIdsFromRemoteHeads: a REAL id followed by a letter still matches, bare or suffixed', () => {
  const ids = planIdsFromRemoteHeads(
    [
      'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\trefs/heads/claude/drain-2858',
      'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\trefs/heads/worktree-2026-FABLE-Price-leak',
      'cccccccccccccccccccccccccccccccccccccccc\trefs/heads/claude/drain-2861-phase-c',
    ].join('\n'),
  );
  assert.deepEqual([...ids.keys()].sort(), ['2026', '2858', '2861']);
});

test('planIdsFromRemoteHeads: a batch worktree branch is not a single-plan marker', () => {
  // `worktree-batch-<date>-<slug>` starts with letters, so it can never be read as a plan id — the
  // documented bound (batch trains are outside this gate) rather than a silent mis-parse.
  const ids = planIdsFromRemoteHeads(
    'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\trefs/heads/worktree-batch-2026-07-27-gt-pill-parity',
  );
  assert.equal(ids.size, 0);
});

test('originExecutedPlanIds: asks origin for ONLY the two execution namespaces', () => {
  let args;
  originExecutedPlanIds('/repo', {
    _exec: (_cmd, a) => {
      args = a;
      return '';
    },
    _deadSeed: () => ({ dead: false, ageMs: null, reason: 'carries-work' }),
    log: () => {},
  });
  assert.ok(args.includes('refs/heads/claude/drain-*'), 'scopes the drain namespace');
  assert.ok(args.includes('refs/heads/worktree-*'), 'scopes the worktree namespace');
});

// --- plan 3111: the adopt carve-out ------------------------------------------------------------
// The plan-2863 gate above could not tell a LIVE rival's branch from a DEAD predecessor's HAND-OFF
// and excluded both, so a cap-killed cloud session's plan — deliberately re-filed to ready/ with its
// branch preserved and its body saying CONTINUE IT — was invisible to every cloud drain forever,
// while its exclusion reason told the reader to "adopt it". The only possible adopter WAS the drain
// the gate had just withheld it from (measured live on 3073/3084/3092). Plan 5741 R1 / S26 then
// removed the exclusion outright: every plan with a branch on origin is selected with an adopt
// target (stamp, else the worktree- branch, else the first), and these pin that rule.

test('planIdsFromRemoteHeads (plan 3111): TWO branches for one id are both carried, in order', () => {
  const ids = planIdsFromRemoteHeads(
    [
      'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\trefs/heads/claude/drain-2855-X-test',
      'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\trefs/heads/worktree-2855-X-test',
    ].join('\n'),
  );
  assert.deepEqual(ids.get('2855'), [
    {
      name: 'claude/drain-2855-X-test',
      sha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      fresh: false,
      livenessUnknown: false,
      gateBlocked: false,
      status: null,
    },
    {
      name: 'worktree-2855-X-test',
      sha: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      fresh: false,
      livenessUnknown: false,
      gateBlocked: false,
      status: null,
    },
  ]);
});

test('planIdsFromRemoteHeads (plan 3111): a repeated branch name is de-duped', () => {
  // The branch COUNT is a decision input (>1 ⇒ `adoptAlternatives`), so a duplicate line must
  // not manufacture an alternative out of one branch.
  const line = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\trefs/heads/worktree-2855-X-test';
  const ids = planIdsFromRemoteHeads([line, line].join('\n'));
  assert.deepEqual(ids.get('2855'), [
    {
      name: 'worktree-2855-X-test',
      sha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      fresh: false,
      livenessUnknown: false,
      gateBlocked: false,
      status: null,
    },
  ]);
});

test('selectEligible (plan 3111): a stamp matching origin SELECTS the plan and carries the branch', () => {
  const r = selectEligible([meta({ id: 3073, adoptBranch: 'worktree-3073-App-no-prices' })], {
    onOriginIds: originMap({ 3073: 'worktree-3073-App-no-prices' }),
  });
  assert.equal(r.reason, undefined, 'the deadlock is gone: the plan is runnable');
  assert.equal(r.next.slug, '3073-X-test');
  assert.equal(
    r.next.adoptBranch,
    'worktree-3073-App-no-prices',
    'the payload must name the branch to continue, or the taker cuts a fresh one and redoes the work',
  );
  assert.deepEqual(r.excluded, []);
});

test('selectEligible (plan 5741 S26): an UNSTAMPED plan on origin is selected with the derived branch', () => {
  const r = selectEligible([meta({ id: 3073 })], {
    onOriginIds: originMap({ 3073: 'worktree-3073-App-no-prices' }),
  });
  assert.equal(r.reason, undefined);
  assert.deepEqual(r.excluded, []);
  assert.equal(r.next.adoptBranch, 'worktree-3073-App-no-prices');
  assert.ok(!('adoptStaleStamp' in r.next));
});

test('selectEligible (plan 3111): a stamp naming a branch origin no longer carries is INERT', () => {
  // The branch landed and was torn down, so the id is not in the map at all: no exclusion fires and
  // the plan is picked normally. Asserted explicitly so a future refactor cannot turn an inert
  // stamp into an exclusion (which would deadlock the plan the other way round).
  const r = selectEligible([meta({ id: 3073, adoptBranch: 'worktree-3073-App-no-prices' })], {
    onOriginIds: originMap({ 2999: 'worktree-2999-X-other' }),
  });
  assert.equal(r.next.slug, '3073-X-test');
  assert.deepEqual(r.excluded, []);
});

test('selectEligible (plan 5741 S26 rule 1): a stamp plus a SECOND branch adopts the stamp, naming the other', () => {
  const branches = ['worktree-3073-App-no-prices', 'claude/drain-3073-App-no-prices'];
  const r = selectEligible([meta({ id: 3073, adoptBranch: 'claude/drain-3073-App-no-prices' })], {
    onOriginIds: originMap({ 3073: branches }),
  });
  assert.deepEqual(r.excluded, []);
  assert.equal(
    r.next.adoptBranch,
    'claude/drain-3073-App-no-prices',
    'the stamp outranks the worktree- rule',
  );
  assert.deepEqual(r.next.adoptAlternatives, ['worktree-3073-App-no-prices']);
  assert.ok(!('adoptStaleStamp' in r.next), 'the stamp matched, so it is not stale');
});

// --- selectEligible: same-sha collapse vs. genuine divergence (plan 3767) ------------------------
// The 3652 fixture (T5's live incident): a `claude/drain-3652-…` and a `worktree-3652-…` at the
// IDENTICAL tip. The 2855 fixture (plan 3111's original motivating case): branches at different
// tips — never collapsed, so the ones not adopted are named as `adoptAlternatives` (plan 5741 S26).

test('selectEligible (plan 3767): the 3652 fixture — a same-sha pair, stamped on the worktree- name, SELECTS', () => {
  const onOriginIds = new Map([
    [
      '3652',
      [
        {
          name: 'claude/drain-3652-X',
          sha: 'abc123',
          fresh: false,
          livenessUnknown: false,
          gateBlocked: false,
          status: null,
        },
        { name: 'worktree-3652-X', sha: 'abc123', fresh: false, gateBlocked: false, status: null },
      ],
    ],
  ]);
  const r = selectEligible([meta({ id: 3652, adoptBranch: 'worktree-3652-X' })], { onOriginIds });
  assert.equal(r.reason, undefined, 'the deadlock is gone: the plan is runnable');
  assert.deepEqual(r.excluded, []);
  assert.equal(r.next.adoptBranch, 'worktree-3652-X', 'the payload names the branch to continue');
});

test('selectEligible (plan 3767): the 3652 fixture stamped on the RETIRED (claude/drain-) name still SELECTS', () => {
  // T1's retire delete is refused inside a cloud sandbox (plan 3756), so the branch a prior
  // stamp names can be exactly the one the collapse just folded away — a match against
  // EITHER name in the same-sha set must count, never force a re-stamp onto the preferred one.
  const onOriginIds = new Map([
    [
      '3652',
      [
        {
          name: 'claude/drain-3652-X',
          sha: 'abc123',
          fresh: false,
          livenessUnknown: false,
          gateBlocked: false,
          status: null,
        },
        { name: 'worktree-3652-X', sha: 'abc123', fresh: false, gateBlocked: false, status: null },
      ],
    ],
  ]);
  const r = selectEligible([meta({ id: 3652, adoptBranch: 'claude/drain-3652-X' })], {
    onOriginIds,
  });
  assert.equal(r.reason, undefined);
  assert.deepEqual(r.excluded, []);
  assert.equal(
    r.next.adoptBranch,
    'claude/drain-3652-X',
    'the stamp is carried through UNCHANGED — never rewritten to the preferred name',
  );
});

test('selectEligible (plan 3767, 5741 S26): the SAME 3652 fixture, UNSTAMPED, adopts the collapsed worktree- branch with no alternatives', () => {
  const onOriginIds = new Map([
    [
      '3652',
      [
        {
          name: 'claude/drain-3652-X',
          sha: 'abc123',
          fresh: false,
          livenessUnknown: false,
          gateBlocked: false,
          status: null,
        },
        { name: 'worktree-3652-X', sha: 'abc123', fresh: false, gateBlocked: false, status: null },
      ],
    ],
  ]);
  const r = selectEligible([meta({ id: 3652 })], { onOriginIds });
  assert.deepEqual(r.excluded, []);
  assert.equal(r.next.adoptBranch, 'worktree-3652-X');
  assert.ok(
    !('adoptAlternatives' in r.next),
    'a same-tip duplicate is one branch, not an alternative',
  );
});

test('selectEligible (plan 3767, 5741 S26): the 2855 fixture — DIVERGENT shas, stamped, adopt the stamp and name the other', () => {
  const onOriginIds = new Map([
    [
      '2855',
      [
        {
          name: 'claude/drain-2855-vocabulary',
          sha: 'c3684afbf',
          fresh: false,
          livenessUnknown: false,
          gateBlocked: false,
          status: null,
        },
        {
          name: 'worktree-2855-across-persistence-boundaries',
          sha: '2a42e1435',
          fresh: false,
          livenessUnknown: false,
          gateBlocked: false,
          status: null,
        },
      ],
    ],
  ]);
  const r = selectEligible(
    [meta({ id: 2855, adoptBranch: 'worktree-2855-across-persistence-boundaries' })],
    { onOriginIds },
  );
  assert.deepEqual(r.excluded, []);
  assert.equal(r.next.adoptBranch, 'worktree-2855-across-persistence-boundaries');
  assert.deepEqual(r.next.adoptAlternatives, ['claude/drain-2855-vocabulary']);
});

test('selectEligible (plan 3767, 5741 S26 rule 2): DIFFERENT shas on an UNSTAMPED id adopt the worktree- branch', () => {
  const onOriginIds = new Map([
    [
      '2855',
      [
        {
          name: 'claude/drain-2855-a',
          sha: 'aaa111',
          fresh: false,
          livenessUnknown: false,
          gateBlocked: false,
          status: null,
        },
        { name: 'worktree-2855-b', sha: 'bbb222', fresh: false, gateBlocked: false, status: null },
      ],
    ],
  ]);
  const r = selectEligible([meta({ id: 2855 })], { onOriginIds });
  assert.deepEqual(r.excluded, []);
  assert.equal(r.next.adoptBranch, 'worktree-2855-b', 'worktree- beats an earlier claude/drain-');
  assert.deepEqual(r.next.adoptAlternatives, ['claude/drain-2855-a']);
});

test('selectEligible (plan 5741 S26): a STALE stamp (origin carries a different branch) is replaced and reported', () => {
  const r = selectEligible([meta({ id: 3073, adoptBranch: 'worktree-3073-old-attempt' })], {
    onOriginIds: originMap({ 3073: 'claude/drain-3073-fresh-rival' }),
  });
  assert.deepEqual(r.excluded, []);
  assert.equal(r.next.adoptBranch, 'claude/drain-3073-fresh-rival', 'the derived target wins');
  assert.equal(r.next.adoptStaleStamp, 'worktree-3073-old-attempt', 'the stale stamp is named');
  assert.ok(!('adoptAlternatives' in r.next));
});

test('selectEligible (plan 5741 S26): a stale stamp with SEVERAL branches on origin falls to rule 2 and names the rest', () => {
  const r = selectEligible([meta({ id: 3073, adoptBranch: 'worktree-3073-old-attempt' })], {
    onOriginIds: originMap({
      3073: ['claude/drain-3073-a', 'worktree-3073-b', 'claude/drain-3073-c'],
    }),
  });
  assert.equal(r.next.adoptBranch, 'worktree-3073-b');
  assert.equal(r.next.adoptStaleStamp, 'worktree-3073-old-attempt');
  assert.deepEqual(r.next.adoptAlternatives, ['claude/drain-3073-a', 'claude/drain-3073-c']);
});

test('selectEligible (plan 5741 S26 rule 3): no worktree- branch on origin adopts the FIRST branch in list order', () => {
  const r = selectEligible([meta({ id: 3073 })], {
    onOriginIds: originMap({ 3073: ['claude/drain-3073-first', 'claude/drain-3073-second'] }),
  });
  assert.equal(r.next.adoptBranch, 'claude/drain-3073-first');
  assert.deepEqual(r.next.adoptAlternatives, ['claude/drain-3073-second']);
});

test('selectEligible (plan 5741 S26 rule 2): among several worktree- branches the FIRST in list order wins', () => {
  const r = selectEligible([meta({ id: 3073 })], {
    onOriginIds: originMap({
      3073: ['claude/drain-3073-a', 'worktree-3073-first', 'worktree-3073-second'],
    }),
  });
  assert.equal(r.next.adoptBranch, 'worktree-3073-first');
  assert.deepEqual(r.next.adoptAlternatives, ['claude/drain-3073-a', 'worktree-3073-second']);
});

test('selectEligible (plan 5741 S26): an unreadable origin (null) derives nothing — the stamp passes through untouched', () => {
  const r = selectEligible([meta({ id: 3073, adoptBranch: 'worktree-3073-old-attempt' })], {
    onOriginIds: null,
  });
  assert.equal(r.next.adoptBranch, 'worktree-3073-old-attempt');
  assert.ok(!('adoptStaleStamp' in r.next));
  assert.ok(!('adoptAlternatives' in r.next));
});

test('selectEligible (plan 3111): the carve-out does NOT resurrect a plan excluded for another reason', () => {
  const r = selectEligible(
    [meta({ id: 3073, adoptBranch: 'worktree-3073-X', exclude: 'blocked' })],
    { onOriginIds: originMap({ 3073: 'worktree-3073-X' }) },
  );
  assert.equal(r.excluded[0].exclude, 'blocked');
  assert.equal(r.next, undefined);
});

test('toItem (plan 3111): adoptBranch is absent from the payload when the plan carries no stamp', () => {
  const r = selectEligible([meta({ id: 3073 })], { onOriginIds: null });
  assert.ok(!('adoptBranch' in r.next), 'an optional field must not appear as null on every plan');
});

// plan 3461 round 3: `toItem()` used to default a missing `m.lane` to 'sonnet' as "defense in
// depth". That default was backwards — a real `parseDrainMeta` output always carries a non-null
// lane by construction (an unresolvable execModel excludes the plan before it ever becomes a
// candidate), so a candidate reaching `toItem()` with no lane means the invariant itself broke,
// not that this plan happens to be an ordinary sonnet plan. Silently stamping 'sonnet' there
// would misroute a non-sonnet plan to the wrong worker tier — exactly the failure class round 2
// closed system-wide — so the fallback is now a loud throw instead.
test('toItem (plan 3461 round 3): a candidate with no resolved lane throws, never defaults to sonnet', () => {
  assert.throws(
    () => selectEligible([meta({ id: 9100, lane: null })]),
    /invariant violated.*9100-X-test.*unrecognized lane/s,
  );
});

// plan 3461 round 4 (review finding): round 3's guard only checked TRUTHINESS (`!m.lane`), so a
// garbage string — a typo like 'sonnett', or any value that isn't a real lane — sailed straight
// through as if it had been resolved, reaching every consumer as a "real" lane. The guard must
// check RECOGNITION (membership in EXEC_LANE_TABLE), not mere presence.
test('toItem (plan 3461 round 4): a candidate with an unrecognized lane STRING throws, never passes through as real', () => {
  assert.throws(
    () => selectEligible([meta({ id: 9102, lane: 'sonnett' })]),
    /invariant violated.*9102-X-test.*unrecognized lane.*"sonnett"/s,
  );
});

// plan 3461 round 5 (finding 186aba, CONFIRMED): round 4's guard checked membership via
// `Object.prototype.hasOwnProperty.call(EXEC_LANE_TABLE, m.lane)` alone, which COERCES its
// second argument to a property key before the lookup — so a non-string `m.lane` whose
// `toString()` resolves to a real lane name sails through as if it were a genuine string lane.
// It then reaches `queue-drain local view` as an object, which does not satisfy that module's
// own `typeof e.lane === 'string'` check and falls back to the requested POOL label instead —
// silently dispatching a sol plan to a Sonnet or Fable worker. `typeof m.lane === 'string'` must
// be checked explicitly; membership alone is not enough.
test('toItem (plan 3461 round 5): a non-string lane that coerces to a real lane name still throws', () => {
  const fakeLane = { toString: () => 'sol' };
  assert.throws(
    () => selectEligible([meta({ id: 9103, lane: fakeLane })]),
    /invariant violated.*9103-X-test.*unrecognized lane.*typeof object/s,
  );
});

test("toItem (plan 3461 round 3): the plan's OWN lane is carried through unchanged, not re-defaulted", () => {
  const r = selectEligible([meta({ id: 9101, lane: 'sol' })]);
  assert.equal(r.next.lane, 'sol', 'a non-claude lane must survive toItem() unchanged');
  assert.equal(r.eligible[0].lane, 'sol');
});

// plan 4551: toItem() accepts only CANONICAL lanes — parseDrainMeta resolves a legacy `sonnet` /
// `fable` stamp to 'claude' before a meta reaches it, so a raw legacy name there is a broken
// invariant, never a lane.
test('toItem (plan 4551): a raw legacy lane name reaching toItem() throws — metas carry the canonical lane', () => {
  for (const legacy of ['sonnet', 'fable']) {
    assert.throws(
      () => selectEligible([meta({ id: 9104, lane: legacy })]),
      /invariant violated.*9104-X-test.*unrecognized lane/s,
    );
  }
});

test('toItem (plan 4551): a claude-lane meta WITHOUT a dispatch verdict throws rather than guessing one', () => {
  assert.throws(
    () => selectEligible([meta({ id: 9105, lane: 'claude', dispatch: null })]),
    /invariant violated.*9105-X-test.*without a dispatch verdict/s,
  );
});

test('toItem (plan 4551): a claude-lane item carries the dispatch verdict as { mode, reason }', () => {
  const dispatch = { mode: 'whole-plan-worker', reason: 'r' };
  const r = selectEligible([meta({ id: 9106, dispatch })]);
  assert.deepEqual(r.next.dispatch, dispatch);
});

// plan 3960 review fix (findings 3/5): listReadyBlobsFromOrigin used to run `git ls-tree`
// against the LITERAL `docs/superpowers/plans/ready` regardless of a configured `lanes.ready`
// rename — so origin-mode scanning could find no plans at all under a renamed lane, reporting an
// empty queue despite plans existing there. Proven with a REAL isolated repo whose
// coord.config.json renames the lane, a fresh module graph (module-scope READY_FOLDER is resolved
// once at import) — `_exec` is still faked so the test proves the ARGV construction without a real
// git object store.
test('listReadyBlobsFromOrigin: a configured lanes.ready rename reaches the origin git ls-tree scan (findings 3/5)', () => {
  const repo = makeIsolatedRepo({
    prefix: 'qdrain-ready-lane',
    startFolder: 'queue',
    basename: '9500-Other-renamed-lane.md',
    body: plan({ extra: '> 💰 **Cost forecast:** $0' }),
  });
  try {
    writeFileSync(
      join(repo.dir, 'coord.config.json'),
      JSON.stringify({ lanes: { ready: 'queue' } }),
    );
    // plan 3816 fix round precedent: import the module by a STRING LITERAL, never via
    // `process.argv[1]` — queue-drain.mjs carries a CLI entry guard
    // (`import.meta.url === pathToFileURL(process.argv[1]).href`) that fires its own real
    // `main()` origin scan the instant a positional arg equals ITS OWN path, which is exactly
    // what passing the module path as an extra argv entry would do.
    const probe = spawnSync(
      process.execPath,
      [
        '-e',
        [
          `import(${JSON.stringify(pathToFileURL(repo.toolPath('queue-drain.mjs')).href)}).then((m) => {`,
          '  let captured = null;',
          "  m.listReadyBlobsFromOrigin('/fake-repo', 'deadbeef', {",
          '    _exec: (cmd, args) => { captured = args; return ""; },',
          '  });',
          '  process.stdout.write(JSON.stringify({ args: captured }));',
          '});',
        ].join('\n'),
      ],
      { cwd: repo.dir, encoding: 'utf8' },
    );
    assert.equal(probe.status, 0, probe.stderr);
    const { args } = JSON.parse(probe.stdout.trim());
    assert.deepEqual(
      args.slice(-2),
      ['--', 'docs/superpowers/plans/queue'],
      `origin scan must target the CONFIGURED ready folder, not the literal "ready" — got ${JSON.stringify(args)}`,
    );
  } finally {
    repo.cleanup();
  }
});

// plan 3960 review fix (findings 4/17): `toItem()`'s emitted `path` and batch close-out's
// `memberPaths` used to hardcode `docs/superpowers/plans/ready/...` even after the origin scan
// above started honouring `lanes.ready` — so origin mode could find plans under a renamed lane
// while still handing the driver a path under the OLD, nonexistent one, which
// queue-drain local view's `exists(e.path)` check then drops as ENOENT. Proven the same way: a
// real isolated repo's coord.config.json renames the lane, a fresh module graph, `selectEligible`
// (pure — no git/filesystem of its own) is called directly.
test('selectEligible/toItem: emitted plan path uses the CONFIGURED ready folder (findings 4/17)', () => {
  const repo = makeIsolatedRepo({
    prefix: 'qdrain-ready-lane-path',
    startFolder: 'queue',
    basename: '9501-Other-renamed-lane.md',
    body: plan({ extra: '> 💰 **Cost forecast:** $0' }),
  });
  try {
    writeFileSync(
      join(repo.dir, 'coord.config.json'),
      JSON.stringify({ lanes: { ready: 'queue' } }),
    );
    // plan 3816 fix round precedent: import by STRING LITERAL, never `process.argv[1]` — see
    // the sibling listReadyBlobsFromOrigin test above for why (queue-drain.mjs's CLI guard).
    const probe = spawnSync(
      process.execPath,
      [
        '-e',
        [
          `import(${JSON.stringify(pathToFileURL(repo.toolPath('queue-drain.mjs')).href)}).then((m) => {`,
          '  const meta = {',
          '    id: 9501,',
          "    slug: '9501-X-test',",
          "    seedWrite: 'no',",
          '    blockedBy: null,',
          '    cost: m.parseCost(null),',
          '    exclude: null,',
          '    staleBlockedBy: null,',
          '    batchHold: null,',
          '    adoptBranch: null,',
          "    lane: 'claude',",
          "    dispatch: { mode: 'orchestrator-held', reason: 'test' },",
          '  };',
          '  const r = m.selectEligible([meta]);',
          '  process.stdout.write(JSON.stringify({ path: r.next && r.next.path }));',
          '});',
        ].join('\n'),
      ],
      { cwd: repo.dir, encoding: 'utf8' },
    );
    assert.equal(probe.status, 0, probe.stderr);
    const { path } = JSON.parse(probe.stdout.trim());
    assert.equal(
      path,
      'docs/superpowers/plans/queue/9501-X-test.md',
      'toItem() must emit a path under the CONFIGURED ready folder, not the literal "ready"',
    );
  } finally {
    repo.cleanup();
  }
});

test('selectEligible (plan 5741 S26): an UNSTAMPED id with TWO origin branches adopts one and names the other', () => {
  const branches = ['claude/drain-3073-X', 'worktree-3073-X'];
  const r = selectEligible([meta({ id: 3073 })], { onOriginIds: originMap({ 3073: branches }) });
  assert.deepEqual(r.excluded, []);
  assert.equal(r.next.adoptBranch, 'worktree-3073-X');
  assert.deepEqual(r.next.adoptAlternatives, ['claude/drain-3073-X']);
});

test('toItem (plan 5741 S26): ONE branch on origin carries neither adoptAlternatives nor adoptStaleStamp', () => {
  const one = selectEligible([meta({ id: 3073 })], {
    onOriginIds: originMap({ 3073: 'worktree-3073-X' }),
  });
  assert.equal(one.next.adoptBranch, 'worktree-3073-X');
  assert.ok(!('adoptAlternatives' in one.next), 'an optional field must not appear on one branch');
  assert.ok(!('adoptStaleStamp' in one.next));
});

// --- plan 3341 / reversed by plan 3461: execModel: sol — a third lane. Plan 3341 made it
// drain-claimable by NEITHER --lane and NEVER environment-admitted on trusted cloud. Plan
// 3461 (operator ruling 2026-08-26, "I want plans that can be run by Sol to be Sol by
// default from now on") flips the LANE axis: `sol` is now drain-claimable and lane-agnostic
// — admitted under BOTH --lane sonnet and --lane fable, on LOCAL and full-egress cloud alike.
// The load-bearing property under test is now the ENVIRONMENT axis, which plan 3461 left
// untouched: a `sol` plan is still permanently refused on trusted/limited-egress cloud (no
// route to api.openai.com), by its own named environment reason — never silently admitted,
// and never silently mis-bucketed as a generic lane refusal now that the lane itself admits
// it everywhere else.

test('parseDrainMeta: execModel: sol is ADMITTED to the default (sonnet) LOCAL drain (plan 3461 — sol is drain-claimable and lane-agnostic)', () => {
  const m = parseDrainMeta('3341-Infra-sol-shape.md', planFm(['execModel: sol', 'stage: specced']));
  assert.equal(m.execModel, 'sol');
  assert.equal(m.exclude, null);
  assert.equal(m.excludeReason, null);
});

test('parseDrainMeta requestedLane fable (legacy alias): execModel: sol is admitted to the claude pool — sol has no --lane value of its own (plan 3461)', () => {
  const m = parseDrainMeta(
    '3342-Infra-sol-in-fable-lane.md',
    planFm(['execModel: sol', 'stage: specced']),
    { requestedLane: 'fable' },
  );
  assert.equal(m.exclude, null);
  assert.equal(m.excludeReason, null);
});

test('parseDrainMeta cloudOnly (trusted, default): execModel: sol is still excluded by its OWN environment reason — the LANE gate no longer refuses it, but the ENV axis is unchanged by plan 3461', () => {
  const m = parseDrainMeta(
    '3343-Infra-sol-trusted-cloud.md',
    planFm(['execModel: sol', 'stage: specced', 'cloudExec: true']),
    { cloudOnly: true },
  );
  assert.equal(m.exclude, 'sol-env-trusted');
  assert.match(m.excludeReason, /api\.openai\.com/);
  assert.match(m.excludeReason, /trusted\/limited-egress/);
});

// plan 3380 lifted SOL_FULL_EGRESS_CLOUD_SUPPORTED (the environment refusal on full-egress
// cloud), and plan 3461 lifted the LANE refusal that used to catch a `sol` plan after the
// env axis cleared. So a full/browser render is now fully ADMITTED — neither axis excludes.
test('parseDrainMeta cloudOnly+fullEnv: execModel: sol is ADMITTED — the ENV axis cleared since plan 3380 and the LANE axis cleared since plan 3461', () => {
  const m = parseDrainMeta(
    '3344-Infra-sol-full-cloud.md',
    planFm(['execModel: sol', 'stage: specced', 'cloudExec: true']),
    { cloudOnly: true, lane: 'full' },
  );
  assert.equal(m.exclude, null);
  assert.equal(m.excludeReason, null);
});

test('parseDrainMeta cloudOnly+browserEnv: execModel: sol is ADMITTED — browser is a SUPERSET of full, so it clears the same cleared env+lane axes', () => {
  const m = parseDrainMeta(
    '3345-Infra-sol-browser-cloud.md',
    planFm(['execModel: sol', 'stage: specced', 'cloudExec: true']),
    { cloudOnly: true, lane: 'browser' },
  );
  assert.equal(m.exclude, null);
  assert.equal(m.excludeReason, null);
});

test('parseDrainMeta: execModel: sol is UNAFFECTED by the environment axis without cloudOnly — LOCAL admits it on both axes (plan 3461)', () => {
  const m = parseDrainMeta('3346-Infra-sol-local.md', planFm(['execModel: sol', 'stage: specced']));
  // Not one of the cloud-only env exclude codes, and not excluded at all — LOCAL never
  // even evaluates solEnvExclusion (cloudOnly is false), and the lane gate now admits it.
  assert.notEqual(m.exclude, 'sol-env-trusted');
  assert.notEqual(m.exclude, 'sol-env-full-unproven');
  assert.equal(m.exclude, null);
});

test('parseDrainMeta cloudOnly: cloud-safety (cloudExec) still gates FIRST, ahead of the sol env axis', () => {
  const m = parseDrainMeta(
    '3347-Infra-sol-unstamped-cloud.md',
    planFm(['execModel: sol', 'stage: specced']), // no cloudExec: true
    { cloudOnly: true },
  );
  assert.equal(m.exclude, 'cloud');
});

test('parseDrainMeta: an unrecognized execModel value excludes as exec-lane-malformed — it must NEVER silently join the sonnet pool (the exact misroute plan 3341 exists to close off)', () => {
  const m = parseDrainMeta(
    '3348-Infra-typo-execmodel.md',
    planFm(['execModel: sonnet-high', 'stage: specced']),
  );
  assert.equal(m.exclude, 'exec-lane-malformed');
  assert.match(m.excludeReason, /sonnet-high/);
});

test('selectEligible: a pool excluded only by the sol ENV axis (trusted cloud) -> all_fable_or_stub (lifecycle, not blocked)', () => {
  const solTrustedCloud = parseDrainMeta(
    '3350-Infra-sol-b.md',
    planFm(['execModel: sol', 'stage: specced', 'cloudExec: true']),
    { cloudOnly: true },
  );
  const r = selectEligible([solTrustedCloud]);
  assert.equal(r.reason, 'all_fable_or_stub');
});

test('selectEligible: an all-sol LOCAL pool is fully eligible, not excluded at all (plan 3461 reverses the pre-3461 all_fable_or_stub bucket for this case)', () => {
  const solLocal = parseDrainMeta(
    '3349-Infra-sol-a.md',
    planFm(['execModel: sol', 'stage: specced']),
  );
  const r = selectEligible([solLocal]);
  assert.equal(r.excluded.length, 0);
  assert.equal(r.eligible.length, 1);
});

// ── plan 3619: a gate-blocked drain's heartbeat reaches the head reader ──
//
// The 2026-09-01 plan-3595 stall: a live drain held 4 finished commits ~3.5h behind a failing
// scripts-battery gate, and because the ONLY channel for a drain's state is a successful push, its
// stake marker on origin was byte-identical to one belonging to a session that never started. The
// oracle read it as `already-on-origin … hands off` and the dead-seed clock counted toward freeing
// the plan for a SECOND drain to redo the work. Since plan 5741 R1 that drain holds the claim, so
// the oracle no longer excludes on it; these tests pin the head reader's `gateBlocked` bit (the
// overlap check still reads it) and that selection no longer special-cases it.

const GATE_BLOCKED_STATUS = {
  slug: '3595-SOL-Infra-recurring-oneoff-archive-sweep',
  planId: '3595',
  branch: 'claude/drain-3595-SOL-Infra-recurring-oneoff-archive-sweep',
  blockedOn: 'scripts-battery',
  heldCommits: 4,
  session: 'cse_01DypFRSuzjnWGnLodeBDWiC',
  heartbeatMs: Date.parse('2026-09-01T20:40:00Z'),
};

const statusLsRemote = (id, slug) =>
  `aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\trefs/heads/claude/drain-${slug}\n` +
  `bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\trefs/heads/claude/status/${slug}\n`;

test('originExecutedPlanIds (plan 3619): the status namespace rides the SAME single ls-remote', () => {
  // The one-round-trip property plan 2863 established must survive: a third refspec pattern, not a
  // third network call.
  const calls = [];
  originExecutedPlanIds('/repo', {
    _exec: (cmd, args) => {
      calls.push(args);
      return '';
    },
    _readStatuses: () => new Map(),
    _deadSeed: () => ({ dead: false, ageMs: null, reason: 'carries-work' }),
    log: () => {},
  });
  assert.equal(calls.length, 1, 'ONE ls-remote per firing');
  assert.deepEqual(calls[0], [
    '-C',
    '/repo',
    'ls-remote',
    '--heads',
    'origin',
    'refs/heads/claude/drain-*',
    'refs/heads/worktree-*',
    'refs/heads/claude/status/*',
  ]);
});

test('originExecutedPlanIds (plan 3619): a fresh heartbeat reaches deadSeedVerdict and marks the head gate-blocked', () => {
  const seen = [];
  const ids = originExecutedPlanIds('/repo', {
    _exec: () => statusLsRemote('3595', GATE_BLOCKED_STATUS.slug),
    _readStatuses: () => new Map([['3595', GATE_BLOCKED_STATUS]]),
    _deadSeed: (sha, statusHeartbeatMs) => {
      seen.push(statusHeartbeatMs);
      return { dead: false, ageMs: 60_000, reason: 'status-heartbeat' };
    },
    log: () => {},
  });
  assert.deepEqual(seen, [GATE_BLOCKED_STATUS.heartbeatMs], 'the heartbeat is passed through');
  const branches = ids.get('3595');
  assert.equal(branches.length, 1);
  assert.equal(branches[0].gateBlocked, true);
  assert.equal(branches[0].fresh, true, 'gate-blocked is also hands-off');
  assert.equal(branches[0].status.blockedOn, 'scripts-battery');
});

test('originExecutedPlanIds (plan 3619): the verdict memo is keyed by (sha, heartbeat), not sha alone', () => {
  // Two heads at the SAME tip belonging to DIFFERENT plans is the ordinary case (a marker and a
  // worktree branch staked at master). Keying the memo on sha alone would let the first head's
  // status decide the second head's verdict.
  const shaShared = 'a'.repeat(40);
  const heartbeats = [];
  const ids = originExecutedPlanIds('/repo', {
    _exec: () =>
      `${shaShared}\trefs/heads/claude/drain-3595-SOL-Infra-x\n` +
      `${shaShared}\trefs/heads/worktree-3600-Coord-y\n`,
    _readStatuses: () => new Map([['3595', GATE_BLOCKED_STATUS]]),
    _deadSeed: (_sha, statusHeartbeatMs) => {
      heartbeats.push(statusHeartbeatMs);
      return statusHeartbeatMs
        ? { dead: false, ageMs: 60_000, reason: 'status-heartbeat' }
        : { dead: false, ageMs: 120_000, reason: 'fresh' };
    },
    log: () => {},
  });
  assert.deepEqual(heartbeats, [GATE_BLOCKED_STATUS.heartbeatMs, null], 'both heads were judged');
  assert.equal(ids.get('3595')[0].gateBlocked, true);
  assert.equal(ids.get('3600')[0].gateBlocked, false, 'the other plan is NOT gate-blocked');
});

test('originExecutedPlanIds (plan 3619): an unreadable status channel degrades to the pre-3619 path', () => {
  const logged = [];
  const ids = originExecutedPlanIds('/repo', {
    _exec: () => statusLsRemote('3595', GATE_BLOCKED_STATUS.slug),
    _readStatuses: () => {
      throw new Error('status fetch exploded');
    },
    _deadSeed: (_sha, hb) => {
      assert.equal(hb, null, 'no status ⇒ no heartbeat, exactly as before this plan');
      return { dead: false, ageMs: 120_000, reason: 'fresh' };
    },
    log: (m) => logged.push(m),
  });
  assert.equal(ids.get('3595')[0].gateBlocked, false);
  assert.equal(ids.get('3595')[0].fresh, true);
  assert.match(logged.join('\n'), /drain statuses unreadable/);
});

test('selectEligible (plan 3619, 5741 S26): a gate-blocked marker no longer excludes — the plan is selected with its branch', () => {
  // Pre-R1 a live gate-blocked drain ran unclaimed, so its plan sat in ready/ and this oracle had to
  // hold it back. Under R1 that drain holds the claim, so its plan is not in ready/; a plan that IS
  // in ready/ with such a branch is handed out like any other, adopting the branch.
  const r = selectEligible([meta({ id: 3595 })], {
    onOriginIds: new Map([
      [
        '3595',
        [
          {
            name: GATE_BLOCKED_STATUS.branch,
            fresh: true,
            livenessUnknown: false,
            gateBlocked: true,
            status: GATE_BLOCKED_STATUS,
          },
        ],
      ],
    ]),
  });
  assert.deepEqual(r.excluded, []);
  assert.equal(r.next.adoptBranch, GATE_BLOCKED_STATUS.branch);
});

// gpt-review round 2 (plan 3767): `fresh: false` is not proof of death. `originExecutedPlanIds`
// renders a THROWN liveness probe the same way it renders a genuinely finished, carries-work
// head — so the collapse needs an explicit "we could not tell" signal to refuse on, or a probe
// failure silently becomes evidence that a live twin is a dead duplicate.
test('collapseSameShaBranches (plan 3767 r2): a head whose liveness probe THREW never collapses', () => {
  const list = [
    { name: 'claude/drain-3652-X', sha: 'abc123', fresh: false, livenessUnknown: true },
    { name: 'worktree-3652-X', sha: 'abc123', fresh: false },
  ];
  const r = collapseSameShaBranches(list);
  assert.deepEqual(r.branches, list, 'unknown liveness is never read as death');
  assert.deepEqual(r.duplicates, []);
});

test('originExecutedPlanIds (plan 3767 r2): a THROWING dead-seed probe marks the head livenessUnknown', () => {
  const onOriginIds = originExecutedPlanIds('/repo', {
    _exec: () =>
      'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\trefs/heads/claude/drain-3652-X\n' +
      'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\trefs/heads/worktree-3652-X\n',
    _deadSeed: () => {
      throw new Error('git cat-file failed');
    },
    log: () => {},
  });
  const heads = onOriginIds.get('3652');
  assert.equal(heads.length, 2, 'both heads survive a failed probe');
  for (const h of heads) assert.equal(h.livenessUnknown, true, `${h.name} carries the marker`);
  // and the marker survives the per-id fold, which is where a dropped field would undo the guard
  assert.deepEqual(collapseSameShaBranches(heads).duplicates, [], 'so the pair does not collapse');
});

// --- plan 4255: the land-phase axis (landCloudExec) for a /cloud-land hand-off ---------------

// A ready/ plan a LOCAL session built and handed off: cloudExec: false for its BUILD, plus the
// land-phase carrier, the adopt stamp and the hand-off note. Each part can be dropped.
function landHandoffPlan({
  cloud = 'false',
  carrier = true,
  adopt = 'worktree-4255-X-test',
  note = true,
  extra = '',
  bounces = null,
} = {}) {
  const fm = [
    '---',
    'summary: test',
    'stage: specced',
    'specReview: abc1234',
    'specReviewBy: test/high',
    'execModel: claude',
    `cloudExec: ${cloud}`,
    ...(carrier ? ['landCloudExec: true'] : []),
    ...(adopt ? [`adoptBranch: ${adopt}`] : []),
    ...(bounces != null ? [`landBounces: ${bounces}`] : []),
    '---',
  ];
  const noteText = note
    ? `\n## Cloud-land hand-off 2026-09-26T22:00:00Z\n\n- **Branch:** \`${adopt}\` — BUILT, REVIEWED and PUSHED; only the land remains.\n`
    : '';
  return `${fm.join('\n')}\n\n> 🟩 **${MUTATION_BANNER_LABEL}: no** — test.\n\n# Test plan\n\n${extra}\n${noteText}`;
}

// plan 4551: `requestedLane: 'fable'` is the legacy alias spelling of the claude pool (the cloud
// routine bodies written before plan 4551 still pass `--lane fable`).
const FABLE_FULL = { cloudOnly: true, requestedLane: 'fable', lane: 'full' };

test('parseDrainMeta --cloud (plan 4255): a COMPLETE land hand-off of a cloudExec:false plan is admitted, land-only', () => {
  const m = parseDrainMeta('4255-X-test.md', landHandoffPlan(), FABLE_FULL);
  assert.equal(m.exclude, null, m.excludeReason);
  assert.equal(m.landHandoff, true);
  assert.equal(m.landPhaseAdmit, true, 'admitted THROUGH the land carrier, not cloudExec');
});

test('parseDrainMeta --cloud (plan 4255): an UNBUILT cloudExec:false plan is still never admitted', () => {
  const m = parseDrainMeta(
    '4255-X-test.md',
    landHandoffPlan({ carrier: false, adopt: null, note: false }),
    FABLE_FULL,
  );
  assert.equal(m.exclude, 'cloud');
  assert.match(m.excludeReason, /cloudExec: false/);
});

test('parseDrainMeta --cloud (plan 4255): landCloudExec:true WITHOUT adoptBranch is never admitted', () => {
  const m = parseDrainMeta('4255-X-test.md', landHandoffPlan({ adopt: null }), FABLE_FULL);
  assert.equal(m.exclude, 'cloud');
  assert.match(m.excludeReason, /adoptBranch/);
});

test('parseDrainMeta --cloud (plan 4255): landCloudExec:true WITHOUT the hand-off note is never admitted', () => {
  const m = parseDrainMeta('4255-X-test.md', landHandoffPlan({ note: false }), FABLE_FULL);
  assert.equal(m.exclude, 'cloud');
  assert.match(m.excludeReason, /Cloud-land hand-off/);
});

test('parseDrainMeta --cloud (plan 4255): the hand-off routes full — a trusted lane refuses a full land', () => {
  const m = parseDrainMeta('4255-X-test.md', landHandoffPlan(), {
    cloudOnly: true,
    requestedLane: 'fable',
    lane: 'trusted',
  });
  assert.equal(m.exclude, 'full-env');
});

test('parseDrainMeta --cloud (plan 4255): a hand-off routes to full, never to trusted', () => {
  const m = parseDrainMeta('4255-X-test.md', landHandoffPlan(), {
    cloudOnly: true,
    requestedLane: 'fable',
    lane: 'trusted',
  });
  assert.equal(m.exclude, 'full-env');
});

test('parseDrainMeta --cloud (plan 4255): the build-phase operator gate does not hold back a built branch', () => {
  const m = parseDrainMeta(
    '4255-X-test.md',
    landHandoffPlan({ extra: 'Operator supplies the export first.' }),
    FABLE_FULL,
  );
  assert.equal(m.exclude, null, m.excludeReason);
});

test('parseDrainMeta --cloud (plan 4255, one lane since plan 4551): a land hand-off is admitted under every claude-lane spelling', () => {
  for (const requestedLane of ['claude', 'sonnet', 'fable']) {
    const m = parseDrainMeta('4255-X-test.md', landHandoffPlan(), {
      cloudOnly: true,
      requestedLane,
      lane: 'full',
    });
    assert.equal(m.exclude, null, `${requestedLane}: ${m.excludeReason}`);
    assert.equal(m.lane, 'claude');
  }
});

test('parseDrainMeta (plan 4255): off-cloud a complete hand-off is flagged but never land-phase-admitted', () => {
  const m = parseDrainMeta('4255-X-test.md', landHandoffPlan(), { requestedLane: 'fable' });
  assert.equal(m.landHandoff, true);
  assert.equal(m.landPhaseAdmit, false);
});

// --- plan 4374: a plan the cloud failed to land twice is never offered to a CLOUD drain again ---
test('parseDrainMeta --cloud (plan 4374): landBounces below the cap is still admitted', () => {
  const m = parseDrainMeta('4255-X-test.md', landHandoffPlan({ bounces: 1 }), FABLE_FULL);
  assert.equal(m.exclude, null, m.excludeReason);
});

// plan 5282: the cloud-land bounce counter is retired (a land runs no tests, so a cloud land has
// nothing to bounce on). A plan still carrying `landBounces: 2` is admitted like any other.
test('parseDrainMeta --cloud (plan 5282): a stale landBounces at the old cap no longer excludes a plan', () => {
  for (const cloudOpts of [FABLE_FULL, { cloudOnly: true, lane: 'full' }]) {
    const m = parseDrainMeta('4255-X-test.md', landHandoffPlan({ bounces: 2 }), cloudOpts);
    assert.equal(m.exclude, null, m.excludeReason);
  }
  const plain = parseDrainMeta(
    '4255-X-test.md',
    landHandoffPlan({ cloud: 'true', carrier: false, note: false, bounces: 2 }),
    FABLE_FULL,
  );
  assert.notEqual(plain.exclude, 'land-bounced');
});

test('parseDrainMeta (plan 4374): a LOCAL view ignores landBounces', () => {
  const m = parseDrainMeta('4255-X-test.md', landHandoffPlan({ cloud: 'true', bounces: 2 }), {
    requestedLane: 'fable',
  });
  assert.notEqual(m.exclude, 'land-bounced');
});

test('selectEligible (plan 4255): a land-phase admit whose branch is on origin is selected with landOnly', () => {
  const m = parseDrainMeta('4255-X-test.md', landHandoffPlan(), FABLE_FULL);
  const r = selectEligible([m], { onOriginIds: originMap({ 4255: 'worktree-4255-X-test' }) });
  assert.equal(r.next.slug, '4255-X-test');
  assert.equal(r.next.adoptBranch, 'worktree-4255-X-test');
  assert.equal(r.next.landOnly, true, 'the taker must adopt and land, never re-execute');
});

test('selectEligible (plan 4255): a land-phase admit whose branch is GONE from origin is excluded, never re-executed', () => {
  const m = parseDrainMeta('4255-X-test.md', landHandoffPlan(), FABLE_FULL);
  for (const onOriginIds of [null, new Map(), originMap({ 9999: 'worktree-9999-other' })]) {
    const r = selectEligible([m], { onOriginIds });
    assert.equal(r.next, undefined, 'nothing selected');
    assert.equal(r.excluded[0].exclude, 'cloud');
    assert.match(r.excluded[0].reason, /not on origin|could not read origin/);
  }
});

test("selectEligible (plan 4255): a cloudExec:true hand-off whose branch vanished falls back to today's re-execute path", () => {
  // Review fix (gpt-review r1, findings c0d8db/0ccdde/04487a): pinning landOnly on a hand-off whose
  // branch is gone told the drain "adopt, never re-execute" for a branch it cannot adopt, so the
  // plan cycled ready → refused adopt → ready forever. A cloud-safe plan re-executes instead.
  const m = parseDrainMeta('4255-X-test.md', landHandoffPlan({ cloud: 'true' }), FABLE_FULL);
  assert.equal(m.landPhaseAdmit, false);
  for (const onOriginIds of [new Map(), originMap({ 9999: 'worktree-9999-other' })]) {
    const r = selectEligible([m], { onOriginIds });
    assert.equal(r.next.slug, '4255-X-test');
    assert.equal(r.next.landOnly, undefined, 'no branch to land ⇒ not land-only');
  }
});

// plan 5741 S26: origin carries a DIFFERENT branch for the id than the hand-off's stamp. The adopt
// derivation re-targets execution to it, but a land must never merge a branch the hand-off did not
// name: the land-only plan is excluded, the cloud-safe one drops landOnly and adopts the other.
test('selectEligible (plan 5741 S26): a stale-stamped land-phase admit is excluded, never landed off another branch', () => {
  const m = parseDrainMeta('4255-X-test.md', landHandoffPlan(), FABLE_FULL);
  const r = selectEligible([m], { onOriginIds: originMap({ 4255: 'claude/drain-4255-rival' }) });
  assert.equal(r.next, undefined, 'nothing selected');
  assert.equal(r.excluded[0].exclude, 'cloud');
  assert.match(r.excluded[0].reason, /not on origin/);
});

test('selectEligible (plan 5741 S26): a stale-stamped cloudExec:true hand-off adopts the other branch, not land-only', () => {
  const m = parseDrainMeta('4255-X-test.md', landHandoffPlan({ cloud: 'true' }), FABLE_FULL);
  const r = selectEligible([m], { onOriginIds: originMap({ 4255: 'claude/drain-4255-rival' }) });
  assert.equal(r.next.slug, '4255-X-test');
  assert.equal(r.next.landOnly, undefined, 'the named built branch is gone ⇒ not land-only');
  assert.equal(r.next.adoptBranch, 'claude/drain-4255-rival');
  assert.equal(r.next.adoptStaleStamp, 'worktree-4255-X-test');
});

test('selectEligible (plan 4255): a cloudExec:true hand-off whose branch IS on origin stays landOnly', () => {
  const m = parseDrainMeta('4255-X-test.md', landHandoffPlan({ cloud: 'true' }), FABLE_FULL);
  const r = selectEligible([m], { onOriginIds: originMap({ 4255: 'worktree-4255-X-test' }) });
  assert.equal(r.next.landOnly, true);
});

test('parseDrainMeta (plan 4255, review r4 c35d3b): a complete hand-off is never batch-held — it is land-only, not train work', () => {
  const heldBy = new Map([['4255', 'batch-with-a-handed-off-member']]);
  const cloud = parseDrainMeta('4255-X-test.md', landHandoffPlan(), {
    ...FABLE_FULL,
    batchHeldBy: heldBy,
  });
  assert.equal(cloud.exclude, null, cloud.excludeReason);
  assert.equal(cloud.batchHold, null);
  const local = parseDrainMeta('4255-X-test.md', landHandoffPlan(), {
    requestedLane: 'fable',
    batchHeldBy: heldBy,
  });
  assert.equal(
    local.exclude,
    null,
    'the local oracle reports it solo too, so queue-drain local view can drop it as landOnly',
  );
  const unbuilt = parseDrainMeta(
    '4255-X-test.md',
    landHandoffPlan({ cloud: 'true', carrier: false, adopt: null, note: false }),
    { ...FABLE_FULL, batchHeldBy: heldBy },
  );
  assert.equal(unbuilt.exclude, 'batch', 'an ordinary member is still held');
});

// ── plan 4340: overlap-in-flight — defer a claim whose declared surface overlaps an in-flight branch ──
const OV_PREFIXES = [
  'docs/handoff/',
  'docs/superpowers/plans/',
  'docs/superpowers/batches/',
  '.drain-status/',
  'docs/INDEX.md',
  'wiki/log.md',
];
const OV_TRACKED = [
  'docs/PIPELINE.md',
  'docs/INDEX.md',
  'backend/scripts/data-pipeline/lib_held_meaning.py',
  'backend/scripts/data-pipeline/tag_rulebook.md',
  'backend/scripts/apply-pipeline-output.py',
  'backend/scripts/data-pipeline/4073-shaper-equivalence.json',
  'backend/scripts/data-pipeline/tag_rulebook/extractor-qualifier-axes.frozen.txt',
  'scripts/coord/queue-drain.mjs',
  'docs/superpowers/plans/in-progress/4300-A.md',
];
const ov = (o = {}) => ({
  prefixes: OV_PREFIXES,
  inFlight: new Map(),
  surfaceById: new Map(),
  ...o,
});

// plan 4376: the ready side's surface is the body's `## Files this plan changes` list (fl() builds one).
const fl = (...paths) =>
  ['# X', '', '## Files this plan changes', '', ...paths.map((p) => '- `' + p + '`'), ''].join(
    '\n',
  );

test('selectEligible (plan 4340): shared non-coordination path with an in-flight branch -> overlap-in-flight naming id + paths', () => {
  const r = selectEligible([meta({ id: 4301 }), meta({ id: 4302 })], {
    overlap: ov({
      inFlight: new Map([
        ['4300', { branch: 'worktree-4300-A', paths: ['docs/PIPELINE.md', 'x.py'] }],
      ]),
      surfaceById: new Map([
        ['4301', ['docs/PIPELINE.md', 'a.py']],
        ['4302', ['b.py']],
      ]),
    }),
  });
  assert.deepEqual(
    r.eligible.map((e) => e.slug),
    ['4302-X-test'],
  );
  assert.equal(r.excluded.length, 1);
  assert.equal(r.excluded[0].exclude, 'overlap-in-flight');
  assert.match(r.excluded[0].reason, /in-flight plan 4300/);
  assert.match(r.excluded[0].reason, /docs\/PIPELINE\.md/);
});

test('selectEligible (plan 4340): coordination-only / unresolved / empty surfaces never defer', () => {
  const inFlight = new Map([
    ['4300', { branch: 'b', paths: ['docs/INDEX.md', 'docs/handoff/board.md', 'q.py'] }],
  ]);
  const r = selectEligible([meta({ id: 1 }), meta({ id: 2 }), meta({ id: 3 })], {
    overlap: ov({
      inFlight,
      surfaceById: new Map([
        ['1', ['docs/INDEX.md', 'docs/handoff/board.md']], // coordination-only intersection
        ['2', []], // only unresolvable tokens -> empty surface
        // 3: no entry at all
      ]),
    }),
  });
  assert.equal(r.excluded.length, 0);
  assert.equal(r.eligible.length, 3);
});

test('selectEligible (plan 4340): directory-declared surface matches a changed file under it', () => {
  const r = selectEligible([meta({ id: 9 })], {
    overlap: ov({
      inFlight: new Map([
        ['4300', { branch: 'b', paths: ['backend/scripts/data-pipeline/lib_held_meaning.py'] }],
      ]),
      surfaceById: new Map([['9', ['backend/scripts/data-pipeline/']]]),
    }),
  });
  assert.equal(r.excluded[0].exclude, 'overlap-in-flight');
});

test('selectEligible (plan 4340): batch members and land-only hand-offs are exempt; batches untouched', () => {
  const held = heldMeta({ id: 11, slug: 'B1' });
  const landOnly = { ...meta({ id: 12 }), landHandoff: true };
  const overlap = ov({
    inFlight: new Map([['4300', { branch: 'b', paths: ['a.py'] }]]),
    surfaceById: new Map([
      ['11', ['a.py']],
      ['12', ['a.py']],
    ]),
  });
  const withOv = selectEligible([held, landOnly], { overlap });
  const without = selectEligible([held, landOnly], {});
  assert.deepEqual(withOv, without, 'overlap changes nothing for a batch member / land-only plan');
  assert.equal(withOv.excluded.find((e) => e.slug.startsWith('11-')).exclude, 'batch');
});

test('selectEligible (plan 4340): overlap null/empty is identical to the pre-plan result; a throwing overlap fails OPEN', () => {
  const metas = [meta({ id: 21 }), meta({ id: 22 })];
  const base = selectEligible(metas, {});
  assert.deepEqual(selectEligible(metas, { overlap: null }), base);
  assert.deepEqual(selectEligible(metas, { overlap: ov() }), base);
  const hostile = {
    prefixes: OV_PREFIXES,
    inFlight: new Map([
      [
        '4300',
        {
          branch: 'b',
          get paths() {
            throw new Error('git blew up');
          },
        },
      ],
    ]),
    surfaceById: new Map([['21', ['a.py']]]),
  };
  assert.deepEqual(selectEligible(metas, { overlap: hostile }), base);
});

test('selectEligible (plan 4340): 2026-09-28 replay — 7 candidates vs 1 in-flight -> 7 overlap-in-flight; archived -> all 7 eligible', () => {
  const shared = [
    'docs/PIPELINE.md',
    'backend/scripts/data-pipeline/tag_rulebook.md',
    'backend/scripts/apply-pipeline-output.py',
    'backend/scripts/data-pipeline/4073-shaper-equivalence.json',
    'backend/scripts/data-pipeline/tag_rulebook/extractor-qualifier-axes.frozen.txt',
    'backend/scripts/data-pipeline/lib_held_meaning.py',
  ];
  const ids = [4300, 4301, 4302, 4306, 4308, 4309, 4314, 4321];
  const surfaceById = new Map(
    ids.map((id) => [String(id), parseFilesThisPlanChanges(fl(...shared)).paths]),
  );
  const inFlight = new Map([
    ['4300', { branch: 'worktree-4300-A', paths: [...shared, 'docs/INDEX.md'] }],
  ]);
  const candidates = ids.slice(1).map((id) => meta({ id }));
  const r = selectEligible(candidates, { overlap: ov({ inFlight, surfaceById }) });
  assert.equal(r.excluded.length, 7);
  for (const e of r.excluded) {
    assert.equal(e.exclude, 'overlap-in-flight');
    assert.match(e.reason, /in-flight plan 4300/);
  }
  // 4300 archived -> it leaves the in-flight set -> nothing defers
  const after = selectEligible(candidates, { overlap: ov({ inFlight: new Map(), surfaceById }) });
  assert.equal(after.eligible.length, 7);
  assert.equal(after.excluded.length, 0);

  // the /ready-plans board renders the exclusion with the in-flight plan id (footnote carries it)
  const rendered = renderReadyBoard(buildBoard({ claude: r, stamps: {} }));
  assert.match(rendered, /overlap-in-flight/);
  assert.match(rendered, /in-flight plan 4300/);
  if (process.env.SHOW_OVERLAP_BOARD) console.log(rendered);
});

// plan 4340 fix round 1: git-output helpers for the injected `_exec` (NUL-separated -z listings,
// `cat-file --batch` framing).
const nul = (list) => list.join('\0') + '\0';
const catBatch = (bodies) =>
  Buffer.from(
    bodies
      .map((b) =>
        b === null ? 'x missing\n' : `${'a'.repeat(40)} blob ${Buffer.byteLength(b)}\n${b}\n`,
      )
      .join(''),
    'utf8',
  );
function ovExec({
  tracked = OV_TRACKED,
  diffs = {},
  bodies = [],
  calls = [],
  failBatchFetch = false,
  tips = {}, // branch name -> committer unix seconds; unlisted -> OV_NOW (recent)
  failTips = false,
} = {}) {
  return (cmd, args, opts) => {
    calls.push({ args, opts });
    const a = args.join(' ');
    if (a.includes('for-each-ref')) {
      if (failTips) throw new Error('for-each-ref failed');
      return args
        .filter((x) => x.startsWith('refs/remotes/origin/'))
        .map((r) => r.slice('refs/remotes/origin/'.length))
        .map((n) => `${n}\0${tips[n] ?? OV_NOW / 1000}\n`)
        .join('');
    }
    if (a.includes('ls-tree')) return nul(tracked);
    if (a.includes('cat-file')) return catBatch(bodies);
    if (a.includes('fetch')) {
      if (failBatchFetch && args.filter((x) => x.startsWith('+refs/')).length > 1)
        throw new Error('batch fetch refused');
      return '';
    }
    if (a.includes('diff')) {
      const key = Object.keys(diffs).find((k) => a.includes(`origin/${k}`));
      if (key === undefined) throw new Error('bad revision');
      return nul(diffs[key]);
    }
    throw new Error('unexpected ' + a);
  };
}
const OV_NOW = Date.parse('2026-09-29T12:00:00Z');
const OV_HOUR = 60 * 60 * 1000;
const OV_IN_PROGRESS_4300 = 'docs/superpowers/plans/in-progress/4300-A.md';

test('buildOverlapContext (plan 4340): in-flight = in-progress ∩ on-origin; failures fail open', () => {
  const tracked = [...OV_TRACKED, OV_IN_PROGRESS_4300];
  const calls = [];
  const exec = ovExec({
    tracked,
    diffs: { 'worktree-4300-A': ['docs/PIPELINE.md', 'zzz.py'] },
    bodies: [fl('docs/PIPELINE.md')],
    calls,
  });
  const onOriginIds = new Map([
    ['4300', [{ name: 'worktree-4300-A', fresh: true }]],
    ['4400', [{ name: 'worktree-4400-B', fresh: true }]], // not in in-progress/ on origin -> not in flight
  ]);
  const opts = { _exec: exec, log: () => {}, nowMs: OV_NOW };
  const ctx = buildOverlapContext('/repo', [meta({ id: 4301 })], onOriginIds, OV_PREFIXES, opts);
  assert.deepEqual([...ctx.inFlight.keys()], ['4300']);
  assert.deepEqual([...ctx.inFlight.get('4300').paths].sort(), ['docs/PIPELINE.md', 'zzz.py']);
  assert.deepEqual(ctx.surfaceById.get('4301'), ['docs/PIPELINE.md']);

  // the in-flight diff throws -> it contributes no paths -> nothing to check -> null
  const exec2 = (cmd, args) => {
    if (args.join(' ').includes('ls-tree')) return nul(tracked);
    throw new Error('offline');
  };
  const o2 = { _exec: exec2, log: () => {}, nowMs: OV_NOW };
  assert.equal(
    buildOverlapContext('/repo', [meta({ id: 4301 })], onOriginIds, OV_PREFIXES, o2),
    null,
  );
  // a thrown ls-tree -> null (check off), never a throw
  const o3 = {
    _exec: () => {
      throw new Error('git dead');
    },
    log: () => {},
    nowMs: OV_NOW,
  };
  assert.equal(
    buildOverlapContext('/repo', [meta({ id: 4301 })], onOriginIds, OV_PREFIXES, o3),
    null,
  );
  // no onOriginIds (non-cloud) -> null without touching git
  assert.equal(buildOverlapContext('/repo', [meta({ id: 4301 })], null, OV_PREFIXES, o3), null);
});

test('buildOverlapContext (plan 4340 fix 1/B): -z listings so a non-ASCII path resolves and overlaps', () => {
  const uni = 'docs/Ärenden/åtgärd.md';
  const calls = [];
  const exec = ovExec({
    tracked: [...OV_TRACKED, uni, OV_IN_PROGRESS_4300],
    diffs: { 'worktree-4300-A': [uni] },
    bodies: [fl(uni)],
    calls,
  });
  const ctx = buildOverlapContext(
    '/repo',
    [meta({ id: 4301 })],
    new Map([['4300', [{ name: 'worktree-4300-A', fresh: true }]]]),
    OV_PREFIXES,
    { _exec: exec, log: () => {}, nowMs: OV_NOW },
  );
  for (const verb of ['ls-tree', 'diff']) {
    const c = calls.find((x) => x.args.includes(verb));
    assert.ok(c.args.includes('-z'), `${verb} must pass -z`);
  }
  // review round 4 (183fdb): a rename's OLD path must count too, so rename detection is off
  assert.ok(calls.find((x) => x.args.includes('diff')).args.includes('--no-renames'));
  assert.deepEqual(ctx.inFlight.get('4300').paths, [uni]);
  assert.deepEqual(ctx.surfaceById.get('4301'), [uni]);
  const r = selectEligible([meta({ id: 4301 })], { overlap: ctx });
  assert.equal(r.excluded[0].exclude, 'overlap-in-flight');
});

test('buildOverlapContext (plan 4340 fix 1/C): a date-slugged legacy in-progress file is not plan 2026', () => {
  const exec = ovExec({
    tracked: [...OV_TRACKED, 'docs/superpowers/plans/in-progress/2026-05-16-foo.md'],
    diffs: { 'worktree-2026-x': ['docs/PIPELINE.md'] },
    bodies: [fl('docs/PIPELINE.md')],
  });
  const ctx = buildOverlapContext(
    '/repo',
    [meta({ id: 4301 })],
    new Map([['2026', [{ name: 'worktree-2026-x', fresh: true }]]]),
    OV_PREFIXES,
    { _exec: exec, log: () => {}, nowMs: OV_NOW },
  );
  assert.equal(ctx, null, 'id 2026 must not be treated as in flight');
});

test('buildOverlapContext (plan 4340 round 2): liveness = gateBlocked OR (liveness known AND tip younger than the 6h dead-seed clock)', () => {
  // realistic originExecutedPlanIds head for a branch carrying its own commits
  const CARRIES = { fresh: false, livenessUnknown: false, gateBlocked: false };
  const mk = (head, tipAgeMs, extra = {}) => {
    const exec = ovExec({
      tracked: [...OV_TRACKED, OV_IN_PROGRESS_4300],
      diffs: { 'worktree-4300-A': ['docs/PIPELINE.md'] },
      bodies: [fl('docs/PIPELINE.md')],
      tips: { 'worktree-4300-A': (OV_NOW - tipAgeMs) / 1000 },
      ...extra,
    });
    return buildOverlapContext(
      '/repo',
      [meta({ id: 4301 })],
      new Map([['4300', [{ name: 'worktree-4300-A', sha: 'abc', ...head }]]]),
      OV_PREFIXES,
      { _exec: exec, log: () => {}, nowMs: OV_NOW },
    );
  };
  const decide = (ctx) => selectEligible([meta({ id: 4301 })], { overlap: ctx });
  // carries-work + recent tip -> in flight -> candidate deferred
  const recent = mk(CARRIES, OV_HOUR);
  assert.equal(recent.inFlight.size, 1);
  assert.equal(decide(recent).excluded[0].exclude, 'overlap-in-flight');
  // carries-work + tip older than 6h -> stale in-flight branch stops deferring
  const old = mk(CARRIES, DEAD_SEED_MIN_AGE_MS + OV_HOUR);
  assert.equal(old, null);
  assert.equal(decide(old).eligible.length, 1);
  // exactly at the bound counts as dead (same >= as deadSeedVerdict)
  assert.equal(mk(CARRIES, DEAD_SEED_MIN_AGE_MS), null);
  // gate-blocked heartbeat keeps it in flight even with an old tip
  const gb = mk({ ...CARRIES, gateBlocked: true }, DEAD_SEED_MIN_AGE_MS + 10 * OV_HOUR);
  assert.equal(decide(gb).excluded[0].exclude, 'overlap-in-flight');
  // liveness unknown (and not gate-blocked) -> contributes nothing even with a recent tip
  const unk = mk({ ...CARRIES, livenessUnknown: true }, OV_HOUR);
  assert.equal(unk, null);
  assert.equal(decide(unk).eligible.length, 1);
  // tip age unreadable -> fail open for a non-gate-blocked head, gate-blocked still counts
  assert.equal(mk(CARRIES, OV_HOUR, { failTips: true }), null);
  assert.equal(mk({ ...CARRIES, gateBlocked: true }, OV_HOUR, { failTips: true }).inFlight.size, 1);
  // review round 3 (578774): a FUTURE-dated tip (clock error) is not "live forever" — fail open;
  // a few minutes of ordinary clock skew still counts as live
  assert.equal(mk(CARRIES, -10 * OV_HOUR), null);
  assert.equal(mk(CARRIES, -60 * 1000).inFlight.size, 1);
});

test('buildOverlapContext (plan 4340 fix 1/E): ONE cat-file batch for all plan bodies, ONE fetch for all branches, per-branch fallback', () => {
  const ids = new Map([
    ['4300', [{ name: 'worktree-4300-A', fresh: true }]],
    ['4302', [{ name: 'worktree-4302-B', fresh: true }]],
  ]);
  const tracked = [
    ...OV_TRACKED,
    OV_IN_PROGRESS_4300,
    'docs/superpowers/plans/in-progress/4302-B.md',
  ];
  const diffs = { 'worktree-4300-A': ['a.py'], 'worktree-4302-B': ['b.py'] };
  const metas = [meta({ id: 4301 }), meta({ id: 4303 }), meta({ id: 4304 })];
  const bodies = [fl('docs/PIPELINE.md'), null, fl('docs/INDEX.md')];
  const calls = [];
  const ctx = buildOverlapContext('/repo', metas, ids, OV_PREFIXES, {
    _exec: ovExec({ tracked, diffs, bodies, calls }),
    log: () => {},
    nowMs: OV_NOW,
  });
  const count = (verb) => calls.filter((c) => c.args.includes(verb)).length;
  assert.equal(count('cat-file'), 1);
  assert.equal(count('show'), 0);
  assert.equal(count('fetch'), 1);
  const f = calls.find((c) => c.args.includes('fetch'));
  assert.ok(f.args.includes('+refs/heads/worktree-4300-A:refs/remotes/origin/worktree-4300-A'));
  assert.ok(f.args.includes('+refs/heads/worktree-4302-B:refs/remotes/origin/worktree-4302-B'));
  const cf = calls.find((c) => c.args.includes('cat-file'));
  assert.match(cf.opts.input, /^origin\/master:docs\/superpowers\/plans\/ready\/4301-/m);
  assert.deepEqual(ctx.surfaceById.get('4301'), ['docs/PIPELINE.md']);
  assert.equal(ctx.surfaceById.has('4303'), false, 'missing blob -> empty surface');
  assert.deepEqual(ctx.surfaceById.get('4304'), ['docs/INDEX.md']);

  // batch fetch throws -> per-branch fetch, each still fail-open
  const calls2 = [];
  const ctx2 = buildOverlapContext('/repo', metas, ids, OV_PREFIXES, {
    _exec: ovExec({ tracked, diffs, bodies, calls: calls2, failBatchFetch: true }),
    log: () => {},
    nowMs: OV_NOW,
  });
  assert.equal(calls2.filter((c) => c.args.includes('fetch')).length, 3);
  assert.equal(ctx2.inFlight.size, 2);
});

test('selectEligible (plan 4340 fix 1/A): all-overlap pool -> all_overlap_in_flight; mixed with a stub -> all_fable_or_stub', () => {
  const overlap = ov({
    inFlight: new Map([['4300', { branch: 'b', paths: ['a.py'] }]]),
    surfaceById: new Map([
      ['31', ['a.py']],
      ['32', ['a.py']],
    ]),
  });
  const pure = selectEligible([meta({ id: 31 }), meta({ id: 32 })], { overlap });
  assert.equal(pure.reason, 'all_overlap_in_flight');
  const mixed = selectEligible([meta({ id: 31 }), meta({ id: 33, exclude: 'stub' })], { overlap });
  assert.equal(mixed.reason, 'all_fable_or_stub');
});

// ── plan 6263: since the Phase 2 cutover master carries no plan files, so the overlap check reads
// the in-progress listing and the ready bodies through the plan reader (`planIo`), not git paths.
function fakePlanIo(files) {
  return {
    source: 'plans',
    sha: 'f'.repeat(40),
    list(dir) {
      const prefix = `${dir.replace(/\/+$/, '')}/`;
      return Object.keys(files).filter((p) => p.startsWith(prefix));
    },
    read(path) {
      return Object.hasOwn(files, path) ? files[path] : null;
    },
  };
}
// an _exec that answers the branch fetch, the tip age and the branch diff, and throws on any
// git read of a plan path (ls-tree / cat-file) — the plan store holds no plan-file paths.
function ovExecNoPlanPaths(diffs) {
  const inner = ovExec({ tracked: [], diffs });
  return (cmd, args, opts) => {
    const a = args.join(' ');
    if (a.includes('ls-tree') || a.includes('cat-file'))
      throw new Error('plan paths must come from the plan reader: ' + a);
    return inner(cmd, args, opts);
  };
}

test('buildOverlapContext (plan 6263): reads in-progress + ready bodies through planIo and defers the overlapping plan', () => {
  const planIo = fakePlanIo({
    [OV_IN_PROGRESS_4300]: '# A\n',
    'docs/superpowers/plans/ready/4301-X-test.md': fl('scripts/coord/queue-drain.mjs'),
  });
  const logs = [];
  const ctx = buildOverlapContext(
    '/repo',
    [meta({ id: 4301 })],
    new Map([['4300', [{ name: 'worktree-4300-A', fresh: true }]]]),
    OV_PREFIXES,
    {
      planIo,
      _exec: ovExecNoPlanPaths({ 'worktree-4300-A': ['scripts/coord/queue-drain.mjs'] }),
      log: (l) => logs.push(l),
      nowMs: OV_NOW,
    },
  );
  assert.deepEqual(logs, []);
  assert.deepEqual([...ctx.inFlight.keys()], ['4300']);
  assert.deepEqual(ctx.surfaceById.get('4301'), ['scripts/coord/queue-drain.mjs']);
  const r = selectEligible([meta({ id: 4301 })], { overlap: ctx });
  assert.equal(r.excluded[0]?.exclude, 'overlap-in-flight');
});

test('buildOverlapContext (plan 6263): an empty in-progress listing while branches are on origin warns the check is OFF', () => {
  const logs = [];
  const ctx = buildOverlapContext(
    '/repo',
    [meta({ id: 4301 })],
    new Map([['4300', [{ name: 'worktree-4300-A', fresh: true }]]]),
    OV_PREFIXES,
    {
      _exec: ovExec({ tracked: ['docs/superpowers/plans/FOG.md'] }),
      log: (l) => logs.push(l),
      nowMs: OV_NOW,
    },
  );
  assert.equal(ctx, null);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /overlap-in-flight check is OFF for this pass \(no plan in progress at /);
});

test('buildOverlapContext (plan 6263): an empty listing with no branch on origin returns null quietly', () => {
  const logs = [];
  const opts = {
    planIo: fakePlanIo({}),
    _exec: ovExecNoPlanPaths({}),
    log: (l) => logs.push(l),
    nowMs: OV_NOW,
  };
  assert.equal(
    buildOverlapContext('/repo', [meta({ id: 4301 })], new Map(), OV_PREFIXES, opts),
    null,
  );
  assert.deepEqual(logs, []);
});

test('buildOverlapContext (plan 6263 review): a ready body is read at the candidate exact path, never by a shared id', () => {
  const planIo = fakePlanIo({
    [OV_IN_PROGRESS_4300]: '# A\n',
    'docs/superpowers/plans/ready/4301-X-test.md': fl('scripts/coord/queue-drain.mjs'),
    // a second ready record carrying the same id, listed after the candidate's own file
    'docs/superpowers/plans/ready/zz/4301-Other.md': fl('docs/PIPELINE.md'),
  });
  const ctx = buildOverlapContext(
    '/repo',
    [meta({ id: 4301 })],
    new Map([['4300', [{ name: 'worktree-4300-A', fresh: true }]]]),
    OV_PREFIXES,
    {
      planIo,
      _exec: ovExecNoPlanPaths({ 'worktree-4300-A': ['scripts/coord/queue-drain.mjs'] }),
      log: () => {},
      nowMs: OV_NOW,
    },
  );
  assert.deepEqual(ctx.surfaceById.get('4301'), ['scripts/coord/queue-drain.mjs']);
});

test('buildOverlapContext (plan 6263 review): the in-flight branch named is one whose diff contributed paths', () => {
  const ctx = buildOverlapContext(
    '/repo',
    [meta({ id: 4301 })],
    new Map([
      [
        '4300',
        [
          { name: 'worktree-4300-A', fresh: true },
          { name: 'worktree-4300-B', fresh: true },
        ],
      ],
    ]),
    OV_PREFIXES,
    {
      _exec: ovExec({
        tracked: [...OV_TRACKED, OV_IN_PROGRESS_4300],
        diffs: { 'worktree-4300-A': [], 'worktree-4300-B': ['docs/PIPELINE.md'] },
        bodies: [fl('docs/PIPELINE.md')],
      }),
      log: () => {},
      nowMs: OV_NOW,
    },
  );
  assert.equal(ctx.inFlight.get('4300').branch, 'worktree-4300-B');
});

// ── plan 4376: the ready side reads ONE explicit `## Files this plan changes` list ──────────────
// Each case runs the real buildOverlapContext + selectEligible for candidate 4301 against a live
// in-flight plan 4300 whose branch diff is `diff`. Returns the candidate's exclude reason (or null).
function ovDecide(body, diff, prefixes = OV_PREFIXES) {
  const ctx = buildOverlapContext(
    '/repo',
    [meta({ id: 4301 })],
    new Map([['4300', [{ name: 'worktree-4300-A', fresh: true }]]]),
    prefixes,
    {
      _exec: ovExec({
        tracked: [...OV_TRACKED, OV_IN_PROGRESS_4300],
        diffs: { 'worktree-4300-A': diff },
        bodies: [body],
      }),
      log: () => {},
      nowMs: OV_NOW,
    },
  );
  const r = selectEligible([meta({ id: 4301 })], { overlap: ctx });
  return r.excluded.length ? r.excluded[0].exclude : null;
}

test('overlap surface (plan 4376): do-not-touch folder in prose is not a surface', () => {
  const body = fl('docs/PIPELINE.md') + '\n## Do not touch\n\nAnything under `backend/`.\n';
  assert.equal(ovDecide(body, ['backend/scripts/apply-pipeline-output.py']), null);
});

test('overlap surface (plan 4376): a run-from folder in prose is not a surface', () => {
  const body = fl('docs/PIPELINE.md') + '\nRun the build from `frontend/`.\n';
  assert.equal(ovDecide(body, ['frontend/src/app/page.tsx']), null);
});

test('overlap surface (plan 4376): a tool mentioned in prose is not a surface', () => {
  const body = fl('docs/PIPELINE.md') + '\nEdit the plan body with `scripts/edit-plan.mjs`.\n';
  assert.equal(ovDecide(body, ['scripts/edit-plan.mjs']), null);
});

test('overlap surface (plan 4376): a shallow folder entry is invalid, dropped, never a surface', () => {
  assert.equal(ovDecide(fl('backend/'), ['backend/scripts/apply-pipeline-output.py']), null);
});

test('overlap surface (plan 4376): a real listed file still defers against the in-flight branch', () => {
  assert.equal(
    ovDecide(fl('scripts/coord/queue-drain.mjs'), ['scripts/coord/queue-drain.mjs']),
    'overlap-in-flight',
  );
});

test('overlap surface (plan 7263): the second path on a legacy bullet participates in selection', () => {
  const inFlight = ['scripts/coord/battery-test-map.json'];
  const body = fl('backend/scripts/market-status-ends.mjs').trimEnd();
  assert.equal(
    ovDecide(body + ', `scripts/coord/battery-test-map.json`\n', inFlight),
    'overlap-in-flight',
  );
  assert.equal(ovDecide(body + ', `scripts/project/market-status.test.mjs`\n', inFlight), null);
});

test('overlap surface (plan 4376): a NEW file in the list defers against a branch that creates it', () => {
  assert.equal(
    ovDecide(fl('scripts/coord/brand-new-module.mjs'), ['scripts/coord/brand-new-module.mjs']),
    'overlap-in-flight',
  );
});

test('overlap surface (plan 4376): no section -> empty surface -> never deferred', () => {
  assert.equal(
    ovDecide('# X\n\nTouches `scripts/coord/queue-drain.mjs`.\n', [
      'scripts/coord/queue-drain.mjs',
    ]),
    null,
  );
});

test('overlap surface (plan 4376): text outside the section is ignored even when the section exists', () => {
  const body = fl('docs/PIPELINE.md') + '\n## Tasks\n\n1. Edit `scripts/coord/queue-drain.mjs`.\n';
  assert.equal(ovDecide(body, ['scripts/coord/queue-drain.mjs']), null);
});

test('overlapIgnorePrefixes (plan 4376): coordination prefixes plus land.overlapIgnorePaths; absent key adds nothing', () => {
  assert.deepEqual(
    overlapIgnorePrefixes({
      coordinationOnlyPathPrefixes: ['docs/handoff/'],
      overlapIgnorePaths: ['docs/FEATURES.md'],
    }),
    ['docs/handoff/', 'docs/FEATURES.md'],
  );
  assert.deepEqual(overlapIgnorePrefixes({ coordinationOnlyPathPrefixes: ['docs/handoff/'] }), [
    'docs/handoff/',
  ]);
});

test('overlap surface (plan 4454): **/index.ts is ignored at any depth, near-misses are not', () => {
  const ignoring = overlapIgnorePrefixes({
    coordinationOnlyPathPrefixes: OV_PREFIXES,
    overlapIgnorePaths: ['**/index.ts'],
  });
  for (const p of [
    'shared/src/index.ts',
    'frontend/src/lib/treatment-guides/index.ts',
    'index.ts',
  ]) {
    assert.equal(ovDecide(fl(p), [p], ignoring), null, p);
  }
  for (const p of ['shared/src/index.tsx', 'shared/src/reindex.ts', 'shared/src/index.ts.bak']) {
    assert.equal(ovDecide(fl(p), [p], ignoring), 'overlap-in-flight', p);
  }
});

test('overlap surface (plan 4376): an overlap-ignored path alone never defers; with a real file it does, naming only the real file', () => {
  const ignoring = overlapIgnorePrefixes({
    coordinationOnlyPathPrefixes: OV_PREFIXES,
    overlapIgnorePaths: ['docs/FEATURES.md'],
  });
  assert.equal(ovDecide(fl('docs/FEATURES.md'), ['docs/FEATURES.md'], ignoring), null);
  // without the ignore list the same pair defers (the status quo the key changes)
  assert.equal(ovDecide(fl('docs/FEATURES.md'), ['docs/FEATURES.md']), 'overlap-in-flight');
  const ctx = buildOverlapContext(
    '/repo',
    [meta({ id: 4301 })],
    new Map([['4300', [{ name: 'worktree-4300-A', fresh: true }]]]),
    ignoring,
    {
      _exec: ovExec({
        tracked: [...OV_TRACKED, OV_IN_PROGRESS_4300],
        diffs: { 'worktree-4300-A': ['docs/FEATURES.md', 'scripts/coord/queue-drain.mjs'] },
        bodies: [fl('docs/FEATURES.md', 'scripts/coord/queue-drain.mjs')],
      }),
      log: () => {},
      nowMs: OV_NOW,
    },
  );
  const r = selectEligible([meta({ id: 4301 })], { overlap: ctx });
  assert.equal(r.excluded[0]?.exclude, 'overlap-in-flight');
  assert.match(r.excluded[0].reason, /on 1 path\(s\) \(scripts\/coord\/queue-drain\.mjs\)/);
  assert.doesNotMatch(r.excluded[0].reason, /FEATURES/);
});

test('overlap surface (plan 4376): a deep folder entry defers against a file under it', () => {
  assert.equal(
    ovDecide(fl('backend/scripts/data-pipeline/tag_rulebook/'), [
      'backend/scripts/data-pipeline/tag_rulebook/extractor-qualifier-axes.frozen.txt',
    ]),
    'overlap-in-flight',
  );
});

// plan 4398 C1: in a LOCAL view a bounced-out plan with a built branch is a land-only item that
// says why; the cloud view keeps excluding it (plan 4374).
test('plan 5282: a stale bounce count alone no longer makes a plan local land-only', () => {
  const content = landHandoffPlan({ cloud: 'true', carrier: false, note: false, bounces: 2 });
  const local = parseDrainMeta('4255-X-test.md', content, { requestedLane: 'fable' });
  assert.equal(local.localLandOnly, false);
  const cloud = parseDrainMeta('4255-X-test.md', content, FABLE_FULL);
  assert.notEqual(cloud.exclude, 'land-bounced');
});

test('plan 4398: below the bounce cap, or with no built branch, a local view is NOT land-only', () => {
  const once = parseDrainMeta(
    '4255-X-test.md',
    landHandoffPlan({ cloud: 'true', carrier: false, note: false, bounces: 1 }),
    { requestedLane: 'fable' },
  );
  assert.equal(once.localLandOnly, false);
  const noBranch = parseDrainMeta(
    '4255-X-test.md',
    landHandoffPlan({ cloud: 'true', carrier: false, note: false, bounces: 2, adopt: null }),
    { requestedLane: 'fable' },
  );
  assert.equal(noBranch.localLandOnly, false);
  assert.equal(selectEligible([noBranch], {}).next.landOnly, undefined);
});

test('plan 4398 (review 5f6704/4e97de): a completed hand-off hand-flipped to landCloudExec:false is land-only in a LOCAL view', () => {
  const content = landHandoffPlan({
    cloud: 'true',
    carrier: false,
    note: true,
    extra: '',
  }).replace('adoptBranch:', 'landCloudExec: false\nadoptBranch:');
  const local = parseDrainMeta('4255-X-test.md', content, { requestedLane: 'fable' });
  assert.equal(local.localLandOnly, true);
  const r = selectEligible([local], {});
  assert.equal(r.next.landOnly, true);
  assert.equal(r.next.landLocalOnly, true);
});

test('plan 4398 (review ee9610): a bare landCloudExec:false beside an adoptBranch with NO hand-off note is NOT land-only', () => {
  // adoptBranch alone may name a half-built plan-3111 continuation — never dispatch it land-only.
  const content = landHandoffPlan({
    cloud: 'true',
    carrier: false,
    note: false,
    extra: '',
  }).replace('adoptBranch:', 'landCloudExec: false\nadoptBranch:');
  const local = parseDrainMeta('4255-X-test.md', content, { requestedLane: 'fable' });
  assert.equal(local.localLandOnly, false);
  assert.equal(selectEligible([local], {}).next.landOnly, undefined);
});

test('plan 4398 (review 30e490/8653e2): a CLOUD view excludes a completed hand-off hand-flipped to landCloudExec:false, even with cloudExec:true', () => {
  const content = landHandoffPlan({ cloud: 'true', carrier: false, note: true, extra: '' }).replace(
    'adoptBranch:',
    'landCloudExec: false\nadoptBranch:',
  );
  const cloud = parseDrainMeta('4255-X-test.md', content, FABLE_FULL);
  assert.equal(cloud.exclude, 'land-local-only');
  assert.match(cloud.excludeReason, /landCloudExec: false/);
});

// plan 4534: only explicit no-spend Claude prose supplies a missing figure.
for (const phrase of [
  'model: subscription-authenticated computation',
  ' Not billed',
  ' no model spend',
  ' no Claude spend',
  ' no LLM spend',
]) {
  test(`plan 4534: split Claude ${phrase} is known zero`, () => {
    const cost = parseCost(`Cash $0 · Claude${phrase.startsWith('model') ? '/' : ''}${phrase}`);
    assert.equal(cost.unknown, false);
    assert.deepEqual(cost.claude, { usd: 0, over: false });
  });
}
test('plan 4534: bare Claude and figure-less Cash remain malformed', () => {
  assert.equal(parseCost('Cash $0 · Claude').unknown, true);
  assert.equal(parseCost('Cash · Claude subscription').unknown, true);
});

for (const forecast of [
  'Cash $0 · Claude subscription estimate TBD',
  'Cash $0 · Claude TBD (subscription-billed computation)',
]) {
  test(`review F1: uncertain Claude prose remains malformed: ${forecast}`, () => {
    const cost = parseCost(forecast);
    assert.equal(cost.unknown, true);
    assert.equal(cost.split, true);
    assert.equal(cost.claude, null);
  });
}

test('plan 4864: a cloud-built plan bounced once and hand-flipped is local land-only', () => {
  const content =
    landHandoffPlan({ cloud: 'true', carrier: false, note: false, bounces: 1 }).replace(
      'adoptBranch:',
      'landCloudExec: false\nadoptBranch:',
    ) + '\n## Cloud-land bounce 2026-10-14\nBuilt and pushed.\n';
  const cloud = parseDrainMeta('4255-X-test.md', content, FABLE_FULL);
  assert.equal(cloud.exclude, 'land-local-only');
  assert.match(cloud.excludeReason, /landCloudExec: false/);
  const local = parseDrainMeta('4255-X-test.md', content, { requestedLane: 'fable' });
  assert.equal(local.exclude, null, local.excludeReason);
  assert.equal(local.localLandOnly, true);
  const r = selectEligible([local], {});
  assert.equal(r.next.landOnly, true);
  assert.equal(r.next.landLocalOnly, true);
  assert.equal(r.next.adoptBranch, 'worktree-4255-X-test');
});

test('review f1170b refuses missing and empty cloud env values', () => {
  withReadyDir((dir) => {
    for (const args of [['--cloud', '--env'], ['--cloud', '--env='], ['--ready']]) {
      const result = runQueueDrain(dir, args);
      assert.equal(result.code, 2, JSON.stringify(args));
      assert.match(result.stderr, /missing its value/);
    }
  });
});

test('categorized batch member paths resolve and the local view offers the train', () => {
  withSuperpowersDirs(({ readyDir, batchesDir }) => {
    writeBatchMdFixture(batchesDir, 'batch-category', { members: ['2600'] });
    mkdirSync(join(readyDir, 'infra'));
    writeFileSync(join(readyDir, 'infra', '2600-Infra-held.md'), cliPlanBody({}));
    const res = runQueueDrain(readyDir, []);
    const expectedPath = 'docs/superpowers/plans/ready/infra/2600-Infra-held.md';
    assert.deepEqual(res.json.runnableBatches[0].memberPaths, [expectedPath]);
    const local = localEligibility(res.json, { exists: (p) => p === expectedPath });
    assert.deepEqual(
      local.localBatches.map((b) => b.slug),
      ['batch-category'],
    );
    assert.deepEqual(local.warnings, []);
  });
});

// Plan 5451: the public oracle propagates each member's existing environment gate
// across the whole train; no second batch transport oracle is needed.
for (const lanes of [
  ['sol', 'sol'],
  ['sol', 'claude'],
  ['claude', 'sol'],
]) {
  for (const [context, args] of [
    ['local', []],
    ['full', ['--cloud', '--env', 'full']],
    ['trusted', ['--cloud']],
  ]) {
    test(`CLI batch ${lanes.join('+')} in ${context}: environment eligibility is all-or-nothing`, () => {
      withSuperpowersDirs(({ readyDir, batchesDir }) => {
        writeBatchMdFixture(batchesDir, 'batch-5451', { members: ['2600', '2601'] });
        for (const [i, lane] of lanes.entries()) {
          const body = cliPlanBody({ cloud: 'true' }).replace(
            'summary: cli test',
            `summary: cli test\nexecModel: ${lane}\nstage: specced\nspecReview: abc1234`,
          );
          writeFileSync(join(readyDir, `${2600 + i}-Infra-member.md`), body);
        }
        const res = runQueueDrain(readyDir, args);
        assert.ok(res.json, res.stderr);
        if (context === 'trusted') {
          assert.deepEqual(res.json.runnableBatches, []);
          assert.equal(res.json.skippedBatches.length, 1);
          assert.deepEqual(
            res.json.skippedBatches[0].blockers,
            lanes.flatMap((lane, i) =>
              lane === 'sol' ? [{ id: String(2600 + i), cause: 'sol-env-trusted' }] : [],
            ),
          );
        } else {
          assert.deepEqual(
            res.json.runnableBatches.map((b) => b.slug),
            ['batch-5451'],
          );
          assert.deepEqual(res.json.skippedBatches, []);
        }
        assert.equal(res.code, 1, 'no sibling may escape the batch hold into a single-plan pick');
        assert.equal(res.json.next, undefined);
      });
    });
  }
}

import { recordCloudHandback } from './cloud-land-lib.mjs';

test('5529: hand-back exclusion preserves land-local-only precedence and local execution', () => {
  let body = landHandoffPlan({ cloud: 'true', carrier: false, note: true, extra: '' }).replace(
    'adoptBranch:',
    'landCloudExec: false\nadoptBranch:',
  );
  for (let i = 0; i < 2; i++)
    body = recordCloudHandback(body, {
      at: '2026-10-30T00:00:00.000Z',
      session: 'cloud',
      destination: 'ready/',
      reason: 'needs local work',
    });
  assert.equal(parseDrainMeta('4255-X-test.md', body, FABLE_FULL).exclude, 'land-local-only');
  const building = body
    .replace('landCloudExec: false', 'landCloudExec: true')
    .replace('## Cloud-land hand-off', '## Past hand-off');
  const cloud = parseDrainMeta('4255-X-test.md', building, FABLE_FULL);
  assert.equal(cloud.exclude, 'cloud-handbacks');
  const local = parseDrainMeta('4255-X-test.md', building, { requestedLane: 'fable' });
  assert.equal(local.exclude, null);
  const result = selectEligible([local], {});
  assert.equal(result.next.landOnly, undefined);
  assert.equal(result.next.cloudHandbacksExhausted, true);
  assert.equal(localEligibility(result, { exists: () => true }).localOnly.length, 1);
});

test('5529: exhausted batch member keeps the train local and names the cloud blocker', () => {
  withSuperpowersDirs(({ readyDir, batchesDir }) => {
    writeBatchMdFixture(batchesDir, 'batch-handback', { members: ['2600', '2601'] });
    writeFileSync(
      join(readyDir, '2600-Infra-a.md'),
      cliPlanBody({ cloud: 'true' }).replace(
        'cloudExec: true',
        'cloudExec: true\ncloudHandbacks: 2',
      ),
    );
    writeFileSync(join(readyDir, '2601-Infra-b.md'), cliPlanBody({ cloud: 'true' }));
    const local = runQueueDrain(readyDir, []);
    assert.deepEqual(
      local.json.runnableBatches.map((b) => b.slug),
      ['batch-handback'],
    );
    const view = localEligibility(local.json, {
      exists: (p) => existsSync(join(readyDir, p.split('/').at(-1))),
    });
    assert.deepEqual(
      view.localBatches.map((b) => b.slug),
      ['batch-handback'],
    );
    assert.deepEqual(view.droppedCloudEligibleBatches, []);
    const cloud = runQueueDrain(readyDir, ['--cloud']);
    assert.deepEqual(cloud.json.runnableBatches, []);
    assert.equal(cloud.json.skippedBatches.length, 1);
    assert.equal(cloud.json.skippedBatches[0].slug, 'batch-handback');
    assert.deepEqual(cloud.json.skippedBatches[0].blockers, [
      { id: '2600', cause: 'cloud-handbacks' },
    ]);
  });
});

// --- plan 6316: one plan-store load per run, one --board run per board, the overlap diff cache ---

// readReadyMetas hands its plan reader to onSnapshot and reuses one it is given, so a run's later
// plan reads (the overlap check, the batch roster, the second --board view) load nothing again.
test('readReadyMetas (plan 6316): a given planIo is read instead of a fresh store load, and onSnapshot hands the reader back', () => {
  const readyPath = 'docs/superpowers/plans/ready/7100-Infra-reuse.md';
  const reads = [];
  const io = {
    source: 'plans',
    sha: 'b'.repeat(40),
    policySha: 'a'.repeat(40),
    exists: () => true,
    list: (dir) => [readyPath].filter((p) => p.startsWith(dir + '/')),
    prefetch: () => {},
    read: (p) => {
      reads.push(p);
      return p === readyPath ? cliPlanBody({ cloud: 'true' }) : null;
    },
  };
  let snap = null;
  // repoRoot names no repo at all: a fresh store load here would throw, so success proves reuse
  const metas = readReadyMetas('unused', {
    repoRoot: join(tmpdir(), 'qdrain-6316-no-such-repo'),
    planIo: io,
    onSnapshot: (s) => {
      snap = s;
    },
  });
  assert.deepEqual(
    metas.map((m) => m.id),
    [7100],
  );
  assert.deepEqual(reads, [readyPath]);
  assert.equal(snap.io, io, 'the very reader is handed back');
  assert.equal(snap.planSha, 'b'.repeat(40));
  assert.equal(snap.originSha, 'a'.repeat(40));
});

// --board prints exactly what the two --env calls print, side by side, in one run.
function boardPlanBody({ browser = false } = {}) {
  const fm = [
    '---',
    'summary: board test',
    'cloudExec: true',
    ...(browser ? ['cloudEnv: browser'] : []),
    '---',
  ];
  return `${fm.join('\n')}\n\n> 🟩 **${MUTATION_BANNER_LABEL}: no** — test.\n> 💰 **Cost forecast:** $0 — no LLM.\n\n# Board test plan\n\nBody.\n`;
}

test('queue-drain CLI --board (plan 6316): full and browser halves equal the --env full and --env browser outputs, exit code is the full one', () => {
  withReadyDir((dir) => {
    writeFileSync(join(dir, '7201-Infra-plain.md'), boardPlanBody());
    writeFileSync(join(dir, '7202-Infra-browser.md'), boardPlanBody({ browser: true }));
    const full = runQueueDrain(dir, ['--cloud', '--env', 'full']);
    const browser = runQueueDrain(dir, ['--cloud', '--env', 'browser']);
    const board = runQueueDrain(dir, ['--cloud', '--board']);
    assert.ok(full.json && browser.json && board.json, 'all three print JSON');
    assert.deepEqual(board.json.full, full.json);
    assert.deepEqual(board.json.browser, browser.json);
    assert.equal('browserError' in board.json, false);
    assert.equal(board.code, full.code);
    // the browser view really differs here, so the halves are not one view printed twice
    assert.notDeepEqual(full.json.eligible, browser.json.eligible);
  });
});

test('queue-drain CLI --board (plan 6316): requires --cloud and refuses --env', () => {
  withReadyDir((dir) => {
    writeFileSync(join(dir, '7201-Infra-plain.md'), boardPlanBody());
    for (const args of [
      ['--board'],
      ['--cloud', '--board', '--env', 'full'],
      ['--local', '--board'],
    ]) {
      const r = runQueueDrain(dir, args);
      assert.equal(r.code, 2, `${args.join(' ')} must fail`);
      assert.match(r.stderr, /--board requires --cloud|mutually exclusive|--local/);
    }
  });
});

// The overlap diff cache. A fake git with real-ish state: remote tips, local objects (a fetch
// brings a tip's object in), commit dates, one merge base, file lists per tip.
const C_REF = 'f'.repeat(40);
const C_MB = 'e'.repeat(40);
const cSha = (c) => c.repeat(40);
const C_IN_PROGRESS = [
  'docs/superpowers/plans/in-progress/4300-A.md',
  'docs/superpowers/plans/in-progress/4310-C.md',
  'docs/superpowers/plans/in-progress/4320-D.md',
];
function cacheGit({
  remote,
  dates,
  diffsBySha,
  failDiff = new Set(),
  present,
  calls,
  bodies,
  lsRemoteFails = false,
}) {
  return (cmd, args, opts = {}) => {
    const a = args.slice(2); // drop `-C <repo>`
    calls.push(a);
    const [verb] = a;
    if (verb === 'ls-tree') return nul([...OV_TRACKED, ...C_IN_PROGRESS]);
    if (verb === 'cat-file' && a[1] === '--batch-check')
      return (
        String(opts.input)
          .split('\n')
          .filter(Boolean)
          .map((s) => (present.has(s) ? `${s} commit 200` : `${s} missing`))
          .join('\n') + '\n'
      );
    if (verb === 'cat-file') return catBatch(bodies);
    if (verb === 'merge-base') return `${C_MB}\n`;
    if (verb === 'ls-remote') {
      if (lsRemoteFails) throw new Error('ls-remote failed');
      return a
        .filter((x) => x.startsWith('refs/heads/'))
        .map((r) => r.slice('refs/heads/'.length))
        .filter((n) => remote[n])
        .map((n) => `${remote[n]}\trefs/heads/${n}\n`)
        .join('');
    }
    if (verb === 'log')
      return (
        a
          .slice(3)
          .map((s) => `${s}\0${dates[s]}`)
          .join('\n') + '\n'
      );
    if (verb === 'fetch') {
      for (const r of a.filter((x) => x.startsWith('+refs/heads/'))) {
        const name = r.slice('+refs/heads/'.length).split(':')[0];
        present.add(remote[name]);
      }
      return '';
    }
    if (verb === 'for-each-ref')
      return a
        .filter((x) => x.startsWith('refs/remotes/origin/'))
        .map((r) => r.slice('refs/remotes/origin/'.length))
        .map((n) => `${n}\0${dates[remote[n]]}\0${remote[n]}\n`)
        .join('');
    if (verb === 'diff') {
      const tip = a[a.length - 1].split('...')[1];
      if (failDiff.has(tip)) throw new Error('diff failed');
      return nul(diffsBySha[tip]);
    }
    throw new Error('unexpected ' + a.join(' '));
  };
}
function cacheScenario() {
  const recent = OV_NOW / 1000 - 60;
  const remote = {
    'worktree-4300-A': cSha('1'),
    'worktree-4310-C': cSha('2'),
    'worktree-4320-D': cSha('3'), // dead: no commit for 7h
  };
  return {
    remote,
    dates: { [cSha('1')]: recent, [cSha('2')]: recent, [cSha('3')]: OV_NOW / 1000 - 7 * 3600 },
    diffsBySha: {
      [cSha('1')]: ['docs/PIPELINE.md'],
      [cSha('2')]: ['backend/x.py'],
      [cSha('3')]: ['docs/PIPELINE.md'],
    },
    present: new Set(),
    bodies: [fl('docs/PIPELINE.md'), fl('backend/x.py')],
  };
}
const cOrigin = (remote) =>
  new Map([
    ['4300', [{ name: 'worktree-4300-A', sha: remote['worktree-4300-A'] }]],
    ['4310', [{ name: 'worktree-4310-C', sha: remote['worktree-4310-C'] }]],
    ['4320', [{ name: 'worktree-4320-D', sha: remote['worktree-4320-D'] }]],
  ]);
const cMetas = () => [meta({ id: 4301 }), meta({ id: 4311 })];
const cVerdicts = (ctx) =>
  selectEligible(cMetas(), { overlap: ctx }).excluded.map((e) => [e.slug ?? e.id, e.exclude]);
function cRun(state, cacheFile, extra = {}) {
  const calls = [];
  const ctx = buildOverlapContext('/repo', cMetas(), cOrigin(state.remote), OV_PREFIXES, {
    ref: C_REF,
    _exec: cacheGit({ ...state, calls, ...extra }),
    log: () => {},
    nowMs: OV_NOW,
    cacheFile,
  });
  const count = (verb) => calls.filter((c) => c[0] === verb).length;
  return { ctx, calls, count };
}
const cTmpCache = () => join(mkdtempSync(join(tmpdir(), 'qdrain-ovcache-')), 'cache.json');

test('buildOverlapContext cache (plan 6316): a warm run with no tip changed fetches nothing and diffs nothing, same verdicts', () => {
  const state = cacheScenario();
  const file = cTmpCache();
  const cold = cRun(state, file);
  assert.equal(cold.count('fetch'), 1);
  assert.equal(cold.count('diff'), 2, 'the two live branches are diffed; the dead one is not');
  assert.ok(existsSync(file), 'the cache is written');
  const warm = cRun(state, file);
  assert.equal(warm.count('fetch'), 0, 'no in-flight branch fetch on a warm run');
  assert.equal(warm.count('diff'), 0, 'no git diff --name-only on a warm run');
  assert.equal(warm.count('merge-base'), 0, 'same master: the merge base comes from the memo');
  assert.deepEqual([...warm.ctx.inFlight].sort(), [...cold.ctx.inFlight].sort());
  assert.deepEqual([...warm.ctx.surfaceById].sort(), [...cold.ctx.surfaceById].sort());
  assert.deepEqual(cVerdicts(warm.ctx), cVerdicts(cold.ctx));
  assert.deepEqual([...cold.ctx.inFlight.keys()].sort(), ['4300', '4310']);
  // the dead branch stays dead on the warm run: its age comes from the local commit object
  assert.equal(warm.ctx.inFlight.has('4320'), false);
});

test('buildOverlapContext cache (plan 6316): with no cache file the run is today’s path exactly', () => {
  const state = cacheScenario();
  const off = cRun(state, null);
  assert.equal(off.count('cat-file'), 1, 'only the candidate-body read; no --batch-check');
  assert.equal(off.count('merge-base'), 0);
  assert.equal(off.count('diff'), 2);
  const again = cRun(state, null);
  assert.equal(again.count('fetch'), 1);
  assert.equal(again.count('diff'), 2);
});

test('buildOverlapContext cache (plan 6316): a failed diff is never cached and is retried next pass', () => {
  const state = cacheScenario();
  const file = cTmpCache();
  const cold = cRun(state, file, { failDiff: new Set([cSha('2')]) });
  assert.deepEqual(
    [...cold.ctx.inFlight.keys()],
    ['4300'],
    'the failed branch contributes nothing',
  );
  const warm = cRun(state, file);
  // its tip object is local since the cold fetch, so it is diffed again locally, not fetched
  assert.equal(warm.count('fetch'), 0);
  const diffs = warm.calls.filter((c) => c[0] === 'diff');
  assert.equal(diffs.length, 1, 'only the uncached branch is diffed again');
  assert.ok(diffs[0].at(-1).endsWith(cSha('2')));
  assert.deepEqual([...warm.ctx.inFlight.keys()].sort(), ['4300', '4310']);
});

test('buildOverlapContext cache (plan 6316): a moved tip is a miss; an unreadable cache file is a miss, never a throw', () => {
  const state = cacheScenario();
  const file = cTmpCache();
  cRun(state, file);
  state.remote['worktree-4300-A'] = cSha('4');
  state.dates[cSha('4')] = OV_NOW / 1000 - 30;
  state.diffsBySha[cSha('4')] = ['docs/OTHER.md'];
  const moved = cRun(state, file);
  assert.equal(moved.count('diff'), 1, 'only the moved branch is diffed');
  assert.deepEqual(moved.ctx.inFlight.get('4300').paths, ['docs/OTHER.md']);
  // the cache keeps only what the pass used: the moved tip's old entry is gone, no size cap needed
  const kept = readFileSync(file, 'utf8');
  assert.equal(kept.includes(cSha('1')), false);
  assert.ok(kept.includes(cSha('4')));
  writeFileSync(file, '{not json');
  const corrupt = cRun(state, file);
  assert.equal(corrupt.count('diff'), 2);
  assert.deepEqual([...corrupt.ctx.inFlight.keys()].sort(), ['4300', '4310']);
});

test('boardViews (plan 6316): a browser view that throws leaves browser null with its message; the full view still prints', () => {
  const full = { eligible: [], excluded: [], originSha: 'a' };
  assert.deepEqual(
    boardViews(full, () => {
      throw new Error('browser view boom');
    }),
    { full, browser: null, browserError: 'browser view boom' },
  );
  const browser = { eligible: [], excluded: [], originSha: 'a' };
  assert.deepEqual(
    boardViews(full, () => browser),
    { full, browser },
  );
});

// plan 6316 review round 4: a commit pushed after the pass's opening ls-remote must still be seen.
test('buildOverlapContext cache (plan 6316): tips are read fresh, so a newer commit than the opening read is fetched and diffed, never judged at the stale local sha', () => {
  const state = cacheScenario();
  const file = cTmpCache();
  cRun(state, file); // every tip object is now local
  const stale = cOrigin(state.remote); // the opening ls-remote, taken before the push below
  state.remote['worktree-4300-A'] = cSha('5');
  state.dates[cSha('5')] = OV_NOW / 1000 - 10;
  state.diffsBySha[cSha('5')] = ['docs/NEW.md'];
  const calls = [];
  const ctx = buildOverlapContext('/repo', cMetas(), stale, OV_PREFIXES, {
    ref: C_REF,
    _exec: cacheGit({ ...state, calls }),
    log: () => {},
    nowMs: OV_NOW,
    cacheFile: file,
  });
  const fetch = calls.find((c) => c[0] === 'fetch');
  assert.ok(
    fetch?.some((x) => x.includes('worktree-4300-A')),
    'the moved branch is fetched',
  );
  assert.deepEqual(ctx.inFlight.get('4300').paths, ['docs/NEW.md']);
});

test('buildOverlapContext cache (plan 6316): a failed fresh-tip read sends every branch down the fetch path', () => {
  const state = cacheScenario();
  const file = cTmpCache();
  cRun(state, file);
  const r = cRun(state, file, { lsRemoteFails: true });
  assert.equal(r.count('fetch'), 1);
  assert.equal(r.count('cat-file'), 1, 'no --batch-check: the local pass did not run');
  assert.deepEqual([...r.ctx.inFlight.keys()].sort(), ['4300', '4310']);
});

// ── plan 6902: the overlap check counts a shared record file only when the fields overlap ────────
// A candidate that declares `seedFields` is not deferred for a data shard (or its sidecar) the
// in-flight branch changed only in OTHER fields. The in-flight side is MEASURED (merge-base blob vs
// tip blob, one cat-file --batch); the table (bookkeeping + groups) is injected, never the repo's.
const SD_DIR = 'backend/src/data/seed';
const SD_JSON = `${SD_DIR}/records/NO/record-7.json`;
const SD_SIDE = `${SD_DIR}/records/NO/record-7.sidecar`;
const SD_TABLE = {
  bookkeeping: {
    verifications: { merge: 'entries', why: 'fixture' },
    dataSource: { merge: 'subkeys', why: 'fixture' },
    statusCheckedAt: { merge: 'latest', why: 'fixture' },
  },
  groups: [
    { name: 'prices', fields: ['prices', 'fees'], why: 'fixture' },
    { name: 'acute', fields: ['hours', 'akutAvailability'], why: 'fixture' },
    // named by the table but carried by no fixture shard yet: still a KNOWN declared name
    { name: 'hospital', fields: ['animalHospital'], why: 'fixture' },
  ],
};
const SD_CFG = {
  seedShardDir: SD_DIR,
  shardIdPattern: 'records/[A-Z]{2}/(record-\\d+)\\.json',
  seedShardFields: SD_TABLE,
};
const SD_BASE = {
  name: 'A',
  websiteUrl: 'http://a.example',
  prices: [1],
  fees: [],
  verifications: [],
  statusCheckedAt: '2026-01-01',
};
const SD_MB = 'c'.repeat(40);
// Runs buildOverlapContext against a fake git whose in-flight branch 4300 changed `diff` paths and
// whose blobs are `base` (merge-base) / `tip` (branch). A doc of `null` is a missing blob, a string a
// raw (maybe malformed) body, an object is JSON-encoded.
function sdContext({
  tip,
  base = SD_BASE,
  diff = [SD_JSON, SD_SIDE],
  surface = [SD_JSON, SD_SIDE],
  seed = overlapSeedConfig(SD_CFG),
  failBlobs = false,
  calls = [],
  copyRefresh = undefined,
  log = () => {},
} = {}) {
  const text = (d) => (d === null || typeof d === 'string' ? d : JSON.stringify(d));
  const inner = ovExec({ tracked: [], diffs: { 'worktree-4300-A': diff } });
  const exec = (cmd, args, opts) => {
    calls.push(args);
    const a = args.join(' ');
    if (a.includes('merge-base')) return `${SD_MB}\n`;
    if (a.includes('cat-file')) {
      if (failBlobs) throw new Error('cat-file failed');
      return catBatch(
        String(opts.input)
          .split('\n')
          .filter(Boolean)
          .map((s) => {
            const [rev, path] = [s.slice(0, s.indexOf(':')), s.slice(s.indexOf(':') + 1)];
            return path === SD_JSON ? text(rev === SD_MB ? base : tip) : null;
          }),
      );
    }
    return inner(cmd, args, opts);
  };
  return buildOverlapContext(
    '/repo',
    [meta({ id: 4301 })],
    new Map([['4300', [{ name: 'worktree-4300-A', fresh: true }]]]),
    OV_PREFIXES,
    {
      planIo: fakePlanIo({
        [OV_IN_PROGRESS_4300]: '# A\n',
        'docs/superpowers/plans/ready/4301-X-test.md': fl(...surface),
      }),
      _exec: exec,
      log,
      nowMs: OV_NOW,
      seed,
      ...(copyRefresh === undefined ? {} : { copyRefresh }),
    },
  );
}
const sdVerdict = (ctx, seedFields) =>
  selectEligible([{ ...meta({ id: 4301 }), seedFields }], { overlap: ctx }).excluded[0] ?? null;
const sdTip = (patch) => ({ ...SD_BASE, ...patch });

test('overlapSeedConfig (plan 6902): needs the dir, the pattern and the table; order.json is no shard', () => {
  assert.equal(overlapSeedConfig({ ...SD_CFG, seedShardFields: null }), null);
  assert.equal(overlapSeedConfig({ ...SD_CFG, seedShardDir: null }), null);
  assert.equal(overlapSeedConfig(null), null);
  const { shardRx, table } = overlapSeedConfig(SD_CFG);
  assert.equal(table, SD_TABLE);
  assert.ok(shardRx.test(SD_JSON));
  assert.equal(shardRx.test(`${SD_DIR}/records/NO/order.json`), false);
  assert.equal(shardRx.test(`${SD_DIR}/chains.json`), false);
  assert.equal(shardRx.test(SD_SIDE), false, 'the sidecar is matched through its .json');
});

test('selectEligible (plan 6902): declared fields disjoint from the measured in-flight fields -> not deferred', () => {
  const ctx = sdContext({
    tip: sdTip({
      websiteUrl: 'http://b.example',
      verifications: [{ n: 1 }],
      statusCheckedAt: '2026-02-02',
    }),
  });
  assert.deepEqual(ctx.inFlight.get('4300').shardFields, {
    [SD_JSON]: ['statusCheckedAt', 'verifications', 'websiteUrl'],
  });
  assert.equal(sdVerdict(ctx, ['prices']), null);
  assert.equal(sdVerdict(ctx, ['prices', 'animalHospital']), null);
});

test('selectEligible (plan 6902): the same field, or a field of the same group, is deferred', () => {
  const web = sdContext({ tip: sdTip({ websiteUrl: 'http://b.example' }) });
  const hit = sdVerdict(web, ['prices', 'websiteUrl']);
  assert.equal(hit.exclude, 'overlap-in-flight');
  assert.match(hit.reason, /in-flight plan 4300/);
  const fees = sdContext({ tip: sdTip({ fees: [{ x: 1 }] }) });
  assert.equal(
    sdVerdict(fees, ['prices']).exclude,
    'overlap-in-flight',
    'prices and fees are one group',
  );
  assert.equal(sdVerdict(fees, ['websiteUrl']), null);
  // a field added or removed by the branch counts as changed
  const added = sdContext({ tip: { ...SD_BASE, animalHospital: true } });
  assert.equal(sdVerdict(added, ['animalHospital']).exclude, 'overlap-in-flight');
  const { websiteUrl: _gone, ...noSite } = SD_BASE;
  const removed = sdContext({ tip: noSite });
  assert.equal(sdVerdict(removed, ['websiteUrl']).exclude, 'overlap-in-flight');
});

test('selectEligible (plan 6902): an unknown declared name (a typo) defers; a table-only name still frees', () => {
  const ctx = sdContext({ tip: sdTip({ websiteUrl: 'http://b.example' }) });
  assert.equal(sdVerdict(ctx, ['prices', 'webstieUrl']).exclude, 'overlap-in-flight');
  assert.equal(sdVerdict(ctx, ['webstieUrl']).exclude, 'overlap-in-flight');
  assert.equal(
    sdVerdict(ctx, ['prices', 'animalHospital']),
    null,
    'in the table, no shard carries it',
  );
  assert.equal(sdVerdict(ctx, ['prices', 'verifications']), null, 'a bookkeeping name is known');
  // a name only a shard carries (not in the table) is known too
  const odd = sdContext({
    base: { ...SD_BASE, oddKey: 1 },
    tip: { ...SD_BASE, oddKey: 1, name: 'B' },
  });
  assert.equal(sdVerdict(odd, ['oddKey']), null);
});

test('buildOverlapContext (plan 7226): a verification entry names exact fields', () => {
  const entry = { verifiedFields: ['websiteUrl', 'hours.periods[0]'], priorValues: { phone: 1 } };
  const ctx = sdContext({ tip: sdTip({ verifications: [entry] }) });
  assert.deepEqual(ctx.inFlight.get('4300').shardFields[SD_JSON], ['verifications']);
  assert.deepEqual(ctx.inFlight.get('4300').shardNamed[SD_JSON], ['hours', 'phone', 'websiteUrl']);
  assert.equal(sdVerdict(ctx, ['akutAvailability']), null);
  assert.equal(sdVerdict(ctx, ['hours']).exclude, 'overlap-in-flight');
  const valueChanged = sdContext({ tip: sdTip({ hours: { mon: '9-17' } }) });
  assert.equal(sdVerdict(valueChanged, ['akutAvailability']).exclude, 'overlap-in-flight');
  assert.equal(sdVerdict(ctx, ['websiteUrl']).exclude, 'overlap-in-flight');
  assert.equal(sdVerdict(ctx, ['prices']), null);
  // a removed entry and a replaced one count the same; an entry kept as is does not
  const kept = { verifiedFields: ['name'] };
  const removed = sdContext({
    base: { ...SD_BASE, verifications: [kept, entry] },
    tip: sdTip({ verifications: [kept] }),
  });
  assert.equal(sdVerdict(removed, ['websiteUrl']).exclude, 'overlap-in-flight');
  const untouched = sdContext({
    base: { ...SD_BASE, verifications: [kept] },
    tip: sdTip({ verifications: [kept], websiteUrl: 'http://b.example' }),
  });
  assert.equal(sdVerdict(untouched, ['name']), null);
  const replaced = sdContext({
    base: { ...SD_BASE, verifications: [{ verifiedFields: ['fees'] }] },
    tip: sdTip({ verifications: [{ verifiedFields: ['fees'], note: 'x' }] }),
  });
  assert.equal(sdVerdict(replaced, ['fees']).exclude, 'overlap-in-flight');
  assert.equal(sdVerdict(replaced, ['prices']), null);
});

test('selectEligible (plan 6902): a plan with no seedFields gets the same code and reason text as without the rule', () => {
  const tip = sdTip({ websiteUrl: 'http://b.example' });
  const withRule = sdVerdict(sdContext({ tip }), null);
  const without = sdVerdict(sdContext({ tip, seed: null }), ['prices']);
  assert.equal(withRule.exclude, 'overlap-in-flight');
  assert.equal(
    without.exclude,
    'overlap-in-flight',
    'no table in the config: every shared shard counts',
  );
  assert.equal(withRule.reason, without.reason);
  assert.equal(
    sdVerdict(sdContext({ tip }), [])?.exclude,
    'overlap-in-flight',
    'an empty list declares nothing',
  );
});

test('selectEligible (plan 6902): any other shared path defers regardless of seedFields, and the reason drops the freed shards', () => {
  const ctx = sdContext({
    tip: sdTip({ websiteUrl: 'http://b.example' }),
    diff: [SD_JSON, SD_SIDE, 'scripts/coord/x.mjs'],
    surface: [SD_JSON, SD_SIDE, 'scripts/coord/x.mjs'],
  });
  const hit = sdVerdict(ctx, ['prices']);
  assert.equal(hit.exclude, 'overlap-in-flight');
  assert.match(hit.reason, /on 1 path\(s\) \(scripts\/coord\/x\.mjs\)/);
  assert.doesNotMatch(hit.reason, /record-7/);
});

test('selectEligible (plan 6902): bookkeeping-only changes never count, and a sidecar-only surface is judged through its shard', () => {
  const ctx = sdContext({
    tip: sdTip({ verifications: [{ n: 1 }], statusCheckedAt: '2026-02-02', dataSource: { a: 1 } }),
    surface: [SD_SIDE],
  });
  assert.equal(sdVerdict(ctx, ['prices']), null);
  assert.equal(
    sdVerdict(ctx, ['verifications']),
    null,
    'a declared bookkeeping field never collides',
  );
});

test('buildOverlapContext (plan 6902): an unreadable, malformed or both-missing blob fails open to deferral', () => {
  const tip = sdTip({ websiteUrl: 'http://b.example' });
  const failed = sdContext({ tip, failBlobs: true });
  assert.deepEqual(
    failed.inFlight.get('4300').paths,
    [SD_JSON, SD_SIDE],
    'the branch still contributes its paths',
  );
  assert.equal(failed.inFlight.get('4300').shardFields, undefined);
  assert.equal(sdVerdict(failed, ['prices']).exclude, 'overlap-in-flight');
  assert.equal(sdVerdict(sdContext({ tip: '{not json' }), ['prices']).exclude, 'overlap-in-flight');
  assert.equal(
    sdVerdict(sdContext({ tip: null, base: null }), ['prices']).exclude,
    'overlap-in-flight',
  );
  assert.equal(sdVerdict(sdContext({ tip: '[1]' }), ['prices']).exclude, 'overlap-in-flight');
});

// plan 8296: a record file the picker could not measure is said out loud; who is skipped is unchanged.
function sdUnmeasured(opts, reasonRx) {
  const lines = [];
  const ctx = sdContext({ ...opts, log: (line) => lines.push(line) });
  assert.equal(lines.length, 1, 'one line per branch');
  assert.match(
    lines[0],
    /^queue-drain: WARNING — worktree-4300-A: 1 of 1 record file\(s\) not measured \(.+\)\.$/,
  );
  assert.match(lines[0], reasonRx);
  const hit = sdVerdict(ctx, ['prices']);
  assert.equal(hit.exclude, 'overlap-in-flight');
  assert.equal(hit.overlap[0].unmeasured, 1, 'the sidecar and its record file count once');
  assert.match(overlapBlockerLine(hit.overlap[0]), /; 1 record file\(s\) not measured$/);
  // a plan that declares no fields is not told: the read changes nothing for it
  for (const none of [null, []]) {
    const plain = sdVerdict(ctx, none);
    assert.equal(plain.exclude, 'overlap-in-flight');
    assert.equal(Object.hasOwn(plain.overlap[0], 'unmeasured'), false);
    assert.doesNotMatch(overlapBlockerLine(plain.overlap[0]), /not measured/);
  }
}

test('buildOverlapContext (plan 8296): a read that throws logs the branch, count and error, and the row carries the count', () => {
  sdUnmeasured(
    { tip: sdTip({ websiteUrl: 'http://b.example' }), failBlobs: true },
    /\(cat-file failed\)/,
  );
});

test('buildOverlapContext (plan 8296): a read that answers missing logs the branch, count and reason, and the row carries the count', () => {
  sdUnmeasured({ tip: null, base: null }, /\(both blobs missing\)/);
});

test('buildOverlapContext (plan 8296): a measured file logs nothing and leaves the row and line as before', () => {
  const lines = [];
  const ctx = sdContext({
    tip: sdTip({ websiteUrl: 'http://b.example' }),
    log: (line) => lines.push(line),
  });
  const hit = sdVerdict(ctx, ['websiteUrl']);
  assert.deepEqual(lines, []);
  assert.equal(Object.hasOwn(hit.overlap[0], 'unmeasured'), false);
  assert.doesNotMatch(overlapBlockerLine(hit.overlap[0]), /not measured/);
});

test('buildOverlapContext (plan 6902): a shard the branch added or deleted changes every field it has', () => {
  const added = sdContext({ base: null, tip: sdTip({}) });
  assert.equal(sdVerdict(added, ['prices']).exclude, 'overlap-in-flight');
  const deleted = sdContext({ tip: null });
  assert.equal(sdVerdict(deleted, ['websiteUrl']).exclude, 'overlap-in-flight');
});

test('buildOverlapContext (plan 6902): no seed option means no blob read at all (today path)', () => {
  const calls = [];
  const ctx = sdContext({ tip: sdTip({ websiteUrl: 'x' }), seed: null, calls });
  assert.equal(calls.filter((c) => c.includes('cat-file')).length, 0);
  assert.equal(calls.filter((c) => c.includes('merge-base')).length, 0);
  assert.equal(ctx.seed, undefined);
  assert.equal(ctx.inFlight.get('4300').shardFields, undefined);
});

test('buildOverlapContext cache (plan 6902): the measured fields ride the diff cache key; only a complete read is stored', () => {
  const state = cacheScenario();
  state.diffsBySha[cSha('1')] = [SD_JSON, SD_SIDE];
  state.bodies = [fl(SD_JSON, SD_SIDE), fl('backend/x.py')];
  const file = cTmpCache();
  const run = (tip) => {
    const calls = [];
    const inner = cacheGit({ ...state, calls });
    const map = {
      [`${C_MB}:${SD_JSON}`]: JSON.stringify(SD_BASE),
      [`${cSha('1')}:${SD_JSON}`]: typeof tip === 'string' ? tip : JSON.stringify(tip),
    };
    const exec = (cmd, args, opts = {}) => {
      if (args[2] === 'cat-file' && args[3] === '--batch' && String(opts.input).includes(SD_DIR)) {
        calls.push(['seed-blobs']);
        return catBatch(
          String(opts.input)
            .split('\n')
            .filter(Boolean)
            .map((s) => (Object.hasOwn(map, s) ? map[s] : null)),
        );
      }
      return inner(cmd, args, opts);
    };
    const ctx = buildOverlapContext('/repo', cMetas(), cOrigin(state.remote), OV_PREFIXES, {
      ref: C_REF,
      _exec: exec,
      log: () => {},
      nowMs: OV_NOW,
      cacheFile: file,
      seed: overlapSeedConfig(SD_CFG),
    });
    return { ctx, reads: calls.filter((c) => c[0] === 'seed-blobs').length };
  };
  // an unparseable tip blob is a failed read: not stored, retried next pass
  const bad = run('{not json');
  assert.equal(bad.reads, 1);
  assert.equal(bad.ctx.inFlight.get('4300').shardFields, undefined);
  assert.equal(run('{not json').reads, 1, 'a failed read is retried next pass');
  const cold = run(sdTip({ websiteUrl: 'http://b.example' }));
  assert.equal(cold.reads, 1);
  assert.deepEqual(cold.ctx.inFlight.get('4300').shardFields, { [SD_JSON]: ['websiteUrl'] });
  const warm = run('{not json'); // would fail if it were read again
  assert.equal(warm.reads, 0, 'a complete measurement is served from the cache');
  assert.deepEqual(warm.ctx.inFlight.get('4300').shardFields, { [SD_JSON]: ['websiteUrl'] });
  // Each older cache shape is re-measured. The bad tip would be skipped on a cache hit.
  for (const missing of ['keys', 'named']) {
    const stored = JSON.parse(readFileSync(file, 'utf8'));
    assert.ok(stored.shardFields.length > 0 && stored.shardFields.every((e) => e[missing]));
    for (const entry of stored.shardFields) delete entry[missing];
    writeFileSync(file, JSON.stringify(stored));
    assert.equal(run('{not json').reads, 1, `an entry without ${missing} is re-measured`);
    const refreshed = run(sdTip({ verifications: [{ verifiedFields: ['hours'] }] }));
    assert.equal(refreshed.reads, 1);
    const cached = run('{not json');
    assert.equal(cached.reads, 0);
    assert.deepEqual(cached.ctx.inFlight.get('4300').shardNamed, { [SD_JSON]: ['hours'] });
  }
});

test('parseDrainMeta (plan 6902): seedFields reaches the meta; absent or empty is null', () => {
  const body = (line) => `---\nstage: specced\n${line}---\n\n${plan({ seed: 'NO' })}`;
  const m = parseDrainMeta('4301-X-test.md', body('seedFields: [prices, fees, animalHospital]\n'));
  assert.deepEqual([...m.seedFields], ['prices', 'fees', 'animalHospital']);
  assert.equal(parseDrainMeta('4301-X-test.md', body('')).seedFields, null);
  assert.equal(parseDrainMeta('4301-X-test.md', body('seedFields: []\n')).seedFields, null);
});

// ── plan 6442: the drain's ported fold rule gives makeArchiveIsShipped's answer ─────────────
// Same bodies through both: blocked-by-lib's factory and readReadyMetas (disk tree, and the
// origin read pinned at a commit), whose `blocker_archived_unshipped` exclusion is the drain's
// "not shipped". A blocker whose chain leaves archive/ reads 'blocked' in the drain (its id is
// in neither archive set), which is the same "not shipped".
import { makeArchiveIsShipped as libIsShipped } from './blocked-by-lib.mjs';

const FOLD_SHIPPED = '**Status:** ✅ COMPLETED 2026-11-19\n';
const foldTo = (t) => `---\nfoldedInto: "${t}"\n---\n\n**Status:** 🗄️ FOLDED into plan ${t}\n`;
const FOLD_PARITY = [
  {
    label: 'folded into a shipped archive',
    files: { 'archive/6406-b.md': foldTo('6418'), 'archive/6418-c.md': FOLD_SHIPPED },
    shipped: true,
  },
  {
    label: 'folded into an unshipped archive',
    files: {
      'archive/6406-b.md': foldTo('6418'),
      'archive/6418-c.md': '**Status:** 🗄️ SUPERSEDED by plan 1\n',
    },
    shipped: false,
  },
  {
    label: 'folded into a plan still in progress',
    files: { 'archive/6406-b.md': foldTo('6418'), 'in-progress/6418-c.md': FOLD_SHIPPED },
    shipped: false,
  },
  {
    label: 'chain B → C → D',
    files: {
      'archive/6406-b.md': foldTo('6407'),
      'archive/6407-c.md': foldTo('6418'),
      'archive/6418-d.md': FOLD_SHIPPED,
    },
    shipped: true,
  },
  {
    label: 'stamped COMPLETED but folded into a plan in progress',
    files: {
      'archive/6406-b.md': `---\nfoldedInto: "6418"\n---\n\n${FOLD_SHIPPED}`,
      'in-progress/6418-c.md': '**Status:** 🔄 IN PROGRESS\n',
    },
    shipped: false,
  },
  {
    label: 'stamped COMPLETED and folded into a shipped archive',
    files: {
      'archive/6406-b.md': `---\nfoldedInto: "6418"\n---\n\n${FOLD_SHIPPED}`,
      'archive/6418-c.md': FOLD_SHIPPED,
    },
    shipped: true,
  },
  {
    label: 'cycle B → C → B',
    files: { 'archive/6406-b.md': foldTo('6407'), 'archive/6407-c.md': foldTo('6406') },
    shipped: false,
  },
  {
    label: 'fold status line, no key',
    files: {
      'archive/6406-b.md': '**Status:** 🗄️ SUPERSEDED by plan 6418 — tasks folded into it.\n',
      'archive/6418-c.md': FOLD_SHIPPED,
    },
    shipped: false,
  },
];

function drainSaysShipped(meta) {
  return meta.exclude !== 'blocker_archived_unshipped' && meta.exclude !== 'blocked';
}

for (const fx of FOLD_PARITY) {
  test(`6442 parity: ${fx.label} — lib, drain tree and drain origin agree (${fx.shipped})`, () => {
    const relById = new Map();
    for (const short of Object.keys(fx.files))
      relById.set(short.match(/\/(\d{3,})-/)[1], `docs/superpowers/plans/${short}`);
    const byRel = Object.fromEntries(
      Object.entries(fx.files).map(([k, v]) => [`docs/superpowers/plans/${k}`, v]),
    );
    assert.equal(libIsShipped(relById, (rel) => byRel[rel])('6406'), fx.shipped);

    const root = mkdtempSync(join(tmpdir(), 'qd-fold-'));
    try {
      const origin = join(root, 'origin.git');
      const work = join(root, 'work');
      const git = (...a) =>
        execFileSync('git', ['-C', work, ...a], { encoding: 'utf8', stdio: 'pipe' });
      execFileSync('git', ['init', '--bare', '-q', '-b', 'master', origin]);
      mkdirSync(work);
      git('init', '-q', '-b', 'master');
      git('config', 'user.email', 't@t.t');
      git('config', 'user.name', 'T');
      git('config', 'commit.gpgsign', 'false');
      git('remote', 'add', 'origin', origin);
      const plans = join(work, 'docs', 'superpowers', 'plans');
      const readyDir = join(plans, 'ready');
      mkdirSync(readyDir, { recursive: true });
      writeFileSync(join(readyDir, '6411-Other-waiter.md'), blockedPlanBody('plan 6406'));
      for (const [short, content] of Object.entries(fx.files)) {
        mkdirSync(join(plans, dirname(short)), { recursive: true });
        writeFileSync(join(plans, short), content);
      }
      git('add', '-A');
      git('commit', '-qm', 'fixture');
      git('push', '-q', 'origin', 'master');

      const [tree] = readReadyMetas(readyDir, { source: 'tree' });
      assert.equal(drainSaysShipped(tree), fx.shipped, `tree: ${JSON.stringify(tree.exclude)}`);
      const [atRef] = readReadyMetas(readyDir, { source: 'origin', repoRoot: work });
      assert.equal(drainSaysShipped(atRef), fx.shipped, `origin: ${JSON.stringify(atRef.exclude)}`);
      // An injected exec routes the origin read through the commit-pinned git reader instead of
      // the plan-store reader; real git behind it.
      const [pinned] = readReadyMetas(readyDir, {
        source: 'origin',
        repoRoot: work,
        _exec: (cmd, args, opts) => execFileSync(cmd, args, opts),
      });
      assert.equal(
        drainSaysShipped(pinned),
        fx.shipped,
        `at-ref: ${JSON.stringify(pinned.exclude)}`,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}

// ── plan 6765: an unblock: tail, a quarter date and the plan's own id are never a blocker ──
test('plan 6765: a cut at unblock: runs per line, so a later Blocked-by line still blocks', () => {
  const m = parseDrainMeta(
    '1790-Other-downstream.md',
    plan({
      extra:
        '**Blocked-by:** plan 1760 landed — unblock: plan 0999 drops out\n**Blocked-by:** plan 1761 still open',
    }),
    { archivedIds: new Set(['1760']) },
  );
  assert.equal(m.exclude, 'blocked');
  assert.match(m.excludeReason, /1761/);
  // with both named blockers archived the line is stale: 0999 (after unblock:) never counted
  const stale = parseDrainMeta(
    '1790-Other-downstream.md',
    plan({
      extra:
        '**Blocked-by:** plan 1760 landed — unblock: plan 0999 drops out\n**Blocked-by:** plan 1761 still open',
    }),
    { archivedIds: new Set(['1760', '1761']) },
  );
  assert.equal(stale.exclude, null);
});

test('plan 6765: a Blocked-by line naming only the plan itself does not exclude it as blocked', () => {
  const m = parseDrainMeta(
    '1790-Other-downstream.md',
    plan({ extra: "**Blocked-by:** plan 1790's own earlier phase landed" }),
  );
  // review round 1 (02c4ad): a self-only line is a stale line, never 'malformed' and never 'blocked'.
  assert.equal(m.exclude, null);
  assert.match(m.staleBlockedBy, /names only this plan itself/);
});

test('plan 6765: a self-only line that also names the operator still waits on the operator', () => {
  const m = parseDrainMeta(
    '1790-Other-downstream.md',
    plan({ extra: "**Blocked-by:** plan 1790's earlier phase, then an operator decision" }),
  );
  assert.equal(m.exclude, 'operator');
});

test('plan 6765: an unblock: inside inline code never cuts the line', () => {
  const m = parseDrainMeta(
    '1790-Other-downstream.md',
    plan({ extra: '**Blocked-by:** plan 1760 landed; `unblock:` note; plan 1761 still open' }),
    { archivedIds: new Set(['1760']) },
  );
  assert.equal(m.exclude, 'blocked');
  assert.match(m.excludeReason, /1761/);
});

test('plan 6765: a cued plan id followed by a quarter label is still a blocker', () => {
  const m = parseDrainMeta(
    '1790-Other-downstream.md',
    plan({ extra: '**Blocked-by:** plan 2041 Q2 rerun must finish' }),
  );
  assert.equal(m.exclude, 'blocked');
  assert.match(m.excludeReason, /2041/);
});

test('plan 6765: a 2027-Q1 date is not read as a plan id', () => {
  const m = parseDrainMeta(
    '1790-Other-downstream.md',
    plan({ extra: '**Blocked-by:** plan 1760 (in flight), then a rerun in 2027-Q1' }),
    { archivedIds: new Set(['1760']) },
  );
  assert.equal(m.exclude, null);
  assert.match(m.staleBlockedBy, /plan 1760 — all archived/);
});

// Plan 6923: the drain reads ids through the shared reader (blocker-ids.mjs), so a plural list and
// `#N` are blockers, and a backticked id or a branch name is not.
test('plan 6923: a plural list "plans 6144 and 6145 land" blocks (it read no id and was malformed before)', () => {
  const m = parseDrainMeta(
    '1790-Other-downstream.md',
    plan({ extra: '**Blocked-by:** plans 6144 and 6145 land' }),
    { archivedIds: new Set(['6144']) },
  );
  assert.equal(m.exclude, 'blocked');
  assert.match(m.excludeReason, /6145/);
});

test('plan 6923: "#6145 lands" blocks while 6145 is open', () => {
  const m = parseDrainMeta(
    '1790-Other-downstream.md',
    plan({ extra: '**Blocked-by:** #6145 lands' }),
  );
  assert.equal(m.exclude, 'blocked');
  assert.match(m.excludeReason, /6145/);
});

test('plan 6923: an id that is only inside a code span does not block', () => {
  const m = parseDrainMeta(
    '1790-Other-downstream.md',
    plan({ extra: '**Blocked-by:** `plan 6145` is context only' }),
  );
  assert.notEqual(m.exclude, 'blocked');
});

test('plan 6923: a branch name in a Blocked-by line names no plan', () => {
  const line = '**Blocked-by:** plan 4320 — adopt branch worktree-4288-x';
  const open = parseDrainMeta('1790-Other-downstream.md', plan({ extra: line }));
  assert.equal(open.exclude, 'blocked');
  assert.match(open.excludeReason, /4320/);
  // with 4320 archived the line has no live blocker left; 4288 (inside the branch name) would still block
  const cleared = parseDrainMeta('1790-Other-downstream.md', plan({ extra: line }), {
    archivedIds: new Set(['4320']),
  });
  assert.equal(cleared.exclude, null);
});

// ── plan 8086: the local view reads stamps from the plan-store snapshot, not numbered MAIN folders ──
const STORE_READY = 'docs/superpowers/plans/ready';
function countingStoreIo(files) {
  const reads = [];
  const io = {
    source: 'plans',
    sha: 'c'.repeat(40),
    policySha: 'a'.repeat(40),
    exists: () => {
      throw new Error('a store view must not probe existence');
    },
    prefetch: () => {},
    list: (dir) => Object.keys(files).filter((p) => p.startsWith(`${dir}/`)),
    read: (p) => {
      reads.push(p);
      const v = files[p];
      if (v instanceof Error) throw v;
      return v === undefined ? null : v;
    },
  };
  return { io, reads };
}
const noDisk = () => {
  throw new Error('a store view must not touch the working tree');
};
const storeOpts = (io) => ({ planSource: 'plans', planIo: io, exists: noDisk, readFile: noDisk });
const storeEntry = (slug, cloudExec, extra = {}) => ({
  slug,
  path: `${STORE_READY}/${slug}.md`,
  cloudExec,
  lane: 'claude',
  ...extra,
});

test('plan 8086: a store view uses supplied stamps with no read and no existence call', () => {
  const { io, reads } = countingStoreIo({});
  const result = localEligibility(
    {
      eligible: [
        storeEntry('f', 'false'),
        storeEntry('u', 'unset'),
        storeEntry('t', 'true'),
        storeEntry('typo', 'yes'),
        storeEntry('nofm', 'no-frontmatter'),
        storeEntry('land', 'true', { landOnly: true, landLocalOnly: true }),
        storeEntry('exhausted', 'true', { cloudHandbacksExhausted: true }),
      ],
    },
    storeOpts(io),
  );
  assert.deepEqual(reads, []);
  assert.deepEqual(
    result.localOnly.map((e) => e.slug),
    ['f', 'u', 'typo', 'nofm', 'land', 'exhausted'],
  );
  assert.deepEqual(result.droppedCloudEligible, [{ slug: 't', lane: 'claude' }]);
  assert.ok(result.localOnly.every((e) => e.lane === 'claude'));
  assert.equal(result.staleDropped.length, 0);
  assert.equal(result.unreadable.length, 0);
  assert.match(result.warnings.join('\n'), /NO USABLE FRONTMATTER/);
  assert.match(result.warnings.join('\n'), /UNRECOGNIZED/);
});

test('plan 8086: a store view reads only a missing or empty stamp, from that path on the same reader', () => {
  const files = {
    [`${STORE_READY}/miss.md`]: cliPlanBody({ cloud: 'false' }),
    [`${STORE_READY}/empty.md`]: cliPlanBody({ cloud: 'true' }),
    [`${STORE_READY}/bare.md`]: cliPlanBody({}),
  };
  const { io, reads } = countingStoreIo(files);
  const result = localEligibility(
    {
      eligible: [
        storeEntry('miss', undefined),
        storeEntry('empty', ''),
        storeEntry('bare', null),
        storeEntry('given', 'false'),
      ],
    },
    storeOpts(io),
  );
  assert.deepEqual(reads, [
    `${STORE_READY}/miss.md`,
    `${STORE_READY}/empty.md`,
    `${STORE_READY}/bare.md`,
  ]);
  assert.deepEqual(
    result.localOnly.map((e) => [e.slug, e.cloudExec]),
    [
      ['miss', 'false'],
      ['bare', 'unset'],
      ['given', 'false'],
    ],
  );
  assert.deepEqual(result.droppedCloudEligible, [{ slug: 'empty', lane: 'claude' }]);
});

test('plan 8086: store read failures name the code; none blames the cwd or a mid-move race', () => {
  const code = (c) => Object.assign(new Error(`${c} boom`), { code: c });
  const { io } = countingStoreIo({
    [`${STORE_READY}/nul.md`]: undefined,
    [`${STORE_READY}/enoent.md`]: code('ENOENT'),
    [`${STORE_READY}/enotdir.md`]: code('ENOTDIR'),
    [`${STORE_READY}/denied.md`]: code('EACCES'),
  });
  const result = localEligibility(
    {
      eligible: ['nul', 'enoent', 'enotdir', 'denied'].map((s) => storeEntry(s, '')),
    },
    storeOpts(io),
  );
  assert.deepEqual(
    result.staleDropped.map((e) => [e.slug, e.code, e.path]),
    [
      ['nul', 'ENOENT', `${STORE_READY}/nul.md`],
      ['enoent', 'ENOENT', `${STORE_READY}/enoent.md`],
      ['enotdir', 'ENOTDIR', `${STORE_READY}/enotdir.md`],
    ],
  );
  assert.deepEqual(
    result.unreadable.map((e) => [e.slug, e.code, e.path]),
    [['denied', 'EACCES', `${STORE_READY}/denied.md`]],
  );
  assert.equal(result.localOnly.length, 0);
  const text = JSON.stringify(result);
  assert.doesNotMatch(text, /WRONG CWD|mid-move|MAIN checkout/);
});

test('plan 8086: a store view with no reader fails closed for an unsupplied stamp only', () => {
  const result = localEligibility(
    { eligible: [storeEntry('given', 'false'), storeEntry('need', '')] },
    { planSource: 'plans', planIo: null, exists: noDisk, readFile: noDisk },
  );
  assert.deepEqual(
    result.localOnly.map((e) => e.slug),
    ['given'],
  );
  assert.deepEqual(
    result.unreadable.map((e) => [e.slug, e.code]),
    [['need', 'NO_PLAN_READER']],
  );
});

test('plan 8086: a tree view keeps its disk checks even when a plan reader is also present', () => {
  const { io } = countingStoreIo({});
  const result = localEligibility(
    { eligible: [storeEntry('gone', 'false')] },
    { planSource: 'tree', planIo: io, exists: () => false },
  );
  assert.equal(result.staleDropped.length, 1);
  assert.equal(result.localOnly.length, 0);
});

const storeBatch = (slug, stamps, extra = {}) => ({
  slug,
  members: stamps.map((_, i) => String(i + 1)),
  memberPaths: stamps.map((_, i) => `${STORE_READY}/${slug}-${i + 1}.md`),
  memberCloudExec: stamps,
  ...extra,
});

test('plan 8086: store batches read only the members without a supplied stamp', () => {
  const files = {
    [`${STORE_READY}/m-2.md`]: cliPlanBody({ cloud: 'false' }),
    [`${STORE_READY}/c-1.md`]: cliPlanBody({ cloud: 'true' }),
    [`${STORE_READY}/c-2.md`]: cliPlanBody({ cloud: 'true' }),
  };
  const { io, reads } = countingStoreIo(files);
  const result = localEligibility(
    {
      runnableBatches: [
        storeBatch('m', ['true', '']),
        storeBatch('c', [undefined, undefined]),
        storeBatch('ex', ['true', 'true'], { memberCloudHandbacksExhausted: [false, true] }),
        storeBatch('l', ['unset', 'false']),
      ],
      skippedBatches: [{ slug: 'held', reason: 'blocked' }],
    },
    storeOpts(io),
  );
  assert.deepEqual(reads, [
    `${STORE_READY}/m-2.md`,
    `${STORE_READY}/c-1.md`,
    `${STORE_READY}/c-2.md`,
  ]);
  assert.deepEqual(
    result.localBatches.map((b) => b.slug),
    ['m', 'ex', 'l'],
  );
  assert.deepEqual(result.localBatches[0].memberCloudExec, ['true', 'false']);
  assert.deepEqual(
    result.droppedCloudEligibleBatches.map((b) => b.slug),
    ['c'],
  );
  assert.match(result.warnings[0], /MIXED cloudExec BATCH m/);
  assert.equal(result.skippedBatches[0].reason, 'blocked');
});

test('plan 8086: a store batch with an unreadable member is withheld with its path and code', () => {
  const code = (c) => Object.assign(new Error(`${c} boom`), { code: c });
  const { io } = countingStoreIo({
    [`${STORE_READY}/nul-1.md`]: undefined,
    [`${STORE_READY}/dir-1.md`]: code('ENOTDIR'),
    [`${STORE_READY}/acc-1.md`]: code('EACCES'),
  });
  const result = localEligibility(
    {
      runnableBatches: ['nul', 'dir', 'acc'].map((s) => storeBatch(s, [''])),
    },
    storeOpts(io),
  );
  assert.equal(result.localBatches.length, 0);
  assert.equal(result.warnings.length, 3);
  assert.match(result.warnings[0], /nul-1\.md.*ENOENT/);
  assert.match(result.warnings[1], /dir-1\.md.*ENOTDIR/);
  assert.match(result.warnings[2], /acc-1\.md.*EACCES/);
  assert.doesNotMatch(result.warnings.join('\n'), /mid-move|WRONG CWD/);
});

test('plan 8086: a populated store passes readReadyMetas, selectEligible and localEligibility with no disk files', () => {
  const files = {
    [`${STORE_READY}/8101-Infra-plain.md`]: cliPlanBody({}),
    [`${STORE_READY}/8102-Infra-false.md`]: cliPlanBody({ cloud: 'false' }),
    [`${STORE_READY}/8103-Infra-cloud.md`]: cliPlanBody({ cloud: 'true' }),
  };
  const { io, reads } = countingStoreIo(files);
  let snap = null;
  const metas = readReadyMetas('unused', {
    repoRoot: join(tmpdir(), 'qdrain-8086-no-such-repo'),
    planIo: io,
    onSnapshot: (s) => {
      snap = s;
    },
  });
  const result = selectEligible(metas);
  const readsBefore = reads.length;
  const local = localEligibility(result, {
    planSource: snap.planSource,
    planIo: snap.io,
    exists: noDisk,
    readFile: noDisk,
  });
  assert.equal(snap.planSource, 'plans');
  assert.equal(reads.length, readsBefore, 'the oracle supplied every stamp: no further read');
  assert.deepEqual(local.localOnly.map((e) => [e.slug, e.cloudExec]).sort(), [
    ['8101-Infra-plain', 'unset'],
    ['8102-Infra-false', 'false'],
  ]);
  assert.deepEqual(
    local.droppedCloudEligible.map((e) => e.slug),
    ['8103-Infra-cloud'],
  );
  assert.equal(local.staleDropped.length, 0);
  assert.equal(local.unreadable.length, 0);
});

// plan 8086 A4: the real CLI against an isolated populated plan store whose MAIN carries NO plain
// `ready/` files (the numbered-folder view), so only the store snapshot can supply the offer.
function withStoreOnlyRepo(files, fn, { batchMembers = null } = {}) {
  const names = Object.keys(files);
  const repo = makeIsolatedRepo({
    prefix: 'qd8086',
    basename: names[0],
    body: files[names[0]],
  });
  try {
    for (const n of names.slice(1)) {
      writeFileSync(join(repo.dir, 'docs/superpowers/plans/ready', n), files[n]);
    }
    if (batchMembers)
      writeBatchMdFixture(join(repo.dir, 'docs/superpowers/batches'), 'batch-8086', {
        members: batchMembers,
      });
    repo.g('add', '-A');
    repo.g('commit', '-qm', 'more plans');
    repo.g('push', '-q', 'origin', 'master');
    seedPlanStore(repo.dir);
    updatePlanStoreManifest(repo.dir, { phase2Complete: true, evidence: { fixture: true } });
    repo.g('rm', '-q', '-r', '--', 'docs/superpowers/plans');
    repo.g('commit', '-qm', 'numbered view: no plain ready files');
    repo.g('push', '-q', 'origin', 'master');
    return fn(repo);
  } finally {
    repo.cleanup();
  }
}
// The sha the fixture published to the plan-store ref on origin (what the CLI reads as its snapshot).
function planStoreTipOf(repo) {
  const tip = repo.g('ls-remote', 'origin', PLANS_REF).split('\t')[0];
  assert.match(tip, /^[0-9a-f]{40}$/, 'the fixture published a plan-store ref');
  return tip;
}
function runLocalCli(repo) {
  const r = spawnSync(
    process.execPath,
    [repo.toolPath('queue-drain.mjs'), '--local', '--no-heal'],
    { cwd: repo.dir, encoding: 'utf8', env: { ...process.env, COORD_MAIN_DIR: repo.dir } },
  );
  let json = null;
  try {
    json = JSON.parse(r.stdout);
  } catch {
    /* reported by the assertions */
  }
  return { code: r.status, json, stderr: r.stderr };
}

test('plan 8086 CLI: --local offers store plans though MAIN has no plain ready files', () => {
  withStoreOnlyRepo(
    {
      '8101-Infra-plain.md': cliPlanBody({}),
      '8102-Infra-false.md': cliPlanBody({ cloud: 'false' }),
      '8103-Infra-cloud.md': cliPlanBody({ cloud: 'true' }),
    },
    (repo) => {
      assert.equal(
        existsSync(join(repo.dir, 'docs/superpowers/plans/ready/8101-Infra-plain.md')),
        false,
      );
      const r = runLocalCli(repo);
      assert.ok(r.json, r.stderr);
      assert.equal(r.json.planSource, 'plans', JSON.stringify(r.json));
      assert.equal(
        r.json.planSha,
        planStoreTipOf(repo),
        'planSha is the published plan-store snapshot',
      );
      assert.deepEqual(
        r.json.localOnly.map((e) => e.slug).sort(),
        ['8101-Infra-plain', '8102-Infra-false'],
        JSON.stringify(r.json),
      );
      assert.deepEqual(
        r.json.droppedCloudEligible.map((e) => e.slug),
        ['8103-Infra-cloud'],
      );
      assert.deepEqual(r.json.staleDropped, []);
      assert.deepEqual(r.json.unreadable, []);
      assert.equal(r.code, 0, r.stderr);
    },
  );
});

test('plan 8086 CLI: --local returns a batch-only store fixture with the existing exit 1', () => {
  withStoreOnlyRepo(
    {
      '8201-Infra-a.md': cliPlanBody({ cloud: 'false' }),
      '8202-Infra-b.md': cliPlanBody({}),
    },
    (repo) => {
      const r = runLocalCli(repo);
      assert.ok(r.json, r.stderr);
      assert.equal(r.json.planSource, 'plans');
      assert.equal(r.json.planSha, planStoreTipOf(repo));
      assert.deepEqual(r.json.localOnly, []);
      assert.deepEqual(r.json.staleDropped, []);
      assert.deepEqual(r.json.unreadable, []);
      assert.deepEqual(
        r.json.localBatches.map((b) => b.slug),
        ['batch-8086'],
      );
      assert.deepEqual(r.json.localBatches[0].memberCloudExec, ['false', 'unset']);
      assert.deepEqual(r.json.warnings, []);
      assert.equal(r.code, 1, r.stderr);
    },
    { batchMembers: ['8201', '8202'] },
  );
});

// ── plan 8138: the overlap check counts DEFINITE paths and frees a shared copy-refresh path only
// when the refresh is proven safe on every contributing in-flight branch. The spec is injected in
// the resolved `land.copyRefresh` shape, never the repo's; nouns are neutral fixtures.
const CR_SPEC = Object.freeze({
  driver: 'copy-refresh-fixture',
  pathPattern: '^data/records/(?<country>[A-Z]{2})/(?<id>item-[0-9]+)\\.json$',
  identity: { country: 'country', id: 'itemId' },
  rows: 'pages',
  rowKey: 'url',
  evidence: ['textSha256', 'renderedAt'],
});
const CR_DRIVER_CMD = 'node scripts/coord/copy-refresh-merge-driver.mjs %O %A %B %P';
const CR_MB = 'd'.repeat(40);
const CR_TIPS = { 'worktree-4300-A': '1'.repeat(40), 'worktree-4300-B': '2'.repeat(40) };
const CR_CODE = 'scripts/tools/x.mjs';
const crPath = (n) => `data/records/SE/item-${String(n).padStart(3, '0')}.json`;
const crText = (doc) => JSON.stringify(doc, null, 2) + '\n';
const crDoc = (path, pages) => {
  const m = /\/([A-Z]{2})\/(item-\d+)\.json$/.exec(path);
  return { country: m[1], itemId: m[2], label: 'X', pages };
};
const crPages = (first = {}) => [
  {
    url: 'https://a.example/',
    kind: 'start',
    textSha256: 'a'.repeat(64),
    renderedAt: '2026-01-01T00:00:00Z',
    ...first,
  },
  { url: 'https://a.example/b', kind: 'info', textSha256: 'b'.repeat(64), renderedAt: null },
];
const crBase = (path) => crText(crDoc(path, crPages()));
// a measured copy refresh: only the first row's evidence pair moved
const crCopy = (path) =>
  crText(crDoc(path, crPages({ textSha256: 'c'.repeat(64), renderedAt: '2026-02-01T00:00:00Z' })));
// a change outside the evidence fields
const crField = (path) => crText(crDoc(path, crPages({ kind: 'staff' })));
const crLine = (path, annotated = false) =>
  '- `' + path + '`' + (annotated ? ' refresh-copies only' : '');
const crBody = (definite, possible = null) =>
  [
    '# X',
    '',
    '## Files this plan changes',
    '',
    ...definite,
    '',
    ...(possible ? ['## Files this plan may change', '', ...possible, ''] : []),
  ].join('\n');

// Runs buildOverlapContext against a fake git. `branches[name] = { diff, tip: { path: text } }`
// (a tip path absent from `tip` reads as crCopy; `null` is a missing blob); `base` overrides the
// merge-base blob per path (default crBase). `attrs` maps path -> merge attribute (default: the
// configured driver); `driverCmd: null` is an unregistered driver.
function crContext({
  bodies = {},
  branches = { 'worktree-4300-A': { diff: [crPath(1)] } },
  base = {},
  attrs = null,
  driverCmd = CR_DRIVER_CMD,
  failBlobs = new Set(),
  failMergeBase = false,
  copyRefresh = CR_SPEC,
  cacheFile = null,
  ref = 'origin/master',
  calls = [],
} = {}) {
  const tipToName = Object.fromEntries(Object.entries(CR_TIPS).map(([n, t]) => [t, n]));
  const blob = (rev, path) => {
    if (rev === CR_MB) return Object.hasOwn(base, path) ? base[path] : crBase(path);
    const tip = branches[tipToName[rev]]?.tip ?? {};
    return Object.hasOwn(tip, path) ? tip[path] : crCopy(path);
  };
  const exec = (cmd, args, opts = {}) => {
    const a = args.slice(2); // drop `-C <repo>`
    calls.push(a);
    const [verb] = a;
    if (verb === 'merge-base') {
      if (failMergeBase) throw new Error('merge-base failed');
      return `${CR_MB}\n`;
    }
    if (verb === 'cat-file' && a[1] === '--batch-check')
      return (
        String(opts.input)
          .split('\n')
          .filter(Boolean)
          .map((s) => `${s} commit 200`)
          .join('\n') + '\n'
      );
    if (verb === 'cat-file') {
      const specs = String(opts.input).split('\n').filter(Boolean);
      const tips = new Set(specs.map((s) => s.slice(0, s.indexOf(':'))));
      if ([...failBlobs].some((n) => tips.has(CR_TIPS[n]))) throw new Error('cat-file failed');
      return catBatch(
        specs.map((s) => blob(s.slice(0, s.indexOf(':')), s.slice(s.indexOf(':') + 1))),
      );
    }
    if (verb === 'check-attr') {
      const paths = String(opts.input).split('\0').filter(Boolean);
      return paths
        .map((p) => `${p}\0merge\0${attrs ? (attrs[p] ?? 'unspecified') : CR_SPEC.driver}\0`)
        .join('');
    }
    if (verb === 'config') {
      if (driverCmd === null) throw new Error('exit 1');
      return `${driverCmd}\n`;
    }
    if (verb === 'ls-remote')
      return Object.keys(branches)
        .map((n) => `${CR_TIPS[n]}\trefs/heads/${n}\n`)
        .join('');
    if (verb === 'log')
      return (
        a
          .slice(3)
          .map((s) => `${s}\0${OV_NOW / 1000 - 60}`)
          .join('\n') + '\n'
      );
    if (verb === 'fetch') return '';
    if (verb === 'for-each-ref')
      return a
        .filter((x) => x.startsWith('refs/remotes/origin/'))
        .map((r) => r.slice('refs/remotes/origin/'.length))
        .map((n) => `${n}\0${OV_NOW / 1000 - 60}\0${CR_TIPS[n]}\n`)
        .join('');
    if (verb === 'diff') {
      const tip = a[a.length - 1].split('...')[1];
      return nul(branches[tipToName[tip]].diff);
    }
    throw new Error('unexpected ' + a.join(' '));
  };
  const files = { [OV_IN_PROGRESS_4300]: '# A\n' };
  for (const [id, body] of Object.entries(bodies))
    files[`docs/superpowers/plans/ready/${id}-X-test.md`] = body;
  return buildOverlapContext(
    '/repo',
    Object.keys(bodies).map((id) => meta({ id: Number(id) })),
    new Map([['4300', Object.keys(branches).map((name) => ({ name, fresh: true }))]]),
    OV_PREFIXES,
    {
      ref,
      planIo: fakePlanIo(files),
      _exec: exec,
      log: () => {},
      nowMs: OV_NOW,
      copyRefresh,
      cacheFile,
    },
  );
}
const crVerdict = (ctx, id = 4301) =>
  selectEligible([meta({ id })], { overlap: ctx }).excluded.find(
    (e) => e.slug === `${id}-X-test`,
  ) ?? null;
const crWaits = (ctx, id) => crVerdict(ctx, id)?.exclude === 'overlap-in-flight';

test('overlap (plan 8138): a declared copy refresh of a file or a folder is freed against a measured copy refresh', () => {
  const file = crContext({ bodies: { 4301: crBody([crLine(crPath(1), true)]) } });
  assert.deepEqual(file.inFlight.get('4300').copyRefresh, {
    [crPath(1)]: [{ branch: 'worktree-4300-A', ok: true, changedRows: 1 }],
  });
  assert.equal(file.copyRefresh.driverRegistered, true);
  assert.equal(file.copyRefresh.attrs[crPath(1)], CR_SPEC.driver);
  assert.equal(crVerdict(file), null, 'a proven copy refresh is no clash');
  const folder = crContext({ bodies: { 4301: crBody([crLine('data/records/SE/', true)]) } });
  assert.equal(crVerdict(folder), null, 'a marked folder covers the file under it');
  // non-vacuity: the same pair without the feature waits
  const off = crContext({ bodies: { 4301: crBody([crLine(crPath(1), true)]) }, copyRefresh: null });
  assert.equal(crWaits(off, 4301), true);
  assert.equal(off.copyRefresh, undefined);
});

test('overlap (plan 8138): the feature off reads no blob, no attribute and no config, and keeps the reason text', () => {
  const calls = [];
  const body = crBody([crLine(crPath(1), true)]);
  const off = crContext({ bodies: { 4301: body }, copyRefresh: null, calls });
  for (const verb of ['cat-file', 'check-attr', 'config', 'merge-base'])
    assert.equal(calls.filter((c) => c[0] === verb).length, 0, verb);
  const unmarked = crContext({ bodies: { 4301: crBody([crLine(crPath(1))]) } });
  assert.equal(crVerdict(off).reason, crVerdict(unmarked).reason);
  assert.match(crVerdict(off).reason, /in-flight plan 4300 \(worktree-4300-A\) on 1 path\(s\)/);
});

test('overlap (plan 8138): uncertain candidate intent keeps the wait', () => {
  const p = crPath(1);
  const cases = {
    'no annotation': crBody([crLine(p)]),
    'file marked, covering folder not': crBody([crLine(p, true), crLine('data/records/SE/')]),
    'folder marked, file not': crBody([crLine('data/records/SE/', true), crLine(p)]),
    'annotation only in the possible section': crBody([crLine(p)], [crLine(p, true)]),
    'a marked definite entry beside an annotation in the possible section': crBody(
      [crLine(p, true)],
      [crLine('data/records/SE/item-099.json', true)],
    ),
    'possible-without-definite': crBody([], [crLine(p, true)]),
    'a duplicate definite section':
      crBody([crLine(p, true)]) + '\n## Files this plan changes\n\n' + crLine(p, true) + '\n',
    'a recovered path on a several-path bullet': crBody([
      '- `data/records/SE/item-099.json` and `' + p + '`',
    ]),
  };
  for (const [label, body] of Object.entries(cases)) {
    const ctx = crContext({ bodies: { 4301: body } });
    assert.equal(crWaits(ctx, 4301), true, label);
    assert.match(crVerdict(ctx).reason, /item-001\.json/, label);
  }
});

test('overlap (plan 8138): an unproven merge keeps the wait (attribute, driver registration)', () => {
  const body = { 4301: crBody([crLine(crPath(1), true)]) };
  assert.equal(crWaits(crContext({ bodies: body, attrs: {} }), 4301), true, 'attribute missing');
  assert.equal(
    crWaits(crContext({ bodies: body, attrs: { [crPath(1)]: 'json-keyed' } }), 4301),
    true,
    'another driver',
  );
  assert.equal(crWaits(crContext({ bodies: body, attrs: { [crPath(1)]: 'set' } }), 4301), true);
  assert.equal(crWaits(crContext({ bodies: body, driverCmd: null }), 4301), true, 'unregistered');
  assert.equal(
    crWaits(crContext({ bodies: body, driverCmd: 'git merge-file %A %O %B' }), 4301),
    true,
    'a registration naming another program',
  );
  assert.equal(crWaits(crContext({ bodies: body }), 4301), false, 'the proven pair is freed');
});

test('overlap (plan 8138): an in-flight change that is not a measured copy refresh keeps the wait', () => {
  const p = crPath(1);
  const body = { 4301: crBody([crLine(p, true)]) };
  const one = (tip, extra = {}) =>
    crContext({ bodies: body, branches: { 'worktree-4300-A': { diff: [p], tip } }, ...extra });
  const verdictOf = (ctx) => ctx.inFlight.get('4300').copyRefresh[p][0];
  const field = one({ [p]: crField(p) });
  assert.equal(crWaits(field, 4301), true, 'a non-evidence field');
  assert.equal(verdictOf(field).ok, false);
  assert.match(verdictOf(field).reason, /changed outside textSha256 and renderedAt/);
  const added = one({}, { base: { [p]: null } });
  assert.equal(crWaits(added, 4301), true, 'added');
  assert.match(verdictOf(added).reason, /added/);
  const deleted = one({ [p]: null });
  assert.equal(crWaits(deleted, 4301), true, 'deleted');
  assert.match(verdictOf(deleted).reason, /deleted/);
  const malformed = one({ [p]: '{not json' });
  assert.equal(crWaits(malformed, 4301), true, 'a malformed blob');
  const unreadable = one({ [p]: null }, { base: { [p]: null } });
  assert.equal(crWaits(unreadable, 4301), true, 'both blobs unreadable');
  const readFails = one({}, { failBlobs: new Set(['worktree-4300-A']) });
  assert.equal(crWaits(readFails, 4301), true, 'the blob read throws');
  assert.match(verdictOf(readFails).reason, /unreadable/);
  const throws = one({}, { failMergeBase: true });
  assert.equal(crWaits(throws, 4301), true, 'the measurement throws');
  assert.match(verdictOf(throws).reason, /measurement failed/);
  assert.deepEqual(throws.inFlight.get('4300').paths, [p], 'the branch keeps its paths');
});

test('overlap (plan 8138): every branch of the in-flight plan that changed the path must be copy-only', () => {
  const p = crPath(1);
  const body = { 4301: crBody([crLine(p, true)]) };
  const mixed = crContext({
    bodies: body,
    branches: {
      'worktree-4300-A': { diff: [p] },
      'worktree-4300-B': { diff: [p], tip: { [p]: crField(p) } },
    },
  });
  assert.deepEqual(
    mixed.inFlight.get('4300').copyRefresh[p].map((v) => [v.branch, v.ok]),
    [
      ['worktree-4300-A', true],
      ['worktree-4300-B', false],
    ],
  );
  assert.deepEqual(mixed.inFlight.get('4300').branches, ['worktree-4300-A', 'worktree-4300-B']);
  assert.equal(crWaits(mixed, 4301), true, 'one branch is not copy-only');
  const both = crContext({
    bodies: body,
    branches: { 'worktree-4300-A': { diff: [p] }, 'worktree-4300-B': { diff: [p] } },
  });
  assert.equal(crWaits(both, 4301), false, 'both branches copy-only');
  // a second branch that never touched the path adds no verdict for it, but its own path counts
  const other = crContext({
    bodies: { 4301: crBody([crLine(p, true), crLine(CR_CODE)]) },
    branches: { 'worktree-4300-A': { diff: [p] }, 'worktree-4300-B': { diff: [CR_CODE] } },
  });
  assert.equal(other.inFlight.get('4300').copyRefresh[p].length, 1);
  assert.match(crVerdict(other).reason, /on 1 path\(s\) \(scripts\/tools\/x\.mjs\)/);
});

test('overlap (plan 8138): a cached diff reuses the stored verdicts and reaches the same verdict', () => {
  const p = crPath(1);
  const file = cTmpCache();
  const run = (tip, copyRefresh = CR_SPEC) => {
    const calls = [];
    const ctx = crContext({
      bodies: { 4301: crBody([crLine(p, true)]) },
      branches: { 'worktree-4300-A': { diff: [p], tip } },
      cacheFile: file,
      ref: C_REF,
      copyRefresh,
      calls,
    });
    const reads = calls.filter((c) => c[0] === 'cat-file' && c[1] === '--batch').length;
    const diffs = calls.filter((c) => c[0] === 'diff').length;
    return { ctx, reads, diffs };
  };
  const cold = run({});
  assert.equal(cold.reads, 1);
  assert.equal(crWaits(cold.ctx, 4301), false);
  const warm = run({ [p]: '{not json' }); // would keep the wait if it were read again
  assert.equal(warm.reads, 0, 'the verdict is served from the cache');
  assert.equal(warm.diffs, 0, 'the diff is served from the cache');
  assert.equal(crWaits(warm.ctx, 4301), false);
  assert.ok(JSON.parse(readFileSync(file, 'utf8')).copyVerdicts.length > 0);
  // another spec is a miss: measured again, and the malformed tip now keeps the wait
  const respec = run({ [p]: '{not json' }, { ...CR_SPEC, evidence: ['renderedAt', 'textSha256'] });
  assert.equal(respec.reads, 1);
  assert.equal(crWaits(respec.ctx, 4301), true);
  // a read that failed is never stored: the next pass reads again
  const failedFile = cTmpCache();
  const failing = () =>
    crContext({
      bodies: { 4301: crBody([crLine(p, true)]) },
      branches: { 'worktree-4300-A': { diff: [p], tip: { [p]: null } } },
      cacheFile: failedFile,
      ref: C_REF,
    });
  assert.equal(crWaits(failing(), 4301), true);
  const stored = JSON.parse(readFileSync(failedFile, 'utf8'));
  assert.deepEqual(stored.copyVerdicts, []);
});

test('overlap (plan 8138): a failed measurement on one path beside a definite code hit keeps the wait and names the code path', () => {
  const [p1, p2] = [crPath(1), crPath(2)];
  const ctx = crContext({
    bodies: { 4301: crBody([crLine(p1, true), crLine(p2, true), crLine(CR_CODE)]) },
    branches: { 'worktree-4300-A': { diff: [p1, p2, CR_CODE], tip: { [p2]: '{not json' } } },
  });
  const verdicts = ctx.inFlight.get('4300').copyRefresh;
  assert.equal(verdicts[p1][0].ok, true, 'the other path is still measured');
  assert.equal(verdicts[p2][0].ok, false);
  const hit = crVerdict(ctx);
  assert.equal(hit.exclude, 'overlap-in-flight');
  assert.match(hit.reason, /on 2 path\(s\)/);
  assert.match(hit.reason, /scripts\/tools\/x\.mjs/);
  assert.match(hit.reason, /item-002\.json/);
  assert.doesNotMatch(hit.reason, /item-001\.json/, 'the proven path is dropped from the reason');
});

test('overlap (plan 8138): possible-only overlap never defers; definite code overlap still does', () => {
  const ctx = crContext({
    bodies: {
      4301: crBody([crLine('scripts/tools/other.mjs')], [crLine(CR_CODE)]),
      4302: crBody([crLine(CR_CODE)]),
      4303: crBody([crLine('scripts/tools/')], [crLine(CR_CODE)]),
    },
    branches: { 'worktree-4300-A': { diff: [CR_CODE] } },
  });
  assert.deepEqual(ctx.surfaceById.get('4301'), ['scripts/tools/other.mjs']);
  const r = selectEligible([meta({ id: 4301 }), meta({ id: 4302 }), meta({ id: 4303 })], {
    overlap: ctx,
  });
  assert.deepEqual(
    r.eligible.map((e) => e.slug),
    ['4301-X-test'],
    'only the possible-only candidate is selectable',
  );
  assert.deepEqual(
    r.excluded.map((e) => [e.slug, e.exclude]),
    [
      ['4302-X-test', 'overlap-in-flight'],
      ['4303-X-test', 'overlap-in-flight'],
    ],
    'a definite folder covering the possible file wins',
  );
});

test('overlap (plan 8138): a fixture shaped like plan 8116 still waits on its two reader paths', () => {
  const records = Array.from({ length: 24 }, (_, i) => crPath(i + 1));
  const readers = ['tools/reader/lib_reader.py', 'tools/reader/read_items.py'];
  const ctx = crContext({
    bodies: { 4301: crBody([crLine('data/records/SE/', true), ...readers.map((r) => crLine(r))]) },
    branches: { 'worktree-4300-A': { diff: [...records, ...readers] } },
  });
  assert.equal(
    Object.values(ctx.inFlight.get('4300').copyRefresh).every((v) => v[0].ok),
    true,
    'every record change is a measured copy refresh',
  );
  const hit = crVerdict(ctx);
  assert.equal(hit.exclude, 'overlap-in-flight');
  assert.match(
    hit.reason,
    /on 2 path\(s\) \(tools\/reader\/lib_reader\.py, tools\/reader\/read_items\.py\)/,
  );
  const blobReads = [];
  crContext({
    bodies: { 4301: crBody([crLine('data/records/SE/', true)]) },
    branches: { 'worktree-4300-A': { diff: [...records, ...readers] } },
    calls: blobReads,
  });
  assert.equal(
    blobReads.filter((c) => c[0] === 'cat-file' && c[1] === '--batch').length,
    1,
    'ONE blob read per branch for all its matching paths',
  );
  assert.equal(
    blobReads.filter((c) => c[0] === 'check-attr').length,
    1,
    'ONE attribute read per pass',
  );
});

test('overlap (plan 8138): batch members and land hand-offs are untouched; a freed candidate orders as before', () => {
  const ctx = crContext({
    bodies: {
      4301: crBody([crLine(crPath(1), true)]),
      4302: crBody([crLine(crPath(1))]),
      4303: crBody([crLine(crPath(1), true)]),
    },
  });
  const r = selectEligible(
    [meta({ id: 4301 }), meta({ id: 4302 }), meta({ id: 4303, exclude: 'batch' })],
    { overlap: ctx },
  );
  assert.deepEqual(
    r.eligible.map((e) => e.slug),
    ['4301-X-test'],
  );
  assert.deepEqual(
    r.excluded.map((e) => [e.slug, e.exclude]),
    [
      ['4302-X-test', 'overlap-in-flight'],
      ['4303-X-test', 'batch'],
    ],
  );
});

// --- plan 8138 (task 5): the structured blockers on an excluded row ----------------------------

const OV_CLASSIFY = { recordRx: /^seed\/(rec-\d+)\.json$/, dataRoots: ['seed/', 'store/'] };
const ovStructured = (o = {}) => ov({ classify: OV_CLASSIFY, ...o });

test('plan 8138: an excluded overlap row carries one structured entry per blocking plan, in plan-id order', () => {
  const codeFiles = ['a1.py', 'a2.py', 'a3.py', 'a4.py', 'a5.py', 'a6.py', 'a7.py'];
  const r = selectEligible([meta({ id: 4301 })], {
    overlap: ovStructured({
      inFlight: new Map([
        [
          '4310',
          {
            branch: 'br-b1',
            branches: ['br-b1', 'br-b2'],
            paths: ['b.py', 'unrelated.py'],
            branchPaths: { 'br-b1': ['unrelated.py'], 'br-b2': ['b.py'] },
          },
        ],
        [
          '4300',
          {
            branch: 'br-a',
            branches: ['br-a'],
            paths: [...codeFiles, 'seed/rec-1.json', 'seed/rec-1.sidecar', 'store/x.json'],
          },
        ],
      ]),
      surfaceById: new Map([
        ['4301', [...codeFiles, 'b.py', 'seed/rec-1.json', 'seed/rec-1.sidecar', 'store/x.json']],
      ]),
    }),
  });
  const row = r.excluded[0];
  assert.deepEqual(row.overlap, [
    {
      planId: '4300',
      branches: ['br-a'],
      paths: { code: 7, record: 2, data: 1 },
      codePaths: ['a1.py', 'a2.py', 'a3.py', 'a4.py', 'a5.py'],
      codeMore: 2,
    },
    {
      planId: '4310',
      branches: ['br-b2'], // br-b1 changed nothing that is still shared
      paths: { code: 1, record: 0, data: 0 },
      codePaths: ['b.py'],
      codeMore: 0,
    },
  ]);
  // the legacy text is untouched and still names the first blocker
  assert.equal(
    row.reason,
    'overlap-in-flight: declared file surface overlaps in-flight plan 4300 (br-a) on 10 path(s) ' +
      '(a1.py, a2.py, a3.py, a4.py, a5.py, …) and 1 more in-flight plan(s) — deferred until ' +
      'it lands, re-evaluated every pass',
  );
});

test('plan 8138: two candidates with the same first blocker keep their own later blockers', () => {
  const inFlight = new Map([
    ['4300', { branch: 'br-a', paths: ['shared.py', 'x.py', 'y.py'] }],
    ['4310', { branch: 'br-b', paths: ['x.py'] }],
    ['4320', { branch: 'br-c', paths: ['y.py'] }],
  ]);
  const r = selectEligible([meta({ id: 4301 }), meta({ id: 4302 })], {
    overlap: ovStructured({
      inFlight,
      surfaceById: new Map([
        ['4301', ['shared.py', 'x.py']],
        ['4302', ['shared.py', 'y.py']],
      ]),
    }),
  });
  const by = Object.fromEntries(r.excluded.map((e) => [e.slug.slice(0, 4), e.overlap]));
  assert.deepEqual(
    by['4301'].map((b) => [b.planId, b.paths.code]),
    [
      ['4300', 2],
      ['4310', 1],
    ],
  );
  assert.deepEqual(
    by['4302'].map((b) => [b.planId, b.paths.code]),
    [
      ['4300', 2],
      ['4320', 1],
    ],
  );
});

test('plan 8138: without per-branch paths every contributing branch is named; no classify config counts everything as code', () => {
  const r = selectEligible([meta({ id: 4301 })], {
    overlap: ov({
      inFlight: new Map([['4300', { branch: 'b1', branches: ['b1', 'b2'], paths: ['a.py'] }]]),
      surfaceById: new Map([['4301', ['a.py']]]),
    }),
  });
  assert.deepEqual(r.excluded[0].overlap[0].branches, ['b1', 'b2']);
  assert.deepEqual(r.excluded[0].overlap[0].paths, { code: 1, record: 0, data: 0 });
});

test('plan 8138: a row that is not an overlap exclusion has no overlap key (additive JSON)', () => {
  const r = selectEligible([meta({ id: 1, exclude: 'blocked' })]);
  assert.equal('overlap' in r.excluded[0], false);
});

test('plan 8138: the board prints one line per blocking plan and keeps rows with the same first blocker apart', () => {
  const blockers = (...b) =>
    b.map(([planId, code, extra = {}]) => ({
      planId,
      branches: [`br-${planId}`],
      paths: { code, record: 0, data: 0 },
      codePaths: Array.from({ length: Math.min(code, 5) }, (_, i) => `f${i}.py`),
      codeMore: Math.max(0, code - 5),
      ...extra,
    }));
  const excluded = [
    {
      slug: '4301-X-test',
      exclude: 'overlap-in-flight',
      reason: 'overlap-in-flight: legacy text one',
      overlap: blockers(['4300', 7], ['4310', 1]),
    },
    {
      slug: '4302-X-test',
      exclude: 'overlap-in-flight',
      reason: 'overlap-in-flight: legacy text one',
      overlap: blockers(['4300', 2], ['4320', 3]),
    },
  ];
  const out = renderReadyBoard(buildBoard({ claude: { eligible: [], excluded }, stamps: {} }));
  const lines = out.split('\n').filter((l) => l.startsWith('⛔ overlap-in-flight ('));
  assert.equal(lines.length, 4);
  assert.match(
    lines[0],
    /^⛔ overlap-in-flight \(4301\) — blocked by in-flight plan 4300 \(br-4300\): 7 code, 0 record, 0 data; code: f0\.py, f1\.py, f2\.py, f3\.py, f4\.py \+2 more$/,
  );
  assert.match(lines[1], /\(4301\) — blocked by in-flight plan 4310 .*1 code/);
  assert.match(lines[2], /\(4302\) — blocked by in-flight plan 4300 .*2 code/);
  assert.match(lines[3], /\(4302\) — blocked by in-flight plan 4320 .*3 code/);
  assert.doesNotMatch(out, /legacy text one/);
});

test('plan 8138: an older input without the overlap key falls back to the legacy reason footnote', () => {
  const excluded = [
    { slug: '4301-X-test', exclude: 'overlap-in-flight', reason: 'overlap-in-flight: legacy text' },
  ];
  const out = renderReadyBoard(buildBoard({ claude: { eligible: [], excluded }, stamps: {} }));
  assert.match(out, /⛔ overlap-in-flight \(4301\) — overlap-in-flight: legacy text/);
  assert.doesNotMatch(out, /blocked by in-flight plan/);
});

test('CLI (plan 8138): a run with nothing to take lists each excluded plan on stderr; stdout stays one JSON document and exit stays 1', () => {
  withPlansDirs(({ readyDir }) => {
    writeFileSync(
      join(readyDir, '1790-Other-downstream.md'),
      blockedPlanBody('plan 1760 (in flight)'),
    );
    const res = runQueueDrain(readyDir, []);
    assert.equal(res.code, 1);
    assert.ok(res.json?.excluded?.length > 0, 'stdout is still the JSON document');
    assert.match(res.stderr, /queue-drain: excluded 1790-Other-downstream \[blocked\] — /);
  });
});

test('CLI (plan 8138): no empty-run warning when a runnable batch exists', () => {
  withSuperpowersDirs(({ readyDir, batchesDir }) => {
    writeBatchMdFixture(batchesDir, 'batch-y', { members: ['2600', '2601'] });
    writeFileSync(join(readyDir, '2600-Infra-held.md'), cliPlanBody({}));
    writeFileSync(join(readyDir, '2601-Infra-held.md'), cliPlanBody({}));
    const res = runQueueDrain(readyDir, []);
    assert.equal(res.code, 1);
    assert.equal(res.json.runnableBatches.length, 1);
    assert.doesNotMatch(res.stderr, /queue-drain: excluded/);
  });
});

test('CLI (plan 8138): no empty-run warning when a single plan is eligible', () => {
  withReadyDir((dir) => {
    writeFileSync(join(dir, '2600-Infra-ok.md'), cliPlanBody({}));
    const res = spawnSync(
      process.execPath,
      [join(SCRIPTS_DIR, 'queue-drain.mjs'), '--ready', dir, '--no-heal'],
      { encoding: 'utf8' },
    );
    assert.equal(res.status, 0);
    assert.doesNotMatch(res.stderr, /queue-drain: excluded/);
  });
});

// plan 8138: a configured data root decides which shared paths count as `data`; code and tests
// outside every data root stay `code`.
test('plan 8138: a path under a configured data root counts as data, the same path without it counts as code, a test file outside data roots is code', () => {
  const shared = ['data/records/a.json', 'src/app.py', 'tests/test_app.py'];
  const run = (classify) =>
    selectEligible([meta({ id: 4301 })], {
      overlap: ov({
        classify,
        inFlight: new Map([['4300', { branch: 'br-a', paths: shared }]]),
        surfaceById: new Map([['4301', shared]]),
      }),
    }).excluded[0].overlap[0];
  const withRoot = run({ recordRx: null, dataRoots: ['data/records/'] });
  assert.deepEqual(withRoot.paths, { code: 2, record: 0, data: 1 });
  assert.deepEqual(withRoot.codePaths, ['src/app.py', 'tests/test_app.py']);
  assert.deepEqual(run({ recordRx: null, dataRoots: [] }).paths, { code: 3, record: 0, data: 0 });
});

test('overlap (plan 8138): a driver value that only mentions the script keeps the wait', () => {
  for (const driverCmd of [
    'true node scripts/coord/copy-refresh-merge-driver.mjs %O %A %B %P',
    'node scripts/coord/copy-refresh-merge-driver.mjs %O %A %B',
    'node scripts/coord/copy-refresh-merge-driver.mjs %O %A %B %P || true',
    null,
  ]) {
    const ctx = crContext({
      bodies: { 4301: crBody([crLine(crPath(1), true)]) },
      driverCmd,
    });
    assert.equal(ctx.copyRefresh.driverRegistered, false, String(driverCmd));
    assert.equal(crWaits(ctx, 4301), true, String(driverCmd));
  }
  const ok = crContext({ bodies: { 4301: crBody([crLine(crPath(1), true)]) } });
  assert.equal(ok.copyRefresh.driverRegistered, true);
});

test('8138: copy-refresh on leaves declared-field, sidecar, order and priority behaviour unchanged', () => {
  const pick = (r) => ({
    eligible: r.eligible.map((e) => e.slug),
    excluded: r.excluded.map((e) => [e.slug, e.exclude, e.reason]),
  });
  const variants = [undefined, CR_SPEC]; // feature off, then on
  // (a) declared fields: a disjoint set is freed, a colliding one is deferred, on and off alike
  const disjointTip = sdTip({ websiteUrl: 'http://b.example', statusCheckedAt: '2026-02-02' });
  const hitTip = sdTip({ fees: [{ x: 1 }] });
  const verdicts = variants.map((copyRefresh) => ({
    freed: sdVerdict(sdContext({ tip: disjointTip, copyRefresh }), ['prices']),
    deferred: sdVerdict(sdContext({ tip: hitTip, copyRefresh }), ['prices']),
    // (c) a sidecar-only surface is judged through its shard; a non-shard path always defers
    sidecar: sdVerdict(sdContext({ tip: disjointTip, surface: [SD_SIDE], copyRefresh }), [
      'prices',
    ]),
    nonShard: sdVerdict(
      sdContext({
        tip: disjointTip,
        diff: [SD_JSON, `${SD_DIR}/records/NO/order.json`],
        surface: [SD_JSON, `${SD_DIR}/records/NO/order.json`],
        copyRefresh,
      }),
      ['prices'],
    ),
  }));
  assert.equal(verdicts[1].freed, null);
  assert.equal(verdicts[1].sidecar, null);
  assert.equal(verdicts[1].deferred.exclude, 'overlap-in-flight');
  assert.equal(verdicts[1].nonShard.exclude, 'overlap-in-flight');
  assert.deepEqual(verdicts[1], verdicts[0], 'on and off give the same verdicts and reasons');
  // (b) priority first, then the existing sort; the freed candidate keeps its place
  const cands = [
    { ...meta({ id: 4301, cost: '$5' }), seedFields: ['prices'] },
    { ...meta({ id: 4302, cost: '$1' }) },
    { ...meta({ id: 4303, cost: '$9' }), priority: true, priorityTier: 'high' },
  ];
  const [off, on] = variants.map((copyRefresh) =>
    pick(selectEligible(cands, { overlap: sdContext({ tip: disjointTip, copyRefresh }) })),
  );
  assert.equal(off.eligible[0], '4303-X-test', 'priority sorts first');
  assert.ok(off.eligible.includes('4301-X-test'), 'the freed candidate is eligible');
  assert.deepEqual(on, off);
});

// ── plan 8131: valid high priority waives ONLY the file-overlap stamp; mail-closeout is never selected ──
const fm8131 = (keys) => `---\n${keys.join('\n')}\n---\n\n` + plan({ seed: 'NO' });
const HIGH_MAIL_REQUEST = ['priority: high', 'priorityBy: directive mail-request'];
const ov8131 = () =>
  ov({
    inFlight: new Map([['4300', { branch: 'worktree-4300-A', paths: ['scripts/shared.mjs'] }]]),
    surfaceById: new Map(
      ['4301', '4302', '4303', '4304', '4305', '4306'].map((id) => [id, ['scripts/shared.mjs']]),
    ),
  });
const decide8131 = (files, opts = {}) =>
  selectEligible(
    files.map(([name, content]) => parseDrainMeta(name, content, opts)),
    { overlap: ov8131() },
  );

test('plan 8131: attributed high priority stays eligible past a file overlap and carries a waiver note', () => {
  const r = decide8131([
    ['4301-Mail-a.md', fm8131(HIGH_MAIL_REQUEST)],
    ['4302-Other-b.md', fm8131(['priority: high', 'priorityBy: operator 2026-12-01'])],
    ['4303-Other-c.md', fm8131(['priority: medium'])],
    ['4304-Other-d.md', fm8131(['priority: high'])], // unattributed
    ['4305-Other-e.md', fm8131(['priority: hgih', 'priorityBy: directive mail-request'])], // malformed
    ['4306-Other-f.md', fm8131(['priority: low'])],
  ]);
  assert.deepEqual(r.eligible.map((e) => e.slug).sort(), ['4301-Mail-a', '4302-Other-b']);
  for (const e of r.eligible) {
    assert.equal(e.overlapWaived.inId, '4300');
    assert.deepEqual(e.overlapWaived.shared, ['scripts/shared.mjs']);
    assert.match(e.overlapWaivedReason, /overlap waived: valid high priority.*plan 4300/);
  }
  assert.deepEqual(r.excluded.map((e) => [e.slug, e.exclude]).sort(), [
    ['4303-Other-c', 'overlap-in-flight'],
    ['4304-Other-d', 'overlap-in-flight'],
    ['4305-Other-e', 'overlap-in-flight'],
    ['4306-Other-f', 'overlap-in-flight'],
  ]);
});

test('plan 8131: the overlap waiver never lifts another exclusion', () => {
  const r = decide8131([
    [
      '4301-Mail-a.md',
      fm8131(HIGH_MAIL_REQUEST).replace(
        '# Test plan',
        '**Blocked-by:** plan 4300 (in flight)\n\n# Test plan',
      ),
    ],
    ['4302-Mail-b.md', fm8131([...HIGH_MAIL_REQUEST, 'operatorGated: true'])],
  ]);
  assert.equal(r.eligible?.length ?? 0, 0);
  assert.ok(r.excluded.every((e) => e.exclude !== 'overlap-in-flight'));
  assert.ok(r.excluded.every((e) => e.exclude));
});

test('plan 8131: a mail-closeout plan is excluded in every view and wins over a land hand-off', () => {
  const closeout = fm8131([
    ...HIGH_MAIL_REQUEST,
    'phase: mail-closeout',
    'cloudExec: true',
    'adoptBranch: worktree-4301-Mail-a',
    'landCloudExec: true',
  ]);
  for (const opts of [
    {},
    { cloudOnly: true },
    { cloudOnly: true, requestedLane: 'sol' },
    { batchHeldBy: new Map([['4301', 'some-batch']]) },
  ]) {
    const m = parseDrainMeta('4301-Mail-a.md', closeout, opts);
    assert.equal(m.exclude, 'mail-closeout', JSON.stringify(opts));
    assert.match(m.excludeReason, /^mail-closeout: delivered mail-request plan/);
    const r = selectEligible([m], { overlap: ov8131() });
    assert.equal(r.eligible?.length ?? 0, 0);
    assert.equal(r.excluded[0].exclude, 'mail-closeout');
  }
  // A batch containing it is withheld: the member is not takeable.
  const m = parseDrainMeta('4301-Mail-a.md', closeout);
  const other = parseDrainMeta('4302-Other-b.md', fm8131(['priority: medium']));
  const sel = selectEligible([m, other], {
    batches: [{ slug: 'b', lane: '🟩', members: ['4301', '4302'] }],
  });
  assert.equal(sel.runnableBatches?.length ?? 0, 0);
  // A plain plan with another phase value is untouched.
  assert.equal(parseDrainMeta('4306-Other-f.md', fm8131(['phase: build'])).exclude, null);
});
