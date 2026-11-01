// plan 5364 Finding 2 / session decision S1: the ONE cloud-session marker contract.
//
// A cloud session is exactly `CLAUDE_CODE_REMOTE === 'true'` (the value the live fleet exports);
// `'1'`, `'false'`, `'0'`, `''`, whitespace-padded values and unset are all local. `env` is
// injectable so a caller or test never mutates process.env.
//
// Dependency-free leaf: imports nothing. `push-tests-runner.mjs` keeps its own config-driven read
// (every name in `coord.config.json` `pushTests.noWallEnv`, not just this variable), so it stays
// separate on purpose.

export function isCloudSession(env = process.env) {
  return env?.CLAUDE_CODE_REMOTE === 'true';
}
