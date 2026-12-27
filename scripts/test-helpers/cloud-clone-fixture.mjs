// A disposable origin plus a short clone of it, the shape a cloud box starts with (plan 9066).
// Used by cloud-history.test.mjs and fetch-origin.test.mjs.
import { execFileSync } from 'node:child_process';
import { rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { CLOUD_SIGNAL_ENV } from '../coord/cloud-history.mjs';
import { trackedMkdtempSync } from './tracked-tmpdir.mjs';

const mkdtempSync = trackedMkdtempSync();

export const CLOUD_ENV = { [CLOUD_SIGNAL_ENV]: 'acct-uuid-test' };
export const PLANS = 'refs/remotes/origin/coord/plans';

const gitIn =
  (dir) =>
  (...a) =>
    execFileSync('git', ['-C', dir, ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

/**
 * Origin: master c0..c4 (`rolling.txt` changes in every commit, `gone.txt` exists only in c0),
 * coord/plans with two commits, and an unrelated branch `side`. `work` is a `--depth=1` clone of
 * master that carries the wildcard refspec. `filter: false` makes origin decline filtering;
 * `depth: null` clones in full.
 */
export function cloudClone({ filter = true, depth = 1 } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'cloud-history-'));
  const origin = join(root, 'origin.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'master', origin]);
  gitIn(origin)('config', 'uploadpack.allowFilter', String(filter));
  // Asked for by id: GitHub allows it, and a partial clone's downloads need it.
  gitIn(origin)('config', 'uploadpack.allowAnySHA1InWant', 'true');
  const seedDir = join(root, 'seed');
  execFileSync('git', ['init', '-q', '-b', 'master', seedDir]);
  const identify = (g) => {
    g('config', 'user.email', 't@t.t');
    g('config', 'user.name', 't');
    g('config', 'commit.gpgsign', 'false');
    g('config', 'core.autocrlf', 'false');
  };
  const seed = gitIn(seedDir);
  identify(seed);
  seed('remote', 'add', 'origin', origin);
  const commit = (files, message) => {
    for (const [name, text] of Object.entries(files)) writeFileSync(join(seedDir, name), text);
    seed('add', '-A');
    seed('commit', '-qm', message);
    return seed('rev-parse', 'HEAD').trim();
  };
  const first = commit({ 'gone.txt': 'only in c0\n', 'rolling.txt': 'rolling c0\n' }, 'c0');
  seed('rm', '-q', 'gone.txt');
  for (const n of ['c1', 'c2', 'c3', 'c4']) commit({ 'rolling.txt': `rolling ${n}\n` }, n);
  for (const [branch, names] of [
    ['coord/plans', ['p0', 'p1']],
    ['side', ['s0', 's1', 's2']],
  ]) {
    seed('checkout', '-q', '--orphan', branch);
    for (const n of names) commit({ [`${n}.txt`]: `${n}\n`, 'rolling.txt': `${branch} ${n}\n` }, n);
    seed('checkout', '-q', 'master');
  }
  seed('push', '-q', 'origin', 'master', 'coord/plans', 'side');

  const dir = join(root, 'work');
  // The file:// transport respects --depth and --filter; a bare path does not.
  const url = pathToFileURL(origin).href;
  const short = depth === null ? [] : [`--depth=${depth}`, '--single-branch'];
  execFileSync('git', ['clone', '-q', ...short, '-c', 'core.autocrlf=false', url, dir]);
  const g = gitIn(dir);
  identify(g);
  g('config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*');

  return {
    root,
    origin,
    dir,
    g,
    seed,
    first,
    // One more commit on origin's master; the clone does not know it yet.
    advance(message = 'later') {
      const sha = commit({ 'rolling.txt': `rolling ${message}\n` }, message);
      seed('push', '-q', 'origin', 'master');
      return sha;
    },
    masterTip: () => seed('rev-parse', 'master').trim(),
    shallow: () => g('rev-parse', '--is-shallow-repository').trim() === 'true',
    config(key) {
      try {
        return g('config', '--get', key).trim();
      } catch {
        return null;
      }
    },
    hasRef(ref) {
      try {
        g('rev-parse', '-q', '--verify', ref);
        return true;
      } catch {
        return false;
      }
    },
    privateRefs: () => g('for-each-ref', '--format=%(refname)', 'refs/cloud-preflight/').trim(),
    // Contents a tree or history names and this clone lacks. --missing=print never downloads.
    missing: (...revs) =>
      g('rev-list', '--objects', '--missing=print', ...revs)
        .split(/\r?\n/)
        .filter((l) => l.startsWith('?'))
        .map((l) => l.slice(1)),
    // Branch, tip, index and working tree, which no cloud fetch may change.
    checkout: () =>
      [
        g('symbolic-ref', '-q', 'HEAD'),
        g('rev-parse', 'HEAD'),
        g('ls-files', '-s'),
        g('status', '--porcelain'),
      ].join('\n'),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}
