#!/usr/bin/env node
// Built-ins only: this check must work before dependencies are installed.
// Compares the running Node with the checkout's root package.json `engines.node` (plan 4879).
// The package.json is read from the checkout ROOT the caller names (cwd for the CLI), never a
// module-relative path: this module ships in the coord kit, whose consumers lay files out their own way.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

/** The root package.json's `engines.node`, or null when the file or the field is absent. */
export function readNodeEngines(dir = process.cwd()) {
  const path = join(dir, 'package.json');
  if (!existsSync(path)) return null;
  return JSON.parse(readFileSync(path, 'utf8')).engines?.node ?? null;
}

export function checkNodeEngines({ nodeVersion, enginesRange }) {
  const fix = 'sync scripts/cloud-env-setup.sh with refresh-cloud-envs.mjs';
  // No declared requirement: nothing to enforce (a checkout that pins no Node never fails here).
  if (enginesRange == null || enginesRange === '') {
    return {
      ok: true,
      message: `NODE-ENGINES: SKIP Node ${nodeVersion}, no engines.node declared`,
    };
  }
  const have = /^(\d+)\.(\d+)\.(\d+)$/.exec(String(nodeVersion));
  const need = /^>=(\d+)\.(\d+)\.(\d+)$/.exec(String(enginesRange));
  if (!need || !have) {
    return {
      ok: false,
      message: `NODE-ENGINES: FAIL Node ${nodeVersion}, engines.node ${enginesRange}; unsupported version/range (expected >=x.y.z); ${fix}`,
    };
  }
  let comparison = 0;
  for (let i = 1; i <= 3 && comparison === 0; i++) {
    comparison = Number(have[i]) - Number(need[i]);
  }
  const ok = comparison >= 0;
  return {
    ok,
    message: `NODE-ENGINES: ${ok ? 'PASS' : 'FAIL'} Node ${nodeVersion}, engines.node ${enginesRange}${ok ? '' : `; ${fix}`}`,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = checkNodeEngines({
    nodeVersion: process.versions.node,
    enginesRange: readNodeEngines(process.cwd()),
  });
  console.log(result.message);
  process.exitCode = result.ok ? 0 : 1;
}
