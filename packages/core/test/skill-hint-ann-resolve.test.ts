import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildContextBundle,
  buildContextFrameFromBundle,
  normalizeSkillHintAnnCacheKey,
  remoteSkillHintEmbeddingEnabled,
  resolveSkillHintAnnCandidates,
  resolveSkillHintAnnTimeouts,
  skillHintAnnArmEnabled,
  type SkillHintAnnCache,
  type SkillHintAnnCacheEntry
} from "../src/context.js";
import { resolveHostSkillHintAugmentation, resolveSkillHintPlan } from "../src/host-integration.js";
import { resolveSkillHintArmRequest } from "../src/context/skill-hint-runtime.js";
import { knobNumber } from "../src/tuning/accessors.js";
import { DEFAULT_TUNING } from "../src/tuning/defaults.js";
import { clearRetrievalCache } from "../src/retrieval.js";
import { createDemoDataset } from "../src/fixtures.js";
import type { SearchSkillsByEmbeddingInput } from "../src/contracts/repositories.js";
import type { ContextBundle, HookEventRecord, SkillCandidate } from "../src/types.js";

// skills.continuous-learning.v1 — D4 item 4: the live ANN arm (query-time embedding + store ANN).
// The latency contract is the point of this suite: NEVER block or throw, dormant unless a remote
// provider is configured, bounded timeout with graceful skip, and per-session caching. Every
// degrade path is exercised. Tests inject `embedQuery` to bypass the remote env gate hermetically.

function skill(overrides: Partial<SkillCandidate> & { id: string; name: string }): SkillCandidate {
  const base = createDemoDataset().skills[0]!;
  return {
    ...base,
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    status: "active",
    origin: "agent",
    description: overrides.triggerReason ?? overrides.name,
    triggerReason: overrides.triggerReason ?? overrides.name,
    sourceReceiptIds: [],
    evidence: {},
    metadata: {},
    draftContent: undefined,
    draftManifest: undefined,
    embedding: undefined,
    embeddingMetadata: undefined,
    duplicateOf: undefined,
    ...overrides
  };
}

const queryEmbedding: SkillHintAnnCacheEntry = {
  queryEmbedding: [0.1, 0.2, 0.3],
  queryEmbeddingMetadata: { provider: "openai-compatible", model: "text-embedding-3-small", inputVersion: "v1", dims: 3 }
};

function storeReturning(
  candidates: SkillCandidate[],
  calls: SearchSkillsByEmbeddingInput[] = [],
  dataset: ReturnType<typeof createDemoDataset> = createDemoDataset()
) {
  return {
    calls,
    snapshot: () => dataset,
    searchSkillsByEmbedding: async (input: SearchSkillsByEmbeddingInput): Promise<SkillCandidate[]> => {
      calls.push(input);
      return candidates;
    }
  };
}

const baseInput = {
  workspaceId: "ws_demo" as const,
  projectId: "proj_serai" as const,
  actorId: "agent_codex" as const
};

describe("remoteSkillHintEmbeddingEnabled (env gate)", () => {
  it("is false without an explicit remote provider selection", () => {
    expect(remoteSkillHintEmbeddingEnabled({})).toBe(false);
    expect(remoteSkillHintEmbeddingEnabled({ OPENROUTER_API_KEY: "sk-FAKE_TEST_TOKEN_x" })).toBe(false);
  });

  it("is false in test/demo mode even with a remote provider + key", () => {
    expect(remoteSkillHintEmbeddingEnabled({ NODE_ENV: "test", SERAI_SKILL_FORGE_EMBEDDING_PROVIDER: "remote", OPENROUTER_API_KEY: "sk-FAKE_TEST_TOKEN_x" })).toBe(false);
    expect(remoteSkillHintEmbeddingEnabled({ SERAI_RUNTIME_MODE: "demo", SERAI_SKILL_FORGE_EMBEDDING_PROVIDER: "remote", OPENROUTER_API_KEY: "sk-FAKE_TEST_TOKEN_x" })).toBe(false);
  });

  it("is true only when a remote provider is explicitly selected with a key present", () => {
    expect(remoteSkillHintEmbeddingEnabled({ SERAI_SKILL_FORGE_EMBEDDING_PROVIDER: "remote", OPENROUTER_API_KEY: "sk-FAKE_TEST_TOKEN_x" })).toBe(true);
    expect(remoteSkillHintEmbeddingEnabled({ SERAI_SKILL_FORGE_EMBEDDING_PROVIDER: "openrouter", SERAI_EMBEDDINGS_API_KEY: "sk-FAKE_TEST_TOKEN_x" })).toBe(true);
    // Selected but no key → still off.
    expect(remoteSkillHintEmbeddingEnabled({ SERAI_SKILL_FORGE_EMBEDDING_PROVIDER: "remote" })).toBe(false);
  });
});

describe("semantic hint arm knob defaults (what ships)", () => {
  // Pinned as LITERALS on purpose: every other budget assertion in this file reads the knobs back
  // through knobNumber, so a silent regression in the DEFAULTS (someone restoring the 400/0
  // envelope that killed 76 of 77 live attempts) would red nothing anywhere.
  it("ships the split budget at 500ms embed / 300ms search", () => {
    expect(knobNumber("skillForge.annEmbedTimeoutMs")).toBe(500);
    expect(knobNumber("skillForge.annSearchTimeoutMs")).toBe(300);
  });

  // G0: merging the hook wiring must not flip per-prompt third-party egress on for a workspace
  // that already sets the SHARED embedding-provider env for skill-forge dedup.
  it("ships the hook-path arm DARK (skillForge.annHintArmEnabled = 0)", () => {
    expect(knobNumber("skillForge.annHintArmEnabled")).toBe(0);
    expect(skillHintAnnArmEnabled()).toBe(false);
  });

  it("reads the workspace override when the operator turns it on", () => {
    const tuning = {
      ...DEFAULT_TUNING,
      knobs: {
        ...DEFAULT_TUNING.knobs,
        "skillForge.annHintArmEnabled": { ...DEFAULT_TUNING.knobs["skillForge.annHintArmEnabled"]!, value: 1 }
      }
    };
    expect(skillHintAnnArmEnabled(tuning)).toBe(true);
  });
});

describe("resolveSkillHintAnnCandidates (latency-safe live arm)", () => {
  it("skips a blank task without touching the store", async () => {
    const store = storeReturning([skill({ id: "s1", name: "A" })]);
    const result = await resolveSkillHintAnnCandidates({ ...baseInput, store, task: "   " });
    expect(result.status).toBe("skipped-no-task");
    expect(result.annCandidates).toEqual([]);
    expect(result.degraded).toBe(false);
    expect(result.execution).toMatchObject({
      status: "skipped-no-task",
      stage: "preflight",
      // W0.3: the single 400ms embed+search envelope is gone. The default whole-arm bound is now
      // the SUM of the two stage knobs, and the record names each stage's own budget so a live
      // timeout is attributable instead of anonymous.
      timeoutMs: knobNumber("skillForge.annEmbedTimeoutMs") + knobNumber("skillForge.annSearchTimeoutMs"),
      embedTimeoutMs: knobNumber("skillForge.annEmbedTimeoutMs"),
      searchTimeoutMs: knobNumber("skillForge.annSearchTimeoutMs"),
      cacheStatus: "not-checked"
    });
    // Never attempted → no stage was measured.
    expect(result.execution.embedMs).toBeUndefined();
    expect(result.execution.searchMs).toBeUndefined();
    expect(store.calls).toHaveLength(0);
  });

  it("is dormant when no remote provider is configured and no embedder is injected (no store call)", async () => {
    const store = storeReturning([skill({ id: "s1", name: "A" })]);
    // env with no remote selection → remoteSkillHintEmbeddingEnabled false → skip, no HTTP, no ANN.
    const result = await resolveSkillHintAnnCandidates({ ...baseInput, store, task: "compile the report", env: {} });
    expect(result.status).toBe("skipped-no-provider");
    expect(result.annCandidates).toEqual([]);
    expect(result.execution).toMatchObject({
      status: "skipped-no-provider",
      stage: "preflight",
      cacheStatus: "not-checked"
    });
    expect(store.calls).toHaveLength(0);
  });

  it("returns the ANN shortlist on success (injected embedder + store)", async () => {
    const ann = skill({ id: "skill_ann", name: "ANN Only" });
    const store = storeReturning([ann]);
    const result = await resolveSkillHintAnnCandidates({
      ...baseInput,
      store,
      task: "compile the vesting schedule report",
      embedQuery: async () => queryEmbedding
    });
    expect(result.status).toBe("ok");
    expect(result.annCandidates.map((candidate) => candidate.id)).toEqual(["skill_ann"]);
    expect(store.calls[0]?.queryEmbedding).toEqual(queryEmbedding.queryEmbedding);
    expect(store.calls[0]?.queryEmbeddingMetadata).toEqual(queryEmbedding.queryEmbeddingMetadata);
    expect(result.execution).toMatchObject({
      status: "ok",
      stage: "complete",
      cacheStatus: "disabled"
    });
  });

  // SEC-1.c: the arm has no audience logic of its own; it only tells the store which actor the
  // caller will filter for, so a store with a windowed identity projection can resolve that viewer.
  it("forwards the caller's actor to the store as the viewer, and nothing when there is none", async () => {
    const withActor = storeReturning([skill({ id: "skill_ann", name: "ANN Only" })]);
    await resolveSkillHintAnnCandidates({ ...baseInput, store: withActor, task: "x", embedQuery: async () => queryEmbedding });
    expect(withActor.calls[0]?.viewerActorId).toBe("agent_codex");
    expect(withActor.calls[0]).toMatchObject({ workspaceId: "ws_demo", projectId: "proj_serai" });

    const withoutActor = storeReturning([skill({ id: "skill_ann", name: "ANN Only" })]);
    await resolveSkillHintAnnCandidates({
      workspaceId: "ws_demo", projectId: "proj_serai", store: withoutActor, task: "x", embedQuery: async () => queryEmbedding
    });
    expect(withoutActor.calls).toHaveLength(1);
    expect(withoutActor.calls[0]).not.toHaveProperty("viewerActorId");
  });

  it("reports empty (not degraded) when the store returns no candidates", async () => {
    const store = storeReturning([]);
    const result = await resolveSkillHintAnnCandidates({ ...baseInput, store, task: "x", embedQuery: async () => queryEmbedding });
    expect(result.status).toBe("empty");
    expect(result.degraded).toBe(false);
  });

  it("skips (empty, not degraded) when the embedder yields no vector", async () => {
    const store = storeReturning([skill({ id: "s1", name: "A" })]);
    const result = await resolveSkillHintAnnCandidates({ ...baseInput, store, task: "x", embedQuery: async () => undefined });
    expect(result.status).toBe("empty");
    expect(store.calls).toHaveLength(0);
    expect(result.execution.stage).toBe("embedding");
  });

  it("degrades gracefully (never throws) on an embedder error", async () => {
    const store = storeReturning([skill({ id: "s1", name: "A" })]);
    const result = await resolveSkillHintAnnCandidates({
      ...baseInput,
      store,
      task: "x",
      embedQuery: async () => { throw new Error("gateway 500"); }
    });
    expect(result.status).toBe("error");
    expect(result.degraded).toBe(true);
    expect(result.annCandidates).toEqual([]);
    expect(result.execution.stage).toBe("embedding");
  });

  it("degrades gracefully (never throws) on a store error", async () => {
    const store = {
      calls: [],
      searchSkillsByEmbedding: async (): Promise<SkillCandidate[]> => { throw new Error("db down"); }
    };
    const result = await resolveSkillHintAnnCandidates({ ...baseInput, store, task: "x", embedQuery: async () => queryEmbedding });
    expect(result.status).toBe("error");
    expect(result.degraded).toBe(true);
    expect(result.execution.stage).toBe("search");
  });

  it("times out gracefully when the arm exceeds the bounded budget", async () => {
    vi.useFakeTimers();
    const store = storeReturning([skill({ id: "s1", name: "A" })]);
    const pending = resolveSkillHintAnnCandidates({
      ...baseInput,
      store,
      task: "x",
      timeoutMs: 10,
      embedQuery: () => new Promise<SkillHintAnnCacheEntry>((resolve) => setTimeout(() => resolve(queryEmbedding), 80))
    });
    await vi.advanceTimersByTimeAsync(10);
    const result = await pending;
    expect(result.status).toBe("timeout");
    expect(result.degraded).toBe(true);
    expect(result.annCandidates).toEqual([]);
    expect(result.reason).toBe("skill-hint ANN embedding timed out");
    expect(result.execution).toMatchObject({
      status: "timeout",
      stage: "embedding",
      timeoutMs: 10,
      cacheStatus: "disabled"
    });
  });

  it("does not start search or write cache when embedding settles after timeout", async () => {
    vi.useFakeTimers();
    const store = storeReturning([skill({ id: "s1", name: "A" })]);
    const cache: SkillHintAnnCache = new Map();
    let resolveEmbedding: ((value: SkillHintAnnCacheEntry) => void) | undefined;
    const embedding = new Promise<SkillHintAnnCacheEntry>((resolve) => { resolveEmbedding = resolve; });
    const pending = resolveSkillHintAnnCandidates({
      ...baseInput,
      store,
      task: "x",
      timeoutMs: 10,
      cache,
      embedQuery: () => embedding
    });

    await vi.advanceTimersByTimeAsync(10);
    const result = await pending;
    resolveEmbedding?.(queryEmbedding);
    await Promise.resolve();
    await Promise.resolve();

    expect(result.execution).toMatchObject({ status: "timeout", stage: "embedding", elapsedMs: 10, cacheStatus: "miss" });
    expect(store.calls).toHaveLength(0);
    expect(cache.size).toBe(0);
    vi.useRealTimers();
  });

  it("labels a search timeout and suppresses a late cache commit", async () => {
    vi.useFakeTimers();
    const cache: SkillHintAnnCache = new Map();
    let resolveSearch: ((value: SkillCandidate[]) => void) | undefined;
    const calls: SearchSkillsByEmbeddingInput[] = [];
    const store = {
      calls,
      searchSkillsByEmbedding: (input: SearchSkillsByEmbeddingInput) => {
        calls.push(input);
        return new Promise<SkillCandidate[]>((resolve) => { resolveSearch = resolve; });
      }
    };
    const pending = resolveSkillHintAnnCandidates({
      ...baseInput,
      store,
      task: "x",
      timeoutMs: 10,
      limit: 3,
      cache,
      embedQuery: async () => queryEmbedding
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(store.calls).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(10);
    const result = await pending;
    resolveSearch?.([skill({ id: "s1", name: "A" })]);
    await Promise.resolve();
    await Promise.resolve();

    expect(result.reason).toBe("skill-hint ANN search timed out");
    expect(result.execution).toMatchObject({
      status: "timeout",
      stage: "search",
      elapsedMs: 10,
      timeoutMs: 10,
      searchLimit: 3,
      cacheStatus: "miss"
    });
    expect(cache.size).toBe(0);
    vi.useRealTimers();
  });

  it("caches the query embedding by normalized task within a session", async () => {
    const store = storeReturning([skill({ id: "skill_ann", name: "ANN Only" })]);
    const cache: SkillHintAnnCache = new Map();
    const embedQuery = vi.fn(async () => queryEmbedding);
    await resolveSkillHintAnnCandidates({ ...baseInput, store, task: "Compile  the report", cache, embedQuery });
    await resolveSkillHintAnnCandidates({ ...baseInput, store, task: "compile the report", cache, embedQuery });
    // Normalized (case/whitespace) key collapses both tasks → the embedder runs once, cache serves the rest.
    expect(embedQuery).toHaveBeenCalledTimes(1);
    expect(cache.has(normalizeSkillHintAnnCacheKey("compile the report"))).toBe(true);
  });
});

// W0.3 fix 3 — the split budget. Prod truth: 76 of 77 real attempts died inside ONE 400ms
// embed+search envelope. The embed is a remote HTTP call paid once per session; the search is a
// store call paid every hook. They now get separate, separately-attributable budgets.
describe("resolveSkillHintAnnCandidates budget split (W0.3 fix 3)", () => {
  afterEach(() => vi.useRealTimers());

  it("defaults each stage from its own knob and bounds the arm by their sum", async () => {
    const store = storeReturning([skill({ id: "s1", name: "A" })]);
    const result = await resolveSkillHintAnnCandidates({ ...baseInput, store, task: "x", embedQuery: async () => queryEmbedding });
    expect(result.execution.embedTimeoutMs).toBe(knobNumber("skillForge.annEmbedTimeoutMs"));
    expect(result.execution.searchTimeoutMs).toBe(knobNumber("skillForge.annSearchTimeoutMs"));
    expect(result.execution.timeoutMs).toBe(result.execution.embedTimeoutMs + result.execution.searchTimeoutMs);
    // The embed budget must be the generous one — it is what a cold session pays once.
    expect(result.execution.embedTimeoutMs).toBeGreaterThan(result.execution.searchTimeoutMs);
  });

  // W0.3 F7: both stage knobs are individually in-bounds at 0, and 0 has always been documented as
  // "this stage rides the whole-arm bound". Zeroing BOTH used to derive a whole-arm bound of 0 —
  // which disables the guard entirely, i.e. an UNBOUNDED remote call on a hook.
  it("never derives an unbounded arm from two in-bounds zero stage knobs", () => {
    const zeroed = {
      ...DEFAULT_TUNING,
      knobs: {
        ...DEFAULT_TUNING.knobs,
        "skillForge.annEmbedTimeoutMs": { ...DEFAULT_TUNING.knobs["skillForge.annEmbedTimeoutMs"]!, value: 0 },
        "skillForge.annSearchTimeoutMs": { ...DEFAULT_TUNING.knobs["skillForge.annSearchTimeoutMs"]!, value: 0 }
      }
    };
    expect(resolveSkillHintAnnTimeouts({ tuning: zeroed })).toEqual({
      embedTimeoutMs: 0,
      searchTimeoutMs: 0,
      overallTimeoutMs: 5_000
    });
    // One stage at zero still rides the other's budget — unchanged, and still bounded.
    expect(resolveSkillHintAnnTimeouts({ embedTimeoutMs: 0, searchTimeoutMs: 300 }).overallTimeoutMs).toBe(300);
    // An EXPLICIT whole-arm override stays authoritative, including an explicit 0.
    expect(resolveSkillHintAnnTimeouts({ timeoutMs: 0, tuning: zeroed }).overallTimeoutMs).toBe(0);
  });

  it("actually guards the arm when both stage knobs are zeroed", async () => {
    vi.useFakeTimers();
    const zeroed = {
      ...DEFAULT_TUNING,
      knobs: {
        ...DEFAULT_TUNING.knobs,
        "skillForge.annEmbedTimeoutMs": { ...DEFAULT_TUNING.knobs["skillForge.annEmbedTimeoutMs"]!, value: 0 },
        "skillForge.annSearchTimeoutMs": { ...DEFAULT_TUNING.knobs["skillForge.annSearchTimeoutMs"]!, value: 0 }
      }
    };
    const store = storeReturning([skill({ id: "s1", name: "A" })]);
    const pending = resolveSkillHintAnnCandidates({
      ...baseInput,
      store,
      task: "x",
      tuning: zeroed,
      embedQuery: () => new Promise<SkillHintAnnCacheEntry>(() => { /* never settles */ })
    });
    await vi.advanceTimersByTimeAsync(5_000);
    const result = await pending;
    expect(result.execution).toMatchObject({ status: "timeout", stage: "embedding", timeoutMs: 5_000 });
    expect(result.degraded).toBe(true);
  });

  it("honors a workspace tuning override for both stage knobs", async () => {
    const tuning = {
      ...DEFAULT_TUNING,
      knobs: {
        ...DEFAULT_TUNING.knobs,
        "skillForge.annEmbedTimeoutMs": { ...DEFAULT_TUNING.knobs["skillForge.annEmbedTimeoutMs"]!, value: 1200 },
        "skillForge.annSearchTimeoutMs": { ...DEFAULT_TUNING.knobs["skillForge.annSearchTimeoutMs"]!, value: 150 }
      }
    };
    const store = storeReturning([skill({ id: "s1", name: "A" })]);
    const result = await resolveSkillHintAnnCandidates({ ...baseInput, store, task: "x", tuning, embedQuery: async () => queryEmbedding });
    expect(result.execution).toMatchObject({ embedTimeoutMs: 1200, searchTimeoutMs: 150, timeoutMs: 1350 });
  });

  it.each([
    { label: "negative", value: -5, expected: 0 },
    { label: "NaN", value: Number.NaN, expected: 0 },
    { label: "over the ceiling", value: 9_999_999, expected: 5_000 }
  ])("bounds-checks an out-of-range $label embed override to $expected", async ({ value, expected }) => {
    const store = storeReturning([skill({ id: "s1", name: "A" })]);
    const result = await resolveSkillHintAnnCandidates({
      ...baseInput,
      store,
      task: "x",
      embedTimeoutMs: value,
      embedQuery: async () => queryEmbedding
    });
    expect(result.execution.embedTimeoutMs).toBe(expected);
  });

  it("times out the embed stage on ITS budget while the search budget is still untouched", async () => {
    vi.useFakeTimers();
    const store = storeReturning([skill({ id: "s1", name: "A" })]);
    const pending = resolveSkillHintAnnCandidates({
      ...baseInput,
      store,
      task: "x",
      embedTimeoutMs: 40,
      searchTimeoutMs: 500,
      embedQuery: () => new Promise<SkillHintAnnCacheEntry>(() => { /* never settles */ })
    });
    await vi.advanceTimersByTimeAsync(40);
    const result = await pending;
    expect(result.execution).toMatchObject({
      status: "timeout",
      stage: "embedding",
      elapsedMs: 40,
      embedTimeoutMs: 40,
      searchTimeoutMs: 500,
      timeoutMs: 540
    });
    // A generous SEARCH budget must not extend the embed stage — that is the whole point of the split.
    expect(store.calls).toHaveLength(0);
  });

  it("gives the search stage its own budget instead of the embed's leftovers", async () => {
    vi.useFakeTimers();
    const calls: SearchSkillsByEmbeddingInput[] = [];
    const store = {
      calls,
      searchSkillsByEmbedding: (input: SearchSkillsByEmbeddingInput) => {
        calls.push(input);
        return new Promise<SkillCandidate[]>(() => { /* never settles */ });
      }
    };
    const pending = resolveSkillHintAnnCandidates({
      ...baseInput,
      store,
      task: "x",
      embedTimeoutMs: 400,
      searchTimeoutMs: 60,
      // Embedding burns 300ms — under the OLD shared 400ms envelope the search would have had 100ms;
      // it now gets its own 60ms window measured from when the search actually started.
      embedQuery: () => new Promise<SkillHintAnnCacheEntry>((resolve) => setTimeout(() => resolve(queryEmbedding), 300))
    });
    await vi.advanceTimersByTimeAsync(300);
    expect(store.calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(60);
    const result = await pending;
    expect(result.execution).toMatchObject({ status: "timeout", stage: "search", embedMs: 300 });
    expect(result.reason).toBe("skill-hint ANN search timed out");
  });

  it("clips a stage to the remaining overall budget when the caller pins one", async () => {
    vi.useFakeTimers();
    const store = storeReturning([skill({ id: "s1", name: "A" })]);
    const pending = resolveSkillHintAnnCandidates({
      ...baseInput,
      store,
      task: "x",
      // An explicit whole-arm bound stays authoritative: the 900ms embed stage cannot outlive it.
      timeoutMs: 25,
      embedTimeoutMs: 900,
      searchTimeoutMs: 900,
      embedQuery: () => new Promise<SkillHintAnnCacheEntry>(() => { /* never settles */ })
    });
    await vi.advanceTimersByTimeAsync(25);
    const result = await pending;
    expect(result.execution).toMatchObject({ status: "timeout", stage: "embedding", elapsedMs: 25, timeoutMs: 25 });
  });

  it("skips the embed stage entirely on a cache hit (the warm-prompt path)", async () => {
    const store = storeReturning([skill({ id: "skill_ann", name: "ANN Only" })]);
    const cache: SkillHintAnnCache = new Map();
    const embedQuery = vi.fn(async () => queryEmbedding);
    const cold = await resolveSkillHintAnnCandidates({ ...baseInput, store, task: "compile the report", cache, embedQuery });
    expect(cold.execution.cacheStatus).toBe("miss");

    // A warm prompt must not pay the embed budget at all — the second call embeds nothing even
    // with an embed budget of ZERO (which would otherwise be an instant embed-stage timeout).
    const warm = await resolveSkillHintAnnCandidates({
      ...baseInput,
      store,
      task: "Compile  the  report",
      cache,
      embedTimeoutMs: 0,
      embedQuery
    });
    expect(embedQuery).toHaveBeenCalledTimes(1);
    expect(warm.status).toBe("ok");
    expect(warm.execution).toMatchObject({ cacheStatus: "hit", embedMs: 0 });
  });
});

describe("resolveSkillHintArmRequest (one arm decision for every evaluator)", () => {
  it.each(["SessionStart", "UserPromptSubmit"])("marks %s eligible", (eventName) => {
    expect(resolveSkillHintArmRequest({ eventName, task: "ship the thing" })).toEqual({
      eligible: true,
      task: "ship the thing",
      lexicalOnly: false
    });
  });

  it.each(["PreToolUse", "PostToolUse", "Stop", "PreCompact", "SubagentStart"])(
    "leaves %s ineligible so no hint-arm work is done on it",
    (eventName) => {
      expect(resolveSkillHintArmRequest({ eventName, task: "ship the thing" })).toEqual({ eligible: false, lexicalOnly: false });
    }
  );

  it("falls back to the task hint when the payload carries no task (fleet-lane SessionStart)", () => {
    expect(resolveSkillHintArmRequest({ eventName: "SessionStart", taskHint: "wire the ann arm" })).toEqual({
      eligible: true,
      task: "wire the ann arm",
      lexicalOnly: false
    });
  });

  it("declares an interactive claude-code SessionStart lexical-only rather than a no-task skip", () => {
    expect(resolveSkillHintArmRequest({ eventName: "SessionStart" })).toEqual({ eligible: true, lexicalOnly: true });
    expect(resolveSkillHintArmRequest({ eventName: "SessionStart", task: "   ", taskHint: "  " })).toEqual({
      eligible: true,
      lexicalOnly: true
    });
  });

  it("prefers the explicit task over the hint", () => {
    expect(resolveSkillHintArmRequest({ eventName: "UserPromptSubmit", task: "explicit", taskHint: "hint" }).task).toBe("explicit");
  });
});

describe("resolveHostSkillHintAugmentation (host caller primitive)", () => {
  const sessionScope = { workspaceId: "ws_demo" as const, projectId: "proj_serai" as const, actorId: "agent_codex", surface: "codex" as const, sessionId: "sess_1" };

  it("resolves ANN candidates AND session-suppression together", async () => {
    const ann = skill({ id: "skill_ann", name: "ANN Only" });
    const store = storeReturning([ann]);
    const priorOffer: HookEventRecord = {
      id: "prior", workspaceId: "ws_demo", projectId: "proj_serai", scope: "project",
      actorId: "agent_codex", surface: "codex", sessionId: "sess_1", eventName: "UserPromptSubmit",
      decision: "allow", reason: "t", createdAt: "2026-07-05T11:00:00.000Z",
      metadata: { skillHints: [{ slug: "offered-earlier", name: "Offered", skillId: "s", suggestionKey: "k" }] }
    };
    const result = await resolveHostSkillHintAugmentation({
      store,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      task: "compile the report",
      embedQuery: async () => queryEmbedding,
      sessionEvents: [priorOffer],
      actorId: sessionScope.actorId,
      sessionScope
    });
    expect(result.skillHintAnnCandidates.map((candidate) => candidate.id)).toEqual(["skill_ann"]);
    expect(result.suppressSkillHintSlugs).toContain("offered-earlier");
    // The viewer is `input.actorId`, the same field the audience filter reads.
    expect(store.calls[0]?.viewerActorId).toBe(sessionScope.actorId);
  });

  it("yields empty suppression when no session events are supplied (first frame / pull)", async () => {
    const store = storeReturning([]);
    const result = await resolveHostSkillHintAugmentation({ store, workspaceId: "ws_demo", actorId: "agent_codex", task: "" });
    expect(result.suppressSkillHintSlugs).toEqual([]);
    expect(result.skillHintAnnCandidates).toEqual([]);
    expect(result.annStatus).toBe("skipped-no-task");
  });

  it("skips ANN before embedding when the structured frame budget cannot carry hints", async () => {
    const store = storeReturning([skill({ id: "skill_ann", name: "ANN Only" })]);
    const embedQuery = vi.fn(async () => queryEmbedding);
    const result = await resolveHostSkillHintAugmentation({
      ...baseInput,
      store,
      task: "compile the report",
      budgetAllowsHints: false,
      embedQuery
    });

    expect(result.annStatus).toBe("skipped-budget");
    expect(result.annExecution).toMatchObject({ status: "skipped-budget", stage: "preflight" });
    expect(result.skillHintAnnCandidates).toEqual([]);
    expect(embedQuery).not.toHaveBeenCalled();
    expect(store.calls).toHaveLength(0);
  });

  // W0.3 fix 4 (W0.7's other half): the audience filter below is the arm's ONLY actor scoping, and
  // it used to be skipped wholesale when the caller supplied no actor — the one live hook caller
  // supplied none, so every ANN shortlist it produced was unscoped.
  it("fails CLOSED with no actor: the arm is not attempted at all", async () => {
    const store = storeReturning([skill({ id: "skill_ann", name: "ANN Only" })]);
    const embedQuery = vi.fn(async () => queryEmbedding);
    const result = await resolveHostSkillHintAugmentation({
      store,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "",
      task: "find the skill",
      embedQuery
    });

    expect(result.annStatus).toBe("skipped-no-actor");
    expect(result.skillHintAnnCandidates).toEqual([]);
    expect(result.annDegraded).toBe(false);
    expect(result.annExecution).toMatchObject({ status: "skipped-no-actor", stage: "preflight", elapsedMs: 0 });
    // Fail-closed means SKIPPED, not filtered-after-the-fact: neither budget is spent.
    expect(embedQuery).not.toHaveBeenCalled();
    expect(store.calls).toHaveLength(0);
  });

  // The session scope is the THROTTLE key, not an identity source: callers are allowed to put a
  // synthetic attribution placeholder in it (the MCP hook record does), so reading the ANN identity
  // from it would re-open the gate this fix closes. Only `actorId` unlocks the arm.
  it("refuses the session scope's actor as an identity substitute and still fails closed", async () => {
    const store = storeReturning([skill({ id: "skill_ann", name: "ANN Only" })]);
    const embedQuery = vi.fn(async () => queryEmbedding);
    const result = await resolveHostSkillHintAugmentation({
      store,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "",
      task: "find the skill",
      embedQuery,
      sessionEvents: [],
      sessionScope
    });
    expect(result.annStatus).toBe("skipped-no-actor");
    expect(result.skillHintAnnCandidates).toEqual([]);
    expect(embedQuery).not.toHaveBeenCalled();
    expect(store.calls).toHaveLength(0);
  });

  it("runs the arm scoped to the explicitly threaded actor even when a session scope is present", async () => {
    const store = storeReturning([skill({ id: "skill_ann", name: "ANN Only" })]);
    const result = await resolveHostSkillHintAugmentation({
      store,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: sessionScope.actorId,
      task: "find the skill",
      embedQuery: async () => queryEmbedding,
      sessionEvents: [],
      sessionScope
    });
    expect(result.annStatus).toBe("ok");
    expect(result.skillHintAnnCandidates.map((candidate) => candidate.id)).toEqual(["skill_ann"]);
  });

  // W0.3 G0 off-switch. `annArmEnabled: false` is the OUTERMOST preflight: it outranks every other
  // reason, on any event, so a workspace that has not opted in sends nothing anywhere.
  it("reports skipped-disabled and spends nothing when the hook off-switch is closed", async () => {
    const store = storeReturning([skill({ id: "skill_ann", name: "ANN Only" })]);
    const embedQuery = vi.fn(async () => queryEmbedding);
    const result = await resolveHostSkillHintAugmentation({
      ...baseInput,
      store,
      annArmEnabled: false,
      task: "find the skill",
      embedQuery
    });

    expect(result.annStatus).toBe("skipped-disabled");
    expect(result.skillHintAnnCandidates).toEqual([]);
    expect(result.annDegraded).toBe(false);
    // The record still names the budget it WOULD have spent, so the paired capture can tell
    // "not enabled yet" apart from "died at the budget".
    expect(result.annExecution).toMatchObject({
      status: "skipped-disabled",
      stage: "preflight",
      elapsedMs: 0,
      embedTimeoutMs: knobNumber("skillForge.annEmbedTimeoutMs"),
      searchTimeoutMs: knobNumber("skillForge.annSearchTimeoutMs")
    });
    expect(embedQuery).not.toHaveBeenCalled();
    expect(store.calls).toHaveLength(0);
  });

  it("keeps the arm live when the off-switch is open or simply not supplied", async () => {
    const store = storeReturning([skill({ id: "skill_ann", name: "ANN Only" })]);
    for (const annArmEnabled of [true, undefined]) {
      const result = await resolveHostSkillHintAugmentation({
        ...baseInput,
        store,
        ...(annArmEnabled === undefined ? {} : { annArmEnabled }),
        task: "find the skill",
        embedQuery: async () => queryEmbedding
      });
      expect(result.annStatus, String(annArmEnabled)).toBe("ok");
      expect(result.skillHintAnnCandidates.map((candidate) => candidate.id)).toEqual(["skill_ann"]);
    }
  });

  // W0.3 F10: some arm-eligible events route to an evaluation branch that never reads the
  // shortlist (compact-restore SessionStart, no harness profile). Counted, never paid for.
  it("reports skipped-unused-boot for an eligible event whose branch discards the shortlist", async () => {
    const store = storeReturning([skill({ id: "skill_ann", name: "ANN Only" })]);
    const embedQuery = vi.fn(async () => queryEmbedding);
    const result = await resolveHostSkillHintAugmentation({
      ...baseInput,
      store,
      armUnusedBoot: true,
      task: "restore the compacted session",
      embedQuery
    });

    expect(result.annStatus).toBe("skipped-unused-boot");
    expect(result.annDegraded).toBe(false);
    expect(result.skillHintAnnCandidates).toEqual([]);
    expect(embedQuery).not.toHaveBeenCalled();
    expect(store.calls).toHaveLength(0);
  });

  it("keeps the more specific no-task skip for an actor-less event with no query text", async () => {
    const store = storeReturning([]);
    const result = await resolveHostSkillHintAugmentation({ store, workspaceId: "ws_demo", actorId: "", task: "   " });
    expect(result.annStatus).toBe("skipped-no-task");
  });

  // W0.3 fix 2: claude-code's SessionStart payload carries no task, which logged `skipped-no-task`
  // on 288/288 live boots — an arm that reads as failing when it was never applicable.
  it("reports a declared lexical-only event distinctly and spends nothing", async () => {
    const store = storeReturning([skill({ id: "skill_ann", name: "ANN Only" })]);
    const embedQuery = vi.fn(async () => queryEmbedding);
    const result = await resolveHostSkillHintAugmentation({
      store,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      lexicalOnly: true,
      embedQuery
    });

    expect(result.annStatus).toBe("skipped-lexical-only");
    expect(result.annDegraded).toBe(false);
    expect(result.skillHintAnnCandidates).toEqual([]);
    expect(embedQuery).not.toHaveBeenCalled();
    expect(store.calls).toHaveLength(0);
  });

  it("keeps the session throttle live on a lexical-only event", async () => {
    const priorOffer: HookEventRecord = {
      id: "prior", workspaceId: "ws_demo", projectId: "proj_serai", scope: "project",
      actorId: "agent_codex", surface: "codex", sessionId: "sess_1", eventName: "UserPromptSubmit",
      decision: "allow", reason: "t", createdAt: "2026-07-05T11:00:00.000Z",
      metadata: { skillHints: [{ slug: "offered-earlier", name: "Offered", skillId: "s", suggestionKey: "k" }] }
    };
    const store = storeReturning([]);
    const result = await resolveHostSkillHintAugmentation({
      store,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "",
      lexicalOnly: true,
      sessionEvents: [priorOffer],
      sessionScope
    });
    expect(result.annStatus).toBe("skipped-lexical-only");
    expect(result.suppressSkillHintSlugs).toContain("offered-earlier");
  });

  it("filters seat-private ANN candidates for a foreign actor while retaining project-shared candidates", async () => {
    const dataset = createDemoDataset();
    const privateSkill = skill({ id: "skill_private_ann", name: "Private ANN Skill" });
    const sharedSkill = skill({ id: "skill_project_ann", name: "Project ANN Skill" });
    dataset.resourceMarkings.push({
      id: "mark_skill_private_ann",
      workspaceId: "ws_demo",
      resourceKind: "skill",
      resourceId: privateSkill.id,
      audience: "seat-private",
      seatOwnerId: "user_avenox",
      projectId: "proj_serai",
      createdBy: "agent_codex",
      createdAt: "2026-07-05T11:00:00.000Z",
      updatedAt: "2026-07-05T11:00:00.000Z"
    });
    dataset.resourceMarkings.push({
      id: "mark_skill_project_ann",
      workspaceId: "ws_demo",
      resourceKind: "skill",
      resourceId: sharedSkill.id,
      audience: "project-shared",
      projectId: "proj_serai",
      createdBy: "agent_codex",
      createdAt: "2026-07-05T11:00:00.000Z",
      updatedAt: "2026-07-05T11:00:00.000Z"
    });
    const store = storeReturning([privateSkill, sharedSkill], [], dataset);
    const sharedInput = {
      store,
      workspaceId: "ws_demo" as const,
      projectId: "proj_serai" as const,
      task: "find the private ANN skill",
      embedQuery: async () => queryEmbedding
    };

    const foreign = await resolveHostSkillHintAugmentation({ ...sharedInput, actorId: "agent_readonly" });
    const owner = await resolveHostSkillHintAugmentation({ ...sharedInput, actorId: "agent_codex" });

    expect(foreign.skillHintAnnCandidates.map((candidate) => candidate.id)).toEqual([sharedSkill.id]);
    expect(owner.skillHintAnnCandidates.map((candidate) => candidate.id)).toEqual([privateSkill.id, sharedSkill.id]);
  });

  it("fails closed instead of returning raw ANN candidates when the actor sentinel is blank", async () => {
    const candidate = skill({ id: "skill_unbound_ann", name: "Unbound ANN Skill" });
    const store = storeReturning([candidate]);
    const embedQuery = vi.fn(async () => queryEmbedding);

    const result = await resolveHostSkillHintAugmentation({
      ...baseInput,
      store,
      actorId: "",
      task: "find unbound ANN skill",
      embedQuery
    });

    // W0.3 union: a blank sentinel used to fail closed AFTER the arm ran (`ok` + a filtered-empty
    // shortlist). It now fails closed in preflight instead — strictly stronger, because the raw
    // shortlist is still empty AND neither the embed nor the search budget is spent.
    expect(result.annStatus).toBe("skipped-no-actor");
    expect(result.skillHintAnnCandidates).toEqual([]);
    expect(embedQuery).not.toHaveBeenCalled();
    expect(store.calls).toHaveLength(0);
  });
});

describe("resolveSkillHintPlan (shared host telemetry seam)", () => {
  const sessionScope = { workspaceId: "ws_demo" as const, projectId: "proj_serai" as const, actorId: "agent_codex", surface: "codex" as const, sessionId: "sess_1" };

  async function withoutProcessProvider<T>(run: () => Promise<T>): Promise<T> {
    const previous = process.env.SERAI_SKILL_FORGE_EMBEDDING_PROVIDER;
    try {
      delete process.env.SERAI_SKILL_FORGE_EMBEDDING_PROVIDER;
      return await run();
    } finally {
      if (previous === undefined) {
        delete process.env.SERAI_SKILL_FORGE_EMBEDDING_PROVIDER;
      } else {
        process.env.SERAI_SKILL_FORGE_EMBEDDING_PROVIDER = previous;
      }
    }
  }

  it("stays lexical with provider none when no ANN provider or embedder is available", async () => {
    const store = storeReturning([skill({ id: "skill_ann", name: "ANN would match" })]);
    const plan = await withoutProcessProvider(() =>
      // actorId supplied: this case is about the PROVIDER gate, and since W0.3 an actor-less
      // caller is stopped one step earlier by the fail-closed gate (covered in its own case).
      resolveSkillHintPlan({ ...baseInput, store, actorId: "agent_codex", task: "compile the vesting schedule report", env: {} })
    );

    expect(plan.skillHintAnnCandidates).toEqual([]);
    expect(store.calls).toHaveLength(0);
    expect(plan.telemetry).toEqual({
      mode: "lexical",
      provider: "none",
      annAttempted: false,
      degraded: false,
      degradedReason: undefined,
      annExecution: expect.objectContaining({
        status: "skipped-no-provider",
        stage: "preflight",
        cacheStatus: "not-checked"
      }),
      candidateCounts: { ann: 0, suppressed: 0 },
      selectionBasis: ["lexical"]
    });
  });

  it("switches to hybrid telemetry with semantic-ann basis when injected ANN candidates resolve", async () => {
    const ann = skill({ id: "skill_ann", name: "ANN Only" });
    const store = storeReturning([ann]);
    const plan = await resolveSkillHintPlan({
      ...baseInput,
      store,
      actorId: "agent_codex",
      task: "compile the vesting schedule report",
      env: { SERAI_SKILL_FORGE_EMBEDDING_PROVIDER: "remote" },
      embedQuery: async () => queryEmbedding
    });

    expect(plan.skillHintAnnCandidates.map((candidate) => candidate.id)).toEqual(["skill_ann"]);
    expect(plan.telemetry).toMatchObject({
      mode: "hybrid",
      provider: "remote",
      annAttempted: true,
      degraded: false,
      annExecution: {
        status: "ok",
        stage: "complete",
        cacheStatus: "disabled"
      },
      candidateCounts: { ann: 1, suppressed: 0 },
      selectionBasis: ["lexical", "semantic-ann"]
    });
  });

  it("adds session-throttle telemetry with the suppressed skill count from prior same-session hints", async () => {
    const priorOffer: HookEventRecord = {
      id: "prior", workspaceId: "ws_demo", projectId: "proj_serai", scope: "project",
      actorId: "agent_codex", surface: "codex", sessionId: "sess_1", eventName: "UserPromptSubmit",
      decision: "allow", reason: "test", createdAt: "2026-07-05T11:00:00.000Z",
      metadata: { skillHints: [{ slug: "vesting-schedule-runbook", name: "Vesting Schedule Runbook", skillId: "skill_vesting", suggestionKey: "sk_vesting" }] }
    };
    const store = storeReturning([]);
    const plan = await withoutProcessProvider(() =>
      resolveSkillHintPlan({
        ...baseInput,
        store,
        task: "",
        env: {},
        sessionEvents: [priorOffer],
        sessionScope
      })
    );

    expect(plan.suppressSkillHintSlugs).toEqual(["vesting-schedule-runbook"]);
    expect(plan.telemetry).toMatchObject({
      mode: "lexical",
      provider: "none",
      degraded: false,
      candidateCounts: { ann: 0, suppressed: 1 },
      selectionBasis: ["lexical", "session-throttle"]
    });
  });
});

describe("skill-hint plan telemetry (W0.3 fix 5 — the paired-capture record)", () => {
  it.each([
    {
      label: "a lexical-only boot",
      input: { actorId: "agent_codex", lexicalOnly: true },
      status: "skipped-lexical-only"
    },
    {
      label: "an actor-less attempt",
      // Explicit blank = the "unbound identity" sentinel; `actorId` is a required field so a
      // caller can no longer reach this state by simply forgetting to thread one.
      input: { actorId: "", task: "compile the report" },
      status: "skipped-no-actor"
    },
    {
      label: "an arm the operator has not switched on",
      input: { actorId: "agent_codex", annArmEnabled: false, task: "compile the report" },
      status: "skipped-disabled"
    },
    {
      label: "a boot whose evaluation branch discards the shortlist",
      input: { actorId: "agent_codex", armUnusedBoot: true, task: "compile the report" },
      status: "skipped-unused-boot"
    }
  ])("marks $label as not attempted with its own skip reason", async ({ input, status }) => {
    const store = storeReturning([skill({ id: "skill_ann", name: "ANN Only" })]);
    const plan = await resolveSkillHintPlan({ ...baseInput, store, embedQuery: async () => queryEmbedding, ...input });
    expect(plan.telemetry.annAttempted).toBe(false);
    expect(plan.telemetry.mode).toBe("lexical");
    expect(plan.telemetry.degraded).toBe(false);
    expect(plan.telemetry.annExecution).toMatchObject({ status, stage: "preflight", elapsedMs: 0 });
    // Even a skipped arm reports the budget it would have spent, so the capture can tell a
    // dormant arm apart from one that died at the budget.
    expect(plan.telemetry.annExecution?.embedTimeoutMs).toBe(knobNumber("skillForge.annEmbedTimeoutMs"));
    expect(plan.telemetry.annExecution?.searchTimeoutMs).toBe(knobNumber("skillForge.annSearchTimeoutMs"));
  });

  it("attributes a real timeout to its stage with per-stage measurements", async () => {
    vi.useFakeTimers();
    const store = storeReturning([skill({ id: "skill_ann", name: "ANN Only" })]);
    const pending = resolveSkillHintPlan({
      ...baseInput,
      store,
      actorId: "agent_codex",
      task: "compile the report",
      env: { SERAI_SKILL_FORGE_EMBEDDING_PROVIDER: "remote" },
      embedTimeoutMs: 30,
      searchTimeoutMs: 20,
      embedQuery: () => new Promise<SkillHintAnnCacheEntry>(() => { /* never settles */ })
    });
    await vi.advanceTimersByTimeAsync(30);
    const plan = await pending;
    vi.useRealTimers();

    expect(plan.telemetry.annAttempted).toBe(true);
    expect(plan.telemetry.degraded).toBe(true);
    expect(plan.telemetry.degradedReason).toBe("skill-hint ANN embedding timed out");
    expect(plan.telemetry.annExecution).toMatchObject({
      status: "timeout",
      stage: "embedding",
      embedTimeoutMs: 30,
      searchTimeoutMs: 20,
      timeoutMs: 50
    });
  });

  it("records a cache hit and both stage measurements on a warm success", async () => {
    const store = storeReturning([skill({ id: "skill_ann", name: "ANN Only" })]);
    const cache: SkillHintAnnCache = new Map();
    const shared = {
      ...baseInput,
      store,
      actorId: "agent_codex",
      task: "compile the report",
      env: { SERAI_SKILL_FORGE_EMBEDDING_PROVIDER: "remote" },
      annCache: cache,
      embedQuery: async () => queryEmbedding
    };
    await resolveSkillHintPlan(shared);
    const warm = await resolveSkillHintPlan(shared);

    expect(warm.telemetry.annAttempted).toBe(true);
    expect(warm.telemetry.mode).toBe("hybrid");
    expect(warm.telemetry.annExecution?.cacheStatus).toBe("hit");
    expect(warm.telemetry.annExecution?.embedMs).toBe(0);
    expect(typeof warm.telemetry.annExecution?.searchMs).toBe("number");
  });
});

describe("frame consumes the resolved ANN shortlist", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-05T12:00:00.000Z"));
    clearRetrievalCache();
  });
  afterEach(() => vi.useRealTimers());

  function bundleFor(skills: SkillCandidate[], task: string): ContextBundle {
    const dataset = createDemoDataset();
    dataset.skills = skills;
    dataset.skillUsage = [];
    return buildContextBundle(dataset, {
      workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "codex",
      task, collectionLimits: { skills: 50 }
    });
  }

  it("surfaces an ANN-only skill as a hint when the host passes skillHintAnnCandidates", () => {
    const inPool = skill({ id: "skill_pool", name: "Ledger Notes", triggerReason: "bookkeeping" });
    const annOnly = skill({ id: "skill_ann", name: "Vesting Schedule Runbook", triggerReason: "compile the vesting schedule report" });
    const bundle = bundleFor([inPool], "compile the vesting schedule report");
    const withoutAnn = buildContextFrameFromBundle(bundle, { framePurpose: "boot" } as Parameters<typeof buildContextFrameFromBundle>[1]);
    expect(withoutAnn.untrustedEvidence.map((hint) => hint.skillId)).not.toContain("skill_ann");
    const withAnn = buildContextFrameFromBundle(bundle, { framePurpose: "boot", skillHintAnnCandidates: [annOnly] } as Parameters<typeof buildContextFrameFromBundle>[1]);
    expect(withAnn.untrustedEvidence.map((hint) => hint.skillId)).toContain("skill_ann");
  });

  it("surfaces supplied hint-plan telemetry in frame diagnostics with the selected hint count", () => {
    const vesting = skill({ id: "skill_vesting", name: "Vesting Schedule Runbook", triggerReason: "compile the vesting schedule report vesting schedule" });
    const bundle = bundleFor([vesting], "compile the vesting schedule report");

    const frame = buildContextFrameFromBundle(bundle, {
      framePurpose: "boot",
      skillHintPlanTelemetry: {
        mode: "hybrid",
        provider: "remote",
        degraded: false,
        candidateCounts: { ann: 1, suppressed: 0 },
        selectionBasis: ["lexical", "semantic-ann"]
      }
    } as Parameters<typeof buildContextFrameFromBundle>[1]);

    expect(frame.untrustedEvidence.map((hint) => hint.skillId)).toEqual(["skill_vesting"]);
    expect(frame.diagnostics.skillHintPlan).toEqual({
      mode: "hybrid",
      provider: "remote",
      degraded: false,
      candidateCounts: { ann: 1, suppressed: 0, evaluated: 1, selected: 1, rejected: 0, delivered: 1, dropped: 0 },
      rejectionCounts: { belowFloor: 0, belowDominance: 0, overLimit: 0 },
      selectedSkillIds: ["skill_vesting"],
      deliveredSkillIds: ["skill_vesting"],
      selectionBasis: ["lexical", "semantic-ann"]
    });
  });
});
