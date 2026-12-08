import { getDatasetHydrationDiagnostics, listHubMemories, searchHubMemories, type HubStore } from "@serai/core";
import { z } from "zod";

// Shared by the lazy stdio schemas and the independent HTTP dispatcher.
export const nativeMemoryListShape = {
  workspaceId: z.string().optional(),
  projectId: z.string().optional(),
  actorId: z.string().optional(),
  namespace: z.string().trim().min(1).max(256).optional(),
  limit: z.number().int().min(1).max(100).optional()
};
export const nativeMemorySearchShape = {
  ...nativeMemoryListShape,
  query: z.string().trim().min(1).max(4096)
};

const AUDIENCE_TABLES = ["resource_scope_bindings", "resource_share_grants", "resource_crews", "resource_crew_members"] as const;

interface NativeMemoryReadStore extends Pick<HubStore, "snapshot"> {
  capabilities?: { backendKind?: string };
  readSourceBackendKind?: string;
  lastHydrationDegrade?: { facets?: readonly string[]; reason?: string; windowSaturated?: readonly string[] };
}

export function readNativeMemories(
  store: NativeMemoryReadStore,
  scope: { workspaceId: string; projectId?: string; actorId?: string },
  operation: "search" | "list",
  input: Record<string, unknown>
) {
  if (!scope.actorId) throw new Error("actorId is required to read hub memories.");
  const selectors = operation === "search"
    ? z.object(nativeMemorySearchShape).parse(input)
    : z.object(nativeMemoryListShape).parse(input);
  const dataset = store.snapshot();
  const hydration = store.lastHydrationDegrade;
  const diagnostics = getDatasetHydrationDiagnostics(dataset);
  const sourceBackend = store.readSourceBackendKind ?? store.capabilities?.backendKind;
  const requiresAudienceProof = diagnostics?.source === "supabase" || sourceBackend === "supabase" || sourceBackend === "mirror";
  const saturatedTables = AUDIENCE_TABLES.filter(table => hydration?.windowSaturated?.includes(table));
  const unprovenTables = requiresAudienceProof ? AUDIENCE_TABLES.filter(table => {
    const statuses = diagnostics?.tables.filter(status => status.table === table) ?? [];
    return statuses.length === 0 || statuses.some(status =>
      !["complete", "empty"].includes(status.status) ||
      (status.window !== undefined && status.returned >= status.window)
    );
  }) : [];
  // A missing private marking falls back to legacy project-shared. Never call the
  // core reader with incomplete authorization evidence, including a later refresh
  // that lost the table verdicts. Local complete stores need no hydration proof.
  if (hydration?.facets?.includes("resourceAudience") || diagnostics?.degradedFacets?.includes("resourceAudience") ||
      saturatedTables.length || unprovenTables.length) {
    return { store: "hub" as const, memories: [], degraded: {
      store: "hub" as const,
      facets: ["resourceAudience"],
      reason: "authorization_hydration_incomplete",
      withheld: true,
      tables: [...new Set([...saturatedTables, ...unprovenTables])],
      retryHint: "No memories were returned because audience authorization is incomplete. Retry after complete audience hydration; an empty result here does not mean no matching memories exist."
    } };
  }
  const memories = operation === "search"
    ? searchHubMemories(dataset, { ...selectors, ...scope, query: (selectors as { query: string }).query })
    : listHubMemories(dataset, { ...selectors, ...scope });
  const degraded = hydration?.facets?.includes("memory") ? {
    store: "hub" as const,
    facets: ["memory"],
    reason: hydration.reason ?? "refresh_degraded",
    retryHint: "Retry after hub memory hydration recovers; this result may be incomplete."
  } : undefined;
  return { store: "hub" as const, memories, ...(degraded ? { degraded } : {}) };
}
