#!/usr/bin/env node
// scripts/ensure-wiki-merge-driver.mjs — path-compat shim: the real module moved to
// scripts/coord/ensure-wiki-merge-driver.mjs (vetapp plan 5063, carve group 3). It registers the
// wiki merge driver as a side effect of being imported (no exported entry point), and
// package.json `prepare` still runs it BY PATH, so importing the moved module is the whole shim.
import './coord/ensure-wiki-merge-driver.mjs';
