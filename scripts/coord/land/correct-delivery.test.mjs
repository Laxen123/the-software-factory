// scripts/coord/land/correct-delivery.test.mjs — plan 8053 (name-pair of correct-delivery.mjs).
// Real git history (real `--no-ff` merges) and a real imported plans ref, so the merge checks, the
// land receipts, the store history a park is restored from, the one publication and its receipt
// are the ones production reads. The land container is bound by importing done-worktree.mjs, so
// the proof is the project's own `correctionProof`.
import { scrubGitRepoSelectors } from '../child-env.mjs';
scrubGitRepoSelectors();
import '../../done-worktree.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { trackedMkdtempSync } from '../../test-helpers/tracked-tmpdir.mjs';
import { importPlanStore, readPlanSnapshot, planStoreWrite } from '../plan-store-ref.mjs';
import { parseCorrectDeliveryArgs, runCorrectDelivery } from './correct-delivery.mjs';
import {
  parseUndeliveredParkLine,
  promoteWaitingBlocked,
  undeliveredParkLine,
} from './close-out.mjs';
import { gitRepoIsolatedEnv } from '../child-env.mjs';
import { readDeliveryCorrection, readDeliveryFact } from '../blocked-by-lib.mjs';

const temp = trackedMkdtempSync();
const P = 'docs/superpowers/plans';
const NOW = () => new Date('2026-12-15T12:00:00Z');
const RED = '> 🟥 **SEED-WRITE: YES** — fixture save.';
const GREEN = '> 🟩 **SEED-WRITE: NO** — fixture.';
const COST = '> 💰 **Cost forecast:** $0 — fixture.';

const archived = ({ merge, fact = 'not-delivered', banner = RED, fm = '', batch = null }) =>
  `---\nsummary: 'fixture'\nmergedSha: "${merge}"\n` +
  `archiveNote: "archived 2026-12-14 (session 1), merged \`${merge}\`.${batch ? ` — batch ${batch} (2 members).` : ''}"\n` +
  `${fm}${fact ? `delivery: ${fact}\n` : ''}---\n\n${banner}\n\n${COST}\n\n` +
  `**Status:** ✅ COMPLETED — archived 2026-12-14 (done-worktree).\n`;
const waiting = ({ blocked, stage = 'specced', fm = '', cost = COST }) =>
  `---\nsummary: 'waiter'\nstage: ${stage}\n${fm}---\n\n${GREEN}\n\n${cost}\n\n` +
  `**Status:** waiting\n\n**Blocked-by:** ${blocked}\n`;

// A repository with origin, a coord config and a helper to land a `--no-ff` merge on master.
function repo() {
  const root = temp(join(tmpdir(), 'correct-delivery-'));
  const dir = join(root, 'main');
  const origin = join(root, 'origin.git');
  const call = (...args) =>
    execFileSync('git', args, { encoding: 'utf8', env: { ...process.env, HUSKY: '0' } });
  call('init', '--bare', '-q', origin);
  call('init', '-q', '-b', 'master', dir);
  const g = (...args) => call('-C', dir, ...args).trim();
  g('config', 'user.name', 'Fixture');
  g('config', 'user.email', 'fixture@example.invalid');
  g('config', 'commit.gpgsign', 'false');
  g('config', 'core.autocrlf', 'false');
  const put = (p, text) => {
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    writeFileSync(join(dir, p), text);
  };
  put(
    'coord.config.json',
    JSON.stringify({ handoffDir: 'docs/handoff', planStore: { plansRoot: P } }),
  );
  put('docs/handoff/board.md', '# Board\n');
  put('README.md', 'base\n');
  g('add', '.');
  g('commit', '-qm', 'base');
  g('remote', 'add', 'origin', origin);
  let n = 0;
  // commits: [{ subject, files }] on a branch, merged --no-ff; returns the merge sha.
  const land = (commits) => {
    const branch = `worktree-${++n}`;
    g('checkout', '-qb', branch);
    for (const { subject, files } of commits) {
      for (const [p, text] of Object.entries(files)) put(p, text);
      g('add', '.');
      g('commit', '-qm', subject);
    }
    g('checkout', '-q', 'master');
    g('merge', '--no-ff', '-q', branch, '-m', `Merge ${branch}`);
    return g('rev-parse', 'HEAD');
  };
  const commit = (subject, files) => {
    for (const [p, text] of Object.entries(files)) put(p, text);
    g('add', '.');
    g('commit', '-qm', subject);
    return g('rev-parse', 'HEAD');
  };
  // Write the plan files, push master and import the store; then record land receipts.
  const activate = (plans, receipts = []) => {
    for (const [p, text] of Object.entries(plans)) put(`${P}/${p}`, text);
    g('add', '.');
    g('commit', '-qm', 'plans');
    g('push', '-q', '-u', 'origin', 'master');
    importPlanStore(dir, { ready: true, codeLandSha: g('rev-parse', 'HEAD') });
    for (const [slug, mergeSha] of receipts)
      write({ key: `land:${slug}:${mergeSha}`, value: { slug, mergeSha } });
  };
  const write = (receipt, mutate = () => ({})) =>
    planStoreWrite(dir, { tool: 'fixture', message: 'fixture', refresh: false, receipt, mutate });
  const tip = () => g('ls-remote', 'origin', 'refs/heads/coord/plans').split(/\s/)[0];
  const commits = () => Number(g('rev-list', '--count', tip()));
  return {
    dir,
    g,
    put,
    land,
    commit,
    activate,
    write,
    tip,
    commits,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

const quiet = () => {
  const lines = [];
  return { write: (s) => lines.push(s), text: () => lines.join('') };
};
const correct = (r, argv, extra = {}) => {
  const out = quiet();
  const code = runCorrectDelivery(r.dir, argv, {
    write: out.write,
    now: NOW,
    session: 'test-session',
    executedPlanIds: new Map(),
    publish: (dir, opts) => planStoreWrite(dir, { ...opts, refresh: false }),
    ...extra,
  });
  return { code, out: out.text() };
};
const REPORT = 'output/reports/101-target.md';
const NOT_NEEDED = 'Seed save of plan 101: not needed, 0 changed\n';

// The routing world: 101 is the wrongly stamped archive; dependents in both waiting lanes.
function routingWorld() {
  const r = repo();
  const m101 = r.land([
    { subject: 'code', files: { 'scripts/tool.mjs': 'x\n', [REPORT]: `# 101\n\n${NOT_NEEDED}` } },
  ]);
  const m102 = r.land([{ subject: 'code', files: { 'scripts/other.mjs': 'y\n' } }]);
  const parkFor = (named) =>
    undeliveredParkLine({ named, archivedId: '101', date: '2026-12-14', mergeSha: m101 });
  r.activate(
    {
      'archive/101-Pipe-target.md': archived({ merge: m101 }),
      'archive/102-Pipe-other.md': archived({ merge: m102 }),
      'archive/103-Pipe-folded.md': `---\nfoldedInto: 101\n---\n\n${GREEN}\n\n**Status:** 🗄️ FOLDED into plan 101 on 2026-12-01.\n`,
      'in-progress/150-Pipe-open.md': `---\nstage: specced\n---\n\n${GREEN}\n\n${COST}\n`,
      'waiting-blocked/201-Pipe-reviewed.md': waiting({ blocked: 'plan 101' }),
      'waiting-blocked/202-Pipe-stub.md': waiting({ blocked: 'plan 101', stage: 'stub' }),
      'waiting-blocked/203-Pipe-still.md': waiting({ blocked: 'plans 101 and 150' }),
      'waiting-blocked/204-Pipe-parked.md': waiting({ blocked: 'plans 101 and 103' }),
      'waiting-blocked/206-Pipe-mixed.md': waiting({ blocked: 'plans 101 and 102' }),
      'waiting-blocked/207-Pipe-tampered.md': waiting({ blocked: 'plan 101' }),
      'waiting-operator/205-Pipe-manual.md': waiting({
        blocked: '[axis: hold] the operator holds this until plan 101 is checked by hand',
        fm: 'unblock: decision\n',
      }),
      'waiting-blocked/208-Pipe-fold.md': waiting({ blocked: 'plan 103' }),
      'waiting-operator/211-Pipe-nohistory.md': waiting({
        blocked: parkFor(['101']).replace('**Blocked-by:** ', ''),
        fm: 'unblock: decision\n',
      }),
      'waiting-blocked/209-Pipe-nobanner.md': waiting({ blocked: 'plan 101', cost: '' }),
      'waiting-blocked/210-Pipe-unrelated.md': waiting({ blocked: 'plan 102' }),
    },
    [
      ['101-Pipe-target', m101],
      ['102-Pipe-other', m102],
    ],
  );
  // Park 204, 206 and 207 the way the land parks them (one store write each, so the history
  // holds their waiting-blocked/ version), then hand-edit 207's park line afterwards.
  const park = (base, named) =>
    r.write(undefined, (reader) => {
      const from = `${P}/waiting-blocked/${base}`;
      const text = reader.read(from);
      const parked = text
        .replace(/^\*\*Blocked-by:\*\*.*$/m, parkFor(named))
        .replace('---\nsummary', '---\nunblock: decision\nsummary');
      return { [from]: null, [`${P}/waiting-operator/${base}`]: parked };
    });
  park('204-Pipe-parked.md', ['101']);
  park('206-Pipe-mixed.md', ['101', '102']);
  park('207-Pipe-tampered.md', ['101']);
  r.write(undefined, (reader) => {
    const p = `${P}/waiting-operator/207-Pipe-tampered.md`;
    return { [p]: reader.read(p).replace('2026-12-14 (`', '2026-12-13 (`') };
  });
  return { r, m101, m102 };
}

const laneOf = (r, id) => readPlanSnapshot(r.dir).readPlan(id)?.statusFolder;

test('plan 8053: the park line generator and its parser agree, and the parser takes nothing else', () => {
  const line = undeliveredParkLine({
    named: ['7468', '7470'],
    archivedId: '7480',
    date: '2026-12-14',
    mergeSha: 'a'.repeat(40),
  });
  assert.deepEqual(parseUndeliveredParkLine(line), {
    named: ['7468', '7470'],
    archivedId: '7480',
    event: 'landed',
    date: '2026-12-14',
    mergeSha: 'a'.repeat(40),
  });
  assert.equal(parseUndeliveredParkLine(`${line} — and the operator says wait`), null);
  assert.equal(parseUndeliveredParkLine(line.replace('[axis: hold] ', '')), null);
  assert.equal(parseUndeliveredParkLine('**Blocked-by:** plan 7468'), null);
  assert.equal(
    parseUndeliveredParkLine(
      undeliveredParkLine({ named: ['1'], archivedId: '7480', date: 'x', mergeSha: 'z' }),
    ),
    null,
  );
});

test('plan 8053: the mode refuses to mix with any land argument and needs an id and a report', () => {
  assert.deepEqual(parseCorrectDeliveryArgs(['--correct-delivery', '7468', '--report', 'r.md']), {
    id: '7468',
    report: 'r.md',
    preview: false,
    session: null,
  });
  for (const argv of [
    ['--correct-delivery', '7468', '--report', 'r.md', 'some-slug'],
    ['--correct-delivery', '7468', '--report', 'r.md', '--wait'],
    ['--correct-delivery', '7468', '--report', 'r.md', '--finish-close-out'],
    ['--correct-delivery', '7468', '--report', 'r.md', '--dry-run'],
    ['--correct-delivery', '7468'],
    ['--correct-delivery', 'x', '--report', 'r.md'],
    ['--correct-delivery', '7468', '--correct-delivery', '7469', '--report', 'r.md'],
  ])
    assert.throws(() => parseCorrectDeliveryArgs(argv), /done-worktree:/, argv.join(' '));
});

test('plan 8053: preview changes nothing; the correction publishes once, routes only released dependents, and a repeat publishes nothing', () => {
  const { r, m101 } = routingWorld();
  try {
    const argv = ['--correct-delivery', '101', '--report', REPORT];
    const before = r.tip();
    const preview = correct(r, [...argv, '--preview']);
    assert.equal(preview.code, 0, preview.out);
    assert.match(preview.out, /PREVIEW/);
    assert.match(preview.out, /would write docs\/superpowers\/plans\/ready\/201-Pipe-reviewed\.md/);
    assert.equal(r.tip(), before, 'preview publishes nothing');

    const count = r.commits();
    const run = correct(r, argv);
    assert.equal(run.code, 0, run.out);
    assert.equal(r.commits(), count + 1, 'one publication');
    const snap = readPlanSnapshot(r.dir);
    const target = snap.readPlan('101').text;
    assert.equal(readDeliveryFact(target), 'delivered');
    assert.match(target, /^seedZeroSaveReport: output\/reports\/101-target\.md$/m);
    assert.deepEqual(readDeliveryCorrection(target), {
      from: 'not-delivered',
      on: '2026-12-15',
      session: 'test-session',
      merge: m101,
      proof: 'report',
      source: m101,
      report: REPORT,
    });
    assert.deepEqual(snap.manifest.receipts['delivery-correction:101'], {
      mergeSha: m101,
      report: REPORT,
      proof: 'report',
      source: m101,
    });
    // waiting-blocked/: reviewed → ready, stub → pending-approval, an open prerequisite stays,
    // a separate gate parks for the operator, a folded blocker resolves through its fold.
    assert.equal(laneOf(r, '201'), 'ready');
    assert.match(snap.readPlan('201').text, /unblocked-by: 101 @/);
    assert.equal(laneOf(r, '202'), 'pending-approval');
    assert.match(snap.readPlan('202').text, /delivery corrected/);
    assert.equal(laneOf(r, '203'), 'waiting-blocked');
    assert.equal(laneOf(r, '209'), 'waiting-operator');
    assert.match(snap.readPlan('209').text, /^unblock: /m);
    assert.equal(laneOf(r, '208'), 'ready');
    assert.equal(laneOf(r, '210'), 'waiting-blocked', 'unrelated dependent untouched');
    // waiting-operator/: the exact system park is restored from history and released; a manual
    // hold, a mixed park and an edited park stay, each with its reason in the report.
    assert.equal(laneOf(r, '204'), 'ready', run.out);
    assert.doesNotMatch(snap.readPlan('204').text, /^unblock:/m);
    assert.equal(laneOf(r, '205'), 'waiting-operator');
    assert.equal(laneOf(r, '206'), 'waiting-operator');
    assert.equal(laneOf(r, '207'), 'waiting-operator');
    assert.match(run.out, /left 205-Pipe-manual\.md .* manual hold/);
    assert.match(run.out, /left 206-Pipe-mixed\.md .* mixed: blocker 102/);
    assert.match(run.out, /left 207-Pipe-tampered\.md .* edited after the park/);
    assert.equal(laneOf(r, '211'), 'waiting-operator');
    assert.match(run.out, /left 211-Pipe-nohistory\.md .* no waiting-blocked\/ version precedes/);
    assert.match(run.out, /published and verified/);

    const tip = r.tip();
    const again = correct(r, argv);
    assert.equal(again.code, 0, again.out);
    assert.match(again.out, /already corrected/);
    assert.equal(r.tip(), tip, 'no second publication');
    const other = correct(r, ['--correct-delivery', '101', '--report', 'output/reports/x.md']);
    assert.equal(other.code, 1);
    assert.equal(r.tip(), tip);
  } finally {
    r.cleanup();
  }
});

test('plan 8053: a publish that fails leaves the store untouched; a concurrent edit is judged afresh', () => {
  const { r } = routingWorld();
  try {
    const argv = ['--correct-delivery', '101', '--report', REPORT];
    const before = r.tip();
    const failed = correct(r, argv, {
      publish: (dir, opts) =>
        planStoreWrite(dir, {
          ...opts,
          refresh: false,
          mutate: (reader) => {
            opts.mutate(reader);
            throw new Error('injected publish failure');
          },
        }),
    });
    assert.equal(failed.code, 1);
    assert.match(failed.out, /injected publish failure/);
    assert.equal(r.tip(), before, 'nothing published');
    assert.equal(readDeliveryFact(readPlanSnapshot(r.dir).readPlan('101').text), 'not-delivered');

    // A sibling archives 150 (delivered) after the first read: the attempt that publishes must
    // see it, so 203 (waiting on 101 and 150) is released in the same correction.
    let raced = false;
    const run = correct(r, argv, {
      publish: (dir, opts) => {
        if (!raced) {
          raced = true;
          r.write(undefined, (reader) => ({
            [`${P}/in-progress/150-Pipe-open.md`]: null,
            [`${P}/archive/150-Pipe-open.md`]: archived({
              merge: 'f'.repeat(40),
              fact: 'delivered',
              banner: GREEN,
            }),
          }));
        }
        return planStoreWrite(dir, { ...opts, refresh: false });
      },
    });
    assert.equal(run.code, 0, run.out);
    assert.equal(laneOf(r, '203'), 'ready');
  } finally {
    r.cleanup();
  }
});

test('plan 8053: every unproven or ineligible correction is refused and leaves the store untouched', () => {
  const r = repo();
  try {
    const rep = (id) => `output/reports/${id}.md`;
    const line = (id) => `Seed save of plan ${id}: ran, 0 changed\n`;
    const good = (id) =>
      r.land([{ subject: 'code', files: { [`scripts/${id}.mjs`]: 'x\n', [rep(id)]: line(id) } }]);
    const m = {};
    for (const id of ['110', '111', '113', '114', '115', '116', '117', '125']) m[id] = good(id);
    m['112'] = r.commit('a plain commit', { [rep('112')]: line('112') });
    m['118'] = r.land([{ subject: 'code', files: { 'data/shard/r-1.json': '{}\n' } }]);
    m['119'] = r.land([{ subject: 'code', files: { [rep('119')]: '# no result yet\n' } }]);
    r.commit('a later line', { [rep('119')]: `# no result yet\n${line('119')}` });
    m['120'] = r.land([{ subject: 'code', files: { [rep('120')]: line('999') } }]);
    m['121'] = r.land([
      { subject: '121: code', files: { 'scripts/121.mjs': 'x\n' } },
      { subject: '122: report', files: { [rep('121')]: line('121') } },
    ]);
    m['126'] = good('126');
    r.g('reset', '-q', '--hard', 'HEAD^1'); // the merge exists but master no longer holds it
    m['123'] = good('123');
    r.g('rm', '-q', rep('123'));
    r.g('commit', '-qm', 'delete the report');
    const plans = {
      'archive/110-Pipe-a.md': archived({ merge: m['110'], fact: 'delivered' }),
      'archive/111-Pipe-a.md': archived({ merge: m['111'], fact: null }),
      'archive/112-Pipe-a.md': archived({ merge: m['112'] }),
      'archive/113-Pipe-a.md': archived({ merge: m['113'] }),
      'archive/114-Pipe-a.md': archived({ merge: m['114'] }),
      'archive/115-Pipe-a.md': archived({
        merge: m['115'],
        fm: `deliveryCorrected: "{\\"from\\":\\"unverified\\"}"\n`,
      }),
      'archive/116-Pipe-a.md': archived({ merge: m['116'], fm: 'foldedInto: 110\n' }),
      'archive/117-Pipe-a.md': archived({ merge: m['117'], banner: GREEN }),
      'archive/118-Pipe-a.md': archived({ merge: m['118'] }),
      'archive/119-Pipe-a.md': archived({ merge: m['119'] }),
      'archive/120-Pipe-a.md': archived({ merge: m['120'] }),
      'archive/121-Pipe-a.md': archived({ merge: m['121'], batch: 'batch-x' }),
      'archive/123-Pipe-a.md': archived({ merge: m['123'] }),
      'ready/124-Pipe-a.md': waiting({ blocked: 'none' }),
      'archive/125-Pipe-a.md': archived({ merge: m['125'] }),
      'archive/126-Pipe-a.md': archived({ merge: m['126'] }),
    };
    const receipts = Object.entries(m)
      .filter(([id]) => id !== '113')
      .map(([id, sha]) =>
        id === '121'
          ? ['batch-x', sha]
          : // a branch-derived slug may lowercase the category (plan 811's shape)
            [id === '114' ? '999-Other' : id === '125' ? '125-pipe-a' : `${id}-Pipe-a`, sha],
      );
    r.activate(plans, receipts);
    const tip = r.tip();
    for (const [id, why] of [
      ['110', /records delivery delivered; nothing to correct/],
      ['111', /\(none, legacy\)/],
      ['112', /not a two-parent merge/],
      ['113', /no single land receipt/],
      ['114', /names 999-Other, not plan 114/],
      ['115', /already records a delivery correction/],
      ['116', /folded into another plan/],
      ['117', /does not promise a save/],
      ['118', /is not in the land/],
      ['119', /does not state/],
      ['120', /does not state/],
      ['121', /no `121: ` commit of batch member 121 touched/],
      ['124', /is not archived/],
      ['126', /is not on master/],
    ]) {
      for (const extra of [[], ['--preview']]) {
        const res = correct(r, ['--correct-delivery', id, '--report', rep(id), ...extra]);
        assert.equal(res.code, 1, `${id}: ${res.out}`);
        assert.match(res.out, why, `${id}: ${res.out}`);
      }
    }
    for (const bad of ['docs/x.md', 'output/reports/../x.md', 'output/reports/x.html']) {
      const res = correct(r, ['--correct-delivery', '113', '--report', bad]);
      assert.equal(res.code, 1, bad);
    }
    assert.equal(r.tip(), tip, 'no refusal or preview published anything');
    const lowered = correct(r, ['--correct-delivery', '125', '--report', rep('125'), '--preview']);
    assert.equal(
      lowered.code,
      0,
      `a receipt slug differing only in case is this plan's: ${lowered.out}`,
    );
    const deleted = correct(r, ['--correct-delivery', '123', '--report', rep('123')]);
    assert.equal(
      deleted.code,
      0,
      `the report was deleted on master later; the land proves it: ${deleted.out}`,
    );
    assert.equal(r.commits() >= 1, true);
    assert.notEqual(r.tip(), tip);
  } finally {
    r.cleanup();
  }
});

// plan 8072: a proven system park whose original wait also named a heartbeat gets its wait date
// back with its Blocked-by line, so the heartbeat's tick after that date counts; a manual hold
// naming the same plans stays where it is.
function heartbeatParkWorld() {
  const r = repo();
  const m101 = r.land([
    { subject: 'code', files: { 'scripts/tool.mjs': 'x\n', [REPORT]: `# 101\n\n${NOT_NEEDED}` } },
  ]);
  const line = undeliveredParkLine({
    named: ['101'],
    archivedId: '101',
    date: '2026-12-14',
    mergeSha: m101,
  });
  r.activate(
    {
      'archive/101-Pipe-target.md': archived({ merge: m101 }),
      'waiting-date/5910-Pipe-weekly.md': `---\nheartbeat: 7\n---\n\n${GREEN}\n\n${COST}\n`,
      'waiting-blocked/220-Pipe-heartbeat.md': waiting({
        blocked: 'plans 101 and 5910',
        fm: 'blockedSince: 2026-12-11\n',
      }),
      'waiting-operator/221-Pipe-manual.md': waiting({
        blocked: '[axis: hold] hold until plans 101 and 5910 are read by hand',
        fm: 'unblock: decision\nblockedSince: 2026-12-11\n',
      }),
    },
    [['101-Pipe-target', m101]],
  );
  // The land's park: the line replaced, `unblock: decision` added and the mirror (with its
  // wait date) stripped, in one store write so the history keeps the waiting-blocked/ version.
  r.write(undefined, (reader) => {
    const from = `${P}/waiting-blocked/220-Pipe-heartbeat.md`;
    const parked = reader
      .read(from)
      .replace(/^\*\*Blocked-by:\*\*.*$/m, line)
      .replace('blockedSince: 2026-12-11\n', '')
      .replace('---\nsummary', '---\nunblock: decision\nsummary');
    return { [from]: null, [`${P}/waiting-operator/220-Pipe-heartbeat.md`]: parked };
  });
  return r;
}

for (const { label, tick, lane } of [
  { label: 'a tick after the original wait releases it', tick: '2026-12-13', lane: 'ready' },
  {
    label: 'a tick before the original wait leaves it',
    tick: '2026-12-10',
    lane: 'waiting-operator',
  },
]) {
  test(`plan 8072: correction restores the wait date of a proven system park — ${label}`, () => {
    const r = heartbeatParkWorld();
    try {
      const run = correct(r, ['--correct-delivery', '101', '--report', REPORT], {
        landedTick: (id) => (id === '5910' ? tick : null),
      });
      assert.equal(run.code, 0, run.out);
      assert.equal(laneOf(r, '220'), lane, run.out);
      if (lane === 'ready')
        assert.doesNotMatch(readPlanSnapshot(r.dir).readPlan('220').text, /^blockedSince:/m);
      else assert.match(run.out, /left 220-Pipe-heartbeat\.md .* still blocked: plan 5910/);
      assert.equal(laneOf(r, '221'), 'waiting-operator', 'a manual hold is never restored');
      assert.match(run.out, /left 221-Pipe-manual\.md .* manual hold/);
    } finally {
      r.cleanup();
    }
  });
}

// plan 8627: the land leaves the waiter of an unproven blocker where it is, unchanged, and names
// the command. The routing test above shows the correction releasing it from waiting-blocked/.
test('8627: the land leaves a waiter of an unproven blocker in waiting-blocked/ and names the command', () => {
  const root = temp(join(tmpdir(), 'land-unproven-'));
  const git = (...args) =>
    execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', env: gitRepoIsolatedEnv() });
  const rel = `${P}/waiting-blocked/201-Pipe-reviewed.md`;
  const body = waiting({ blocked: 'plan 101' });
  const printed = [];
  const stderr = process.stderr.write;
  try {
    git('init', '-q');
    for (const [path, text] of [
      [rel, body],
      [
        `${P}/archive/101-Pipe-target.md`,
        '---\ndelivery: not-delivered\n---\n\n**Status:** ✅ COMPLETED — archived 2026-12-14 (done-worktree).\n',
      ],
    ]) {
      mkdirSync(join(root, path, '..'), { recursive: true });
      writeFileSync(join(root, path), text);
    }
    git('add', '.');
    const state = { date: '2026-12-15', mergeSha: 'abc1234', promoted: [] };
    process.stderr.write = (line) => (printed.push(String(line)), true);
    let moved;
    try {
      moved = promoteWaitingBlocked(root, '101-Pipe-target.md', state, {
        executedPlanIds: new Set(),
      });
    } finally {
      process.stderr.write = stderr;
    }
    assert.deepEqual(moved, []);
    assert.equal(readFileSync(join(root, rel), 'utf8'), body, 'unchanged');
    assert.match(
      printed.join(''),
      /left 201-Pipe-reviewed\.md in waiting-blocked\/: blocker 101 .*--correct-delivery 101 --report/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
