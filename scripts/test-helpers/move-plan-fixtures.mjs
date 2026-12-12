// Shared fixtures for the paired and daily-only test siblings (plan 5687).

import { isolatedRepoFactory, runTool } from './isolated-plan-repo.mjs';
import { createMovePlanTestSupport } from '../coord/move-plan-test-support.mjs';

const DEFAULT_SEG = '';

const { makeRepoWithPlan, makeIsolatedRepo, runMovePlan } = createMovePlanTestSupport({
  isolatedRepoFactory,
  runTool,
});

export { DEFAULT_SEG, makeRepoWithPlan, makeIsolatedRepo, runMovePlan };
