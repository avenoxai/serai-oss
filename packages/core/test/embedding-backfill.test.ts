import { describe, expect, it } from "vitest";

import { DEFAULT_EMBEDDING_DIMENSIONS, DeterministicEmbeddingProvider } from "../src/embedding.js";
import { createDemoDataset } from "../src/fixtures.js";
import { InMemoryHubStore } from "../src/store/in-memory.js";
import { createReceipt } from "../src/receipt.js";
import { capRetrievalEmbeddingContent, buildRetrievalDocumentEmbeddingParts } from "../src/retrieval/embedding-keys.js";
import { buildSearchableRecords, SearchableRecordRedactionMemo } from "../src/retrieval/records.js";
import {
  backfillRetrievalEmbeddings,
  buildRetrievalEmbeddingBackfillCandidates,
  withEmbeddingRateLimitRetry
} from "../src/supabase/embedding-backfill.js";

class EmptyEmbeddingClient {
  readonly rows = new Map<string, Record<string, unknown>>();
  readonly orderedColumns: string[] = [];

  from(_table: string) {
    const self = this;
    return {
      select() {
        const query = {
          eq() { return query; },
          is() { return query; },
          not() { return query; },
          order(column: string) { self.orderedColumns.push(column); return query; },
          range() { return query; },
          then(resolve: (value: unknown) => unknown) {
            return Promise.resolve(resolve({ data: [], error: null }));
          }
        };
        return query;
      },
      delete() {
        return { async in() { return { error: null }; } };
      },
      async upsert(rows: Record<string, unknown>[]) {
        for (const row of rows) self.rows.set(String(row.id), row);
        return { error: null };
      }
    };
  }
}

class PersistentEmbeddingClient {
  readonly tables = new Map<string, Map<string, Record<string, unknown>>>();
  readonly orderedColumns: string[] = [];

  from(table: string) {
    const self = this;
    const rows = this.tables.get(table) ?? new Map<string, Record<string, unknown>>();
    this.tables.set(table, rows);
    return {
      select() {
        const filters: Array<(row: Record<string, unknown>) => boolean> = [];
        let start = 0;
        let end = Number.POSITIVE_INFINITY;
        let orderColumn: string | undefined;
        const query = {
          eq(key: string, value: unknown) { filters.push((row) => row[key] === value); return query; },
          // Postgres semantics: an absent column value is NULL.
          is(key: string, value: unknown) { filters.push((row) => (value === null ? row[key] == null : row[key] === value)); return query; },
          not(key: string, _operator: "is", _value: null) { filters.push((row) => row[key] != null); return query; },
          order(column: string) { orderColumn = column; self.orderedColumns.push(column); return query; },
          range(from: number, to: number) { start = from; end = to; return query; },
          then(resolve: (value: unknown) => unknown) {
            const filtered = [...rows.values()].filter((row) => filters.every((filter) => filter(row)));
            if (orderColumn) filtered.sort((left, right) => String(left[orderColumn!]).localeCompare(String(right[orderColumn!])));
            const data = filtered.slice(start, end + 1);
            return Promise.resolve(resolve({ data, error: null }));
          }
        };
        return query;
      },
      delete() {
        return { async in(_key: string, ids: string[]) { for (const id of ids) rows.delete(id); return { error: null }; } };
      },
      async upsert(nextRows: Record<string, unknown>[]) {
        for (const row of nextRows) rows.set(String(row.id), { ...rows.get(String(row.id)), ...row });
        return { error: null };
      }
    };
  }
}

describe("retrieval embedding backfill", () => {
  it("reuses metadata redaction by content while reevaluating changed snapshots", () => {
    const dataset = createDemoDataset();
    const memo = new SearchableRecordRedactionMemo();
    const input = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "cli" as const, task: "memo" };

    const first = buildSearchableRecords(dataset, input, new Date(), undefined, memo);
    const firstTraversals = memo.traversals;
    const second = buildSearchableRecords(dataset, input, new Date(), undefined, memo);
    expect(second).toEqual(first);
    expect(memo.traversals).toBe(firstTraversals);

    const privateHook = dataset.hookEvents[0]!;
    const otherActor = buildSearchableRecords(
      dataset,
      { ...input, actorId: "fixture_other_actor" },
      new Date(),
      undefined,
      memo
    );
    expect(first.some((item) => item.sourceId === privateHook.id)).toBe(true);
    expect(otherActor.some((item) => item.sourceId === privateHook.id)).toBe(false);
    expect(memo.traversals).toBe(firstTraversals);

    const source = dataset.receipts[0]!;
    source.metadata = { ...source.metadata, changedFixtureValue: "changed" };
    const changed = buildSearchableRecords(dataset, input, new Date(), undefined, memo);
    expect(memo.traversals).toBe(firstTraversals + 1);
    expect(changed.find((item) => item.sourceId === source.id)?.content).toContain("changedFixtureValue");
  });

  it("stores the same capped content used by the runtime embedding recipe", () => {
    const dataset = createDemoDataset();
    const receipt = createReceipt({
      id: "00000000-0000-4000-8000-00000000cafe",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      toolName: "hub.fixture",
      riskLevel: "read",
      status: "executed",
      input: {},
      safeSummary: { decision: "fixture summary" },
      metadata: {}
    });
    receipt.metadata = Object.fromEntries(Array.from(
      { length: 80 },
      (_, index) => [`field_${index}`, `large fixture fragment ${index} `.repeat(80)]
    ));
    dataset.receipts.push(receipt);
    const store = new InMemoryHubStore(dataset);
    const provider = new DeterministicEmbeddingProvider(DEFAULT_EMBEDDING_DIMENSIONS);
    const input = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "cli" as const, task: "backfill" };
    const record = buildSearchableRecords(dataset, input).find((item) => item.sourceId === receipt.id)!;
    const expected = buildRetrievalDocumentEmbeddingParts(record);
    const candidate = [...buildRetrievalEmbeddingBackfillCandidates({ store, ...input, provider }).values()]
      .flat()
      .find((item) => item.rowBase.source_metadata &&
        (item.rowBase.source_metadata as Record<string, unknown>).originalSourceId === receipt.id)!;

    expect(String(record.content).length).toBeGreaterThan(capRetrievalEmbeddingContent(record.content, record.sourceKind).length);
    expect(candidate.rowBase.content).toBe(expected.cappedContent);
    expect(candidate.embeddingRequest).toEqual(expected.request);
    expect(candidate.rowBase.source_metadata).toMatchObject({ originalSourceId: receipt.id });
  });

  it("orders every offset-paged scoped lookup by its unique id", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const provider = new DeterministicEmbeddingProvider(DEFAULT_EMBEDDING_DIMENSIONS);
    const client = new PersistentEmbeddingClient();
    const rows = new Map<string, Record<string, unknown>>();
    for (let index = 204; index >= 0; index -= 1) {
      const id = `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
      rows.set(id, {
        id,
        workspace_id: "ws_demo",
        project_id: "proj_serai",
        source_id: id,
        source_metadata: { retrievalRecordId: `stale-${index}` },
        embedding: "[0]"
      });
    }
    client.tables.set("embedding_receipts", rows);

    const result = await backfillRetrievalEmbeddings({
      store,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      client,
      provider,
      authoritativeSource: true
    });

    expect(result.deleted).toBe(205);
    expect(client.orderedColumns.length).toBeGreaterThan(0);
    expect(new Set(client.orderedColumns)).toEqual(new Set(["id"]));
  });

  it("embeds every missing searchable row without the opportunistic 50-row cap", async () => {
    const dataset = createDemoDataset();
    const base = dataset.facts[0]!;
    dataset.facts.push(...Array.from({ length: 130 }, (_, index) => ({
      ...base,
      id: `fact_bulk_${index}`,
      slug: `bulk-${index}`,
      entityId: `bulk-${index}`,
      value: `bulk fact value ${index}`,
      invalidAt: undefined
    })));
    const store = new InMemoryHubStore(dataset);
    const provider = new DeterministicEmbeddingProvider(DEFAULT_EMBEDDING_DIMENSIONS);
    const client = new EmptyEmbeddingClient();
    const expected = [...buildRetrievalEmbeddingBackfillCandidates({
      store,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      provider
    }).values()].reduce((sum, candidates) => sum + candidates.length, 0);

    const result = await backfillRetrievalEmbeddings({
      store,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      client,
      provider
    });

    expect(result.candidates).toBe(expected);
    expect(result.embedded).toBe(expected);
    expect(result.embedded).toBeGreaterThan(130);
    expect(result.deferred).toBe(0);
    expect(client.rows.size).toBe(expected);
  });

  it("keeps repaired vectors ready across repeated calls using one in-process client", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const provider = new DeterministicEmbeddingProvider(DEFAULT_EMBEDDING_DIMENSIONS);
    const client = new PersistentEmbeddingClient();
    const input = {
      store,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      client,
      provider
    };

    const first = await backfillRetrievalEmbeddings(input);
    expect(first.embedded).toBeGreaterThan(0);
    const repeated = await backfillRetrievalEmbeddings(input);
    expect(repeated).toMatchObject({ candidates: first.candidates, embedded: 0, deferred: 0 });
  });
});

describe("withEmbeddingRateLimitRetry", () => {
  const request = { text: "probe", task: "RETRIEVAL_DOCUMENT" } as never;

  it("retries per-minute quota failures with escalating backoff and then succeeds", async () => {
    const sleeps: number[] = [];
    let attempts = 0;
    const flaky = withEmbeddingRateLimitRetry(
      {
        name: "flaky",
        defaultModel: "m",
        async embed() {
          attempts += 1;
          if (attempts <= 2) {
            throw new Error(
              'Gemini batch embedding request failed with 429: {"error":{"status":"RESOURCE_EXHAUSTED"}}'
            );
          }
          return { embedding: [0], model: "m" } as never;
        }
      },
      async (ms) => { sleeps.push(ms); }
    );

    await expect(flaky.embed(request)).resolves.toBeDefined();
    expect(attempts).toBe(3);
    expect(sleeps).toEqual([30_000, 60_000]);
  });

  it("gives up after exhausting attempts and surfaces the quota error", async () => {
    const sleeps: number[] = [];
    const dead = withEmbeddingRateLimitRetry(
      {
        name: "dead",
        defaultModel: "m",
        async embed() {
          throw new Error("Quota exceeded for aiplatform.googleapis.com per minute");
        }
      },
      async (ms) => { sleeps.push(ms); }
    );

    await expect(dead.embed(request)).rejects.toThrow(/Quota exceeded/);
    expect(sleeps).toEqual([30_000, 60_000, 90_000]);
  });

  it("rethrows non-quota errors immediately without sleeping", async () => {
    const sleeps: number[] = [];
    const broken = withEmbeddingRateLimitRetry(
      {
        name: "broken",
        defaultModel: "m",
        async embed() {
          throw new Error("GeminiEmbeddingProvider requires GEMINI_API_KEY or GOOGLE_AI_API_KEY.");
        }
      },
      async (ms) => { sleeps.push(ms); }
    );

    await expect(broken.embed(request)).rejects.toThrow(/GEMINI_API_KEY/);
    expect(sleeps).toEqual([]);
  });

  it("wraps embedBatch when the provider offers it", async () => {
    let batchAttempts = 0;
    const sleeps: number[] = [];
    const provider = withEmbeddingRateLimitRetry(
      {
        name: "batchy",
        defaultModel: "m",
        async embed() { return { embedding: [0], model: "m" } as never; },
        async embedBatch(inputs) {
          batchAttempts += 1;
          if (batchAttempts === 1) throw new Error("429 rate limit");
          return inputs.map(() => ({ embedding: [0], model: "m" })) as never;
        }
      },
      async (ms) => { sleeps.push(ms); }
    );

    await expect(provider.embedBatch!([request, request])).resolves.toHaveLength(2);
    expect(batchAttempts).toBe(2);
    expect(sleeps).toEqual([30_000]);
  });
});
