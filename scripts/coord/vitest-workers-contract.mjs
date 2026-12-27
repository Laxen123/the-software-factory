// The vitest worker-count CONTRACT between the scripts-tier launchers and the two package
// vitest configs (plan 5310 S3). Only import generated siblings. The generator copies this file
// byte-for-byte to shared/src/node/, which is what `backend/vitest.config.ts` and
// `frontend/vitest.config.ts` import, so neither config pulls the coord core into its load.
//
// The launchers (queued-run.mjs after test-queue admission, push-tests-runner.mjs for the push
// tests) compute the width once on the child's final env with `vitestWorkerCount`
// (pytest-workers.mjs) and hand it to the child in VITEST_SLOT_WORKERS. A bare
// `vitest run` outside any launcher (pnpm test, watch mode) has no slot, so it falls back to half
// the box's threads under VETAPP_CPU_CAP_PERCENT — what an unqueued run got before — with the
// remote min(4, cpu) ceiling and the VITEST_WORKERS tune-down applied on top.

import { isCloudSession } from './session-env.mjs';

export const VITEST_SLOT_WORKERS_ENV = 'VITEST_SLOT_WORKERS';

const DEFAULT_CPU_CAP_PERCENT = 90;

function positiveInt(raw) {
  if (!/^[0-9]+$/.test(String(raw ?? ''))) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

// The width a launcher handed down, or null when none (absent, empty, zero, not an integer).
export function slotWorkersFromEnv(env = process.env) {
  return positiveInt(env?.[VITEST_SLOT_WORKERS_ENV]);
}

// The bare-run fallback: floor(cpu * cap% / 2), at least 1. An out-of-range cap reads as 100.
export function bareVitestWorkers(cpu, env = process.env) {
  const threads = Math.max(1, Math.floor(Number(cpu) || 1));
  const rawCap = env?.VETAPP_CPU_CAP_PERCENT;
  const parsedCap =
    rawCap === undefined || rawCap === '' ? DEFAULT_CPU_CAP_PERCENT : Number(rawCap);
  const cap = Number.isFinite(parsedCap) && parsedCap > 0 && parsedCap <= 100 ? parsedCap : 100;
  let workers = Math.max(1, Math.floor((threads * cap) / 100 / 2));
  if (isCloudSession(env)) workers = Math.min(workers, Math.min(4, threads));
  const override = positiveInt(env?.VITEST_WORKERS);
  return override !== null && override < workers ? override : workers;
}

// What a vitest config uses: the launcher's number when one was handed down, else the fallback.
export function vitestMaxWorkers(cpu, env = process.env) {
  return slotWorkersFromEnv(env) ?? bareVitestWorkers(cpu, env);
}
