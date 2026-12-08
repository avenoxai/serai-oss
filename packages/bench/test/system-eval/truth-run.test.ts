import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildMeasureTruthPlan,
  parseMeasureTruthArgs,
  runMeasureTruth,
  measureTruthExitCode,
  type MeasureTruthOptions
} from "../../src/system-eval/truth-run.js";
import { readL0DiagnosticAdmission } from "../../src/diagnostic-coverage.js";
import type { MeasureAllOptions, MeasureAllOutput } from "../../src/system-eval/measure-all.js";
import { createSystemEvalInterpretation } from "../../src/system-eval/history-contract.js";
import { EVIDENCE_TEST_IDENTITY, EVIDENCE_TEST_NOW } from "./admission-fixtures.js";

function opts(partial: Partial<MeasureTruthOptions> = {}): MeasureTruthOptions {
  return { pretty: false, dryRun: false, liveL2: false, ...partial };
}

function minimalMeasureAllOutput(): MeasureAllOutput {
  const l0 = readL0DiagnosticAdmission(undefined);
  return {
    schemaVersion: "serai.system-eval-report.v1",
    interpretation: createSystemEvalInterpretation({}),
    admission: { schemaVersion: "serai.system-eval-admission.v1", rewardVersion: "fixture", complete: false, obligations: [], unmetObligations: ["l2"], limits: [] },
    score: null,
    diagnosticScore: 0.5,
    floorsOk: true,
    commitReady: false,
    verdict: {
      mode: "release",
      status: "release-blocked",
      trust: "partial",
      commitReady: false,
      floorsOk: true,
      reasons: ["missing floors: l2_delta_success_pp"]
    },
    explain: {
      l0Diagnostics: { status: l0.status, measuredClaims: 0, expectedClaims: l0.expectedClaimCount, missingMechanisms: l0.incompleteClaimIds, failedMechanisms: [], knownGapScenarios: [], command: "pnpm measure:system" },
      summary: "release verdict release-blocked: release composite is withheld because missing floors: l2_delta_success_pp; diagnosticScore remains available for steering.",
      blockingReasons: ["missing floors: l2_delta_success_pp"],
      nextActions: [],
      missingEvidence: [],
      worstAxis: null,
      sourceCommands: {},
      contextQuality: {
        status: "missing",
        requiredBenchLatencyScenarios: ["retrieval.mem0-vector-boot", "retrieval.host-vector-cache-boot"],
        command: "pnpm --filter @serai/cli dev bench-latency-run --suite standard --json --reportPath reports/bench-latency.json"
      }
    },
    presentAxisCount: 1,
    missingAxes: [],
    missingFloors: ["l2_delta_success_pp"],
    floorViolations: [],
    worstAxisKey: null,
    axes: [],
    measurement: {},
    inputConflicts: [],
    inputFreshnessWarnings: [],
    inputCoverageWarnings: [],
    quality: {
      l0DiagnosticCoverage: null, l0DiagnosticAdmission: l0,
      floors: {},
      signals: {},
      invariants: {},
      coverage: {},
      collectors: {},
      artifactPaths: []
    },
    sources: {
      micro: { token: true, latency: true },
      perf: true,
      l2: false,
      webBudget: true,
      coldStart: true,
      hookLatency: true,
      benchLatency: true,
      frontend: true,
      measurements: false
    },
    metricClasses: { release: [], diagnosticObservability: [] },
    evidenceQuality: [],
    provenance: {
      root: "/repo",
      stamp: "2026-07-07T12:00:00.000Z",
      git: { head: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", dirty: false },
      inputs: [],
      executionIdentity: { before: EVIDENCE_TEST_IDENTITY, after: EVIDENCE_TEST_IDENTITY, stable: true, reasons: [] }
    },
    live: null,
    attribution: null
  };
}

describe("parseMeasureTruthArgs", () => {
  it("parses the truth-run controls and rejects ambiguous L2 inputs", () => {
    const parsed = parseMeasureTruthArgs([
      "--dry-run",
      "--live-l2",
      "--root", "/repo",
      "--report-dir=.bench/truth/manual",
      "--out", "reports/truth.json",
      "--stamp", "2026-07-07T12:00:00.000Z",
      "--pretty",
      "--no-persist"
    ]);

    expect(parsed).toMatchObject({
      dryRun: true,
      liveL2: true,
      root: "/repo",
      reportDir: ".bench/truth/manual",
      outPath: "reports/truth.json",
      stamp: "2026-07-07T12:00:00.000Z",
      pretty: true,
      noPersist: true
    });
    expect(() => parseMeasureTruthArgs(["--live-l2", "--l2", "reports/l2.json"])).toThrow("cannot combine --live-l2 with --l2");
  });
});

describe("buildMeasureTruthPlan", () => {
  it("builds the local truth-lane plan without live L2 by default", () => {
    const plan = buildMeasureTruthPlan(
      opts({ root: "/repo", reportDir: ".bench/truth/manual", pretty: true, noPersist: true }),
      "/repo",
      "2026-07-07T12:00:00.000Z"
    );

    expect(plan.reportPaths.reportDir).toBe("/repo/.bench/truth/manual");
    expect(plan.reportPaths.l2).toBeUndefined();
    expect(plan.plan.map((step) => step.id)).toEqual([
      "web-build",
      "web-budget",
      "cli-build",
      "cold-start",
      "hook-latency",
      "bench-latency",
      "frontend",
      "measure-all"
    ]);
    expect(plan.plan.find((step) => step.id === "web-budget")?.command)
      .toBe("node apps/web/scripts/check-build-budgets.mjs --json");
    expect(plan.measureAllCommand).toContain("measure:all --release --latency");
    expect(plan.measureAllCommand).toContain("--stamp 2026-07-07T12:00:00.000Z");
    expect(plan.measureAllCommand).toContain("--pretty");
    expect(plan.measureAllCommand).toContain("--no-persist");
    expect(plan.measureAllCommand).not.toContain("--l2");
  });

  it("adds a paid L2 step only when explicitly requested", () => {
    const plan = buildMeasureTruthPlan(
      opts({ root: "/repo", reportDir: ".bench/truth/live", liveL2: true }),
      "/repo",
      "2026-07-07T12:00:00.000Z"
    );

    expect(plan.reportPaths.l2).toBe("/repo/.bench/truth/live/bench-l2-live.json");
    expect(plan.plan.map((step) => step.id)).toContain("l2-live");
    expect(plan.measureAllCommand).toContain("--l2 /repo/.bench/truth/live/bench-l2-live.json");
  });
});

describe("runMeasureTruth", () => {
  it("dry-runs the plan without executing commands or scoring", () => {
    const out = runMeasureTruth(
      opts({ root: "/repo", reportDir: ".bench/truth/dry", dryRun: true, stamp: "2026-07-07T12:00:00.000Z" }),
      {
        execFile: () => {
          throw new Error("dry run should not execute commands");
        },
        measureAll: () => {
          throw new Error("dry run should not score measure-all");
        }
      }
    );

    expect(out.dryRun).toBe(true);
    expect(out.measurement).toBeNull();
    expect(out.plan).toHaveLength(8);
  });

  it("executes source lanes, writes stdout reports, and scores via runMeasureAll options", () => {
    const root = mkdtempSync(join(tmpdir(), "serai-measure-truth-"));
    try {
      const execCalls: string[] = [];
      let capturedMeasureAll: MeasureAllOptions | null = null;
      const out = runMeasureTruth(
        opts({
          root,
          reportDir: "reports/truth",
          l2Path: "reports/existing-l2.json",
          stamp: "2026-07-07T12:00:00.000Z",
          noAttribution: true,
          noPersist: true
        }),
        {
          execFile: (file, args) => {
            execCalls.push([file, ...args].join(" "));
            return JSON.stringify({ ok: true, command: [file, ...args] });
          },
          measureAll: (options) => {
            capturedMeasureAll = options;
            return minimalMeasureAllOutput();
          }
        }
      );

      expect(execCalls).toHaveLength(7);
      expect(execCalls.some((cmd) => cmd.includes("bench-l2 run --live"))).toBe(false);
      expect(out.measurement?.verdict.status).toBe("release-blocked");
      expect(measureTruthExitCode(out)).toBe(1);
      expect(out.evidenceBindings).toEqual(expect.arrayContaining([
        expect.objectContaining({ source: "coldStart", status: "bound" }),
        expect.objectContaining({ source: "benchLatency", status: "unavailable" })
      ]));
      expect(capturedMeasureAll).toMatchObject({ producerEvidenceFailures: { benchLatency: expect.any(Array) } });
      expect(capturedMeasureAll).toMatchObject({
        verdictMode: "release",
        latency: true,
        noAttribution: true,
        noPersist: true,
        l2Path: join(root, "reports/existing-l2.json"),
        webBudgetPath: join(root, "reports/truth/web-budget.json"),
        coldStartPath: join(root, "reports/truth/bench-cold-start.json"),
        hookLatencyPath: join(root, "reports/truth/bench-hook-latency.json"),
        benchLatencyPath: join(root, "reports/truth/bench-latency.json"),
        frontendPath: join(root, "reports/truth/bench-frontend.json")
      });
      expect(existsSync(join(root, "reports/truth/web-budget.json"))).toBe(true);
      expect(existsSync(join(root, "reports/truth/bench-cold-start.json"))).toBe(true);
      expect(existsSync(join(root, "reports/truth/bench-hook-latency.json"))).toBe(true);
      expect(JSON.parse(readFileSync(join(root, "reports/truth/measure-all.json"), "utf8")).score).toBeNull();
      expect(JSON.parse(readFileSync(join(root, "reports/truth/measure-all.json"), "utf8")).diagnosticScore).toBe(0.5);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("binds only newly produced source reports and cannot use --stamp to freshen an import", () => {
    const root = mkdtempSync(join(tmpdir(), "serai-measure-truth-bind-"));
    try {
      const options = opts({ root, reportDir: "reports/truth", stamp: "2099-01-01T00:00:00Z", l2Path: "reports/old-l2.json" });
      const plan = buildMeasureTruthPlan(options, root, options.stamp);
      const source = { codeVersion: EVIDENCE_TEST_IDENTITY.git.head, generatedAt: EVIDENCE_TEST_NOW, error: null };
      const out = runMeasureTruth(options, {
        captureIdentity: () => EVIDENCE_TEST_IDENTITY,
        now: () => new Date(EVIDENCE_TEST_NOW),
        execFile: (_file, args) => {
          const step = plan.plan.find((item) => JSON.stringify(item.args.slice(1)) === JSON.stringify(args));
          if (step?.outputPath && !step.writesStdout) writeFileSync(step.outputPath, JSON.stringify(source));
          return JSON.stringify(source);
        },
        measureAll: () => minimalMeasureAllOutput()
      });
      const captured = JSON.parse(readFileSync(plan.reportPaths.coldStart, "utf8"));
      expect(captured.measurementEvidence.capturedAt).toBe(EVIDENCE_TEST_NOW);
      expect(captured.measurementEvidence.source).toBe("coldStart");
      expect(out.evidenceBindings.map((binding) => binding.source)).not.toContain("l2");
      expect(existsSync(join(root, "reports/old-l2.json"))).toBe(false);
      expect(measureTruthExitCode({ ...out, dryRun: true })).toBe(0);
      expect(measureTruthExitCode({ ...out, measurement: { ...minimalMeasureAllOutput(), commitReady: true } })).toBe(0);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("reports a failed producer obligation and preserves partial output without refreshing its old file", () => {
    const root = mkdtempSync(join(tmpdir(), "serai-measure-truth-failed-"));
    try {
      const options = opts({ root, reportDir: "reports/truth", noAttribution: true });
      const plan = buildMeasureTruthPlan(options, root, EVIDENCE_TEST_NOW);
      mkdirSync(plan.reportPaths.reportDir, { recursive: true });
      const oldBytes = JSON.stringify({ error: "previous failed observation" });
      writeFileSync(plan.reportPaths.coldStart, oldBytes);
      let passedFailures: MeasureAllOptions["producerEvidenceFailures"];
      const out = runMeasureTruth(options, {
        captureIdentity: () => EVIDENCE_TEST_IDENTITY,
        now: () => new Date(EVIDENCE_TEST_NOW),
        execFile: (_file, args) => {
          if (args.includes("apps/cli/scripts/bench-cold-start.mjs")) throw new Error("collector failed");
          return "{}";
        },
        measureAll: (received) => {
          passedFailures = received.producerEvidenceFailures;
          return minimalMeasureAllOutput();
        }
      });
      expect(passedFailures?.coldStart).toEqual(["Truth step cold-start failed; its obligation cannot be satisfied by an earlier report"]);
      expect(readFileSync(plan.reportPaths.coldStart, "utf8")).toBe(oldBytes);
      expect(out.evidenceBindings).toContainEqual(expect.objectContaining({ source: "coldStart", status: "unavailable" }));
      expect(out.measurement?.diagnosticScore).toBe(0.5);
      expect(out.measurement?.score).toBeNull();
      expect(measureTruthExitCode(out)).toBe(1);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
