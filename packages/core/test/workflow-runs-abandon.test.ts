import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { vi } from "vitest";
import { createDemoDataset } from "../src/fixtures.js";
import { InMemoryHubStore } from "../src/store.js";
import {
  abandonStalledWorkflowTaskOnStore,
  claimWorkflowTaskViaStore,
  evaluateWorkflowTaskStall,
  reapWorkflowRunsOnStore
} from "../src/workflow-runs.js";

const scope = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  surface: "codex" as const
};

const T0 = "2026-07-01T00:00:00.000Z";

function hoursAfterT0(hours: number): string {
  return new Date(Date.parse(T0) + hours * 3_600_000).toISOString();
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(T0));
});

afterEach(() => {
  vi.useRealTimers();
});

describe("evaluateWorkflowTaskStall", () => {
  it("flags a never-checked-in waiting_agent task past the threshold as stalled", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const delegated = store.delegateTask({
      ...scope,
      instructions: "never claimed zombie",
      assignedActorId: "agent_codex",
      assignedSurface: "codex"
    });
    const verdict = evaluateWorkflowTaskStall(store.snapshot(), delegated.task, {
      olderThanHours: 72,
      now: hoursAfterT0(100)
    });
    expect(verdict.stalled).toBe(true);
    if (verdict.stalled) {
      expect(verdict.evidence.status).toBe("waiting_agent");
      expect(verdict.evidence.reason).toMatch(/waiting_agent with no check-in for 100h \(never claimed\)/);
      expect(verdict.evidence.lastActivityAt).toBe(T0);
      expect(verdict.evidence.ageHours).toBe(100);
    }
  });

  it("holds a waiting_agent task within the threshold", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const delegated = store.delegateTask({
      ...scope,
      instructions: "fresh lane",
      assignedActorId: "agent_codex",
      assignedSurface: "codex"
    });
    const verdict = evaluateWorkflowTaskStall(store.snapshot(), delegated.task, {
      olderThanHours: 72,
      now: hoursAfterT0(10)
    });
    expect(verdict).toEqual({
      stalled: false,
      holdReason: "task showed activity 10h ago, within the 72h threshold"
    });
  });

  it("flags a running task with no claim (message check-in edge) once quiet past the threshold", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const delegated = store.delegateTask({
      ...scope,
      instructions: "checked in then died",
      assignedActorId: "agent_codex",
      assignedSurface: "codex"
    });
    const note = store.noteDelegationProgress({
      ...scope,
      taskId: delegated.task.id,
      note: "starting work",
      now: hoursAfterT0(1)
    });
    expect(note.checkedIn).toBe(true);
    const task = store.snapshot().workflowTasks.find((item) => item.id === delegated.task.id)!;
    expect(task.status).toBe("running");
    expect(task.claimToken).toBeUndefined();

    const held = evaluateWorkflowTaskStall(store.snapshot(), task, { olderThanHours: 72, now: hoursAfterT0(50) });
    expect(held.stalled).toBe(false);

    const verdict = evaluateWorkflowTaskStall(store.snapshot(), task, { olderThanHours: 72, now: hoursAfterT0(80) });
    expect(verdict.stalled).toBe(true);
    if (verdict.stalled) {
      expect(verdict.evidence.reason).toMatch(/running with no active claim lease and no activity for 79h/);
    }
  });

  it("counts a late check-in as activity even when the task row is older", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const delegated = store.delegateTask({
      ...scope,
      instructions: "delegate keeps messaging",
      assignedActorId: "agent_codex",
      assignedSurface: "codex"
    });
    store.noteDelegationProgress({
      ...scope,
      taskId: delegated.task.id,
      note: "still on it",
      now: hoursAfterT0(60)
    });
    const task = store.snapshot().workflowTasks.find((item) => item.id === delegated.task.id)!;
    // 100h after creation, but the check-in (updatedAt bump + delegate-authored run
    // event — progress notes mint no message row) is only 40h old — held.
    const verdict = evaluateWorkflowTaskStall(store.snapshot(), task, { olderThanHours: 72, now: hoursAfterT0(100) });
    expect(verdict.stalled).toBe(false);
    if (!verdict.stalled) expect(verdict.holdReason).toContain("40h ago");
  });

  it("holds a running task whose delegate keeps posting progress notes (run events, no message rows)", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const delegated = store.delegateTask({
      ...scope,
      instructions: "long autonomous lane",
      assignedActorId: "agent_delegate",
      assignedSurface: "codex"
    });
    const delegate = { workspaceId: scope.workspaceId, projectId: scope.projectId, actorId: "agent_delegate" };
    store.noteDelegationProgress({ ...delegate, taskId: delegated.task.id, note: "checking in", now: hoursAfterT0(1) });
    store.noteDelegationProgress({ ...delegate, taskId: delegated.task.id, note: "halfway", now: hoursAfterT0(40) });
    store.noteDelegationProgress({ ...delegate, taskId: delegated.task.id, note: "still going", now: hoursAfterT0(90) });
    const task = store.snapshot().workflowTasks.find((item) => item.id === delegated.task.id)!;
    // task.updatedAt froze at the T0+1h check-in; only the run events prove liveness.
    expect(task.status).toBe("running");
    expect(task.updatedAt).toBe(hoursAfterT0(1));

    const held = evaluateWorkflowTaskStall(store.snapshot(), task, { olderThanHours: 72, now: hoursAfterT0(95) });
    expect(held.stalled).toBe(false);
    if (!held.stalled) expect(held.holdReason).toContain("5h ago");

    // Once the notes stop, the same lane flags stalled after the threshold.
    const verdict = evaluateWorkflowTaskStall(store.snapshot(), task, { olderThanHours: 72, now: hoursAfterT0(170) });
    expect(verdict.stalled).toBe(true);
    if (verdict.stalled) expect(verdict.evidence.lastActivityAt).toBe(hoursAfterT0(90));
  });

  it("does not let a creator's timeline annotation reset the delegate's liveness clock", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const delegated = store.delegateTask({
      ...scope,
      instructions: "creator annotates, delegate silent",
      assignedActorId: "agent_delegate",
      assignedSurface: "codex"
    });
    store.noteDelegationProgress({
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      actorId: "agent_delegate",
      taskId: delegated.task.id,
      note: "checking in",
      now: hoursAfterT0(1)
    });
    // The orchestrator (creator) annotates the timeline much later.
    store.noteDelegationProgress({
      ...scope,
      taskId: delegated.task.id,
      note: "orchestrator note: still waiting on this lane",
      now: hoursAfterT0(80)
    });
    const task = store.snapshot().workflowTasks.find((item) => item.id === delegated.task.id)!;
    const verdict = evaluateWorkflowTaskStall(store.snapshot(), task, { olderThanHours: 72, now: hoursAfterT0(85) });
    expect(verdict.stalled).toBe(true);
    if (verdict.stalled) expect(verdict.evidence.lastActivityAt).toBe(hoursAfterT0(1));
  });

  it("holds a running task while its claim lease is active, then flags it after expiry + quiet period", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const delegated = store.delegateTask({
      ...scope,
      instructions: "claimed then died",
      assignedActorId: "agent_codex",
      assignedSurface: "codex"
    });
    await claimWorkflowTaskViaStore(store, {
      ...scope,
      taskId: delegated.task.id,
      leaseSeconds: 3600
    });
    const claimed = store.snapshot().workflowTasks.find((item) => item.id === delegated.task.id)!;
    expect(claimed.status).toBe("running");
    expect(claimed.claimToken).toBeDefined();

    const heldByLease = evaluateWorkflowTaskStall(store.snapshot(), claimed, {
      olderThanHours: 0,
      now: hoursAfterT0(0.5)
    });
    expect(heldByLease.stalled).toBe(false);
    if (!heldByLease.stalled) expect(heldByLease.holdReason).toContain("active claim lease");

    const verdict = evaluateWorkflowTaskStall(store.snapshot(), claimed, {
      olderThanHours: 72,
      now: hoursAfterT0(80)
    });
    expect(verdict.stalled).toBe(true);
  });

  it.each([
    ["missing expiry", { claimToken: "partial-token", claimLeaseExpiresAt: undefined }],
    ["malformed expiry", { claimToken: "partial-token", claimLeaseExpiresAt: "not-an-instant" }],
    ["tokenless partial claim", { claimToken: undefined, claimLeaseExpiresAt: hoursAfterT0(1) }]
  ])("holds %s claims during direct abandonment and reap", (_label, claim) => {
    const makeStore = () => {
      const store = new InMemoryHubStore(createDemoDataset());
      const delegated = store.delegateTask({
        ...scope,
        instructions: "claim state needs inspection",
        assignedActorId: "agent_codex",
        assignedSurface: "codex"
      });
      store.appendWorkflowTask({ ...delegated.task, status: "running", claimedByActorId: "agent_codex", ...claim });
      return { store, taskId: delegated.task.id, runId: delegated.run.id };
    };

    const direct = makeStore();
    const receiptCount = direct.store.snapshot().receipts.length;
    expect(() => abandonStalledWorkflowTaskOnStore(direct.store, {
      ...scope, taskId: direct.taskId, olderThanHours: 72, now: hoursAfterT0(100)
    })).toThrow(/claim lease is unresolved/);
    expect(direct.store.snapshot().workflowTasks.find((task) => task.id === direct.taskId)).toMatchObject({
      status: "running", ...claim
    });
    expect(direct.store.snapshot().receipts).toHaveLength(receiptCount);

    for (const dryRun of [true, false]) {
      const reaped = makeStore();
      const result = reapWorkflowRunsOnStore(reaped.store, {
        ...scope, runIds: [reaped.runId], abandonStalled: true, olderThanHours: 72, now: hoursAfterT0(100), dryRun
      });
      expect(result).toMatchObject({ reapable: 0, reaped: 0, abandonable: [], abandonedTaskIds: [] });
      expect(reaped.store.snapshot().workflowTasks.find((task) => task.id === reaped.taskId)?.status).toBe("running");
      expect(reaped.store.snapshot().runs.find((run) => run.id === reaped.runId)?.status).toBe("running");
    }
  });

  it("never flags a waiting_approval task regardless of age", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const created = store.createWorkflowTask({
      ...scope,
      kind: "delegation",
      title: "needs human approval",
      assignedActorId: "agent_codex",
      requiresApproval: true,
      approvalReason: "test gate"
    });
    expect(created.task.status).toBe("waiting_approval");
    const verdict = evaluateWorkflowTaskStall(store.snapshot(), created.task, {
      olderThanHours: 1,
      now: hoursAfterT0(10_000)
    });
    expect(verdict).toEqual({
      stalled: false,
      holdReason: "task is waiting on a human approval gate; never abandoned automatically"
    });
  });

  it("reports terminal tasks as non-stalled", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const delegated = store.delegateTask({
      ...scope,
      instructions: "finished lane",
      assignedActorId: "agent_codex",
      assignedSurface: "codex"
    });
    store.completeWorkflowTask({ ...scope, taskId: delegated.task.id, safeResult: { done: true } });
    const task = store.snapshot().workflowTasks.find((item) => item.id === delegated.task.id)!;
    const verdict = evaluateWorkflowTaskStall(store.snapshot(), task, { olderThanHours: 1, now: hoursAfterT0(100) });
    expect(verdict).toEqual({ stalled: false, holdReason: "task is already terminal (succeeded)" });
  });
});

describe("abandonStalledWorkflowTaskOnStore", () => {
  it("abandons a never-claimed lane with evidence receipt and settles its single-task run", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const delegated = store.delegateTask({
      ...scope,
      instructions: "dead lane",
      assignedActorId: "agent_codex",
      assignedSurface: "codex"
    });
    const result = abandonStalledWorkflowTaskOnStore(store, {
      ...scope,
      taskId: delegated.task.id,
      olderThanHours: 72,
      now: hoursAfterT0(100)
    });

    expect(result.task.status).toBe("cancelled");
    expect(result.task.cancelReason).toMatch(/^abandoned: waiting_agent with no check-in/);
    expect(result.receipt.toolName).toBe("hub_abandon_workflow_task");
    expect(result.receipt.metadata).toMatchObject({
      abandoned: true,
      previousStatus: "waiting_agent",
      olderThanHours: 72,
      lastActivityAt: T0
    });
    expect(result.evidence.taskId).toBe(delegated.task.id);

    // Delegation record synced to cancelled.
    const delegation = store.snapshot().delegationRecords.find((item) => item.id === result.task.delegationId);
    expect(delegation?.status).toBe("cancelled");

    // Run settled (cancelled) with the abandon accounting in the settlement reason.
    expect(result.settlement?.settled).toBe(true);
    expect(result.settlement?.status).toBe("cancelled");
    expect(result.settlement?.reason).toContain("1 of 1 workflow task(s) abandoned as stalled");
    const run = store.snapshot().runs.find((item) => item.id === delegated.run.id);
    expect(run?.status).toBe("cancelled");

    // Run event trail: the abandonment itself.
    expect(store.snapshot().runEvents).toContainEqual(expect.objectContaining({
      runId: delegated.run.id,
      eventType: "DelegationResult",
      status: "cancelled",
      title: `${delegated.task.title} abandoned`
    }));
  });

  it("throws with the hold reason when the task is not stalled", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const delegated = store.delegateTask({
      ...scope,
      instructions: "fresh lane",
      assignedActorId: "agent_codex",
      assignedSurface: "codex"
    });
    expect(() =>
      abandonStalledWorkflowTaskOnStore(store, {
        ...scope,
        taskId: delegated.task.id,
        olderThanHours: 72,
        now: hoursAfterT0(1)
      })
    ).toThrow(/is not stalled: task showed activity 1h ago, within the 72h threshold\./);
    expect(store.snapshot().workflowTasks.find((item) => item.id === delegated.task.id)?.status).toBe("waiting_agent");
  });

  it("throws on a missing task", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    expect(() =>
      abandonStalledWorkflowTaskOnStore(store, {
        ...scope,
        taskId: "00000000-0000-0000-0000-000000000000",
        olderThanHours: 72,
        now: hoursAfterT0(100)
      })
    ).toThrow(/not found in scope/);
  });

  it("leaves the run open when settleRun is false", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const delegated = store.delegateTask({
      ...scope,
      instructions: "abandon without settle",
      assignedActorId: "agent_codex",
      assignedSurface: "codex"
    });
    const result = abandonStalledWorkflowTaskOnStore(store, {
      ...scope,
      taskId: delegated.task.id,
      olderThanHours: 72,
      settleRun: false,
      now: hoursAfterT0(100)
    });
    expect(result.settlement).toBeUndefined();
    expect(store.snapshot().runs.find((item) => item.id === delegated.run.id)?.status).toBe("running");
  });

  it("settles a fan-out batch run once its dead children are abandoned, despite fanout join semantics", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const batch = store.delegateBatch({
      ...scope,
      items: [
        { instructions: "child ok", assignedActorId: "agent_a" },
        { instructions: "child dead 1", assignedActorId: "agent_b" },
        { instructions: "child dead 2", assignedActorId: "agent_c" }
      ]
    });
    store.completeWorkflowTask({
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      actorId: "agent_a",
      taskId: batch.items[0]!.task.id,
      safeResult: { done: true }
    });

    const first = abandonStalledWorkflowTaskOnStore(store, {
      ...scope,
      taskId: batch.items[1]!.task.id,
      olderThanHours: 72,
      now: hoursAfterT0(100)
    });
    // One dead sibling still open — run must stay held.
    expect(first.settlement?.settled).toBe(false);
    expect(store.snapshot().runs.find((item) => item.id === batch.parentRun.id)?.status).toBe("running");

    const second = abandonStalledWorkflowTaskOnStore(store, {
      ...scope,
      taskId: batch.items[2]!.task.id,
      olderThanHours: 72,
      now: hoursAfterT0(100)
    });
    expect(second.settlement?.settled).toBe(true);
    expect(second.settlement?.status).toBe("cancelled");
    expect(second.settlement?.reason).toContain("abandoned as stalled");
    expect(store.snapshot().runs.find((item) => item.id === batch.parentRun.id)?.status).toBe("cancelled");
  });
});

describe("orphan lanes under terminal runs (sealed timeline)", () => {
  // Live repro 2026-07-02: task 5e1fee7f sat waiting_agent under an already-succeeded run;
  // cancel wrote the receipt + task update, then recordRunEvent threw on the sealed run —
  // a partial success reported as an error. Both terminal paths must skip the event (the
  // receipt is the durable evidence) instead of throwing mid-write.
  it("cancels an orphan lane without throwing and without touching the sealed run", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const delegated = store.delegateTask({
      ...scope,
      instructions: "orphan lane",
      assignedActorId: "agent_codex",
      assignedSurface: "codex"
    });
    store.finishRun({ ...scope, runId: delegated.run.id, summary: "closed out-of-band" });
    expect(store.snapshot().runs.find((item) => item.id === delegated.run.id)?.status).toBe("succeeded");
    const eventsBefore = store.snapshot().runEvents.filter((event) => event.runId === delegated.run.id).length;

    const result = store.cancelWorkflowTask({
      ...scope,
      taskId: delegated.task.id,
      reason: "abandoned: orphan lane"
    });
    expect(result.task.status).toBe("cancelled");
    const snapshot = store.snapshot();
    expect(snapshot.runs.find((item) => item.id === delegated.run.id)?.status).toBe("succeeded");
    expect(snapshot.runEvents.filter((event) => event.runId === delegated.run.id).length).toBe(eventsBefore);
  });

  it("completes an orphan lane without throwing and without touching the sealed run", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const delegated = store.delegateTask({
      ...scope,
      instructions: "orphan completion",
      assignedActorId: "agent_codex",
      assignedSurface: "codex"
    });
    store.finishRun({ ...scope, runId: delegated.run.id, summary: "closed out-of-band" });
    expect(store.snapshot().runs.find((item) => item.id === delegated.run.id)?.status).toBe("succeeded");
    const eventsBefore = store.snapshot().runEvents.filter((event) => event.runId === delegated.run.id).length;

    const result = store.completeWorkflowTask({
      ...scope,
      taskId: delegated.task.id,
      safeResult: { done: true }
    });

    expect(result.task.status).toBe("succeeded");
    expect(result.receipt.toolName).toBe("hub_complete_workflow_task");
    const snapshot = store.snapshot();
    expect(snapshot.runs.find((item) => item.id === delegated.run.id)?.status).toBe("succeeded");
    expect(snapshot.runEvents.filter((event) => event.runId === delegated.run.id).length).toBe(eventsBefore);
  });

  it("abandons an orphan lane without throwing; settlement stays undefined", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const delegated = store.delegateTask({
      ...scope,
      instructions: "orphan lane, stalled",
      assignedActorId: "agent_codex",
      assignedSurface: "codex"
    });
    store.finishRun({ ...scope, runId: delegated.run.id, summary: "closed out-of-band" });
    const eventsBefore = store.snapshot().runEvents.filter((event) => event.runId === delegated.run.id).length;

    const result = abandonStalledWorkflowTaskOnStore(store, {
      ...scope,
      taskId: delegated.task.id,
      olderThanHours: 72,
      now: hoursAfterT0(100)
    });
    expect(result.task.status).toBe("cancelled");
    expect(result.task.cancelReason).toMatch(/^abandoned:/);
    expect(result.receipt.toolName).toBe("hub_abandon_workflow_task");
    expect(result.settlement).toBeUndefined();
    const snapshot = store.snapshot();
    expect(snapshot.runs.find((item) => item.id === delegated.run.id)?.status).toBe("succeeded");
    expect(snapshot.runEvents.filter((event) => event.runId === delegated.run.id).length).toBe(eventsBefore);
  });
});

describe("reapWorkflowRunsOnStore abandon lane", () => {
  it("requires olderThanHours when abandonStalled is set", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    expect(() =>
      reapWorkflowRunsOnStore(store, { ...scope, abandonStalled: true })
    ).toThrow(/abandonStalled requires olderThanHours/);
  });

  it("keeps the default path byte-compatible: no abandon fields populated, live-task runs held", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const live = store.delegateTask({
      ...scope,
      instructions: "still live",
      assignedActorId: "agent_codex",
      assignedSurface: "codex"
    });
    const result = reapWorkflowRunsOnStore(store, { ...scope, olderThanHours: 72, now: hoursAfterT0(100) });
    expect(result.abandonable).toEqual([]);
    expect(result.abandonedTaskIds).toEqual([]);
    expect(result.ids).not.toContain(live.run.id);
    expect(store.snapshot().runs.find((item) => item.id === live.run.id)?.status).toBe("running");
  });

  it("dry-run lists abandonable evidence and predicted settlements without writing", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const zombie = store.delegateTask({
      ...scope,
      instructions: "dead lane",
      assignedActorId: "agent_codex",
      assignedSurface: "codex"
    });
    const before = store.snapshot();
    const result = reapWorkflowRunsOnStore(store, {
      ...scope,
      abandonStalled: true,
      olderThanHours: 72,
      dryRun: true,
      now: hoursAfterT0(100)
    });
    expect(result.dryRun).toBe(true);
    expect(result.abandonable.map((item) => item.taskId)).toContain(zombie.task.id);
    expect(result.abandonedTaskIds).toEqual([]);
    expect(result.candidates).toContainEqual(expect.objectContaining({
      runId: zombie.run.id,
      status: "cancelled",
      reason: expect.stringContaining("would be abandoned as stalled")
    }));
    expect(result.settlements).toEqual([]);
    // No mutation: task and run untouched.
    const after = store.snapshot();
    expect(after.workflowTasks.find((item) => item.id === zombie.task.id)?.status).toBe("waiting_agent");
    expect(after.runs.find((item) => item.id === zombie.run.id)?.status).toBe("running");
    expect(after.receipts.length).toBe(before.receipts.length);
  });

  it("abandons stalled lanes, settles their runs, and reports truthful counters", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const zombie = store.delegateTask({
      ...scope,
      instructions: "dead lane",
      assignedActorId: "agent_codex",
      assignedSurface: "codex"
    });
    // The fresh lane is created 90h later, so at now=T0+100h it is only 10h old.
    vi.setSystemTime(new Date(hoursAfterT0(90)));
    const fresh = store.delegateTask({
      ...scope,
      instructions: "fresh lane",
      assignedActorId: "agent_codex",
      assignedSurface: "codex"
    });

    const result = reapWorkflowRunsOnStore(store, {
      ...scope,
      abandonStalled: true,
      olderThanHours: 72,
      now: hoursAfterT0(100)
    });

    expect(result.abandonedTaskIds).toEqual([zombie.task.id]);
    expect(result.ids).toContain(zombie.run.id);
    expect(result.ids).not.toContain(fresh.run.id);
    // Counter invariants (demo fixtures may add their own age-reapable runs):
    // every candidate settled, and the zombie's settlement is among them.
    expect(result.reaped).toBe(result.candidates.length);
    expect(result.settlements.filter((item) => item.settled).map((item) => item.run.id)).toContain(zombie.run.id);
    expect(result.scanned).toBeGreaterThanOrEqual(2);

    const snapshot = store.snapshot();
    expect(snapshot.workflowTasks.find((item) => item.id === zombie.task.id)?.status).toBe("cancelled");
    expect(snapshot.runs.find((item) => item.id === zombie.run.id)?.status).toBe("cancelled");
    expect(snapshot.workflowTasks.find((item) => item.id === fresh.task.id)?.status).toBe("waiting_agent");
    expect(snapshot.runs.find((item) => item.id === fresh.run.id)?.status).toBe("running");
  });

  it("abandons the mixed fan-out batch (succeeded siblings + dead lanes) and settles it in one pass", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const batch = store.delegateBatch({
      ...scope,
      items: [
        { instructions: "child ok", assignedActorId: "agent_a" },
        { instructions: "child dead 1", assignedActorId: "agent_b" },
        { instructions: "child dead 2", assignedActorId: "agent_c" }
      ]
    });
    store.completeWorkflowTask({
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      actorId: "agent_a",
      taskId: batch.items[0]!.task.id,
      safeResult: { done: true }
    });

    const result = reapWorkflowRunsOnStore(store, {
      ...scope,
      abandonStalled: true,
      olderThanHours: 72,
      now: hoursAfterT0(100)
    });

    expect(result.abandonedTaskIds.sort()).toEqual(
      [batch.items[1]!.task.id, batch.items[2]!.task.id].sort()
    );
    expect(result.ids).toContain(batch.parentRun.id);
    const run = store.snapshot().runs.find((item) => item.id === batch.parentRun.id);
    expect(run?.status).toBe("cancelled");
    // The succeeded sibling keeps its result — abandon never rewrites terminal work.
    expect(store.snapshot().workflowTasks.find((item) => item.id === batch.items[0]!.task.id)?.status).toBe("succeeded");
  });
});
