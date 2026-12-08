import { describe, expect, it, vi } from "vitest";
import {
  delegateBatchChildrenAtomicallyOnStore,
  delegateBatchViaStore,
  delegateTaskViaStore,
  loadSourcesFromDataset,
  registerLocalToolOnStore,
  type DelegateTaskInput,
  type DelegateTaskResult
} from "../src/delegation.js";
import { DEFAULT_CODEX_FLEET_MODEL, readFleetLaneMetadata } from "../src/fleet-lanes.js";
import { createDemoDataset } from "../src/fixtures.js";
import { sha256 } from "../src/receipt.js";
import { createSkillCandidate } from "../src/skills.js";
import { createResourceMarking } from "../src/sharing.js";
import { InMemoryHubStore } from "../src/store.js";
import type { RunEventRecord, RunRecord, ToolCallReceipt } from "../src/types.js";

const now = "2026-05-20T12:00:00.000Z";

const WS = "ws_demo";
const PROJECT = "proj_serai";
const ACTOR = "agent_codex";

function batchItems(count: number) {
  return Array.from({ length: count }, (_unused, index) => ({
    instructions: `Batch child ${index}: investigate slice ${index}`,
    assignedActorId: `agent_worker_${index}`
  }));
}

describe("delegation store routing", () => {
  it("prefers the async batch path when the backend provides it", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const expected = store.delegateBatch({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: "codex",
      items: batchItems(1),
      idempotencyKey: "batch-route-expected",
      now
    });
    let atomicCalls = 0;
    const routed = await delegateBatchViaStore(Object.assign(store, {
      async delegateBatchAtomic() {
        atomicCalls += 1;
        return expected;
      }
    }), {
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: "codex",
      items: batchItems(1),
      idempotencyKey: "batch-route-input",
      now
    });

    expect(atomicCalls).toBe(1);
    expect(routed).toBe(expected);
  });

  it("flushes the batch parent before dispatching children through the atomic task path", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const order: string[] = [];
    const atomicStore = Object.assign(store, {
      async delegateTaskAtomic(input: DelegateTaskInput): Promise<DelegateTaskResult> {
        order.push(`child:${input.instructions}`);
        return store.delegateTask(input);
      }
    });

    const result = await delegateBatchChildrenAtomicallyOnStore(atomicStore, {
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: "codex",
      items: batchItems(2),
      idempotencyKey: "batch-atomic-order",
      now
    }, async () => {
      order.push(`flush:${order.filter((entry) => entry.startsWith("flush:")).length + 1}`);
    });

    expect(order).toEqual([
      "flush:1",
      "flush:2",
      "child:Batch child 0: investigate slice 0",
      "child:Batch child 1: investigate slice 1"
    ]);
    expect(new Set(result.items.map((item) => item.task.fanOutGroupId))).toEqual(new Set([result.fanOutGroupId]));
    expect(result.items.every((item) => item.task.runId === result.parentRun.id)).toBe(true);
  });

  it("rechecks the effect fence after each awaited batch phase", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const runEventIdsBefore = store.snapshot().runEvents.map((event) => event.id);
    let owns = true;
    const atomicStore = Object.assign(store, {
      async delegateTaskAtomic(input: DelegateTaskInput): Promise<DelegateTaskResult> {
        return store.delegateTask(input);
      }
    });

    await expect(delegateBatchChildrenAtomicallyOnStore(
      atomicStore,
      {
        workspaceId: WS,
        projectId: PROJECT,
        actorId: ACTOR,
        surface: "codex",
        items: batchItems(2),
        idempotencyKey: "batch-ownership-phase",
        now
      },
      async () => {
        owns = false;
      },
      {
        beforeEffect() {
          if (!owns) throw new Error("ownership changed during batch flush");
        }
      }
    )).rejects.toThrow(/ownership changed during batch flush/);

    expect(store.snapshot().workflowTasks).toEqual([]);
    expect(store.snapshot().runEvents.map((event) => event.id)).toEqual(runEventIdsBefore);
  });

  it("checks the effect fence before a direct atomic caller can enqueue the batch receipt", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const receiptIdsBefore = store.snapshot().receipts.map((receipt) => receipt.id);
    const flush = vi.fn();
    const atomicStore = Object.assign(store, {
      async delegateTaskAtomic(input: DelegateTaskInput): Promise<DelegateTaskResult> {
        return store.delegateTask(input);
      }
    });

    await expect(delegateBatchChildrenAtomicallyOnStore(
      atomicStore,
      {
        workspaceId: WS,
        projectId: PROJECT,
        actorId: ACTOR,
        surface: "codex",
        items: batchItems(1),
        idempotencyKey: "batch-direct-stale-owner",
        now
      },
      flush,
      {
        beforeEffect() {
          throw new Error("ownership already lost");
        }
      }
    )).rejects.toThrow(/ownership already lost/);

    expect(flush).not.toHaveBeenCalled();
    expect(store.snapshot().receipts.map((receipt) => receipt.id)).toEqual(receiptIdsBefore);
  });

  it("flushes the receipt winner before persisting authoritative existing-run lineage", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const parentRun = store.startRun({
      runId: "run-batch-shared",
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: "codex",
      title: "Shared batch parent",
      now
    }).run;
    const authoritative = {
      receiptId: "receipt-batch-authoritative",
      fanOutGroupId: "fog-batch-authoritative",
      contextSnapshotId: "snap-batch-authoritative",
      joinPolicy: "first-success" as const
    };
    type QueuedWrite =
      | { kind: "receipt"; value: ToolCallReceipt }
      | { kind: "run"; value: RunRecord }
      | { kind: "event"; value: RunEventRecord };
    const queuedWrites: QueuedWrite[] = [];
    const appendReceipt = store.appendReceipt.bind(store);
    const appendRun = store.appendRun.bind(store);
    const appendRunEvent = store.appendRunEvent.bind(store);
    const atomicStore = Object.assign(store, {
      appendReceipt(receipt: ToolCallReceipt): ToolCallReceipt {
        const appended = appendReceipt(receipt);
        queuedWrites.push({ kind: "receipt", value: appended });
        return appended;
      },
      appendRun(run: RunRecord): RunRecord {
        const appended = appendRun(run);
        queuedWrites.push({ kind: "run", value: appended });
        return appended;
      },
      appendRunEvent(event: RunEventRecord): RunEventRecord {
        const appended = appendRunEvent(event);
        queuedWrites.push({ kind: "event", value: appended });
        return appended;
      },
      async delegateTaskAtomic(input: DelegateTaskInput): Promise<DelegateTaskResult> {
        return store.delegateTask(input);
      }
    });
    let flushPhase = 0;

    const result = await delegateBatchChildrenAtomicallyOnStore(atomicStore, {
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: "codex",
      items: batchItems(2),
      idempotencyKey: "batch-concurrent-cold-retry",
      runId: parentRun.id,
      fanOutGroupId: "fog-batch-loser",
      contextSnapshotId: "snap-batch-loser",
      joinPolicy: "all",
      now
    }, async () => {
      flushPhase += 1;
      const writes = queuedWrites.splice(0);
      if (flushPhase === 1) {
        expect(writes.map((write) => write.kind)).toEqual(["receipt"]);
        const receiptWrite = writes[0];
        if (receiptWrite?.kind !== "receipt") throw new Error("expected receipt-only phase");
        // Model persistReceipt's idempotency-conflict path: the queued insert
        // resolves to the already-durable winner and mutates the optimistic row.
        Object.assign(receiptWrite.value, {
          id: authoritative.receiptId,
          metadata: {
            runId: parentRun.id,
            fanOutGroupId: authoritative.fanOutGroupId,
            contextSnapshotId: authoritative.contextSnapshotId,
            joinPolicy: authoritative.joinPolicy
          }
        });
        return;
      }

      expect(flushPhase).toBe(2);
      expect(writes.some((write) => write.kind === "run")).toBe(true);
      expect(writes.some((write) => write.kind === "event")).toBe(true);
      expect(writes.some((write) => write.kind === "receipt")).toBe(false);
      for (const write of writes) {
        expect(JSON.stringify(write.value)).not.toContain("fog-batch-loser");
        if (write.kind === "run") {
          expect(write.value.safeSummary).toMatchObject({
            fanOutGroupId: authoritative.fanOutGroupId,
            contextSnapshotId: authoritative.contextSnapshotId,
            joinPolicy: authoritative.joinPolicy
          });
        }
        if (write.kind === "event") {
          expect(write.value).toMatchObject({
            runId: parentRun.id,
            receiptId: authoritative.receiptId,
            contextSnapshotId: authoritative.contextSnapshotId,
            safePayload: {
              fanOutGroupId: authoritative.fanOutGroupId,
              contextSnapshotId: authoritative.contextSnapshotId,
              joinPolicy: authoritative.joinPolicy
            }
          });
        }
      }
    });

    expect(flushPhase).toBe(2);
    expect(result).toMatchObject({
      fanOutGroupId: authoritative.fanOutGroupId,
      contextSnapshotId: authoritative.contextSnapshotId,
      batchReceipt: { id: authoritative.receiptId },
      parentRun: {
        contextSnapshotId: authoritative.contextSnapshotId,
        safeSummary: {
          fanOutGroupId: authoritative.fanOutGroupId,
          contextSnapshotId: authoritative.contextSnapshotId,
          joinPolicy: authoritative.joinPolicy,
          fanOutJoinPolicies: {
            [authoritative.fanOutGroupId]: authoritative.joinPolicy
          }
        }
      },
      batchEvent: {
        receiptId: authoritative.receiptId,
        contextSnapshotId: authoritative.contextSnapshotId,
        safePayload: {
          fanOutGroupId: authoritative.fanOutGroupId,
          contextSnapshotId: authoritative.contextSnapshotId,
          joinPolicy: authoritative.joinPolicy
        }
      }
    });
    expect(result.parentRun.safeSummary?.fanOutJoinPolicies).not.toHaveProperty("fog-batch-loser");
    for (const child of result.items) {
      expect(child.task).toMatchObject({
        fanOutGroupId: authoritative.fanOutGroupId,
        contextSnapshotId: authoritative.contextSnapshotId
      });
      expect(child.delegation).toMatchObject({
        fanOutGroupId: authoritative.fanOutGroupId,
        contextSnapshotId: authoritative.contextSnapshotId,
        receiptId: authoritative.receiptId
      });
      expect(child.delegationReceipt.id).toBe(authoritative.receiptId);
    }
  });
});

describe("delegation source loading", () => {
  it("keeps actor-owned compaction artifacts out of other actors' loadable sources", () => {
    const dataset = createDemoDataset();
    dataset.compactionArtifacts.push({
      id: "compaction_delegate_private",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      kind: "chat-summary",
      title: "delegate private compaction",
      summary: "private delegation compaction summary",
      actorId: "agent_codex",
      surface: "codex",
      sessionId: "session_delegate_private",
      sourceEventIds: [],
      sourceReceiptIds: ["receipt_context"],
      safeContent: { detail: "private delegation compaction details" },
      contentHash: "hash_delegate_private_compaction",
      receiptId: "receipt_context",
      createdAt: now
    });

    const denied = loadSourcesFromDataset(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_readonly",
      kinds: ["compaction-artifact"],
      limit: 20
    });
    expect(denied.sources.map((item) => item.id)).not.toContain("compaction_delegate_private");

    const unauthenticated = loadSourcesFromDataset(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      kinds: ["compaction-artifact"],
      limit: 20
    });
    expect(unauthenticated.sources.map((item) => item.id)).not.toContain("compaction_delegate_private");

    const allowed = loadSourcesFromDataset(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      kinds: ["compaction-artifact"],
      limit: 20
    });
    expect(allowed.sources.map((item) => item.id)).toContain("compaction_delegate_private");
  });
});

describe("P5.R6 compaction-artifact safeContent on load", () => {
  function withArtifact() {
    const dataset = createDemoDataset();
    dataset.compactionArtifacts.push({
      id: "compaction_resume_brief",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      kind: "run-summary",
      title: "resume briefing",
      summary: "one-line summary",
      actorId: "agent_codex",
      surface: "codex",
      sessionId: "session_resume",
      sourceEventIds: [],
      sourceReceiptIds: ["receipt_context"],
      safeContent: { briefing: "full curated briefing", openTasks: ["wire persistence"] },
      contentHash: sha256({ briefing: "full curated briefing", openTasks: ["wire persistence"] }),
      receiptId: "receipt_context",
      createdAt: now
    });
    return dataset;
  }

  it("expands the SELECTED artifact's curated safeContent", () => {
    const dataset = withArtifact();
    const result = loadSourcesFromDataset(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      source: "compaction_resume_brief",
      limit: 20
    });
    expect(result.selected?.id).toBe("compaction_resume_brief");
    expect(result.selected?.content).toEqual({ briefing: "full curated briefing", openTasks: ["wire persistence"] });
  });

  it("keeps the list lean — no content on any item when no source is selected", () => {
    const dataset = withArtifact();
    const result = loadSourcesFromDataset(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      limit: 20
    });
    expect(result.selected).toBeUndefined();
    expect(result.sources.every((item) => item.content === undefined)).toBe(true);
  });

  it("does not expand content for a selected non-compaction-artifact source", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    // A skill is a loadable source of a different kind.
    const sources = loadSourcesFromDataset(store.snapshot(), {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      kinds: ["skill"],
      limit: 20
    });
    const firstSkill = sources.sources[0];
    expect(firstSkill).toBeDefined();
    const selectedResult = loadSourcesFromDataset(store.snapshot(), {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      kinds: ["skill"],
      source: firstSkill!.id,
      limit: 20
    });
    expect(selectedResult.selected?.kind).not.toBe("compaction-artifact");
    expect(selectedResult.selected?.content).toBeUndefined();
  });

  it("returns only the upstream-sanitized safeContent — a secret in the source is absent on load", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    // A real source receipt to satisfy the artifact's source requirement.
    const seed = store.recordMemory({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      namespace: "project.fact",
      subject: "seed",
      content: "seed memory for receipt"
    });
    const created = store.createCompactionArtifact({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      kind: "run-summary",
      title: "redacted briefing",
      summary: "compaction with a secret in the detail",
      sourceReceiptIds: [seed.receipt.id],
      content: { note: "token sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx must be redacted" }
    });

    const result = loadSourcesFromDataset(store.snapshot(), {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      source: created.artifact.id,
      limit: 20
    });
    expect(result.selected?.content).toEqual(created.artifact.safeContent);
    expect(JSON.stringify(result.selected?.content)).not.toContain("sk-FAKE_TEST_TOKEN");
  });
});

describe("delegateBatch (P3.R1 — fleet primitive)", () => {
  it("persists validated prerequisite ids on batch children", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const run = store.startRun({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: "codex", title: "deps" }).run;
    const producer = store.delegateTask({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR,
      surface: "codex", runId: run.id, instructions: "producer" });
    const batch = store.delegateBatch({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR,
      surface: "codex", runId: run.id, items: [{ instructions: "consumer", dependsOn: [producer.task.id] }] });
    expect(batch.items[0]!.task.metadata?.dependsOn).toEqual([producer.task.id]);
  });

  it("applies Serai-native fleet lane presets to child tasks and delegation records", () => {
    const store = new InMemoryHubStore(createDemoDataset());

    const result = store.delegateBatch({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: "codex",
      items: [
        { instructions: "Implement the fleet preset", laneRole: "executor", laneClaims: ["packages/core/src/fleet-lanes.ts"] },
        { instructions: "Review the fleet preset", laneRole: "reviewer" },
        { instructions: "Do quick repo search", fleetCategory: "quick" }
      ],
      now
    });

    const [executor, reviewer, quick] = result.items;
    expect(executor!.task.providerAdapter).toBe(`codex/${DEFAULT_CODEX_FLEET_MODEL}/high`);
    expect(reviewer!.task.providerAdapter).toBe(`codex/${DEFAULT_CODEX_FLEET_MODEL}/max`);
    // The quick tier is a cheaper EFFORT, not a cheaper model: one fleet model id, `low` effort.
    expect(quick!.task.providerAdapter).toBe(`codex/${DEFAULT_CODEX_FLEET_MODEL}/low`);

    const executorFleet = readFleetLaneMetadata(executor!.task.metadata);
    expect(executorFleet).toMatchObject({
      laneRole: "executor",
      category: "standard",
      readOnly: false,
      providerAdapter: `codex/${DEFAULT_CODEX_FLEET_MODEL}/high`
    });
    expect(executorFleet?.completionContract.requiredResultFields).toEqual([
      "summary",
      "commands",
      "touchedFiles",
      "diagnostics",
      "evidenceRefs",
      "verificationStatus"
    ]);
    expect(readFleetLaneMetadata(executor!.delegation.metadata)).toMatchObject({
      laneRole: "executor",
      category: "standard"
    });
    expect(readFleetLaneMetadata(reviewer!.task.metadata)?.laneRole).toBe("code-reviewer");
    expect(readFleetLaneMetadata(quick!.task.metadata)).toMatchObject({ category: "quick", laneRole: undefined });
  });

  it("requires writable fleet lanes to declare lane claims before minting work", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const taskCount = store.snapshot().workflowTasks.length;

    expect(() =>
      store.delegateTask({
        workspaceId: WS,
        projectId: PROJECT,
        actorId: ACTOR,
        surface: "codex",
        instructions: "Implement without an ownership claim",
        laneRole: "executor",
        now
      })
    ).toThrow(/Writable delegation \(executor\) requires laneClaims/);

    expect(store.snapshot().workflowTasks).toHaveLength(taskCount);
  });

  it("rejects overlapping writable fleet lane claims before creating the batch run", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const runsBefore = store.snapshot().runs.length;
    const receiptsBefore = store.snapshot().receipts.length;

    expect(() =>
      store.delegateBatch({
        workspaceId: WS,
        projectId: PROJECT,
        actorId: ACTOR,
        surface: "codex",
        items: [
          { instructions: "Implement shared core area", laneRole: "executor", laneClaims: ["packages/core/src/**"] },
          { instructions: "Implement one core file", laneRole: "executor", laneClaims: ["packages/core/src/delegation.ts"] }
        ],
        now
      })
    ).toThrow(/Writable fleet lane claims overlap between batch item 0 \(executor\).*batch item 1 \(executor\)/);

    expect(store.snapshot().runs).toHaveLength(runsBefore);
    expect(store.snapshot().receipts).toHaveLength(receiptsBefore);
  });

  it("allows an explicitly justified writable claim overlap", () => {
    const store = new InMemoryHubStore(createDemoDataset());

    const result = store.delegateBatch({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: "codex",
      metadata: { fleetClaimPolicy: { allowOverlap: true, reason: "shared barrel export integration" } },
      items: [
        { instructions: "Implement feature files", laneRole: "executor", laneClaims: ["packages/core/src/**"] },
        { instructions: "Integrate shared export", laneRole: "executor", laneClaims: ["packages/core/src/index.ts"] }
      ],
      now
    });

    expect(result.items).toHaveLength(2);
    expect(result.items[0]!.task.metadata?.fleetClaimPolicy).toMatchObject({
      allowOverlap: true,
      reason: "shared barrel export integration"
    });
    expect(result.items.every((item) => readFleetLaneMetadata(item.task.metadata)?.laneRole === "executor")).toBe(true);
  });

  it("records sibling lane claims on batch children so briefs can render do-not-touch boundaries", () => {
    const store = new InMemoryHubStore(createDemoDataset());

    const result = store.delegateBatch({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: "codex",
      items: [
        { instructions: "Implement core fleet logic", laneRole: "executor", laneClaims: ["packages/core/src/fleet-lanes.ts"] },
        { instructions: "Implement CLI coverage", laneRole: "executor", laneClaims: ["apps/cli/test/cli.test.ts"] },
        { instructions: "Review docs only", laneRole: "code-reviewer", laneClaims: ["docs/prd/agent-amplification.md"] }
      ],
      now
    });

    const firstBatch = result.items[0]!.task.metadata?.fleetBatch as {
      schemaVersion?: string;
      fanOutGroupId?: string;
      itemIndex?: number;
      siblingLaneClaims?: Array<{ index: number; laneRole?: string; readOnly?: boolean; laneClaims: string[] }>;
    };
    expect(firstBatch).toMatchObject({
      schemaVersion: "fleet-batch-lanes.v1",
      fanOutGroupId: result.fanOutGroupId,
      itemIndex: 0
    });
    expect(firstBatch.siblingLaneClaims).toEqual([
      { index: 1, laneRole: "executor", fleetCategory: "standard", readOnly: false, laneClaims: ["apps/cli/test/cli.test.ts"] },
      { index: 2, laneRole: "code-reviewer", fleetCategory: "gate", readOnly: true, laneClaims: ["docs/prd/agent-amplification.md"] }
    ]);
    expect(result.items[1]!.delegation.metadata?.fleetBatch).toMatchObject({
      itemIndex: 1,
      siblingLaneClaims: [
        { index: 0, laneRole: "executor", laneClaims: ["packages/core/src/fleet-lanes.ts"] },
        { index: 2, laneRole: "code-reviewer", laneClaims: ["docs/prd/agent-amplification.md"] }
      ]
    });
  });

  it("creates one parent run and N linked children with an identical contextSnapshotId", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const runsBefore = store.snapshot().runs.length;

    const result = store.delegateBatch({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: "codex",
      contextSnapshotId: "snap_abc123",
      items: batchItems(3),
      now
    });

    expect(result.items).toHaveLength(3);
    // Every child links to the SINGLE parent run — the hub never mints a run per child.
    for (const child of result.items) {
      expect(child.delegation.runId).toBe(result.parentRun.id);
      expect(child.task.runId).toBe(result.parentRun.id);
      expect(child.task.fanOutGroupId).toBe(result.fanOutGroupId);
      expect(child.delegation.fanOutGroupId).toBe(result.fanOutGroupId);
      expect(child.task.contextSnapshotId).toBe("snap_abc123");
      expect(child.delegation.contextSnapshotId).toBe("snap_abc123");
    }

    // Exactly ONE new run for the whole fan-out.
    expect(store.snapshot().runs.length).toBe(runsBefore + 1);
    const grouped = store.snapshot().delegationRecords.filter((record) => record.fanOutGroupId === result.fanOutGroupId);
    expect(grouped).toHaveLength(3);
  });

  it("records one BatchDelegationStarted event and one batch receipt, suppressing per-child receipts", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const batchReceiptsBefore = store.snapshot().receipts.filter((r) => r.toolName === "hub_delegate_batch").length;
    const childReceiptsBefore = store.snapshot().receipts.filter((r) => r.toolName === "hub_delegate_task").length;

    const result = store.delegateBatch({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: "codex",
      contextSnapshotId: "snap_batch_evt",
      items: batchItems(3),
      now
    });

    const batchEvents = store
      .snapshot()
      .runEvents.filter((event) => event.runId === result.parentRun.id && event.eventType === "BatchDelegationStarted");
    expect(batchEvents).toHaveLength(1);
    expect(batchEvents[0]!.safePayload).toMatchObject({ itemCount: 3, fanOutGroupId: result.fanOutGroupId });

    const batchReceiptsAfter = store.snapshot().receipts.filter((r) => r.toolName === "hub_delegate_batch").length;
    const childReceiptsAfter = store.snapshot().receipts.filter((r) => r.toolName === "hub_delegate_task").length;
    // Exactly one batch receipt; zero per-child hub_delegate_task receipts.
    expect(batchReceiptsAfter - batchReceiptsBefore).toBe(1);
    expect(childReceiptsAfter - childReceiptsBefore).toBe(0);
    // Every child's receipt id points at the single batch receipt.
    for (const child of result.items) {
      expect(child.delegationReceipt.id).toBe(result.batchReceipt.id);
      expect(child.delegation.receiptId).toBe(result.batchReceipt.id);
    }
  });

  it("returns the original batch lineage on an idempotent retry", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const first = store.delegateBatch({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: "codex",
      idempotencyKey: "batch-retry",
      contextSnapshotId: "snap_retry_original",
      items: batchItems(2),
      now
    });

    const second = store.delegateBatch({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: "codex",
      idempotencyKey: "batch-retry",
      contextSnapshotId: "snap_retry_changed",
      items: batchItems(2),
      now
    });

    expect(second.fanOutGroupId).toBe(first.fanOutGroupId);
    expect(second.contextSnapshotId).toBe(first.contextSnapshotId);
    expect(second.batchReceipt.id).toBe(first.batchReceipt.id);
    expect(second.batchEvent.id).toBe(first.batchEvent.id);
    expect(second.items.map((item) => item.task.id)).toEqual(first.items.map((item) => item.task.id));
    expect(second.items.every((item) => item.task.fanOutGroupId === second.fanOutGroupId)).toBe(true);
    expect(second.items.every((item) => item.task.contextSnapshotId === second.contextSnapshotId)).toBe(true);

    const snapshot = store.snapshot();
    expect(snapshot.receipts.filter((receipt) => receipt.idempotencyKey === "batch-retry:hub_delegate_batch")).toHaveLength(1);
    expect(snapshot.runEvents.filter((event) => event.idempotencyKey === "batch-retry:batch-delegation-started")).toHaveLength(1);
  });

  it("deduplicates a re-batched child by its per-item idempotency key", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const items = batchItems(3).map((item, index) => ({
      ...item,
      idempotencyKey: `fleet-program:fog-rebatch:call-${index}:hash-${index}`
    }));
    const first = store.delegateBatch({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: "codex",
      fanOutGroupId: "fog-rebatch",
      idempotencyKey: "fleet-program:fog-rebatch:calls-0-1-2",
      items,
      now
    });

    const replay = store.delegateBatch({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: "codex",
      runId: first.parentRun.id,
      fanOutGroupId: first.fanOutGroupId,
      idempotencyKey: "fleet-program:fog-rebatch:calls-2",
      items: [items[2]!],
      now
    });

    expect(replay.parentRun.id).toBe(first.parentRun.id);
    expect(replay.items[0]?.deduplicated).toBe(true);
    expect(replay.items[0]?.task.id).toBe(first.items[2]?.task.id);
    expect(
      store.snapshot().workflowTasks.filter(
        (task) => task.idempotencyKey === "fleet-program:fog-rebatch:call-2:hash-2:workflow-task"
      )
    ).toHaveLength(1);
  });

  it("emits exactly one contextSnapshotId across all children (single-snapshot invariant)", () => {
    // HubDataset has no separate contextSnapshots collection — contextSnapshotId is a
    // deterministic id stored only as a field. The "no per-child re-compile" acceptance
    // is therefore validated by all children sharing ONE identical id that also equals
    // the parent run's, not by counting a collection.
    const store = new InMemoryHubStore(createDemoDataset());
    const result = store.delegateBatch({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: "codex",
      contextSnapshotId: "snap_unique_xyz",
      items: batchItems(4),
      now
    });

    const snapshotIds = result.items.flatMap((child) => [child.task.contextSnapshotId, child.delegation.contextSnapshotId]);
    expect(new Set(snapshotIds).size).toBe(1);
    expect(snapshotIds[0]).toBe("snap_unique_xyz");
    expect(result.parentRun.contextSnapshotId).toBe("snap_unique_xyz");
    expect(result.contextSnapshotId).toBe("snap_unique_xyz");
  });

  it("reuses a supplied runId, caps at 50 items, and links without a snapshot when omitted", () => {
    // A: reuse an existing run — no new run is minted.
    const storeA = new InMemoryHubStore(createDemoDataset());
    const parent = storeA.startRun({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: "codex", now });
    const runsAfterStart = storeA.snapshot().runs.length;
    const reused = storeA.delegateBatch({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: "codex",
      runId: parent.run.id,
      items: batchItems(2),
      now
    });
    expect(reused.parentRun.id).toBe(parent.run.id);
    expect(storeA.snapshot().runs.length).toBe(runsAfterStart);

    // B: over-cap throws.
    const storeB = new InMemoryHubStore(createDemoDataset());
    expect(() =>
      storeB.delegateBatch({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: "codex", items: batchItems(51), now })
    ).toThrow(/capped at 50/);

    // C: omit contextSnapshotId — children still share one group, snapshot ids undefined.
    const storeC = new InMemoryHubStore(createDemoDataset());
    const noSnap = storeC.delegateBatch({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: "codex", items: batchItems(3), now });
    const groups = new Set(noSnap.items.map((child) => child.task.fanOutGroupId));
    expect(groups.size).toBe(1);
    expect(noSnap.contextSnapshotId).toBeUndefined();
    expect(noSnap.parentRun.contextSnapshotId).toBeUndefined();
    for (const child of noSnap.items) {
      expect(child.task.contextSnapshotId).toBeUndefined();
      expect(child.delegation.contextSnapshotId).toBeUndefined();
    }
  });

  it("rejects an empty batch and items with blank instructions", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    expect(() =>
      store.delegateBatch({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: "codex", items: [], now })
    ).toThrow(/at least one item/);
    expect(() =>
      store.delegateBatch({
        workspaceId: WS,
        projectId: PROJECT,
        actorId: ACTOR,
        surface: "codex",
        items: [{ instructions: "   " }],
        now
      })
    ).toThrow(/requires instructions/);
  });
});

describe("delegateTask idempotency", () => {
  it("keeps the workflow task and delegation receipt lineage resolvable", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const delegated = store.delegateTask({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: "codex",
      instructions: "verify receipt lineage",
      assignedActorId: "agent_worker",
      assignedSurface: "codex"
    });

    const receipts = store.snapshot().receipts;
    expect(receipts.some((receipt) => receipt.id === delegated.task.receiptId)).toBe(true);
    expect(receipts.some((receipt) => receipt.id === delegated.delegation.receiptId)).toBe(true);
    expect(delegated.receipt.id).toBe(delegated.task.receiptId);
    expect(delegated.delegationReceipt.id).toBe(delegated.delegation.receiptId);
  });

  it("deduplicates non-terminal retries with an implicit stable key", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const first = store.delegateTask({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: "codex",
      instructions: "retry-safe lane",
      assignedActorId: "agent_worker",
      assignedSurface: "codex",
      laneClaims: ["packages/core/src/delegation.ts"]
    });
    const second = store.delegateTask({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: "codex",
      instructions: "retry-safe lane",
      assignedActorId: "agent_worker",
      assignedSurface: "codex",
      laneClaims: ["packages/core/src/delegation.ts"]
    });

    expect(second.deduplicated).toBe(true);
    expect(second.task.id).toBe(first.task.id);
    expect(second.run.id).toBe(first.run.id);
    expect(store.snapshot().workflowTasks.filter((task) => task.safeInput.instructions === "retry-safe lane")).toHaveLength(1);
  });

  it("repairs a half-persisted task creation receipt before deduplicating", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const input = {
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: "codex" as const,
      instructions: "repair poisoned delegation",
      assignedActorId: "agent_worker",
      assignedSurface: "codex" as const,
      idempotencyKey: "repair-poisoned-delegation"
    };
    const first = store.delegateTask(input);
    const receiptIndex = store.snapshot().receipts.findIndex((receipt) => receipt.id === first.task.receiptId);
    store.snapshot().receipts.splice(receiptIndex, 1);

    const retried = store.delegateTask(input);

    expect(retried).toMatchObject({ deduplicated: true, task: { id: first.task.id } });
    expect(retried.receipt.id).toBe(first.task.receiptId);
    expect(retried.receipt.metadata).toMatchObject({ creationReceiptRepair: true });
    expect(store.snapshot().workflowTasks.filter((task) => task.id === first.task.id)).toHaveLength(1);
  });

  it("creates a new task for differing content", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const first = store.delegateTask({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: "codex", instructions: "lane A" });
    const second = store.delegateTask({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: "codex", instructions: "lane B" });

    expect(second.deduplicated).toBeUndefined();
    expect(second.task.id).not.toBe(first.task.id);
  });

  it("allows re-delegation after the original task reaches a terminal state", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const first = store.delegateTask({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: "codex",
      instructions: "rerun after done",
      idempotencyKey: "rerunnable"
    });
    store.completeWorkflowTask({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      taskId: first.task.id,
      safeResult: { ok: true }
    });
    const second = store.delegateTask({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: "codex",
      instructions: "rerun after done",
      idempotencyKey: "rerunnable"
    });

    expect(second.deduplicated).toBeUndefined();
    expect(second.task.id).not.toBe(first.task.id);
    expect(second.run.id).not.toBe(first.run.id);
    expect(second.task.idempotencyKey).toBe("rerunnable#g2:workflow-task");
  });

  it("mints a fresh generation when identical content is re-delegated after a cancel", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const input: DelegateTaskInput = {
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: "codex",
      instructions: "rebuild lane after cancel",
      assignedActorId: "agent_worker",
      assignedSurface: "codex",
      laneClaims: ["packages/core/src/delegation.ts"]
    };
    const first = store.delegateTask(input);
    store.cancelWorkflowTask({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, taskId: first.task.id, reason: "operator cancel" });

    const second = store.delegateTask(input);

    // Fresh task + run — never a resurrection, never a hard duplicate-key failure.
    expect(second.deduplicated).toBeUndefined();
    expect(second.task.id).not.toBe(first.task.id);
    expect(second.run.id).not.toBe(first.run.id);
    // The re-mint is generation 2, so its idempotency key differs from the
    // cancelled task's — the live workflow_tasks_idempotency_idx would accept it
    // instead of rejecting on the duplicate content hash (flywheel-reported bug).
    expect(first.task.idempotencyKey).toMatch(/:workflow-task$/);
    expect(first.task.idempotencyKey).not.toMatch(/#g\d+:workflow-task$/);
    expect(second.task.idempotencyKey).toMatch(/#g2:workflow-task$/);
    expect(second.task.idempotencyKey).not.toBe(first.task.idempotencyKey);
  });

  it("keeps the salted generation idempotent — a later retry dedups to the live re-mint", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const input: DelegateTaskInput = {
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: "codex",
      instructions: "retry then dedup",
      assignedActorId: "agent_worker",
      assignedSurface: "codex"
    };
    const first = store.delegateTask(input);
    store.cancelWorkflowTask({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, taskId: first.task.id });
    const second = store.delegateTask(input);
    const third = store.delegateTask(input);

    // The g2 task is live, so a third identical delegation dedups to it rather
    // than minting g3 — re-delegation stays idempotent within a generation.
    expect(third.deduplicated).toBe(true);
    expect(third.task.id).toBe(second.task.id);
  });

  it("advances the generation again when the re-minted task is also cancelled", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const input: DelegateTaskInput = {
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: "codex",
      instructions: "cancel twice",
      assignedActorId: "agent_worker",
      assignedSurface: "codex"
    };
    const first = store.delegateTask(input);
    store.cancelWorkflowTask({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, taskId: first.task.id });
    const second = store.delegateTask(input);
    store.cancelWorkflowTask({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, taskId: second.task.id });
    const third = store.delegateTask(input);

    expect(third.deduplicated).toBeUndefined();
    expect(third.task.id).not.toBe(second.task.id);
    expect(third.task.idempotencyKey).toMatch(/#g3:workflow-task$/);
  });

  it("routes delegate task calls through an atomic implementation when the store provides one", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    let atomicCalls = 0;
    const atomicStore = Object.assign(store, {
      delegateTaskAtomic: async (input: DelegateTaskInput) => {
        atomicCalls += 1;
        return store.delegateTask(input);
      }
    });

    const delegated = await delegateTaskViaStore(atomicStore, {
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: "codex",
      instructions: "route through atomic delegate",
      assignedActorId: "agent_worker",
      assignedSurface: "codex"
    });

    expect(atomicCalls).toBe(1);
    expect(delegated.task.kind).toBe("delegation");
    expect(delegated.delegation.taskId).toBe(delegated.task.id);
  });

  it("pins atomic delegate receipt flush before RPC and converges idempotent retries", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const calls: string[] = [];
    const committedByKey = new Map<string, DelegateTaskResult>();
    let rpcCalls = 0;
    const atomicStore = Object.assign(store, {
      delegateTaskAtomic: async (input: DelegateTaskInput) => {
        calls.push("appendReceipt:start");
        await Promise.resolve();
        calls.push("appendReceipt:resolved");
        calls.push("flush:start");
        await Promise.resolve();
        calls.push("flush:resolved");
        calls.push("rpc:create_delegation_task_once");
        rpcCalls += 1;
        const key = input.idempotencyKey ?? input.instructions;
        const existing = committedByKey.get(key);
        if (existing) return { ...existing, existing: true, deduplicated: true };
        const created = store.delegateTask(input);
        committedByKey.set(key, created);
        return created;
      }
    });
    const input: DelegateTaskInput = {
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: "codex",
      instructions: "atomic convergence lane",
      assignedActorId: "agent_worker",
      assignedSurface: "codex",
      idempotencyKey: "atomic-convergence"
    };

    const [first, second] = await Promise.all([
      delegateTaskViaStore(atomicStore, input),
      delegateTaskViaStore(atomicStore, input)
    ]);
    const firstRpc = calls.indexOf("rpc:create_delegation_task_once");

    expect(calls.indexOf("appendReceipt:resolved")).toBeLessThan(firstRpc);
    expect(calls.indexOf("flush:resolved")).toBeLessThan(firstRpc);
    expect(rpcCalls).toBe(2);
    expect(second.deduplicated).toBe(true);
    expect(second.task.id).toBe(first.task.id);
    expect(store.snapshot().workflowTasks.filter((task) => task.idempotencyKey === "atomic-convergence:workflow-task")).toHaveLength(1);
  });
});

describe("registerLocalToolOnStore", () => {
  it("rejects legacy manual/local registration without mutating either ledger", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const toolsBefore = store.snapshot().tools.length;
    const receiptsBefore = store.snapshot().receipts.length;

    expect(() => registerLocalToolOnStore(store, {
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: "codex",
      name: "ops.deploy_contabo",
      riskLevel: "write",
      description: "Deploy Serai on Contabo.",
      requiresApproval: true,
      executorBackend: "local",
      allowedSurfaces: ["codex", "cli"],
      now
    })).toThrow(/manual tools are reference-only/i);

    expect(store.snapshot().tools).toHaveLength(toolsBefore);
    expect(store.snapshot().receipts).toHaveLength(receiptsBefore);
  });

  it("rejects a not-implemented backend before manual registration can write", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    expect(() => registerLocalToolOnStore(store, {
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: "codex",
      name: "ops.future_sandbox",
      riskLevel: "write",
      description: "A future sandbox action.",
      executorBackend: "daytona"
    })).toThrow(/declared for historical compatibility but is not executable/i);
  });
});

describe("delegated task risk level (JEVFIX-FU3)", () => {
  const RISKS = ["read", "write", "external", "destructive"] as const;
  type Risk = (typeof RISKS)[number];

  // A fresh dataset whose catalog carries one in-scope tool per risk level. The four rows are
  // cloned from whatever tool the demo catalog lists first for this scope, so no fixture id or
  // name is pinned and the only thing that differs between them is the registered risk.
  function storeWithOneToolPerRisk() {
    const dataset = createDemoDataset();
    const template = dataset.tools.find((tool) => tool.workspaceId === WS && (!tool.projectId || tool.projectId === PROJECT));
    if (!template) throw new Error("demo catalog has no tool in the delegation scope");
    const names = {} as Record<Risk, string>;
    for (const risk of RISKS) {
      names[risk] = `risk_probe.${risk}_target`;
      dataset.tools.push({ ...template, id: `tool_risk_probe_${risk}`, name: names[risk], riskLevel: risk });
    }
    return { dataset, template, names, store: new InMemoryHubStore(dataset) };
  }

  function delegateAt(store: InMemoryHubStore, targetToolName: string | undefined) {
    return store.delegateTask({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: "codex",
      instructions: `risk probe for ${targetToolName ?? "no target"}`,
      assignedActorId: "agent_worker",
      assignedSurface: "codex",
      targetToolName,
      requiresApproval: true,
      approvalReason: "risk probe",
      now
    });
  }

  it.each([
    { target: "read" as const, expected: "write" },
    { target: "write" as const, expected: "write" },
    { target: "external" as const, expected: "external" },
    { target: "destructive" as const, expected: "destructive" }
  ])("stamps $expected on the task, approval and receipt for a target registered $target", ({ target, expected }) => {
    const { store, names } = storeWithOneToolPerRisk();
    const delegated = delegateAt(store, names[target]);

    expect(delegated.receipt.toolName).toBe("hub_create_workflow_task");
    expect(delegated.receipt.riskLevel).toBe(expected);
    expect(delegated.approval).toBeDefined();
    expect(delegated.approval!.toolName).toBe(names[target]);
    expect(delegated.approval!.riskLevel).toBe(expected);
    expect(delegated.delegationReceipt.toolName).toBe("hub_delegate_task");
    expect(delegated.delegationReceipt.riskLevel).toBe(expected);
    // The stored rows carry the same value as the returned ones.
    const snapshot = store.snapshot();
    expect(snapshot.receipts.find((receipt) => receipt.id === delegated.task.receiptId)?.riskLevel).toBe(expected);
    expect(snapshot.approvals.find((approval) => approval.id === delegated.task.approvalId)?.riskLevel).toBe(expected);
  });

  it("keeps write for a target name the catalog does not register", () => {
    const { store } = storeWithOneToolPerRisk();
    const delegated = delegateAt(store, "risk_probe.never_registered");

    expect(delegated.receipt.riskLevel).toBe("write");
    expect(delegated.approval!.riskLevel).toBe("write");
    expect(delegated.delegationReceipt.riskLevel).toBe("write");
  });

  it("keeps read when the delegation names no target tool", () => {
    const { store } = storeWithOneToolPerRisk();
    const delegated = delegateAt(store, undefined);

    expect(delegated.receipt.riskLevel).toBe("read");
    expect(delegated.approval!.riskLevel).toBe("read");
    expect(delegated.delegationReceipt.riskLevel).toBe("read");
  });

  it("takes the highest registered risk when two in-scope rows share the target name", () => {
    const { dataset, template, names } = storeWithOneToolPerRisk();
    // Listed BEFORE the destructive row would be found by a first-match lookup.
    dataset.tools.unshift({ ...template, id: "tool_risk_probe_shadow", name: names.destructive, riskLevel: "read" });
    const delegated = delegateAt(new InMemoryHubStore(dataset), names.destructive);

    expect(delegated.receipt.riskLevel).toBe("destructive");
    expect(delegated.approval!.riskLevel).toBe("destructive");
    expect(delegated.delegationReceipt.riskLevel).toBe("destructive");
  });

  it("ignores a same-named tool registered in another workspace or another project", () => {
    const { dataset, template } = storeWithOneToolPerRisk();
    const name = "risk_probe.foreign_only";
    dataset.tools.push(
      { ...template, id: "tool_risk_probe_other_ws", workspaceId: "ws_other", name, riskLevel: "destructive" },
      { ...template, id: "tool_risk_probe_other_project", scope: "project", projectId: "proj_other", name, riskLevel: "destructive" }
    );
    const delegated = delegateAt(new InMemoryHubStore(dataset), name);

    expect(delegated.receipt.riskLevel).toBe("write");
    expect(delegated.approval!.riskLevel).toBe("write");
    expect(delegated.delegationReceipt.riskLevel).toBe("write");
  });
});

describe("hub_delegate_batch receipt risk level (w7-task-risk)", () => {
  const RISKS = ["read", "write", "external", "destructive"] as const;
  type Risk = (typeof RISKS)[number];

  // One in-scope catalog row per risk level, cloned from the first in-scope demo tool so only
  // the registered risk differs and no fixture id is pinned.
  function storeWithOneToolPerRisk() {
    const dataset = createDemoDataset();
    const template = dataset.tools.find((tool) => tool.workspaceId === WS && (!tool.projectId || tool.projectId === PROJECT));
    if (!template) throw new Error("demo catalog has no tool in the delegation scope");
    const names = {} as Record<Risk, string>;
    for (const risk of RISKS) {
      names[risk] = `batch_risk_probe.${risk}_target`;
      dataset.tools.push({ ...template, id: `tool_batch_risk_probe_${risk}`, name: names[risk], riskLevel: risk });
    }
    return { dataset, template, names };
  }

  function batchAt(store: InMemoryHubStore, targets: Array<string | undefined>, idempotencyKey?: string) {
    return store.delegateBatch({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: "codex",
      idempotencyKey,
      items: targets.map((targetToolName, index) => ({
        instructions: `batch risk probe ${index}`,
        assignedActorId: `agent_worker_${index}`,
        targetToolName
      })),
      now
    });
  }

  function storedBatchReceipts(store: InMemoryHubStore) {
    return store.snapshot().receipts.filter((receipt) => receipt.toolName === "hub_delegate_batch");
  }

  it.each([
    { label: "read / write / destructive", targets: ["read", "write", "destructive"] as Risk[], expected: "destructive" },
    { label: "destructive listed first", targets: ["destructive", "read"] as Risk[], expected: "destructive" },
    { label: "read / external", targets: ["read", "external"] as Risk[], expected: "external" },
    { label: "read only", targets: ["read", "read"] as Risk[], expected: "write" }
  ])("stamps $expected on the batch receipt for children targeting $label", ({ targets, expected }) => {
    const { dataset, names } = storeWithOneToolPerRisk();
    const store = new InMemoryHubStore(dataset);
    const result = batchAt(store, targets.map((risk) => names[risk]));

    expect(result.batchReceipt.toolName).toBe("hub_delegate_batch");
    expect(result.batchReceipt.riskLevel).toBe(expected);
    const stored = storedBatchReceipts(store);
    expect(stored).toHaveLength(1);
    expect(stored[0]!.riskLevel).toBe(expected);
    // Every child reuses the one batch receipt, so each child's delegation receipt shows it too.
    for (const item of result.items) expect(item.delegationReceipt.id).toBe(result.batchReceipt.id);
  });

  it("raises for one targeted child among untargeted ones", () => {
    const { dataset, names } = storeWithOneToolPerRisk();
    const result = batchAt(new InMemoryHubStore(dataset), [undefined, names.external, undefined]);

    expect(result.batchReceipt.riskLevel).toBe("external");
  });

  it("keeps write when no child names a target, and for a name the catalog does not register", () => {
    const { dataset } = storeWithOneToolPerRisk();
    expect(batchAt(new InMemoryHubStore(dataset), [undefined, undefined]).batchReceipt.riskLevel).toBe("write");
    expect(
      batchAt(new InMemoryHubStore(createDemoDataset()), ["batch_risk_probe.never_registered"]).batchReceipt.riskLevel
    ).toBe("write");
  });

  it("takes the highest registered risk when a read row shadows the destructive row of the same name", () => {
    const { dataset, template, names } = storeWithOneToolPerRisk();
    dataset.tools.unshift({ ...template, id: "tool_batch_risk_probe_shadow", name: names.destructive, riskLevel: "read" });

    expect(batchAt(new InMemoryHubStore(dataset), [names.destructive]).batchReceipt.riskLevel).toBe("destructive");
  });

  it("ignores a same-named tool registered in another workspace or another project", () => {
    const { dataset, template } = storeWithOneToolPerRisk();
    const name = "batch_risk_probe.foreign_only";
    dataset.tools.push(
      { ...template, id: "tool_batch_risk_probe_other_ws", workspaceId: "ws_other", name, riskLevel: "destructive" },
      { ...template, id: "tool_batch_risk_probe_other_project", scope: "project", projectId: "proj_other", name, riskLevel: "destructive" }
    );

    expect(batchAt(new InMemoryHubStore(dataset), [name]).batchReceipt.riskLevel).toBe("write");
  });

  it("keeps the first batch receipt on an idempotent replay, even when the replay names no target", () => {
    const { dataset, names } = storeWithOneToolPerRisk();
    const store = new InMemoryHubStore(dataset);
    const first = batchAt(store, [names.read, names.destructive], "batch-risk-replay");
    expect(first.batchReceipt.riskLevel).toBe("destructive");

    const replay = batchAt(store, [undefined, undefined], "batch-risk-replay");

    expect(replay.batchReceipt.id).toBe(first.batchReceipt.id);
    expect(replay.batchReceipt.riskLevel).toBe("destructive");
    const stored = storedBatchReceipts(store);
    expect(stored).toHaveLength(1);
    expect(stored[0]!.riskLevel).toBe("destructive");
  });
});

describe("loadSourcesFromDataset skill audience", () => {
  it("keeps a seat-private skill out of another actor's sources, as listSkills does", () => {
    const dataset = createDemoDataset();
    const privateSkill = createSkillCandidate({
      id: "skill_private_source_runbook",
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      name: "Private Source Runbook",
      description: "PRIVATE_SOURCE_DESCRIPTION",
      triggerReason: "private source trigger",
      draftContent: "# Private\n\nbody",
      status: "active"
    });
    dataset.skills = [privateSkill];
    dataset.resourceMarkings.push(createResourceMarking({
      workspaceId: WS,
      projectId: PROJECT,
      resourceKind: "skill",
      resourceId: privateSkill.id,
      audience: "seat-private",
      seatOwnerId: "user_avenox",
      createdBy: ACTOR
    }));

    const foreign = loadSourcesFromDataset(dataset, {
      workspaceId: WS, projectId: PROJECT, actorId: "agent_readonly", kinds: ["skill"], source: privateSkill.id
    });
    expect(foreign.sources).toEqual([]);
    expect(foreign.selected).toBeUndefined();
    expect(JSON.stringify(foreign)).not.toContain("PRIVATE_SOURCE_DESCRIPTION");

    const owner = loadSourcesFromDataset(dataset, { workspaceId: WS, projectId: PROJECT, actorId: ACTOR, kinds: ["skill"] });
    expect(owner.sources.map((item) => item.id)).toEqual([privateSkill.id]);
  });
});
