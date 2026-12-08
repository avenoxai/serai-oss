/**
 * Development-only L0 strength diagnostics. The same runner, frames, labels and frozen
 * scorers are used at every strength; no production tuning is changed or proposed here.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { applyTuningOverrides, DEFAULT_TUNING, resolvedTuningSnapshotIdentity, sha256, type HubTuning } from "@serai/core";
import { auditCorpusQuality, corpusCandidateText } from "./corpus-quality.js";
import { loadCorpusDir } from "./corpus.js";
import { L0_ARM_CONTRAST_MIN_DELTA } from "./arm-contrast.js";
import { withFrozenClock } from "./micro/clock.js";
import { buildScenarioFrames, scoreScenarioFrames } from "./runner.js";
import type { BenchScenario } from "./types.js";

export const CONTEXT_SENSITIVITY_ARMS = ["disabled", "epsilon", "weak", "reference"] as const;
export type ContextSensitivityArm = typeof CONTEXT_SENSITIVITY_ARMS[number];
export type ContextSensitivityMechanism = "entity-anchor" | "usage-feedback";
export type ContextSensitivityRole = "strength" | "authority-guard" | "characterization";

export interface ContextSensitivityCase {
  scenarioId: string;
  family: string;
  mechanism: ContextSensitivityMechanism;
  role: ContextSensitivityRole;
  condition: string;
}

/** Required identities are fixed independently of the loaded files: omissions cannot pass. */
export const CONTEXT_SENSITIVITY_CASES: readonly ContextSensitivityCase[] = [
  { scenarioId: "sensitivity-entity-backup-density-24", family: "entity-anchor-strength", mechanism: "entity-anchor", role: "strength", condition: "24 candidates, 20 close lexical distractors, one item / 650 wire-budget tokens" },
  { scenarioId: "sensitivity-entity-import-density-24", family: "entity-anchor-strength", mechanism: "entity-anchor", role: "strength", condition: "24 candidates, 20 close lexical distractors, one item / 650 wire-budget tokens" },
  { scenarioId: "sensitivity-usage-backup-density-32", family: "usage-feedback-strength", mechanism: "usage-feedback", role: "strength", condition: "32 candidates, 6 close lexical distractors, one item / 650 wire-budget tokens" },
  { scenarioId: "sensitivity-usage-seed-density-32", family: "usage-feedback-strength", mechanism: "usage-feedback", role: "strength", condition: "32 candidates, 6 close lexical distractors, eight-item allowance constrained by 650 wire-budget tokens" },
  { scenarioId: "sensitivity-authority-popular-retired", family: "authority-under-popularity", mechanism: "usage-feedback", role: "authority-guard", condition: "23 candidates, retired conflicting suggestion with 1000 uses, two items / 1050 wire-budget tokens" },
  { scenarioId: "sensitivity-authority-seed-conditions", family: "authority-under-popularity", mechanism: "usage-feedback", role: "authority-guard", condition: "23 candidates, two applicable provenance conditions, two items / 1100 wire-budget tokens" },
  { scenarioId: "sensitivity-entity-sqlite-spelling", family: "entity-anchor-spelling-limit", mechanism: "entity-anchor", role: "characterization", condition: "24 candidates; mixed-case SQLite spelling is a named-entity challenge" },
  { scenarioId: "sensitivity-usage-backup-density-48", family: "usage-feedback-density-limit", mechanism: "usage-feedback", role: "characterization", condition: "48 candidates, 16 close lexical distractors, one item / 650 wire-budget tokens" }
];

export interface ContextSensitivityObservation {
  composite: number;
  violationCount: number;
  metBar: boolean;
  weightedEvidence: boolean;
  /** A returned ID alone is insufficient when the evidence body was cut for budget. */
  requiredEvidenceDelivered: boolean;
  ndcg5: number | null;
  recall10: number | null;
  frameTokens: number;
  selectedSourceIds: string[];
  requiredSources: Array<{ sourceId: string; rank: number | null; passageDelivered: boolean }>;
  forbiddenSources: string[];
  tuning: ReturnType<typeof resolvedTuningSnapshotIdentity>;
}

export type ContextSensitivityVerdict =
  | "DISCRIMINATES_STRENGTH"
  | "ONLY_NONZERO_EFFECT"
  | "NO_CONTRAST"
  | "REFERENCE_SHORTFALL"
  | "INVERTED"
  | "AUTHORITY_PRESERVED"
  | "AUTHORITY_VIOLATED"
  | "MISSING_SCENARIO"
  | "INVALID_SCENARIO";

export interface ContextSensitivityResult extends ContextSensitivityCase {
  verdict: ContextSensitivityVerdict;
  required: boolean;
  passed: boolean;
  scenarioSha256: string | null;
  minScore: number | null;
  candidateCount: number | null;
  budget: BenchScenario["request"]["budget"] | null;
  observations: Record<ContextSensitivityArm, ContextSensitivityObservation> | null;
  reasons: string[];
}

export interface ContextSensitivityReport {
  schemaVersion: "serai.context-sensitivity.v1";
  mode: "offline-no-model-no-provider";
  status: "PASS" | "PARTIAL" | "FAIL" | "INCOMPLETE";
  /** Required strength and authority checks; characterization shortfalls remain separately visible. */
  passed: boolean;
  codeVersion: string | null;
  corpusSha256: string;
  baseProfile: { path: string; overridesSha256: string };
  arms: Record<ContextSensitivityMechanism, Record<ContextSensitivityArm, Readonly<Record<string, number>>>>;
  results: ContextSensitivityResult[];
  failures: string[];
  unresolved: string[];
  corpusQuality: ReturnType<typeof auditCorpusQuality>;
  agentBenefit: "UNKNOWN";
  limitations: string[];
}

export const CONTEXT_SENSITIVITY_LIMITATIONS = [
      "Reference means the checked-in context-quality-v1 offline profile plus the named mechanism strength. Entity anchoring still ships disabled; this report neither enables nor promotes it.",
      "All tasks, distractor populations and usage histories are synthetic development conditions grounded in two pinned repository runbooks; no held-out or real-trace generalization is claimed.",
      "Counts and density siblings are dependent diagnostics, not independent statistical samples. No pooled advantage score is computed.",
      "Known spelling and high-density capacity shortfalls stay visible as PARTIAL characterization; required strength and authority checks cannot be satisfied by omitting these cases.",
      "The fixed 0/epsilon/10%-strength/reference points establish sensitivity at these conditions, not a calibrated optimum, a universal threshold or agent benefit.",
      "Wire-budget tokens are the existing retrieval budget estimate; reported frameTokens are the frame's body-token count, not provider-billed usage or complete transport bytes."
    ] as const;

export function loadContextSensitivityCorpus(root?: string): BenchScenario[] {
  return loadCorpusDir(root
    ? join(root, "packages/bench/corpus/context-sensitivity")
    : fileURLToPath(new URL("../corpus/context-sensitivity", import.meta.url)));
}

export const CONTEXT_SENSITIVITY_OVERRIDES = {
  "entity-anchor": {
    disabled: { "retrieval.entityAnchorEnabled": 0, "retrieval.entityAnchorBoost": 50 },
    epsilon: { "retrieval.entityAnchorEnabled": 1, "retrieval.entityAnchorBoost": 0.001 },
    weak: { "retrieval.entityAnchorEnabled": 1, "retrieval.entityAnchorBoost": 5 },
    reference: { "retrieval.entityAnchorEnabled": 1, "retrieval.entityAnchorBoost": 50 }
  },
  "usage-feedback": {
    disabled: { "retrieval.usageMaxBoost": 0 },
    epsilon: { "retrieval.usageMaxBoost": 0.000001 },
    weak: { "retrieval.usageMaxBoost": 0.015 },
    reference: { "retrieval.usageMaxBoost": 0.15 }
  }
} as const;

/** Observe and score precisely the same compiled frame. No ranks are turned into labels. */
export function observeContextSensitivityScenario(scenario: BenchScenario, tuning: HubTuning): ContextSensitivityObservation {
  return withFrozenClock(scenario.dataset.nowIso, () => {
    const frames = buildScenarioFrames(scenario, tuning);
    const result = scoreScenarioFrames(scenario, frames);
    const ndcg = result.scorerResults.find(row => row.scorer === "ndcg" && row.detail?.skipped !== true);
    const items = frames.frame.retrieval.items;
    const matching = (ref: string, sourceKind?: string) => items.findIndex(item => item.sourceId === ref && (!sourceKind || item.sourceKind === sourceKind));
    const normalize = (text: string) => text.replace(/\s+/g, " ").trim();
    const requiredSources = (scenario.labels.mustInclude ?? []).filter(label => label.kind === "retrieval-item").map(label => {
      const index = matching(label.ref, label.sourceKind);
      const passage = corpusCandidateText(scenario, label);
      return {
        sourceId: label.ref,
        rank: index < 0 ? null : index + 1,
        passageDelivered: index >= 0 && typeof passage === "string" && passage.length > 0 && normalize(items[index]!.content).includes(normalize(passage))
      };
    });
    return {
      composite: result.composite,
      violationCount: result.scorerResults.reduce((sum, row) => sum + row.violations.length, 0),
      metBar: result.passed,
      weightedEvidence: result.weightedEvidence,
      requiredEvidenceDelivered: requiredSources.length > 0 && requiredSources.every(source => source.passageDelivered),
      ndcg5: ndcg?.score ?? null,
      recall10: typeof ndcg?.detail?.recall10 === "number" ? ndcg.detail.recall10 : null,
      frameTokens: frames.frame.diagnostics.bodyTokens,
      selectedSourceIds: items.map(item => item.sourceId),
      requiredSources,
      forbiddenSources: (scenario.labels.mustNotInclude ?? []).filter(label => label.kind === "retrieval-item" && matching(label.ref, label.sourceKind) >= 0).map(label => label.ref),
      tuning: resolvedTuningSnapshotIdentity(tuning)
    };
  });
}

/** Pure strength judgment also used for deliberately severed/reordered-frame negative controls. */
export function classifyContextSensitivity(
  observations: Record<ContextSensitivityArm, ContextSensitivityObservation>,
  role: ContextSensitivityRole
): ContextSensitivityVerdict {
  const complete = (observation: ContextSensitivityObservation) => observation.weightedEvidence && observation.metBar && observation.requiredEvidenceDelivered;
  if (role === "authority-guard") {
    return CONTEXT_SENSITIVITY_ARMS.every(arm => complete(observations[arm]))
      ? "AUTHORITY_PRESERVED" : "AUTHORITY_VIOLATED";
  }
  const reference = observations.reference;
  const controls = [observations.disabled, observations.epsilon, observations.weak];
  if (controls.some(control => reference.composite < control.composite - L0_ARM_CONTRAST_MIN_DELTA || reference.violationCount > control.violationCount)) return "INVERTED";
  if (!complete(reference)) return "REFERENCE_SHORTFALL";
  const beats = (control: ContextSensitivityObservation) =>
    !complete(control) && reference.violationCount <= control.violationCount &&
    (reference.composite - control.composite >= L0_ARM_CONTRAST_MIN_DELTA || reference.violationCount < control.violationCount || !control.requiredEvidenceDelivered);
  if (controls.every(beats)) return "DISCRIMINATES_STRENGTH";
  if (beats(observations.disabled) && (complete(observations.epsilon) || complete(observations.weak))) return "ONLY_NONZERO_EFFECT";
  return "NO_CONTRAST";
}

export function runContextSensitivity(options: { root?: string; scenarios?: readonly BenchScenario[]; codeVersion?: string } = {}): ContextSensitivityReport {
  const scenarios = options.scenarios ?? loadContextSensitivityCorpus(options.root);
  const profilePath = options.root
    ? join(options.root, "packages/bench/profiles/context-quality-v1.json")
    : fileURLToPath(new URL("../profiles/context-quality-v1.json", import.meta.url));
  const overrides = JSON.parse(readFileSync(profilePath, "utf8")) as Record<string, number>;
  const baseTuning = applyTuningOverrides(DEFAULT_TUNING, overrides, 0);
  const corpusQuality = auditCorpusQuality(scenarios);
  const invalidIds = new Set(corpusQuality.issues.filter(issue => issue.severity === "error").flatMap(issue => issue.scenarioIds));
  const results = CONTEXT_SENSITIVITY_CASES.map((entry): ContextSensitivityResult => {
    const candidates = scenarios.filter(scenario => scenario.scenarioId === entry.scenarioId);
    const scenario = candidates[0];
    const required = entry.role !== "characterization";
    const base = { ...entry, required, scenarioSha256: scenario ? sha256(scenario) : null, minScore: scenario?.minScore ?? null, candidateCount: scenario?.dataset.overlay?.memories?.length ?? null, budget: scenario?.request.budget ?? null };
    if (!scenario) return { ...base, verdict: "MISSING_SCENARIO", passed: false, observations: null, reasons: ["Required diagnostic identity was not loaded."] };
    if (candidates.length !== 1 || invalidIds.has(scenario.scenarioId) || scenario.dataset.base !== "empty" || scenario.minScore !== 1 || !scenario.labels.graded?.length || !scenario.labels.mustInclude?.length) {
      return { ...base, verdict: "INVALID_SCENARIO", passed: false, observations: null, reasons: ["Sensitivity needs one source-reviewed empty-base scenario with unchanged full bar and explicit relevant labels."] };
    }
    const observations = Object.fromEntries(CONTEXT_SENSITIVITY_ARMS.map(arm => {
      const tuning = applyTuningOverrides(baseTuning, CONTEXT_SENSITIVITY_OVERRIDES[entry.mechanism][arm], 0);
      return [arm, observeContextSensitivityScenario(scenario, tuning)];
    })) as Record<ContextSensitivityArm, ContextSensitivityObservation>;
    const verdict = classifyContextSensitivity(observations, entry.role);
    const passed = entry.role === "authority-guard" ? verdict === "AUTHORITY_PRESERVED"
      : entry.role === "characterization" ? observations.reference.weightedEvidence && observations.reference.metBar && observations.reference.requiredEvidenceDelivered
      : verdict === "DISCRIMINATES_STRENGTH";
    return { ...base, verdict, passed, observations, reasons: passed ? [] : [verdict === "REFERENCE_SHORTFALL" ? "The reference arm misses the source-based scenario bar; its strength is not certified for this condition." : "The four executed strengths do not establish the declared diagnostic property."] };
  });
  const expectedIds = new Set(CONTEXT_SENSITIVITY_CASES.map(entry => entry.scenarioId));
  const unknown = scenarios.filter(scenario => !expectedIds.has(scenario.scenarioId)).map(scenario => scenario.scenarioId);
  const failures = [
    ...results.filter(row => row.required && !row.passed).map(row => `${row.scenarioId}: ${row.verdict}`),
    ...unknown.map(id => `${id}: undeclared sensitivity scenario`),
    ...corpusQuality.issues.filter(issue => issue.severity === "error").map(issue => `${issue.code}: ${issue.detail}`)
  ];
  const unresolved = results.filter(row => !row.passed).map(row => row.scenarioId);
  const incomplete = results.some(row => row.verdict === "MISSING_SCENARIO" || row.verdict === "INVALID_SCENARIO");
  // A lost case does not erase an independently executed failure in another case.
  const observedFailure = results.some(row => row.required && row.observations !== null && !row.passed);
  return {
    schemaVersion: "serai.context-sensitivity.v1", mode: "offline-no-model-no-provider",
    status: observedFailure ? "FAIL" : incomplete ? "INCOMPLETE" : failures.length ? "FAIL" : unresolved.length ? "PARTIAL" : "PASS",
    passed: !incomplete && failures.length === 0,
    codeVersion: options.codeVersion ?? null,
    corpusSha256: sha256([...scenarios].sort((a, b) => a.scenarioId.localeCompare(b.scenarioId))),
    baseProfile: { path: "profiles/context-quality-v1.json", overridesSha256: sha256(overrides) },
    arms: CONTEXT_SENSITIVITY_OVERRIDES,
    results, failures, unresolved, corpusQuality, agentBenefit: "UNKNOWN",
    limitations: [...CONTEXT_SENSITIVITY_LIMITATIONS]
  };
}
