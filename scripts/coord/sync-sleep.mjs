// Synchronous sleep without an event loop. Invalid durations must never wait forever.
export function sleepSync(ms) {
  const duration = Number.isFinite(ms) && ms > 0 ? ms : 0;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, duration);
}
