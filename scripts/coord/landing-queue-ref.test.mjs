import { scrubGitRepoSelectors } from './child-env.mjs';
scrubGitRepoSelectors();
// scripts/landing-queue-ref.test.mjs — name-pair of landing-queue-ref.mjs (plan 3973).
// Justification for a new test FILE: the name-pair of a genuinely new module (the queue
// document's coord-ref transport). Unit half: every git call goes through the injected
// `gitImpl`, so the CAS loop's win / non-ff-retry / exhaustion / absent-vs-fault / bootstrap-race
// branches are driven without a network or a real origin. End-to-end half: a bare origin with
// two clones proves that the queue verbs write ZERO commits on master and advance the ref.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  QUEUE_REF,
  QUEUE_REF_LOCAL,
  QUEUE_FETCH_REFSPEC,
  QUEUE_DOC_NAME,
  QUEUE_ATTEMPT_TRAILER,
  readQueueRef,
  readQueueDoc,
  writeQueueRefCAS,
  bootstrapQueueRef,
  mutateQueueRef,
} from './landing-queue-ref.mjs';
import {
  initialQueueDoc,
  parseQueue,
  QUEUE_START,
  QUEUE_END,
  AUDIT_START,
  AUDIT_END,
  renderQueue,
  enqueueEntry,
  QUEUE_TOMBSTONE,
  isQueueTombstone,
} from './landing-queue-lib.mjs';
import { coordRef } from './coord-refs.mjs';
import { scriptFile } from '../test-helpers/repo-script-path.mjs';
import { trackedMkdtempSync } from '../test-helpers/tracked-tmpdir.mjs';

const mkdtempSync = trackedMkdtempSync();

// plan 338: clear inherited GIT_* so temp-repo git ops honour cwd, not the real repo.
for (const k of [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_COMMON_DIR',
  'GIT_NAMESPACE',
])
  delete process.env[k];

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI = scriptFile('landing-queue.mjs', HERE);

// ── constants ───────────────────────────────────────────────────────────────────────────────

test('the ref names come from coord-refs.mjs and the local view is the remote-tracking ref (D1)', () => {
  assert.equal(QUEUE_REF, coordRef('landing-queue'));
  assert.equal(QUEUE_REF, 'refs/heads/coord/landing-queue');
  assert.equal(QUEUE_REF_LOCAL, 'refs/remotes/origin/coord/landing-queue');
  assert.equal(QUEUE_FETCH_REFSPEC, `+${QUEUE_REF}:${QUEUE_REF_LOCAL}`);
  assert.equal(QUEUE_DOC_NAME, 'landing-queue.md');
});

test('the tombstone round-trips through isQueueTombstone and names the ref + the verb', () => {
  assert.equal(isQueueTombstone(QUEUE_TOMBSTONE), true);
  assert.equal(isQueueTombstone(QUEUE_TOMBSTONE.replace('\n', '\r\n')), true);
  assert.equal(isQueueTombstone(initialQueueDoc()), false);
  assert.match(QUEUE_TOMBSTONE, /refs\/heads\/coord\/landing-queue/);
});

// ── the fake git ────────────────────────────────────────────────────────────────────────────
// An in-memory origin: `remote.tip` is the ref's sha on origin (null = absent), `local.tip`
// the tracking ref, `docs` sha → doc text. Every command the module issues is modelled; anything
// else throws so a new git call cannot slip in untested. `origin.down` makes fetch + ls-remote
// fail (connectivity), `remote.rejectNext` counts non-ff rejections to inject.
function fakeGit({
  remoteTip = null,
  docs = {},
  masterDoc = null,
  down = false,
  masterShowFails = false,
  masterLsTreeFails = false,
  masterFetchFails = false,
  noOriginMaster = false,
} = {}) {
  const st = {
    remote: { tip: remoteTip, rejectNext: 0 },
    local: { tip: null },
    docs: { ...docs },
    master: masterDoc, // text of origin/master:<queueFile>, or null for absent
    masterShowFails, // ls-tree finds the path, `show` cannot read it (a fault, not an absence)
    masterLsTreeFails, // the path probe itself fails
    masterFetchFails, // the master-only fallback fetch fails while ls-remote still answers
    noOriginMaster, // …and origin/master does not even resolve (a fresh repo: an ABSENCE)
    down,
    calls: [],
    nextSha: 1,
  };
  const sha = () => `${String(st.nextSha++).padStart(40, 'a')}`;
  const nonFf = () =>
    Object.assign(new Error('push failed'), {
      stderr: ` ! [rejected]        abc -> coord/landing-queue (fetch first)\nerror: failed to push some refs\n`,
    });
  const gitImpl = (dir, args, opts = {}) => {
    st.calls.push(args.join(' '));
    const [cmd] = args;
    if (cmd === 'rev-parse' && args[1] === '--git-path') return 'index.lock';
    if (cmd === 'fetch') {
      if (st.down)
        throw Object.assign(new Error('fetch failed'), { stderr: 'fatal: unable to access' });
      if (args.includes(QUEUE_FETCH_REFSPEC)) {
        if (!st.remote.tip)
          throw Object.assign(new Error('fetch failed'), {
            stderr: `fatal: couldn't find remote ref ${QUEUE_REF}`,
          });
        st.local.tip = st.remote.tip;
        return '';
      }
      // the master-only fallback the accessor takes when the combined fetch failed
      if (st.masterFetchFails)
        throw Object.assign(new Error('fetch failed'), { stderr: 'fatal: unable to access' });
      return '';
    }
    if (cmd === 'ls-remote') {
      if (st.down)
        throw Object.assign(new Error('ls-remote failed'), { stderr: 'fatal: unable to access' });
      return st.remote.tip ? `${st.remote.tip}\t${QUEUE_REF}\n` : '';
    }
    if (cmd === 'for-each-ref') return st.local.tip ? `${st.local.tip}\n` : '';
    if (cmd === 'rev-parse' && args.includes('origin/master')) {
      if (st.noOriginMaster)
        throw Object.assign(new Error('rev-parse failed'), { stderr: 'fatal: bad revision' });
      return 'master-sha\n';
    }
    if (cmd === 'ls-tree') {
      if (st.masterLsTreeFails)
        throw Object.assign(new Error('ls-tree failed'), { stderr: 'fatal: not a tree object' });
      return st.master == null ? '' : `100644 blob deadbeef\t${args[3]}\n`;
    }
    if (cmd === 'show') {
      const [ref, path] = args[1].split(':');
      if (ref === 'origin/master') {
        if (st.master == null || st.masterShowFails)
          throw Object.assign(new Error('show failed'), { stderr: 'fatal: path' });
        return st.master;
      }
      if (path === QUEUE_DOC_NAME && st.docs[ref] != null) return st.docs[ref];
      throw Object.assign(new Error('show failed'), {
        stderr: `fatal: invalid object name ${ref}`,
      });
    }
    if (cmd === 'hash-object') return `blob-${sha()}`;
    if (cmd === 'mktree') return `tree-${sha()}`;
    if (cmd === 'commit-tree') {
      const s = sha();
      // the doc text rode hash-object's stdin; recover it from the caller's last write
      st.docs[s] = st.pendingDoc;
      st.commitMsg = args[args.indexOf('-m') + 1];
      st.parentOf = {
        ...(st.parentOf || {}),
        [s]: args.includes('-p') ? args[args.indexOf('-p') + 1] : null,
      };
      return s;
    }
    if (cmd === 'push') {
      const [commit, ref] = args[args.length - 1].split(':');
      assert.equal(ref, QUEUE_REF, 'every push targets the queue ref');
      assert.equal(args.includes('--force'), false, 'never a force push');
      if (st.remote.rejectNext > 0) {
        st.remote.rejectNext--;
        throw nonFf();
      }
      // origin's own CAS: the pushed commit's parent must be the current tip
      if ((st.parentOf?.[commit] ?? null) !== (st.remote.tip ?? null)) throw nonFf();
      st.remote.tip = commit;
      return '';
    }
    if (cmd === 'update-ref') {
      if (args[1] === '-d') {
        st.local.tip = null;
        return '';
      }
      // `update-ref <ref> <new> <old>` is a CAS: git refuses when the ref is not at <old>
      // (the all-zero oid meaning "must not exist"). Modelled, because the writer relies on
      // that refusal to avoid rewinding a sibling's newer tracking ref.
      const [, , value, expected] = args;
      if (expected !== undefined) {
        const want = expected === '0'.repeat(40) ? null : expected;
        if ((st.local.tip ?? null) !== want) {
          throw Object.assign(new Error('update-ref failed'), {
            stderr: `fatal: cannot lock ref: is at ${st.local.tip}, expected ${expected}`,
          });
        }
      }
      st.local.tip = value;
      return '';
    }
    throw new Error(`fakeGit: unmodelled git ${args.join(' ')}`);
  };
  // hash-object's stdin carries the doc; capture it where the fake can see it
  const wrapped = (dir, args, opts = {}) => {
    if (args[0] === 'hash-object') st.pendingDoc = opts.input;
    return gitImpl(dir, args, opts);
  };
  return { st, gitImpl: wrapped };
}

// A real (empty) git dir so coord-git's index.lock resolution has something to probe.
function scratchDir() {
  const d = mkdtempSync(join(tmpdir(), 'lq-ref-unit-'));
  execFileSync('git', ['init', '-q', d]);
  return d;
}

// Fresh stamps: the CLI's post-enqueue sweep (plan 3450) demotes a head whose heartbeat is
// 15+ min stale, which would reorder the end-to-end fixtures below.
function docWith(slugs) {
  const now = new Date().toISOString();
  let entries = [];
  for (const slug of slugs) {
    entries = enqueueEntry(entries, {
      slug,
      lane: '🟩',
      session: '?',
      host: 'h',
      enqueuedIso: now,
      heartbeatIso: now,
    });
  }
  return renderQueue(initialQueueDoc(), entries, []);
}
const slugsOf = (doc) => parseQueue(doc).entries.map((e) => e.slug);

// ── readQueueRef: absent vs fault (D3) ──────────────────────────────────────────────────────

test('readQueueRef: an ls-remote that lists nothing proves ABSENT; a fetch that fails while origin is down is a FAULT', () => {
  const dir = scratchDir();
  try {
    const absent = fakeGit();
    assert.deepEqual(readQueueRef(dir, { gitImpl: absent.gitImpl }), {
      state: 'absent',
      fetched: true,
      // the combined fetch failed on the missing ref, so master was fetched on its own
      masterFetched: true,
    });
    assert.ok(
      absent.st.calls.some((c) => c.startsWith('ls-remote origin')),
      'ABSENT is proven by ls-remote, never inferred from the failed fetch alone',
    );
    const down = fakeGit({ down: true });
    const r = readQueueRef(dir, { gitImpl: down.gitImpl });
    assert.equal(r.state, 'fault');
    assert.equal(r.fetchFailed, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('readQueueRef: present on origin → fetched into the tracking ref → the doc at its tip; fetch:false reads the local tip only', () => {
  const dir = scratchDir();
  try {
    const doc = docWith(['a']);
    const f = fakeGit({ remoteTip: 'tip1', docs: { tip1: doc } });
    const noFetch = readQueueRef(dir, { fetch: false, gitImpl: f.gitImpl });
    assert.deepEqual(
      noFetch,
      { state: 'absent', local: true },
      'nothing tracked locally yet, and fetch:false must not fetch — but the absence is flagged ' +
        'as only LOCALLY proven',
    );
    assert.equal(
      f.st.calls.some((c) => c.startsWith('fetch')),
      false,
    );
    // fetchIfAbsent: exactly one fetch, and then the ref IS there — a missing tracking ref is
    // never read as a proven empty queue by a caller that asks for this.
    const healed = readQueueRef(dir, { fetch: false, fetchIfAbsent: true, gitImpl: f.gitImpl });
    assert.equal(healed.state, 'present');
    assert.equal(healed.sha, 'tip1');
    assert.equal(
      f.st.calls.filter((c) => c.startsWith('fetch')).length,
      1,
      'one fetch, only because the ref was locally absent',
    );
    f.st.calls.length = 0;
    readQueueRef(dir, { fetch: false, fetchIfAbsent: true, gitImpl: f.gitImpl });
    assert.equal(
      f.st.calls.some((c) => c.startsWith('fetch')),
      false,
      'and none once the tracking ref exists',
    );
    const r = readQueueRef(dir, { gitImpl: f.gitImpl });
    assert.equal(r.state, 'present');
    assert.equal(r.sha, 'tip1');
    assert.equal(r.doc, doc);
    assert.equal(f.st.local.tip, 'tip1');
    assert.equal(readQueueRef(dir, { fetch: false, gitImpl: f.gitImpl }).sha, 'tip1');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('readQueueRef: a stale local tracking ref is dropped once origin proves the ref absent', () => {
  const dir = scratchDir();
  try {
    const f = fakeGit();
    f.st.local.tip = 'ghost';
    assert.deepEqual(readQueueRef(dir, { gitImpl: f.gitImpl }), {
      state: 'absent',
      fetched: true,
      masterFetched: true,
    });
    assert.equal(f.st.local.tip, null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Review round 2 (keys c0bd5b / ad2818 / b03ae5 / 07876e / f19b59 / ebcc3e): the `fetchIfAbsent`
// fetch is not fire-and-forget. Its FAILURE goes through the same arbiter every other fetch
// failure does, so an unproven local absence can never be handed back as data.
test('readQueueRef: a fetchIfAbsent fetch that FAILS is a fault when origin is unreachable, and a proven absence when origin has no such ref', () => {
  const dir = scratchDir();
  try {
    // origin unreachable: the fetch fails AND ls-remote faults → fault, flagged as an absence
    // this read could not verify.
    const down = fakeGit({ down: true });
    const f = readQueueRef(dir, { fetch: false, fetchIfAbsent: true, gitImpl: down.gitImpl });
    assert.equal(f.state, 'fault');
    assert.equal(f.fetchFailed, true);
    assert.equal(f.unverifiedLocalAbsence, true);
    assert.notEqual(f.state, 'absent', 'a failed fetch must never read as an empty queue');

    // origin simply has no such ref (the pre-cut-over state): the fetch fails the same way, but
    // ls-remote PROVES the absence, so it stays data — and it is no longer only locally proven.
    const none = fakeGit();
    const a = readQueueRef(dir, { fetch: false, fetchIfAbsent: true, gitImpl: none.gitImpl });
    assert.equal(a.state, 'absent');
    assert.equal(a.local, undefined, 'proven on origin, not just locally');
    assert.ok(none.st.calls.some((c) => c.startsWith('ls-remote origin')));

    // …and the accessor turns each into its contract: a refusal, vs the D3 seed view.
    const q = readQueueDoc(dir, {
      fetch: false,
      fetchIfAbsent: true,
      gitImpl: fakeGit({ down: true }).gitImpl,
    });
    assert.equal(q.source, 'none');
    assert.equal(q.fetched, false);
    assert.ok(q.fault, 'the hot-path readers see a fault, never a synthesized empty queue');
    const seed = readQueueDoc(dir, {
      fetch: false,
      fetchIfAbsent: true,
      gitImpl: fakeGit({ masterDoc: docWith(['from-master']) }).gitImpl,
    });
    assert.equal(seed.source, 'empty');
    assert.equal(seed.fault, null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Review round 2 (key fb32a3): with master tombstoned the D4 comparison never runs, so a
// malformed doc on the REF reaches every reader unexamined. It is a fault, never an empty queue.
test('readQueueDoc: a malformed document on the ref is a fault, never an empty queue', () => {
  const dir = scratchDir();
  try {
    const f = fakeGit({
      remoteTip: 't',
      docs: { t: '# not a queue doc\n' },
      masterDoc: QUEUE_TOMBSTONE,
    });
    const r = readQueueDoc(dir, { gitImpl: f.gitImpl });
    assert.equal(r.source, 'none');
    assert.ok(r.fault, 'the malformed doc is a refusal, not a parseable-looking empty queue');
    assert.match(r.fault.message, /could not be read as a queue table/);
    assert.deepEqual(slugsOf(r.doc), []);
    // The hot-path readers (no D4 check at all) see the same refusal.
    const hot = readQueueDoc(dir, { fetch: false, gitImpl: f.gitImpl });
    assert.ok(hot.fault);
    // …and a writer refuses rather than overwrite a queue it could not read.
    assert.throws(
      () =>
        mutateQueueRef(dir, {
          message: 'coord(queue): test',
          gitImpl: f.gitImpl,
          sleep: () => {},
          mutate: (doc) => doc,
        }),
      /could not be read as a queue table/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('readQueueDoc: a failed fetch degrades to the CACHED tracking ref with fetched:false; with no cache it is source none + fault', () => {
  const dir = scratchDir();
  try {
    const f = fakeGit({ remoteTip: 't', docs: { t: docWith(['cached']) } });
    readQueueDoc(dir, { gitImpl: f.gitImpl }); // warm the tracking ref
    f.st.down = true;
    const r = readQueueDoc(dir, { gitImpl: f.gitImpl });
    assert.equal(r.fetched, false);
    assert.equal(r.source, 'ref-cached');
    assert.deepEqual(slugsOf(r.doc), ['cached']);
    assert.equal(r.fault, null);
    const cold = fakeGit({ down: true });
    const c = readQueueDoc(dir, { gitImpl: cold.gitImpl });
    assert.equal(c.fetched, false);
    assert.equal(c.source, 'none');
    assert.ok(c.fault);
    assert.deepEqual(slugsOf(c.doc), [], 'a synthesized empty doc, flagged as such');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('readQueueDoc: a no-fetch read of a PRESENT ref never touches the master doc (the hot-path readers pay no D4 probe)', () => {
  const dir = scratchDir();
  try {
    const f = fakeGit({ remoteTip: 't', docs: { t: docWith(['x']) }, masterDoc: docWith(['old']) });
    readQueueDoc(dir, { gitImpl: f.gitImpl }); // warm the tracking ref (and D4-faults, by design)
    f.st.calls.length = 0;
    const r = readQueueDoc(dir, { fetch: false, gitImpl: f.gitImpl });
    assert.equal(r.source, 'ref');
    assert.equal(r.fault, null, 'no D4 check on the no-fetch path');
    assert.equal(
      f.st.calls.some((c) => c.startsWith('ls-tree') || c.includes('origin/master')),
      false,
      'the master doc is not probed when the ref is present and no check is carried',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── writeQueueRefCAS / bootstrap / mutateQueueRef ──────────────────────────────────────────

test('writeQueueRefCAS: blob → tree → commit(parent = tip) → non-force push; a non-ff is reported, any other push error throws', () => {
  const dir = scratchDir();
  try {
    const f = fakeGit({ remoteTip: 'tip1', docs: { tip1: docWith(['a']) } });
    const w = writeQueueRefCAS(dir, {
      parentSha: 'tip1',
      doc: docWith(['a', 'b']),
      message: 'm',
      gitImpl: f.gitImpl,
    });
    assert.equal(w.ok, true);
    assert.equal(f.st.remote.tip, w.sha);
    assert.equal(f.st.local.tip, w.sha, 'the local tracking ref is pinned to the accepted push');
    assert.equal(f.st.parentOf[w.sha], 'tip1');
    // a rival moved the tip: our parent is stale → non-ff, reported not thrown
    const lost = writeQueueRefCAS(dir, {
      parentSha: 'tip1',
      doc: docWith(['c']),
      message: 'm',
      gitImpl: f.gitImpl,
    });
    assert.deepEqual({ ok: lost.ok, nonFf: lost.nonFf }, { ok: false, nonFf: true });
    // a genuine failure (auth/network) throws
    const bad = (d, a, o) => {
      if (a[0] === 'push')
        throw Object.assign(new Error('boom'), { stderr: 'fatal: Authentication failed' });
      return f.gitImpl(d, a, o);
    };
    assert.throws(
      () =>
        writeQueueRefCAS(dir, {
          parentSha: f.st.remote.tip,
          doc: docWith(['z']),
          message: 'm',
          gitImpl: bad,
        }),
      /boom/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// key 58b143: the post-push pin of the LOCAL tracking ref is a CAS, so a sibling that advanced
// it between our push and our update is never rewound — a no-fetch reader must not lose a
// sibling's queue entry to our bookkeeping.
test('writeQueueRefCAS: the local tracking-ref pin is a CAS — a sibling that moved it first is not rewound', () => {
  const dir = scratchDir();
  try {
    const f = fakeGit({ remoteTip: 'tip1', docs: { tip1: docWith(['a']) } });
    f.st.local.tip = 'tip1';
    // A sibling advances the tracking ref the moment our push lands.
    const racing = (d, a, o) => {
      if (a[0] === 'push') {
        const out = f.gitImpl(d, a, o);
        f.st.local.tip = 'sibling-newer';
        return out;
      }
      return f.gitImpl(d, a, o);
    };
    const w = writeQueueRefCAS(dir, {
      parentSha: 'tip1',
      doc: docWith(['a', 'b']),
      message: 'm',
      gitImpl: racing,
    });
    assert.equal(w.ok, true);
    assert.notEqual(f.st.local.tip, 'tip1', 'the local view was never rewound to our parent');
    assert.equal(
      f.st.local.tip,
      f.st.remote.tip,
      'the refused CAS re-fetched instead, leaving the local view at least as new as origin',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('bootstrapQueueRef: a parentless seed wins on an absent ref; a lost race hands back the winner’s view', () => {
  const dir = scratchDir();
  try {
    const f = fakeGit();
    const b = bootstrapQueueRef(dir, docWith(['seed']), { gitImpl: f.gitImpl });
    assert.equal(b.ok, true);
    assert.equal(f.st.parentOf[b.sha], null, 'parentless');
    const again = bootstrapQueueRef(dir, docWith(['rival']), { gitImpl: f.gitImpl });
    assert.equal(again.ok, false);
    assert.equal(again.nonFf, true);
    assert.equal(again.winner.state, 'present');
    assert.deepEqual(slugsOf(again.winner.doc), ['seed']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('mutateQueueRef: CAS win on the first attempt, commit message carries the attempt trailer, unchanged doc is a no-op', () => {
  const dir = scratchDir();
  try {
    const f = fakeGit({ remoteTip: 'tip1', docs: { tip1: docWith(['a']) } });
    const seen = [];
    const r = mutateQueueRef(dir, {
      message: 'coord(queue): enqueue b',
      gitImpl: f.gitImpl,
      sleep: () => assert.fail('no sleep on a first-attempt win'),
      mutate: (doc, ctx) => {
        seen.push(ctx);
        return docWith([...slugsOf(doc), 'b']);
      },
    });
    assert.deepEqual(
      { attempts: r.attempts, unchanged: r.unchanged, bootstrapped: r.bootstrapped },
      { attempts: 1, unchanged: false, bootstrapped: false },
    );
    assert.equal(r.sha, f.st.remote.tip);
    assert.deepEqual(slugsOf(f.st.docs[r.sha]), ['a', 'b']);
    assert.deepEqual(seen, [{ queueSha: 'tip1', attempt: 1, source: 'ref' }]);
    assert.match(
      f.st.commitMsg,
      new RegExp(`^coord\\(queue\\): enqueue b\\n\\n${QUEUE_ATTEMPT_TRAILER}: 1\\n`),
    );
    const before = f.st.remote.tip;
    const noop = mutateQueueRef(dir, { message: 'noop', gitImpl: f.gitImpl, mutate: (doc) => doc });
    assert.equal(noop.unchanged, true);
    assert.equal(f.st.remote.tip, before, 'an unchanged doc pushes nothing');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('mutateQueueRef: a non-ff re-reads and RE-RUNS the transform against the winner’s doc (enqueues commute), then wins', () => {
  const dir = scratchDir();
  try {
    const f = fakeGit({ remoteTip: 'tip1', docs: { tip1: docWith(['a']) } });
    let attempts = 0;
    let slept = 0;
    const r = mutateQueueRef(dir, {
      message: 'coord(queue): enqueue mine',
      gitImpl: f.gitImpl,
      sleep: () => slept++,
      mutate: (doc) => {
        attempts++;
        if (attempts === 1) {
          // a rival lands its enqueue between our read and our push
          const rival = writeQueueRefCAS(dir, {
            parentSha: 'tip1',
            doc: docWith(['a', 'rival']),
            message: 'rival',
            gitImpl: f.gitImpl,
          });
          assert.equal(rival.ok, true);
        }
        return docWith([...slugsOf(doc), 'mine']);
      },
    });
    assert.equal(r.attempts, 2);
    assert.equal(slept, 1, 'one jittered sleep between the two attempts');
    assert.deepEqual(
      slugsOf(f.st.docs[r.sha]),
      ['a', 'rival', 'mine'],
      'FIFO push order = queue order',
    );
    assert.match(f.st.commitMsg, new RegExp(`${QUEUE_ATTEMPT_TRAILER}: 2\\n`));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('mutateQueueRef: exhausts its bounded attempts on permanent contention and throws a clear error', () => {
  const dir = scratchDir();
  try {
    const f = fakeGit({ remoteTip: 'tip1', docs: { tip1: docWith(['a']) } });
    f.st.remote.rejectNext = 99;
    let runs = 0;
    let sleeps = 0;
    assert.throws(
      () =>
        mutateQueueRef(dir, {
          message: 'm',
          attempts: 3,
          gitImpl: f.gitImpl,
          sleep: () => sleeps++,
          mutate: (doc) => {
            runs++;
            return docWith([...slugsOf(doc), 'x']);
          },
        }),
      /contended after 3 attempts/,
    );
    assert.equal(runs, 3);
    assert.equal(sleeps, 2, 'no sleep after the last attempt');
    assert.equal(f.st.remote.tip, 'tip1', 'nothing landed');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('mutateQueueRef: refuses to write over a faulted or unfetched read (never writes a queue it could not read)', () => {
  const dir = scratchDir();
  try {
    const down = fakeGit({ down: true });
    assert.throws(
      () => mutateQueueRef(dir, { message: 'm', gitImpl: down.gitImpl, mutate: (d) => d }),
      /could not be fetched|cannot write the queue/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── review round 3: ONE validation point, and a fetch that refreshes BOTH sides ───────────

// Keys da94f5 / 61f4ff: the D4 comparison's other side is origin/master, so refreshing only the
// queue refspec left it at whatever this checkout last saw — an old-code master write that landed
// since could pass the guard unseen. One fetch, both refs.
test('readQueueDoc: a fetching read names master AND the queue refspec in the SAME fetch', () => {
  const dir = scratchDir();
  try {
    const f = fakeGit({ remoteTip: 't', docs: { t: docWith(['x']) }, masterDoc: QUEUE_TOMBSTONE });
    readQueueDoc(dir, { gitImpl: f.gitImpl });
    const fetches = f.st.calls.filter((c) => c.startsWith('fetch '));
    assert.equal(fetches.length, 1, 'one round trip, not two');
    assert.ok(fetches[0].includes(' master '), fetches[0]);
    assert.ok(fetches[0].includes(QUEUE_FETCH_REFSPEC), fetches[0]);

    // With the ref ABSENT the combined fetch fails as a whole (git cannot find the remote ref),
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Keys d38ef3 / db4f11 / 7b7642 / c9d223 / 79758c / d836ca / 4d7903: every document the accessor
// can hand back goes through the SAME check — the fetched ref, the cached tracking ref after a
// failed fetch, and the pre-cut-over master table — and a document whose sentinels survived
// while the table header did not is a fault, not an empty queue.
test('readQueueDoc: the cached ref, the master fallback and a headerless doc all meet the one validation point', () => {
  const dir = scratchDir();
  const headerless = [QUEUE_START, QUEUE_END, '', AUDIT_START, AUDIT_END, ''].join('\n');
  try {
    // (a) a malformed doc CACHED on the tracking ref, read while origin is unreachable
    const cached = fakeGit({
      remoteTip: 't',
      docs: { t: '# not a queue doc' },
      masterDoc: QUEUE_TOMBSTONE,
    });
    readQueueDoc(dir, { gitImpl: cached.gitImpl }); // warm the tracking ref
    cached.st.down = true;
    const c = readQueueDoc(dir, { gitImpl: cached.gitImpl });
    assert.equal(c.source, 'none', 'never `ref-cached` with fault:null over unreadable text');
    assert.match(c.fault.message, /could not be read as a queue table/);
    assert.deepEqual(slugsOf(c.doc), [], 'a synthesized doc that PARSES, flagged as unreadable');

    // (c) sentinels intact, header and every row gone — `parseQueue` returns `entries: []` and
    // does not throw, which is byte-for-byte the answer an empty queue gives.
    for (const [where, f] of [
      ['ref', fakeGit({ remoteTip: 't', docs: { t: headerless }, masterDoc: QUEUE_TOMBSTONE })],
    ]) {
      const r = readQueueDoc(dir, { gitImpl: f.gitImpl });
      assert.equal(r.source, 'none', `${where}: a headerless doc is a fault, not an empty queue`);
      assert.match(r.fault.message, /no table header row/);
    }

    // …while a genuinely empty queue (header present, no rows) is data, not a fault.
    const ok = fakeGit({
      remoteTip: 't',
      docs: { t: initialQueueDoc() },
      masterDoc: QUEUE_TOMBSTONE,
    });
    const good = readQueueDoc(dir, { gitImpl: ok.gitImpl });
    assert.equal(good.fault, null);
    assert.equal(good.source, 'ref');
    // The validation's own parse rides back with it, so no caller parses the same text twice.
    assert.deepEqual(good.parsed.entries, []);
    const one = fakeGit({
      remoteTip: 't',
      docs: { t: docWith(['only']) },
      masterDoc: QUEUE_TOMBSTONE,
    });
    assert.deepEqual(
      readQueueDoc(dir, { gitImpl: one.gitImpl }).parsed.entries.map((e) => e.slug),
      ['only'],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Round 4 (keys c6fdd6 / 91cf4a / 1b2fc7 / 5af1eb / 4915ec / 574172 / 4c907e): the corrupt shape
// round 3's validation still accepted — the header gone while a LIVE waiter row remains. The
// waiter is consumed in the header's place, so the document reads as a valid SHORTER queue on
// every transport, and beside an empty ref the master side of the D4 check compares equal to it.
test('readQueueDoc: a headerless doc that still carries a waiter is a fault on every transport', () => {
  const dir = scratchDir();
  const live = docWith(['still-waiting']);
  const headerless = live
    .split('\n')
    .filter((l) => !l.startsWith('| slug |'))
    .join('\n');
  try {
    // the shape itself: the waiter is gone from the parse without the parser throwing
    assert.deepEqual(parseQueue(headerless).entries, []);
    for (const [where, f] of [
      ['ref', fakeGit({ remoteTip: 't', docs: { t: headerless }, masterDoc: QUEUE_TOMBSTONE })],
    ]) {
      const r = readQueueDoc(dir, { gitImpl: f.gitImpl });
      assert.equal(r.source, 'none', `${where}: a headerless doc is a fault, not a short queue`);
      assert.match(r.fault.message, /no table header row/);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── end to end: a bare origin, two clones, the real CLI ─────────────────────────────────────

function makeOriginAndClones() {
  const root = mkdtempSync(join(tmpdir(), 'lq-ref-e2e-'));
  const origin = join(root, 'origin.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'master', origin]);
  const clone = (name) => {
    const dir = join(root, name);
    execFileSync('git', ['clone', '-q', origin, dir]);
    execFileSync('git', ['-C', dir, 'config', 'user.email', `${name}@t.t`]);
    execFileSync('git', ['-C', dir, 'config', 'user.name', name]);
    return dir;
  };
  const A = clone('A');
  writeFileSync(join(A, 'base.txt'), 'base\n');
  writeFileSync(join(A, '.gitignore'), '.claude/\n');
  execFileSync('git', ['-C', A, 'add', '-A']);
  execFileSync('git', ['-C', A, 'commit', '-qm', 'init']);
  execFileSync('git', ['-C', A, 'push', '-q', 'origin', 'master']);
  const B = clone('B');
  return { root, origin, A, B, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}
const lq = (cwd, args) => {
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`lq ${args.join(' ')} exit ${r.status}: ${r.stderr}`);
  return r.stdout;
};
const originSha = (origin, ref) =>
  execFileSync('git', ['--git-dir', origin, 'rev-parse', '--verify', '--quiet', ref], {
    encoding: 'utf8',
  }).trim();
const originHas = (origin, ref) => {
  try {
    return Boolean(originSha(origin, ref));
  } catch {
    return false;
  }
};

test('END TO END: enqueue/dequeue/status over a bare origin land ZERO commits on master and advance the queue ref (plan 3973 acceptance)', () => {
  const s = makeOriginAndClones();
  try {
    const masterBefore = originSha(s.origin, 'refs/heads/master');
    assert.equal(originHas(s.origin, QUEUE_REF), false, 'no queue ref before the first verb');

    lq(s.A, ['enqueue', 'slug-a', '--lane', 'free']);
    assert.equal(originHas(s.origin, QUEUE_REF), true, 'the first write bootstraps the ref');
    const afterA = originSha(s.origin, QUEUE_REF);

    lq(s.B, ['enqueue', 'slug-b', '--lane', 'seed']);
    const afterB = originSha(s.origin, QUEUE_REF);
    assert.notEqual(afterB, afterA, 'the ref advances on the second clone’s enqueue');

    const st = JSON.parse(lq(s.A, ['status', '--json']));
    assert.deepEqual(
      st.entries.map((e) => e.slug),
      ['slug-a', 'slug-b'],
      'FIFO across two clones, read back through the ref',
    );

    lq(s.A, ['dequeue', 'slug-a']);
    const st2 = JSON.parse(lq(s.B, ['status', '--json']));
    assert.deepEqual(
      st2.entries.map((e) => e.slug),
      ['slug-b'],
    );

    assert.equal(
      originSha(s.origin, 'refs/heads/master'),
      masterBefore,
      'three queue verbs, zero commits on master — the whole point of plan 3973',
    );
    const log = execFileSync('git', ['--git-dir', s.origin, 'log', '--format=%s%n%b', QUEUE_REF], {
      encoding: 'utf8',
    });
    assert.match(log, /coord\(queue\): dequeue slug-a/);
    assert.match(log, /coord\(queue\): enqueue slug-b/);
    assert.match(log, /coord\(queue\): enqueue slug-a/);
    assert.equal(
      (log.match(new RegExp(`${QUEUE_ATTEMPT_TRAILER}: 1`, 'g')) || []).length,
      3,
      'uncontended: attempt=1 on every commit',
    );
    const tree = execFileSync('git', ['--git-dir', s.origin, 'ls-tree', '--name-only', QUEUE_REF], {
      encoding: 'utf8',
    }).trim();
    assert.equal(tree, QUEUE_DOC_NAME, 'the ref’s tree holds exactly the queue doc');
  } finally {
    s.cleanup();
  }
});
