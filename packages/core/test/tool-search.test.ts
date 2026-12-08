import { describe, expect, it } from "vitest";
import { rankToolCandidates as rankToolCandidatesFromBarrel } from "../src/index.js";
import {
  rankToolCandidates,
  type ToolSearchCandidate
} from "../src/tools/tool-search.js";

const candidates: ToolSearchCandidate[] = [
  {
    name: "hub_append_worklog",
    kind: "hub",
    domain: "worklog",
    description: "Append one durable project worklog entry."
  },
  {
    name: "hub_append_worklog_entry",
    kind: "hub",
    domain: "worklog",
    description: "Append a worklog entry with extra metadata."
  },
  {
    name: "hub_project_history",
    kind: "hub",
    domain: "context",
    description: "Append one worklog entry to project history."
  },
  {
    name: "github_create_issue",
    kind: "catalog",
    namespace: "github",
    provider: "composio",
    description: "Create a GitHub issue."
  }
];

describe("rankToolCandidates", () => {
  it("is exported from the core barrel", () => {
    expect(rankToolCandidatesFromBarrel).toBe(rankToolCandidates);
  });

  it("ranks exact name above prefix and description-only matches", () => {
    const ranked = rankToolCandidates(candidates, "hub_append_worklog");

    expect(ranked.slice(0, 3).map((hit) => hit.name)).toEqual([
      "hub_append_worklog",
      "hub_append_worklog_entry",
      "hub_project_history"
    ]);
    expect(ranked[0]?.basis).toContain("exact_name");
    expect(ranked[1]?.basis).toContain("name_prefix_or_segment");
    expect(ranked[2]?.basis).toEqual(["description_token_ratio"]);
  });

  it.each([
    ["worklog append"],
    ["Worklog, APPEND!"],
    ["append-worklog"]
  ])("normalizes multi-token case and punctuation for %s", (query) => {
    expect(rankToolCandidates(candidates, query)[0]?.name).toBe("hub_append_worklog");
  });

  it.each([
    [0, 0],
    [-1, 0],
    [1, 1],
    [2.9, 2],
    [500, candidates.length]
  ])("bounds limit=%s to %s returned candidates", (limit, expected) => {
    expect(rankToolCandidates(candidates, "tool", { limit })).toHaveLength(expected);
  });

  it.each(["", " ", "\n\t"])('returns no hits for empty query %j', (query) => {
    expect(rankToolCandidates(candidates, query)).toEqual([]);
  });

  it("breaks equal-score ties by name regardless of candidate order", () => {
    const tied: ToolSearchCandidate[] = [
      { name: "hub_zeta", kind: "hub", description: "shared phrase" },
      { name: "hub_alpha", kind: "hub", description: "shared phrase" },
      { name: "hub_beta", kind: "hub", description: "shared phrase" }
    ];

    const forward = rankToolCandidates(tied, "shared phrase").map((hit) => hit.name);
    const reversed = rankToolCandidates([...tied].reverse(), "shared phrase").map((hit) => hit.name);
    expect(forward).toEqual(["hub_alpha", "hub_beta", "hub_zeta"]);
    expect(reversed).toEqual(forward);
  });
});

/**
 * A query that survives `trim()` but normalizes to the empty string used to hand EVERY candidate
 * the +0.9 `name_prefix_or_segment` weight, because `name.startsWith("")` is vacuously true. The
 * largest non-exact weight in the ranker was being awarded for no match at all, and the resulting
 * "ranking" was just the candidate-name tiebreak wearing a score.
 */
describe("rankToolCandidates — an empty canonical query earns no phrase bonus", () => {
  const EMPTY_CANONICAL_QUERIES = [
    ["punctuation only", "!!! ???"],
    ["a single bang", "!!!"],
    ["mixed ASCII punctuation", "???,,,;;;"],
    ["dashes, stars and equals", "--- *** ==="],
    ["bare combining marks", "́̂̃"],
    ["typographic punctuation only", "—…•"],
    ["a no-break space between dashes", "- -"],
    ["an emoji", "\u{1f600}"]
  ] as const;

  it.each(EMPTY_CANONICAL_QUERIES)("awards nothing for %s", (_label, query) => {
    const hits = rankToolCandidates(candidates, query);

    expect(hits).toHaveLength(candidates.length);
    for (const hit of hits) {
      expect(hit.basis, hit.name).toEqual([]);
      expect(hit.score, hit.name).toBe(0);
    }
  });

  it("does not let a candidate whose NAME also canonicalizes to empty claim an exact match", () => {
    // `canonicalPhrase("***")` is "" too, so the `name === canonicalQuery` leg was vacuous as
    // well: this candidate used to score 1.9 (exact_name + name_prefix_or_segment) on "!!!".
    const symbolic: ToolSearchCandidate[] = [
      { name: "***", kind: "hub", description: "symbol named tool" },
      { name: "hub_append_worklog", kind: "hub", description: "Append one durable project worklog entry." }
    ];

    for (const hit of rankToolCandidates(symbolic, "!!!")) {
      expect(hit.basis, hit.name).toEqual([]);
      expect(hit.score, hit.name).toBe(0);
    }
  });

  it("still returns the candidates in a deterministic order, honouring the limit", () => {
    const hits = rankToolCandidates(candidates, "!!! ???", { limit: 2 });
    expect(hits).toHaveLength(2);
    expect(rankToolCandidates([...candidates].reverse(), "!!! ???").map((hit) => hit.name))
      .toEqual(rankToolCandidates(candidates, "!!! ???").map((hit) => hit.name));
  });

  it.each([
    ["exact name", "hub_append_worklog", "exact_name"],
    ["name prefix", "hub_append", "name_prefix_or_segment"],
    ["underscore segment", "worklog", "name_prefix_or_segment"]
  ])("leaves the %s bonus intact for a real query", (_label, query, expectedBasis) => {
    const hits = rankToolCandidates(candidates, query);
    expect(hits.some((hit) => hit.basis.includes(expectedBasis)), query).toBe(true);
    expect(hits[0]?.score).toBeGreaterThan(0);
  });
});
