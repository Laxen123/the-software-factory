// scripts/coord/coord-config.mjs — load a repo's coord.config.json (its coordination profile).
// Pure normalizeConfig (unit-testable) + IO loadCoordConfig (reads <repoRoot>/coord.config.json).
import { readFileSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { git } from './coord-git.mjs';
// Project-AGNOSTIC defaults: a config-less repo has NO seed lane (every plan
// merges freely, no LANDING mutex), a single handoff.md (no sessions/ split),
// and the legacy root-scattered handoff layout (handoffDir=null).
// A project opts INTO vetapp-style coordination via its own coord.config.json.
// seedShardDir (plan 1300): the sharded seed layout's root (vetapp:
// "backend/src/data/seed") — a diff touching it is a 🟥 seed land, and its
// per-record shard paths carry the lock's narrowing SCOPE. null = no shard
// layout (pre-flip repos + siblings): the monolith seedLaneFile alone decides.
// derivedShardDirs / derivedGlobalFiles (plan 1867): record-sharded DERIVED-DATA
// roots (vetapp: render-fingerprints + render-store) whose per-record paths join
// the seed-write scope (the lane decision) exactly like seed shards, and shared append-only data
// files (the observations *.jsonl) that are global-on-touch. Empty = plan-1300
// behavior (derived data invisible to the scope) — siblings without a price
// pipeline never set these.
// ── plan 3960 (coord-core step 2): the vetapp constants the core still hardcoded ─────────────
// Six more keys. Five default to TODAY's vetapp value so a checkout whose coord.config.json
// sets none of them behaves byte-identically to before this plan; `deployServices` is the
// exception (R1) — it defaults to EMPTY, and vetapp's own eight rows now live in vetapp's own
// coord.config.json instead of in this project-agnostic module. Every default lives HERE; every
// validation lives in normalizeConfig below; nothing in this block — or in normalizeConfig's
// handling of it — reads process.env.
// CLOSED by plan 4071: the two vetapp-shaped core defaults this block left behind —
// `DEFAULT_SHARD_ID_PATTERN` (was a literal `records/[A-Z]{2}/...` pattern) and
// `DEFAULT_MUTATION_BANNER` (was `SEED-WRITE`/`--seed-write`) — are now project-neutral (`null`,
// and the generic `DATA-WRITE`/`--data-write` pair); vetapp's own values live as explicit rows in
// vetapp's `coord.config.json` (shardIdPattern already did; mutationBanner already had a row too).

// deployServices[] — operator ruling R1 (plan 3960 grill, 2026-09-13): a config-less repo gets
// an EMPTY deploy table. The generic core carries no knowledge of any project's production
// deploy graph, and in particular no import of railway-domains.mjs (the VetNära Railway
// registry) — a public copy must not inherit vetapp's production deploy targets. vetapp's own
// eight rows (plans 3082/3222/3215/3399/3635) now live in THIS repo's coord.config.json (byte-
// identical to the pre-3960 PROD_DEPLOY_SERVICES literal), read back through normalizeConfig's
// deployServices validation below exactly like any other project's override would be.
const DEFAULT_DEPLOY_SERVICES = Object.freeze([]);

// shardIdPattern — the per-record shard filename pattern, relative to the seed shard root
// (plan 1300), with exactly ONE capture group (the record id). done-worktree-lib.mjs derives
// SHARD_REL_SRC / ORDER_MANIFEST_REL_SRC / DERIVED_SHARD_REL_SRC from this string at module
// load (same anchors as before); see that module's own comments.
// plan 4071: CORE default is now `null` ("no sharded records"), following seedShardDir's own
// null-means-none contract — a config-less repo has no per-record shard filename shape to derive
// anything from. A consumer that dereferences a null shardIdPattern without checking for it first
// is a wave-2/3 wiring bug, not this seam's — see the plan-4071 hand-off note.
const DEFAULT_SHARD_ID_PATTERN = null;

// scopeMaxKeys — SCOPE_MAX_CLINICS (plan 1867): past this many ids in one land's scope set the
// scope collapses to {global:true} instead of carrying it as data.
const DEFAULT_SCOPE_MAX_KEYS = 500;

// operatorSpendCeilingUsd — the operator's own per-plan drain spend ceiling (plan 4069 task 5
// R1/R2/R3; plan 4069 review round 2, key 6a70ae/853db6/066a1a). drain-run.mjs used to hand-parse
// `coord.config.json` for this key with its own `fs`/`JSON.parse` read instead of going through
// this loader — a second config parser that could drift from the normalized contract. It is a
// human-authored safety knob, not a structural correctness field, so — unlike scopeMaxKeys —
// an invalid value here is tolerated rather than a hard config-authoring error: normalization
// below silently falls back instead of throwing, exactly matching the ad-hoc read it replaces.
const DEFAULT_OPERATOR_SPEND_CEILING_USD = 5;
export const OPERATOR_LANE_JUDGE_MODES = Object.freeze(['off', 'stamp', 'refuse']);
export const DEFAULT_OPERATOR_LANE_JUDGE = Object.freeze({
  mode: 'off',
  model: 'sonnet',
  // about ten times the 5.3 s one judge call took in a cloud drain sandbox, 2026-11-12 (plan 6032
  // execution decisions, in the plan body), and the 6.5 s mean of its 276-call calibration run.
  timeoutMs: 60000,
  // The Claude config folder the judge runs on when the caller has set no CLAUDE_CONFIG_DIR
  // (plan 8304). The core names none; a project names a folder one of its accounts keeps signed in.
  loginFolder: null,
  // The project's own additions to the judge's general instructions, one sentence each (plan 8627).
  rules: Object.freeze([]),
});

// Only smallJobTools may use a paid key without approval up to askAboveUsd for the whole
// job. The live sites' websiteKeys always need approval (plans 9583 and 9611).
const DEFAULT_PAID_AI_KEY = Object.freeze({
  askAboveUsd: 0,
  websiteKeys: Object.freeze([]),
  smallJobTools: Object.freeze([]),
});

// mutationBanner.label — the plan-body banner text (🟥/🟩 **<label>:**) build-index-lib.mjs's
// SEED_BANNER_ANCHOR_RX anchors on, and every other banner reader looks for. mutationBanner.flag
// (plan 3961 T3.1a) — the done-worktree carry-forward minter's `next-plan-id.mjs claim` CLI flag
// naming the same concept, carried the same way.
// plan 4071: CORE default is now the neutral `DATA-WRITE` / `--data-write` pair — the concept
// (does this plan mutate the data store?) is generic and every plan body needs a label, but the
// word "SEED" was vetapp's own vocabulary. vetapp's `coord.config.json` already carries an
// explicit `mutationBanner` row (`SEED-WRITE` / `--seed-write`), so vetapp behaviour is unchanged.
const DEFAULT_MUTATION_BANNER = Object.freeze({ label: 'DATA-WRITE', flag: '--data-write' });

// lanes.* — today's plan-status folder names, keyed by a stable short name, plus `order` (the
// canonical STATUS_ORDER render order) and the two frozen/archival folders that are always
// appended AFTER the active ones (archive, then parked — never reordered, never in `order`
// itself). build-index-lib.mjs is the ONE reader of this key; every other module imports its
// derived STATUS_ORDER / ALL_PLAN_FOLDERS / PLAN_FOLDER_ALT / per-lane constants from there
// instead of repeating a lane-name literal.
const DEFAULT_LANES = Object.freeze({
  inProgress: 'in-progress',
  ready: 'ready',
  drafts: 'drafts',
  pendingApproval: 'pending-approval',
  waitingBlocked: 'waiting-blocked',
  waitingOperator: 'waiting-operator',
  waitingGrill: 'waiting-grill',
  waitingDate: 'waiting-date',
  waitingTrip: 'waiting-trip',
  archive: 'archive',
  parked: 'parked',
  order: Object.freeze([
    'inProgress',
    'ready',
    'drafts',
    'pendingApproval',
    'waitingBlocked',
    'waitingOperator',
    'waitingGrill',
    'waitingDate',
    'waitingTrip',
  ]),
});

// land.localTimeoutSeconds — THE one local-land timeout number (plan 3452: never a number sized
// by eye). plan 5282: 1800 s — a land is a merge plus four non-test checks now, so 30 minutes is
// ample, and a hung merge still needs a kill. land.worldClaimFields[] — the
// CONCLUSION_REVIEW landSeam's guarded field list (plan 3961 T2.6/D2): the seam's MECHANISM (an
// established world-claim may not be overwritten without a fresh adversarial-review verdict) is
// generic over sharded record files, but WHICH fields count as a world claim is project
// vocabulary. Default EMPTY — same posture as deployServices (R1): an empty list
// makes the seam a permanent no-op (findWorldClaimFlips pushes no flip, and the deletion branch's
// `.some()` is false), so a config-less repo gets no conclusion-review gate at all rather than
// inheriting vetapp's five fields.
//
// land.gateRoster IS GONE (plan 3961 T2.7a). The once-per-land gate roster used to be restated
// here as a literal list, three of whose five names were vetapp gate names — exactly the kind of
// project noun this config seam exists to stop a generic core from defaulting. Plan 5282 then
// removed the land's test gates altogether (a land is a merge plus data checks), so there is no
// roster to derive any more. See normalizeLand below for the refusal that keeps a stale
// `land.gateRoster` key from silently doing nothing.
//
// land.coordinationOnlyPathPrefixes[] (plan 3961 T2.7b): the plan-3972 `masterDeltaIsCoordinationOnly`
// skip's path-prefix allowlist. The CORE default is the four generic coordination roots every
// repo using this spine's plan/handoff machinery shares; `wiki/log.md` is NOT one of them — a
// wiki vault is project content this generic core has no opinion about, so a config-less repo's
// list omits it (same empty/absent-by-default posture as worldClaimFields/deployServices). vetapp's own coord.config.json ADDS `wiki/log.md` back (the append-only wiki-page
// ledger line really does ride along with pure coordination bookkeeping there).
//
// land.worktreeMemoryReclaimScript (plan 3961 T2.7b): the teardown step-2 pwsh script path that
// reclaims a torn-down worktree's cwd-keyed Claude auto-memory. CORE default `null` — a
// config-less repo has no such script and the step is skipped outright (no DRY trace line, no
// best-effort run). A string value must be an absolute path or a `~/`-prefixed path (T2 review
// key 3dc8da: a relative path resolves against whatever directory happens to be the process cwd
// at teardown time, an implicit target normalizeLand refuses); the spine (never this validator)
// expands a leading `~/` against `USERPROFILE || HOME`.
//
// land.specReviewGatedFields[] (plan 4071 D3): claim-plan-lib.mjs's GATE1_PIPELINE_FIELDS — a
// SIBLING key to worldClaimFields, NOT a fold into it. worldClaimFields guards an established
// value being OVERWRITTEN at LAND time (the CONCLUSION_REVIEW seam); specReviewGatedFields guards
// a FLIP at PUSH/CLAIM time requiring a heavy-model specReview (plan 1427 Gate 1/2) — a plan
// touching one of these fields in a 🟥 seed-write body cannot self-stamp `exempt-mechanical`.
// Folding the two would widen Gate 1 to every worldClaimFields entry, a behaviour change, not
// byte-identity. CORE default EMPTY, same posture as worldClaimFields: a config-less repo's Gate
// 1/2 pipeline-field check is a permanent no-op.
//
// land.buildCommand (plan 3961 review fix round): the project's production build command, which
// used to be spelled as `pnpm --filter @vetapp/frontend build` directly in the generic core —
// exactly the project-noun coupling this whole plan exists to remove. Plan 5282 removed the
// build from the land; the daily full-suite routine (battery-definitions.mjs) and the staging
// deploy (railway-staging.mjs) still read it. CORE default `null` — a config-less repo has no
// build step and those readers skip it rather than failing. A non-null value is
// `{ command, args }`, mirroring execFileSync's own (file, args) split, so the WHOLE invocation
// is expressible — not just a package name — for a project that doesn't build with pnpm at all.
// plan 5282: land.syncSkipLintInputPrefixes / land.syncSkipKeyedDataPaths (the at-head sync-skip
// verdict's inputs) are RETIRED with the sync itself; a coord.config.json still carrying them is
// ignored, never an error.
const DEFAULT_LAND = Object.freeze({
  localTimeoutSeconds: 1800,
  worldClaimFields: Object.freeze([]),
  specReviewGatedFields: Object.freeze([]),
  coordinationOnlyPathPrefixes: Object.freeze([
    'docs/handoff/',
    'docs/superpowers/plans/',
    'docs/superpowers/batches/',
    '.drain-status/',
    'docs/INDEX.md',
    'docs/PLANS-INDEX.md',
  ]),
  // overlapIgnorePaths[] (plan 4376): paths (a trailing `/` = directory prefix; `**/<basename>` =
  // every file with that exact basename at any depth, plan 4454) that are never read as a shared
  // code file, ON TOP of coordinationOnlyPathPrefixes: the review's view of the other open plans
  // and the list of files another land changed beside a branch leave them out
  // (shared-code-files.mjs, plan 8466). A SEPARATE key on purpose: coordinationOnlyPathPrefixes
  // also feeds the landing-queue overtake probe and the master-delta skip, and left-out
  // documentation (vetapp: docs/ and wiki/) is not a coordination file. CORE default EMPTY.
  overlapIgnorePaths: Object.freeze([]),
  // overlapDataRoots[] (plan 8138): repo-relative directory prefixes (each ends in `/`) whose files
  // shared-code-files.mjs counts as data rather than code, ON TOP of the seed, derived and
  // job-output paths (plan 8466). No plan is held back by either class. CORE default EMPTY.
  overlapDataRoots: Object.freeze([]),
  // copyRefresh (plan 8138): null = no copy-refresh merge driver. Shape
  // { driver, pathPattern, identity: { country, id }, rows, rowKey, evidence: [a, b] }
  // is validated by normalizeCopyRefresh below; the project's nouns live only in its config.
  copyRefresh: null,
  worktreeMemoryReclaimScript: null,
  buildCommand: null,
});

// jobOutputPrefixes[] (plan 3962 P1): repo-relative path prefixes (each ending in "/") that name
// a live JOB's output tree — data a background pipeline writes, never loose session work. Read by
// scripts/coord/main-checkout-allowlist.mjs's isJobOutput/jobOutputRxFor/jobOutputStashExcludesFor,
// which stay a pure, zero-import leaf module (Rule 3: scripts/coord/** carries no project
// knowledge, and this leaf must not import coord-config.mjs either) — the CALLER resolves this
// list and passes it in. Default EMPTY, same posture as derivedShardDirs/deployServices: a
// config-less repo has no job-output tree to protect from the pre-yield-guard park/stash.
// vetapp's row reproduces its former hardcoded literal exactly: its own job-output directory.
//
// externalTreePrefixes[] (plan 3962 P1): project-specific ADDITIONS to
// scripts/select-battery-tests.mjs's EXTERNAL_TREE_PREFIXES bail-out list (real-tree paths a
// battery test reads directly, which the import-closure selector cannot scope). The module's own
// generic default (wiki/, .husky/, node_modules/, …) always applies; this key adds project-only
// entries on top — vetapp's is `backend/` (its data-pipeline stores + backend test fixtures no
// scripts/*.mjs file imports). Default EMPTY: a config-less repo widens nothing.
// dataDependencyMap (plan 4499): compatibility input for injected legacy profiles.
// loadCoordConfig derives the declared view from scripts/coord/battery-test-map.json.
export const DEFAULT_JOB_OUTPUT_PREFIXES = Object.freeze([]);
export const DEFAULT_EXTERNAL_TREE_PREFIXES = Object.freeze([]);
// mainCheckoutConfigPaths[] (plan 5400 Group B): exact repo-relative FILES that class 'config' in
// main-checkout-allowlist.mjs (editable on master; push-master, the main-tree guard, assertLandable
// and the clean guard admit them). Project vocabulary stays out of the coord layer (Rule 3): the
// CALLER loads this and passes it to classifyAllowlist/splitByClass. Default EMPTY.
export const DEFAULT_MAIN_CHECKOUT_CONFIG_PATHS = Object.freeze([]);
// appendOnlyLedgers[]: exact repo-relative Markdown FILES whose new entries push-master may place on
// origin's newer version when the ordinary merge clashes. Default EMPTY: no file gets that recovery.
export const DEFAULT_APPEND_ONLY_LEDGERS = Object.freeze([]);
export const DEFAULT_DATA_DEPENDENCY_MAP = Object.freeze({});

// gitPatEnvVar / codexAuthEnvVar (plan 3958): the env var NAMES two coord tools read a secret
// from — a cloud drain's github push PAT (ensure-coord-reroute.mjs, which coord-git installs at
// push time for every coordination push: ref-lease.mjs, drain-status.mjs, queue-drain.mjs) and a cloud env's codex/ChatGPT login blob (gpt-review.mjs's
// codex self-bootstrap). Neither value is a secret itself — it is the NAME of the env var that
// carries one — but the name is project vocabulary the public kit must not hardcode. Generic
// defaults below are plain, unclaimed names; a project sets its own in coord.config.json.
export const DEFAULT_GIT_PAT_ENV_VAR = 'GIT_PUSH_TOKEN';
export const DEFAULT_CODEX_AUTH_ENV_VAR = 'CODEX_LOGIN_B64';

// cloudEnvFile (plan 4491): the repo-relative path of the LOCAL env file that is the one master
// copy of a cloud environment's variables (the values gitPatEnvVar / codexAuthEnvVar name). Read
// by scripts/coord/sync-cloud-env.mjs, which copies it into a claude.ai cloud environment's
// variables box and refuses to run while the file is tracked or not git-ignored. Not a secret
// itself — only where the secrets live. Generic default: `drain.env` at the repo root, which the
// kit's .gitignore template ignores and `drain.env.example` documents.
export const DEFAULT_CLOUD_ENV_FILE = 'drain.env';

// codexAccountEnvFile (plan 5588): the path of a LOCAL env file whose CODEX_ACCOUNT line picks which
// local Codex account every Codex spawn uses (resolveCodexAccount, scripts/coord/codex-transport.mjs).
// Resolved against the MAIN checkout (not a worktree), so a sibling file above the repo is "../x".
// Only that one key is ever read from it. Default null = no file, so the switch comes from the
// process environment alone. Unlike cloudEnvFile this does NOT soft-degrade: only null or an absent
// key means "no switch file". A blank string or any non-string value throws, because reading a
// malformed value as "no switch" would quietly bill the default account.
export const DEFAULT_CODEX_ACCOUNT_ENV_FILE = null;

// Plan 7077 (operator direction, 2026-11-30): the cloud login comes from a configured
// registry account independently of the local switch. Null means no configured cloud account.
export const DEFAULT_CODEX_CLOUD_ACCOUNT = null;

// cloudRepos[] (plan 3962 P1; consumed directly by scripts/coord/cloud-repos-lib.mjs since plan
// 3958): the EXTRA-repo registry (which repos besides this one a cloud drain may clone, and
// under which credential) — see cloud-repos-lib.mjs's own header for the full row shape
// (`key`/`url`/`dir`/`tokenEnv`/`note`) and how it self-resolves this key at module load.
// Default EMPTY: a config-less repo's cloud drains clone nothing extra. vetapp's row reproduces
// its pre-3958 hardcoded `CLOUD_REPOS` literal exactly (the `hobby-main` row).
export const DEFAULT_CLOUD_REPOS = Object.freeze([]);

// wikiSubjectPatterns[] (plan 4096 T2): the repo-relative path patterns whose diff means "this
// land touched a subject the WIKI owns", as REGEX SOURCE strings (anchored and escaped by the
// author — they are compiled with `new RegExp(src)` and matched against a repo-relative path).
// Read by scripts/coord/wiki-checkpoint.mjs's `wikiCheckpointNeeded`, which
// scripts/project/land-seams.mjs re-exports and `record-review.mjs` imports directly.
//
// Default EMPTY, same posture as deployServices (plan 3960 R1) / the plan-4071 block below: a
// config-less repo's wiki checkpoint never fires on the PATH axis, while the two explicit
// signals (`chainsChanged`, `clinicPageChanged`) still do — so a project that wires those keeps
// a working checkpoint with no patterns configured. vetapp's five rows reproduce the former
// module-private `WIKI_SUBJECT_PATTERNS` literal in land-seams.mjs exactly.
//
// WHY THIS IS DATA. The predicate is generic ("did any changed path match a subject pattern");
// the pattern LIST is five vetapp paths — backend adapters, the price pipeline, the inspector
// scripts, two shared pricing modules. Leaving the list inside a project module forced
// `record-review` (a kit command) to import `scripts/project/land-seams.mjs`, which is the edge
// that blocked it at the coord-kit closure gate.
export const DEFAULT_WIKI_SUBJECT_PATTERNS = Object.freeze([]);

// ── plan 4071 (coord-core step 5): the vetapp literals INSIDE scripts/coord/** ────────────────
// Plan 3962 moved 92 generic modules under scripts/coord/** and proved (Rule 3) that none of
// them IMPORTS project-specific code — but Rule 3 is blind to a vetapp string literal sitting
// INSIDE a core module's own executable code. This block is where those literals land: one
// repeated shape (empty core default, vetapp row in coord.config.json, byte-identity test), the
// same posture operator ruling R1 (plan 3960) set for deployServices/worldClaimFields/
// derivedShardDirs. Every key below is a LEAF value only — no consumer is wired to read
// any of them yet (that is wave 2/3's job); a `{}`/`[]`/`null` default here must never be assumed
// non-empty by a module that imports it.

// coordCheckoutExcludedTopLevel[] / planWorktreeExcludedPaths[] (coord-git.mjs
// COORD_CHECKOUT_EXCLUDED_TOP_LEVEL / PLAN_WORKTREE_EXCLUDED_PATHS): the sparse-checkout cones
// for the shared coord checkout (top-level dirs never materialised) and a plan worktree (heavy
// data-pipeline stores never materialised). Default EMPTY: a config-less repo's coord
// checkout and plan worktrees are cut DENSE — no cone to apply.
// reviewDiffExcludes[] (review-diff-scope.mjs REVIEW_DIFF_EXCLUDES): project ADDITIONS to that
// module's own generic exclude list (`output`, `pnpm-lock.yaml` stay in the module — they apply
// to any project). Default EMPTY: a config-less repo's review diff widens on no project-specific
// data-artifact path.
// localHostDenylist[] (cloud-checkout-preflight.mjs LOCAL_HOST_DENYLIST, plan 4071 D4): known
// OPERATOR machine hostnames — a belt-on-top-of-env-var-guard backstop against running a
// destructive cloud-checkout-preflight recovery on a real local machine. Default EMPTY: a
// config-less repo names no operator machine (the env-var guard it backstops still applies).
// Hostnames are case-insensitive, so entries are UPPERCASED here regardless of how the operator
// spelled them in coord.config.json (plan 4071 review round 1) — every consumer that compares a
// host against this list (originLabel in landing-queue-board.mjs, and cloud-checkout-preflight.mjs's
// own separately-parsed copy below) already uppercases the HOST side; a config entry that was not
// also uppercased silently never matched, which would have skipped the local-machine refusal.
export const DEFAULT_COORD_CHECKOUT_EXCLUDED_TOP_LEVEL = Object.freeze([]);
export const DEFAULT_PLAN_WORKTREE_EXCLUDED_PATHS = Object.freeze([]);
export const DEFAULT_REVIEW_DIFF_EXCLUDES = Object.freeze([]);
export const DEFAULT_LOCAL_HOST_DENYLIST = Object.freeze([]);

// planCategories.allowlist[] / planCategories.evidenceGated[] (build-index-lib.mjs
// PLAN_CATEGORY_ALLOWLIST / EVIDENCE_GATED_CATEGORIES, plan 4071 D1/T2): the plan-minting
// category gate. `allowlist` core default `[]` is read as "no category gate" (allow ALL), not
// "reject everything" (D1 — plan 4071 execution notes): the allowlist is a REJECTING gate, so the
// safe degrade direction for a config-less repo is not-restricting — an empty allowlist letting a
// fresh checkout mint no plan at all would be dead on arrival. `evidenceGated` core default `[]`:
// a config-less repo gates no category behind a heavy-model specReview evidence marker.
const DEFAULT_PLAN_CATEGORIES = Object.freeze({
  allowlist: Object.freeze([]),
  evidenceGated: Object.freeze([]),
});

// planNaming.countryTokenHints[] / planNaming.stageTokens (move-plan.mjs COUNTRY_TOKEN_HINTS +
// PIPE_STAGE_TOKENS + the `Pipe` category literal that selects them, plan 4071 T2): both are
// ADVISORY plan-rename/mint lints, grouped under one key per the plan body's instruction rather
// than two top-level ones. `countryTokenHints` is an array of `{ token, code }` rows (JSON has no
// Map literal) rather than the source Map directly — a wave-2 consumer rebuilds the Map from this
// array. `stageTokens.category` names WHICH category the stage-token lint applies to (`null` =
// the lint never fires); `stageTokens.tokens` is the vocabulary a matching plan's first slug token
// is checked against. Default EMPTY / null: a config-less repo lints no country-token hint and no
// category's slug against a stage-token vocabulary.
const DEFAULT_PLAN_NAMING = Object.freeze({
  countryTokenHints: Object.freeze([]),
  stageTokens: Object.freeze({ category: null, tokens: Object.freeze([]) }),
});

// directTests (plan 4392 D4): the per-suite runner SMOKE set. `smoke` maps a suite name (e.g.
// `scripts-battery`) to the two or three cheap files that prove that suite's runner still
// collects and runs; select-battery-tests.mjs adds them in the runner-config case (D3). NO smoke
// files by default: only a project that names its own cheap files gets a runner smoke set.
const DEFAULT_DIRECT_TESTS = Object.freeze({ smoke: Object.freeze({}) });

// ── plan 4172: the project-vocabulary literals the shipped core still hardcoded ─────────────────
// Six keys, every one with a CORE default of `null` = "not configured", following seedShardDir's
// own null-means-none contract (plan 4071). A config-less repo gets the generic behaviour; vetapp's
// own values live as explicit rows in vetapp's coord.config.json.
//
// wikiRecordDir — the wiki directory whose pages a file-derived loader injects per record (vetapp:
//   the per-record entity pages). wiki-size-lint.mjs classifies a page under it as 'injected'.
// worktreeExcludeBasenames — extra directory basenames cut-worktree.mjs keeps out of a sparse plan
//   worktree beside the basenames of planWorktreeExcludedPaths.
// sweepCheckpointPattern — regex SOURCE matching a committed sweep-checkpoint file path; compute-
//   push-diff.mjs treats a diff of only such files as a checkpoint-only push.
// wikiAliasDeny — extra normalized aliases subject-wiki-loader.mjs refuses to match on, beside its
//   generic deny words (a project word that is also a common word in the project's language).
// bulkItemNouns — extra nouns the bulk-work tripwire hook reads as "a counted batch of items"
//   (digit + … + noun), beside its generic items/holdouts/battery.
const DEFAULT_WIKI_RECORD_DIR = null;
const DEFAULT_WORKTREE_EXCLUDE_BASENAMES = null;
const DEFAULT_SWEEP_CHECKPOINT_PATTERN = null;
const DEFAULT_WIKI_ALIAS_DENY = null;
const DEFAULT_BULK_ITEM_NOUNS = null;

// plan 5958: worktreeReplaceRulesModule — a repo-relative module (inside scripts/) that adds a
//   project's own regenerable paths and a disposable-cache check to the rules cut-worktree.mjs uses
//   to decide whether a spent same-branch checkout may be replaced (plan 5870's heartbeat re-cut).
//   It exports `regenerableIgnoredDirectories` and `regenerableIgnoredFiles` (RegExp arrays) and
//   `isDisposableCache(root, path)`. Core default `null` = not configured: only the generic
//   regenerable patterns apply, and every other ignored file keeps the checkout.
const DEFAULT_WORKTREE_REPLACE_RULES_MODULE = null;

// guard-table is the runner's fail-closed loader check, never a configurable row.
// EXPECTED_GUARDS in scripts/hooks/pre-push.test.mjs pins the refusal names and order. (dangling-ok: this guard table's own test in the source project, the kit ships hooks without their tests)
// Missing tables stay null for unrelated legacy config callers; loadPrePushConfig refuses them.
//
// Plan 5687: the two plan lints read the plans-ref snapshot and docs/INDEX.md, never the pushed
// commits, and a code push can never carry a plan file (plan folders are ignored since plan
// 5450). So they run only on a push that changes what they read or the modules they are made of
// (the whole local import closure). coord-config.test.mjs guards closure coverage in both rows.
const PLAN_LINT_CHANGED = [
  '^docs/superpowers/plans/',
  '^docs/INDEX\\.md$',
  '^docs/superpowers/specs/',
  '^coord\\.config\\.json$',
  '^scripts/coord/battery-test-map\\.json$',
  // Plan 8084 (spec: archived plan 6998): every non-test module at any depth under
  // scripts/coord/, so a new import into the lint's closure never needs a name added here.
  '^scripts/coord/(?:[^/]+/)*(?![^/]*\\.test\\.mjs$)[^/]+\\.mjs$',
  '^scripts/lint-plan-index\\.mjs$',
].join('|');

export const DEFAULT_PRE_PUSH = Object.freeze({
  steps: [
    {
      name: 'push-preflight',
      mode: 'block',
      argv: ['node', 'scripts/compute-push-diff.mjs', '--preflight'],
      refs: 'any',
      args: 'refs-stdin',
      owner: 'core',
    },
    {
      name: 'main-tree-push-guard',
      mode: 'block',
      argv: ['node', 'scripts/hooks/main-tree-push-guard.mjs'],
      refs: 'master',
      args: 'refs-stdin',
      owner: 'core',
      remoteUrl: true,
      refuseOn: [3],
      skipEnv: 'MAIN_TREE_CODE_PUSH_AUTHORIZED',
    },
    {
      name: 'wiki-ledger-on-branch',
      mode: 'block',
      argv: ['node', 'scripts/hooks/wiki-ledger-on-branch.mjs'],
      refs: 'worktree',
      args: 'refs-stdin',
      owner: 'core',
    },
    {
      name: 'lint-plan-index',
      mode: 'print',
      argv: ['node', 'scripts/lint-plan-index.mjs'],
      refs: 'any',
      args: 'none',
      owner: 'core',
      changed: PLAN_LINT_CHANGED,
    },
    {
      name: 'assert-posix-path-assertions',
      mode: 'print',
      argv: ['node', 'scripts/assert-posix-path-assertions.mjs'],
      refs: 'any',
      args: 'ranges',
      owner: 'core',
      changed: '\\.test\\.mjs$',
    },
    {
      name: 'assert-scripts-self-contained',
      mode: 'print',
      argv: ['node', 'scripts/assert-scripts-self-contained.mjs'],
      refs: 'any',
      args: 'ranges',
      owner: 'core',
    },
    {
      name: 'assert-lock-free-git-polls',
      mode: 'print',
      argv: ['node', 'scripts/assert-lock-free-git-polls.mjs'],
      refs: 'any',
      args: 'ranges',
      owner: 'core',
    },
    {
      name: 'lint-plan-priority',
      mode: 'print',
      argv: ['node', 'scripts/lint-plan-priority.mjs'],
      refs: 'any',
      args: 'changed-stdin',
      owner: 'core',
      changed:
        '^(docs/superpowers/plans/|scripts/(lint-plan-priority|read-plan-stamps|build-index-lib)\\.mjs)',
    },
    {
      name: 'wiki-size-lint',
      mode: 'print',
      argv: ['node', 'scripts/coord/wiki-size-lint.mjs'],
      refs: 'any',
      args: 'none',
      owner: 'core',
      changed: '^wiki/',
    },
    {
      name: 'wiki-log-lint',
      mode: 'print',
      argv: ['node', 'scripts/coord/wiki-log-lint.mjs'],
      refs: 'any',
      args: 'none',
      owner: 'core',
      changed: '^wiki/log\\.md$',
    },
  ],
});

export const DEFAULTS = {
  prePush: null, // Legacy config callers may omit it; the push loader never defaults it.
  seedLaneFile: null,
  seedShardDir: null,
  derivedShardDirs: [],
  derivedGlobalFiles: [],
  jobOutputPrefixes: DEFAULT_JOB_OUTPUT_PREFIXES,
  mainCheckoutConfigPaths: DEFAULT_MAIN_CHECKOUT_CONFIG_PATHS,
  appendOnlyLedgers: DEFAULT_APPEND_ONLY_LEDGERS,
  externalTreePrefixes: DEFAULT_EXTERNAL_TREE_PREFIXES,
  dataDependencyMap: DEFAULT_DATA_DEPENDENCY_MAP,
  cloudRepos: DEFAULT_CLOUD_REPOS,
  // plan 6858: files many plans edit at once (name, path prefixes, the rule that governs them);
  // a core repo has none. Read by the epic view's --files mode.
  sharedSurfaces: [],
  wikiSubjectPatterns: DEFAULT_WIKI_SUBJECT_PATTERNS,
  handoffLayout: 'single',
  handoffDir: null,
  deployServices: DEFAULT_DEPLOY_SERVICES,
  shardIdPattern: DEFAULT_SHARD_ID_PATTERN,
  scopeMaxKeys: DEFAULT_SCOPE_MAX_KEYS,
  operatorSpendCeilingUsd: DEFAULT_OPERATOR_SPEND_CEILING_USD,
  // plan 6860: the `epic-key` admission gate (plan-record.mjs) refuses a move into ready/ from
  // pending-approval/ or parked/ (or a --ready mint) for a plan with no legal `epic:` key. Off by
  // default: a repo that does not run epics is unaffected.
  requireEpicKey: false,
  // plan 8627: a move into an operator lane needs the filled `Why this waits for you` section.
  requireWhySection: false,
  operatorLaneJudge: DEFAULT_OPERATOR_LANE_JUDGE,
  paidAiKey: DEFAULT_PAID_AI_KEY,
  // plan 6902: null = no field-aware shard merge (see normalizeSeedShardFields).
  seedShardFields: null,
  mutationBanner: DEFAULT_MUTATION_BANNER,
  lanes: DEFAULT_LANES,
  land: DEFAULT_LAND,
  coordCheckoutExcludedTopLevel: DEFAULT_COORD_CHECKOUT_EXCLUDED_TOP_LEVEL,
  planWorktreeExcludedPaths: DEFAULT_PLAN_WORKTREE_EXCLUDED_PATHS,
  reviewDiffExcludes: DEFAULT_REVIEW_DIFF_EXCLUDES,
  localHostDenylist: DEFAULT_LOCAL_HOST_DENYLIST,
  planCategories: DEFAULT_PLAN_CATEGORIES,
  planNaming: DEFAULT_PLAN_NAMING,
  directTests: DEFAULT_DIRECT_TESTS,
  gitPatEnvVar: DEFAULT_GIT_PAT_ENV_VAR,
  codexAuthEnvVar: DEFAULT_CODEX_AUTH_ENV_VAR,
  cloudEnvFile: DEFAULT_CLOUD_ENV_FILE,
  codexAccountEnvFile: DEFAULT_CODEX_ACCOUNT_ENV_FILE,
  codexCloudAccount: DEFAULT_CODEX_CLOUD_ACCOUNT,
  // Optional home-directory name; null keeps the usage broadcaster's neutral default.
  usageBroadcastStateDir: null,
  wikiRecordDir: DEFAULT_WIKI_RECORD_DIR,
  worktreeExcludeBasenames: DEFAULT_WORKTREE_EXCLUDE_BASENAMES,
  sweepCheckpointPattern: DEFAULT_SWEEP_CHECKPOINT_PATTERN,
  wikiAliasDeny: DEFAULT_WIKI_ALIAS_DENY,
  bulkItemNouns: DEFAULT_BULK_ITEM_NOUNS,
  worktreeReplaceRulesModule: DEFAULT_WORKTREE_REPLACE_RULES_MODULE,
};

// plan 4172: shared shape for the nullable token lists above — null stays null ("not
// configured"), anything else must be an array of non-empty strings (loud-fail, same posture as
// normList: a silently dropped entry would quietly change what the consumer matches).
function normalizeNullableTokenList(raw, key) {
  if (raw == null) return null;
  if (!Array.isArray(raw)) throw new Error(`coord-config: ${key} must be null or an array`);
  for (const entry of raw) {
    if (typeof entry !== 'string' || !entry.trim())
      throw new Error(`coord-config: ${key} has an empty/non-string entry — remove or fix it`);
  }
  return Object.freeze([...raw]);
}

function normalizeNullablePath(raw, key) {
  if (raw == null) return null;
  if (typeof raw !== 'string' || !raw.trim())
    throw new Error(`coord-config: ${key} must be null or a non-empty string`);
  return raw.replace(/\\/g, '/');
}

// plan 5958: same inside-scripts/ rule as approvalGates.kindsModule (approval-gate.mjs) — the
// module is imported dynamically, so it must live in the shipped scripts tree. Every segment
// after `scripts/` must be a plain name: a `.` or `..` segment could step back out of scripts/
// behind the prefix.
function normalizeWorktreeReplaceRulesModule(raw) {
  const path = normalizeNullablePath(raw, 'worktreeReplaceRulesModule');
  if (path === null) return null;
  const [top, ...rest] = path.split('/');
  if (top !== 'scripts' || !rest.length || rest.some((s) => !s || s === '.' || s === '..'))
    throw new Error('coord-config: worktreeReplaceRulesModule must be inside scripts/');
  return path;
}

function normalizeUsageBroadcastStateDir(raw) {
  if (raw == null) return null;
  if (
    typeof raw !== 'string' ||
    !raw.trim() ||
    raw === '.' ||
    raw === '..' ||
    /[\\/:\0]/.test(raw)
  ) {
    throw new Error(
      'coord-config: usageBroadcastStateDir must be null or a directory name under home',
    );
  }
  return raw;
}

function normalizeNullablePattern(raw, key) {
  if (raw == null) return null;
  if (typeof raw !== 'string' || !raw.trim())
    throw new Error(`coord-config: ${key} must be null or a non-empty regex source string`);
  try {
    new RegExp(raw);
  } catch (err) {
    throw new Error(`coord-config: ${key} does not compile as a regex: ${err.message}`);
  }
  return raw;
}

const VALID_LAYOUTS = new Set(['sessions', 'single']);

// ── plan 3960 validation helpers (shape + type only — deeper per-row semantics, e.g. Railway
// coordinate completeness, stay where they already live: resolveDeployServices in
// scripts/project/deploy.mjs) ─────────────────────────────────────────────────────────────────

/**
 * wikiSubjectPatterns[] (plan 4096 T2): a list of REGEX SOURCE strings, validated by COMPILING
 * each one here rather than at the point of use. A bad pattern is a config error and must say so
 * at load — deferring it would surface as an opaque SyntaxError from inside the wiki checkpoint,
 * mid-land, naming neither the key nor the offending row.
 */
function normalizeWikiSubjectPatterns(rows) {
  if (!Array.isArray(rows)) {
    throw new Error('coord-config: wikiSubjectPatterns must be an array');
  }
  return Object.freeze(
    rows.map((src) => {
      if (typeof src !== 'string' || !src.trim()) {
        throw new Error('coord-config: wikiSubjectPatterns has a non-string or empty entry');
      }
      try {
        new RegExp(src);
      } catch (e) {
        throw new Error(
          `coord-config: wikiSubjectPatterns entry ${JSON.stringify(src)} is not a valid ` +
            `regular expression (${e.message})`,
        );
      }
      return src;
    }),
  );
}

function normalizeDeployServices(rows) {
  if (!Array.isArray(rows)) {
    throw new Error('coord-config: deployServices must be an array');
  }
  for (const row of rows) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) {
      throw new Error('coord-config: deployServices has a non-object entry');
    }
    if (typeof row.name !== 'string' || !row.name.trim()) {
      throw new Error('coord-config: a deployServices row is missing a non-empty "name"');
    }
    if (typeof row.platform !== 'string' || !row.platform.trim()) {
      throw new Error(
        `coord-config: deployServices row "${row.name}" is missing a non-empty "platform" ` +
          '(never defaulted — plan 3222)',
      );
    }
    if (!('market' in row)) {
      throw new Error(
        `coord-config: deployServices row "${row.name}" is missing the "market" key (a MARKETS ` +
          'key, or explicit null for a backend serving every market — never defaulted, plan 3215)',
      );
    }
    if (typeof row.role !== 'string' || !row.role.trim()) {
      throw new Error(
        `coord-config: deployServices row "${row.name}" is missing a non-empty "role" ` +
          '(never defaulted — plan 3399)',
      );
    }
  }
  return rows;
}

// plan 3962 P1: shape/type validation only — a glob's DOMAIN semantics (the bare-prefix-glob
// refusal, "exactly one capture group", etc.) stay in select-battery-tests.mjs, which is the
// module that actually interprets these globs. This validator only proves the merged map is
// well-typed: an object keyed by test basename, each value an array of non-empty strings.
function normalizeDataDependencyMap(raw) {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('coord-config: dataDependencyMap must be an object keyed by test basename');
  }
  const out = {};
  for (const [test, globs] of Object.entries(raw)) {
    if (!Array.isArray(globs)) {
      throw new Error(`coord-config: dataDependencyMap["${test}"] must be an array of globs`);
    }
    out[test] = globs.map((g) => {
      if (typeof g !== 'string' || !g.trim()) {
        throw new Error(`coord-config: dataDependencyMap["${test}"] has an empty/non-string glob`);
      }
      return g.replace(/\\/g, '/');
    });
  }
  return out;
}

// plan 6858: sharedSurfaces[] rows are { name, prefixes[], rule }. Same loud-fail posture as the
// other list keys: a malformed list or row throws, never silently drops. Prefixes keep their
// trailing slash (they are matched as path prefixes, like jobOutputPrefixes).
function normalizeSharedSurfaces(rows) {
  if (!Array.isArray(rows)) {
    throw new Error('coord-config: sharedSurfaces must be an array');
  }
  const seenNames = new Set();
  return rows.map((row) => {
    if (!row || typeof row !== 'object' || Array.isArray(row)) {
      throw new Error('coord-config: sharedSurfaces has a non-object entry');
    }
    for (const field of ['name', 'rule']) {
      if (typeof row[field] !== 'string' || !row[field].trim()) {
        throw new Error(`coord-config: a sharedSurfaces row is missing a non-empty "${field}"`);
      }
    }
    if (seenNames.has(row.name)) {
      throw new Error(`coord-config: sharedSurfaces lists name "${row.name}" more than once`);
    }
    seenNames.add(row.name);
    if (!Array.isArray(row.prefixes) || row.prefixes.length === 0) {
      throw new Error(
        `coord-config: sharedSurfaces row "${row.name}" needs "prefixes" as a non-empty array`,
      );
    }
    const prefixes = row.prefixes.map((p) => {
      if (typeof p !== 'string' || !p.trim()) {
        throw new Error(
          `coord-config: sharedSurfaces row "${row.name}" has an empty/non-string prefix — remove or fix it`,
        );
      }
      return p.replace(/\\/g, '/');
    });
    return { name: row.name, prefixes, rule: row.rule };
  });
}

// plan 3962 P1: cloudRepos row shape mirrors scripts/coord/cloud-repos-lib.mjs's former CLOUD_REPOS
// literal exactly — shape/type only, no URL-reachability or credential-provisioning check (that
// stays a human/operator step, same posture as normalizeDeployServices above).
function normalizeCloudRepos(rows) {
  if (!Array.isArray(rows)) {
    throw new Error('coord-config: cloudRepos must be an array');
  }
  const seenKeys = new Set();
  return rows.map((row) => {
    if (!row || typeof row !== 'object' || Array.isArray(row)) {
      throw new Error('coord-config: cloudRepos has a non-object entry');
    }
    for (const field of ['key', 'url', 'dir', 'tokenEnv']) {
      if (typeof row[field] !== 'string' || !row[field].trim()) {
        throw new Error(`coord-config: a cloudRepos row is missing a non-empty "${field}"`);
      }
    }
    if (seenKeys.has(row.key)) {
      throw new Error(`coord-config: cloudRepos lists key "${row.key}" more than once`);
    }
    seenKeys.add(row.key);
    if (row.note !== undefined && typeof row.note !== 'string') {
      throw new Error(`coord-config: cloudRepos row "${row.key}" has a non-string "note"`);
    }
    return {
      key: row.key,
      url: row.url,
      dir: row.dir,
      tokenEnv: row.tokenEnv,
      note: row.note ?? '',
    };
  });
}

// Syntactic (not semantic) capturing-group scanner: a `(` opens a capturing group unless it is a
// non-capturing group (`(?:`), a lookaround (`(?=` `(?!` `(?<=` `(?<!`), sits inside a character
// class (`[...]`, where parens are literal), or is escaped (`\(`, likewise literal). A named
// group (`(?<name>`) DOES capture. Good enough for a config-authored pattern — this never has to
// parse arbitrary user regex, only validate the one string a project's coord.config.json may set.
//
// Exported (plan 3960 cluster-4 review fix) as the ONE shared implementation of "what counts as a
// real capturing group in a shardIdPattern string" — done-worktree-lib.mjs's deriveShardPatterns
// used to hand-roll its OWN naive `/\(([^()]+)\)/` scan to find "the" capture group, which counted
// the FIRST parenthesis regardless of type. That silently disagreed with the validator here the
// instant a pattern's first group was non-capturing or a lookaround (exactly the shape this
// validator deliberately ACCEPTS as valid): the validator would pass the pattern, then
// deriveShardPatterns would extract the WRONG group's content as "the record id". Importing this
// scanner instead of re-deriving the rule means the two can no longer drift apart — see that
// module's own comment at its call site.
//
// Groups are returned in TEXT order (by opening-paren position, not closing-paren/pop order) as
// `{ start, end, content }` — `start`/`end` are the indices of the group's own `(`/`)` in
// `pattern`, `content` is the text strictly between them. A stack, not a running counter, so
// nested groups (not expected in a shardIdPattern today, but not assumed away either) resolve
// correctly: only a `)` that closes a capturing `(` records a group.
export function capturingGroups(pattern) {
  const stack = [];
  const groups = [];
  let inClass = false;
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === '\\') {
      i++; // skip the escaped character, whatever it is
      continue;
    }
    if (inClass) {
      if (c === ']') inClass = false;
      continue;
    }
    if (c === '[') {
      inClass = true;
      continue;
    }
    if (c === '(') {
      // (?<name>...) captures; (?: (?= (?! (?<= (?<! do not.
      const capturing = !(
        pattern[i + 1] === '?' &&
        !(pattern[i + 2] === '<' && pattern[i + 3] !== '=' && pattern[i + 3] !== '!')
      );
      stack.push({ capturing, start: i });
      continue;
    }
    if (c === ')') {
      const g = stack.pop();
      if (g && g.capturing)
        groups.push({ start: g.start, end: i, content: pattern.slice(g.start + 1, i) });
    }
  }
  return groups.sort((a, b) => a.start - b.start);
}

function countCaptureGroups(pattern) {
  return capturingGroups(pattern).length;
}

function normalizeShardIdPattern(pattern) {
  // plan 4071: null means "no sharded records" — the same contract seedShardDir already has.
  // A config-less repo has no per-record shard filename shape, and every consumer must degrade
  // to that ("no shard layout"), never throw at load.
  if (pattern === null) return null;
  if (typeof pattern !== 'string' || !pattern.trim()) {
    throw new Error('coord-config: shardIdPattern must be null or a non-empty string');
  }
  try {
    // eslint-disable-next-line no-new -- validating compilability only; the constructed
    // RegExp itself is discarded (consumers build their own anchored regexes from the string).
    new RegExp(pattern);
  } catch (err) {
    throw new Error(`coord-config: shardIdPattern does not compile as a regex: ${err.message}`);
  }
  const groups = countCaptureGroups(pattern);
  if (groups !== 1) {
    throw new Error(
      `coord-config: shardIdPattern must have exactly one capture group (the record id) — ` +
        `found ${groups} in ${JSON.stringify(pattern)}`,
    );
  }
  return pattern;
}

function normalizeScopeMaxKeys(value) {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error('coord-config: scopeMaxKeys must be a positive integer');
  }
  return value;
}

// plan 4069 review round 2 (keys 6a70ae/853db6/066a1a): accept only a finite positive number —
// anything else (absent, malformed, zero, negative, wrong type) falls back to
// DEFAULT_OPERATOR_SPEND_CEILING_USD, silently, never throwing. This mirrors the ad-hoc
// `typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : PAUSE_COST_THRESHOLD_USD` read that
// used to live directly in drain-run.mjs (PAUSE_COST_THRESHOLD_USD === DEFAULT_OPERATOR_SPEND_
// CEILING_USD, both $5) — a soft safety knob a malformed value should degrade past, not a
// structural config error worth a hard refusal.
// plan 6032: the operator-lane door judge (operator-lane-judge.mjs). `mode` is `off` (no judge
// call), `stamp` (judge, stamp the verdict, never refuse) or `refuse` (a `session` verdict refuses
// the park). The generic default is `off`; a project turns it on in its own coord.config.json.
// Same soft-degrade posture as operatorSpendCeilingUsd: a malformed value never refuses an
// unrelated coord command's startup. `timeoutMs`: 60000 is about ten times the 5.3 s one judge
// call took in a cloud drain sandbox on 2026-11-12 (plan 6032 session entry).
function normalizeOperatorLaneJudge(value) {
  const v = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const mode = OPERATOR_LANE_JUDGE_MODES.includes(v.mode)
    ? v.mode
    : DEFAULT_OPERATOR_LANE_JUDGE.mode;
  const model =
    typeof v.model === 'string' && /^[A-Za-z0-9._[\]-]+$/.test(v.model)
      ? v.model
      : DEFAULT_OPERATOR_LANE_JUDGE.model;
  const timeoutMs =
    Number.isInteger(v.timeoutMs) && v.timeoutMs > 0
      ? v.timeoutMs
      : DEFAULT_OPERATOR_LANE_JUDGE.timeoutMs;
  const loginFolder =
    typeof v.loginFolder === 'string' &&
    (v.loginFolder.startsWith('~/') || isAbsoluteLikePath(v.loginFolder))
      ? v.loginFolder
      : DEFAULT_OPERATOR_LANE_JUDGE.loginFolder;
  const rules =
    Array.isArray(v.rules) && v.rules.every((r) => typeof r === 'string' && r.trim())
      ? Object.freeze(v.rules.map((r) => r.trim()))
      : DEFAULT_OPERATOR_LANE_JUDGE.rules;
  return Object.freeze({ mode, model, timeoutMs, loginFolder, rules });
}

// A money safeguard: anything malformed in it gives the whole default, which closes the small-job route.
function normalizePaidAiKey(value) {
  const { askAboveUsd, websiteKeys, smallJobTools } = value ?? {};
  const whole =
    typeof askAboveUsd === 'number' &&
    Number.isFinite(askAboveUsd) &&
    askAboveUsd > 0 &&
    Array.isArray(websiteKeys) &&
    websiteKeys.every((name) => typeof name === 'string' && /^[A-Z][A-Z0-9_]*$/.test(name)) &&
    Array.isArray(smallJobTools) &&
    smallJobTools.every((tool) => typeof tool === 'string' && tool.trim().length > 0);
  return whole
    ? Object.freeze({
        askAboveUsd,
        websiteKeys: Object.freeze([...websiteKeys]),
        smallJobTools: Object.freeze([...smallJobTools]),
      })
    : DEFAULT_PAID_AI_KEY;
}

// plan 6902: seedShardFields — the ONE table both the land's field-by-field merge of a record
// shard (scripts/project/seed-shard-merge.mjs) reads.
// `bookkeeping` names fields many writers touch, merged INSIDE the value (never a conflict on their
// own account); `groups` names fields tied to each other (derived, kept in step by a writer or a
// schema rule), judged as one unit. A field in neither is an independent fact. CORE default null =
// "no field-aware merge": the recovery returns null. Loud-fail on a malformed table, same posture as seedShardDir: a silently
// mis-read table would merge facts that are tied.
export const SEED_SHARD_BOOKKEEPING_MERGES = Object.freeze(['entries', 'subkeys', 'latest']);
const SEED_FIELD_RX = /^[A-Za-z_][A-Za-z0-9_]*$/;
// land.copyRefresh (plan 8138): null, or the spec of a JSON file family whose concurrent branches
// may each refresh only two evidence fields of its rows. Strict: any malformed value throws.
const COPY_REFRESH_KEYS = ['driver', 'pathPattern', 'identity', 'rows', 'rowKey', 'evidence'];
function normalizeCopyRefresh(value) {
  if (value === null || value === undefined) return null;
  const fail = (why) => {
    throw new Error(`coord-config: land.copyRefresh ${why}`);
  };
  if (typeof value !== 'object' || Array.isArray(value)) fail('must be null or an object');
  for (const key of Object.keys(value)) {
    if (!COPY_REFRESH_KEYS.includes(key)) fail(`has an unknown key "${key}"`);
  }
  const text = (key) => {
    const v = value[key];
    if (typeof v !== 'string' || !v.trim() || v !== v.trim()) {
      fail(`.${key} must be a non-empty string without surrounding whitespace`);
    }
    return v;
  };
  const driver = text('driver');
  if (!/^[a-z0-9-]+$/.test(driver)) fail('.driver must match [a-z0-9-]+');
  const pathPattern = text('pathPattern');
  if (!pathPattern.startsWith('^') || !pathPattern.endsWith('$')) {
    fail('.pathPattern must start with ^ and end with $');
  }
  try {
    new RegExp(pathPattern);
  } catch (e) {
    fail(`.pathPattern does not compile (${e.message})`);
  }
  for (const name of ['country', 'id']) {
    if (!pathPattern.includes(`(?<${name}>`))
      fail(`.pathPattern must have a named group "${name}"`);
  }
  const identity = value.identity;
  if (!identity || typeof identity !== 'object' || Array.isArray(identity)) {
    fail('.identity must be an object { country, id }');
  }
  for (const key of Object.keys(identity)) {
    if (key !== 'country' && key !== 'id') fail(`.identity has an unknown key "${key}"`);
  }
  for (const key of ['country', 'id']) {
    if (typeof identity[key] !== 'string' || !identity[key].trim()) {
      fail(`.identity.${key} must be a non-empty string`);
    }
  }
  const rows = text('rows');
  const rowKey = text('rowKey');
  const evidence = value.evidence;
  if (
    !Array.isArray(evidence) ||
    evidence.length !== 2 ||
    evidence.some((f) => typeof f !== 'string' || !f.trim()) ||
    evidence[0] === evidence[1]
  ) {
    fail('.evidence must be two different non-empty field names');
  }
  if (evidence.includes(rowKey)) fail('.evidence must not include the rowKey field');
  return {
    driver,
    pathPattern,
    identity: { country: identity.country, id: identity.id },
    rows,
    rowKey,
    evidence: [...evidence],
  };
}

export function normalizeSeedShardFields(value) {
  if (value == null) return null;
  const fail = (why) => {
    throw new Error(`coord-config: seedShardFields ${why}`);
  };
  if (typeof value !== 'object' || Array.isArray(value)) fail('must be an object or null');
  const why = (v, where) => {
    if (typeof v !== 'string' || !v.trim()) fail(`${where} needs a non-empty "why"`);
    return v;
  };
  const rawBk = value.bookkeeping ?? {};
  if (typeof rawBk !== 'object' || Array.isArray(rawBk)) fail('.bookkeeping must be an object');
  const bookkeeping = {};
  for (const [field, spec] of Object.entries(rawBk)) {
    if (!SEED_FIELD_RX.test(field)) fail(`.bookkeeping has a bad field name "${field}"`);
    if (!spec || typeof spec !== 'object' || !SEED_SHARD_BOOKKEEPING_MERGES.includes(spec.merge))
      fail(
        `.bookkeeping.${field}.merge must be one of ${SEED_SHARD_BOOKKEEPING_MERGES.join(', ')}`,
      );
    bookkeeping[field] = Object.freeze({
      merge: spec.merge,
      why: why(spec.why, `.bookkeeping.${field}`),
    });
  }
  const rawGroups = value.groups ?? [];
  if (!Array.isArray(rawGroups)) fail('.groups must be an array');
  const seen = new Map();
  const names = new Set();
  const groups = rawGroups.map((g, i) => {
    if (!g || typeof g !== 'object' || Array.isArray(g)) fail(`.groups[${i}] must be an object`);
    if (typeof g.name !== 'string' || !SEED_FIELD_RX.test(g.name) || names.has(g.name))
      fail(`.groups[${i}].name must be a unique identifier`);
    names.add(g.name);
    if (!Array.isArray(g.fields) || g.fields.length < 2)
      fail(`.groups[${i}] (${g.name}) needs at least two fields`);
    for (const f of g.fields) {
      if (typeof f !== 'string' || !SEED_FIELD_RX.test(f))
        fail(`.groups[${i}] (${g.name}) has a bad field name`);
      if (Object.hasOwn(bookkeeping, f))
        fail(`field "${f}" is both bookkeeping and in group ${g.name}`);
      if (seen.has(f)) fail(`field "${f}" is in two groups (${seen.get(f)}, ${g.name})`);
      seen.set(f, g.name);
    }
    return Object.freeze({
      name: g.name,
      fields: Object.freeze([...g.fields]),
      why: why(g.why, `.groups[${i}] (${g.name})`),
    });
  });
  return Object.freeze({
    bookkeeping: Object.freeze(bookkeeping),
    groups: Object.freeze(groups),
  });
}

function normalizeOperatorSpendCeilingUsd(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? value
    : DEFAULT_OPERATOR_SPEND_CEILING_USD;
}

// gitPatEnvVar / codexAuthEnvVar: same soft-degrade posture as operatorSpendCeilingUsd — a
// missing/malformed value degrades to the generic default rather than throwing, because a typo
// here must never turn into a hard refusal on an unrelated coord command's startup.
//
// plan 3958 review (key jlfzz7): both names are interpolated into POSIX shell syntax as-is
// downstream — ensure-coord-reroute.mjs's credentialHelperFor builds `echo "password=$${patEnvVar}"`
// — so a value that is not a valid shell/env identifier (e.g. "MY-PAT") would have the shell
// expand only its "$MY" prefix and silently feed the WRONG credential rather than fail loud. A
// config value shaped like that must never reach the interpolation site at all, so it is
// validated HERE, at load, against the POSIX env-var-name grammar (`^[A-Za-z_][A-Za-z0-9_]*$`),
// with the SAME degrade-to-default-and-warn posture every other malformed value on this key
// already has — never a hard throw, so a typo here still cannot refuse an unrelated coord
// command's startup.
const ENV_VAR_NAME_RX = /^[A-Za-z_][A-Za-z0-9_]*$/;

function normalizeEnvVarName(value, fallback, key) {
  if (typeof value !== 'string' || !value.trim()) return fallback;
  const trimmed = value.trim();
  if (!ENV_VAR_NAME_RX.test(trimmed)) {
    console.warn(
      `coord-config: ${key} ${JSON.stringify(trimmed)} is not a valid environment-variable name ` +
        `(must match ${ENV_VAR_NAME_RX}) — falling back to ${JSON.stringify(fallback)}`,
    );
    return fallback;
  }
  return trimmed;
}

// cloudEnvFile: same soft-degrade posture as gitPatEnvVar above — a missing, blank or non-string
// value falls back to the generic default rather than throwing, so a typo cannot refuse an
// unrelated coord command's startup. Backslashes are folded to "/" (a Windows-typed path) and
// surrounding whitespace is trimmed; the path stays repo-relative (or absolute) as written.
function normalizeCloudEnvFile(value) {
  if (typeof value !== 'string' || !value.trim()) return DEFAULT_CLOUD_ENV_FILE;
  return value.trim().replace(/\\/g, '/');
}

// codexAccountEnvFile: null/absent = not configured; a non-blank string = the path; anything else
// is a config error (loud, never read as "no switch").
function normalizeCodexAccountEnvFile(value) {
  if (value == null) return DEFAULT_CODEX_ACCOUNT_ENV_FILE;
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(
      'coord-config: codexAccountEnvFile must be null or a non-empty path string ' +
        `(got ${JSON.stringify(value)})`,
    );
  }
  return value.trim().replace(/\\/g, '/');
}

function normalizeCodexCloudAccount(value) {
  if (value == null) return DEFAULT_CODEX_CLOUD_ACCOUNT;
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error('coord-config: codexCloudAccount must be null or a non-empty account name');
  }
  return value.trim();
}

function normalizeMutationBanner(raw) {
  const merged = { ...DEFAULT_MUTATION_BANNER, ...(raw || {}) };
  if (typeof merged.label !== 'string' || !merged.label.trim()) {
    throw new Error('coord-config: mutationBanner.label must be a non-empty string');
  }
  if (typeof merged.flag !== 'string' || !merged.flag.trim()) {
    throw new Error('coord-config: mutationBanner.flag must be a non-empty string');
  }
  return { label: merged.label, flag: merged.flag };
}

// plan 3961 T2 review (key 3dc8da): recognizes an absolute filesystem path across BOTH path
// flavors a `worktreeMemoryReclaimScript` value could legitimately name — POSIX ("/foo/bar"),
// Windows drive-rooted ("C:\foo" / "C:/foo"), or Windows UNC ("\\host\share"). Deliberately NOT
// node:path's platform-default `isAbsolute`: that classifies a Windows-style string differently
// depending on which OS is running the VALIDATOR, not which OS the string targets — this
// coord.config.json key is committed and read on Windows and Linux alike (platform-symbol axis,
// see this repo's CLAUDE.md), so the same config value must validate identically everywhere.
function isAbsoluteLikePath(p) {
  return /^\//.test(p) || /^[A-Za-z]:[\\/]/.test(p) || /^\\\\/.test(p);
}

function normalizeLand(raw) {
  // plan 3961 T2 review (key ed6e7d): `{ ...DEFAULT_LAND, ...(raw || {}) }` below silently
  // accepts a non-object `land` value — spreading a string's own enumerable keys (its numeric
  // indices) or an array's (none) is never the intended shape, so `land: "oops"` or `land: []`
  // used to fall back to every default (worldClaimFields: [] included) with no error, silently
  // disabling the conclusion-review gate. null/undefined mean "use every default" and pass.
  if (raw !== undefined && raw !== null && (typeof raw !== 'object' || Array.isArray(raw))) {
    throw new Error(
      `coord-config: land must be an object (got ${Array.isArray(raw) ? 'an array' : typeof raw})`,
    );
  }
  // plan 3961 T2.7a: land.gateRoster is no longer a config key at all (and since plan 5282 a land
  // runs no test gate, so there is no roster to configure). A config that still
  // sets it is refused rather than silently ignored: before this change a wrong or stale
  // land.gateRoster quietly changed which gate names the once-per-land proof recognized, so a
  // key this validator now drops without a word would fail in exactly that same silent way.
  if (raw && Object.prototype.hasOwnProperty.call(raw, 'gateRoster')) {
    throw new Error(
      'coord-config: land.gateRoster is no longer a config key (plan 3961 T2.7a) — the once-per-' +
        'land gate roster is derived from the registered preflight-stage prepGates instead of ' +
        'being configured. Delete land.gateRoster from coord.config.json.',
    );
  }
  const merged = { ...DEFAULT_LAND, ...(raw || {}) };
  const {
    localTimeoutSeconds,
    worldClaimFields,
    specReviewGatedFields,
    coordinationOnlyPathPrefixes,
    overlapIgnorePaths,
    overlapDataRoots,
    copyRefresh,
    worktreeMemoryReclaimScript,
    buildCommand,
  } = merged;
  if (!Number.isSafeInteger(localTimeoutSeconds) || localTimeoutSeconds <= 0) {
    throw new Error('coord-config: land.localTimeoutSeconds must be a positive integer (seconds)');
  }
  // Shared by worldClaimFields and specReviewGatedFields (plan 4071 D3): both are exact,
  // deduplicated field-name lists a downstream `content.includes(field)` / `prev[field]`-style
  // read compares against verbatim, so a whitespace-padded entry must be refused rather than
  // silently trimmed (plan 3961 T2 review, key a71dfc) — it would otherwise read as a nonexistent
  // property on both sides and mask exactly the flip/overwrite each gate exists to catch.
  const normFieldNameList = (key, list) => {
    if (!Array.isArray(list)) {
      throw new Error(`coord-config: land.${key} must be an array of field names`);
    }
    const seen = new Set();
    for (const f of list) {
      if (typeof f !== 'string' || !f.trim()) {
        throw new Error(`coord-config: land.${key} has an empty/non-string entry`);
      }
      if (f !== f.trim()) {
        throw new Error(
          `coord-config: land.${key} has a whitespace-padded entry: ${JSON.stringify(f)}`,
        );
      }
      if (seen.has(f)) {
        throw new Error(`coord-config: land.${key} lists "${f}" more than once`);
      }
      seen.add(f);
    }
    return [...list];
  };
  normFieldNameList('worldClaimFields', worldClaimFields);
  normFieldNameList('specReviewGatedFields', specReviewGatedFields);
  if (!Array.isArray(coordinationOnlyPathPrefixes)) {
    throw new Error(
      'coord-config: land.coordinationOnlyPathPrefixes must be an array of path prefixes',
    );
  }
  const seenPrefixes = new Set();
  for (const p of coordinationOnlyPathPrefixes) {
    if (typeof p !== 'string' || !p.trim()) {
      throw new Error(
        'coord-config: land.coordinationOnlyPathPrefixes has an empty/non-string entry',
      );
    }
    if (seenPrefixes.has(p)) {
      throw new Error(
        `coord-config: land.coordinationOnlyPathPrefixes lists "${p}" more than once`,
      );
    }
    seenPrefixes.add(p);
  }
  if (!Array.isArray(overlapIgnorePaths)) {
    throw new Error('coord-config: land.overlapIgnorePaths must be an array of paths');
  }
  const seenIgnores = new Set();
  for (const p of overlapIgnorePaths) {
    if (typeof p !== 'string' || !p.trim()) {
      throw new Error('coord-config: land.overlapIgnorePaths has an empty/non-string entry');
    }
    if (seenIgnores.has(p)) {
      throw new Error(`coord-config: land.overlapIgnorePaths lists "${p}" more than once`);
    }
    if (p.startsWith('**/')) {
      const base = p.slice(3);
      if (!base || base.includes('/') || base.includes('*')) {
        throw new Error(
          `coord-config: land.overlapIgnorePaths entry "${p}" must be **/<basename> with a non-empty basename containing no "/" or "*"`,
        );
      }
    } else if (p.includes('*')) {
      // Only a leading `**/<basename>` is a pattern; any other `*` would silently match literally.
      throw new Error(
        `coord-config: land.overlapIgnorePaths entry "${p}" has a "*" outside a leading "**/<basename>" — only that pattern shape is supported`,
      );
    }
    seenIgnores.add(p);
  }
  if (!Array.isArray(overlapDataRoots)) {
    throw new Error('coord-config: land.overlapDataRoots must be an array of directory prefixes');
  }
  const seenDataRoots = new Set();
  for (const p of overlapDataRoots) {
    if (typeof p !== 'string' || !p.trim()) {
      throw new Error('coord-config: land.overlapDataRoots has an empty/non-string entry');
    }
    if (p.includes('*') || p.startsWith('/') || p.startsWith('./') || !p.endsWith('/')) {
      throw new Error(
        `coord-config: land.overlapDataRoots entry "${p}" must be a repo-relative directory prefix ending in "/" with no "*", leading "/" or "./"`,
      );
    }
    if (seenDataRoots.has(p)) {
      throw new Error(`coord-config: land.overlapDataRoots lists "${p}" more than once`);
    }
    seenDataRoots.add(p);
  }
  if (
    worktreeMemoryReclaimScript !== null &&
    (typeof worktreeMemoryReclaimScript !== 'string' || !worktreeMemoryReclaimScript.trim())
  ) {
    throw new Error(
      'coord-config: land.worktreeMemoryReclaimScript must be null or a non-empty string',
    );
  }
  // plan 3961 T2 review (key 3dc8da): the shape check above accepted ANY non-empty string. The
  // spine (done-worktree.mjs's teardown step 2) expands only a leading "~/" and otherwise passes
  // the value straight to PowerShell's `-File` argument, so a bare relative path — traversing
  // ("../../outside.ps1") or not ("scripts/reclaim.ps1") — resolves against whatever directory dangling-ok: illustrative non-existent path for this validation edge case
  // happens to be the process cwd at teardown time: an implicit, unreviewable target. Constrain
  // to the three explicit forms the spine actually knows how to resolve unambiguously.
  if (
    worktreeMemoryReclaimScript !== null &&
    !worktreeMemoryReclaimScript.startsWith('~/') &&
    !isAbsoluteLikePath(worktreeMemoryReclaimScript)
  ) {
    throw new Error(
      'coord-config: land.worktreeMemoryReclaimScript must be null, an absolute path, or a ' +
        `"~/"-prefixed path — got ${JSON.stringify(worktreeMemoryReclaimScript)}`,
    );
  }
  // plan 3961 review fix: land.buildCommand carries the WHOLE invocation ({ command, args }),
  // never just a package name — a project that builds with something other than pnpm must be
  // expressible. null (the core default) means this project has no build gate; the shape check
  // below is malformed-value refusal, mirroring worktreeMemoryReclaimScript's own null-or-refuse
  // contract just above.
  if (buildCommand !== null) {
    if (typeof buildCommand !== 'object' || Array.isArray(buildCommand)) {
      throw new Error(
        'coord-config: land.buildCommand must be null or an object of shape ' +
          `{ command, args } — got ${Array.isArray(buildCommand) ? 'an array' : typeof buildCommand}`,
      );
    }
    if (typeof buildCommand.command !== 'string' || !buildCommand.command.trim()) {
      throw new Error('coord-config: land.buildCommand.command must be a non-empty string');
    }
    if (!Array.isArray(buildCommand.args) || buildCommand.args.some((a) => typeof a !== 'string')) {
      throw new Error('coord-config: land.buildCommand.args must be an array of strings');
    }
  }
  return {
    localTimeoutSeconds,
    worldClaimFields: [...worldClaimFields],
    specReviewGatedFields: [...specReviewGatedFields],
    coordinationOnlyPathPrefixes: [...coordinationOnlyPathPrefixes],
    overlapIgnorePaths: [...overlapIgnorePaths],
    overlapDataRoots: [...overlapDataRoots],
    copyRefresh: normalizeCopyRefresh(copyRefresh),
    worktreeMemoryReclaimScript,
    buildCommand:
      buildCommand === null
        ? null
        : { command: buildCommand.command, args: [...buildCommand.args] },
  };
}

// plan 4071 D1: allowlist core default `[]` means ALLOW ALL, not "reject everything" — the
// allowlist is a REJECTING gate, so the safe degrade direction for a config-less repo is
// not-restricting. evidenceGated core default `[]`: gates no category behind a heavy-model
// specReview evidence marker. Shape/type only: non-empty strings, no duplicates within each list
// (a duplicate would silently do nothing except mask a typo).
function normalizePlanCategories(raw) {
  if (raw === undefined || raw === null) return { allowlist: [], evidenceGated: [] };
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('coord-config: planCategories must be an object');
  }
  const merged = { ...DEFAULT_PLAN_CATEGORIES, ...raw };
  const normStringList = (key, list) => {
    if (!Array.isArray(list)) {
      throw new Error(`coord-config: planCategories.${key} must be an array of category names`);
    }
    const seen = new Set();
    return list.map((entry) => {
      if (typeof entry !== 'string' || !entry.trim()) {
        throw new Error(`coord-config: planCategories.${key} has an empty/non-string entry`);
      }
      if (seen.has(entry)) {
        throw new Error(`coord-config: planCategories.${key} lists "${entry}" more than once`);
      }
      seen.add(entry);
      return entry;
    });
  };
  return {
    allowlist: normStringList('allowlist', merged.allowlist),
    evidenceGated: normStringList('evidenceGated', merged.evidenceGated),
  };
}

// plan 4071 T2: countryTokenHints is an array of `{ token, code }` rows (JSON carries no Map
// literal) rather than the source Map directly; a wave-2 consumer rebuilds the Map from this
// array. stageTokens.category names WHICH category the stage-token lint applies to (`null` = the
// lint never fires); stageTokens.tokens is the vocabulary a matching plan's first slug token is
// checked against. Shape/type only — the actual lint logic stays with its wave-2/3 consumer.
function normalizePlanNaming(raw) {
  if (raw === undefined || raw === null) {
    return { countryTokenHints: [], stageTokens: { category: null, tokens: [] } };
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('coord-config: planNaming must be an object');
  }
  const merged = { ...DEFAULT_PLAN_NAMING, ...raw };
  if (!Array.isArray(merged.countryTokenHints)) {
    throw new Error('coord-config: planNaming.countryTokenHints must be an array of rows');
  }
  const seenTokens = new Set();
  const countryTokenHints = merged.countryTokenHints.map((row) => {
    if (!row || typeof row !== 'object' || Array.isArray(row)) {
      throw new Error('coord-config: planNaming.countryTokenHints has a non-object entry');
    }
    if (typeof row.token !== 'string' || !row.token.trim()) {
      throw new Error(
        'coord-config: a planNaming.countryTokenHints row is missing a non-empty "token"',
      );
    }
    if (typeof row.code !== 'string' || !row.code.trim()) {
      throw new Error(
        `coord-config: planNaming.countryTokenHints row "${row.token}" is missing a non-empty ` +
          '"code"',
      );
    }
    if (seenTokens.has(row.token)) {
      throw new Error(
        `coord-config: planNaming.countryTokenHints lists token "${row.token}" more than once`,
      );
    }
    seenTokens.add(row.token);
    return { token: row.token, code: row.code };
  });
  const rawStageTokens = merged.stageTokens;
  if (
    rawStageTokens === undefined ||
    rawStageTokens === null ||
    typeof rawStageTokens !== 'object' ||
    Array.isArray(rawStageTokens)
  ) {
    throw new Error('coord-config: planNaming.stageTokens must be an object');
  }
  const stageMerged = { ...DEFAULT_PLAN_NAMING.stageTokens, ...rawStageTokens };
  if (
    stageMerged.category !== null &&
    (typeof stageMerged.category !== 'string' || !stageMerged.category.trim())
  ) {
    throw new Error(
      'coord-config: planNaming.stageTokens.category must be null or a non-empty string',
    );
  }
  if (!Array.isArray(stageMerged.tokens)) {
    throw new Error('coord-config: planNaming.stageTokens.tokens must be an array of strings');
  }
  const tokens = stageMerged.tokens.map((t) => {
    if (typeof t !== 'string' || !t.trim()) {
      throw new Error('coord-config: planNaming.stageTokens.tokens has an empty/non-string entry');
    }
    return t;
  });
  return {
    countryTokenHints,
    stageTokens: { category: stageMerged.category, tokens },
  };
}

// plan 4392 D4: `smoke` must map each suite name to an array of non-empty repo-relative paths.
export function normalizeDirectTests(raw) {
  if (raw === undefined || raw === null) return { smoke: {} };
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('coord-config: directTests must be an object');
  }
  const rawSmoke = raw.smoke ?? {};
  if (typeof rawSmoke !== 'object' || Array.isArray(rawSmoke)) {
    throw new Error('coord-config: directTests.smoke must be an object keyed by suite name');
  }
  const smoke = {};
  for (const [suite, files] of Object.entries(rawSmoke)) {
    if (!suite.trim()) throw new Error('coord-config: directTests.smoke has an empty suite name');
    if (!Array.isArray(files)) {
      throw new Error(`coord-config: directTests.smoke["${suite}"] must be an array of paths`);
    }
    smoke[suite] = files.map((f) => {
      if (typeof f !== 'string' || !f.trim()) {
        throw new Error(
          `coord-config: directTests.smoke["${suite}"] has an empty/non-string entry`,
        );
      }
      return f.trim().replace(/\\/g, '/');
    });
  }
  return { smoke };
}

// lanes.order names WHICH of the named keys render, and in what order; archive/parked are
// always appended after, never listed in `order` themselves (mirrors STATUS_ORDER's own
// long-standing contract — see build-index-lib.mjs). Every folder name across the whole set
// (active + archive + parked) must be distinct: a duplicate would make two lanes
// indistinguishable to every path-prefix consumer built from PLAN_FOLDER_ALT.
function normalizeLanes(raw) {
  const merged = { ...DEFAULT_LANES, ...(raw || {}) };
  const { order, archive, parked, ...folders } = merged;
  if (!Array.isArray(order) || order.length === 0) {
    throw new Error('coord-config: lanes.order must be a non-empty array of lane keys');
  }
  const seenKeys = new Set();
  for (const key of order) {
    if (typeof key !== 'string' || !key.trim()) {
      throw new Error('coord-config: lanes.order has an empty/non-string entry');
    }
    if (seenKeys.has(key)) {
      throw new Error(`coord-config: lanes.order lists "${key}" more than once`);
    }
    seenKeys.add(key);
    if (typeof folders[key] !== 'string' || !folders[key].trim()) {
      throw new Error(
        `coord-config: lanes.order names "${key}", but lanes.${key} is missing/empty`,
      );
    }
  }
  if (typeof archive !== 'string' || !archive.trim()) {
    throw new Error('coord-config: lanes.archive must be a non-empty string');
  }
  if (typeof parked !== 'string' || !parked.trim()) {
    throw new Error('coord-config: lanes.parked must be a non-empty string');
  }
  // Every ROLE folder must be a non-empty string, whether or not `order` names it (cluster-6
  // review fix): a role omitted from `order` (e.g. a config that renders a shorter active list
  // but keeps waitingGrill as a real folder consumers still cross-reference by role) is still a
  // real folder every per-lane named constant (WAITING_GRILL_FOLDER, …) resolves to, so it must
  // be validated exactly like an in-`order` one — an empty/missing value there used to pass
  // normalizeLanes silently and only blow up later at whatever call site first dereferenced it.
  for (const key of Object.keys(folders)) {
    if (typeof folders[key] !== 'string' || !folders[key].trim()) {
      throw new Error(`coord-config: lanes.${key} must be a non-empty string`);
    }
  }
  const statusOrder = order.map((key) => folders[key]);
  // Duplicate check spans EVERY role folder (not just the ones `order` renders) plus
  // archive/parked — a lane left OUT of `order` used to be invisible to this check, so it could
  // silently collide with an active folder's name and become indistinguishable to every
  // path-prefix consumer built from PLAN_FOLDER_ALT / the per-lane named constants (cluster-6
  // review fix: "reject duplicate role folders too").
  const allFolders = [...Object.values(folders), archive, parked];
  const dupes = allFolders.filter((f, i) => allFolders.indexOf(f) !== i);
  if (dupes.length) {
    throw new Error(
      `coord-config: lanes has duplicate folder name(s): ${[...new Set(dupes)].join(', ')}`,
    );
  }
  return { ...folders, order: [...order], archive, parked, statusOrder };
}

// The legacy root-scattered coordination layout (config-less repos + pre-857
// vetapp): the three loose root .md files, a root-level handoff/sessions/ dir, and
// the older docs/handoffs/ archive home. derivePaths(null) returns exactly this, so
// any repo without `handoffDir` keeps its current behavior byte-for-byte.
export const LEGACY_PATHS = {
  handoffDir: null,
  boardFile: 'handoff-board.md',
  queueFile: 'landing-queue.md',
  rollingHandoffFile: 'handoff.md',
  sessionsDir: 'handoff/sessions',
  archiveDir: 'docs/handoffs',
};

/**
 * Pure: the five coordination file/dir paths, keyed off an optional `handoffDir`.
 * Plan 857 centralizes EVERY handoff path literal here so the move to one tree is a
 * one-line config flip rather than a ~30-consumer grep-and-replace.
 *   - handoffDir set (vetapp post-857: "docs/handoff") => one tree, out of repo root.
 *   - null => the legacy root-scattered literals above (config-less + sibling repos).
 * Paths are repo-root-RELATIVE and POSIX-separated (git pathspecs / commit grep).
 */
export function derivePaths(handoffDir) {
  if (!handoffDir) return { ...LEGACY_PATHS };
  const d = String(handoffDir)
    .replace(/[/\\]+$/, '')
    .replace(/\\/g, '/');
  return {
    handoffDir: d,
    boardFile: `${d}/board.md`,
    // plan 3973: the MASTER-side file. Since the cut-over it is a one-line tombstone; the live
    // queue document is on the coord ref refs/heads/coord/landing-queue (landing-queue-ref.mjs).
    queueFile: `${d}/landing-queue.md`,
    rollingHandoffFile: `${d}/current.md`,
    sessionsDir: `${d}/sessions`,
    archiveDir: `${d}/archive`,
  };
}

/** Pure: normalize a raw parsed config (or null) into the full profile + derived seedLane + paths. */
export function normalizeConfig(raw) {
  // A malformed top-level shape (an array, a string, a number, `false`) used to be silently
  // accepted here — `{ ...DEFAULTS, ...raw }` spreads a non-object into nothing (an array
  // spreads its INDICES as keys, e.g. `{0: 'x'}`, silently keeping every real default) rather
  // than throwing, so a coord.config.json authored as `[]` or `"oops"` read as "no overrides"
  // instead of the authoring mistake it is (cluster-6 review fix). `null`/`undefined` stay the
  // documented "no config" sentinel (loadCoordConfig's absent-file case and every existing
  // `normalizeConfig(null)` caller), so only a non-null, non-plain-object value is refused.
  if (raw != null && (typeof raw !== 'object' || Array.isArray(raw))) {
    throw new Error(
      `coord-config: coord.config.json must be a JSON object at the top level — got ${
        Array.isArray(raw) ? 'an array' : typeof raw
      }`,
    );
  }
  // Plan 5740 retired plan 5361's `plugins` refusal: a stray `plugins` key is now ignored like any
  // other unknown top-level key (the land's one plugin seam is scripts/project/land-plugin.mjs).
  const merged = { ...DEFAULTS, ...(raw || {}) };
  if (!VALID_LAYOUTS.has(merged.handoffLayout)) {
    throw new Error(
      `coord-config: invalid handoffLayout "${merged.handoffLayout}" (expected: sessions | single)`,
    );
  }
  const seedLaneFile = merged.seedLaneFile ?? null;
  // Normalize to POSIX + no trailing slash (matched against git diff paths). A defined-but-
  // empty value is a config ERROR, not "no shard dir": silently collapsing "" to null would
  // drop shard-only diffs out of the seed lane and skip the LANDING mark entirely (plan-1300
  // review finding 4) — fail loudly instead.
  if (merged.seedShardDir != null && !String(merged.seedShardDir).trim()) {
    throw new Error(
      'coord-config: seedShardDir is set but empty — either point it at the shard tree ' +
        '(e.g. "data/records") or omit the key entirely',
    );
  }
  const seedShardDir = merged.seedShardDir
    ? String(merged.seedShardDir).replace(/\\/g, '/').replace(/\/+$/, '')
    : null;
  // Plan 1867: same loud-fail posture as seedShardDir — a malformed/empty entry
  // would silently drop derived-data diffs out of the mutex scope, exactly the
  // class this config exists to close.
  const normList = (key, stripTrailingSlash) => {
    const raw = merged[key] ?? [];
    if (!Array.isArray(raw))
      throw new Error(`coord-config: ${key} must be an array of repo-relative paths`);
    return raw.map((entry) => {
      if (typeof entry !== 'string' || !entry.trim())
        throw new Error(`coord-config: ${key} has an empty/non-string entry — remove or fix it`);
      const posix = entry.replace(/\\/g, '/');
      return stripTrailingSlash ? posix.replace(/\/+$/, '') : posix;
    });
  };
  // Review round 3 (4071, key 30957d): localHostDenylist's own type check below, kept
  // deliberately separate from normList above rather than routed through it — normList's
  // single combined check (`typeof entry !== 'string' || !entry.trim()`) throws the SAME
  // message for a non-string entry and a blank string, but localHostDenylist must treat those
  // two cases differently (a blank string is harmless paste noise and is silently dropped,
  // per the comment on `rawLocalHostDenylist` below; only a genuinely non-string element is a
  // config-authoring bug). Splitting normList's own check to share this one would change its
  // error TEXT for every existing normList consumer (derivedShardDirs, derivedGlobalFiles,
  // jobOutputPrefixes, externalTreePrefixes, coordCheckoutExcludedTopLevel,
  // planWorktreeExcludedPaths, reviewDiffExcludes) for no reason those
  // keys need — so this stays its own small, single-purpose check instead.
  const assertStringEntries = (key, raw) => {
    for (const entry of raw) {
      if (typeof entry !== 'string')
        throw new Error(
          `coord-config: ${key} has a non-string entry (${JSON.stringify(entry)}) — remove or fix it`,
        );
    }
  };
  const derivedShardDirs = normList('derivedShardDirs', true);
  const derivedGlobalFiles = normList('derivedGlobalFiles', false);
  // jobOutputPrefixes / externalTreePrefixes are matched with a leading-anchor regex / startsWith
  // against a full relative path — NEVER strip the trailing slash (plan 3962 P1): stripping it
  // would let "backend/data/job-output" match a sibling like "backend/data/job-output-x/" that
  // the trailing "/" was there specifically to exclude.
  const jobOutputPrefixes = normList('jobOutputPrefixes', false);
  const externalTreePrefixes = normList('externalTreePrefixes', false);
  const mainCheckoutConfigPaths = normList('mainCheckoutConfigPaths', false);
  const appendOnlyLedgers = normList('appendOnlyLedgers', false);
  const dataDependencyMap = normalizeDataDependencyMap(merged.dataDependencyMap);
  const paths = derivePaths(merged.handoffDir);
  const deployServices = normalizeDeployServices(merged.deployServices);
  const cloudRepos = normalizeCloudRepos(merged.cloudRepos);
  const sharedSurfaces = normalizeSharedSurfaces(merged.sharedSurfaces);
  const wikiSubjectPatterns = normalizeWikiSubjectPatterns(merged.wikiSubjectPatterns);
  const shardIdPattern = normalizeShardIdPattern(merged.shardIdPattern);
  const scopeMaxKeys = normalizeScopeMaxKeys(merged.scopeMaxKeys);
  const operatorSpendCeilingUsd = normalizeOperatorSpendCeilingUsd(merged.operatorSpendCeilingUsd);
  const operatorLaneJudge = normalizeOperatorLaneJudge(merged.operatorLaneJudge);
  const paidAiKey = normalizePaidAiKey(merged.paidAiKey);
  const mutationBanner = normalizeMutationBanner(merged.mutationBanner);
  const lanes = normalizeLanes(merged.lanes);
  const land = normalizeLand(merged.land);
  // plan 4071: simple repo-relative-path/token lists, same normList shape as
  // derivedShardDirs/derivedGlobalFiles/jobOutputPrefixes/externalTreePrefixes above.
  // coordCheckoutExcludedTopLevel/planWorktreeExcludedPaths/reviewDiffExcludes name directory-ish
  // paths (trailing slash stripped, like derivedShardDirs);
  // localHostDenylist is matched by exact string and must NOT have a trailing slash
  // stripped (same reasoning as jobOutputPrefixes/externalTreePrefixes above — a stripped
  // "backend/" would prefix-match a sibling "backend-x/" it was meant to exclude).
  const coordCheckoutExcludedTopLevel = normList('coordCheckoutExcludedTopLevel', true);
  const planWorktreeExcludedPaths = normList('planWorktreeExcludedPaths', true);
  const reviewDiffExcludes = normList('reviewDiffExcludes', true);
  // localHostDenylist is a HOSTNAME list, not a path list, so it is normalized here
  // BESPOKE rather than through the shared `normList` above (plan 4071 review round 2, key
  // 94827c): normList's loud-fail-on-empty posture is right for a path/exclude list (a
  // silently-dropped scope entry hides real diff), but a stray blank entry in a hostname
  // denylist is just paste noise — dropping it after trimming is strictly SAFER than
  // throwing, and the alternative (keeping the untrimmed value) is what let a padded entry
  // like `" BUILD-HOST-01"` silently never match the guard it exists to trip. Case is
  // normalized to uppercase too (unlike normList's path-preserving siblings above) — see
  // the DEFAULT_LOCAL_HOST_DENYLIST header comment for why a hostname list normalizes case.
  // cloud-checkout-preflight.mjs's own independent parse of this same key applies the
  // identical trim-then-uppercase-then-drop-empty treatment so the two readers cannot
  // disagree about which hosts are denylisted.
  const rawLocalHostDenylist = merged.localHostDenylist ?? [];
  if (!Array.isArray(rawLocalHostDenylist))
    throw new Error('coord-config: localHostDenylist must be an array of hostnames');
  // Review round 3 (4071, key 30957d): a non-string entry (e.g. `[123]`) used to be silently
  // FILTERED OUT here rather than rejected, so a malformed config like that collapsed to `[]`
  // — exactly the class of failure assertStringEntries (defined above, next to normList)
  // exists to close. Routed through that shared helper rather than a second hand-rolled type
  // check, so this key's non-string-entry error can never drift out of sync with normList's.
  // A blank/whitespace-only entry still degrades silently to a drop after trimming (paste
  // noise, not a type error) — that divergence from normList's own blank handling is
  // intentional, see assertStringEntries's comment.
  assertStringEntries('localHostDenylist', rawLocalHostDenylist);
  const localHostDenylist = rawLocalHostDenylist
    .map((h) => h.trim().toUpperCase())
    .filter((h) => h !== '');
  const planCategories = normalizePlanCategories(merged.planCategories);
  const planNaming = normalizePlanNaming(merged.planNaming);
  const directTests = normalizeDirectTests(merged.directTests);

  const gitPatEnvVar = normalizeEnvVarName(
    merged.gitPatEnvVar,
    DEFAULT_GIT_PAT_ENV_VAR,
    'gitPatEnvVar',
  );
  const codexAuthEnvVar = normalizeEnvVarName(
    merged.codexAuthEnvVar,
    DEFAULT_CODEX_AUTH_ENV_VAR,
    'codexAuthEnvVar',
  );
  const cloudEnvFile = normalizeCloudEnvFile(merged.cloudEnvFile);
  return {
    seedLaneFile,
    seedShardDir,
    derivedShardDirs,
    derivedGlobalFiles,
    jobOutputPrefixes,
    mainCheckoutConfigPaths,
    appendOnlyLedgers,
    externalTreePrefixes,
    dataDependencyMap,
    cloudRepos,
    sharedSurfaces,
    wikiSubjectPatterns,
    handoffLayout: merged.handoffLayout,
    deployServices,
    shardIdPattern,
    scopeMaxKeys,
    operatorSpendCeilingUsd,
    requireEpicKey: merged.requireEpicKey === true,
    requireWhySection: merged.requireWhySection === true,
    operatorLaneJudge,
    paidAiKey,
    seedShardFields: normalizeSeedShardFields(merged.seedShardFields),
    mutationBanner,
    lanes,
    land,
    prePush: raw?.prePush === undefined ? null : validatePrePushConfig(merged.prePush),
    coordCheckoutExcludedTopLevel,
    planWorktreeExcludedPaths,
    reviewDiffExcludes,
    localHostDenylist,
    planCategories,
    planNaming,
    directTests,
    gitPatEnvVar,
    codexAuthEnvVar,
    cloudEnvFile,
    codexAccountEnvFile: normalizeCodexAccountEnvFile(merged.codexAccountEnvFile),
    codexCloudAccount: normalizeCodexCloudAccount(merged.codexCloudAccount),
    usageBroadcastStateDir: normalizeUsageBroadcastStateDir(merged.usageBroadcastStateDir),
    wikiRecordDir: normalizeNullablePath(merged.wikiRecordDir, 'wikiRecordDir'),
    worktreeExcludeBasenames: normalizeNullableTokenList(
      merged.worktreeExcludeBasenames,
      'worktreeExcludeBasenames',
    ),
    sweepCheckpointPattern: normalizeNullablePattern(
      merged.sweepCheckpointPattern,
      'sweepCheckpointPattern',
    ),
    wikiAliasDeny: normalizeNullableTokenList(merged.wikiAliasDeny, 'wikiAliasDeny'),
    bulkItemNouns: normalizeNullableTokenList(merged.bulkItemNouns, 'bulkItemNouns'),
    worktreeReplaceRulesModule: normalizeWorktreeReplaceRulesModule(
      merged.worktreeReplaceRulesModule,
    ),
    // Plan 1867 (xhigh review F3): the derived scope roots also constitute a lane —
    // seedScopeOf treats their diffs as lockable scope, so every seedLane consumer
    // (plan 🟥/🟩 banners, queue-drain's mutex sort, claim-plan) must agree, or a
    // derived-data-only repo's plans read 🟩 while their lands silently serialize.
    seedLane:
      seedLaneFile !== null ||
      seedShardDir !== null ||
      derivedShardDirs.length > 0 ||
      derivedGlobalFiles.length > 0,
    handoffDir: paths.handoffDir,
    paths,
  };
}

/** IO: read <repoRoot>/coord.config.json if present, else DEFAULTS. */
export function loadCoordConfig(repoRoot) {
  const p = join(repoRoot, 'coord.config.json');
  const raw = existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : null;
  const config = normalizeConfig(raw);
  const mapPath = join(repoRoot, 'scripts', 'coord', 'battery-test-map.json');
  if (existsSync(mapPath)) {
    try {
      const map = loadBatteryTestMap(join(repoRoot, 'scripts'));
      config.dataDependencyMap = {
        ...(map.dataDependencies ?? {}),
        ...config.dataDependencyMap,
      };
    } catch (e) {
      // A test-selection declaration must not break unrelated coordination callers.
      config.batteryTestMapError = e.message;
    }
  }
  return config;
}

// Plan 2502: doAcquire's Gate 2 resolves the plan body fresh against origin/master (plan
// 2395's resolvePlanAtOrigin/readAtOrigin) but used to read coord.config.json off repoRoot's
// own possibly-stale working tree — a seedLane flip landing in the gap between the two reads
// could feed checkStubClaimGate a config value from a different moment than the plan body it's
// gating. loadCoordConfigAtOrigin pins the config read to the SAME sha the caller already
// resolved for the plan-file read, so both inputs come from one immutable point in history.
// `git show <sha>:<path>` fails with one of these two message shapes (and only these) when the
// path is genuinely absent from the tree at that sha — "does not exist in" when the path is
// absent everywhere, "exists on disk, but not in" when an untracked/uncommitted local copy is
// present but the pinned sha predates it. Every OTHER git-show failure (a transient spawn
// hiccup, repo corruption, an invalid sha) has a different message. Falling back to a local
// read on ANY error would swallow a real failure identically to a legitimate "not committed
// yet", quietly reintroducing the stale-read bug this function exists to close (sonnet-review
// finding, plan 2502) — so only the two absence shapes fall back; anything else propagates.
const PATH_ABSENT_AT_SHA_RX = /fatal: path '.*' (does not exist in|exists on disk, but not in)/;

/**
 * IO: read coord.config.json fresh from origin/master AT the given sha, via the same
 * `git show <sha>:<path>` shape resolvePlanAtOrigin/readAtOrigin use. Falls back to
 * loadCoordConfig(repoRoot)'s normal local read when sha is not available (the caller's own
 * origin resolution failed — no sha to pin against) or when coord.config.json doesn't exist
 * at that sha (a repo that hadn't committed the file yet at that point in history). Any OTHER
 * git-show failure, or malformed JSON content actually present at the sha, propagates rather
 * than silently falling back — mirrors loadCoordConfig's own fail-loud parse, and avoids
 * masking a real failure as a stale-but-harmless local read.
 */
export function loadCoordConfigAtOrigin(repoRoot, sha) {
  if (!sha) return loadCoordConfig(repoRoot);
  let content;
  try {
    content = git(repoRoot, ['show', `${sha}:coord.config.json`], {
      stdio: ['ignore', 'pipe', 'pipe'],
    }); // stderr captured into err.message, never leaked to the CLI
  } catch (err) {
    if (PATH_ABSENT_AT_SHA_RX.test(err.message || '')) return loadCoordConfig(repoRoot);
    throw err;
  }
  return normalizeConfig(JSON.parse(content));
}

/**
 * IO: plan 5729 — the STRICT twin of loadCoordConfigAtOrigin, for the land's policy read. The land
 * reads its policy only at the master tip it fetched; a fallback to the local working tree would
 * re-open the MAIN-lag this read exists to close. So a missing sha, a path absent at the sha, any
 * git-show failure and malformed JSON all THROW (the land turns that into one typed refusal).
 * The lenient reader above keeps its contract for claim-plan and landing-queue.
 */
export function loadCoordConfigAtOriginStrict(repoRoot, sha) {
  if (!sha) throw new Error('loadCoordConfigAtOriginStrict: no sha to read the policy at');
  let content;
  try {
    content = git(repoRoot, ['show', `${sha}:coord.config.json`], {
      stdio: ['ignore', 'pipe', 'pipe'],
    }); // stderr captured into err.message, never leaked to the CLI
  } catch (err) {
    if (PATH_ABSENT_AT_SHA_RX.test(err.message || ''))
      throw new Error(`coord.config.json is absent at ${sha}`, { cause: err });
    throw err;
  }
  return normalizeConfig(JSON.parse(content));
}

// --- CLAUDE_CONFIG_DIR resolution (plan 1643) --------------------------------
// The single seam for "which .claude config dir applies here" — orchestrator-budget.mjs,
// orchestrator-usage-refresh.mjs, orchestrate-dryrun.mjs, and claim-plan.mjs each used to
// hand-roll this decision independently; a future change to the fallback/candidate shape
// had to be hand-applied in four places with silent drift risk. Consume this instead.

/**
 * IO (reads env, not fs): ordered candidate config-dir paths, most-specific first —
 * $CLAUDE_CONFIG_DIR when set, then the ~/.claude fallback. claim-plan.mjs's doctrine-path
 * resolver probes these with existsSync (several config dirs may exist on one machine, one
 * per account, each chaining its own skills/ junction); most callers just want the
 * first entry, which is what resolveConfigDir() returns.
 */
export function configDirCandidates() {
  const candidates = [];
  if (process.env.CLAUDE_CONFIG_DIR) candidates.push(process.env.CLAUDE_CONFIG_DIR);
  candidates.push(join(homedir(), '.claude'));
  return candidates;
}

/** IO (reads env): the resolved config dir — $CLAUDE_CONFIG_DIR if set, else ~/.claude. */
export function resolveConfigDir() {
  return configDirCandidates()[0];
}

// plan 4499: one loader for declared battery and gate data inputs.
export const BATTERY_TEST_MAP_REL = 'coord/battery-test-map.json';
const MAP_TEST_RX = /^scripts\/(?:[A-Za-z0-9._-]+\/)*[A-Za-z0-9._-]+\.test\.mjs$/;
const isStringArray = (v) => Array.isArray(v) && v.every((s) => typeof s === 'string' && s);
const SAFE_PATH_RX = /^[A-Za-z0-9._\-/[\]]+$/;
export function validateBatteryTestMap(map) {
  if (!map || typeof map !== 'object' || Array.isArray(map))
    throw new Error('battery-test-map: top level must be an object');
  const groups = map.groups ?? {};
  if (typeof groups !== 'object' || Array.isArray(groups))
    throw new Error('battery-test-map: "groups" must be an object');
  for (const [name, g] of Object.entries(groups)) {
    if (!g || !isStringArray(g.tests) || g.tests.length === 0)
      throw new Error(`battery-test-map: group "${name}" needs a non-empty "tests" list`);
    for (const t of g.tests)
      if (!MAP_TEST_RX.test(t))
        throw new Error(`battery-test-map: group "${name}" names a non-test path ${t}`);
  }
  if (!map.paths || typeof map.paths !== 'object' || Array.isArray(map.paths))
    throw new Error('battery-test-map: "paths" must be an object');
  for (const [key, e] of Object.entries(map.paths)) {
    if (!key || key.startsWith('/') || key.includes('..') || !SAFE_PATH_RX.test(key))
      throw new Error(`battery-test-map: path key ${JSON.stringify(key)} is not repo-relative`);
    if (!e || typeof e !== 'object') throw new Error(`battery-test-map: entry "${key}" is empty`);
    if (typeof e.why !== 'string' || !e.why.trim())
      throw new Error(`battery-test-map: entry "${key}" needs a "why" naming its evidence`);
    for (const field of ['tests', 'groups', 'viaModules'])
      if (e[field] !== undefined && !isStringArray(e[field]))
        throw new Error(`battery-test-map: entry "${key}".${field} must be a list of strings`);
    const n = (e.tests?.length ?? 0) + (e.groups?.length ?? 0) + (e.viaModules?.length ?? 0);
    if (n === 0) throw new Error(`battery-test-map: entry "${key}" selects nothing`);
    for (const t of e.tests ?? [])
      if (!MAP_TEST_RX.test(t))
        throw new Error(`battery-test-map: entry "${key}" names a non-test path ${t}`);
    for (const g of e.groups ?? [])
      if (!Object.hasOwn(groups, g))
        throw new Error(`battery-test-map: entry "${key}" names an unknown group "${g}"`);
    for (const m of e.viaModules ?? [])
      if (
        !/^scripts\/(?:[A-Za-z0-9._-]+\/)*[A-Za-z0-9._-]+\.mjs$/.test(m) ||
        m.endsWith('.test.mjs')
      )
        throw new Error(`battery-test-map: entry "${key}" viaModule ${m} is not a scripts/ module`);
  }
  const data = normalizeDataDependencyMap(map.dataDependencies ?? {});
  assertValidDataDependencyMap(data);
  for (const [test] of Object.entries(data)) {
    if (!MAP_TEST_RX.test(['scripts', test].join('/')))
      throw new Error(`battery-test-map: dataDependencies names a non-test path ${test}`);
  }
  return map;
}

// Read + parse + shape-check the map for the tree `scriptsDir` names — the SAME tree the test list
// and reader describe (cwd-relative `scripts` by default, like makeReadSource), so a copied tree
// reads its own copy. Throws on any trouble.
export function loadBatteryTestMap(scriptsDir, { readFile = readFileSync } = {}) {
  return validateBatteryTestMap(
    JSON.parse(readFile(join(scriptsDir, BATTERY_TEST_MAP_REL), 'utf8')),
  );
}

export function declaredDataPaths(map, tests = [], modules = []) {
  const out = new Set();
  for (const t of tests)
    for (const p of map.dataDependencies?.[t.replace(/^scripts\//, '')] ?? []) out.add(p);
  const selected = new Set(tests);
  const reached = new Set(modules);
  for (const [p, e] of Object.entries(map.paths)) {
    const targets = [...(e.tests ?? []), ...(e.groups ?? []).flatMap((g) => map.groups[g].tests)];
    if (targets.some((t) => selected.has(t)) || (e.viaModules ?? []).some((m) => reached.has(m)))
      out.add(p.endsWith('/') ? p + '**' : p);
  }
  return [...out];
}

export function assertValidDataDependencyMap(map) {
  for (const [test, globs] of Object.entries(map)) {
    for (const glob of globs) {
      const base = glob.endsWith('/**') ? glob.slice(0, -3) : glob;
      if (/[?\[\]{}]/.test(base) || base.includes('**'))
        throw new Error(`select-battery-tests: unsupported data dependency glob ${glob}`);
      if (glob.endsWith('/')) {
        throw new Error(
          `select-battery-tests: DATA_DEPENDENCY_MAP['${test}'] has a bare-prefix glob ` +
            `${JSON.stringify(glob)} — matchesDataGlob requires a ` +
            `'<dir>/**' form for recursive directory matching. Use ` +
            `${JSON.stringify(`${glob.slice(0, -1)}/**`)} instead.`,
        );
      }
    }
  }
}

/** Validate the complete table; no missing/empty-table fallback is safe for a push. */
export function validatePrePushConfig(raw) {
  const fail = (message) => {
    throw new Error(`prePush.steps: ${message}`);
  };
  if (
    !raw ||
    typeof raw !== 'object' ||
    Array.isArray(raw) ||
    !Array.isArray(raw.steps) ||
    !raw.steps.length
  )
    fail('requires a non-empty steps array');
  const names = new Set();
  const keys = new Set([
    'name',
    'mode',
    'argv',
    'publishArgv',
    'refs',
    'changed',
    'args',
    'remoteUrl',
    'refuseOn',
    'skipEnv',
    'owner',
  ]);
  const steps = raw.steps.map((row) => {
    if (!row || typeof row !== 'object' || Array.isArray(row)) fail('row must be an object');
    for (const key of Object.keys(row)) if (!keys.has(key)) fail(`unknown row key ${key}`);
    if (
      typeof row.name !== 'string' ||
      !/^[a-z0-9][a-z0-9-]*$/.test(row.name) ||
      names.has(row.name) ||
      row.name === 'guard-table'
    )
      fail('invalid, reserved or duplicate name');
    names.add(row.name);
    if (
      !['block', 'print'].includes(row.mode) ||
      !['any', 'master', 'worktree'].includes(row.refs) ||
      !['none', 'ranges', 'changed-stdin', 'refs-stdin'].includes(row.args) ||
      !['core', 'project'].includes(row.owner)
    )
      fail(`${row.name}: invalid mode, refs, args or owner`);
    if (
      !Array.isArray(row.argv) ||
      !row.argv.length ||
      row.argv.some((a) => typeof a !== 'string' || !a || /[\0\r\n]/.test(a))
    )
      fail(`${row.name}: argv must be a non-empty string array`);
    if (
      row.publishArgv !== undefined &&
      (!Array.isArray(row.publishArgv) ||
        !row.publishArgv.length ||
        row.publishArgv.some((a) => typeof a !== 'string' || !a || /[\0\r\n]/.test(a)))
    )
      fail(`${row.name}: publishArgv must be a non-empty string array`);
    if (row.changed !== undefined) {
      if (typeof row.changed !== 'string' || !row.changed)
        fail(`${row.name}: changed must be a regex string`);
      try {
        new RegExp(row.changed);
      } catch {
        fail(`${row.name}: invalid changed regex`);
      }
    }
    if (row.remoteUrl !== undefined && row.remoteUrl !== true)
      fail(`${row.name}: remoteUrl must be true`);
    if (
      row.skipEnv !== undefined &&
      (typeof row.skipEnv !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(row.skipEnv))
    )
      fail(`${row.name}: invalid skipEnv`);
    if (
      row.refuseOn !== undefined &&
      (!Array.isArray(row.refuseOn) ||
        !row.refuseOn.length ||
        row.refuseOn.some((n) => !Number.isInteger(n) || n < 1 || n > 255))
    )
      fail(`${row.name}: refuseOn must list nonzero exit codes`);
    return {
      ...row,
      argv: [...row.argv],
      ...(row.publishArgv ? { publishArgv: [...row.publishArgv] } : {}),
      ...(row.refuseOn ? { refuseOn: [...row.refuseOn] } : {}),
    };
  });
  return { steps };
}

/** Fail-closed IO seam for the future push runner; deliberately bypasses legacy defaults. */
export function loadPrePushConfig(repoRoot, configPath = join(repoRoot, 'coord.config.json')) {
  try {
    return {
      ok: true,
      ...validatePrePushConfig(JSON.parse(readFileSync(configPath, 'utf8')).prePush),
    };
  } catch (error) {
    return { ok: false, error: error.message };
  }
}
