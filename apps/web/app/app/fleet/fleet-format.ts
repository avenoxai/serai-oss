import type { FleetGroup, FleetOutcome, WorkflowTaskStatus } from "@serai/core";
import type { StatusPillTone } from "@/components/ui-bits/status-pill";

export function laneStatusTone(status: WorkflowTaskStatus): StatusPillTone {
  switch (status) {
    case "running":
      return "live";
    case "waiting_approval":
      return "pending";
    case "succeeded":
      return "committed";
    case "failed":
    case "blocked":
      return "destructive";
    case "waiting_agent":
    case "cancelled":
      return "idle";
  }
}

export function laneStatusLabel(
  status: WorkflowTaskStatus,
  context?: { cancelReason?: string; winner?: boolean }
): string {
  if (context?.winner) return "winner";
  if (status === "cancelled" && context?.cancelReason?.startsWith("detached:")) return "detached";
  return status.replace(/_/g, " ");
}

export function outcomeTone(outcome: FleetOutcome): StatusPillTone {
  if (outcome === "succeeded") return "committed";
  if (outcome === "failed") return "destructive";
  return "idle";
}

export function formatDuration(ms?: number): string {
  if (ms === undefined) return "—";
  const totalMinutes = Math.floor(ms / 60_000);
  if (totalMinutes < 1) return "<1m";
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours === 0) return `${minutes}m`;
  if (hours < 24) return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
  const days = Math.floor(hours / 24);
  return `${days}d ${hours % 24}h`;
}

export function formatWhen(iso?: string): string {
  if (!iso) return "—";
  const parsed = new Date(iso);
  return Number.isNaN(parsed.getTime()) ? "—" : parsed.toLocaleString("en");
}

const KEY_KIND_LABEL: Record<string, string> = {
  fanout: "fan-out",
  run: "run",
  task: "solo"
};

/** Compact display form of a fleet key: `fan-out · 9b3c1f20`. */
export function shortFleetKey(key: string): string {
  const [prefix, id] = key.split(":", 2);
  const kind = KEY_KIND_LABEL[prefix ?? ""] ?? prefix ?? "fleet";
  return `${kind} · ${(id ?? key).slice(0, 8)}`;
}

export function fleetHref(key: string, scope?: { workspaceId?: string | null; projectId?: string | null }): string {
  const params = new URLSearchParams();
  if (scope?.workspaceId) params.set("workspaceId", scope.workspaceId);
  if (scope?.projectId) params.set("projectId", scope.projectId);
  const query = params.toString();
  return `/fleet/${encodeURIComponent(key)}${query ? `?${query}` : ""}`;
}

const STATUS_ORDER: WorkflowTaskStatus[] = [
  "succeeded",
  "running",
  "waiting_agent",
  "waiting_approval",
  "blocked",
  "failed",
  "cancelled"
];

export function statusSummary(group: FleetGroup): Array<{ status: WorkflowTaskStatus; count: number }> {
  return STATUS_ORDER.flatMap((status) => {
    const count = group.statusCounts[status];
    return count ? [{ status, count }] : [];
  });
}

export function adapterLabel(adapter: { provider?: string; model?: string; effort?: string; raw: string }): string {
  const model = adapter.model ?? adapter.provider ?? adapter.raw;
  return adapter.effort ? `${model} · ${adapter.effort}` : model;
}
