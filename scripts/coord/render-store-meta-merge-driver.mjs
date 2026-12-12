#!/usr/bin/env node
// Plans 5594 S4 / 5604 S2: merge fields atomically; distinct render events select the
// later whole record, preserving first/last seen bounds and the union of sightings.
// Empty ancestors mean no base. Rank valid string last_seen values by instant (naive = UTC),
// ignore non-strings, and conflict on invalid strings. Preserve original JSON number text.
// Standalone Git driver (%O %A %B): conflicts exit 1 with merge-file markers, or whole-file
// markers if its text merge is clean. A launch failure leaves %A untouched.
import { readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { isDeepStrictEqual } from 'node:util';
import { parseRenderStoreTimestamp as timestamp } from './render-store-timestamp.mjs';
import { unionSightings } from './render-store-sightings.mjs';

const [basePath, oursPath, theirsPath] = process.argv.slice(2);
let inputsReadable = false;
let texts;
try {
  texts = [basePath, oursPath, theirsPath].map((path) => readFileSync(path, 'utf8'));
  inputsReadable = true;
  const [base, ours, theirs] = texts.map((text, index) => {
    const value = JSON.parse(index === 0 && !text.trim() ? '{}' : text, (key, value, ctx) =>
      typeof value === 'number' ? JSON.rawJSON(ctx.source) : value,
    );
    if (
      value === null ||
      Array.isArray(value) ||
      JSON.isRawJSON(value) ||
      typeof value !== 'object'
    ) {
      throw new Error('metadata must be a JSON object');
    }
    return value;
  });
  const renderTimes = [ours, theirs].map((side) => timestamp(side.rendered_at));
  const rerenders =
    (texts[0].trim()
      ? !isDeepStrictEqual(ours, base) && !isDeepStrictEqual(theirs, base)
      : !isDeepStrictEqual(ours, theirs)) &&
    renderTimes.every(Number.isFinite) &&
    renderTimes[0] !== renderTimes[1];
  const winner = renderTimes[0] > renderTimes[1] ? ours : theirs;
  const absent = Symbol('absent');
  const get = (obj, key) => (Object.hasOwn(obj, key) ? obj[key] : absent);
  const merged = Object.create(null);
  // Base-only keys are visited for conflict detection, but can only be deleted.
  const keys = new Set([...Object.keys(ours), ...Object.keys(theirs), ...Object.keys(base)]);
  if (rerenders) {
    Object.assign(merged, winner);
    const firstSeen = [ours.first_seen, theirs.first_seen, base.first_seen]
      .filter((value) => Number.isFinite(timestamp(value)))
      .sort((a, b) => timestamp(a) - timestamp(b));
    if (firstSeen.length) merged.first_seen = firstSeen[0];
    if (
      winner.capture_coverage &&
      typeof winner.capture_coverage === 'object' &&
      !Array.isArray(winner.capture_coverage) &&
      !JSON.isRawJSON(winner.capture_coverage)
    ) {
      const sides = renderTimes[0] < renderTimes[1] ? [ours, theirs] : [theirs, ours];
      const sightings = unionSightings(sides.map((side) => side.capture_coverage?.sightings));
      merged.capture_coverage = { ...winner.capture_coverage, sightings };
    }
  }
  for (const key of keys) {
    if (rerenders && key !== 'last_seen') continue;
    const [o, a, b] = [base, ours, theirs].map((obj) => get(obj, key));
    let value;
    const ranked =
      key === 'last_seen'
        ? [o, a, b]
            .filter((v) => typeof v === 'string')
            .map((v) => {
              const time = timestamp(v);
              if (!Number.isFinite(time)) throw new Error('unparseable last_seen');
              return { value: v, time };
            })
        : [];
    if (ranked.length) {
      value = ranked.reduce((latest, v) => (v.time > latest.time ? v : latest)).value;
    } else if (isDeepStrictEqual(a, b)) value = a;
    else if (isDeepStrictEqual(a, o)) value = b;
    else if (isDeepStrictEqual(b, o)) value = a;
    else throw new Error(`conflicting metadata field: ${key}`);
    if (value !== absent) merged[key] = value;
  }
  // Compare plain objects: the accumulator has no prototype so __proto__ is safe too.
  const result = { ...merged };
  if (!isDeepStrictEqual(result, ours)) {
    const text = isDeepStrictEqual(result, theirs)
      ? texts[2]
      : JSON.stringify(merged, null, 2) + (texts[1].endsWith('\n') ? '\n' : '');
    writeFileSync(oursPath, text);
  }
} catch {
  if (inputsReadable) {
    // Keep Git's markers on a text conflict; a clean text merge still needs markers
    // for the semantic conflict, using the original side texts rather than its output.
    // coord-git-repo-selector-waiver: invoked by git during its merge; git's repo-selector environment identifies the intended repository
    const merge = spawnSync('git', [
      'merge-file',
      '-L',
      'ours',
      '-L',
      'base',
      '-L',
      'theirs',
      oursPath,
      basePath,
      theirsPath,
    ]);
    if (merge.status === 0) {
      const withNewline = (text) => (text.endsWith('\n') ? text : `${text}\n`);
      writeFileSync(
        oursPath,
        `<<<<<<< ours\n${withNewline(texts[1])}=======\n${withNewline(texts[2])}>>>>>>> theirs\n`,
      );
    }
  }
  process.exitCode = 1;
}
