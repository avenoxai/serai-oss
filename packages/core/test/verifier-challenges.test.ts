import { describe, expect, it } from "vitest";
import { evaluateVerifierChallenges, type VerifierChallengeInput } from "../src/verification/challenges.js";
import { VERIFIER_CHALLENGES_SDK_IMPACT } from "../src/sdk-evolution.js";

function input(): VerifierChallengeInput {
  const scope = { workspaceId: "ws_test", projectId: "proj_test" };
  const verifierDigest = "a".repeat(64);
  const cases = ["reference", "empty", "constant"].map((id, i) => ({
    ...scope, id, criterionId: "correct-answer", inputDigest: String(i).repeat(64), verifierDigest,
    expected: i === 0 ? "pass" as const : "behavioral-reject" as const,
    required: true, applicable: true
  }));
  return { ...scope, verifierDigest, criterionIds: ["correct-answer"], cases,
    observations: cases.map((c) => ({ ...scope, caseId: c.id, inputDigest: c.inputDigest, verifierDigest,
      outcome: c.expected, evidence: ["synthetic-check-result"] })) };
}

describe("evaluateVerifierChallenges", () => {
  it("admits only a passing reference and every behaviorally rejected negative", () => {
    const data = input();
    const before = structuredClone(data);
    expect(evaluateVerifierChallenges(data)).toMatchObject({ verdict: "sensitive", admitted: true,
      coverage: { requiredReferences: 1, passedReferences: 1, applicableNegatives: 2, rejectedNegatives: 2 } });
    expect(data).toEqual(before);
  });
  it.each([1, 2])("blocks admission when negative %s passes even if another rejects", (index) => {
    const data = input(); data.observations[index]!.outcome = "pass";
    expect(evaluateVerifierChallenges(data)).toMatchObject({ verdict: "weak", admitted: false });
  });
  it.each(["verifier-error", "skipped"] as const)("keeps %s distinct from rejection", (outcome) => {
    const data = input(); data.observations.forEach((o) => { o.outcome = outcome; });
    expect(evaluateVerifierChallenges(data)).toMatchObject({ verdict: "unproven", admitted: false });
  });
  it("does not trust an always-pass verifier", () => {
    const data = input(); data.observations.forEach((o) => { o.outcome = "pass"; });
    expect(evaluateVerifierChallenges(data).verdict).toBe("weak");
  });
  it("refuses a rejected valid reference", () => {
    const data = input(); data.observations[0]!.outcome = "behavioral-reject";
    expect(evaluateVerifierChallenges(data).verdict).toBe("unproven");
  });
  it.each(["inputDigest", "verifierDigest", "workspaceId", "projectId"] as const)("refuses changed observation %s", (field) => {
    const data = input(); data.observations[1]![field] = field.endsWith("Digest") ? "f".repeat(64) : "foreign";
    expect(evaluateVerifierChallenges(data)).toMatchObject({ verdict: "unproven", admitted: false });
  });
  it.each(["workspaceId", "projectId", "criterionId", "verifierDigest"] as const)("refuses foreign case %s", (field) => {
    const data = input(); data.cases[1]![field] = "foreign";
    expect(evaluateVerifierChallenges(data).verdict).toBe("unproven");
  });
  it("requires negative and positive coverage for every criterion", () => {
    const data = input(); data.criterionIds.push("missing-criterion");
    expect(evaluateVerifierChallenges(data).verdict).toBe("unproven");
    data.criterionIds.pop(); data.cases = data.cases.slice(0, 1); data.observations = data.observations.slice(0, 1);
    expect(evaluateVerifierChallenges(data).verdict).toBe("unproven");
  });
  it("excludes declared inapplicable binary fixtures without waiving coverage", () => {
    const data = input(); data.cases[2]!.applicable = false; data.observations[2]!.outcome = "skipped";
    expect(evaluateVerifierChallenges(data)).toMatchObject({ verdict: "sensitive", coverage: { applicableNegatives: 1 } });
    data.cases[1]!.applicable = false;
    expect(evaluateVerifierChallenges(data).verdict).toBe("unproven");
  });
  it.each([null, {}, [], { cyclic: null }])("rejects malformed input %j", (data) => {
    expect(evaluateVerifierChallenges(data as unknown as VerifierChallengeInput).verdict).toBe("unproven");
  });
  it("handles cycles without serialization or recursion", () => {
    const data = input(); (data as unknown as Record<string, unknown>).cycle = data;
    expect(evaluateVerifierChallenges(data).verdict).toBe("sensitive");
  });
  it.each(["duplicate-case", "duplicate-observation", "missing-observation", "empty-id", "bad-digest", "bad-evidence", "bad-outcome", "bad-boolean", "too-many", "empty"])('refuses %s', (kind) => {
    const data = input();
    if (kind === "duplicate-case") data.cases.push(data.cases[0]!);
    if (kind === "duplicate-observation") data.observations.push(data.observations[0]!);
    if (kind === "missing-observation") data.observations.pop();
    if (kind === "empty-id") data.cases[0]!.id = "";
    if (kind === "bad-digest") data.cases[0]!.inputDigest = "bad";
    if (kind === "bad-evidence") data.observations[0]!.evidence = [];
    if (kind === "bad-outcome") data.observations[0]!.outcome = "crashed" as never;
    if (kind === "bad-boolean") data.cases[0]!.required = "yes" as never;
    if (kind === "too-many") data.cases = Array(257).fill(data.cases[0]);
    if (kind === "empty") { data.cases = []; data.observations = []; }
    expect(evaluateVerifierChallenges(data)).toMatchObject({ verdict: "unproven", admitted: false });
  });
  it("accepts the exact case/evidence bounds and refuses one beyond them", () => {
    const data = input();
    data.cases = [data.cases[0]!, ...Array.from({ length: 255 }, (_, i) => ({ ...data.cases[1]!, id: `negative-${i}` }))];
    data.observations = data.cases.map((c) => ({ workspaceId: data.workspaceId, projectId: data.projectId,
      caseId: c.id, inputDigest: c.inputDigest, verifierDigest: c.verifierDigest, outcome: c.expected,
      evidence: Array(10).fill("e".repeat(256)) }));
    expect(evaluateVerifierChallenges(data)).toMatchObject({ admitted: true, coverage: { rejectedNegatives: 255 } });
    data.observations[0]!.evidence.push("one-too-many");
    expect(evaluateVerifierChallenges(data).verdict).toBe("unproven");
  });
  it.each(["unknown-criterion", "duplicate-criterion", "unknown-observation", "no-reference", "optional-negative", "null-case", "null-observation", "long-evidence"])("enforces %s", (kind) => {
    const data = input();
    if (kind === "unknown-criterion") data.cases[1]!.criterionId = "undeclared";
    if (kind === "duplicate-criterion") data.criterionIds.push(data.criterionIds[0]!);
    if (kind === "unknown-observation") data.observations[1]!.caseId = "undeclared";
    if (kind === "no-reference") data.cases[0]!.required = false;
    if (kind === "optional-negative") { data.cases[1]!.required = false; data.observations[1]!.outcome = "pass"; }
    if (kind === "null-case") data.cases[1] = null as never;
    if (kind === "null-observation") data.observations[1] = null as never;
    if (kind === "long-evidence") data.observations[1]!.evidence = ["e".repeat(257)];
    expect(evaluateVerifierChallenges(data)).toMatchObject({ verdict: kind === "optional-negative" ? "weak" : "unproven", admitted: false });
  });
  it("pins evaluation and admission as runtime-only under the existing bench capability", () => {
    expect(VERIFIER_CHALLENGES_SDK_IMPACT.ownerCapabilities).toEqual(["benchTrace"]);
    expect(VERIFIER_CHALLENGES_SDK_IMPACT.observations.disposition).toBe("runtime-only");
    expect(VERIFIER_CHALLENGES_SDK_IMPACT.admission.disposition).toBe("runtime-only");
  });
});
