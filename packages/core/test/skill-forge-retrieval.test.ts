import { describe, expect, it } from "vitest";
import {
  narrowSkillCandidatePool,
  resolveSkillEmbeddingSearchLimit,
  searchSkillCandidatesByEmbedding
} from "../src/skill-forge/retrieval.js";
import { knobNumber } from "../src/tuning/index.js";
import type { SearchSkillsByEmbeddingInput } from "../src/contracts/repositories.js";
import type { SkillCandidate, SkillEmbeddingMetadata } from "../src/types.js";

// skills.continuous-learning.v1 D2 — unit coverage for the two pure retrieval primitives:
//   * searchSkillCandidatesByEmbedding: the in-memory/JSONL guarded cosine scan (scope + status +
//     space filters, ordered by similarity, capped).
//   * narrowSkillCandidatePool: union(lexical prefilter, ANN top-K, loaded) with a byte-stable
//     identity fast-path for small catalogs.

const REMOTE_SPACE: SkillEmbeddingMetadata = {
  provider: "openai-compatible",
  model: "openai/text-embedding-3-small",
  inputVersion: "skill-forge-remote-nds-body-v1",
  dims: 4
};

const LEGACY_SPACE: SkillEmbeddingMetadata = {
  provider: "gemini",
  model: "text-embedding-004",
  inputVersion: "skill-forge-gemini-v1",
  dims: 4
};

function makeSkill(overrides: Partial<SkillCandidate> & { id: string }): SkillCandidate {
  return {
    workspaceId: "ws_demo",
    scope: overrides.projectId ? "project" : "global",
    name: overrides.name ?? overrides.id,
    description: overrides.description ?? "",
    triggerReason: overrides.triggerReason ?? "",
    status: "candidate",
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

function search(skills: SkillCandidate[], overrides: Partial<SearchSkillsByEmbeddingInput> = {}): SkillCandidate[] {
  return searchSkillCandidatesByEmbedding(skills, {
    workspaceId: "ws_demo",
    queryEmbedding: [1, 0, 0, 0],
    queryEmbeddingMetadata: REMOTE_SPACE,
    ...overrides
  });
}

describe("searchSkillCandidatesByEmbedding — guarded cosine scan (D2)", () => {
  it("returns an empty list for an empty catalog", () => {
    expect(search([])).toEqual([]);
  });

  it("returns an empty list when the query embedding is empty (never a full-catalog scan)", () => {
    const skills = [makeSkill({ id: "skill_a" })];
    expect(search(skills, { queryEmbedding: [] })).toEqual([]);
  });

  it("orders by descending cosine similarity, breaking ties by id", () => {
    const skills = [
      makeSkill({ id: "skill_far", embedding: [0, 1, 0, 0] }), // sim 0
      makeSkill({ id: "skill_near", embedding: [1, 0, 0, 0] }), // sim 1
      makeSkill({ id: "skill_mid", embedding: [0.8, 0.6, 0, 0] }) // sim 0.8
    ];
    expect(search(skills).map((s) => s.id)).toEqual(["skill_near", "skill_mid", "skill_far"]);
  });

  it("excludes skills outside the workspace", () => {
    const skills = [
      makeSkill({ id: "skill_here" }),
      makeSkill({ id: "skill_other_ws", workspaceId: "ws_other" })
    ];
    expect(search(skills).map((s) => s.id)).toEqual(["skill_here"]);
  });

  it("scopes to workspace-global + the queried project only", () => {
    const skills = [
      makeSkill({ id: "skill_global" }),
      makeSkill({ id: "skill_proj_a", projectId: "proj_a", scope: "project" }),
      makeSkill({ id: "skill_proj_b", projectId: "proj_b", scope: "project" })
    ];
    // No project queried → only global.
    expect(search(skills).map((s) => s.id)).toEqual(["skill_global"]);
    // Project A queried → global + project A, never project B.
    expect(search(skills, { projectId: "proj_a" }).map((s) => s.id).sort()).toEqual(["skill_global", "skill_proj_a"]);
  });

  it("excludes cross-space vectors (provider/model/inputVersion/dims must match)", () => {
    const skills = [
      makeSkill({ id: "skill_same_space" }),
      makeSkill({ id: "skill_legacy_space", embeddingMetadata: LEGACY_SPACE }),
      makeSkill({ id: "skill_wrong_dims", embeddingMetadata: { ...REMOTE_SPACE, dims: 1536 } }),
      makeSkill({ id: "skill_no_metadata", embeddingMetadata: undefined })
    ];
    // Only the exact-space row survives; a mismatched space never produces a cosine value.
    expect(search(skills).map((s) => s.id)).toEqual(["skill_same_space"]);
  });

  it("excludes archived/deprecated skills unless includeArchived is set", () => {
    const skills = [
      makeSkill({ id: "skill_active", status: "active" }),
      makeSkill({ id: "skill_archived", status: "archived" }),
      makeSkill({ id: "skill_deprecated", status: "deprecated" })
    ];
    expect(search(skills).map((s) => s.id)).toEqual(["skill_active"]);
    expect(search(skills, { includeArchived: true }).map((s) => s.id).sort()).toEqual([
      "skill_active",
      "skill_archived",
      "skill_deprecated"
    ]);
  });

  it("excludes duplicate-tombstoned rows", () => {
    const skills = [
      makeSkill({ id: "skill_keep" }),
      makeSkill({ id: "skill_dupe", duplicateOf: "skill_keep" })
    ];
    expect(search(skills).map((s) => s.id)).toEqual(["skill_keep"]);
  });

  it("caps results at the requested limit (closest first)", () => {
    const skills = Array.from({ length: 6 }, (_, i) =>
      // Decreasing similarity: index 0 nearest, index 5 farthest.
      makeSkill({ id: `skill_${i}`, embedding: [1, i * 0.15, 0, 0] })
    );
    const top3 = search(skills, { limit: 3 });
    expect(top3).toHaveLength(3);
    expect(top3.map((s) => s.id)).toEqual(["skill_0", "skill_1", "skill_2"]);
  });

  it("clamps the limit to the annCandidateLimit knob", () => {
    const cap = knobNumber("skillForge.annCandidateLimit");
    expect(resolveSkillEmbeddingSearchLimit(undefined)).toBe(cap);
    expect(resolveSkillEmbeddingSearchLimit(10_000)).toBe(cap);
    expect(resolveSkillEmbeddingSearchLimit(5)).toBe(5);
    expect(resolveSkillEmbeddingSearchLimit(0)).toBe(1);
    expect(resolveSkillEmbeddingSearchLimit(-3)).toBe(1);
  });
});

// G23 backend parity — the in-memory/JSONL scan canonicalizes embedding identity ON READ, matching
// the Supabase seam (canonical on write, canonical at the RPC query guard). A legacy or hand-written
// JSONL row whose stored model is a non-canonical echo of the same space must therefore rank exactly
// like its canonical twin, instead of being invisible on this backend while the same row post-persist
// matches on Supabase. Canonicalization stays PER SPACE: it must never become a blanket match.
describe("searchSkillCandidatesByEmbedding — read-path embedding identity canonicalization (G23)", () => {
  // The two stored forms of the SAME openai-compatible space. REMOTE_SPACE (above) carries the
  // prefixed gateway echo; the canonical stored form is the bare model id.
  const REMOTE_CANONICAL: SkillEmbeddingMetadata = { ...REMOTE_SPACE, model: "text-embedding-3-small" };

  it("finds a stored non-canonical row under a canonical query (the legacy JSONL-row case)", () => {
    const skills = [makeSkill({ id: "skill_echo_form", embeddingMetadata: REMOTE_SPACE })];
    expect(search(skills, { queryEmbeddingMetadata: REMOTE_CANONICAL }).map((s) => s.id)).toEqual([
      "skill_echo_form"
    ]);
  });

  it("finds a stored canonical row under a non-canonical query (parity holds both directions)", () => {
    const skills = [makeSkill({ id: "skill_stored_form", embeddingMetadata: REMOTE_CANONICAL })];
    expect(search(skills, { queryEmbeddingMetadata: REMOTE_SPACE }).map((s) => s.id)).toEqual([
      "skill_stored_form"
    ]);
  });

  it("ranks a non-canonical row exactly like its canonical twin, under either query form", () => {
    // Identical vectors and identical space; the model strings differ only in canonical form. Both
    // rows must surface and tie (resolved by the id tie-break) — neither may be silently dropped,
    // and the cosine guard must agree with the space filter rather than voiding one as incomparable.
    const skills = [
      makeSkill({ id: "skill_a_stored_form", embeddingMetadata: REMOTE_CANONICAL, embedding: [1, 0, 0, 0] }),
      makeSkill({ id: "skill_b_echo_form", embeddingMetadata: REMOTE_SPACE, embedding: [1, 0, 0, 0] })
    ];
    for (const queryEmbeddingMetadata of [REMOTE_CANONICAL, REMOTE_SPACE]) {
      expect(search(skills, { queryEmbeddingMetadata }).map((s) => s.id)).toEqual([
        "skill_a_stored_form",
        "skill_b_echo_form"
      ]);
    }
  });

  it("converges gemini echo variants onto the stored google/ form", () => {
    const GEMINI_STORED: SkillEmbeddingMetadata = {
      provider: "gemini",
      model: "google/gemini-embedding-2",
      inputVersion: "skill-forge-gemini-v2",
      dims: 4
    };
    const skills = [
      makeSkill({ id: "skill_bare", embeddingMetadata: { ...GEMINI_STORED, model: "gemini-embedding-2" } }),
      makeSkill({ id: "skill_models_prefix", embeddingMetadata: { ...GEMINI_STORED, model: "models/gemini-embedding-2" } }),
      makeSkill({ id: "skill_stored_form", embeddingMetadata: GEMINI_STORED })
    ];
    expect(search(skills, { queryEmbeddingMetadata: GEMINI_STORED }).map((s) => s.id).sort()).toEqual([
      "skill_bare",
      "skill_models_prefix",
      "skill_stored_form"
    ]);
  });

  it("still excludes genuinely different spaces (canonicalization is not a blanket match)", () => {
    const skills = [
      makeSkill({ id: "skill_in_space", embeddingMetadata: REMOTE_CANONICAL }),
      makeSkill({ id: "skill_other_model", embeddingMetadata: { ...REMOTE_CANONICAL, model: "text-embedding-3-large" } }),
      makeSkill({
        id: "skill_other_input_version",
        embeddingMetadata: { ...REMOTE_CANONICAL, inputVersion: "skill-forge-remote-nds-body-v0" }
      }),
      makeSkill({ id: "skill_other_dims", embeddingMetadata: { ...REMOTE_CANONICAL, dims: 1536 } }),
      makeSkill({ id: "skill_other_provider", embeddingMetadata: { ...REMOTE_CANONICAL, provider: "gemini" } }),
      makeSkill({ id: "skill_no_metadata", embeddingMetadata: undefined })
    ];
    expect(search(skills, { queryEmbeddingMetadata: REMOTE_CANONICAL }).map((s) => s.id)).toEqual([
      "skill_in_space"
    ]);
  });

  it("never rewrites an unowned space: two distinct third-party model forms stay unequal", () => {
    const UNKNOWN_SPACE: SkillEmbeddingMetadata = {
      provider: "acme-embeddings",
      model: "acme/v1",
      inputVersion: "acme-v1",
      dims: 4
    };
    const skills = [
      makeSkill({ id: "skill_acme_namespaced", embeddingMetadata: UNKNOWN_SPACE }),
      makeSkill({ id: "skill_acme_bare", embeddingMetadata: { ...UNKNOWN_SPACE, model: "v1" } })
    ];
    // An unknown provider passes through untouched, so `acme/v1` and `v1` remain separate spaces —
    // the read path must not guess a stored form for a space Serai does not own.
    expect(search(skills, { queryEmbeddingMetadata: UNKNOWN_SPACE }).map((s) => s.id)).toEqual([
      "skill_acme_namespaced"
    ]);
  });
});

describe("narrowSkillCandidatePool — union candidate sourcing (D2)", () => {
  const cap = 4;

  it("returns the exact same array (byte-stable) when the pool fits and there is no ANN arm", () => {
    const pool = [makeSkill({ id: "a" }), makeSkill({ id: "b" }), makeSkill({ id: "c" })];
    const result = narrowSkillCandidatePool(pool, { cap });
    // Same reference, same order — the downstream scorer is byte-identical to the pre-scaling path.
    expect(result).toBe(pool);
  });

  it("merges ANN candidates the pool does not carry, de-duplicated by id, pool order first", () => {
    const pool = [makeSkill({ id: "a" }), makeSkill({ id: "b" })];
    const ann = [makeSkill({ id: "b" }), makeSkill({ id: "z" })]; // b overlaps, z is new
    const result = narrowSkillCandidatePool(pool, { cap, annCandidates: ann });
    expect(result.map((s) => s.id)).toEqual(["a", "b", "z"]);
    // No duplicate ids.
    expect(new Set(result.map((s) => s.id)).size).toBe(result.length);
  });

  it("caps the merged set, always retaining ANN hits and loaded (keepSlugs) skills", () => {
    const pool = [
      makeSkill({ id: "lex_hi", name: "alpha", triggerReason: "match match match" }),
      makeSkill({ id: "lex_lo", name: "beta", triggerReason: "unrelated" }),
      makeSkill({ id: "loaded", name: "gamma-loaded" }),
      makeSkill({ id: "filler_1", name: "delta" }),
      makeSkill({ id: "filler_2", name: "epsilon" })
    ];
    const ann = [makeSkill({ id: "ann_hit", name: "zeta" })];
    // cap 3: ANN hit + loaded consume 2 slots, leaving exactly one for the top lexical match.
    const tightCap = 3;
    const result = narrowSkillCandidatePool(pool, {
      cap: tightCap,
      annCandidates: ann,
      keepSlugs: ["gamma-loaded"],
      lexicalScore: (skill) => (skill.triggerReason.includes("match") ? 10 : 0)
    });
    const ids = result.map((s) => s.id);
    expect(result.length).toBeLessThanOrEqual(tightCap);
    // ANN hit + loaded skill are always retained.
    expect(ids).toContain("ann_hit");
    expect(ids).toContain("loaded");
    // The top lexical match fills a remaining slot; the zero-score filler loses.
    expect(ids).toContain("lex_hi");
    expect(ids).not.toContain("lex_lo");
  });

  it("preserves merged (pool-first) order in the narrowed result for deterministic indexing", () => {
    const pool = Array.from({ length: 8 }, (_, i) => makeSkill({ id: `p${i}`, name: `name-${i}` }));
    const result = narrowSkillCandidatePool(pool, {
      cap,
      lexicalScore: (skill) => Number(skill.id.slice(1))
    });
    // Highest lexical scores are p7,p6,p5,p4 — but the result must be in original pool order.
    expect(result.map((s) => s.id)).toEqual(["p4", "p5", "p6", "p7"]);
  });

  it("returns the merged set unchanged when it fits under the cap even with an ANN arm", () => {
    const pool = [makeSkill({ id: "a" })];
    const ann = [makeSkill({ id: "b" })];
    const result = narrowSkillCandidatePool(pool, { cap, annCandidates: ann });
    expect(result.map((s) => s.id)).toEqual(["a", "b"]);
  });

  it("treats a non-positive cap as identity (no narrowing)", () => {
    const pool = [makeSkill({ id: "a" }), makeSkill({ id: "b" })];
    expect(narrowSkillCandidatePool(pool, { cap: 0 })).toBe(pool);
  });
});
