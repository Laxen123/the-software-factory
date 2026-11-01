// Harmless offline applier. Neither the executable nor its output path is configurable.
import { readFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
const fixtureDir = dirname(fileURLToPath(import.meta.url));
const idsIndex = process.argv.indexOf('--ids');
const ids = idsIndex < 0 ? [] : process.argv[idsIndex + 1].split(',');
if (!ids.length || new Set(ids).size !== ids.length)
  throw new Error('explicit unique --ids required');
const proposal = JSON.parse(readFileSync(join(fixtureDir, 'proposal.json'), 'utf8'));
const selected = ids.map((id) => {
  const item = proposal.items.find((i) => i.id === id);
  if (!item) throw new Error(`unknown fixture id ${id}`);
  return { id, payload: item.payload };
});
const scratch = join(process.cwd(), '.scratch');
// Tests can force a different dry result without changing the approved proposal.
const override = join(scratch, 'approval-gate-fixture-dry.json');
if (process.argv.includes('--apply')) {
  mkdirSync(scratch, { recursive: true });
  writeFileSync(
    join(scratch, 'approval-gate-fixture-result.json'),
    `${JSON.stringify(selected, null, 2)}\n`,
  );
} else {
  console.log(existsSync(override) ? readFileSync(override, 'utf8') : JSON.stringify(selected));
}
