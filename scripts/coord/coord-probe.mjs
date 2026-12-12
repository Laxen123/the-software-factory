#!/usr/bin/env node
import { gitSpawn } from './child-env.mjs';
// scripts/coord/coord-probe.mjs — per-run cloud-drain coordination probe, repointed at the LIVE
// branch-shaped namespace (plan 3812).
//
// WHY THIS MODULE EXISTS
// -----------------------
// Plan 3756 (2026-09-06, scripts/coord/coord-refs.mjs) moved every coordination ref off the
// retired `refs/claims/*` / `refs/coord/*` namespaces onto the branch-shaped
// `refs/heads/coord/*` namespace, because the cloud sandbox's mandatory proxy hard-403s the
// two retired namespaces AND 403s ref/branch DELETES by verb, whichever namespace they
// target (the measured probe table lives in coord-refs.mjs's own header). The five
// cloud-routine bodies (the project cloud-routine docs, rendered from
// the project cloud-routine prompt renderer) were never updated: they still probed the RETIRED
// namespace with a hand-built `refs/claims/zzz-probe-$RANDOM$RANDOM` string and a
// push-then-delete pair. So the probe failed BY CONSTRUCTION on every single firing after
// 3756 landed — it was pushing into exactly the namespace the proxy blocks — every drain
// paid the one-shot proxy-bypass retry and reported "403 then pass" as if it were expected
// weather, its cleanup delete added a SECOND guaranteed 403 (deletes are refused by verb),
// and the whole exercise proved nothing about whether the LIVE namespace actually works.
//
// This module is the fix: ONE place derives the probe refname (from coord-refs.mjs, the ONE
// authority for coordination ref names — CLAUDE.md § Coordination forbids a hand-built
// refname, and that ban is exactly what let the probe drift out of sync with 3756 in the
// first place), and the probe is CREATE-ONLY.
//
// WHY CREATE-ONLY, NO DELETE (the option plan 3812 chose)
// ---------------------------------------------------------
// The plan named two options: tombstone the probe ref the way `claim-plan.mjs release`
// tombstones a claim, or simply leave it for a sweep that owns deletes. Tombstoning is more
// machinery for no real benefit here — a probe ref carries no claim state for anything to
// misread as "held" (unlike a claim ref, nothing ever asks "is this probe ref held?"), so
// appending a tombstone commit would only add a second push — and a second point of proxy
// failure — to every single firing, for a guarantee nothing needs. Leaving the ref for a sweep
// is simpler and reuses the same "an environment whose pushes may delete owns the cleanup"
// reasoning that made claim RELEASE stop being a delete in the first place (coord-refs.mjs's
// own header, "HOW RELEASE WORKS NOW"). A probe ref, once created, therefore sits on origin as
// `refs/heads/coord/probes/zzz-<random>` until that sweep runs — that is expected, not litter.
//
// THE SWEEP THAT ACTUALLY REAPS THESE REFS. `node scripts/project/reap-dead-claims.mjs --gc-refs
// --apply` is the right command, but it does NOT reach a probe ref through the same code path
// as a released claim ref: `gcReleasedClaimRefs` (claim-plan.mjs) reads only `CLAIM_GLOB`
// (`refs/heads/coord/claims/*`) and additionally REQUIRES a tombstoned tip before it will
// touch a ref — a probe ref is in a different namespace and never carries a tombstone, so that
// function alone would never reap one (a review-round finding: this header used to claim it
// did, which was false by construction, and probe refs would have accumulated on origin
// forever). `--gc-refs` instead drives `gcProbeRefs` (claim-plan.mjs) as a SEPARATE sweep of
// `PROBE_GLOB` alongside the claims sweep — no tombstone requirement, since nothing ever reads
// a probe ref back, so any ref in the namespace is reap-eligible the moment the sweep sees it.
// Both sweeps run from the one `--gc-refs` invocation; see reap-dead-claims.mjs's own header.
// Its scheduled owner is the daily full-suite pass (docs/runbooks/cloud-routines/full-suite.md,
// STEP 0b item 23, plan 6155): with no owner before that, ~3,500 probe refs piled up by
// 2026-11-14.
//
// WHAT THIS GUARANTEES
// ---------------------
// A green run proves a push into the live coordination namespace, THROUGH `origin` (never a
// direct-URL bypass — a direct push would not prove the credential rewrite the drain just set
// up in § Git credential setup actually works), lands. It validates the credential config
// § Git credential setup step 2 installed (`node scripts/coord/ensure-coord-reroute.mjs`, plan
// 4394), deliberately WITHOUT `coord-git.mjs`'s push-time re-install — routing this probe through
// that self-healing seam would mask a failed step 2 instead of catching it, which is why the probe runs at step 3,
// right after step 2, to validate THAT config specifically.
//
// The real claim CAS and coord counter writes push through `coord-git.mjs`'s shared seam
// instead, which MAY additionally self-install its own proxy bypass — so a RED probe does not
// by itself prove claiming would fail (that is exactly why the routine retries once, after
// running the one-shot proxy bypass, before giving up). It does NOT prove a DELETE works — the
// proxy is known (coord-refs.mjs's measured table) to 403 deletes by verb regardless of
// namespace, and nothing this probe does exercises that path.
//
// WHAT ACTUALLY COVERS DELETE, SINCE THIS PROBE DELIBERATELY DOES NOT. Delete capability is
// established at PUSH TIME, programmatically, by `scripts/coord/ensure-coord-reroute.mjs`'s
// FULL-egress branch: whenever its fingerprint matches (the configured Git PAT set AND a direct-https
// origin AND `$HTTPS_PROXY` set), it installs `git config --global
// http.https://github.com.proxy ""` — the same bypass § Git credential setup's fallback
// (`ensure-coord-reroute.mjs --proxy-bypass`) applies — BEFORE any coord script runs, so every coord push (claim, release,
// `reap-dead-claims --gc-refs --apply`, and done-worktree's own branch teardown) already goes
// out from behind the proxy, not around it via something this probe would need to separately
// prove. Verified live in this session: `claim-plan.mjs` printed `[coord-git] cloud coord-push
// proxy bypass installed (pushes to https://github.com skip $HTTPS_PROXY)` on its own coord
// push, with no probe involved. So `done-worktree`'s branch teardown and `reap-dead-claims
// --gc-refs --apply` do not depend on THIS probe having exercised a delete — they depend on
// the reroute script, which is a separate, always-on mechanism this probe does not gate.
//
// EXIT CODE CONTRACT
// -------------------
//   Exit 0 — the create-only push landed. stdout carries the ref that was created.
//   Exit 1 — the push failed for any reason (network, auth, a hook/permission denial, an
//            unresolvable base ref, …). stderr carries the EXACT git error text (plan 3659's
//            "record the probe error verbatim, never infer" requirement, which the routine
//            prompts still expect) — this module does not try to classify WHY it failed; the
//            caller (the routine prompt) already owns the "record it verbatim, then run the
//            one-shot proxy bypass and retry exactly once" logic and needs the real git
//            wording to write into the plan-body handoff section.
// There is no third (collision) exit code — see the REJECTED ALTERNATIVE note below for why
// this probe carries no collision detection at all.
//
// MODULE LAYOUT
// -------------
// Imports stay INSIDE `scripts/` (PROBE_PREFIX from coord-refs.mjs, GIT_NONINTERACTIVE_ENV +
// GIT_MAXBUFFER from coord-git.mjs, parseFlags from parse-flags.mjs, gitRepoIsolatedEnv from
// child-env.mjs) per docs/coord/scripts-layout.md — a non-test `.mjs` module under
// `scripts/` must not import outside `scripts/` (nor from `scripts/test-helpers/`); a sibling
// import inside `scripts/` is fine. Followed the conventions of the drain-marker staker
// that plan 5741 deleted (its header was the closest sibling when this one was written): `spawnSync` via a
// small local `runGit`, the repo-selector env vars stripped via child-env.mjs's SHARED
// `gitRepoIsolatedEnv` (plan 3812 review round: that staker's own local 4-key copy
// — GIT_DIR/GIT_WORK_TREE/GIT_COMMON_DIR/GIT_INDEX_FILE — was known-incomplete against
// the full 10-var GIT_REPO_SELECTOR_VARS set child-env.mjs settled on; this module reuses the
// shared helper instead of copying that gap a third time) before `GIT_NONINTERACTIVE_ENV` is
// merged in last (an ambient repo-selector var otherwise overrides `-C` — stake-drain-
// marker.mjs's FIX C verified this empirically for the narrower 4-key case; gitRepoIsolatedEnv
// applies its `settings` argument after the strip, so the ordering guarantee carries over
// unchanged), a 600000ms default git timeout (this repo's own cloud-drain foreground-push
// budget, CLAUDE.md § Push retry discipline — a short cap on a network git call would turn an
// ordinary slow network into a hard failure), an injectable `_runGit` seam so the test suite
// needs no network, an exported pure function (`coordProbe`) plus a `main()` guarded by the
// `import.meta.url === pathToFileURL(process.argv[1]).href` idiom.
//
// REJECTED ALTERNATIVE: reusing stakeDrainMarker's full collision-safe machinery (that module
// was deleted by plan 5741; the note stays as the reason this probe carries none of it)
// (`--force-with-lease` + an `ls-remote` pre-check + a dead-seed restake path) for this probe
// too. Not needed: the probe refname carries a fresh random suffix on every call (see
// `probeRefName` below), so two firings colliding on the SAME probe ref is not a real
// scenario the way two firings racing to stake the SAME plan's marker is — there is nothing
// here for a lease to protect against. A plain, non-force push to a brand-new ref name is
// already create-only in effect (git refuses a non-force push that would not fast-forward,
// and a fresh random name has no existing tip to fast-forward over), so none of that extra
// machinery was carried over.

import { randomUUID } from 'node:crypto';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import { PROBE_PREFIX } from './coord-refs.mjs';

import { parseFlags } from './parse-flags.mjs';

export const ERROR_EXIT_CODE = 1;

/**
 * The probe refname for one call — always derived from `PROBE_PREFIX` (coord-refs.mjs's ONE
 * authority for the probe namespace, itself nested under `COORD_PREFIX`), never a hand-built
 * string, with a fresh random suffix per call so concurrent firings never target the same ref.
 * Building it from the constant (rather than from a free-form `coordRef('probes/…')` string)
 * is what keeps this writer and the sweeper that reaps these refs (`gcProbeRefs`,
 * claim-plan.mjs, which reads `PROBE_GLOB = ${PROBE_PREFIX}*`) from ever drifting apart again.
 */
export function probeRefName() {
  return `${PROBE_PREFIX}zzz-${randomUUID().replace(/-/g, '').slice(0, 12)}`;
}

function runGit(mainDir, args, { timeout = 600000 } = {}) {
  return gitSpawn(mainDir, args, { timeout, nonInteractive: true });
}

function combinedOutput(r) {
  return `${r.stdout || ''}${r.stderr || ''}`;
}

/**
 * Push the current tip of `base` (default `origin/master`) to a fresh, randomised ref under
 * the live coordination namespace, through `remote` (default `origin`). CREATE-ONLY: no
 * delete, no tombstone (see the module header for why). Returns `{ ref, sha, remote, output }`
 * on success; throws a plain `Error` carrying the exact git output on failure — there is no
 * collision/error distinction to make here (see the module header's REJECTED ALTERNATIVE
 * note), so every failure is just a failure.
 */
export function coordProbe(
  mainDir,
  { remote = 'origin', base = 'origin/master', _runGit = runGit } = {},
) {
  const ref = probeRefName();

  const rev = _runGit(mainDir, ['rev-parse', '--verify', '--quiet', base]);
  if (rev.status !== 0 || !rev.stdout.trim()) {
    throw new Error(
      `coord-probe: cannot resolve base ref "${base}" in ${mainDir} (git rev-parse exit ` +
        `${rev.status}). Fetch it first, or pass --base with a ref that already exists locally.`,
    );
  }
  const sha = rev.stdout.trim();

  // A plain, non-force push. No `--force-with-lease` is needed: `ref` carries a fresh random
  // suffix every call, so there is nothing at that name to collide with or fast-forward over
  // — a plain push is already create-only in effect for a name this fresh (see the module
  // header's REJECTED ALTERNATIVE note for why stakeDrainMarker's heavier machinery isn't
  // carried over here). CREATE-ONLY in the other sense too: this is the only push this
  // function ever makes — there is no follow-up delete call.
  const push = _runGit(mainDir, ['push', remote, `${sha}:${ref}`]);
  const out = combinedOutput(push);
  if (push.status !== 0) {
    throw new Error(
      `coord-probe: push of ${ref} to ${remote} FAILED — exact git error: ` +
        `${out.trim() || `git push exited ${push.status}`}`,
    );
  }
  return { ref, sha, remote, output: out.trim() };
}

export function main(argv = process.argv.slice(2)) {
  let flags;
  try {
    ({ flags } = parseFlags(argv, {
      label: 'coord-probe',
      value: ['remote', 'base'],
      positionals: false,
      // plan 3812 issue 3: `--remote` (or `--base`) as the LAST token used to store `undefined`
      // and fall through the `?? 'origin'` default below, silently probing the wrong remote
      // instead of failing loudly on the malformed invocation. requireValues makes parseFlags
      // throw instead — see parse-flags.mjs's own comment for why this is opt-in there and the
      // right choice here: this CLI makes no use of the "value present but empty" distinction.
      requireValues: true,
      messages: {
        positional: (a) =>
          `unexpected argument ${JSON.stringify(a)} — usage: node scripts/coord/coord-probe.mjs [--remote origin] [--base origin/master]`,
      },
    }));
  } catch (e) {
    process.stderr.write(`${e.message}\n`);
    process.exitCode = ERROR_EXIT_CODE;
    return;
  }
  const remote = flags.remote ?? 'origin';
  const base = flags.base ?? 'origin/master';
  try {
    const r = coordProbe(process.cwd(), { remote, base });
    process.stdout.write(`coord-probe: created ${r.ref} at ${r.sha} on ${r.remote}\n`);
  } catch (e) {
    process.stderr.write(`${e.message}\n`);
    process.exitCode = ERROR_EXIT_CODE;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
