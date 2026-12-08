import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { loadCorpusDir } from "../src/corpus.js";
import { auditCorpusQuality, corpusScenarioFingerprint } from "../src/corpus-quality.js";
import { buildScenarioDataset, buildScenarioFrames, runCorpus } from "../src/runner.js";
import { withFrozenClock } from "../src/micro/clock.js";
import type { BenchScenario } from "../src/types.js";
import { SOURCE_HELD_OUT_SCENARIO_IDS, sourceHeldOutCoverage } from "../src/source-held-out.js";

const dir = fileURLToPath(new URL("../corpus/source-held-out", import.meta.url));
const publicDir = fileURLToPath(new URL("../corpus/public", import.meta.url));
const generatedDir = fileURLToPath(new URL("../corpus/generated", import.meta.url));
const fixtures = loadCorpusDir(dir);
const clone = (scenario = fixtures[0]!): BenchScenario => structuredClone(scenario);
const codes = (scenarios: BenchScenario[]): string[] => auditCorpusQuality(scenarios).issues.map((issue) => issue.code);
const temporary: string[] = [];
const reload = (scenario: BenchScenario): BenchScenario[] => {
  const path = mkdtempSync(join(tmpdir(), "serai-corpus-quality-"));
  temporary.push(path);
  writeFileSync(join(path, "case.json"), JSON.stringify(scenario));
  return loadCorpusDir(path);
};
afterEach(() => temporary.splice(0).forEach((path) => rmSync(path, { recursive: true, force: true })));

describe("source-held-out corpus", () => {
  it("adds twelve authored tasks from eight primary documents without inherited demo evidence", () => {
    const audit = auditCorpusQuality(fixtures);
    expect(audit.status).toBe("REVIEWABLE");
    expect(audit.issues).toEqual([]);
    expect(fixtures.map((scenario) => scenario.scenarioId)).toEqual(SOURCE_HELD_OUT_SCENARIO_IDS);
    expect(audit.counts).toEqual({ total: 12, sourceBackedScenarios: 12, emptyDataset: 12, demoDataset: 0,
      heldOutScenarios: 12, heldOutEligibleScenarios: 12, uniqueSourceDocuments: 8, uniqueSourceGroups: 7,
      templateFamilies: 0, realTrace: 0, unreviewed: 0 });
    for (const scenario of fixtures) {
      const dataset = buildScenarioDataset(scenario);
      expect(dataset.workspaces.map((row) => row.id)).toEqual([scenario.request.workspaceId]);
      expect(dataset.projects.map((row) => row.id)).toEqual([scenario.request.projectId]);
      expect(dataset.actors.map((row) => row.id)).toEqual([scenario.request.actorId]);
      expect(dataset.memories).toHaveLength(4);
      expect(dataset.skills).toEqual([]);
      expect(dataset.receipts).toEqual([]);
      expect(dataset.retrievalUsage).toEqual([]);
      expect(scenario.minScore).toBe(1);
    }
  });

  it("does not let an admitted subset inherit complete holdout coverage", () => {
    expect(sourceHeldOutCoverage(fixtures.map((scenario) => scenario.scenarioId)).complete).toBe(true);
    const partial = sourceHeldOutCoverage(fixtures.slice(1).map((scenario) => scenario.scenarioId));
    expect(partial.complete).toBe(false);
    expect(partial.missingScenarioIds).toEqual([SOURCE_HELD_OUT_SCENARIO_IDS[0]]);
    expect(sourceHeldOutCoverage([...SOURCE_HELD_OUT_SCENARIO_IDS, SOURCE_HELD_OUT_SCENARIO_IDS[0]]).duplicateScenarioIds).toEqual([SOURCE_HELD_OUT_SCENARIO_IDS[0]]);
    expect(sourceHeldOutCoverage([...SOURCE_HELD_OUT_SCENARIO_IDS, "foreign-case"]).unexpectedScenarioIds).toEqual(["foreign-case"]);
  });

  it("keeps evidence of uncertainty distinct from a proof that an agent abstained", () => {
    const cases = fixtures.filter((scenario) => scenario.answerability === "insufficient");
    expect(cases.map((scenario) => scenario.scenarioId)).toEqual([
      "heldout-http-post-uncertainty", "heldout-json-duplicate-uncertainty"
    ]);
    expect(cases.every((scenario) => scenario.contextUseMode === "should-abstain")).toBe(true);
    expect(cases.every((scenario) => scenario.corpusQuality?.limitations.some((limit) => limit.includes("does not prove agent abstention")))).toBe(true);
  });

  it("keeps label metadata out of the compiled evidence", () => {
    const scenario = clone();
    const withoutReview = clone(scenario);
    delete withoutReview.corpusQuality;
    const [withMetadata, withoutMetadata] = withFrozenClock(scenario.dataset.nowIso, () => [
      buildScenarioFrames(scenario).frame,
      buildScenarioFrames(withoutReview).frame
    ]);
    expect(withMetadata).toEqual(withoutMetadata);
    const rendered = JSON.stringify(withMetadata);
    expect(rendered).not.toContain("source-first");
    expect(rendered).not.toContain("contentSha256");
    expect(rendered).not.toContain("held-out");
  });

  it("reports strict source-first failures without converting them into expected gaps", () => {
    const result = runCorpus(fixtures, { scoredAt: "2026-10-09T00:00:00.000Z" });
    expect(result.status).toBe("SCORED");
    expect(result.scoredScenarioCount).toBe(12);
    expect(result.knownGapCount).toBe(0);
    expect(result.knownGaps.breaches).toEqual([]);
    // No per-case outcome pins: an improvement may pass. The independent label set and strict
    // bars are fixed; every failure must be retained and every reported pass must meet its bar.
    expect(result.failures).toHaveLength(result.results.filter((row) => !row.passed).length);
    for (const row of result.results) expect(row.passed).toBe(row.composite === 1 && row.scorerResults.every((scorer) => scorer.violations.length === 0));
  });
});

describe("corpus quality admission", () => {
  it("does not certify absence as reviewable", () => {
    const report = auditCorpusQuality([]);
    expect(report.status).toBe("LIMITED");
    expect(report.counts.heldOutEligibleScenarios).toBe(0);
    expect(report.issues).toEqual([expect.objectContaining({ code: "NO_CORPUS_EVIDENCE" })]);
  });

  it("keeps old labels intact while exposing unknown independence and generator families", () => {
    const publicCases = loadCorpusDir(publicDir);
    const generated = loadCorpusDir(generatedDir);
    const report = auditCorpusQuality([...publicCases, ...generated, ...fixtures]);
    expect(publicCases).toHaveLength(38);
    expect(report.status).toBe("LIMITED");
    expect(report.counts.unreviewed).toBe(publicCases.length + generated.length);
    expect(report.counts.heldOutEligibleScenarios).toBe(12);
    expect(report.templateFamilies).toHaveLength(6);
    expect(report.templateFamilies.every((family) => family.scenarioIds.length === 3)).toBe(true);
    expect(report.issues.some((issue) => issue.code === "UNREVIEWED_INDEPENDENCE")).toBe(true);
    expect(report.issues.filter((issue) => issue.severity === "error")).toEqual([]);
  });

  it("requires independent scopes and refuses inheriting the demo under a source-backed declaration", () => {
    const missing = clone();
    delete missing.request.workspaceId;
    expect(() => reload(missing)).toThrow(/request.workspaceId must be a non-empty string/);
    const foreign = clone();
    foreign.dataset.overlay!.actors![0]!.workspaceId = "another-workspace";
    expect(() => reload(foreign)).toThrow(/identity row must belong to request.workspaceId/);
    const inherited = clone();
    inherited.dataset.base = "demo";
    expect(() => reload(inherited)).toThrow(/INHERITED_DEMO_EVIDENCE/);
  });

  it("binds the reviewed passage and rejects content drift, missing and ambiguous rows", () => {
    for (const mode of ["changed", "missing", "duplicate"] as const) {
      const scenario = clone();
      const ref = scenario.corpusQuality!.evidence[0]!.ref;
      const rows = scenario.dataset.overlay!.memories!;
      const index = rows.findIndex((row) => row.id === ref);
      if (mode === "changed") rows[index]!.content = "The source passage was replaced.";
      if (mode === "missing") rows.splice(index, 1);
      if (mode === "duplicate") rows.push(structuredClone(rows[index]!));
      expect(() => reload(scenario), mode).toThrow(/EVIDENCE_CONTENT_MISMATCH/);
    }
  });

  it("refuses labels sourced from the ranker, usage counts or constructed positive answers", () => {
    const rank = clone();
    (rank.corpusQuality! as unknown as { labelBasis: string }).labelBasis = "ranking-output";
    expect(() => reload(rank)).toThrow(/rank, usage and tuning output are not label evidence/);
    const selfCertifying = clone();
    const evidence = selfCertifying.corpusQuality!.evidence.find((entry) => entry.relevance === "direct")!;
    selfCertifying.corpusQuality!.sources.find((source) => source.id === evidence.sourceId)!.kind = "fixture";
    expect(() => reload(selfCertifying)).toThrow(/CIRCULAR_POSITIVE_LABEL/);
  });

  it("will not silently relabel a candidate or omit its source judgment", () => {
    const grade = clone();
    grade.labels.graded![0]!.grade = 0;
    expect(() => reload(grade)).toThrow(/LABEL_JUDGMENT_MISMATCH/);
    const evidence = clone();
    evidence.corpusQuality!.evidence.pop();
    expect(() => reload(evidence)).toThrow(/MISSING_LABEL_EVIDENCE/);
  });

  it("refuses duplicate grades that would override an independently irrelevant JCS note", () => {
    const scenario = clone(fixtures.find((item) => item.scenarioId === "heldout-jcs-property-order")!);
    const irrelevant = scenario.labels.graded!.find((label) => label.grade === 0)!;
    // The frozen nDCG scorer uses the maximum grade across matching labels. The audit must
    // inspect all matches: checking only the first would approve this effective relabeling.
    scenario.labels.graded!.push({ ...irrelevant, grade: 3 });
    const report = auditCorpusQuality([scenario]);
    expect(report.status).toBe("INVALID");
    expect(report.issues.map((issue) => issue.code)).toEqual(expect.arrayContaining(["DUPLICATE_GRADED_LABEL", "LABEL_JUDGMENT_MISMATCH"]));
    expect(report.counts.heldOutEligibleScenarios).toBe(0);
    expect(() => reload(scenario)).toThrow(/DUPLICATE_GRADED_LABEL/);

    const repeated = clone();
    repeated.labels.graded!.push(structuredClone(repeated.labels.graded![0]!));
    expect(() => reload(repeated)).toThrow(/DUPLICATE_GRADED_LABEL/);
  });

  it("rejects label shortcuts in nested metadata and exact answer IDs in the query", () => {
    const marked = clone();
    const row = marked.dataset.overlay!.memories![0]!;
    Object.assign(row, { metadata: { audit: [{ nested: { isGold: true } }] } });
    expect(() => reload(marked)).toThrow(/LABEL_SHORTCUT/);
    const named = clone();
    named.request.task += ` Select ${named.labels.mustInclude![0]!.ref}.`;
    expect(() => reload(named)).toThrow(/LABEL_SHORTCUT/);
  });

  it("does not derive labels from usage, confidence, timestamps or insertion order", () => {
    const scenario = clone();
    const before = structuredClone(scenario.labels);
    scenario.dataset.overlay!.memories!.reverse();
    scenario.dataset.overlay!.memories!.forEach((row, index) => { row.confidence = index === 0 ? 0.2 : 0.8; });
    scenario.dataset.overlay!.retrievalUsage = [{ id: "observed_usage", workspaceId: scenario.request.workspaceId!, projectId: scenario.request.projectId,
      scope: "project", sourceKind: "memories", sourceId: scenario.dataset.overlay!.memories![0]!.id, useCount: 100,
      lastUsedAt: scenario.dataset.nowIso, createdAt: scenario.dataset.nowIso, updatedAt: scenario.dataset.nowIso }];
    expect(auditCorpusQuality([scenario]).status).toBe("REVIEWABLE");
    expect(scenario.labels).toEqual(before);
    expect(reload(scenario)[0]!.labels).toEqual(before);
  });
});

describe("split and dependence falsification", () => {
  it("catches a shared source document across revisions and sections", () => {
    const dev = clone();
    dev.scenarioId = "development-shared-document";
    dev.corpusQuality!.split = "development";
    dev.scoringRole = "diagnostic";
    dev.request.task = "Inspect an alternative part of the specification.";
    for (const source of dev.corpusQuality!.sources.filter((source) => source.kind === "primary")) {
      source.revision = "different revision";
      source.uri += "#different-section";
    }
    expect(codes([fixtures[0]!, dev])).toContain("SOURCE_SPLIT_LEAKAGE");
    expect(auditCorpusQuality([fixtures[0]!, dev]).counts.heldOutEligibleScenarios).toBe(0);
  });

  it("recognizes RFC aliases and refuses to multiply a source with renamed groups", () => {
    const left = clone(); const right = clone();
    right.scenarioId = "alternate-source-spelling";
    right.request.task = "A distinct question over the same specification document.";
    right.corpusQuality!.sourceGroup = "renamed-lineage";
    right.corpusQuality!.sources.filter((source) => source.kind === "primary").forEach((source) => { source.uri = source.uri.replace("/rfc/", "/info/") + "/"; });
    const report = auditCorpusQuality([left, right]);
    expect(report.counts.uniqueSourceDocuments).toBe(1);
    expect(report.counts.uniqueSourceGroups).toBe(1);
  });

  it.each([
    "https://www.rfc-editor.org/rfc/rfc9110.txt",
    "https://www.rfc-editor.org/rfc/rfc9110.html",
    "https://www.rfc-editor.org/rfc/rfc9110.pdf",
    "https://www.rfc-editor.org/rfc/inline-errata/rfc9110.html",
    "https://datatracker.ietf.org/doc/html/rfc9110/",
    "https://www.ietf.org/rfc/rfc9110.txt",
    "https://httpwg.org/specs/rfc9110.html?view=full"
  ])("recognizes official RFC representations across splits: %s", (uri) => {
    const held = clone(fixtures.find((scenario) => scenario.scenarioId === "heldout-http-put-transport")!);
    const dev = clone(held);
    dev.scenarioId = "development-rfc-representation";
    dev.request.task = "Another question about the same HTTP standard.";
    dev.scoringRole = "diagnostic";
    dev.corpusQuality!.split = "development";
    dev.corpusQuality!.sourceGroup = "renamed-development-group";
    dev.corpusQuality!.sources.filter((source) => source.kind === "primary").forEach((source) => { source.uri = uri; });
    const report = auditCorpusQuality([held, dev]);
    expect(report.status).toBe("INVALID");
    expect(report.issues.map((issue) => issue.code)).toContain("SOURCE_SPLIT_LEAKAGE");
    expect(report.counts.uniqueSourceDocuments).toBe(1);
    expect(report.counts.heldOutEligibleScenarios).toBe(0);
  });

  it("rejects source lineage split leakage even between distinct source documents", () => {
    const held = clone(fixtures.find((scenario) => scenario.scenarioId === "heldout-http-put-transport")!);
    const dev = clone(fixtures.find((scenario) => scenario.scenarioId === "heldout-cache-revalidation")!);
    dev.corpusQuality!.split = "development";
    dev.scoringRole = "diagnostic";
    const report = auditCorpusQuality([held, dev]);
    expect(report.counts.uniqueSourceDocuments).toBe(2);
    expect(report.counts.uniqueSourceGroups).toBe(1);
    expect(report.issues).toEqual([expect.objectContaining({ code: "SOURCE_GROUP_SPLIT_LEAKAGE", severity: "error" })]);
    expect(report.status).toBe("INVALID");
    expect(report.counts.heldOutEligibleScenarios).toBe(0);
  });

  it("recognizes the same repository document at different immutable commits", () => {
    const left = clone(); const right = clone();
    right.scenarioId = "other-commit-source";
    right.request.task = "Review another section from an older checkout.";
    right.corpusQuality!.split = "development";
    right.scoringRole = "diagnostic";
    for (const [index, scenario] of [left, right].entries()) scenario.corpusQuality!.sources.filter((source) => source.kind === "primary").forEach((source) => {
      source.uri = `https://github.com/avenoxai/serai/blob/${String(index).repeat(40)}/docs/reference.md`;
    });
    expect(codes([left, right])).toContain("SOURCE_SPLIT_LEAKAGE");
    expect(auditCorpusQuality([left, right]).counts.uniqueSourceDocuments).toBe(1);
  });

  it("catches a primary source referenced by legacy development provenance", () => {
    const legacy = clone();
    legacy.scenarioId = "legacy-source-use";
    delete legacy.corpusQuality;
    legacy.scoringRole = "diagnostic";
    legacy.request.task = "An earlier development prompt.";
    expect(codes([fixtures[0]!, legacy])).toContain("SOURCE_SPLIT_LEAKAGE");
  });

  it("catches shared generator lineage even when sources and queries differ", () => {
    const dev = clone(fixtures[1]!);
    const held = clone(fixtures[0]!);
    dev.corpusQuality!.split = "development";
    dev.scoringRole = "diagnostic";
    dev.corpusQuality!.templateFamily = held.corpusQuality!.templateFamily = "one-authoring-template";
    expect(codes([dev, held])).toContain("TEMPLATE_SPLIT_LEAKAGE");
  });

  it("finds renamed and shuffled duplicate tasks, regardless of grades or budgets", () => {
    const left = clone();
    const right = clone();
    right.scenarioId = "renamed-case";
    right.title = "A new display title";
    right.dataset.overlay!.memories!.reverse();
    right.request.budget = { maxItems: 1, maxTokens: 100 };
    expect(corpusScenarioFingerprint(left)).toBe(corpusScenarioFingerprint(right));
    const report = auditCorpusQuality([left, right]);
    expect(report.duplicateClusters).toEqual([[left.scenarioId, right.scenarioId].sort()]);
    expect(report.status).toBe("INVALID");
    expect(report.counts.heldOutEligibleScenarios).toBe(0);
  });

  it("reports declared development variants as dependence rather than independent evidence", () => {
    const left = clone(); const right = clone();
    right.scenarioId = "budget-sibling";
    for (const item of [left, right]) { item.corpusQuality!.split = "development"; item.corpusQuality!.templateFamily = "budget-sweep"; item.scoringRole = "diagnostic"; }
    right.request.budget = { maxItems: 1 };
    const report = auditCorpusQuality([left, right]);
    expect(report.status).toBe("LIMITED");
    expect(report.issues).toEqual([expect.objectContaining({ code: "DUPLICATE_SCENARIO_CONTENT", severity: "warning" })]);
    expect(report.counts.uniqueSourceDocuments).toBe(1);
    expect(report.counts.templateFamilies).toBe(1);
  });

  it("flags a near-duplicate task padded with cosmetic text", () => {
    const left = clone(); const right = clone();
    right.scenarioId = "padded-case";
    right.request.task += " Please.";
    const report = auditCorpusQuality([left, right]);
    expect(report.status).toBe("LIMITED");
    expect(report.issues).toEqual([expect.objectContaining({ code: "NEAR_DUPLICATE_SCENARIO", severity: "warning" })]);
    expect(report.counts.heldOutEligibleScenarios).toBe(0);
  });
});
