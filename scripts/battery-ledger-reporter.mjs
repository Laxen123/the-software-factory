// scripts/battery-ledger-reporter.mjs — path-compat shim: the real node:test reporter moved to
// scripts/coord/battery-ledger-reporter.mjs (vetapp plan 5063 Group 1, plan 5041). Re-exports
// the reporter (the default export) because it is loaded BY PATH, not imported by name:
// scripts/coord/battery-ledger.mjs resolves this root path through scriptsFileFrom. There is
// no `main` for the mover to wrap, so this shim is written by hand.
export { default } from './coord/battery-ledger-reporter.mjs';
