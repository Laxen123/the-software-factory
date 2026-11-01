// scripts/coord/cloud-env-lib.mjs — the generic core that copies a local env file into ONE
// claude.ai cloud environment's variables box, without any secret value passing through stdout,
// stderr, a log, or a model's context.
//
// WHY (plan 4491): a cloud environment's variables box holds the tokens a cloud session needs (the
// git push token, an optional Codex login). The local env file is the ONE master copy; the box is
// rebuilt from it. Typing or pasting into the box by hand drifts, and a Claude session must never
// see the values, so the write is done by a standalone node process instead. This module is the
// shared engine; `sync-cloud-env.mjs` is the kit-facing command, and a project may wrap the same
// engine in a fleet tool of its own (several accounts, several boxes).
//
// HOW the no-values guarantee holds: the caller reads the env file itself and this module does the
// whole read-modify-write INSIDE one same-origin `fetch` in a signed-in claude.ai tab, driven over
// the Chrome DevTools Protocol (cdp-page.mjs). The box's current values never leave the browser;
// the new values travel only inside the injected expression (built here, never printed). Only a
// REDACTED summary comes back: key NAMES added / removed / changed, counts, and HTTP status codes.
// A non-2xx response body is never attached, because a 4xx that echoes the submitted fields would
// carry values.
//
// The web app's endpoint and body shape (captured from the claude.ai UI's own Save):
//   POST /v1/environment_providers/private/organizations/<org>/environments/<envId>
//   body: { name, description, config: { ...fetched config, environment: {KEY:VALUE...} } }
//   org  = the bootstrap.account.memberships[] organization whose GET of <envId> succeeds (tried
//          in order; memberships[0] can be an API org that answers 403, see buildSyncExpr)
// It is an internal web API, not a published one, so it can change without notice; every failure
// comes back as a named field, never a guess.
//
// Rule 3 (docs/coord/scripts-layout.md): imports only node: builtins and scripts/coord siblings.

import { spawnSync } from 'node:child_process';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { accountEmail, evaluateInPage, pageTargets, pollFor } from './cdp-page.mjs';
import { DEFAULT_CODEX_AUTH_ENV_VAR, DEFAULT_GIT_PAT_ENV_VAR } from './coord-config.mjs';
import { gitRepoIsolatedEnv } from './child-env.mjs';
import { parseEnvFile } from './env-file.mjs';

/** A claude.ai environment id. Strict on purpose: the id is concatenated into the API path, so a
 *  traversal like `env_good/../env_other` must never reach it. */
export const ENV_ID_RX = /^env_[A-Za-z0-9]+$/;

/** The only page origin a secret may be sent from. */
export const CLAUDE_ORIGIN = 'https://claude.ai';

/** The dotenv-style body parser, re-exported from its zero-import leaf (env-file.mjs). */
export { parseEnvFile };

/** Pure: names of keys whose value is empty. sync-cloud-env.mjs REFUSES such a file (names
 *  only, never a value): an untouched copy of drain.env.example would otherwise overwrite a working
 *  token in the box with an empty string. A key that is not wanted is commented out instead. */
export function emptyValueKeys(vars) {
  return Object.keys(vars || {}).filter((k) => vars[k] === '');
}

/** Pure: the ONE empty-value refusal — `{ error, kind: 'empty-value', emptyKeys }` naming the
 *  keys only, or null when every value is set. refreshOneBox returns it before touching any tab,
 *  and a CLI may call it up front (before even resolving a CDP endpoint) so a refused file never
 *  reaches the browser layer at all. */
export function emptyValueRefusal(vars) {
  const empty = emptyValueKeys(vars);
  if (!empty.length) return null;
  return {
    error: `empty value for: ${empty.join(', ')}. Fill it in, or comment the line out (put # in front). Nothing was sent.`,
    kind: 'empty-value',
    emptyKeys: empty,
  };
}

/** Pure diff of a box's current env map vs the master map — key NAMES only in the result, so it is
 *  leak-safe to return from the page. Injected into the page expression via `.toString()` (see
 *  buildSyncExpr) so there is ONE implementation, unit-tested here and reused in the browser.
 *  `Object.hasOwn` (not `k in`) so an inherited name like `toString` in the master is classified as
 *  `added`, not mis-reported as `changed`. */
export function computeEnvDiff(curEnv, newVars) {
  const cur = curEnv || {};
  const nw = newVars || {};
  const curKeys = Object.keys(cur);
  const newKeys = Object.keys(nw);
  return {
    added: newKeys.filter((k) => !Object.hasOwn(cur, k)),
    removed: curKeys.filter((k) => !Object.hasOwn(nw, k)),
    changed: newKeys.filter((k) => Object.hasOwn(cur, k) && cur[k] !== nw[k]),
  };
}

/**
 * The page-side worker, as an expression string for `evaluateInPage`. Receives the NEW vars as a
 * JS object literal and the target envId; returns ONLY a redacted JSON summary. `apply` gates the
 * POST; `allowRemove` gates a write that would delete a key the box has but the file lacks.
 *
 * Summary shape: `{ org_ok, getStatus, orgIndex, orgCount, curKeyCount, newKeyCount, added,
 * removed, changed, applied, noop?, refused?, postStatus?, postError?, verified?, verifyDiff?,
 * verifyStatus?, error?, status?, orgStatuses? }`. A failed read carries `orgStatuses`, the GET
 * status per organization tried in membership order (codes only, never a body).
 */
export function buildSyncExpr(newVars, envId, apply, allowRemove, initScript = null) {
  return `(async () => {
    // Assert the ORIGIN in the page itself, right before the secrets are used. This is the real
    // guard: a Node-side URL check races a tab navigation, and a loose host match could pick a
    // look-alike. If this tab is not exactly claude.ai, abort before any secret goes anywhere.
    if (location.origin !== ${JSON.stringify(CLAUDE_ORIGIN)})
      return JSON.stringify({ error: 'wrong origin: ' + location.origin });
    const INIT = ${JSON.stringify(initScript)};
    // Trailing spaces and end-of-file newlines are not drift. A CR is: bash on the box reads
    // \`set -e\\r\` as a bad option, so a CRLF script is broken and must be rewritten (plan 4879).
    // Strip only LFs at the end: trimEnd() would also eat a final-line CR and hide it.
    const normalizeScript = (s) => String(s ?? '').replace(/[ \\t]+$/gm, '').replace(/\\n+$/, '');
    const NEW = ${JSON.stringify(newVars)};
    const ENV = ${JSON.stringify(envId)};
    const APPLY = ${apply ? 'true' : 'false'};
    const ALLOW_REMOVE = ${allowRemove ? 'true' : 'false'};
    const computeEnvDiff = ${computeEnvDiff.toString()};
    const H = { 'content-type': 'application/json', accept: 'application/json',
      'anthropic-version': '2023-06-01', 'anthropic-client-platform': 'web_claude_ai' };
    const bootRes = await fetch('/api/bootstrap', { headers: { accept: 'application/json' } });
    if (!bootRes.ok) return JSON.stringify({ error: 'bootstrap failed', status: bootRes.status });
    const boot = await bootRes.json();
    // The environment lives in exactly ONE of the account's organizations, and memberships[0] is
    // NOT reliably it: an account that also holds an API (Console) org lists that org FIRST, and the
    // env GET there answers 403 (seen 2026-10-11 on home + zed: [api org 403, claude_max org 200]).
    // So try every membership in order and keep the first org whose GET succeeds — the env's own
    // owner is the authority, not a guess about which org is "the" Claude one.
    const orgs = [...new Set(((boot && boot.account && boot.account.memberships) || [])
      .map((m) => m && m.organization && m.organization.uuid).filter(Boolean))];
    if (!orgs.length) return JSON.stringify({ error: 'org uuid not found in bootstrap' });
    const orgStatuses = [];
    let base = null;
    let gr = null;
    for (const org of orgs) {
      const b = '/v1/environment_providers/private/organizations/' + org + '/environments/' + ENV;
      const r = await fetch(b, { headers: H, credentials: 'include' });
      orgStatuses.push(r.status);
      if (r.ok) { base = b; gr = r; break; }
    }
    // Status codes only (one per org tried, in membership order) — never a response body.
    if (!gr) return JSON.stringify({ error: 'GET failed', status: orgStatuses[orgStatuses.length - 1], orgStatuses });
    const cur = await gr.json();
    const curEnv = (cur.config && cur.config.environment) || {};
    const { added, removed, changed } = computeEnvDiff(curEnv, NEW);
    const summary = { org_ok: true, getStatus: gr.status, orgIndex: orgStatuses.length - 1,
      orgCount: orgs.length, curKeyCount: Object.keys(curEnv).length,
      newKeyCount: Object.keys(NEW).length, added, removed, changed, applied: false,
      ...(INIT !== null ? { initScriptChanged: normalizeScript(cur.config?.init_script) !== normalizeScript(INIT) } : {}) };
    if (!APPLY) return JSON.stringify(summary);
    // Idempotent no-op: nothing to write, so skip the POST entirely.
    if (!added.length && !removed.length && !changed.length && !summary.initScriptChanged) {
      summary.applied = true; summary.noop = true;
      if (INIT !== null) summary.initScriptVerified = true;
      return JSON.stringify(summary);
    }
    // DESTRUCTIVE-DELETE GUARD: a full-object write deletes any key the box has but the file lacks.
    // A malformed file line (missing '='), a dropped key, or an inherited-name quirk shows up as
    // 'removed', so refuse unless the caller explicitly opts into deletion.
    if (removed.length && !ALLOW_REMOVE) {
      summary.refused = 'would REMOVE ' + removed.length + ' key(s); re-run with --allow-remove if intended';
      return JSON.stringify(summary);
    }
    // Preserve the FETCHED config object and swap only the environment map, so a field the API
    // adds later survives the round-trip. Top level stays {name, description, config} to match the
    // UI's own Save shape (id/timestamps are not sent).
    const body = { name: cur.name, description: cur.description || '',
      config: { ...(cur.config || {}), environment: NEW, ...(INIT !== null ? { init_script: INIT } : {}) } };
    const pr = await fetch(base, { method: 'POST', headers: H, credentials: 'include', body: JSON.stringify(body) });
    summary.postStatus = pr.status;
    summary.applied = pr.ok;
    // Deliberately do NOT attach the response body: a 4xx that echoes submitted fields would carry
    // secret VALUES out of the page. The status code is enough.
    if (!pr.ok) { summary.postError = 'non-2xx (body withheld to keep values out of the output)'; return JSON.stringify(summary); }
    // POST-WRITE VERIFY: a 2xx is not proof of persistence (an ack can come before the write lands,
    // and a concurrent writer can clobber). Re-GET and confirm the box now matches NEW.
    const vr = await fetch(base, { headers: H, credentials: 'include' });
    if (vr.ok) {
      const vConfig = (await vr.json()).config || {};
      const vEnv = vConfig.environment || {};
      const vd = computeEnvDiff(vEnv, NEW);
      summary.verified = !vd.added.length && !vd.removed.length && !vd.changed.length;
      if (INIT !== null) {
        summary.initScriptVerified = normalizeScript(vConfig.init_script) === normalizeScript(INIT);
        summary.verified = summary.verified && summary.initScriptVerified;
      }
      if (!summary.verified) summary.verifyDiff = vd; // key names only
    } else {
      summary.verified = false;
      if (INIT !== null) summary.initScriptVerified = false;
      summary.verifyStatus = vr.status;
    }
    return JSON.stringify(summary);
  })()`;
}

/** Only the EXACT claude.ai origin is eligible: parse the URL rather than regex-matching a prefix,
 *  so a look-alike host like `claude.ai.example.org` cannot pass. (The page-side code re-asserts
 *  `location.origin` too, which is the real guard against a tab navigating after this check.) */
export function isClaudeOrigin(u) {
  try {
    return new URL(u).origin === CLAUDE_ORIGIN;
  } catch {
    return false;
  }
}

/**
 * Resolve the claude.ai tab, run the page-side read-modify-write in it, and return a redacted
 * summary. Never throws on an expected failure; every failure comes back as a field on the returned
 * object, so a caller looping over several boxes can keep going past one bad box.
 *
 * TWO tab-matching modes, chosen by which of `marker` / `exactUrl` is given:
 *   - `marker`: a SUBSTRING of a claude.ai tab's URL, typed by a person. A loose substring (for
 *     example just "claude.ai") can match tabs signed into DIFFERENT accounts, so more than one
 *     match is refused outright (kind `multi-tab`) rather than guessed at. Zero matches is `no-tab`.
 *     `deps.onNoMatch`, when given, gets one chance to open a tab before the single retry.
 *   - `exactUrl`: byte-equal against a tab URL the CALLER built itself (a fleet tool that opens its
 *     own tabs), never typed by a person. Duplicates are normal there (the tool opened the same URL
 *     on earlier runs), so a duplicate is not fatal: each candidate's SIGNED-IN account is checked
 *     against `expectedEmail` (`deps.accountEmail`) before the page is touched, and the first match
 *     wins. A missing `expectedEmail` refuses outright (kind `no-account-on-record`): a guard with
 *     nothing to compare against must fail closed. Opening the tab (`deps.onNoMatch`, fired at most
 *     once, spawn-only), re-listing candidates, and waiting for the page to be ready are ONE bounded
 *     poll (`deps.readinessTimeoutMs` / `readinessIntervalMs`, default 30000 / 500 ms). A failed
 *     window reports `no-tab` when no candidate ever appeared, else `account-mismatch` or
 *     `identity-unreadable` from the LAST attempt that saw candidates (a later empty attempt never
 *     erases that evidence). A transport exception while re-listing or opening stops the poll at
 *     once and comes back as kind `unexpected` with the real message, never as a misleading
 *     timeout. The very first listing runs outside the poll so its exception propagates to the
 *     caller.
 *
 * Returns either:
 *   - `{ error, kind, tabs? }` — the page was never reached. `kind` is one of `no-tab`,
 *     `multi-tab`, `account-mismatch`, `identity-unreadable`, `no-account-on-record`, `unreadable`
 *     (evaluate returned null), `unparseable`, `unexpected`, `empty-value` (a key in `vars` has an
 *     empty value; `emptyKeys` names them, checked before any tab is touched).
 *   - the page-side summary (buildSyncExpr's shape) plus `pageUrl`. Only this case may carry an
 *     `.error` with no `kind` (the page's own API failure) or `.refused` (the delete guard).
 */
export async function refreshOneBox({
  envId,
  marker,
  exactUrl,
  expectedEmail,
  vars,
  apply,
  allowRemove,
  initScript = null,
  deps = {},
}) {
  const {
    pageTargets: pt = pageTargets,
    evaluateInPage: ev = evaluateInPage,
    accountEmail: getAccountEmail = accountEmail,
    pollFor: pf = pollFor,
    onNoMatch,
    readinessTimeoutMs = 30000,
    readinessIntervalMs = 500,
  } = deps;

  // EMPTY-VALUE GUARD (plan 4491), before any tab is even looked up: the write replaces the whole
  // box, so a blank line in the master (an untouched template copy, a half-edited file) would
  // overwrite a working token with an empty string. Refused for a dry run too, naming keys only.
  const emptyRefusal = emptyValueRefusal(vars);
  if (emptyRefusal) return emptyRefusal;

  const findMatches = async () => {
    const pages = await pt();
    return {
      pages,
      matches: pages.filter((p) => {
        if (!isClaudeOrigin(p.url || '')) return false;
        return exactUrl ? p.url === exactUrl : (p.url || '').includes(marker);
      }),
    };
  };

  let page;
  if (exactUrl) {
    if (!expectedEmail) {
      return {
        error: `refusing to touch "${exactUrl}" — no expected account email on record for this box; a missing identity guard must fail closed, never wave a tab through`,
        kind: 'no-account-on-record',
        tabs: [],
      };
    }
    const { matches: initialMatches } = await findMatches();
    let attempts = [];
    let sawReadable = false;
    let sawAnyCandidate = false;
    let spawned = initialMatches.length > 0; // already present — never needs a spawn
    // ONE coherent evidence snapshot: updated ONLY by an attempt that actually saw candidates, so a
    // later candidate-less attempt can never overwrite it with an empty reset.
    let lastNonEmptyAttempts = [];
    let lastNonEmptySawReadable = false;
    let lastNonEmptyMatches = [];
    let firstAttempt = true;
    // `pollFor` swallows a throw from its check and keeps polling, which would turn a transport
    // error into a misleading timeout. A truthy sentinel stops the poll at once instead; the real
    // exception travels out through the closure variable.
    const TRANSPORT_ERROR = Symbol('refreshOneBox:transport-error');
    let transportError = null;
    page =
      (await pf(
        async () => {
          let curMatches;
          if (firstAttempt) {
            curMatches = initialMatches;
          } else {
            try {
              curMatches = (await findMatches()).matches;
            } catch (e) {
              transportError = e;
              return TRANSPORT_ERROR;
            }
          }
          firstAttempt = false;
          attempts = [];
          sawReadable = false;
          if (curMatches.length === 0) {
            if (!spawned && onNoMatch) {
              spawned = true;
              try {
                await onNoMatch(); // spawn-only; the NEXT attempt's re-list finds it
              } catch (e) {
                transportError = e;
                return TRANSPORT_ERROR;
              }
            }
            return null;
          }
          sawAnyCandidate = true;
          for (const candidate of curMatches) {
            const email = await getAccountEmail(candidate.webSocketDebuggerUrl);
            if (email == null) {
              attempts.push(`${candidate.url}: could not read the signed-in account`);
              continue;
            }
            sawReadable = true;
            if (email.toLowerCase() !== expectedEmail.toLowerCase()) {
              attempts.push(`${candidate.url}: signed in as ${email}, expected ${expectedEmail}`);
              continue;
            }
            return candidate;
          }
          lastNonEmptyAttempts = attempts;
          lastNonEmptySawReadable = sawReadable;
          lastNonEmptyMatches = curMatches;
          return null;
        },
        { timeoutMs: readinessTimeoutMs, intervalMs: readinessIntervalMs },
      )) || null;
    if (page === TRANSPORT_ERROR) {
      return {
        error: `tab acquisition for "${exactUrl}" failed: ${transportError?.message || String(transportError)}`,
        kind: 'unexpected',
      };
    }
    if (!page) {
      return sawAnyCandidate
        ? {
            error: `tried ${lastNonEmptyAttempts.length} exact-match tab(s) for "${exactUrl}" (expected ${expectedEmail}) within ${readinessTimeoutMs}ms, none usable — refusing to touch a possibly-wrong account: ${lastNonEmptyAttempts.join('; ') || 'no candidates found'}`,
            kind: lastNonEmptySawReadable ? 'account-mismatch' : 'identity-unreadable',
            tabs: lastNonEmptyMatches.map((p) => p.url),
          }
        : {
            error: `no claude.ai CDP tab matching "${exactUrl}" appeared within ${readinessTimeoutMs}ms`,
            kind: 'no-tab',
            tabs: [],
          };
    }
  } else {
    let { pages, matches } = await findMatches();
    if (matches.length === 0 && onNoMatch) {
      await onNoMatch();
      ({ pages, matches } = await findMatches());
    }
    if (matches.length === 0) {
      return {
        error: `no claude.ai CDP tab matching "${marker}"`,
        kind: 'no-tab',
        tabs: pages.map((p) => p.url),
      };
    }
    if (matches.length > 1) {
      return {
        error: `"${marker}" matches ${matches.length} claude.ai tabs — narrow --marker to one`,
        kind: 'multi-tab',
        tabs: matches.map((p) => p.url),
      };
    }
    page = matches[0];
  }

  // Accepted residual risk: the identity check above and this evaluate run on the SAME tab within
  // the same attempt, and the page-side code re-asserts the origin before any secret is used; a
  // sign-out landing in that narrow window is not re-checked here.
  const raw = await ev(
    page.webSocketDebuggerUrl,
    buildSyncExpr(vars, envId, apply, allowRemove, initScript),
    {
      timeoutMs: 30000,
    },
  );
  if (raw == null) {
    return { error: 'page evaluate returned null (tab unreadable?)', kind: 'unreadable' };
  }
  let res;
  try {
    res = JSON.parse(raw);
  } catch {
    // Never echo `raw` here: the page only ever returns a redacted summary, but a tab that
    // navigated mid-call could return anything, and this string is printed.
    return { error: 'unparseable page result', kind: 'unparseable' };
  }
  return { ...res, pageUrl: page.url };
}

/** Pure: whether a summary carries a well-shaped drift record (`added` / `removed` / `changed` all
 *  arrays). A summary lacking one must never be read as "no drift": `{}` would otherwise look like a
 *  clean, in-sync box when the comparison was never made. */
export function hasDriftShape(summary) {
  return (
    Array.isArray(summary?.added) &&
    Array.isArray(summary?.removed) &&
    Array.isArray(summary?.changed)
  );
}

/** Pure: whether a refreshOneBox summary counts as SUCCESS. No error, no delete refusal; a dry run
 *  succeeds only when the box is CONFIRMED in sync (drift of any kind is not success); an apply run
 *  succeeds on a clean no-op or a write whose re-read came back `verified === true` (a MISSING
 *  `verified` is never a pass). */
export function boxSucceeded(summary, apply) {
  if (summary.error || summary.kind) return false;
  if (summary.refused) return false;
  if (!apply) {
    if (!hasDriftShape(summary)) return false;
    const dirty = summary.added.length + summary.removed.length + summary.changed.length > 0;
    return !dirty && !summary.initScriptChanged;
  }
  if (!summary.applied) return false;
  if (summary.noop) return true;
  return summary.verified === true;
}

/** Pure: whether a `path.relative(repoRoot, file)` result points OUTSIDE the repository. Only a
 *  whole `..` path SEGMENT counts (`..`, `../x`, `..\x`) or an absolute result (another drive on
 *  Windows); an in-repo name that merely starts with dots, like `..env` or `..secrets/x`, is
 *  inside and must get the git checks. On Windows (`pathSep` `\`) both separators count; on POSIX
 *  only `/`, because there a backslash is an ordinary file-name character. `pathSep` and
 *  `isAbs` are parameters so both platforms are testable anywhere. */
export function isOutsideRepoRel(rel, { pathSep = sep, isAbs = isAbsolute } = {}) {
  if (rel === '..' || isAbs(rel)) return true;
  if (rel.startsWith('../')) return true;
  return pathSep === '\\' && rel.startsWith('..\\');
}

/**
 * IO (git only, never reads the file): refuse an env file that git could ever commit.
 *
 *   - a file INSIDE the repo must be untracked AND matched by `.gitignore` (`git check-ignore`);
 *   - a file OUTSIDE the repo's working tree is out of git's reach and allowed (`outsideRepo`).
 *
 * Returns `{ ok: true, outsideRepo }` or `{ ok: false, reason }` with a fix the reader can act on.
 * Fails CLOSED: any git error other than the documented "not ignored" exit is a refusal.
 * `runGit(args) -> { status }` is injectable for tests; the default spawns `git -C <repoRoot>`.
 */
export function checkEnvFileSafety({ repoRoot, filePath, runGit } = {}) {
  const run =
    runGit ||
    ((args) => {
      const r = spawnSync('git', ['-C', repoRoot, ...args], {
        stdio: 'ignore',
        windowsHide: true,
        env: gitRepoIsolatedEnv(),
      });
      return { status: r.status, error: r.error };
    });
  const abs = resolve(repoRoot, filePath);
  const rel = relative(resolve(repoRoot), abs);
  if (rel === '') return { ok: false, reason: `${filePath} is the repository root, not a file` };
  if (isOutsideRepoRel(rel)) return { ok: true, outsideRepo: true };
  const relPosix = rel.split('\\').join('/');
  const tracked = run(['ls-files', '--error-unmatch', '--', relPosix]);
  if (tracked.error) return { ok: false, reason: `could not run git to check ${relPosix}` };
  if (tracked.status === 0) {
    return {
      ok: false,
      reason: `${relPosix} is TRACKED by git — its values are in your history. Run "git rm --cached ${relPosix}", add it to .gitignore, commit, and rotate every token it held.`,
    };
  }
  const ignored = run(['check-ignore', '-q', '--', relPosix]);
  if (ignored.error) return { ok: false, reason: `could not run git to check ${relPosix}` };
  if (ignored.status === 0) return { ok: true, outsideRepo: false };
  if (ignored.status === 1) {
    return {
      ok: false,
      reason: `${relPosix} is NOT git-ignored, so one "git add ." would commit your tokens. Add the line "${relPosix}" to .gitignore first.`,
    };
  }
  return {
    ok: false,
    reason: `git check-ignore failed for ${relPosix} (exit ${ignored.status}) — refusing rather than guessing`,
  };
}

/** The `drain.env.example` template the kit ships: key NAMES only, never a value. The optional
 *  Codex login line is commented out so an untouched copy never pushes an empty variable. */
export function drainEnvExampleText({
  gitPatEnvVar = DEFAULT_GIT_PAT_ENV_VAR,
  codexAuthEnvVar = DEFAULT_CODEX_AUTH_ENV_VAR,
} = {}) {
  return [
    '# drain.env.example: the variable NAMES a cloud environment needs. No values live here.',
    '#',
    '# Copy this file to drain.env (it is git-ignored), put the real values there, then run:',
    '#   node scripts/coord/sync-cloud-env.mjs --env <envId>            (dry run)',
    '#   node scripts/coord/sync-cloud-env.mjs --env <envId> --apply    (write)',
    '# drain.env is the ONE master copy. Never commit it, and never paste a value into a',
    '# Claude session. Guide: docs/coord/cloud-setup.md',
    '',
    '# Required for cloud drains: a fine-grained GitHub token for this repository only,',
    '# with Contents: read and write.',
    `${gitPatEnvVar}=`,
    '',
    '# Optional: base64 of your Codex login file, only needed for /gpt-review in the cloud.',
    '# Remove the leading "# " to use it.',
    `# ${codexAuthEnvVar}=`,
    '',
  ].join('\n');
}
