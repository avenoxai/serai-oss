import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { buildContextBundle } from "../src/context/bundle.js";
import { buildContextFrameFromBundle } from "../src/context/frame.js";
import { buildHostContextBundle, type HostContextEnvironment, type HostContextInput } from "../src/context/host-context.js";
import { createDemoDataset } from "../src/fixtures.js";
import type { ContextBundle, HubDataset, Mem0ProviderRequest, Mem0SearchHit } from "../src/index.js";

// Typed mem0 fetch mock so mock.calls[i] destructures as [request, credential, timeoutMs].
const fetchMock = (result: Mem0SearchHit[]) =>
  vi.fn(async (_request: Mem0ProviderRequest, _credential: string, _timeoutMs: number) => result);

const baseInput: HostContextInput = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  surface: "codex",
  task: "audit the retrieval arm",
  framePurpose: "boot",
  externalMemory: true
};

const SENTINEL_FALLBACK = { sentinel: "fallback" } as unknown as ContextBundle;

const scopedHit: Mem0SearchHit = {
  id: "alpha",
  memory: "alpha external memory should surface from mem0",
  score: 0.99,
  metadata: { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", namespace: "project.fact", subject: "alpha" }
};

function makeHost(overrides: Partial<HostContextEnvironment> = {}): HostContextEnvironment {
  const dataset: HubDataset = createDemoDataset();
  return {
    snapshot: () => dataset,
    fallback: () => SENTINEL_FALLBACK,
    fetchHits: async () => [],
    // Deterministic env so the deadline policy is not perturbed by the ambient process env.
    env: {},
    ...overrides
  };
}

describe("buildHostContextBundle", () => {
  it("stops an abandoned hydrate before retrieval or artifact persistence", async () => {
    const controller = new AbortController();
    let finishHydrate: (() => void) | undefined;
    const fetchHits = fetchMock([scopedHit]);
    const persist = vi.fn();
    const host = makeHost({
      hydrate: async () => new Promise<void>((resolve) => { finishHydrate = resolve; }),
      fetchHits,
      persist,
      resolveCredential: () => "KEY"
    });
    const pending = buildHostContextBundle(host, { ...baseInput, signal: controller.signal });
    await vi.waitFor(() => expect(finishHydrate).toBeTypeOf("function"));
    controller.abort();
    finishHydrate!();
    await expect(pending).rejects.toBeDefined();
    expect(fetchHits).not.toHaveBeenCalled();
    expect(persist).not.toHaveBeenCalled();
  });
  it("(a) takes the surface fallback (never the live search) when there is no actor", async () => {
    const fetchHits = fetchMock([scopedHit]);
    const fallback = vi.fn(() => SENTINEL_FALLBACK);
    const host = makeHost({ fetchHits, fallback, resolveCredential: () => "KEY" });

    const result = await buildHostContextBundle(host, { ...baseInput, actorId: undefined });

    expect(result).toBe(SENTINEL_FALLBACK);
    expect(fallback).toHaveBeenCalledTimes(1);
    expect(fetchHits).not.toHaveBeenCalled();
  });

  it("(b) fetches with the purpose-matched deadline, builds from the merged retrieval, and persists", async () => {
    const fetchHits = fetchMock([scopedHit]);
    const persist = vi.fn();
    const host = makeHost({ fetchHits, persist, resolveCredential: () => "KEY" });

    const bundle = await buildHostContextBundle(host, baseInput);

    expect(fetchHits).toHaveBeenCalledTimes(1);
    // The orchestrator injects (request, credential, timeoutMs); boot ⇒ the 400ms best-effort budget.
    const [request, credential, timeoutMs] = fetchHits.mock.calls[0]!;
    expect(request).toMatchObject({ url: expect.any(String) });
    expect(credential).toBe("KEY");
    expect(timeoutMs).toBe(400);
    expect(bundle).not.toBe(SENTINEL_FALLBACK);
    expect(bundle.retrieval.externalMemory).toMatchObject({ status: "executed", received: 1, merged: 1 });
    expect(persist).toHaveBeenCalledTimes(1);
    expect(persist).toHaveBeenCalledWith(bundle);
  });

  it("(c) prefers the internal fallback (no fetch) when preferInternal is set and no credential resolves", async () => {
    const fetchHits = fetchMock([scopedHit]);
    const fallback = vi.fn(() => SENTINEL_FALLBACK);
    const host = makeHost({
      fetchHits,
      fallback,
      resolveCredential: () => undefined,
      preferInternalRetrievalWithoutCredential: true
    });

    const result = await buildHostContextBundle(host, baseInput);

    expect(result).toBe(SENTINEL_FALLBACK);
    expect(fallback).toHaveBeenCalledTimes(1);
    expect(fetchHits).not.toHaveBeenCalled();
  });

  it("reports an unresolved credential through the MCP fallback frame without exposing the ref", async () => {
    const dataset = createDemoDataset();
    const fallback = vi.fn(() => buildContextBundle(dataset, baseInput));
    const host = makeHost({ snapshot: () => dataset, fallback, resolveCredential: () => undefined, preferInternalRetrievalWithoutCredential: true });
    const bundle = await buildHostContextBundle(host, baseInput);
    const frame = buildContextFrameFromBundle(bundle);
    expect(fallback).toHaveBeenCalledOnce();
    expect(bundle.memoryProvider.connection?.status).toBe("owner-claim-pending");
    expect(frame.memoryProvider.credentialResolved).toBe(false);
    expect(JSON.stringify(frame)).not.toContain(bundle.memoryProvider.connection!.credentialRef);
  });

  it("reports a resolved credential when live search can run", async () => {
    const bundle = await buildHostContextBundle(makeHost({ resolveCredential: () => "KEY" }), baseInput);
    expect(buildContextFrameFromBundle(bundle).memoryProvider.credentialResolved).toBe(true);
  });

  it("(d) runs the in-core arm with a missing-credential skip when preferInternal is off and no credential resolves", async () => {
    const fetchHits = fetchMock([scopedHit]);
    const fallback = vi.fn(() => SENTINEL_FALLBACK);
    const persist = vi.fn();
    const host = makeHost({ fetchHits, fallback, persist, resolveCredential: () => undefined });

    const bundle = await buildHostContextBundle(host, baseInput);

    expect(bundle).not.toBe(SENTINEL_FALLBACK);
    expect(fallback).not.toHaveBeenCalled();
    expect(fetchHits).not.toHaveBeenCalled();
    expect(bundle.retrieval.externalMemory).toMatchObject({ status: "skipped", reason: "missing-credential" });
    expect(persist).toHaveBeenCalledTimes(1);
  });

  it("(e) refuses a throwing hydrate before retrieval, fallback or artifact persistence", async () => {
    const hydrate = vi.fn(async () => {
      throw new Error("hub unreachable");
    });
    const fetchHits = fetchMock([]);
    const fallback = vi.fn(() => SENTINEL_FALLBACK);
    const persist = vi.fn();
    const host = makeHost({ hydrate, fetchHits, fallback, persist, resolveCredential: () => "KEY" });

    await expect(buildHostContextBundle(host, baseInput)).rejects.toThrow("hub unreachable");

    expect(hydrate).toHaveBeenCalledTimes(1);
    expect(fetchHits).not.toHaveBeenCalled();
    expect(fallback).not.toHaveBeenCalled();
    expect(persist).not.toHaveBeenCalled();
  });

  it("(f) executes the live search for reanchor (ctx-audit-v1 P2c) while a non-live-search purpose takes the fallback", async () => {
    // reanchor: previously boot-only, now a live-search purpose. It reaches the executed path.
    const reanchorFetch = fetchMock([scopedHit]);
    const reanchorHost = makeHost({ fetchHits: reanchorFetch, resolveCredential: () => "KEY" });
    const reanchorBundle = await buildHostContextBundle(reanchorHost, { ...baseInput, framePurpose: "reanchor" });
    expect(reanchorFetch).toHaveBeenCalledTimes(1);
    // reanchor shares the snappy best-effort deadline with boot.
    expect(reanchorFetch.mock.calls[0]![2]).toBe(400);
    expect(reanchorBundle.retrieval.externalMemory).toMatchObject({ status: "executed" });

    // gate: outside the live-search set, so the orchestrator short-circuits to the surface fallback
    // and never touches the network. (The "non-boot-purpose" skip diagnostic itself is a property of
    // the mem0-live-search engine, covered in mem0-live-search.test.ts.)
    const gateFetch = fetchMock([scopedHit]);
    const gateFallback = vi.fn(() => SENTINEL_FALLBACK);
    const gateHost = makeHost({ fetchHits: gateFetch, fallback: gateFallback, resolveCredential: () => "KEY" });
    const gateResult = await buildHostContextBundle(gateHost, { ...baseInput, framePurpose: "gate" });
    expect(gateResult).toBe(SENTINEL_FALLBACK);
    expect(gateFallback).toHaveBeenCalledTimes(1);
    expect(gateFetch).not.toHaveBeenCalled();
  });

  it("(g) a warm reanchor (knownStateHash) skips hydrate/fetch and takes the fallback; a cold reanchor still executes", async () => {
    // F-HOST-CONTEXT-WARM-REANCHOR-BYPASS: a reanchor carrying a knownStateHash is a cheap
    // state-hash refresh that must NOT pay hydrate/fetch/retrieval. It short-circuits to the
    // fallback arm (where buildContextBundle applies its own emptyRetrievalForPurpose skip),
    // exactly like gate/liveness — never the injected-retrieval path that made the skip
    // structurally unreachable before the fix.
    const warmFetch = fetchMock([scopedHit]);
    const warmFallback = vi.fn(() => SENTINEL_FALLBACK);
    const warmHydrate = vi.fn(async () => {});
    const warmHost = makeHost({
      fetchHits: warmFetch,
      fallback: warmFallback,
      hydrate: warmHydrate,
      resolveCredential: () => "KEY"
    });
    const warmResult = await buildHostContextBundle(warmHost, {
      ...baseInput,
      framePurpose: "reanchor",
      knownStateHash: "state-hash-abc"
    });
    expect(warmResult).toBe(SENTINEL_FALLBACK);
    expect(warmFallback).toHaveBeenCalledTimes(1);
    expect(warmFetch).not.toHaveBeenCalled();
    expect(warmHydrate).not.toHaveBeenCalled();

    // A COLD reanchor (no knownStateHash) is unchanged: it still reaches the executed live search.
    const coldFetch = fetchMock([scopedHit]);
    const coldHost = makeHost({ fetchHits: coldFetch, resolveCredential: () => "KEY" });
    const coldBundle = await buildHostContextBundle(coldHost, { ...baseInput, framePurpose: "reanchor" });
    expect(coldFetch).toHaveBeenCalledTimes(1);
    expect(coldBundle.retrieval.externalMemory).toMatchObject({ status: "executed" });
  });
});

describe("SERAI_NO_EXTERNAL_MEMORY kill switch", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-02T00:00:00.000Z"));
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it.each(
    [false, true].flatMap((preferInternalRetrievalWithoutCredential) =>
      (["boot", "reanchor"] as const).flatMap((framePurpose) =>
        ["1", " 1 "].map((value) => ({ preferInternalRetrievalWithoutCredential, framePurpose, value }))
      )
    )
  )("suppresses recall for $framePurpose with preferInternal=$preferInternalRetrievalWithoutCredential and env '$value'", async ({ preferInternalRetrievalWithoutCredential, framePurpose, value }) => {
    const fetchHits = fetchMock([scopedHit]);
    const resolveCredential = vi.fn(() => "KEY");
    const fallback = vi.fn(() => SENTINEL_FALLBACK);
    const host = makeHost({
      env: { SERAI_NO_EXTERNAL_MEMORY: value }, fetchHits, resolveCredential, fallback,
      preferInternalRetrievalWithoutCredential
    });

    const bundle = await buildHostContextBundle(host, { ...baseInput, framePurpose });

    expect(fetchHits).not.toHaveBeenCalled();
    if (preferInternalRetrievalWithoutCredential) {
      expect(bundle).toBe(SENTINEL_FALLBACK);
      expect(fallback).toHaveBeenCalledExactlyOnceWith({ ...baseInput, framePurpose });
      expect(resolveCredential).not.toHaveBeenCalled();
    } else {
      expect(bundle.retrieval.externalMemory).toEqual({ enabled: false, status: "disabled" });
      expect(fallback).not.toHaveBeenCalled();
    }
  });

  it.each(
    [false, true].flatMap((preferInternalRetrievalWithoutCredential) =>
      (["boot", "reanchor"] as const).flatMap((framePurpose) =>
        ["0", "", undefined].map((value) => ({ preferInternalRetrievalWithoutCredential, framePurpose, value }))
      )
    )
  )("preserves recall for $framePurpose with preferInternal=$preferInternalRetrievalWithoutCredential and env '$value'", async ({ preferInternalRetrievalWithoutCredential, framePurpose, value }) => {
    const fetchHits = fetchMock([scopedHit]);
    const fallback = vi.fn(() => SENTINEL_FALLBACK);
    const host = makeHost({
      env: value === undefined ? {} : { SERAI_NO_EXTERNAL_MEMORY: value }, fetchHits, fallback,
      resolveCredential: () => "KEY", preferInternalRetrievalWithoutCredential
    });
    const bundle = await buildHostContextBundle(host, { ...baseInput, framePurpose });
    expect(fetchHits).toHaveBeenCalledOnce();
    expect(fallback).not.toHaveBeenCalled();
    expect(bundle.retrieval.externalMemory).toMatchObject({ enabled: true, status: "executed" });
  });

  it("uses the ambient environment when a host supplies no environment", async () => {
    vi.stubEnv("SERAI_NO_EXTERNAL_MEMORY", "1");
    const fetchHits = fetchMock([scopedHit]);
    const fallback = vi.fn(() => { throw new Error("preview fallback must not run"); });
    const bundle = await buildHostContextBundle(makeHost({
      env: undefined, fetchHits, fallback, resolveCredential: () => "KEY"
    }), baseInput);
    expect(fetchHits).not.toHaveBeenCalled();
    expect(fallback).not.toHaveBeenCalled();
    expect(bundle.retrieval.externalMemory).toEqual({ enabled: false, status: "disabled" });
  });

  it("marks the MCP fallback credential unresolved without resolving it", async () => {
    const dataset = createDemoDataset();
    const fallback = vi.fn(() => buildContextBundle(dataset, baseInput));
    const resolveCredential = vi.fn(() => "KEY");
    const host = makeHost({
      env: { SERAI_NO_EXTERNAL_MEMORY: "1" }, fallback, resolveCredential,
      preferInternalRetrievalWithoutCredential: true
    });
    const bundle = await buildHostContextBundle(host, baseInput);
    expect(fallback).toHaveBeenCalledOnce();
    expect(resolveCredential).not.toHaveBeenCalled();
    expect(bundle.memoryProvider.credentialResolved).toBe(false);
  });

  it.each([false, true])("preserves the explicit externalMemory=false fallback with preferInternal=%s", async (preferInternalRetrievalWithoutCredential) => {
    const fetchHits = fetchMock([scopedHit]);
    const fallback = vi.fn(() => SENTINEL_FALLBACK);
    const resolveCredential = vi.fn(() => "KEY");
    const input = { ...baseInput, externalMemory: false };
    const result = await buildHostContextBundle(makeHost({
      env: { SERAI_NO_EXTERNAL_MEMORY: "1" }, fetchHits, fallback, resolveCredential,
      preferInternalRetrievalWithoutCredential
    }), input);
    expect(result).toBe(SENTINEL_FALLBACK);
    expect(fallback).toHaveBeenCalledExactlyOnceWith(input);
    expect(fetchHits).not.toHaveBeenCalled();
    expect(resolveCredential).not.toHaveBeenCalled();
  });
});

describe("buildHostContextBundle asynchronous credential resolution", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-02T00:00:00.000Z"));
  });
  afterEach(() => vi.useRealTimers());

  it("awaits host custody before passing the resolved credential to fetch", async () => {
    const fetchHits = fetchMock([scopedHit]);
    const bundle = await buildHostContextBundle(makeHost({
      resolveCredential: async () => "KEY", fetchHits
    }), baseInput);
    expect(fetchHits.mock.calls[0]![1]).toBe("KEY");
    expect(bundle.memoryProvider.credentialResolved).toBe(true);
  });

  it("does not fetch or persist after cancellation during credential lookup", async () => {
    const controller = new AbortController();
    let finishCredential: ((value: string) => void) | undefined;
    const fetchHits = fetchMock([scopedHit]);
    const persist = vi.fn();
    const pending = buildHostContextBundle(makeHost({
      resolveCredential: () => new Promise<string>((resolve) => { finishCredential = resolve; }),
      fetchHits, persist
    }), { ...baseInput, signal: controller.signal });
    await vi.waitFor(() => expect(finishCredential).toBeTypeOf("function"));
    controller.abort(new Error("credential lookup cancelled"));
    finishCredential!("KEY");
    await expect(pending).rejects.toThrow(/^credential lookup cancelled$/);
    expect(fetchHits).not.toHaveBeenCalled();
    expect(persist).not.toHaveBeenCalled();
  });
});
