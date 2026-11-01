// scripts/parse-flags.test.mjs (plan 2514)
// Direct unit coverage for the shared CLI-flag machinery in parse-flags.mjs. parseFlags
// itself is already exercised indirectly through its many callers' own test suites
// (claim-plan.test.mjs, move-plan.test.mjs, etc.) — this file is the home for assertOneOf,
// the shared closed-vocabulary validator plan 2514 extracted from four hand-rolled copies.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assertOneOf, parseFlags } from './parse-flags.mjs';

test('assertOneOf: a valid value passes through unchanged', () => {
  assert.equal(assertOneOf('b', ['a', 'b', 'c'], { label: 'letter' }), 'b');
});

test('assertOneOf: an invalid value throws, naming the label, the value, and the full list', () => {
  assert.throws(
    () => assertOneOf('z', ['a', 'b', 'c'], { label: 'letter' }),
    (e) => {
      assert.match(e.message, /invalid letter "z"/);
      assert.match(e.message, /One of: a, b, c/);
      return true;
    },
  );
});

test('assertOneOf: undefined/missing value throws the same shape as any other miss', () => {
  assert.throws(
    () => assertOneOf(undefined, ['a', 'b'], { label: 'mode' }),
    /invalid mode "undefined"\. One of: a, b/,
  );
});

test("assertOneOf: an optional prefix folds a script's own lead-in into the thrown message, so a CLI catch block never re-derives it", () => {
  assert.throws(
    () => assertOneOf('z', ['a', 'b'], { label: 'mode', prefix: 'my-script' }),
    (e) => {
      assert.equal(e.message, 'my-script: invalid mode "z". One of: a, b');
      return true;
    },
  );
});

test('assertOneOf: no prefix ⇒ the raw unified message, unchanged from the no-prefix behavior', () => {
  assert.throws(
    () => assertOneOf('z', ['a', 'b'], { label: 'mode' }),
    (e) => {
      assert.equal(e.message, 'invalid mode "z". One of: a, b');
      return true;
    },
  );
});

test('parseFlags: value/boolean/positional dispatch (sanity — full semantics pinned by callers)', () => {
  const { positionals, flags } = parseFlags(['foo', '--dry', '--slug', 'bar'], {
    label: 'test',
    value: ['slug'],
    boolean: ['dry'],
  });
  assert.deepEqual(positionals, ['foo']);
  assert.deepEqual(flags, { dry: true, slug: 'bar' });
});

test('parseFlags: requireValues makes an end-of-argv value flag throw, opt-in only (plan 2734)', () => {
  const spec = { label: 'battery-lock', value: ['tier'] };
  // DEFAULT (unchanged, and pinned by coord-git.test.mjs): the key is SET with an `undefined`
  // value, which is the only way a caller can tell "absent" from "present but valueless".
  const lax = parseFlags(['path', '--tier'], spec);
  assert.ok('tier' in lax.flags);
  assert.equal(lax.flags.tier, undefined);
  // OPT-IN: for the callers that read flags with `??`/`!= null` — almost all of them — that stored
  // `undefined` reads as absent and the malformed request silently takes the DEFAULT.
  assert.throws(
    () => parseFlags(['path', '--tier'], { ...spec, requireValues: true }),
    (e) => {
      assert.match(
        e.message,
        /battery-lock: flag --tier is missing its value \(end of arguments\)/,
      );
      return true;
    },
  );
  // Strict mode also covers the EMPTY and whitespace-only shapes (review round 5): `''` is falsy
  // but not nullish, so it slips past `??` defaulting exactly like the missing case and lands as a
  // real value — a path, a branch name. The lax default still yields `''`, which stays a legitimate
  // caller-visible empty string for the callers that want one.
  const strict = { ...spec, boolean: ['json'], requireValues: true };
  assert.equal(parseFlags(['--tier', 'overflow'], strict).flags.tier, 'overflow');
  assert.equal(parseFlags(['--tier='], spec).flags.tier, '');
  for (const argv of [['--tier='], ['--tier', ''], ['--tier', '   ']]) {
    assert.throws(
      () => parseFlags(argv, strict),
      /flag --tier is missing its value \(got "/,
      `strict mode must refuse ${JSON.stringify(argv)}`,
    );
  }
  // A flag-shaped value is NOT strict mode's business — the parser cannot know whether a caller
  // legitimately accepts one, so assertFlagValue owns that shape at the call sites that don't.
  assert.equal(parseFlags(['--tier', '--json'], strict).flags.tier, '--json');
  // Boolean/optional flags at the end of argv stay legal under strict mode.
  assert.deepEqual(parseFlags(['--json'], strict).flags, { json: true });
});

const strictParse = (argv, strict, spec = {}) =>
  parseFlags(argv, { label: 'test', ...spec, strict });

test('strict: subcommands declare arity and positional choices', () => {
  const strict = { subcommands: { run: { min: 1, max: 1, choices: [['yes']] } } };
  assert.equal(strictParse(['run', 'yes'], strict, { subcommand: true }).cmd, 'run');
  for (const argv of [['no'], ['run'], ['run', 'yes', 'extra'], ['run', 'no']])
    assert.throws(() => strictParse(argv, strict, { subcommand: true }));
});

test('strict: each subcommand owns its flags of every kind', () => {
  const strict = {
    subcommands: {
      run: { value: ['name'], boolean: ['dry'], multi: ['paths'], optional: ['adopt'] },
      show: {},
    },
  };
  assert.deepEqual(
    strictParse(['run', '--name', 'x', '--dry', '--adopt=b', '--paths', 'a'], strict, {
      subcommand: true,
    }).flags,
    { name: 'x', dry: true, adopt: 'b', paths: ['a'] },
  );
  for (const flag of ['--name=x', '--dry', '--paths=a', '--adopt'])
    assert.throws(() => strictParse(['show', flag], strict, { subcommand: true }), /not allowed/);
});

test('strict: non-subcommand positional arity', () => {
  for (const argv of [[], ['a', 'b']])
    assert.throws(() => strictParse(argv, { positionals: { min: 1, max: 1 } }));
});

for (const [feature, domain, good, bad] of [
  ['pattern', { pattern: /^ok$/g }, 'ok', 'no'],
  ['oneOf', { oneOf: ['ok'] }, 'ok', 'no'],
  ['int', { int: true }, '2', '2.1'],
  ['seconds', { seconds: true }, '0.5', 'Infinity'],
  ['min/max', { seconds: true, min: 1, max: 2 }, '1.5', '3'],
])
  test(`strict: ${feature} validates without converting strings`, () => {
    const strict = { domains: { x: domain } };
    assert.equal(strictParse([`--x=${good}`], strict, { value: ['x'] }).flags.x, good);
    assert.throws(() => strictParse([`--x=${bad}`], strict, { value: ['x'] }));
    if (feature === 'min/max')
      assert.throws(() => strictParse(['--x=0'], strict, { value: ['x'] }));
  });

test('strict: aliases canonicalise before oneOf', () => {
  assert.equal(
    strictParse(
      ['--lane', 'sonnet'],
      {
        aliases: { lane: { sonnet: 'claude', fable: 'claude' } },
        domains: { lane: { oneOf: ['claude'] } },
      },
      { value: ['lane'] },
    ).flags.lane,
    'claude',
  );
});

test('strict: required flags', () => {
  assert.throws(() => strictParse([], { required: ['x'] }), /missing required flag --x/);
  assert.doesNotThrow(() => strictParse(['--x'], { required: ['x'] }, { boolean: ['x'] }));
});

test('strict: exclusive groups', () => {
  assert.throws(
    () => strictParse(['--a', '--b'], { exclusive: [['a', 'b']] }, { boolean: ['a', 'b'] }),
    /mutually exclusive/,
  );
});

test('strict: requires accepts single names and lists', () => {
  for (const needs of ['b', ['b', 'c']]) {
    const strict = { requires: { a: needs } };
    assert.throws(() => strictParse(['--a'], strict, { boolean: ['a', 'b', 'c'] }), /requires --b/);
    assert.doesNotThrow(() =>
      strictParse(['--a', '--b', '--c'], strict, { boolean: ['a', 'b', 'c'] }),
    );
  }
});

test('strict: refuseFlagValues trims next tokens and permits joined escapes', () => {
  const strict = { refuseFlagValues: true };
  for (const value of ['--literal', ' -x'])
    assert.throws(
      () => strictParse(['--reason', value], strict, { value: ['reason'] }),
      /flag-shaped/,
    );
  assert.equal(
    strictParse(['--reason=--literal'], strict, { value: ['reason'] }).flags.reason,
    '--literal',
  );
});

test('strict: requireValues checks every multi occurrence and empty lists', () => {
  for (const argv of [
    ['--paths'],
    ['--paths', '--paths', 'ok'],
    ['--paths=', '--paths', 'ok'],
    ['--paths', 'ok', '--paths'],
  ])
    assert.throws(
      () => strictParse(argv, { requireValues: true }, { multi: ['paths'] }),
      /missing its value/,
    );
});

test('strict: list mode splits, trims and drops empties', () => {
  assert.deepEqual(
    strictParse(['--paths', 'a, b,, '], { list: ['paths'] }, { value: ['paths'] }).flags.paths,
    ['a', 'b'],
  );
});

test('strict: retired flags and positional verbs carry hints', () => {
  const strict = { retired: { '--old': 'use --new', old: 'use new' } };
  assert.throws(() => strictParse(['--old=x'], strict), /--old is retired: use --new/);
  assert.throws(
    () => strictParse(['--old=x'], strict, { value: ['old'] }),
    /--old is retired: use --new/,
  );
  assert.throws(() => strictParse(['old'], strict), /old is retired: use new/);
  assert.throws(
    () => strictParse(['old'], strict, { subcommand: true }),
    /old is retired: use new/,
  );
});

test('strict: every failure uses one label and optional usage formatter', () => {
  for (const argv of [['--unknown'], ['--x'], ['--x=']])
    assert.throws(
      () => strictParse(argv, { requireValues: true, usage: 'tool --x value' }, { value: ['x'] }),
      /^Error: test: .+\. usage: tool --x value$/,
    );
  assert.throws(() => strictParse(['--unknown'], {}, { usage: 'tool' }), {
    message: 'test: unknown flag --unknown. usage: tool',
  });
  assert.throws(() => strictParse(['--unknown'], {}), { message: 'test: unknown flag --unknown' });
});

test('strict absent: greedy values, empty repeated multi and joined empties stay unchanged', () => {
  const spec = { value: ['x'], multi: ['paths'] };
  assert.equal(parseFlags(['--x', '--literal'], spec).flags.x, '--literal');
  assert.equal(parseFlags(['--x='], spec).flags.x, '');
  assert.deepEqual(parseFlags(['--paths', '--paths', 'a'], spec).flags.paths, ['a']);
  assert.ok('x' in parseFlags(['--x'], spec).flags);
});

test('review long refusal preserves single-dash values and joined escapes', () => {
  const spec = { value: ['note'], strict: { refuseFlagValues: 'long' } };
  for (const value of ['- note', '-5', '  - note'])
    assert.equal(parseFlags(['--note', value], spec).flags.note, value);
  for (const value of ['--other', '  --other'])
    assert.throws(() => parseFlags(['--note', value], spec), /flag-shaped value/);
  for (const mode of [true, 'long']) {
    for (const value of ['--other', '-5'])
      assert.equal(
        parseFlags([`--note=${value}`], { ...spec, strict: { refuseFlagValues: mode } }).flags.note,
        value,
      );
  }
});
