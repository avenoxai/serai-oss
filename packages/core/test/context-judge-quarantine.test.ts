import type { SupabaseClient } from "@supabase/supabase-js";
import { describe, expect, it, vi } from "vitest";

import {
  GeminiFrameRelevanceJudge,
  buildContextBundle,
  buildContextFrameFromBundle,
  buildHostContextBundle,
  judgeFrameRetrieval,
  type FrameRelevanceJudge,
  type HostContextEnvironment
} from "../src/context.js";
import { DEFAULT_EMBEDDING_DIMENSIONS, type EmbeddingProvider } from "../src/embedding.js";
import { createDemoDataset } from "../src/fixtures.js";
import { retrieveForContext } from "../src/retrieval.js";
import { SupabaseHubStore } from "../src/supabase-store.js";
import { DEFAULT_TUNING, type HubTuning } from "../src/tuning/index.js";

const NOW = new Date("2026-07-18T12:00:00.000Z");
const DISABLED_NOTE =
  "Frame relevance judge unavailable: semantic judging is disabled by the passive hub architecture.";
const INPUT = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  surface: "codex" as const,
  task: "repair Orion settlement",
  forceRefresh: true
};

function tuning(overrides: Record<string, number>): HubTuning {
  const knobs = { ...DEFAULT_TUNING.knobs };
  for (const [key, value] of Object.entries(overrides)) knobs[key] = { ...knobs[key]!, value };
  return { tuningVersion: DEFAULT_TUNING.tuningVersion, knobs };
}

function fixedEmbeddingProvider(): EmbeddingProvider {
  return {
    name: "test-fixed-embedding",
    defaultModel: "test-embedding",
    embed: async () => ({
      model: "test-embedding",
      dimensions: DEFAULT_EMBEDDING_DIMENSIONS,
      vector: new Array(DEFAULT_EMBEDDING_DIMENSIONS).fill(0.01)
    })
  };
}

function permissiveBuilder(): Record<string, unknown> {
  const builder: Record<string, unknown> = {};
  const chainable = [
    "select", "insert", "upsert", "update", "delete", "eq", "neq", "is", "or", "in",
    "not", "gt", "gte", "lt", "lte", "order", "limit", "range", "filter", "contains", "overlaps"
  ];
  for (const method of chainable) builder[method] = () => builder;
  builder.maybeSingle = () => builder;
  builder.single = () => builder;
  builder.then = (onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) =>
    Promise.resolve({ data: [], error: null }).then(onFulfilled, onRejected);
  return builder;
}

describe("semantic judge quarantine", () => {
  it("preserves the exact retrieval object when every consumer knob is off", async () => {
    const dataset = createDemoDataset();
    const retrieval = retrieveForContext(dataset, INPUT, NOW);
    const judge: FrameRelevanceJudge = { judge: vi.fn() };
    const result = await judgeFrameRetrieval(retrieval, INPUT, {
      judge,
      env: { GEMINI_API_KEY: "test-key", SERAI_FRAME_RELEVANCE_MODEL: "models/test" }
    });

    expect(result).toBe(retrieval);
    expect(judge.judge).not.toHaveBeenCalled();
  });

  it.each([
    ["sufficiency", { "frame.sufficiencyGateEnabled": 1 }],
    ["rerank", { "retrieval.rerankMode": 1, "retrieval.relevanceFloor": 0.9 }],
    ["both", { "frame.sufficiencyGateEnabled": 1, "retrieval.rerankMode": 1, "retrieval.relevanceFloor": 0.9 }]
  ] as const)("hard-disables injected and environment judges for %s requests", async (_name, overrides) => {
    const dataset = createDemoDataset();
    const resolvedTuning = tuning(overrides);
    const retrieval = retrieveForContext(dataset, { ...INPUT, tuning: resolvedTuning }, NOW);
    const itemIds = retrieval.items.map((item) => item.id);
    const citationIds = retrieval.citations.map((citation) => citation.id);
    const firstContent = retrieval.items[0]!.content;
    const contentRead = vi.fn(() => firstContent);
    Object.defineProperty(retrieval.items[0]!, "content", { configurable: true, get: contentRead });
    const judge: FrameRelevanceJudge = {
      judge: vi.fn(async () => ({
        available: true as const,
        sufficient: false,
        candidates: itemIds.map((id) => ({ id, relevance: 0 })),
        cacheHit: true
      }))
    };

    const result = await judgeFrameRetrieval(retrieval, { ...INPUT, tuning: resolvedTuning }, {
      judge,
      env: {
        GEMINI_API_KEY: "test-key",
        GOOGLE_AI_API_KEY: "test-key-2",
        SERAI_FRAME_RELEVANCE_MODEL: "models/test",
        SERAI_FRAME_RELEVANCE_TIMEOUT_MS: "1"
      }
    });

    expect(judge.judge).not.toHaveBeenCalled();
    expect(contentRead).not.toHaveBeenCalled();
    expect(result.items).toBe(retrieval.items);
    expect(result.citations).toBe(retrieval.citations);
    expect(result.items.map((item) => item.id)).toEqual(itemIds);
    expect(result.citations.map((citation) => citation.id)).toEqual(citationIds);
    expect(result.summary.sourceCounts).toBe(retrieval.summary.sourceCounts);
    expect(result.summary.frameTelemetry).toBe(retrieval.summary.frameTelemetry);
    expect(result.summary.abstained).toBe(retrieval.summary.abstained);
    expect(result.summary.frameRelevance).toEqual({
      candidateIds: itemIds,
      judge: { available: false, cacheHit: false, note: DISABLED_NOTE }
    });
    expect(result.receipt.metadata?.frameRelevanceJudge).toEqual({
      available: false,
      cacheHit: false,
      candidateIds: itemIds,
      note: DISABLED_NOTE
    });
    expect(result.receipt.metadata).not.toHaveProperty("frameRelevanceSelection");
  });

  it("never captures global fetch when the default path is requested with provider environment", async () => {
    const globalFetch = vi.fn(async () => {
      throw new Error("global fetch must stay unreachable");
    });
    vi.stubGlobal("fetch", globalFetch);
    try {
      const dataset = createDemoDataset();
      const resolvedTuning = tuning({ "frame.sufficiencyGateEnabled": 1, "retrieval.rerankMode": 1 });
      const retrieval = retrieveForContext(dataset, { ...INPUT, tuning: resolvedTuning }, NOW);
      const result = await judgeFrameRetrieval(retrieval, { ...INPUT, tuning: resolvedTuning }, {
        env: { GEMINI_API_KEY: "test-key", SERAI_FRAME_RELEVANCE_MODEL: "models/test" }
      });

      expect(globalFetch).not.toHaveBeenCalled();
      expect(result.summary.frameRelevance?.judge).toEqual({
        available: false,
        cacheHit: false,
        note: DISABLED_NOTE
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("keeps the exported legacy Gemini class inert without reading candidate text or legacy options", async () => {
    const transport = vi.fn(async () => {
      throw new Error("legacy transport must stay unreachable");
    });
    const titleRead = vi.fn(() => "private title");
    const contentRead = vi.fn(() => "private candidate content");
    const candidate = {
      id: "candidate-1",
      get title() { return titleRead(); },
      get content() { return contentRead(); }
    };
    const judge = new GeminiFrameRelevanceJudge({
      apiKey: "test-key",
      baseUrl: "https://example.invalid",
      model: "models/test",
      fetch: transport,
      timeoutMs: 1,
      cacheTtlMs: 1,
      cacheMaxEntries: 1,
      now: () => 0,
      env: { GEMINI_API_KEY: "second-test-key" }
    });

    await expect(judge.judge("private task", [candidate], { cachePartition: "private-scope" }))
      .resolves.toEqual({ available: false, cacheHit: false, note: DISABLED_NOTE });
    expect(transport).not.toHaveBeenCalled();
    expect(titleRead).not.toHaveBeenCalled();
    expect(contentRead).not.toHaveBeenCalled();
  });

  it("ignores the legacy judge injection on the production host builder", async () => {
    const dataset = createDemoDataset();
    const resolvedTuning = tuning({ "frame.sufficiencyGateEnabled": 1, "retrieval.rerankMode": 1 });
    const frameRelevanceJudge: FrameRelevanceJudge = { judge: vi.fn() };
    const fetchHits = vi.fn(async () => []);
    const host: HostContextEnvironment = {
      snapshot: () => dataset,
      fallback: (input) => buildContextBundle(dataset, input),
      fetchHits,
      resolveCredential: () => undefined,
      env: { GEMINI_API_KEY: "test-key" },
      frameRelevanceJudge
    };

    const bundle = await buildHostContextBundle(host, {
      ...INPUT,
      framePurpose: "boot",
      externalMemory: true,
      tuning: resolvedTuning
    });

    expect(fetchHits).not.toHaveBeenCalled();
    expect(frameRelevanceJudge.judge).not.toHaveBeenCalled();
    expect(bundle.retrieval.frameRelevance?.judge).toEqual({
      available: false,
      cacheHit: false,
      note: DISABLED_NOTE
    });
  });

  it("keeps global fetch unreachable on the existing Supabase-store caller", async () => {
    const globalFetch = vi.fn(async () => {
      throw new Error("global fetch must stay unreachable");
    });
    vi.stubGlobal("fetch", globalFetch);
    vi.stubEnv("GEMINI_API_KEY", "test-key");
    try {
      const client = {
        from: () => permissiveBuilder(),
        rpc: () => Promise.reject(new Error("offline retrieval fixture"))
      } as unknown as SupabaseClient;
      const store = new SupabaseHubStore(createDemoDataset(), {
        url: "https://test.supabase.co",
        serviceRoleKey: "service_role_test_key_not_a_real_secret",
        retrievalEmbeddingProvider: fixedEmbeddingProvider(),
        client
      });
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const resolvedTuning = tuning({ "frame.sufficiencyGateEnabled": 1, "retrieval.rerankMode": 1 });
      const bundle = await store.getContextFromSnapshotAsync({ ...INPUT, tuning: resolvedTuning });
      warn.mockRestore();

      expect(globalFetch).not.toHaveBeenCalled();
      expect(bundle.retrieval.frameRelevance?.judge).toEqual({
        available: false,
        cacheHit: false,
        note: DISABLED_NOTE
      });
    } finally {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
    }
  });

  it("renders truthful unavailable diagnostics without thin-frame or judge telemetry claims", async () => {
    const dataset = createDemoDataset();
    const resolvedTuning = tuning({
      "frame.sufficiencyGateEnabled": 1,
      "retrieval.rerankMode": 1,
      "retrieval.relevanceFloor": 0.9
    });
    const retrieval = retrieveForContext(dataset, { ...INPUT, tuning: resolvedTuning }, NOW);
    const judged = await judgeFrameRetrieval(retrieval, { ...INPUT, tuning: resolvedTuning });
    const bundle = buildContextBundle(dataset, { ...INPUT, tuning: resolvedTuning }, { retrieval: judged });
    const frame = buildContextFrameFromBundle(bundle, { tuning: resolvedTuning, maxFrameTokens: 999_999 });

    expect(frame.retrieval.items.map((item) => item.id)).toEqual(retrieval.items.map((item) => item.id));
    expect(frame.retrieval.citations.map((citation) => citation.id))
      .toEqual(retrieval.citations.map((citation) => citation.id));
    expect(frame.retrieval.abstention).toBeUndefined();
    expect(frame.retrieval.warning).toBeUndefined();
    expect(frame.diagnostics.relevanceJudge).toEqual({
      used: false,
      available: false,
      cacheHit: false,
      candidateIds: retrieval.items.map((item) => item.id),
      note: DISABLED_NOTE
    });
    for (const collection of Object.values(frame.diagnostics.collections ?? {})) {
      expect(collection.judge).toBeNull();
      expect(collection.floorRejections).toBe(0);
    }
  });
});
