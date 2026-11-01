// scripts/coord/land/battery-env-scrub.mjs — the scripts battery's env-scrub preload (plan 4421),
// and the ONE home of the list of names it scrubs.
//
// WHY A PRELOAD. During a land the battery runs through queued-run.mjs, whose own admission logic
// legitimately reads LANDING_QUEUE_HEAD (head identity) and the test-queue wait deadline, and that
// wrapper hands its whole env to the command it runs. So the names cannot be dropped from the spawn
// env; they are dropped INSIDE the `node --test` runner instead, by loading this module with
// `--import` before any test file is spawned. Each test file's own process inherits the runner's
// (now scrubbed) env, and inherits the `--import` flag too, which only repeats a no-op.
//
// WHERE IT IS WIRED. The ONE place every scripts-battery argv is built — the 'battery' entry's
// buildArgs in scripts/nightly-windows-suite.mjs — adds BATTERY_ENV_SCRUB_IMPORT_ARG, so the land's [dangling-ok: the project-side battery runner that builds this argv]
// real runs, its DRY trace, its isolation re-runs, the nightly run and the hand-run recipe all carry
// it. (The push-tests runner uses testChildEnv to scrub the same names.)
//
// WHY THE `?scrub` QUERY. Those builders import this module for the argument, and a test imports it
// for the LIST. An import
// with no side effect must stay that way: an importing process may still need these variables. An ES module's identity includes its URL's query string, so the preload is loaded as
// `<this file's URL>?scrub` and only THAT instance scrubs; a plain import never touches process.env.
//
// The push-tests runner imports the same list for testChildEnv, so both entrypoints share it.
// Imports nothing — it runs first in every battery test process.

// LANDING_QUEUE_HEAD: during a land this slug really is the queue head, so an inherited value hands
// every test that asks about "the head" a live answer about the real queue. LAND_ID: the land's own
// gatesProven sidecar. The wait deadline pair and the GATE_LEDGER_* family belong to the run that
// spawned the battery, never to a test inside it.
export const BATTERY_CHILD_ENV_SCRUB = Object.freeze({
  names: Object.freeze([
    'LANDING_QUEUE_HEAD',
    'LAND_ID',
    'TEST_QUEUE_WAIT_DEADLINE_MS',
    'TEST_QUEUE_WAIT_DEADLINE_ANCHOR',
  ]),
  prefixes: Object.freeze(['GATE_LEDGER_']),
});

// The query a preload URL carries (see the header), and the one `node` flag that loads this file
// as the scrubbing preload. A file URL, because a Windows absolute path is not a valid ESM
// specifier; `new URL('?…', …)` replaces any query the importing instance itself carries.
export const SCRUB_QUERY = 'scrub';
export const BATTERY_ENV_SCRUB_PRELOAD_URL = new URL('?scrub', import.meta.url).href;
export const BATTERY_ENV_SCRUB_IMPORT_ARG = `--import=${BATTERY_ENV_SCRUB_PRELOAD_URL}`;

// Deletes every listed name (exact, case-insensitive — Windows env names are) and every name under
// a listed prefix from `env`, in place. Pure over its arguments, so a test passes its own object.
export function scrubBatteryEnv(env, scrub = BATTERY_CHILD_ENV_SCRUB) {
  const names = new Set(scrub.names.map((n) => n.toUpperCase()));
  const prefixes = scrub.prefixes.map((p) => p.toUpperCase());
  for (const key of Object.keys(env)) {
    const upper = key.toUpperCase();
    if (names.has(upper) || prefixes.some((p) => upper.startsWith(p))) delete env[key];
  }
  return env;
}

if (new URL(import.meta.url).searchParams.has(SCRUB_QUERY)) scrubBatteryEnv(process.env);
