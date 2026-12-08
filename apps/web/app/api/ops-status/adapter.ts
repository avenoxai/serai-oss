import { buildFleetOverview, type HubDataset } from "@serai/core";
import type { BoardScope, OpsStatusRow } from "@/components/board/model";

type SnapshotStore = { snapshot(): HubDataset };

export type LocalOpsStatusInputs = {
  workspaceId: string;
  projectId?: string;
  now?: string;
  serving?: {
    online: boolean;
    checkedAt: string;
    observedCommit?: string;
    expectedCommit?: string;
  };
  readiness?: {
    status: "ready" | "not-ready" | "unknown";
    checkedAt?: string;
    reason?: string;
  };
  sync?: {
    status: "ok" | "warn" | "crit";
    checkedAt: string;
    lastGoodAt?: string;
    reason: string;
  };
};

function inScope(
  resource: { workspaceId: string; projectId?: string; scope?: string },
  scope: BoardScope
): boolean {
  if (resource.workspaceId !== scope.workspaceId) return false;
  if (!scope.projectId) return !resource.projectId || resource.scope === "global";
  return !resource.projectId || resource.scope === "global" || resource.projectId === scope.projectId;
}

function ageMs(iso: string | undefined, nowMs: number): number | null {
  const parsed = iso ? Date.parse(iso) : Number.NaN;
  return Number.isFinite(parsed) ? Math.max(0, nowMs - parsed) : null;
}

function latestIso(values: Array<string | undefined>): string | null {
  const valid = values.filter((value): value is string => Boolean(value && Number.isFinite(Date.parse(value))));
  return valid.length ? valid.sort().at(-1)! : null;
}

function servingRow(input: LocalOpsStatusInputs, nowMs: number): OpsStatusRow {
  if (!input.serving) {
    return {
      key: "serving",
      status: "unknown",
      lastGoodAt: null,
      signalAgeMs: null,
      reason: "No external serving or deploy-freshness probe has reported yet.",
      drilldown: { label: "Open health probe", href: "/api/health" }
    };
  }
  const mismatch = Boolean(
    input.serving.expectedCommit && input.serving.observedCommit &&
    input.serving.expectedCommit !== input.serving.observedCommit
  );
  const status = !input.serving.online || mismatch ? "red" : input.serving.observedCommit ? "green" : "amber";
  const reason = !input.serving.online
    ? "The serving probe could not reach the web process."
    : mismatch
      ? "The serving commit does not match the expected release."
      : input.serving.observedCommit
        ? `Web is serving release ${input.serving.observedCommit.slice(0, 12)}.`
        : "Web is serving, but deploy identity is not configured.";
  return {
    key: "serving",
    status,
    lastGoodAt: input.serving.online && !mismatch ? input.serving.checkedAt : null,
    signalAgeMs: ageMs(input.serving.checkedAt, nowMs),
    reason,
    drilldown: { label: "Open health probe", href: "/api/health" }
  };
}

function supabaseRow(input: LocalOpsStatusInputs, nowMs: number): OpsStatusRow {
  const readiness = input.readiness;
  if (!readiness || readiness.status === "unknown") {
    return {
      key: "supabase",
      status: "unknown",
      lastGoodAt: null,
      signalAgeMs: readiness?.checkedAt ? ageMs(readiness.checkedAt, nowMs) : null,
      reason: readiness?.reason || "No readiness-shaped Supabase signal is available.",
      drilldown: { label: "Open readiness probe", href: "/api/ready" }
    };
  }
  return {
    key: "supabase",
    status: readiness.status === "ready" ? "green" : "red",
    lastGoodAt: readiness.status === "ready" ? readiness.checkedAt ?? null : null,
    signalAgeMs: ageMs(readiness.checkedAt, nowMs),
    reason: readiness.reason || (readiness.status === "ready" ? "Authenticated store read succeeded." : "Readiness probe failed."),
    drilldown: { label: "Open readiness probe", href: "/api/ready" }
  };
}

function syncRow(input: LocalOpsStatusInputs, nowMs: number): OpsStatusRow {
  if (!input.sync) {
    return {
      key: "sync",
      status: "unknown",
      lastGoodAt: null,
      signalAgeMs: null,
      reason: "The web store has no shared sync/outbox rollup yet.",
      drilldown: { label: "Run sync status", command: "hub sync-status --json" }
    };
  }
  return {
    key: "sync",
    status: input.sync.status === "ok" ? "green" : input.sync.status === "warn" ? "amber" : "red",
    lastGoodAt: input.sync.lastGoodAt ?? (input.sync.status === "ok" ? input.sync.checkedAt : null),
    signalAgeMs: ageMs(input.sync.checkedAt, nowMs),
    reason: input.sync.reason,
    drilldown: { label: "Run sync status", command: "hub sync-status --json" }
  };
}

function schedulerJanitorRow(dataset: HubDataset, scope: BoardScope, nowMs: number): OpsStatusRow {
  const schedules = dataset.workflowSchedules.filter((row) => inScope(row, scope) && row.status === "active");
  const janitorReceipts = dataset.receipts.filter((row) =>
    inScope(row, scope) && row.status === "executed" && row.toolName.startsWith("hub_janitor_")
  );
  const lastGoodAt = latestIso([
    ...schedules.map((schedule) => schedule.lastRunAt),
    ...janitorReceipts.map((receipt) => receipt.completedAt ?? receipt.startedAt)
  ]);
  if (schedules.length === 0 && janitorReceipts.length === 0) {
    return {
      key: "scheduler-janitor",
      status: "unknown",
      lastGoodAt: null,
      signalAgeMs: null,
      reason: "No scheduler heartbeat or janitor success has been observed.",
      drilldown: { label: "Inspect automations", href: "/automations" }
    };
  }
  const overdue = schedules.filter((schedule) => Date.parse(schedule.nextRunAt) < nowMs);
  const missedThreeTicks = overdue.some((schedule) => {
    if (!schedule.intervalMinutes) return false;
    return nowMs - Date.parse(schedule.nextRunAt) >= schedule.intervalMinutes * 3 * 60 * 1000;
  });
  const janitorOverdue = Boolean(lastGoodAt && nowMs - Date.parse(lastGoodAt) >= 30 * 60 * 60 * 1000);
  const status = missedThreeTicks || janitorOverdue ? "red" : overdue.length ? "amber" : "green";
  const reason = missedThreeTicks
    ? "An active schedule missed at least three expected ticks."
    : janitorOverdue
      ? "No janitor success has been observed for 30 hours."
      : overdue.length
        ? `${overdue.length} active schedule(s) are past their next-fire time.`
        : "Scheduler cadence and janitor evidence are current.";
  return {
    key: "scheduler-janitor",
    status,
    lastGoodAt,
    signalAgeMs: ageMs(lastGoodAt ?? undefined, nowMs),
    reason,
    drilldown: { label: "Inspect automations", href: "/automations" }
  };
}

function fleetsRow(dataset: HubDataset, scope: BoardScope, now: string, nowMs: number): OpsStatusRow {
  const overview = buildFleetOverview({
    workspaceId: scope.workspaceId,
    projectId: scope.projectId,
    actors: dataset.actors,
    tasks: dataset.workflowTasks,
    delegations: dataset.delegationRecords,
    messages: dataset.delegationMessages,
    runs: dataset.runs,
    runEvents: dataset.runEvents,
    now
  });
  const latestActivity = latestIso(overview.active.map((fleet) => fleet.lastActivityAt));
  const deadQuiet = overview.active.some((fleet) => fleet.lanes.some((lane) => (lane.quietMinutes ?? 0) >= 120));
  const status = deadQuiet ? "red" : overview.stats.quietLanes > 0 ? "amber" : "green";
  const reason = deadQuiet
    ? "At least one active lane has been silent for two hours."
    : overview.stats.quietLanes > 0
      ? `${overview.stats.quietLanes} active lane(s) are quiet.`
      : overview.stats.activeFleets
        ? `${overview.stats.activeFleets} active fleet(s) are reporting activity.`
        : "No active fleets; no stalled lane signal is present.";
  return {
    key: "fleets",
    status,
    lastGoodAt: status === "green" ? latestActivity ?? now : latestActivity,
    signalAgeMs: ageMs(latestActivity ?? now, nowMs),
    reason,
    drilldown: { label: "Open fleet board", href: "/fleet" }
  };
}

function retrievalDegraded(metadata: Record<string, unknown> | undefined): boolean {
  if (metadata?.degraded === true) return true;
  const execution = metadata?.retrievalExecution;
  return Boolean(execution && typeof execution === "object" && !Array.isArray(execution) &&
    (execution as Record<string, unknown>).degraded === true);
}

function dependenciesRow(dataset: HubDataset, scope: BoardScope, nowMs: number): OpsStatusRow {
  const windowStart = nowMs - 5 * 60 * 1000;
  const receipts = dataset.retrievalReceipts.filter((row) =>
    inScope(row, scope) && Date.parse(row.createdAt) >= windowStart && Date.parse(row.createdAt) <= nowMs
  );
  const degraded = receipts.filter((receipt) => retrievalDegraded(receipt.metadata));
  const healthy = receipts.filter((receipt) => !retrievalDegraded(receipt.metadata));
  const latestSignal = latestIso(receipts.map((receipt) => receipt.createdAt));
  const lastGoodAt = latestIso(healthy.map((receipt) => receipt.createdAt));
  if (receipts.length < 5) {
    return {
      key: "dependencies",
      status: "unknown",
      lastGoodAt,
      signalAgeMs: ageMs(latestSignal ?? undefined, nowMs),
      reason: `Only ${receipts.length} dependency signal(s) in five minutes; traffic is too low to classify.`,
      drilldown: { label: "Inspect health evidence", href: "/command-center" }
    };
  }
  const ratio = degraded.length / receipts.length;
  return {
    key: "dependencies",
    status: ratio >= 0.5 ? "red" : ratio > 0 ? "amber" : "green",
    lastGoodAt,
    signalAgeMs: ageMs(latestSignal ?? undefined, nowMs),
    reason: ratio === 0
      ? `${receipts.length} recent hydration/retrieval signals completed without degradation.`
      : `${degraded.length} of ${receipts.length} recent dependency signals degraded.`,
    drilldown: { label: "Inspect health evidence", href: "/command-center" }
  };
}

export async function buildLocalOpsStatus(
  store: SnapshotStore,
  inputs: LocalOpsStatusInputs
): Promise<OpsStatusRow[]> {
  const dataset = store.snapshot();
  const now = inputs.now ?? new Date().toISOString();
  const nowMs = Date.parse(now);
  const scope = { workspaceId: inputs.workspaceId, projectId: inputs.projectId };
  return [
    servingRow(inputs, nowMs),
    supabaseRow(inputs, nowMs),
    syncRow(inputs, nowMs),
    schedulerJanitorRow(dataset, scope, nowMs),
    fleetsRow(dataset, scope, now, nowMs),
    dependenciesRow(dataset, scope, nowMs)
  ];
}
