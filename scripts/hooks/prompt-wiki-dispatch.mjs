#!/usr/bin/env node
// scripts/hooks/prompt-wiki-dispatch.mjs — UserPromptSubmit entry (plan 4238, rewired by plan 6111).
//
// One process per prompt, one pass through the wiki subject index
// (scripts/hooks/lib/subject-index.mjs): stdin is read once, the payload is normalised, every
// TEXT source is asked which subjects the prompt names, what this context already holds is dropped,
// and the rest is rendered under one send budget and recorded in the index's marker store. The
// sources are the project's own adapters (where this checkout ships them) in their own order, then
// the generic alias source (subject-wiki-loader).
//
// WHAT MUST NOT CHANGE: which pages are injected and when, and their text (apart from one tag line
// per block that lets presence be read back). The printed envelope is what the separate loaders
// printed merged by hook-dispatch's mergeOutcomes: contexts joined with a blank line, system
// messages with ' · '. When two sources could inject the same page the earlier source wins and
// the page is injected exactly once.
//
// THE PROJECT ADAPTERS ARE LOADED THROUGH importOptional (the plan 4238 coord-kit follow-up): this
// file ships in the public coord-kit, but a project's own adapters generally do not — see
// scripts/project/prompt-loaders.mjs's own header for exactly what that means here. The `import()`
// keeps a LITERAL specifier, so build-coord-kit.mjs's closure gate reads the edge as OPTIONAL; in a
// checkout that never ships that module, the sources it would have supplied are silently absent, the
// same fail-open posture as everything else here; in THIS checkout, where it exists, behaviour is
// unchanged. This file itself names no project vocabulary on purpose, since it is the one that ships.
//
// LOAD FAILURES ARE ISOLATED: a project list that EXISTS but fails to load (importOptional rethrows
// that case rather than calling it absent) costs a one-line stderr note and the project's sources
// for that prompt; one source module that fails to load or to build costs only itself; a source
// whose match throws is dropped by the index for that event, with a stderr note. The generic alias
// source is imported through the SUBJECT_WIKI_LOADER thunk with a LITERAL specifier outside any
// importOptional(…) call, so the module graph still reads it as a REQUIRED edge.
//
// Fails OPEN: an empty/malformed payload, or any error, never breaks the turn.

import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runIfMain, injectionEnvelope, isWikiPushOff } from './lib/loader-common.mjs';
import { evaluate, normalizeHookPayload } from './lib/subject-index.mjs';
import { importOptional } from '../coord/optional-import.mjs';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

// The one source every checkout, including the public coord-kit, ships.
export const SUBJECT_WIKI_LOADER = {
  name: 'subject-wiki-loader',
  load: () => import('./subject-wiki-loader.mjs'),
};

const defaultStderr = (t) => process.stderr.write(t);

// The project's own source entries where this checkout ships them, [] where it does not, and []
// plus a stderr note where the module exists but fails to load. The `() => import(…)` must stay
// written INLINE in the importOptional(…) call: that is what makes module-graph.mjs read the
// edge as OPTIONAL (an entry passed in from outside the call would make it required, and the
// coord-kit closure gate would then block this file).
export async function loadProjectLoaders({ stderr = defaultStderr } = {}) {
  try {
    const mod = await importOptional(
      new URL('../project/prompt-loaders.mjs', import.meta.url),
      () => import('../project/prompt-loaders.mjs'),
    );
    return mod?.PROJECT_PROMPT_LOADERS ?? [];
  } catch (err) {
    stderr(`project prompt loaders: failed open (${err?.message ?? err})\n`);
    return [];
  }
}

// The registry: the project's own entries (if this checkout ships them and they load), in their
// own order, then the generic alias source. UserPromptSubmit carries no matcher, so every source
// in the registry sees every prompt.
export async function loadPromptLoaders(opts = {}) {
  return [...(await loadProjectLoaders(opts)), SUBJECT_WIKI_LOADER];
}

// Build every TEXT source of the registry for `repoRoot`. An entry that fails to load or to build
// is skipped with a stderr note; an entry that builds nothing (null) is simply absent. The Stop
// entry (wiki-loaders-stop.mjs) asks for the same list, so a prompt and a reply see the same sources.
export async function loadTextSources({
  repoRoot = REPO_ROOT,
  stderr = defaultStderr,
  registry,
} = {}) {
  const entries = registry ?? (await loadPromptLoaders({ stderr }));
  const sources = [];
  for (const entry of entries) {
    try {
      const mod = await entry.load();
      const source = await mod.buildSource(repoRoot);
      if (source) sources.push(source);
    } catch (err) {
      stderr(`${entry.name}: failed open (${err?.message ?? err})\n`);
    }
  }
  return sources;
}

// `opts` is the subject index's deps (repoRoot, tmpdir, now, readTranscript) plus `stderr`,
// `harness`, `registry` and `env` (tests; default the process environment).
export async function evaluateHook(payload, opts = {}) {
  // plan 6591: the review runner sets WIKI_PUSH=off for a worker that gets no pushed pages. Asked
  // first: nothing is loaded, sent or recorded.
  if (isWikiPushOff(opts.env)) return null;
  const stderr = opts.stderr ?? defaultStderr;
  const ctx = normalizeHookPayload(payload, {
    event: 'UserPromptSubmit',
    harness: opts.harness,
    env: opts.env,
  });
  if (!ctx.text) return null;
  const repoRoot = opts.repoRoot ?? REPO_ROOT;
  const sources = await loadTextSources({ repoRoot, stderr, registry: opts.registry });
  const rendered = evaluate(ctx, sources, { ...opts, repoRoot });
  for (const f of rendered?.failed ?? []) stderr(`${f.source}: failed open (${f.error})\n`);
  if (!rendered?.additionalContext) return null;
  return injectionEnvelope(rendered.additionalContext, rendered.systemMessage);
}

await runIfMain(import.meta.url, evaluateHook);
