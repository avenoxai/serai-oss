import { describe, expect, it } from "vitest";
import { createDemoDataset } from "../src/fixtures.js";
import { createReceipt } from "../src/receipt.js";
import { InMemoryHubStore } from "../src/store/in-memory.js";
import { persistReceipt } from "../src/supabase/repositories/receipts.js";
import type { SupabaseStoreContext } from "../src/supabase/context.js";
import type { DbRecord } from "../src/supabase/row-mappers.js";
import type { ToolCallReceipt } from "../src/types.js";

const WORKSPACE_ID = "00000000-0000-4000-8000-000000000901";
const PROJECT_ID = "00000000-0000-4000-8000-000000000902";
const OWNER_ID = "00000000-0000-4000-8000-000000000903";
const ACTOR_ID = "00000000-0000-4000-8000-000000000904";
const SESSION_ID = "00000000-0000-4000-8000-000000000905";

function makeReceipt(overrides: Partial<ToolCallReceipt> = {}): ToolCallReceipt {
  return createReceipt({
    workspaceId: WORKSPACE_ID,
    projectId: PROJECT_ID,
    actorId: ACTOR_ID,
    sessionId: SESSION_ID,
    toolName: "hub_ledger_sequence_probe",
    riskLevel: "write",
    status: "executed",
    input: { ok: true },
    outputHash: "output_hash",
    completedAt: "2026-08-20T00:30:00.000Z",
    ...overrides
  });
}

interface LedgerState {
  rows: DbRecord[];
  /**
   * Ledger reads served from a PRE-write snapshot, i.e. the read a second writer issued before
   * the first writer's row landed. This is the only way two processes can compute the same next
   * sequence, and it is exactly what `tool_call_receipts_ledger_sequence_uidx` exists to reject.
   */
  staleLedgerReads: number;
  /** Idempotency point reads served from the same pre-write snapshot. */
  staleIdempotencyReads: number;
  ledgerLookups: number;
  idempotencyLookups: number;
  insertAttempts: number;
  uniqueViolations: number;
}

function makeLedgerState(overrides: Partial<LedgerState> = {}): LedgerState {
  return {
    rows: [],
    staleLedgerReads: 0,
    staleIdempotencyReads: 0,
    ledgerLookups: 0,
    idempotencyLookups: 0,
    insertAttempts: 0,
    uniqueViolations: 0,
    ...overrides
  };
}

const scopeKey = (row: DbRecord) => [row.workspace_id, row.project_id, row.actor_id, row.session_id].join(":");

class FakeReceiptInsert {
  constructor(private readonly state: LedgerState, private readonly row: DbRecord) {}

  select(_columns: string): this {
    return this;
  }

  private violation(constraint: string) {
    this.state.uniqueViolations += 1;
    return {
      data: null,
      error: {
        code: "23505",
        message: `duplicate key value violates unique constraint "${constraint}"`
      }
    };
  }

  // Both durable unique indexes on tool_call_receipts are modelled, because a raced writer can
  // trip either one: the ledger sequence index, or the per-scope idempotency index.
  async single(): Promise<{ data: DbRecord | null; error: { code?: string; message: string } | null }> {
    this.state.insertAttempts += 1;
    if (
      this.row.idempotency_key !== null &&
      this.state.rows.some((existing) =>
        scopeKey(existing) === scopeKey(this.row) && existing.idempotency_key === this.row.idempotency_key)
    ) {
      return this.violation("tool_call_receipts_idempotency_idx");
    }
    if (this.state.rows.some((existing) =>
      scopeKey(existing) === scopeKey(this.row) && existing.sequence === this.row.sequence)
    ) {
      return this.violation("tool_call_receipts_ledger_sequence_uidx");
    }
    this.state.rows.push({ ...this.row });
    return { data: { ...this.row }, error: null };
  }
}

class FakeReceiptQuery {
  private columns = "";
  private readonly filters = new Map<string, unknown>();

  constructor(private readonly state: LedgerState) {}

  select(columns: string): this {
    this.columns = columns;
    return this;
  }

  eq(column: string, value: unknown): this {
    this.filters.set(column, value);
    return this;
  }

  is(column: string, _value: unknown): this {
    this.filters.set(column, null);
    return this;
  }

  order(_column: string, _options?: unknown): this {
    return this;
  }

  limit(_count: number): this {
    return this;
  }

  insert(row: DbRecord): FakeReceiptInsert {
    return new FakeReceiptInsert(this.state, row);
  }

  async maybeSingle(): Promise<{ data: DbRecord | null; error: { message: string } | null }> {
    if (this.columns === "*") {
      this.state.idempotencyLookups += 1;
      if (this.state.staleIdempotencyReads > 0) {
        this.state.staleIdempotencyReads -= 1;
        return { data: null, error: null };
      }
      const key = this.filters.get("idempotency_key");
      return { data: this.state.rows.find((row) => row.idempotency_key === key) ?? null, error: null };
    }
    if (this.columns === "receipt_hash, sequence") {
      this.state.ledgerLookups += 1;
      if (this.state.staleLedgerReads > 0) {
        this.state.staleLedgerReads -= 1;
        return { data: null, error: null };
      }
      const newest = [...this.state.rows].sort((left, right) => Number(right.sequence) - Number(left.sequence))[0];
      return {
        data: newest ? { receipt_hash: newest.receipt_hash, sequence: newest.sequence } : null,
        error: null
      };
    }
    throw new Error(`Unexpected maybeSingle columns: ${this.columns}`);
  }
}

function makeLedgerContext(state: LedgerState): SupabaseStoreContext {
  const dataset = createDemoDataset();
  dataset.receipts = [];
  return {
    dataset,
    client: { from: () => new FakeReceiptQuery(state) },
    idAliases: new Map(),
    materializedSessions: new Set(),
    persistedReceiptIds: new Set(),
    receiptWriteSequences: new Map(),
    resolveAlias: (value: string) => value,
    recordStoreWrite: () => {},
    resolveActorRefs: async (record: { workspaceId: string; projectId?: string; actorId: string }) => ({
      workspaceId: record.workspaceId,
      projectId: record.projectId,
      ownerId: OWNER_ID,
      actorId: record.actorId
    }),
    resolveSessionId: async (_scope: unknown, _actorId: string, sessionId?: string) => sessionId
  } as unknown as SupabaseStoreContext;
}

describe("receipt ledger sequence allocation converges under concurrency", () => {
  it("gives two concurrent in-memory writers distinct sequences and keeps both receipts", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const first = makeReceipt({ toolName: "hub_ledger_sequence_probe_a" });
    const second = makeReceipt({ toolName: "hub_ledger_sequence_probe_b" });

    const [left, right] = await Promise.all([
      Promise.resolve().then(() => store.appendReceipt(first)),
      Promise.resolve().then(() => store.appendReceipt(second))
    ]);

    expect(new Set([left.sequence, right.sequence]).size).toBe(2);
    expect([left.sequence, right.sequence].sort()).toEqual([1, 2]);
    const stored = store.snapshot().receipts.filter((receipt) => receipt.id === left.id || receipt.id === right.id);
    expect(stored).toHaveLength(2);
    // Distinct sequences are only half of it: the ledger has to stay a single chain.
    const [earlier, later] = left.sequence! < right.sequence! ? [left, right] : [right, left];
    expect(earlier.previousReceiptHash).toBeUndefined();
    expect(later.previousReceiptHash).toBe(earlier.receiptHash);
    expect(earlier.receiptHash).not.toBe(later.receiptHash);
  });

  it("re-reads the ledger after a unique violation so a raced writer lands on the next sequence", async () => {
    const state = makeLedgerState();
    const winner = makeReceipt({ toolName: "hub_ledger_sequence_probe_winner" });
    await persistReceipt(makeLedgerContext(state), winner);
    expect(state.rows.map((row) => row.sequence)).toEqual([1]);

    // The second writer read the ledger BEFORE the first writer's row landed, so it computes
    // sequence 1 as well and collides with the durable unique index.
    state.staleLedgerReads = 1;
    const raced = makeReceipt({ toolName: "hub_ledger_sequence_probe_raced" });
    await persistReceipt(makeLedgerContext(state), raced);

    expect(state.uniqueViolations).toBe(1);
    expect(state.insertAttempts).toBe(3);
    expect(state.rows.map((row) => row.sequence)).toEqual([1, 2]);
    expect(raced.sequence).toBe(2);
    expect(winner.sequence).toBe(1);
    // Both receipts are durable and the second one chains onto the first, not onto nothing.
    expect(state.rows.map((row) => row.id).sort()).toEqual([winner.id, raced.id].sort());
    expect(raced.previousReceiptHash).toBe(winner.receiptHash);
  });
});

describe("keyed receipt replay does not consume a sequence", () => {
  it("returns the held receipt from the in-memory ledger without advancing the sequence", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const idempotencyKey = "ledger-sequence-replay-01";
    const before = store.snapshot().receipts.length;

    const original = store.appendReceipt(makeReceipt({ idempotencyKey }));
    const replay = store.appendReceipt(makeReceipt({ idempotencyKey }));

    expect(replay.id).toBe(original.id);
    expect(replay.sequence).toBe(original.sequence);
    expect(store.snapshot().receipts).toHaveLength(before + 1);

    // The NEXT distinct receipt on that ledger key takes the sequence the replay did not.
    const next = store.appendReceipt(makeReceipt({ idempotencyKey: "ledger-sequence-replay-02" }));
    expect(next.sequence).toBe(original.sequence! + 1);
    expect(next.previousReceiptHash).toBe(original.receiptHash);
  });

  it("short-circuits the durable replay on the idempotency key, touching neither ledger nor insert", async () => {
    const state = makeLedgerState();
    const ctx = makeLedgerContext(state);
    const idempotencyKey = "durable-ledger-sequence-replay-01";
    const original = makeReceipt({ idempotencyKey });
    await persistReceipt(ctx, original);

    const ledgerLookupsAfterFirst = state.ledgerLookups;
    const insertsAfterFirst = state.insertAttempts;
    const replay = makeReceipt({ idempotencyKey });
    await persistReceipt(makeLedgerContext(state), replay);

    expect(state.ledgerLookups).toBe(ledgerLookupsAfterFirst);
    expect(state.insertAttempts).toBe(insertsAfterFirst);
    expect(state.rows).toHaveLength(1);
    expect(replay.id).toBe(original.id);
    expect(replay.sequence).toBe(original.sequence);
    expect(replay.receiptHash).toBe(original.receiptHash);
  });

  it("converges a raced keyed replay onto the winner instead of minting a second sequence", async () => {
    const state = makeLedgerState();
    const original = makeReceipt({ idempotencyKey: "raced-ledger-sequence-replay" });
    await persistReceipt(makeLedgerContext(state), original);

    // The replaying process read BOTH the idempotency point and the ledger before the winner's
    // row landed, so it believes the key is unused and sequence 1 is free.
    state.staleIdempotencyReads = 1;
    state.staleLedgerReads = 1;
    const replay = makeReceipt({ idempotencyKey: "raced-ledger-sequence-replay" });
    await persistReceipt(makeLedgerContext(state), replay);

    expect(state.uniqueViolations).toBe(1);
    // The durable index rejected it and the post-collision lookup adopted the winner: no second
    // row, no second sequence, and the replaying caller ends up holding the winner's receipt.
    expect(state.rows).toHaveLength(1);
    expect(state.rows.map((row) => row.sequence)).toEqual([1]);
    expect(replay.id).toBe(original.id);
    expect(replay.sequence).toBe(original.sequence);
    expect(replay.receiptHash).toBe(original.receiptHash);
  });

  it("keeps distinct idempotency keys on distinct durable sequences", async () => {
    const state = makeLedgerState();
    const first = makeReceipt({ idempotencyKey: "durable-ledger-sequence-a" });
    const second = makeReceipt({ idempotencyKey: "durable-ledger-sequence-b" });

    await persistReceipt(makeLedgerContext(state), first);
    await persistReceipt(makeLedgerContext(state), second);

    expect(state.rows.map((row) => row.sequence)).toEqual([1, 2]);
    expect(state.uniqueViolations).toBe(0);
    expect(second.previousReceiptHash).toBe(first.receiptHash);
  });
});
