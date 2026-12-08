import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, mkdtempSync, rmSync, symlinkSync, readdirSync, lstatSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { analyzeL2OutcomeReport } from "../src/l2/outcome-analysis.js";
import { parseL2OutcomeSource, type L2OutcomeSource } from "../src/l2/outcome-input.js";
import { renderL2OutcomeAnalysisMarkdown } from "../src/l2/outcome-markdown.js";
import { runL2OutcomeAnalysisCli } from "../src/l2/outcome-analysis-cli.js";
import { computeL2ArmContrast } from "../src/l2/stats.js";
import { evaluateL2ReleaseEvidence, resolveCacheAttribution } from "../src/l2/report.js";
import { L2_U_WEIGHTS, L2_PROMOTION_RULE, type L2CellOutcome } from "../src/l2/types.js";

const fixturePath = fileURLToPath(new URL("./fixtures/l2-outcome-selection-bias.json", import.meta.url));
const fixture = (): L2OutcomeSource => JSON.parse(readFileSync(fixturePath, "utf8")) as L2OutcomeSource;
const fast = { resamples: 100 };

function completeTradeoff(): L2OutcomeSource {
  const report = fixture();
  report.reps = 4;
  report.cells = report.coverage.tasks.flatMap((task) => report.arms.flatMap((arm) => Array.from({ length: 4 }, (_, rep): L2CellOutcome => {
    const treatment = arm === "hub-incumbent";
    const success = rep < (treatment ? 3 : 2);
    return {
      cellId: `${task.taskId}:${arm}:r${rep}`, taskId: task.taskId, family: task.family, stratum: task.stratum,
      arm, rep, outcome: success ? "success" : "failure", success, groundTruthReadObserved: null,
      durationMs: treatment ? 3000 : 1000, retried: false, evidence: ["synthetic fixture"],
      ktokInjectedUncached: treatment ? 1 : 0, ktokInjectedCached: 0,
      agentUsage: { source: "claude-stream-json", costUsd: treatment ? 0.12 : 0.02 },
      promptDelivery: { renderer: treatment ? "runner-capsule" : "none", injectedChars: treatment ? 4000 : 0, injectedTokens: treatment ? 1000 : 0, promptChars: 8000, promptTokens: 2000 }
    };
  })));
  return report;
}

describe("offline L2 outcome analysis integration", () => {
  it("proves a positive complete-case headline is not a positive planned-population claim", () => {
    const result = analyzeL2OutcomeReport(fixture(), fast);
    const contrast = result.contrasts[0]!;
    expect(contrast.headline?.deltaSuccessPp).toBeCloseTo(100 / 3);
    expect(contrast.headline?.deltaSuccessPpCi90[0]).toBeGreaterThan(0);
    expect(contrast.attrition.success.identificationBoundsPp[0]).toBeCloseTo(-100 / 3);
    expect(contrast.attrition.success.identificationBoundsPp[1]).toBeCloseTo(100 / 3);
    expect(contrast.attrition.success.operationalDeltaSuccessPp).toBeCloseTo(-100 / 3);
    expect(contrast.headline?.u).toBeNull();
    expect(contrast.attrition.tokenCensoring.plannedFrozenWeightUtility.lowerUnbounded).toBe(true);
    expect(contrast.economics.cohort.planComplete).toBe(false);
    expect(contrast.economics.sensitivity.uncertainty).toBe("not-established");
    expect(contrast.cautions.join(" ")).toContain("not positive under every supported completion");
    expect(contrast.generalization.strata.provenance.find((row) => row.value === "real-trace")?.evidence).toBe("no-evidence");
    expect(contrast.generalization.realWorldGeneralization).toBe("not-established");
  });

  it("shows valuation dependence and break-even from observed dollars on identical complete cohorts", () => {
    const result = analyzeL2OutcomeReport(completeTradeoff(), {
      resamples: 2000,
      valuations: [
        { id: "cheap-success", successValueUsd: 0.1, latencyValueUsdPerSecond: 0, contextValueUsdPerKtok: 0 },
        { id: "valuable-success", successValueUsd: 10, latencyValueUsdPerSecond: 0, contextValueUsdPerKtok: 0 }
      ]
    }).contrasts[0]!;
    expect(result.headline?.u).toBe(24);
    expect(result.economics.cohort.planComplete).toBe(true);
    expect(result.economics.pareto.point).toBe("tradeoff");
    expect(result.economics.valuations[0]?.netValueUsdPerTask).toBeCloseTo(-0.075);
    expect(result.economics.valuations[1]?.netValueUsdPerTask).toBeCloseTo(2.4);
    expect(result.economics.valuations[0]?.breakEven.thresholdUsdPerSuccess).toBeCloseTo(0.4);
    expect(result.economics.sensitivity.point).toBe("valuation-dependent-or-tied");
    expect(result.economics.valuations[0]?.conclusion).toBe("negative");
    expect(result.economics.valuations[1]?.conclusion).toBe("positive");
  });

  it("does not mutate cells, existing U, frozen weights, or promotion/certification inputs", () => {
    const report = completeTradeoff();
    const before = JSON.stringify(report);
    const releaseBefore = evaluateL2ReleaseEvidence(report);
    const constants = JSON.stringify({ L2_U_WEIGHTS, L2_PROMOTION_RULE });
    const direct = computeL2ArmContrast(report.cells, ["hub-incumbent", "hub-off"], { seed: report.seed, resamples: 100 });
    const analysis = analyzeL2OutcomeReport(report, fast);
    expect(analysis.contrasts[0]?.headline).toEqual({ ...direct, cacheAttribution: resolveCacheAttribution(report.cells) });
    expect(JSON.stringify(report)).toBe(before);
    expect(evaluateL2ReleaseEvidence(report)).toEqual(releaseBefore);
    expect(JSON.stringify({ L2_U_WEIGHTS, L2_PROMOTION_RULE })).toBe(constants);
    expect(analysis.settings.changesUOrPromotion).toBe(false);
    expect(analyzeL2OutcomeReport(report, fast)).toEqual(analysis);
  });

  it("ignores forged cached headlines and coverage counters", () => {
    const report = fixture();
    const expected = analyzeL2OutcomeReport(report, fast);
    const forged = { ...report, hubLift: { deltaSuccessPp: 100, u: 100 }, promotion: { eligible: true }, releaseEvidenceReasons: [] };
    forged.coverage.groups.byProvenance["real-trace"] = 10000;
    expect(analyzeL2OutcomeReport(forged, fast).contrasts).toEqual(expected.contrasts);
  });

  it("keeps entirely absent tasks and zero scored pairs in the planned population", () => {
    const report = fixture();
    report.cells = [];
    const contrast = analyzeL2OutcomeReport(report, fast).contrasts[0]!;
    expect(contrast.headline).toBeNull();
    expect(contrast.generalization.pooled.evidence).toBe("no-evidence");
    expect(contrast.attrition.perArm.map((arm) => arm.absentCells.length)).toEqual([24, 24]);
    expect(contrast.attrition.success.identificationBoundsPp).toEqual([-100, 100]);
    expect(contrast.economics.pareto.point).toBe("unavailable");
  });

  it("does not backfill an unavailable dollar price from observed tokens", () => {
    const report = completeTradeoff();
    for (const cell of report.cells) cell.agentUsage = { source: "codex-jsonl", inputTokens: 1000, outputTokens: 200 };
    const contrast = analyzeL2OutcomeReport(report, fast).contrasts[0]!;
    expect(contrast.headline?.u).toBe(24);
    expect(contrast.economics.metrics.observedCostUsd.delta).toBeNull();
    expect(contrast.economics.metrics.agentDurationSeconds.delta).toBe(2);
    expect(contrast.economics.pareto.point).toBe("unavailable");
    expect(contrast.economics.valuations.every((row) => row.netValueUsdPerTask === null)).toBe(true);
  });

  it("records a token cap assumption without replacing unknown headline U", () => {
    const report = analyzeL2OutcomeReport(fixture(), { ...fast, tokenCaps: { uncachedKtok: 5, cachedKtok: 1, reason: "illustrative sensitivity only" } });
    expect(report.contrasts[0]?.headline?.u).toBeNull();
    expect(report.contrasts[0]?.attrition.tokenCensoring.support).toBe("operator-capped");
    expect(report.contrasts[0]?.attrition.tokenCensoring.plannedFrozenWeightUtility.lowerUnbounded).toBe(false);
  });

  it("preserves the producer's cache-attribution honesty without changing U", () => {
    const report = completeTradeoff();
    for (const cell of report.cells) cell.ktokInjectedCached = cell.arm === "hub-incumbent" ? 1 : 0;
    const legacy = analyzeL2OutcomeReport(report, fast).contrasts[0]!;
    expect(legacy.headline?.cacheAttribution).toBe("repetition-proxy");
    report.cells[0]!.cacheAttribution = "provider-observed";
    const mixed = analyzeL2OutcomeReport(report, fast).contrasts[0]!;
    expect(mixed.headline?.cacheAttribution).toBe("unknown");
    expect(mixed.headline?.u).toBe(legacy.headline?.u);
    for (const cell of report.cells) cell.cacheAttribution = "provider-observed";
    expect(analyzeL2OutcomeReport(report, fast).contrasts[0]?.headline?.cacheAttribution).toBe("provider-observed");
  });

  it.each([
    { protocol: [], cohort: { runStatus: "completed" } },
    { protocol: "single-fold", cohort: { runStatus: 123 } },
    { protocol: "single-fold", cohort: [] }
  ])("refuses malformed projected source metadata %j", (evidenceProfile) => {
    expect(() => analyzeL2OutcomeReport({ ...fixture(), evidenceProfile }, fast)).toThrow();
  });

  it("refuses a malformed declared battery digest", () => {
    expect(() => analyzeL2OutcomeReport({ ...fixture(), batteryDigest: "not-a-sha256" }, fast)).toThrow(/batteryDigest/);
  });

  it("retains unknown labels beside known task surfaces without claiming a client ran", () => {
    const report = fixture();
    (report.coverage.tasks[0] as unknown as { surface: string[] }).surface = ["codex", "future-client"];
    const analysis = analyzeL2OutcomeReport(report, fast);
    expect(analysis.contrasts[0]?.generalization.strata.surface.find((row) => row.value === "unknown")?.taskCount).toBe(1);
    expect(analysis.source.adapter).toBe("fake-no-agent-executed");
    expect(analysis.contrasts[0]?.generalization.realWorldGeneralization).toBe("not-established");
  });

  it.each([
    ["foreign statistics", (report: L2OutcomeSource) => { report.statsVersion = "foreign"; }],
    ["duplicate coverage task", (report: L2OutcomeSource) => { report.coverage.tasks[1] = report.coverage.tasks[0]!; }],
    ["duplicate coordinate", (report: L2OutcomeSource) => { report.cells[1] = { ...report.cells[0]!, cellId: "different-id" }; }],
    ["undeclared task", (report: L2OutcomeSource) => { report.cells[0]!.taskId = "foreign"; }],
    ["wrong family", (report: L2OutcomeSource) => { report.cells[0]!.family = "synthesis"; }],
    ["fractional replicate", (report: L2OutcomeSource) => { report.cells[0]!.rep = 0.5; }],
    ["out of plan replicate", (report: L2OutcomeSource) => { report.cells[0]!.rep = report.reps; }],
    ["success contradiction", (report: L2OutcomeSource) => { report.cells[0]!.success = true; }],
    ["negative usage", (report: L2OutcomeSource) => { report.cells[0]!.agentUsage!.costUsd = -1; }],
    ["nonfinite tokens", (report: L2OutcomeSource) => { report.cells[0]!.ktokInjectedCached = Number.NaN; }],
    ["mixed battery labels", (report: L2OutcomeSource) => { report.coverage.tasks[0]!.batteryVersion = "different"; }]
  ])("rejects %s before inference", (_name, corrupt) => {
    const report = fixture();
    corrupt(report);
    expect(() => analyzeL2OutcomeReport(report, fast)).toThrow();
  });

  it("refuses missing plan metadata instead of inventing denominators or task provenance", () => {
    const report = fixture();
    expect(() => parseL2OutcomeSource({ ...report, coverage: undefined })).toThrow(/coverage/);
    expect(() => parseL2OutcomeSource({ ...report, reps: undefined })).toThrow(/reps/);
    expect(() => analyzeL2OutcomeReport(report, { contrasts: [["hub-candidate", "hub-off"]] })).toThrow(/declared/);
  });

  it("renders missing-data warnings, empty provenance, observed economics, and limitations together", () => {
    const markdown = renderL2OutcomeAnalysisMarkdown(analyzeL2OutcomeReport(fixture(), fast));
    for (const expected of ["33.333", "-33.333", "real-trace", "no evidence", "not a confidence interval", "−∞", "illustrative", "not held-out validation", "not observed cross-adapter", "Frozen U"]) expect(markdown).toContain(expected);
    expect(markdown).not.toContain("Synthetic fixture only. No agent or provider was executed.");
  });
});

describe("offline L2 analysis CLI", () => {
  it("has file-free help and refuses unknown or incomplete options", () => {
    const output: string[] = [];
    expect(runL2OutcomeAnalysisCli(["--help"], (value) => output.push(value))).toBe(0);
    expect(output.join(" ")).toContain("No experiment, store");
    expect(() => runL2OutcomeAnalysisCli(["--input"])).toThrow(/Missing value/);
    expect(() => runL2OutcomeAnalysisCli(["--live-l2"])).toThrow(/Unknown option/);
    expect(() => runL2OutcomeAnalysisCli(["--input", fixturePath, "--token-caps", "1,1"])).toThrow(/supplied together/);
  });

  it("executes the real offline entrypoint, binds exact input bytes, and never overwrites source or output", () => {
    const dir = mkdtempSync(join(tmpdir(), "serai-l2-outcome-cli-"));
    try {
      const input = join(dir, "source.json");
      const output = join(dir, "analysis.json");
      const bytes = readFileSync(fixturePath);
      writeFileSync(input, bytes);
      const cli = fileURLToPath(new URL("../src/l2/outcome-analysis-cli.ts", import.meta.url));
      execFileSync(process.execPath, ["--import", "tsx", cli, "--input", input, "--format", "json", "--resamples", "100", "--output", output], { encoding: "utf8" });
      const actual = JSON.parse(readFileSync(output, "utf8"));
      expect(actual.role).toBe("diagnostic-only");
      expect(actual.source.inputFileSha256).toBe(createHash("sha256").update(bytes).digest("hex"));
      expect(actual.contrasts[0].headline.deltaSuccessPp).toBeCloseTo(100 / 3);
      expect(readFileSync(input).equals(bytes)).toBe(true);
      expect(() => runL2OutcomeAnalysisCli(["--input", input, "--output", input], () => {})).toThrow(/source report/);
      expect(() => runL2OutcomeAnalysisCli(["--input", input, "--resamples", "100", "--output", output], () => {})).toThrow(/EEXIST/);
      expect(readdirSync(dir).sort()).toEqual(["analysis.json", "source.json"]);
      const dangling = join(dir, "dangling.json");
      symlinkSync(join(dir, "missing-target"), dangling);
      expect(() => runL2OutcomeAnalysisCli(["--input", input, "--resamples", "100", "--output", dangling], () => {})).toThrow(/EEXIST/);
      expect(lstatSync(dangling).isSymbolicLink()).toBe(true);
      expect(readdirSync(dir).sort()).toEqual(["analysis.json", "dangling.json", "source.json"]);
      const rootOutput = join(dir, "from-root.json");
      execFileSync("pnpm", ["bench:l2:analyze", "--input", "packages/bench/test/fixtures/l2-outcome-selection-bias.json", "--format", "json", "--resamples", "100", "--output", rootOutput], {
        cwd: fileURLToPath(new URL("../../../", import.meta.url)), encoding: "utf8"
      });
      expect(JSON.parse(readFileSync(rootOutput, "utf8")).source.inputFileSha256).toBe(actual.source.inputFileSha256);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
