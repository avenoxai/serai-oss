import {
  type AgentSurface,
  type CompactionArtifact,
  type DelegationRecord,
  type HubDataset,
  type WorkflowSchedule,
  type WorkflowTask,
  compareIsoInstants,
  describeWorkflowTaskRecovery,
  readWorkflowScheduleLease,
  type WorkflowLeaseReadout,
  type WorkflowTaskRecoveryReadout,
  workflowScheduleForListing,
  workflowTaskForListing
} from "@serai/core";
import { authorizeWebViewer } from "../actor-auth";
import { getRequestDbClient } from "../request-context";
import { loadRuntimeStoreSnapshot } from "../runtime-store";
import { resolveWebScope } from "../scope-resolver";

export const WORKFLOW_SCHEDULE_ROW_LIMIT = 24;
export const WORKFLOW_TASK_ROW_LIMIT = 24;
export const WORKFLOW_ARTIFACT_ROW_LIMIT = 12;

// Read-only: getWorkflowsDashboard only projects over store.snapshot() and never flushes,
// so it is served from the shared read snapshot (short TTL). See lib/runtime-snapshot-cache.ts.
async function loadStore(scope: { workspaceId?: string; projectId?: string }) {
  return loadRuntimeStoreSnapshot(scope, { sections: ["execution"] });
}

function inScope<T extends { workspaceId: string; projectId?: string; scope?: string }>(
  item: T,
  input: { workspaceId: string; projectId?: string }
) {
  if (item.workspaceId !== input.workspaceId) return false;
  if (!input.projectId) return !item.projectId || item.scope === "global";
  return !item.projectId || item.scope === "global" || item.projectId === input.projectId;
}

function matchesSurface(value: { surface?: AgentSurface }, surface?: AgentSurface): boolean {
  return !surface || value.surface === surface;
}

function taskMatchesSurface(
  task: WorkflowTask,
  input: { surface?: AgentSurface; schedulesById: ReadonlyMap<string, WorkflowSchedule>; runsById: ReadonlyMap<string, HubDataset["runs"][number]> }
): boolean {
  if (!input.surface) return true;
  if (task.assignedSurface) return task.assignedSurface === input.surface;
  if (task.scheduleId) {
    const schedule = input.schedulesById.get(task.scheduleId);
    if (schedule) return schedule.surface === input.surface;
  }
  if (task.runId) {
    const run = input.runsById.get(task.runId);
    if (run) return run.surface === input.surface;
  }
  return false;
}

export type WorkflowsDashboard = {
  source: "demo" | "supabase";
  stats: {
    schedules: number;
    activeSchedules: number;
    openTasks: number;
    waitingApproval: number;
    compactionArtifacts: number;
  };
  schedules: Array<Omit<WorkflowSchedule, "claimToken"> & { lease: WorkflowLeaseReadout }>;
  tasks: Array<Omit<WorkflowTask, "claimToken"> & { delegation?: DelegationRecord; recovery: WorkflowTaskRecoveryReadout }>;
  artifacts: CompactionArtifact[];
};

export async function getWorkflowsDashboard(input: {
  workspaceId?: string;
  projectId?: string;
  actorId?: string;
  surface?: AgentSurface;
} = {}): Promise<WorkflowsDashboard> {
  const db = await getRequestDbClient();
  const scope = await resolveWebScope(db, input);
  if ("error" in scope) {
    return {
      source: db.kind === "supabase" ? "supabase" : "demo",
      stats: { schedules: 0, activeSchedules: 0, openTasks: 0, waitingApproval: 0, compactionArtifacts: 0 },
      schedules: [],
      tasks: [],
      artifacts: []
    };
  }
  const { workspaceId, projectId } = scope;
  const store = await loadStore({ workspaceId, projectId });
  const dataset = store.snapshot();
  await authorizeWebViewer(db, dataset, { workspaceId, projectId, requestedActorId: input.actorId });

  const schedulesById = new Map(dataset.workflowSchedules.map((schedule) => [schedule.id, schedule]));
  const runsById = new Map(dataset.runs.map((run) => [run.id, run]));
  const allSchedules = dataset.workflowSchedules
    .filter((schedule) => inScope(schedule, { workspaceId, projectId }) && matchesSurface(schedule, input.surface))
    // Older rows can carry an offset ("+03:00") or no fraction, so order by the instant, not the string.
    .sort((left, right) => compareIsoInstants(left.nextRunAt, right.nextRunAt));
  // A listing never carries a schedule's run claim token, whoever asks.
  const now = new Date().toISOString();
  const schedules = allSchedules.slice(0, WORKFLOW_SCHEDULE_ROW_LIMIT).map((schedule) => ({
    ...workflowScheduleForListing(schedule), lease: readWorkflowScheduleLease(schedule, { now, capabilities: store.capabilities })
  }));
  const allTasks = dataset.workflowTasks
    .filter((task) => inScope(task, { workspaceId, projectId }) && taskMatchesSurface(task, { surface: input.surface, schedulesById, runsById }))
    .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
  const tasks = allTasks
    .slice(0, WORKFLOW_TASK_ROW_LIMIT)
    // Any authorized viewer of the workspace reads this dashboard, so a task row never carries its
    // claim token here.
    .map((task) => ({
      ...workflowTaskForListing(task),
      recovery: describeWorkflowTaskRecovery(dataset, task, { now, capabilities: store.capabilities }),
      delegation: dataset.delegationRecords.find((record) => record.taskId === task.id)
    }));
  const allArtifacts = dataset.compactionArtifacts
    .filter((artifact) => inScope(artifact, { workspaceId, projectId }) && matchesSurface(artifact, input.surface))
    .sort((left, right) => right.createdAt.localeCompare(left.createdAt));
  const artifacts = allArtifacts.slice(0, WORKFLOW_ARTIFACT_ROW_LIMIT);

  return {
    source: db.kind === "supabase" ? "supabase" : "demo",
    stats: {
      schedules: allSchedules.length,
      activeSchedules: allSchedules.filter((schedule) => schedule.status === "active").length,
      openTasks: allTasks.filter((task) => !["succeeded", "failed", "cancelled"].includes(task.status)).length,
      waitingApproval: allTasks.filter((task) => task.status === "waiting_approval").length,
      compactionArtifacts: allArtifacts.length
    },
    schedules,
    tasks,
    artifacts
  };
}
