// Compatibility readers for historical index content. Plan lists have no write API.
import { classifyPlanRel } from './build-index-lib.mjs';

export function readArchiveIndex(read) {
  const relPath = 'docs/PLANS-INDEX.md';
  try {
    return { relPath, content: read(relPath) };
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return { relPath: 'docs/INDEX.md', content: read('docs/INDEX.md') };
  }
}
export function parseGeneratedBullet(line) {
  const match = line.match(/^- (⚡?(?:🟥|🟩)) (.+) → `([^`]+\/[^`]+\.md)`$/u);
  if (!match) return null;
  const [, marker, summary, path] = match;
  const { statusFolder, category, basename } = classifyPlanRel(path);
  return { marker, summary, status: statusFolder, category, basename };
}
