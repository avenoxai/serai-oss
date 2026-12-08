import {
  applyGraphMutation,
  buildGraphProjection,
  buildWarRoomSnapshot,
  canReadResource,
  GOVERNANCE_SENSITIVE_MUTATIONS,
  GraphMutationAccessError,
  graphLayoutResourceId,
  hasGovernancePrivilege,
  isShareableResourceKind,
  parseGraphLayoutSnapshot,
  reconcileGraphLayout,
  redactWarRoomSnapshotForViewer,
  resolveShareTarget,
  WAR_ROOM_LIVE_WINDOW_MS,
  WAR_ROOM_SNAPSHOT_MAX_EVENTS,
  WAR_ROOM_STALE_MS,
  type GraphEdge,
  type GraphMutationInput,
  type GraphMutationResult,
  type GraphNode,
  type GraphProjection,
  type HubDataset,
  type InMemoryHubStore,
  type ReconciledGraphLayout,
  type RedactedWarRoomSnapshot,
  type ResourceViewer
} from "@serai/core";
import type { SupabaseClient } from "@supabase/supabase-js";
import { authorizeWebViewer, WebAuthError } from "../actor-auth";
import { withTimeout } from "../db";
import { flushRuntimeStore, loadRuntimeStore, loadRuntimeStoreSnapshot, type RuntimeRefreshOptions } from "../runtime-store";
import { requireWebScope } from "../scope-resolver";
import { getRequestDbClient } from "../request-context";
import {
  GraphVersionHeadCursorError,
  mintGraphVersionHeadCursor,
  verifyGraphVersionHeadCursor,
  type GraphVersionHeadCursorBinding
} from "../graph/version-head-cursor";
import type {
  GraphVersionHeadAuthority,
  GraphVersionHeadContinuation,
  GraphVersionHeadPageEnvelope
} from "../graph/version-head-pages";

export interface GraphSnapshot {
  workspaceId: string;
  projectId: string;
  head: {
    latestWarRoomSequence: number;
    // `${resourceKind}:${resourceId}` -> latest version id (the head of that lineage).
    resourceVersionHeads: Record<string, string>;
    resourceVersionHeadsAuthority: GraphVersionHeadAuthority;
    resourceVersionHeadsContinuation: GraphVersionHeadContinuation;
  };
  nodes: GraphNode[];
  edges: GraphEdge[];
  live: RedactedWarRoomSnapshot;
  // Authored layout reconciled against the live projection (Batch 12, governed-wins).
  layout: ReconciledGraphLayout;
}

// Resolve the latest persisted layout version for this viewer and reconcile it against the
// live derived projection (governed-wins: stale positions are dropped, missing nodes flagged).
// Layout is per-user, so each viewer sees only its own arrangement.
function resolveLayout(
  dataset: HubDataset,
  projection: GraphProjection,
  projectId: string,
  ownerId?: string
): ReconciledGraphLayout {
  const layoutResourceId = graphLayoutResourceId(projectId, ownerId);
  const versions = dataset.resourceVersions
    .filter((version) => version.resourceKind === "workflow-state" && version.resourceId === layoutResourceId)
    .sort((a, b) => b.version - a.version);
  const layout = versions.length > 0 ? parseGraphLayoutSnapshot(versions[0]!.snapshot) : undefined;
  return reconcileGraphLayout(layout, projection);
}

export type GraphSnapshotDaoInput = {
  workspaceId?: string;
  projectId?: string;
  actorId?: string;
  includeLive?: boolean;
};

const GRAPH_BASE_SECTIONS: RuntimeRefreshOptions["sections"] = [
  "approvals",
  "capabilities",
  "documents",
  "goals",
  "handoffs",
  "memory",
  "receipts",
  "resourceAudience",
  "skills",
  "versionLedger",
  "workspace"
];

const GRAPH_LIVE_SECTIONS: RuntimeRefreshOptions["sections"] = [...GRAPH_BASE_SECTIONS, "execution"];

// Hydrate only the facets the graph projection, version heads, layout, and optional
// live overlay consume — served from the shared read snapshot (short TTL), since the
// graph read path never mutates the store. Mutation writes still use a full per-request
// store so every mutator has the state it needs for validation and append fan-out.
async function loadGraphStore(scope: { workspaceId?: string; projectId?: string }, includeLive: boolean) {
  return loadRuntimeStoreSnapshot(scope, { sections: includeLive ? GRAPH_LIVE_SECTIONS : GRAPH_BASE_SECTIONS });
}

async function loadGraphMutationStore(scope: { workspaceId?: string; projectId?: string }) {
  return loadRuntimeStore(scope);
}

async function loadGraphContinuationStore(scope: { workspaceId: string; projectId: string }) {
  return loadRuntimeStoreSnapshot(scope, { sections: ["workspace"] });
}

const GRAPH_VERSION_HEAD_PAGE_SIZE = 300;
const GRAPH_VERSION_HEAD_RPC_DEADLINE_MS = 1500;
const VERSION_ID_SOURCE = "[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";
const VERSION_ID = new RegExp(`^${VERSION_ID_SOURCE}$`, "i");
const SHAREABLE_HEAD_KEY = new RegExp(`^(memory|skill|tool|context-source|document|fact|integration|mcp-connection):${VERSION_ID_SOURCE}$`, "i");

type GraphHeadRpcResult = {
  status: "ok" | "stale";
  digest?: string;
  heads: Record<string, string>;
  hasMore: boolean;
  nextOffset?: number;
};

type AbortableRpc = PromiseLike<{ data: unknown; error: { code?: string; message?: string } | null }> & {
  abortSignal?: (signal: AbortSignal) => PromiseLike<{ data: unknown; error: { code?: string; message?: string } | null }>;
};

export class GraphVersionHeadPageError extends Error {
  constructor(readonly kind: "stale" | "unavailable") {
    super(kind === "stale" ? "The graph continuation is stale." : "Graph continuation is temporarily unavailable.");
    this.name = "GraphVersionHeadPageError";
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseGraphHeadRpcResult(value: unknown): GraphHeadRpcResult {
  if (!isObject(value) || (value.status !== "ok" && value.status !== "stale") || !isObject(value.heads)
      || typeof value.hasMore !== "boolean") throw new GraphVersionHeadPageError("unavailable");
  if (!Object.entries(value.heads).every(([key, id]) => SHAREABLE_HEAD_KEY.test(key) && typeof id === "string" && VERSION_ID.test(id))) {
    throw new GraphVersionHeadPageError("unavailable");
  }
  if (value.status === "stale") {
    if (Object.keys(value.heads).length !== 0 || value.hasMore) throw new GraphVersionHeadPageError("unavailable");
    return { status: "stale", heads: {}, hasMore: false };
  }
  if (typeof value.digest !== "string" || !/^[0-9a-f]{64}$/.test(value.digest)) {
    throw new GraphVersionHeadPageError("unavailable");
  }
  const nextOffset = value.nextOffset;
  if (value.hasMore && (!Number.isSafeInteger(nextOffset) || Number(nextOffset) < 1 || Number(nextOffset) > 100000)) {
    throw new GraphVersionHeadPageError("unavailable");
  }
  if (Object.keys(value.heads).length > GRAPH_VERSION_HEAD_PAGE_SIZE) throw new GraphVersionHeadPageError("unavailable");
  return {
    status: "ok",
    digest: value.digest,
    heads: value.heads as Record<string, string>,
    hasMore: value.hasMore,
    ...(value.hasMore ? { nextOffset: Number(nextOffset) } : {})
  };
}

async function callGraphHeadRpc(
  client: SupabaseClient,
  input: { workspaceId: string; projectId: string; offset: number; expectedDigest?: string; signal?: AbortSignal }
): Promise<GraphHeadRpcResult> {
  if (input.signal?.aborted) throw new DOMException("Aborted", "AbortError");
  const controller = new AbortController();
  const relayAbort = () => controller.abort();
  input.signal?.addEventListener("abort", relayAbort, { once: true });
  if (input.signal?.aborted) controller.abort();
  try {
    const query = client.rpc("graph_version_head_page", {
      p_workspace_id: input.workspaceId,
      p_project_id: input.projectId,
      p_offset: input.offset,
      p_limit: GRAPH_VERSION_HEAD_PAGE_SIZE,
      p_expected_digest: input.expectedDigest ?? null
    }) as unknown as AbortableRpc;
    const promise = typeof query.abortSignal === "function" ? query.abortSignal(controller.signal) : query;
    const result = await withTimeout(
      promise,
      GRAPH_VERSION_HEAD_RPC_DEADLINE_MS,
      "Graph version-head RPC timed out.",
      () => controller.abort()
    );
    if (input.signal?.aborted) throw new DOMException("Aborted", "AbortError");
    if (result.error) {
      if (result.error.code === "42501") throw new WebAuthError(403, "You do not have access to this graph scope.");
      throw new GraphVersionHeadPageError("unavailable");
    }
    return parseGraphHeadRpcResult(result.data);
  } catch (error) {
    if (input.signal?.aborted) throw new DOMException("Aborted", "AbortError");
    if (error instanceof WebAuthError || error instanceof GraphVersionHeadPageError) throw error;
    throw new GraphVersionHeadPageError("unavailable");
  } finally {
    input.signal?.removeEventListener("abort", relayAbort);
  }
}

function computeDemoVersionHeads(
  dataset: HubDataset,
  viewer: ResourceViewer,
  workspaceId: string,
  projectId: string
): Record<string, string> {
  const heads = new Map<string, { version: number; id: string }>();
  for (const version of dataset.resourceVersions) {
    if (version.workspaceId !== workspaceId) continue;
    if (version.projectId && version.projectId !== projectId) continue;
    if (isShareableResourceKind(version.resourceKind)) {
      let target: ReturnType<typeof resolveShareTarget>;
      try {
        target = resolveShareTarget(dataset, { workspaceId, projectId, resourceKind: version.resourceKind, resourceId: version.resourceId });
      } catch { continue; }
      if (!canReadResource({ marking: target.marking, viewer, grants: dataset.resourceShareGrants, requiredPermission: "read" })) continue;
    }
    const key = `${version.resourceKind}:${version.resourceId}`;
    const current = heads.get(key);
    if (!current || version.version > current.version) {
      heads.set(key, { version: version.version, id: version.id });
    }
  }
  return Object.fromEntries([...heads.entries()].map(([key, value]) => [key, value.id]));
}

function computeNonShareableVersionHeads(dataset: HubDataset, workspaceId: string, projectId: string): Record<string, string> {
  const heads = new Map<string, { version: number; id: string }>();
  for (const version of dataset.resourceVersions) {
    if (version.workspaceId !== workspaceId || (version.projectId && version.projectId !== projectId)
      || isShareableResourceKind(version.resourceKind)) continue;
    const key = `${version.resourceKind}:${version.resourceId}`;
    const prior = heads.get(key);
    if (!prior || version.version > prior.version) heads.set(key, { version: version.version, id: version.id });
  }
  return Object.fromEntries([...heads].map(([key, value]) => [key, value.id]));
}

function cursorBinding(input: {
  workspaceId: string;
  projectId: string;
  ownerId?: string;
  actorId: string;
}): GraphVersionHeadCursorBinding {
  if (!input.ownerId) throw new GraphVersionHeadPageError("unavailable");
  return { workspaceId: input.workspaceId, projectId: input.projectId, ownerId: input.ownerId, actorId: input.actorId };
}

async function buildVersionHeadPageOne(input: {
  source: "demo" | "supabase";
  dataset: HubDataset;
  viewer: ResourceViewer;
  actorId: string;
  ownerId?: string;
  client?: SupabaseClient;
  workspaceId: string;
  projectId: string;
}): Promise<GraphVersionHeadPageEnvelope> {
  if (input.source === "demo") {
    return {
      resourceVersionHeads: computeDemoVersionHeads(input.dataset, input.viewer, input.workspaceId, input.projectId),
      resourceVersionHeadsAuthority: { status: "complete", proof: "demo", resourceScopeBindings: "demo", unprovenResourcesOmitted: false },
      resourceVersionHeadsContinuation: { status: "complete" }
    };
  }
  const nonShareable = computeNonShareableVersionHeads(input.dataset, input.workspaceId, input.projectId);
  try {
    if (!input.client) throw new GraphVersionHeadPageError("unavailable");
    const page = await callGraphHeadRpc(input.client, { workspaceId: input.workspaceId, projectId: input.projectId, offset: 0 });
    if (page.status !== "ok" || !page.digest) throw new GraphVersionHeadPageError("unavailable");
    if (!page.hasMore) {
      return {
        resourceVersionHeads: { ...nonShareable, ...page.heads },
        resourceVersionHeadsAuthority: { status: "complete", proof: "rls-visible-set", resourceScopeBindings: "current-target-rls", unprovenResourcesOmitted: false },
        resourceVersionHeadsContinuation: { status: "complete" }
      };
    }
    const nextCursor = mintGraphVersionHeadCursor({
      digest: page.digest,
      offset: page.nextOffset!,
      binding: cursorBinding(input)
    });
    return {
      resourceVersionHeads: { ...nonShareable, ...page.heads },
      resourceVersionHeadsAuthority: { status: "partial", proof: "rls-visible-set", resourceScopeBindings: "current-target-rls", unprovenResourcesOmitted: true },
      resourceVersionHeadsContinuation: { status: "incomplete", nextCursor }
    };
  } catch (error) {
    if (error instanceof WebAuthError) throw error;
    return {
      resourceVersionHeads: nonShareable,
      resourceVersionHeadsAuthority: { status: "partial", proof: "partial", resourceScopeBindings: "partial", unprovenResourcesOmitted: true },
      resourceVersionHeadsContinuation: { status: "retryable" }
    };
  }
}

function emptyLiveSnapshot(workspaceId: string, projectId: string): RedactedWarRoomSnapshot {
  return {
    generatedAt: new Date().toISOString(),
    workspaceId,
    projectId,
    liveItems: [],
    events: [],
    executionLogs: [],
    latestSequence: 0,
    window: {
      liveWindowMinutes: WAR_ROOM_LIVE_WINDOW_MS / 60000,
      staleAfterMinutes: WAR_ROOM_STALE_MS / 60000,
      maxEvents: WAR_ROOM_SNAPSHOT_MAX_EVENTS
    },
    truncated: false
  };
}

export async function graphSnapshotRecord(
  input: GraphSnapshotDaoInput
): Promise<{ source: "demo" | "supabase"; snapshot: GraphSnapshot; actorId: string }> {
  const db = await getRequestDbClient();
  const scope = await requireWebScope(db, input);
  const { workspaceId, projectId } = scope;
  if (!projectId) throw new Error("Project not found.");
  const includeLive = input.includeLive ?? true;
  const store = await loadGraphStore({ workspaceId, projectId }, includeLive);
  const dataset = store.snapshot();

  const { viewer, actorId, ownerId } = await authorizeWebViewer(db, dataset, { workspaceId, projectId, requestedActorId: input.actorId });
  const projection = buildGraphProjection(dataset, { workspaceId, projectId }, { viewer });
  const warSnapshot = includeLive ? buildWarRoomSnapshot(dataset, { workspaceId, projectId }) : undefined;
  const live = warSnapshot
    ? redactWarRoomSnapshotForViewer(warSnapshot, viewer, { grants: dataset.resourceShareGrants })
    : emptyLiveSnapshot(workspaceId, projectId);
  const versionHeads = await buildVersionHeadPageOne({
    source: db.kind,
    dataset,
    viewer,
    actorId,
    ownerId,
    client: db.kind === "supabase" ? db.client : undefined,
    workspaceId,
    projectId
  });

  return {
    source: db.kind === "supabase" ? "supabase" : "demo",
    actorId,
    snapshot: {
      workspaceId,
      projectId,
      head: {
        latestWarRoomSequence: live.latestSequence,
        resourceVersionHeads: versionHeads.resourceVersionHeads,
        resourceVersionHeadsAuthority: versionHeads.resourceVersionHeadsAuthority,
        resourceVersionHeadsContinuation: versionHeads.resourceVersionHeadsContinuation
      },
      nodes: projection.nodes,
      edges: projection.edges,
      live,
      layout: resolveLayout(dataset, projection, projectId, viewer.ownerId)
    }
  };
}

// The sole canvas write path (Batch 11). Hydrates the durable store, routes the gesture
// through the unified envelope (applyGraphMutation → receipt + version + war-room event),
// flushes, and returns a fresh redacted GraphSnapshot so the client can reconcile. For
// upsert_policy_rule, core also writes the real workspace draft policy_bundles/policy_rules
// rows before this flush; the web gesture never auto-activates that draft. Errors
// (GraphMutationConflictError / GraphMutationValidationError) propagate to the route, which
// maps them to 409 / 400.
export async function applyGraphMutationRecord(
  input: GraphMutationInput
): Promise<{ source: "demo" | "supabase"; result: GraphMutationResult; snapshot: GraphSnapshot }> {
  const db = await getRequestDbClient();
  const scope = await requireWebScope(db, { workspaceId: input.workspaceId, projectId: input.projectId });
  if (!scope.projectId) throw new Error("Project not found.");
  const workspaceId = scope.workspaceId;
  const projectId = scope.projectId;
  const store = await loadGraphMutationStore({ workspaceId, projectId });

  // Authorization wall (finding #1): the store bypasses RLS in supabase mode, so identity
  // and membership are enforced here from the VERIFIED session — the acting actor is bound
  // to the authenticated owner, never taken from client input. Demo mode keeps the public
  // client actor.
  const { viewer, actorId, ownerId } = await authorizeWebViewer(db, store.snapshot(), {
    workspaceId,
    projectId,
    requestedActorId: input.actorId,
    requireWrite: true
  });
  // Governance-sensitive gestures (deciding approvals, editing policy gates) require
  // owner/admin authority. Self-service mutators carry their own guard.
  if (GOVERNANCE_SENSITIVE_MUTATIONS.has(input.mutationType) && !hasGovernancePrivilege(viewer.role)) {
    throw new GraphMutationAccessError(input.mutationType, viewer.role);
  }

  // Attribute the write to the session-bound actor. Layout is per-user: inject the resolved
  // owner so save_layout writes to this seat's own lineage (no spoofing another's layout).
  const effectiveInput: GraphMutationInput =
    input.mutationType === "save_layout"
      ? { ...input, workspaceId, projectId, actorId, params: { ...input.params, ownerId: viewer.ownerId } }
      : { ...input, workspaceId, projectId, actorId };
  const result = applyGraphMutation(store as unknown as InMemoryHubStore, effectiveInput);
  await flushRuntimeStore(store);

  const dataset = store.snapshot();
  // viewer identity is stable across the mutation; reuse it for the post-write redaction.
  const projection = buildGraphProjection(
    dataset,
    { workspaceId, projectId },
    { viewer }
  );
  const warSnapshot = buildWarRoomSnapshot(dataset, { workspaceId, projectId });
  const live = redactWarRoomSnapshotForViewer(warSnapshot, viewer, { grants: dataset.resourceShareGrants });
  const versionHeads = await buildVersionHeadPageOne({
    source: db.kind,
    dataset,
    viewer,
    actorId,
    ownerId,
    client: db.kind === "supabase" ? db.client : undefined,
    workspaceId,
    projectId
  });

  return {
    source: db.kind === "supabase" ? "supabase" : "demo",
    result,
    snapshot: {
      workspaceId,
      projectId,
      head: {
        latestWarRoomSequence: warSnapshot.latestSequence,
        resourceVersionHeads: versionHeads.resourceVersionHeads,
        resourceVersionHeadsAuthority: versionHeads.resourceVersionHeadsAuthority,
        resourceVersionHeadsContinuation: versionHeads.resourceVersionHeadsContinuation
      },
      nodes: projection.nodes,
      edges: projection.edges,
      live,
      layout: resolveLayout(dataset, projection, projectId, viewer.ownerId)
    }
  };
}

export async function graphVersionHeadPageRecord(input: {
  workspaceId?: string;
  projectId?: string;
  actorId?: string;
  cursor: string;
  signal?: AbortSignal;
}): Promise<GraphVersionHeadPageEnvelope> {
  const db = await getRequestDbClient();
  const scope = await requireWebScope(db, { workspaceId: input.workspaceId, projectId: input.projectId });
  if (!scope.projectId) throw new Error("Project not found.");
  const workspaceId = scope.workspaceId;
  const projectId = scope.projectId;
  if (db.kind !== "supabase") throw new GraphVersionHeadCursorError();
  const store = await loadGraphContinuationStore({ workspaceId, projectId });
  const { actorId, ownerId } = await authorizeWebViewer(db, store.snapshot(), {
    workspaceId,
    projectId,
    requestedActorId: input.actorId
  });
  const binding = cursorBinding({ workspaceId, projectId, actorId, ownerId });
  let cursor;
  try {
    cursor = verifyGraphVersionHeadCursor(input.cursor, binding);
  } catch (error) {
    if (error instanceof GraphVersionHeadCursorError) throw error;
    throw new GraphVersionHeadPageError("unavailable");
  }
  const page = await callGraphHeadRpc(db.client, {
    workspaceId,
    projectId,
    offset: cursor.offset,
    expectedDigest: cursor.digest,
    signal: input.signal
  });
  if (page.status === "stale") throw new GraphVersionHeadPageError("stale");
  if (page.digest !== cursor.digest) throw new GraphVersionHeadPageError("unavailable");
  if (!page.hasMore) {
    return {
      resourceVersionHeads: page.heads,
      resourceVersionHeadsAuthority: { status: "complete", proof: "rls-visible-set", resourceScopeBindings: "current-target-rls", unprovenResourcesOmitted: false },
      resourceVersionHeadsContinuation: { status: "complete" }
    };
  }
  let nextCursor: string;
  try {
    nextCursor = mintGraphVersionHeadCursor({ digest: cursor.digest, offset: page.nextOffset!, binding });
  } catch {
    throw new GraphVersionHeadPageError("unavailable");
  }
  return {
    resourceVersionHeads: page.heads,
    resourceVersionHeadsAuthority: { status: "partial", proof: "rls-visible-set", resourceScopeBindings: "current-target-rls", unprovenResourcesOmitted: true },
    resourceVersionHeadsContinuation: { status: "incomplete", nextCursor }
  };
}
