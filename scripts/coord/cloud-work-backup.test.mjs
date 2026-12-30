// Name pair for cloud recovery. Every Git object lives in a disposable repository.
// git-init-env-ok: fixture() passes gitIsolatedEnv to every init and clone.
import test from 'node:test';
import assert from 'node:assert/strict';
import childProcess, { execFileSync } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { gitIsolatedEnv } from './child-env.mjs';
import { buildClaimMessage } from './claim-plan-lib.mjs';
import { claimRef, buildTombstoneMessage } from './coord-refs.mjs';
import {
  saveCloudWork,
  recoverCloudWork,
  retireCloudWork,
  isRecoveryCopy,
  MAX_FILE,
} from './cloud-work-backup.mjs';

const json = JSON.stringify;
function fixture(t, batch = false) {
  const root = mkdtempSync(join(tmpdir(), 'backup-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const origin = join(root, 'origin.git'),
    main = join(root, 'main'),
    dir = join(root, 'work');
  const env = gitIsolatedEnv({
    CLAUDE_CODE_REMOTE: 'true',
    CLAUDE_CODE_SESSION_ID: 'session-a',
    COORD_SESSION_ID: 'session-a',
    GIT_CONFIG_GLOBAL: join(root, 'empty'),
    GIT_CONFIG_NOSYSTEM: '1',
  });
  delete env.VETAPP_CODEX_CLOUD;
  env.HUSKY = '1';
  const run = (cwd, ...args) =>
    execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 60000,
    }).trim(); // headroom over the foreground hook cap
  const g = (...a) => run(dir, ...a),
    m = (...a) => run(main, ...a);
  run(root, 'init', '--bare', '-b', 'master', origin);
  // As on GitHub: a partial clone asks for file contents by id.
  run(origin, 'config', 'uploadpack.allowFilter', 'true');
  run(origin, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
  run(root, 'init', '-b', 'master', main);
  m('config', 'user.name', 'Local');
  m('config', 'user.email', 'local@example.invalid');
  m('config', 'core.autocrlf', 'false');
  m('remote', 'add', 'origin', origin);
  const write = (path, text) => writeFileSync(join(dir, path), text);
  for (const path of ['one', 'two', 'delete', 'sparse'])
    writeFileSync(join(main, path), 'before\n');
  writeFileSync(join(main, '.gitignore'), '.owner\nignored\n');
  mkdirSync(join(main, '.husky', '_'), { recursive: true });
  writeFileSync(join(main, '.husky', '_', 'pre-push'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  m('config', 'core.hooksPath', '.husky/_');
  m('add', '.');
  m('commit', '-qm', 'base');
  m('push', 'origin', 'master');
  const base = m('rev-parse', 'HEAD');
  const slug = batch ? 'batch-trial' : '9206-trial',
    branch = 'worktree-' + slug;
  m('worktree', 'add', '-qb', branch, dir);
  const claims = [];
  const ids = batch ? ['9206', '9207'] : ['9206'];
  function claim(sessionUuid, previous = null) {
    claims.length = 0;
    for (const planId of ids) {
      const args = {
        planId,
        sessionUuid,
        iso: '2026-12-28T00:00:00Z',
        host: 'test',
        fields: batch ? { batch: slug } : {},
      };
      const sha = m(
        'commit-tree',
        base + '^{tree}',
        ...(previous ? ['-p', previous] : []),
        '-m',
        buildClaimMessage(args),
      );
      m('push', 'origin', sha + ':' + claimRef(planId));
      claims.push({ planId, sessionUuid, sha });
    }
    env.COORD_SESSION_ID = sessionUuid;
    // The chat's own id, as the cutter writes it when COORD_SESSION_ID is set.
    write('.owner', JSON.stringify({ sessionUuid: 'the-chat', claims }));
  }
  claim('session-a');
  const scope = [
    'one',
    'two',
    'new',
    'delete',
    'sparse',
    '.env.test',
    'ignored',
    'login.sh',
    'oversize',
    'unsafe',
    'nested/file',
    'backend/data/pages/',
    'LogIn.tsx',
  ];
  const snapshot = () => ({
    policySha: base,
    sha: base,
    source: 'legacy',
    readPlan: () => ({
      statusFolder: 'in-progress',
      text: '## Files this plan changes\n' + scope.map((p) => '- `' + p + '`').join('\n'),
    }),
  });
  const options = { env, snapshot, enabled: () => true };
  const save = () => saveCloudWork(dir, options);
  const restore = (cwd = dir, source) => recoverCloudWork(cwd, { ...options, source });
  const refs = () => m('ls-remote', 'origin', 'refs/heads/wip/*');
  // The shape of a cloud box (trial of 2026-12-29): commits and trees, file contents on demand.
  function box(name, newBranch = branch) {
    const other = join(root, name),
      linked = join(root, name + '-linked');
    run(root, 'clone', '-q', '--filter=blob:none', pathToFileURL(origin).href, other);
    run(other, 'config', 'user.name', 'Local');
    run(other, 'config', 'user.email', 'local@example.invalid');
    run(other, 'config', 'core.autocrlf', 'false');
    run(other, 'worktree', 'add', '-qb', newBranch, linked);
    writeFileSync(
      join(linked, '.owner'),
      JSON.stringify({ sessionUuid: env.COORD_SESSION_ID, claims }),
    );
    return linked;
  }
  function release() {
    const sha = m(
      'commit-tree',
      base + '^{tree}',
      '-p',
      claims[0].sha,
      '-m',
      buildTombstoneMessage({
        ...claims[0],
        host: 'test',
        iso: '2026-12-28T00:01:00Z',
        claimSha: claims[0].sha,
      }),
    );
    m('push', 'origin', sha + ':' + claimRef('9206'));
    return sha;
  }
  return {
    options,
    dir,
    root,
    main,
    origin,
    run,
    write,
    g,
    m,
    env,
    claim,
    refs,
    box,
    save,
    restore,
    release,
    base,
    branch,
    claims,
  };
}
test('real linked checkout, split index, deletes, sparse, binary and new files survive recovery', (t) => {
  const { dir, write, g, save, restore, refs, base, claim, release } = fixture(t);
  write('one', 'commit');
  g('add', 'one');
  g('commit', '-qm', 'first');
  const head = g('rev-parse', 'HEAD');
  write('one', 'staged');
  g('add', 'one');
  write('one', 'unstaged');
  const bytes = Buffer.from([1, 0, 254, 15]);
  write('new', bytes);
  write('two', 'edit');
  rmSync(join(dir, 'delete'));
  g('update-index', '--skip-worktree', 'sparse');
  rmSync(join(dir, 'sparse'));
  const index = g('rev-parse', '--git-path', 'index'),
    before = readFileSync(index);
  const result = save();
  assert.equal(result.status, 'saved');
  assert.ok(refs().includes(result.tip));
  assert.deepEqual(readFileSync(index), before);
  assert.equal(g('rev-parse', 'HEAD'), head);
  assert.equal(readFileSync(join(dir, 'one'), 'utf8'), 'unstaged');
  assert.equal(save().status, 'unchanged');
  g('update-index', '--no-skip-worktree', 'sparse');
  g('reset', '--hard', base);
  rmSync(join(dir, 'new'));
  claim('session-b', release());
  assert.equal(restore().status, 'restored');
  assert.equal(g('rev-parse', 'HEAD'), head);
  assert.equal(g('show', ':one'), 'staged');
  assert.equal(readFileSync(join(dir, 'one'), 'utf8'), 'unstaged');
  assert.deepEqual(readFileSync(join(dir, 'new')), bytes);
  assert.ok(!existsSync(join(dir, 'delete')));
  assert.ok(existsSync(join(dir, 'sparse')));
  assert.equal(restore().status, 'preserved');
});
test('unsafe objects never reach the remote, including an intermediate commit', (t) => {
  const { dir, g, run, origin, write, save, refs, env } = fixture(t);
  write('two', 'safe');
  write('foreign', 'outside');
  write('ignored', 'ignored');
  write('.env.test', 'private');
  write('login.sh', 'login');
  write('LogIn.tsx', 'export const LogIn = () => null;');
  // The box's own secret value, under any name, in a staged version that the
  // innocuous working copy no longer shows.
  env.TRIAL_API_KEY = 'synthetic-value-0123456789';
  write('one', 'x ' + env.TRIAL_API_KEY);
  g('add', 'one');
  const stagedSecret = g('rev-parse', ':one');
  write('one', 'public text');
  write('unsafe', 'ghp_' + 'a1'.repeat(18));
  // Both sides of the size limit in each tree, with an oversize staged edit alone.
  const limit = MAX_FILE;
  write('new', Buffer.alloc(limit, 46));
  write('sparse', Buffer.alloc(limit + 1, 33));
  g('add', 'new', 'sparse');
  const tooLarge = g('rev-parse', ':sparse');
  write('sparse', 'public text');
  write('new', Buffer.alloc(limit, 33));
  write('oversize', Buffer.alloc(limit + 1, 46));
  mkdirSync(join(dir, 'nested'));
  g('init', 'nested');
  write('nested/file', 'nested');
  const s = save();
  assert.equal(s.status, 'saved');
  const held = refs();
  assert.throws(() => run(origin, 'cat-file', '-e', stagedSecret));
  assert.throws(() => run(origin, 'cat-file', '-e', tooLarge));
  assert.equal(g('rev-parse', s.tip + '^:new'), g('rev-parse', ':new'));
  assert.equal(g('rev-parse', s.tip + ':new'), g('hash-object', 'new'));
  assert.equal(g('show', s.tip + ':one'), 'before');
  assert.equal(g('show', s.tip + ':two'), 'safe');
  assert.equal(g('show', s.tip + ':LogIn.tsx'), 'export const LogIn = () => null;');
  for (const path of [
    'foreign',
    'ignored',
    '.env.test',
    'login.sh',
    'unsafe',
    'oversize',
    'nested/file',
  ]) {
    const sha = g('hash-object', path);
    assert.throws(() => run(origin, 'cat-file', '-e', sha));
  }
  g('restore', '--staged', 'one', 'sparse', 'new');
  g('add', 'unsafe');
  g('commit', '-qm', 'bad');
  const bad = g('rev-parse', 'HEAD');
  g('rm', 'unsafe');
  g('commit', '-qm', 'undo');
  assert.throws(save);
  assert.equal(refs(), held);
  assert.throws(() => run(origin, 'cat-file', '-e', bad));
});
test('a short reply from Git refuses the save and keeps the prior copy', (t) => {
  const { write, g, save, refs } = fixture(t);
  write('new', 'draft');
  const prior = save().tip;
  write('two', 'more');
  g('add', 'two');
  const { spawnSync } = childProcess;
  let cut = 0;
  t.mock.method(childProcess, 'spawnSync', (exe, args, opts) => {
    const result = spawnSync(exe, args, opts);
    if (args[1] !== '--batch') return result;
    cut++;
    return { ...result, stdout: result.stdout.subarray(0, -2) };
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  assert.throws(save, /^Error: objects$/);
  assert.equal(cut, 1);
  assert.equal(refs().split('\t')[0], prior);
});
test('a file on master may match an ignore rule, a forced new one may not travel', (t) => {
  const { m, g, write, save, refs, main } = fixture(t);
  writeFileSync(join(main, 'ignored'), 'kept by force');
  m('add', '-f', 'ignored');
  m('commit', '-qm', 'tracked although ignored');
  m('push', '-q', 'origin', 'master');
  g('merge', '-q', 'master');
  write('ignored', 'changed');
  g('commit', '-qam', 'edit it');
  assert.equal(save().status, 'saved');
  const held = refs();
  write('.owner-copy', 'x');
  write('.gitignore', '.owner\nignored\n.owner-copy\n');
  g('add', '-f', '.owner-copy', '.gitignore');
  g('commit', '-qm', 'forced');
  assert.throws(save, /^Error: ignored-file$/);
  assert.equal(refs(), held);
});
test('all batch claims and delegated identity are required, even if a member is omitted locally', (t) => {
  const { env, save, refs, claims, write } = fixture(t, true);
  write('one', 'edit');
  env.COORD_SESSION_ID = 'other';
  assert.throws(save);
  env.COORD_SESSION_ID = 'session-a';
  write('.owner', JSON.stringify({ sessionUuid: 'session-a', claims: claims.slice(0, 1) }));
  assert.throws(save);
  assert.equal(refs(), '');
  write('.owner', JSON.stringify({ sessionUuid: 'session-a', claims }));
  assert.equal(save().status, 'saved');
});
test('retirement requires all work on master and no active owner', (t) => {
  const { save, write, g, m, release, main, refs } = fixture(t);
  write('one', 'done');
  g('add', 'one');
  g('commit', '-qm', 'ready');
  save();
  const sweep = (dry = false) => retireCloudWork(main, { dry });
  assert.equal(sweep().deleted, 0);
  release();
  assert.equal(sweep().deleted, 0);
  m('push', 'origin', g('rev-parse', 'HEAD') + ':master');
  assert.equal(sweep(true).eligible, 1);
  assert.ok(refs());
  assert.equal(sweep().deleted, 1);
  assert.equal(refs(), '');
});

test('another clone can restore a renamed branch without pushing or trusting a reused generation', (t) => {
  const { run, write, save, g, restore, release, claim, refs, box } = fixture(t);
  assert.equal(restore().status, 'absent');
  write('one', 'committed');
  g('add', 'one');
  g('commit', '-qm', 'done');
  const head = g('rev-parse', 'HEAD');
  write('two', 'pending');
  write('new', 'new file');
  save();
  const remote = refs();
  claim('session-b', release());
  const linked = box('other', 'worktree-9206-renamed');
  const recover = () => restore(linked, 'worktree-9206-trial');
  assert.equal(recover().status, 'restored');
  assert.equal(run(linked, 'rev-parse', 'HEAD'), head);
  assert.equal(readFileSync(join(linked, 'two'), 'utf8'), 'pending');
  assert.equal(readFileSync(join(linked, 'new'), 'utf8'), 'new file');
  assert.equal(refs(), remote);
  assert.equal(run(linked, 'ls-remote', 'origin', 'refs/heads/worktree-*'), '');
});
test('inactive, stale, detached and main checkouts cannot save or override a prior good copy', (t) => {
  const { g, write, save, env, release, refs, main, restore } = fixture(t);
  env.CLAUDE_CODE_REMOTE = 'false';
  assert.throws(save);
  env.CLAUDE_CODE_REMOTE = 'true';
  assert.equal(restore(main).status, 'preserved');
  write('one', 'draft');
  save();
  const before = refs();
  g('switch', '--detach');
  assert.throws(save);
  g('switch', 'worktree-9206-trial');
  release();
  assert.throws(save);
  assert.equal(refs(), before);
});
test('divergence, malformed tips and unavailable lookup leave the worktree intact', (t) => {
  const { g, m, write, save, restore, refs, base } = fixture(t);
  write('one', 'first');
  g('add', 'one');
  g('commit', '-qm', 'first');
  save();
  g('reset', '--hard', base);
  write('two', 'other');
  g('add', 'two');
  g('commit', '-qm', 'other');
  const head = g('rev-parse', 'HEAD');
  assert.equal(restore().status, 'preserved');
  const [tip, ref] = refs().split('\t');
  const bad = m('commit-tree', base + '^{tree}', '-p', tip, '-m', 'malformed');
  m('push', 'origin', bad + ':' + ref);
  assert.equal(restore().status, 'preserved');
  assert.throws(save);
  m('remote', 'remove', 'origin');
  assert.equal(restore().status, 'preserved');
  assert.equal(g('rev-parse', 'HEAD'), head);
});
test('a replaced draft may go with the landed work, a draft that was never finished stays', (t) => {
  const { save, write, g, m, release, main, refs } = fixture(t);
  write('one', 'draft');
  save();
  write('one', 'final');
  g('add', 'one');
  g('commit', '-qm', 'done');
  save();
  write('two', 'never finished');
  const kept = save().tip;
  g('checkout', 'two');
  save();
  release();
  m('push', 'origin', g('rev-parse', 'HEAD') + ':master');
  assert.equal(retireCloudWork(main, { dry: false }).kept, 1);
  assert.ok(refs());
  assert.equal(g('show', kept + ':two'), 'never finished');
  // The same bytes on master settle it.
  write('two', 'never finished');
  g('commit', '-qam', 'finished after all');
  m('push', 'origin', g('rev-parse', 'HEAD') + ':master');
  assert.equal(retireCloudWork(main, { dry: false }).deleted, 1);
});
// What the 60 newest landed branches looked like on 2026-12-29: merges of master, hidden
// folders, bracketed route folders, long words, files outside the list, listed folders.
test('an ordinary branch is saved whole and a later cut from a newer master gets it back', (t) => {
  const f = fixture(t);
  const { main, run, write, g, m, save, env, claims, claim, release } = f;
  const moveMaster = (text) => {
    writeFileSync(join(main, 'elsewhere'), text);
    m('add', 'elsewhere');
    m('commit', '-qm', text);
    m('push', '-q', 'origin', 'master');
  };
  mkdirSync(join(f.dir, '.claude'));
  write('.claude/settings.json', '{}');
  mkdirSync(join(f.dir, 'app', '[city]'), { recursive: true });
  write('app/[city]/page.tsx', 'const token = "' + 'abcdef0123'.repeat(8) + '";');
  // Made up, and shorter than a real key.
  write('probe', 'sk-ant-' + 'api03-invalid-pickup-plan-api-probe');
  g('add', '.claude', 'app', 'probe');
  g('commit', '-qm', 'first');
  moveMaster('second');
  g('merge', '-q', '--no-edit', 'master');
  mkdirSync(join(f.dir, 'backend', 'data', 'pages'), { recursive: true });
  write('backend/data/pages/a.json', '"collected"');
  const first = save();
  assert.equal(first.status, 'saved');
  // An amended commit keeps the earlier copy behind it.
  g('commit', '-q', '--amend', '-m', 'merge, reworded');
  const saved = g('rev-parse', 'HEAD');
  const second = save();
  assert.equal(m('rev-parse', second.tip + '^2'), first.tip);
  // The run dies. Master moves on, and a new owner cuts the branch afresh.
  moveMaster('third');
  claim('session-b', release());
  const linked = f.box('other');
  const start = run(linked, 'rev-parse', 'HEAD');
  const back = f.restore(linked);
  assert.equal(back.status, 'restored', json(back));
  assert.equal(back.head, saved);
  assert.equal(run(linked, 'log', '-1', '--format=%P'), start + ' ' + saved);
  assert.equal(readFileSync(join(linked, 'elsewhere'), 'utf8'), 'third');
  assert.equal(readFileSync(join(linked, 'backend/data/pages/a.json'), 'utf8'), '"collected"');
  assert.equal(run(linked, 'status', '--porcelain'), '?? backend/');
  // The second owner saves too and dies. The third takes the newest of the two copies.
  writeFileSync(join(linked, 'one'), 'second owner');
  run(linked, 'commit', '-qm', 'more', '--', 'one');
  const newest = run(linked, 'rev-parse', 'HEAD');
  assert.equal(saveCloudWork(linked, f.options).status, 'saved');
  assert.equal(f.refs().split('\n').length, 2);
  claim('session-c', release());
  run(linked, 'stash', '-qu');
  run(linked, 'reset', '-q', '--hard', 'origin/master');
  writeFileSync(
    join(linked, '.owner'),
    JSON.stringify({ sessionUuid: env.COORD_SESSION_ID, claims }),
  );
  const third = f.restore(linked);
  assert.equal(third.status, 'restored', json(third));
  assert.equal(third.head, newest);
});
test('an owner whose restore failed never hides the work of the one before', (t) => {
  const f = fixture(t);
  const { write, g, save, claim, release, run } = f;
  write('one', 'first owner');
  g('commit', '-qam', 'first owner');
  const head = g('rev-parse', 'HEAD');
  write('new', 'draft of the first owner');
  save();
  // The second owner starts from the pushed branch without the draft, and is saved too.
  g('push', '-q', 'origin', f.branch);
  claim('session-b', release());
  const second = f.box('second', 'worktree-unused');
  run(second, 'checkout', '-q', f.branch);
  assert.equal(saveCloudWork(second, f.options).status, 'saved');
  assert.equal(f.refs().split('\n').length, 2);
  // That copy holds nothing the first one lacks, so the next owner gets the first one.
  claim('session-c', release());
  const third = f.box('third');
  const back = f.restore(third);
  assert.equal(back.status, 'restored', json(back));
  assert.equal(back.head, head);
  assert.equal(readFileSync(join(third, 'new'), 'utf8'), 'draft of the first owner');
  // Work on both sides, and neither copy started from the other: somebody has to look.
  claim('session-d', release());
  const fourth = f.box('fourth');
  writeFileSync(join(fourth, 'two'), 'a draft of its own');
  assert.equal(saveCloudWork(fourth, f.options).status, 'saved');
  claim('session-e', release());
  const fifth = f.box('fifth');
  assert.equal(f.restore(fifth).reason, 'multiple');
  assert.equal(existsSync(join(fifth, 'new')), false);
});
test('a file that a newer master changed too is left for somebody to look at', (t) => {
  const { g, m, main, write, save, restore, claim, release, base } = fixture(t);
  write('two', 'unfinished');
  save();
  g('checkout', 'two');
  writeFileSync(join(main, 'two'), 'landed by somebody else');
  m('commit', '-qam', 'rival');
  m('push', '-q', 'origin', 'master');
  g('reset', '-q', '--hard', 'master');
  claim('session-b', release());
  const head = g('rev-parse', 'HEAD');
  assert.notEqual(head, base);
  const result = restore();
  assert.equal(result.status, 'preserved');
  assert.equal(result.reason, 'collision');
  assert.equal(g('rev-parse', 'HEAD'), head);
  assert.equal(g('status', '--porcelain'), '');
});
test('only the content makes a push a recovery copy', (t) => {
  const { main, write, save, g, m } = fixture(t);
  write('one', 'draft');
  const { tip, ref } = save();
  assert.equal(isRecoveryCopy(main, ref, tip), true);
  assert.equal(isRecoveryCopy(main, 'refs/heads/wip/9206-trial/' + '0'.repeat(64), tip), false);
  assert.equal(isRecoveryCopy(main, ref, g('rev-parse', 'HEAD')), false);
  // The same record over a tree with one file it does not list.
  write('foreign', 'extra');
  g('add', 'foreign');
  const forged = m(
    'commit-tree',
    g('write-tree'),
    '-p',
    tip + '^1',
    '-m',
    g('show', '-s', '--format=%B', tip),
  );
  assert.equal(isRecoveryCopy(main, ref, forged), false);
});
