import type { LatencySpanRecord } from "../../src/latency/types.js";

export const COMPACTION_ECONOMICS_CUTOFF = "2026-08-01T00:00:00.000Z";

function fixtureId(sequence: number, prefix = "40000000"): string {
  return `${prefix}-0000-4000-8000-${String(sequence).padStart(12, "0")}`;
}

export function compactionEconomicsSpan(sequence: number, overrides: Partial<LatencySpanRecord> = {}): LatencySpanRecord {
  return {
    id: fixtureId(sequence),
    traceId: fixtureId(sequence, "30000000"),
    at: "2026-07-01T10:15:00.000Z",
    workspaceId: fixtureId(1, "10000000"),
    projectId: fixtureId(1, "20000000"),
    surface: "codex",
    unitKind: "tool",
    unitName: "hub.search",
    startOffsetMs: 0,
    durationMs: 10,
    status: "ok",
    sampleRate: 1,
    codeVersion: "fixture-v1",
    metadata: {},
    ...overrides
  };
}

export function highCardinalityCompactionFixture(cohorts = 1_000): LatencySpanRecord[] {
  return Array.from({ length: cohorts * 17 }, (_, index) => compactionEconomicsSpan(index + 1, {
    projectId: fixtureId(Math.floor(index / 17) + 1, "20000000")
  }));
}

export interface CompactionEconomicsScenario {
  name: string;
  description: string;
  spans: LatencySpanRecord[];
}

/** Deterministic workloads, no production data, wall clock, random source, or network. */
export function benchCompactionEconomicsScenarios(): CompactionEconomicsScenario[] {
  const dense = Array.from({ length: 12_000 }, (_, index) => compactionEconomicsSpan(index + 1, {
    at: `2026-07-01T${String(index % 24).padStart(2, "0")}:15:00.000Z`,
    durationMs: index % 1_000 === 0 ? 30_000 : index % 100 === 0 ? 1_000 : 5 + index % 40,
    status: index % 50 === 0 ? "error" : "ok",
    sampleRate: 0.1,
    metadata: { toolName: `tool.${index % 400}`, experimentId: `experiment.${index % 80}` }
  }));
  const mixed: LatencySpanRecord[] = [];
  for (const [project, count] of [6_000, 1_800, 600, 90].entries()) {
    for (let index = 0; index < count; index += 1) {
      mixed.push(compactionEconomicsSpan(mixed.length + 1, {
        projectId: fixtureId(project + 1, "20000000"),
        surface: index % 3 === 0 ? "claude-code" : "codex",
        unitKind: index % 4 === 0 ? "hook" : "tool",
        unitName: index % 4 === 0 ? "hook.PreToolUse" : `hub.tool.${index % 100}`,
        at: `2026-07-01T${String(9 + index % 9).padStart(2, "0")}:15:00.000Z`,
        durationMs: index % 100 === 0 ? 15_000 : 10 + index % 200,
        status: index % 50 === 0 ? "error" : "ok",
        sampleRate: index % 4 === 0 ? 1 : 0.2,
        metadata: { toolName: `tool.${index % 100}`, experimentId: `experiment.${index % 40}` }
      }));
    }
  }
  return [
    { name: "dense-day", description: "12k sampled spans, 24 hours, 2% errors and a long latency tail", spans: dense },
    { name: "mixed-workload", description: "Four uneven projects, two surfaces, hook/tool mix and many tool names", spans: mixed },
    { name: "thin-paying-cohorts", description: "1k projects with exactly 17 small spans per cohort", spans: highCardinalityCompactionFixture() },
    { name: "sparse-all-day", description: "Ten spans per hour spread over the entire day", spans: Array.from({ length: 240 }, (_, index) =>
      compactionEconomicsSpan(index + 1, { at: `2026-07-01T${String(index % 24).padStart(2, "0")}:15:00.000Z` })) },
    { name: "rare-projects", description: "2.5k projects with two spans each; every cohort must remain raw", spans: Array.from({ length: 5_000 }, (_, index) =>
      compactionEconomicsSpan(index + 1, { projectId: fixtureId(Math.floor(index / 2) + 1, "20000000") })) },
    { name: "error-storm", description: "2k failures; preserve the five newest raw errors and aggregate every failure", spans: Array.from({ length: 2_000 }, (_, index) =>
      compactionEconomicsSpan(index + 1, { status: "error", durationMs: index === 0 ? 60_000 : 500,
        at: `2026-07-01T10:${String(index % 60).padStart(2, "0")}:00.000Z` })) },
    { name: "metadata-heavy-thin-cohorts", description: "100 near-break-even cohorts whose raw payloads each carry 1 KiB of metadata", spans: highCardinalityCompactionFixture(100).map((span) => ({
      ...span, metadata: { detail: "x".repeat(1_024) }
    })) }
  ];
}
