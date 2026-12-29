// scripts/test-helpers/codex-account-isolation.mjs — keep the operator's Codex account switch out
// of a test process (plan 5588).
//
// The Codex account resolver (`resolveCodexAccount`, scripts/coord/codex-transport.mjs) reads
// `CODEX_ACCOUNT` from the process env and, when that is undefined, from the env file
// coord.config.json names (`codexAccountEnvFile`, or `CODEX_ACCOUNT_ENV_FILE` for one run). A test
// that reaches a Codex spawn without an explicit account (runCodex, sol-run, the GEO chatgpt engine,
// a CLI subprocess that inherits process.env) would otherwise pick up whatever account the operator
// switched to, and its argv and env would change with it.
//
// Call `isolateCodexAccount()` once at the top of such a test file, the same way
// `scrubGitRepoSelectors()` is called. node:test runs each file in its own process, so this covers
// the whole file and every child it spawns with `{ ...process.env }`. An EMPTY `CODEX_ACCOUNT` is the
// resolver's "default account, do not read the file" value; `CODEX_HOME` and
// `CODEX_ACCOUNT_ENV_FILE` are dropped. A test that wants any of them sets it explicitly (in the env
// it passes, or in process.env inside its own try/finally).
//
// The cloud login goes too (plan 9334): with it, a test run on a cloud box would put the plain-HTTPS
// and hook-trust arguments into every fake spawn, and the same test would differ per machine.
import { fileURLToPath } from 'node:url';
import { loadCoordConfig } from '../coord/coord-config.mjs';

const REPO = fileURLToPath(new URL('../..', import.meta.url));

export function isolateCodexAccount(env = process.env) {
  delete env[loadCoordConfig(REPO).codexAuthEnvVar];
  env.CODEX_ACCOUNT = '';
  delete env.CODEX_HOME;
  delete env.CODEX_ACCOUNT_ENV_FILE;
}
