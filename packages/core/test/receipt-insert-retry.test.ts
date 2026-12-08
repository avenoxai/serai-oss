import { describe, expect, it } from "vitest";
import { createDemoDataset } from "../src/fixtures.js";
import { createReceipt } from "../src/receipt.js";
import {
  appendReceipt,
  ensureReceiptLoadedByIdempotencyKey,
  ensureReceiptsLoaded,
  isTransientReceiptInsertError,
  persistReceipt,
  receiptWriteDependency,
  receiptInsertRetryDelayMs,
  RECEIPT_INSERT_MAX_ATTEMPTS
} from "../src/supabase/repositories/receipts.js";
import type { SupabaseStoreContext } from "../src/supabase/context.js";
import type { DbRecord } from "../src/supabase/row-mappers.js";
import type { ToolCallReceipt } from "../src/types.js";

const WORKSPACE_ID = "00000000-0000-4000-8000-000000000001";
const PROJECT_ID = "00000000-0000-4000-8000-000000000002";
const OWNER_ID = "00000000-0000-4000-8000-000000000003";
const ACTOR_ID = "00000000-0000-4000-8000-000000000004";
const SESSION_ID = "00000000-0000-4000-8000-000000000005";

type SupabaseTestError = { message: string; code?: string };
type SupabaseTestResult = { data: DbRecord | null; error: SupabaseTestError | null };

type FakeState = {
  receiptIdRows: Array<DbRecord | undefined>;
  idempotencyRows: Array<DbRecord | undefined>;
  ledgerResults: SupabaseTestResult[];
  insertResults: SupabaseTestResult[];
  insertRows: DbRecord[];
  receiptIdLookups: number;
  idempotencyLookups: number;
  ledgerLookups: number;
  insertAttempts: number;
};

function makeReceipt(overrides: Partial<ToolCallReceipt> = {}): ToolCallReceipt {
  return createReceipt({
    workspaceId: WORKSPACE_ID,
    projectId: PROJECT_ID,
    actorId: ACTOR_ID,
    sessionId: SESSION_ID,
    toolName: "hub_test_receipt_insert",
    riskLevel: "write",
    status: "executed",
    input: { ok: true },
    outputHash: "output_hash",
    completedAt: "2026-07-05T00:30:00.000Z",
    ...overrides
  });
}

function receiptRow(receipt: ToolCallReceipt, overrides: DbRecord = {}): DbRecord {
  return {
    id: "00000000-0000-4000-8000-000000000101",
    workspace_id: receipt.workspaceId,
    project_id: receipt.projectId ?? null,
    owner_id: OWNER_ID,
    scope: receipt.projectId ? "project" : "global",
    actor_id: receipt.actorId,
    session_id: receipt.sessionId ?? null,
    approval_id: receipt.approvalId ?? null,
    tool_name: receipt.toolName,
    risk: receipt.riskLevel,
    input_hash: receipt.inputHash,
    output_hash: receipt.outputHash ?? null,
    status: receipt.status,
    previous_receipt_hash: receipt.previousReceiptHash ?? null,
    receipt_hash: receipt.receiptHash,
    idempotency_key: receipt.idempotencyKey ?? null,
    request_hash: receipt.requestHash ?? null,
    sequence: receipt.sequence ?? 1,
    safe_summary: receipt.safeSummary ?? null,
    metadata: receipt.metadata ?? {},
    started_at: receipt.startedAt,
    completed_at: receipt.completedAt ?? null,
    ...overrides
  };
}

function makeState(overrides: Partial<FakeState> = {}): FakeState {
  return {
    receiptIdRows: [],
    idempotencyRows: [],
    ledgerResults: [],
    insertResults: [],
    insertRows: [],
    receiptIdLookups: 0,
    idempotencyLookups: 0,
    ledgerLookups: 0,
    insertAttempts: 0,
    ...overrides
  };
}

class FakeSelectQuery {
  private columns = "";
  private readonly filters = new Map<string, unknown>();

  constructor(private readonly state: FakeState) {}

  select(columns: string): this {
    this.columns = columns;
    return this;
  }

  eq(column: string, value: unknown): this {
    this.filters.set(column, value);
    return this;
  }

  is(column: string, value: unknown): this {
    this.filters.set(column, value);
    return this;
  }

  order(_column: string, _options: unknown): this {
    return this;
  }

  limit(_count: number): this {
    return this;
  }

  insert(row: DbRecord): FakeInsertQuery {
    this.state.insertRows.push(row);
    return new FakeInsertQuery(this.state);
  }

  async maybeSingle(): Promise<SupabaseTestResult> {
    if (this.columns === "*") {
      if (this.filters.has("id")) {
        this.state.receiptIdLookups += 1;
        return { data: this.state.receiptIdRows.shift() ?? null, error: null };
      }
      this.state.idempotencyLookups += 1;
      return { data: this.state.idempotencyRows.shift() ?? null, error: null };
    }
    if (this.columns === "receipt_hash, sequence") {
      this.state.ledgerLookups += 1;
      return this.state.ledgerResults.shift() ?? { data: null, error: null };
    }
    throw new Error(`Unexpected maybeSingle columns: ${this.columns}`);
  }
}

class FakeInsertQuery {
  constructor(private readonly state: FakeState) {}

  select(_columns: string): this {
    return this;
  }

  async single(): Promise<SupabaseTestResult> {
    this.state.insertAttempts += 1;
    return this.state.insertResults.shift() ?? { data: null, error: { message: "missing fake insert result" } };
  }
}

function makeContext(state: FakeState): SupabaseStoreContext {
  const dataset = createDemoDataset();
  dataset.receipts = [];
  return {
    dataset,
    client: { from: () => new FakeSelectQuery(state) },
    idAliases: new Map(),
    materializedSessions: new Set(),
    persistedReceiptIds: new Set(),
    // In-flight receipt write prerequisites; mutateReceipt clears the entry once the row lands.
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

type ReadQueryProbe = {
  eq: Map<string, unknown>;
  is: Map<string, unknown>;
  in: Map<string, readonly unknown[]>;
  limit?: number;
};

function makeAliasReadContext(rows: DbRecord[], aliases: Map<string, string>) {
  const ctx = makeContext(makeState());
  const probes: ReadQueryProbe[] = [];
  let queuedWriteSequence = 0;
  ctx.idAliases = aliases;
  ctx.resolveAlias = (value: string) => aliases.get(value) ?? value;
  ctx.enqueue = () => {
    queuedWriteSequence += 1;
    return queuedWriteSequence;
  };
  ctx.selectRows = async (_table, _columns, build) => {
    const probe: ReadQueryProbe = { eq: new Map(), is: new Map(), in: new Map() };
    const query = {
      eq(column: string, value: unknown) {
        probe.eq.set(column, value);
        return query;
      },
      gt() {
        return query;
      },
      in(column: string, values: readonly unknown[]) {
        probe.in.set(column, values);
        return query;
      },
      is(column: string, value: unknown) {
        probe.is.set(column, value);
        return query;
      },
      or() {
        return query;
      },
      order() {
        return query;
      },
      limit(count: number) {
        probe.limit = count;
        return query;
      }
    };
    build(query);
    probes.push(probe);
    const matches = rows.filter((row) =>
      [...probe.eq].every(([column, value]) => row[column] === value)
      && [...probe.is].every(([column, value]) => row[column] === value)
      && [...probe.in].every(([column, values]) => values.includes(row[column]))
    );
    return probe.limit === undefined ? matches : matches.slice(0, probe.limit);
  };
  return { ctx, probes };
}

describe("receipt insert retry classifier", () => {
  it("keeps the retry budget explicit", () => {
    expect(RECEIPT_INSERT_MAX_ATTEMPTS).toBe(3);
  });

  it("adds deterministic bounded jitter on top of the monotonic base delay", () => {
    expect([0, 1, 2].map((attempt) => receiptInsertRetryDelayMs(attempt, () => 0))).toEqual([10, 20, 30]);
    expect([0, 1, 2].map((attempt) => receiptInsertRetryDelayMs(attempt, () => 0.5))).toEqual([15, 25, 35]);
    for (const attempt of [0, 1, 2]) {
      const base = 10 * (attempt + 1);
      const delayed = receiptInsertRetryDelayMs(attempt, () => 0.999);
      expect(delayed).toBeGreaterThanOrEqual(base);
      expect(delayed).toBeLessThanOrEqual(base + 10);
    }
  });

  it("clamps non-finite and out-of-range retry jitter", () => {
    expect(receiptInsertRetryDelayMs(0, () => Number.NaN)).toBe(10);
    expect(receiptInsertRetryDelayMs(0, () => -1)).toBe(10);
    expect(receiptInsertRetryDelayMs(0, () => 2)).toBe(20);
  });

  it.each([
    ["unique violation", { code: "23505", message: "duplicate key" }, true],
    ["deadlock", { code: "40P01", message: "deadlock detected" }, true],
    ["serialization failure", { code: "40001", message: "could not serialize access" }, true],
    ["lock unavailable", { code: "55P03", message: "lock not available" }, true],
    ["foreign key", { code: "23503", message: "missing referenced approval" }, false],
    ["not null", { code: "23502", message: "null value violates not-null constraint" }, false],
    ["missing column", { code: "42703", message: "column does not exist" }, false],
    ["null", null, false]
  ])("classifies %s", (_name, error, expected) => {
    expect(isTransientReceiptInsertError(error)).toBe(expected);
  });

  it.each([
    "canceling statement due to lock timeout",
    "deadlock detected while locking tuple",
    "could not serialize access due to concurrent update",
    "duplicate key violates unique constraint \"tool_call_receipts_idempotency_idx\"",
    "duplicate key violates unique constraint \"tool_call_receipts_ledger_sequence_uidx\""
  ])("treats transient receipt insert messages as retryable: %s", (message) => {
    expect(isTransientReceiptInsertError({ message })).toBe(true);
  });

  it("persists the happy path with one insert and no idempotency lookup", async () => {
    const receipt = makeReceipt();
    const state = makeState({ insertResults: [{ data: receiptRow(receipt), error: null }] });

    await persistReceipt(makeContext(state), receipt);

    expect(state.ledgerLookups).toBe(1);
    expect(state.idempotencyLookups).toBe(0);
    expect(state.insertAttempts).toBe(1);
    expect(receipt.id).toBe("00000000-0000-4000-8000-000000000101");
  });

  it("retries a transient ledger lookup before inserting the sequenced receipt", async () => {
    const receipt = makeReceipt();
    const state = makeState({
      ledgerResults: [
        { data: null, error: { message: "TimeoutError: The operation was aborted due to timeout" } },
        { data: { receipt_hash: "prior_receipt_hash", sequence: 7 }, error: null }
      ],
      insertResults: [{ data: receiptRow(receipt, { previous_receipt_hash: "prior_receipt_hash", sequence: 8 }), error: null }]
    });

    await persistReceipt(makeContext(state), receipt);

    expect(state.ledgerLookups).toBe(2);
    expect(state.insertAttempts).toBe(1);
    expect(state.insertRows[0]?.previous_receipt_hash).toBe("prior_receipt_hash");
    expect(state.insertRows[0]?.sequence).toBe(8);
  });

  it("redacts and bounds a secret-shaped ledger lookup failure before surfacing it", async () => {
    const receipt = makeReceipt();
    const secret = ["sk", "-FAKE_TEST_LEDGER_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("");
    const unsafeMessage = `ledger transport failed with ${secret} ${"z".repeat(1_200)}`;
    const state = makeState({
      ledgerResults: [
        { data: null, error: { message: unsafeMessage } },
        { data: null, error: { message: unsafeMessage } }
      ]
    });

    const failure = await persistReceipt(makeContext(state), receipt).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(Error);
    const message = (failure as Error).message;
    expect(message).toContain("tool_call_receipts ledger lookup failed:");
    expect(message).toMatch(/\[(?:REDACTED:[^\]]+|redacted)\]/);
    expect(message).not.toContain(secret);
    expect(message).toContain("...[truncated]");
    expect(message.length).toBeLessThan(900);
    expect(state.insertAttempts).toBe(0);
  });

  it("keeps the idempotency collision path for unique-violation inserts", async () => {
    const receipt = makeReceipt({ idempotencyKey: "idem-receipt-insert" });
    const duplicate = receiptRow(receipt, { id: "00000000-0000-4000-8000-000000000202" });
    const state = makeState({
      idempotencyRows: [undefined, duplicate],
      insertResults: [{ data: null, error: { code: "23505", message: "duplicate key" } }]
    });

    await persistReceipt(makeContext(state), receipt);

    expect(state.receiptIdLookups).toBe(1);
    expect(state.idempotencyLookups).toBe(2);
    expect(state.insertAttempts).toBe(1);
    expect(receipt.id).toBe("00000000-0000-4000-8000-000000000202");
  });

  it("fails permanent insert errors without retrying", async () => {
    const receipt = makeReceipt();
    const state = makeState({
      insertResults: [{ data: null, error: { code: "23503", message: "missing referenced approval" } }]
    });

    await expect(persistReceipt(makeContext(state), receipt)).rejects.toThrow(
      /tool_call_receipts insert failed: missing referenced approval/
    );
    expect(state.insertAttempts).toBe(1);
    expect(state.ledgerLookups).toBe(1);
  });
});

describe("receipt repository alias resolution", () => {
  const seedScope = {
    workspaceId: "ws_seeded_receipt_alias",
    projectId: "proj_seeded_receipt_alias",
    actorId: "actor_seeded_receipt_alias",
    sessionId: "session_seeded_receipt_alias"
  };
  const durableScope = {
    workspaceId: "10000000-0000-4000-8000-000000000001",
    projectId: "10000000-0000-4000-8000-000000000002",
    actorId: "10000000-0000-4000-8000-000000000003",
    sessionId: "10000000-0000-4000-8000-000000000004"
  };

  function scopeAliases() {
    return new Map([
      [seedScope.workspaceId, durableScope.workspaceId],
      [seedScope.projectId, durableScope.projectId],
      [seedScope.actorId, durableScope.actorId],
      [seedScope.sessionId, durableScope.sessionId]
    ]);
  }

  it.each(["original alias", "returned handle"] as const)("preserves one cached receipt and its original dependency on a failed-write retry by %s", async (retryBy) => {
    const state = makeState({ insertResults: [{ data: null, error: { code: "23503", message: "refused receipt insert" } }] });
    const ctx = makeContext(state);
    const writes: Array<() => Promise<void>> = [];
    ctx.enqueue = (write) => { writes.push(write); return writes.length; };
    ctx.resolveAlias = (value) => ctx.idAliases.get(value) ?? value;
    ctx.resolveActorRefs = async () => ({ ...durableScope, ownerId: OWNER_ID });
    ctx.resolveSessionId = async () => durableScope.sessionId;
    const original = makeReceipt({ id: "retry-original-alias", ...seedScope, idempotencyKey: "failed-receipt-retry" });
    const held = appendReceipt(ctx, original);
    await expect(writes[0]!()).rejects.toThrow(/refused receipt insert/);
    expect(ctx.persistedReceiptIds.size).toBe(0);
    expect(ctx.idAliases.has(original.id)).toBe(false);

    const retried = appendReceipt(ctx, retryBy === "original alias" ? original : held);
    expect(ctx.dataset.receipts).toHaveLength(1);
    expect(retried).toBe(held);
    expect(receiptWriteDependency(ctx, original.id)).toBe(2);
    expect(receiptWriteDependency(ctx, retried.id)).toBe(2);
    expect(held).toMatchObject({ id: original.id, ...seedScope });

    state.insertResults.push({ data: { ...state.insertRows[0]! }, error: null });
    await writes[1]!();
    expect(ctx.dataset.receipts).toEqual([held]);
    expect(held).toMatchObject(durableScope);
    expect(ctx.idAliases.get(original.id)).toBe(held.id);
    expect(ctx.persistedReceiptIds.has(held.id)).toBe(true);
    expect(receiptWriteDependency(ctx, original.id)).toBeUndefined();
    expect(receiptWriteDependency(ctx, held.id)).toBeUndefined();
  });

  it("loads the write-side tuple through seeded aliases before replay append dedupe", async () => {
    const rows: DbRecord[] = [];
    const { ctx, probes } = makeAliasReadContext(rows, scopeAliases());
    const idempotencyKey = "seeded-alias-point-read";
    const stored = appendReceipt(ctx, makeReceipt({ ...seedScope, idempotencyKey }));
    expect(stored).toMatchObject(durableScope);

    rows.push(receiptRow(stored, { id: stored.id }));
    ctx.dataset.receipts = [];

    const loaded = await ensureReceiptLoadedByIdempotencyKey(ctx, {
      ...seedScope,
      idempotencyKey
    });
    const replay = appendReceipt(ctx, makeReceipt({ ...seedScope, idempotencyKey }));

    expect(loaded?.id).toBe(stored.id);
    expect(replay.id).toBe(stored.id);
    expect(ctx.dataset.receipts).toHaveLength(1);
    expect(probes[0]?.eq.get("workspace_id")).toBe(durableScope.workspaceId);
    expect(probes[0]?.eq.get("project_id")).toBe(durableScope.projectId);
    expect(probes[0]?.eq.get("actor_id")).toBe(durableScope.actorId);
    expect(probes[0]?.eq.get("session_id")).toBe(durableScope.sessionId);
  });

  it("resolves both sides of the cached idempotency tuple before durable confirmation", async () => {
    const aliases = new Map<string, string>();
    const rows: DbRecord[] = [];
    const { ctx, probes } = makeAliasReadContext(rows, aliases);
    const idempotencyKey = "cached-seeded-alias-point-read";
    const stored = appendReceipt(ctx, makeReceipt({ ...seedScope, idempotencyKey }));
    for (const [seedId, durableId] of scopeAliases()) aliases.set(seedId, durableId);
    rows.push(receiptRow({ ...stored, ...durableScope }, { id: stored.id }));

    await expect(ensureReceiptLoadedByIdempotencyKey(ctx, {
      ...durableScope,
      idempotencyKey
    })).resolves.toBe(stored);
    expect(probes).toHaveLength(1);
    expect(probes[0]?.eq.get("workspace_id")).toBe(durableScope.workspaceId);
    expect(probes[0]?.eq.get("project_id")).toBe(durableScope.projectId);
    expect(probes[0]?.eq.get("actor_id")).toBe(durableScope.actorId);
    expect(probes[0]?.eq.get("session_id")).toBe(durableScope.sessionId);
  });

  it("resolves requested and cached receipt ids symmetrically", async () => {
    const seededReceiptId = "receipt_seeded_alias";
    const durableReceiptId = "10000000-0000-4000-8000-000000000005";
    const aliases = new Map([[seededReceiptId, durableReceiptId]]);
    const durableReceipt = makeReceipt({ id: durableReceiptId, ...durableScope });
    const durableRows = [receiptRow(durableReceipt, { id: durableReceiptId })];
    const durableRead = makeAliasReadContext(durableRows, aliases);

    await expect(ensureReceiptsLoaded(durableRead.ctx, [seededReceiptId])).resolves.toEqual([
      expect.objectContaining({ id: durableReceiptId })
    ]);
    expect(durableRead.probes[0]?.in.get("id")).toEqual([durableReceiptId]);
    expect(durableRead.ctx.persistedReceiptIds).toContain(durableReceiptId);

    const cachedRead = makeAliasReadContext([], aliases);
    const seededReceipt = makeReceipt({ id: seededReceiptId, ...seedScope });
    cachedRead.ctx.dataset.receipts.push(seededReceipt);
    await expect(ensureReceiptsLoaded(cachedRead.ctx, [durableReceiptId])).resolves.toEqual([seededReceipt]);
    expect(cachedRead.probes).toEqual([]);
  });
});
