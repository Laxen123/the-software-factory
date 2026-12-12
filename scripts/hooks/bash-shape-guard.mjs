#!/usr/bin/env node
// scripts/hooks/bash-shape-guard.mjs — PreToolUse hook (plan 3099 sitting,
// operator-directed 2026-08-14: "How do we fix that in the future? Like, not
// just for this sub-edit").
//
// Claude Code 2.1.232's static analyzer makes two Bash command shapes stop for
// MANUAL operator approval every single time, regardless of permissions.allow
// (details: the operator's personal, machine-global CLAUDE.md § "Bash on
// Windows — never open a command with `cd`" and § "Bash commands over
// 10,000 characters"):
//   1. a command whose effective first token is `cd` (the final working
//      directory of a cd-compound cannot be statically resolved, so the call
//      is never handed to the auto-approval classifier), and
//   2. a command over 10,000 characters (hard cap, classifierApprovable:false;
//      inline heredocs carrying file content are how commands get there).
//
// Forensics (moved here from the global CLAUDE.md by plan 5025, 2026-10-19, so
// they survive that file's slim): 2.1.232 was installed 2026-08-14 09:16; the
// string `Cygwin-emulated symlinks` is present in that binary and absent from
// 2.1.231. In a `cd <path> && …` compound the analyzer cannot check relative
// write targets for Cygwin-emulated symlinks, so it bails before any
// permissions.allow prefix (a `Bash(cd *)` entry does NOT help) and the refusal
// rides as a suffix on an ordinary flag (`brace with quote character
// (expansion obfuscation)`, `redirect target … path is runtime-determined`).
// The length cap is `command.length > 1e4` (constant `dge` in the 2.1.232
// binary), returning behavior:"ask" with classifierApprovable:!1 and the
// message `Command exceeds the maximum analyzable length; its full text cannot
// be security-scanned and requires human review.` It downgrades an explicit
// allow, and auto/bypass modes still stall on it.
//
// Instruction files ask every session and subagent to avoid these shapes, but
// prompts still leaked through whenever an agent forgot — each one parking the
// whole session on a Yes/No dialog the operator has to click. This hook makes
// the rule DETERMINISTIC: the doomed call is denied before the permission
// system sees it, with a rewrite recipe the model applies on its next attempt.
// Same fail-open contract as the sibling hooks: malformed input or an internal
// error must never break the turn.

import { denyEnvelope, runIfMain } from './lib/loader-common.mjs';

// Effective-first-token `cd`: start of command or right after a separator
// (; & | && || newline, or an opening subshell paren), with optional
// env-assignment prefixes — mirrors worktree-guard.sh's boundary anchoring so
// prose mentioning "cd" inside a quoted string does not arm the guard for the
// COMMAND-INITIAL case we care about. Only the command-opening `cd` is fatal
// to the classifier, so only that is blocked; a mid-pipeline `cd` inside a
// subshell suffix rides the same refusal in practice, so separators arm it too.
const CD_RX = /(?:^|[;&|(]|\n)\s*(?:[A-Za-z_][A-Za-z0-9_]*=(?:'[^']*'|"[^"]*"|\S+)\s+)*cd\s/;

const LENGTH_CAP = 9500; // margin under the classifier's hard 10,000

function evaluate(cmd) {
  if (cmd.length > LENGTH_CAP) {
    return (
      `bash-shape-guard: this command is ${cmd.length} characters — anything over ` +
      `10,000 stops for MANUAL operator approval (the 2.1.232 length cap downgrades ` +
      `even an explicit allow), and ${LENGTH_CAP}+ is too close to the cap. Never ` +
      `inline documents or file content in a heredoc: write the content with the ` +
      `Write tool, then run a SHORT command pointing at the absolute path ` +
      `(e.g. python -X utf8 "C:/abs/path/script.py", or pass --body "C:/abs/path/file.md").`
    );
  }
  if (CD_RX.test(cmd)) {
    return (
      `bash-shape-guard: this command opens with \`cd\` (or chains one after a ` +
      `separator). This repository refuses such a command on every machine: on the ` +
      `operator's Windows machine Claude Code stops it for a manual click, and one ` +
      `habit on every box keeps written instructions free of it. ` +
      `Rewrite without cd: the Bash tool's working directory already persists, and ` +
      `every tool takes an absolute path — use git -C "/abs/repo" …, ` +
      `python -X utf8 "/abs/script.py", node "/abs/script.mjs", ` +
      `pnpm --dir "/abs/pkg" …, and literal absolute paths in redirects.`
    );
  }
  return null;
}

// The hook's whole outcome as DATA (plan 4238): the deny envelope it would print, or
// null for silence. The in-process PreToolUse dispatcher (pretool-dispatch.mjs) calls
// this; the CLI below is a thin wrapper that prints it.
function evaluateHook(payload) {
  const cmd = String(payload?.tool_input?.command ?? '');
  if (!cmd) return null;

  const reason = evaluate(cmd);
  if (!reason) return null;

  return denyEnvelope(reason);
}

await runIfMain(import.meta.url, evaluateHook);

export { evaluate, evaluateHook, CD_RX, LENGTH_CAP };
