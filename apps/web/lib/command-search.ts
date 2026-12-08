// Minimum query length before the command palette issues a remote document-body search.
// Below this, cmdk's local fuzzy filter still surfaces nav + agent results instantly; only the
// network doc-search is gated, so a 1-char query no longer fires a request on every keystroke.
export const DOC_SEARCH_MIN_CHARS = 2;

export function shouldRunDocSearch(query: string, open: boolean): boolean {
  return open && query.trim().length >= DOC_SEARCH_MIN_CHARS;
}
