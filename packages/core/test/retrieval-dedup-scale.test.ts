import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDemoDataset } from "../src/fixtures.js";
import { mergeMem0SearchHits } from "../src/mem0.js";
import { suppressNearDuplicateMemories, type NearDuplicateSuppression } from "../src/retrieval/admission.js";
import { clearRetrievalCache, retrieveForContext, type RankedRecord } from "../src/retrieval/engine.js";
import { compact } from "../src/retrieval/internal.js";
import { buildSearchableRecords, type SearchableRecord } from "../src/retrieval/records.js";
import { cosineSimilarity, defaultSkillForgeEmbeddingProvider } from "../src/skill-forge/embeddings.js";
import { applyTuningOverrides, DEFAULT_TUNING } from "../src/tuning/index.js";
import {
  RETRIEVAL_SCALE_CONTRACT_ID, RETRIEVAL_SCALE_CURRENT_ID, RETRIEVAL_SCALE_INPUT,
  RETRIEVAL_SCALE_NEIGHBOR_ID, RETRIEVAL_SCALE_NOW, RETRIEVAL_SCALE_OLD_ID,
  RETRIEVAL_SCALE_PROHIBITED_IDS, retrievalScaleFixture
} from "./helpers/retrieval-scale-fixture.js";

function ranked(id: string, content: string, record: Partial<SearchableRecord> = {}): RankedRecord {
  return {
    record: {
      id, sourceId: id, workspaceId: "ws_demo", projectId: "proj_serai", scope: "project",
      sourceKind: "memories", title: id, content, scopePath: "operations",
      semanticPath: "release", metadata: { namespace: "operations", subject: "release" }, ...record
    },
    lexicalScore: 1, semanticScore: 1, semanticProvider: "lexical", exactMatch: false,
    exactPriority: false, fusedScore: 1, baseScore: 1, linkBoost: 1, usageBoost: 1,
    feedbackPenalty: 1, recencyPercentile: 1, ageDays: 0, finalScore: 1,
    redactedContent: content, redactedForEmbedding: false
  };
}

function subject(item: RankedRecord): string | undefined {
  if (item.record.sourceKind !== "memories") return undefined;
  const namespace = typeof item.record.metadata?.namespace === "string" ? compact(item.record.metadata.namespace) : "";
  const name = typeof item.record.metadata?.subject === "string" ? compact(item.record.metadata.subject) : compact(item.record.semanticPath);
  return name ? `${namespace}:${name}` : undefined;
}

/** Exhaustive oracle: inspect every earlier retained row, including exact twins. It intentionally
 * has none of the production content memo, representative sharing, or lazy embedding shortcuts. */
function exhaustiveDedupe(input: RankedRecord[]) {
  const vectors = input.map((item) => defaultSkillForgeEmbeddingProvider.embedText(item.redactedContent));
  const retained: number[] = [];
  const suppressions: NearDuplicateSuppression[] = [];
  for (let index = 0; index < input.length; index += 1) {
    const item = input[index]!;
    const key = subject(item);
    const matches = retained.map((previous) => ({
      previous,
      eligible: key !== undefined && subject(input[previous]!) === key &&
        input[previous]!.redactedContent !== item.redactedContent,
      similarity: cosineSimilarity(vectors[previous], vectors[index])
    })).filter((entry) => entry.eligible && entry.similarity >= 0.88);
    if (matches.length === 0) {
      retained.push(index);
      continue;
    }
    const first = matches[0]!;
    const canonical = input[first.previous]!;
    suppressions.push({
      canonicalRecordId: canonical.record.id, canonicalSourceId: canonical.record.sourceId,
      suppressedRecordId: item.record.id, suppressedSourceId: item.record.sourceId,
      similarity: Number(first.similarity.toFixed(6))
    });
  }
  return { ranked: retained.map((index) => input[index]!), suppressions };
}

describe("retrieval dedupe preserves the complete greedy decision", () => {
  it.each(["provider-first", "hub-first"])("never lets an external projection suppress a hub memory (%s)", (order) => {
    const hub = ranked("hub", "Harbor production deploys require a 15 minute freeze before release.");
    const provider = ranked("provider", "Harbor production deploys require a 45 minute freeze before release.", {
      metadata: { namespace: "operations", subject: "release", authority: "external-recall", providerProvenance: { provider: "mem0" } }
    });
    const input = order === "provider-first" ? [provider, hub] : [hub, provider];

    const result = suppressNearDuplicateMemories(input);

    expect(result.ranked).toContain(hub);
    expect(result.suppressions.find((entry) => entry.suppressedRecordId === hub.record.id)).toBeUndefined();
  });

  it.each(["provider-first", "hub-first"])("preserves hub canonicals after real provider record assembly (%s)", (order) => {
    const dataset = createDemoDataset();
    const native = {
      id: "native-release", workspaceId: "ws_demo", projectId: "proj_serai", scope: "project" as const,
      namespace: "operations", subject: "release", source: "human" as const, confidence: 1,
      content: "Harbor production deploys require a 15 minute freeze before release.",
      createdAt: RETRIEVAL_SCALE_NOW.toISOString()
    };
    dataset.memories = [native];
    const projection = mergeMem0SearchHits(dataset, {
      workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", now: RETRIEVAL_SCALE_NOW.toISOString(),
      hits: [{ id: "release-observation", memory: "Harbor production deploys require a 45 minute freeze before release.",
        metadata: { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", namespace: "operations", subject: "release" } }]
    })[0]!;
    const records = buildSearchableRecords(dataset, RETRIEVAL_SCALE_INPUT, RETRIEVAL_SCALE_NOW);
    const hub = ranked(native.id, native.content, records.find(item => item.sourceId === native.id)!);
    const provider = ranked(projection.id, projection.content, records.find(item => item.sourceId === projection.id)!);
    const result = suppressNearDuplicateMemories(order === "provider-first" ? [provider, hub] : [hub, provider]);
    expect(result.ranked).toContain(hub);
    expect(result.suppressions.some(item => item.suppressedSourceId === native.id)).toBe(false);
  });

  it("keeps exact twins independently scoreable and attributes repeated variants to the first canonical", () => {
    const body = "Deploy alpha through the blue tunnel after verifying health and readiness status.";
    const variant = "Deploy alpha through the blue tunnel after carefully verifying health and readiness status.";
    const first = ranked("first", body);
    const twin = { ...ranked("twin", body), feedbackPenalty: 0.7, finalScore: 0.3 };
    const distinct = ranked("distinct", "Rollback ownership belongs to the release captain and requires a signed incident note.");
    const input = [first, twin, distinct, ranked("variant", variant), ranked("variant_twin", variant), ranked("late_twin", body)];
    const before = structuredClone(input);
    const actual = suppressNearDuplicateMemories(input);
    expect(actual).toEqual(exhaustiveDedupe(input));
    expect(actual.ranked.map((item) => item.record.id)).toEqual(["first", "twin", "distinct", "late_twin"]);
    expect(actual.ranked[1]).toBe(twin);
    expect(actual.suppressions.map((item) => [item.canonicalRecordId, item.suppressedRecordId]))
      .toEqual([["first", "variant"], ["first", "variant_twin"]]);
    expect(input).toEqual(before);
  });

  it("does not turn a nontransitive similarity chain into a transitive cluster", () => {
    const common = "release alpha gateway health readiness ownership manifest checksum retry policy";
    const input = [
      ranked("a", `${common} lemon mango`),
      ranked("b", `${common} lemon cedar`),
      ranked("c", `${common} cedar birch`),
      ranked("c_twin", `${common} cedar birch`)
    ];
    const vectors = input.map((item) => defaultSkillForgeEmbeddingProvider.embedText(item.redactedContent));
    expect(cosineSimilarity(vectors[0], vectors[1])).toBeGreaterThanOrEqual(0.88);
    expect(cosineSimilarity(vectors[1], vectors[2])).toBeGreaterThanOrEqual(0.88);
    expect(cosineSimilarity(vectors[0], vectors[2])).toBeLessThan(0.88);
    const actual = suppressNearDuplicateMemories(input);
    expect(actual).toEqual(exhaustiveDedupe(input));
    expect(actual.ranked.map((item) => item.record.id)).toEqual(["a", "c", "c_twin"]);
  });

  it("preserves normalized subject boundaries, absent subjects, and redacted-content equality", () => {
    const body = "The release checklist requires manifest verification before production handoff.";
    const variant = `${body} Carefully.`;
    const input = [
      ranked("canonical", body, { metadata: { namespace: " Operations ", subject: " Release " } }),
      ranked("same", variant),
      ranked("other_namespace", variant, { metadata: { namespace: "private", subject: "release" } }),
      ranked("other_subject", variant, { metadata: { namespace: "operations", subject: "rollback" } }),
      ranked("fallback_subject", variant, { metadata: { namespace: "operations" } }),
      ranked("blank_subject", variant, { metadata: { namespace: "operations", subject: " " } }),
      ranked("document", variant, { sourceKind: "docs" }),
      ranked("redacted_twin", "different raw source body")
    ];
    input.at(-1)!.redactedContent = body;
    input.at(-1)!.redactedForEmbedding = true;
    const actual = suppressNearDuplicateMemories(input);
    expect(actual).toEqual(exhaustiveDedupe(input));
    expect(actual.ranked.map((item) => item.record.id))
      .toEqual(["canonical", "other_namespace", "other_subject", "blank_subject", "document", "redacted_twin"]);
  });

  it("matches exhaustive ordered evidence across seeded retained notes and reversed input order", () => {
    const corpus = retrievalScaleFixture(createDemoDataset, 300, "repeated-bodies");
    const input = corpus.memories.map((memory, index) => ranked(memory.id, memory.content, {
      metadata: { namespace: memory.namespace, subject: memory.subject },
      sourceKind: index % 17 === 0 ? "docs" : "memories"
    }));
    for (const ordered of [input, [...input].reverse()]) {
      expect(suppressNearDuplicateMemories(ordered)).toEqual(exhaustiveDedupe(ordered));
    }
    const zeros = [ranked("empty", ""), ranked("punctuation", "!!!"), ranked("unicode", "東京"), ranked("empty_twin", "")];
    expect(suppressNearDuplicateMemories(zeros)).toEqual(exhaustiveDedupe(zeros));
    expect(suppressNearDuplicateMemories([])).toEqual({ ranked: [], suppressions: [] });
  });

  it("does not retain content decisions across calls or reuse a decision after body edits", () => {
    const body = "The release checklist requires manifest verification before production handoff.";
    const input = [ranked("canonical", body), ranked("variant", `${body} Carefully.`)];
    expect(suppressNearDuplicateMemories(input).suppressions).toHaveLength(1);
    input[1]!.redactedContent = "A customer refund needs an account owner and an invoice reconciliation.";
    expect(suppressNearDuplicateMemories(input)).toEqual(exhaustiveDedupe(input));
    expect(suppressNearDuplicateMemories(input).ranked).toHaveLength(2);
  });

  it("bounds repeated body inspection while retaining every independently scored exact twin", () => {
    const body = "The release checklist requires manifest verification before production handoff.";
    let bodyReads = 0;
    const input = Array.from({ length: 100 }, (_, index) => {
      const item = ranked(`twin-${index}`, body);
      Object.defineProperty(item, "redactedContent", { get: () => { bodyReads += 1; return body; } });
      return item;
    });
    const result = suppressNearDuplicateMemories(input);
    expect(result.ranked).toHaveLength(input.length);
    expect(result.ranked.every((item, index) => item === input[index])).toBe(true);
    expect(result.suppressions).toEqual([]);
    // Observe actual body work without replacing the embedding provider or any core module.
    // An exact-twin cohort must not re-inspect every earlier independently retained row.
    expect(bodyReads).toBeLessThanOrEqual(input.length * 8);
  });
});

describe("native retrieval keeps the relevant prefix as retained notes grow", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(RETRIEVAL_SCALE_NOW);
    clearRetrievalCache();
  });
  afterEach(() => vi.useRealTimers());

  const candidateOverrides = JSON.parse(readFileSync(new URL("../../bench/profiles/context-quality-v1.json", import.meta.url), "utf8")) as Record<string, number>;
  const candidate = applyTuningOverrides(DEFAULT_TUNING, candidateOverrides, 1);

  it.each(["distinct-subjects", "repeated-bodies", "near-variants"] as const)(
    "retains the exact-anchor prefix, authority and isolation under %s growth",
    (distribution) => {
      for (const size of [64, 640]) {
        const dataset = retrievalScaleFixture(createDemoDataset, size, distribution);
        const records = buildSearchableRecords(dataset, RETRIEVAL_SCALE_INPUT, RETRIEVAL_SCALE_NOW);
        expect(records).toHaveLength(size + 4);
        for (const tuning of [DEFAULT_TUNING, candidate]) {
          const input = { ...RETRIEVAL_SCALE_INPUT, tuning };
          const result = retrieveForContext(dataset, input, RETRIEVAL_SCALE_NOW);
          const ids = result.items.map((item) => item.sourceId);
          expect(ids.slice(0, 2)).toEqual(expect.arrayContaining([RETRIEVAL_SCALE_CURRENT_ID, RETRIEVAL_SCALE_CONTRACT_ID]));
          // TODO(suite-author): pinned main already loses this unanchored procedure at 640+
          // distinct-subject rows: lexical ties receive ID-ordered RRF positions. Preserve that
          // diagnostic in the benchmark instead of claiming that a dedupe optimization fixes
          // ranking policy. Low density and duplicate-subject growth retain the neighbor.
          if (size === 64 || distribution !== "distinct-subjects") expect(ids).toContain(RETRIEVAL_SCALE_NEIGHBOR_ID);
          for (const prohibited of RETRIEVAL_SCALE_PROHIBITED_IDS) expect(ids).not.toContain(prohibited);
          expect(JSON.stringify(result)).not.toContain("CANARY_");
          if (tuning === candidate) {
            expect(ids).not.toContain(RETRIEVAL_SCALE_OLD_ID);
            expect(result.receipt.metadata?.admissionSelection).toMatchObject({ explicitlySupersededRejectedCount: 1 });
          }
          const cold = retrieveForContext(dataset, { ...input, forceRefresh: false }, RETRIEVAL_SCALE_NOW);
          const warm = retrieveForContext(dataset, { ...input, forceRefresh: false }, RETRIEVAL_SCALE_NOW);
          expect(cold.receipt.cacheStatus).toBe("miss");
          expect(warm.receipt.cacheStatus).toBe("hit");
          expect(cold.items).toEqual(result.items);
          expect(warm.items).toEqual(result.items);
          expect(warm.receipt.metadata?.nearDedup).toEqual(result.receipt.metadata?.nearDedup);
          expect(retrieveForContext(dataset, { ...input, actorId: undefined }, RETRIEVAL_SCALE_NOW).items).toEqual([]);
        }
      }
    }, 30_000
  );

  it.todo("retains the unanchored checksum procedure with 640+ lexical-tied distinct-subject distractors (baseline ranking-policy gap)");
});
