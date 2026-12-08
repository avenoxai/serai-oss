import type { AgentSurface, LatencyReport, LatencySpanRecord } from "@serai/core";
import type { FrontendBuildEvidence } from "../measurement-identity.js";

export type FrontendAuthState = "public" | "unauthenticated" | "authenticated";
export type FrontendRouteOrigin = "marketing" | "hub";
export type FrontendCacheMode = "cold" | "warm";
export type FrontendStepKind = "load" | "soft-nav" | "interaction";
export type FrontendMetricUnit = "ms" | "bytes" | "count" | "score";
export type FrontendProfileName = "desktop" | "mobile" | "reduced-motion" | "throttled";
export type FrontendApiProbeSource = "route-metadata" | "dashboard-domain" | "core-api";

export type FrontendWebMode = "dev" | "build";

export interface FrontendNetworkProfile {
  latencyMs: number;
  downloadThroughputBytesPerSec: number;
  uploadThroughputBytesPerSec: number;
}

export interface FrontendBenchmarkProfile {
  name: FrontendProfileName;
  description: string;
  viewport: { width: number; height: number };
  mobile: boolean;
  deviceScaleFactor: number;
  reducedMotion?: boolean;
  network?: FrontendNetworkProfile;
  cpuThrottleRate?: number;
}

export interface FrontendRouteBoundaryCoverage {
  loadingFiles: string[];
  errorFiles: string[];
}

export interface FrontendRouteSpec {
  id: string;
  path: string;
  /**
   * The URL path actually navigated by the benchmark. Equals `path` for static
   * routes. For dynamic routes the `[param]` placeholder in `path` is replaced
   * with a real id (sampled from the demo dataset) or a safe deterministic
   * fallback, so the route renders its real component instead of not-found.
   * `id`/`path` stay placeholder-stable so reporting keys never churn.
   */
  navPath?: string;
  sourceFile: string;
  origin: FrontendRouteOrigin;
  authState: FrontendAuthState;
  dynamic: boolean;
  variantOf?: string;
  variantLabel?: string;
  area?: string;
  segments?: string[];
  boundaryCoverage?: FrontendRouteBoundaryCoverage;
  clientComponentFiles?: string[];
  dashboardDomains?: string[];
  apiDependencies?: string[];
}

export interface FrontendBenchmarkOptions {
  repoRoot: string;
  workspaceId: string;
  projectId?: string;
  actorId?: string;
  surface?: AgentSurface;
  runId?: string;
  baseUrl?: string;
  marketingUrl?: string;
  browserPath?: string;
  headless?: boolean;
  reps?: number;
  routeLimit?: number;
  routeFilter?: string;
  cacheModes?: FrontendCacheMode[];
  viewport?: { width: number; height: number };
  startWeb?: boolean;
  /** How startWeb boots the web app: "dev" (next dev, fast, default) or "build" (next build + next start, production-representative). */
  webMode?: FrontendWebMode;
  port?: number;
  timeoutMs?: number;
  /** Ceiling for the `next build` step when webMode === "build". Defaults to 5 minutes. */
  buildTimeoutMs?: number;
  /** Browser/device/network profiles to run. Defaults to desktop unless explicitly passed. */
  profiles?: FrontendProfileName[];
  /** Include the safe GET API probe lane. Defaults to true. */
  includeApiProbes?: boolean;
  /** Limit API probes for smoke runs. */
  apiProbeLimit?: number;
  codeVersion?: string;
}

export interface FrontendApiProbeSpec {
  id: string;
  path: string;
  source: FrontendApiProbeSource;
  routeIds: string[];
}

export interface FrontendNetworkTiming {
  queueMs: number;
  dnsMs: number;
  connectMs: number;
  tlsMs: number;
  requestMs: number;
  ttfbMs: number;
  downloadMs: number;
  totalMs: number;
}

export interface FrontendNetworkRequest {
  url: string;
  method: string;
  status?: number;
  type?: string;
  serverTiming?: FrontendServerTimingMetric[];
  transferBytes: number;
  encodedBodyBytes?: number;
  decodedBodyBytes?: number;
  timing: FrontendNetworkTiming;
}

export interface FrontendServerTimingMetric {
  name: string;
  durationMs?: number;
  description?: string;
}

export interface FrontendAssetWeight {
  jsBytes: number;
  cssBytes: number;
  imageBytes: number;
  fontBytes: number;
  otherBytes: number;
  totalBytes: number;
  decodedBytes: number;
}

export interface FrontendTimeSegments {
  networkMs: number;
  scriptMs: number;
  renderMs: number;
  paintMs: number;
  idleMs: number;
}

export interface FrontendBrowserMemory {
  jsHeapUsedBytes?: number;
  jsHeapTotalBytes?: number;
  domNodes?: number;
  documents?: number;
}

export interface FrontendSmoothnessMetrics {
  longAnimationFrameCount: number;
  totalLongAnimationFrameMs: number;
  maxLongAnimationFrameMs: number;
}

export interface FrontendStepResult {
  id: string;
  name: string;
  kind: FrontendStepKind;
  status: "ok" | "error";
  startedAt: string;
  durationMs: number;
  route: string;
  targetRoute?: string;
  cacheMode: FrontendCacheMode;
  profile: FrontendProfileName;
  segments: FrontendTimeSegments;
  webVitals: Record<string, number>;
  navigationTiming?: Record<string, number>;
  networkRequests: FrontendNetworkRequest[];
  networkRequestCount: number;
  assetWeight: FrontendAssetWeight;
  transferBytes: number;
  longTaskCount: number;
  totalBlockingTimeMs: number;
  smoothness: FrontendSmoothnessMetrics;
  interactionLatencyMs?: number;
  interactionAction?: string;
  consoleErrors: string[];
  pageErrors: string[];
  requestFailures: string[];
  memory?: FrontendBrowserMemory;
  error?: string;
}

export interface FrontendFlowResult {
  id: string;
  route: FrontendRouteSpec;
  rep: number;
  cacheMode: FrontendCacheMode;
  profile: FrontendProfileName;
  status: "ok" | "error";
  startedAt: string;
  durationMs: number;
  steps: FrontendStepResult[];
  /** Explicit outcome of the existing conditional soft-navigation selection. */
  softNavigation?: {
    status: "attempted" | "not-attempted";
    targetRoute: string | null;
    reason?: "no-same-origin-next-route" | "target-not-present";
  };
  error?: string;
}

export interface FrontendApiProbeResult {
  id: string;
  path: string;
  source: FrontendApiProbeSource;
  routeIds: string[];
  startedAt: string;
  status: "ok" | "error";
  httpStatus?: number;
  durationMs: number;
  ttfbMs: number;
  transferBytes: number;
  decodedBytes: number;
  parseMs?: number;
  responseBudget?: {
    encodedBytes?: number;
    decodedBytes?: number;
    tokenEstimate?: number;
    serializeMs?: number;
    parseMs?: number;
  };
  serverTiming: FrontendServerTimingMetric[];
  error?: string;
}

export interface FrontendBenchmarkEvidence {
  server: {
    startedByBenchmark: boolean;
    webMode: FrontendWebMode;
  };
  routes: {
    discoveredRouteCount: number;
    selectedRouteCount: number;
    routeLimit?: number;
    routeFilter?: string;
  };
  reps: number;
  cacheModes: FrontendCacheMode[];
  profiles: FrontendProfileName[];
  apiProbes: {
    enabled: boolean;
    plannedCount: number;
    completedCount: number;
    limit?: number;
  };
  expectedFlowCount: number;
}

export interface FrontendMetricSummary {
  metric: string;
  flowId?: string;
  stepId?: string;
  unit: FrontendMetricUnit;
  count: number;
  min: number;
  mean: number;
  p50: number;
  p90: number;
  p95: number;
  p99: number;
  max: number;
}

export interface FrontendCoverageSummary {
  routeCount: number;
  profileCount: number;
  flowCount: number;
  failedFlowCount: number;
  apiProbeCount: number;
  failedApiProbeCount: number;
  stepKinds: Record<FrontendStepKind, number>;
  interactionActions: Record<string, number>;
  profiles: Array<{
    profile: FrontendProfileName;
    flowCount: number;
    failedFlowCount: number;
    stepCount: number;
    apiProbeCount: number;
  }>;
  routesByArea: Array<{
    area: string;
    routeCount: number;
    flowCount: number;
    failedFlowCount: number;
    dashboardDomains: string[];
    apiDependencies: string[];
  }>;
  boundaryCoverage: {
    routesWithLoadingBoundary: number;
    routesWithErrorBoundary: number;
    routesWithClientComponents: number;
  };
  dashboardDomains: Array<{
    domain: string;
    routeCount: number;
    flowCount: number;
  }>;
  apiDependencies: Array<{
    path: string;
    routeCount: number;
    observedRequestCount: number;
    probeCount: number;
  }>;
  apiProbes: {
    bySource: Array<{ source: FrontendApiProbeSource; probeCount: number; failedProbeCount: number }>;
    statusClasses: Record<string, number>;
    routesWithProbeCoverage: number;
  };
  serverTiming: {
    requestCount: number;
    metricCount: number;
    routesWithServerTiming: number;
  };
  smoothness: {
    longAnimationFrameCount: number;
    routesWithLongAnimationFrames: number;
    maxLongAnimationFrameMs: number;
  };
}

export interface FrontendFullGateDiagnostics {
  ready: boolean;
  reasons: string[];
  required: {
    routeCount: number;
    flowCount: number;
    reps: number;
    cacheModes: FrontendCacheMode[];
    profiles: FrontendProfileName[];
    apiProbeCount: number;
    apiProbeSources: FrontendApiProbeSource[];
  };
  observed: {
    routeCount: number;
    flowCount: number;
    failedFlowCount: number;
    apiProbeCount: number;
    failedApiProbeCount: number;
    routeAreaCount: number;
    dashboardDomainCount: number;
    apiDependencyCount: number;
    routesWithProbeCoverage: number;
    profileFlowCounts: Record<string, number>;
    cacheModeFlowCounts: Record<string, number>;
    apiProbeSourceCounts: Record<string, number>;
    staleChunkFailureCount: number;
    infrastructureFailureCount: number;
  };
  failureSamples: string[];
}

export interface FrontendScenarioPayload {
  kind: "flow" | "api-probe";
  name: string;
  description: string;
  rep?: number;
  status: "ok" | "error";
  traceId?: string;
  spanCount: number;
  totalMs: number;
  telemetryOverheadMs: number;
  route?: string;
  authState?: FrontendAuthState;
  cacheMode?: FrontendCacheMode;
  profile?: FrontendProfileName;
  apiPath?: string;
  httpStatus?: number;
  apiProbeSource?: FrontendApiProbeSource;
  area?: string;
  dashboardDomains?: string[];
  apiDependencies?: string[];
  topSpan?: {
    unitKind: string;
    unitName: string;
    durationMs: number;
    selfMs: number;
  };
  error?: string;
}

export interface FrontendBenchmarkReport {
  browser: {
    name: "chromium";
    headless: boolean;
    viewport: { width: number; height: number };
    profiles: FrontendBenchmarkProfile[];
  };
  routeCount: number;
  flowCount: number;
  stepCount: number;
  evidence: FrontendBenchmarkEvidence;
  coverage: FrontendCoverageSummary;
  fullGate: FrontendFullGateDiagnostics;
  metricSummaries: FrontendMetricSummary[];
  flows: FrontendFlowResult[];
  apiProbes: FrontendApiProbeResult[];
  dominantCosts: Array<{
    flowId: string;
    stepId: string;
    route: string;
    durationMs: number;
    dominantSegment: keyof FrontendTimeSegments;
    dominantMs: number;
    topRequest?: { url: string; totalMs: number; transferBytes: number };
  }>;
}

export interface FrontendBenchmarkRunResult {
  /** Production bytes observed around samples; absent on legacy/dev reports. */
  frontendBuild?: FrontendBuildEvidence;
  suite: "frontend-ux";
  runId: string;
  startedAt: string;
  workspaceId: string;
  projectId?: string;
  actorId?: string;
  surface: AgentSurface;
  reps: number;
  scenarioCount: number;
  spanCount: number;
  failedScenarioCount: number;
  scenarios: FrontendScenarioPayload[];
  frontend: FrontendBenchmarkReport;
  report: LatencyReport;
  reportCommand: string;
  reportPath?: string;
  spans: LatencySpanRecord[];
}
