---
description: Cheaper-but-trustworthy code review — a verify-hybrid twin of /code-review with ESCALATE-ON-REFUTE verifiers. Runs the same fan-out workflow (scope → finders → per-location verifiers → sweep → synthesis); scope, finders, sweep, synthesis AND the round-1 verifiers run Haiku 5.5 at effort xhigh (the cheap bulk), and only when a verifier REFUTES a candidate does an Opus-high adjudicator re-judge that location before it is dropped, REGARDLESS of the session model. Far below full Opus-xhigh /code-review cost. Use for routine / land-gate reviews to cut cost without flipping the session model. Pass "<level> [target]" — level is high (default) / xhigh / max (fan-out breadth only); target is an optional PR#, branch, ref range, path, or free-form instruction.
---

# /claude-review

User invocation: `$ARGUMENTS`

Read [docs/coord/review.md § The /claude-review lane](../../docs/coord/review.md#the-claude-review-lane) and follow it. Recording and dispositioning are in § The review record flow in the same file.
