import { posix } from 'node:path';
import { stripJsCommentsAndStrings } from './write-lint-common.mjs';

// Resolve relative import targets against the importer's directory.
export function extractLocalImportTargets(source, fromRel = '') {
  const fromDir = posix.dirname(fromRel); // '' → '.', so a top-level importer needs no fallback
  const targets = new Set();
  const src = String(source ?? '');
  // Keep specifiers readable while blanking comments. Import-shaped strings may
  // over-report; filtering them would also lose imports in template interpolations.
  // Callers must tolerate phantom targets.
  const code = stripJsCommentsAndStrings(src, { blankStrings: false });
  const re = /\b(?:from\s+|import\s*\(\s*|import\s+)(['"])(\.[^'"]+)\1/g;
  let m;
  while ((m = re.exec(code))) {
    const target = posix.join(fromDir, m[2]); // posix.join normalizes the ../ segments
    if (target) targets.add(target);
  }
  return [...targets];
}
