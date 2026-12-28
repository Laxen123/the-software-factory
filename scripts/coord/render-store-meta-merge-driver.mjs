#!/usr/bin/env node
// Plans 5594 S4 / 5604 S2: merge fields atomically; distinct render events select the
// later whole record, preserving first/last seen bounds and the union of sightings.
// One render instant with coverage that differs only by added sightings joins the two lists.
// Empty ancestors mean no base. Rank valid string last_seen values by instant (naive = UTC),
// ignore non-strings, and conflict on invalid strings. Preserve original JSON number text.
// Standalone Git driver (%O %A %B): conflicts exit 1 with merge-file markers, or whole-file
// markers if its text merge is clean. A launch failure leaves %A untouched.
import { readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { isDeepStrictEqual } from 'node:util';
import { parseRenderStoreTimestamp as timestamp } from './render-store-timestamp.mjs';
import { unionSightings } from './render-store-sightings.mjs';

const isObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value) && !JSON.isRawJSON(value);

// Writers append and drop the oldest of a full list, so a side may lack only a leading run of
// the base: it must still hold some of the base and be no shorter than it.
function keepsHistory(past, list) {
  const held = past.map((old) => list.some((now) => isDeepStrictEqual(old, now)));
  const from = held.indexOf(true);
  if (from < 0) return past.length === 0;
  return held.slice(from).every(Boolean) && (from === 0 || list.length >= past.length);
}

// The join of two visit lists over one render, or null when anything but visiting happened:
// coverage that differs elsewhere, a broken list, a base visit lost in any other way, or a cut that
// would have to choose between new visits without a time.
function joinVisits(base, ours, theirs) {
  if (!isObject(ours) || !isObject(theirs)) return null;
  const { sightings: a, ...restOfOurs } = ours;
  const { sightings: b, ...restOfTheirs } = theirs;
  if (!isDeepStrictEqual(restOfOurs, restOfTheirs)) return null;
  const past = isObject(base) && Object.hasOwn(base, 'sightings') ? base.sightings : undefined;
  const wellFormed = (list) =>
    Array.isArray(list) &&
    list.every(
      (entry) =>
        isObject(entry) &&
        // Missing or null is a visit nobody could time; any other value must be readable.
        (entry.renderedAt == null || Number.isFinite(timestamp(entry.renderedAt))),
    );
  // A side may lack the list only when the base lacks it too: otherwise it removed history.
  const lists = [a, b].filter((list) => list !== undefined);
  if (past === undefined) {
    if (!lists.every(wellFormed)) return null;
  } else if (
    !wellFormed(past) ||
    lists.length < 2 ||
    !lists.every((list) => wellFormed(list) && keepsHistory(past, list))
  )
    return null;
  const union = unionSightings(lists);
  const holds = (list, entry) => list.some((other) => isDeepStrictEqual(entry, other));
  // A side that dropped old visits shows that the writers cap the list. The join keeps their
  // length too, or the next visit would look shorter than its base and stop that merge. Like the
  // writers it drops what was written first: the base in its own order, then the added visits.
  if (past?.some((old) => lists.some((list) => !holds(list, old)))) {
    const added = union.filter((entry) => !holds(past, entry));
    const written = [...past.filter((old) => holds(union, old)), ...added];
    const length = Math.max(...lists.map((list) => list.length));
    // Past the base only the times tell which side's visit came first.
    if (added.length > length && added.some((entry) => entry.renderedAt == null)) return null;
    const kept = written.slice(-length);
    return { ...ours, sightings: union.filter((entry) => holds(kept, entry)) };
  }
  return { ...ours, sightings: union };
}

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
    if (!isObject(value)) {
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
    if (isObject(winner.capture_coverage)) {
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
    else {
      const sameRender = Number.isFinite(renderTimes[0]) && renderTimes[0] === renderTimes[1];
      value = key === 'capture_coverage' && sameRender ? joinVisits(o, a, b) : null;
      if (value === null) throw new Error(`conflicting metadata field: ${key}`);
    }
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
