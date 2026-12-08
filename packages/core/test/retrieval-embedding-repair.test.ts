import { afterEach, describe, expect, it, vi } from "vitest";

import { DEFAULT_EMBEDDING_DIMENSIONS, DeterministicEmbeddingProvider, type EmbeddingProvider } from "../src/embedding.js";
import { createDemoDataset } from "../src/fixtures.js";
import { InMemoryHubStore } from "../src/store/in-memory.js";
import { DEFAULT_TUNING, type HubTuning } from "../src/tuning/index.js";
import { buildRetrievalEmbeddingBackfillCandidates } from "../src/supabase/embedding-backfill.js";
import {
  maintainRetrievalEmbeddingTable,
  opportunisticRetrievalRepairLimit,
  RETRIEVAL_EMBEDDING_PRESENT,
  retrievalEmbeddingNeedsVector,
  type RetrievalEmbeddingCandidate
} from "../src/supabase/retrieval-embeddings.js";
import {
  maintainRetrievalEmbeddingTable as maintainRuntimeRetrievalEmbeddingTable
} from "../src/supabase/retrieval-runtime.js";

class FakeEmbeddingClient {
  readonly rows = new Map<string, Record<string, unknown>>();
  readonly upsertCalls: Array<{
    rows: Record<string, unknown>[];
    options: { onConflict?: string } | undefined;
  }> = [];
  readonly selectCalls: string[] = [];
  readonly presenceFilters: string[] = [];

  from(_table: string) {
    const self = this;
    return {
      select(fields: string) {
        self.selectCalls.push(fields);
        const filters: Array<(row: Record<string, unknown>) => boolean> = [];
        let start = 0;
        let end = Number.POSITIVE_INFINITY;
        const query = {
          eq(key: string, value: unknown) {
            filters.push((row) => row[key] === value);
            return query;
          },
          // Postgres semantics: an absent column value is NULL.
          is(key: string, value: unknown) {
            if (key === "embedding") self.presenceFilters.push("embedding=is.null");
            filters.push((row) => (value === null ? row[key] == null : row[key] === value));
            return query;
          },
          not(key: string, operator: string, value: unknown) {
            if (operator !== "is" || value !== null) throw new Error(`fake supports only not.is.null, got not.${operator}`);
            if (key === "embedding") self.presenceFilters.push("embedding=not.is.null");
            filters.push((row) => row[key] != null);
            return query;
          },
          in(key: string, values: unknown[]) {
            filters.push((row) => values.includes(row[key]));
            return query;
          },
          order() { return query; },
          range(from: number, to: number) {
            start = from;
            end = to;
            return query;
          },
          then(resolve: (value: unknown) => unknown) {
            const data = [...self.rows.values()]
              .filter((row) => filters.every((filter) => filter(row)))
              .slice(start, end + 1);
            return Promise.resolve(resolve({ data, error: null }));
          }
        };
        return query;
      },
      delete() {
        return {
          async in(_key: string, ids: string[]) {
            for (const id of ids) self.rows.delete(id);
            return { error: null };
          }
        };
      },
      async upsert(rows: Record<string, unknown>[], options?: { onConflict?: string }) {
        self.upsertCalls.push({ rows: rows.map((row) => ({ ...row })), options });
        for (const row of rows) self.rows.set(String(row.id), { ...self.rows.get(String(row.id)), ...row });
        return { error: null };
      }
    };
  }
}

function selectedColumns(fields: string): string[] {
  return fields.split(",").map((field) => field.trim());
}

function candidate(id: string): RetrievalEmbeddingCandidate {
  return {
    id,
    embeddingInputHash: `hash-${id}`,
    embeddingRequest: { text: id, task: "retrieval_document", dimensions: DEFAULT_EMBEDDING_DIMENSIONS },
    rowBase: {
      workspace_id: "ws_demo",
      project_id: "proj_serai",
      source_id: id,
      source_metadata: { retrievalRecordId: id, embeddingInputHash: `hash-${id}` },
      embedding_token_count: 1
    }
  };
}

function malformedVectorProvider(value: unknown): EmbeddingProvider {
  return {
    name: "malformed-vector-test",
    defaultModel: "malformed-vector-model",
    async embed() {
      const vector = Array(DEFAULT_EMBEDDING_DIMENSIONS).fill(0) as unknown[];
      vector[0] = value;
      return {
        vector: vector as number[],
        model: "malformed-vector-model",
        dimensions: DEFAULT_EMBEDDING_DIMENSIONS
      };
    }
  };
}

function seedStaleRow(client: FakeEmbeddingClient, item: RetrievalEmbeddingCandidate): Record<string, unknown> {
  const row = {
    id: item.id,
    ...item.rowBase,
    source_metadata: { retrievalRecordId: item.id, embeddingInputHash: "old-hash" },
    embedding: "[0.25,0.5]",
    embedding_model: "old-model",
    embedding_dimensions: 2
  };
  client.rows.set(item.id, row);
  return structuredClone(row);
}

afterEach(() => vi.useRealTimers());

describe("retrieval embedding repair", () => {
  it("honors retrieval.opportunisticRepairLimit from resolved tuning", async () => {
    const tuning: HubTuning = {
      tuningVersion: `${DEFAULT_TUNING.tuningVersion}+test.repair-limit`,
      knobs: {
        ...DEFAULT_TUNING.knobs,
        "retrieval.opportunisticRepairLimit": {
          ...DEFAULT_TUNING.knobs["retrieval.opportunisticRepairLimit"]!,
          value: 1
        }
      }
    };
    const limit = opportunisticRetrievalRepairLimit(tuning);
    const outcome = await maintainRetrievalEmbeddingTable(
      new FakeEmbeddingClient(),
      new DeterministicEmbeddingProvider(DEFAULT_EMBEDDING_DIMENSIONS),
      "embedding_memories",
      [candidate("one"), candidate("two"), candidate("three")],
      { scopes: [{ workspaceId: "ws_demo", projectId: "proj_serai" }], repairLimit: limit }
    );

    expect(limit).toBe(1);
    expect(outcome).toMatchObject({ embedded: 1, deferred: 2 });
  });

  it("deletes an invalidated fact embedding and preserves a valid fact", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-18T12:00:00.000Z"));
    const dataset = createDemoDataset();
    const base = dataset.facts[0]!;
    dataset.facts.push(
      { ...base, id: "fact_gc_valid", entityId: "gc-valid", value: "still true", validAt: "2026-05-17T12:00:00.000Z", invalidAt: undefined },
      { ...base, id: "fact_gc_invalid", entityId: "gc-invalid", value: "expired", validAt: "2026-05-17T12:00:00.000Z", invalidAt: undefined }
    );
    const store = new InMemoryHubStore(dataset);
    const provider = new DeterministicEmbeddingProvider(DEFAULT_EMBEDDING_DIMENSIONS);
    const before = buildRetrievalEmbeddingBackfillCandidates({
      store,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      provider,
      now: new Date()
    }).get("embedding_memories")!;
    const valid = before.find((item) => item.rowBase.source_metadata && (item.rowBase.source_metadata as Record<string, unknown>).originalSourceId === "fact_gc_valid")!;
    const invalid = before.find((item) => item.rowBase.source_metadata && (item.rowBase.source_metadata as Record<string, unknown>).originalSourceId === "fact_gc_invalid")!;
    const client = new FakeEmbeddingClient();
    for (const item of [valid, invalid]) {
      client.rows.set(item.id, {
        id: item.id,
        ...item.rowBase,
        embedding_model: provider.defaultModel,
        embedding_dimensions: DEFAULT_EMBEDDING_DIMENSIONS
      });
    }
    const snapshot = store.snapshot();
    snapshot.facts.find((fact) => fact.id === "fact_gc_invalid")!.invalidAt = "2026-05-18T11:59:59.000Z";
    const currentStore = new InMemoryHubStore(snapshot);
    const current = buildRetrievalEmbeddingBackfillCandidates({
      store: currentStore,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      provider,
      now: new Date()
    }).get("embedding_memories")!;

    const outcome = await maintainRetrievalEmbeddingTable(client, provider, "embedding_memories", current, {
      scopes: [{ workspaceId: "ws_demo" }, { workspaceId: "ws_demo", projectId: "proj_serai" }],
      repairLimit: 50,
      authoritativeSource: true
    });

    expect(outcome.deleted).toBe(1);
    expect(client.rows.has(invalid.id)).toBe(false);
    expect(client.rows.has(valid.id)).toBe(true);
  });

  it("preserves scoped rows omitted from a non-authoritative candidate view", async () => {
    const provider = new DeterministicEmbeddingProvider(DEFAULT_EMBEDDING_DIMENSIONS);
    const client = new FakeEmbeddingClient();
    const visible = candidate("visible-to-viewer");
    const privateRow = candidate("private-from-viewer");
    for (const item of [visible, privateRow]) {
      client.rows.set(item.id, {
        id: item.id,
        ...item.rowBase,
        embedding_model: provider.defaultModel,
        embedding_dimensions: DEFAULT_EMBEDDING_DIMENSIONS
      });
    }

    const outcome = await maintainRetrievalEmbeddingTable(
      client,
      provider,
      "embedding_memories",
      [visible],
      { scopes: [{ workspaceId: "ws_demo", projectId: "proj_serai" }] }
    );

    expect(outcome.deleted).toBe(0);
    expect(client.rows.has(visible.id)).toBe(true);
    expect(client.rows.has(privateRow.id)).toBe(true);
  });
});

describe("maintainRetrievalEmbeddingTable", () => {
  it("upserts refreshed metadata with required model fields without clearing the existing vector", async () => {
    const provider = new DeterministicEmbeddingProvider(DEFAULT_EMBEDDING_DIMENSIONS);
    const client = new FakeEmbeddingClient();
    const item = candidate("metadata-refresh");
    item.rowBase.source_metadata = {
      retrievalRecordId: item.id,
      embeddingInputHash: item.embeddingInputHash,
      embeddingTitle: "current title"
    };
    const existingVector = "[0.25,0.5]";
    client.rows.set(item.id, {
      id: item.id,
      ...item.rowBase,
      source_metadata: {
        retrievalRecordId: item.id,
        embeddingInputHash: item.embeddingInputHash,
        embeddingTitle: "stale title"
      },
      embedding: existingVector,
      embedding_model: provider.defaultModel,
      embedding_dimensions: DEFAULT_EMBEDDING_DIMENSIONS
    });

    const outcome = await maintainRetrievalEmbeddingTable(
      client,
      provider,
      "embedding_memories",
      [item],
      { scopes: [{ workspaceId: "ws_demo", projectId: "proj_serai" }] }
    );

    expect(outcome).toMatchObject({ embedded: 0, deleted: 0 });
    expect(client.upsertCalls).toHaveLength(1);
    expect(client.upsertCalls[0]?.options).toEqual({ onConflict: "id" });
    expect(client.upsertCalls[0]?.rows).toEqual([
      expect.objectContaining({
        id: item.id,
        embedding_model: provider.defaultModel,
        embedding_dimensions: DEFAULT_EMBEDDING_DIMENSIONS
      })
    ]);
    expect(client.upsertCalls[0]?.rows[0]).not.toHaveProperty("embedding");
    expect(client.rows.get(item.id)?.embedding).toBe(existingVector);
  });

  it("keeps a zero-budget stale row pending without advancing hash/model metadata", async () => {
    const provider = new DeterministicEmbeddingProvider(DEFAULT_EMBEDDING_DIMENSIONS);
    const client = new FakeEmbeddingClient();
    const item = candidate("zero-budget-stale");
    const oldVector = "[0.25,0.5]";
    client.rows.set(item.id, {
      id: item.id,
      ...item.rowBase,
      source_metadata: { retrievalRecordId: item.id, embeddingInputHash: "old-hash" },
      embedding: oldVector,
      embedding_model: provider.defaultModel,
      embedding_dimensions: DEFAULT_EMBEDDING_DIMENSIONS
    });

    const outcome = await maintainRetrievalEmbeddingTable(
      client,
      provider,
      "embedding_memories",
      [item],
      { scopes: [{ workspaceId: "ws_demo", projectId: "proj_serai" }], tokenBudget: 0 }
    );

    expect(outcome).toMatchObject({ embedded: 0, deferred: 1, tokensEmbedded: 0 });
    expect(client.upsertCalls).toEqual([]);
    expect(client.rows.get(item.id)?.embedding).toBe(oldVector);
    expect((client.rows.get(item.id)?.source_metadata as Record<string, unknown>).embeddingInputHash).toBe("old-hash");
    expect(retrievalEmbeddingNeedsVector(client.rows.get(item.id), item, provider)).toBe(true);
  });

  it("treats matching metadata with a null vector as pending and stays ready on a repeated in-process call", async () => {
    const provider = new DeterministicEmbeddingProvider(DEFAULT_EMBEDDING_DIMENSIONS);
    const client = new FakeEmbeddingClient();
    const item = candidate("null-vector");
    client.rows.set(item.id, {
      id: item.id,
      ...item.rowBase,
      embedding: null,
      embedding_model: provider.defaultModel,
      embedding_dimensions: DEFAULT_EMBEDDING_DIMENSIONS
    });
    expect(retrievalEmbeddingNeedsVector(client.rows.get(item.id), item, provider)).toBe(true);

    const repaired = await maintainRetrievalEmbeddingTable(
      client,
      provider,
      "embedding_memories",
      [item],
      { scopes: [{ workspaceId: "ws_demo", projectId: "proj_serai" }] }
    );
    expect(repaired).toMatchObject({ embedded: 1, deferred: 0 });
    expect(client.rows.get(item.id)?.embedding).toEqual(expect.any(String));
    expect(retrievalEmbeddingNeedsVector(client.rows.get(item.id), item, provider)).toBe(false);

    const repeated = await maintainRetrievalEmbeddingTable(
      client,
      new DeterministicEmbeddingProvider(DEFAULT_EMBEDDING_DIMENSIONS),
      "embedding_memories",
      [item],
      { scopes: [{ workspaceId: "ws_demo", projectId: "proj_serai" }] }
    );
    expect(repeated).toMatchObject({ embedded: 0, deferred: 0 });
  });

  it("uses the candidate's requested model and dimensions as the ready-space identity", () => {
    const provider = new DeterministicEmbeddingProvider(DEFAULT_EMBEDDING_DIMENSIONS);
    const item = candidate("custom-space");
    item.embeddingRequest.model = "custom-model";
    item.embeddingRequest.dimensions = 2;
    const row = {
      id: item.id,
      ...item.rowBase,
      embedding: "[0.25,0.5]",
      embedding_model: "custom-model",
      embedding_dimensions: 2
    };

    expect(retrievalEmbeddingNeedsVector(row, item, provider)).toBe(false);
    expect(retrievalEmbeddingNeedsVector({ ...row, embedding_model: provider.defaultModel }, item, provider)).toBe(true);
    expect(retrievalEmbeddingNeedsVector({ ...row, embedding_dimensions: DEFAULT_EMBEDDING_DIMENSIONS }, item, provider)).toBe(true);
  });

  it("learns vector presence during exported maintenance lookup without selecting the vector", async () => {
    const provider = new DeterministicEmbeddingProvider(DEFAULT_EMBEDDING_DIMENSIONS);
    const client = new FakeEmbeddingClient();
    await maintainRetrievalEmbeddingTable(
      client,
      provider,
      "embedding_memories",
      [candidate("projection-exported")],
      { scopes: [{ workspaceId: "ws_demo", projectId: "proj_serai" }], tokenBudget: 0 }
    );
    expect(client.selectCalls).toEqual([
      "id, workspace_id, project_id, source_id, source_metadata, embedding_model, embedding_dimensions"
    ]);
    expect(client.selectCalls.flatMap(selectedColumns)).not.toContain("embedding");
    expect(client.presenceFilters).toEqual(["embedding=not.is.null"]);
  });

  it("does not publish freshness metadata when the provider returns no vector", async () => {
    const provider: EmbeddingProvider = {
      name: "empty-vector-test",
      defaultModel: "empty-vector-model",
      async embed() {
        return { vector: [], model: "empty-vector-model", dimensions: DEFAULT_EMBEDDING_DIMENSIONS };
      }
    };
    const client = new FakeEmbeddingClient();
    const item = candidate("empty-vector");

    await expect(maintainRetrievalEmbeddingTable(
      client,
      provider,
      "embedding_memories",
      [item],
      { scopes: [{ workspaceId: "ws_demo", projectId: "proj_serai" }] }
    )).rejects.toThrow("Missing non-empty embedding vector");
    expect(client.upsertCalls).toEqual([]);
    expect(client.rows.has(item.id)).toBe(false);
  });

  it.each([
    ["wrong model", { model: "other-model", dimensions: DEFAULT_EMBEDDING_DIMENSIONS, vector: Array(DEFAULT_EMBEDDING_DIMENSIONS).fill(0) }, /Embedding model/],
    ["wrong space", { model: "expected-model", dimensions: 1, vector: [0] }, /Embedding space/],
    ["short vector", { model: "expected-model", dimensions: DEFAULT_EMBEDDING_DIMENSIONS, vector: [0] }, /has 1 dimensions/]
  ])("refuses to publish a %s result with canonical freshness metadata", async (_label, result, error) => {
    const provider: EmbeddingProvider = {
      name: "invalid-result-test",
      defaultModel: "expected-model",
      async embed() { return result; }
    };
    const client = new FakeEmbeddingClient();
    await expect(maintainRetrievalEmbeddingTable(
      client,
      provider,
      "embedding_memories",
      [candidate(`invalid-${_label}`)],
      { scopes: [{ workspaceId: "ws_demo", projectId: "proj_serai" }] }
    )).rejects.toThrow(error);
    expect(client.upsertCalls).toEqual([]);
  });

  it.each([
    ["NaN", Number.NaN],
    ["Infinity", Number.POSITIVE_INFINITY],
    ["a non-number", "0.5"]
  ])("rejects %s provider vector elements before exported maintenance can publish freshness", async (_label, value) => {
    const provider = malformedVectorProvider(value);
    const client = new FakeEmbeddingClient();
    const item = candidate(`malformed-exported-${_label}`);
    const before = seedStaleRow(client, item);

    await expect(maintainRetrievalEmbeddingTable(
      client,
      provider,
      "embedding_memories",
      [item],
      { scopes: [{ workspaceId: "ws_demo", projectId: "proj_serai" }] }
    )).rejects.toThrow(/non-number or non-finite value at index 0/);

    expect(client.upsertCalls).toEqual([]);
    expect(client.rows.get(item.id)).toEqual(before);
  });

  it("preserves finite zero elements while publishing a valid provider vector", async () => {
    const provider: EmbeddingProvider = {
      name: "finite-zero-test",
      defaultModel: "finite-zero-model",
      async embed() {
        return { vector: [0, -0], model: "finite-zero-model", dimensions: 2 };
      }
    };
    const client = new FakeEmbeddingClient();
    const item = candidate("finite-zero");
    item.embeddingRequest.dimensions = 2;

    await expect(maintainRetrievalEmbeddingTable(
      client,
      provider,
      "embedding_memories",
      [item],
      { scopes: [{ workspaceId: "ws_demo", projectId: "proj_serai" }] }
    )).resolves.toMatchObject({ embedded: 1, deferred: 0 });

    expect(client.upsertCalls[0]?.rows[0]?.embedding).toBe("[0,0]");
  });
});

describe("runtime maintainRetrievalEmbeddingTable", () => {
  it("upserts refreshed metadata with required model fields without clearing the existing vector", async () => {
    const provider = new DeterministicEmbeddingProvider(DEFAULT_EMBEDDING_DIMENSIONS);
    const client = new FakeEmbeddingClient();
    const item = candidate("runtime-metadata-refresh");
    item.rowBase.source_metadata = {
      retrievalRecordId: item.id,
      embeddingInputHash: item.embeddingInputHash,
      embeddingTitle: "current title"
    };
    const existingVector = "[0.25,0.5]";
    client.rows.set(item.id, {
      id: item.id,
      ...item.rowBase,
      source_metadata: {
        retrievalRecordId: item.id,
        embeddingInputHash: item.embeddingInputHash,
        embeddingTitle: "stale title"
      },
      embedding: existingVector,
      embedding_model: provider.defaultModel,
      embedding_dimensions: DEFAULT_EMBEDDING_DIMENSIONS
    });
    const ctx = {
      client,
      retrievalEmbeddingProvider: provider
    } as unknown as Parameters<typeof maintainRuntimeRetrievalEmbeddingTable>[0];

    const outcome = await maintainRuntimeRetrievalEmbeddingTable(
      ctx,
      "embedding_memories",
      [item],
      {}
    );

    expect(outcome).toEqual({ embedded: 0, tokensEmbedded: 0, deferred: 0 });
    expect(client.upsertCalls).toHaveLength(1);
    expect(client.upsertCalls[0]?.options).toEqual({ onConflict: "id" });
    expect(client.upsertCalls[0]?.rows).toEqual([
      expect.objectContaining({
        id: item.id,
        embedding_model: provider.defaultModel,
        embedding_dimensions: DEFAULT_EMBEDDING_DIMENSIONS
      })
    ]);
    expect(client.upsertCalls[0]?.rows[0]).not.toHaveProperty("embedding");
    expect(client.rows.get(item.id)?.embedding).toBe(existingVector);
  });

  it("uses the same vector-presence classification and lookup projection", async () => {
    const provider = new DeterministicEmbeddingProvider(DEFAULT_EMBEDDING_DIMENSIONS);
    const client = new FakeEmbeddingClient();
    const item = candidate("runtime-null-vector");
    client.rows.set(item.id, {
      id: item.id,
      ...item.rowBase,
      embedding: null,
      embedding_model: provider.defaultModel,
      embedding_dimensions: DEFAULT_EMBEDDING_DIMENSIONS
    });
    const ctx = { client, retrievalEmbeddingProvider: provider } as unknown as Parameters<typeof maintainRuntimeRetrievalEmbeddingTable>[0];

    const outcome = await maintainRuntimeRetrievalEmbeddingTable(ctx, "embedding_memories", [item], {});
    expect(outcome).toEqual({ embedded: 1, tokensEmbedded: 1, deferred: 0 });
    expect(client.rows.get(item.id)?.embedding).toEqual(expect.any(String));
    expect(client.selectCalls).toEqual(["id, source_id, source_metadata, embedding_model, embedding_dimensions"]);
    expect(client.selectCalls.flatMap(selectedColumns)).not.toContain("embedding");
    expect(client.presenceFilters).toEqual(["embedding=not.is.null"]);
  });

  it.each([
    ["NaN", Number.NaN],
    ["Infinity", Number.NEGATIVE_INFINITY],
    ["a non-number", "0.5"]
  ])("rejects %s provider vector elements before runtime maintenance can publish freshness", async (_label, value) => {
    const provider = malformedVectorProvider(value);
    const client = new FakeEmbeddingClient();
    const item = candidate(`malformed-runtime-${_label}`);
    const before = seedStaleRow(client, item);
    const ctx = { client, retrievalEmbeddingProvider: provider } as unknown as Parameters<typeof maintainRuntimeRetrievalEmbeddingTable>[0];

    await expect(maintainRuntimeRetrievalEmbeddingTable(
      ctx,
      "embedding_memories",
      [item],
      {}
    )).rejects.toThrow(/non-number or non-finite value at index 0/);

    expect(client.upsertCalls).toEqual([]);
    expect(client.rows.get(item.id)).toEqual(before);
  });
});

// syncbloat-0923 H3: both maintenance paths used to download every candidate's full vector (a
// ~17.6 KB pgvector string per row, per host identity) only to test that it was non-empty. They
// now select everything classification reads except the vector and learn presence from an
// `embedding IS [NOT] NULL` filter. This matrix pins that every outcome is unchanged, on the
// Supabase runtime path and on the exported client path the backfill uses alike.
describe("vector-free presence lookup keeps maintenance outcomes", () => {
  const provider = new DeterministicEmbeddingProvider(DEFAULT_EMBEDDING_DIMENSIONS);
  type Seed = "missing" | "current" | "stale-hash" | "stale-title" | "null-vector" | "empty-vector";
  const seedRow = (client: FakeEmbeddingClient, item: RetrievalEmbeddingCandidate, seed: Seed) => {
    if (seed === "missing") return;
    const metadata = item.rowBase.source_metadata as Record<string, unknown>;
    client.rows.set(item.id, {
      id: item.id,
      ...item.rowBase,
      source_metadata: seed === "stale-hash"
        ? { ...metadata, embeddingInputHash: "old-hash" }
        : seed === "stale-title" ? { ...metadata, embeddingTitle: "stale title" } : metadata,
      embedding: seed === "null-vector" ? null : seed === "empty-vector" ? undefined : "[0.25,0.5]",
      embedding_model: provider.defaultModel,
      embedding_dimensions: DEFAULT_EMBEDDING_DIMENSIONS
    });
  };
  const cases: Array<[Seed, { embedded: number; metadataRefreshed: boolean }]> = [
    ["missing", { embedded: 1, metadataRefreshed: false }],
    ["current", { embedded: 0, metadataRefreshed: false }],
    ["stale-hash", { embedded: 1, metadataRefreshed: false }],
    ["stale-title", { embedded: 0, metadataRefreshed: true }],
    ["null-vector", { embedded: 1, metadataRefreshed: false }],
    ["empty-vector", { embedded: 1, metadataRefreshed: false }]
  ];
  const itemFor = (seed: Seed) => {
    const item = candidate(`presence-${seed}`);
    item.rowBase.source_metadata = {
      retrievalRecordId: item.id,
      embeddingInputHash: item.embeddingInputHash,
      embeddingTitle: "current title"
    };
    return item;
  };
  const check = (client: FakeEmbeddingClient, item: RetrievalEmbeddingCandidate, embedded: number,
    expected: { embedded: number; metadataRefreshed: boolean }) => {
    expect(embedded).toBe(expected.embedded);
    const metadataUpserts = client.upsertCalls.filter((call) => call.rows.every((row) => !("embedding" in row)));
    expect(metadataUpserts.length > 0).toBe(expected.metadataRefreshed);
    expect(client.selectCalls.flatMap(selectedColumns)).not.toContain("embedding");
    // The repaired row must now hold a vector and classify as ready.
    const stored = client.rows.get(item.id);
    expect(retrievalEmbeddingNeedsVector(stored, item, provider)).toBe(false);
  };

  it.each(cases)("runtime path: %s row", async (seed, expected) => {
    const client = new FakeEmbeddingClient();
    const item = itemFor(seed);
    seedRow(client, item, seed);
    const ctx = { client, retrievalEmbeddingProvider: provider } as unknown as Parameters<typeof maintainRuntimeRetrievalEmbeddingTable>[0];
    const outcome = await maintainRuntimeRetrievalEmbeddingTable(ctx, "embedding_memories", [item], {});
    check(client, item, outcome.embedded, expected);
  });

  it.each(cases)("exported client path: %s row", async (seed, expected) => {
    const client = new FakeEmbeddingClient();
    const item = itemFor(seed);
    seedRow(client, item, seed);
    const outcome = await maintainRetrievalEmbeddingTable(client, provider, "embedding_memories", [item], {
      scopes: [{ workspaceId: "ws_demo", projectId: "proj_serai" }]
    });
    check(client, item, outcome.embedded, expected);
  });

  it("still garbage-collects an authoritative orphan whose vector is NULL", async () => {
    const client = new FakeEmbeddingClient();
    const live = itemFor("current");
    seedRow(client, live, "current");
    const orphanWithVector = candidate("orphan-with-vector");
    const orphanWithoutVector = candidate("orphan-without-vector");
    seedRow(client, orphanWithVector, "current");
    client.rows.set(orphanWithoutVector.id, { id: orphanWithoutVector.id, ...orphanWithoutVector.rowBase, embedding: null });

    const outcome = await maintainRetrievalEmbeddingTable(client, provider, "embedding_memories", [live], {
      scopes: [{ workspaceId: "ws_demo", projectId: "proj_serai" }],
      authoritativeSource: true
    });

    expect(outcome).toMatchObject({ embedded: 0, deleted: 2 });
    expect([...client.rows.keys()]).toEqual([live.id]);
    expect(client.presenceFilters).toEqual(["embedding=not.is.null", "embedding=is.null"]);
    expect(client.selectCalls.flatMap(selectedColumns)).not.toContain("embedding");
  });

  it("classifies a presence-marked lookup row exactly like the full row it stands for", () => {
    const item = itemFor("current");
    const full = { id: item.id, ...item.rowBase, embedding: "[0.25,0.5]", embedding_model: provider.defaultModel, embedding_dimensions: DEFAULT_EMBEDDING_DIMENSIONS };
    const { embedding: _vector, ...withoutVector } = full;
    expect(retrievalEmbeddingNeedsVector(full, item, provider)).toBe(false);
    expect(retrievalEmbeddingNeedsVector({ ...withoutVector, [RETRIEVAL_EMBEDDING_PRESENT]: true }, item, provider)).toBe(false);
    expect(retrievalEmbeddingNeedsVector({ ...withoutVector, [RETRIEVAL_EMBEDDING_PRESENT]: false }, item, provider)).toBe(true);
    // Without either signal the row is treated as vectorless, as before.
    expect(retrievalEmbeddingNeedsVector(withoutVector, item, provider)).toBe(true);
  });
});
