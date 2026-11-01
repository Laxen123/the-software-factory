---
summary: Offline diagnostic for the approval protocol
approvalGates: [probe]
---

# Approval protocol diagnostic

## Approval gates

### probe

kind: approval-gate-fixture
proposal: scripts/test-helpers/fixtures/approval-gate/proposal.json
dossier: scripts/test-helpers/fixtures/approval-gate/dossier.html

The fixed stub writes its result under .scratch/ only.
