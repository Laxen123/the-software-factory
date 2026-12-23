#!/usr/bin/env node
// scripts/coord/landed-beside.mjs (plan 8466)
//
// Which of a branch's code files did another land change since the branch was cut? The session asks
// before a land, so the second plan to land reads what the first one did. Read only, and it never
// fetches: the caller has, and a stale origin/master gives a stale list.
//
//   node scripts/coord/landed-beside.mjs <slug> | --dir <work copy>   [--json]
//
// Exit 0 whenever it printed an answer, 2 on a usage error, 1 when git could not be read.
//
// It counts from the FIRST cut, not today's merge base, because merging origin/master into the
// branch moves the merge base past the very lands to be read.

import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { loadCoordConfig } from './coord-config.mjs';
import { git } from './coord-git.mjs';
import { detachedWorktreeCandidate, resolveWorktreeFromPorcelain } from './done-worktree-lib.mjs';
import { planIdFromSlug } from './drain-status.mjs';
import { slugFromBranch } from './redgreen-lib.mjs';
import { classifyOverlapPath, overlapClassifyConfig } from './shared-code-files.mjs';
import { parseWorktreePorcelain } from './worktree-porcelain.mjs';

const TOOL = 'landed-beside';
const LAND_SUBJECT = /^Merge worktree-(\S+): done \S+/;

const read = (dir, args) =>
  git(dir, args, { stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 });

const changedPaths = (dir, from, to) =>
  read(dir, ['diff', '--name-only', '--no-renames', '-z', from, to]).split('\0').filter(Boolean);

/** The first-parent commits of `from..to`, newest first, each with the paths it changed. */
function firstParentCommits(dir, from, to) {
  const out = read(dir, [
    'log',
    '--first-parent',
    '--diff-merges=first-parent',
    '--no-renames',
    '--no-show-signature',
    '--name-only',
    '-z',
    '--format=%x02%h%x02%s',
    `${from}..${to}`,
  ]);
  const fields = out.split('\x02').slice(1);
  const commits = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const [subject, ...names] = fields[i + 1].split('\0');
    commits.push({
      sha: fields[i],
      subject,
      names: new Set(names.map((name) => name.replace(/^\n/, ''))),
    });
  }
  return commits;
}

/**
 * The code files both the branch in `dir` and origin/master changed since the branch was cut, each
 * with the commits on master that changed it. Throws when git cannot be read.
 * @returns {{cut: string|null, files: {path: string, lands: {sha: string, subject: string,
 *   slug: string|null, planId: string|null}[]}[]}}
 */
export function landedBeside({ dir }) {
  read(dir, ['rev-parse', '--verify', '--quiet', 'origin/master^{commit}']);
  // The branch's own commits are one first-parent chain; the last line is its oldest.
  const chain = read(dir, [
    'rev-list',
    '--first-parent',
    '--topo-order',
    '--parents',
    'origin/master..HEAD',
  ]).trim();
  const cut = chain.split('\n').at(-1).split(' ')[1];
  if (!cut) return { cut: null, files: [] };

  const base = read(dir, ['merge-base', 'origin/master', 'HEAD']).trim();
  const theirs = new Set(changedPaths(dir, cut, 'origin/master'));
  const rules = overlapClassifyConfig(loadCoordConfig(dir));
  const shared = changedPaths(dir, base, 'HEAD').filter(
    (path) => theirs.has(path) && classifyOverlapPath(path, rules) === 'code',
  );
  if (!shared.length) return { cut, files: [] };

  const ownSlug = slugFromBranch(read(dir, ['rev-parse', '--abbrev-ref', 'HEAD']).trim());
  const ownId = planIdFromSlug(ownSlug);
  const commits = firstParentCommits(dir, cut, 'origin/master').map(({ sha, subject, names }) => {
    const slug = LAND_SUBJECT.exec(subject)?.[1] ?? null;
    const planId = slug && planIdFromSlug(slug);
    // an earlier land of this same plan is not "another land"
    const own = slug !== null && (slug === ownSlug || (ownId !== null && planId === ownId));
    return { land: { sha, subject, slug, planId }, names, own };
  });
  const files = [];
  for (const path of shared) {
    const changers = commits.filter(({ names }) => names.has(path));
    const lands = changers.filter(({ own }) => !own).map(({ land }) => land);
    if (lands.length || !changers.length) files.push({ path, lands });
  }
  return { cut, files };
}

const nameLand = ({ sha, subject, slug, planId }) => {
  if (!slug) return `${sha} "${subject}"`;
  return `${planId ? `plan ${planId}` : slug} (${sha})`;
};

/**
 * The text answer, one string per line. `quiet` prints nothing for an empty list and `limit` caps
 * the files shown: both are for the land log.
 */
export function formatLandedBeside({ files }, { limit = Infinity, quiet = false } = {}) {
  if (!files.length) {
    return quiet
      ? []
      : [
          `${TOOL}: no code file this branch changed was also changed on origin/master since its cut`,
        ];
  }
  const lines = files
    .slice(0, limit)
    .map(
      ({ path, lands }) =>
        `${TOOL}: ${path}: ${lands.map(nameLand).join(', ') || 'no commit found'}`,
    );
  if (files.length > limit) {
    lines.push(
      `${TOOL}: +${files.length - limit} more (all: node scripts/coord/${TOOL}.mjs <slug>)`,
    );
  }
  lines.push(
    `${TOOL}: for each file read that change (git show --first-parent <sha> -- <file>), ` +
      `ask whether it and yours still agree, and run the tests that cover the file`,
  );
  return lines;
}

/**
 * The work copy on `worktree-<slug>`. A folder name counts only when its branch continues the slug,
 * as acceptance-check.mjs reads it (plan 8307).
 */
function findWorkCopy(porcelain, slug) {
  const entries = parseWorktreePorcelain(porcelain);
  const fits = entries
    .map((entry) => resolveWorktreeFromPorcelain([entry], slug))
    .filter((found) => slugFromBranch(found?.branch)?.startsWith(slug));
  const live = fits.filter(({ wtPath }) => existsSync(wtPath));
  const exact = live.find(({ branch }) => slugFromBranch(branch) === slug);
  if (exact) return exact.wtPath;
  if (live.length === 1) return live[0].wtPath;
  const detached = detachedWorktreeCandidate(entries, slug);
  let why = `no work copy has the branch worktree-${slug} checked out`;
  if (live.length) why = `the name ${slug} fits several work copies; give the full slug`;
  else if (detached) why += `; ${detached.wtPath} is on a detached HEAD`;
  throw new Error(why);
}

export function main(
  argv = process.argv.slice(2),
  { cwd = process.cwd(), log = console.log, fail = console.error } = {},
) {
  let values;
  let positionals;
  try {
    ({ values, positionals } = parseArgs({
      args: argv,
      allowPositionals: true,
      options: { dir: { type: 'string' }, json: { type: 'boolean' } },
    }));
    if (positionals.length !== (values.dir ? 0 : 1)) throw new Error('give one slug or --dir');
  } catch (error) {
    fail(`${TOOL}: ${error.message}\nusage: ${TOOL}.mjs <slug> | --dir <work copy> [--json]`);
    return 2;
  }
  try {
    const dir = values.dir
      ? resolve(cwd, values.dir)
      : findWorkCopy(read(cwd, ['worktree', 'list', '--porcelain']), positionals[0]);
    const result = landedBeside({ dir });
    log(values.json ? JSON.stringify(result) : formatLandedBeside(result).join('\n'));
    return 0;
  } catch (error) {
    fail(`${TOOL}: ${String(error.message).replace(/\s+/g, ' ').trim()}`);
    return 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main();
}
