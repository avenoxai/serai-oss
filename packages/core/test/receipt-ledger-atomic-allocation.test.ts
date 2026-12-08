import { describe, expect, it } from "vitest";
import { deterministicUuid } from "../src/ids.js";
import { createReceipt } from "../src/receipt.js";
import { recomputeReceiptHash } from "../src/store/internal.js";
import { mapReceiptRow, persistReceipt } from "../src/supabase/repositories/receipts.js";
import {
  FakeAtomicReceiptClient,
  LEDGER_ACTOR_ID,
  LEDGER_PROJECT_ID,
  LEDGER_SESSION_ID,
  LEDGER_WORKSPACE_ID,
  makeAtomicLedgerContext,
  makeAtomicLedgerState
} from "./helpers/receipt-ledger-client.js";
import type { ToolCallReceipt } from "../src/types.js";

function makeReceipt(overrides: Partial<ToolCallReceipt> = {}): ToolCallReceipt {
  return createReceipt({
    workspaceId: LEDGER_WORKSPACE_ID,
    projectId: LEDGER_PROJECT_ID,
    actorId: LEDGER_ACTOR_ID,
    sessionId: LEDGER_SESSION_ID,
    toolName: "hub_atomic_receipt_probe",
    riskLevel: "write",
    status: "executed",
    input: { nested: { ok: true }, count: 2 },
    outputHash: "atomic-output-hash",
    safeSummary: { decision: "allow", resultDigest: "persisted" },
    metadata: { usage: { inputTokens: 12, costUsd: 0.25 }, source: "atomic-test" },
    completedAt: "2026-08-23T20:01:00.000Z",
    ...overrides
  });
}

const makeState = makeAtomicLedgerState;
const makeContext = makeAtomicLedgerContext;

describe("atomic receipt ledger allocation", () => {
  it.each(["atomic", "missing"] as const)("signs resolved durable identities before the %s append", async (mode) => {
    const state = makeState();
    const client = new FakeAtomicReceiptClient(state, mode);
    const ctx = makeContext(client);
    const receipt = makeReceipt({ id: "native-receipt-alias", workspaceId: "native-workspace", projectId: "native-project", actorId: "native-actor", sessionId: "native-session" });
    ctx.resolveActorRefs = async () => ({ workspaceId: LEDGER_WORKSPACE_ID, projectId: LEDGER_PROJECT_ID, actorId: LEDGER_ACTOR_ID, ownerId: "owner" });
    ctx.resolveSessionId = async () => LEDGER_SESSION_ID;
    ctx.receiptWriteSequences.set(receipt.id, 17);
    await persistReceipt(ctx, receipt);
    const durable = mapReceiptRow(state.rows[0]!);
    expect(durable).toMatchObject({ id: deterministicUuid("receipt:native-receipt-alias"), workspaceId: LEDGER_WORKSPACE_ID, projectId: LEDGER_PROJECT_ID, actorId: LEDGER_ACTOR_ID, sessionId: LEDGER_SESSION_ID });
    expect(durable.receiptHash).toBe(recomputeReceiptHash(durable).receiptHash);
    expect(receipt).toEqual(durable);
    expect(ctx.idAliases.get("native-receipt-alias")).toBe(durable.id);
    expect(ctx.receiptWriteSequences.has("native-receipt-alias")).toBe(false);
  });

  it("keeps concurrent writers on distinct sequences in one hash chain without fallback inserts", async () => {
    const state = makeState();
    const client = new FakeAtomicReceiptClient(state, "atomic");
    const first = makeReceipt({ toolName: "hub_atomic_receipt_probe_a" });
    const second = makeReceipt({ toolName: "hub_atomic_receipt_probe_b" });
    const originals: Record<string, ToolCallReceipt> = {
      [first.id]: structuredClone(first),
      [second.id]: structuredClone(second)
    };

    await Promise.all([
      persistReceipt(makeContext(client), first),
      persistReceipt(makeContext(client), second)
    ]);

    expect(state.rpcCalls).toBe(2);
    expect(state.receiptIdLookups).toBe(0);
    expect(state.ledgerLookups).toBe(0);
    expect(state.fallbackInsertAttempts).toBe(0);
    expect(state.rows.map((row) => row.sequence).sort()).toEqual([1, 2]);
    const sortedRows = [...state.rows]
      .sort((left, right) => Number(left.sequence) - Number(right.sequence));
    const earlier = sortedRows[0];
    const later = sortedRows[1];
    if (!earlier || !later) throw new Error("expected two atomically appended receipts");
    expect(earlier.previous_receipt_hash).toBeNull();
    expect(later.previous_receipt_hash).toBe(earlier.receipt_hash);

    let previousReceiptHash: string | undefined;
    for (const row of [earlier, later]) {
      const original = originals[String(row.id)];
      if (!original) throw new Error(`missing original receipt ${String(row.id)}`);
      const expected = recomputeReceiptHash({
        ...original,
        previousReceiptHash,
        sequence: Number(row.sequence)
      });
      expect(row.receipt_hash).toBe(expected.receiptHash);
      previousReceiptHash = String(row.receipt_hash);
    }
  });

  it("falls back to the legacy read and insert when Postgres reports the RPC undefined", async () => {
    const state = makeState();
    const client = new FakeAtomicReceiptClient(state, "missing");
    const receipt = makeReceipt();
    const original = structuredClone(receipt);

    await persistReceipt(makeContext(client), receipt);

    expect(state.rpcCalls).toBe(1);
    expect(state.receiptIdLookups).toBe(1);
    expect(state.ledgerLookups).toBe(1);
    expect(state.fallbackInsertAttempts).toBe(1);
    expect(state.rows).toHaveLength(1);
    expect(receipt.sequence).toBe(1);
    expect(receipt.receiptHash).toBe(recomputeReceiptHash({
      ...original,
      previousReceiptHash: undefined,
      sequence: 1
    }).receiptHash);
  });

  it("keeps idempotent replay ahead of the atomic allocator", async () => {
    const state = makeState();
    const client = new FakeAtomicReceiptClient(state, "atomic");
    const idempotencyKey = "atomic-receipt-replay";
    const original = makeReceipt({ idempotencyKey });
    await persistReceipt(makeContext(client), original);

    const replay = makeReceipt({ idempotencyKey });
    await persistReceipt(makeContext(client), replay);

    expect(state.rows).toHaveLength(1);
    expect(state.rpcCalls).toBe(1);
    expect(state.receiptIdLookups).toBe(0);
    expect(replay.id).toBe(original.id);
    expect(replay.sequence).toBe(original.sequence);
    expect(replay.receiptHash).toBe(original.receiptHash);
  });

  it("reconciles an exact committed receipt after the atomic RPC response is lost", async () => {
    const state = makeState();
    const client = new FakeAtomicReceiptClient(state, "commit-then-throws");
    const receipt = makeReceipt();

    await persistReceipt(makeContext(client), receipt);

    expect(state.rpcCalls).toBe(1);
    expect(state.receiptIdLookups).toBe(1);
    expect(state.ledgerLookups).toBe(0);
    expect(state.fallbackInsertAttempts).toBe(0);
    expect(state.rows).toHaveLength(1);
    expect(receipt.id).toBe(state.rows[0]?.id);
    expect(receipt.receiptHash).toBe(state.rows[0]?.receipt_hash);
  });

  it("fails closed when by-id reconciliation finds a different receipt identity", async () => {
    const state = makeState();
    const client = new FakeAtomicReceiptClient(state, "commit-mismatch-then-throws");

    await expect(persistReceipt(makeContext(client), makeReceipt()))
      .rejects.toThrow(/receipt identity mismatch/i);

    expect(state.rpcCalls).toBe(1);
    expect(state.receiptIdLookups).toBe(1);
    expect(state.ledgerLookups).toBe(0);
    expect(state.fallbackInsertAttempts).toBe(0);
    expect(state.rows).toHaveLength(1);
  });

  it.each([
    ["a non-missing returned error", "denied"],
    ["a null success payload", "empty"],
    ["a malformed success payload", "malformed"],
    ["a thrown invocation error", "throws"]
  ] as const)("falls back to the legacy path after %s", async (_label, mode) => {
    const state = makeState();
    const client = new FakeAtomicReceiptClient(state, mode);

    await persistReceipt(makeContext(client), makeReceipt());

    expect(state.rpcCalls).toBe(1);
    expect(state.receiptIdLookups).toBe(1);
    expect(state.ledgerLookups).toBe(1);
    expect(state.fallbackInsertAttempts).toBe(1);
    expect(state.rows).toHaveLength(1);
  });
});
