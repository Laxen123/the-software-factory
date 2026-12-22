// scripts/coord/plan-file-list.mjs (plan 4376) -- the ONE parser + validator for a plan's
// `## Files this plan changes` list.
//
// WHY ONE MODULE. Three consumers must agree on what a valid entry is, or a plan can pass one
// gate and be silently mis-read by another: the drain's overlap-in-flight check
// (queue-drain.mjs `buildOverlapContext`), the spec-pass stamp blocker
// (plan-promotable-lib.mjs `findFileListBlocker`), and the pre-push lint
// (lint-plan-index.mjs `findFileListViolations`).
//
// LEAF MODULE: imports only from ./build-index-lib.mjs. Never import queue-drain.mjs or anything
// heavy -- plan-promotable-lib.mjs's header contract is "imports only LEAF modules", and the lint
// must stay light. Pure: no IO.
//
// The shape (design D1/D2 of plan 4376):
//   ## Files this plan changes
//
//   - `scripts/coord/queue-drain.mjs`            (a file, existing or to-be-created)
//   - `docs/runbooks/cloud-routines/`        (a folder: trailing `/`, >= 3 path segments)
//
// ONE symmetric rule set (a dropped real entry under-counts the drain; a prose line wrongly
// flagged blocks stamping and breaks the lint -- both are bad, so the rules are simple):
//   R1 Section: from the heading to the next level-1/2 heading (or EOF), fence-aware. A deeper
//      heading inside it does NOT end it: it is `invalid` (sub-heading-inside-list) and the
//      bullets after it are still parsed (over-counting is the safe direction).
//   R2 Entry: a column-zero `- ` / `* ` bullet, first token must be a backticked path.
//   R3 Malformed: ANY other line that starts (after optional indentation) with a list marker
//      (`-` `*` `+` U+2022 bullet, or N. / N)) plus whitespace is `invalid`
//      (not-a-top-level-bullet), whatever it says. No guessing whether its text "looks like" a
//      path: inside this section, list markers are reserved for entries.
//   R4 Prose: a line with no list marker is ignored (notes go in plain sentences).
//   R5 Drive-letter paths (`C:/x`) are rejected as absolute.
//   R6 Square brackets are allowed (Next.js `[city]` routes); `* ? { }` stay forbidden.
//   R7 After a valid first entry, recover distinct backticked paths with a slash and no angle
//      brackets, and report one malformed bullet (plan 7263). A declared folder covers paths
//      under its full prefix across bullets. Only a folder on the same bullet covers examples
//      beginning with its last segment plus `/`.
// A second section with the same heading is invalid (its entries are still merged).
// Plan 8138: the optional `## Files this plan may change` section (possible edits) is scanned by
// the SAME section scanner. Definite coverage wins: a possible path equal to, or under a definite
// folder of, a definite entry is dropped from `possible`. `paths` stays the union (definite then
// possible) so dispatch, cloud checks and acceptance keep counting every path. Using the possible
// section without a nonempty definite section is `invalid` (possible-without-definite). The
// suffix `refresh-copies only` after a definite bullet's first backtick sets refreshCopiesOnly;
// on a possible bullet it is `invalid` and grants nothing. This parser never knows which paths
// are page sets.

import { HEADING_LEVEL_RX } from './build-index-lib.mjs';

export const FILES_THIS_PLAN_CHANGES_HEADING = 'Files this plan changes';
export const FILES_THIS_PLAN_CHANGES_HEADING_RX = /^##[ \t]+Files this plan changes[ \t\r]*$/i;
// Plan 8138: the optional second section. Paths the plan MAY change (possible edits). It follows
// the same rules as the definite section (R1-R7) and needs a nonempty definite section beside it.
export const FILES_THIS_PLAN_MAY_CHANGE_HEADING = 'Files this plan may change';
export const FILES_THIS_PLAN_MAY_CHANGE_HEADING_RX =
  /^##[ \t]+Files this plan may change[ \t\r]*$/i;
// The one annotation a definite bullet may carry after its closing backtick (plan 8138).
export const REFRESH_COPIES_ONLY_ANNOTATION = 'refresh-copies only';

// Lowercase with every non-alphanumeric dropped: the shape a near-miss annotation spelling shares.
const squashAnnotation = (text) => text.toLowerCase().replace(/[^a-z0-9]/g, '');

const MIN_FOLDER_SEGMENTS = 3;
const FORBIDDEN_CHARS_RX = /[*?{}]/;
const LEVEL_1_2_HEADING_RX = /^#{1,2}(?:[ \t]|$)/;
// The U+2022 bullet is built from its code point so this source file stays pure ASCII and no
// console/codepage round-trip can mangle the marker set.
const BULLET_GLYPH = String.fromCharCode(0x2022);
const LIST_MARKER_RX = new RegExp(`^[ \\t]*(?:[-*+${BULLET_GLYPH}]|\\d+[.)])[ \\t]`);
// A fence opener: 3+ backticks or tildes (CommonMark). It closes only on the same character
// repeated at least as many times, so a ``` snippet inside a ```` example does not close it.
const FENCE_OPEN_RX = /^[ \t]{0,3}(`{3,}|~{3,})/;
// A closing fence carries only trailing whitespace after the run (CommonMark); an opener may carry an info string.
const FENCE_CLOSE_REST_RX = /^[ \t]{0,3}(?:`+|~+)[ \t]*$/;

/**
 * Validate ONE list entry (the text between the backticks). Returns a reason string when it is
 * invalid, `null` when it is fine. Pure.
 */
export function validateFileListEntry(entry) {
  if (typeof entry !== 'string' || entry.length === 0) return 'empty entry';
  if (/\s/.test(entry)) return 'contains whitespace';
  if (entry.includes('\\')) return 'contains a backslash';
  if (FORBIDDEN_CHARS_RX.test(entry)) return 'contains a glob character (globs are not allowed)';
  if (/^[A-Za-z]:/.test(entry)) return 'is absolute (drive letter; must be repo-relative)';
  if (entry.startsWith('/')) return 'is absolute (must be repo-relative)';
  if (entry.startsWith('./')) return 'starts with ./ (write it repo-relative without the prefix)';
  if (entry.startsWith('~')) return 'starts with ~ (must be repo-relative)';
  const isFolder = entry.endsWith('/');
  const segments = (isFolder ? entry.slice(0, -1) : entry).split('/');
  if (segments.some((s) => s === '')) return 'has an empty path segment';
  if (segments.some((s) => s === '..')) return 'has a .. segment';
  if (segments.some((s) => s === '.')) return 'has a . segment';
  if (isFolder && segments.length < MIN_FOLDER_SEGMENTS) {
    return `is a folder shallower than ${MIN_FOLDER_SEGMENTS} path segments (list the files, or a deeper folder)`;
  }
  return null;
}

// One scan of a body for ONE section kind. `headingRx` picks the section; `section` labels invalid
// entries from the possible section. Returns { sections, paths, entries, invalid }.
function scanSection(body, headingRx, { possible = false } = {}) {
  const lines = String(body ?? '').split('\n');
  const entries = []; // one per valid bullet's first path (not deduplicated)
  const tag = (inv) => (possible ? { ...inv, section: 'possible' } : inv);
  const paths = [];
  const seen = new Set();
  const invalid = [];
  let sections = 0;
  let inSection = false;
  let fence = null; // the opening run (e.g. "````") while inside a fenced block
  for (const rawLine of lines) {
    const line = rawLine.replace(/\r$/, '');
    const fenceRun = FENCE_OPEN_RX.exec(line)?.[1] ?? null;
    if (fence) {
      const closes =
        fenceRun &&
        fenceRun[0] === fence[0] &&
        fenceRun.length >= fence.length &&
        FENCE_CLOSE_REST_RX.test(line);
      if (closes) fence = null;
      continue;
    }
    if (fenceRun) {
      fence = fenceRun;
      continue;
    }
    if (HEADING_LEVEL_RX.test(line) || /^#{1,6}[ \t]*$/.test(line)) {
      if (headingRx.test(line)) {
        inSection = true;
        sections += 1;
        if (sections > 1) {
          invalid.push(tag({ line: line.trim(), reason: 'duplicate-section (keep ONE list)' }));
        }
      } else if (LEVEL_1_2_HEADING_RX.test(line)) {
        inSection = false;
      } else if (inSection) {
        invalid.push(
          tag({
            line: line.trim(),
            reason: 'sub-heading-inside-list (remove it; one flat list)',
          }),
        );
      }
      continue;
    }
    if (!inSection) continue;
    if (!/^[-*][ \t]/.test(line)) {
      if (LIST_MARKER_RX.test(line)) {
        invalid.push(
          tag({
            line: line.trim(),
            reason: 'not-a-top-level-bullet (use a column-zero "- `path`" bullet)',
          }),
        );
      }
      continue; // prose is ignored
    }
    const m = /^[-*][ \t]+`([^`]*)`/.exec(line);
    if (!m) {
      invalid.push(tag({ line: line.trim(), reason: 'first token is not a backticked path' }));
      continue;
    }
    const reason = validateFileListEntry(m[1]);
    if (reason) {
      invalid.push(tag({ line: line.trim(), reason }));
      continue;
    }
    const first = m[1];
    const trailing = line.slice(m[0].length).trim();
    const annotated = trailing === REFRESH_COPIES_ONLY_ANNOTATION;
    if (
      !annotated &&
      squashAnnotation(trailing) === squashAnnotation(REFRESH_COPIES_ONLY_ANNOTATION)
    ) {
      invalid.push(
        tag({
          line: line.trim(),
          reason: `annotation-misspelled (the text after the path reads as the annotation but is not exactly \`${REFRESH_COPIES_ONLY_ANNOTATION}\`; write it exactly or remove it)`,
        }),
      );
    }
    if (annotated && possible) {
      invalid.push(
        tag({
          line: line.trim(),
          reason: `annotation-in-possible-section (\`${REFRESH_COPIES_ONLY_ANNOTATION}\` is only valid on a definite entry and grants nothing here)`,
        }),
      );
    }
    entries.push({ path: first, refreshCopiesOnly: annotated && !possible });
    const extraPaths = new Set();
    for (const [, entry] of line.slice(m[0].length).matchAll(/`([^`]*)`/g)) {
      if (
        entry !== first &&
        entry.includes('/') &&
        !/[<>]/.test(entry) &&
        !validateFileListEntry(entry)
      ) {
        extraPaths.add(entry);
      }
    }
    const bulletFolders = extraPaths.size
      ? [first, ...extraPaths].filter((path) => path.endsWith('/'))
      : [];
    const folders = extraPaths.size
      ? [...paths.filter((path) => path.endsWith('/')), ...bulletFolders]
      : [];
    for (const entry of [first, ...extraPaths]) {
      if (seen.has(entry)) continue;
      if (
        entry !== first &&
        (folders.some((folder) => folder !== entry && entry.startsWith(folder)) ||
          bulletFolders.some((folder) => {
            const relativePrefix = folder.slice(folder.lastIndexOf('/', folder.length - 2) + 1);
            return folder !== entry && entry.startsWith(relativePrefix);
          }))
      )
        continue;
      seen.add(entry);
      paths.push(entry);
    }
    if (extraPaths.size) {
      const extras = [...extraPaths].map((path) => `\`${path}\``).join(', ');
      invalid.push(
        tag({
          line: line.trim(),
          reason: `several-paths-on-one-bullet (one backticked path per bullet; declare each extra write on its own "- \`path\`" bullet and put examples in plain prose: ${extras})`,
        }),
      );
    }
  }
  return { sections, paths, entries, invalid };
}

/**
 * Parse a plan body's `## Files this plan changes` (definite) and optional
 * `## Files this plan may change` (possible) sections.
 *
 * Returns `{ present, paths, invalid, definitePresent, possiblePresent, definite, possible,
 * definiteEntries }`:
 *   - `present`: either heading exists (fence-aware), even when its list is empty;
 *   - `paths`: the deduplicated union of `definite` then `possible` (every path anyone may touch);
 *   - `invalid`: `[{ line, reason }]` for each malformed bullet, including bullets with several
 *     concrete paths (`line` is the bullet text as written), each other list-marker line
 *     (`not-a-top-level-bullet`), each deeper heading inside a section
 *     (`sub-heading-inside-list`), and a second or later section heading (`duplicate-section`).
 *     Entries from the possible section carry `section: 'possible'`. Plan 8138 adds
 *     `possible-without-definite` and `annotation-in-possible-section`;
 *   - `definite`: valid definite declarations and recovered paths, in order, deduplicated;
 *   - `possible`: the same for the possible section, minus every path covered by a definite
 *     entry (exact match or a definite folder prefix);
 *   - `definiteEntries`: `[{ path, refreshCopiesOnly }]`, ONE per valid definite bullet's first
 *     path, NOT deduplicated, so a consumer can require every covering declaration to agree.
 * A section runs from its heading to the NEXT level-1/2 heading, or EOF; fenced blocks are
 * skipped. Prose lines are ignored (see R1-R7 in the header). An absent body / section yields
 * `{ present: false, paths: [], invalid: [], ... }`. Pure.
 */
export function parseFilesThisPlanChanges(body) {
  const def = scanSection(body, FILES_THIS_PLAN_CHANGES_HEADING_RX);
  const pos = scanSection(body, FILES_THIS_PLAN_MAY_CHANGE_HEADING_RX, { possible: true });
  const definiteFolders = def.paths.filter((p) => p.endsWith('/'));
  const defSet = new Set(def.paths);
  const possible = pos.paths.filter(
    (p) => !defSet.has(p) && !definiteFolders.some((folder) => p.startsWith(folder)),
  );
  const invalid = [...def.invalid, ...pos.invalid];
  const possiblePresent = pos.sections > 0;
  if (possiblePresent && def.paths.length === 0) {
    invalid.push({
      line: `## ${FILES_THIS_PLAN_MAY_CHANGE_HEADING}`,
      reason:
        'possible-without-definite (the possible section needs a nonempty `## Files this plan changes` section beside it)',
      section: 'possible',
    });
  }
  return {
    present: def.sections > 0 || possiblePresent,
    definitePresent: def.sections > 0,
    possiblePresent,
    paths: [...new Set([...def.paths, ...possible])],
    invalid,
    definite: def.paths,
    possible,
    definiteEntries: def.entries,
  };
}
