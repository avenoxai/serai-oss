import type { L2CacheAttribution, L2CellOutcome } from "./types.js";

/**
 * Existing cohort attribution, shared by the run producer and offline analysis.
 * Undeclared cells retain the historical repetition-proxy fallback: the existing
 * classifier splits delivered payloads by repetition, not provider cache billing.
 * A mixture cannot be labeled as one pricing, and is therefore unknown.
 */
export function resolveCacheAttribution(cells: readonly L2CellOutcome[]): L2CacheAttribution {
  const declared = new Set<L2CacheAttribution>();
  for (const cell of cells) declared.add(cell.cacheAttribution ?? "repetition-proxy");
  if (declared.size === 0) return "repetition-proxy";
  if (declared.size > 1) return "unknown";
  return [...declared][0]!;
}
