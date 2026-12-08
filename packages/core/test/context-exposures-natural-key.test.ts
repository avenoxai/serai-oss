import type { SupabaseClient } from "@supabase/supabase-js";
import { describe, expect, it } from "vitest";

import {
  appendContextExposuresToDataset,
  type ContextExposureRecord
} from "../src/context/exposure.js";
import { createEmptyDataset } from "../src/store.js";
import type { SupabaseStoreContext } from "../src/supabase/context.js";
import {
  persistContextExposureBatch,
  persistContextExposurePatchBatch
} from "../src/supabase/repositories/context-exposures.js";
import { deterministicUuid } from "../src/supabase/row-mappers.js";

const NOW = "2026-08-12T12:00:00.000Z";

function exposure(overrides: Partial<ContextExposureRecord> = {}): ContextExposureRecord {
  return {
    id: "exposure-first",
    workspaceId: "workspace-a",
    projectId: "project-a",
    retrievalReceiptId: "receipt-a",
    itemRef: { sourceKind: "memories", sourceId: "memory-a" },
    rank: 1,
    score: 0.9,
    selected: true,
    rendered: false,
    recordedAt: NOW,
    ...overrides
  };
}

describe("context exposure receipt-item natural key", () => {
  it("deduplicates appends with rendered, selected, rank, then first-occurrence precedence", () => {
    const dataset = createEmptyDataset();
    const records = [
      exposure({ id: "render-unrendered", itemRef: { sourceKind: "memories", sourceId: "render" }, rank: 1 }),
      exposure({ id: "render-rendered", itemRef: { sourceKind: "memories", sourceId: "render" }, rank: 9, rendered: true }),
      exposure({ id: "select-unselected", itemRef: { sourceKind: "memories", sourceId: "select" }, rank: 1, selected: false }),
      exposure({ id: "select-selected", itemRef: { sourceKind: "memories", sourceId: "select" }, rank: 9 }),
      exposure({ id: "rank-worse", itemRef: { sourceKind: "memories", sourceId: "rank" }, rank: 8 }),
      exposure({ id: "rank-better", itemRef: { sourceKind: "memories", sourceId: "rank" }, rank: 2 }),
      exposure({ id: "first", itemRef: { sourceKind: "memories", sourceId: "first" }, rank: 3, score: 0.7 }),
      exposure({ id: "later", itemRef: { sourceKind: "memories", sourceId: "first" }, rank: 3, score: 0.99 })
    ];

    const saved = appendContextExposuresToDataset(dataset, records);

    expect(saved.map((record) => record.id)).toEqual([
      "render-rendered",
      "select-selected",
      "rank-better",
      "first"
    ]);
    expect(dataset.contextExposures).toEqual(saved);
  });

  it("deduplicates canonical rows before the Supabase batch upsert", async () => {
    const persistedBatches: Array<Array<Record<string, unknown>>> = [];
    const client = {
      from: (table: string) => ({
        upsert: async (rows: Array<Record<string, unknown>>, options: { onConflict?: string }) => {
          expect(table).toBe("context_exposures");
          const keys = rows
            .filter((row) => row.retrieval_receipt_id !== null)
            .map((row) => JSON.stringify([
              row.workspace_id,
              row.retrieval_receipt_id,
              row.source_kind,
              row.source_id
            ]));
          if (new Set(keys).size !== keys.length) {
            return {
              error: {
                message: "duplicate key value violates unique constraint context_exposures_receipt_item_unique_idx"
              }
            };
          }
          expect(options).toEqual({ onConflict: "id", ignoreDuplicates: true });
          persistedBatches.push(structuredClone(rows));
          return { error: null };
        }
      })
    } as unknown as SupabaseClient;
    const ctx = {
      client,
      resolveScope: async () => ({
        workspaceId: "11111111-1111-4111-8111-111111111111",
        projectId: "22222222-2222-4222-8222-222222222222",
        ownerId: "33333333-3333-4333-8333-333333333333"
      }),
      recordStoreWrite: () => undefined
    } as unknown as SupabaseStoreContext;

    await expect(persistContextExposureBatch(ctx, [
      exposure({ id: "writer-unrendered", workspaceId: "workspace-alias-a", rank: 1 }),
      exposure({ id: "writer-rendered", workspaceId: "workspace-alias-b", rank: 7, rendered: true })
    ])).resolves.toBeUndefined();

    expect(persistedBatches).toHaveLength(1);
    expect(persistedBatches[0]).toEqual([
      expect.objectContaining({
        source_id: "memory-a",
        rank: 7,
        rendered: true
      })
    ]);
  });

  it("converges cross-batch duplicates onto one deterministic id without rewriting first-writer evidence", async () => {
    const persistedBatches: Array<Array<Record<string, unknown>>> = [];
    const optionsSeen: unknown[] = [];
    const client = {
      from: () => ({
        upsert: async (rows: Array<Record<string, unknown>>, options: unknown) => {
          persistedBatches.push(structuredClone(rows));
          optionsSeen.push(options);
          return { error: null };
        }
      })
    } as unknown as SupabaseClient;
    const ctx = {
      client,
      resolveScope: async () => ({
        workspaceId: "11111111-1111-4111-8111-111111111111",
        projectId: "22222222-2222-4222-8222-222222222222",
        ownerId: "33333333-3333-4333-8333-333333333333"
      }),
      recordStoreWrite: () => undefined
    } as unknown as SupabaseStoreContext;

    await persistContextExposureBatch(ctx, [
      exposure({ id: "producer-a-record" })
    ]);
    await persistContextExposureBatch(ctx, [
      exposure({ id: "producer-b-record", rank: 4, rendered: true })
    ]);

    expect(persistedBatches).toHaveLength(2);
    const [firstRow] = persistedBatches[0]!;
    const [secondRow] = persistedBatches[1]!;
    expect(firstRow!.id).toBeDefined();
    expect(secondRow!.id).toBe(firstRow!.id);
    expect(optionsSeen.slice(0, 2)).toEqual([
      { onConflict: "id", ignoreDuplicates: true },
      { onConflict: "id", ignoreDuplicates: true }
    ]);

    const noReceiptBatchA = [exposure({ id: "no-receipt-a", retrievalReceiptId: undefined })];
    const noReceiptBatchB = [exposure({ id: "no-receipt-b", retrievalReceiptId: undefined })];
    await persistContextExposureBatch(ctx, noReceiptBatchA);
    await persistContextExposureBatch(ctx, noReceiptBatchB);
    const [noReceiptRowA] = persistedBatches[2]!;
    const [noReceiptRowB] = persistedBatches[3]!;
    expect(noReceiptRowA!.id).not.toBe(noReceiptRowB!.id);
  });

  it("patches only the mutable rendered/outcome columns accepted by the database trigger", async () => {
    const updates: Array<{ values: Record<string, unknown>; filters: Array<[string, unknown]> }> = [];
    const client = {
      from: () => ({
        update: (values: Record<string, unknown>) => {
          const filters: Array<[string, unknown]> = [];
          const query = {
            eq(field: string, value: unknown) {
              filters.push([field, value]);
              return query;
            },
            async select() {
              updates.push({ values, filters });
              return { data: [{ id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" }], error: null };
            }
          };
          return query;
        }
      })
    } as unknown as SupabaseClient;
    const ctx = {
      client,
      resolveScope: async () => ({
        workspaceId: "11111111-1111-4111-8111-111111111111",
        projectId: "22222222-2222-4222-8222-222222222222",
        ownerId: "33333333-3333-4333-8333-333333333333"
      }),
      recordStoreWrite: () => undefined
    } as unknown as SupabaseStoreContext;

    await persistContextExposurePatchBatch(ctx, [exposure({ rank: 4, rendered: true, outcome: "helped" })]);

    expect(updates).toHaveLength(1);
    expect(updates[0]).toEqual({
      values: { rendered: true, outcome: "helped" },
      filters: [
        ["workspace_id", expect.any(String)],
        ["retrieval_receipt_id", expect.any(String)],
        ["source_kind", "memories"],
        ["source_id", "memory-a"]
      ]
    });

    updates.length = 0;
    await persistContextExposurePatchBatch(ctx, [exposure({ rendered: true })]);
    expect(updates[0]?.values).toEqual({ rendered: true });
  });

  it("patches a pre-deterministic-id row through its receipt-item natural key", async () => {
    const workspaceId = "11111111-1111-4111-8111-111111111111";
    const projectId = "22222222-2222-4222-8222-222222222222";
    const durableReceiptId = deterministicUuid("retrieval-receipt:receipt-a");
    const legacyRow: Record<string, unknown> = {
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      workspace_id: workspaceId,
      retrieval_receipt_id: durableReceiptId,
      source_kind: "memories",
      source_id: "memory-a",
      rendered: false,
      outcome: null
    };
    const filters: Array<[string, unknown]> = [];
    const execute = async () => {
      const matches = filters.every(([field, value]) => legacyRow[field] === value);
      if (matches) Object.assign(legacyRow, { rendered: true, outcome: "helped" });
      return { data: matches ? [{ id: legacyRow.id }] : [], error: null };
    };
    const query = {
      eq(field: string, value: unknown) {
        filters.push([field, value]);
        return query;
      },
      select: execute
    };
    const client = {
      from: () => ({
        update: () => query
      })
    } as unknown as SupabaseClient;
    const ctx = {
      client,
      resolveScope: async () => ({ workspaceId, projectId, ownerId: "33333333-3333-4333-8333-333333333333" }),
      recordStoreWrite: () => undefined
    } as unknown as SupabaseStoreContext;

    await persistContextExposurePatchBatch(ctx, [exposure({
      id: String(legacyRow.id),
      rendered: true,
      outcome: "helped"
    })]);

    expect(filters).toEqual([
      ["workspace_id", workspaceId],
      ["retrieval_receipt_id", durableReceiptId],
      ["source_kind", "memories"],
      ["source_id", "memory-a"]
    ]);
    expect(legacyRow).toMatchObject({ rendered: true, outcome: "helped" });
  });

  it("fails loudly when a context exposure patch matches no durable row", async () => {
    const query = {
      eq() {
        return query;
      },
      async select() {
        return { data: [], error: null };
      }
    };
    const ctx = {
      client: { from: () => ({ update: () => query }) } as unknown as SupabaseClient,
      resolveScope: async () => ({
        workspaceId: "11111111-1111-4111-8111-111111111111",
        projectId: "22222222-2222-4222-8222-222222222222",
        ownerId: "33333333-3333-4333-8333-333333333333"
      }),
      recordStoreWrite: () => undefined
    } as unknown as SupabaseStoreContext;

    await expect(persistContextExposurePatchBatch(ctx, [exposure({ rendered: true })]))
      .rejects.toThrow("context_exposures patch update affected 0 rows; expected exactly 1");
  });
});
