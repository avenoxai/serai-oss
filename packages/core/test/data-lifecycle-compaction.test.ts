import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";
import { sha256 } from "../src/ids.js";
import { verifySkillForgeAggregateWatermark } from "../src/skill-forge/provenance.js";
import { describe, expect, it } from "vitest";
import {
  BENCH_ERROR_SAMPLE_PER_COHORT,
  BENCH_ROLLUP_METRIC_ROWS_PER_GROUP,
  benchLatencyRollupReconciles,
  benchRollupSemanticSourceHash,
  benchRollupCohortCosts,
  buildBenchLatencyRollups,
  classifyEncryptedPayloadLifecycle,
  embeddingSpaceGenerationId,
  encryptedPayloadSafeEnvelope,
  encryptedPayloadExpiryAt,
  planBenchTelemetryCompaction,
  planEmbeddingGenerationGc,
  planSkillForgeObservationEviction,
  skillForgeClusterCoversObservations,
  stampSkillForgeAggregateProvenance,
  type EmbeddingGeneration
} from "../src/data-lifecycle/compaction.js";
import { createLatencyTracer } from "../src/latency/collector.js";
import { previewBenchTelemetryCompaction } from "../src/data-lifecycle/compaction-economics.js";
import type {
  EncryptedPayload,
  LatencySpanRecord,
  SkillForgeCluster,
  SkillForgeObservation
} from "../src/index.js";

function span(overrides: Partial<LatencySpanRecord> = {}): LatencySpanRecord {
  return {
    id: "span_a",
    traceId: "trace_a",
    at: "2026-07-01T10:15:00.000Z",
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    surface: "codex",
    unitKind: "tool",
    unitName: "hub.get_context",
    startOffsetMs: 0,
    durationMs: 100,
    status: "ok",
    sampleRate: 1,
    codeVersion: "abc123",
    metadata: { toolName: "hub.get_context", experimentId: "retrieval-v2" },
    ...overrides
  };
}

/**
 * A cohort that lives in a single hour owns one hourly plus one daily rollup, i.e. 16
 * append-only `metric_snapshots` rows, so it must retire at least 17 raw rows before a rollup
 * is compaction rather than permanent growth.
 */
const PAYING_COHORT_SIZE = BENCH_ROLLUP_METRIC_ROWS_PER_GROUP * 2 + 1;

function cohort(size: number, overrides: Partial<LatencySpanRecord> = {}): LatencySpanRecord[] {
  return Array.from({ length: size }, (_, index) =>
    span({ id: `span_${String(index).padStart(2, "0")}`, durationMs: (index + 1) * 10, ...overrides }));
}

describe("bench telemetry rollup grain and row cost", () => {
  it("keys rollups to the decision grain, collapsing unitName / tool / experiment cardinality", () => {
    // Same span kind, three different unitName + tool + experiment tuples. The old 8-key grain
    // produced one rollup group per tuple (24 metric rows) while retiring 18 raw rows — the
    // exact "compaction" that grew the database. The coarse grain produces exactly one group.
    const spans = [
      ...cohort(6, { unitName: "hub.get_context", metadata: { toolName: "hub.get_context" } }),
      ...cohort(6, { unitName: "hub.invoke_tool", metadata: { toolName: "hub.invoke_tool" } })
        .map((record, index) => ({ ...record, id: `span_tool_${index}` })),
      ...cohort(6, { unitName: "hub.search", metadata: { experimentId: "retrieval-v3" } })
        .map((record, index) => ({ ...record, id: `span_exp_${index}` }))
    ];

    const hourly = buildBenchLatencyRollups(spans, "hour");
    expect(hourly).toHaveLength(1);
    expect(hourly[0]).toMatchObject({ spanKind: "tool", count: 18, rowCost: 8 });
    expect(hourly[0]).not.toHaveProperty("unitName");
    expect(hourly[0]).not.toHaveProperty("tool");
    expect(hourly[0]).not.toHaveProperty("experiment");
  });

  it("splits only on the dimensions a latency decision is actually made on", () => {
    const spans = [
      ...cohort(18),
      ...cohort(18).map((record, index) => ({ ...record, id: `span_hook_${index}`, unitKind: "hook" as const, unitName: "hook.PreToolUse" })),
      ...cohort(18).map((record, index) => ({ ...record, id: `span_surface_${index}`, surface: "claude-code" as const }))
    ];
    const hourly = buildBenchLatencyRollups(spans, "hour");
    expect(hourly.map((rollup) => `${rollup.surface}/${rollup.spanKind}`).sort())
      .toEqual(["claude-code/tool", "codex/hook", "codex/tool"]);
  });

  it("refuses to emit a rollup for a cohort smaller than the metric rows it would write", () => {
    const belowCost = cohort(PAYING_COHORT_SIZE - 1);
    const atCost = cohort(PAYING_COHORT_SIZE);

    expect(buildBenchLatencyRollups(belowCost, "hour")).toEqual([]);
    expect(buildBenchLatencyRollups(belowCost, "day")).toEqual([]);
    expect(buildBenchLatencyRollups(atCost, "hour")).toHaveLength(1);
    expect(buildBenchLatencyRollups(atCost, "day")).toHaveLength(1);

    expect(benchRollupCohortCosts(belowCost)[0]).toMatchObject({
      spanCount: PAYING_COHORT_SIZE - 1,
      hourBucketCount: 1,
      rollupRowCost: 16,
      retiredRowCount: PAYING_COHORT_SIZE - 1,
      paysForItself: false
    });
    expect(benchRollupCohortCosts(atCost)[0]).toMatchObject({
      rollupRowCost: 16,
      retiredRowCount: PAYING_COHORT_SIZE,
      paysForItself: true
    });
  });

  it("prices every hour a cohort touches, because a per-group bar does not compose", () => {
    // 24 spans spread one per hour: 24 hourly groups + 1 daily group = 200 metric rows to
    // retire 24 raw rows. A naive per-group guard sees 24 groups of one and could still be
    // talked into emitting the daily rollup; the cohort model prices the whole day.
    const spread = Array.from({ length: 24 }, (_, hour) =>
      span({ id: `span_h${String(hour).padStart(2, "0")}`, at: `2026-07-01T${String(hour).padStart(2, "0")}:15:00.000Z` }));
    expect(benchRollupCohortCosts(spread)[0]).toMatchObject({
      hourBucketCount: 24,
      rollupRowCost: 200,
      paysForItself: false
    });
    expect(buildBenchLatencyRollups(spread, "day")).toEqual([]);
  });

  it("returns nothing at all for an empty span set", () => {
    expect(buildBenchLatencyRollups([], "hour")).toEqual([]);
    expect(buildBenchLatencyRollups([], "day")).toEqual([]);
    expect(benchRollupCohortCosts([])).toEqual([]);
    expect(planBenchTelemetryCompaction({ spans: [], rollups: [], cutoff: "2026-07-15T00:00:00.000Z" }))
      .toMatchObject({ rawCandidateIds: [], rollupIds: [], rollupRowCost: 0, netRowDelta: 0, subCostCohorts: 0 });
  });

  it("refuses duplicate source ids rather than pricing the same durable row twice", () => {
    const duplicated = Array.from({ length: PAYING_COHORT_SIZE }, () => span());
    expect(() => planBenchTelemetryCompaction({
      spans: duplicated,
      rollups: [ ...buildBenchLatencyRollups(duplicated, "hour"), ...buildBenchLatencyRollups(duplicated, "day") ],
      cutoff: "2026-07-15T00:00:00.000Z"
    })).toThrow("Bench compaction requires unique source span ids.");
  });

  it("joins coverage by the complete cohort grain without crossing workspaces, projects or hours", () => {
    const spans = Array.from({ length: 4 }, (_, group) =>
      cohort(40, { workspaceId: group < 2 ? "ws_first" : "ws_second", projectId: `project_${group % 2}` })
        .map((record, index) => ({ ...record, id: `group_${group}_${index}`,
          at: `2026-07-01T${index < 20 ? "10" : "11"}:15:00.000Z` })))
      .flat();
    const hourly = buildBenchLatencyRollups(spans, "hour");
    const rollups = [...hourly, ...buildBenchLatencyRollups(spans, "day")];
    const missing = hourly.find((rollup) => rollup.workspaceId === "ws_first" && rollup.projectId === "project_1")!;
    const plan = planBenchTelemetryCompaction({
      spans, rollups: rollups.filter((rollup) => rollup.id !== missing.id), cutoff: "2026-07-15T00:00:00.000Z"
    });
    expect(plan.rawCandidateIds).toHaveLength(120);
    expect(plan.blockedIds).toEqual(spans.filter((record) => record.workspaceId === "ws_first" && record.projectId === "project_1")
      .map((record) => record.id).sort());
    expect(plan.rollupRowCost).toBe(72);
  });

  it("never plans a compaction whose rollup rows outnumber the raw rows it retires", () => {
    const spans = cohort(PAYING_COHORT_SIZE);
    const plan = planBenchTelemetryCompaction({
      spans,
      rollups: [...buildBenchLatencyRollups(spans, "hour"), ...buildBenchLatencyRollups(spans, "day")],
      cutoff: "2026-07-15T00:00:00.000Z"
    });
    expect(plan.rollupRowCost).toBe(16);
    expect(plan.retiredRowCount).toBe(PAYING_COHORT_SIZE);
    expect(plan.netRowDelta).toBeLessThan(0);
    expect(plan.refusedForNetRowIncrease).toBeUndefined();
  });

  it("keeps a bounded raw error sample instead of deleting every failure it summarised", () => {
    const spans = [
      ...cohort(PAYING_COHORT_SIZE + BENCH_ERROR_SAMPLE_PER_COHORT + 2),
      ...Array.from({ length: BENCH_ERROR_SAMPLE_PER_COHORT + 2 }, (_, index) =>
        span({
          id: `span_err_${index}`,
          status: "error",
          at: `2026-07-01T10:${String(30 + index).padStart(2, "0")}:00.000Z`
        }))
    ];
    const plan = planBenchTelemetryCompaction({
      spans,
      rollups: [...buildBenchLatencyRollups(spans, "hour"), ...buildBenchLatencyRollups(spans, "day")],
      cutoff: "2026-07-15T00:00:00.000Z"
    });
    // The five most recent errors survive as raw evidence; the two oldest compact away.
    expect(plan.errorSampleIds).toEqual(["span_err_2", "span_err_3", "span_err_4", "span_err_5", "span_err_6"]);
    expect(plan.rawCandidateIds).toEqual(expect.arrayContaining(["span_err_0", "span_err_1"]));
    for (const id of plan.errorSampleIds) {
      expect(plan.rawCandidateIds).not.toContain(id);
      expect(plan.blockedIds).not.toContain(id);
    }
    // The rollup still counts every error, sample or not, so the error rate stays honest.
    const hourly = buildBenchLatencyRollups(spans, "hour");
    expect(hourly[0]!.errorCount).toBe(BENCH_ERROR_SAMPLE_PER_COHORT + 2);
  });

  it("selects newest error samples by absolute instant across offsets and input permutations", () => {
    const errors = [
      span({ id: "span_err_1", status: "error", at: "2026-07-01T23:00:00.000001+13:00" }),
      span({ id: "span_err_2", status: "error", at: "2026-06-30T23:00:00.000002-11:00" }),
      span({ id: "span_err_3", status: "error", at: "2026-07-01T12:00:00.000003+02:00" }),
      span({ id: "span_err_4", status: "error", at: "2026-07-01T05:00:00.000004-05:00" }),
      span({ id: "span_err_5", status: "error", at: "2026-07-01T20:00:00.000005+10:00" }),
      span({ id: "span_err_6", status: "error", at: "2026-07-01T10:00:00.000006Z" }),
      span({ id: "span_err_7", status: "error", at: "2026-07-01T05:00:00.000007-05:00" })
    ];
    const spans = [...cohort(25), ...errors];
    const expectedErrorSampleIds = [
      "span_err_3",
      "span_err_4",
      "span_err_5",
      "span_err_6",
      "span_err_7"
    ];
    const permutations = [
      spans,
      [...spans].reverse(),
      [
        ...spans.filter((_, index) => index % 2 === 0),
        ...spans.filter((_, index) => index % 2 === 1)
      ]
    ];

    for (const permuted of permutations) {
      const plan = planBenchTelemetryCompaction({
        spans: permuted,
        rollups: [
          ...buildBenchLatencyRollups(permuted, "hour"),
          ...buildBenchLatencyRollups(permuted, "day")
        ],
        cutoff: "2026-07-15T00:00:00.000Z"
      });

      expect(plan.errorSampleIds).toEqual(expectedErrorSampleIds);
      expect(plan.retiredRowCount).toBe(27);
      expect(plan.rawCandidateIds).toHaveLength(27);
      expect(plan.rawCandidateIds).toEqual(expect.arrayContaining(["span_err_1", "span_err_2"]));
      for (const id of expectedErrorSampleIds) expect(plan.rawCandidateIds).not.toContain(id);
    }
  });

  it("breaks equal PostgreSQL instant ties by ID ascending", () => {
    const aliases = [
      "2026-07-01T10:00:00.123456Z",
      "2026-07-01T12:00:00.123456+02:00",
      "2026-06-30T23:00:00.123456-11:00",
      "2026-07-01T10:00:00.123456+00:00",
      "2026-07-01T10:00:00.123456-00:00",
      "2026-07-01T05:00:00.123456-05:00",
      "2026-07-01T23:00:00.123456+13:00"
    ];
    const errors = aliases.map((at, index) =>
      span({ id: `span_err_${index + 1}`, status: "error", at }));
    const spans = [...cohort(25), ...errors];
    const plan = planBenchTelemetryCompaction({
      spans: [...spans].reverse(),
      rollups: [
        ...buildBenchLatencyRollups(spans, "hour"),
        ...buildBenchLatencyRollups(spans, "day")
      ],
      cutoff: "2026-07-15T00:00:00.000Z"
    });

    expect(plan.errorSampleIds).toEqual([
      "span_err_1",
      "span_err_2",
      "span_err_3",
      "span_err_4",
      "span_err_5"
    ]);
    expect(plan.rawCandidateIds).toEqual(expect.arrayContaining(["span_err_6", "span_err_7"]));
    expect(plan.retiredRowCount).toBe(27);
  });

  it.each([
    "2026-07-01T10:00:00",
    "2026-02-29T10:00:00Z",
    "2026-07-01T10:00:00.1234567Z",
    "2026-07-01T10:00:00Z trailing"
  ])("rejects a directly constructed span before costing or deletion planning: %s", (at) => {
    const spans = cohort(PAYING_COHORT_SIZE).map((record, index) =>
      index === 4 ? { ...record, at } : record);
    expect(() => benchRollupCohortCosts(spans)).toThrow(/^Latency timestamp must match /u);
    expect(() => planBenchTelemetryCompaction({
      spans,
      rollups: [],
      cutoff: "2026-07-15T00:00:00.000Z"
    })).toThrow(/^Latency timestamp must match /u);
  });

  it("reports sub-cost cohorts instead of silently leaving rows uncovered", () => {
    const paying = cohort(PAYING_COHORT_SIZE);
    const tooSmall = cohort(3).map((record, index) => ({
      ...record,
      id: `span_small_${index}`,
      surface: "claude-code" as const
    }));
    const spans = [...paying, ...tooSmall];
    const plan = planBenchTelemetryCompaction({
      spans,
      rollups: [...buildBenchLatencyRollups(spans, "hour"), ...buildBenchLatencyRollups(spans, "day")],
      cutoff: "2026-07-15T00:00:00.000Z"
    });
    expect(plan.subCostCohorts).toBe(1);
    expect(plan.subCostSpanIds).toEqual(["span_small_0", "span_small_1", "span_small_2"]);
    expect(plan.blockedIds).toEqual(["span_small_0", "span_small_1", "span_small_2"]);
    expect(plan.rawCandidateIds).toEqual(paying.map((record) => record.id).sort());
  });
});

describe("bench telemetry rollup coverage", () => {
  it("hashes canonical semantic content independently of input order", () => {
    const spans = cohort(PAYING_COHORT_SIZE);
    const forward = benchRollupSemanticSourceHash(spans);
    const reversed = benchRollupSemanticSourceHash([...spans].reverse());
    const shuffled = benchRollupSemanticSourceHash([
      ...spans.filter((_, index) => index % 2 === 0),
      ...spans.filter((_, index) => index % 2 === 1)
    ]);

    expect(forward).toMatch(/^[a-f0-9]{64}$/);
    expect(reversed).toBe(forward);
    expect(shuffled).toBe(forward);
    expect(benchRollupSemanticSourceHash([span()])).toBe(
      "165525a73426b3a15a45ce874642998fd7b3c9846d1cd36afac1d3c9ee30ecc1"
    );
  });

  it("changes the semantic hash for every grouping or metric input mutation", () => {
    const original = span();
    const originalHash = benchRollupSemanticSourceHash([original]);
    const mutations: Array<[string, LatencySpanRecord]> = [
      ["id", { ...original, id: "span_b" }],
      ["timestamp", { ...original, at: "2026-07-01T10:15:00.001Z" }],
      ["workspace", { ...original, workspaceId: "ws_other" }],
      ["project", { ...original, projectId: "proj_other" }],
      ["surface", { ...original, surface: "claude-code" }],
      ["unit kind", { ...original, unitKind: "hook" }],
      ["unit name", { ...original, unitName: "hook.SessionStart" }],
      ["duration", { ...original, durationMs: 100.5 }],
      ["status", { ...original, status: "error" }],
      ["sample rate", { ...original, sampleRate: 0.5 }]
    ];

    for (const [field, mutated] of mutations) {
      expect(benchRollupSemanticSourceHash([mutated]), field).not.toBe(originalHash);
    }
  });

  it("normalizes UTC milliseconds while framing delimiters, Unicode, and signed zero exactly", () => {
    const instant = span({ at: "2026-07-01T12:15:00+02:00" });
    const normalized = span({ at: "2026-07-01T10:15:00.000Z" });
    expect(benchRollupSemanticSourceHash([instant])).toBe(
      benchRollupSemanticSourceHash([normalized])
    );

    const delimiterLeft = span({
      surface: "codex|alpha" as LatencySpanRecord["surface"],
      unitKind: "beta" as LatencySpanRecord["unitKind"],
      unitName: "ölçüm:🚀"
    });
    const delimiterRight = span({
      surface: "codex" as LatencySpanRecord["surface"],
      unitKind: "alpha|beta" as LatencySpanRecord["unitKind"],
      unitName: "ölçüm:🚀"
    });
    expect(benchRollupSemanticSourceHash([delimiterLeft])).not.toBe(
      benchRollupSemanticSourceHash([delimiterRight])
    );

    expect(benchRollupSemanticSourceHash([span({ durationMs: 0 })])).not.toBe(
      benchRollupSemanticSourceHash([span({ durationMs: -0 })])
    );
    expect(benchRollupSemanticSourceHash([span({ sampleRate: 0 })])).not.toBe(
      benchRollupSemanticSourceHash([span({ sampleRate: -0 })])
    );
  });

  it("preserves UTC-millisecond hash truncation on both sides of the Unix epoch", () => {
    const positiveLow = span({ at: "1970-01-01T00:00:00.000001Z" });
    const positiveHigh = span({ at: "1970-01-01T00:00:00.000999Z" });
    const negativeLow = span({ at: "1969-12-31T23:59:59.999001Z" });
    const negativeHigh = span({ at: "1969-12-31T23:59:59.999999Z" });

    expect(benchRollupSemanticSourceHash([positiveLow]))
      .toBe(benchRollupSemanticSourceHash([positiveHigh]));
    expect(benchRollupSemanticSourceHash([negativeLow]))
      .toBe(benchRollupSemanticSourceHash([negativeHigh]));
    expect(benchRollupSemanticSourceHash([negativeHigh]))
      .not.toBe(benchRollupSemanticSourceHash([positiveLow]));
  });

  it.each([
    ["NaN duration", { durationMs: Number.NaN }],
    ["positive-infinite duration", { durationMs: Number.POSITIVE_INFINITY }],
    ["negative-infinite duration", { durationMs: Number.NEGATIVE_INFINITY }],
    ["NaN sample rate", { sampleRate: Number.NaN }],
    ["positive-infinite sample rate", { sampleRate: Number.POSITIVE_INFINITY }],
    ["negative-infinite sample rate", { sampleRate: Number.NEGATIVE_INFINITY }]
  ] as const)("blocks the whole mixed cohort for a %s", (_label, invalid) => {
    const spans = cohort(PAYING_COHORT_SIZE).map((record, index) =>
      index === 3 ? { ...record, ...invalid } : record);
    const expectedIds = spans.map((record) => record.id).sort();
    const costs = benchRollupCohortCosts(spans);

    expect(costs).toHaveLength(1);
    expect(costs[0]).toMatchObject({
      paysForItself: false,
      invalidMetricInputIds: [spans[3]!.id]
    });
    expect(buildBenchLatencyRollups(spans, "hour")).toEqual([]);
    expect(buildBenchLatencyRollups(spans, "day")).toEqual([]);
    expect(planBenchTelemetryCompaction({
      spans,
      rollups: [],
      cutoff: "2026-07-15T00:00:00.000Z"
    })).toMatchObject({
      rawCandidateIds: [],
      blockedIds: expectedIds,
      rollupIds: [],
      errorSampleIds: [],
      subCostCohorts: 0,
      subCostSpanIds: [],
      invalidCohorts: 1,
      invalidSpanIds: expectedIds
    });
  });

  it.each([Number.MIN_VALUE, 1e-308])("retains captured evidence when sample rate %s overflows volume", (sampleRate) => {
    let nextId = 0;
    const spans = Array.from({ length: PAYING_COHORT_SIZE }, () => {
      const tracer = createLatencyTracer({
        workspaceId: "ws_demo", unitKind: "tool", unitName: "hub.get_context",
        sampleRate, random: () => 0, idFactory: () => `captured_${nextId++}`,
        clock: { now: () => 0, isoNow: () => "2026-07-01T10:15:00.000Z" }
      });
      expect(tracer).toBeDefined();
      return tracer!.drain()[0]!;
    });
    expect(spans.every((record) => record.sampleRate === sampleRate)).toBe(true);
    const ids = spans.map((record) => record.id).sort();
    expect(benchRollupCohortCosts(spans)[0]).toMatchObject({
      paysForItself: false, invalidMetricInputIds: ids
    });
    expect(buildBenchLatencyRollups(spans, "hour")).toEqual([]);
    expect(buildBenchLatencyRollups(spans, "day")).toEqual([]);
    const preview = previewBenchTelemetryCompaction({ spans, cutoff: "2026-07-15T00:00:00.000Z" });
    expect(preview.status).toBe("available");
    if (preview.status !== "available") return;
    expect(preview.plan).toMatchObject({
      rawCandidateIds: [], blockedIds: ids, rollupIds: [], invalidCohorts: 1,
      invalidSpanIds: ids, subCostCohorts: 0
    });
    expect(preview.economics).toMatchObject({
      inputRows: PAYING_COHORT_SIZE, retainedRawRows: PAYING_COHORT_SIZE,
      retiredRows: 0, rollupRows: 0, verdict: "no-compaction"
    });
    expect(preview.economics.retainedRawPayloadBytes).toBe(preview.economics.inputPayloadBytes);
    expect(benchRollupCohortCosts([...spans].reverse())).toEqual(benchRollupCohortCosts(spans));
  });

  it("keeps representable large volumes and healthy cohorts while isolating reciprocal overflow", () => {
    const healthy = cohort(PAYING_COHORT_SIZE, { sampleRate: 1e-306 });
    const invalid = cohort(PAYING_COHORT_SIZE, { surface: "claude-code" })
      .map((record, index) => ({ ...record, id: `invalid_${index}`,
        sampleRate: index === 0 ? Number.MIN_VALUE : 1 }));
    const spans = [...healthy, ...invalid];
    const costs = benchRollupCohortCosts(spans);
    expect(costs.find((cost) => cost.surface === "claude-code")?.invalidMetricInputIds)
      .toEqual(["invalid_0"]);
    const hourly = buildBenchLatencyRollups(spans, "hour");
    const daily = buildBenchLatencyRollups(spans, "day");
    expect(hourly).toHaveLength(1);
    expect(daily).toHaveLength(1);
    expect(hourly[0]!.estimatedVolume).toBeGreaterThan(1e307);
    expect(Number.isFinite(hourly[0]!.estimatedVolume)).toBe(true);
    const plan = planBenchTelemetryCompaction({ spans, rollups: [...hourly, ...daily],
      cutoff: "2026-07-15T00:00:00.000Z" });
    expect(plan.rawCandidateIds).toEqual(healthy.map((record) => record.id).sort());
    expect(plan.invalidSpanIds).toEqual(invalid.map((record) => record.id).sort());
    expect(plan.blockedIds).toEqual(plan.invalidSpanIds);
    expect(plan.invalidCohorts).toBe(1);
  });

  it("refuses both resolutions when finite hourly volumes overflow the daily cohort", () => {
    const spans = Array.from({ length: 40 }, (_, index) => span({
      id: `split_${String(index).padStart(2, "0")}`,
      at: index < 20 ? "2026-07-01T10:15:00.000Z" : "2026-07-01T11:15:00.000Z",
      sampleRate: 2e-307
    }));
    // Each independently complete hourly group has a representable volume near 1e308.
    for (const hour of [spans.slice(0, 20), spans.slice(20)]) {
      const rollups = buildBenchLatencyRollups(hour, "hour");
      expect(rollups).toHaveLength(1);
      expect(Number.isFinite(rollups[0]!.estimatedVolume)).toBe(true);
    }
    const ids = spans.map((record) => record.id).sort();
    expect(benchRollupCohortCosts(spans)[0]).toMatchObject({
      hourBucketCount: 2, paysForItself: false, invalidMetricInputIds: ids
    });
    expect(buildBenchLatencyRollups(spans, "hour")).toEqual([]);
    expect(buildBenchLatencyRollups(spans, "day")).toEqual([]);
    expect(planBenchTelemetryCompaction({ spans, rollups: [],
      cutoff: "2026-07-15T00:00:00.000Z" })).toMatchObject({
      rawCandidateIds: [], blockedIds: ids, invalidSpanIds: ids, invalidCohorts: 1,
      rollupIds: [], retiredRowCount: 0
    });
  });

  it("orders estimated-volume accumulation before decimal-half rounding", () => {
    const sampleRateForOnePointZeroZeroZeroZeroFive = 1 / 1.00005;
    const spans = Array.from({ length: 4_096 }, (_, index) => span({
      id: `span_${String(index).padStart(5, "0")}`,
      sampleRate: index === 4_095 ? sampleRateForOnePointZeroZeroZeroZeroFive : 1
    }));
    const forward = buildBenchLatencyRollups(spans, "hour");
    const reversed = buildBenchLatencyRollups([...spans].reverse(), "hour");

    expect(forward).toHaveLength(1);
    expect(forward[0]?.estimatedVolume).toBe(4_096);
    expect(reversed).toEqual(forward);
  });

  it("builds hourly/daily percentiles and reconciles exact source intervals", () => {
    const spans = [
      ...cohort(PAYING_COHORT_SIZE),
      span({ id: "span_b", at: "2026-07-01T10:45:00.000Z", durationMs: 300, status: "error", sampleRate: 0.5 })
    ];
    const hourly = buildBenchLatencyRollups(spans, "hour");
    const daily = buildBenchLatencyRollups(spans, "day");
    expect(hourly).toHaveLength(1);
    expect(hourly[0]).toMatchObject({
      count: PAYING_COHORT_SIZE + 1,
      errorCount: 1,
      errorRate: Number((1 / (PAYING_COHORT_SIZE + 1)).toFixed(4)),
      p50Ms: 90,
      p95Ms: 300,
      p99Ms: 300
    });
    // 17 spans at sampleRate 1 plus one at 0.5 => 17 + 2 observed-equivalent requests.
    expect(hourly[0]!.estimatedVolume).toBe(PAYING_COHORT_SIZE + 2);
    expect(benchLatencyRollupReconciles(hourly[0]!, spans)).toBe(true);
    expect(benchLatencyRollupReconciles({ ...hourly[0]!, count: 99 }, spans)).toBe(false);

    const plan = planBenchTelemetryCompaction({
      spans,
      rollups: [...hourly, ...daily],
      cutoff: "2026-07-15T00:00:00.000Z"
    });
    // `span_b` is the cohort's only error, so it is retained as the bounded raw error sample.
    expect(plan.errorSampleIds).toEqual(["span_b"]);
    expect(plan.rawCandidateIds).toEqual(cohort(PAYING_COHORT_SIZE).map((record) => record.id).sort());
    expect(plan.blockedIds).toEqual([]);
  });

  it("pins release evidence and blocks raw deletion when either rollup resolution is missing", () => {
    const regular = span();
    const pinned = span({ id: "span_release", metadata: { releaseEvidence: true } });
    const hourly = buildBenchLatencyRollups([regular, pinned], "hour");
    const plan = planBenchTelemetryCompaction({
      spans: [regular, pinned],
      rollups: hourly,
      cutoff: "2026-07-15T00:00:00.000Z"
    });
    expect(plan.pinnedIds).toEqual(["span_release"]);
    expect(plan.blockedIds).toEqual(["span_a"]);
    expect(plan.rawCandidateIds).toEqual([]);
  });

  it("rejects self-consistent rollups that omit eligible bucket rows or mix pinned evidence", () => {
    const first = span();
    const second = span({ id: "span_b", at: "2026-07-01T10:45:00.000Z" });
    const pinned = span({
      id: "span_release",
      metadata: { ...first.metadata, releaseEvidence: true }
    });
    const partialRollups = [
      ...buildBenchLatencyRollups([first], "hour"),
      ...buildBenchLatencyRollups([first], "day")
    ];
    const mixedRollups = [
      ...buildBenchLatencyRollups([first, second, pinned], "hour"),
      ...buildBenchLatencyRollups([first, second, pinned], "day")
    ];

    expect(planBenchTelemetryCompaction({
      spans: [first, second],
      rollups: partialRollups,
      cutoff: "2026-07-15T00:00:00.000Z"
    })).toMatchObject({
      rawCandidateIds: [],
      blockedIds: ["span_a", "span_b"]
    });
    expect(planBenchTelemetryCompaction({
      spans: [first, second, pinned],
      rollups: mixedRollups,
      cutoff: "2026-07-15T00:00:00.000Z"
    })).toMatchObject({
      rawCandidateIds: [],
      pinnedIds: ["span_release"],
      blockedIds: ["span_a", "span_b"]
    });
  });

  it.each(["not-a-timestamp", "2026-07-15T00:00:00"])(
    "rejects malformed or timezone-less frozen cutoff %s before planning any candidate",
    (cutoff) => {
    expect(() => planBenchTelemetryCompaction({
      spans: [span()],
      rollups: [],
      cutoff
    })).toThrow(/^Bench compaction cutoff must be an ISO timestamp\.$/);
    }
  );
});

function observation(id: string, createdAt: string): SkillForgeObservation {
  return {
    id,
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    actorId: "agent_codex",
    surface: "codex",
    eventName: "Stop",
    workflowFingerprint: "workflow",
    summary: `observation ${id}`,
    signalKinds: ["receipt-threshold"],
    sourceReceiptIds: [],
    createdAt
  };
}

function observationCluster(observations: readonly SkillForgeObservation[]): SkillForgeCluster {
  return {
    id: "cluster_a",
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    workflowFingerprint: "workflow",
    observationIds: observations.map((item) => item.id),
    observationCount: observations.length,
    sessionCount: 2,
    actorIds: ["agent_codex"],
    signalKinds: ["receipt-threshold"],
    recommendedAction: "create-umbrella-skill",
    confidence: 0.8,
    createdAt: "2026-07-01T00:00:00.000Z",
    updatedAt: "2026-07-01T00:00:00.000Z"
  };
}

describe("Skill Forge aggregate provenance", () => {
  it("requires an exact watermark before old observation vectors become evictable", () => {
    const observations = [
      observation("obs_a", "2026-06-01T00:00:00.000Z"),
      observation("obs_b", "2026-06-02T00:00:00.000Z")
    ];
    const base = observationCluster(observations);
    const cluster = stampSkillForgeAggregateProvenance(base, observations);
    expect(skillForgeClusterCoversObservations(cluster, observations)).toBe(true);
    expect(planSkillForgeObservationEviction({
      observations,
      clusters: [cluster],
      cutoff: "2026-07-01T00:00:00.000Z"
    })).toMatchObject({ candidateIds: ["obs_a", "obs_b"], blockedIds: [] });
    expect(planSkillForgeObservationEviction({
      observations,
      clusters: [{ ...cluster, metadata: {} }],
      cutoff: "2026-07-01T00:00:00.000Z"
    })).toMatchObject({ candidateIds: [], blockedIds: ["obs_a", "obs_b"] });
  });

  it.each([
    ["equivalent UTC spellings", "2026-06-01T00:00:00.000Z", "2026-06-01T00:00:00+00:00", "obs_b", "obs_a"],
    ["equivalent offset spellings", "2026-06-01T00:00:00.000Z", "2026-06-01T01:00:00+01:00", "obs_a", "obs_b"],
    ["distinct offset instants", "2026-06-01T00:00:00.000Z", "2026-06-01T01:00:00+02:00", "obs_b", "obs_a"],
    ["submillisecond instants", "2026-06-01T00:00:00.000500Z", "2026-06-01T00:00:00.000400Z", "obs_b", "obs_a"],
    ["nanosecond instants", "2026-06-01T00:00:00.000000005Z", "2026-06-01T00:00:00.000000004Z", "obs_b", "obs_a"],
    ["identical timestamps", "2026-06-01T00:00:00.000Z", "2026-06-01T00:00:00.000Z", "obs_a", "obs_b"]
  ] as const)("preserves stamped coverage and eviction across permutations of %s", (_label, firstAt, secondAt, firstId, lastId) => {
    const observations = [observation("obs_a", firstAt), observation("obs_b", secondAt)];
    const permutations = [observations, [...observations].reverse()];
    for (const input of permutations) {
      const cluster = stampSkillForgeAggregateProvenance(observationCluster(input), input);
      const watermark = cluster.metadata!.aggregateWatermark;
      // Literal hashes pin v2 domain separation, including raw timestamp tie-breaking.
      expect(watermark).toMatchObject({
        firstObservationId: firstId,
        throughObservationId: lastId,
        observationCount: 2,
        observationHash: firstId === "obs_b"
          ? "8dce6dbbcbd91cd9e6816324c0cbda266bc8c6b4e0d29ec7bb0c6bb661fb4fc8"
          : "cb4fc926e36a62b13d6ccbb14f3f3df9d24610e373c0b697add2fa1c44a56820"
      });
      for (const supplied of permutations) {
        const originalIds = supplied.map((item) => item.id);
        expect(skillForgeClusterCoversObservations(cluster, supplied)).toBe(true);
        expect(planSkillForgeObservationEviction({
          observations: supplied,
          clusters: [cluster],
          cutoff: "2026-07-01T00:00:00.000Z"
        })).toMatchObject({ candidateIds: ["obs_a", "obs_b"], blockedIds: [] });
        expect(supplied.map((item) => item.id)).toEqual(originalIds);
      }
    }
  });

  it("verifies fixed legacy hashes without rewriting persisted metadata", () => {
    const observations = [observation("obs_a", "2026-06-01T00:00:00.000Z"), observation("obs_b", "2026-06-01T00:00:00+00:00")];
    const legacy = {
      firstAt: observations[1]!.createdAt, throughAt: observations[0]!.createdAt,
      firstObservationId: "obs_b", throughObservationId: "obs_a", observationCount: 2,
      observationHash: "683f9ecc3c00f66d5f817adb9d53ef4d41b1b5648f6b44e4d0f66cf5ae21fe30"
    };
    const cluster = { ...observationCluster(observations), metadata: { aggregateWatermark: legacy } };
    const before = JSON.stringify(cluster);
    expect(skillForgeClusterCoversObservations(cluster, observations)).toBe(true);
    expect(JSON.stringify(cluster)).toBe(before);
    for (const schemaVersion of ["future", "", null, undefined]) {
      expect(verifySkillForgeAggregateWatermark({ ...legacy, schemaVersion }, observations)).toBe(false);
    }
  });

  it("writes identical v2 hashes across locales and recognizes only exact legacy candidates", () => {
    // Transpile the actual dependency-light modules, then run ordinary Node. No tsx IPC,
    // crypto mocks, or copied implementation: locale is chosen when each process starts.
    const directory = mkdtempSync(join(tmpdir(), "serai-watermark-locales-"));
    try {
      mkdirSync(join(directory, "skill-forge"));
      writeFileSync(join(directory, "package.json"), JSON.stringify({ type: "module" }));
      for (const name of ["ids", "iso-instant", "skill-forge/provenance"]) {
        const source = readFileSync(new URL(`../src/${name}.ts`, import.meta.url), "utf8");
        writeFileSync(join(directory, `${name}.js`), ts.transpileModule(source, {
          compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 }
        }).outputText);
      }
      const observations = ["obs_z", "obs_ä", "obs_a"].map((id) => observation(id, "2026-06-01T00:00:00Z"));
      const legacy = {
        firstAt: observations[0]!.createdAt, throughAt: observations[0]!.createdAt,
        firstObservationId: "obs_a", throughObservationId: "obs_z", observationCount: 3,
        observationHash: "6b38924cbd34094515bd79855ac791628d43be2269e6b6ec897c693756d3e6f8"
      };
      const script = `
        import { skillForgeAggregateWatermark, verifySkillForgeAggregateWatermark } from ${JSON.stringify(pathToFileURL(join(directory, "skill-forge/provenance.js")).href)};
        const observations = ${JSON.stringify(observations)};
        const watermark = skillForgeAggregateWatermark(observations);
        const legacy = ${JSON.stringify(legacy)};
        console.log(JSON.stringify({ locale: Intl.DateTimeFormat().resolvedOptions().locale, watermark,
          v2Valid: verifySkillForgeAggregateWatermark(watermark, [...observations].reverse()),
          legacyValid: verifySkillForgeAggregateWatermark(legacy, observations),
          tamperedValid: verifySkillForgeAggregateWatermark({...legacy, observationHash: "tampered"}, observations)
        }));`;
      const results = ["en_US.UTF-8", "da_DK.UTF-8"].map((locale) => JSON.parse(execFileSync(process.execPath,
        ["--input-type=module", "-e", script], { encoding: "utf8", env: { ...process.env, LANG: locale, LC_ALL: locale } })));
      expect(results.map((item) => item.locale)).toEqual(["en-US", "da-DK"]);
      expect(results[0].watermark).toEqual(results[1].watermark);
      for (const result of results) {
        expect(result).toMatchObject({ v2Valid: true, legacyValid: true, tamperedValid: false });
        expect(result.watermark).toMatchObject({ schemaVersion: "serai.skill-forge-aggregate-watermark.v2", firstObservationId: "obs_a", throughObservationId: "obs_ä" });
        // Even an old reader whose order accidentally equals v2 must fail closed.
        for (const ids of [["obs_a", "obs_z", "obs_ä"], ["obs_a", "obs_ä", "obs_z"]]) {
          expect(result.watermark.observationHash).not.toBe(sha256(ids));
        }
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("keeps incomplete and tampered provenance blocked", () => {
    const observations = [
      observation("obs_a", "2026-06-01T00:00:00.000Z"),
      observation("obs_b", "2026-06-01T00:00:00+00:00")
    ];
    const cluster = stampSkillForgeAggregateProvenance(observationCluster(observations), observations);
    for (const metadata of [
      {},
      { ...cluster.metadata, aggregateWatermark: { ...cluster.metadata!.aggregateWatermark as object, schemaVersion: "future" } },
      { ...cluster.metadata, aggregateWatermark: { ...cluster.metadata!.aggregateWatermark as object, firstObservationId: "tampered" } },
      { ...cluster.metadata, aggregateWatermark: { ...cluster.metadata!.aggregateWatermark as object, firstAt: "tampered" } },
      { ...cluster.metadata, aggregateWatermark: { ...cluster.metadata!.aggregateWatermark as object, throughAt: "tampered" } },
      { ...cluster.metadata, aggregateWatermark: { ...cluster.metadata!.aggregateWatermark as object, observationCount: 1 } },
      { ...cluster.metadata, aggregateWatermark: { ...cluster.metadata!.aggregateWatermark as object, observationHash: "tampered" } }
    ]) {
      const tampered = { ...cluster, metadata };
      expect(skillForgeClusterCoversObservations(tampered, observations)).toBe(false);
      expect(planSkillForgeObservationEviction({ observations, clusters: [tampered], cutoff: "2026-07-01T00:00:00.000Z" }))
        .toMatchObject({ candidateIds: [], blockedIds: ["obs_a", "obs_b"] });
    }
    expect(skillForgeClusterCoversObservations({ ...cluster, observationIds: ["obs_a", "obs_a"] }, observations)).toBe(false);
    expect(skillForgeClusterCoversObservations(cluster, [observations[0]!, observations[0]!])).toBe(false);
    expect(skillForgeClusterCoversObservations(cluster, observations.slice(0, 1))).toBe(false);
    expect(skillForgeClusterCoversObservations(cluster, [observations[0]!, observation("obs_c", observations[1]!.createdAt)])).toBe(false);
  });
});

describe("embedding generation ownership", () => {
  it("retains current plus one rollback and deletes only verified older generations", () => {
    const generation = (number: number, overrides: Partial<EmbeddingGeneration> = {}): EmbeddingGeneration => ({
      id: `gen_${number}`,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      sourceKind: "docs",
      provider: "gemini",
      model: "gemini-embedding-001",
      dimensions: 768,
      inputVersion: "v1",
      generation: number,
      status: number === 4 ? "current" : number === 3 ? "rollback" : "superseded",
      sourceHashes: [`hash_${number}`],
      vectorCount: 1,
      coverageVerified: true,
      rebuildVerified: true,
      createdAt: `2026-07-0${number}T00:00:00.000Z`,
      ...overrides
    });
    const result = planEmbeddingGenerationGc([
      generation(1),
      generation(2, { rebuildVerified: false }),
      generation(3),
      generation(4)
    ]);
    expect(result.retainIds).toEqual(["gen_3", "gen_4"]);
    expect(result.candidateIds).toEqual(["gen_1"]);
    expect(result.blockedIds).toEqual(["gen_2"]);
    expect(embeddingSpaceGenerationId({
      provider: "gemini",
      model: "gemini-embedding-001",
      dimensions: 768,
      inputVersion: "v1"
    })).toBe(embeddingSpaceGenerationId({
      provider: "gemini",
      model: "gemini-embedding-001",
      dimensions: 768,
      inputVersion: "v1"
    }));
  });
});

describe("encrypted payload lifecycle classification", () => {
  it.each([
    ["workspace-secret", "secret", undefined],
    ["resumable-tool-invocation", "internal", "2026-05-08T00:00:00.000Z"],
    ["provider-response", "secret", "2026-05-08T00:00:00.000Z"],
    ["context-excerpt", "sensitive", "2026-05-08T00:00:00.000Z"],
    ["context-excerpt", "internal", "2026-05-31T00:00:00.000Z"]
  ] as const)("preserves %s/%s expiry through the legacy export", (resourceType, sensitivity, expiry) => {
    expect(encryptedPayloadExpiryAt({ resourceType, sensitivity, createdAt: "2026-05-01T00:00:00.000Z" })).toBe(expiry);
  });

  it("rejects malformed creation timestamps before classifying expiry", () => {
    expect(() => encryptedPayloadExpiryAt({ resourceType: "workspace-secret", sensitivity: "secret", createdAt: "malformed" }))
      .toThrow("Encrypted payload createdAt must be an ISO timestamp.");
  });

  it("retains credential source truth while bounding raw sensitive payloads", () => {
    expect(classifyEncryptedPayloadLifecycle("workspace-secret", "secret").expiresAfterDays).toBeNull();
    expect(classifyEncryptedPayloadLifecycle("provider-response", "secret").expiresAfterDays).toBe(7);
    expect(classifyEncryptedPayloadLifecycle("context-excerpt", "internal").expiresAfterDays).toBe(30);
  });

  it("returns a safe envelope without ciphertext, nonce, auth tag, or AAD", () => {
    const payload: EncryptedPayload = {
      id: "payload_a",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      resourceType: "provider-response",
      sensitivity: "secret",
      keyId: "key_a",
      algorithm: "aes-256-gcm",
      nonce: "nonce",
      ciphertext: "ciphertext",
      authTag: "tag",
      aad: { secret: "must-not-survive" },
      contentHash: "hash",
      createdAt: "2026-07-01T00:00:00.000Z",
      expiresAt: "2026-07-08T00:00:00.000Z"
    };
    const envelope = encryptedPayloadSafeEnvelope(payload);
    expect(envelope).toMatchObject({ payloadId: "payload_a", contentHash: "hash" });
    expect(envelope).not.toHaveProperty("ciphertext");
    expect(envelope).not.toHaveProperty("nonce");
    expect(envelope).not.toHaveProperty("authTag");
    expect(envelope).not.toHaveProperty("aad");
  });
});
