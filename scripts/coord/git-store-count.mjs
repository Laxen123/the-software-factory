import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

// Git's defaults: https://git-scm.com/docs/git-gc#_configuration
export const DEFAULT_PACK_LIMIT = 50;
export const DEFAULT_AUTO_LIMIT = 6700;

// Git's loose-object fan-out (too_many_loose_objects in builtin/gc.c):
// https://github.com/git/git/blob/master/builtin/gc.c
// https://github.com/git/git/blob/v2.43.0/builtin/gc.c#L181-L200
const FANOUT = 256;
// The first hash byte spreads objects evenly across the fan-out. Git's own due
// check samples just 17/. On MAIN after the daily gc, this eight-folder estimate
// was 224 loose / 16 packs in 2 ms.
// Source: plan 6316's measurement table,
// docs/superpowers/plans/archive/6316-Coord-ready-board-slow-again-after-overlap-check-returned.md
// (`git count-objects -v` 162 / 16 after the 2026-11-17 gc).
const LOOSE_SAMPLE_DIRS = ['00', '20', '40', '60', '80', 'a0', 'c0', 'e0'];
// The directory holds the first two hex characters, leaving 38 for SHA-1 or 62 for SHA-256.
const LOOSE_OBJECT_NAME = /^(?:[0-9a-f]{38}|[0-9a-f]{62})$/;

export function countStoreObjects(gitDir, { readDir = readdirSync, statFile = statSync } = {}) {
  const objects = join(gitDir, 'objects');
  const entriesIn = (dir) => {
    try {
      return readDir(join(objects, dir));
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
  };

  const readPart = (read) => {
    try {
      return read();
    } catch {
      return null;
    }
  };
  const maintenanceLockTime = readPart(() => statFile(join(objects, 'maintenance.lock')).mtime);
  const packEntries = readPart(() => new Set(entriesIn('pack')));
  let packs = null;
  let kept = null;
  if (packEntries) {
    packs = 0;
    kept = 0;
    for (const name of packEntries) {
      if (!name.endsWith('.pack')) continue;
      if (packEntries.has(name.slice(0, -'.pack'.length) + '.keep')) kept++;
      else packs++;
    }
  }

  const loose = readPart(() => {
    const sampled = LOOSE_SAMPLE_DIRS.reduce((sum, dir) => sum + entriesIn(dir).length, 0);
    return sampled * (FANOUT / LOOSE_SAMPLE_DIRS.length);
  });
  const loose17 = readPart(
    () => entriesIn('17').filter((name) => LOOSE_OBJECT_NAME.test(name)).length,
  );
  return { packs, kept, loose, loose17, maintenanceLockTime };
}

// Mirrors Git's gc thresholds when the settings are known. An unreadable gc.auto
// still allows comparison against the pack limit.
export function selfTidyDue({ packs, loose17, packLimit, autoLimit }) {
  const loose17Limit = autoLimit === null ? null : Math.ceil(autoLimit / FANOUT);
  return {
    packsDue:
      (autoLimit === null || autoLimit > 0) && packLimit > 0 && packs != null && packs > packLimit,
    looseDue: autoLimit > 0 && loose17 != null && loose17 > loose17Limit,
    loose17Limit,
  };
}
