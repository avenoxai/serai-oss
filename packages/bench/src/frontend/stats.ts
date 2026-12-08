import type {
  FrontendApiProbeResult,
  FrontendFlowResult,
  FrontendMetricSummary,
  FrontendMetricUnit,
  FrontendStepResult,
  FrontendTimeSegments
} from "./types.js";

export const FRONTEND_FLOW_LIFECYCLE_VITALS = ["FCP", "LCP", "CLS", "TTFB"] as const;
const FLOW_LIFECYCLE_VITAL_SET = new Set<string>(FRONTEND_FLOW_LIFECYCLE_VITALS);

export function isFrontendFlowLifecycleVital(name: string): boolean {
  return FLOW_LIFECYCLE_VITAL_SET.has(name);
}

export function roundFrontendMetric(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const index = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[index] ?? 0;
}

export function summarizeFrontendMetric(
  metric: string,
  unit: FrontendMetricUnit,
  values: readonly number[],
  scope: { flowId?: string; stepId?: string } = {}
): FrontendMetricSummary | undefined {
  const clean = values.filter((value) => Number.isFinite(value));
  if (clean.length === 0) return undefined;
  const sorted = [...clean].sort((left, right) => left - right);
  const total = sorted.reduce((sum, value) => sum + value, 0);
  return {
    metric,
    ...(scope.flowId ? { flowId: scope.flowId } : {}),
    ...(scope.stepId ? { stepId: scope.stepId } : {}),
    unit,
    count: sorted.length,
    min: roundFrontendMetric(sorted[0] ?? 0),
    mean: roundFrontendMetric(total / sorted.length),
    p50: roundFrontendMetric(percentile(sorted, 50)),
    p90: roundFrontendMetric(percentile(sorted, 90)),
    p95: roundFrontendMetric(percentile(sorted, 95)),
    p99: roundFrontendMetric(percentile(sorted, 99)),
    max: roundFrontendMetric(sorted[sorted.length - 1] ?? 0)
  };
}

function pushSummary(
  summaries: FrontendMetricSummary[],
  metric: string,
  unit: FrontendMetricUnit,
  values: readonly number[],
  scope?: { flowId?: string; stepId?: string }
) {
  const summary = summarizeFrontendMetric(metric, unit, values, scope);
  if (summary) summaries.push(summary);
}

function vitalValues(steps: readonly FrontendStepResult[], name: string): number[] {
  return steps
    .map((step) => step.webVitals[name])
    .filter((value): value is number => typeof value === "number" && Number.isFinite(value));
}

function serverTimingDurations(steps: readonly FrontendStepResult[]): number[] {
  return steps.flatMap((step) =>
    step.networkRequests.flatMap((request) =>
      (request.serverTiming ?? [])
        .map((metric) => metric.durationMs)
        .filter((value): value is number => typeof value === "number" && Number.isFinite(value))
    )
  );
}

function apiProbeServerTimingDurations(probes: readonly FrontendApiProbeResult[]): number[] {
  return probes.flatMap((probe) =>
    probe.serverTiming
      .map((metric) => metric.durationMs)
      .filter((value): value is number => typeof value === "number" && Number.isFinite(value))
  );
}

function flowLifecycleVitalValues(flows: readonly FrontendFlowResult[], name: string): number[] {
  return flows.flatMap((flow) => {
    const loadStep = flow.steps.find((step) => step.kind === "load") ?? flow.steps[0];
    const value = loadStep?.webVitals[name];
    return typeof value === "number" && Number.isFinite(value) ? [value] : [];
  });
}

export function buildFrontendMetricSummaries(
  flows: readonly FrontendFlowResult[],
  apiProbes: readonly FrontendApiProbeResult[] = []
): FrontendMetricSummary[] {
  const steps = flows.flatMap((flow) => flow.steps);
  const summaries: FrontendMetricSummary[] = [];
  pushSummary(summaries, "flow.duration", "ms", flows.map((flow) => flow.durationMs));
  pushSummary(summaries, "step.duration", "ms", steps.map((step) => step.durationMs));
  pushSummary(summaries, "step.network", "ms", steps.map((step) => step.segments.networkMs));
  pushSummary(summaries, "step.script", "ms", steps.map((step) => step.segments.scriptMs));
  pushSummary(summaries, "step.render", "ms", steps.map((step) => step.segments.renderMs));
  pushSummary(summaries, "step.paint", "ms", steps.map((step) => step.segments.paintMs));
  pushSummary(summaries, "step.idle", "ms", steps.map((step) => step.segments.idleMs));
  pushSummary(summaries, "network.request.count", "count", steps.map((step) => step.networkRequestCount));
  pushSummary(summaries, "network.transfer", "bytes", steps.map((step) => step.transferBytes));
  pushSummary(summaries, "asset.total", "bytes", steps.map((step) => step.assetWeight.totalBytes));
  pushSummary(summaries, "main-thread.long-task.count", "count", steps.map((step) => step.longTaskCount));
  pushSummary(summaries, "main-thread.total-blocking-time", "ms", steps.map((step) => step.totalBlockingTimeMs));
  pushSummary(summaries, "smoothness.long-animation-frame.count", "count", steps.map((step) => step.smoothness.longAnimationFrameCount));
  pushSummary(summaries, "smoothness.long-animation-frame.max", "ms", steps.map((step) => step.smoothness.maxLongAnimationFrameMs));
  pushSummary(summaries, "smoothness.long-animation-frame.total", "ms", steps.map((step) => step.smoothness.totalLongAnimationFrameMs));
  pushSummary(summaries, "errors.console", "count", steps.map((step) => step.consoleErrors.length));
  pushSummary(summaries, "errors.page", "count", steps.map((step) => step.pageErrors.length));
  pushSummary(summaries, "server-timing.request.count", "count", steps.map((step) =>
    step.networkRequests.filter((request) => (request.serverTiming?.length ?? 0) > 0).length
  ));
  pushSummary(summaries, "server-timing.duration", "ms", serverTimingDurations(steps));
  for (const vital of FRONTEND_FLOW_LIFECYCLE_VITALS) {
    pushSummary(summaries, `web-vital.${vital}`, vital === "CLS" ? "score" : "ms", flowLifecycleVitalValues(flows, vital));
  }
  pushSummary(summaries, "web-vital.INP", "ms", vitalValues(steps, "INP"));
  pushSummary(summaries, "api-probe.duration", "ms", apiProbes.map((probe) => probe.durationMs));
  pushSummary(summaries, "api-probe.ttfb", "ms", apiProbes.map((probe) => probe.ttfbMs));
  pushSummary(summaries, "api-probe.transfer", "bytes", apiProbes.map((probe) => probe.transferBytes));
  pushSummary(summaries, "api-probe.parse", "ms", apiProbes.map((probe) => probe.parseMs ?? 0));
  pushSummary(summaries, "api-probe.server-timing.duration", "ms", apiProbeServerTimingDurations(apiProbes));
  return summaries;
}

export function dominantSegment(segments: FrontendTimeSegments): {
  name: keyof FrontendTimeSegments;
  value: number;
} {
  const entries = Object.entries(segments) as Array<[keyof FrontendTimeSegments, number]>;
  return entries.reduce(
    (best, entry) => entry[1] > best.value ? { name: entry[0], value: entry[1] } : best,
    { name: "idleMs" as keyof FrontendTimeSegments, value: 0 }
  );
}
