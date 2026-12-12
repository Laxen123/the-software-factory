#!/usr/bin/env node
// scripts/hooks/path-wiki-loader.mjs — PostToolUse hook (plan 1254).
//
// The FILE-TOUCH trigger the prompt/reply sources can't provide. All the other wiki sources
// match TEXT (the user's prompt or the assistant's reply). Work that arrives as
// "fix backend/src/adapters/some-platform.ts" — or via a plan doc that names files, not
// subjects — never names the subject anywhere, so no text source fires. That is exactly
// when the model is most likely to confabulate. This hook fires on the tool event: when a
// Read/Edit/Write/MultiEdit touches a file under a subject page's declared `triggerPaths:`,
// it injects that page once per CONTEXT — the main thread and each dispatched sub-agent get
// it once each (plan 2883; see `parseContextId` in loader-common for the measured why).
//
// Mapping source is `triggerPaths:` frontmatter on the wiki pages (a repo-relative path
// prefix list), NOT a hand registry here — same philosophy as chain-wiki Pass 2: register
// the page, matching lights up; no hook edit. The matching is the subject index's
// `triggerPathSource`; since plan 6111 every source shares ONE identity space (the page path),
// so a prior prompt-side injection of the same page SUPPRESSES the path-side one, whichever
// source (alias, price regex, reply) injected it.
//
// SCOPE — platforms + inspectors + services + concepts (the shared subjectPageDirs). Which pages
// carry `triggerPaths:` stays data, pinned by wiki-page-checks.test.mjs.
//
// Output contract (PostToolUse): a PostToolUse hook's PLAIN stdout is NOT added to the
// model context — only structured JSON `hookSpecificOutput.additionalContext` (with
// hookEventName "PostToolUse") is (confirmed against the Claude Code hooks docs). So we
// emit that JSON form; there is no plain-stdout fallback. Fails OPEN + SILENT: bad/missing
// stdin, unparseable payload, no file path, or no match → empty stdout, exit 0.
//
// pathTriggerHit and buildSource are exported for unit tests; evaluateHook (plan 6111) is exported
// too and runs as the CLI only when this file is invoked directly. The Codex adapter
// (.codex/hooks/codex-context.mjs) calls evaluateHook in-process, once per patched file.

import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { runIfMain, subjectPageDirs, injectionEnvelope } from './lib/loader-common.mjs';
import {
  evaluate,
  normalizeHookPayload,
  pathTriggerHit,
  triggerPathSource,
} from './lib/subject-index.mjs';

// Re-exported so wiki-page-checks.test.mjs keeps resolving triggerPaths through the one rule.
export { pathTriggerHit };

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(HERE, '..', '..');

// The path source for `repoRoot` (default: the checkout this module lives in). `opts` reaches
// triggerPathSource (tests inject readDir / readFile).
export function buildSource(repoRoot = REPO_ROOT, opts = {}) {
  return triggerPathSource({ dirs: subjectPageDirs(repoRoot), repoRoot, ...opts });
}

// The hook's whole job as DATA: returns the PostToolUse envelope, or null when the payload names
// no file or nothing fresh matches. `opts` is the subject index's deps (repoRoot, tmpdir, now,
// readTranscript) plus `harness`; a hook run passes none.
export function evaluateHook(payload, opts = {}) {
  const ctx = normalizeHookPayload(payload, { event: 'PostToolUse', harness: opts.harness });
  if (ctx.touchedPaths.length === 0) return null;
  const repoRoot = opts.repoRoot ?? REPO_ROOT;
  const rendered = evaluate(ctx, [buildSource(repoRoot)], { ...opts, repoRoot });
  if (!rendered?.additionalContext) return null; // nothing fresh → empty stdout
  // Same shared envelope as the prompt hook, tagged PostToolUse (the event this hook fires on).
  return injectionEnvelope(rendered.additionalContext, rendered.systemMessage, 'PostToolUse');
}

// Runs only when invoked directly, so importing for tests or the Codex adapter never reads
// stdin. Fail-open: a tool hook must never break the turn.
await runIfMain(import.meta.url, evaluateHook);
