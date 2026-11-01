#!/usr/bin/env node
// scripts/coord/sync-cloud-env.mjs — copy the local master env file (default `drain.env`) into ONE
// claude.ai cloud environment's variables box, without ever printing a value.
//
// WHY (plan 4491): the cloud variables box holds the tokens a cloud session needs. The local file
// is the ONE master; the box is rebuilt from it, so a key that exists only in the box is removed on
// the next sync (and only with --allow-remove). A Claude session must never see the values, so this
// is a standalone node process: it reads the file itself and does the write inside a signed-in
// claude.ai tab over the Chrome DevTools Protocol. Engine: scripts/coord/cloud-env-lib.mjs.
// Setup guide for people new to claude.ai/code: docs/coord/cloud-setup.md.
//
// Usage (run from the repository, with a debugging Chrome already open and signed into claude.ai):
//   node scripts/coord/sync-cloud-env.mjs --env <envId>                   # DRY RUN (default)
//   node scripts/coord/sync-cloud-env.mjs --env <envId> --apply           # write the box
//   options: [--file <path>] [--cdp-port <n>] [--marker <tab-url-substring>] [--allow-remove]
//
//   --env <envId>     the cloud environment id (env_ followed by letters and digits).
//   --file <path>     the env file; defaults to coord.config.json's `cloudEnvFile` (default
//                     `drain.env` at the repo root). A file inside the repository must be
//                     untracked AND git-ignored, or the run refuses (exit 9).
//   --cdp-port <n>    the Chrome debugging port; defaults to $CDP_PORT, else 9333.
//   --marker <text>   pick the claude.ai tab whose URL contains this text. Default `claude.ai`.
//                     More than one matching tab is refused (exit 3): tabs signed into different
//                     accounts would otherwise be a guess. Narrow it, or close the extra tabs.
//   --apply           write the box. Without it nothing is written.
//   --dry-run         force a dry run even if --apply is also given.
//   --allow-remove    let a write delete keys that are in the box but not in the file.
//
// What it prints: stdout gets ONE JSON summary (key NAMES added / removed / changed, counts, HTTP
// status codes, the tab URL). stderr gets short status lines. Never a value.
//
// Exit codes:
//   0  dry run: the box already matches the file · apply: written and re-read OK, or no change needed
//   1  the env file is missing or has no keys, or an unexpected error
//   2  bad arguments
//   3  no claude.ai tab matched, or more than one did (see --marker)
//   4  the tab could not be read (closed, navigated, or not responding)
//   5  claude.ai reported an error (not signed in, wrong account for this env id, bad env id)
//   6  apply: the write request was rejected
//   7  apply: refused, the write would remove keys (re-run with --allow-remove if intended)
//   8  apply: the write returned OK but the re-read does not match the file
//   9  the env file is tracked by git or not git-ignored (fix printed; nothing was sent)
//   10 dry run: the box differs from the file (names printed). Run again with --apply.
//   11 a key in the file has an EMPTY value (its name is printed). Fill it in, or comment the line
//      out. Refused on a dry run too, so an untouched copy of drain.env.example never blanks a
//      working token in the box. Nothing was sent. The refusal lives in the shared core
//      (refreshOneBox, kind 'empty-value'), so every tool built on it refuses the same way.

import { existsSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { cdpEndpoint, pageTargets } from './cdp-page.mjs';
import {
  checkEnvFileSafety,
  emptyValueRefusal,
  ENV_ID_RX,
  hasDriftShape,
  parseEnvFile,
  refreshOneBox,
} from './cloud-env-lib.mjs';
import { loadCoordConfig } from './coord-config.mjs';
import { parseFlags } from './parse-flags.mjs';
import { repoRootFrom } from './scripts-anchor.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const LABEL = 'sync-cloud-env';

export const EXIT = Object.freeze({
  OK: 0,
  FILE: 1,
  ARGS: 2,
  TAB: 3,
  UNREADABLE: 4,
  PAGE_ERROR: 5,
  WRITE_REJECTED: 6,
  REFUSED_REMOVE: 7,
  NOT_VERIFIED: 8,
  UNSAFE_FILE: 9,
  DRIFT: 10,
  EMPTY_VALUE: 11,
});

/** Pure: parse argv into `{ env, file, cdpPort, marker, apply, allowRemove }` or `{ error }`. */
export function parseArgs(argv) {
  let flags;
  try {
    ({ flags } = parseFlags(argv, {
      label: LABEL,
      value: ['env', 'file', 'cdp-port', 'marker'],
      boolean: ['apply', 'dry-run', 'allow-remove'],
      requireValues: true,
      positionals: false,
    }));
  } catch (e) {
    return { error: e.message };
  }
  for (const k of ['env', 'file', 'cdp-port', 'marker']) {
    if (k in flags && String(flags[k]).startsWith('--'))
      return { error: `--${k} got a flag-shaped value: ${flags[k]}` };
  }
  if (!('env' in flags)) return { error: 'missing --env <envId>' };
  if (!ENV_ID_RX.test(flags.env))
    return { error: `--env is not a valid environment id: ${flags.env}` };
  let cdpPort = null;
  if ('cdp-port' in flags) {
    const n = Number(flags['cdp-port']);
    if (!/^\d+$/.test(String(flags['cdp-port'])) || n < 1 || n > 65535)
      return { error: `--cdp-port must be a port number (1-65535): ${flags['cdp-port']}` };
    cdpPort = String(n);
  }
  if ('marker' in flags && !String(flags.marker).trim())
    return { error: '--marker must not be empty' };
  return {
    env: flags.env,
    file: flags.file ?? null,
    cdpPort,
    marker: flags.marker ?? 'claude.ai',
    // --dry-run wins over --apply (the safe default), whatever the order.
    apply: !!flags.apply && !flags['dry-run'],
    allowRemove: !!flags['allow-remove'],
  };
}

/** Pure: the exit code for a refreshOneBox result. */
export function exitCodeFor(res, apply) {
  if (res.kind === 'empty-value') return EXIT.EMPTY_VALUE;
  if (res.kind === 'no-tab' || res.kind === 'multi-tab') return EXIT.TAB;
  if (res.kind === 'unreadable' || res.kind === 'unparseable') return EXIT.UNREADABLE;
  if (res.kind) return EXIT.FILE; // any other transport kind is unexpected for this command
  if (res.error) return EXIT.PAGE_ERROR;
  if (res.refused) return EXIT.REFUSED_REMOVE;
  if (!apply) {
    if (!hasDriftShape(res)) return EXIT.UNREADABLE;
    const drift = res.added.length + res.removed.length + res.changed.length;
    return drift > 0 ? EXIT.DRIFT : EXIT.OK;
  }
  if (!res.applied) return EXIT.WRITE_REJECTED;
  if (res.noop) return EXIT.OK;
  return res.verified === true ? EXIT.OK : EXIT.NOT_VERIFIED;
}

/** Pure: one plain-English status line for stderr. Names only, never a value. */
export function describeResult(res, apply) {
  const names = (a) => (a && a.length ? a.join(', ') : 'none');
  if (res.kind === 'empty-value') return `refusing, ${res.error}`;
  if (res.kind === 'no-tab')
    return `no claude.ai tab found${res.tabs?.length ? ` (open tabs: ${res.tabs.join(' | ')})` : ''}. Open claude.ai in the debugging Chrome and sign in.`;
  if (res.kind === 'multi-tab')
    return `more than one claude.ai tab matches (${res.tabs.join(' | ')}). Pass --marker with text from just one tab URL, or close the extras.`;
  if (res.kind) return `could not use the tab: ${res.error}`;
  if (res.error)
    return `claude.ai said no: ${res.error}${res.status ? ` (HTTP ${res.status})` : ''}. Check that the tab is signed into the account that owns this environment.`;
  if (res.refused) return `refused: ${res.refused}. Keys only in the box: ${names(res.removed)}.`;
  const diff = `added: ${names(res.added)} · removed: ${names(res.removed)} · changed: ${names(res.changed)}`;
  if (!apply) {
    const drift =
      (res.added?.length || 0) + (res.removed?.length || 0) + (res.changed?.length || 0);
    return drift
      ? `DRY RUN: the box differs from the file (${diff}). Re-run with --apply to write it.`
      : 'DRY RUN: the box already matches the file. Nothing to do.';
  }
  if (res.noop) return 'APPLY: the box already matched the file. Nothing written.';
  if (!res.applied) return `APPLY: the write was rejected (HTTP ${res.postStatus}).`;
  return res.verified === true
    ? `APPLY: written and re-read OK (${diff}).`
    : `APPLY: written, but the re-read does not match (${res.verifyStatus ? `HTTP ${res.verifyStatus}` : 'key names differ'}). Run a dry run to see what differs.`;
}

/**
 * The whole command, minus `process.exit`: returns the exit code. `io` is injectable so a test can
 * run it with fake output, a fake repo root, a fake git, and fake CDP — never a real browser.
 *   io.out / io.err   line writers (default console.log / console.error)
 *   io.repoRoot       the repository root (default: the repo this script lives in)
 *   io.loadConfig     repoRoot -> normalized coord config (default loadCoordConfig)
 *   io.readFile       path -> text (default fs.readFileSync utf8)
 *   io.fileExists     path -> boolean (default fs.existsSync)
 *   io.runGit         args -> { status } for the safety check (default: real git)
 *   io.deps           forwarded to refreshOneBox (pageTargets / evaluateInPage fakes)
 */
export async function main(argv, io = {}) {
  const out = io.out || ((s) => console.log(s));
  const err = io.err || ((s) => console.error(s));
  const args = parseArgs(argv);
  if (args.error) {
    err(`${LABEL}: ${args.error}`);
    return EXIT.ARGS;
  }

  const repoRoot = io.repoRoot || repoRootFrom(HERE);
  const loadConfig = io.loadConfig || loadCoordConfig;
  const configured = args.file ?? loadConfig(repoRoot).cloudEnvFile;
  const filePath = isAbsolute(configured) ? configured : resolve(repoRoot, configured);
  const fileExists = io.fileExists || existsSync;
  if (!fileExists(filePath)) {
    err(
      `${LABEL}: env file not found: ${filePath}. Copy drain.env.example to that path (coord.config.json's cloudEnvFile, default drain.env) and fill it in, or pass --file.`,
    );
    return EXIT.FILE;
  }

  // Safety BEFORE the file is even read: a tracked or un-ignored file is one commit from leaking.
  const safety = checkEnvFileSafety({ repoRoot, filePath, runGit: io.runGit });
  if (!safety.ok) {
    err(`${LABEL}: refusing to use ${filePath}: ${safety.reason}`);
    return EXIT.UNSAFE_FILE;
  }

  const readFile = io.readFile || ((p) => readFileSync(p, 'utf8'));
  const vars = parseEnvFile(readFile(filePath));
  const keyCount = Object.keys(vars).length;
  if (keyCount === 0) {
    err(`${LABEL}: no KEY=value lines found in ${filePath}`);
    return EXIT.FILE;
  }
  // The core's empty-value refusal, run up front: a refused file never reaches the CDP layer.
  const emptyRefusal = emptyValueRefusal(vars);
  if (emptyRefusal) {
    err(`${LABEL}: refusing ${filePath}: ${emptyRefusal.error}`);
    return EXIT.EMPTY_VALUE;
  }
  err(
    `${LABEL}: ${keyCount} key(s) from ${filePath}${safety.outsideRepo ? ' (outside this repository)' : ''} -> ${args.env} · ${args.apply ? 'APPLY' : 'dry run'}`,
  );

  const endpoint = cdpEndpoint(args.cdpPort ?? undefined);
  const res = await refreshOneBox({
    envId: args.env,
    marker: args.marker,
    vars,
    apply: args.apply,
    allowRemove: args.allowRemove,
    deps: { pageTargets: () => pageTargets({ endpoint }), ...(io.deps || {}) },
  });
  out(JSON.stringify(res, null, 2));
  err(`${LABEL}: ${describeResult(res, args.apply)}`);
  return exitCodeFor(res, args.apply);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e) => {
      console.error(`${LABEL}: ${e?.message || String(e)}`);
      process.exit(EXIT.FILE);
    },
  );
}
