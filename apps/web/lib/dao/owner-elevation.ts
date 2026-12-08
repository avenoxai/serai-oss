import {
  capabilitiesForTier,
  classifyHubFailure,
  grantOwnerElevationOnStore,
  listOwnerElevationGrants,
  resolveOwnerElevation,
  revokeOwnerElevationOnStore,
  type HubDataset,
  type OwnerElevationCapability,
  type OwnerElevationGrant,
  type OwnerElevationTier,
  type ToolCallReceipt
} from "@serai/core";
import { authorizeWebViewer, WebAuthError } from "../actor-auth";
import { flushRuntimeStore, loadRuntimeStore, loadRuntimeStoreSnapshot } from "../runtime-store";
import { requireWebScope } from "../scope-resolver";
import { getRequestDbClient } from "../request-context";
import { logServerError } from "../server-log";

// The three sudo-mode tiers, weakest → strongest. `root` is full account-owner sudo.
export const OWNER_ELEVATION_TIERS: readonly OwnerElevationTier[] = ["build", "admin", "root"];

export interface OwnerElevationAgentRow {
  actorId: string;
  label: string;
  surface: string;
  // Sudo mode is on for this agent when a live grant resolves to a tier.
  enabled: boolean;
  tier: OwnerElevationTier | null;
  capabilities: OwnerElevationCapability[];
  activeGrantId: string | null;
  // Full history (active + revoked/expired), newest first, for the audit column.
  grants: OwnerElevationGrant[];
}

export interface OwnerElevationDashboard {
  source: "demo" | "supabase";
  workspaceId: string;
  projectId?: string;
  // Whether the VERIFIED viewer is the workspace owner — only the owner may grant/revoke. The UI
  // hides the controls when false; the route enforces it independently.
  canManage: boolean;
  tiers: readonly OwnerElevationTier[];
  agents: OwnerElevationAgentRow[];
}

// Hydrate the runtime store from the durable backend (Supabase/JSONL/InMemory by env). Mirrors the
// graph DAO: durable backends expose refresh(); the in-memory demo backend does not.
// Sections: reads/writes touch ownerElevationGrants + receipts (governance) and kernel arrays
// (workspaces/actors for the owner assert) only — no version-ledger involvement.
// Read-only: getOwnerElevationDashboard projects the posture purely from the snapshot
// (buildAgentRows / resolveOwnerElevation) and never flushes, so it is served from the shared read
// snapshot (short TTL). See lib/runtime-snapshot-cache.ts.
async function loadReadStore(scope: { workspaceId?: string; projectId?: string }) {
  return storeStep("owner-elevation load failed", "Could not load owner elevation.", () =>
    loadRuntimeStoreSnapshot(scope, { sections: ["governance"] }));
}

// Mutation path — withOwnerElevationOwner grants/revokes and flushes, so it keeps a per-request
// store; a shared snapshot instance would race a concurrent read.
async function loadStore(scope: { workspaceId?: string; projectId?: string }) {
  return storeStep("owner-elevation load failed", "Could not save owner elevation.", () =>
    loadRuntimeStore(scope, { sections: ["governance"] }));
}

// The route answers a thrown message as its 400 body. A runtime-store load or flush failure is
// backend text, so it is logged and replaced by fixed text; auth answers and the refusals core
// throws itself (non-owner grantor, unknown grant) never pass through here and keep their message.
async function storeStep<T>(label: string, message: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof WebAuthError) throw error;
    logServerError(label, error);
    throw Object.assign(new Error(message), { code: classifyHubFailure(error) });
  }
}

// Project every agent in the workspace with its resolved sudo-mode posture.
function buildAgentRows(dataset: HubDataset, workspaceId: string): OwnerElevationAgentRow[] {
  return dataset.actors
    .filter((actor) => actor.workspaceId === workspaceId)
    .map((actor) => {
      const resolved = resolveOwnerElevation(dataset, workspaceId, actor.id);
      return {
        actorId: actor.id,
        label: actor.displayName || actor.label || actor.id,
        surface: actor.surface,
        enabled: Boolean(resolved.tier),
        tier: resolved.tier ?? null,
        capabilities: resolved.capabilities,
        activeGrantId: resolved.grant?.id ?? null,
        grants: listOwnerElevationGrants(dataset, workspaceId, { actorId: actor.id })
      };
    })
    .sort((left, right) => left.label.localeCompare(right.label));
}

function isWorkspaceOwner(dataset: HubDataset, workspaceId: string, ownerId: string | undefined): boolean {
  const workspace = dataset.workspaces.find((item) => item.id === workspaceId);
  return Boolean(ownerId && workspace && workspace.ownerId === ownerId);
}

export async function getOwnerElevationDashboard(input: {
  workspaceId?: string;
  projectId?: string;
  actorId?: string;
}): Promise<OwnerElevationDashboard> {
  const db = await getRequestDbClient();
  const scope = await requireWebScope(db, input);
  const { workspaceId, projectId } = scope;
  const store = await loadReadStore({ workspaceId, projectId });
  const dataset = store.snapshot();

  // Read authorization (membership only — viewers may see the posture; only the owner may manage).
  const { ownerId } = await authorizeWebViewer(db, dataset, {
    workspaceId,
    projectId,
    requestedActorId: input.actorId
  });

  return {
    source: db.kind === "supabase" ? "supabase" : "demo",
    workspaceId,
    projectId,
    canManage: isWorkspaceOwner(dataset, workspaceId, ownerId),
    tiers: OWNER_ELEVATION_TIERS,
    agents: buildAgentRows(dataset, workspaceId)
  };
}

// Resolve scope + store, assert the verified viewer is the workspace owner, run `mutate`, flush,
// and return a fresh dashboard. The owner-only assertion mirrors the core grant chokepoint so the
// web layer fails closed BEFORE the store. Core derives the grantor/revoker from the acting
// principal; on the web that principal is the VERIFIED SESSION USER id (not an agent identity), so
// a seatless owner can still grant and revoke, and nothing in the request body can name the grantor.
async function withOwnerElevationOwner<T>(
  input: { workspaceId?: string; projectId?: string; actorId?: string },
  mutate: (ctx: {
    store: Awaited<ReturnType<typeof loadStore>>;
    workspaceId: string;
    projectId?: string;
    ownerId: string;
  }) => T
): Promise<{ dashboard: OwnerElevationDashboard; receipt: ToolCallReceipt; result: T }> {
  const db = await getRequestDbClient();
  const scope = await requireWebScope(db, input);
  const { workspaceId, projectId } = scope;
  const store = await loadStore({ workspaceId, projectId });
  const dataset = store.snapshot();

  const { ownerId } = await authorizeWebViewer(db, dataset, {
    workspaceId,
    projectId,
    requestedActorId: input.actorId,
    requireWrite: true
  });
  if (!isWorkspaceOwner(dataset, workspaceId, ownerId)) {
    throw new WebAuthError(403, "Only the workspace owner can manage owner elevation.");
  }

  const result = mutate({ store, workspaceId, projectId, ownerId: ownerId as string });
  await storeStep("owner-elevation flush failed", "Could not save owner elevation.", () => flushRuntimeStore(store));

  return {
    dashboard: {
      source: db.kind === "supabase" ? "supabase" : "demo",
      workspaceId,
      projectId,
      canManage: true,
      tiers: OWNER_ELEVATION_TIERS,
      agents: buildAgentRows(store.snapshot(), workspaceId)
    },
    receipt: (result as { receipt: ToolCallReceipt }).receipt,
    result
  };
}

export async function grantOwnerElevationRecord(input: {
  workspaceId?: string;
  projectId?: string;
  actorId?: string;
  targetActorId: string;
  tier: OwnerElevationTier;
  reason?: string;
}) {
  return withOwnerElevationOwner(input, ({ store, workspaceId, projectId, ownerId }) =>
    grantOwnerElevationOnStore(store, {
      workspaceId,
      projectId,
      actorId: input.targetActorId,
      tier: input.tier,
      principalId: ownerId,
      reason: input.reason
    })
  );
}

export async function revokeOwnerElevationRecord(input: {
  workspaceId?: string;
  projectId?: string;
  actorId?: string;
  grantId: string;
  reason?: string;
}) {
  return withOwnerElevationOwner(input, ({ store, workspaceId, projectId, ownerId }) =>
    revokeOwnerElevationOnStore(store, {
      workspaceId,
      projectId,
      grantId: input.grantId,
      principalId: ownerId,
      reason: input.reason
    })
  );
}

// Capability preview for the tier selector (so the UI can show "this tier unlocks …" without a round-trip).
export function capabilitiesForTierPreview(tier: OwnerElevationTier): OwnerElevationCapability[] {
  return capabilitiesForTier(tier);
}
