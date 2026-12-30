// Plan 9206. The WIP branch contains a chain of pairs, never a landing tip.
// Each pair = exact staged tree (parented on the real HEAD), then raw worktree
// tree (parented on that stage and, if present, the last remote copy).
// Sized on 2026-12-29 against the 60 newest landed branches: half carry over 6.4 MB
// of new files and 43 merge master, so committed work is judged as Git would send it.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  readFileSync,
  writeFileSync,
  lstatSync,
  realpathSync,
  mkdirSync,
  rmSync,
  chmodSync,
} from 'node:fs';
import { join, dirname } from 'node:path';
import { gitRepoIsolatedEnv } from './child-env.mjs';
import { coordinationSessionId } from './coord-session-id.mjs';
import { isCodexCloudSession } from './session-env.mjs';
import { claimRef } from './coord-refs.mjs';
import { commitAvailable } from './coord-git.mjs';
import { claimView, batchMembersFromClaims } from './ref-lease.mjs';
import { isBatchSlug } from './claim-plan-lib.mjs';
import { SLUG_CHARSET_RX } from './slug-charset.mjs';
import { readPlanSnapshot } from './plan-store-ref.mjs';
import { parseFilesThisPlanChanges } from './plan-file-list.mjs';
import { withPrivateIndex } from './private-index.mjs';

const PREFIX = 'refs/heads/wip/';
const MASTER = 'refs/heads/master';
const SHA = /^[a-f0-9]{40}$/;
const regular = /^100(644|755)$/;
const zero = '0'.repeat(40);
// 2026-12-29, git rev-list --objects over the 60 newest landed branches: the largest new file
// of a branch was 1.1 MB in the middle case and 9,824,309 bytes at most. This covers them all.
export const MAX_FILE = 10_000_000;
// GitHub refuses a larger file on any push:
// https://docs.github.com/en/repositories/working-with-files/managing-large-files/about-large-files-on-github
const MAX_COMMITTED = 100 * 1024 * 1024;
// 2026-12-28: git ls-files -v --stage -z -- plus 100 of the longest script paths measured 8,506 characters.
const INDEX_PATHS = 100;
// One read of file contents, so that a branch of 100 MB (the largest of the 60) is never in
// memory at once. A larger single file is read alone.
const READ_BYTES = 32 * 1024 * 1024;
// Ends a hung Git where no supervisor does (the cutter). 2026-12-29, the same 60 branches: the
// slowest whole check, several Git calls, took 15,861 ms. Seven times that is a hang.
const GIT_LIMIT_MS = 120_000;
const json = JSON.stringify;
const same = (a, b) => json(a) === json(b);
const digest = (v) => createHash('sha256').update(json(v)).digest('hex');
function check(ok, code = 'unverified') {
  if (!ok) throw new Error(code);
}
/** A fixed word this file chose, never a path, a value or Git's own text. */
export function reasonOf(error) {
  return /^[a-z-]{3,20}$/.test(error?.message ?? '') ? error.message : 'failed';
}
function oid(v) {
  check(SHA.test(v));
  return v;
}
function fields(raw) {
  return raw.split('\0').filter(Boolean);
}
function command(cwd, args, { input, env, raw = false, allowed = [0], lazy = false } = {}) {
  const result = spawnSync('git', args, {
    cwd,
    input,
    env: gitRepoIsolatedEnv({
      ...env,
      GIT_OPTIONAL_LOCKS: '0',
      GIT_TERMINAL_PROMPT: '0',
      GIT_NO_REPLACE_OBJECTS: '1',
      GIT_LITERAL_PATHSPECS: args[0] === 'check-ignore' ? '0' : '1',
      // A cloud box is a partial clone. Asking it about a commit it lacks downloads the
      // whole history (plan 8561), so only a restore may fetch, and only file contents.
      ...(lazy ? {} : { GIT_NO_LAZY_FETCH: '1' }),
    }),
    timeout: GIT_LIMIT_MS,
    maxBuffer: 2 * MAX_COMMITTED,
    windowsHide: true,
  });
  check(
    !result.error && allowed.includes(result.status),
    'git-' + args.find((a) => /^[a-z][a-z-]+$/.test(a)),
  );
  if (raw) return result.stdout;
  const text = result.stdout.toString('utf8');
  check(!text.includes('\uFFFD'), 'encoding');
  return text.replace(/\r?\n$/, '');
}
function gitAt(dir, env = process.env) {
  const g = (...args) => command(dir, args);
  g.dir = dir;
  g.secrets = secretsOf(env);
  return g;
}
function remote(g, ...refs) {
  const out = g('ls-remote', '--refs', 'origin', ...refs);
  return new Map(
    out
      ? out.split('\n').map((line) => {
          const [sha, ref] = line.split('\t');
          check(ref?.startsWith('refs/heads/'));
          return [ref, oid(sha)];
        })
      : [],
  );
}
function has(g, sha) {
  try {
    g('cat-file', '-e', oid(sha) + '^{commit}');
    return true;
  } catch {
    return false;
  }
}
// For a commit this box may lack. Git before 2.45 knows no GIT_NO_LAZY_FETCH, and the cloud box
// has 2.43, so a plain look would download the whole history: commitAvailable asks by id.
const fetched = new Set();
function available(g, sha) {
  if (fetched.has(oid(sha))) return true;
  if (!commitAvailable(g.dir, sha)) return false;
  fetched.add(sha);
  return true;
}
function fetchTip(g, sha) {
  if (available(g, sha)) return;
  // Only a full clone comes here: the helper never fetches there.
  g('fetch', '--quiet', '--no-tags', '--no-write-fetch-head', 'origin', sha);
  check(has(g, sha), 'fetch');
}
// File contents a partial clone left on GitHub, in one download. It is the request Git itself
// makes when it misses one (promisor-remote.c), so nothing about history is negotiated.
function bring(g, ids) {
  if (
    !ids.length ||
    command(g.dir, ['config', '--get', 'remote.origin.promisor'], { allowed: [0, 1] }) !== 'true'
  )
    return;
  command(
    g.dir,
    [
      '-c',
      'fetch.negotiationAlgorithm=noop',
      'fetch',
      '--quiet',
      '--no-tags',
      '--no-write-fetch-head',
      '--recurse-submodules=no',
      '--filter=blob:none',
      '--stdin',
      'origin',
    ],
    { input: [...new Set(ids)].map((sha) => oid(sha) + '\n').join('') },
  );
}
// The copy this worktree was restored from. Its own first copy names it as a parent.
const RESTORED = 'refs/worktree/restored-work';
function restoredFrom(g) {
  return command(g.dir, ['rev-parse', '--verify', '--quiet', RESTORED], { allowed: [0, 1] });
}
function ancestor(g, a, b) {
  return a === b || command(g.dir, ['merge-base', oid(a), oid(b)], { allowed: [0, 1] }) === a;
}
// The local copy of master is enough: an older one only means more is checked.
function trunk(g) {
  return oid(g('rev-parse', 'refs/remotes/origin/master'));
}
function lease(g, id, sha) {
  fetchTip(g, sha);
  const lease = claimView({ sha, body: g('show', '-s', '--format=%B', sha) });
  check(lease.holder?.planId === id, 'claim');
  return lease;
}
function branchOf(g) {
  const branch = g('symbolic-ref', '--short', 'HEAD');
  check(branch.startsWith('worktree-') && SLUG_CHARSET_RX.test(branch.slice(9)), 'branch');
  return branch;
}
function ownership(g, env) {
  const branch = branchOf(g),
    slug = branch.slice(9);
  const session = coordinationSessionId(env);
  check(
    session && lstatSync(join(g.dir, '.git')).isFile() && lstatSync(join(g.dir, '.owner')).isFile(),
    'owner',
  );
  const owner = JSON.parse(readFileSync(join(g.dir, '.owner'), 'utf8'));
  // Each claim names its session. The file's own sessionUuid may be the chat's, which differs
  // when COORD_SESSION_ID is set.
  check(owner.claims?.length, 'owner');
  const claims = owner.claims
    .map((c) => {
      check(c.sessionUuid === session && /^\d{3,}$/.test(c.planId), 'owner');
      return { id: String(c.planId), sha: oid(c.sha) };
    })
    .sort((a, b) => Number(a.id) - Number(b.id));
  const batch = isBatchSlug(slug);
  const ids = claims.map((c) => c.id);
  check(
    batch
      ? same(ids, batchMembersFromClaims(g.dir, slug))
      : ids.length === 1 && slug.startsWith(ids[0] + '-'),
    'members',
  );
  const tips = remote(g, ...ids.map(claimRef));
  for (const { id, sha } of claims) {
    const held = lease(g, id, tips.get(claimRef(id)));
    check(
      held.held &&
        held.sha === sha &&
        held.holder.sessionUuid === session &&
        (held.fields.batch ?? null) === (batch ? slug : null),
      'claim',
    );
  }
  return { branch, claims, head: oid(g('rev-parse', 'HEAD')) };
}
// Which unfinished files belong to the claimed plans: their listed files and folders.
// A plan without a usable list still gets its commits saved.
function scopeOf(g, owner, snapshot) {
  const store = snapshot(g.dir);
  const files = new Set(),
    folders = [];
  for (const { id } of owner.claims) {
    const plan = store.readPlan(id);
    check(plan?.statusFolder === 'in-progress', 'inactive');
    for (const path of parseFilesThisPlanChanges(plan.text).paths)
      if (path.endsWith('/')) folders.push(path);
      else files.add(path);
  }
  return (path) => files.has(path) || folders.some((folder) => path.startsWith(folder));
}
function refFor({ branch, claims }) {
  return PREFIX + branch.slice(9) + '/' + digest(claims);
}
const PRIVATE_NAME =
  /(^|\/)\.env(?!\.([^/]+\.)?example$)|(^|\/)(id_rsa|auth\.json$)|\.(pem|key|pfx|p12)$/i;
// Program text may be about logins and secrets. A script or a data file named so may hold them.
const TELLING_NAME = /credential|secret|passw|log-?in|sign[-_]?in/i;
const PROGRAM_TEXT = /\.(tsx?|jsx?|[cm]js|py|css|html|md)$/i;
// For unfinished files. Printable ASCII that Git's line output never quotes, and nothing hidden.
function safePath(p) {
  return (
    typeof p === 'string' &&
    p
      .split('/')
      .every((part) => /^(?![. ])[ !#-)+-9;=@-[\]-{}~]+$/.test(part) && !/[. ]$/.test(part)) &&
    !PRIVATE_NAME.test(p) &&
    (PROGRAM_TEXT.test(p) || !TELLING_NAME.test(p.split('/').at(-1)))
  );
}
// Lengths of real keys: the made-up ones in tests and probes are shorter.
const KEY_SHAPE =
  /-----BEGIN [A-Z ]*PRIVATE KEY-----|\bgithub_pat_\w{60,}|\bgh[pousr]_[A-Za-z0-9]{36}|\bsk-(?:ant|proj)-[\w-]{60,}|\bAKIA[A-Z0-9]{16}\b|\bxox[baprs]-[\w-]{20,}/;
// The surest test there is: the secret values this very box was given.
function secretsOf(env) {
  const found = new Set();
  for (const [name, value] of Object.entries(env)) {
    if (!value || name.startsWith('NEXT_PUBLIC_')) continue;
    const inUrl = /:\/\/[^/\s:@]*:([^/\s@]{8,})@/.exec(value)?.[1];
    if (inUrl) found.add(inUrl);
    // Sixteen characters keeps flags and ordinary words out; a leading slash is a file path.
    if (
      /KEY|TOKEN|SECRET|PASS|PAT$|AUTH(?!OR)|CREDENTIAL|COOKIE/i.test(name) &&
      /^[^\s/]\S{15,}$/.test(value)
    )
      found.add(value);
  }
  return [...found];
}
function sensitive(g, buf) {
  const text = buf.toString('latin1');
  return KEY_SHAPE.test(text) || g.secrets.some((value) => text.includes(value));
}
function fileAt(dir, path) {
  check(safePath(path), 'path');
  let file = dir;
  for (const part of path.split('/')) {
    file = join(file, part);
    const st = lstatSync(file, { throwIfNoEntry: false });
    if (!st) continue;
    check(
      !st.isSymbolicLink() &&
        (st.isDirectory() ? !existsSync(join(file, '.git')) : st.isFile() && st.nlink === 1),
      'link',
    );
  }
  return file;
}
function ignored(g, paths) {
  if (!paths.length) return new Set();
  return new Set(
    fields(
      command(g.dir, ['check-ignore', '--no-index', '-z', '--stdin'], {
        input: paths.join('\0') + '\0',
        allowed: [0, 1],
      }),
    ),
  );
}
// Read each object once. Sizes first, then the binary stream by length, never by line
// or NUL. Returns the ids that must not travel.
function refusedObjects(g, hashes, limit) {
  const ids = [...new Set(hashes)].map(oid);
  const refused = new Set();
  if (!ids.length) return refused;
  const sizes = command(g.dir, ['cat-file', '--batch-check'], {
    input: ids.join('\n') + '\n',
  }).split('\n');
  check(sizes.length === ids.length, 'objects');
  let batch = [],
    size = 0;
  function flush() {
    if (!batch.length) return;
    const data = command(g.dir, ['cat-file', '--batch'], {
      input: batch.map(({ sha }) => sha + '\n').join(''),
      raw: true,
    });
    let offset = 0;
    for (const { sha, header, length } of batch) {
      check(data.toString('ascii', offset, offset + header.length) === header, 'objects');
      offset += header.length;
      check(data[offset + length] === 10, 'objects');
      if (sensitive(g, data.subarray(offset, offset + length))) refused.add(sha);
      offset += length + 1;
    }
    check(offset === data.length, 'objects');
    batch = [];
    size = 0;
  }
  for (const [i, sha] of ids.entries()) {
    const [id, type, count] = sizes[i].split(' ');
    const length = Number(count);
    check(id === sha && Number.isSafeInteger(length), 'objects');
    if (type === 'tree') continue;
    if (length > limit) {
      refused.add(sha);
      continue;
    }
    if (size + length > READ_BYTES) flush();
    batch.push({ sha, length, header: sizes[i] + '\n' });
    size += length;
  }
  flush();
  return refused;
}
function blob(g, sha) {
  check(!refusedObjects(g, [sha], MAX_FILE).size, 'sensitive');
  return command(g.dir, ['cat-file', 'blob', sha], { raw: true });
}
function changes(g, from, to) {
  const entries = fields(
    g('diff-tree', '--no-renames', '--no-abbrev', '-r', '--raw', '-z', oid(from), oid(to)),
  );
  const found = new Map();
  for (let i = 0; i < entries.length; i += 2) {
    const [, mode, sha] = /^:\d+ (\d+) \w+ (\w+) [AMDT]$/.exec(entries[i]) ?? [];
    check(mode, 'mode');
    found.set(entries[i + 1], sha === zero ? null : { mode, sha: oid(sha) });
  }
  return found;
}
// Everything a push would send that GitHub does not hold yet: every commit, and every
// version of every file in them, including one that a later commit removed again.
function verifyHistory(g, head, known, master = known[0]) {
  const rows = g(
    'rev-list',
    '--objects',
    // Contents still on GitHub came from there. Never allow-promisor: it first walks every object
    // of the repository, over 100 seconds on the real one (cloud trial of 2026-12-29).
    '--missing=allow-any',
    oid(head),
    '--not',
    ...new Set(known.map(oid)),
  );
  const ids = [],
    paths = new Set();
  for (const row of rows ? rows.split('\n') : []) {
    ids.push(row.slice(0, 40));
    if (row.length > 41) paths.add(row.slice(41));
  }
  for (const path of paths) check(!PRIVATE_NAME.test(path), 'private-file');
  // Some files on master match an ignore rule. Only a new one was forced in.
  for (const path of ignored(g, [...paths])) check(entryAt(g, master, path), 'ignored-file');
  check(!refusedObjects(g, ids, MAX_COMMITTED).size, 'sensitive');
}

function collect(g, scope) {
  const names = new Set(
    fields(g('status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames')).map(
      (row) => row.slice(3),
    ),
  );
  const excluded = {},
    files = [];
  if (!names.size) return { files, excluded };
  const listed = scope();
  const exclude = (why) => {
    excluded[why] = (excluded[why] ?? 0) + 1;
  };
  const mine = [...names].filter((path) => listed(path) && safePath(path));
  const skip = ignored(g, mine);
  const paths = mine.filter((path) => !skip.has(path)).sort();
  if (paths.length < names.size) excluded.outOfScopeOrPrivate = names.size - paths.length;
  const index = new Map();
  for (let i = 0; i < paths.length; i += INDEX_PATHS) {
    for (const row of fields(
      g('ls-files', '-v', '--stage', '-z', '--', ...paths.slice(i, i + INDEX_PATHS)),
    )) {
      const [meta, path] = row.split('\t');
      const [tag, mode, sha, stage] = meta.split(' ');
      index.set(path, tag === 'H' && stage === '0' && regular.test(mode) ? { mode, sha } : false);
    }
  }
  const refused = refusedObjects(
    g,
    [...index.values()].filter(Boolean).map(({ sha }) => sha),
    MAX_FILE,
  );
  for (const path of paths) {
    try {
      const staged = index.get(path) ?? null;
      check(staged !== false, 'index');
      if (staged) check(!refused.has(staged.sha), 'sensitive');
      const file = fileAt(g.dir, path);
      const stat = lstatSync(file, { throwIfNoEntry: false });
      let work = null;
      if (stat) {
        check(stat.isFile() && stat.size <= MAX_FILE, 'file');
        const input = readFileSync(file);
        check(input.length <= MAX_FILE && !sensitive(g, input), 'sensitive');
        // Git's SHA-1 blob ID binds the batch write below to these checked bytes.
        const sha = createHash('sha1')
          .update('blob ' + input.length + '\0')
          .update(input)
          .digest('hex');
        work = { mode: stat.mode & 0o111 ? '100755' : '100644', sha };
      }
      files.push({ path, staged, work });
    } catch {
      exclude('unsafeOrUnreadable');
    }
  }
  const work = files.filter((file) => file.work);
  if (work.length) {
    // safePath excludes quoting, newlines and absolute paths. Disable all
    // filters. A racing edit invalidates the entire attempt before publication.
    const written = command(g.dir, ['hash-object', '-w', '--no-filters', '--stdin-paths'], {
      input: work.map(({ path }) => path + '\n').join(''),
    }).split('\n');
    check(
      same(
        written,
        work.map((file) => file.work.sha),
      ),
      'changed',
    );
  }
  return { files, excluded };
}
const indexInfo = (files, field) =>
  files
    .map(({ path, [field]: item }) => {
      return (item ? item.mode + ' ' + item.sha : '0 ' + zero) + '\t' + path + '\0';
    })
    .join('');
// The staged and the working tree, both built on the real commit in one private index.
function writeTrees(g, head, files) {
  if (!files.length) {
    const tree = oid(g('rev-parse', head + '^{tree}'));
    return { staged: tree, work: tree };
  }
  return withPrivateIndex(g.dir, command, head, ({ env }) => {
    const tree = (field) => {
      command(g.dir, ['update-index', '-z', '--index-info'], {
        input: indexInfo(files, field),
        env,
      });
      // Contents a sparse or partial checkout left out are on GitHub, not lost.
      return oid(command(g.dir, ['write-tree', '--missing-ok'], { env }));
    };
    return { staged: tree('staged'), work: tree('work') };
  });
}
function commit(g, tree, parents, message) {
  return oid(
    command(g.dir, ['commit-tree', tree, ...parents.flatMap((p) => ['-p', p]), '-F', '-'], {
      input: message,
    }),
  );
}
function readCopy(g, ref, tip) {
  fetchTip(g, tip);
  const [stage, previous, ...extra] = g('show', '-s', '--format=%P', tip).split(' ');
  check(!extra.length);
  const meta = JSON.parse(g('show', '-s', '--format=%B', tip));
  check(
    meta.version === 1 &&
      (!ref || refFor(meta) === ref) &&
      SLUG_CHARSET_RX.test(meta.branch.slice(9)) &&
      meta.branch.startsWith('worktree-'),
  );
  check(meta.claims.length && meta.claims.every((c) => /^\d{3,}$/.test(c.id) && SHA.test(c.sha)));
  check(g('show', '-s', '--format=%P', oid(stage)) === oid(meta.head));
  const paths = new Set();
  for (const file of meta.files) {
    check(safePath(file.path) && !paths.has(file.path));
    paths.add(file.path);
    for (const item of [file.staged, file.work])
      check(item === null || (regular.test(item.mode) && SHA.test(item.sha)));
  }
  // The two trees hold exactly the real commit plus the files the record lists.
  for (const [field, sha] of [
    ['staged', stage],
    ['work', tip],
  ]) {
    const found = changes(g, meta.head, sha);
    for (const file of meta.files) {
      if (found.has(file.path)) check(same(found.get(file.path), file[field]));
      else check(entryAt(g, meta.head, file.path) === entryOf(file.path, file[field]));
      found.delete(file.path);
    }
    check(!found.size);
  }
  return { ref: refFor(meta), meta, previous, tip };
}
const entryAt = (g, commit, path) => g('ls-tree', commit, '--', path);
const entryOf = (path, item) => (item ? item.mode + ' blob ' + item.sha + '\t' + path : '');
// The push hook asks this. A recovery copy never lands, so the landing guards do not
// apply to it. Only its content can prove that a push is one, never the branch name.
export function isRecoveryCopy(dir, ref, tip) {
  try {
    const g = gitAt(dir);
    check(ref.startsWith(PREFIX) && has(g, tip));
    readCopy(g, ref, tip);
    return true;
  } catch {
    return false;
  }
}
function publish(g, tip, ref, previous) {
  try {
    g(
      'push',
      '--quiet',
      '--no-follow-tags',
      '--force-with-lease=' + ref + ':' + (previous ?? ''),
      'origin',
      tip + ':' + ref,
    );
  } catch {
    /* The transport can fail after acceptance. Only read-back settles it. */
  }
  check(remote(g, ref).get(ref) === tip, 'unconfirmed');
}
export function saveCloudWork(
  dir,
  { env = process.env, snapshot = readPlanSnapshot, enabled = () => false } = {},
) {
  check(enabled() && env.CLAUDE_CODE_REMOTE === 'true' && !isCodexCloudSession(env), 'inactive');
  const g = gitAt(dir, env),
    owner = ownership(g, env);
  // A shallow boundary or replacement could conceal an unsafe ancestor.
  check(g('rev-parse', '--is-shallow-repository') === 'false', 'history');
  const ref = refFor(owner),
    previous = remote(g, ref).get(ref);
  const last = previous ? readCopy(g, ref, previous).meta : null;
  const master = trunk(g);
  // What the last copy or the ordinary push already sent needs no second look.
  const pushed = g('for-each-ref', '--format=%(objectname)', 'refs/remotes/origin/' + owner.branch);
  verifyHistory(g, owner.head, [master, ...(last ? [last.head] : []), ...(pushed ? [pushed] : [])]);
  let listed;
  const scope = () => (listed ??= scopeOf(g, owner, snapshot));
  const { files, excluded } = collect(g, scope);
  if (
    last
      ? last.head === owner.head && same(last.files, files)
      : !files.length && ancestor(g, owner.head, master)
  )
    return { status: 'unchanged', excluded };
  const meta = {
    version: 1,
    branch: owner.branch,
    base: oid(g('merge-base', master, owner.head)),
    head: owner.head,
    claims: owner.claims,
    files,
    excluded,
  };
  const trees = writeTrees(g, owner.head, files);
  const stage = commit(g, trees.staged, [owner.head], 'Recovery index');
  // An amended commit or a dropped draft stays reachable through the earlier copy.
  const before = previous ?? restoredFrom(g);
  const tip = commit(g, trees.work, [stage, ...(before ? [before] : [])], json(meta));
  check(enabled() && same(owner, ownership(g, env)), 'changed');
  check(same({ files, excluded }, collect(g, scope)), 'changed');
  publish(g, tip, ref, previous);
  return { status: 'saved', tip, ref, excluded };
}

// A claim ref is one chain: claim, release, next claim. An earlier owner's claim is
// therefore an ancestor of today's, however many owners came between.
function earlierGeneration(g, from, to) {
  return (
    same(
      from.map((c) => c.id),
      to.map((c) => c.id),
    ) &&
    from.every(
      (c, i) => available(g, c.sha) && available(g, to[i].sha) && ancestor(g, c.sha, to[i].sha),
    )
  );
}
// Every owner leaves its own copy. The one to restore holds what all the others hold: it started
// from them, or they have nothing it lacks. An owner whose restore failed may have saved work of
// its own, and then somebody has to look.
function newest(g, copies) {
  const last = copies.filter(
    (one) => !copies.some((other) => other !== one && ancestor(g, one.tip, other.tip)),
  );
  return last.find((copy) =>
    last.every(
      (other) =>
        other === copy ||
        (!other.meta.files.length && ancestor(g, other.meta.head, copy.meta.head)),
    ),
  );
}
// Where the branch must stand to hold the saved commits. A fresh cut starts at a newer
// master than the dead run did, and that start is already on GitHub, so the two are merged.
function placeFor(g, owner, saved) {
  if (ancestor(g, owner.head, saved)) return saved;
  check(ancestor(g, owner.head, trunk(g)), 'diverged');
  const tree = command(g.dir, ['merge-tree', '--write-tree', owner.head, saved], { lazy: true });
  return commit(g, oid(tree), [owner.head, saved], 'Merge recovered work into ' + owner.branch);
}
function materialize(g, owner, meta, next, confirm) {
  check(!g('status', '--porcelain=v1', '-z', '--untracked-files=all'), 'dirty');
  bring(
    g,
    meta.files.flatMap(({ staged, work }) => [staged, work].filter(Boolean).map(({ sha }) => sha)),
  );
  const prepared = meta.files.map(({ path, staged, work }) => {
    // The new master may have changed the same file. Then somebody has to look.
    check(entryAt(g, next, path) === entryAt(g, meta.head, path), 'collision');
    // An ignored file does not show in the status above.
    if (!entryAt(g, owner.head, path)) check(!existsSync(fileAt(g.dir, path)), 'collision');
    if (staged) blob(g, staged.sha);
    return { path, staged, work, bytes: work ? blob(g, work.sha) : null };
  });
  const ref = 'refs/heads/' + owner.branch;
  confirm();
  g('update-ref', ref, next, owner.head);
  try {
    // Runs no checkout hook. Git refuses the whole step if any file is in the way.
    command(g.dir, ['read-tree', '-m', '-u', owner.head, next], { lazy: true });
  } catch {
    g('update-ref', ref, owner.head, next);
    check(false, 'collision');
  }
  for (const { path, work, bytes } of prepared) {
    const file = fileAt(g.dir, path);
    if (!bytes) {
      rmSync(file, { force: true });
      continue;
    }
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, bytes);
    chmodSync(file, work.mode === '100755' ? 0o755 : 0o644);
    check(readFileSync(file).equals(bytes), 'verify');
  }
  if (prepared.length)
    command(g.dir, ['update-index', '-z', '--index-info'], {
      input: indexInfo(prepared, 'staged'),
    });
  check(g('rev-parse', 'HEAD') === next, 'verify');
  for (const { path, staged } of prepared)
    check(
      g('ls-files', '--stage', '--', path) ===
        (staged ? staged.mode + ' ' + staged.sha + ' 0\t' + path : ''),
      'verify',
    );
}
export function recoverCloudWork(
  dir,
  { env = process.env, snapshot = readPlanSnapshot, source } = {},
) {
  const result = { status: 'preserved' };
  try {
    const g = gitAt(dir, env),
      owner = ownership(g, env);
    result.local = owner.head;
    const slugs = new Set([owner.branch.slice(9)]);
    if (source && /^(worktree-|claude\/drain-)/.test(source)) {
      const slug = source.replace(/^(worktree-|claude\/drain-)/, '');
      if (SLUG_CHARSET_RX.test(slug)) slugs.add(slug);
    }
    const refs = remote(g, ...[...slugs].map((slug) => PREFIX + slug + '/*'));
    if (!refs.size) return { status: 'absent' };
    result.remote = [...refs.values()];
    check(g('rev-parse', '--is-shallow-repository') === 'false', 'history');
    const copies = [...refs]
      .map(([ref, tip]) => readCopy(g, ref, tip))
      .filter(({ meta }) => earlierGeneration(g, meta.claims, owner.claims));
    check(copies.length, 'generation');
    const copy = newest(g, copies);
    check(copy, 'multiple');
    const { ref, meta, tip } = copy;
    verifyHistory(g, meta.head, [trunk(g)]);
    if (!meta.files.length && ancestor(g, meta.head, owner.head)) {
      g('update-ref', RESTORED, tip);
      return { ...result, status: 'behind' };
    }
    if (meta.files.length) {
      const listed = scopeOf(g, owner, snapshot);
      for (const { path } of meta.files) check(listed(path), 'scope');
    }
    const next = placeFor(g, owner, meta.head);
    materialize(g, owner, meta, next, () => {
      check(same(owner, ownership(g, env)) && remote(g, ref).get(ref) === tip, 'changed');
    });
    g('update-ref', RESTORED, tip);
    return {
      ...result,
      status: 'restored',
      head: meta.head,
      now: next,
      unfinished: meta.files.length,
    };
  } catch (error) {
    return { ...result, reason: reasonOf(error) };
  }
}
// A copy may go once nobody owns the work and master holds it. A draft counts as held
// when a later copy or a later commit of the same run replaced that file. The last draft
// of a file must be on master byte for byte.
function redundant(g, ref, tip, master) {
  const first = readCopy(g, ref, tip);
  const later = new Set();
  let copy = first;
  // The chain may go on into an earlier owner's copy, which has its own branch and verdict.
  while (copy?.ref === ref) {
    const { meta, previous } = copy;
    check(ancestor(g, meta.head, master));
    const committed = changes(g, meta.head, first.meta.head);
    for (const { path, staged, work } of meta.files) {
      if (later.has(path) || committed.has(path)) continue;
      const entry = entryAt(g, master, path);
      const start = entryAt(g, meta.head, path);
      for (const state of [entryOf(path, staged), entryOf(path, work)])
        check(state === entry || state === start);
    }
    for (const { path } of meta.files) later.add(path);
    copy = previous ? readCopy(g, null, previous) : null;
  }
  const ids = first.meta.claims.map((c) => c.id);
  const refs = remote(g, MASTER, ref, ...ids.map(claimRef));
  check(refs.get(ref) === tip);
  for (const { id, sha } of first.meta.claims) {
    const current = lease(g, id, refs.get(claimRef(id)));
    // Released, by this owner or by a later one that carried the work on.
    check(!current.held && ancestor(g, sha, current.sha));
  }
}
export function retireCloudWork(dir, { dry = true, branch } = {}) {
  const g = gitAt(dir),
    result = { eligible: 0, deleted: 0, kept: 0, retry: [] };
  check(realpathSync(g('rev-parse', '--show-toplevel')) === realpathSync(dir), 'checkout');
  if (branch) check(branch.startsWith('worktree-') && SLUG_CHARSET_RX.test(branch.slice(9)));
  const refs = remote(g, MASTER, PREFIX + (branch ? branch.slice(9) + '/' : '') + '*');
  const master = refs.get(MASTER);
  refs.delete(MASTER);
  if (refs.size) fetchTip(g, master);
  for (const [ref, tip] of refs) {
    try {
      redundant(g, ref, tip, master);
    } catch {
      result.kept++;
      continue;
    }
    result.eligible++;
    if (dry) continue;
    try {
      g('push', '--force-with-lease=' + ref + ':' + tip, 'origin', '--delete', ref);
      check(!remote(g, ref).has(ref));
      result.deleted++;
    } catch {
      result.retry.push(tip);
    }
  }
  return result;
}
