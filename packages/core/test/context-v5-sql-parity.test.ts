import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createDemoDataset } from "../src/fixtures.js";
import {
  buildSearchableRecords,
  retrieveForContextFromSqlRows
} from "../src/retrieval.js";
import { DEFAULT_TUNING } from "../src/tuning/index.js";
import type { HubTuning } from "../src/tuning/index.js";
import type { HubDataset } from "../src/types.js";

const migration = readFileSync(
  new URL("../../../supabase/migrations/20260718143000_context_v5_retrieval_parity.sql", import.meta.url),
  "utf8"
);
const retrievalRuntime = readFileSync(new URL("../src/supabase/retrieval-runtime.ts", import.meta.url), "utf8");
const supabaseStore = readFileSync(new URL("../src/supabase-store.ts", import.meta.url), "utf8");
const NOW = new Date("2026-07-18T12:00:00.000Z");

function idfTuning(): HubTuning {
  const knob = DEFAULT_TUNING.knobs["retrieval.lexicalIdfEnabled"]!;
  return {
    tuningVersion: `${DEFAULT_TUNING.tuningVersion}+context-v5-sql-idf`,
    knobs: {
      ...DEFAULT_TUNING.knobs,
      "retrieval.lexicalIdfEnabled": { ...knob, value: 1 }
    }
  };
}

function idfDataset(): HubDataset {
  const dataset = createDemoDataset();
  dataset.contextSources = [];
  dataset.documents = [];
  dataset.documentRevisions = [];
  dataset.documentChunks = [];
  dataset.memories = [];
  dataset.facts = [];
  dataset.worklogEntries = [];
  dataset.receipts = [];
  dataset.compactionArtifacts = [];
  dataset.integrations = [];
  dataset.mcpConnections = [];
  dataset.hookEvents = [];
  dataset.scratchpadNotes = [];
  dataset.skills = [];
  dataset.skillImprovements = [];
  dataset.tools = [];
  dataset.resourceVersions = [];
  const add = (id: string, content: string) => dataset.memories.push({
    id,
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    namespace: "context-v5-sql-idf",
    subject: id,
    content,
    source: "human",
    confidence: 1,
    createdAt: NOW.toISOString()
  });
  add("a_common_target", "commion");
  add("z_rare_target", "rarion");
  for (let index = 0; index < 6; index += 1) add(`common_${index}`, "commion");
  add("filler_0", "unrelated alpha");
  add("filler_1", "unrelated beta");
  return dataset;
}

describe("context-v5 SQL retrieval parity migration", () => {
  it("authors the 20-argument forward-only RPC with relative-score and IDF branches", () => {
    const sql = migration.replace(/\s+/g, " ");
    expect(sql).toContain("AUTHORED ONLY, NOT APPLIED BY THIS CHANGE");
    expect(sql).toContain("arg_fusion_mode integer default 0");
    expect(sql).toContain("arg_lexical_idf_enabled boolean default false");
    expect(sql).toContain("case when coalesce(arg_fusion_mode, 0) = 1 then 1 else 0 end as fusion_mode");
    expect(sql).toContain("when normalized.fusion_mode = 1 and normalized.pure_semantic_escape");
    expect(sql).toContain("(normalized.relative_lexical_score + normalized.relative_semantic_score) * normalized.source_weight");
    expect(sql).toContain("lexical_idf_terms as");
    expect(sql).toContain("frequency.document_frequency + 0.5");
    expect(sql).toContain("the score authority");
    expect(sql).toContain(
      "drop function if exists public.hybrid_retrieve_embeddings( text, vector, uuid, uuid, integer, integer, jsonb, uuid, uuid, boolean, uuid[], text, double precision, double precision, uuid, integer, text, boolean )"
    );
    expect(sql).toContain("revoke execute on function public.hybrid_retrieve_embeddings(");
    expect(sql).toContain("grant execute on function public.hybrid_retrieve_embeddings(");
  });

  it("threads both parity knobs through every hybrid RPC caller", () => {
    const source = `${retrievalRuntime}\n${supabaseStore}`;
    const rpcCallCount = source.split("await callHybridRetrievalRpc(").length - 1;
    expect(rpcCallCount).toBe(3);
    expect(source.split("arg_fusion_mode: knobNumber(\"retrieval.fusionMode\"").length - 1).toBe(rpcCallCount);
    expect(source.split("arg_lexical_idf_enabled: knobNumber(\"retrieval.lexicalIdfEnabled\"").length - 1)
      .toBe(rpcCallCount);
  });

  it("keeps TypeScript IDF authoritative even when SQL fused rows prefer the common term", () => {
    const dataset = idfDataset();
    const input = {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex" as const,
      task: "rarion commion",
      budget: { tier: "custom" as const, maxItems: 10, maxTokens: 20_000, perSourceSoftCap: 1 },
      forceRefresh: true,
      tuning: idfTuning()
    };
    const recordIds = new Map(
      buildSearchableRecords(dataset, input, NOW).map((record) => [record.sourceId, record.id])
    );
    const result = retrieveForContextFromSqlRows(dataset, input, [
      {
        id: "00000000-0000-4000-8000-000000000501",
        source_metadata: { retrievalRecordId: recordIds.get("a_common_target")! },
        lexical_score: 1,
        semantic_score: 0,
        fused_relevance: 999
      },
      {
        id: "00000000-0000-4000-8000-000000000502",
        source_metadata: { retrievalRecordId: recordIds.get("z_rare_target")! },
        lexical_score: 0.001,
        semantic_score: 0,
        fused_relevance: 0.001
      }
    ], NOW);
    const ids = result.items.map((item) => item.sourceId);

    expect(ids.indexOf("z_rare_target")).toBeLessThan(ids.indexOf("a_common_target"));
    expect(result.receipt.metadata).toMatchObject({
      execution: "supabase_pgvector_rpc",
      tsLexicalIdfAuthoritative: true,
      sqlRows: 2
    });
  });
});
