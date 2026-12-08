import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DelegateTaskInput } from "../src/delegation.js";
import { createDemoDataset } from "../src/fixtures.js";
import { setDatasetHydrationDiagnostics } from "../src/store/hydration.js";
import { InMemoryHubStore, JsonlHubStore } from "../src/store.js";
import type { DelegationRecord, ToolCallReceipt, WorkflowTask } from "../src/types.js";

// A delegation is four writes: workflow task, hub_delegate_task receipt, delegation record, and
// the task's back-link. When they stop part-way, the retry must finish exactly that delegation:
// idempotently, from the same request only, and never by attaching the task to a record, receipt
// or parent that belongs to someone else.

const NOW = "2026-07-21T12:00:00.000Z";
const SCOPE = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" };
const KEY = "lineage-repair";

type Stage = "receipt" | "delegation" | "link";

/** Fails one named write of the delegation once, the way an outage between two appends would. */
class InterruptedStore extends InMemoryHubStore {
  failAt?: Stage;
  writes: string[] = [];

  private interrupt(stage: Stage): void {
    if (this.failAt !== stage) return;
    this.failAt = undefined;
    throw new Error(`interrupted before the ${stage} write`);
  }

  override appendReceipt(receipt: ToolCallReceipt): ToolCallReceipt {
    if (receipt.toolName === "hub_delegate_task") this.interrupt("receipt");
    this.writes.push(`receipt:${receipt.toolName}`);
    return super.appendReceipt(receipt);
  }

  override appendDelegationRecord(record: DelegationRecord): DelegationRecord {
    this.interrupt("delegation");
    this.writes.push("delegation");
    return super.appendDelegationRecord(record);
  }

  override appendWorkflowTask(task: WorkflowTask): WorkflowTask {
    if (task.delegationId) this.interrupt("link");
    this.writes.push("task");
    return super.appendWorkflowTask(task);
  }
}

function delegationInput(overrides: Partial<DelegateTaskInput> = {}): DelegateTaskInput {
  return {
    ...SCOPE,
    surface: "codex",
    instructions: "Finish the interrupted lane.",
    idempotencyKey: KEY,
    ...overrides
  };
}

function lineage(store: InMemoryHubStore, actorId = SCOPE.actorId) {
  const snapshot = store.snapshot();
  const tasks = snapshot.workflowTasks.filter((task) => task.actorId === actorId && task.idempotencyKey?.startsWith(KEY));
  return {
    tasks,
    delegations: snapshot.delegationRecords.filter((record) => tasks.some((task) => task.id === record.taskId)),
    delegateReceipts: snapshot.receipts.filter((receipt) =>
      receipt.actorId === actorId && receipt.idempotencyKey === `${KEY}:hub_delegate_task`),
    runs: snapshot.runs.filter((run) => tasks.some((task) => task.runId === run.id))
  };
}

function interrupted(stage: Stage, overrides: Partial<DelegateTaskInput> = {}): InterruptedStore {
  const store = new InterruptedStore(createDemoDataset());
  store.failAt = stage;
  expect(() => store.delegateTask(delegationInput(overrides))).toThrow(`interrupted before the ${stage} write`);
  expect(lineage(store).tasks).toHaveLength(1);
  return store;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(NOW));
});

afterEach(() => {
  vi.useRealTimers();
});

describe("delegation lineage repair on retry", () => {
  it.each<[Stage]>([["receipt"], ["delegation"], ["link"]])(
    "finishes a delegation interrupted before the %s write and is a read from then on",
    (stage) => {
      const store = interrupted(stage);

      const repaired = store.delegateTask(delegationInput());

      const after = lineage(store);
      expect(repaired).toMatchObject({ existing: true, deduplicated: true });
      expect(after.tasks.map((task) => task.id)).toEqual([repaired.task.id]);
      expect(after.runs.map((run) => run.id)).toEqual([repaired.run.id]);
      expect(after.delegations).toEqual([repaired.delegation]);
      expect(after.delegateReceipts.map((receipt) => receipt.id)).toEqual([repaired.delegationReceipt.id]);
      expect(repaired.delegation).toMatchObject({
        taskId: repaired.task.id,
        runId: repaired.task.runId,
        receiptId: repaired.delegationReceipt.id,
        actorId: SCOPE.actorId,
        instructions: "Finish the interrupted lane."
      });
      expect(repaired.task.delegationId).toBe(repaired.delegation.id);
      expect(repaired.task.sourceReceiptIds).toContain(repaired.delegationReceipt.id);
      expect(after.tasks[0]).toEqual(repaired.task);

      // Idempotent: a second and third retry write nothing and return the same lineage.
      const settled = structuredClone(store.snapshot());
      store.writes = [];
      for (const replay of [store.delegateTask(delegationInput()), store.delegateTask(delegationInput())]) {
        expect(replay.task).toEqual(repaired.task);
        expect(replay.delegation).toEqual(repaired.delegation);
        expect(replay.delegationReceipt.id).toBe(repaired.delegationReceipt.id);
      }
      expect(store.writes).toEqual([]);
      expect(store.snapshot()).toEqual(settled);
    }
  );

  it("restores the fan-out links on the task exactly as the record carries them", () => {
    const seed = new InterruptedStore(createDemoDataset());
    const parent = seed.delegateTask(delegationInput({ idempotencyKey: "parent-of-lineage", instructions: "Parent lane." }));
    const links = {
      runId: parent.run.id,
      parentTaskId: parent.task.id,
      fanOutGroupId: "33333333-3333-4333-8333-333333333333",
      contextSnapshotId: "44444444-4444-4444-8444-444444444444",
      laneClaims: ["packages/core/src/delegation.ts"]
    };
    seed.failAt = "delegation";
    expect(() => seed.delegateTask(delegationInput(links))).toThrow("interrupted before the delegation write");

    const repaired = seed.delegateTask(delegationInput(links));

    const { runId, ...taskLinks } = links;
    expect(repaired.delegation).toMatchObject({ ...taskLinks, runId });
    expect(repaired.task).toMatchObject({ ...taskLinks, runId, delegationId: repaired.delegation.id });
  });

  it.each([
    ["instructions", { instructions: "A different lane entirely." }],
    ["assignedActorId", { assignedActorId: "agent_claude_code" }],
    ["targetToolName", { targetToolName: "github.push_branch" }],
    ["parentTaskId", { parentTaskId: "task_different_parent" }],
    ["fanOutGroupId", { fanOutGroupId: "group_different_fanout" }]
  ])("refuses to rebuild the record from a retry with different %s", (field, overrides) => {
    const store = interrupted("delegation");
    const before = structuredClone(store.snapshot());
    store.writes = [];

    expect(() => store.delegateTask(delegationInput(overrides))).toThrow(new RegExp(
      `^Workflow task \\S+ has incomplete delegation lineage and this retry differs from the request that created it \\(${field}\\); repeat the original request to repair it\\.$`
    ));

    expect(store.writes).toEqual([]);
    expect(store.snapshot()).toEqual(before);
    // The original request still repairs it, with the original content.
    expect(store.delegateTask(delegationInput()).delegation).toMatchObject({
      instructions: "Finish the interrupted lane.",
      assignedActorId: undefined,
      targetToolName: undefined
    });
  });

  it("persists parent and fan-out lineage on the first task write before a later write fails", () => {
    const store = new InterruptedStore(createDemoDataset());
    const parent = store.delegateTask(delegationInput({ idempotencyKey: "first-write-parent", instructions: "Parent." }));
    const links = { parentTaskId: parent.task.id, fanOutGroupId: "33333333-3333-4333-8333-333333333333" };
    store.failAt = "receipt";

    expect(() => store.delegateTask(delegationInput(links))).toThrow("interrupted before the receipt write");

    expect(lineage(store).tasks[0]).toMatchObject(links);
    expect(() => store.delegateTask(delegationInput({ ...links, parentTaskId: "task_different_parent" })))
      .toThrow(/differs from the request that created it \(parentTaskId\)/);
    expect(store.delegateTask(delegationInput(links)).task).toMatchObject(links);
  });

  it("refuses to move an interrupted delegation under another parent run", () => {
    const store = new InterruptedStore(createDemoDataset());
    const original = store.startRun({ ...SCOPE, surface: "codex", title: "Original parent" }).run;
    const other = store.startRun({ ...SCOPE, surface: "codex", title: "Other parent" }).run;
    store.failAt = "delegation";
    expect(() => store.delegateTask(delegationInput({ runId: original.id }))).toThrow("interrupted before the delegation write");
    store.writes = [];

    expect(() => store.delegateTask(delegationInput({ runId: other.id }))).toThrow(/differs from the request that created it \(runId\)/);

    expect(store.writes).toEqual([]);
    expect(store.snapshot().delegationRecords.filter((record) => record.runId === other.id)).toEqual([]);
    const repaired = store.delegateTask(delegationInput({ runId: original.id }));
    expect(repaired.delegation.runId).toBe(original.id);
    expect(repaired.task.runId).toBe(original.id);
  });

  it("links the task to the stored record's parent, not to the parent a retry names", () => {
    const store = new InterruptedStore(createDemoDataset());
    const parent = store.delegateTask(delegationInput({ idempotencyKey: "true-parent", instructions: "True parent." }));
    const impostor = store.delegateTask(delegationInput({ idempotencyKey: "impostor-parent", instructions: "Impostor parent." }));
    store.failAt = "link";
    expect(() => store.delegateTask(delegationInput({ parentTaskId: parent.task.id }))).toThrow("interrupted before the link write");
    const record = structuredClone(lineage(store).delegations[0]!);
    expect(record.parentTaskId).toBe(parent.task.id);

    const repaired = store.delegateTask(delegationInput({ parentTaskId: impostor.task.id }));

    expect(repaired.delegation).toEqual(record);
    expect(repaired.task.parentTaskId).toBe(parent.task.id);
    expect(repaired.task.delegationId).toBe(record.id);
  });

  it("keeps another actor's lineage under the same key out of the repair", () => {
    const store = interrupted("receipt");
    const interruptedTask = structuredClone(lineage(store).tasks[0]!);

    // A second actor uses the same key and completes: its own task, record and keyed receipt.
    const other = store.delegateTask(delegationInput({ actorId: "agent_claude_code", surface: "claude-code" }));
    expect(other.existing).toBeUndefined();
    expect(other.task.id).not.toBe(interruptedTask.id);
    expect(other.delegation.taskId).toBe(other.task.id);
    expect(lineage(store).tasks).toEqual([interruptedTask]);
    expect(lineage(store).delegations).toEqual([]);

    const repaired = store.delegateTask(delegationInput());

    expect(repaired.task.id).toBe(interruptedTask.id);
    expect(repaired.delegation.id).not.toBe(other.delegation.id);
    expect(repaired.delegationReceipt.id).not.toBe(other.delegationReceipt.id);
    expect(repaired.delegationReceipt.actorId).toBe(SCOPE.actorId);
    expect(repaired.delegation).toMatchObject({ actorId: SCOPE.actorId, taskId: interruptedTask.id });
    // The other actor's lineage is untouched.
    const otherAfter = lineage(store, "agent_claude_code");
    expect(otherAfter.delegations).toEqual([other.delegation]);
    expect(otherAfter.tasks).toEqual([other.task]);
  });

  it("reuses the single batch receipt for an interrupted batch child", () => {
    const store = new InterruptedStore(createDemoDataset());
    const batch = {
      ...SCOPE,
      surface: "codex" as const,
      idempotencyKey: KEY,
      items: [{ instructions: "Batch child one." }, { instructions: "Batch child two." }]
    };
    store.failAt = "delegation";
    expect(() => store.delegateBatch(batch)).toThrow("interrupted before the delegation write");

    const repaired = store.delegateBatch(batch);

    expect(repaired.items).toHaveLength(2);
    for (const item of repaired.items) {
      expect(item.delegation).toMatchObject({ taskId: item.task.id, receiptId: repaired.batchReceipt.id, runId: repaired.parentRun.id });
      expect(item.task.delegationId).toBe(item.delegation.id);
      expect(item.task.fanOutGroupId).toBe(repaired.fanOutGroupId);
    }
    expect(store.snapshot().receipts.filter((receipt) => receipt.toolName === "hub_delegate_task")).toEqual([]);
    expect(new Set(repaired.items.map((item) => item.delegation.id)).size).toBe(2);
  });

  it("does not repair from a dataset whose execution facets degraded on hydrate", () => {
    const store = interrupted("delegation");
    setDatasetHydrationDiagnostics(store.snapshot(), {
      source: "supabase",
      generatedAt: NOW,
      degraded: true,
      degradedFacets: ["executionControl"],
      tables: []
    });
    store.writes = [];

    expect(() => store.delegateTask(delegationInput())).toThrow(
      /^store temporarily unavailable \(.+\): delegation lineage for workflow task \S+ could not be read because the executionControl facet failed to hydrate — retry; this is not a confirmed missing record$/
    );
    expect(store.writes).toEqual([]);
    expect(lineage(store).delegations).toEqual([]);
  });
});

describe("delegation lineage repair across a journal restart", () => {
  class InterruptedJournal extends JsonlHubStore {
    fail = true;
    override appendDelegationRecord(record: DelegationRecord): DelegationRecord {
      if (this.fail) {
        this.fail = false;
        throw new Error("interrupted before the delegation write");
      }
      return super.appendDelegationRecord(record);
    }
  }

  // PRR1-4 / DO-4235: the first task append carries the parent and fan-out lineage, so a retry
  // after a crash before the delegation record is checked against what the journal holds.
  it("checks a retry's parent and fan-out lineage against the task the crashed writer journaled", () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "serai-lineage-first-write-")));
    const filePath = join(dir, "events.jsonl");
    try {
      const crashed = new InterruptedJournal(createDemoDataset(), filePath);
      crashed.fail = false;
      const parent = crashed.delegateTask(delegationInput({ idempotencyKey: `${KEY}-parent`, instructions: "Parent lane." }));
      crashed.fail = true;
      const links = { parentTaskId: parent.task.id, fanOutGroupId: "33333333-3333-4333-8333-333333333333" };
      expect(() => crashed.delegateTask(delegationInput(links))).toThrow("interrupted before the delegation write");

      const restarted = new JsonlHubStore(createDemoDataset(), filePath);
      const journaled = lineage(restarted).tasks.find((task) => task.id !== parent.task.id);
      expect(journaled).toMatchObject(links);
      expect(journaled?.delegationId).toBeUndefined();
      expect(() => restarted.delegateTask(delegationInput({ ...links, fanOutGroupId: "44444444-4444-4444-8444-444444444444" })))
        .toThrow(/differs from the request that created it \(fanOutGroupId\)/);
      expect(() => restarted.delegateTask(delegationInput({ fanOutGroupId: links.fanOutGroupId })))
        .toThrow(/differs from the request that created it \(parentTaskId\)/);
      const repaired = restarted.delegateTask(delegationInput(links));
      expect(repaired.task).toMatchObject({ ...links, delegationId: repaired.delegation.id });
      expect(repaired.delegation).toMatchObject(links);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("repairs from the journal a crashed writer left behind and replays to one lineage", () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "serai-lineage-repair-")));
    const filePath = join(dir, "events.jsonl");
    try {
      const crashed = new InterruptedJournal(createDemoDataset(), filePath);
      expect(() => crashed.delegateTask(delegationInput())).toThrow("interrupted before the delegation write");

      const restarted = new JsonlHubStore(createDemoDataset(), filePath);
      expect(lineage(restarted).tasks).toHaveLength(1);
      expect(lineage(restarted).delegations).toEqual([]);
      const repaired = restarted.delegateTask(delegationInput());
      restarted.delegateTask(delegationInput());

      const replayed = lineage(new JsonlHubStore(createDemoDataset(), filePath));
      expect(replayed.tasks).toHaveLength(1);
      expect(replayed.tasks[0]).toMatchObject({ id: repaired.task.id, delegationId: repaired.delegation.id });
      expect(replayed.delegations.map((record) => [record.id, record.taskId, record.receiptId]))
        .toEqual([[repaired.delegation.id, repaired.task.id, repaired.delegationReceipt.id]]);
      expect(replayed.delegateReceipts.map((receipt) => receipt.id)).toEqual([repaired.delegationReceipt.id]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
