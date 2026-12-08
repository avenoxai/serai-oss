import { buildLatencyAggregates, type LatencyReport, type LatencySpanRecord } from "@serai/core";
import type {
  FrontendApiProbeResult,
  FrontendApiProbeSpec,
  FrontendBenchmarkEvidence,
  FrontendBenchmarkReport,
  FrontendBenchmarkProfile,
  FrontendCoverageSummary,
  FrontendFullGateDiagnostics,
  FrontendFlowResult,
  FrontendRouteSpec,
  FrontendStepResult,
  FrontendTimeSegments
} from "./types.js";
import { buildFrontendMetricSummaries, dominantSegment, roundFrontendMetric } from "./stats.js";

export function buildFrontendLatencyReport(runId: string, spans: readonly LatencySpanRecord[]): LatencyReport {
  const sorted = [...spans].sort((left, right) => right.durationMs - left.durationMs || left.id.localeCompare(right.id));
  const children = new Map<string, LatencySpanRecord[]>();
  for (const span of spans) {
    if (!span.parentSpanId) continue;
    children.set(span.parentSpanId, [...(children.get(span.parentSpanId) ?? []), span]);
  }
  const rootBenchmarkSpans = spans.filter((span) => !span.parentSpanId && span.unitKind === "benchmark");
  const totalMs = rootBenchmarkSpans.length > 0
    ? rootBenchmarkSpans.reduce((sum, span) => sum + span.durationMs, 0)
    : spans.reduce((max, span) => Math.max(max, span.startOffsetMs + span.durationMs), 0);
  const telemetryOverheadMs = spans
    .filter((span) => span.unitKind === "telemetry" && span.unitName === "latency.collector.overhead")
    .reduce((sum, span) => sum + span.durationMs, 0);

  return {
    sessionRef: runId,
    totalMs: roundFrontendMetric(totalMs),
    spans: sorted.map((span) => {
      const childMs = (children.get(span.id) ?? []).reduce((sum, child) => sum + child.durationMs, 0);
      return {
        spanId: span.id,
        ...(span.parentSpanId ? { parentSpanId: span.parentSpanId } : {}),
        unitKind: span.unitKind,
        unitName: span.unitName,
        durationMs: roundFrontendMetric(span.durationMs),
        selfMs: roundFrontendMetric(Math.max(0, span.durationMs - childMs)),
        percentOfTrace: totalMs > 0 ? roundFrontendMetric((span.durationMs / totalMs) * 100) : 0,
        status: span.status,
        ...(span.metadata ? { metadata: span.metadata } : {})
      };
    }),
    aggregates: buildLatencyAggregates(spans),
    telemetryOverheadMs: roundFrontendMetric(telemetryOverheadMs)
  };
}

function topRequest(step: FrontendStepResult): { url: string; totalMs: number; transferBytes: number } | undefined {
  const request = [...step.networkRequests].sort((left, right) => right.timing.totalMs - left.timing.totalMs)[0];
  if (!request) return undefined;
  return {
    url: request.url,
    totalMs: roundFrontendMetric(request.timing.totalMs),
    transferBytes: request.transferBytes
  };
}

function inc(map: Record<string, number>, key: string, amount = 1): void {
  map[key] = (map[key] ?? 0) + amount;
}

function uniqueSorted(values: Iterable<string | undefined>): string[] {
  return [...new Set([...values].filter((value): value is string => Boolean(value)))].sort();
}

function apiPathFromUrl(url: string): string | undefined {
  try {
    const parsed = new URL(url);
    return parsed.pathname.startsWith("/api/") ? parsed.pathname : undefined;
  } catch {
    const path = url.split("?")[0] ?? url;
    return path.startsWith("/api/") ? path : undefined;
  }
}

const FULL_GATE_CACHE_MODES = ["cold", "warm"] as const;
const FULL_GATE_PROFILES = ["desktop", "mobile", "reduced-motion", "throttled"] as const;
const FULL_GATE_API_PROBE_SOURCES = ["route-metadata", "dashboard-domain", "core-api"] as const;
const STALE_CHUNK_RE = /ChunkLoadError|Loading chunk|failed to load chunk|\/_next\/static\/chunks\/|missing chunk|Cannot find module ['"].*\.js['"]/i;
const INFRA_FAILURE_RE = /ERR_EMPTY_RESPONSE|ERR_CONNECTION_RESET|EADDRINUSE|stale process|next (?:build|start).*exited|timed out waiting for .*api\/health/i;

function countBy<T extends string>(values: Iterable<T>): Record<T, number> {
  const out = {} as Record<T, number>;
  for (const value of values) out[value] = (out[value] ?? 0) + 1;
  return out;
}

function includesAll<T extends string>(values: readonly T[], required: readonly T[]): boolean {
  const set = new Set(values);
  return required.every((value) => set.has(value));
}

function pushReason(reasons: string[], condition: boolean, reason: string): void {
  if (!condition) reasons.push(reason);
}

function failureTexts(flows: readonly FrontendFlowResult[], apiProbes: readonly FrontendApiProbeResult[]): string[] {
  const texts: string[] = [];
  for (const flow of flows) {
    if (flow.error) texts.push(flow.error);
    for (const step of flow.steps) {
      if (step.error) texts.push(step.error);
      texts.push(...step.consoleErrors, ...step.pageErrors, ...step.requestFailures);
    }
  }
  for (const probe of apiProbes) {
    if (probe.error) texts.push(probe.error);
  }
  return texts.filter(Boolean);
}

function expectedAreaFlowCount(routeCount: number, evidence: FrontendBenchmarkEvidence): number {
  return routeCount * evidence.cacheModes.length * evidence.profiles.length * evidence.reps;
}

export function buildFrontendFullGateDiagnostics(input: {
  evidence: FrontendBenchmarkEvidence;
  routeCount: number;
  coverage: FrontendCoverageSummary;
  flows: readonly FrontendFlowResult[];
  apiProbes: readonly FrontendApiProbeResult[];
}): FrontendFullGateDiagnostics {
  const reasons: string[] = [];
  const profileFlowCounts = countBy(input.flows.map((flow) => flow.profile));
  const cacheModeFlowCounts = countBy(input.flows.map((flow) => flow.cacheMode));
  const apiProbeSourceCounts = countBy(input.apiProbes.map((probe) => probe.source));
  const failures = failureTexts(input.flows, input.apiProbes);
  const staleChunkFailures = failures.filter((text) => STALE_CHUNK_RE.test(text));
  const infrastructureFailures = failures.filter((text) => STALE_CHUNK_RE.test(text) || INFRA_FAILURE_RE.test(text));

  pushReason(reasons, input.evidence.server.startedByBenchmark === true, "server:not-started-by-benchmark");
  pushReason(reasons, input.evidence.server.webMode === "build", "server:not-build-mode");
  pushReason(reasons, input.evidence.routes.routeLimit === undefined, "routes:limited");
  pushReason(reasons, input.evidence.routes.routeFilter === undefined, "routes:filtered");
  pushReason(reasons, input.evidence.routes.discoveredRouteCount > 0, "routes:none-discovered");
  pushReason(reasons, input.evidence.routes.selectedRouteCount === input.evidence.routes.discoveredRouteCount, "routes:partial-selection");
  pushReason(reasons, input.routeCount === input.evidence.routes.selectedRouteCount, "routes:report-count-mismatch");
  pushReason(reasons, input.coverage.routeCount === input.routeCount, "coverage:route-count-mismatch");
  pushReason(reasons, includesAll(input.evidence.cacheModes, FULL_GATE_CACHE_MODES), "cache:missing-required-mode");
  pushReason(reasons, includesAll(input.evidence.profiles, FULL_GATE_PROFILES), "profiles:missing-required-profile");
  pushReason(reasons, input.evidence.apiProbes.enabled === true, "api:probes-disabled");
  pushReason(reasons, input.evidence.apiProbes.limit === undefined, "api:probes-limited");
  pushReason(reasons, input.evidence.apiProbes.plannedCount > 0, "api:no-planned-probes");
  pushReason(reasons, input.evidence.apiProbes.completedCount === input.evidence.apiProbes.plannedCount, "api:incomplete-probes");
  pushReason(reasons, input.coverage.apiProbeCount === input.evidence.apiProbes.plannedCount, "coverage:api-count-mismatch");
  pushReason(reasons, input.coverage.failedApiProbeCount === 0, "api:failed-probes");
  pushReason(reasons, input.coverage.flowCount === input.evidence.expectedFlowCount, "flows:count-mismatch");
  pushReason(reasons, input.coverage.failedFlowCount === 0, "flows:failed");

  const expectedPerProfile = input.routeCount * input.evidence.cacheModes.length * input.evidence.reps;
  for (const profile of FULL_GATE_PROFILES) {
    pushReason(reasons, (profileFlowCounts[profile] ?? 0) === expectedPerProfile, `profiles:${profile}:flow-count-mismatch`);
  }
  const expectedPerCacheMode = input.routeCount * input.evidence.profiles.length * input.evidence.reps;
  for (const cacheMode of FULL_GATE_CACHE_MODES) {
    pushReason(reasons, (cacheModeFlowCounts[cacheMode] ?? 0) === expectedPerCacheMode, `cache:${cacheMode}:flow-count-mismatch`);
  }

  const routeIds = new Set(input.flows.map((flow) => flow.route.id));
  pushReason(reasons, routeIds.size === input.routeCount, "routes:flow-matrix-missing-route");
  for (const routeId of routeIds) {
    const routeFlows = input.flows.filter((flow) => flow.route.id === routeId);
    for (const profile of FULL_GATE_PROFILES) {
      for (const cacheMode of FULL_GATE_CACHE_MODES) {
        pushReason(
          reasons,
          routeFlows.filter((flow) => flow.profile === profile && flow.cacheMode === cacheMode).length === input.evidence.reps,
          `routes:${routeId}:missing-${profile}-${cacheMode}`
        );
      }
    }
  }

  const areaRouteCount = input.coverage.routesByArea.reduce((sum, area) => sum + area.routeCount, 0);
  pushReason(reasons, input.coverage.routesByArea.length > 0, "coverage:no-route-areas");
  pushReason(reasons, areaRouteCount === input.routeCount, "coverage:route-area-count-mismatch");
  for (const area of input.coverage.routesByArea) {
    pushReason(reasons, area.flowCount === expectedAreaFlowCount(area.routeCount, input.evidence), `coverage:area:${area.area}:flow-count-mismatch`);
    pushReason(reasons, area.failedFlowCount === 0, `coverage:area:${area.area}:failed-flows`);
  }

  pushReason(reasons, input.coverage.dashboardDomains.length > 0, "coverage:no-dashboard-domains");
  for (const domain of input.coverage.dashboardDomains) {
    pushReason(reasons, domain.flowCount === expectedAreaFlowCount(domain.routeCount, input.evidence), `coverage:domain:${domain.domain}:flow-count-mismatch`);
  }

  pushReason(reasons, input.coverage.apiDependencies.length > 0, "coverage:no-api-dependencies");
  for (const dependency of input.coverage.apiDependencies) {
    if (dependency.routeCount > 0 && dependency.path.startsWith("/api/dashboards/")) {
      pushReason(reasons, dependency.probeCount > 0, `coverage:api:${dependency.path}:unprobed`);
    }
  }
  pushReason(reasons, input.coverage.apiProbes.routesWithProbeCoverage > 0, "coverage:no-route-probe-coverage");
  for (const source of FULL_GATE_API_PROBE_SOURCES) {
    const sourceRow = input.coverage.apiProbes.bySource.find((row) => row.source === source);
    pushReason(reasons, (sourceRow?.probeCount ?? 0) > 0, `api:source:${source}:missing`);
    pushReason(reasons, (sourceRow?.failedProbeCount ?? 0) === 0, `api:source:${source}:failed`);
  }

  pushReason(reasons, staleChunkFailures.length === 0, "infra:stale-chunk-failure");
  pushReason(reasons, infrastructureFailures.length === 0, "infra:server-or-network-failure");

  return {
    ready: reasons.length === 0,
    reasons,
    required: {
      routeCount: input.evidence.routes.discoveredRouteCount,
      flowCount: input.evidence.expectedFlowCount,
      reps: input.evidence.reps,
      cacheModes: [...FULL_GATE_CACHE_MODES],
      profiles: [...FULL_GATE_PROFILES],
      apiProbeCount: input.evidence.apiProbes.plannedCount,
      apiProbeSources: [...FULL_GATE_API_PROBE_SOURCES]
    },
    observed: {
      routeCount: input.coverage.routeCount,
      flowCount: input.coverage.flowCount,
      failedFlowCount: input.coverage.failedFlowCount,
      apiProbeCount: input.coverage.apiProbeCount,
      failedApiProbeCount: input.coverage.failedApiProbeCount,
      routeAreaCount: input.coverage.routesByArea.length,
      dashboardDomainCount: input.coverage.dashboardDomains.length,
      apiDependencyCount: input.coverage.apiDependencies.length,
      routesWithProbeCoverage: input.coverage.apiProbes.routesWithProbeCoverage,
      profileFlowCounts,
      cacheModeFlowCounts,
      apiProbeSourceCounts,
      staleChunkFailureCount: staleChunkFailures.length,
      infrastructureFailureCount: infrastructureFailures.length
    },
    failureSamples: failures.slice(0, 10)
  };
}

export function buildFrontendCoverageSummary(input: {
  routes: readonly FrontendRouteSpec[];
  profiles?: readonly FrontendBenchmarkProfile[];
  flows?: readonly FrontendFlowResult[];
  apiProbes?: readonly FrontendApiProbeResult[];
  apiProbeSpecs?: readonly FrontendApiProbeSpec[];
}): FrontendCoverageSummary {
  const routes = [...input.routes];
  const flows = [...(input.flows ?? [])];
  const apiProbes = [...(input.apiProbes ?? [])];
  const apiProbeSpecs = [...(input.apiProbeSpecs ?? [])];
  const profiles = [...(input.profiles ?? [])];
  const flowsByRouteId = new Map<string, FrontendFlowResult[]>();
  for (const flow of flows) {
    const list = flowsByRouteId.get(flow.route.id) ?? [];
    list.push(flow);
    flowsByRouteId.set(flow.route.id, list);
  }

  const stepKinds: FrontendCoverageSummary["stepKinds"] = { load: 0, "soft-nav": 0, interaction: 0 };
  const interactionActions: Record<string, number> = {};
  const observedApiRequests: Record<string, number> = {};
  let serverTimingRequestCount = 0;
  let serverTimingMetricCount = 0;
  const routesWithServerTiming = new Set<string>();
  let longAnimationFrameCount = 0;
  let maxLongAnimationFrameMs = 0;
  const routesWithLongAnimationFrames = new Set<string>();

  for (const flow of flows) {
    for (const step of flow.steps) {
      stepKinds[step.kind] += 1;
      if (step.interactionAction) inc(interactionActions, step.interactionAction);
      longAnimationFrameCount += step.smoothness.longAnimationFrameCount;
      maxLongAnimationFrameMs = Math.max(maxLongAnimationFrameMs, step.smoothness.maxLongAnimationFrameMs);
      if (step.smoothness.longAnimationFrameCount > 0) routesWithLongAnimationFrames.add(flow.route.id);
      for (const request of step.networkRequests) {
        const apiPath = apiPathFromUrl(request.url);
        if (apiPath) inc(observedApiRequests, apiPath);
        if (request.serverTiming?.length) {
          serverTimingRequestCount += 1;
          serverTimingMetricCount += request.serverTiming.length;
          routesWithServerTiming.add(flow.route.id);
        }
      }
    }
  }

  const routesByArea = uniqueSorted(routes.map((route) => route.area ?? route.path.split("/").filter(Boolean)[0] ?? "root"))
    .map((area) => {
      const areaRoutes = routes.filter((route) => (route.area ?? route.path.split("/").filter(Boolean)[0] ?? "root") === area);
      const areaRouteIds = new Set(areaRoutes.map((route) => route.id));
      const areaFlows = flows.filter((flow) => areaRouteIds.has(flow.route.id));
      return {
        area,
        routeCount: areaRoutes.length,
        flowCount: areaFlows.length,
        failedFlowCount: areaFlows.filter((flow) => flow.status === "error").length,
        dashboardDomains: uniqueSorted(areaRoutes.flatMap((route) => route.dashboardDomains ?? [])),
        apiDependencies: uniqueSorted(areaRoutes.flatMap((route) => route.apiDependencies ?? []))
      };
    });

  const profileNames = uniqueSorted([
    ...profiles.map((profile) => profile.name),
    ...flows.map((flow) => flow.profile)
  ]) as Array<FrontendBenchmarkProfile["name"]>;
  const profilesCoverage = profileNames.map((profile) => {
    const profileFlows = flows.filter((flow) => flow.profile === profile);
    return {
      profile,
      flowCount: profileFlows.length,
      failedFlowCount: profileFlows.filter((flow) => flow.status === "error").length,
      stepCount: profileFlows.reduce((sum, flow) => sum + flow.steps.length, 0),
      apiProbeCount: apiProbeSpecs.length + apiProbes.length
    };
  });

  const routesByDomain = new Map<string, Set<string>>();
  for (const route of routes) {
    if (!route.dashboardDomains) continue;
    for (const domain of route.dashboardDomains) {
      if (!domain) continue;
      let routeIds = routesByDomain.get(domain);
      if (!routeIds) {
        routeIds = new Set<string>();
        routesByDomain.set(domain, routeIds);
      }
      routeIds.add(route.id);
    }
  }

  const dashboardDomains = uniqueSorted(routes.flatMap((route) => route.dashboardDomains ?? []))
    .map((domain) => {
      const domainRouteIds = routesByDomain.get(domain) ?? new Set<string>();
      return {
        domain,
        routeCount: domainRouteIds.size,
        flowCount: flows.filter((flow) => domainRouteIds.has(flow.route.id)).length
      };
    });

  const staticApiDependencies = uniqueSorted(routes.flatMap((route) => route.apiDependencies ?? []));
  const staticApiSet = new Set(staticApiDependencies);
  const probedApiRequests: Record<string, number> = {};
  for (const probe of [...apiProbeSpecs, ...apiProbes]) inc(probedApiRequests, apiPathFromUrl(probe.path) ?? probe.path);
  const observedOnlyApiDependencies = uniqueSorted([
    ...Object.keys(observedApiRequests),
    ...Object.keys(probedApiRequests)
  ]).filter((path) => !staticApiSet.has(path));

  const routesWithApiDepSets = routes.map((route) => ({
    id: route.id,
    apiDependenciesSet: new Set(route.apiDependencies ?? [])
  }));

  const apiDependencies = [...staticApiDependencies, ...observedOnlyApiDependencies.sort()]
    .map((path) => {
      const routeIds = new Set<string>();
      for (const route of routesWithApiDepSets) {
        if (route.apiDependenciesSet.has(path)) {
          routeIds.add(route.id);
        }
      }
      return {
        path,
        routeCount: routeIds.size,
        observedRequestCount: observedApiRequests[path] ?? 0,
        probeCount: probedApiRequests[path] ?? 0
      };
    });

  const plannedOrRunProbes = [...apiProbeSpecs, ...apiProbes];
  const apiProbeSources = uniqueSorted(plannedOrRunProbes.map((probe) => probe.source))
    .map((source) => {
      const sourceSpecs = plannedOrRunProbes.filter((probe) => probe.source === source);
      const sourceResults = apiProbes.filter((probe) => probe.source === source);
      return {
        source: source as FrontendCoverageSummary["apiProbes"]["bySource"][number]["source"],
        probeCount: sourceSpecs.length,
        failedProbeCount: sourceResults.filter((probe) => probe.status === "error").length
      };
    });
  const statusClasses: Record<string, number> = {};
  for (const probe of apiProbes) {
    const key = probe.httpStatus ? `${Math.floor(probe.httpStatus / 100)}xx` : "network-error";
    inc(statusClasses, key);
  }
  const routesWithProbeCoverage = new Set(plannedOrRunProbes.flatMap((probe) => probe.routeIds)).size;

  return {
    routeCount: routes.length,
    profileCount: profilesCoverage.length,
    flowCount: flows.length,
    failedFlowCount: flows.filter((flow) => flow.status === "error").length,
    apiProbeCount: plannedOrRunProbes.length,
    failedApiProbeCount: apiProbes.filter((probe) => probe.status === "error").length,
    stepKinds,
    interactionActions,
    profiles: profilesCoverage,
    routesByArea,
    boundaryCoverage: {
      routesWithLoadingBoundary: routes.filter((route) => (route.boundaryCoverage?.loadingFiles.length ?? 0) > 0).length,
      routesWithErrorBoundary: routes.filter((route) => (route.boundaryCoverage?.errorFiles.length ?? 0) > 0).length,
      routesWithClientComponents: routes.filter((route) => (route.clientComponentFiles?.length ?? 0) > 0).length
    },
    dashboardDomains,
    apiDependencies,
    apiProbes: {
      bySource: apiProbeSources,
      statusClasses,
      routesWithProbeCoverage
    },
    serverTiming: {
      requestCount: serverTimingRequestCount,
      metricCount: serverTimingMetricCount,
      routesWithServerTiming: routesWithServerTiming.size
    },
    smoothness: {
      longAnimationFrameCount,
      routesWithLongAnimationFrames: routesWithLongAnimationFrames.size,
      maxLongAnimationFrameMs: roundFrontendMetric(maxLongAnimationFrameMs)
    }
  };
}

export function buildFrontendBenchmarkReport(input: {
  headless: boolean;
  viewport: { width: number; height: number };
  profiles?: readonly FrontendBenchmarkProfile[];
  evidence: FrontendBenchmarkEvidence;
  routeCount: number;
  routes?: readonly FrontendRouteSpec[];
  flows: readonly FrontendFlowResult[];
  apiProbes?: readonly FrontendApiProbeResult[];
}): FrontendBenchmarkReport {
  const flows = [...input.flows];
  const apiProbes = [...(input.apiProbes ?? [])];
  const routes = [...(input.routes ?? flows.map((flow) => flow.route))];
  const profiles = [...(input.profiles ?? [])];
  const steps = flows.flatMap((flow) => flow.steps);
  const coverage = buildFrontendCoverageSummary({ routes, profiles, flows, apiProbes });
  return {
    browser: {
      name: "chromium",
      headless: input.headless,
      viewport: input.viewport,
      profiles
    },
    routeCount: input.routeCount,
    flowCount: flows.length,
    stepCount: steps.length,
    evidence: input.evidence,
    coverage,
    fullGate: buildFrontendFullGateDiagnostics({
      evidence: input.evidence,
      routeCount: input.routeCount,
      coverage,
      flows,
      apiProbes
    }),
    metricSummaries: buildFrontendMetricSummaries(flows, apiProbes),
    flows,
    apiProbes,
    dominantCosts: steps
      .map((step) => {
        const flow = flows.find((candidate) => candidate.steps.some((candidateStep) => candidateStep.id === step.id));
        const dominant = dominantSegment(step.segments as FrontendTimeSegments);
        return {
          flowId: flow?.id ?? "unknown",
          stepId: step.id,
          route: step.route,
          durationMs: roundFrontendMetric(step.durationMs),
          dominantSegment: dominant.name,
          dominantMs: roundFrontendMetric(dominant.value),
          ...(topRequest(step) ? { topRequest: topRequest(step) } : {})
        };
      })
      .sort((left, right) => right.durationMs - left.durationMs)
      .slice(0, 25)
  };
}
