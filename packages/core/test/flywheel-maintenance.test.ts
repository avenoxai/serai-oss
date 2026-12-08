import type { SupabaseClient } from "@supabase/supabase-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FLYWHEEL_SETTLEMENT_REAPER_SCHEDULE_TEMPLATE,
  FLYWHEEL_WEEKLY_DIGEST_SCHEDULE_TEMPLATE
} from "../src/agent-templates.js";
import {
  FLYWHEEL_RECONCILIATION_TOOL,
  projectFlywheelWeeklyDigest,
  reconcileFlywheelOnStore
} from "../src/flywheel-maintenance.js";
import { createDemoDataset } from "../src/fixtures.js";
import { InMemoryHubStore } from "../src/store.js";
import { SupabaseHubStore } from "../src/supabase-store.js";
import type {
  GoalProfile,
  HubDataset,
  SkillForgeCluster,
  TriggerRegistration,
  WorkflowLiveItem
} from "../src/types.js";

const NOW = "2026-08-23T12:00:00.000Z";
const OLD = "2026-08-01T12:00:00.000Z";
const WS = "ws_demo";
const PROJECT = "proj_serai";
const ACTOR = "agent_codex";
const ORCHESTRATOR = "agent_claude_code";
const SCOPE = { workspaceId: WS, projectId: PROJECT } as const;

function cleanDataset(): HubDataset {
  const dataset = createDemoDataset();
  dataset.runs = [];
  dataset.runEvents = [];
  dataset.workflowTasks = [];
  dataset.delegationRecords = [];
  dataset.delegationMessages = [];
  dataset.workflowLiveItems = [];
  dataset.warRoomEvents = [];
  dataset.skillForgeClusters = [];
  dataset.triggerRegistrations = [];
  dataset.scratchpadNotes = [];
  dataset.goalProfiles = [];
  dataset.receipts = [];
  dataset.checkpoints = [];
  return dataset;
}

function deferredFlywheelStore(seed: HubDataset, failOnceTable: string) {
  const writes: Array<{ table: string; op: "insert" | "update" | "upsert"; rows: Array<Record<string, unknown>> }> = [];
  const workspaceId = "11111111-1111-4111-8111-111111111111";
  const projectId = "22222222-2222-4222-8222-222222222222";
  const ownerId = "33333333-3333-4333-8333-333333333333";
  let injected = false;

  const makeBuilder = (table: string) => {
    let insertedRow: Record<string, unknown> | undefined;
    let writeError: { message: string } | null = null;
    const result = () => {
      if (writeError) return { data: null, error: writeError };
      if (insertedRow) return { data: insertedRow, error: null };
      if (table === "workspaces") return { data: { id: workspaceId, owner_id: ownerId, slug: "northwind" }, error: null };
      if (table === "projects") return { data: { id: projectId, owner_id: ownerId, slug: "serai" }, error: null };
      return { data: null, error: null };
    };
    const recordWrite = (op: "insert" | "update" | "upsert", row: Record<string, unknown> | Array<Record<string, unknown>>) => {
      const rows = Array.isArray(row) ? row : [row];
      insertedRow = rows.at(-1);
      writes.push({ table, op, rows });
      if (table === failOnceTable && !injected) {
        injected = true;
        writeError = { message: `${table} ${op} rejected (injected)` };
      }
    };
    const builder: Record<string, unknown> = {
      select: () => builder,
      delete: () => builder,
      eq: () => builder,
      is: () => builder,
      not: () => builder,
      or: () => builder,
      in: () => Promise.resolve({ data: [], error: null }),
      order: () => builder,
      limit: () => builder,
      maybeSingle: () => Promise.resolve(result()),
      single: () => Promise.resolve(result()),
      insert: (row: Record<string, unknown> | Array<Record<string, unknown>>) => {
        recordWrite("insert", row);
        return builder;
      },
      update: (row: Record<string, unknown>) => {
        recordWrite("update", row);
        return builder;
      },
      upsert: (row: Record<string, unknown> | Array<Record<string, unknown>>) => {
        recordWrite("upsert", row);
        return builder;
      },
      then: (onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) =>
        Promise.resolve(result()).then(onFulfilled, onRejected)
    };
    return builder;
  };

  const store = new SupabaseHubStore(seed, {
    url: "http://127.0.0.1:1",
    serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
    client: {
      from: (table: string) => makeBuilder(table),
      rpc: () => Promise.resolve({ data: null, error: null })
    } as unknown as SupabaseClient
  });
  return { store, writes };
}

function liveItem(id: string, expiresLiveAt: string): WorkflowLiveItem {
  return {
    id,
    ...SCOPE,
    actorId: ACTOR,
    surface: "codex",
    kind: "subagent",
    status: "running",
    title: `Live item ${id}`,
    sensitivity: "internal",
    safeSummary: { id },
    startedAt: OLD,
    updatedAt: OLD,
    expiresLiveAt
  };
}

function forgeCluster(
  id: string,
  recommendedAction: SkillForgeCluster["recommendedAction"],
  metadata?: Record<string, unknown>,
  updatedAt = OLD
): SkillForgeCluster {
  return {
    id,
    ...SCOPE,
    scope: "project",
    workflowFingerprint: `fingerprint-${id}`,
    observationIds: [],
    observationCount: 4,
    sessionCount: 3,
    actorIds: [ACTOR],
    signalKinds: ["receipt-threshold"],
    recommendedAction,
    confidence: 0.9,
    createdAt: OLD,
    updatedAt,
    metadata
  };
}

function trigger(
  id: string,
  status: TriggerRegistration["status"],
  orphanedAt?: string
): TriggerRegistration {
  return {
    id,
    ...SCOPE,
    scope: "project",
    ownerId: "user_avenox",
    actorId: ACTOR,
    surface: "codex",
    kind: "webhook",
    managedBy: "ui",
    status,
    name: id,
    displayName: id,
    sourceProvider: "github",
    sourceEvent: "push",
    manualOverrideEnabled: false,
    targetToolName: "missing_tool",
    safeConfig: {},
    createdAt: OLD,
    updatedAt: OLD,
    orphanedAt
  };
}

function staleGoal(): GoalProfile {
  return {
    id: "goal-stale",
    ...SCOPE,
    scope: "project",
    ownerId: "user_avenox",
    name: "Choose the next retention boundary",
    description: "Intent stays human-owned.",
    anchors: [],
    sourceWeightOverrides: {},
    toolBoosts: {},
    skillBoosts: {},
    status: "active",
    sourceReceiptIds: [],
    createdAt: OLD,
    updatedAt: OLD
  };
}

function seedDriftFixture(): { store: InMemoryHubStore; ids: Record<string, string> } {
  const store = new InMemoryHubStore(cleanDataset());
  const delegated = store.delegateTask({
    ...SCOPE,
    actorId: ORCHESTRATOR,
    surface: "claude-code",
    assignedActorId: ACTOR,
    assignedSurface: "codex",
    instructions: "Reconcile the flywheel fixture.",
    source: "flywheel-test",
    now: OLD
  });
  const question = store.askDelegationQuestion({
    ...SCOPE,
    actorId: ACTOR,
    surface: "codex",
    taskId: delegated.task.id,
    body: "Use the mechanical default?",
    options: ["yes", "no"],
    proposedDefault: "yes",
    ttlMinutes: 30,
    now: OLD
  });
  const guidance = store.issueDelegationGuidance({
    ...SCOPE,
    actorId: ORCHESTRATOR,
    surface: "claude-code",
    taskId: delegated.task.id,
    body: "Do not invent an acknowledgment.",
    now: OLD
  });
  store.appendWorkflowTask({
    ...delegated.task,
    status: "succeeded",
    completedAt: "2026-08-02T12:00:00.000Z",
    updatedAt: "2026-08-02T12:00:00.000Z"
  });

  store.snapshot().workflowLiveItems = [];
  store.appendWorkflowLiveItem(liveItem("live-expired", "2026-08-10T12:00:00.000Z"));
  store.appendWorkflowLiveItem(liveItem("live-current", "2026-08-24T12:00:00.000Z"));
  store.appendSkillForgeCluster(forgeCluster("forge-no-skill", "record-no-skill"));
  store.appendSkillForgeCluster(forgeCluster("forge-anonymous", "create-umbrella-skill"));
  store.appendSkillForgeCluster(forgeCluster("forge-stale-update", "update-existing-skill", {
    candidateName: "existing-skill-update"
  }, "2026-07-01T12:00:00.000Z"));
  store.appendSkillForgeCluster(forgeCluster("forge-manual-promotion", "create-umbrella-skill", {
    candidateName: "manual-promotion-candidate"
  }, "2026-08-22T12:00:00.000Z"));
  store.appendTriggerRegistration(trigger("trigger-missing", "active"));
  store.appendTriggerRegistration(trigger("trigger-old-orphan", "orphaned", OLD));
  store.snapshot().goalProfiles.push(staleGoal());

  return {
    store,
    ids: {
      task: delegated.task.id,
      delegation: delegated.delegation.id,
      question: question.message.id,
      guidance: guidance.message.id
    }
  };
}

function seedExpiredQuestionFixture(): { store: InMemoryHubStore; messageId: string } {
  const store = new InMemoryHubStore(cleanDataset());
  const delegated = store.delegateTask({
    ...SCOPE,
    actorId: ORCHESTRATOR,
    surface: "claude-code",
    assignedActorId: ACTOR,
    assignedSurface: "codex",
    instructions: "Expire one flywheel question.",
    source: "flywheel-question-test",
    now: OLD
  });
  const question = store.askDelegationQuestion({
    ...SCOPE,
    actorId: ACTOR,
    surface: "codex",
    taskId: delegated.task.id,
    body: "Use the stated default after TTL?",
    options: ["yes", "no"],
    proposedDefault: "yes",
    ttlMinutes: 30,
    now: OLD
  });
  return { store, messageId: question.message.id };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(NOW));
});

afterEach(() => {
  vi.useRealTimers();
});

describe("flywheel semi-automation v0", () => {
  it("dry-runs without writes, applies every found point mutation, and is idempotent", () => {
    const { store, ids } = seedDriftFixture();
    const before = JSON.stringify(store.snapshot());

    const dry = reconcileFlywheelOnStore(store, {
      ...SCOPE,
      actorId: ACTOR,
      surface: "codex",
      now: NOW
    });

    expect(dry).toMatchObject({ dryRun: true, found: 9, settled: 0, blocked: [] });
    expect(JSON.stringify(store.snapshot())).toBe(before);

    const applied = reconcileFlywheelOnStore(store, {
      ...SCOPE,
      actorId: ACTOR,
      surface: "codex",
      apply: true,
      now: NOW
    });

    expect(applied).toMatchObject({ dryRun: false, found: 9, settled: 9, blocked: [] });
    expect(new Set(applied.receiptIds).size).toBe(9);
    expect(store.snapshot().delegationRecords.find((item) => item.id === ids.delegation)?.status).toBe("succeeded");
    expect(store.snapshot().delegationMessages.find((item) => item.id === ids.question)).toMatchObject({
      status: "expired",
      answer: "yes",
      resolution: "expired-with-default"
    });
    expect(store.snapshot().delegationMessages.find((item) => item.id === ids.guidance)).toMatchObject({
      status: "expired",
      resolution: undefined
    });
    expect(store.snapshot().workflowLiveItems.find((item) => item.id === "live-expired")).toMatchObject({
      status: "archived",
      archivedAt: NOW
    });
    expect(store.snapshot().triggerRegistrations.find((item) => item.id === "trigger-missing")).toMatchObject({
      status: "orphaned",
      orphanedAt: NOW
    });
    expect(store.snapshot().triggerRegistrations.find((item) => item.id === "trigger-old-orphan")?.status).toBe("paused");
    expect(store.snapshot().skillForgeClusters.filter((item) => item.metadata?.flywheelSettlement)).toHaveLength(3);

    expect(applied.digest.summary).toMatchObject({ driftFound: 9, autoSettled: 9, blocked: 0, decisions: 1 });
    expect(applied.digest.decisions).toHaveLength(1);
    expect(applied.digest.markdown).toContain("## Decisions");
    expect(applied.digest.markdown).toContain("Choose the next retention boundary");

    const replay = reconcileFlywheelOnStore(store, {
      ...SCOPE,
      actorId: ACTOR,
      surface: "codex",
      apply: true,
      now: NOW
    });
    expect(replay).toMatchObject({ found: 0, settled: 0, blocked: [], receiptIds: [] });
  });

  it("checkpoints before applying a batch over 20 candidates", () => {
    const store = new InMemoryHubStore(cleanDataset());
    for (let index = 0; index < 21; index += 1) {
      store.appendWorkflowLiveItem(liveItem(`expired-${index}`, OLD));
    }

    const result = reconcileFlywheelOnStore(store, {
      ...SCOPE,
      actorId: ACTOR,
      surface: "codex",
      apply: true,
      now: NOW
    });

    expect(result).toMatchObject({ found: 21, settled: 21, blocked: [] });
    expect(result.checkpoint).toEqual(expect.objectContaining({ id: expect.any(String), receiptId: expect.any(String) }));
    expect(store.snapshot().checkpoints).toHaveLength(1);
    expect(result.digest.summary.autoSettled).toBe(21);
    expect(result.digest.autoSettled).toHaveLength(20);
    expect(result.digest.markdown).toContain("1 additional receipts omitted");
  });

  it.each([
    {
      kind: "delegation-drift",
      resourceId: (ids: Record<string, string>) => ids.delegation,
      fail: (store: InMemoryHubStore, message: string) => vi.spyOn(store, "appendDelegationRecord")
        .mockImplementationOnce(() => { throw new Error(message); })
    },
    {
      kind: "guidance-expiry",
      resourceId: (ids: Record<string, string>) => ids.guidance,
      fail: (store: InMemoryHubStore, message: string) => vi.spyOn(store, "appendDelegationMessage")
        .mockImplementationOnce(() => { throw new Error(message); })
    },
    {
      kind: "live-item-archive",
      resourceId: () => "live-expired",
      fail: (store: InMemoryHubStore, message: string) => vi.spyOn(store, "appendWorkflowLiveItem")
        .mockImplementationOnce(() => { throw new Error(message); })
    },
    {
      kind: "forge-anonymous-rejection",
      resourceId: () => "forge-anonymous",
      fail: (store: InMemoryHubStore, message: string) => vi.spyOn(store, "appendSkillForgeCluster")
        .mockImplementationOnce(() => { throw new Error(message); })
    },
    {
      kind: "trigger-orphan-disable",
      resourceId: () => "trigger-old-orphan",
      fail: (store: InMemoryHubStore, message: string) => vi.spyOn(store, "appendTriggerRegistration")
        .mockImplementationOnce(() => { throw new Error(message); })
    }
  ] as const)("voids the executed $kind receipt when its resource append fails", ({ kind, resourceId, fail }) => {
    const { store, ids } = seedDriftFixture();
    const id = resourceId(ids);
    const failure = `forced-${kind}-append-failure`;
    fail(store, failure);

    const result = reconcileFlywheelOnStore(store, {
      ...SCOPE,
      actorId: ACTOR,
      surface: "codex",
      apply: true,
      now: NOW
    });

    expect(result.blocked).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind, id, reason: failure })
    ]));
    expect(result.settledItems).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ kind, id })
    ]));
    const actionReceipts = store.snapshot().receipts.filter((receipt) =>
      receipt.toolName === FLYWHEEL_RECONCILIATION_TOOL &&
      receipt.metadata?.flywheelAction === kind &&
      receipt.metadata?.resourceId === id
    );
    const executed = actionReceipts.find((receipt) => receipt.status === "executed");
    const voidReceipt = actionReceipts.find((receipt) =>
      receipt.status === "failed" && receipt.metadata?.voids === executed?.id
    );
    expect(executed).toBeDefined();
    expect(voidReceipt).toMatchObject({
      status: "failed",
      metadata: {
        voidReason: "flywheel-resource-append-failed",
        failureDigest: expect.stringMatching(/^[0-9a-f]{64}$/)
      }
    });
    expect(result.digest.autoSettled).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ kind, resourceId: id })
    ]));

    const retry = reconcileFlywheelOnStore(store, {
      ...SCOPE,
      actorId: ACTOR,
      surface: "codex",
      apply: true,
      now: NOW
    });
    expect(retry).toMatchObject({ found: 1, settled: 1, blocked: [] });
    expect(retry.settledItems).toEqual([
      expect.objectContaining({ kind, id })
    ]);
    const retryReceipt = store.snapshot().receipts.find((receipt) => receipt.id === retry.receiptIds[0]);
    expect(retryReceipt).toMatchObject({
      status: "executed",
      idempotencyKey: expect.stringContaining(":retry:1")
    });
  });

  it("restores a projection that mutates before a synchronous append failure", () => {
    const dataset = cleanDataset();
    dataset.workflowLiveItems.push(liveItem("live-partial", OLD));
    const store = new InMemoryHubStore(dataset);
    const append = store.appendWorkflowLiveItem.bind(store);
    vi.spyOn(store, "appendWorkflowLiveItem").mockImplementationOnce((item) => {
      append(item);
      throw new Error("partial workflow live item append failed");
    });

    const result = reconcileFlywheelOnStore(store, {
      ...SCOPE,
      actorId: ACTOR,
      surface: "codex",
      apply: true,
      now: NOW
    });

    expect(result).toMatchObject({ found: 1, settled: 0 });
    expect(result.blocked).toEqual([
      expect.objectContaining({ kind: "live-item-archive", id: "live-partial" })
    ]);
    const restored = store.snapshot().workflowLiveItems.find((item) => item.id === "live-partial");
    expect(restored).toMatchObject({
      status: "running",
      updatedAt: OLD
    });
    expect(restored?.archivedAt).toBeUndefined();
    const executed = store.snapshot().receipts.find((receipt) =>
      receipt.status === "executed" && receipt.metadata?.resourceId === "live-partial"
    );
    expect(store.snapshot().receipts).toEqual(expect.arrayContaining([
      expect.objectContaining({ status: "failed", metadata: expect.objectContaining({ voids: executed?.id }) })
    ]));
  });

  it("redacts and bounds secret-shaped synchronous and checkpoint failure reasons", () => {
    const secret = "github_pat_1234567890abcdefghijklmnop";
    const dataset = cleanDataset();
    dataset.workflowLiveItems.push(liveItem("live-secret-failure", OLD));
    const store = new InMemoryHubStore(dataset);
    vi.spyOn(store, "appendWorkflowLiveItem").mockImplementationOnce(() => {
      throw new Error(`provider token=${secret} ${"x".repeat(1_200)}`);
    });

    const result = reconcileFlywheelOnStore(store, {
      ...SCOPE,
      actorId: ACTOR,
      surface: "codex",
      apply: true,
      now: NOW
    });
    const reason = result.blocked[0]?.reason ?? "";
    expect(reason).not.toContain(secret);
    expect(reason).toMatch(/\[(?:REDACTED:[^\]]+|redacted)\]/);
    expect(reason.length).toBeLessThanOrEqual(820);
    expect(result.digest.blocked[0]?.reason).toBe(reason);

    const checkpointDataset = cleanDataset();
    for (let index = 0; index < 21; index += 1) {
      checkpointDataset.workflowLiveItems.push(liveItem(`checkpoint-secret-${index}`, OLD));
    }
    const checkpointStore = new InMemoryHubStore(checkpointDataset);
    vi.spyOn(checkpointStore, "createFeatureCheckpoint").mockImplementationOnce(() => {
      throw new Error(`checkpoint password=${secret}`);
    });
    const checkpointResult = reconcileFlywheelOnStore(checkpointStore, {
      ...SCOPE,
      actorId: ACTOR,
      surface: "codex",
      apply: true,
      now: NOW
    });
    expect(checkpointResult.settled).toBe(0);
    expect(checkpointResult.blocked).toHaveLength(21);
    expect(checkpointResult.blocked.every((item) =>
      !item.reason.includes(secret) && /\[(?:REDACTED:[^\]]+|redacted)\]/.test(item.reason)
    )).toBe(true);
  });

  it("compensates a deferred Supabase failure and retries with an alias-stable idempotency key", async () => {
    const dataset = cleanDataset();
    dataset.workflowLiveItems.push(liveItem("live-deferred", OLD));
    const { store, writes } = deferredFlywheelStore(dataset, "workflow_live_items");

    const first = reconcileFlywheelOnStore(store, {
      ...SCOPE,
      actorId: ACTOR,
      surface: "codex",
      apply: true,
      now: NOW
    });
    expect(first).toMatchObject({ found: 1, settled: 1, blocked: [] });
    await expect(store.flush()).rejects.toThrow(/workflow_live_items upsert failed/i);

    const restored = store.snapshot().workflowLiveItems.find((item) => item.id === "live-deferred");
    expect(restored).toMatchObject({
      status: "running",
      updatedAt: OLD
    });
    expect(restored?.archivedAt).toBeUndefined();
    const actionReceipts = store.snapshot().receipts.filter((receipt) =>
      receipt.toolName === FLYWHEEL_RECONCILIATION_TOOL && receipt.metadata?.resourceId === "live-deferred"
    );
    const executed = actionReceipts.find((receipt) => receipt.status === "executed");
    expect(actionReceipts).toEqual(expect.arrayContaining([
      expect.objectContaining({
        status: "failed",
        metadata: expect.objectContaining({
          voids: executed?.id,
          voidReason: "flywheel-live-item-archive-durable-write-failed"
        })
      })
    ]));
    expect(projectFlywheelWeeklyDigest(store.snapshot(), { ...SCOPE, now: NOW }).autoSettled).toEqual([]);
    const liveWrites = writes.filter((write) => write.table === "workflow_live_items");
    expect(liveWrites.map((write) => write.rows[0]?.status)).toEqual(["archived", "running"]);

    const retry = reconcileFlywheelOnStore(store, {
      ...SCOPE,
      actorId: ACTOR,
      surface: "codex",
      apply: true,
      now: NOW
    });
    expect(retry).toMatchObject({ found: 1, settled: 1, blocked: [] });
    const retryReceipt = store.snapshot().receipts.find((receipt) => receipt.id === retry.receiptIds[0]);
    expect(retryReceipt?.idempotencyKey).toContain(":retry:1");
    expect(retry.digest.autoSettled).toEqual(expect.arrayContaining([
      expect.objectContaining({
        receiptId: retryReceipt?.id,
        kind: "live-item-archive",
        resourceId: "live-deferred"
      })
    ]));
    await expect(store.flush()).resolves.toEqual(expect.objectContaining({ writtenTables: expect.any(Array) }));
    expect(store.snapshot().workflowLiveItems.find((item) => item.id === "live-deferred")?.status).toBe("archived");
  });

  it.each([
    {
      stage: "message",
      fail: (store: InMemoryHubStore, failure: string) => vi.spyOn(store, "appendDelegationMessage")
        .mockImplementationOnce(() => { throw new Error(failure); })
    },
    {
      stage: "run-event",
      fail: (store: InMemoryHubStore, failure: string) => vi.spyOn(store, "recordRunEvent")
        .mockImplementationOnce(() => { throw new Error(failure); })
    },
    {
      stage: "war-room",
      fail: (store: InMemoryHubStore, failure: string) => vi.spyOn(store, "emitWarRoomEvent")
        .mockImplementationOnce(() => { throw new Error(failure); })
    }
  ] as const)("voids and retries a question-expiry receipt after a synchronous $stage failure", ({ stage, fail }) => {
    const { store, messageId } = seedExpiredQuestionFixture();
    fail(store, `forced question expiry ${stage} failure`);

    const first = reconcileFlywheelOnStore(store, {
      ...SCOPE,
      actorId: ACTOR,
      surface: "codex",
      apply: true,
      now: NOW
    });
    expect(first).toMatchObject({ found: 1, settled: 0 });
    expect(first.blocked).toEqual([
      expect.objectContaining({ kind: "question-expiry", id: messageId })
    ]);
    expect(store.snapshot().delegationMessages.find((message) => message.id === messageId)?.status).toBe("pending");
    const receipts = store.snapshot().receipts.filter((receipt) =>
      receipt.toolName === "hub_answer_delegation" && receipt.metadata?.messageId === messageId && receipt.metadata?.expired === true
    );
    const executed = receipts.find((receipt) => receipt.status === "executed");
    expect(receipts).toEqual(expect.arrayContaining([
      expect.objectContaining({
        status: "failed",
        metadata: expect.objectContaining({
          voids: executed?.id,
          voidReason: "delegation-expiry-side-effect-failed"
        })
      })
    ]));
    expect(first.digest.autoSettled).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "question-expiry", resourceId: messageId })
    ]));

    const retry = reconcileFlywheelOnStore(store, {
      ...SCOPE,
      actorId: ACTOR,
      surface: "codex",
      apply: true,
      now: NOW
    });
    expect(retry).toMatchObject({ found: 1, settled: 1, blocked: [] });
    const retryReceiptId = retry.settledItems[0]?.receiptId;
    expect(store.snapshot().delegationMessages.find((message) => message.id === messageId)).toMatchObject({
      status: "expired",
      resolutionReceiptId: retryReceiptId
    });
    expect(store.snapshot().runEvents).toEqual(expect.arrayContaining([
      expect.objectContaining({ receiptId: retryReceiptId, idempotencyKey: expect.stringContaining(":expired:retry:1") })
    ]));
  });

  it("compensates deferred question expiry without rewinding its append-only run cursor", async () => {
    const seeded = seedExpiredQuestionFixture();
    const seededMessage = seeded.store.snapshot().delegationMessages.find((message) => message.id === seeded.messageId)!;
    const runBefore = { ...seeded.store.snapshot().runs.find((run) => run.id === seededMessage.runId)! };
    const { store, writes } = deferredFlywheelStore(seeded.store.snapshot(), "delegation_messages");

    const first = reconcileFlywheelOnStore(store, {
      ...SCOPE,
      actorId: ACTOR,
      surface: "codex",
      apply: true,
      now: NOW
    });
    expect(first).toMatchObject({ found: 1, settled: 1, blocked: [] });
    await expect(store.flush()).rejects.toThrow(/delegation_messages .* failed/i);

    expect(store.snapshot().delegationMessages.find((message) => message.id === seeded.messageId)?.status).toBe("pending");
    const receipts = store.snapshot().receipts.filter((receipt) =>
      receipt.toolName === "hub_answer_delegation" && receipt.metadata?.messageId === seeded.messageId && receipt.metadata?.expired === true
    );
    const executed = receipts.find((receipt) => receipt.status === "executed");
    expect(receipts).toEqual(expect.arrayContaining([
      expect.objectContaining({
        status: "failed",
        metadata: expect.objectContaining({
          voids: executed?.id,
          voidReason: "delegation-expiry-durable-write-failed"
        })
      })
    ]));
    expect(projectFlywheelWeeklyDigest(store.snapshot(), { ...SCOPE, now: NOW }).autoSettled).toEqual([]);
    const pending = store.snapshot().delegationMessages.find((message) => message.id === seeded.messageId)!;
    const failedRunEvent = store.snapshot().runEvents.find((event) =>
      event.runId === pending.runId && event.idempotencyKey === `delegation-question:${pending.id}:expired`
    )!;
    expect(failedRunEvent.sequence).toBe(runBefore.lastSequence + 1);
    expect(store.snapshot().runs.find((run) => run.id === pending.runId)).toMatchObject({
      status: runBefore.status,
      lastSequence: failedRunEvent.sequence,
      updatedAt: failedRunEvent.occurredAt
    });

    const retry = reconcileFlywheelOnStore(store, {
      ...SCOPE,
      actorId: ACTOR,
      surface: "codex",
      apply: true,
      now: NOW
    });
    expect(retry).toMatchObject({ found: 1, settled: 1, blocked: [] });
    const retryReceiptId = retry.settledItems[0]?.receiptId;
    const retryRunEvent = store.snapshot().runEvents.find((event) => event.receiptId === retryReceiptId)!;
    expect(retryRunEvent).toMatchObject({
      sequence: failedRunEvent.sequence + 1,
      idempotencyKey: expect.stringContaining(":expired:retry:1")
    });
    expect(store.snapshot().runs.find((run) => run.id === pending.runId)?.lastSequence)
      .toBe(retryRunEvent.sequence);
    await expect(store.flush()).resolves.toEqual(expect.objectContaining({ writtenTables: expect.any(Array) }));
    expect(store.snapshot().delegationMessages.find((message) => message.id === seeded.messageId)).toMatchObject({
      status: "expired",
      resolutionReceiptId: retryReceiptId
    });
    expect(writes.filter((write) => write.table === "delegation_messages").map((write) => write.rows[0]?.status))
      .toEqual(["expired", "pending", "expired", "expired"]);
  });

  it("exports operator-instantiated daily reaper and weekly digest schedule templates", () => {
    expect(FLYWHEEL_SETTLEMENT_REAPER_SCHEDULE_TEMPLATE).toMatchObject({
      targetKind: "tool",
      targetToolName: "hub_reconcile_delegation",
      intervalMinutes: 1440,
      toolInput: { apply: true },
      metadata: { templateOnly: true, operatorActionRequired: true }
    });
    expect(FLYWHEEL_WEEKLY_DIGEST_SCHEDULE_TEMPLATE).toMatchObject({
      targetKind: "tool",
      targetToolName: "hub_reconcile_delegation",
      intervalMinutes: 10080,
      toolInput: { apply: false },
      metadata: { singleHumanTouchpoint: true }
    });
  });
});
