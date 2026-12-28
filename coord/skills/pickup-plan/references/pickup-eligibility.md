# Pickup eligibility

Read this when a plan is outside the ordinary ready lane or its name or projection is in doubt.

## Lane decisions

- Leave `drafts/` alone. No pickup or resume can take a draft.

- Root or `ready/` is available for ordinary pickup.
- `pending-approval/` is the fresh-mint resting lane. Spec-pass or board-pass normally stamps
  and routes it. A direct pickup requires operator direction.
- A stub without spec review trips the acquire gate. Use `--stub-ok "<operator authorization note>"`
  only on explicit authorization to work the unspecced stub now. Never use this flag on your own
  fresh mint. Acquire records the note verbatim in the override line.
- `in-progress/` is already in work. Use the claim and takeover routes in the skill.
- `waiting-blocked/` waits for the prerequisite to archive and close-out to promote it.
- `waiting-grill/` waits for the questions to be answered. The grill-lane procedure records
  Operator rulings before the ready move. Claim in place with open questions only on explicit
  operator direction.
- `waiting-date/` waits for the date. `waiting-trip/` waits for its external condition.
- `waiting-operator/` waits for the operator's decision or action.
- `parked/` must be moved to a pickup-eligible lane before claiming. Archive is never claimable.

Confirm the gate or explicit operator override before claiming a waiting plan. Full acquire
handles waiting lanes directly and stamps the override line. If the reason needs more precision,
add it with `node scripts/edit-plan.mjs` after the claim.

## Plan names and projections

If the basename genuinely misdescribes the same work, rename before deriving the slug, using
the sanctioned rename in [Plan naming](../../../../docs/coord/plan-lanes.md#plan-naming).
Keep the ID and category prefix, and update the title and affected cross-references with the owning
tools. Leave a cosmetic rename or a name with established references alone. If scope identifies a
different plan, stop and surface the mismatch.

Use the authoritative snapshot and rendered plan list for lifecycle and board state. Ignore
foreign working-tree dirt, including an uncommitted plan file. Never stage or force-add projections
or substitute an on-disk copy when the authoritative read faults. Use the owning writers and
explicit paths to avoid consuming another session's staged or unstaged work.

Keep support docs, SPECS, the frozen PLANS-INDEX and session history tracked. Existing tracked
projections remain until their reader supports retirement. Keep evidence pinned to its specified
commit. For a rendered list use `node scripts/build-index.mjs --print`. The plan lints read
authoritative records, so a stray local plan does not govern the lint verdict.
