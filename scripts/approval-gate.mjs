#!/usr/bin/env node
// scripts/approval-gate.mjs — path-compat entry for the generic approval protocol.
// The implementation lives in scripts/coord/approval-gate.mjs; this path is kept
// stable for callers and the narrowly scoped apply permission rule.
// Both numeric-return and process.exitCode-setting entry contracts are supported.
import { main } from './coord/approval-gate.mjs';

try {
  // Assign only a number: an undefined return must preserve process.exitCode.
  // This is the same contract as the other coordination entry shims.
  // Await also preserves errors from asynchronous kind loading.
  // No policy belongs in this entry point.
  // Registry loading, validation and subprocess arguments belong to the core.
  const code = await main(process.argv.slice(2));
  if (typeof code === 'number') process.exitCode = code;
} catch (e) {
  console.error('approval-gate:', e?.message ?? e);
  process.exitCode = 1;
}
