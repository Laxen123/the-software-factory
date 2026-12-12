// scripts/coord/cdp-page.test.mjs
// Justification (new-module name-pair): cdp-page.mjs is a new module (plan 4491, the generic CDP
// transport extracted from the project's own cdp client); this is its name-paired test file. It
// pins the never-throws contract and the endpoint handling with stubbed `fetch` / `WebSocket`
// globals, never a real browser.
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import {
  cdpEndpoint,
  cdpJson,
  accountEmail,
  DEFAULT_CDP_PORT,
  evaluateInPage,
  pageTargets,
  pollFor,
  withPage,
} from './cdp-page.mjs';

function withGlobal(name, value, run) {
  const original = globalThis[name];
  globalThis[name] = value;
  return Promise.resolve()
    .then(run)
    .finally(() => {
      globalThis[name] = original;
    });
}

test('cdpEndpoint: explicit port wins, else $CDP_PORT, else the default', () => {
  assert.equal(cdpEndpoint('4567'), 'http://127.0.0.1:4567');
  const saved = process.env.CDP_PORT;
  try {
    delete process.env.CDP_PORT;
    assert.equal(cdpEndpoint(), `http://127.0.0.1:${DEFAULT_CDP_PORT}`);
    process.env.CDP_PORT = '5555';
    assert.equal(cdpEndpoint(), 'http://127.0.0.1:5555');
  } finally {
    if (saved === undefined) delete process.env.CDP_PORT;
    else process.env.CDP_PORT = saved;
  }
});

test('cdpJson / pageTargets: hit the given endpoint, keep only pages, [] / null on failure', async () => {
  const seen = [];
  await withGlobal(
    'fetch',
    async (url) => {
      seen.push(url);
      return {
        ok: true,
        json: async () => [
          { type: 'page', url: 'https://claude.ai/' },
          { type: 'service_worker', url: 'x' },
        ],
      };
    },
    async () => {
      const pages = await pageTargets({ endpoint: 'http://127.0.0.1:4567' });
      assert.deepEqual(
        pages.map((p) => p.url),
        ['https://claude.ai/'],
      );
    },
  );
  assert.deepEqual(seen, ['http://127.0.0.1:4567/json/list']);
  await withGlobal(
    'fetch',
    async () => {
      throw new Error('connection refused');
    },
    async () => {
      assert.equal(await cdpJson('/json/version', { endpoint: 'http://127.0.0.1:1' }), null);
      assert.deepEqual(await pageTargets({ endpoint: 'http://127.0.0.1:1' }), []);
    },
  );
  for (const body of [{ error: 'not a list' }, 'text', 42, [null, { type: 'page', url: 'u' }]]) {
    await withGlobal(
      'fetch',
      async () => ({ ok: true, json: async () => body }),
      async () => {
        const pages = await pageTargets({ endpoint: 'http://127.0.0.1:1' });
        assert.deepEqual(
          pages.map((p) => p.url),
          Array.isArray(body) ? ['u'] : [],
          `a /json/list body of ${JSON.stringify(body)} must not throw`,
        );
      },
    );
  }
  await withGlobal(
    'fetch',
    async () => ({ ok: false, json: async () => ({}) }),
    async () => {
      assert.equal(await cdpJson('/json/version', { endpoint: 'http://127.0.0.1:1' }), null);
    },
  );
});

test('withPage / evaluateInPage: a WebSocket constructor throw resolves the fallback, never rejects', async () => {
  await withGlobal(
    'WebSocket',
    class {
      constructor() {
        throw new Error('bad wsUrl');
      }
    },
    async () => {
      assert.equal(await withPage('ws://nowhere', async () => 'never', { fallback: 'fb' }), 'fb');
      assert.equal(await evaluateInPage('ws://nowhere', '1+1'), null);
    },
  );
});

test('evaluateInPage: returns the evaluated value over one connection; an exception reads as null', async () => {
  class FakeSocket {
    constructor() {
      setTimeout(() => this.onopen?.(), 0);
    }
    send(raw) {
      const { id, method, params } = JSON.parse(raw);
      let result = {};
      if (method === 'Runtime.evaluate') {
        result =
          params.expression === 'boom'
            ? { exceptionDetails: { text: 'x' } }
            : { result: { value: `ran:${params.expression}` } };
      }
      setTimeout(() => this.onmessage?.({ data: JSON.stringify({ id, result }) }), 0);
    }
    close() {}
  }
  await withGlobal('WebSocket', FakeSocket, async () => {
    assert.equal(await evaluateInPage('ws://fake', '40+2'), 'ran:40+2');
    assert.equal(await evaluateInPage('ws://fake', 'boom'), null);
  });
});

test('accountEmail: a claude.ai that answers after 4000 ms (its slowest measured read was 4.7 s) still yields the email', async () => {
  // The clock is mocked, so the 4000 ms answer costs no real wait. Under the old 4000 ms bound the
  // read timer (set first) fires before the answer and the email reads null.
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    class SlowSocket {
      constructor() {
        queueMicrotask(() => this.onopen?.());
      }
      send(raw) {
        const { id, method } = JSON.parse(raw);
        const reply = (result) => this.onmessage?.({ data: JSON.stringify({ id, result }) });
        if (method === 'Runtime.evaluate') {
          setTimeout(() => reply({ result: { value: 'owner@example.test' } }), 4000);
        } else queueMicrotask(() => reply({}));
      }
      close() {}
    }
    await withGlobal('WebSocket', SlowSocket, async () => {
      const read = accountEmail('ws://slow');
      await new Promise((r) => setImmediate(r)); // let the socket open and send Runtime.evaluate
      mock.timers.tick(4000);
      assert.equal(await read, 'owner@example.test');
    });
  } finally {
    mock.timers.reset();
  }
});

test('pollFor: returns the first truthy value, treats a throw as falsy, stops at the deadline', async () => {
  let n = 0;
  const v = await pollFor(
    async () => {
      n += 1;
      if (n === 1) throw new Error('not yet');
      return n >= 3 ? 'ready' : null;
    },
    { timeoutMs: 5000, intervalMs: 1 },
  );
  assert.equal(v, 'ready');
  assert.equal(n, 3);
  const never = await pollFor(async () => null, { timeoutMs: 0, intervalMs: 1 });
  assert.equal(never, null);
});
