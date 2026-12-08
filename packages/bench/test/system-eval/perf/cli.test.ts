import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runPerfCli } from "../../../src/system-eval/perf/cli.js";
import { PERF_CAPTURE_SCHEMA_VERSION, PERF_WEB_METRIC_KEY, type PerfCapture, type PerfGoal } from "../../../src/system-eval/perf/types.js";

const repoRoot = fileURLToPath(new URL("../../../../../", import.meta.url));

function goal(): PerfGoal {
  return {
    schemaVersion: "serai.perf-goal.v1",
    goalId: "cli-web-v2",
    profiles: ["truth"],
    environment: { requireExactFingerprint: false },
    decision: { requireAllQuality: true, requireAllBudgets: true, requireOnePrimaryImproves: false },
    metrics: [{ key: PERF_WEB_METRIC_KEY, role: "primary", direction: "minimize", required: true, absoluteMax: 540 }],
    quality: { absoluteFloors: [], baselineNonRegression: [], exactInvariants: [], minimumSignalCoverageRatio: 1 },
    requiredCollectors: ["local-io"],
    protectedArtifacts: []
  };
}

describe("perf CLI web evidence", () => {
  it("writes a diagnostic capture but exits invalid for a raw web metric override", () => {
    const dir = mkdtempSync(join(tmpdir(), "serai-perf-cli-web-"));
    try {
      const goalPath = join(dir, "goal.json");
      const measurementsPath = join(dir, "measurements.json");
      const outPath = join(dir, "capture.json");
      writeFileSync(goalPath, JSON.stringify(goal()));
      writeFileSync(measurementsPath, JSON.stringify({ metrics: { [PERF_WEB_METRIC_KEY]: 1 } }));

      const exit = runPerfCli([
        "capture",
        "--goal", goalPath,
        "--root", repoRoot,
        "--profile", "truth",
        "--measurements", measurementsPath,
        "--out", outPath
      ]);
      const capture = JSON.parse(readFileSync(outPath, "utf8"));
      expect(exit).toBe(2);
      expect(capture.metrics).not.toHaveProperty(PERF_WEB_METRIC_KEY);
      expect(capture.rejectedMetricOverrides).toContainEqual(expect.objectContaining({ key: PERF_WEB_METRIC_KEY }));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects spoofed capture JSON before comparison", () => {
    const dir = mkdtempSync(join(tmpdir(), "serai-perf-cli-spoof-"));
    try {
      const goalPath = join(dir, "goal.json");
      const baselinePath = join(dir, "baseline.json");
      const candidatePath = join(dir, "candidate.json");
      writeFileSync(goalPath, JSON.stringify(goal()));
      const spoofed = {
        schemaVersion: PERF_CAPTURE_SCHEMA_VERSION,
        goalId: "cli-web-v2",
        ref: "baseline",
        profile: "truth",
        capturedAt: "2026-09-12T00:00:00.000Z",
        envFingerprint: {},
        inputHashes: {},
        collectors: { "local-io": { enabled: true, status: "ok" } },
        metrics: { [PERF_WEB_METRIC_KEY]: 1 },
        quality: { floors: {}, signals: {}, invariants: {}, coverage: {} }
      };
      writeFileSync(baselinePath, JSON.stringify(spoofed));
      writeFileSync(candidatePath, JSON.stringify({ ...spoofed, ref: "candidate" }));

      expect(() => runPerfCli([
        "compare",
        "--goal", goalPath,
        "--baseline", baselinePath,
        "--candidate", candidatePath
      ])).toThrow("requires a structurally matching artifact-evidence claim");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects an outside-root web report before any unrestricted preliminary JSON read", () => {
    const dir = mkdtempSync(join(tmpdir(), "serai-perf-cli-outside-report-"));
    try {
      const goalPath = join(dir, "goal.json");
      const outsideReportPath = join(dir, "outside-web-budget.json");
      const outPath = join(dir, "capture.json");
      writeFileSync(goalPath, JSON.stringify(goal()));
      writeFileSync(outsideReportPath, "synthetic-invalid-json-that-must-not-be-parsed");
      expect(runPerfCli([
        "capture",
        "--goal", goalPath,
        "--root", repoRoot,
        "--profile", "truth",
        "--web-budget", outsideReportPath,
        "--out", outPath
      ])).toBe(2);
      const capture = JSON.parse(readFileSync(outPath, "utf8"));
      expect(capture.metrics).not.toHaveProperty(PERF_WEB_METRIC_KEY);
      expect(capture.rejectedMetricOverrides).toContainEqual(expect.objectContaining({ key: PERF_WEB_METRIC_KEY }));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("perf CLI release qualification", () => {
  let dir: string;

  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "serai-perf-cli-release-")); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  function compare(command: "compare" | "gate", candidateValue: number | undefined, flags: string[] = []) {
    // A collector metric isolates release debt from the certified web-build boundary.
    const releaseGoal: PerfGoal = {
      ...goal(),
      metrics: [{ key: "db.reads", role: "primary", direction: "minimize", required: true, absoluteMax: 540 }],
      requiredCollectors: ["database"]
    };
    const baseline: PerfCapture = {
      schemaVersion: PERF_CAPTURE_SCHEMA_VERSION,
      goalId: releaseGoal.goalId,
      ref: "baseline",
      profile: "truth",
      capturedAt: "2026-09-21T00:00:00.000Z",
      envFingerprint: { fixture: "release-cli" },
      inputHashes: {},
      collectors: { database: { enabled: true, status: "ok" } },
      metrics: { "db.reads": 600 },
      quality: { floors: {}, signals: {}, invariants: {}, coverage: {} }
    };
    const candidate: PerfCapture = {
      ...baseline, ref: "candidate", metrics: candidateValue === undefined ? {} : { "db.reads": candidateValue }
    };
    const goalPath = join(dir, "goal.json");
    const baselinePath = join(dir, "baseline.json");
    const candidatePath = join(dir, "candidate.json");
    const outPath = join(dir, "verdict.json");
    writeFileSync(goalPath, JSON.stringify(releaseGoal));
    writeFileSync(baselinePath, JSON.stringify(baseline));
    writeFileSync(candidatePath, JSON.stringify(candidate));
    const exit = runPerfCli([
      command, "--goal", goalPath, "--baseline", baselinePath, "--candidate", candidatePath, "--out", outPath, ...flags
    ]);
    const artifact = readFileSync(outPath, "utf8");
    return { exit, artifact, verdict: JSON.parse(artifact) };
  }

  it("gate exits 3 for an ACCEPT carrying absolute-ceiling debt", () => {
    const result = compare("gate", 590);
    expect(result.verdict).toMatchObject({ verdict: "ACCEPT", outcome: "IMPROVEMENT", releaseQualified: false });
    expect(result.verdict.debtViolations).toHaveLength(1);
    expect(result.exit).toBe(3);
  });

  it("ordinary compare banks progress with the identical debt verdict artifact", () => {
    const gate = compare("gate", 590);
    const progress = compare("compare", 590);
    expect(progress.exit).toBe(0);
    expect(progress.artifact).toBe(gate.artifact);
  });

  it("compare --require-release exits 3 for accepted debt", () => {
    const result = compare("compare", 590, ["--require-release"]);
    expect(result.verdict.verdict).toBe("ACCEPT");
    expect(result.verdict.releaseQualified).toBe(false);
    expect(result.exit).toBe(3);
  });

  it.each([
    [["--require-release=true"], /^use --require-release without a value$/],
    [["--require-release=false"], /^use --require-release without a value$/],
    [["--require-release", "true"], /^--require-release takes no value$/],
    [["--require-release", "false"], /^--require-release takes no value$/],
    [["--require-release", "true", "--require-release"], /^--require-release takes no value$/],
    [["--goal=ignored.json"], /^use --goal <value>$/]
  ])("rejects malformed release invocation %j even with accepted debt", (flags, message) => {
    expect(() => compare("compare", 590, flags as string[])).toThrow(message as RegExp);
  });

  it("ordinary compare preserves REJECT and INVALID exits without release flags", () => {
    const rejected = compare("compare", 610);
    expect(rejected.verdict.verdict).toBe("REJECT");
    expect(rejected.exit).toBe(1);
    const invalid = compare("compare", undefined);
    expect(invalid.verdict.verdict).toBe("INVALID");
    expect(invalid.exit).toBe(2);
  });

  it.each(["gate", "compare"] as const)("%s clears release debt once the ceiling is met", (command) => {
    const result = compare(command, 530, ["--require-release"]);
    expect(result.verdict).toMatchObject({ verdict: "ACCEPT", releaseQualified: true, debtViolations: [] });
    expect(result.exit).toBe(0);
  });

  it.each(["gate", "compare"] as const)("%s preserves REJECT and INVALID exits in release mode", (command) => {
    const rejected = compare(command, 610, ["--require-release"]);
    expect(rejected.verdict.verdict).toBe("REJECT");
    expect(rejected.exit).toBe(1);
    const invalid = compare(command, undefined, ["--require-release"]);
    expect(invalid.verdict.verdict).toBe("INVALID");
    expect(invalid.exit).toBe(2);
  });
});
