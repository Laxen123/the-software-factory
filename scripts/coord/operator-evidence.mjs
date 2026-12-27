// scripts/coord/operator-evidence.mjs — did the operator really ask for this, here and now? (plan 8995)
//
// Used where a session writes down a permission that only the operator can give. A missing cloud
// marker proves nothing, so this looks for proof that the operator is there, and there are two kinds:
//
//   1. Their words in this session. Claude Code writes each session's messages to a transcript and
//      marks how a message came in. The words must stand in a message the operator typed, in this
//      session's own transcript, opened in a terminal, the desktop app or an editor. A headless
//      worker's prompt, a scheduled prompt, a task notice and a helper's prompt carry other marks.
//      The message must name a key: a bare "yes" answers a question this tool cannot see.
//   2. Their hands. Input and output are both a real terminal, which no agent's command tool has, and
//      they type the plan number back.
//
// Everything else is refused, a cloud session first of all. Returns one line saying where the words
// are, for the record on the plan. It holds no secret: a message with something key-shaped is refused.

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';

// How Claude Code names the places a person opens a session in, in the environment and on each
// transcript line. A scheduled cloud run reads `remote_trigger`. A name not listed here is refused.
const OPENED_BY_A_PERSON = Object.freeze(['cli', 'claude-desktop', 'claude-vscode']);
const CLOUD_MARKERS = Object.freeze([
  'CLAUDE_CODE_REMOTE',
  'CLAUDE_CODE_REMOTE_SESSION_ID',
  'CODESPACES',
  'CI',
]);
const NAMES_A_KEY_RX = /\bkeys?\b|nyckel|nycklar/i;
const SECRET_RX = /\b(sk|pk|ghp|gho|github_pat)[-_][A-Za-z0-9_-]{12,}/;

const plain = (text) => String(text).replace(/\s+/g, ' ').trim();

function transcriptOf(sessionId, env, home) {
  const root = join(env.CLAUDE_CONFIG_DIR || join(home, '.claude'), 'projects');
  if (!existsSync(root)) return null;
  for (const project of readdirSync(root)) {
    const file = join(root, project, `${sessionId}.jsonl`);
    if (existsSync(file)) return file;
  }
  return null;
}

/** The text of a transcript line, if the operator typed it in a session a person opened. */
function typedMessage(line, sessionId) {
  let row;
  try {
    row = JSON.parse(line);
  } catch {
    return null;
  }
  const typed =
    row?.type === 'user' &&
    row.promptSource === 'typed' &&
    row.sessionId === sessionId &&
    row.isSidechain === false &&
    !row.isMeta &&
    OPENED_BY_A_PERSON.includes(row.entrypoint) &&
    (row.origin == null || row.origin.kind === 'human');
  if (!typed) return null;
  const content = row.message?.content;
  const text = Array.isArray(content)
    ? content.map((part) => (part?.type === 'text' ? part.text : '')).join(' ')
    : content;
  return typeof text === 'string' ? { text: plain(text), at: row.timestamp, id: row.uuid } : null;
}

async function askInTerminal(question, { stdin, stdout }) {
  const lines = createInterface({ input: stdin, output: stdout });
  try {
    return await lines.question(question);
  } finally {
    lines.close();
  }
}

export async function operatorEvidence(
  { said, plan, names },
  {
    env = process.env,
    home = homedir(),
    stdin = process.stdin,
    stdout = process.stdout,
    ask = askInTerminal,
  } = {},
) {
  const cloud = CLOUD_MARKERS.find((name) => env[name] && env[name] !== 'false');
  if (cloud)
    throw new Error(
      `the yes for a paid key is recorded in a session on the operator's computer, never in a ` +
        `cloud or automated one (${cloud} is set)`,
    );
  if (said === undefined) {
    if (!stdin.isTTY || !stdout.isTTY)
      throw new Error(
        `nothing here shows that the operator asked for the paid key: give their own words with ` +
          `--said "…", or let them run this command in a terminal`,
      );
    const question = `This allows the paid key ${names.join(' and ')} for plan ${plan}. Type ${plan} to say yes: `;
    if ((await ask(question, { stdin, stdout })).trim() !== String(plan))
      throw new Error('no yes was given');
    return 'the operator, typed in a terminal';
  }

  const words = plain(said);
  if (!NAMES_A_KEY_RX.test(words))
    throw new Error('the quoted words name no key; quote the message where the operator does');
  if (SECRET_RX.test(words))
    throw new Error('the quoted words hold something that looks like a key');
  const sessionId = env.CLAUDE_CODE_SESSION_ID ?? '';
  if (!OPENED_BY_A_PERSON.includes(env.CLAUDE_CODE_ENTRYPOINT) || !/^[\w-]+$/.test(sessionId))
    throw new Error(
      'nothing shows that the operator opened this session; let them run this command in a terminal',
    );
  const file = transcriptOf(sessionId, env, home);
  const hit =
    file &&
    readFileSync(file, 'utf8')
      .split('\n')
      .map((line) => typedMessage(line, sessionId))
      .find((message) => message?.text.includes(words));
  if (!hit)
    throw new Error('the quoted words are in no message that the operator typed in this session');
  // Quotes and backslashes would end the field on the plan.
  const quote = words.replace(/["\\]/g, "'").slice(0, 160);
  return `the operator ${hit.at}, message ${String(hit.id).slice(0, 8)}: ${quote}`;
}
