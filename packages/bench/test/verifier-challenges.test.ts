import { describe, expect, it } from "vitest";
import { evaluateVerifierChallenges } from "@serai/core";
import { buildDonorVerifierChallengeEvidence } from "../src/verifier-challenges.js";

describe("donor checker sensitivity", () => {
  it("runs a positive reference, empty, wrong-only and mixed outputs through the actual scorer", () => {
    const data = buildDonorVerifierChallengeEvidence();
    expect(data.observations.map((o) => o.outcome)).toEqual(["pass", "behavioral-reject", "behavioral-reject", "behavioral-reject"]);
    expect(evaluateVerifierChallenges(data)).toMatchObject({ admitted: true, coverage: { applicableNegatives: 3, rejectedNegatives: 3 } });
    expect(new Set(data.cases.map((c) => c.inputDigest)).size).toBe(4);
    expect(data.verifierDigest).toMatch(/^[a-f0-9]{64}$/);
  });
  it("replays identical fixture and checker bytes identically", () => {
    expect(buildDonorVerifierChallengeEvidence()).toEqual(buildDonorVerifierChallengeEvidence());
  });
  it("detects a sabotaged always-pass checker", () => {
    const data = buildDonorVerifierChallengeEvidence({ digest: "b".repeat(64), evaluate: () => true });
    expect(evaluateVerifierChallenges(data).verdict).toBe("weak");
  });
  it("records crashes as invalid evaluation rather than successful rejection", () => {
    const data = buildDonorVerifierChallengeEvidence({ digest: "c".repeat(64), evaluate: () => { throw new Error("synthetic crash"); } });
    expect(data.observations.every((o) => o.outcome === "verifier-error")).toBe(true);
    expect(evaluateVerifierChallenges(data).verdict).toBe("unproven");
  });
});
