import {
  buildFleetOverview,
  rankAttentionItems,
  computeFleetHygiene,
  computeHubHealth,
  isHostExecutionTicketApproval,
  isTerminalRunStatus,
  type HubDataset
} from "@serai/core";
import type {
  AttentionItem,
  BoardChange,
  BoardHealthSignal,
  BoardScope,
  BoardSnapshot,
  RunningWorkItem,
  StuckWorkItem
} from "@/components/board/model";

type SnapshotStore = { snapshot(): HubDataset };

const TERMINAL_TASK_STATUSES = new Set(["cancelled", "succeeded", "failed"]);

function inScope(
  resource: { workspaceId: string; projectId?: string; scope?: string },
  scope: BoardScope
): boolean {
  if (resource.workspaceId !== scope.workspaceId) return false;
  if (!scope.projectId) return !resource.projectId || resource.scope === "global";
  return !resource.projectId || resource.scope === "global" || resource.projectId === scope.projectId;
}

/**
 * Deep link to ONE run's durable timeline. `/activity` alone renders the Live war-room view,
 * which ignores `runId` entirely — only the History view reads it (`resolveView` in
 * `app/app/activity/page-client.tsx` switches on `view=history`, and `HistoryView` is what pulls
 * `runId` out of the query). Board links that omitted `view=history` therefore dropped the
 * operator on Live with the run filter silently discarded. `run-history.tsx` already links this
 * exact shape; this keeps the board on it.
 */
function runHistoryHref(runId: string): string {
  return `/activity?view=history&runId=${encodeURIComponent(runId)}`;
}

function ageMs(iso: string | undefined, nowMs: number): number {
  const parsed = iso ? Date.parse(iso) : Number.NaN;
  return Number.isFinite(parsed) ? Math.max(0, nowMs - parsed) : 0;
}

function attentionBase(scope: BoardScope, projectId?: string): Pick<AttentionItem, "workspaceId" | "projectId"> {
  return {
    workspaceId: scope.workspaceId,
    ...(projectId ? { projectId } : {})
  };
}

export async function buildLocalAttentionItems(
  store: SnapshotStore,
  scope: BoardScope,
  options: { now?: string } = {}
): Promise<AttentionItem[]> {
  const dataset = store.snapshot();
  const now = options.now ?? new Date().toISOString();
  const nowMs = Date.parse(now);
  const items: AttentionItem[] = [];

  for (const approval of dataset.approvals.filter(
    (row) => inScope(row, scope) && row.status === "pending" && !isHostExecutionTicketApproval(row)
  )) {
    items.push({
      id: `approval:${approval.id}`,
      ...attentionBase(scope, approval.projectId),
      domain: "approval",
      title: `Approve ${approval.toolName}`,
      why: approval.reason || "A governed action is waiting for an operator decision.",
      urgency: approval.riskLevel === "destructive" || approval.riskLevel === "external" ? "now" : "today",
      ageMs: ageMs(approval.requestedAt, nowMs),
      consequence: "The gated work remains paused until this decision is resolved.",
      action: { label: "Review approval", href: "/approvals" },
      sourceRef: { kind: "approval", id: approval.id }
    });
  }

  for (const message of dataset.delegationMessages.filter((row) =>
    inScope(row, scope) && row.kind === "question" && row.status === "pending"
  )) {
    const expired = Boolean(message.expiresAt && Date.parse(message.expiresAt) <= nowMs);
    items.push({
      id: `delegation-question:${message.id}`,
      ...attentionBase(scope, message.projectId),
      domain: "delegation-question",
      title: message.body.length > 88 ? `${message.body.slice(0, 87)}…` : message.body,
      why: expired ? "A delegate question passed its answer deadline." : "A delegate needs an operator answer to continue.",
      urgency: "now",
      ageMs: ageMs(message.createdAt, nowMs),
      consequence: expired
        ? "The delegate may proceed with its default while the recorded question remains unresolved."
        : "The assigned lane cannot make its intended decision with confidence.",
      action: { label: "Answer question", href: "/agents" },
      sourceRef: { kind: "delegation-question", id: message.id }
    });
  }

  for (const task of dataset.workflowTasks.filter((row) => inScope(row, scope))) {
    if (TERMINAL_TASK_STATUSES.has(task.status) || task.status === "running") continue;
    const taskAge = ageMs(task.updatedAt ?? task.createdAt, nowMs);
    if (task.status === "waiting_agent" && taskAge < 15 * 60 * 1000) continue;
    const waitingApproval = task.status === "waiting_approval";
    const blocked = task.status === "blocked";
    items.push({
      id: `task:${task.id}`,
      ...attentionBase(scope, task.projectId),
      domain: "task",
      title: task.title,
      why: blocked
        ? task.error || "The workflow task is blocked."
        : waitingApproval
          ? "The workflow task is waiting for approval."
          : "The workflow task has not been claimed by an agent.",
      urgency: blocked || waitingApproval ? "now" : taskAge >= 60 * 60 * 1000 ? "today" : "soon",
      ageMs: taskAge,
      consequence: "Its parent objective cannot settle while this task remains open.",
      action: { label: "Inspect task", href: task.runId ? runHistoryHref(task.runId) : "/automations" },
      sourceRef: { kind: "workflow-task", id: task.id }
    });
  }

  const hygiene = computeFleetHygiene({
    workspaceId: scope.workspaceId,
    projectId: scope.projectId,
    tasks: dataset.workflowTasks,
    messages: dataset.delegationMessages,
    runs: dataset.runs,
    now,
    staleHours: 2
  });
  for (const candidate of hygiene.candidates) {
    items.push({
      id: `fleet:${candidate.kind}:${candidate.id}`,
      ...attentionBase(scope, scope.projectId),
      domain: "fleet",
      title: candidate.title || "Fleet state needs attention",
      why: candidate.reason,
      urgency: candidate.kind === "orphan-lane" || candidate.kind === "expired-question" ? "now" : "today",
      ageMs: Math.max(0, candidate.ageHours * 60 * 60 * 1000),
      consequence: "Fleet settlement and verification may no longer reflect live work.",
      action: { label: "Open fleet hygiene", href: "/fleet?view=hygiene" },
      sourceRef: { kind: candidate.kind, id: candidate.id }
    });
  }

  const installsById = new Map(dataset.extensionInstalls.map((install) => [install.id, install]));
  for (const binding of dataset.projectToolBindings.filter((row) => inScope(row, scope))) {
    const install = installsById.get(binding.installId);
    if (binding.status === "active" && install?.status === "installed") continue;
    items.push({
      id: `credential:${binding.id}`,
      ...attentionBase(scope, binding.projectId),
      domain: "credential",
      title: `${binding.toolSlug} is not ready`,
      why: binding.status === "needs_credentials"
        ? "The bound tool is missing required credential references."
        : install
          ? `The tool binding is ${binding.status} and its install is ${install.status}.`
          : "The tool binding points to an install that is no longer present.",
      urgency: binding.status === "needs_credentials" ? "today" : "soon",
      ageMs: ageMs(binding.boundAt, nowMs),
      consequence: "Agents selecting this tool will be unable to execute it successfully.",
      action: { label: "Repair connector", href: "/tools" },
      sourceRef: { kind: "project-tool-binding", id: binding.id }
    });
  }

  for (const schedule of dataset.workflowSchedules.filter((row) =>
    inScope(row, scope) && row.status === "active" && Date.parse(row.nextRunAt) < nowMs
  )) {
    const overdueMs = ageMs(schedule.nextRunAt, nowMs);
    const missedThreeTicks = Boolean(schedule.intervalMinutes && overdueMs >= schedule.intervalMinutes * 3 * 60 * 1000);
    items.push({
      id: `schedule:${schedule.id}`,
      ...attentionBase(scope, schedule.projectId),
      domain: "schedule",
      title: `${schedule.name} missed its cadence`,
      why: `Its next-fire timestamp passed without a newer schedule state.`,
      urgency: missedThreeTicks ? "now" : "today",
      ageMs: overdueMs,
      consequence: "Recurring work may be silently absent until the scheduler is restored.",
      action: { label: "Inspect automations", href: "/automations" },
      sourceRef: { kind: "workflow-schedule", id: schedule.id }
    });
  }

  for (const note of dataset.scratchpadNotes.filter((row) =>
    inScope(row, scope)
    && row.status === "open"
    && row.duplicateOfId === undefined
    && (row.severity === "high" || (row.occurrenceCount ?? 1) >= 3)
  )) {
    const occurrenceCount = note.occurrenceCount ?? 1;
    const reporterSurfaces = note.reporterSurfaces?.length ? note.reporterSurfaces : [note.surface];
    const reporterSurfaceCount = new Set(reporterSurfaces).size;
    const recurrence = `${occurrenceCount} occurrence${occurrenceCount === 1 ? "" : "s"} across ${reporterSurfaceCount} surface${reporterSurfaceCount === 1 ? "" : "s"}`;
    items.push({
      id: `scratchpad:${note.id}`,
      ...attentionBase(scope, note.projectId),
      domain: "scratchpad",
      title: note.title,
      why: note.severity === "high"
        ? `High-severity hub friction remains open · ${recurrence}.`
        : `Repeated hub friction remains open · ${recurrence}.`,
      urgency: note.severity === "high" ? "today" : "soon",
      ageMs: ageMs(note.firstSeenAt ?? note.createdAt, nowMs),
      consequence: note.severity === "high"
        ? "The reproduced failure mode may keep slowing or misleading other agents."
        : "The recurring failure mode may continue until its canonical finding is triaged.",
      action: { label: "Triage note", href: `/scratchpad?noteId=${encodeURIComponent(note.id)}` },
      sourceRef: { kind: "scratchpad-note", id: note.id }
    });
  }

  for (const skill of dataset.skills.filter((row) => inScope(row, scope) && row.status === "approved")) {
    items.push({
      id: `skill-candidate:${skill.id}`,
      ...attentionBase(scope, skill.projectId),
      domain: "skill-candidate",
      title: `${skill.name} is approved but inactive`,
      why: "A reviewed skill candidate is ready for its final promotion decision.",
      urgency: "soon",
      ageMs: ageMs(skill.updatedAt, nowMs),
      consequence: "The verified procedure will not be available to future sessions.",
      action: { label: "Review skill", href: "/skills" },
      sourceRef: { kind: "skill-candidate", id: skill.id }
    });
  }

  for (const syncState of dataset.skillSyncStates.filter((row) => inScope(row, scope) && row.status === "conflict")) {
    items.push({
      id: `sync:${syncState.id}`,
      ...attentionBase(scope, syncState.projectId),
      domain: "sync",
      title: `${syncState.slug} has a sync conflict`,
      why: "The local and hub skill copies changed independently.",
      urgency: "now",
      ageMs: ageMs(syncState.updatedAt, nowMs),
      consequence: "A later sync may preserve the wrong procedural version without operator resolution.",
      action: { label: "Inspect skill sync", href: "/skills" },
      sourceRef: { kind: "skill-sync-state", id: syncState.id }
    });
  }

  return rankAttentionItems(items, now);
}

function buildRunning(dataset: HubDataset, scope: BoardScope, now: string): RunningWorkItem[] {
  const nowMs = Date.parse(now);
  const overview = buildFleetOverview({
    workspaceId: scope.workspaceId,
    projectId: scope.projectId,
    tasks: dataset.workflowTasks,
    delegations: dataset.delegationRecords,
    messages: dataset.delegationMessages,
    runs: dataset.runs,
    runEvents: dataset.runEvents,
    now
  });
  const fleetRunIds = new Set(overview.active.flatMap((fleet) => fleet.runId ? [fleet.runId] : []));
  const fleets: RunningWorkItem[] = overview.active.map((fleet) => ({
    id: fleet.key,
    kind: "fleet",
    title: fleet.title,
    status: "running",
    startedAt: fleet.startedAt,
    lastActivityAt: fleet.lastActivityAt,
    ageMs: ageMs(fleet.startedAt, nowMs),
    laneCount: fleet.laneCount,
    href: `/fleet/${encodeURIComponent(fleet.key)}`
  }));
  const runs: RunningWorkItem[] = dataset.runs
    .filter((run) => inScope(run, scope) && !isTerminalRunStatus(run.status) && !fleetRunIds.has(run.id))
    .map((run) => ({
      id: run.id,
      kind: "run" as const,
      title: run.title || run.task || "Untitled run",
      status: run.status === "running" ? "running" as const : "waiting" as const,
      startedAt: run.startedAt,
      lastActivityAt: run.updatedAt,
      ageMs: ageMs(run.startedAt, nowMs),
      href: runHistoryHref(run.id)
    }));
  return [...fleets, ...runs]
    .sort((left, right) => right.lastActivityAt.localeCompare(left.lastActivityAt) || left.id.localeCompare(right.id))
    .slice(0, 12);
}

function buildStuck(dataset: HubDataset, scope: BoardScope, now: string): StuckWorkItem[] {
  const nowMs = Date.parse(now);
  const runsById = new Map(dataset.runs.map((run) => [run.id, run]));
  const actorsById = new Map(dataset.actors.map((actor) => [actor.id, actor]));
  const pendingQuestionByTask = new Map(dataset.delegationMessages
    .filter((message) => message.kind === "question" && message.status === "pending")
    .map((message) => [message.taskId, message]));

  return dataset.workflowTasks
    .filter((task) => inScope(task, scope) && !TERMINAL_TASK_STATUSES.has(task.status))
    .flatMap((task): StuckWorkItem[] => {
      const quietMs = ageMs(task.updatedAt ?? task.createdAt, nowMs);
      const question = pendingQuestionByTask.get(task.id);
      const isStuck = task.status === "blocked" || task.status === "waiting_approval" ||
        (task.status === "waiting_agent" && quietMs >= 15 * 60 * 1000) ||
        (task.status === "running" && quietMs >= 2 * 60 * 60 * 1000) || Boolean(question);
      if (!isStuck) return [];

      const actor = task.assignedActorId ? actorsById.get(task.assignedActorId) : undefined;
      const reason = task.status === "blocked"
        ? task.error || "Task reported a blocked state."
        : question
          ? "A delegate question is waiting for an operator answer."
          : task.status === "waiting_approval"
            ? "A required approval has not been decided."
            : task.status === "waiting_agent"
              ? "No assigned agent has claimed the task."
              : "The task is still running but has been silent for over two hours.";
      const nextUnblockAction = question
        ? { label: "Answer the delegate", href: "/agents" }
        : task.status === "waiting_approval"
          ? { label: "Review approval", href: "/approvals" }
          : { label: "Inspect the run", href: task.runId ? runHistoryHref(task.runId) : "/automations" };
      return [{
        id: task.id,
        title: task.title,
        reason,
        durationMs: quietMs,
        blockingDependency: question
          ? "Operator answer"
          : task.approvalId
            ? `Approval ${task.approvalId}`
            : actor?.displayName || task.assignedSurface || "Unidentified dependency",
        impactedObjective: task.runId
          ? runsById.get(task.runId)?.title || runsById.get(task.runId)?.task || task.title
          : task.title,
        nextUnblockAction
      }];
    })
    .sort((left, right) => right.durationMs - left.durationMs || left.id.localeCompare(right.id));
}

function safeResultSummary(value: Record<string, unknown> | undefined): string | undefined {
  if (!value) return undefined;
  const summary = value.summary;
  if (typeof summary === "string" && summary.trim()) return summary.trim();
  for (const key of ["touchedFiles", "artifacts", "commits"] as const) {
    const rows = value[key];
    if (Array.isArray(rows) && rows.length > 0) return `${rows.length} ${key.replace(/([A-Z])/g, " $1").toLowerCase()} recorded.`;
  }
  return undefined;
}

function snapshotScore(axes: Record<string, unknown>): number | undefined {
  const scores = Object.values(axes).flatMap((axis) => {
    if (!axis || typeof axis !== "object" || Array.isArray(axis)) return [];
    const score = (axis as Record<string, unknown>).score;
    return typeof score === "number" && Number.isFinite(score) ? [score] : [];
  });
  return scores.length ? scores.reduce((sum, score) => sum + score, 0) / scores.length : undefined;
}

function buildChanges(dataset: HubDataset, scope: BoardScope): BoardChange[] {
  const changes: BoardChange[] = [];
  for (const run of dataset.runs.filter((row) => inScope(row, scope) && isTerminalRunStatus(row.status))) {
    const occurredAt = run.finishedAt ?? run.cancelledAt ?? run.updatedAt;
    changes.push({
      id: `run:${run.id}:${run.status}`,
      kind: run.status === "succeeded" ? "completed" : "failed",
      title: run.title || run.task || "Run settled",
      summary: run.status === "succeeded" ? "Work completed successfully." : `Run settled as ${run.status}.`,
      occurredAt,
      href: runHistoryHref(run.id)
    });
  }
  for (const task of dataset.workflowTasks.filter((row) => inScope(row, scope) && row.status === "blocked")) {
    changes.push({
      id: `task-stuck:${task.id}`,
      kind: "stuck",
      title: task.title,
      summary: task.error || "Task entered a blocked state.",
      occurredAt: task.updatedAt,
      href: task.runId ? runHistoryHref(task.runId) : "/automations"
    });
  }
  for (const task of dataset.workflowTasks.filter((row) => inScope(row, scope) && row.status === "succeeded")) {
    const summary = safeResultSummary(task.safeResult);
    if (!summary) continue;
    changes.push({
      id: `artifact:${task.id}`,
      kind: "artifact",
      title: `${task.title} produced output`,
      summary,
      occurredAt: task.completedAt ?? task.updatedAt,
      href: task.runId ? runHistoryHref(task.runId) : "/worklog"
    });
  }
  for (const entry of dataset.worklogEntries.filter((row) => inScope(row, scope))) {
    changes.push({
      id: `worklog:${entry.id}`,
      kind: "decision",
      title: entry.title,
      summary: entry.summary,
      occurredAt: entry.recordedAt,
      href: "/worklog"
    });
  }
  for (const approval of dataset.approvals.filter(
    (row) => inScope(row, scope) && row.status === "pending" && !isHostExecutionTicketApproval(row)
  )) {
    changes.push({
      id: `human-gate:${approval.id}`,
      kind: "human-gate",
      title: `New gate for ${approval.toolName}`,
      summary: approval.reason,
      occurredAt: approval.requestedAt,
      href: "/approvals"
    });
  }

  const snapshots = dataset.healthScoreSnapshots
    .filter((row) => inScope(row, scope))
    .sort((left, right) => left.computedAt.localeCompare(right.computedAt));
  if (snapshots.length >= 2) {
    const previous = snapshots[snapshots.length - 2]!;
    const latest = snapshots[snapshots.length - 1]!;
    const previousScore = snapshotScore(previous.axes);
    const latestScore = snapshotScore(latest.axes);
    if (previousScore !== undefined && latestScore !== undefined && Math.abs(latestScore - previousScore) >= 0.05) {
      const recovered = latestScore > previousScore;
      changes.push({
        id: `health:${latest.id}`,
        kind: recovered ? "health-recovery" : "health-regression",
        title: recovered ? "Health recovered" : "Health regressed",
        summary: `Aggregate evidence score moved from ${Math.round(previousScore * 100)}% to ${Math.round(latestScore * 100)}%.`,
        occurredAt: latest.computedAt,
        href: "/ops"
      });
    }
  }
  return changes
    .sort((left, right) => right.occurredAt.localeCompare(left.occurredAt) || left.id.localeCompare(right.id))
    .slice(0, 100);
}

function buildHealth(dataset: HubDataset, scope: BoardScope, now: string): BoardHealthSignal[] {
  if (!dataset.workspaces.some((workspace) => workspace.id === scope.workspaceId)) return [];
  if (scope.projectId && !dataset.projects.some((project) => project.id === scope.projectId)) return [];
  const projection = computeHubHealth(dataset, scope, { now });
  return (Object.entries(projection.axes) as Array<[BoardHealthSignal["key"], (typeof projection.axes)[keyof typeof projection.axes]]>)
    .map(([key, axis]) => {
      const status: BoardHealthSignal["status"] = axis.score === null
        ? "unknown"
        : axis.score >= 0.8
          ? "green"
          : axis.score >= 0.6
            ? "amber"
            : "red";
      return {
        key,
        label: key[0]!.toUpperCase() + key.slice(1),
        status,
        score: axis.score,
        reason: axis.score === null
          ? axis.missingSignals[0]?.reason || "No evidence has been observed for this axis."
          : axis.strongestEvidence
      };
    });
}

export function buildLocalBoardSnapshot(
  store: SnapshotStore,
  scope: BoardScope,
  input: { source: BoardSnapshot["source"]; attention: AttentionItem[]; now?: string }
): BoardSnapshot {
  const dataset = store.snapshot();
  const now = input.now ?? new Date().toISOString();
  return {
    source: input.source,
    scope,
    generatedAt: now,
    attention: input.attention,
    running: buildRunning(dataset, scope, now),
    stuck: buildStuck(dataset, scope, now),
    changes: buildChanges(dataset, scope),
    health: buildHealth(dataset, scope, now),
    costAndOutput: {
      status: "not-yet-measured",
      reason: "Provider cost and accepted-output attribution are not yet measured on this surface."
    }
  };
}
