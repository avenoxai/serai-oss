import "../src/scheduler-runners.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDemoDataset } from "../src/fixtures.js";
import { InMemoryHubStore } from "../src/store.js";
import { describeWorkflowTaskRecovery, readWorkflowScheduleLease, readWorkflowTaskLease } from "../src/workflow-lease.js";
import { countHydratedLedgerWindow, type LedgerWindowCountQuery } from "../src/metric-snapshots.js";
import type { OpenOperationCycleInput } from "../src/operations.js";
import {
  materializeClaimedWorkflowScheduleRunOnStore,
  materializeClaimedWorkflowScheduleRunViaStore,
  planWorkflowScheduleRun,
  runDueWorkflowSchedulesViaStore,
  runWorkflowScheduleNowViaStore
} from "../src/scheduler.js";

const NOW = "2026-10-09T12:00:00.000Z";
const SCOPE = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "codex" as const };

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});
afterEach(() => vi.useRealTimers());

function claimedTask() {
  const store = new InMemoryHubStore(createDemoDataset());
  const { task } = store.createWorkflowTask({ ...SCOPE, kind: "manual", title: "Recover my committed task", assignedActorId: SCOPE.actorId, now: NOW });
  const claim = store.claimWorkflowTask({ ...SCOPE, taskId: task.id, leaseSeconds: 60, now: NOW });
  return { store, claim };
}

function scheduleClaim(store: InMemoryHubStore, scheduleId: string, now: string) {
  const input = { ...SCOPE, scheduleId, dueAt: NOW, now };
  const plan = planWorkflowScheduleRun(store.snapshot(), input);
  if (plan.kind !== "claim") throw new Error(`Fixture expected claim, got ${plan.kind}`);
  store.appendWorkflowSchedule(plan.claimedSchedule);
  return { input, plan };
}

describe("workflow lease recovery refusal boundaries", () => {
  it("reclaims an expired task claim after its holder disappears", () => {
    const { store, claim } = claimedTask();
    const { claimedByActorId: _holder, ...missingHolder } = claim.task;
    store.appendWorkflowTask(missingHolder);
    const now = "2026-10-09T12:02:00.000Z";
    expect(readWorkflowTaskLease(missingHolder, { now })).toMatchObject({ state: "expired", owned: false });
    const recovered = store.claimWorkflowTask({ ...SCOPE, taskId: claim.task.id, now });
    expect(recovered.task.claimToken).not.toBe(claim.task.claimToken);
    expect(recovered.task.claimedByActorId).toBe(SCOPE.actorId);
  });

  it.each(["now", "due"] as const)("recovers a holderless expired schedule through the %s runner", async (runner) => {
    const store = new InMemoryHubStore(createDemoDataset());
    store.snapshot().workflowSchedules = [];
    const { schedule } = store.createWorkflowSchedule({ ...SCOPE, name: "Deleted schedule holder", targetKind: "tool",
      targetToolName: "hub.get_context", intervalMinutes: 60, nextRunAt: NOW, now: NOW });
    const claimed = scheduleClaim(store, schedule.id, NOW);
    const { claimedByActorId: _holder, ...missingHolder } = claimed.plan.claimedSchedule;
    store.appendWorkflowSchedule(missingHolder);
    const now = "2026-10-09T12:16:00.000Z";
    expect(readWorkflowScheduleLease(missingHolder, { now })).toMatchObject({ state: "expired", owned: false });
    const result = runner === "now"
      ? await runWorkflowScheduleNowViaStore(store, { ...SCOPE, scheduleId: schedule.id, dueAt: NOW, now })
      : (await runDueWorkflowSchedulesViaStore(store, { ...SCOPE, now })).ran[0];
    expect(result).toMatchObject({ task: { kind: "scheduled-run" } });
    expect(result?.skipped).not.toBe(true);
    expect(store.snapshot().workflowTasks.filter((task) => task.scheduleId === schedule.id)).toHaveLength(1);
  });

  it.each(["not-a-clock", "2026-10-09T12:00:10", "2026-10-09"])("refuses terminal completion with an invalid host instant %s before any write", (now) => {
    const { store, claim } = claimedTask();
    const before = structuredClone(store.snapshot());
    expect(() => store.completeWorkflowTask({ ...SCOPE, taskId: claim.task.id, claimToken: claim.task.claimToken, safeResult: { summary: "done" }, now }))
      .toThrow(/clock|instant|ISO/i);
    expect(store.snapshot()).toEqual(before);
  });

  it("does not interpret a malformed lease as proof that its worker expired", () => {
    const { store, claim } = claimedTask();
    store.appendWorkflowTask({ ...claim.task, claimLeaseExpiresAt: "unavailable" });
    const before = structuredClone(store.snapshot());
    expect(() => store.claimWorkflowTask({ ...SCOPE, taskId: claim.task.id, now: "2026-10-09T13:00:00.000Z" }))
      .toThrow(/lease.*(invalid|unresolved|malformed)/i);
    expect(store.snapshot()).toEqual(before);
  });

  it("reclaims an expired task after an unrelated progress write, without treating updatedAt as claim issuance", () => {
    const { store, claim } = claimedTask();
    store.appendWorkflowTask({ ...claim.task, metadata: { progress: "last evidence arrived late" }, updatedAt: "2026-10-09T12:02:00.000Z" });
    const task = store.snapshot().workflowTasks.find((task) => task.id === claim.task.id)!;
    expect(readWorkflowTaskLease(task, { now: "2026-10-09T12:03:00.000Z" })).toMatchObject({ state: "expired", owned: false, recoveryAction: "reclaim" });
    const recovered = store.claimWorkflowTask({ ...SCOPE, taskId: task.id, now: "2026-10-09T12:03:00.000Z" });
    expect(recovered.task.claimToken).not.toBe(claim.task.claimToken);
    expect(recovered.task.metadata?.progress).toBe("last evidence arrived late");
  });

  it("leaves a clock-before-state claim unresolved and refuses completion or replacement", () => {
    const { store, claim } = claimedTask();
    const now = "2026-10-09T11:59:59.999Z";
    expect(readWorkflowTaskLease(claim.task, { now })).toMatchObject({ state: "clock-before-state", owned: null, recoveryAction: "inspect" });
    const before = structuredClone(store.snapshot());
    expect(() => store.claimWorkflowTask({ ...SCOPE, taskId: claim.task.id, now })).toThrow(/clock-before-state/);
    expect(() => store.completeWorkflowTask({ ...SCOPE, taskId: claim.task.id, claimToken: claim.task.claimToken, safeResult: { summary: "done" }, now })).toThrow(/clock-before-state/);
    expect(store.snapshot()).toEqual(before);
  });

  it("does not claim visible ownership or allow terminal writes without a recorded holder", () => {
    const { store, claim } = claimedTask();
    const { claimedByActorId: _holder, ...missingHolder } = claim.task;
    store.appendWorkflowTask(missingHolder);
    expect(readWorkflowTaskLease(missingHolder, { now: NOW })).toMatchObject({ state: "invalid", owned: null, recoveryAction: "inspect" });
    const before = structuredClone(store.snapshot());
    expect(() => store.cancelWorkflowTask({ ...SCOPE, taskId: claim.task.id, claimToken: claim.task.claimToken, reason: "stop", now: NOW })).toThrow(/lease.*invalid/i);
    expect(store.snapshot()).toEqual(before);
  });

  it.each(["waiting_agent", "waiting_approval"] as const)("refuses terminal writes for a tokenless partial lease on a %s task", (status) => {
    const store = new InMemoryHubStore(createDemoDataset());
    const created = store.createWorkflowTask({ ...SCOPE, kind: "manual", title: "Partial persisted claim", now: NOW });
    const task = store.appendWorkflowTask({ ...created.task, status, claimLeaseExpiresAt: "2026-10-09T12:01:00.000Z" });
    expect(readWorkflowTaskLease(task, { now: NOW })).toMatchObject({ state: "invalid", owned: null, recoveryAction: "inspect" });
    const before = structuredClone(store.snapshot());
    expect(() => store.completeWorkflowTask({ ...SCOPE, taskId: task.id, safeResult: { summary: "done" }, now: NOW })).toThrow(/lease.*unresolved.*invalid/i);
    expect(() => store.cancelWorkflowTask({ ...SCOPE, taskId: task.id, reason: "stop", now: NOW })).toThrow(/lease.*unresolved.*invalid/i);
    expect(store.snapshot()).toEqual(before);
  });

  it.each([Number.POSITIVE_INFINITY, Number.NaN, Number.MAX_SAFE_INTEGER, 253_402_300_800])("rejects an unrepresentable lease duration %s before writing a claim", (leaseSeconds) => {
    const store = new InMemoryHubStore(createDemoDataset());
    const { task } = store.createWorkflowTask({ ...SCOPE, kind: "manual", title: "Bounded clock", now: NOW });
    const before = structuredClone(store.snapshot());
    expect(() => store.claimWorkflowTask({ ...SCOPE, taskId: task.id, leaseSeconds, now: NOW })).toThrow(/finite|timestamp|ISO/i);
    expect(store.snapshot()).toEqual(before);
  });

  it("does not materialize from a superseded schedule claim or clear its successor", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const { schedule } = store.createWorkflowSchedule({ ...SCOPE, name: "Recovery", targetKind: "tool", targetToolName: "hub.get_context", intervalMinutes: 60, nextRunAt: NOW, now: NOW });
    const old = scheduleClaim(store, schedule.id, NOW);
    const replacement = scheduleClaim(store, schedule.id, "2026-10-09T12:16:00.000Z");
    const before = structuredClone(store.snapshot());
    const result = materializeClaimedWorkflowScheduleRunOnStore(store, old.input, old.plan.claimedSchedule, old.plan.key, old.plan.now);
    expect(result.skipped).toBe(true);
    expect(result.schedule.claimToken).toBe(replacement.plan.claimToken);
    expect(store.snapshot()).toEqual(before);
  });

  it("refuses a schedule clock whose generated lease exceeds the supported instant range before writing", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const { schedule } = store.createWorkflowSchedule({ ...SCOPE, name: "Last representable day", targetKind: "tool", targetToolName: "hub.get_context", nextRunAt: NOW, now: NOW });
    const before = structuredClone(store.snapshot());
    expect(() => store.runWorkflowScheduleNow({ ...SCOPE, scheduleId: schedule.id, dueAt: NOW, now: "9999-12-31T23:59:59.000Z" })).toThrow(/ISO|instant/i);
    expect(store.snapshot()).toEqual(before);
  });

  it("repairs a materialized task's schedule after an async replay without rematerializing the task", async () => {
    class ExistingTaskReplayStore extends InMemoryHubStore {
      async runWorkflowScheduleNowAtomic(input: Parameters<typeof runWorkflowScheduleNowViaStore>[1]) {
        const plan = planWorkflowScheduleRun(this.snapshot(), input);
        if (plan.kind !== "existing") throw new Error(`Fixture expected existing task, got ${plan.kind}`);
        return { schedule: plan.schedule, task: plan.task, receipt: plan.receipt, existing: true };
      }
    }
    const store = new ExistingTaskReplayStore(createDemoDataset());
    const { schedule } = store.createWorkflowSchedule({ ...SCOPE, name: "Interrupted schedule finalization", targetKind: "tool", targetToolName: "hub.get_context", intervalMinutes: 60, nextRunAt: NOW, now: NOW });
    const claimed = scheduleClaim(store, schedule.id, NOW);
    const first = materializeClaimedWorkflowScheduleRunOnStore(store, claimed.input, claimed.plan.claimedSchedule, claimed.plan.key, NOW);
    store.appendWorkflowSchedule(claimed.plan.claimedSchedule);
    const counts = { tasks: store.snapshot().workflowTasks.length, receipts: store.snapshot().receipts.length, runs: store.snapshot().runs.length, delegations: store.snapshot().delegationRecords.length };
    const replay = await runWorkflowScheduleNowViaStore(store, { ...claimed.input, now: "2026-10-09T12:16:00.000Z" });
    expect(replay.task?.id).toBe(first.task?.id);
    expect(replay.schedule.lastTaskId).toBe(first.task?.id);
    expect(replay.schedule.nextRunAt).toBe("2026-10-09T13:00:00.000Z");
    expect(replay.schedule.claimToken).toBeUndefined();
    expect({ tasks: store.snapshot().workflowTasks.length, receipts: store.snapshot().receipts.length, runs: store.snapshot().runs.length, delegations: store.snapshot().delegationRecords.length }).toEqual(counts);
  });
});

describe("workflow lease read contract", () => {
  it("compares equivalent instants, expires at the boundary, and never projects a claim token", () => {
    const { claim } = claimedTask();
    const task = { ...claim.task, claimLeaseExpiresAt: "2026-10-09T15:01:00+03:00" };
    const capabilities = { workflowClaimAtomicity: "local-file-linearizable" as const };
    const live = readWorkflowTaskLease(task, { now: "2026-10-09T12:00:59.999Z", capabilities });
    expect(live).toMatchObject({ state: "active", owned: true, recoveryAction: "wait", claimAtomicity: "local-file-linearizable" });
    const expired = readWorkflowTaskLease(task, { now: "2026-10-09T12:01:00Z", capabilities });
    expect(expired).toMatchObject({ state: "expired", owned: false, recoveryAction: "reclaim", observedAt: "2026-10-09T12:01:00.000Z" });
    expect(JSON.stringify([live, expired])).not.toContain(claim.task.claimToken!);
  });

  it("shows linked lifecycle rows independently and reports missing scoped links explicitly", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const delegated = store.delegateTask({ ...SCOPE, instructions: "Inspect linked state", assignedActorId: SCOPE.actorId, now: NOW });
    const task = store.claimWorkflowTask({ ...SCOPE, taskId: delegated.task.id, now: NOW, leaseSeconds: 60 }).task;
    const dataset = store.snapshot();
    const observed = describeWorkflowTaskRecovery(dataset, task, { now: "2026-10-09T12:01:00.000Z", capabilities: store.capabilities });
    expect(observed).toMatchObject({ taskStatus: "running", lease: { state: "expired", owned: false, recoveryAction: "reclaim" }, run: { id: task.runId, status: "running" }, delegation: { id: task.delegationId, status: "running" } });
    const foreign = {
      runs: dataset.runs.map((run) => ({ ...run, projectId: "other-project" })),
      delegationRecords: dataset.delegationRecords.map((record) => ({ ...record, projectId: "other-project" }))
    };
    expect(describeWorkflowTaskRecovery(foreign, task, { now: NOW })).toMatchObject({ run: { status: "unavailable" }, delegation: { status: "unavailable" } });
    const parentEnded = { ...dataset, runs: dataset.runs.map((run) => run.id === task.runId ? { ...run, status: "succeeded" as const } : run) };
    expect(describeWorkflowTaskRecovery(parentEnded, task, { now: NOW })).toMatchObject({ taskStatus: "running", run: { status: "succeeded" }, delegation: { status: "running" }, lease: { state: "active" } });
  });

  it("reads a project child's workspace-global parent run instead of reporting it unavailable", () => {
    // Fan-out lets a workspace-global parent host project child groups (FANOUT_LIFECYCLE.md).
    const store = new InMemoryHubStore(createDemoDataset());
    const parent = store.startRun({ ...SCOPE, projectId: undefined, title: "Global parent" }).run;
    const batch = store.delegateBatch({ ...SCOPE, runId: parent.id, joinPolicy: "all", items: [{ instructions: "Project child" }], now: NOW });
    const task = batch.items[0]!.task;
    expect(task.runId).toBe(parent.id);
    expect(describeWorkflowTaskRecovery(store.snapshot(), task, { now: NOW })).toMatchObject({ run: { id: parent.id, status: "running" } });
    const dataset = store.snapshot();
    const foreign = { ...dataset, runs: dataset.runs.map((run) => run.id === parent.id ? { ...run, projectId: "other-project" } : run) };
    expect(describeWorkflowTaskRecovery(foreign, task, { now: NOW })).toMatchObject({ run: { status: "unavailable" } });
    const otherWorkspace = { ...dataset, runs: dataset.runs.map((run) => run.id === parent.id ? { ...run, workspaceId: "other-workspace" } : run) };
    expect(describeWorkflowTaskRecovery(otherWorkspace, task, { now: NOW })).toMatchObject({ run: { status: "unavailable" } });
  });

  it("keeps a paused expired schedule visible without instructing a rerun and removes terminal ownership", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const { schedule } = store.createWorkflowSchedule({ ...SCOPE, name: "Paused recovery", targetKind: "tool", targetToolName: "hub.get_context", nextRunAt: NOW, now: NOW });
    const claim = scheduleClaim(store, schedule.id, NOW);
    expect(readWorkflowScheduleLease({ ...claim.plan.claimedSchedule, status: "paused" }, { now: "2026-10-09T12:16:00.000Z" })).toMatchObject({ state: "expired", owned: false, recoveryAction: "none", claimAtomicity: "unknown" });
    expect(readWorkflowScheduleLease({ ...claim.plan.claimedSchedule, status: "archived" }, { now: NOW })).toMatchObject({ state: "terminal", owned: false, recoveryAction: "none" });
  });
});

describe("lease recovery after a parent reaches quorum", () => {
  it.each(["complete", "cancel"] as const)("reclaims an expired child for %s without reopening its sealed parent", (terminalAction) => {
    const store = new InMemoryHubStore(createDemoDataset());
    const batch = store.delegateBatch({
      ...SCOPE,
      joinPolicy: "quorum:1",
      items: [{ instructions: "Supply the quorum result" }, { instructions: "Retain the outstanding worker" }],
      now: NOW
    });
    const [winner, outstanding] = batch.items;
    const lost = store.claimWorkflowTask({ ...SCOPE, taskId: outstanding!.task.id, leaseSeconds: 60, now: NOW });
    store.completeWorkflowTask({ ...SCOPE, taskId: winner!.task.id, safeResult: { summary: "quorum met" }, now: "2026-10-09T12:00:30.000Z" });
    const before = structuredClone(store.snapshot());
    const task = before.workflowTasks.find((row) => row.id === outstanding!.task.id)!;
    const now = "2026-10-09T12:01:00.000Z";
    expect(describeWorkflowTaskRecovery(before, task, { now, capabilities: store.capabilities })).toMatchObject({
      taskStatus: "running", lease: { state: "expired", recoveryAction: "reclaim" },
      run: { status: "succeeded" }, delegation: { status: "running" }
    });

    const replacement = store.claimWorkflowTask({ ...SCOPE, taskId: task.id, leaseSeconds: 60, now });
    expect(replacement.task.claimToken).not.toBe(lost.task.claimToken);
    expect(replacement.receipt.toolName).toBe("hub_claim_workflow_task");
    expect(replacement.task.sourceReceiptIds).toContain(replacement.receipt.id);
    expect(() => store.completeWorkflowTask({ ...SCOPE, taskId: task.id, claimToken: lost.task.claimToken, now, safeResult: { summary: "stale worker" } }))
      .toThrow(/claim token does not match/);
    const terminalInput = { ...SCOPE, taskId: task.id, claimToken: replacement.task.claimToken, now: "2026-10-09T12:01:10.000Z" };
    const settled = terminalAction === "complete"
      ? store.completeWorkflowTask({ ...terminalInput, safeResult: { summary: "late evidence retained" } })
      : store.cancelWorkflowTask({ ...terminalInput, reason: "worker recovery closed explicitly" });
    expect(settled.task.status).toBe(terminalAction === "complete" ? "succeeded" : "cancelled");
    const after = store.snapshot();
    expect(after.delegationRecords.find((row) => row.id === task.delegationId)?.status).toBe(settled.task.status);
    expect(after.runs).toEqual(before.runs);
    expect(after.runEvents).toEqual(before.runEvents);
    expect(after.workflowTasks).toHaveLength(before.workflowTasks.length);
    expect(after.delegationRecords).toHaveLength(before.delegationRecords.length);
  });
});

describe("due sweeps preserve unresolved claim evidence", () => {
  it.each([
    { runner: "sync", updatedAt: "2026-10-09T12:30:00.000Z", state: "clock-before-state" },
    { runner: "async", updatedAt: "2026-10-09T12:30:00.000Z", state: "clock-before-state" },
    { runner: "sync", updatedAt: "unavailable", state: "invalid" },
    { runner: "async", updatedAt: "unavailable", state: "invalid" }
  ] as const)("keeps a $state lease unresolved through repeated $runner sweeps", async ({ runner, updatedAt, state }) => {
    const store = new InMemoryHubStore(createDemoDataset());
    const { schedule } = store.createWorkflowSchedule({ ...SCOPE, name: "Refused recovery", targetKind: "tool", targetToolName: "hub.get_context", intervalMinutes: 60, nextRunAt: NOW, now: NOW });
    const claimed = scheduleClaim(store, schedule.id, NOW);
    store.appendWorkflowSchedule({ ...claimed.plan.claimedSchedule, updatedAt });
    const before = structuredClone(store.snapshot());
    const now = "2026-10-09T12:20:00.000Z";
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const result = await (runner === "sync"
        ? store.runDueWorkflowSchedules({ ...SCOPE, now })
        : runDueWorkflowSchedulesViaStore(store, { ...SCOPE, now }));
      expect(result.ran).toHaveLength(0);
      expect(result.skipped).toHaveLength(1);
      expect(readWorkflowScheduleLease(result.skipped[0]!, { now })).toMatchObject({ state, owned: null, recoveryAction: "inspect" });
      expect(store.snapshot()).toEqual(before);
    }
  });
});

describe("schedule continuations across asynchronous admission", () => {
  function deferredCountStore(fail = false) {
    let resume!: () => void;
    const paused = new Promise<void>((resolve) => { resume = resolve; });
    class DeferredCountStore extends InMemoryHubStore {
      async countLedgerWindow(query: LedgerWindowCountQuery) {
        await paused;
        if (fail) throw new Error("Ledger count authority unavailable");
        return countHydratedLedgerWindow(this.snapshot(), query, Date.parse(query.since), Date.parse(query.until!));
      }
      // Exercise the same optional asynchronous runner entry point as a durable adapter,
      // retaining real in-memory claim planning, writes and materialization.
      async runWorkflowScheduleNowAtomic(input: Parameters<typeof runWorkflowScheduleNowViaStore>[1]) {
        const plan = planWorkflowScheduleRun(this.snapshot(), input);
        if (plan.kind !== "claim") throw new Error(`Fixture expected claim, got ${plan.kind}`);
        this.appendWorkflowSchedule(plan.claimedSchedule);
        return materializeClaimedWorkflowScheduleRunViaStore(this, input, plan.claimedSchedule, plan.key, plan.now);
      }
    }
    const store = new DeferredCountStore(createDemoDataset());
    const { schedule } = store.createWorkflowSchedule({ ...SCOPE, name: "Count before admission", targetKind: "metric-snapshot", intervalMinutes: 60, nextRunAt: NOW, now: NOW });
    return { store, schedule, resume };
  }

  it("admits no new materialization when an asynchronous read has spent the remaining lease", async () => {
    const { store, schedule, resume } = deferredCountStore();
    const claimed = scheduleClaim(store, schedule.id, NOW);
    const before = structuredClone(store.snapshot());
    const pending = materializeClaimedWorkflowScheduleRunViaStore(store, claimed.input, claimed.plan.claimedSchedule, claimed.plan.key, NOW);
    vi.advanceTimersByTime(15 * 60 * 1000);
    resume();
    expect(await pending).toMatchObject({ skipped: true, recovery: { state: "lease-expired", materialized: false } });
    expect(store.snapshot()).toEqual(before);
  });

  it("does not materialize or overwrite a replacement after an asynchronous read", async () => {
    const { store, schedule, resume } = deferredCountStore();
    const claimed = scheduleClaim(store, schedule.id, NOW);
    const pending = materializeClaimedWorkflowScheduleRunViaStore(store, claimed.input, claimed.plan.claimedSchedule, claimed.plan.key, NOW);
    const replacement = scheduleClaim(store, schedule.id, "2026-10-09T12:16:00.000Z");
    const before = structuredClone(store.snapshot());
    resume();
    expect(await pending).toMatchObject({ skipped: true, recovery: { state: "claim-lost", materialized: false }, schedule: { claimToken: replacement.plan.claimToken } });
    expect(store.snapshot()).toEqual(before);
  });

  it("does not clear or attach an old failure to a replacement claim during due-sweep containment", async () => {
    const { store, schedule, resume } = deferredCountStore(true);
    const pending = runDueWorkflowSchedulesViaStore(store, { ...SCOPE, now: NOW });
    scheduleClaim(store, schedule.id, "2026-10-09T12:16:00.000Z");
    const before = structuredClone(store.snapshot());
    resume();
    const result = await pending;
    expect(result.ran).toHaveLength(0);
    expect(result.skipped).toEqual([before.workflowSchedules.find((row) => row.id === schedule.id)]);
    expect(store.snapshot()).toEqual(before);
  });

  it("returns a committed late operation task without consuming the next slot's claim", async () => {
    let resume!: () => void;
    const paused = new Promise<void>((resolve) => { resume = resolve; });
    class DeferredOperationStore extends InMemoryHubStore {
      async openOperationCycleAtomic(input: OpenOperationCycleInput) {
        const opened = this.openOperationCycle(input);
        await paused;
        return opened;
      }
    }
    const store = new DeferredOperationStore(createDemoDataset());
    const operation = store.createOperation({ ...SCOPE, name: "Late operation result", objective: "Keep evidence", status: "active", kpis: [], now: NOW }).record;
    const { schedule } = store.createWorkflowSchedule({ ...SCOPE, name: "Late effect", targetKind: "operation", targetOperationId: operation.id, intervalMinutes: 60, nextRunAt: NOW, now: NOW });
    const claimed = scheduleClaim(store, schedule.id, NOW);
    const pending = materializeClaimedWorkflowScheduleRunViaStore(store, claimed.input, claimed.plan.claimedSchedule, claimed.plan.key, NOW);
    const next = planWorkflowScheduleRun(store.snapshot(), { ...claimed.input, dueAt: "2026-10-09T13:00:00.000Z", now: "2026-10-09T13:00:00.000Z" });
    if (next.kind !== "claim") throw new Error(`Fixture expected next-slot claim, got ${next.kind}`);
    store.appendWorkflowSchedule(next.claimedSchedule);
    const before = structuredClone(store.snapshot());
    resume();
    const result = await pending;
    expect(result.task).toBeDefined();
    expect(result).toMatchObject({ recovery: { state: "claim-lost", materialized: true }, schedule: { claimToken: next.claimToken } });
    expect(store.snapshot().workflowTasks.find((task) => task.id === result.task!.id)).toEqual(result.task);
    expect(store.snapshot()).toEqual(before);
  });
});
