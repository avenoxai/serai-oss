import { cpSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { measureContextCorpusQuality, measureContextSensitivity, measureSourceHeldOut, withSourceHeldOutEligibility } from "../../src/system-measure/context-diagnostics.js";
import { runSystemMeasurements } from "../../src/system-measure/run.js";

const root = fileURLToPath(new URL("../../../..", import.meta.url));

describe("context diagnostics in ordinary offline measurement", () => {
  it("audits all loaded source families while retaining legacy independence limits", () => {
    const result = measureContextCorpusQuality(root);
    expect(result.status).toBe("PASS");
    expect(result.evidence.audit).toMatchObject({ status: "LIMITED", counts: {
      heldOutEligibleScenarios: 12, uniqueSourceDocuments: 10
    } });
    expect(result.evidence.heldOutAudit).toMatchObject({ status: "REVIEWABLE", counts: { demoDataset: 0, realTrace: 0 } });
    expect(result.evidence.modelTaskSuccess).toBe("UNKNOWN");
    expect(result.metrics.find(row => row.id === "blocking_issues")?.value).toBe(0);
  });

  it("keeps source-held-out observations separate from public L0 and preserves the full audit", () => {
    const result = measureSourceHeldOut(root);
    expect(result.status).not.toBe("UNAVAILABLE");
    expect(result.evidence).toMatchObject({ includedInFrozenPublicL0: false, tuning: "DEFAULT_TUNING", modelTaskSuccess: "UNKNOWN",
      corpusQuality: { counts: { heldOutScenarios: 12, heldOutEligibleScenarios: 12, emptyDataset: 12 } } });
    expect(result.metrics.find(row => row.id === "pass_rate")?.samples).toBe(12);
    expect(result.evidence.crossCorpusEligibility).toMatchObject({ status: "UNKNOWN" });
    const mixture = measureContextCorpusQuality(root);
    expect(withSourceHeldOutEligibility(result, mixture).evidence.crossCorpusEligibility).toMatchObject({ status: "ELIGIBLE" });
    const changedInputs = structuredClone(mixture);
    changedInputs.evidence.heldOutCorpusSha256 = "0".repeat(64);
    expect(withSourceHeldOutEligibility(result, changedInputs).evidence.crossCorpusEligibility).toMatchObject({ status: "UNKNOWN" });
    const invalidAudit = structuredClone(mixture);
    (invalidAudit.evidence.audit as { status: string }).status = "INVALID";
    expect(withSourceHeldOutEligibility(result, invalidAudit).evidence.crossCorpusEligibility).toMatchObject({ status: "INELIGIBLE" });
  });

  it("retains every executed strength and the unresolved conditions without a pooled advantage", () => {
    const result = measureContextSensitivity(root);
    expect(result.status).not.toBe("UNAVAILABLE");
    const report = result.evidence.sensitivity as { results: Array<{ scenarioId: string; observations: object | null }>; unresolved: string[]; status: string };
    expect(report.results).toHaveLength(8);
    expect(report.results.every(row => row.observations !== null)).toBe(true);
    expect(result.metrics.some(row => row.id.endsWith(".weak.composite"))).toBe(true);
    expect(result.evidence).toMatchObject({ includedInFrozenPublicL0: false, modelTaskSuccess: "UNKNOWN" });
    expect(result.metrics.some(row => /pooled|lift|advantage/.test(row.id))).toBe(false);
    if (report.unresolved.length) expect(report.status).not.toBe("PASS");
  });

  it("cannot admit a passing holdout skeleton after other registered cases are omitted", () => {
    const directory = mkdtempSync(join(tmpdir(), "serai-heldout-partial-"));
    try {
      const target = join(directory, "packages/bench/corpus/source-held-out");
      mkdirSync(target, { recursive: true });
      cpSync(join(root, "packages/bench/corpus/source-held-out/heldout-base64-alphabet-policy.json"), join(target, "heldout-base64-alphabet-policy.json"));
      const result = measureSourceHeldOut(directory);
      expect(result.status).toBe("UNAVAILABLE");
      expect(result.metrics.find(row => row.id === "pass_rate")?.value).toBe(1);
      const coverage = result.evidence.coverage as { complete: boolean; missingScenarioIds: string[] };
      expect(coverage.complete).toBe(false);
      expect(coverage.missingScenarioIds).toHaveLength(11);
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });

  it("keeps completed held-out work when the independent sensitivity corpus is unavailable", async () => {
    const directory = mkdtempSync(join(tmpdir(), "serai-context-diagnostics-"));
    try {
      cpSync(join(root, "packages/bench/corpus"), join(directory, "packages/bench/corpus"), { recursive: true });
      cpSync(join(root, "packages/bench/profiles"), join(directory, "packages/bench/profiles"), { recursive: true });
      rmSync(join(directory, "packages/bench/corpus/context-sensitivity"), { recursive: true });
      const result = await runSystemMeasurements({ root: directory, configuration: { storeReceipts: 1, timingIterations: 1, warmup: 0 } });
      expect(result.probes.find(row => row.id === "retrieval.sensitivity")).toMatchObject({ status: "UNAVAILABLE", metrics: [] });
      expect(result.probes.find(row => row.id === "context.corpus-quality")).toMatchObject({ status: "UNAVAILABLE", metrics: [] });
      expect(result.probes.find(row => row.id === "retrieval.source-held-out")?.metrics.length).toBeGreaterThan(0);
      expect(result.probes.find(row => row.id === "retrieval.source-held-out")?.evidence.crossCorpusEligibility).toMatchObject({ status: "UNKNOWN" });
      expect(result.probes.find(row => row.id === "governance.decisions")?.status).toBe("PASS");
      expect(result.agentTaskBenefit).toBe("UNKNOWN");
      expect(result.health).not.toBe("PASS");
    } finally { rmSync(directory, { recursive: true, force: true }); }
  }, 90_000);
});
