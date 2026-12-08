import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createBufferingBenchTraceCollector } from "../src/bench-trace/index.js";
import { clearRetrievalCache, retrieveForContext } from "../src/retrieval/engine.js";
import { tokenSetsForParts, tokens } from "../src/retrieval/internal.js";
import type { BenchRankedCandidate } from "../src/bench-trace/index.js";
import { RANKING_INPUT, RANKING_NOW, rankingFixture, rankingTuning } from "./helpers/retrieval-ranking-fixture.js";

describe("normalized retrieval expansions", () => {
  it.each([
    ["access", ["acces", "audience", "grant", "permission", "read", "view", "viewer", "visibility"]],
    ["grounding", ["ground", "context", "recall", "retrieval", "search"]],
    ["restricted", ["restrict", "private", "confidential"]]
  ])("looks up the synonym group for stem-sensitive token %s", (token, expected) => {
    expect(tokens(token)).toEqual(expect.arrayContaining(expected));
  });

  it("stems base tokens once while normalizing raw acronym expansions once", () => {
    expect(tokens("access")).toContain("acces");
    expect(tokens("access")).not.toContain("acce");
    expect(tokens("acl")).toContain("acces");
  });

  it.each([
    ["access", "acces", "acce"],
    ["classes", "class", "clas"],
    ["processing", "proces", "proc"],
    ["crossed", "cross", "cros"]
  ])("normalizes the base token %s exactly once", (word, canonical, twiceStemmed) => {
    expect(tokens(word)).toContain(canonical);
    expect(tokens(word)).not.toContain(twiceStemmed);
  });

  it.each([
    ["approval", ["approval", "gate", "policy", "review"]],
    ["ledger", ["ledger", "audit", "provenance", "receipt"]],
    ["plain", ["plain"]]
  ])("preserves ordered output for the unaffected token %s", (word, expected) => {
    expect(tokens(word)).toEqual(expected);
  });

  it("unions normalized synonym-key collisions without duplicates", () => {
    // Query recall alone: combining it with memories would hide an overwritten recall group.
    expect(tokens("recall")).toEqual(["recall", "context", "ground", "retrieval", "search", "memory", "remember"]);
    expect(tokens("memories")).toEqual(["memory", "recall", "remember"]);
    const first = tokens("recall memories recall");
    expect(new Set(first).size).toBe(first.length);
    expect(tokens("recall memories recall")).toEqual(first);
  });

  it("keeps whole and split record tokenization equivalent", () => {
    const head = "ACL grounding";
    const content = "restricted access control";

    expect(tokenSetsForParts(head, content)).toEqual(new Set(tokens(`${head} ${content}`)));
  });

  it("preserves phrase expansion and safe empty/prototype-key handling", () => {
    expect(tokens("access control")).toEqual(expect.arrayContaining(["acl", "permission", "audience", "grant"]));
    expect(tokens("")).toEqual([]);
    expect(() => tokens("constructor toString __proto__")).not.toThrow();
  });
});

describe("normalized synonym expansion in ranking", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(RANKING_NOW);
    clearRetrievalCache();
  });
  afterEach(() => vi.useRealTimers());

  function candidates(query: string, linkedContent: string, idf: number): BenchRankedCandidate[] {
    const dataset = rankingFixture(2);
    const [decoy, linked] = dataset.memories as [typeof dataset.memories[number], typeof dataset.memories[number]];
    const createdAt = RANKING_NOW.toISOString();
    Object.assign(decoy, { namespace: "ops", subject: "alpha note", content: "General billing desk notes.", createdAt });
    Object.assign(linked, { namespace: "ops", subject: "bravo note", content: linkedContent, createdAt });
    const collector = createBufferingBenchTraceCollector();
    retrieveForContext(dataset, { ...RANKING_INPUT, task: query, tuning: rankingTuning(idf) }, RANKING_NOW, collector);
    const trace = collector.drain()[0];
    if (!trace || trace.payload.kind !== "retrieval.rank") throw new Error("missing rank trace");
    return trace.payload.candidates;
  }

  it.each([0, 1].flatMap((idf) => [
    { query: "access", content: "Audience rules for the billing desk.", idf },
    { query: "acl", content: "Access rules for the billing desk.", idf }
  ]))("links $query to its literal record without boosting a decoy (IDF=$idf)", ({ query, content, idf }) => {
    const ranked = candidates(query, content, idf);
    const decoy = ranked.find((candidate) => candidate.sourceId.endsWith("00000"));
    const linked = ranked.find((candidate) => candidate.sourceId.endsWith("00001"));

    expect(linked).toBeDefined();
    expect(decoy).toBeDefined();
    expect(decoy!.lexicalScore).toBe(0);
    expect(linked!.lexicalScore).toBeGreaterThan(decoy!.lexicalScore);
    expect(ranked[0]!.sourceId).toBe(linked!.sourceId);
  });
});
