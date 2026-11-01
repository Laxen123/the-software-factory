// Configurable prompt/Stop loader lifecycle. Content and rendering belong to callers.
import {
  markerDirFor,
  alreadyInjected,
  markInjected,
  parseSessionId,
  isRelayedAgentTurn,
  injectionEnvelope,
} from './loader-common.mjs';

export function makeWikiLoader({
  hook,
  cacheRoot,
  match,
  idOf,
  prepare = (entry) => entry,
  bytes,
  cap,
  stopEntry,
  render,
}) {
  function selectFresh(text, sessionId) {
    const markerDir = markerDirFor(cacheRoot, sessionId);
    const fresh = match(text).filter((entry) => !alreadyInjected(markerDir, idOf(entry)));
    if (fresh.length === 0) return { shown: [], overflow: 0 };
    const meta = (entry) => ({ hook, bytes: bytes(entry) });
    if (cap) return cap(fresh, markerDir, idOf, meta);
    const shown = [];
    for (const candidate of fresh) {
      let entry;
      try {
        entry = prepare(candidate);
      } catch {
        continue; // unreadable entries remain eligible for a later turn
      }
      if (!entry) continue;
      markInjected(markerDir, idOf(entry), meta(entry));
      shown.push(entry);
    }
    return { shown, overflow: 0 };
  }

  function toStopEntries(shown) {
    return (shown || []).map(stopEntry);
  }

  function evaluateHook(payload) {
    const prompt = String(payload?.prompt ?? '');
    if (!prompt || isRelayedAgentTurn(prompt)) return;
    const sessionId = parseSessionId(payload);
    const { shown, overflow } = selectFresh(prompt, sessionId);
    if (shown.length === 0) return;
    const rendered = render(shown, overflow, markerDirFor(cacheRoot, sessionId));
    if (!rendered) return;
    return injectionEnvelope(rendered.additionalContext, rendered.systemMessage);
  }

  return { selectFresh, toStopEntries, evaluateHook };
}
