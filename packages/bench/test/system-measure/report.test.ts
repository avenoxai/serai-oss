import { describe, expect, it } from "vitest";
import {
  compareSystemMeasurements, metric, readSystemMeasureReport, reportHealth,
  SYSTEM_MEASURE_SCHEMA, SYSTEM_MEASURE_SUITE, type SystemMeasureReport
} from "../../src/system-measure/report.js";
import { systemMeasureExitCode } from "../../src/system-measure/run.js";

function report(value = 1): SystemMeasureReport {
  return {
    schemaVersion: SYSTEM_MEASURE_SCHEMA, suiteId: SYSTEM_MEASURE_SUITE, offline: true,
    generatedAt: "2026-05-17T12:00:00.000Z", durationMs: 1,
    code: { commit: "fixture", dirty: false }, environment: { node: "v22", platform: "fixture", arch: "fixture", timingClass: "host-a" },
    configuration: { storeReceipts: 4, timingIterations: 2, warmup: 0 },
    probes: [{ id: "retrieval", fixtureDigest: "a".repeat(64), status: "PASS",
      metrics: [metric("recall", value, "ratio", "higher", 2)], evidence: {} }],
    health: "PASS", agentTaskBenefit: "UNKNOWN", gaps: []
  };
}

describe("system measurement report contract", () => {
  it("compares by stable metric identity and catches an individual regression", () => {
    const before = report();
    const after = report(0.9);
    after.probes[0]!.metrics.push(metric("new", 2, "count", "informational", 1));
    const comparison = compareSystemMeasurements(before, after);
    expect(comparison.verdict).toBe("REGRESSED");
    expect(comparison.rows).toContainEqual({ id: "retrieval/recall", before: 1, after: 0.9, delta: expect.closeTo(-0.1), verdict: "REGRESSED" });
    expect(comparison.rows.find(row => row.id === "retrieval/new")?.verdict).toBe("INCOMPARABLE");
  });
  it("records improvements and ignores report timestamps and commits", () => {
    const before = report(0.8);
    const after = report(1);
    after.generatedAt = "2027-01-01T00:00:00.000Z";
    after.code = { commit: "changed", dirty: true };
    expect(compareSystemMeasurements(before, after)).toMatchObject({ verdict: "NO_REGRESSION",
      rows: expect.arrayContaining([expect.objectContaining({ id: "retrieval/recall", verdict: "IMPROVED" })]) });
  });
  it("never compares a changed fixture as an improvement", () => {
    const before = report(0.1);
    const after = report(1);
    after.probes[0]!.fixtureDigest = "b".repeat(64);
    expect(compareSystemMeasurements(before, after)).toMatchObject({ verdict: "INCOMPARABLE" });
  });
  it.each(["samples", "unit", "direction", "tolerance"] as const)("refuses changed %s contracts", field => {
    const before = report(); const after = report();
    const item = after.probes[0]!.metrics[0]!;
    if (field === "samples") item.samples++;
    if (field === "unit") item.unit = "count";
    if (field === "direction") item.direction = "lower";
    if (field === "tolerance") item.tolerance.relative = 100;
    expect(compareSystemMeasurements(before, after).verdict).toBe("INCOMPARABLE");
  });
  it.each(["PASS", "FAIL"] as const)("flags a previously %s probe becoming unavailable without zero-filling it", status => {
    const before = report(); before.probes[0]!.status = status; before.health = reportHealth(before.probes);
    const after = structuredClone(before);
    after.probes[0]!.status = "UNAVAILABLE"; after.probes[0]!.metrics = [];
    const comparison = compareSystemMeasurements(before, after);
    expect(comparison.verdict).toBe("INCOMPARABLE");
    expect(comparison.rows.every(row => row.verdict === "INCOMPARABLE")).toBe(true);
    expect(comparison.rows.find(row => row.id === "retrieval/@status")).toMatchObject({ verdict: "INCOMPARABLE", reason: "probe unavailable", delta: null });
    expect(comparison.rows.find(row => row.id === "retrieval/recall")).toMatchObject({ before: 1, after: null, delta: null });
    expect(reportHealth(after.probes)).toBe("INCOMPLETE");
  });
  it("retains a measured regression alongside a previously failed probe becoming unavailable", () => {
    const before = report();
    before.probes.push({ ...structuredClone(before.probes[0]!), id: "retained" });
    before.probes[0]!.status = "FAIL"; before.health = reportHealth(before.probes);
    const after = structuredClone(before);
    after.probes[0]!.status = "UNAVAILABLE"; after.probes[0]!.metrics = [];
    after.probes[1]!.status = "FAIL";
    const comparison = compareSystemMeasurements(before, after);
    expect(comparison.verdict).toBe("REGRESSED");
    expect(comparison.rows.find(row => row.id === "retained/@status")).toMatchObject({ verdict: "REGRESSED", before: 1, after: 0, delta: -1 });
    expect(comparison.rows.find(row => row.id === "retained/recall")).toMatchObject({ verdict: "UNCHANGED", before: 1, after: 1, delta: 0 });
    expect(comparison.rows.filter(row => row.id.startsWith("retrieval/")).every(row => row.verdict === "INCOMPARABLE")).toBe(true);
    expect(reportHealth(after.probes)).toBe("FAIL");
  });
  it("catches a failed probe even if its numbers did not change", () => {
    const before = report(); const after = report(); after.probes[0]!.status = "FAIL";
    expect(compareSystemMeasurements(before, after).rows.find(row => row.id.endsWith("@status"))?.verdict).toBe("REGRESSED");
    expect(reportHealth(after.probes)).toBe("FAIL");
  });
  it("does not produce a green empty report", () => {
    const empty = report(); empty.probes = [];
    expect(reportHealth([])).toBe("INCOMPLETE");
    expect(compareSystemMeasurements(empty, empty).verdict).toBe("INCOMPARABLE");
    expect(() => readSystemMeasureReport(empty)).toThrow(/Invalid/);
  });
  it("uses 25% and 1 ms timing noise floors only on comparable hosts", () => {
    const before = report(); before.probes[0]!.metrics = [metric("p95", 10, "ms", "lower", 20)];
    const after = structuredClone(before); after.probes[0]!.metrics[0]!.value = 12;
    expect(compareSystemMeasurements(before, after).verdict).toBe("NO_REGRESSION");
    after.probes[0]!.metrics[0]!.value = 14;
    expect(compareSystemMeasurements(before, after).verdict).toBe("REGRESSED");
    after.environment.timingClass = "host-b";
    expect(compareSystemMeasurements(before, after).verdict).toBe("INCOMPARABLE");
    before.probes[0]!.metrics[0]!.value = 0.01;
    after.environment.timingClass = "host-a"; after.probes[0]!.metrics[0]!.value = 0.9;
    expect(compareSystemMeasurements(before, after).verdict).toBe("NO_REGRESSION");
  });
  it("allows deterministic quality comparison across machines", () => {
    const before = report(); const after = report(); after.environment.timingClass = "host-b";
    expect(compareSystemMeasurements(before, after).verdict).toBe("NO_REGRESSION");
  });
  it("rejects duplicate IDs, reserved IDs, NaN and forged unmeasured passes", () => {
    const duplicate = report(); duplicate.probes.push(structuredClone(duplicate.probes[0]!));
    expect(() => readSystemMeasureReport(duplicate)).toThrow(/Duplicate/);
    const duplicateMetric = report(); duplicateMetric.probes[0]!.metrics.push(structuredClone(duplicateMetric.probes[0]!.metrics[0]!));
    expect(() => readSystemMeasureReport(duplicateMetric)).toThrow(/Duplicate/);
    const empty = report(); empty.probes[0]!.metrics = [];
    expect(() => readSystemMeasureReport(empty)).toThrow(/no evidence/);
    const reserved = report(); reserved.probes[0]!.metrics[0]!.id = "@status";
    expect(() => readSystemMeasureReport(reserved)).toThrow(/Invalid/);
    expect(() => metric("invalid", Number.NaN, "ratio", "higher", 1)).toThrow(/non-finite/);
    expect(() => metric("invalid", 1, "ratio", "higher", 0)).toThrow(/Unmeasured/);
  });
  it("reads round-tripped JSON without replacing current observations", () => {
    expect(readSystemMeasureReport(JSON.parse(JSON.stringify(report())))).toEqual(report());
  });
  it("uses nonzero exits for regression, missing coverage and incompatible comparisons", () => {
    const result = report(); expect(systemMeasureExitCode(result)).toBe(0);
    result.health = "FAIL"; expect(systemMeasureExitCode(result)).toBe(1);
    result.health = "INCOMPLETE"; expect(systemMeasureExitCode(result)).toBe(2);
    result.health = "PASS"; result.comparison = { verdict: "REGRESSED", rows: [] }; expect(systemMeasureExitCode(result)).toBe(1);
    result.comparison = { verdict: "INCOMPARABLE", rows: [] }; expect(systemMeasureExitCode(result)).toBe(2);
  });
});
