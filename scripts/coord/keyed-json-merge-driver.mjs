#!/usr/bin/env node
// Plan 7197: a three-way merge driver for a JSON store whose entries are keyed, so two branches
// that each add, change or close a different entry merge without a text conflict.
//
// Called by git as `%O %A %B <container> [<idField>]`:
// - `<container>` is the top-level key that holds the entries, or `.` for the whole document.
// - With `<idField>` the container is a list of objects, each carrying a unique string id in that
//   field; without it the container is an object map whose values are objects.
//
// Rules, per key or id: added on one side is kept; added on both sides with an equal value is one
// entry; changed (or removed) on one side takes that side; changed differently on both sides, or
// changed on one side and removed on the other, is a conflict. Top-level keys other than the
// container merge three-way as whole values. Entries kept from the base keep the base's order;
// entries new on either side follow, a map's by key and a list's by its `date` field then its id,
// so the result is the same whichever side merges into which. The output is written as
// `JSON.stringify(value, null, 2)` plus a trailing newline, numbers keeping their source text.
// A conflict, or any input the driver cannot read as this shape (not UTF-8, not JSON, not the
// expected shape, a duplicate id, an unreadable file), prints its reason, writes whole-file
// markers around the two sides' own bytes and exits 1, so the person settling it sees both
// sides of every entry. Git's line merge is never used for the markers: it can conflict on one
// region while a keyed conflict elsewhere merged line by line with no marker (plan 7197 review).
import { writeFileSync } from 'node:fs';
import {
  canonical,
  decodeStrict,
  isObject as object,
  parse,
  readInputs,
  same,
  writeConflict,
} from './json-merge-driver-io.mjs';

const ABSENT = Symbol('absent');
// Three-way merge of one value; ABSENT stands for "not there".
function mergeValue(base, ours, theirs, what) {
  if (same(ours, theirs)) return ours;
  if (same(ours, base)) return theirs;
  if (same(theirs, base)) return ours;
  throw new Error(`${what} changed differently on both sides`);
}

function compareCodePoints(a, b) {
  const x = a[Symbol.iterator](),
    y = b[Symbol.iterator]();
  for (;;) {
    const p = x.next(),
      q = y.next();
    if (p.done || q.done) return p.done ? (q.done ? 0 : -1) : 1;
    const cp = p.value.codePointAt(0),
      cq = q.value.codePointAt(0);
    if (cp !== cq) return cp < cq ? -1 : 1;
  }
}

// The entries of one side as an ordered Map of key -> entry.
function entriesOf(container, idField) {
  const entries = new Map();
  if (idField) {
    if (!Array.isArray(container)) throw new Error('expected a list of entries');
    for (const entry of container) {
      const id = object(entry) ? entry[idField] : undefined;
      if (typeof id !== 'string') throw new Error(`expected an object with a string ${idField}`);
      if (entries.has(id)) throw new Error(`duplicate ${idField} ${id}`);
      entries.set(id, entry);
    }
  } else {
    if (!object(container)) throw new Error('expected an object map of entries');
    for (const [key, entry] of Object.entries(container)) {
      if (!object(entry)) throw new Error(`expected entry ${key} to be an object`);
      entries.set(key, entry);
    }
  }
  return entries;
}

function mergeTexts(texts, containerKey, idField) {
  if (!containerKey) throw new Error('expected a container argument');
  const whole = containerKey === '.';
  const emptyContainer = () => (idField ? [] : {});
  const docs = texts.map((text, index) => {
    if (index === 0 && !text.trim()) return whole ? emptyContainer() : {};
    const value = parse(text);
    if (!whole && !object(value)) throw new Error('expected a JSON object');
    return value;
  });
  const containers = docs.map((value, index) => {
    if (whole) return value;
    if (Object.hasOwn(value, containerKey)) return value[containerKey];
    if (index === 0 && !texts[0].trim()) return emptyContainer();
    throw new Error(`expected a ${containerKey} key`);
  });
  const [base, ours, theirs] = containers.map((container) => entriesOf(container, idField));
  const keys = [];
  for (const key of base.keys()) keys.push(key);
  const fresh = new Map();
  for (const side of [ours, theirs])
    for (const [key, entry] of side) if (!base.has(key)) fresh.set(key, entry);
  const sortKey = (key) => {
    const date = idField ? fresh.get(key).date : undefined;
    return [typeof date === 'string' ? date : '', key];
  };
  const freshKeys = [...fresh.keys()].sort((a, b) => {
    const [x, y] = [sortKey(a), sortKey(b)];
    return compareCodePoints(x[0], y[0]) || compareCodePoints(x[1], y[1]);
  });
  const merged = [];
  for (const key of [...keys, ...freshKeys]) {
    const get = (side) => (side.has(key) ? side.get(key) : ABSENT);
    const value = mergeValue(get(base), get(ours), get(theirs), `entry ${key}`);
    if (value !== ABSENT) merged.push([key, value]);
  }
  const container = idField ? merged.map(([, value]) => value) : Object.fromEntries(merged);
  if (whole) return canonical(container);

  // The other top-level keys: base order first, then keys new on either side by name.
  const [baseDoc, oursDoc, theirsDoc] = docs;
  const topKeys = Object.keys(baseDoc);
  const newTop = new Set();
  for (const side of [oursDoc, theirsDoc])
    for (const key of Object.keys(side)) if (!Object.hasOwn(baseDoc, key)) newTop.add(key);
  if (!Object.hasOwn(baseDoc, containerKey)) newTop.add(containerKey);
  const result = {};
  for (const key of [...topKeys, ...[...newTop].sort(compareCodePoints)]) {
    if (key === containerKey) {
      result[key] = container;
      continue;
    }
    const get = (side) => (Object.hasOwn(side, key) ? side[key] : ABSENT);
    const value = mergeValue(get(baseDoc), get(oursDoc), get(theirsDoc), `top-level key ${key}`);
    if (value !== ABSENT) result[key] = value;
  }
  return canonical(result);
}

function main() {
  const [basePath, oursPath, theirsPath, containerKey, idField] = process.argv.slice(2);
  const { bytes, errors } = readInputs([basePath, oursPath, theirsPath]);
  try {
    if (errors.length) throw errors[0];
    const texts = bytes.map((buffer) => decodeStrict(buffer));
    const output = mergeTexts(texts, containerKey, idField);
    if (output !== texts[1]) writeFileSync(oursPath, output);
  } catch (error) {
    console.error(`keyed-json-merge-driver: ${error?.message ?? error}`);
    writeConflict(oursPath, bytes, 'keyed-json-merge-driver');
    process.exitCode = 1;
  }
}

// Git runs this file as its merge driver; nothing imports it.
main();
