// scripts/cdp-chrome.test.mjs — the profile-resolution guard (plan 3232).
//
// NEW-FILE justification (repo rule): `cdp-chrome.mjs` has never had a name-paired test file, and
// this plan gives it its first pure logic. `cdp-client.test.mjs` pairs a DIFFERENT module (the CDP
// transport), which has no business owning filesystem-profile cases.
//
// What is under test: Chrome does not reject an unknown `--profile-directory` — it CREATES the
// directory and boots an account-less profile, so a dropped quote around "Profile 3" silently opens
// a browser that answers as nobody. `resolveProfile` is the refusal; `listProfiles` is what it
// judges against. The FAIL-OPEN cases matter as much as the refusal: a guard that cannot read the
// user-data-dir must refuse, not wave the launch through (gpt-review round 1, plan 3232).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import {
  listProfiles,
  resolveProfile,
  formatProfiles,
  readChromeSignins,
  isSigninMismatch,
  findDuplicateAccounts,
  launchProfile,
  openInRunning,
} from './cdp-chrome.mjs';
import { SPARE_TABS, spareTabUrl } from './cdp-client.mjs';
import { trackedMkdtempSync } from '../test-helpers/tracked-tmpdir.mjs';

const mkdtempSync = trackedMkdtempSync();

// A fake user-data-dir. `profiles` is a map of dir-name -> emails; a `null` value writes an
// unparseable Preferences (the corrupt-profile case), and component dirs are written WITHOUT a
// Preferences file, exactly as Chrome lays them out.
function withUserDataDir(profiles, componentDirs, run) {
  const root = mkdtempSync(join(tmpdir(), 'cdp-chrome-test-'));
  try {
    for (const [dir, emails] of Object.entries(profiles)) {
      mkdirSync(join(root, dir), { recursive: true });
      writeFileSync(
        join(root, dir, 'Preferences'),
        emails === null
          ? '{not json'
          : JSON.stringify({ account_info: emails.map((e) => ({ email: e })) }),
      );
    }
    for (const dir of componentDirs) mkdirSync(join(root, dir), { recursive: true });
    return run(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const listing = (profiles, readable = true, error = undefined) => ({ profiles, readable, error });

test('listProfiles: only dirs holding a Preferences FILE count as profiles', () => {
  withUserDataDir(
    { Default: ['home@example.com'], 'Profile 3': ['work@example.com'] },
    ['ShaderCache', 'Crashpad', 'GrShaderCache'],
    (root) => {
      const { profiles, readable } = listProfiles(root);
      assert.equal(readable, true);
      assert.deepEqual(
        profiles.map((p) => p.dir),
        ['Default', 'Profile 3'],
      );
      assert.deepEqual(profiles[1].accounts, ['work@example.com']);
    },
  );
});

test('listProfiles: a DIRECTORY named Preferences does not make a profile', () => {
  const root = mkdtempSync(join(tmpdir(), 'cdp-chrome-test-'));
  try {
    mkdirSync(join(root, 'NotAProfile', 'Preferences'), { recursive: true });
    assert.deepEqual(listProfiles(root).profiles, []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('listProfiles: a profile with no signed-in account is still a real profile', () => {
  withUserDataDir({ 'Profile 2': [] }, [], (root) => {
    assert.deepEqual(listProfiles(root).profiles, [{ dir: 'Profile 2', accounts: [] }]);
  });
});

test('listProfiles: an unparseable Preferences reports accounts:null, NOT an empty list', () => {
  // Conflating the two would print "(no account signed in)" for a corrupt profile — the listing
  // exists to answer "which account is here", so "cannot tell" must not read as "nobody".
  withUserDataDir({ 'Profile 4': null }, [], (root) => {
    assert.deepEqual(listProfiles(root).profiles, [{ dir: 'Profile 4', accounts: null }]);
  });
});

test('listProfiles: an ABSENT user-data-dir is a readable first-run, not an error', () => {
  const result = listProfiles(join(tmpdir(), 'cdp-chrome-test-does-not-exist-3232'));
  assert.deepEqual(result.profiles, []);
  assert.equal(result.readable, true);
  assert.equal(result.error, 'ENOENT');
});

test('listProfiles: a user-data-dir that is a FILE is unreadable, not an empty first-run', () => {
  const root = mkdtempSync(join(tmpdir(), 'cdp-chrome-test-'));
  try {
    const notADir = join(root, 'this-is-a-file');
    writeFileSync(notADir, 'x');
    const result = listProfiles(notADir);
    assert.equal(result.readable, false, 'a non-ENOENT read failure must not claim readability');
    assert.deepEqual(result.profiles, []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('resolveProfile: the bare word `Profile` (the dropped-quote trap) is REFUSED', () => {
  const verdict = resolveProfile(
    'Profile',
    listing([
      { dir: 'Default', accounts: ['home@example.com'] },
      { dir: 'Profile 3', accounts: ['work@example.com'] },
    ]),
  );
  assert.equal(verdict.ok, false);
  // The message must name the valid profiles — the whole point is that the operator/session can
  // see WHICH name they meant instead of debugging a signed-out browser.
  assert.match(verdict.message, /Profile 3/);
  assert.match(verdict.message, /work@example\.com/);
});

test('resolveProfile: an existing profile name passes', () => {
  const profiles = [{ dir: 'Profile 3', accounts: ['work@example.com'] }];
  assert.deepEqual(resolveProfile('Profile 3', listing(profiles)), { ok: true });
});

test('resolveProfile: no --profile given (null) is always ok', () => {
  assert.deepEqual(resolveProfile(null, listing([{ dir: 'Default', accounts: [] }])), { ok: true });
});

test('resolveProfile: `--profile` with NO value is refused, not treated as absent', () => {
  // main() passes '' for a trailing `--profile`. Waving it through would silently launch Chrome's
  // default profile — a different account than the caller asked for.
  const verdict = resolveProfile('', listing([{ dir: 'Default', accounts: [] }]));
  assert.equal(verdict.ok, false);
  assert.match(verdict.message, /needs a profile-directory name/);
});

test('resolveProfile: `--profile --some-flag` is refused rather than taken as a name', () => {
  const verdict = resolveProfile('--headless', listing([{ dir: 'Default', accounts: [] }]));
  assert.equal(verdict.ok, false);
});

test('resolveProfile: a readable-but-empty user-data-dir must NOT block a first-run launch', () => {
  assert.deepEqual(resolveProfile('Profile 3', listing([])), { ok: true });
});

test('resolveProfile: an UNREADABLE user-data-dir refuses instead of failing open', () => {
  const verdict = resolveProfile('Profile 3', listing([], false, 'EACCES'));
  assert.equal(verdict.ok, false, 'a guard that cannot see must not pass the launch');
  assert.match(verdict.message, /EACCES/);
});

test('formatProfiles: signed-out and unreadable profiles read differently', () => {
  const out = formatProfiles([
    { dir: 'Default', accounts: ['home@example.com'] },
    { dir: 'Profile 2', accounts: [] },
    { dir: 'Profile 9', accounts: null },
  ]);
  assert.match(out, /\(no account signed in\)/);
  assert.match(out, /\(Preferences unreadable\)/);
});

// --- the second registry + the duplicate guard (plan 3709) --------------------
//
// Chrome answers "who is in this profile" twice, from two files, about two different things:
// `Preferences.account_info` is the WEB cookie jar, `Local State` `profile.info_cache[dir].user_name`
// is the Chrome-level (sync) account. Printing only the first is what made a session cross-checking
// against Chrome's own picker disbelieve the command. What is under test here is that the second
// column is read correctly, that the MISMATCH marker fires ONLY on a real conflict (an absent
// Chrome-level account is the second registry having nothing to say, not a disagreement), and that
// one account appearing in two profile dirs is caught — the "one account, one profile" ruling.

function withLocalState(value, run) {
  const root = mkdtempSync(join(tmpdir(), 'cdp-chrome-test-ls-'));
  try {
    if (value !== undefined) {
      writeFileSync(
        join(root, 'Local State'),
        typeof value === 'string' ? value : JSON.stringify(value),
      );
    }
    return run(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const infoCache = (map) => ({
  profile: {
    info_cache: Object.fromEntries(Object.entries(map).map(([d, u]) => [d, { user_name: u }])),
  },
});

test('readChromeSignins: reads the Chrome-level account per profile dir', () => {
  withLocalState(infoCache({ Default: 'home@example.com', 'Profile 3': '' }), (root) => {
    const r = readChromeSignins(root);
    assert.equal(r.readable, true);
    assert.deepEqual(r.signins, { Default: 'home@example.com', 'Profile 3': '' });
  });
});

test('readChromeSignins: an ABSENT Local State is a readable first-run, not an error', () => {
  withLocalState(undefined, (root) => {
    const r = readChromeSignins(root);
    assert.equal(r.readable, true);
    assert.equal(r.error, 'ENOENT');
    assert.deepEqual(r.signins, {});
  });
});

test('readChromeSignins: an UNPARSEABLE Local State is unreadable, not an empty registry', () => {
  // Same reason listProfiles distinguishes them: "cannot tell" must never render as "nobody",
  // or the second column silently claims every profile is signed out of Chrome.
  withLocalState('{not json', (root) => {
    const r = readChromeSignins(root);
    assert.equal(r.readable, false);
    assert.deepEqual(r.signins, {});
  });
});

test('readChromeSignins: a Local State with no info_cache is readable and simply empty', () => {
  withLocalState({ profile: {} }, (root) => {
    assert.deepEqual(readChromeSignins(root), { signins: {}, readable: true });
  });
});

test('isSigninMismatch: no Chrome-level account is NOT a mismatch', () => {
  // The common, correct state on this machine: web-signed-in, never signed in to Chrome. Marking
  // it would flag half the profiles on every run and train the reader to ignore the marker.
  assert.equal(isSigninMismatch(['work@example.com'], ''), false);
  assert.equal(isSigninMismatch(['work@example.com'], undefined), false);
});

test('isSigninMismatch: a Chrome account the cookie jar does not hold IS a mismatch', () => {
  assert.equal(isSigninMismatch(['work@example.com'], 'someone@example.net'), true);
});

test('isSigninMismatch: agreement is not a mismatch, and unreadable Preferences cannot judge', () => {
  assert.equal(isSigninMismatch(['a@example.com'], 'a@example.com'), false);
  assert.equal(
    isSigninMismatch(['a@example.com', 'c@other.example.com'], 'c@other.example.com'),
    false,
  );
  assert.equal(
    isSigninMismatch(null, 'a@example.com'),
    false,
    'a corrupt Preferences proves nothing',
  );
});

test('findDuplicateAccounts: one account in two profile dirs is reported with both dirs', () => {
  const dupes = findDuplicateAccounts([
    { dir: 'Profile 3', accounts: ['work@example.com'] },
    { dir: 'Profile 5', accounts: ['no@example.com'] },
    { dir: 'Profile 7', accounts: ['work@example.com'] },
  ]);
  assert.deepEqual(dupes, [{ email: 'work@example.com', dirs: ['Profile 3', 'Profile 7'] }]);
});

test('findDuplicateAccounts: signed-out and unreadable profiles never collide', () => {
  // Several profiles legitimately hold no account at all; treating "nobody" as a shared identity
  // would make the guard cry duplicate on a perfectly healthy machine.
  assert.deepEqual(
    findDuplicateAccounts([
      { dir: 'Profile 4', accounts: [] },
      { dir: 'System Profile', accounts: [] },
      { dir: 'Profile 9', accounts: null },
    ]),
    [],
  );
});

test('findDuplicateAccounts: a profile holding several accounts still pairs per account', () => {
  const dupes = findDuplicateAccounts([
    { dir: 'Default', accounts: ['a@example.com', 'shared@example.com'] },
    { dir: 'Profile 1', accounts: ['shared@example.com'] },
  ]);
  assert.deepEqual(dupes, [{ email: 'shared@example.com', dirs: ['Default', 'Profile 1'] }]);
});

test('formatProfiles: WITHOUT signins the single-column listing is unchanged', () => {
  // resolveProfile's refusal message uses this shape — it answers "which NAMES exist", so a
  // second registry column would only pad it.
  const out = formatProfiles([{ dir: 'Profile 3', accounts: ['work@example.com'] }]);
  assert.equal(out, '  Profile 3  work@example.com');
});

test('formatProfiles: WITH signins prints both registries and marks only the real conflict', () => {
  const out = formatProfiles(
    [
      { dir: 'Default', accounts: ['home@example.com'] },
      { dir: 'Profile 3', accounts: ['work@example.com'] },
      { dir: 'Profile 9', accounts: ['work@example.com'] },
    ],
    { Default: 'home@example.com', 'Profile 3': '', 'Profile 9': 'stranger@example.com' },
  );
  const lines = out.split('\n');
  assert.match(lines[0], /cookie jar \(Preferences\)/);
  assert.match(lines[0], /signed in to Chrome \(Local State\)/);
  assert.doesNotMatch(lines[1], /MISMATCH/, 'agreeing registries must not be flagged');
  assert.match(lines[2], /\(not signed in to Chrome\)/);
  assert.doesNotMatch(lines[2], /MISMATCH/, 'an absent Chrome account is not a conflict');
  assert.match(lines[3], /MISMATCH/);
});

test('formatProfiles: a dir missing from Local State reads differently from one signed out of it', () => {
  const out = formatProfiles([{ dir: 'System Profile', accounts: [] }], {});
  assert.match(out, /\(not in Local State\)/);
});

test('formatProfiles: the headings take part in the column widths', () => {
  // Values shorter than their headings used to leave the header running past its own columns.
  const out = formatProfiles([{ dir: 'P1', accounts: ['a@example.com'] }], {
    P1: 'chrome@example.com',
  });
  const [head, row] = out.split('\n');
  assert.equal(head.indexOf('signed in to Chrome'), row.indexOf('chrome@example.com'));
});

// --- gpt-review round 1 (plan 3709) ------------------------------------------
//
// Five defects the review found in the first cut, each of which had a way to be WRONG rather than
// merely noisy: a duplicate the guard could not see, a duplicate the guard invented, a malformed
// registry rendering as a confident answer, casing defeating both new checks, and remediation
// advice pointing at the wrong machine.

test('readChromeSignins: only a STRING user_name is an answer; everything else is null', () => {
  // Same contract as listProfiles' accounts:null. A garbled entry rendering as a confident
  // "not signed in to Chrome" would state a fact we do not have AND silently suppress the
  // mismatch marker for that profile (gpt-review round 2 flagged the {} and user_name:42 cases,
  // which the first cut collapsed to '').
  withLocalState(
    {
      profile: {
        info_cache: {
          A: null,
          B: 'nonsense',
          C: [],
          D: {},
          E: { user_name: 42 },
          F: { user_name: null },
          G: { user_name: ['a@example.com'] },
          H: { user_name: '' },
          I: { user_name: 'a@example.com' },
        },
      },
    },
    (root) => {
      const { signins, readable } = readChromeSignins(root);
      assert.equal(readable, true);
      assert.deepEqual(signins, {
        A: null,
        B: null,
        C: null,
        D: null,
        E: null,
        F: null,
        G: null,
        H: '',
        I: 'a@example.com',
      });
    },
  );
});

test('readChromeSignins: an info_cache that is not an object is UNREADABLE, not empty', () => {
  // Object.entries on a string iterates its characters and would invent profile dirs.
  for (const bad of ['Profile 3', ['Profile 3'], 42]) {
    const r = withLocalState({ profile: { info_cache: bad } }, (root) => readChromeSignins(root));
    assert.equal(r.readable, false, `info_cache ${JSON.stringify(bad)} must not read as readable`);
    assert.deepEqual(r.signins, {});
  }
});

test('isSigninMismatch: an unreadable Local State entry (null) cannot be a mismatch', () => {
  assert.equal(isSigninMismatch(['a@example.com'], null), false);
});

test('isSigninMismatch: comparison is case-insensitive', () => {
  // Google treats these as one account; flagging them would report a healthy profile as MISMATCH.
  assert.equal(isSigninMismatch(['User@Example.com'], 'user@example.com'), false);
  assert.equal(isSigninMismatch(['user@example.com'], ' USER@EXAMPLE.COM '), false);
});

test('findDuplicateAccounts: a repeated email INSIDE one profile is not two profiles', () => {
  // The false-positive direction is the dangerous one: exit 3 on a healthy machine, telling the
  // operator to retire a directory that does not exist.
  assert.deepEqual(
    findDuplicateAccounts([{ dir: 'Default', accounts: ['a@example.com', 'a@example.com'] }]),
    [],
  );
});

test('findDuplicateAccounts: a Chrome-level account counts as a holding too', () => {
  // A profile signed in TO Chrome as an account whose cookie jar has since been cleared is the
  // same trap as Profile 7 and was invisible to a Preferences-only scan.
  const dupes = findDuplicateAccounts(
    [
      { dir: 'Profile 3', accounts: ['work@example.com'] },
      { dir: 'Profile 7', accounts: [] },
    ],
    { 'Profile 3': '', 'Profile 7': 'work@example.com' },
  );
  assert.deepEqual(dupes, [{ email: 'work@example.com', dirs: ['Profile 3', 'Profile 7'] }]);
});

test('findDuplicateAccounts: one profile in BOTH registries is still one profile', () => {
  assert.deepEqual(
    findDuplicateAccounts([{ dir: 'Profile 7', accounts: ['a@example.com'] }], {
      'Profile 7': 'a@example.com',
    }),
    [],
  );
});

test('findDuplicateAccounts: casing does not let a duplicate slip through', () => {
  const dupes = findDuplicateAccounts([
    { dir: 'Profile 3', accounts: ['User@Example.com'] },
    { dir: 'Profile 7', accounts: ['user@example.com'] },
  ]);
  assert.equal(dupes.length, 1);
  assert.deepEqual(dupes[0].dirs, ['Profile 3', 'Profile 7']);
  assert.equal(dupes[0].email, 'User@Example.com', 'display keeps the casing the file carried');
});

test('findDuplicateAccounts: a null/absent signins map is tolerated', () => {
  assert.deepEqual(findDuplicateAccounts([{ dir: 'A', accounts: ['a@example.com'] }], null), []);
});

test('formatProfiles: an unreadable Local State entry reads as neither absent nor signed out', () => {
  const out = formatProfiles(
    [
      { dir: 'A', accounts: ['a@example.com'] },
      { dir: 'B', accounts: ['b@example.com'] },
      { dir: 'C', accounts: ['c@example.com'] },
    ],
    { A: null, B: '' },
  );
  assert.match(out, /\(Local State entry unreadable\)/);
  assert.match(out, /\(not signed in to Chrome\)/);
  assert.match(out, /\(not in Local State\)/);
  assert.doesNotMatch(out, /MISMATCH/);
});

// --- gpt-review round 2 (plan 3709) ------------------------------------------
//
// Round 1's fixes introduced their own readable-vs-absent classification, and round 2 found it too
// generous: a key PRESENT with the wrong shape was read as a key that was never written. That is
// the same fail-open the module exists to prevent, one level down — a corrupt `Local State` would
// print every profile as "(not in Local State)" and skip the Chrome side of the duplicate scan,
// exiting 0 on a machine whose registry cannot be trusted.

test('readChromeSignins: a PRESENT-but-malformed key is unreadable, an ABSENT key is not', () => {
  const cases = [
    [{ profile: { info_cache: null } }, false, 'info_cache: null is malformed, not absent'],
    [{ profile: null }, false, 'profile: null is malformed'],
    [{ profile: [] }, false, 'profile: [] is malformed'],
    [{ profile: 'bad' }, false, 'profile: string is malformed'],
    [[], false, 'a top-level array is malformed'],
    ['"just a string"', false, 'a top-level string is malformed'],
    [{}, true, 'no profile key at all is a Chrome with nothing to say'],
    [{ profile: {} }, true, 'no info_cache key at all is likewise absent'],
  ];
  for (const [value, expectReadable, why] of cases) {
    const r = withLocalState(value, (root) => readChromeSignins(root));
    assert.equal(r.readable, expectReadable, why);
    assert.deepEqual(r.signins, {});
    if (!expectReadable) assert.ok(r.error, 'an unreadable registry must name why');
  }
});

test('isSigninMismatch: a whitespace-only user_name names no account, so it is not a mismatch', () => {
  // It is truthy, so the pre-normalization emptiness check let it through and produced a MISMATCH
  // against a healthy profile.
  assert.equal(isSigninMismatch(['a@example.com'], '   '), false);
  assert.equal(isSigninMismatch(['a@example.com'], '\t\n'), false);
});

test('findDuplicateAccounts: a whitespace-only Chrome account is not a holding', () => {
  assert.deepEqual(
    findDuplicateAccounts(
      [
        { dir: 'A', accounts: [] },
        { dir: 'B', accounts: [] },
      ],
      { A: '   ', B: '   ' },
    ),
    [],
  );
});

test('a profile dir named after an Object.prototype member does not inherit one', () => {
  // `signins['constructor']` on a plain object yields a function, which printed as native function
  // text and marked a spurious MISMATCH; both lookups now go through an own-property check.
  const profiles = [
    { dir: 'constructor', accounts: ['a@example.com'] },
    { dir: 'toString', accounts: ['b@example.com'] },
  ];
  const out = formatProfiles(profiles, {});
  assert.doesNotMatch(out, /MISMATCH/);
  assert.doesNotMatch(out, /function|native code/);
  assert.equal((out.match(/\(not in Local State\)/g) || []).length, 2);
  assert.deepEqual(findDuplicateAccounts(profiles, {}), []);
});

test('the duplicate remediation names every Local State index and the re-check', () => {
  withUserDataDir({ A: ['owner@example.com'], B: ['owner@example.com'] }, [], (root) => {
    writeFileSync(join(root, 'Local State'), JSON.stringify({ profile: { info_cache: {} } }));
    const result = spawnSync(
      process.execPath,
      [fileURLToPath(new URL('./cdp-chrome.mjs', import.meta.url)), 'profiles'],
      {
        env: { ...process.env, CDP_USER_DATA_DIR: root },
        encoding: 'utf8',
      },
    );
    assert.equal(result.status, 3, result.stderr);
    for (const key of [
      'profiles_order',
      'last_active_profiles',
      'variations_google_groups',
      'last_used',
    ])
      assert.ok(result.stderr.includes(key), result.stderr);
    assert.match(result.stderr, /RE-RUN this command/);
  });
});

// --- gpt-review round 3 (plan 3709) ------------------------------------------

test('a profile dir named `__proto__` gets a real own entry, not the prototype setter', () => {
  // Round 2's own-property READ guard did not help here: the WRITE `signins['__proto__'] = …`
  // invokes Object.prototype's setter and creates no own key, so the profile vanished from the
  // Chrome column AND from the Chrome half of the duplicate scan.
  // Written as RAW JSON on purpose: a JS object literal's `__proto__:` key sets the prototype
  // instead of creating a property, so a literal fixture would never reach the code under test.
  // `JSON.parse` does create a real own key, which is exactly what Chrome's file would give us.
  withLocalState(
    '{"profile":{"info_cache":{"__proto__":{"user_name":"owner@example.com"}}}}',
    (root) => {
      const { signins, readable } = readChromeSignins(root);
      assert.equal(readable, true);
      assert.ok(Object.hasOwn(signins, '__proto__'), '__proto__ must be an OWN property');
      assert.equal(signins['__proto__'], 'owner@example.com');
      // And it must still participate in the duplicate scan.
      const dupes = findDuplicateAccounts(
        [
          { dir: '__proto__', accounts: [] },
          { dir: 'Profile 3', accounts: ['owner@example.com'] },
        ],
        signins,
      );
      assert.deepEqual(dupes, [{ email: 'owner@example.com', dirs: ['__proto__', 'Profile 3'] }]);
    },
  );
});

test('formatProfiles: a whitespace-only Chrome name renders as signed out, not as a blank cell', () => {
  // isSigninMismatch already ignored it, but the display printed the raw truthy string — an
  // invisible cell the operator cannot tell apart from a real address.
  const out = formatProfiles([{ dir: 'A', accounts: ['a@example.com'] }], { A: '   ' });
  assert.match(out, /\(not signed in to Chrome\)/);
  assert.doesNotMatch(out, /MISMATCH/);
});

// --- gpt-review round 4 (plan 3709) ------------------------------------------
//
// Round 3's unreadable-Local-State refusal exited BEFORE the duplicate scan, which dropped the
// cookie-jar half of the detection — the half that needs no Local State at all and the half that
// actually caught Profile 6 and Profile 7. The refusal is right; skipping the scan was not.

test('listProfiles: a whitespace-only or non-string email names no account', () => {
  const root = mkdtempSync(join(tmpdir(), 'cdp-chrome-test-'));
  try {
    mkdirSync(join(root, 'Profile 1'), { recursive: true });
    writeFileSync(
      join(root, 'Profile 1', 'Preferences'),
      JSON.stringify({
        account_info: [{ email: '   ' }, { email: 42 }, {}, null, { email: 'real@example.com' }],
      }),
    );
    assert.deepEqual(listProfiles(root).profiles, [
      { dir: 'Profile 1', accounts: ['real@example.com'] },
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the profiles CLI still reports a cookie-jar duplicate when Local State is unreadable', () => {
  // The regression round 4 caught: the refusal must NARROW the scan, never cancel it.
  const root = mkdtempSync(join(tmpdir(), 'cdp-chrome-test-cli-'));
  try {
    for (const dir of ['Profile 3', 'Profile 7']) {
      mkdirSync(join(root, dir), { recursive: true });
      writeFileSync(
        join(root, dir, 'Preferences'),
        JSON.stringify({ account_info: [{ email: 'work@example.com' }] }),
      );
    }
    writeFileSync(join(root, 'Local State'), '{not json');
    const cli = fileURLToPath(new URL('./cdp-chrome.mjs', import.meta.url));
    const r = spawnSync(process.execPath, [cli, 'profiles'], {
      env: { ...process.env, CDP_USER_DATA_DIR: root },
      encoding: 'utf8',
    });
    assert.equal(r.status, 3, 'a duplicate outranks the blind Chrome side');
    assert.match(r.stderr, /Local State unavailable/);
    assert.match(r.stderr, /DUPLICATE: work@example\.com/);
    assert.match(r.stderr, /Profile 3, Profile 7/);
    // stdout must survive the non-zero exit — process.exit could truncate a piped listing.
    assert.match(r.stdout, /Profile 3\s+work@example\.com/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the profiles CLI flags a MISSING Local State only when profiles already exist', () => {
  const withProfiles = mkdtempSync(join(tmpdir(), 'cdp-chrome-test-cli-'));
  const firstRun = mkdtempSync(join(tmpdir(), 'cdp-chrome-test-cli-'));
  const cli = fileURLToPath(new URL('./cdp-chrome.mjs', import.meta.url));
  const run = (root) =>
    spawnSync(process.execPath, [cli, 'profiles'], {
      env: { ...process.env, CDP_USER_DATA_DIR: root },
      encoding: 'utf8',
    });
  try {
    mkdirSync(join(withProfiles, 'Profile 1'), { recursive: true });
    writeFileSync(
      join(withProfiles, 'Profile 1', 'Preferences'),
      JSON.stringify({ account_info: [{ email: 'a@example.com' }] }),
    );
    const gone = run(withProfiles);
    assert.equal(gone.status, 2, 'a deleted Local State beside real profiles is a blind side');
    assert.match(gone.stderr, /ENOENT/);

    const fresh = run(firstRun);
    assert.equal(fresh.status, 0, 'a genuine first run has neither the file nor any profiles');
    assert.equal(fresh.stderr.trim(), '');
  } finally {
    rmSync(withProfiles, { recursive: true, force: true });
    rmSync(firstRun, { recursive: true, force: true });
  }
});

// --- opening a page in the running browser (plan 9344) ---------------------------------------------

const PAGE = 'https://example.com/';

async function runOpen(request, status, launched = true) {
  const calls = { launched: [], asked: [], lines: [] };
  await openInRunning(request, {
    openTab: async (...args) => {
      calls.asked.push(args);
      return { status, targetId: 't1' };
    },
    launchFor: async (what) => {
      calls.launched.push(what);
      return launched;
    },
    log: (line) => calls.lines.push(line),
  });
  return calls;
}

test('openInRunning: a profile with a quiet tab never starts chrome.exe', async () => {
  for (const [status, url] of [
    ['opened', PAGE],
    ['ready', null],
  ]) {
    const calls = await runOpen({ profile: 'Profile 3', url }, status);
    assert.deepEqual(calls.launched, [], status);
    assert.match(calls.asked[0][0], /Profile 3$/);
  }
});

test('openInRunning: no named profile means the one in front', async () => {
  const calls = await runOpen({ profile: null, url: PAGE }, 'opened');
  assert.deepEqual(calls.asked, [[null, PAGE]]);
  assert.deepEqual(calls.launched, []);
});

test('openInRunning: without a quiet tab Chrome opens the profile by name', async () => {
  const request = { profile: 'Profile 3', url: PAGE };
  const calls = await runOpen(request, 'no-quiet-tab');
  assert.deepEqual(calls.launched, [request]);
  assert.equal(calls.lines.length, 1);
  const late = await runOpen(request, 'no-quiet-tab', false);
  assert.match(late.lines.at(-1), /could not confirm/);
});

test('launchProfile: the launch carries a one-time code, and only that code confirms it', async () => {
  const launches = [];
  const asked = [];
  const deps = {
    launch: (...args) => launches.push(args),
    seen: async (folder, code) => {
      asked.push([folder, code]);
      return false;
    },
  };
  for (let i = 0; i < 2; i++)
    assert.equal(await launchProfile({ profile: 'Profile 3', url: PAGE }, deps), false);
  assert.match(asked[0][0], /Profile 3$/);
  assert.notEqual(asked[0][1], asked[1][1]);
  // All the spares come with the launch: the account stays behind the one in front, and Chrome makes
  // tabs afterwards for the front account only.
  const [name, [page, first, ...rest]] = launches[0];
  assert.deepEqual([name, page, first], ['Profile 3', PAGE, spareTabUrl(...asked[0])]);
  assert.deepEqual(rest, Array(SPARE_TABS - 1).fill(spareTabUrl(asked[0][0])));
});

test('launchProfile: without an address the tab in view is a blank page, not the spare', async () => {
  const launches = [];
  const deps = { launch: (...args) => launches.push(args), seen: async () => true };
  assert.equal(await launchProfile({ profile: 'Profile 3', url: null }, deps), true);
  assert.equal(await launchProfile({ profile: null, url: null }, deps), true);
  assert.equal(launches[0][1][0], 'about:blank');
  assert.equal(launches[0][1].length, 1 + SPARE_TABS);
  assert.deepEqual(launches[1], [null, []]);
});

test('launchProfile: no named profile, or a browser that never came up, waits for no tab', async () => {
  const launches = [];
  const deps = {
    launch: (...args) => launches.push(args),
    seen: async () => assert.fail('nothing to wait for'),
  };
  assert.equal(await launchProfile({ profile: null, url: PAGE }, deps), true);
  assert.deepEqual(launches, [[null, [PAGE]]]);
  const down = { ...deps, ready: async () => null };
  assert.equal(await launchProfile({ profile: 'Profile 3', url: PAGE }, down), false);
});
