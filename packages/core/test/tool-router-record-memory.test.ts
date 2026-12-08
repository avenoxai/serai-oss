import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createApprovalPlan } from "../src/approvals.js";
import { createDemoDataset } from "../src/fixtures.js";
import { MemoryReconciliationError, validateMemoryProposalForPersistence } from "../src/memory.js";
import { createReceipt, sha256 } from "../src/receipt.js";
import { InMemoryHubStore } from "../src/store.js";
import { invokeToolThroughHub } from "../src/tool-router.js";
import { IdempotencyConflictError } from "../src/tool-router/recovery.js";
import type {
  HubDataset,
  ReconcileMemoryProposal,
  ReconcileMemoryResult,
  ReconcileMemoryTrustedBinding,
  ToolInvocationOutboxRecord
} from "../src/types.js";

// Pins the three hub.record_memory seams of the governed router (A-TROUTER-2): durable saga replay
// finalization, pre-persistence payload validation, and the ambiguous-outcome diagnostic. Written
// green against the inline orchestrator code BEFORE the seams moved to tool-router/record-memory.ts.

const NOW = "2026-09-12T12:00:00.000Z";
const SCOPE = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  surface: "codex" as const,
  sessionId: "session_record_memory_pin"
};

function memoryProposal(dataset: HubDataset, subject: string): ReconcileMemoryProposal {
  const evidence = dataset.receipts.find((receipt) =>
    receipt.workspaceId === SCOPE.workspaceId &&
    receipt.projectId === SCOPE.projectId &&
    receipt.actorId === SCOPE.actorId &&
    receipt.status === "executed"
  );
  if (!evidence) throw new Error("missing executed project receipt for the memory fixture");
  return {
    operation: "ADD",
    candidate: {
      namespace: "pin.record_memory",
      subject,
      content: `Pinned record_memory seam content for ${subject}.`,
      source: "agent",
      confidence: 0.9,
      audience: { audience: "seat-private", seatOwnerId: "user_avenox" }
    },
    priors: [],
    sourceReceiptIds: [evidence.id],
    rationale: `Pin the governed record_memory seam for ${subject}.`
  };
}

function approvedMemoryApproval(store: InMemoryHubStore, toolInput: unknown): string {
  const approval = createApprovalPlan({
    ...SCOPE,
    toolName: "hub.record_memory",
    reason: "approved pinned memory write",
    riskLevel: "write",
    input: toolInput
  });
  approval.approval.status = "approved";
  approval.approval.decidedAt = NOW;
  store.appendApproval(approval.approval);
  return approval.approval.id;
}

// Seed into the STORE's live dataset: InMemoryHubStore clones its constructor seed.
function seedSaga(
  dataset: HubDataset,
  overrides: Partial<ToolInvocationOutboxRecord> & Pick<ToolInvocationOutboxRecord, "state" | "inputHash" | "providerIdempotencyKey">
): ToolInvocationOutboxRecord {
  const record: ToolInvocationOutboxRecord = {
    id: randomUUID(),
    workspaceId: SCOPE.workspaceId,
    projectId: SCOPE.projectId,
    scope: "project",
    actorId: SCOPE.actorId,
    sessionId: SCOPE.sessionId,
    toolName: "hub.record_memory",
    provider: "native",
    idempotent: false,
    finalReceiptId: randomUUID(),
    attemptCount: 1,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides
  };
  dataset.toolInvocationOutbox ??= [];
  dataset.toolInvocationOutbox.push(record);
  return record;
}

function sagaById(store: InMemoryHubStore, id: string): ToolInvocationOutboxRecord | undefined {
  return store.snapshot().toolInvocationOutbox?.find((record) => record.id === id);
}

function approvalById(store: InMemoryHubStore, id: string) {
  return store.snapshot().approvals.find((approval) => approval.id === id);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(NOW));
});

afterEach(() => {
  vi.useRealTimers();
});

describe("record_memory saga replay finalization", () => {
  it("finalizes an effect_observed saga without re-executing and consumes its approval once", async () => {
    const dataset = createDemoDataset();
    const store = new InMemoryHubStore(dataset);
    const toolInput = memoryProposal(dataset, "saga applied");
    const approvalId = approvedMemoryApproval(store, toolInput);
    const result = { status: "applied", memoryId: "mem_pinned_saga" };
    const saga = seedSaga(store.snapshot(), {
      state: "effect_observed",
      inputHash: sha256(toolInput),
      inputPayload: toolInput as unknown as Record<string, unknown>,
      providerIdempotencyKey: "pin-saga-applied",
      approvalId,
      resultEnvelope: { disposition: "applied", result }
    });
    const memoryCount = store.snapshot().memories.length;
    const receiptCount = store.snapshot().receipts.length;

    const invoked = await invokeToolThroughHub({
      store,
      ...SCOPE,
      toolName: "hub.record_memory",
      toolInput,
      idempotencyKey: "pin-saga-applied"
    });

    expect(invoked.decision).toBe("executed");
    expect(invoked.reason).toBe(`hub.record_memory finalized from observed saga ${saga.id}; no memory proposal was re-executed.`);
    expect(invoked.output).toEqual(result);
    expect(invoked.receipt.id).toBe(saga.finalReceiptId);
    expect(invoked.receipt.status).toBe("executed");
    expect(invoked.receipt.idempotencyKey).toBe("pin-saga-applied");
    expect(invoked.receipt.metadata).toMatchObject({
      invocationId: saga.id,
      finalizationStage: "final_recovered_saga",
      recoveredFromSagaId: saga.id,
      targetToolName: "hub.record_memory",
      targetInputHash: invoked.inputHash,
      executorOutcome: "executed",
      memoryDisposition: "applied"
    });
    expect(invoked.receipt.metadata?.targetToolId).toBe(dataset.tools.find((tool) => tool.name === "hub.record_memory")?.id);
    expect(invoked.receipt.metadata?.targetProvider).toBe("native");
    expect(invoked.receipt.metadata?.executorBackend).toEqual(expect.any(String));
    expect(sagaById(store, saga.id)).toMatchObject({ state: "finalized", updatedAt: invoked.receipt.completedAt ?? invoked.receipt.startedAt });
    expect(approvalById(store, approvalId)?.consumedReceiptId).toBe(invoked.receipt.id);
    expect(store.snapshot().memories).toHaveLength(memoryCount);
    expect(store.snapshot().receipts).toHaveLength(receiptCount + 1);
  });

  it("compensates a stale no_effect_observed saga, blocks, and releases the held reservation", async () => {
    const dataset = createDemoDataset();
    const store = new InMemoryHubStore(dataset);
    const toolInput = memoryProposal(dataset, "saga stale");
    const approvalId = approvedMemoryApproval(store, toolInput);
    const saga = seedSaga(store.snapshot(), {
      state: "no_effect_observed",
      inputHash: sha256(toolInput),
      inputPayload: toolInput as unknown as Record<string, unknown>,
      providerIdempotencyKey: "pin-saga-stale",
      approvalId,
      resultEnvelope: { disposition: "stale" }
    });
    // The saga's preallocated final receipt owns the approval reservation.
    expect(store.consumeApproval(approvalId, saga.finalReceiptId)).toBeDefined();

    const invoked = await invokeToolThroughHub({
      store,
      ...SCOPE,
      toolName: "hub.record_memory",
      toolInput,
      idempotencyKey: "pin-saga-stale"
    });

    expect(invoked.decision).toBe("blocked");
    expect(invoked.output).toEqual({ status: "rejected", recoveredFromSagaId: saga.id });
    expect(invoked.receipt.id).toBe(saga.finalReceiptId);
    expect(invoked.receipt.status).toBe("blocked");
    expect(invoked.receipt.idempotencyKey).toBe("pin-saga-stale:gate");
    expect(invoked.receipt.metadata).toMatchObject({
      finalizationStage: "final_recovered_saga",
      recoveredFromSagaId: saga.id,
      executorOutcome: "rejected",
      memoryDisposition: "stale"
    });
    expect(sagaById(store, saga.id)).toMatchObject({ state: "compensated", lastError: "stale" });
    expect(approvalById(store, approvalId)?.consumedReceiptId).toBeUndefined();
    expect(approvalById(store, approvalId)?.consumptionReservationId).toBeUndefined();
  });

  it.each([
    ["the inputHash", (toolInput: ReconcileMemoryProposal) => ({ inputHash: sha256({ other: true }), inputPayload: toolInput as unknown as Record<string, unknown> })],
    ["the persisted payload", (toolInput: ReconcileMemoryProposal) => ({ inputHash: sha256(toolInput), inputPayload: { ...toolInput, rationale: "a different proposal" } as unknown as Record<string, unknown> })]
  ])("throws IdempotencyConflictError when %s of the bound saga differs", async (_label, mismatch) => {
    const dataset = createDemoDataset();
    const store = new InMemoryHubStore(dataset);
    const toolInput = memoryProposal(dataset, "saga conflict");
    const saga = seedSaga(store.snapshot(), {
      state: "effect_observed",
      providerIdempotencyKey: "pin-saga-conflict",
      resultEnvelope: { disposition: "applied" },
      ...mismatch(toolInput)
    });
    const receiptCount = store.snapshot().receipts.length;

    const invocation = invokeToolThroughHub({
      store,
      ...SCOPE,
      toolName: "hub.record_memory",
      toolInput,
      idempotencyKey: "pin-saga-conflict"
    });

    await expect(invocation).rejects.toBeInstanceOf(IdempotencyConflictError);
    await expect(invocation).rejects.toThrow(/Memory idempotency key "pin-saga-conflict" is bound to a different proposal\./);
    expect(sagaById(store, saga.id)?.state).toBe("effect_observed");
    expect(store.snapshot().receipts).toHaveLength(receiptCount);
  });

  it("reuses an existing final receipt instead of appending a second one", async () => {
    const dataset = createDemoDataset();
    const store = new InMemoryHubStore(dataset);
    const toolInput = memoryProposal(dataset, "saga reuse");
    const saga = seedSaga(store.snapshot(), {
      state: "effect_observed",
      inputHash: sha256(toolInput),
      inputPayload: toolInput as unknown as Record<string, unknown>,
      providerIdempotencyKey: "pin-saga-reuse",
      resultEnvelope: { disposition: "applied", result: { status: "applied" } }
    });
    const existingFinal = createReceipt({
      id: saga.finalReceiptId,
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      actorId: SCOPE.actorId,
      sessionId: SCOPE.sessionId,
      toolName: "hub_invoke_tool",
      riskLevel: "write",
      status: "executed",
      input: { targetToolName: "hub.record_memory" },
      metadata: { finalizationStage: "final" }
    });
    store.snapshot().receipts.push(existingFinal);
    const receiptCount = store.snapshot().receipts.length;

    const invoked = await invokeToolThroughHub({
      store,
      ...SCOPE,
      toolName: "hub.record_memory",
      toolInput,
      idempotencyKey: "pin-saga-reuse"
    });

    expect(invoked.decision).toBe("executed");
    expect(invoked.receipt).toBe(existingFinal);
    expect(store.snapshot().receipts).toHaveLength(receiptCount);
    expect(sagaById(store, saga.id)?.state).toBe("finalized");
  });

  it("ignores an observed saga recorded under another session and takes the governed gate", async () => {
    const dataset = createDemoDataset();
    const store = new InMemoryHubStore(dataset);
    const toolInput = memoryProposal(dataset, "saga other session");
    const saga = seedSaga(store.snapshot(), {
      state: "effect_observed",
      sessionId: "session_someone_else",
      inputHash: sha256(toolInput),
      inputPayload: toolInput as unknown as Record<string, unknown>,
      providerIdempotencyKey: "pin-saga-other-session",
      resultEnvelope: { disposition: "applied" }
    });

    const invoked = await invokeToolThroughHub({
      store,
      ...SCOPE,
      toolName: "hub.record_memory",
      toolInput,
      idempotencyKey: "pin-saga-other-session"
    });

    expect(invoked.decision).toBe("needs_approval");
    expect(sagaById(store, saga.id)?.state).toBe("effect_observed");
  });
});

describe("record_memory payload validation before persistence", () => {
  it("blocks a malformed proposal after approval with a rejection receipt and releases the reservation", async () => {
    const dataset = createDemoDataset();
    const store = new InMemoryHubStore(dataset);
    const proposal = memoryProposal(dataset, "duplicate evidence");
    const toolInput = { ...proposal, sourceReceiptIds: [proposal.sourceReceiptIds[0]!, proposal.sourceReceiptIds[0]!] };
    const approvalId = approvedMemoryApproval(store, toolInput);
    const outboxBefore = store.snapshot().toolInvocationOutbox?.length ?? 0;

    const invoked = await invokeToolThroughHub({
      store,
      ...SCOPE,
      toolName: "hub.record_memory",
      toolInput,
      approvalId,
      idempotencyKey: "pin-payload-rejected"
    });

    expect(invoked.decision).toBe("blocked");
    expect(invoked.reason).toBe("Memory prior and evidence ids must be unique.");
    expect(invoked.output).toEqual({ status: "rejected", code: "invalid_proposal", reason: "Memory prior and evidence ids must be unique." });
    expect(invoked.requiredAction).toBeUndefined();
    expect(invoked.receipt.status).toBe("blocked");
    expect(invoked.receipt.metadata).toMatchObject({
      targetToolName: "hub.record_memory",
      targetInputHash: invoked.inputHash,
      executorOutcome: "rejected",
      rejectionCode: "invalid_proposal"
    });
    // Current behavior, pinned: this exit carries no inspection/enrichment trailer.
    expect(invoked.receipt.metadata).not.toHaveProperty("inspectionTraceId");
    expect(invoked.receipt.metadata).not.toHaveProperty("finalizationStage");
    expect(approvalById(store, approvalId)?.consumedReceiptId).toBeUndefined();
    // Rejected before persistPreSideEffectAttempt: no saga row is written.
    expect(store.snapshot().toolInvocationOutbox?.length ?? 0).toBe(outboxBefore);
  });

  it("names every missing required input in one rejection, with the same typed code", async () => {
    const dataset = createDemoDataset();
    const store = new InMemoryHubStore(dataset);
    const toolInput = { operation: "UPDATE", priors: [], sourceReceiptIds: [], rationale: "  " };
    const approvalId = approvedMemoryApproval(store, toolInput);
    const outboxBefore = store.snapshot().toolInvocationOutbox?.length ?? 0;
    const reason = "Memory rationale must be 1-2000 characters. Memory evidence must contain 1-32 receipt ids. " +
      "UPDATE candidate shape is invalid. UPDATE requires at least one prior.";

    const invoked = await invokeToolThroughHub({
      store,
      ...SCOPE,
      toolName: "hub.record_memory",
      toolInput,
      approvalId,
      idempotencyKey: "pin-payload-all-missing"
    });

    expect(invoked.decision).toBe("blocked");
    expect(invoked.reason).toBe(reason);
    expect(invoked.output).toEqual({ status: "rejected", code: "invalid_proposal", reason });
    expect(invoked.receipt.status).toBe("blocked");
    expect(invoked.receipt.metadata).toMatchObject({ executorOutcome: "rejected", rejectionCode: "invalid_proposal" });
    expect(approvalById(store, approvalId)?.consumedReceiptId).toBeUndefined();
    expect(store.snapshot().toolInvocationOutbox?.length ?? 0).toBe(outboxBefore);
  });
});

describe("validateMemoryProposalForPersistence missing inputs", () => {
  const candidate = {
    namespace: "pin.record_memory",
    subject: "missing inputs",
    content: "Pinned missing-input content.",
    source: "agent",
    confidence: 0.9,
    audience: { audience: "seat-private", seatOwnerId: "user_avenox" }
  };
  const prior = { id: "memory_prior", expectedRevision: 1, relation: "supersedes" };
  const RATIONALE = "Memory rationale must be 1-2000 characters.";
  const PRIORS_SHAPE = "Memory priors must contain at most 32 rows.";
  const EVIDENCE = "Memory evidence must contain 1-32 receipt ids.";

  function rejection(value: unknown): MemoryReconciliationError {
    try {
      validateMemoryProposalForPersistence(value);
    } catch (error) {
      expect(error).toBeInstanceOf(MemoryReconciliationError);
      return error as MemoryReconciliationError;
    }
    throw new Error("expected the proposal to be rejected");
  }

  it.each([
    {
      name: "ADD carrying only its operation",
      value: { operation: "ADD" },
      messages: [RATIONALE, PRIORS_SHAPE, EVIDENCE, "ADD candidate shape is invalid."]
    },
    {
      name: "UPDATE with empty priors and no candidate, evidence or rationale",
      value: { operation: "UPDATE", priors: [], sourceReceiptIds: [] },
      messages: [RATIONALE, EVIDENCE, "UPDATE candidate shape is invalid.", "UPDATE requires at least one prior."]
    },
    {
      name: "DELETE with a rationale but neither evidence nor priors",
      value: { operation: "DELETE", priors: [], sourceReceiptIds: [], rationale: "obsolete" },
      messages: [EVIDENCE, "DELETE requires at least one prior."]
    },
    {
      name: "NOOP with no rationale and no evidence",
      value: { operation: "NOOP", priors: [] },
      messages: [RATIONALE, EVIDENCE]
    }
  ])("lists every missing input in a stable order: $name", ({ value, messages }) => {
    const error = rejection(value);
    expect(error.code).toBe("invalid_proposal");
    expect(error.message).toBe(messages.join(" "));
    // Stable: a second validation of the same value yields the same text.
    expect(rejection(structuredClone(value)).message).toBe(error.message);
  });

  it.each([
    {
      name: "rationale",
      value: { operation: "ADD", candidate, priors: [], sourceReceiptIds: ["receipt_1"] },
      message: RATIONALE
    },
    {
      name: "evidence",
      value: { operation: "ADD", candidate, priors: [], sourceReceiptIds: [], rationale: "why" },
      message: EVIDENCE
    },
    {
      name: "candidate",
      value: { operation: "ADD", priors: [], sourceReceiptIds: ["receipt_1"], rationale: "why" },
      message: "ADD candidate shape is invalid."
    },
    {
      name: "UPDATE prior",
      value: { operation: "UPDATE", candidate, priors: [], sourceReceiptIds: ["receipt_1"], rationale: "why" },
      message: "UPDATE requires at least one prior."
    },
    {
      name: "DELETE prior",
      value: { operation: "DELETE", priors: [], sourceReceiptIds: ["receipt_1"], rationale: "why" },
      message: "DELETE requires at least one prior."
    }
  ])("keeps the single-input message when only the $name is missing", ({ value, message }) => {
    const error = rejection(value);
    expect(error.code).toBe("invalid_proposal");
    expect(error.message).toBe(message);
  });

  it("rejects an unknown operation first, whatever else is missing", () => {
    expect(rejection({ operation: "UPSERT" }).message).toBe("Unknown memory mutation operation.");
  });

  it("does not count a malformed-but-present input as missing", () => {
    // One missing input (evidence) plus a duplicate prior id: the sequential checks still decide.
    const error = rejection({
      operation: "DELETE", priors: [prior, prior], sourceReceiptIds: [], rationale: "obsolete"
    });
    expect(error.message).toBe(EVIDENCE);
  });

  it("accepts a complete proposal and returns a detached copy", () => {
    const value = { operation: "DELETE", priors: [prior], sourceReceiptIds: ["receipt_1"], rationale: "obsolete" };
    const validated = validateMemoryProposalForPersistence(value);
    expect(validated).toEqual(value);
    expect(validated).not.toBe(value);
  });
});

class UncertainMemoryStore extends InMemoryHubStore {
  readonly flush = vi.fn(async () => undefined);

  override reconcileMemory(_proposal: ReconcileMemoryProposal, _binding: ReconcileMemoryTrustedBinding): ReconcileMemoryResult {
    throw new MemoryReconciliationError("memory_reconciliation_outcome_uncertain", "connection reset after request dispatch");
  }
}

describe("record_memory ambiguous-outcome diagnostic", () => {
  it("writes a separate non-terminal diagnostic receipt under the :uncertain key and flushes", async () => {
    const dataset = createDemoDataset();
    const store = new UncertainMemoryStore(dataset);
    const toolInput = memoryProposal(dataset, "uncertain outcome");
    const approvalId = approvedMemoryApproval(store, toolInput);

    const invoked = await invokeToolThroughHub({
      store,
      ...SCOPE,
      toolName: "hub.record_memory",
      toolInput,
      approvalId,
      idempotencyKey: "pin-uncertain"
    });

    const saga = store.snapshot().toolInvocationOutbox?.find((record) => record.providerIdempotencyKey === "pin-uncertain");
    expect(saga?.state).toBe("pending_effect");
    expect(invoked.decision).toBe("failed");
    expect(invoked.reason).toBe("Atomic memory reconciliation may have committed; durable saga recovery is required.");
    expect(invoked.output).toMatchObject({
      status: "uncertain",
      code: "memory_reconciliation_outcome_uncertain",
      sagaId: saga?.id,
      finalizationPending: true
    });
    expect(invoked.receipt.status).toBe("failed");
    expect(invoked.receipt.idempotencyKey).toBe("pin-uncertain:uncertain");
    expect(invoked.receipt.id).not.toBe(saga?.finalReceiptId);
    expect(invoked.receipt.metadata).toMatchObject({
      invocationId: saga?.id,
      finalizationStage: "memory_outcome_uncertain",
      targetToolName: "hub.record_memory",
      targetInputHash: invoked.inputHash,
      toolInvocationAttemptId: expect.any(String),
      inspectionTraceId: invoked.inspection.id
    });
    expect(["adapter_failed", "timed_out"]).toContain(invoked.receipt.metadata?.executorOutcome);
    expect(store.flush).toHaveBeenCalled();
    // The reservation stays owned by the preallocated final receipt (fail-closed).
    expect(approvalById(store, approvalId)?.consumedReceiptId).toBe(saga?.finalReceiptId);
  });
});
