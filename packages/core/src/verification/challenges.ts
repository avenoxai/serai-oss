/**
 * Native adaptation of Orvant engine/orvant_op/mimar/kusurlu.py:261,325,352.
 * Copyright (c) 2026 Orvant contributors; MIT notice in this package's NOTICE.
 * Observations are supplied by an already-authorized runner, not attested by this evaluator.
 */
export type VerifierOutcome = "pass" | "behavioral-reject" | "verifier-error" | "skipped";
export interface VerifierChallengeScope { workspaceId: string; projectId: string }
export interface VerifierChallengeCase extends VerifierChallengeScope {
  id: string;
  criterionId: string;
  inputDigest: string;
  verifierDigest: string;
  expected: "pass" | "behavioral-reject";
  required: boolean;
  applicable: boolean;
}
export interface VerifierObservation extends VerifierChallengeScope {
  caseId: string;
  inputDigest: string;
  verifierDigest: string;
  outcome: VerifierOutcome;
  /** Bounded references to check evidence, never command output or fixture bodies. */
  evidence: string[];
}
export interface VerifierChallengeInput extends VerifierChallengeScope {
  criterionIds: string[];
  verifierDigest: string;
  cases: VerifierChallengeCase[];
  observations: VerifierObservation[];
}
export interface VerifierSensitivityReport {
  verdict: "sensitive" | "weak" | "unproven";
  admitted: boolean;
  coverage: {
    requiredReferences: number;
    passedReferences: number;
    applicableNegatives: number;
    rejectedNegatives: number;
  };
  /** Codes only: foreign-scope evidence and caller contents never enter the report. */
  issues: string[];
}
const MAX_CASES = 256;
const identifier = (value: unknown): value is string =>
  typeof value === "string" && value.length <= 128 && value.trim().length > 0;
const digest = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const record = (value: unknown): value is Record<string, unknown> =>
  Boolean(value && typeof value === "object" && !Array.isArray(value));

/** Pure, bounded sensitivity admission; no execution, persistence, permission or promotion effects. */
export function evaluateVerifierChallenges(input: VerifierChallengeInput): VerifierSensitivityReport {
  const coverage = { requiredReferences: 0, passedReferences: 0, applicableNegatives: 0, rejectedNegatives: 0 };
  const issues = new Set<string>();
  let unproven = false;
  let weak = false;
  const fail = (code: string) => { issues.add(code); unproven = true; };
  const report = (): VerifierSensitivityReport => ({
    verdict: unproven ? "unproven" : weak ? "weak" : "sensitive",
    admitted: !unproven && !weak,
    coverage,
    issues: [...issues].sort()
  });
  if (!record(input) || !identifier(input.workspaceId) || !identifier(input.projectId) ||
    !digest(input.verifierDigest) || !Array.isArray(input.criterionIds) || input.criterionIds.length === 0 ||
    input.criterionIds.length > MAX_CASES || !input.criterionIds.every(identifier) ||
    new Set(input.criterionIds).size !== input.criterionIds.length ||
    !Array.isArray(input.cases) || input.cases.length > MAX_CASES ||
    !Array.isArray(input.observations) || input.observations.length > MAX_CASES) {
    fail("malformed-input"); return report();
  }
  const scoped = (value: VerifierChallengeScope) => value.workspaceId === input.workspaceId && value.projectId === input.projectId;
  const criteria = new Set(input.criterionIds);
  const cases = new Map<string, VerifierChallengeCase>();
  const observations = new Map<string, VerifierObservation>();
  for (const c of input.cases) {
    if (!record(c) || !identifier(c.id) || !identifier(c.criterionId) || !digest(c.inputDigest) ||
      !digest(c.verifierDigest) || !["pass", "behavioral-reject"].includes(c.expected) ||
      typeof c.required !== "boolean" || typeof c.applicable !== "boolean") {
      fail("malformed-case"); continue;
    }
    if (!scoped(c)) { fail("case-scope-mismatch"); continue; }
    if (!criteria.has(c.criterionId)) { fail("unknown-criterion"); continue; }
    if (c.verifierDigest !== input.verifierDigest) { fail("verifier-digest-mismatch"); continue; }
    if (cases.has(c.id)) { fail("duplicate-case-id"); continue; }
    cases.set(c.id, c);
  }
  for (const o of input.observations) {
    if (!record(o) || !identifier(o.caseId) || !digest(o.inputDigest) || !digest(o.verifierDigest) ||
      !["pass", "behavioral-reject", "verifier-error", "skipped"].includes(o.outcome) ||
      !Array.isArray(o.evidence) || o.evidence.length > 10 ||
      !o.evidence.every((e) => typeof e === "string" && e.trim().length > 0 && e.length <= 256)) {
      fail("malformed-observation"); continue;
    }
    if (!scoped(o)) { fail("observation-scope-mismatch"); continue; }
    if (!cases.has(o.caseId)) { fail("unknown-observation"); continue; }
    if (observations.has(o.caseId)) { fail("duplicate-observation"); continue; }
    observations.set(o.caseId, o);
  }
  const referenceCriteria = new Set<string>();
  const negativeCriteria = new Set<string>();
  for (const c of cases.values()) {
    const requiredReference = c.expected === "pass" && c.required;
    if (requiredReference) { coverage.requiredReferences++; referenceCriteria.add(c.criterionId); }
    if (c.expected === "behavioral-reject" && c.applicable) {
      coverage.applicableNegatives++; negativeCriteria.add(c.criterionId);
    }
    const o = observations.get(c.id);
    // Even excluded/optional observations cannot smuggle stale verifier or input bytes.
    if (o && (o.inputDigest !== c.inputDigest || o.verifierDigest !== c.verifierDigest)) {
      fail("observation-digest-mismatch"); continue;
    }
    if (!c.applicable) {
      if (requiredReference) fail("inapplicable-required-reference");
      continue;
    }
    if (!c.required && c.expected === "pass") continue;
    if (!o) { fail("missing-observation"); continue; }
    if (o.outcome === "verifier-error" || o.outcome === "skipped") { fail(o.outcome); continue; }
    if (o.evidence.length === 0) { fail("missing-evidence"); continue; }
    if (requiredReference) {
      if (o.outcome === "pass") coverage.passedReferences++;
      else fail("valid-reference-rejected");
    } else if (o.outcome === "behavioral-reject") coverage.rejectedNegatives++;
    else { weak = true; issues.add("negative-passed"); }
  }
  for (const criterionId of criteria) {
    if (!referenceCriteria.has(criterionId)) fail("missing-reference-coverage");
    if (!negativeCriteria.has(criterionId)) fail("missing-negative-coverage");
  }
  return report();
}
