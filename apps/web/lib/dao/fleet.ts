import {
  buildFleetOverview,
  computeFleetHygiene,
  findFleetGroup,
  reapWorkflowRunsOnStore,
  DEFAULT_FLEET_STALE_HOURS,
  type AgentSurface,
  type DelegationMessage,
  type FleetGroup,
  type FleetHygieneReport,
  type FleetOverview,
  type HubDataset,
  type ReapWorkflowRunsResult,
  type WorkflowTaskStore
} from "@serai/core";
import { authorizeWebViewer, WebAuthError } from "../actor-auth";
import { getRequestDbClient } from "../request-context";
import { flushRuntimeStore, loadRuntimeStore, loadRuntimeStoreSnapshot } from "../runtime-store";
import { requireWebScope } from "../scope-resolver";

// Fleet web surface (fleet-view.v1): pure projection DAOs over the execution facet,
// plus the one write path — the run reaper — gated on a write-capable (editor+) seat.
// Membership is enforced through authorizeWebViewer (the runtime store runs
// service-role and bypasses RLS, so the app layer is the wall).

export const FLEET_REAP_STALE_HOURS = DEFAULT_FLEET_STALE_HOURS;
const MIN_STALE_HOURS = 1;
const MAX_STALE_HOURS = 720;

// Read path — the two projection dashboards. getFleetDashboard runs the reaper in DRY-RUN only
// (reapWorkflowRunsOnStore with dryRun:true is provably non-mutating: it snapshots + predicts, and
// never calls the settle/abandon store writers), and getFleetDetail is a pure projection — neither
// flushes, so both are served from the shared read snapshot (short TTL). See lib/runtime-snapshot-cache.ts.
async function loadReadStore(scope: { workspaceId?: string; projectId?: string }) {
  return loadRuntimeStoreSnapshot(scope, { sections: ["execution"] });
}

// Mutation path — reapFleetRunsRecord applies the reaper (settle/abandon writes) and flushes, so it
// keeps a per-request store; a shared snapshot instance would race a concurrent read.
async function loadStore(scope: { workspaceId?: string; projectId?: string }) {
  return loadRuntimeStore(scope, { sections: ["execution"] });
}

function clampStaleHours(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return FLEET_REAP_STALE_HOURS;
  return Math.min(MAX_STALE_HOURS, Math.max(MIN_STALE_HOURS, Math.floor(value)));
}

function overviewInputs(dataset: HubDataset, scope: { workspaceId: string; projectId?: string }) {
  return {
    workspaceId: scope.workspaceId,
    projectId: scope.projectId,
    actors: dataset.actors ?? [],
    tasks: dataset.workflowTasks ?? [],
    delegations: dataset.delegationRecords ?? [],
    messages: dataset.delegationMessages ?? [],
    runs: dataset.runs ?? [],
    runEvents: dataset.runEvents ?? []
  };
}

export type FleetReapPreview = {
  scanned: number;
  reapable: number;
  ids: string[];
};

export type FleetDashboard = {
  source: "demo" | "supabase";
  staleHours: number;
  overview: FleetOverview;
  hygiene: FleetHygieneReport;
  reapPreview: FleetReapPreview;
};

export async function getFleetDashboard(input: {
  workspaceId?: string;
  projectId?: string;
  actorId?: string;
  staleHours?: number;
} = {}): Promise<FleetDashboard> {
  const db = await getRequestDbClient();
  const scope = await requireWebScope(db, input);
  const { workspaceId, projectId } = scope;
  const store = await loadReadStore({ workspaceId, projectId });
  const dataset = store.snapshot();
  await authorizeWebViewer(db, dataset, { workspaceId, projectId, requestedActorId: input.actorId });

  const staleHours = clampStaleHours(input.staleHours);
  const shared = overviewInputs(dataset, { workspaceId, projectId });
  const overview = buildFleetOverview(shared);
  const hygiene = computeFleetHygiene({ ...shared, staleHours });
  // Dry-run the real reaper so the hygiene action previews exactly what would settle.
  const reap = reapWorkflowRunsOnStore(store as unknown as WorkflowTaskStore, {
    workspaceId,
    projectId,
    dryRun: true,
    olderThanHours: staleHours
  });
  return {
    source: db.kind === "supabase" ? "supabase" : "demo",
    staleHours,
    overview,
    hygiene,
    reapPreview: { scanned: reap.scanned, reapable: reap.reapable, ids: reap.ids }
  };
}

export type FleetDialogueRow = DelegationMessage & {
  /** Status with the lazy-TTL projection applied (pending past expiresAt reads expired). */
  effectiveStatus: DelegationMessage["status"];
};

export type FleetDetail = {
  source: "demo" | "supabase";
  fleet?: FleetGroup;
  dialogue: FleetDialogueRow[];
};

export async function getFleetDetail(input: {
  key: string;
  workspaceId?: string;
  projectId?: string;
  actorId?: string;
}): Promise<FleetDetail> {
  const db = await getRequestDbClient();
  const scope = await requireWebScope(db, input);
  const { workspaceId, projectId } = scope;
  const store = await loadReadStore({ workspaceId, projectId });
  const dataset = store.snapshot();
  await authorizeWebViewer(db, dataset, { workspaceId, projectId, requestedActorId: input.actorId });

  const nowIso = new Date().toISOString();
  const fleet = findFleetGroup({ ...overviewInputs(dataset, { workspaceId, projectId }), key: input.key });
  const source = db.kind === "supabase" ? ("supabase" as const) : ("demo" as const);
  if (!fleet) return { source, fleet: undefined, dialogue: [] };

  const laneTaskIds = new Set(fleet.lanes.map((lane) => lane.taskId));
  const dialogue = (dataset.delegationMessages ?? [])
    .filter((message) => laneTaskIds.has(message.taskId))
    .sort((left, right) => left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id))
    .map((message) => ({
      ...message,
      effectiveStatus:
        message.status === "pending" && message.expiresAt && message.expiresAt.localeCompare(nowIso) <= 0
          ? ("expired" as const)
          : message.status
    }));
  return { source, fleet, dialogue };
}

/** Settle/cancel stale runs via the core reaper (editor+; dry-run needs no write seat). */
export async function reapFleetRunsRecord(input: {
  dryRun?: boolean;
  olderThanHours?: number;
  // Opt-in escalation: abandon provably-dead non-terminal lanes so their runs can settle.
  // Destructive even in a dry-run preview, so it requires a write-capable (editor+) seat.
  abandonStalled?: boolean;
  workspaceId?: string;
  projectId?: string;
  actorId?: string;
} = {}): Promise<{ source: "demo" | "supabase"; result: ReapWorkflowRunsResult }> {
  const db = await getRequestDbClient();
  const scope = await requireWebScope(db, input);
  const { workspaceId, projectId } = scope;
  const store = await loadStore({ workspaceId, projectId });
  const dryRun = input.dryRun !== false;
  const abandonStalled = input.abandonStalled === true;
  const { actorId, ownerId } = await authorizeWebViewer(db, store.snapshot(), {
    workspaceId,
    projectId,
    requestedActorId: input.actorId,
    // Applying a reap writes; abandoning stalled lanes is destructive even when previewed,
    // so both demand an editor+ seat (a plain dry-run preview stays open to read-only seats).
    requireWrite: !dryRun || abandonStalled
  });
  if (!dryRun && !ownerId) {
    throw new WebAuthError(403, "Reaping fleet runs requires an enrolled actor owner.");
  }

  const result = reapWorkflowRunsOnStore(store as unknown as WorkflowTaskStore, {
    workspaceId,
    projectId,
    actorId,
    surface: "web" as AgentSurface,
    dryRun,
    olderThanHours: clampStaleHours(input.olderThanHours),
    abandonStalled
  });
  if (!dryRun) await flushRuntimeStore(store);
  return {
    source: db.kind === "supabase" ? "supabase" : "demo",
    result
  };
}
