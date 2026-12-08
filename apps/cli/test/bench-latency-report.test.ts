import { describe, expect, it } from "vitest";

import { buildLatencyAggregates, type LatencySpanRecord } from "@serai/core";
import {
  assertBenchmarkSuite,
  buildLatencyBenchRunReport,
  codeVersionFromLatencySpans
} from "../src/bench/latency.js";

// Behavior pins for the bench-latency report helpers (A-CLI-06): `hub bench-latency-run` builds its
// per-scenario payload and its JSON report from these, and nothing else covered them directly.

function span(overrides: Partial<LatencySpanRecord> & Pick<LatencySpanRecord, "id" | "unitKind" | "unitName" | "durationMs">): LatencySpanRecord {
  return {
    traceId: "trace-fixture",
    at: "2026-10-02T00:00:00.000Z",
    workspaceId: "ws_demo",
    startOffsetMs: 0,
    status: "ok",
    codeVersion: "fixture-sha",
    sampleRate: 1,
    ...overrides
  };
}

describe("buildLatencyBenchRunReport", () => {
  it("totals the root benchmark spans, and derives selfMs and percentOfTrace from the children", () => {
    const spans = [
      span({ id: "root-a", unitKind: "benchmark", unitName: "bench-latency.a", durationMs: 30 }),
      span({ id: "root-b", unitKind: "benchmark", unitName: "bench-latency.b", durationMs: 10, startOffsetMs: 40 }),
      span({ id: "child-1", parentSpanId: "root-a", unitKind: "subsystem", unitName: "frame.compile", durationMs: 12.34567, startOffsetMs: 1 }),
      span({ id: "child-2", parentSpanId: "root-a", unitKind: "store", unitName: "store.read", durationMs: 7, startOffsetMs: 14 }),
      span({ id: "overhead", parentSpanId: "root-a", unitKind: "telemetry", unitName: "latency.collector.overhead", durationMs: 0.5, startOffsetMs: 29 })
    ];

    const report = buildLatencyBenchRunReport("run-fixture", spans);

    expect(report.sessionRef).toBe("run-fixture");
    // Two root benchmark spans: their durations add, regardless of offsets.
    expect(report.totalMs).toBe(40);
    expect(report.telemetryOverheadMs).toBe(0.5);
    const byId = new Map(report.spans.map((row) => [row.spanId, row]));
    // root-a: 30 - (12.34567 + 7 + 0.5) = 10.15433 -> 10.154 (3 dp)
    expect(byId.get("root-a")).toMatchObject({ durationMs: 30, selfMs: 10.154, percentOfTrace: 75 });
    expect(byId.get("child-1")).toMatchObject({ durationMs: 12.346, selfMs: 12.346, percentOfTrace: 30.864, parentSpanId: "root-a" });
    expect(byId.get("root-b")).toMatchObject({ selfMs: 10, percentOfTrace: 25 });
    expect(byId.get("root-a")).not.toHaveProperty("parentSpanId");
    expect(report.aggregates).toEqual(buildLatencyAggregates(spans));
  });

  it("sorts by duration descending and breaks ties by span id", () => {
    const report = buildLatencyBenchRunReport("run-sort", [
      span({ id: "b", unitKind: "subsystem", unitName: "x", durationMs: 5 }),
      span({ id: "a", unitKind: "subsystem", unitName: "y", durationMs: 5 }),
      span({ id: "c", unitKind: "subsystem", unitName: "z", durationMs: 9 })
    ]);
    expect(report.spans.map((row) => row.spanId)).toEqual(["c", "a", "b"]);
  });

  it("falls back to the furthest span end when there is no root benchmark span", () => {
    const report = buildLatencyBenchRunReport("run-no-root", [
      span({ id: "s1", unitKind: "subsystem", unitName: "x", durationMs: 4, startOffsetMs: 10 }),
      span({ id: "s2", unitKind: "store", unitName: "y", durationMs: 20, startOffsetMs: 1 }),
      // A benchmark span with a parent is not a root and does not switch the total rule.
      span({ id: "s3", parentSpanId: "s2", unitKind: "benchmark", unitName: "z", durationMs: 2, startOffsetMs: 3 })
    ]);
    expect(report.totalMs).toBe(21);
    expect(report.spans.find((row) => row.spanId === "s2")).toMatchObject({ selfMs: 18, percentOfTrace: 95.238 });
  });

  it("floors selfMs at zero when children overrun their parent", () => {
    const report = buildLatencyBenchRunReport("run-overrun", [
      span({ id: "parent", unitKind: "benchmark", unitName: "p", durationMs: 3 }),
      span({ id: "kid", parentSpanId: "parent", unitKind: "subsystem", unitName: "k", durationMs: 5 })
    ]);
    expect(report.spans.find((row) => row.spanId === "parent")?.selfMs).toBe(0);
  });

  it("reports zero totals, zero percentages and no rows for an empty trace", () => {
    const report = buildLatencyBenchRunReport("run-empty", []);
    expect(report).toMatchObject({ sessionRef: "run-empty", totalMs: 0, telemetryOverheadMs: 0, spans: [] });
    expect(report.aggregates).toEqual(buildLatencyAggregates([]));
  });

  it("returns percentOfTrace 0 when every span has zero duration", () => {
    const report = buildLatencyBenchRunReport("run-zero", [
      span({ id: "z", unitKind: "benchmark", unitName: "zero", durationMs: 0 })
    ]);
    expect(report.spans[0]).toMatchObject({ durationMs: 0, selfMs: 0, percentOfTrace: 0 });
  });

  it("carries span metadata and status through unchanged", () => {
    const report = buildLatencyBenchRunReport("run-meta", [
      span({ id: "m", unitKind: "benchmark", unitName: "meta", durationMs: 1, status: "error", metadata: { scenario: "meta", rep: 2 } }),
      span({ id: "n", unitKind: "subsystem", unitName: "plain", durationMs: 0.5 })
    ]);
    expect(report.spans.find((row) => row.spanId === "m")).toMatchObject({ status: "error", metadata: { scenario: "meta", rep: 2 } });
    expect(report.spans.find((row) => row.spanId === "n")).not.toHaveProperty("metadata");
  });
});

describe("assertBenchmarkSuite", () => {
  it.each(["standard", "frontend", "full"] as const)("accepts %s", (suite) => {
    expect(assertBenchmarkSuite(suite)).toBe(suite);
  });

  it.each([undefined, null])("defaults %s to standard", (value) => {
    expect(assertBenchmarkSuite(value)).toBe("standard");
  });

  it.each(["", "Standard", "fast", 3])("refuses %j with the exact suite error", (value) => {
    expect(() => assertBenchmarkSuite(value)).toThrow(/^bench-latency-run --suite must be one of: standard, frontend, full\.$/);
  });
});

describe("codeVersionFromLatencySpans", () => {
  it("returns the single trimmed code version the spans share", () => {
    expect(codeVersionFromLatencySpans([{ codeVersion: " abc123 " }, { codeVersion: "abc123" }])).toBe("abc123");
  });

  it("returns mixed when spans disagree", () => {
    expect(codeVersionFromLatencySpans([{ codeVersion: "abc" }, { codeVersion: "def" }])).toBe("mixed");
  });

  it.each([
    ["no spans", []],
    ["blank versions", [{ codeVersion: "  " }, {}]]
  ])("returns dev for %s", (_label, spans) => {
    expect(codeVersionFromLatencySpans(spans as Array<{ codeVersion?: string }>)).toBe("dev");
  });
});
