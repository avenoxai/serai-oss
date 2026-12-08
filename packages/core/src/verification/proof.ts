/** Joined read-side proof. Host admission and observations are separate trust boundaries. */
import {
  compareVerificationManifests, verificationCacheKey, verificationCheckerDigest,
  type VerificationInputManifest
} from "./input-manifest.js";
import {
  evaluateVerifierChallenges, type VerifierChallengeCase, type VerifierChallengeInput,
  type VerifierSensitivityReport
} from "./challenges.js";

export interface RequiredVerifierCheck { criterionId: string; checkId: string }
export interface AdmittedVerifierCase extends RequiredVerifierCheck {
  id: string;
  /** An exact fixture file already present in the independently admitted base. */
  fixturePath: string;
  expected: "pass" | "behavioral-reject";
  required: boolean;
  applicable: boolean;
}

/**
 * The host resolves this from its current contract and independently reviewed challenge plan,
 * never from an executor/reviewer result or the JSON file being evaluated. Provenance references
 * must already have passed the host's scope, audience and independence checks. This pure API
 * cannot authenticate that resolution; the report deliberately calls it host-attested.
 */
export interface VerifierProofAdmission {
  expectedManifest: VerificationInputManifest;
  requiredChecks: RequiredVerifierCheck[];
  cases: AdmittedVerifierCase[];
  provenance: "host-attested-independent" | "self-authored" | "unavailable";
  provenanceRefs: string[];
}

export interface VerifierProofEvidence {
  before: VerificationInputManifest | null;
  after: VerificationInputManifest | null;
  challenges: VerifierChallengeInput | null;
}

export interface VerifierProofReport {
  schemaVersion: "serai.verifier-proof.v1";
  verdict: "supported" | "weak" | "unproven";
  /** No identity, sensitivity result or host attestation grants permission to land. */
  landingAuthority: false;
  identity: {
    status: "matched" | "drifted" | "unavailable";
    cacheKey: string | null;
    checkerDigest: string | null;
    driftFields: string[];
  };
  independence: "host-attested" | "self-authored" | "unavailable";
  observationProvenance: "host-observed" | "mismatch" | "unavailable";
  coverage: {
    scope: "admitted-cases-only" | "supplied-cases-only";
    requiredCriteria: number | null;
    requiredChecks: number | null;
    coveredChecks: number | null;
    admittedCases: number | null;
    provenanceReferences: number;
  };
  sensitivity: VerifierSensitivityReport;
  issues: string[];
  limitations: string[];
}

const MAX = 256;
const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const identifier = (value: unknown): value is string => typeof value === "string" &&
  value.length > 0 && value.length <= 128 && value === value.trim() && !/[\x00-\x1f\x7f]/.test(value);
const closed = (value: Record<string, unknown>, keys: readonly string[]) =>
  Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
const pair = (check: RequiredVerifierCheck) => JSON.stringify([check.criterionId, check.checkId]);
const sorted = (values: string[]) => [...values].sort();
const equalIds = (a: string[], b: string[]) => JSON.stringify(sorted(a)) === JSON.stringify(sorted(b));
class AdmissionError extends Error {
  constructor(readonly code: string) { super("Verifier proof admission is unavailable or invalid."); }
}
const refuse = (code: string): never => { throw new AdmissionError(code); };

/**
 * Build the exact independently required case set for an authorized host runner. This neither
 * executes a checker nor admits a caller. Base fixture bytes supply case digests, so candidate
 * files, a reclassified negative, or an omitted required check cannot become the baseline.
 */
export function buildAdmittedVerifierChallengePlan(admission: VerifierProofAdmission): VerifierChallengeInput {
  if (!record(admission) || !closed(admission,
    ["expectedManifest", "requiredChecks", "cases", "provenance", "provenanceRefs"])) refuse("malformed-admission");
  if (admission.provenance === "self-authored") refuse("self-authored-challenges");
  if (admission.provenance !== "host-attested-independent") refuse("independent-admission-unavailable");
  if (!Array.isArray(admission.provenanceRefs) || admission.provenanceRefs.length < 1 ||
    admission.provenanceRefs.length > 10 || !admission.provenanceRefs.every(identifier) ||
    new Set(admission.provenanceRefs).size !== admission.provenanceRefs.length) refuse("admission-provenance-unavailable");
  let verifierDigest: string;
  try { verifierDigest = verificationCheckerDigest(admission.expectedManifest); }
  catch { return refuse("invalid-admission-manifest"); }
  const manifest = admission.expectedManifest;
  if (manifest.files.some((file) => file.source !== (file.role === "input" ? "head" : "base"))) {
    refuse("checker-not-baseline-bound");
  }
  if (!Array.isArray(admission.requiredChecks) || admission.requiredChecks.length < 1 || admission.requiredChecks.length > MAX ||
    !Array.isArray(admission.cases) || admission.cases.length < 1 || admission.cases.length > MAX) refuse("malformed-admission");
  const required = new Set<string>();
  for (const check of admission.requiredChecks) {
    if (!record(check) || !closed(check, ["criterionId", "checkId"]) ||
      !identifier(check.criterionId) || !identifier(check.checkId) || required.has(pair(check))) refuse("malformed-required-checks");
    required.add(pair(check));
  }
  const caseIds = new Set<string>();
  const references = new Set<string>();
  const negatives = new Set<string>();
  // Evidence is told apart by content: the same bytes under another path are the same evidence.
  const negativeOwners = new Map<string, string>();
  const referenceDigests = new Set<string>();
  const cases: VerifierChallengeCase[] = [];
  for (const c of admission.cases) {
    if (!record(c) || !closed(c, ["id", "criterionId", "checkId", "fixturePath", "expected", "required", "applicable"]) ||
      !identifier(c.id) || !identifier(c.criterionId) || !identifier(c.checkId) || caseIds.has(c.id) ||
      !["pass", "behavioral-reject"].includes(c.expected) || typeof c.required !== "boolean" ||
      typeof c.applicable !== "boolean") refuse("malformed-admitted-case");
    if (!required.has(pair(c))) refuse("unrequired-check");
    if (c.expected === "pass" && c.required && !c.applicable) refuse("inapplicable-required-reference");
    const fixture = manifest.files.find((file) => file.path === c.fixturePath && file.role === "fixture" && file.source === "base");
    if (!fixture?.digest) return refuse("challenge-fixture-unbound");
    caseIds.add(c.id);
    if (c.expected === "pass" && c.required && c.applicable) references.add(pair(c));
    if (c.expected === "pass" && c.applicable) referenceDigests.add(fixture.digest);
    if (c.expected === "behavioral-reject" && c.applicable) {
      // One rejection must not cover two required checks: a checker blind to one of them
      // would still read as covered on both. Negatives of the same check may repeat bytes.
      const owner = negativeOwners.get(fixture.digest);
      if (owner !== undefined && owner !== pair(c)) refuse("shared-negative-evidence");
      negativeOwners.set(fixture.digest, pair(c));
      negatives.add(pair(c));
    }
    cases.push({ workspaceId: manifest.workspaceId, projectId: manifest.projectId,
      id: c.id, criterionId: c.criterionId, inputDigest: fixture.digest, verifierDigest,
      expected: c.expected, required: c.required, applicable: c.applicable });
  }
  if ([...required].some((key) => !references.has(key))) refuse("required-check-reference-gap");
  if ([...required].some((key) => !negatives.has(key))) refuse("required-check-negative-gap");
  // A negative with a reference's exact bytes exercises nothing: the checker sees only the bytes,
  // so it cannot pass the one and reject the other.
  if ([...negativeOwners.keys()].some((digest) => referenceDigests.has(digest))) refuse("negative-evidence-matches-reference");
  return { workspaceId: manifest.workspaceId, projectId: manifest.projectId, verifierDigest,
    criterionIds: sorted([...new Set(admission.requiredChecks.map((check) => check.criterionId))]),
    cases: cases.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0), observations: [] };
}

const caseKeys = ["workspaceId", "projectId", "id", "criterionId", "inputDigest", "verifierDigest", "expected", "required", "applicable"] as const;
function samePlan(actual: VerifierChallengeInput, expected: VerifierChallengeInput): boolean {
  if (!record(actual) || actual.workspaceId !== expected.workspaceId || actual.projectId !== expected.projectId ||
    actual.verifierDigest !== expected.verifierDigest || !Array.isArray(actual.criterionIds) ||
    !actual.criterionIds.every(identifier) || !equalIds(actual.criterionIds, expected.criterionIds) ||
    !Array.isArray(actual.cases) || actual.cases.length !== expected.cases.length) return false;
  const cases = new Map(expected.cases.map((c) => [c.id, c]));
  const seen = new Set<string>();
  return actual.cases.every((c) => {
    if (!record(c) || !closed(c, caseKeys) || typeof c.id !== "string" || seen.has(c.id)) return false;
    seen.add(c.id);
    const admitted = cases.get(c.id);
    return admitted !== undefined && caseKeys.every((key) => c[key] === admitted[key]);
  });
}

/** Canonical identity of bounded raw observations, never authority by itself. */
function observationIdentity(evidence: VerifierProofEvidence): string | null {
  try {
    const input = evidence.challenges;
    if (!input || !Array.isArray(input.cases) || input.cases.length > MAX ||
      !Array.isArray(input.observations) || input.observations.length > MAX ||
      !Array.isArray(input.criterionIds) || input.criterionIds.length > MAX) return null;
    return JSON.stringify({
      before: evidence.before ? verificationCacheKey(evidence.before) : null,
      after: evidence.after ? verificationCacheKey(evidence.after) : null,
      workspaceId: input.workspaceId, projectId: input.projectId, verifierDigest: input.verifierDigest,
      criterionIds: sorted(input.criterionIds),
      cases: [...input.cases].sort((a, b) => a.id < b.id ? -1 : 1).map((c) => caseKeys.map((key) => c[key])),
      observations: [...input.observations].sort((a, b) => a.caseId < b.caseId ? -1 : 1).map((o) => {
        if (!Array.isArray(o.evidence) || o.evidence.length > 10) throw new Error();
        return [o.workspaceId, o.projectId, o.caseId, o.inputDigest, o.verifierDigest, o.outcome, sorted(o.evidence)];
      })
    });
  } catch { return null; }
}

/**
 * True when the host's own retained snapshot, bound to the admitted bytes and the exact admitted
 * plan, shows an applicable negative passing under the admitted checker. One such pass is
 * decisive: a reference or another negative that skipped or errored in the same run leaves the
 * evidence incomplete, it does not make the checker less weak. The aggregate sensitivity verdict
 * ranks incomplete above weak, so it is not consulted here. The submitted evidence takes no part.
 */
function hostObservedNegativePass(
  host: VerifierProofEvidence, expected: VerificationInputManifest, plan: VerifierChallengeInput
): boolean {
  if (!host.before || !host.after || host.challenges == null) return false;
  if (compareVerificationManifests(expected, host.before).length > 0 ||
    compareVerificationManifests(expected, host.after).length > 0) return false;
  if (!samePlan(host.challenges, plan)) return false;
  const observations: unknown = host.challenges.observations;
  if (!Array.isArray(observations) || observations.length > MAX) return false;
  const negatives = new Map(plan.cases.filter((c) => c.expected === "behavioral-reject" && c.applicable).map((c) => [c.id, c]));
  return observations.some((o: unknown) => {
    if (!record(o) || o.outcome !== "pass" || typeof o.caseId !== "string") return false;
    const admitted = negatives.get(o.caseId);
    return admitted !== undefined && o.workspaceId === admitted.workspaceId && o.projectId === admitted.projectId &&
      o.inputDigest === admitted.inputDigest && o.verifierDigest === admitted.verifierDigest;
  });
}

/** Recompute identity, independent required coverage and outcomes. Cached verdicts are never input. */
export function evaluateVerifierProof(
  evidence: VerifierProofEvidence | null | undefined,
  admission?: VerifierProofAdmission,
  /** Separately resolved actual host-run observations; never copied from the evidence JSON. */
  hostObservedEvidence?: VerifierProofEvidence
): VerifierProofReport {
  const sensitivity = evaluateVerifierChallenges(evidence?.challenges as VerifierChallengeInput);
  const result: VerifierProofReport = {
    schemaVersion: "serai.verifier-proof.v1", verdict: "unproven", landingAuthority: false,
    identity: { status: "unavailable", cacheKey: null, checkerDigest: null, driftFields: [] },
    independence: admission?.provenance === "self-authored" ? "self-authored" : "unavailable",
    observationProvenance: "unavailable",
    coverage: { scope: "supplied-cases-only", requiredCriteria: null, requiredChecks: null,
      coveredChecks: null, admittedCases: null, provenanceReferences: 0 },
    sensitivity, issues: [], limitations: [
      "identity-is-not-checker-correctness", "identity-covers-declared-inputs-only",
      "declared-profiles-do-not-prove-isolation-or-descendant-cleanup",
      "pre-post-observations-do-not-prove-continuous-immutability", "challenge-coverage-is-limited-to-the-declared-set",
      // No nonce or expiry: a retained snapshot supports the same manifest again, however old it is.
      "observations-are-not-single-use-or-time-bounded",
      "host-attestation-is-not-cryptographic-attestation", "no-landing-authority"
    ]
  };
  const issues = new Set<string>();
  if (!admission) { result.issues = ["independent-admission-unavailable"]; return result; }
  let plan: VerifierChallengeInput;
  try { plan = buildAdmittedVerifierChallengePlan(admission); }
  catch (error) {
    result.issues = [error instanceof AdmissionError ? error.code : "malformed-admission"];
    return result;
  }
  result.independence = "host-attested";
  result.coverage = { scope: "admitted-cases-only", requiredCriteria: plan.criterionIds.length,
    requiredChecks: admission.requiredChecks.length, coveredChecks: 0, admittedCases: plan.cases.length,
    provenanceReferences: admission.provenanceRefs.length };
  result.identity.cacheKey = verificationCacheKey(admission.expectedManifest);
  result.identity.checkerDigest = plan.verifierDigest;
  // The host's observations decide whether the admitted checker passed a negative. Neither a
  // submitted copy that disagrees nor another case that skipped or errored softens that
  // weakness into "unproven".
  let hostWeak = false;
  if (!hostObservedEvidence) issues.add("host-observation-unavailable");
  else {
    const expectedObservation = observationIdentity(hostObservedEvidence);
    const observed = evidence ? observationIdentity(evidence) : null;
    result.observationProvenance = expectedObservation !== null && observed === expectedObservation ? "host-observed" : "mismatch";
    if (result.observationProvenance === "mismatch") issues.add("host-observation-mismatch");
    hostWeak = hostObservedNegativePass(hostObservedEvidence, admission.expectedManifest, plan);
    if (hostWeak) issues.add("host-observed:negative-passed");
  }
  const observations = [evidence?.before, evidence?.after];
  if (observations.some((manifest) => !manifest)) issues.add("input-observation-unavailable");
  const drifts = observations.flatMap((manifest) => manifest
    ? compareVerificationManifests(admission.expectedManifest, manifest) : []);
  result.identity.driftFields = sorted([...new Set(drifts.map((drift) => drift.field))]);
  result.identity.status = drifts.length ? "drifted" : observations.every(Boolean) ? "matched" : "unavailable";
  if (drifts.length) issues.add("verification-input-drift");
  const boundPlan = evidence?.challenges != null && samePlan(evidence.challenges, plan);
  if (!boundPlan) issues.add("admitted-challenge-plan-mismatch");
  for (const issue of sensitivity.issues) issues.add(`sensitivity:${issue}`);
  if (boundPlan && sensitivity.admitted && result.identity.status === "matched" && result.observationProvenance === "host-observed") {
    result.coverage.coveredChecks = admission.requiredChecks.length;
  }
  if (issues.size === 0) result.verdict = "supported";
  else if (hostWeak) result.verdict = "weak";
  result.issues = sorted([...issues]);
  return result;
}
