import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createBufferingBenchTraceCollector } from "../src/bench-trace/index.js";
import { redactSecretsForEmbedding } from "../src/encryption.js";
import { clearRetrievalCache, resolveRetrievalQueryContext, retrieveForContext } from "../src/retrieval/engine.js";
import { tokenSetsForParts, tokenizePart, tokens } from "../src/retrieval/internal.js";
import { buildSearchableRecords } from "../src/retrieval/records.js";
import { legacyRankRecords } from "./helpers/legacy-rank-records.js";
import { RANKING_INPUT, RANKING_NOW, goldenRankingRecords, rankingFixture, rankingTuning } from "./helpers/retrieval-ranking-fixture.js";
import type { BenchRankedCandidate } from "../src/bench-trace/index.js";
import type { HubDataset } from "../src/types.js";

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(RANKING_NOW);
  clearRetrievalCache();
});
afterEach(() => vi.useRealTimers());

function rankedCandidates(dataset: HubDataset, query: string, idf: number, fusion = 0): BenchRankedCandidate[] {
  const collector = createBufferingBenchTraceCollector();
  retrieveForContext(dataset, { ...RANKING_INPUT, task: query, tuning: rankingTuning(idf, fusion) }, RANKING_NOW, collector);
  const trace = collector.drain()[0];
  if (!trace || trace.payload.kind !== "retrieval.rank") throw new Error("missing rank trace");
  return trace.payload.candidates;
}

function scores(candidate: BenchRankedCandidate) {
  return {
    recordId: candidate.recordId, lexicalRank: candidate.lexicalRank, semanticRank: candidate.semanticRank,
    lexicalScore: candidate.lexicalScore, semanticScore: candidate.semanticScore,
    fusedScore: candidate.fusedScore, finalScore: candidate.finalScore,
    exactMatch: candidate.exactMatch, redactedForEmbedding: candidate.redactedForEmbedding
  };
}

describe("rankRecords", () => {
  it("keeps cached query tokens across a corpus larger than the FIFO cache", () => {
    // Cache eviction depends on distinct strings, not golden-corpus text length. Keep
    // all 5,100 records and both real rankers; the differential tests below cover long,
    // multilingual and credential-shaped contents separately.
    const dataset = rankingFixture(0);
    dataset.memories = Array.from({ length: 5_100 }, (_, index) => ({
      id: `cache_row_${index}`, workspaceId: "ws_demo", projectId: "proj_serai",
      scope: "project" as const, namespace: "cache", subject: `row${index}`,
      content: `entry${index}`, source: "human" as const, confidence: 1,
      createdAt: RANKING_NOW.toISOString()
    }));
    const cached = tokens("cached query sentinel");
    const records = buildSearchableRecords(dataset, RANKING_INPUT, RANKING_NOW);
    expect(records).toHaveLength(5_100);
    expect(new Set(records.map((record) => record.content)).size).toBe(5_100);
    const { query, exactAnchorQuery, slugAnchor, sourceWeights, goal } = resolveRetrievalQueryContext(dataset, {
      ...RANKING_INPUT, task: "approval gate"
    });
    legacyRankRecords(records, query, exactAnchorQuery, slugAnchor, sourceWeights, goal,
      RANKING_NOW, new Map(), new Map());
    expect(tokens("cached query sentinel")).not.toBe(cached);
    const refreshed = tokens("cached query sentinel");
    // Packing context items is unrelated to query-cache eviction. Request no
    // output items, but prove the real engine still ranks all 5,100 records.
    const collector = createBufferingBenchTraceCollector();
    retrieveForContext(dataset, {
      ...RANKING_INPUT, task: "approval gate",
      budget: { ...RANKING_INPUT.budget, maxItems: 0 }
    }, RANKING_NOW, collector);
    const trace = collector.drain()[0];
    if (!trace || trace.payload.kind !== "retrieval.rank") throw new Error("missing rank trace");
    expect(trace.payload.candidates).toHaveLength(5_100);
    expect(tokens("cached query sentinel")).toBe(refreshed);
  });

  it.each([0, 1].flatMap((idf) => [0, 1].map((fusion) => ({ idf, fusion }))))(
    "matches the incumbent's exact ranking bytes on 2,000 records (IDF=$idf, fusion=$fusion)",
    ({ idf, fusion }) => {
      const dataset = rankingFixture();
      const tuning = rankingTuning(idf, fusion);
      const records = buildSearchableRecords(dataset, RANKING_INPUT, RANKING_NOW);
      expect(records).toHaveLength(2_000);
      for (const task of ["approval gate access control", "current production MCP retrieval", "docs/runbooks/bench-anchor-target.md", "İSTANBUL ΟΣ café 東京", "approval xxxxxxxxxxxxxxxxxxxxx"]) {
        const { query, exactAnchorQuery, slugAnchor, sourceWeights, goal } = resolveRetrievalQueryContext(dataset, {
          ...RANKING_INPUT, task, tuning
        });
        const expected = legacyRankRecords(records, query, exactAnchorQuery, slugAnchor, sourceWeights, goal,
          RANKING_NOW, new Map(), new Map(), {}, tuning).ranked.map((item) => scores({
            ...item, recordId: item.record.id, sourceKind: item.record.sourceKind, sourceId: item.record.sourceId, selected: false
          }));
        const actual = rankedCandidates(dataset, task, idf, fusion).map(scores);
        expect(actual).toHaveLength(2_000);
        expect(JSON.stringify(actual), task).toBe(JSON.stringify(expected));
      }
    }, 120_000
  );

  it.each([0, 1])("scores changed records semantically on redacted text (IDF=%i)", (idf) => {
    const dataset = rankingFixture(2);
    const fakeSecret = ["sk", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("-");
    dataset.memories[0]!.subject = "rotation note";
    dataset.memories[0]!.namespace = "operations";
    dataset.memories[0]!.content = `rotate ${fakeSecret}`;
    dataset.memories[1]!.content = "ordinary rotation note";
    const redacted = redactSecretsForEmbedding(dataset.memories[0]!.content);
    expect(redacted.redacted).toBe(true);
    expect(redacted.text).not.toContain(fakeSecret);
    const ranked = rankedCandidates(dataset, "xxxxxxxxxxxxxxxxxxxxx", idf);
    const secretRecord = ranked.find((candidate) => candidate.sourceId === dataset.memories[0]!.id)!;
    expect(secretRecord.lexicalScore).toBeGreaterThan(0);
    expect(secretRecord.semanticScore).toBe(0);
    expect(secretRecord.redactedForEmbedding).toBe(true);
  });

  it.each([0, 1])("keeps missing actors and foreign scopes out of ranking (IDF=%i)", (idf) => {
    const dataset = rankingFixture(3);
    dataset.memories[1]!.workspaceId = "ws_foreign";
    dataset.memories[2]!.projectId = "proj_foreign";
    expect(rankedCandidates(dataset, "approval", idf).map((candidate) => candidate.sourceId)).toEqual([dataset.memories[0]!.id]);
    expect(retrieveForContext(dataset, { ...RANKING_INPUT, actorId: undefined, tuning: rankingTuning(idf) }, RANKING_NOW).items).toEqual([]);
  });
});


describe("tokenSetsForParts", () => {
  it.each([
    ["", ""], ["", "approval MCP"], ["access control", ""],
    ["access", "control"], ["access x", "y control"], ["row", "level"],
    ["service x", "y role"], ["row a", "b level"],
    ["model", "context"], ["service", "role"], ["hash", "linked"],
    ["shared", "context"], ["tool", "routing"], ["approval", "gate"],
    ["control", "plane"], ["semantic", "retrieval"],
    ["CAFÉ", "cafe\u0301 approval"], ["cafe\u0301", "CAFÉ"],
    ["İSTANBUL", "I i İ ı permissions"], ["ΟΣ", "Σ ΣΟΣ ΟΣ"],
    ["ΟΣ\u200D", "ΣΟΣ"], ["東京 日本語", "资料 память München"],
    ["😀 access", "🔥 control"], ["\u0301", "\u0307 access"],
    ["constructor toString", "hasOwnProperty __proto__"],
    ["policies running approved", "memories tests"],
    ...["/", "_", "#", ".", "-", "/_#.-"].flatMap((separator) => [
      [`access${separator}`, `${separator}control`], [`service${separator}`, `${separator}role`]
    ]),
    [" access \n", "\t control "], ["access a", "b control"]
  ])("equals full-string token membership for %j + %j", (head, content) => {
    const expected = new Set(tokens(`${head} ${content}`));
    expect(tokenSetsForParts(head, content)).toEqual(expected);
    expect(tokenSetsForParts(head, content, tokenizePart(content))).toEqual(expected);
  });

  it("equals full-string token membership over every golden corpus record", () => {
    const records = goldenRankingRecords();
    expect(records.length).toBeGreaterThan(200);
    for (const record of records) {
      for (const head of [record.title, `${record.title} ${record.scopePath} ${record.semanticPath}`]) {
        expect(tokenSetsForParts(head, record.content)).toEqual(new Set(tokens(`${head} ${record.content}`)));
      }
      const redacted = redactSecretsForEmbedding(record.content).text;
      expect(tokenSetsForParts(record.title, redacted)).toEqual(new Set(tokens(`${record.title} ${redacted}`)));
    }
  });

  it("equals full-string token membership for 1,000 seeded mixed-script pairs", () => {
    const words = ["access", "control", "x", "service", "role", "MCP", "running", "policies", "cafe\u0301", "CAFÉ", "İ", "ΟΣ", "ΣΟΣ", "東京", "資料", "память", "\u0307", "😀", "__proto__"];
    const separators = [" ", "\n", "\t", "/", "_", "#", ".", "-", "?!", "\u200D"];
    let seed = 0x1002;
    const random = (limit: number) => {
      seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0;
      return seed % limit;
    };
    const part = () => Array.from({ length: random(12) }, () => words[random(words.length)]!).join(separators[random(separators.length)]);
    for (let index = 0; index < 1_000; index += 1) {
      const head = part(), content = part();
      expect(tokenSetsForParts(head, content)).toEqual(new Set(tokens(`${head} ${content}`)));
    }
  });

  it("can reuse a content part across heads without sharing mutable result sets", () => {
    const content = "control approval gate CAFÉ MCP";
    const prepared = tokenizePart(content);
    const first = tokenSetsForParts("access", content, prepared);
    first.clear();
    for (const head of ["access", "model", "", "row level"]) {
      expect(tokenSetsForParts(head, content, prepared)).toEqual(new Set(tokens(`${head} ${content}`)));
    }
  });
});

describe("tokenizePart", () => {
  it("records the surviving, light-stemmed edge base tokens and the expanded set", () => {
    const part = tokenizePart("x Approval   control-plane policies y");
    expect(part.first).toBe("approval");
    expect(part.last).toBe("policy");
    expect(part.expanded).toEqual(new Set(tokens("x Approval   control-plane policies y")));
  });

  it.each(["", "   ", "x - y", "\u0301 \u0307"])("has no edge tokens for %j", (value) => {
    const part = tokenizePart(value);
    expect(part.first).toBeUndefined();
    expect(part.last).toBeUndefined();
    expect(part.expanded.size).toBe(0);
    expect(tokenSetsForParts(value, "approval")).toEqual(new Set(tokens(`${value} approval`)));
  });

  it("reuses one part per string and evicts the oldest past 7,500 entries", () => {
    const value = "part cache sentinel";
    // Fill the FIFO with fresh entries first, so the sentinel's position does not depend on
    // whatever earlier tests left cached.
    for (let index = 0; index < 7_500; index += 1) tokenizePart(`part cache prefill ${index}`);
    const first = tokenizePart(value);
    expect(tokenizePart(value)).toBe(first);
    for (let index = 0; index < 7_499; index += 1) tokenizePart(`part cache filler ${index}`);
    expect(tokenizePart(value)).toBe(first);
    tokenizePart("part cache filler last");
    const refreshed = tokenizePart(value);
    expect(refreshed).not.toBe(first);
    expect(refreshed).toEqual(first);
  });

  it("is not mutated by the token sets built from it", () => {
    const content = "approval gate MCP";
    const part = tokenizePart(content);
    const snapshot = new Set(part.expanded);
    const built = tokenSetsForParts("model", content);
    built.add("injected");
    expect(part.expanded).toEqual(snapshot);
    expect(tokenSetsForParts("model", content)).toEqual(new Set(tokens(`model ${content}`)));
  });
});
