import { planStoreWrite as coordWrite, currentPlanIo } from './plan-store-ref.mjs';
// Plan lists are rendered from records. Archive annotations are metadata writes.
import { pathToFileURL } from 'node:url';
import { resolveMain } from './coord-git.mjs';
import { collectPlans } from './build-index.mjs';
import {
  renderBullet,
  renderPlansBlock,
  readFrontmatterScalar,
  PLAN_FILENAME_RX,
  ARCHIVE_FOLDER,
} from './build-index-lib.mjs';
import { parseArchiveNote } from './index-archive-row.mjs';
import { stampArchiveMetadata } from './plan-archive-meta.mjs';
import { parseFlags } from './parse-flags.mjs';

export function buildMessage(cmd, key) {
  return `docs(plans): index ${cmd} ${key}`;
}

async function mainCore(
  argv = process.argv.slice(2),
  { _resolveMain = resolveMain, _coordWrite = coordWrite, now = () => new Date() } = {},
) {
  const { cmd, positionals, flags } = parseFlags(argv, {
    label: 'index',
    subcommand: true,
    strict: {
      requireValues: true,
      usage: 'index.mjs <archive|get|list> [args]',
      subcommands: {
        add: { min: 1, max: 1 },
        move: { min: 2, max: 2 },
        remove: { min: 1, max: 1 },
        'condense-archive': { max: 0 },
        archive: { min: 1, max: 1, value: ['note'] },
        get: { min: 1, max: 1 },
        list: { max: 0 },
      },
    },
  });
  if (['add', 'move', 'remove', 'condense-archive'].includes(cmd)) {
    throw new Error(
      `${cmd} is retired: plan lists are rendered; use the plan writer or build-index --print`,
    );
  }
  const mainDir = _resolveMain();
  if (cmd === 'list' || cmd === 'get') {
    const io = currentPlanIo(mainDir);
    const { plans, errors } = collectPlans({
      lsFiles: () =>
        io.list('docs/superpowers/plans', { recursive: true }).filter((p) => p.endsWith('.md')),
      readFile: (rel) => {
        const text = io.read(rel);
        if (text === null) throw Object.assign(new Error(`missing ${rel}`), { code: 'ENOENT' });
        return text;
      },
      loadConfig: () => io.config(),
    });
    for (const error of errors) console.error(`index: ${error}`);
    const selected = cmd === 'list' ? plans : plans.filter((p) => p.basename === positionals[0]);
    if (!selected.length && cmd === 'get') {
      console.error(`index: no active plan for "${positionals[0]}"`);
      return 1;
    }
    if (cmd === 'list')
      renderPlansBlock(selected)
        .split('\n')
        .filter((line) => /^- (?:⚡)?[🟥🟩]/u.test(line))
        .forEach((line) => console.log(line));
    else selected.forEach((plan) => console.log(renderBullet(plan)));
    return 0;
  }
  const key = positionals[0];
  if (!PLAN_FILENAME_RX.test(key) || key.includes('/') || key.includes('\\')) {
    throw new Error('archive needs a plan basename');
  }
  const rel = `docs/superpowers/plans/${ARCHIVE_FOLDER}/${key}`;
  const fields = parseArchiveNote(flags.note || '');
  const today = now().toISOString().slice(0, 10);
  _coordWrite(mainDir, {
    relPaths: [rel],
    mutate: (reader) => {
      const content = reader.read(rel);
      if (content === null)
        throw new Error(`archived plan ${key} not found; move-plan to archive first`);
      return {
        [rel]: stampArchiveMetadata(content, {
          ...fields,
          archivedAt: fields.archivedAt || readFrontmatterScalar(content, 'archivedAt') || today,
        }),
      };
    },
    message: buildMessage(cmd, key),
    tool: 'index',
  });
  console.log(`index: archive ${key} — metadata committed + pushed`);
  return 0;
}

export async function main(...args) {
  try {
    return await mainCore(...args);
  } catch (error) {
    console.error('index:', error.message);
    return 2;
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  process.exit(await main());
