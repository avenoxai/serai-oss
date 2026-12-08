import { describe, expect, it } from "vitest";
import {
  buildAssetWeight,
  makeSpan,
  navigationTiming,
  parseServerTiming,
  responseBudgetFromBody,
  spansFromApiProbes,
  spansFromFlows,
  webVitals
} from "../src/frontend/metrics.js";
import type {
  FrontendApiProbeResult,
  FrontendFlowResult,
  FrontendNetworkRequest,
  FrontendStepResult
} from "../src/frontend/index.js";

type Snapshot = Parameters<typeof webVitals>[0];

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const STARTED_AT = "2026-01-01T00:00:00.000Z";
const RUN = { startedAt: STARTED_AT, workspaceId: "ws", surface: "codex", runId: "run", codeVersion: "sha" } as const;

function snapshot(overrides: Partial<Snapshot> = {}): Snapshot {
  return { now: 0, href: "/", readyState: "complete", entries: [], seraiPerf: [], navigation: [], resources: [], ...overrides };
}

function request(overrides: Partial<FrontendNetworkRequest> = {}): FrontendNetworkRequest {
  return {
    url: "/api/x",
    method: "GET",
    transferBytes: 0,
    timing: { queueMs: 0, dnsMs: 0, connectMs: 0, tlsMs: 0, requestMs: 0, ttfbMs: 0, downloadMs: 0, totalMs: 0 },
    ...overrides
  };
}

function step(overrides: Partial<FrontendStepResult> = {}): FrontendStepResult {
  return {
    id: "step",
    name: "step",
    kind: "load",
    status: "ok",
    startedAt: STARTED_AT,
    durationMs: 10,
    route: "/",
    cacheMode: "cold",
    profile: "desktop",
    segments: { networkMs: 0, scriptMs: 0, renderMs: 0, paintMs: 0, idleMs: 0 },
    webVitals: {},
    networkRequests: [],
    networkRequestCount: 0,
    assetWeight: { jsBytes: 0, cssBytes: 0, imageBytes: 0, fontBytes: 0, otherBytes: 0, totalBytes: 0, decodedBytes: 0 },
    transferBytes: 0,
    longTaskCount: 0,
    totalBlockingTimeMs: 0,
    smoothness: { longAnimationFrameCount: 0, totalLongAnimationFrameMs: 0, maxLongAnimationFrameMs: 0 },
    consoleErrors: [],
    pageErrors: [],
    requestFailures: [],
    ...overrides
  };
}

function flow(id: string, steps: FrontendStepResult[], durationMs: number): FrontendFlowResult {
  return {
    id,
    route: { id: `route-${id}`, path: `/${id}`, sourceFile: `app/${id}/page.tsx`, origin: "hub", authState: "authenticated", dynamic: false },
    rep: 1,
    cacheMode: "cold",
    profile: "desktop",
    status: "ok",
    startedAt: STARTED_AT,
    durationMs,
    steps
  };
}

function probe(id: string, overrides: Partial<FrontendApiProbeResult> = {}): FrontendApiProbeResult {
  return {
    id,
    path: `/api/${id}`,
    source: "core-api",
    routeIds: [],
    startedAt: STARTED_AT,
    status: "ok",
    durationMs: 3,
    ttfbMs: 1,
    transferBytes: 2,
    decodedBytes: 2,
    serverTiming: [],
    ...overrides
  };
}

describe("parseServerTiming", () => {
  it("parses several entries, keeps descriptions, rounds durations, and skips a malformed dur", () => {
    expect(parseServerTiming('db;dur=12.34567;desc="query", cache;desc=hit, app;dur=nope')).toEqual([
      { name: "db", durationMs: 12.346, description: "query" },
      { name: "cache", description: "hit" },
      { name: "app" }
    ]);
  });

  it("returns no metrics for an absent or blank header and names an unnamed entry 'metric'", () => {
    expect(parseServerTiming(undefined)).toEqual([]);
    expect(parseServerTiming("")).toEqual([]);
    expect(parseServerTiming(" , ,")).toEqual([]);
    expect(parseServerTiming(";dur=5")).toEqual([{ name: "metric", durationMs: 5 }]);
  });
});

describe("responseBudgetFromBody", () => {
  it("keeps only finite numeric budget fields, rounded", () => {
    expect(
      responseBudgetFromBody({ meta: { responseBudget: { encodedBytes: 10.12345, decodedBytes: Infinity, tokenEstimate: "9", parseMs: 2 } } })
    ).toEqual({ encodedBytes: 10.123, parseMs: 2 });
  });

  it.each([
    ["undefined body", undefined],
    ["array body", []],
    ["missing meta", { data: 1 }],
    ["array meta", { meta: [] }],
    ["missing budget", { meta: {} }],
    ["non-numeric budget", { meta: { responseBudget: { encodedBytes: "1", parseMs: Number.NaN } } }]
  ])("returns undefined for %s", (_label, body) => {
    expect(responseBudgetFromBody(body)).toBeUndefined();
  });
});

describe("buildAssetWeight", () => {
  it("buckets transfer bytes by CDP type or file extension and sums numeric decoded sizes", () => {
    const weight = buildAssetWeight(
      [
        request({ url: "/app.js?v=1", transferBytes: 10 }),
        request({ url: "/chunk.mjs", transferBytes: 1 }),
        request({ url: "/inline", type: "Script", transferBytes: 2 }),
        request({ url: "/site.CSS", transferBytes: 3 }),
        request({ url: "/font.woff2", transferBytes: 20 }),
        request({ url: "/photo", type: "Image", transferBytes: 30 }),
        request({ url: "/logo.svg", transferBytes: 4 }),
        request({ url: "/data", transferBytes: 40 })
      ],
      [{ decodedBodySize: 250 }, { decodedBodySize: 50 }, { name: "no-size" }]
    );
    expect(weight).toEqual({ jsBytes: 13, cssBytes: 3, imageBytes: 34, fontBytes: 20, otherBytes: 40, totalBytes: 110, decodedBytes: 300 });
  });

  it("returns an all-zero weight for no requests and no resources", () => {
    expect(buildAssetWeight([], [])).toEqual({ jsBytes: 0, cssBytes: 0, imageBytes: 0, fontBytes: 0, otherBytes: 0, totalBytes: 0, decodedBytes: 0 });
  });
});

describe("webVitals", () => {
  it("derives TTFB, FCP, LCP, CLS and INP from navigation, perf events and entries", () => {
    const value = snapshot({
      navigation: [{ requestStart: 5, responseStart: 15.0004 }],
      seraiPerf: [{ kind: "web-vital", name: "TBT", value: 7.5 }, { kind: "mark", name: "ignored", value: 1 }],
      entries: [
        { entryType: "paint", name: "first-contentful-paint", startTime: 40 },
        { entryType: "largest-contentful-paint", startTime: 80 },
        { entryType: "largest-contentful-paint", startTime: 60 },
        { entryType: "layout-shift", value: 0.1 },
        { entryType: "layout-shift", value: 0.2, hadRecentInput: true },
        { entryType: "layout-shift", value: 0.05 },
        { entryType: "event", duration: 24 },
        { entryType: "first-input", duration: 16 }
      ]
    });
    expect(webVitals(value, 0)).toEqual({ TTFB: 10, TBT: 7.5, FCP: 40, LCP: 80, CLS: 0.15, INP: 24 });
  });

  it("ignores a first-contentful-paint from before the step started and returns {} for an empty snapshot", () => {
    const value = snapshot({ entries: [{ entryType: "paint", name: "first-contentful-paint", startTime: 40 }] });
    expect(webVitals(value, 41)).toEqual({});
    expect(webVitals(snapshot(), 0)).toEqual({});
  });
});

describe("navigationTiming", () => {
  it("derives every phase from a complete navigation entry", () => {
    const value = snapshot({
      navigation: [{ requestStart: 5, responseStart: 15, responseEnd: 25, domInteractive: 40, loadEventEnd: 90, duration: 95 }]
    });
    expect(navigationTiming(value)).toEqual({ ttfbMs: 10, contentDownloadMs: 10, domProcessingMs: 15, loadEventEndMs: 90, navigationTotalMs: 95 });
  });

  it("reports only the phases a partial entry supports, and undefined without a navigation entry", () => {
    expect(navigationTiming(snapshot({ navigation: [{ requestStart: 5, responseStart: 15, responseEnd: 25 }] }))).toEqual({ ttfbMs: 10, contentDownloadMs: 10 });
    expect(navigationTiming(snapshot({ navigation: [{ name: "nav" }] }))).toEqual({});
    expect(navigationTiming(snapshot())).toBeUndefined();
  });
});

describe("makeSpan", () => {
  it("builds a deterministic span when its id is supplied and omits absent optional fields", () => {
    const span = makeSpan({
      ...RUN,
      traceId: "trace",
      id: "span",
      sessionRef: "run",
      requestId: "request",
      unitKind: "benchmark",
      unitName: "flow",
      startOffsetMs: 12.3456,
      durationMs: 4.5678,
      status: "ok"
    });
    expect(span).toEqual({
      id: "span",
      traceId: "trace",
      at: "2026-01-01T00:00:00.012Z",
      workspaceId: "ws",
      surface: "codex",
      sessionRef: "run",
      requestId: "request",
      unitKind: "benchmark",
      unitName: "flow",
      startOffsetMs: 12.346,
      durationMs: 4.568,
      status: "ok",
      codeVersion: "sha",
      sampleRate: 1
    });
  });

  it("keeps parent, project, actor and metadata when given and generates a UUID id otherwise", () => {
    const span = makeSpan({
      ...RUN,
      traceId: "trace",
      parentSpanId: "parent",
      projectId: "project",
      actorId: "actor",
      sessionRef: "run",
      requestId: "request",
      unitKind: "request",
      unitName: "browser.network",
      startOffsetMs: 0,
      durationMs: 1,
      status: "error",
      metadata: { url: "/x" }
    });
    expect(span.id).toMatch(UUID);
    expect(span).toMatchObject({ parentSpanId: "parent", projectId: "project", actorId: "actor", metadata: { url: "/x" }, at: STARTED_AT });
  });
});

describe("spansFromFlows", () => {
  const load = step({
    id: "load",
    kind: "load",
    durationMs: 10,
    webVitals: { LCP: 8, INP: 3 },
    networkRequests: [request({ url: "/a", status: 200, timing: { ...request().timing, totalMs: 3 } }), request({ url: "/b", status: 500 })]
  });
  const nav = step({ id: "nav", kind: "soft-nav", durationMs: 5, webVitals: { LCP: 99, INP: 4 } });

  it("emits root, step, request and vital spans in order and advances flow and step offsets", () => {
    const spans = spansFromFlows({ ...RUN, flows: [flow("one", [load, nav], 15), flow("two", [step({ id: "solo", durationMs: 7 })], 7)] });
    expect(spans.map((span) => [span.unitKind, span.unitName, span.startOffsetMs])).toEqual([
      ["benchmark", "bench-frontend.flow.route-one", 0],
      ["subsystem", "frontend.step.load", 0],
      ["request", "browser.network", 0],
      ["request", "browser.network", 0],
      ["telemetry", "web-vital.LCP", 0],
      ["telemetry", "web-vital.INP", 0],
      ["subsystem", "frontend.step.soft-nav", 10],
      ["telemetry", "web-vital.INP", 10],
      ["benchmark", "bench-frontend.flow.route-two", 15],
      ["subsystem", "frontend.step.load", 15]
    ]);
  });

  it("links parents within one trace per flow and marks HTTP >= 400 requests as errors", () => {
    const spans = spansFromFlows({ ...RUN, flows: [flow("one", [load, nav], 15), flow("two", [step({ id: "solo" })], 10)] });
    const [root, loadSpan, okRequest, failedRequest] = spans;
    expect(root?.parentSpanId).toBeUndefined();
    expect(loadSpan?.parentSpanId).toBe(root?.id);
    expect(okRequest?.parentSpanId).toBe(loadSpan?.id);
    expect([okRequest?.status, okRequest?.durationMs, failedRequest?.status]).toEqual(["ok", 3, "error"]);
    const firstTrace = spans.filter((span) => span.requestId === "one").map((span) => span.traceId);
    const secondTrace = spans.filter((span) => span.requestId === "two").map((span) => span.traceId);
    expect(new Set(firstTrace).size).toBe(1);
    expect(new Set(secondTrace).size).toBe(1);
    expect(firstTrace[0]).not.toBe(secondTrace[0]);
    expect(firstTrace[0]).toMatch(UUID);
  });

  it("returns no spans for no flows", () => {
    expect(spansFromFlows({ ...RUN, flows: [] })).toEqual([]);
  });
});

describe("spansFromApiProbes", () => {
  it("maps probes in input order with index-stepped offsets and per-probe traces", () => {
    const spans = spansFromApiProbes({
      ...RUN,
      startOffsetMs: 20,
      apiProbes: [probe("a"), probe("b", { status: "error", source: "route-metadata", durationMs: 4, error: "boom" })]
    });
    expect(spans.map(({ requestId, unitName, startOffsetMs, durationMs, status }) => ({ requestId, unitName, startOffsetMs, durationMs, status }))).toEqual([
      { requestId: "a", unitName: "frontend.api-probe.core-api", startOffsetMs: 20, durationMs: 3, status: "ok" },
      { requestId: "b", unitName: "frontend.api-probe.route-metadata", startOffsetMs: 21, durationMs: 4, status: "error" }
    ]);
    expect(spans[1]?.metadata).toMatchObject({ path: "/api/b", error: "boom" });
    expect(spans[0]?.traceId).not.toBe(spans[1]?.traceId);
  });

  it("returns no spans for no probes", () => {
    expect(spansFromApiProbes({ ...RUN, startOffsetMs: 0, apiProbes: [] })).toEqual([]);
  });
});
