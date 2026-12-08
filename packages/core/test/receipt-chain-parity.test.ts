import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SupabaseClient } from "@supabase/supabase-js";
import { createReceipt } from "../src/receipt.js";
import { createEmptyDataset, InMemoryHubStore, SqliteHubStore } from "../src/store.js";
import { SupabaseHubStore } from "../src/supabase-store.js";
import type { ToolCallReceipt } from "../src/types.js";

// The receipt hash chain is the hub's integrity claim. It is computed independently by
// InMemoryHubStore (which JsonlHubStore inherits) and SupabaseHubStore — two callers of
// the ONE shared primitive in store/internal.ts. This suite pins the cross-backend
// contract STRUCTURALLY (linkage, monotonic per-ledger sequence, scope independence,
// idempotency boundaries) rather than snapshotting literal hashes, so legitimate
// ToolCallReceipt field additions never force a blind golden regeneration while any
// drift between the two appendReceipt implementations still fails loudly.

// The per-scope ledger boundary, restated independently of store/internal.ts on
// purpose: the test asserts the contract, not the implementation's own helper.
function ledgerKey(receipt: ToolCallReceipt): string {
  return [receipt.workspaceId, receipt.projectId ?? "global", receipt.actorId, receipt.sessionId ?? "sessionless"].join(":");
}

// Offline SupabaseHubStore: the injected fake client absorbs the async persistence
// queue; the synchronous dataset chain math under test never touches the network.
const sqliteStores: SqliteHubStore[] = [];
const sqliteDirectories: string[] = [];

function makeSqliteStore(): SqliteHubStore {
  const directory = mkdtempSync(join(tmpdir(), "serai-receipt-parity-sqlite-"));
  const store = new SqliteHubStore(createEmptyDataset(), join(directory, "hub.sqlite"));
  sqliteDirectories.push(directory);
  sqliteStores.push(store);
  return store;
}

function makeOfflineSupabaseStore(): SupabaseHubStore {
  function makeBuilder(): Record<string, unknown> {
    let single = false;
    const builder: Record<string, unknown> = {
      select: () => builder,
      eq: () => builder,
      is: () => builder,
      order: () => builder,
      limit: () => builder,
      maybeSingle: () => {
        single = true;
        return builder;
      },
      upsert: () => Promise.resolve({ error: null }),
      insert: () => Promise.resolve({ error: null }),
      update: () => Promise.resolve({ error: null }),
      delete: () => Promise.resolve({ error: null }),
      then: (onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) =>
        Promise.resolve({ data: single ? null : [], error: null }).then(onFulfilled, onRejected)
    };
    return builder;
  }
  return new SupabaseHubStore(createEmptyDataset(), {
    url: "http://127.0.0.1:1",
    serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
    client: { from: () => makeBuilder() } as unknown as SupabaseClient
  });
}

interface ReceiptSpec {
  workspaceId: string;
  projectId?: string;
  sessionId?: string;
  actorId?: string;
  idempotencyKey?: string;
}

function buildReceipt(index: number, spec: ReceiptSpec): ToolCallReceipt {
  return createReceipt({
    id: `00000000-0000-4000-8000-0000000000${String(index).padStart(2, "0")}`,
    workspaceId: spec.workspaceId,
    projectId: spec.projectId,
    actorId: spec.actorId ?? "actor-parity-x",
    sessionId: spec.sessionId,
    toolName: `hub.parity_probe_${index}`,
    riskLevel: "write",
    status: "executed",
    idempotencyKey: spec.idempotencyKey,
    input: { index }
  });
}

describe("receipt hash-chain parity across store backends", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-10T12:00:00.000Z"));
  });
  afterEach(() => {
    vi.useRealTimers();
    for (const store of sqliteStores.splice(0)) store.close();
    for (const directory of sqliteDirectories.splice(0)) {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  // A fixed sequence spanning: one 3-deep chain, a sessionless sibling, a global-scope
  // sibling, a second workspace, and a second actor — five distinct ledger keys.
  function buildSequence(): ToolCallReceipt[] {
    return [
      buildReceipt(1, { workspaceId: "ws-parity-a", projectId: "proj-parity", sessionId: "sess-1" }),
      buildReceipt(2, { workspaceId: "ws-parity-a", projectId: "proj-parity", sessionId: "sess-1" }),
      buildReceipt(3, { workspaceId: "ws-parity-a", projectId: "proj-parity", sessionId: "sess-1" }),
      buildReceipt(4, { workspaceId: "ws-parity-a", projectId: "proj-parity" }),
      buildReceipt(5, { workspaceId: "ws-parity-a", sessionId: "sess-1" }),
      buildReceipt(6, { workspaceId: "ws-parity-b", projectId: "proj-parity", sessionId: "sess-1" }),
      buildReceipt(7, { workspaceId: "ws-parity-a", projectId: "proj-parity", sessionId: "sess-1", actorId: "actor-parity-y" })
    ];
  }

  function appendAll(store: { appendReceipt(receipt: ToolCallReceipt): ToolCallReceipt }, receipts: ToolCallReceipt[]): ToolCallReceipt[] {
    return receipts.map((receipt) => store.appendReceipt(receipt));
  }

  it("produces identical (sequence, previousReceiptHash, receiptHash) on both backends for the same input sequence", () => {
    const inputs = buildSequence();
    const inMemory = appendAll(new InMemoryHubStore(createEmptyDataset()), inputs);
    const backends = [
      appendAll(makeOfflineSupabaseStore(), inputs),
      appendAll(makeSqliteStore(), inputs)
    ];

    for (const backend of backends) {
      expect(backend).toHaveLength(inMemory.length);
      for (let index = 0; index < inMemory.length; index += 1) {
        expect({
          id: backend[index]!.id,
          sequence: backend[index]!.sequence,
          previousReceiptHash: backend[index]!.previousReceiptHash,
          receiptHash: backend[index]!.receiptHash
        }).toEqual({
          id: inMemory[index]!.id,
          sequence: inMemory[index]!.sequence,
          previousReceiptHash: inMemory[index]!.previousReceiptHash,
          receiptHash: inMemory[index]!.receiptHash
        });
        expect(backend[index]!.receiptHash).toBeTruthy();
      }
    }
  });

  it.each([
    ["InMemoryHubStore", () => new InMemoryHubStore(createEmptyDataset())],
    ["SupabaseHubStore", () => makeOfflineSupabaseStore()],
    ["SqliteHubStore", () => makeSqliteStore()]
  ])("%s maintains per-ledger linkage, strict +1 sequencing, and cross-scope independence", (_name, makeStore) => {
    const appended = appendAll(makeStore(), buildSequence());

    const byLedger = new Map<string, ToolCallReceipt[]>();
    for (const receipt of appended) {
      const key = ledgerKey(receipt);
      byLedger.set(key, [...(byLedger.get(key) ?? []), receipt]);
    }
    // The fixture spans five distinct ledger scopes by construction.
    expect(byLedger.size).toBe(5);

    for (const chain of byLedger.values()) {
      chain.forEach((receipt, position) => {
        expect(receipt.sequence).toBe(position + 1);
        if (position === 0) {
          expect(receipt.previousReceiptHash).toBeUndefined();
        } else {
          expect(receipt.previousReceiptHash).toBe(chain[position - 1]!.receiptHash);
        }
      });
    }
  });

  it.each([
    ["InMemoryHubStore", () => new InMemoryHubStore(createEmptyDataset())],
    ["SupabaseHubStore", () => makeOfflineSupabaseStore()],
    ["SqliteHubStore", () => makeSqliteStore()]
  ])("%s scopes idempotency replay to the full ledger key, not the bare key string", (_name, makeStore) => {
    const store = makeStore();
    const original = store.appendReceipt(
      buildReceipt(10, { workspaceId: "ws-parity-a", projectId: "proj-parity", sessionId: "sess-1", idempotencyKey: "idem-shared" })
    );

    // Same idempotency key, same ledger scope, different receipt id → replay returns the original.
    const replay = store.appendReceipt(
      buildReceipt(11, { workspaceId: "ws-parity-a", projectId: "proj-parity", sessionId: "sess-1", idempotencyKey: "idem-shared" })
    );
    expect(replay.id).toBe(original.id);
    expect(replay.receiptHash).toBe(original.receiptHash);

    // Same idempotency key reused in a DIFFERENT session must mint a distinct receipt —
    // the regression class fixed in the Supabase fast path (a narrower scope returned the
    // wrong prior receipt across sessions in one long-lived store).
    const otherSession = store.appendReceipt(
      buildReceipt(12, { workspaceId: "ws-parity-a", projectId: "proj-parity", sessionId: "sess-2", idempotencyKey: "idem-shared" })
    );
    expect(otherSession.id).not.toBe(original.id);
    expect(otherSession.sequence).toBe(1);
    expect(otherSession.previousReceiptHash).toBeUndefined();
  });
});
