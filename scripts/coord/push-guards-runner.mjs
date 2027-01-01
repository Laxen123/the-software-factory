#!/usr/bin/env node
// Run the configured push guards and print-only steps, then the name-paired tests.
import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { readStdin } from './stdin-read.mjs';
import { importOptional } from './optional-import.mjs';
import { loadPrePushConfig, loadCoordConfig } from './coord-config.mjs';
import { isCoordRef } from './coord-refs.mjs';
import { gitRepoIsolatedEnv, scrubGitRepoSelectors } from './child-env.mjs';
import {
  parseRefLines,
  computeRanges,
  filesForRanges,
  fallbackRange,
  isDrainStatusOnlyPushStdin,
  isSweepCheckpointOnlyPushStdin,
  renderStorePathRxFor,
  sweepCheckpointRxFor,
} from './compute-push-diff.mjs';
import { runPushTests, resolveWall } from './push-tests-runner.mjs';
import { loadPushTestsConfig } from './name-paired-tests.mjs';
import { spawnWithTreeKill } from './kill-tree.mjs';
import { resolvePnpm } from './sh-exec.mjs';
import { joinHeavyCpuCap } from './win-cpu-cap.mjs';

// A push that sends a commit to a worktree-* branch: the one push that runs the name-paired tests
// (below), and so the one that joins the shared CPU cap first (plan 6991).
export function pushesWorktreeBranch(refs) {
  return refs.some(
    (r) => !/^0+$/.test(r.localSha) && /^refs\/heads\/worktree-.+/.test(r.remoteRef),
  );
}

export async function main(
  argv = process.argv.slice(2),
  {
    stdin = readStdin(),
    env = process.env,
    // Test seams (plan 5899): the platform pnpm is resolved for, and the spawn.
    platform = process.platform,
    _spawn = spawnWithTreeKill,
    // plan 6991: joins this run to the shared Windows CPU cap; the CLI line below wires the real one.
    _joinCap = () => false,
  } = {},
) {
  // plan 6991: a push naming a worktree-* ref runs the name-paired tests, so it joins the shared
  // CPU cap FIRST, before the git helper's first call: only a process that has made no
  // non-detached spawn is in no job, and only such a process may join. The result is never read:
  // the join only prints, and the push goes on exactly as before whatever it says.
  if (pushesWorktreeBranch(parseRefLines(stdin))) _joinCap();
  const root = process.cwd();
  // The caller's env minus the repo selectors, so an ambient GIT_DIR cannot redirect these reads.
  const git = (...args) =>
    spawnSync('git', args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      env: gitRepoIsolatedEnv(scrubGitRepoSelectors({ ...env })),
    });
  const value = (...args) => git(...args).stdout?.trim() || '';
  const common = value('rev-parse', '--git-common-dir');
  const shaValue = value('rev-parse', '--short=12', 'HEAD');
  const sha = /^[0-9a-f]+$/.test(shaValue) ? shaValue : '';
  const branch = value('rev-parse', '--abbrev-ref', 'HEAD');
  const branchToken = (branch || 'unknown').replace(/[^A-Za-z0-9._/\-]/g, '_');
  const trigger = (env.PREPUSH_TRIGGER || 'session').replace(/[^A-Za-z0-9.,_\-]/g, '_');
  // A linked-worktree hook gets GIT_DIR without GIT_WORK_TREE, so Git treats a step's subfolder as the repo top.
  // Drop repo selectors for steps too, as for the runner's own reads and paired tests (plan 7150).
  const childEnv = scrubGitRepoSelectors({ ...env, COORD_DRIFT_BRANCH: branch });
  const ts = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  const clock = () => Math.floor(Date.now() / 1000);
  const outcome = (name, result, duration = 0) => {
    if (!common) return;
    const status = result === 'skipped' ? 'skipped' : 'ran';
    if (duration < 0 || duration > 86400) duration = 'unknown';
    try {
      appendFileSync(
        join(common, 'gate-outcome-telemetry.log'),
        `${ts} branch=${branchToken} gate=${name} result=${result} dur_s=${duration} sel=n/a${sha ? ` sha=${sha}` : ''} trigger=${trigger} status=${status}\n`,
      );
    } catch {
      /* Telemetry has never refused a push. */
    }
  };
  const blocked = (name) => {
    console.error(
      `pre-push: BLOCKED by ${name}, a blocking guard row of the push table (never a test); its own message above says what to fix.`,
    );
    return 1;
  };
  // plan 5899 S1: every step spawns through spawnWithTreeKill (no shell, .cmd shims wrapped,
  // whole tree reaped on a cap). Resolves { status, stdout, error }; never rejects.
  const exec = (args, input, capture = false) =>
    new Promise((resolveExec) => {
      let [file, ...rest] = args;
      if (file === 'pnpm') ({ file, args: rest } = resolvePnpm(rest, { platform }));
      let child;
      try {
        child = _spawn(file, rest, {
          env: childEnv,
          stdio: ['pipe', capture ? 'pipe' : 'inherit', capture ? 'ignore' : 'inherit'],
        });
      } catch (error) {
        resolveExec({ status: null, stdout: '', error });
        return;
      }
      let stdout = '';
      if (capture && child.stdout) {
        child.stdout.setEncoding('utf8');
        child.stdout.on('data', (d) => (stdout += d));
      }
      child.stdin?.on('error', () => {}); // EPIPE: the step exited before reading its input
      child.stdin?.end(input ?? '');
      let settled = false;
      const finish = (result) => {
        if (settled) return;
        settled = true;
        resolveExec({ stdout, error: null, ...result });
      };
      child.once('error', (error) => finish({ status: null, error }));
      child.once('close', (code, signal) => {
        finish({ status: code ?? (signal ? 1 : null), signal });
      });
    });

  const refs = parseRefLines(stdin);
  const active = refs.filter((r) => !/^0+$/.test(r.localSha));
  const master = active.some((r) => r.remoteRef === 'refs/heads/master');
  const worktree = pushesWorktreeBranch(refs);
  if (refs.length && refs.every((r) => isCoordRef(r.remoteRef))) {
    console.log('pre-push: coordination-only push — nothing to check');
    return 0;
  }
  if (refs.length && !active.length) return 0;
  if (refs.length && refs.every((r) => r.remoteRef.startsWith('refs/heads/claude/status/'))) {
    try {
      if (isDrainStatusOnlyPushStdin(stdin)) {
        console.log('pre-push: drain-status-only push (plan 3619) — skipped by content');
        return 0;
      }
    } catch {
      /* Unproven content must run the guards. */
    }
  }
  // Plan 9206: an automatic copy of a cloud run's unfinished work. It never lands, and the work
  // itself meets every guard on its ordinary push. The copy's content proves what it is.
  if (
    refs.length &&
    refs.every((r) => /^refs\/heads\/wip\/[^/]+\/[0-9a-f]{64}$/.test(r.remoteRef))
  ) {
    const { isRecoveryCopy } = await import('./cloud-work-backup.mjs');
    if (refs.every((r) => isRecoveryCopy(root, r.remoteRef, r.localSha))) {
      console.log('pre-push: recovery-copy push (plan 9206) — skipped by content');
      return 0;
    }
  }
  if (env.SWEEP_CHECKPOINT_PUSH === '1') {
    try {
      const cfg = loadCoordConfig(root);
      if (
        isSweepCheckpointOnlyPushStdin(stdin, {
          renderStoreRx: renderStorePathRxFor(cfg.derivedShardDirs),
          sweepCheckpointRx: sweepCheckpointRxFor(cfg.sweepCheckpointPattern),
        })
      ) {
        console.log('pre-push: sweep-checkpoint-only push (plan 3682) — skipped by content');
        return 0;
      }
    } catch {
      /* Unproven content must run the guards. */
    }
    console.log(
      'pre-push: SWEEP_CHECKPOINT_PUSH=1 but the diff is not checkpoint-only — running the hook.',
    );
  }
  const table = loadPrePushConfig(root);
  if (!table.ok) {
    console.error(`pre-push: ${table.error}`);
    outcome('guard-table', 'fail');
    return blocked('guard-table');
  }
  let ranges = [],
    rangeArgs = [],
    changed = [],
    planned = false;
  const plan = () => {
    if (planned) return;
    planned = true;
    if (git('rev-parse', '--verify', '--quiet', 'origin/master').status !== 0) return;
    try {
      ranges = computeRanges(stdin);
      rangeArgs = ranges;
    } catch {
      console.log(
        'pre-push: WARNING — the pushed-range computation failed; the range guards check merge-base(origin/master, HEAD)..HEAD this push and no tests are selected.',
      );
      rangeArgs = [fallbackRange()];
      return;
    }
    try {
      changed = filesForRanges(ranges);
    } catch {
      console.log(
        'pre-push: WARNING — the changed-file computation failed; diff-scoped steps and tests are skipped this push.',
      );
    }
  };
  const found = []; // the print checks that found something, for the last line (plan 9532)
  const temp = mkdtempSync(join(tmpdir(), 'push-guards-'));
  try {
    const refsFile = join(temp, 'refs');
    writeFileSync(refsFile, stdin);
    childEnv.PUSH_REFS_FILE = refsFile;
    for (const row of table.steps) {
      const start = clock();
      if (row.name === 'push-preflight') {
        let rc = 0;
        if (master || (!refs.length && argv.length >= 2)) {
          const result = await exec(
            [...row.argv, ...(argv.length >= 2 ? ['--invoked-by-git'] : [])],
            stdin,
            true,
          );
          rc = result.error ? 0 : (result.status ?? 0);
          if (rc === 10 || rc === 11) console.error((result.stdout || '').replace(/\n+$/, ''));
        }
        if (rc === 10) return 0;
        outcome(row.name, rc === 11 ? 'fail' : 'pass', clock() - start);
        if (rc === 11) return blocked(row.name);
        continue; // A crash has always meant proceed, not refusal.
      }
      // The two shell wrapper guards record pass even when their ref/env filters skip them.
      if (
        (row.refs === 'master' && !master) ||
        (row.refs === 'worktree' && !worktree) ||
        (row.skipEnv && env[row.skipEnv] === '1')
      ) {
        if (row.mode === 'block') outcome(row.name, 'pass', clock() - start);
        continue;
      }
      if (row.changed || row.args === 'ranges' || row.args === 'changed-stdin') plan();
      childEnv.PUSH_RANGES = ranges.join('\n');
      if (row.changed && !changed.some((f) => new RegExp(row.changed).test(f))) {
        if (row.mode === 'block') outcome(row.name, 'skipped');
        continue;
      }
      if (row.args === 'ranges' && !rangeArgs.length) {
        outcome(row.name, 'skipped');
        continue;
      }
      const args = [
        ...row.argv,
        ...(row.remoteUrl ? [argv[1] || ''] : []),
        ...(row.args === 'ranges' ? rangeArgs : []),
      ];
      const input =
        row.args === 'refs-stdin'
          ? stdin
          : row.args === 'changed-stdin'
            ? changed.join('\n') + '\n'
            : '';
      const result = await exec(args, input);
      if (result.error) {
        // A step that never ran to completion is not a finding: name it, count it as not run.
        const why = `could not start: ${[result.error.code, result.error.message].filter(Boolean).join(' ')}`;
        if (row.mode === 'print') {
          console.log(`pre-push: ${row.name} ${why} (not run; the push goes on)`);
          outcome(row.name, 'skipped', clock() - start);
          continue;
        }
        // A block row stays fail-closed exactly as before: no verdict reads as status 1.
        console.error(`pre-push: ${row.name} ${why}`);
      }
      const rc = result.status ?? 1;
      const refuses = row.refuseOn ? row.refuseOn.includes(rc) : rc !== 0;
      const failed = row.mode === 'block' ? refuses : rc !== 0;
      outcome(row.name, failed ? 'fail' : 'pass', clock() - start);
      if (row.mode === 'block' && refuses) return blocked(row.name);
      if (row.mode === 'print' && failed) {
        found.push(row.name);
        console.log(
          `pre-push: ${row.name} reported a problem (print-only; the push goes on). Fix it now, or file a plan: node scripts/next-plan-id.mjs claim …`,
        );
      }
    }
    plan();
    if (worktree && changed.length) {
      try {
        const config = loadPushTestsConfig(root);
        await runPushTests({
          files: changed,
          repoRoot: root,
          config,
          wallSeconds: resolveWall({
            wallSeconds: config.wallSeconds,
            noWallEnv: config.noWallEnv,
            env,
          }),
          trigger,
          env: childEnv,
        });
      } catch (e) {
        console.log(
          `push-tests-runner: the runner itself failed (${e?.message ?? e}) — no test verdict this run; the caller is not stopped by it.`,
        );
      }
    } else
      console.log(
        'pre-push: no tests this push (tests run only for a worktree-* branch push with changed files)',
      );
    if (found.length)
      console.log(
        `pre-push: ${found.length} print check${found.length === 1 ? '' : 's'} found something: ${found.join(', ')}. The details stand above. Fix a fault in a file of this push before the land.`,
      );
    return 0;
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href)
  process.exitCode = await main(process.argv.slice(2), { _joinCap: () => joinHeavyCpuCap() });
