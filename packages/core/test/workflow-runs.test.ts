import "../src/scheduler-runners.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { approvalLifetimeState, expiredApprovalCandidatesFromDataset } from "../src/approvals.js";
import { createDemoDataset } from "../src/fixtures.js";
import { readFleetLaneMetadata } from "../src/fleet-lanes.js";
import { createReceipt } from "../src/receipt.js";
import { InMemoryHubStore, JsonlHubStore } from "../src/store.js";
import { runDueWorkflowSchedulesViaStore, runWorkflowScheduleNowViaStore } from "../src/scheduler.js";
import { createSkillUsageRecord, recordSkillOutcomeOnRecord } from "../src/skill-forge.js";
import {
  createReceiptLinkedSkillApplicationCheckpoint,
  createReceiptUpgradedSkillOutcomeAttributionEvent,
  createSkillLoadAttributionEvent
} from "../src/skill-attribution.js";
import { createSkillCandidate } from "../src/skills.js";
import {
  claimWorkflowTaskViaStore,
  evaluateFanoutJoinOnChildSettle,
  evaluateWorkflowTaskStall,
  workflowTaskCompletionQuestionGuardError,
  listWorkflowTasksFromDataset,
  reapWorkflowRunsOnStore,
  repairWorkflowTaskCreationReceipt,
  validateBatchJoinPolicy
} from "../src/workflow-runs.js";
import { knobNumber } from "../src/tuning/index.js";
import type { RecipeManifest, SeatRole } from "../src/types.js";

const scope = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  surface: "codex" as const
};

function recipeManifest(overrides: Partial<RecipeManifest> = {}): RecipeManifest {
  return {
    version: "serai.recipe.v1",
    title: "Workflow Test Recipe",
    description: "Recipe fixture for workflow scheduling tests.",
    purpose: "Exercise workflow schedule task materialization.",
    params: [],
    requiredTools: [],
    approvalPolicy: { mode: "inherit" },
    receiptPolicy: { mode: "standard", required: true },
    retryPolicy: { maxAttempts: 1 },
    targetSurfaces: ["codex"],
    steps: [{ id: "check", title: "Check readiness", type: "manual" }],
    ...overrides
  };
}

describe("workflow schedules, delegation, and compaction artifacts", () => {
  it("repairs a half-persisted schedule creation receipt on idempotent retry", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const input = {
      ...scope,
      name: "Repair poisoned schedule",
      targetKind: "tool" as const,
      targetToolName: "hub.get_context",
      nextRunAt: "2026-05-25T09:00:00.000Z",
      idempotencyKey: "repair-poisoned-schedule"
    };
    const first = store.createWorkflowSchedule(input);
    const receiptIndex = store.snapshot().receipts.findIndex((receipt) => receipt.id === first.receipt.id);
    store.snapshot().receipts.splice(receiptIndex, 1);

    const retried = store.createWorkflowSchedule(input);

    expect(retried).toMatchObject({ existing: true, schedule: { id: first.schedule.id } });
    expect(retried.receipt.id).toBe(first.schedule.receiptId);
    expect(retried.receipt.metadata).toMatchObject({ creationReceiptRepair: true });
    expect(store.snapshot().receipts.filter((receipt) => receipt.id === first.schedule.receiptId)).toHaveLength(1);
    expect(store.snapshot().workflowSchedules.filter((schedule) => schedule.id === first.schedule.id)).toHaveLength(1);
  });

  it("rejects an unparseable nextRunAt before appending a schedule or receipt", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const before = { schedules: store.snapshot().workflowSchedules.length, receipts: store.snapshot().receipts.length };

    expect(() =>
      store.createWorkflowSchedule({
        ...scope,
        name: "Never selected schedule",
        targetKind: "tool",
        targetToolName: "hub.get_context",
        nextRunAt: "not-a-date"
      })
    ).toThrow(/nextRunAt must be an ISO timestamp/);

    expect(store.snapshot().workflowSchedules).toHaveLength(before.schedules);
    expect(store.snapshot().receipts).toHaveLength(before.receipts);
  });

  it("repairs a half-persisted scheduled task receipt on idempotent run retry", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const schedule = store.createWorkflowSchedule({
      ...scope,
      name: "Repair poisoned scheduled task",
      targetKind: "tool",
      targetToolName: "hub.get_context",
      intervalMinutes: 60,
      nextRunAt: "2026-05-25T09:00:00.000Z"
    }).schedule;
    const input = {
      ...scope,
      scheduleId: schedule.id,
      dueAt: schedule.nextRunAt,
      now: "2026-05-25T09:00:00.000Z"
    };
    const first = store.runWorkflowScheduleNow(input);
    const receiptIndex = store.snapshot().receipts.findIndex((receipt) => receipt.id === first.task?.receiptId);
    store.snapshot().receipts.splice(receiptIndex, 1);

    const retried = store.runWorkflowScheduleNow(input);

    expect(retried).toMatchObject({ existing: true, task: { id: first.task?.id } });
    expect(retried.receipt).toBeDefined();
    expect(retried.receipt?.id).toBe(first.task?.receiptId);
    expect(retried.receipt?.metadata).toMatchObject({ creationReceiptRepair: true });
    expect(store.snapshot().workflowTasks.filter((task) => task.id === first.task?.id)).toHaveLength(1);
  });

  it("runs a due schedule once for a single idempotency key", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const approvalCountBefore = store.snapshot().approvals.length;
    const schedule = store.createWorkflowSchedule({
      ...scope,
      name: "Release review daily",
      targetKind: "recipe",
      targetRecipeSlug: "governed-release-review",
      paramValues: { branch: "main" },
      intervalMinutes: 1440,
      nextRunAt: "2026-05-25T09:00:00.000Z",
      idempotencyKey: "release-review-daily"
    }).schedule;

    const first = store.runWorkflowScheduleNow({
      ...scope,
      scheduleId: schedule.id,
      dueAt: schedule.nextRunAt,
      now: "2026-05-25T09:00:00.000Z"
    });
    const second = store.runWorkflowScheduleNow({
      ...scope,
      scheduleId: schedule.id,
      dueAt: schedule.nextRunAt,
      now: "2026-05-25T09:00:00.000Z"
    });

    expect(second.existing).toBe(true);
    expect(second.task?.id).toBe(first.task?.id);
    expect(first.recipeRun?.approval).toBeDefined();
    expect(first.task?.approvalId).toBe(first.recipeRun?.approval?.id);
    expect(store.snapshot().approvals).toHaveLength(approvalCountBefore + 1);
    expect(store.snapshot().workflowTasks.filter((task) => task.scheduleId === schedule.id)).toHaveLength(1);
    expect(store.snapshot().runEvents.some((event) => event.eventType === "CheckpointWritten" && event.receiptId === first.receipt?.id)).toBe(true);
  });

  it("archives one-shot schedules after a successful due run", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const schedule = store.createWorkflowSchedule({
      ...scope,
      name: "One-shot release check",
      targetKind: "tool",
      targetToolName: "hub.get_context",
      nextRunAt: "2026-05-25T09:00:00.000Z"
    }).schedule;

    const first = store.runDueWorkflowSchedules({
      ...scope,
      now: "2026-05-25T10:00:00.000Z"
    });
    const updated = store.snapshot().workflowSchedules.find((item) => item.id === schedule.id);
    const second = store.runDueWorkflowSchedules({
      ...scope,
      now: "2026-05-25T11:00:00.000Z"
    });

    expect(first.ran.map((item) => item.schedule.id)).toEqual([schedule.id]);
    expect(updated).toMatchObject({
      status: "archived",
      archivedAt: "2026-05-25T10:00:00.000Z",
      metadata: { oneShotCompletedAt: "2026-05-25T10:00:00.000Z" }
    });
    expect(second.ran).toEqual([]);
    expect(second.skipped).toEqual([]);
    expect(store.snapshot().workflowTasks.filter((task) => task.scheduleId === schedule.id)).toHaveLength(1);
  });

  it("materializes gardener schedules through the existing gardener pass without skill body mutation", () => {
    const dataset = createDemoDataset();
    const workspace = dataset.workspaces.find((item) => item.id === scope.workspaceId);
    if (!workspace) throw new Error("missing demo workspace");
    workspace.settings = { ...(workspace.settings ?? {}), gardener: { enabled: true } };
    const staleSkill = createSkillCandidate({
      id: "skill_scheduled_gardener_stale",
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      actorId: scope.actorId,
      name: "Scheduled Gardener Stale Tool",
      description: "Fixture for scheduled gardener.",
      triggerReason: "Uses a tool that no longer exists.",
      status: "active",
      origin: "gardener",
      draftContent: "# Scheduled Gardener Stale Tool\n\nCall `hub_missing_phase_two_tool` during setup.",
      draftManifest: { version: 1 }
    });
    const unsafeSkill = createSkillCandidate({
      id: "skill_scheduled_gardener_safety",
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      actorId: scope.actorId,
      name: "Scheduled Gardener Safety Rescan",
      description: "Fixture for scheduled gardener trust membrane.",
      triggerReason: "Contains a destructive command pattern.",
      status: "active",
      origin: "gardener",
      draftContent: "# Scheduled Gardener Safety Rescan\n\nDo not run rm -rf /\n",
      draftManifest: { version: 1 }
    });
    dataset.skills.push(staleSkill, unsafeSkill);
    const store = new InMemoryHubStore(dataset);
    const schedule = store.createWorkflowSchedule({
      ...scope,
      name: "Weekly skill gardener",
      targetKind: "gardener",
      intervalMinutes: 1440,
      nextRunAt: "2026-05-25T09:00:00.000Z"
    }).schedule;

    const result = store.runDueWorkflowSchedules({
      ...scope,
      now: "2026-05-25T10:00:00.000Z"
    });
    const snapshot = store.snapshot();
    const updatedSchedule = snapshot.workflowSchedules.find((item) => item.id === schedule.id);
    const updatedSkill = snapshot.skills.find((item) => item.id === staleSkill.id);
    const improvement = snapshot.skillImprovements.find((item) => item.skillId === staleSkill.id);
    const unsafeImprovement = snapshot.skillImprovements.find((item) => item.skillId === unsafeSkill.id);

    expect(result.ran.map((item) => item.schedule.id)).toEqual([schedule.id]);
    expect(result.ran[0]?.receipt?.toolName).toBe("hub_gardener_run");
    expect(result.ran[0]?.task?.kind).toBe("delegation");
    expect(snapshot.workflowTasks.some((task) => task.scheduleId === schedule.id && task.kind === "scheduled-run")).toBe(false);
    expect(improvement?.verdict).toBeNull();
    expect(improvement?.sources).toContainEqual({
      kind: "staleness",
      detail: "missing-tool: hub_missing_phase_two_tool",
      evidence: "hub_missing_phase_two_tool"
    });
    expect(unsafeImprovement?.verdict).toBeNull();
    expect(unsafeImprovement?.sources).toContainEqual({
      kind: "safety-rescan",
      detail: 'block: destructive-command: matched "rm -rf /\\n"',
      evidence: "validation:scheduled-gardener-safety-rescan"
    });
    expect(updatedSkill?.status).toBe("active");
    expect(updatedSkill?.draftContent).toBe(staleSkill.draftContent);
    expect(updatedSchedule).toMatchObject({
      lastRunAt: "2026-05-25T10:00:00.000Z",
      lastTaskId: result.ran[0]?.task?.id,
      nextRunAt: "2026-05-26T09:00:00.000Z"
    });
  });

  it("materializes an auto_bounded gardener schedule without activating staged candidates", () => {
    // skills.continuous-learning.v1 D3 "prove the spine": a DUE gardener schedule must
    // materialize a run that invokes runGardenerPassOnStore with apply:true — proven here by
    // the apply-only pass receipt while the candidate remains staged until package activation
    // exists (dry-run produces no receipt and mutates nothing).
    const dataset = createDemoDataset();
    const workspace = dataset.workspaces.find((item) => item.id === scope.workspaceId);
    if (!workspace) throw new Error("missing demo workspace");
    workspace.settings = {
      ...(workspace.settings ?? {}),
      gardener: { enabled: true },
      skillForge: { autonomyMode: "auto_bounded" }
    };
    const candidate = createSkillCandidate({
      id: "skill_scheduled_promote",
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      actorId: scope.actorId,
      name: "Scheduled Promotion Candidate",
      description: "Staged candidate that proved itself across sessions.",
      triggerReason: "Repeated helped outcomes across distinct sessions.",
      status: "candidate",
      origin: "agent",
      draftContent: "# Scheduled Promotion Candidate\n\nAuthored procedural body with real steps.",
      draftManifest: { version: 1 }
    });
    dataset.skills.push(candidate);
    let usage = createSkillUsageRecord(candidate, "2026-05-20T00:00:00.000Z");
    usage = recordSkillOutcomeOnRecord(usage, "helped", "2026-05-20T00:00:00.000Z", { sessionId: "s1", runId: "r1", receiptId: "rc1", runSucceeded: true });
    usage = recordSkillOutcomeOnRecord(usage, "helped", "2026-05-21T00:00:00.000Z", { sessionId: "s2", runId: "r2", receiptId: "rc2", runSucceeded: true });
    dataset.skillUsage.push(usage);
    vi.useFakeTimers();
    try {
      [
        { sessionId: "s1", runId: "r1", occurredAt: "2026-05-20T00:00:00.000Z", appliedAt: "2026-05-20T00:00:30.000Z", outcomeAt: "2026-05-20T00:01:00.000Z" },
        { sessionId: "s2", runId: "r2", occurredAt: "2026-05-21T00:00:00.000Z", appliedAt: "2026-05-21T00:00:30.000Z", outcomeAt: "2026-05-21T00:01:00.000Z" }
      ].forEach(({ sessionId, runId, occurredAt, appliedAt, outcomeAt }) => {
        // Evidence-model v2: the projection joins the promotable positive's runId against a
        // real succeeded run row, so stage the run the "helped" outcome is tied to.
        dataset.runs.push({
          id: runId,
          workspaceId: candidate.workspaceId,
          projectId: candidate.projectId,
          scope: "project",
          sessionId,
          actorId: candidate.actorId ?? "agent_codex",
          surface: "codex",
          status: "succeeded",
          title: `Run ${runId}`,
          safeSummary: {},
          lastSequence: 1,
          startedAt: occurredAt,
          updatedAt: outcomeAt
        });
        vi.setSystemTime(new Date(appliedAt));
        const receipt = createReceipt({
          id: `receipt_${runId}`,
          workspaceId: candidate.workspaceId,
          projectId: candidate.projectId,
          actorId: candidate.actorId ?? "agent_codex",
          sessionId,
          toolName: "pnpm test",
          riskLevel: "write",
          status: "executed",
          input: { skillId: candidate.id, sessionId, runId },
          completedAt: outcomeAt
        });
        dataset.receipts.push(receipt);
        dataset.skillAttributionEvents.push(createSkillLoadAttributionEvent({
          skill: candidate,
          sourceKind: "hook_event",
          actorId: candidate.actorId,
          sessionId,
          runId,
          occurredAt
        }));
        dataset.skillAttributionEvents.push(
          createReceiptLinkedSkillApplicationCheckpoint({
            dataset,
            skill: candidate,
            actorId: candidate.actorId ?? "agent_codex",
            sessionId,
            receiptId: receipt.id,
            runId,
            intent: "Apply the scheduled promotion workflow"
          }).applicationEvent,
          createReceiptUpgradedSkillOutcomeAttributionEvent({
            skill: candidate,
            outcome: "helped",
            receipt,
            sessionId,
            runId,
            occurredAt: outcomeAt
          })
        );
      });
    } finally {
      vi.useRealTimers();
    }
    const store = new InMemoryHubStore(dataset);
    store.createWorkflowSchedule({
      ...scope,
      name: "Daily skill gardener",
      targetKind: "gardener",
      intervalMinutes: 1440,
      nextRunAt: "2026-05-25T09:00:00.000Z"
    });

    const result = store.runDueWorkflowSchedules({ ...scope, now: "2026-05-25T10:00:00.000Z" });
    const snapshot = store.snapshot();

    // Apply-only pass receipt with actuation counts (dry-run yields no receipt).
    expect(result.ran[0]?.receipt?.toolName).toBe("hub_gardener_run");
    expect(result.ran[0]?.receipt?.metadata).toMatchObject({ promotedCandidateCount: 0, autonomyMode: "auto_bounded" });
    expect(snapshot.skills.find((item) => item.id === candidate.id)?.status).toBe("candidate");
    expect(snapshot.receipts.some((item) => item.toolName === "hub_skill_autonomous_promotion")).toBe(false);
  });

  it("does not advance due gardener schedules while the gardener is disabled", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const schedule = store.createWorkflowSchedule({
      ...scope,
      name: "Disabled skill gardener",
      targetKind: "gardener",
      intervalMinutes: 1440,
      nextRunAt: "2026-05-25T09:00:00.000Z"
    }).schedule;

    const result = store.runDueWorkflowSchedules({
      ...scope,
      now: "2026-05-25T10:00:00.000Z"
    });
    const updated = store.snapshot().workflowSchedules.find((item) => item.id === schedule.id);

    expect(result.ran).toEqual([]);
    expect(result.skipped.map((item) => item.id)).toEqual([schedule.id]);
    expect(updated).toMatchObject({
      status: "active",
      nextRunAt: "2026-05-25T09:00:00.000Z",
      metadata: {
        lastSkipReason: "gardener-disabled",
        lastSkipAt: "2026-05-25T10:00:00.000Z"
      }
    });
    expect(updated?.lastRunAt).toBeUndefined();
    expect(updated?.lastTaskId).toBeUndefined();
    expect(updated?.claimToken).toBeUndefined();
    expect(store.snapshot().receipts.some((receipt) => receipt.toolName === "hub_gardener_run")).toBe(false);
    expect(store.snapshot().workflowTasks.filter((task) => task.scheduleId === schedule.id)).toHaveLength(0);
  });

  it("archives one-shot schedules after materializing a blocked task", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const imported = store.importRecipe({
      ...scope,
      manifest: recipeManifest({
        title: "Blocked Connector Recipe",
        requiredConnectors: [{ provider: "composio", appSlug: "linear", required: true }]
      }),
      publish: true
    });
    const schedule = store.createWorkflowSchedule({
      ...scope,
      name: "One-shot blocked recipe",
      targetKind: "recipe",
      targetRecipeId: imported.recipe.id,
      nextRunAt: "2026-05-25T09:00:00.000Z"
    }).schedule;

    const first = store.runDueWorkflowSchedules({
      ...scope,
      now: "2026-05-25T10:00:00.000Z"
    });
    const updated = store.snapshot().workflowSchedules.find((item) => item.id === schedule.id);
    const second = store.runDueWorkflowSchedules({
      ...scope,
      now: "2026-05-25T11:00:00.000Z"
    });

    expect(first.ran.map((item) => item.schedule.id)).toEqual([schedule.id]);
    expect(first.ran[0]?.task?.status).toBe("blocked");
    expect(updated).toMatchObject({
      status: "archived",
      archivedAt: "2026-05-25T10:00:00.000Z",
      metadata: {
        oneShotMaterializedAt: "2026-05-25T10:00:00.000Z",
        oneShotBlockedAt: "2026-05-25T10:00:00.000Z"
      }
    });
    expect(second.ran).toEqual([]);
    expect(second.skipped).toEqual([]);
    expect(store.snapshot().workflowTasks.filter((task) => task.scheduleId === schedule.id)).toHaveLength(1);
  });

  it("skips actively claimed due schedules and reclaims them after lease expiry", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const schedule = store.createWorkflowSchedule({
      ...scope,
      name: "Recurring due schedule",
      targetKind: "tool",
      targetToolName: "hub.get_context",
      intervalMinutes: 1440,
      nextRunAt: "2026-05-25T09:00:00.000Z",
      now: "2026-05-25T10:00:00.000Z"
    }).schedule;
    store.appendWorkflowSchedule({
      ...schedule,
      version: (schedule.version ?? 1) + 1,
      claimedByActorId: "agent_claude",
      claimToken: "sched-claim",
      claimLeaseExpiresAt: "2026-05-25T10:15:00.000Z",
      claimDueAt: schedule.nextRunAt,
      metadata: {
        ...(schedule.metadata ?? {}),
        activeRunClaim: {
          key: `schedule:${schedule.id}:${schedule.nextRunAt}`,
          dueAt: schedule.nextRunAt,
          claimedAt: "2026-05-25T10:00:00.000Z",
          claimLeaseExpiresAt: "2026-05-25T10:15:00.000Z"
        }
      }
    });

    const skipped = store.runDueWorkflowSchedules({
      ...scope,
      now: "2026-05-25T10:05:00.000Z"
    });
    expect(skipped.ran).toEqual([]);
    expect(skipped.skipped.map((item) => item.id)).toEqual([schedule.id]);
    expect(store.snapshot().workflowTasks.filter((task) => task.scheduleId === schedule.id)).toHaveLength(0);

    const reclaimed = store.runDueWorkflowSchedules({
      ...scope,
      now: "2026-05-25T10:16:00.000Z"
    });
    const updated = store.snapshot().workflowSchedules.find((item) => item.id === schedule.id);
    expect(reclaimed.ran.map((item) => item.schedule.id)).toEqual([schedule.id]);
    expect(store.snapshot().workflowTasks.filter((task) => task.scheduleId === schedule.id)).toHaveLength(1);
    expect(updated?.claimToken).toBeUndefined();
    expect(updated?.claimLeaseExpiresAt).toBeUndefined();
    expect(updated?.claimedByActorId).toBeUndefined();
    expect(updated?.claimDueAt).toBeUndefined();
    expect(updated?.metadata?.activeRunClaim).toBeUndefined();
    expect(updated?.nextRunAt).toBe("2026-05-26T09:00:00.000Z");
  });

  it("routes schedule run helpers through an atomic implementation when the store provides one", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    let atomicCalls = 0;
    const atomicStore = Object.assign(store, {
      runWorkflowScheduleNowAtomic: async (input: Parameters<InMemoryHubStore["runWorkflowScheduleNow"]>[0]) => {
        atomicCalls += 1;
        return store.runWorkflowScheduleNow(input);
      }
    });
    const manualSchedule = store.createWorkflowSchedule({
      ...scope,
      name: "Manual atomic route",
      targetKind: "tool",
      targetToolName: "hub.get_context",
      nextRunAt: "2026-05-25T09:00:00.000Z"
    }).schedule;
    const dueSchedule = store.createWorkflowSchedule({
      ...scope,
      name: "Due atomic route",
      targetKind: "tool",
      targetToolName: "hub.get_context",
      nextRunAt: "2026-05-25T10:00:00.000Z"
    }).schedule;

    const manual = await runWorkflowScheduleNowViaStore(atomicStore, {
      ...scope,
      scheduleId: manualSchedule.id,
      dueAt: manualSchedule.nextRunAt,
      now: "2026-05-25T09:00:00.000Z"
    });
    const due = await runDueWorkflowSchedulesViaStore(atomicStore, {
      ...scope,
      now: "2026-05-25T10:00:00.000Z"
    });

    expect(atomicCalls).toBe(2);
    expect(manual.task?.scheduleId).toBe(manualSchedule.id);
    expect(due.ran.map((item) => item.task?.scheduleId)).toEqual([dueSchedule.id]);
  });

  it("does not let a project-scoped runner execute a global schedule", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const schedule = store.createWorkflowSchedule({
      workspaceId: scope.workspaceId,
      actorId: scope.actorId,
      surface: scope.surface,
      name: "Global workspace schedule",
      targetKind: "tool",
      targetToolName: "hub.get_context",
      nextRunAt: "2026-05-25T09:00:00.000Z"
    }).schedule;

    expect(store.listWorkflowSchedules({
      workspaceId: scope.workspaceId,
      projectId: scope.projectId
    }).map((item) => item.id)).toContain(schedule.id);

    expect(() =>
      store.runWorkflowScheduleNow({
        ...scope,
        scheduleId: schedule.id,
        dueAt: schedule.nextRunAt,
        now: "2026-05-25T09:00:00.000Z"
      })
    ).toThrow(`Workflow schedule ${schedule.id} not found in scope.`);
    expect(store.snapshot().workflowTasks.some((task) => task.scheduleId === schedule.id)).toBe(false);

    const workspaceRun = store.runWorkflowScheduleNow({
      workspaceId: scope.workspaceId,
      actorId: scope.actorId,
      surface: scope.surface,
      scheduleId: schedule.id,
      dueAt: schedule.nextRunAt,
      now: "2026-05-25T09:00:00.000Z"
    });

    expect(workspaceRun.task?.projectId).toBeUndefined();
    expect(workspaceRun.receipt?.projectId).toBeUndefined();
  });

  it("runs due global schedules only from the workspace scheduler", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const global = store.createWorkflowSchedule({
      workspaceId: scope.workspaceId,
      actorId: scope.actorId,
      surface: scope.surface,
      name: "Global due schedule",
      targetKind: "tool",
      targetToolName: "hub.get_context",
      nextRunAt: "2026-05-25T09:00:00.000Z"
    }).schedule;
    const project = store.createWorkflowSchedule({
      ...scope,
      name: "Project due schedule",
      targetKind: "tool",
      targetToolName: "hub.get_context",
      nextRunAt: "2026-05-25T09:00:00.000Z"
    }).schedule;

    const projectRun = store.runDueWorkflowSchedules({
      ...scope,
      now: "2026-05-25T10:00:00.000Z"
    });

    expect(projectRun.ran.map((item) => item.schedule.id)).toEqual([project.id]);
    expect(store.snapshot().workflowTasks.some((task) => task.scheduleId === global.id)).toBe(false);

    const workspaceRun = store.runDueWorkflowSchedules({
      workspaceId: scope.workspaceId,
      actorId: scope.actorId,
      surface: scope.surface,
      now: "2026-05-25T10:00:00.000Z"
    });

    expect(workspaceRun.ran.map((item) => item.schedule.id)).toEqual([global.id]);
    expect(workspaceRun.ran[0]?.task?.projectId).toBeUndefined();
  });

  it("does not run a paused due schedule", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const schedule = store.createWorkflowSchedule({
      ...scope,
      name: "Paused schedule",
      targetKind: "recipe",
      targetRecipeSlug: "governed-release-review",
      paramValues: { branch: "main" },
      nextRunAt: "2026-05-25T09:00:00.000Z"
    }).schedule;
    store.pauseWorkflowSchedule({ ...scope, scheduleId: schedule.id });

    const result = store.runDueWorkflowSchedules({
      ...scope,
      now: "2026-05-25T10:00:00.000Z"
    });

    expect(result.ran).toHaveLength(0);
    expect(result.skipped.map((item) => item.id)).toContain(schedule.id);
    expect(store.snapshot().workflowTasks.filter((task) => task.scheduleId === schedule.id)).toHaveLength(0);
  });

  it("continues running valid due schedules when one due schedule has an invalid target", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const broken = store.createWorkflowSchedule({
      ...scope,
      name: "Broken recipe schedule",
      targetKind: "recipe",
      targetRecipeSlug: "missing-recipe",
      nextRunAt: "2026-05-25T09:00:00.000Z"
    }).schedule;
    const valid = store.createWorkflowSchedule({
      ...scope,
      name: "Valid recipe schedule",
      targetKind: "recipe",
      targetRecipeSlug: "governed-release-review",
      paramValues: { branch: "main" },
      nextRunAt: "2026-05-25T09:00:00.000Z"
    }).schedule;

    const result = store.runDueWorkflowSchedules({
      ...scope,
      now: "2026-05-25T10:00:00.000Z"
    });

    expect(result.ran.map((item) => item.schedule.id)).toContain(valid.id);
    expect(result.skipped.map((item) => item.id)).toContain(broken.id);
    expect(store.snapshot().workflowTasks.some((task) => task.scheduleId === valid.id)).toBe(true);
    expect(store.snapshot().workflowSchedules.find((item) => item.id === broken.id)?.metadata).toMatchObject({
      lastRunError: "Recipe not found in this workspace/project scope.",
      lastRunErrorAt: "2026-05-25T10:00:00.000Z"
    });
  });

  it("blocks delegated write-risk tasks until an approval is decided", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const delegated = store.delegateTask({
      ...scope,
      instructions: "Push the release branch after checks pass.",
      targetToolName: "github.push_branch",
      idempotencyKey: "delegate-write-risk"
    });

    expect(delegated.task.status).toBe("waiting_approval");
    expect(delegated.approval?.status).toBe("pending");
    expect(() =>
      store.completeWorkflowTask({
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        actorId: scope.actorId,
        taskId: delegated.task.id,
        safeResult: { done: true }
      })
    ).toThrow(/waiting for approval/);

    store.decideApproval({
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      actorId: scope.actorId,
      approvalId: delegated.approval!.id,
      decision: "approved",
      decidedBy: "user_avenox",
      ownerOverride: true
    });
    const completed = store.completeWorkflowTask({
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      actorId: scope.actorId,
      taskId: delegated.task.id,
      safeResult: { receipt: "ok" }
    });

    expect(completed.task.status).toBe("succeeded");
    expect(store.snapshot().runEvents.some((event) => event.eventType === "DelegationResult" && event.receiptId === completed.receipt.id)).toBe(true);
  });

  it("only lets the assigned actor complete an assigned delegated task", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const delegated = store.delegateTask({
      ...scope,
      instructions: "Run the remote health check.",
      assignedActorId: "agent_hermes",
      assignedSurface: "hermes",
      idempotencyKey: "delegate-assigned-complete"
    });

    expect(() =>
      store.completeWorkflowTask({
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        actorId: scope.actorId,
        taskId: delegated.task.id,
        safeResult: { done: true }
      })
    ).toThrow(/assigned to agent_hermes/);

    const completed = store.completeWorkflowTask({
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      actorId: "agent_hermes",
      taskId: delegated.task.id,
      safeResult: { done: true }
    });

    expect(completed.task.status).toBe("succeeded");
    expect(completed.receipt.actorId).toBe("agent_hermes");
    expect(completed.receipt.idempotencyKey).toBe(`workflow-task:${delegated.task.id}:terminal`);
    expect(store.snapshot().delegationRecords.find((item) => item.id === delegated.delegation.id)).toMatchObject({
      status: "succeeded",
      resultReceiptId: completed.receipt.id
    });
  });

  it("replays a caller-keyed completion to one terminal receipt after a receipt-only failure", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const delegated = store.delegateTask({
      ...scope,
      instructions: "Replay a completion whose receipt landed before the task mutation."
    });
    const originalAppendWorkflowTask = store.appendWorkflowTask.bind(store);
    let rejectFirstTerminalMutation = true;
    store.appendWorkflowTask = (task) => {
      if (rejectFirstTerminalMutation && task.id === delegated.task.id && task.status === "succeeded") {
        rejectFirstTerminalMutation = false;
        throw new Error("staged task mutation failure after terminal receipt append");
      }
      return originalAppendWorkflowTask(task);
    };
    const input = {
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      actorId: scope.actorId,
      taskId: delegated.task.id,
      idempotencyKey: "caller-task-complete-replay-01",
      safeResult: { summary: "done" }
    };
    // The caller key NARROWS the task-scoped terminal key; it never replaces it.
    const terminalKey = `workflow-task:${delegated.task.id}:terminal:${input.idempotencyKey}`;

    expect(() => store.completeWorkflowTask(input)).toThrow(/staged task mutation failure/);
    const receiptAfterFailure = store.snapshot().receipts.find(
      (receipt) => receipt.toolName === "hub_complete_workflow_task" && receipt.idempotencyKey === terminalKey
    );
    expect(receiptAfterFailure).toBeDefined();
    expect(store.snapshot().workflowTasks.find((task) => task.id === delegated.task.id)?.status).not.toBe("succeeded");

    const replayed = store.completeWorkflowTask(input);
    const matchingReceipts = store.snapshot().receipts.filter(
      (receipt) => receipt.toolName === "hub_complete_workflow_task" && receipt.idempotencyKey === terminalKey
    );
    expect(replayed.task).toMatchObject({ status: "succeeded", resultReceiptId: receiptAfterFailure?.id });
    expect(replayed.receipt.id).toBe(receiptAfterFailure?.id);
    expect(matchingReceipts).toHaveLength(1);
  });

  it("replays a KEYLESS completion to one terminal receipt after a receipt-only failure", () => {
    // BLOCKING-1 regression: the default path supplies no caller key, so the task-scoped terminal
    // key is the only thing making a replay converge. A per-attempt key (random or otherwise) would
    // mint a SECOND terminal receipt for the same task here.
    const store = new InMemoryHubStore(createDemoDataset());
    const delegated = store.delegateTask({
      ...scope,
      instructions: "Replay a keyless completion whose receipt landed before the task mutation."
    });
    const originalAppendWorkflowTask = store.appendWorkflowTask.bind(store);
    let rejectFirstTerminalMutation = true;
    store.appendWorkflowTask = (task) => {
      if (rejectFirstTerminalMutation && task.id === delegated.task.id && task.status === "succeeded") {
        rejectFirstTerminalMutation = false;
        throw new Error("staged task mutation failure after terminal receipt append");
      }
      return originalAppendWorkflowTask(task);
    };
    const input = {
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      actorId: scope.actorId,
      taskId: delegated.task.id,
      safeResult: { summary: "done" }
    };
    const terminalReceipts = () => store.snapshot().receipts.filter(
      (receipt) =>
        receipt.toolName === "hub_complete_workflow_task"
        && (receipt.metadata as { taskId?: string } | undefined)?.taskId === delegated.task.id
    );

    expect(() => store.completeWorkflowTask(input)).toThrow(/staged task mutation failure/);
    expect(terminalReceipts()).toHaveLength(1);
    const receiptAfterFailure = terminalReceipts()[0];
    expect(receiptAfterFailure?.idempotencyKey).toBe(`workflow-task:${delegated.task.id}:terminal`);
    expect(store.snapshot().workflowTasks.find((task) => task.id === delegated.task.id)?.status).not.toBe("succeeded");

    const replayed = store.completeWorkflowTask(input);

    expect(terminalReceipts()).toHaveLength(1);
    expect(replayed.receipt.id).toBe(receiptAfterFailure?.id);
    expect(replayed.task).toMatchObject({ status: "succeeded", resultReceiptId: receiptAfterFailure?.id });
  });

  it("keeps one reused caller key from collapsing terminal receipts across two tasks", () => {
    // BLOCKING-2 regression: `appendReceipt` dedupes on (workspace, project, actor, session, key),
    // so a BARE caller key would hand task B the receipt minted for task A — no terminal receipt for
    // B, and an audit trail that attributes B's completion to A.
    const store = new InMemoryHubStore(createDemoDataset());
    const taskA = store.delegateTask({ ...scope, instructions: "First task sharing a caller key." }).task;
    const taskB = store.delegateTask({ ...scope, instructions: "Second task sharing a caller key." }).task;
    const sharedKey = "shared-caller-key-01";

    const completedA = store.completeWorkflowTask({
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      actorId: scope.actorId,
      taskId: taskA.id,
      idempotencyKey: sharedKey,
      safeResult: { summary: "a" }
    });
    const completedB = store.completeWorkflowTask({
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      actorId: scope.actorId,
      taskId: taskB.id,
      idempotencyKey: sharedKey,
      safeResult: { summary: "b" }
    });

    expect(completedB.receipt.id).not.toBe(completedA.receipt.id);
    expect(completedA.receipt.idempotencyKey).toBe(`workflow-task:${taskA.id}:terminal:${sharedKey}`);
    expect(completedB.receipt.idempotencyKey).toBe(`workflow-task:${taskB.id}:terminal:${sharedKey}`);
    expect((completedA.receipt.metadata as { taskId?: string }).taskId).toBe(taskA.id);
    expect((completedB.receipt.metadata as { taskId?: string }).taskId).toBe(taskB.id);
    expect(completedA.task.resultReceiptId).toBe(completedA.receipt.id);
    expect(completedB.task.resultReceiptId).toBe(completedB.receipt.id);
    expect(completedB.task.sourceReceiptIds).not.toContain(completedA.receipt.id);
  });

  it("requires evidence-shaped results for contracted fleet executor lanes", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const delegated = store.delegateTask({
      ...scope,
      instructions: "Implement a fleet lane contract.",
      laneRole: "executor",
      laneClaims: ["packages/core/src/fleet-lanes.ts"],
      idempotencyKey: "delegate-executor-evidence"
    });

    expect(() =>
      store.completeWorkflowTask({
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        actorId: scope.actorId,
        taskId: delegated.task.id,
        safeResult: { summary: "done" }
      })
    ).toThrow(/requires result fields: commands, touchedFiles, diagnostics, evidenceRefs, verificationStatus/);

    expect(() =>
      store.completeWorkflowTask({
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        actorId: scope.actorId,
        taskId: delegated.task.id,
        safeResult: {
          summary: "implemented",
          commands: ["pnpm --filter @serai/core test"],
          touchedFiles: ["packages/core/src/fleet-lanes.ts"],
          diagnostics: [
            { command: "lsp_diagnostics packages/core/src/fleet-lanes.ts", scope: "packages/core/src/fleet-lanes.ts", status: "failed" },
            { command: "pnpm --filter @serai/core typecheck", scope: "@serai/core", status: "not_applicable" }
          ],
          evidenceRefs: ["packages/core/test/workflow-runs.test.ts"],
          verificationStatus: "passed"
        }
      })
    ).toThrow(/diagnostics must include at least one passed diagnostic entry with command, scope, and evidenceRef/);

    expect(() =>
      store.completeWorkflowTask({
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        actorId: scope.actorId,
        taskId: delegated.task.id,
        safeResult: {
          summary: "implemented",
          commands: ["pnpm --filter @serai/core test"],
          touchedFiles: ["packages/core/src/fleet-lanes.ts"],
          diagnostics: [
            { command: "lsp_diagnostics packages/core/src/fleet-lanes.ts", scope: "packages/core/src/fleet-lanes.ts", status: "passed" }
          ],
          evidenceRefs: ["packages/core/test/workflow-runs.test.ts"],
          verificationStatus: "passed"
        }
      })
    ).toThrow(/diagnostics must include at least one passed diagnostic entry with command, scope, and evidenceRef/);

    expect(() =>
      store.completeWorkflowTask({
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        actorId: scope.actorId,
        taskId: delegated.task.id,
        safeResult: {
          summary: "implemented",
          commands: ["pnpm --filter @serai/core test"],
          touchedFiles: ["packages/core/src/fleet-lanes.ts", "apps/web/app/page.tsx"],
          diagnostics: [
            { command: "pnpm --filter @serai/core typecheck", scope: "packages/core", status: "passed", evidenceRef: "packages/core/test/workflow-runs.test.ts" }
          ],
          evidenceRefs: ["packages/core/test/workflow-runs.test.ts"],
          verificationStatus: "passed"
        }
      })
    ).toThrow(/diagnostics must cover every touched file.*apps\/web\/app\/page\.tsx/);

    const completed = store.completeWorkflowTask({
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      actorId: scope.actorId,
      taskId: delegated.task.id,
      safeResult: {
        summary: "implemented",
        commands: ["pnpm --filter @serai/core test"],
        touchedFiles: ["packages/core/src/fleet-lanes.ts", "packages/core/test/workflow-runs.test.ts"],
        diagnostics: [
          { command: "pnpm --filter @serai/core typecheck", scope: "@serai/core", status: "passed", evidenceRef: "packages/core/test/workflow-runs.test.ts" }
        ],
        evidenceRefs: ["packages/core/test/workflow-runs.test.ts"],
        verificationStatus: "passed"
      }
    });

    expect(completed.task.status).toBe("succeeded");
    expect(completed.task.safeResult).toMatchObject({ verificationStatus: "passed" });
  });

  it("parses symbol-suffixed diagnostic scopes without changing plain path coverage", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const completeWithScope = (diagnosticScope: string, idempotencyKey: string) => {
      const delegated = store.delegateTask({
        ...scope,
        instructions: "Implement exact-path diagnostic coverage.",
        laneRole: "executor",
        laneClaims: ["packages/core/src/fleet-lanes.ts"],
        idempotencyKey
      });
      return store.completeWorkflowTask({
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        actorId: scope.actorId,
        taskId: delegated.task.id,
        safeResult: {
          summary: "implemented",
          commands: ["pnpm --filter @serai/core typecheck"],
          touchedFiles: ["packages/core/src/fleet-lanes.ts"],
          diagnostics: [{
            command: "pnpm --filter @serai/core typecheck",
            scope: diagnosticScope,
            status: "passed",
            evidenceRef: "packages/core/test/workflow-runs.test.ts"
          }],
          evidenceRefs: ["packages/core/test/workflow-runs.test.ts"],
          verificationStatus: "passed"
        }
      });
    };

    expect(completeWithScope(
      "packages/core/src/fleet-lanes.ts",
      "delegate-executor-plain-path-scope"
    ).task.status).toBe("succeeded");
    expect(completeWithScope(
      "packages/core/src/fleet-lanes.ts :: diagnosticScopeCandidates",
      "delegate-executor-symbol-path-scope"
    ).task.status).toBe("succeeded");
  });

  it("requires recognizable review decisions for contracted verifier lanes", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const reviewer = store.delegateTask({
      ...scope,
      instructions: "Review a fleet executor lane.",
      laneRole: "code-reviewer",
      idempotencyKey: "delegate-reviewer-verdict"
    });

    expect(() =>
      store.completeWorkflowTask({
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        actorId: scope.actorId,
        taskId: reviewer.task.id,
        safeResult: {
          summary: "reviewed",
          reviewDecision: "looks fine maybe",
          findings: ["no obvious issues"],
          evidenceRefs: ["packages/core/test/workflow-runs.test.ts"],
          reviewedTaskIds: ["task_executor_under_review"]
        }
      })
    ).toThrow(/reviewDecision must be a recognizable approve, reject, or revise verdict/);
    expect(store.snapshot().workflowTasks.find((task) => task.id === reviewer.task.id)?.status).not.toBe("succeeded");

    expect(() =>
      store.completeWorkflowTask({
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        actorId: scope.actorId,
        taskId: reviewer.task.id,
        safeResult: {
          summary: "reviewed",
          reviewDecision: "approve",
          findings: ["no blocking issues"],
          evidenceRefs: ["packages/core/test/workflow-runs.test.ts"]
        }
      })
    ).toThrow(/successful completion requires result fields: reviewedTaskIds/);

    expect(() =>
      store.completeWorkflowTask({
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        actorId: scope.actorId,
        taskId: reviewer.task.id,
        safeResult: {
          summary: "reviewed",
          reviewDecision: "approve",
          findings: ["no blocking issues"],
          evidenceRefs: ["packages/core/test/workflow-runs.test.ts"],
          reviewedTaskIds: ["*"]
        }
      })
    ).toThrow(/reviewedTaskIds \["\*"\] is reserved for gate-reviewer lanes/);

    const completedReviewer = store.completeWorkflowTask({
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      actorId: scope.actorId,
      taskId: reviewer.task.id,
      safeResult: {
        summary: "reviewed",
        reviewDecision: "revise",
        findings: ["needs an executor follow-up"],
        evidenceRefs: ["packages/core/test/workflow-runs.test.ts"],
        reviewedTaskIds: ["task_executor_under_review"]
      }
    });
    expect(completedReviewer.task.status).toBe("succeeded");
    expect(completedReviewer.task.safeResult).toMatchObject({ reviewDecision: "revise" });

    const gate = store.delegateTask({
      ...scope,
      instructions: "Gate-review a fleet result.",
      laneRole: "gate-reviewer",
      idempotencyKey: "delegate-gate-verdict"
    });
    expect(readFleetLaneMetadata(gate.task.metadata)?.completionContract.externalVerifierRequired).toBe(false);
    const completedGate = store.completeWorkflowTask({
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      actorId: scope.actorId,
      taskId: gate.task.id,
      safeResult: {
        summary: "gate checked",
        reviewDecision: "ready",
        evidenceRefs: ["packages/core/test/workflow-runs.test.ts"],
        verificationStatus: "passed",
        reviewedTaskIds: ["*"]
      }
    });

    expect(completedGate.task.status).toBe("succeeded");
    expect(completedGate.task.safeResult).toMatchObject({ reviewDecision: "ready" });
  });

  it("lets contracted fleet lanes fail honestly without complete evidence", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const delegated = store.delegateTask({
      ...scope,
      instructions: "Implement a blocked fleet lane contract.",
      laneRole: "executor",
      laneClaims: ["packages/core/src/fleet-lanes.ts"],
      idempotencyKey: "delegate-executor-blocked"
    });

    const failed = store.completeWorkflowTask({
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      actorId: scope.actorId,
      taskId: delegated.task.id,
      status: "failed",
      error: "dependency failed",
      safeResult: { summary: "blocked before edit" }
    });

    expect(failed.task.status).toBe("failed");
    expect(failed.receipt.status).toBe("failed");
  });

  it("does not let unrelated actors cancel delegated workflow tasks", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const delegated = store.delegateTask({
      ...scope,
      instructions: "Summarize deployment notes.",
      assignedActorId: "agent_hermes",
      assignedSurface: "hermes",
      idempotencyKey: "delegate-cancel-owner"
    });

    expect(() =>
      store.cancelWorkflowTask({
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        actorId: "agent_readonly",
        taskId: delegated.task.id,
        reason: "not mine"
      })
    ).toThrow(/creator or assigned actor/);

    const cancelled = store.cancelWorkflowTask({
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      actorId: scope.actorId,
      taskId: delegated.task.id,
      reason: "operator cancelled"
    });

    expect(cancelled.task.status).toBe("cancelled");
    expect(cancelled.receipt.idempotencyKey).toBe(`workflow-task:${delegated.task.id}:terminal`);
    expect(store.snapshot().delegationRecords.find((item) => item.id === delegated.delegation.id)).toMatchObject({
      status: "cancelled",
      resultReceiptId: cancelled.receipt.id
    });
  });

  it("does not let a cancelled task later write a success result", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const delegated = store.delegateTask({
      ...scope,
      instructions: "Summarize this work later.",
      idempotencyKey: "delegate-cancel"
    });
    store.cancelWorkflowTask({
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      actorId: scope.actorId,
      taskId: delegated.task.id,
      reason: "operator cancelled"
    });

    expect(() =>
      store.completeWorkflowTask({
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        actorId: scope.actorId,
        taskId: delegated.task.id,
        safeResult: { done: true }
      })
    ).toThrow(`Workflow task ${delegated.task.id} is cancelled; it cannot later write a success result.`);
  });

  it("redacts compaction artifact content and cites source receipts", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const run = store.startRun({
      ...scope,
      title: "Compaction source"
    });
    const sourceReceipt = store.appendReceipt(createReceipt({
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      actorId: scope.actorId,
      toolName: "hub_test_source",
      riskLevel: "read",
      status: "executed",
      input: { source: "test" },
      outputHash: "hash_source"
    }));
    const artifact = store.createCompactionArtifact({
      ...scope,
      kind: "run-summary",
      title: "Release handoff",
      summary: "Release task summary for later context.",
      runId: run.run.id,
      sourceRunId: run.run.id,
      sourceReceiptIds: [sourceReceipt.id],
      content: {
        safeNote: "ship branch",
        apiKey: "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"
      }
    }).artifact;

    const serialized = JSON.stringify(artifact.safeContent);
    expect(serialized).toContain("ship branch");
    expect(serialized).not.toContain("sk-FAKE_TEST_TOKEN");
    expect(artifact.sourceReceiptIds).toEqual([sourceReceipt.id]);
    expect(store.snapshot().runEvents.some((event) => event.eventType === "CompactionArtifactWritten" && event.receiptId === artifact.receiptId)).toBe(true);
  });

  it("rejects project-scoped source receipts for global compaction artifacts", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const projectReceipt = store.appendReceipt(createReceipt({
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      actorId: scope.actorId,
      toolName: "hub_project_source",
      riskLevel: "read",
      status: "executed",
      input: { source: "project-only" },
      outputHash: "hash_project_source"
    }));

    expect(() =>
      store.createCompactionArtifact({
        workspaceId: scope.workspaceId,
        actorId: scope.actorId,
        surface: scope.surface,
        kind: "run-summary",
        title: "Global handoff",
        summary: "Global artifact should not cite a project-only receipt.",
        sourceReceiptIds: [projectReceipt.id],
        content: { note: "global handoff" }
      })
    ).toThrow("Compaction artifact requires at least one source receipt id.");
  });

  it("stores only in-scope source event ids on compaction artifacts", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const otherRun = store.startRun({
      workspaceId: scope.workspaceId,
      projectId: "proj_other",
      actorId: scope.actorId,
      surface: scope.surface,
      title: "Other project source"
    });
    const sourceReceipt = store.appendReceipt(createReceipt({
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      actorId: scope.actorId,
      toolName: "hub_current_source",
      riskLevel: "read",
      status: "executed",
      input: { source: "current-project" },
      outputHash: "hash_current_source"
    }));

    const artifact = store.createCompactionArtifact({
      ...scope,
      kind: "run-summary",
      title: "Scoped handoff",
      summary: "Artifact should not cite filtered source events.",
      sourceEventIds: [otherRun.event.id],
      sourceReceiptIds: [sourceReceipt.id],
      content: { note: "current handoff" }
    }).artifact;

    expect(artifact.sourceEventIds).not.toContain(otherRun.event.id);
  });

  it("does not leave an orphaned workflow task when the parent run is missing", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const before = {
      workflowTasks: store.snapshot().workflowTasks.length,
      receipts: store.snapshot().receipts.length,
      runEvents: store.snapshot().runEvents.length
    };

    expect(() =>
      store.createWorkflowTask({
        ...scope,
        kind: "manual",
        title: "Orphan guard",
        runId: "run_missing"
      })
    ).toThrow(/Run run_missing not found in scope/);

    const after = store.snapshot();
    expect(after.workflowTasks).toHaveLength(before.workflowTasks);
    expect(after.receipts).toHaveLength(before.receipts);
    expect(after.runEvents).toHaveLength(before.runEvents);
  });

  it("replays async workflow state from the JSONL store", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-workflow-store-"));
    const filePath = join(tempDir, "events.jsonl");
    try {
      const first = new JsonlHubStore(createDemoDataset(), filePath);
      const schedule = first.createWorkflowSchedule({
        ...scope,
        name: "Replay schedule",
        targetKind: "recipe",
        targetRecipeSlug: "governed-release-review",
        paramValues: { branch: "main" },
        nextRunAt: "2026-05-25T09:00:00.000Z"
      }).schedule;
      const task = first.delegateTask({
        ...scope,
        instructions: "Persist this task",
        idempotencyKey: "persist-task"
      }).task;

      const second = new JsonlHubStore(createDemoDataset(), filePath);
      expect(second.snapshot().workflowSchedules.some((item) => item.id === schedule.id)).toBe(true);
      expect(second.snapshot().workflowTasks.some((item) => item.id === task.id)).toBe(true);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe("scheduler refactor behavior", () => {
  it("keeps tool materialization synchronous, scoped, and idempotent", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const now = "2026-05-25T09:00:00.000Z";
    const schedule = store.createWorkflowSchedule({
      ...scope,
      name: "Runner boundary contract",
      targetKind: "tool",
      targetToolName: "hub.get_context",
      nextRunAt: now,
      intervalMinutes: 60,
      now
    }).schedule;
    const input = { ...scope, scheduleId: schedule.id, dueAt: now, now };

    expect(() => store.runWorkflowScheduleNow({ ...input, projectId: "other-project" }))
      .toThrow(`Workflow schedule ${schedule.id} not found in scope.`);
    const first = store.runWorkflowScheduleNow(input);
    expect(first).not.toBeInstanceOf(Promise);
    expect(first.task).toMatchObject({ scheduleId: schedule.id, assignedActorId: scope.actorId });
    expect(first.receipt).toMatchObject({ status: "planned", toolName: "hub_create_workflow_task" });
    expect(first.schedule.nextRunAt).toBe("2026-05-25T10:00:00.000Z");
    const retry = store.runWorkflowScheduleNow(input);
    expect(retry).toMatchObject({ existing: true, task: { id: first.task?.id } });
    expect(store.snapshot().workflowTasks.filter((task) => task.scheduleId === schedule.id)).toHaveLength(1);
  });

  it("keeps async schedule errors as rejected promises", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    let result: ReturnType<typeof runWorkflowScheduleNowViaStore> | undefined;
    expect(() => {
      result = runWorkflowScheduleNowViaStore(store, { ...scope, scheduleId: "missing-schedule" });
    }).not.toThrow();
    expect(result).toBeInstanceOf(Promise);
    await expect(result).rejects.toThrow("Workflow schedule missing-schedule not found in scope.");
  });
});

describe("schedule runner registration boundary", () => {
  it("keeps slim CRUD usable and fails clearly before loading runners", async () => {
    vi.resetModules();
    const scheduler = await import("../src/scheduler.js");
    const { InMemoryHubStore: SlimStore } = await import("../src/store/in-memory.js");
    const { createDemoDataset: dataset } = await import("../src/fixtures.js");
    const store = new SlimStore(dataset());
    const now = "2026-05-25T09:00:00.000Z";
    const schedule = store.createWorkflowSchedule({
      ...scope, name: "Slim CRUD", targetKind: "tool", targetToolName: "hub.get_context", nextRunAt: now, now
    }).schedule;
    expect(store.listWorkflowSchedules(scope).map((item) => item.id)).toContain(schedule.id);
    expect(store.pauseWorkflowSchedule({ ...scope, scheduleId: schedule.id, paused: true, now }).schedule.status).toBe("paused");
    store.pauseWorkflowSchedule({ ...scope, scheduleId: schedule.id, paused: false, now });
    const input = { ...scope, scheduleId: schedule.id, now };
    const error = "schedule runners not loaded; import @serai/core/scheduler-runners";
    expect(() => store.runWorkflowScheduleNow(input)).toThrow(error);
    expect(() => store.runDueWorkflowSchedules({ ...scope, now })).toThrow(error);
    expect(store.snapshot().workflowTasks.filter((task) => task.scheduleId === schedule.id)).toHaveLength(0);

    let result: ReturnType<typeof scheduler.runWorkflowScheduleNowViaStore> | undefined;
    expect(() => { result = scheduler.runWorkflowScheduleNowViaStore(store, input); }).not.toThrow();
    await expect(result).rejects.toThrow(error);
    await expect(scheduler.runDueWorkflowSchedulesViaStore(store, { ...scope, now })).rejects.toThrow(error);
    const plan = scheduler.planWorkflowScheduleRun(store.snapshot(), input);
    if (plan.kind !== "claim") throw new Error("Fixture must produce a claim before runner registration.");
    expect(() => scheduler.materializeClaimedWorkflowScheduleRunOnStore(store, input, plan.claimedSchedule, plan.key, now)).toThrow(error);
    await expect(scheduler.materializeClaimedWorkflowScheduleRunViaStore(store, input, plan.claimedSchedule, plan.key, now)).rejects.toThrow(error);

    await import("../src/index.js");
    const run = store.runWorkflowScheduleNow(input);
    expect(run).not.toBeInstanceOf(Promise);
    expect(run.task).toMatchObject({ scheduleId: schedule.id, assignedActorId: scope.actorId });
  }, 15_000);
});

describe("joinFanout (P3.R2 — collect + audit children)", () => {
  const WS = "ws_demo";
  const PROJECT = "proj_serai";
  const ACTOR = "agent_codex";

  // Children with no assignedActorId so the creator (ACTOR) can complete them directly.
  function fanOutOfThree(joinPolicy?: "all" | "first-success" | `quorum:${number}`) {
    const store = new InMemoryHubStore(createDemoDataset());
    const batch = store.delegateBatch({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: "codex",
      ...(joinPolicy ? { joinPolicy } : {}),
      items: [{ instructions: "child 0" }, { instructions: "child 1" }, { instructions: "child 2" }]
    });
    return { store, batch };
  }

  function removeJoinDeclaration(store: InMemoryHubStore, runId: string) {
    const run = store.snapshot().runs.find((item) => item.id === runId)!;
    const safeSummary = { ...(run.safeSummary ?? {}) };
    delete safeSummary.joinPolicy;
    delete safeSummary.fanOutJoinPolicies;
    store.appendRun({ ...run, safeSummary });
  }

  function completeFleetExecutor(store: InMemoryHubStore, taskId: string) {
    return store.completeWorkflowTask({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      taskId,
      status: "succeeded",
      safeResult: {
        summary: "implemented",
        commands: ["pnpm --filter @serai/core test -- workflow-runs.test.ts"],
        touchedFiles: ["packages/core/src/workflow-runs.ts"],
        diagnostics: [
          { command: "pnpm --filter @serai/core typecheck", scope: "packages/core/src/workflow-runs.ts", status: "passed", evidenceRef: "packages/core/test/workflow-runs.test.ts" }
        ],
        evidenceRefs: ["packages/core/test/workflow-runs.test.ts"],
        verificationStatus: "passed"
      }
    });
  }

  function completeFleetReviewer(store: InMemoryHubStore, taskId: string, safeResult: Record<string, unknown>) {
    return store.completeWorkflowTask({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      taskId,
      status: "succeeded",
      safeResult: {
        summary: "reviewed",
        reviewDecision: "approve",
        findings: ["no blocking issues"],
        evidenceRefs: ["packages/core/test/workflow-runs.test.ts"],
        ...safeResult
      }
    });
  }

  it("rejects partial joins and writes one final FanoutJoined event after every child settles", () => {
    const { store, batch } = fanOutOfThree("all");
    const [c0, c1, c2] = batch.items;

    store.completeWorkflowTask({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, taskId: c0!.task.id, status: "succeeded", safeResult: { n: 0 } });
    store.completeWorkflowTask({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, taskId: c1!.task.id, status: "succeeded", safeResult: { n: 1 } });
    // c2 left in its original (waiting_agent) state.

    expect(() =>
      store.joinFanout({
        workspaceId: WS,
        projectId: PROJECT,
        actorId: ACTOR,
        runId: batch.parentRun.id,
        fanOutGroupId: batch.fanOutGroupId,
        joinPolicy: "all"
      })
    ).toThrow(/cannot be joined until all children are terminal/);
    expect(store.snapshot().runEvents.filter((event) => event.runId === batch.parentRun.id && event.eventType === "FanoutJoined")).toHaveLength(0);

    store.completeWorkflowTask({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, taskId: c2!.task.id, status: "failed", error: "late failure" });
    const result = store.joinFanout({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      runId: batch.parentRun.id,
      fanOutGroupId: batch.fanOutGroupId,
      joinPolicy: "all"
    });

    // ALL children returned regardless of status.
    expect(result.children).toHaveLength(3);
    const byTask = new Map(result.children.map((child) => [child.taskId, child]));
    expect(byTask.get(c0!.task.id)!.safeResult).toMatchObject({ n: 0 });
    expect(byTask.get(c0!.task.id)!.resultReceiptId).toBeDefined();
    expect(byTask.get(c1!.task.id)!.resultReceiptId).toBeDefined();
    expect(byTask.get(c2!.task.id)!.status).toBe("failed");
    expect(byTask.get(c2!.task.id)!.resultReceiptId).toBeDefined();

    // Exactly ONE FanoutJoined event, policy + count recorded as audit data.
    const joinEvents = store.snapshot().runEvents.filter((event) => event.runId === batch.parentRun.id && event.eventType === "FanoutJoined");
    expect(joinEvents).toHaveLength(1);
    expect(joinEvents[0]!.safePayload).toMatchObject({ joinPolicy: "all", childCount: 3, fanOutGroupId: batch.fanOutGroupId });
    // receiptIds covers exactly the completed children that carry a resultReceiptId.
    expect((joinEvents[0]!.safePayload as { receiptIds: string[] }).receiptIds).toHaveLength(3);

    expect(store.snapshot().runs.find((run) => run.id === batch.parentRun.id)?.status).toBe("failed");
  });

  it("first-success settles on the first success, records a write-once winner, and durably detaches open siblings", () => {
    const { store, batch } = fanOutOfThree("first-success");
    const [c0, c1, c2] = batch.items;
    store.completeWorkflowTask({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, taskId: c0!.task.id, status: "succeeded", safeResult: { answer: 42 } });

    const result = store.joinFanout({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      runId: batch.parentRun.id,
      fanOutGroupId: batch.fanOutGroupId,
      joinPolicy: "first-success"
    });

    expect(result.joinPolicy).toBe("first-success");
    expect(result).toMatchObject({ winnerTaskId: c0!.task.id, winnerTaskIds: [c0!.task.id], settled: true });
    expect(result.event.safePayload).toMatchObject({
      joinPolicy: "first-success",
      settlementStatus: "succeeded",
      winnerTaskId: c0!.task.id
    });
    expect(result.children).toHaveLength(3);
    expect(store.snapshot().runs.find((run) => run.id === batch.parentRun.id)).toMatchObject({
      status: "succeeded",
      safeSummary: { winnerTaskId: c0!.task.id, joinPolicy: "first-success" }
    });
    for (const loser of [c1!, c2!]) {
      expect(store.snapshot().workflowTasks.find((task) => task.id === loser.task.id)).toMatchObject({
        status: "cancelled",
        cancelReason: "detached:join-first-success",
        metadata: { detachedByFanout: batch.fanOutGroupId }
      });
      expect(store.snapshot().delegationRecords.find((delegation) => delegation.taskId === loser.task.id)?.status).toBe("cancelled");
    }
    expect(store.snapshot().runEvents.filter((event) =>
      event.eventType === "DelegationResult" &&
      (event.safePayload as Record<string, unknown>).reason === "detached:join-first-success"
    )).toHaveLength(2);
  });

  it.each([
    { name: "all failures make first-success unreachable", statuses: ["failed", "failed", "failed"] as const, expected: "failed" },
    { name: "a single-child success settles immediately", statuses: ["succeeded"] as const, expected: "succeeded" }
  ])("first-success matrix: $name", ({ statuses, expected }) => {
    const store = new InMemoryHubStore(createDemoDataset());
    const batch = store.delegateBatch({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: "codex",
      joinPolicy: "first-success",
      items: statuses.map((_, index) => ({ instructions: `child ${index}` }))
    });
    for (const [index, status] of statuses.entries()) {
      store.completeWorkflowTask({
        workspaceId: WS,
        projectId: PROJECT,
        actorId: ACTOR,
        taskId: batch.items[index]!.task.id,
        status
      });
    }
    expect(store.snapshot().runs.find((run) => run.id === batch.parentRun.id)?.status).toBe(expected);
    const joined = store.joinFanout({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      runId: batch.parentRun.id,
      fanOutGroupId: batch.fanOutGroupId,
      joinPolicy: "first-success"
    });
    expect(joined.settled).toBe(true);
    if (expected === "succeeded") expect(joined.winnerTaskId).toBe(batch.items[0]!.task.id);
  });

  it("rejects a late success after first-success settlement and preserves the winner", () => {
    const { store, batch } = fanOutOfThree("first-success");
    const [winner, late] = batch.items;
    store.completeWorkflowTask({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, taskId: winner!.task.id });
    expect(() => store.completeWorkflowTask({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      taskId: late!.task.id,
      status: "succeeded"
    })).toThrow(/is cancelled; it cannot later write a success result/);
    const joined = store.joinFanout({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      runId: batch.parentRun.id,
      fanOutGroupId: batch.fanOutGroupId,
      joinPolicy: "first-success"
    });
    expect(joined.winnerTaskId).toBe(winner!.task.id);
    expect(store.snapshot().runEvents.filter((event) => event.idempotencyKey === `fanout:${batch.fanOutGroupId}:joined`)).toHaveLength(1);
  });

  it("evaluates an already-terminal child when first-success is declared on an existing group", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const run = store.startRun({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: "codex" }).run;
    const fanOutGroupId = "fog_already_terminal";
    const prior = store.delegateTask({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: "codex",
      runId: run.id,
      instructions: "already finished"
    });
    store.appendWorkflowTask({ ...prior.task, fanOutGroupId });
    store.completeWorkflowTask({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, taskId: prior.task.id });
    expect(store.snapshot().runs.find((item) => item.id === run.id)?.status).toBe("running");

    const declared = store.delegateBatch({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: "codex",
      runId: run.id,
      fanOutGroupId,
      joinPolicy: "first-success",
      items: [{ instructions: "new sibling" }]
    });
    expect(store.snapshot().runs.find((item) => item.id === run.id)?.status).toBe("succeeded");
    expect(store.snapshot().workflowTasks.find((task) => task.id === declared.items[0]!.task.id)).toMatchObject({
      status: "cancelled",
      cancelReason: "detached:join-first-success"
    });
    expect(store.joinFanout({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      runId: run.id,
      fanOutGroupId,
      joinPolicy: "first-success"
    }).winnerTaskId).toBe(prior.task.id);
  });

  it.each([
    { name: "settles at exactly N", policy: "quorum:2" as const, statuses: ["succeeded", "succeeded"] as const, expected: "succeeded", winners: 2 },
    { name: "fails when quorum becomes unreachable", policy: "quorum:2" as const, statuses: ["failed", "failed"] as const, expected: "failed", winners: 0 },
    { name: "supports N equal to the child count", policy: "quorum:3" as const, statuses: ["succeeded", "succeeded", "succeeded"] as const, expected: "succeeded", winners: 3 }
  ])("quorum matrix: $name", ({ policy, statuses, expected, winners }) => {
    const { store, batch } = fanOutOfThree(policy);
    for (const [index, status] of statuses.entries()) {
      store.completeWorkflowTask({
        workspaceId: WS,
        projectId: PROJECT,
        actorId: ACTOR,
        taskId: batch.items[index]!.task.id,
        status
      });
    }
    expect(store.snapshot().runs.find((run) => run.id === batch.parentRun.id)?.status).toBe(expected);
    const joined = store.joinFanout({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      runId: batch.parentRun.id,
      fanOutGroupId: batch.fanOutGroupId,
      joinPolicy: policy
    });
    expect(joined.settled).toBe(true);
    expect(joined.winnerTaskIds ?? []).toHaveLength(winners);
  });

  it.each(["quorum:0", "quorum:-1", "quorum:1.5", "quorum:4"])(
    "rejects invalid creation policy %s",
    (joinPolicy) => {
      const store = new InMemoryHubStore(createDemoDataset());
      expect(() => store.delegateBatch({
        workspaceId: WS,
        projectId: PROJECT,
        actorId: ACTOR,
        surface: "codex",
        joinPolicy: joinPolicy as `quorum:${number}`,
        items: [{ instructions: "one" }, { instructions: "two" }, { instructions: "three" }]
      })).toThrow(new RegExp(`Invalid joinPolicy .*integer between 1 and 3`));
    }
  );

  it.each([
    "circular object", "bigint", "throwing getter", "throwing toJSON", "throwing coercion", "revoked proxy"
  ].flatMap((kind) => ["validator", "delegateBatch"].map((caller) => ({ kind, caller }))))(
    "rejects $kind join policies via $caller without inspecting them or changing the store", ({ kind, caller }) => {
      let inspections = 0;
      const fail = () => { inspections++; throw new Error("private diagnostic must not leak"); };
      let value: unknown;
      if (kind === "circular object") {
        const circular: Record<string, unknown> = {};
        circular.self = circular;
        value = circular;
      } else if (kind === "bigint") {
        value = 1n;
      } else if (kind === "throwing getter") {
        value = Object.defineProperty({}, "secret", { enumerable: true, get: fail });
      } else if (kind === "throwing toJSON") {
        value = { toJSON: fail };
      } else if (kind === "throwing coercion") {
        value = { toJSON: () => value, toString: fail, [Symbol.toPrimitive]: fail };
        (value as Record<string, unknown>).self = value;
      } else {
        const revocable = Proxy.revocable({}, { get: fail, ownKeys: fail });
        revocable.revoke();
        value = revocable.proxy;
      }
      const store = new InMemoryHubStore(createDemoDataset());
      const before = structuredClone(store.snapshot());
      const expected = /^Invalid joinPolicy .*: expected "all", "first-success", or "quorum:N" where N is an integer between 1 and 3\.$/;
      const reject = caller === "validator" ? () => validateBatchJoinPolicy(value, 3) : () => store.delegateBatch({
        workspaceId: WS,
        projectId: PROJECT,
        actorId: ACTOR,
        surface: "codex",
        joinPolicy: value as "all",
        items: [{ instructions: "one" }, { instructions: "two" }, { instructions: "three" }]
      });
      expect(reject).toThrow(expected);
      expect(inspections).toBe(0);
      expect(store.snapshot()).toEqual(before);
    }
  );

  it("keeps a concurrent winner claim write-once under deterministic interleaving", () => {
    const { store, batch } = fanOutOfThree("first-success");
    const [first, second] = batch.items;
    const now = "2026-07-18T00:00:00.000Z";
    const firstSucceeded = store.appendWorkflowTask({
      ...first!.task,
      status: "succeeded",
      completedAt: now,
      updatedAt: now,
      version: (first!.task.version ?? 1) + 1
    });
    const secondSucceeded = store.appendWorkflowTask({
      ...second!.task,
      status: "succeeded",
      completedAt: now,
      updatedAt: now,
      version: (second!.task.version ?? 1) + 1
    });
    const firstEvaluation = evaluateFanoutJoinOnChildSettle(store, secondSucceeded, {
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: "codex",
      now
    });
    const secondEvaluation = evaluateFanoutJoinOnChildSettle(store, firstSucceeded, {
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: "codex",
      now
    });
    expect(firstEvaluation.winnerTaskId).toBe(secondEvaluation.winnerTaskId);
    expect(store.snapshot().runEvents.filter((event) => event.idempotencyKey === `fanout:${batch.fanOutGroupId}:joined`)).toHaveLength(1);
    expect(store.snapshot().runs.find((run) => run.id === batch.parentRun.id)?.safeSummary?.winnerTaskId).toBe(firstEvaluation.winnerTaskId);
  });

  it("settles declared all groups on the last terminal write but preserves undeclared legacy behavior", () => {
    const declared = fanOutOfThree("all");
    for (const item of declared.batch.items) {
      declared.store.completeWorkflowTask({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, taskId: item.task.id });
    }
    expect(declared.store.snapshot().runs.find((run) => run.id === declared.batch.parentRun.id)?.status).toBe("succeeded");

    const legacy = fanOutOfThree();
    removeJoinDeclaration(legacy.store, legacy.batch.parentRun.id);
    for (const item of legacy.batch.items) {
      legacy.store.completeWorkflowTask({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, taskId: item.task.id });
    }
    expect(legacy.store.snapshot().runs.find((run) => run.id === legacy.batch.parentRun.id)?.status).toBe("running");
    const joined = legacy.store.joinFanout({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      runId: legacy.batch.parentRun.id,
      fanOutGroupId: legacy.batch.fanOutGroupId,
      joinPolicy: "first-success"
    });
    expect(joined.joinPolicy).toBe("first-success");
    expect(joined.winnerTaskId).toBeUndefined();
    expect(joined.settled).toBeUndefined();
    expect(legacy.store.snapshot().runs.find((run) => run.id === legacy.batch.parentRun.id)?.status).toBe("running");
  });

  it("audits fleet verification readiness without changing non-strict join semantics", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const batch = store.delegateBatch({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: "codex",
      joinPolicy: "all",
      items: [
        { instructions: "Implement verified join", laneRole: "executor", laneClaims: ["packages/core/src/workflow-runs.ts"] },
        { instructions: "Review verified join", laneRole: "reviewer" }
      ]
    });
    const [executor, reviewer] = batch.items;

    completeFleetExecutor(store, executor!.task.id);
    store.cancelWorkflowTask({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      taskId: reviewer!.task.id,
      reason: "reviewer unavailable"
    });

    const joined = store.joinFanout({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      runId: batch.parentRun.id,
      fanOutGroupId: batch.fanOutGroupId,
      joinPolicy: "all"
    });

    expect(joined.children.map((child) => child.taskId)).toEqual(expect.arrayContaining([executor!.task.id, reviewer!.task.id]));
    expect(joined.fleetVerification).toMatchObject({
      required: true,
      ready: false,
      requiredExecutorTaskIds: [executor!.task.id],
      unverifiedExecutorTaskIds: [executor!.task.id],
      approvedVerifierTaskIds: []
    });
    expect(joined.event.safePayload).toMatchObject({
      joinPolicy: "all",
      settlementStatus: "cancelled"
    });
    expect(store.snapshot().workflowTasks.find((task) => task.id === reviewer!.task.id)?.status).toBe("cancelled");
  });

  it("allows strict fleet joins only after approved verifier evidence covers the executor", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const batch = store.delegateBatch({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: "codex",
      items: [
        { instructions: "Implement strict verified join", laneRole: "executor", laneClaims: ["packages/core/src/workflow-runs.ts"] },
        { instructions: "Review strict verified join", laneRole: "reviewer" }
      ]
    });
    const [executor, reviewer] = batch.items;

    completeFleetExecutor(store, executor!.task.id);
    completeFleetReviewer(store, reviewer!.task.id, { reviewedTaskIds: [executor!.task.id] });

    const joined = store.joinFanout({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      runId: batch.parentRun.id,
      fanOutGroupId: batch.fanOutGroupId,
      joinPolicy: "all",
      requireFleetVerification: true
    });

    expect(joined.fleetVerification).toMatchObject({
      required: true,
      ready: true,
      requiredExecutorTaskIds: [executor!.task.id],
      approvedVerifierTaskIds: [reviewer!.task.id],
      unverifiedExecutorTaskIds: [],
      independence: {
        sameActorVerifierTaskIds: [reviewer!.task.id],
        sameOwnerVerifierTaskIds: [reviewer!.task.id],
        ownerUnresolvedTaskIds: []
      }
    });
  });

  it.each(["banana", true, ["passed"]])("rejects malformed gate verificationStatus %j before storing completion", (verificationStatus) => {
    const store = new InMemoryHubStore(createDemoDataset());
    const batch = store.delegateBatch({
      ...scope,
      joinPolicy: "all",
      items: [
        { instructions: "Implement fixture", laneRole: "executor", laneClaims: ["packages/core/src/workflow-runs.ts"] },
        { instructions: "Review fixture", laneRole: "gate-reviewer" }
      ]
    });
    const [executor, gate] = batch.items;
    completeFleetExecutor(store, executor!.task.id);
    const before = structuredClone(store.snapshot());

    expect(() => completeFleetReviewer(store, gate!.task.id, {
      verificationStatus,
      reviewedTaskIds: [executor!.task.id]
    })).toThrow(/result\.verificationStatus must be passed, failed, or blocked/);
    expect(store.snapshot()).toEqual(before);

    // The rejected result must remain correctable through normal completion.
    completeFleetReviewer(store, gate!.task.id, {
      verificationStatus: "passed",
      reviewedTaskIds: [executor!.task.id]
    });
    expect(store.joinFanout({
      ...scope,
      runId: batch.parentRun.id,
      fanOutGroupId: batch.fanOutGroupId,
      joinPolicy: "all",
      requireFleetVerification: true
    }).fleetVerification?.ready).toBe(true);
  });

  // Issue #189: approve used to outrank the gate's own verification status.
  it.each(["failed", "blocked"])(
    "stores a gate approval with verificationStatus %j as a record but never joins on it",
    (verificationStatus) => {
      const store = new InMemoryHubStore(createDemoDataset());
      const batch = store.delegateBatch({
        ...scope,
        joinPolicy: "all",
        items: [
          { instructions: "Implement fixture", laneRole: "executor", laneClaims: ["packages/core/src/workflow-runs.ts"] },
          { instructions: "Review fixture", laneRole: "gate-reviewer" }
        ]
      });
      const [executor, gate] = batch.items;
      expect(completeFleetExecutor(store, executor!.task.id).fleetReadiness).toBeUndefined();

      const completed = completeFleetReviewer(store, gate!.task.id, {
        verificationStatus,
        reviewedTaskIds: [executor!.task.id]
      });

      // Honest evidence is kept: the task succeeds and the result is stored verbatim.
      expect(completed.task.status).toBe("succeeded");
      expect(completed.task.safeResult).toMatchObject({ reviewDecision: "approve", verificationStatus });
      expect(completed.fleetReadiness).toMatchObject({
        schemaVersion: "fleet-completion-readiness.v1",
        ready: false,
        reasonCode: "verification_not_passed",
        verificationStatus,
        reviewDecision: "approve"
      });
      expect(completed.receipt.metadata).toMatchObject({ fleetReadinessReasonCode: "verification_not_passed" });
      const resultEvent = store.snapshot().runEvents?.find((event) =>
        event.eventType === "DelegationResult" && event.safePayload?.taskId === gate!.task.id
      );
      expect(resultEvent?.safePayload).toMatchObject({ fleetReadiness: { ready: false, reasonCode: "verification_not_passed" } });

      expect(() => store.joinFanout({
        ...scope,
        runId: batch.parentRun.id,
        fanOutGroupId: batch.fanOutGroupId,
        joinPolicy: "all",
        requireFleetVerification: true
      })).toThrow(/is not fleet-verified: Verification not passed \(verification_not_passed\): /);

      const advisory = store.joinFanout({
        ...scope,
        runId: batch.parentRun.id,
        fanOutGroupId: batch.fanOutGroupId,
        joinPolicy: "all"
      });
      expect(advisory.fleetVerification).toMatchObject({
        ready: false,
        approvedVerifierTaskIds: [],
        verificationNotPassedTaskIds: [gate!.task.id],
        unverifiedExecutorTaskIds: [executor!.task.id],
        reasonCodes: ["verification_not_passed", "executor_unverified"]
      });
    }
  );

  it.each(["failed", "blocked"])(
    "does not join an executor whose own verificationStatus is %j even when the gate approves cleanly",
    (verificationStatus) => {
      const store = new InMemoryHubStore(createDemoDataset());
      const batch = store.delegateBatch({
        ...scope,
        joinPolicy: "all",
        items: [
          { instructions: "Implement fixture", laneRole: "executor", laneClaims: ["packages/core/src/workflow-runs.ts"] },
          { instructions: "Review fixture", laneRole: "gate-reviewer" }
        ]
      });
      const [executor, gate] = batch.items;
      const executorCompletion = store.completeWorkflowTask({
        ...scope,
        taskId: executor!.task.id,
        status: "succeeded",
        safeResult: {
          summary: "implemented",
          commands: ["pnpm --filter @serai/core test -- workflow-runs.test.ts"],
          touchedFiles: ["packages/core/src/workflow-runs.ts"],
          diagnostics: [
            { command: "pnpm --filter @serai/core typecheck", scope: "packages/core/src/workflow-runs.ts", status: "passed", evidenceRef: "packages/core/test/workflow-runs.test.ts" }
          ],
          evidenceRefs: ["packages/core/test/workflow-runs.test.ts"],
          verificationStatus
        }
      });
      expect(executorCompletion.fleetReadiness).toMatchObject({ ready: false, reasonCode: "verification_not_passed", verificationStatus });
      expect(executorCompletion.fleetReadiness).not.toHaveProperty("reviewDecision");
      expect(completeFleetReviewer(store, gate!.task.id, {
        verificationStatus: "passed",
        reviewedTaskIds: [executor!.task.id]
      }).fleetReadiness).toBeUndefined();

      expect(() => store.joinFanout({
        ...scope,
        runId: batch.parentRun.id,
        fanOutGroupId: batch.fanOutGroupId,
        joinPolicy: "all",
        requireFleetVerification: true
      })).toThrow(/is not fleet-verified: Verification not passed \(verification_not_passed\): /);
    }
  );

  it("requires verifier evidence to anchor to executor artifacts", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const batch = store.delegateBatch({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: "codex",
      joinPolicy: "quorum:2",
      items: [
        { instructions: "Implement evidence-anchored join", laneRole: "executor", laneClaims: ["packages/core/src/workflow-runs.ts"] },
        { instructions: "Review with unrelated evidence", laneRole: "reviewer" },
        { instructions: "Review with executor evidence", laneRole: "reviewer" }
      ]
    });
    const [executor, weakReviewer, anchoredReviewer] = batch.items;

    completeFleetExecutor(store, executor!.task.id);
    completeFleetReviewer(store, weakReviewer!.task.id, {
      reviewedTaskIds: [executor!.task.id],
      evidenceRefs: ["docs/review-notes.md"]
    });
    expect(store.snapshot().runs.find((run) => run.id === batch.parentRun.id)?.status).toBe("succeeded");

    expect(() =>
      store.joinFanout({
        workspaceId: WS,
        projectId: PROJECT,
        actorId: ACTOR,
        runId: batch.parentRun.id,
        fanOutGroupId: batch.fanOutGroupId,
        joinPolicy: "quorum:2",
        requireFleetVerification: true
      })
    ).toThrow(new RegExp(`Unverified executor task\\(s\\): ${executor!.task.id}`));
    const failedVerification = store.joinFanout({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      runId: batch.parentRun.id,
      fanOutGroupId: batch.fanOutGroupId,
      joinPolicy: "quorum:2",
      idempotencyKey: "audit-unanchored-verifier"
    }).fleetVerification;
    expect(failedVerification).toMatchObject({
      ready: false,
      approvedVerifierTaskIds: [],
      unanchoredVerifierTaskIds: [weakReviewer!.task.id],
      unverifiedExecutorTaskIds: [executor!.task.id]
    });

    completeFleetReviewer(store, anchoredReviewer!.task.id, {
      reviewedTaskIds: [executor!.task.id],
      evidenceRefs: ["packages/core/test/workflow-runs.test.ts"]
    });

    const joined = store.joinFanout({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      runId: batch.parentRun.id,
      fanOutGroupId: batch.fanOutGroupId,
      joinPolicy: "quorum:2",
      requireFleetVerification: true,
      idempotencyKey: "join-after-anchored-verifier"
    });
    expect(joined.fleetVerification).toMatchObject({
      ready: true,
      approvedVerifierTaskIds: [anchoredReviewer!.task.id],
      unanchoredVerifierTaskIds: [weakReviewer!.task.id],
      unverifiedExecutorTaskIds: []
    });
  });

  it("requires explicit reviewedTaskIds when one reviewer covers multiple executors", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const batch = store.delegateBatch({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: "codex",
      joinPolicy: "quorum:3",
      items: [
        { instructions: "Implement first strict lane", laneRole: "executor", laneClaims: ["packages/core/src/workflow-runs.ts"] },
        { instructions: "Implement second strict lane", laneRole: "executor", laneClaims: ["packages/core/src/fleet-lanes.ts"] },
        { instructions: "Review strict lanes", laneRole: "reviewer" },
        { instructions: "Gate-review both lanes", laneRole: "gate-reviewer" }
      ]
    });
    const [firstExecutor, secondExecutor, reviewer, gate] = batch.items;

    completeFleetExecutor(store, firstExecutor!.task.id);
    completeFleetExecutor(store, secondExecutor!.task.id);
    completeFleetReviewer(store, reviewer!.task.id, { reviewedTaskIds: [firstExecutor!.task.id] });

    expect(() =>
      store.joinFanout({
        workspaceId: WS,
        projectId: PROJECT,
        actorId: ACTOR,
        runId: batch.parentRun.id,
        fanOutGroupId: batch.fanOutGroupId,
        joinPolicy: "quorum:3",
        requireFleetVerification: true
      })
    ).toThrow(new RegExp(`Unverified executor task\\(s\\): ${secondExecutor!.task.id}`));
    expect(store.snapshot().runEvents.filter((event) => event.runId === batch.parentRun.id && event.eventType === "FanoutJoined")).toHaveLength(1);

    completeFleetReviewer(store, gate!.task.id, {
      verificationStatus: "passed",
      reviewedTaskIds: [firstExecutor!.task.id, secondExecutor!.task.id]
    });

    const joined = store.joinFanout({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      runId: batch.parentRun.id,
      fanOutGroupId: batch.fanOutGroupId,
      joinPolicy: "quorum:3",
      requireFleetVerification: true,
      idempotencyKey: "join-after-gate"
    });
    expect(joined.fleetVerification?.ready).toBe(true);
    expect(joined.fleetVerification?.approvedVerifierTaskIds).toEqual(expect.arrayContaining([reviewer!.task.id, gate!.task.id]));
  });

  it("ignores wildcard reviewedTaskIds from legacy code-reviewer rows", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const batch = store.delegateBatch({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: "codex",
      items: [
        { instructions: "Implement first legacy lane", laneRole: "executor", laneClaims: ["packages/core/src/workflow-runs.ts"] },
        { instructions: "Implement second legacy lane", laneRole: "executor", laneClaims: ["packages/core/src/fleet-lanes.ts"] },
        { instructions: "Code-review legacy wildcard lane", laneRole: "reviewer" }
      ]
    });
    const [firstExecutor, secondExecutor, reviewer] = batch.items;

    completeFleetExecutor(store, firstExecutor!.task.id);
    completeFleetExecutor(store, secondExecutor!.task.id);
    store.appendWorkflowTask({
      ...reviewer!.task,
      status: "succeeded",
      safeResult: {
        summary: "reviewed",
        reviewDecision: "approve",
        findings: ["no blocking issues"],
        evidenceRefs: ["packages/core/test/workflow-runs.test.ts"],
        reviewedTaskIds: ["*"]
      },
      version: (reviewer!.task.version ?? 1) + 1
    });

    expect(() =>
      store.joinFanout({
        workspaceId: WS,
        projectId: PROJECT,
        actorId: ACTOR,
        runId: batch.parentRun.id,
        fanOutGroupId: batch.fanOutGroupId,
        joinPolicy: "all",
        requireFleetVerification: true
      })
    ).toThrow(/Unverified executor task/);

    const verification = store.joinFanout({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      runId: batch.parentRun.id,
      fanOutGroupId: batch.fanOutGroupId,
      joinPolicy: "all",
      idempotencyKey: "audit-legacy-wildcard-code-reviewer"
    }).fleetVerification;
    expect(verification).toMatchObject({
      ready: false,
      approvedVerifierTaskIds: [],
      unanchoredVerifierTaskIds: [reviewer!.task.id],
      unverifiedExecutorTaskIds: expect.arrayContaining([firstExecutor!.task.id, secondExecutor!.task.id])
    });
  });

  it("does not let gate reviewers cover unnamed executors without the wildcard", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const batch = store.delegateBatch({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: "codex",
      joinPolicy: "quorum:3",
      items: [
        { instructions: "Implement first gated lane", laneRole: "executor", laneClaims: ["packages/core/src/workflow-runs.ts"] },
        { instructions: "Implement second gated lane", laneRole: "executor", laneClaims: ["packages/core/src/fleet-lanes.ts"] },
        { instructions: "Gate-review only the first lane", laneRole: "gate-reviewer" },
        { instructions: "Gate-review the whole fan-out", laneRole: "gate-reviewer" }
      ]
    });
    const [firstExecutor, secondExecutor, partialGate, wildcardGate] = batch.items;

    completeFleetExecutor(store, firstExecutor!.task.id);
    completeFleetExecutor(store, secondExecutor!.task.id);
    completeFleetReviewer(store, partialGate!.task.id, {
      verificationStatus: "passed",
      reviewedTaskIds: [firstExecutor!.task.id]
    });

    expect(() =>
      store.joinFanout({
        workspaceId: WS,
        projectId: PROJECT,
        actorId: ACTOR,
        runId: batch.parentRun.id,
        fanOutGroupId: batch.fanOutGroupId,
        joinPolicy: "quorum:3",
        requireFleetVerification: true
      })
    ).toThrow(new RegExp(`Unverified executor task\\(s\\): ${secondExecutor!.task.id}`));

    completeFleetReviewer(store, wildcardGate!.task.id, {
      verificationStatus: "passed",
      reviewedTaskIds: ["*"]
    });

    const joined = store.joinFanout({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      runId: batch.parentRun.id,
      fanOutGroupId: batch.fanOutGroupId,
      joinPolicy: "quorum:3",
      requireFleetVerification: true,
      idempotencyKey: "join-after-wildcard-gate"
    });
    expect(joined.fleetVerification).toMatchObject({
      ready: true,
      approvedVerifierTaskIds: expect.arrayContaining([partialGate!.task.id, wildcardGate!.task.id]),
      unverifiedExecutorTaskIds: []
    });
  });

  it.each(["first-success", "quorum:1"] as const)("keeps shared-parent groups isolated after %s settles", (joinPolicy) => {
    const store = new InMemoryHubStore(createDemoDataset());
    const a = store.delegateBatch({
      ...scope, joinPolicy, items: [{ instructions: "A winner" }, { instructions: "A sibling" }]
    });
    const b = store.delegateBatch({
      ...scope, runId: a.parentRun.id, joinPolicy: "all", items: [{ instructions: "B still working" }]
    });
    store.completeWorkflowTask({ ...scope, taskId: a.items[0]!.task.id, status: "succeeded" });
    expect(store.snapshot().runs.find((run) => run.id === a.parentRun.id)?.status).toBe("running");
    expect(store.joinFanout({
      ...scope, runId: a.parentRun.id, fanOutGroupId: a.fanOutGroupId, joinPolicy
    })).toMatchObject({ settled: true, winnerTaskIds: [a.items[0]!.task.id] });
    expect(() => store.joinFanout({
      ...scope, runId: a.parentRun.id, fanOutGroupId: b.fanOutGroupId, joinPolicy: "all",
      requireFleetVerification: true
    })).toThrow(/cannot be joined until all children are terminal/);

    store.completeWorkflowTask({ ...scope, taskId: b.items[0]!.task.id, status: "succeeded" });
    const joined = store.joinFanout({
      ...scope, runId: a.parentRun.id, fanOutGroupId: b.fanOutGroupId, joinPolicy: "all"
    });
    expect(joined).toMatchObject({ settled: true, children: [{ taskId: b.items[0]!.task.id, status: "succeeded" }] });
    expect(joined.winnerTaskIds).toBeUndefined();
    expect(store.snapshot().runs.find((run) => run.id === a.parentRun.id)?.status).toBe("succeeded");
  });

  it("retains a failed group's outcome when the last shared-parent group succeeds", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const a = store.delegateBatch({ ...scope, joinPolicy: "all", items: [{ instructions: "A fails" }] });
    const b = store.delegateBatch({
      ...scope, runId: a.parentRun.id, joinPolicy: "all", items: [{ instructions: "B succeeds" }]
    });
    store.completeWorkflowTask({ ...scope, taskId: a.items[0]!.task.id, status: "failed", error: "fixture failure" });
    expect(store.snapshot().runs.find((run) => run.id === a.parentRun.id)?.status).toBe("running");
    store.completeWorkflowTask({ ...scope, taskId: b.items[0]!.task.id, status: "succeeded" });
    expect(store.snapshot().runs.find((run) => run.id === a.parentRun.id)?.status).toBe("failed");
    // Losing the last group's event must preserve that group's success, not the parent's failure.
    store.snapshot().runEvents = store.snapshot().runEvents.filter((event) =>
      !(event.eventType === "FanoutJoined" && event.safePayload?.fanOutGroupId === b.fanOutGroupId)
    );
    const joined = store.joinFanout({ ...scope, runId: a.parentRun.id, fanOutGroupId: b.fanOutGroupId, joinPolicy: "all" });
    expect(joined.event.status).toBe("succeeded");
    expect(joined.event.safePayload).toMatchObject({ settlementStatus: "succeeded" });
  });

  it("retries parent settlement after a missing sibling event is refreshed", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const a = store.delegateBatch({ ...scope, joinPolicy: "all", items: [{ instructions: "A" }] });
    const b = store.delegateBatch({
      ...scope, runId: a.parentRun.id, joinPolicy: "all", items: [{ instructions: "B" }]
    });
    store.completeWorkflowTask({ ...scope, taskId: a.items[0]!.task.id, status: "succeeded" });
    const event = store.snapshot().runEvents.find((item) =>
      item.eventType === "FanoutJoined" && item.safePayload?.fanOutGroupId === a.fanOutGroupId
    )!;
    store.snapshot().runEvents = store.snapshot().runEvents.filter((item) => item.id !== event.id);
    store.completeWorkflowTask({ ...scope, taskId: b.items[0]!.task.id, status: "succeeded" });
    expect(store.snapshot().runs.find((run) => run.id === a.parentRun.id)?.status).toBe("running");
    store.snapshot().runEvents.push(event);
    const input = { ...scope, runId: a.parentRun.id, fanOutGroupId: b.fanOutGroupId, joinPolicy: "all" as const };
    expect(store.joinFanout(input).settled).toBe(true);
    expect(store.snapshot().runs.find((run) => run.id === a.parentRun.id)?.status).toBe("succeeded");
    const count = store.snapshot().runEvents.length;
    store.joinFanout(input);
    expect(store.snapshot().runEvents).toHaveLength(count);
  });

  it("uses a windowed-out settlement summary only for its own group", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const a = store.delegateBatch({ ...scope, joinPolicy: "first-success", items: [{ instructions: "A winner" }] });
    const b = store.delegateBatch({
      ...scope, runId: a.parentRun.id, joinPolicy: "first-success", items: [{ instructions: "B winner" }]
    });
    store.completeWorkflowTask({ ...scope, taskId: a.items[0]!.task.id, status: "succeeded" });
    store.completeWorkflowTask({ ...scope, taskId: b.items[0]!.task.id, status: "succeeded" });
    store.snapshot().runEvents = store.snapshot().runEvents.filter((event) => event.eventType !== "FanoutJoined");
    expect(store.joinFanout({
      ...scope, runId: a.parentRun.id, fanOutGroupId: b.fanOutGroupId, joinPolicy: "first-success"
    })).toMatchObject({ settled: true, winnerTaskIds: [b.items[0]!.task.id] });
    expect(() => store.joinFanout({
      ...scope, runId: a.parentRun.id, fanOutGroupId: a.fanOutGroupId, joinPolicy: "first-success"
    })).toThrow(/settlement evidence.*refresh/i);
  });

  it("rejects a recorded winner from another group before fleet verification", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const batch = store.delegateBatch({ ...scope, joinPolicy: "first-success", items: [{ instructions: "winner" }] });
    store.completeWorkflowTask({ ...scope, taskId: batch.items[0]!.task.id, status: "succeeded" });
    const event = store.snapshot().runEvents.find((item) =>
      item.eventType === "FanoutJoined" && item.safePayload?.fanOutGroupId === batch.fanOutGroupId
    )!;
    event.safePayload = { ...event.safePayload, winnerTaskId: "foreign-task", winnerTaskIds: ["foreign-task"] };
    expect(() => store.joinFanout({
      ...scope, runId: batch.parentRun.id, fanOutGroupId: batch.fanOutGroupId, joinPolicy: "first-success",
      requireFleetVerification: true
    })).toThrow(/winner.*requested group/i);
  });

  it("leaves a parent shared with an undeclared group open after the declared group settles", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const declared = store.delegateBatch({ ...scope, joinPolicy: "all", items: [{ instructions: "declared child" }] });
    const undeclared = store.delegateBatch({
      ...scope, runId: declared.parentRun.id, items: [{ instructions: "caller-owned child" }]
    });
    const runStatus = () => store.snapshot().runs.find((run) => run.id === declared.parentRun.id)?.status;

    store.completeWorkflowTask({ ...scope, taskId: declared.items[0]!.task.id, status: "succeeded" });
    const declaredEvent = store.snapshot().runEvents.find((event) =>
      event.eventType === "FanoutJoined" && event.safePayload?.fanOutGroupId === declared.fanOutGroupId
    );
    // The declared group still records its own settlement...
    expect(declaredEvent?.safePayload).toMatchObject({ settled: true, settlementStatus: "succeeded" });
    // ...but cannot close a run whose undeclared group belongs to the caller and is still open.
    expect(runStatus()).toBe("running");
    expect(store.joinFanout({
      ...scope, runId: declared.parentRun.id, fanOutGroupId: declared.fanOutGroupId, joinPolicy: "all"
    })).toMatchObject({ settled: true });
    expect(runStatus()).toBe("running");

    // Once every child on the run is terminal, the ordinary task-derived settlement closes it.
    store.completeWorkflowTask({ ...scope, taskId: undeclared.items[0]!.task.id, status: "succeeded" });
    expect(runStatus()).toBe("succeeded");
  });

  it("joins only children that belong to the requested parent run", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const fanOutGroupId = "fog_shared_group";
    const first = store.delegateBatch({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: "codex",
      fanOutGroupId,
      items: [{ instructions: "first run child" }]
    });
    const second = store.delegateBatch({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: "codex",
      fanOutGroupId,
      items: [{ instructions: "second run still open" }]
    });

    store.completeWorkflowTask({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      taskId: first.items[0]!.task.id,
      status: "succeeded"
    });

    const joined = store.joinFanout({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      runId: first.parentRun.id,
      fanOutGroupId,
      joinPolicy: "all"
    });

    expect(joined.children.map((child) => child.taskId)).toEqual([first.items[0]!.task.id]);
    expect(joined.children).toHaveLength(1);
    expect(store.snapshot().workflowTasks.find((task) => task.id === second.items[0]!.task.id)?.status).toBe("waiting_agent");
  });

  it("is idempotent via a stable key and audits an empty group without throwing", () => {
    // A: same idempotencyKey → one event, same id returned twice.
    const { store, batch } = fanOutOfThree();
    for (const item of batch.items) {
      store.completeWorkflowTask({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, taskId: item.task.id, status: "succeeded" });
    }
    const first = store.joinFanout({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, runId: batch.parentRun.id, fanOutGroupId: batch.fanOutGroupId, joinPolicy: "all", idempotencyKey: "join-once" });
    const second = store.joinFanout({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, runId: batch.parentRun.id, fanOutGroupId: batch.fanOutGroupId, joinPolicy: "all", idempotencyKey: "join-once" });
    expect(first.event.id).toBe(second.event.id);
    expect(store.snapshot().runEvents.filter((e) => e.runId === batch.parentRun.id && e.eventType === "FanoutJoined")).toHaveLength(1);

    // B: a group with no matching tasks audits an empty join, no throw.
    const run = store.startRun({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: "codex" });
    const empty = store.joinFanout({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, runId: run.run.id, fanOutGroupId: "fog_does_not_exist", joinPolicy: "all" });
    expect(empty.children).toHaveLength(0);
    expect(store.snapshot().runEvents.filter((e) => e.runId === run.run.id && e.eventType === "FanoutJoined")).toHaveLength(1);
  });

  it("throws when the parent run is out of scope", () => {
    const { store, batch } = fanOutOfThree();
    expect(() =>
      store.joinFanout({ workspaceId: WS, projectId: "proj_avenoxos", actorId: ACTOR, runId: batch.parentRun.id, fanOutGroupId: batch.fanOutGroupId, joinPolicy: "all" })
    ).toThrow(/not found in scope/);
  });
});

describe("listWorkflowTasks (P3.R3 — claimable queue)", () => {
  const WS = "ws_demo";
  const PROJECT = "proj_serai";
  const WORKER_A = "agent_worker_a";
  const WORKER_B = "agent_worker_b";

  function seedTwoWorkers(dataset = createDemoDataset()) {
    const store = new InMemoryHubStore(dataset);
    const a = store.delegateTask({ workspaceId: WS, projectId: PROJECT, actorId: "agent_codex", surface: "codex", instructions: "task for A", assignedActorId: WORKER_A });
    const b = store.delegateTask({ workspaceId: WS, projectId: PROJECT, actorId: "agent_codex", surface: "codex", instructions: "task for B", assignedActorId: WORKER_B });
    return { store, a, b };
  }

  function seedScopedQueue() {
    const store = new InMemoryHubStore(createDemoDataset());
    store.delegateTask({
      workspaceId: WS,
      actorId: "agent_codex",
      surface: "codex",
      instructions: "global worker A",
      assignedActorId: WORKER_A,
      now: "2026-05-20T12:00:00.000Z"
    });
    store.delegateTask({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: "agent_codex",
      surface: "codex",
      instructions: "serai worker A",
      assignedActorId: WORKER_A,
      now: "2026-05-20T12:01:00.000Z"
    });
    store.delegateTask({
      workspaceId: WS,
      projectId: "proj_other",
      actorId: "agent_codex",
      surface: "codex",
      instructions: "other project worker A",
      assignedActorId: WORKER_A,
      now: "2026-05-20T12:02:00.000Z"
    });
    store.delegateTask({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: "agent_codex",
      surface: "codex",
      instructions: "serai worker B",
      assignedActorId: WORKER_B,
      now: "2026-05-20T12:03:00.000Z"
    });
    return store.snapshot();
  }

  it("returns only the assigned actor's waiting_agent tasks (assignee+status scope, not ws/project alone)", () => {
    const { store, a } = seedTwoWorkers();

    const mine = store.listWorkflowTasks({ workspaceId: WS, projectId: PROJECT, assignedActorId: WORKER_A, status: ["waiting_agent"] });
    expect(mine.map((task) => task.id)).toEqual([a.task.id]);
    expect(mine[0]!.safeInput).toMatchObject({ instructions: "task for A" });
    expect(mine[0]!.delegationId).toBe(a.delegation.id);

    // assignee filter is distinct from the schedules ws/project-only filter:
    const nobody = store.listWorkflowTasks({ workspaceId: WS, projectId: PROJECT, assignedActorId: "agent_nobody", status: ["waiting_agent"] });
    expect(nobody).toHaveLength(0);
    const wsScoped = store.snapshot().workflowTasks.filter((task) => task.workspaceId === WS);
    expect(wsScoped.length).toBeGreaterThan(0);
  });

  it.each([
    {
      name: "workspace-global queue excludes project-scoped tasks",
      input: { workspaceId: WS, assignedActorId: WORKER_A },
      expectedInstructions: ["global worker A"]
    },
    {
      name: "project queue includes global and matching project tasks",
      input: { workspaceId: WS, projectId: PROJECT, assignedActorId: WORKER_A },
      expectedInstructions: ["global worker A", "serai worker A"]
    },
    {
      name: "other project queue excludes this project's tasks",
      input: { workspaceId: WS, projectId: "proj_other", assignedActorId: WORKER_A },
      expectedInstructions: ["global worker A", "other project worker A"]
    },
    {
      name: "assignee filter still wins inside a project queue",
      input: { workspaceId: WS, projectId: PROJECT, assignedActorId: WORKER_B },
      expectedInstructions: ["serai worker B"]
    },
    {
      name: "limit zero returns an empty queue",
      input: { workspaceId: WS, projectId: PROJECT, assignedActorId: WORKER_A, limit: 0 },
      expectedInstructions: []
    }
  ] as const)("scopes claimable workflow tasks: $name", ({ input, expectedInstructions }) => {
    const tasks = listWorkflowTasksFromDataset(seedScopedQueue(), input);

    expect(tasks.map((task) => task.safeInput?.instructions)).toEqual(expectedInstructions);
  });

  it("defaults to waiting_agent, excludes completed tasks, and supports pull-then-complete", () => {
    const { store, a } = seedTwoWorkers();

    // Default (no status) → waiting_agent only.
    const defaulted = store.listWorkflowTasks({ workspaceId: WS, projectId: PROJECT, assignedActorId: WORKER_A });
    expect(defaulted.map((task) => task.id)).toEqual([a.task.id]);

    store.completeWorkflowTask({ workspaceId: WS, projectId: PROJECT, actorId: WORKER_A, taskId: a.task.id, status: "succeeded", safeResult: { ok: true } });

    // Now invisible under waiting_agent, visible under succeeded.
    expect(store.listWorkflowTasks({ workspaceId: WS, projectId: PROJECT, assignedActorId: WORKER_A })).toHaveLength(0);
    const done = store.listWorkflowTasks({ workspaceId: WS, projectId: PROJECT, assignedActorId: WORKER_A, status: ["succeeded"] });
    expect(done.map((task) => task.id)).toEqual([a.task.id]);
  });

  it("claims a waiting task with a lease token before terminal completion", () => {
    const { store, a } = seedTwoWorkers();

    const claimed = store.claimWorkflowTask({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: WORKER_A,
      taskId: a.task.id,
      leaseSeconds: 60,
      now: "2026-05-20T12:00:00.000Z"
    });

    expect(claimed.task.status).toBe("running");
    expect(claimed.task.claimedByActorId).toBe(WORKER_A);
    expect(claimed.task.claimToken).toBeDefined();
    expect(claimed.task.claimLeaseExpiresAt).toBe("2026-05-20T12:01:00.000Z");
    expect(claimed.task.version).toBe((a.task.version ?? 1) + 1);
    expect(store.listWorkflowTasks({ workspaceId: WS, projectId: PROJECT, assignedActorId: WORKER_A })).toHaveLength(0);

    expect(() =>
      store.completeWorkflowTask({
        workspaceId: WS,
        projectId: PROJECT,
        actorId: WORKER_A,
        taskId: a.task.id,
        safeResult: { ok: true },
        now: "2026-05-20T12:00:30.000Z"
      })
    ).toThrow(/claim token/);

    const completed = store.completeWorkflowTask({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: WORKER_A,
      taskId: a.task.id,
      claimToken: claimed.task.claimToken,
      expectedVersion: claimed.task.version,
      safeResult: { ok: true },
      now: "2026-05-20T12:00:30.000Z"
    });

    expect(completed.task.status).toBe("succeeded");
    expect(completed.task.claimToken).toBeUndefined();
    expect(completed.task.claimLeaseExpiresAt).toBeUndefined();
    expect(completed.task.version).toBe((claimed.task.version ?? 1) + 1);
  });

  // G227: the per-actor boundary may only be dropped DELIBERATELY. An omitted
  // assignedActorId must fail loudly rather than widen the read by accident.
  describe("workspace-wide listing opt-in (G227)", () => {
    it("throws when assignedActorId is omitted without the explicit opt-in", () => {
      const { store } = seedTwoWorkers();
      expect(() => store.listWorkflowTasks({ workspaceId: WS, projectId: PROJECT } as never))
        .toThrow(/requires assignedActorId, or an explicit allAssignedActors: true/);
    });

    it.each([
      { role: "viewer" as const },
      { role: "operator" as const }
    ])("rejects a non-CLI $role actor's allAssignedActors opt-in", ({ role }) => {
      const dataset = createDemoDataset();
      const member = dataset.members.find((candidate) => candidate.userId === "user_reader");
      if (!member) throw new Error("reader member fixture missing");
      member.role = role;
      const { store } = seedTwoWorkers(dataset);

      expect(() => store.listWorkflowTasks({
        workspaceId: WS,
        projectId: PROJECT,
        allAssignedActors: true,
        requestingActorId: "agent_readonly"
      })).toThrow(/requires an owner\/admin actor/);
    });

    it.each([
      { role: "owner" as SeatRole, actorId: "agent_codex" },
      { role: "admin" as SeatRole, actorId: "agent_readonly" }
    ])("accepts a non-CLI $role actor and preserves the workspace-wide union", ({ role, actorId }) => {
      const dataset = createDemoDataset();
      const member = dataset.members.find((candidate) => candidate.userId === "user_reader");
      if (!member) throw new Error("reader member fixture missing");
      member.role = role;
      const { store, a, b } = seedTwoWorkers(dataset);

      const ids = store.listWorkflowTasks({
        workspaceId: WS,
        projectId: PROJECT,
        allAssignedActors: true,
        requestingActorId: actorId
      }).map((task) => task.id);
      expect(ids).toContain(a.task.id);
      expect(ids).toContain(b.task.id);
    });

    it("keeps the per-actor slice narrow when assignedActorId is supplied", () => {
      const { store, a, b } = seedTwoWorkers();
      const ids = store
        .listWorkflowTasks({ workspaceId: WS, projectId: PROJECT, assignedActorId: WORKER_A })
        .map((task) => task.id);
      expect(ids).toEqual([a.task.id]);
      expect(ids).not.toContain(b.task.id);
    });

    it("still honors project scope and the status filter workspace-wide", () => {
      const { store, a } = seedTwoWorkers();
      store.claimWorkflowTask({
        workspaceId: WS,
        projectId: PROJECT,
        actorId: WORKER_A,
        taskId: a.task.id,
        leaseSeconds: 60,
        now: "2026-05-20T12:00:00.000Z"
      });
      const running = store.listWorkflowTasks({
        workspaceId: WS,
        projectId: PROJECT,
        allAssignedActors: true,
        requestingActorId: "agent_codex",
        status: ["running"]
      });
      expect(running.map((task) => task.id)).toEqual([a.task.id]);
    });
  });

  // G226: task-complete stores safeResult through buildSafeEnvelope, which drops
  // `output`/`body`/`raw`. The drop stays, but the stored row must SAY it happened.
  describe("task-complete safeResult redaction marker (G226)", () => {
    function completeWith(safeResult: Record<string, unknown>) {
      const { store, a } = seedTwoWorkers();
      const claimed = store.claimWorkflowTask({
        workspaceId: WS,
        projectId: PROJECT,
        actorId: WORKER_A,
        taskId: a.task.id,
        leaseSeconds: 60,
        now: "2026-05-20T12:00:00.000Z"
      });
      return store.completeWorkflowTask({
        workspaceId: WS,
        projectId: PROJECT,
        actorId: WORKER_A,
        taskId: a.task.id,
        claimToken: claimed.task.claimToken,
        safeResult,
        now: "2026-05-20T12:00:30.000Z"
      });
    }

    it("names the dropped verbatim reachability output instead of shrinking silently", () => {
      const completed = completeWith({
        summary: "reachability rechecked",
        reachability_recheck: [
          { command: "curl -sSI https://app.serai.run", output: "HTTP/2 200" },
          { command: "curl -sSI https://serai.run", output: "HTTP/2 200" }
        ]
      });

      const stored = completed.task.safeResult as Record<string, unknown>;
      expect(stored.reachability_recheck).toEqual([
        { command: "curl -sSI https://app.serai.run" },
        { command: "curl -sSI https://serai.run" }
      ]);
      expect(stored.redactedKeys).toEqual([
        "reachability_recheck[0].output",
        "reachability_recheck[1].output"
      ]);
    });

    it("leaves a fully safe result untouched (no spurious marker)", () => {
      const completed = completeWith({ summary: "done", touchedFiles: ["packages/core/src/war-room.ts"] });
      expect(completed.task.safeResult).toEqual({
        summary: "done",
        touchedFiles: ["packages/core/src/war-room.ts"]
      });
    });

    it("keeps caller-injected marker values out of both the stored task and safe event", () => {
      const store = new InMemoryHubStore(createDemoDataset());
      const run = store.startRun({
        workspaceId: WS,
        projectId: PROJECT,
        actorId: "agent_codex",
        surface: "codex",
        title: "adversarial marker completion"
      });
      const delegated = store.delegateTask({
        workspaceId: WS,
        projectId: PROJECT,
        actorId: "agent_codex",
        surface: "codex",
        runId: run.run.id,
        instructions: "task with adversarial completion marker",
        assignedActorId: WORKER_A
      });
      const claimed = store.claimWorkflowTask({
        workspaceId: WS,
        projectId: PROJECT,
        actorId: WORKER_A,
        taskId: delegated.task.id,
        leaseSeconds: 60,
        now: "2026-05-20T12:00:00.000Z"
      });
      const rawValue = "raw-customer-output-42";
      const completed = store.completeWorkflowTask({
        workspaceId: WS,
        projectId: PROJECT,
        actorId: WORKER_A,
        taskId: delegated.task.id,
        claimToken: claimed.task.claimToken,
        safeResult: { summary: "done", redactedKeys: [rawValue], output: rawValue },
        now: "2026-05-20T12:00:30.000Z"
      });
      const safeEvent = store.snapshot().runEvents.find(
        (event) => event.eventType === "DelegationResult" && event.receiptId === completed.receipt.id
      );

      expect(completed.task.safeResult).toEqual({ summary: "done", redactedKeys: ["output"] });
      expect(safeEvent).toBeDefined();
      expect(JSON.stringify(completed.task)).not.toContain(rawValue);
      expect(JSON.stringify(safeEvent)).not.toContain(rawValue);
    });
  });

  describe("claim-required retry guidance (G225)", () => {
    function claimedTask() {
      const { store, a } = seedTwoWorkers();
      const claimed = store.claimWorkflowTask({
        workspaceId: WS,
        projectId: PROJECT,
        actorId: WORKER_A,
        taskId: a.task.id,
        leaseSeconds: 60,
        now: "2026-05-20T12:00:00.000Z"
      });
      return { store, taskId: a.task.id, claimToken: claimed.task.claimToken! };
    }

    it("shows the task-cancel retry shape when cancel is the failing verb", () => {
      const { store, taskId } = claimedTask();

      let message = "";
      try {
        store.cancelWorkflowTask({
          workspaceId: WS,
          projectId: PROJECT,
          actorId: WORKER_A,
          taskId,
          reason: "lane superseded",
          now: "2026-05-20T12:00:30.000Z"
        });
      } catch (error) {
        message = error instanceof Error ? error.message : String(error);
      }

      expect(message).toContain("terminal writes require the active claim token");
      expect(message).toContain(`hub task-cancel --taskId ${taskId} --claimToken <token> --reason "..." --json`);
      // The completion `--result` payload is the WRONG verb for a cancel failure.
      expect(message).not.toContain("--result");
    });

    it("shows the task-complete retry shape when complete is the failing verb", () => {
      const { store, taskId } = claimedTask();

      let message = "";
      try {
        store.completeWorkflowTask({
          workspaceId: WS,
          projectId: PROJECT,
          actorId: WORKER_A,
          taskId,
          safeResult: { ok: true },
          now: "2026-05-20T12:00:30.000Z"
        });
      } catch (error) {
        message = error instanceof Error ? error.message : String(error);
      }

      expect(message).toContain(`hub task-complete --taskId ${taskId} --claimToken <token> --result `);
      expect(message).not.toContain("hub task-cancel --taskId");
    });

    it("keeps the re-claim recovery hint on both verbs", () => {
      const { store, taskId } = claimedTask();
      const messages: string[] = [];
      for (const run of [
        () => store.cancelWorkflowTask({ workspaceId: WS, projectId: PROJECT, actorId: WORKER_A, taskId, reason: "x", now: "2026-05-20T12:00:30.000Z" }),
        () => store.completeWorkflowTask({ workspaceId: WS, projectId: PROJECT, actorId: WORKER_A, taskId, safeResult: { ok: true }, now: "2026-05-20T12:00:30.000Z" })
      ]) {
        try {
          run();
        } catch (error) {
          messages.push(error instanceof Error ? error.message : String(error));
        }
      }
      expect(messages).toHaveLength(2);
      for (const message of messages) {
        expect(message).toContain(`re-claim with: hub task-claim --taskId ${taskId} --json`);
      }
    });
  });

  it("allows a stale running task to be reclaimed with a fresh claim token", () => {
    const { store, a } = seedTwoWorkers();
    const first = store.claimWorkflowTask({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: WORKER_A,
      taskId: a.task.id,
      leaseSeconds: 10,
      now: "2026-05-20T12:00:00.000Z"
    });

    expect(() =>
      store.claimWorkflowTask({
        workspaceId: WS,
        projectId: PROJECT,
        actorId: WORKER_A,
        taskId: a.task.id,
        leaseSeconds: 10,
        now: "2026-05-20T12:00:05.000Z"
      })
    ).not.toThrow();

    const reclaimed = store.claimWorkflowTask({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: WORKER_A,
      taskId: a.task.id,
      leaseSeconds: 10,
      now: "2026-05-20T12:00:11.000Z"
    });

    expect(reclaimed.task.claimToken).toBeDefined();
    expect(reclaimed.task.claimToken).not.toBe(first.task.claimToken);
    expect(() =>
      store.completeWorkflowTask({
        workspaceId: WS,
        projectId: PROJECT,
        actorId: WORKER_A,
        taskId: a.task.id,
        claimToken: first.task.claimToken,
        expectedVersion: first.task.version,
        now: "2026-05-20T12:00:12.000Z"
      })
    ).toThrow(/version mismatch|claim token/);
  });

  it("routes task claims through an atomic implementation when the store provides one", async () => {
    const { store, a } = seedTwoWorkers();
    let atomicCalls = 0;
    const atomicStore = Object.assign(store, {
      claimWorkflowTaskAtomic: async (input: Parameters<InMemoryHubStore["claimWorkflowTask"]>[0]) => {
        atomicCalls += 1;
        return store.claimWorkflowTask(input);
      }
    });

    const claimed = await claimWorkflowTaskViaStore(atomicStore, {
      workspaceId: WS,
      projectId: PROJECT,
      actorId: WORKER_A,
      taskId: a.task.id,
      now: "2026-05-20T12:00:00.000Z"
    });

    expect(atomicCalls).toBe(1);
    expect(claimed.task.status).toBe("running");
    expect(claimed.task.claimedByActorId).toBe(WORKER_A);
  });

  it("honours the limit and sorts by createdAt ascending", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    for (let index = 0; index < 5; index += 1) {
      store.delegateTask({
        workspaceId: WS,
        projectId: PROJECT,
        actorId: "agent_codex",
        surface: "codex",
        instructions: `task ${index}`,
        assignedActorId: WORKER_A,
        now: `2026-05-20T12:0${index}:00.000Z`
      });
    }
    const limited = store.listWorkflowTasks({ workspaceId: WS, projectId: PROJECT, assignedActorId: WORKER_A, limit: 3 });
    expect(limited).toHaveLength(3);
    const createdAts = limited.map((task) => task.createdAt);
    expect([...createdAts]).toEqual([...createdAts].sort());
  });

  it("uses task id as a stable tie-breaker when createdAt timestamps match", () => {
    const seeded = new InMemoryHubStore(createDemoDataset());
    const ids = ["task_z", "task_a", "task_m"];
    const tasks = ids.map((id) => ({
      ...seeded.delegateTask({
        workspaceId: WS,
        projectId: PROJECT,
        actorId: "agent_codex",
        surface: "codex",
        instructions: `claimable ${id}`,
        assignedActorId: WORKER_A,
        now: "2026-05-20T12:00:00.000Z"
      }).task,
      id
    }));
    const firstDataset = { ...createDemoDataset(), workflowTasks: tasks };
    const secondDataset = { ...createDemoDataset(), workflowTasks: [tasks[2]!, tasks[0]!, tasks[1]!] };

    const first = listWorkflowTasksFromDataset(firstDataset, { workspaceId: WS, projectId: PROJECT, assignedActorId: WORKER_A }).map((task) => task.id);
    const second = listWorkflowTasksFromDataset(secondDataset, { workspaceId: WS, projectId: PROJECT, assignedActorId: WORKER_A }).map((task) => task.id);

    expect(first).toEqual(["task_a", "task_m", "task_z"]);
    expect(second).toEqual(first);
  });
});

describe("delegation run settlement and reaping", () => {
  function markBatchUndeclared(store: InMemoryHubStore, runId: string) {
    const run = store.snapshot().runs.find((item) => item.id === runId)!;
    const safeSummary = { ...(run.safeSummary ?? {}) };
    delete safeSummary.joinPolicy;
    delete safeSummary.fanOutJoinPolicies;
    store.appendRun({ ...run, safeSummary });
  }

  it.each(["single", "fanout"] as const)("settles %s work for an unseated assignee when no question is due", (kind) => {
    const store = new InMemoryHubStore(createDemoDataset());
    const worker = "agent_unseated_assignee";
    const now = "2026-06-10T12:00:00.000Z";
    const delegated = kind === "single"
      ? store.delegateTask({ ...scope, instructions: "finish assigned work", assignedActorId: worker, now })
      : store.delegateBatch({
        ...scope,
        joinPolicy: "all",
        items: [{ instructions: "finish assigned work", assignedActorId: worker }],
        now
      }).items[0]!;

    const completed = store.completeWorkflowTask({
      ...scope,
      actorId: worker,
      taskId: delegated.task.id,
      safeResult: { done: true },
      now
    });

    expect(completed.task.status).toBe("succeeded");
    expect(store.snapshot().runs.find((run) => run.id === delegated.task.runId)?.status).toBe("succeeded");
    expect(store.snapshot().receipts.filter((receipt) => receipt.toolName === "hub_answer_delegation")).toHaveLength(0);
  });

  it.each(["single", "fanout"] as const)("sweeps global questions when %s work settles through project scope", (kind) => {
    const store = new InMemoryHubStore(createDemoDataset());
    const now = "2026-06-10T12:00:00.000Z";
    const globalScope = { ...scope, projectId: undefined };
    const delegated = kind === "single"
      ? store.delegateTask({ ...globalScope, instructions: "finish global work", assignedActorId: scope.actorId, now })
      : store.delegateBatch({
        ...globalScope,
        joinPolicy: "all",
        items: [{ instructions: "finish global work", assignedActorId: scope.actorId }],
        now
      }).items[0]!;
    const asked = store.askDelegationQuestion({
      ...globalScope,
      taskId: delegated.task.id,
      body: "Proceed with the global fallback?",
      proposedDefault: "yes",
      ttlMinutes: 5,
      now
    });

    store.completeWorkflowTask({
      ...scope,
      taskId: delegated.task.id,
      safeResult: { done: true },
      now: "2026-06-10T12:06:00.000Z"
    });

    const message = store.snapshot().delegationMessages.find((item) => item.id === asked.message.id);
    expect(store.snapshot().runs.find((run) => run.id === delegated.task.runId)?.status).toBe("succeeded");
    expect(message).toMatchObject({ status: "expired", resolution: "expired-with-default", answer: "yes" });
    expect(store.snapshot().receipts.find((receipt) => receipt.id === message?.resolutionReceiptId)).toMatchObject({
      actorId: scope.actorId,
      metadata: { sweptBy: "janitor" }
    });
  });

  it("settles a parent run when its only delegated task succeeds", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const delegated = store.delegateTask({
      ...scope,
      instructions: "settle the parent run",
      assignedActorId: "agent_codex",
      assignedSurface: "codex"
    });

    const completed = store.completeWorkflowTask({
      ...scope,
      taskId: delegated.task.id,
      safeResult: { done: true }
    });

    const run = store.snapshot().runs.find((item) => item.id === delegated.run.id);
    expect(completed.task.status).toBe("succeeded");
    expect(run?.status).toBe("succeeded");
    expect(store.snapshot().runEvents).toContainEqual(expect.objectContaining({
      runId: delegated.run.id,
      eventType: "RunFinished",
      receiptId: completed.receipt.id
    }));
  });

  it("sweeps expired pending questions when the delegated run reaches terminal status", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const delegated = store.delegateTask({
      ...scope,
      instructions: "settle with stale question cleanup",
      assignedActorId: "agent_codex",
      assignedSurface: "codex",
      now: "2026-06-10T12:00:00.000Z"
    });
    const asked = store.askDelegationQuestion({
      ...scope,
      taskId: delegated.task.id,
      body: "Proceed with the fallback?",
      proposedDefault: "yes",
      ttlMinutes: 5,
      now: "2026-06-10T12:00:00.000Z"
    });

    store.completeWorkflowTask({
      ...scope,
      taskId: delegated.task.id,
      safeResult: { done: true },
      now: "2026-06-10T12:06:00.000Z"
    });

    const message = store.snapshot().delegationMessages.find((item) => item.id === asked.message.id);
    expect(store.snapshot().runs.find((item) => item.id === delegated.run.id)?.status).toBe("succeeded");
    expect(message).toMatchObject({
      status: "expired",
      resolution: "expired-with-default",
      answer: "yes"
    });
    expect(store.snapshot().receipts.find((item) => item.id === message?.resolutionReceiptId)?.metadata).toMatchObject({
      sweptBy: "janitor"
    });
  });

  it("keeps an undeclared legacy fan-out parent running after every child settles so join can audit the merge", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const batch = store.delegateBatch({
      ...scope,
      items: [
        { instructions: "child ok", assignedActorId: "agent_a" },
        { instructions: "child failed", assignedActorId: "agent_b" }
      ]
    });
    markBatchUndeclared(store, batch.parentRun.id);

    store.completeWorkflowTask({
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      actorId: "agent_a",
      taskId: batch.items[0]!.task.id,
      safeResult: { done: true }
    });
    expect(store.snapshot().runs.find((item) => item.id === batch.parentRun.id)?.status).toBe("running");

    store.completeWorkflowTask({
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      actorId: "agent_b",
      taskId: batch.items[1]!.task.id,
      status: "failed",
      error: "test failure"
    });

    expect(store.snapshot().runs.find((item) => item.id === batch.parentRun.id)?.status).toBe("running");
    expect(store.snapshot().runEvents.some((event) => event.runId === batch.parentRun.id && event.eventType === "RunFailed")).toBe(false);

    const joined = store.joinFanout({
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      actorId: scope.actorId,
      runId: batch.parentRun.id,
      fanOutGroupId: batch.fanOutGroupId,
      joinPolicy: "all"
    });
    expect(joined.children.map((child) => child.status).sort()).toEqual(["failed", "succeeded"]);
  });

  it("age-gated reap settles an abandoned all-succeeded fan-out batch as succeeded, not cancelled", () => {
    // Live repro 2026-07-03 (hub hygiene audit): two all-succeeded fan-out batch runs sat
    // stuck open ~19h. The immediate settle path deliberately holds fan-out parents for
    // join (test above); the ONLY closer left is the olderThanHours branch, which used to
    // hard-code "cancelled" — mislabeling succeeded work as scrapped. The age branch now
    // derives the run status from the terminal tasks (joinPolicy stays unevaluated).
    const store = new InMemoryHubStore(createDemoDataset());
    const batch = store.delegateBatch({
      ...scope,
      items: [
        { instructions: "child one", assignedActorId: "agent_a" },
        { instructions: "child two", assignedActorId: "agent_b" }
      ]
    });
    markBatchUndeclared(store, batch.parentRun.id);
    for (const [index, item] of batch.items.entries()) {
      store.completeWorkflowTask({
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        actorId: index === 0 ? "agent_a" : "agent_b",
        taskId: item.task.id,
        safeResult: { done: true }
      });
    }

    // Without an age bound the fan-out parent stays open for join — the hold is intact.
    const held = reapWorkflowRunsOnStore(store, { ...scope });
    expect(held.ids).not.toContain(batch.parentRun.id);
    expect(store.snapshot().runs.find((run) => run.id === batch.parentRun.id)?.status).toBe("running");

    const parent = store.snapshot().runs.find((run) => run.id === batch.parentRun.id)!;
    const staleNow = new Date(Date.parse(parent.updatedAt ?? parent.startedAt) + 73 * 3_600_000).toISOString();
    const reaped = reapWorkflowRunsOnStore(store, { ...scope, olderThanHours: 72, now: staleNow });
    expect(reaped.ids).toContain(batch.parentRun.id);
    expect(reaped.settlements).toContainEqual(
      expect.objectContaining({ run: expect.objectContaining({ id: batch.parentRun.id, status: "succeeded" }) })
    );
    expect(store.snapshot().runs.find((run) => run.id === batch.parentRun.id)?.status).toBe("succeeded");
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, -1])(
    "rejects an invalid run reaping age threshold (%s) before touching stored runs",
    (olderThanHours) => {
      const store = new InMemoryHubStore(createDemoDataset());
      const before = store.snapshot().runs.map(({ id, status }) => ({ id, status }));

      expect(() => reapWorkflowRunsOnStore(store, { ...scope, olderThanHours })).toThrow(
        "runs reap requires olderThanHours to be a finite non-negative number when provided."
      );
      expect(store.snapshot().runs.map(({ id, status }) => ({ id, status }))).toEqual(before);
    }
  );

  it("age-gated reap settles an aged fan-out batch with a failed child as failed", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const batch = store.delegateBatch({
      ...scope,
      items: [
        { instructions: "child ok", assignedActorId: "agent_a" },
        { instructions: "child broken", assignedActorId: "agent_b" }
      ]
    });
    markBatchUndeclared(store, batch.parentRun.id);
    store.completeWorkflowTask({
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      actorId: "agent_a",
      taskId: batch.items[0]!.task.id,
      safeResult: { done: true }
    });
    store.completeWorkflowTask({
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      actorId: "agent_b",
      taskId: batch.items[1]!.task.id,
      status: "failed",
      error: "test failure"
    });

    const parent = store.snapshot().runs.find((run) => run.id === batch.parentRun.id)!;
    const staleNow = new Date(Date.parse(parent.updatedAt ?? parent.startedAt) + 73 * 3_600_000).toISOString();
    const reaped = reapWorkflowRunsOnStore(store, { ...scope, olderThanHours: 72, now: staleNow });
    expect(reaped.settlements).toContainEqual(
      expect.objectContaining({ run: expect.objectContaining({ id: batch.parentRun.id, status: "failed" }) })
    );
  });

  it("holds terminal derived status through the 72-hour grace boundary, then settles it", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const delegated = store.delegateTask({
      ...scope,
      instructions: "terminal task whose run projection lagged",
      assignedActorId: "agent_codex",
      assignedSurface: "codex"
    });
    store.completeWorkflowTask({
      ...scope,
      taskId: delegated.task.id,
      safeResult: { done: true }
    });
    const settled = store.snapshot();
    const task = settled.workflowTasks.find((item) => item.id === delegated.task.id)!;
    const run = settled.runs.find((item) => item.id === delegated.run.id)!;
    store.appendRun({ ...run, status: "running", finishedAt: undefined });
    const lastActivityMs = Math.max(
      Date.parse(run.updatedAt ?? run.startedAt),
      Date.parse(task.updatedAt ?? task.startedAt ?? task.createdAt)
    );

    const insideGrace = reapWorkflowRunsOnStore(store, {
      ...scope,
      olderThanHours: 72,
      dryRun: true,
      now: new Date(lastActivityMs + 71 * 3_600_000).toISOString()
    });
    expect(insideGrace.ids).not.toContain(run.id);
    expect(insideGrace.held).toBeGreaterThan(0);

    const atBoundary = reapWorkflowRunsOnStore(store, {
      ...scope,
      olderThanHours: 72,
      dryRun: true,
      now: new Date(lastActivityMs + 72 * 3_600_000).toISOString()
    });
    expect(atBoundary.ids).toContain(run.id);
    expect(atBoundary.candidates).toContainEqual(expect.objectContaining({
      runId: run.id,
      status: "succeeded"
    }));
    expect(atBoundary.oldestCandidateAgeHours).toBeGreaterThanOrEqual(72);

    const applied = reapWorkflowRunsOnStore(store, {
      ...scope,
      olderThanHours: 72,
      now: new Date(lastActivityMs + 72 * 3_600_000).toISOString()
    });
    expect(applied.ids).toContain(run.id);
    expect(store.snapshot().runs.find((item) => item.id === run.id)?.status).toBe("succeeded");
  });

  it("dry-runs and applies stale run reaping without touching live-task runs", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const zombie = store.delegateTask({
      ...scope,
      instructions: "pre-fix zombie",
      assignedActorId: "agent_codex",
      assignedSurface: "codex"
    });
    const live = store.delegateTask({
      ...scope,
      instructions: "still live",
      assignedActorId: "agent_codex",
      assignedSurface: "codex"
    });
    store.completeWorkflowTask({
      ...scope,
      taskId: zombie.task.id,
      safeResult: { done: true }
    });
    const settledZombie = store.snapshot().runs.find((item) => item.id === zombie.run.id)!;
    store.appendRun({ ...settledZombie, status: "running", finishedAt: undefined, updatedAt: settledZombie.updatedAt });

    const dryRun = reapWorkflowRunsOnStore(store, { ...scope, dryRun: true });
    expect(dryRun.ids).toContain(zombie.run.id);
    expect(dryRun.ids).not.toContain(live.run.id);
    expect(store.snapshot().runs.find((item) => item.id === zombie.run.id)?.status).toBe("running");

    const applied = reapWorkflowRunsOnStore(store, { ...scope });
    expect(applied.reaped).toBe(1);
    expect(store.snapshot().runs.find((item) => item.id === zombie.run.id)?.status).toBe("succeeded");
    expect(store.snapshot().runs.find((item) => item.id === live.run.id)?.status).toBe("running");
  });

  it("settles a run whose prior events fall outside the hydration window without reusing a sequence", () => {
    // Live repro 2026-06-12: Supabase hydration windows run_events to the most recent
    // 2000 workspace-wide, so an old run's events can be absent from the snapshot while
    // the run row's lastSequence is advanced. Settlement must floor on lastSequence or
    // it re-issues sequence 1 and violates run_events_sequence_unique.
    const seeded = new InMemoryHubStore(createDemoDataset());
    const delegated = seeded.delegateTask({
      ...scope,
      instructions: "settle with windowed-out events",
      assignedActorId: "agent_codex",
      assignedSurface: "codex"
    });
    const fullDataset = seeded.snapshot();
    const priorRun = fullDataset.runs.find((item) => item.id === delegated.run.id)!;
    expect(priorRun.lastSequence).toBeGreaterThan(0);

    const windowed = new InMemoryHubStore({
      ...fullDataset,
      runEvents: fullDataset.runEvents.filter((event) => event.runId !== delegated.run.id)
    });
    windowed.completeWorkflowTask({
      ...scope,
      taskId: delegated.task.id,
      safeResult: { done: true }
    });

    const appended = windowed.snapshot().runEvents
      .filter((event) => event.runId === delegated.run.id)
      .map((event) => event.sequence)
      .sort((left, right) => left - right);
    expect(appended.length).toBeGreaterThan(0);
    expect(appended[0]!).toBe(priorRun.lastSequence + 1);
    expect(new Set(appended).size).toBe(appended.length);
    expect(windowed.snapshot().runs.find((item) => item.id === delegated.run.id)?.status).toBe("succeeded");
  });
});

describe("workflow task approval lifetime", () => {
  const NOW = "2026-09-21T08:00:00.000Z";
  const NOW_MS = Date.parse(NOW);

  function gatedTask() {
    const store = new InMemoryHubStore(createDemoDataset());
    const created = store.createWorkflowTask({
      ...scope,
      kind: "manual",
      title: "Needs a human first",
      requiresApproval: true,
      approvalReason: "exercise the task approval lifetime"
    });
    return { store, created };
  }

  it("gives the approval a wait deadline and the gate grant marker, keeping the task metadata", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date(NOW));
      const { created } = gatedTask();
      const approval = created.approval!;
      const waitMinutes = knobNumber("approvals.gateRequestTtlMinutes");

      // Before this, the request had no expiresAt: the janitor sweep could never select it.
      expect(approval.expiresAt).toBe(new Date(NOW_MS + waitMinutes * 60_000).toISOString());
      expect(approval.metadata).toMatchObject({
        workflowTaskKind: "manual",
        lifetime: { kind: "gate", grantTtlMinutes: knobNumber("approvals.gateGrantTtlMinutes") }
      });
      expect(created.task.status).toBe("waiting_approval");
    } finally {
      vi.useRealTimers();
    }
  });

  it("is swept at the wait deadline and not one millisecond earlier", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date(NOW));
      const { store, created } = gatedTask();
      const deadlineMs = Date.parse(created.approval!.expiresAt!);
      const candidatesAt = (ms: number) =>
        expiredApprovalCandidatesFromDataset(store.snapshot(), {
          workspaceId: scope.workspaceId,
          projectId: scope.projectId,
          actorId: scope.actorId,
          now: new Date(ms)
        }).map((item) => item.id);

      expect(candidatesAt(deadlineMs - 1)).not.toContain(created.approval!.id);
      expect(candidatesAt(deadlineMs)).toContain(created.approval!.id);
    } finally {
      vi.useRealTimers();
    }
  });

  it("bounds a granted task approval by the earlier of decision + grant and the wait deadline", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date(NOW));
      const { store, created } = gatedTask();
      const grantMs = knobNumber("approvals.gateGrantTtlMinutes") * 60_000;

      vi.setSystemTime(new Date(NOW_MS + 60 * 60 * 60_000));
      store.decideApproval({
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        actorId: scope.actorId,
        approvalId: created.approval!.id,
        decision: "approved",
        decidedBy: "user_avenox",
        reason: "approved on Monday",
        ownerOverride: true
      });
      const decided = store.snapshot().approvals.find((item) => item.id === created.approval!.id)!;
      const decidedMs = Date.parse(decided.decidedAt!);

      expect(approvalLifetimeState(decided, decidedMs + grantMs - 1)).toMatchObject({ kind: "grant", expired: false });
      expect(approvalLifetimeState(decided, decidedMs + grantMs)).toMatchObject({ kind: "grant", expired: true });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("repaired creation receipt risk level (w7-task-risk)", () => {
  const RISKS = ["read", "write", "external", "destructive"] as const;
  type Risk = (typeof RISKS)[number];
  const repairNow = "2026-05-25T09:00:00.000Z";

  // One in-scope catalog row per risk level, cloned from the first in-scope demo tool so only
  // the registered risk differs and no fixture id is pinned.
  function datasetWithOneToolPerRisk() {
    const dataset = createDemoDataset();
    const template = dataset.tools.find(
      (tool) => tool.workspaceId === scope.workspaceId && (!tool.projectId || tool.projectId === scope.projectId)
    );
    if (!template) throw new Error("demo catalog has no tool in the workflow scope");
    const names = {} as Record<Risk, string>;
    for (const risk of RISKS) {
      names[risk] = `repair_risk_probe.${risk}_target`;
      dataset.tools.push({ ...template, id: `tool_repair_risk_probe_${risk}`, name: names[risk], riskLevel: risk });
    }
    return { dataset, template, names };
  }

  // Delegates at the target, then drops the creation receipt the way a failed deferred flush
  // leaves the row: the task keeps its receiptId pointer, the receipt itself is gone.
  function delegateThenLoseCreationReceipt(store: InMemoryHubStore, targetToolName: string | undefined) {
    const delegated = store.delegateTask({
      ...scope,
      instructions: `repair risk probe for ${targetToolName ?? "no target"}`,
      assignedActorId: "agent_worker",
      assignedSurface: "codex",
      targetToolName,
      now: repairNow
    });
    const original = delegated.receipt;
    const receipts = store.snapshot().receipts;
    receipts.splice(receipts.findIndex((receipt) => receipt.id === delegated.task.receiptId), 1);
    const task = store.snapshot().workflowTasks.find((item) => item.id === delegated.task.id)!;
    return { task, original };
  }

  it.each([
    { target: "read" as const, expected: "write" },
    { target: "write" as const, expected: "write" },
    { target: "external" as const, expected: "external" },
    { target: "destructive" as const, expected: "destructive" }
  ])("rebuilds the receipt as $expected for a target registered $target, matching the original", ({ target, expected }) => {
    const { dataset, names } = datasetWithOneToolPerRisk();
    const store = new InMemoryHubStore(dataset);
    const { task, original } = delegateThenLoseCreationReceipt(store, names[target]);
    expect(original.riskLevel).toBe(expected);

    const repaired = repairWorkflowTaskCreationReceipt(store, task);

    expect(repaired.id).toBe(task.receiptId);
    expect(repaired.toolName).toBe("hub_create_workflow_task");
    expect(repaired.metadata).toMatchObject({ creationReceiptRepair: true, targetToolName: names[target] });
    expect(repaired.riskLevel).toBe(expected);
    expect(store.snapshot().receipts.find((receipt) => receipt.id === task.receiptId)?.riskLevel).toBe(expected);
  });

  it("rebuilds the same risk through the idempotent delegate retry that triggers the repair", () => {
    const { dataset, names } = datasetWithOneToolPerRisk();
    const store = new InMemoryHubStore(dataset);
    const input = {
      ...scope,
      instructions: "repair risk probe via retry",
      assignedActorId: "agent_worker",
      assignedSurface: "codex" as const,
      targetToolName: names.destructive,
      idempotencyKey: "repair-risk-probe-retry",
      now: repairNow
    };
    const first = store.delegateTask(input);
    expect(first.receipt.riskLevel).toBe("destructive");
    const receipts = store.snapshot().receipts;
    receipts.splice(receipts.findIndex((receipt) => receipt.id === first.task.receiptId), 1);

    const retried = store.delegateTask(input);

    expect(retried.receipt.id).toBe(first.task.receiptId);
    expect(retried.receipt.metadata).toMatchObject({ creationReceiptRepair: true });
    expect(retried.receipt.riskLevel).toBe("destructive");
  });

  it("takes the highest registered risk when a read row shadows the destructive row of the same name", () => {
    const { dataset, template, names } = datasetWithOneToolPerRisk();
    // Listed BEFORE the destructive row, so a first-match lookup would return read.
    dataset.tools.unshift({ ...template, id: "tool_repair_risk_probe_shadow", name: names.destructive, riskLevel: "read" });
    const store = new InMemoryHubStore(dataset);
    const { task } = delegateThenLoseCreationReceipt(store, names.destructive);

    expect(repairWorkflowTaskCreationReceipt(store, task).riskLevel).toBe("destructive");
  });

  it("ignores a same-named tool registered in another workspace or another project", () => {
    const { dataset, template } = datasetWithOneToolPerRisk();
    const name = "repair_risk_probe.foreign_only";
    dataset.tools.push(
      { ...template, id: "tool_repair_risk_probe_other_ws", workspaceId: "ws_other", name, riskLevel: "destructive" },
      { ...template, id: "tool_repair_risk_probe_other_project", scope: "project", projectId: "proj_other", name, riskLevel: "destructive" }
    );
    const store = new InMemoryHubStore(dataset);
    const { task } = delegateThenLoseCreationReceipt(store, name);

    expect(repairWorkflowTaskCreationReceipt(store, task).riskLevel).toBe("write");
  });

  it("keeps write for a target the catalog does not register and read for an untargeted delegation", () => {
    const { dataset } = datasetWithOneToolPerRisk();
    const store = new InMemoryHubStore(dataset);
    const unregistered = delegateThenLoseCreationReceipt(store, "repair_risk_probe.never_registered");
    const untargeted = delegateThenLoseCreationReceipt(store, undefined);

    expect(repairWorkflowTaskCreationReceipt(store, unregistered.task).riskLevel).toBe("write");
    expect(untargeted.original.riskLevel).toBe("read");
    expect(repairWorkflowTaskCreationReceipt(store, untargeted.task).riskLevel).toBe("read");
  });

  it("returns the surviving receipt untouched instead of re-deriving its risk", () => {
    const { dataset, names } = datasetWithOneToolPerRisk();
    const store = new InMemoryHubStore(dataset);
    const delegated = store.delegateTask({
      ...scope,
      instructions: "repair risk probe with intact receipt",
      assignedActorId: "agent_worker",
      assignedSurface: "codex",
      targetToolName: names.external,
      now: repairNow
    });
    const before = store.snapshot().receipts.length;

    const receipt = repairWorkflowTaskCreationReceipt(store, delegated.task);

    expect(receipt.id).toBe(delegated.receipt.id);
    expect(receipt.metadata?.creationReceiptRepair).toBeUndefined();
    expect(store.snapshot().receipts).toHaveLength(before);
  });
});

describe("createWorkflowTask target risk is raise-only against the catalog (w8-task-risk-live)", () => {
  const NAME = "task_risk_probe.shared_name";
  const now = "2026-05-25T09:00:00.000Z";

  function template() {
    const tool = createDemoDataset().tools.find(
      (item) => item.workspaceId === scope.workspaceId && (!item.projectId || item.projectId === scope.projectId)
    );
    if (!tool) throw new Error("demo catalog has no tool in the workflow scope");
    return tool;
  }

  // A project row and a global row of one name, in the listed order.
  function storeWithRows(rows: Array<{ where: "project" | "global"; riskLevel: "read" | "write" | "external" | "destructive"; requiresApproval: boolean }>) {
    const dataset = createDemoDataset();
    const base = template();
    dataset.tools.unshift(
      ...rows.map((row, index) => ({
        ...base,
        id: `tool_task_risk_probe_${index}_${row.where}`,
        name: NAME,
        riskLevel: row.riskLevel,
        requiresApproval: row.requiresApproval,
        scope: row.where,
        projectId: row.where === "project" ? scope.projectId : undefined
      }))
    );
    return new InMemoryHubStore(dataset);
  }

  const readProjectRow = { where: "project" as const, riskLevel: "read" as const, requiresApproval: false };
  const destructiveGlobalRow = { where: "global" as const, riskLevel: "destructive" as const, requiresApproval: true };

  function create(store: InMemoryHubStore, overrides: Record<string, unknown> = {}) {
    return store.createWorkflowTask({
      ...scope,
      kind: "delegation",
      title: "task risk probe",
      targetToolName: NAME,
      now,
      ...overrides
    });
  }

  it.each([
    { order: "read project row first", rows: [readProjectRow, destructiveGlobalRow] },
    { order: "destructive global row first", rows: [destructiveGlobalRow, readProjectRow] }
  ])("stamps destructive on the creation receipt with the $order", ({ rows }) => {
    const result = create(storeWithRows(rows));

    expect(result.receipt.toolName).toBe("hub_create_workflow_task");
    expect(result.receipt.riskLevel).toBe("destructive");
  });

  it.each([
    { explicit: "read" as const, registered: "destructive" as const, expected: "destructive" },
    { explicit: "write" as const, registered: "external" as const, expected: "external" },
    { explicit: "external" as const, registered: "write" as const, expected: "external" },
    { explicit: "destructive" as const, registered: "read" as const, expected: "destructive" },
    { explicit: "write" as const, registered: "write" as const, expected: "write" }
  ])("an explicit $explicit against a tool registered $registered records $expected", ({ explicit, registered, expected }) => {
    const store = storeWithRows([{ where: "project", riskLevel: registered, requiresApproval: false }]);

    expect(create(store, { riskLevel: explicit, requiresApproval: false }).receipt.riskLevel).toBe(expected);
  });

  it("an explicit lower risk cannot lower the approval request shown to the approver", () => {
    const store = storeWithRows([readProjectRow, destructiveGlobalRow]);

    const result = create(store, { riskLevel: "write", requiresApproval: true });

    expect(result.task.status).toBe("waiting_approval");
    expect(result.approval?.riskLevel).toBe("destructive");
    expect(result.receipt.riskLevel).toBe("destructive");
  });

  it("does not raise for a same-named row in another workspace or another project", () => {
    const dataset = createDemoDataset();
    const base = template();
    dataset.tools.unshift(
      { ...base, id: "tool_task_risk_probe_other_ws", workspaceId: "ws_other", name: NAME, riskLevel: "destructive" },
      { ...base, id: "tool_task_risk_probe_other_project", scope: "project", projectId: "proj_other", name: NAME, riskLevel: "destructive" }
    );
    const store = new InMemoryHubStore(dataset);

    expect(create(store, { riskLevel: "read" }).receipt.riskLevel).toBe("read");
    expect(create(store).receipt.riskLevel).toBe("write");
  });

  it("keeps the caller's risk for a name the catalog does not carry and for an untargeted task", () => {
    const store = new InMemoryHubStore(createDemoDataset());

    expect(create(store, { targetToolName: "task_risk_probe.never_registered", riskLevel: "read" }).receipt.riskLevel).toBe("read");
    expect(create(store, { targetToolName: undefined, riskLevel: "read" }).receipt.riskLevel).toBe("read");
  });

  it("an explicit requiresApproval:false still yields a claimable task, now with the registered risk", () => {
    const store = storeWithRows([readProjectRow, destructiveGlobalRow]);

    const result = create(store, { requiresApproval: false, riskLevel: "write", assignedActorId: scope.actorId });

    expect(result.task.status).toBe("waiting_agent");
    expect(result.approval).toBeUndefined();
    expect(result.receipt.status).toBe("planned");
    expect(result.receipt.riskLevel).toBe("destructive");
    expect(store.claimWorkflowTask({ ...scope, taskId: result.task.id, now }).task.status).toBe("running");
  });

  // TODO(w8-task-risk-live): the approval DEFAULT still reads the first in-scope row, so it is
  // order-dependent. Deliberately not changed here: delegateTask forwards an omitted
  // requiresApproval, so "any row requires it" would newly park a delegation in waiting_approval,
  // and an approved task never becomes claimable again (JEVFIX-FU2 / JEVFIX2-FU1). These two rows
  // pin today's behaviour so the gap is visible and the change is deliberate when it lands.
  it("approval default is still decided by the first in-scope row (pinned, not desired)", () => {
    const readFirst = create(storeWithRows([readProjectRow, destructiveGlobalRow]));
    const destructiveFirst = create(storeWithRows([destructiveGlobalRow, readProjectRow]));

    expect(readFirst.task.status).toBe("waiting_agent");
    expect(readFirst.approval).toBeUndefined();
    expect(destructiveFirst.task.status).toBe("waiting_approval");
    expect(destructiveFirst.approval?.riskLevel).toBe("destructive");
  });
  it.todo("approval default is required when ANY in-scope row of the target name requires it (after JEVFIX-FU2)");
});

// A recipe-target scheduled run has no target tool: its live creation receipt carries the risk of
// the recipe run's approval. A rebuilt receipt reads that same approval instead of a flat `read`.
describe("repaired creation receipt of a recipe-target scheduled run (w9-core-scope-leftovers)", () => {
  const dueAt = "2026-05-25T09:00:00.000Z";

  function fireRecipeSchedule(store: InMemoryHubStore, approvalPolicy: RecipeManifest["approvalPolicy"], title: string) {
    const imported = store.importRecipe({ ...scope, manifest: recipeManifest({ title, approvalPolicy }), publish: true });
    const schedule = store.createWorkflowSchedule({
      ...scope,
      name: `Scheduled ${title}`,
      targetKind: "recipe",
      targetRecipeId: imported.recipe.id,
      nextRunAt: dueAt
    }).schedule;
    const fired = store.runWorkflowScheduleNow({ ...scope, scheduleId: schedule.id, dueAt, now: dueAt });
    const live = store.snapshot().receipts.find((receipt) => receipt.id === fired.task!.receiptId)!;
    return { fired, live };
  }

  function loseCreationReceipt(store: InMemoryHubStore, taskId: string) {
    const task = store.snapshot().workflowTasks.find((item) => item.id === taskId)!;
    const receipts = store.snapshot().receipts;
    receipts.splice(receipts.findIndex((receipt) => receipt.id === task.receiptId), 1);
    return task;
  }

  it.each(["write", "external", "destructive"] as const)("rebuilds %s, the risk of the recipe approval the live receipt recorded", (riskLevel) => {
    const store = new InMemoryHubStore(createDemoDataset());
    const { fired, live } = fireRecipeSchedule(store, { mode: "always", riskLevel, reason: "probe" }, `Approval ${riskLevel} recipe`);
    expect(fired.recipeRun?.approval?.riskLevel).toBe(riskLevel);
    expect(fired.task?.approvalId).toBe(fired.recipeRun?.approval?.id);
    expect(fired.task?.targetToolName).toBeUndefined();
    expect(live.riskLevel).toBe(riskLevel);
    const statusBefore = fired.task!.status;
    const task = loseCreationReceipt(store, fired.task!.id);

    const repaired = repairWorkflowTaskCreationReceipt(store, task);

    expect(repaired.id).toBe(live.id);
    expect(repaired.metadata).toMatchObject({ creationReceiptRepair: true, kind: "scheduled-run" });
    expect(repaired.riskLevel).toBe(live.riskLevel);
    expect(repaired.status).toBe("blocked");
    // The repair writes a receipt only: the task row keeps its status and approval.
    expect(store.snapshot().workflowTasks.find((item) => item.id === task.id)).toMatchObject({ status: statusBefore, approvalId: task.approvalId });
  });

  it("keeps read for a recipe run that needed no approval", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const approvalsBefore = store.snapshot().approvals.length;
    const { fired, live } = fireRecipeSchedule(store, { mode: "inherit" }, "No approval recipe");
    expect(fired.recipeRun?.approval).toBeUndefined();
    expect(fired.task?.approvalId).toBeUndefined();
    expect(live.riskLevel).toBe("read");
    const task = loseCreationReceipt(store, fired.task!.id);

    const repaired = repairWorkflowTaskCreationReceipt(store, task);

    expect(repaired.riskLevel).toBe("read");
    expect(repaired.status).toBe("planned");
    expect(store.snapshot().approvals).toHaveLength(approvalsBefore);
    expect(store.snapshot().workflowTasks.find((item) => item.id === task.id)?.status).toBe(fired.task!.status);
  });

  it("never guesses: an approval the snapshot does not hold leaves today's read", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const { fired } = fireRecipeSchedule(store, { mode: "always", riskLevel: "destructive" }, "Windowed approval recipe");
    const task = loseCreationReceipt(store, fired.task!.id);
    const approvals = store.snapshot().approvals;
    approvals.splice(approvals.findIndex((approval) => approval.id === task.approvalId), 1);

    expect(repairWorkflowTaskCreationReceipt(store, task).riskLevel).toBe("read");
  });

  it("ignores an approval of another workspace or another project that carries the same id", () => {
    for (const foreign of [{ workspaceId: "ws_other" }, { projectId: "proj_avenoxos" }]) {
      const store = new InMemoryHubStore(createDemoDataset());
      const { fired } = fireRecipeSchedule(store, { mode: "always", riskLevel: "destructive" }, "Foreign approval recipe");
      const task = loseCreationReceipt(store, fired.task!.id);
      const approval = store.snapshot().approvals.find((item) => item.id === task.approvalId)!;
      Object.assign(approval, foreign);

      expect(repairWorkflowTaskCreationReceipt(store, task).riskLevel).toBe("read");
    }
  });

  it("is raise-only: a read approval cannot lower a write task, and a tool target keeps its registered risk", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const created = store.createWorkflowTask({ ...scope, kind: "manual", title: "w9 manual approval probe", requiresApproval: true, riskLevel: "write", now: dueAt });
    expect(created.task.approvalId).toBeDefined();
    const approval = store.snapshot().approvals.find((item) => item.id === created.task.approvalId)!;
    approval.riskLevel = "read";
    const manual = loseCreationReceipt(store, created.task.id);

    expect(repairWorkflowTaskCreationReceipt(store, manual).riskLevel).toBe("write");

    const targeted = store.createWorkflowTask({ ...scope, kind: "delegation", title: "w9 targeted approval probe", targetToolName: "w9_probe.never_registered", requiresApproval: true, now: dueAt });
    const targetedApproval = store.snapshot().approvals.find((item) => item.id === targeted.task.approvalId)!;
    targetedApproval.riskLevel = "destructive";
    const targetedTask = loseCreationReceipt(store, targeted.task.id);

    expect(repairWorkflowTaskCreationReceipt(store, targetedTask).riskLevel).toBe("write");
  });

  it("keeps read for a plain untargeted delegation", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const delegated = store.delegateTask({ ...scope, instructions: "w9 plain delegation probe", assignedActorId: "agent_worker", assignedSurface: "codex", now: dueAt });
    expect(delegated.receipt.riskLevel).toBe("read");
    const task = loseCreationReceipt(store, delegated.task.id);

    expect(repairWorkflowTaskCreationReceipt(store, task).riskLevel).toBe("read");
  });
});

// updatedSince is a strict, zoned instant. A looser reading took month names, dates and zone-less times
// and resolved them in the host's timezone, while the error message already promised ISO-8601.
describe("listWorkflowTasks updatedSince is a strict zoned instant", () => {
  const WS = "ws_demo";
  const PROJECT = "proj_serai";
  const WORKER = "agent_worker_since";
  const UPDATED_AT = "2026-10-01T00:00:00.000Z";

  function seeded() {
    const store = new InMemoryHubStore(createDemoDataset());
    const { task } = store.delegateTask({
      workspaceId: WS, projectId: PROJECT, actorId: "agent_codex", surface: "codex",
      instructions: "since probe", assignedActorId: WORKER, now: UPDATED_AT
    });
    const list = (updatedSince: string | undefined) =>
      store.listWorkflowTasks({ workspaceId: WS, projectId: PROJECT, assignedActorId: WORKER, updatedSince })
        .map((row) => row.id);
    return { store, taskId: task.id, list };
  }

  it("seeds a task whose updatedAt is the instant the cases below cut around", () => {
    const { store, taskId } = seeded();
    expect(store.snapshot().workflowTasks?.find((row) => row.id === taskId)?.updatedAt).toBe(UPDATED_AT);
  });

  it.each([
    ["a month name", "Dec 2099"],
    ["a month name in the past", "Dec 1999"],
    ["a date without a time", "2026-10-01"],
    ["a time without a zone", "2026-10-01T00:00:00"],
    ["a space for the T", "2026-10-01 00:00:00Z"],
    ["a relative word", "yesterday"],
    ["an epoch number", "1790000000000"],
    ["an impossible calendar date", "2026-02-30T00:00:00Z"],
    ["surrounding whitespace", " 2026-10-01T00:00:00Z "],
    ["an empty value", ""]
  ])("refuses %s and names the value", (_label, updatedSince) => {
    const { list } = seeded();
    const quoted = JSON.stringify(updatedSince).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    expect(() => list(updatedSince)).toThrow(
      new RegExp(`^listWorkflowTasks updatedSince must be an ISO-8601 timestamp with a zone; got ${quoted}\\.$`)
    );
  });

  it.each([
    ["the task's own instant in Z form", "2026-10-01T00:00:00Z", true],
    ["the task's own instant with a fraction", "2026-10-01T00:00:00.000Z", true],
    ["the task's own instant written with a positive offset", "2026-10-01T03:00:00+03:00", true],
    ["one millisecond later", "2026-10-01T00:00:00.001Z", false],
    // 23:00-03:00 on the 30th is 02:00Z on the 1st: later than the task, though its string sorts before.
    ["a later instant whose string sorts earlier", "2026-09-30T23:00:00-03:00", false],
    // 02:00+03:00 on the 1st is 23:00Z on the 30th: earlier than the task, though its string sorts after.
    ["an earlier instant whose string sorts later", "2026-10-01T02:00:00+03:00", true]
  ])("accepts %s and cuts at that instant", (_label, updatedSince, included) => {
    const { list, taskId } = seeded();
    expect(list(updatedSince)).toEqual(included ? [taskId] : []);
  });

  it("applies no cut when updatedSince is absent", () => {
    const { list, taskId } = seeded();
    expect(list(undefined)).toEqual([taskId]);
  });
});

describe("fanout join first-success instant ordering across timezone offsets", () => {
  it("selects the earliest completed task by instant when completed with differing timezone offsets", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const batch = store.delegateBatch({
      ...scope,
      joinPolicy: "first-success",
      items: [{ instructions: "child early" }, { instructions: "child late" }]
    });

    const [itemEarly, itemLate] = batch.items;
    const dataset = store.snapshot();
    const storedEarly = dataset.workflowTasks.find((t) => t.id === itemEarly!.task.id)!;
    const storedLate = dataset.workflowTasks.find((t) => t.id === itemLate!.task.id)!;

    storedEarly.status = "succeeded";
    storedEarly.completedAt = "2026-06-12T13:00:00+03:00"; // 10:00Z

    storedLate.status = "succeeded";
    storedLate.completedAt = "2026-06-12T11:00:00.000Z"; // 11:00Z

    const joined = store.joinFanout({
      ...scope,
      runId: batch.parentRun.id,
      fanOutGroupId: batch.fanOutGroupId,
      joinPolicy: "first-success"
    });

    expect(joined.settled).toBe(true);
    expect(joined.winnerTaskId).toBe(itemEarly!.task.id);
  });
});


describe("workflow activity and queue instant ordering", () => {
  it("orders tasks and blocking questions chronologically and keeps the newest activity", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const batch = store.delegateBatch({ ...scope, items: [{ instructions: "early" }, { instructions: "late" }] });
    const dataset = store.snapshot();
    const early = dataset.workflowTasks.find((task) => task.id === batch.items[0]!.task.id)!;
    const late = dataset.workflowTasks.find((task) => task.id === batch.items[1]!.task.id)!;
    early.createdAt = "2026-06-12T13:00:00+03:00";
    late.createdAt = "2026-06-12T11:00:00.000Z";
    dataset.workflowTasks = [late, early];
    expect(listWorkflowTasksFromDataset(dataset, { ...scope, allAssignedActors: true, requestingActorId: scope.actorId }).map((task) => task.id)).toEqual([early.id, late.id]);
    early.status = "running";
    early.updatedAt = late.createdAt;
    early.startedAt = undefined;
    early.claimLeaseExpiresAt = undefined;
    dataset.delegationMessages = [
      { id: "late-question", workspaceId: scope.workspaceId, scope: "project", projectId: scope.projectId, taskId: early.id, runId: early.runId!, kind: "question", status: "pending", body: "late", safeBody: {}, options: [], blocking: true, createdAt: late.createdAt, updatedAt: late.createdAt },
      { id: "early-question", workspaceId: scope.workspaceId, scope: "project", projectId: scope.projectId, taskId: early.id, runId: early.runId!, kind: "question", status: "pending", body: "early", safeBody: {}, options: [], blocking: true, createdAt: early.createdAt, updatedAt: early.createdAt }
    ];
    const error = workflowTaskCompletionQuestionGuardError(dataset, early, "2026-06-12T12:00:00Z");
    expect(error?.message).toMatch(/early-question.*late-question/);
    expect(evaluateWorkflowTaskStall(dataset, early, { olderThanHours: 1.5, now: "2026-06-12T12:00:00Z" }).stalled).toBe(false);
    const stale = evaluateWorkflowTaskStall(dataset, early, { olderThanHours: 0.5, now: "2026-06-12T12:00:00Z" });
    expect(stale.stalled).toBe(true);
    if (!stale.stalled) throw new Error(stale.holdReason);
    expect(stale.evidence.lastActivityAt).toBe(late.createdAt);
  });
});
