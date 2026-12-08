import { describe, expect, it } from "vitest";
import {
  BENCH_TRACE_TUNING_NOT_CONSUMED,
  benchTraceCaptureEnabled,
  createBufferingBenchTraceCollector,
  createNoopBenchTraceCollector
} from "../src/bench-trace/index.js";
import type { BenchTraceDraft } from "../src/bench-trace/index.js";

function draft(overrides: Partial<BenchTraceDraft> = {}): BenchTraceDraft {
  return {
    at: "2026-06-12T00:00:00.000Z",
    workspaceId: "00000000-0000-4000-8000-000000000001",
    decisionKind: "retrieval.rank",
    inputsRef: { queryHash: "qh" },
    payload: {
      kind: "retrieval.rank",
      arm: "in-memory",
      queryHash: "qh",
      sourceWeights: {},
      pureSemantic: false,
      exactMatch: false,
      appliedResourceLinkCount: 0,
      candidates: []
    },
    timingMs: 3,
    ...overrides
  };
}

describe("createNoopBenchTraceCollector", () => {
  it("is disabled, swallows emits, and drains empty", () => {
    const collector = createNoopBenchTraceCollector();
    expect(collector.enabled).toBe(false);
    collector.emit(draft());
    expect(collector.drain()).toEqual([]);
  });
});

describe("createBufferingBenchTraceCollector", () => {
  it("stamps id, tuningVersion, and codeVersion on every record", () => {
    const collector = createBufferingBenchTraceCollector({
      tuningVersion: "1.2.3",
      codeVersion: "abc1234",
      idFactory: () => "00000000-0000-4000-8000-00000000beef"
    });
    collector.emit(draft());
    const [record] = collector.drain();
    expect(record).toMatchObject({
      id: "00000000-0000-4000-8000-00000000beef",
      tuningVersion: "1.2.3",
      codeVersion: "abc1234",
      decisionKind: "retrieval.rank",
      timingMs: 3
    });
  });

  it("defaults tuningVersion to \"default\" and codeVersion to \"dev\"", () => {
    const collector = createBufferingBenchTraceCollector();
    collector.emit(draft());
    const [record] = collector.drain();
    expect(record?.tuningVersion).toBe("default");
    expect(record?.codeVersion).toBe("dev");
  });

  it("keeps an observable host nonconsumer distinct from the standalone default", () => {
    const collector = createBufferingBenchTraceCollector({
      tuningVersion: "must-not-win",
      tuningProvenance: { kind: "not-consumed" }
    });
    collector.emit(draft({
      decisionKind: "hook.decision",
      inputsRef: {},
      payload: {
        kind: "hook.decision",
        eventName: "PostToolUse",
        inputEnvelopeHash: "input",
        decision: "record",
        reason: "observed",
        branch: "posttool.success"
      }
    }));

    expect(collector.drain()[0]?.tuningVersion).toBe(BENCH_TRACE_TUNING_NOT_CONSUMED);
  });

  it("uses the explicitly consumed host provenance", () => {
    const collector = createBufferingBenchTraceCollector({
      tuningVersion: "must-not-win",
      tuningProvenance: { kind: "consumed", tuningVersion: "1.0.0+ws.9" }
    });
    collector.emit(draft());
    expect(collector.drain()[0]?.tuningVersion).toBe("1.0.0+ws.9");
  });

  it("uses a decision-local tuningVersion without changing the collector default for other records", () => {
    const collector = createBufferingBenchTraceCollector({ tuningVersion: "collector-default" });
    collector.emit(draft({ tuningVersion: "consumed-retrieval-snapshot" }));
    collector.emit(draft({
      decisionKind: "hints.skills",
      payload: { kind: "hints.skills", limit: 3, candidates: [] }
    }));

    const [retrieval, hints] = collector.drain();
    expect(retrieval?.tuningVersion).toBe("consumed-retrieval-snapshot");
    expect(hints?.tuningVersion).toBe("collector-default");
  });

  it("drain empties the buffer so records persist exactly once", () => {
    const collector = createBufferingBenchTraceCollector();
    collector.emit(draft());
    collector.emit(draft({ decisionKind: "hints.skills", payload: { kind: "hints.skills", limit: 3, candidates: [] } }));
    expect(collector.drain()).toHaveLength(2);
    expect(collector.drain()).toEqual([]);
  });

  it("stamps context.contribution children through the same invocation collector", () => {
    const collector = createBufferingBenchTraceCollector({
      sessionRef: "session-emission",
      tuningVersion: "candidate-v1",
      idFactory: () => "00000000-0000-4000-8000-000000000090"
    });
    collector.emit(draft({
      decisionKind: "context.contribution",
      payload: {
        kind: "context.contribution",
        emissionId: "emission-1",
        profileId: "changed-prompt",
        contextEpoch: "epoch-1",
        contributionId: "scope",
        contributionKind: "scope",
        producer: "scope-producer",
        channel: "hook.additional-context",
        sourceRefHash: "a".repeat(64),
        sourceHash: "b".repeat(64),
        disposition: "selected",
        survivingEntryIds: [],
        outputBytes: 4,
        rawTokens: 1,
        budgetDeltaR: 199,
        cacheClass: "stable",
        repeatContent: false,
        cacheEligibility: "eligible",
        observedCache: "unknown",
        operationTimingMs: 0,
        coverageComplete: true
      }
    }));
    expect(collector.drain()[0]).toMatchObject({
      id: "00000000-0000-4000-8000-000000000090",
      sessionRef: "session-emission",
      tuningVersion: "candidate-v1",
      decisionKind: "context.contribution"
    });
  });

  it.each([
    { sampleRate: 0, randoms: [0, 0, 0], kept: 0 },
    { sampleRate: 1, randoms: [0.99, 0.5, 0.01], kept: 3 },
    { sampleRate: 0.5, randoms: [0.4, 0.6, 0.49], kept: 2 }
  ])("sampleRate=$sampleRate keeps $kept of 3 with injected randomness", ({ sampleRate, randoms, kept }) => {
    let call = 0;
    const collector = createBufferingBenchTraceCollector({ sampleRate, random: () => randoms[call++] ?? 0 });
    for (let i = 0; i < 3; i += 1) collector.emit(draft());
    expect(collector.drain()).toHaveLength(kept);
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, -0.1, 1.1])(
    "rejects invalid sampleRate %s at construction",
    (sampleRate) => {
      expect(() => createBufferingBenchTraceCollector({ sampleRate })).toThrowError(
        new RangeError("Bench trace sampleRate must be a finite number between 0 and 1.")
      );
    }
  );
});

describe("benchTraceCaptureEnabled", () => {
  it("explicit option wins over the environment", () => {
    expect(benchTraceCaptureEnabled(true)).toBe(true);
    expect(benchTraceCaptureEnabled(false)).toBe(false);
  });

  it("reads SERAI_BENCH_TRACE only when no explicit option is given", () => {
    const previous = process.env.SERAI_BENCH_TRACE;
    try {
      process.env.SERAI_BENCH_TRACE = "1";
      expect(benchTraceCaptureEnabled()).toBe(true);
      process.env.SERAI_BENCH_TRACE = "0";
      expect(benchTraceCaptureEnabled()).toBe(false);
      delete process.env.SERAI_BENCH_TRACE;
      expect(benchTraceCaptureEnabled()).toBe(false);
    } finally {
      if (previous === undefined) delete process.env.SERAI_BENCH_TRACE;
      else process.env.SERAI_BENCH_TRACE = previous;
    }
  });
});
