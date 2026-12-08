import { describe, expect, it } from "vitest";
import type { BenchTraceRecord } from "@serai/core";
import { computeL2TokenAccounting } from "../../src/l2/tokens.js";

function frame(id: string, at: string, hash: string | undefined, total: number | undefined): BenchTraceRecord {
  return {
    id,
    at,
    workspaceId: "ws",
    projectId: "proj",
    decisionKind: "frame.compile",
    inputsRef: {},
    timingMs: 1,
    tuningVersion: "default",
    codeVersion: "test",
    payload: {
      kind: "frame.compile",
      options: {},
      contractHash: "c",
      stateHash: "s",
      contextSnapshotId: "snap",
      collections: [],
      renderedFrameHash: hash,
      estimatedTokens: total === undefined ? undefined : { total }
    }
  };
}

const retrieval: BenchTraceRecord = {
  id: "retrieval_1",
  at: "2026-06-01T00:00:03.000Z",
  workspaceId: "ws",
  projectId: "proj",
  decisionKind: "retrieval.rank",
  inputsRef: {},
  timingMs: 1,
  tuningVersion: "default",
  codeVersion: "test",
  payload: {
    kind: "retrieval.rank",
    arm: "sql",
    queryHash: "q",
    sourceWeights: {},
    pureSemantic: false,
    exactMatch: false,
    appliedResourceLinkCount: 0,
    candidates: [
      {
        recordId: "doc_1",
        sourceKind: "docs",
        sourceId: "doc_1",
        lexicalScore: 0,
        semanticScore: 0,
        exactMatch: false,
        fusedScore: 0,
        finalScore: 1,
        estimatedTokens: 250,
        selected: true
      },
      {
        recordId: "doc_2",
        sourceKind: "docs",
        sourceId: "doc_2",
        lexicalScore: 0,
        semanticScore: 0,
        exactMatch: false,
        fusedScore: 0,
        finalScore: 0,
        estimatedTokens: 999,
        selected: false
      }
    ]
  }
};

function output(id: string, at: string, hash: string, total: number): BenchTraceRecord {
  return {
    id,
    at,
    workspaceId: "ws",
    projectId: "proj",
    decisionKind: "context.output",
    inputsRef: {},
    timingMs: 1,
    tuningVersion: "default",
    codeVersion: "test",
    payload: {
      kind: "context.output",
      command: "document-context",
      outputKind: "document",
      outputHash: hash,
      outputBytes: total * 4,
      estimatedTokens: { total }
    }
  };
}

describe("l2 token accounting", () => {
  // W-37-6: this module classifies by PAYLOAD REPETITION. A repeated content hash is
  // evidence that the same bytes were injected twice, not evidence that a provider served
  // them from cache — no provider cache-read signal is read anywhere in this file. The
  // split is still labelled `cacheAttribution: "repetition-proxy"` so the 0.1x cached term
  // of U is auditable as a proxy price rather than an observed one.
  it("splits frame hashes by payload repetition and labels the split a proxy", async () => {
    const store = {
      async listBenchTraces() {
        return [
          frame("frame_1", "2026-06-01T00:00:01.000Z", "hash-a", 1000),
          frame("frame_2", "2026-06-01T00:00:02.000Z", "hash-a", 1000),
          retrieval
        ];
      }
    };
    const result = await computeL2TokenAccounting({
      store,
      arm: "hub-incumbent",
      workspaceId: "ws",
      projectId: "proj",
      since: "2026-06-01T00:00:00.000Z",
      until: "2026-06-01T00:00:10.000Z"
    });
    expect(result.tokenGap).toBe(false);
    expect(result.ktokInjectedFirstSeen).toBe(1.25);
    expect(result.ktokInjectedRepeated).toBe(1);

    // No provider cache-read evidence exists on this path, so the attribution must say so.
    expect(result.cacheAttribution).toBe("repetition-proxy");
    expect(result.cacheAttribution).not.toBe("provider-observed");

    // The legacy field names are derived aliases, byte-identical, so the frozen U
    // arithmetic (1.0 x uncached + 0.1 x cached) is unchanged by the rename.
    expect(result.ktokInjectedUncached).toBe(result.ktokInjectedFirstSeen);
    expect(result.ktokInjectedCached).toBe(result.ktokInjectedRepeated);
    expect(result.traceRefs).toEqual(["frame_1", "frame_2", "retrieval_1"]);
  });

  it("returns zero for hub-off without querying traces", async () => {
    const result = await computeL2TokenAccounting({
      store: { async listBenchTraces() { throw new Error("should not query"); } },
      arm: "hub-off",
      workspaceId: "ws",
      since: "2026-06-01T00:00:00.000Z",
      until: "2026-06-01T00:00:10.000Z"
    });
    expect(result).toEqual({
      ktokInjectedFirstSeen: 0,
      ktokInjectedRepeated: 0,
      ktokInjectedUncached: 0,
      ktokInjectedCached: 0,
      tokenGap: false,
      tokenSource: "delivered",
      cacheAttribution: "repetition-proxy",
      traceRefs: []
    });
  });

  it("marks token gaps when selected retrieval payload tokens are missing", async () => {
    const missing = structuredClone(retrieval);
    if (missing.payload.kind === "retrieval.rank" && missing.payload.candidates[0]) delete missing.payload.candidates[0].estimatedTokens;
    const result = await computeL2TokenAccounting({
      store: { async listBenchTraces() { return [missing]; } },
      arm: "hub-candidate",
      workspaceId: "ws",
      projectId: "proj",
      since: "2026-06-01T00:00:00.000Z",
      until: "2026-06-01T00:00:10.000Z"
    });
    expect(result.tokenGap).toBe(true);
    expect(result.ktokInjectedUncached).toBeUndefined();
    expect(result.ktokInjectedCached).toBeUndefined();
    expect(result.tokenSource).toBe("estimate");
  });

  it("prices U on the delivered context.output and ignores inner frame.compile (no double count)", async () => {
    const store = {
      async listBenchTraces() {
        // 100-token delivered payload alongside a 999-token inner frame estimate for
        // the SAME content. Summing both would be the double-count bug; delivered wins.
        return [
          output("out_1", "2026-06-01T00:00:01.000Z", "ohash-a", 100),
          frame("frame_1", "2026-06-01T00:00:01.000Z", "fhash", 999)
        ];
      }
    };
    const result = await computeL2TokenAccounting({
      store,
      arm: "hub-incumbent",
      workspaceId: "ws",
      projectId: "proj",
      since: "2026-06-01T00:00:00.000Z",
      until: "2026-06-01T00:00:10.000Z"
    });
    expect(result.tokenSource).toBe("delivered");
    expect(result.tokenGap).toBe(false);
    expect(result.ktokInjectedUncached).toBe(0.1);
    expect(result.ktokInjectedCached).toBe(0);
    expect(result.traceRefs).toEqual(["out_1", "frame_1"]);
  });

  it("prices a narrow-pull delivery that emits no frame.compile/retrieval.rank (the blind spot)", async () => {
    // Before context.output, this path summed nothing → U read the hub as ~0 while the
    // agent still got the planted content. Now it is priced on the delivered bytes.
    const store = { async listBenchTraces() { return [output("out_1", "2026-06-01T00:00:01.000Z", "ohash-a", 250)]; } };
    const result = await computeL2TokenAccounting({
      store,
      arm: "hub-candidate",
      workspaceId: "ws",
      projectId: "proj",
      since: "2026-06-01T00:00:00.000Z",
      until: "2026-06-01T00:00:10.000Z"
    });
    expect(result.tokenSource).toBe("delivered");
    expect(result.tokenGap).toBe(false);
    expect(result.ktokInjectedUncached).toBe(0.25);
    expect(result.ktokInjectedCached).toBe(0);
  });

  it("counts a repeated delivered payload as repetition, never as observed provider cache reuse", async () => {
    const store = {
      async listBenchTraces() {
        return [
          output("out_1", "2026-06-01T00:00:01.000Z", "ohash-a", 200),
          output("out_2", "2026-06-01T00:00:02.000Z", "ohash-a", 200)
        ];
      }
    };
    const result = await computeL2TokenAccounting({
      store,
      arm: "hub-incumbent",
      workspaceId: "ws",
      projectId: "proj",
      since: "2026-06-01T00:00:00.000Z",
      until: "2026-06-01T00:00:10.000Z"
    });

    // Two identical delivered payloads: the second is a repetition of the first. The
    // trace carries no provider cache-read count, so calling it a cache hit would be
    // an invention — it is priced as a proxy and labelled as one.
    expect(result.ktokInjectedFirstSeen).toBe(0.2);
    expect(result.ktokInjectedRepeated).toBe(0.2);
    expect(result.cacheAttribution).toBe("repetition-proxy");
    expect(result.ktokInjectedUncached).toBe(0.2);
    expect(result.ktokInjectedCached).toBe(0.2);
    expect(result.deliveredBreakdown?.postBootstrap).toMatchObject({
      ktokInjectedFirstSeen: 0.2,
      ktokInjectedRepeated: 0.2,
      outputCount: 2,
      complete: true
    });
  });

  it("classifies distinct delivered payloads as first-seen with nothing repeated", async () => {
    const store = {
      async listBenchTraces() {
        return [
          output("out_1", "2026-06-01T00:00:01.000Z", "ohash-a", 200),
          output("out_2", "2026-06-01T00:00:02.000Z", "ohash-b", 300)
        ];
      }
    };
    const result = await computeL2TokenAccounting({
      store,
      arm: "hub-incumbent",
      workspaceId: "ws",
      projectId: "proj",
      since: "2026-06-01T00:00:00.000Z",
      until: "2026-06-01T00:00:10.000Z"
    });

    expect(result.ktokInjectedFirstSeen).toBe(0.5);
    expect(result.ktokInjectedRepeated).toBe(0);
    expect(result.cacheAttribution).toBe("repetition-proxy");
  });

  it("keeps the bootstrap disposition alias in step with the repetition disposition", async () => {
    const bootstrap = (id: string, at: string, hash: string, total: number): BenchTraceRecord => {
      const trace = output(id, at, hash, total);
      if (trace.payload.kind === "context.output") {
        trace.payload.command = "session-start";
        trace.payload.outputKind = "session-start";
      }
      return trace;
    };
    const store = {
      async listBenchTraces() {
        return [
          bootstrap("boot_1", "2026-06-01T00:00:01.000Z", "bhash-a", 400),
          bootstrap("boot_2", "2026-06-01T00:00:02.000Z", "bhash-a", 400)
        ];
      }
    };
    const result = await computeL2TokenAccounting({
      store,
      arm: "hub-incumbent",
      workspaceId: "ws",
      projectId: "proj",
      since: "2026-06-01T00:00:00.000Z",
      until: "2026-06-01T00:00:10.000Z"
    });

    expect(result.deliveredBreakdown?.bootstrapRepetitionDisposition).toEqual(["first-seen", "repeated"]);
    // The orchestrator still reads the legacy spelling; it must stay exactly parallel.
    expect(result.deliveredBreakdown?.bootstrapCacheDisposition).toEqual(["uncached", "cached"]);
  });

  it("marks a token gap when a delivered output is missing its token total", async () => {
    const broken = output("out_1", "2026-06-01T00:00:01.000Z", "ohash-a", 100);
    if (broken.payload.kind === "context.output") delete (broken.payload.estimatedTokens as { total?: number }).total;
    const result = await computeL2TokenAccounting({
      store: { async listBenchTraces() { return [broken]; } },
      arm: "hub-candidate",
      workspaceId: "ws",
      projectId: "proj",
      since: "2026-06-01T00:00:00.000Z",
      until: "2026-06-01T00:00:10.000Z"
    });
    expect(result.tokenSource).toBe("delivered");
    expect(result.tokenGap).toBe(true);
    expect(result.ktokInjectedUncached).toBeUndefined();
  });

  // Regression (2026-07-18): one transient bench_traces select timeout killed a
  // 240-cell run ~19 minutes in. Transient store errors must retry, then degrade
  // to tokenGap — the run's primary scores survive; only U pricing is lost.
  it("retries the trace select through transient store errors and then succeeds", async () => {
    let calls = 0;
    const store = {
      async listBenchTraces(): Promise<never[]> {
        calls += 1;
        if (calls < 3) throw new Error("bench_traces select failed: TimeoutError: The operation was aborted due to timeout");
        return [];
      }
    };
    const result = await computeL2TokenAccounting(
      {
        store,
        arm: "hub-incumbent",
        workspaceId: "ws",
        since: "2026-06-01T00:00:00.000Z",
        until: "2026-06-01T00:00:10.000Z"
      },
      async () => {}
    );
    expect(calls).toBe(3);
    expect(result).toEqual({ tokenGap: true, tokenSource: "none", cacheAttribution: "unknown", traceRefs: [] });
  });

  it("degrades to tokenGap instead of throwing when transient errors persist", async () => {
    let calls = 0;
    const store = {
      async listBenchTraces(): Promise<never[]> {
        calls += 1;
        throw new Error("fetch failed");
      }
    };
    const result = await computeL2TokenAccounting(
      {
        store,
        arm: "hub-incumbent",
        workspaceId: "ws",
        since: "2026-06-01T00:00:00.000Z",
        until: "2026-06-01T00:00:10.000Z"
      },
      async () => {}
    );
    expect(calls).toBe(3);
    // Nothing was priced at all, so there is no split to attribute.
    expect(result).toEqual({ tokenGap: true, tokenSource: "none", cacheAttribution: "unknown", traceRefs: [] });
  });

  it("still throws on non-transient trace select errors", async () => {
    const store = {
      async listBenchTraces(): Promise<never[]> {
        throw new Error("permission denied for table bench_traces");
      }
    };
    await expect(
      computeL2TokenAccounting(
        {
          store,
          arm: "hub-incumbent",
          workspaceId: "ws",
          since: "2026-06-01T00:00:00.000Z",
          until: "2026-06-01T00:00:10.000Z"
        },
        async () => {}
      )
    ).rejects.toThrow(/permission denied/);
  });
});
