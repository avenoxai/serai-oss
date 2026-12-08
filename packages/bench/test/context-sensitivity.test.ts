import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { applyTuningOverrides, DEFAULT_TUNING, type HubTuning } from "@serai/core";
import { beforeAll, describe, expect, it } from "vitest";
import {
  CONTEXT_SENSITIVITY_ARMS,
  CONTEXT_SENSITIVITY_CASES,
  CONTEXT_SENSITIVITY_OVERRIDES,
  classifyContextSensitivity,
  loadContextSensitivityCorpus,
  observeContextSensitivityScenario,
  runContextSensitivity,
  type ContextSensitivityArm,
  type ContextSensitivityMechanism,
  type ContextSensitivityObservation,
  type ContextSensitivityReport
} from "../src/context-sensitivity.js";
import { auditCorpusQuality, corpusCandidateText } from "../src/corpus-quality.js";
import { requireExportedPath } from "./helpers/public-export-absent.js";
import { buildScenarioDataset } from "../src/runner.js";
import type { BenchScenario } from "../src/types.js";

const root = fileURLToPath(new URL("../../..", import.meta.url));
const scenarios = loadContextSensitivityCorpus(root);
const byId = (id: string) => scenarios.find(scenario => scenario.scenarioId === id)!;
const profile = JSON.parse(readFileSync(new URL("../profiles/context-quality-v1.json", import.meta.url), "utf8")) as Record<string, number>;
const base = applyTuningOverrides(DEFAULT_TUNING, profile, 0);
const tuning = (mechanism: ContextSensitivityMechanism, arm: ContextSensitivityArm): HubTuning =>
  applyTuningOverrides(base, CONTEXT_SENSITIVITY_OVERRIDES[mechanism][arm], 0);
const requiredStrength = CONTEXT_SENSITIVITY_CASES.filter(entry => entry.role === "strength");
let report: ContextSensitivityReport;

beforeAll(() => { report = runContextSensitivity({ root, scenarios, codeVersion: "test-fixture-head" }); });

describe("source-grounded context mechanism strength", () => {
  it("requires useful strength at every designated condition and retains two unresolved limits", () => {
    expect(report.passed).toBe(true);
    expect(report.status).toBe("PARTIAL");
    expect(report.failures).toEqual([]);
    expect(report.unresolved).toEqual([
      "sensitivity-entity-sqlite-spelling",
      "sensitivity-usage-backup-density-48"
    ]);
    for (const entry of requiredStrength) {
      const result = report.results.find(row => row.scenarioId === entry.scenarioId)!;
      expect(result.verdict).toBe("DISCRIMINATES_STRENGTH");
      expect(result.minScore).toBe(1);
      expect(result.candidateCount).toBeGreaterThanOrEqual(24);
      expect(result.observations!.reference).toMatchObject({ composite: 1, metBar: true, ndcg5: 1, recall10: 1, requiredEvidenceDelivered: true });
      for (const arm of ["disabled", "epsilon", "weak"] as const) {
        expect(result.observations![arm].metBar).toBe(false);
        expect(result.observations![arm].composite).toBeLessThan(result.observations!.reference.composite - 0.01);
        expect(result.observations![arm].requiredEvidenceDelivered).toBe(false);
      }
      expect(new Set(Object.values(result.observations!).map(observation => observation.tuning.contentHash)).size).toBe(4);
    }
    expect(report.results.filter(row => row.role === "characterization").every(row => row.verdict === "REFERENCE_SHORTFALL")).toBe(true);
    expect(report.agentBenefit).toBe("UNKNOWN");
    expect(DEFAULT_TUNING.knobs["retrieval.entityAnchorEnabled"]!.value).toBe(0);
    expect(DEFAULT_TUNING.knobs["retrieval.usageMaxBoost"]!.value).toBe(0.15);
  });

  it("uses exact source excerpts, isolated scope, opaque IDs and development-only labels", (context) => {
    const excerpts: Array<{ locator: string; passage: string }> = [];
    expect(report.corpusQuality.status).toBe("REVIEWABLE");
    expect(report.corpusQuality.counts).toMatchObject({ total: 8, uniqueSourceDocuments: 2, uniqueSourceGroups: 2, heldOutScenarios: 0, realTrace: 0, emptyDataset: 8 });
    for (const scenario of scenarios) {
      const data = buildScenarioDataset(scenario);
      expect(data.workspaces.map(row => row.id)).toEqual(["ws_sensitivity"]);
      expect(data.actors.map(row => row.id)).toEqual(["actor_sensitivity"]);
      expect(data.memories).toHaveLength(scenario.dataset.overlay!.memories!.length);
      expect(data.skills).toHaveLength(0);
      expect(scenario.corpusQuality!.split).toBe("development");
      expect(scenario.corpusQuality!.templateFamily).not.toBeNull();
      for (const judgment of scenario.corpusQuality!.evidence) {
        const source = scenario.corpusQuality!.sources.find(row => row.id === judgment.sourceId)!;
        if (source.kind !== "primary") continue;
        const passage = corpusCandidateText(scenario, judgment)!;
        excerpts.push({ locator: source.locator, passage });
        expect(judgment.contentSha256).toBe(createHash("sha256").update(passage).digest("hex"));
      }
      // These metadata words live outside the dataset delivered to the compiler.
      expect(JSON.stringify(data)).not.toContain("source-first");
      expect(JSON.stringify(data)).not.toContain("contentSha256");
    }
    // The primary sources are internal docs (docs/SQLITE_*.md) that the public export does not carry:
    // every check above runs in any tree; the verbatim-excerpt check needs the docs themselves.
    expect(excerpts.length).toBeGreaterThan(0);
    requireExportedPath(context, ...new Set(excerpts.map(({ locator }) => locator)));
    for (const { locator, passage } of excerpts) {
      expect(readFileSync(join(root, locator), "utf8")).toContain(passage);
    }
  });

  it.each(requiredStrength)("$scenarioId does not depend on enumeration or a favorable ID tiebreak", entry => {
    const scenario = byId(entry.scenarioId);
    const ids = new Map(scenario.dataset.overlay!.memories!.map((row, index) => [row.id, `opaque_${String(500 - index).padStart(4, "0")}`]));
    const renamed = JSON.parse(JSON.stringify(scenario, (_key, value: unknown) => typeof value === "string" ? ids.get(value) ?? value : value)) as BenchScenario;
    renamed.dataset.overlay!.memories!.reverse();
    expect(auditCorpusQuality([renamed]).status).toBe("REVIEWABLE");
    const full = observeContextSensitivityScenario(renamed, tuning(entry.mechanism, "reference"));
    const weak = observeContextSensitivityScenario(renamed, tuning(entry.mechanism, "weak"));
    expect(full.metBar).toBe(true);
    expect(full.requiredEvidenceDelivered).toBe(true);
    expect(weak.metBar).toBe(false);
    expect(full.requiredSources.every(source => source.rank === 1)).toBe(true);
  });

  it("has a wire-token constraint even when the item allowance would accept eight sources", () => {
    const constrained = byId("sensitivity-usage-seed-density-32");
    const reference = tuning("usage-feedback", "reference");
    const small = observeContextSensitivityScenario(constrained, reference);
    expect(constrained.request.budget).toMatchObject({ maxItems: 8, maxTokens: 650, budgetMode: "wire" });
    expect(small.selectedSourceIds).toHaveLength(1);
    expect(small.requiredEvidenceDelivered).toBe(true);
    const roomy = structuredClone(constrained);
    roomy.request.budget = { tier: "custom", maxItems: 8, maxTokens: 10_000, budgetMode: "wire" };
    roomy.request.maxFrameTokens = 14_000;
    roomy.labels.maxTokens = 14_000;
    const large = observeContextSensitivityScenario(roomy, reference);
    expect(large.selectedSourceIds).toHaveLength(8);
    expect(large.frameTokens).toBeGreaterThan(small.frameTokens);
    expect(large.requiredEvidenceDelivered).toBe(true);
  });

  it("keeps source labels fixed when useful-history metadata is removed or given to a wrong source", () => {
    const original = byId("sensitivity-usage-backup-density-32");
    const withoutUsage = structuredClone(original);
    withoutUsage.dataset.overlay!.retrievalUsage = [];
    expect(observeContextSensitivityScenario(withoutUsage, tuning("usage-feedback", "reference")).metBar).toBe(false);
    const misdirected = structuredClone(original);
    const irrelevant = original.labels.graded!.find(label => label.grade === 0)!;
    misdirected.dataset.overlay!.retrievalUsage![0]!.sourceId = irrelevant.ref;
    expect(observeContextSensitivityScenario(misdirected, tuning("usage-feedback", "reference")).metBar).toBe(false);
    expect(misdirected.labels).toEqual(original.labels);
    expect(misdirected.corpusQuality!.evidence).toEqual(original.corpusQuality!.evidence);
    expect(auditCorpusQuality([misdirected]).status).toBe("REVIEWABLE");
  });

  it.each(requiredStrength)("severing $mechanism makes the $scenarioId strength claim fail", entry => {
    const scenario = byId(entry.scenarioId);
    const sever = entry.mechanism === "entity-anchor" ? { "retrieval.entityAnchorBoost": 0 } : { "retrieval.usageMaxBoost": 0 };
    // Four real frame compilations, each with the mechanism severed after its advertised arm.
    // No core mocks and no fabricated score rows: the classifier sees actual broken behavior.
    const observations = Object.fromEntries(CONTEXT_SENSITIVITY_ARMS.map(arm => [arm,
      observeContextSensitivityScenario(scenario, applyTuningOverrides(tuning(entry.mechanism, arm), sever, 0))
    ])) as Record<ContextSensitivityArm, ContextSensitivityObservation>;
    expect(classifyContextSensitivity(observations, "strength")).toBe("REFERENCE_SHORTFALL");
    expect(Object.values(observations).every(row => !row.requiredEvidenceDelivered)).toBe(true);
  });
});

describe("authority and coverage are separate from popularity", () => {
  it("excludes the popular retired statement and retains both applicable seed conditions at every strength", () => {
    for (const result of report.results.filter(row => row.role === "authority-guard")) {
      expect(result.verdict).toBe("AUTHORITY_PRESERVED");
      for (const observation of Object.values(result.observations!)) {
        expect(observation.metBar).toBe(true);
        expect(observation.requiredEvidenceDelivered).toBe(true);
        expect(observation.forbiddenSources).toEqual([]);
      }
    }
    const both = report.results.find(row => row.scenarioId === "sensitivity-authority-seed-conditions")!;
    expect(both.observations!.reference.requiredSources).toHaveLength(2);
  });

  it("fails the authority claim when admission/demotion are severed, even with a large usage count", () => {
    const scenario = byId("sensitivity-authority-popular-retired");
    const observations = Object.fromEntries(CONTEXT_SENSITIVITY_ARMS.map(arm => [arm,
      observeContextSensitivityScenario(scenario, applyTuningOverrides(tuning("usage-feedback", arm), {
        "retrieval.explicitSupersessionDropEnabled": 0,
        "retrieval.authorityDemotionEnabled": 0
      }, 0))
    ])) as Record<ContextSensitivityArm, ContextSensitivityObservation>;
    expect(classifyContextSensitivity(observations, "authority-guard")).toBe("AUTHORITY_VIOLATED");
    expect(observations.reference.forbiddenSources).toHaveLength(1);
    expect(observations.reference.metBar).toBe(false);
  });

  it("marks an omitted hard characterization as incomplete instead of borrowing the healthy strength checks", () => {
    const missing = runContextSensitivity({ scenarios: scenarios.filter(scenario => scenario.scenarioId !== "sensitivity-entity-sqlite-spelling") });
    expect(missing.status).toBe("INCOMPLETE");
    expect(missing.passed).toBe(false);
    expect(missing.results.find(row => row.scenarioId === "sensitivity-entity-sqlite-spelling")!.verdict).toBe("MISSING_SCENARIO");
    expect(missing.results.filter(row => row.role === "strength").every(row => row.passed)).toBe(true);
  });

  it("preserves an executed strength failure even when another case is missing", () => {
    const damaged = structuredClone(scenarios).filter(scenario => scenario.scenarioId !== "sensitivity-entity-sqlite-spelling");
    damaged.find(scenario => scenario.scenarioId === "sensitivity-usage-backup-density-32")!.dataset.overlay!.retrievalUsage = [];
    const result = runContextSensitivity({ scenarios: damaged });
    expect(result.status).toBe("FAIL");
    expect(result.passed).toBe(false);
    expect(result.results.find(row => row.scenarioId === "sensitivity-usage-backup-density-32")!.verdict).toBe("REFERENCE_SHORTFALL");
    expect(result.results.find(row => row.scenarioId === "sensitivity-entity-sqlite-spelling")!.verdict).toBe("MISSING_SCENARIO");
  });

  it("refuses a lowered scenario bar and a source-body change without new adjudication", () => {
    const invalid = structuredClone(scenarios);
    invalid[0]!.minScore = 0.1;
    invalid[1]!.dataset.overlay!.memories!.find(row => row.id === invalid[1]!.labels.mustInclude![0]!.ref)!.content += " altered";
    const result = runContextSensitivity({ scenarios: invalid });
    expect(result.status).toBe("INCOMPLETE");
    expect(result.passed).toBe(false);
    expect(result.results.filter(row => row.verdict === "INVALID_SCENARIO")).toHaveLength(2);
    expect(result.corpusQuality.issues.some(issue => issue.code === "EVIDENCE_CONTENT_MISMATCH")).toBe(true);
  });
});
