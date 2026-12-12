// scripts/coord/cdp-page.mjs — the minimal Chrome DevTools Protocol (CDP) page transport.
//
// WHY it lives here (plan 4491): the cloud-environment sync (cloud-env-lib.mjs, sync-cloud-env.mjs)
// drives a signed-in claude.ai tab over CDP, and that tool ships in the public kit, so the
// transport it needs must ship too. This module is the ONE copy of the generic primitives: list the
// open page targets, open one CDP connection to a page, evaluate an expression in it, read the
// signed-in account, and poll. A project's own richer CDP client (for example one that also types
// into a composer) imports these and re-exports them instead of keeping a second copy.
//
// Contract for EVERY export here: best-effort, never throws. A dead endpoint, a closed tab, a
// malformed frame, or a socket error resolves to null / [] — callers branch on the value, never on
// an exception. That is what lets a sweep over several tabs tolerate one bad tab.
//
// Endpoint: http://127.0.0.1:<port>. The port defaults to $CDP_PORT, else DEFAULT_CDP_PORT below.
// It is deliberately NOT Chrome's usual 9222: a dedicated automation profile on its own port keeps
// a script from ever attaching to the browser a person is using day to day.
//
// Node builtins only (global fetch + global WebSocket, Node 22+); imports nothing.

/** The default debugging port of the dedicated automation Chrome. */
export const DEFAULT_CDP_PORT = '9333';

/** `http://127.0.0.1:<port>` — `port` defaults to $CDP_PORT, else DEFAULT_CDP_PORT, read at CALL
 *  time so a caller that sets the env var after import still gets it. */
export function cdpEndpoint(port = process.env.CDP_PORT || DEFAULT_CDP_PORT) {
  return `http://127.0.0.1:${port}`;
}

/** Best-effort GET of a CDP HTTP endpoint (`/json/version`, `/json/list`). null on any failure. */
export async function cdpJson(path, { timeoutMs = 2000, endpoint = cdpEndpoint() } = {}) {
  try {
    const res = await fetch(`${endpoint}${path}`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

/** Open page targets (type === 'page'); [] when the browser is down, or when `/json/list`
 *  answers with anything that is not an array (an error object, say) — never a throw. */
export async function pageTargets({ endpoint = cdpEndpoint() } = {}) {
  const list = await cdpJson('/json/list', { endpoint });
  if (!Array.isArray(list)) return [];
  return list.filter((t) => t && t.type === 'page');
}

/**
 * Open ONE CDP connection to a page target and hand it to `fn` as `{ send }`.
 *
 * A single connection matters for anything stateful: `Input.*` events go to whatever the page has
 * focused, so focusing in one call and typing in another only works while the same session is open.
 * Reads that need no state use `evaluateInPage` below, which is this with a one-shot body.
 *
 * `fn` receives `send(method, params) -> Promise<result>`; its resolved value becomes the return.
 * Any failure — socket error, timeout, a throw inside `fn` — resolves to `fallback` (default null).
 * Never throws, so a sweep over several tabs survives one bad tab.
 */
export function withPage(wsUrl, fn, { timeoutMs = 15000, fallback = null } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    let ws;
    // Declared BEFORE the try/catch below, not as a `const` after it: the catch calls
    // `finish(fallback)`, which does `clearTimeout(timer)`, and a `const` declared later would be a
    // temporal-dead-zone read there ("Cannot access 'timer' before initialization") instead of the
    // never-throws fallback. `clearTimeout(undefined)` is a safe no-op.
    let timer;
    const finish = (v) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        ws?.close();
      } catch {
        /* ignore */
      }
      resolve(v);
    };
    try {
      ws = new WebSocket(wsUrl);
    } catch {
      return finish(fallback);
    }
    timer = setTimeout(() => finish(fallback), timeoutMs);
    let id = 0;
    const pending = new Map();
    ws.onerror = () => finish(fallback);
    ws.onclose = () => finish(fallback); // a closed tab must not hang the caller
    ws.onmessage = (e) => {
      let m;
      try {
        m = JSON.parse(e.data);
      } catch {
        return; // honor the never-throws contract even on a malformed frame
      }
      if (m.id && pending.has(m.id)) {
        pending.get(m.id)(m.result ?? {});
        pending.delete(m.id);
      }
    };
    const send = (method, params = {}) =>
      new Promise((res) => {
        const i = ++id;
        pending.set(i, res);
        ws.send(JSON.stringify({ id: i, method, params }));
      });
    ws.onopen = async () => {
      try {
        finish(await fn({ send }));
      } catch {
        finish(fallback);
      }
    };
  });
}

/** Evaluate `expression` on a page ALREADY open inside `withPage` and return its value (awaiting a
 *  promise result). `Runtime.enable` is sent once per connection, not per call, so a caller that
 *  evaluates in a loop does not re-enable the domain each time. An uncaught throw inside the
 *  expression comes back as `exceptionDetails` and reads as null (unreadable). */
export async function evaluateOnPage(page, expression) {
  const { send } = page;
  if (!page._runtimeEnabled) {
    await send('Runtime.enable');
    page._runtimeEnabled = true;
  }
  const r = await send('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true,
  });
  if (r?.exceptionDetails) return null;
  return r?.result?.value ?? null;
}

/**
 * Evaluate `expression` in one page target and return its value.
 *
 * `expression` may evaluate to a promise — it is awaited and returned by value, so an async IIFE
 * doing `fetch(...)` is the normal shape. The page's own cookies apply, which is the whole point:
 * a same-origin `fetch` from a signed-in claude.ai tab reaches the web app's own API.
 *
 * Returns the value, or null on ANY failure. A null is "unreadable", never "the page said null" —
 * callers needing to tell those apart should have the expression wrap its result in an object.
 */
export function evaluateInPage(wsUrl, expression, { timeoutMs = 15000 } = {}) {
  return withPage(wsUrl, (page) => evaluateOnPage(page, expression), { timeoutMs });
}

/** The signed-in claude.ai account email for one page target, or null if unreadable. */
export function accountEmail(wsUrl) {
  const expr = `(async()=>{try{const j=await (await fetch('/api/bootstrap')).json();return (j.account||{}).email_address||null;}catch(e){return null;}})()`;
  // 10000 ms: claude.ai answered /api/bootstrap in 4.7 s on 2026-11-22 ~23:55 and every tab read
  // null under the old 4000 ms bound (infra-debt key `cdp-account-email-4s-timeout-too-short-for-slow-claude-ai`,
  // plan 6929); 10 s is about twice that measurement. No retry: callers read every tab at once
  // (`Promise.all`), so a retry would double the worst wall of the whole read.
  return evaluateInPage(wsUrl, expr, { timeoutMs: 10000 });
}

/** Poll `check` until truthy or the deadline passes; returns the last value. Never throws: a throw
 *  inside `check` counts as a falsy attempt. */
export async function pollFor(check, { timeoutMs, intervalMs }) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    let v = null;
    try {
      v = await check();
    } catch {
      v = null;
    }
    if (v) return v;
    if (Date.now() >= deadline) return v;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}
