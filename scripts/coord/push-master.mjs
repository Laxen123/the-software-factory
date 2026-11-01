#!/usr/bin/env node
// Publish explicit documentation paths through the object primitive; MAIN never commits a stack.
import { existsSync, readFileSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMainCheckout } from './check-coordination-branch.mjs';
import {
  settleMainMirror,
  errText,
  git,
  isAncestorRef,
  publishToMaster,
  treeReaderAt,
} from './coord-git.mjs';
import { loadCoordConfig } from './coord-config.mjs';
import { splitByClass } from './main-checkout-allowlist.mjs';

function out(dir, args) {
  return String(git(dir, args) ?? '').trim();
}

function tryOut(dir, args) {
  try {
    return out(dir, args);
  } catch {
    return '';
  }
}

// Settle only with Git's exclusive index lock and the same lossless mirror seam used by heal-main.
export function settleMainAfterPublish(dir, paths, sha, { _git = git } = {}) {
  if (!sha) return { settled: false, reason: 'no published commit' };
  try {
    return settle(dir, paths, sha, _git);
  } catch (e) {
    // The publish already succeeded; a failed probe only means MAIN stays where it was.
    return { settled: false, reason: `could not check MAIN: ${errText(e).split('\n')[0]}` };
  }
}

function settle(dir, paths, sha, _git) {
  const head = String(_git(dir, ['rev-parse', 'HEAD'])).trim();
  if (!isAncestorRef(dir, head, sha, { _git }))
    return { settled: false, reason: 'HEAD has local-only commits' };
  return settleMainMirror(dir, sha);
}

function refuseWorktree(log) {
  log(
    'push-master: REFUSED — this is a linked worktree. A worktree branch lands through `node scripts/done-worktree.mjs <slug>`, never a hand push to master.',
  );
  return { code: 2, outcome: 'refused-worktree' };
}

function publishOutcome(res, log, what) {
  if (!res.ok) {
    log(
      `push-master: NOT published — origin/master changed the same lines of ${(res.conflict || []).join(', ')} ` +
        `since ${what} was made. Nothing was pushed; take origin's version into your edit and re-run.`,
    );
    return { code: 1, outcome: 'conflict', paths: res.conflict || [] };
  }
  return null;
}

// The transition stack mode is retired: docs publish by explicit path only.
export function pushMaster({ log = console.error } = {}) {
  log(
    'push-master: usage: node scripts/push-master.mjs <paths…> -m <message>; local commit stacks must be retained on a worktree branch',
  );
  return { code: 2, outcome: 'refused-usage' };
}

// The path-taking publish (see the header).
export function publishPaths({
  mainDir = process.cwd(),
  paths = [],
  message,
  log = (m) => console.error(m),
  _isMainCheckout = isMainCheckout,
  _publish = publishToMaster,
  run,
  configPaths,
} = {}) {
  const dir = resolve(mainDir);
  if (!paths.length || !message) {
    log('push-master: usage: node scripts/push-master.mjs <paths…> -m <message>');
    return { code: 2, outcome: 'refused-usage' };
  }
  if (!_isMainCheckout(dir)) return refuseWorktree(log);
  // A detached HEAD is accepted (the base is whatever HEAD is); another branch is not.
  const branch = tryOut(dir, ['symbolic-ref', '--short', '-q', 'HEAD']);
  if (branch && branch !== 'master') {
    log(`push-master: REFUSED — the main checkout is on "${branch}", not master.`);
    return { code: 2, outcome: 'refused-branch' };
  }
  const rel = [];
  for (const raw of paths) {
    const r = relative(dir, isAbsolute(raw) ? raw : resolve(dir, raw)).replace(/\\/g, '/');
    if (!r || r === '..' || r.startsWith('../') || isAbsolute(r)) {
      log(`push-master: REFUSED — ${raw} is not inside the main checkout.`);
      return { code: 2, outcome: 'refused-usage' };
    }
    if (!rel.includes(r)) rel.push(r);
  }
  const base = out(dir, ['rev-parse', 'HEAD']);
  const atHead = treeReaderAt(dir, base);
  const changes = {};
  for (const p of rel) {
    const abs = join(dir, p);
    if (existsSync(abs)) {
      if (!statSync(abs).isFile()) {
        log(`push-master: REFUSED — ${p} is not a file; name the files to publish.`);
        return { code: 2, outcome: 'refused-usage' };
      }
      changes[p] = readFileSync(abs);
    } else if (atHead.exists(p)) {
      changes[p] = null; // deleted on disk, tracked at HEAD: publish the delete
    } else {
      log(`push-master: REFUSED — ${p} is neither on disk nor tracked at HEAD.`);
      return { code: 2, outcome: 'refused-usage' };
    }
  }
  const { other: code } = splitByClass(rel, {
    configPaths: configPaths ?? loadCoordConfig(dir).mainCheckoutConfigPaths,
  });
  if (code.length) {
    log(
      `push-master: REFUSED — ${code.length} non-doc path(s): ${code.join(', ')}. ` +
        'Code and data land through a plan worktree and the landing queue (cut a worktree, commit there, ' +
        '`node scripts/done-worktree.mjs <slug>`).',
    );
    return { code: 2, outcome: 'refused-code', paths: code };
  }
  // A detached mirror must have no commits absent from origin/master. Never publish against an unpublished base.
  if (!isAncestorRef(dir, base, 'origin/master')) {
    log(
      'push-master: REFUSED — HEAD has local-only commits; retain them on a worktree branch before publishing paths.',
    );
    return { code: 2, outcome: 'refused-ahead', paths: rel };
  }
  let res;
  try {
    res = _publish({ repoDir: dir, changes, base, message, tool: 'push-master' });
  } catch (e) {
    log(`push-master: the publish failed: ${e?.message ?? e}`);
    return { code: 1, outcome: 'publish-failed' };
  }
  const refused = publishOutcome(res, log, 'your edit');
  if (refused) return refused;
  const settle = settleMainAfterPublish(dir, rel, res.sha);
  log(
    res.noop
      ? `push-master: origin/master already carries ${rel.join(', ')} — nothing to publish.`
      : `push-master: published ${rel.join(', ')} as ${String(res.sha).slice(0, 9)} on origin/master.`,
  );
  log(
    settle.settled
      ? 'push-master: MAIN fast-forwarded to it; the tree is clean on those paths.'
      : `push-master: MAIN left as is (${settle.reason}); the published edits stay on disk until the next pull.`,
  );
  return {
    code: 0,
    outcome: res.noop ? 'nothing-to-publish' : 'published',
    sha: res.sha,
    settled: settle.settled,
  };
}

// argv: positional paths plus `-m <msg>` / `--message <msg>` / `--message=<msg>`. No argument at
// all is the stack mode.
export function parsePushMasterArgs(argv = []) {
  const paths = [];
  let message;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-m' || a === '--message') message = argv[++i];
    else if (a.startsWith('--message=')) message = a.slice('--message='.length);
    else if (a === '--') {
      paths.push(...argv.slice(i + 1));
      break;
    } else paths.push(a);
  }
  return { paths, message };
}

export function main(argv = process.argv.slice(2)) {
  if (!argv.length) return pushMaster().code;
  const { paths, message } = parsePushMasterArgs(argv);
  return publishPaths({ paths, message }).code;
}

const isDirectRun = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) process.exitCode = main();
