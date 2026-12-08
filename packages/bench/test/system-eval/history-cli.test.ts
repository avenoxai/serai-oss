import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runSystemEvalHistoryCli } from "../../src/system-eval/history-cli.js";
import { createSystemEvalInterpretation, type MeasurementInterpretationContext } from "../../src/system-eval/history-contract.js";
import { computeSystemEval, type SystemEvalMeasurement } from "../../src/system-eval/score.js";

const roots: string[] = [];
const context: MeasurementInterpretationContext = {
  workloadDigest: "a".repeat(64), environmentDigest: "b".repeat(64), codeIdentityDigest: "c".repeat(64),
  sourceContracts: { micro: "token-micro-frozen-tasks.v1" }
};
const before = { token_micro_mean: 2680.1, token_micro_median: 2861.3, token_micro_survived: true };
const after = { token_micro_mean: 2630.7, token_micro_median: 2817.6, token_micro_survived: true };

function root(): string {
  const directory = mkdtempSync(join(tmpdir(), "serai-history-cli-"));
  roots.push(directory);
  return directory;
}

function artifact(directory: string, filename: string, measurement: SystemEvalMeasurement, input = context): string {
  const path = join(directory, filename);
  writeFileSync(path, JSON.stringify({ measurement, interpretation: createSystemEvalInterpretation(measurement, input) }), "utf8");
  return path;
}

afterEach(() => { for (const directory of roots.splice(0)) rmSync(directory, { recursive: true, force: true }); });

describe("read-only SystemEval history CLI", () => {
  it("replays the exact frozen score without rounded output or a release claim", () => {
    const directory = root();
    const file = artifact(directory, "before.json", before);
    const bytes = readFileSync(file, "utf8");
    const result = runSystemEvalHistoryCli(["replay", "--report", "before.json", "--root", directory]);
    expect(result.exitCode).toBe(0);
    expect(result.output.status).toBe("REPLAYED");
    expect(result.output.certifiesRelease).toBe(false);
    expect(result.output.report?.replay.evaluation).toEqual(computeSystemEval(before));
    expect(result.output.report?.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(readFileSync(file, "utf8")).toBe(bytes);
    expect(readdirSync(directory)).toEqual(["before.json"]);
  });

  it("compares candidate observations under an unchanged workload and reward", () => {
    const directory = root();
    artifact(directory, "before.json", before);
    artifact(directory, "after.json", after, { ...context, codeIdentityDigest: "d".repeat(64) });
    const result = runSystemEvalHistoryCli(["--root", directory, "compare", "--before", "before.json", "--after", "after.json"]);
    expect(result.exitCode).toBe(0);
    expect(result.output.status).toBe("COMPARABLE");
    expect(result.output.scoreDelta).toBe(computeSystemEval(after).score - computeSystemEval(before).score);
    expect(result.output.before?.replay.evaluation?.score).toBe(computeSystemEval(before).score);
    expect(result.output.after?.replay.evaluation?.score).toBe(computeSystemEval(after).score);
    expect(result.output.certifiesRelease).toBe(false);
    expect(existsSync(join(directory, ".bench"))).toBe(false);
  });

  it("reports workload and estimator changes as a break without manufacturing a new baseline", () => {
    const directory = root();
    artifact(directory, "before.json", before);
    artifact(directory, "after.json", after, { ...context, workloadDigest: "e".repeat(64), sourceContracts: { micro: "new-estimator.v2" } });
    const result = runSystemEvalHistoryCli(["compare", "--before", "before.json", "--after", "after.json"], directory);
    expect(result.exitCode).toBe(2);
    expect(result.output.status).toBe("BREAK");
    expect(result.output.reasons).toEqual(["WORKLOAD_CHANGED", "SOURCE_CONTRACTS_CHANGED"]);
    expect(result.output.scoreDelta).toBeNull();
  });

  it("retains a failed floor when a stored summary claims success", () => {
    const directory = root();
    const bad = { ...after, token_micro_survived: false };
    const file = artifact(directory, "bad.json", bad);
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    writeFileSync(file, JSON.stringify({ ...parsed, commitReady: true, score: 100 }), "utf8");
    const result = runSystemEvalHistoryCli(["replay", "--report", "bad.json"], directory);
    expect(result.output.report?.replay.evaluation?.commitReady).toBe(false);
    expect(result.output.report?.replay.evaluation?.floorViolations).toContain("token_micro_survived");
  });

  it("returns explicit legacy and unknown results for old artifacts", () => {
    const directory = root();
    writeFileSync(join(directory, "legacy.json"), JSON.stringify({ score: 0.25, axes: [] }), "utf8");
    artifact(directory, "new.json", after);
    const replay = runSystemEvalHistoryCli(["replay", "--report", "legacy.json"], directory);
    expect(replay.exitCode).toBe(2);
    expect(replay.output.status).toBe("LEGACY");
    const compared = runSystemEvalHistoryCli(["compare", "--before", "legacy.json", "--after", "new.json"], directory);
    expect(compared.output.status).toBe("UNKNOWN");
    expect(compared.output.scoreDelta).toBeNull();
    expect(compared.output.reasons).toContain("BEFORE_SYSTEM_EVAL_INTERPRETATION_MISSING");
  });

  it("cannot claim improvement by dropping the least flattering observation", () => {
    const directory = root();
    artifact(directory, "full.json", { ...before, latency_micro_p50: 150 });
    artifact(directory, "subset.json", after);
    const result = runSystemEvalHistoryCli(["compare", "--before", "full.json", "--after", "subset.json"], directory);
    expect(result.output.status).toBe("BREAK");
    expect(result.output.reasons).toContain("MEASUREMENT_COVERAGE_CHANGED");
    expect(result.output.scoreDelta).toBeNull();
  });

  it("refuses modified observations under a retained interpretation", () => {
    const directory = root();
    const file = artifact(directory, "changed.json", before);
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    writeFileSync(file, JSON.stringify({ ...parsed, measurement: after }), "utf8");
    const result = runSystemEvalHistoryCli(["replay", "--report", "changed.json"], directory);
    expect(result.exitCode).toBe(1);
    expect(result.output.status).toBe("INVALID");
    expect(result.output.report?.replay.evaluation).toBeNull();
  });

  it("uses the bounded contained reader for outside paths, symlinks and malformed files", () => {
    const directory = root();
    const outside = artifact(root(), "outside.json", before);
    symlinkSync(outside, join(directory, "redirect.json"));
    writeFileSync(join(directory, "broken.json"), "{invalid", "utf8");
    for (const report of [outside, "redirect.json", "broken.json", "missing.json"]) {
      const result = runSystemEvalHistoryCli(["replay", "--report", report], directory);
      expect(result.exitCode).toBe(1);
      expect(result.output).toMatchObject({ status: "INVALID", reasons: ["HISTORY_REPORT_UNREADABLE"], certifiesRelease: false });
    }
  });

  it.each([
    [], ["replay"], ["compare", "--before", "one.json"], ["replay", "--report", "one.json", "--before", "two.json"],
    ["replay", "--report", "one.json", "--unknown", "value"], ["replay", "--report", "one.json", "--report", "two.json"]
  ])("rejects incomplete or ambiguous arguments %j", (...argv) => {
    const result = runSystemEvalHistoryCli(argv, root());
    expect(result.exitCode).toBe(1);
    expect(result.output.status).toBe("INVALID");
  });
});
