// scripts/coord/cloud-exec-banner.mjs — the cloudExec body banners and the one-cycle local-leg
// stamp (plan 6244). A LEAF module: it imports only build-index-lib, so move-plan.mjs and
// cloud-land-lib.mjs can use it without the import cycle stamp-cloud-exec.mjs would bring
// (stamp-cloud-exec → stamp-lib → move-plan). stamp-cloud-exec.mjs re-exports the banner helpers
// under their old names, so existing callers and tests are unchanged.
//
// Module layout: a non-test `.mjs` under `scripts/`, so it imports nothing outside `scripts/`
// (docs/coord/scripts-layout.md § Rule 1).

import {
  frontmatterEnd,
  readFrontmatterScalar,
  removeFrontmatterKey,
  upsertFrontmatterKey,
} from './build-index-lib.mjs';

// The one body-banner regex — a blockquote line naming cloudExec. Matched
// case/emoji-tolerantly so an operator-hand-typed variant is still recognised and
// replaced (never duplicated). Anchored to the blockquote form the banners use.
export const CLOUD_REASON_RX = /^>.*\*\*cloudExec:.*$/im;

// Upsert ONE cloudExec body banner (the `false` reason banner, or the plan-2151
// `.claude/` override banner — both match CLOUD_REASON_RX, so a plan never carries
// two). Placement mechanics live in upsertBannerBy below.
export function upsertCloudExecBanner(content, banner) {
  return upsertBannerBy(content, CLOUD_REASON_RX, banner);
}

// The plan-2577 `cloudRepos` banner slot. A SEPARATE slot from CLOUD_REASON_RX on
// purpose: the extra-repo axis is orthogonal to cloud-safety, so a plan can legitimately
// carry both a gate-override banner and a cloudRepos banner at once. The two regexes
// cannot cross-match — one requires the literal `**cloudExec:`, the other `**cloudRepos:`
// — so `stripCloudExecReason` also leaves this banner alone.
export const CLOUD_REPOS_RX = /^>.*\*\*cloudRepos:.*$/im;

// Shared upsert used by both banner slots: replace an existing banner of THIS kind in
// place, else insert right after the LAST top-of-body banner line (SEED-WRITE / Cost
// forecast — the natural neighbours), else immediately after the frontmatter block.
export function upsertBannerBy(content, rx, banner) {
  const eol = content.includes('\r\n') ? '\r\n' : '\n';
  if (rx.test(content)) return content.replace(rx, banner);
  const lines = content.split(/\r?\n/);
  // Prefer to sit just below the LAST existing banner. That includes banners in the other
  // slot (and one this same mutateBody call just inserted), not only SEED-WRITE / Cost
  // forecast: anchoring on those two alone would splice a newly-added banner AHEAD of a
  // banner written moments earlier, so body order stopped reflecting stamp chronology for a
  // reader reconstructing which override or repo requirement was recorded most recently
  // (sonnet-review finding, plan 2577). No data was lost either way — this is ordering only.
  let anchor = -1;
  for (let i = 0; i < lines.length; i++) {
    if (/^>.*(SEED-WRITE|Cost forecast|\*\*cloudExec:|\*\*cloudRepos:)/i.test(lines[i])) anchor = i;
  }
  if (anchor === -1) {
    // No banners — fall in right after the frontmatter block, if any.
    const end = frontmatterEnd(lines);
    anchor = end === -1 ? -1 : end;
  }
  // Insert after `anchor` (or at the very top when anchor === -1).
  lines.splice(anchor + 1, 0, banner);
  return lines.join(eol);
}

export const normReason = (s) => String(s).replace(/\s+/g, ' ').trim();

// The `false`-stamp reason banner.
export function upsertCloudExecReason(content, reason) {
  return upsertCloudExecBanner(content, `> ☁️ **cloudExec: false** — ${normReason(reason)}`);
}

// The shared override-banner shape for any gated-path class (plan 2216): a `true` stamp that
// deliberately cleared a class's gate records WHY, so a later reader (or a re-spec asking why
// this plan is cloud-eligible despite naming a gated path) is never left guessing.
function upsertGateOverride(content, label, justification) {
  return upsertCloudExecBanner(
    content,
    `> ☁️ **cloudExec: true — \`${label}\` gate overridden** — ${normReason(justification)}`,
  );
}

// The plan-2151 `--claude-dir-ok` override banner. Thin wrapper kept as a named export —
// existing call sites and tests import it directly.
export function upsertClaudeDirOverride(content, justification) {
  return upsertGateOverride(content, '.claude/', justification);
}

// The plan-2213 `--husky-ok` override banner — same shape, `.husky/` gate.
export function upsertHuskyOverride(content, justification) {
  return upsertGateOverride(content, '.husky/', justification);
}

// A plan naming BOTH gated dirs with both override flags supplied: one combined banner
// (CLOUD_REASON_RX only ever keeps one) naming every overridden gate.
export function upsertCombinedGateOverride(content, overrides) {
  const labels = overrides.map((o) => `\`${o.label}\``).join(' + ');
  const text = overrides.map((o) => `${o.label}: ${normReason(o.justification)}`).join('; ');
  return upsertCloudExecBanner(
    content,
    `> ☁️ **cloudExec: true — ${labels} gates overridden** — ${text}`,
  );
}

// Strip a stale cloudExec reason banner (used when stamping `true`). Also collapses
// the blank-line run the removal would double down to a single blank. Line-based
// (split on /\r?\n/, collapse consecutive empties, re-join with the file's own eol)
// so it is EOL-agnostic — a bare `/\n{3,}/` collapse silently no-ops on CRLF content
// because the interleaved `\r` breaks the run of `\n`s. Pure string→string.
export function stripCloudExecReason(content) {
  if (!CLOUD_REASON_RX.test(content)) return content;
  const eol = content.includes('\r\n') ? '\r\n' : '\n';
  const kept = content.split(/\r?\n/).filter((l) => !CLOUD_REASON_RX.test(l));
  const out = [];
  for (const l of kept) {
    if (l === '' && out.length > 0 && out[out.length - 1] === '') continue; // collapse doubled blanks
    out.push(l);
  }
  return out.join(eol);
}

// ── The local-leg hand-back (plan 6244) ──────────────────────────────────────────────────────
// A cloud session that finished the cloud part of a plan, with only work for a session on the
// operator's machine left, hands it to ready/ through `move-plan <id> ready --local-leg "<text>"`.
// That one commit stamps `cloudExec: false` (reason banner = the --local-leg text) plus this
// marker, and the weekly re-file (`resetCloudLandState`) puts the cloud stamp back: the local
// stamp lasts one cycle. The restore keys on the marker alone, never on "is a weekly plan",
// because some weekly plans are local on purpose (plan 6244 S6).
export const CLOUD_EXEC_RESTORE_KEY = 'cloudExecRestore';

// Key PRESENCE in the frontmatter block, whatever the value's YAML shape (a block-style list
// reads as an empty scalar, but the land's rubric reader still sees the key).
function hasFrontmatterKey(content, key) {
  const lines = content.split(/\r?\n/);
  const end = frontmatterEnd(lines);
  return lines.slice(1, end === -1 ? 0 : end).some((l) => l.startsWith(`${key}:`));
}

// Why the door must refuse this body, or null. The restore can only put back what the stamp
// replaced when that was the plain cloud stamp: `cloudExec: true` with no cloudExec banner (a
// gate-override banner shares the banner slot and would be erased). A plan stamped otherwise was
// never the cloud lane's to hand back for one cycle.
export function localLegRefusal(content) {
  if (String(readFrontmatterScalar(content, 'cloudExec')).toLowerCase() !== 'true')
    return (
      'the local-leg door hands back a plan stamped `cloudExec: true` only (the weekly re-file ' +
      'restores `true`, so any other stamp would be lost)'
    );
  if (hasFrontmatterKey(content, 'cloudExecRubric'))
    return (
      'the plan carries a cloudExecRubric, which would route the one-cycle `false` stamp at land ' +
      '(a `6-yes` rubric parks it in waiting-operator/); restamp the plan first'
    );
  if (CLOUD_REASON_RX.test(content))
    return (
      'the plan carries a cloudExec banner (a gate override) that the local-leg stamp would ' +
      'erase; hand it back with a plain `move-plan <id> ready` and restamp it instead'
    );
  return null;
}

// Stamp the one-cycle local leg. Never writes a `cloudExecRubric` (a `6-yes` rubric would send the
// plan to waiting-operator/ at land, close-out.mjs). `cloudEnv` is left as stored.
export function stampLocalLeg(content, reason) {
  if (!reason || !String(reason).trim())
    throw new Error('cloud-exec-banner: a local-leg stamp REQUIRES the remaining-work text');
  const refusal = localLegRefusal(content);
  if (refusal) throw new Error(`cloud-exec-banner: ${refusal}`);
  let out = upsertFrontmatterKey(content, 'cloudExec', 'false');
  out = upsertFrontmatterKey(out, CLOUD_EXEC_RESTORE_KEY, 'true');
  return upsertCloudExecReason(
    out,
    `local leg left for a session on the operator's machine — ${reason}`,
  );
}

// Drop the restore marker (every copy). Also called by an explicit cloudExec stamp: a stamp made
// during the cycle is a new decision, and the marker must not overturn it at the re-file.
export function clearCloudExecRestore(content) {
  let out = content;
  let next = removeFrontmatterKey(out, CLOUD_EXEC_RESTORE_KEY);
  while (next !== out) {
    out = next;
    next = removeFrontmatterKey(out, CLOUD_EXEC_RESTORE_KEY);
  }
  return out;
}

// Undo stampLocalLeg at the next cycle. A body without the marker comes back byte-identical,
// `cloudExec: false` included. Only a heartbeat plan has a next cycle; a one-off plan ends at
// its local land, so its marker is never read again.
export function restoreCloudExecAfterLocalLeg(content) {
  if (!readFrontmatterScalar(content, CLOUD_EXEC_RESTORE_KEY)) return content;
  const out = upsertFrontmatterKey(clearCloudExecRestore(content), 'cloudExec', 'true');
  return stripCloudExecReason(out);
}
