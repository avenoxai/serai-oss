import { describe, expect, it } from "vitest";

import { createDemoDataset } from "../src/fixtures.js";
import {
  ensureReceiptsLoaded,
  ensureScopedReceiptLoadedById,
  ensureToolCatalogReconcileAttemptsLoadedByHash
} from "../src/supabase/repositories/receipts.js";
import type { SupabaseStoreContext } from "../src/supabase/context.js";
import type { DbRecord } from "../src/supabase/row-mappers.js";
import type { HubDataset, ToolCallReceipt } from "../src/types.js";

// Security regression (review rev-q1-q4.md, BLOCKING 3). `hub log --idempotencyKey` feeds a
// caller-supplied receipt UUID into a receipt read. `ensureReceiptsLoaded` issues
// `.in("id", chunk)` with NO tenant predicate over a service-role client that bypasses RLS, so a
// foreign-workspace row was fetched, merged into the in-process dataset cache, and the
// throw-vs-unknown split turned the command into a cross-workspace receipt-existence oracle.
// `ensureScopedReceiptLoadedById` is the strengthened entry point: the scope rides in the query.

const HOME_WS = "11111111-1111-4111-8111-111111111111";
const HOME_PROJECT = "22222222-2222-4222-8222-222222222222";
const HOME_ACTOR = "33333333-3333-4333-8333-333333333333";
const FOREIGN_WS = "44444444-4444-4444-8444-444444444444";
const FOREIGN_ACTOR = "55555555-5555-4555-8555-555555555555";
const HOME_RECEIPT = "66666666-6666-4666-8666-666666666666";
const FOREIGN_RECEIPT = "77777777-7777-4777-8777-777777777777";
const PRE_ALIAS_RECEIPT = "88888888-8888-4888-8888-888888888888";
const NOW = "2026-08-18T12:00:00.000Z";

interface Filter {
  column: string;
  value: unknown;
  kind: "eq" | "is" | "in" | "contains";
}

interface FakeState {
  rows: DbRecord[];
  queries: Filter[][];
}

class FakeReceiptQuery {
  private readonly filters: Filter[] = [];

  constructor(private readonly state: FakeState) {
    this.state.queries.push(this.filters);
  }

  eq(column: string, value: unknown): this {
    this.filters.push({ column, value, kind: "eq" });
    return this;
  }

  is(column: string, value: unknown): this {
    this.filters.push({ column, value, kind: "is" });
    return this;
  }

  in(column: string, values: readonly unknown[]): this {
    this.filters.push({ column, value: [...values], kind: "in" });
    return this;
  }

  contains(column: string, value: unknown): this {
    this.filters.push({ column, value, kind: "contains" });
    return this;
  }

  order(): this {
    return this;
  }

  limit(): this {
    return this;
  }

  matchingRows(): DbRecord[] {
    return this.state.rows.filter((row) => this.filters.every((filter) => {
      const metadataKey = filter.column.match(/^metadata->>(.+)$/u)?.[1];
      const metadata = row.metadata && typeof row.metadata === "object" && !Array.isArray(row.metadata)
        ? row.metadata as Record<string, unknown>
        : undefined;
      const cell = metadataKey ? metadata?.[metadataKey] ?? null : row[filter.column] ?? null;
      if (filter.kind === "in") return (filter.value as unknown[]).includes(cell);
      if (filter.kind === "is") return cell === filter.value;
      if (filter.kind === "contains") {
        if (!cell || typeof cell !== "object" || Array.isArray(cell) ||
            !filter.value || typeof filter.value !== "object" || Array.isArray(filter.value)) return false;
        return Object.entries(filter.value as Record<string, unknown>).every(([key, value]) =>
          (cell as Record<string, unknown>)[key] === value
        );
      }
      return cell === filter.value;
    }));
  }
}

function receiptRow(overrides: Partial<DbRecord> = {}): DbRecord {
  return {
    id: HOME_RECEIPT,
    workspace_id: HOME_WS,
    project_id: HOME_PROJECT,
    actor_id: HOME_ACTOR,
    session_id: null,
    tool_name: "hub_append_worklog",
    risk: "write",
    input_hash: "hash_in",
    output_hash: "hash_out",
    approval_id: null,
    status: "executed",
    idempotency_key: null,
    request_hash: null,
    sequence: 1,
    started_at: NOW,
    completed_at: NOW,
    previous_receipt_hash: null,
    receipt_hash: "hash_receipt",
    safe_summary: null,
    metadata: {},
    ...overrides
  };
}

function fakeContext(state: FakeState, seed: {
  dataset?: HubDataset;
  aliases?: Map<string, string>;
  persisted?: Set<string>;
} = {}): SupabaseStoreContext {
  const aliases = seed.aliases ?? new Map<string, string>();
  return {
    dataset: seed.dataset ?? createDemoDataset(),
    idAliases: aliases,
    persistedReceiptIds: seed.persisted ?? new Set<string>(),
    receiptWriteSequences: new Map<string, number>(),
    resolveAlias: (value: string) => aliases.get(value) ?? value,
    selectRows: async (
      _table: string,
      _columns: string,
      build: (query: FakeReceiptQuery) => FakeReceiptQuery
    ) => build(new FakeReceiptQuery(state)).matchingRows(),
    recordStoreWrite: () => {}
  } as unknown as SupabaseStoreContext;
}

function emptyDataset(): HubDataset {
  const dataset = createDemoDataset();
  dataset.receipts = [];
  return dataset;
}

describe("ensureScopedReceiptLoadedById", () => {
  it("resolves a receipt inside the caller's scope", async () => {
    const state: FakeState = { rows: [receiptRow()], queries: [] };
    const ctx = fakeContext(state, { dataset: emptyDataset() });

    const receipt = await ensureScopedReceiptLoadedById(ctx, {
      workspaceId: HOME_WS,
      projectId: HOME_PROJECT,
      actorId: HOME_ACTOR,
      receiptId: HOME_RECEIPT
    });

    expect(receipt?.id).toBe(HOME_RECEIPT);
    expect(receipt?.status).toBe("executed");
    expect(ctx.dataset.receipts.map((item) => item.id)).toEqual([HOME_RECEIPT]);
  });

  it("carries workspace, actor and project predicates into the durable query", async () => {
    const state: FakeState = { rows: [receiptRow()], queries: [] };
    const ctx = fakeContext(state, { dataset: emptyDataset() });

    await ensureScopedReceiptLoadedById(ctx, {
      workspaceId: HOME_WS,
      projectId: HOME_PROJECT,
      actorId: HOME_ACTOR,
      receiptId: HOME_RECEIPT
    });

    expect(state.queries).toHaveLength(1);
    expect(state.queries[0]).toEqual(expect.arrayContaining([
      { column: "id", value: HOME_RECEIPT, kind: "eq" },
      { column: "workspace_id", value: HOME_WS, kind: "eq" },
      { column: "actor_id", value: HOME_ACTOR, kind: "eq" },
      { column: "project_id", value: HOME_PROJECT, kind: "eq" }
    ]));
  });

  it("pins project_id IS NULL for a workspace-global caller instead of dropping the predicate", async () => {
    const state: FakeState = { rows: [receiptRow({ project_id: null })], queries: [] };
    const ctx = fakeContext(state, { dataset: emptyDataset() });

    const receipt = await ensureScopedReceiptLoadedById(ctx, {
      workspaceId: HOME_WS,
      actorId: HOME_ACTOR,
      receiptId: HOME_RECEIPT
    });

    expect(receipt?.id).toBe(HOME_RECEIPT);
    expect(state.queries[0]).toEqual(expect.arrayContaining([
      { column: "project_id", value: null, kind: "is" }
    ]));
  });

  it("returns undefined for a foreign-workspace receipt and caches no foreign row", async () => {
    const state: FakeState = {
      rows: [receiptRow({
        id: FOREIGN_RECEIPT,
        workspace_id: FOREIGN_WS,
        project_id: null,
        actor_id: FOREIGN_ACTOR
      })],
      queries: []
    };
    const ctx = fakeContext(state, { dataset: emptyDataset() });

    const receipt = await ensureScopedReceiptLoadedById(ctx, {
      workspaceId: HOME_WS,
      projectId: HOME_PROJECT,
      actorId: HOME_ACTOR,
      receiptId: FOREIGN_RECEIPT
    });

    // Indistinguishable from absent — no throw, no row, nothing to read an existence oracle off.
    expect(receipt).toBeUndefined();
    expect(ctx.dataset.receipts).toHaveLength(0);
    const absent = await ensureScopedReceiptLoadedById(ctx, {
      workspaceId: HOME_WS,
      projectId: HOME_PROJECT,
      actorId: HOME_ACTOR,
      receiptId: "99999999-9999-4999-8999-999999999999"
    });
    expect(absent).toBe(receipt);
  });

  it("still leaks a foreign row through the UNSCOPED bulk loader — which is why the scoped entry point exists", async () => {
    const foreign = receiptRow({
      id: FOREIGN_RECEIPT,
      workspace_id: FOREIGN_WS,
      project_id: null,
      actor_id: FOREIGN_ACTOR
    });
    const state: FakeState = { rows: [foreign], queries: [] };
    const ctx = fakeContext(state, { dataset: emptyDataset() });

    const loaded = await ensureReceiptsLoaded(ctx, [FOREIGN_RECEIPT]);

    expect(loaded.map((item) => item.workspaceId)).toEqual([FOREIGN_WS]);
    expect(ctx.dataset.receipts).toHaveLength(1);
  });

  it("rejects a non-uuid receipt id before it reaches the ledger", async () => {
    const state: FakeState = { rows: [receiptRow()], queries: [] };
    const ctx = fakeContext(state, { dataset: emptyDataset() });

    const receipt = await ensureScopedReceiptLoadedById(ctx, {
      workspaceId: HOME_WS,
      projectId: HOME_PROJECT,
      actorId: HOME_ACTOR,
      receiptId: "not-a-uuid"
    });

    expect(receipt).toBeUndefined();
    expect(state.queries).toHaveLength(0);
  });

  it("refuses a cached receipt this process has no durable proof of", async () => {
    const dataset = emptyDataset();
    dataset.receipts.push({
      id: HOME_RECEIPT,
      workspaceId: HOME_WS,
      projectId: HOME_PROJECT,
      actorId: HOME_ACTOR,
      toolName: "hub_append_worklog",
      riskLevel: "write",
      inputHash: "hash_in",
      status: "executed",
      startedAt: NOW
    } as ToolCallReceipt);
    // No durable rows: the append mutated the dataset and its insert is still only enqueued.
    const state: FakeState = { rows: [], queries: [] };
    const ctx = fakeContext(state, { dataset });

    const receipt = await ensureScopedReceiptLoadedById(ctx, {
      workspaceId: HOME_WS,
      projectId: HOME_PROJECT,
      actorId: HOME_ACTOR,
      receiptId: HOME_RECEIPT
    });

    expect(receipt).toBeUndefined();
    // ...and it did NOT short-circuit on the cache: the durable query really fired.
    expect(state.queries).toHaveLength(1);
  });

  it("serves a durably proven cached receipt without a second query", async () => {
    const dataset = emptyDataset();
    dataset.receipts.push({
      id: HOME_RECEIPT,
      workspaceId: HOME_WS,
      projectId: HOME_PROJECT,
      actorId: HOME_ACTOR,
      toolName: "hub_append_worklog",
      riskLevel: "write",
      inputHash: "hash_in",
      status: "executed",
      startedAt: NOW
    } as ToolCallReceipt);
    const state: FakeState = { rows: [receiptRow()], queries: [] };
    const ctx = fakeContext(state, { dataset, persisted: new Set([HOME_RECEIPT]) });

    const receipt = await ensureScopedReceiptLoadedById(ctx, {
      workspaceId: HOME_WS,
      projectId: HOME_PROJECT,
      actorId: HOME_ACTOR,
      receiptId: HOME_RECEIPT
    });

    expect(receipt?.id).toBe(HOME_RECEIPT);
    expect(state.queries).toHaveLength(0);
  });

  // Cross-lane interaction with q1 (8bb05cd87 / f51ba9ed6): a receipt held under its PRE-INSERT id
  // is aliased to the durable id. A reconciliation key minted before the alias landed must still
  // resolve — answering `unknown` for an append that DID commit is a wrong verdict, not a safe one.
  it("resolves a receipt held under its pre-alias id from the durable id", async () => {
    const dataset = emptyDataset();
    dataset.receipts.push({
      id: PRE_ALIAS_RECEIPT,
      workspaceId: HOME_WS,
      projectId: HOME_PROJECT,
      actorId: HOME_ACTOR,
      toolName: "hub_append_worklog",
      riskLevel: "write",
      inputHash: "hash_in",
      status: "executed",
      startedAt: NOW
    } as ToolCallReceipt);
    const state: FakeState = { rows: [], queries: [] };
    const ctx = fakeContext(state, {
      dataset,
      aliases: new Map([[PRE_ALIAS_RECEIPT, HOME_RECEIPT]]),
      persisted: new Set([HOME_RECEIPT])
    });

    const byDurableId = await ensureScopedReceiptLoadedById(ctx, {
      workspaceId: HOME_WS,
      projectId: HOME_PROJECT,
      actorId: HOME_ACTOR,
      receiptId: HOME_RECEIPT
    });
    const byPreAliasId = await ensureScopedReceiptLoadedById(ctx, {
      workspaceId: HOME_WS,
      projectId: HOME_PROJECT,
      actorId: HOME_ACTOR,
      receiptId: PRE_ALIAS_RECEIPT
    });

    expect(byDurableId?.id).toBe(PRE_ALIAS_RECEIPT);
    expect(byPreAliasId).toBe(byDurableId);
    expect(state.queries).toHaveLength(0);
  });

  it("mergeLoadedReceipt dedupes a durable row against the cached pre-alias id", async () => {
    const dataset = emptyDataset();
    const cached = {
      id: PRE_ALIAS_RECEIPT,
      workspaceId: HOME_WS,
      projectId: HOME_PROJECT,
      actorId: HOME_ACTOR,
      toolName: "hub_append_worklog",
      riskLevel: "write",
      inputHash: "hash_in",
      outputHash: "hash_out",
      status: "executed",
      startedAt: NOW,
      completedAt: NOW,
      metadata: {}
    } as ToolCallReceipt;
    dataset.receipts.push(cached);
    const state: FakeState = { rows: [receiptRow({ id: HOME_RECEIPT })], queries: [] };
    const ctx = fakeContext(state, {
      dataset,
      aliases: new Map([[PRE_ALIAS_RECEIPT, HOME_RECEIPT]])
      // Deliberately no persisted-id proof: force the durable point read through
      // mergeLoadedReceipt instead of taking the cache short-circuit above it.
    });

    const loaded = await ensureScopedReceiptLoadedById(ctx, {
      workspaceId: HOME_WS,
      projectId: HOME_PROJECT,
      actorId: HOME_ACTOR,
      receiptId: HOME_RECEIPT
    });

    expect(state.queries).toHaveLength(1);
    expect(loaded).toBe(cached);
    expect(ctx.dataset.receipts).toEqual([cached]);
    expect(cached).toMatchObject({ id: HOME_RECEIPT, receiptHash: "hash_receipt", sequence: 1 });
    expect(ctx.persistedReceiptIds).toContain(HOME_RECEIPT);
  });

  it("rejects a same-id cached final receipt whose content conflicts with the durable row", async () => {
    const dataset = emptyDataset();
    dataset.receipts.push({
      id: HOME_RECEIPT,
      workspaceId: HOME_WS,
      projectId: HOME_PROJECT,
      actorId: HOME_ACTOR,
      toolName: "hub.reconcile_tool_catalog",
      riskLevel: "write",
      inputHash: "hash_in",
      outputHash: "cached-conflict",
      status: "executed",
      startedAt: NOW,
      completedAt: NOW,
      metadata: { operation: "tool_catalog_reconcile", phase: "final" }
    } as ToolCallReceipt);
    const state: FakeState = { rows: [receiptRow({
      tool_name: "hub.reconcile_tool_catalog",
      metadata: { operation: "tool_catalog_reconcile", phase: "final" }
    })], queries: [] };
    const ctx = fakeContext(state, { dataset });

    await expect(ensureScopedReceiptLoadedById(ctx, {
      workspaceId: HOME_WS,
      projectId: HOME_PROJECT,
      actorId: HOME_ACTOR,
      receiptId: HOME_RECEIPT
    })).rejects.toThrow(/durable receipt .* conflicts with cached receipt content/u);
    expect(ctx.persistedReceiptIds).not.toContain(HOME_RECEIPT);
  });
});

describe("ensureToolCatalogReconcileAttemptsLoadedByHash", () => {
  it.each([NaN, Infinity, -Infinity, 0, 33, 1.5])("rejects invalid recovery limit %s before querying", async (limit) => {
    const state: FakeState = { rows: [], queries: [] };
    const ctx = fakeContext(state, { dataset: emptyDataset() });
    await expect(ensureToolCatalogReconcileAttemptsLoadedByHash(ctx, {
      workspaceId: HOME_WS, projectId: HOME_PROJECT, actorId: HOME_ACTOR,
      hashField: "planHash", hash: "review-test-plan-hash", limit
    })).rejects.toThrow("Scoped receipt recovery limit must be an integer between 1 and 32.");
    expect(state.queries).toEqual([]);
  });

  it.each(["planHash", "postPlanHash"] as const)(
    "finds an old recovery receipt beyond 2000 newer rows with the indexed %s predicate",
    async (hashField) => {
      const hash = `${hashField}-target`;
      const recoveryMetadata = {
        operation: "tool_catalog_reconcile",
        phase: "attempt",
        [hashField]: hash,
        recoveryVersion: 1,
      };
      const oldRecovery = receiptRow({
        tool_name: "hub.reconcile_tool_catalog",
        status: "planned",
        metadata: recoveryMetadata,
        started_at: "2026-08-01T00:00:00.000Z"
      });
      const newer = Array.from({ length: 2_001 }, (_, index) => receiptRow({
        id: `newer-${index}`,
        tool_name: "hub.reconcile_tool_catalog",
        status: "planned",
        metadata: { ...recoveryMetadata, [hashField]: `unrelated-${index}` },
        started_at: "2026-08-30T00:00:00.000Z"
      }));
      const foreign = receiptRow({
        id: FOREIGN_RECEIPT,
        workspace_id: FOREIGN_WS,
        actor_id: FOREIGN_ACTOR,
        tool_name: "hub.reconcile_tool_catalog",
        status: "planned",
        metadata: recoveryMetadata
      });
      const state: FakeState = { rows: [...newer, foreign, oldRecovery], queries: [] };
      const ctx = fakeContext(state, { dataset: emptyDataset() });

      const receipts = await ensureToolCatalogReconcileAttemptsLoadedByHash(ctx, {
        workspaceId: HOME_WS,
        projectId: HOME_PROJECT,
        actorId: HOME_ACTOR,
        hashField,
        hash,
        limit: 4
      });

      expect(receipts.map((receipt) => receipt.id)).toEqual([HOME_RECEIPT]);
      expect(ctx.dataset.receipts.map((receipt) => receipt.id)).toEqual([HOME_RECEIPT]);
      expect(state.queries).toHaveLength(1);
      expect(state.queries[0]).toEqual(expect.arrayContaining([
        { column: "workspace_id", value: HOME_WS, kind: "eq" },
        { column: "project_id", value: HOME_PROJECT, kind: "eq" },
        { column: "actor_id", value: HOME_ACTOR, kind: "eq" },
        { column: "tool_name", value: "hub.reconcile_tool_catalog", kind: "eq" },
        { column: "status", value: "planned", kind: "eq" },
        { column: "metadata->>operation", value: "tool_catalog_reconcile", kind: "eq" },
        { column: "metadata->>phase", value: "attempt", kind: "eq" },
        { column: `metadata->>${hashField}`, value: hash, kind: "eq" }
      ]));
      expect(state.queries[0]?.some((filter) => filter.kind === "contains")).toBe(false);
    }
  );

  it("rejects a same-id cached attempt whose metadata conflicts with the durable row", async () => {
    const queryMetadata = {
      operation: "tool_catalog_reconcile",
      phase: "attempt",
      planHash: "reviewed-plan-hash"
    };
    const dataset = emptyDataset();
    dataset.receipts.push({
      id: HOME_RECEIPT,
      workspaceId: HOME_WS,
      projectId: HOME_PROJECT,
      actorId: HOME_ACTOR,
      toolName: "hub.reconcile_tool_catalog",
      riskLevel: "write",
      inputHash: "hash_in",
      status: "planned",
      startedAt: NOW,
      metadata: { ...queryMetadata, recoveryVersion: 2 }
    } as ToolCallReceipt);
    const state: FakeState = { rows: [receiptRow({
      tool_name: "hub.reconcile_tool_catalog",
      output_hash: null,
      status: "planned",
      completed_at: null,
      metadata: { ...queryMetadata, recoveryVersion: 1 }
    })], queries: [] };
    const ctx = fakeContext(state, { dataset });

    await expect(ensureToolCatalogReconcileAttemptsLoadedByHash(ctx, {
      workspaceId: HOME_WS,
      projectId: HOME_PROJECT,
      actorId: HOME_ACTOR,
      hashField: "planHash",
      hash: queryMetadata.planHash,
      limit: 4
    })).rejects.toThrow(/durable receipt .* conflicts with cached receipt content/u);
    expect(ctx.persistedReceiptIds).not.toContain(HOME_RECEIPT);
  });

  it("rejects an empty hash before issuing a durable query", async () => {
    const state: FakeState = { rows: [], queries: [] };
    const ctx = fakeContext(state, { dataset: emptyDataset() });

    await expect(ensureToolCatalogReconcileAttemptsLoadedByHash(ctx, {
      workspaceId: HOME_WS,
      projectId: HOME_PROJECT,
      actorId: HOME_ACTOR,
      hashField: "planHash",
      hash: "   "
    })).rejects.toThrow(/requires a non-empty plan hash/u);
    expect(state.queries).toEqual([]);
  });

  it("rejects an unindexed runtime hash field before issuing a durable query", async () => {
    const state: FakeState = { rows: [], queries: [] };
    const ctx = fakeContext(state, { dataset: emptyDataset() });

    await expect(ensureToolCatalogReconcileAttemptsLoadedByHash(ctx, {
      workspaceId: HOME_WS,
      projectId: HOME_PROJECT,
      actorId: HOME_ACTOR,
      hashField: "arbitrary" as "planHash",
      hash: "attacker-controlled-hash"
    })).rejects.toThrow(/requires the indexed planHash or postPlanHash field/u);
    expect(state.queries).toEqual([]);
  });
});
