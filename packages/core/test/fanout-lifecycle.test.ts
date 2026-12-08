import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { computeDelegationWatchSignal, DELEGATION_WATCH_SAFE_RESULT_MAX_BYTES } from "../src/delegation-watch.js";
import { buildFleetOverview } from "../src/fleet.js";
import { createDemoDataset } from "../src/fixtures.js";
import { InMemoryHubStore, JsonlHubStore } from "../src/store.js";
import { DELEGATE_BATCH_MAX_ITEMS, delegateTaskOnStore, prepareDelegateBatchOnStore, type DelegateBatchInput } from "../src/delegation.js";
import { abandonStalledWorkflowTaskOnStore, reapWorkflowRunsOnStore, type JoinPolicy } from "../src/workflow-runs.js";
import { buildRunEventRecord } from "../src/run-events.js";

const scope = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "codex" as const };
const now = "2026-10-09T12:00:00.000Z";

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date(now)); });
afterEach(() => { vi.useRealTimers(); });

function batch(store: InMemoryHubStore, joinPolicy?: JoinPolicy, extra: Partial<DelegateBatchInput> = {}) {
  return store.delegateBatch({ ...scope, joinPolicy, items: [{ instructions: "A" }, { instructions: "B" }], ...extra });
}

function fleet(store: InMemoryHubStore, fanOutGroupId: string) {
  const dataset = store.snapshot();
  const view = buildFleetOverview({ ...scope, tasks: dataset.workflowTasks, runs: dataset.runs, runEvents: dataset.runEvents });
  return [...view.active, ...view.settled].find((group) => group.fanOutGroupId === fanOutGroupId)!;
}

function complete(store: InMemoryHubStore, taskId: string, status: "succeeded" | "failed" | "blocked" = "succeeded") {
  return store.completeWorkflowTask({ ...scope, taskId, status, safeResult: { summary: status } });
}

function joinGroup(store: InMemoryHubStore, group: ReturnType<typeof batch>, joinPolicy: JoinPolicy) {
  return store.joinFanout({ ...scope, runId: group.parentRun.id, fanOutGroupId: group.fanOutGroupId, joinPolicy });
}

function fabricatedSettlement(group: ReturnType<typeof batch>, joinPolicy: JoinPolicy, requireFleetVerification = false) {
  return { ...scope, runId: group.parentRun.id, eventType: "FanoutJoined" as const,
    idempotencyKey: `fanout:${group.fanOutGroupId}:joined`, safePayload: {
      fanOutGroupId: group.fanOutGroupId, joinPolicy, settled: true, settlementStatus: "succeeded",
      childCount: group.items.length, taskIds: group.items.map((item) => item.task.id),
      ...(joinPolicy !== "all" ? { winnerTaskIds: [group.items[0]!.task.id] } : {}),
      ...(requireFleetVerification ? { requireFleetVerification, fleetVerification: { ready: true } } : {})
    } };
}

describe("declared fan-out decision and remaining work", () => {
  it.each(["complete", "cancel", "abandon"] as const)("retains a late %s write when prior settlement children are windowed out", (verb) => {
    const store = new InMemoryHubStore(createDemoDataset());
    const parent = store.startRun({ ...scope, title: "Shared open parent" }).run;
    store.delegateTask({ ...scope, runId: parent.id, instructions: "Manual work keeps parent open" });
    const group = batch(store, "quorum:1", { runId: parent.id });
    complete(store, group.items[0]!.task.id);
    const joined = store.snapshot().runEvents.find((event) => event.eventType === "FanoutJoined" &&
      event.safePayload?.fanOutGroupId === group.fanOutGroupId)!;
    const beforeJoin = structuredClone(joined);
    store.snapshot().workflowTasks = store.snapshot().workflowTasks.filter((task) => task.id !== group.items[0]!.task.id);
    const late = group.items[1]!.task;
    const write = () => verb === "complete" ? complete(store, late.id)
      : verb === "cancel" ? store.cancelWorkflowTask({ ...scope, taskId: late.id, reason: "late cancel" })
      : abandonStalledWorkflowTaskOnStore(store, { ...scope, taskId: late.id, olderThanHours: 0 });
    expect(write).not.toThrow();
    expect(store.snapshot().workflowTasks.find((task) => task.id === late.id)?.status).toBe(verb === "complete" ? "succeeded" : "cancelled");
    expect(store.snapshot().runEvents.find((event) => event.id === joined.id)).toEqual(beforeJoin);
    expect(store.snapshot().runs.find((run) => run.id === parent.id)?.status).toBe("running");
    expect(() => joinGroup(store, group, "quorum:1")).toThrow(/incomplete settlement evidence/);
  });

  it("does not resurrect a terminal declared fleet after every child leaves the task window", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const group = batch(store, "all");
    for (const item of group.items) complete(store, item.task.id);
    expect(fleet(store, group.fanOutGroupId)).toMatchObject({ status: "settled", outcome: "succeeded" });
    const dataset = store.snapshot();
    expect(dataset.runs.find((run) => run.id === group.parentRun.id)?.status).toBe("succeeded");
    const view = buildFleetOverview({ ...scope, tasks: [], runs: dataset.runs, runEvents: dataset.runEvents });
    expect(view.active.some((fleet) => fleet.fanOutGroupId === group.fanOutGroupId)).toBe(false);
    expect(view.stats.activeFleets).toBe(0);
  });

  it("settles a project child group on an existing global parent", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const parent = store.startRun({ ...scope, projectId: undefined, title: "Global parent" }).run;
    const group = batch(store, "all", { runId: parent.id });
    for (const item of group.items) complete(store, item.task.id);
    expect(store.snapshot().runs.find((run) => run.id === parent.id)?.status).toBe("succeeded");
    expect(joinGroup(store, group, "all").settled).toBe(true);
    expect(fleet(store, group.fanOutGroupId)).toMatchObject({ outcome: "succeeded", join: { evidence: "event" } });
  });

  it.each([undefined, "undeclared-other-project"])("holds a global parent with manual work in another project (%s)", (fanOutGroupId) => {
    const store = new InMemoryHubStore(createDemoDataset());
    const parent = store.startRun({ ...scope, projectId: undefined, title: "Global parent with mixed work" }).run;
    const manual = store.delegateTask({ ...scope, projectId: "proj_avenoxos", runId: parent.id,
      fanOutGroupId, instructions: "Manual work in another project" });
    const group = batch(store, "all", { runId: parent.id });
    for (const item of group.items) complete(store, item.task.id);

    expect(store.snapshot().runs.find((run) => run.id === parent.id)?.status).toBe("running");
    expect(joinGroup(store, group, "all").settled).toBe(true);
    expect(store.snapshot().runs.find((run) => run.id === parent.id)?.status).toBe("running");
    expect(store.snapshot().workflowTasks.find((task) => task.id === manual.task.id)?.status).toBe("waiting_agent");
  });

  it("does not admit a foreign-project child as evidence for a project parent", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const group = batch(store, "all");
    for (const item of group.items) complete(store, item.task.id);
    store.snapshot().workflowTasks.find((task) => task.id === group.items[1]!.task.id)!.projectId = "proj_avenoxos";
    expect(() => joinGroup(store, group, "all")).toThrow(/incomplete settlement evidence/);
    expect(fleet(store, group.fanOutGroupId).join).toMatchObject({ settled: false, evidence: "missing" });
  });

  it("adopts a fully hydrated manual project group on a global parent", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const parent = store.startRun({ ...scope, projectId: undefined, title: "Global manual parent" }).run;
    const prior = store.delegateTask({ ...scope, runId: parent.id, fanOutGroupId: "global-manual-group", instructions: "Finished manual work" });
    complete(store, prior.task.id);
    const group = batch(store, "first-success", { runId: parent.id, fanOutGroupId: "global-manual-group",
      items: [{ instructions: "New manual sibling" }] });
    expect(store.snapshot().runs.find((run) => run.id === parent.id)?.status).toBe("succeeded");
    expect(joinGroup(store, group, "first-success").winnerTaskId).toBe(prior.task.id);
    expect(store.snapshot().workflowTasks.find((task) => task.id === group.items[0]!.task.id)?.status).toBe("cancelled");
  });

  it("reports a first-success fleet as succeeded while retaining cancelled sibling evidence", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const group = batch(store, "first-success");
    complete(store, group.items[0]!.task.id);
    expect(fleet(store, group.fanOutGroupId)).toMatchObject({
      status: "settled", outcome: "succeeded",
      join: { settled: true, status: "succeeded", evidence: "event", winnerTaskIds: [group.items[0]!.task.id], openTaskIds: [] },
      statusCounts: { succeeded: 1, cancelled: 1 }
    });
    const before = structuredClone(store.snapshot());
    expect(() => complete(store, group.items[1]!.task.id)).toThrow(/is cancelled/);
    expect(store.snapshot()).toEqual(before);
  });

  it("keeps quorum outcome stable and shows outstanding work before and after a late failure", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const group = batch(store, "quorum:1");
    complete(store, group.items[0]!.task.id);
    expect(fleet(store, group.fanOutGroupId)).toMatchObject({
      status: "live", outcome: "succeeded",
      join: { settled: true, status: "succeeded", openTaskIds: [group.items[1]!.task.id] }
    });
    const settled = joinGroup(store, group, "quorum:1").event;
    complete(store, group.items[1]!.task.id, "failed");
    expect(fleet(store, group.fanOutGroupId)).toMatchObject({ status: "settled", outcome: "succeeded", join: { openTaskIds: [] } });
    expect(joinGroup(store, group, "quorum:1").event).toEqual(settled);
    expect(joinGroup(store, group, "quorum:1").children[1]).toMatchObject({ status: "failed", safeResult: { summary: "failed" } });
  });

  it("abandons a late quorum child without reopening a sealed decision when its event is windowed out", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const group = batch(store, "quorum:1");
    complete(store, group.items[0]!.task.id);
    store.snapshot().runEvents = store.snapshot().runEvents.filter((event) =>
      event.runId !== group.parentRun.id || event.eventType !== "FanoutJoined");
    const parent = structuredClone(store.snapshot().runs.find((run) => run.id === group.parentRun.id)!);
    const events = structuredClone(store.snapshot().runEvents);
    expect(parent.status).toBe("succeeded");
    vi.setSystemTime(new Date(Date.parse(now) + 100 * 3_600_000));

    const abandoned = abandonStalledWorkflowTaskOnStore(store, {
      ...scope, taskId: group.items[1]!.task.id, olderThanHours: 72
    });

    expect(abandoned.task).toMatchObject({ status: "cancelled", cancelReason: expect.stringContaining("abandoned:") });
    expect(abandoned.receipt.metadata).toMatchObject({ abandoned: true, ageHours: 100 });
    expect(abandoned.settlement).toBeUndefined();
    expect(store.snapshot().runs.find((run) => run.id === parent.id)).toEqual(parent);
    expect(store.snapshot().runEvents).toEqual(events);
    expect(fleet(store, group.fanOutGroupId)).toMatchObject({
      status: "settled", outcome: "succeeded", join: { settled: true, evidence: "run-summary", openTaskIds: [] }
    });
  });

  it("keeps shared-parent group outcomes separate and reports missing evidence instead of borrowing", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const a = batch(store, "first-success");
    const b = batch(store, "all", { runId: a.parentRun.id, items: [{ instructions: "B group first" }, { instructions: "B group second" }] });
    complete(store, a.items[0]!.task.id);
    expect(fleet(store, a.fanOutGroupId).outcome).toBe("succeeded");
    expect(fleet(store, b.fanOutGroupId).outcome).toBeUndefined();
    for (const item of b.items) complete(store, item.task.id);
    store.snapshot().runEvents = store.snapshot().runEvents.filter((event) => event.eventType !== "FanoutJoined");
    expect(fleet(store, b.fanOutGroupId)).toMatchObject({ outcome: "succeeded", join: { evidence: "run-summary" } });
    expect(fleet(store, a.fanOutGroupId)).toMatchObject({ join: { settled: false, evidence: "missing" } });
    expect(fleet(store, a.fanOutGroupId).outcome).toBeUndefined();
  });

  it.each(["all", "first-success", "quorum:1"] as JoinPolicy[])("refuses to extend a settled %s group before writing any new lineage", (joinPolicy) => {
    const store = new InMemoryHubStore(createDemoDataset());
    const group = batch(store, joinPolicy);
    batch(store, "all", { runId: group.parentRun.id, items: [{ instructions: "Other group remains open" }] });
    complete(store, group.items[0]!.task.id);
    if (joinPolicy === "all") complete(store, group.items[1]!.task.id);
    const before = structuredClone(store.snapshot());
    expect(() => batch(store, joinPolicy, { runId: group.parentRun.id, fanOutGroupId: group.fanOutGroupId,
      items: [{ instructions: "Work after this group settled" }] })).toThrow(/already settled.*new fanOutGroupId/);
    expect(store.snapshot()).toEqual(before);
    expect(fleet(store, group.fanOutGroupId).join).toMatchObject({ settled: true, status: "succeeded", evidence: "event" });
  });

  it.each(["delegate", "task"] as const)("refuses a new %s child in a settled group without the batch wrapper", (method) => {
    const store = new InMemoryHubStore(createDemoDataset());
    const group = batch(store, "first-success");
    batch(store, "all", { runId: group.parentRun.id, items: [{ instructions: "Other group remains open" }] });
    complete(store, group.items[0]!.task.id);
    const before = structuredClone(store.snapshot());
    const linked = { ...scope, runId: group.parentRun.id, fanOutGroupId: group.fanOutGroupId };
    expect(() => method === "delegate"
      ? store.delegateTask({ ...linked, instructions: "Added directly after settlement" })
      : store.createWorkflowTask({ ...linked, kind: "delegation", title: "Added directly after settlement" }))
      .toThrow(/already settled.*new fanOutGroupId/);
    expect(store.snapshot()).toEqual(before);
  });

  it("refuses extension when the prior group's settlement history is windowed out", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const group = batch(store, "first-success");
    batch(store, "all", { runId: group.parentRun.id, items: [{ instructions: "Other group remains open" }] });
    complete(store, group.items[0]!.task.id);
    store.snapshot().runEvents = store.snapshot().runEvents.filter((event) =>
      event.runId !== group.parentRun.id || event.eventType !== "FanoutJoined");
    const before = structuredClone(store.snapshot());
    expect(() => batch(store, "first-success", { runId: group.parentRun.id, fanOutGroupId: group.fanOutGroupId,
      items: [{ instructions: "Cannot infer that an old group is open" }] })).toThrow(/incomplete settlement history/);
    expect(store.snapshot()).toEqual(before);
  });

  it("does not reinterpret a legacy collection event as settlement after a declaration", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const old = batch(store);
    for (const item of old.items) complete(store, item.task.id, "failed");
    const collected = joinGroup(store, old, "first-success").event;
    expect(collected.safePayload?.settled).toBeUndefined();
    const declared = batch(store, "first-success", {
      runId: old.parentRun.id, fanOutGroupId: old.fanOutGroupId, items: [{ instructions: "New candidate" }]
    });
    expect(fleet(store, old.fanOutGroupId).join?.settled).toBe(false);
    expect(() => joinGroup(store, declared, "first-success")).toThrow(/cannot be joined until all children are terminal/);
    complete(store, declared.items[0]!.task.id, "failed");
    const joined = joinGroup(store, declared, "first-success");
    expect(joined.event.safePayload).toMatchObject({ settled: true, settlementStatus: "failed" });
    expect(joined.event.id).not.toBe(collected.id);
    expect(store.snapshot().runEvents.find((event) => event.id === collected.id)).toEqual(collected);
    expect(store.snapshot().runs.find((run) => run.id === old.parentRun.id)?.status).toBe("failed");
  });

  it("rejects malformed settlement evidence instead of defaulting to success", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const group = batch(store, "first-success");
    complete(store, group.items[0]!.task.id);
    const event = store.snapshot().runEvents.find((row) => row.eventType === "FanoutJoined" && row.runId === group.parentRun.id)!;
    delete event.safePayload!.settlementStatus;
    expect(() => joinGroup(store, group, "first-success")).toThrow(/settlement evidence/i);
    expect(fleet(store, group.fanOutGroupId)).toMatchObject({ join: { settled: false, evidence: "invalid" } });
  });

  it.each([false, true])("refuses an all join with incomplete child evidence, strict=%s", (requireFleetVerification) => {
    const store = new InMemoryHubStore(createDemoDataset());
    const group = batch(store, "all");
    for (const item of group.items) complete(store, item.task.id);
    store.snapshot().workflowTasks = store.snapshot().workflowTasks.filter((task) => task.id !== group.items[1]!.task.id);
    expect(() => store.joinFanout({ ...scope, runId: group.parentRun.id, fanOutGroupId: group.fanOutGroupId,
      joinPolicy: "all", requireFleetVerification })).toThrow(/incomplete settlement evidence/);
    expect(fleet(store, group.fanOutGroupId)).toMatchObject({ join: { evidence: "missing", settled: false } });
  });

  it.each([false, true])("does not make the first settlement from a partial all-group snapshot, strict=%s", (required) => {
    const store = new InMemoryHubStore(createDemoDataset());
    const group = verifiedBatch(store, required);
    const hidden = store.snapshot().workflowTasks.find((task) => task.id === group.items[1]!.task.id)!;
    store.snapshot().workflowTasks = store.snapshot().workflowTasks.filter((task) => task.id !== hidden.id);
    store.completeWorkflowTask({ ...scope, taskId: group.items[0]!.task.id, safeResult: executorResult() });
    expect(store.snapshot().runs.find((run) => run.id === group.parentRun.id)?.status).toBe("running");
    expect(store.snapshot().runEvents.some((event) => event.runId === group.parentRun.id && event.eventType === "FanoutJoined")).toBe(false);
    expect(fleet(store, group.fanOutGroupId).join).toMatchObject({ settled: false, evidence: "missing" });
    expect(() => joinGroup(store, group, "all")).toThrow(/incomplete declaration evidence/);
    store.appendWorkflowTask(hidden);
    verify(store, group);
    expect(joinGroup(store, group, "all").settled).toBe(true);
  });

  it("holds a historical declaration when its batch-start evidence is missing", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const group = batch(store, "all");
    const run = store.snapshot().runs.find((row) => row.id === group.parentRun.id)!;
    delete run.safeSummary!.fanOutInventories;
    store.snapshot().runEvents = store.snapshot().runEvents.filter((event) => event.runId !== run.id || event.eventType !== "BatchDelegationStarted");
    for (const item of group.items) complete(store, item.task.id);
    expect(store.snapshot().runs.find((row) => row.id === run.id)?.status).toBe("running");
    expect(fleet(store, group.fanOutGroupId).join?.evidence).toBe("missing");
    expect(() => joinGroup(store, group, "all")).toThrow(/incomplete declaration evidence/);
  });

  it("keeps registration unresolved until all batch children are registered, and resumes a pending idempotent batch", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const input: DelegateBatchInput = { ...scope, joinPolicy: "all", idempotencyKey: "partial-batch",
      items: [{ instructions: "Partial first" }, { instructions: "Partial second" }] };
    const prepared = prepareDelegateBatchOnStore(store, input);
    expect(reapWorkflowRunsOnStore(store, { ...scope, runIds: [prepared.parentRun.id], olderThanHours: 0 })).toMatchObject({ reaped: 0, held: 1 });
    expect(fleet(store, prepared.fanOutGroupId)).toMatchObject({ laneCount: 0, status: "live", join: { evidence: "missing" } });
    const first = store.delegateTask({ ...scope, runId: prepared.parentRun.id, fanOutGroupId: prepared.fanOutGroupId,
      batchReceipt: prepared.batchReceipt, instructions: input.items[0]!.instructions, idempotencyKey: "partial-batch:item-0" });
    const incomplete = { ...prepared, items: [first] };
    expect(() => joinGroup(store, incomplete, "all")).toThrow(/incomplete declaration evidence/);
    const resumed = store.delegateBatch(input);
    expect(resumed.items[0]!.task.id).toBe(first.task.id);
    expect(resumed.items).toHaveLength(2);
    for (const item of resumed.items) complete(store, item.task.id);
    expect(joinGroup(store, resumed, "all").settled).toBe(true);
  });

  it("keeps reap preview aligned with application for an interrupted declared batch", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const input: DelegateBatchInput = { ...scope, joinPolicy: "all", idempotencyKey: "preview-partial-batch",
      items: [{ instructions: "Only visible child" }, { instructions: "Missing child" }] };
    const prepared = prepareDelegateBatchOnStore(store, input);
    store.delegateTask({ ...scope, runId: prepared.parentRun.id, fanOutGroupId: prepared.fanOutGroupId,
      batchReceipt: prepared.batchReceipt, instructions: input.items[0]!.instructions,
      idempotencyKey: "preview-partial-batch:item-0" });
    const reapInput = { ...scope, runIds: [prepared.parentRun.id], abandonStalled: true,
      olderThanHours: 0, now };

    expect(reapWorkflowRunsOnStore(store, { ...reapInput, dryRun: true })).toMatchObject({
      reapable: 0, reaped: 0, held: 1
    });
    expect(reapWorkflowRunsOnStore(store, reapInput)).toMatchObject({ reapable: 0, reaped: 0, held: 1 });
    expect(store.snapshot().runs.find((run) => run.id === prepared.parentRun.id)?.status).toBe("running");
  });

  it("previews the declared group outcomes that application will aggregate", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const verified = verifiedBatch(store);
    const stale = batch(store, "all", { runId: verified.parentRun.id,
      items: [{ instructions: "Stale sibling" }] });
    store.completeWorkflowTask({ ...scope, taskId: verified.items[0]!.task.id, safeResult: executorResult() });
    verify(store, verified, "failed");
    expect(fleet(store, verified.fanOutGroupId).outcome).toBe("failed");

    const reapInput = { ...scope, runIds: [verified.parentRun.id], abandonStalled: true,
      olderThanHours: 72, now: new Date(Date.parse(now) + 100 * 3_600_000).toISOString() };
    expect(reapWorkflowRunsOnStore(store, { ...reapInput, dryRun: true }).candidates).toEqual([
      expect.objectContaining({ runId: verified.parentRun.id, status: "failed" })
    ]);
    const applied = reapWorkflowRunsOnStore(store, reapInput);
    expect(applied.settlements).toEqual([expect.objectContaining({ settled: true, status: "failed" })]);
    expect(store.snapshot().workflowTasks.find((task) => task.id === stale.items[0]!.task.id)?.status).toBe("cancelled");
  });

  it("keeps a mixed manual parent held in reap preview just as application does", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const parent = store.startRun({ ...scope, title: "Mixed parent" }).run;
    const manual = store.delegateTask({ ...scope, runId: parent.id, instructions: "Manual work" });
    const group = batch(store, "all", { runId: parent.id, items: [{ instructions: "Stale group child" }] });
    complete(store, manual.task.id);
    const reapInput = { ...scope, runIds: [parent.id], abandonStalled: true,
      olderThanHours: 72, now: new Date(Date.parse(now) + 100 * 3_600_000).toISOString() };

    expect(reapWorkflowRunsOnStore(store, { ...reapInput, dryRun: true })).toMatchObject({ reapable: 0, held: 1 });
    expect(reapWorkflowRunsOnStore(store, reapInput)).toMatchObject({ reaped: 0, held: 1 });
    expect(store.snapshot().workflowTasks.find((task) => task.id === group.items[0]!.task.id)?.status).toBe("cancelled");
    expect(store.snapshot().runs.find((run) => run.id === parent.id)?.status).toBe("running");
  });

  it("reports a group abandonment separately while its shared parent remains live", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const abandonedGroup = batch(store, "all", { items: [{ instructions: "Old group" }] });
    batch(store, "all", { runId: abandonedGroup.parentRun.id, items: [{ instructions: "Fresh group" }] });
    const result = abandonStalledWorkflowTaskOnStore(store, {
      ...scope, taskId: abandonedGroup.items[0]!.task.id, olderThanHours: 72,
      now: new Date(Date.parse(now) + 100 * 3_600_000).toISOString()
    });

    expect(result.settlement).toMatchObject({ settled: false, status: undefined });
    expect(result.settlement?.event?.safePayload).toMatchObject({ settled: true, settlementStatus: "cancelled" });
    expect(store.snapshot().runs.find((run) => run.id === abandonedGroup.parentRun.id)?.status).toBe("running");
  });

  it("rejects cross-group content dedup and keeps that attempted declaration visibly unresolved", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const first = batch(store, "all");
    expect(() => batch(store, "all", { runId: first.parentRun.id, fanOutGroupId: "distinct-group" }))
      .toThrow(/idempotency key belongs to another fan-out group/);
    expect(store.snapshot().workflowTasks.filter((task) => task.runId === first.parentRun.id)).toHaveLength(2);
    const summary = store.snapshot().runs.find((run) => run.id === first.parentRun.id)!.safeSummary!;
    expect(summary.fanOutInventories).toMatchObject({ "distinct-group": { state: "registering" } });
    expect(fleet(store, "distinct-group")).toMatchObject({ status: "live", laneCount: 0, join: { evidence: "missing", settled: false } });
    for (const item of first.items) complete(store, item.task.id);
    expect(store.snapshot().runs.find((run) => run.id === first.parentRun.id)?.status).toBe("running");
    expect(() => store.joinFanout({ ...scope, runId: first.parentRun.id, fanOutGroupId: "distinct-group", joinPolicy: "all" }))
      .toThrow(/incomplete declaration evidence/);
  });

  it("does not redelegate a committed terminal child when an interrupted batch is replayed", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const input: DelegateBatchInput = { ...scope, joinPolicy: "all", idempotencyKey: "terminal-partial-batch",
      items: [{ instructions: "Committed first" }, { instructions: "Unregistered second" }] };
    const prepared = prepareDelegateBatchOnStore(store, input);
    const first = store.delegateTask({ ...scope, runId: prepared.parentRun.id, fanOutGroupId: prepared.fanOutGroupId,
      batchReceipt: prepared.batchReceipt, instructions: input.items[0]!.instructions, idempotencyKey: "terminal-partial-batch:item-0" });
    complete(store, first.task.id);
    const before = structuredClone(store.snapshot());
    expect(() => store.delegateBatch(input)).toThrow(/terminal child.*operator review.*cannot redelegate committed work/);
    expect(store.snapshot()).toEqual(before);
    expect(fleet(store, prepared.fanOutGroupId).join?.evidence).toBe("missing");
  });

  it("refuses a batch child's allocated next generation when its committed row was not hydrated", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const input: DelegateBatchInput = { ...scope, joinPolicy: "all", idempotencyKey: "hidden-terminal-batch",
      items: [{ instructions: "Already committed" }, { instructions: "Unregistered work" }] };
    const prepared = prepareDelegateBatchOnStore(store, input);
    const childInput = { ...scope, runId: prepared.parentRun.id, fanOutGroupId: prepared.fanOutGroupId,
      batchReceipt: prepared.batchReceipt, instructions: input.items[0]!.instructions, idempotencyKey: "hidden-terminal-batch:item-0" };
    const first = store.delegateTask(childInput);
    complete(store, first.task.id);
    store.snapshot().workflowTasks = store.snapshot().workflowTasks.filter((task) => task.id !== first.task.id);
    const before = structuredClone(store.snapshot());
    // The existing durable allocator can prove a retired generation even when hydration
    // omitted its row. Exercise its actual planner input, without a fake database.
    expect(() => delegateTaskOnStore(store, childInput, {
      allocatedGeneration: { baseKey: childInput.idempotencyKey, generation: 2 }
    })).toThrow(/batch child cannot allocate generation 2/);
    expect(store.snapshot()).toEqual(before);
    expect(fleet(store, prepared.fanOutGroupId).join?.evidence).toBe("missing");
  });

  it.each(["all", `quorum:${DELEGATE_BATCH_MAX_ITEMS}`] as JoinPolicy[])("settles and reads the maximum-size %s group without losing identity arrays", (policy) => {
    const store = new InMemoryHubStore(createDemoDataset());
    const group = batch(store, policy, { items: Array.from({ length: DELEGATE_BATCH_MAX_ITEMS }, (_, i) => ({ instructions: `Full batch ${i}` })) });
    for (const item of group.items) complete(store, item.task.id);
    const joined = joinGroup(store, group, policy);
    expect(joined.settled).toBe(true);
    expect(joined.children).toHaveLength(DELEGATE_BATCH_MAX_ITEMS);
    expect(joined.event.safePayload?.taskIds).toHaveLength(DELEGATE_BATCH_MAX_ITEMS);
    if (policy !== "all") expect(joined.winnerTaskIds).toHaveLength(DELEGATE_BATCH_MAX_ITEMS);
    expect(fleet(store, group.fanOutGroupId)).toMatchObject({ outcome: "succeeded", join: { evidence: "event" } });
    store.snapshot().runEvents = store.snapshot().runEvents.filter((event) => event.id !== joined.event.id);
    expect(joinGroup(store, group, policy).settled).toBe(true);
    expect(fleet(store, group.fanOutGroupId).join?.evidence).toBe("run-summary");
  });

  it.each(["workspace", "project", "type"] as const)("does not admit a %s-mismatched row by idempotency key", (field) => {
    const store = new InMemoryHubStore(createDemoDataset());
    const group = batch(store, "first-success");
    complete(store, group.items[0]!.task.id);
    const event = store.snapshot().runEvents.find((row) => row.eventType === "FanoutJoined" && row.runId === group.parentRun.id)!;
    if (field === "workspace") event.workspaceId = "other-workspace";
    if (field === "project") event.projectId = "other-project";
    if (field === "type") event.eventType = "DelegationResult";
    expect(() => joinGroup(store, group, "first-success")).toThrow(/invalid settlement evidence identity/);
    expect(fleet(store, group.fanOutGroupId)).toMatchObject({ join: { evidence: "invalid", settled: false } });
  });
});

describe("late completion with a terminal parent", () => {
  it.each(["workspace", "project"] as const)("does not let a foreign %s event hide a late completion", (scopeField) => {
    const store = new InMemoryHubStore(createDemoDataset());
    const group = batch(store, "quorum:1");
    complete(store, group.items[0]!.task.id);
    const parent = store.snapshot().runs.find((run) => run.id === group.parentRun.id)!;
    complete(store, group.items[1]!.task.id);
    const realEvent = store.snapshot().runEvents.find((event) => event.runId === parent.id && event.eventType === "DelegationResult")!;
    store.snapshot().runEvents.push({ ...realEvent, id: `foreign-${scopeField}`, sequence: parent.lastSequence + 1,
      workspaceId: scopeField === "workspace" ? "other-workspace" : scope.workspaceId,
      projectId: scopeField === "project" ? "other-project" : scope.projectId,
      safePayload: { taskId: group.items[1]!.task.id } });
    const signal = computeDelegationWatchSignal(store.snapshot(), { ...scope, runId: parent.id, sinceSequence: parent.lastSequence + 1 });
    expect(signal.completions.map((task) => task.id)).toEqual([group.items[1]!.task.id]);
  });
  it("replays every visible late identity on change, preserves them through result trimming, and works for old sequence-only callers", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const group = batch(store, "quorum:1", { items: ["winner", "late A", "late B"].map((instructions) => ({ instructions })) });
    complete(store, group.items[0]!.task.id);
    const runId = group.parentRun.id;
    const sinceSequence = store.snapshot().runs.find((run) => run.id === runId)!.lastSequence;
    const watch = (sinceTaskCompletion?: string) => computeDelegationWatchSignal(store.snapshot(), { ...scope, runId, sinceSequence, sinceTaskCompletion });
    store.completeWorkflowTask({ ...scope, taskId: group.items[1]!.task.id,
      safeResult: { summary: "large result", entries: Array.from({ length: 64 }, (_, i) => `${i}: ${"detail ".repeat(300)}`) } });
    const first = watch();
    expect(first.completions).toHaveLength(1);
    expect(first.completions[0]?.safeResult?.truncated).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(first.completions[0]?.safeResult))).toBeLessThanOrEqual(DELEGATION_WATCH_SAFE_RESULT_MAX_BYTES);
    complete(store, group.items[2]!.task.id, "blocked");
    const next = watch(first.latestTaskCompletion);
    expect(next.unsequencedCompletionCount).toBe(2);
    expect(next.completions.map((task) => task.id)).toEqual([group.items[1]!.task.id, group.items[2]!.task.id]);
    expect(next.completions.every((task) => Boolean(task.resultReceiptId))).toBe(true);
    expect(watch(next.latestTaskCompletion).completions).toEqual([]);
    expect(watch().completions).toHaveLength(2);
  });

  it.each(["complete", "cancel"] as const)("exposes %s after quorum through a separate stable task cursor", (verb) => {
    const store = new InMemoryHubStore(createDemoDataset());
    const group = batch(store, "quorum:1");
    complete(store, group.items[0]!.task.id);
    const parent = store.snapshot().runs.find((run) => run.id === group.parentRun.id)!;
    const lastSequence = parent.lastSequence;
    const watch = (cursor?: string) => computeDelegationWatchSignal(store.snapshot(), {
      ...scope, runId: parent.id, sinceSequence: lastSequence, sinceTaskCompletion: cursor
    });
    const baseline = watch();
    expect(baseline.completions).toEqual([]);
    if (verb === "complete") complete(store, group.items[1]!.task.id, "failed");
    else store.cancelWorkflowTask({ ...scope, taskId: group.items[1]!.task.id, reason: "No more work needed" });
    // The identical fake instant proves the cursor does not rely on a clock advancing.
    const changed = watch(baseline.latestTaskCompletion);
    expect(changed.reason).toBe("completion");
    expect(changed.completions).toHaveLength(1);
    expect(changed.completions[0]?.id).toBe(group.items[1]!.task.id);
    expect(changed.latestSequence).toBe(lastSequence);
    expect(changed.latestTaskCompletion).toMatch(/^[a-f0-9]{64}$/);
    expect(watch(changed.latestTaskCompletion).completions).toEqual([]);
    expect(store.snapshot().runs.find((run) => run.id === parent.id)).toEqual(parent);
  });
});

const executorResult = (verificationStatus = "passed") => ({
  summary: "Implemented", commands: ["pnpm --filter @serai/core typecheck"], touchedFiles: ["packages/core/src/workflow-runs.ts"],
  diagnostics: [{ command: "pnpm --filter @serai/core typecheck", scope: "packages/core", status: "passed", evidenceRef: "test:fanout" }],
  evidenceRefs: ["test:fanout"], verificationStatus
});

function verifiedBatch(store: InMemoryHubStore, required = true) {
  return batch(store, "all", {
    requireFleetVerification: required,
    items: [
      { instructions: "Implement", laneRole: "executor", laneClaims: ["packages/core/src/workflow-runs.ts"] },
      { instructions: "Verify", laneRole: "gate-reviewer" }
    ]
  });
}

function verify(store: InMemoryHubStore, group: ReturnType<typeof batch>, verificationStatus = "passed") {
  return store.completeWorkflowTask({ ...scope, taskId: group.items[1]!.task.id, safeResult: {
    summary: "Reviewed", reviewDecision: "approve", reviewedTaskIds: [group.items[0]!.task.id],
    evidenceRefs: ["test:fanout"], verificationStatus
  } });
}

describe("durably declared verification for all joins", () => {
  it.each(["all", "first-success", "quorum:1"] as JoinPolicy[])("refuses a fabricated %s settlement while its claimed winners are still waiting", (joinPolicy) => {
    const store = new InMemoryHubStore(createDemoDataset());
    const group = batch(store, joinPolicy, { requireFleetVerification: joinPolicy === "all" });
    const before = structuredClone(store.snapshot());
    expect(() => store.recordRunEvent(fabricatedSettlement(group, joinPolicy, joinPolicy === "all")))
      .toThrow(/settlement.*child outcomes/);
    expect(store.snapshot()).toEqual(before);
    expect(() => store.finishRun({ ...scope, runId: group.parentRun.id })).toThrow(/declared fan-out.*settlement/);
  });

  it.each(["all", "first-success", "quorum:1"] as JoinPolicy[])("does not admit a restored fabricated %s success as terminal run evidence", (joinPolicy) => {
    const store = new InMemoryHubStore(createDemoDataset());
    const group = batch(store, joinPolicy, { requireFleetVerification: joinPolicy === "all" });
    // Restored legacy rows bypass the public writer, so read admission must independently
    // validate actual immutable child outcomes rather than trusting a well-shaped payload.
    store.appendRunEvent(buildRunEventRecord({ ...fabricatedSettlement(group, joinPolicy, joinPolicy === "all"),
      sequence: group.parentRun.lastSequence + 1 }));
    const before = structuredClone(store.snapshot());
    expect(() => store.finishRun({ ...scope, runId: group.parentRun.id })).toThrow(/declared fan-out.*settlement/);
    expect(store.snapshot()).toEqual(before);
    expect(fleet(store, group.fanOutGroupId).join).toMatchObject({ settled: false, evidence: "invalid" });
  });

  it("refuses a fabricated ready verifier summary when terminal reviewer evidence is blocked", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const group = verifiedBatch(store);
    store.appendWorkflowTask({ ...group.items[0]!.task, status: "succeeded", safeResult: executorResult() });
    store.appendWorkflowTask({ ...group.items[1]!.task, status: "succeeded", safeResult: {
      summary: "Blocked review", verificationStatus: "blocked", reviewDecision: "approve",
      reviewedTaskIds: [group.items[0]!.task.id], evidenceRefs: ["test:fanout"]
    } });
    const before = structuredClone(store.snapshot());
    expect(() => store.recordRunEvent(fabricatedSettlement(group, "all", true))).toThrow(/settlement.*verification/);
    expect(store.snapshot()).toEqual(before);
    expect(joinGroup(store, group, "all").event.safePayload).toMatchObject({ settlementStatus: "failed", fleetVerification: { ready: false } });
  });

  it.each([false, true])("refuses explicit parent success before declared joins settle, strict=%s", (requireFleetVerification) => {
    const store = new InMemoryHubStore(createDemoDataset());
    const group = batch(store, "all", { requireFleetVerification });
    const before = structuredClone(store.snapshot());
    expect(() => store.finishRun({ ...scope, runId: group.parentRun.id,
      summary: "Finished without child evidence", safeSummary: { fanOutJoinPolicies: {}, fanOutVerificationRequired: {} }
    })).toThrow(/declared fan-out.*settlement/);
    expect(store.snapshot()).toEqual(before);
    expect(fleet(store, group.fanOutGroupId).join).toMatchObject({ settled: false, requireFleetVerification });
  });

  it("refuses an explicit RunFinished event before declared joins settle", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const group = verifiedBatch(store);
    const before = structuredClone(store.snapshot());
    expect(() => store.recordRunEvent({ ...scope, runId: group.parentRun.id, eventType: "RunFinished",
      safePayload: { summary: "Bypassed explicit finish" } })).toThrow(/declared fan-out.*settlement/);
    expect(store.snapshot()).toEqual(before);
  });

  it("checks declared success before replaying a colliding nonterminal event key", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const group = verifiedBatch(store);
    store.recordRunEvent({ ...scope, runId: group.parentRun.id, eventType: "DelegationProgressNoted", idempotencyKey: "unrelated-event" });
    const before = structuredClone(store.snapshot());
    expect(() => store.finishRun({ ...scope, runId: group.parentRun.id, idempotencyKey: "unrelated-event" }))
      .toThrow(/declared fan-out.*settlement/);
    expect(store.snapshot()).toEqual(before);
  });

  it.each(["cancelRun", "failRun"] as const)("preserves declarations and outstanding work through explicit %s", (method) => {
    const store = new InMemoryHubStore(createDemoDataset());
    const group = verifiedBatch(store);
    const originalSummary = structuredClone(group.parentRun.safeSummary);
    const closed = store[method]({ ...scope, runId: group.parentRun.id, summary: "Operator stopped the run",
      safeSummary: { summary: "Operator stopped the run", fanOutGroupId: "foreign-group", fanOutJoinPolicies: {},
        fanOutVerificationRequired: {}, settled: true, settlementStatus: "succeeded", winnerTaskIds: ["unproven-winner"] } });
    expect(closed.run.safeSummary?.fanOutJoinPolicies).toEqual(originalSummary?.fanOutJoinPolicies);
    expect(closed.run.safeSummary?.fanOutVerificationRequired).toEqual(originalSummary?.fanOutVerificationRequired);
    expect(closed.run.safeSummary?.fanOutInventories).toEqual(originalSummary?.fanOutInventories);
    expect(closed.run.safeSummary?.settled).toBeUndefined();
    expect(closed.run.safeSummary?.winnerTaskIds).toBeUndefined();
    expect(fleet(store, group.fanOutGroupId).join).toMatchObject({ settled: false, requireFleetVerification: true,
      openTaskIds: group.items.map((item) => item.task.id) });
    expect(store.snapshot().workflowTasks.filter((task) => task.runId === group.parentRun.id).map((task) => task.status))
      .toEqual(["waiting_agent", "waiting_agent"]);
  });

  it.each([undefined, "first-success", "quorum:1"] as const)("rejects incompatible verified declaration %s before writes", (joinPolicy) => {
    const store = new InMemoryHubStore(createDemoDataset());
    const before = structuredClone(store.snapshot());
    expect(() => batch(store, joinPolicy, { requireFleetVerification: true })).toThrow(/requireFleetVerification.*joinPolicy.*all/);
    expect(store.snapshot()).toEqual(before);
  });

  it.each(["passed", "failed", "blocked"] as const)("keeps %s verification separate from task success and honors the declared parent contract", (verificationStatus) => {
    const store = new InMemoryHubStore(createDemoDataset());
    const group = verifiedBatch(store);
    store.completeWorkflowTask({ ...scope, taskId: group.items[0]!.task.id, safeResult: executorResult() });
    expect(store.snapshot().runs.find((run) => run.id === group.parentRun.id)?.status).toBe("running");
    verify(store, group, verificationStatus);
    const expected = verificationStatus === "passed" ? "succeeded" : "failed";
    expect(store.snapshot().runs.find((run) => run.id === group.parentRun.id)?.status).toBe(expected);
    expect(joinGroup(store, group, "all").event.safePayload).toMatchObject({
      settlementStatus: expected, requireFleetVerification: true, fleetVerification: { ready: verificationStatus === "passed" }
    });
    expect(fleet(store, group.fanOutGroupId)).toMatchObject({ outcome: expected, join: { requireFleetVerification: true } });
    expect(store.snapshot().workflowTasks.find((task) => task.id === group.items[1]!.task.id)?.status).toBe("succeeded");
  });

  it("preserves default advisory semantics", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const group = verifiedBatch(store, false);
    store.completeWorkflowTask({ ...scope, taskId: group.items[0]!.task.id, safeResult: executorResult() });
    verify(store, group, "blocked");
    expect(store.snapshot().runs.find((run) => run.id === group.parentRun.id)?.status).toBe("succeeded");
    expect(joinGroup(store, group, "all").fleetVerification?.ready).toBe(false);
  });

  it("does not let a later batch weaken the declared verification contract", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const group = verifiedBatch(store);
    const before = structuredClone(store.snapshot());
    expect(() => batch(store, "first-success", { runId: group.parentRun.id, fanOutGroupId: group.fanOutGroupId,
      items: [{ instructions: "Change the join" }] })).toThrow(/requireFleetVerification requires joinPolicy/);
    expect(store.snapshot()).toEqual(before);
  });

  it("retains cancelled reviewer and incomplete coverage evidence without claiming success", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const group = verifiedBatch(store);
    store.completeWorkflowTask({ ...scope, taskId: group.items[0]!.task.id, safeResult: executorResult() });
    store.cancelWorkflowTask({ ...scope, taskId: group.items[1]!.task.id, reason: "Review cancelled" });
    expect(joinGroup(store, group, "all").event.safePayload).toMatchObject({
      settlementStatus: "cancelled", fleetVerification: { ready: false, unverifiedExecutorTaskIds: [group.items[0]!.task.id] }
    });
    expect(fleet(store, group.fanOutGroupId).outcome).toBe("cancelled");
  });

  it("does not let an age reap bypass an interrupted declared verification settlement", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const group = verifiedBatch(store);
    // A restored partial ledger has terminal task rows but no group settlement yet.
    store.appendWorkflowTask({ ...group.items[0]!.task, status: "succeeded", safeResult: executorResult() });
    store.appendWorkflowTask({ ...group.items[1]!.task, status: "succeeded", safeResult: {
      summary: "blocked review", verificationStatus: "blocked", reviewDecision: "approve", reviewedTaskIds: [group.items[0]!.task.id], evidenceRefs: ["test:fanout"]
    } });
    const reaped = reapWorkflowRunsOnStore(store, { ...scope, runIds: [group.parentRun.id], olderThanHours: 0 });
    expect(reaped.reaped).toBe(0);
    expect(reaped.held).toBe(1);
    expect(joinGroup(store, group, "all").event.safePayload?.settlementStatus).toBe("failed");
  });

  it("retains the verification declaration across a cold file-store reopen", () => {
    const directory = mkdtempSync(join(tmpdir(), "serai-fanout-lifecycle-"));
    try {
      const path = join(directory, "events.jsonl");
      const store = new JsonlHubStore(createDemoDataset(), path);
      const group = verifiedBatch(store);
      store.completeWorkflowTask({ ...scope, taskId: group.items[0]!.task.id, safeResult: executorResult() });
      const reopened = new JsonlHubStore(createDemoDataset(), path);
      verify(reopened, group, "blocked");
      expect(reopened.snapshot().runs.find((run) => run.id === group.parentRun.id)?.status).toBe("failed");
      expect(joinGroup(reopened, group, "all").event.safePayload?.requireFleetVerification).toBe(true);
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });
});

describe("run transition admission wiring", () => {
  it("attaches declared fan-out admission to every hub store backend", async () => {
    // The run capability reads only runs and events; each hub store must attach the
    // fan-out admission itself, or explicit parent success would silently skip it.
    const { SupabaseHubStore } = await import("../src/supabase-store.js");
    const { EventSourcedHubStore } = await import("../src/store/event-sourced.js");
    for (const Store of [InMemoryHubStore, EventSourcedHubStore, JsonlHubStore, SupabaseHubStore]) {
      expect(typeof Store.prototype.runLifecycleAdmission, Store.name).toBe("function");
    }
  });

  it("refuses explicit parent success before declared joins settle on a file-backed store", () => {
    const directory = mkdtempSync(join(tmpdir(), "serai-fanout-admission-"));
    try {
      const store = new JsonlHubStore(createDemoDataset(), join(directory, "events.jsonl"));
      const group = batch(store, "all");
      const before = structuredClone(store.snapshot());
      expect(() => store.finishRun({ ...scope, runId: group.parentRun.id })).toThrow(/declared fan-out.*settlement/);
      expect(store.snapshot()).toEqual(before);
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });
});
