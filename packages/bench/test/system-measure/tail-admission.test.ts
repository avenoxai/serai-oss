import { describe, expect, it } from "vitest";
import { admitSystemMeasurementReport } from "../../src/system-measure/admission.js";
import { createSystemMeasureContract, systemMeasureReportDigest } from "../../src/system-measure/contract.js";
import { compareSystemMeasurements } from "../../src/system-measure/report.js";
import { systemMeasureExitCode } from "../../src/system-measure/run.js";
import { COLD_TAIL_PROBE_ID, compareColdTailMeasurements, type ColdTailEvidence } from "../../src/system-measure/tail.js";
import { fixtureProbe, FIXTURE_IDENTITY, INTERPRETATION, report, reseal, root } from "./tail-fixtures.js";

describe("tail report admission and standalone inference", () => {
  it("admits the selected optional probe and retains its obligation if deleted", () => {
    const observation = report(fixtureProbe());
    const expectedContract = createSystemMeasureContract(root, observation.configuration, INTERPRETATION);
    const options = { expectedContract, expectedIdentity: FIXTURE_IDENTITY, now: observation.generatedAt };
    expect(admitSystemMeasurementReport(observation, options)).toMatchObject({ status: "ADMITTED", health: "PASS", issues: [] });
    const removed = structuredClone(observation);
    removed.probes = removed.probes.filter(probe => probe.id !== COLD_TAIL_PROBE_ID);
    const admitted = admitSystemMeasurementReport(reseal(removed), options);
    expect(admitted.status).toBe("INCOMPLETE");
    expect(admitted.obligations).toContainEqual({ probeId: COLD_TAIL_PROBE_ID, status: "MISSING" });
    expect(admitted.issues).toContainEqual({ code: "PROBE_MISSING", obligation: COLD_TAIL_PROBE_ID });
  });

  it("cannot self-authorize omitting the optional probe by shrinking its embedded configuration", () => {
    const observation = report(fixtureProbe());
    const expectedContract = createSystemMeasureContract(root, observation.configuration, INTERPRETATION);
    delete observation.configuration.tail;
    observation.probes = observation.probes.filter(probe => probe.id !== COLD_TAIL_PROBE_ID);
    observation.lineage!.contract = createSystemMeasureContract(root, observation.configuration, INTERPRETATION);
    const admitted = admitSystemMeasurementReport(reseal(observation), {
      expectedContract, expectedIdentity: FIXTURE_IDENTITY, now: observation.generatedAt
    });
    expect(admitted.status).toBe("INVALID");
    expect(admitted.issues).toContainEqual({ code: "PROBE_MISSING", obligation: COLD_TAIL_PROBE_ID });
    expect(admitted.issues).toContainEqual({ code: "MEASUREMENT_CONTRACT_CHANGED", obligation: "artifact" });
  });

  it.each(["raw-wave", "metric", "status"])("rejects a resealed %s alteration", edit => {
    const observation = report(fixtureProbe());
    const expectedContract = createSystemMeasureContract(root, observation.configuration, INTERPRETATION);
    const tail = observation.probes.find(probe => probe.id === COLD_TAIL_PROBE_ID)!;
    const evidence = tail.evidence as unknown as ColdTailEvidence;
    if (edit === "raw-wave") evidence.scenarios[0]!.waves.splice(10, 1);
    if (edit === "metric") tail.metrics[0]!.value = 0;
    if (edit === "status") {
      const child = evidence.scenarios[0]!.waves[0]!.children[0]!;
      child.outcome = "timeout"; child.result = null; child.exitCode = null;
    }
    const admitted = admitSystemMeasurementReport(reseal(observation), {
      expectedContract, expectedIdentity: FIXTURE_IDENTITY, now: observation.generatedAt
    });
    expect(admitted.status).toBe("INVALID");
    expect(admitted.issues.some(issue => issue.obligation === COLD_TAIL_PROBE_ID && issue.code.startsWith("TAIL_"))).toBe(true);
  });

  it("refuses standalone inference when lineage is missing, stale within-run, foreign or malformed", () => {
    const before = report(fixtureProbe());
    for (const mode of ["missing", "changed-input", "foreign-root", "digest"] as const) {
      const after = report(fixtureProbe(512, true));
      if (mode === "missing") delete after.lineage;
      if (mode === "changed-input") after.lineage!.after.sourceDigest = "0".repeat(64);
      if (mode === "foreign-root") after.lineage!.execution.rootMatches = false;
      if (mode === "digest") after.lineage!.reportDigest = "0".repeat(64);
      expect(compareColdTailMeasurements(before, after)).toMatchObject({ verdict: "INCOMPARABLE", rows: [] });
    }
  });

  it("recomputes a cached tail comparison from raw evidence and keeps it outside the observation digest", () => {
    const baseline = report(fixtureProbe());
    const regressed = report(fixtureProbe(512, true));
    const cached = compareColdTailMeasurements(baseline, regressed);
    expect(cached.verdict).toBe("REGRESSED");
    const unchanged = structuredClone(baseline);
    unchanged.comparison = { ...compareSystemMeasurements(baseline, unchanged), coldTail: cached };
    expect(systemMeasureReportDigest(unchanged)).toBe(unchanged.lineage!.reportDigest);
    expect(compareColdTailMeasurements(baseline, unchanged).verdict).toBe("NO_SIGNAL");
    unchanged.comparison.coldTail = compareColdTailMeasurements(baseline, unchanged);
    expect(systemMeasureExitCode(unchanged)).toBe(0);
    regressed.comparison = { ...compareSystemMeasurements(baseline, regressed), coldTail: cached };
    expect(systemMeasureExitCode(regressed)).toBe(1);
  });
});
