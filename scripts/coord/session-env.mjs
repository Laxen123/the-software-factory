// Plans 5364 and 8871. The private environment supplies the marker to the whole
// process tree. Enforce restrictions even in a child with no thread identity.
// This does not identify a claim owner or authorize a worker to pick up a plan.
export function isCodexCloudSession(env = process.env) {
  return env?.VETAPP_CODEX_CLOUD === 'vetapp-v2';
}

export function isCloudSession(env = process.env) {
  return env?.CLAUDE_CODE_REMOTE === 'true' || isCodexCloudSession(env);
}
