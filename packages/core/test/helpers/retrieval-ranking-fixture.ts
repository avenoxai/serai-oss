import { readdirSync, readFileSync } from "node:fs";
import { createDemoDataset } from "../../src/fixtures.js";
import { buildSearchableRecords, type SearchableRecord } from "../../src/retrieval/records.js";
import { DEFAULT_TUNING } from "../../src/tuning/defaults.js";
import type { HubTuning } from "../../src/tuning/types.js";
import type { ContextBundleInput, HubDataset } from "../../src/types.js";

export const RANKING_NOW = new Date("2026-09-23T12:00:00.000Z");
export const RANKING_INPUT = {
  workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "codex",
  forceRefresh: true,
  budget: { tier: "custom", maxItems: 20, maxTokens: 8_000, perSourceSoftCap: 1, budgetMode: "content" }
} satisfies ContextBundleInput;

export function rankingTuning(idf: number, fusion = 0): HubTuning {
  return {
    ...DEFAULT_TUNING,
    knobs: {
      ...DEFAULT_TUNING.knobs,
      "retrieval.lexicalIdfEnabled": { ...DEFAULT_TUNING.knobs["retrieval.lexicalIdfEnabled"]!, value: idf },
      "retrieval.fusionMode": { ...DEFAULT_TUNING.knobs["retrieval.fusionMode"]!, value: fusion }
    }
  };
}

let goldenRankingTemplates: SearchableRecord[] | undefined;

export function goldenRankingRecords(): SearchableRecord[] {
  // The corpus files are immutable inputs for this spec. Copy templates for each
  // caller so ranking cannot leak mutable record state across fresh datasets.
  if (goldenRankingTemplates) return structuredClone(goldenRankingTemplates);
  const corpusDir = new URL("../../../bench/corpus/public/", import.meta.url);
  goldenRankingTemplates = readdirSync(corpusDir).filter((name) => name.endsWith(".json")).sort().flatMap((name) => {
    const scenario = JSON.parse(readFileSync(new URL(name, corpusDir), "utf8")) as {
      dataset: { nowIso: string; overlay?: Partial<HubDataset> };
    };
    const dataset = createDemoDataset();
    for (const [key, rows] of Object.entries(scenario.dataset.overlay ?? {})) {
      if (Array.isArray(rows)) (dataset[key as keyof HubDataset] as unknown[]).push(...rows);
    }
    return buildSearchableRecords(dataset, RANKING_INPUT, new Date(scenario.dataset.nowIso));
  });
  return structuredClone(goldenRankingTemplates);
}

export function rankingFixture(size = 2_000): HubDataset {
  const dataset = createDemoDataset();
  for (const key of [
    "contextSources", "documents", "documentRevisions", "documentChunks", "memories", "facts",
    "worklogEntries", "receipts", "compactionArtifacts", "integrations", "mcpConnections",
    "hookEvents", "scratchpadNotes", "skills", "skillImprovements", "tools", "resourceVersions"
  ] as const) dataset[key] = [];
  // Empty scoped fixtures need no golden corpus parsing.
  if (size === 0) return dataset;
  const templates = goldenRankingRecords();
  const fakeSecret = ["sk", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("-");
  dataset.memories = Array.from({ length: size }, (_, index) => {
    const template = templates[(index * 37) % templates.length]!;
    return {
      id: `rank_fixture_${String(index).padStart(5, "0")}`,
      workspaceId: "ws_demo", projectId: "proj_serai", scope: "project" as const,
      namespace: template.scopePath,
      subject: `${template.title} ${index % 31}`,
      content: `${template.content}\nCorpus row ${index}.${index % 79 === 0 ? ` Rotate ${fakeSecret}.` : ""}`,
      source: "human" as const, confidence: 1,
      createdAt: new Date(RANKING_NOW.getTime() - (index % 365) * 86_400_000).toISOString()
    };
  });
  return dataset;
}
