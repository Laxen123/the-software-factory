---
description: Run a parallel-review-then-adversarial-verify audit on a URL, feature spec, or code path. Dispatches N reviewer agents, then one Playwright/Read-Grep verifier per finding. Writes docs/superpowers/audits/<date>-<slug>/report.md with verified findings as the fix queue. See docs/superpowers/AUDIT-RUNBOOK.md for full semantics.
---

# /audit-with-verification

User invocation: `$ARGUMENTS`

Read `docs/superpowers/AUDIT-RUNBOOK.md` in full, then run its § The procedure on these arguments. That runbook holds the whole procedure; this file only points to it (plan 8023).
