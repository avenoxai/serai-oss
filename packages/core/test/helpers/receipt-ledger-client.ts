// Shared Supabase client double for the `tool_call_receipts` ledger.
//
// Extracted verbatim from receipt-ledger-atomic-allocation.test.ts so the atomic-allocation
// suite and the PostgREST round-trip suite exercise ONE harness instead of two that can drift.
// The only addition is `postgrestTimestamps`: when set, every row this double stores and returns
// carries the `timestamptz` rendering the production backend actually produces
// (see ./postgrest-timestamptz.ts), which is what an in-memory store can never reproduce.
import { createHash } from "node:crypto";
import { expect } from "vitest";

import { createDemoDataset } from "../../src/fixtures.js";
import type { SupabaseStoreContext } from "../../src/supabase/context.js";
import type { DbRecord } from "../../src/supabase/row-mappers.js";
import { postgrestTimestampRow } from "./postgrest-timestamptz.js";

export const LEDGER_WORKSPACE_ID = "00000000-0000-4000-8000-000000000a51";
export const LEDGER_PROJECT_ID = "00000000-0000-4000-8000-000000000a52";
export const LEDGER_OWNER_ID = "00000000-0000-4000-8000-000000000a53";
export const LEDGER_ACTOR_ID = "00000000-0000-4000-8000-000000000a54";
export const LEDGER_SESSION_ID = "00000000-0000-4000-8000-000000000a55";
export const RECEIPT_ATOMIC_RPC = "append_tool_call_receipt_atomic";

export type RpcMode =
  | "atomic"
  | "missing"
  | "denied"
  | "empty"
  | "malformed"
  | "throws"
  | "commit-then-throws"
  | "commit-mismatch-then-throws";

export interface AtomicReceiptRpcArgs {
  p_id: string;
  p_workspace_id: string;
  p_project_id: string | null;
  p_owner_id: string;
  p_scope: string;
  p_actor_id: string;
  p_session_id: string | null;
  p_approval_id: string | null;
  p_tool_name: string;
  p_risk: string;
  p_input_hash: string;
  p_output_hash: string | null;
  p_status: string;
  p_idempotency_key: string | null;
  p_request_hash: string | null;
  p_safe_summary: Record<string, unknown> | null;
  p_metadata: Record<string, unknown>;
  p_started_at: string;
  p_completed_at: string | null;
  p_receipt_hash_fields: Record<string, string>;
}

export interface FakeError {
  code: string;
  message: string;
}

export interface AtomicLedgerState {
  rows: DbRecord[];
  rpcCalls: number;
  ledgerLookups: number;
  receiptIdLookups: number;
  idempotencyLookups: number;
  fallbackInsertAttempts: number;
}

export interface AtomicLedgerClientOptions {
  /** Store and return rows with PostgREST's `timestamptz` rendering instead of the writer's bytes. */
  postgrestTimestamps?: boolean;
}

export function makeAtomicLedgerState(): AtomicLedgerState {
  return {
    rows: [],
    rpcCalls: 0,
    ledgerLookups: 0,
    receiptIdLookups: 0,
    idempotencyLookups: 0,
    fallbackInsertAttempts: 0
  };
}

function storedRow(row: DbRecord, options: AtomicLedgerClientOptions): DbRecord {
  return options.postgrestTimestamps ? postgrestTimestampRow(row) : row;
}

class FakeFallbackInsert {
  constructor(
    private readonly state: AtomicLedgerState,
    private readonly row: DbRecord,
    private readonly options: AtomicLedgerClientOptions
  ) {}

  select(_columns: string): this {
    return this;
  }

  async single(): Promise<{ data: DbRecord | null; error: FakeError | null }> {
    this.state.fallbackInsertAttempts += 1;
    if (this.state.rows.some((existing) => existing.id === this.row.id)) {
      return {
        data: null,
        error: { code: "23505", message: "duplicate key value violates tool_call_receipts_pkey" }
      };
    }
    const persisted = storedRow({ ...this.row }, this.options);
    this.state.rows.push(persisted);
    return { data: { ...persisted }, error: null };
  }
}

class FakeReceiptQuery {
  private columns = "";
  private readonly filters = new Map<string, unknown>();

  constructor(
    private readonly state: AtomicLedgerState,
    private readonly options: AtomicLedgerClientOptions
  ) {}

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

  insert(row: DbRecord): FakeFallbackInsert {
    return new FakeFallbackInsert(this.state, row, this.options);
  }

  async maybeSingle(): Promise<{ data: DbRecord | null; error: null }> {
    if (this.columns === "*") {
      if (this.filters.has("id")) this.state.receiptIdLookups += 1;
      else this.state.idempotencyLookups += 1;
      return {
        data: this.state.rows.find((row) =>
          [...this.filters].every(([column, value]) => row[column] === value)
        ) ?? null,
        error: null
      };
    }
    if (this.columns === "receipt_hash, sequence") {
      this.state.ledgerLookups += 1;
      const newest = this.state.rows
        .filter((row) =>
          [...this.filters].every(([column, value]) => row[column] === value)
        )
        .sort((left, right) => Number(right.sequence) - Number(left.sequence))[0];
      return {
        data: newest
          ? { receipt_hash: newest.receipt_hash, sequence: newest.sequence }
          : null,
        error: null
      };
    }
    throw new Error(`Unexpected receipt query projection: ${this.columns}`);
  }
}

export class FakeAtomicReceiptClient {
  private lockTail: Promise<void> = Promise.resolve();

  constructor(
    private readonly state: AtomicLedgerState,
    private readonly mode: RpcMode,
    private readonly options: AtomicLedgerClientOptions = {}
  ) {}

  from(_table: string): FakeReceiptQuery {
    return new FakeReceiptQuery(this.state, this.options);
  }

  async rpc(
    name: string,
    params: AtomicReceiptRpcArgs
  ): Promise<{ data: DbRecord | null; error: FakeError | null }> {
    expect(name).toBe(RECEIPT_ATOMIC_RPC);
    this.state.rpcCalls += 1;
    if (this.mode === "missing") {
      return {
        data: null,
        error: {
          code: "42883",
          message: `function public.${RECEIPT_ATOMIC_RPC}(uuid, ...) does not exist`
        }
      };
    }
    if (this.mode === "denied") {
      return { data: null, error: { code: "42501", message: "permission denied" } };
    }
    if (this.mode === "empty") {
      return { data: null, error: null };
    }
    if (this.mode === "malformed") {
      return { data: { id: params.p_id }, error: null };
    }
    if (this.mode === "throws") {
      throw new Error("atomic receipt RPC transport failed");
    }

    const precedingLock = this.lockTail;
    let releaseLock!: () => void;
    this.lockTail = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    await precedingLock;
    try {
      await Promise.resolve();
      const previous = this.state.rows
        .filter((row) =>
          row.workspace_id === params.p_workspace_id
          && row.project_id === params.p_project_id
          && row.actor_id === params.p_actor_id
          && row.session_id === params.p_session_id)
        .sort((left, right) => Number(right.sequence) - Number(left.sequence))[0];
      const sequence = Number(previous?.sequence ?? 0) + 1;
      const fragments: Record<string, string> = {
        ...params.p_receipt_hash_fields,
        sequence: String(sequence),
        ...(previous?.receipt_hash
          ? { previousReceiptHash: JSON.stringify(previous.receipt_hash) }
          : {})
      };
      const hashPayload = `{${Object.keys(fragments)
        .sort()
        .map((key) => `${JSON.stringify(key)}:${fragments[key]}`)
        .join(",")}}`;
      const receiptHash = createHash("sha256").update(hashPayload).digest("hex");
      const row: DbRecord = {
        id: params.p_id,
        workspace_id: params.p_workspace_id,
        project_id: params.p_project_id,
        owner_id: params.p_owner_id,
        scope: params.p_scope,
        actor_id: params.p_actor_id,
        session_id: params.p_session_id,
        approval_id: params.p_approval_id,
        tool_name: params.p_tool_name,
        risk: params.p_risk,
        input_hash: params.p_input_hash,
        output_hash: params.p_output_hash,
        status: params.p_status,
        previous_receipt_hash: previous?.receipt_hash ?? null,
        receipt_hash: receiptHash,
        idempotency_key: params.p_idempotency_key,
        request_hash: params.p_request_hash,
        sequence,
        safe_summary: params.p_safe_summary,
        metadata: params.p_metadata,
        started_at: params.p_started_at,
        completed_at: params.p_completed_at
      };
      if (this.mode === "commit-mismatch-then-throws") {
        row.output_hash = "foreign-output-hash";
        row.metadata = { source: "foreign-receipt" };
      }
      const persisted = storedRow(row, this.options);
      this.state.rows.push(persisted);
      if (this.mode === "commit-then-throws" || this.mode === "commit-mismatch-then-throws") {
        throw new Error("atomic receipt RPC transport failed after commit");
      }
      return { data: { ...persisted }, error: null };
    } finally {
      releaseLock();
    }
  }
}

export function makeAtomicLedgerContext(client: FakeAtomicReceiptClient): SupabaseStoreContext {
  const dataset = createDemoDataset();
  dataset.receipts = [];
  return {
    dataset,
    client,
    idAliases: new Map(),
    materializedSessions: new Set(),
    persistedReceiptIds: new Set(),
    receiptWriteSequences: new Map(),
    resolveAlias: (value: string) => value,
    recordStoreWrite: () => {},
    resolveActorRefs: async (record: { workspaceId: string; projectId?: string; actorId: string }) => ({
      workspaceId: record.workspaceId,
      projectId: record.projectId,
      ownerId: LEDGER_OWNER_ID,
      actorId: record.actorId
    }),
    resolveSessionId: async (_scope: unknown, _actorId: string, sessionId?: string) => sessionId
  } as unknown as SupabaseStoreContext;
}
