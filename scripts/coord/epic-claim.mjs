#!/usr/bin/env node
// scripts/coord/epic-claim.mjs — the marker that one session is running a given epic (plan 6858).
//
// An epic is a big goal cut into many small plans; the one session that orchestrates it holds the
// epic here, keyed by the epic's slug on `refs/heads/coord/epic-claims/<slug>`. The claim is a
// lease of ref-lease.mjs's ref-generic verbs (the spec-sweep-lock.mjs pattern), never a plan claim:
// it lives in its own namespace, so no plan-claim reader ever sees it.
//
// A TAKE ALWAYS WINS. A second session told to run the epic takes it over; the ref's history then
// shows both takes in order, the later one naming the holder it took over from. A RELEASE is a
// tombstone commit, never a delete (a cloud proxy 403s deletes), so the ref exists from the first
// take on, and the next take fast-forwards over the release commit. The epic file never carries
// who holds the epic: the file is the memory, this claim is only the marker.
//
// Messages (first line is what readers judge):
//   take:    epic-claim epic=<slug> session=<id> host=<host> at=<iso> [took-over-from=<session>]
//   release: epic-claim RELEASED epic=<slug> session=<id> at=<iso>
// Held means the ref exists and its tip's first line does not start with `epic-claim RELEASED`.
//
// Usage (exit codes):
//   node scripts/coord/epic-claim.mjs take <slug>
//     0 = held by this session now (or already was); 1 = the tip kept moving, three tries lost;
//     2 = usage; 4 = the push was refused for another reason ("claim not recorded": go on, the
//     epic file is the memory)
//   node scripts/coord/epic-claim.mjs release <slug>
//     0 on every clean outcome (not held, held by another session: nothing written); 4 = push failed
//   node scripts/coord/epic-claim.mjs status [<slug>]
//     0; the holder and the ref's newest commits for one slug, every epic claim with no slug
//
// Tests: scripts/coord/epic-claim.test.mjs (temp bare origin, two clones).

import { hostname } from 'node:os';
import { pathToFileURL } from 'node:url';
import {
  git,
  gitWithLockRetry,
  derivedReadTimeoutMs,
  parseFlags,
  resolveMain,
} from './coord-git.mjs';
import { coordRef } from './coord-refs.mjs';
import { coordinationSessionId } from './coord-session-id.mjs';
import { acquireRefLease, releaseRefLease, readRefTip } from './ref-lease.mjs';
import { EPIC_SLUG_RX } from './plan-record.mjs';

const EPIC_CLAIM_PREFIX = `${coordRef('epic-claims')}/`;
const SNAPSHOT_PREFIX = 'refs/remotes/epic-claim-snapshot/';
const SNAPSHOT_REFSPEC = `+${EPIC_CLAIM_PREFIX}*:${SNAPSHOT_PREFIX}*`;
// How many times one take re-reads a tip that moved under it before it gives up (busy).
// The bound is plan 6858 execution note E4 ("at most three attempts in all"), a design choice of that plan, not a measurement.
const TAKE_ATTEMPTS = 3;
const HISTORY_LIMIT = 10;
const RELEASED_RX = /^epic-claim RELEASED(?:\s|$)/;

function epicClaimRef(slug) {
  if (typeof slug !== 'string' || !EPIC_SLUG_RX.test(slug)) {
    throw new Error(`epic-claim: "${slug}" is not an epic slug (lowercase words joined by dashes)`);
  }
  return `${EPIC_CLAIM_PREFIX}${slug}`;
}

// --- message format ------------------------------------------------------------

function buildTakeMessage({ slug, session, host, at, tookOverFrom }) {
  return (
    `epic-claim epic=${slug} session=${session} host=${host} at=${at}` +
    (tookOverFrom ? ` took-over-from=${tookOverFrom}` : '') +
    '\n'
  );
}

function buildReleaseMessage({ slug, session, at }) {
  return `epic-claim RELEASED epic=${slug} session=${session} at=${at}\n`;
}

// A commit message → { held, session, host, at, tookOverFrom }, or null when it is no epic-claim
// message at all. An unreadable take still reads as held, with null fields.
function parseEpicClaimMessage(body) {
  const first = String(body ?? '').split('\n')[0];
  if (!/^epic-claim /.test(first)) return null;
  const get = (k) => (first.match(new RegExp(`(?:^| )${k}=(\\S+)`)) || [])[1] ?? null;
  return {
    held: !RELEASED_RX.test(first),
    session: get('session'),
    host: get('host'),
    at: get('at'),
    tookOverFrom: get('took-over-from'),
  };
}

// A tip → its holder, or null when there is no ref or the tip is a release.
function holderOf(tip) {
  if (!tip) return null;
  const parsed = parseEpicClaimMessage(tip.body);
  if (parsed && !parsed.held) return null;
  return {
    sha: tip.sha,
    session: parsed?.session ?? null,
    host: parsed?.host ?? null,
    at: parsed?.at ?? null,
    tookOverFrom: parsed?.tookOverFrom ?? null,
  };
}

// --- core ops ------------------------------------------------------------------

/**
 * Take the epic for `session`. A take always wins; returns
 *   { taken: true, sha, tookOverFrom? }  the ref's tip is our take (also: we already held it,
 *                                        with `unchanged: true` and nothing written)
 *   { taken: false, busy: true, tip }    the tip moved under every attempt; `tip` is the live holder
 *   { taken: false, error: true, stderr } the push was refused for a non-contention reason
 */
export function takeEpic(
  mainDir,
  slug,
  { session, host = hostname(), now = () => new Date(), gitImpl } = {},
) {
  const ref = epicClaimRef(slug);
  if (!session) throw new Error('epic-claim: take needs a session identity');
  let live = null;
  for (let attempt = 0; attempt < TAKE_ATTEMPTS; attempt++) {
    const tip = readRefTip(mainDir, ref, { gitImpl });
    const holder = holderOf(tip);
    if (holder && holder.session === session) {
      return { taken: true, unchanged: true, sha: holder.sha };
    }
    const tookOverFrom = holder ? (holder.session ?? 'unknown') : null;
    const message = buildTakeMessage({
      slug,
      session,
      host,
      at: now().toISOString(),
      tookOverFrom,
    });
    const r = acquireRefLease(mainDir, { ref, message, expectTip: tip ? tip.sha : null, gitImpl });
    if (r.won) return { taken: true, sha: r.sha, ...(tookOverFrom ? { tookOverFrom } : {}) };
    if (r.error) return { taken: false, error: true, stderr: r.stderr };
    live = holderOf(readRefTip(mainDir, ref, { gitImpl })) ?? { sha: r.tip };
  }
  return { taken: false, busy: true, tip: live };
}

/**
 * Release the epic if `session` holds it; never takes anything from another session. Returns
 *   { released: true, sha }                       our release commit is the tip
 *   { released: false, notHeld: true }            nothing held it; nothing written
 *   { released: false, holder }                   another session holds it; nothing written
 *   { released: false, error: true, stderr }      the push failed for a non-contention reason
 */
export function releaseEpic(mainDir, slug, { session, now = () => new Date(), gitImpl } = {}) {
  const ref = epicClaimRef(slug);
  if (!session) throw new Error('epic-claim: release needs a session identity');
  const tip = readRefTip(mainDir, ref, { gitImpl });
  const holder = holderOf(tip);
  if (!holder) return { released: false, notHeld: true };
  if (holder.session !== session) return { released: false, holder };
  const r = releaseRefLease(mainDir, {
    ref,
    expectedSha: tip.sha,
    message: buildReleaseMessage({ slug, session, at: now().toISOString() }),
    gitImpl,
  });
  if (r.released) return { released: true, sha: r.sha };
  if (r.error) return { released: false, error: true, stderr: r.stderr };
  // holder-changed or absent: report what holds the ref now.
  const fresh = holderOf(readRefTip(mainDir, ref, { gitImpl }));
  return fresh ? { released: false, holder: fresh } : { released: false, notHeld: true };
}

/** Holder and newest commits of one epic: { held, holder, history: [{ sha, line }] }. */
export function epicStatus(mainDir, slug, { gitImpl } = {}) {
  const ref = epicClaimRef(slug);
  const tip = readRefTip(mainDir, ref, { gitImpl });
  if (!tip) return { held: false, holder: null, history: [] };
  const run = gitImpl ?? git;
  const out = run(mainDir, ['log', `--max-count=${HISTORY_LIMIT}`, '--format=%H%x1f%s', tip.sha]);
  const history = String(out)
    .split('\n')
    .filter(Boolean)
    .map((l) => {
      const [sha, line] = l.split('\x1f');
      return { sha, line };
    });
  const holder = holderOf(tip);
  return { held: Boolean(holder), holder, history };
}

/**
 * Every epic claim: `{ <slug>: { held, session, host, at } }`, or `null` on any failure (the
 * epic view then prints "holder unknown"). One fetch of the namespace into a private snapshot,
 * one `for-each-ref` over it (the heldClaimsMap pattern), so a view never disturbs real refs.
 */
export function readEpicHolders(mainDir) {
  try {
    gitWithLockRetry(mainDir, ['fetch', '--quiet', '--prune', 'origin', SNAPSHOT_REFSPEC], {
      timeout: derivedReadTimeoutMs(mainDir),
    });
    const out = git(mainDir, [
      'for-each-ref',
      '--format=%(refname)%00%(objectname)%00%(contents)%1e',
      SNAPSHOT_PREFIX,
    ]);
    const holders = {};
    for (const row of String(out)
      .split('\x1e')
      .map((s) => s.trim())
      .filter(Boolean)) {
      const [snapRef, , body = ''] = row.split('\0');
      if (!snapRef?.startsWith(SNAPSHOT_PREFIX)) continue;
      const slug = snapRef.slice(SNAPSHOT_PREFIX.length);
      const p = parseEpicClaimMessage(body);
      holders[slug] = {
        held: p ? p.held : false,
        session: p?.session ?? null,
        host: p?.host ?? null,
        at: p?.at ?? null,
      };
    }
    return holders;
  } catch {
    return null;
  }
}

// --- CLI -------------------------------------------------------------------------

const USAGE = 'usage: epic-claim.mjs take <slug> | release <slug> | status [<slug>]';

function describeHolder(h) {
  return `${h.session ?? 'unknown session'} on ${h.host ?? 'unknown host'} since ${h.at ?? '?'}`;
}

/**
 * Run the CLI against `argv` (the words after the script name) and return the exit code, the same
 * contract as spec-sweep-lock.mjs's main. `mainDir`, `env` and `out`/`err` are parameters so a
 * test drives it against a fixture checkout under a chosen identity.
 */
export function main(
  argv = process.argv.slice(2),
  {
    mainDir,
    env = process.env,
    out = (s) => console.log(s),
    err = (s) => console.error(s),
    gitImpl,
  } = {},
) {
  try {
    const { cmd, positionals } = parseFlags(argv, { label: 'epic-claim', subcommand: true });
    if (!['take', 'release', 'status'].includes(cmd)) {
      err(`epic-claim: unknown command. ${USAGE}`);
      return 2;
    }
    const slug = positionals[0];
    if (cmd !== 'status' && !slug) {
      err(`epic-claim: ${cmd} needs a slug. ${USAGE}`);
      return 2;
    }
    // Validate before any git call (a bad slug is usage, not a failure).
    if (slug !== undefined) epicClaimRef(slug);
    const dir = mainDir ?? resolveMain();

    if (cmd === 'status') {
      if (!slug) {
        const holders = readEpicHolders(dir);
        if (holders === null) {
          err('epic-claim: holders unknown (the claim refs could not be read)');
          return 0;
        }
        const held = Object.entries(holders).filter(([, h]) => h.held);
        if (held.length === 0) out('no epic is held');
        for (const [s, h] of held) out(`${s}: held by ${describeHolder(h)}`);
        return 0;
      }
      const st = epicStatus(dir, slug, { gitImpl });
      out(st.held ? `${slug}: held by ${describeHolder(st.holder)}` : `${slug}: not held`);
      for (const h of st.history) out(`  ${h.sha.slice(0, 8)} ${h.line}`);
      return 0;
    }

    const session = coordinationSessionId(env);
    if (!session) {
      err('epic-claim: no coordination identity (set COORD_SESSION_ID or run inside a session)');
      return 2;
    }

    if (cmd === 'take') {
      const r = takeEpic(dir, slug, { session, gitImpl });
      if (r.taken) {
        out(
          r.unchanged
            ? `epic-claim: ${slug} is already held by this session`
            : `epic-claim: took ${slug}` + (r.tookOverFrom ? ` over from ${r.tookOverFrom}` : ''),
        );
        return 0;
      }
      if (r.busy) {
        err(
          `epic-claim: ${slug} kept changing hands; live tip ${r.tip?.sha?.slice(0, 8) ?? '?'}` +
            (r.tip?.session ? ` (${describeHolder(r.tip)})` : '') +
            '. Run take again.',
        );
        return 1;
      }
      err(
        `epic-claim: claim not recorded (push refused). Go on: the epic file is the memory.\n${r.stderr}`,
      );
      return 4;
    }

    // release
    const r = releaseEpic(dir, slug, { session, gitImpl });
    if (r.released) {
      out(`epic-claim: released ${slug}`);
      return 0;
    }
    if (r.error) {
      err(`epic-claim: release push failed:\n${r.stderr}`);
      return 4;
    }
    out(
      r.holder
        ? `epic-claim: ${slug} is held by ${describeHolder(r.holder)}, not by this session; nothing written`
        : `epic-claim: ${slug} is not held; nothing written`,
    );
    return 0;
  } catch (e) {
    err(`epic-claim: ${e.message}`);
    return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(main());
}
