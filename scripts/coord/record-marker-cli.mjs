#!/usr/bin/env node
// Shared target/argv resolution and self-attested decision records.
// Only the legacy importer still resolves a session-entry chain.
import { gitExec } from './child-env.mjs';

import { resolveMain } from './coord-git.mjs';
import { loadCoordConfig } from './coord-config.mjs';
import { slugFromBranch } from './redgreen-lib.mjs';
// plan 3959 T2: the review-marker cluster moved to scripts/coord/review-markers.mjs.
import { MARKER_FAMILIES, resolveSessionChainOverRefs, grepOrNoMatch } from './review-markers.mjs';
import {
  buildReviewRecord,
  familyKeyPatchId,
  upsertReviewRecord,
  reviewSubjectId,
} from './review-record-store.mjs';
import { fetchOriginBeforePatchId } from './land-lib.mjs';

export function git(args, opts = {}) {
  return gitExec(null, args, opts);
}

// plan 4021: the whole resolution CHAIN behind findSessionFile — `{ sf, entries, anchored }`, `sf`
// the newest owned entry (the WRITE target, exactly what findSessionFile returns) and `entries`
// the per-family marker walk, newest first, including the candidates the resolver dropped as halt
// states. Review round 2 (ae1b7d): the ref walk is the ONE shared resolveSessionChainOverRefs
// done-worktree also drives. Null on no entry / ambiguity / owner conflict.
export function findSessionEntryChain(dir, slug, paths, tool = 'record', opts = {}) {
  const { refs = ['HEAD'] } = opts;
  // `git grep -l <sha>` prefixes hits with `<sha>:`; the resolver's ranking strips only the
  // HEAD/origin/master prefixes, so a sha ref's own prefix is stripped here.
  const stripRef = (ref, out) =>
    /^[0-9a-f]{40}$/.test(ref)
      ? String(out)
          .split('\n')
          .map((l) => (l.startsWith(`${ref}:`) ? l.slice(ref.length + 1) : l))
          .join('\n')
      : out;
  return resolveSessionChainOverRefs({
    refs,
    slug,
    paths,
    tool,
    report: (msg) => console.error(msg),
    // `mode` picks the matcher: 'regex' for the line-anchored Branch-line patterns, 'fixed' for
    // the bare-slug fallback (a slug may contain `.`, a regex metacharacter).
    // review round 3 (41f896): only "no match" or a missing ref is an empty answer; any other grep
    // failure throws, and the shared chain resolver refuses on it with git's reason.
    grepFor: (ref) => (pattern, pathspec, mode) =>
      stripRef(
        ref,
        grepOrNoMatch(() =>
          git([
            '-C',
            dir,
            'grep',
            '-l',
            mode === 'regex' ? '-E' : '-F',
            pattern,
            ref,
            '--',
            ...pathspec,
          ]),
        ),
      ),
    readEntryFor: (ref) => (p) => git(['-C', dir, 'show', `${ref}:${p}`]),
  });
}

// The one positional flag-value lookup (`--name <value>`) shared by resolveRecordTarget
// and parseDetailArg (review 2042 [5] — was two identical inline closures).
function flagValue(argv, name) {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
}

// Resolve the owning branch, main checkout, configuration and tip for a record write.
// Explicit slugs must still name this worktree's branch.
export function resolveRecordTarget(argv, tool) {
  // slug: explicit --slug, else derive from the current branch (worktree-<slug>).
  const branch = git(['rev-parse', '--abbrev-ref', 'HEAD']).trim();
  let slug = flagValue(argv, '--slug');
  if (!slug) {
    // plan 1616: derive via the canonical slugFromBranch (redgreen-lib.mjs) rather than a
    // separate inline `/^worktree-(.+)$/` copy — the same detector done-worktree.mjs uses.
    const derived = slugFromBranch(branch);
    if (!derived) {
      // plan 1105: --slug no longer enables recording from another checkout (the branch guard below
      // refuses it), so don't advertise it here — the only fix is to cd into the plan's worktree.
      console.error(
        `${tool}: not on a worktree-* branch ("${branch}") — cd into the plan's worktree to record (the record must cover this worktree).`,
      );
      return { code: 2 };
    }
    slug = derived;
  }

  const MAIN = resolveMain();
  const cfg = loadCoordConfig(MAIN);
  if (branch !== `worktree-${slug}`) {
    console.error(
      `${tool}: recording requires being on the worktree-${slug} branch — cd into that worktree`,
    );
    return { code: 2 };
  }

  const sha = git(['rev-parse', 'HEAD']).trim();
  return { slug, branch, MAIN, cfg, sha };
}

// detail = the positional args after the verdict, minus the flags + their values
// (`--detail <s>` wins when given). Shared by the wiki/conclusion record flows.
export function parseDetailArg(argv) {
  const flagVals = new Set();
  for (const f of ['--slug', '--detail']) {
    const i = argv.indexOf(f);
    if (i >= 0) flagVals.add(i + 1);
  }
  return (
    flagValue(argv, '--detail') ??
    argv
      .slice(1)
      .filter((a, idx) => !a.startsWith('--') && !flagVals.has(idx + 1))
      .join(' ')
      .trim()
  );
}

/** Record a self-attested family decision directly on coord/reviews. */
export function runRecordMain(desc, argv) {
  const family = Object.keys(MARKER_FAMILIES).find((key) => MARKER_FAMILIES[key] === desc.family);
  const verdict = String(argv[0] ?? '').toUpperCase();
  if (!desc.family.verdicts.includes(verdict)) {
    console.error(
      `${desc.tool}: first arg must be ${desc.family.verdicts.join(' | ')} (got "${argv[0] ?? ''}")`,
    );
    return 2;
  }
  const detail = parseDetailArg(argv);
  const missing = desc.detailRequired?.(verdict, detail);
  if (missing) {
    console.error(missing);
    return 2;
  }
  const target = resolveRecordTarget(argv, desc.tool);
  if (target.code !== undefined) return target.code;
  if (argv.includes('--no-push') && !argv.includes('--dry')) {
    console.error(
      `${desc.tool}: --no-push is refused: the record store is remote by design (use --dry)`,
    );
    return 2;
  }
  const { slug, sha } = target;
  const planId = reviewSubjectId(slug);
  if (!planId) {
    console.error(`${desc.tool}: slug has no review record id`);
    return 2;
  }
  fetchOriginBeforePatchId('.', { noFetch: argv.includes('--no-fetch') });
  let patchId;
  try {
    patchId = familyKeyPatchId('.', sha, family);
  } catch (e) {
    console.error(`${desc.tool}: record key is uncomputable: ${e?.message || String(e)}`);
    return 1;
  }
  if (!patchId) {
    console.error(`${desc.tool}: record key is uncomputable`);
    return 1;
  }
  const record = buildReviewRecord({
    planId,
    family,
    patchId,
    tip: sha,
    base: git(['merge-base', 'origin/master', sha]).trim(),
    verdict,
    detail,
    method: { lane: 'self-attested' },
    writer: {
      kind: 'self-attested',
      sessionId:
        process.env.COORD_SESSION_ID ??
        process.env.CODEX_THREAD_ID ??
        process.env.CLAUDE_CODE_SESSION_ID ??
        null,
    },
  });
  if (argv.includes('--dry')) {
    console.log(JSON.stringify(record, null, 2));
    return 0;
  }
  upsertReviewRecord('.', planId, family, () => record, { tool: desc.tool });
  console.log(`${desc.tool}: recorded ${verdict} @ patch-id:${patchId} on coord/reviews`);
  return 0;
}
