import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { evaluateVerifierChallenges } from "../src/verification/challenges.js";
import { verificationCacheKey, verificationCheckerDigest } from "../src/verification/input-manifest.js";
import {
  buildAdmittedVerifierChallengePlan, evaluateVerifierProof,
  type VerifierProofAdmission, type VerifierProofEvidence
} from "../src/verification/proof.js";

const digest = (value: string) => createHash("sha256").update(value).digest("hex");
function fixture() {
  const admission: VerifierProofAdmission = {
    expectedManifest: {
      schemaVersion: 1, workspaceId: "workspace", projectId: "project", taskId: "task", generation: 3,
      criterionSnapshotDigest: digest("current contract"), executionBase: "a".repeat(40), executionHead: "b".repeat(40),
      transportProfileDigest: digest("local host runner"), sandboxProfileDigest: digest("disposable read-only fixtures"),
      inputVersions: [{ id: "runtime", version: "1", digest: digest("runtime 1") }],
      files: [
        { role: "verifier", path: "checks/check.mjs", source: "base", digest: digest("checker source") },
        { role: "config", path: "checks/config.json", source: "base", digest: digest("checker config") },
        { role: "input", path: "src/candidate.ts", source: "head", digest: digest("candidate") },
        ...["good-a", "bad-a", "good-b", "bad-b"].map((name) => ({ role: "fixture" as const,
          path: `fixtures/${name}.json`, source: "base" as const, digest: digest(name) }))
      ]
    },
    // Two checks of ONE criterion: per-criterion sensitivity alone cannot detect a lost check.
    requiredChecks: [
      { criterionId: "scope-correctness", checkId: "workspace" },
      { criterionId: "scope-correctness", checkId: "project" }
    ],
    cases: [
      { id: "good-a", criterionId: "scope-correctness", checkId: "workspace", fixturePath: "fixtures/good-a.json", expected: "pass", required: true, applicable: true },
      { id: "bad-a", criterionId: "scope-correctness", checkId: "workspace", fixturePath: "fixtures/bad-a.json", expected: "behavioral-reject", required: true, applicable: true },
      { id: "good-b", criterionId: "scope-correctness", checkId: "project", fixturePath: "fixtures/good-b.json", expected: "pass", required: true, applicable: true },
      { id: "bad-b", criterionId: "scope-correctness", checkId: "project", fixturePath: "fixtures/bad-b.json", expected: "behavioral-reject", required: true, applicable: true }
    ],
    provenance: "host-attested-independent", provenanceRefs: ["review-controlled-plan"]
  };
  const challenges = buildAdmittedVerifierChallengePlan(admission);
  challenges.observations = challenges.cases.map((c) => ({ workspaceId: c.workspaceId, projectId: c.projectId,
    caseId: c.id, inputDigest: c.inputDigest, verifierDigest: c.verifierDigest,
    outcome: c.id.startsWith("good-") ? "pass" : "behavioral-reject", evidence: [`run:${c.id}`] }));
  const evidence: VerifierProofEvidence = { before: structuredClone(admission.expectedManifest),
    after: structuredClone(admission.expectedManifest), challenges };
  return { admission, evidence, challenges };
}

describe("joined verifier proof", () => {
  it("joins current bytes, host admission, every required check and actual challenge outcomes", () => {
    const f = fixture(); const before = structuredClone(f);
    expect(evaluateVerifierProof(f.evidence, f.admission, f.evidence)).toMatchObject({
      verdict: "supported", landingAuthority: false, independence: "host-attested",
      identity: { status: "matched", driftFields: [] },
      coverage: { scope: "admitted-cases-only", requiredCriteria: 1, requiredChecks: 2,
        coveredChecks: 2, admittedCases: 4, provenanceReferences: 1 }, issues: [],
      sensitivity: { verdict: "sensitive", coverage: { requiredReferences: 2, applicableNegatives: 2 } }
    });
    expect(evaluateVerifierProof(f.evidence, f.admission, f.evidence).limitations).toEqual([
      "identity-is-not-checker-correctness", "identity-covers-declared-inputs-only",
      "declared-profiles-do-not-prove-isolation-or-descendant-cleanup",
      "pre-post-observations-do-not-prove-continuous-immutability", "challenge-coverage-is-limited-to-the-declared-set",
      "observations-are-not-single-use-or-time-bounded",
      "host-attestation-is-not-cryptographic-attestation", "no-landing-authority"
    ]);
    // The same retained snapshot supports the same manifest again: nothing here ages or is spent.
    const replayed = evaluateVerifierProof(structuredClone(f.evidence), f.admission, structuredClone(f.evidence));
    expect(replayed.verdict).toBe("supported");
    expect(replayed.limitations).toContain("observations-are-not-single-use-or-time-bounded");
    // An unproven report states the same limit.
    expect(evaluateVerifierProof(undefined).limitations).toContain("observations-are-not-single-use-or-time-bounded");
    expect(f).toEqual(before);
  });

  it("exposes a required check dropped beneath an otherwise sensitive criterion", () => {
    const f = fixture();
    f.challenges.cases = f.challenges.cases.filter((c) => c.id.endsWith("-a"));
    f.challenges.observations = f.challenges.observations.filter((o) => o.caseId.endsWith("-a"));
    expect(evaluateVerifierChallenges(f.challenges).admitted).toBe(true);
    expect(evaluateVerifierProof(f.evidence, f.admission, f.evidence)).toMatchObject({ verdict: "unproven",
      coverage: { requiredChecks: 2, coveredChecks: 0 }, issues: ["admitted-challenge-plan-mismatch"] });
  });

  it.each(["pass", "skipped", "verifier-error", "behavioral-reject"] as const)(
    "exposes the constant %s checker even with matching cached identity", (outcome) => {
      const f = fixture();
      for (const observation of f.challenges.observations) observation.outcome = outcome;
      const report = evaluateVerifierProof(f.evidence, f.admission, f.evidence);
      expect(report.identity.cacheKey).toBe(verificationCacheKey(f.admission.expectedManifest));
      expect(report.identity.status).toBe("matched");
      expect(report.verdict).toBe(outcome === "pass" ? "weak" : "unproven");
      expect(report.coverage.coveredChecks).toBe(0);
      expect(report.landingAuthority).toBe(false);
    });

  it.each(["inapplicable-negative", "optional-reference", "new-fixture", "new-verifier", "new-criterion"])(
    "refuses a caller's %s substitution", (change) => {
      const f = fixture(); const c = f.challenges.cases.find((item) => item.id === "bad-b")!;
      if (change === "inapplicable-negative") c.applicable = false;
      if (change === "optional-reference") f.challenges.cases.find((item) => item.id === "good-b")!.required = false;
      if (change === "new-fixture") {
        c.inputDigest = digest("easier negative");
        f.challenges.observations.find((item) => item.caseId === c.id)!.inputDigest = c.inputDigest;
      }
      if (change === "new-verifier") {
        f.challenges.verifierDigest = digest("weaker checker");
        for (const item of [...f.challenges.cases, ...f.challenges.observations]) item.verifierDigest = f.challenges.verifierDigest;
      }
      if (change === "new-criterion") {
        f.challenges.criterionIds = ["easier"];
        for (const item of f.challenges.cases) item.criterionId = "easier";
      }
      expect(evaluateVerifierChallenges(f.challenges).admitted).toBe(true);
      const report = evaluateVerifierProof(f.evidence, f.admission, f.evidence);
      expect(report.verdict).toBe("unproven");
      expect(report.issues).toContain("admitted-challenge-plan-mismatch");
    });

  it.each(["before", "after"] as const)("refuses changed %s bytes", (when) => {
    const f = fixture(); f.evidence[when]!.files[0]!.digest = digest("changed checker");
    expect(evaluateVerifierProof(f.evidence, f.admission, f.evidence)).toMatchObject({ verdict: "unproven",
      identity: { status: "drifted", driftFields: ["files"] }, issues: ["verification-input-drift"] });
  });

  it.each(["generation", "executionHead", "criterionSnapshotDigest", "transportProfileDigest", "sandboxProfileDigest"] as const)(
    "binds current %s independently of a green challenge set", (field) => {
      const f = fixture();
      if (field === "generation") f.evidence.after!.generation++;
      else f.evidence.after![field] = field === "executionHead" ? "c".repeat(40) : digest("changed");
      expect(evaluateVerifierProof(f.evidence, f.admission, f.evidence)).toMatchObject({ verdict: "unproven",
        identity: { status: "drifted", driftFields: [field] } });
    });

  it("does not turn same bytes and differing caller actor strings into independent admission", () => {
    const f = fixture();
    const report = evaluateVerifierProof({ ...f.evidence,
      reviewerActorId: "reviewer", authorActorId: "different-author", admitted: true } as VerifierProofEvidence);
    expect(report).toMatchObject({ verdict: "unproven", independence: "unavailable",
      coverage: { scope: "supplied-cases-only", requiredChecks: null }, landingAuthority: false });
    expect(report.issues).toEqual(["independent-admission-unavailable"]);
  });

  it.each(["self-authored", "unavailable"] as const)("refuses %s provenance", (provenance) => {
    const f = fixture(); f.admission.provenance = provenance;
    expect(evaluateVerifierProof(f.evidence, f.admission, f.evidence).verdict).toBe("unproven");
  });

  it("requires independent challenge fixtures and checker declarations to come from base", () => {
    const f = fixture(); f.admission.expectedManifest.files[0]!.source = "head";
    expect(() => verificationCacheKey(f.admission.expectedManifest)).not.toThrow();
    expect(evaluateVerifierProof(f.evidence, f.admission, f.evidence).issues).toEqual(["checker-not-baseline-bound"]);
  });

  it.each(["missing-reference", "missing-negative", "duplicate-check", "unknown-check", "unbound-fixture", "no-provenance"])(
    "refuses an independently declared but incomplete %s plan", (change) => {
      const f = fixture();
      if (change === "missing-reference") f.admission.cases = f.admission.cases.filter((c) => c.id !== "good-b");
      if (change === "missing-negative") f.admission.cases = f.admission.cases.filter((c) => c.id !== "bad-b");
      if (change === "duplicate-check") f.admission.requiredChecks.push(f.admission.requiredChecks[0]!);
      if (change === "unknown-check") f.admission.cases[0]!.checkId = "unadmitted";
      if (change === "unbound-fixture") f.admission.cases[0]!.fixturePath = "private-missing-path";
      if (change === "no-provenance") f.admission.provenanceRefs = [];
      const result = evaluateVerifierProof(f.evidence, f.admission, f.evidence);
      expect(result.verdict).toBe("unproven");
      expect(result.issues.length).toBeGreaterThan(0);
      expect(JSON.stringify(result)).not.toContain("private-missing-path");
    });

  it("reports both observed drift and a missing post-run observation", () => {
    const f = fixture(); f.evidence.before!.files[0]!.digest = null; f.evidence.after = null;
    expect(evaluateVerifierProof(f.evidence, f.admission, f.evidence)).toMatchObject({ verdict: "unproven",
      identity: { status: "drifted" }, issues: expect.arrayContaining(["input-observation-unavailable", "verification-input-drift"]) });
  });

  it("does not accept a cached report as fresh evidence", () => {
    const f = fixture(); const report = evaluateVerifierProof(f.evidence, f.admission, f.evidence);
    expect(report.verdict).toBe("supported");
    expect(evaluateVerifierProof(report as unknown as VerifierProofEvidence, f.admission).verdict).toBe("unproven");
  });

  it("requires observations from the host independently of a valid admitted plan", () => {
    const f = fixture();
    expect(evaluateVerifierProof(f.evidence, f.admission)).toMatchObject({ verdict: "unproven",
      observationProvenance: "unavailable", coverage: { coveredChecks: 0 }, issues: ["host-observation-unavailable"] });
    const actual = structuredClone(f.evidence);
    actual.challenges!.observations.find((o) => o.caseId === "bad-b")!.outcome = "pass";
    expect(evaluateVerifierChallenges(f.challenges).admitted).toBe(true);
    // The submission hides a negative the host watched pass. It is never supported, and it does
    // not soften the host's own observation of a weak checker into a merely unproven result.
    expect(evaluateVerifierProof(f.evidence, f.admission, actual)).toMatchObject({ verdict: "weak",
      observationProvenance: "mismatch", coverage: { coveredChecks: 0 },
      issues: ["host-observation-mismatch", "host-observed:negative-passed"] });
  });

  it("decides weakness on the host's own bound observations, never on a submission that disagrees", () => {
    const f = fixture();
    const host = structuredClone(f.evidence);
    host.challenges!.observations.find((o) => o.caseId === "bad-a")!.outcome = "pass";
    const forged = evaluateVerifierProof(f.evidence, f.admission, host);
    expect(forged).toMatchObject({ verdict: "weak", landingAuthority: false, coverage: { coveredChecks: 0 } });
    // The embedded supplied-case calculation still shows what the submission claimed.
    expect(forged.sensitivity.verdict).toBe("sensitive");
    // A submission cannot invent a weakness the host did not observe.
    const invented = structuredClone(f.evidence);
    invented.challenges!.observations.find((o) => o.caseId === "bad-a")!.outcome = "pass";
    expect(evaluateVerifierProof(invented, f.admission, f.evidence)).toMatchObject({ verdict: "unproven",
      issues: expect.arrayContaining(["host-observation-mismatch"]) });
    expect(evaluateVerifierProof(invented, f.admission, f.evidence).issues).not.toContain("host-observed:negative-passed");
    // A host snapshot that is not itself bound to the admitted bytes and plan shows no weakness.
    const drifted = structuredClone(host);
    drifted.after!.files[0]!.digest = digest("changed checker");
    expect(evaluateVerifierProof(f.evidence, f.admission, drifted).verdict).toBe("unproven");
    const narrowed = structuredClone(host);
    narrowed.challenges!.cases = narrowed.challenges!.cases.filter((c) => c.id.endsWith("-a"));
    narrowed.challenges!.observations = narrowed.challenges!.observations.filter((o) => o.caseId.endsWith("-a"));
    expect(evaluateVerifierProof(f.evidence, f.admission, narrowed).verdict).toBe("unproven");
  });

  it.each(["verifier-error", "skipped"] as const)(
    "keeps a negative the host watched pass weak when another case reads %s", (incomplete) => {
      // The aggregate sensitivity verdict ranks incomplete evidence above weakness. A negative
      // the host itself watched pass is decisive: nothing else in the run can undo it.
      const f = fixture();
      const host = structuredClone(f.evidence);
      host.challenges!.observations.find((o) => o.caseId === "bad-a")!.outcome = "pass";
      host.challenges!.observations.find((o) => o.caseId === "good-b")!.outcome = incomplete;
      host.challenges!.observations.find((o) => o.caseId === "bad-b")!.outcome = incomplete;
      expect(evaluateVerifierChallenges(host.challenges!).verdict).toBe("unproven");
      // The honest submission equals the host snapshot.
      const honest = evaluateVerifierProof(host, f.admission, host);
      expect(honest).toMatchObject({ verdict: "weak", observationProvenance: "host-observed", coverage: { coveredChecks: 0 } });
      expect(honest.issues).toEqual(expect.arrayContaining(["host-observed:negative-passed", `sensitivity:${incomplete}`]));
      // A forged all-green submission against the same host snapshot is weak too.
      expect(evaluateVerifierProof(f.evidence, f.admission, host)).toMatchObject({ verdict: "weak", observationProvenance: "mismatch" });
      // The pass must be the admitted negative's own bytes under the admitted checker.
      for (const field of ["inputDigest", "verifierDigest", "workspaceId"] as const) {
        const unbound = structuredClone(host);
        unbound.challenges!.observations.find((o) => o.caseId === "bad-a")![field] = digest("another");
        expect(evaluateVerifierProof(f.evidence, f.admission, unbound).verdict).toBe("unproven");
      }
      // A reference that passes, or a negative that is not applicable, is no weakness.
      const references = structuredClone(f.evidence);
      references.challenges!.observations.find((o) => o.caseId === "bad-b")!.outcome = incomplete;
      expect(evaluateVerifierProof(references, f.admission, references).verdict).toBe("unproven");
    });

  it("requires distinct negative evidence, by content, for every required check", () => {
    const shared = fixture();
    // One rejection cannot stand for two checks: same file, or the same bytes under another path.
    shared.admission.cases.find((c) => c.id === "bad-b")!.fixturePath = "fixtures/bad-a.json";
    expect(evaluateVerifierProof(shared.evidence, shared.admission, shared.evidence)).toMatchObject({
      verdict: "unproven", coverage: { scope: "supplied-cases-only", coveredChecks: null }, issues: ["shared-negative-evidence"] });
    const copied = fixture();
    copied.admission.expectedManifest.files.find((file) => file.path === "fixtures/bad-b.json")!.digest = digest("bad-a");
    expect(() => buildAdmittedVerifierChallengePlan(copied.admission)).toThrow();
    expect(evaluateVerifierProof(copied.evidence, copied.admission, copied.evidence).issues).toEqual(["shared-negative-evidence"]);
    // Two negatives of one check may repeat bytes, and references may be shared between checks.
    const repeated = fixture();
    repeated.admission.cases.push({ ...repeated.admission.cases.find((c) => c.id === "bad-a")!, id: "bad-a-again" });
    repeated.admission.cases.find((c) => c.id === "good-b")!.fixturePath = "fixtures/good-a.json";
    expect(() => buildAdmittedVerifierChallengePlan(repeated.admission)).not.toThrow();
    // A negative carrying a reference's exact bytes exercises nothing: no checker can pass one and reject the other.
    const contradictory = fixture();
    contradictory.admission.expectedManifest.files.find((file) => file.path === "fixtures/bad-b.json")!.digest = digest("good-a");
    expect(evaluateVerifierProof(contradictory.evidence, contradictory.admission, contradictory.evidence).issues)
      .toEqual(["negative-evidence-matches-reference"]);
    // An inapplicable negative is not evidence, so it constrains nothing.
    const inapplicable = fixture();
    inapplicable.admission.cases.push({ ...inapplicable.admission.cases.find((c) => c.id === "bad-a")!,
      id: "bad-a-unused", checkId: "project", applicable: false });
    expect(() => buildAdmittedVerifierChallengePlan(inapplicable.admission)).not.toThrow();
  });
});

describe("checker identity", () => {
  it("keeps candidate identity in the full cache key and binds dependencies/profiles in checker identity", () => {
    const f = fixture(); const base = f.admission.expectedManifest;
    const key = verificationCacheKey(base); const checker = verificationCheckerDigest(base);
    const candidate = structuredClone(base); candidate.files.find((file) => file.role === "input")!.digest = digest("new candidate");
    expect(verificationCheckerDigest(candidate)).toBe(checker);
    expect(verificationCacheKey(candidate)).not.toBe(key);
    const config = structuredClone(base); config.files.find((file) => file.role === "config")!.digest = digest("weaker config");
    expect(verificationCheckerDigest(config)).not.toBe(checker);
    const reordered = structuredClone(base); reordered.files.reverse();
    expect(verificationCheckerDigest(reordered)).toBe(checker);
  });
});

describe("valid proof order invariance (corrected preservation from #1313/#1391)", () => {
  it("matches independent host observations when unique admitted cases and observations are permuted", () => {
    const f = fixture();
    const reordered = structuredClone(f.evidence);
    reordered.challenges!.cases.reverse();
    reordered.challenges!.observations.reverse();
    reordered.challenges!.criterionIds.reverse();
    const result = evaluateVerifierProof(reordered, f.admission, f.evidence);
    expect(result.observationProvenance).toBe("host-observed");
    expect(result.verdict).toBe("supported");
    expect(result.issues).toEqual([]);
    expect(result.coverage.coveredChecks).toBe(f.admission.requiredChecks.length);
  });
});
