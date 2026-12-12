// The union of capture sightings two merge sides hold, shared by the render-store merge
// drivers (render-store-meta-merge-driver.mjs for `_meta.json`, and plan 6374's
// render-store-keyed-union-merge-driver.mjs for `_current.json` rows): every distinct
// sighting once, oldest `renderedAt` first, a sighting without a readable time last.
import { isDeepStrictEqual } from 'node:util';
import { parseRenderStoreTimestamp as timestamp } from './render-store-timestamp.mjs';

export function unionSightings(lists, equal = isDeepStrictEqual) {
  const sightings = [];
  for (const list of lists)
    for (const record of Array.isArray(list) ? list : [])
      if (!sightings.some((existing) => equal(existing, record))) sightings.push(record);
  return sightings.sort((a, b) => {
    const x = timestamp(a?.renderedAt),
      y = timestamp(b?.renderedAt);
    return Number.isFinite(x) ? (Number.isFinite(y) ? x - y : -1) : Number.isFinite(y) ? 1 : 0;
  });
}
