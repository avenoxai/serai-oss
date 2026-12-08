import { describe, expect, it } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { createEmptyDataset, InMemoryHubStore } from "../src/store.js";
import { SupabaseHubStore } from "../src/supabase-store.js";
import { DEFAULT_EMBEDDING_DIMENSIONS, type EmbeddingProvider } from "../src/embedding.js";
import { knobNumber } from "../src/tuning/index.js";
import type { HubDataset, SkillCandidate, SkillEmbeddingMetadata } from "../src/types.js";

// skills.continuous-learning.v1 D2 — SkillsRepository.searchSkillsByEmbedding across backends:
//   * InMemoryHubStore (JsonlHubStore inherits it) runs the guarded cosine scan over the catalog.
//   * SupabaseHubStore calls the search_skill_candidates_by_embedding RPC and maps rows, degrading
//     to the in-memory scan on any RPC failure (surface never bricks) and skipping the RPC when
//     there is nothing to embed.

// Mirrors the live stored identity for the remote space (bare model, not the prefixed request/echo
// form) so the RPC-arg assertions below compare against what rows actually carry.
const REMOTE_SPACE: SkillEmbeddingMetadata = {
  provider: "openai-compatible",
  model: "text-embedding-3-small",
  inputVersion: "skill-forge-remote-nds-body-v1",
  dims: 4
};

function makeSkill(overrides: Partial<SkillCandidate> & { id: string }): SkillCandidate {
  return {
    workspaceId: "ws_demo",
    scope: overrides.projectId ? "project" : "global",
    name: overrides.name ?? overrides.id,
    description: overrides.description ?? "",
    triggerReason: overrides.triggerReason ?? "",
    status: "active",
    origin: "agent",
    sourceReceiptIds: [],
    evidence: {},
    embedding: [1, 0, 0, 0],
    embeddingMetadata: REMOTE_SPACE,
    createdAt: "2026-07-05T00:00:00.000Z",
    updatedAt: "2026-07-05T00:00:00.000Z",
    ...overrides
  };
}

function datasetWithSkills(skills: SkillCandidate[]): HubDataset {
  const dataset = createEmptyDataset();
  dataset.skills.push(...skills);
  return dataset;
}

const SEARCH = {
  workspaceId: "ws_demo",
  queryEmbedding: [1, 0, 0, 0],
  queryEmbeddingMetadata: REMOTE_SPACE
};

describe("InMemoryHubStore.searchSkillsByEmbedding (D2)", () => {
  it("ranks the catalog by similarity, space-filtered, and returns a promise", async () => {
    const store = new InMemoryHubStore(
      datasetWithSkills([
        makeSkill({ id: "skill_near", embedding: [1, 0, 0, 0] }),
        makeSkill({ id: "skill_mid", embedding: [0.8, 0.6, 0, 0] }),
        makeSkill({ id: "skill_legacy", embeddingMetadata: { ...REMOTE_SPACE, provider: "gemini" } })
      ])
    );
    const hits = await store.searchSkillsByEmbedding(SEARCH);
    expect(hits.map((s) => s.id)).toEqual(["skill_near", "skill_mid"]);
  });

  it("returns an empty list for an empty query embedding without scanning", async () => {
    const store = new InMemoryHubStore(datasetWithSkills([makeSkill({ id: "skill_a" })]));
    expect(await store.searchSkillsByEmbedding({ ...SEARCH, queryEmbedding: [] })).toEqual([]);
  });
});

// ---- Supabase backend (injected client, mocked RPC) — mirrors document-context-semantic.test.ts.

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

type DbRow = Record<string, unknown>;

function dbSkillRow(overrides: Partial<DbRow> & { id: string }): DbRow {
  return {
    workspace_id: "ws_demo",
    project_id: null,
    scope: "global",
    session_id: null,
    actor_id: null,
    name: overrides.id,
    description: "",
    trigger_reason: "",
    status: "active",
    origin: "agent",
    source_receipt_ids: [],
    evidence: {},
    metadata: {},
    draft_manifest: {},
    draft_content: null,
    embedding: [1, 0, 0, 0],
    embedding_metadata: REMOTE_SPACE,
    duplicate_of: null,
    model_provider: null,
    model_name: null,
    draft_prompt_hash: null,
    validation_result: {},
    created_at: "2026-07-05T00:00:00.000Z",
    updated_at: "2026-07-05T00:00:00.000Z",
    ...overrides
  };
}

function makeSupabaseStore(
  respond: (args: Record<string, unknown>) => DbRow[] | Error,
  seedSkills: SkillCandidate[] = []
) {
  const rpcArgs: Array<Record<string, unknown>> = [];
  const rpc = (fn: string, args?: Record<string, unknown>) => {
    if (fn !== "search_skill_candidates_by_embedding") return Promise.resolve({ data: [], error: null });
    rpcArgs.push(args ?? {});
    const outcome = respond(args ?? {});
    if (outcome instanceof Error) return Promise.reject(outcome);
    return Promise.resolve({ data: outcome, error: null });
  };
  const client = { from: () => permissiveBuilder(), rpc } as unknown as SupabaseClient;
  const store = new SupabaseHubStore(datasetWithSkills(seedSkills), {
    url: "https://test.supabase.co",
    serviceRoleKey: "service_role_test_key_not_a_real_secret",
    retrievalEmbeddingProvider: fixedEmbeddingProvider(),
    client
  });
  return { store, rpcArgs };
}

describe("SupabaseHubStore.searchSkillsByEmbedding (D2)", () => {
  it("calls the ANN RPC with the query space, scope, and clamped limit, then maps rows", async () => {
    const { store, rpcArgs } = makeSupabaseStore(() => [dbSkillRow({ id: "skill_hit" })]);
    const hits = await store.searchSkillsByEmbedding({ ...SEARCH, projectId: "proj_serai", limit: 10_000 });

    expect(rpcArgs).toHaveLength(1);
    const args = rpcArgs[0]!;
    expect(args.arg_target_workspace_id).toBe("ws_demo");
    expect(args.arg_target_project_id).toBe("proj_serai");
    expect(args.arg_embedding_provider).toBe(REMOTE_SPACE.provider);
    expect(args.arg_embedding_model).toBe(REMOTE_SPACE.model);
    expect(args.arg_embedding_input_version).toBe(REMOTE_SPACE.inputVersion);
    expect(args.arg_embedding_dims).toBe(REMOTE_SPACE.dims);
    // limit clamped to the tuning cap, never the caller's 10_000.
    expect(args.arg_match_limit).toBe(knobNumber("skillForge.annCandidateLimit"));
    expect(args.arg_include_archived).toBe(false);
    // The query embedding is serialized to a pgvector literal string.
    expect(typeof args.arg_query_embedding).toBe("string");

    expect(hits.map((s) => s.id)).toEqual(["skill_hit"]);
    expect(hits[0]!.embeddingMetadata).toEqual(REMOTE_SPACE);
  });

  it("degrades to the in-memory cosine scan when the RPC fails (surface never bricks)", async () => {
    const { store, rpcArgs } = makeSupabaseStore(
      () => new Error("permission denied for function search_skill_candidates_by_embedding"),
      [makeSkill({ id: "skill_local_near", embedding: [1, 0, 0, 0] }), makeSkill({ id: "skill_local_far", embedding: [0, 1, 0, 0] })]
    );
    const hits = await store.searchSkillsByEmbedding(SEARCH);
    expect(rpcArgs).toHaveLength(1); // RPC attempted once
    // Fell back to the hydrated-dataset scan: nearest local skill first, cross-vector last but present.
    expect(hits.map((s) => s.id)).toEqual(["skill_local_near", "skill_local_far"]);
  });

  it("skips the RPC entirely when there is nothing to embed", async () => {
    const { store, rpcArgs } = makeSupabaseStore(() => []);
    const hits = await store.searchSkillsByEmbedding({ ...SEARCH, queryEmbedding: [] });
    expect(rpcArgs).toHaveLength(0);
    expect(hits).toEqual([]);
  });
});
