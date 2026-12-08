import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createDemoDataset } from "../src/fixtures.js";
import { MemoryReconciliationError } from "../src/memory.js";
import { sha256 } from "../src/receipt.js";
import { InMemoryHubStore } from "../src/store.js";
import type {
  ReconcileMemoryProposal,
  ReconcileMemoryTrustedBinding,
  ToolInvocationOutboxRecord
} from "../src/types.js";

const WS = "ws_demo";
const PROJECT = "proj_serai";
const ACTOR = "agent_codex";

function setup(proposal: ReconcileMemoryProposal, options?: { actorId?: string; key?: string }) {
  const dataset = createDemoDataset();
  dataset.memories = [];
  dataset.resourceMarkings = dataset.resourceMarkings.filter((item) => item.resourceKind !== "memory");
  const store = new InMemoryHubStore(dataset);
  const actorId = options?.actorId ?? ACTOR;
  const key = options?.key ?? "g02-test-key";
  const saga: ToolInvocationOutboxRecord = {
    id: "g02-saga",
    workspaceId: WS,
    projectId: PROJECT,
    scope: "project",
    actorId,
    toolName: "hub.record_memory",
    provider: "native",
    inputHash: sha256(proposal),
    inputPayload: proposal as unknown as Record<string, unknown>,
    idempotent: true,
    finalReceiptId: "g02-final-receipt",
    providerIdempotencyKey: key,
    state: "pending_effect",
    attemptCount: 1,
    createdAt: "2026-09-12T12:00:00.000Z",
    updatedAt: "2026-09-12T12:00:00.000Z"
  };
  store.appendToolInvocationOutboxRecord(saga);
  const binding: ReconcileMemoryTrustedBinding = {
    sagaId: saga.id,
    invocationId: saga.id,
    workspaceId: WS,
    projectId: PROJECT,
    actorId,
    finalReceiptId: saga.finalReceiptId,
    inputHash: saga.inputHash,
    idempotencyKey: key
  };
  return { store, binding, receiptId: dataset.receipts.find((receipt) => receipt.status === "executed")!.id };
}

function addProposal(receiptId: string): ReconcileMemoryProposal {
  return {
    operation: "ADD",
    candidate: {
      namespace: "g02",
      subject: "atomic memory",
      content: "The governed memory contract is atomic.",
      source: "agent",
      confidence: 0.91,
      aliases: ["atomic contract"],
      stableEntityRef: { kind: "requirement", id: "G02" },
      validity: { validAt: "2026-09-01T00:00:00.000Z" },
      audience: { audience: "seat-private", seatOwnerId: "user_avenox" }
    },
    priors: [],
    sourceReceiptIds: [receiptId],
    rationale: "Record the accepted G02 contract."
  };
}

describe("atomic memory reconciliation", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-12T12:00:00.000Z"));
  });

  afterEach(() => vi.useRealTimers());

  it("atomically adds memory, exact marking, evidence, and observed saga outcome", () => {
    const seed = setup({} as ReconcileMemoryProposal);
    const proposal = addProposal(seed.receiptId);
    const { store, binding } = setup(proposal);
    const result = store.reconcileMemory(proposal, binding);

    expect(result.status).toBe("applied");
    if (result.status !== "applied") return;
    expect(result.memory).toMatchObject({
      revision: 1,
      sourceReceiptIds: [seed.receiptId],
      aliases: ["atomic contract"],
      stableEntityRef: { kind: "requirement", id: "G02" }
    });
    expect(result.marking).toMatchObject({
      audience: "seat-private",
      seatOwnerId: "user_avenox",
      resourceId: result.memory.id
    });
    expect(store.snapshot().toolInvocationOutbox?.[0]).toMatchObject({
      state: "effect_observed",
      resultEnvelope: { disposition: "effect_applied" }
    });
  });

  it("keeps every non-replacing ADD prior intact, including same-subject and disjoint evidence", () => {
    const seed = setup({} as ReconcileMemoryProposal);
    const add = addProposal(seed.receiptId);
    const initial = setup(add);
    const added = initial.store.reconcileMemory(add, initial.binding);
    if (added.status !== "applied") throw new Error("expected applied add");
    const relations = ["contradictory", "unrelated", "uncertain"] as const;
    const priors = relations.map((_, index) => ({
      ...added.memory,
      id: `g02-comparison-${index}`,
      revision: index + 1,
      validAt: "2026-07-01T00:00:00.000Z",
      validUntil: "2026-08-01T00:00:00.000Z"
    }));
    const markings = priors.map((prior) => ({
      ...added.marking,
      id: `marking-${prior.id}`,
      resourceId: prior.id
    }));
    const proposal: ReconcileMemoryProposal = {
      ...add,
      priors: priors.map((prior, index) => ({
        id: prior.id,
        expectedRevision: prior.revision,
        relation: relations[index]!
      }))
    };
    const { store, binding } = setup(proposal);
    store.snapshot().memories.push(...structuredClone(priors));
    store.snapshot().resourceMarkings.push(...structuredClone(markings));

    const result = store.reconcileMemory(proposal, binding);
    if (result.status !== "applied") throw new Error("expected applied ADD with comparison priors");
    expect(result.retired).toEqual([]);
    expect(result.memory.supersedes ?? []).toEqual([]);
    expect(store.snapshot().memories).toEqual([...priors, result.memory]);
    expect(store.snapshot().resourceMarkings).toEqual(expect.arrayContaining(markings));
    expect(store.snapshot().toolInvocationOutbox?.[0]).toMatchObject({
      state: "effect_observed",
      inputPayload: proposal,
      resultEnvelope: { result: { retired: [] } }
    });

    expect(store.reconcileMemory(proposal, binding)).toEqual({ ...result, idempotent: true });
    expect(store.snapshot().memories).toEqual([...priors, result.memory]);
  });

  it("updates an authorized prior by expected revision and preserves an auditable version", () => {
    const firstSeed = setup({} as ReconcileMemoryProposal);
    const add = addProposal(firstSeed.receiptId);
    const initial = setup(add);
    const added = initial.store.reconcileMemory(add, initial.binding);
    if (added.status !== "applied") throw new Error("expected applied add");

    const proposal: ReconcileMemoryProposal = {
      ...add,
      operation: "UPDATE",
      candidate: {
        ...add.candidate!,
        content: "The governed memory contract is atomically revision checked."
      },
      priors: [{ id: added.memory.id, expectedRevision: 1, relation: "supersedes" }],
      rationale: "Correct the assertion under an explicit revision."
    };
    const saga: ToolInvocationOutboxRecord = {
      ...initial.store.snapshot().toolInvocationOutbox![0]!,
      id: "g02-update-saga",
      finalReceiptId: "g02-update-final",
      providerIdempotencyKey: "g02-update-key",
      inputHash: sha256(proposal),
      inputPayload: proposal as unknown as Record<string, unknown>,
      state: "pending_effect",
      resultEnvelope: undefined
    };
    initial.store.appendToolInvocationOutboxRecord(saga);
    const result = initial.store.reconcileMemory(proposal, {
      ...initial.binding,
      sagaId: saga.id,
      invocationId: saga.id,
      finalReceiptId: saga.finalReceiptId,
      inputHash: saga.inputHash,
      idempotencyKey: saga.providerIdempotencyKey!
    });

    expect(result.status).toBe("applied");
    if (result.status !== "applied") throw new Error("expected applied update");
    expect(result.retired).toEqual([{ id: added.memory.id, revision: 2 }]);
    expect(result.memory.supersedes).toEqual([added.memory.id]);
    expect(initial.store.snapshot().memories.find((memory) => memory.id === added.memory.id)).toMatchObject({
      invalidAt: "2026-09-12T12:00:00.000Z",
      revision: 2
    });
  });

  it.each([
    ["UPDATE", "supersedes"],
    ["ADD", "uncertain"]
  ] as const)("returns stale for %s only after authority checks and changes no memory or marking", (operation, relation) => {
    const seed = setup({} as ReconcileMemoryProposal);
    const add = addProposal(seed.receiptId);
    const initial = setup(add);
    const added = initial.store.reconcileMemory(add, initial.binding);
    if (added.status !== "applied") throw new Error("expected applied add");
    const proposal: ReconcileMemoryProposal = {
      ...add,
      operation,
      priors: [{ id: added.memory.id, expectedRevision: 99, relation }],
      rationale: "Attempt a stale correction."
    };
    const saga: ToolInvocationOutboxRecord = {
      ...initial.store.snapshot().toolInvocationOutbox![0]!,
      id: "g02-stale-saga",
      finalReceiptId: "g02-stale-final",
      providerIdempotencyKey: "g02-stale-key",
      inputHash: sha256(proposal),
      inputPayload: proposal as unknown as Record<string, unknown>,
      state: "pending_effect",
      resultEnvelope: undefined
    };
    initial.store.appendToolInvocationOutboxRecord(saga);
    const before = structuredClone({
      memories: initial.store.snapshot().memories,
      markings: initial.store.snapshot().resourceMarkings
    });
    const result = initial.store.reconcileMemory(proposal, {
      ...initial.binding,
      sagaId: saga.id,
      invocationId: saga.id,
      finalReceiptId: saga.finalReceiptId,
      inputHash: saga.inputHash,
      idempotencyKey: saga.providerIdempotencyKey!
    });

    expect(result).toMatchObject({
      status: "stale",
      conflicts: [{ id: added.memory.id, expectedRevision: 99, actualRevision: 1 }]
    });
    expect({
      memories: initial.store.snapshot().memories,
      markings: initial.store.snapshot().resourceMarkings
    }).toEqual(before);
    expect(saga).toMatchObject({
      state: "no_effect_observed",
      resultEnvelope: { disposition: "stale" }
    });
  });

  it("rejects a reused saga with changed proposal meaning", () => {
    const seed = setup({} as ReconcileMemoryProposal);
    const proposal = addProposal(seed.receiptId);
    const { store, binding } = setup(proposal);
    const changed = {
      ...proposal,
      rationale: "Changed meaning under the same saga."
    };
    expect(() => store.reconcileMemory(changed, binding)).toThrowError(
      expect.objectContaining<Partial<MemoryReconciliationError>>({ code: "identity_mismatch" })
    );
  });

  it("accepts NOOP as an audited no-effect outcome", () => {
    const seed = setup({} as ReconcileMemoryProposal);
    const proposal: ReconcileMemoryProposal = {
      operation: "NOOP",
      priors: [],
      sourceReceiptIds: [seed.receiptId],
      rationale: "Evidence does not require a memory mutation."
    };
    const { store, binding } = setup(proposal);
    const before = structuredClone({
      memories: store.snapshot().memories,
      markings: store.snapshot().resourceMarkings
    });

    const result = store.reconcileMemory(proposal, binding);

    expect(result).toMatchObject({ status: "noop", operation: "NOOP" });
    expect({ memories: store.snapshot().memories, markings: store.snapshot().resourceMarkings }).toEqual(before);
    expect(store.snapshot().toolInvocationOutbox?.[0]).toMatchObject({
      state: "no_effect_observed",
      resultEnvelope: { disposition: "accepted_noop" }
    });
  });

  it.each([
    ["UPDATE", "supersedes"],
    ["ADD", "contradictory"]
  ] as const)("rejects another seat's %s before revealing the private prior revision", (operation, relation) => {
    const seed = setup({} as ReconcileMemoryProposal);
    const add = addProposal(seed.receiptId);
    const initial = setup(add);
    const added = initial.store.reconcileMemory(add, initial.binding);
    if (added.status !== "applied") throw new Error("expected applied add");
    const proposal: ReconcileMemoryProposal = {
      ...add,
      operation,
      priors: [{ id: added.memory.id, expectedRevision: 999, relation }],
      rationale: "Unauthorized cross-seat attempt."
    };
    const otherActor = initial.store.snapshot().actors.find(
      (actor) => actor.workspaceId === WS && actor.ownerId !== "user_avenox"
    )!;
    const saga: ToolInvocationOutboxRecord = {
      ...initial.store.snapshot().toolInvocationOutbox![0]!,
      id: "g02-other-seat-saga",
      actorId: otherActor.id,
      finalReceiptId: "g02-other-final",
      providerIdempotencyKey: "g02-other-key",
      inputHash: sha256(proposal),
      inputPayload: proposal as unknown as Record<string, unknown>,
      state: "pending_effect",
      resultEnvelope: undefined
    };
    initial.store.appendToolInvocationOutboxRecord(saga);
    expect(() => initial.store.reconcileMemory(proposal, {
      ...initial.binding,
      sagaId: saga.id,
      invocationId: saga.id,
      actorId: otherActor.id,
      finalReceiptId: saga.finalReceiptId,
      inputHash: saga.inputHash,
      idempotencyKey: saga.providerIdempotencyKey!
    })).toThrowError(expect.objectContaining<Partial<MemoryReconciliationError>>({
      code: "prior_not_readable"
    }));
  });
});
