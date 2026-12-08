import { setImmediate as nextEventLoopTurn } from "node:timers/promises";
import { createClient } from "@supabase/supabase-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BenchExperimentEventRecord, BenchTraceRecord } from "../src/bench-trace/index.js";
import { DeterministicEmbeddingProvider, type EmbeddingRequest } from "../src/embedding.js";
import { createDemoDataset } from "../src/fixtures.js";
import type { LatencySpanRecord } from "../src/latency/index.js";
import { SupabaseHubStore } from "../src/supabase-store.js";
import { maintainRetrievalEmbeddingTable, type RetrievalEmbeddingCandidate } from "../src/supabase/retrieval-embeddings.js";

const scope = { workspaceId: "10000000-0000-4000-8000-000000000001", projectId: "10000000-0000-4000-8000-000000000002" };
const actorId = "10000000-0000-4000-8000-000000000003";
const NOW = "2026-10-15T00:00:00.000Z";
const id = (index: number) => `20000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
type Row = Record<string, unknown>;
type PendingWrite = { request: Request; rows: Row[]; ids: string[]; succeed: () => void; fail: (kind: "response" | "transport") => void };

beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(NOW); });
afterEach(() => vi.useRealTimers());

// Only the HTTP transport is substituted. The real Supabase client serializes every
// filter/body and the actual store/repositories own batching, cache updates and failures.
function wireFixture(read: (request: Request) => Response = () => Response.json([])) {
  const requests: Request[] = [];
  const writes: PendingWrite[] = [];
  let active = 0;
  let maxActive = 0;
  let automatic = false;
  const client = createClient("https://batch-settlement.invalid", ["sk", "FAKE_TEST_TOKEN_xxxx"].join("-"), {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: async (input, init) => {
      const request = new Request(input, init);
      requests.push(request);
      if (request.method === "GET") return read(request);
      const rows = request.method === "POST" ? await request.json() as Row[] : [];
      const filter = new URL(request.url).searchParams.get("id");
      const ids = filter?.startsWith("in.(") ? filter.slice(4, -1).split(",").map((value) => value.replace(/^"|"$/g, "")) : [];
      active += 1;
      maxActive = Math.max(maxActive, active);
      return new Promise<Response>((resolve, reject) => {
        let settled = false;
        const finish = (action: () => void) => {
          if (settled) return;
          settled = true; active -= 1; action();
        };
        const pending = { request, rows, ids,
          succeed: () => finish(() => resolve(new Response(null, { status: 204 }))),
          fail: (kind: "response" | "transport") => finish(() => {
            if (kind === "transport") reject(new TypeError("fixture transport refused batch"));
            else resolve(Response.json({ code: "42501", message: "fixture refused batch" }, { status: 403 }));
          })
        };
        writes.push(pending);
        if (automatic) pending.succeed();
      });
    } }
  });
  const dataset = createDemoDataset(); dataset.benchLatencySpans = [];
  const store = new SupabaseHubStore(dataset, {
    url: "https://batch-settlement.invalid", serviceRoleKey: ["sk", "FAKE_TEST_TOKEN_xxxx"].join("-"), client
  });
  return { client, store, writes, requests, get maxActive() { return maxActive; },
    releaseAll() { automatic = true; for (const write of writes) write.succeed(); } };
}

function trace(index: number): BenchTraceRecord {
  return { ...scope, id: id(index), actorId, at: NOW, surface: "codex", sessionRef: "batch-test",
    decisionKind: "hints.skills", inputsRef: {}, payload: { kind: "hints.skills", limit: 3, candidates: [] },
    timingMs: 12, tuningVersion: "default", codeVersion: "test" };
}
function event(index: number): BenchExperimentEventRecord {
  return { ...scope, id: id(index), at: NOW, completedAt: NOW, runId: "batch-run", adapter: "codex", battery: "core-v1",
    codeVersion: "test", tuningVersion: "default", runStatus: "completed", expectedArmCells: 1,
    scenarioId: "batch-scenario", arm: "hub-candidate", scorerVersion: "score-v1" };
}
function span(index: number): LatencySpanRecord {
  return { ...scope, id: id(index), traceId: id(9999), actorId, at: NOW, unitKind: "benchmark", unitName: "batch",
    startOffsetMs: 0, durationMs: 1, status: "ok", codeVersion: "test", sampleRate: 1 };
}
const families = ["bench_traces", "bench_experiment_events", "bench_latency_spans"] as const;
type Family = typeof families[number];
function append(family: Family, store: SupabaseHubStore, count = 1501): Promise<void> {
  const indexes = Array.from({ length: count }, (_, index) => index + 1);
  // Exact duplicate input must not become a second physical row across chunk boundaries.
  if (count) indexes.push(1);
  switch (family) {
    case "bench_traces": return store.appendBenchTraces(indexes.map(trace));
    case "bench_experiment_events": return store.appendBenchExperimentEvents(indexes.map(event));
    case "bench_latency_spans": return store.appendBenchLatencySpans(indexes.map(span));
  }
}

function observe<T>(operation: Promise<T>) {
  let settled = false;
  const outcome = operation.then((value) => ({ value, error: undefined }), (error: unknown) => ({ value: undefined, error }))
    .finally(() => { settled = true; });
  return { outcome, get settled() { return settled; } };
}

describe("bounded settled bench batch persistence", () => {
  it.each(families)("overlaps at most two %s chunks, preserves rows, and publishes latency cache only after success", async (family) => {
    const fixture = wireFixture();
    const operation = observe(append(family, fixture.store));
    await nextEventLoopTurn();
    try {
      expect(fixture.writes).toHaveLength(2);
      expect(fixture.store.snapshot().benchLatencySpans).toEqual([]);
      fixture.writes[0]!.succeed();
      await nextEventLoopTurn();
      expect(fixture.writes).toHaveLength(3);
      fixture.writes[2]!.succeed();
      await nextEventLoopTurn();
      expect(fixture.writes).toHaveLength(4);
      fixture.writes[3]!.succeed();
      await nextEventLoopTurn();
      expect(operation.settled).toBe(false);
      expect(fixture.store.snapshot().benchLatencySpans).toEqual([]);
      fixture.writes[1]!.succeed();
      expect((await operation.outcome).error).toBeUndefined();
      expect(fixture.maxActive).toBe(2);
      expect(fixture.writes.map((write) => write.rows.length)).toEqual([500, 500, 500, 1]);
      const rows = fixture.writes.flatMap((write) => write.rows);
      expect(rows.map((row) => row.id)).toEqual(Array.from({ length: 1501 }, (_, index) => id(index + 1)));
      for (const write of fixture.writes) {
        expect(new URL(write.request.url).pathname).toBe(`/rest/v1/${family}`);
        expect(new URL(write.request.url).searchParams.get("on_conflict")).toBe("id");
        expect(write.request.headers.get("prefer")).toContain("resolution=ignore-duplicates");
        expect(write.rows.every((row) => row.workspace_id === scope.workspaceId && row.project_id === scope.projectId)).toBe(true);
      }
      expect(fixture.store.snapshot().benchLatencySpans).toHaveLength(family === "bench_latency_spans" ? 1501 : 0);
    } finally { fixture.releaseAll(); await operation.outcome; }
  });

  for (const family of families) {
    for (const kind of ["response", "transport"] as const) {
      it.each([0, 1])(`joins the sibling and stops ${family} admission after ${kind} failure in worker%s`, async (failedIndex) => {
        const fixture = wireFixture();
        const operation = observe(append(family, fixture.store));
        await nextEventLoopTurn();
        try {
          expect(fixture.writes).toHaveLength(2);
          fixture.writes[failedIndex]!.fail(kind);
          await nextEventLoopTurn();
          expect(operation.settled).toBe(false);
          expect(fixture.writes).toHaveLength(2);
          fixture.writes[1 - failedIndex]!.succeed();
          expect((await operation.outcome).error).toMatchObject({ message: expect.stringContaining("fixture") });
          expect(fixture.writes).toHaveLength(2);
          expect(fixture.maxActive).toBe(2);
          expect(fixture.store.snapshot().benchLatencySpans).toEqual([]);
        } finally { fixture.releaseAll(); await operation.outcome; }
      });
    }
  }

  it.each(families)("keeps empty and single-chunk %s operations correct", async (family) => {
    const fixture = wireFixture();
    await append(family, fixture.store, 0);
    expect(fixture.writes).toEqual([]);
    const operation = observe(append(family, fixture.store, 1));
    await nextEventLoopTurn();
    try {
      expect(fixture.writes).toHaveLength(1);
      fixture.writes[0]!.succeed();
      expect((await operation.outcome).error).toBeUndefined();
      expect(fixture.writes[0]!.rows).toHaveLength(1);
    } finally { fixture.releaseAll(); await operation.outcome; }
  });
});

class RecordingEmbeddingProvider extends DeterministicEmbeddingProvider {
  readonly requests: EmbeddingRequest[] = [];
  override async embed(request: EmbeddingRequest) { this.requests.push(request); return super.embed(request); }
}
function candidate(index: number): RetrievalEmbeddingCandidate {
  const recordId = id(index);
  return { id: recordId, embeddingInputHash: `hash-${recordId}`,
    embeddingRequest: { text: recordId, task: "retrieval_document", dimensions: 2 },
    rowBase: { workspace_id: scope.workspaceId, project_id: scope.projectId, source_id: recordId,
      source_metadata: { retrievalRecordId: recordId, embeddingInputHash: `hash-${recordId}` }, embedding_token_count: 1 } };
}
function embeddingFixture() {
  const provider = new RecordingEmbeddingProvider(2);
  const live = candidate(10000);
  const orphanIds = Array.from({ length: 601 }, (_, index) => id(index + 1));
  const scopedRows: Row[] = orphanIds.map((recordId) => ({ id: recordId, workspace_id: scope.workspaceId,
    project_id: scope.projectId, source_metadata: { retrievalRecordId: recordId } }));
  scopedRows.push({ ...live.rowBase, id: live.id, embedding_model: provider.defaultModel, embedding_dimensions: 2 });
  const unstamped = id(11000);
  scopedRows.push({ id: unstamped, workspace_id: scope.workspaceId, project_id: scope.projectId, source_metadata: {} });
  const fixture = wireFixture((request) => {
    const query = new URL(request.url).searchParams;
    // These are canned scoped PostgREST pages, not a database/query-builder mock.
    expect(query.get("workspace_id")).toBe(`eq.${scope.workspaceId}`);
    expect(query.get("project_id")).toBe(`eq.${scope.projectId}`);
    expect(query.get("select")!.split(",")).not.toContain("embedding");
    expect(query.get("order")).toBe("id.asc");
    expect(["not.is.null", "is.null"]).toContain(query.get("embedding"));
    const offset = Number(query.get("offset") ?? 0);
    const limit = Number(query.get("limit"));
    expect(limit).toBe(200);
    return Response.json(query.get("embedding") === "is.null" ? [] : scopedRows.slice(offset, offset + limit));
  });
  return Object.assign(fixture, { provider, live, orphanIds, unstamped });
}

describe("bounded settled retrieval embedding GC", () => {
  it.each([undefined, 201])("deletes only certified retrieval orphans with two workers and repairLimit=%s", async (repairLimit) => {
    const fixture = embeddingFixture();
    const operation = observe(maintainRetrievalEmbeddingTable(fixture.client, fixture.provider, "embedding_memories", [fixture.live], {
      scopes: [scope], authoritativeSource: true, repairLimit
    }));
    await nextEventLoopTurn();
    try {
      expect(fixture.writes).toHaveLength(2);
      if (repairLimit === undefined) {
        fixture.writes[0]!.succeed();
        await nextEventLoopTurn();
        expect(fixture.writes).toHaveLength(3);
        fixture.writes[2]!.succeed();
        await nextEventLoopTurn();
        expect(fixture.writes).toHaveLength(4);
        fixture.writes[3]!.succeed();
      } else fixture.writes[0]!.succeed();
      await nextEventLoopTurn();
      expect(operation.settled).toBe(false);
      fixture.writes[1]!.succeed();
      const count = repairLimit ?? 601;
      expect((await operation.outcome).value).toEqual({ deleted: count, embedded: 0, tokensEmbedded: 0, deferred: 601 - count });
      expect(fixture.maxActive).toBe(2);
      // Independent DELETE requests may reach fetch in either order; their exact ID
      // multiset, including absence of duplicates, is the persistence contract.
      expect(fixture.writes.flatMap((write) => write.ids).sort()).toEqual(fixture.orphanIds.slice(0, count).sort());
      expect(fixture.writes.every((write) => write.ids.length <= 200 && write.request.method === "DELETE")).toBe(true);
      for (const protectedId of [fixture.live.id, fixture.unstamped]) {
        expect(fixture.writes.flatMap((write) => write.ids)).not.toContain(protectedId);
      }
      expect(fixture.provider.requests).toEqual([]);
    } finally { fixture.releaseAll(); await operation.outcome; }
  });

  it("does not delete absent candidates without authoritative source certification", async () => {
    const fixture = embeddingFixture();
    await expect(maintainRetrievalEmbeddingTable(fixture.client, fixture.provider, "embedding_memories", [], { scopes: [scope] }))
      .resolves.toEqual({ deleted: 0, embedded: 0, tokensEmbedded: 0, deferred: 0 });
    expect(fixture.writes).toEqual([]);
    expect(fixture.provider.requests).toEqual([]);
    expect(fixture.requests.every((request) => new URL(request.url).searchParams.get("embedding") === "not.is.null")).toBe(true);
  });

  for (const kind of ["response", "transport"] as const) {
    it.each([0, 1])(`joins deletes after ${kind} failure in worker%s, stops admission and skips embeddings/metadata publication`, async (failedIndex) => {
      const fixture = embeddingFixture();
      const liveWithNewMetadata = { ...fixture.live, rowBase: { ...fixture.live.rowBase,
        source_metadata: { ...fixture.live.rowBase.source_metadata as Row, embeddingTitle: "needs metadata publication" } } };
      const operation = observe(maintainRetrievalEmbeddingTable(fixture.client, fixture.provider, "embedding_memories",
        [liveWithNewMetadata, candidate(13000)], { scopes: [scope], authoritativeSource: true }));
      await nextEventLoopTurn();
      try {
        expect(fixture.writes).toHaveLength(2);
        fixture.writes[failedIndex]!.fail(kind);
        await nextEventLoopTurn();
        expect(operation.settled).toBe(false);
        expect(fixture.writes).toHaveLength(2);
        fixture.writes[1 - failedIndex]!.succeed();
        expect((await operation.outcome).error).toMatchObject({ message: expect.stringContaining("fixture") });
        expect(fixture.writes).toHaveLength(2);
        expect(fixture.maxActive).toBe(2);
        expect(fixture.provider.requests).toEqual([]);
        expect(fixture.requests.filter((request) => request.method === "POST")).toEqual([]);
      } finally { fixture.releaseAll(); await operation.outcome; }
    });
  }
});
