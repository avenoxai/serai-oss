// R01-wire — the orchestrator wired onto the durable outbox/saga ledger.
//
// These tests pin the SAFETY contract: a successful invoke's observable result (receipts, single
// approval consume, return value) is IDENTICAL whether the opt-in `useOutboxLedger` flag is off
// (today's path, byte-for-byte) or on (the saga is additive bookkeeping). Plus: flag-on drives the
// saga to `finalized`, the unwired path writes NO saga rows, and crash-recovery reconciles
// idempotently against the same store.
//
// Real primitives end-to-end against the in-memory store via createDemoDataset(): no live DB, no
// mocks of @serai/core internals.

import { beforeEach, describe, expect, it, vi } from "vitest";
import { createApprovalPlan } from "../src/approvals.js";
import type { ComposioAdapter } from "../src/composio.js";
import { createReceipt, sha256 } from "../src/receipt.js";
import { createDemoDataset } from "../src/fixtures.js";
import { InMemoryHubStore } from "../src/store.js";
import { invokeToolThroughHub } from "../src/tool-router.js";
import { ToolInvocationOutboxLedger, type DatasetHost } from "../src/tool-router/outbox.js";
import type {
  ApprovalRequest,
  ReconcileMemoryProposal,
  ReconcileMemoryResult,
  ReconcileMemoryTrustedBinding,
  ToolCallReceipt,
  ToolCatalogEntry,
  ToolInvocationOutboxRecord
} from "../src/types.js";

const NOW = "2026-06-20T12:00:00.000Z";

function baseInvocation() {
  return {
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    surface: "codex" as const,
    sessionId: "session_outbox"
  };
}

/** A gated write tool that actually executes through the native hub.get_context executor. */
function freshGatedStore(): { store: InMemoryHubStore; approval: ApprovalRequest; toolInput: unknown } {
  const dataset = createDemoDataset();
  const tool = dataset.tools.find((item) => item.name === "hub.get_context");
  if (!tool) throw new Error("fixture missing hub.get_context");
  tool.riskLevel = "write";
  tool.requiresApproval = true;
  const store = new InMemoryHubStore(dataset);
  const toolInput = { task: "approved context compile" };
  const approval = createApprovalPlan({
    ...baseInvocation(),
    toolName: "hub.get_context",
    reason: "approved context compile",
    riskLevel: "write",
    input: toolInput
  });
  approval.approval.status = "approved";
  store.appendApproval(approval.approval);
  return { store, approval: approval.approval, toolInput };
}

function freshGatedStoreWith<T extends InMemoryHubStore>(store: T): { store: T; approval: ApprovalRequest; toolInput: unknown } {
  const tool = store.snapshot().tools.find((item) => item.name === "hub.get_context");
  if (!tool) throw new Error("fixture missing hub.get_context");
  tool.riskLevel = "write";
  tool.requiresApproval = true;
  const toolInput = { task: "approved context compile" };
  const approval = createApprovalPlan({
    ...baseInvocation(),
    toolName: "hub.get_context",
    reason: "approved context compile",
    riskLevel: "write",
    input: toolInput
  });
  approval.approval.status = "approved";
  store.appendApproval(approval.approval);
  return { store, approval: approval.approval, toolInput };
}

class OutboxFlushOrderingStore extends InMemoryHubStore {
  private hasUnflushedOutboxTransition = false;
  readonly outboxTransitionStates: string[] = [];
  memoryAppendSawFlushedOutbox = false;

  override appendToolInvocationOutboxRecord(record: ToolInvocationOutboxRecord): ToolInvocationOutboxRecord {
    this.hasUnflushedOutboxTransition = true;
    this.outboxTransitionStates.push(record.state);
    return super.appendToolInvocationOutboxRecord(record);
  }

  async flush(): Promise<void> {
    this.hasUnflushedOutboxTransition = false;
  }

  override reconcileMemory(
    proposal: ReconcileMemoryProposal,
    binding: ReconcileMemoryTrustedBinding
  ): ReconcileMemoryResult {
    this.memoryAppendSawFlushedOutbox = !this.hasUnflushedOutboxTransition;
    return super.reconcileMemory(proposal, binding);
  }
}

class PendingOutboxFlushFailureStore extends InMemoryHubStore {
  private failPendingFlush = false;

  override appendToolInvocationOutboxRecord(record: ToolInvocationOutboxRecord): ToolInvocationOutboxRecord {
    if (record.state === "pending_effect") this.failPendingFlush = true;
    return super.appendToolInvocationOutboxRecord(record);
  }

  async flush(): Promise<void> {
    if (!this.failPendingFlush) return;
    this.failPendingFlush = false;
    const secret = ["sk", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("-");
    throw new Error(`pending saga flush failed with ${secret} at ../private/store.jsonl`);
  }
}

class FinalOutboxFlushFailureStore extends InMemoryHubStore {
  private failFinalFlush = false;
  finalFlushFailures = 0;

  override appendToolInvocationOutboxRecord(record: ToolInvocationOutboxRecord): ToolInvocationOutboxRecord {
    if (record.state === "finalized") this.failFinalFlush = true;
    return super.appendToolInvocationOutboxRecord(record);
  }

  async flush(): Promise<void> {
    if (!this.failFinalFlush) return;
    this.failFinalFlush = false;
    this.finalFlushFailures += 1;
    throw new Error("final saga flush failed");
  }
}

function freshRecordMemoryStore(): { store: OutboxFlushOrderingStore; approval: ApprovalRequest; toolInput: unknown } {
  const dataset = createDemoDataset();
  const store = new OutboxFlushOrderingStore(dataset);
  const receiptId = dataset.receipts.find((receipt) => receipt.status === "executed")!.id;
  const toolInput: ReconcileMemoryProposal = {
    operation: "ADD",
    candidate: {
      namespace: "outbox-test",
      subject: "flush-before-effect",
      content: "The saga row must be durable before the native memory write runs.",
      source: "agent",
      confidence: 0.9,
      audience: { audience: "seat-private", seatOwnerId: "user_avenox" }
    },
    priors: [],
    sourceReceiptIds: [receiptId],
    rationale: "Prove pending saga durability before memory commit."
  };
  const approval = createApprovalPlan({
    ...baseInvocation(),
    toolName: "hub.record_memory",
    reason: "approved memory write",
    riskLevel: "write",
    input: toolInput
  });
  approval.approval.status = "approved";
  store.appendApproval(approval.approval);
  return { store, approval: approval.approval, toolInput };
}

/** A normalized projection of a receipt that strips only the volatile id/timestamps/chain links,
 *  so two independent runs can be compared on the substance that must match. */
// Receipt substance MINUS the executor's own output hash. hub.get_context's output embeds
// non-deterministic content (fresh ids) so its hash differs run-to-run INDEPENDENTLY of the flag;
// excluding it isolates the flag's effect. Output integrity is asserted separately (the flag-on
// receipt's outputHash is self-consistent with its own output).
function receiptShape(receipt: ToolCallReceipt) {
  return {
    status: receipt.status,
    toolName: receipt.toolName,
    riskLevel: receipt.riskLevel,
    targetToolName: receipt.metadata?.targetToolName,
    targetInputHash: receipt.metadata?.targetInputHash,
    executorBackend: receipt.metadata?.executorBackend,
    executorOutcome: receipt.metadata?.executorOutcome,
    finalizationStage: receipt.metadata?.finalizationStage
  };
}

describe("R01-wire: successful invoke is byte-identical with the flag off vs on", () => {

  it("flag OFF writes no saga rows and produces the same receipts + single consume as flag ON", async () => {
    // --- Run A: flag OFF (today's path) ---
    const a = freshGatedStore();
    const resultOff = await invokeToolThroughHub({
      store: a.store,
      ...baseInvocation(),
      toolName: "hub.get_context",
      toolInput: a.toolInput,
      approvalId: a.approval.id
    });
    expect(resultOff.decision).toBe("executed");
    const offConsumed = a.store.snapshot().approvals.find((item) => item.id === a.approval.id);
    expect(offConsumed?.consumedReceiptId).toBe(resultOff.receipt.id);
    // The unwired path leaves NO saga rows.
    expect(a.store.snapshot().toolInvocationOutbox ?? []).toHaveLength(0);

    // --- Run B: flag ON (saga bookkeeping) ---
    const b = freshGatedStore();
    const resultOn = await invokeToolThroughHub({
      store: b.store,
      ...baseInvocation(),
      toolName: "hub.get_context",
      toolInput: b.toolInput,
      approvalId: b.approval.id,
      useOutboxLedger: true
    });
    expect(resultOn.decision).toBe("executed");

    // Observable result is identical: same decision, same receipt SHAPE, same single consume,
    // and the consume is keyed on the final receipt id exactly once.
    expect(resultOn.decision).toBe(resultOff.decision);
    expect(receiptShape(resultOn.receipt)).toEqual(receiptShape(resultOff.receipt));
    // The saga adds NO extra receipts: both stores hold the identical number of receipt rows.
    expect(b.store.snapshot().receipts).toHaveLength(a.store.snapshot().receipts.length);
    // Output integrity: the flag-on receipt's outputHash is the hash of its own returned output —
    // the saga did not tamper with the executor result.
    expect(resultOn.receipt.outputHash).toBe(sha256(resultOn.output));

    const onConsumed = b.store.snapshot().approvals.find((item) => item.id === b.approval.id);
    expect(onConsumed?.consumedReceiptId).toBe(resultOn.receipt.id);
    // Exactly ONE consume: the consumed receipt id is the single final receipt, and re-consuming
    // by any other id is rejected.
    expect(b.store.consumeApproval(b.approval.id, "rogue_receipt")).toBeUndefined();
    expect(b.store.snapshot().approvals.find((item) => item.id === b.approval.id)?.consumedReceiptId).toBe(resultOn.receipt.id);

    // The same final-receipt id exists exactly once in each store.
    expect(a.store.snapshot().receipts.filter((r) => r.id === resultOff.receipt.id)).toHaveLength(1);
    expect(b.store.snapshot().receipts.filter((r) => r.id === resultOn.receipt.id)).toHaveLength(1);
  });

  it("flag ON drives the saga row to finalized, pinned to the final receipt id", async () => {
    const { store, approval, toolInput } = freshGatedStore();
    const result = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "hub.get_context",
      toolInput,
      approvalId: approval.id,
      useOutboxLedger: true,
      idempotencyKey: "g02-outbox-ordering"
    });
    expect(result).toMatchObject({ decision: "executed" });

    const sagas = store.snapshot().toolInvocationOutbox ?? [];
    expect(sagas).toHaveLength(1);
    const saga = sagas[0]!;
    expect(saga.state).toBe("finalized");
    // The saga pinned the SAME id the final receipt was appended under (consume keys on it).
    expect(saga.finalReceiptId).toBe(result.receipt.id);
    expect(saga.approvalId).toBe(approval.id);
    expect(saga.toolName).toBe("hub.get_context");
    // Exactly one final receipt under that id, consumed exactly once.
    expect(store.snapshot().receipts.filter((r) => r.id === saga.finalReceiptId)).toHaveLength(1);
    expect(store.snapshot().approvals.find((item) => item.id === approval.id)?.consumedReceiptId).toBe(saga.finalReceiptId);
  });

  it("flushes the pending saga row before a native side effect starts", async () => {
    const { store, approval, toolInput } = freshRecordMemoryStore();

    const result = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "hub.record_memory",
      toolInput,
      approvalId: approval.id,
      useOutboxLedger: true,
      idempotencyKey: "g02-outbox-ordering"
    });

    expect(result).toMatchObject({ decision: "executed" });
    expect(store.outboxTransitionStates).toContain("pending_effect");
    expect(store.memoryAppendSawFlushedOutbox).toBe(true);
  });

  it("settles a stale memory proposal with zero memory effect and one blocked final receipt", async () => {
    const dataset = createDemoDataset();
    dataset.memories = [];
    dataset.resourceMarkings = dataset.resourceMarkings.filter((item) => item.resourceKind !== "memory");
    const store = new InMemoryHubStore(dataset);
    const prior = store.recordMemory({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      namespace: "g02",
      subject: "stale prior",
      content: "Original private assertion."
    }).memory;
    const sourceReceiptId = dataset.receipts.find((receipt) => receipt.status === "executed")!.id;
    const toolInput: ReconcileMemoryProposal = {
      operation: "UPDATE",
      candidate: {
        namespace: "g02",
        subject: "stale prior",
        content: "Attempted stale correction.",
        source: "agent",
        confidence: 0.9,
        audience: { audience: "seat-private", seatOwnerId: "user_avenox" }
      },
      priors: [{ id: prior.id, expectedRevision: 99, relation: "supersedes" }],
      sourceReceiptIds: [sourceReceiptId],
      rationale: "Prove stale audit without memory effects."
    };
    const approval = createApprovalPlan({
      ...baseInvocation(),
      toolName: "hub.record_memory",
      reason: "approved stale memory attempt",
      riskLevel: "write",
      input: toolInput
    });
    approval.approval.status = "approved";
    store.appendApproval(approval.approval);
    const before = structuredClone({
      memories: store.snapshot().memories,
      markings: store.snapshot().resourceMarkings
    });

    const result = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "hub.record_memory",
      toolInput,
      approvalId: approval.approval.id,
      idempotencyKey: "g02-stale-terminal"
    });

    expect(result).toMatchObject({
      decision: "blocked",
      receipt: { status: "blocked" },
      output: expect.objectContaining({ code: "stale_revision" })
    });
    expect({ memories: store.snapshot().memories, markings: store.snapshot().resourceMarkings }).toEqual(before);
    const saga = store.snapshot().toolInvocationOutbox?.find((item) => item.toolName === "hub.record_memory");
    expect(saga).toMatchObject({
      state: "compensated",
      resultEnvelope: { disposition: "stale" }
    });
    expect(store.snapshot().receipts.filter((receipt) => receipt.id === saga?.finalReceiptId)).toHaveLength(1);
    expect(store.snapshot().receipts.filter((receipt) =>
      receipt.idempotencyKey === "g02-stale-terminal:attempt"
    )).toHaveLength(1);
  });

  it("recovers a stale observed saga before a second memory attempt can execute", async () => {
    const dataset = createDemoDataset();
    dataset.memories = [];
    const store = new InMemoryHubStore(dataset);
    const sourceReceiptId = dataset.receipts.find((receipt) => receipt.status === "executed")!.id;
    const toolInput: ReconcileMemoryProposal = {
      operation: "NOOP",
      priors: [],
      sourceReceiptIds: [sourceReceiptId],
      rationale: "Recover an observed no-effect result."
    };
    const approval = createApprovalPlan({
      ...baseInvocation(),
      toolName: "hub.record_memory",
      reason: "approved no-effect recovery",
      riskLevel: "write",
      input: toolInput
    });
    approval.approval.status = "approved";
    store.appendApproval(approval.approval);
    const inputHash = sha256(toolInput);
    const saga: ToolInvocationOutboxRecord = {
      id: "g02-recover-stale-saga",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      actorId: "agent_codex",
      sessionId: "session_outbox",
      toolName: "hub.record_memory",
      provider: "native",
      inputHash,
      inputPayload: toolInput as unknown as Record<string, unknown>,
      idempotent: true,
      finalReceiptId: "g02-recover-stale-final",
      approvalId: approval.approval.id,
      providerIdempotencyKey: "g02-recover-stale",
      state: "no_effect_observed",
      resultEnvelope: {
        proposalHash: inputHash,
        disposition: "stale",
        result: { status: "stale", code: "stale_revision", conflicts: [] }
      },
      attemptCount: 1,
      createdAt: NOW,
      updatedAt: NOW
    };
    store.appendToolInvocationOutboxRecord(saga);
    store.appendReceipt(createReceipt({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      sessionId: "session_outbox",
      toolName: "hub.record_memory",
      riskLevel: "write",
      status: "planned",
      idempotencyKey: "g02-recover-stale:attempt",
      input: toolInput
    }));

    const result = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "hub.record_memory",
      toolInput,
      approvalId: approval.approval.id,
      idempotencyKey: "g02-recover-stale"
    });

    expect(result).toMatchObject({
      decision: "blocked",
      receipt: { id: saga.finalReceiptId, status: "blocked" },
      output: { status: "stale", code: "stale_revision" }
    });
    expect(saga.state).toBe("compensated");
    expect(store.snapshot().receipts.filter((receipt) => receipt.id === saga.finalReceiptId)).toHaveLength(1);
    expect(store.snapshot().memories).toEqual([]);
  });

  it("releases an approval reservation when pending saga persistence fails before execution", async () => {
    const { store, approval, toolInput } = freshGatedStoreWith(new PendingOutboxFlushFailureStore(createDemoDataset()));

    const thrown = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "hub.get_context",
      toolInput,
      approvalId: approval.id,
      useOutboxLedger: true
    }).then(() => undefined, (error: unknown) => error);

    expect(thrown).toBeInstanceOf(Error);
    const error = thrown as Error;
    expect(error.message).toBe("Tool invocation saga could not be persisted before execution.");
    expect(String(error)).not.toContain("FAKE_TEST_TOKEN");
    expect(String(error)).not.toContain("store.jsonl");
    expect(error.cause).toBeInstanceOf(Error);
    expect((error.cause as Error).message).toMatch(/^pending saga flush failed with /);

    const released = store.snapshot().approvals.find((item) => item.id === approval.id);
    expect(released?.consumedReceiptId).toBeUndefined();
    expect(released?.consumptionReservationId).toBeUndefined();
  });

  it("returns the executed result when only the terminal saga flush fails after final receipt", async () => {
    const { store, approval, toolInput } = freshGatedStoreWith(new FinalOutboxFlushFailureStore(createDemoDataset()));

    const result = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "hub.get_context",
      toolInput,
      approvalId: approval.id,
      useOutboxLedger: true
    });

    expect(result.decision).toBe("executed");
    expect(store.finalFlushFailures).toBe(1);
    expect(store.snapshot().approvals.find((item) => item.id === approval.id)?.consumedReceiptId).toBe(result.receipt.id);
    expect(store.snapshot().receipts.filter((receipt) => receipt.id === result.receipt.id)).toHaveLength(1);
  });
});

describe("R01-wire: crash-between recovery reconciles idempotently against the same store", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
  });

  function buildFinalReceipt(record: ToolInvocationOutboxRecord): ToolCallReceipt {
    return createReceipt({
      id: record.finalReceiptId,
      workspaceId: record.workspaceId,
      projectId: record.projectId,
      actorId: record.actorId,
      sessionId: record.sessionId,
      toolName: record.toolName,
      riskLevel: "write",
      status: "executed",
      approvalId: record.approvalId,
      outputHash: record.outputHash ?? "out_hash",
      input: { tool: record.toolName, hash: record.inputHash }
    });
  }

  it("a crash after observe (no final receipt) recovers to finalized once, second pass is a no-op", async () => {
    const { store, approval } = freshGatedStore();
    const ledger = new ToolInvocationOutboxLedger({ dataset: store.snapshot() } as DatasetHost);

    // The final receipt id the saga pins (consume keys on it exactly once).
    const finalReceiptId = "rcpt_crash_final";

    // Side effect ran and was durably observed — but the process died before the final receipt and
    // the approval consume. Record the saga and observe, then DON'T finalize.
    const record = ledger.recordPendingEffect({
      id: "saga_crash_1",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      actorId: "agent_codex",
      sessionId: "session_outbox",
      toolName: "hub.get_context",
      provider: "native",
      inputHash: "hash_crash",
      idempotent: true,
      finalReceiptId,
      approvalId: approval.id,
      now: NOW
    });
    store.appendToolInvocationOutboxRecord(record);
    ledger.markEffectObserved("saga_crash_1", { outputHash: "out_crash", now: NOW });
    expect(store.snapshot().receipts.some((r) => r.id === finalReceiptId)).toBe(false);

    // Recovery finalizes exactly once: one final receipt, one consume.
    const report = await ledger.recoverOutbox(store, { buildReceipt: buildFinalReceipt, now: NOW });
    expect(report.finalized).toEqual(["saga_crash_1"]);
    expect(ledger.get("saga_crash_1")!.state).toBe("finalized");
    expect(store.snapshot().receipts.filter((r) => r.id === finalReceiptId)).toHaveLength(1);
    expect(store.snapshot().approvals.find((a) => a.id === approval.id)?.consumedReceiptId).toBe(finalReceiptId);

    // Second pass is a no-op: still one receipt, still one consume.
    const second = await ledger.recoverOutbox(store, { buildReceipt: buildFinalReceipt, now: NOW });
    expect(second.finalized).toEqual([]);
    expect(second.skipped).toContain("saga_crash_1");
    expect(store.snapshot().receipts.filter((r) => r.id === finalReceiptId)).toHaveLength(1);
    expect(store.snapshot().approvals.find((a) => a.id === approval.id)?.consumedReceiptId).toBe(finalReceiptId);
  });

  it("a crash mid-effect retains a reservation even with a historical idempotent flag", async () => {
    const { store, approval } = freshGatedStore();
    const ledger = new ToolInvocationOutboxLedger({ dataset: store.snapshot() } as DatasetHost);
    const finalReceiptId = "rcpt_crash_pending";

    const record = ledger.recordPendingEffect({
      id: "saga_crash_2",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      actorId: "agent_codex",
      toolName: "hub.get_context",
      provider: "native",
      inputHash: "hash_pending",
      idempotent: true,
      finalReceiptId,
      approvalId: approval.id,
      now: NOW
    });
    store.appendToolInvocationOutboxRecord(record);
    await store.reserveApprovalConsumption(approval.id, finalReceiptId);

    const report = await ledger.recoverOutbox(store, { confirmEffect: async () => false, buildReceipt: buildFinalReceipt, now: NOW });
    expect(report.needsManual).toEqual(["saga_crash_2"]);
    expect(ledger.get("saga_crash_2")!.state).toBe("needs_manual");
    // No success receipt is invented; the reservation remains held.
    expect(store.snapshot().receipts.some((r) => r.id === finalReceiptId)).toBe(false);
    const consumed = store.snapshot().approvals.find((a) => a.id === approval.id);
    expect(consumed?.consumptionReservationId).toBe(finalReceiptId);

    // Second pass is a no-op.
    const second = await ledger.recoverOutbox(store, { confirmEffect: async () => false, buildReceipt: buildFinalReceipt, now: NOW });
    expect(second.compensated).toEqual([]);
    expect(second.skipped).toContain("saga_crash_2");
  });
});

// Caller receipt keys never establish provider deduplication. All ambiguous effects retain
// approval authority until reconciled, including historical rows labelled idempotent.
describe("R01-wire: outbox-on ambiguous outcomes pin the approval retention contract", () => {
  function gatedComposioTool(): ToolCatalogEntry {
    return {
      id: "tool_outbox_composio_gated",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      integrationConnectionId: "int_composio",
      provider: "composio",
      providerToolSlug: "OUTBOX_GATED_EXTERNAL",
      name: "outbox.gated_external",
      namespace: "outbox",
      description: "Gated external Composio tool driving ambiguous outbox outcomes.",
      riskLevel: "external",
      requiresApproval: true,
      inputSchema: { campaignName: "string" }
    };
  }

  function freshGatedComposioStore(): { store: InMemoryHubStore; approval: ApprovalRequest; toolInput: unknown } {
    const dataset = createDemoDataset();
    dataset.tools.push(gatedComposioTool());
    const store = new InMemoryHubStore(dataset);
    const toolInput = { campaignName: "outbox-ambiguous-probe" };
    const approval = createApprovalPlan({
      ...baseInvocation(),
      toolName: "outbox.gated_external",
      reason: "approved external send",
      riskLevel: "external",
      input: toolInput
    });
    approval.approval.status = "approved";
    store.appendApproval(approval.approval);
    return { store, approval: approval.approval, toolInput };
  }

  /** successful: false → adapter_failed, the canonical AMBIGUOUS outcome. */
  const adapterFailed: ComposioAdapter = {
    executeTool: async () => ({ successful: false, error: "upstream rejected the request" })
  };

  it("ambiguous + NON-idempotent → needs_manual AND the reservation stays held", async () => {
    const { store, approval, toolInput } = freshGatedComposioStore();
    const result = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "outbox.gated_external",
      toolInput,
      approvalId: approval.id,
      useOutboxLedger: true,
      composioAdapter: adapterFailed
      // NB: no idempotencyKey → the saga row is non-idempotent; recovery must never blind-replay.
    });

    expect(result.decision).toBe("failed");
    const sagas = store.snapshot().toolInvocationOutbox ?? [];
    expect(sagas).toHaveLength(1);
    expect(sagas[0]!.state).toBe("needs_manual");
    expect(sagas[0]!.idempotent).toBe(false);
    // The one-time approval reservation is NOT auto-released: the side effect may have
    // committed upstream, so releasing would reopen the F1 replay window.
    const held = store.snapshot().approvals.find((item) => item.id === approval.id);
    expect(held?.consumptionReservationId).toBe(result.receipt.id);
    expect(held?.consumedAt).toBeDefined();
    // Proof the hold binds: the same approval cannot be re-reserved under another id.
    expect(store.consumeApproval(approval.id, "rogue_retry_receipt")).toBeUndefined();
  });

  it("ambiguous + caller key retains the approval without claiming provider dedupe", async () => {
    const { store, approval, toolInput } = freshGatedComposioStore();
    const result = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "outbox.gated_external",
      toolInput,
      approvalId: approval.id,
      useOutboxLedger: true,
      composioAdapter: adapterFailed,
      idempotencyKey: "outbox-ambiguous-idem-1"
    });

    expect(result.decision).toBe("failed");
    const sagas = store.snapshot().toolInvocationOutbox ?? [];
    expect(sagas).toHaveLength(1);
    expect(sagas[0]!.state).toBe("needs_manual");
    expect(sagas[0]!.idempotent).toBe(false);
    expect(sagas[0]!.providerIdempotencyKey).toBeUndefined();
    const held = store.snapshot().approvals.find((item) => item.id === approval.id);
    expect(held?.consumedAt).toBeDefined();
    expect(held?.consumptionReservationId).toBe(result.receipt.id);
  });
});
