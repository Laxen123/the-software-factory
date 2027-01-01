#!/usr/bin/env node
// cdp-chrome.mjs — bring up (or attach to / inspect) the dedicated multi-account CDP automation Chrome.
//
// WHY this exists (plan 1974): some coord work is UI-only and per-account — cloud-environment
// creation and routine enable/disable/cadence flips (there is no scriptable HTTP path; see
// the project's routine-flip procedure). `claude-in-chrome` cannot reach
// across accounts (extension pairs a browser to ONE Claude account), and Chrome v136+ refuses
// `--remote-debugging-port` on the DEFAULT user-data-dir. The fix is a dedicated NON-default
// user-data-dir holding the four claude.ai accounts as four Chrome profiles, driven over CDP.
//
// This is a SANCTIONED exception to the global CLAUDE.md "attach to the existing logged-in session,
// not an isolated one" rule (which governs the same-account default): the cross-account need cannot
// be served by the operator's single day-to-day Chrome. It never touches that Chrome — a separate
// data dir is a separate process. Non-goal: credential/secret entry stays operator-only; this buys
// click-automation, not logins. ONE amendment (plan 2972): refresh-cloud-envs.mjs writes the cloud
// env-variables box from the `.env_cloud_drain` master over this same Chrome — sanctioned because no
// value enters model context (file -> same-origin POST -> box; only key names return) and each live
// write still needs operator approval. Logins and all other secret entry remain operator-only.
//
// Port 9333 by default — deliberately NOT 9222, which the project render-freshness runbook documents
// for the price pipeline's `rescreenshot-degraded.py --cdp http://localhost:9222` recipe (a
// different, browsing-session Chrome). Distinct ports let both coexist without cross-attaching.
//
// Commands (Windows / operator-machine local):
//   node scripts/coord/cdp-chrome.mjs                 # ensure Chrome is up on the port; print version + targets
//   node scripts/coord/cdp-chrome.mjs list            # READ-ONLY: print open page targets (never launches)
//   node scripts/coord/cdp-chrome.mjs whoami          # READ-ONLY: print the logged-in account per open claude.ai tab
//   node scripts/coord/cdp-chrome.mjs profiles        # READ-ONLY: print each profile DIR + the accounts signed into it
//                                               #   (both registries, side by side; exits 3 on a duplicate account)
//   node scripts/coord/cdp-chrome.mjs --profile "Profile 3"                         # open that account's window, if it has none
//   node scripts/coord/cdp-chrome.mjs --profile "Profile 3" https://claude.ai/code/routines
//
// Env overrides: CDP_PORT (9333), CDP_USER_DATA_DIR (chrome-cdp under the home directory), CHROME_EXE.

import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
// The CDP transport (HTTP probes + Runtime.evaluate over the page WebSocket) lives in
// cdp-client.mjs so wake-stalls.mjs can share it instead of re-rolling a second copy (plan 2023).
// findChrome (the Chrome-exe lookup) lives there too so fb-watch-scrape.mjs shares one copy (plan 2234).
import {
  ENDPOINT,
  PORT,
  SPARE_TABS,
  accountEmail,
  findChrome,
  getVersion,
  openTabInProfile,
  pageTargets,
  pollFor,
  sawLaunchedTab,
  spareTabUrl,
} from './cdp-client.mjs';

const USER_DATA_DIR = process.env.CDP_USER_DATA_DIR || join(homedir(), 'chrome-cdp');
const COMMANDS = new Set(['ensure', 'list', 'whoami', 'profiles']);

// --- profile resolution (plan 3232) ------------------------------------------
//
// Chrome does NOT reject an unknown `--profile-directory`: it CREATES that directory and boots a
// brand-new profile with no accounts signed in. So a dropped quote around "Profile 3" (PowerShell
// then splits on the space and passes the bare word `Profile`) opens a browser that looks fine and
// answers every Google page as a signed-out stranger — and a signed-out Google page renders as a
// sign-in wall, which reads as "the session expired, ask the operator for the password". That
// misdiagnosis has burned two sittings (2026-08-12, 2026-08-16). Choosing the profile IS choosing
// the account, so validate the name against the profiles that actually exist before launching.
//
// A profile directory is one holding a `Preferences` file — that is what distinguishes `Profile 3`
// from Chrome's component dirs (`ShaderCache`, `Crashpad`, …), which sit in the same user-data-dir.

// `null` (not `[]`) when Preferences cannot be read or parsed — a CORRUPT profile must not be
// reported with the same words as a profile that is merely signed out, since "which account is
// here" is the entire question this listing answers.
function readProfileAccounts(prefsPath) {
  try {
    const prefs = JSON.parse(readFileSync(prefsPath, 'utf8'));
    // An email that is missing, non-string, or only whitespace names no account. The old
    // `filter(Boolean)` let `"   "` through, which then rendered as an invisible blank cell the
    // operator could not tell apart from a real address (gpt-review round 4).
    return (prefs.account_info || [])
      .map((a) => a?.email)
      .filter((e) => typeof e === 'string' && e.trim());
  } catch {
    return null;
  }
}

// The profiles that really exist under `userDataDir`, each with the emails signed into it.
// Takes its root as a PARAMETER so it is testable without touching the operator's real Chrome.
//
// `{ profiles, readable }`. `readable:false` means the directory could not be ENUMERATED, which is
// NOT the same as "it holds no profiles" — collapsing the two would make an EACCES (or a typo'd
// CDP_USER_DATA_DIR) silently disable the guard, which is the exact fail-open this module exists
// to prevent. A genuinely absent directory (ENOENT) IS a first-run, and stays `readable:true`.
export function listProfiles(userDataDir = USER_DATA_DIR) {
  let entries;
  try {
    entries = readdirSync(userDataDir, { withFileTypes: true });
  } catch (e) {
    return { profiles: [], readable: e.code === 'ENOENT', error: e.code || String(e) };
  }
  const profiles = entries
    .filter((e) => e.isDirectory() && statSafe(join(userDataDir, e.name, 'Preferences'))?.isFile())
    .map((e) => ({
      dir: e.name,
      accounts: readProfileAccounts(join(userDataDir, e.name, 'Preferences')),
    }))
    .sort((a, b) => a.dir.localeCompare(b.dir));
  return { profiles, readable: true };
}

// A Preferences that is a DIRECTORY (or a broken symlink) is not a profile — `existsSync` alone
// would count it, so stat and demand a regular file.
function statSafe(p) {
  try {
    return statSync(p);
  } catch {
    return null;
  }
}

// --- the SECOND registry (plan 3709) -----------------------------------------
//
// Chrome keeps TWO records of "who is in this profile", and they answer DIFFERENT questions:
//
//   Preferences.account_info           the profile's Gaia COOKIE JAR — the accounts it is signed
//                                      into on the WEB. This is what browser automation rides, so
//                                      it is the one `profiles` has always printed, and it is right.
//   Local State profile.info_cache     the profile's CHROME-LEVEL primary account (signed in *to
//                                      Chrome* / sync). This is what Chrome's own profile PICKER
//                                      shows.
//
// A profile can be web-signed-in without ever being Chrome-signed-in, which is the normal state of
// several profiles here — so an EMPTY `user_name` beside a populated cookie jar is not a conflict,
// it is the second registry having nothing to say. Printing only the first registry is what made
// that look like a contradiction: a session cross-checking the command against Chrome's picker saw
// two different answers and disbelieved the command (plan 3709 was filed on exactly that reading).
// So print BOTH columns and label the difference, rather than switching registries.

// Google treats the local-part case-insensitively and Chrome can record the same account with
// different casing in the two files, so every comparison here normalizes. This mirrors what
// `account-registry.mjs`'s `accountByEmail` and `wake-stalls-lib.mjs`'s `missingAccounts` already
// do — the DISPLAY always keeps whatever casing the file carried.
const emailKey = (e) => (typeof e === 'string' ? e.trim().toLowerCase() : '');

/** The Chrome-level signed-in account per profile dir, from `Local State`.
 *  `{ signins: {dir: user_name}, readable, error }`. Same readable-vs-absent contract as
 *  listProfiles: an ENOENT `Local State` is a readable first-run, any other failure is not.
 *
 *  A per-dir value is deliberately THREE-valued, for the same reason `listProfiles` returns
 *  `accounts: null` on a corrupt Preferences: `''` means "signed out of Chrome", `null` means
 *  "this entry is malformed, cannot tell". Collapsing the second into the first would let a
 *  garbled `info_cache` entry render as a confident "not signed in to Chrome" and silently
 *  suppress a mismatch. `undefined` (the dir absent from the map) stays "not in Local State". */
export function readChromeSignins(userDataDir = USER_DATA_DIR) {
  let raw;
  try {
    raw = readFileSync(join(userDataDir, 'Local State'), 'utf8');
  } catch (e) {
    return { signins: {}, readable: e.code === 'ENOENT', error: e.code || String(e) };
  }
  let root;
  try {
    root = JSON.parse(raw);
  } catch {
    return { signins: {}, readable: false, error: 'unparseable' };
  }
  // ABSENT and MALFORMED are different answers at every level of the path, and the difference is
  // the whole point: a key that was never written is a Chrome that has nothing to say, while a key
  // present with the wrong shape is a file we cannot trust. Collapsing the second into the first
  // renders every profile as a confident "(not in Local State)" and silently skips the Chrome side
  // of the duplicate scan — a corrupt registry would then exit 0 (gpt-review round 2).
  const unreadable = (error) => ({ signins: {}, readable: false, error });
  if (!isPlainObject(root)) return unreadable('Local State root is not an object');
  if (!('profile' in root)) return { signins: {}, readable: true };
  if (!isPlainObject(root.profile)) return unreadable('profile is not an object');
  if (!('info_cache' in root.profile)) return { signins: {}, readable: true };
  const cache = root.profile.info_cache;
  // `Object.entries` on a string would happily iterate its characters and invent profile dirs.
  if (!isPlainObject(cache)) return unreadable('profile.info_cache is not an object');

  const signins = {};
  for (const [dir, info] of Object.entries(cache)) {
    // `signins[dir] = …` would invoke Object.prototype's setter for a profile directory named
    // `__proto__` instead of creating an own key, so that profile would silently vanish from the
    // Chrome column AND from the Chrome side of the duplicate scan. defineProperty always makes an
    // own property; the map keeps its ordinary prototype so callers see a plain object.
    const put = (v) =>
      Object.defineProperty(signins, dir, {
        value: v,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    // ONLY a string is an answer. A missing, null, numeric or array `user_name` is "cannot tell",
    // never "signed out" — rendering it as signed out both states a fact we do not have and
    // suppresses the mismatch marker for that profile. Every entry Chrome actually writes carries
    // a string here (verified against the live file and both archived snapshots, 2026-09-05).
    put(isPlainObject(info) && typeof info.user_name === 'string' ? info.user_name : null);
  }
  return { signins, readable: true };
}

// Arrays and `null` are `typeof 'object'` but are never a JSON record; every shape check here
// means "a plain JSON object", so it is written once.
function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

// `signins` is a plain object, so a profile directory literally named `constructor` or `toString`
// would otherwise inherit a function off Object.prototype and print as native function text with a
// spurious MISMATCH. Read every lookup through an own-property check.
function signinFor(signins, dir) {
  return signins && Object.hasOwn(signins, dir) ? signins[dir] : undefined;
}

// A true disagreement is a Chrome-level account that the cookie jar does NOT hold — the profile
// answers as one account to Chrome and another to every website. An absent Chrome-level account,
// an unreadable Preferences, or an unreadable `Local State` entry is not a disagreement (see the
// block above); flagging those would mark half the profiles every run and train the reader to
// ignore the marker.
export function isSigninMismatch(accounts, chromeUser) {
  // Normalize BEFORE the emptiness test: a whitespace-only `user_name` is truthy but names no
  // account, and comparing it raw produced a MISMATCH against a perfectly healthy profile.
  const key = emailKey(chromeUser); // '' for '', null, undefined and whitespace alike
  if (!key) return false;
  if (accounts === null) return false;
  return !(accounts || []).some((e) => emailKey(e) === key);
}

/** Emails held by more than one profile dir — the "one account, one profile" violation (operator
 *  ruling 2026-08-16, "Let's not have duplicates"). Pure; `[{ email, dirs }]`, dirs in listing
 *  order, each dir listed ONCE per email.
 *
 *  Both registries count. A duplicate is a duplicate LOGIN, and a profile can hold an account in
 *  either file: `Profile 7`, the duplicate this guard was written for, was signed in BOTH ways,
 *  but a profile signed in to Chrome as an account whose cookie jar has since been cleared is the
 *  same trap and would be invisible to a Preferences-only scan.
 *
 *  Signed-out (`''`), unreadable (`null`) and absent profiles hold no email and can never collide,
 *  and repeated entries INSIDE one profile are not two profiles — counting them as such would exit
 *  3 on a healthy machine and tell the operator to retire a directory that does not exist. */
export function findDuplicateAccounts(profiles, signins = {}) {
  const byEmail = new Map();
  for (const p of profiles) {
    const held = [...(p.accounts || []), signinFor(signins, p.dir)];
    for (const email of held) {
      const key = emailKey(email);
      if (!key) continue;
      if (!byEmail.has(key)) byEmail.set(key, { email, dirs: [] });
      const entry = byEmail.get(key);
      if (!entry.dirs.includes(p.dir)) entry.dirs.push(p.dir);
    }
  }
  return [...byEmail.values()].filter(({ dirs }) => dirs.length > 1);
}

// `signins` is optional: omitted (the default) keeps the original single-column listing, which is
// what resolveProfile's refusal message wants — that message is about which NAMES exist, and a
// second registry column would only pad it.
const DIR_HEAD = 'profile dir';
const COOKIE_HEAD = 'cookie jar (Preferences)';
const CHROME_HEAD = 'signed in to Chrome (Local State)';

export function formatProfiles(profiles, signins = null) {
  if (!profiles.length) return '  (none found)';
  const label = (accounts) =>
    accounts === null
      ? '(Preferences unreadable)'
      : accounts.join(', ') || '(no account signed in)';
  if (!signins) {
    const width = Math.max(...profiles.map((p) => p.dir.length));
    return profiles.map((p) => `  ${p.dir.padEnd(width)}  ${label(p.accounts)}`).join('\n');
  }
  // The HEADINGS take part in the widths — otherwise a run whose values are all shorter than the
  // headings prints a header that runs past its own columns and the table stops being readable.
  const dirWidth = Math.max(...profiles.map((p) => p.dir.length), DIR_HEAD.length);
  const cookieWidth = Math.max(
    ...profiles.map((p) => label(p.accounts).length),
    COOKIE_HEAD.length,
  );
  const head = `  ${DIR_HEAD.padEnd(dirWidth)}  ${COOKIE_HEAD.padEnd(cookieWidth)}  ${CHROME_HEAD}`;
  const rows = profiles.map((p) => {
    const chromeUser = signinFor(signins, p.dir);
    const right =
      chromeUser === undefined
        ? '(not in Local State)'
        : chromeUser === null
          ? '(Local State entry unreadable)'
          : // Same emptiness test the comparison uses. A whitespace-only `user_name` is truthy but
            // names no account, and printing it raw rendered an invisible blank cell that the
            // operator could not tell apart from a real address.
            (emailKey(chromeUser) && chromeUser) || '(not signed in to Chrome)';
    const flag = isSigninMismatch(p.accounts, chromeUser) ? '  <- MISMATCH' : '';
    return `  ${p.dir.padEnd(dirWidth)}  ${label(p.accounts).padEnd(cookieWidth)}  ${right}${flag}`;
  });
  return [head, ...rows].join('\n');
}

// Pure. `listing` is what listProfiles returned. `{ok:true}` only when the name is genuinely safe:
// no `--profile` was asked for (name === null, distinct from a flag given with no value), the name
// exists, or the user-data-dir is a real first-run (readable and empty). An UNREADABLE dir refuses
// — a guard that cannot see is not a guard that passes.
export function resolveProfile(name, listing, userDataDir = USER_DATA_DIR) {
  const { profiles, readable, error } = listing;
  if (name === null) return { ok: true };
  if (typeof name !== 'string' || !name.trim() || name.startsWith('-')) {
    return {
      ok: false,
      message:
        `cdp-chrome: --profile needs a profile-directory name, got ${JSON.stringify(name ?? null)}.\n` +
        "Refusing to launch: a missing value would silently fall through to Chrome's default profile,\n" +
        'which is a DIFFERENT account than the one you asked for.',
    };
  }
  if (!readable) {
    return {
      ok: false,
      message:
        `cdp-chrome: cannot enumerate ${userDataDir} (${error}), so "${name}" cannot be verified.\n` +
        'Refusing to launch rather than failing open — an unverified profile name is exactly how\n' +
        'Chrome ends up inventing a blank, signed-out profile.',
    };
  }
  if (!profiles.length || profiles.some((p) => p.dir === name)) return { ok: true };
  return {
    ok: false,
    message:
      `cdp-chrome: no profile directory named "${name}" exists under ${userDataDir}.\n` +
      'Chrome would SILENTLY CREATE it and open a profile with no account signed in — every\n' +
      'Google page would then answer as a signed-out stranger. Refusing to launch.\n' +
      '(If the name has a space, quote it: --profile "Profile 3". An unquoted `Profile 3` is\n' +
      ' split by the shell and arrives as the bare word `Profile`.)\n' +
      'Profiles that exist:\n' +
      formatProfiles(profiles),
  };
}

const waitVersion = (timeoutMs = 15000) => pollFor(getVersion, { timeoutMs, intervalMs: 500 });

function launchChrome(profile, urls) {
  const args = [
    `--remote-debugging-port=${PORT}`,
    `--user-data-dir=${USER_DATA_DIR}`,
    '--no-first-run',
    '--no-default-browser-check',
  ];
  if (profile) args.push(`--profile-directory=${profile}`);
  args.push(...urls);
  // Detach so the browser outlives this node process.
  const child = spawn(findChrome(), args, { detached: true, stdio: 'ignore' });
  child.unref();
}

/** Start chrome.exe for a profile and leave spare tabs in its window, so the next calls need no
 *  launch. False means the launch was not seen in time, not that it failed. */
export async function launchProfile(
  { profile, url },
  { launch = launchChrome, ready = async () => true, seen = sawLaunchedTab } = {},
) {
  const code = randomUUID();
  const folder = profile && join(USER_DATA_DIR, profile);
  // Without a named profile there is no spare to leave: Chrome picks the one it used last.
  // The first address is the tab in view, so a spare tab never comes first. Chrome drops a
  // chrome://newtab address given this way.
  launch(
    profile,
    folder
      ? [
          url ?? 'about:blank',
          spareTabUrl(folder, code),
          ...Array(SPARE_TABS - 1).fill(spareTabUrl(folder)),
        ]
      : [url].filter(Boolean),
  );
  if (!(await ready())) return false;
  return folder ? seen(folder, code) : true;
}

/** Open a page in the RUNNING browser. A quiet tab first; chrome.exe is started only when the profile
 *  has none, because that raises its window and pulls the operator's screen along (plan 9344).
 *  `deps` is replaced in tests. */
export async function openInRunning(
  { profile, url },
  { openTab = openTabInProfile, launchFor = launchProfile, log = console.log } = {},
) {
  const name = profile ? `"${profile}"` : 'the profile in front';
  const { status, targetId } = await openTab(profile && join(USER_DATA_DIR, profile), url);
  if (status === 'opened') {
    log(`Opened a background tab in ${name} (tab ${targetId}).`);
    return;
  }
  if (status === 'ready') {
    log(`${name} already has a window open. Nothing was opened.`);
    return;
  }
  log(`No quiet tab in ${name}: asking Chrome to open it.`);
  if (!(await launchFor({ profile, url })))
    log(
      '(could not confirm the launch in time: check the target list below, or run `whoami` to ' +
        'verify the account)',
    );
}

async function printTargets() {
  const pages = await pageTargets();
  console.log('Open page targets:');
  if (!pages.length) return void console.log('  (none)');
  for (const p of pages) console.log(`  ${p.url}  ::  ${p.title || ''}`);
}

async function whoami() {
  const pages = (await pageTargets()).filter((p) => /claude\.ai/.test(p.url));
  if (!pages.length) {
    console.log('No open claude.ai tabs — run `ensure` or open a profile first.');
    return;
  }
  console.log('Logged-in account per open claude.ai tab:');
  // Independent per-tab round-trips — run concurrently, bounded by the slowest tab, not their sum.
  const emails = await Promise.all(pages.map((p) => accountEmail(p.webSocketDebuggerUrl)));
  pages.forEach((p, i) => {
    console.log(`  ${emails[i] || '(not logged in / unreadable)'}  ::  ${p.url}`);
  });
}

export async function main() {
  const argv = process.argv.slice(2);
  let profile = null;
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    // `?? ''` keeps a trailing `--profile` (no value) DISTINGUISHABLE from the flag being absent:
    // null means "not asked for", '' means "asked for and given nothing" — which resolveProfile
    // refuses rather than letting it fall through to Chrome's default profile.
    if (argv[i] === '--profile') profile = argv[++i] ?? '';
    else positional.push(argv[i]);
  }
  const cmd = positional.find((a) => COMMANDS.has(a)) || 'ensure';
  const url = positional.find((a) => /^https?:\/\//.test(a)) || null;

  // `profiles` is pure filesystem — answer it before any CDP probe, so it works with Chrome down.
  if (cmd === 'profiles') {
    const listing = listProfiles();
    console.log(`Profiles under ${USER_DATA_DIR}:`);
    if (!listing.readable) {
      console.error(`  (cannot enumerate: ${listing.error})`);
      // `process.exit` can terminate before a piped stdout drains, truncating the very listing
      // this command exists to print. Set the code and return — every path below does the same.
      process.exitCode = 2;
      return;
    }
    const chrome = readChromeSignins();
    // The Chrome column is unavailable in two shapes: the file is MALFORMED, or it is simply GONE
    // while profile directories exist (someone deleted it) — a genuine first run has neither the
    // file nor any profiles, and must stay silent.
    const chromeSideBlind =
      !chrome.readable || (chrome.error === 'ENOENT' && listing.profiles.length > 0);
    console.log(formatProfiles(listing.profiles, chromeSideBlind ? null : chrome.signins));
    if (chromeSideBlind) {
      // Not a cosmetic loss: a duplicate held ONLY in that registry goes unreported. Refuse for
      // the same reason resolveProfile refuses an unenumerable user-data-dir — a guard that cannot
      // see is not a guard that passes. But say so and keep going, because the cookie-jar half of
      // the scan below needs no Local State at all and is the half that caught `Profile 6` and
      // `Profile 7`; skipping it here (as the first cut of this refusal did) would drop the exact
      // detection this plan exists for.
      console.error(
        `\n  Local State unavailable (${chrome.error}) — the Chrome-side column and the Chrome half\n` +
          '  of the duplicate scan did NOT run. The listing above is the cookie-jar side only.',
      );
    }

    // The duplicate guard (plan 3709). Two profiles holding one account is not a spare, it is a
    // trap: a session picks whichever one a doc happens to name, and the two drift apart on
    // session expiry. Catching it HERE means the first session to run the command finds it, rather
    // than a future plan re-discovering it by accident (which is how `Profile 6` and `Profile 7`
    // were both found). Non-zero exit so a scripted caller cannot miss it. It runs on WHATEVER is
    // readable — a blind Chrome side narrows the scan, it never cancels it.
    const duplicates = findDuplicateAccounts(
      listing.profiles,
      chromeSideBlind ? {} : chrome.signins,
    );
    if (duplicates.length) {
      const red = (s) => (process.stderr.isTTY ? `\x1b[31m${s}\x1b[0m` : s);
      // Derived, not hardcoded: under a CDP_USER_DATA_DIR override, a fixed
      // home-directory chrome-cdp-retired path sends the operator to retire a profile in a Chrome
      // they are not even looking at.
      const retiredDir = `${USER_DATA_DIR.replace(/[\\/]+$/, '')}-retired`;
      console.error('');
      for (const { email, dirs } of duplicates) {
        console.error(
          red(`DUPLICATE: ${email} is signed into ${dirs.length} profiles — ${dirs.join(', ')}`),
        );
      }
      console.error(
        red(
          'One account, one profile (operator ruling 2026-08-16). Retire the extra the plan-3232 way:\n' +
            '  1. close Chrome and WAIT for every chrome.exe on this user-data-dir to exit\n' +
            `  2. move its directory into ${retiredDir}\n` +
            '  3. delete its key from ALL of `Local State`: profile.info_cache,\n' +
            '     profile.profiles_order, profile.last_active_profiles, variations_google_groups,\n' +
            '     and repoint profile.last_used if it named that dir\n' +
            '  4. restart Chrome and RE-RUN this command — Chrome recreates the profile as an empty\n' +
            '     shell on the next launch, so a one-pass retirement is not done until a restarted\n' +
            '     Chrome agrees it is gone (repeat 1-3 on the shell if it came back)\n' +
            '  Procedure: Hobby/docs/runbooks/chrome-profiles.md § One account, one profile.',
        ),
      );
      // A duplicate outranks a blind Chrome side: it is the actionable one.
      process.exitCode = 3;
      return;
    }
    if (chromeSideBlind) process.exitCode = 2;
    return;
  }

  // READ-ONLY commands never launch or open a window — so they run BEFORE the profile check.
  // Validating here too would make `--profile <typo> list` exit 2 on a command that cannot open
  // the wrong account in the first place; the guard belongs on the paths that actually launch.
  if (cmd === 'list' || cmd === 'whoami') {
    const version = await getVersion();
    if (!version) {
      console.log(
        `CDP Chrome is not running on ${ENDPOINT}. Start it with: node scripts/coord/cdp-chrome.mjs`,
      );
      return;
    }
    if (cmd === 'whoami') return whoami();
    await printTargets();
    return;
  }

  // Validate the profile BEFORE any launch — see the resolveProfile block above for why an
  // unknown name is worse than an error: Chrome invents the profile and the wrongness is silent.
  const check = resolveProfile(profile, listProfiles());
  if (!check.ok) {
    console.error(check.message);
    process.exit(2);
  }

  // ensure: bring the browser up if down; open the requested profile/url window if given.
  const existing = await getVersion();
  let version = existing;
  if (!existing) {
    console.log(`Launching CDP Chrome on :${PORT} (data dir ${USER_DATA_DIR})…`);
    await launchProfile(
      { profile, url: url || 'https://claude.ai' },
      { ready: async () => (version = await waitVersion()) },
    );
    if (!version) {
      console.error(`ERROR: CDP endpoint ${ENDPOINT} did not come up within 15s.`);
      process.exit(1);
    }
  } else if (profile || url) {
    await openInRunning({ profile, url });
  }

  console.log(`CDP up: ${version.Browser || '?'} @ ${ENDPOINT}`);
  console.log(`webSocketDebuggerUrl: ${version.webSocketDebuggerUrl || '?'}`);
  await printTargets();
}

// Run ONLY when invoked as the CLI. Without this guard, importing the module to test
// listProfiles/resolveProfile would execute main() and launch a browser (plan 3232).
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    console.error(e.message || e);
    process.exit(1);
  });
}
