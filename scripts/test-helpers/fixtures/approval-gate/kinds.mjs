// Self-contained stub registry for isolated approval-protocol tests.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const FIXTURE_ROOT = 'scripts/test-helpers/fixtures/approval-gate';

export const fixtureKind = {
  recordsDir: `${FIXTURE_ROOT}/records`,
  expiryDays: 36500,
  items(ctx) {
    if (ctx.gate.proposal !== `${FIXTURE_ROOT}/proposal.json`)
      throw new Error('INVALID_FIXTURE_PROPOSAL');
    return ctx.proposal.items.map((item) => ({
      ...item,
      payloadSha256: ctx.hash(item.payload),
    }));
  },
  fingerprints(ctx) {
    const state = JSON.parse(readFileSync(new URL('./state.json', import.meta.url), 'utf8'));
    return Object.fromEntries(ctx.items.map((item) => [item.id, ctx.hash(state[item.id])]));
  },
  correctedPayload: (ctx) => ctx.correction,
  commands(ctx) {
    const args = [
      fileURLToPath(new URL('./applier.mjs', import.meta.url)),
      '--ids',
      ctx.selected.map((item) => item.id).join(','),
    ];
    return { dryRun: [process.execPath, ...args], apply: [process.execPath, ...args, '--apply'] };
  },
  readDryRun: (ctx) =>
    JSON.parse(ctx.output).map((item) => ({
      id: item.id,
      payloadSha256: ctx.hash(item.payload),
    })),
};

export const kinds = Object.freeze({ 'approval-gate-fixture': fixtureKind });
