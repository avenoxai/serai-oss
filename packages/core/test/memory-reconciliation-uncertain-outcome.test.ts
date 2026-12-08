import { beforeEach, describe, expect, it, vi } from "vitest";

import { createApprovalPlan } from "../src/approvals.js";
import { createDemoDataset } from "../src/fixtures.js";
import { createMemoryRecord, MemoryReconciliationError } from "../src/memory.js";
import { InMemoryHubStore } from "../src/store.js";
import { persistMemory } from "../src/supabase/repositories/memory.js";
import { invokeToolThroughHub } from "../src/tool-router.js";
import type {
  MemoryReconciliationErrorCode,
  ReconcileMemoryProposal,
  ReconcileMemoryResult,
  ReconcileMemoryTrustedBinding
} from "../src/types.js";

const NOW = "2026-09-12T12:00:00.000Z";

class UnavailableMemoryStore extends InMemoryHubStore {
  constructor(dataset: ConstructorParameters<typeof InMemoryHubStore>[0], private readonly errorCode: MemoryReconciliationErrorCode) {
    super(dataset);
  }

  override reconcileMemory(
    _proposal: ReconcileMemoryProposal,
    _binding: ReconcileMemoryTrustedBinding
  ): ReconcileMemoryResult {
    throw new MemoryReconciliationError(
      this.errorCode,
      "connection reset after request dispatch"
    );
  }
}

function memoryInvocationFixture(errorCode: MemoryReconciliationErrorCode) {
  const dataset = createDemoDataset();
  dataset.memories = [];
  dataset.resourceMarkings = dataset.resourceMarkings.filter((item) => item.resourceKind !== "memory");
  const sourceReceiptId = dataset.receipts.find((receipt) => receipt.status === "executed")!.id;
  const store = new UnavailableMemoryStore(dataset, errorCode);
  const toolInput: ReconcileMemoryProposal = {
    operation: "ADD",
    candidate: {
      namespace: "g02.uncertain",
      subject: "lost response",
      content: "A transport failure does not prove the memory was not committed.",
      source: "agent",
      confidence: 0.9,
      audience: { audience: "seat-private", seatOwnerId: "user_avenox" }
    },
    priors: [],
    sourceReceiptIds: [sourceReceiptId],
    rationale: "Preserve uncertainty and approval ownership."
  };
  const approval = createApprovalPlan({
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    surface: "codex",
    sessionId: "session_uncertain",
    toolName: "hub.record_memory",
    reason: "approved uncertain memory",
    riskLevel: "write",
    input: toolInput
  });
  approval.approval.status = "approved";
  approval.approval.decidedAt = NOW;
  store.appendApproval(approval.approval);
  return { store, toolInput, approval: approval.approval };
}

describe("G02 uncertain memory outcomes", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
  });

  it.each([
    "memory_reconciliation_unavailable",
    "memory_reconciliation_outcome_uncertain"
  ] as const)("keeps %s pending and retains its approval reservation", async (errorCode) => {
    const { store, toolInput, approval } = memoryInvocationFixture(errorCode);
    const result = await invokeToolThroughHub({
      store,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      sessionId: "session_uncertain",
      toolName: "hub.record_memory",
      toolInput,
      approvalId: approval.id,
      idempotencyKey: "g02-uncertain-lost-response"
    });

    expect(result.decision).toBe("failed");
    const saga = store.snapshot().toolInvocationOutbox?.find((item) => item.toolName === "hub.record_memory");
    expect(saga).toMatchObject({ state: "pending_effect" });
    expect(saga?.resultEnvelope).toBeUndefined();
    const held = store.snapshot().approvals.find((item) => item.id === approval.id);
    expect(held?.consumptionReservationId).toBe(saga?.finalReceiptId);
    expect(held?.consumedReceiptId).toBe(saga?.finalReceiptId);
    expect(store.consumeApproval(approval.id, "rogue-retry-owner")).toBeUndefined();
    expect(store.snapshot().receipts.some((receipt) => receipt.id === saga?.finalReceiptId)).toBe(false);
  });

  it("maps legacy direct-DML 42501 failures to the typed cutover error", async () => {
    const memory = createMemoryRecord({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      namespace: "g02.legacy",
      subject: "cutover",
      content: "Old writers must fail with a typed migration error."
    });
    const ctx = {
      resolveScope: async () => ({
        workspaceId: "00000000-0000-4000-8000-000000000001",
        projectId: "00000000-0000-4000-8000-000000000002",
        ownerId: "00000000-0000-4000-8000-000000000003"
      }),
      upsert: async () => {
        throw { code: "42501", message: "permission denied for table memories" };
      }
    };

    await expect(persistMemory(ctx as never, memory)).rejects.toMatchObject({
      name: "MemoryReconciliationError",
      code: "memory_atomic_reconciliation_required"
    });
  });
});
