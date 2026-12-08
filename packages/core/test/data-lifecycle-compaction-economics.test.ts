import { Buffer } from "node:buffer";
import { describe, expect, it } from "vitest";
import {
  BENCH_COMPACTION_PREVIEW_MAX_PAYLOAD_BYTES,
  BENCH_COMPACTION_PREVIEW_MAX_SPANS,
  benchRollupMetricInsertPayloads,
  benchSpanInsertPayload,
  previewBenchTelemetryCompaction
} from "../src/data-lifecycle/compaction-economics.js";
import { buildBenchLatencyRollups, planBenchTelemetryCompaction } from "../src/data-lifecycle/compaction.js";
import { buildBenchLatencySpanRow } from "../src/supabase/row-mappers.js";
import {
  COMPACTION_ECONOMICS_CUTOFF,
  benchCompactionEconomicsScenarios,
  compactionEconomicsSpan,
  highCardinalityCompactionFixture
} from "./fixtures/bench-compaction-economics.js";
import type { LatencySpanRecord } from "../src/latency/types.js";

const cutoff = COMPACTION_ECONOMICS_CUTOFF;

describe("bounded bench compaction economics", () => {
  it("exposes a row-negative, payload-positive distribution instead of calling every row reduction a saving", () => {
    const result = previewBenchTelemetryCompaction({ spans: highCardinalityCompactionFixture(100), cutoff });
    expect(result.status).toBe("available");
    if (result.status !== "available") return;
    expect(result.economics).toMatchObject({
      byteBasis: "insert-payload-json-utf8-v1",
      inputRows: 1_700,
      retiredRows: 1_700,
      rollupRows: 1_600,
      netRowDelta: -100,
      payloadIncreasingCohorts: 100,
      verdict: "payload-growth",
      physicalReclaimedBytes: null,
      hostedByteEnforcement: "unverified"
    });
    expect(result.economics.netPayloadByteDelta).toBeGreaterThan(0);
    expect(result.economics.rollupPayloadBytes - result.economics.retiredPayloadBytes)
      .toBe(result.economics.netPayloadByteDelta);
  });

  it("matches the raw Supabase insert projection, including alias IDs, nulls and timestamp spelling", () => {
    for (const at of ["2026-07-01T10:15:00.000Z", "2026-07-01T12:15:00.123456+02:00"]) {
      const span = compactionEconomicsSpan(1, {
        id: "span_alias", traceId: "trace_alias", parentSpanId: "not-a-uuid", at,
        projectId: undefined, surface: undefined, metadata: { detail: "ölçüm 🚀 \"quoted\"\n" }
      });
      expect(benchSpanInsertPayload(span)).toEqual(buildBenchLatencySpanRow(span));
      const result = previewBenchTelemetryCompaction({ spans: [span], cutoff });
      expect(result.status).toBe("available");
      if (result.status === "available") {
        expect(result.economics.inputPayloadBytes)
          .toBe(Buffer.byteLength(JSON.stringify(buildBenchLatencySpanRow(span)), "utf8"));
      }
    }
  });

  it("prices eight repeated metric insert payloads per rollup, with no in-memory source-id array", () => {
    const spans = highCardinalityCompactionFixture(1);
    const rollup = buildBenchLatencyRollups(spans, "hour")[0]!;
    const rows = benchRollupMetricInsertPayloads(rollup, cutoff);
    expect(rows.map((row) => row.metric_key)).toEqual([
      "bench.rollup.count", "bench.rollup.estimated_volume", "bench.rollup.error_rate",
      "bench.rollup.p50_ms", "bench.rollup.p95_ms", "bench.rollup.p99_ms",
      "bench.rollup.min_ms", "bench.rollup.max_ms"
    ]);
    for (const row of rows) {
      expect(row).toMatchObject({
        workspace_id: rollup.workspaceId, project_id: rollup.projectId,
        run_ref: `bench-rollup:hour:${rollup.sourceHash}`, source: "bench", recorded_at: cutoff,
        dims: { sourceHash: rollup.sourceHash, sourceCount: 17, spanKind: "tool", resolution: "hour" }
      });
      expect(row).not.toHaveProperty("sourceSpanIds");
      expect(row).not.toHaveProperty("id");
      expect(row).not.toHaveProperty("created_at");
    }
  });

  it("keeps failure samples, pinned evidence and new rows in retained bytes", () => {
    const spans = Array.from({ length: 100 }, (_, index) => compactionEconomicsSpan(index + 1, {
      status: index > 80 ? "error" : "ok", metadata: { error: "evidence".repeat(20) }
    }));
    spans.push(compactionEconomicsSpan(101, { metadata: { releaseEvidence: true, evidence: "x".repeat(1_000) } }));
    spans.push(compactionEconomicsSpan(102, { at: cutoff, metadata: { detail: "x".repeat(2_000) } }));
    const before = structuredClone(spans);
    const result = previewBenchTelemetryCompaction({ spans, cutoff });
    expect(result.status).toBe("available");
    if (result.status !== "available") return;
    expect(result.plan.errorSampleIds).toHaveLength(5);
    expect(result.plan.pinnedIds).toEqual([spans[100]!.id]);
    expect(result.economics.retainedRawRows).toBe(7);
    const retired = new Set(result.plan.rawCandidateIds);
    const retainedBytes = spans.filter((span) => !retired.has(span.id))
      .reduce((sum, span) => sum + Buffer.byteLength(JSON.stringify(buildBenchLatencySpanRow(span)), "utf8"), 0);
    expect(result.economics.retainedRawPayloadBytes).toBe(retainedBytes);
    expect(result.economics.errorSamplePayloadBytes).toBeGreaterThan(0);
    expect(spans).toEqual(before);
  });

  it("does not let a dense cohort hide a permanent byte increase in sparse paying cohorts", () => {
    const thin = highCardinalityCompactionFixture(5);
    const dense = Array.from({ length: 1_000 }, (_, index) => compactionEconomicsSpan(index + 10_000, {
      projectId: "20000000-0000-4000-8000-000000010000"
    }));
    const result = previewBenchTelemetryCompaction({ spans: [...dense, ...thin], cutoff });
    expect(result.status).toBe("available");
    if (result.status !== "available") return;
    expect(result.economics.netPayloadByteDelta).toBeLessThan(0);
    expect(result.economics.payloadIncreasingCohorts).toBe(5);
    expect(result.economics.verdict).toBe("mixed-cohort-economics");
  });

  it("reports byte break-even separately and cannot hide a break-even cohort inside aggregate savings", () => {
    const spans = highCardinalityCompactionFixture(1);
    const first = previewBenchTelemetryCompaction({ spans, cutoff });
    expect(first.status).toBe("available");
    if (first.status !== "available") return;
    const emptyDetailOverhead = Buffer.byteLength(JSON.stringify({ detail: "" }), "utf8") - 2;
    spans[0] = { ...spans[0]!, metadata: { detail: "x".repeat(first.economics.netPayloadByteDelta - emptyDetailOverhead) } };
    const equal = previewBenchTelemetryCompaction({ spans, cutoff });
    expect(equal.status).toBe("available");
    if (equal.status !== "available") return;
    expect(equal.economics).toMatchObject({ netPayloadByteDelta: 0, payloadIncreasingCohorts: 0,
      payloadNonReducingCohorts: 1, verdict: "payload-break-even" });
    const dense = Array.from({ length: 100 }, (_, index) => compactionEconomicsSpan(index + 10_000, {
      projectId: "20000000-0000-4000-8000-000000010000"
    }));
    const mixed = previewBenchTelemetryCompaction({ spans: [...spans, ...dense], cutoff });
    expect(mixed.status).toBe("available");
    if (mixed.status === "available") expect(mixed.economics).toMatchObject({
      payloadIncreasingCohorts: 0, payloadNonReducingCohorts: 1, verdict: "mixed-cohort-economics"
    });
  });

  it("refuses an oversized input before inspecting rows and never truncates its day cohorts", () => {
    const spans = new Array<LatencySpanRecord>(BENCH_COMPACTION_PREVIEW_MAX_SPANS + 1);
    Object.defineProperty(spans, 0, { get() { throw new Error("oversized input was inspected"); } });
    expect(previewBenchTelemetryCompaction({ spans, cutoff })).toMatchObject({
      status: "unavailable", reason: "span-limit", inputRows: BENCH_COMPACTION_PREVIEW_MAX_SPANS + 1
    });
    expect(previewBenchTelemetryCompaction({ spans: highCardinalityCompactionFixture(1), cutoff, maxSpans: 16 }))
      .toMatchObject({ status: "unavailable", reason: "span-limit" });
  });

  it("refuses byte overflow before giving a partial economic verdict", () => {
    const span = compactionEconomicsSpan(1, { metadata: { detail: "x".repeat(20_000) } });
    expect(previewBenchTelemetryCompaction({ spans: [span], cutoff, maxPayloadBytes: 1_000 }))
      .toMatchObject({ status: "unavailable", reason: "payload-byte-limit" });
    const thin = highCardinalityCompactionFixture(1);
    const rawBytes = thin.reduce((sum, record) => sum + Buffer.byteLength(JSON.stringify(buildBenchLatencySpanRow(record)), "utf8"), 0);
    expect(previewBenchTelemetryCompaction({ spans: thin, cutoff, maxPayloadBytes: rawBytes + 1 }))
      .toMatchObject({ status: "unavailable", reason: "payload-byte-limit" });
  });

  it("cannot raise hard inspection ceilings or produce a verdict from cyclic or duplicate input", () => {
    expect(() => previewBenchTelemetryCompaction({ spans: [], cutoff, maxSpans: BENCH_COMPACTION_PREVIEW_MAX_SPANS + 1 }))
      .toThrow(/hard ceilings/);
    expect(() => previewBenchTelemetryCompaction({ spans: [], cutoff, maxPayloadBytes: BENCH_COMPACTION_PREVIEW_MAX_PAYLOAD_BYTES + 1 }))
      .toThrow(/hard ceilings/);
    const metadata: Record<string, unknown> = {};
    metadata.loop = metadata;
    expect(previewBenchTelemetryCompaction({ spans: [compactionEconomicsSpan(1, { metadata })], cutoff }))
      .toMatchObject({ status: "unavailable", reason: "invalid-input" });
    const span = compactionEconomicsSpan(1);
    expect(previewBenchTelemetryCompaction({ spans: [span, span], cutoff }))
      .toMatchObject({ status: "unavailable", reason: "invalid-input" });
  });

  it("preserves the frozen plan and tails across input order and unequal project cohorts", () => {
    const spans = highCardinalityCompactionFixture(10).map((span, index) => ({
      ...span, durationMs: index % 17 === 0 ? 60_000 : 10
    }));
    const rollups = [ ...buildBenchLatencyRollups(spans, "hour"), ...buildBenchLatencyRollups(spans, "day") ];
    const expectedPlan = planBenchTelemetryCompaction({ spans, rollups, cutoff });
    const result = previewBenchTelemetryCompaction({ spans, cutoff });
    const reverse = previewBenchTelemetryCompaction({ spans: [...spans].reverse(), cutoff });
    expect(result.status).toBe("available");
    if (result.status !== "available") return;
    expect(result.plan).toEqual(expectedPlan);
    expect(reverse).toEqual(result);
    for (const rollup of rollups) expect(rollup).toMatchObject({ p99Ms: 60_000, maxMs: 60_000 });
  });

  for (const scenario of benchCompactionEconomicsScenarios()) {
    // Keep the full 1,000-project / 17,000-span workload: it builds and revalidates
    // 2,000 rollups and prices 16,000 metric payloads. Measured 0.67 s standalone /
    // 0.93 s in focused Vitest locally; the CI body exceeded its 5 s default.
    // Like the real bundle build, this scale probe gets a scoped 30 s budget;
    // ordinary unit cases retain the package default, with no workload/assertion reduction.
    it(`reports deterministic economics for '${scenario.name}'`, () => {
      const result = previewBenchTelemetryCompaction({ spans: scenario.spans, cutoff });
      expect(result.status, scenario.name).toBe("available");
      if (result.status !== "available") return;
      expect(result.economics.inputRows, scenario.name).toBe(scenario.spans.length);
      expect(result.economics.inputPayloadBytes, scenario.name)
        .toBe(result.economics.retiredPayloadBytes + result.economics.retainedRawPayloadBytes);
      if (scenario.name === "thin-paying-cohorts") expect(result.economics.netPayloadByteDelta).toBeGreaterThan(0);
      else if (scenario.name === "rare-projects") expect(result.economics.verdict).toBe("no-compaction");
      else expect(result.economics.netPayloadByteDelta, scenario.name).toBeLessThan(0);
    }, scenario.name === "thin-paying-cohorts" ? 30_000 : undefined);
  }
});
