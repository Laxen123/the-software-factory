// scripts/coord/plan-id-index.mjs — moved from scripts/done-worktree-lib.mjs (plan 3959 T2). (dangling-ok: historical pre-move path, code lives here now)
//
// Generic plan-file lookup: given a `git ls-files docs/superpowers/plans` listing and a set of
// plan ids, resolve each id's live and/or archived path in ONE pass. No fs, no git, no
// vetapp-specific vocabulary — pure string/regex work over an already-read listing, Rule 3
// compliant (docs/coord/scripts-layout.md § Rule 3): no import at all, in fact.

export const ID_CLAIM_GUARD = '(?!\\d{2}-\\d{2}-)';

// The ONE shared "does this basename genuinely claim numeric id `id`" assertion
// (plan 2039), used by both next-plan-id.mjs's idTakenByOther (mint-time: is this
// candidate id already used?) and move-plan.mjs's resolvePlanRel (resolve-time:
// which file does this id mean?). Before plan 2039 each site hand-rolled its own
// regex with only a comment enforcing agreement — and the fix diff itself
// immediately drifted the two (the review that caught it: a letter-only anchor in
// one, a letter-or-full-date anchor in the other). One exported fragment closes
// that gap for good.
//
// A basename starting with `<id>-` counts as a real claim UNLESS what follows is
// itself just two more digit-groups (`MM-DD-`) — the shape of a pure
// `YYYY-MM-DD-slug.md` legacy archive basename that carries NO real id at all (its
// leading digits only accidentally read as a plausible id, e.g. `2026` matching
// the current year). Everything else — a letter category (`<id>-Infra-slug.md`),
// an older `<id>-YYYY-MM-DD-slug.md` archived-plan shape (whose FULL date sits one
// dash later, so its lookahead never matches the bare MM-DD exclusion), or even a
// malformed/hand-made basename nobody anticipated — still counts as a candidate.
// Excluding by pattern (not allow-listing known-good shapes) means an unrecognized
// basename is never silently dropped from an ambiguity check; only the one proven
// false-positive shape is excluded.
export function idClaimPattern(id) {
  return `${id}-${ID_CLAIM_GUARD}`;
}

// The id a basename genuinely CLAIMS, or null (plan 2082, review r9) — the
// derive-from-basename twin of idClaimPattern's test-a-given-id fragment, factored
// here so move-plan's resolvePlanRel and its claim-holder guard share ONE copy of
// the "leading digits + date-exclusion test" wiring instead of each hand-rolling it
// (the plan-2039 drift class this module exists to close). A dateless legacy
// archive basename (`2026-05-17-x.md`) returns null; `2082-FABLE-x.md` → '2082'.
export function claimedIdOfBasename(basename) {
  const m = String(basename).match(/^(\d{3,})/);
  if (!m) return null;
  return new RegExp(`^${idClaimPattern(m[1])}`, 'u').test(String(basename)) ? m[1] : null;
}

// plan 1364 review R1 (F6, CONFIRMED): resolvePlanRelById re-splits + re-scans the ENTIRE
// `git ls-files docs/superpowers/plans` listing (1300+ files in this repo) on every call —
// done-worktree.mjs's batch close-out called it up to 4x per member (rowSlugOf's live+archived
// lookups, then archiveBatchMembers' own live+archived lookups), repeating the full scan up to
// 20x for a 5-member batch. This resolves EVERY member id against lsFiles in exactly ONE pass,
// building a `Map<id, {live, archived}>` both call sites can share. Matching rule + first-hit
// semantics are byte-identical to calling resolvePlanRelById per id per side — this is purely a
// batching optimization, not a behavior change. `ids` may contain ids not present in lsFiles;
// their map entries stay `{live: null, archived: null}`.
export function buildPlanIdIndex(lsFiles, ids) {
  const wanted = new Set((ids || []).map((id) => String(id)));
  const index = new Map();
  for (const id of wanted) index.set(id, { live: null, archived: null });
  for (const raw of String(lsFiles || '').split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    const basename = line.split('/').pop();
    if (!basename.endsWith('.md')) continue;
    const id = claimedIdOfBasename(basename);
    if (!wanted.has(id)) continue;
    const rec = index.get(id);
    if (line.includes('/archive/')) {
      if (rec.archived == null) rec.archived = line;
    } else if (rec.live == null) {
      rec.live = line;
    }
  }
  return index;
}

// plan 1364/1454: a batch member's BOARD row slug is its plan BASENAME (claim-plan.mjs batch's
// `rowSlug`, NOT the plan id), recovered from the buildPlanIdIndex map (live folder, else
// archive/). Lives here next to buildPlanIdIndex — its sole input — so done-worktree.mjs's
// close-out AND claim-plan.mjs's derail reconcile derive the basename through ONE primitive
// instead of two drifting scans (plan 1455 review-fix; was defined in done-worktree.mjs, whose
// heavy import graph claim-plan.mjs cannot safely pull in). Pure.
export function rowSlugFromIndex(planIndex, id) {
  const rec = planIndex.get(String(id));
  const rel = rec ? rec.live || rec.archived : null;
  return rel ? rel.split('/').pop().replace(/\.md$/, '') : null;
}
