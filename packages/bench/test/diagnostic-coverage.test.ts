import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { DEFAULT_TUNING, sha256 } from "@serai/core";
import { runL0ArmContrasts, L0_ARM_CONTRAST_CLAIMS, type L0ArmContrastReport } from "../src/arm-contrast.js";
import { runCorpus } from "../src/runner.js";
import { loadCorpusDir } from "../src/corpus.js";
import { loadRegisteredL0Corpora } from "../src/registered-l0-diagnostics.js";
import {
  buildL0DiagnosticCoverage, diagnosticContrastContracts, diagnosticObservations,
  readL0DiagnosticAdmission, withL0DiagnosticContrasts, type L0DiagnosticCoverage
} from "../src/diagnostic-coverage.js";
import { runContextReadinessOffline } from "../src/context-readiness-offline.js";
import { measureAdvantage, measureCorpus } from "../src/system-measure/corpus.js";
import { collectPerfEvidence } from "../src/system-eval/perf/collectors/index.js";
import { createPerfCapture } from "../src/system-eval/perf/capture.js";
import { runMeasureAll } from "../src/system-eval/measure-all.js";
import type { PerfGoal } from "../src/system-eval/perf/types.js";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const corpora = loadRegisteredL0Corpora(root);
const contracts = diagnosticContrastContracts(corpora);
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
let bare: L0DiagnosticCoverage;
let complete: L0DiagnosticCoverage;
let healthy: L0ArmContrastReport;
let severed: L0ArmContrastReport;

beforeAll(async () => {
  const run = runCorpus([...corpora.public], { scoredAt: "2026-05-17T12:00:00.000Z" });
  bare = run.diagnosticCoverage!;
  healthy = await runL0ArmContrasts(L0_ARM_CONTRAST_CLAIMS, corpora);
  // Execute real scorers with every ON arm physically set to its disabled tuning. No core
  // internals or observations are mocked; this models severance at the documented arm seam.
  severed = await runL0ArmContrasts(L0_ARM_CONTRAST_CLAIMS.map(claim => ({ ...claim, on: claim.off })), corpora);
  complete = withL0DiagnosticContrasts(bare, healthy, contracts);
}, 300_000);

describe("L0 diagnostic coverage survives ordinary report projection", () => {
  it("keeps public known-gap pins and absent mechanisms beside a perfect scored scalar", () => {
    expect(bare.admission.status).toBe("INCOMPLETE");
    expect(bare.admission.incompleteClaimIds).toEqual(L0_ARM_CONTRAST_CLAIMS.map(claim => claim.id));
    expect(bare.admission.knownGapScenarioIds).toEqual([
      "authority-inferred-fact-never-federated", "authority-mutual-supersession-no-current-side", "authority-supersedes-current-outranks-retired"
    ]);
    expect(bare.scenarios.find(row => row.scenarioId === "authority-inferred-fact-never-federated")).toMatchObject({
      knownGap: { id: expect.any(String), reason: expect.any(String), expectedComposite: expect.any(Number), expectedViolationCount: expect.any(Number) },
      observation: { verdict: "EXPECTED_SHORTFALL" }
    });
    expect(bare.claims.find(row => row.claimId === "vector-arm")).toMatchObject({
      primaryCorpusScenarioKeys: [], contrastStatus: "NOT_MEASURED", missingFromPrimaryCorpus: ["vector-arm/vector-arm-semantic-neighbour-admitted"]
    });
  });

  it("admits all eight executed claims while retaining primary-corpus gaps and supplemental fixture boundaries", () => {
    expect(complete.admission.status).toBe("COMPLETE");
    expect(complete.admission.corpusQualityStatus).toBe("LIMITED");
    expect(complete.corpusQuality.limits.length).toBeGreaterThan(0);
    expect(complete.admission.discriminatingClaimIds).toHaveLength(8);
    expect(complete.admission.knownGapScenarioIds).toEqual(bare.admission.knownGapScenarioIds);
    expect(complete.claims.find(row => row.claimId === "vector-arm")).toMatchObject({ primaryCorpusScenarioKeys: [], contrastStatus: "DISCRIMINATES" });
    expect(readL0DiagnosticAdmission(clone(complete))).toEqual(complete.admission);
    expect(complete.unmeasured).toEqual({ emptyStoreRecovery: "UNKNOWN", providerOutage: "UNKNOWN", agentTaskBenefit: "UNKNOWN" });
  });

  it.each(L0_ARM_CONTRAST_CLAIMS.map(claim => claim.id))("a severed %s fails its claim after JSON serialization even with a forged COMPLETE headline", claimId => {
    const projected = withL0DiagnosticContrasts(bare, severed, contracts);
    projected.admission = { ...complete.admission };
    const admission = readL0DiagnosticAdmission(clone(projected));
    expect(admission.status).toBe("FAIL");
    expect(admission.failedClaimIds).toContain(claimId);
  });

  it("uses the registered denominator when a passing artifact omits a claim", () => {
    const partial = clone(complete);
    partial.contrastReport!.results = partial.contrastReport!.results.filter(row => row.claimId !== "usage-boost");
    partial.contrastReport!.passed = true;
    const admitted = readL0DiagnosticAdmission(partial);
    expect(admitted.status).toBe("INCOMPLETE");
    expect(admitted.expectedClaimCount).toBe(8);
    expect(admitted.discriminatingClaimIds).toHaveLength(7);
    expect(admitted.incompleteClaimIds).toEqual(["usage-boost"]);
  });

  it("keeps a known failure red when other scenarios in that claim are omitted", () => {
    const partial = clone(healthy);
    const dead = clone(severed.results.find(row => row.claimId === "authority-demotion")!);
    dead.scenarios = dead.scenarios.slice(0, 1);
    partial.results = partial.results.map(row => row.claimId === dead.claimId ? dead : row);
    const coverage = withL0DiagnosticContrasts(bare, partial, contracts);
    expect(coverage.admission.status).toBe("FAIL");
    expect(coverage.admission.failedClaimIds).toContain("authority-demotion");
    expect(coverage.claims.find(row => row.claimId === "authority-demotion")).toMatchObject({
      contrastStatus: "NO_CONTRAST", missingContrastScenarioKeys: expect.arrayContaining(["generated/generated-conflicting-authority-17"])
    });
  });

  it("does not let partial malformed observations hide behind absent rows", () => {
    const partial = clone(healthy);
    const entry = partial.results.find(row => row.claimId === "authority-demotion")!;
    entry.scenarios = entry.scenarios.slice(0, 1);
    entry.scenarios[0]!.on!.composite = Number.NaN;
    const coverage = withL0DiagnosticContrasts(bare, partial, contracts);
    expect(coverage.admission.status).toBe("FAIL");
    expect(coverage.claims.find(row => row.claimId === entry.claimId)?.contrastStatus).toBe("INVALID_EVIDENCE");
  });

  it("binds the ON bar to the loaded source contract, rejecting a silently lowered report bar", () => {
    const changed = clone(healthy);
    changed.results.find(row => row.claimId === "usage-boost")!.scenarios[0]!.onBar!.minScore = 0;
    const coverage = withL0DiagnosticContrasts(bare, changed, contracts);
    expect(coverage.admission.status).toBe("FAIL");
    expect(coverage.claims.find(row => row.claimId === "usage-boost")?.contrastStatus).toBe("INVALID_EVIDENCE");
  });

  it("cannot upgrade a duplicate primary manifest by attaching healthy contrast evidence", () => {
    const duplicate = clone(bare);
    duplicate.scenarios.push(clone(duplicate.scenarios[0]!));
    expect(withL0DiagnosticContrasts(duplicate, healthy, contracts).admission.status).toBe("INCOMPLETE");
  });

  it.each(["observation", "gap", "error", "identity", "duplicate-claim", "threshold"] as const)("refuses incomplete or corrupted %s evidence despite a serialized COMPLETE", kind => {
    const value = clone(complete);
    if (kind === "observation") value.scenarios[0]!.observation = { scenarioId: value.scenarios[0]!.scenarioId };
    if (kind === "gap") value.scenarios[0]!.knownGap = {} as never;
    if (kind === "error") value.scenarios[0]!.observation = { scenarioId: value.scenarios[0]!.scenarioId, verdict: "ERROR" };
    if (kind === "identity") value.claimSetSha256 = "0".repeat(64);
    if (kind === "duplicate-claim") value.contrastReport!.results.push(clone(value.contrastReport!.results[0]!));
    if (kind === "threshold") value.contrastReport!.minDelta = 0;
    expect(readL0DiagnosticAdmission(value).status).not.toBe("COMPLETE");
  });

  it("refuses a projection that drops a known-gap declaration or the source-independence audit", () => {
    const missingGap = clone(complete);
    missingGap.scenarios.find(row => row.knownGap)!.knownGap = null;
    expect(readL0DiagnosticAdmission(missingGap).status).toBe("INCOMPLETE");
    const missingAudit = clone(complete) as unknown as Record<string, unknown>;
    delete missingAudit.corpusQuality;
    expect(readL0DiagnosticAdmission(missingAudit)).toMatchObject({ status: "INCOMPLETE", corpusQualityStatus: "UNKNOWN" });
  });

  it("retains duplicate observation refusal when healthy contrasts are attached", () => {
    const scenario = corpora.public.find(row => row.scenarioId === "boot-cold-budget")!;
    const observed = bare.scenarios.find(row => row.scenarioId === scenario.scenarioId)!.observation!;
    const duplicate = buildL0DiagnosticCoverage({ scenarios: [scenario], observations: [observed, observed] });
    expect(withL0DiagnosticContrasts(duplicate, healthy, contracts).admission.status).toBe("INCOMPLETE");
  });

  it.each(["counts", "sourceDocuments", "templateFamilies", "duplicateClusters", "limits"] as const)("rejects omitted or malformed %s even after its integrity hash is recomputed", field => {
    const heldOut = loadCorpusDir(fileURLToPath(new URL("../corpus/source-held-out", import.meta.url)));
    const value = buildL0DiagnosticCoverage({ scenarios: heldOut, observations: [], measurementScope: "registered-contrasts",
      contrastReport: healthy, contrastScenarioContracts: contracts });
    expect(readL0DiagnosticAdmission(value)).toMatchObject({ status: "COMPLETE", corpusQualityStatus: "REVIEWABLE" });
    if (field === "counts") delete (value.corpusQuality.counts as Partial<typeof value.corpusQuality.counts>).unreviewed;
    if (field === "sourceDocuments") delete (value.corpusQuality.sourceDocuments[0] as Partial<typeof value.corpusQuality.sourceDocuments[number]>).revisions;
    if (field === "templateFamilies") {
      value.corpusQuality.counts.templateFamilies = 1;
      value.corpusQuality.templateFamilies = [{ family: "declared-family", splits: ["held-out"], scenarioIds: ["unknown-scenario"] }];
    }
    if (field === "duplicateClusters") {
      value.corpusQuality.status = "LIMITED";
      value.corpusQuality.issues = [{ code: "DUPLICATE_SCENARIO", severity: "warning", detail: "Declared duplicate cluster", scenarioIds: [heldOut[0]!.scenarioId] }];
      value.corpusQuality.duplicateClusters = [["unknown-scenario-a", "unknown-scenario-b"]];
    }
    if (field === "limits") value.corpusQuality.limits = value.corpusQuality.limits.slice(1);
    value.evidenceSha256 = sha256({ measurementScope: value.measurementScope, scenarios: value.scenarios, corpusQuality: value.corpusQuality,
      inputIssues: value.inputIssues, contrastReport: value.contrastReport, contrastScenarioContracts: value.contrastScenarioContracts });
    expect(readL0DiagnosticAdmission(value)).toMatchObject({ status: "INCOMPLETE", corpusQualityStatus: "UNKNOWN" });
  });

  it("makes missing legacy coverage explicitly incomplete", () => {
    expect(readL0DiagnosticAdmission(undefined)).toMatchObject({ status: "INCOMPLETE", expectedClaimCount: 8, discriminatingClaimIds: [] });
  });
});

describe("existing interface adapters retain the same coverage contract", () => {
  it("projects corpus observations through measure:system and reuses its eight contrasts", async () => {
    const one = corpora.public.find(row => row.scenarioId === "boot-cold-budget")!;
    const corpus = measureCorpus([one], "context.frame");
    expect(readL0DiagnosticAdmission(corpus.evidence.diagnosticCoverage).status).toBe("INCOMPLETE");
    const contrast = await measureAdvantage(root);
    expect(contrast.status).toBe("PASS");
    expect(readL0DiagnosticAdmission(contrast.evidence.diagnosticCoverage)).toMatchObject({ status: "COMPLETE", expectedClaimCount: 8 });
    expect((contrast.evidence.diagnosticCoverage as L0DiagnosticCoverage).measurementScope).toBe("registered-contrasts");
  }, 300_000);

  it("preserves candidate scored observations in offline readiness without claiming those are registry interventions", () => {
    const one = corpora.public.find(row => row.scenarioId === "boot-cold-budget")!;
    const report = runContextReadinessOffline([one], {
      candidateTuning: DEFAULT_TUNING, incumbentTuning: DEFAULT_TUNING, candidateLabel: "same", incumbentLabel: "default", codeVersion: "fixture",
      contrastReport: healthy, contrastScenarioContracts: contracts
    });
    expect(report.comparativeResult).toBe("NO_INTERVENTION");
    expect(report.diagnosticCoverage.admission.status).toBe("COMPLETE");
    expect(report.diagnosticCoverage.contrastScope).toBe("fixed-registry-arms");
    expect(report.quality.diagnosticCoverage).toEqual(report.diagnosticCoverage);
    expect(report.diagnosticCoverage.scenarios[0]!.observation?.composite).toBe(report.rows.find(row => row.arm === "hub-candidate")!.l0!.composite);
  }, 300_000);

  it("keeps public L0 known gaps and missing mechanisms through perf capture and the release explanation", () => {
    const perf = collectPerfEvidence(root);
    expect(perf.quality.floors?.l0_composite).toBe(1);
    expect(perf.quality.l0DiagnosticCoverage?.admission).toMatchObject({ status: "INCOMPLETE", expectedClaimCount: 8 });
    const goal: PerfGoal = {
      schemaVersion: "serai.perf-goal.v1", goalId: "diagnostic-projection", profiles: ["test"], environment: { requireExactFingerprint: false },
      decision: { requireAllQuality: true, requireAllBudgets: true, requireOnePrimaryImproves: false }, metrics: [],
      quality: { absoluteFloors: [], baselineNonRegression: [], exactInvariants: [], minimumSignalCoverageRatio: 1 }, requiredCollectors: [], protectedArtifacts: []
    };
    const capture = createPerfCapture({ root, goal, ref: "fixture", profile: "test", quality: { l0DiagnosticCoverage: complete } }, { collect: () => perf });
    // Caller-supplied coverage cannot replace the collector's actual public-only observations.
    expect(capture.quality.l0DiagnosticCoverage).toEqual(perf.quality.l0DiagnosticCoverage);
    const output = runMeasureAll({ root, noAttribution: true, verdictMode: "release", latency: false, live: false, pretty: false }, {
      perf: () => perf, token: () => ({ meanTokens: 1, medianTokens: 1, allSurvived: true }), git: () => ({ head: "a".repeat(40), dirty: false })
    });
    expect(output.quality.l0DiagnosticCoverage).toEqual(capture.quality.l0DiagnosticCoverage);
    expect(output.quality.l0DiagnosticAdmission).toMatchObject({ status: "INCOMPLETE", expectedClaimCount: 8 });
    expect(output.explain.summary).toContain("L0 diagnostic coverage INCOMPLETE: 0/8 subsystem claims measured, 8 missing, 0 failed, 3 known gaps");
    expect(output.explain.l0Diagnostics.missingMechanisms).toEqual(L0_ARM_CONTRAST_CLAIMS.map(claim => claim.id));
  }, 300_000);
});
