import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildBenchLatencyRollups,
  latencySpanKind
} from "../src/data-lifecycle/compaction.js";
import { createDemoDataset } from "../src/fixtures.js";
import { buildMetricSnapshotBatch } from "../src/metric-snapshots.js";
import type { LatencySpanRecord } from "../src/latency/types.js";
import type { HubDataset } from "../src/types.js";

/**
 * `metric-snapshots.ts` is owned by another lane and keeps its span-kind classifier private, so
 * the contract between the rollup grain and the metric that consumes it is pinned here instead
 * of shared through an import. If these two ever disagree, `bench_latency_spans` gets compacted
 * at a grain that cannot answer the `latency.<spanKind>_ms_p50/p95` question it exists to serve.
 */

const NOW = "2026-08-24T00:00:00.000Z";
const AT = "2026-08-20T10:15:00.000Z";

// Real fixture scope: buildMetricSnapshotBatch resolves the workspace/project out of the
// dataset, so the parity check runs against ids that actually exist rather than invented ones.
const SEED = createDemoDataset();
const WORKSPACE_ID = SEED.workspaces[0]!.id;
const PROJECT_ID = SEED.projects.find((project) => project.workspaceId === WORKSPACE_ID)!.id;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(NOW));
});

afterEach(() => vi.useRealTimers());

function span(overrides: Partial<LatencySpanRecord> = {}): LatencySpanRecord {
  return {
    id: "span_a",
    traceId: "trace_a",
    at: AT,
    workspaceId: WORKSPACE_ID,
    projectId: PROJECT_ID,
    surface: "codex",
    unitKind: "tool",
    unitName: "hub.get_context",
    startOffsetMs: 0,
    durationMs: 100,
    status: "ok",
    sampleRate: 1,
    codeVersion: "parity",
    ...overrides
  };
}

/** One cohort per kind, each above the 16-row cost bar so a rollup is actually emitted. */
function cohortFor(prefix: string, overrides: Partial<LatencySpanRecord>): LatencySpanRecord[] {
  return Array.from({ length: 20 }, (_, index) =>
    span({ id: `${prefix}_${String(index).padStart(2, "0")}`, durationMs: (index + 1) * 10, ...overrides }));
}

const KIND_CASES: Array<[string, Partial<LatencySpanRecord>, string]> = [
  ["tool", { unitKind: "tool", unitName: "hub.invoke_tool" }, "tool"],
  ["hook_by_kind", { unitKind: "hook", unitName: "PreToolUse" }, "hook"],
  ["hook_by_name", { unitKind: "subsystem", unitName: "hook.Stop" }, "hook"],
  ["session_start_hook", { unitKind: "hook", unitName: "hook.SessionStart" }, "session_start"],
  ["session_start_cli", { unitKind: "request", unitName: "cli.session-start" }, "session_start"],
  ["model_routing", { unitKind: "model-routing", unitName: "route.select" }, "model_routing"],
  ["store", { unitKind: "store", unitName: "store.hydrate" }, "store"]
];

function metricSpanKinds(spans: readonly LatencySpanRecord[]): string[] {
  const dataset: HubDataset = { ...createDemoDataset(), benchLatencySpans: [...spans] };
  const batch = buildMetricSnapshotBatch(
    { snapshot: () => dataset },
    { workspaceId: WORKSPACE_ID, projectId: PROJECT_ID },
    { now: NOW, windowDays: 30 }
  );
  return [...new Set(batch.rows
    .filter((row) => row.metricKey.startsWith("latency.") && row.metricKey.endsWith("_ms_p50"))
    .map((row) => String(row.dims?.spanKind)))].sort();
}

describe("bench rollup grain / metric-snapshots parity", () => {
  it.each(KIND_CASES)("classifies %s the same way the latency metric does", (_label, overrides, expected) => {
    const spans = cohortFor("span", overrides);
    expect(latencySpanKind(spans[0]!.unitKind, spans[0]!.unitName)).toBe(expected);
    expect(metricSpanKinds(spans)).toContain(expected);
    expect(buildBenchLatencyRollups(spans, "day").map((rollup) => rollup.spanKind)).toEqual([expected]);
  });

  it("emits exactly one rollup per span kind the metric reports, and no more", () => {
    const spans = KIND_CASES.flatMap(([label, overrides]) => cohortFor(label, overrides));
    const rollupKinds = [...new Set(buildBenchLatencyRollups(spans, "day").map((rollup) => rollup.spanKind))].sort();
    // The metric always reports session_start + hook even with no data, so it is a superset.
    expect(metricSpanKinds(spans)).toEqual(expect.arrayContaining(rollupKinds));
    expect(rollupKinds).toEqual([...new Set(KIND_CASES.map(([, , expected]) => expected))].sort());
  });

  it("does not split a rollup on a dimension the metric never reports", () => {
    // Same span kind, different unitName / tool / experiment: the metric collapses these into
    // one `latency.tool_ms_p50` series, so the rollup must collapse them too.
    const spans = [
      ...cohortFor("a", { unitName: "hub.invoke_tool", metadata: { toolName: "github.push_branch" } }),
      ...cohortFor("b", { unitName: "hub.get_context", metadata: { toolName: "hub.get_context" } }),
      ...cohortFor("c", { unitName: "hub.search", metadata: { experimentId: "retrieval-v3" } })
    ];
    expect(metricSpanKinds(spans)).toContain("tool");
    expect(buildBenchLatencyRollups(spans, "day")).toHaveLength(1);
    expect(buildBenchLatencyRollups(spans, "day")[0]).toMatchObject({ spanKind: "tool", count: 60 });
  });

  it("keeps the rollup percentile aligned with the metric percentile for the same window", () => {
    const spans = cohortFor("p", { unitKind: "tool", unitName: "hub.invoke_tool" });
    const dataset: HubDataset = { ...createDemoDataset(), benchLatencySpans: [...spans] };
    const batch = buildMetricSnapshotBatch(
      { snapshot: () => dataset },
      { workspaceId: WORKSPACE_ID, projectId: PROJECT_ID },
      { now: NOW, windowDays: 30 }
    );
    const metricP50 = batch.rows.find((row) => row.metricKey === "latency.tool_ms_p50")?.value;
    const rollup = buildBenchLatencyRollups(spans, "day")[0]!;
    // Both use nearest-rank on the same duration set, so the rolled-up history reproduces the
    // live metric rather than approximating it.
    expect(rollup.p50Ms).toBe(metricP50);
  });
});
