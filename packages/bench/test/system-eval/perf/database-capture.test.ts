import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPerfCapture, parsePerfCapture } from "../../../src/system-eval/perf/capture.js";
import { runPerfCli } from "../../../src/system-eval/perf/cli.js";
import { collectExecutedDatabaseMetricsSync } from "../../../src/system-eval/perf/collectors/database-execution-sync.js";
import type { PerfCapture, PerfGoal } from "../../../src/system-eval/perf/types.js";

const root = fileURLToPath(new URL("../../../../..", import.meta.url));
const goal: PerfGoal = {
  schemaVersion: "serai.perf-goal.v1", goalId: "database-fixture-test", profiles: ["fast"],
  environment: { requireExactFingerprint: false },
  decision: { requireAllQuality: true, requireAllBudgets: true, requireOnePrimaryImproves: false },
  metrics: [{ key: "web.agents_overview.query_count", surface: "web", collector: "database", role: "primary", direction: "minimize" }],
  quality: { absoluteFloors: [], baselineNonRegression: [], exactInvariants: [], minimumSignalCoverageRatio: 1 },
  requiredCollectors: ["database"], protectedArtifacts: []
};
const queryKey = "database.execution.actor-index.query_count";

describe("SystemEval opt-in executed database capture", () => {
  let directory: string;
  let capture: PerfCapture;
  beforeAll(() => {
    directory = mkdtempSync(join(tmpdir(), "serai-database-capture-"));
    const goalPath = join(directory, "goal.json");
    const measurements = join(directory, "raw.json");
    const output = join(directory, "capture.json");
    writeFileSync(goalPath, JSON.stringify(goal));
    writeFileSync(measurements, JSON.stringify({
      metrics: { [queryKey]: 0 }, metricProvenance: { [queryKey]: "measured" },
      collectors: { "database-execution": { enabled: true, status: "ok", provenance: "measured", reason: "raw override" } }
    }));
    expect(runPerfCli(["capture", "--goal", goalPath, "--root", root, "--database-fixture",
      "--measurements", measurements, "--out", output])).toBe(0);
    capture = parsePerfCapture(JSON.parse(readFileSync(output, "utf8")));
  }, 75_000);
  afterAll(() => { if (directory) rmSync(directory, { recursive: true, force: true }); });

  it("executes the real worker from the CLI and preserves separate structural and measured evidence", () => {
    expect(capture.collectors.database).toMatchObject({ status: "ok", provenance: "structural" });
    expect(capture.collectors["database-execution"]).toMatchObject({ status: "ok", provenance: "measured" });
    expect(capture.collectors["database-execution"]!.reason).not.toBe("raw override");
    expect(capture.databaseExecution!.paths.every(path => path.status === "PASS")).toBe(true);
    expect(capture.metrics[queryKey]).toBe(1);
    expect(capture.metricProvenance![queryKey]).toBe("measured");
    expect(capture.rejectedMetricOverrides).toContainEqual({ key: queryKey,
      reason: "raw database metric override cannot substitute for executed fixture work" });
  });

  it("keeps execution absent by default and cannot inject measured database values from a raw file", () => {
    const structural = createPerfCapture({ goal, ref: "default", profile: "fast", root,
      metrics: { [queryKey]: 0 }, metricProvenance: { [queryKey]: "measured" } });
    expect(structural.databaseExecution).toBeUndefined();
    expect(structural.metrics).not.toHaveProperty(queryKey);
    expect(structural.collectors.database).toMatchObject({ provenance: "structural" });
    expect(parsePerfCapture(structural)).toEqual(structural);
  });

  it("rejects serialized scalar changes, omitted execution evidence, and false output projections", () => {
    const scalar = structuredClone(capture);
    scalar.metrics[queryKey] = 0;
    expect(() => parsePerfCapture(scalar)).toThrow("DATABASE_METRIC_MISMATCH");
    const missing = structuredClone(capture);
    delete missing.databaseExecution;
    expect(() => parsePerfCapture(missing)).toThrow("require executed database evidence");
    const projection = structuredClone(capture);
    projection.databaseExecution!.paths[1]!.projection!.receipts!.rows = [];
    expect(() => parsePerfCapture(projection)).toThrow("DATABASE_PROJECTION_MISMATCH");
  });

  it("fails unavailable execution closed without a zero measurement and rejects values on the opt-in flag", () => {
    const unavailable = collectExecutedDatabaseMetricsSync(join(directory, "missing-checkout"));
    expect(unavailable.evidence).toMatchObject({ enabled: true, status: "skipped" });
    expect(unavailable.metrics).toEqual({});
    expect(unavailable.execution.paths.every(path => path.status === "UNAVAILABLE")).toBe(true);
    expect(() => runPerfCli(["capture", "--database-fixture=true"])).toThrow("without a value");
    expect(() => runPerfCli(["capture", "--database-fixture", "false"])).toThrow("takes no value");
  });
});
