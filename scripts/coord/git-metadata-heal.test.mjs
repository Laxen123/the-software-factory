// scripts/git-metadata-heal.test.mjs — unit tests for the NUL-fill detect/repair
// (plan 1771). Fixtures are synthetic `.git` common dirs in the OS temp dir — the
// acceptance shape: detect exits nonzero naming the corrupt file on a NUL-filled
// config/ref fixture, 0 on a healthy one; repair rebuilds config from the COMMITTED
// template and only ever deletes remote-tracking refs, surfacing local heads.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, cpSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  resolveGitCommonDir,
  detectCorruption,
  repairCorruption,
  TEMPLATE_PATH,
} from './git-metadata-heal.mjs';
import { trackedMkdtempSync } from '../test-helpers/tracked-tmpdir.mjs';
import { repoRootFrom } from './scripts-anchor.mjs';

const mkdtempSync = trackedMkdtempSync();

const TEMPLATE = readFileSync(TEMPLATE_PATH, 'utf8');
const SHA = 'a'.repeat(40) + '\n';

// A minimal healthy shared `.git`: template config, symref HEAD, one local head,
// one remote-tracking branch + the origin/HEAD symref.
function healthyCommonDir() {
  const commonDir = join(mkdtempSync(join(tmpdir(), 'gmh-')), '.git');
  mkdirSync(join(commonDir, 'refs', 'heads'), { recursive: true });
  mkdirSync(join(commonDir, 'refs', 'remotes', 'origin'), { recursive: true });
  writeFileSync(join(commonDir, 'config'), TEMPLATE);
  writeFileSync(join(commonDir, 'HEAD'), 'ref: refs/heads/master\n');
  writeFileSync(join(commonDir, 'refs', 'heads', 'master'), SHA);
  writeFileSync(join(commonDir, 'refs', 'remotes', 'origin', 'master'), SHA);
  writeFileSync(
    join(commonDir, 'refs', 'remotes', 'origin', 'HEAD'),
    'ref: refs/remotes/origin/master\n',
  );
  return commonDir;
}

const nulBuf = (n) => Buffer.alloc(n); // the observed 07-07 / 07-13 shape: all \0

test('template: the committed rebuild source itself parses and names the origin url', () => {
  // detectCorruption's parse-check runs against the template via the healthy fixture,
  // but pin the property explicitly: a template edit that breaks parseability would
  // otherwise only surface during a live repair.
  assert.match(TEMPLATE, /\[remote "origin"\]/);
  assert.match(TEMPLATE, /url = https:\/\/github\.com\//);
  // The [user] block is LOAD-BEARING (plan 1770 lesson): the 07-09 hand-rebuild omitted it
  // and ~3.8k commits were silently mis-authored by the machine-global fallback identity.
  assert.match(TEMPLATE, /\[user\]/);
  assert.match(TEMPLATE, /^\s*email = \S+@\S+$/m);
});

// plan 4096 T6, gpt-review round 1 (three angles): the template and the LIVE registrar are two
// independent spellings of one merge-driver command, and nothing held them in step. T6 moved the
// driver to scripts/coord/ and rewrote every IMPORT, but the template's line is config text and
// the registrar's is a string literal, so both survived the move pointing at a deleted module —
// meaning a genuine .git/config repair would restore a broken wiki merge driver, silently, until
// the next updated-only wiki conflict failed to auto-resolve.
//
// This reads BOTH sides out of the real files rather than spelling the path a third time here.
test('the git-config template registers EVERY merge-driver script ensure-merge-drivers.mjs does (plans 4096, 5594)', () => {
  // front-door-ok: operator-requested parity check for the registrar and repair template.
  const registrar = readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), 'ensure-merge-drivers.mjs'),
    'utf8',
  );
  const rows = [
    ...registrar.matchAll(
      /\[\s*'([^']+)',\s*(?:\/\/.*\n\s*)?(?:'(node ([^']+\.mjs) %O %A %B(?: [^'\n]+)?)'|"(node ([^"]+\.mjs) %O %A %B(?: [^"\n]+)?)"),?\s*\]/g,
    ),
  ].map(([all, name, single, singleScript, double, doubleScript]) => [
    all,
    name,
    single ?? double,
    singleScript ?? doubleScript,
  ]);
  assert.ok(rows.length >= 2, 'expected both wiki and render metadata driver rows');
  // Every driver the template repairs must be a row this parity reads (plan 6236 review: a
  // quoted row the regex could not parse was silently skipped).
  const templateNames = [...TEMPLATE.matchAll(/\[merge "([^"]+)"\]/g)].map((m) => m[1]).sort();
  assert.deepEqual(rows.map((row) => row[1]).sort(), templateNames);
  for (const [, name, command, script] of rows) {
    const block = TEMPLATE.split(`[merge "${name}"]`)[1]?.split('[')[0];
    assert.ok(block, `git-config.template is missing merge driver ${name}`);
    assert.equal(block.match(/driver = (.+)/)?.[1], command, `${name} command must match`);
    assert.ok(
      existsSync(join(repoRootFrom(dirname(fileURLToPath(import.meta.url))), script)),
      `the registered driver ${script} does not exist on disk`,
    );
  }
});

test('resolveGitCommonDir: main-checkout layout (.git directory)', () => {
  const repo = mkdtempSync(join(tmpdir(), 'gmh-main-'));
  mkdirSync(join(repo, '.git'));
  const nested = join(repo, 'a', 'b');
  mkdirSync(nested, { recursive: true });
  assert.equal(resolveGitCommonDir(nested), join(repo, '.git'));
});

test('resolveGitCommonDir: linked-worktree layout (.git file → gitdir → commondir)', () => {
  const repo = mkdtempSync(join(tmpdir(), 'gmh-wt-'));
  const privateDir = join(repo, '.git', 'worktrees', 'slug');
  mkdirSync(privateDir, { recursive: true });
  writeFileSync(join(privateDir, 'commondir'), '../..\n');
  const wt = join(repo, '.claude', 'worktrees', 'slug');
  mkdirSync(wt, { recursive: true });
  writeFileSync(join(wt, '.git'), `gitdir: ${privateDir}\n`);
  assert.equal(resolveGitCommonDir(wt), join(repo, '.git'));
});

test('detect: healthy fixture → no findings (exit-0 shape)', () => {
  assert.deepEqual(detectCorruption(healthyCommonDir()), []);
});

test('detect: fully NUL config (the 07-07/07-13 shape) → named config finding', () => {
  const commonDir = healthyCommonDir();
  writeFileSync(join(commonDir, 'config'), nulBuf(1925));
  const findings = detectCorruption(commonDir);
  assert.equal(findings.length, 1);
  assert.equal(findings[0].kind, 'config');
  assert.equal(findings[0].rel, 'config');
  assert.match(findings[0].reason, /NUL/);
});

test('detect: NUL-free config missing remote.origin.url (the 07-09 truncation, sans padding) → finding', () => {
  const commonDir = healthyCommonDir();
  writeFileSync(join(commonDir, 'config'), '[core]\n\trepositoryformatversion = 0\n');
  const findings = detectCorruption(commonDir);
  assert.equal(findings.length, 1);
  assert.equal(findings[0].kind, 'config');
});

test('detect: NUL-filled remote-tracking ref → finding flagged remoteTracking', () => {
  const commonDir = healthyCommonDir();
  writeFileSync(join(commonDir, 'refs', 'remotes', 'origin', 'master'), nulBuf(41));
  const findings = detectCorruption(commonDir);
  assert.equal(findings.length, 1);
  assert.equal(findings[0].kind, 'ref');
  assert.equal(findings[0].remoteTracking, true);
  assert.equal(findings[0].rel, 'refs/remotes/origin/master');
});

test('detect: NUL-filled local head → finding NOT remoteTracking', () => {
  const commonDir = healthyCommonDir();
  writeFileSync(join(commonDir, 'refs', 'heads', 'master'), nulBuf(41));
  const findings = detectCorruption(commonDir);
  assert.equal(findings.length, 1);
  assert.equal(findings[0].remoteTracking, false);
});

test('detect: corrupt shared HEAD → surfaced as kind head', () => {
  const commonDir = healthyCommonDir();
  writeFileSync(join(commonDir, 'HEAD'), nulBuf(23));
  const findings = detectCorruption(commonDir);
  assert.equal(findings.length, 1);
  assert.equal(findings[0].kind, 'head');
});

test('detect: transient .lock files under refs/ are never judged', () => {
  const commonDir = healthyCommonDir();
  writeFileSync(join(commonDir, 'refs', 'heads', 'master.lock'), '');
  assert.deepEqual(detectCorruption(commonDir), []);
});

test('detect: healthy packed-refs (header + sha + peeled lines) passes', () => {
  const commonDir = healthyCommonDir();
  writeFileSync(
    join(commonDir, 'packed-refs'),
    '# pack-refs with: peeled fully-peeled sorted \n' +
      `${'b'.repeat(40)} refs/heads/staging\n` +
      `${'c'.repeat(40)} refs/tags/card-v1\n` +
      `^${'d'.repeat(40)}\n`,
  );
  assert.deepEqual(detectCorruption(commonDir), []);
});

test('detect: NUL-filled packed-refs → named finding, kind packed-refs', () => {
  const commonDir = healthyCommonDir();
  writeFileSync(join(commonDir, 'packed-refs'), nulBuf(500));
  const findings = detectCorruption(commonDir);
  assert.equal(findings.length, 1);
  assert.equal(findings[0].kind, 'packed-refs');
  assert.equal(findings[0].rel, 'packed-refs');
});

test('detect: NUL-filled worktree private HEAD → surfaced finding (kind head)', () => {
  const commonDir = healthyCommonDir();
  mkdirSync(join(commonDir, 'worktrees', 'slug-a'), { recursive: true });
  writeFileSync(join(commonDir, 'worktrees', 'slug-a', 'HEAD'), nulBuf(23));
  const findings = detectCorruption(commonDir);
  assert.equal(findings.length, 1);
  assert.equal(findings[0].kind, 'head');
  assert.equal(findings[0].rel, 'worktrees/slug-a/HEAD');
});

test('detect: healthy worktree HEADs (symref or detached sha) pass', () => {
  const commonDir = healthyCommonDir();
  mkdirSync(join(commonDir, 'worktrees', 'a'), { recursive: true });
  mkdirSync(join(commonDir, 'worktrees', 'b'), { recursive: true });
  writeFileSync(join(commonDir, 'worktrees', 'a', 'HEAD'), 'ref: refs/heads/worktree-a\n');
  writeFileSync(join(commonDir, 'worktrees', 'b', 'HEAD'), SHA); // detached
  assert.deepEqual(detectCorruption(commonDir), []);
});

test('repair: corrupt packed-refs is SURFACED, never rewritten', () => {
  const commonDir = healthyCommonDir();
  writeFileSync(join(commonDir, 'packed-refs'), nulBuf(500));
  const { healed, surfaced } = repairCorruption(commonDir, detectCorruption(commonDir), {
    _exec: execSpy(),
  });
  assert.equal(healed.length, 0);
  assert.equal(surfaced.length, 1);
  assert.deepEqual(readFileSync(join(commonDir, 'packed-refs')), nulBuf(500)); // untouched
});

// Repair tests use an _exec spy — no real git children, no network.
function execSpy(responses = {}) {
  const calls = [];
  const fn = (cmd, args) => {
    calls.push([cmd, ...args]);
    const key = args.filter((a) => a !== '-C' && !a.includes('gmh-')).join(' ');
    for (const [needle, resp] of Object.entries(responses)) if (key.includes(needle)) return resp;
    return '';
  };
  fn.calls = calls;
  return fn;
}

test('repair: NUL config → forensic backup keeps the corrupt bytes, config rebuilt byte-equal to the committed template', () => {
  const commonDir = healthyCommonDir();
  writeFileSync(join(commonDir, 'config'), nulBuf(100));
  const _exec = execSpy();
  const { healed, surfaced } = repairCorruption(commonDir, detectCorruption(commonDir), {
    _exec,
    now: new Date('2026-07-13T12:14:00Z'),
  });
  assert.equal(healed.length, 1);
  assert.equal(surfaced.length, 0);
  assert.equal(readFileSync(join(commonDir, 'config'), 'utf8'), TEMPLATE);
  const bak = join(commonDir, 'config.corrupted-backup-2026-07-13');
  assert.ok(existsSync(bak));
  assert.deepEqual(readFileSync(bak), nulBuf(100));
  // config repair triggers a refetch of the remote-tracking cache
  assert.ok(_exec.calls.some((c) => c.join(' ').includes('fetch origin')));
});

test('repair: same-SECOND re-corruptions → three distinct backups, evidence never overwritten', () => {
  const commonDir = healthyCommonDir();
  const now = new Date('2026-07-13T12:14:05Z');
  for (const size of [10, 20, 30]) {
    writeFileSync(join(commonDir, 'config'), nulBuf(size));
    repairCorruption(commonDir, detectCorruption(commonDir), { _exec: execSpy(), now });
  }
  const backups = readdirSync(commonDir).filter((f) => f.startsWith('config.corrupted-backup-'));
  assert.equal(backups.length, 3);
  assert.deepEqual(readFileSync(join(commonDir, 'config.corrupted-backup-2026-07-13')), nulBuf(10));
});

test('repair: rebuild bakes upstream stanzas for worktree branches into the ONE config write (no git config spawns)', () => {
  const commonDir = healthyCommonDir();
  mkdirSync(join(commonDir, 'worktrees', 'x'), { recursive: true });
  writeFileSync(join(commonDir, 'worktrees', 'x', 'HEAD'), 'ref: refs/heads/worktree-x\n');
  mkdirSync(join(commonDir, 'worktrees', 'detached'), { recursive: true });
  writeFileSync(join(commonDir, 'worktrees', 'detached', 'HEAD'), SHA); // detached → skipped
  writeFileSync(join(commonDir, 'config'), nulBuf(10));
  const _exec = execSpy();
  repairCorruption(commonDir, detectCorruption(commonDir), { _exec });
  const rebuilt = readFileSync(join(commonDir, 'config'), 'utf8');
  assert.ok(rebuilt.startsWith(TEMPLATE));
  assert.ok(
    rebuilt.includes('[branch "worktree-x"]\n\tremote = origin\n\tmerge = refs/heads/worktree-x'),
  );
  const flat = _exec.calls.map((c) => c.join(' '));
  assert.ok(!flat.some((c) => c.includes('config branch.')), 'no per-branch git config spawns');
});

test('repair: broken remote-tracking ref deleted + refetched; broken local head SURFACED, file untouched', () => {
  const commonDir = healthyCommonDir();
  writeFileSync(join(commonDir, 'refs', 'remotes', 'origin', 'master'), nulBuf(41));
  writeFileSync(join(commonDir, 'refs', 'heads', 'master'), nulBuf(41));
  const _exec = execSpy();
  const { healed, surfaced } = repairCorruption(commonDir, detectCorruption(commonDir), { _exec });
  assert.equal(healed.length, 1);
  assert.ok(!existsSync(join(commonDir, 'refs', 'remotes', 'origin', 'master')));
  assert.equal(surfaced.length, 1);
  assert.equal(surfaced[0].rel, 'refs/heads/master');
  assert.ok(existsSync(join(commonDir, 'refs', 'heads', 'master'))); // never touched
  assert.ok(_exec.calls.some((c) => c.join(' ').includes('fetch origin')));
});

test('repair: deleted origin/HEAD is recreated via remote set-head --auto', () => {
  const commonDir = healthyCommonDir();
  writeFileSync(join(commonDir, 'refs', 'remotes', 'origin', 'HEAD'), nulBuf(30));
  const _exec = execSpy();
  const { surfaced } = repairCorruption(commonDir, detectCorruption(commonDir), { _exec });
  assert.equal(surfaced.length, 0);
  assert.ok(_exec.calls.some((c) => c.join(' ').includes('remote set-head origin --auto')));
});

test('repair: fetch failure after repair is surfaced, never swallowed', () => {
  const commonDir = healthyCommonDir();
  writeFileSync(join(commonDir, 'refs', 'remotes', 'origin', 'master'), nulBuf(41));
  const _exec = (cmd, args) => {
    if (args.includes('fetch')) throw new Error('did not send all necessary objects');
    return '';
  };
  const { surfaced } = repairCorruption(commonDir, detectCorruption(commonDir), { _exec });
  assert.equal(surfaced.length, 1);
  assert.equal(surfaced[0].kind, 'fetch');
});

test('repair: healthy findings-empty input is a no-op (no git children spawned)', () => {
  const commonDir = healthyCommonDir();
  const _exec = execSpy();
  const { healed, surfaced } = repairCorruption(commonDir, [], { _exec });
  assert.equal(healed.length + surfaced.length, 0);
  assert.equal(_exec.calls.length, 0);
});

// Plan 8138 review: a copy-refresh registration left from an earlier config must not outlive it.
// The registrar reads the config of the checkout it sits in, so each case runs a COPY of the
// coord scripts inside a throwaway repo whose coord.config.json is the case's config.
const CR_COMMAND = 'node scripts/coord/copy-refresh-merge-driver.mjs %O %A %B %P';
function runRegistrarWith(copyRefresh, seedDrivers) {
  const root = mkdtempSync(join(tmpdir(), 'gmh-emd-'));
  const here = dirname(fileURLToPath(import.meta.url));
  cpSync(here, join(root, 'scripts', 'coord'), {
    recursive: true,
    filter: (src) => !src.endsWith('.test.mjs'),
  });
  writeFileSync(join(root, 'coord.config.json'), JSON.stringify({ land: { copyRefresh } }));
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  git('init', '-q');
  for (const [name, command] of seedDrivers) git('config', `merge.${name}.driver`, command);
  execFileSync('node', [join(root, 'scripts', 'coord', 'ensure-merge-drivers.mjs')], {
    cwd: root,
    encoding: 'utf8',
    stdio: 'pipe',
  });
  return (name) => {
    try {
      return git('config', '--local', `merge.${name}.driver`);
    } catch {
      return null;
    }
  };
}

test('ensure-merge-drivers: no copy-refresh spec unsets a stale copy-refresh registration, never another driver', () => {
  const read = runRegistrarWith(null, [
    ['page-set-copy-refresh', CR_COMMAND],
    ['other-name', CR_COMMAND],
    ['custom-driver', 'node scripts/other.mjs %O %A %B'],
  ]);
  assert.equal(read('page-set-copy-refresh'), null);
  assert.equal(read('other-name'), null);
  assert.equal(read('custom-driver'), 'node scripts/other.mjs %O %A %B');
  assert.match(read('wiki-updated') ?? '', /wiki-updated-merge-driver/);
});

test('ensure-merge-drivers: a stale key with several values never stops later stale keys going (plan 8138 review 2)', () => {
  const root = mkdtempSync(join(tmpdir(), 'gmh-multi-'));
  const here = dirname(fileURLToPath(import.meta.url));
  cpSync(here, join(root, 'scripts', 'coord'), {
    recursive: true,
    filter: (src) => !src.endsWith('.test.mjs'),
  });
  writeFileSync(join(root, 'coord.config.json'), JSON.stringify({ land: { copyRefresh: null } }));
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', '--add', 'merge.aaa-stale.driver', CR_COMMAND);
  git('config', '--add', 'merge.aaa-stale.driver', CR_COMMAND);
  git('config', 'merge.zzz-stale.driver', CR_COMMAND);
  execFileSync('node', [join(root, 'scripts', 'coord', 'ensure-merge-drivers.mjs')], {
    cwd: root,
    encoding: 'utf8',
    stdio: 'pipe',
  });
  let left = '';
  try {
    left = git('config', '--local', '--get-regexp', '^merge\\.(aaa|zzz)-stale\\.driver$');
  } catch {
    /* exit 1: no key matches, which is the wanted state */
  }
  assert.equal(left, '');
});

test('ensure-merge-drivers: a renamed copy-refresh driver drops the old name and keeps the new one', () => {
  const read = runRegistrarWith(
    {
      driver: 'renamed-copy-refresh',
      pathPattern: '^data/(?<country>[A-Z]{2})/(?<id>item-[0-9]+)\\.json$',
      identity: { country: 'country', id: 'itemId' },
      rows: 'pages',
      rowKey: 'url',
      evidence: ['textSha256', 'renderedAt'],
    },
    [['page-set-copy-refresh', CR_COMMAND]],
  );
  assert.equal(read('page-set-copy-refresh'), null);
  assert.equal(read('renamed-copy-refresh'), CR_COMMAND);
});
