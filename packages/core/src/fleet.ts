import type { QuestionPack } from "./delegation-question-packs.js";
import { isTerminalRunStatus } from "./run-events.js";
import {
  readFleetLaneMetadata,
  summarizeFleetJoinVerification,
  type FleetJoinVerification,
  type FleetLaneCategory,
  type FleetLaneRole
} from "./fleet-lanes.js";
import { fanoutVerificationTasks, isTerminalWorkflowTaskStatus, readFanoutLifecycle, type FanoutLifecycleProjection } from "./workflow-runs.js";
import type {
  AgentSurface,
  DelegationMessage,
  DelegationRecord,
  RunRecord,
  RunEventRecord,
  RunStatus,
  UUID,
  WorkflowTask,
  WorkflowTaskStatus
} from "./types.js";
import type { HubActor } from "./types.js";

// Fleet read model (fleet-view.v1): a pure projection over the execution dataset —
// no store-contract changes, no new events. A "fleet" is the operator-facing view of
// delegation workflow tasks: tasks sharing a fanOutGroupId form one fleet (the batch
// fan-out path), solo delegations that share an explicit runId form one fleet (the
// orchestrator-loop path), and everything else is a single-lane fleet. Grouping is
// honest — there is no temporal/actor clustering heuristic; lanes only group when the
// data links them.

export const DEFAULT_QUIET_AFTER_MINUTES = 10;
export const DEFAULT_SETTLED_FLEET_LIMIT = 50;
export const DEFAULT_FLEET_STALE_HOURS = 24;

export type FleetGroupKind = "fan-out" | "run" | "solo";
export type FleetGroupStatus = "live" | "settled";
export type FleetOutcome = Extract<RunStatus, "succeeded" | "failed" | "cancelled">;

export interface FleetProviderAdapter {
  raw: string;
  provider?: string;
  model?: string;
  effort?: string;
}

export interface FleetLane {
  taskId: UUID;
  delegationId?: UUID;
  runId?: UUID;
  title: string;
  status: WorkflowTaskStatus;
  terminal: boolean;
  assignedActorId?: UUID;
  assignedSurface?: AgentSurface;
  providerAdapter?: FleetProviderAdapter;
  laneRole?: FleetLaneRole;
  fleetCategory?: FleetLaneCategory;
  readOnly?: boolean;
  externalVerifierRequired?: boolean;
  laneClaims: string[];
  pendingQuestions: number;
  answeredQuestions: number;
  expiredQuestions: number;
  guidanceCount: number;
  createdAt: string;
  startedAt?: string;
  completedAt?: string;
  lastActivityAt: string;
  /** Minutes since last activity; only set for non-terminal lanes. */
  quietMinutes?: number;
  /** Wall-clock lane duration; only set for terminal lanes with a completion stamp. */
  durationMs?: number;
  error?: string;
  cancelReason?: string;
}

export interface FleetGroup {
  /** Participant-filtered question projection; callers must supply visible tasks/messages. */
  questionPacks?: QuestionPack[];
  /** Stable identifier: `fanout:<id>` | `run:<id>` | `task:<id>`. URL-safe by construction. */
  key: string;
  kind: FleetGroupKind;
  fanOutGroupId?: UUID;
  /** The run every lane shares, when they all share one (always set for run-kind groups). */
  runId?: UUID;
  title: string;
  status: FleetGroupStatus;
  /** Declared join outcome, or legacy all-terminal outcome. Missing evidence stays unknown. */
  outcome?: FleetOutcome;
  /** Immutable declared decision, independently of whether every lane has stopped. */
  join?: FanoutLifecycleProjection;
  lanes: FleetLane[];
  laneCount: number;
  statusCounts: Partial<Record<WorkflowTaskStatus, number>>;
  pendingQuestions: number;
  answeredQuestions: number;
  expiredQuestions: number;
  guidanceCount: number;
  quietLanes: number;
  surfaces: AgentSurface[];
  adapters: string[];
  /** Evidence-gate readiness for groups containing Serai fleet lane metadata. */
  fleetVerification?: FleetJoinVerification;
  startedAt: string;
  lastActivityAt: string;
  completedAt?: string;
  durationMs?: number;
  /** Fraction of lanes that succeeded; settled fleets only. */
  successRate?: number;
}

export interface FleetOverviewStats {
  totalFleets: number;
  activeFleets: number;
  settledFleets: number;
  totalLanes: number;
  liveLanes: number;
  pendingQuestions: number;
  quietLanes: number;
}

export interface FleetOverview {
  generatedAt: string;
  quietAfterMinutes: number;
  stats: FleetOverviewStats;
  active: FleetGroup[];
  settled: FleetGroup[];
}

export interface BuildFleetOverviewInput {
  workspaceId: UUID;
  projectId?: UUID;
  tasks: WorkflowTask[];
  actors?: readonly HubActor[];
  delegations?: DelegationRecord[];
  messages?: DelegationMessage[];
  /** Explicit actor-filtered packs. Count-only callers never gain raw dialogue fields. */
  questionPacks?: readonly QuestionPack[];
  runs?: RunRecord[];
  runEvents?: RunEventRecord[];
  /** Participant-filtered callers restrict empty declarations to this owner; null shows none. */
  declarationActorId?: UUID | null;
  now?: string;
  quietAfterMinutes?: number;
  settledLimit?: number;
}

export type FleetHygieneCandidateKind = "stale-run" | "stuck-lane" | "expired-question" | "orphan-lane";

export interface FleetHygieneCandidate {
  kind: FleetHygieneCandidateKind;
  id: UUID;
  title?: string;
  reason: string;
  ageHours: number;
  runId?: UUID;
  taskId?: UUID;
}

export interface FleetHeavyRun {
  runId: UUID;
  title?: string;
  status: RunStatus;
  eventCount: number;
}

export interface FleetHygieneReport {
  generatedAt: string;
  staleHours: number;
  totals: {
    runs: number;
    openRuns: number;
    tasks: number;
    openTasks: number;
    lanes: number;
    openLanes: number;
    pendingQuestions: number;
    expiredPendingQuestions: number;
    /** Sum of run.lastSequence over scoped runs — authoritative event volume. */
    recordedEvents: number;
  };
  candidates: FleetHygieneCandidate[];
  heaviestRuns: FleetHeavyRun[];
}

export interface ComputeFleetHygieneInput {
  workspaceId: UUID;
  projectId?: UUID;
  tasks: WorkflowTask[];
  messages?: DelegationMessage[];
  runs?: RunRecord[];
  now?: string;
  staleHours?: number;
}

function inScope(
  resource: { workspaceId: UUID; projectId?: UUID; scope?: string },
  input: { workspaceId: UUID; projectId?: UUID }
): boolean {
  if (resource.workspaceId !== input.workspaceId) return false;
  if (!input.projectId) return !resource.projectId || resource.scope === "global";
  return !resource.projectId || resource.scope === "global" || resource.projectId === input.projectId;
}

/** Parse a `provider/model/effort` adapter string (e.g. `codex/gpt-6-astra/high`). */
export function parseProviderAdapter(raw: string): FleetProviderAdapter {
  const segments = raw.split("/").map((segment) => segment.trim());
  return {
    raw,
    provider: segments[0] || undefined,
    model: segments[1] || undefined,
    effort: segments[2] || undefined
  };
}

function parseMs(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? undefined : parsed;
}

function maxIso(left: string, right: string | undefined): string {
  if (!right) return left;
  return right.localeCompare(left) > 0 ? right : left;
}

type LaneMessageStats = {
  pendingQuestions: number;
  answeredQuestions: number;
  expiredQuestions: number;
  guidanceCount: number;
  lastMessageAt?: string;
};

// Mirrors the lazy-TTL projection in listDelegationMessages: a pending question whose
// expiresAt has passed counts as expired even though nothing rewrote the row yet.
function effectiveMessageStatus(message: DelegationMessage, nowIso: string): DelegationMessage["status"] {
  if (message.status === "pending" && message.expiresAt && message.expiresAt.localeCompare(nowIso) <= 0) {
    return "expired";
  }
  return message.status;
}

function collectMessageStats(
  messages: DelegationMessage[],
  nowIso: string
): Map<UUID, LaneMessageStats> {
  const byTask = new Map<UUID, LaneMessageStats>();
  for (const message of messages) {
    const stats = byTask.get(message.taskId) ?? {
      pendingQuestions: 0,
      answeredQuestions: 0,
      expiredQuestions: 0,
      guidanceCount: 0
    };
    if (message.kind === "guidance") {
      stats.guidanceCount += 1;
    } else {
      const status = effectiveMessageStatus(message, nowIso);
      if (status === "pending") stats.pendingQuestions += 1;
      else if (status === "answered") stats.answeredQuestions += 1;
      else if (status === "expired") stats.expiredQuestions += 1;
    }
    stats.lastMessageAt = stats.lastMessageAt
      ? maxIso(stats.lastMessageAt, message.updatedAt)
      : message.updatedAt;
    byTask.set(message.taskId, stats);
  }
  return byTask;
}

function buildLane(
  task: WorkflowTask,
  delegation: DelegationRecord | undefined,
  messageStats: LaneMessageStats | undefined,
  nowMs: number
): FleetLane {
  const terminal = isTerminalWorkflowTaskStatus(task.status);
  const lastActivityAt = maxIso(task.updatedAt, messageStats?.lastMessageAt);
  const fleet = readFleetLaneMetadata(task.metadata);
  const lane: FleetLane = {
    taskId: task.id,
    delegationId: delegation?.id ?? task.delegationId,
    runId: task.runId,
    title: task.title,
    status: task.status,
    terminal,
    assignedActorId: task.assignedActorId,
    assignedSurface: task.assignedSurface,
    providerAdapter: task.providerAdapter ? parseProviderAdapter(task.providerAdapter) : undefined,
    laneRole: fleet?.laneRole,
    fleetCategory: fleet?.category,
    readOnly: fleet?.readOnly,
    externalVerifierRequired: fleet?.completionContract.externalVerifierRequired,
    laneClaims: task.laneClaims ?? [],
    pendingQuestions: messageStats?.pendingQuestions ?? 0,
    answeredQuestions: messageStats?.answeredQuestions ?? 0,
    expiredQuestions: messageStats?.expiredQuestions ?? 0,
    guidanceCount: messageStats?.guidanceCount ?? 0,
    createdAt: task.createdAt,
    startedAt: task.startedAt,
    completedAt: task.completedAt,
    lastActivityAt,
    error: task.error,
    cancelReason: task.cancelReason
  };
  if (!terminal) {
    const activityMs = parseMs(lastActivityAt);
    if (activityMs !== undefined) {
      lane.quietMinutes = Math.max(0, Math.floor((nowMs - activityMs) / 60_000));
    }
  } else if (task.completedAt) {
    const startMs = parseMs(task.startedAt ?? task.createdAt);
    const endMs = parseMs(task.completedAt);
    if (startMs !== undefined && endMs !== undefined) {
      lane.durationMs = Math.max(0, endMs - startMs);
    }
  }
  return lane;
}

// Aligned with settlementStatusForTasks in workflow-runs.ts so a settled fleet reads
// the same as its run settlement: any failed/blocked lane fails the fleet, otherwise
// any cancelled lane cancels it, otherwise it succeeded. Partial success shows up in
// successRate, not in a softer outcome.
function fleetOutcome(lanes: FleetLane[]): FleetOutcome {
  if (lanes.some((lane) => lane.status === "failed" || lane.status === "blocked")) return "failed";
  if (lanes.some((lane) => lane.status === "cancelled")) return "cancelled";
  return "succeeded";
}

function buildGroup(
  key: string,
  kind: FleetGroupKind,
  lanes: FleetLane[],
  tasks: WorkflowTask[],
  runsById: Map<UUID, RunRecord>,
  runEvents: RunEventRecord[],
  quietAfterMinutes: number,
  actors?: readonly HubActor[],
  declaredRunId?: UUID
): FleetGroup {
  const ordered = [...lanes].sort(
    (left, right) => left.createdAt.localeCompare(right.createdAt) || (left.providerAdapter?.raw || "").localeCompare(right.providerAdapter?.raw || "") || left.taskId.localeCompare(right.taskId)
  );
  const settled = ordered.length > 0 && ordered.every((lane) => lane.terminal);
  const statusCounts: Partial<Record<WorkflowTaskStatus, number>> = {};
  for (const lane of ordered) {
    statusCounts[lane.status] = (statusCounts[lane.status] ?? 0) + 1;
  }
  const sharedRunId = ordered.length === 0 ? declaredRunId : ordered.every((lane) => lane.runId && lane.runId === ordered[0]?.runId)
    ? ordered[0]?.runId : undefined;
  const sharedRun = sharedRunId ? runsById.get(sharedRunId) : undefined;
  const join = kind === "fan-out" && sharedRun
    ? readFanoutLifecycle(sharedRun, key.slice("fanout:".length), tasks, runEvents) : undefined;
  const startedAt = ordered.reduce(
    (min, lane) => (lane.createdAt.localeCompare(min) < 0 ? lane.createdAt : min),
    ordered[0]?.createdAt ?? sharedRun?.startedAt ?? ""
  );
  const lastActivityAt = ordered.reduce((max, lane) => maxIso(max, lane.lastActivityAt), ordered.length === 0 ? sharedRun?.updatedAt ?? startedAt : startedAt);
  const completedAt = settled
    ? ordered.reduce<string | undefined>(
        (max, lane) => maxIso(max ?? lane.completedAt ?? lane.lastActivityAt, lane.completedAt ?? lane.lastActivityAt),
        undefined
      )
    : undefined;
  const startMs = parseMs(startedAt);
  const endMs = parseMs(completedAt);
  const succeeded = ordered.filter((lane) => lane.status === "succeeded").length;
  const hasFleetMetadata = tasks.some((task) => Boolean(readFleetLaneMetadata(task.metadata)));
  const fleetVerification = hasFleetMetadata
    ? summarizeFleetJoinVerification(fanoutVerificationTasks(tasks, join?.winnerTaskIds ?? []), actors) : undefined;
  const group: FleetGroup = {
    key,
    kind,
    fanOutGroupId: kind === "fan-out" ? key.slice("fanout:".length) : undefined,
    runId: sharedRunId,
    title:
      sharedRun?.title ??
      (ordered.length > 1 ? `${ordered.length}-lane fleet` : ordered[0]?.title ?? "Fleet"),
    status: settled ? "settled" : "live",
    outcome: join ? join.status : settled ? fleetOutcome(ordered) : undefined,
    ...(join ? { join } : {}),
    lanes: ordered,
    laneCount: ordered.length,
    statusCounts,
    pendingQuestions: ordered.reduce((sum, lane) => sum + lane.pendingQuestions, 0),
    answeredQuestions: ordered.reduce((sum, lane) => sum + lane.answeredQuestions, 0),
    expiredQuestions: ordered.reduce((sum, lane) => sum + lane.expiredQuestions, 0),
    guidanceCount: ordered.reduce((sum, lane) => sum + lane.guidanceCount, 0),
    quietLanes: ordered.filter((lane) => !lane.terminal && (lane.quietMinutes ?? 0) >= quietAfterMinutes).length,
    surfaces: [...new Set(ordered.map((lane) => lane.assignedSurface).filter((surface): surface is AgentSurface => Boolean(surface)))],
    adapters: [...new Set(ordered.map((lane) => lane.providerAdapter?.raw).filter((raw): raw is string => Boolean(raw)))],
    fleetVerification,
    startedAt,
    lastActivityAt,
    completedAt,
    durationMs: settled && startMs !== undefined && endMs !== undefined ? Math.max(0, endMs - startMs) : undefined,
    successRate: settled && ordered.length > 0 ? succeeded / ordered.length : undefined
  };
  return group;
}

/** Stable group key for a delegation task given the set of runIds shared by 2+ lanes. */
export function fleetGroupKeyForTask(task: WorkflowTask, sharedRunIds: ReadonlySet<UUID>): string {
  if (task.fanOutGroupId) return `fanout:${task.fanOutGroupId}`;
  if (task.runId && sharedRunIds.has(task.runId)) return `run:${task.runId}`;
  return `task:${task.id}`;
}

export function buildFleetOverview(input: BuildFleetOverviewInput): FleetOverview {
  const nowIso = input.now ?? new Date().toISOString();
  const nowMs = Date.parse(nowIso);
  const quietAfterMinutes = input.quietAfterMinutes ?? DEFAULT_QUIET_AFTER_MINUTES;
  const settledLimit = input.settledLimit ?? DEFAULT_SETTLED_FLEET_LIMIT;
  const scope = { workspaceId: input.workspaceId, projectId: input.projectId };

  const tasks = input.tasks.filter((task) => task.kind === "delegation" && inScope(task, scope));
  const delegationsByTask = new Map<UUID, DelegationRecord>();
  for (const record of input.delegations ?? []) {
    if (inScope(record, scope)) delegationsByTask.set(record.taskId, record);
  }
  const messageStats = collectMessageStats(
    (input.messages ?? []).filter((message) => inScope(message, scope)),
    nowIso
  );
  const runsById = new Map<UUID, RunRecord>();
  for (const run of input.runs ?? []) {
    if (inScope(run, scope)) runsById.set(run.id, run);
  }

  // A runId only forms a group when 2+ non-fan-out delegation tasks share it; every
  // solo `delegateTask` mints its own run, so without this floor each solo lane would
  // masquerade as a one-lane "run fleet".
  const runIdCounts = new Map<UUID, number>();
  for (const task of tasks) {
    if (!task.fanOutGroupId && task.runId) {
      runIdCounts.set(task.runId, (runIdCounts.get(task.runId) ?? 0) + 1);
    }
  }
  const sharedRunIds = new Set<UUID>([...runIdCounts.entries()].filter(([, count]) => count >= 2).map(([id]) => id));

  const lanesByKey = new Map<string, FleetLane[]>();
  const tasksByKey = new Map<string, WorkflowTask[]>();
  const kindsByKey = new Map<string, FleetGroupKind>();
  for (const task of tasks) {
    const key = fleetGroupKeyForTask(task, sharedRunIds);
    const lane = buildLane(task, delegationsByTask.get(task.id), messageStats.get(task.id), nowMs);
    const existing = lanesByKey.get(key);
    if (existing) existing.push(lane);
    else lanesByKey.set(key, [lane]);
    const existingTasks = tasksByKey.get(key);
    if (existingTasks) existingTasks.push(task);
    else tasksByKey.set(key, [task]);
    kindsByKey.set(key, key.startsWith("fanout:") ? "fan-out" : key.startsWith("run:") ? "run" : "solo");
  }

  const groups = [...lanesByKey.entries()].map(([key, lanes]) =>
    buildGroup(key, kindsByKey.get(key) ?? "solo", lanes, tasksByKey.get(key) ?? [], runsById, input.runEvents ?? [], quietAfterMinutes, input.actors)
  );
  // A durable declaration can precede its first child or outlive a windowed task read.
  // Keep it visible as unresolved work instead of dropping the empty group entirely.
  for (const run of runsById.values()) {
    // Terminal history can outlive its task window; missing children do not reopen it.
    if (isTerminalRunStatus(run.status)) continue;
    if (input.declarationActorId !== undefined && run.actorId !== input.declarationActorId) continue;
    const policies = run.safeSummary?.fanOutJoinPolicies;
    const ids = new Set(policies && typeof policies === "object" && !Array.isArray(policies) ? Object.keys(policies) : []);
    if (typeof run.safeSummary?.fanOutGroupId === "string") ids.add(run.safeSummary.fanOutGroupId);
    for (const id of ids) {
      const key = `fanout:${id}`;
      if (lanesByKey.has(key) || !readFanoutLifecycle(run, id, [], input.runEvents ?? [])) continue;
      groups.push(buildGroup(key, "fan-out", [], [], runsById, input.runEvents ?? [], quietAfterMinutes, input.actors, run.id));
    }
  }
  if (input.questionPacks) {
    for (const group of groups) {
      const taskIds = new Set(group.lanes.map((lane) => lane.taskId));
      const messageIds = new Set((input.messages ?? [])
        .filter((message) => inScope(message, scope) && taskIds.has(message.taskId)).map((message) => message.id));
      group.questionPacks = input.questionPacks.filter((pack) => pack.messageIds.some((id) => messageIds.has(id)));
    }
  }
  const active = groups
    .filter((group) => group.status === "live")
    .sort((left, right) => right.lastActivityAt.localeCompare(left.lastActivityAt) || left.key.localeCompare(right.key));
  const settledAll = groups
    .filter((group) => group.status === "settled")
    .sort((left, right) =>
      (right.completedAt ?? right.lastActivityAt).localeCompare(left.completedAt ?? left.lastActivityAt) || left.key.localeCompare(right.key)
    );

  return {
    generatedAt: nowIso,
    quietAfterMinutes,
    stats: {
      totalFleets: groups.length,
      activeFleets: active.length,
      settledFleets: settledAll.length,
      totalLanes: tasks.length,
      liveLanes: groups.reduce(
        (sum, group) => sum + group.lanes.filter((lane) => !lane.terminal).length,
        0
      ),
      pendingQuestions: groups.reduce((sum, group) => sum + group.pendingQuestions, 0),
      quietLanes: groups.reduce((sum, group) => sum + group.quietLanes, 0)
    },
    active,
    settled: settledAll.slice(0, settledLimit)
  };
}

/** Find one fleet group by its stable key, or undefined when no lane matches. */
export function findFleetGroup(input: BuildFleetOverviewInput & { key: string }): FleetGroup | undefined {
  const overview = buildFleetOverview({ ...input, settledLimit: Number.MAX_SAFE_INTEGER });
  return [...overview.active, ...overview.settled].find((group) => group.key === input.key);
}

function ageHoursSince(value: string | undefined, nowMs: number): number {
  const parsed = parseMs(value);
  if (parsed === undefined) return 0;
  const diff = Math.max(0, Math.round(((nowMs - parsed) / 3_600_000) * 10) / 10);
  return Number.isFinite(diff) ? diff : 0;
}

export function computeFleetHygiene(input: ComputeFleetHygieneInput): FleetHygieneReport {
  const nowIso = input.now ?? new Date().toISOString();
  const nowMs = Date.parse(nowIso);
  const staleHours = input.staleHours ?? DEFAULT_FLEET_STALE_HOURS;
  const scope = { workspaceId: input.workspaceId, projectId: input.projectId };

  const tasks = input.tasks.filter((task) => inScope(task, scope));
  const lanes = tasks.filter((task) => task.kind === "delegation");
  const runs = (input.runs ?? []).filter((run) => inScope(run, scope));
  const runsById = new Map(runs.map((run) => [run.id, run]));
  const messages = (input.messages ?? []).filter((message) => inScope(message, scope));

  const candidates: FleetHygieneCandidate[] = [];

  // Mirrors reapCandidateForRun semantics (all tasks terminal, or quiet past the
  // threshold with no live task) so the reap action covers exactly what this lists.
  for (const run of runs) {
    if (isTerminalRunStatus(run.status)) continue;
    const runTasks = tasks.filter((task) => task.runId === run.id);
    const allTerminal = runTasks.every((task) => isTerminalWorkflowTaskStatus(task.status));
    const ageHours = ageHoursSince(run.updatedAt ?? run.startedAt, nowMs);
    if (runTasks.length > 0 && allTerminal) {
      candidates.push({
        kind: "stale-run",
        id: run.id,
        runId: run.id,
        title: run.title,
        reason: `all ${runTasks.length} task(s) are terminal but the run never settled`,
        ageHours
      });
    } else if (allTerminal && ageHours >= staleHours) {
      candidates.push({
        kind: "stale-run",
        id: run.id,
        runId: run.id,
        title: run.title,
        reason: `run has no live task and has been quiet for ${ageHours}h`,
        ageHours
      });
    }
  }

  for (const task of lanes) {
    if (isTerminalWorkflowTaskStatus(task.status)) continue;
    const run = task.runId ? runsById.get(task.runId) : undefined;
    if (run && isTerminalRunStatus(run.status)) {
      candidates.push({
        kind: "orphan-lane",
        id: task.id,
        taskId: task.id,
        runId: task.runId,
        title: task.title,
        reason: `lane is still ${task.status} but its run is ${run.status}`,
        ageHours: ageHoursSince(task.updatedAt, nowMs)
      });
      continue;
    }
    const ageHours = ageHoursSince(task.updatedAt, nowMs);
    if (ageHours >= staleHours) {
      candidates.push({
        kind: "stuck-lane",
        id: task.id,
        taskId: task.id,
        runId: task.runId,
        title: task.title,
        reason: `lane has been ${task.status} with no activity for ${ageHours}h`,
        ageHours
      });
    }
  }

  let pendingQuestions = 0;
  let expiredPendingQuestions = 0;
  for (const message of messages) {
    if (message.kind !== "question") continue;
    if (message.status !== "pending") continue;
    if (message.expiresAt && message.expiresAt.localeCompare(nowIso) <= 0) {
      expiredPendingQuestions += 1;
      candidates.push({
        kind: "expired-question",
        id: message.id,
        taskId: message.taskId,
        runId: message.runId,
        title: message.body.length > 80 ? `${message.body.slice(0, 80)}…` : message.body,
        reason: `question TTL passed ${ageHoursSince(message.expiresAt, nowMs)}h ago and is still pending`,
        ageHours: ageHoursSince(message.expiresAt, nowMs)
      });
    } else {
      pendingQuestions += 1;
    }
  }

  candidates.sort((left, right) => right.ageHours - left.ageHours || left.id.localeCompare(right.id));

  const heaviestRuns = [...runs]
    .filter((run) => run.lastSequence > 0)
    .sort((left, right) => right.lastSequence - left.lastSequence || left.id.localeCompare(right.id))
    .slice(0, 5)
    .map((run) => ({ runId: run.id, title: run.title, status: run.status, eventCount: run.lastSequence }));

  return {
    generatedAt: nowIso,
    staleHours,
    totals: {
      runs: runs.length,
      openRuns: runs.filter((run) => !isTerminalRunStatus(run.status)).length,
      tasks: tasks.length,
      openTasks: tasks.filter((task) => !isTerminalWorkflowTaskStatus(task.status)).length,
      lanes: lanes.length,
      openLanes: lanes.filter((task) => !isTerminalWorkflowTaskStatus(task.status)).length,
      pendingQuestions,
      expiredPendingQuestions,
      recordedEvents: runs.reduce((sum, run) => sum + (run.lastSequence ?? 0), 0)
    },
    candidates,
    heaviestRuns
  };
}
