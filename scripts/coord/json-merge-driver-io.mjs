// Shared input and output handling for the JSON merge drivers (plans 7197, 8138): strict UTF-8
// decoding, a parse that keeps number source text, key-order-insensitive equality, the canonical
// serialisation, and the whole-file conflict markers. Imports only node builtins.
import { readFileSync, writeFileSync } from 'node:fs';

const strictUtf8 = new TextDecoder('utf-8', { fatal: true });

/** Strict UTF-8 text of a buffer; throws on an invalid sequence. */
export const decodeStrict = (buffer) => strictUtf8.decode(buffer);

/** A file's bytes, or an empty buffer with the error pushed onto `errors` when unreadable. */
export function readBytes(path, errors) {
  try {
    return readFileSync(path);
  } catch (error) {
    errors.push(error);
    return Buffer.alloc(0);
  }
}

/** Reads the three driver inputs; a read error is thrown after all three were tried. */
export function readInputs(paths) {
  const errors = [];
  const bytes = paths.map((path) => readBytes(path, errors));
  return { bytes, errors };
}

/** JSON.parse keeping each number's source text as a raw-JSON value. */
export const parse = (text) =>
  JSON.parse(text, (key, value, ctx) =>
    typeof value === 'number' ? JSON.rawJSON(ctx.source) : value,
  );

/** A plain JSON object (not null, an array or a raw number). */
export const isObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value) && !JSON.isRawJSON(value);

// Equality on parsed JSON: object key order is ignored, number text is not (1 and 1.0 differ).
export function same(a, b) {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (JSON.isRawJSON(a) || JSON.isRawJSON(b))
    return JSON.isRawJSON(a) && JSON.isRawJSON(b) && a.rawJSON === b.rawJSON;
  if (Array.isArray(a) || Array.isArray(b))
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((item, i) => same(item, b[i]))
    );
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length &&
    keys.every((key) => Object.hasOwn(b, key) && same(a[key], b[key]))
  );
}

/** The canonical text of a parsed value: two-space JSON plus a trailing newline. */
export const canonical = (value) => `${JSON.stringify(value, null, 2)}\n`;

/** Whole-file conflict markers around both sides' own bytes (a newline added where missing). */
export function conflictMarkers(oursBytes, theirsBytes) {
  const newline = Buffer.from('\n');
  const side = (buffer) =>
    buffer.length && buffer.at(-1) !== 0x0a ? Buffer.concat([buffer, newline]) : buffer;
  return Buffer.concat([
    Buffer.from('<<<<<<< ours\n'),
    side(oursBytes),
    Buffer.from('=======\n'),
    side(theirsBytes),
    Buffer.from('>>>>>>> theirs\n'),
  ]);
}

/** Writes the markers to `oursPath`; a failed write is reported on stderr under `label`. */
export function writeConflict(oursPath, bytes, label) {
  try {
    writeFileSync(oursPath, conflictMarkers(bytes[1], bytes[2]));
  } catch (writeError) {
    console.error(`${label}: could not write markers (${writeError.message})`);
  }
}
