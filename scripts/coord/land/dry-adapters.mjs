// @ts-check
// scripts/coord/land/dry-adapters.mjs — plan 5362: the ONE reader of the land's DRY-run fakes.
//
// WHY THIS EXISTS. `done-worktree.mjs --dry-run` drives the whole land spine without touching git,
// and its test suites script the interesting outcomes (a merge conflict, a queue position, a review
// verdict, …) through `DW_FAKE_*` / `DW_TEST_THROW` environment variables. Those used to be read
// inline, at ~70 sites across ten production files, each one remembering (or not) to also test
// `D.env.DRY` — so a variable leaked into a real land (every key in the cloud-drain env file is
// exported in every cloud sandbox) could steer it wherever a site forgot the guard. This module is
// now the only place that reads them: the spine binds its result as the `dry` container group
// (deps.mjs, bound in done-worktree.mjs), and every former inline read is a call on that group.
//
// INERT OUTSIDE --dry-run. `dryGroup(env, { dry: false })` reads from an empty object, never from
// `env`: every value member answers `undefined`, every scripted fault answers "no fault". So a real
// boot never reads a `DW_FAKE_*` variable at all, whatever its call sites do — the guard test in
// dry-adapters.test.mjs keeps every other production land module from reading one directly.
//
// MEMBERS ARE FUNCTIONS, NOT VALUES. requireDeps (deps.mjs) checks a member by `!== undefined`, and
// an unset fake IS undefined; a function member is always present, so the plan-4066 manifest net
// can check the group like any other. Reads are LAZY (each call re-reads `env`), so a unit test
// that sets and deletes a variable between cases sees exactly what an inline read saw.
//
// The env var names and meanings are unchanged; the scripted outcomes below (error messages, fake
// verdicts, trace lines) are byte-for-byte what the inline branches produced, pinned by the eight
// DRY goldens under __golden__/ (parity.test.mjs).
//
// Imports nothing (Rule 3 needs nothing here).

const NO_ENV = Object.freeze({});

const split = (v) => (v || '').split(',').filter(Boolean);

/** The transient `git` index-write failure DW_FAKE_INDEX_WRITE injects (plan 960). */
const TRANSIENT_INDEX_WRITE_MSG =
  'fatal: repository has been updated, but unable to write new index file.\n' +
  'Check that disk is not full and quota is not exceeded, and then "git restore --staged :/" to recover.';

/** The ref-lock race DW_FAKE_REF_LOCK injects (plan 983). */
const REF_LOCK_RACE_MSG =
  "fatal: cannot lock ref 'HEAD': is at fc5b3e209abc but expected 2d025363cdef";

/**
 * The land's `dry` container group. `env` is the environment to read the fakes from (the real
 * `process.env` at the bind site; a literal object in a test); `dry` is the land's --dry-run flag.
 * With `dry` false the group is inert and never touches `env`.
 */
export function dryGroup(env, { dry }) {
  const src = dry ? env : NO_ENV;
  const v = (name) => () => src[name];

  // plan 960: DW_FAKE_INDEX_WRITE="<prefix>:<n>" throws the transient index-write failure on the
  // first <n> matching gitMain ops, then succeeds; "<prefix>:halfland" throws it ONCE, then
  // "nothing to commit" once (a half-landed commit), then stays a no-op.
  const indexWrite = (() => {
    const m = src.DW_FAKE_INDEX_WRITE?.match(/^(.*):(\d+|halfland)$/);
    if (!m) return null;
    const numeric = /^\d+$/.test(m[2]);
    return { prefix: m[1], halfland: !numeric, remaining: numeric ? Number(m[2]) : 0, step: 0 };
  })();

  // plan 983: DW_FAKE_REF_LOCK="<prefix>:<n>" throws the ref-lock race on the first <n> matching
  // gitMain ops, then succeeds.
  const refLock = (() => {
    const m = src.DW_FAKE_REF_LOCK?.match(/^(.*):(\d+)$/);
    return m ? { prefix: m[1], remaining: Number(m[2]) } : null;
  })();

  // plan 5398: DW_FAKE_COORD_FAIL="<prefix>:<n>" makes the first <n> coord node() calls whose
  // "script args…" join STARTS WITH <prefix> throw, then succeed — so the dry-run suite proves the
  // LANDING row and the queue slot survive a failed board/queue step. A plain failure: since plan
  // 5400 no coord step retries, so there is no backoff to shrink.
  const coordFail = (() => {
    const m = src.DW_FAKE_COORD_FAIL?.match(/^(.*):(\d+)$/);
    return m ? { prefix: m[1], remaining: Number(m[2]) } : null;
  })();

  // plan 4395 F5: DW_FAKE_PRIORITY is a comma list consumed one entry per priority read, the last
  // entry repeating. The read counter is process-local, never a land-state field.
  let priorityReads = 0;

  return Object.freeze({
    // ── plain values (string, or undefined when unset) ──────────────────────────────────────
    alreadyLanded: v('DW_FAKE_ALREADY_LANDED'),
    batchManifest: v('DW_FAKE_BATCH_MANIFEST'),
    branchTip: v('DW_FAKE_BRANCH_TIP'),
    carryForwards: v('DW_FAKE_CARRYFORWARDS'),
    cloudHandoff: v('DW_FAKE_CLOUD_HANDOFF'),
    detached: v('DW_FAKE_DETACHED'),
    diff: v('DW_FAKE_DIFF'),
    diskPruneCount: v('DW_FAKE_DISK_PRUNE_COUNT'),
    diskPruneFreedBytes: v('DW_FAKE_DISK_PRUNE_FREED_BYTES'),
    findings: v('DW_FAKE_FINDINGS'),
    foreignStack: v('DW_FAKE_FOREIGN_STACK'),
    handoffLayout: v('DW_FAKE_HANDOFF_LAYOUT'),
    heartbeatDays: v('DW_FAKE_HEARTBEAT_DAYS'),
    landAttempt: v('DW_FAKE_LAND_ATTEMPT'),
    landedReversion: v('DW_FAKE_LANDED_REVERSION'),
    orphanedMerge: v('DW_FAKE_ORPHANED_MERGE'),
    queuePos: v('DW_FAKE_QUEUE_POS'),
    queueStatus: v('DW_FAKE_QUEUE_STATUS'),
    remoteBranchTip: v('DW_FAKE_REMOTE_BRANCH_TIP'),
    reviewProvenance: v('DW_FAKE_REVIEW_PROVENANCE'),
    reviewVerdict: v('DW_FAKE_REVIEW_VERDICT'),
    seedPath: v('DW_FAKE_SEED_PATH'),
    seedShardDir: v('DW_FAKE_SEED_SHARD_DIR'),
    shardIdPattern: v('DW_FAKE_SHARD_ID_PATTERN'),
    wikiDecision: v('DW_FAKE_WIKI_DECISION'),

    // ── comma lists ─────────────────────────────────────────────────────────────────────────
    /** "<ancestor>:<descendant>" pairs that answer true for isAncestor. */
    ancestors: () => split(src.DW_FAKE_ANCESTORS),
    /** The fake parent shas of origin/master. */
    masterParents: () => split(src.DW_FAKE_MASTER_PARENTS),
    /** The fake landed delta (files origin/master gained between two shas). */
    landedDelta: () => split(src.DW_FAKE_LANDED_DELTA),

    /** One priority read: true when this read's entry is `1`. */
    nextPriority() {
      const seq = String(src.DW_FAKE_PRIORITY ?? '').split(',');
      const i = Math.min(priorityReads, seq.length - 1);
      priorityReads += 1;
      return seq[i].trim() === '1';
    },

    // ── scripted faults and outcomes ────────────────────────────────────────────────────────
    /** The local origin/master tip: undefined when unfaked; throws on `__ERROR__`. */
    originTipOrThrow() {
      if (src.DW_FAKE_ORIGIN_TIP === '__ERROR__') {
        throw new Error('DW_FAKE_ORIGIN_TIP: simulated rev-parse failure');
      }
      return src.DW_FAKE_ORIGIN_TIP || undefined;
    },

    /** The live remote branch tip: undefined when unfaked; '' for "absent"; throws on `__ERROR__`. */
    remoteBranchTipOrThrow() {
      const tip = src.DW_FAKE_REMOTE_BRANCH_TIP;
      if (tip === '__ERROR__') {
        throw new Error('DW_FAKE_REMOTE_BRANCH_TIP: simulated ls-remote failure');
      }
      return tip;
    },

    /**
     * plan 5729: the land snapshot's one fetch fails under --dry-run when DW_FAKE_MERGE_TEST is
     * `fetch-failed` (the name predates the snapshot: the merge test no longer fetches). Returns
     * the injected error text, or undefined.
     */
    landFetchFailed() {
      return src.DW_FAKE_MERGE_TEST === 'fetch-failed'
        ? 'DW_FAKE_MERGE_TEST injected fetch failure'
        : undefined;
    },

    /** The pre-queue merge test's verdict under --dry-run (conflict, or clean). */
    mergeTestVerdict() {
      const masterTip = src.DW_FAKE_ORIGIN_TIP || null;
      if (src.DW_FAKE_MERGE_TEST === 'conflict') {
        return {
          clean: false,
          masterTip,
          files: split(src.DW_FAKE_MERGE_TEST_FILES),
          culprits: [],
          detail: 'DW_FAKE_MERGE_TEST injected conflict',
        };
      }
      return { clean: true, masterTip };
    },

    /**
     * The typed merge-phase failure DW_FAKE_MERGE injects (tip-moved, conflict, push-exhausted),
     * or null. The caller throws it.
     */
    mergeFault({ branch, expectedHead }) {
      const kind = src.DW_FAKE_MERGE;
      if (kind === 'tip-moved') {
        const err = /** @type {Error & Record<string, any>} */ (
          new Error('DW_FAKE_MERGE injected branch-tip-moved')
        );
        err.reason = 'branch-tip-moved';
        err.branch = branch;
        err.expectedHead = expectedHead || '<expected>';
        err.actualHead = '<moved>';
        return err;
      }
      if (kind !== 'conflict' && kind !== 'push-exhausted') return null;
      const err = /** @type {Error & Record<string, any>} */ (new Error(`DW_FAKE_MERGE ${kind}`));
      // review 2432 [1]: populate ONLY the detail field that matches the injected reason.
      if (kind === 'conflict') {
        err.reason = 'ephemeral-merge-conflict';
        err.conflictDetail = 'DW_FAKE_MERGE injected conflict';
        // plan 5282: a CONTENT conflict names its files (shared with the merge-test hook).
        err.conflictedPaths = (src.DW_FAKE_MERGE_TEST_FILES || 'fake/conflicted-file.txt')
          .split(',')
          .map((p) => p.trim())
          .filter(Boolean);
        err.culprits = [];
      } else {
        err.reason = 'ephemeral-push-nonff-exhausted';
        err.pushDetail = 'DW_FAKE_MERGE injected non-ff exhaustion';
      }
      return err;
    },

    /** The plan body a DW_FAKE_CLOUD_HANDOFF dry run stands in for a /cloud-land hand-off. */
    cloudHandoffPlan(id, branch) {
      return `---\nadoptBranch: ${branch}\n---\n\n# ${id} (DW_FAKE_CLOUD_HANDOFF)\n`;
    },

    /**
     * Fault injection at a named point (plans 399/674/692/1866): throws when DW_TEST_THROW names
     * `point`. Point '1' is the original pre-merge throw and keeps its original message.
     */
    throwAt(point) {
      if (src.DW_TEST_THROW !== point) return;
      throw new Error(point === '1' ? 'DW_TEST_THROW injected' : `DW_TEST_THROW ${point} injected`);
    },

    /** Throws the DW_FAKE_COORD_FAIL failure for a matching coord node() call. */
    nodeFault(script, args) {
      const f = coordFail;
      if (!f || f.remaining <= 0) return;
      if (![script, ...args].join(' ').startsWith(f.prefix)) return;
      f.remaining--;
      throw new Error(`coord step failed (fake): ${[script, ...args].join(' ')}`);
    },

    /** Throws the injected index-write or ref-lock fault for a matching gitMain op. */
    gitMainFault(args) {
      const joined = args.join(' ');
      const iw = indexWrite;
      if (iw && joined.startsWith(iw.prefix)) {
        if (iw.halfland) {
          iw.step++;
          if (iw.step === 1) throw new Error(TRANSIENT_INDEX_WRITE_MSG); // the half-land transient
          if (iw.step === 2) throw new Error('nothing to commit, working tree clean'); // already landed
        } else if (iw.remaining > 0) {
          iw.remaining--;
          throw new Error(TRANSIENT_INDEX_WRITE_MSG);
        }
      }
      const rl = refLock;
      if (rl && joined.startsWith(rl.prefix) && rl.remaining > 0) {
        rl.remaining--;
        // An observable marker, so the spine test can assert the fault ACTUALLY fired the
        // expected number of times rather than silently no-opping into a false green.
        process.stdout.write('DRY DW_FAKE_REF_LOCK injected on close-out commit\n');
        throw new Error(REF_LOCK_RACE_MSG);
      }
    },
  });
}
