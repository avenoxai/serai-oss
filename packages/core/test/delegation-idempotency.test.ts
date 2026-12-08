import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  delegateTaskGenerationFamilyEntries,
  delegateTaskOnStore,
  deriveDelegateIdempotencyKey,
  type DelegateTaskInput
} from "../src/delegation.js";
import { createDemoDataset } from "../src/fixtures.js";
import { sha256 } from "../src/ids.js";
import { InMemoryHubStore, JsonlHubStore } from "../src/store.js";
import type { SupabaseStoreContext } from "../src/supabase/context.js";
import type { DbRecord } from "../src/supabase/row-mappers.js";
import { persistWorkflowTask } from "../src/supabase/repositories/workflow-tasks.js";
import type { WorkflowTask } from "../src/types.js";

const NOW = "2026-07-21T12:00:00.000Z";
const WS = "ws_demo";
const PROJECT = "proj_serai";
const ACTOR = "agent_codex";
const OWNER_ID = "00000000-0000-4000-8000-000000000001";
const SCOPE = { workspaceId: WS, projectId: PROJECT, actorId: ACTOR };

function delegationInput(overrides: Partial<DelegateTaskInput> = {}): DelegateTaskInput {
  return {
    ...SCOPE,
    surface: "codex",
    instructions: "Run the deterministic idempotency lane.",
    ...overrides
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(NOW));
});

afterEach(() => {
  vi.useRealTimers();
});

describe("implicit delegation key scope", () => {
  const INSTRUCTIONS = "Perform the shared instruction.";
  const RUN_A = "11111111-1111-4111-8111-111111111111";
  const RUN_B = "22222222-2222-4222-8222-222222222222";

  it.each([
    ["parent run", { runId: RUN_A }, { runId: RUN_B }],
    ["absent vs present parent run", {}, { runId: RUN_A }],
    ["tool target", { targetToolName: "tool.alpha" }, { targetToolName: "tool.beta" }],
    ["recipe target", { targetRecipeId: RUN_A }, { targetRecipeId: RUN_B }],
    ["workflow target", { targetWorkflowId: RUN_A }, { targetWorkflowId: RUN_B }],
    // The same id must not collide across target kinds either.
    ["target kind", { targetRecipeId: RUN_A }, { targetWorkflowId: RUN_A }],
    ["approval requirement", {}, { requiresApproval: true }],
    ["source", { source: "planner" }, { source: "reviewer" }],
    ["absent vs present source", {}, { source: "planner" }],
    ["context", { context: { ticket: "A" } }, { context: { ticket: "B" } }],
    ["absent vs present context", {}, { context: { ticket: "A" } }],
    ["nested context", { context: { scope: { paths: ["a"] } } }, { context: { scope: { paths: ["a", "b"] } } }],
    ["parent task", { parentTaskId: RUN_A }, { parentTaskId: RUN_B }],
    ["absent vs present parent task", {}, { parentTaskId: RUN_A }],
    // The same id must not collide between the parent run and the parent task.
    ["parent kind", { runId: RUN_A }, { parentTaskId: RUN_A }]
  ] as Array<[string, Partial<Parameters<typeof deriveDelegateIdempotencyKey>[0]>, Partial<Parameters<typeof deriveDelegateIdempotencyKey>[0]>]>)("derives distinct keys when only the %s differs", (_label, left, right) => {
    const leftKey = deriveDelegateIdempotencyKey({ instructions: INSTRUCTIONS, ...left });
    const rightKey = deriveDelegateIdempotencyKey({ instructions: INSTRUCTIONS, ...right });

    expect(leftKey).not.toBe(rightKey);
    // Determinism is what makes a replay deduplicate: the same input must reproduce its key.
    expect(deriveDelegateIdempotencyKey({ instructions: `  ${INSTRUCTIONS}\n`, ...left })).toBe(leftKey);
  });

  it("keeps the stored key of a delegation that names no parent run and no target", () => {
    // Live tasks created before the key was scoped carry this exact derivation. A replay of such
    // a delegation must still find its live task instead of minting a duplicate.
    const legacy = `delegate:${sha256({
      instructions: INSTRUCTIONS,
      assignedActorId: "agent_claude",
      assignedSurface: "claude-code",
      laneClaims: ["packages/a/**", "packages/b/**"]
    })}`;

    expect(deriveDelegateIdempotencyKey({
      instructions: INSTRUCTIONS,
      assignedActorId: "agent_claude",
      assignedSurface: "claude-code",
      laneClaims: ["packages/b/**", " packages/a/** ", "packages/a/**"]
    })).toBe(legacy);
  });

  it.each([
    ["an approval requirement that is not asked for", { requiresApproval: false }],
    ["a context with no members", { context: {} }],
    ["a context whose only member is undefined", { context: { ticket: undefined } }],
    ["every newly scoped field left undefined", { requiresApproval: undefined, source: undefined, context: undefined, parentTaskId: undefined }]
  ])("keeps the stored key of a legacy delegation replayed with %s", (_label, extra) => {
    const legacy = `delegate:${sha256({
      instructions: INSTRUCTIONS,
      runId: RUN_A,
      assignedActorId: "agent_claude",
      targetToolName: "tool.alpha",
      laneClaims: []
    })}`;

    expect(deriveDelegateIdempotencyKey({
      instructions: INSTRUCTIONS,
      runId: RUN_A,
      assignedActorId: "agent_claude",
      targetToolName: "tool.alpha",
      ...extra
    })).toBe(legacy);
  });

  it("derives one key for the same context whatever its member order", () => {
    expect(deriveDelegateIdempotencyKey({ instructions: INSTRUCTIONS, context: { ticket: "A", area: "core" } }))
      .toBe(deriveDelegateIdempotencyKey({ instructions: INSTRUCTIONS, context: { area: "core", ticket: "A" } }));
  });

  it("never answers a replay that adds an approval requirement with the live ungated task", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const run = store.startRun({ ...SCOPE, surface: "codex", title: "Parent" }).run;
    const ungated = store.delegateTask(delegationInput({ instructions: INSTRUCTIONS, runId: run.id }));
    const ungatedSnapshot = structuredClone(store.snapshot().workflowTasks.find((task) => task.id === ungated.task.id));
    expect(ungated.task.approvalId).toBeUndefined();
    expect(ungated.task.status).not.toBe("waiting_approval");

    const gated = store.delegateTask(delegationInput({
      instructions: INSTRUCTIONS,
      runId: run.id,
      requiresApproval: true,
      approvalReason: "A human must sign off before this lane runs."
    }));

    expect(gated.deduplicated).toBeUndefined();
    expect(gated.task.id).not.toBe(ungated.task.id);
    expect(gated.task.status).toBe("waiting_approval");
    expect(gated.task.approvalId).toEqual(expect.any(String));
    expect(store.snapshot().approvals.find((approval) => approval.id === gated.task.approvalId)).toMatchObject({ status: "pending" });
    // The live ungated task is neither returned nor changed, and the gated replay still dedups.
    expect(store.snapshot().workflowTasks.find((task) => task.id === ungated.task.id)).toEqual(ungatedSnapshot);
    const gatedReplay = store.delegateTask(delegationInput({
      instructions: INSTRUCTIONS,
      runId: run.id,
      requiresApproval: true,
      approvalReason: "A human must sign off before this lane runs."
    }));
    expect(gatedReplay).toMatchObject({ deduplicated: true, task: { id: gated.task.id, approvalId: gated.task.approvalId } });
    expect(store.snapshot().workflowTasks.filter((task) => task.kind === "delegation")).toHaveLength(2);
  });

  it.each([
    ["source", { source: "planner" }, { source: "reviewer" }],
    ["context", { context: { ticket: "A" } }, { context: { ticket: "B" } }]
  ] as Array<[string, Partial<DelegateTaskInput>, Partial<DelegateTaskInput>]>)("mints a separate task when only the %s differs, and dedups each replay", (_label, left, right) => {
    const store = new InMemoryHubStore(createDemoDataset());
    const run = store.startRun({ ...SCOPE, surface: "codex", title: "Parent" }).run;
    const first = store.delegateTask(delegationInput({ instructions: INSTRUCTIONS, runId: run.id, ...left }));

    const second = store.delegateTask(delegationInput({ instructions: INSTRUCTIONS, runId: run.id, ...right }));

    expect(second.deduplicated).toBeUndefined();
    expect(second.task.id).not.toBe(first.task.id);
    expect(store.delegateTask(delegationInput({ instructions: INSTRUCTIONS, runId: run.id, ...left })))
      .toMatchObject({ deduplicated: true, task: { id: first.task.id } });
    expect(store.delegateTask(delegationInput({ instructions: INSTRUCTIONS, runId: run.id, ...right })))
      .toMatchObject({ deduplicated: true, task: { id: second.task.id } });
  });

  it("an explicit idempotency key still deduplicates across differing approval, source and context", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const run = store.startRun({ ...SCOPE, surface: "codex", title: "Parent" }).run;
    const first = store.delegateTask(delegationInput({ instructions: INSTRUCTIONS, runId: run.id, idempotencyKey: "caller-key" }));

    const replay = store.delegateTask(delegationInput({
      instructions: INSTRUCTIONS, runId: run.id, idempotencyKey: "caller-key", source: "reviewer", context: { ticket: "B" }
    }));

    expect(replay).toMatchObject({ deduplicated: true, task: { id: first.task.id } });
  });

  it("still deduplicates a replay into the same parent run and target", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const run = store.startRun({ ...SCOPE, surface: "codex", title: "Parent" }).run;
    const input = delegationInput({ instructions: INSTRUCTIONS, runId: run.id, targetToolName: "tool.alpha" });
    const first = store.delegateTask(input);

    const replay = store.delegateTask(input);

    expect(replay).toMatchObject({ deduplicated: true, task: { id: first.task.id, runId: run.id } });
    expect(store.snapshot().workflowTasks.filter((task) => task.kind === "delegation")).toHaveLength(1);
  });

  it("never answers a delegation into one parent run with another run's live task", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const firstRun = store.startRun({ ...SCOPE, surface: "codex", title: "First parent" }).run;
    const secondRun = store.startRun({ ...SCOPE, surface: "codex", title: "Second parent" }).run;
    const first = store.delegateTask(delegationInput({ instructions: INSTRUCTIONS, runId: firstRun.id }));
    const firstSnapshot = structuredClone(store.snapshot().workflowTasks.find((task) => task.id === first.task.id));

    const second = store.delegateTask(delegationInput({ instructions: INSTRUCTIONS, runId: secondRun.id }));

    expect(second.deduplicated).toBeUndefined();
    expect(second.task.id).not.toBe(first.task.id);
    expect(second.task.runId).toBe(secondRun.id);
    expect(second.run.id).toBe(secondRun.id);
    expect(second.delegation).toMatchObject({ taskId: second.task.id, runId: secondRun.id });
    // The first run's task is neither returned nor touched by the second delegation.
    expect(store.snapshot().workflowTasks.find((task) => task.id === first.task.id)).toEqual(firstSnapshot);
  });

  it("refuses a parent run outside the caller's scope instead of returning a live task from another run", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const run = store.startRun({ ...SCOPE, surface: "codex", title: "Visible parent" }).run;
    const first = store.delegateTask(delegationInput({ instructions: INSTRUCTIONS, runId: run.id }));
    const tasksBefore = store.snapshot().workflowTasks.length;

    expect(() => store.delegateTask(delegationInput({ instructions: INSTRUCTIONS, runId: RUN_B })))
      .toThrow(new RegExp(`^Run ${RUN_B} not found in scope\\.$`));

    expect(store.snapshot().workflowTasks).toHaveLength(tasksBefore);
    expect(store.snapshot().workflowTasks.find((task) => task.id === first.task.id)?.status).toBe(first.task.status);
  });
});

describe("delegation idempotency generations", () => {
  it("does not deduplicate implicit keys across targets or parent runs", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const firstRun = store.startRun({ ...SCOPE, surface: "codex", title: "First parent" }).run;
    const secondRun = store.startRun({ ...SCOPE, surface: "codex", title: "Second parent" }).run;
    const shared = delegationInput({ instructions: "Perform the shared instruction.", runId: firstRun.id });

    const delegated = [
      store.delegateTask({ ...shared, targetToolName: "tool.alpha" }),
      store.delegateTask({ ...shared, targetToolName: "tool.beta" }),
      store.delegateTask({ ...shared, runId: secondRun.id, targetToolName: "tool.alpha" })
    ];

    expect(delegated.map((result) => result.task.runId)).toEqual([
      firstRun.id,
      firstRun.id,
      secondRun.id
    ]);
    expect(new Set(delegated.map((result) => result.task.id)).size).toBe(delegated.length);
    expect(new Set(delegated.map((result) => result.task.idempotencyKey)).size).toBe(delegated.length);
    expect(delegated.every((result) => result.deduplicated === undefined)).toBe(true);
  });

  it("mints a new task after an identical cancelled delegation", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const input = delegationInput({ idempotencyKey: "cancelled-lane" });
    const first = store.delegateTask(input);
    store.cancelWorkflowTask({ ...SCOPE, taskId: first.task.id, reason: "operator stopped the lane" });

    const second = store.delegateTask(input);

    expect(second.deduplicated).toBeUndefined();
    expect(second.task.id).not.toBe(first.task.id);
    expect(second.task.idempotencyKey).toBe("cancelled-lane#g2:workflow-task");
  });

  it("deduplicates an identical delegation while the latest generation is pending", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const input = delegationInput({ idempotencyKey: "pending-lane" });
    const first = store.delegateTask(input);

    const second = store.delegateTask(input);

    expect(second.deduplicated).toBe(true);
    expect(second.task.id).toBe(first.task.id);
    expect(second.task.idempotencyKey).toBe("pending-lane:workflow-task");
  });

  it("repairs a retry after only the workflow task and delegation receipt were persisted", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const input = delegationInput({ idempotencyKey: "partial-delegation" });
    const before = {
      tasks: store.snapshot().workflowTasks.length,
      runs: store.snapshot().runs.length,
      delegations: store.snapshot().delegationRecords.length
    };
    vi.spyOn(store, "appendDelegationRecord").mockImplementationOnce(() => {
      throw new Error("simulated delegation record outage");
    });

    expect(() => store.delegateTask(input)).toThrow("simulated delegation record outage");
    expect(store.snapshot().workflowTasks).toHaveLength(before.tasks + 1);
    expect(store.snapshot().delegationRecords).toHaveLength(before.delegations);

    const repaired = store.delegateTask(input);
    const snapshot = store.snapshot();

    expect(repaired).toMatchObject({ existing: true, deduplicated: true });
    expect(snapshot.workflowTasks).toHaveLength(before.tasks + 1);
    expect(snapshot.runs).toHaveLength(before.runs + 1);
    expect(snapshot.delegationRecords).toHaveLength(before.delegations + 1);
    expect(repaired.task.delegationId).toBe(repaired.delegation.id);
    expect(repaired.task.sourceReceiptIds).toContain(repaired.delegationReceipt.id);
  });

  it("keeps a fully persisted delegation retry read-only", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const input = delegationInput({ idempotencyKey: "complete-delegation" });
    const first = store.delegateTask(input);
    const appendDelegation = vi.spyOn(store, "appendDelegationRecord");
    const appendReceipt = vi.spyOn(store, "appendReceipt");
    const appendTask = vi.spyOn(store, "appendWorkflowTask");

    const replay = store.delegateTask(input);

    expect(replay).toMatchObject({ existing: true, deduplicated: true });
    expect(replay.task.updatedAt).toBe(first.task.updatedAt);
    expect(replay.delegation.updatedAt).toBe(first.delegation.updatedAt);
    expect(appendDelegation).not.toHaveBeenCalled();
    expect(appendReceipt).not.toHaveBeenCalled();
    expect(appendTask).not.toHaveBeenCalled();
  });

  it("keeps a caller key ending in #gN as the base of its own generation family", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const input = delegationInput({ idempotencyKey: "customer#g100" });
    const first = store.delegateTask(input);

    const duplicate = store.delegateTask(input);
    store.completeWorkflowTask({ ...SCOPE, taskId: first.task.id, status: "failed", error: "retry" });
    const second = store.delegateTask(input);

    expect(first.task.idempotencyKey).toBe("customer#g100#g1:workflow-task");
    expect(duplicate).toMatchObject({ deduplicated: true, task: { id: first.task.id } });
    expect(second.task.idempotencyKey).toBe("customer#g100#g2:workflow-task");
  });

  it("keeps a pre-marker caller #gN key readable in its known base family", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const template = store.delegateTask(delegationInput({ idempotencyKey: "legacy-template" })).task;
    store.appendWorkflowTask({
      ...template,
      id: "legacy_customer_generation_one",
      idempotencyKey: "customer#g100:workflow-task",
      metadata: {},
      status: "failed",
      completedAt: NOW
    });

    const delegated = store.delegateTask(delegationInput({ idempotencyKey: "customer#g100" }));

    expect(delegated.task.idempotencyKey).toBe("customer#g100#g2:workflow-task");
  });

  it("rejects an ambiguous unmarked legacy suffix instead of adopting another caller family", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const template = store.delegateTask(delegationInput({ idempotencyKey: "legacy-template" })).task;
    store.appendWorkflowTask({
      ...template,
      id: "legacy_ambiguous_customer_g2",
      idempotencyKey: "customer#g2:workflow-task",
      metadata: {},
      status: "waiting_agent"
    });

    expect(() => store.delegateTask(delegationInput({ idempotencyKey: "customer" }))).toThrow(
      /Ambiguous legacy delegation idempotency key.*metadata\.delegationIdempotency/i
    );
  });

  it.each(["succeeded", "failed", "blocked"] as const)(
    "mints a new generation after a %s delegation",
    (status) => {
      const store = new InMemoryHubStore(createDemoDataset());
      const input = delegationInput({ idempotencyKey: `terminal-${status}` });
      const first = store.delegateTask(input);
      store.completeWorkflowTask({ ...SCOPE, taskId: first.task.id, status, error: status === "failed" ? "lane failed" : undefined });

      const second = store.delegateTask(input);

      expect(second.deduplicated).toBeUndefined();
      expect(second.task.id).not.toBe(first.task.id);
      expect(second.task.idempotencyKey).toBe(`terminal-${status}#g2:workflow-task`);
    }
  );

  it("derives one generation-scoped lineage when independent writers race after a terminal task", () => {
    const seed = new InMemoryHubStore(createDemoDataset());
    const input = delegationInput({ idempotencyKey: "concurrent-generation" });
    const first = seed.delegateTask(input);
    seed.completeWorkflowTask({ ...SCOPE, taskId: first.task.id, status: "failed", error: "retry" });
    const snapshot = seed.snapshot();
    const leftStore = new InMemoryHubStore(structuredClone(snapshot));
    const rightStore = new InMemoryHubStore(structuredClone(snapshot));

    const left = leftStore.delegateTask(input);
    const right = rightStore.delegateTask(input);
    const delegationStartedKey = (store: InMemoryHubStore, runId: string) =>
      store.snapshot().runEvents.find(
        (event) => event.runId === runId && event.eventType === "DelegationStarted"
      )?.idempotencyKey;

    expect(left.task.id).not.toBe(right.task.id);
    expect(left.task.idempotencyKey).toBe("concurrent-generation#g2:workflow-task");
    expect(right.task.idempotencyKey).toBe(left.task.idempotencyKey);
    expect(left.run.id).toBe(right.run.id);
    expect(left.run.idempotencyKey).toBe("concurrent-generation#g2:delegation-run");
    expect(right.run.idempotencyKey).toBe(left.run.idempotencyKey);
    expect(left.delegation.id).toBe(right.delegation.id);
    expect(delegationStartedKey(leftStore, left.run.id)).toBe(
      "concurrent-generation#g2:workflow-task:created"
    );
    expect(delegationStartedKey(rightStore, right.run.id)).toBe(
      delegationStartedKey(leftStore, left.run.id)
    );
  });

  it("plans only the generation allocated by the durable family preflight", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const result = delegateTaskOnStore(
      store,
      delegationInput({ idempotencyKey: "authoritative-family" }),
      { allocatedGeneration: { baseKey: "authoritative-family", generation: 3 } }
    );

    expect(result.task.idempotencyKey).toBe("authoritative-family#g3:workflow-task");
    expect(result.run.idempotencyKey).toBe("authoritative-family#g3:delegation-run");
    expect(result.task.metadata?.delegationIdempotency).toEqual({
      version: 1,
      baseKey: "authoritative-family",
      generation: 3
    });
    expect(store.snapshot().workflowTasks.some(
      (task) => task.idempotencyKey === "authoritative-family:workflow-task"
    )).toBe(false);
  });

  it("builds one bounded SQL allocation map for canonical and legacy keys", () => {
    const entries = delegateTaskGenerationFamilyEntries("customer#g2");
    expect(entries).toContainEqual({ key: "customer#g2#g1:workflow-task", generation: 1 });
    expect(entries).toContainEqual({ key: "customer#g2:workflow-task", generation: 1 });
    expect(entries).toContainEqual({ key: "customer#g2#g100:workflow-task", generation: 100 });
    expect(new Set(entries.map((entry) => entry.key)).size).toBe(entries.length);
    expect(entries.length).toBeLessThanOrEqual(201);
  });

  it("deduplicates a third identical delegate to a pending #g2 generation", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const input = delegationInput({ idempotencyKey: "latest-generation" });
    const first = store.delegateTask(input);
    store.cancelWorkflowTask({ ...SCOPE, taskId: first.task.id });
    const second = store.delegateTask(input);

    const third = store.delegateTask(input);

    expect(second.task.idempotencyKey).toBe("latest-generation#g2:workflow-task");
    expect(third).toMatchObject({ deduplicated: true, task: { id: second.task.id } });
  });

  it("derives the same generation-key sequence from the same content", () => {
    const sequence = () => {
      const store = new InMemoryHubStore(createDemoDataset());
      const input = delegationInput({ instructions: "Identical content produces identical generations." });
      const keys: string[] = [];
      for (let generation = 1; generation <= 3; generation += 1) {
        const delegated = store.delegateTask(input);
        keys.push(delegated.task.idempotencyKey!);
        if (generation < 3) {
          store.completeWorkflowTask({ ...SCOPE, taskId: delegated.task.id, status: "failed", error: "retry" });
        }
      }
      return keys;
    };

    const first = sequence();
    const second = sequence();

    expect(second).toEqual(first);
    expect(first[0]).toMatch(/^delegate:[a-f0-9]{64}:workflow-task$/);
    expect(first[1]).toMatch(/^delegate:[a-f0-9]{64}#g2:workflow-task$/);
    expect(first[2]).toMatch(/^delegate:[a-f0-9]{64}#g3:workflow-task$/);
  });

  it("fails honestly when the terminal family has exhausted #g100", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const input = delegationInput({ idempotencyKey: "cap-key" });
    const first = store.delegateTask(input);
    store.completeWorkflowTask({ ...SCOPE, taskId: first.task.id, status: "failed", error: "generation 1 failed" });
    const terminalTemplate = store.snapshot().workflowTasks.find((task) => task.id === first.task.id)!;
    for (let generation = 2; generation <= 100; generation += 1) {
      store.appendWorkflowTask({
        ...terminalTemplate,
        id: `cap_task_${generation}`,
        idempotencyKey: `cap-key#g${generation}:workflow-task`,
        metadata: { delegationIdempotency: { version: 1, baseKey: "cap-key", generation } },
        status: "failed",
        createdAt: NOW,
        updatedAt: NOW,
        completedAt: NOW
      });
    }

    expect(() => store.delegateTask(input)).toThrow(
      /^Delegation idempotency generation cap #g100 reached for base key "cap-key"\.$/
    );
  });

  it("replays the same terminal-to-#g2 semantics through the JSONL event-sourced backend", () => {
    const directory = mkdtempSync(join(tmpdir(), "serai-delegation-idempotency-"));
    const filePath = join(directory, "store.jsonl");
    try {
      const input = delegationInput({ idempotencyKey: "jsonl-lane" });
      const firstStore = new JsonlHubStore(createDemoDataset(), filePath);
      const first = firstStore.delegateTask(input);
      firstStore.cancelWorkflowTask({ ...SCOPE, taskId: first.task.id });

      const secondStore = new JsonlHubStore(createDemoDataset(), filePath);
      const second = secondStore.delegateTask(input);
      const thirdStore = new JsonlHubStore(createDemoDataset(), filePath);
      const third = thirdStore.delegateTask(input);

      expect(second.task.idempotencyKey).toBe("jsonl-lane#g2:workflow-task");
      expect(third).toMatchObject({ deduplicated: true, task: { id: second.task.id } });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

type FakeError = { code?: string; message: string };
type FakeUpsertResult = { error: FakeError | null };

interface FakeWorkflowTaskState {
  storedRows: DbRecord[];
  upsertResults: FakeUpsertResult[];
  upsertedRows: DbRecord[];
  familyKeyFilters: string[][];
}

class FakeWorkflowTaskQuery {
  private exactIdempotencyKey: string | undefined;
  private familyKeys: Set<string> | undefined;

  constructor(private readonly state: FakeWorkflowTaskState) {}

  select(_columns: string): this {
    return this;
  }

  eq(column: string, value: unknown): this {
    if (column === "idempotency_key" && typeof value === "string") this.exactIdempotencyKey = value;
    return this;
  }

  in(column: string, values: readonly unknown[]): this {
    if (column === "idempotency_key") {
      const keys = values.filter((value): value is string => typeof value === "string");
      this.familyKeys = new Set(keys);
      this.state.familyKeyFilters.push(keys);
    }
    return this;
  }

  is(_column: string, _value: unknown): this {
    return this;
  }

  async maybeSingle(): Promise<{ data: DbRecord | null; error: null }> {
    return { data: this.matchingRows()[0] ?? null, error: null };
  }

  async upsert(row: DbRecord, _options: { onConflict: string }): Promise<FakeUpsertResult> {
    this.state.upsertedRows.push({ ...row });
    return this.state.upsertResults.shift() ?? { error: null };
  }

  matchingRows(): DbRecord[] {
    if (this.familyKeys) {
      return this.state.storedRows.filter((row) =>
        typeof row.idempotency_key === "string" && this.familyKeys!.has(row.idempotency_key));
    }
    if (this.exactIdempotencyKey) {
      return this.state.storedRows.filter((row) => row.idempotency_key === this.exactIdempotencyKey);
    }
    return [...this.state.storedRows];
  }
}

function supabaseContext(state: FakeWorkflowTaskState): SupabaseStoreContext {
  return {
    dataset: createDemoDataset(),
    client: { from: () => new FakeWorkflowTaskQuery(state) },
    selectRows: async (
      _table: string,
      _columns: string,
      build: (query: FakeWorkflowTaskQuery) => FakeWorkflowTaskQuery
    ) => build(new FakeWorkflowTaskQuery(state)).matchingRows(),
    idAliases: new Map<string, string>(),
    resolveAlias: (value: string) => value,
    resolvePersistedReceiptId: () => undefined,
    resolveActorRefs: async (record: { workspaceId: string; projectId?: string; actorId: string }) => ({
      workspaceId: record.workspaceId,
      projectId: record.projectId,
      ownerId: OWNER_ID,
      actorId: record.actorId
    }),
    recordStoreWrite: () => {}
  } as unknown as SupabaseStoreContext;
}

function conflictRow(task: WorkflowTask, overrides: Partial<DbRecord> = {}): DbRecord {
  return {
    id: "00000000-0000-4000-8000-000000000010",
    status: "failed",
    idempotency_key: task.idempotencyKey,
    created_at: NOW,
    metadata: task.metadata ?? {},
    ...overrides
  };
}

describe("Supabase workflow-task repository delegation conflicts", () => {
  it("retries terminal conflicts through deterministic generations", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const task = store.delegateTask(delegationInput({ idempotencyKey: "supabase-terminal" })).task;
    const state: FakeWorkflowTaskState = {
      storedRows: [
        conflictRow(task),
        conflictRow(task, {
          id: "00000000-0000-4000-8000-000000000011",
          status: "cancelled",
          idempotency_key: "supabase-terminal#g2:workflow-task",
          metadata: { delegationIdempotency: { version: 1, baseKey: "supabase-terminal", generation: 2 } }
        })
      ],
      upsertResults: [
        { error: { code: "23505", message: "duplicate key violates workflow_tasks_idempotency_idx" } },
        { error: null }
      ],
      upsertedRows: [],
      familyKeyFilters: []
    };

    await persistWorkflowTask(supabaseContext(state), task);

    expect(state.upsertedRows.map((row) => row.idempotency_key)).toEqual([
      "supabase-terminal:workflow-task",
      "supabase-terminal#g3:workflow-task"
    ]);
    expect(task.idempotencyKey).toBe("supabase-terminal#g3:workflow-task");
  });

  it("does not mistake a caller-supplied trailing #g100 for the generation cap", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const task = store.delegateTask(delegationInput({ idempotencyKey: "customer#g100" })).task;
    const state: FakeWorkflowTaskState = {
      storedRows: [conflictRow(task)],
      upsertResults: [
        { error: { code: "23505", message: "duplicate key violates workflow_tasks_idempotency_idx" } },
        { error: null }
      ],
      upsertedRows: [],
      familyKeyFilters: []
    };

    await persistWorkflowTask(supabaseContext(state), task);

    expect(state.upsertedRows.map((row) => row.idempotency_key)).toEqual([
      "customer#g100#g1:workflow-task",
      "customer#g100#g2:workflow-task"
    ]);
    expect(task.idempotencyKey).toBe("customer#g100#g2:workflow-task");
  });

  it("deduplicates to an explicitly bound pending legacy #genN row from the authoritative family", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const task = store.delegateTask(delegationInput({ idempotencyKey: "supabase-legacy-pending" })).task;
    const localTaskId = task.id;
    const durableTaskId = "00000000-0000-4000-8000-000000000013";
    const state: FakeWorkflowTaskState = {
      storedRows: [
        conflictRow(task, { created_at: "2026-07-21T11:59:00.000Z" }),
        conflictRow(task, {
          id: durableTaskId,
          status: "waiting_agent",
          idempotency_key: "supabase-legacy-pending#gen2:workflow-task",
          metadata: { delegationIdempotency: { version: 1, baseKey: "supabase-legacy-pending", generation: 2 } }
        })
      ],
      upsertResults: [
        { error: { code: "23505", message: "duplicate key violates workflow_tasks_idempotency_idx" } }
      ],
      upsertedRows: [],
      familyKeyFilters: []
    };
    const ctx = supabaseContext(state);

    await persistWorkflowTask(ctx, task);

    expect(state.upsertedRows).toHaveLength(1);
    expect(task.id).toBe(durableTaskId);
    expect(task.idempotencyKey).toBe("supabase-legacy-pending#gen2:workflow-task");
    expect(ctx.idAliases.get(localTaskId)).toBe(durableTaskId);
    expect(state.familyKeyFilters[0]).toEqual(expect.arrayContaining([
      "supabase-legacy-pending:workflow-task",
      "supabase-legacy-pending#g2:workflow-task",
      "supabase-legacy-pending#gen2:workflow-task"
    ]));
  });

  it("advances past an explicitly bound terminal legacy #genN row from the authoritative family", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const task = store.delegateTask(delegationInput({ idempotencyKey: "supabase-legacy-terminal" })).task;
    const state: FakeWorkflowTaskState = {
      storedRows: [
        conflictRow(task, { created_at: "2026-07-21T11:59:00.000Z" }),
        conflictRow(task, {
          id: "00000000-0000-4000-8000-000000000014",
          status: "cancelled",
          idempotency_key: "supabase-legacy-terminal#gen2:workflow-task",
          metadata: { delegationIdempotency: { version: 1, baseKey: "supabase-legacy-terminal", generation: 2 } }
        })
      ],
      upsertResults: [
        { error: { code: "23505", message: "duplicate key violates workflow_tasks_idempotency_idx" } },
        { error: null }
      ],
      upsertedRows: [],
      familyKeyFilters: []
    };

    await persistWorkflowTask(supabaseContext(state), task);

    expect(state.upsertedRows.map((row) => row.idempotency_key)).toEqual([
      "supabase-legacy-terminal:workflow-task",
      "supabase-legacy-terminal#g3:workflow-task"
    ]);
    expect(task.idempotencyKey).toBe("supabase-legacy-terminal#g3:workflow-task");
  });

  it("adopts a non-terminal conflicting row without minting another generation", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const task = store.delegateTask(delegationInput({ idempotencyKey: "supabase-pending" })).task;
    const localTaskId = task.id;
    const durableTaskId = "00000000-0000-4000-8000-000000000012";
    const state: FakeWorkflowTaskState = {
      storedRows: [conflictRow(task, { id: durableTaskId, status: "waiting_agent" })],
      upsertResults: [{ error: { code: "23505", message: "duplicate key violates workflow_tasks_idempotency_idx" } }],
      upsertedRows: [],
      familyKeyFilters: []
    };
    const ctx = supabaseContext(state);

    await persistWorkflowTask(ctx, task);

    expect(state.upsertedRows).toHaveLength(1);
    expect(task.id).toBe(durableTaskId);
    expect(task.idempotencyKey).toBe("supabase-pending:workflow-task");
    expect(ctx.idAliases.get(localTaskId)).toBe(durableTaskId);
  });

  it("preserves delegation conflict recovery for receipt-less replay tasks", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const task = store.delegateTask(delegationInput({ idempotencyKey: "supabase-receiptless-replay" })).task;
    task.receiptId = undefined;
    task.resultReceiptId = undefined;
    const localTaskId = task.id;
    const durableTaskId = "00000000-0000-4000-8000-000000000015";
    const state: FakeWorkflowTaskState = {
      storedRows: [conflictRow(task, { id: durableTaskId, status: "waiting_agent" })],
      upsertResults: [{ error: { code: "23505", message: "duplicate key violates workflow_tasks_idempotency_idx" } }],
      upsertedRows: [],
      familyKeyFilters: []
    };
    const ctx = supabaseContext(state);

    await persistWorkflowTask(ctx, task);

    expect(state.upsertedRows).toHaveLength(1);
    expect(state.upsertedRows[0]).not.toHaveProperty("receipt_id");
    expect(state.upsertedRows[0]).not.toHaveProperty("result_receipt_id");
    expect(task.id).toBe(durableTaskId);
    expect(task.idempotencyKey).toBe("supabase-receiptless-replay:workflow-task");
    expect(ctx.idAliases.get(localTaskId)).toBe(durableTaskId);
  });
});
