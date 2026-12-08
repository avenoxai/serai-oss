import { readFileSync } from "node:fs";

import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  DEFAULT_EMBEDDING_DIMENSIONS,
  DEFAULT_GEMINI_EMBEDDING_MODEL,
  DeterministicEmbeddingProvider,
  GEMINI_EMBEDDING_INPUT_VERSION,
  GEMINI_EMBEDDING_PROVIDER_NAME
} from "../src/embedding.js";
import { assertReadOnlyDbQueryV1 } from "../src/host-commands.js";
import { createDemoDataset } from "../src/fixtures.js";
import { resolveSkillSearchAnnPlan } from "../src/skill-search.js";
import { createSkillCandidate } from "../src/skills.js";
import { InMemoryHubStore } from "../src/store/in-memory.js";
import {
  canonicalEmbeddingModelForSpace,
  canonicalSkillEmbeddingMetadata,
  guardedCosineSimilarity,
  PINNED_SKILL_EMBEDDING_SPACE,
  skillForgeEmbeddingDimensions,
  skillForgeEmbeddingMetadata,
  skillForgeRemoteEmbeddingInputVersion,
  skillForgeRemoteEmbeddingProviderName,
  skillForgeRemoteEmbeddingsDefaultModel
} from "../src/skill-forge/embeddings.js";
import {
  createSkillForgeEmbeddingProvider,
  prepareSkillForgeEmbeddings,
  resolveSkillForgeEmbeddingSpace
} from "../src/skill-forge/prepare-embeddings.js";
import { searchSkillCandidatesByEmbedding } from "../src/skill-forge/retrieval.js";
import type { SkillCandidate, SkillEmbeddingMetadata, UUID } from "../src/types.js";
// Pure classification only: importing this module never invokes its live entrypoint.
// @ts-expect-error Repository guard is a JavaScript module without declarations.
import { classifyEmbeddingSpace, EMBEDDING_SPACE_QUERIES, PIN as SCRIPT_PIN, normalizeCandidateTuple, normalizeMirrorTuple } from "../../../scripts/check-embedding-space.mjs";

const WORKSPACE_ID = "11111111-1111-4111-8111-111111111111" as UUID;

function skillWith(id: string, embedding: number[] | undefined, embeddingMetadata?: SkillEmbeddingMetadata): SkillCandidate {
  return createSkillCandidate({
    id: id as UUID,
    workspaceId: WORKSPACE_ID,
    name: `skill ${id}`,
    description: "ranked by the ANN arm",
    triggerReason: "embedding-space pin coverage",
    embedding,
    embeddingMetadata
  });
}

beforeEach(() => {
  // createSkillCandidate stamps createdAt/updatedAt from the wall clock.
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-09-13T00:00:00.000Z"));
  return () => {
    vi.useRealTimers();
  };
});

describe("PINNED_SKILL_EMBEDDING_SPACE", () => {
  it("is the gemini space built from the gemini constants, not hand-typed literals", () => {
    expect(PINNED_SKILL_EMBEDDING_SPACE).toEqual({
      provider: GEMINI_EMBEDDING_PROVIDER_NAME,
      model: DEFAULT_GEMINI_EMBEDDING_MODEL,
      inputVersion: GEMINI_EMBEDDING_INPUT_VERSION,
      dims: DEFAULT_EMBEDDING_DIMENSIONS
    });
  });

  it("matches the live stored identity the 2026-09-12 census found (212/212 rows)", () => {
    // model + dims are the two fields the federated mirror actually stores, and these are the
    // values every live row carries. A change here must be accompanied by a re-embed, never by
    // editing this expectation — that is what `scripts/check-embedding-space.mjs` attests.
    expect(PINNED_SKILL_EMBEDDING_SPACE.model).toBe("google/gemini-embedding-2");
    expect(PINNED_SKILL_EMBEDDING_SPACE.dims).toBe(1536);
    expect(PINNED_SKILL_EMBEDDING_SPACE.dims).toBe(skillForgeEmbeddingDimensions);
  });

  it("is frozen, so no consumer can widen the pin at runtime", () => {
    expect(Object.isFrozen(PINNED_SKILL_EMBEDDING_SPACE)).toBe(true);
    expect(() => {
      (PINNED_SKILL_EMBEDDING_SPACE as { model: string }).model = "google/other-model";
    }).toThrow(TypeError);
    expect(PINNED_SKILL_EMBEDDING_SPACE.model).toBe(DEFAULT_GEMINI_EMBEDDING_MODEL);
  });

  it("is already canonical, so the ANN guard compares it byte-for-byte with stored rows", () => {
    // canonicalSkillEmbeddingMetadata returns the input by reference when nothing changes.
    expect(canonicalSkillEmbeddingMetadata(PINNED_SKILL_EMBEDDING_SPACE)).toBe(PINNED_SKILL_EMBEDDING_SPACE);
  });
});

describe("resolveSkillForgeEmbeddingSpace", () => {
  const remoteSpace: SkillEmbeddingMetadata = {
    provider: skillForgeRemoteEmbeddingProviderName,
    // The stored form is the BARE model; the default is the prefixed `openai/...` echo.
    model: canonicalEmbeddingModelForSpace(skillForgeRemoteEmbeddingProviderName, skillForgeRemoteEmbeddingsDefaultModel),
    inputVersion: skillForgeRemoteEmbeddingInputVersion,
    dims: skillForgeEmbeddingDimensions
  };

  it.each([
    ["unset (auto → gemini)", {}, "pinned", true, false],
    ["gemini", { SERAI_SKILL_FORGE_EMBEDDING_PROVIDER: "gemini" }, "pinned", true, false],
    ["GEMINI uppercase", { SERAI_SKILL_FORGE_EMBEDDING_PROVIDER: "  GEMINI  " }, "pinned", true, false],
    ["deterministic", { SERAI_SKILL_FORGE_EMBEDDING_PROVIDER: "deterministic" }, "deterministic", false, false],
    ["demo mode", { SERAI_RUNTIME_MODE: "demo" }, "deterministic", false, false],
    ["VITEST", { VITEST: "1" }, "deterministic", false, false],
    ["NODE_ENV=test", { NODE_ENV: "test" }, "deterministic", false, false],
    ["remote", { SERAI_SKILL_FORGE_EMBEDDING_PROVIDER: "remote" }, "divergent", false, true],
    ["openrouter", { SERAI_SKILL_FORGE_EMBEDDING_PROVIDER: "openrouter" }, "divergent", false, true],
    ["openai", { SERAI_SKILL_FORGE_EMBEDDING_PROVIDER: "openai" }, "divergent", false, true],
    ["openai-compatible", { SERAI_SKILL_FORGE_EMBEDDING_PROVIDER: "openai-compatible" }, "divergent", false, true],
    ["garbage", { SERAI_SKILL_FORGE_EMBEDDING_PROVIDER: "pinecone" }, "unsupported", false, false]
  ])("resolves %s to kind=%s", (_label, env, kind, pinned, hasMismatch) => {
    const resolution = resolveSkillForgeEmbeddingSpace(env as Record<string, string | undefined>);
    expect(resolution.kind).toBe(kind);
    expect(resolution.pinned).toBe(pinned);
    expect(Boolean(resolution.spaceMismatch)).toBe(hasMismatch);
  });

  it("never throws, for any entry in the matrix or for an empty env", () => {
    for (const selector of ["deterministic", "gemini", "remote", "openai", "openrouter", "pinecone", "", "   ", "GEMINI"]) {
      expect(() => resolveSkillForgeEmbeddingSpace({ SERAI_SKILL_FORGE_EMBEDDING_PROVIDER: selector })).not.toThrow();
    }
    expect(() => resolveSkillForgeEmbeddingSpace({})).not.toThrow();
  });

  it("reports the requested selector verbatim, and 'auto' when unset", () => {
    expect(resolveSkillForgeEmbeddingSpace({ SERAI_SKILL_FORGE_EMBEDDING_PROVIDER: " Remote " }).requested).toBe("remote");
    expect(resolveSkillForgeEmbeddingSpace({}).requested).toBe("auto");
    expect(resolveSkillForgeEmbeddingSpace({ SERAI_SKILL_FORGE_EMBEDDING_PROVIDER: "   " }).requested).toBe("auto");
  });

  it("names the remote space in its canonical STORED form and pairs it with the pin", () => {
    const resolution = resolveSkillForgeEmbeddingSpace({ SERAI_SKILL_FORGE_EMBEDDING_PROVIDER: "remote" });
    expect(resolution.space).toEqual(remoteSpace);
    expect(resolution.space?.model).toBe("text-embedding-3-small");
    expect(resolution.spaceMismatch).toEqual({ resolved: remoteSpace, pinned: PINNED_SKILL_EMBEDDING_SPACE });
  });

  it("honours SERAI_EMBEDDINGS_MODEL for the remote space, canonicalized", () => {
    const resolution = resolveSkillForgeEmbeddingSpace({
      SERAI_SKILL_FORGE_EMBEDDING_PROVIDER: "remote",
      SERAI_EMBEDDINGS_MODEL: "azure/deployments/text-embedding-3-large"
    });
    expect(resolution.space?.model).toBe("text-embedding-3-large");
    expect(resolution.pinned).toBe(false);
  });

  it("reports a gemini runtime pushed off the pinned MODEL as divergent", () => {
    const resolution = resolveSkillForgeEmbeddingSpace({
      SERAI_SKILL_FORGE_EMBEDDING_PROVIDER: "gemini",
      SERAI_SKILL_FORGE_EMBEDDING_MODEL: "google/gemini-embedding-001"
    });
    expect(resolution.kind).toBe("divergent");
    expect(resolution.spaceMismatch?.resolved.model).toBe("google/gemini-embedding-001");
    expect(resolution.spaceMismatch?.pinned).toEqual(PINNED_SKILL_EMBEDDING_SPACE);
  });

  it("names the hermetic deterministic space but raises NO advisory (suites must not warn)", () => {
    const resolution = resolveSkillForgeEmbeddingSpace({ VITEST: "1" });
    expect(resolution.space).toEqual({
      provider: "deterministic-test",
      model: "deterministic-test-embedding",
      inputVersion: "skill-forge-deterministic-test-v1",
      dims: skillForgeEmbeddingDimensions
    });
    expect(resolution.pinned).toBe(false);
    expect(resolution.spaceMismatch).toBeUndefined();
  });

  it("names no space for an unsupported provider string", () => {
    const resolution = resolveSkillForgeEmbeddingSpace({ SERAI_SKILL_FORGE_EMBEDDING_PROVIDER: "pinecone" });
    expect(resolution.space).toBeUndefined();
    expect(resolution.spaceMismatch).toBeUndefined();
  });

  it("leaves the existing unsupported-provider ERROR on the provider factory untouched", () => {
    // The resolver is advisory; the factory is still the thing that refuses.
    expect(() => createSkillForgeEmbeddingProvider({ SERAI_SKILL_FORGE_EMBEDDING_PROVIDER: "pinecone" }))
      .toThrow(/Unsupported SERAI_SKILL_FORGE_EMBEDDING_PROVIDER pinecone; expected remote, gemini, or deterministic\./);
  });

  it("reads only the env it is handed — never ambient process.env", () => {
    // This suite itself runs with process.env.VITEST set. A resolver reaching for ambient env would
    // report the deterministic branch here; an explicit empty env must resolve the gemini default.
    expect(process.env.VITEST).toBeTruthy();
    expect(resolveSkillForgeEmbeddingSpace({}).kind).toBe("pinned");
  });
});

describe("the two space guards diverge on absent metadata — divergence pinned deliberately", () => {
  // Tighten ONLY after `scripts/check-embedding-space.mjs` reports 0 rows with an embedding and no
  // embedding_metadata. Until then, narrowing guardedCosineSimilarity silently drops every legacy
  // row out of dedup/merge, and loosening inQueryEmbeddingSpace contradicts the SQL RPC.
  const vector = [1, 0, 0];

  it("guardedCosineSimilarity stays PERMISSIVE when one side's metadata is undefined", () => {
    expect(guardedCosineSimilarity({
      left: vector,
      right: vector,
      leftMetadata: PINNED_SKILL_EMBEDDING_SPACE,
      rightMetadata: undefined
    })).toMatchObject({ comparable: true, similarity: 1 });

    expect(guardedCosineSimilarity({
      left: vector,
      right: vector,
      leftMetadata: undefined,
      rightMetadata: PINNED_SKILL_EMBEDDING_SPACE
    })).toMatchObject({ comparable: true, similarity: 1 });

    expect(guardedCosineSimilarity({ left: vector, right: vector })).toMatchObject({ comparable: true, similarity: 1 });
  });

  it("the ANN path stays STRICT and excludes the very same metadata-less row", () => {
    const metadataLess = skillWith("22222222-2222-4222-8222-222222222222", vector, undefined);
    const inSpace = skillWith("33333333-3333-4333-8333-333333333333", vector, PINNED_SKILL_EMBEDDING_SPACE);

    const ranked = searchSkillCandidatesByEmbedding([metadataLess, inSpace], {
      workspaceId: WORKSPACE_ID,
      queryEmbedding: vector,
      queryEmbeddingMetadata: PINNED_SKILL_EMBEDDING_SPACE,
      limit: 10
    });

    // Control first: an in-space row with the identical vector IS returned, so exclusion of the
    // other row is the space guard and not an unrelated filter.
    expect(ranked.map((skill) => skill.id)).toEqual([inSpace.id]);
    // …while the in-process cosine guard called on that same excluded pair reports comparable.
    expect(guardedCosineSimilarity({
      left: vector,
      right: metadataLess.embedding,
      leftMetadata: PINNED_SKILL_EMBEDDING_SPACE,
      rightMetadata: metadataLess.embeddingMetadata
    }).comparable).toBe(true);
  });

  it("both guards agree when metadata is PRESENT and differs", () => {
    const remote = skillForgeEmbeddingMetadata({
      provider: skillForgeRemoteEmbeddingProviderName,
      model: skillForgeRemoteEmbeddingsDefaultModel,
      inputVersion: skillForgeRemoteEmbeddingInputVersion,
      dims: skillForgeEmbeddingDimensions
    });
    const offSpace = skillWith("44444444-4444-4444-8444-444444444444", vector, remote);

    expect(searchSkillCandidatesByEmbedding([offSpace], {
      workspaceId: WORKSPACE_ID,
      queryEmbedding: vector,
      queryEmbeddingMetadata: PINNED_SKILL_EMBEDDING_SPACE,
      limit: 10
    })).toEqual([]);

    expect(guardedCosineSimilarity({
      left: vector,
      right: vector,
      leftMetadata: PINNED_SKILL_EMBEDDING_SPACE,
      rightMetadata: remote
    })).toMatchObject({ comparable: false, similarity: 0, reason: "metadata-mismatch" });
  });

  it.each([
    ["missing-vector", { left: [] as number[], right: [1, 0, 0] }],
    ["missing-vector", { left: [1, 0, 0], right: undefined }],
    ["dimension-mismatch", { left: [1, 0, 0], right: [1, 0] }]
  ])("keeps the %s refusal ahead of any metadata check", (reason, input) => {
    expect(guardedCosineSimilarity({
      ...input,
      leftMetadata: undefined,
      rightMetadata: undefined
    })).toMatchObject({ comparable: false, similarity: 0, reason });
  });

  it("refuses a dims-only difference as dimension-mismatch, matching the RPC's dims predicate", () => {
    expect(guardedCosineSimilarity({
      left: [1, 0, 0],
      right: [1, 0, 0],
      leftMetadata: PINNED_SKILL_EMBEDDING_SPACE,
      rightMetadata: { ...PINNED_SKILL_EMBEDDING_SPACE, dims: 768 }
    })).toMatchObject({ comparable: false, similarity: 0, reason: "dimension-mismatch" });
  });
});

describe("canonicalEmbeddingModelForSpace round-trips the documented pairs", () => {
  it.each([
    // The two LIVE stored pairs — identity, so no existing row changes space.
    [GEMINI_EMBEDDING_PROVIDER_NAME, "google/gemini-embedding-2", "google/gemini-embedding-2"],
    [skillForgeRemoteEmbeddingProviderName, "text-embedding-3-small", "text-embedding-3-small"],
    // Gateway echo variants converge INTO that stored form.
    [GEMINI_EMBEDDING_PROVIDER_NAME, "models/gemini-embedding-2", "google/gemini-embedding-2"],
    [GEMINI_EMBEDDING_PROVIDER_NAME, "gemini-embedding-2", "google/gemini-embedding-2"],
    [skillForgeRemoteEmbeddingProviderName, "openai/text-embedding-3-small", "text-embedding-3-small"]
  ])("(%s, %s) → %s", (provider, raw, expected) => {
    expect(canonicalEmbeddingModelForSpace(provider, raw)).toBe(expected);
    // Idempotent: canonicalizing the canonical form is a no-op, which is what lets the write path
    // and the read path converge on one string.
    expect(canonicalEmbeddingModelForSpace(provider, expected)).toBe(expected);
  });

  it("never rewrites a space we do not own, and never invents a model", () => {
    expect(canonicalEmbeddingModelForSpace("skill-forge-lexical", "sha256-token-hash")).toBe("sha256-token-hash");
    expect(canonicalEmbeddingModelForSpace("deterministic-test", "models/whatever")).toBe("models/whatever");
    expect(canonicalEmbeddingModelForSpace(GEMINI_EMBEDDING_PROVIDER_NAME, "")).toBe("");
    expect(canonicalEmbeddingModelForSpace(undefined, undefined)).toBe("");
  });
});

describe("prepareSkillForgeEmbeddings surfaces the space advisory", () => {
  it("attaches spaceMismatch on the failure path when the env selects a non-pinned space", async () => {
    // Remote selected with no key: the provider factory throws before any network call, so this
    // stays hermetic while still exercising the lexical-fallback return shape.
    const prepared = await prepareSkillForgeEmbeddings({
      queryText: "rank a skill",
      env: { SERAI_SKILL_FORGE_EMBEDDING_PROVIDER: "remote" }
    });
    expect(prepared.error).toMatch(/Remote embeddings require SERAI_EMBEDDINGS_API_KEY or OPENROUTER_API_KEY/);
    expect(prepared.spaceMismatch).toEqual({
      resolved: {
        provider: skillForgeRemoteEmbeddingProviderName,
        model: "text-embedding-3-small",
        inputVersion: skillForgeRemoteEmbeddingInputVersion,
        dims: skillForgeEmbeddingDimensions
      },
      pinned: PINNED_SKILL_EMBEDDING_SPACE
    });
  });

  it("propagates the mismatch through the skill-find semantic diagnostics", async () => {
    const dataset = createDemoDataset();
    const store = new InMemoryHubStore(dataset);
    const skill = dataset.skills[0]!;
    const plan = await resolveSkillSearchAnnPlan({
      store,
      workspaceId: skill.workspaceId,
      projectId: skill.projectId,
      actorId: "agent_codex",
      query: "rank a skill",
      env: { SERAI_SKILL_FORGE_EMBEDDING_PROVIDER: "remote" }
    });

    expect(plan.spaceMismatch?.resolved.provider).toBe(skillForgeRemoteEmbeddingProviderName);
    expect(plan.spaceMismatch?.pinned).toEqual(PINNED_SKILL_EMBEDDING_SPACE);
  });

  it("attaches spaceMismatch on the skip posture too", async () => {
    const prepared = await prepareSkillForgeEmbeddings({
      queryText: "rank a skill",
      env: { SERAI_SKILL_FORGE_EMBEDDING_PROVIDER: "openrouter" },
      disableDeterministicFallback: true
    });
    expect(prepared.queryEmbedding).toBeUndefined();
    expect(prepared.lowConfidence).toBe(true);
    expect(prepared.spaceMismatch?.resolved.provider).toBe(skillForgeRemoteEmbeddingProviderName);
  });

  it("raises no advisory when the env resolves to the pin, even though the run fails for want of a key", async () => {
    const prepared = await prepareSkillForgeEmbeddings({
      queryText: "rank a skill",
      env: { SERAI_SKILL_FORGE_EMBEDDING_PROVIDER: "gemini" }
    });
    expect(prepared.error).toMatch(/Skill Forge embeddings require GEMINI_API_KEY or GOOGLE_AI_API_KEY/);
    expect(prepared.spaceMismatch).toBeUndefined();
  });

  it("raises no advisory on the hermetic deterministic path, and still embeds", async () => {
    const prepared = await prepareSkillForgeEmbeddings({
      queryText: "rank a skill",
      env: { VITEST: "1" }
    });
    expect(prepared.error).toBeUndefined();
    expect(prepared.queryEmbedding?.vector).toHaveLength(skillForgeEmbeddingDimensions);
    expect(prepared.spaceMismatch).toBeUndefined();
  });

  it("raises no advisory when a provider is injected — the env's opinion is then irrelevant", async () => {
    const prepared = await prepareSkillForgeEmbeddings({
      queryText: "rank a skill",
      env: { SERAI_SKILL_FORGE_EMBEDDING_PROVIDER: "remote" },
      provider: new DeterministicEmbeddingProvider(skillForgeEmbeddingDimensions)
    });
    expect(prepared.spaceMismatch).toBeUndefined();
    expect(prepared.queryEmbedding?.metadata.provider).toBe("deterministic-test");
  });

  it("raises no advisory when no env is handed in at all", async () => {
    const prepared = await prepareSkillForgeEmbeddings({ queryText: "rank a skill" });
    expect(prepared.spaceMismatch).toBeUndefined();
  });
});

describe("scripts/check-embedding-space.mjs (pure core, offline)", () => {
  const mirrorClean = [{ model: "google/gemini-embedding-2", dims: 1536, n: 212 }];
  const candidatesClean = [{
    provider: "gemini",
    model: "google/gemini-embedding-2",
    input_version: GEMINI_EMBEDDING_INPUT_VERSION,
    dims: "1536",
    n: "212"
  }];

  it("reads THE pin rather than restating the tuple", () => {
    expect(SCRIPT_PIN).toEqual(PINNED_SKILL_EMBEDDING_SPACE);
  });

  it("asks only questions the read-only guard accepts", () => {
    expect(EMBEDDING_SPACE_QUERIES).toHaveLength(4);
    for (const sql of EMBEDDING_SPACE_QUERIES as string[]) {
      expect(() => assertReadOnlyDbQueryV1(sql)).not.toThrow();
      expect(sql.toLowerCase()).toMatch(/^select /);
    }
  });

  it("does not test embedding_metadata for SQL NULL alone (the column is not null default '{}')", () => {
    const [, , , metadataLessSql] = EMBEDDING_SPACE_QUERIES as string[];
    expect(metadataLessSql).toContain("embedding is not null");
    expect(metadataLessSql).toContain("embedding_metadata ->> 'provider' is null");
  });

  it("normalizes transport strings into numbers so a tuple compares against the pin", () => {
    expect(normalizeMirrorTuple({ model: "google/gemini-embedding-2", dims: "1536", n: "212" }))
      .toEqual({ model: "google/gemini-embedding-2", dims: 1536, n: 212 });
    expect(normalizeCandidateTuple({ provider: "gemini", model: "m", input_version: "v", dims: "1536", n: "7" }))
      .toEqual({ provider: "gemini", model: "m", inputVersion: "v", dims: 1536, n: 7 });
  });

  it("passes the live-shaped clean census with no violations", () => {
    const verdict = classifyEmbeddingSpace({
      mirrorRows: mirrorClean,
      mirrorNullModels: 0,
      candidateRows: candidatesClean,
      metadataLessVectors: 0
    });
    expect(verdict.violations).toEqual([]);
    expect(verdict.caveats).toEqual([]);
    expect(verdict.mirrorRowCount).toBe(212);
    expect(verdict.candidateRowCount).toBe(212);
  });

  it.each([
    [
      "a second mirror tuple",
      { mirrorRows: [...mirrorClean, { model: "google/gemini-embedding-001", dims: 1536, n: 3 }], candidateRows: candidatesClean },
      /distinct \(embedding_model, embedding_dimensions\) tuples/
    ],
    [
      "a mirror tuple off the pin",
      { mirrorRows: [{ model: "text-embedding-3-small", dims: 1536, n: 9 }], candidateRows: candidatesClean },
      /differ from the pin/
    ],
    [
      "a null embedding_model",
      { mirrorRows: mirrorClean, mirrorNullModels: 4, candidateRows: candidatesClean },
      /null embedding_model/
    ],
    [
      "a second ranked-space tuple",
      {
        mirrorRows: mirrorClean,
        candidateRows: [
          ...candidatesClean,
          { provider: "openai-compatible", model: "text-embedding-3-small", input_version: "skill-forge-remote-nds-body-v1", dims: 1536, n: 11 }
        ]
      },
      /distinct embedding_metadata tuples/
    ],
    [
      "a ranked-space inputVersion off the pin",
      {
        mirrorRows: mirrorClean,
        candidateRows: [{ provider: "gemini", model: "google/gemini-embedding-2", input_version: "gemini-embedding-2-legacy-v0", dims: 1536, n: 5 }]
      },
      /differ from the pin/
    ],
    [
      "a metadata-less vector",
      { mirrorRows: mirrorClean, candidateRows: candidatesClean, metadataLessVectors: 1 },
      /invisible to the ANN guard/
    ],
    [
      "nothing attested at all",
      { mirrorRows: [], candidateRows: [] },
      /attested nothing/
    ]
  ])("flags %s", (_label, input, pattern) => {
    const verdict = classifyEmbeddingSpace({ mirrorNullModels: 0, metadataLessVectors: 0, ...input });
    expect(verdict.violations.length).toBeGreaterThan(0);
    expect(verdict.violations.map((violation: { reason: string }) => violation.reason).join("\n")).toMatch(pattern);
  });

  it("caveats an empty half instead of failing it, as long as the other half attests", () => {
    const mirrorOnly = classifyEmbeddingSpace({
      mirrorRows: mirrorClean,
      mirrorNullModels: 0,
      candidateRows: [],
      metadataLessVectors: 0
    });
    expect(mirrorOnly.violations).toEqual([]);
    expect(mirrorOnly.caveats.join(" ")).toMatch(/ranked space/);

    const candidatesOnly = classifyEmbeddingSpace({
      mirrorRows: [],
      mirrorNullModels: 0,
      candidateRows: candidatesClean,
      metadataLessVectors: 0
    });
    expect(candidatesOnly.violations).toEqual([]);
    expect(candidatesOnly.caveats.join(" ")).toMatch(/skills_embeddings is empty/);
  });

  it("compares against the pin it is given, so a caller cannot be silently re-based", () => {
    const verdict = classifyEmbeddingSpace({
      mirrorRows: [{ model: "text-embedding-3-small", dims: 1536, n: 9 }],
      mirrorNullModels: 0,
      candidateRows: [],
      metadataLessVectors: 0,
      pin: { provider: "openai-compatible", model: "text-embedding-3-small", inputVersion: "x", dims: 1536 }
    });
    expect(verdict.violations).toEqual([]);
    expect(verdict.pin.model).toBe("text-embedding-3-small");
  });
});

/**
 * W4D-2 — the embedding-space pin belongs on the @serai/core barrel.
 *
 * `scripts/check-embedding-space.mjs` is the attestation an operator runs against the live rows,
 * and it reached the pin by a relative deep import into `packages/core/dist/skill-forge/` —
 * a path the package's own `exports` map does not publish, so it worked only because the script
 * sits in the same tree. Any consumer that is NOT in this tree had to restate the tuple, which is
 * precisely the drift the script exists to catch. Publishing the pin and its resolver on the
 * barrel removes the only reason to copy it.
 */
describe("W4D-2 — embedding-space symbols on the package barrel", () => {
  it("publishes the pin and its resolver from @serai/core", async () => {
    const barrel = await import("../src/index.js");

    expect(barrel.PINNED_SKILL_EMBEDDING_SPACE).toEqual(PINNED_SKILL_EMBEDDING_SPACE);
    expect(typeof barrel.resolveSkillForgeEmbeddingSpace).toBe("function");
    // Reached through the barrel, the resolver must answer the same way as the deep module: a
    // pinned request resolves to exactly the pin and raises no advisory.
    const resolved = barrel.resolveSkillForgeEmbeddingSpace({ SERAI_SKILL_FORGE_EMBEDDING_PROVIDER: "gemini" });
    expect(resolved.space).toEqual(PINNED_SKILL_EMBEDDING_SPACE);
    expect(resolved.kind).toBe("pinned");
    expect(resolved.pinned).toBe(true);
    expect(resolved.spaceMismatch).toBeUndefined();
    expect(resolved).toEqual(resolveSkillForgeEmbeddingSpace({ SERAI_SKILL_FORGE_EMBEDDING_PROVIDER: "gemini" }));
    // Loading the whole package barrel is the point of the test and costs real transform time.
  }, 60_000);

  it("leaves the live attestation script with no deep import into the build output", () => {
    const source = readFileSync(new URL("../../../scripts/check-embedding-space.mjs", import.meta.url), "utf8");
    const distImports = [...source.matchAll(/from "([^"]*packages\/core\/dist[^"]*)"/g)].map((match) => match[1]!);

    expect(distImports.length).toBeGreaterThan(0);
    for (const specifier of distImports) {
      expect(specifier, `${specifier} reaches past the package barrel`).toBe("../packages/core/dist/index.js");
    }
    // And it still reads THE constant rather than restating the tuple. Round 2 / MINOR-3: the
    // model id comes from the pin itself, so this cannot rot the day the pinned space changes —
    // it asserts "the script does not restate whatever the pin currently holds".
    expect(source).toContain("PINNED_SKILL_EMBEDDING_SPACE");
    for (const value of [PINNED_SKILL_EMBEDDING_SPACE.provider, PINNED_SKILL_EMBEDDING_SPACE.model]) {
      expect(source, `the script restates ${value} instead of reading the pin`).not.toContain(`"${value}"`);
    }
  });
});
