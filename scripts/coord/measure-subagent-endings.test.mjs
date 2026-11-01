// scripts/measure-subagent-endings.test.mjs (plan 3110)
//
// New FILE justification: name-pair of the genuinely new module `scripts/measure-subagent-endings.mjs`.
//
// Every case runs against INJECTED transcript text — no live transcript tree, no clock, no spawn.
// The classifier in the module under test was calibrated by hand-labelling real subagent returns;
// the cases below pin BOTH directions of that calibration, because every one of them was an actual
// misclassification at some point during that calibration:
//
//   - a report that discusses plans "waiting on" other plans is NOT a stall (false positive);
//   - "I've set a monitor to notify me… I'll confirm once that lands" IS a stall (false negative);
//   - "Still to do once the background pytest confirms clean: commit and push" IS a stall;
//   - a `status: completed` notification proves nothing, because the harness marks a stalled agent
//     completed — the signal is the shape of the final text.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {
  parseNotifications,
  taskKind,
  classifyEnding,
  classifyPromptBackgroundRule,
  summariseAgentTranscript,
  scanTranscript,
  joinAndClassify,
  crossTab,
  messageText,
  notificationTexts,
  classifyFiringAgentField,
  parseFiringLog,
  splitFirings,
  filterFiringsSince,
  defaultFiringLogPath,
} from './measure-subagent-endings.mjs';

const notif = ({
  id = 'a00d05f9857304655',
  tuid = 'toolu_1',
  status = 'completed',
  result = 'done',
  usage = true,
} = {}) =>
  [
    '<task-notification>',
    `<task-id>${id}</task-id>`,
    `<tool-use-id>${tuid}</tool-use-id>`,
    '<output-file>/tmp/x.output</output-file>',
    `<status>${status}</status>`,
    '<summary>Agent "X" finished</summary>',
    `<result>${result}</result>`,
    usage
      ? '<usage><subagent_tokens>81045</subagent_tokens><tool_uses>28</tool_uses><duration_ms>223275</duration_ms></usage>'
      : '',
    '</task-notification>',
  ].join('\n');

const line = (o) => JSON.stringify(o);

// ---------------------------------------------------------------------------
// parseNotifications / taskKind
// ---------------------------------------------------------------------------

test('parseNotifications pulls every field out of a notification block', () => {
  const [n] = parseNotifications(notif({ result: 'the report' }));
  assert.equal(n.taskId, 'a00d05f9857304655');
  assert.equal(n.toolUseId, 'toolu_1');
  assert.equal(n.status, 'completed');
  assert.equal(n.result, 'the report');
  assert.equal(n.subagentTokens, 81045);
  assert.equal(n.toolUses, 28);
  assert.equal(n.durationMs, 223275);
});

test('parseNotifications handles several blocks in one message and multi-line results', () => {
  const text = `chatter\n${notif({ tuid: 'toolu_1', result: 'line one\nline two' })}\nmore\n${notif({ tuid: 'toolu_2' })}`;
  const out = parseNotifications(text);
  assert.equal(out.length, 2);
  assert.equal(out[0].result, 'line one\nline two');
  assert.equal(out[1].toolUseId, 'toolu_2');
});

test('parseNotifications tolerates a missing usage block', () => {
  const [n] = parseNotifications(notif({ usage: false }));
  assert.equal(n.durationMs, 0);
});

test('taskKind separates agents from background bash and workflows', () => {
  // The same notification channel carries all three; counting a background Bash job as a subagent
  // ending would have inflated the population roughly threefold.
  assert.equal(taskKind('a00d05f9857304655'), 'agent');
  assert.equal(taskKind('bjr0brujd'), 'bash');
  assert.equal(taskKind('w9j9pl0zc'), 'workflow');
  assert.equal(taskKind(null), 'unknown');
});

// ---------------------------------------------------------------------------
// classifyEnding — the calibrated core
// ---------------------------------------------------------------------------

const STALLS = [
  [
    'Waiting for the background grading job (`baeiug2m4`) to complete before proceeding.',
    'waiting',
  ],
  [
    "I'll pause here and wait for the background push task to complete before continuing.",
    'ill-pause',
  ],
  [
    "Pausing here to let the background grade run finish — I'll pick back up automatically when the completion notification arrives.",
    'ill-resume-later',
  ],
  [
    'Standing by for the monitor notification that the full-corpus computation has finished.',
    'pausing',
  ],
  [
    "The agent has been resumed and is running the extraction script in the background. I'll be notified when it completes with the results.",
    'will-be-notified',
  ],
  [
    "I've set a monitor to notify me when it completes; I'll confirm and finalize the report once that lands.",
    'ill-resume-later',
  ],
  [
    'Still to do once the background pytest confirms clean: commit with the plan prefix and push.',
    'todo-handed-back',
  ],
  [
    "I'll stop issuing further calls now and wait for the background task notification to arrive before proceeding with the commit.",
    'before-continuing',
  ],
];

for (const [result, expectedSignal] of STALLS) {
  test(`classifyEnding: stall — ${expectedSignal} — ${result.slice(0, 42)}…`, () => {
    const c = classifyEnding({ status: 'completed', result });
    assert.equal(c.ending, 'stalled');
    assert.equal(c.signal, expectedSignal);
  });
}

test('classifyEnding does not trust status: a stalled agent is reported completed', () => {
  // The harness fires a notification when the agent stops with no live background children and
  // labels it `completed` regardless of whether the work finished. Keying on status yields 0%.
  const c = classifyEnding({
    status: 'completed',
    result: 'Waiting for the background push to finish before finalizing.',
  });
  assert.equal(c.ending, 'stalled');
});

test('classifyEnding: a long report that MENTIONS waiting is not a stall', () => {
  // Real false positive: a plan-board report ending on "plan 2115 is marked IN PROGRESS rather
  // than waiting-blocked". Report-shaped returns get a closing-sentence window, not a 600-char one.
  const body = Array.from(
    { length: 40 },
    (_, i) => `- finding ${i}: something about the board and its notification plumbing`,
  ).join('\n');
  const result = `${body}\n- Plan 2115 is doubly gated (waiting on 1055/1541) — worth confirming that is intentional.`;
  assert.equal(classifyEnding({ status: 'completed', result }).ending, 'clean');
});

test('classifyEnding: a word collision on "background" is not a stall', () => {
  const result =
    'The banner remains visually distinguishable via its `redSoft` background, so the regression is cosmetic.';
  assert.equal(classifyEnding({ status: 'completed', result }).ending, 'clean');
});

test('classifyEnding: a deferral with no async object is not a stall', () => {
  // "Orchestrator must record wiki dispositions, then resume" is an instruction to the caller,
  // not the agent parking itself on a background job.
  const result = 'Orchestrator must record wiki dispositions via wiki-commit.mjs, then resume.';
  assert.equal(classifyEnding({ status: 'completed', result }).ending, 'clean');
});

test('classifyEnding: a refusal is its own class, never a stall', () => {
  const c = classifyEnding({
    status: 'completed',
    result:
      "I'm unable to complete this task due to permission restrictions on the target directory.",
  });
  assert.equal(c.ending, 'refused');
});

test('classifyEnding: non-completed status is an error, and empty text is empty', () => {
  assert.equal(classifyEnding({ status: 'failed', result: 'boom' }).ending, 'error');
  assert.equal(classifyEnding({ status: 'completed', result: '' }).ending, 'empty');
});

test('classifyEnding: a structured report is clean and says why', () => {
  const result = ['# Findings', '- one', '- two', '- three', '- four', '- five', '- six'].join(
    '\n',
  );
  const c = classifyEnding({ status: 'completed', result });
  assert.equal(c.ending, 'clean');
  assert.equal(c.signal, 'report-shape');
});

// ---------------------------------------------------------------------------
// classifyPromptBackgroundRule — the orchestrator half of the rule conflict
// ---------------------------------------------------------------------------

test('classifyPromptBackgroundRule reads the four prompt stances', () => {
  assert.equal(
    classifyPromptBackgroundRule('work FOREGROUND ONLY — never use run_in_background').rule,
    'foreground-only',
  );
  assert.equal(
    classifyPromptBackgroundRule('push with run_in_background: true per the repo rule').rule,
    'background-mandated',
  );
  assert.equal(
    classifyPromptBackgroundRule('never background anything, except background the push').rule,
    'conflicting',
  );
  assert.equal(classifyPromptBackgroundRule('read the file and report').rule, 'unstated');
});

test('classifyPromptBackgroundRule flags push-touching and commit-before-report prompts', () => {
  const r = classifyPromptBackgroundRule(
    'Commit your work before you report back, and git push the branch.',
  );
  assert.equal(r.mentionsPush, true);
  assert.equal(r.commitLast, true);
  assert.equal(
    classifyPromptBackgroundRule('commit WIP and leave the working tree clean').commitLast,
    true,
  );
  assert.equal(classifyPromptBackgroundRule('just read some files').commitLast, false);
});

// ---------------------------------------------------------------------------
// summariseAgentTranscript
// ---------------------------------------------------------------------------

test('summariseAgentTranscript counts background children, edits, commits and pushes', () => {
  const t = [
    line({ message: { role: 'assistant', content: [{ type: 'text', text: 'starting' }] } }),
    line({
      message: {
        role: 'assistant',
        content: [{ type: 'tool_use', name: 'Edit', input: { file_path: 'a.mjs' } }],
      },
    }),
    line({
      message: {
        role: 'assistant',
        content: [{ type: 'tool_use', name: 'Bash', input: { command: 'git commit -m x' } }],
      },
    }),
    line({
      message: {
        role: 'assistant',
        content: [
          {
            type: 'tool_use',
            name: 'Bash',
            input: { command: 'git push origin b', run_in_background: true },
          },
        ],
      },
    }),
    line({
      message: { role: 'assistant', content: [{ type: 'text', text: 'waiting on the push' }] },
    }),
  ].join('\n');
  const s = summariseAgentTranscript(t);
  assert.equal(s.edits, 1);
  assert.equal(s.gitCommits, 1);
  assert.equal(s.gitPushes, 1);
  assert.equal(s.backgroundedPush, 1);
  assert.equal(s.backgroundedBash, 1);
  assert.equal(s.lastAssistantText, 'waiting on the push');
});

test('summariseAgentTranscript counts a nested background Agent as a background child', () => {
  // Calibration case: "the review fork is running in the background; I'll continue once it
  // returns" — an agent parked on a SUB-agent, with no backgrounded Bash anywhere.
  const t = [
    line({
      message: {
        role: 'assistant',
        content: [{ type: 'tool_use', name: 'Agent', input: { prompt: 'review' } }],
      },
    }),
    line({
      message: {
        role: 'assistant',
        content: [
          {
            type: 'text',
            text: "the review fork is running in the background; I'll continue once it returns",
          },
        ],
      },
    }),
  ].join('\n');
  const s = summariseAgentTranscript(t);
  assert.equal(s.backgroundedAgents, 1);
  assert.equal(s.backgroundedBash, 0);
});

test('summariseAgentTranscript treats an explicitly foreground Agent call as not backgrounded', () => {
  const t = line({
    message: {
      role: 'assistant',
      content: [{ type: 'tool_use', name: 'Agent', input: { run_in_background: false } }],
    },
  });
  assert.equal(summariseAgentTranscript(t).backgroundedAgents, 0);
});

test('summariseAgentTranscript survives malformed lines', () => {
  const s = summariseAgentTranscript(
    'not json\n\n' +
      line({ message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } }),
  );
  assert.equal(s.lastAssistantText, 'ok');
});

// ---------------------------------------------------------------------------
// scanTranscript / joinAndClassify
// ---------------------------------------------------------------------------

test('scanTranscript picks up a dispatch, its async link and its notification', () => {
  const t = [
    line({
      timestamp: '2026-08-11T10:00:00Z',
      message: {
        role: 'assistant',
        content: [
          {
            type: 'tool_use',
            id: 'toolu_1',
            name: 'Agent',
            input: {
              subagent_type: 'general-purpose',
              model: 'sonnet',
              run_in_background: true,
              prompt: 'do a thing',
              description: 'thing',
            },
          },
        ],
      },
    }),
    line({
      timestamp: '2026-08-11T10:00:01Z',
      toolUseResult: {
        isAsync: true,
        status: 'async_launched',
        agentId: 'a00d05f9857304655',
        outputFile: 'x',
      },
      message: {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'toolu_1',
            content: [{ type: 'text', text: 'launched' }],
          },
        ],
      },
    }),
    line({
      timestamp: '2026-08-11T10:20:00Z',
      message: {
        role: 'user',
        content: [
          {
            type: 'text',
            text: notif({ result: 'Waiting for the background push to finish before finalizing.' }),
          },
        ],
      },
    }),
  ].join('\n');
  const { dispatches, endings } = scanTranscript(t, { project: 'p', sessionFile: 's' });
  assert.equal(dispatches.filter((d) => d.tool === 'Agent').length, 1);
  assert.equal(dispatches.filter((d) => d.launchedAsync).length, 1);
  assert.equal(endings.length, 1);
  assert.equal(endings[0].mode, 'async');

  const [row] = joinAndClassify(dispatches, endings);
  assert.equal(row.dispatchMode, 'async');
  assert.equal(row.ending, 'stalled');
  assert.equal(row.agentType, 'general-purpose');
});

test('scanTranscript reads a sync agent result and classifies it', () => {
  const t = line({
    timestamp: '2026-08-11T10:00:00Z',
    toolUseResult: {
      agentType: 'general-purpose',
      status: 'completed',
      totalDurationMs: 5000,
      totalToolUseCount: 3,
      totalTokens: 10,
      agentId: 'a1',
      content: [{ type: 'text', text: 'here is the finished report with everything in it' }],
    },
    message: {
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: 'toolu_9', content: [{ type: 'text', text: 'x' }] },
      ],
    },
  });
  const { endings } = scanTranscript(t, {});
  assert.equal(endings.length, 1);
  assert.equal(endings[0].mode, 'sync');
});

test('scanTranscript ignores background-Bash and Workflow notifications', () => {
  const t = line({
    message: {
      role: 'user',
      content: [
        { type: 'text', text: notif({ id: 'bjr0brujd' }) + '\n' + notif({ id: 'w9j9pl0zc' }) },
      ],
    },
  });
  assert.equal(scanTranscript(t, {}).endings.length, 0);
});

test('joinAndClassify: the LAST notification is the ending, earlier ones are counted as resumes', () => {
  const dispatches = [{ toolUseId: 'toolu_1', tool: 'Agent', recordsAfter: 500 }];
  const endings = [
    {
      toolUseId: 'toolu_1',
      ts: '2026-08-11T10:00:00Z',
      mode: 'async',
      status: 'completed',
      result: 'Waiting for the background push to finish before finalizing.',
    },
    {
      toolUseId: 'toolu_1',
      ts: '2026-08-11T11:00:00Z',
      mode: 'async',
      status: 'completed',
      result: ['# Report', '- a', '- b', '- c', '- d', '- e', '- f'].join('\n'),
    },
  ];
  const [row] = joinAndClassify(dispatches, endings);
  assert.equal(row.ending, 'clean');
  assert.equal(row.notifications, 2);
  assert.equal(row.intermediateStalls, 1);
});

test('joinAndClassify separates in-flight-at-session-end from an ending that never came', () => {
  const [inFlight] = joinAndClassify([{ toolUseId: 'a', tool: 'Agent', recordsAfter: 3 }], []);
  assert.equal(inFlight.ending, 'in-flight-at-session-end');
  const [lost] = joinAndClassify([{ toolUseId: 'b', tool: 'Agent', recordsAfter: 900 }], []);
  assert.equal(lost.ending, 'ending-never-recorded');
});

test('joinAndClassify derives the mode from the result record, not the requested flag', () => {
  // run_in_background is omitted far more often than it is set, and a `name:` input turns the
  // same call into a long-lived teammate. Trusting the flag mislabels most of the population.
  const rows = joinAndClassify(
    [
      { toolUseId: 't1', tool: 'Agent', recordsAfter: 1 },
      { toolUseId: 't1', link: true, spawnedTeammate: true },
      { toolUseId: 't2', tool: 'Agent', recordsAfter: 1 },
    ],
    [],
  );
  assert.equal(rows.find((r) => r.toolUseId === 't1').dispatchMode, 'teammate');
  assert.equal(rows.find((r) => r.toolUseId === 't2').dispatchMode, 'sync');
});

test('crossTab tallies endings per key', () => {
  const t = crossTab(
    [
      { ending: 'stalled', k: 'yes' },
      { ending: 'clean', k: 'yes' },
      { ending: 'clean', k: 'no' },
    ],
    (r) => r.k,
  );
  assert.equal(t.get('yes').total, 2);
  assert.equal(t.get('yes').stalled, 1);
  assert.equal(t.get('no').clean, 1);
});

// ---------------------------------------------------------------------------
// notificationTexts — the shipped measurement bug the first review round caught
// ---------------------------------------------------------------------------

test('notificationTexts finds notifications in records that have no message at all', () => {
  // 317 agent endings in the real corpus existed ONLY in these record types. Reading
  // `message.content` alone silently dropped them from the census.
  const queueOp = {
    type: 'queue-operation',
    operation: 'add',
    content: notif({ tuid: 'toolu_q' }),
  };
  const attachment = { type: 'attachment', attachment: { prompt: notif({ tuid: 'toolu_a' }) } };
  assert.equal(notificationTexts(queueOp).length, 1);
  assert.equal(notificationTexts(attachment).length, 1);
  assert.equal(parseNotifications(notificationTexts(queueOp)[0])[0].toolUseId, 'toolu_q');
});

test('notificationTexts returns each distinct payload once, however deeply nested', () => {
  const same = notif({ tuid: 'toolu_1' });
  const rec = { a: same, b: { c: [same, notif({ tuid: 'toolu_2' })] } };
  assert.equal(notificationTexts(rec).length, 2);
});

test('notificationTexts is empty for a record with no notification', () => {
  assert.deepEqual(notificationTexts({ type: 'user', message: { content: 'hello' } }), []);
});

test('scanTranscript reads an ending out of a queue-operation record', () => {
  const t = JSON.stringify({
    type: 'queue-operation',
    timestamp: '2026-08-11T10:00:00Z',
    content: notif({
      tuid: 'toolu_1',
      result: 'Waiting for the background push to finish before finalizing.',
    }),
  });
  const { endings } = scanTranscript(t, {});
  assert.equal(endings.length, 1);
  assert.equal(endings[0].toolUseId, 'toolu_1');
});

test('joinAndClassify counts the triplicated copies of one notification as ONE ending', () => {
  // The same payload lands in message content, the queue-operation copy and the attachment copy.
  // Counting them as three would fabricate "resumed twice" for every async agent in the corpus.
  const dup = (ts) => ({
    toolUseId: 't',
    ts,
    mode: 'async',
    status: 'completed',
    result: 'the same closing text',
  });
  const [row] = joinAndClassify(
    [{ toolUseId: 't', tool: 'Agent', recordsAfter: 500 }],
    [dup('2026-08-11T10:00:00Z'), dup('2026-08-11T10:00:00Z'), dup('2026-08-11T10:00:01Z')],
  );
  assert.equal(row.notifications, 1);
});

test('joinAndClassify still keeps a genuine re-notification with different text', () => {
  const [row] = joinAndClassify(
    [{ toolUseId: 't', tool: 'Agent', recordsAfter: 500 }],
    [
      {
        toolUseId: 't',
        ts: '2026-08-11T10:00:00Z',
        status: 'completed',
        result: 'Waiting for the background push before finalizing.',
      },
      {
        toolUseId: 't',
        ts: '2026-08-11T11:00:00Z',
        status: 'completed',
        result: 'done, here is the answer',
      },
    ],
  );
  assert.equal(row.notifications, 2);
  assert.equal(row.intermediateStalls, 1);
});

test('classifyEnding: a refusal written as a structured note is still refused', () => {
  // Was a real miss: the refusal branch required !looksLikeReport, so a bulleted permission
  // denial fell through to `clean` and read as a successful run.
  const result = [
    '# Result',
    '',
    "I'm unable to complete this task due to permission restrictions.",
    '- tried A',
    '- tried B',
    '- tried C',
    '- tried D',
    '- tried E',
  ].join('\n');
  assert.equal(classifyEnding({ status: 'completed', result }).ending, 'refused');
});

test('classifyEnding: the async-object matcher accepts "backgrounded" and "async" wording', () => {
  assert.equal(
    classifyEnding({ status: 'completed', result: "I'll wait for the backgrounded job to finish." })
      .ending,
    'stalled',
  );
  assert.equal(
    classifyEnding({ status: 'completed', result: "I'll wait for the async call to return." })
      .ending,
    'stalled',
  );
});

test('messageText flattens string and block content, ignoring non-text blocks', () => {
  assert.equal(messageText({ content: 'plain' }), 'plain');
  assert.equal(
    messageText({
      content: [
        { type: 'text', text: 'a' },
        { type: 'tool_use', name: 'Bash' },
        { type: 'text', text: 'b' },
      ],
    }),
    'a\n\nb',
  );
  assert.equal(messageText(null), '');
});

// ---------------------------------------------------------------------------
// classifyFiringAgentField / parseFiringLog / splitFirings (plan 3849, gap 1b)
//
// The guard's firing log line shape (scripts/hooks/subagent-backgrounding-guard.mjs's
// `logFiring`, do-not-touch — read here, never edited): `<ISO timestamp> <patternKey>
// <agentType-or-name-or-dash>`. These pin the teammate-vs-plain-vs-workflow split read
// from that TEXT — never against the real `~/.claude` tree, always injected.
// ---------------------------------------------------------------------------

test('classifyFiringAgentField: a built-in agent type is "plain"', () => {
  assert.equal(classifyFiringAgentField('general-purpose'), 'plain');
});

test('classifyFiringAgentField: the "-" placeholder is its own bucket, not a teammate', () => {
  assert.equal(classifyFiringAgentField('-'), 'dash');
  assert.equal(classifyFiringAgentField(''), 'dash');
  assert.equal(classifyFiringAgentField(undefined), 'dash');
});

test('classifyFiringAgentField: the Workflow-subagent shape is its own bucket', () => {
  assert.equal(classifyFiringAgentField('workflow'), 'workflow');
  assert.equal(classifyFiringAgentField('workflow-subagent'), 'workflow');
});

test('classifyFiringAgentField: anything else is a named teammate', () => {
  assert.equal(classifyFiringAgentField('vm'), 'teammate');
  assert.equal(classifyFiringAgentField('fable-alpha'), 'teammate');
});

test("parseFiringLog parses the guard's own line shape", () => {
  const text = '2026-08-12T10:20:30.000Z background-shell general-purpose\n';
  const [row] = parseFiringLog(text);
  assert.equal(row.ts, '2026-08-12T10:20:30.000Z');
  assert.equal(row.patternKey, 'background-shell');
  assert.equal(row.agentField, 'general-purpose');
  assert.equal(row.kind, 'plain');
});

test('parseFiringLog tolerates blank lines and malformed lines without throwing', () => {
  const text = [
    '2026-08-12T10:20:30.000Z background-shell general-purpose',
    '',
    '   ',
    'not a real log line',
    '2026-08-12T10:20:31.000Z',
    '2026-08-12T10:20:32.000Z monitor-wait -',
  ].join('\n');
  const rows = parseFiringLog(text);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].patternKey, 'background-shell');
  assert.equal(rows[1].patternKey, 'monitor-wait');
  assert.equal(rows[1].kind, 'dash');
});

test('parseFiringLog on an empty log returns no rows', () => {
  assert.deepEqual(parseFiringLog(''), []);
  assert.deepEqual(parseFiringLog('\n\n  \n'), []);
});

test('splitFirings tallies the teammate/plain/workflow/dash split and per-pattern-key counts', () => {
  const text = [
    '2026-08-12T10:00:00.000Z nested-bg-agent vm',
    '2026-08-12T10:01:00.000Z nested-bg-agent fable-alpha',
    '2026-08-12T10:02:00.000Z nested-bg-agent general-purpose',
    '2026-08-12T10:03:00.000Z background-shell general-purpose',
    '2026-08-12T10:04:00.000Z monitor-wait workflow',
    '2026-08-12T10:05:00.000Z monitor-wait -',
  ].join('\n');
  const summary = splitFirings(parseFiringLog(text));
  assert.equal(summary.total, 6);
  assert.equal(summary.teammate, 2);
  assert.equal(summary.plain, 2);
  assert.equal(summary.workflow, 1);
  assert.equal(summary.dash, 1);
  assert.deepEqual(summary.byKey, {
    'nested-bg-agent': 3,
    'background-shell': 1,
    'monitor-wait': 2,
  });
});

test('splitFirings on an empty row set reports zeroes, not a crash', () => {
  const summary = splitFirings([]);
  assert.equal(summary.total, 0);
  assert.equal(summary.teammate, 0);
  assert.equal(summary.plain, 0);
  assert.equal(summary.workflow, 0);
  assert.equal(summary.dash, 0);
  assert.deepEqual(summary.byKey, {});
});

// --------------------------------------------------------------------------
// Review round 1 (plan 3849) — four defects the gpt-review fan-out found in the
// firing-log split above. Each case below FAILED before its fix.
// --------------------------------------------------------------------------

test('classifyFiringAgentField: every stock agent type is plain, not a teammate', () => {
  // 16-finding review cluster: seeding the allowlist with `general-purpose` alone
  // counted the harness's OTHER stock types as named teammates, inflating exactly the
  // teammate number this split exists to report honestly.
  for (const t of [
    'general-purpose',
    'Explore',
    'Plan',
    'claude',
    'claude-code-guide',
    'statusline-setup',
    // `fork` is a stock type too — the Agent tool's own schema calls it out by name
    // ("Ignored for subagent_type: 'fork' — forks always inherit the parent model").
    'fork',
  ]) {
    assert.equal(classifyFiringAgentField(t), 'plain', `${t} should be plain`);
  }
  assert.equal(classifyFiringAgentField('vm'), 'teammate');
});

test('classifyFiringAgentField: a teammate NAMED "workflow-…" is not a Workflow subagent', () => {
  // Round 2: the bucket keyed on a broad `/^workflow\b/i` prefix, so any teammate whose
  // chosen name began with "workflow" was silently moved out of the teammate count — the
  // one number this whole split exists to report. Exact literals only.
  assert.equal(classifyFiringAgentField('workflow-alpha'), 'teammate');
  assert.equal(classifyFiringAgentField('workflow-runner'), 'teammate');
  assert.equal(classifyFiringAgentField('workflow'), 'workflow');
  // Round 3: the literals match case-SENSITIVELY, the same way the stock-type roster
  // does. A case-folding step here would have made `WORKFLOW` a Workflow subagent while
  // `EXPLORE` stayed a teammate — two adjacent buckets disagreeing about case.
  assert.equal(classifyFiringAgentField('WORKFLOW'), 'teammate');
  assert.equal(classifyFiringAgentField('Workflow-Subagent'), 'teammate');
});

test('parseFiringLog rejects a well-shaped timestamp that is not a real date', () => {
  // Round 2: the shape regex alone admitted month 13 / day 45 / hour 99, none of which
  // `Date.toISOString()` can emit.
  const rows = parseFiringLog(
    [
      '2026-13-45T99:99:99.999Z nested-bg-agent alice',
      '2026-02-30T00:00:00.000Z nested-bg-agent alice',
      '2026-08-12T10:00:00.000Z nested-bg-agent alice',
    ].join('\n'),
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0].ts, '2026-08-12T10:00:00.000Z');
});

test('parseFiringLog rejects a timestamp that is not the writer’s ISO shape', () => {
  // `Date.parse` accepts far more than `toISOString()` ever writes, so a prose line
  // whose first word happened to be date-ish was admitted as a real firing.
  const text = [
    'March 3, 2026 nested-bg-agent alice',
    '2026-08-12 nested-bg-agent alice',
    '2026-08-12T10:00:00.000Z nested-bg-agent alice',
  ].join('\n');
  const rows = parseFiringLog(text);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].ts, '2026-08-12T10:00:00.000Z');
});

test('filterFiringsSince scopes firing rows to the same window as the census', () => {
  // The census honours --since; the firing tally did not, so one summary reported two
  // different windows side by side — the very denominator confusion this plan exists
  // to prevent.
  const rows = parseFiringLog(
    [
      '2026-08-01T10:00:00.000Z nested-bg-agent alice',
      '2026-09-05T10:00:00.000Z nested-bg-agent general-purpose',
    ].join('\n'),
  );
  assert.equal(filterFiringsSince(rows, null).length, 2);
  const scoped = filterFiringsSince(rows, '2026-09-01');
  assert.equal(scoped.length, 1);
  assert.equal(scoped[0].agentField, 'general-purpose');
});

test('defaultFiringLogPath honours the guard’s own env override', () => {
  // The guard reads SUBAGENT_BACKGROUNDING_GUARD_LOG before its homedir default; a
  // replica that ignored it read a different file than the one being written.
  const injected = path.join('some', 'injected', 'firings.log'); // platform-assert-ok: built with path.join, no POSIX shape asserted
  assert.equal(defaultFiringLogPath({ SUBAGENT_BACKGROUNDING_GUARD_LOG: injected }), injected);
  const fallback = defaultFiringLogPath({});
  assert.equal(path.basename(fallback), 'subagent-backgrounding-guard-firings.log');
});
