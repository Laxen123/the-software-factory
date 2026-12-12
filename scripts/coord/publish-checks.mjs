// The direct-publish seam of the push table (plan 7369).
// A publish that pushes with no hook (a path publish, a hand-edit land) still owes the checks
// the push table runs for a branch push. A push-table row that carries `publishArgv` is such a
// check: this module runs it on the paths a publish names, before anything is pushed, and tells
// the caller which blocking rows refused. One row holds the one mode, the one `changed` pattern
// and the one `refuseOn` for both routes. The rule is the push runner's: a block row refuses when
// its exit code is in `refuseOn` (any non-zero code when it lists none); every other answer, a
// launch failure included, lets the publish go on. A missing push table runs nothing, and a
// broken one prints one line and runs nothing: a publish never stops on its own configuration.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { validatePrePushConfig } from './coord-config.mjs';
import { scrubGitRepoSelectors } from './child-env.mjs';

function readSteps(dir, log) {
  const file = join(dir, 'coord.config.json');
  if (!existsSync(file)) return [];
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8'));
    if (!raw || raw.prePush === undefined) return [];
    return validatePrePushConfig(raw.prePush).steps;
  } catch (error) {
    log(`publish: the push table could not be read (${error.message}); no publish check ran`);
    return [];
  }
}

export function runPublishChecks({
  dir,
  paths,
  log = console.error,
  env = process.env,
  _spawn = spawnSync,
  captured,
} = {}) {
  const refused = [];
  const ran = [];
  for (const row of readSteps(dir, log)) {
    if (!row.publishArgv) continue;
    if (row.skipEnv && env[row.skipEnv] === '1') continue;
    const rx = row.changed ? new RegExp(row.changed) : null;
    const matched = paths.filter((p) => !rx || rx.test(p));
    if (!matched.length) continue;
    ran.push(row.name);
    const [cmd, ...args] = row.publishArgv;
    const res = _spawn(cmd, args, {
      cwd: dir,
      input: matched.join('\n') + '\n',
      env: scrubGitRepoSelectors({ ...env }),
      encoding: 'utf8',
      windowsHide: true,
    });
    for (const text of [res.stdout, res.stderr]) {
      for (const line of String(text ?? '').split(/\r?\n/)) if (line) log(line);
    }
    if (res.error) {
      log(`publish: ${row.name} could not start: ${res.error.message}`);
      continue;
    }
    const code = res.status ?? 1;
    if (code === 0) continue;
    const refuses = row.mode === 'block' && (row.refuseOn ? row.refuseOn.includes(code) : true);
    if (refuses) refused.push({ name: row.name, code });
    else log(`publish: ${row.name} could not judge (exit ${code}); the publish goes on`);
  }
  if (captured && ran.length) {
    // The check judged the bytes on disk; the publish sends the captured bytes. Both must agree.
    let drifted = false;
    for (const [p, bytes] of Object.entries(captured)) {
      const abs = join(dir, p);
      const same =
        bytes === null || bytes === undefined
          ? !existsSync(abs)
          : existsSync(abs) && Buffer.from(bytes).equals(readFileSync(abs));
      if (same) continue;
      drifted = true;
      log(`publish: ${p} changed on disk while it was being checked; run the same command again`);
    }
    if (drifted) refused.push({ name: 'unchanged-bytes', code: null });
  }
  return { refused, ran };
}
