---
description: Default code review on LOCAL sessions and FULL-EGRESS cloud envs. By default, ten finder angles use Luna (gpt-6-luna, effort high), and writer-trace and guard-fires use Haiku 5.5. The Sonnet data-grounding arm is retired by default. GPT_REVIEW_ANGLE_ROUTE=0 or --no-angle-route restores twelve Luna angles plus the Sonnet arm. Luna verifies findings, and Sol (gpt-6.2-sol, effort high) adjudicates escalations. Luna and Sol bill the ChatGPT/Codex subscription. Haiku bills Claude quota. Test-cost findings are advisory and never block a land. Falls back to /claude-review on a codex transport failure. Trusted cloud envs use /claude-review directly. Pass [--range <range>] [--end-ref <ref>] [--concurrency N] [--out <dir>] or leave empty for the current branch diff.
---

# /gpt-review

User invocation: `$ARGUMENTS`

Read [docs/coord/review.md § The /gpt-review lane](../../docs/coord/review.md#the-gpt-review-lane) and follow it. Recording and dispositioning are in § The review record flow in the same file.
