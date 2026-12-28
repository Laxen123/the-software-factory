#!/usr/bin/env node
// Plan 5604: standalone semantic merge driver; preserve source numbers and conflict text.
//
// Plan 6374: with map `rows` the inputs are render-store index files (`_current.json`,
// `_superseded.json`). Each side is read through the index codec below (a side may be the
// pre-codec pretty shape or the compact codec-1 shape), rows are merged as the decoded rows
// every Python reader sees, and the result is written in the codec-1 layout, byte for byte
// what the project's Python index codec (lib_render_index_codec.py) writes for the same rows
// (pinned from both sides on one shared fixture pair). The codec half of this file mirrors
// that module rule for rule; its rule table is frozen.
//
// Plan 9106: two registered commands name a refusal ledger, and a disputed row there follows
// that ledger's own rule (LEDGER_RULES below). Every other map is merged as before. Plan 9205
// adds one case there: two browsers' first accepted visits to a page the base does not hold.
import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { isDeepStrictEqual } from 'node:util';
import { domainToASCII, fileURLToPath } from 'node:url';
import { parseRenderStoreTimestamp as timestamp } from './render-store-timestamp.mjs';
import { unionSightings } from './render-store-sightings.mjs';
const object = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value) && !JSON.isRawJSON(value);

// ---- index codec (mirror of lib_render_index_codec.py) ----
const CODEC_KEY = 'codec';
const EXCLUDE_KEY = '~x';
const ALL_RULES = '*';
const NOFILL = Symbol('nofill');
const raw = (text) => JSON.rawJSON(text);
const EMPTY_PRICE_HASH = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
const CA = ['meta', 'capture_audit'];
const CC = ['meta', 'capture_coverage'];
const FR = [...CC, 'frame'];
const RP = [...CC, 'repair'];
// Numbers are written as the Python text the encoder would read back (1 vs 1.0 differ).
const DEFAULTS = [
  ['r2', ['r2'], {}],
  ['m.sf', ['meta', 'screenshot_flags'], []],
  ['m.cp', ['meta', 'challengePage'], false],
  ['m.hs', ['meta', 'http_status'], raw('200')],
  ['m.ic', ['meta', 'images_incomplete_count'], raw('0')],
  ['m.ph', ['meta', 'priceHash'], EMPTY_PRICE_HASH],
  ['a.b', [...CA, 'bands'], []],
  ['a.d', [...CA, 'domPriceTextInBand'], false],
  ['a.r', [...CA, 'retake'], null],
  ['a.t', [...CA, 'tailBoundaryPx'], null],
  ['c.u', [...CC, 'unexplained'], []],
  ['c.rg', [...CC, 'regions'], []],
  ['c.sb', [...CC, 'stillBlind'], []],
  ['c.mr', [...CC, 'missReasons'], {}],
  ['c.rf', [...CC, 'revealFailures'], {}],
  ['c.sa', [...CC, 'sectionShotAmounts'], {}],
  ['c.c', [...CC, 'complete'], true],
  ['c.n', [...CC, 'named'], raw('0')],
  ['c.o', [...CC, 'obligations'], raw('0')],
  ['c.p', [...CC, 'photographed'], raw('0')],
  ['c.ps', [...CC, 'photographedShare'], raw('1.0')],
  ['f.ss', [...FR, 'sectionShots'], []],
  ['f.sc', [...FR, 'storedScale'], raw('1')],
  ['f.nw', [...FR, 'nativeWidth'], raw('1280')],
  ['p.a', [...RP, 'attempted'], false],
  ['p.ba', [...RP, 'blindAfter'], raw('0')],
  ['p.bb', [...RP, 'blindBefore'], raw('0')],
  ['p.k', [...RP, 'kept'], raw('1280')],
  ['p.w', [...RP, 'width'], raw('1600')],
];
const sameAs = (key) => (name, row, parent) => (Object.hasOwn(parent, key) ? parent[key] : NOFILL);
const DUPLICATES = [
  [
    'mr2',
    ['meta', 'r2'],
    (name, row) => (object(row.r2) && Object.keys(row.r2).length ? row.r2 : NOFILL),
  ],
  ['sh', ['meta', 'structuralHash'], (name) => name],
  ['fu', ['meta', 'final_url'], sameAs('source_url')],
  ['fs', ['meta', 'first_seen'], sameAs('rendered_at')],
  ['ls', ['meta', 'last_seen'], sameAs('rendered_at')],
  ['nh', [...FR, 'nativeHeight'], sameAs('fullPageHeight')],
];
const SIGHTING_HASH_RULE = 'ssh';
const RULES = [...DUPLICATES, ...DEFAULTS.map(([id, path, value]) => [id, path, () => value])];

const clone = (value) =>
  Array.isArray(value)
    ? value.map(clone)
    : object(value)
      ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, clone(item)]))
      : value;

// Equality that tells 1, 1.0 and true apart, as the JSON text (and lib_render_index_codec.strict_equal) does.
export function strictEqual(a, b) {
  if (JSON.isRawJSON(a) || JSON.isRawJSON(b))
    return JSON.isRawJSON(a) && JSON.isRawJSON(b) && a.rawJSON === b.rawJSON;
  if (Array.isArray(a) || Array.isArray(b))
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((item, i) => strictEqual(item, b[i]))
    );
  if (object(a) || object(b)) {
    if (!object(a) || !object(b)) return false;
    const keys = Object.keys(a);
    return (
      keys.length === Object.keys(b).length &&
      keys.every((key) => Object.hasOwn(b, key) && strictEqual(a[key], b[key]))
    );
  }
  return a === b;
}

const parentOf = (row, path) => {
  let node = row;
  for (const key of path.slice(0, -1)) {
    if (!object(node)) return null;
    node = Object.hasOwn(node, key) ? node[key] : undefined;
  }
  return object(node) ? node : null;
};
const sightingsOf = (row) => {
  const coverage = object(row.meta) ? row.meta.capture_coverage : undefined;
  const sightings = object(coverage) ? coverage.sightings : undefined;
  return Array.isArray(sightings) ? sightings : null;
};

export function decodeRow(name, row) {
  const excluded = row[EXCLUDE_KEY];
  delete row[EXCLUDE_KEY];
  if (Array.isArray(excluded) && excluded.length === 1 && excluded[0] === ALL_RULES) return row;
  const skip = new Set(Array.isArray(excluded) ? excluded : []);
  for (const [id, path, source] of RULES) {
    if (skip.has(id)) continue;
    const parent = parentOf(row, path);
    const leaf = path.at(-1);
    if (parent === null || Object.hasOwn(parent, leaf)) continue;
    const value = source(name, row, parent);
    if (value !== NOFILL) parent[leaf] = clone(value);
  }
  if (!skip.has(SIGHTING_HASH_RULE))
    for (const sighting of sightingsOf(row) ?? [])
      if (object(sighting) && !Object.hasOwn(sighting, 'structuralHash'))
        sighting.structuralHash = name;
  return row;
}

export function encodeRow(name, row) {
  const enc = clone(row);
  const excluded = [];
  for (const [id, path, source] of RULES) {
    const parent = parentOf(enc, path);
    if (parent === null) continue;
    const value = source(name, enc, parent);
    if (value === NOFILL) continue;
    const leaf = path.at(-1);
    if (!Object.hasOwn(parent, leaf)) excluded.push(id);
    else if (strictEqual(parent[leaf], value)) delete parent[leaf];
  }
  const sightings = (sightingsOf(enc) ?? []).filter(object);
  if (sightings.some((sighting) => !Object.hasOwn(sighting, 'structuralHash')))
    excluded.push(SIGHTING_HASH_RULE);
  else
    for (const sighting of sightings)
      if (strictEqual(sighting.structuralHash, name)) delete sighting.structuralHash;
  if (excluded.length) enc[EXCLUDE_KEY] = excluded.sort(compareCodePoints);
  if (!Object.hasOwn(row, EXCLUDE_KEY) && strictEqual(decodeRow(name, clone(enc)), row)) return enc;
  const whole = { ...clone(row), [EXCLUDE_KEY]: [ALL_RULES] };
  if (!strictEqual(decodeRow(name, clone(whole)), row))
    throw new Error(`index row ${name} carries the codec's own ${EXCLUDE_KEY} key`);
  return whole;
}

const encodable = (row) => object(row) && object(row.meta);

// The index as callers see it; a pre-codec index is returned as it is.
export function decodeIndex(index) {
  if (!object(index) || !Object.hasOwn(index, CODEC_KEY)) return index;
  const codec = index[CODEC_KEY];
  if (!(JSON.isRawJSON(codec) ? codec.rawJSON === '1' : codec === 1))
    throw new Error('unsupported index codec');
  delete index[CODEC_KEY];
  if (object(index.rows))
    for (const [name, row] of Object.entries(index.rows)) if (encodable(row)) decodeRow(name, row);
  return index;
}

// Python's sort_keys order: by code point.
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

// json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(",", ":")).
export function compact(value) {
  if (JSON.isRawJSON(value)) return value.rawJSON;
  if (Array.isArray(value)) return `[${value.map(compact).join(',')}]`;
  if (object(value))
    return `{${Object.keys(value)
      .sort(compareCodePoints)
      .map((key) => `${JSON.stringify(key)}:${compact(value[key])}`)
      .join(',')}}`;
  return JSON.stringify(value);
}

// lib_render_index_codec.encode_index (no sightings leave a row here: only the Python
// writer knows which batches are in the R2 log).
export function encodeIndexText(index) {
  const out = { ...index, [CODEC_KEY]: raw('1') };
  const rows = Object.create(null);
  for (const [name, row] of Object.entries(index.rows))
    rows[name] = encodable(row) ? encodeRow(name, row) : row;
  out.rows = rows;
  const parts = Object.keys(out)
    .sort(compareCodePoints)
    .map((key) => {
      if (key !== 'rows') return `${JSON.stringify(key)}:${compact(out[key])}`;
      const names = Object.keys(rows).sort(compareCodePoints);
      if (!names.length) return '"rows":{}';
      return `"rows":{\n${names.map((name) => `${JSON.stringify(name)}:${compact(rows[name])}`).join(',\n')}\n}`;
    });
  return `{${parts.join(',')}}\n`;
}

// A row with its stored sightings left out, for the equal-but-for-sightings merge rule.
const withoutSightings = (row) => {
  if (sightingsOf(row) === null) return row;
  const { sightings: _dropped, ...coverage } = row.meta.capture_coverage;
  return { ...row, meta: { ...row.meta, capture_coverage: coverage } };
};

// ---- the refusal ledgers (plan 9106) ----
// Every registered engine, and whether it is a browser: each may write an accepted visit.
// Mirrors ENGINE_DESCRIPTORS in lib_render_engines.py (a test reads both).
export const LEDGER_ENGINES = new Map([
  ['firecrawl', false],
  ['playwright', true],
  ['chrome-devtools-mcp', false],
  ['webkit', true],
  ['chrome', true],
  ['section-crop', false],
  ['bare-http', false],
]);
// The fields lib_artefacts._put_render_integrity_record and _put_scope_record write.
const INTEGRITY_FIELDS = [
  'url',
  'source_url',
  'final_url',
  'verdict',
  'reason',
  'rendered_at',
  'engine',
  'http_status',
  'classification',
  'redesignation_candidate_url',
  'recorded_at',
];
const SCOPE_FIELDS = ['url', 'at', 'code', 'section', 'reason'];

const need = (ok, why) => {
  if (!ok) throw new Error(why);
};
const needFields = (row, fields, side) =>
  need(
    Object.keys(row).length === fields.length && fields.every((key) => Object.hasOwn(row, key)),
    `the ${side} row does not hold exactly the writer's fields`,
  );
const needTime = (row, field, side) => {
  const at = timestamp(row[field]);
  need(Number.isFinite(at), `the ${side} row's ${field} is not a time`);
  return at;
};
const isText = (value) => typeof value === 'string' && value !== '';

// _render_integrity.norm_page_url for an address with a scheme: no scheme, port, user, www or
// fragment, IDNA host, lower case, no trailing slash, query kept. Anything else is null.
export function ledgerPageKey(url) {
  if (typeof url !== 'string') return null;
  const parts = /^[a-z][a-z\d+.-]*:\/\/([^/?#[\]]*)([^?#]*)(?:\?([^#]*))?(?:#.*)?$/i.exec(
    url.trim(),
  );
  if (!parts) return null;
  const [, authority, path, query] = parts;
  let host = authority
    .slice(authority.lastIndexOf('@') + 1)
    .replace(/:\d*$/, '')
    .toLowerCase()
    .replace(/^\.+|\.+$/g, '')
    .replace(/^www\./, '');
  if (/[^\0-\x7f]/.test(host)) host = domainToASCII(host);
  if (!host) return null;
  return host + path.replace(/\/+$/, '').toLowerCase() + (query ? `?${query.toLowerCase()}` : '');
}

// What one integrity row proves, or an error naming why it proves nothing.
function integrityEvidence(key, row, side) {
  needFields(row, INTEGRITY_FIELDS, side);
  need(
    row.url === key && ledgerPageKey(row.source_url) === key,
    `the ${side} row is for another address`,
  );
  need(LEDGER_ENGINES.has(row.engine), `the ${side} row's engine is unknown`);
  const at = needTime(row, 'rendered_at', side);
  need(needTime(row, 'recorded_at', side) >= at, `the ${side} row was recorded before its visit`);
  const empty = (...fields) =>
    need(
      fields.every((field) => row[field] === null),
      `the ${side} row holds ${fields.join(', ')} that its verdict does not`,
    );
  if (row.verdict === null) {
    need(row.reason === 'render accepted', `the ${side} row is no accepted visit`);
    empty('final_url', 'http_status', 'classification', 'redesignation_candidate_url');
  } else {
    need(row.verdict === 'challenge_page', `the ${side} row is a refusal: ${compact(row.verdict)}`);
    empty('classification', 'redesignation_candidate_url');
    need(
      isText(row.reason) &&
        (row.final_url === null || isText(row.final_url)) &&
        (row.http_status === null ||
          (JSON.isRawJSON(row.http_status) && /^[1-5]\d\d$/.test(row.http_status.rawJSON))),
      `the ${side} row is no complete challenge`,
    );
  }
  return { row, at, accepted: row.verdict === null, browser: LEDGER_ENGINES.get(row.engine) };
}

// The later of two rows that are both at least as new as their base; a tie is no order.
function laterRow(base, a, b, field) {
  need(!base || (a.at >= base.at && b.at >= base.at), `a side's ${field} is older than its base`);
  need(a.at !== b.at, `the two sides' ${field} cannot be told apart`);
  return a.at > b.at ? [a, b] : [b, a];
}

// Two engines saw one page. The later row wins whole when nothing the earlier one proves is
// lost: both visits were accepted, or a browser met a challenge after a browser's accepted
// visit. No accepted visit clears another engine's refusal here, because a relay (Firecrawl)
// echoes the requested address and cannot see a redirect. One engine on both sides is left to
// the ordinary time order.
//
// Plan 9205: the base ledger may not hold the page at all, and then it says nothing about it.
// When both sides hold a browser's accepted visit, neither carries a live warning that the
// later one could hide, so the later one wins. `absentInBase` says that a ledger was there and
// did not hold the page; a blank one proves nothing about it.
function integrityLedgerRow(key, base, a, b, absentInBase) {
  if (isDeepStrictEqual(a.engine, b.engine)) return undefined;
  if (!base) {
    need(absentInBase, 'the two sides have no common earlier row');
    const sides = [integrityEvidence(key, a, 'ours'), integrityEvidence(key, b, 'theirs')];
    need(
      sides.every((side) => side.accepted && side.browser),
      "a page new to the ledger needs two browsers' accepted visits",
    );
    need(a.source_url === b.source_url, 'the two sides visited different addresses');
    return laterRow(null, ...sides, 'rendered_at')[0].row;
  }
  const from = integrityEvidence(key, base, 'base');
  const [later, earlier] = laterRow(
    from,
    integrityEvidence(key, a, 'ours'),
    integrityEvidence(key, b, 'theirs'),
    'rendered_at',
  );
  need(from.accepted, `the base row is a refusal: ${from.row.verdict}`);
  need(
    earlier.accepted,
    `a ${later.row.engine} visit cannot replace the ${earlier.row.engine} ${earlier.row.verdict}`,
  );
  need(
    later.accepted || (later.browser && earlier.browser),
    `a ${later.row.engine} ${later.row.verdict} cannot replace the ${earlier.row.engine} visit`,
  );
  return later.row;
}

// Two observations of one boundary decision: the later one, and only when the decision is the
// same. Time alone could hide a changed decision. The key is lib_pricelist_scope.norm_url's.
function scopeLedgerRow(key, base, a, b) {
  need(
    /^[a-z][a-z\d+.-]*:\/\/[^/?#\s]+(?:[^?#\s]*[^/?#\s])?(?:\?[^#\s]+)?$/.test(key),
    'not a page key',
  );
  const read = (row, side) => {
    needFields(row, SCOPE_FIELDS, side);
    need(row.url === key, `the ${side} row is for another address`);
    return { row, at: needTime(row, 'at', side) };
  };
  const from = base && read(base, 'base');
  const [ours, theirs] = [read(a, 'ours'), read(b, 'theirs')];
  need(
    isDeepStrictEqual({ ...a, at: null }, { ...b, at: null }),
    'the two sides hold different decisions',
  );
  return laterRow(from, ours, theirs, 'at')[0].row;
}

// Keyed by the map and fields of the registered command. The integrity command is the one
// registered since plan 5604, so a shared .git/config written by an older checkout still
// selects the rule. `scope:at` names no field on purpose: a driver from before this rule
// finds no time there and stops instead of ordering two decisions by time alone.
const LEDGER_RULES = {
  '. rendered_at,recorded_at': integrityLedgerRow,
  '. scope:at': scopeLedgerRow,
};

function main() {
  const [basePath, oursPath, theirsPath, mapPath, timestampField] = process.argv.slice(2);
  const ledgerRule = LEDGER_RULES[`${mapPath} ${timestampField}`];
  let inputsReadable = false;
  let texts;
  try {
    texts = [basePath, oursPath, theirsPath].map((path) => readFileSync(path, 'utf8'));
    inputsReadable = true;
    const indexFile = mapPath === 'rows';
    const [base, ours, theirs] = texts.map((text, index) => {
      const value = JSON.parse(index === 0 && !text.trim() ? '{}' : text, (key, value, ctx) =>
        typeof value === 'number' ? JSON.rawJSON(ctx.source) : value,
      );
      if (!object(value)) throw new Error('expected a JSON object');
      return indexFile ? decodeIndex(value) : value;
    });
    if (!mapPath || !timestampField) throw new Error('expected map path and timestamp field');
    const timestampFields = timestampField.split(',');
    const absent = Symbol('absent');
    // A dotted field names a nested clock (plan 6236: `meta.last_seen`); `a|b` takes, per row,
    // the first alternative that parses as a time. That is the store's own freshness idiom
    // (lib_artefacts._ror_freshness_at: last_seen when a sighting advanced it, else the
    // first-mint rendered_at), so a legacy row with no last_seen still has a clock.
    const at = (row, field) =>
      field
        .split('|')
        .map((path) => timestamp(path.split('.').reduce((value, key) => value?.[key], row)))
        .find(Number.isFinite);
    // Plan 6374 (review r1): the clock picks the newer row whole, but sightings the older
    // row still holds may be in no R2 log yet (a failed upload), so they move onto the
    // newer row instead of being lost. The next writer logs them and caps the history.
    const carrySightings = (winner, loser) => {
      if (!indexFile || !object(winner) || !object(loser)) return winner;
      const kept = sightingsOf(winner) ?? [];
      const sightings = unionSightings([sightingsOf(loser), kept], strictEqual);
      if (strictEqual(sightings, kept) || !object(winner.meta)) return winner;
      const coverage = object(winner.meta.capture_coverage) ? winner.meta.capture_coverage : {};
      return { ...winner, meta: { ...winner.meta, capture_coverage: { ...coverage, sightings } } };
    };
    const get = (obj, key) => (Object.hasOwn(obj, key) ? obj[key] : absent);
    const merge = (o, a, b, row = false, key = '') => {
      if (isDeepStrictEqual(a, b)) return a;
      if (isDeepStrictEqual(a, o)) return b;
      if (isDeepStrictEqual(b, o)) return a;
      if (!row) throw new Error('conflicting top-level field');
      if (a === absent) return b;
      if (b === absent) return a;
      const settled = ledgerRule?.(
        key,
        o === absent ? null : o,
        a,
        b,
        o === absent && texts[0].trim() !== '',
      );
      if (settled) return settled;
      if (
        object(a) &&
        object(b) &&
        Object.hasOwn(a, 'engine') &&
        Object.hasOwn(b, 'engine') &&
        !isDeepStrictEqual(a.engine, b.engine)
      )
        throw new Error('conflicting row engines');
      // Plan 6374: the same capture with its sightings still in the row on one side and
      // already moved to the R2 log on the other keeps the side that still holds them.
      if (
        indexFile &&
        object(a) &&
        object(b) &&
        !sightingsOf(a)?.length !== !sightingsOf(b)?.length &&
        strictEqual(withoutSightings(a), withoutSightings(b))
      )
        return sightingsOf(a)?.length ? a : b;
      for (const field of timestampFields) {
        const x = at(a, field),
          y = at(b, field);
        if (!Number.isFinite(x) || !Number.isFinite(y))
          throw new Error('conflicting row timestamps');
        if (x !== y) return x > y ? carrySightings(a, b) : carrySightings(b, a);
      }
      throw new Error('conflicting row timestamps');
    };
    const maps = [base, ours, theirs].map((side, index) => {
      const map = mapPath === '.' ? side : index === 0 && !texts[0].trim() ? {} : side[mapPath];
      if (!object(map) || Object.values(map).some((row) => !object(row)))
        throw new Error('expected object map and rows');
      return map;
    });
    const keys = new Set(maps.flatMap(Object.keys));
    const resultMap = Object.create(null);
    const refused = [];
    for (const key of [...keys].sort()) {
      let value;
      try {
        value = merge(...maps.map((map) => get(map, key)), true, key);
      } catch (error) {
        if (!ledgerRule) throw error;
        refused.push(`${key}: ${error.message}`);
        continue;
      }
      if (value !== absent) resultMap[key] = value;
    }
    if (refused.length) {
      for (const line of refused) console.error(`refusal ledger not merged, ${line}`);
      throw new Error('conflicting ledger rows');
    }
    const result = Object.create(null);
    if (mapPath === '.') Object.assign(result, resultMap);
    else {
      for (const key of new Set([
        ...Object.keys(ours),
        ...Object.keys(theirs),
        ...Object.keys(base),
      ])) {
        const value =
          key === mapPath
            ? resultMap
            : merge(...[base, ours, theirs].map((side) => get(side, key)));
        if (value !== absent) result[key] = value;
      }
    }
    const output = indexFile
      ? encodeIndexText(result)
      : JSON.stringify(result, null, 2) + (texts[1].endsWith('\n') ? '\n' : '');
    if (output !== texts[1]) writeFileSync(oursPath, output);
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
}

// Run as git's driver; importing it (the test) only loads the codec. Both sides are
// realpaths, so a checkout reached through a junction or symlink still runs the merge:
// a driver that silently did nothing would let git keep `ours` and drop theirs' rows.
const invokedDirectly = () => {
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
};
if (process.argv[1] && invokedDirectly()) main();
