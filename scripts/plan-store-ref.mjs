#!/usr/bin/env node
import { main } from './coord/plan-store-ref.mjs';
try {
  process.exitCode = main(process.argv.slice(2));
} catch (error) {
  console.error(
    JSON.stringify({
      error: error.message,
      code: error.code || 'plan-store-error',
      publishedSha: error.publishedSha || null,
    }),
  );
  process.exitCode = 1;
}
