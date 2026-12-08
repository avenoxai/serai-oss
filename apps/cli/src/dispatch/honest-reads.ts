import { refreshSectionsForSupabaseTable, shouldRefreshSection, withResourceAudienceForGatedSections, type HubStoreHydrationFacetName, type RuntimeHydrationReadStatus } from "@serai/core";

import { currentHydrationTiming } from "../runtime-store.js";

export const HONEST_READ_PATHS_BY_FACET = {
  documents: ["documents", "document-search", "sources"],
  memory: ["memory:search", "memory:list"],
  skills: ["skill-list", "skill-find"],
  worklog: ["worklog"],
  scratchpad: ["scratchpad:list"],
  metrics: ["metrics", "metrics:snapshot", "metrics:trend"],
  goals: ["goals"],
  operations: ["datasets", "dataset:list", "dataset:query", "operations"],
  handoffs: ["handoffs"],
  executionControl: [
    "runs",
    "task:messages",
    "task:watch",
    "tasks-list",
    "tasks:list",
    "schedules",
    "schedules-list",
    "schedules:list",
    "fleet:status",
    "fleet:doctor",
    "lane:status",
    "triggers",
    "inbound-events",
    "war-room-snapshot"
  ],
  executionEvents: [
    "run-timeline",
    "policy-timeline",
    "fleet:status",
    "fleet:doctor",
    "war-room-snapshot"
  ],
  receipts: ["receipts", "policy-timeline"],
  resourceAudience: [
    "documents",
    "document-search",
    "memory:search",
    "memory:list",
    "skill-list",
    "skill-find",
    "war-room-snapshot"
  ],
  versionLedger: ["versions"],
  workspace: [
    "members",
    "seats",
    "projects",
    "souls",
    "crew",
    "seat-profiles",
    "seat-templates",
    "seat-template:list",
    "registrations"
  ],
  // `workspace_tuning_overrides` hydrates under the leaf `tuning` section, and a degraded
  // refresh reports the section it was CALLED with — the "governance" alias group is expanded
  // before any read and never reaches `degradedFacets`. Keying this off the alias silently
  // dropped the degraded marker from `hub tuning revisions`.
  tuning: ["tuning:revisions"]
} as const satisfies Partial<Record<HubStoreHydrationFacetName, readonly string[]>>;

export interface HydrationReadEnvelope {
  degradedFacets: string[];
  impact: "results from these facets may be stale or incomplete";
}

export interface CliHydrationDegradedEnvelope {
  facets: string[];
  tables: string[];
  reason: string;
  retryHint: string;
}

function uniqueSortedFacets(facets: readonly string[]): string[] {
  return [...new Set(facets)].sort();
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

export function buildCliHydrationDegradedEnvelope(
  degraded: {
    facets?: readonly string[];
    reason?: string;
    windowSaturated?: readonly string[];
  } | undefined,
  tableStatuses: readonly RuntimeHydrationReadStatus[] = [],
  commandSections?: readonly HubStoreHydrationFacetName[]
): CliHydrationDegradedEnvelope | undefined {
  if (!degraded) return undefined;
  // Supabase adds audience markings when a diet reads gated rows; judge degradation against
  // those effective sections, not just the dispatcher's original request.
  const effectiveSections = commandSections
    ? withResourceAudienceForGatedSections([...commandSections])
    : undefined;
  const selected = effectiveSections ? new Set(effectiveSections) : undefined;
  const relevantSection = (section: HubStoreHydrationFacetName): boolean =>
    shouldRefreshSection(selected, section) ||
    Boolean(effectiveSections?.some((chosen) => chosen !== "kernel" && shouldRefreshSection(new Set([section]), chosen)));
  const relevantTable = (table: string): boolean => {
    const sections = refreshSectionsForSupabaseTable(table);
    return sections.length === 0 || sections.some(relevantSection);
  };
  const relevantStatus = (status: RuntimeHydrationReadStatus): boolean =>
    status.facet ? relevantSection(status.facet as HubStoreHydrationFacetName) : relevantTable(status.table);
  const saturationStatusesByTable = new Map<string, RuntimeHydrationReadStatus[]>();
  for (const status of tableStatuses) {
    const existing = saturationStatusesByTable.get(status.table) ?? [];
    existing.push(status);
    saturationStatusesByTable.set(status.table, existing);
  }
  const tables = uniqueSortedFacets([
    ...(degraded.windowSaturated ?? []).filter((table) => {
      const statuses = saturationStatusesByTable.get(table);
      return !statuses?.length
        ? relevantTable(table)
        : statuses.some((status) => relevantStatus(status) && status.countsAsSaturation !== false);
    }),
    ...tableStatuses.filter((status) => status.status === "degraded" && relevantStatus(status)).map((status) => status.table)
  ]);
  const facets = uniqueSortedFacets((degraded.facets ?? []).filter((facet) =>
    relevantSection(facet as HubStoreHydrationFacetName)
  ));
  if (facets.length === 0 && tables.length === 0) return undefined;
  const saturationOnly = facets.length === 0;
  return {
    facets,
    tables,
    reason: saturationOnly ? "window_saturated" : degraded.reason ?? "refresh_degraded",
    retryHint: saturationOnly
      ? "A requested result window reached its limit; narrow the read if you need complete history."
      : "Retry after hub hydration recovers; required identity/policy facets were preserved."
  };
}

/** Attach process-wide hydration degradation to every JSON result, including mutations. */
export function attachCliHydrationDegradedEnvelope(
  payload: unknown,
  degraded: CliHydrationDegradedEnvelope | undefined
): unknown {
  if (!degraded) return payload;
  if (!isPlainRecord(payload)) return { result: payload, degraded };
  if ("degraded" in payload) return { ...payload, hydrationDegraded: degraded };
  return { ...payload, degraded };
}

function requiredFacetsForHonestReadPath(path: string): Array<keyof typeof HONEST_READ_PATHS_BY_FACET> {
  return (Object.entries(HONEST_READ_PATHS_BY_FACET) as Array<
    [keyof typeof HONEST_READ_PATHS_BY_FACET, readonly string[]]
  >).filter(([, paths]) => paths.includes(path)).map(([facet]) => facet);
}

/**
 * Adds command-local hydration honesty without changing successful clean output. The explicit
 * `degradedFacets` parameter is a test seam; production callers use the timing snapshot reset at
 * the start of each CLI dispatch.
 */
export function attachHydrationEnvelope(
  payload: unknown,
  degradedFacets: readonly string[] = currentHydrationTiming().degradedFacets
): unknown {
  const facets = uniqueSortedFacets(degradedFacets);
  if (!facets.length) return payload;
  const hydration: HydrationReadEnvelope = {
    degradedFacets: facets,
    impact: "results from these facets may be stale or incomplete"
  };
  if (!isPlainRecord(payload)) return { result: payload, hydration };
  return {
    ...payload,
    hydration: isPlainRecord(payload.hydration)
      ? { ...payload.hydration, ...hydration }
      : hydration
  };
}

/** Mark only the explicitly scoped lying read paths, and only when their required facet degraded. */
export function markHydrationDependentResult<T>(
  path: string,
  payload: T,
  degradedFacets: readonly string[] = currentHydrationTiming().degradedFacets
): T | (T & { resultConfidence: "degraded" }) {
  const facets = requiredFacetsForHonestReadPath(path);
  if (!facets.some((facet) => degradedFacets.includes(facet)) || !isPlainRecord(payload)) return payload;
  return { ...payload, resultConfidence: "degraded" } as T & { resultConfidence: "degraded" };
}

/** Replace a hydration-ambiguous lookup miss while preserving genuine clean not-found errors. */
export function possiblyDegradedNotFoundError(
  error: unknown,
  facet: HubStoreHydrationFacetName,
  degradedFacets: readonly string[] = currentHydrationTiming().degradedFacets
): unknown {
  const message = error instanceof Error ? error.message : String(error);
  if (!degradedFacets.includes(facet) || !/not found/i.test(message)) return error;
  const degraded = new Error(`possibly degraded: ${facet} failed to hydrate — retry (${message})`);
  (degraded as Error & { cause?: unknown }).cause = error;
  return degraded;
}

export function printHydrationDegradeWarning(
  degradedFacets: readonly string[] = currentHydrationTiming().degradedFacets,
  write: (text: string) => unknown = (text) => process.stderr.write(text)
): void {
  const facets = uniqueSortedFacets(degradedFacets);
  if (!facets.length) return;
  write(`[serai] degraded read: ${facets.join(", ")} — results may be incomplete\n`);
}
