// scripts/hooks/lib/classify-environment.mjs — which kind of session a hook payload comes from
// (plan 5397: moved here from the land-timeout hook when that hook was deleted; its last importer
// is main-checkout-rebase-guard.mjs).
//
// Both markers are the ESTABLISHED ones: `agent_id` on the payload via loader-common's shared
// parseAgentId, and the one cloud-marker contract in session-env.mjs (plan 5364 S1). `env` is a
// PARAMETER so every branch is reachable from a test without touching the host's ambient
// environment.

import { parseAgentId } from './loader-common.mjs';
import { isCloudSession } from '../../coord/session-env.mjs';

// 'subagent' (a dispatched agent, either environment), 'cloud' or 'local'.
export function classifyEnvironment(payload, env = process.env) {
  if (parseAgentId(payload)) return 'subagent';
  if (isCloudSession(env)) return 'cloud';
  return 'local';
}
