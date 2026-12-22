#!/usr/bin/env node
// Plan 8138: a three-way merge driver for a JSON file family whose branches may each refresh only
// two evidence fields of its rows (vetapp: a page set's stored-copy `textSha256` and
// `renderedAt`), so two such branches merge without a text conflict. The family, its identity
// fields and the evidence field names come from `land.copyRefresh` in coord.config.json
// (null = driver off); no project nouns live here.
//
// Git calls it as `node scripts/coord/copy-refresh-merge-driver.mjs %O %A %B %P`. The pure
// functions below are also imported by the drain, which proves a branch's base-to-tip change is
// copy-only with the same strict reader:
// - readCopyRefreshDoc: one input, strictly. Valid JSON object whose canonical form
//   (`JSON.stringify(value, null, 2)` plus a newline, number text kept) equals the text byte for
//   byte, at a path matching the spec with identity fields equal to the path groups, with a row
//   list of objects whose key field is a unique non-empty string and whose evidence fields are
//   well formed.
// - copyOnlyChange: base to one side changes only the evidence fields of existing rows.
// - mergeCopyRefresh: both sides copy-only; per row the evidence pair is ONE value, and a row
//   changed on one side (or identically on both) takes that side. Competing values conflict;
//   a timestamp never decides.
// Anything else (invalid input, an empty base, a missing spec, any error) prints its reason,
// writes whole-file markers around the two sides' own bytes and exits 1. Git's line merge is
// never used.
import { writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadCoordConfig } from './coord-config.mjs';
import {
  canonical,
  decodeStrict,
  isObject,
  parse,
  readInputs,
  same,
  writeConflict,
} from './json-merge-driver-io.mjs';

// The command the registrar writes for the driver and the drain checks for (one spelling).
export const COPY_REFRESH_DRIVER_COMMAND =
  'node scripts/coord/copy-refresh-merge-driver.mjs %O %A %B %P';

const ABSENT = Symbol('absent');
const HEX64 = /^[0-9a-f]{64}$/;

/** `{ country, id }` when `path` matches the spec's pattern, else null. */
export function matchCopyRefreshPath(path, spec) {
  if (typeof path !== 'string') return null;
  const match = new RegExp(spec.pathPattern).exec(path.replaceAll('\\', '/'));
  const groups = match?.groups;
  if (!groups || typeof groups.country !== 'string' || typeof groups.id !== 'string') return null;
  return { country: groups.country, id: groups.id };
}

/** The parsed document, or throws an Error saying why the input is not a valid one. */
export function readCopyRefreshDoc(text, path, spec) {
  const ids = matchCopyRefreshPath(path, spec);
  if (!ids) throw new Error(`path ${path} does not match the copy-refresh pattern`);
  if (typeof text !== 'string' || !text.trim()) throw new Error('empty input');
  let doc;
  try {
    doc = parse(text);
  } catch (error) {
    throw new Error(`not valid JSON (${error.message})`);
  }
  if (!isObject(doc)) throw new Error('not a JSON object');
  if (canonical(doc) !== text) throw new Error('not in canonical two-space JSON form');
  if (doc[spec.identity.country] !== ids.country || doc[spec.identity.id] !== ids.id) {
    throw new Error(`${spec.identity.country}/${spec.identity.id} do not match the path ${path}`);
  }
  const rows = doc[spec.rows];
  if (!Array.isArray(rows)) throw new Error(`${spec.rows} is not a list`);
  const [first, second] = spec.evidence;
  const seen = new Set();
  for (const row of rows) {
    if (!isObject(row)) throw new Error(`a ${spec.rows} entry is not an object`);
    const key = row[spec.rowKey];
    if (typeof key !== 'string' || !key) throw new Error(`a row has no ${spec.rowKey}`);
    if (seen.has(key)) throw new Error(`duplicate ${spec.rowKey} ${key}`);
    seen.add(key);
    if (Object.hasOwn(row, first) && row[first] !== null && !HEX64.test(row[first] ?? '')) {
      throw new Error(`row ${key}: ${first} is not a 64-character lowercase hex string or null`);
    }
    if (Object.hasOwn(row, second) && row[second] !== null && typeof row[second] !== 'string') {
      throw new Error(`row ${key}: ${second} is not a string or null`);
    }
  }
  return doc;
}

const evidenceOf = (row, spec) =>
  spec.evidence.map((field) => (Object.hasOwn(row, field) ? row[field] : ABSENT));
const withoutEvidence = (row, spec) =>
  Object.fromEntries(Object.entries(row).filter(([key]) => !spec.evidence.includes(key)));

// Both docs already valid. Returns the number of rows whose evidence changed, or throws why the
// change is not evidence-only.
function diffRows(base, side, spec) {
  const without = (doc) => {
    const { [spec.rows]: _rows, ...rest } = doc;
    return rest;
  };
  if (!same(without(base), without(side))) throw new Error('a top-level value changed');
  const baseRows = base[spec.rows];
  const sideRows = side[spec.rows];
  if (baseRows.length !== sideRows.length) throw new Error('the row count changed');
  let changed = 0;
  baseRows.forEach((row, i) => {
    const other = sideRows[i];
    if (row[spec.rowKey] !== other[spec.rowKey]) throw new Error('the row order changed');
    if (!same(withoutEvidence(row, spec), withoutEvidence(other, spec))) {
      throw new Error(`row ${row[spec.rowKey]} changed outside ${spec.evidence.join(' and ')}`);
    }
    if (!same(evidenceOf(row, spec), evidenceOf(other, spec))) changed++;
  });
  return changed;
}

/** `{ ok: true, changedRows }` when `sideText` differs from `baseText` only in row evidence. */
export function copyOnlyChange(baseText, sideText, path, spec) {
  try {
    const base = readCopyRefreshDoc(baseText, path, spec);
    const side = readCopyRefreshDoc(sideText, path, spec);
    return { ok: true, changedRows: diffRows(base, side, spec) };
  } catch (error) {
    return { ok: false, reason: error?.message ?? String(error) };
  }
}

/** The merged canonical text of two copy-only branches, or `{ ok: false, reason }`. */
export function mergeCopyRefresh(baseText, oursText, theirsText, path, spec) {
  try {
    if (typeof baseText !== 'string' || !baseText.trim()) {
      throw new Error('no usable merge base (added on both sides)');
    }
    const base = readCopyRefreshDoc(baseText, path, spec);
    const ours = readCopyRefreshDoc(oursText, path, spec);
    const theirs = readCopyRefreshDoc(theirsText, path, spec);
    diffRows(base, ours, spec);
    diffRows(base, theirs, spec);
    const rows = base[spec.rows].map((baseRow, i) => {
      const [o, t] = [ours[spec.rows][i], theirs[spec.rows][i]];
      const [eb, eo, et] = [baseRow, o, t].map((row) => evidenceOf(row, spec));
      if (same(eo, et)) return o;
      if (same(eo, eb)) return t;
      if (same(et, eb)) return o;
      throw new Error(`row ${baseRow[spec.rowKey]} evidence changed differently on both sides`);
    });
    return { ok: true, text: canonical({ ...ours, [spec.rows]: rows }) };
  } catch (error) {
    return { ok: false, reason: error?.message ?? String(error) };
  }
}

// The repo the driver runs in: the git toplevel of the cwd, else this script's own repo.
function repoRoot() {
  try {
    // coord-git-repo-selector-waiver: a merge driver serves the repository Git runs it in, so the ambient GIT_DIR is the intended target
    return execFileSync('git', ['rev-parse', '--show-toplevel'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
  }
}

function main() {
  const [basePath, oursPath, theirsPath, path] = process.argv.slice(2);
  const { bytes, errors } = readInputs([basePath, oursPath, theirsPath]);
  try {
    if (errors.length) throw errors[0];
    const spec = loadCoordConfig(repoRoot()).land.copyRefresh;
    if (!spec) throw new Error('land.copyRefresh is not configured');
    const [base, ours, theirs] = bytes.map((buffer) => decodeStrict(buffer));
    const result = mergeCopyRefresh(base, ours, theirs, path, spec);
    if (!result.ok) throw new Error(result.reason);
    if (result.text !== ours) writeFileSync(oursPath, result.text);
  } catch (error) {
    console.error(`copy-refresh-merge-driver: ${error?.message ?? error}`);
    writeConflict(oursPath, bytes, 'copy-refresh-merge-driver');
    process.exitCode = 1;
  }
}

// Git runs this file as its merge driver; the drain imports the pure functions above.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
