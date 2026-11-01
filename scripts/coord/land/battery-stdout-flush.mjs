// scripts/coord/land/battery-stdout-flush.mjs — the battery stdout-flush preload (plan 4717).
//
// WHY A PRELOAD. On Linux, the test-file child's v8 reporter writes asynchronously to a pipe.
// --test-force-exit calls process.exit() after unpipe, discarding queued tail results even though
// all bodies ran. Blocking writes preserve the report while keeping the timeout hang backstop.
// WHERE IT IS WIRED. nightly-windows-suite.mjs,
// battery-flake-harness.mjs, coord/land/gates-runner.mjs and .github/workflows/ci.yml, [dangling-ok: the project-side battery runners that build this argv]
// beside --test-force-exit.
// WHY THE `?flush` QUERY. Builders import the constants without touching stdout; only the
// query-bearing preload instance changes the test-file child's pipe. Imports nothing.

export const STDOUT_FLUSH_QUERY = 'flush';
export const BATTERY_STDOUT_FLUSH_PRELOAD_URL = new URL('?flush', import.meta.url).href;
export const BATTERY_STDOUT_FLUSH_IMPORT_ARG = `--import=${BATTERY_STDOUT_FLUSH_PRELOAD_URL}`;

export function makeStdoutBlocking(stream = process.stdout, env = process.env) {
  try {
    if (
      env.NODE_TEST_CONTEXT === 'child-v8' &&
      stream._type === 'pipe' &&
      typeof stream._handle?.setBlocking === 'function'
    ) {
      stream._handle.setBlocking(true);
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

if (new URL(import.meta.url).searchParams.has(STDOUT_FLUSH_QUERY)) makeStdoutBlocking();
