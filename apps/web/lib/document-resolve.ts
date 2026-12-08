import { normalizeWikiPath } from "./markdown-utils";

// Resolve a wikilink `?path=` target to a visible document, mirroring how @serai/core's interlink
// resolver matches a [[target]]: exact path → normalized full path → unique basename ("name"). This
// closes the gap where the sidebar/graph showed `[[beta]]` as resolved (core matches by name) but the
// click (exact-path only) selected nothing. Resolution is ALWAYS over the viewer's already-gated
// document list, so a basename match only ever finds a document the viewer can see — no existence leak.

// A document path's basename without its directory or .md extension (the Obsidian "note name").
export function documentBasename(path: string): string {
  const file = path.split("/").pop() ?? path;
  return file.replace(/\.md$/i, "");
}

// Resolve a raw wikilink target against a gated document list. Returns the matched document, or
// undefined when nothing matches OR a basename is ambiguous (matches >1 document) — matching core's
// chooseSingle, which refuses to arbitrarily pick among same-named notes.
export function resolveDocumentByPath<T extends { id: string; path: string }>(
  documents: readonly T[],
  rawPath: string
): T | undefined {
  // Defensive: drop any in-document #fragment (the href keeps it out of ?path=, but be robust).
  const target = (rawPath.split("#")[0] ?? "").trim();
  if (!target) return undefined;

  // 1) Exact stored-path match (the original behavior).
  const exact = documents.find((document) => document.path === target);
  if (exact) return exact;

  // 2) Normalized full-path match (case / .md / leading-slash insensitive).
  const key = normalizeWikiPath(target);
  const normalized = documents.find((document) => normalizeWikiPath(document.path) === key);
  if (normalized) return normalized;

  // 3) Unique basename match ([[beta]] -> notes/beta.md). Ambiguous basenames stay unresolved.
  const targetBase = normalizeWikiPath(documentBasename(target));
  const byBasename = documents.filter((document) => normalizeWikiPath(documentBasename(document.path)) === targetBase);
  return byBasename.length === 1 ? byBasename[0] : undefined;
}
