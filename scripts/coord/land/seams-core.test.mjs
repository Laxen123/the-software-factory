// scripts/coord/land/seams-core.test.mjs — the name-pair of scripts/coord/land/seams-core.mjs
// (plan 3961 T1). NEW-FILE JUSTIFICATION: the name-pair of a genuinely new module.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CORE_LAND_SEAM_SPECS, coreSeams, seamResult } from './seams-core.mjs';
import { buildRegistry, optionalEntryKeys } from './registry.mjs';

const ok = () => ({ ok: true });

test('the core seam roster ends with acceptance-check', () => {
  assert.deepEqual(
    CORE_LAND_SEAM_SPECS.map((s) => s.name),
    ['review-marker', 'findings-open', 'conclusion-review', 'acceptance-check'],
  );
});

test('conclusion-review IS registered here as core, at order 2.672 with key "conclusion" (plan 3961 T2.6/D2)', () => {
  // The seam's MECHANISM (an established world-claim may not be overwritten without a fresh
  // adversarial-review verdict) is generic over sharded record files; only the FIELD LIST is
  // project vocabulary, and that now lives at coord.config.json -> land.worldClaimFields
  // (default empty). The two seams nobody disputes are vetapp (status-flip / wiki-checkpoint)
  // stay OUT of the core roster.
  const spec = CORE_LAND_SEAM_SPECS.find((s) => s.name === 'conclusion-review');
  assert.ok(spec, 'conclusion-review must be registered as a core seam');
  assert.equal(spec.key, 'conclusion');
  assert.equal(spec.order, 2.672);
  for (const vetapp of ['status-flip', 'wiki-checkpoint']) {
    assert.ok(!CORE_LAND_SEAM_SPECS.some((s) => s.name === vetapp));
  }
});

test('coreSeams builds registry-valid entries that sort into the documented seam order', () => {
  const built = buildRegistry('landSeams', [
    {
      where: 'core',
      entries: coreSeams({
        review: { check: ok },
        findings: { check: ok },
        conclusion: { check: ok },
        acceptance: { check: ok },
      }),
    },
  ]);
  assert.deepEqual(
    built.map((e) => e.name),
    ['review-marker', 'findings-open', 'conclusion-review', 'acceptance-check'],
  );
  for (const e of built) assert.equal(e.check({}).ok, true);
});

test('coreSeams registers conclusion-review alone when it is the only impl key provided', () => {
  const built = buildRegistry('landSeams', [
    { where: 'core', entries: coreSeams({ conclusion: { check: ok } }) },
  ]);
  assert.deepEqual(
    built.map((e) => e.name),
    ['conclusion-review'],
  );
});

test('the injected check() is what actually runs, and its seam is reported', () => {
  const built = buildRegistry('landSeams', [
    {
      where: 'core',
      entries: coreSeams({
        review: { check: ok },
        findings: { check: () => ({ ok: false, seam: 'FINDINGS_OPEN', message: '3 open' }) },
      }),
    },
  ]);
  const failing = built.find((e) => e.name === 'findings-open');
  assert.deepEqual(failing.check({}), { ok: false, seam: 'FINDINGS_OPEN', message: '3 open' });
  assert.equal(built.find((e) => e.name === 'review-marker').check({}).ok, true);
});

test('an omitted impl key declines that seam — not an error', () => {
  assert.deepEqual(
    coreSeams({ review: { check: ok } }).map((e) => e.name),
    ['review-marker'],
  );
  assert.deepEqual(coreSeams({}), []);
  assert.deepEqual(coreSeams(), []);
});

test('the core roster is frozen data, and each call yields fresh entries', () => {
  assert.ok(Object.isFrozen(CORE_LAND_SEAM_SPECS));
  for (const s of CORE_LAND_SEAM_SPECS) assert.ok(Object.isFrozen(s));
  const a = coreSeams({ review: { check: ok } });
  const b = coreSeams({ review: { check: ok } });
  assert.notEqual(a[0], b[0]);
});

test('only an ABSENT key declines', () => {
  assert.deepEqual(coreSeams({ review: undefined }), []);
  assert.deepEqual(coreSeams({ review: null }), []);
});

// plan 3961 T2 review (key 34fbae): `seamResult` — the `seam()`-shaped-nullable → registry
// `{ok,seam,message}` adapter — used to be a byte-identical private copy in BOTH
// done-worktree.mjs's coreSeamImpls() (review/findings/conclusion) and
// scripts/project/land-seams.mjs's project seams (status-flip/wiki-checkpoint). ONE definition
// here, imported by both, so a later change to the adapter cannot make core and project seams
// emit divergent `ok`/`message` results with nothing to catch it.
test('seamResult adapts a seam()-shaped value to the registry {ok,seam,message} contract', () => {
  assert.deepEqual(seamResult(null), { ok: true, seam: null, message: '' });
  assert.deepEqual(seamResult({ code: 'FINDINGS_OPEN', reason: '3 open' }), {
    ok: false,
    seam: 'FINDINGS_OPEN',
    message: '3 open',
  });
});

test('seamResult emits ONLY the documented shape — no extra field (gpt-review acb447)', () => {
  // The adapter first shipped as `…check(ctx).raw`, unwrapping a field the registry's landSeams
  // contract does not mention. A seam returning the documented { code, reason } shape then
  // yielded `undefined` for `.raw`, and every call site spells its halt as `if (seam)`, so a
  // registered land seam read as CLEARED and the land continued.
  const halted = seamResult({ code: 'X', reason: 'y', payload: { extra: true } });
  assert.deepEqual(Object.keys(halted).sort(), ['message', 'ok', 'seam']);
  assert.equal('raw' in halted, false);
  const cleared = seamResult(null);
  assert.deepEqual(Object.keys(cleared).sort(), ['message', 'ok', 'seam']);
});

// ── plan 4056: the impl-bag relay ──────────────────────────────────────────────────────────────
//
// Before the seam fold this builder produced `{ name, order, check }` and DROPPED everything else.
// That was harmless while `check` was the only field a seam could carry, and became a silent
// swallow the moment the one core-registered seam started declaring a guard, a resume code and a
// marker family: the entry would have reached the registry stripped of all three — always
// applying, never resumable, with no marker to be satisfied by. These cases pin the relay, and
// that it is DERIVED from the registry's own declaration rather than a second hand-written list.

test('plan 4056: coreSeams relays every optional landSeams field from the impl bag, verbatim', () => {
  const applies = () => true;
  const lookup = () => 'FOUND';
  const [entry] = coreSeams({
    conclusion: {
      check: () => ({ ok: true, seam: null, message: '' }),
      applies,
      seamCode: 'SOME_CODE',
      markerFamily: { key: 'fam', lookup, recorder: 'record-fam.mjs' },
    },
  });
  assert.equal(entry.name, 'conclusion-review');
  assert.equal(entry.applies, applies);
  assert.equal(entry.seamCode, 'SOME_CODE');
  assert.deepEqual(entry.markerFamily, { key: 'fam', lookup, recorder: 'record-fam.mjs' });
});

test('plan 4056: the relay allowlist is DERIVED from the registry, so a newly-declared optional field needs no edit here', () => {
  // The bug this guards against is the one this builder actually had: a field declared optional in
  // registry.mjs and forgotten in a hand-copied list here is dropped silently, not refused. Asking
  // the registry for its own list is what makes that impossible — asserted by pinning that EVERY
  // declared optional key survives the relay, whatever that list grows to.
  const bag = { check: () => ({ ok: true, seam: null, message: '' }) };
  for (const key of optionalEntryKeys('landSeams')) bag[key] = { sentinel: key };
  const [entry] = coreSeams({ conclusion: bag });
  for (const key of optionalEntryKeys('landSeams')) {
    assert.deepEqual(entry[key], { sentinel: key }, `optional field "${key}" must be relayed`);
  }
});

test('plan 4056: PRESENCE not truthiness — a falsy-but-present optional field is relayed, not dropped', () => {
  // Dropping it would turn a typo into a seam that always applies.
  const [entry] = coreSeams({ conclusion: { check: () => ({}), applies: 0 } });
  assert.equal(entry.applies, 0);
});
