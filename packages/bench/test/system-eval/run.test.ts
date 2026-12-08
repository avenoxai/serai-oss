import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { runSystemEval } from "../../src/system-eval/run.js";
import { runMeasureAll } from "../../src/system-eval/measure-all.js";
import { EVIDENCE_TEST_IDENTITY, EVIDENCE_TEST_NOW } from "./admission-fixtures.js";
import { runSystemEvalHistoryCli } from "../../src/system-eval/history-cli.js";
import { compareSystemEvalInterpretations } from "../../src/system-eval/history-contract.js";

describe("steering history implementation meaning", () => {
  it.each([
    ["packages/bench/src/system-eval/score.ts", "spec.rho * weightedProgress", "2 * spec.rho * weightedProgress", "BREAK"],
    ["packages/bench/src/system-eval/spec.ts", "export const SYSTEM_EVAL_SPEC", "// Changed reward construction.\nexport const SYSTEM_EVAL_SPEC", "BREAK"],
    ["packages/core/src/context/frame.ts", "", "// Candidate runtime changed.\n", "COMPARABLE"]
  ])("compares real steering artifacts after changing %s", (file, from, to, expectedStatus) => {
    const repository = fileURLToPath(new URL("../../../../", import.meta.url));
    const root = realpathSync(mkdtempSync(join(tmpdir(), "serai-steering-history-")));
    try {
      // Execute the copied scorer, not a mocked recipe or hand-authored identity.
      for (const relative of ["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", "tsconfig.base.json",
        "packages/bench/src", "packages/bench/package.json", "packages/bench/tsconfig.json",
        "packages/core/src", "packages/core/dist", "packages/core/package.json", "packages/core/tsconfig.json"]) {
        mkdirSync(dirname(join(root, relative)), { recursive: true });
        cpSync(join(repository, relative), join(root, relative), { recursive: true });
      }
      symlinkSync(join(repository, "node_modules"), join(root, "node_modules"), "dir");
      symlinkSync(join(repository, "packages/core/node_modules"), join(root, "packages/core/node_modules"), "dir");
      mkdirSync(join(root, "packages/bench/node_modules/@serai"), { recursive: true });
      symlinkSync(join(root, "packages/core"), join(root, "packages/bench/node_modules/@serai/core"), "dir");
      execFileSync("git", ["init", "--quiet"], { cwd: root });
      execFileSync("git", ["-c", "user.name=Bench Fixture", "-c", "user.email=bench@example.invalid",
        "-c", "core.hooksPath=/dev/null", "commit", "--quiet", "--allow-empty", "-m", "fixture"], { cwd: root });
      const probe = () => JSON.parse(execFileSync(process.execPath, [
        join(repository, "node_modules/tsx/dist/cli.mjs"), join(root, "packages/bench/src/system-eval/run.ts")
      ], { cwd: root, encoding: "utf8", timeout: 20_000 })) as {
        diagnosticScore: number;
        interpretation: ReturnType<typeof runSystemEval>["interpretation"];
      };
      const before = probe();
      const sourcePath = join(root, file);
      const source = readFileSync(sourcePath, "utf8");
      expect(source).toContain(from);
      writeFileSync(sourcePath, source.replace(from, to));
      const after = probe();
      expect(before.interpretation.context.workloadDigest).toMatch(/^[a-f0-9]{64}$/);
      expect(after.interpretation.context.codeIdentityDigest).toMatch(/^[a-f0-9]{64}$/);
      expect(after.interpretation.context.codeIdentityDigest).not.toBe(before.interpretation.context.codeIdentityDigest);
      if (file.endsWith("score.ts")) expect(after.diagnosticScore).toBeGreaterThan(before.diagnosticScore);
      const comparison = compareSystemEvalInterpretations(before.interpretation, after.interpretation);
      expect(comparison.status).toBe(expectedStatus);
      if (expectedStatus === "BREAK") expect(comparison.reasons).toContain("WORKLOAD_CHANGED");
      else expect(comparison.reasons).toEqual([]);
      writeFileSync(join(root, "before.json"), JSON.stringify(before));
      writeFileSync(join(root, "after.json"), JSON.stringify(after));
      const history = runSystemEvalHistoryCli(["compare", "--before", "before.json", "--after", "after.json"], root);
      expect(history.output.status).toBe(expectedStatus);
      expect(history.exitCode).toBe(expectedStatus === "BREAK" ? 2 : 0);
      expect(history.output.scoreDelta).toBe(expectedStatus === "BREAK" ? null : 0);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

describe("runSystemEval legacy flat measurements", () => {
  it.each(["missing", "malformed"])("preserves partial steering when a supplied source file is %s", (kind) => {
    const root = mkdtempSync(join(tmpdir(), "serai-system-eval-unavailable-"));
    try {
      const coldStartPath = join(root, "cold-start.json");
      if (kind === "malformed") writeFileSync(coldStartPath, "{ broken JSON");
      const out = runMeasureAll({
        root, coldStartPath, latency: false, live: false, pretty: false, noAttribution: true,
        measurementsPath: join(root, "missing-override.json")
      }, {
        captureIdentity: () => EVIDENCE_TEST_IDENTITY,
        git: () => ({ head: EVIDENCE_TEST_IDENTITY.git.head, dirty: false }),
        executionRootMatches: () => true,
        now: () => new Date(EVIDENCE_TEST_NOW),
        token: () => ({ meanTokens: 3500, medianTokens: 3400, allSurvived: true }),
        perf: () => ({ metrics: {}, metricProvenance: {}, quality: {}, collectors: {}, artifactPaths: [] })
      });
      expect(out.measurement.token_micro_mean).toBe(3500);
      expect(Number.isFinite(out.diagnosticScore)).toBe(true);
      expect(out.score).toBeNull();
      expect(out.commitReady).toBe(false);
      expect(out.inputReadFailures?.coldStart).toContain(kind === "malformed" ? "malformed JSON" : "unavailable");
      expect(out.inputCoverageWarnings).toContainEqual(expect.objectContaining({ source: "measurements", reason: expect.stringContaining("unavailable") }));
      expect(out.admission.obligations.find((item) => item.source === "coldStart")?.status).not.toBe("satisfied");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("preserves actual micro observations and labels flat inputs as noncertifying steering", () => {
    const root = mkdtempSync(join(tmpdir(), "serai-system-eval-steering-"));
    try {
      const measurementsPath = join(root, "measurements.json");
      writeFileSync(measurementsPath, JSON.stringify({ token_micro_mean: 0, token_micro_median: 0, token_micro_survived: false }));
      const out = runSystemEval({ latency: false, measurementsPath, pretty: false });
      expect(out.measurement.token_micro_mean).toBe(out.token.meanTokens);
      expect(out.measurement.token_micro_median).toBe(out.token.medianTokens);
      expect(out.measurement.token_micro_survived).toBe(out.token.allSurvived);
      expect(out.inputConflicts).toEqual(expect.arrayContaining(["token_micro_mean", "token_micro_median", "token_micro_survived"]));
      expect(out.certification).toMatchObject({ mode: "steering", commitReady: false, releaseEligible: false });
      expect(out.interpretation.rewardVersion).toBe(out.eval.version);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("does not accept official frontend vitals from raw flat measurements", () => {
    const root = mkdtempSync(join(tmpdir(), "serai-system-eval-run-"));
    try {
      const measurementsPath = join(root, "measurements.json");
      writeFileSync(
        measurementsPath,
        `${JSON.stringify({
          l2_u: -11,
          web_lcp_p50: 42,
          web_ttfb_p50: 8
        })}\n`,
        "utf8"
      );

      const out = runSystemEval({ latency: false, measurementsPath, pretty: false });

      expect(out.measurement.l2_u).toBe(-11);
      expect(out.measurement).not.toHaveProperty("web_lcp_p50");
      expect(out.measurement).not.toHaveProperty("web_ttfb_p50");
      expect(out.eval.missingAxes).toEqual(expect.arrayContaining(["web_lcp_p50", "web_ttfb_p50"]));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
