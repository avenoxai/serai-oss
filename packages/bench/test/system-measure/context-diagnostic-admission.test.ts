import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { sha256 } from "@serai/core";
import { beforeAll, describe, expect, it } from "vitest";
import { readL0DiagnosticAdmission, type L0DiagnosticCoverage } from "../../src/diagnostic-coverage.js";
import { admitSystemMeasurementReport, compareSystemMeasurementLineage } from "../../src/system-measure/admission.js";
import { attachSystemMeasureLineage, createSystemMeasureContract, systemMeasureInterpretationDigest } from "../../src/system-measure/contract.js";
import { reportHealth, type MeasureProbe, type SystemMeasureReport } from "../../src/system-measure/report.js";
import { runSystemMeasurements } from "../../src/system-measure/run.js";

const root = realpathSync(fileURLToPath(new URL("../../../..", import.meta.url)));
let report: SystemMeasureReport;
beforeAll(async () => {
  report = await runSystemMeasurements({ root, configuration: { storeReceipts: 4, timingIterations: 3, warmup: 0 } });
}, 90_000);
const expected = () => ({ expectedContract: createSystemMeasureContract(root, report.configuration), expectedIdentity: report.lineage!.after, now: report.generatedAt });
const reseal = (value: SystemMeasureReport) => attachSystemMeasureLineage(value, value.lineage!);
const probe = (value: SystemMeasureReport, id: string) => value.probes.find(row => row.id === id)!;

// Match the producing diagnostic digest, including the authored limitations after repair.
function rehashCoverage(value: L0DiagnosticCoverage) {
  const { measurementScope, scenarios, corpusQuality, inputIssues, contrastReport, contrastScenarioContracts, limitations, unmeasured } = value;
  value.evidenceSha256 = sha256({ measurementScope, scenarios, corpusQuality, inputIssues, contrastReport, contrastScenarioContracts,
    ...(limitations === undefined ? {} : { limitations }), ...(unmeasured === undefined ? {} : { unmeasured }) });
}

describe("serialized diagnostic limits", () => {
  it("retains complete diagnostic coverage with all authored limits and unknowns", () => {
    const coverage = probe(report, "advantage.arm-contrast").evidence.diagnosticCoverage;
    expect(readL0DiagnosticAdmission(JSON.parse(JSON.stringify(coverage))).status).toBe("COMPLETE");
  });
  it.each(["limitations", "unmeasured"])("requires %s after serialization even when rehashed", field => {
    const coverage = JSON.parse(JSON.stringify(probe(report, "advantage.arm-contrast").evidence.diagnosticCoverage));
    delete coverage[field]; rehashCoverage(coverage);
    expect(readL0DiagnosticAdmission(coverage).status).not.toBe("COMPLETE");
  });
  it.each(["remove-limit", "replace-limit", "claimed-benefit", "remove-unknown"])("refuses %s with a recomputed producer digest", mutation => {
    const coverage = JSON.parse(JSON.stringify(probe(report, "advantage.arm-contrast").evidence.diagnosticCoverage));
    if (mutation === "remove-limit") coverage.limitations.pop();
    if (mutation === "replace-limit") coverage.limitations[0] = "All mechanisms certify release readiness";
    if (mutation === "claimed-benefit") coverage.unmeasured.agentTaskBenefit = "MEASURED";
    if (mutation === "remove-unknown") delete coverage.unmeasured.providerOutage;
    rehashCoverage(coverage);
    expect(readL0DiagnosticAdmission(coverage).status).not.toBe("COMPLETE");
  });
  it("binds limits and unknowns to the original observation digest", () => {
    const coverage = JSON.parse(JSON.stringify(probe(report, "advantage.arm-contrast").evidence.diagnosticCoverage));
    coverage.limitations.push("Additional producer note");
    expect(readL0DiagnosticAdmission(coverage).status).not.toBe("COMPLETE");
  });
});

describe("independent diagnostic observation obligations", () => {
  it("admits all fourteen probes while retaining six held-out failures and PARTIAL strength", () => {
    expect(admitSystemMeasurementReport(report, expected())).toMatchObject({ status: "ADMITTED", health: "FAIL", releaseEligible: false });
    expect(report.probes).toHaveLength(14);
    expect(probe(report, "retrieval.source-held-out")).toMatchObject({ status: "FAIL", evidence: { crossCorpusEligibility: { status: "ELIGIBLE" } } });
    const heldout = probe(report, "retrieval.source-held-out").evidence.scenarios as Array<{ id: string; verdict: string }>;
    expect(heldout.filter(row => row.verdict === "FAIL").map(row => row.id)).toEqual([
      "heldout-http-put-transport", "heldout-jcs-array-order", "heldout-jcs-property-order", "heldout-json-integer-interoperability",
      "heldout-timestamp-offset-comparison", "heldout-uri-reserved-normalization"
    ]);
    expect(probe(report, "retrieval.sensitivity").evidence.sensitivity).toMatchObject({ status: "PARTIAL", unresolved: [
      "sensitivity-entity-sqlite-spelling", "sensitivity-usage-backup-density-48"
    ] });
  });
  for (const id of ["context.corpus-quality", "retrieval.source-held-out", "retrieval.sensitivity"]) {
    it.each(["fixture", "metric", "cohort"])(`requires the ${id} %s obligation independently`, mutation => {
      const value = structuredClone(report); const row = probe(value, id);
      if (mutation === "fixture") row.fixtureDigest = "a".repeat(64);
      if (mutation === "metric") row.metrics.pop();
      if (mutation === "cohort") {
        if (id === "context.corpus-quality") (row.evidence.corpusScenarioKeys as string[] | undefined)?.pop();
        else if (id === "retrieval.source-held-out") (row.evidence.scenarios as unknown[]).pop();
        else (row.evidence.sensitivity as { results: unknown[] }).results.pop();
      }
      const admission = admitSystemMeasurementReport(reseal(value), expected());
      expect(admission.issues.some(issue => issue.obligation === id && issue.code !== "PROBE_FOREIGN")).toBe(true);
    });
  }
  it.each(["heldout-hash", "audit-fixture", "audit-status", "missing-audit", "missing-sibling", "unavailable-sibling", "unknown-benefit"])("refuses forged joined eligibility: %s", mutation => {
    const value = structuredClone(report); const heldout = probe(value, "retrieval.source-held-out"); const audit = probe(value, "context.corpus-quality");
    const link = heldout.evidence.crossCorpusEligibility as Record<string, unknown>;
    if (mutation === "heldout-hash") heldout.evidence.corpusSha256 = "a".repeat(64);
    if (mutation === "audit-fixture") link.auditFixtureDigest = "a".repeat(64);
    if (mutation === "audit-status") (audit.evidence.audit as { status: string }).status = "INVALID";
    if (mutation === "missing-audit") delete audit.evidence.audit;
    if (mutation === "missing-sibling") value.probes = value.probes.filter(row => row !== audit);
    if (mutation === "unavailable-sibling") { audit.status = "UNAVAILABLE"; audit.metrics = []; audit.evidence = { error: "Missing input" }; }
    if (mutation === "unknown-benefit") heldout.evidence.modelTaskSuccess = "MEASURED";
    value.health = reportHealth(value.probes);
    const admission = admitSystemMeasurementReport(reseal(value), expected());
    expect(admission.status).not.toBe("ADMITTED");
    expect(admission.issues.some(issue => issue.obligation === "retrieval.source-held-out" && issue.code !== "PROBE_FOREIGN")).toBe(true);
  });
  it("allows explicitly unjoined UNKNOWN observations without claiming independent eligibility", () => {
    const value = structuredClone(report); const heldout = probe(value, "retrieval.source-held-out");
    heldout.evidence.crossCorpusEligibility = { status: "UNKNOWN", requiredProbe: "context.corpus-quality", reason: "The mixture audit has not been joined to these observations." };
    expect(admitSystemMeasurementReport(reseal(value), expected()).status).toBe("ADMITTED");
  });
  it.each(["status", "met-bar", "metric-value", "unknown-benefit"])("recomputes sensitivity %s from admitted raw observations", mutation => {
    const value = structuredClone(report); const row = probe(value, "retrieval.sensitivity");
    const strength = row.evidence.sensitivity as { status: string; agentBenefit: string; results: Array<{ observations: { reference: { metBar: boolean } } }> };
    if (mutation === "status") strength.status = "PASS";
    if (mutation === "met-bar") strength.results.at(-1)!.observations.reference.metBar = true;
    if (mutation === "metric-value") row.metrics[0]!.value++;
    if (mutation === "unknown-benefit") strength.agentBenefit = "MEASURED";
    expect(admitSystemMeasurementReport(reseal(value), expected()).issues.some(issue => issue.obligation === row.id && issue.code !== "PROBE_FOREIGN")).toBe(true);
  });
});

describe("diagnostic history meaning", () => {
  it.each([false, true])("breaks older eleven-probe artifacts including identical peers (legacy=%s)", legacy => {
    let old = structuredClone(report);
    old.probes = old.probes.filter(row => !["context.corpus-quality", "retrieval.source-held-out", "retrieval.sensitivity"].includes(row.id));
    old.health = reportHealth(old.probes);
    old.lineage!.contract!.probes = old.lineage!.contract!.probes.filter(row => old.probes.some(probe => probe.id === row.id));
    old = reseal(old);
    if (legacy) delete old.lineage;
    expect(compareSystemMeasurementLineage(old, report).comparability).toBe("BREAK");
    expect(compareSystemMeasurementLineage(old, structuredClone(old)).comparability).toBe("BREAK");
  });
  it.each(["arm-contrast-contract.ts", "corpus-quality.ts", "source-held-out.ts", "context-sensitivity.ts", "diagnostic-coverage.ts", "registered-l0-diagnostics.ts", "../profiles/context-quality-v1.json"])("binds changed estimator source %s", relative => {
    const directory = mkdtempSync(join(realpathSync(tmpdir()), "serai-diagnostic-meaning-"));
    try {
      for (const path of ["packages/bench/src", "packages/bench/profiles", "apps/cli/src/hook-budgets.ts"]) {
        mkdirSync(dirname(join(directory, path)), { recursive: true }); cpSync(join(root, path), join(directory, path), { recursive: true });
      }
      const before = systemMeasureInterpretationDigest(directory); expect(before).toMatch(/^[a-f0-9]{64}$/);
      const file = join(directory, "packages/bench/src", relative); writeFileSync(file, `${readFileSync(file, "utf8")}\n`);
      const after = systemMeasureInterpretationDigest(directory); expect(after).not.toBe(before);
      const changed = structuredClone(report); changed.lineage!.contract!.interpretationDigest = after;
      expect(compareSystemMeasurementLineage(report, reseal(changed)).comparability).toBe("BREAK");
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });
});
