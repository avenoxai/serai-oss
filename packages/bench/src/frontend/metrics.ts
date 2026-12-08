import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import type { AgentSurface, LatencySpanRecord, LatencySpanStatus } from "@serai/core";
import type { buildFrontendLatencyReport } from "./report.js";
import { isFrontendFlowLifecycleVital, roundFrontendMetric } from "./stats.js";
import type {
  FrontendApiProbeResult,
  FrontendApiProbeSpec,
  FrontendBenchmarkEvidence,
  FrontendAssetWeight,
  FrontendBenchmarkOptions,
  FrontendBenchmarkProfile,
  FrontendBrowserMemory,
  FrontendCacheMode,
  FrontendFlowResult,
  FrontendNetworkRequest,
  FrontendNetworkTiming,
  FrontendScenarioPayload,
  FrontendTimeSegments,
  FrontendWebMode
} from "./types.js";

type BrowserEntry = {
  name?: string;
  entryType?: string;
  startTime?: number;
  duration?: number;
  value?: number;
  hadRecentInput?: boolean;
  renderStart?: number;
  blockingDuration?: number;
  processingStart?: number;
  responseStart?: number;
  responseEnd?: number;
  requestStart?: number;
  domInteractive?: number;
  domContentLoadedEventEnd?: number;
  loadEventEnd?: number;
  transferSize?: number;
  encodedBodySize?: number;
  decodedBodySize?: number;
  initiatorType?: string;
};

export type BrowserSnapshot = {
  now: number;
  href: string;
  readyState: string;
  entries: BrowserEntry[];
  seraiPerf: Array<{ kind?: string; name?: string; value?: number; durationMs?: number; route?: string }>;
  navigation: BrowserEntry[];
  resources: BrowserEntry[];
  memory?: FrontendBrowserMemory;
};

export type TrackedRequest = {
  requestId: string;
  url: string;
  method: string;
  type?: string;
  startNodeMs: number;
  requestTimestamp?: number;
  status?: number;
  responseNodeMs?: number;
  responseTimestamp?: number;
  rawTiming?: Record<string, unknown>;
  responseHeaders?: Record<string, unknown>;
  encodedBodyBytes?: number;
  transferBytes: number;
  failed?: string;
  endNodeMs?: number;
  longLived?: boolean;
};

export function compactUrl(url: string): string {
  if (url.startsWith("data:")) {
    const commaIndex = url.indexOf(",");
    const metadata = url.slice(5, commaIndex === -1 ? Math.min(url.length, 80) : commaIndex);
    return `data:${metadata || "inline"};<${url.length} chars>`;
  }
  return url.length > 2048 ? `${url.slice(0, 2048)}...<${url.length} chars>` : url;
}

function timingNumber(raw: Record<string, unknown> | undefined, key: string): number | undefined {
  const value = raw?.[key];
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function networkTiming(request: TrackedRequest): FrontendNetworkTiming {
  const totalMs = Math.max(0, (request.endNodeMs ?? request.responseNodeMs ?? performance.now()) - request.startNodeMs);
  const raw = request.rawTiming;
  const dnsStart = timingNumber(raw, "dnsStart");
  const dnsEnd = timingNumber(raw, "dnsEnd");
  const connectStart = timingNumber(raw, "connectStart");
  const connectEnd = timingNumber(raw, "connectEnd");
  const sslStart = timingNumber(raw, "sslStart");
  const sslEnd = timingNumber(raw, "sslEnd");
  const sendStart = timingNumber(raw, "sendStart");
  const sendEnd = timingNumber(raw, "sendEnd");
  const receiveHeadersEnd = timingNumber(raw, "receiveHeadersEnd");
  const queueMs = sendStart !== undefined ? Math.max(0, sendStart) : 0;
  const requestMs = sendStart !== undefined && sendEnd !== undefined ? Math.max(0, sendEnd - sendStart) : 0;
  const ttfbMs = receiveHeadersEnd !== undefined && sendEnd !== undefined ? Math.max(0, receiveHeadersEnd - sendEnd) : Math.max(0, (request.responseNodeMs ?? request.startNodeMs) - request.startNodeMs);
  return {
    queueMs: roundFrontendMetric(queueMs),
    dnsMs: roundFrontendMetric(dnsStart !== undefined && dnsEnd !== undefined ? Math.max(0, dnsEnd - dnsStart) : 0),
    connectMs: roundFrontendMetric(connectStart !== undefined && connectEnd !== undefined ? Math.max(0, connectEnd - connectStart) : 0),
    tlsMs: roundFrontendMetric(sslStart !== undefined && sslEnd !== undefined ? Math.max(0, sslEnd - sslStart) : 0),
    requestMs: roundFrontendMetric(requestMs),
    ttfbMs: roundFrontendMetric(ttfbMs),
    downloadMs: roundFrontendMetric(Math.max(0, (request.endNodeMs ?? request.responseNodeMs ?? request.startNodeMs) - (request.responseNodeMs ?? request.startNodeMs))),
    totalMs: roundFrontendMetric(totalMs)
  };
}

function responseHeader(headers: Record<string, unknown> | undefined, name: string): string | undefined {
  if (!headers) return undefined;
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== wanted) continue;
    return Array.isArray(value) ? value.join(", ") : String(value);
  }
  return undefined;
}

export function parseServerTiming(header: string | undefined): NonNullable<FrontendNetworkRequest["serverTiming"]> {
  if (!header) return [];
  return header
    .split(",")
    .map((raw) => raw.trim())
    .filter(Boolean)
    .map((raw) => {
      const [namePart, ...params] = raw.split(";").map((part) => part.trim());
      const metric: NonNullable<FrontendNetworkRequest["serverTiming"]>[number] = {
        name: namePart || "metric"
      };
      for (const param of params) {
        const [key, value = ""] = param.split("=");
        if (key === "dur") {
          const parsed = Number(value);
          if (Number.isFinite(parsed)) metric.durationMs = roundFrontendMetric(parsed);
        } else if (key === "desc") {
          metric.description = value.replace(/^"|"$/g, "");
        }
      }
      return metric;
    });
}

export function responseBudgetFromBody(body: unknown): FrontendApiProbeResult["responseBudget"] | undefined {
  if (!body || typeof body !== "object" || Array.isArray(body)) return undefined;
  const meta = (body as { meta?: unknown }).meta;
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) return undefined;
  const budget = (meta as { responseBudget?: unknown }).responseBudget;
  if (!budget || typeof budget !== "object" || Array.isArray(budget)) return undefined;
  const record = budget as Record<string, unknown>;
  const out: NonNullable<FrontendApiProbeResult["responseBudget"]> = {};
  for (const key of ["encodedBytes", "decodedBytes", "tokenEstimate", "serializeMs", "parseMs"] as const) {
    const value = record[key];
    if (typeof value === "number" && Number.isFinite(value)) out[key] = roundFrontendMetric(value);
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function assetKind(url: string, type?: string): keyof Omit<FrontendAssetWeight, "totalBytes" | "decodedBytes"> {
  const lower = url.toLowerCase().split("?")[0] ?? url.toLowerCase();
  if (type === "Script" || lower.endsWith(".js") || lower.endsWith(".mjs")) return "jsBytes";
  if (type === "Stylesheet" || lower.endsWith(".css")) return "cssBytes";
  if (type === "Image" || /\.(png|jpg|jpeg|gif|webp|avif|svg|ico)$/.test(lower)) return "imageBytes";
  if (type === "Font" || /\.(woff|woff2|ttf|otf)$/.test(lower)) return "fontBytes";
  return "otherBytes";
}

export function buildAssetWeight(requests: readonly FrontendNetworkRequest[], resources: readonly BrowserEntry[]): FrontendAssetWeight {
  const weight: FrontendAssetWeight = {
    jsBytes: 0,
    cssBytes: 0,
    imageBytes: 0,
    fontBytes: 0,
    otherBytes: 0,
    totalBytes: 0,
    decodedBytes: 0
  };
  for (const request of requests) {
    const key = assetKind(request.url, request.type);
    weight[key] += request.transferBytes;
    weight.totalBytes += request.transferBytes;
  }
  weight.decodedBytes = resources.reduce((sum, item) => sum + (typeof item.decodedBodySize === "number" ? item.decodedBodySize : 0), 0);
  return weight;
}

export function smoothnessMetrics(entries: readonly BrowserEntry[]) {
  const longAnimationFrames = entries.filter((entry) =>
    entry.entryType === "long-animation-frame" && typeof entry.duration === "number"
  );
  const durations = longAnimationFrames.map((entry) => entry.duration ?? 0);
  return {
    longAnimationFrameCount: longAnimationFrames.length,
    totalLongAnimationFrameMs: roundFrontendMetric(durations.reduce((sum, value) => sum + value, 0)),
    maxLongAnimationFrameMs: roundFrontendMetric(durations.reduce((max, value) => Math.max(max, value), 0))
  };
}

export function webVitals(snapshotValue: BrowserSnapshot, browserStartMs: number): Record<string, number> {
  const vitals: Record<string, number> = {};
  const nav = snapshotValue.navigation[0];
  if (nav) {
    if (typeof nav.responseStart === "number" && typeof nav.requestStart === "number") {
      vitals.TTFB = roundFrontendMetric(Math.max(0, nav.responseStart - nav.requestStart));
    }
  }
  for (const event of snapshotValue.seraiPerf) {
    if (event.kind === "web-vital" && typeof event.name === "string" && typeof event.value === "number") {
      vitals[event.name] = roundFrontendMetric(event.value);
    }
  }
  for (const entry of snapshotValue.entries) {
    if (entry.entryType === "paint" && entry.name === "first-contentful-paint" && typeof entry.startTime === "number" && entry.startTime >= browserStartMs) {
      vitals.FCP = roundFrontendMetric(entry.startTime);
    }
    if (entry.entryType === "largest-contentful-paint" && typeof entry.startTime === "number") {
      vitals.LCP = roundFrontendMetric(Math.max(vitals.LCP ?? 0, entry.startTime));
    }
    if (entry.entryType === "layout-shift" && entry.hadRecentInput !== true && typeof entry.value === "number") {
      vitals.CLS = roundFrontendMetric((vitals.CLS ?? 0) + entry.value);
    }
    if ((entry.entryType === "event" || entry.entryType === "first-input") && typeof entry.duration === "number") {
      vitals.INP = roundFrontendMetric(Math.max(vitals.INP ?? 0, entry.duration));
    }
  }
  return vitals;
}

export function navigationTiming(snapshotValue: BrowserSnapshot): Record<string, number> | undefined {
  const nav = snapshotValue.navigation[0];
  if (!nav) return undefined;
  const result: Record<string, number> = {};
  if (typeof nav.responseStart === "number" && typeof nav.requestStart === "number") {
    result.ttfbMs = roundFrontendMetric(nav.responseStart - nav.requestStart);
  }
  if (typeof nav.responseEnd === "number" && typeof nav.responseStart === "number") {
    result.contentDownloadMs = roundFrontendMetric(nav.responseEnd - nav.responseStart);
  }
  if (typeof nav.domInteractive === "number" && typeof nav.responseEnd === "number") {
    result.domProcessingMs = roundFrontendMetric(nav.domInteractive - nav.responseEnd);
  }
  if (typeof nav.loadEventEnd === "number") result.loadEventEndMs = roundFrontendMetric(nav.loadEventEnd);
  if (typeof nav.duration === "number") result.navigationTotalMs = roundFrontendMetric(nav.duration);
  return result;
}

export function stepEntries(snapshotValue: BrowserSnapshot, browserStartMs: number): BrowserEntry[] {
  return snapshotValue.entries.filter((entry) => typeof entry.startTime === "number" && entry.startTime >= browserStartMs);
}

/** A request's wall-clock interval on the node `performance.now()` timeline. */
export type NetworkInterval = {
  startNodeMs: number;
  endNodeMs?: number;
  responseNodeMs?: number;
  longLived?: boolean;
};

/**
 * Network busy-time across a step window as the UNION of request intervals,
 * NOT the sum. Requests run in parallel, so summing each request's wall
 * duration wildly overcounts; when that sum is then capped to the step
 * duration it saturates the whole budget and starves scriptMs/renderMs/paintMs
 * to 0 (the segment-attribution bug). Each in-window request contributes
 * [startNodeMs, endNodeMs] clamped to the step window; overlapping intervals
 * are merged so concurrent downloads count once. Result is always <= the step
 * duration's worth of real network occupancy. Matches the in-window request
 * filter used by frontendRequests (drop long-lived dev streams; keep requests
 * that START inside the window).
 */
export function networkBusyMs(
  requests: readonly NetworkInterval[],
  startMs: number,
  endMs: number
): number {
  const intervals = requests
    .filter((request) => !request.longLived && request.startNodeMs >= startMs && request.startNodeMs <= endMs)
    .map((request) => {
      const rawEnd = request.endNodeMs ?? request.responseNodeMs ?? endMs;
      const lo = Math.max(startMs, request.startNodeMs);
      const hi = Math.min(endMs, Math.max(rawEnd, request.startNodeMs));
      return [lo, hi] as [number, number];
    })
    .filter(([lo, hi]) => hi > lo)
    .sort((a, b) => a[0] - b[0]);
  let busy = 0;
  let curStart = 0;
  let curEnd = Number.NEGATIVE_INFINITY;
  let open = false;
  for (const [lo, hi] of intervals) {
    if (!open) {
      curStart = lo;
      curEnd = hi;
      open = true;
    } else if (lo <= curEnd) {
      curEnd = Math.max(curEnd, hi);
    } else {
      busy += curEnd - curStart;
      curStart = lo;
      curEnd = hi;
    }
  }
  if (open) busy += curEnd - curStart;
  return busy;
}

export function buildSegments(input: {
  durationMs: number;
  networkMs: number;
  entries: readonly BrowserEntry[];
}): FrontendTimeSegments {
  const longTaskMs = input.entries
    .filter((entry) => entry.entryType === "longtask" && typeof entry.duration === "number")
    .reduce((sum, entry) => sum + (entry.duration ?? 0), 0);
  const paintMs = input.entries.filter((entry) => entry.entryType === "paint" || entry.entryType === "largest-contentful-paint").length * 1;
  const renderMs = input.entries
    .filter((entry) => entry.entryType === "layout-shift" && typeof entry.duration === "number")
    .reduce((sum, entry) => sum + (entry.duration ?? 0), 0);
  const cappedNetwork = Math.min(input.durationMs, Math.max(0, input.networkMs));
  const cappedScript = Math.min(Math.max(0, input.durationMs - cappedNetwork), longTaskMs);
  const cappedRender = Math.min(Math.max(0, input.durationMs - cappedNetwork - cappedScript), renderMs);
  const cappedPaint = Math.min(Math.max(0, input.durationMs - cappedNetwork - cappedScript - cappedRender), paintMs);
  return {
    networkMs: roundFrontendMetric(cappedNetwork),
    scriptMs: roundFrontendMetric(cappedScript),
    renderMs: roundFrontendMetric(cappedRender),
    paintMs: roundFrontendMetric(cappedPaint),
    idleMs: roundFrontendMetric(Math.max(0, input.durationMs - cappedNetwork - cappedScript - cappedRender - cappedPaint))
  };
}

export function frontendRequests(requests: readonly TrackedRequest[], startMs: number, endMs: number): FrontendNetworkRequest[] {
  return requests
    .filter((request) => !request.longLived && request.startNodeMs >= startMs && request.startNodeMs <= endMs)
    .map((request) => {
      const serverTiming = parseServerTiming(responseHeader(request.responseHeaders, "server-timing"));
      return {
        url: compactUrl(request.url),
        method: request.method,
        ...(request.status !== undefined ? { status: request.status } : {}),
        ...(request.type ? { type: request.type } : {}),
        ...(serverTiming.length > 0 ? { serverTiming } : {}),
        transferBytes: Math.round(request.transferBytes),
        ...(request.encodedBodyBytes !== undefined ? { encodedBodyBytes: Math.round(request.encodedBodyBytes) } : {}),
        timing: networkTiming(request)
      };
    });
}

function spanAt(startedAt: string, offsetMs: number): string {
  return new Date(Date.parse(startedAt) + offsetMs).toISOString();
}

export function makeSpan(input: {
  traceId: string;
  id?: string;
  parentSpanId?: string;
  startedAt: string;
  workspaceId: string;
  projectId?: string;
  actorId?: string;
  surface: AgentSurface;
  sessionRef: string;
  requestId: string;
  unitKind: LatencySpanRecord["unitKind"];
  unitName: string;
  startOffsetMs: number;
  durationMs: number;
  status: LatencySpanStatus;
  metadata?: Record<string, unknown>;
  codeVersion: string;
}): LatencySpanRecord {
  return {
    id: input.id ?? randomUUID(),
    traceId: input.traceId,
    ...(input.parentSpanId ? { parentSpanId: input.parentSpanId } : {}),
    at: spanAt(input.startedAt, input.startOffsetMs),
    workspaceId: input.workspaceId,
    ...(input.projectId ? { projectId: input.projectId } : {}),
    ...(input.actorId ? { actorId: input.actorId } : {}),
    surface: input.surface,
    sessionRef: input.sessionRef,
    requestId: input.requestId,
    unitKind: input.unitKind,
    unitName: input.unitName,
    startOffsetMs: roundFrontendMetric(input.startOffsetMs),
    durationMs: roundFrontendMetric(input.durationMs),
    status: input.status,
    ...(input.metadata ? { metadata: input.metadata } : {}),
    codeVersion: input.codeVersion,
    sampleRate: 1
  };
}

function loadLifecycleVitalStepIds(flow: FrontendFlowResult): Map<string, string> {
  const stepIds = new Map<string, string>();
  const step = flow.steps.find((candidate) => candidate.kind === "load") ?? flow.steps[0];
  if (!step) return stepIds;
  for (const [name, value] of Object.entries(step.webVitals)) {
    if (!isFrontendFlowLifecycleVital(name)) continue;
    if (typeof value === "number" && Number.isFinite(value)) stepIds.set(name, step.id);
  }
  return stepIds;
}

export function spansFromFlows(input: {
  flows: readonly FrontendFlowResult[];
  startedAt: string;
  workspaceId: string;
  projectId?: string;
  actorId?: string;
  surface: AgentSurface;
  runId: string;
  codeVersion: string;
}): LatencySpanRecord[] {
  const spans: LatencySpanRecord[] = [];
  let cursorMs = 0;
  for (const flow of input.flows) {
    const lifecycleVitalStepIds = loadLifecycleVitalStepIds(flow);
    const traceId = randomUUID();
    const rootId = randomUUID();
    spans.push(makeSpan({
      traceId,
      id: rootId,
      startedAt: input.startedAt,
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId,
      surface: input.surface,
      sessionRef: input.runId,
      requestId: flow.id,
      unitKind: "benchmark",
      unitName: `bench-frontend.flow.${flow.route.id}`,
      startOffsetMs: cursorMs,
      durationMs: flow.durationMs,
      status: flow.status,
      codeVersion: input.codeVersion,
      metadata: {
        route: flow.route.path,
        routeId: flow.route.id,
        authState: flow.route.authState,
        origin: flow.route.origin,
        area: flow.route.area,
        dashboardDomains: flow.route.dashboardDomains,
        apiDependencies: flow.route.apiDependencies,
        boundaryCoverage: flow.route.boundaryCoverage,
        clientComponentFiles: flow.route.clientComponentFiles,
        profile: flow.profile,
        cacheMode: flow.cacheMode,
        rep: flow.rep,
        stepCount: flow.steps.length
      }
    }));
    let stepOffset = cursorMs;
    for (const step of flow.steps) {
      const stepId = randomUUID();
      spans.push(makeSpan({
        traceId,
        id: stepId,
        parentSpanId: rootId,
        startedAt: input.startedAt,
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        surface: input.surface,
        sessionRef: input.runId,
        requestId: flow.id,
        unitKind: "subsystem",
        unitName: `frontend.step.${step.kind}`,
        startOffsetMs: stepOffset,
        durationMs: step.durationMs,
        status: step.status,
        codeVersion: input.codeVersion,
        metadata: {
          stepId: step.id,
          route: step.route,
          targetRoute: step.targetRoute,
          cacheMode: step.cacheMode,
          segments: step.segments,
          webVitals: step.webVitals,
          navigationTiming: step.navigationTiming,
          transferBytes: step.transferBytes,
          assetWeight: step.assetWeight,
          networkRequestCount: step.networkRequestCount,
          longTaskCount: step.longTaskCount,
          totalBlockingTimeMs: step.totalBlockingTimeMs,
          smoothness: step.smoothness,
          interactionLatencyMs: step.interactionLatencyMs,
          interactionAction: step.interactionAction,
          memory: step.memory,
          errorCount: step.consoleErrors.length + step.pageErrors.length + step.requestFailures.length,
          error: step.error
        }
      }));
      for (const request of step.networkRequests) {
        spans.push(makeSpan({
          traceId,
          parentSpanId: stepId,
          startedAt: input.startedAt,
          workspaceId: input.workspaceId,
          projectId: input.projectId,
          actorId: input.actorId,
          surface: input.surface,
          sessionRef: input.runId,
          requestId: flow.id,
          unitKind: "request",
          unitName: "browser.network",
          startOffsetMs: stepOffset,
          durationMs: request.timing.totalMs,
          status: request.status && request.status >= 400 ? "error" : "ok",
          codeVersion: input.codeVersion,
          metadata: request as unknown as Record<string, unknown>
        }));
      }
      for (const [name, value] of Object.entries(step.webVitals)) {
        if (isFrontendFlowLifecycleVital(name) && lifecycleVitalStepIds.get(name) !== step.id) continue;
        spans.push(makeSpan({
          traceId,
          parentSpanId: stepId,
          startedAt: input.startedAt,
          workspaceId: input.workspaceId,
          projectId: input.projectId,
          actorId: input.actorId,
          surface: input.surface,
          sessionRef: input.runId,
          requestId: flow.id,
          unitKind: "telemetry",
          unitName: `web-vital.${name}`,
          startOffsetMs: stepOffset,
          durationMs: 0,
          status: "ok",
          codeVersion: input.codeVersion,
          metadata: { metric: name, value, route: step.route, stepId: step.id }
        }));
      }
      stepOffset += step.durationMs;
    }
    cursorMs += flow.durationMs;
  }
  return spans;
}

export function spansFromApiProbes(input: {
  apiProbes: readonly FrontendApiProbeResult[];
  startedAt: string;
  workspaceId: string;
  projectId?: string;
  actorId?: string;
  surface: AgentSurface;
  runId: string;
  codeVersion: string;
  startOffsetMs: number;
}): LatencySpanRecord[] {
  return input.apiProbes.map((probe, index) => makeSpan({
    traceId: randomUUID(),
    startedAt: input.startedAt,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    surface: input.surface,
    sessionRef: input.runId,
    requestId: probe.id,
    unitKind: "request",
    unitName: `frontend.api-probe.${probe.source}`,
    startOffsetMs: input.startOffsetMs + index,
    durationMs: probe.durationMs,
    status: probe.status,
    codeVersion: input.codeVersion,
    metadata: {
      path: probe.path,
      routeIds: probe.routeIds,
      httpStatus: probe.httpStatus,
      ttfbMs: probe.ttfbMs,
      transferBytes: probe.transferBytes,
      decodedBytes: probe.decodedBytes,
      parseMs: probe.parseMs,
      responseBudget: probe.responseBudget,
      serverTiming: probe.serverTiming,
      error: probe.error
    }
  }));
}

export function scenarioPayloads(
  flows: readonly FrontendFlowResult[],
  spans: readonly LatencySpanRecord[],
  report: ReturnType<typeof buildFrontendLatencyReport>
): FrontendScenarioPayload[] {
  return flows.map((flow) => {
    const flowSpans = spans.filter((span) => span.requestId === flow.id);
    const root = flowSpans.find((span) => !span.parentSpanId && span.unitKind === "benchmark");
    const top = report.spans.find((span) => flowSpans.some((candidate) => candidate.id === span.spanId && candidate.unitKind !== "benchmark"));
    return {
      kind: "flow",
      name: flow.id,
      description: `Frontend UX flow for ${flow.route.path} (${flow.cacheMode}, rep ${flow.rep}).`,
      rep: flow.rep,
      status: flow.status,
      ...(root?.traceId ? { traceId: root.traceId } : {}),
      spanCount: flowSpans.length,
      totalMs: flow.durationMs,
      telemetryOverheadMs: 0,
      route: flow.route.path,
      authState: flow.route.authState,
      cacheMode: flow.cacheMode,
      profile: flow.profile,
      ...(flow.route.area ? { area: flow.route.area } : {}),
      ...(flow.route.dashboardDomains?.length ? { dashboardDomains: flow.route.dashboardDomains } : {}),
      ...(flow.route.apiDependencies?.length ? { apiDependencies: flow.route.apiDependencies } : {}),
      ...(top ? {
        topSpan: {
          unitKind: top.unitKind,
          unitName: top.unitName,
          durationMs: top.durationMs,
          selfMs: top.selfMs
        }
      } : {}),
      ...(flow.error ? { error: flow.error } : {})
    };
  });
}

export function apiProbePayloads(
  apiProbes: readonly FrontendApiProbeResult[],
  spans: readonly LatencySpanRecord[]
): FrontendScenarioPayload[] {
  return apiProbes.map((probe) => {
    const probeSpans = spans.filter((span) => span.requestId === probe.id);
    return {
      kind: "api-probe",
      name: probe.id,
      description: `Frontend API probe for ${probe.path}.`,
      status: probe.status,
      spanCount: probeSpans.length,
      totalMs: probe.durationMs,
      telemetryOverheadMs: 0,
      apiPath: probe.path,
      ...(probe.httpStatus ? { httpStatus: probe.httpStatus } : {}),
      apiProbeSource: probe.source,
      ...(probe.error ? { error: probe.error } : {})
    };
  });
}

export function frontendBenchmarkEvidence(input: {
  options: FrontendBenchmarkOptions;
  webMode: FrontendWebMode;
  startedByBenchmark: boolean;
  discoveredRouteCount: number;
  selectedRouteCount: number;
  reps: number;
  cacheModes: readonly FrontendCacheMode[];
  profiles: readonly FrontendBenchmarkProfile[];
  apiProbeSpecs: readonly FrontendApiProbeSpec[];
  apiProbes: readonly FrontendApiProbeResult[];
}): FrontendBenchmarkEvidence {
  const out: FrontendBenchmarkEvidence = {
    server: {
      startedByBenchmark: input.startedByBenchmark,
      webMode: input.webMode
    },
    routes: {
      discoveredRouteCount: input.discoveredRouteCount,
      selectedRouteCount: input.selectedRouteCount,
      ...(input.options.routeLimit !== undefined ? { routeLimit: input.options.routeLimit } : {}),
      ...(input.options.routeFilter !== undefined ? { routeFilter: input.options.routeFilter } : {})
    },
    reps: input.reps,
    cacheModes: [...input.cacheModes],
    profiles: input.profiles.map((profile) => profile.name),
    apiProbes: {
      enabled: input.options.includeApiProbes !== false,
      plannedCount: input.apiProbeSpecs.length,
      completedCount: input.apiProbes.length,
      ...(input.options.apiProbeLimit !== undefined ? { limit: input.options.apiProbeLimit } : {})
    },
    expectedFlowCount: input.selectedRouteCount * input.cacheModes.length * input.profiles.length * input.reps
  };
  return out;
}
