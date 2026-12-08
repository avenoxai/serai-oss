import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_GEMINI_DIRECT_EMBEDDING_MODEL,
  DEFAULT_GEMINI_EMBEDDING_MODEL,
  DeterministicEmbeddingProvider,
  EmbeddingRateLimitError,
  GeminiEmbeddingProvider,
  embedRequestsBounded,
  isEmbeddingRateLimitError,
  isRateLimitError,
  parseRetryAfterMs,
  type EmbeddingProvider,
  prepareGeminiEmbeddingText
} from "../src/embedding.js";
import {
  QUERY_EMBEDDING_RATE_LIMIT_BUDGET_MS,
  QUERY_EMBEDDING_RATE_LIMIT_MAX_RETRIES,
  embedQueryWithRateLimitRetry
} from "../src/embedding-query-retry.js";
import { createRetrievalEmbeddingProvider } from "../src/retrieval/embedding-provider.js";

describe("embedding providers", () => {
  it("calls Gemini through the EmbeddingProvider HTTP boundary", async () => {
    const fetchMock = vi.fn(async (_input: string | URL, _init?: RequestInit) => new Response(JSON.stringify({
      embedding: { values: [0.1, 0.2, 0.3] },
      usageMetadata: { totalTokenCount: 7 }
    }), { status: 200 }));
    const provider = new GeminiEmbeddingProvider({ apiKey: "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx", fetch: fetchMock });

    const result = await provider.embed({ text: "hello", dimensions: 3, task: "retrieval_query" });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const firstCall = fetchMock.mock.calls.at(0);
    expect(firstCall).toBeDefined();
    expect(String(firstCall?.[0])).toContain(`models/${DEFAULT_GEMINI_DIRECT_EMBEDDING_MODEL}:embedContent`);
    expect(String(firstCall?.[0])).not.toContain(DEFAULT_GEMINI_EMBEDDING_MODEL);
    expect(firstCall?.[1]?.headers).toMatchObject({ "x-goog-api-key": "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx" });
    expect(JSON.parse(String(firstCall?.[1]?.body))).toMatchObject({
      model: `models/${DEFAULT_GEMINI_DIRECT_EMBEDDING_MODEL}`,
      content: { parts: [{ text: "task: search result | query: hello" }] },
      embedContentConfig: { taskType: "RETRIEVAL_QUERY", outputDimensionality: 3 }
    });
    expect(result.model).toBe(DEFAULT_GEMINI_EMBEDDING_MODEL);
    expect(result.vector).toEqual([0.1, 0.2, 0.3]);
    expect(result.usage?.tokenCount).toBe(7);
  });

  it("batches Gemini embedding requests with retrieval document title context", async () => {
    const fetchMock = vi.fn(async (_input: string | URL, _init?: RequestInit) => new Response(JSON.stringify({
      embeddings: [{ values: [0.1, 0.2] }, { values: [0.3, 0.4] }],
      usageMetadata: { promptTokenCount: 11 }
    }), { status: 200 }));
    const provider = new GeminiEmbeddingProvider({ apiKey: "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx", fetch: fetchMock });

    const result = await provider.embedBatch([
      { text: "alpha", dimensions: 2, task: "retrieval_document", title: "Alpha Doc" },
      { text: "beta", dimensions: 2, task: "retrieval_document", title: "Beta Doc" }
    ]);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain(":batchEmbedContents");
    const body = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)) as { requests: Array<Record<string, unknown>> };
    expect(body.requests).toHaveLength(2);
    expect(body.requests[0]).toMatchObject({
      embedContentConfig: { taskType: "RETRIEVAL_DOCUMENT", title: "Alpha Doc", outputDimensionality: 2 }
    });
    expect(result.map((item) => item.vector)).toEqual([[0.1, 0.2], [0.3, 0.4]]);
    expect(result[0]?.usage?.tokenCount).toBe(11);
    expect(result.reduce((sum, item) => sum + (item.usage?.tokenCount ?? 0), 0)).toBe(11);
  });

  it("chunks Gemini batch embedding requests at the API limit", async () => {
    const fetchMock = vi.fn(async (_input: string | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { requests: unknown[] };
      return new Response(JSON.stringify({
        embeddings: body.requests.map((_, index) => ({ values: [index / 100] }))
      }), { status: 200 });
    });
    const provider = new GeminiEmbeddingProvider({ apiKey: "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx", fetch: fetchMock });
    const inputs = Array.from({ length: 205 }, (_, index) => ({
      text: `doc ${index}`,
      dimensions: 1,
      task: "retrieval_document" as const,
      title: `Doc ${index}`
    }));

    const result = await provider.embedBatch(inputs);

    expect(fetchMock).toHaveBeenCalledTimes(3);
    const requestSizes = fetchMock.mock.calls.map((call) => (JSON.parse(String(call[1]?.body)) as { requests: unknown[] }).requests.length);
    expect(requestSizes).toEqual([100, 100, 5]);
    expect(result).toHaveLength(205);
    expect(result[204]?.vector).toEqual([0.04]);
  });

  it("builds stable task prefixes for Gemini Embedding 2 retrieval roles", () => {
    expect(prepareGeminiEmbeddingText({ text: "find docs", task: "retrieval_query" })).toBe("task: search result | query: find docs");
    expect(prepareGeminiEmbeddingText({ text: "body", task: "retrieval_document", title: "Runbook" })).toBe("title: Runbook | text: body");
  });

  it("offers deterministic fake vectors for unit tests", async () => {
    const provider = new DeterministicEmbeddingProvider(4);
    await expect(provider.embed({ text: "abc" })).resolves.toMatchObject({ dimensions: 4, vector: expect.any(Array) });
  });

  it("runs embedding batches with bounded concurrency while preserving request order", async () => {
    let active = 0;
    let maxActive = 0;
    const calls: string[][] = [];
    const provider: EmbeddingProvider = {
      name: "fake-batch",
      defaultModel: "fake",
      async embed() {
        throw new Error("embed should not be called when embedBatch exists");
      },
      async embedBatch(inputs) {
        active += 1;
        maxActive = Math.max(maxActive, active);
        calls.push(inputs.map((input) => input.text));
        await Promise.resolve();
        active -= 1;
        return inputs.map((input) => ({ model: "fake", dimensions: 1, vector: [Number(input.text.slice(4))] }));
      }
    };

    const result = await embedRequestsBounded(
      provider,
      Array.from({ length: 5 }, (_, index) => ({ text: `doc-${index}` })),
      { batchSize: 2, concurrency: 2 }
    );

    expect(calls).toHaveLength(3);
    expect(maxActive).toBe(2);
    expect(result.map((item) => item.vector[0])).toEqual([0, 1, 2, 3, 4]);
  });

  it("backs off and retries rate-limit shaped batch failures", async () => {
    const sleeps: number[] = [];
    let attempts = 0;
    const provider: EmbeddingProvider = {
      name: "fake-rate-limit",
      defaultModel: "fake",
      async embed() {
        throw new Error("embed should not be called when embedBatch exists");
      },
      async embedBatch(inputs) {
        attempts += 1;
        if (attempts === 1) throw new Error("429 rate limit");
        return inputs.map(() => ({ model: "fake", dimensions: 1, vector: [1] }));
      }
    };

    await expect(embedRequestsBounded(provider, [{ text: "alpha" }], {
      batchSize: 1,
      concurrency: 1,
      maxRetries: 2,
      initialBackoffMs: 7,
      sleep: async (ms) => {
        sleeps.push(ms);
      }
    })).resolves.toHaveLength(1);

    expect(attempts).toBe(2);
    expect(sleeps).toEqual([7]);
  });

  it("classifies rate-limit shaped failures and leaves everything else alone", () => {
    expect(isRateLimitError(new Error("429 too many requests"))).toBe(true);
    expect(isRateLimitError(new Error("RESOURCE_EXHAUSTED: quota exceeded"))).toBe(true);
    expect(isRateLimitError(new Error("rate limit reached for model"))).toBe(true);
    expect(isRateLimitError(new Error("connect ECONNREFUSED 127.0.0.1:5432"))).toBe(false);
    expect(isRateLimitError(new Error("permission denied for function hybrid_retrieve_embeddings"))).toBe(false);
  });

  describe("GeminiEmbeddingProvider deadline", () => {
    // A fetch that hangs forever unless its AbortSignal fires — the real failure
    // mode of an unreachable upstream. With no deadline wired through, embed() would
    // never settle (the bug this guards). With the deadline, the controller aborts it.
    function hangingFetch(): { fetch: ReturnType<typeof vi.fn>; sawSignal: () => AbortSignal | undefined } {
      let captured: AbortSignal | undefined;
      const fetch = vi.fn((_input: string | URL, init?: RequestInit) => {
        captured = init?.signal ?? undefined;
        return new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal;
          if (signal) {
            if (signal.aborted) return reject(signal.reason instanceof Error ? signal.reason : new Error("aborted"));
            signal.addEventListener("abort", () => reject(signal.reason instanceof Error ? signal.reason : new Error("aborted")), { once: true });
          }
        });
      });
      return { fetch, sawSignal: () => captured };
    }

    it("bounds query retrieval without timing out document indexing on the shared provider", async () => {
      vi.useFakeTimers();
      try {
        const signals: AbortSignal[] = [];
        const fetch = vi.fn((_input: string | URL, init?: RequestInit) => {
          const signal = init?.signal;
          if (signal) signals.push(signal);
          return new Promise<Response>((_resolve, reject) => {
            signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
          });
        });
        vi.stubGlobal("fetch", fetch);
        const provider = createRetrievalEmbeddingProvider({
          GEMINI_API_KEY: "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx",
          SERAI_QUERY_EMBED_CACHE: "0"
        });
        const documentAbort = new AbortController();
        const document = provider.embed({ text: "long index write", task: "retrieval_document", signal: documentAbort.signal });
        const documentSettled = document.catch(() => undefined);
        const query = provider.embed({ text: "boot lookup", task: "retrieval_query" });
        const queryRejection = expect(query).rejects.toThrow(/4000ms deadline/);
        await vi.advanceTimersByTimeAsync(4_000);
        await queryRejection;
        expect(signals).toHaveLength(2);
        expect(signals[0]?.aborted).toBe(false);
        expect(signals[1]?.aborted).toBe(true);
        documentAbort.abort(new Error("test cleanup"));
        await documentSettled;
      } finally {
        vi.unstubAllGlobals();
        vi.useRealTimers();
      }
    });

    it("aborts a hung embed() once the constructor timeoutMs deadline elapses", async () => {
      vi.useFakeTimers();
      try {
        const { fetch, sawSignal } = hangingFetch();
        const provider = new GeminiEmbeddingProvider({
          apiKey: "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx",
          fetch,
          timeoutMs: 400
        });

        const embedPromise = provider.embed({ text: "boot recall", dimensions: 3, task: "retrieval_query" });
        const settled = embedPromise.then(() => "resolved", () => "rejected");

        // Before the deadline the call is still in flight (would hang forever without the bound).
        await vi.advanceTimersByTimeAsync(399);
        await Promise.resolve();
        expect(fetch).toHaveBeenCalledTimes(1);
        expect(sawSignal()).toBeInstanceOf(AbortSignal);

        // Crossing the deadline aborts the fetch and rejects embed() — no hang.
        await vi.advanceTimersByTimeAsync(1);
        await expect(embedPromise).rejects.toThrow(/400ms deadline/);
        expect(await settled).toBe("rejected");
        expect(sawSignal()?.aborted).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });

    it("aborts a hung embedBatch() once the constructor timeoutMs deadline elapses", async () => {
      vi.useFakeTimers();
      try {
        const { fetch } = hangingFetch();
        const provider = new GeminiEmbeddingProvider({
          apiKey: "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx",
          fetch,
          timeoutMs: 400
        });

        const batchPromise = provider.embedBatch([{ text: "alpha", dimensions: 2, task: "retrieval_document", title: "A" }]);
        const settled = batchPromise.then(() => "resolved", () => "rejected");

        await vi.advanceTimersByTimeAsync(400);
        await expect(batchPromise).rejects.toThrow(/400ms deadline/);
        expect(await settled).toBe("rejected");
      } finally {
        vi.useRealTimers();
      }
    });

    it("respects a caller-supplied request signal even without a provider deadline", async () => {
      const { fetch, sawSignal } = hangingFetch();
      const provider = new GeminiEmbeddingProvider({ apiKey: "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx", fetch });
      const controller = new AbortController();
      const embedPromise = provider.embed({ text: "q", dimensions: 1, signal: controller.signal });
      const rejection = expect(embedPromise).rejects.toBeTruthy();
      controller.abort(new Error("caller aborted"));
      await rejection;
      expect(sawSignal()?.aborted).toBe(true);
    });
  });

  it("does not retry non-rate-limit embedding failures", async () => {
    let attempts = 0;
    const provider: EmbeddingProvider = {
      name: "fake-fatal",
      defaultModel: "fake",
      async embed() {
        throw new Error("embed should not be called when embedBatch exists");
      },
      async embedBatch() {
        attempts += 1;
        throw new Error("provider payload malformed");
      }
    };

    await expect(embedRequestsBounded(provider, [{ text: "alpha" }], {
      maxRetries: 2,
      sleep: async () => {
        throw new Error("sleep should not be called");
      }
    })).rejects.toThrow(/malformed/);
    expect(attempts).toBe(1);
  });
});

const FAKE_KEY = ["sk", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("-");
const QUERY = { text: "vesting cliffs", task: "retrieval_query" as const, dimensions: 3 };
const VECTOR = { model: "m", dimensions: 3, vector: [0.1, 0.2, 0.3] };

function scriptedProvider(script: Array<Error | "ok">): { provider: EmbeddingProvider; calls: Array<AbortSignal | undefined>; batchCalls: number } {
  const state = { calls: [] as Array<AbortSignal | undefined>, batchCalls: 0 };
  const provider: EmbeddingProvider = {
    name: "scripted",
    defaultModel: "m",
    embed: async (request) => {
      const step = script[state.calls.length] ?? "ok";
      state.calls.push(request.signal);
      if (step !== "ok") throw step;
      return VECTOR;
    },
    embedBatch: async () => {
      state.batchCalls += 1;
      return [VECTOR];
    }
  };
  return { provider, get calls() { return state.calls; }, get batchCalls() { return state.batchCalls; } };
}

describe("parseRetryAfterMs", () => {
  it.each([
    ["2", 2_000],
    ["0", 0],
    ["1.5", 1_500],
    [" 3 ", 3_000],
    ["Wed, 10 Jun 2026 12:00:07 GMT", 7_000],
    ["Wed, 10 Jun 2026 11:59:00 GMT", 0]
  ])("reads %j as %i ms", (value, expected) => {
    expect(parseRetryAfterMs(value, Date.parse("2026-06-10T12:00:00.000Z"))).toBe(expected);
  });

  it.each([undefined, null, "", "   ", "soon", "-1", "1e3", "10 Jun 2026"])("returns undefined for %j", (value) => {
    expect(parseRetryAfterMs(value, 0)).toBeUndefined();
  });
});

describe("GeminiEmbeddingProvider rate-limit errors", () => {
  function providerAnswering(status: number, body: string, headers: Record<string, string> = {}) {
    return new GeminiEmbeddingProvider({
      apiKey: FAKE_KEY,
      fetch: async () => new Response(body, { status, headers })
    });
  }

  it("turns a 429 into an EmbeddingRateLimitError carrying Retry-After, with the message unchanged", async () => {
    const error = await providerAnswering(429, "RESOURCE_EXHAUSTED", { "retry-after": "2" }).embed(QUERY).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(EmbeddingRateLimitError);
    expect(isEmbeddingRateLimitError(error)).toBe(true);
    expect((error as EmbeddingRateLimitError).message).toBe("Gemini embedding request failed with 429: RESOURCE_EXHAUSTED");
    expect((error as EmbeddingRateLimitError).retryAfterMs).toBe(2_000);
    expect((error as EmbeddingRateLimitError).status).toBe(429);
  });

  it("reads RetryInfo.retryDelay from the body and takes the longer of body and header", async () => {
    const body = JSON.stringify({ error: { code: 429, details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "3s" }] } });
    const bodyOnly = await providerAnswering(429, body).embed(QUERY).catch((caught: unknown) => caught);
    expect((bodyOnly as EmbeddingRateLimitError).retryAfterMs).toBe(3_000);
    const both = await providerAnswering(429, body, { "retry-after": "1" }).embedBatch([QUERY]).catch((caught: unknown) => caught);
    expect(both).toBeInstanceOf(EmbeddingRateLimitError);
    expect((both as EmbeddingRateLimitError).retryAfterMs).toBe(3_000);
    const neither = await providerAnswering(429, "slow down").embed(QUERY).catch((caught: unknown) => caught);
    expect((neither as EmbeddingRateLimitError).retryAfterMs).toBeUndefined();
  });

  it("keeps every other failure a plain Error", async () => {
    const error = await providerAnswering(403, "quota project not allowed", { "retry-after": "2" }).embed(QUERY).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect(isEmbeddingRateLimitError(error)).toBe(false);
    expect((error as Error).message).toBe("Gemini embedding request failed with 403: quota project not allowed");
  });

  it("never carries the credential or the request headers on the error", async () => {
    const error = await providerAnswering(429, "RESOURCE_EXHAUSTED", { "retry-after": "1" }).embed(QUERY).catch((caught: unknown) => caught) as EmbeddingRateLimitError;
    const everything = [error.message, error.stack ?? "", JSON.stringify(error), JSON.stringify(Object.getOwnPropertyNames(error).map((key) => (error as unknown as Record<string, unknown>)[key]))].join("\n");
    expect(everything).not.toContain(FAKE_KEY);
    expect(everything.toLowerCase()).not.toContain("x-goog-api-key");
    expect(Object.keys(error).sort()).toEqual(["attempts", "name", "retryAfterMs", "status"]);
  });
});

describe("isRateLimitError", () => {
  it.each([
    new EmbeddingRateLimitError("Gemini embedding request failed with 429: x"),
    new Error("429 rate limit"),
    new Error("RESOURCE_EXHAUSTED: quota exceeded"),
    "rate-limit"
  ])("classifies %s as a rate limit", (error) => {
    expect(isRateLimitError(error)).toBe(true);
  });

  it.each([new Error("GeminiEmbeddingProvider requires GEMINI_API_KEY or GOOGLE_AI_API_KEY."), new Error("request failed with 4290"), undefined])(
    "does not classify %s as a rate limit",
    (error) => {
      expect(isRateLimitError(error)).toBe(false);
    }
  );
});

describe("embedQueryWithRateLimitRetry", () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date("2026-06-10T12:00:00.000Z")); });
  afterEach(() => { vi.useRealTimers(); });

  const limited = (retryAfterMs?: number) => new EmbeddingRateLimitError("Gemini embedding request failed with 429: RESOURCE_EXHAUSTED", retryAfterMs);

  it("returns the first answer without waiting when nothing is rate limited", async () => {
    const scripted = scriptedProvider(["ok"]);
    await expect(embedQueryWithRateLimitRetry(scripted.provider, QUERY)).resolves.toEqual(VECTOR);
    expect(scripted.calls).toHaveLength(1);
    expect(scripted.calls[0]).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("retries through the single-embed call with exponential backoff, never the batch endpoint", async () => {
    const scripted = scriptedProvider([limited(), new Error("429 rate limit"), "ok"]);
    const pending = embedQueryWithRateLimitRetry(scripted.provider, QUERY, { initialBackoffMs: 250 });
    await vi.advanceTimersByTimeAsync(249);
    expect(scripted.calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(scripted.calls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(499);
    expect(scripted.calls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toEqual(VECTOR);
    expect(scripted.calls).toHaveLength(3);
    expect(scripted.batchCalls).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not retry a failure that is not a rate limit", async () => {
    const scripted = scriptedProvider([new Error("GeminiEmbeddingProvider requires GEMINI_API_KEY or GOOGLE_AI_API_KEY.")]);
    await expect(embedQueryWithRateLimitRetry(scripted.provider, QUERY)).rejects.toThrow(/requires GEMINI_API_KEY/);
    expect(scripted.calls).toHaveLength(1);
  });

  it("stops after the retry ceiling whatever the caller asks for, and reports the attempts", async () => {
    const scripted = scriptedProvider([limited(), limited(), limited(), limited(), limited()]);
    const pending = embedQueryWithRateLimitRetry(scripted.provider, QUERY, { maxRetries: 50, initialBackoffMs: 10 }).catch((caught: unknown) => caught);
    await vi.advanceTimersByTimeAsync(QUERY_EMBEDDING_RATE_LIMIT_BUDGET_MS);
    const error = await pending;
    expect(isEmbeddingRateLimitError(error)).toBe(true);
    expect((error as EmbeddingRateLimitError).attempts).toBe(QUERY_EMBEDDING_RATE_LIMIT_MAX_RETRIES + 1);
    expect(scripted.calls).toHaveLength(QUERY_EMBEDDING_RATE_LIMIT_MAX_RETRIES + 1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps both bounds when an option is not a finite number", async () => {
    const scripted = scriptedProvider(Array.from({ length: 12 }, () => limited()));
    const pending = embedQueryWithRateLimitRetry(scripted.provider, QUERY, {
      maxRetries: Number.NaN,
      initialBackoffMs: 0,
      budgetMs: Number.NaN
    }).catch((caught: unknown) => caught);
    await vi.advanceTimersByTimeAsync(QUERY_EMBEDDING_RATE_LIMIT_BUDGET_MS);
    const error = await pending;
    expect(isEmbeddingRateLimitError(error)).toBe(true);
    expect(scripted.calls).toHaveLength(QUERY_EMBEDDING_RATE_LIMIT_MAX_RETRIES + 1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("wraps a free-text rate limit in the typed error and keeps the original as its cause", async () => {
    const original = new Error("429 rate limit");
    const scripted = scriptedProvider([original]);
    const error = await embedQueryWithRateLimitRetry(scripted.provider, QUERY, { maxRetries: 0 }).catch((caught: unknown) => caught);
    expect(isEmbeddingRateLimitError(error)).toBe(true);
    expect((error as EmbeddingRateLimitError).cause).toBe(original);
    expect((error as EmbeddingRateLimitError).attempts).toBe(1);

    const typed = limited(40);
    const rethrown = await embedQueryWithRateLimitRetry(scriptedProvider([typed]).provider, QUERY, { maxRetries: 0 }).catch((caught: unknown) => caught);
    expect(rethrown).toBe(typed);
    expect((rethrown as EmbeddingRateLimitError).attempts).toBe(1);
  });

  it("makes exactly one call when retries are disabled", async () => {
    const scripted = scriptedProvider([limited()]);
    const error = await embedQueryWithRateLimitRetry(scripted.provider, QUERY, { maxRetries: 0 }).catch((caught: unknown) => caught);
    expect((error as EmbeddingRateLimitError).attempts).toBe(1);
    expect(scripted.calls).toHaveLength(1);
  });

  it("honors Retry-After: the next call never starts before the requested wait", async () => {
    const scripted = scriptedProvider([limited(1_200), "ok"]);
    const pending = embedQueryWithRateLimitRetry(scripted.provider, QUERY, { initialBackoffMs: 250 });
    await vi.advanceTimersByTimeAsync(1_199);
    expect(scripted.calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toEqual(VECTOR);
    expect(scripted.calls).toHaveLength(2);
  });

  it("does not retry at all when the requested wait does not fit the budget", async () => {
    const scripted = scriptedProvider([limited(QUERY_EMBEDDING_RATE_LIMIT_BUDGET_MS), "ok"]);
    const error = await embedQueryWithRateLimitRetry(scripted.provider, QUERY).catch((caught: unknown) => caught);
    expect(isEmbeddingRateLimitError(error)).toBe(true);
    expect((error as EmbeddingRateLimitError).attempts).toBe(1);
    expect((error as EmbeddingRateLimitError).retryAfterMs).toBe(QUERY_EMBEDDING_RATE_LIMIT_BUDGET_MS);
    expect(scripted.calls).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("clamps a caller budget to the ceiling and aborts a retried call that outlives it", async () => {
    const signals: AbortSignal[] = [];
    let calls = 0;
    const provider: EmbeddingProvider = {
      name: "hanging",
      defaultModel: "m",
      embed: (request) => {
        calls += 1;
        if (calls === 1) return Promise.reject(limited());
        signals.push(request.signal!);
        return new Promise((_resolve, reject) => {
          request.signal!.addEventListener("abort", () => reject(request.signal!.reason), { once: true });
        });
      }
    };
    const pending = embedQueryWithRateLimitRetry(provider, QUERY, { initialBackoffMs: 100, budgetMs: 60_000 }).catch((caught: unknown) => caught);
    await vi.advanceTimersByTimeAsync(100);
    expect(calls).toBe(2);
    await vi.advanceTimersByTimeAsync(QUERY_EMBEDDING_RATE_LIMIT_BUDGET_MS - 101);
    expect(signals[0]!.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(signals[0]!.aborted).toBe(true);
    const error = await pending;
    expect(isEmbeddingRateLimitError(error)).toBe(true);
    expect((error as EmbeddingRateLimitError).attempts).toBe(2);
    expect(calls).toBe(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("ends a wait at once when the caller aborts, and makes no further call", async () => {
    const scripted = scriptedProvider([limited(), "ok"]);
    const controller = new AbortController();
    const pending = embedQueryWithRateLimitRetry(scripted.provider, { ...QUERY, signal: controller.signal }, { initialBackoffMs: 1_000 }).catch((caught: unknown) => caught);
    await vi.advanceTimersByTimeAsync(10);
    controller.abort(new Error("caller went away"));
    const error = await pending;
    expect((error as Error).message).toBe("caller went away");
    expect(isEmbeddingRateLimitError(error)).toBe(false);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(scripted.calls).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("passes the caller signal through on the first call and forwards its abort to a retried call", async () => {
    const controller = new AbortController();
    const seen: AbortSignal[] = [];
    let calls = 0;
    const provider: EmbeddingProvider = {
      name: "forwarding",
      defaultModel: "m",
      embed: (request) => {
        calls += 1;
        seen.push(request.signal!);
        if (calls === 1) return Promise.reject(limited());
        return new Promise((_resolve, reject) => {
          request.signal!.addEventListener("abort", () => reject(request.signal!.reason), { once: true });
        });
      }
    };
    const pending = embedQueryWithRateLimitRetry(provider, { ...QUERY, signal: controller.signal }, { initialBackoffMs: 50 }).catch((caught: unknown) => caught);
    await vi.advanceTimersByTimeAsync(50);
    expect(seen[0]).toBe(controller.signal);
    expect(seen[1]!.aborted).toBe(false);
    controller.abort(new Error("deadline"));
    expect(((await pending) as Error).message).toBe("deadline");
    expect(seen[1]!.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
});
