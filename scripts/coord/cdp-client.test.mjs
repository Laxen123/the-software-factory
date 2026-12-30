// scripts/cdp-client.test.mjs — regression test for the plan-2159 Ship 0 TDZ fix.
//
// `withPage`'s contract (see the module header) is "never throws" — a bad/missing wsUrl must
// resolve `fallback`, not reject. Before the fix, the `catch` around `new WebSocket(wsUrl)` called
// `finish(fallback)`, which does `clearTimeout(timer)` — but `timer` was declared with `const`
// AFTER the try/catch, so that read hit the TDZ and threw "Cannot access 'timer' before
// initialization" instead of ever reaching `resolve(fallback)`. Stubbing `WebSocket` to throw in
// its constructor reproduces exactly that path without a live CDP endpoint.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  adoptLaunchedProfile,
  composerOuterTimeoutMs,
  fetchSessionEvents,
  findSendControl,
  openTabInProfile,
  PORT,
  sendComposerText,
  SPARE_TABS,
  spareTabUrl,
  sendControlEnabled,
  sessionIdFromUrl,
  withPage,
} from './cdp-client.mjs';

// plan 3451 review (findings 1/2/20) RETIRED the source-text coupling test that used to live
// here, along with the `extractNumericConst` helper that fed it. Both existed because
// wake-stalls.mjs held a HARDCODED `THROWAWAY_OUTER_TIMEOUT_MS = 80000` ceiling that could drift
// out of step with this module's derived default — so a test grepped that constant out of the
// other file's source TEXT and asserted a margin under it. That drift is now structurally
// impossible: `sendFromThrowawayTarget` derives its outer budget from this module's own exported
// `composerOuterTimeoutMs(...)` and adds its NAMED setup-poll budgets on top, so the ceiling
// cannot fall below the thing it must exceed. The surviving invariant is pinned where it belongs,
// on the caller's side, against the real imported helper and constants rather than a regex over
// source text — see wake-stalls.test.mjs, "the outer timeout derives from composerOuterTimeoutMs
// plus its own named setup-poll budgets".

function withThrowingWebSocket(run) {
  const original = globalThis.WebSocket;
  globalThis.WebSocket = class {
    constructor() {
      throw new Error('bad wsUrl');
    }
  };
  return run().finally(() => {
    globalThis.WebSocket = original;
  });
}

test('withPage: a WebSocket constructor throw resolves the fallback, never rejects', async () => {
  await withThrowingWebSocket(async () => {
    const result = await withPage('ws://bad', () => Promise.resolve('unreached'), {
      fallback: 'FALLBACK',
    });
    assert.equal(result, 'FALLBACK');
  });
});

test('withPage: a bad wsUrl with no explicit fallback resolves null, not a throw', async () => {
  await withThrowingWebSocket(async () => {
    const result = await withPage('ws://bad', () => Promise.resolve('unreached'));
    assert.equal(result, null);
  });
});

function withMockCdp(
  {
    afterEnter,
    afterClick,
    initialTurnCount = 4,
    initialTurnQueryAvailable = true,
    // The text-inserted precheck (`return n?n.textContent:null`) reads the composer right after
    // `Input.insertText` — before any Enter/click phase transition. Defaulting this to 'wake text'
    // keeps every pre-existing test (which all send that literal string) byte-identical; a test
    // that needs to simulate a composer NOT actually holding the intended text overrides it.
    insertedText = 'wake text',
    // Simulates the click-attempt eval itself coming back unreadable (a CDP/protocol-level
    // failure, `evaluate()`'s exceptionDetails path) - genuinely unknown whether the click ever
    // ran, as opposed to the button legitimately returning `false` (no button / disabled).
    clickEvalUnreadable = false,
    // plan 3451: the page's own `location.href`, read by `sendComposerText` to derive a session id
    // when it is called with a null `url` (every pre-existing test in this file). Left undefined by
    // default so those tests keep deriving NO session id at all — the event-log tier stays
    // 'unavailable' for them without touching a single other assertion (see the stage-suffix
    // updates throughout this file).
    locationHref,
    // plan 3451: `fetchSessionEvents` reads off `/v1/code/sessions/<id>/events?...`, returning the
    // RAW rows array (see that function's doc comment for the measured shape — `event_id` /
    // `sequence_num` / `event_type` / `payload.message.content`). Either a fixed rows array (or
    // `null`, simulating a failed read) returned for EVERY call, or a function of the 0-based call
    // index (the first call is always the pre-Enter `beforeRows` baseline capture; later calls are
    // the post-settle confirmation poll) for a test that needs the value to change across the send.
    eventLog,
    // plan 3451 review round 3 (F1/F6): unlike `eventLog` above, which hands the mock's CANNED
    // value straight back as the `Runtime.evaluate` result (never running the real page-side
    // expression at all), `eventLogRaw` EXECUTES the actual expression `fetchLeanUserEvents`/
    // `fetchSessionEvents` built (via `new Function('fetch', ...)`, the same technique the
    // pre-existing `fetchSessionEvents` F3 tests already use below) against a stub `fetch` whose
    // response body is `{ data: <this value> }`. This is the ONLY way to exercise the real
    // page-side `??null` projection and the real `t(...)` text-extraction fallback — the exact
    // logic round 2's own coercion bug lived in, and which the canned `eventLog` path bypasses
    // entirely (that gap is WHY round 2's own test suite passed while the real fix did not work).
    // A function receives the 0-based call index, same convention as `eventLog`; `null` simulates
    // the whole read failing (the stub `fetch` rejects) rather than a malformed body.
    eventLogRaw,
    // plan 3451 review round 3 (F6): like `eventLogRaw`, but the value IS the raw HTTP JSON body
    // (not wrapped in `{ data: ... }`) — for a test that needs to simulate a malformed ENVELOPE
    // (no `data` field at all, `data` not an array) through the real expression rather than a
    // valid rows array.
    eventLogBody,
    // plan 3451 (F3 test only): after the event-log call at THIS 0-based index resolves, also
    // schedule `ws.onclose()` — reproducing "the transport reported closed sometime after a
    // verdict was already reached" without hand-counting microtask ticks. See that test's own
    // comment for how the delay is chosen.
    closeAfterEventLogCall,
    closeAfterEventLogDelayFn,
    // plan 3451 (F4 test only): the pre-Enter `readSendState()` read (phase 'typing') fails
    // (resolves null, mirroring a genuine CDP/protocol failure) this many times before succeeding —
    // proving a bounded retry, not accepting the first failure, keeps the turn counter usable.
    initialReadFailures = 0,
    // plan 5202: what the composer already holds BEFORE the send (a draft claude.ai kept from an
    // earlier failed send). The mock models it faithfully: a clear empties it, an insert APPENDS.
    leftoverDraft = '',
    // plan 5202: is the send control enabled? A boolean, or a function of the 0-based poll index.
    sendEnabled = true,
    // plan 5202: the composer-draft read fails (null) this many times first; Infinity = never readable.
    draftReadFailures = 0,
    // plan 5202: the page reports no composer at all ({found:false}), distinct from a failed read.
    composerAbsent = false,
    // plan 5202: the page reports no composer for this many reads (after any failures), then finds it.
    composerAbsentReads = 0,
  },
  run,
) {
  // ROUND 4 FIX (finding 7804af): the harness accepts THREE event-log fixture modes — `eventLog`,
  // `eventLogRaw`, `eventLogBody` — and, before this fix, silently preferred `eventLogRaw`/
  // `eventLogBody` over `eventLog` whenever more than one was supplied (see the `if (eventLogRaw
  // !== undefined || eventLogBody !== undefined)` branch below). A test that sets two of these by
  // mistake (a copy-paste from another test, or a rebase leaving both) then silently runs against a
  // fixture it never intended and asserts against a verdict it isn't actually exercising — the
  // wrong bug goes unnoticed. This is a test-harness guard, so it must fail LOUDLY at setup, not
  // quietly pick a winner and let the run proceed.
  const suppliedEventLogModes = ['eventLog', 'eventLogRaw', 'eventLogBody'].filter(
    (name) => ({ eventLog, eventLogRaw, eventLogBody })[name] !== undefined,
  );
  if (suppliedEventLogModes.length > 1) {
    throw new Error(
      `withMockCdp: conflicting event-log fixture options supplied together: ${suppliedEventLogModes.join(', ')}. Set exactly one of eventLog / eventLogRaw / eventLogBody.`,
    );
  }
  const original = globalThis.WebSocket;
  const calls = [];
  let phase = 'typing';
  let enterReads = 0;
  let typingReads = 0;
  let eventLogCalls = 0;
  let draft = leftoverDraft;
  let sendControlReads = 0;
  let draftReads = 0;
  globalThis.WebSocket = class {
    constructor() {
      queueMicrotask(() => this.onopen?.());
    }

    send(raw) {
      const message = JSON.parse(raw);
      calls.push(message);
      let result = {};
      if (message.method === 'Runtime.evaluate') {
        const expression = message.params.expression;
        let value;
        if (expression.includes('/*composer-draft*/')) {
          draftReads += 1;
          value =
            draftReads <= draftReadFailures
              ? null
              : composerAbsent || draftReads - draftReadFailures <= composerAbsentReads
                ? { found: false }
                : { found: true, text: draft };
        } else if (expression.includes('/*composer-clear*/')) {
          draft = '';
          value = true;
        } else if (expression.includes('/*send-control*/')) {
          const idx = sendControlReads;
          sendControlReads += 1;
          const enabled = typeof sendEnabled === 'function' ? sendEnabled(idx) : sendEnabled;
          // `null` = the page read itself failed; `'absent'` = no button matched any selector.
          if (enabled === null) value = null;
          else if (enabled === 'absent') value = { found: false, enabled: true };
          else value = { found: true, enabled };
        } else if (expression.includes('n.focus()')) value = true;
        // The precheck reads innerText (textContent destroys ProseMirror's block boundaries — see
        // normalizeComposerText's header for the measured read-backs), so the mock answers the
        // innerText read with whatever the test says the composer ended up holding.
        else if (expression.includes('return n?n.innerText:null')) {
          // The post-insert read-back: leftover draft (if any) plus the inserted text, like the
          // real composer, unless a test pins `insertedText` explicitly.
          value = insertedText;
        } else if (expression.startsWith('document.querySelectorAll')) value = initialTurnCount;
        // plan 3451: `sendComposerText` derives a session id off `location.href` whenever it is
        // called with a null `url` — exactly what every test in this file does.
        else if (expression === 'location.href') {
          value = typeof locationHref === 'string' ? locationHref : null;
        }
        // plan 3451: `fetchSessionEvents`'s same-origin events fetch. Matched on a substring
        // unique to that helper's expression — it never overlaps `composerText`/`button.click()`.
        else if (expression.includes('/events?limit=')) {
          const callIndex = eventLogCalls;
          eventLogCalls += 1;
          const respond = (v) => {
            const result = { result: { value: v } };
            queueMicrotask(() =>
              this.onmessage?.({ data: JSON.stringify({ id: message.id, result }) }),
            );
            if (closeAfterEventLogCall === callIndex) {
              const fire = () => this.onclose?.();
              typeof closeAfterEventLogDelayFn === 'function'
                ? closeAfterEventLogDelayFn(fire)
                : fire();
            }
          };
          if (eventLogRaw !== undefined || eventLogBody !== undefined) {
            const usingBody = eventLogBody !== undefined;
            const source = usingBody ? eventLogBody : eventLogRaw;
            const payload = typeof source === 'function' ? source(callIndex) : source;
            // plan 3451 round 5 (CONFIRM_EVENTS_LIMIT regression test): the real endpoint pages
            // over events of EVERY type and stops at the requested `limit` — before this fix, this
            // stub ignored `limit` entirely and always handed back the WHOLE `payload` array, so a
            // narrow read and a wide read of the same fixture were indistinguishable here. Slicing
            // to the limit actually requested (parsed straight off the URL the page-side expression
            // fetches, same as the real endpoint would apply it) makes the stub faithful enough to
            // prove a wide read sees a row a narrow read would have missed. Only the `eventLogRaw`
            // array shape is sliced: `eventLogBody` deliberately simulates a malformed, non-array
            // envelope, where "first n rows" has no meaning. Behavior-preserving for every
            // pre-existing test in this file — their fixture arrays are all far smaller than any
            // limit in play (20 or 200), so the slice is a no-op for them.
            const sliceToLimit = (url) => {
              if (usingBody || !Array.isArray(payload)) return payload;
              const m = /[?&]limit=(\d+)/.exec(String(url));
              return m ? payload.slice(0, Number(m[1])) : payload;
            };
            const stubFetch =
              payload === null
                ? async () => {
                    throw new Error('simulated network failure');
                  }
                : async (url) => ({
                    ok: true,
                    json: async () => {
                      const sliced = sliceToLimit(url);
                      return usingBody ? sliced : { data: sliced };
                    },
                  });
            const fn = new Function('fetch', `return (${expression});`);
            fn(stubFetch).then(respond);
            return;
          }
          const v = typeof eventLog === 'function' ? eventLog(callIndex) : eventLog;
          respond(v === undefined ? null : v);
          return;
        } else if (expression.includes('button.click()')) {
          if (clickEvalUnreadable) {
            result = { exceptionDetails: { text: 'simulated CDP protocol failure' } };
            queueMicrotask(() =>
              this.onmessage?.({ data: JSON.stringify({ id: message.id, result }) }),
            );
            return;
          }
          phase = 'clicked';
          value = true;
        } else if (expression.includes('composerText')) {
          if (phase === 'typing') {
            typingReads += 1;
            if (typingReads <= initialReadFailures) {
              // Simulates a genuine CDP/protocol failure on the pre-Enter state read (F4, plan
              // 3451) — `evaluate()` returns null on such a failure, indistinguishable here from a
              // legitimate `result.value === null`.
              value = null;
              result = { result: { value } };
              queueMicrotask(() =>
                this.onmessage?.({ data: JSON.stringify({ id: message.id, result }) }),
              );
              return;
            }
            const document = {
              querySelector: () => ({ textContent: 'wake text' }),
              querySelectorAll: () => {
                if (!initialTurnQueryAvailable) throw new Error('selector API unavailable');
                return { length: initialTurnCount };
              },
            };
            try {
              value = new Function('document', `return ${expression}`)(document);
            } catch {
              value = null;
            }
          } else if (phase === 'clicked') {
            value = typeof afterClick === 'function' ? afterClick() : afterClick;
          } else {
            enterReads += 1;
            value = typeof afterEnter === 'function' ? afterEnter(enterReads) : afterEnter;
          }
        }
        result = { result: { value } };
      } else if (message.method === 'Input.insertText') {
        draft += message.params.text;
      } else if (message.method === 'Input.dispatchKeyEvent' && message.params.type === 'keyUp') {
        phase = 'entered';
      }
      queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ id: message.id, result }) }));
    }

    close() {}
  };
  return run(calls).finally(() => {
    globalThis.WebSocket = original;
  });
}

test('sendComposerText: implements the closed six-row send verdict table', async () => {
  for (const {
    name,
    initialTurnQueryAvailable = true,
    initialTurnCount,
    afterEnter,
    afterClick,
    expected,
    ok,
    clicked,
  } of [
    {
      // plan 3451: no `locationHref` is mocked in this loop, so no session id is ever derivable and
      // the event-log tier stays 'unavailable' throughout — the DOM-only stage names below are the
      // suffixed ones the module now reports whenever that tier cannot be reached.
      name: 'available + increased + populated => sent (event log unavailable)',
      afterEnter: { composerText: 'wake text', turnCount: 5, turnCountAvailable: true },
      afterClick: null,
      expected: 'sent-event-log-unavailable',
      ok: true,
      clicked: false,
    },
    {
      name: 'available + unchanged + populated => still-in-composer',
      afterEnter: { composerText: 'wake text', turnCount: 4, turnCountAvailable: true },
      afterClick: { composerText: 'wake text', turnCount: 4, turnCountAvailable: true },
      expected: 'still-in-composer',
      ok: false,
      clicked: true,
    },
    {
      name: 'available + unchanged + cleared => cleared-no-turn',
      afterEnter: { composerText: 'wake text', turnCount: 4, turnCountAvailable: true },
      afterClick: { composerText: '', turnCount: 4, turnCountAvailable: true },
      expected: 'cleared-no-turn',
      ok: false,
      clicked: true,
    },
    {
      name: 'unavailable + populated => still-in-composer',
      initialTurnQueryAvailable: false,
      afterEnter: { composerText: 'wake text', turnCount: 0, turnCountAvailable: false },
      afterClick: { composerText: 'wake text', turnCount: 0, turnCountAvailable: false },
      expected: 'still-in-composer',
      ok: false,
      clicked: true,
    },
    {
      // The counter never ran at all, so it cannot contradict the composer: cleared means sent.
      name: 'unavailable + cleared => sent (counter uninformative, event log unavailable)',
      initialTurnQueryAvailable: false,
      afterEnter: { composerText: 'wake text', turnCount: 0, turnCountAvailable: false },
      afterClick: { composerText: '', turnCount: 0, turnCountAvailable: false },
      expected: 'sent-composer-cleared-turn-counter-uninformative-event-log-unavailable',
      ok: true,
      clicked: true,
    },
    {
      // The query RAN but matched nothing before or after — a renamed/virtualized turn node.
      // wake targets always have prior turns, so a flat zero here is a broken selector, and
      // reporting FAILED would make a later sweep resend an already-delivered message.
      name: 'available but never matched + cleared => sent (counter uninformative, event log unavailable)',
      afterEnter: { composerText: 'wake text', turnCount: 0, turnCountAvailable: true },
      afterClick: { composerText: '', turnCount: 0, turnCountAvailable: true },
      initialTurnCount: 0,
      expected: 'sent-composer-cleared-turn-counter-uninformative-event-log-unavailable',
      ok: true,
      clicked: true,
    },
  ]) {
    await withMockCdp(
      {
        afterEnter,
        afterClick,
        initialTurnQueryAvailable,
        ...(initialTurnCount === undefined ? {} : { initialTurnCount }),
      },
      async (calls) => {
        const result = await sendComposerText('ws://mock', null, 'wake text', {
          submitWaitMs: 0,
        });
        assert.equal(result.stage, expected, name);
        assert.equal(result.ok, ok, name);
        const didClick = calls.some(
          (call) =>
            call.method === 'Runtime.evaluate' && call.params.expression.includes('button.click()'),
        );
        assert.equal(didClick, clicked, name);
      },
    );
  }
});

test('sendComposerText: waits for a slow Enter submission and never also clicks', async () => {
  await withMockCdp(
    {
      afterEnter: (read) =>
        read < 3
          ? { composerText: 'wake text', turnCount: 4, turnCountAvailable: true }
          : { composerText: '', turnCount: 5, turnCountAvailable: true },
      afterClick: { composerText: '', turnCount: 6, turnCountAvailable: true },
    },
    async (calls) => {
      const result = await sendComposerText('ws://mock', null, 'wake text', {
        // plan 4135: a generous ceiling, not a tight one — the poll returns as soon as read 3
        // shows the submission, so this costs nothing when healthy, while a 20ms ceiling raced
        // the machine's load and failed the scripts battery under parallel runs.
        submitWaitMs: 5000,
        submitPollIntervalMs: 1,
      });
      // plan 3451: no locationHref mocked -> event log unavailable -> DOM-only stage, suffixed.
      assert.deepEqual(
        { ok: result.ok, stage: result.stage },
        { ok: true, stage: 'sent-event-log-unavailable' },
      );
      assert.equal(
        calls.filter((call) => call.method === 'Input.dispatchKeyEvent').length,
        2,
        'exactly one Enter keyDown/keyUp pair is dispatched',
      );
      assert.equal(
        calls.some(
          (call) =>
            call.method === 'Runtime.evaluate' && call.params.expression.includes('button.click()'),
        ),
        false,
      );
    },
  );
});

test('sendComposerText: a flat-zero turn counter is treated as broken, not as a failed send', async () => {
  await withMockCdp(
    {
      afterEnter: { composerText: '', turnCount: 0, turnCountAvailable: true },
      afterClick: { composerText: '', turnCount: 0, turnCountAvailable: true },
      initialTurnCount: 0,
    },
    async (calls) => {
      const result = await sendComposerText('ws://mock', null, 'wake text', {
        submitWaitMs: 0,
      });
      // A wake target always has prior user messages, so a counter that matches nothing before
      // AND after is a renamed/virtualized selector. Calling that a failed send would make the
      // next sweep resend a message that was actually delivered.
      // plan 3451: no locationHref mocked -> event log unavailable -> DOM-only stage, suffixed.
      assert.deepEqual(
        { ok: result.ok, stage: result.stage },
        {
          ok: true,
          stage: 'sent-composer-cleared-turn-counter-uninformative-event-log-unavailable',
        },
      );
      assert.equal(
        calls.some(
          (call) =>
            call.method === 'Runtime.evaluate' && call.params.expression.includes('button.click()'),
        ),
        false,
      );
    },
  );
});

test('sendComposerText: the text-inserted precheck requires the FULL text, not a 24-char prefix', async () => {
  // First 24 chars exactly: "UNIQUEMARKER0123456789AB". The rest of `longText` never appears in
  // the mocked composer content — only an unrelated leftover body that happens to share that
  // prefix. A precheck that only compares the first 24 characters is fooled into believing the
  // full text landed; a correct precheck requires the whole thing.
  const longText =
    'UNIQUEMARKER0123456789AB and then a long tail that the leftover composer body never contains';
  await withMockCdp(
    {
      insertedText:
        'some unrelated leftover composer body from a prior attempt that happens to start with UNIQUEMARKER0123456789AB and nothing else',
      afterEnter: { composerText: 'wake text', turnCount: 5, turnCountAvailable: true },
      afterClick: null,
    },
    async (calls) => {
      const result = await sendComposerText('ws://mock', null, longText, { submitWaitMs: 0 });
      assert.deepEqual(
        { ok: result.ok, stage: result.stage },
        { ok: false, stage: 'text-not-inserted' },
      );
      assert.equal(
        calls.some((call) => call.method === 'Input.dispatchKeyEvent'),
        false,
        'a text-not-inserted verdict must bail out before ever pressing Enter',
      );
    },
  );
});

test('sendComposerText: the text-inserted precheck requires an EXACT match, not text-contains-substring', async () => {
  // A stale composer that CONTAINS the intended text (as a substring, with unrelated content
  // before and after it) must still fail: the insert's own new content never actually landed —
  // the composer is the stale leftover, not a superset that resulted from insertText. A plain
  // `includes()` check let this through; only an exact-match comparison catches it.
  const text = 'wake text';
  await withMockCdp(
    {
      insertedText: `leftover draft that already contains ${text} plus a trailing tail nobody asked for`,
      afterEnter: { composerText: 'wake text', turnCount: 5, turnCountAvailable: true },
      afterClick: null,
    },
    async (calls) => {
      const result = await sendComposerText('ws://mock', null, text, { submitWaitMs: 0 });
      assert.deepEqual(
        { ok: result.ok, stage: result.stage },
        { ok: false, stage: 'text-not-inserted' },
      );
      assert.equal(
        calls.some((call) => call.method === 'Input.dispatchKeyEvent'),
        false,
        'a text-not-inserted verdict must bail out before ever pressing Enter',
      );
    },
  );
});

test('sendComposerText: the text-inserted precheck tolerates contenteditable whitespace noise', async () => {
  // ProseMirror's contenteditable can round-trip literal text with cosmetic whitespace changes -
  // an NBSP standing in for a plain space, or a doubled space - so the exact-match fix must
  // normalize whitespace rather than compare raw strings, or it would false-negative a genuinely
  // successful insert.
  const text = 'wake text';
  await withMockCdp(
    {
      insertedText: `wake${String.fromCharCode(160)}text`,
      afterEnter: { composerText: 'wake text', turnCount: 5, turnCountAvailable: true },
      afterClick: null,
    },
    async (calls) => {
      const result = await sendComposerText('ws://mock', null, text, { submitWaitMs: 0 });
      // plan 3451: no locationHref mocked -> event log unavailable -> DOM-only stage, suffixed.
      assert.deepEqual(
        { ok: result.ok, stage: result.stage },
        { ok: true, stage: 'sent-event-log-unavailable' },
      );
      assert.equal(
        calls.some((call) => call.method === 'Input.dispatchKeyEvent'),
        true,
        'a tolerated whitespace difference must still proceed to press Enter',
      );
    },
  );
});

test('sendComposerText: the text-inserted precheck still catches lost newline structure', async () => {
  // A too-broad normalizer that collapses EVERY whitespace run (newlines included) into a single
  // SPACE would let a multi-line message whose line breaks got dropped or joined during insertion
  // compare EQUAL to the intended text - reporting a successful insert over content that actually
  // landed corrupted (e.g. a code block collapsed onto one line). Block boundaries collapse to one
  // \n (the editor multiplies them), but they never collapse to a space, so this must still fail.
  const text = 'line one\nline two';
  await withMockCdp(
    {
      insertedText: 'line one line two', // the newline was lost, not just cosmetically reshaped
      afterEnter: { composerText: 'wake text', turnCount: 5, turnCountAvailable: true },
      afterClick: null,
    },
    async (calls) => {
      const result = await sendComposerText('ws://mock', null, text, { submitWaitMs: 0 });
      assert.deepEqual(
        { ok: result.ok, stage: result.stage },
        { ok: false, stage: 'text-not-inserted' },
      );
      assert.equal(
        calls.some((call) => call.method === 'Input.dispatchKeyEvent'),
        false,
        'a text-not-inserted verdict must bail out before ever pressing Enter',
      );
    },
  );
});

test('sendComposerText: the minimal pair "ab" vs "a<newline>b" still fails the precheck', async () => {
  // The exact minimal case the round-3 -> round-4 normalizer swap must not slide back on: line-
  // break PRESENCE, not count, is what the block-boundary collapse must still distinguish. If this
  // ever compares equal, the normalizer has gone back to collapsing structure into nothing rather
  // than merely de-duplicating a multiplied boundary.
  const text = 'ab';
  await withMockCdp(
    {
      insertedText: 'a\nb',
      afterEnter: { composerText: 'wake text', turnCount: 5, turnCountAvailable: true },
      afterClick: null,
    },
    async (calls) => {
      const result = await sendComposerText('ws://mock', null, text, { submitWaitMs: 0 });
      assert.deepEqual(
        { ok: result.ok, stage: result.stage },
        { ok: false, stage: 'text-not-inserted' },
      );
      assert.equal(
        calls.some((call) => call.method === 'Input.dispatchKeyEvent'),
        false,
        'a text-not-inserted verdict must bail out before ever pressing Enter',
      );
    },
  );
});

test('sendComposerText: the text-inserted precheck still tolerates a doubled space and a trailing newline', async () => {
  // The two OTHER documented cosmetic reshapings (doubled plain spaces, and a trailing newline the
  // editor appends after the last block) must still be tolerated even under the narrower
  // (non-newline-collapsing) normalizer.
  const text = 'wake text';
  await withMockCdp(
    {
      insertedText: 'wake  text\n', // doubled space in the middle + a trailing newline
      afterEnter: { composerText: 'wake text', turnCount: 5, turnCountAvailable: true },
      afterClick: null,
    },
    async (calls) => {
      const result = await sendComposerText('ws://mock', null, text, { submitWaitMs: 0 });
      // plan 3451: no locationHref mocked -> event log unavailable -> DOM-only stage, suffixed.
      assert.deepEqual(
        { ok: result.ok, stage: result.stage },
        { ok: true, stage: 'sent-event-log-unavailable' },
      );
      assert.equal(
        calls.some((call) => call.method === 'Input.dispatchKeyEvent'),
        true,
        'a tolerated whitespace difference must still proceed to press Enter',
      );
    },
  );
});

test('sendComposerText: an unreadable fallback-click attempt must not reuse the pre-click populated state', async () => {
  // evaluate() never throws - a genuine CDP/protocol failure on the CLICK's own eval resolves to
  // null, exactly like `false` (no button found / disabled). But null means "unknown whether the
  // click fired", not "nothing happened": conflating it with `false` would fall through to the
  // PRE-click snapshot (composer populated, no turn increase) and report `still-in-composer` - the
  // ONLY stage a caller treats as safe to retry - over a click that may have already sent the
  // message.
  await withMockCdp(
    {
      afterEnter: { composerText: 'wake text', turnCount: 4, turnCountAvailable: true },
      initialTurnCount: 4,
      clickEvalUnreadable: true,
    },
    async (calls) => {
      const result = await sendComposerText('ws://mock', null, 'wake text', {
        submitWaitMs: 0,
      });
      assert.deepEqual(
        { ok: result.ok, stage: result.stage },
        { ok: false, stage: 'click-attempt-unreadable' },
      );
      assert.equal(
        calls.some(
          (call) =>
            call.method === 'Runtime.evaluate' && call.params.expression.includes('button.click()'),
        ),
        true,
        'the fallback click attempt IS made - that is exactly what makes its unreadable result dangerous',
      );
    },
  );
});

test('sendComposerText: a totally failed post-click read must not reuse the pre-click populated state', async () => {
  // Mirrors the post-Enter analogue above, but for the fallback click: after clicking, EVERY read
  // fails (evaluate() returns null, the never-throws contract for a CDP eval error). The pre-click
  // state is what put us in the click branch in the first place (composer populated, no turn) -
  // reusing it here would report `still-in-composer`, the ONLY stage a caller treats as safe to
  // retry, over a click that may have already sent the message.
  await withMockCdp(
    {
      afterEnter: { composerText: 'wake text', turnCount: 4, turnCountAvailable: true },
      afterClick: null,
      initialTurnCount: 4,
    },
    async (calls) => {
      const result = await sendComposerText('ws://mock', null, 'wake text', {
        submitWaitMs: 0,
      });
      assert.deepEqual(
        { ok: result.ok, stage: result.stage },
        { ok: false, stage: 'post-click-unreadable' },
      );
      assert.equal(
        calls.some(
          (call) =>
            call.method === 'Runtime.evaluate' && call.params.expression.includes('button.click()'),
        ),
        true,
        'the fallback click IS attempted - that is exactly what makes the unconfirmed read dangerous',
      );
    },
  );
});

test('sendComposerText: a totally failed post-Enter read must not reuse the pre-Enter snapshot as fresh', async () => {
  // Every post-Enter composerText read fails (evaluate() returns null — the never-throws contract
  // for a CDP eval error). The pre-Enter snapshot is guaranteed non-empty (we just verified the
  // text landed), so a caller that falls back to it would see a "populated" composer regardless of
  // what actually happened after Enter, and could fire the submit-button fallback over text that
  // predates the send attempt entirely — or, if the read failure hid a real turn increase, over an
  // already-delivered message.
  await withMockCdp(
    {
      afterEnter: null,
      afterClick: null,
      initialTurnCount: 4,
    },
    async (calls) => {
      const result = await sendComposerText('ws://mock', null, 'wake text', {
        submitWaitMs: 0,
      });
      assert.deepEqual(
        { ok: result.ok, stage: result.stage },
        { ok: false, stage: 'post-enter-unreadable' },
      );
      assert.equal(
        calls.some(
          (call) =>
            call.method === 'Runtime.evaluate' && call.params.expression.includes('button.click()'),
        ),
        false,
        'must not click the fallback button on data that predates the send attempt',
      );
    },
  );
});

test('sendComposerText: a real multi-line insert passes the precheck (measured read-back)', async () => {
  // REGRESSION GUARD, from a live run against the real claude.ai composer on Chrome :9333
  // (plan 3415, 2026-08-25). Inserting the text below and reading the node back gave, verbatim:
  //   textContent: 'line oneline twoline four after a blank'            <- boundaries destroyed
  //   innerText:   'line one\n\nline two\n\n\n\n\nline four after a blank'
  // An exact compare against either RAW string fails, so a perfectly good multi-line send returned
  // text-not-inserted, aborted before submit, and the session was never woken - a silent wake
  // failure. The fixture below is the MEASURED innerText, not an invented shape: this plan's whole
  // burn note is that its predecessors shipped green on mocks that manufactured the success path.
  const text = 'line one\nline two\n\nline four after a blank';
  await withMockCdp(
    {
      insertedText: 'line one\n\nline two\n\n\n\n\nline four after a blank',
      afterEnter: { composerText: '', turnCount: 6, turnCountAvailable: true },
      afterClick: null,
    },
    async () => {
      const result = await sendComposerText('ws://mock', null, text, {
        submit: false,
        submitWaitMs: 0,
      });
      assert.deepEqual(
        { ok: result.ok, stage: result.stage },
        { ok: true, stage: 'typed-not-submitted' },
        'the editor multiplying block boundaries is cosmetic reshaping, not a failed insert',
      );
    },
  );
});

// --- plan 3451: the event-log confirmation tier -----------------------------------------------
//
// A same-origin third signal above the two DOM signals above: measured live 2026-08-25, five wake
// messages reported an ok "submitted"-shaped verdict from `sendComposerText`, but the sessions'
// OWN event logs showed only three actually arrived — both DOM signals were wrong TOGETHER on the
// same attempts. See the module's own header comment on the event-log tier (right above the
// "Closed verdict table" block in `sendComposerText`) for the full incident writeup and the
// doubled-text proof of mechanism. Every test below uses `locationHref` to make a session id
// derivable — without it (every test ABOVE this line), the tier is 'unavailable' by construction.
//
// F1 fix-round note: the tier's FIRST cut confirmed on any new `user` event, keyed only on a
// marker/count change (the `{marker, count}` shape below is retired). The fix requires the new
// row's own `payload.message.content` to CONTAIN the sent text, keyed on `event_id`/`sequence_num`
// freshness — see `confirmingUserEvent`'s doc comment in cdp-client.mjs. Every `eventLog` value in
// this section is now a RAW ROWS ARRAY (or `null`, a failed read), built with `userEventRow` below.
const SESSION_URL = 'https://claude.ai/code/cse_01GEGjr3AQhniM1NctVRQ2ve';

/** One synthetic `/v1/code/sessions/<id>/events` row, matching the MEASURED shape (see
 *  `fetchSessionEvents`'s doc comment in cdp-client.mjs: `event_id` / `sequence_num` (a STRING) /
 *  `event_type` / `payload.message.content`). `eventId`/`sequenceNum` are individually optional so
 *  a test can exercise "keyed on sequence_num alone" or "keyed on event_id alone" (plan 3451 F1). */
function userEventRow({ eventId, sequenceNum, content }) {
  return {
    ...(eventId !== undefined ? { event_id: eventId } : {}),
    ...(sequenceNum !== undefined ? { sequence_num: String(sequenceNum) } : {}),
    event_type: 'user',
    payload: { message: { role: 'user', content } },
    created_at: '2026-08-25T00:00:00Z',
  };
}

test('sendComposerText: composer empty + turn counter uninformative + event log confirms NO new user event => NOT ok (plan 3451 regression guard)', async () => {
  // Pre-3451 master: this EXACT scenario — composer cleared, turn counter never matched a turn
  // before or after Enter — reported ok `sent-composer-cleared-turn-counter-uninformative` (the
  // plan-3415 deliberate trade, deferring entirely to the composer). That is a false positive: the
  // live incident this plan fixes had exactly two DOM signals wrong together while the session's
  // own event log, read out-of-band, showed nothing new arrived. It passes now that the event log
  // outranks the uninformative-counter trade.
  await withMockCdp(
    {
      afterEnter: { composerText: '', turnCount: 0, turnCountAvailable: true },
      afterClick: { composerText: '', turnCount: 0, turnCountAvailable: true },
      initialTurnCount: 0,
      locationHref: SESSION_URL,
      // identical every read -> no new event at all
      eventLog: [
        userEventRow({ eventId: 'evt-old', sequenceNum: 100, content: 'unrelated old turn' }),
      ],
    },
    async () => {
      const result = await sendComposerText('ws://mock', null, 'wake text', {
        submitWaitMs: 0,
        eventConfirmWaitMs: 5,
        submitPollIntervalMs: 1,
      });
      assert.deepEqual(
        { ok: result.ok, stage: result.stage, eventLog: result.eventLog },
        { ok: false, stage: 'submit-unconfirmed-no-new-user-event', eventLog: 'absent' },
      );
    },
  );
});

test('sendComposerText: a NEW user event that does NOT carry the sent text is not confirmation (plan 3451 F1 regression guard)', async () => {
  // The exact false-positive class F1 fixes: a genuinely NEW `user` event arrives during the
  // confirm window (a human, or a concurrent automation, sending something else into the SAME
  // session) — before this fix, ANY new event satisfied the tier, so this would have incorrectly
  // reported `sent-confirmed-by-event-log` even though the actual wake message never landed
  // (composer cleared, but that's ambiguous DOM-only — the event log must not rubber-stamp it).
  // Verified live against the pre-F1 `confirmingUserEvent`-less tier (the plain marker/count
  // check): that version returned `{ ok: true, stage: 'sent-confirmed-by-event-log' }` for this
  // exact scenario; this fix requires the new row's OWN text to contain what was sent, so it
  // correctly falls through to the composer-cleared DOM signal instead.
  await withMockCdp(
    {
      afterEnter: { composerText: '', turnCount: 4, turnCountAvailable: true },
      afterClick: { composerText: '', turnCount: 4, turnCountAvailable: true },
      initialTurnCount: 4,
      locationHref: SESSION_URL,
      eventLog: (call) =>
        call === 0
          ? [userEventRow({ eventId: 'evt-old', sequenceNum: 100, content: 'earlier turn' })]
          : [
              userEventRow({ eventId: 'evt-old', sequenceNum: 100, content: 'earlier turn' }),
              // genuinely NEW, but unrelated content — someone else's message, not this send's.
              userEventRow({
                eventId: 'evt-someone-else',
                sequenceNum: 101,
                content: 'hey can someone help me with something totally different',
              }),
            ],
    },
    async () => {
      const result = await sendComposerText('ws://mock', null, 'wake text', {
        submitWaitMs: 0,
        eventConfirmWaitMs: 20,
        submitPollIntervalMs: 1,
      });
      assert.deepEqual(
        { ok: result.ok, stage: result.stage, eventLog: result.eventLog },
        { ok: false, stage: 'submit-unconfirmed-no-new-user-event', eventLog: 'absent' },
      );
    },
  );
});

test('sendComposerText: event-log confirmation keys on sequence_num alone when event_id is absent (plan 3451 F1)', async () => {
  await withMockCdp(
    {
      afterEnter: { composerText: '', turnCount: 4, turnCountAvailable: true },
      initialTurnCount: 4,
      locationHref: SESSION_URL,
      eventLog: (call) =>
        call === 0
          ? [userEventRow({ sequenceNum: 100, content: 'earlier turn' })]
          : [userEventRow({ sequenceNum: 101, content: 'wake text' })],
    },
    async () => {
      const result = await sendComposerText('ws://mock', null, 'wake text', {
        submitWaitMs: 0,
        eventConfirmWaitMs: 20,
        submitPollIntervalMs: 1,
      });
      assert.deepEqual(
        { ok: result.ok, stage: result.stage, eventLog: result.eventLog },
        { ok: true, stage: 'sent-confirmed-by-event-log', eventLog: 'confirmed' },
      );
    },
  );
});

test('sendComposerText: event-log confirmation keys on event_id alone when sequence_num does not advance (plan 3451 F1)', async () => {
  await withMockCdp(
    {
      afterEnter: { composerText: '', turnCount: 4, turnCountAvailable: true },
      initialTurnCount: 4,
      locationHref: SESSION_URL,
      eventLog: (call) =>
        call === 0
          ? [userEventRow({ eventId: 'evt-a', sequenceNum: 100, content: 'earlier turn' })]
          : [userEventRow({ eventId: 'evt-b', sequenceNum: 100, content: 'wake text' })],
    },
    async () => {
      const result = await sendComposerText('ws://mock', null, 'wake text', {
        submitWaitMs: 0,
        eventConfirmWaitMs: 20,
        submitPollIntervalMs: 1,
      });
      assert.deepEqual(
        { ok: result.ok, stage: result.stage, eventLog: result.eventLog },
        { ok: true, stage: 'sent-confirmed-by-event-log', eventLog: 'confirmed' },
      );
    },
  );
});

test('sendComposerText: a confirmed event log short-circuits BEFORE the fallback click ever fires (plan 3451 F1+F2)', async () => {
  // Mirrors the incident's OTHER direction: the DOM says the composer never cleared (unsent), but
  // the session's own event log shows the message genuinely landed — the event log wins. This is
  // ALSO the F2 regression guard: pre-F2, this exact DOM shape (`!turnStarted() &&
  // composerStillPopulated()`) reached the fallback-click block BEFORE the event log was ever
  // consulted, so the click fired anyway and would have submitted a SECOND copy of an
  // already-delivered message. The event log must be checked first and must skip the click
  // entirely once it already confirms.
  await withMockCdp(
    {
      afterEnter: { composerText: 'wake text', turnCount: 4, turnCountAvailable: true },
      afterClick: { composerText: 'wake text', turnCount: 4, turnCountAvailable: true },
      initialTurnCount: 4,
      locationHref: SESSION_URL,
      // call 0 is the pre-Enter `beforeRows` baseline; every call after is a post-settle poll
      // attempt (which now runs BEFORE the click decision, per F2).
      eventLog: (call) =>
        call === 0
          ? [userEventRow({ eventId: 'evt-0', sequenceNum: 100, content: 'earlier turn' })]
          : [
              userEventRow({ eventId: 'evt-0', sequenceNum: 100, content: 'earlier turn' }),
              userEventRow({ eventId: 'evt-1', sequenceNum: 101, content: 'wake text' }),
            ],
    },
    async (calls) => {
      const result = await sendComposerText('ws://mock', null, 'wake text', {
        submitWaitMs: 0,
        eventConfirmWaitMs: 20,
        submitPollIntervalMs: 1,
      });
      assert.deepEqual(
        { ok: result.ok, stage: result.stage, eventLog: result.eventLog },
        { ok: true, stage: 'sent-confirmed-by-event-log', eventLog: 'confirmed' },
      );
      assert.equal(
        calls.some(
          (call) =>
            call.method === 'Runtime.evaluate' && call.params.expression.includes('button.click()'),
        ),
        false,
        'plan 3451 F2: an already-confirmed event log must return BEFORE the click decision — ' +
          'clicking here would risk submitting a duplicate copy of a message already delivered',
      );
    },
  );
});

test('sendComposerText: a confirmed new user event also outranks a DOM cleared-no-turn verdict, and eventLog is "confirmed" (plan 3451)', async () => {
  // The OTHER negative DOM verdict (composer cleared but the informative turn counter never moved,
  // which alone would be the genuinely-ambiguous `cleared-no-turn`) gets overridden exactly the
  // same way — the event log does not just rescue the "safe to retry" case, it outranks every DOM
  // verdict, positive or negative.
  await withMockCdp(
    {
      afterEnter: { composerText: '', turnCount: 4, turnCountAvailable: true },
      initialTurnCount: 4,
      locationHref: SESSION_URL,
      eventLog: (call) =>
        call === 0
          ? [userEventRow({ eventId: 'evt-0', sequenceNum: 100, content: 'earlier turn' })]
          : [
              userEventRow({ eventId: 'evt-0', sequenceNum: 100, content: 'earlier turn' }),
              userEventRow({ eventId: 'evt-1', sequenceNum: 101, content: 'wake text' }),
            ],
    },
    async () => {
      const result = await sendComposerText('ws://mock', null, 'wake text', {
        submitWaitMs: 0,
        eventConfirmWaitMs: 20,
        submitPollIntervalMs: 1,
      });
      assert.deepEqual(
        { ok: result.ok, stage: result.stage, eventLog: result.eventLog },
        { ok: true, stage: 'sent-confirmed-by-event-log', eventLog: 'confirmed' },
      );
    },
  );
});

test('sendComposerText: no derivable session id keeps the DOM verdict, suffixed, eventLog "unavailable" (plan 3451)', async () => {
  // No `locationHref` mocked -> `location.href` reads back null -> `sessionIdFromUrl(null)` -> null
  // -> the event-log tier never even attempts a read. The plan-3415 uninformative-counter row still
  // resolves ok, unsuffixed in substance, only its stage NAME gains the unavailable marker.
  await withMockCdp(
    {
      afterEnter: { composerText: '', turnCount: 0, turnCountAvailable: true },
      afterClick: { composerText: '', turnCount: 0, turnCountAvailable: true },
      initialTurnCount: 0,
    },
    async () => {
      const result = await sendComposerText('ws://mock', null, 'wake text', { submitWaitMs: 0 });
      assert.deepEqual(
        { ok: result.ok, stage: result.stage, eventLog: result.eventLog },
        {
          ok: true,
          stage: 'sent-composer-cleared-turn-counter-uninformative-event-log-unavailable',
          eventLog: 'unavailable',
        },
      );
    },
  );
});

test('sendComposerText: a failed event-log read is UNAVAILABLE, not ABSENT, and never demotes on its own (plan 3451)', async () => {
  // A session id IS derivable and the BEFORE read succeeds, but every AFTER-poll read fails (mocked
  // as `null`, mirroring a thrown fetch / a non-ok response). The DOM alone says `sent` here; a
  // buggy implementation that treated "every poll attempt failed" the same as "read succeeded, saw
  // nothing" would wrongly demote this to `submit-unconfirmed-no-new-user-event` (NOT ok) off a
  // flaky read alone — exactly the false-failure risk this whole tier exists to keep OUT.
  await withMockCdp(
    {
      afterEnter: { composerText: 'wake text', turnCount: 5, turnCountAvailable: true },
      afterClick: null,
      initialTurnCount: 4,
      locationHref: SESSION_URL,
      eventLog: (call) =>
        call === 0
          ? [userEventRow({ eventId: 'evt-0', sequenceNum: 100, content: 'earlier' })]
          : null,
    },
    async () => {
      const result = await sendComposerText('ws://mock', null, 'wake text', {
        submitWaitMs: 0,
        eventConfirmWaitMs: 5,
        submitPollIntervalMs: 1,
      });
      assert.deepEqual(
        { ok: result.ok, stage: result.stage, eventLog: result.eventLog },
        { ok: true, stage: 'sent-event-log-unavailable', eventLog: 'unavailable' },
      );
    },
  );
});

test('sendComposerText: still-in-composer survives unchanged when the event log is absent and the composer stays populated (plan 3451 F2 preserved)', async () => {
  // F2 preserved: when the event log does NOT confirm, the fallback click must still fire exactly
  // as before — the pre-click event-log check only ever SKIPS the click on a positive
  // confirmation, never on an absent/unavailable one.
  await withMockCdp(
    {
      afterEnter: { composerText: 'wake text', turnCount: 4, turnCountAvailable: true },
      afterClick: { composerText: 'wake text', turnCount: 4, turnCountAvailable: true },
      initialTurnCount: 4,
      locationHref: SESSION_URL,
      // identical every read -> no new user event
      eventLog: [userEventRow({ eventId: 'evt-same', sequenceNum: 100, content: 'earlier turn' })],
    },
    async (calls) => {
      const result = await sendComposerText('ws://mock', null, 'wake text', {
        submitWaitMs: 0,
        eventConfirmWaitMs: 5,
        submitPollIntervalMs: 1,
      });
      assert.deepEqual(
        { ok: result.ok, stage: result.stage, eventLog: result.eventLog },
        { ok: false, stage: 'still-in-composer', eventLog: 'absent' },
      );
      assert.equal(
        calls.some(
          (call) =>
            call.method === 'Runtime.evaluate' && call.params.expression.includes('button.click()'),
        ),
        true,
        'plan 3451 F2 preserved: an event log that does NOT confirm must not suppress the click',
      );
    },
  );
});

test('sendComposerText: a single failed pre-Enter state read is retried, keeping the turn counter usable (plan 3451 F4)', async () => {
  // Had the pre-Enter read's single failure been accepted instead of retried, `initialState` would
  // be null forever, `turnCounterAvailable()` would be permanently false, and this (cleared
  // composer, flat counter) case would be reported `sent` under the plan-3415 uninformative-counter
  // trade — even though the counter is genuinely informative (it matched turns both before and
  // after) and never moved: a real failed send. With the retry, the counter stays usable and the
  // flat count correctly reports the ambiguous `cleared-no-turn` instead of a false `sent`.
  await withMockCdp(
    {
      initialReadFailures: 1,
      initialTurnCount: 4,
      afterEnter: { composerText: '', turnCount: 4, turnCountAvailable: true },
      afterClick: { composerText: '', turnCount: 4, turnCountAvailable: true },
    },
    async () => {
      const result = await sendComposerText('ws://mock', null, 'wake text', { submitWaitMs: 0 });
      assert.deepEqual(
        { ok: result.ok, stage: result.stage },
        { ok: false, stage: 'cleared-no-turn' },
      );
    },
  );
});

test('sendComposerText: a socket close AFTER the event log already confirmed keeps the confirmed verdict, not page-unreachable (plan 3451 F3)', async () => {
  // Mirrors wake-stalls.mjs's `sendFromThrowawayTarget` plan-3395-review-r6 fix one layer down:
  // `withPage`'s `fallback` wins whichever `finish()` call happens first, so a transport close
  // arriving AFTER this function's own logic already reached (and captured) the confirmed verdict
  // must not let that fallback overwrite it. `closeAfterEventLogDelayFn` schedules the close only
  // after the FULL microtask cascade that resolves the confirming poll attempt and the async
  // function's own return has already run — i.e. AFTER `capture()` has already set
  // `capturedVerdict` — which is exactly the ordering plan 3451's fix must survive.
  await withMockCdp(
    {
      afterEnter: { composerText: 'wake text', turnCount: 4, turnCountAvailable: true },
      initialTurnCount: 4,
      locationHref: SESSION_URL,
      eventLog: (call) =>
        call === 0
          ? [userEventRow({ eventId: 'evt-0', sequenceNum: 100, content: 'earlier turn' })]
          : [
              userEventRow({ eventId: 'evt-0', sequenceNum: 100, content: 'earlier turn' }),
              userEventRow({ eventId: 'evt-1', sequenceNum: 101, content: 'wake text' }),
            ],
      closeAfterEventLogCall: 1,
      closeAfterEventLogDelayFn: (fire) => {
        let p = Promise.resolve();
        for (let i = 0; i < 8; i++) p = p.then(() => {});
        p.then(fire);
      },
    },
    async () => {
      const result = await sendComposerText('ws://mock', null, 'wake text', {
        submitWaitMs: 0,
        eventConfirmWaitMs: 20,
        submitPollIntervalMs: 1,
      });
      assert.deepEqual(
        { ok: result.ok, stage: result.stage, eventLog: result.eventLog },
        { ok: true, stage: 'sent-confirmed-by-event-log', eventLog: 'confirmed' },
      );
    },
  );
});

test('sessionIdFromUrl: accepts a claude.ai code-session URL and rejects everything else', () => {
  const VALID = 'cse_01GEGjr3AQhniM1NctVRQ2ve';
  const cases = [
    [`https://claude.ai/code/${VALID}`, VALID],
    [`https://claude.ai/code/${VALID}/`, VALID],
    [`https://claude.ai/code/${VALID}?foo=bar`, VALID],
    [`https://claude.ai/code/${VALID}#anchor`, VALID],
    [`https://claude.ai/code/${VALID}?foo=bar#anchor`, VALID],
    ['https://claude.ai/code', null],
    ['https://claude.ai/code#PROF-Profile3', null],
    ['https://claude.ai/code/', null],
    ['https://evil.example.com/code/' + VALID, null],
    ['http://claude.ai/code/' + VALID, VALID], // scheme is irrelevant, only the host is checked
    [null, null],
    [undefined, null],
    ['', null],
    ['not a url at all', null],
    // plan 3451 F5: a legitimately SHORT id must be accepted — the previous regex's 8-char floor
    // rejected this (and committed test fixtures elsewhere emit exactly this shape), silently
    // degrading the event-log tier to 'unavailable' forever for such a session.
    ['https://claude.ai/code/cse_1', 'cse_1'],
    ['https://claude.ai/code/session_abc123', 'session_abc123'],
    ['https://claude.ai/code/ab', null], // no cse_/session_ prefix at all
    ['https://claude.ai/code/' + '$'.repeat(20), null], // fails the character allowlist
  ];
  for (const [input, expected] of cases) {
    assert.equal(sessionIdFromUrl(input), expected, `input: ${JSON.stringify(input)}`);
  }
});

// --- plan 3451 review round 2 ----------------------------------------------------------------
//
// F1: the event-log row shape is NOT uniform. Evidence, both committed elsewhere in this repo:
//   - wake-stalls-lib.mjs (~line 1917, live ground truth 2026-08-17): an `assistant` row's content
//     sits at `payload.message.content[0]` as a content BLOCK, not a plain string.
//   - reap-dead-claims.test.mjs (~line 160, a production-derived fixture): a `user` row shaped
//     `{ event_type: 'user', payload: { session_id, content: [{ type: 'text', text: 'go' }] } }` —
//     text at `payload.content` (no `.message` layer) as an ARRAY, and NEITHER `event_id` nor
//     `sequence_num` present anywhere on the row.
// The many pre-existing tests above this section already cover text at `payload.message.content`
// as a plain STRING (every `userEventRow(...)` fixture). The three tests immediately below cover
// the shapes those did not: `payload.message.content` as a content-block array, `payload.content`
// as a plain string, and `payload.content` as a content-block array (the last one using the EXACT
// production-derived shape from reap-dead-claims.test.mjs). Confirmed by running each against the
// pre-round-2 `confirmingUserEvent` (which read only `payload.message.content` as a string): all
// three FAILED to confirm — the wake would have fallen through to the DOM tier and risked the
// duplicate-producing fallback click over a message that had, in fact, already landed.

test('sendComposerText: event-log confirmation fires for text at payload.message.content as a content-block array (plan 3451 F1 round 2)', async () => {
  await withMockCdp(
    {
      afterEnter: { composerText: '', turnCount: 4, turnCountAvailable: true },
      initialTurnCount: 4,
      locationHref: SESSION_URL,
      eventLog: (call) =>
        call === 0
          ? [userEventRow({ eventId: 'evt-0', sequenceNum: 100, content: 'earlier turn' })]
          : [
              userEventRow({ eventId: 'evt-0', sequenceNum: 100, content: 'earlier turn' }),
              userEventRow({
                eventId: 'evt-1',
                sequenceNum: 101,
                content: [{ type: 'text', text: 'wake text' }],
              }),
            ],
    },
    async () => {
      const result = await sendComposerText('ws://mock', null, 'wake text', {
        submitWaitMs: 0,
        eventConfirmWaitMs: 20,
        submitPollIntervalMs: 1,
      });
      assert.deepEqual(
        { ok: result.ok, stage: result.stage, eventLog: result.eventLog },
        { ok: true, stage: 'sent-confirmed-by-event-log', eventLog: 'confirmed' },
      );
    },
  );
});

test('sendComposerText: event-log confirmation fires for text at payload.content as a plain string (plan 3451 F1 round 2)', async () => {
  await withMockCdp(
    {
      afterEnter: { composerText: '', turnCount: 4, turnCountAvailable: true },
      initialTurnCount: 4,
      locationHref: SESSION_URL,
      eventLog: (call) =>
        call === 0
          ? [
              {
                event_id: 'evt-0',
                sequence_num: '100',
                event_type: 'user',
                payload: { content: 'earlier turn' },
                created_at: '2026-08-25T00:00:00Z',
              },
            ]
          : [
              {
                event_id: 'evt-0',
                sequence_num: '100',
                event_type: 'user',
                payload: { content: 'earlier turn' },
                created_at: '2026-08-25T00:00:00Z',
              },
              {
                event_id: 'evt-1',
                sequence_num: '101',
                event_type: 'user',
                payload: { content: 'wake text' },
                created_at: '2026-08-25T00:00:01Z',
              },
            ],
    },
    async () => {
      const result = await sendComposerText('ws://mock', null, 'wake text', {
        submitWaitMs: 0,
        eventConfirmWaitMs: 20,
        submitPollIntervalMs: 1,
      });
      assert.deepEqual(
        { ok: result.ok, stage: result.stage, eventLog: result.eventLog },
        { ok: true, stage: 'sent-confirmed-by-event-log', eventLog: 'confirmed' },
      );
    },
  );
});

test('sendComposerText: event-log confirmation fires for the EXACT reap-dead-claims.test.mjs production row shape — payload.content as a content-block array, no event_id/sequence_num (plan 3451 F1 round 2)', async () => {
  // Row shape copied verbatim from reap-dead-claims.test.mjs's `plan3243Tail()` fixture (~line
  // 160): `{ event_type: 'user', payload: { session_id, content: [{ type: 'text', text }] } }` —
  // NEITHER `event_id` NOR `sequence_num` present at all, so this also exercises the created_at
  // freshness fallback (F1) as the ONLY signal available.
  await withMockCdp(
    {
      afterEnter: { composerText: '', turnCount: 4, turnCountAvailable: true },
      initialTurnCount: 4,
      locationHref: SESSION_URL,
      eventLog: (call) =>
        call === 0
          ? [
              {
                event_type: 'user',
                payload: { session_id: 'irrelevant-here', content: [{ type: 'text', text: 'go' }] },
                created_at: '2026-08-25T00:00:00Z',
              },
            ]
          : [
              {
                event_type: 'user',
                payload: { session_id: 'irrelevant-here', content: [{ type: 'text', text: 'go' }] },
                created_at: '2026-08-25T00:00:00Z',
              },
              {
                event_type: 'user',
                payload: {
                  session_id: 'irrelevant-here',
                  content: [{ type: 'text', text: 'wake text' }],
                },
                created_at: '2026-08-25T00:00:01Z',
              },
            ],
    },
    async () => {
      const result = await sendComposerText('ws://mock', null, 'wake text', {
        submitWaitMs: 0,
        eventConfirmWaitMs: 20,
        submitPollIntervalMs: 1,
      });
      assert.deepEqual(
        { ok: result.ok, stage: result.stage, eventLog: result.eventLog },
        { ok: true, stage: 'sent-confirmed-by-event-log', eventLog: 'confirmed' },
      );
    },
  );
});

test('sendComposerText: freshness falls back to created_at alone when a row carries neither event_id nor sequence_num, with an EMPTY baseline (plan 3451 F1 round 2)', async () => {
  // No pre-send rows at all (empty baseline) — the created_at fallback must treat any row with a
  // parseable created_at as new, vacuously, since nothing existed before the send to compare it to.
  await withMockCdp(
    {
      afterEnter: { composerText: '', turnCount: 4, turnCountAvailable: true },
      initialTurnCount: 4,
      locationHref: SESSION_URL,
      eventLog: (call) =>
        call === 0
          ? []
          : [
              {
                event_type: 'user',
                payload: { content: [{ type: 'text', text: 'wake text' }] },
                created_at: '2026-08-25T00:00:01Z',
              },
            ],
    },
    async () => {
      const result = await sendComposerText('ws://mock', null, 'wake text', {
        submitWaitMs: 0,
        eventConfirmWaitMs: 20,
        submitPollIntervalMs: 1,
      });
      assert.deepEqual(
        { ok: result.ok, stage: result.stage, eventLog: result.eventLog },
        { ok: true, stage: 'sent-confirmed-by-event-log', eventLog: 'confirmed' },
      );
    },
  );
});

test('sendComposerText: a non-text content block contributes no text and cannot confirm on its own (plan 3451 F1 round 2)', async () => {
  // A genuinely NEW row (fresh event_id, no baseline collision) whose only content block is a
  // `tool_use` (no `.text` field at all) must extract to '' and never satisfy the substring check —
  // proving `eventText`/`normalizeRow` don't accidentally coerce a non-text block into a match.
  await withMockCdp(
    {
      afterEnter: { composerText: '', turnCount: 4, turnCountAvailable: true },
      afterClick: { composerText: '', turnCount: 4, turnCountAvailable: true },
      initialTurnCount: 4,
      locationHref: SESSION_URL,
      eventLog: (call) =>
        call === 0
          ? [userEventRow({ eventId: 'evt-0', sequenceNum: 100, content: 'earlier turn' })]
          : [
              userEventRow({ eventId: 'evt-0', sequenceNum: 100, content: 'earlier turn' }),
              userEventRow({
                eventId: 'evt-1',
                sequenceNum: 101,
                content: [{ type: 'tool_use', name: 'Bash', input: { command: 'wake text' } }],
              }),
            ],
    },
    async () => {
      const result = await sendComposerText('ws://mock', null, 'wake text', {
        submitWaitMs: 0,
        eventConfirmWaitMs: 20,
        submitPollIntervalMs: 1,
      });
      assert.deepEqual(
        { ok: result.ok, stage: result.stage, eventLog: result.eventLog },
        { ok: false, stage: 'submit-unconfirmed-no-new-user-event', eventLog: 'absent' },
      );
    },
  );
});

test('sendComposerText: a first-successful-then-all-failing poll reports UNAVAILABLE, not ABSENT (plan 3451 F4 round 2)', async () => {
  // Distinct from the pre-existing "a failed event-log read is UNAVAILABLE" test above (where the
  // BASELINE read succeeds but every POLL attempt fails): here the FIRST poll attempt itself
  // succeeds (sees nothing new yet — the message had not landed at that instant), and every
  // attempt AFTER that fails. The pre-fix `latestReadOk` only ever latched `true` and never back to
  // `false`, so this exact sequence reported ABSENT off that one early success even when the
  // message may have landed during the run of failures that followed — inviting a duplicate resend
  // of an already-delivered message. The fix must report UNAVAILABLE, deferring to the DOM tier.
  await withMockCdp(
    {
      // turnCount 5 (up from initialTurnCount 4) makes turnStarted() true, the same DOM shape the
      // pre-existing "a failed event-log read is UNAVAILABLE" test above uses — this test is
      // ISOLATING the latestReadOk fix, so the DOM side must be unambiguous (no fallback click).
      afterEnter: { composerText: 'wake text', turnCount: 5, turnCountAvailable: true },
      afterClick: null,
      initialTurnCount: 4,
      locationHref: SESSION_URL,
      eventLog: (call) =>
        call <= 1
          ? [userEventRow({ eventId: 'evt-0', sequenceNum: 100, content: 'earlier' })]
          : null,
    },
    async () => {
      const result = await sendComposerText('ws://mock', null, 'wake text', {
        submitWaitMs: 0,
        eventConfirmWaitMs: 20,
        submitPollIntervalMs: 1,
      });
      assert.deepEqual(
        { ok: result.ok, stage: result.stage, eventLog: result.eventLog },
        { ok: true, stage: 'sent-event-log-unavailable', eventLog: 'unavailable' },
      );
    },
  );
});

test('sendComposerText: the confirmation path requests the LEAN projection, not full event rows (plan 3451 F5)', async () => {
  await withMockCdp(
    {
      afterEnter: { composerText: '', turnCount: 4, turnCountAvailable: true },
      initialTurnCount: 4,
      locationHref: SESSION_URL,
      eventLog: [userEventRow({ eventId: 'evt-0', sequenceNum: 100, content: 'earlier turn' })],
    },
    async (calls) => {
      await sendComposerText('ws://mock', null, 'wake text', {
        submitWaitMs: 0,
        eventConfirmWaitMs: 5,
        submitPollIntervalMs: 1,
      });
      const eventCalls = calls.filter(
        (c) => c.method === 'Runtime.evaluate' && c.params.expression.includes('/events?limit='),
      );
      assert.ok(eventCalls.length > 0, 'at least one events read happened');
      for (const c of eventCalls) {
        assert.match(
          c.params.expression,
          /\.filter\(x=>x\?\.event_type==='user'\)/,
          'every confirmation-path events read shapes the response down to user rows only',
        );
      }
    },
  );
  // The OTHER half of F5: fetchSessionEvents itself must be UNCHANGED and keep returning full
  // rows — its expression must carry none of the lean-shaping markers above.
  await withCapturingWebSocket(
    () => ({ result: { value: [] } }),
    async (calls) => {
      await fetchSessionEvents('ws://mock', SESSION_ID);
      const evalCall = calls.find((c) => c.method === 'Runtime.evaluate');
      assert.doesNotMatch(
        evalCall.params.expression,
        /\.filter\(x=>x\?\.event_type==='user'\)/,
        'fetchSessionEvents must keep returning FULL rows, unfiltered, for its other consumers',
      );
    },
  );
});

/** Fakes a single CDP page connection that records every `Runtime.evaluate` call and answers each
 *  with whatever `responder(expression)` returns — used below to test `fetchSessionEvents` directly
 *  (F2, F3), independent of `sendComposerText`'s own mock harness (`withMockCdp`), since these tests
 *  need to inspect the RAW expression text `fetchSessionEvents` builds, not the send verdict. */
function withCapturingWebSocket(responder, run) {
  const original = globalThis.WebSocket;
  const calls = [];
  globalThis.WebSocket = class {
    constructor() {
      queueMicrotask(() => this.onopen?.());
    }
    send(raw) {
      const message = JSON.parse(raw);
      calls.push(message);
      const result =
        message.method === 'Runtime.evaluate' ? responder(message.params.expression) : {};
      queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ id: message.id, result }) }));
    }
    close() {}
  };
  return run(calls).finally(() => {
    globalThis.WebSocket = original;
  });
}

const SESSION_ID = 'cse_01GEGjr3AQhniM1NctVRQ2ve';

test('fetchSessionEvents: a hostile limit cannot reach the evaluated expression (plan 3451 F2)', async () => {
  await withCapturingWebSocket(
    () => ({ result: { value: [] } }),
    async (calls) => {
      const hostileLimit = "20');alert(1);//";
      await fetchSessionEvents('ws://mock', SESSION_ID, { limit: hostileLimit });
      const evalCall = calls.find((c) => c.method === 'Runtime.evaluate');
      assert.ok(evalCall, 'an evaluate call was made');
      assert.equal(
        evalCall.params.expression.includes(hostileLimit),
        false,
        'the hostile limit string must never appear verbatim in the evaluated expression',
      );
      // Clamped to the default (20) since Number(hostileLimit) is NaN.
      assert.match(evalCall.params.expression, /events\?limit=20\b/);
    },
  );
});

test('fetchSessionEvents: a non-numeric limit and an out-of-range limit both clamp into range (plan 3451 F2)', async () => {
  for (const [input, expectedLimit] of [
    [undefined, 20],
    // 0 is FALSY, so `Number(limit) || EVENTS_LIMIT_DEFAULT` collapses it to the default (20), not
    // to the cap floor (1) — the exact same behavior wake-stalls.mjs's own `fetchSessions` clamp
    // already has (`Math.trunc(Number(limit) || SESSION_PAGE_SIZE)`), kept identical on purpose.
    [0, 20],
    [-5, 1],
    [100000, 500],
    ['7', 7],
  ]) {
    await withCapturingWebSocket(
      () => ({ result: { value: [] } }),
      async (calls) => {
        await fetchSessionEvents('ws://mock', SESSION_ID, { limit: input });
        const evalCall = calls.find((c) => c.method === 'Runtime.evaluate');
        assert.match(
          evalCall.params.expression,
          new RegExp(`events\\?limit=${expectedLimit}\\b`),
          `limit ${JSON.stringify(input)} should clamp to ${expectedLimit}`,
        );
      },
    );
  }
});

test('fetchSessionEvents: a malformed data envelope reads as UNREADABLE, not a clean empty log (plan 3451 F3)', async () => {
  // fetchSessionEvents's expression runs INSIDE a real page in production; this mock never executes
  // real JS (it just answers with a fixture per test, see withMockCdp/withCapturingWebSocket
  // above), so this test captures the ACTUAL expression text fetchSessionEvents builds, then
  // evaluates THAT text directly with a stubbed `fetch`, exactly mirroring the `new Function(...)`
  // approach the pre-existing composer-precheck tests already use above.
  for (const body of [{}, { data: {} }, { data: null }]) {
    let capturedExpr;
    await withCapturingWebSocket(
      (expression) => {
        capturedExpr = expression;
        return { result: { value: null } };
      },
      async () => {
        await fetchSessionEvents('ws://mock', SESSION_ID);
      },
    );
    const stubFetch = async () => ({ ok: true, json: async () => body });
    const fn = new Function('fetch', `return (${capturedExpr});`);
    const value = await fn(stubFetch);
    assert.equal(
      value,
      null,
      `body ${JSON.stringify(body)} must read as unreadable (null), never []`,
    );
  }
});

test('fetchSessionEvents: a genuinely empty data array still reads as a clean empty log (plan 3451 F3, non-regression)', async () => {
  let capturedExpr;
  await withCapturingWebSocket(
    (expression) => {
      capturedExpr = expression;
      return { result: { value: null } };
    },
    async () => {
      await fetchSessionEvents('ws://mock', SESSION_ID);
    },
  );
  const stubFetch = async () => ({ ok: true, json: async () => ({ data: [] }) });
  const fn = new Function('fetch', `return (${capturedExpr});`);
  const value = await fn(stubFetch);
  assert.deepEqual(value, [], 'a session with genuinely no events in the window must stay []');
});

// --- plan 3451 review round 3 -----------------------------------------------------------------
//
// Round 2 shipped a `created_at` freshness fallback for a row carrying neither `event_id` nor
// `sequence_num` — but every test above that exercises it (e.g. "freshness falls back to
// created_at alone...") uses the `eventLog` mock path, which hands the mock's CANNED array
// straight back as the `Runtime.evaluate` RESULT and never runs the real page-side
// `fetchLeanUserEvents` expression at all. That gap is exactly why round 2's own suite passed
// while the fix did not work on the real production row: the real page-side script writes an
// absent `sequence_num` as explicit `null` (`x?.sequence_num??null`), and the pre-fix
// `normalizeRow` did a bare `Number(row?.sequence_num)` — `Number(null)` is `0`, a FINITE number —
// so the row looked like it HAD a sequence number and the `created_at` fallback (which only runs
// when NEITHER id nor seq is present) was never reached. `eventLogRaw`/`eventLogBody` (see
// `withMockCdp` above) close that gap: they execute the ACTUAL expression the module builds,
// against a stubbed `fetch`, exactly reproducing the real `??null` projection.

/** The EXACT production row shape from `reap-dead-claims.test.mjs`'s `plan3243Tail()` fixture
 *  (~line 160): `{ event_type: 'user', payload: { session_id, content: [{ type: 'text', text }] }
 *  }` — no `event_id`, no `sequence_num`, and (the detail round 2 missed) no `created_at` either. */
const productionShapedRow = (text) => ({
  event_type: 'user',
  payload: { session_id: 'irrelevant-here', content: [{ type: 'text', text }] },
});

test('sendComposerText: CONFIRMS on the EXACT reap-dead-claims.test.mjs production row shape, via the REAL lean-projection script (plan 3451 F1 round 3 — the regression round 2 shipped)', async () => {
  // This is the test that matters most: it FAILED before the round-3 fix (verified by running it
  // against the pre-fix module — see the plan-3451 round-3 report) for the two compounding reasons
  // documented on `confirmingUserEvent`'s doc comment — the fixture has no `created_at` to fall
  // back to, AND even a row that DID carry one would have been blocked by the `sequence_num`
  // null->0 coercion. Confirmed only by the round-3 text-novelty fallback (c).
  await withMockCdp(
    {
      afterEnter: { composerText: '', turnCount: 4, turnCountAvailable: true },
      afterClick: { composerText: '', turnCount: 4, turnCountAvailable: true },
      initialTurnCount: 4,
      locationHref: SESSION_URL,
      eventLogRaw: (call) =>
        call === 0
          ? [productionShapedRow('go')]
          : [productionShapedRow('go'), productionShapedRow('wake text')],
    },
    async () => {
      const result = await sendComposerText('ws://mock', null, 'wake text', {
        submitWaitMs: 0,
        eventConfirmWaitMs: 20,
        submitPollIntervalMs: 1,
      });
      assert.deepEqual(
        { ok: result.ok, stage: result.stage, eventLog: result.eventLog },
        { ok: true, stage: 'sent-confirmed-by-event-log', eventLog: 'confirmed' },
      );
    },
  );
});

test('sendComposerText: a row with created_at but no id/seq reaches the created_at comparison through the REAL LEAN path (plan 3451 F1 round 3 — proves the null->0 coercion no longer blocks it)', async () => {
  await withMockCdp(
    {
      afterEnter: { composerText: '', turnCount: 4, turnCountAvailable: true },
      initialTurnCount: 4,
      locationHref: SESSION_URL,
      eventLogRaw: (call) =>
        call === 0
          ? [
              {
                event_type: 'user',
                payload: { message: { content: 'earlier turn' } },
                created_at: '2026-08-25T00:00:00Z',
              },
            ]
          : [
              {
                event_type: 'user',
                payload: { message: { content: 'earlier turn' } },
                created_at: '2026-08-25T00:00:00Z',
              },
              {
                event_type: 'user',
                payload: { message: { content: 'wake text' } },
                created_at: '2026-08-25T00:00:05Z',
              },
            ],
    },
    async () => {
      const result = await sendComposerText('ws://mock', null, 'wake text', {
        submitWaitMs: 0,
        eventConfirmWaitMs: 20,
        submitPollIntervalMs: 1,
      });
      assert.deepEqual(
        { ok: result.ok, stage: result.stage, eventLog: result.eventLog },
        { ok: true, stage: 'sent-confirmed-by-event-log', eventLog: 'confirmed' },
      );
    },
  );
});

test('sendComposerText: a baseline row that ALREADY contained the sent text does not make a stale identity-less row confirm (plan 3451 F1 round 3 — text-novelty must not fire when the text pre-existed)', async () => {
  // The baseline already contains "wake text" (an odd but legal pre-existing transcript state);
  // every later poll read returns the exact SAME single row, unchanged. `hadWantedText` is true at
  // baseline capture, so the text-novelty fallback (c) must stay false for this identity-less row —
  // it must never rubber-stamp a row merely for containing the wanted text.
  await withMockCdp(
    {
      afterEnter: { composerText: '', turnCount: 4, turnCountAvailable: true },
      afterClick: { composerText: '', turnCount: 4, turnCountAvailable: true },
      initialTurnCount: 4,
      locationHref: SESSION_URL,
      eventLogRaw: [productionShapedRow('wake text')],
    },
    async () => {
      const result = await sendComposerText('ws://mock', null, 'wake text', {
        submitWaitMs: 0,
        eventConfirmWaitMs: 10,
        submitPollIntervalMs: 1,
      });
      assert.notEqual(
        result.stage,
        'sent-confirmed-by-event-log',
        'a row already present in the baseline must never confirm via text-novelty',
      );
      assert.equal(result.eventLog, 'absent');
    },
  );
});

test('sendComposerText: a whitespace-only send never confirms via the event log, even against an unrelated new event (plan 3451 F2)', async () => {
  // Pre-fix: `normalizeComposerText('   ')` is `''`, and `''.includes` — read the other direction,
  // `anything.includes('')` — is ALWAYS true, so a whitespace-only send would "confirm" against
  // literally any new user row, regardless of its actual content.
  await withMockCdp(
    {
      afterEnter: { composerText: '', turnCount: 4, turnCountAvailable: true },
      afterClick: { composerText: '', turnCount: 4, turnCountAvailable: true },
      initialTurnCount: 4,
      locationHref: SESSION_URL,
      insertedText: '  ', // normalizes to '', matching the sent whitespace-only text
      eventLog: (call) =>
        call === 0
          ? [userEventRow({ eventId: 'evt-0', sequenceNum: 100, content: 'earlier turn' })]
          : [
              userEventRow({ eventId: 'evt-0', sequenceNum: 100, content: 'earlier turn' }),
              userEventRow({
                eventId: 'evt-1',
                sequenceNum: 101,
                content: 'literally anything at all',
              }),
            ],
    },
    async () => {
      const result = await sendComposerText('ws://mock', null, '   ', {
        submitWaitMs: 0,
        eventConfirmWaitMs: 20,
        submitPollIntervalMs: 1,
      });
      assert.notEqual(result.stage, 'sent-confirmed-by-event-log');
      assert.notEqual(result.eventLog, 'confirmed');
    },
  );
});

for (const emptyContainer of [{}, []]) {
  test(`sendComposerText: payload.message.content as ${JSON.stringify(emptyContainer)} (present but empty) falls back to real text at payload.content, via the REAL page-side script (plan 3451 F3 round 3)`, async () => {
    await withMockCdp(
      {
        afterEnter: { composerText: '', turnCount: 4, turnCountAvailable: true },
        initialTurnCount: 4,
        locationHref: SESSION_URL,
        eventLogRaw: (call) =>
          call === 0
            ? [
                {
                  event_id: 'evt-0',
                  sequence_num: '100',
                  event_type: 'user',
                  payload: { message: { content: emptyContainer }, content: 'earlier turn' },
                  created_at: '2026-08-25T00:00:00Z',
                },
              ]
            : [
                {
                  event_id: 'evt-0',
                  sequence_num: '100',
                  event_type: 'user',
                  payload: { message: { content: emptyContainer }, content: 'earlier turn' },
                  created_at: '2026-08-25T00:00:00Z',
                },
                {
                  event_id: 'evt-1',
                  sequence_num: '101',
                  event_type: 'user',
                  payload: { message: { content: emptyContainer }, content: 'wake text' },
                  created_at: '2026-08-25T00:00:01Z',
                },
              ],
      },
      async () => {
        const result = await sendComposerText('ws://mock', null, 'wake text', {
          submitWaitMs: 0,
          eventConfirmWaitMs: 20,
          submitPollIntervalMs: 1,
        });
        assert.deepEqual(
          { ok: result.ok, stage: result.stage, eventLog: result.eventLog },
          { ok: true, stage: 'sent-confirmed-by-event-log', eventLog: 'confirmed' },
        );
      },
    );
  });
}

test('fetchSessionEvents: a Symbol limit resolves the default limit and never throws, synchronously or otherwise (plan 3451 F4 round 3)', async () => {
  await withCapturingWebSocket(
    () => ({ result: { value: [] } }),
    async (calls) => {
      let threw = false;
      let promise;
      try {
        promise = fetchSessionEvents('ws://mock', SESSION_ID, { limit: Symbol('hostile') });
      } catch {
        threw = true;
      }
      assert.equal(threw, false, 'must never throw synchronously');
      await promise;
      const evalCall = calls.find((c) => c.method === 'Runtime.evaluate');
      assert.match(evalCall.params.expression, /events\?limit=20\b/);
    },
  );
});

test('fetchSessionEvents: a limit whose valueOf/toString both throw resolves the default limit and never throws (plan 3451 F4 round 3)', async () => {
  const hostileLimit = {
    valueOf() {
      throw new Error('boom');
    },
    toString() {
      throw new Error('boom');
    },
  };
  await withCapturingWebSocket(
    () => ({ result: { value: [] } }),
    async (calls) => {
      let threw = false;
      let promise;
      try {
        promise = fetchSessionEvents('ws://mock', SESSION_ID, { limit: hostileLimit });
      } catch {
        threw = true;
      }
      assert.equal(threw, false, 'must never throw synchronously');
      await promise;
      const evalCall = calls.find((c) => c.method === 'Runtime.evaluate');
      assert.match(evalCall.params.expression, /events\?limit=20\b/);
    },
  );
});

test('fetchSessionEvents: a stateful toString cannot smuggle a second value into the issued expression (plan 3451 F5 round 3, injection)', async () => {
  let toStringCalls = 0;
  const evilId = {
    toString() {
      toStringCalls += 1;
      // The FIRST call (validation) returns a clean, valid id; every call AFTER that returns
      // hostile JS — exactly the shape that defeats "validate as a string, then interpolate the
      // original value" (which re-stringifies on every use).
      return toStringCalls === 1 ? SESSION_ID : "');maliciousPayload();//";
    },
  };
  await withCapturingWebSocket(
    () => ({ result: { value: [] } }),
    async (calls) => {
      await fetchSessionEvents('ws://mock', evilId);
      const evalCall = calls.find((c) => c.method === 'Runtime.evaluate');
      assert.ok(evalCall, 'an evaluate call was made');
      assert.ok(
        evalCall.params.expression.includes(SESSION_ID),
        'the id captured at validation time is the one interpolated',
      );
      assert.equal(
        evalCall.params.expression.includes('maliciousPayload'),
        false,
        'a second toString() call must never reach the evaluated expression',
      );
    },
  );
});

test('sendComposerText: the confirmation-path LEAN read shares the SAME malformed-envelope guard as fetchSessionEvents (plan 3451 F6 round 3 — the guard is now ONE helper for both readers)', async () => {
  await withMockCdp(
    {
      afterEnter: { composerText: 'wake text', turnCount: 5, turnCountAvailable: true },
      afterClick: null,
      initialTurnCount: 4,
      locationHref: SESSION_URL,
      eventLogBody: () => ({}), // no `data` field at all — the same malformed shape F3 covers above
    },
    async () => {
      const result = await sendComposerText('ws://mock', null, 'wake text', {
        submitWaitMs: 0,
        eventConfirmWaitMs: 5,
        submitPollIntervalMs: 1,
      });
      // The baseline read itself is unreadable, so the tier never even attempts to confirm — the
      // DOM's own turn-increase signal decides, exactly like an outright failed read does.
      assert.deepEqual(
        { ok: result.ok, stage: result.stage, eventLog: result.eventLog },
        { ok: true, stage: 'sent-event-log-unavailable', eventLog: 'unavailable' },
      );
    },
  );
});

test('sendComposerText: a large batch of stale rows resolves correctly without the freshness short-circuit skipping a genuinely new one (plan 3451 F6 round 3)', async () => {
  // 19 stale rows (identical on every poll attempt, matching the baseline by event_id) plus ONE
  // genuinely new row carrying the sent text — proving the isNew-gates-text-extraction reordering
  // (see confirmingUserEvent's own F6 comment) never accidentally short-circuits past the real hit.
  const staleRows = Array.from({ length: 19 }, (_, i) =>
    userEventRow({ eventId: `evt-stale-${i}`, sequenceNum: i, content: `stale turn ${i}` }),
  );
  await withMockCdp(
    {
      afterEnter: { composerText: '', turnCount: 4, turnCountAvailable: true },
      initialTurnCount: 4,
      locationHref: SESSION_URL,
      eventLog: (call) =>
        call === 0
          ? staleRows
          : [
              ...staleRows,
              userEventRow({ eventId: 'evt-new', sequenceNum: 19, content: 'wake text' }),
            ],
    },
    async () => {
      const result = await sendComposerText('ws://mock', null, 'wake text', {
        submitWaitMs: 0,
        eventConfirmWaitMs: 20,
        submitPollIntervalMs: 1,
      });
      assert.deepEqual(
        { ok: result.ok, stage: result.stage, eventLog: result.eventLog },
        { ok: true, stage: 'sent-confirmed-by-event-log', eventLog: 'confirmed' },
      );
    },
  );
});

// --- plan 3451 review round 4 ------------------------------------------------------------------
//
// Six confirmed findings from the round-4 /gpt-review, each closed in cdp-client.mjs (or, for the
// last, in this file's own `withMockCdp` harness) with one regression test per fix below.

test('sendComposerText: sequence freshness confirms the FIRST sequenced row when the baseline carries no sequence maximum at all (plan 3451 F1 round 4, finding 0a014f)', async () => {
  // Pre-fix: an EMPTY pre-send baseline has `maxSeq === null`. A new row carrying ONLY a
  // `sequence_num` (no `event_id`) then failed BOTH halves of `isNewByIdentity` — the sequence
  // branch required `baseline.maxSeq !== null` before it would ever accept a row as new, and
  // `hasSeq` being true routes away from the identity-less text-novelty fallback (c) entirely, so
  // nothing could rescue it. A genuinely NEW, genuinely DELIVERED row was rejected outright — the
  // most serious of the round-4 findings, since it reports a delivered wake as unconfirmed and
  // invites exactly the duplicate retry this whole tier exists to prevent.
  await withMockCdp(
    {
      afterEnter: { composerText: '', turnCount: 4, turnCountAvailable: true },
      afterClick: { composerText: '', turnCount: 4, turnCountAvailable: true },
      initialTurnCount: 4,
      locationHref: SESSION_URL,
      eventLog: (call) =>
        call === 0
          ? [] // empty pre-send log -> baseline.maxSeq stays null
          : [userEventRow({ sequenceNum: 100, content: 'wake text' })],
    },
    async () => {
      const result = await sendComposerText('ws://mock', null, 'wake text', {
        submitWaitMs: 0,
        eventConfirmWaitMs: 20,
        submitPollIntervalMs: 1,
      });
      assert.deepEqual(
        { ok: result.ok, stage: result.stage, eventLog: result.eventLog },
        { ok: true, stage: 'sent-confirmed-by-event-log', eventLog: 'confirmed' },
      );
    },
  );
});

test('sendComposerText: an ASSISTANT row echoing the sent text must not block the text-novelty fallback for a genuinely new identity-less USER row (plan 3451 F2 round 4, findings a3589a/a6683f)', async () => {
  // Pre-fix: `hadWantedText` scanned ALL baseline rows, not just `user` rows — so an
  // assistant/system row that merely CONTAINS the sent text as a substring (an echo, a quoted
  // repeat) set the flag and disabled fallback (c) for a later, genuinely new `user` row carrying
  // the exact same text and no id/sequence/created_at at all (the real production shape — see
  // `productionShapedRow` above). Confirmation requires a NEW *user* row, so the "did this text
  // already exist" baseline must be judged over that same population.
  const assistantEcho = {
    event_type: 'assistant',
    payload: { message: { content: 'wake text' } },
    created_at: '2026-08-25T00:00:00Z',
  };
  await withMockCdp(
    {
      afterEnter: { composerText: '', turnCount: 4, turnCountAvailable: true },
      afterClick: { composerText: '', turnCount: 4, turnCountAvailable: true },
      initialTurnCount: 4,
      locationHref: SESSION_URL,
      eventLog: (call) =>
        call === 0 ? [assistantEcho] : [assistantEcho, productionShapedRow('wake text')],
    },
    async () => {
      const result = await sendComposerText('ws://mock', null, 'wake text', {
        submitWaitMs: 0,
        eventConfirmWaitMs: 20,
        submitPollIntervalMs: 1,
      });
      assert.deepEqual(
        { ok: result.ok, stage: result.stage, eventLog: result.eventLog },
        { ok: true, stage: 'sent-confirmed-by-event-log', eventLog: 'confirmed' },
      );
    },
  );
});

test('sendComposerText: a whitespace-only message.content must not shadow real text at payload.content, via the REAL page-side script (plan 3451 F3 round 4, findings 2dd116/3e73e2)', async () => {
  // Pre-fix: `t(x?.payload?.message?.content)||t(x?.payload?.content)` (the page-side twin of
  // `eventText`) takes the LEFT side whenever it is merely TRUTHY — and a whitespace-only string
  // ('   ', '\n') is truthy, so `payload.content`, where the real text sits, was never consulted.
  // This MUST run through `eventLogRaw` (the real evaluated expression), not a canned `eventLog`
  // fixture, because the production confirmation poll runs the page-side `leanEventTextExpr` /
  // `leanEventTextPickExpr` pair, not the host-side `eventText` twin these findings also fixed.
  await withMockCdp(
    {
      afterEnter: { composerText: '', turnCount: 4, turnCountAvailable: true },
      initialTurnCount: 4,
      locationHref: SESSION_URL,
      eventLogRaw: (call) =>
        call === 0
          ? [
              {
                event_id: 'evt-0',
                sequence_num: '100',
                event_type: 'user',
                payload: { message: { content: '   ' }, content: 'earlier turn' },
                created_at: '2026-08-25T00:00:00Z',
              },
            ]
          : [
              {
                event_id: 'evt-0',
                sequence_num: '100',
                event_type: 'user',
                payload: { message: { content: '   ' }, content: 'earlier turn' },
                created_at: '2026-08-25T00:00:00Z',
              },
              {
                event_id: 'evt-1',
                sequence_num: '101',
                event_type: 'user',
                // message.content is whitespace-only (truthy but meaningless); the REAL text sits
                // at payload.content, exactly the production shape these findings describe.
                payload: { message: { content: '\n  ' }, content: 'wake text' },
                created_at: '2026-08-25T00:00:01Z',
              },
            ],
    },
    async () => {
      const result = await sendComposerText('ws://mock', null, 'wake text', {
        submitWaitMs: 0,
        eventConfirmWaitMs: 20,
        submitPollIntervalMs: 1,
      });
      assert.deepEqual(
        { ok: result.ok, stage: result.stage, eventLog: result.eventLog },
        { ok: true, stage: 'sent-confirmed-by-event-log', eventLog: 'confirmed' },
      );
    },
  );
});

test('sendComposerText: a malformed sequence_num (false) must read as ABSENT, not as a deceptive sequence number 0 (plan 3451 F4 round 4, findings 6a7a81/ac3f5f)', async () => {
  // Pre-fix: `Number(false)` is `0` — a FINITE number — so a malformed `sequence_num` of `false`
  // coerced to a real sequence number `0` instead of "absent". That made `hasSeq` true for the new
  // row, which BOTH (a) blocked the `created_at` fallback (only reached when hasSeq is false) AND
  // (b) failed the sequence comparison itself (0 is not greater than the baseline's real max, 5).
  // The new row therefore never confirmed, despite carrying a fresher `created_at` than anything in
  // the baseline and containing the sent text. Post-fix, the malformed value reads as `null`,
  // `hasSeq` is correctly false, and the row falls through to the `created_at` comparison instead.
  await withMockCdp(
    {
      afterEnter: { composerText: '', turnCount: 4, turnCountAvailable: true },
      afterClick: { composerText: '', turnCount: 4, turnCountAvailable: true },
      initialTurnCount: 4,
      locationHref: SESSION_URL,
      eventLog: (call) =>
        call === 0
          ? [userEventRow({ sequenceNum: 5, content: 'earlier turn' })]
          : [
              userEventRow({ sequenceNum: 5, content: 'earlier turn' }),
              {
                sequence_num: false, // malformed: must read as absent, never as 0
                event_type: 'user',
                payload: { message: { content: 'wake text' } },
                created_at: '2026-08-25T00:00:05Z', // newer than the baseline row's fixed timestamp
              },
            ],
    },
    async () => {
      const result = await sendComposerText('ws://mock', null, 'wake text', {
        submitWaitMs: 0,
        eventConfirmWaitMs: 20,
        submitPollIntervalMs: 1,
      });
      assert.deepEqual(
        { ok: result.ok, stage: result.stage, eventLog: result.eventLog },
        { ok: true, stage: 'sent-confirmed-by-event-log', eventLog: 'confirmed' },
      );
    },
  );
});

test('fetchSessionEvents/sendComposerText: an explicit null options object, and a sessionId coercion that throws, never throw or reject synchronously-observable (plan 3451 F5 round 4, class sweep of the round-3 throwawayOuterTimeoutMs fix)', async () => {
  // Site 1: `fetchSessionEvents(wsUrlOrPage, sessionId, null)` — a default PARAMETER
  // (`{ limit } = {}`) only fills an `undefined` third argument, never an explicit `null`, so this
  // used to throw synchronously on the destructuring before the function ever returned its
  // documented `Promise.resolve(null)` fallback.
  await withCapturingWebSocket(
    () => ({ result: { value: [] } }),
    async () => {
      let threw = false;
      let result;
      try {
        result = await fetchSessionEvents('ws://mock', SESSION_ID, null);
      } catch {
        threw = true;
      }
      assert.equal(threw, false, 'fetchSessionEvents(..., null) must never throw');
      assert.deepEqual(result, [], 'a valid session id with null options still reads normally');
    },
  );

  // Site 2: a sessionId whose own `String()` coercion throws (a bare `Symbol`, or an object whose
  // `toString`/`valueOf` itself throws) — identical to the class round 3 already fixed for the
  // sibling `limit` argument via `clampEventsLimit`'s own try/catch, but this site had none.
  await withCapturingWebSocket(
    () => ({ result: { value: [] } }),
    async () => {
      let threw = false;
      let result;
      try {
        result = await fetchSessionEvents('ws://mock', Symbol('hostile'));
      } catch {
        threw = true;
      }
      assert.equal(threw, false, 'a Symbol sessionId must never throw');
      assert.equal(result, null, 'an unreadable id resolves the documented null fallback');
    },
  );

  // Site 3: `sendComposerText(wsUrl, url, text, null)` — the identical default-parameter shape one
  // layer up. Its own throw does not surface as a SYNCHRONOUS exception (async functions convert a
  // parameter-binding throw into a promise rejection), but an awaiting caller still sees a thrown
  // exception at the `await` site instead of this function's documented `{ ok: false, stage,
  // typed: null }` verdict shape — exactly the "throws" the whole-file never-throws contract
  // forbids.
  await withMockCdp(
    {
      afterEnter: { composerText: '', turnCount: 5, turnCountAvailable: true },
      initialTurnCount: 4,
    },
    async () => {
      let threw = false;
      let result;
      try {
        result = await sendComposerText('ws://mock', null, 'wake text', null);
      } catch {
        threw = true;
      }
      assert.equal(threw, false, 'sendComposerText(..., null) must never throw or reject');
      assert.equal(typeof result?.ok, 'boolean', 'a documented verdict shape is returned instead');
    },
  );
});

// The event-log confirmation window is a MEASURED number, not a taste call, so it gets a test that
// says so. Plan 3451's live acceptance run on 2026-08-26 (three real sends on :9333 against the
// automation profile, a NON-default Chrome profile) caught the prior 6000 reporting
// `submit-unconfirmed-no-new-user-event` for a send that had genuinely DELIVERED: the confirming
// `user` row does not appear in the session's own event log the instant Enter lands. The same send
// re-run with a 30s window confirmed, end-to-end in 13.9s on a cold session with an EMPTY baseline
// and 17.8s on a warm one — both totals including the throwaway tab open, the composer wait and the
// typing, so post-Enter propagation alone is smaller but comfortably over 6s. Four rounds of code
// review passed 6000 clean; only the run caught it. A future tightening of this number should have to
// break a test that states the measurement, rather than quietly reintroducing the false negative.
test('sendComposerText: the event-log confirmation window is the LIVE-MEASURED 30s, not the 6s that produced a false unconfirmed verdict (plan 3451 live acceptance, 2026-08-26)', () => {
  // The default is not exported on its own, so read it through the one function that consumes it:
  // an explicit 30000 must reproduce the derived default exactly, and the retired 6000 must not.
  const derivedDefault = composerOuterTimeoutMs();
  assert.equal(derivedDefault, composerOuterTimeoutMs({ eventConfirmWaitMs: 30000 }));
  assert.notEqual(derivedDefault, composerOuterTimeoutMs({ eventConfirmWaitMs: 6000 }));
  // And pin the whole arithmetic the doc comment states, so the comment cannot drift from the code:
  // 30000 composerWaitMs + 8000*2 submitWaitMs + 30000 eventConfirmWaitMs + 1000 pre-Enter retry
  // + 15000 buffer.
  // + 60000 sendEnabledWaitMs (plan 5202, cold environment start).
  assert.equal(derivedDefault, 30000 + 8000 * 2 + 30000 + 1000 + 15000 + 60000);
  assert.equal(derivedDefault, 152000);
});

test('withMockCdp: supplying more than one event-log fixture option throws immediately at setup (plan 3451 F6 round 4 harness guard, finding 7804af)', async () => {
  // Pre-fix: the harness silently preferred `eventLogRaw`/`eventLogBody` over `eventLog` whenever
  // more than one was supplied — a test that sets two by mistake (a copy-paste, a rebase leaving
  // both) then silently runs against a fixture it never intended, asserting against a verdict it
  // is not actually exercising. This must fail loudly at setup instead.
  assert.throws(
    () => withMockCdp({ eventLog: [], eventLogRaw: [] }, async () => {}),
    /conflicting event-log fixture options/,
    'setting both eventLog and eventLogRaw together must throw before any WebSocket mock runs',
  );
});

// --- plan 3451 round 5: CONFIRM_EVENTS_LIMIT (the widened confirmation window) ------------------
//
// LIVE-MEASURED 2026-08-26 (:9333, automation profile — see `CONFIRM_EVENTS_LIMIT`'s own doc comment
// in cdp-client.mjs). The events endpoint pages over events of EVERY type and only THEN can they be
// filtered to `user` rows, so the visibility of the ONE row that confirms a wake depends on how
// many OTHER events the session emitted since. A just-woken session is the worst case: it
// immediately emits a burst of system/tool/log events. The SAME session, confirming `user` row at
// sequence_num 437, newest event 517, read at five limits in one pass:
//     limit= 20  ->  20 rows,  0 user rows   (confirming row INVISIBLE)
//     limit= 40  ->  40 rows,  0 user rows   (confirming row INVISIBLE)
//     limit= 80  ->  80 rows,  0 user rows   (confirming row INVISIBLE)
//     limit=200  -> 200 rows,  2 user rows   (confirming row visible)
//     limit=400  -> 400 rows,  4 user rows   (confirming row visible)
// At the old limit of 20 (`EVENTS_LIMIT_DEFAULT`) this tier could NEVER see the row it exists to
// look for, on the only path it serves — a false `submit-unconfirmed-no-new-user-event` for a send
// that had genuinely delivered. `CONFIRM_EVENTS_LIMIT` (200) fixes that; this test pins the
// BEHAVIOURAL consequence, not the constant's own value — the constant is deliberately not
// exported, and this file already retired a test that grepped it out of source text (see the note
// on `extractNumericConst` near the top of this file).
test('sendComposerText: the widened CONFIRM_EVENTS_LIMIT sees a confirming row buried under a burst of non-user events that a 20-row read of the SAME fixture could never have seen (plan 3451, live acceptance 2026-08-26)', async () => {
  const BURST_LEN = 150;
  const TAIL_LEN = 49;
  // The burst a just-woken session emits (system/tool activity) — newest first, so it sits at the
  // FRONT of the array, exactly where the real endpoint puts it.
  const burstRow = (i) => ({
    event_id: `burst-${i}`,
    sequence_num: String(600 - i),
    event_type: 'system',
    payload: { message: { content: `tool step ${i}` } },
    created_at: '2026-08-26T00:01:00Z',
  });
  // The row that actually confirms the send, buried behind the whole burst.
  const confirmingRow = {
    event_id: 'confirm-0',
    sequence_num: String(600 - BURST_LEN),
    event_type: 'user',
    payload: { message: { content: 'wake text' } },
    created_at: '2026-08-26T00:00:59Z',
  };
  // Pre-existing rows, older than the send, never containing its text — this is what the pre-Enter
  // baseline read sees, since the burst and the confirming row have not happened yet at that point.
  const tailRow = (i) => ({
    event_id: `tail-${i}`,
    sequence_num: String(600 - BURST_LEN - 1 - i),
    event_type: 'system',
    payload: { message: { content: `old activity ${i}` } },
    created_at: '2026-08-26T00:00:00Z',
  });
  const oldRows = Array.from({ length: TAIL_LEN }, (_, i) => tailRow(i));
  // 150 burst + 1 confirming + 49 tail = 200 rows, exactly CONFIRM_EVENTS_LIMIT.
  const fullFixture = [
    ...Array.from({ length: BURST_LEN }, (_, i) => burstRow(i)),
    confirmingRow,
    ...oldRows,
  ];

  await withMockCdp(
    {
      afterEnter: { composerText: '', turnCount: 4, turnCountAvailable: true },
      afterClick: { composerText: '', turnCount: 4, turnCountAvailable: true },
      initialTurnCount: 4,
      locationHref: SESSION_URL,
      // Call 0 is the pre-Enter baseline (only the pre-existing tail exists yet); every later call
      // is a confirmation-poll read, which sees the full fixture once the burst has fired and the
      // confirming row has landed — mirroring the measured production sequence.
      eventLogRaw: (call) => (call === 0 ? oldRows : fullFixture),
    },
    async (calls) => {
      const result = await sendComposerText('ws://mock', null, 'wake text', {
        submitWaitMs: 0,
        eventConfirmWaitMs: 20,
        submitPollIntervalMs: 1,
      });
      assert.deepEqual(
        { ok: result.ok, stage: result.stage, eventLog: result.eventLog },
        { ok: true, stage: 'sent-confirmed-by-event-log', eventLog: 'confirmed' },
        'the widened window must see the confirming row past the burst',
      );

      // Prove the WIDE read is what actually happened, not merely that confirmation happened
      // somehow: every event-log read in this exchange (the baseline plus the confirm poll) must
      // have requested the wide CONFIRM_EVENTS_LIMIT window.
      const eventCalls = calls.filter(
        (c) => c.method === 'Runtime.evaluate' && c.params.expression.includes('/events?limit='),
      );
      assert.ok(
        eventCalls.length >= 2,
        'expected a baseline read and at least one confirmation-poll read',
      );
      assert.ok(
        eventCalls.every((c) => /events\?limit=200\b/.test(c.params.expression)),
        'every event-log read in this send must request the wide CONFIRM_EVENTS_LIMIT window',
      );

      // Prove the counterfactual directly on this SAME fixture, rather than trusting the constant's
      // own value: the old default (20, `EVENTS_LIMIT_DEFAULT`) reading it could never have seen the
      // confirming row at all — it sits behind 150 burst rows, so a 20-row slice contains zero user
      // rows to even consider.
      const narrowSlice = fullFixture.slice(0, 20);
      assert.equal(
        narrowSlice.some((r) => r.event_type === 'user'),
        false,
        'a 20-row read of this fixture must contain zero user rows, proving the old limit could not have confirmed this send',
      );
    },
  );
});

// plan 5202 (observed 2026-10-25, claude.ai, sleeping cloud session): the send control stays
// disabled while the environment connects, Enter does nothing, and claude.ai KEEPS the draft — the
// next call then appended the same message again. These pin the clear-first / wait-for-enabled fix.
const sentRows = { composerText: '', turnCount: 5, turnCountAvailable: true };
const insertCalls = (calls) => calls.filter((c) => c.method === 'Input.insertText');
const draftReads = (calls) =>
  calls.filter(
    (c) => c.method === 'Runtime.evaluate' && c.params.expression.includes('/*composer-clear*/'),
  );

test('sendComposerText: a leftover composer draft is cleared before typing, so one copy is sent (plan 5202)', async () => {
  await withMockCdp(
    { leftoverDraft: 'stale half-sent text', afterEnter: sentRows, afterClick: sentRows },
    async (calls) => {
      const result = await sendComposerText('ws://mock', null, 'wake text', { submitWaitMs: 0 });
      assert.equal(result.ok, true);
      assert.equal(result.clearedDraftChars, 'stale half-sent text'.length);
      assert.equal(draftReads(calls).length, 1, 'cleared exactly once');
      assert.equal(insertCalls(calls).length, 1);
      assert.equal(insertCalls(calls)[0].params.text, 'wake text');
      assert.equal(
        calls.filter((c) => c.method === 'Input.dispatchKeyEvent').length,
        2,
        'one Enter pair',
      );
    },
  );
});

test('sendComposerText: a leftover draft identical to the message is reused, never typed again (plan 5202)', async () => {
  await withMockCdp(
    { leftoverDraft: 'wake text', afterEnter: sentRows, afterClick: sentRows },
    async (calls) => {
      const result = await sendComposerText('ws://mock', null, 'wake text', { submitWaitMs: 0 });
      assert.equal(result.ok, true);
      assert.equal(result.clearedDraftChars, 0);
      assert.equal(insertCalls(calls).length, 0, 'no second insert');
      assert.equal(draftReads(calls).length, 0, 'identical draft is not cleared either');
    },
  );
});

test('sendComposerText: waits while the send control is disabled, then submits exactly once (plan 5202)', async () => {
  await withMockCdp(
    { sendEnabled: (i) => i >= 2, afterEnter: sentRows, afterClick: sentRows },
    async (calls) => {
      const result = await sendComposerText('ws://mock', null, 'wake text', {
        submitWaitMs: 0,
        sendEnabledWaitMs: 5000,
        sendEnabledPollIntervalMs: 1,
      });
      assert.equal(result.ok, true);
      assert.equal(
        calls.filter((c) => c.method === 'Input.dispatchKeyEvent').length,
        2,
        'one Enter pair, only after the control enabled',
      );
      const firstEnter = calls.findIndex((c) => c.method === 'Input.dispatchKeyEvent');
      const reads = calls
        .map((c, i) => [c, i])
        .filter(
          ([c]) =>
            c.method === 'Runtime.evaluate' && c.params.expression.includes('/*send-control*/'),
        );
      assert.equal(reads.length, 3, 'two disabled reads, then the enabled one');
      assert.ok(reads.every(([, i]) => i < firstEnter));
    },
  );
});

test('sendComposerText: a null send-control read is not "enabled": keeps polling, then submits once a real read says enabled (plan 5202)', async () => {
  await withMockCdp(
    { sendEnabled: (i) => (i < 2 ? null : true), afterEnter: sentRows, afterClick: sentRows },
    async (calls) => {
      const result = await sendComposerText('ws://mock', null, 'wake text', {
        submitWaitMs: 0,
        sendEnabledWaitMs: 5000,
        sendEnabledPollIntervalMs: 1,
      });
      assert.equal(result.ok, true);
      const reads = calls.filter(
        (c) => c.method === 'Runtime.evaluate' && c.params.expression.includes('/*send-control*/'),
      );
      assert.equal(reads.length, 3, 'two null reads did not end the wait');
    },
  );
});

test('sendComposerText: a send control read that is still null at timeout is unconfirmed: no Enter, composer cleared (plan 5202)', async () => {
  await withMockCdp({ sendEnabled: null }, async (calls) => {
    const result = await sendComposerText('ws://mock', null, 'wake text', {
      submitWaitMs: 0,
      sendEnabledWaitMs: 30,
      sendEnabledPollIntervalMs: 5,
    });
    assert.equal(result.ok, false);
    assert.equal(result.stage, 'environment-still-connecting');
    assert.equal(result.composerCleared, true);
    assert.equal(
      calls.some((c) => c.method === 'Input.dispatchKeyEvent'),
      false,
    );
  });
});

test('sendComposerText: composer and send-control expressions prefer the 2026-10-25 live selectors, keep fallbacks (plan 5202)', async () => {
  await withMockCdp({ afterEnter: sentRows, afterClick: sentRows }, async (calls) => {
    await sendComposerText('ws://mock', null, 'wake text', { submitWaitMs: 0 });
    const exprs = calls
      .filter((c) => c.method === 'Runtime.evaluate')
      .map((c) => c.params.expression);
    const ctl = exprs.find((e) => e.includes('/*send-control*/'));
    assert.match(ctl, /code-prompt-input/);
    assert.match(ctl, /\[contenteditable="true"\]/);
    assert.match(ctl, /code-prompt-send/);
    assert.match(ctl, /aria-keyshortcuts="Enter"/);
    assert.match(ctl, /data-disabled/);
    assert.match(ctl, /send-button/);
  });
});

test('sendComposerText: no matching send button (found:false) keeps the old non-blocking behaviour (plan 5202)', async () => {
  await withMockCdp(
    { sendEnabled: 'absent', afterEnter: sentRows, afterClick: sentRows },
    async () => {
      const result = await sendComposerText('ws://mock', null, 'wake text', { submitWaitMs: 0 });
      assert.equal(result.ok, true);
    },
  );
});

test('sendComposerText: a send control that never enables returns environment-still-connecting and clears the composer (plan 5202)', async () => {
  await withMockCdp({ sendEnabled: false }, async (calls) => {
    const result = await sendComposerText('ws://mock', null, 'wake text', {
      submitWaitMs: 0,
      sendEnabledWaitMs: 30,
      sendEnabledPollIntervalMs: 5,
    });
    assert.equal(result.ok, false);
    assert.equal(result.stage, 'environment-still-connecting');
    assert.equal(result.composerCleared, true);
    assert.equal(
      calls.some((c) => c.method === 'Input.dispatchKeyEvent'),
      false,
      'Enter was never pressed',
    );
    assert.equal(draftReads(calls).length, 1, 'the typed draft was cleared');
  });
});

test('sendComposerText: a null draft read is retried; a later real read proceeds normally (plan 5202)', async () => {
  await withMockCdp(
    { draftReadFailures: 2, afterEnter: sentRows, afterClick: sentRows },
    async (calls) => {
      const result = await sendComposerText('ws://mock', null, 'wake text', { submitWaitMs: 0 });
      assert.equal(result.ok, true);
      assert.equal(insertCalls(calls).length, 1);
    },
  );
});

test('sendComposerText: a draft that stays unreadable returns draft-unreadable and never types (plan 5202)', async () => {
  await withMockCdp({ draftReadFailures: Infinity }, async (calls) => {
    const result = await sendComposerText('ws://mock', null, 'wake text', {
      submitWaitMs: 0,
      preEnterStateRetryBudgetMs: 0,
    });
    assert.equal(result.ok, false);
    assert.equal(result.stage, 'draft-unreadable');
    assert.equal(insertCalls(calls).length, 0, 'nothing typed onto an unread draft');
    assert.equal(
      calls.some((c) => c.method === 'Input.dispatchKeyEvent'),
      false,
    );
  });
});

test('sendComposerText: a composer the page reports absent is composer-not-found, not draft-unreadable (plan 5202)', async () => {
  await withMockCdp({ composerAbsent: true }, async (calls) => {
    const result = await sendComposerText('ws://mock', null, 'wake text', {
      submitWaitMs: 0,
      preEnterStateRetryBudgetMs: 0,
    });
    assert.equal(result.ok, false);
    assert.equal(result.stage, 'composer-not-found');
    assert.equal(insertCalls(calls).length, 0);
  });
});

test('sendComposerText: a composer missing for one read (re-render) is retried, not composer-not-found (plan 5202)', async () => {
  await withMockCdp(
    { composerAbsentReads: 1, afterEnter: sentRows, afterClick: sentRows },
    async (calls) => {
      const result = await sendComposerText('ws://mock', null, 'wake text', { submitWaitMs: 0 });
      assert.equal(result.ok, true);
      assert.equal(insertCalls(calls).length, 1);
    },
  );
});

test('sendComposerText: the fallback click uses the shared send-control lookup, not a second selector list (plan 5202)', async () => {
  await withMockCdp(
    {
      initialTurnCount: 0,
      afterEnter: { composerText: 'wake text', turnCount: 0, turnCountAvailable: true },
      afterClick: { composerText: '', turnCount: 1, turnCountAvailable: true },
    },
    async (calls) => {
      await sendComposerText('ws://mock', null, 'wake text', { submitWaitMs: 0 });
      const click = calls
        .filter((c) => c.method === 'Runtime.evaluate')
        .map((c) => c.params.expression)
        .find((e) => e.includes('button.click()'));
      assert.ok(click, 'the fallback click ran');
      assert.ok(click.includes('findSendControl(') && click.includes('sendControlEnabled('));
      assert.match(click, /code-prompt-send/);
      assert.match(click, /aria-keyshortcuts="Enter"/);
    },
  );
});

// A minimal fake DOM: nodes with attrs, children and a parent; the selector matcher handles only the
// `button[attr="v"]` / `button[type="submit"]` comma lists findSendControl uses.
function fakeNode(tag, attrs = {}, children = []) {
  const node = {
    tag,
    attrs,
    children,
    parentElement: null,
    disabled: attrs.disabled === true,
    getAttribute: (k) => (k in attrs ? String(attrs[k]) : null),
    hasAttribute: (k) => k in attrs,
    matches(sel) {
      return sel.split(',').some((part) => {
        const m = part.match(/^(\w+)\[([\w-]+)="([^"]*)"\]$/);
        return m && node.tag === m[1] && node.getAttribute(m[2]) === m[3];
      });
    },
    descendants() {
      return node.children.flatMap((c) => [c, ...c.descendants()]);
    },
    querySelector: (sel) => node.descendants().find((d) => d.matches(sel)) ?? null,
    closest: (sel) => {
      for (let n = node; n; n = n.parentElement) if (n.tag === sel) return n;
      return null;
    },
  };
  for (const c of children) c.parentElement = node;
  return node;
}

test('findSendControl: prefers code-prompt-send, scopes to the composer before the document (plan 5202)', () => {
  const enterBtn = () => fakeNode('button', { 'aria-keyshortcuts': 'Enter' });
  const strayBtn = () => fakeNode('button', { 'aria-keyshortcuts': 'Enter', 'data-disabled': '' });
  // Nearest ancestor button wins over a lookalike elsewhere in the document.
  {
    const editor = fakeNode('div', {});
    const mine = enterBtn();
    const doc = fakeNode('body', {}, [
      fakeNode('aside', {}, [strayBtn()]),
      fakeNode('section', {}, [editor, mine]),
    ]);
    assert.equal(findSendControl(editor, doc), mine);
  }
  // code-prompt-send leads inside the same container.
  {
    const editor = fakeNode('div', {});
    const sendBtn = fakeNode('button', { 'data-testid': 'code-prompt-send' });
    const box = fakeNode('div', {}, [editor, enterBtn(), sendBtn]);
    assert.equal(findSendControl(editor, fakeNode('body', {}, [box])), sendBtn);
  }
  // The editor's form submit button is found inside the form.
  {
    const editor = fakeNode('div', {});
    const submit = fakeNode('button', { type: 'submit' });
    const form = fakeNode('form', {}, [fakeNode('div', {}, [editor]), submit]);
    assert.equal(findSendControl(editor, fakeNode('body', {}, [form, enterBtn()])), submit);
  }
  // A stray document-level button sharing no ancestor with the editor short of the root is never
  // chosen (no document-wide fallback); nothing found -> null.
  {
    const editor = fakeNode('div', {});
    const body = fakeNode('body', {}, [fakeNode('section', {}, [editor]), strayBtn()]);
    assert.equal(findSendControl(editor, body), null);
    assert.equal(findSendControl(null, fakeNode('body', {}, [strayBtn()])), null);
  }
  assert.equal(findSendControl(fakeNode('div', {}), fakeNode('body', {})), null);
});

test('sendControlEnabled: disabled, aria-disabled and data-disabled presence all count as disabled (plan 5202)', () => {
  assert.equal(sendControlEnabled(fakeNode('button', {})), true);
  assert.equal(sendControlEnabled(fakeNode('button', { disabled: true })), false);
  assert.equal(sendControlEnabled(fakeNode('button', { 'aria-disabled': 'true' })), false);
  assert.equal(sendControlEnabled(fakeNode('button', { 'aria-disabled': 'false' })), true);
  assert.equal(sendControlEnabled(fakeNode('button', { 'data-disabled': '' })), false);
});

// --- openTabInProfile (plan 9344) ------------------------------------------------------------------

const ROOT = join('C:', 'chrome');
const SITE = 'https://x.example/';
const USER = 'https://user.example/';

// A browser with the rules measured on Chrome 159: a tab can be made only in the profile that is in
// front. `profiles` maps a context id to its folder, `spares` lists contexts holding a spare tab.
// No page ever answers a question here, because on a loaded computer none did.
function fakeBrowser(profiles, { front, spares = [] } = {}) {
  const tabs = new Map();
  const made = [];
  const claimed = new Set();
  let n = 0;
  const add = (browserContextId, url) => {
    const id = `t${++n}`;
    tabs.set(id, { browserContextId, url });
    return id;
  };
  for (const c of Object.keys(profiles)) add(c, USER);
  for (const c of spares) add(c, spareTabUrl(profiles[c]));
  const browser = async (method, params = {}) => {
    if (method === 'Target.getTargets')
      return { targetInfos: [...tabs].map(([targetId, t]) => ({ targetId, type: 'page', ...t })) };
    if (method === 'Target.getBrowserContexts')
      return { browserContextIds: [], defaultBrowserContextId: front };
    if (method !== 'Target.createTarget' || params.browserContextId !== front) return {};
    made.push(params);
    return { targetId: add(front, params.url) };
  };
  const page = (tab) => (method, params) => {
    assert.equal(method, 'Page.navigate');
    tab.url = params.url;
    return Promise.resolve({});
  };
  return {
    made,
    add,
    claimed,
    urls: (context) =>
      [...tabs.values()]
        .filter((t) => t.browserContextId === context)
        .map((t) => (/[?]spare-tab=/.test(t.url) ? 'spare' : t.url)),
    deps: {
      getVersionFn: async () => ({ webSocketDebuggerUrl: 'browser' }),
      withPageFn: (ws, fn) => fn({ send: ws === 'browser' ? browser : page(tabs.get(ws)) }),
      pageTargetsFn: async () => [...tabs.keys()].map((id) => ({ id, webSocketDebuggerUrl: id })),
      claimFn: (id) => (claimed.has(id) ? null : claimed.add(id) && (() => claimed.delete(id))),
    },
  };
}
const A = join(ROOT, 'Default');
const B = join(ROOT, 'Profile 3');
const FULL = Array(SPARE_TABS).fill('spare');

test('openTabInProfile: the front profile gets a background tab, and its spares back', async () => {
  const b = fakeBrowser({ A, B }, { front: 'B', spares: ['B'] });
  assert.equal((await openTabInProfile(B, SITE, b.deps)).status, 'opened');
  assert.deepEqual(b.urls('B').sort(), [USER, SITE, ...FULL].sort());
  assert.deepEqual(b.urls('A'), [USER]);
  assert.ok(b.made.every((t) => t.background === true));
});

test('openTabInProfile: any other profile uses its own spare, never an open page', async () => {
  const b = fakeBrowser({ A, B }, { front: 'A', spares: ['A', 'B', 'B'] });
  assert.equal((await openTabInProfile(B, SITE, b.deps)).status, 'opened');
  assert.deepEqual(b.urls('B'), [USER, SITE, 'spare']);
  assert.deepEqual(b.urls('A'), [USER, 'spare']);
});

test('openTabInProfile: two callers at once get a tab each', async () => {
  const b = fakeBrowser({ A, B }, { front: 'A', spares: ['B', 'B'] });
  const both = await Promise.all([
    openTabInProfile(B, `${SITE}1`, b.deps),
    openTabInProfile(B, `${SITE}2`, b.deps),
  ]);
  assert.deepEqual(
    both.map((r) => r.status),
    ['opened', 'opened'],
  );
  assert.deepEqual(b.urls('B').sort(), [USER, `${SITE}1`, `${SITE}2`]);
});

test('openTabInProfile: the claim on disk is given once and forgotten with the tab', async (t) => {
  const b = fakeBrowser({ A, B }, { front: 'A', spares: ['B'] });
  const { claimFn: _fake, ...deps } = b.deps;
  // Ids no other browser on this computer uses; the folder is the real one of this port.
  const id = `test-${process.pid}-${Date.now()}`;
  const root = join(tmpdir(), `cdp-spare-tabs-${PORT}`);
  t.after(() => rmSync(join(root, id), { recursive: true, force: true }));
  const targets = {
    targetInfos: [{ targetId: id, type: 'page', browserContextId: 'B', url: spareTabUrl(B) }],
  };
  const loads = [];
  deps.pageTargetsFn = async () => [{ id, webSocketDebuggerUrl: id }];
  deps.withPageFn = (ws, fn) =>
    fn({
      send: async (method, params) => {
        if (method === 'Target.getTargets') return targets;
        if (method === 'Target.getBrowserContexts')
          return { browserContextIds: [], defaultBrowserContextId: 'A' };
        if (method === 'Page.navigate') loads.push(params.url);
        return {};
      },
    });
  assert.equal((await openTabInProfile(B, SITE, deps)).status, 'opened');
  assert.equal((await openTabInProfile(B, `${SITE}2`, deps)).status, 'no-quiet-tab');
  assert.deepEqual(loads, [SITE]);
});

test('openTabInProfile: without a quiet tab nothing is opened anywhere', async () => {
  const taken = fakeBrowser({ A, B }, { front: 'A', spares: ['B'] });
  taken.deps.claimFn = () => null;
  for (const b of [
    fakeBrowser({ A, B }, { front: 'A' }),
    fakeBrowser({ A, B }, { front: 'B' }),
    taken,
  ]) {
    assert.deepEqual(await openTabInProfile(B, SITE, b.deps), { status: 'no-quiet-tab' });
    assert.deepEqual(b.made, []);
    assert.ok(![...b.urls('A'), ...b.urls('B')].includes(SITE));
  }
});

test("openTabInProfile: another profile's spare is never used, nor a page that only looks like one", async () => {
  const b = fakeBrowser({ A, B }, { front: 'A', spares: ['A'] });
  b.add('B', `${SITE}?spare-tab=filled:${encodeURIComponent(B)}`);
  b.add('B', `${spareTabUrl(B)}0`);
  b.add('B', spareTabUrl('%'));
  assert.deepEqual(await openTabInProfile(B, SITE, b.deps), { status: 'no-quiet-tab' });
  assert.ok(![...b.urls('A'), ...b.urls('B')].includes(SITE));
});

test('openTabInProfile: a spare that took no order is given back, and no second one is tried', async () => {
  const b = fakeBrowser({ A, B }, { front: 'A', spares: ['B', 'B'] });
  const { withPageFn } = b.deps;
  // The tab's own connection never opens in time; the browser's does.
  let tries = 0;
  b.deps.withPageFn = async (ws, fn, opts) =>
    ws === 'browser' ? withPageFn(ws, fn, opts) : void tries++;
  assert.deepEqual(await openTabInProfile(B, SITE, b.deps), { status: 'no-quiet-tab' });
  assert.deepEqual([tries, b.claimed.size], [1, 0]);
  b.deps.withPageFn = withPageFn;
  assert.equal((await openTabInProfile(B, SITE, b.deps)).status, 'opened');
  assert.equal(b.claimed.size, 1);
});

test('openTabInProfile: the page is ordered after the search is over, and all steps fit in 20 s', async () => {
  const steps = [];
  const b = fakeBrowser({ A, B }, { front: 'A', spares: ['B'] });
  const { withPageFn } = b.deps;
  let busy = 0;
  b.deps.withPageFn = async (ws, fn, opts) => {
    assert.equal(busy++, 0, 'one connection at a time');
    steps.push(opts.timeoutMs);
    const answer = await withPageFn(ws, fn, opts);
    busy--;
    return answer;
  };
  assert.equal((await openTabInProfile(B, SITE, b.deps)).status, 'opened');
  b.add('B', spareTabUrl(B, 'code'));
  await adoptLaunchedProfile(B, 'code', b.deps);
  assert.equal(steps.length, 3);
  assert.ok(steps[0] + steps[1] + steps[2] < 20_000);
  assert.ok(15_000 + steps[2] < 20_000, 'a cold start may use 15 s before this');
});

test('openTabInProfile: no named profile opens in the front one', async () => {
  const b = fakeBrowser({ A, B }, { front: 'B' });
  assert.equal((await openTabInProfile(null, SITE, b.deps)).status, 'opened');
  assert.deepEqual([b.urls('A'), b.urls('B')], [[USER], [USER, SITE]]);
});

test('openTabInProfile: without an address nothing is opened', async () => {
  const b = fakeBrowser({ A, B }, { front: 'A', spares: ['A', 'B'] });
  for (const profile of [A, B, null])
    assert.deepEqual(await openTabInProfile(profile, null, b.deps), { status: 'ready' });
  assert.deepEqual(
    [b.urls('A'), b.urls('B')],
    [
      [USER, ...FULL],
      [USER, 'spare'],
    ],
  );
});

test('openTabInProfile: no browser means nothing opened, not an error', async () => {
  assert.deepEqual(await openTabInProfile(A, SITE, { getVersionFn: async () => null }), {
    status: 'no-quiet-tab',
  });
});

test('adoptLaunchedProfile: the code tab tells the profile and becomes its first spare', async () => {
  const b = fakeBrowser({ A, B }, { front: 'B' });
  b.add('B', spareTabUrl(B, 'code'));
  assert.equal(await adoptLaunchedProfile(B, 'code', b.deps), true);
  assert.deepEqual(b.urls('B'), [USER, ...FULL]);
  assert.deepEqual(b.urls('A'), [USER]);
  // The next call for the profile is quiet, also when another one is in front.
  assert.equal((await openTabInProfile(B, SITE, b.deps)).status, 'opened');
});

test('adoptLaunchedProfile: another profile that came in front meanwhile gets no spares', async () => {
  const b = fakeBrowser({ A, B }, { front: 'A' });
  b.add('B', spareTabUrl(B, 'code'));
  assert.equal(await adoptLaunchedProfile(B, 'code', b.deps), true);
  assert.deepEqual([b.urls('A'), b.urls('B')], [[USER], [USER, 'spare']]);
});

test("adoptLaunchedProfile: another launch's code confirms nothing", async () => {
  const b = fakeBrowser({ A, B }, { front: 'B' });
  b.add('A', spareTabUrl(A, 'somebody-else'));
  const deps = { ...b.deps, pollFn: (check) => check() };
  assert.equal(await adoptLaunchedProfile(B, 'code', deps), false);
  assert.deepEqual(b.made, []);
});

test('openTabInProfile: a code tab that came too late for its launch is used by the next call', async () => {
  const b = fakeBrowser({ A, B }, { front: 'A' });
  b.add('B', spareTabUrl(B, 'late'));
  assert.equal((await openTabInProfile(B, SITE, b.deps)).status, 'opened');
  assert.deepEqual([b.urls('A'), b.urls('B')], [[USER], [USER, SITE]]);
});
