// New test file justification: the leaf module plan 6244 adds owns the local-leg stamp's refusals,
// which no existing file's front door reaches without a git fixture.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  stampLocalLeg,
  localLegRefusal,
  restoreCloudExecAfterLocalLeg,
} from './cloud-exec-banner.mjs';
import { buildCloudExecAxis } from './stamp-cloud-exec.mjs';

const plan = (fm, banner = '') =>
  `---\nsummary: t\n${fm}---\n\n# T\n\n> 🟩 **SEED-WRITE: NO**\n${banner}\nwork\n`;

test('6244: the door refuses a plan that is not cloudExec: true (a prior false would be lost)', () => {
  const body = plan(
    'cloudExec: false\ncloudExecRubric: 6-yes\n',
    '> ☁️ **cloudExec: false** — x\n',
  );
  assert.match(localLegRefusal(body), /cloudExec: true/);
  assert.throws(() => stampLocalLeg(body, 'x'), /cloudExec: true/);
});

test('6244: the door refuses a plan whose cloudExec banner (a gate override) it would erase', () => {
  const body = plan(
    'cloudExec: true\n',
    '> ☁️ **cloudExec: true — `.claude/` gate overridden** — reason\n',
  );
  assert.match(localLegRefusal(body), /banner/);
  assert.throws(() => stampLocalLeg(body, 'x'), /banner/);
});

test('6244: the door refuses a plan carrying a cloudExecRubric (it would route the false stamp)', () => {
  const body = plan('cloudExec: true\ncloudExecRubric: 6-yes\n');
  assert.match(localLegRefusal(body), /cloudExecRubric/);
  assert.throws(() => stampLocalLeg(body, 'x'), /cloudExecRubric/);
  const blockStyle = plan('cloudExec: true\ncloudExecRubric:\n  - 6-yes\n');
  assert.match(localLegRefusal(blockStyle), /cloudExecRubric/, 'a block-style list counts too');
});

test('6244: stamp and restore round-trip a plain cloud plan byte for byte', () => {
  assert.equal(
    localLegRefusal(plan('cloudExec: True\n')),
    null,
    'case-insensitive, like other readers',
  );
  const body = plan('cloudExec: true\ncloudEnv: full\n');
  assert.equal(localLegRefusal(body), null);
  assert.equal(restoreCloudExecAfterLocalLeg(stampLocalLeg(body, 'x')), body);
});

test('6244: an explicit cloudExec stamp during the cycle clears the restore marker', () => {
  const stamped = stampLocalLeg(plan('cloudExec: true\n'), 'x');
  for (const [target, opts] of [
    ['false', { reason: 'needs the operator Chrome' }],
    ['true', {}],
  ]) {
    const out = buildCloudExecAxis(target, opts).axis.mutateBody(stamped);
    assert.doesNotMatch(out, /cloudExecRestore/, `${target} stamp clears the marker`);
    assert.equal(restoreCloudExecAfterLocalLeg(out), out, 'nothing left to restore');
  }
});
