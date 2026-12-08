import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CdpClient, createTab } from "../src/frontend/cdp.js";
import { buildFrontendBenchmarkReport, buildFrontendCoverageSummary, buildSegments, createFrontendDemoWebEnv, discoverFrontendApiProbes, discoverFrontendRoutes, materializeDynamicRoutes, networkBusyMs } from "../src/frontend/index.js";
import { defaultChromePath } from "../src/frontend/runner.js";
import type { FrontendBenchmarkEvidence, FrontendFlowResult, FrontendRouteSpec, FrontendStepResult } from "../src/frontend/index.js";

const FULL_GATE_EVIDENCE: FrontendBenchmarkEvidence = {
  server: { startedByBenchmark: true, webMode: "build" },
  routes: { discoveredRouteCount: 1, selectedRouteCount: 1 },
  reps: 1,
  cacheModes: ["cold", "warm"],
  profiles: ["desktop", "mobile", "reduced-motion", "throttled"],
  apiProbes: { enabled: true, plannedCount: 2, completedCount: 2 },
  expectedFlowCount: 1
};

// Windows paths cannot exist on the POSIX hosts this suite also runs on, so the lookup is
// injected: every case runs the same on every platform.
describe("default browser discovery", () => {
  const WINDOWS_ENV = {
    ProgramFiles: "C:\\Program Files",
    "ProgramFiles(x86)": "C:\\Program Files (x86)",
    LOCALAPPDATA: "C:\\Users\\dev\\AppData\\Local"
  };
  const CHROME_64 = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
  const EDGE_86 = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
  const EDGE_USER = "C:\\Users\\dev\\AppData\\Local\\Microsoft\\Edge\\Application\\msedge.exe";
  const POSIX_CANDIDATES = [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser"
  ];
  const probe = (platform: NodeJS.Platform, env: NodeJS.ProcessEnv, installed: string[]) => {
    const asked: string[] = [];
    const run = () => defaultChromePath(platform, env, (candidate) => { asked.push(candidate); return installed.includes(candidate); });
    return { asked, run };
  };

  it.each([
    ["Edge under Program Files (x86)", EDGE_86],
    ["a per-user Edge under LOCALAPPDATA", EDGE_USER],
    ["Chrome under Program Files", CHROME_64]
  ])("finds %s on Windows without CHROME_PATH", (_label, installed) => {
    expect(probe("win32", WINDOWS_ENV, [installed]).run()).toBe(installed);
  });

  it("prefers CHROME_PATH, then Chrome, over Edge on Windows", () => {
    const override = "D:\\tools\\chromium\\chrome.exe";
    expect(probe("win32", { ...WINDOWS_ENV, CHROME_PATH: override }, [override, CHROME_64, EDGE_86]).run()).toBe(override);
    expect(probe("win32", WINDOWS_ENV, [CHROME_64, EDGE_86]).run()).toBe(CHROME_64);
    // An override that does not exist falls through to an installed browser.
    expect(probe("win32", { ...WINDOWS_ENV, CHROME_PATH: override }, [EDGE_86]).run()).toBe(EDGE_86);
  });

  it("skips Windows locations whose environment variable is unset and never asks for a POSIX path", () => {
    const { asked, run } = probe("win32", { LOCALAPPDATA: WINDOWS_ENV.LOCALAPPDATA }, [EDGE_USER]);
    expect(run()).toBe(EDGE_USER);
    expect(asked.every((candidate) => candidate.startsWith(WINDOWS_ENV.LOCALAPPDATA))).toBe(true);
  });

  it.each([["darwin"], ["linux"]] as const)("asks for exactly the unchanged POSIX candidates on %s", (platform) => {
    const withOverride = probe(platform, { ...WINDOWS_ENV, CHROME_PATH: "/opt/chrome" }, []);
    expect(() => withOverride.run()).toThrow(/^No Chromium-compatible browser found\. Set CHROME_PATH or pass --browserPath\.$/);
    expect(withOverride.asked).toEqual(["/opt/chrome", ...POSIX_CANDIDATES]);
    const { asked, run } = probe(platform, {}, ["/usr/bin/chromium"]);
    expect(run()).toBe("/usr/bin/chromium");
    expect(asked).toEqual(POSIX_CANDIDATES.slice(0, 5));
  });

  it("throws the same guidance on Windows when nothing is installed or no location is known", () => {
    const message = /^No Chromium-compatible browser found\. Set CHROME_PATH or pass --browserPath\.$/;
    expect(() => probe("win32", WINDOWS_ENV, []).run()).toThrow(message);
    const empty = probe("win32", {}, [CHROME_64]);
    expect(() => empty.run()).toThrow(message);
    expect(empty.asked).toEqual([]);
  });
});

describe("frontend route discovery", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "serai-frontend-discovery-"));
    mkdirSync(join(root, "apps/web/app/app/documents/graph"), { recursive: true });
    mkdirSync(join(root, "apps/web/app/app/activity"), { recursive: true });
    mkdirSync(join(root, "apps/web/app/app/fleet/[key]"), { recursive: true });
    mkdirSync(join(root, "apps/web/app/app/capabilities"), { recursive: true });
    mkdirSync(join(root, "apps/web/app/login"), { recursive: true });
    writeFileSync(join(root, "apps/web/app/page.tsx"), "export default function Page() { return null; }\n", "utf8");
    writeFileSync(join(root, "apps/web/app/login/page.tsx"), "export default function Page() { return null; }\n", "utf8");
    writeFileSync(join(root, "apps/web/app/app/activity/page.tsx"), "export default function Page() { return null; }\n", "utf8");
    writeFileSync(join(root, "apps/web/app/app/error.tsx"), "\"use client\";\nexport default function Error() { return null; }\n", "utf8");
    writeFileSync(join(root, "apps/web/app/app/documents/loading.tsx"), "export default function Loading() { return null; }\n", "utf8");
    writeFileSync(join(root, "apps/web/app/app/documents/graph/page.tsx"), "export default function Page() { return null; }\n", "utf8");
    writeFileSync(
      join(root, "apps/web/app/app/documents/graph/page-client.tsx"),
      [
        "\"use client\";",
        "import { useDashboardQuery } from '@/lib/query/hooks';",
        "export function DocumentsGraphClient() {",
        "  useDashboardQuery('documents-graph', { workspaceId: 'ws' });",
        "  void fetch('/api/documents/graph?workspaceId=ws');",
        "  return null;",
        "}",
        ""
      ].join("\n"),
      "utf8"
    );
    writeFileSync(join(root, "apps/web/app/app/fleet/[key]/page.tsx"), "export default function Page() { return null; }\n", "utf8");
    writeFileSync(
      join(root, "apps/web/app/app/capabilities/page.tsx"),
      [
        "import { redirect } from \"next/navigation\";",
        "",
        "// Compatibility bookmark route, not a benchmarkable product surface.",
        "export default function CapabilitiesPage() {",
        "  redirect(\"/tools\");",
        "}",
        ""
      ].join("\n"),
      "utf8"
    );
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("maps physical Next pages to public and root-mounted hub routes", () => {
    const routes = discoverFrontendRoutes(root);
    expect(routes).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: "/", origin: "marketing", authState: "public", dynamic: false }),
      expect.objectContaining({ path: "/login", origin: "hub", authState: "unauthenticated", dynamic: false }),
      expect.objectContaining({ path: "/activity?view=history", area: "command-center", variantOf: "/activity", variantLabel: "run-history" }),
      expect.objectContaining({ path: "/documents/graph", origin: "hub", authState: "authenticated", dynamic: false }),
      expect.objectContaining({ path: "/fleet/__bench__", origin: "hub", authState: "authenticated", dynamic: true })
    ]));
    expect(routes.map((route) => route.path)).not.toContain("/capabilities");
    const graph = routes.find((route) => route.path === "/documents/graph");
    expect(graph).toMatchObject({
      area: "knowledge",
      segments: ["documents", "graph"],
      dashboardDomains: ["documents-graph"],
      apiDependencies: ["/api/dashboards/documents-graph", "/api/documents/graph"],
      clientComponentFiles: ["apps/web/app/app/documents/graph/page-client.tsx"]
    });
    expect(graph?.boundaryCoverage?.loadingFiles).toContain("apps/web/app/app/documents/loading.tsx");
    expect(graph?.boundaryCoverage?.errorFiles).toContain("apps/web/app/app/error.tsx");
  });

  // The route spec normalizes the win32 separator only. On POSIX a backslash is an ordinary
  // file-name character, so rewriting it would record a file that does not exist.
  it.skipIf(process.platform === "win32")("records a POSIX file name that contains a backslash unchanged", () => {
    const name = "odd\\name-client.tsx";
    writeFileSync(join(root, "apps/web/app/app/documents/graph", name), "\"use client\";\nexport const Odd = null;\n", "utf8");
    const graph = discoverFrontendRoutes(root).find((route) => route.path === "/documents/graph");
    expect(graph?.clientComponentFiles).toEqual([
      `apps/web/app/app/documents/graph/${name}`,
      "apps/web/app/app/documents/graph/page-client.tsx"
    ]);
    for (const file of graph?.clientComponentFiles ?? []) expect(existsSync(join(root, file)), file).toBe(true);
  });
});

describe("frontend report aggregation", () => {
  function step(input: {
    id: string;
    kind: FrontendStepResult["kind"];
    route: string;
    webVitals: Record<string, number>;
  }): FrontendStepResult {
    return {
      id: input.id,
      name: input.id,
      kind: input.kind,
      status: "ok",
      startedAt: "2026-06-18T00:00:00.000Z",
      durationMs: 100,
      route: input.route,
      cacheMode: "cold",
      profile: "desktop",
      segments: { networkMs: 10, scriptMs: 20, renderMs: 30, paintMs: 5, idleMs: 35 },
      webVitals: input.webVitals,
      networkRequests: [],
      networkRequestCount: 0,
      assetWeight: { jsBytes: 0, cssBytes: 0, imageBytes: 0, fontBytes: 0, otherBytes: 0, totalBytes: 0, decodedBytes: 0 },
      transferBytes: 0,
      longTaskCount: 0,
      totalBlockingTimeMs: 0,
      smoothness: { longAnimationFrameCount: 0, totalLongAnimationFrameMs: 0, maxLongAnimationFrameMs: 0 },
      consoleErrors: [],
      pageErrors: [],
      requestFailures: []
    };
  }

  function flow(id: string, path: string, steps: FrontendStepResult[]): FrontendFlowResult {
    return {
      id,
      rep: 0,
      cacheMode: "cold",
      profile: "desktop",
      status: "ok",
      startedAt: "2026-06-18T00:00:00.000Z",
      durationMs: steps.reduce((sum, item) => sum + item.durationMs, 0),
      route: {
        id,
        path,
        sourceFile: `apps/web/app/app/${id}/page.tsx`,
        origin: "hub",
        authState: "authenticated",
        dynamic: false
      },
      steps
    };
  }

  it("summarizes flow costs and names the dominant segment", () => {
    const flow: FrontendFlowResult = {
      id: "documents.r0.cold",
      rep: 0,
      cacheMode: "cold",
      profile: "desktop",
      status: "ok",
      startedAt: "2026-06-18T00:00:00.000Z",
      durationMs: 120,
      route: {
        id: "documents",
        path: "/documents",
        sourceFile: "apps/web/app/app/documents/page.tsx",
        origin: "hub",
        authState: "authenticated",
        dynamic: false,
        area: "knowledge",
        dashboardDomains: ["documents"],
        apiDependencies: ["/api/dashboards/documents", "/api/documents/graph"],
        boundaryCoverage: { loadingFiles: ["apps/web/app/app/documents/loading.tsx"], errorFiles: [] },
        clientComponentFiles: ["apps/web/app/app/documents/page-client.tsx"]
      },
      steps: [
        {
          id: "documents.r0.cold.load",
          name: "Load /documents",
          kind: "load",
          status: "ok",
          startedAt: "2026-06-18T00:00:00.000Z",
          durationMs: 100,
          route: "/documents",
          cacheMode: "cold",
          profile: "desktop",
          segments: { networkMs: 70, scriptMs: 20, renderMs: 0, paintMs: 1, idleMs: 9 },
          webVitals: { FCP: 30, LCP: 80, CLS: 0, TTFB: 12 },
          networkRequests: [{
            url: "http://app.localhost:3091/api/documents/graph",
            method: "GET",
            status: 200,
            type: "Fetch",
            serverTiming: [{ name: "documents_graph", durationMs: 12.5 }],
            transferBytes: 240,
            timing: { queueMs: 0, dnsMs: 0, connectMs: 0, tlsMs: 0, requestMs: 1, ttfbMs: 10, downloadMs: 1, totalMs: 12 }
          }],
          networkRequestCount: 1,
          assetWeight: { jsBytes: 10, cssBytes: 5, imageBytes: 0, fontBytes: 0, otherBytes: 0, totalBytes: 15, decodedBytes: 30 },
          transferBytes: 15,
          longTaskCount: 1,
          totalBlockingTimeMs: 8,
          smoothness: { longAnimationFrameCount: 1, totalLongAnimationFrameMs: 64, maxLongAnimationFrameMs: 64 },
          consoleErrors: [],
          pageErrors: [],
          requestFailures: []
        }
      ]
    };

    const report = buildFrontendBenchmarkReport({
      headless: true,
      viewport: { width: 1440, height: 1000 },
      evidence: FULL_GATE_EVIDENCE,
      routeCount: 1,
      flows: [flow]
    });

    expect(report.metricSummaries.some((summary) => summary.metric === "web-vital.LCP" && summary.p50 === 80 && summary.p95 === 80)).toBe(true);
    expect(report.dominantCosts[0]).toMatchObject({
      flowId: "documents.r0.cold",
      stepId: "documents.r0.cold.load",
      dominantSegment: "networkMs",
      dominantMs: 70
    });
    expect(report.coverage).toMatchObject({
      routeCount: 1,
      flowCount: 1,
      stepKinds: { load: 1, interaction: 0, "soft-nav": 0 },
      profiles: [{ profile: "desktop", flowCount: 1, failedFlowCount: 0, stepCount: 1 }],
      boundaryCoverage: { routesWithLoadingBoundary: 1, routesWithClientComponents: 1 },
      serverTiming: { requestCount: 1, metricCount: 1, routesWithServerTiming: 1 },
      smoothness: { longAnimationFrameCount: 1, routesWithLongAnimationFrames: 1, maxLongAnimationFrameMs: 64 }
    });
    expect(report.metricSummaries).toContainEqual(expect.objectContaining({
      metric: "server-timing.duration",
      p50: 12.5
    }));
    expect(report.metricSummaries).toContainEqual(expect.objectContaining({
      metric: "smoothness.long-animation-frame.max",
      p50: 64
    }));
  });

  it("counts hard-load page lifecycle web vitals once per flow instead of soft-nav updates", () => {
    const report = buildFrontendBenchmarkReport({
      headless: true,
      viewport: { width: 1440, height: 1000 },
      evidence: {
        ...FULL_GATE_EVIDENCE,
        routes: { discoveredRouteCount: 2, selectedRouteCount: 2 },
        expectedFlowCount: 2
      },
      routeCount: 2,
      flows: [
        flow("activity", "/activity", [
          step({ id: "activity.load", kind: "load", route: "/activity", webVitals: { TTFB: 80, FCP: 90, LCP: 150, CLS: 0.01 } }),
          step({ id: "activity.interact", kind: "interaction", route: "/activity", webVitals: { TTFB: 80, FCP: 90, LCP: 180, CLS: 0.02, INP: 120 } })
        ]),
        flow("agents", "/agents", [
          step({ id: "agents.load", kind: "load", route: "/agents", webVitals: { TTFB: 10, FCP: 60, LCP: 70, CLS: 0.005 } }),
          step({ id: "agents.interact", kind: "interaction", route: "/agents", webVitals: { TTFB: 10, FCP: 60, LCP: 72, CLS: 0.005, INP: 50 } })
        ])
      ]
    });

    const summary = (metric: string) => report.metricSummaries.find((item) => item.metric === metric);
    expect(summary("web-vital.TTFB")).toMatchObject({ count: 2, p50: 10, p95: 80 });
    expect(summary("web-vital.FCP")).toMatchObject({ count: 2, p50: 60, p95: 90 });
    expect(summary("web-vital.LCP")).toMatchObject({ count: 2, p50: 70, p95: 150 });
    expect(summary("web-vital.CLS")).toMatchObject({ count: 2, p50: 0.005, p95: 0.01 });
    expect(summary("web-vital.INP")).toMatchObject({ count: 2, p50: 50, p95: 120 });
  });

  it("emits build-mode full-gate diagnostics for route/API/domain/profile/cache coverage", () => {
    const routes: FrontendRouteSpec[] = [
      {
        id: "command-center",
        path: "/command-center",
        sourceFile: "apps/web/app/app/command-center/page.tsx",
        origin: "hub",
        authState: "authenticated",
        dynamic: false,
        area: "command-center",
        dashboardDomains: ["command-center"],
        apiDependencies: ["/api/dashboards/command-center"]
      },
      {
        id: "documents",
        path: "/documents",
        sourceFile: "apps/web/app/app/documents/page.tsx",
        origin: "hub",
        authState: "authenticated",
        dynamic: false,
        area: "knowledge",
        dashboardDomains: ["documents"],
        apiDependencies: ["/api/dashboards/documents"]
      }
    ];
    const profiles = ["desktop", "mobile", "reduced-motion", "throttled"] as const;
    const cacheModes = ["cold", "warm"] as const;
    const flows = routes.flatMap((route) =>
      profiles.flatMap((profileName) =>
        cacheModes.map((cacheMode) => flow(`${route.id}-${profileName}-${cacheMode}`, route.path, [
          step({ id: `${route.id}-${profileName}-${cacheMode}.load`, kind: "load", route: route.path, webVitals: { TTFB: 10, LCP: 80 } })
        ]))
      )
    ).map((item) => ({
      ...item,
      cacheMode: item.id.endsWith("-warm") ? "warm" as const : "cold" as const,
      profile: profiles.find((profileName) => item.id.includes(`-${profileName}-`)) ?? "desktop",
      route: routes.find((route) => item.id.startsWith(route.id)) ?? routes[0]!
    }));

    const report = buildFrontendBenchmarkReport({
      headless: true,
      viewport: { width: 1440, height: 1000 },
      profiles: profiles.map((name) => ({
        name,
        description: name,
        viewport: { width: 1440, height: 1000 },
        mobile: name === "mobile" || name === "throttled",
        deviceScaleFactor: name === "mobile" || name === "throttled" ? 3 : 1
      })),
      evidence: {
        server: { startedByBenchmark: true, webMode: "build" },
        routes: { discoveredRouteCount: 2, selectedRouteCount: 2 },
        reps: 1,
        cacheModes: [...cacheModes],
        profiles: [...profiles],
        apiProbes: { enabled: true, plannedCount: 4, completedCount: 4 },
        expectedFlowCount: 16
      },
      routeCount: 2,
      routes,
      flows,
      apiProbes: [
        { id: "api-command", path: "/api/dashboards/command-center", source: "route-metadata", routeIds: ["command-center"], startedAt: "2026-07-07T00:00:00.000Z", status: "ok", httpStatus: 200, durationMs: 4, ttfbMs: 3, transferBytes: 10, decodedBytes: 10, serverTiming: [] },
        { id: "api-docs", path: "/api/dashboards/documents", source: "route-metadata", routeIds: ["documents"], startedAt: "2026-07-07T00:00:00.000Z", status: "ok", httpStatus: 200, durationMs: 4, ttfbMs: 3, transferBytes: 10, decodedBytes: 10, serverTiming: [] },
        { id: "api-dashboard-domain", path: "/api/dashboards/workspace", source: "dashboard-domain", routeIds: [], startedAt: "2026-07-07T00:00:00.000Z", status: "ok", httpStatus: 200, durationMs: 4, ttfbMs: 3, transferBytes: 10, decodedBytes: 10, serverTiming: [] },
        { id: "api-health", path: "/api/health", source: "core-api", routeIds: [], startedAt: "2026-07-07T00:00:00.000Z", status: "ok", httpStatus: 200, durationMs: 4, ttfbMs: 3, transferBytes: 10, decodedBytes: 10, serverTiming: [] }
      ]
    });

    expect(report.fullGate).toMatchObject({
      ready: true,
      reasons: [],
      required: { routeCount: 2, flowCount: 16, apiProbeSources: ["route-metadata", "dashboard-domain", "core-api"] },
      observed: {
        routeAreaCount: 2,
        dashboardDomainCount: 2,
        apiDependencyCount: 4,
        routesWithProbeCoverage: 2,
        profileFlowCounts: { desktop: 4, mobile: 4, "reduced-motion": 4, throttled: 4 },
        cacheModeFlowCounts: { cold: 8, warm: 8 }
      }
    });
  });

  it("classifies stale chunk failures as infrastructure full-gate failures", () => {
    const staleFlow = flow("documents", "/documents", [
      {
        ...step({ id: "documents.load", kind: "load", route: "/documents", webVitals: { TTFB: 10, LCP: 80 } }),
        status: "error" as const,
        pageErrors: ["ChunkLoadError: Loading chunk 6289 failed for /_next/static/chunks/6289.js"],
        error: "ChunkLoadError: Loading chunk 6289 failed"
      }
    ]);
    staleFlow.status = "error";
    staleFlow.error = "ChunkLoadError: Loading chunk 6289 failed";

    const report = buildFrontendBenchmarkReport({
      headless: true,
      viewport: { width: 1440, height: 1000 },
      profiles: [{ name: "desktop", description: "desktop", viewport: { width: 1440, height: 1000 }, mobile: false, deviceScaleFactor: 1 }],
      evidence: FULL_GATE_EVIDENCE,
      routeCount: 1,
      flows: [staleFlow]
    });

    expect(report.fullGate.ready).toBe(false);
    expect(report.fullGate.reasons).toContain("infra:stale-chunk-failure");
    expect(report.fullGate.reasons).toContain("infra:server-or-network-failure");
    expect(report.fullGate.observed.staleChunkFailureCount).toBeGreaterThan(0);
    expect(report.fullGate.failureSamples.join("\n")).toContain("ChunkLoadError");
  });
});

describe("frontend static coverage summary", () => {
  it("discovers stable dashboard and core API probes from selected routes", () => {
    const routes: FrontendRouteSpec[] = [{
      id: "documents",
      path: "/documents",
      sourceFile: "apps/web/app/app/documents/page.tsx",
      origin: "hub",
      authState: "authenticated",
      dynamic: false,
      dashboardDomains: ["documents"],
      apiDependencies: ["/api/dashboards/documents", "/api/documents/content"]
    }];

    const probes = discoverFrontendApiProbes(routes);
    expect(probes).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: "/api/dashboards/documents", source: "route-metadata", routeIds: ["documents"] }),
      expect.objectContaining({ path: "/api/dashboards/workspace-setup-progress", source: "dashboard-domain" }),
      expect.objectContaining({ path: "/api/health", source: "core-api" }),
      expect.objectContaining({ path: "/api/ready", source: "core-api" })
    ]));
    expect(probes.map((probe) => probe.path)).not.toContain("/api/documents/content");
  });

  it("counts each API dependency exactly on larger route/API datasets", () => {
    const routes: FrontendRouteSpec[] = [];
    for (let i = 0; i < 200; i++) {
      const apiDeps: string[] = [];
      for (let j = 0; j < 20; j++) {
        apiDeps.push(`/api/endpoint-${(i + j) % 100}`);
      }
      routes.push({
        id: `route-${i}`,
        path: `/path/${i}`,
        sourceFile: "app/page.tsx",
        origin: "hub",
        authState: "authenticated",
        dynamic: false,
        apiDependencies: apiDeps
      });
    }

    const apiProbeSpecs = [];
    for (let k = 0; k < 100; k++) {
      apiProbeSpecs.push({
        id: `probe-${k}`,
        path: `/api/endpoint-${k}`,
        source: "core-api" as const,
        routeIds: []
      });
    }

    const coverage = buildFrontendCoverageSummary({ routes, apiProbeSpecs });

    expect(coverage.routeCount).toBe(200);
    expect(coverage.apiDependencies).toEqual(Array.from({ length: 100 }, (_, index) => ({
      path: `/api/endpoint-${index}`,
      routeCount: 40,
      observedRequestCount: 0,
      probeCount: 1
    })).sort((left, right) => left.path.localeCompare(right.path)));
  });

  it("counts distinct route IDs for each dependency even when route rows repeat", () => {
    const base: FrontendRouteSpec = {
      id: "skills", path: "/skills", sourceFile: "app/skills/page.tsx",
      origin: "hub", authState: "authenticated", dynamic: false,
      apiDependencies: ["/api/skills", "/api/skills"]
    };
    const coverage = buildFrontendCoverageSummary({ routes: [
      base,
      { ...base, apiDependencies: ["/api/skills", "/api/shared"] },
      { ...base, id: "other", apiDependencies: ["/api/shared"] }
    ] });
    expect(coverage.apiDependencies).toEqual([
      { path: "/api/shared", routeCount: 2, observedRequestCount: 0, probeCount: 0 },
      { path: "/api/skills", routeCount: 1, observedRequestCount: 0, probeCount: 0 }
    ]);
  });

  it("builds a route-only coverage map for dry-runs", () => {
    const coverage = buildFrontendCoverageSummary({
      profiles: [{
        name: "mobile",
        description: "test",
        viewport: { width: 390, height: 844 },
        mobile: true,
        deviceScaleFactor: 3
      }],
      routes: [
        {
          id: "command-center",
          path: "/command-center",
          sourceFile: "apps/web/app/app/command-center/page.tsx",
          origin: "hub",
          authState: "authenticated",
          dynamic: false,
          area: "command-center",
          dashboardDomains: ["command-center"],
          apiDependencies: ["/api/dashboards/command-center"],
          boundaryCoverage: { loadingFiles: ["apps/web/app/app/command-center/loading.tsx"], errorFiles: ["apps/web/app/app/error.tsx"] },
          clientComponentFiles: ["apps/web/app/app/command-center/page-client.tsx"]
        }
      ],
      apiProbes: [{
        id: "api-health",
        path: "/api/health",
        source: "core-api",
        routeIds: [],
        startedAt: "2026-06-18T00:00:00.000Z",
        status: "ok",
        httpStatus: 200,
        durationMs: 12,
        ttfbMs: 10,
        transferBytes: 120,
        decodedBytes: 120,
        serverTiming: []
      }]
    });

    expect(coverage).toMatchObject({
      routeCount: 1,
      profileCount: 1,
      flowCount: 0,
      apiProbeCount: 1,
      failedApiProbeCount: 0,
      profiles: [{ profile: "mobile", flowCount: 0, apiProbeCount: 1 }],
      routesByArea: [{
        area: "command-center",
        routeCount: 1,
        flowCount: 0,
        dashboardDomains: ["command-center"],
        apiDependencies: ["/api/dashboards/command-center"]
      }],
      boundaryCoverage: {
        routesWithLoadingBoundary: 1,
        routesWithErrorBoundary: 1,
        routesWithClientComponents: 1
      },
      dashboardDomains: [{ domain: "command-center", routeCount: 1, flowCount: 0 }],
      apiProbes: {
        statusClasses: { "2xx": 1 },
        routesWithProbeCoverage: 0
      }
    });
  });
});

describe("frontend interaction safety", () => {
  class FakeWebSocket {
    static instances: FakeWebSocket[] = [];

    readonly sent: string[] = [];
    private readonly listeners = new Map<string, Set<(event: { data?: unknown }) => void>>();

    constructor(readonly url: string) {
      FakeWebSocket.instances.push(this);
      queueMicrotask(() => this.dispatch("open", {}));
    }

    addEventListener(type: string, listener: (event: { data?: unknown }) => void): void {
      const listeners = this.listeners.get(type) ?? new Set<(event: { data?: unknown }) => void>();
      listeners.add(listener);
      this.listeners.set(type, listeners);
    }

    removeEventListener(type: string, listener: (event: { data?: unknown }) => void): void {
      this.listeners.get(type)?.delete(listener);
    }

    send(data: string): void {
      this.sent.push(data);
    }

    close(): void {
      this.dispatch("close", {});
    }

    emitMessage(data: unknown): void {
      this.dispatch("message", { data });
    }

    private dispatch(type: string, event: { data?: unknown }): void {
      for (const listener of this.listeners.get(type) ?? []) listener(event);
    }
  }

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    FakeWebSocket.instances = [];
  });

  it("only selects visible form controls and buttons for synthetic interactions", () => {
    const runnerSource = readFileSync(
      resolve(dirname(fileURLToPath(import.meta.url)), "../src/frontend/runner.ts"),
      "utf8"
    );
    expect(runnerSource).toContain("getClientRects().length > 0");
    expect(runnerSource).toContain(".filter(isVisible)");
  });

  it("treats only the route-loading fallback as pending, not every loading-tagged view", () => {
    const runnerSource = readFileSync(
      resolve(dirname(fileURLToPath(import.meta.url)), "../src/frontend/runner.ts"),
      "utf8"
    );
    expect(runnerSource).toContain("pendingRouteFallback");
    expect(runnerSource).toContain("heading === 'Loading'");
    expect(runnerSource).toContain("Preparing the selected hub surface.");
  });

  it("does not soft-navigate through unrelated fallback links", () => {
    const runnerSource = readFileSync(
      resolve(dirname(fileURLToPath(import.meta.url)), "../src/frontend/runner.ts"),
      "utf8"
    );
    expect(runnerSource).toContain("hasSoftNavTarget");
    expect(runnerSource).not.toContain("const fallback = exact ||");
  });

  it("cleans up benchmark resources when browser startup fails", () => {
    const runnerSource = readFileSync(
      resolve(dirname(fileURLToPath(import.meta.url)), "../src/frontend/runner.ts"),
      "utf8"
    );
    const cdpSource = readFileSync(
      resolve(dirname(fileURLToPath(import.meta.url)), "../src/frontend/cdp.ts"),
      "utf8"
    );

    expect(runnerSource).toContain("let web: Awaited<ReturnType<typeof startWebServer>> | undefined");
    expect(runnerSource).toContain("assertTcpPortAvailable(input.port)");
    expect(runnerSource).toContain("terminateChildProcess(child)");
    expect(runnerSource).toContain("next ${nextCommand} exited before readiness");
    expect(runnerSource).toContain("detached: process.platform !== \"win32\"");
    expect(runnerSource).toContain("chrome = await launchChrome");
    expect(runnerSource).toContain("chrome?.close()");
    expect(runnerSource).toContain("web?.close()");
    expect(cdpSource).toContain("cleanupChromeLaunch(child, userDataDir)");
    expect(cdpSource).toContain("Promise.race([");
  });

  it("isolates each measured frontend flow in its own page", () => {
    const runnerSource = readFileSync(
      resolve(dirname(fileURLToPath(import.meta.url)), "../src/frontend/runner.ts"),
      "utf8"
    );
    const cdpSource = readFileSync(
      resolve(dirname(fileURLToPath(import.meta.url)), "../src/frontend/cdp.ts"),
      "utf8"
    );

    expect(runnerSource).toContain("let page: CdpClient | undefined");
    expect(runnerSource).toContain("page = await chrome.createPage()");
    expect(runnerSource).toContain("tracker = requestTracker(page)");
    expect(runnerSource).toContain("tracker?.off()");
    expect(runnerSource).toContain("await page.close()");
    expect(runnerSource).toContain("CDP_EVALUATE_TIMEOUT_MS");
    expect(cdpSource).toContain("DEFAULT_CDP_COMMAND_TIMEOUT_MS");
    expect(cdpSource).toContain("TARGET_CLOSE_TIMEOUT_MS");
    expect(cdpSource).toContain("Timed out waiting for CDP command");
    expect(cdpSource).toContain("controller.abort()");
  });

  it("times out unanswered CDP commands and ignores late responses", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", FakeWebSocket as unknown as typeof WebSocket);

    const client = await CdpClient.connect("ws://127.0.0.1/devtools/page/timeout-test");
    const socket = FakeWebSocket.instances[0]!;
    const timedOut = client.send("Runtime.evaluate", { expression: "window.__never_resolves__" }, 25);
    const timeoutAssertion = expect(timedOut).rejects.toThrow(/Timed out waiting for CDP command Runtime\.evaluate after 25ms/);

    expect(JSON.parse(socket.sent[0]!)).toMatchObject({
      id: 1,
      method: "Runtime.evaluate",
      params: { expression: "window.__never_resolves__" }
    });

    await vi.advanceTimersByTimeAsync(25);
    await timeoutAssertion;

    socket.emitMessage(JSON.stringify({ id: 1, result: { late: true } }));

    const answered = client.send("Runtime.evaluate", { expression: "1 + 1" }, 25);
    expect(JSON.parse(socket.sent[1]!)).toMatchObject({ id: 2, method: "Runtime.evaluate" });
    socket.emitMessage(JSON.stringify({ id: 2, result: { value: 2 } }));
    await expect(answered).resolves.toEqual({ value: 2 });
    await vi.advanceTimersByTimeAsync(50);
  });

  // F-BENCH-CDP-PRECOMMAND-HANG-001: the pre-command setup path (WebSocket open +
  // `/json/new` tab creation) must be bounded, or a wedged endpoint hangs the
  // per-route loop before the per-command send() timeout can ever apply.
  it("times out a CDP connect whose socket never opens", async () => {
    vi.useFakeTimers();
    class SilentWebSocket {
      constructor(readonly url: string) {}
      addEventListener(): void {
        // Never dispatches open or error — models a wedged DevTools socket.
      }
      removeEventListener(): void {}
      close(): void {}
    }
    vi.stubGlobal("WebSocket", SilentWebSocket as unknown as typeof WebSocket);

    const pending = CdpClient.connect("ws://127.0.0.1/devtools/page/never-opens", undefined, 25);
    const assertion = expect(pending).rejects.toThrow(/Timed out connecting to Chrome DevTools .* after 25ms/);
    await vi.advanceTimersByTimeAsync(25);
    await assertion;
  });

  it("aborts Chrome tab creation when the /json/new fetch hangs past the timeout", async () => {
    vi.useFakeTimers();
    let observedSignal: AbortSignal | undefined;
    vi.stubGlobal("fetch", (_url: unknown, init?: { signal?: AbortSignal }) => {
      observedSignal = init?.signal;
      return new Promise((_resolve, reject) => {
        // Model a hung `/json/new`: the request only settles when aborted.
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      });
    });

    const pending = createTab(9222, 25);
    const assertion = expect(pending).rejects.toThrow(/Chrome tab creation timed out after 25ms/);
    await vi.advanceTimersByTimeAsync(25);
    await assertion;
    expect(observedSignal?.aborted).toBe(true);
  });

  it("threads the benchmark timeout through createPage into tab creation and the CDP socket connect", () => {
    const cdpSource = readFileSync(
      resolve(dirname(fileURLToPath(import.meta.url)), "../src/frontend/cdp.ts"),
      "utf8"
    );
    expect(cdpSource).toContain("async createPage(timeoutMs: number = input.timeoutMs)");
    expect(cdpSource).toContain("createTab(input.port, timeoutMs)");
    expect(cdpSource).toContain("CdpClient.connect(tab.webSocketDebuggerUrl, { port: input.port, targetId: tab.targetId }, timeoutMs)");
    expect(cdpSource).toContain("Timed out connecting to Chrome DevTools");
    expect(cdpSource).toContain("Chrome tab creation timed out after");
    expect(cdpSource).toContain("controller.abort()");
  });
});

describe("frontend dynamic-route materialization + web-build lane", () => {
  const dynamicRoute: FrontendRouteSpec = {
    id: "fleet-key",
    path: "/fleet/__bench__",
    sourceFile: "apps/web/app/app/fleet/[key]/page.tsx",
    origin: "hub",
    authState: "authenticated",
    dynamic: true
  };
  const staticRoute: FrontendRouteSpec = {
    id: "agents",
    path: "/agents",
    sourceFile: "apps/web/app/app/agents/page.tsx",
    origin: "hub",
    authState: "authenticated",
    dynamic: false
  };
  const fallback = (route: FrontendRouteSpec) => `task:${route.id}`;

  it("leaves static routes untouched (no navPath, never the placeholder)", () => {
    const out = materializeDynamicRoutes([staticRoute], {}, fallback)[0]!;
    expect(out.navPath).toBeUndefined();
    expect(out.path).toBe("/agents");
  });

  it("substitutes a real id from the map for a dynamic route, replacing the __bench__ placeholder", () => {
    const out = materializeDynamicRoutes([dynamicRoute], { "fleet-key": "task:real-123" }, fallback)[0]!;
    expect(out.path).toBe("/fleet/__bench__"); // reporting key stays placeholder-stable
    expect(out.navPath).toBe(`/fleet/${encodeURIComponent("task:real-123")}`);
    expect(out.navPath).not.toContain("__bench__");
  });

  it("falls back to a deterministic synthetic id when no real id is known", () => {
    const out = materializeDynamicRoutes([dynamicRoute], {}, fallback)[0]!;
    expect(out.navPath).toBe(`/fleet/${encodeURIComponent("task:fleet-key")}`);
    expect(out.navPath).not.toContain("__bench__");
  });

  it("keys by placeholder path when the id is not in the map", () => {
    const out = materializeDynamicRoutes([dynamicRoute], { "/fleet/__bench__": "run:abc" }, fallback)[0]!;
    expect(out.navPath).toBe(`/fleet/${encodeURIComponent("run:abc")}`);
  });

  it("startWebServer has a production-build lane gated on webMode", () => {
    const runnerSource = readFileSync(
      resolve(dirname(fileURLToPath(import.meta.url)), "../src/frontend/runner.ts"),
      "utf8"
    );
    expect(runnerSource).toContain('input.webMode === "build"');
    expect(runnerSource).toContain("createFrontendDemoWebEnv({ baseUrl: input.baseUrl })");
    expect(runnerSource).toContain("runBuildStep(input.repoRoot, demoRuntime.env, input.buildTimeoutMs)");
    expect(runnerSource).toContain('const nextCommand = input.webMode === "build" ? "start" : "dev"');
    expect(runnerSource).toContain("route.navPath ?? route.path");
  });

  it("gives production demo web runs a durable temporary JSONL store", () => {
    const runtime = createFrontendDemoWebEnv({
      baseUrl: "http://app.localhost:3101",
      env: { NODE_ENV: "production" } as NodeJS.ProcessEnv
    });

    try {
      expect(runtime.env.SERAI_FORCE_DEMO).toBe("1");
      expect(runtime.env.SERAI_RUNTIME_MODE).toBe("demo");
      expect(runtime.env.SERAI_STORE_PATH).toBe(runtime.storePath);
      expect(runtime.storePath).toMatch(/serai-frontend-bench-store-/);
      expect(runtime.storePath).toMatch(/store\.jsonl$/);
      expect(runtime.env.NEXT_PUBLIC_APP_URL).toBe("http://app.localhost:3101");
      expect(existsSync(dirname(runtime.storePath))).toBe(true);
    } finally {
      runtime.cleanup();
    }

    expect(existsSync(dirname(runtime.storePath))).toBe(false);
  });

  it("preserves an operator-provided frontend demo store path", () => {
    const root = mkdtempSync(join(tmpdir(), "serai-frontend-bench-existing-store-"));
    const storePath = join(root, "existing-store.jsonl");
    const runtime = createFrontendDemoWebEnv({
      baseUrl: "http://app.localhost:3102",
      env: { SERAI_STORE_PATH: storePath } as NodeJS.ProcessEnv
    });

    try {
      expect(runtime.storePath).toBe(storePath);
      expect(runtime.env.SERAI_STORE_PATH).toBe(storePath);
      expect(runtime.env.SERAI_RUNTIME_MODE).toBe("demo");
      runtime.cleanup();
      expect(existsSync(root)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("frontend segment attribution (network busy-time as a union, not a sum)", () => {
  describe("networkBusyMs", () => {
    it("merges overlapping parallel requests instead of summing them", () => {
      // Sum would be 100 + 100 + 60 = 260; the union is [0,150] (150) + [200,260] (60) = 210.
      const busy = networkBusyMs(
        [
          { startNodeMs: 0, endNodeMs: 100 },
          { startNodeMs: 50, endNodeMs: 150 },
          { startNodeMs: 200, endNodeMs: 260 }
        ],
        0,
        300
      );
      expect(busy).toBe(210);
    });

    it("clamps a request that overruns the step window to the window end", () => {
      expect(networkBusyMs([{ startNodeMs: 10, endNodeMs: 200 }], 0, 100)).toBe(90);
    });

    it("falls back to the window end when a request has no recorded end", () => {
      expect(networkBusyMs([{ startNodeMs: 30 }], 0, 100)).toBe(70);
    });

    it("excludes long-lived dev streams and requests that started outside the window", () => {
      const busy = networkBusyMs(
        [
          { startNodeMs: 20, endNodeMs: 30, longLived: true }, // dropped: long-lived
          { startNodeMs: -5, endNodeMs: 40 }, // dropped: started before the window
          { startNodeMs: 10, endNodeMs: 50 } // kept: 40ms
        ],
        0,
        100
      );
      expect(busy).toBe(40);
    });

    it("returns 0 for no in-window requests", () => {
      expect(networkBusyMs([], 0, 100)).toBe(0);
    });
  });

  describe("buildSegments", () => {
    const entries = [
      { entryType: "longtask", duration: 30 },
      { entryType: "paint" },
      { entryType: "largest-contentful-paint" },
      { entryType: "layout-shift", duration: 5 }
    ];

    it("gives script/render/paint real budget once network no longer saturates the step", () => {
      const segments = buildSegments({ durationMs: 100, networkMs: 40, entries });
      expect(segments.networkMs).toBe(40);
      expect(segments.scriptMs).toBe(30); // longtask total
      expect(segments.renderMs).toBe(5); // layout-shift total
      expect(segments.paintMs).toBe(2); // 2 paint-class entries * 1ms
      expect(segments.idleMs).toBe(23); // 100 - 40 - 30 - 5 - 2
    });

    it("still attributes the whole step to network when genuinely network-bound", () => {
      const segments = buildSegments({ durationMs: 100, networkMs: 120, entries });
      expect(segments.networkMs).toBe(100);
      expect(segments.scriptMs).toBe(0);
      expect(segments.renderMs).toBe(0);
      expect(segments.paintMs).toBe(0);
      expect(segments.idleMs).toBe(0);
    });

    it("regression: parallel requests no longer starve script time to zero (union vs sum)", () => {
      // Two overlapping 100ms requests over a 200ms step. The OLD sum (200ms) saturated
      // the whole step and forced scriptMs to 0; the union (150ms) leaves 50ms of budget,
      // so the 30ms long task is attributed to script.
      const requests = [
        { startNodeMs: 0, endNodeMs: 100 },
        { startNodeMs: 50, endNodeMs: 150 }
      ];
      const busy = networkBusyMs(requests, 0, 200);
      expect(busy).toBe(150);
      const segments = buildSegments({ durationMs: 200, networkMs: busy, entries: [{ entryType: "longtask", duration: 30 }] });
      expect(segments.scriptMs).toBe(30);
      expect(segments.networkMs).toBe(150);
    });
  });
});
