import { scrubGitRepoSelectors } from './child-env.mjs';
scrubGitRepoSelectors();
// scripts/coord/epic-claim.test.mjs (plan 6858): the name-paired test of the genuinely new module
// epic-claim.mjs. One bare origin and two working clones stand for two sessions that share only
// origin; every push lands on the throwaway origin, never the real repo. The cases go through the
// module's front door: main(argv, { mainDir, env }) under a chosen coordination identity.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readEpicHolders, main } from './epic-claim.mjs';
import { trackedMkdtempSync } from '../test-helpers/tracked-tmpdir.mjs';

const mkdtempSync = trackedMkdtempSync();
const SLUG = 'first-epic';

// One bare origin plus two working clones (one per simulated session).
function makeOriginWithClones() {
  const origin = mkdtempSync(join(tmpdir(), 'epicclaim-origin-'));
  execFileSync('git', ['init', '--bare', '-q', '-b', 'master', origin]);
  const dirs = [0, 1].map((i) => {
    const dir = mkdtempSync(join(tmpdir(), `epicclaim-work${i}-`));
    const g = (...a) => execFileSync('git', ['-C', dir, ...a], { encoding: 'utf8' });
    g('init', '-q', '-b', 'master');
    g('config', 'user.email', 't@t.t');
    g('config', 'user.name', 'T');
    g('config', 'commit.gpgsign', 'false');
    g('remote', 'add', 'origin', origin);
    if (i === 0) {
      writeFileSync(join(dir, 'f.txt'), 'one\n');
      g('add', 'f.txt');
      g('commit', '-qm', 'init');
      g('push', '-q', 'origin', 'master');
    }
    return dir;
  });
  // The claim ref as origin holds it, found by its tail, so the test never names the prefix.
  const refName = (slug = SLUG) =>
    execFileSync('git', ['-C', origin, 'for-each-ref', '--format=%(refname)'], { encoding: 'utf8' })
      .split('\n')
      .find((r) => r.endsWith(`/epic-claims/${slug}`));
  const lsRef = () => {
    const ref = refName();
    if (!ref) return '';
    return execFileSync('git', ['ls-remote', origin, ref], { encoding: 'utf8' })
      .trim()
      .split('\t')[0];
  };
  const log = () =>
    execFileSync('git', ['-C', origin, 'log', '--format=%s', refName()], { encoding: 'utf8' })
      .trim()
      .split('\n')
      .reverse();
  return { origin, dirs, lsRef, log, refName };
}

// Drive the CLI as one session; returns { code, out, err }.
function run(dir, session, argv) {
  const out = [];
  const err = [];
  const code = main(argv, {
    mainDir: dir,
    env: { COORD_SESSION_ID: session },
    out: (s) => out.push(s),
    err: (s) => err.push(s),
  });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

test('the commit messages and the ref name a take, a take-over and a release leave on origin', () => {
  const { dirs, refName, log } = makeOriginWithClones();
  assert.equal(refName(), undefined, 'no claim ref before the first take');
  assert.equal(run(dirs[0], 'session-a', ['take', SLUG]).code, 0);
  assert.match(refName(), /^refs\/.+\/epic-claims\/first-epic$/);
  assert.equal(run(dirs[1], 'session-b', ['take', SLUG]).code, 0);
  assert.equal(run(dirs[1], 'session-b', ['release', SLUG]).code, 0);
  const [take, takeOver, release] = log();
  assert.match(
    take,
    /^epic-claim epic=first-epic session=session-a host=\S+ at=\d{4}-\d\d-\d\dT\S+Z$/,
  );
  assert.doesNotMatch(take, /took-over-from/);
  assert.match(
    takeOver,
    /^epic-claim epic=first-epic session=session-b host=\S+ at=\S+ took-over-from=session-a$/,
  );
  assert.match(release, /^epic-claim RELEASED epic=first-epic session=session-b at=\S+$/);
  // Read back through the front door: the release reads as not held, the take as held.
  assert.equal(readEpicHolders(dirs[0])[SLUG].held, false);
  assert.equal(readEpicHolders(dirs[0])[SLUG].session, 'session-b');
  assert.equal(run(dirs[0], 'session-a', ['take', SLUG]).code, 0);
  const held = readEpicHolders(dirs[1])[SLUG];
  assert.equal(held.held, true);
  assert.equal(held.session, 'session-a');
  assert.match(held.at, /^\d{4}-\d\d-\d\dT/);
});

test('a slug that is not slug-shaped is a usage error before any git call', () => {
  const errs = [];
  const r = main(['take', 'Bad_Slug'], {
    mainDir: '/nonexistent-dir',
    env: { COORD_SESSION_ID: 's-a' },
    out: () => {},
    err: (m) => errs.push(m),
  });
  assert.equal(r, 2);
  assert.match(errs.join('\n'), /not an epic slug/);
  assert.equal(
    main(['take'], {
      mainDir: '/nonexistent-dir',
      env: { COORD_SESSION_ID: 's-a' },
      err: () => {},
    }),
    2,
  );
  assert.equal(
    main(['frobnicate', SLUG], { mainDir: '/nonexistent-dir', env: {}, err: () => {} }),
    2,
  );
});

test('take, take-over, no-op release, release and re-take on one origin with two sessions', () => {
  const { dirs, lsRef, log } = makeOriginWithClones();
  const [a, b] = dirs;

  // A takes; B sees A.
  assert.equal(run(a, 'session-a', ['take', SLUG]).code, 0);
  const tipAfterA = lsRef();
  assert.ok(tipAfterA, 'the claim ref exists on origin');
  const stB = run(b, 'session-b', ['status', SLUG]);
  assert.equal(stB.code, 0);
  assert.match(stB.out, /first-epic: held by session-a/);

  // A second take by the holder writes nothing.
  assert.equal(run(a, 'session-a', ['take', SLUG]).code, 0);
  assert.equal(lsRef(), tipAfterA);

  // B takes over; A sees B; both takes are in the history, B's naming the take-over.
  const takeB = run(b, 'session-b', ['take', SLUG]);
  assert.equal(takeB.code, 0);
  assert.match(takeB.out, /took first-epic over from session-a/);
  const stA = run(a, 'session-a', ['status', SLUG]);
  assert.match(stA.out, /held by session-b/);
  const history = log();
  assert.equal(history.length, 2);
  assert.match(history[0], /^epic-claim epic=first-epic session=session-a /);
  assert.doesNotMatch(history[0], /took-over-from/);
  assert.match(
    history[1],
    /^epic-claim epic=first-epic session=session-b .* took-over-from=session-a$/,
  );

  // A's release is a no-op: it does not hold the epic.
  const tipAfterB = lsRef();
  const relA = run(a, 'session-a', ['release', SLUG]);
  assert.equal(relA.code, 0);
  assert.match(relA.out, /held by session-b .*, not by this session; nothing written/);
  assert.equal(lsRef(), tipAfterB);

  // B releases; status says not held; the ref is still there.
  assert.equal(run(b, 'session-b', ['release', SLUG]).code, 0);
  assert.ok(lsRef(), 'a release never deletes the ref');
  assert.match(run(a, 'session-a', ['status', SLUG]).out, /first-epic: not held/);
  assert.equal(run(a, 'session-a', ['release', SLUG]).code, 0, 'releasing a free epic is a no-op');
  assert.equal(log().length, 3);

  // A later take fast-forwards over the release commit.
  const releaseTip = lsRef();
  assert.equal(run(a, 'session-a', ['take', SLUG]).code, 0);
  assert.notEqual(lsRef(), releaseTip);
  assert.ok(lsRef());
  const full = log();
  assert.equal(full.length, 4);
  assert.match(full[2], /^epic-claim RELEASED /);
  assert.doesNotMatch(full[3], /took-over-from/, 'a take over a release names no previous holder');
  assert.match(run(b, 'session-b', ['status', SLUG]).out, /held by session-a/);
});

test('readEpicHolders lists every claim with its holder; status with no slug prints the held ones', () => {
  const { dirs } = makeOriginWithClones();
  const [a, b] = dirs;
  assert.deepEqual(readEpicHolders(b), {});
  assert.match(run(b, 'session-b', ['status']).out, /no epic is held/);

  run(a, 'session-a', ['take', 'epic-one']);
  run(a, 'session-a', ['take', 'epic-two']);
  run(a, 'session-a', ['release', 'epic-two']);
  const holders = readEpicHolders(b);
  assert.equal(holders['epic-one'].held, true);
  assert.equal(holders['epic-one'].session, 'session-a');
  assert.equal(holders['epic-two'].held, false);
  const all = run(b, 'session-b', ['status']);
  assert.match(all.out, /epic-one: held by session-a/);
  assert.doesNotMatch(all.out, /epic-two/);
});

test('readEpicHolders answers null when origin cannot be read', () => {
  const dir = mkdtempSync(join(tmpdir(), 'epicclaim-noremote-'));
  execFileSync('git', ['-C', dir, 'init', '-q', '-b', 'master']);
  assert.equal(readEpicHolders(dir), null);
});

test('take with no coordination identity is a usage error, not a push', () => {
  const { dirs, lsRef } = makeOriginWithClones();
  const err = [];
  const code = main(['take', SLUG], { mainDir: dirs[0], env: {}, err: (s) => err.push(s) });
  assert.equal(code, 2);
  assert.match(err.join('\n'), /no coordination identity/);
  assert.equal(lsRef(), '');
});
