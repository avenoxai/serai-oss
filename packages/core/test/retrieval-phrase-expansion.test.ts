import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createBufferingBenchTraceCollector } from "../src/bench-trace/index.js";
import { clearRetrievalCache, retrieveForContext } from "../src/retrieval/engine.js";
import { tokenSetsForParts, tokens } from "../src/retrieval/internal.js";
import { RANKING_INPUT, RANKING_NOW, rankingFixture, rankingTuning } from "./helpers/retrieval-ranking-fixture.js";
import type { BenchRankedCandidate } from "../src/bench-trace/index.js";

// Phrase pairs are looked up on LIGHT-STEMMED base tokens, so a phrase whose surface words stem
// ("access" -> "acces", "linked" -> "link", "routing" -> "rout", "shared" -> "shar") never matched
// its own table key and its boost silently did nothing. `spaced` puts a two-letter word between the
// pair (one-letter words are dropped before pairing), so it carries the same words and synonyms
// without forming the phrase: whatever `phrase` has beyond it is the phrase expansion's own work.
const STEM_SENSITIVE_PHRASES = [
  // Permission now comes from access synonyms even without adjacency; ACL still isolates the phrase.
  { phrase: "access control", spaced: "access zz control", expansions: ["acl", "permission", "audience", "grant"], query: "acl" },
  { phrase: "hash linked", spaced: "hash zz linked", expansions: ["receipt", "ledger", "provenance"], query: "ledger" },
  { phrase: "tool routing", spaced: "tool zz routing", expansions: ["tool", "connector", "policy", "approval"], query: "approval" },
  { phrase: "shared context", spaced: "shared zz context", expansions: ["context", "memory", "retrieval"], query: "memory" }
];

/** The expansions only the adjacent pair can add — non-empty, or the assertions below are vacuous. */
function phraseOnlyExpansions(entry: (typeof STEM_SENSITIVE_PHRASES)[number]): string[] {
  const spaced = new Set(tokens(entry.spaced));
  return entry.expansions.filter((expansion) => !spaced.has(expansion));
}

describe("phrase expansion over light-stemmed tokens", () => {
  it.each(STEM_SENSITIVE_PHRASES)("fires for $phrase", (entry) => {
    const phraseOnly = phraseOnlyExpansions(entry);
    expect(phraseOnly.length).toBeGreaterThan(0);
    expect(tokens(entry.phrase)).toEqual(expect.arrayContaining(entry.expansions));
  });

  it.each(STEM_SENSITIVE_PHRASES)("fires for $phrase across the head/content junction", (entry) => {
    const [head, content] = entry.phrase.split(" ") as [string, string];
    expect([...tokenSetsForParts(head, content)]).toEqual(expect.arrayContaining(entry.expansions));
  });

  it.each([
    ["Access-Control", "access control"],
    ["hash_linked", "hash linked"],
    ["tool/routing", "tool routing"],
    ["shared.context", "shared context"],
    // Matching on the stemmed pair is the fix, so an inflection that stems to the same pair fires too.
    ["tool routes", "tool routing"],
    ["hash links", "hash linked"]
  ])("fires for the separator or inflected form %j like %j", (variant, phrase) => {
    const entry = STEM_SENSITIVE_PHRASES.find((candidate) => candidate.phrase === phrase)!;
    expect(tokens(variant)).toEqual(expect.arrayContaining(entry.expansions));
  });

  it.each([
    // Exact output before the fix. These keys are stem-invariant, so matching on stemmed forms must
    // leave them byte-identical (order included: queryTokens order feeds the IDF sums).
    ["approval gate", ["approval", "gate", "policy", "review"]],
    ["control plane", ["control", "plane", "hub", "policy", "receipt", "context"]],
    ["model context", ["model", "context", "ground", "recall", "retrieval", "search", "mcp", "tool", "connector"]],
    ["row level", ["row", "level", "rls", "security", "permission"]],
    ["semantic retrieval", ["semantic", "retrieval", "context", "ground", "recall", "search"]],
    ["service role", ["service", "role", "supabase", "database", "permission"]]
  ])("leaves the stem-invariant phrase %j byte-identical", (phrase, expected) => {
    expect(tokens(phrase)).toEqual(expected);
  });

  it("does not pair words that are not adjacent", () => {
    for (const entry of STEM_SENSITIVE_PHRASES) {
      for (const expansion of phraseOnlyExpansions(entry)) expect(tokens(entry.spaced)).not.toContain(expansion);
    }
  });
});

describe("phrase expansion in ranking", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(RANKING_NOW);
    clearRetrievalCache();
  });
  afterEach(() => vi.useRealTimers());

  function candidates(phrase: string, spaced: string, query: string, idf: number): BenchRankedCandidate[] {
    const dataset = rankingFixture(2);
    // The phrase row takes the LOSING id (ties break on id) and both rows share one timestamp, so it
    // can only lead the ranking on the evidence its phrase expansion adds.
    const [withoutPhrase, withPhrase] = dataset.memories as [typeof dataset.memories[number], typeof dataset.memories[number]];
    const createdAt = RANKING_NOW.toISOString();
    Object.assign(withoutPhrase, { namespace: "ops", subject: "alpha note", content: `Notes on ${spaced} for the billing desk.`, createdAt });
    Object.assign(withPhrase, { namespace: "ops", subject: "bravo note", content: `Notes on ${phrase} for the billing desk.`, createdAt });
    const collector = createBufferingBenchTraceCollector();
    retrieveForContext(dataset, { ...RANKING_INPUT, task: query, tuning: rankingTuning(idf) }, RANKING_NOW, collector);
    const trace = collector.drain()[0];
    if (!trace || trace.payload.kind !== "retrieval.rank") throw new Error("missing rank trace");
    return trace.payload.candidates;
  }

  it.each(STEM_SENSITIVE_PHRASES.flatMap((entry) => [0, 1].map((idf) => ({ ...entry, idf }))))(
    "lets $phrase add lexical evidence for $query (IDF=$idf)",
    ({ phrase, spaced, query, idf }) => {
      const ranked = candidates(phrase, spaced, query, idf);
      const withoutPhrase = ranked.find((candidate) => candidate.sourceId.endsWith("00000"));
      const withPhrase = ranked.find((candidate) => candidate.sourceId.endsWith("00001"));
      expect(withPhrase).toBeDefined();
      expect(withoutPhrase).toBeDefined();
      expect(withPhrase!.lexicalScore).toBeGreaterThan(withoutPhrase!.lexicalScore);
      expect(ranked[0]!.sourceId).toBe(withPhrase!.sourceId);
    }
  );
});
