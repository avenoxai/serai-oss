import "../src/scheduler-runners.js";
import { describe, expect, it } from "vitest";
import { recordAgentHeartbeat } from "../src/agent-connectivity.js";
import { createDemoDataset } from "../src/fixtures.js";
import type { OpenOperationCycleInput, OpenOperationCycleResult } from "../src/operations.js";
import { isIsoInstant } from "../src/iso-instant.js";
import { listWorkflowSchedules, materializeClaimedWorkflowScheduleRunViaStore, planWorkflowScheduleRun, runDueWorkflowSchedulesViaStore, workflowScheduleForListing } from "../src/scheduler.js";
import { InMemoryHubStore } from "../src/store.js";
import { repairWorkflowTaskCreationReceipt } from "../src/workflow-runs.js";

const WS = "ws_demo";
const PROJECT = "proj_serai";
const ACTOR = "agent_codex";
const SURFACE = "codex" as const;
const PAST = "2026-06-01T00:00:00.000Z";
const NOW = "2026-06-02T00:00:00.000Z";

function inbox(hub: InMemoryHubStore) {
  return recordAgentHeartbeat({ dataset: hub.snapshot(), workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE }).waitingTasks;
}

describe("schedule creation idempotency metadata", () => {
  it("keeps the request idempotency key authoritative when caller metadata contains the same field", () => {
    const hub = new InMemoryHubStore(createDemoDataset());
    const schedulesBefore = hub.snapshot().workflowSchedules.length;
    const input = {
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: SURFACE,
      name: "metadata collision",
      targetKind: "tool" as const,
      targetToolName: "github.push_branch",
      nextRunAt: PAST,
      now: PAST,
      idempotencyKey: "schedule-request-key",
      metadata: { idempotencyKey: "caller-metadata-key", label: "preserved" }
    };

    const created = hub.createWorkflowSchedule(input);
    const replayed = hub.createWorkflowSchedule(input);

    expect(created.schedule.metadata).toMatchObject({
      idempotencyKey: input.idempotencyKey,
      label: input.metadata.label
    });
    expect(replayed.existing).toBe(true);
    expect(replayed.schedule.id).toBe(created.schedule.id);
    expect(hub.snapshot().workflowSchedules.length - schedulesBefore).toBe(1);
  });
});

describe("schedule creation idempotency key ownership", () => {
  function scheduleInput(overrides: Record<string, unknown> = {}) {
    return {
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: SURFACE,
      name: "owner schedule",
      targetKind: "tool" as const,
      targetToolName: "github.push_branch",
      nextRunAt: PAST,
      now: PAST,
      ...overrides
    };
  }

  it.each([
    ["a keyless request", undefined],
    ["a request under its own key", "squatter-own-key"]
  ])("does not let %s claim another request's key through metadata", (_label, squatterKey) => {
    const hub = new InMemoryHubStore(createDemoDataset());
    const before = hub.snapshot().workflowSchedules.length;

    // The squatter names the key it wants to capture in caller metadata, before the owner arrives.
    const squatter = hub.createWorkflowSchedule(scheduleInput({
      name: "squatter schedule",
      targetToolName: "hub.get_context",
      ...(squatterKey ? { idempotencyKey: squatterKey } : {}),
      metadata: { idempotencyKey: "owner-key" }
    }));
    const owner = hub.createWorkflowSchedule(scheduleInput({ idempotencyKey: "owner-key" }));

    expect(squatter.schedule.metadata?.idempotencyKey).toBe(squatterKey);
    expect(owner.existing).toBeUndefined();
    expect(owner.schedule.id).not.toBe(squatter.schedule.id);
    expect(owner.schedule).toMatchObject({ name: "owner schedule", targetToolName: "github.push_branch" });
    expect(hub.snapshot().workflowSchedules.length - before).toBe(2);

    // Each request still replays onto its own schedule and nobody else's.
    expect(hub.createWorkflowSchedule(scheduleInput({ idempotencyKey: "owner-key" })).schedule.id).toBe(owner.schedule.id);
    if (squatterKey) {
      expect(hub.createWorkflowSchedule(scheduleInput({
        name: "squatter schedule",
        targetToolName: "hub.get_context",
        idempotencyKey: squatterKey,
        metadata: { idempotencyKey: "owner-key" }
      })).schedule.id).toBe(squatter.schedule.id);
    }
    expect(hub.snapshot().workflowSchedules.length - before).toBe(2);
  });

  it("keeps a metadata key from displacing the owner of an existing schedule", () => {
    const hub = new InMemoryHubStore(createDemoDataset());
    const owner = hub.createWorkflowSchedule(scheduleInput({ idempotencyKey: "owner-key" }));

    const late = hub.createWorkflowSchedule(scheduleInput({
      name: "late schedule",
      idempotencyKey: "late-key",
      metadata: { idempotencyKey: "owner-key" }
    }));

    expect(late.existing).toBeUndefined();
    expect(late.schedule.id).not.toBe(owner.schedule.id);
    expect(late.schedule.metadata?.idempotencyKey).toBe("late-key");
    const replay = hub.createWorkflowSchedule(scheduleInput({ idempotencyKey: "owner-key" }));
    expect(replay).toMatchObject({ existing: true, schedule: { id: owner.schedule.id, name: "owner schedule" } });
  });

  it("answers a replay with the stored schedule and never rewrites it from the replay's arguments", () => {
    const hub = new InMemoryHubStore(createDemoDataset());
    const first = hub.createWorkflowSchedule(scheduleInput({ idempotencyKey: "replay-key", toolInput: { branch: "main" } }));
    const stored = structuredClone(hub.snapshot().workflowSchedules.find((item) => item.id === first.schedule.id));

    const replay = hub.createWorkflowSchedule(scheduleInput({
      idempotencyKey: "replay-key",
      name: "renamed",
      toolInput: { branch: "release" }
    }));

    expect(replay.existing).toBe(true);
    expect(replay.schedule).toEqual(stored);
    expect(replay.receipt.id).toBe(first.receipt.id);
    expect(hub.snapshot().workflowSchedules.find((item) => item.id === first.schedule.id)).toEqual(stored);
  });

  // PRR1-1 / DO-4232 (operator decision 2026-10-07): the key is bound to its target. A replay that
  // names a different target used to answer with the stored schedule; it is now a static conflict
  // that writes nothing and leaves the stored schedule as it was.
  it("refuses a replay of the same key for a different target and writes nothing", () => {
    const hub = new InMemoryHubStore(createDemoDataset());
    const first = hub.createWorkflowSchedule(scheduleInput({ idempotencyKey: "replay-key", toolInput: { branch: "main" } }));
    const before = structuredClone(hub.snapshot());

    expect(() => hub.createWorkflowSchedule(scheduleInput({
      idempotencyKey: "replay-key",
      name: "renamed",
      targetToolName: "hub.get_context",
      toolInput: { branch: "release" }
    }))).toThrow(/^Workflow schedule idempotency key conflicts with a different target\.$/);

    expect(hub.snapshot()).toEqual(before);
    expect(hub.snapshot().workflowSchedules.find((item) => item.id === first.schedule.id)?.targetToolName)
      .toBe(first.schedule.targetToolName);
  });

  it("does not replay a key across projects", () => {
    const hub = new InMemoryHubStore(createDemoDataset());
    const first = hub.createWorkflowSchedule(scheduleInput({ idempotencyKey: "project-key" }));
    const other = hub.createWorkflowSchedule(scheduleInput({ projectId: "proj_avenoxos", idempotencyKey: "project-key" }));

    expect(other.existing).toBeUndefined();
    expect(other.schedule.id).not.toBe(first.schedule.id);
    expect(other.schedule.projectId).toBe("proj_avenoxos");
  });
});

describe("scheduler spine repair #1 — fired tasks are assigned", () => {
  it("assigns a scheduled tool-run task to the schedule actor so it lands in the heartbeat inbox + task list", () => {
    const hub = new InMemoryHubStore(createDemoDataset());
    const { schedule } = hub.createWorkflowSchedule({
      workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE,
      name: "nightly tool", targetKind: "tool", targetToolName: "github.push_branch", nextRunAt: PAST, now: PAST
    });
    const result = hub.runWorkflowScheduleNow({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE, scheduleId: schedule.id, dueAt: PAST, now: NOW });
    expect(result.task!.assignedActorId).toBe(ACTOR);
    expect(inbox(hub).some((t) => t.id === result.task!.id)).toBe(true);
    expect(hub.listWorkflowTasks({ workspaceId: WS, projectId: PROJECT, assignedActorId: ACTOR }).some((t) => t.id === result.task!.id)).toBe(true);
  });
});

describe("scheduler operation target — opens a cycle on fire", () => {
  it("materializes an operation cycle with an assigned operation-cycle task visible in the inbox", () => {
    const hub = new InMemoryHubStore(createDemoDataset());
    const operation = hub.createOperation({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, name: "Growth ops", slug: "growth_ops", status: "active", kpis: [], now: PAST }).record;
    const { schedule } = hub.createWorkflowSchedule({
      workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE,
      name: "weekly growth", targetKind: "operation", targetOperationId: operation.id,
      intervalMinutes: 7 * 24 * 60, nextRunAt: PAST, now: PAST
    });
    const result = hub.runWorkflowScheduleNow({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE, scheduleId: schedule.id, dueAt: PAST, now: NOW });

    const cycles = hub.snapshot().operationCycles;
    expect(cycles).toHaveLength(1);
    expect(cycles[0]!.cycleNumber).toBe(1);
    expect(cycles[0]!.windowEnd).toBe(PAST); // schedule clock (dueAt), not the runner clock (NOW)
    expect(result.task!.kind).toBe("operation-cycle");
    expect(result.task!.assignedActorId).toBe(ACTOR);
    expect(inbox(hub).some((t) => t.kind === "operation-cycle")).toBe(true);
  });

  it("records a cycle_overrun (no second cycle) when a schedule fires while a cycle is open", () => {
    const hub = new InMemoryHubStore(createDemoDataset());
    const operation = hub.createOperation({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, name: "Growth ops", slug: "growth_ops", status: "active", kpis: [], now: PAST }).record;
    hub.openOperationCycle({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE, operationRef: operation.slug });
    const { schedule } = hub.createWorkflowSchedule({
      workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE,
      name: "weekly growth", targetKind: "operation", targetOperationId: operation.id, nextRunAt: PAST, now: PAST
    });
    hub.runWorkflowScheduleNow({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE, scheduleId: schedule.id, dueAt: PAST, now: NOW });
    expect(hub.snapshot().operationCycles).toHaveLength(1);
    expect(hub.snapshot().runEvents.some((e) => e.metadata?.event === "cycle_overrun")).toBe(true);
  });

  it("uses the backend atomic operation-cycle opener when materializing an operation schedule", async () => {
    const hub = new InMemoryHubStore(createDemoDataset());
    const operation = hub.createOperation({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, name: "Growth ops", slug: "growth_ops", status: "active", kpis: [], now: PAST }).record;
    const { schedule } = hub.createWorkflowSchedule({
      workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE,
      name: "weekly growth", targetKind: "operation", targetOperationId: operation.id,
      intervalMinutes: 7 * 24 * 60, nextRunAt: PAST, now: PAST
    });
    const input = { workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE, scheduleId: schedule.id, dueAt: PAST, now: NOW };
    const plan = planWorkflowScheduleRun(hub.snapshot(), input);
    expect(plan.kind).toBe("claim");
    if (plan.kind !== "claim") throw new Error("expected claim plan");
    const claimedSchedule = hub.appendWorkflowSchedule(plan.claimedSchedule);
    const atomicCalls: OpenOperationCycleInput[] = [];
    const store = hub as InMemoryHubStore & {
      openOperationCycleAtomic(input: OpenOperationCycleInput): Promise<OpenOperationCycleResult>;
    };
    store.openOperationCycleAtomic = async (openInput) => {
      atomicCalls.push(openInput);
      return hub.openOperationCycle(openInput);
    };

    const result = await materializeClaimedWorkflowScheduleRunViaStore(store, input, claimedSchedule, plan.key, plan.now);

    expect(atomicCalls).toHaveLength(1);
    expect(atomicCalls[0]).toMatchObject({ operationRef: operation.id, assignedActorId: ACTOR, scheduleId: schedule.id });
    expect(result.task?.kind).toBe("operation-cycle");
  });
});

// nextRunAt is validated on create and update now, but a row stored before that can still carry a value
// that is not a strict instant. The due sweeps replay the stored value as dueAt, so the strict dueAt rules
// on run-now and on the cycle opener must not strand such a row.
describe("a schedule row stored with a nextRunAt that is not a strict instant", () => {
  const sweep = { workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE, now: NOW };

  function hubWithStoredNextRunAt(nextRunAt: string, targetKind: "operation" | "tool") {
    const hub = new InMemoryHubStore(createDemoDataset());
    const operation = hub.createOperation({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, name: "Growth ops", slug: "growth_ops", status: "active", kpis: [], now: PAST }).record;
    const { schedule } = hub.createWorkflowSchedule({
      workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE, name: "stored before validation",
      ...(targetKind === "operation" ? { targetKind, targetOperationId: operation.id } : { targetKind, targetToolName: "github.push_branch" }),
      intervalMinutes: 60, nextRunAt: PAST, now: PAST
    });
    hub.appendWorkflowSchedule({ ...schedule, nextRunAt });
    return { hub, scheduleId: schedule.id };
  }

  // Both sort below NOW as strings, so both are due exactly as they were before.
  const READABLE = [["no zone", "2026-06-01T00:00:00"], ["a space for the T", "2026-06-01 00:00"]] as const;

  it.each(READABLE)("still runs a tool schedule whose stored nextRunAt has %s, and advances it to a strict instant", async (_label, stored) => {
    for (const viaStore of [false, true]) {
      const { hub, scheduleId } = hubWithStoredNextRunAt(stored, "tool");
      const result = viaStore ? await runDueWorkflowSchedulesViaStore(hub, sweep) : hub.runDueWorkflowSchedules(sweep);

      expect(result.ran.map((run) => run.schedule.id)).toEqual([scheduleId]);
      const after = hub.snapshot().workflowSchedules.find((item) => item.id === scheduleId)!;
      expect(after.metadata?.lastRunError).toBeUndefined();
      expect(after.nextRunAt).toBe(new Date(Date.parse(stored) + 60 * 60_000).toISOString());
    }
  });

  it.each(READABLE)("still opens the cycle of an operation schedule whose stored nextRunAt has %s, with a strict window", async (_label, stored) => {
    for (const viaStore of [false, true]) {
      const { hub, scheduleId } = hubWithStoredNextRunAt(stored, "operation");
      const result = viaStore ? await runDueWorkflowSchedulesViaStore(hub, sweep) : hub.runDueWorkflowSchedules(sweep);

      expect(result.ran.map((run) => run.schedule.id)).toEqual([scheduleId]);
      const cycles = hub.snapshot().operationCycles;
      expect(cycles).toHaveLength(1);
      // The same instant Date always read from the stored value, now written in canonical form.
      expect(cycles[0]!.windowEnd).toBe(new Date(Date.parse(stored)).toISOString());
      expect(cycles[0]!.windowStart).toBe(new Date(Date.parse(stored) - 60 * 60_000).toISOString());
      const after = hub.snapshot().workflowSchedules.find((item) => item.id === scheduleId)!;
      expect(after.metadata?.lastRunError).toBeUndefined();
      expect(isIsoInstant(after.nextRunAt)).toBe(true);
    }
  });

  it("names the field when the stored value cannot be read at all, and opens no cycle", async () => {
    for (const viaStore of [false, true]) {
      const { hub, scheduleId } = hubWithStoredNextRunAt("2026-05-30 nope", "operation");
      const result = viaStore ? await runDueWorkflowSchedulesViaStore(hub, sweep) : hub.runDueWorkflowSchedules(sweep);

      expect(result.ran).toEqual([]);
      expect(hub.snapshot().operationCycles).toEqual([]);
      const after = hub.snapshot().workflowSchedules.find((item) => item.id === scheduleId)!;
      expect(String(after.metadata?.lastRunError)).toMatch(/^Operation cycle dueAt must be an ISO timestamp; got "2026-05-30 nope"\.$/);
    }
  });

  it("refuses a run-now dueAt that is neither a strict instant nor the row's own stored nextRunAt", () => {
    const { hub, scheduleId } = hubWithStoredNextRunAt("2026-06-01T00:00:00", "tool");
    const run = { workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE, scheduleId, now: NOW };

    expect(() => hub.runWorkflowScheduleNow({ ...run, dueAt: "2026-06-01T00:00:01" }))
      .toThrow(/^Workflow schedule run dueAt must be an ISO timestamp; got "2026-06-01T00:00:01"\.$/);
    expect(hub.runWorkflowScheduleNow({ ...run, dueAt: "2026-06-01T00:00:00" }).task).toBeDefined();
  });
});

// Both due sweeps decide "due" by the instant, through the one shared helper. A stored offset row whose
// string sorts on the other side of the clock is the case a string compare gets wrong in each direction.
describe("the due sweeps select a stored offset row by its instant", () => {
  const sweep = { workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE, now: NOW };

  function hubWithStoredNextRunAt(nextRunAt: string) {
    const hub = new InMemoryHubStore(createDemoDataset());
    // Park every fixture schedule far ahead so only the row under test can be due.
    for (const existing of hub.snapshot().workflowSchedules ?? []) {
      hub.appendWorkflowSchedule({ ...existing, nextRunAt: "2099-01-01T00:00:00.000Z" });
    }
    const { schedule } = hub.createWorkflowSchedule({
      workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE, name: "stored offset row",
      targetKind: "tool", targetToolName: "github.push_branch", intervalMinutes: 60, nextRunAt: PAST, now: PAST
    });
    hub.appendWorkflowSchedule({ ...schedule, nextRunAt });
    return { hub, scheduleId: schedule.id };
  }

  it.each([
    // 02:00+03:00 on the 2nd is 23:00Z on the 1st: due, though its string sorts after the clock.
    ["a positive offset whose string sorts after the clock", "2026-06-02T02:00:00+03:00", true],
    ["a compact positive offset", "2026-06-02T02:00:00+0300", true],
    ["the clock's own instant written with an offset", "2026-06-02T03:00:00+03:00", true],
    // 23:30-03:00 on the 1st is 02:30Z on the 2nd: not due, though its string sorts before the clock.
    ["a negative offset whose string sorts before the clock", "2026-06-01T23:30:00-03:00", false],
    ["one nanosecond past the clock", "2026-06-02T00:00:00.000000001Z", false]
  ])("%s", async (_label, stored, due) => {
    for (const viaStore of [false, true]) {
      const { hub, scheduleId } = hubWithStoredNextRunAt(stored);
      const result = viaStore ? await runDueWorkflowSchedulesViaStore(hub, sweep) : hub.runDueWorkflowSchedules(sweep);

      expect(result.skipped).toEqual([]);
      expect(result.ran.map((run) => run.schedule.id)).toEqual(due ? [scheduleId] : []);
      const after = hub.snapshot().workflowSchedules.find((item) => item.id === scheduleId)!;
      expect(after.metadata?.lastRunError).toBeUndefined();
      if (due) {
        expect(isIsoInstant(after.nextRunAt)).toBe(true);
        // Advanced one interval from the stored instant, not from a string reading of it.
        expect(after.nextRunAt).toBe(new Date(Date.parse(stored) + 60 * 60_000).toISOString());
      } else {
        expect(after.nextRunAt).toBe(stored);
      }
    }
  });
});

describe("scheduled tool run carries the target's registered risk (w8-task-risk-live)", () => {
  const RISKS = ["read", "write", "external", "destructive"] as const;

  function hubWithProbeTools() {
    const dataset = createDemoDataset();
    const template = dataset.tools.find((tool) => tool.workspaceId === WS && (!tool.projectId || tool.projectId === PROJECT));
    if (!template) throw new Error("demo catalog has no tool in scope");
    for (const risk of RISKS) {
      dataset.tools.push({ ...template, id: `tool_schedule_risk_probe_${risk}`, name: `schedule_risk_probe.${risk}_target`, riskLevel: risk, requiresApproval: risk !== "read" });
    }
    // A read row listed before the destructive row of the same name must not win.
    dataset.tools.unshift({ ...template, id: "tool_schedule_risk_probe_shadow", name: "schedule_risk_probe.destructive_target", riskLevel: "read", requiresApproval: false });
    return new InMemoryHubStore(dataset);
  }

  function fire(hub: InMemoryHubStore, targetToolName: string) {
    const { schedule } = hub.createWorkflowSchedule({
      workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE,
      name: `risk probe ${targetToolName}`, targetKind: "tool", targetToolName, nextRunAt: PAST, now: PAST
    });
    return hub.runWorkflowScheduleNow({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE, scheduleId: schedule.id, dueAt: PAST, now: NOW });
  }

  function creationReceipt(hub: InMemoryHubStore, taskId: string) {
    const task = hub.snapshot().workflowTasks.find((item) => item.id === taskId)!;
    return hub.snapshot().receipts.find((receipt) => receipt.id === task.receiptId)!;
  }

  it.each([
    { target: "schedule_risk_probe.read_target", expected: "write" },
    { target: "schedule_risk_probe.write_target", expected: "write" },
    { target: "schedule_risk_probe.external_target", expected: "external" },
    { target: "schedule_risk_probe.destructive_target", expected: "destructive" },
    { target: "schedule_risk_probe.never_registered", expected: "write" }
  ])("stamps $expected for $target and leaves the task claimable without an approval", ({ target, expected }) => {
    const hub = hubWithProbeTools();

    const result = fire(hub, target);

    expect(result.task!.kind).toBe("scheduled-run");
    expect(result.task!.status).toBe("waiting_agent");
    expect(result.task!.approvalId).toBeUndefined();
    const receipt = creationReceipt(hub, result.task!.id);
    expect(receipt.toolName).toBe("hub_create_workflow_task");
    expect(receipt.status).toBe("planned");
    expect(receipt.riskLevel).toBe(expected);
    expect(result.receipt?.riskLevel).toBe(expected);
    expect(inbox(hub).some((task) => task.id === result.task!.id)).toBe(true);
    const claimed = hub.claimWorkflowTask({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, taskId: result.task!.id, now: NOW });
    expect(claimed.task.status).toBe("running");
  });

  it.each(["schedule_risk_probe.external_target", "schedule_risk_probe.destructive_target", "schedule_risk_probe.read_target"])(
    "a repaired creation receipt for %s equals the live one",
    (target) => {
      const hub = hubWithProbeTools();
      const result = fire(hub, target);
      const live = creationReceipt(hub, result.task!.id);
      const receipts = hub.snapshot().receipts;
      receipts.splice(receipts.findIndex((receipt) => receipt.id === live.id), 1);
      const task = hub.snapshot().workflowTasks.find((item) => item.id === result.task!.id)!;

      const repaired = repairWorkflowTaskCreationReceipt(hub, task);

      expect(repaired.id).toBe(live.id);
      expect(repaired.metadata).toMatchObject({ creationReceiptRepair: true });
      expect(repaired.riskLevel).toBe(live.riskLevel);
    }
  );

  it("ignores a same-named destructive row registered in another workspace or project", () => {
    const dataset = createDemoDataset();
    const template = dataset.tools.find((tool) => tool.workspaceId === WS && (!tool.projectId || tool.projectId === PROJECT))!;
    dataset.tools.push(
      { ...template, id: "tool_schedule_risk_probe_other_ws", workspaceId: "ws_other", name: "schedule_risk_probe.foreign", riskLevel: "destructive" },
      { ...template, id: "tool_schedule_risk_probe_other_project", scope: "project", projectId: "proj_other", name: "schedule_risk_probe.foreign", riskLevel: "destructive" }
    );
    const hub = new InMemoryHubStore(dataset);

    const result = fire(hub, "schedule_risk_probe.foreign");

    expect(creationReceipt(hub, result.task!.id).riskLevel).toBe("write");
  });
});

describe("scheduled recipe run: a repaired creation receipt equals the live one (w9-core-scope-leftovers)", () => {
  it("rebuilds the demo release-review recipe run at the risk its approval recorded, through the idempotent re-fire", () => {
    const hub = new InMemoryHubStore(createDemoDataset());
    const { schedule } = hub.createWorkflowSchedule({
      workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE,
      name: "recipe risk probe", targetKind: "recipe", targetRecipeSlug: "governed-release-review",
      paramValues: { branch: "main" }, intervalMinutes: 1440, nextRunAt: PAST, now: PAST
    });
    const input = { workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE, scheduleId: schedule.id, dueAt: PAST, now: NOW };
    const first = hub.runWorkflowScheduleNow(input);
    const approval = first.recipeRun?.approval;
    expect(approval).toBeDefined();
    const live = hub.snapshot().receipts.find((receipt) => receipt.id === first.task!.receiptId)!;
    expect(live.riskLevel).toBe(approval!.riskLevel);
    expect(live.riskLevel).not.toBe("read");
    const statusBefore = hub.snapshot().workflowTasks.find((item) => item.id === first.task!.id)!.status;
    const receipts = hub.snapshot().receipts;
    receipts.splice(receipts.findIndex((receipt) => receipt.id === live.id), 1);

    const retried = hub.runWorkflowScheduleNow(input);

    expect(retried.existing).toBe(true);
    expect(retried.receipt?.id).toBe(live.id);
    expect(retried.receipt?.metadata).toMatchObject({ creationReceiptRepair: true });
    expect(retried.receipt?.riskLevel).toBe(live.riskLevel);
    expect(hub.snapshot().workflowTasks.find((item) => item.id === first.task!.id)?.status).toBe(statusBefore);
  });
});

describe("run-now treats a slot the row has already passed as current, whatever offset dueAt is written in", () => {
  it("does not advance the row a second time when a retried key names its slot with a numeric offset", () => {
    const hub = new InMemoryHubStore(createDemoDataset());
    const { schedule } = hub.createWorkflowSchedule({
      workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE,
      name: "offset slot probe", targetKind: "tool", targetToolName: "github.push_branch",
      intervalMinutes: 60, nextRunAt: "2026-06-01T09:00:00.000Z", now: PAST
    });
    const base = { workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE, scheduleId: schedule.id, now: NOW };
    // 12:00+03:00 is the 09:00Z slot. Fire it, then fire the 10:00Z slot so lastTaskId moves on.
    const retried = { ...base, dueAt: "2026-06-01T12:00:00+03:00", idempotencyKey: "slot-nine" };
    expect(hub.runWorkflowScheduleNow(retried).task).toBeDefined();
    expect(hub.runWorkflowScheduleNow({ ...base, dueAt: "2026-06-01T10:00:00.000Z", idempotencyKey: "slot-ten" }).task).toBeDefined();
    const advanced = hub.snapshot().workflowSchedules.find((item) => item.id === schedule.id)!;
    expect(advanced.nextRunAt).toBe("2026-06-01T11:00:00.000Z");

    const again = hub.runWorkflowScheduleNow(retried);

    expect(again.existing).toBe(true);
    // As strings "2026-06-01T11:..." sorts before "2026-06-01T12:00:00+03:00", so the old guard re-advanced.
    const after = hub.snapshot().workflowSchedules.find((item) => item.id === schedule.id)!;
    expect(after.nextRunAt).toBe("2026-06-01T11:00:00.000Z");
    expect(after.version).toBe(advanced.version);
  });

  it.each([
    ["a positive offset", "2026-06-01T12:00:00+03:00"],
    ["a negative offset", "2026-06-01T06:00:00-03:00"],
    ["a compact offset", "2026-06-01T12:00:00+0300"],
    ["Z without a fraction", "2026-06-01T09:00:00Z"],
    ["canonical Z", "2026-06-01T09:00:00.000Z"]
  ])("advances the row exactly once for a slot named with %s, and a retry after a later slot leaves it alone", (_label, dueAt) => {
    const hub = new InMemoryHubStore(createDemoDataset());
    const { schedule } = hub.createWorkflowSchedule({
      workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE,
      name: "slot spelling probe", targetKind: "tool", targetToolName: "github.push_branch",
      intervalMinutes: 60, nextRunAt: "2026-06-01T09:00:00.000Z", now: PAST
    });
    const row = () => hub.snapshot().workflowSchedules.find((item) => item.id === schedule.id)!;
    const tasksForSchedule = () => hub.snapshot().workflowTasks.filter((task) => task.scheduleId === schedule.id).length;
    const base = { workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE, scheduleId: schedule.id, now: NOW };
    const nine = { ...base, dueAt, idempotencyKey: "slot-nine" };

    const first = hub.runWorkflowScheduleNow(nine);
    expect(first.task).toBeDefined();
    expect(row().nextRunAt).toBe("2026-06-01T10:00:00.000Z");
    // An immediate retry of the same key is the same task and does not move the row again.
    const afterFirst = row().version;
    expect(hub.runWorkflowScheduleNow(nine).task?.id).toBe(first.task!.id);
    expect(row().version).toBe(afterFirst);

    expect(hub.runWorkflowScheduleNow({ ...base, dueAt: "2026-06-01T10:00:00.000Z", idempotencyKey: "slot-ten" }).task).toBeDefined();
    const advanced = row();
    expect(advanced.nextRunAt).toBe("2026-06-01T11:00:00.000Z");
    const tasks = tasksForSchedule();

    const again = hub.runWorkflowScheduleNow(nine);

    expect(again.existing).toBe(true);
    expect(again.task?.id).toBe(first.task!.id);
    expect(row().nextRunAt).toBe("2026-06-01T11:00:00.000Z");
    expect(row().version).toBe(advanced.version);
    expect(tasksForSchedule()).toBe(tasks);
  });
});

// nextRunAt is stored as supplied, so a row written before it was validated can carry an offset. The
// listing is cut to its limit after the sort, so the order has to be the instant order, not the string one.
describe("listWorkflowSchedules orders by the nextRunAt instant", () => {
  const scope = { workspaceId: WS, projectId: PROJECT };

  function hubWithStoredNextRunAts(stored: readonly string[]) {
    const hub = new InMemoryHubStore(createDemoDataset());
    const ids = new Map<string, string>();
    stored.forEach((nextRunAt, index) => {
      const { schedule } = hub.createWorkflowSchedule({
        workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE, name: `listing order ${index}`,
        targetKind: "tool", targetToolName: "github.push_branch", intervalMinutes: 60, nextRunAt: PAST, now: PAST
      });
      hub.appendWorkflowSchedule({ ...schedule, nextRunAt });
      ids.set(schedule.id, nextRunAt);
    });
    const listed = (limit?: number) =>
      listWorkflowSchedules(hub.snapshot(), { ...scope, ...(limit === undefined ? {} : { limit }) })
        .filter((schedule) => ids.has(schedule.id))
        .map((schedule) => schedule.nextRunAt);
    return { hub, ids, listed };
  }

  // 02:00+03:00 is 23:00Z the day before: the earlier instant, though its string sorts after 00:30Z.
  const OFFSET_EARLIER = "2026-01-01T02:00:00+03:00";
  const ZULU_LATER = "2026-01-01T00:30:00Z";

  it.each([
    ["stored offset row first", [OFFSET_EARLIER, ZULU_LATER]],
    ["stored offset row last", [ZULU_LATER, OFFSET_EARLIER]]
  ])("lists the earlier instant first with the %s", (_label, stored) => {
    expect(hubWithStoredNextRunAts(stored).listed()).toEqual([OFFSET_EARLIER, ZULU_LATER]);
  });

  it("keeps the earlier instant on the page when the limit cuts the listing", () => {
    const { hub, ids } = hubWithStoredNextRunAts([ZULU_LATER, OFFSET_EARLIER]);
    // Park every other schedule far ahead so the two rows under test lead the listing.
    for (const schedule of hub.snapshot().workflowSchedules ?? []) {
      if (!ids.has(schedule.id)) hub.appendWorkflowSchedule({ ...schedule, nextRunAt: "2099-01-01T00:00:00.000Z" });
    }
    const page = listWorkflowSchedules(hub.snapshot(), { ...scope, limit: 1 });
    expect(page.map((schedule) => schedule.nextRunAt)).toEqual([OFFSET_EARLIER]);
  });

  it("orders a negative offset after the Z row its string sorts before", () => {
    // 23:00-03:00 on the 31st is 02:00Z on the 1st.
    expect(hubWithStoredNextRunAts(["2025-12-31T23:00:00-03:00", "2026-01-01T00:30:00Z"]).listed())
      .toEqual(["2026-01-01T00:30:00Z", "2025-12-31T23:00:00-03:00"]);
  });

  it("orders equal instants by their string, and is the same whatever order the rows were stored in", () => {
    const same = ["2026-01-01T03:00:00+03:00", "2026-01-01T00:00:00Z", "2026-01-01T00:00:00.000Z"];
    const expected = ["2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00Z", "2026-01-01T03:00:00+03:00"];
    expect(hubWithStoredNextRunAts(same).listed()).toEqual(expected);
    expect(hubWithStoredNextRunAts([...same].reverse()).listed()).toEqual(expected);
  });

  it("lists values that are not strict instants after every instant, by string, and never throws", () => {
    const stored = ["not-a-timestamp", "2026-06-01T00:00:00", "", "2026-01-01T02:00:00+03:00", "2099-01-01T00:00:00Z"];
    const expected = ["2026-01-01T02:00:00+03:00", "2099-01-01T00:00:00Z", "", "2026-06-01T00:00:00", "not-a-timestamp"];
    expect(hubWithStoredNextRunAts(stored).listed()).toEqual(expected);
    expect(hubWithStoredNextRunAts([...stored].reverse()).listed()).toEqual(expected);
  });

  it("returns nothing for a zero limit and clamps a negative or fractional one", () => {
    const { hub } = hubWithStoredNextRunAts([ZULU_LATER, OFFSET_EARLIER]);
    expect(listWorkflowSchedules(hub.snapshot(), { ...scope, limit: 0 })).toEqual([]);
    expect(listWorkflowSchedules(hub.snapshot(), { ...scope, limit: -3 })).toEqual([]);
    expect(listWorkflowSchedules(hub.snapshot(), { ...scope, limit: 1.9 })).toHaveLength(1);
  });
});

describe("workflowScheduleForListing", () => {
  const CLAIM = "claim-probe-1b7e-listing-must-not-carry-this";

  function claimed() {
    const hub = new InMemoryHubStore(createDemoDataset());
    const schedule = hub.createWorkflowSchedule({
      workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE, name: "listing projection probe",
      targetKind: "tool", targetToolName: "hub.get_context", paramValues: { branch: "main" }, toolInput: { query: "probe" },
      intervalMinutes: 60, nextRunAt: PAST, now: PAST
    }).schedule;
    const plan = planWorkflowScheduleRun(hub.snapshot(), { workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE, scheduleId: schedule.id, now: NOW }, CLAIM);
    if (plan.kind !== "claim") throw new Error(`expected a claim plan, got ${plan.kind}`);
    return { hub, schedule, claimedSchedule: plan.claimedSchedule };
  }

  it("drops only the claim token from a claimed row and keeps every other field", () => {
    const { claimedSchedule } = claimed();
    const listed = workflowScheduleForListing(claimedSchedule);

    expect(Object.keys(listed)).not.toContain("claimToken");
    expect(JSON.stringify(listed)).not.toContain(CLAIM);
    const { claimToken, ...rest } = claimedSchedule;
    expect(claimToken).toBe(CLAIM);
    expect(listed).toEqual(rest);
    expect(listed).toMatchObject({ claimedByActorId: ACTOR, claimLeaseExpiresAt: "2026-06-02T00:15:00.000Z", claimDueAt: PAST });
  });

  it("returns a copy and leaves the stored row holding its token", () => {
    const { hub, schedule, claimedSchedule } = claimed();
    hub.appendWorkflowSchedule(claimedSchedule);
    const stored = hub.snapshot().workflowSchedules.find((item) => item.id === schedule.id)!;
    const listed = workflowScheduleForListing(stored);

    expect(listed).not.toBe(stored);
    expect(stored.claimToken).toBe(CLAIM);
    expect(listWorkflowSchedules(hub.snapshot(), { workspaceId: WS, projectId: PROJECT }).find((item) => item.id === schedule.id)?.claimToken).toBe(CLAIM);
  });

  it.each([
    ["absent", {}],
    ["undefined", { claimToken: undefined }],
    ["empty", { claimToken: "" }]
  ])("answers a row whose token is %s with no token key at all", (_label, patch) => {
    const { schedule } = claimed();
    const listed = workflowScheduleForListing({ ...schedule, ...patch });

    expect(Object.keys(listed)).not.toContain("claimToken");
    expect(listed).toEqual(schedule);
  });
});
