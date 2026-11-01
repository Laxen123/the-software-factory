import { GIT_MAXBUFFER } from './child-env.mjs';

// Keep payloads as bytes: callers decide whether a blob is text.
export function readBlobBuffers(git, shas, { chunk = 256 } = {}) {
  if (!Number.isInteger(chunk) || chunk < 1) throw new Error('chunk must be a positive integer');
  const blobs = [];
  for (let start = 0; start < shas.length; ) {
    const batch = shas.slice(start, start + chunk);
    let output;
    try {
      output = git(['cat-file', '--batch'], {
        input: Buffer.from(`${batch.join('\n')}\n`),
        encoding: 'buffer',
        maxBuffer: GIT_MAXBUFFER,
      });
    } catch (error) {
      if (error.code !== 'ENOBUFS') throw error;
      if (batch.length === 1) {
        throw new Error(`git blob batch overflow for ${batch[0]}`, { cause: error });
      }
      chunk = Math.max(1, Math.floor(batch.length / 2));
      continue;
    }
    let offset = 0;
    for (const sha of batch) {
      const end = output.indexOf(10, offset);
      if (end < 0) throw new Error(`Invalid git blob batch header for ${sha}`);
      const header = output.subarray(offset, end).toString('ascii');
      offset = end + 1;
      if (header === `${sha} missing`) {
        blobs.push(null);
        continue;
      }
      const match = /^(\S+) blob (\d+)$/.exec(header);
      const size = match ? Number(match[2]) : NaN;
      if (!Number.isSafeInteger(size) || size < 0 || output[offset + size] !== 10) {
        throw new Error(`Invalid git blob batch record for ${sha}`);
      }
      blobs.push(output.subarray(offset, offset + size));
      offset += size + 1;
    }
    if (offset !== output.length) throw new Error('Unexpected trailing git blob batch output');
    start += batch.length;
  }
  return blobs;
}
