import { describe, expect, it } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  DEFAULT_EMBEDDING_DIMENSIONS,
  DeterministicEmbeddingProvider,
  GEMINI_EMBEDDING_INPUT_VERSION,
  GEMINI_EMBEDDING_PROVIDER_NAME,
  type EmbeddingProvider
} from "../src/embedding.js";
import {
  RemoteEmbeddingProvider,
  canonicalEmbeddingModelForSpace,
  canonicalSkillEmbeddingMetadata,
  guardedCosineSimilarity,
  skillForgeEmbeddingMetadata,
  skillForgeLexicalEmbeddingInputVersion,
  skillForgeLexicalEmbeddingModel,
  skillForgeLexicalEmbeddingProvider,
  skillForgeRemoteEmbeddingInputVersion,
  skillForgeRemoteEmbeddingProviderName,
  skillForgeRemoteEmbeddingsDefaultModel
} from "../src/skill-forge/embeddings.js";
import {
  prepareSkillForgeEmbeddings,
  skillForgeEmbeddingMetadataForProvider
} from "../src/skill-forge/prepare-embeddings.js";
import { createSkillCandidate } from "../src/skills.js";
import { createDemoDataset } from "../src/fixtures.js";
import { createEmptyDataset } from "../src/store.js";
import { SupabaseHubStore } from "../src/supabase-store.js";
import type { SkillEmbeddingMetadata } from "../src/types.js";

// G23 — canonical embedding-model identity at the persist/query seam.
//
// The ANN RPC (migration 20260705000100, lines 42-45) filters skill_candidates by RAW SQL equality
// on (provider, model, inputVersion, dims). A row written with one model string and queried with a
// different one is unreachable, silently. These are the identity pairs LIVE in the hub today —
// probed from skill_candidates, and the reason canonicalization must be per-space rather than a
// blanket prefix rule:
//
//   gemini            / google/gemini-embedding-2   (prefixed)  — 102 rows
//   openai-compatible / text-embedding-3-small      (bare)      —  96 rows
const LIVE_STORED_PAIRS = [
  { provider: GEMINI_EMBEDDING_PROVIDER_NAME, model: "google/gemini-embedding-2" },
  { provider: skillForgeRemoteEmbeddingProviderName, model: "text-embedding-3-small" }
] as const;

describe("canonicalEmbeddingModelForSpace", () => {
  describe("live-row byte survival (back-compat)", () => {
    it.each(LIVE_STORED_PAIRS)(
      "keeps the stored model for $provider byte-identical",
      ({ provider, model }) => {
        expect(canonicalEmbeddingModelForSpace(provider, model)).toBe(model);
      }
    );

    it("is idempotent — canonicalizing a canonical model changes nothing", () => {
      for (const { provider, model } of LIVE_STORED_PAIRS) {
        const once = canonicalEmbeddingModelForSpace(provider, model);
        expect(canonicalEmbeddingModelForSpace(provider, once)).toBe(once);
      }
    });

    it("preserves google/gemini-embedding-2 exactly, never stripping it to a bare id", () => {
      // Regression guard for the unintegrated prefix-stripping approach (77e7626c1): stripping the
      // namespace here would rewrite all 102 live gemini rows into a space no row uses.
      const canonical = canonicalEmbeddingModelForSpace(GEMINI_EMBEDDING_PROVIDER_NAME, "google/gemini-embedding-2");
      expect(canonical).toBe("google/gemini-embedding-2");
      expect(canonical).not.toBe("gemini-embedding-2");
      expect(canonical.startsWith("google/")).toBe(true);
    });
  });

  describe("echo-variant convergence", () => {
    it.each([
      ["google/gemini-embedding-2"],
      ["models/gemini-embedding-2"],
      ["gemini-embedding-2"],
      ["  google/gemini-embedding-2  "]
    ])("converges gemini echo %s onto the stored prefixed form", (echo) => {
      expect(canonicalEmbeddingModelForSpace(GEMINI_EMBEDDING_PROVIDER_NAME, echo)).toBe("google/gemini-embedding-2");
    });

    it.each([
      ["text-embedding-3-small"],
      ["openai/text-embedding-3-small"],
      ["  openai/text-embedding-3-small  "]
    ])("converges openai-compatible echo %s onto the stored bare form", (echo) => {
      expect(canonicalEmbeddingModelForSpace(skillForgeRemoteEmbeddingProviderName, echo)).toBe("text-embedding-3-small");
    });

    it("collapses a multi-segment gateway namespace to the bare model", () => {
      expect(canonicalEmbeddingModelForSpace(skillForgeRemoteEmbeddingProviderName, "azure/deployments/text-embedding-3-small"))
        .toBe("text-embedding-3-small");
    });

    it("keeps distinct models in a space distinct after canonicalization", () => {
      const small = canonicalEmbeddingModelForSpace(skillForgeRemoteEmbeddingProviderName, "openai/text-embedding-3-small");
      const large = canonicalEmbeddingModelForSpace(skillForgeRemoteEmbeddingProviderName, "openai/text-embedding-3-large");
      expect(small).not.toBe(large);

      const two = canonicalEmbeddingModelForSpace(GEMINI_EMBEDDING_PROVIDER_NAME, "gemini-embedding-2");
      const oh1 = canonicalEmbeddingModelForSpace(GEMINI_EMBEDDING_PROVIDER_NAME, "gemini-embedding-001");
      expect(two).not.toBe(oh1);
      expect(oh1).toBe("google/gemini-embedding-001");
    });
  });

  describe("spaces we do not own are never rewritten", () => {
    it.each([
      [skillForgeLexicalEmbeddingProvider, skillForgeLexicalEmbeddingModel],
      ["deterministic-test", "deterministic-test-embedding"],
      ["some-third-party", "vendor/whatever-model-v9"]
    ])("passes %s through untouched", (provider, model) => {
      expect(canonicalEmbeddingModelForSpace(provider, model)).toBe(model);
    });
  });

  describe("edge cases", () => {
    it.each([
      [undefined, undefined, ""],
      [GEMINI_EMBEDDING_PROVIDER_NAME, "", ""],
      [GEMINI_EMBEDDING_PROVIDER_NAME, "   ", ""],
      [skillForgeRemoteEmbeddingProviderName, "", ""],
      [undefined, "text-embedding-3-small", "text-embedding-3-small"],
      ["", "google/gemini-embedding-2", "google/gemini-embedding-2"]
    ])("provider=%s model=%s → %s", (provider, model, expected) => {
      expect(canonicalEmbeddingModelForSpace(provider, model)).toBe(expected);
    });

    it("does not throw on a trailing-separator model and never returns an empty id", () => {
      expect(canonicalEmbeddingModelForSpace(skillForgeRemoteEmbeddingProviderName, "openai/")).toBe("openai/");
      expect(canonicalEmbeddingModelForSpace(GEMINI_EMBEDDING_PROVIDER_NAME, "models/")).toBe("models/");
    });
  });
});

describe("canonicalSkillEmbeddingMetadata", () => {
  it("rewrites only the model and leaves the rest of the tuple intact", () => {
    const raw: SkillEmbeddingMetadata = {
      provider: skillForgeRemoteEmbeddingProviderName,
      model: "openai/text-embedding-3-small",
      inputVersion: skillForgeRemoteEmbeddingInputVersion,
      dims: 1536
    };

    expect(canonicalSkillEmbeddingMetadata(raw)).toEqual({
      provider: skillForgeRemoteEmbeddingProviderName,
      model: "text-embedding-3-small",
      inputVersion: skillForgeRemoteEmbeddingInputVersion,
      dims: 1536
    });
  });

  it("returns the same reference when the model is already canonical (no needless churn)", () => {
    const canonical: SkillEmbeddingMetadata = {
      provider: GEMINI_EMBEDDING_PROVIDER_NAME,
      model: "google/gemini-embedding-2",
      inputVersion: GEMINI_EMBEDDING_INPUT_VERSION,
      dims: 1536
    };
    expect(canonicalSkillEmbeddingMetadata(canonical)).toBe(canonical);
  });

  it("makes a prefixed-echo row and a bare-echo row land in ONE comparable space", () => {
    // The G23 failure: two gateways echoing differently split the catalog into spaces that
    // guardedCosineSimilarity (and the SQL guard) refuse to compare. After canonicalization the
    // same vectors become comparable again.
    const base = { provider: skillForgeRemoteEmbeddingProviderName, inputVersion: skillForgeRemoteEmbeddingInputVersion, dims: 3 };
    const fromPrefixedEcho = canonicalSkillEmbeddingMetadata({ ...base, model: "openai/text-embedding-3-small" });
    const fromBareEcho = canonicalSkillEmbeddingMetadata({ ...base, model: "text-embedding-3-small" });

    expect(fromPrefixedEcho).toEqual(fromBareEcho);
    expect(guardedCosineSimilarity({
      left: [1, 0, 0],
      right: [1, 0, 0],
      leftMetadata: fromPrefixedEcho,
      rightMetadata: fromBareEcho
    })).toMatchObject({ comparable: true });
  });

  it("still refuses to merge genuinely different spaces", () => {
    const remote = canonicalSkillEmbeddingMetadata({
      provider: skillForgeRemoteEmbeddingProviderName,
      model: "openai/text-embedding-3-small",
      inputVersion: skillForgeRemoteEmbeddingInputVersion,
      dims: 3
    });
    const gemini = canonicalSkillEmbeddingMetadata({
      provider: GEMINI_EMBEDDING_PROVIDER_NAME,
      model: "gemini-embedding-2",
      inputVersion: GEMINI_EMBEDDING_INPUT_VERSION,
      dims: 3
    });

    expect(guardedCosineSimilarity({
      left: [1, 0, 0],
      right: [1, 0, 0],
      leftMetadata: remote,
      rightMetadata: gemini
    })).toMatchObject({ comparable: false, reason: "metadata-mismatch" });
  });
});

describe("skillForgeEmbeddingMetadata canonicalizes at construction", () => {
  it("stamps the canonical stored model for a prefixed remote echo", () => {
    expect(skillForgeEmbeddingMetadata({
      provider: skillForgeRemoteEmbeddingProviderName,
      model: skillForgeRemoteEmbeddingsDefaultModel,
      inputVersion: skillForgeRemoteEmbeddingInputVersion,
      dims: 1536
    })).toEqual({
      provider: skillForgeRemoteEmbeddingProviderName,
      model: "text-embedding-3-small",
      inputVersion: skillForgeRemoteEmbeddingInputVersion,
      dims: 1536
    });
  });

  it("leaves the lexical default identity untouched", () => {
    expect(skillForgeEmbeddingMetadata()).toEqual({
      provider: skillForgeLexicalEmbeddingProvider,
      model: skillForgeLexicalEmbeddingModel,
      inputVersion: skillForgeLexicalEmbeddingInputVersion,
      dims: DEFAULT_EMBEDDING_DIMENSIONS
    });
  });
});

describe("skillForgeEmbeddingMetadataForProvider", () => {
  it("uses one canonical tuple for the plan-time default and write-time gateway echo", () => {
    const provider = {
      name: skillForgeRemoteEmbeddingProviderName,
      defaultModel: skillForgeRemoteEmbeddingsDefaultModel
    };
    const expected = {
      provider: skillForgeRemoteEmbeddingProviderName,
      model: "text-embedding-3-small",
      inputVersion: skillForgeRemoteEmbeddingInputVersion,
      dims: DEFAULT_EMBEDDING_DIMENSIONS
    };

    expect(skillForgeEmbeddingMetadataForProvider(provider)).toEqual(expected);
    expect(skillForgeEmbeddingMetadataForProvider(
      provider,
      "openai/text-embedding-3-small",
      DEFAULT_EMBEDDING_DIMENSIONS
    )).toEqual(expected);
  });
});

describe("provider results keep the raw gateway echo (option-2 semantics)", () => {
  const FAKE_KEY = "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx";

  function echoingProvider(echo: string | undefined) {
    return new RemoteEmbeddingProvider({
      apiKey: FAKE_KEY,
      dimensions: 4,
      fetch: async (_url: string | URL, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as { input: string[] };
        return new Response(JSON.stringify({
          data: body.input.map((_, index) => ({ index, embedding: [0.1, 0.2, 0.3, 0.4] })),
          ...(echo === undefined ? {} : { model: echo })
        }), { status: 200 });
      }
    });
  }

  it("reports the gateway's prefixed echo verbatim on the RESULT object", async () => {
    const result = await echoingProvider("openai/text-embedding-3-small").embed({ text: "hello", dimensions: 4 });
    expect(result.model).toBe("openai/text-embedding-3-small");
  });

  it("reports the gateway's bare echo verbatim on the RESULT object", async () => {
    const result = await echoingProvider("text-embedding-3-small").embed({ text: "hello", dimensions: 4 });
    expect(result.model).toBe("text-embedding-3-small");
  });

  it("falls back to the prefixed request model when the gateway omits model", async () => {
    // This is the exact bifurcation trigger: no echo → the PREFIXED request model would be stored.
    const result = await echoingProvider(undefined).embed({ text: "hello", dimensions: 4 });
    expect(result.model).toBe(skillForgeRemoteEmbeddingsDefaultModel);
    expect(result.model).toBe("openai/text-embedding-3-small");
  });
});

describe("write seam: prepareSkillForgeEmbeddings stamps canonical identity", () => {
  const FAKE_KEY = "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx";

  function remoteProviderEchoing(echo: string | undefined) {
    return new RemoteEmbeddingProvider({
      apiKey: FAKE_KEY,
      dimensions: 4,
      fetch: async (_url: string | URL, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as { input: string[] };
        return new Response(JSON.stringify({
          data: body.input.map((_, index) => ({ index, embedding: [0.1, 0.2, 0.3, 0.4] })),
          ...(echo === undefined ? {} : { model: echo })
        }), { status: 200 });
      }
    });
  }

  function skill(name: string) {
    return createSkillCandidate({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      name,
      description: "Verify deploy health.",
      triggerReason: "Before publishing a release.",
      status: "active"
    });
  }

  it.each([
    ["prefixed echo", "openai/text-embedding-3-small"],
    ["bare echo", "text-embedding-3-small"],
    ["no echo at all", undefined]
  ])("converges %s onto the single live stored model", async (_label, echo) => {
    const candidate = skill("Deploy Gate");
    const prepared = await prepareSkillForgeEmbeddings({
      skills: [candidate],
      provider: remoteProviderEchoing(echo),
      dimensions: 4
    });

    expect(prepared.skillEmbeddings.get(candidate.id)?.metadata).toEqual({
      provider: skillForgeRemoteEmbeddingProviderName,
      model: "text-embedding-3-small",
      inputVersion: skillForgeRemoteEmbeddingInputVersion,
      dims: 4
    });
  });

  it("keeps query and skill metadata in the SAME space across differing echoes", async () => {
    // A query embedded while the gateway echoes bare must still match skills embedded while it
    // echoed prefixed — that cross-echo equality is the whole point of the seam.
    const candidate = skill("Deploy Gate");
    const viaPrefixed = await prepareSkillForgeEmbeddings({
      skills: [candidate], queryText: "deploy", provider: remoteProviderEchoing("openai/text-embedding-3-small"), dimensions: 4
    });
    const viaBare = await prepareSkillForgeEmbeddings({
      skills: [candidate], queryText: "deploy", provider: remoteProviderEchoing("text-embedding-3-small"), dimensions: 4
    });

    expect(viaPrefixed.queryEmbedding?.metadata).toEqual(viaBare.queryEmbedding?.metadata);
    expect(viaPrefixed.skillEmbeddings.get(candidate.id)?.metadata).toEqual(viaPrefixed.queryEmbedding?.metadata);
    expect(guardedCosineSimilarity({
      left: [1, 0, 0, 0],
      right: [1, 0, 0, 0],
      leftMetadata: viaPrefixed.skillEmbeddings.get(candidate.id)?.metadata,
      rightMetadata: viaBare.queryEmbedding?.metadata
    })).toMatchObject({ comparable: true });
  });

  it("leaves the deterministic space's identity alone", async () => {
    const candidate = skill("Deploy Gate");
    const prepared = await prepareSkillForgeEmbeddings({
      skills: [candidate],
      provider: new DeterministicEmbeddingProvider(8),
      dimensions: 8
    });

    expect(prepared.skillEmbeddings.get(candidate.id)?.metadata).toMatchObject({
      provider: "deterministic-test",
      model: "deterministic-test-embedding"
    });
  });
});

describe("query seam: the ANN guard tuple is built in the stored form", () => {
  function makeStore(capture: Array<Record<string, unknown>>) {
    const builder: Record<string, unknown> = {};
    for (const method of [
      "select", "insert", "upsert", "update", "delete", "eq", "neq", "is", "or", "in",
      "not", "gt", "gte", "lt", "lte", "order", "limit", "range", "filter", "contains", "overlaps"
    ]) builder[method] = () => builder;
    builder.maybeSingle = () => builder;
    builder.single = () => builder;
    builder.then = (onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) =>
      Promise.resolve({ data: [], error: null }).then(onFulfilled, onRejected);

    const provider: EmbeddingProvider = {
      name: "test-fixed-embedding",
      defaultModel: "test-embedding",
      embed: async () => ({
        model: "test-embedding",
        dimensions: DEFAULT_EMBEDDING_DIMENSIONS,
        vector: new Array(DEFAULT_EMBEDDING_DIMENSIONS).fill(0.01)
      })
    };
    const client = {
      from: () => builder,
      rpc: (fn: string, args?: Record<string, unknown>) => {
        if (fn === "search_skill_candidates_by_embedding") capture.push(args ?? {});
        return Promise.resolve({ data: [], error: null });
      }
    } as unknown as SupabaseClient;

    return new SupabaseHubStore(createEmptyDataset(), {
      url: "https://test.supabase.co",
      serviceRoleKey: "service_role_test_key_not_a_real_secret",
      retrievalEmbeddingProvider: provider,
      client
    });
  }

  it.each([
    ["a prefixed query echo", "openai/text-embedding-3-small"],
    ["an already-canonical query", "text-embedding-3-small"]
  ])("sends the canonical stored model to the RPC for %s", async (_label, queryModel) => {
    const capture: Array<Record<string, unknown>> = [];
    const store = makeStore(capture);

    await store.searchSkillsByEmbedding({
      workspaceId: "ws_demo",
      queryEmbedding: [1, 0, 0, 0],
      queryEmbeddingMetadata: {
        provider: skillForgeRemoteEmbeddingProviderName,
        model: queryModel,
        inputVersion: skillForgeRemoteEmbeddingInputVersion,
        dims: 4
      }
    });

    expect(capture).toHaveLength(1);
    expect(capture[0]!.arg_embedding_model).toBe("text-embedding-3-small");
    expect(capture[0]!.arg_embedding_provider).toBe(skillForgeRemoteEmbeddingProviderName);
  });

  it("sends the prefixed stored model for the gemini space, never a stripped one", async () => {
    const capture: Array<Record<string, unknown>> = [];
    const store = makeStore(capture);

    await store.searchSkillsByEmbedding({
      workspaceId: "ws_demo",
      queryEmbedding: [1, 0, 0, 0],
      queryEmbeddingMetadata: {
        provider: GEMINI_EMBEDDING_PROVIDER_NAME,
        model: "models/gemini-embedding-2",
        inputVersion: GEMINI_EMBEDDING_INPUT_VERSION,
        dims: 1536
      }
    });

    expect(capture[0]!.arg_embedding_model).toBe("google/gemini-embedding-2");
  });

  it("sends the canonical stored model for every live pair, matching the row literally", async () => {
    // Back-compat pin: for the two forms LIVE in the hub today, the RPC must ask for exactly the
    // string those rows carry — asserted against the literal, not a round-trip through the function
    // under test. (The load-bearing fix pin is the write==query suite at the bottom of this file.)
    const expectations = [
      { provider: GEMINI_EMBEDDING_PROVIDER_NAME, inputVersion: GEMINI_EMBEDDING_INPUT_VERSION, expected: "google/gemini-embedding-2" },
      { provider: skillForgeRemoteEmbeddingProviderName, inputVersion: skillForgeRemoteEmbeddingInputVersion, expected: "text-embedding-3-small" }
    ] as const;

    for (const { provider, inputVersion, expected } of expectations) {
      const capture: Array<Record<string, unknown>> = [];
      const store = makeStore(capture);

      await store.searchSkillsByEmbedding({
        workspaceId: "ws_demo",
        queryEmbedding: [1, 0, 0, 0],
        queryEmbeddingMetadata: { provider, model: expected, inputVersion, dims: 1536 }
      });

      expect(capture[0]!.arg_embedding_model).toBe(expected);
    }

    // and those literals are exactly the pairs the live probe found
    expect(expectations.map((row) => row.expected)).toEqual(LIVE_STORED_PAIRS.map((pair) => pair.model));
  });
});

// Captures the actual row payload handed to PostgREST, so assertions land on what would reach
// skill_candidates.embedding_metadata — the column the ANN guard compares by raw equality.
function persistCaptureStore(rows: Map<string, Array<Record<string, unknown>>>): SupabaseHubStore {
  const tableRows = (table: string): Array<Record<string, unknown>> => {
    let value = rows.get(table);
    if (!value) {
      value = [];
      rows.set(table, value);
    }
    return value;
  };

  const makeBuilder = (table: string): Record<string, unknown> => {
    const builder: Record<string, unknown> = {};
    for (const method of [
      "select", "update", "delete", "eq", "neq", "is", "or", "in",
      "not", "gt", "gte", "lt", "lte", "order", "limit", "range", "filter", "contains", "overlaps"
    ]) builder[method] = () => builder;
    const record = (row: Record<string, unknown> | Array<Record<string, unknown>>) => {
      tableRows(table).push(...(Array.isArray(row) ? row : [row]));
      return builder;
    };
    builder.insert = record;
    builder.upsert = record;
    builder.maybeSingle = () => builder;
    builder.single = () => builder;
    builder.then = (onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) =>
      Promise.resolve({ data: [], error: null }).then(onFulfilled, onRejected);
    return builder;
  };

  return new SupabaseHubStore(createDemoDataset(), {
    url: "http://127.0.0.1:1",
    serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
    client: {
      from: (table: string) => makeBuilder(table),
      rpc: () => Promise.resolve({ data: [], error: null })
    } as unknown as SupabaseClient
  });
}

function annCaptureStore(capture: Array<Record<string, unknown>>): SupabaseHubStore {
  const builder: Record<string, unknown> = {};
  for (const method of [
    "select", "insert", "upsert", "update", "delete", "eq", "neq", "is", "or", "in",
    "not", "gt", "gte", "lt", "lte", "order", "limit", "range", "filter", "contains", "overlaps"
  ]) builder[method] = () => builder;
  builder.maybeSingle = () => builder;
  builder.single = () => builder;
  builder.then = (onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) =>
    Promise.resolve({ data: [], error: null }).then(onFulfilled, onRejected);

  return new SupabaseHubStore(createEmptyDataset(), {
    url: "https://test.supabase.co",
    serviceRoleKey: "service_role_test_key_not_a_real_secret",
    client: {
      from: () => builder,
      rpc: (fn: string, args?: Record<string, unknown>) => {
        if (fn === "search_skill_candidates_by_embedding") capture.push(args ?? {});
        return Promise.resolve({ data: [], error: null });
      }
    } as unknown as SupabaseClient
  });
}

async function persistedEmbeddingMetadata(
  metadata: SkillEmbeddingMetadata,
  id = "44444444-4444-4444-8444-444444444444"
): Promise<SkillEmbeddingMetadata> {
  const rows = new Map<string, Array<Record<string, unknown>>>();
  const store = persistCaptureStore(rows);
  store.appendSkillCandidate(createSkillCandidate({
    id,
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    name: "Embedded Skill",
    description: "Carries non-canonical embedding metadata.",
    triggerReason: "Persist-seam canonicalization.",
    embedding: [0.1, 0.2, 0.3],
    embeddingMetadata: metadata
  }));
  await store.flush();
  return (rows.get("skill_candidates") ?? []).at(-1)?.embedding_metadata as SkillEmbeddingMetadata;
}

describe("persist seam: persistSkill writes the canonical stored form", () => {
  // Every pre-existing assertion on a persisted embedding_metadata row uses the deterministic-test
  // space, which canonicalization deliberately skips — so none of them can detect this seam, and
  // deleting it left every skill-persistence suite green. These drive NON-canonical remote and
  // gemini forms through appendSkillCandidate + flush(): remove the canonicalization in
  // persistSkill and each of these fails.
  it.each([
    {
      label: "a prefixed remote echo",
      provider: skillForgeRemoteEmbeddingProviderName,
      model: "openai/text-embedding-3-small",
      inputVersion: skillForgeRemoteEmbeddingInputVersion,
      expected: "text-embedding-3-small"
    },
    {
      label: "a bare gemini echo",
      provider: GEMINI_EMBEDDING_PROVIDER_NAME,
      model: "gemini-embedding-2",
      inputVersion: GEMINI_EMBEDDING_INPUT_VERSION,
      expected: "google/gemini-embedding-2"
    },
    {
      label: "a models/-qualified gemini echo",
      provider: GEMINI_EMBEDDING_PROVIDER_NAME,
      model: "models/gemini-embedding-2",
      inputVersion: GEMINI_EMBEDDING_INPUT_VERSION,
      expected: "google/gemini-embedding-2"
    }
  ])("stores the canonical model when the candidate carries $label", async ({ provider, model, inputVersion, expected }) => {
    const persisted = await persistedEmbeddingMetadata({ provider, model, inputVersion, dims: 1536 });

    expect(persisted.model).toBe(expected);
    expect(persisted.model).not.toBe(model); // the raw non-canonical form must NOT reach the column
    expect(persisted).toEqual({ provider, model: expected, inputVersion, dims: 1536 });
  });

  it.each(LIVE_STORED_PAIRS)(
    "leaves an already-canonical $provider row byte-identical",
    async ({ provider, model }) => {
      const inputVersion = provider === GEMINI_EMBEDDING_PROVIDER_NAME
        ? GEMINI_EMBEDDING_INPUT_VERSION
        : skillForgeRemoteEmbeddingInputVersion;
      const persisted = await persistedEmbeddingMetadata({ provider, model, inputVersion, dims: 1536 });

      expect(persisted.model).toBe(model);
    }
  );

  it("does not rewrite a space it does not own on the way to the column", async () => {
    const persisted = await persistedEmbeddingMetadata({
      provider: "deterministic-test",
      model: "deterministic-test-embedding",
      inputVersion: "skill-forge-deterministic-test-v1",
      dims: 1536
    });

    expect(persisted.model).toBe("deterministic-test-embedding");
  });
});

describe("write==query: one literal model reaches both the column and the RPC", () => {
  // The load-bearing end-to-end invariant. The SAME non-canonical echo fed into both seams must
  // produce the SAME literal string — asserted against a hard-coded expectation rather than a
  // round-trip through the function under test, so stubbing canonicalization fails this outright.
  it.each([
    {
      label: "gemini bare echo",
      provider: GEMINI_EMBEDDING_PROVIDER_NAME,
      echo: "gemini-embedding-2",
      inputVersion: GEMINI_EMBEDDING_INPUT_VERSION,
      expected: "google/gemini-embedding-2"
    },
    {
      label: "gemini models/-qualified echo",
      provider: GEMINI_EMBEDDING_PROVIDER_NAME,
      echo: "models/gemini-embedding-2",
      inputVersion: GEMINI_EMBEDDING_INPUT_VERSION,
      expected: "google/gemini-embedding-2"
    },
    {
      label: "remote prefixed echo",
      provider: skillForgeRemoteEmbeddingProviderName,
      echo: "openai/text-embedding-3-small",
      inputVersion: skillForgeRemoteEmbeddingInputVersion,
      expected: "text-embedding-3-small"
    },
    {
      label: "remote bare echo",
      provider: skillForgeRemoteEmbeddingProviderName,
      echo: "text-embedding-3-small",
      inputVersion: skillForgeRemoteEmbeddingInputVersion,
      expected: "text-embedding-3-small"
    }
  ])("$label lands as the same literal on the column and the ANN arg", async ({ provider, echo, inputVersion, expected }) => {
    const metadata: SkillEmbeddingMetadata = { provider, model: echo, inputVersion, dims: 1536 };

    const written = await persistedEmbeddingMetadata(metadata, "55555555-5555-4555-8555-555555555555");

    const capture: Array<Record<string, unknown>> = [];
    await annCaptureStore(capture).searchSkillsByEmbedding({
      workspaceId: "ws_demo",
      queryEmbedding: [1, 0, 0, 0],
      queryEmbeddingMetadata: metadata
    });
    const queried = capture[0]!.arg_embedding_model;

    expect(written.model).toBe(expected);
    expect(queried).toBe(expected);
    expect(queried).toBe(written.model);
  });
});
