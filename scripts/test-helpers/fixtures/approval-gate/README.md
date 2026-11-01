# Approval gate fixtures

After these fixtures are committed, run from a plain checkout:

```sh
node scripts/approval-gate.mjs apply scripts/test-helpers/fixtures/approval-gate/0000-Other-approval-gate-fixture.md --gate probe
```

The diagnostic needs no Python or model calls. Apply fetches only the gate branch
from origin and refuses if that fetch fails; offline tests use a local bare origin.
The closed diagnostic
kind executes only `applier.mjs` and writes `.scratch/approval-gate-fixture-result.json`.
Its approval and apply receipt live here under `records/`, keeping the probe away
from production records. The diagnostic kind has a long expiry so the committed
probe remains reusable. A normal kind uses the configured recordsDir and 14 days.
The fixture has no adopt stamp, so it reads the current branch; HEAD must contain
that branch's freshly fetched origin tip. Remove `records/0000-probe.applied.json`
after the probe.

The configured production registry supplies the diagnostic kind for that command.
Isolated repositories instead configure the self-contained `kinds.mjs` here; it
uses only builtins and these generic fixture inputs.

Gate declarations use only the frontmatter flow list `approvalGates: [a, b]`, read
by the board's shared stamp reader (including trailing `# comments`). Block lists
are refused with a flow-list hint. One `## Approval gates` section contains one
`### <gate-id>` subsection per gate with plain `kind:`, `proposal:`, and `dossier:`
fields. Paths are relative to the repository.
Gate ids must be lowercase in declarations and headings.

When a proposal producer accepts `--out`, use the gate's declared `proposal:` path.
Commit and push that file and the declared `dossier:` path before `park`; the gate
reads those committed paths from the branch tip. For the fixed gate here:

```sh
git add -- scripts/test-helpers/fixtures/approval-gate/proposal.json scripts/test-helpers/fixtures/approval-gate/dossier.html
git commit -m "chore: prepare approval gate proposal and dossier"
git push origin HEAD
```

The proposal lists generic items
with payloads, recommendations, and fingerprints of their current state. An attended
decision file is `{ "items": [{ "id": "...", "decision": "approve|hold|correct",
"correction": "replacement payload, only for correct" }] }`. Unspecified items are
held, and the stub kind uses each correction directly as its replacement payload.

Apply receipts (`<plan>-<gate>.applied.json`, bound to the record bytes) must be
committed with the result so git-only status can report `applied`. When any approved
items are held for changed fingerprints, apply returns nonzero and records them
in the receipt, including when all approved items are held. Once committed, status
is `stale` and names the held ids, so only those items must be proposed again.
If status instead reports a gate-wide reason such as `RECORD_EXPIRED` or
`PROPOSAL_SHA_MISMATCH` without held ids, re-propose the whole gate. Park again
after either recovery.
