import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { brotliCompressSync, gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import {
  measureAllExitCode,
  parseMeasureAllArgs,
  runMeasureAll,
  type MeasureAllOptions
} from "../../src/system-eval/measure-all.js";
import { evaluateL2ReleaseEvidence } from "../../src/l2/report.js";
import { L2_KNOWN_BATTERY_TASK_IDS, L2_RELEASE_BATTERY_DIGEST, type L2CellOutcome } from "../../src/l2/types.js";
import { computeL2ArmContrast } from "../../src/l2/stats.js";
import {
  benchLatencyReport, bindTestEvidence, coldStartReport, EVIDENCE_TEST_IDENTITY,
  EVIDENCE_TEST_NOW, EVIDENCE_TEST_FRONTEND_BUILD, hookLatencyReport
} from "./admission-fixtures.js";
import { summarizeFrontendMetric } from "../../src/frontend/stats.js";
import {
  SYSTEM_EVAL_FRONTEND_PROFILES, SYSTEM_EVAL_FRONTEND_SCOPE,
  SYSTEM_EVAL_STANDARD_LATENCY_SCENARIOS
} from "../../src/system-eval/admission.js";
import { buildFrontendBenchmarkReport } from "../../src/frontend/report.js";
import type { FrontendBenchmarkReport } from "../../src/frontend/types.js";
import { SYSTEM_EVAL_SPEC } from "../../src/system-eval/spec.js";

/**
 * measure-all is exercised with INJECTED deterministic deps so the test is
 * hermetic (no disk fixtures, no real micro-bench timing variance) and the
 * commitReady invariants are exact. The mappers themselves are covered
 * end-to-end in measurements-map.test.ts; here we test the orchestrator's
 * assembly + precedence + the honest missing-evidence verdict.
 */

const DETERMINISTIC_TOKEN = () => ({ meanTokens: 2670.4, medianTokens: 2822.5, allSurvived: true });
const DETERMINISTIC_LATENCY = () => ({ p50Ms: 28 });
const MATCHING_HEAD = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const OTHER_HEAD = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const CLEAN_GIT = () => ({ head: MATCHING_HEAD, dirty: false });
const DIRTY_GIT = () => ({ head: MATCHING_HEAD, dirty: true });
const FRONTEND_COHORT_ROUTES = [
  { id: "command-center", path: "/command-center", sourceFile: "apps/web/app/app/command-center/page.tsx", origin: "hub", authState: "authenticated" },
  { id: "documents", path: "/documents", sourceFile: "apps/web/app/app/documents/page.tsx", origin: "hub", authState: "authenticated" }
];
const FRONTEND_PROBE_SPECS = [
  { id: "api-0", path: "/api/dashboards/command-center", source: "route-metadata", routeIds: ["command-center"] },
  { id: "api-1", path: "/api/dashboards/documents", source: "route-metadata", routeIds: ["documents"] },
  { id: "api-2", path: "/api/dashboards/agents", source: "dashboard-domain", routeIds: [] },
  { id: "api-3", path: "/api/dashboards/tools", source: "dashboard-domain", routeIds: [] },
  { id: "api-4", path: "/api/health", source: "core-api", routeIds: [] },
  { id: "api-5", path: "/api/ready", source: "core-api", routeIds: [] }
];
const TEST_WEB_BUDGETS = {
  "/(marketing)/page": 650,
  "/login/page": 425,
  "/app/layout": 540,
  "/app/command-center/page": 570,
  "/app/agents/page": 570,
  "/app/war-room/page": 650,
  "/app/documents/page": 700,
  "/app/documents/graph/page": 565,
  "/app/graph/page": 790
} as const;

function measuredWebBuild(kib = 520, layoutBudgetKiB = 540) {
  const routes = Object.keys(TEST_WEB_BUDGETS).sort();
  const pages: Record<string, string[]> = {};
  const artifacts = new Map<string, Buffer>();
  const results = routes.map((route, index) => {
    const bytes = route === "/app/layout" ? kib * 1024 : 1024;
    const assetPath = `static/chunks/route-${index}.js`;
    const content = Buffer.alloc(bytes, index + 1);
    const gzipBytes = gzipSync(content).length;
    const brotliBytes = brotliCompressSync(content).length;
    const sha256 = createHash("sha256").update(content).digest("hex");
    pages[route] = [assetPath];
    artifacts.set(assetPath, content);
    return {
      route,
      budgetKiB: route === "/app/layout" ? layoutBudgetKiB : TEST_WEB_BUDGETS[route as keyof typeof TEST_WEB_BUDGETS],
      kib: bytes / 1024,
      bytes,
      gzipBytes,
      brotliBytes,
      deltaBytes: 0,
      missing: false,
      pass: true,
      assets: [{ path: assetPath, bytes, gzipBytes, brotliBytes, missing: false, invalidPath: false, sha256 }]
    };
  });
  const appInputDigest = createHash("sha256").update(`app-input-${kib}`).digest("hex");
  const appOutputDigest = createHash("sha256").update(`app-output-${kib}`).digest("hex");
  const provenanceSha256 = createHash("sha256").update(`provenance-${kib}`).digest("hex");
  const harnessIdentity = createHash("sha256").update("measurement-harness-v2").digest("hex");
  const buildIdBytes = Buffer.from(appInputDigest);
  const manifestBytes = Buffer.from(JSON.stringify({ pages }));
  const report: Record<string, unknown> = {
    ok: true,
    codeVersion: MATCHING_HEAD,
    evidence: {
      kind: "next-build-assets",
      status: "measured",
      artifactRoot: ".next",
      buildIdPath: ".next/BUILD_ID",
      buildId: buildIdBytes.toString("utf8"),
      buildIdSha256: createHash("sha256").update(buildIdBytes).digest("hex"),
      provenancePath: ".next/serai-build-provenance.v1.json",
      provenanceSha256,
      appInputDigest,
      appOutputDigest,
      appGitHead: MATCHING_HEAD,
      measurementHarnessIdentity: harnessIdentity,
      manifestPath: ".next/app-build-manifest.json",
      manifestSha256: createHash("sha256").update(manifestBytes).digest("hex"),
      requiredRoutes: routes,
      measuredRoutes: routes,
      missingRoutes: [],
      measuredAssetCount: routes.length
    },
    results
  };
  const verifyProvenance = () => ({
    ok: true,
    reasons: [],
    provenancePath: ".next/serai-build-provenance.v1.json",
    provenanceSha256,
    harnessIdentity,
    currentInput: {
      digest: appInputDigest,
      git: { head: MATCHING_HEAD, dirty: false, dirtyDigest: createHash("sha256").update("").digest("hex") }
    },
    currentOutput: {
      digest: appOutputDigest,
      buildId: appInputDigest,
      buildIdSha256: createHash("sha256").update(buildIdBytes).digest("hex"),
      manifestSha256: createHash("sha256").update(manifestBytes).digest("hex"),
      assetCount: routes.length,
      assetBytes: results.reduce((sum, row) => sum + row.bytes, 0)
    }
  });
  return {
    report,
    verifyProvenance,
    readArtifact: (artifactPath: string): Buffer => {
      const normalizedPath = artifactPath.replaceAll("\\", "/");
      if (normalizedPath.endsWith("/apps/web/.next/BUILD_ID")) return buildIdBytes;
      if (normalizedPath.endsWith("/apps/web/.next/app-build-manifest.json")) return manifestBytes;
      const marker = "/apps/web/.next/";
      const offset = normalizedPath.lastIndexOf(marker);
      const relativePath = offset >= 0 ? normalizedPath.slice(offset + marker.length) : "";
      const content = artifacts.get(relativePath);
      if (!content) throw new Error(`missing test build artifact: ${artifactPath}`);
      return content;
    }
  };
}

function measuredWebBudgetReport(kib = 520, budgetKiB = 540): Record<string, unknown> {
  return measuredWebBuild(kib, budgetKiB).report;
}

function measuredWebArtifactReader(kib = 520) {
  return measuredWebBuild(kib).readArtifact;
}

function measuredWebProvenanceVerifier(kib = 520) {
  return measuredWebBuild(kib).verifyProvenance;
}

function cloneWebReport(kib = 520): Record<string, unknown> {
  return JSON.parse(JSON.stringify(measuredWebBudgetReport(kib))) as Record<string, unknown>;
}

function webReportEvidence(report: Record<string, unknown>): Record<string, unknown> {
  return report.evidence as Record<string, unknown>;
}

function webReportRow(report: Record<string, unknown>, route = "/app/layout"): Record<string, unknown> {
  const rows = report.results as Array<Record<string, unknown>>;
  const row = rows.find((candidate) => candidate.route === route);
  if (!row) throw new Error(`missing synthetic web report row: ${route}`);
  return row;
}

/** A synthetic perf-evidence result: the baseline web axis + all quality floors. */
function fakePerf() {
  return {
    metrics: { "web.first_load_js_kb": 520, "web.root_layout.raw_bytes": 9000, "context.compile.bytes": 12000 },
    quality: {
      floors: {
        l0_composite: 1,
        token_micro_survived: true,
        l1_never_used_rate: 0,
        l1_hint_hit_rate: 1,
        l1_bad_hint_rate: 0
      },
      signals: {
        l1_never_used_rate: 0,
        l1_hint_hit_rate: 1,
        l1_bad_hint_rate: 0
      },
      invariants: {
        "l0.public_corpus.digest": "e".repeat(64),
        "context.digest": "sha256-context"
      },
      coverage: {
        traces: 12,
        retrieval_rank: 7,
        skill_hints: 5
      }
    },
    collectors: {
      quality: { enabled: true, status: "ok", provenance: "measured" },
      context: { enabled: true, status: "ok" },
      "local-io": { enabled: true, status: "ok" }
    },
    artifactPaths: [
      "packages/bench/corpus/public"
    ]
  } as unknown as ReturnType<typeof import("../../src/system-eval/perf/collectors/index.js").collectPerfEvidence>;
}

function fakePerfWithoutWebAxis() {
  return {
    ...fakePerf(),
    metrics: { "web.root_layout.raw_bytes": 9000, "context.compile.bytes": 12000 }
  } as unknown as ReturnType<typeof import("../../src/system-eval/perf/collectors/index.js").collectPerfEvidence>;
}

const baseDeps = {
  token: DETERMINISTIC_TOKEN,
  latency: DETERMINISTIC_LATENCY,
  perf: fakePerf,
  readArtifact: measuredWebArtifactReader(),
  verifyWebBuildProvenance: measuredWebProvenanceVerifier(),
  captureIdentity: () => EVIDENCE_TEST_IDENTITY,
  captureFrontendBuild: () => EVIDENCE_TEST_FRONTEND_BUILD,
  now: () => new Date(EVIDENCE_TEST_NOW),
  executionRootMatches: () => true,
  frontendCohort: () => ({ routes: FRONTEND_COHORT_ROUTES, probes: FRONTEND_PROBE_SPECS, scope: SYSTEM_EVAL_FRONTEND_SCOPE })
};

function opts(partial: Partial<MeasureAllOptions> = {}): MeasureAllOptions {
  // Attribution runs by default; keep tests hermetic by NOT persisting to disk
  // and pinning the ledger stamp (no wall-clock). Individual tests can override.
  return { latency: false, live: false, pretty: false, noPersist: true, stamp: "2026-06-25T12:00:00.000Z", ...partial };
}

/** All $$ truth axes the perf+micro lanes alone cannot supply (no --latency). */
const TRUTH_AXES = [
  "l2_ktok_uncached",
  "l2_u",
  "web_first_load_js_kb",
  "web_lcp_p50",
  "web_ttfb_p50",
  "latency_micro_p50",
  "cli_cold_start_p50",
  "cli_hook_warm_p50",
  "cli_hook_hotpath_p50",
  "latency_bundle_frame_avg"
];

const BENCH_LATENCY_PRODUCT_DEFAULT_COVERAGE = {
  scenarios: [
    { name: "retrieval.mem0-vector-boot", status: "ok" },
    { name: "retrieval.host-vector-cache-boot", status: "ok" }
  ]
};
const FRONTEND_REQUIRED_PROFILES = ["desktop", "mobile", "reduced-motion", "throttled"] as const;
const FRONTEND_REQUIRED_CACHE_MODES = ["cold", "warm"] as const;
function frontendFullGateEvidence(): Record<string, unknown> {
  return {
    server: { startedByBenchmark: true, webMode: "build" },
    routes: { discoveredRouteCount: 2, selectedRouteCount: 2 },
    reps: 1,
    cacheModes: [...FRONTEND_REQUIRED_CACHE_MODES],
    profiles: [...FRONTEND_REQUIRED_PROFILES],
    apiProbes: { enabled: true, plannedCount: 6, completedCount: 6 },
    expectedFlowCount: 16
  };
}

function frontendFullGateReport(codeVersion: string = MATCHING_HEAD): Record<string, unknown> {
  const routeSpecs = [
    {
      id: "command-center",
      path: "/command-center",
      area: "command-center",
      sourceFile: "apps/web/app/app/command-center/page.tsx",
      origin: "hub",
      authState: "authenticated",
      dynamic: false,
      dashboardDomains: ["command-center"],
      apiDependencies: ["/api/dashboards/command-center"]
    },
    {
      id: "documents",
      path: "/documents",
      area: "knowledge",
      sourceFile: "apps/web/app/app/documents/page.tsx",
      origin: "hub",
      authState: "authenticated",
      dynamic: false,
      dashboardDomains: ["documents"],
      apiDependencies: ["/api/dashboards/documents"]
    }
  ];
  const flows = routeSpecs.flatMap((route) =>
    FRONTEND_REQUIRED_PROFILES.flatMap((profile) =>
      FRONTEND_REQUIRED_CACHE_MODES.map((cacheMode) => ({
        id: `${profile}.${route.id}.r0.${cacheMode}`,
        route,
        rep: 0,
        cacheMode,
        profile,
        status: "ok",
        startedAt: "2026-07-07T00:00:00.000Z",
        durationMs: 50,
        softNavigation: {
          status: "not-attempted", targetRoute: route.id === "command-center" ? "/documents" : "/command-center", reason: "target-not-present"
        },
        steps: ["load", "interaction"].map((kind) => ({
          id: `${profile}.${route.id}.r0.${cacheMode}.${kind}`,
          name: kind,
          kind,
          status: "ok",
          startedAt: "2026-07-07T00:00:00.000Z",
          durationMs: 50,
          route: route.path,
          cacheMode,
          profile,
          segments: { networkMs: 10, scriptMs: 10, renderMs: 10, paintMs: 5, idleMs: 15 },
          webVitals: kind === "load" ? { LCP: 72, TTFB: 15 } : {},
          ...(kind === "interaction" ? { interactionAction: "scroll" } : {}),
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
        }))
      }))
    )
  );
  const flowMultiplier = FRONTEND_REQUIRED_PROFILES.length * FRONTEND_REQUIRED_CACHE_MODES.length;
  return bindTestEvidence("frontend", {
    codeVersion,
    startedAt: EVIDENCE_TEST_NOW,
    suite: "frontend-ux", runId: "frontend-fixture", reps: 1, failedScenarioCount: 0,
    ...SYSTEM_EVAL_FRONTEND_SCOPE,
    frontendBuild: { before: EVIDENCE_TEST_FRONTEND_BUILD, after: EVIDENCE_TEST_FRONTEND_BUILD },
    frontend: {
      browser: {
        name: "chromium", headless: true, viewport: { width: 1440, height: 1000 },
        profiles: SYSTEM_EVAL_FRONTEND_PROFILES.map((profile) => ({ ...profile, description: "test fixture profile" }))
      },
      evidence: frontendFullGateEvidence(),
      routeCount: 2,
      flowCount: 16,
      coverage: {
        routeCount: 2,
        profileCount: 4,
        flowCount: 16,
        failedFlowCount: 0,
        apiProbeCount: 6,
        failedApiProbeCount: 0,
        stepKinds: { load: 16, "soft-nav": 0, interaction: 16 },
        interactionActions: { scroll: 16 },
        profiles: FRONTEND_REQUIRED_PROFILES.map((profile) => ({
          profile,
          flowCount: 4,
          failedFlowCount: 0,
          stepCount: 8,
          apiProbeCount: 6
        })),
        routesByArea: [
          {
            area: "command-center",
            routeCount: 1,
            flowCount: flowMultiplier,
            failedFlowCount: 0,
            dashboardDomains: ["command-center"],
            apiDependencies: ["/api/dashboards/command-center"]
          },
          {
            area: "knowledge",
            routeCount: 1,
            flowCount: flowMultiplier,
            failedFlowCount: 0,
            dashboardDomains: ["documents"],
            apiDependencies: ["/api/dashboards/documents"]
          }
        ],
        boundaryCoverage: { routesWithLoadingBoundary: 2, routesWithErrorBoundary: 1, routesWithClientComponents: 2 },
        dashboardDomains: [
          { domain: "command-center", routeCount: 1, flowCount: flowMultiplier },
          { domain: "documents", routeCount: 1, flowCount: flowMultiplier }
        ],
        apiDependencies: [
          { path: "/api/dashboards/command-center", routeCount: 1, observedRequestCount: 0, probeCount: 1 },
          { path: "/api/dashboards/documents", routeCount: 1, observedRequestCount: 0, probeCount: 1 }
        ],
        apiProbes: {
          bySource: [
            { source: "route-metadata", probeCount: 2, failedProbeCount: 0 },
            { source: "dashboard-domain", probeCount: 2, failedProbeCount: 0 },
            { source: "core-api", probeCount: 2, failedProbeCount: 0 }
          ],
          statusClasses: { "2xx": 6 },
          routesWithProbeCoverage: 2
        },
        serverTiming: { requestCount: 0, metricCount: 0, routesWithServerTiming: 0 },
        smoothness: { longAnimationFrameCount: 0, routesWithLongAnimationFrames: 0, maxLongAnimationFrameMs: 0 }
      },
      fullGate: {
        ready: true,
        reasons: [],
        required: {
          routeCount: 2,
          flowCount: 16,
          reps: 1,
          cacheModes: [...FRONTEND_REQUIRED_CACHE_MODES],
          profiles: [...FRONTEND_REQUIRED_PROFILES],
          apiProbeCount: 6,
          apiProbeSources: ["route-metadata", "dashboard-domain", "core-api"]
        },
        observed: {
          routeCount: 2,
          flowCount: 16,
          failedFlowCount: 0,
          apiProbeCount: 6,
          failedApiProbeCount: 0,
          routeAreaCount: 2,
          dashboardDomainCount: 2,
          apiDependencyCount: 2,
          routesWithProbeCoverage: 2,
          profileFlowCounts: { desktop: 4, mobile: 4, "reduced-motion": 4, throttled: 4 },
          cacheModeFlowCounts: { cold: 8, warm: 8 },
          apiProbeSourceCounts: { "route-metadata": 2, "dashboard-domain": 2, "core-api": 2 },
          staleChunkFailureCount: 0,
          infrastructureFailureCount: 0
        },
        failureSamples: []
      },
      flows,
      apiProbes: FRONTEND_PROBE_SPECS.map((probe) => ({
        ...probe,
        path: `${probe.path}?workspaceId=ws_demo&projectId=proj_serai&actorId=agent_codex`,
        startedAt: EVIDENCE_TEST_NOW, status: "ok", httpStatus: 200,
        durationMs: 10, ttfbMs: 5, transferBytes: 10, decodedBytes: 10, serverTiming: []
      })),
      metricSummaries: [
        summarizeFrontendMetric("web-vital.LCP", "ms", Array.from({ length: 16 }, () => 72)),
        summarizeFrontendMetric("web-vital.TTFB", "ms", Array.from({ length: 16 }, () => 15))
      ]
    }
  });
}

/** Recompute native summaries/coverage without running a browser or API probe. */
function rebuildFrontendReport(report: Record<string, unknown>): void {
  const body = report.frontend as unknown as FrontendBenchmarkReport;
  const routes = [...new Map(body.flows.map((flow) => [flow.route.id, flow.route])).values()];
  report.frontend = buildFrontendBenchmarkReport({
    headless: body.browser.headless, viewport: body.browser.viewport, profiles: body.browser.profiles,
    evidence: body.evidence, routeCount: routes.length, routes, flows: body.flows, apiProbes: body.apiProbes
  });
}
const L2_V1_TASK_IDS = [...L2_KNOWN_BATTERY_TASK_IDS["battery-v1"]];
const L2_V1_DECOY_TASK_IDS = Array.from({ length: 14 }, (_unused, index) => `l2-decoy-${String(index + 1).padStart(2, "0")}`);
const L2_V2_TASK_IDS = [...L2_KNOWN_BATTERY_TASK_IDS["battery-v2"]];

function l2CoverageCells(taskIds: string[], arms: string[] = ["hub-incumbent", "hub-off"]): Array<Record<string, unknown>> {
  return taskIds.flatMap((taskId) =>
    arms.map((arm) => ({
      taskId,
      arm,
      rep: 0,
      outcome: "success"
    }))
  );
}

function releaseL2Report(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  // Five off-arm failures over 14 tasks x 4 reps support +8.93pp lift. Every
  // token term is observed; the frozen estimator supplies the headline itself.
  const reps = 4, seed = 0, runId = "release-fixture";
  const cells: L2CellOutcome[] = L2_V1_TASK_IDS.flatMap((taskId, index) =>
    Array.from({ length: reps }, (_, rep) => (["hub-incumbent", "hub-off"] as const).map((arm) => {
      const success = arm === "hub-incumbent" || index * reps + rep >= 5;
      return { cellId: `${runId}:${taskId}:${arm}:r${rep}`, taskId, arm, rep,
        family: "fact-recall" as const, stratum: "presence" as const,
        outcome: success ? "success" as const : "failure" as const, success,
        groundTruthReadObserved: null, ktokInjectedUncached: arm === "hub-off" ? 0 : 20,
        ktokInjectedCached: 0, durationMs: 100, retried: false, evidence: ["Synthetic held-out observation"] };
    })).flat());
  return bindTestEvidence("l2", {
    runId, seed,
    codeVersion: MATCHING_HEAD,
    scoredAt: EVIDENCE_TEST_NOW,
    statsVersion: "stats-v1",
    adapter: "codex",
    batteryVersion: "battery-v1",
    batteryDigest: L2_RELEASE_BATTERY_DIGEST,
    arms: ["hub-incumbent", "hub-off"],
    reps,
    tuningVersions: { "hub-incumbent": "incumbent-v1" },
    coverage: {
      taskCount: L2_V1_TASK_IDS.length,
      tasks: L2_V1_TASK_IDS.map((taskId) => ({ taskId })),
      groups: { byScoringRole: { "held-out": L2_V1_TASK_IDS.length } }
    },
    evidenceProfile: {
      protocol: "runner-isolated-held-out",
      heldOutTaskCount: L2_V1_TASK_IDS.length,
      dogfoodTaskCount: 2,
      syntheticTaskCount: L2_V1_TASK_IDS.length - 2,
      dogfoodRatio: 2 / L2_V1_TASK_IDS.length,
      cohort: {
        runStatus: "completed",
        expectedArmCells: { "hub-incumbent": L2_V1_TASK_IDS.length * reps, "hub-off": L2_V1_TASK_IDS.length * reps },
        complete: true,
        reasons: []
      }
    },
    cells,
    hubLift: computeL2ArmContrast(cells, ["hub-incumbent", "hub-off"], { seed }),
    ...overrides
  });
}

it("accepts genuinely held-out L2 release evidence and rejects an all-gating claim with reasons", () => {
  const heldOut = releaseL2Report();
  expect(evaluateL2ReleaseEvidence(heldOut)).toEqual({ eligible: true, reasons: [] });

  const coverage = heldOut.coverage as Record<string, unknown>;
  const allGating = {
    ...heldOut,
    coverage: {
      ...coverage,
      groups: { byScoringRole: { gating: L2_V1_TASK_IDS.length } }
    }
  };
  const rejected = evaluateL2ReleaseEvidence(allGating);
  expect(rejected.eligible).toBe(false);
  expect(rejected.reasons).toContain(`held-out labels cover 0/${L2_V1_TASK_IDS.length} tasks`);
});

function l2MalformedCoverageCells(taskIds: string[], arms: string[] = ["hub-incumbent", "hub-off"]): Array<Record<string, unknown>> {
  return taskIds.flatMap((taskId) =>
    arms.map((arm) => ({
      taskId,
      arm
    }))
  );
}

describe("parseMeasureAllArgs — live L2 launcher flags", () => {
  it("parses --live plus L2 pass-through options", () => {
    const parsed = parseMeasureAllArgs([
      "--live",
      "--live-report-path", "reports/l2-live.json",
      "--battery", "packages/bench/battery/v5",
      "--arms", "hub-off,hub-incumbent",
      "--reps", "2",
      "--seed", "9",
      "--concurrency", "1",
      "--adapter", "codex",
      "--model", "gpt-5.5",
      "--runId=bench_l2_cli",
      "--pretty"
    ]);

    expect(parsed).toMatchObject({
      live: true,
      liveReportPath: "reports/l2-live.json",
      liveBattery: "packages/bench/battery/v5",
      liveArms: "hub-off,hub-incumbent",
      liveReps: "2",
      liveSeed: "9",
      liveConcurrency: "1",
      liveAdapter: "codex",
      liveModel: "gpt-5.5",
      liveRunId: "bench_l2_cli",
      pretty: true
    });
  });

  it("parses explicit verdict modes", () => {
    expect(parseMeasureAllArgs(["--verdict-mode", "release"]).verdictMode).toBe("release");
    expect(parseMeasureAllArgs(["--candidate"]).verdictMode).toBe("candidate");
    expect(parseMeasureAllArgs(["--steering"]).verdictMode).toBe("steering");
    expect(() => parseMeasureAllArgs(["--verdict-mode", "ship-it"])).toThrow("unknown --verdict-mode");
  });
});
describe("measureAllExitCode", () => {
  it("fails only an incomplete release gate", () => {
    const incomplete = runMeasureAll(opts(), baseDeps);
    expect(measureAllExitCode({ ...opts(), verdictMode: "steering" }, incomplete)).toBe(0);
    expect(measureAllExitCode({ ...opts(), verdictMode: "release" }, incomplete)).toBe(1);
  });
});


describe("runMeasureAll — no external reports (honest incomplete)", () => {
  const out = runMeasureAll(opts(), baseDeps);

  it("is NOT commitReady and lists the missing $$ truth axes", () => {
    expect(out.commitReady).toBe(false);
    for (const key of TRUTH_AXES) {
      expect(out.missingAxes).toContain(key);
    }
  });

  it("lists the periodic L2 success floor as missing (the only $$ floor)", () => {
    expect(out.missingFloors).toEqual(["l2_delta_success_pp"]);
  });

  it("still measures the floors the perf collectors honestly supply (floorsOk true)", () => {
    expect(out.floorsOk).toBe(true);
    expect(out.floorViolations).toEqual([]);
  });

  it("does not accept a perf collector number as web build evidence", () => {
    expect(out.measurement).not.toHaveProperty("web_first_load_js_kb");
    expect(out.missingAxes).toContain("web_first_load_js_kb");
    // Non-whitelisted dotted metrics never leak into the flat measurement.
    expect(out.measurement).not.toHaveProperty("web.first_load_js_kb");
    expect(out.measurement).not.toHaveProperty("web_root_layout_raw_bytes");
  });

  it("does not accept nonexistent filename-suffix paths as perf web evidence", () => {
    const counterfeitPerf = () => ({
      ...fakePerf(),
      collectors: {
        ...fakePerf().collectors,
        "local-io": { enabled: true, status: "ok" }
      },
      artifactPaths: [
        "nonexistent/.next/app-build-manifest.json",
        "nonexistent/.next/static/chunks/counterfeit.js"
      ]
    } as ReturnType<typeof import("../../src/system-eval/perf/collectors/index.js").collectPerfEvidence>);
    const counterfeit = runMeasureAll(opts(), { ...baseDeps, perf: counterfeitPerf });
    expect(counterfeit.measurement).not.toHaveProperty("web_first_load_js_kb");
    expect(counterfeit.missingAxes).toContain("web_first_load_js_kb");
  });

  it("attaches the perf quality substrate that made the score auditable", () => {
    expect(out.quality.floors.l0_composite).toBe(1);
    expect(out.quality.signals.l1_hint_hit_rate).toBe(1);
    expect(out.quality.invariants["l0.public_corpus.digest"]).toBe("e".repeat(64));
    expect(out.quality.coverage.retrieval_rank).toBe(7);
    expect(out.quality.collectors.quality).toEqual({ enabled: true, status: "ok", provenance: "measured" });
    expect(out.quality.artifactPaths).toEqual(["packages/bench/corpus/public"]);
  });

  it("reports its contributing sources (no external reports)", () => {
    expect(out.sources.perf).toBe(true);
    expect(out.sources.micro.token).toBe(true);
    expect(out.sources.micro.latency).toBe(false);
    expect(out.sources.l2).toBe(false);
    expect(out.sources.benchLatency).toBe(false);
    expect(out.sources.frontend).toBe(false);
  });

  it("explains why the cheap-only run is a steering signal, not a release verdict", () => {
    expect(out.verdict).toMatchObject({
      mode: "steering",
      status: "steering-only",
      trust: "partial",
      commitReady: false
    });
    expect(out.explain.blockingReasons).toEqual(expect.arrayContaining([expect.stringContaining("missing axes")]));
    expect(out.explain.missingEvidence).toContainEqual(expect.objectContaining({
      source: "l2",
      keys: expect.arrayContaining(["l2_ktok_uncached", "l2_u", "l2_delta_success_pp"])
    }));
    expect(out.explain.nextActions).toContainEqual(expect.stringContaining("bench-l2 run --live"));
    expect(out.explain.contextQuality).toMatchObject({
      status: "missing",
      requiredBenchLatencyScenarios: [
        "retrieval.mem0-vector-boot",
        "retrieval.host-vector-cache-boot"
      ]
    });
  });

  it("withholds an incomplete composite while preserving an explicitly diagnostic score", () => {
    expect(out.score).toBeNull();
    expect(Number.isFinite(out.diagnosticScore)).toBe(true);
    expect(out.explain.summary).toContain("release composite is withheld");
    expect(out.metricClasses.release).toContain("token_micro_mean");
    expect(out.metricClasses.diagnosticObservability).toEqual([]);
  });

  it("latency axis is missing until --latency is passed", () => {
    expect(out.missingAxes).toContain("latency_micro_p50");
    const withLatency = runMeasureAll(opts({ latency: true }), baseDeps);
    expect(withLatency.missingAxes).not.toContain("latency_micro_p50");
    expect(withLatency.measurement.latency_micro_p50).toBe(28);
    expect(withLatency.sources.micro.latency).toBe(true);
  });
});

describe("runMeasureAll — explicit --live L2 launch", () => {
  it("runs the live L2 runner once and scores the generated report through the normal L2 mapper", () => {
    const l2Report = {
      codeVersion: MATCHING_HEAD,
      hubLift: { u: -11, deltaSuccessPp: 9, deltaKtokUncached: 20, deltaKtokCached: 0 }
    };
    const calls: Array<{ root: string; reportPath: string; commandOptions: MeasureAllOptions }> = [];
    const out = runMeasureAll(
      opts({
        live: true,
        root: "/repo",
        liveReportPath: "reports/live-l2.json",
        liveArms: "hub-off,hub-incumbent",
        liveReps: "2",
        noAttribution: true
      }),
      {
        ...baseDeps,
        git: CLEAN_GIT,
        liveL2: (input) => {
          calls.push({ root: input.root, reportPath: input.reportPath, commandOptions: input.options });
          return {
            reportPath: input.reportPath,
            command: ["fake", "bench-l2", "run", "--live"],
            runId: "bench_l2_fake",
            mode: "live",
            adapter: "codex",
            model: "gpt-5.5"
          };
        },
        readJson: (path: string) => {
          expect(path).toBe(resolve("/repo/reports/live-l2.json"));
          return l2Report;
        }
      }
    );

    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      root: resolve("/repo"),
      reportPath: resolve("/repo/reports/live-l2.json"),
      commandOptions: { live: true, liveArms: "hub-off,hub-incumbent", liveReps: "2" }
    });
    expect(out.measurement.l2_u).toBe(-11);
    expect(out.measurement.l2_delta_success_pp).toBe(9);
    expect(out.sources.l2).toBe(true);
    expect(out.provenance.inputs).toContainEqual(expect.objectContaining({
      source: "l2",
      path: resolve("/repo/reports/live-l2.json")
    }));
    expect(out.live?.l2).toMatchObject({
      reportPath: resolve("/repo/reports/live-l2.json"),
      runId: "bench_l2_fake",
      mode: "live",
      adapter: "codex",
      model: "gpt-5.5"
    });
  });

  it("defaults the live L2 report path under .bench/reports using the measurement stamp", () => {
    let generatedReportPath = "";
    runMeasureAll(
      opts({
        live: true,
        root: "/repo",
        noAttribution: true,
        stamp: "2026-07-07T14:20:00.123Z"
      }),
      {
        ...baseDeps,
        git: CLEAN_GIT,
        liveL2: (input) => {
          generatedReportPath = input.reportPath;
          return { reportPath: input.reportPath, command: ["fake"] };
        },
        readJson: () => ({
          codeVersion: MATCHING_HEAD,
          hubLift: { u: -11, deltaSuccessPp: 9, deltaKtokUncached: 20, deltaKtokCached: 0 }
        })
      }
    );

    expect(generatedReportPath).toBe(resolve("/repo/.bench/reports/bench-l2-live-2026-07-07T14-20-00-123Z.json"));
  });

  it("rejects ambiguous --live plus --l2 input report usage", () => {
    expect(() =>
      runMeasureAll(opts({ live: true, l2Path: "/already-existing-l2.json", noAttribution: true }), baseDeps)
    ).toThrow("--live-report-path");
  });
});

describe("runMeasureAll — all external reports supplied (full gate)", () => {
  // Synthetic report fixtures, all axes at/near baseline so floors hold and
  // every axis/floor is present → commitReady true.
  const fixtures: Record<string, unknown> = {
    "/l2.json": releaseL2Report(),
    "/web-budget.json": measuredWebBudgetReport(),
    "/cold-start.json": coldStartReport(),
    "/hook-latency.json": hookLatencyReport(),
    "/bench-latency.json": benchLatencyReport(),
    "/frontend.json": frontendFullGateReport()
  };

  const deps = {
    ...baseDeps,
    git: CLEAN_GIT,
    readJson: (path: string) => {
      if (!(path in fixtures)) throw new Error(`unexpected read: ${path}`);
      return fixtures[path];
    }
  };

  function runFullGateWithWeb(
    report: Record<string, unknown>,
    readArtifact = measuredWebArtifactReader(),
    perf = fakePerf
  ) {
    const reportFixtures: Record<string, unknown> = { ...fixtures, "/web-budget.json": report };
    return runMeasureAll(
      opts({
        latency: true,
        noAttribution: true,
        l2Path: "/l2.json",
        webBudgetPath: "/web-budget.json",
        coldStartPath: "/cold-start.json",
        hookLatencyPath: "/hook-latency.json",
        benchLatencyPath: "/bench-latency.json",
        frontendPath: "/frontend.json"
      }),
      {
        ...baseDeps,
        perf,
        git: CLEAN_GIT,
        readArtifact,
        readJson: (path: string) => reportFixtures[path]
      }
    );
  }

  const out = runMeasureAll(
    opts({
      latency: true,
      l2Path: "/l2.json",
      webBudgetPath: "/web-budget.json",
      coldStartPath: "/cold-start.json",
      hookLatencyPath: "/hook-latency.json",
      benchLatencyPath: "/bench-latency.json",
      frontendPath: "/frontend.json"
    }),
    deps
  );

  it("has no missing axes and no missing floors", () => {
    expect(out.missingAxes).toEqual([]);
    expect(out.missingFloors).toEqual([]);
  });

  it("is commitReady with all floors holding", () => {
    expect(out.floorsOk).toBe(true);
    expect(out.commitReady).toBe(true);
  });

  it("assigns every frozen non-pending axis/floor exactly one admission owner", () => {
    const owned = out.admission.obligations.flatMap((obligation) => obligation.keys).sort();
    const required = [...SYSTEM_EVAL_SPEC.axes, ...SYSTEM_EVAL_SPEC.floors].filter((item) => !item.pending).map((item) => item.key).sort();
    expect(owned).toEqual(required);
    expect(new Set(owned).size).toBe(owned.length);
  });

  it("publishes the composite only with sufficient, fresh, provenance-bearing evidence", () => {
    expect(out.score).toBe(out.diagnosticScore);
    expect(out.evidenceQuality).toHaveLength(6);
    expect(out.evidenceQuality.every((item) => item.confidence === "sufficient")).toBe(true);
    expect(out.evidenceQuality.every((item) =>
      item.freshness === "fresh" &&
      item.codeVersion === MATCHING_HEAD &&
      item.provenance === "verified" &&
      /^[a-f0-9]{64}$/.test(item.artifactSha256)
    )).toBe(true);
  });

  describe("versioned admission resists selective omission", () => {
    const sourcePaths = {
      l2: "l2Path", webBudget: "webBudgetPath", coldStart: "coldStartPath", hookLatency: "hookLatencyPath",
      benchLatency: "benchLatencyPath", frontend: "frontendPath"
    } as const;
    const reportPaths = {
      l2: "/l2.json", webBudget: "/web-budget.json", coldStart: "/cold-start.json", hookLatency: "/hook-latency.json",
      benchLatency: "/bench-latency.json", frontend: "/frontend.json"
    } as const;
    const allPaths: Partial<MeasureAllOptions> = Object.fromEntries(Object.entries(sourcePaths).map(([source, key]) => [key, reportPaths[source as keyof typeof sourcePaths]]));
    function admittedRun(reports = fixtures, options: Partial<MeasureAllOptions> = {}, overrides: Partial<typeof deps> = {}) {
      return runMeasureAll(opts({ ...allPaths, latency: true, verdictMode: "release", noAttribution: true, ...options }), {
        ...deps, readJson: (path: string) => reports[path], ...overrides
      });
    }
    function changedSource(source: keyof typeof sourcePaths, mutate: (value: Record<string, unknown>) => void, overrides: Partial<typeof deps> = {}) {
      const path = reportPaths[source];
      const report = structuredClone(fixtures[path]) as Record<string, unknown>;
      mutate(report);
      // Model a fresh producer emitting a malformed/partial result, independently
      // of the separate payload-tamper guard.
      return admittedRun({ ...fixtures, [path]: bindTestEvidence(source, report) }, {}, overrides);
    }

    it("rejects an all-success L2 cohort claiming unsupported lift and utility after resealing", () => {
      const result = changedSource("l2", (report) => {
        for (const cell of report.cells as Array<Record<string, unknown>>) {
          cell.outcome = "success"; cell.success = true;
          delete cell.ktokInjectedUncached; delete cell.ktokInjectedCached;
        }
        Object.assign(report.hubLift as object, { deltaSuccessPp: 9, u: -11, deltaKtokUncached: 20, deltaKtokCached: 0 });
      });
      expect(result.admission.unmetObligations).toContain("source.l2");
      expect(result.commitReady).toBe(false);
      expect(result.verdict.status).not.toBe("release-ready");
      expect(result.score).toBeNull();
    });

    it.each(["tasksCompared", "deltaSuccessPp", "deltaKtokUncached", "deltaKtokCached", "u"])(
      "rejects unsupported L2 %s even when its envelope and mapped value agree", (field) => {
        const result = changedSource("l2", (report) => {
          const headline = report.hubLift as Record<string, number>;
          headline[field] = headline[field]! + 1;
        });
        expect(result.admission.unmetObligations).toContain("source.l2");
        expect(result.commitReady).toBe(false);
        expect(result.score).toBeNull();
      });

    it.each(["success", "outcome", "cellId", "ktokInjectedUncached", "ktokInjectedCached"])(
      "requires native L2 cell %s rather than accepting its summary", (field) => {
        const result = changedSource("l2", (report) => {
          delete (report.cells as Array<Record<string, unknown>>)[0]![field];
        });
        expect(result.admission.unmetObligations).toContain("source.l2");
        expect(result.commitReady).toBe(false);
      });

    it.each(["contradictory-success", "all-success", "duplicate-id", "negative-usage", "foreign-outcome", "invalid-rep"])(
      "rejects L2 raw observations with %s", (defect) => {
        const result = changedSource("l2", (report) => {
          const cells = report.cells as Array<Record<string, unknown>>;
          if (defect === "contradictory-success") cells[0]!.success = false;
          if (defect === "all-success") for (const cell of cells) { cell.success = true; cell.outcome = "success"; }
          if (defect === "duplicate-id") cells[1]!.cellId = cells[0]!.cellId;
          if (defect === "negative-usage") cells[0]!.ktokInjectedUncached = -1;
          if (defect === "foreign-outcome") cells[0]!.outcome = "unobserved";
          if (defect === "invalid-rep") cells[0]!.rep = -1;
        });
        expect(result.admission.unmetObligations).toContain("source.l2");
        expect(result.commitReady).toBe(false);
      });

    it.each(Object.keys(sourcePaths) as Array<keyof typeof sourcePaths>)("names the unmet %s obligation when the entire source is omitted", (source) => {
      const result = admittedRun(fixtures, { [sourcePaths[source]]: undefined });
      expect(result.commitReady).toBe(false);
      expect(result.score).toBeNull();
      expect(Number.isFinite(result.diagnosticScore)).toBe(true);
      expect(result.admission.unmetObligations).toContain(`source.${source}`);
      expect(result.admission.obligations.find((item) => item.source === source)?.status).toBe("missing");
    });

    it("withholds the release claim even when removing the worst source improves the partial score", () => {
      const slow = { ...fixtures, "/cold-start.json": coldStartReport({ warm: {
        n: 12, min: 4000, p50: 4100, p90: 4200, p95: 4300, max: 4400, mean: 4150
      } }) };
      const complete = admittedRun(slow);
      const omitted = admittedRun(slow, { coldStartPath: undefined });
      expect(complete.commitReady).toBe(true);
      expect(complete.score).toBeLessThan(0);
      expect(omitted.diagnosticScore).toBeGreaterThan(complete.diagnosticScore);
      expect(omitted.score).toBeNull();
      expect(omitted.commitReady).toBe(false);
      expect(omitted.admission.unmetObligations).toContain("source.coldStart");
    });

    it.each(["missing", "disabled", "skipped", "failed", "structural"])("rejects %s quality collector evidence without erasing its useful numeric output", (condition) => {
      const perf = () => {
        const value = fakePerf();
        if (condition === "missing") delete value.collectors.quality;
        else value.collectors.quality = {
          enabled: condition !== "disabled", status: condition === "skipped" ? "skipped" : condition === "failed" ? "failed" : "ok",
          provenance: condition === "structural" ? "structural" : "measured"
        };
        return value;
      };
      const result = admittedRun(fixtures, {}, { perf });
      expect(result.measurement.l0_composite).toBe(1);
      expect(result.commitReady).toBe(false);
      expect(result.score).toBeNull();
      expect(result.admission.unmetObligations).toContain("source.quality");
    });

    it("cannot replace an observed must-survive failure with a later passing collector floor", () => {
      const result = admittedRun(fixtures, {}, { token: () => ({ ...DETERMINISTIC_TOKEN(), allSurvived: false }) });
      expect(result.measurement.token_micro_survived).toBe(false);
      expect(result.floorViolations).toContain("token_micro_survived");
      expect(result.commitReady).toBe(false);
    });

    it.each(["error", "cold", "scenario"])("deleting cold-start %s cannot erase a failed/foreign execution", (field) => {
      const result = changedSource("coldStart", (report) => { delete report[field]; });
      expect(result.measurement.cli_cold_start_p50).toBe(1183);
      expect(result.score).toBeNull();
      expect(result.admission.unmetObligations).toContain("source.coldStart");
    });

    it("keeps a legacy fallback spelling diagnostic when the native estimator field is removed", () => {
      const result = changedSource("coldStart", (report) => {
        delete (report.warm as Record<string, unknown>).p50;
        report.p50 = 1;
      });
      expect(result.measurement.cli_cold_start_p50).toBe(1);
      expect(result.score).toBeNull();
      expect(result.admission.unmetObligations).toContain("source.coldStart");
    });

    it.each(["zeroNetwork", "error", "freshness"])("requires affirmative hook %s evidence even after resealing the result", (field) => {
      const result = changedSource("hookLatency", (report) => { delete report[field]; });
      expect(result.score).toBeNull();
      expect(result.admission.unmetObligations).toContain("source.hookLatency");
    });

    it.each(["coldStart", "hookLatency"] as const)("rejects %s after its captured warmup recipe is removed or changed", (source) => {
      for (const change of ["missing", "warmup", "estimator", "sample-count"]) {
        const result = changedSource(source, (report) => {
          if (change === "missing") delete report.measurementConfig;
          else if (change === "warmup") (report.measurementConfig as Record<string, unknown>).warmup = 0;
          else if (change === "estimator") (report.measurementConfig as Record<string, unknown>).percentile = "favorable-proxy.v1";
          else (report.warm as Record<string, unknown>).n = 100;
        });
        expect(result.admission.unmetObligations).toContain(`source.${source}`);
        expect(result.score).toBeNull();
        expect(Number.isFinite(result.diagnosticScore)).toBe(true);
      }
    });

    it.each(["missing", "runtime", "warmup", "digest"])("rejects %s standard latency workload metadata while retaining the mapped mean", (change) => {
      const result = changedSource("benchLatency", (report) => {
        if (change === "missing") delete report.measurementConfig;
        else {
          const config = report.measurementConfig as Record<string, unknown>;
          if (change === "runtime") config.runtimeMode = "runtime";
          else if (change === "warmup") config.warmupPasses = 0;
          else config.datasetDigest = "unknown";
        }
      });
      expect(result.measurement.latency_bundle_frame_avg).toBe(40.9);
      expect(result.admission.unmetObligations).toContain("source.benchLatency");
      expect(result.score).toBeNull();
    });

    it.each(["workspaceId", "projectId", "actorId", "surface"])("rejects omitted or foreign standard latency %s instead of accepting an empty scope", (field) => {
      for (const change of ["missing", "foreign"]) {
        const result = changedSource("benchLatency", (report) => {
          if (change === "missing") delete report[field];
          else report[field] = "foreign-cohort";
        });
        expect(result.measurement.latency_bundle_frame_avg).toBe(40.9);
        expect(result.admission.obligations.find((item) => item.source === "benchLatency")?.reasons)
          .toContain("standard latency scope must identify the frozen demo workspace/project/actor and codex surface");
        expect(result.score).toBeNull();
      }
    });

    it.each(["ok", "error"])("an explicit bench %s failure cannot inherit successful raw receipts", (field) => {
      const result = changedSource("benchLatency", (report) => { report[field] = field === "ok" ? false : "collector failed after capture"; });
      expect(result.measurement.latency_bundle_frame_avg).toBe(40.9);
      expect(result.admission.obligations.find((item) => item.source === "benchLatency")).toMatchObject({
        status: "failed", reasons: expect.arrayContaining(["the required source reports an explicit execution failure"])
      });
      expect(result.score).toBeNull();
    });

    it("accepts native latency metadata joining all standard roots and their children over two repetitions", () => {
      const result = admittedRun({ ...fixtures, "/bench-latency.json": benchLatencyReport({ reps: 2 }) });
      expect(result.admission.obligations.find((item) => item.source === "benchLatency")).toMatchObject({ status: "satisfied", reasons: [] });
      expect(result.measurement.latency_bundle_frame_avg).toBe(40.9);
      expect(result.commitReady).toBe(true);
    });

    it.each(SYSTEM_EVAL_STANDARD_LATENCY_SCENARIOS)("requires the raw %s root even when its scenario row and aggregate survive", (name) => {
      const result = changedSource("benchLatency", (report) => {
        const body = report.report as { spans: Array<Record<string, unknown>> };
        const root = body.spans.find((span) => span.unitName === `bench-latency.${name}`)!;
        body.spans = body.spans.filter((span) => span !== root && span.parentSpanId !== root.spanId);
        report.spanCount = body.spans.length;
      });
      expect(result.measurement.latency_bundle_frame_avg).toBe(40.9);
      expect(result.admission.obligations.find((item) => item.source === "benchLatency")?.reasons)
        .toContain("every standard scenario/repetition must have exactly one matching raw benchmark root");
      expect(result.score).toBeNull();
    });

    it("rejects two identical favorable bundle spans presented as a complete twenty-two-scenario run", () => {
      const report = benchLatencyReport({ reps: 2 });
      const body = report.report as { spans: Array<Record<string, unknown>> };
      const best = body.spans.find((span) => span.unitName === "bench-latency.context.bundle-frame")!;
      body.spans = [best, structuredClone(best)];
      report.spanCount = 2;
      const result = admittedRun({ ...fixtures, "/bench-latency.json": bindTestEvidence("benchLatency", report) });
      expect(result.measurement.latency_bundle_frame_avg).toBe(40.9);
      expect(result.admission.obligations.find((item) => item.source === "benchLatency")?.reasons)
        .toEqual(expect.arrayContaining(["raw latency span ids must be present and unique", "every standard scenario/repetition must have exactly one matching raw benchmark root"]));
      expect(result.score).toBeNull();
    });

    it.each(["duplicate-root", "foreign-run", "foreign-session", "foreign-scenario", "foreign-repetition", "missing-parent", "parent-cycle", "dropped-spans"])("rejects %s in the latency receipt join", (change) => {
      const result = changedSource("benchLatency", (report) => {
        const body = report.report as { sessionRef: string; spans: Array<Record<string, unknown>> };
        const root = body.spans[0]!;
        const child = body.spans[1]!;
        const metadata = root.metadata as Record<string, unknown>;
        if (change === "duplicate-root") body.spans[2] = { ...root, spanId: "new-id-same-coordinate" };
        else if (change === "foreign-run") metadata.runId = "another-run";
        else if (change === "foreign-session") body.sessionRef = "another-session";
        else if (change === "foreign-scenario") metadata.scenario = "another-scenario";
        else if (change === "foreign-repetition") metadata.rep = 5;
        else if (change === "missing-parent") child.parentSpanId = "missing-parent";
        else if (change === "parent-cycle") child.parentSpanId = child.spanId;
        else metadata.droppedSpans = 1;
      });
      expect(result.measurement.latency_bundle_frame_avg).toBe(40.9);
      expect(result.admission.unmetObligations).toContain("source.benchLatency");
      expect(result.score).toBeNull();
    });

    it("rejects a latency report after an unfavorable non-vector scenario is removed", () => {
      const result = changedSource("benchLatency", (report) => {
        report.scenarios = (report.scenarios as Array<Record<string, unknown>>).filter((scenario) => scenario.name !== "tool.invoke-gated-write");
        report.scenarioCount = (report.scenarios as unknown[]).length;
      });
      expect(result.measurement.latency_bundle_frame_avg).toBe(40.9);
      expect(result.score).toBeNull();
      expect(result.admission.obligations.find((item) => item.source === "benchLatency")?.reasons).toContain("the standard scenario/repetition cohort is incomplete");
    });

    it("rejects a favorable aggregate that disagrees with executed latency spans", () => {
      const result = changedSource("benchLatency", (report) => {
        const body = report.report as { aggregates: Array<Record<string, unknown>> };
        body.aggregates[0]!.avgMs = 1;
      });
      expect(result.measurement.latency_bundle_frame_avg).toBe(1);
      expect(result.score).toBeNull();
      expect(result.admission.unmetObligations).toContain("source.benchLatency");
    });

    it("accepts native frontend summaries with mandatory interaction receipts and scoped API paths", () => {
      const result = changedSource("frontend", (report) => {
        rebuildFrontendReport(report);
        const body = report.frontend as unknown as FrontendBenchmarkReport;
        expect(body.fullGate.ready).toBe(true);
        expect(body.flows.every((flow) => flow.steps.some((step) => step.kind === "interaction"))).toBe(true);
        expect(body.apiProbes[0]!.path).toBe("/api/dashboards/command-center?workspaceId=ws_demo&projectId=proj_serai&actorId=agent_codex");
      });
      expect(result.admission.obligations.find((item) => item.source === "frontend")).toMatchObject({ status: "satisfied", reasons: [] });
      expect(result.measurement.web_lcp_p50).toBe(72);
      expect(result.commitReady).toBe(true);
    });

    it("preserves canonical API query values while appending only the independently required missing scope", () => {
      const probes = FRONTEND_PROBE_SPECS.map((probe, index) => index === 0
        ? { ...probe, path: "/api/dashboards/command-center?view=full&workspaceId=ws_demo" } : probe);
      const result = changedSource("frontend", (report) => {
        const body = report.frontend as unknown as FrontendBenchmarkReport;
        body.apiProbes[0]!.path = "/api/dashboards/command-center?view=full&workspaceId=ws_demo&projectId=proj_serai&actorId=agent_codex";
        rebuildFrontendReport(report);
      }, { frontendCohort: () => ({ routes: FRONTEND_COHORT_ROUTES, probes, scope: SYSTEM_EVAL_FRONTEND_SCOPE }) });
      expect(result.admission.obligations.find((item) => item.source === "frontend")).toMatchObject({ status: "satisfied", reasons: [] });
      expect(result.commitReady).toBe(true);
    });

    it.each(["workspace", "project", "actor", "duplicate-scope", "extra-query", "missing-scope"])("rejects a %s substitution in a native scoped API path", (change) => {
      const result = changedSource("frontend", (report) => {
        const body = report.frontend as unknown as FrontendBenchmarkReport;
        const probe = body.apiProbes[0]!;
        if (change === "workspace") probe.path = probe.path.replace("ws_demo", "ws_foreign");
        else if (change === "project") probe.path = probe.path.replace("proj_serai", "proj_foreign");
        else if (change === "actor") probe.path = probe.path.replace("agent_codex", "agent_foreign");
        else if (change === "duplicate-scope") probe.path += "&workspaceId=ws_foreign";
        else if (change === "extra-query") probe.path += "&skipExpensiveWork=1";
        else probe.path = FRONTEND_PROBE_SPECS[0]!.path;
        rebuildFrontendReport(report);
        expect((report.frontend as unknown as FrontendBenchmarkReport).fullGate.ready).toBe(true);
      });
      expect(result.measurement.web_lcp_p50).toBe(72);
      expect(result.admission.obligations.find((item) => item.source === "frontend")?.reasons)
        .toContain("API probe identity/source/routes do not match the independently discovered cohort");
      expect(result.score).toBeNull();
    });

    it("rejects a removed canonical API query even when native summaries are rebuilt", () => {
      const probes = FRONTEND_PROBE_SPECS.map((probe, index) => index === 0 ? { ...probe, path: `${probe.path}?view=full` } : probe);
      const result = changedSource("frontend", rebuildFrontendReport, {
        frontendCohort: () => ({ routes: FRONTEND_COHORT_ROUTES, probes, scope: SYSTEM_EVAL_FRONTEND_SCOPE })
      });
      expect(result.measurement.web_lcp_p50).toBe(72);
      expect(result.admission.unmetObligations).toContain("source.frontend");
      expect(result.score).toBeNull();
    });

    it.each([500, undefined, -1, 200.5])("rejects an API probe whose successful status label hides HTTP status %s", (httpStatus) => {
      const result = changedSource("frontend", (report) => {
        const body = report.frontend as unknown as FrontendBenchmarkReport;
        body.apiProbes[0]!.httpStatus = httpStatus;
        rebuildFrontendReport(report);
        expect((report.frontend as unknown as FrontendBenchmarkReport).fullGate.ready).toBe(true);
      });
      expect(result.measurement.web_lcp_p50).toBe(72);
      expect(result.admission.obligations.find((item) => item.source === "frontend")?.reasons)
        .toContain("every raw API probe must retain an observed non-server-error HTTP status");
      if (httpStatus === 500) expect(result.admission.obligations.find((item) => item.source === "frontend")?.status).toBe("failed");
      expect(result.score).toBeNull();
    });

    it("preserves the native frontend collector's intentional successful 4xx response policy", () => {
      const result = changedSource("frontend", (report) => {
        const body = report.frontend as unknown as FrontendBenchmarkReport;
        body.apiProbes[0]!.httpStatus = 401;
        rebuildFrontendReport(report);
      });
      expect(result.admission.obligations.find((item) => item.source === "frontend")).toMatchObject({ status: "satisfied", reasons: [] });
      expect(result.commitReady).toBe(true);
    });

    it("rejects report-owned foreign scope even when every observed API path agrees with it", () => {
      const result = changedSource("frontend", (report) => {
        report.workspaceId = "ws_foreign";
        const body = report.frontend as unknown as FrontendBenchmarkReport;
        for (const probe of body.apiProbes) probe.path = probe.path.replace("ws_demo", "ws_foreign");
        rebuildFrontendReport(report);
      });
      expect(result.measurement.web_lcp_p50).toBe(72);
      expect(result.admission.obligations.find((item) => item.source === "frontend")?.reasons)
        .toContain("frontend scope must match the independently selected workspace/project/actor fixture");
      expect(result.score).toBeNull();
    });

    it("rejects a discovered canonical API scope that conflicts with the independently selected fixture", () => {
      const probes = FRONTEND_PROBE_SPECS.map((probe, index) => index === 0 ? { ...probe, path: `${probe.path}?workspaceId=ws_foreign` } : probe);
      const result = changedSource("frontend", (report) => {
        const body = report.frontend as unknown as FrontendBenchmarkReport;
        body.apiProbes[0]!.path = body.apiProbes[0]!.path.replace("ws_demo", "ws_foreign");
        rebuildFrontendReport(report);
      }, { frontendCohort: () => ({ routes: FRONTEND_COHORT_ROUTES, probes, scope: SYSTEM_EVAL_FRONTEND_SCOPE }) });
      expect(result.measurement.web_lcp_p50).toBe(72);
      expect(result.admission.unmetObligations).toContain("source.frontend");
      expect(result.score).toBeNull();
    });

    it("rejects duplicated favorable rep-zero flows even after the native builder repairs every count and summary", () => {
      const result = changedSource("frontend", (report) => {
        const body = report.frontend as unknown as FrontendBenchmarkReport;
        body.flows = body.flows.flatMap((flow) => [flow, structuredClone(flow)]);
        report.reps = 2;
        body.evidence.reps = 2;
        body.evidence.expectedFlowCount = 32;
        rebuildFrontendReport(report);
        expect((report.frontend as unknown as FrontendBenchmarkReport).fullGate.ready).toBe(true);
      });
      expect(result.measurement.web_lcp_p50).toBe(72);
      expect(result.admission.obligations.find((item) => item.source === "frontend")?.reasons)
        .toContain("frontend flows must contain one unique route/profile/cache/repetition coordinate");
      expect(result.score).toBeNull();
    });

    it("rejects deleting every mandatory interaction even after the native builder repairs summaries", () => {
      const result = changedSource("frontend", (report) => {
        const body = report.frontend as unknown as FrontendBenchmarkReport;
        for (const flow of body.flows) flow.steps = flow.steps.filter((step) => step.kind === "load");
        rebuildFrontendReport(report);
        expect((report.frontend as unknown as FrontendBenchmarkReport).fullGate.ready).toBe(true);
      });
      expect(result.measurement.web_lcp_p50).toBe(72);
      expect(result.admission.obligations.find((item) => item.source === "frontend")?.reasons)
        .toContain("every frontend flow must retain its mandatory load and interaction receipts and any observed soft navigation");
      expect(result.score).toBeNull();
    });

    it("accepts an explicitly attempted soft navigation with its successful native receipt", () => {
      const result = changedSource("frontend", (report) => {
        const body = report.frontend as unknown as FrontendBenchmarkReport;
        const flow = body.flows[0]!;
        flow.softNavigation = { status: "attempted", targetRoute: "/documents" };
        flow.steps.push({
          ...structuredClone(flow.steps[0]!), id: `${flow.id}.soft-nav`, kind: "soft-nav", name: "Soft navigate to /documents",
          targetRoute: "/documents", webVitals: {}
        });
        rebuildFrontendReport(report);
      });
      expect(result.admission.obligations.find((item) => item.source === "frontend")).toMatchObject({ status: "satisfied", reasons: [] });
      expect(result.commitReady).toBe(true);
    });

    it("accepts explicit no-next absence across the native immediate-route origin boundary", () => {
      const routes = FRONTEND_COHORT_ROUTES.map((route) => route.id === "documents" ? { ...route, origin: "marketing" } : route);
      const result = changedSource("frontend", (report) => {
        const body = report.frontend as unknown as FrontendBenchmarkReport;
        for (const flow of body.flows) {
          if (flow.route.id === "documents") flow.route.origin = "marketing";
          flow.softNavigation = { status: "not-attempted", targetRoute: null, reason: "no-same-origin-next-route" };
        }
        rebuildFrontendReport(report);
      }, { frontendCohort: () => ({ routes, probes: FRONTEND_PROBE_SPECS, scope: SYSTEM_EVAL_FRONTEND_SCOPE }) });
      expect(result.admission.obligations.find((item) => item.source === "frontend")).toMatchObject({ status: "satisfied", reasons: [] });
      expect(result.commitReady).toBe(true);
    });

    it("keeps an attempted failed soft navigation obligatory after its unfavorable receipt and summaries are removed", () => {
      const report = structuredClone(fixtures["/frontend.json"]) as Record<string, unknown>;
      const body = report.frontend as unknown as FrontendBenchmarkReport;
      const flow = body.flows[0]!;
      flow.softNavigation = { status: "attempted", targetRoute: "/documents" };
      flow.status = "error";
      flow.error = "unfavorable soft-navigation failure";
      report.failedScenarioCount = 1;
      flow.steps.push({
        ...structuredClone(flow.steps[0]!), id: `${flow.id}.soft-nav`, kind: "soft-nav", name: "Soft navigate to /documents",
        targetRoute: "/documents", status: "error", error: "unfavorable soft-navigation failure", webVitals: {}
      });
      rebuildFrontendReport(report);
      const failed = admittedRun({ ...fixtures, "/frontend.json": bindTestEvidence("frontend", report) });
      expect(failed.admission.obligations.find((item) => item.source === "frontend")?.status).toBe("failed");
      expect(failed.commitReady).toBe(false);

      const omittedBody = report.frontend as unknown as FrontendBenchmarkReport;
      omittedBody.flows[0]!.steps = omittedBody.flows[0]!.steps.filter((step) => step.kind !== "soft-nav");
      omittedBody.flows[0]!.status = "ok";
      delete omittedBody.flows[0]!.error;
      report.failedScenarioCount = 0;
      rebuildFrontendReport(report);
      expect((report.frontend as unknown as FrontendBenchmarkReport).fullGate.ready).toBe(true);
      const omitted = admittedRun({ ...fixtures, "/frontend.json": bindTestEvidence("frontend", report) });
      expect(omitted.measurement.web_lcp_p50).toBe(72);
      expect(omitted.admission.obligations.find((item) => item.source === "frontend")?.reasons)
        .toContain("every frontend flow must account for its soft-navigation attempt with a matching receipt or explicit absence reason");
      expect(omitted.score).toBeNull();
      expect(omitted.commitReady).toBe(false);
    });

    it.each(["missing", "missing-reason", "contradictory-no-next", "foreign-target", "unrecorded-attempt", "wrong-receipt-target"])("rejects %s soft-navigation attempt evidence with otherwise repaired native summaries", (change) => {
      const result = changedSource("frontend", (report) => {
        const body = report.frontend as unknown as FrontendBenchmarkReport;
        const flow = body.flows[0]!;
        if (change === "missing") delete flow.softNavigation;
        else if (change === "missing-reason") delete flow.softNavigation!.reason;
        else if (change === "contradictory-no-next") flow.softNavigation = { status: "not-attempted", targetRoute: null, reason: "no-same-origin-next-route" };
        else if (change === "foreign-target") flow.softNavigation = { status: "not-attempted", targetRoute: "/cheap-proxy", reason: "target-not-present" };
        else {
          if (change === "wrong-receipt-target") flow.softNavigation = { status: "attempted", targetRoute: "/documents" };
          flow.steps.push({
            ...structuredClone(flow.steps[0]!), id: `${flow.id}.soft-nav`, kind: "soft-nav", name: "Soft navigate to /documents",
            targetRoute: change === "wrong-receipt-target" ? "/command-center" : "/documents", webVitals: {}
          });
        }
        rebuildFrontendReport(report);
        expect((report.frontend as unknown as FrontendBenchmarkReport).fullGate.ready).toBe(true);
      });
      expect(result.measurement.web_lcp_p50).toBe(72);
      expect(result.admission.unmetObligations).toContain("source.frontend");
      expect(result.score).toBeNull();
    });

    it.each(["id", "profile", "cacheMode", "route"])("rejects a frontend step with a foreign parent %s", (field) => {
      const result = changedSource("frontend", (report) => {
        const body = report.frontend as { flows: Array<{ steps: Array<Record<string, unknown>> }> };
        body.flows[1]!.steps[0]![field] = body.flows[0]!.steps[0]![field];
        if (field === "profile") body.flows[1]!.steps[0]![field] = "mobile";
        if (field === "route") body.flows[1]!.steps[0]![field] = "/documents";
        rebuildFrontendReport(report);
      });
      expect(result.measurement.web_lcp_p50).toBe(72);
      expect(result.admission.unmetObligations).toContain("source.frontend");
      expect(result.score).toBeNull();
    });

    it.each(["apiProbes", "fullGate"])("rejects a frontend result with numeric vitals but omitted %s evidence", (field) => {
      const result = changedSource("frontend", (report) => { delete (report.frontend as Record<string, unknown>)[field]; });
      expect(result.measurement.web_lcp_p50).toBe(72);
      expect(result.score).toBeNull();
      expect(result.admission.unmetObligations).toContain("source.frontend");
    });

    it("requires one observed LCP for every flow even if a smaller summary is internally recomputed", () => {
      const result = changedSource("frontend", (report) => {
        const body = report.frontend as { flows: Array<{ steps: Array<{ webVitals: Record<string, number> }> }>; metricSummaries: unknown[] };
        delete body.flows[0]!.steps[0]!.webVitals.LCP;
        body.metricSummaries[0] = summarizeFrontendMetric("web-vital.LCP", "ms", Array.from({ length: 15 }, () => 72));
      });
      expect(result.measurement.web_lcp_p50).toBe(72);
      expect(result.score).toBeNull();
      expect(result.admission.unmetObligations).toContain("source.frontend");
    });

    it("does not allow a duplicate favorable frontend summary to win by array order", () => {
      const result = changedSource("frontend", (report) => {
        const body = report.frontend as { metricSummaries: unknown[] };
        body.metricSummaries.unshift(summarizeFrontendMetric("web-vital.LCP", "ms", Array.from({ length: 16 }, () => 1)));
      });
      expect(result.measurement.web_lcp_p50).toBe(1);
      expect(result.score).toBeNull();
      expect(result.admission.unmetObligations).toContain("source.frontend");
    });

    it("rejects an omitted route even after all report-owned cohort counts are rewritten consistently", () => {
      const result = changedSource("frontend", (report) => {
        const body = report.frontend as Record<string, unknown>;
        const evidence = body.evidence as Record<string, unknown>;
        const coverage = body.coverage as Record<string, unknown>;
        const gate = body.fullGate as { required: Record<string, unknown>; observed: Record<string, unknown> };
        body.flows = (body.flows as Array<Record<string, unknown>>)
          .filter((flow) => (flow.route as { id: string }).id === "command-center")
          .flatMap((flow) => [{ ...flow, rep: 0 }, { ...flow, id: `${String(flow.id)}.r1`, rep: 1 }]);
        body.routeCount = 1;
        evidence.routes = { discoveredRouteCount: 1, selectedRouteCount: 1 };
        evidence.reps = 2;
        coverage.routeCount = 1;
        coverage.routesByArea = [{ ...(coverage.routesByArea as Array<Record<string, unknown>>)[0], flowCount: 16 }];
        coverage.dashboardDomains = [{ ...(coverage.dashboardDomains as Array<Record<string, unknown>>)[0], flowCount: 16 }];
        gate.required.routeCount = 1;
        gate.required.reps = 2;
        gate.observed.routeCount = 1;
      });
      // All sixteen favorable flows still satisfy the legacy report-owned matrix.
      expect(result.measurement.web_lcp_p50).toBe(72);
      expect(result.admission.obligations.find((item) => item.source === "frontend")?.reasons)
        .toContain("frontend flows omit or add an independently required route");
      expect(result.commitReady).toBe(false);
    });

    it("rejects a same-count replacement of an independently required API probe", () => {
      const result = changedSource("frontend", (report) => {
        const body = report.frontend as { apiProbes: Array<Record<string, unknown>> };
        body.apiProbes[0]!.path = "/api/easy-proxy";
      });
      expect(result.measurement.web_lcp_p50).toBe(72);
      expect(result.admission.obligations.find((item) => item.source === "frontend")?.reasons)
        .toContain("API probe identity/source/routes do not match the independently discovered cohort");
      expect(result.score).toBeNull();
    });

    it("rejects a faster device profile hidden behind the same profile name", () => {
      const result = changedSource("frontend", (report) => {
        const body = report.frontend as { browser: { profiles: Array<Record<string, unknown>> } };
        const profile = body.browser.profiles.find((entry) => entry.name === "throttled")!;
        profile.cpuThrottleRate = 1;
        (profile.network as Record<string, unknown>).latencyMs = 0;
      });
      expect(result.measurement.web_lcp_p50).toBe(72);
      expect(result.admission.obligations.find((item) => item.source === "frontend")?.reasons)
        .toContain("browser profile throttled does not match its frozen viewport/motion/CPU/network meaning");
      expect(result.score).toBeNull();
    });

    it("does not substitute the report's own cohort when source discovery is unavailable", () => {
      const result = admittedRun(fixtures, {}, { frontendCohort: () => ({ routes: [], probes: [], scope: SYSTEM_EVAL_FRONTEND_SCOPE }) });
      expect(result.admission.unmetObligations).toContain("source.frontend");
      expect(result.score).toBeNull();
    });

    it("rejects a foreign skeleton schema carrying otherwise recognizable CLI numbers", () => {
      const result = changedSource("coldStart", (report) => { report.schemaVersion = "serai.system-measure.v1"; });
      expect(result.measurement.cli_cold_start_p50).toBe(1183);
      expect(result.admission.unmetObligations).toContain("source.coldStart");
      expect(result.score).toBeNull();
    });

    it("keeps a legacy complete report diagnostic until its producer supplies identity evidence", () => {
      const report = structuredClone(fixtures["/cold-start.json"]) as Record<string, unknown>;
      delete report.measurementEvidence;
      const result = admittedRun({ ...fixtures, "/cold-start.json": report });
      expect(result.measurement.cli_cold_start_p50).toBe(1183);
      expect(result.score).toBeNull();
      expect(result.admission.unmetObligations).toContain("source.coldStart");
    });

    it("detects a built-input change during local collection and preserves diagnostic observations", () => {
      let calls = 0;
      const result = admittedRun(fixtures, {}, { captureIdentity: () => ++calls === 1
        ? EVIDENCE_TEST_IDENTITY : { ...EVIDENCE_TEST_IDENTITY, buildDigest: "f".repeat(64) } });
      expect(result.score).toBeNull();
      expect(result.admission.unmetObligations).toEqual(expect.arrayContaining(["source.micro", "source.latency", "source.quality"]));
      expect(result.provenance.executionIdentity.reasons).toContain("buildDigest changed");
      expect(Number.isFinite(result.diagnosticScore)).toBe(true);
    });

    it("rejects production frontend bytes that change between report admission snapshots", () => {
      let calls = 0;
      const result = admittedRun(fixtures, {}, { captureFrontendBuild: () => ++calls === 1
        ? EVIDENCE_TEST_FRONTEND_BUILD : { ...EVIDENCE_TEST_FRONTEND_BUILD, digest: "f".repeat(64) } });
      expect(calls).toBe(2);
      expect(result.measurement.web_lcp_p50).toBe(72);
      expect(result.admission.obligations.find((item) => item.source === "frontend")?.reasons)
        .toContain("Frontend production build changed during report admission");
      expect(result.commitReady).toBe(false);
      expect(result.score).toBeNull();
    });

    it("refuses execution from a different checkout even when supplied git labels match", () => {
      const result = admittedRun(fixtures, {}, { executionRootMatches: () => false });
      expect(result.commitReady).toBe(false);
      expect(result.admission.obligations.find((item) => item.source === "micro")?.reasons).toContain("the executing bench/core modules do not belong to the requested measurement root");
    });
  });

  it("counts evidence from a bare frontend benchmark report", () => {
    const wrapped = fixtures["/frontend.json"] as { codeVersion: string; frontend: Record<string, unknown> };
    const bare = runMeasureAll(
      opts({
        latency: true,
        l2Path: "/l2.json",
        webBudgetPath: "/web-budget.json",
        coldStartPath: "/cold-start.json",
        hookLatencyPath: "/hook-latency.json",
        benchLatencyPath: "/bench-latency.json",
        frontendPath: "/frontend.json"
      }),
      {
        ...deps,
        readJson: (path: string) => path === "/frontend.json"
          ? bindTestEvidence("frontend", { codeVersion: wrapped.codeVersion, startedAt: EVIDENCE_TEST_NOW, reps: 1,
              ...SYSTEM_EVAL_FRONTEND_SCOPE,
              frontendBuild: { before: EVIDENCE_TEST_FRONTEND_BUILD, after: EVIDENCE_TEST_FRONTEND_BUILD }, ...wrapped.frontend })
          : fixtures[path]
      }
    );
    expect(bare.evidenceQuality.find((item) => item.source === "frontend")).toMatchObject({
      sampleCount: 16,
      confidence: "sufficient"
    });
    expect(bare.commitReady).toBe(true);
  });

  it("blocks release when held-out L2 evidence lacks the real-dogfood quota", () => {
    const undercovered = runMeasureAll(
      opts({
        latency: true,
        verdictMode: "release",
        l2Path: "/l2.json",
        webBudgetPath: "/web-budget.json",
        coldStartPath: "/cold-start.json",
        hookLatencyPath: "/hook-latency.json",
        benchLatencyPath: "/bench-latency.json",
        frontendPath: "/frontend.json"
      }),
      {
        ...deps,
        readJson: (path: string) => path === "/l2.json"
          ? {
              ...(fixtures[path] as Record<string, unknown>),
              evidenceProfile: {
                protocol: "runner-isolated-held-out",
                heldOutTaskCount: 14,
                dogfoodTaskCount: 1,
                syntheticTaskCount: 13,
                dogfoodRatio: 0.071429
              }
            }
          : fixtures[path]
      }
    );

    expect(undercovered.score).toBeNull();
    expect(undercovered.commitReady).toBe(false);
    expect(undercovered.inputCoverageWarnings).toContainEqual(expect.objectContaining({
      source: "l2",
      reason: expect.stringContaining("real dogfood tasks")
    }));
  });

  it("blocks release when a statistical source misses its minimum sample count", () => {
    const underSampled = runMeasureAll(
      opts({
        latency: true,
        verdictMode: "release",
        l2Path: "/l2.json",
        webBudgetPath: "/web-budget.json",
        coldStartPath: "/cold-start.json",
        hookLatencyPath: "/hook-latency.json",
        benchLatencyPath: "/bench-latency.json",
        frontendPath: "/frontend.json"
      }),
      {
        ...deps,
        readJson: (path: string) => path === "/cold-start.json"
          ? { codeVersion: MATCHING_HEAD, warm: { n: 2, p50: 1183 } }
          : fixtures[path]
      }
    );

    expect(underSampled.score).toBeNull();
    expect(underSampled.commitReady).toBe(false);
    expect(underSampled.evidenceQuality.find((item) => item.source === "coldStart")).toMatchObject({
      sampleCount: 2,
      minimumSampleCount: 10,
      confidence: "insufficient"
    });
  });

  it("can label the same full gate as release-ready when requested", () => {
    const release = runMeasureAll(
      opts({
        verdictMode: "release",
        latency: true,
        l2Path: "/l2.json",
        webBudgetPath: "/web-budget.json",
        coldStartPath: "/cold-start.json",
        hookLatencyPath: "/hook-latency.json",
        benchLatencyPath: "/bench-latency.json",
        frontendPath: "/frontend.json"
      }),
      deps
    );

    expect(release.verdict).toMatchObject({
      mode: "release",
      status: "release-ready",
      trust: "full-gate",
      commitReady: true
    });
    expect(release.explain.summary).toContain("full gate is fresh and complete");
    expect(release.explain.contextQuality.status).toBe("covered");
  });

  it("derives web report identity from its own stable raw bytes", () => {
    const webReport = fixtures["/web-budget.json"];
    const rawWebReport = Buffer.from(`${JSON.stringify(webReport, null, 2)}\n`);
    const result = runMeasureAll(
      opts({
        verdictMode: "release",
        latency: true,
        l2Path: "/l2.json",
        webBudgetPath: "/web-budget.json",
        coldStartPath: "/cold-start.json",
        hookLatencyPath: "/hook-latency.json",
        benchLatencyPath: "/bench-latency.json",
        frontendPath: "/frontend.json"
      }),
      {
        ...deps,
        readInputBytes: (path: string) => path === "/web-budget.json"
          ? rawWebReport
          : Buffer.from(JSON.stringify(fixtures[path]))
      }
    );
    expect(result.commitReady).toBe(true);
    expect(result.provenance.inputs.find((input) => input.source === "webBudget")?.sha256)
      .toBe(createHash("sha256").update(rawWebReport).digest("hex"));
    expect(result.evidenceQuality.find((input) => input.source === "webBudget")?.artifactSha256)
      .toBe(createHash("sha256").update(rawWebReport).digest("hex"));

    expect(() => runMeasureAll(
      opts({ webBudgetPath: "/web-budget.json", noAttribution: true }),
      {
        ...baseDeps,
        readJson: () => webReport,
        readInputBytes: () => Buffer.from(JSON.stringify({ different: true }))
      }
    )).toThrow("parsed report does not match stable raw bytes");
  });

  it("uses the contained reader for real relative report paths and rejects a symlinked report directory", () => {
    const root = mkdtempSync(join(tmpdir(), "serai-measure-contained-report-"));
    const outside = mkdtempSync(join(tmpdir(), "serai-measure-outside-report-"));
    try {
      const reportPath = join(root, "reports/web-budget.json");
      mkdirSync(dirname(reportPath), { recursive: true });
      const report = measuredWebBudgetReport();
      const raw = Buffer.from(`${JSON.stringify(report, null, 2)}\n`);
      writeFileSync(reportPath, raw);
      const result = runMeasureAll(
        opts({ root, webBudgetPath: "reports/web-budget.json", noAttribution: true }),
        { ...baseDeps, git: CLEAN_GIT }
      );
      expect(result.sources.webBudget).toBe(true);
      expect(result.provenance.inputs.find((input) => input.source === "webBudget")?.sha256)
        .toBe(createHash("sha256").update(raw).digest("hex"));

      rmSync(join(root, "reports"), { recursive: true, force: true });
      writeFileSync(join(outside, "web-budget.json"), raw);
      symlinkSync(outside, join(root, "reports"), process.platform === "win32" ? "junction" : "dir");
      expect(() => runMeasureAll(
        opts({ root, webBudgetPath: "reports/web-budget.json", noAttribution: true }),
        { ...baseDeps, git: CLEAN_GIT }
      )).toThrow("report ancestor must be a canonical non-symlink directory");
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("does not become commitReady when the current git tree is dirty", () => {
    const dirty = runMeasureAll(
      opts({
        latency: true,
        l2Path: "/l2.json",
        webBudgetPath: "/web-budget.json",
        coldStartPath: "/cold-start.json",
        hookLatencyPath: "/hook-latency.json",
        benchLatencyPath: "/bench-latency.json",
        frontendPath: "/frontend.json"
      }),
      {
        ...deps,
        git: DIRTY_GIT
      }
    );

    expect(dirty.missingAxes).toEqual([]);
    expect(dirty.missingFloors).toEqual([]);
    expect(dirty.floorsOk).toBe(true);
    expect(dirty.commitReady).toBe(false);
    expect(dirty.inputFreshnessWarnings).toContainEqual(expect.objectContaining({
      source: "l2",
      path: "/l2.json",
      reason: expect.stringContaining("current git tree is dirty")
    }));
    expect(dirty.provenance.git).toMatchObject({ head: MATCHING_HEAD, dirty: true });
  });

  it("does not become commitReady when the current git HEAD cannot be resolved", () => {
    const unknownHead = runMeasureAll(
      opts({
        latency: true,
        l2Path: "/l2.json",
        webBudgetPath: "/web-budget.json",
        coldStartPath: "/cold-start.json",
        hookLatencyPath: "/hook-latency.json",
        benchLatencyPath: "/bench-latency.json",
        frontendPath: "/frontend.json"
      }),
      {
        ...deps,
        git: () => ({ head: "unknown", dirty: false, error: "git probe failed" })
      }
    );

    expect(unknownHead.missingAxes).toEqual([]);
    expect(unknownHead.missingFloors).toEqual([]);
    expect(unknownHead.floorsOk).toBe(true);
    expect(unknownHead.commitReady).toBe(false);
    expect(unknownHead.inputFreshnessWarnings).toContainEqual(expect.objectContaining({
      source: "l2",
      path: "/l2.json",
      reason: expect.stringContaining("current git HEAD is unknown")
    }));
    expect(unknownHead.provenance.git).toMatchObject({ head: "unknown", dirty: false, error: "git probe failed" });
  });

  it("assembles each external axis from its mapped report", () => {
    const headline = (fixtures["/l2.json"] as { hubLift: ReturnType<typeof computeL2ArmContrast> }).hubLift;
    expect(out.measurement.l2_u).toBe(headline.u);
    expect(out.measurement.l2_delta_success_pp).toBe(headline.deltaSuccessPp);
    expect(out.measurement.web_first_load_js_kb).toBe(520);
    expect(out.measurement.web_lcp_p50).toBe(72);
    expect(out.measurement.web_ttfb_p50).toBe(15);
    expect(out.measurement.cli_cold_start_p50).toBe(1183);
    expect(out.measurement.cli_hook_warm_p50).toBe(239);
    expect(out.measurement.cli_hook_hotpath_p50).toBe(2.64);
    expect(out.measurement.latency_bundle_frame_avg).toBe(40.9);
  });

  it("gives an authoritative measured build report precedence over perf collector input", () => {
    const measuredFixtures: Record<string, unknown> = { ...fixtures, "/web-budget.json": measuredWebBudgetReport(531) };
    const measured = runMeasureAll(
      opts({
        latency: true,
        noAttribution: true,
        l2Path: "/l2.json",
        webBudgetPath: "/web-budget.json",
        coldStartPath: "/cold-start.json",
        hookLatencyPath: "/hook-latency.json",
        benchLatencyPath: "/bench-latency.json",
        frontendPath: "/frontend.json"
      }),
      {
        ...baseDeps,
        git: CLEAN_GIT,
        readArtifact: measuredWebArtifactReader(531),
        verifyWebBuildProvenance: measuredWebProvenanceVerifier(531),
        readJson: (path: string) => measuredFixtures[path]
      }
    );

    expect(measured.measurement.web_first_load_js_kb).toBe(531);
    expect(measured.sources.webBudget).toBe(true);
    expect(measured.inputCoverageWarnings).toEqual([]);
  });

  it("rejects a measured report that raises the authoritative 540 KiB acceptance limit", () => {
    const raisedBudgetFixtures: Record<string, unknown> = {
      ...fixtures,
      "/web-budget.json": measuredWebBudgetReport(531, 590)
    };
    const rejected = runMeasureAll(
      opts({
        latency: true,
        noAttribution: true,
        l2Path: "/l2.json",
        webBudgetPath: "/web-budget.json",
        coldStartPath: "/cold-start.json",
        hookLatencyPath: "/hook-latency.json",
        benchLatencyPath: "/bench-latency.json",
        frontendPath: "/frontend.json"
      }),
      {
        ...baseDeps,
        git: CLEAN_GIT,
        readArtifact: measuredWebArtifactReader(531),
        verifyWebBuildProvenance: measuredWebProvenanceVerifier(531),
        readJson: (path: string) => raisedBudgetFixtures[path]
      }
    );

    expect(rejected.measurement).not.toHaveProperty("web_first_load_js_kb");
    expect(rejected.missingAxes).toContain("web_first_load_js_kb");
    expect(rejected.commitReady).toBe(false);
    expect(rejected.inputCoverageWarnings).toContainEqual(expect.objectContaining({
      source: "webBudget",
      reason: expect.stringContaining("no greater than 540 KiB")
    }));
  });

  it("rejects self-declared coverage that omits a canonical route", () => {
    const report = cloneWebReport();
    const omittedRoute = "/login/page";
    const evidence = webReportEvidence(report);
    evidence.requiredRoutes = (evidence.requiredRoutes as string[]).filter((route) => route !== omittedRoute);
    evidence.measuredRoutes = (evidence.measuredRoutes as string[]).filter((route) => route !== omittedRoute);
    report.results = (report.results as Array<Record<string, unknown>>).filter((row) => row.route !== omittedRoute);

    const rejected = runFullGateWithWeb(report);
    expect(rejected.measurement).not.toHaveProperty("web_first_load_js_kb");
    expect(rejected.inputCoverageWarnings).toEqual(expect.arrayContaining([
      expect.objectContaining({ reason: expect.stringContaining("independently configured canonical routes") }),
      expect.objectContaining({ reason: expect.stringContaining(`omitted or duplicated required route ${omittedRoute}`) })
    ]));
  });

  it("rejects a report whose manifest digest is stale against current bytes", () => {
    const report = cloneWebReport();
    webReportEvidence(report).manifestSha256 = "0".repeat(64);

    const rejected = runFullGateWithWeb(report);
    expect(rejected.measurement).not.toHaveProperty("web_first_load_js_kb");
    expect(rejected.inputCoverageWarnings).toContainEqual(expect.objectContaining({
      reason: "webBudget report manifest digest does not match the current build artifact"
    }));
  });

  it("rejects a report bound to a different Next build identity", () => {
    const report = cloneWebReport();
    const evidence = webReportEvidence(report);
    evidence.buildId = "stale-build-id";
    evidence.buildIdSha256 = "0".repeat(64);

    const rejected = runFullGateWithWeb(report);
    expect(rejected.measurement).not.toHaveProperty("web_first_load_js_kb");
    expect(rejected.inputCoverageWarnings).toContainEqual(expect.objectContaining({
      reason: "webBudget report build identity is not bound to current source/dependency inputs"
    }));
  });

  it("rejects missing or tampered current build assets", () => {
    const currentReader = measuredWebArtifactReader();
    const missing = runFullGateWithWeb(measuredWebBudgetReport(), (artifactPath) => {
      if (artifactPath.endsWith("route-0.js")) throw new Error("ENOENT");
      return currentReader(artifactPath);
    });
    expect(missing.measurement).not.toHaveProperty("web_first_load_js_kb");
    expect(missing.inputCoverageWarnings).toContainEqual(expect.objectContaining({
      reason: expect.stringContaining("is unavailable: ENOENT")
    }));

    const tampered = runFullGateWithWeb(measuredWebBudgetReport(), (artifactPath) => {
      if (artifactPath.endsWith("route-0.js")) return Buffer.from("tampered-current-asset");
      return currentReader(artifactPath);
    });
    expect(tampered.measurement).not.toHaveProperty("web_first_load_js_kb");
    expect(tampered.inputCoverageWarnings).toContainEqual(expect.objectContaining({
      reason: expect.stringContaining("does not match current bytes and compression totals")
    }));
  });

  it("never follows self-declared manifest or asset paths outside the fixed local build root", () => {
    const report = cloneWebReport();
    webReportEvidence(report).manifestPath = "https://example.invalid/manifest.json";
    const firstAsset = (webReportRow(report).assets as Array<Record<string, unknown>>)[0];
    if (!firstAsset) throw new Error("missing synthetic asset row");
    firstAsset.path = "../../private-key";
    const reads: string[] = [];
    const currentReader = measuredWebArtifactReader();

    const rejected = runFullGateWithWeb(report, (artifactPath) => {
      reads.push(artifactPath);
      return currentReader(artifactPath);
    });
    expect(rejected.measurement).not.toHaveProperty("web_first_load_js_kb");
    expect(rejected.inputCoverageWarnings).toEqual(expect.arrayContaining([
      expect.objectContaining({ reason: expect.stringContaining("fixed local Next artifact paths") }),
      expect.objectContaining({ reason: expect.stringContaining("asset list does not match the current build manifest") })
    ]));
    expect(reads.length).toBeGreaterThan(0);
    expect(reads.every((artifactPath) => artifactPath.replaceAll("\\", "/").includes("/apps/web/.next/"))).toBe(true);
    expect(reads.some((artifactPath) => artifactPath.includes("private-key") || artifactPath.startsWith("http"))).toBe(false);
  });

  it("rejects negative, non-finite, or mismatched budget and compression totals", () => {
    const report = cloneWebReport();
    const row = webReportRow(report);
    const firstAsset = (row.assets as Array<Record<string, unknown>>)[0];
    if (!firstAsset) throw new Error("missing synthetic asset row");
    row.budgetKiB = -1;
    row.gzipBytes = Number.POSITIVE_INFINITY;
    row.brotliBytes = -1;
    firstAsset.gzipBytes = -1;

    const rejected = runFullGateWithWeb(report);
    expect(rejected.measurement).not.toHaveProperty("web_first_load_js_kb");
    expect(rejected.inputCoverageWarnings).toEqual(expect.arrayContaining([
      expect.objectContaining({ reason: expect.stringContaining("budget must be finite, positive") }),
      expect.objectContaining({ reason: expect.stringContaining("does not match current bytes and compression totals") }),
      expect.objectContaining({ reason: expect.stringContaining("totals do not match the current emitted build assets") })
    ]));
  });

  it("records all sources as contributing", () => {
    expect(out.sources).toMatchObject({
      perf: true,
      l2: true,
      webBudget: true,
      coldStart: true,
      hookLatency: true,
      benchLatency: true,
      frontend: true,
      measurements: false,
      micro: { token: true, latency: true }
    });
  });

  it("does not become commitReady on aggregate latency from a failed bench-latency run", () => {
    const failedFixtures: Record<string, unknown> = {
      ...fixtures,
      "/bench-latency.json": {
        failedScenarioCount: 1,
        scenarios: [{ name: "context.bundle-frame", status: "error" }],
        report: {
          aggregates: [{ unitName: "bench-latency.context.bundle-frame", avgMs: 4.2 }]
        }
      }
    };
    const failed = runMeasureAll(
      opts({
        latency: true,
        noAttribution: true,
        l2Path: "/l2.json",
        webBudgetPath: "/web-budget.json",
        coldStartPath: "/cold-start.json",
        hookLatencyPath: "/hook-latency.json",
        benchLatencyPath: "/bench-latency.json",
        frontendPath: "/frontend.json"
      }),
      {
        ...baseDeps,
        git: CLEAN_GIT,
        readJson: (path: string) => {
          if (!(path in failedFixtures)) throw new Error(`unexpected read: ${path}`);
          return failedFixtures[path];
        }
      }
    );

    expect(failed.measurement).not.toHaveProperty("latency_bundle_frame_avg");
    expect(failed.missingAxes).toContain("latency_bundle_frame_avg");
    expect(failed.missingFloors).toEqual([]);
    expect(failed.floorsOk).toBe(true);
    expect(failed.commitReady).toBe(false);
    expect(failed.sources.benchLatency).toBe(false);
  });

  it("does not become commitReady when bench-latency omits product-default retrieval coverage", () => {
    const undercoveredFixtures: Record<string, unknown> = {
      ...fixtures,
      "/bench-latency.json": {
        codeVersion: MATCHING_HEAD,
        scenarios: [{ name: "context.bundle-frame", status: "ok" }],
        report: {
          aggregates: [{ unitName: "bench-latency.context.bundle-frame", avgMs: 4.2 }]
        }
      }
    };
    const undercovered = runMeasureAll(
      opts({
        latency: true,
        noAttribution: true,
        l2Path: "/l2.json",
        webBudgetPath: "/web-budget.json",
        coldStartPath: "/cold-start.json",
        hookLatencyPath: "/hook-latency.json",
        benchLatencyPath: "/bench-latency.json",
        frontendPath: "/frontend.json"
      }),
      {
        ...baseDeps,
        git: CLEAN_GIT,
        readJson: (path: string) => {
          if (!(path in undercoveredFixtures)) throw new Error(`unexpected read: ${path}`);
          return undercoveredFixtures[path];
        }
      }
    );

    expect(undercovered.measurement).not.toHaveProperty("latency_bundle_frame_avg");
    expect(undercovered.missingAxes).toContain("latency_bundle_frame_avg");
    expect(undercovered.missingFloors).toEqual([]);
    expect(undercovered.floorsOk).toBe(true);
    expect(undercovered.commitReady).toBe(false);
    expect(undercovered.sources.benchLatency).toBe(false);
  });

  it("carries failed candidate diagnostics without populating hubLift health keys or the composite", () => {
    const candidateFailedFixtures: Record<string, unknown> = {
      ...fixtures,
      "/l2.json": {
        codeVersion: MATCHING_HEAD,
        hubLift: { u: 49.3, deltaSuccessPp: 50, deltaKtokUncached: 0.67, deltaKtokCached: 0 },
        candidateDelta: { u: -8.4, deltaSuccessPp: -10, deltaKtokUncached: 1.6, deltaKtokCached: 0 },
        promotion: {
          eligible: false,
          reasons: ["candidate delta below promotion floor"]
        }
      }
    };
    const candidateFailed = runMeasureAll(
      opts({
        latency: true,
        noAttribution: true,
        l2Path: "/l2.json",
        webBudgetPath: "/web-budget.json",
        coldStartPath: "/cold-start.json",
        hookLatencyPath: "/hook-latency.json",
        benchLatencyPath: "/bench-latency.json",
        frontendPath: "/frontend.json"
      }),
      {
        ...baseDeps,
        git: CLEAN_GIT,
        readJson: (path: string) => {
          if (!(path in candidateFailedFixtures)) throw new Error(`unexpected read: ${path}`);
          return candidateFailedFixtures[path];
        }
      }
    );

    expect(candidateFailed.measurement).not.toHaveProperty("l2_u");
    expect(candidateFailed.measurement).not.toHaveProperty("l2_delta_success_pp");
    expect(candidateFailed.measurement).toMatchObject({
      l2_candidate_u: -8.4,
      l2_candidate_delta_success_pp: -10,
      l2_candidate_ktok_uncached: 1.6
    });
    expect(candidateFailed.missingAxes).toEqual(expect.arrayContaining(["l2_ktok_uncached", "l2_u"]));
    expect(candidateFailed.missingFloors).toEqual(["l2_delta_success_pp"]);
    expect(candidateFailed.floorsOk).toBe(true);
    expect(candidateFailed.commitReady).toBe(false);
    expect(candidateFailed.sources.l2).toBe(true);
    expect(candidateFailed.metricClasses.diagnosticObservability).toEqual(expect.arrayContaining([
      "l2_candidate_u",
      "l2_candidate_delta_success_pp",
      "l2_candidate_ktok_uncached"
    ]));
    expect(candidateFailed.metricClasses.release).not.toEqual(expect.arrayContaining([
      "l2_candidate_u",
      "l2_candidate_delta_success_pp",
      "l2_candidate_ktok_uncached"
    ]));
  });

  it("does not become commitReady from a partial known-battery L2 report", () => {
    const partialBatteryFixtures: Record<string, unknown> = {
      ...fixtures,
      "/l2.json": {
        codeVersion: MATCHING_HEAD,
        batteryVersion: "battery-v1",
        cells: l2CoverageCells(L2_V1_TASK_IDS.slice(0, 13)),
        hubLift: {
          arms: ["hub-incumbent", "hub-off"],
          tasksCompared: 14,
          u: 49.3,
          deltaSuccessPp: 50,
          deltaKtokUncached: 0.67,
          deltaKtokCached: 0
        }
      }
    };
    const partialBattery = runMeasureAll(
      opts({
        latency: true,
        noAttribution: true,
        l2Path: "/l2.json",
        webBudgetPath: "/web-budget.json",
        coldStartPath: "/cold-start.json",
        hookLatencyPath: "/hook-latency.json",
        benchLatencyPath: "/bench-latency.json",
        frontendPath: "/frontend.json"
      }),
      {
        ...baseDeps,
        git: CLEAN_GIT,
        readJson: (path: string) => {
          if (!(path in partialBatteryFixtures)) throw new Error(`unexpected read: ${path}`);
          return partialBatteryFixtures[path];
        }
      }
    );

    expect(partialBattery.measurement).not.toHaveProperty("l2_u");
    expect(partialBattery.measurement).not.toHaveProperty("l2_delta_success_pp");
    expect(partialBattery.missingAxes).toEqual(expect.arrayContaining(["l2_ktok_uncached", "l2_u"]));
    expect(partialBattery.missingFloors).toEqual(["l2_delta_success_pp"]);
    expect(partialBattery.floorsOk).toBe(true);
    expect(partialBattery.commitReady).toBe(false);
    expect(partialBattery.sources.l2).toBe(false);
  });

  it("does not become commitReady when known-battery L2 cells undercover declared reps", () => {
    const partialRepFixtures: Record<string, unknown> = {
      ...fixtures,
      "/l2.json": {
        codeVersion: MATCHING_HEAD,
        batteryVersion: "battery-v1",
        reps: 4,
        cells: l2CoverageCells(L2_V1_TASK_IDS),
        hubLift: {
          arms: ["hub-incumbent", "hub-off"],
          tasksCompared: 14,
          u: 49.3,
          deltaSuccessPp: 50,
          deltaKtokUncached: 0.67,
          deltaKtokCached: 0
        }
      }
    };
    const partialReps = runMeasureAll(
      opts({
        latency: true,
        noAttribution: true,
        l2Path: "/l2.json",
        webBudgetPath: "/web-budget.json",
        coldStartPath: "/cold-start.json",
        hookLatencyPath: "/hook-latency.json",
        benchLatencyPath: "/bench-latency.json",
        frontendPath: "/frontend.json"
      }),
      {
        ...baseDeps,
        git: CLEAN_GIT,
        readJson: (path: string) => {
          if (!(path in partialRepFixtures)) throw new Error(`unexpected read: ${path}`);
          return partialRepFixtures[path];
        }
      }
    );

    expect(partialReps.measurement).not.toHaveProperty("l2_u");
    expect(partialReps.measurement).not.toHaveProperty("l2_delta_success_pp");
    expect(partialReps.missingAxes).toEqual(expect.arrayContaining(["l2_ktok_uncached", "l2_u"]));
    expect(partialReps.missingFloors).toEqual(["l2_delta_success_pp"]);
    expect(partialReps.floorsOk).toBe(true);
    expect(partialReps.commitReady).toBe(false);
    expect(partialReps.sources.l2).toBe(false);
  });

  it("does not become commitReady when known-battery L2 cells lack scored outcomes", () => {
    const malformedCellFixtures: Record<string, unknown> = {
      ...fixtures,
      "/l2.json": {
        codeVersion: MATCHING_HEAD,
        batteryVersion: "battery-v1",
        cells: l2MalformedCoverageCells(L2_V1_TASK_IDS),
        hubLift: {
          arms: ["hub-incumbent", "hub-off"],
          tasksCompared: 14,
          u: 49.3,
          deltaSuccessPp: 50,
          deltaKtokUncached: 0.67,
          deltaKtokCached: 0
        }
      }
    };
    const malformedCells = runMeasureAll(
      opts({
        latency: true,
        noAttribution: true,
        l2Path: "/l2.json",
        webBudgetPath: "/web-budget.json",
        coldStartPath: "/cold-start.json",
        hookLatencyPath: "/hook-latency.json",
        benchLatencyPath: "/bench-latency.json",
        frontendPath: "/frontend.json"
      }),
      {
        ...baseDeps,
        git: CLEAN_GIT,
        readJson: (path: string) => {
          if (!(path in malformedCellFixtures)) throw new Error(`unexpected read: ${path}`);
          return malformedCellFixtures[path];
        }
      }
    );

    expect(malformedCells.measurement).not.toHaveProperty("l2_u");
    expect(malformedCells.measurement).not.toHaveProperty("l2_delta_success_pp");
    expect(malformedCells.missingAxes).toEqual(expect.arrayContaining(["l2_ktok_uncached", "l2_u"]));
    expect(malformedCells.missingFloors).toEqual(["l2_delta_success_pp"]);
    expect(malformedCells.floorsOk).toBe(true);
    expect(malformedCells.commitReady).toBe(false);
    expect(malformedCells.sources.l2).toBe(false);
  });

  it("does not become commitReady when known-battery L2 cells use decoy task ids", () => {
    const decoyTaskFixtures: Record<string, unknown> = {
      ...fixtures,
      "/l2.json": {
        codeVersion: MATCHING_HEAD,
        batteryVersion: "battery-v1",
        cells: l2CoverageCells(L2_V1_DECOY_TASK_IDS),
        hubLift: {
          arms: ["hub-incumbent", "hub-off"],
          tasksCompared: 14,
          u: 49.3,
          deltaSuccessPp: 50,
          deltaKtokUncached: 0.67,
          deltaKtokCached: 0
        }
      }
    };
    const decoyTasks = runMeasureAll(
      opts({
        latency: true,
        noAttribution: true,
        l2Path: "/l2.json",
        webBudgetPath: "/web-budget.json",
        coldStartPath: "/cold-start.json",
        hookLatencyPath: "/hook-latency.json",
        benchLatencyPath: "/bench-latency.json",
        frontendPath: "/frontend.json"
      }),
      {
        ...baseDeps,
        git: CLEAN_GIT,
        readJson: (path: string) => {
          if (!(path in decoyTaskFixtures)) throw new Error(`unexpected read: ${path}`);
          return decoyTaskFixtures[path];
        }
      }
    );

    expect(decoyTasks.measurement).not.toHaveProperty("l2_u");
    expect(decoyTasks.measurement).not.toHaveProperty("l2_delta_success_pp");
    expect(decoyTasks.missingAxes).toEqual(expect.arrayContaining(["l2_ktok_uncached", "l2_u"]));
    expect(decoyTasks.missingFloors).toEqual(["l2_delta_success_pp"]);
    expect(decoyTasks.floorsOk).toBe(true);
    expect(decoyTasks.commitReady).toBe(false);
    expect(decoyTasks.sources.l2).toBe(false);
  });

  it("does not become commitReady from a partial newer-battery L2 report", () => {
    const partialBatteryFixtures: Record<string, unknown> = {
      ...fixtures,
      "/l2.json": {
        codeVersion: MATCHING_HEAD,
        batteryVersion: "battery-v2",
        cells: l2CoverageCells(L2_V2_TASK_IDS.slice(0, 28)),
        hubLift: {
          arms: ["hub-incumbent", "hub-off"],
          tasksCompared: 29,
          u: 49.3,
          deltaSuccessPp: 50,
          deltaKtokUncached: 0.67,
          deltaKtokCached: 0
        }
      }
    };
    const partialBattery = runMeasureAll(
      opts({
        latency: true,
        noAttribution: true,
        l2Path: "/l2.json",
        webBudgetPath: "/web-budget.json",
        coldStartPath: "/cold-start.json",
        hookLatencyPath: "/hook-latency.json",
        benchLatencyPath: "/bench-latency.json",
        frontendPath: "/frontend.json"
      }),
      {
        ...baseDeps,
        git: CLEAN_GIT,
        readJson: (path: string) => {
          if (!(path in partialBatteryFixtures)) throw new Error(`unexpected read: ${path}`);
          return partialBatteryFixtures[path];
        }
      }
    );

    expect(partialBattery.measurement).not.toHaveProperty("l2_u");
    expect(partialBattery.measurement).not.toHaveProperty("l2_delta_success_pp");
    expect(partialBattery.missingAxes).toEqual(expect.arrayContaining(["l2_ktok_uncached", "l2_u"]));
    expect(partialBattery.missingFloors).toEqual(["l2_delta_success_pp"]);
    expect(partialBattery.floorsOk).toBe(true);
    expect(partialBattery.commitReady).toBe(false);
    expect(partialBattery.sources.l2).toBe(false);
  });

  it("does not become commitReady when an eligible known-battery candidate report has partial candidate coverage", () => {
    const partialCandidateFixtures: Record<string, unknown> = {
      ...fixtures,
      "/l2.json": {
        codeVersion: MATCHING_HEAD,
        batteryVersion: "battery-v1",
        cells: [
          ...l2CoverageCells(L2_V1_TASK_IDS, ["hub-incumbent", "hub-off"]),
          ...l2CoverageCells(L2_V1_TASK_IDS.slice(0, 13), ["hub-candidate", "hub-incumbent"])
        ],
        hubLift: {
          arms: ["hub-incumbent", "hub-off"],
          tasksCompared: 14,
          u: 49.3,
          deltaSuccessPp: 50,
          deltaKtokUncached: 0.67,
          deltaKtokCached: 0
        },
        candidateDelta: {
          arms: ["hub-candidate", "hub-incumbent"],
          tasksCompared: 13,
          u: 10.4,
          deltaSuccessPp: 12,
          deltaKtokUncached: 1.6,
          deltaKtokCached: 0
        },
        promotion: { eligible: true, reasons: [] }
      }
    };
    const partialCandidate = runMeasureAll(
      opts({
        latency: true,
        noAttribution: true,
        l2Path: "/l2.json",
        webBudgetPath: "/web-budget.json",
        coldStartPath: "/cold-start.json",
        hookLatencyPath: "/hook-latency.json",
        benchLatencyPath: "/bench-latency.json",
        frontendPath: "/frontend.json"
      }),
      {
        ...baseDeps,
        git: CLEAN_GIT,
        readJson: (path: string) => {
          if (!(path in partialCandidateFixtures)) throw new Error(`unexpected read: ${path}`);
          return partialCandidateFixtures[path];
        }
      }
    );

    expect(partialCandidate.measurement).not.toHaveProperty("l2_u");
    expect(partialCandidate.measurement).not.toHaveProperty("l2_delta_success_pp");
    expect(partialCandidate.missingAxes).toEqual(expect.arrayContaining(["l2_ktok_uncached", "l2_u"]));
    expect(partialCandidate.missingFloors).toEqual(["l2_delta_success_pp"]);
    expect(partialCandidate.floorsOk).toBe(true);
    expect(partialCandidate.commitReady).toBe(false);
    expect(partialCandidate.sources.l2).toBe(false);
  });

  it("does not become commitReady when a structured web-budget report omits /app/layout", () => {
    const missingLayoutFixtures: Record<string, unknown> = {
      ...fixtures,
      "/web-budget.json": {
        codeVersion: MATCHING_HEAD,
        ok: true,
        kib: 123,
        results: [{ route: "/app/graph/page", kib: 790, pass: true }]
      }
    };
    const missingLayout = runMeasureAll(
      opts({
        latency: true,
        noAttribution: true,
        l2Path: "/l2.json",
        webBudgetPath: "/web-budget.json",
        coldStartPath: "/cold-start.json",
        hookLatencyPath: "/hook-latency.json",
        benchLatencyPath: "/bench-latency.json",
        frontendPath: "/frontend.json"
      }),
      {
        ...baseDeps,
        perf: fakePerfWithoutWebAxis,
        git: CLEAN_GIT,
        readJson: (path: string) => {
          if (!(path in missingLayoutFixtures)) throw new Error(`unexpected read: ${path}`);
          return missingLayoutFixtures[path];
        }
      }
    );

    expect(missingLayout.measurement).not.toHaveProperty("web_first_load_js_kb");
    expect(missingLayout.missingAxes).toContain("web_first_load_js_kb");
    expect(missingLayout.floorsOk).toBe(true);
    expect(missingLayout.commitReady).toBe(false);
    expect(missingLayout.sources.webBudget).toBe(false);
  });

  it("does not certify the web axis from perf when a supplied web-budget report maps no value", () => {
    const failedWebBudgetFixtures: Record<string, unknown> = {
      ...fixtures,
      "/web-budget.json": {
        codeVersion: MATCHING_HEAD,
        ok: false,
        results: [{ route: "/app/layout", kib: 410, pass: true }]
      }
    };
    const failedWebBudget = runMeasureAll(
      opts({
        latency: true,
        noAttribution: true,
        l2Path: "/l2.json",
        webBudgetPath: "/web-budget.json",
        coldStartPath: "/cold-start.json",
        hookLatencyPath: "/hook-latency.json",
        benchLatencyPath: "/bench-latency.json",
        frontendPath: "/frontend.json"
      }),
      {
        ...baseDeps,
        git: CLEAN_GIT,
        readJson: (path: string) => {
          if (!(path in failedWebBudgetFixtures)) throw new Error(`unexpected read: ${path}`);
          return failedWebBudgetFixtures[path];
        }
      }
    );

    expect(failedWebBudget.measurement).not.toHaveProperty("web_first_load_js_kb");
    expect(failedWebBudget.missingAxes).toContain("web_first_load_js_kb");
    expect(failedWebBudget.sources.webBudget).toBe(false);
    expect(failedWebBudget.commitReady).toBe(false);
    expect(failedWebBudget.inputCoverageWarnings).toContainEqual(expect.objectContaining({
      source: "webBudget",
      reason: expect.stringContaining("did not map any measurement values")
    }));
  });

  it("does not become commitReady from under-proven frontend vitals", () => {
    const underProvenFrontendFixtures: Record<string, unknown> = {
      ...fixtures,
      "/frontend.json": {
        codeVersion: MATCHING_HEAD,
        frontend: {
          evidence: {
            ...frontendFullGateEvidence(),
            server: { startedByBenchmark: true, webMode: "dev" }
          },
          routeCount: 12,
          flowCount: 96,
          coverage: { apiProbeCount: 24, failedFlowCount: 0, failedApiProbeCount: 0 },
          metricSummaries: [
            { metric: "web-vital.LCP", p50: 72 },
            { metric: "web-vital.TTFB", p50: 15 }
          ]
        }
      }
    };
    const underProvenFrontend = runMeasureAll(
      opts({
        latency: true,
        noAttribution: true,
        l2Path: "/l2.json",
        webBudgetPath: "/web-budget.json",
        coldStartPath: "/cold-start.json",
        hookLatencyPath: "/hook-latency.json",
        benchLatencyPath: "/bench-latency.json",
        frontendPath: "/frontend.json"
      }),
      {
        ...baseDeps,
        git: CLEAN_GIT,
        readJson: (path: string) => {
          if (!(path in underProvenFrontendFixtures)) throw new Error(`unexpected read: ${path}`);
          return underProvenFrontendFixtures[path];
        }
      }
    );

    expect(underProvenFrontend.measurement).not.toHaveProperty("web_lcp_p50");
    expect(underProvenFrontend.measurement).not.toHaveProperty("web_ttfb_p50");
    expect(underProvenFrontend.missingAxes).toEqual(expect.arrayContaining(["web_lcp_p50", "web_ttfb_p50"]));
    expect(underProvenFrontend.sources.frontend).toBe(false);
    expect(underProvenFrontend.commitReady).toBe(false);
    expect(underProvenFrontend.inputCoverageWarnings).toContainEqual(expect.objectContaining({
      source: "frontend",
      reason: expect.stringContaining("did not map any measurement values")
    }));
  });

  it("does not become commitReady from failed CLI truth reports", () => {
    const failedCliFixtures: Record<string, unknown> = {
      ...fixtures,
      "/cold-start.json": {
        codeVersion: MATCHING_HEAD,
        scenario: "cli.session-start",
        cold: { ms: 1500, ok: false },
        warm: { p50: 850 },
        error: "cold exit=1"
      },
      "/hook-latency.json": {
        codeVersion: MATCHING_HEAD,
        scenario: "cli.hook-latency",
        freshness: { expectedMode: "bundle", bundleFresh: true, distFresh: true },
        warm: { p50: 180 },
        hotPath: { p50: 1.8 },
        zeroNetwork: false,
        error: null
      }
    };
    const failedCli = runMeasureAll(
      opts({
        latency: true,
        l2Path: "/l2.json",
        webBudgetPath: "/web-budget.json",
        coldStartPath: "/cold-start.json",
        hookLatencyPath: "/hook-latency.json",
        benchLatencyPath: "/bench-latency.json",
        frontendPath: "/frontend.json"
      }),
      {
        ...baseDeps,
        git: CLEAN_GIT,
        readJson: (path: string) => {
          if (!(path in failedCliFixtures)) throw new Error(`unexpected read: ${path}`);
          return failedCliFixtures[path];
        }
      }
    );

    expect(failedCli.measurement).not.toHaveProperty("cli_cold_start_p50");
    expect(failedCli.measurement).not.toHaveProperty("cli_hook_warm_p50");
    expect(failedCli.measurement).not.toHaveProperty("cli_hook_hotpath_p50");
    expect(failedCli.missingAxes).toEqual(expect.arrayContaining([
      "cli_cold_start_p50",
      "cli_hook_warm_p50",
      "cli_hook_hotpath_p50"
    ]));
    expect(failedCli.commitReady).toBe(false);
    expect(failedCli.sources.coldStart).toBe(false);
    expect(failedCli.sources.hookLatency).toBe(false);
  });
});

describe("runMeasureAll — provenance", () => {
  it("fingerprints external report inputs without changing score assembly", () => {
    const dir = mkdtempSync(join(tmpdir(), "serai-measure-all-provenance-"));
    try {
      const l2Path = join(dir, "l2.json");
      const payload = JSON.stringify({ hubLift: { u: -11, deltaSuccessPp: 9, deltaKtokUncached: 20 } });
      writeFileSync(l2Path, payload);

      const out = runMeasureAll(opts({ root: dir, l2Path, noAttribution: true }), baseDeps);
      expect(out.measurement.l2_u).toBe(-11);
      expect(out.provenance.inputs).toContainEqual(expect.objectContaining({
        source: "l2",
        path: l2Path,
        exists: true,
        bytes: Buffer.byteLength(payload),
        sha256: createHash("sha256").update(payload).digest("hex")
      }));
      expect(out.provenance.git.head).toMatch(/^[0-9a-f]{40}$|^unknown$/);
      expect(typeof out.provenance.git.dirty).toBe("boolean");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("blocks commitReady when a source report declares stale artifact freshness", () => {
    const fixtures: Record<string, unknown> = {
      "/l2.json": { codeVersion: MATCHING_HEAD, hubLift: { u: -11, deltaSuccessPp: 9, deltaKtokUncached: 20, deltaKtokCached: 0 } },
      "/web-budget.json": measuredWebBudgetReport(),
      "/cold-start.json": { codeVersion: MATCHING_HEAD, warm: { p50: 1183 } },
      "/hook-latency.json": {
        codeVersion: MATCHING_HEAD,
        runId: "hook_latency_stale_bundle",
        freshness: { expectedMode: "bundle", bundleFresh: false, distFresh: true },
        warm: { p50: 239 },
        hotPath: { p50: 2.64 }
      },
      "/bench-latency.json": {
        codeVersion: MATCHING_HEAD,
        ...BENCH_LATENCY_PRODUCT_DEFAULT_COVERAGE,
        report: {
          aggregates: [{ unitName: "bench-latency.context.bundle-frame", avgMs: 40.9 }]
        }
      },
      "/frontend.json": frontendFullGateReport()
    };
    const out = runMeasureAll(
      opts({
        latency: true,
        noAttribution: true,
        l2Path: "/l2.json",
        webBudgetPath: "/web-budget.json",
        coldStartPath: "/cold-start.json",
        hookLatencyPath: "/hook-latency.json",
        benchLatencyPath: "/bench-latency.json",
        frontendPath: "/frontend.json"
      }),
      { ...baseDeps, git: CLEAN_GIT, readJson: (p: string) => fixtures[p] }
    );

    expect(out.missingAxes).toEqual([]);
    expect(out.missingFloors).toEqual([]);
    expect(out.floorsOk).toBe(true);
    expect(out.commitReady).toBe(false);
    expect(out.inputFreshnessWarnings).toEqual([
      {
        source: "hookLatency",
        path: "/hook-latency.json",
        reason: "report freshness check failed: bundleFresh"
      }
    ]);
    expect(out.provenance.inputs).toContainEqual(expect.objectContaining({
      source: "hookLatency",
      path: "/hook-latency.json",
      semantic: expect.objectContaining({
        freshness: "stale",
        runId: "hook_latency_stale_bundle",
        reportFreshness: {
          expectedMode: "bundle",
          bundleFresh: false,
          distFresh: true
        }
      })
    }));
  });

  it.each([
    ["missing", {}, "L2 report is missing codeVersion"],
    ["dev", { codeVersion: "dev" }, "L2 report codeVersion is 'dev'"],
    ["mismatch", { codeVersion: OTHER_HEAD }, "does not match current git HEAD"]
  ])("blocks commitReady when L2 report codeVersion is %s", (_label, l2Provenance, reason) => {
    const fixtures: Record<string, unknown> = {
      "/l2.json": {
        ...l2Provenance,
        hubLift: { u: -11, deltaSuccessPp: 9, deltaKtokUncached: 20, deltaKtokCached: 0 }
      },
      "/web-budget.json": measuredWebBudgetReport(),
      "/cold-start.json": { codeVersion: MATCHING_HEAD, warm: { p50: 1183 } },
      "/hook-latency.json": { codeVersion: MATCHING_HEAD, warm: { p50: 239 }, hotPath: { p50: 2.64 } },
      "/bench-latency.json": {
        codeVersion: MATCHING_HEAD,
        ...BENCH_LATENCY_PRODUCT_DEFAULT_COVERAGE,
        report: {
          aggregates: [{ unitName: "bench-latency.context.bundle-frame", avgMs: 40.9 }]
        }
      },
      "/frontend.json": frontendFullGateReport()
    };
    const out = runMeasureAll(
      opts({
        latency: true,
        noAttribution: true,
        l2Path: "/l2.json",
        webBudgetPath: "/web-budget.json",
        coldStartPath: "/cold-start.json",
        hookLatencyPath: "/hook-latency.json",
        benchLatencyPath: "/bench-latency.json",
        frontendPath: "/frontend.json"
      }),
      { ...baseDeps, git: CLEAN_GIT, readJson: (p: string) => fixtures[p] }
    );

    expect(out.missingAxes).toEqual([]);
    expect(out.missingFloors).toEqual([]);
    expect(out.floorsOk).toBe(true);
    expect(out.commitReady).toBe(false);
    expect(out.inputFreshnessWarnings).toHaveLength(1);
    expect(out.inputFreshnessWarnings[0]).toMatchObject({
      source: "l2",
      path: "/l2.json",
      reason: expect.stringContaining(reason)
    });
    expect(out.provenance.inputs).toContainEqual(expect.objectContaining({
      source: "l2",
      path: "/l2.json",
      semantic: expect.objectContaining({
        freshness: "stale",
        reason: expect.stringContaining(reason)
      })
    }));
  });

  it.each([
    ["missing", {}, "webBudget report is missing codeVersion"],
    ["dev", { codeVersion: "dev" }, "webBudget report codeVersion is 'dev'"],
    ["mismatch", { codeVersion: OTHER_HEAD }, "does not match current git HEAD"]
  ])("blocks commitReady when a source report codeVersion is %s", (_label, webBudgetProvenance, reason) => {
    const fixtures: Record<string, unknown> = {
      "/l2.json": { codeVersion: MATCHING_HEAD, hubLift: { u: -11, deltaSuccessPp: 9, deltaKtokUncached: 20, deltaKtokCached: 0 } },
      "/web-budget.json": {
        ...measuredWebBudgetReport(),
        ...webBudgetProvenance,
        ...(!("codeVersion" in webBudgetProvenance) ? { codeVersion: undefined } : {})
      },
      "/cold-start.json": { codeVersion: MATCHING_HEAD, warm: { p50: 1183 } },
      "/hook-latency.json": { codeVersion: MATCHING_HEAD, warm: { p50: 239 }, hotPath: { p50: 2.64 } },
      "/bench-latency.json": {
        codeVersion: MATCHING_HEAD,
        ...BENCH_LATENCY_PRODUCT_DEFAULT_COVERAGE,
        report: {
          aggregates: [{ unitName: "bench-latency.context.bundle-frame", avgMs: 40.9 }]
        }
      },
      "/frontend.json": frontendFullGateReport()
    };
    const out = runMeasureAll(
      opts({
        latency: true,
        noAttribution: true,
        l2Path: "/l2.json",
        webBudgetPath: "/web-budget.json",
        coldStartPath: "/cold-start.json",
        hookLatencyPath: "/hook-latency.json",
        benchLatencyPath: "/bench-latency.json",
        frontendPath: "/frontend.json"
      }),
      { ...baseDeps, git: CLEAN_GIT, readJson: (p: string) => fixtures[p] }
    );

    expect(out.missingAxes).toEqual(["web_first_load_js_kb"]);
    expect(out.missingFloors).toEqual([]);
    expect(out.floorsOk).toBe(true);
    expect(out.commitReady).toBe(false);
    expect(out.inputFreshnessWarnings).toHaveLength(1);
    expect(out.inputFreshnessWarnings[0]).toMatchObject({
      source: "webBudget",
      path: "/web-budget.json",
      reason: expect.stringContaining(reason)
    });
    expect(out.provenance.inputs).toContainEqual(expect.objectContaining({
      source: "webBudget",
      path: "/web-budget.json",
      semantic: expect.objectContaining({
        freshness: "stale",
        reason: expect.stringContaining(reason)
      })
    }));
  });
});

describe("runMeasureAll — precedence (source-backed values win)", () => {
  it("--measurements fills a NON-spec diagnostic key but never a source-required full-gate axis/floor", () => {
    // Full-gate spec keys (l2_u, l2_delta_success_pp) are source-required: a raw
    // --measurements value cannot satisfy them (F-BENCH-MEASURE-RAW-FALSE-GREEN-001).
    // A non-spec diagnostic key still fills — --measurements stays a gap-filler.
    const fixtures: Record<string, unknown> = {
      "/measurements.json": { l2_u: -11, l2_delta_success_pp: 9, custom_diagnostic_axis: 3.2 }
    };
    const out = runMeasureAll(
      opts({ measurementsPath: "/measurements.json" }),
      { ...baseDeps, readJson: (p: string) => fixtures[p] }
    );
    expect(out.measurement).not.toHaveProperty("l2_u");
    expect(out.measurement).not.toHaveProperty("l2_delta_success_pp");
    expect(out.missingAxes).toContain("l2_u");
    expect(out.missingFloors).toContain("l2_delta_success_pp");
    expect(out.commitReady).toBe(false);
    expect(out.inputConflicts).toEqual([]);
    expect(out.inputCoverageWarnings).toEqual(expect.arrayContaining([
      expect.objectContaining({
        source: "measurements",
        reason: expect.stringContaining("l2_u must come from a source-backed truth report")
      }),
      expect.objectContaining({
        source: "measurements",
        reason: expect.stringContaining("l2_delta_success_pp must come from a source-backed truth report")
      })
    ]));
    // The non-spec diagnostic key is accepted → measurements still count as a source.
    expect(out.measurement.custom_diagnostic_axis).toBe(3.2);
    expect(out.sources.measurements).toBe(true);
    expect(out.metricClasses.diagnosticObservability).toContain("custom_diagnostic_axis");
    expect(out.metricClasses.release).not.toContain("custom_diagnostic_axis");
  });

  it("--measurements cannot provide official frontend vitals without a full-gate frontend report", () => {
    // Frontend vitals keep their frontend-specific message; the L2 axis is also
    // source-required and gets the generic source-backed message. A truly non-spec
    // diagnostic key still passes through, proving --measurements is not inert.
    const fixtures: Record<string, unknown> = {
      "/measurements.json": { web_lcp_p50: 42, web_ttfb_p50: 8, l2_u: -11, custom_diagnostic_axis: 3.2 }
    };
    const out = runMeasureAll(
      opts({ measurementsPath: "/measurements.json" }),
      { ...baseDeps, readJson: (p: string) => fixtures[p] }
    );
    expect(out.measurement).not.toHaveProperty("web_lcp_p50");
    expect(out.measurement).not.toHaveProperty("web_ttfb_p50");
    expect(out.measurement).not.toHaveProperty("l2_u");
    expect(out.measurement.custom_diagnostic_axis).toBe(3.2);
    expect(out.sources.measurements).toBe(true);
    expect(out.commitReady).toBe(false);
    expect(out.inputCoverageWarnings).toEqual(expect.arrayContaining([
      expect.objectContaining({
        source: "measurements",
        path: "/measurements.json",
        reason: expect.stringContaining("web_lcp_p50 must come from a full-gate --frontend report")
      }),
      expect.objectContaining({
        source: "measurements",
        path: "/measurements.json",
        reason: expect.stringContaining("web_ttfb_p50 must come from a full-gate --frontend report")
      }),
      expect.objectContaining({
        source: "measurements",
        path: "/measurements.json",
        reason: expect.stringContaining("l2_u must come from a source-backed truth report")
      })
    ]));
  });

  it("--measurements cannot replace a mapped report value for the same key", () => {
    const fixtures: Record<string, unknown> = {
      "/l2.json": { codeVersion: MATCHING_HEAD, hubLift: { u: -11, deltaSuccessPp: 9, deltaKtokUncached: 20 } },
      "/overrides.json": { l2_u: 7.5 }
    };
    const out = runMeasureAll(
      opts({ l2Path: "/l2.json", measurementsPath: "/overrides.json" }),
      { ...baseDeps, readJson: (p: string) => fixtures[p] }
    );
    expect(out.measurement.l2_u).toBe(-11);
    expect(out.measurement.l2_delta_success_pp).toBe(9);
    expect(out.inputConflicts).toEqual([
      {
        key: "l2_u",
        source: "measurements",
        incumbentSource: "l2",
        incumbentValue: -11,
        attemptedValue: 7.5
      }
    ]);
    expect(out.sources.measurements).toBe(false);
  });

  it("--measurements cannot replace a mapped bench-latency value for the same key", () => {
    const fixtures: Record<string, unknown> = {
      "/bench-latency.json": {
        ...BENCH_LATENCY_PRODUCT_DEFAULT_COVERAGE,
        report: {
          aggregates: [{ unitName: "bench-latency.context.bundle-frame", avgMs: 40.9 }]
        }
      },
      "/overrides.json": { latency_bundle_frame_avg: 19.5 }
    };
    const out = runMeasureAll(
      opts({ benchLatencyPath: "/bench-latency.json", measurementsPath: "/overrides.json" }),
      { ...baseDeps, readJson: (p: string) => fixtures[p] }
    );
    expect(out.measurement.latency_bundle_frame_avg).toBe(40.9);
    expect(out.sources.benchLatency).toBe(true);
    expect(out.sources.measurements).toBe(false);
    expect(out.inputConflicts).toEqual([
      {
        key: "latency_bundle_frame_avg",
        source: "measurements",
        incumbentSource: "benchLatency",
        incumbentValue: 40.9,
        attemptedValue: 19.5
      }
    ]);
  });

  it("a conflicting --measurements value blocks commitReady even when the full gate is otherwise green", () => {
    const fixtures: Record<string, unknown> = {
      "/l2.json": { codeVersion: MATCHING_HEAD, hubLift: { u: -11, deltaSuccessPp: 9, deltaKtokUncached: 20, deltaKtokCached: 0 } },
      "/web-budget.json": measuredWebBudgetReport(),
      "/cold-start.json": { codeVersion: MATCHING_HEAD, warm: { p50: 1183 } },
      "/hook-latency.json": { codeVersion: MATCHING_HEAD, warm: { p50: 239 }, hotPath: { p50: 2.64 } },
      "/bench-latency.json": {
        codeVersion: MATCHING_HEAD,
        ...BENCH_LATENCY_PRODUCT_DEFAULT_COVERAGE,
        report: {
          aggregates: [{ unitName: "bench-latency.context.bundle-frame", avgMs: 40.9 }]
        }
      },
      "/frontend.json": frontendFullGateReport(),
      "/overrides.json": { l2_u: 7.5 }
    };
    const out = runMeasureAll(
      opts({
        latency: true,
        l2Path: "/l2.json",
        webBudgetPath: "/web-budget.json",
        coldStartPath: "/cold-start.json",
        hookLatencyPath: "/hook-latency.json",
        benchLatencyPath: "/bench-latency.json",
        frontendPath: "/frontend.json",
        measurementsPath: "/overrides.json"
      }),
      { ...baseDeps, readJson: (p: string) => fixtures[p] }
    );
    expect(out.missingAxes).toEqual([]);
    expect(out.missingFloors).toEqual([]);
    expect(out.floorsOk).toBe(true);
    expect(out.commitReady).toBe(false);
    expect(out.inputConflicts).toEqual([
      {
        key: "l2_u",
        source: "measurements",
        incumbentSource: "l2",
        incumbentValue: -11,
        attemptedValue: 7.5
      }
    ]);
  });

  it("a broken floor (e.g. l2_delta_success_pp below threshold) blocks commitReady even when present", () => {
    const fixtures: Record<string, unknown> = {
      "/l2.json": { codeVersion: MATCHING_HEAD, hubLift: { u: -11, deltaSuccessPp: 2, deltaKtokUncached: 20, deltaKtokCached: 0 } },
      "/web-budget.json": measuredWebBudgetReport(),
      "/cold-start.json": { codeVersion: MATCHING_HEAD, warm: { p50: 1183 } },
      "/hook-latency.json": { codeVersion: MATCHING_HEAD, warm: { p50: 239 }, hotPath: { p50: 2.64 } },
      "/frontend.json": frontendFullGateReport(),
      "/bench-latency.json": {
        codeVersion: MATCHING_HEAD,
        ...BENCH_LATENCY_PRODUCT_DEFAULT_COVERAGE,
        report: {
          aggregates: [{ unitName: "bench-latency.context.bundle-frame", avgMs: 40.9 }]
        }
      }
    };
    const out = runMeasureAll(
      opts({
        latency: true,
        l2Path: "/l2.json",
        webBudgetPath: "/web-budget.json",
        coldStartPath: "/cold-start.json",
        hookLatencyPath: "/hook-latency.json",
        benchLatencyPath: "/bench-latency.json",
        frontendPath: "/frontend.json"
      }),
      { ...baseDeps, readJson: (p: string) => fixtures[p] }
    );
    expect(out.missingFloors).toEqual([]);
    expect(out.floorsOk).toBe(false);
    expect(out.floorViolations).toContain("l2_delta_success_pp");
    expect(out.commitReady).toBe(false);
  });

  it("does not reach commitReady when collector-backed full-gate axes/floor come only from raw --measurements (F-BENCH-MEASURE-RAW-FALSE-GREEN-001)", () => {
    // Genuine full gate: every axis/floor from its real source report → commitReady true.
    const genuineFixtures: Record<string, unknown> = {
      "/l2.json": releaseL2Report(),
      "/web-budget.json": measuredWebBudgetReport(),
      "/cold-start.json": coldStartReport(),
      "/hook-latency.json": hookLatencyReport(),
      "/bench-latency.json": benchLatencyReport(),
      "/frontend.json": frontendFullGateReport()
    };
    const genuine = runMeasureAll(
      opts({
        latency: true,
        noAttribution: true,
        l2Path: "/l2.json",
        webBudgetPath: "/web-budget.json",
        coldStartPath: "/cold-start.json",
        hookLatencyPath: "/hook-latency.json",
        benchLatencyPath: "/bench-latency.json",
        frontendPath: "/frontend.json"
      }),
      { ...baseDeps, git: CLEAN_GIT, readJson: (p: string) => genuineFixtures[p] }
    );
    expect(genuine.commitReady).toBe(true);

    // Same green picture EXCEPT the collector-backed axes/floor are hand-fabricated
    // via raw --measurements (only the frontend vitals still come from a fresh report,
    // and perf/micro fill the web + token axes). Before the seal this reached
    // commitReady:true; now every source-required key is rejected.
    const fabricatedKeys = {
      l2_u: -11,
      l2_delta_success_pp: 9,
      l2_ktok_uncached: 20,
      cli_cold_start_p50: 1183,
      cli_hook_warm_p50: 239,
      cli_hook_hotpath_p50: 2.64,
      latency_bundle_frame_avg: 40.9
    };
    const fabricatedFixtures: Record<string, unknown> = {
      "/frontend.json": frontendFullGateReport(),
      "/measurements.json": fabricatedKeys
    };
    const fabricated = runMeasureAll(
      opts({ latency: true, noAttribution: true, frontendPath: "/frontend.json", measurementsPath: "/measurements.json" }),
      { ...baseDeps, git: CLEAN_GIT, readJson: (p: string) => fabricatedFixtures[p] }
    );

    expect(fabricated.commitReady).toBe(false);
    for (const key of ["l2_u", "l2_ktok_uncached", "cli_cold_start_p50", "cli_hook_warm_p50", "cli_hook_hotpath_p50", "latency_bundle_frame_avg"]) {
      expect(fabricated.measurement).not.toHaveProperty(key);
      expect(fabricated.missingAxes).toContain(key);
    }
    expect(fabricated.measurement).not.toHaveProperty("l2_delta_success_pp");
    expect(fabricated.missingFloors).toContain("l2_delta_success_pp");
    expect(fabricated.sources.measurements).toBe(false);
    expect(fabricated.inputCoverageWarnings).toEqual(expect.arrayContaining([
      expect.objectContaining({ source: "measurements", reason: expect.stringContaining("l2_u must come from a source-backed truth report") }),
      expect.objectContaining({ source: "measurements", reason: expect.stringContaining("latency_bundle_frame_avg must come from a source-backed truth report") })
    ]));
  });
});

describe("runMeasureAll — live delay-attribution block", () => {
  // Perf evidence carrying the bridge metric keys so the attribution bridge
  // produces deterministic measured paths. All deps injected → hermetic.
  function attrPerf() {
    return {
      metrics: {
        "web.first_load_js_kb": 520,
        "context.compile.ms_estimate": 1.6,
        "context.frame.trim_tokenizations": 7,
        "local_io.frame_cache.ms_estimate": 0.064,
        "local_io.outbox.ms_estimate": 0.256,
        "local_io.refresh_structure.ms_estimate": 0.016
      },
      quality: {
        floors: { l0_composite: 1, token_micro_survived: true, l1_never_used_rate: 0, l1_hint_hit_rate: 1, l1_bad_hint_rate: 0 }
      },
      collectors: {},
      artifactPaths: []
    } as unknown as ReturnType<typeof import("../../src/system-eval/perf/collectors/index.js").collectPerfEvidence>;
  }

  const attrDeps = { token: DETERMINISTIC_TOKEN, latency: DETERMINISTIC_LATENCY, perf: attrPerf };

  it("attaches a non-empty attribution block ON by default", () => {
    const out = runMeasureAll(opts({ latency: true }), attrDeps);
    expect(out.attribution).not.toBeNull();
    const a = out.attribution!;
    // hub total is the REAL probe sum: 28 (latency) + 1.6 + 0.064 + 0.256 + 0.016
    expect(a.totalMs).toBeCloseTo(29.936, 3);
    expect(a.totalMs).toBeLessThan(100); // nowhere near the frozen 1467ms demo
    expect(a.rankedCauses.length).toBeGreaterThan(0);
    expect(a.rankedCauses.length).toBeLessThanOrEqual(3); // top-N
    // measured-only paths → no anti-patterns flagged
    expect(a.antipatterns).toEqual([]);
    expect(a.sources).toMatchObject({ perf: true, latency: true, coldStart: false, hookLatency: false });
    expect(a.report).toContain("Serai delay attribution");
  });

  it("omits attribution when --no-attribution is set", () => {
    const out = runMeasureAll(opts({ noAttribution: true }), attrDeps);
    expect(out.attribution).toBeNull();
  });

  it("does not write history when noPersist is set (default in opts())", () => {
    const out = runMeasureAll(opts({ latency: true }), attrDeps);
    expect(out.attribution!.historyPath).toBeNull();
  });

  it("ingests a cold-start report into the session-start big-path without the old double-compile flag", () => {
    const out = runMeasureAll(
      opts({ latency: true, coldStartPath: "/cold.json" }),
      { ...attrDeps, git: CLEAN_GIT, readJson: () => ({ codeVersion: MATCHING_HEAD, warm: { p50: 1200 } }) }
    );
    const a = out.attribution!;
    expect(a.sources.coldStart).toBe(true);
    // session-start total folds in → hub total now > 1000ms
    expect(a.totalMs).toBeGreaterThan(1000);
    expect(a.antipatterns).toEqual([]);
  });

  it("does not feed stale source reports into attribution paths", () => {
    const fixtures: Record<string, unknown> = {
      "/cold.json": { codeVersion: OTHER_HEAD, warm: { p50: 1200 } },
      "/hook.json": {
        codeVersion: MATCHING_HEAD,
        freshness: { expectedMode: "bundle", bundleFresh: false, distFresh: true },
        warm: { p50: 239 },
        hotPath: { p50: 2.64 }
      }
    };
    const out = runMeasureAll(
      opts({ latency: true, coldStartPath: "/cold.json", hookLatencyPath: "/hook.json" }),
      { ...attrDeps, git: CLEAN_GIT, readJson: (path: string) => fixtures[path] }
    );

    expect(out.inputFreshnessWarnings.map((warning) => warning.source).sort()).toEqual(["coldStart", "hookLatency"]);
    expect(out.attribution!.sources.coldStart).toBe(false);
    expect(out.attribution!.sources.hookLatency).toBe(false);
    expect(out.attribution!.report).not.toContain("session-start");
    expect(out.attribution!.report).not.toContain("hook-warm");
  });

  it("reuses an injected attribution runner (no double-collect of perf/latency)", () => {
    let perfCalls = 0;
    let latencyCalls = 0;
    const countingDeps = {
      token: DETERMINISTIC_TOKEN,
      latency: () => {
        latencyCalls += 1;
        return { p50Ms: 28 };
      },
      perf: () => {
        perfCalls += 1;
        return attrPerf();
      }
    };
    runMeasureAll(opts({ latency: true }), countingDeps);
    // perf + latency each collected ONCE for the score, REUSED by the bridge.
    expect(perfCalls).toBe(1);
    expect(latencyCalls).toBe(1);
  });
});
