// scripts/hooks/subject-wiki-loader.mjs — the alias source of the wiki subject index (plan 1254;
// an adapter module since plan 6111, no longer a hook of its own).
//
// The generic PLATFORM + INSPECTOR analogue of chain-wiki-loader.mjs. Those subjects
// (wiki/entities/platforms/*.md — a booking platform, a scheduling platform, a
// marketplace platform, … — the inspector pages, the services and the concepts) previously had
// NO loader: they relied on the prose "pickup mapping" rule in CLAUDE.md, i.e. on the model
// remembering to read the page — the exact failure mode the loaders exist to remove.
//
// Matcher source is the page's own `aliases:` frontmatter (a curated phrase list), so
// registering a page = it lights up; no hook edit. The matching itself is the subject index's
// `aliasSource`; this module supplies what is the project's: the page dirs (subjectPageDirs) and
// the deny words. A page another source CLAIMS (today the price source claims price-inspector)
// is dropped by the index, not by a list here.
//
// Design (mirrors the sibling sources):
//   - Fires on EVERY prompt and on every reply (the Stop reopen); a subject is as often named
//     mid-thread as at the open.
//   - Injects each page AT MOST ONCE per context (one identity space shared with the path source
//     and the project's own sources, so an overlap can never double-inject).
//   - Fails OPEN + SILENT.

import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { subjectPageDirs } from './lib/loader-common.mjs';
import { aliasSource, configuredAliasDeny } from './lib/subject-index.mjs';

export { configuredAliasDeny };

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(HERE, '..', '..');

// Bare generic tokens that must NEVER fire even if a page mis-declares one as an alias (matched
// against the WHOLE normalized alias, so a real multi-word phrase containing one is unaffected).
// Mirrors chain-wiki's deny set. plan 4172: the project's OWN deny words (its record noun, and a
// product name that is also a common word in its language) are coord.config.json `wikiAliasDeny`,
// added to this set; an unreadable config adds nothing.
export const GENERIC_ALIAS_DENY = [
  'booking',
  'profile',
  'homepage',
  'price',
  'inspector',
  'platform',
];

// The alias source for `repoRoot` (default: the checkout this module lives in). `opts` reaches
// aliasSource (tests inject readDir / readFile).
export function buildSource(repoRoot = REPO_ROOT, opts = {}) {
  return aliasSource({
    source: 'subject-wiki',
    dirs: subjectPageDirs(repoRoot),
    deny: [...GENERIC_ALIAS_DENY, ...configuredAliasDeny(repoRoot)],
    ...opts,
  });
}
