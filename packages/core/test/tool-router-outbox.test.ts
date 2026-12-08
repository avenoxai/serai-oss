// R01 — durable outbox / saga + idempotent recovery for the
// side-effect → receipt → approval-consume unit.
//
// These tests pin the core invariant: a crash between the side effect and the durable
// record/receipt/approval-consume reconciles to a consistent terminal state EXACTLY ONCE, with NO
// orphaned effect and NO double-consume. Running recovery a second time is a no-op.
//
// We exercise the real primitives end-to-end against the in-memory store via createDemoDataset():
// no live DB, no mocks of @serai/core internals.

import { beforeEach, describe, expect, it, vi } from "vitest";
import { InMemoryHubStore } from "../src/store/in-memory.js";
import { createDemoDataset } from "../src/fixtures.js";
import { createReceipt } from "../src/receipt.js";
import {
  ToolInvocationOutboxLedger,
  reconcileOutboxEntry,
  outboxInputHash,
  isTerminalOutboxState,
  type DatasetHost
} from "../src/tool-router/outbox.js";
import type {
  ApprovalRequest,
  ToolCallReceipt,
  ToolInvocationOutboxRecord,
  ToolInvocationOutboxState
} from "../src/types.js";

const NOW = "2026-06-20T12:00:00.000Z";
const WS = "ws_demo";
const ACTOR = "agent_codex";

function freshStore(): InMemoryHubStore {
  return new InMemoryHubStore(createDemoDataset());
}

class RecoveryDurabilityStore extends InMemoryHubStore {
  readonly persistedStates: ToolInvocationOutboxState[] = [];
  readonly reservationReleases: Array<{ approvalId: string; reservationId: string }> = [];
  flushCount = 0;

  override appendToolInvocationOutboxRecord(record: ToolInvocationOutboxRecord): ToolInvocationOutboxRecord {
    this.persistedStates.push(record.state);
    return super.appendToolInvocationOutboxRecord(record);
  }

  async releaseApprovalConsumptionReservation(
    approvalId: string,
    reservationId: string
  ): Promise<ApprovalRequest | undefined> {
    this.reservationReleases.push({ approvalId, reservationId });
    return this.releaseApprovalConsumption(approvalId, reservationId);
  }

  async flush(): Promise<void> {
    this.flushCount += 1;
  }
}

/** Seed an approved approval the outbox unit will consume exactly once. */
function seedApproval(store: InMemoryHubStore, id: string): ApprovalRequest {
  const approval: ApprovalRequest = {
    id,
    workspaceId: WS,
    actorId: ACTOR,
    toolName: "github.create_issue",
    reason: "ship",
    riskLevel: "external",
    status: "approved",
    requestedAt: NOW
  };
  // appendApproval dedupes on requestHash; with none set it always appends.
  store.appendApproval(approval);
  return approval;
}

// InMemoryHubStore.dataset is protected; the ledger only needs a { dataset } host. We bridge to
// the SAME object the store mutates so the ledger and store operate on one shared dataset (the
// REAL collection), exactly as they would in the orchestrator.
type StoreInternals = { dataset: { receipts: ToolCallReceipt[]; approvals: ApprovalRequest[] } };

function makeLedger(store: InMemoryHubStore): ToolInvocationOutboxLedger {
  return new ToolInvocationOutboxLedger(store as unknown as DatasetHost);
}

function datasetOf(store: InMemoryHubStore): StoreInternals["dataset"] {
  return (store as unknown as StoreInternals).dataset;
}

function buildFinalReceipt(record: ToolInvocationOutboxRecord): ToolCallReceipt {
  return createReceipt({
    id: record.finalReceiptId,
    workspaceId: record.workspaceId,
    projectId: record.projectId,
    actorId: record.actorId,
    sessionId: record.sessionId,
    toolName: record.toolName,
    riskLevel: "external",
    status: "executed",
    approvalId: record.approvalId,
    outputHash: record.outputHash ?? "out_hash",
    input: { tool: record.toolName, hash: record.inputHash }
  });
}

function buildBlockedReceipt(record: ToolInvocationOutboxRecord): ToolCallReceipt {
  return createReceipt({
    id: record.finalReceiptId,
    workspaceId: record.workspaceId,
    projectId: record.projectId,
    actorId: record.actorId,
    sessionId: record.sessionId,
    toolName: record.toolName,
    riskLevel: "write",
    status: "blocked",
    approvalId: record.approvalId,
    outputHash: record.outputHash ?? "stale_outcome",
    input: { code: "stale_revision", hash: record.inputHash }
  });
}

const baseRecordInput = (overrides: Partial<Parameters<ToolInvocationOutboxLedger["recordPendingEffect"]>[0]> = {}) => ({
  id: "outbox_1",
  workspaceId: WS,
  scope: "global" as const,
  actorId: ACTOR,
  toolName: "github.create_issue",
  provider: "composio",
  inputHash: outboxInputHash("github.create_issue", { title: "x" }),
  idempotent: true,
  finalReceiptId: "rcpt_final_1",
  now: NOW,
  ...overrides
});

describe("reconcileOutboxEntry (pure decision)", () => {
  const make = (state: ToolInvocationOutboxRecord["state"], idempotent = true): ToolInvocationOutboxRecord => ({
    id: "o",
    workspaceId: WS,
    scope: "global",
    actorId: ACTOR,
    toolName: "t",
    provider: "composio",
    inputHash: "h",
    idempotent,
    finalReceiptId: "r",
    state,
    attemptCount: 1,
    createdAt: NOW,
    updatedAt: NOW
  });

  it("finalizes an effect_observed row regardless of confirmation", () => {
    expect(reconcileOutboxEntry(make("effect_observed"), false).action).toBe("finalize");
    expect(reconcileOutboxEntry(make("effect_observed"), true).action).toBe("finalize");
  });

  it("finalizes an accepted no-op and finalizes-then-compensates a stale no-effect", () => {
    const accepted = make("no_effect_observed");
    accepted.resultEnvelope = { disposition: "accepted_noop" };
    expect(reconcileOutboxEntry(accepted, false).action).toBe("finalize");
    const stale = make("no_effect_observed");
    stale.resultEnvelope = { disposition: "stale" };
    expect(reconcileOutboxEntry(stale, false).action).toBe("finalize_no_effect");
  });

  it("finalizes a pending_effect row when the provider confirms the effect committed", () => {
    expect(reconcileOutboxEntry(make("pending_effect"), true).action).toBe("finalize");
  });

  it("holds a pending historical idempotent row whose effect is unconfirmed", () => {
    expect(reconcileOutboxEntry(make("pending_effect", true), false).action).toBe("needs_manual");
  });

  it("degrades a pending NON-idempotent unconfirmed row to needs_manual, never replay", () => {
    expect(reconcileOutboxEntry(make("pending_effect", false), false).action).toBe("needs_manual");
  });

  it.each(["finalized", "compensated", "needs_manual"] as const)(
    "treats terminal state %s as a no-op (idempotent recovery)",
    (state) => {
      expect(reconcileOutboxEntry(make(state), true).action).toBe("noop");
      expect(reconcileOutboxEntry(make(state), false).action).toBe("noop");
      expect(isTerminalOutboxState(state)).toBe(true);
    }
  );

  it.each(["pending_effect", "effect_observed", "no_effect_observed"] as const)("treats %s as non-terminal", (state) => {
    expect(isTerminalOutboxState(state)).toBe(false);
  });
});

describe("ToolInvocationOutboxLedger — happy path", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
  });

  it("records intent, observes the effect, and finalizes with one receipt + one consume", async () => {
    const store = freshStore();
    seedApproval(store, "appr_1");
    const ledger = makeLedger(store);

    const record = ledger.recordPendingEffect(baseRecordInput({ approvalId: "appr_1" }));
    expect(record.state).toBe("pending_effect");

    ledger.markEffectObserved(record.id, { providerTraceId: "trace_1", outputHash: "out_1" });
    expect(ledger.get(record.id)!.state).toBe("effect_observed");

    const result = ledger.finalize(store, record.id, buildFinalReceipt);
    expect(result.record.state).toBe("finalized");
    expect(result.consumed).toBe(true);
    expect(result.receipt!.id).toBe("rcpt_final_1");

    // Exactly one final receipt with that id.
    const finals = datasetOf(store).receipts.filter((r) => r.id === "rcpt_final_1");
    expect(finals).toHaveLength(1);
  });
});

describe("crash-between recovery — idempotent, no orphan, no double-consume", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
  });

  it("crash AFTER effect observed, BEFORE final receipt: recovery finalizes exactly once", async () => {
    const store = freshStore();
    seedApproval(store, "appr_2");
    const ledger = makeLedger(store);

    // Side effect ran and we durably observed it — but the process died before the final receipt
    // and approval consume.
    const record = ledger.recordPendingEffect(baseRecordInput({ id: "ob_2", approvalId: "appr_2", finalReceiptId: "rcpt_2" }));
    ledger.markEffectObserved(record.id, { outputHash: "out_2" });

    // No final receipt yet, approval not consumed.
    expect(datasetOf(store).receipts.some((r) => r.id === "rcpt_2")).toBe(false);

    const report = await ledger.recoverOutbox(store, { buildReceipt: buildFinalReceipt });
    expect(report.finalized).toEqual(["ob_2"]);
    expect(ledger.get("ob_2")!.state).toBe("finalized");

    const approval = datasetOf(store).approvals.find((a) => a.id === "appr_2")!;
    expect(approval.consumedReceiptId).toBe("rcpt_2");
    expect(datasetOf(store).receipts.filter((r) => r.id === "rcpt_2")).toHaveLength(1);

    // Running recovery a SECOND time is a no-op: still one receipt, still one consume.
    const second = await ledger.recoverOutbox(store, { buildReceipt: buildFinalReceipt });
    expect(second.finalized).toEqual([]);
    expect(second.skipped).toContain("ob_2");
    expect(datasetOf(store).receipts.filter((r) => r.id === "rcpt_2")).toHaveLength(1);
    expect(datasetOf(store).approvals.find((a) => a.id === "appr_2")!.consumedReceiptId).toBe("rcpt_2");
  });

  it("writes the stale blocked receipt before terminal compensation", async () => {
    const store = new RecoveryDurabilityStore(createDemoDataset());
    seedApproval(store, "appr_stale");
    const ledger = makeLedger(store);
    const record = ledger.recordPendingEffect(baseRecordInput({
      id: "ob_stale",
      toolName: "hub.record_memory",
      provider: "native",
      approvalId: "appr_stale",
      finalReceiptId: "rcpt_stale"
    }));
    ledger.markNoEffectObserved(record.id, {
      disposition: "stale",
      result: { status: "stale", code: "stale_revision" }
    });

    const report = await ledger.recoverOutbox(store, { buildReceipt: buildBlockedReceipt });

    expect(report.compensated).toEqual(["ob_stale"]);
    expect(ledger.get(record.id)?.state).toBe("compensated");
    expect(datasetOf(store).receipts.filter((receipt) => receipt.id === "rcpt_stale")).toHaveLength(1);
    expect(datasetOf(store).receipts.find((receipt) => receipt.id === "rcpt_stale")?.status).toBe("blocked");
    expect(store.persistedStates.at(-1)).toBe("compensated");
    expect(store.reservationReleases).toEqual([
      { approvalId: "appr_stale", reservationId: "rcpt_stale" }
    ]);
  });

  it("durably persists recovered finalized saga rows before reporting recovery complete", async () => {
    const store = new RecoveryDurabilityStore(createDemoDataset());
    seedApproval(store, "appr_finalized_persist");
    const ledger = makeLedger(store);
    const record = ledger.recordPendingEffect(baseRecordInput({
      id: "ob_finalized_persist",
      approvalId: "appr_finalized_persist",
      finalReceiptId: "rcpt_finalized_persist"
    }));
    ledger.markEffectObserved(record.id, { outputHash: "out_finalized_persist" });

    const report = await ledger.recoverOutbox(store, { buildReceipt: buildFinalReceipt });

    expect(report.finalized).toEqual(["ob_finalized_persist"]);
    expect(store.persistedStates).toEqual(["finalized"]);
    expect(store.flushCount).toBe(1);
  });

  it("crash mid-effect, idempotent + provider confirms the effect: recovery finalizes once", async () => {
    const store = freshStore();
    seedApproval(store, "appr_3");
    const ledger = makeLedger(store);

    // Intent durable, then crash DURING the side effect (state still pending_effect).
    ledger.recordPendingEffect(baseRecordInput({ id: "ob_3", approvalId: "appr_3", finalReceiptId: "rcpt_3", idempotent: true }));

    const confirmEffect = vi.fn(async () => true);
    const report = await ledger.recoverOutbox(store, { confirmEffect, buildReceipt: buildFinalReceipt });
    expect(confirmEffect).toHaveBeenCalledTimes(1);
    expect(report.finalized).toEqual(["ob_3"]);
    expect(datasetOf(store).receipts.filter((r) => r.id === "rcpt_3")).toHaveLength(1);
    expect(datasetOf(store).approvals.find((a) => a.id === "appr_3")!.consumedReceiptId).toBe("rcpt_3");

    // Idempotent second pass — no second receipt, no second consume.
    const second = await ledger.recoverOutbox(store, { confirmEffect: async () => true, buildReceipt: buildFinalReceipt });
    expect(second.finalized).toEqual([]);
    expect(datasetOf(store).receipts.filter((r) => r.id === "rcpt_3")).toHaveLength(1);
  });

  it("crash mid-effect with historical idempotent flag: unconfirmed recovery retains approval", async () => {
    const store = freshStore();
    seedApproval(store, "appr_4");
    await store.reserveApprovalConsumption("appr_4", "rcpt_4");
    const ledger = makeLedger(store);

    ledger.recordPendingEffect(baseRecordInput({ id: "ob_4", approvalId: "appr_4", finalReceiptId: "rcpt_4", idempotent: true }));

    const report = await ledger.recoverOutbox(store, { confirmEffect: async () => false, buildReceipt: buildFinalReceipt });
    expect(report.needsManual).toEqual(["ob_4"]);
    expect(ledger.get("ob_4")!.state).toBe("needs_manual");

    // No executed receipt is invented and the original reservation remains held.
    expect(datasetOf(store).receipts.some((r) => r.id === "rcpt_4")).toBe(false);
    const approval = datasetOf(store).approvals.find((a) => a.id === "appr_4")!;
    expect(approval.consumptionReservationId).toBe("rcpt_4");

    // Second pass is a no-op.
    const second = await ledger.recoverOutbox(store, { confirmEffect: async () => false, buildReceipt: buildFinalReceipt });
    expect(second.compensated).toEqual([]);
    expect(second.skipped).toContain("ob_4");
  });

  it("persists manual recovery without releasing the durable reservation", async () => {
    const store = new RecoveryDurabilityStore(createDemoDataset());
    const approval = seedApproval(store, "appr_compensate_persist");
    approval.consumptionReservationId = "rcpt_compensate_persist";
    approval.consumedAt = NOW;
    const ledger = makeLedger(store);

    ledger.recordPendingEffect(baseRecordInput({
      id: "ob_compensate_persist",
      approvalId: approval.id,
      finalReceiptId: "rcpt_compensate_persist",
      idempotent: true
    }));

    const report = await ledger.recoverOutbox(store, { confirmEffect: async () => false, buildReceipt: buildFinalReceipt });

    expect(report.needsManual).toEqual(["ob_compensate_persist"]);
    expect(store.reservationReleases).toEqual([]);
    expect(store.persistedStates).toEqual(["needs_manual"]);
    expect(store.flushCount).toBe(1);
    expect(datasetOf(store).approvals.find((a) => a.id === approval.id)?.consumptionReservationId).toBe("rcpt_compensate_persist");
  });

  it("crash mid-effect, NON-idempotent + unconfirmed: recovery marks needs_manual, never replays", async () => {
    const store = freshStore();
    seedApproval(store, "appr_5");
    const ledger = makeLedger(store);

    ledger.recordPendingEffect(baseRecordInput({ id: "ob_5", approvalId: "appr_5", finalReceiptId: "rcpt_5", idempotent: false }));

    const confirmEffect = vi.fn(async () => false);
    const report = await ledger.recoverOutbox(store, { confirmEffect, buildReceipt: buildFinalReceipt });
    expect(report.needsManual).toEqual(["ob_5"]);
    expect(ledger.get("ob_5")!.state).toBe("needs_manual");
    expect(ledger.get("ob_5")!.lastError).toMatch(/manual recovery/);

    // Never auto-executed: no receipt appended, approval untouched.
    expect(datasetOf(store).receipts.some((r) => r.id === "rcpt_5")).toBe(false);
    expect(datasetOf(store).approvals.find((a) => a.id === "appr_5")!.consumedReceiptId).toBeUndefined();

    // Second pass is a no-op (terminal-stuck).
    const second = await ledger.recoverOutbox(store, { confirmEffect: async () => false, buildReceipt: buildFinalReceipt });
    expect(second.needsManual).toEqual([]);
    expect(second.skipped).toContain("ob_5");
  });

  it("never double-consumes: a finalized unit's approval cannot be consumed by a different receipt", async () => {
    const store = freshStore();
    seedApproval(store, "appr_6");
    const ledger = makeLedger(store);

    const record = ledger.recordPendingEffect(baseRecordInput({ id: "ob_6", approvalId: "appr_6", finalReceiptId: "rcpt_6" }));
    ledger.markEffectObserved(record.id, {});
    ledger.finalize(store, record.id, buildFinalReceipt);

    const approval = datasetOf(store).approvals.find((a) => a.id === "appr_6")!;
    expect(approval.consumedReceiptId).toBe("rcpt_6");

    // A rogue second consume by a DIFFERENT receipt id must be rejected by the store.
    const rogue = store.consumeApproval("appr_6", "rcpt_rogue");
    expect(rogue).toBeUndefined();
    expect(datasetOf(store).approvals.find((a) => a.id === "appr_6")!.consumedReceiptId).toBe("rcpt_6");

    // And re-finalizing the already-terminal unit appends no second receipt.
    const again = ledger.finalize(store, "ob_6", buildFinalReceipt);
    expect(again.record.state).toBe("finalized");
    expect(again.receipt).toBeUndefined();
    expect(datasetOf(store).receipts.filter((r) => r.id === "rcpt_6")).toHaveLength(1);
  });

  it("keeps an observed memory effect and its approval owner sticky across later rejection paths", async () => {
    const store = freshStore();
    const approval = seedApproval(store, "appr_memory_sticky");
    await store.reserveApprovalConsumption(approval.id, "rcpt_memory_sticky");
    const ledger = makeLedger(store);
    const record = ledger.recordPendingEffect(baseRecordInput({
      id: "ob_memory_sticky",
      toolName: "hub.record_memory",
      provider: "native",
      approvalId: approval.id,
      finalReceiptId: "rcpt_memory_sticky",
      idempotent: true
    }));
    ledger.markEffectObserved(record.id, { outputHash: "committed-memory" });

    ledger.markNoEffectObserved(record.id, {
      disposition: "rejected",
      result: { status: "rejected", code: "prior_not_readable" }
    });
    ledger.compensate(store, record.id, { reason: "later request was rejected" });
    ledger.markNeedsManual(record.id, "later retry was ambiguous");

    expect(record).toMatchObject({
      state: "effect_observed",
      outputHash: "committed-memory",
      approvalId: approval.id,
      finalReceiptId: "rcpt_memory_sticky"
    });
    expect(store.snapshot().approvals.find((item) => item.id === approval.id)?.consumptionReservationId)
      .toBe("rcpt_memory_sticky");
  });
});

describe("recordPendingEffect idempotency", () => {
  it("re-recording the same id returns the existing row, never duplicates", () => {
    const store = freshStore();
    const ledger = makeLedger(store);
    const a = ledger.recordPendingEffect(baseRecordInput({ id: "dup_1" }));
    const b = ledger.recordPendingEffect(baseRecordInput({ id: "dup_1" }));
    expect(b).toBe(a);
    expect(ledger.list().filter((r) => r.id === "dup_1")).toHaveLength(1);
  });

  it("ledger.requireRecord throws a clear error for an unknown id on finalize", () => {
    const store = freshStore();
    const ledger = makeLedger(store);
    expect(() => ledger.finalize(store, "missing", buildFinalReceipt)).toThrow(/outbox record missing not found/);
  });
});
