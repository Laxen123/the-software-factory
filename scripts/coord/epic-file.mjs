// scripts/coord/epic-file.mjs — the epic file parser (plan 6858 task 1, design section 1).
//
// An epic is one big goal, held in a tracked file under the epics folder (`EPIC_FOLDER`), one
// file per slug, that its orchestrator hand-edits and publishes. This module reads such a file into a typed value and
// NEVER throws on a malformed one: every defect is a named entry in `problems[]`, and the view
// prints each as a warning.
//
//   parseEpicFile(text, { basename }) → { slug, frontmatter, sections, steps, problems }
//   listEpicFiles(reader)             → { files: [{ slug, path, text }], problems }
//
// The `steps` grammar (plan 6858 S4): under `## Order of work`, one fenced block whose info
// string is exactly `steps`; one step per non-blank line, `<n> | <step name> | <needs>`. `<n>`
// is a positive integer, unique and strictly increasing; `<needs>` is `-` or a comma-separated
// list of EARLIER step numbers; the last line is the proof step.
//
// The slug rule is the one in plan-record.mjs (`EPIC_SLUG_RX`), imported, never copied.
//
// Generic coord-kit core: no project vocabulary.

import { frontmatterEnd, multiSectionBounds, readFrontmatterScalar } from './build-index-lib.mjs';
import { EPIC_SLUG_RX } from './plan-record.mjs';

export const EPIC_FOLDER = 'docs/superpowers/plans/1.epics';

// The valid `status` values, exactly.
export const EPIC_STATUSES = Object.freeze(['open', 'parked', 'done', 'closed-not-done']);

const REQUIRED_KEYS = Object.freeze(['epic', 'title', 'summary', 'status', 'opened']);
const OPTIONAL_KEYS = Object.freeze(['market']);

// The sections of design section 1. The first three are required; the rest are read when there.
const SECTIONS = Object.freeze([
  { key: 'goal', name: 'Goal', required: true },
  { key: 'doneWhen', name: 'Done when', required: true },
  { key: 'orderOfWork', name: 'Order of work', required: true },
  { key: 'notInThisEpic', name: 'Not in this epic', required: false },
  { key: 'provenMechanisms', name: 'Proven mechanisms', required: false },
  { key: 'openQuestions', name: 'Open questions for the operator', required: false },
  { key: 'next', name: 'Next', required: false },
  { key: 'log', name: 'Log', required: false },
]);

const POSITIVE_INT_RX = /^[1-9][0-9]*$/;

const problem = (kind, detail, extra = {}) => ({ kind, detail, ...extra });

// The slug of a file's basename (`uk-pages.md` → `uk-pages`), or null without one.
function slugOfBasename(basename) {
  const name = String(basename ?? '')
    .split(/[\\/]/)
    .pop();
  return name ? name.replace(/\.md$/i, '') : null;
}

function readFrontmatter(lines, text, problems) {
  const end = frontmatterEnd(lines);
  if (end === -1) {
    problems.push(
      problem('no-frontmatter', 'no frontmatter block (the file must open with a --- block)'),
    );
    return { frontmatter: null, bodyStart: 0 };
  }
  const seen = new Set();
  for (let i = 1; i < end; i++) {
    const m = lines[i].match(/^([A-Za-z][A-Za-z0-9_-]*):/);
    if (m) seen.add(m[1]);
  }
  for (const key of REQUIRED_KEYS)
    if (!seen.has(key))
      problems.push(problem('missing-key', `frontmatter key \`${key}\` is missing`, { key }));
  for (const key of seen)
    if (!REQUIRED_KEYS.includes(key) && !OPTIONAL_KEYS.includes(key))
      problems.push(
        problem('extra-key', `frontmatter key \`${key}\` is not one an epic file carries`, { key }),
      );
  const frontmatter = {};
  for (const key of [...REQUIRED_KEYS, ...OPTIONAL_KEYS])
    if (seen.has(key)) frontmatter[key] = readFrontmatterScalar(text, key);
  return { frontmatter, bodyStart: end + 1 };
}

// Parse the `steps` block out of the `## Order of work` section text.
function readSteps(sectionText, problems) {
  const lines = sectionText.split('\n');
  let open = -1;
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^```\s*(\S*)\s*$/);
    if (m && m[1] === 'steps') {
      open = i;
      break;
    }
  }
  if (open === -1) {
    problems.push(
      problem(
        'no-steps-block',
        'no fenced `steps` block under `## Order of work` (the info string must be exactly `steps`)',
      ),
    );
    return [];
  }
  let close = -1;
  for (let i = open + 1; i < lines.length; i++)
    if (/^```\s*$/.test(lines[i])) {
      close = i;
      break;
    }
  if (close === -1) {
    problems.push(problem('unclosed-steps-block', 'the `steps` block has no closing fence'));
    close = lines.length;
  }
  const steps = [];
  const kept = new Set();
  let last = 0;
  for (const raw of lines.slice(open + 1, close)) {
    const line = raw.trim();
    if (!line) continue;
    const parts = line.split('|').map((p) => p.trim());
    const [num, name, needsRaw] = parts;
    if (
      parts.length !== 3 ||
      !POSITIVE_INT_RX.test(num) ||
      !name ||
      !needsRaw ||
      (needsRaw !== '-' && !needsRaw.split(',').every((n) => POSITIVE_INT_RX.test(n.trim())))
    ) {
      problems.push(
        problem(
          'bad-step-line',
          `step line "${line}" is not \`<n> | <step name> | <needs>\` (n a positive integer, needs \`-\` or step numbers)`,
          { line },
        ),
      );
      continue;
    }
    const n = Number(num);
    if (kept.has(n)) {
      problems.push(problem('duplicate-step-number', `step number ${n} appears twice`, { n }));
      continue;
    }
    if (n < last) {
      problems.push(
        problem(
          'step-not-increasing',
          `step ${n} comes after step ${last} (numbers must increase)`,
          {
            n,
          },
        ),
      );
      continue;
    }
    const needs = [];
    if (needsRaw !== '-')
      for (const part of needsRaw.split(',')) {
        const dep = Number(part.trim());
        if (kept.has(dep)) needs.push(dep);
        else
          problems.push(
            problem(
              'bad-step-need',
              `step ${n} needs step ${dep}, which is not an earlier step of this file`,
              { n, need: dep },
            ),
          );
      }
    steps.push({ n, name, needs });
    kept.add(n);
    last = n;
  }
  return steps;
}

/**
 * Parse one epic file. Never throws: any input yields the value with `problems[]` naming what is
 * wrong. `steps[]` is `{ n, name, needs[] }` in file order; the last one is the proof step.
 */
export function parseEpicFile(text, { basename } = {}) {
  const problems = [];
  const body = String(text ?? '').replace(/\r\n/g, '\n');
  const lines = body.split('\n');
  const slug = slugOfBasename(basename);

  if (slug !== null && !EPIC_SLUG_RX.test(slug))
    problems.push(
      problem('bad-slug', `file name slug "${slug}" is not a lowercase slug`, { slug }),
    );

  const { frontmatter } = readFrontmatter(lines, body, problems);
  if (frontmatter) {
    if (frontmatter.status !== undefined && !EPIC_STATUSES.includes(frontmatter.status))
      problems.push(
        problem(
          'bad-status',
          `status "${frontmatter.status}" is not one of ${EPIC_STATUSES.join(', ')}`,
          { status: frontmatter.status },
        ),
      );
    if (frontmatter.epic !== undefined && slug !== null && frontmatter.epic !== slug)
      problems.push(
        problem(
          'epic-slug-mismatch',
          `frontmatter epic "${frontmatter.epic}" differs from the file name slug "${slug}"`,
          { epic: frontmatter.epic, slug },
        ),
      );
  }

  const rxByKey = new Map(
    SECTIONS.map((s) => [s.key, new RegExp(`^##[ \\t]+${s.name}[ \\t]*$`, 'i')]),
  );
  const bounds = multiSectionBounds(body, [...rxByKey.values()]);
  const sections = {};
  // A PARKED epic needs only its goal and a log line (plan 6859 sitting record, shortfall #2):
  // the order-of-work sections are not reported missing for it.
  const parked = frontmatter?.status === 'parked';
  for (const s of SECTIONS) {
    const b = bounds.get(rxByKey.get(s.key));
    if (b) sections[s.key] = body.slice(b.start, b.end).trim();
    else if (s.required && !(parked && s.key !== 'goal'))
      problems.push(
        problem('missing-section', `the \`## ${s.name}\` section is missing`, { section: s.name }),
      );
  }

  const stepProblems = [];
  const steps =
    sections.orderOfWork !== undefined ? readSteps(sections.orderOfWork, stepProblems) : [];
  for (const p of stepProblems) if (!(parked && p.kind === 'no-steps-block')) problems.push(p);
  return { slug, frontmatter, sections, steps, problems };
}

/**
 * Every `<slug>.md` directly under `EPIC_FOLDER` whose slug passes the slug rule, read through a tree
 * reader (`list(dir)` and `read(path)`, the shape `treeReaderAt` returns). Any other file in the
 * folder is one problem line, and an absent folder is zero epics.
 */
export function listEpicFiles(reader) {
  const files = [];
  const problems = [];
  let paths = [];
  try {
    paths = reader.list(EPIC_FOLDER) ?? [];
  } catch (e) {
    problems.push(problem('unreadable-folder', `${EPIC_FOLDER} could not be listed: ${e.message}`));
  }
  for (const path of paths) {
    const name = path.split('/').pop();
    const slug = /^[^/]+\.md$/.test(name) ? name.slice(0, -3) : null;
    if (slug === null || !EPIC_SLUG_RX.test(slug)) {
      problems.push(
        problem(
          'unexpected-file',
          `${path} is not an epic file (<slug>.md with a lowercase slug)`,
          {
            path,
          },
        ),
      );
      continue;
    }
    files.push({ slug, path, text: reader.read(path) ?? '' });
  }
  return { files, problems };
}
