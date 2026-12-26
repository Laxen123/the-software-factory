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
  const heredocs = [];
  const commentRanges = [];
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
      commentRanges.push({ from: i, to: end === -1 ? raw.length : end });
      blank(i, end === -1 ? raw.length : end);
      i = end === -1 ? raw.length : end;
      continue;
    }
    if (c === '<' && raw[i + 1] === '<' && raw[i + 2] !== '<' && raw[i - 1] !== '<') {
      const m = HEREDOC_OPENER_AT_RX.exec(raw.slice(i));
      if (m) {
        pending.push({
          openerAt: i,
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
        const { openerAt, tag, strip, expands } = pending.shift();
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
        heredocs.push({ openerAt, quotedTag: !expands, bodyStart, bodyEnd });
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
    heredocs,
    commentRanges,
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

// Quote-aware whitespace tokens with their offsets in the segment text (plan 6922): `start` is
// the first character of the word, `end` the position after its last (a closing quote counts).
// `tokenize` below is the same walk reduced to the values.
function tokenizeSpans(segment) {
  const s = String(segment ?? '');
  const out = [];
  let cur = '';
  let started = false;
  let from = 0;
  let to = 0;
  let quote = null;
  const begin = (i) => {
    if (!started) from = i;
    started = true;
    to = i + 1;
  };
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
      if (c === quote && s[i - 1] !== '\\') {
        quote = null;
        to = i + 1;
      } else {
        cur += c;
        to = i + 1;
      }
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
      begin(i);
      continue;
    }
    if (/\s/.test(c)) {
      if (started) {
        out.push({ value: cur, start: from, end: to });
        cur = '';
        started = false;
      }
      continue;
    }
    cur += c;
    begin(i);
  }
  if (started) out.push({ value: cur, start: from, end: to });
  return out;
}

// Quote-aware whitespace tokens; executable and option recognition use unquoted values.
export function tokenize(segment) {
  return tokenizeSpans(segment).map((t) => t.value);
}

const ENV_ASSIGN_RX = /^[A-Za-z_][A-Za-z0-9_]*=/;
const ENV_WRAPPER_BASENAMES = new Set(['env', 'env.exe']);

const LEADING_WRAPPERS = new Set([
  'nohup',
  'command',
  'exec',
  'time',
  'nice',
  'ionice',
  'setsid',
  'stdbuf',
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

const WRAPPERS_WITH_FLAGS = new Set([
  'time',
  'command',
  'exec',
  'nohup',
  'nice',
  'ionice',
  'setsid',
  'stdbuf',
  ...ENV_WRAPPER_BASENAMES,
]);

// Options that take the NEXT word as their value, per wrapper. `nice -5`, `ionice -c2` and
// `stdbuf -oL` carry their value in the same word and need no entry.
const WRAPPER_OWN_VALUE_FLAGS = {
  nice: new Set(['-n', '--adjustment']),
  ionice: new Set(['-c', '-n', '--class', '--classdata']),
  stdbuf: new Set(['-i', '-o', '-e', '--input', '--output', '--error']),
};
const takesWrapperValue = (base, bare) =>
  WRAPPER_VALUE_FLAGS.has(bare) || (WRAPPER_OWN_VALUE_FLAGS[base]?.has(bare) ?? false);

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

export const NODE_BASENAMES = new Set(['node', 'node.exe']);
export const GIT_BASENAMES = new Set(['git', 'git.exe']);

// run-land.mjs (plan 8838) starts done-worktree.mjs with the same words, so it is a landing too.
const LAND_SCRIPT_RX = /(^|\/)(?:done-worktree|run-land)\.mjs$/;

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

// Skip `timeout [flags] <duration>` at `i`; returns the index after it and the duration token.
function skipTimeout(tokens, from) {
  let i = from + 1;
  while (i < tokens.length && tokens[i].startsWith('-')) {
    const flag = tokens[i];
    i += 1;
    const bare = flag.split('=')[0];
    if (TIMEOUT_VALUE_FLAGS.has(bare) && !flag.includes('=') && i < tokens.length) i += 1;
  }
  if (i < tokens.length) return { next: i + 1, duration: tokens[i] };
  return { next: i, duration: null };
}

const isTimeoutBase = (base) => base === 'timeout' || base === 'timeout.exe';

// Leading assignments, then wrappers and `timeout` in ANY order (plan 6922: `timeout 600 env X=1
// git push` and `env X=1 timeout 5 git push` both reach git). `timeoutRaw`/`timeoutSeconds` come
// from the first `timeout`. `envChdir` is true when an `env` wrapper carries `-C` / `--chdir`.
function parseTokens(tokens) {
  let i = 0;
  let timeoutRaw = null;
  let timeoutSeconds = null;
  let envChdir = false;
  let envSplit = null;
  while (i < tokens.length && ENV_ASSIGN_RX.test(tokens[i])) i += 1;
  while (i < tokens.length) {
    const base = basenameOf(tokens[i]);
    if (isTimeoutBase(base)) {
      const { next, duration } = skipTimeout(tokens, i);
      if (duration !== null && timeoutRaw === null) {
        timeoutRaw = duration;
        timeoutSeconds = durationToSeconds(duration);
      }
      i = next;
      continue;
    }
    if (!LEADING_WRAPPERS.has(base)) break;
    const isEnv = ENV_WRAPPER_BASENAMES.has(base);
    i += 1;
    if (WRAPPERS_WITH_FLAGS.has(base)) {
      while (i < tokens.length && tokens[i].startsWith('-')) {
        const flag = tokens[i];
        i += 1;
        const bare = flag.split('=')[0];
        if (isEnv && (bare === '-C' || bare === '--chdir' || /^-C./.test(flag))) envChdir = true;
        if (takesWrapperValue(base, bare) && !flag.includes('=') && i < tokens.length) i += 1;
        if (isEnv) envSplit = envSplitText(flag, tokens, i);
        if (envSplit !== null) break;
      }
    }
    if (envSplit !== null) break;
    if (isEnv) {
      while (i < tokens.length && ENV_ASSIGN_RX.test(tokens[i])) i += 1;
    }
  }

  const argv0 = i < tokens.length ? tokens[i] : '';
  return {
    timeoutRaw,
    timeoutSeconds,
    argv0,
    argv0Base: basenameOf(argv0),
    args: tokens.slice(i + 1),
    envChdir,
    envSplit,
  };
}

// The text of an `env -S` / `--split-string` option and the words after it, or null (plan 8482).
// `next` is the index after the flag and after the value parseTokens consumed with it. Forms:
// `-S text`, `-Stext`, a cluster (`-iS text`), `--split-string=text` or any prefix of that name.
function envSplitText(flag, tokens, next) {
  const long = /^(--s[a-z-]*)(?:=([\s\S]*))?$/.exec(flag);
  const short = /^-[i0v]*S([\s\S]*)$/.exec(flag);
  if (long && !'--split-string'.startsWith(long[1])) return null;
  if (!long && !short) return null;
  const attached = long ? long[2] : short[1] || undefined;
  if (attached !== undefined) return { text: attached, rest: tokens.slice(next) };
  // `-S` and `--split-string` had their value consumed already; the other spellings did not.
  const at = flag === '-S' || flag === '--split-string' ? next - 1 : next;
  return at < tokens.length ? { text: tokens[at], rest: tokens.slice(at + 1) } : null;
}

// The parsed command of a segment's words, with `env -S` text split and read as the command. For
// the questions about git only: parseSegment answers as before.
function parseGitTokens(tokens, depth = 0) {
  const parsed = parseTokens(tokens);
  if (!parsed.envSplit || depth >= 8) return parsed;
  const { text, rest } = parsed.envSplit;
  const words = tokenize(text.replace(/\\_/g, ' '));
  const inner = parseGitTokens(['env', ...words, ...rest], depth + 1);
  return { ...inner, envChdir: parsed.envChdir || inner.envChdir };
}
const parseGitSegment = (segment) => parseGitTokens(tokenize(segment));

export function parseSegment(segment) {
  const { envChdir: _envChdir, envSplit: _envSplit, ...parsed } = parseTokens(tokenize(segment));
  return parsed;
}

export const NODE_VALUE_FLAGS = new Set([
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

export const NODE_INLINE_CODE_FLAGS = new Set(['-e', '--eval', '-p', '--print']);

const PYTHON = /^(?:python(?:3(?:\.\d+)?)?|py)(?:\.exe)?$/;
const PYTHON_VALUE_FLAGS = new Set(['-X', '-W', '--check-hash-based-pycs', '-c', '-m']);
const PYTHON_INLINE_FLAGS = new Set(['-c', '-m']);
const SHELL_VALUE_FLAGS = new Set(['-o', '+o', '-O', '+O', '--rcfile', '--init-file']);

function interpreterScript(args, valueFlags, isInline) {
  const index = firstPositionalIndex(args, valueFlags);
  if (index === -1) return null;
  for (let i = 0; i < index && args[i] !== '--'; i += 1) {
    const flag = args[i].split('=')[0];
    if (isInline(flag)) return null;
    if (valueFlags.has(flag) && !args[i].includes('=')) i += 1;
  }
  return args[index];
}

export function invokedScript({ argv0, argv0Base, args }) {
  if (/\.(?:py|sh|mjs)$/.test(argv0)) return argv0;
  if (NODE_BASENAMES.has(argv0Base)) {
    return interpreterScript(args, NODE_VALUE_FLAGS, (flag) => NODE_INLINE_CODE_FLAGS.has(flag));
  }
  if (PYTHON.test(argv0Base)) {
    return interpreterScript(args, PYTHON_VALUE_FLAGS, (flag) => PYTHON_INLINE_FLAGS.has(flag));
  }
  if (isShellName(argv0Base)) {
    return interpreterScript(args, SHELL_VALUE_FLAGS, (flag) => /^-[a-z]*c[a-z]*$/i.test(flag));
  }
  return null;
}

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

// Executable nested text inside a segment: the `$( )` and backtick bodies the shell runs even
// from inside double quotes, with their offsets (`open` is the `$` or the backtick, `start` to
// `end` the body, `close` the position after the closing character), and the quoted ranges seen
// on the way (`from` to `to` is the inside of the quotes; `open: true` when never closed).
// `balanced` is false when a quote or a substitution never closes. Shared spans deliberately keep
// quoted substitutions and shell arguments opaque; the warn-only cloud-land predicates and the
// judged text (plan 6922) read through here.
function scanNested(text, heredoc = false) {
  const bodies = [];
  const quotes = [];
  let balanced = true;
  let quote = null;
  let quoteFrom = 0;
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
      if (c === "'") {
        quotes.push({ from: quoteFrom, to: i, q: quote });
        quote = null;
      }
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
        bodies.push({ open: i, start, end, close: end + 1 });
        i = end;
        wordStarted = true;
      } else {
        balanced = false;
      }
      continue;
    }
    if (heredoc) continue;
    if (quote) {
      if (c === quote) {
        quotes.push({ from: quoteFrom, to: i, q: quote });
        quote = null;
      }
    } else if (c === "'" || c === '"') {
      quote = c;
      quoteFrom = i + 1;
    }
    wordStarted = quote !== null || !/[\s;|&()]/.test(c);
  }
  if (quote) {
    quotes.push({ from: quoteFrom, to: text.length, q: quote, open: true });
    balanced = false;
  }
  return { bodies, quotes, balanced };
}

function nestedCommands(text, heredoc = false) {
  return scanNested(text, heredoc).bodies.map((b) => text.slice(b.start, b.end));
}

const POWERSHELL_BASENAME_RX = /^(?:powershell|pwsh)(?:\.exe)?$/;
// `-Command` and every short form from `-c` up, with `-` or `/`, any letter case (plan 8482).
const POWERSHELL_COMMAND_RX = /^[-/]c(?:o(?:m(?:m(?:a(?:n(?:d)?)?)?)?)?)?$/i;

function commandMatches(command, predicate, depth = 0, parse = parseSegment) {
  if (depth < 16) {
    const { expandingHeredocs } = scanShell(command);
    for (const body of expandingHeredocs) {
      if (
        nestedCommands(body, true).some((nested) =>
          commandMatches(nested, predicate, depth + 1, parse),
        )
      )
        return true;
    }
  }
  for (const segment of splitSegments(command)) {
    const parsed = parse(segment);
    if (predicate(parsed)) return true;
    if (depth >= 16) continue;
    const nested = nestedCommands(blankHeredocBodies(segment));
    if (POWERSHELL_BASENAME_RX.test(parsed.argv0Base)) {
      // PowerShell takes every word after -Command as the command.
      const at = parsed.args.findIndex((a) => POWERSHELL_COMMAND_RX.test(a));
      if (at !== -1) nested.push(parsed.args.slice(at + 1).join(' '));
    } else if (isShellName(parsed.argv0Base)) {
      for (let i = 0; i + 1 < parsed.args.length; i += 1) {
        if (/^-[A-Za-z]*c[A-Za-z]*$/.test(parsed.args[i])) {
          nested.push(parsed.args[i + 1]);
          break;
        }
      }
    }
    if (nested.some((body) => commandMatches(body, predicate, depth + 1, parse))) return true;
  }
  return false;
}

export function isGitPush(command) {
  return commandMatches(command, isPushSegment, 0, parseGitSegment);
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

// ── plan 6581: escape phrase and git reader, shared by the command guards ───────────────────

// Walk a git segment's ARGS (everything after argv0) past its own global options, collecting
// EVERY `-C <path>` value seen IN ORDER (never just the last). Stops at the first positional
// token, which is the git VERB. Returns `verbIndex: -1` when the segment carries no verb at all
// (bare `git -C x` with nothing after it, or bare `git`).
//
// `-C` has no attached short form in real git (measured: `git -C"<path>" rev-parse` answers
// `unknown option: -C<path>`, exit 129) — only the separate-token form below is real, so there
// is no `-C<path>` case to also handle here.
//
// `cIndexes` (plan 6922) are the positions in ARGS of those `-C` values; scanGitPrefix keeps its
// own two-field answer.
function scanGitPrefixIndexes(args) {
  const cIndexes = [];
  let i = 0;
  while (i < args.length) {
    const t = String(args[i] ?? '');
    if (!t.startsWith('-')) return { cIndexes, verbIndex: i };
    const bare = t.split('=')[0];
    if (bare === '-C') {
      // `-C` is a separate-token option in git's own grammar (never `-C=<path>`); an
      // attached-looking `-C=x` has no value token to skip and is left as an unresolvable
      // flag rather than mis-consuming the next real token.
      if (!t.includes('=') && i + 1 < args.length) {
        cIndexes.push(i + 1);
        i += 2;
        continue;
      }
      i += 1;
      continue;
    }
    if (GIT_VALUE_FLAGS.has(bare) && !t.includes('=') && i + 1 < args.length) {
      i += 2;
      continue;
    }
    i += 1;
  }
  return { cIndexes, verbIndex: -1 };
}

export function scanGitPrefix(args) {
  const { cIndexes, verbIndex } = scanGitPrefixIndexes(args);
  return { cPaths: cIndexes.map((k) => args[k]), verbIndex };
}

const AUTHORIZE_ESCAPE = 'DONE_WORKTREE_AUTHORIZED=1';
const ESCAPE_CONTROL_WORDS = new Set([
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

// The single-call escape of the worktree and rebase guards. The phrase counts only when the
// command text contains it AND one top-level command segment carries the exact token as an
// assignment in front of its command word, or as an assignment after `env` / `export`. A phrase
// inside a commit message, a comment, an `echo` argument or a longer value (`=10`) does not
// count. It can only return true where the plain substring test is true, so it never widens.
export function hasAuthorizeEscape(command) {
  const text = String(command ?? '');
  if (!text.includes(AUTHORIZE_ESCAPE)) return false;
  for (const span of segmentSpans(text)) {
    // `scan` blanks quoted text and comments, so a quoted or commented phrase is not read.
    if (!span.scan.includes(AUTHORIZE_ESCAPE)) continue;
    const tokens = tokenize(span.raw);
    let i = 0;
    for (;;) {
      while (i < tokens.length && ESCAPE_CONTROL_WORDS.has(tokens[i])) i += 1;
      let moved = false;
      while (i < tokens.length && ENV_ASSIGN_RX.test(tokens[i])) {
        if (tokens[i] === AUTHORIZE_ESCAPE) return true;
        i += 1;
        moved = true;
      }
      if (!moved) break;
    }
    // Plan 6922: step over `timeout [flags] <duration>` and the kernel's non-env wrappers
    // (`nohup`, `command`, `exec`, `time`) in any order. The word after them is the command word,
    // never an assignment, so the escape still counts only in front of the command word or
    // after `env` / `export`.
    while (i < tokens.length) {
      const wrapperBase = basenameOf(tokens[i]);
      if (isTimeoutBase(wrapperBase)) {
        i = skipTimeout(tokens, i).next;
      } else if (LEADING_WRAPPERS.has(wrapperBase) && !ENV_WRAPPER_BASENAMES.has(wrapperBase)) {
        i += 1;
        if (WRAPPERS_WITH_FLAGS.has(wrapperBase)) {
          while (i < tokens.length && tokens[i].startsWith('-')) {
            const flag = tokens[i];
            i += 1;
            const bare = flag.split('=')[0];
            if (takesWrapperValue(wrapperBase, bare) && !flag.includes('=') && i < tokens.length)
              i += 1;
          }
        }
      } else break;
    }
    if (i >= tokens.length) continue;
    const base = basenameOf(tokens[i]);
    const isEnv = ENV_WRAPPER_BASENAMES.has(base);
    if (!isEnv && base !== 'export') continue;
    i += 1;
    while (i < tokens.length && tokens[i].startsWith('-')) {
      const flag = tokens[i];
      i += 1;
      const bare = flag.split('=')[0];
      if (isEnv && WRAPPER_VALUE_FLAGS.has(bare) && !flag.includes('=') && i < tokens.length)
        i += 1;
    }
    for (; i < tokens.length; i += 1) {
      if (!ENV_ASSIGN_RX.test(tokens[i])) {
        if (isEnv) break;
        continue;
      }
      if (tokens[i] === AUTHORIZE_ESCAPE) return true;
    }
  }
  return false;
}

const GIT_KIND_RANK = { none: 0, 'push-bare': 1, 'push-master': 2, merge: 3 };

function gitVerbOf(parsed) {
  const base = parsed.argv0Base;
  if (GIT_BASENAMES.has(base)) {
    const { verbIndex } = scanGitPrefix(parsed.args);
    if (verbIndex === -1) return null;
    // The shell drops a backslash in front of a letter, so `git me\rge` runs `git merge`.
    return {
      verb: String(parsed.args[verbIndex] ?? '').replace(/\\/g, ''),
      rest: parsed.args.slice(verbIndex + 1),
    };
  }
  const m = /^git-(.+?)(?:\.exe)?$/.exec(base);
  return m ? { verb: m[1], rest: parsed.args } : null;
}

const isMergeVerb = (verb) =>
  verb === 'merge' || (verb.startsWith('merge-') && verb !== 'merge-base' && verb !== 'merge-tree');

function pushDestinationIsMaster(token) {
  const t = String(token ?? '').replace(/^\+/, '');
  const dest = t.slice(t.lastIndexOf(':') + 1);
  return dest === 'master' || dest === 'refs/heads/master';
}

// `git push` options that take a value as the NEXT word (an attached `--opt=value` takes none).
const PUSH_VALUE_FLAGS = new Set(['-o', '--push-option', '--repo', '--receive-pack', '--exec']);

// The words of a push after its options (plan 6922): the first is the remote, the rest are
// refspecs. A word that is an option's value is neither.
function pushPositionals(rest) {
  const out = [];
  let optionsEnded = false;
  for (let i = 0; i < rest.length; i += 1) {
    const t = String(rest[i] ?? '');
    if (!optionsEnded && t === '--') {
      optionsEnded = true;
      continue;
    }
    if (!optionsEnded && t.startsWith('-')) {
      if (PUSH_VALUE_FLAGS.has(t.split('=')[0]) && !t.includes('=')) i += 1;
      continue;
    }
    out.push(t);
  }
  return out;
}

// `--all`, `--mirror`, `--branches` or a short form git takes for one (plan 8482).
const pushesAllBranches = (rest) =>
  rest.some(
    (t) => t.length > 3 && ['--all', '--mirror', '--branches'].some((f) => f.startsWith(t)),
  );

// A refspec that pushes master without naming it: a lone `:` (every matching branch) or a
// destination with `*` that covers master (plan 8482).
function pushCoversMaster(token) {
  const t = String(token ?? '').replace(/^\+/, '');
  if (t === ':') return true;
  const dest = t.slice(t.lastIndexOf(':') + 1);
  if (!dest.includes('*')) return false;
  const rx = new RegExp(`^${dest.split('*').map(escapeRegex).join('.*')}$`);
  return rx.test('master') || rx.test('refs/heads/master');
}
const escapeRegex = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// ── plan 8482: the three answers worktree-guard.sh asks on the judged text ───────────────────

// A segment's text with its redirects blanked.
function withoutRedirects(segment) {
  let out = segment;
  for (const { start, end } of redirectsOf(segment))
    out = out.slice(0, start) + ' '.repeat(end - start) + out.slice(end);
  return out;
}

// The top-level segments, each with the git call it makes (redirects left out), or null.
const gitSegments = (text) =>
  segmentSpans(text).map((span) => {
    const bare = withoutRedirects(span.raw);
    const parsed = parseGitSegment(bare);
    return { span, bare, parsed, found: gitVerbOf(parsed) };
  });

const UNREADABLE_WORD_RX = /[$`]/;
const FF_OPTIONS = new Set(['--ff-only', '-q', '--quiet', '--no-stat', '--no-edit']);
const FF_GLOBAL_WORDS = new Set(['--no-pager', '-P']);
// `push`, `merge` or a writing `merge-*` standing as a word.
const PUBLISH_WORD_RX =
  /(?<![A-Za-z0-9_])(?:push(?![A-Za-z0-9_])|merge(?![A-Za-z0-9_-])|merge-(?!(?:base|tree)(?![A-Za-z0-9_-])))/;

// One merge segment: `git [-C dir] merge` with `--ff-only`, `origin/master` once and no other
// option than the quiet ones, followed by a separator (a `$(` or `(` right after it could add
// words the segment does not show).
function isFastForwardSegment(command, { span, parsed, found }) {
  if (found.verb !== 'merge' || !GIT_BASENAMES.has(parsed.argv0Base)) return false;
  const { cIndexes, verbIndex } = scanGitPrefixIndexes(parsed.args);
  const globalsRead = parsed.args
    .slice(0, verbIndex)
    .every((a, i) =>
      cIndexes.includes(i)
        ? !UNREADABLE_WORD_RX.test(a)
        : FF_GLOBAL_WORDS.has(a) || (a === '-C' && cIndexes.includes(i + 1)),
    );
  const targets = found.rest.filter((w) => w === 'origin/master').length;
  return (
    globalsRead &&
    targets === 1 &&
    found.rest.includes('--ff-only') &&
    found.rest.every((w) => w === 'origin/master' || FF_OPTIONS.has(w)) &&
    /^[ \t]*(?:$|[;&|)\r\n])/.test(command.slice(span.end))
  );
}

// True when every merge of the command is a fast-forward of origin/master and no other git call
// in it can merge or push.
export function isFastForwardOnlyMerge(command) {
  const text = String(command ?? '');
  const merges = [];
  let rest = text;
  for (const segment of gitSegments(text)) {
    const { span, bare, parsed, found } = segment;
    // A command word, a verb or a folder the guard cannot read.
    if (UNREADABLE_WORD_RX.test(parsed.argv0)) return false;
    if (['cd', 'pushd'].includes(parsed.argv0) && parsed.args.some((a) => /[$`]/.test(a)))
      return false;
    let blanked = bare;
    if (found) {
      if (UNREADABLE_WORD_RX.test(found.verb) || found.verb === 'push') return false;
      if (isMergeVerb(found.verb)) {
        merges.push(segment);
        blanked = blankedLike(bare);
      }
    }
    rest = rest.slice(0, span.start) + blanked + rest.slice(span.end);
  }
  if (merges.length === 0 || !merges.every((s) => isFastForwardSegment(text, s))) return false;
  // Whatever is left (quoted text, substitutions, here-document bodies): no `git` followed by a
  // publishing word before the next separator or line end.
  const view = scanShell(rest).scan;
  const cuts = [...view.matchAll(/[;&|\r\n]/g)].map((m) => m.index);
  let at = 0;
  for (const cut of [...cuts, rest.length]) {
    const chunk = rest.slice(at, cut).replace(/["'\\]/g, '');
    at = cut + 1;
    const git = chunk.toLowerCase().indexOf('git');
    if (git !== -1 && PUBLISH_WORD_RX.test(chunk.slice(git + 3))) return false;
  }
  return true;
}

// Words that can send a segment's output somewhere else than the screen, or change what `echo`
// means.
const OUTPUT_MOVERS = new Set(
  'do done then else elif if fi while until for case esac select function coproc exec ! alias shopt hash enable eval source . builtin trap'.split(
    ' ',
  ),
);
// The guard's `merge_word_re`, as `grep -o` walks a line.
const MERGE_WORD_RX = /(^|[^-A-Za-z0-9_/.])merge([^-A-Za-z0-9_/.]|$)/g;

// How many of the guard's `merge` words are only printed: those in a top-level `echo` / `printf`
// with no pipe and no redirect, bodies of substitutions left out. 0 whenever in doubt.
export function printedMergeWords(command) {
  const text = String(command ?? '');
  // ANSI-C quoting misleads the scanner; `$_` runs the last printed word.
  if (/\$'|\$_(?![A-Za-z0-9_])/.test(text)) return 0;
  const { spans, scan } = scanShell(text);
  if (/[(){}`]/.test(scan.replace(/\$\{[A-Za-z_][A-Za-z0-9_]*\}/g, ''))) return 0;
  const moves = spans.some(({ raw }) => {
    const words = tokenize(raw);
    const first = words.find((w) => !ENV_ASSIGN_RX.test(w) && w !== 'command' && w !== 'time');
    return OUTPUT_MOVERS.has(first) || OUTPUT_MOVERS.has(parseSegment(raw).argv0);
  });
  if (moves) return 0;
  let count = 0;
  spans.forEach((span, k) => {
    const head = /^\s*(echo|printf)(?=\s|$)/.exec(span.raw);
    if (!head) return;
    const gap = scan.slice(span.end, spans[k + 1] ? spans[k + 1].start : text.length);
    if (/^\s*\|(?!\|)/.test(gap) || redirectsOf(span.raw).length > 0) return;
    // `${V:=merge}` and arithmetic assign; `printf -v` stores instead of printing.
    if (/\$\{(?![A-Za-z_][A-Za-z0-9_]*\})|\$\[|\$\(\(/.test(span.raw)) return;
    if (head[1] === 'printf' && tokenize(span.raw).some((w) => w.startsWith('-v'))) return;
    const { bodies, balanced } = scanNested(span.raw);
    if (!balanced) return;
    let words = span.raw;
    for (const b of bodies)
      words =
        words.slice(0, b.start) + blankedLike(words.slice(b.start, b.end)) + words.slice(b.end);
    for (const line of words.slice(head[0].length).split('\n'))
      count += [...line.matchAll(MERGE_WORD_RX)].length;
  });
  return count;
}

// A branch or commit name the guard can hand to `git log` as one revision.
const PUSH_SOURCE_RX = /^(?![-^])(?!.*(?:\.\.|\^[-@]))[A-Za-z0-9_./@^~{}-]+$/;

// What the top-level pushes of a command send to master: `HEAD` and the branches or commits
// named for it, or `*` when that cannot be judged by a list (every branch, a delete, a source the
// guard cannot read, or a merge in the same command).
export function pushMasterSources(command) {
  const text = String(command ?? '');
  const sources = new Set();
  for (const { span, found } of gitSegments(text)) {
    if (!found) continue;
    const { verb, rest } = found;
    if (isMergeVerb(verb)) return '*';
    if (verb !== 'push') continue;
    // A substitution after the segment may add words it does not show.
    if (pushesAllBranches(rest) || /^[ \t]*[$(<>]/.test(text.slice(span.end))) return '*';
    const deletes = rest.some((t) => /^--de|^-[A-Za-z0-9]*d/.test(t));
    const refspecs = pushPositionals(rest).slice(1);
    if (refspecs.length === 0) sources.add('HEAD');
    for (const word of refspecs) {
      const spec = word.replace(/\\/g, '').replace(/^\+/, '');
      if (pushCoversMaster(spec) || /[$`]/.test(spec)) return '*';
      const colon = spec.lastIndexOf(':');
      const source = colon === -1 ? spec : spec.slice(0, colon);
      if (colon === -1 && source === 'HEAD') sources.add('HEAD');
      else if (!pushDestinationIsMaster(spec)) continue;
      else if (deletes || !PUSH_SOURCE_RX.test(source)) return '*';
      else sources.add(source);
    }
  }
  return [...sources].join(' ');
}

// What the top-level segments of a command do in git terms: the strongest of `merge`,
// `push-master`, `push-bare` (a refspec-less push, or one naming only HEAD: it pushes master
// only when the checkout is on master, which the caller reads) and `none`. Quoted text, heredoc
// bodies and comments are not read. The push target is read by position (plan 6922): only the
// refspecs after the remote can name master, never the remote itself. The bare rule mirrors
// worktree-guard.sh's `_bare_push_targets_master` on purpose.
export function gitCommandKind(command) {
  let best = 'none';
  for (const span of segmentSpans(command)) {
    const found = gitVerbOf(parseGitSegment(span.raw));
    if (!found) continue;
    const { verb, rest } = found;
    let kind = 'none';
    if (isMergeVerb(verb)) {
      kind = 'merge';
    } else if (verb === 'push') {
      const positional = pushPositionals(rest);
      if (
        pushesAllBranches(rest) ||
        positional.slice(1).some((t) => pushDestinationIsMaster(t) || pushCoversMaster(t))
      )
        kind = 'push-master';
      else if (
        positional.length <= 1 ||
        (positional.length === 2 && /^\+?HEAD$/.test(positional[1]))
      ) {
        kind = 'push-bare';
      }
    }
    if (GIT_KIND_RANK[kind] > GIT_KIND_RANK[best]) best = kind;
  }
  return best;
}

// ── plan 6922: the text the shell will run ──────────────────────────────────────────────────
// `judgedText` is the command as a guard should judge it: a plain `NAME=<absolute path>` at the
// start of the same command is written out where a git call reads it (S3), and text no command
// runs is blanked to spaces, newlines kept (S4). It reads only what the shell would read the same
// way and leaves everything else as typed, so a guard that judges its output can only be less
// strict about words that are provably text. A command word hidden in a variable, `eval` or a
// nested shell stays out of reach; those commands also switch every blanking off.
const MAX_JUDGE_DEPTH = 8;
const SHELL_BASENAME_RX =
  /^(?:bash|sh|zsh|dash|ksh|mksh|fish|csh|tcsh|ash|busybox|pwsh|powershell)(?:\.exe)?$/;

// The one list of shells in the kernel: a command word that starts a shell.
export const isShellName = (base) => SHELL_BASENAME_RX.test(String(base ?? ''));
const TEXT_ONLY_COMMANDS = new Set(['echo', 'printf', 'cat', 'tee', 'grep']);
const QUOTED_ARG_GIT_VERBS = new Set(['commit', 'tag', 'merge']);
const LITERAL_UNQUOTED_RX = /^[A-Za-z0-9_./:+@,-]+$/;
const LITERAL_QUOTED_RX = /^[A-Za-z0-9_./:+@, -]+$/;
const REF_RX = /\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))/g;
const blankedLike = (text) => text.replace(/[^\r\n]/g, ' ');

// The command word of every segment (`argv0`) and, apart, every word of every segment (`all`),
// nested substitutions included.
function commandWordsOf(text, depth = 0, out = { argv0: [], all: [], raws: [] }) {
  if (depth > 16) {
    out.argv0.push('?/?');
    return out;
  }
  const scanned = scanShell(text);
  for (const span of scanned.spans) {
    out.argv0.push(parseSegment(span.raw).argv0);
    out.all.push(...tokenize(span.raw));
    out.raws.push(span.raw);
    for (const body of scanNested(span.raw).bodies)
      commandWordsOf(span.raw.slice(body.start, body.end), depth + 1, out);
  }
  for (const body of scanned.expandingHeredocs)
    for (const nested of scanNested(body, true).bodies)
      commandWordsOf(body.slice(nested.start, nested.end), depth + 1, out);
  return out;
}

// Fail closed: a shell, `source` or `eval` named as ANY word of any segment (`nice -n 5 bash x`,
// `sudo sh x`, `xargs bash`, `find . -exec sh {} \;`) may run a file the command wrote, so the
// blanking switches off. It may over-trigger; that only means less blanking.
const isShellWord = (word) => {
  const base = basenameOf(word);
  return isShellName(base) || base === 'source' || base === 'eval';
};
// A word is also read split on redirect and operator characters and on whitespace inside quotes,
// so `sh<p.sh` and `env -S 'sh p.sh'` name `sh`.
const hasShellWord = (word) =>
  String(word)
    .split(/[\s<>|&;()]+/)
    .some(isShellWord);

// Every redirect of a segment, wherever it stands in a word (plan 8482). Operators are found with
// quoted text blanked (same positions); the target word is read from the text as typed and ends at
// the next unquoted operator. `start` takes in a file descriptor standing alone in front; `file` is
// the written file, or null (input, a descriptor, no word).
const REDIRECT_OP_RX = /&>>|&>|>>|>\||>&|<>|<<<|<<|<&|>|</g;
function redirectsOf(segment) {
  const text = String(segment);
  const view = scanShell(text).scan;
  const out = [];
  let done = 0;
  for (const m of view.matchAll(REDIRECT_OP_RX)) {
    const op = m[0];
    let slashes = 0;
    while (text[m.index - 1 - slashes] === '\\') slashes += 1;
    if (m.index < done || slashes % 2 === 1) continue;
    const fd = /(?:^|\s)(\d+|\{[A-Za-z_][A-Za-z0-9_]*\})$/.exec(text.slice(done, m.index));
    const start = fd ? m.index - fd[1].length : m.index;
    let at = m.index + op.length;
    while (text[at] === ' ' || text[at] === '\t') at += 1;
    let end = at;
    let quote = null;
    for (; end < text.length; end += 1) {
      const c = text[end];
      if (c === '\\' && quote !== "'") end += 1;
      else if (quote) quote = c === quote ? null : quote;
      else if (c === '"' || c === "'") quote = c;
      else if (/[\s<>&|;()]/.test(c)) break;
    }
    const word = text.slice(at, end);
    const target = tokenize(word)[0] ?? '';
    const writes = op.includes('>') && !(op === '>&' && /^(?:\d+|-)$/.test(word));
    out.push({ start, end, file: writes && target ? target : null });
    done = end;
  }
  return out;
}

// Files this command writes (`>`, `>>`, `tee`): naming one again anywhere in the same command
// may run what was just written, so the blanking switches off.
function writtenFiles(spanRaws) {
  const files = new Set();
  const add = (f) => {
    if (f && !f.startsWith('/dev/')) files.add(f);
  };
  for (const raw of spanRaws) {
    for (const { file } of redirectsOf(raw)) add(file);
    const parsed = parseSegment(raw);
    if (parsed.argv0Base === 'tee') parsed.args.filter((a) => !a.startsWith('-')).forEach(add);
  }
  return files;
}
const isRiskyCommandWord = (word) =>
  isShellWord(word) || basenameOf(word) === '.' || String(word).includes('/');

// The value of `name = <value word>` as a literal, or null (rule S3 d). `known` holds the names
// already written out.
function literalValue(valueWord, known) {
  let inner = valueWord;
  let quote = '';
  // A quoted Windows path, where the shell keeps the backslashes (plan 8482): written out with
  // forward slashes. In double quotes a doubled backslash, one in front of `$`, a backtick or a
  // quote, and any `$` are refused.
  const windows = /^(["'])([A-Za-z]:\\[\s\S]*)\1$/.exec(valueWord);
  if (windows) {
    const [, q, path] = windows;
    if (q === '"' && /\\(?:[\\$`"']|$)|[$`"]/.test(path)) return null;
    const value = path.replace(/\\/g, '/');
    return LITERAL_QUOTED_RX.test(value) ? value : null;
  }
  if (/^"[^"\\`]*"$/.test(valueWord)) {
    quote = '"';
    inner = valueWord.slice(1, -1);
  } else if (/^'[^'\\`$]*'$/.test(valueWord)) {
    quote = "'";
    inner = valueWord.slice(1, -1);
  } else if (/["'\\`]/.test(valueWord)) return null;
  let failed = false;
  const value = inner.replace(REF_RX, (_all, braced, bare) => {
    const v = known.get(braced ?? bare);
    if (v === undefined) failed = true;
    return v ?? '';
  });
  if (failed || value === '') return null;
  return (quote ? LITERAL_QUOTED_RX : LITERAL_UNQUOTED_RX).test(value) ? value : null;
}

// Rule S3 b: NAME is assigned exactly once (at `assignAt`), and every other appearance of NAME as
// a word anywhere in the text is a `$NAME` or `${NAME}` reference. Plan 8482: three kinds of text
// cannot change the outer shell's variables and are passed over: an option word made of a dash and
// the name (`-C`), a drive letter (`C:/`), and a here-document with a quoted tag (`literalRanges`).
function nameUsedOnlyAsReference(raw, name, assignAt, literalRanges) {
  const rx = new RegExp(`(?<![A-Za-z0-9_])${name}(?![A-Za-z0-9_])`, 'g');
  for (const m of raw.matchAll(rx)) {
    if (m.index === assignAt) continue;
    const before = raw[m.index - 1];
    const after = raw[m.index + name.length];
    if (before === '$' && raw[m.index - 2] !== '$') continue;
    if (before === '{' && raw[m.index - 2] === '$' && after === '}') continue;
    const blankAt = (k) => k < 0 || k >= raw.length || /\s/.test(raw[k]);
    if (before === '-' && blankAt(m.index - 2) && blankAt(m.index + name.length)) continue;
    if (
      name.length === 1 &&
      after === ':' &&
      (raw[m.index + 2] === '/' || raw[m.index + 2] === '\\') &&
      (before === undefined || /[\s"'=]/.test(before))
    )
      continue;
    if (literalRanges.some((r) => m.index >= r.bodyStart && m.index < r.bodyEnd)) continue;
    return false;
  }
  return true;
}

const ASSIGN_WORD_RX =
  /(\s*)([A-Za-z_][A-Za-z0-9_]*)=("[^"\\`]*"|'[^'\\`]*'|"[A-Za-z]:\\[^"`]*"|'[A-Za-z]:\\[^'`]*'|[^\s"'\\`;&|<>()*?[~]*)(?=\s|$)/y;

// The words of a segment made only of plain `NAME=value` words, or null.
function assignmentWords(segmentText) {
  const words = [];
  let at = 0;
  while (at < segmentText.length && segmentText.slice(at).trim() !== '') {
    ASSIGN_WORD_RX.lastIndex = at;
    const m = ASSIGN_WORD_RX.exec(segmentText);
    if (!m) return null;
    words.push({ name: m[2], value: m[3], nameAt: at + m[1].length });
    at = ASSIGN_WORD_RX.lastIndex;
  }
  return words.length > 0 ? words : null;
}

// Rule S3 (a to d): the names a plain assignment at the very start of the command fixes to one
// literal for the whole command. Rule e (an absolute path for a `-C` value) is checked where a
// reference is written out.
function leadingLiterals(raw, scanned, words) {
  const literals = new Map();
  if (words.some((w) => ['source', 'eval', '.', 'builtin'].includes(basenameOf(w))))
    return literals;
  // ANSI-C quoting can hide from the scanner where a here-document really starts.
  const quotedBodies = /\$['"]/.test(raw) ? [] : scanned.heredocs.filter((h) => h.quotedTag);
  const clean = raw.split('');
  for (const { from, to } of scanned.commentRanges) {
    for (let j = from; j < to; j += 1) clean[j] = ' ';
  }
  const text = clean.join('');
  const spans = scanned.spans;
  if (spans.length === 0 || text.slice(0, spans[0].start).trim() !== '') return literals;
  for (let k = 0; k + 1 < spans.length; k += 1) {
    const span = spans[k];
    const assigns = assignmentWords(text.slice(span.start, span.end));
    if (!assigns) break;
    const gap = text.slice(span.end, spans[k + 1].start);
    const sep = gap.trim();
    if (!(sep === ';' || sep === '&&' || (sep === '' && /\n/.test(gap)))) break;
    for (const word of assigns) {
      const at = span.start + word.nameAt;
      if (!nameUsedOnlyAsReference(raw, word.name, at, quotedBodies)) continue;
      const value = literalValue(word.value, literals);
      if (value !== null) literals.set(word.name, value);
    }
  }
  return literals;
}

// A word that is exactly `$NAME`, `${NAME}` or either in double quotes, written out; or null.
function writeOutReference(word, isDirectory, literals) {
  const m = /^(")?\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))(")?$/.exec(word);
  if (!m || Boolean(m[1]) !== Boolean(m[4])) return null;
  const value = literals.get(m[2] ?? m[3]);
  if (value === undefined) return null;
  if (isDirectory && !/^(?:\/|[A-Za-z]:\/)/.test(value)) return null;
  if (!m[1] && /\s/.test(value)) return null;
  return m[1] ? `"${value}"` : value;
}

function applyEdits(text, edits) {
  const sorted = edits.map((e, n) => ({ ...e, n })).sort((a, b) => a.start - b.start || a.n - b.n);
  let out = '';
  let at = 0;
  for (const e of sorted) {
    if (e.start < at) continue;
    out += text.slice(at, e.start) + e.str;
    at = e.end;
  }
  return out + text.slice(at);
}

// The text pieces of `ranges` that are not inside a kept substitution.
function blankPieces(ranges, keeps) {
  const pieces = [];
  for (const r of ranges) {
    let at = r.from;
    for (const k of keeps.filter((x) => x.open >= r.from && x.close <= r.to)) {
      if (k.open > at) pieces.push([at, k.open]);
      at = k.close;
    }
    if (r.to > at) pieces.push([at, r.to]);
  }
  return pieces;
}

function judgeRegion(text, env, depth) {
  if (depth > MAX_JUDGE_DEPTH) return text;
  const scanned = scanShell(text);
  const edits = [];
  for (const { from, to } of scanned.commentRanges)
    edits.push({ start: from, end: to, str: blankedLike(text.slice(from, to)) });
  const spans = scanned.spans;
  const followedByPipe = (k) => {
    const gap = scanned.scan.slice(spans[k].end, spans[k + 1] ? spans[k + 1].start : text.length);
    return /^\s*\|(?!\|)/.test(gap);
  };
  const parsedOf = spans.map((span) => parseSegment(span.raw));
  for (const h of scanned.heredocs) {
    const k = spans.findIndex((s) => s.start <= h.openerAt && h.openerAt < s.end);
    if (k === -1 || !env.blankOk || !h.quotedTag || followedByPipe(k)) continue;
    if (!['cat', 'tee'].includes(parsedOf[k].argv0Base)) continue;
    edits.push({
      start: h.bodyStart,
      end: h.bodyEnd,
      str: blankedLike(text.slice(h.bodyStart, h.bodyEnd)),
    });
  }
  spans.forEach((span, k) => {
    const parsed = parsedOf[k];
    const nested = scanNested(span.raw);
    // The quotes of a here-document tag (`<<'EOF'`) are syntax, not text.
    nested.quotes = nested.quotes.filter((q) => !/<<-?\s*\\?$/.test(span.raw.slice(0, q.from - 1)));
    const tokens = tokenizeSpans(span.raw);
    const argv0At = tokens.length - 1 - parsed.args.length;
    const isGit = GIT_BASENAMES.has(parsed.argv0Base);
    const gitScan = isGit ? scanGitPrefixIndexes(parsed.args) : null;
    const verb = gitScan && gitScan.verbIndex !== -1 ? parsed.args[gitScan.verbIndex] : null;
    // S4 b and c: quoted text of a segment that only prints or writes text.
    const blanks = [];
    let quoteRanges = null;
    if (env.blankOk && !followedByPipe(k)) {
      if (TEXT_ONLY_COMMANDS.has(parsed.argv0Base)) quoteRanges = nested.quotes;
      else if (isGit && verb !== null && QUOTED_ARG_GIT_VERBS.has(verb.replace(/\\/g, ''))) {
        const verbEnd = tokens[argv0At + 1 + gitScan.verbIndex].end;
        quoteRanges = nested.quotes.filter((q) => q.from > verbEnd);
      }
    }
    if (quoteRanges && quoteRanges.length > 0 && nested.balanced) {
      const pieces = blankPieces(quoteRanges, nested.bodies);
      // Blank only what the shell scanner also reads as quoted text.
      const agrees = pieces.every(([a, b]) => {
        for (let j = a; j < b; j += 1) {
          if (!/\s/.test(span.raw[j]) && !/\s/.test(scanned.scan[span.start + j])) return false;
        }
        return true;
      });
      if (agrees) {
        for (const [a, b] of pieces) {
          blanks.push([a, b]);
          edits.push({
            start: span.start + a,
            end: span.start + b,
            str: blankedLike(span.raw.slice(a, b)),
          });
        }
      }
    }
    // S3: a safe variable standing as a whole word in a git call is written out.
    if (isGit && env.literals.size > 0) {
      const targets = [
        ...gitScan.cIndexes.map((ai) => ({ ai, isDirectory: true })),
        ...(gitScan.verbIndex === -1
          ? []
          : parsed.args
              .map((_a, ai) => ai)
              .filter((ai) => ai > gitScan.verbIndex)
              .map((ai) => ({ ai, isDirectory: false }))),
      ];
      for (const { ai, isDirectory } of targets) {
        const token = tokens[argv0At + 1 + ai];
        if (blanks.some(([a, b]) => a < token.end && token.start < b)) continue;
        const replacement = writeOutReference(
          span.raw.slice(token.start, token.end),
          isDirectory,
          env.literals,
        );
        if (replacement !== null) {
          edits.push({
            start: span.start + token.start,
            end: span.start + token.end,
            str: replacement,
          });
        }
      }
    }
    // Substitutions the shell runs from inside double quotes or backticks are judged on their own.
    for (const body of nested.bodies) {
      const inner = span.raw.slice(body.start, body.end);
      const judged = judgeRegion(inner, env, depth + 1);
      if (judged !== inner) {
        edits.push({ start: span.start + body.start, end: span.start + body.end, str: judged });
      }
    }
  });
  return applyEdits(text, edits);
}

export function judgedText(command) {
  const raw = String(command ?? '');
  const words = commandWordsOf(raw);
  const scanned = scanShell(raw);
  // Compared with quotes and backslashes taken out, so `./p\.sh` and `./"p".sh` name `p.sh`.
  const unquote = (text) => text.replace(/["'\\]/g, '');
  const unquoted = unquote(raw);
  // Fail closed on spellings `unquote` cannot fold: ANSI-C `$'...'`, locale `$"..."` and a
  // backslash-newline continuation can each spell a written file or a shell word another way.
  const blankOk =
    !/\$['"]|\\\r?\n/.test(raw) &&
    !words.argv0.some(isRiskyCommandWord) &&
    !words.all.some(hasShellWord) &&
    // A leading `./` is dropped, so `p.sh` and `./p.sh` are one file.
    ![...writtenFiles(words.raws)].some((f) => {
      const name = unquote(f).replace(/^(?:\.\/+)+/, '');
      return name !== '' && unquoted.split(name).length > 2;
    });
  return judgeRegion(raw, { blankOk, literals: leadingLiterals(raw, scanned, words.argv0) }, 0);
}

// True when a top-level segment runs a git merge or push through `env -C <dir>` or
// `env --chdir <dir>` (plan 6922, S5): the directory of such a call is not read.
export function envChdirGitCall(command) {
  for (const span of segmentSpans(command)) {
    const parsed = parseGitSegment(span.raw);
    if (!parsed.envChdir) continue;
    const found = gitVerbOf(parsed);
    if (found && (found.verb === 'push' || isMergeVerb(found.verb))) return true;
  }
  return false;
}
