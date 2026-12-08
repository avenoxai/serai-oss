export interface AttentionItem {
  id: string;
  workspaceId: string;
  projectId?: string;
  domain:
    | "approval"
    | "delegation-question"
    | "task"
    | "fleet"
    | "credential"
    | "schedule"
    | "scratchpad"
    | "skill-candidate"
    | "sync";
  title: string;
  why: string;
  urgency: "now" | "today" | "soon";
  ageMs: number;
  consequence: string;
  action: { label: string; command?: string; href?: string };
  sourceRef: { kind: string; id: string };
}

export interface OpsStatusRow {
  key: "serving" | "supabase" | "sync" | "scheduler-janitor" | "fleets" | "dependencies";
  status: "green" | "amber" | "red" | "unknown";
  lastGoodAt: string | null;
  signalAgeMs: number | null;
  reason: string;
  drilldown: { label: string; command?: string; href?: string };
}

export type BoardScope = {
  workspaceId: string;
  projectId?: string;
};

export type RunningWorkItem = {
  id: string;
  kind: "fleet" | "run";
  title: string;
  status: "running" | "waiting";
  startedAt: string;
  lastActivityAt: string;
  ageMs: number;
  laneCount?: number;
  href: string;
};

export type StuckWorkItem = {
  id: string;
  title: string;
  reason: string;
  durationMs: number;
  blockingDependency: string;
  impactedObjective: string;
  nextUnblockAction: { label: string; href: string };
};

export type BoardChangeKind =
  | "completed"
  | "failed"
  | "stuck"
  | "decision"
  | "artifact"
  | "health-regression"
  | "health-recovery"
  | "human-gate";

export type BoardChange = {
  id: string;
  kind: BoardChangeKind;
  title: string;
  summary: string;
  occurredAt: string;
  href?: string;
};

export type BoardHealthSignal = {
  key: "retrieval" | "skills" | "governance" | "reliability";
  label: string;
  status: OpsStatusRow["status"];
  score: number | null;
  reason: string;
};

export type BoardSnapshot = {
  source: "demo" | "supabase";
  scope: BoardScope;
  generatedAt: string;
  attention: AttentionItem[];
  running: RunningWorkItem[];
  stuck: StuckWorkItem[];
  changes: BoardChange[];
  health: BoardHealthSignal[];
  costAndOutput: {
    status: "not-yet-measured";
    reason: string;
  };
};

export const FIRST_VISIT_DIGEST_WINDOW_MS = 24 * 60 * 60 * 1000;

export function changesSinceCursor(
  changes: readonly BoardChange[],
  cursor: string | null | undefined,
  nowMs = Date.now()
): BoardChange[] {
  const cursorMs = cursor ? Date.parse(cursor) : Number.NaN;
  const lowerBound = Number.isFinite(cursorMs) ? cursorMs : nowMs - FIRST_VISIT_DIGEST_WINDOW_MS;
  return changes.filter((change) => {
    const occurredAt = Date.parse(change.occurredAt);
    return Number.isFinite(occurredAt) && occurredAt > lowerBound && occurredAt <= nowMs;
  });
}

export function boardCursorKey(scope: BoardScope, actorId: string): string {
  return ["serai", "board", "last-seen", scope.workspaceId, scope.projectId ?? "global", actorId].join(":");
}

export function formatBoardDuration(durationMs: number | null): string {
  if (durationMs === null || !Number.isFinite(durationMs)) return "unknown age";
  const seconds = Math.max(0, Math.floor(durationMs / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

export function formatBoardTimestamp(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "unknown time";
  return new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
    timeZone: "UTC",
    timeZoneName: "short"
  }).format(date);
}
