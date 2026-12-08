/**
 * L5: exact/prefix filters for the `hub tools` catalog listing.
 *
 * `hub tools` returned the whole scoped catalog with no way to narrow it, so an operator or agent
 * that already knew the provider or the name prefix had to pipe the payload through jq. This is the
 * CLI twin of the `hub_list_tools` filters in `apps/mcp-server/src/tools/tools.ts`; the ~15 lines are
 * duplicated deliberately because `apps/cli` does not import from `@serai/mcp-server`, and adding a
 * new `@serai/core` export would break the hub shim until core's dist rebuilds.
 */
export interface ToolCatalogListFilter {
  provider?: string;
  namespace?: string;
  namePrefix?: string;
  nameContains?: string;
  /** Exact tool name, not a provider alias. */
  name?: string;
  /** Case-insensitive name substring; deliberately not semantic search. */
  query?: string;
}

type ToolCatalogFilterFacet = { name: string; provider: string; namespace?: string };

function normalizedFilterTerm(value: string | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim().toLowerCase();
  return trimmed.length > 0 ? trimmed : undefined;
}

/** The filters that actually narrowed the list, normalized, for echoing back to the caller. */
export function appliedToolCatalogFilter(filter: ToolCatalogListFilter): ToolCatalogListFilter | undefined {
  const applied: ToolCatalogListFilter = {};
  const provider = normalizedFilterTerm(filter.provider);
  const namespace = normalizedFilterTerm(filter.namespace);
  const namePrefix = normalizedFilterTerm(filter.namePrefix);
  const nameContains = normalizedFilterTerm(filter.nameContains);
  if (provider) applied.provider = provider;
  if (namespace) applied.namespace = namespace;
  if (namePrefix) applied.namePrefix = namePrefix;
  if (nameContains) applied.nameContains = nameContains;
  // Explicit blank discovery input must not silently expand into the whole catalog.
  if (filter.name !== undefined) applied.name = filter.name.trim().toLowerCase();
  if (filter.query !== undefined) applied.query = filter.query.trim().toLowerCase();
  return Object.keys(applied).length > 0 ? applied : undefined;
}

/** AND-composed, case-insensitive catalog narrowing. */
export function filterToolCatalogEntries<T>(
  entries: readonly T[],
  filter: ToolCatalogListFilter,
  select: (entry: T) => ToolCatalogFilterFacet
): T[] {
  const applied = appliedToolCatalogFilter(filter);
  if (!applied) return [...entries];
  return entries.filter((entry) => {
    const facet = select(entry);
    const name = facet.name.toLowerCase();
    if (applied.name !== undefined && (!applied.name || name !== applied.name)) return false;
    if (applied.query !== undefined && (!applied.query || !name.includes(applied.query))) return false;
    if (applied.provider && String(facet.provider).toLowerCase() !== applied.provider) return false;
    if (applied.namespace && String(facet.namespace ?? "").toLowerCase() !== applied.namespace) return false;
    if (applied.namePrefix && !name.startsWith(applied.namePrefix)) return false;
    if (applied.nameContains && !name.includes(applied.nameContains)) return false;
    return true;
  });
}

/** Bound the existing route-plan shape without silently losing the matched count. */
export function boundToolCatalogEntries<T>(
  entries: readonly T[],
  selectName: (entry: T) => string,
  requestedLimit: unknown = 16
): { tools: T[]; limit: number; returned: number; truncated: boolean } {
  if (typeof requestedLimit !== "number" || !Number.isInteger(requestedLimit) || requestedLimit < 1) {
    throw new Error("hub tools --limit must be a positive integer (maximum 100).");
  }
  const limit = Math.min(100, requestedLimit);
  const tools = [...entries].sort((a, b) => selectName(a).localeCompare(selectName(b))).slice(0, limit);
  return { tools, limit, returned: tools.length, truncated: tools.length < entries.length };
}
