import { evaluateL2ReleaseEvidence } from "../l2/report.js";
import { L2_ARM_IDS, L2_STATS_VERSION, type L2CellOutcome } from "../l2/types.js";
import { computeL2ArmContrast } from "../l2/stats.js";
import { summarizeFrontendMetric } from "../frontend/stats.js";
import { LATENCY_BUNDLE_FRAME_UNIT } from "./measurements-map.js";
import type { SystemEvalMeasurement } from "./score.js";
import { SYSTEM_EVAL_SPEC } from "./spec.js";

/** Admission changes the evidence contract, never the frozen optimization reward. */
export const SYSTEM_EVAL_ADMISSION_VERSION = "serai.system-eval-admission.v1" as const;
export type SystemEvalTruthSource = "l2" | "webBudget" | "coldStart" | "hookLatency" | "benchLatency" | "frontend";
export type SystemEvalEvidenceSource = "micro" | "latency" | "quality" | SystemEvalTruthSource;

function freezeMeaning<T>(value: T): T {
  if (value && typeof value === "object") {
    Object.freeze(value);
    for (const child of Object.values(value)) freezeMeaning(child);
  }
  return value;
}

/** Changes to these cohorts/estimators need a new meaning version, not a new baseline. */
export const SYSTEM_EVAL_SOURCE_CONTRACTS: Readonly<Record<SystemEvalEvidenceSource, string>> = Object.freeze({
  micro: "token-micro.demo-rendered-mean-median.v1",
  latency: "latency-micro.demo-bundle-frame-p50.v1",
  quality: "quality.public-l0-and-rich-l1-replay.v1",
  l2: "l2.standing-incumbent-vs-off.stats-v1.held-out.v1",
  webBudget: "web.next-build-app-layout-observed-bytes.v1",
  coldStart: "cli.session-start.demo-built-launcher.linear-p50.v1",
  hookLatency: "cli.hook-prompt.demo-built-and-inprocess.upper-index-p50.v1",
  benchLatency: "cli.standard-eleven-scenarios.bundle-frame-arithmetic-mean.v1",
  frontend: "frontend.full-route-profile-cache-api.flow-load-nearest-rank-p50.v1"
});

export const SYSTEM_EVAL_STANDARD_LATENCY_SCENARIOS = Object.freeze([
  "store.hydrate-flush", "context.bundle-frame", "retrieval.local",
  "retrieval.mem0-vector-boot", "retrieval.host-vector-cache-boot",
  "hook.session-start", "hook.pretool-allow", "hook.pretool-needs-approval",
  "hook.posttool-record", "tool.invoke-read", "tool.invoke-gated-write"
] as const);

/** Reviewed counterparts of the native full-gate browser defaults, independent of a report. */
export const SYSTEM_EVAL_FRONTEND_PROFILES = freezeMeaning([
  { name: "desktop", viewport: { width: 1440, height: 1000 }, mobile: false, deviceScaleFactor: 1, reducedMotion: false, cpuThrottleRate: 1, network: null },
  { name: "mobile", viewport: { width: 390, height: 844 }, mobile: true, deviceScaleFactor: 3, reducedMotion: false, cpuThrottleRate: 1, network: null },
  { name: "reduced-motion", viewport: { width: 1440, height: 1000 }, mobile: false, deviceScaleFactor: 1, reducedMotion: true, cpuThrottleRate: 1, network: null },
  { name: "throttled", viewport: { width: 390, height: 844 }, mobile: true, deviceScaleFactor: 3, reducedMotion: true, cpuThrottleRate: 4,
    network: { latencyMs: 120, downloadThroughputBytesPerSec: 209715, uploadThroughputBytesPerSec: 96000 } }
] as const);

/** The release fixture is selected independently of the report being admitted. */
export const SYSTEM_EVAL_FRONTEND_SCOPE = Object.freeze({
  workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex"
});

export const SYSTEM_EVAL_COLD_START_CONFIG = Object.freeze({
  iterations: 12, warmup: 2, percentile: "linear-interpolation.v1", fixture: "demo-session-start.v1"
});
export const SYSTEM_EVAL_HOOK_LATENCY_CONFIG = Object.freeze({
  iterations: 40, warmup: 5, hotPathIterations: 300, hotPathWarmup: 30,
  percentile: "upper-index.v1", fixture: "augmented-demo-hooks.v1"
});

export interface SystemEvalFrontendCohort {
  routes: readonly { id: string; path: string; sourceFile: string; origin: string; authState: string }[];
  probes: readonly { id: string; path: string; source: string; routeIds: readonly string[] }[];
  scope: { workspaceId: string; projectId?: string; actorId?: string };
}

const SOURCE_KEYS: Readonly<Record<SystemEvalEvidenceSource, readonly string[]>> = Object.freeze({
  micro: ["token_micro_mean", "token_micro_median", "token_micro_survived"],
  latency: ["latency_micro_p50"],
  quality: ["l0_composite", "l1_never_used_rate", "l1_hint_hit_rate", "l1_bad_hint_rate"],
  l2: ["l2_ktok_uncached", "l2_u", "l2_delta_success_pp"],
  webBudget: ["web_first_load_js_kb"],
  coldStart: ["cli_cold_start_p50"],
  hookLatency: ["cli_hook_warm_p50", "cli_hook_hotpath_p50"],
  benchLatency: ["latency_bundle_frame_avg"],
  frontend: ["web_lcp_p50", "web_ttfb_p50"]
});

export interface SystemEvalAdmissionObligation {
  id: string;
  source: SystemEvalEvidenceSource;
  required: true;
  meaningVersion: string;
  keys: string[];
  status: "satisfied" | "missing" | "invalid" | "failed";
  reasons: string[];
}

export interface SystemEvalAdmission {
  schemaVersion: typeof SYSTEM_EVAL_ADMISSION_VERSION;
  rewardVersion: string;
  complete: boolean;
  obligations: SystemEvalAdmissionObligation[];
  unmetObligations: string[];
  limits: string[];
}

export interface SystemEvalAdmissionInput {
  reports: Partial<Record<SystemEvalTruthSource, unknown>>;
  mapped: Partial<Record<SystemEvalTruthSource, SystemEvalMeasurement>>;
  measurement: SystemEvalMeasurement;
  token: { meanTokens: number; medianTokens: number; allSurvived: boolean };
  latency: { p50Ms: number } | null;
  quality: {
    floors: Record<string, number | boolean>;
    invariants: Record<string, string>;
    coverage: Record<string, number>;
    collectors: Record<string, { enabled: boolean; status: string; provenance?: string; reason?: string }>;
  };
  identityReasons?: Partial<Record<SystemEvalEvidenceSource, readonly string[]>>;
  /** Discovered from the current candidate's source, never read out of its report. */
  frontendCohort?: SystemEvalFrontendCohort;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

function records(value: unknown): Array<Record<string, unknown>> | undefined {
  if (!Array.isArray(value) || value.some((item) => !record(item))) return undefined;
  return value as Array<Record<string, unknown>>;
}

function finite(value: unknown): value is number { return typeof value === "number" && Number.isFinite(value); }
function nonnegative(value: unknown): value is number { return finite(value) && value >= 0; }
function positiveInteger(value: unknown): value is number { return finite(value) && Number.isInteger(value) && value > 0; }
function text(value: unknown): value is string { return typeof value === "string" && value.trim().length > 0; }
function hasOwn(value: object, key: string): boolean { return Object.prototype.hasOwnProperty.call(value, key); }
function sha256(value: unknown): boolean { return typeof value === "string" && /^[a-f0-9]{64}$/.test(value); }

function requireCondition(reasons: string[], condition: unknown, message: string): void {
  if (!condition) reasons.push(message);
}

function requireNoError(report: Record<string, unknown>, reasons: string[]): void {
  requireCondition(reasons, hasOwn(report, "error") && report.error === null,
    "error must be explicitly null; removing a failure field is not successful execution");
}

function timingSummary(value: unknown, fields: readonly string[], minimumSamples: number, path: string, reasons: string[]): void {
  const summary = record(value);
  requireCondition(reasons, summary && positiveInteger(summary.n) && summary.n >= minimumSamples,
    `${path}.n must be an integer of at least ${minimumSamples}`);
  for (const field of fields) requireCondition(reasons, nonnegative(summary?.[field]), `${path}.${field} must be a finite nonnegative measurement`);
  const ordered = fields.filter((field) => field !== "mean").map((field) => summary?.[field]);
  if (ordered.every(nonnegative)) {
    requireCondition(reasons, ordered.every((value, index) => index === 0 || value >= (ordered[index - 1] as number)),
      `${path} quantiles are not ordered`);
  }
}

function coldStartShape(report: Record<string, unknown>, reasons: string[]): void {
  requireCondition(reasons, report.scenario === "cli.session-start", "scenario must be cli.session-start");
  requireCondition(reasons, record(report.cold)?.ok === true, "cold.ok must affirm a successful built session-start");
  requireCondition(reasons, nonnegative(record(report.cold)?.ms), "cold.ms must be a finite nonnegative measurement");
  requireCondition(reasons, positiveInteger(report.stdoutBytes), "stdoutBytes must prove a nonempty session-start response");
  requireCondition(reasons, typeof report.entry === "string" && /(?:^|[/\\])apps[/\\]cli[/\\]dist[/\\]hub-launcher\.mjs$/.test(report.entry),
    "entry must identify the built CLI package launcher");
  requireNoError(report, reasons);
  const config = record(report.measurementConfig);
  requireCondition(reasons, config && Object.entries(SYSTEM_EVAL_COLD_START_CONFIG).every(([key, value]) => config[key] === value) &&
    record(report.warm)?.n === config.iterations,
    "measurementConfig must match the twelve-sample/two-warmup demo session-start cohort and linear percentile estimator");
  timingSummary(report.warm, ["min", "p50", "p90", "p95", "max", "mean"], 10, "warm", reasons);
}

function hookLatencyShape(report: Record<string, unknown>, reasons: string[]): void {
  requireCondition(reasons, report.scenario === "cli.hook-latency", "scenario must be cli.hook-latency");
  requireCondition(reasons, report.entry === "apps/cli/bin/dev-hook.mjs", "entry must identify the installed hook launcher");
  requireCondition(reasons, report.zeroNetwork === true, "zeroNetwork must affirm successful offline hook execution");
  requireNoError(report, reasons);
  const freshness = record(report.freshness);
  requireCondition(reasons, freshness && (freshness.expectedMode === "bundle" || freshness.expectedMode === "dist"),
    "freshness.expectedMode must identify a built hook entrypoint");
  requireCondition(reasons, freshness && (freshness.expectedMode === "bundle" ? freshness.bundleFresh === true : freshness.distFresh === true),
    "the selected built hook entrypoint must affirm freshness");
  const config = record(report.measurementConfig);
  requireCondition(reasons, config && Object.entries(SYSTEM_EVAL_HOOK_LATENCY_CONFIG).every(([key, value]) => config[key] === value) &&
    record(report.warm)?.n === config.iterations && record(report.hotPath)?.n === config.hotPathIterations,
    "measurementConfig must match the default augmented-demo hook warmup/sample cohort and upper-index percentile estimator");
  timingSummary(report.warm, ["min", "p50", "p90", "p99", "max"], 20, "warm", reasons);
  timingSummary(report.hotPath, ["p50", "p99"], 100, "hotPath", reasons);
}

function benchLatencyShape(report: Record<string, unknown>, reasons: string[]): void {
  requireCondition(reasons, report.suite === "standard", "suite must be the standard eleven-scenario cohort");
  requireCondition(reasons, Object.entries(SYSTEM_EVAL_FRONTEND_SCOPE).every(([key, value]) => report[key] === value) && report.surface === "codex",
    "standard latency scope must identify the frozen demo workspace/project/actor and codex surface");
  const config = record(report.measurementConfig);
  requireCondition(reasons, config?.version === "serai.standard-latency-inputs.v1" && config.runtimeMode === "demo" &&
    config.warmupPasses === 1 && sha256(config.datasetDigest) && sha256(config.tuningDigest),
    "measurementConfig must identify the demo dataset/tuning and one warmup pass for the standard latency cohort");
  requireCondition(reasons, report.failedScenarioCount === 0, "failedScenarioCount must be explicitly zero");
  requireCondition(reasons, positiveInteger(report.reps), "reps must be a positive integer");
  const scenarios = records(report.scenarios);
  requireCondition(reasons, scenarios && report.scenarioCount === scenarios.length, "scenarioCount must match every raw scenario result");
  const expected = new Set<string>(SYSTEM_EVAL_STANDARD_LATENCY_SCENARIOS);
  const seen = new Set<string>();
  for (const scenario of scenarios ?? []) {
    const coordinate = `${String(scenario.name)}:${String(scenario.rep)}`;
    requireCondition(reasons, text(scenario.name) && expected.has(scenario.name) &&
      Number.isInteger(scenario.rep) && (scenario.rep as number) >= 0 && (scenario.rep as number) < (report.reps as number) &&
      !seen.has(coordinate), "raw scenarios contain an unknown, duplicate, or invalid cohort coordinate");
    seen.add(coordinate);
    requireCondition(reasons, scenario.status === "ok" && !scenario.error, "every raw standard scenario must succeed");
  }
  requireCondition(reasons, scenarios && positiveInteger(report.reps) && scenarios.length === expected.size * report.reps,
    "the standard scenario/repetition cohort is incomplete");
  const body = record(report.report);
  const spans = records(body?.spans);
  requireCondition(reasons, text(report.runId) && body?.sessionRef === report.runId,
    "raw latency sessionRef must match the enclosing runId");
  requireCondition(reasons, spans && spans.length > 0 && report.spanCount === spans.length,
    "spanCount must match the complete raw latency span report");
  const spanById = new Map<string, Record<string, unknown>>();
  for (const span of spans ?? []) {
    requireCondition(reasons, span.status === "ok" && nonnegative(span.durationMs), "every raw latency span must succeed with a finite nonnegative duration");
    requireCondition(reasons, text(span.spanId) && !spanById.has(span.spanId), "raw latency span ids must be present and unique");
    if (text(span.spanId)) spanById.set(span.spanId, span);
    requireCondition(reasons, span.parentSpanId === undefined || text(span.parentSpanId), "raw latency parent span ids must be absent or nonempty");
  }
  const roots = spans?.filter((span) => span.parentSpanId === undefined) ?? [];
  const rootsByCoordinate = new Map<string, Record<string, unknown>>();
  for (const root of roots) {
    const metadata = record(root.metadata);
    const coordinate = `${String(metadata?.scenario)}:${String(metadata?.rep)}`;
    requireCondition(reasons, root.unitKind === "benchmark" && metadata && text(metadata.scenario) && expected.has(metadata.scenario) &&
      root.unitName === `bench-latency.${metadata.scenario}` && metadata.suite === report.suite && metadata.runId === report.runId &&
      Number.isInteger(metadata.rep) && (metadata.rep as number) >= 0 && (metadata.rep as number) < (report.reps as number) &&
      !rootsByCoordinate.has(coordinate), "each raw latency root must identify one unique standard scenario/repetition in this run");
    requireCondition(reasons, metadata?.droppedSpans === undefined || metadata.droppedSpans === 0,
      "raw latency roots must not report dropped spans");
    rootsByCoordinate.set(coordinate, root);
  }
  requireCondition(reasons, positiveInteger(report.reps) && roots.length === expected.size * report.reps &&
    rootsByCoordinate.size === seen.size && [...seen].every((coordinate) => rootsByCoordinate.has(coordinate)),
    "every standard scenario/repetition must have exactly one matching raw benchmark root");
  const rootSpanCounts = new Map<string, number>();
  for (const span of spans ?? []) {
    let root: Record<string, unknown> | undefined = span;
    const ancestors = new Set<string>();
    while (root && text(root.parentSpanId) && !ancestors.has(root.parentSpanId)) {
      ancestors.add(root.parentSpanId);
      root = spanById.get(root.parentSpanId);
    }
    const valid = root && root.parentSpanId === undefined && text(root.spanId) && roots.includes(root);
    requireCondition(reasons, valid, "every raw latency span must join an existing benchmark root without parent cycles");
    if (valid && root && text(root.spanId)) rootSpanCounts.set(root.spanId, (rootSpanCounts.get(root.spanId) ?? 0) + 1);
  }
  const traceIds = new Set<string>();
  for (const scenario of scenarios ?? []) {
    const root = rootsByCoordinate.get(`${String(scenario.name)}:${String(scenario.rep)}`);
    requireCondition(reasons, text(scenario.traceId) && !traceIds.has(scenario.traceId), "raw scenario trace ids must be present and unique");
    if (text(scenario.traceId)) traceIds.add(scenario.traceId);
    requireCondition(reasons, root && text(root.spanId) && positiveInteger(scenario.spanCount) && scenario.spanCount === rootSpanCounts.get(root.spanId),
      "each scenario spanCount must account for every receipt under its matching root");
    requireCondition(reasons, root && nonnegative(root.durationMs) && nonnegative(scenario.totalMs) &&
      Math.abs(root.durationMs - scenario.totalMs) <= 0.001000001,
      "each scenario totalMs must agree with its matching root duration");
  }
  const observed = roots.filter((span) => span.unitKind === "benchmark" && span.unitName === LATENCY_BUNDLE_FRAME_UNIT);
  const aggregates = records(body?.aggregates)?.filter((row) => row.unitName === LATENCY_BUNDLE_FRAME_UNIT);
  requireCondition(reasons, observed && positiveInteger(report.reps) && observed.length === report.reps,
    "bundle-frame aggregate must be backed by one executed benchmark span per repetition");
  requireCondition(reasons, aggregates?.length === 1 && aggregates[0]?.unitKind === "benchmark",
    "bundle-frame aggregate must appear exactly once as a benchmark measurement");
  if (observed?.length && observed.every((span) => nonnegative(span.durationMs)) && aggregates?.length === 1) {
    const aggregate = aggregates[0]!;
    const average = observed.reduce((sum, span) => sum + (span.durationMs as number), 0) / observed.length;
    // Published spans are rounded to 0.001 ms; allow only that reporting precision.
    requireCondition(reasons, aggregate.count === observed.length && nonnegative(aggregate.avgMs) && Math.abs(aggregate.avgMs - average) <= 0.001000001,
      "bundle-frame average/count does not agree with its observed spans within 0.001 ms reporting precision");
  }
}

function sameStringSet(value: unknown, expected: readonly string[]): boolean {
  return Array.isArray(value) && value.length === expected.length && new Set(value).size === value.length &&
    value.every((item) => typeof item === "string" && expected.includes(item));
}

function frontendProfileShape(frontend: Record<string, unknown>, reasons: string[]): void {
  const browser = record(frontend.browser);
  const viewport = record(browser?.viewport);
  requireCondition(reasons, browser?.name === "chromium" && browser.headless === true && viewport?.width === 1440 && viewport?.height === 1000,
    "browser must use the frozen headless Chromium/default viewport cohort");
  const profiles = records(browser?.profiles);
  requireCondition(reasons, profiles?.length === SYSTEM_EVAL_FRONTEND_PROFILES.length, "browser profiles must include exactly the four full-gate profiles");
  for (const expected of SYSTEM_EVAL_FRONTEND_PROFILES) {
    const matches = profiles?.filter((profile) => profile.name === expected.name);
    const profile = matches?.[0];
    const actualViewport = record(profile?.viewport);
    const network = record(profile?.network);
    requireCondition(reasons, matches?.length === 1 && profile?.mobile === expected.mobile && profile.deviceScaleFactor === expected.deviceScaleFactor &&
      actualViewport?.width === expected.viewport.width && actualViewport?.height === expected.viewport.height &&
      (profile?.reducedMotion ?? false) === expected.reducedMotion && (profile?.cpuThrottleRate ?? 1) === expected.cpuThrottleRate &&
      (expected.network === null ? profile?.network === undefined || profile.network === null :
        network?.latencyMs === expected.network.latencyMs && network.downloadThroughputBytesPerSec === expected.network.downloadThroughputBytesPerSec &&
        network.uploadThroughputBytesPerSec === expected.network.uploadThroughputBytesPerSec),
      `browser profile ${expected.name} does not match its frozen viewport/motion/CPU/network meaning`);
  }
  const evidence = record(frontend.evidence);
  requireCondition(reasons, sameStringSet(evidence?.profiles, SYSTEM_EVAL_FRONTEND_PROFILES.map((profile) => profile.name)),
    "evidence profiles must match the complete named profile cohort");
  requireCondition(reasons, sameStringSet(evidence?.cacheModes, ["cold", "warm"]), "evidence must contain exactly the cold and warm cache cohorts");
}

function scopedFrontendProbePath(path: string, scope: SystemEvalFrontendCohort["scope"]): string | undefined {
  // Match the producer's append-if-missing behavior, but refuse a discovered
  // path that conflicts with the independently selected measurement scope.
  if (!path.startsWith("/") || path.startsWith("//")) return undefined;
  const url = new URL(path, "http://benchmark.local");
  if (url.origin !== "http://benchmark.local" || url.hash) return undefined;
  for (const key of ["workspaceId", "projectId", "actorId"] as const) {
    const value = scope[key];
    const existing = url.searchParams.getAll(key);
    if (existing.length > 1 || (existing.length === 1 && existing[0] !== value)) return undefined;
    if (value !== undefined && existing.length === 0) url.searchParams.set(key, value);
  }
  return `${url.pathname}${url.search}`;
}

function frontendShape(report: Record<string, unknown>, reasons: string[], cohort: SystemEvalFrontendCohort | undefined): void {
  const frontend = record(report.frontend) ?? report;
  frontendProfileShape(frontend, reasons);
  requireCondition(reasons, cohort && cohort.routes.length > 0 && cohort.probes.length > 0,
    "the expected frontend route/API cohort must be independently discovered from current source");
  const fullGate = record(frontend.fullGate);
  requireCondition(reasons, fullGate?.ready === true && Array.isArray(fullGate.reasons) && fullGate.reasons.length === 0,
    "fullGate must affirm readiness with no unmet obligations");
  requireCondition(reasons, Array.isArray(fullGate?.failureSamples) && fullGate.failureSamples.length === 0,
    "fullGate.failureSamples must explicitly retain zero failures");
  const flows = records(frontend.flows);
  const probes = records(frontend.apiProbes);
  if (cohort) {
    requireCondition(reasons, cohort.scope && text(cohort.scope.workspaceId) &&
      ["workspaceId", "projectId", "actorId"].every((key) => report[key] === cohort.scope[key as keyof typeof cohort.scope]),
      "frontend scope must match the independently selected workspace/project/actor fixture");
    const expectedRoutes = new Map(cohort.routes.map((route) => [route.id, route]));
    const observedRouteIds = new Set<string>();
    requireCondition(reasons, expectedRoutes.size === cohort.routes.length, "independently discovered route identities must be unique");
    for (const flow of flows ?? []) {
      const route = record(flow.route);
      const expected = typeof route?.id === "string" ? expectedRoutes.get(route.id) : undefined;
      if (typeof route?.id === "string") observedRouteIds.add(route.id);
      requireCondition(reasons, expected && route && ["id", "path", "sourceFile", "origin", "authState"].every((key) => route[key] === expected[key as keyof typeof expected]),
        "flow route identity does not match the independently discovered route cohort");
    }
    requireCondition(reasons, observedRouteIds.size === expectedRoutes.size && [...expectedRoutes.keys()].every((id) => observedRouteIds.has(id)),
      "frontend flows omit or add an independently required route");
    const expectedProbes = new Map(cohort.probes.map((probe) => [probe.id, probe]));
    requireCondition(reasons, expectedProbes.size === cohort.probes.length && probes?.length === expectedProbes.size,
      "raw API probe membership must match the independently discovered probe cohort");
    for (const probe of probes ?? []) {
      const expected = typeof probe.id === "string" ? expectedProbes.get(probe.id) : undefined;
      requireCondition(reasons, expected && cohort.scope && probe.path === scopedFrontendProbePath(expected.path, cohort.scope) &&
        probe.source === expected.source && sameStringSet(probe.routeIds, expected.routeIds),
        "API probe identity/source/routes do not match the independently discovered cohort");
    }
  }
  const reps = record(frontend.evidence)?.reps;
  requireCondition(reasons, positiveInteger(reps) && report.reps === reps,
    "frontend repetitions must be a positive integer matching the captured run");
  const flowIds = new Set<string>();
  const flowCoordinates = new Set<string>();
  const stepIds = new Set<string>();
  for (const flow of flows ?? []) {
    const route = record(flow.route);
    const coordinate = JSON.stringify([route?.id, flow.profile, flow.cacheMode, flow.rep]);
    requireCondition(reasons, text(flow.id) && !flowIds.has(flow.id) &&
      flow.id === `${String(flow.profile)}.${String(route?.id)}.r${String(flow.rep)}.${String(flow.cacheMode)}`,
      "frontend flow ids must be unique and bind their native route/profile/cache/repetition coordinate");
    if (text(flow.id)) flowIds.add(flow.id);
    requireCondition(reasons, positiveInteger(reps) && Number.isInteger(flow.rep) && (flow.rep as number) >= 0 && (flow.rep as number) < reps &&
      SYSTEM_EVAL_FRONTEND_PROFILES.some((profile) => profile.name === flow.profile) && ["cold", "warm"].includes(String(flow.cacheMode)) &&
      !flowCoordinates.has(coordinate), "frontend flows must contain one unique route/profile/cache/repetition coordinate");
    flowCoordinates.add(coordinate);
    requireCondition(reasons, flow.status === "ok" && !flow.error && nonnegative(flow.durationMs),
      "every raw frontend flow must succeed with a finite nonnegative duration");
    const steps = records(flow.steps);
    requireCondition(reasons, steps && (steps.length === 2 || steps.length === 3) && steps[0]?.kind === "load" &&
      steps[1]?.kind === "interaction" && (steps.length === 2 || steps[2]?.kind === "soft-nav"),
      "every frontend flow must retain its mandatory load and interaction receipts and any observed soft navigation");
    const softNavigation = record(flow.softNavigation);
    const softSteps = steps?.filter((step) => step.kind === "soft-nav") ?? [];
    requireCondition(reasons, softNavigation && (
      softNavigation.status === "attempted"
        ? text(softNavigation.targetRoute) && softNavigation.reason === undefined && softSteps.length === 1 && softSteps[0]?.targetRoute === softNavigation.targetRoute
        : softNavigation.status === "not-attempted" && softSteps.length === 0 && (
          softNavigation.reason === "no-same-origin-next-route" && softNavigation.targetRoute === null ||
          softNavigation.reason === "target-not-present" && text(softNavigation.targetRoute)
        )
    ), "every frontend flow must account for its soft-navigation attempt with a matching receipt or explicit absence reason");
    const routeIndex = cohort?.routes.findIndex((expected) => expected.id === route?.id) ?? -1;
    if (cohort && routeIndex >= 0) {
      const nextRoute = cohort.routes.length > 1 ? cohort.routes[(routeIndex + 1) % cohort.routes.length] : undefined;
      const sameOriginNext = nextRoute && nextRoute.origin === route?.origin ? nextRoute : undefined;
      requireCondition(reasons, sameOriginNext
        ? softNavigation?.targetRoute === sameOriginNext.path && softNavigation.reason !== "no-same-origin-next-route"
        : softNavigation?.status === "not-attempted" && softNavigation.targetRoute === null && softNavigation.reason === "no-same-origin-next-route",
      "soft-navigation target and absence reason must match the independently discovered next same-origin route");
    }
    for (const step of steps ?? []) {
      requireCondition(reasons, text(step.id) && !stepIds.has(step.id) && step.id === `${String(flow.id)}.${String(step.kind)}` &&
        step.route === route?.path && step.profile === flow.profile && step.cacheMode === flow.cacheMode,
        "frontend step ids and route/profile/cache must bind each receipt to its parent flow");
      if (text(step.id)) stepIds.add(step.id);
      requireCondition(reasons, step.status === "ok" && !step.error && nonnegative(step.durationMs) &&
        ["consoleErrors", "pageErrors", "requestFailures"].every((key) => Array.isArray(step[key]) && step[key].length === 0),
        "every raw frontend step must affirm success with finite duration and explicit empty failure arrays");
      if (step.kind === "interaction") requireCondition(reasons, text(step.interactionAction),
        "the mandatory frontend interaction must identify its executed action");
    }
  }
  requireCondition(reasons, cohort && flows && positiveInteger(reps) &&
    flows.length === cohort.routes.length * SYSTEM_EVAL_FRONTEND_PROFILES.length * 2 * reps && flowCoordinates.size === flows.length,
    "the independently required frontend route/profile/cache/repetition cohort is incomplete");
  const plannedProbes = record(record(frontend.evidence)?.apiProbes)?.plannedCount;
  requireCondition(reasons, probes && positiveInteger(plannedProbes) && probes.length === plannedProbes,
    "apiProbes must contain every planned raw probe, not just a coverage summary");
  const ids = new Set<string>();
  for (const probe of probes ?? []) {
    requireCondition(reasons, text(probe.id) && !ids.has(probe.id), "API probe ids must be present and unique");
    if (text(probe.id)) ids.add(probe.id);
    requireCondition(reasons, probe.status === "ok" && !probe.error && nonnegative(probe.durationMs) && nonnegative(probe.ttfbMs),
      "every raw API probe must succeed with finite timings");
    requireCondition(reasons, Number.isInteger(probe.httpStatus) && (probe.httpStatus as number) >= 100 && (probe.httpStatus as number) < 500,
      "every raw API probe must retain an observed non-server-error HTTP status");
  }
  const summaries = records(frontend.metricSummaries);
  for (const vital of ["LCP", "TTFB"]) {
    const values: number[] = [];
    for (const flow of flows ?? []) {
      const loadSteps = records(flow.steps)?.filter((step) => step.kind === "load");
      const value = loadSteps?.length === 1 ? record(loadSteps[0]?.webVitals)?.[vital] : undefined;
      requireCondition(reasons, nonnegative(value), `${vital} must be observed at the load step of every required flow`);
      if (nonnegative(value)) values.push(value);
    }
    const rows = summaries?.filter((row) => row.metric === `web-vital.${vital}`);
    requireCondition(reasons, rows?.length === 1, `${vital} must have exactly one global summary`);
    const observed = summarizeFrontendMetric(`web-vital.${vital}`, "ms", values);
    const row = rows?.[0];
    if (observed && row) {
      requireCondition(reasons, row.unit === "ms" && row.flowId === undefined && row.stepId === undefined,
        `${vital} must use the global flow-load estimator in milliseconds`);
      for (const field of ["count", "min", "mean", "p50", "p90", "p95", "p99", "max"] as const) {
        requireCondition(reasons, row[field] === observed[field], `${vital}.${field} must replay from every raw flow-load observation`);
      }
    } else reasons.push(`${vital} has no complete replayable observations`);
  }
}

function l2ObservationShape(body: Record<string, unknown>, reasons: string[]): void {
  const initialReasons = reasons.length;
  const cells = records(body.cells);
  const arms = body.arms;
  requireCondition(reasons, text(body.runId) && Number.isSafeInteger(body.seed) && positiveInteger(body.reps),
    "L2 runId, seed and repetition count must identify the native run");
  requireCondition(reasons, Array.isArray(arms) && arms.includes("hub-incumbent") && arms.includes("hub-off") &&
    arms.every((arm) => L2_ARM_IDS.includes(arm)), "L2 arms must include the standing incumbent/off contrast and only native arms");
  requireCondition(reasons, cells?.length, "L2 cells must be nonempty native observations");
  const ids = new Set<string>();
  const taskLabels = new Map<string, string>();
  for (const cell of cells ?? []) {
    requireCondition(reasons, text(cell.cellId) && !ids.has(cell.cellId) &&
      cell.cellId === `${String(body.runId)}:${String(cell.taskId)}:${String(cell.arm)}:r${String(cell.rep)}`,
      "L2 cell ids must be unique and bind the native run/task/arm/repetition coordinate");
    if (text(cell.cellId)) ids.add(cell.cellId);
    requireCondition(reasons, ["success", "failure", "timeout"].includes(String(cell.outcome)) &&
      typeof cell.success === "boolean" && cell.success === (cell.outcome === "success"),
      "L2 success must be an observed boolean consistent with a scored native outcome");
    requireCondition(reasons, ["fact-recall", "needle-retrieval", "procedure", "anti-pattern", "convention", "synthesis", "abstention", "conflict"].includes(String(cell.family)) &&
      (cell.stratum === "presence" || cell.stratum === "quality"), "L2 cells require native task family and stratum labels");
    const label = `${String(cell.family)}:${String(cell.stratum)}`;
    requireCondition(reasons, !taskLabels.has(String(cell.taskId)) || taskLabels.get(String(cell.taskId)) === label,
      "L2 family/stratum must agree across every observation of a task");
    taskLabels.set(String(cell.taskId), label);
    requireCondition(reasons, nonnegative(cell.durationMs) && typeof cell.retried === "boolean" &&
      (cell.groundTruthReadObserved === null || typeof cell.groundTruthReadObserved === "boolean") &&
      Array.isArray(cell.evidence) && cell.evidence.every((item) => typeof item === "string"),
      "L2 cells require native execution observations and checker evidence");
    requireCondition(reasons, nonnegative(cell.ktokInjectedUncached) && nonnegative(cell.ktokInjectedCached),
      "every L2 cell must observe both finite nonnegative token terms; missing usage cannot certify utility");
    if (cell.arm === "hub-off") requireCondition(reasons, cell.ktokInjectedUncached === 0 && cell.ktokInjectedCached === 0,
      "L2 hub-off observations must have zero hub-injected token usage");
  }
  if (reasons.length !== initialReasons || !cells) return;
  const headline = record(body.hubLift);
  requireCondition(reasons, headline && Array.isArray(headline.arms) && headline.arms.length === 2 &&
    headline.arms[0] === "hub-incumbent" && headline.arms[1] === "hub-off",
    "L2 hubLift must identify the standing incumbent/off contrast");
  if (!headline) return;
  try {
    const observed = computeL2ArmContrast(cells as unknown as L2CellOutcome[], ["hub-incumbent", "hub-off"], { seed: body.seed as number });
    requireCondition(reasons, observed.tokenEvidence === "complete", "L2 standing contrast requires complete raw token observations");
    for (const field of ["tasksCompared", "deltaSuccessPp", "deltaKtokUncached", "deltaKtokCached", "u"] as const) {
      requireCondition(reasons, finite(observed[field]) && headline[field] === observed[field],
        `L2 hubLift.${field} must replay from raw observations under stats-v1`);
    }
    const tokenEvidenceTasks = record(headline.tokenEvidenceTasks);
    requireCondition(reasons, tokenEvidenceTasks && Object.entries(observed.tokenEvidenceTasks).every(([key, value]) => tokenEvidenceTasks[key] === value),
      "L2 hubLift.tokenEvidenceTasks must replay from raw observations under stats-v1");
    for (const field of ["tokenEvidence", "deltaSuccessPpCi90", "uCi90", "signFlipP", "signFlipExact", "excludedCells", "tokenGapCells"] as const) {
      requireCondition(reasons, JSON.stringify(headline[field]) === JSON.stringify(observed[field]),
        `L2 hubLift.${field} must replay from raw observations under stats-v1`);
    }
  } catch { reasons.push("L2 standing contrast cannot be replayed from raw observations"); }
}

function truthShape(source: SystemEvalTruthSource, report: unknown, reasons: string[], frontendCohort: SystemEvalFrontendCohort | undefined): void {
  const body = record(report);
  if (!body) { reasons.push("required source report is absent or not an object"); return; }
  if (body.schemaVersion !== undefined && body.schemaVersion !== `serai.system-eval.${source}.v1`) {
    reasons.push("unrecognized report schema; foreign artifacts cannot inherit this source's obligations");
  }
  if (source === "coldStart") coldStartShape(body, reasons);
  if (source === "hookLatency") hookLatencyShape(body, reasons);
  if (source === "benchLatency") benchLatencyShape(body, reasons);
  if (source === "frontend") frontendShape(body, reasons, frontendCohort);
  if (source === "l2") {
    // Pin the interpretation, not merely the producer's latest version. A
    // future L2 version needs an explicit admission/lineage review of its own.
    requireCondition(reasons, body.statsVersion === "stats-v1" && L2_STATS_VERSION === "stats-v1",
      "statsVersion must be stats-v1; a different estimator cannot inherit the frozen reward");
    try { reasons.push(...evaluateL2ReleaseEvidence(body).reasons); }
    catch { reasons.push("L2 release cohort has malformed structure"); }
    l2ObservationShape(body, reasons);
  }
  // The web source has its own current-byte/provenance verifier; admission also
  // requires its verified mapped value below and the bound source envelope.
}

function explicitFailure(value: unknown): boolean {
  const item = record(value);
  if (!item) return false;
  if (item.ok === false || item.zeroNetwork === false || item.error || record(item.cold)?.ok === false ||
    (finite(item.failedScenarioCount) && item.failedScenarioCount > 0)) return true;
  const frontend = record(item.frontend) ?? item;
  const body = record(item.report) ?? item;
  const stepFailure = records(frontend.flows)?.some((flow) => records(flow.steps)?.some((step) =>
    step.status === "error" || step.status === "failed" || Boolean(step.error) ||
    ["consoleErrors", "pageErrors", "requestFailures"].some((key) => Array.isArray(step[key]) && step[key].length > 0)
  ));
  const serverFailure = records(frontend.apiProbes)?.some((probe) => finite(probe.httpStatus) && probe.httpStatus >= 500);
  return Boolean(stepFailure || serverFailure) || [item.scenarios, body.spans, frontend.flows, frontend.apiProbes].some((rows) =>
    records(rows)?.some((row) => row.status === "error" || row.status === "failed" || Boolean(row.error))
  );
}

export function assessSystemEvalAdmission(input: SystemEvalAdmissionInput): SystemEvalAdmission {
  const obligations: SystemEvalAdmissionObligation[] = [];
  for (const source of Object.keys(SOURCE_KEYS) as SystemEvalEvidenceSource[]) {
    const reasons = [...(input.identityReasons?.[source] ?? [])];
    let missing = false;
    let failed = false;
    let values: SystemEvalMeasurement;
    if (source === "micro") {
      values = { token_micro_mean: input.token.meanTokens, token_micro_median: input.token.medianTokens, token_micro_survived: input.token.allSurvived };
      requireCondition(reasons, typeof input.token.allSurvived === "boolean", "must-survive outcome must be an observed boolean");
    } else if (source === "latency") {
      missing = input.latency === null;
      values = input.latency ? { latency_micro_p50: input.latency.p50Ms } : {};
    } else if (source === "quality") {
      values = input.quality.floors;
      const collector = input.quality.collectors.quality;
      missing = !collector;
      failed = collector?.status === "failed";
      requireCondition(reasons, collector?.enabled === true, "required quality collector is missing or disabled");
      requireCondition(reasons, collector?.status === "ok", `required quality collector must succeed${collector?.reason ? `: ${collector.reason}` : ""}`);
      requireCondition(reasons, collector?.provenance === "measured", "quality floors require executed, measured collector provenance");
      requireCondition(reasons, sha256(input.quality.invariants["l0.public_corpus.digest"]), "the scored public corpus content identity is missing");
      for (const key of ["traces", "retrieval_rank", "skill_hints"]) {
        requireCondition(reasons, positiveInteger(input.quality.coverage[key]), `quality coverage ${key} must prove nonempty executed evidence`);
      }
      requireCondition(reasons, input.quality.floors.token_micro_survived === input.token.allSurvived,
        "repeated token must-survive observations disagree; a later source cannot erase an earlier failure");
    } else {
      const report = input.reports[source];
      missing = report === undefined || report === null;
      failed = explicitFailure(report);
      values = input.mapped[source] ?? {};
      truthShape(source, report, reasons, input.frontendCohort);
      if (failed) reasons.push("the required source reports an explicit execution failure");
    }
    for (const key of SOURCE_KEYS[source]) {
      const value = values[key];
      const valid = key === "token_micro_survived" ? typeof value === "boolean" :
        source === "l2" ? finite(value) : nonnegative(value);
      requireCondition(reasons, valid, `${key} is missing or invalid in its required source`);
      requireCondition(reasons, valid && input.measurement[key] === value,
        `${key} must equal the current observation from its required source`);
      if (source === "quality") requireCondition(reasons, finite(value) && value <= 1, `${key} must be a rate in [0,1]`);
    }
    const uniqueReasons = [...new Set(reasons)];
    obligations.push({
      id: `source.${source}`, source, required: true, meaningVersion: SYSTEM_EVAL_SOURCE_CONTRACTS[source],
      keys: [...SOURCE_KEYS[source]],
      status: uniqueReasons.length === 0 ? "satisfied" : missing ? "missing" : failed ? "failed" : "invalid",
      reasons: uniqueReasons
    });
  }
  const unmetObligations = obligations.filter((obligation) => obligation.status !== "satisfied").map((obligation) => obligation.id);
  return {
    schemaVersion: SYSTEM_EVAL_ADMISSION_VERSION,
    rewardVersion: SYSTEM_EVAL_SPEC.version,
    complete: unmetObligations.length === 0,
    obligations,
    unmetObligations,
    limits: [
      "Admission preserves the frozen scorer and its existing baselines; it never turns missing evidence into an observation.",
      "Legacy or unbound reports remain steering diagnostics. Source envelopes prove observed identity and stability, not an authenticated producer or filesystem isolation.",
      "CLI cold-start and hook distributions contain summaries, so individual timing samples cannot be replayed from these reports.",
      "Frontend release scope is selected independently; another workspace/project/actor fixture requires a reviewed cohort and an explicit history break.",
      "Governance and non-quality perf collectors are diagnostic-only; their optionality cannot supply or replace a release axis or floor.",
      "The current L2 producer remains single-fold and cannot meet runner-isolated held-out release obligations."
    ]
  };
}
