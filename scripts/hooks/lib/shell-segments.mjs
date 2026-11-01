// Shared shell-text kernel. Leaf module: no configuration, filesystem or guard policy.
// Spans address the original command; scan blanks prose without changing offsets.
const HEREDOC_OPENER_AT_RX =
  /^<<(-?)\s*(?:'([^']*)'|"([^"]*)"|\\([^\s;|&<>()]+)|([^\s;|&<>()'"\\]+))/;

const startsComment = (c, wordStarted) => c === '#' && !wordStarted;

function scanShell(command) {
  const raw = String(command ?? '');
  const scan = raw.split('');
  const heredocView = raw.split('');
  const spans = [];
  const pending = [];
  const expandingHeredocs = [];
  const contexts = [];
  let quote = null;
  let start = 0;
  let i = 0;
  const blank = (from, to, body = false) => {
    for (let j = from; j < to; j += 1) {
      scan[j] = /[\r\n]/.test(raw[j]) && body ? raw[j] : ' ';
      if (body) heredocView[j] = /[\r\n]/.test(raw[j]) ? raw[j] : ' ';
    }
  };
  const flush = (end) => {
    if (scan.slice(start, end).join('').trim()) spans.push({ start, end });
  };
  const separate = (width) => {
    flush(i);
    i += width;
    start = i;
  };
  while (i < raw.length) {
    const c = raw[i];
    // Only unquoted substitutions split here; quoted text stays opaque.
    if (!quote && c === '$' && raw[i + 1] === '(') {
      contexts.push(quote);
      quote = null;
      separate(2);
      continue;
    }
    if (c === '\\' && quote !== "'" && i + 1 < raw.length) {
      const next = raw[i + 1];
      const width = next === '\r' && raw[i + 2] === '\n' ? 3 : 2;
      if (quote || '&|;()\n\r'.includes(next)) blank(i, i + width);
      i += width;
      continue;
    }
    if (quote) {
      if (c === quote) quote = null;
      else blank(i, i + 1);
      i += 1;
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      i += 1;
      continue;
    }
    // Shell comments cannot introduce commands or heredoc openers.
    if (startsComment(c, i !== 0 && !/[\s;|&()]/.test(raw[i - 1]))) {
      const end = raw.indexOf('\n', i);
      blank(i, end === -1 ? raw.length : end);
      i = end === -1 ? raw.length : end;
      continue;
    }
    if (c === '<' && raw[i + 1] === '<' && raw[i + 2] !== '<' && raw[i - 1] !== '<') {
      const m = HEREDOC_OPENER_AT_RX.exec(raw.slice(i));
      if (m) {
        pending.push({
          tag: m[2] ?? m[3] ?? m[4] ?? m[5],
          strip: m[1] === '-',
          expands: m[5] !== undefined,
        });
        blank(i, i + m[0].length);
        i += m[0].length;
        continue;
      }
    }
    if (c === '\n' || c === '\r') {
      separate(c === '\r' && raw[i + 1] === '\n' ? 2 : 1);
      while (pending.length) {
        const { tag, strip, expands } = pending.shift();
        const bodyStart = i;
        let bodyEnd = i;
        while (i < raw.length) {
          let end = raw.indexOf('\n', i);
          if (end === -1) end = raw.length;
          const line = raw.slice(i, end).replace(/\r$/, '');
          i = Math.min(end + 1, raw.length);
          if ((strip ? line.replace(/^\t+/, '') : line) === tag) break;
          bodyEnd = i;
        }
        if (expands) expandingHeredocs.push(raw.slice(bodyStart, bodyEnd));
        blank(bodyStart, i, true);
        start = i;
      }
      continue;
    }
    if (c === '(') {
      contexts.push(null);
      separate(1);
      continue;
    }
    if (c === ')') {
      separate(1);
      quote = contexts.pop() ?? null;
      continue;
    }
    if (c === '&') {
      if (raw[i + 1] === '>') {
        i += raw[i + 2] === '>' ? 3 : 2;
        continue;
      }
      if (raw[i - 1] === '>' || raw[i - 1] === '<') {
        i += 1;
        continue;
      }
      separate(raw[i + 1] === '&' ? 2 : 1);
      continue;
    }
    if (c === '|' || c === ';') {
      separate(c === '|' && (raw[i + 1] === '|' || raw[i + 1] === '&') ? 2 : 1);
      continue;
    }
    i += 1;
  }
  flush(raw.length);
  const view = scan.join('');
  return {
    spans: spans.map(({ start, end }) => ({
      start,
      end,
      raw: raw.slice(start, end),
      scan: view.slice(start, end),
    })),
    scan: view,
    heredocView: heredocView.join(''),
    expandingHeredocs,
  };
}

export function segmentSpans(command) {
  return scanShell(command).spans;
}

export function splitSegments(command) {
  return segmentSpans(command)
    .map(({ raw }) => raw.replace(/\\\r?\n/g, ' ').trim())
    .filter(Boolean);
}

export function blankHeredocBodies(command) {
  return scanShell(command).heredocView;
}

export function blankQuotedSpans(command) {
  return scanShell(command).scan;
}

export function stripQuotes(token) {
  const t = String(token).trim();
  return t.length >= 2 && ((t[0] === '"' && t.at(-1) === '"') || (t[0] === "'" && t.at(-1) === "'"))
    ? t.slice(1, -1)
    : t;
}

// Quote-aware whitespace tokens; executable and option recognition use unquoted values.
export function tokenize(segment) {
  const s = String(segment ?? '');
  const out = [];
  let cur = '';
  let started = false;
  let quote = null;
  for (let i = 0; i < s.length; i += 1) {
    const c = s[i];
    if (c === '\\' && quote !== "'" && i + 1 < s.length) {
      const next = s[i + 1];
      if (next === '\n' || (next === '\r' && s[i + 2] === '\n')) {
        i += next === '\r' ? 2 : 1;
        continue;
      }
    }
    if (quote) {
      if (c === quote && s[i - 1] !== '\\') quote = null;
      else cur += c;
      continue;
    }
    if (startsComment(c, started)) {
      const end = s.indexOf('\n', i);
      if (end === -1) break;
      i = end;
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      started = true;
      continue;
    }
    if (/\s/.test(c)) {
      if (started) {
        out.push(cur);
        cur = '';
        started = false;
      }
      continue;
    }
    cur += c;
    started = true;
  }
  if (started) out.push(cur);
  return out;
}

const ENV_ASSIGN_RX = /^[A-Za-z_][A-Za-z0-9_]*=/;
const ENV_WRAPPER_BASENAMES = new Set(['env', 'env.exe']);

const LEADING_WRAPPERS = new Set([
  'nohup',
  'command',
  'exec',
  'time',
  ...ENV_WRAPPER_BASENAMES,
  'if',
  'while',
  'until',
  'then',
  'else',
  'elif',
  'do',
  '{',
  '(',
  '!',
]);

const WRAPPERS_WITH_FLAGS = new Set(['time', 'command', 'exec', 'nohup', ...ENV_WRAPPER_BASENAMES]);

const WRAPPER_VALUE_FLAGS = new Set([
  '-a',
  '-u',
  '--unset',
  '-C',
  '--chdir',
  '-S',
  '--split-string',
  '--argv0',
]);
// GNU decimal C-floats (including inf/infinity); suffixes are lowercase-only.
const TIMEOUT_DURATION_RE =
  /^\+?(?:(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?|[iI][nN][fF](?:[iI][nN][iI][tT][yY])?)([smhd]?)$/;
const DURATION_MULTIPLIER = { '': 1, s: 1, m: 60, h: 3600, d: 86400 };

const TIMEOUT_VALUE_FLAGS = new Set(['-k', '--kill-after', '-s', '--signal']);

const NODE_BASENAMES = new Set(['node', 'node.exe']);
export const GIT_BASENAMES = new Set(['git', 'git.exe']);

const LAND_SCRIPT_RX = /(^|\/)done-worktree\.mjs$/;

function basenameOf(token) {
  const t = String(token ?? '').replace(/\\/g, '/');
  const i = t.lastIndexOf('/');
  return (i === -1 ? t : t.slice(i + 1)).toLowerCase();
}

export function durationToSeconds(token) {
  const m = TIMEOUT_DURATION_RE.exec(String(token ?? ''));
  if (!m) return null;
  const suffix = m[1];
  const number = String(token).slice(0, suffix ? -1 : undefined);
  const n = /^\+?inf(?:inity)?$/i.test(number) ? Infinity : Number(number);
  return n * DURATION_MULTIPLIER[suffix];
}

export function parseSegment(segment) {
  const tokens = tokenize(segment);
  let i = 0;
  while (i < tokens.length && ENV_ASSIGN_RX.test(tokens[i])) i += 1;
  while (i < tokens.length && LEADING_WRAPPERS.has(basenameOf(tokens[i]))) {
    const wrapperBase = basenameOf(tokens[i]);
    const takesFlags = WRAPPERS_WITH_FLAGS.has(wrapperBase);
    i += 1;
    if (takesFlags) {
      while (i < tokens.length && tokens[i].startsWith('-')) {
        const flag = tokens[i];
        i += 1;
        const bare = flag.split('=')[0];
        if (WRAPPER_VALUE_FLAGS.has(bare) && !flag.includes('=') && i < tokens.length) i += 1;
      }
    }
    if (ENV_WRAPPER_BASENAMES.has(wrapperBase)) {
      while (i < tokens.length && ENV_ASSIGN_RX.test(tokens[i])) i += 1;
    }
  }

  let timeoutRaw = null;
  let timeoutSeconds = null;
  const head = i < tokens.length ? basenameOf(tokens[i]) : '';
  if (head === 'timeout' || head === 'timeout.exe') {
    i += 1;
    while (i < tokens.length && tokens[i].startsWith('-')) {
      const flag = tokens[i];
      i += 1;
      const bare = flag.split('=')[0];
      if (TIMEOUT_VALUE_FLAGS.has(bare) && !flag.includes('=') && i < tokens.length) i += 1;
    }
    if (i < tokens.length) {
      timeoutRaw = tokens[i];
      timeoutSeconds = durationToSeconds(tokens[i]);
      i += 1;
    }
  }

  const argv0 = i < tokens.length ? tokens[i] : '';
  return {
    timeoutRaw,
    timeoutSeconds,
    argv0,
    argv0Base: basenameOf(argv0),
    args: tokens.slice(i + 1),
  };
}

const NODE_VALUE_FLAGS = new Set([
  '-e',
  '--eval',
  '-p',
  '--print',
  '-r',
  '--require',
  '--import',
  '--loader',
  '--conditions',
  '--experimental-loader',
]);
export const GIT_VALUE_FLAGS = new Set([
  '-C',
  '-c',
  '--config-env',
  '--git-dir',
  '--work-tree',
  '--namespace',
  '--exec-path',
]);

const NON_LAND_MODE_FLAGS = new Set(['--dry-run', '--prep', '--finish-close-out']);

export function firstPositionalIndex(args, valueFlags) {
  for (let i = 0; i < args.length; i += 1) {
    const t = String(args[i] ?? '');
    if (!t.startsWith('-')) return i;
    const bare = t.split('=')[0];
    if (valueFlags.has(bare) && !t.includes('=')) i += 1;
  }
  return -1;
}

export function firstPositional(args, valueFlags) {
  const i = firstPositionalIndex(args, valueFlags);
  return i === -1 ? '' : String(args[i] ?? '');
}

const NODE_INLINE_CODE_FLAGS = new Set(['-e', '--eval', '-p', '--print']);

export function isLandInvocation(parsed) {
  if (!NODE_BASENAMES.has(parsed.argv0Base)) return false;

  const scriptIdx = firstPositionalIndex(parsed.args, NODE_VALUE_FLAGS);
  const nodeOpts = scriptIdx === -1 ? parsed.args : parsed.args.slice(0, scriptIdx);
  if (nodeOpts.some((a) => NODE_INLINE_CODE_FLAGS.has(String(a).split('=')[0]))) return false;
  if (scriptIdx === -1) return false;

  const script = String(parsed.args[scriptIdx] ?? '').replace(/\\/g, '/');
  if (!LAND_SCRIPT_RX.test(script)) return false;

  return true;
}

export function isLandSegment(parsed) {
  if (!isLandInvocation(parsed)) return false;
  const scriptIdx = firstPositionalIndex(parsed.args, NODE_VALUE_FLAGS);
  return !parsed.args.slice(scriptIdx + 1).some((a) => NON_LAND_MODE_FLAGS.has(String(a)));
}

export function isPushSegment(parsed) {
  if (!GIT_BASENAMES.has(parsed.argv0Base)) return false;
  return firstPositional(parsed.args, GIT_VALUE_FLAGS) === 'push';
}

// Only the warn-only cloud-land predicates inspect executable nested text.
// Shared spans deliberately keep quoted substitutions and shell arguments opaque.
function nestedCommands(text, heredoc = false) {
  const bodies = [];
  let quote = null;
  let wordStarted = false;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (c === '\\' && quote !== "'") {
      wordStarted = true;
      i += 1;
      continue;
    }
    if (!heredoc && !quote && startsComment(c, wordStarted)) {
      const end = text.indexOf('\n', i);
      if (end === -1) break;
      i = end;
      wordStarted = false;
      continue;
    }
    if (quote === "'") {
      if (c === "'") quote = null;
      continue;
    }
    if (c === '`' || ((heredoc || quote === '"') && c === '$' && text[i + 1] === '(')) {
      const backtick = c === '`';
      const start = i + (backtick ? 1 : 2);
      let depth = 1;
      let innerQuote = null;
      let end = start;
      for (; end < text.length; end += 1) {
        const ch = text[end];
        if (ch === '\\' && innerQuote !== "'") {
          end += 1;
          continue;
        }
        if (backtick) {
          if (ch === '`') break;
          continue;
        }
        if (innerQuote) {
          if (ch === innerQuote) innerQuote = null;
          continue;
        }
        if (ch === "'" || ch === '"' || ch === '`') {
          innerQuote = ch;
          continue;
        }
        if (ch === '(') depth += 1;
        if (ch === ')' && --depth === 0) break;
      }
      if (end < text.length) {
        bodies.push(text.slice(start, end));
        i = end;
        wordStarted = true;
      }
      continue;
    }
    if (heredoc) continue;
    if (quote) {
      if (c === quote) quote = null;
    } else if (c === "'" || c === '"') quote = c;
    wordStarted = quote !== null || !/[\s;|&()]/.test(c);
  }
  return bodies;
}

function commandMatches(command, predicate, depth = 0) {
  if (depth < 16) {
    const { expandingHeredocs } = scanShell(command);
    for (const body of expandingHeredocs) {
      if (nestedCommands(body, true).some((nested) => commandMatches(nested, predicate, depth + 1)))
        return true;
    }
  }
  for (const segment of splitSegments(command)) {
    const parsed = parseSegment(segment);
    if (predicate(parsed)) return true;
    if (depth >= 16) continue;
    const nested = nestedCommands(blankHeredocBodies(segment));
    if (/^(?:bash|sh|zsh|dash)(?:\.exe)?$/.test(parsed.argv0Base)) {
      for (let i = 0; i + 1 < parsed.args.length; i += 1) {
        if (/^-[A-Za-z]*c[A-Za-z]*$/.test(parsed.args[i])) {
          nested.push(parsed.args[i + 1]);
          break;
        }
      }
    }
    if (nested.some((body) => commandMatches(body, predicate, depth + 1))) return true;
  }
  return false;
}

export function isGitPush(command) {
  return commandMatches(command, isPushSegment);
}

export function isLandCommand(command) {
  return commandMatches(command, (parsed) => {
    if (isLandInvocation(parsed)) return true;
    if (!NODE_BASENAMES.has(parsed.argv0Base)) return false;
    const idx = firstPositionalIndex(parsed.args, NODE_VALUE_FLAGS);
    const opts = idx === -1 ? parsed.args : parsed.args.slice(0, idx);
    if (opts.some((a) => NODE_INLINE_CODE_FLAGS.has(String(a).split('=')[0]))) return false;
    return (
      idx !== -1 &&
      /(^|\/)landing-queue\.mjs$/.test(String(parsed.args[idx]).replace(/\\/g, '/')) &&
      ['enqueue', 'mark-in-land'].includes(parsed.args[idx + 1])
    );
  });
}
