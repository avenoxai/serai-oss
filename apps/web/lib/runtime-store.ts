import { cache } from "react";
import { createRuntimeStore, hasSupabaseRuntimeEnv, type HubDataset, type HubStoreHydrationFacetName } from "@serai/core";
import {
  getStoreSnapshot,
  invalidateRuntimeStoreSnapshots,
  runtimeSnapshotGeneration,
  type RuntimeSnapshotScopeInvalidation
} from "./runtime-snapshot-cache";
import { seedDataset } from "./runtime-dataset";

export type RuntimeRefreshInput = {
  workspaceId?: string;
  projectId?: string;
  runId?: string;
  sinceSequence?: number;
};

export type RuntimeRefreshOptions = {
  sections?: HubStoreHydrationFacetName[];
};

type RefreshableStore = ReturnType<typeof createRuntimeStore> & {
  refresh?: (input: RuntimeRefreshInput, options?: RuntimeRefreshOptions) => Promise<unknown>;
  flush?: () => Promise<void>;
};

export function getRuntimeStore(seed: HubDataset = seedDataset()): ReturnType<typeof createRuntimeStore> {
  return createRuntimeStore(seed);
}

const ALL_SECTIONS_SIGNATURE = "__all__";

function sectionSignature(sections: RuntimeRefreshOptions["sections"]): string {
  if (!sections || sections.length === 0) return ALL_SECTIONS_SIGNATURE;
  return [...new Set(sections)].sort().join("|");
}

function sectionsFromSignature(signature: string): RuntimeRefreshOptions["sections"] {
  return signature === ALL_SECTIONS_SIGNATURE ? undefined : signature.split("|") as RuntimeRefreshOptions["sections"];
}

// Which scope each hydrated store was refreshed for. flushRuntimeStore reads it so an invalidation
// can be bounded to the workspace that was actually written, without every call site having to
// repeat a scope it already handed to the loader. Weak: a store that falls out of scope must stay
// collectable, and a store built any other way simply has no entry (-> wholesale, the safe side).
const storeRefreshScopes = new WeakMap<object, RuntimeRefreshInput>();

async function loadRuntimeStoreUncached(
  input: RuntimeRefreshInput,
  sectionsSignature: string
): Promise<ReturnType<typeof createRuntimeStore>> {
  const store = getRuntimeStore() as RefreshableStore;
  if (typeof store.refresh === "function") {
    const sections = sectionsFromSignature(sectionsSignature);
    await store.refresh(input, sections ? { sections } : undefined);
  }
  storeRefreshScopes.set(store, input);
  return store;
}

// The dependency bucket a scope belongs to. Workspace granularity: see scopeInvalidationFor.
export function runtimeSnapshotScopeToken(workspaceId: string | undefined): string {
  return workspaceId ?? "";
}

// The read-snapshot cache key. Scope fields FIRST (an invalidation matches on the workspace
// prefix), then the sections signature, then this scope bucket's dependency generation — a write
// advances that generation, so the key a post-write read asks for is not the key a pre-write
// snapshot, or a still-running pre-write flight, is filed under.
export function runtimeSnapshotKey(input: RuntimeRefreshInput, sectionsSignature: string): string {
  return [
    input.workspaceId ?? "",
    input.projectId ?? "",
    input.runId ?? "",
    input.sinceSequence ?? "",
    sectionsSignature,
    `g${runtimeSnapshotGeneration(runtimeSnapshotScopeToken(input.workspaceId))}`
  ].join("|");
}

// ---------------------------------------------------------------------------------------------
// Which workspaces a flushed write can have made stale.
//
// THE HYDRATION IS NOT UNIFORMLY WORKSPACE-CONFINED. Three hydrated reads are not filtered by the
// hydrating workspace's own workspace_id, and the invalidation has to account for all three or a
// scope-targeted flush silently serves stale data:
//
//   1. `resource_share_grants` — packages/core/src/supabase/refresh.ts reads it with
//      `workspace_id.eq.<ws> OR grantee_workspace_id.eq.<ws>` (the only `.or(` read in the whole
//      hydration). Workspace B's snapshot therefore holds grant rows OWNED by workspace A, and
//      those rows are an AUTHORIZATION input — lib/dao/graph.ts `canReadResource`, lib/dao/war-room.ts
//      + lib/dao/graph.ts `redactWarRoomSnapshotForViewer` — not a display field. A grant or revoke
//      flushed under A (lib/dao/sharing.ts) MUST drop B's snapshot too, or a revoked share keeps
//      authorizing reads for the rest of the TTL. HANDLED: shareGrantWorkspaceIds() below widens
//      the tokens and the matcher to every workspace those rows name.
//   2. `owner_api_keys` — read by `owner_id`, and `kernel` is exempt from the section diet, so it
//      is on every refresh. NOT handled, and it never was: apps/web writes those rows through the
//      Supabase client directly (app/api/profile/api-keys/**, lib/owner-api-key-auth.ts), never
//      through a flushed runtime store, so no flush ever invalidated them on purpose. Bounded by
//      the TTL, same as any out-of-process writer.
//   3. `tool_call_receipts` via `ensureReceiptsLoaded` — `.in("id", chunk)` with no tenant
//      predicate (documented as a known hazard in supabase/repositories/receipts.ts). The ids come
//      from rows already hydrated for the reading workspace, so a foreign row only appears if the
//      reader's own rows reference it. NOT handled; bounded by the TTL.
//
// apps/web/test/runtime-store-invalidation.test.ts re-derives this list on every run, but only over
// the surface it actually walks: `ctx.select*("<table>"` calls in
// packages/core/src/supabase/refresh.ts and packages/core/src/supabase/repositories/receipts.ts. An
// unfiltered read added in another repository module, in supabase-store.ts's keyset readers, or
// behind a differently-named helper is INVISIBLE to that test — re-audit by hand when hydration
// moves to a new call shape or a new file.
//
// Beyond those: a write to workspace W makes W's own snapshots stale AND every workspace-agnostic
// snapshot (an unscoped hydration sees every workspace), so both buckets advance and both sets of
// entries go. Project granularity is deliberately NOT used: workspace-level rollups and
// cross-project aggregates make a project-scoped write visible to its siblings, so filtering on
// projectId would keep serving stale reads. A write whose workspace we do not know cannot be
// bounded at all — undefined here means wholesale.
// ---------------------------------------------------------------------------------------------

type ShareGrantScopeRow = { workspaceId?: unknown; granteeWorkspaceId?: unknown };

// Every workspace named by a share grant this store can see. The store's own dataset is the source
// of truth rather than the hydration scope, and that is safe because writing the table has exactly
// one funnel: `appendResourceShareGrant` (packages/core/src/supabase/repositories/sharing.ts:58-67)
// seeds `ctx.dataset.resourceShareGrants` in the SAME call that enqueues the persist, and a revoke
// (packages/core/src/sharing/orchestrators.ts:569-573) THROWS "Unknown resource share grant" when
// the row is not already in the dataset — so no flush can persist a share-grant row that
// `snapshot()` does not show. A revoke also upserts a REVOKED COPY rather than deleting, so the row
// (and its granteeWorkspaceId) survives the mutation.
//
// Consequently `[]` means "this process has no share-grant row to persist", NOT "this workspace has
// no grants": a store hydrated with a sections diet that excludes `resourceAudience` has a present
// but EMPTY `resourceShareGrants`, and returning `[]` for it is correct precisely because of the
// funnel above. (The production sharing loader is not on such a diet anyway —
// lib/dao/sharing.ts asks for `governance`, and REFRESH_SECTION_ALIASES.governance includes
// `resourceAudience`.) Only an unreadable facet — `snapshot()` throws, or the field is not an
// array — returns null, which the caller turns into a wholesale invalidation.
//
// COST, deliberately paid: this returns every workspace named by ANY visible grant on EVERY flush,
// not only when a grant was written. In a workspace with N sharing partners an unrelated write (a
// receipt append, a document edit) therefore invalidates all N buckets plus `""`. `snapshot()` is
// O(1) on every backend (store/in-memory.ts, supabase-store.ts both `return this.dataset`), so the
// cost is re-hydration, not CPU here — but it does shrink W-36-8's benefit for sharing-heavy
// workspaces. That is the safe direction: over-including a workspace costs it one re-hydration,
// under-including one serves stale authorization.
function shareGrantWorkspaceIds(store: unknown): string[] | null {
  const snapshot = (store as { snapshot?: unknown } | null | undefined)?.snapshot;
  // A store with no dataset to expose cannot have written a share grant through this process.
  if (typeof snapshot !== "function") return [];
  let grants: unknown;
  try {
    grants = (snapshot as () => { resourceShareGrants?: unknown } | undefined).call(store)
      ?.resourceShareGrants;
  } catch {
    return null;
  }
  if (grants === undefined || grants === null) return [];
  if (!Array.isArray(grants)) return null;
  const workspaceIds = new Set<string>();
  for (const grant of grants as ShareGrantScopeRow[]) {
    if (typeof grant?.workspaceId === "string" && grant.workspaceId !== "") {
      workspaceIds.add(grant.workspaceId);
    }
    if (typeof grant?.granteeWorkspaceId === "string" && grant.granteeWorkspaceId !== "") {
      workspaceIds.add(grant.granteeWorkspaceId);
    }
  }
  return [...workspaceIds];
}

function scopeInvalidationFor(
  written: RuntimeRefreshInput | undefined,
  crossWorkspaceIds: readonly string[]
): RuntimeSnapshotScopeInvalidation | undefined {
  const workspaceId = written?.workspaceId;
  if (!workspaceId) return undefined;
  const affected = new Set<string>([workspaceId, ...crossWorkspaceIds]);
  return {
    tokens: [...affected, runtimeSnapshotScopeToken(undefined)],
    matches: (key: string) => {
      const separator = key.indexOf("|");
      const entryWorkspace = separator === -1 ? key : key.slice(0, separator);
      return entryWorkspace === "" || affected.has(entryWorkspace);
    }
  };
}

const loadRuntimeStoreMemo = cache(
  (
    workspaceId: string | undefined,
    projectId: string | undefined,
    runId: string | undefined,
    sinceSequence: number | undefined,
    sectionsSignature: string
  ) => loadRuntimeStoreUncached({ workspaceId, projectId, runId, sinceSequence }, sectionsSignature)
);

export async function loadRuntimeStore(input: RuntimeRefreshInput, options?: RuntimeRefreshOptions): Promise<ReturnType<typeof createRuntimeStore>> {
  return loadRuntimeStoreMemo(
    input.workspaceId,
    input.projectId,
    input.runId,
    input.sinceSequence,
    sectionSignature(options?.sections)
  );
}

// READ-ONLY consumers only. Shares one hydrated store across requests for the same
// scope+sections within a short TTL (see lib/runtime-snapshot-cache.ts). A DAO that
// mutates the store or flushes MUST keep using loadRuntimeStore — a shared instance
// would let one request's writes race another's reads. Demo mode never shares: the
// in-memory store is cheap to build and per-request isolation keeps demo flows honest.
export async function loadRuntimeStoreSnapshot(
  input: RuntimeRefreshInput,
  options?: RuntimeRefreshOptions
): Promise<ReturnType<typeof createRuntimeStore>> {
  if (!hasSupabaseRuntimeEnv()) {
    return loadRuntimeStore(input, options);
  }
  const signature = sectionSignature(options?.sections);
  const key = runtimeSnapshotKey(input, signature);
  return getStoreSnapshot(key, () =>
    loadRuntimeStoreUncached(
      {
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        runId: input.runId,
        sinceSequence: input.sinceSequence
      },
      signature
    )
  );
}

export async function flushRuntimeStore(store: unknown, scope?: RuntimeRefreshInput): Promise<void> {
  const flush = (store as RefreshableStore).flush;
  if (typeof flush === "function") await flush.call(store);
  // A flush means durable state changed; the read snapshots for that scope are now stale. The
  // written scope is the explicit argument when a caller knows better, else the scope this exact
  // store was hydrated for, else unknown -> wholesale. NOTE: process-local. A write made by the
  // CLI, a daemon, the MCP server, or a second web replica reaches none of this, so those writers
  // are visible here only after the TTL (see lib/runtime-snapshot-cache.ts for that bound).
  const written =
    scope ?? (typeof store === "object" && store !== null ? storeRefreshScopes.get(store) : undefined);
  const crossWorkspaceIds = shareGrantWorkspaceIds(store);
  invalidateRuntimeStoreSnapshots(
    crossWorkspaceIds === null ? undefined : scopeInvalidationFor(written, crossWorkspaceIds)
  );
}
