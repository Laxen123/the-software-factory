// The historical archive ledger is frozen; new annotations live on plan records.
export const PLANS_INDEX_REL = 'docs/PLANS-INDEX.md';
export const EMPTY_PLANS_INDEX =
  '# Archived plans\n\n[Docs index](INDEX.md)\n\n<!-- INDEX:PLANS-END -->\n\nMoved to `docs/superpowers/plans/archive/` once shipped or closed.\n\n';

// Preserve free-text closure notes while accepting the historical CLI prefix.
export function parseArchiveNote(note) {
  const match = String(note).match(
    /^archived (\d{4}-\d{2}-\d{2})(?: \(session [^)]*\))?(?:, (merged|reviewed branch tip) `([0-9a-f]+)`)?\.\s*([\s\S]*)$/u,
  );
  if (!match) return note ? { archiveNote: String(note) } : {};
  return {
    archivedAt: match[1],
    ...(match[3] ? { mergedSha: match[3] } : {}),
    ...(match[4] ? { archiveNote: match[4] } : {}),
  };
}
