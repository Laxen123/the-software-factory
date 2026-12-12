// scripts/coord/junction-guard.mjs (plan 2697; mechanism found by plan 2401)
// ONE owner for the "unlink a node_modules junction before anything recursively deletes the
// directory holding it" hazard. Extracted from done-worktree.mjs so the OTHER recursive deleter
// in the land spine — sweep-deferred-worktrees.mjs — can arm the same guard without importing
// done-worktree.mjs (which imports the sweep: that direction is a cycle).
//
// THE HAZARD (plan 2401). The post-land close-out (plan 971) runs in an ephemeral finish
// worktree `.claude/worktrees/_finish-<slug>` whose `node_modules` is an NTFS junction to MAIN's
// real `node_modules` (plan 1509, so `pnpm exec prettier` resolves during close-out).
// git-for-windows treats a junction as a PLAIN DIRECTORY, so `git worktree remove --force`
// recurses THROUGH it and deletes MAIN's real files on the other side — the root cause of the
// recurring pnpm virtual-store tear (a stable 18-entry `pkg_json_missing` victim set + an emptied
// root `.bin`, healed 80+ times by install-main between 2026-07-21 and 2026-08-01). PowerShell's
// `Remove-Item -Recurse` has the same traversal behaviour on Windows PowerShell 5.1.
// Node's own `rmSync` does NOT traverse a junction (verified in the plan-2401 sandbox, and again
// in plan 2697's), so removing the LINK first makes the whole teardown safe.
//
// Re-verified by plan 2697 in an isolated sandbox (throwaway clone + real `pnpm install` +
// detached worktree + junction): `git worktree remove --force` with a live junction destroyed the
// parent's store every time (2 `.pnpm` entries deleted outright, 2 more stripped of their inner
// package.json, all 18 root `.bin` files gone), while `pnpm exec` / `pnpm ls` from inside the
// junction-armed worktree did NOTHING — so the deleters below are the whole hazard surface.

import { lstatSync, readdirSync, rmdirSync, unlinkSync } from 'node:fs';

const isAbsent = (e) => {
  const code = e && e.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
};

/**
 * Unlink every link (NTFS junction on Windows / directory symlink on POSIX) at the top two levels
 * of `dir`: the entries of `dir` itself and the entries of each REAL folder directly inside it
 * (`node_modules`, `frontend/node_modules`, `backend/node_modules`, `shared/node_modules`, ...).
 * Plan 6579 widened the guard from the root `node_modules` only (plan 2401) to this, because plan
 * 4190's incident went through package-level links.
 *
 * Safety shape: the only two delete calls this module can make remove ONE link (`rmdir` for a
 * junction, `unlink` for a POSIX dir-symlink) or one EMPTY folder. It never imports `rmSync` and
 * never passes `recursive`, so a wrong "is this a link" check cannot delete real files. It decides
 * "link" from the entry itself (lstat), never from stat, which follows the link. It never reads
 * inside a link and never reads inside a real folder named `node_modules` (pnpm keeps hundreds of
 * links there, all pointing inside the same checkout). A link is unlinked whatever it points at:
 * unlinking never harms the target and the folder is about to be deleted. A real file or folder is
 * never touched. A link deeper than two levels is still followed by a later recursive delete.
 * Source of the two-level bound: plan 6579 session decision 2, from the two recorded incidents —
 * plan 2401 (a link at the worktree root, `node_modules`) and plan 4190 (2026-09-25, links at the
 * package level, `<pkg>/node_modules`). A full walk would read through every package under
 * `node_modules` on each removal; the runbook rule (never link a disposable checkout into a live
 * one) covers deeper links (docs/runbooks/shared-git-safety.md § The install lock). dangling-ok: the source project's shared-git-safety runbook, not shipped in the kit
 *
 * @param {string} dir directory about to be recursively deleted
 * @param {{_lstat?: Function, _readdir?: Function, _rmdir?: Function, _unlink?: Function}} [deps]
 * @returns {'none'|'removed'|'failed'} `'none'`: no link found (safe to delete); `'removed'`: every
 *   link found is gone (safe to delete); `'failed'`: a link is present and could not be unlinked,
 *   or something could not be inspected, so the caller MUST keep every deleter away from `dir`.
 *   Never throws: any unexpected error reads as `'failed'`. A read error other than ENOENT/ENOTDIR
 *   is `'failed'`, never "all clear" (gpt-review 283eb7/fdaae3/f8c4a6/89350d, plan 2697).
 */
export function disarmWorktreeLinks(dir, deps = {}) {
  try {
    const {
      _lstat = lstatSync,
      _readdir = readdirSync,
      _rmdir = rmdirSync,
      _unlink = unlinkSync,
    } = deps || {};

    const unlinkOne = (path) => {
      try {
        _rmdir(path);
        return true;
      } catch {
        /* fall through to unlink (POSIX dir-symlink) */
      }
      try {
        _unlink(path);
        return true;
      } catch {
        return false;
      }
    };

    // Entry names, or ABSENT when the folder is absent, or ERROR on any other read error.
    const ABSENT = Symbol('absent');
    const ERROR = Symbol('error');
    const list = (path) => {
      try {
        return _readdir(path);
      } catch (e) {
        return isAbsent(e) ? ABSENT : ERROR;
      }
    };

    // 'link' | 'dir' | 'file' | 'gone' | 'unknown', from the entry itself.
    const kind = (path) => {
      try {
        const st = _lstat(path);
        if (st.isSymbolicLink()) return 'link';
        return st.isDirectory() ? 'dir' : 'file';
      } catch (e) {
        return isAbsent(e) ? 'gone' : 'unknown';
      }
    };

    let removed = false;
    let failed = false;

    const visit = (path) => {
      const k = kind(path);
      if (k === 'unknown') failed = true;
      else if (k === 'link') {
        if (unlinkOne(path)) removed = true;
        else failed = true;
      }
      return k;
    };

    const top = list(dir);
    if (top === ABSENT) return 'none';
    if (top === ERROR) return 'failed';
    for (const name of top) {
      const path = `${dir}/${name}`;
      const k = visit(path);
      if (k !== 'dir' || name === 'node_modules') continue; // never read a link or a real node_modules
      const inner = list(path);
      if (inner === ABSENT) continue;
      if (inner === ERROR) {
        failed = true;
        continue;
      }
      for (const child of inner) visit(`${path}/${child}`);
    }
    if (failed) return 'failed';
    return removed ? 'removed' : 'none';
  } catch {
    return 'failed';
  }
}
