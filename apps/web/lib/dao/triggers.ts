import {
  ingestHarnessRunReportOnStore,
  listInboundEvents,
  inboundEventOutcomeTrail,
  listTriggerRegistrations,
  parseHarnessRunReport,
  reconcileInboundDispatchResult,
  recordInboundEventAndDispatchViaStore,
  recordInboundEventViaStore,
  type RiskLevel,
  type AgentSurface,
  type InboundEventRecord,
  type InboundEventStatus,
  type TriggerKind,
  type TriggerManagedBy,
  type TriggerRegistration,
  type TriggerStatus
} from "@serai/core";
import { authorizeWebViewer, WebAuthError } from "../actor-auth";
import { getRequestDbClient } from "../request-context";
import { flushRuntimeStore, loadRuntimeStore, loadRuntimeStoreSnapshot, type RuntimeRefreshInput, type RuntimeRefreshOptions } from "../runtime-store";
import { requireWebScope } from "../scope-resolver";

export const triggerKinds: TriggerKind[] = ["manual", "webhook", "schedule", "app-event", "gardener-pass"];
export const triggerManagedByValues: TriggerManagedBy[] = ["code", "ui"];
export const triggerStatuses: TriggerStatus[] = ["active", "paused", "orphaned", "archived"];
export const inboundEventStatuses: InboundEventStatus[] = ["received", "queued", "dispatched", "failed", "discarded"];
export const agentEventSurfaces: AgentSurface[] = ["hermes", "openclaw", "web"];
export const dashboardSurfaces: AgentSurface[] = [
  "mcp",
  "cli",
  "skill",
  "web",
  "codex",
  "claude-code",
  "chatgpt-desktop",
  "claude-desktop",
  "cursor",
  "hermes",
  "flowly",
  "openclaw",
  "claude-managed-agent"
];

const DEFAULT_DASHBOARD_LIMIT = 100;
const MAX_DASHBOARD_LIMIT = 500;

export function parseDashboardLimit(value: string | null): number {
  if (value === null || value.trim().length === 0) return DEFAULT_DASHBOARD_LIMIT;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) return DEFAULT_DASHBOARD_LIMIT;
  return Math.min(parsed, MAX_DASHBOARD_LIMIT);
}

export function isTriggerKind(value: unknown): value is TriggerKind {
  return typeof value === "string" && triggerKinds.includes(value as TriggerKind);
}

export function isTriggerManagedBy(value: unknown): value is TriggerManagedBy {
  return typeof value === "string" && triggerManagedByValues.includes(value as TriggerManagedBy);
}

export function isTriggerStatus(value: unknown): value is TriggerStatus {
  return typeof value === "string" && triggerStatuses.includes(value as TriggerStatus);
}

export function isInboundEventStatus(value: unknown): value is InboundEventStatus {
  return typeof value === "string" && inboundEventStatuses.includes(value as InboundEventStatus);
}

export function isAgentEventSurface(value: unknown): value is AgentSurface {
  return typeof value === "string" && agentEventSurfaces.includes(value as AgentSurface);
}

export function isDashboardSurface(value: unknown): value is AgentSurface {
  return typeof value === "string" && dashboardSurfaces.includes(value as AgentSurface);
}

// Triggers and inbound events live entirely in the execution facet (plus the always-included
// kernel for viewer auth), so the dashboard and the trigger/inbound writes hydrate only that
// slice instead of the full ~74-query dataset. ingestHarnessRunReportRecord stays on a full
// refresh: its write fan-out spans governance + execution + knowledge dedup reads.
const TRIGGER_SECTIONS: RuntimeRefreshOptions["sections"] = ["execution"];

// Read-only: triggerDashboardRecord projects via the pure listTriggerRegistrations / listInboundEvents
// over the snapshot and never flushes, so it is served from the shared read snapshot (short TTL).
// See lib/runtime-snapshot-cache.ts.
async function loadReadStore(scope: { workspaceId?: string; projectId?: string }, options?: RuntimeRefreshOptions) {
  return loadRuntimeStoreSnapshot(scope, options);
}

// Mutation path — registerTrigger / recordInboundEvent(AndDispatch) / ingestHarnessRunReport all
// write to the store and flush, so they keep a per-request store; a shared snapshot instance would
// race a concurrent read.
async function loadStore(scope: { workspaceId?: string; projectId?: string }, options?: RuntimeRefreshOptions) {
  return loadRuntimeStore(scope, options);
}

async function refreshStore(store: unknown, scope: { workspaceId?: string; projectId?: string }): Promise<void> {
  const refresh = (store as { refresh?: (input: RuntimeRefreshInput, options?: RuntimeRefreshOptions) => Promise<unknown> }).refresh;
  if (typeof refresh === "function") {
    await refresh.call(store, { workspaceId: scope.workspaceId, projectId: scope.projectId }, { sections: TRIGGER_SECTIONS });
  }
}

export type TriggerDashboardDaoInput = {
  workspaceId?: string;
  projectId?: string;
  actorId?: string;
  sourceProvider?: string;
  sourceEvent?: string;
  status?: TriggerStatus;
  managedBy?: TriggerManagedBy;
  kind?: TriggerKind;
  surface?: AgentSurface;
  inboundStatus?: InboundEventStatus;
  orphaned?: boolean;
  limit?: number;
};

export async function triggerDashboardRecord(
  input: TriggerDashboardDaoInput = {}
): Promise<{ source: "demo" | "supabase"; triggers: TriggerRegistration[]; inboundEvents: InboundEventRecord[]; outcomeTrail: ReturnType<typeof inboundEventOutcomeTrail> }> {
  const db = await getRequestDbClient();
  const scope = await requireWebScope(db, input);
  const { workspaceId, projectId } = scope;
  const store = await loadReadStore({ workspaceId, projectId }, { sections: TRIGGER_SECTIONS });
  const dataset = store.snapshot();
  const authorized = await authorizeWebViewer(db, dataset, { workspaceId, projectId, requestedActorId: input.actorId });
  const inboundEvents = listInboundEvents(dataset, {
    workspaceId,
    projectId,
    surface: input.surface,
    sourceProvider: input.sourceProvider,
    sourceEvent: input.sourceEvent,
    status: input.inboundStatus,
    orphaned: input.orphaned,
    limit: input.limit
  });
  return {
    source: db.kind === "supabase" ? "supabase" : "demo",
    triggers: listTriggerRegistrations(dataset, {
      workspaceId,
      projectId,
      sourceProvider: input.sourceProvider,
      sourceEvent: input.sourceEvent,
      status: input.status,
      managedBy: input.managedBy,
      kind: input.kind,
      surface: input.surface,
      limit: input.limit
    }),
    inboundEvents,
    outcomeTrail: inboundEventOutcomeTrail(dataset, inboundEvents, { actorId: authorized.actorId, userId: authorized.ownerId })
  };
}

export type RegisterTriggerDaoInput = {
  workspaceId?: string;
  projectId?: string;
  actorId?: string;
  ownerId?: string;
  surface?: AgentSurface;
  kind: TriggerKind;
  managedBy: TriggerManagedBy;
  status?: TriggerStatus;
  name: string;
  displayName?: string;
  description?: string;
  sourceProvider: string;
  sourceEvent: string;
  codePath?: string;
  codeSymbol?: string;
  codeVersion?: string;
  targetToolName?: string;
  safeConfig?: Record<string, unknown>;
};

export async function registerTriggerRecord(input: RegisterTriggerDaoInput) {
  const db = await getRequestDbClient();
  const scope = await requireWebScope(db, input);
  const { workspaceId, projectId } = scope;
  const store = await loadStore({ workspaceId, projectId }, { sections: TRIGGER_SECTIONS });
  const authorized = await authorizeWebViewer(db, store.snapshot(), {
    workspaceId,
    projectId,
    requestedActorId: input.actorId,
    requireWrite: true
  });
  if (!authorized.ownerId) throw new Error("Authenticated owner is required to register a trigger.");
  const result = store.registerTrigger({
    workspaceId,
    projectId,
    actorId: authorized.actorId,
    ownerId: authorized.ownerId,
    surface: input.surface ?? "web",
    kind: input.kind,
    managedBy: input.managedBy,
    status: input.status,
    name: input.name,
    displayName: input.displayName,
    description: input.description,
    sourceProvider: input.sourceProvider,
    sourceEvent: input.sourceEvent,
    codePath: input.codePath,
    codeSymbol: input.codeSymbol,
    codeVersion: input.codeVersion,
    targetToolName: input.targetToolName,
    safeConfig: input.safeConfig,
    metadata: { source: "serai-web" }
  });
  await flushRuntimeStore(store);
  return { source: db.kind === "supabase" ? "supabase" : "demo", ...result };
}

export type RecordInboundEventDaoInput = {
  workspaceId?: string;
  projectId?: string;
  actorId?: string;
  surface?: AgentSurface;
  triggerId?: string;
  sourceProvider: string;
  sourceEvent: string;
  externalEventId?: string;
  idempotencyKey?: string;
  payload?: unknown;
  payloadRef?: string;
  safePayload?: Record<string, unknown>;
  status?: InboundEventStatus;
  metadata?: Record<string, unknown>;
};

export async function recordInboundEventRecord(input: RecordInboundEventDaoInput) {
  const db = await getRequestDbClient();
  const scope = await requireWebScope(db, input);
  const { workspaceId, projectId } = scope;
  const store = await loadStore({ workspaceId, projectId }, { sections: TRIGGER_SECTIONS });
  const authorized = await authorizeWebViewer(db, store.snapshot(), {
    workspaceId,
    projectId,
    requestedActorId: input.actorId,
    requireWrite: true
  });
  const result = await recordInboundEventViaStore(store, {
    workspaceId,
    projectId,
    actorId: authorized.actorId,
    surface: input.surface ?? "web",
    triggerId: input.triggerId,
    sourceProvider: input.sourceProvider,
    sourceEvent: input.sourceEvent,
    externalEventId: input.externalEventId,
    idempotencyKey: input.idempotencyKey,
    payload: input.payload,
    payloadRef: input.payloadRef,
    safePayload: input.safePayload,
    status: input.status,
    metadata: { source: "serai-web", ...input.metadata }
  });
  await flushRuntimeStore(store);
  await refreshStore(store, { workspaceId, projectId });
  const durableEvents = listInboundEvents(store.snapshot(), {
    workspaceId,
    projectId,
    sourceProvider: input.sourceProvider,
    sourceEvent: input.sourceEvent
  });
  const durable = durableEvents.find((event) => event.id === result.event.id) ?? durableEvents.find((event) =>
    event.triggerId === result.event.triggerId && event.idempotencyKey === result.event.idempotencyKey);
  if (durable && durable.id !== result.event.id) {
    return { source: db.kind === "supabase" ? "supabase" : "demo", event: durable, idempotent: true };
  }
  return { source: db.kind === "supabase" ? "supabase" : "demo", ...result };
}

/**
 * ADR adr-operations-layer-v1 §3.3 — the dispatching inbound-event write. Same auth/scope/write
 * gate as recordInboundEventRecord (authorizeWebViewer requireWrite; never trusts a client-
 * supplied actorId), but routes through recordInboundEventAndDispatchViaStore: an inbound event
 * whose matching trigger is active and has a declared target MATERIALIZES a claimable
 * `triggered-run` workflow task (assigned to the trigger's actor) and marks the event
 * `dispatched`. Orphaned events (no matching trigger) and target-less triggers keep record-only
 * behavior with dispatched:false. Idempotent replays converge on the original event + task.
 * The hub only LINKS and STORES — the connected agent later claims the task and acts (gated as
 * usual). On Supabase the via-store helper prefers the atomic RPC so racing redeliveries
 * converge on one event + one task.
 */
export async function recordInboundEventAndDispatchRecord(input: RecordInboundEventDaoInput) {
  const db = await getRequestDbClient();
  const scope = await requireWebScope(db, input);
  const { workspaceId, projectId } = scope;
  const store = await loadStore({ workspaceId, projectId }, { sections: TRIGGER_SECTIONS });
  const authorized = await authorizeWebViewer(db, store.snapshot(), {
    workspaceId,
    projectId,
    requestedActorId: input.actorId,
    requireWrite: true
  });
  const result = await recordInboundEventAndDispatchViaStore(store, {
    workspaceId,
    projectId,
    actorId: authorized.actorId,
    surface: input.surface ?? "web",
    triggerId: input.triggerId,
    sourceProvider: input.sourceProvider,
    sourceEvent: input.sourceEvent,
    externalEventId: input.externalEventId,
    idempotencyKey: input.idempotencyKey,
    payload: input.payload,
    payloadRef: input.payloadRef,
    safePayload: input.safePayload,
    status: input.status,
    metadata: { source: "serai-web", ...input.metadata }
  });
  await flushRuntimeStore(store);
  await refreshStore(store, { workspaceId, projectId });
  // Durable idempotent reconciliation (mirrors recordInboundEventRecord): a racing redelivery
  // may already own the durable event under this idempotency key — re-read and prefer it.
  const dataset = store.snapshot();
  const durableEvents = listInboundEvents(dataset, {
    workspaceId,
    projectId,
    sourceProvider: input.sourceProvider,
    sourceEvent: input.sourceEvent
  });
  const durable = durableEvents.find((event) => event.id === result.event.id) ?? durableEvents.find((event) =>
    event.triggerId === result.event.triggerId && event.idempotencyKey === result.event.idempotencyKey);
  const event = durable ?? result.event;
  const idempotent = result.idempotent || (durable !== undefined && durable.id !== result.event.id);
  return {
    source: db.kind === "supabase" ? "supabase" : "demo",
    ...reconcileInboundDispatchResult(dataset, { ...result, event, idempotent }, result.event)
  };
}

export async function ingestHarnessRunReportRecord(input: { report: unknown; idempotencyKey?: string; riskLevel?: RiskLevel }) {
  const db = await getRequestDbClient();
  const parsed = parseHarnessRunReport(input.report);
  if (!parsed.ok || !parsed.report) {
    throw new Error(`Invalid harness run report: ${parsed.errors.join("; ")}`);
  }
  // WEB-1: the report names its own workspace/project, so it must never pick what the
  // service-role store hydrates. Resolve the caller's scope first (session + private-beta wall +
  // RLS-bound lookup), require the report to name exactly that canonical scope, then hydrate it.
  const scope = await requireWebScope(db, {
    workspaceId: parsed.report.workspaceId,
    projectId: parsed.report.projectId
  });
  if (scope.workspaceId !== parsed.report.workspaceId || scope.projectId !== parsed.report.projectId) {
    throw new WebAuthError(403, "Harness report scope does not match the authorized workspace/project.");
  }
  const store = await loadStore({ workspaceId: scope.workspaceId, projectId: scope.projectId });
  const authorized = await authorizeWebViewer(db, store.snapshot(), {
    workspaceId: scope.workspaceId,
    projectId: scope.projectId,
    requestedActorId: parsed.report.actorId,
    requireWrite: true
  });
  const result = ingestHarnessRunReportOnStore(store, {
    ...input,
    report: { ...parsed.report, actorId: authorized.actorId }
  });
  await flushRuntimeStore(store);
  return { source: db.kind === "supabase" ? "supabase" : "demo", ...result };
}
