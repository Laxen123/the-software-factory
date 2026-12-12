// Justification (plan 6673): the new promotion-route module's own front-door tests, one per
// route; the close-out and date-status callers are covered by their own name-paired tests.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readPlanRecord } from './plan-record.mjs';
import { routeReleasedPlan } from './promotion-route.mjs';

const SPECCED = '---\nstage: specced\nspecReview: abc123def456\n';
const BANNER = '> 🟩 **SEED-WRITE: NO** — test.\n\n> 💰 **Cost forecast:** $0 — no LLM spend.\n\n';
const body = (fm, rest = BANNER) => `${SPECCED}${fm}---\n\n${rest}# Title\n`;

function route(content, { name = '700-Infra-x.md', evidenceGated = [], spend = null } = {}) {
  const warnings = [];
  const out = routeReleasedPlan(readPlanRecord(content, { basename: name }), {
    baseName: name,
    getEvidenceGated: () => evidenceGated,
    getSpendHold: () => spend,
    releasedNote: () => 'date 2026-11-25 reached',
    warn: (l) => warnings.push(l),
  });
  return { out, warnings };
}

test('not specced routes to pending-approval', () => {
  const { out } = route('---\nstage: stub\n---\n\n' + BANNER);
  assert.deepEqual(out, { to: 'pending-approval' });
});

test('no cost banner parks in waiting-operator with an axis-tagged manual text', () => {
  const { out, warnings } = route(body('', '> 🟩 **SEED-WRITE: NO** — test.\n\n'));
  assert.equal(out.to, 'waiting-operator');
  assert.equal(out.unblock, 'manual');
  assert.match(out.gateText, /^\[axis: manual\] .*missing a parseable 💰 Cost forecast banner/);
  assert.ok(warnings.length >= 1);
});

test('evidence: latent on a gated category parks with unblock: decision', () => {
  const { out } = route(body('evidence: latent\n'), {
    name: '710-DQ-latent.md',
    evidenceGated: ['DQ'],
  });
  assert.equal(out.to, 'waiting-operator');
  assert.equal(out.unblock, 'decision');
  assert.match(out.gateText, /evidence: latent/);
});

test('cloudExec false with rubric 6-yes parks under the hold axis', () => {
  const rest =
    BANNER.replace('\n\n', '\n') +
    "> ☁️ **cloudExec: false** — #6: needs the operator's yes for a rerun\n\n";
  const { out } = route(body('cloudExec: false\ncloudExecRubric: [6-yes]\n', rest));
  assert.equal(out.to, 'waiting-operator');
  assert.equal(out.unblock, 'decision');
  assert.match(out.gateText, /^\[axis: hold\] waits for the operator's yes/);
});

test('a spend hold parks under the money axis and names the released note', () => {
  const { out } = route(body('cloudExec: true\n'), {
    spend: { spendHold: { text: 'Cash $50' }, ceiling: 10 },
  });
  assert.equal(out.to, 'waiting-operator');
  assert.equal(out.spendHeld, true);
  assert.equal(out.unblock, 'decision');
  assert.match(
    out.gateText,
    /^\[axis: money\] .*\$10 spend ceiling \(Cash \$50\); date 2026-11-25 reached/,
  );
});

test('a clean specced plan routes to ready', () => {
  const { out, warnings } = route(body(''));
  assert.deepEqual(out, { to: 'ready' });
  assert.deepEqual(warnings, []);
});
