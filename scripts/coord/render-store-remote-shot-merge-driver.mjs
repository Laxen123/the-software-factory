#!/usr/bin/env node
// Plan 5604: standalone semantic merge driver; preserve source numbers and conflict text.
import { readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { isDeepStrictEqual } from 'node:util';
import { parseRenderStoreTimestamp as timestamp } from './render-store-timestamp.mjs';
const object = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value) && !JSON.isRawJSON(value);

const [basePath, oursPath, theirsPath] = process.argv.slice(2);
let inputsReadable = false;
let texts;
try {
  texts = [basePath, oursPath, theirsPath].map((path) => readFileSync(path, 'utf8'));
  inputsReadable = true;
  const [base, ours, theirs] = texts.map((text, index) => {
    const value = JSON.parse(index === 0 && !text.trim() ? '{}' : text, (key, value, ctx) =>
      typeof value === 'number' ? JSON.rawJSON(ctx.source) : value,
    );
    if (!object(value)) throw new Error('expected a JSON object');
    return value;
  });
  let winner;
  if (isDeepStrictEqual(ours, theirs) || isDeepStrictEqual(theirs, base)) winner = 1;
  else if (isDeepStrictEqual(ours, base)) winner = 2;
  else {
    const x = timestamp(ours.uploadedAt),
      y = timestamp(theirs.uploadedAt);
    if (!Number.isFinite(x) || !Number.isFinite(y) || x === y)
      throw new Error('conflicting upload timestamps');
    winner = x > y ? 1 : 2;
  }
  if (texts[winner] !== texts[1]) writeFileSync(oursPath, texts[winner]);
} catch {
  if (inputsReadable) {
    // Keep Git's markers on a text conflict; a clean text merge still needs markers
    // for the semantic conflict, using the original side texts rather than its output.
    // coord-git-repo-selector-waiver: invoked by git during its merge; git's repo-selector environment identifies the intended repository
    const merge = spawnSync('git', [
      'merge-file',
      '-L',
      'ours',
      '-L',
      'base',
      '-L',
      'theirs',
      oursPath,
      basePath,
      theirsPath,
    ]);
    if (merge.status === 0) {
      const withNewline = (text) => (text.endsWith('\n') ? text : `${text}\n`);
      writeFileSync(
        oursPath,
        `<<<<<<< ours\n${withNewline(texts[1])}=======\n${withNewline(texts[2])}>>>>>>> theirs\n`,
      );
    }
  }
  process.exitCode = 1;
}
