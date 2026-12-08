import type {
  LatencyReport,
  LatencySpanAggregate,
  LatencySpanRecord,
  LatencyTraceBreakdownItem
} from "./types.js";

function roundMs(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const index = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[index] ?? 0;
}

export function buildLatencyAggregates(spans: readonly LatencySpanRecord[]): LatencySpanAggregate[] {
  const groups = new Map<string, LatencySpanRecord[]>();
  for (const span of spans) {
    const key = `${span.unitKind}\0${span.unitName}`;
    groups.set(key, [...(groups.get(key) ?? []), span]);
  }
  return Array.from(groups.values())
    .map((items) => {
      const durations = items.map((item) => item.durationMs).sort((a, b) => a - b);
      const totalMs = durations.reduce((sum, value) => sum + value, 0);
      const first = items[0]!;
      return {
        unitKind: first.unitKind,
        unitName: first.unitName,
        count: items.length,
        totalMs: roundMs(totalMs),
        avgMs: roundMs(totalMs / items.length),
        minMs: roundMs(durations[0] ?? 0),
        p50Ms: roundMs(percentile(durations, 50)),
        p95Ms: roundMs(percentile(durations, 95)),
        p99Ms: roundMs(percentile(durations, 99)),
        maxMs: roundMs(durations[durations.length - 1] ?? 0)
      };
    })
    .sort((left, right) => right.p95Ms - left.p95Ms || right.totalMs - left.totalMs || left.unitName.localeCompare(right.unitName));
}

export function buildLatencyReport(spans: readonly LatencySpanRecord[]): LatencyReport {
  const sorted = [...spans].sort((left, right) => left.startOffsetMs - right.startOffsetMs || left.id.localeCompare(right.id));
  const children = new Map<string, LatencySpanRecord[]>();
  for (const span of sorted) {
    if (!span.parentSpanId) continue;
    children.set(span.parentSpanId, [...(children.get(span.parentSpanId) ?? []), span]);
  }
  const root = sorted.find((span) => !span.parentSpanId && span.unitKind === "request") ?? sorted[0];
  const totalMs = root ? root.durationMs : sorted.reduce((max, span) => Math.max(max, span.startOffsetMs + span.durationMs), 0);
  const breakdown: LatencyTraceBreakdownItem[] = sorted.map((span) => {
    const childMs = (children.get(span.id) ?? []).reduce((sum, child) => sum + child.durationMs, 0);
    const selfMs = Math.max(0, span.durationMs - childMs);
    return {
      spanId: span.id,
      ...(span.parentSpanId ? { parentSpanId: span.parentSpanId } : {}),
      unitKind: span.unitKind,
      unitName: span.unitName,
      durationMs: roundMs(span.durationMs),
      selfMs: roundMs(selfMs),
      percentOfTrace: totalMs > 0 ? roundMs((span.durationMs / totalMs) * 100) : 0,
      status: span.status,
      ...(span.metadata ? { metadata: span.metadata } : {})
    };
  });
  const telemetryOverheadMs = sorted
    .filter((span) => span.unitKind === "telemetry" && span.unitName === "latency.collector.overhead")
    .reduce((sum, span) => sum + span.durationMs, 0);
  return {
    ...(root?.traceId ? { traceId: root.traceId } : {}),
    ...(root?.sessionRef ? { sessionRef: root.sessionRef } : {}),
    totalMs: roundMs(totalMs),
    spans: breakdown.sort((left, right) => right.durationMs - left.durationMs),
    aggregates: buildLatencyAggregates(sorted),
    telemetryOverheadMs: roundMs(telemetryOverheadMs)
  };
}
