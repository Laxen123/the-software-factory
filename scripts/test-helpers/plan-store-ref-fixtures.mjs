// scripts/test-helpers/plan-store-ref-fixtures.mjs — the real-Git plan-store fixture and plan 6315
// record helpers shared by scripts/coord/plan-store-ref*.test.mjs. Moved verbatim out of
// plan-store-ref.test.mjs when it was split under the 160 s per-file budget (plan 8063).
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { trackedMkdtempSync } from './tracked-tmpdir.mjs';
import { git } from '../coord/coord-git.mjs';
// front-door-ok: these are the public cutover/control-plane APIs used by the CLI and documented migration tail.
import {
  importPlanStore,
  planStoreWrite,
  PLANS_REF,
  RECORD_INDEX,
} from '../coord/plan-store-ref.mjs';

export const temp = trackedMkdtempSync();
export const PLAN = 'docs/superpowers/plans/ready/001-One.md';
export const BOARD = 'docs/handoff/board.md';
export const TEXT =
  '---\nstage: specced\narchiveNote: historical evidence\n---\n# One\n\nAn  intentionally   spaced line.\n';
export function fixture(extra = {}) {
  const root = temp(join(tmpdir(), 'plan-store-'));
  const dir = join(root, 'main');
  const origin = join(root, 'origin.git');
  const call = (...args) =>
    execFileSync('git', args, {
      encoding: 'utf8',
      env: { ...process.env, HUSKY: '0' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  call('init', '--bare', '-q', origin);
  call('init', '-q', '-b', 'master', dir);
  const g = (...args) => call('-C', dir, ...args);
  g('config', 'user.name', 'Fixture');
  g('config', 'user.email', 'fixture@example.invalid');
  g('config', 'core.autocrlf', 'false');
  const put = (p, text) => {
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    writeFileSync(join(dir, p), text);
  };
  for (const [p, text] of Object.entries({
    'coord.config.json': JSON.stringify({
      handoffDir: 'docs/handoff',
      planStore: { plansRoot: 'docs/superpowers/plans' },
    }),
    [PLAN]: TEXT,
    [BOARD]: '# Full board\n\n| Entire | retained |\n',
    'docs/superpowers/plans/batches/support.md': '# Support stays master\n',
    ...extra,
  }))
    put(p, text);
  g('add', '.');
  g('commit', '-qm', 'source');
  g('remote', 'add', 'origin', origin);
  g('push', '-q', '-u', 'origin', 'master');
  return {
    root,
    dir,
    origin,
    g,
    put,
    source: g('rev-parse', 'HEAD').trim(),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}
export const imported = (f, opts = {}) =>
  importPlanStore(f.dir, { ready: true, codeLandSha: f.source, ...opts });

export function retire(f, paths = [PLAN, BOARD]) {
  f.put('.gitignore', '/docs/superpowers/plans/**\n/docs/handoff/board.md\n');
  f.g('rm', '--cached', '--', ...paths);
  f.g('add', '.gitignore');
  f.g('commit', '-qm', 'retire projections');
  f.g('push', '-q', 'origin', 'master');
}

// Plan 6315 helpers: archived records written straight onto the plans ref, a blob-counting _git,
// a one-line store edit and the record index of origin's plans ref.
export const ARCHIVE = 'docs/superpowers/plans/archive';
export const PLANS_BRANCH = PLANS_REF.replace(/^refs\/heads\//, '');
export const recordJson = (rec) => `${JSON.stringify(rec, null, 2)}\n`;
export const archivedRecord = (n) => {
  const id = String(9000 + n);
  const path = `${ARCHIVE}/${id}-Old-${n}.md`;
  return {
    key: id,
    id,
    originalPath: path,
    path,
    basename: path.split('/').pop(),
    statusFolder: 'archive',
    text: `# Old ${n}\n\nShipped long ago.\n`,
    metadata: { frontmatterText: null },
  };
};
// Commit straight onto origin's plans ref with git fast-import (one process for thousands of
// records), the way an older writer or a hand repair would: only what `files` names changes.
// `files` maps a path to its new text, or null to delete it; `manifest(m)` edits the manifest.
export function rawPlansCommit(f, files, manifest = (m) => m) {
  f.g('fetch', '-q', 'origin', `+refs/heads/${PLANS_BRANCH}:refs/remotes/origin/${PLANS_BRANCH}`);
  const tip = f.g('rev-parse', `refs/remotes/origin/${PLANS_BRANCH}`).trim();
  const m = manifest(JSON.parse(f.g('show', `${tip}:manifest.json`)));
  const all = { ...files, 'manifest.json': `${JSON.stringify(m, null, 2)}\n` };
  const chunks = [
    `commit refs/fixture/plans\ncommitter F <f@example.invalid> 0 +0000\ndata 3\nraw\nfrom ${tip}\n`,
  ];
  for (const [path, text] of Object.entries(all)) {
    if (text === null) chunks.push(`D ${path}\n`);
    else chunks.push(`M 100644 inline ${path}\ndata ${Buffer.byteLength(text)}\n${text}\n`);
  }
  execFileSync('git', ['-C', f.dir, 'fast-import', '--quiet', '--force'], {
    input: chunks.join(''),
    env: { ...process.env, HUSKY: '0' },
  });
  f.g('push', '-q', 'origin', `+refs/fixture/plans:refs/heads/${PLANS_BRANCH}`);
}
export function addArchived(f, count) {
  const recs = Array.from({ length: count }, (_, i) => archivedRecord(i));
  rawPlansCommit(
    f,
    Object.fromEntries(recs.map((r) => [`records/${r.key}.json`, recordJson(r)])),
    (m) => ({ ...m, recordKeys: [...m.recordKeys, ...recs.map((r) => r.key)].sort() }),
  );
}
// A _git that counts which record blobs a call reads, by object id or by tree path.
export function countingGit(f) {
  const tip = f.g('rev-parse', `refs/remotes/origin/${PLANS_BRANCH}`).trim();
  const oids = new Set(
    f
      .g('ls-tree', '-r', tip, 'records/')
      .split('\n')
      .filter(Boolean)
      .map((line) => line.split(/\s+/)[2]),
  );
  const read = [];
  const _git = (dir, args, opts) => {
    if (args.includes('cat-file')) {
      const wanted = args.includes('--batch')
        ? String(opts?.input ?? '').split('\n')
        : [args.at(-1)];
      for (const w of wanted) if (oids.has(w) || /:records\//.test(w)) read.push(w);
    }
    return git(dir, args, opts);
  };
  return { _git, read };
}
export const edit = (f, path, line, opts = {}) =>
  planStoreWrite(f.dir, {
    message: 'stamp',
    tool: 'fixture',
    refresh: false,
    ...opts,
    mutate: (reader) => ({ [path]: `${reader.read(path)}${line}\n` }),
  });
export const indexOf = (f) => {
  f.g('fetch', '-q', 'origin', `+refs/heads/${PLANS_BRANCH}:refs/remotes/origin/${PLANS_BRANCH}`);
  const tip = f.g('rev-parse', `refs/remotes/origin/${PLANS_BRANCH}`).trim();
  const listed = Object.fromEntries(
    f
      .g('ls-tree', '-r', tip, 'records/')
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const [meta, path] = line.split('\t');
        return [path.slice('records/'.length, -'.json'.length), meta.split(' ')[2]];
      }),
  );
  return { listed, index: JSON.parse(f.g('show', `${tip}:${RECORD_INDEX}`)).records };
};
