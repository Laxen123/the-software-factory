#!/usr/bin/env node
// A new module, with its name-paired test (plan 5260).
import { fileURLToPath } from 'node:url';
import { denyEnvelope, runHookCli } from './lib/loader-common.mjs';
import { parseSegment, isPushSegment, firstPositionalIndex } from './lib/shell-segments.mjs';

const NODE_PRELOAD_FLAGS = new Set([
  '-r',
  '--require',
  '--import',
  '--loader',
  '--experimental-loader',
]);

function nodeEntryScript(args) {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') return args[i + 1];
    const flag = arg.split('=')[0];
    if (['-e', '--eval', '-p', '--print', '-pe'].includes(flag)) return null;
    if (NODE_PRELOAD_FLAGS.has(flag) && !arg.includes('=')) {
      i++;
      continue;
    }
    if (arg.startsWith('-')) continue;
    if (
      /(?:^|\/)scripts\/(?:[^/]+\/)*(?:done-worktree|run-land|cloud-land|push-preview|queued-run|run-land-tests)\.mjs$/.test(
        arg.replaceAll('\\', '/'),
      )
    ) {
      return arg;
    }
    // Unknown options may take a value; do not maintain a Node option-arity table.
    if (!args[i - 1]?.startsWith('-') || args[i - 1].includes('=')) return null;
  }
  return null;
}

// The land (done-worktree) may be piped into `tail`: it logs itself and prints its log path last
// (plan 6925). It stays refused into `head`, which closes the pipe while the land still writes.
// run-land (plan 8838) starts done-worktree and passes its output on, so the same holds for it.
export const TAIL_OK_GATES = new Set([
  'node scripts/done-worktree.mjs',
  'node scripts/project/run-land.mjs',
]);

// Match the executable stage, never prose or another command's arguments.
export const GATE_COMMANDS = [
  { name: 'git push', matches: isPushSegment },
  ...[
    'done-worktree',
    'project/run-land',
    'cloud-land',
    'push-preview',
    'queued-run',
    'run-land-tests',
  ].map((script) => ({
    name: `node scripts/${script}.mjs`,
    matches: (p) =>
      /^node(?:\.exe)?$/.test(p.argv0Base) &&
      nodeEntryScript(p.args)
        ?.replaceAll('\\', '/')
        .match(new RegExp(`(?:^|/)scripts/(?:[^/]+/)*${script}\\.mjs$`)) &&
      (script !== 'push-preview' || p.args.includes('--run')),
  })),
  {
    name: 'pnpm test:queued',
    matches: (p) => {
      if (!/^pnpm(?:\.cmd|\.exe)?$/.test(p.argv0Base)) return false;
      const i = firstPositionalIndex(
        p.args,
        new Set(['--filter', '-F', '--dir', '-C', '--filter-prod']),
      );
      return (
        p.args[i] === 'test:queued' || (p.args[i] === 'run' && p.args[i + 1] === 'test:queued')
      );
    },
  },
];

// Quote-aware pipeline scanner. Unsupported shell constructs throw: the caller fails open.
// Keep list boundaries distinct from pipes, and fd duplication distinct from list '&'.
function pipelines(command) {
  const lists = [];
  let stages = [];
  let stage = '';
  let quote = '';
  const endStage = () => {
    if (!stage.trim()) throw new Error('empty pipeline stage');
    stages.push({ text: stage, pipeBoth: false });
    stage = '';
  };
  const endList = () => {
    if (!stage.trim() && !stages.length) return;
    endStage();
    lists.push(stages);
    stages = [];
  };
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (c === '\\' && quote !== "'") {
      if (i + 1 === command.length) throw new Error('unfinished escape');
      stage += c + command[++i];
      continue;
    }
    if (quote) {
      stage += c;
      if (c === quote) quote = '';
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      stage += c;
      continue;
    }
    if (c === '`' || c === '(' || c === ')' || command.slice(i, i + 2) === '<<') {
      throw new Error('unsupported shell construct');
    }
    if (c === '#' && (!stage || /\s$/.test(stage))) {
      while (i < command.length && command[i] !== '\n') i++;
      endList();
      continue;
    }
    if (c === '\n' && !stage.trim() && stages.length) continue;
    if (c === '|' && command[i + 1] !== '|') {
      endStage();
      if (command[i + 1] === '&') {
        stages.at(-1).pipeBoth = true;
        i++;
      }
    } else if (
      c === ';' ||
      c === '\n' ||
      c === '|' ||
      (c === '&' && command[i - 1] !== '>' && command[i + 1] !== '>')
    ) {
      endList();
      if (command[i + 1] === c && (c === '|' || c === '&')) i++;
    } else stage += c;
  }
  if (quote) throw new Error('unfinished quote');
  endList();
  return lists;
}

// Track descriptor targets in shell redirect order; |& duplicates fd2 last.
function outputTargets(stage, piped, pipeBoth) {
  const visible = stage.replace(/'(?:[^']*)'|"(?:\\.|[^"\\])*"|\\./g, (s) => ' '.repeat(s.length));
  const redirects = /(&>>?|[0-9]*>&|[0-9]*>>?)(\s*)("(?:\\.|[^"\\])*"|'[^']*'|[^\s|;<>]+)/g;
  const streams = { 1: piped ? 'PIPE' : 'TERMINAL', 2: 'TERMINAL' };
  let m;
  while ((m = redirects.exec(stage))) {
    if (!visible.slice(m.index, m.index + m[1].length).trim()) continue;
    const op = m[1];
    const fd = Number(op.match(/^[0-9]+/)?.[0] || 1);
    if (fd > 9) continue;
    const target = m[3].replace(/^['"]|['"]$/g, '');
    if (/^\/dev\/fd\/\d+$/.test(target) && !/^\/dev\/fd\/[12]$/.test(target)) continue;
    if (op.endsWith('>&') && /^\d+$/.test(target)) {
      streams[fd] = streams[Number(target)] || 'TERMINAL';
    } else if (target.startsWith('&') && /^&\d+$/.test(target)) {
      streams[fd] = streams[Number(target.slice(1))] || 'TERMINAL';
    } else {
      streams[fd] =
        target === '/dev/stdout' || target === '/dev/fd/1'
          ? streams[1]
          : target === '/dev/stderr' || target === '/dev/fd/2'
            ? streams[2]
            : 'FILE';
      if (op.startsWith('&') || op === '>&') streams[2] = streams[1];
    }
  }
  if (pipeBoth) streams[2] = streams[1];
  return streams;
}

function shellCommand(p) {
  if (!/^(?:sh|bash|dash|zsh)(?:\.exe)?$/.test(p.argv0Base)) return null;
  const c = p.args.findIndex((arg) => /^-[^-]*c/.test(arg));
  return c >= 0 ? p.args[c + 1] : null;
}

// A gate at an inner pipeline's end can feed the wrapper's outer pipe.
function exposedGate(command, depth) {
  if (depth >= 3) return null;
  for (const stages of pipelines(command)) {
    let gate = null;
    for (const state of walkPipeline(stages, depth, true)) gate = state.exposed;
    if (gate) return gate;
  }
  return null;
}

function teeCaptures(p) {
  if (p.argv0Base !== 'tee') return false;
  // Redirect operands are not tee output-file operands.
  const args = p.args;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (/^(?:[0-9]*[<>])/.test(arg)) {
      if (/^[0-9]*(?:>>?|<)$/.test(arg)) i++;
      continue;
    }
    if (!arg.startsWith('-') && !/^\/dev\/(?:null|stdout|stderr|fd\/)/.test(arg)) return true;
  }
  return false;
}

// Both wrapper exposure and truncation checks follow the same capture/pass-through rules.
function* walkPipeline(stages, depth, outerPiped = false) {
  let gate = null;
  for (const [index, { text: stage, pipeBoth }] of stages.entries()) {
    const p = parseSegment(stage);
    const inner = shellCommand(p);
    const incoming = gate;
    const piped = index < stages.length - 1 || outerPiped;
    const targets = outputTargets(stage, piped, pipeBoth);
    if (teeCaptures(p) || (p.argv0Base !== 'tee' && ![targets[1], targets[2]].includes('PIPE')))
      gate = null;
    const matched =
      GATE_COMMANDS.find((candidate) => candidate.matches(p))?.name ||
      (inner && exposedGate(inner, depth + 1));
    if (matched && [targets[1], targets[2]].includes('PIPE')) gate = matched;
    yield { p, inner, gate: incoming, exposed: gate };
  }
}

export function evaluateHook(payload, { env = process.env, depth = 0 } = {}) {
  try {
    if (env?.GATE_OUTPUT_TRUNCATION_GUARD_FORCE_ERROR === '1') throw new Error('forced');
    if (payload?.tool_name !== 'Bash' || typeof payload?.tool_input?.command !== 'string')
      return null;
    for (const stages of pipelines(payload.tool_input.command)) {
      for (const { p, inner, gate } of walkPipeline(stages, depth)) {
        if (depth < 3 && inner) {
          const nested = evaluateHook(
            { tool_name: 'Bash', tool_input: { command: inner } },
            { env, depth: depth + 1 },
          );
          if (nested) return nested;
        }
        if (
          gate &&
          (p.argv0Base === 'head' || (p.argv0Base === 'tail' && !TAIL_OK_GATES.has(gate)))
        ) {
          return denyEnvelope(
            `gate-output-truncation-guard: ${gate} is piped into ${p.argv0Base} without saving the full output. ` +
              'Write the full output to a file, then search that file: <gate> > .scratch/gate-output.log 2>&1; ' +
              'rg "FAILED|not ok" .scratch/gate-output.log. Or capture the pipeline with | tee .scratch/gate-output.log before tail/head.',
          );
        }
      }
    }
    return null;
  } catch {
    return null;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    await runHookCli(evaluateHook);
  } catch {
    /* fail open */
  }
}
