import { describe, expect, it } from "vitest";
import * as core from "../src/index.js";
import type { RunFailureEvidence } from "../src/run-recovery.js";
const { buildRecoveryAdvice, classifyRunFailure } = core;

const digest = (char: string) => char.repeat(64);
function evidence(patch: Partial<RunFailureEvidence> = {}): RunFailureEvidence {
  return {
    workspaceId: "ws", projectId: "project", runId: "run", subject: "check",
    receiptId: "receipt_current", status: "failed", verificationOutcome: "behavioral-reject",
    versions: { verifierDigest: digest("a"), inputDigest: digest("b") }, ...patch
  };
}

describe("classifyRunFailure", () => {
  it.each([
    [{ verificationOutcome: "verifier-error" }, "verifier-error"],
    [{ verificationOutcome: "behavioral-reject" }, "behavioral-reject"],
    [{ verificationOutcome: "skipped" }, "unknown"],
    [{ verificationOutcome: undefined, executorOutcome: "not_configured" }, "missing-tool"],
    [{ verificationOutcome: undefined, executorOutcome: "auth_required" }, "permission-wait"],
    [{ verificationOutcome: undefined, executorOutcome: "timed_out" }, "transient-transport"],
    [{ verificationOutcome: undefined, executorOutcome: "adapter_failed" }, "transient-transport"],
    [{ blockCode: "budget_exhausted" }, "budget-exhausted"],
    [{ policyDecision: "block" }, "permission-wait"],
    [{ policyDecision: "needs_approval" }, "permission-wait"],
    [{ verificationOutcome: undefined, prerequisite: "missing-input" }, "missing-input"],
    [{ verificationOutcome: undefined, prerequisite: "missing-prerequisite" }, "missing-prerequisite"],
    [{ verificationOutcome: undefined, executorOutcome: "rejected" }, "unknown"]
  ] as const)("classifies machine evidence %j as %s", (patch, expected) => {
    expect(classifyRunFailure(evidence(patch))).toBe(expected);
  });

  it("does not diagnose prose, unknown codes, malformed or cyclic data", () => {
    const cyclic: Record<string, unknown> = { exception: "permission denied; verifier-error; budget exhausted" };
    cyclic.loop = cyclic;
    for (const malformed of [null, {}, cyclic, { verificationOutcome: "verifier-error in exception" }]) {
      expect(classifyRunFailure(malformed as unknown as RunFailureEvidence)).toBe("unknown");
    }
  });

  it("gives explicit authority and budget gates priority over retryable observations", () => {
    expect(classifyRunFailure(evidence({ policyDecision: "block", executorOutcome: "timed_out" }))).toBe("permission-wait");
    expect(classifyRunFailure(evidence({ blockCode: "budget_exhausted", executorOutcome: "timed_out" }))).toBe("budget-exhausted");
  });
});

describe("buildRecoveryAdvice", () => {
  it("separates checker repair from output repair", () => {
    expect(buildRecoveryAdvice(evidence({ verificationOutcome: "verifier-error" })).action).toBe("recheck");
    expect(buildRecoveryAdvice(evidence()).action).toBe("review-output");
  });

  it("escalates observed identical failure and evidence without counting repairs", () => {
    const advice = buildRecoveryAdvice(evidence(), [evidence({ receiptId: "receipt_prior" })], "partial");
    expect(advice).toMatchObject({ action: "escalate", evidenceChange: "unchanged", historyCoverage: "partial" });
    expect(advice.evidenceRefs).toEqual(["receipt_current", "receipt_prior"]);
    expect(advice.fingerprint.failure).toMatch(/^[a-f0-9]{64}$/);
    expect(advice.freshObservation).toMatch(/changed.*verifier.*input/i);
    expect(advice).not.toHaveProperty("repairCount");
  });

  it.each(["verifierDigest", "inputDigest", "contractDigest", "executorHead"] as const)(
    "requests recheck when %s changes while the failure is identical", (field) => {
      const original = evidence({ receiptId: "prior", versions: { ...evidence().versions, [field]: digest("c") } });
      const changed = evidence({ receiptId: "current", versions: { ...original.versions, [field]: digest("d") } });
      const advice = buildRecoveryAdvice(changed, [original], "complete");
      const before = buildRecoveryAdvice(original);
      expect(advice).toMatchObject({ action: "recheck", evidenceChange: "changed" });
      expect(advice.fingerprint.failure).toBe(before.fingerprint.failure);
      expect(advice.fingerprint.evidence).not.toBe(before.fingerprint.evidence);
    }
  );

  it("compares task generations as evidence", () => {
    const old = evidence({ receiptId: "prior", versions: { ...evidence().versions, generation: 0 } });
    const fresh = evidence({ versions: { ...evidence().versions, generation: 1 } });
    expect(buildRecoveryAdvice(fresh, [old]).evidenceChange).toBe("changed");
  });

  it("waits for denied authority even after repeated identical failures", () => {
    const denied = evidence({ policyDecision: "block" });
    expect(buildRecoveryAdvice(denied, [denied])).toMatchObject({ action: "wait-for-authority", classification: "permission-wait" });
  });

  it("keeps transport advice advisory and honors ambiguous provider delivery", () => {
    const transport = evidence({ verificationOutcome: undefined, executorOutcome: "timed_out" });
    expect(buildRecoveryAdvice(transport).action).toBe("retry");
    expect(buildRecoveryAdvice({ ...transport, retryable: false }).action).toBe("escalate");
    expect(buildRecoveryAdvice({ ...transport, doNotRetrySameRoute: true }).action).toBe("escalate");
    expect(buildRecoveryAdvice(transport).freshObservation).toMatch(/delivery.*idempotency/i);
  });

  it.each([undefined, "partial", "unknown"] as const)("preserves absent/truncated history (%s)", (coverage) => {
    const advice = buildRecoveryAdvice(evidence(), [], coverage);
    expect(advice.historyCoverage).toBe(coverage ?? "unknown");
    expect(advice.evidenceChange).toBe("unknown");
    expect(advice.action).toBe("review-output");
    expect(advice).not.toHaveProperty("repairCount");
    expect(advice.classification).not.toBe("budget-exhausted");
  });

  it("requires both verifier and input identity before declaring unchanged evidence", () => {
    for (const versions of [undefined, {}, { inputDigest: digest("a") }, { verifierDigest: digest("a") }]) {
      const current = evidence({ versions });
      expect(buildRecoveryAdvice(current, [current]).evidenceChange).toBe("unknown");
      expect(buildRecoveryAdvice(current, [current]).action).toBe("review-output");
    }
  });

  it.each(["workspaceId", "projectId", "runId", "subject"] as const)("excludes a foreign %s before comparison", (key) => {
    const foreign = evidence({ [key]: "private_other", receiptId: "private_receipt" });
    const advice = buildRecoveryAdvice(evidence(), [foreign]);
    expect(advice.evidenceRefs).toEqual(["receipt_current"]);
    expect(advice.evidenceChange).toBe("unknown");
    expect(JSON.stringify(advice)).not.toContain("private");
  });

  it("does not compare a duplicate receipt to itself or a non-failure", () => {
    const current = evidence();
    expect(buildRecoveryAdvice(current, [current]).evidenceChange).toBe("unknown");
    expect(buildRecoveryAdvice(current, [evidence({ receiptId: "successful", status: "executed", verificationOutcome: "pass" })]).evidenceChange).toBe("unknown");
  });

  it("bounds history and redacts output refs without hashing raw prose", () => {
    const raw = ["sk", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("-");
    const current = evidence({ receiptId: raw });
    const history = Array.from({ length: 200 }, (_, i) => evidence({ receiptId: `prior_${i}` }));
    const advice = buildRecoveryAdvice(current, history, "complete");
    expect(advice.historyCoverage).toBe("partial");
    expect(advice.evidenceRefs.length).toBeLessThanOrEqual(2);
    expect(JSON.stringify(advice)).not.toContain(raw);
    expect(buildRecoveryAdvice({ ...evidence(), versions: { verifierDigest: raw, inputDigest: digest("a") } }).fingerprint.evidence).toBeNull();
  });

  it("leaves inputs unchanged and tolerates malformed version/history boundaries", () => {
    const current = evidence();
    const before = JSON.stringify(current);
    buildRecoveryAdvice(current, [evidence({ receiptId: "prior" })]);
    expect(JSON.stringify(current)).toBe(before);
    for (const generation of [-1, NaN, Infinity, 1.5]) {
      const bad = evidence({ versions: { ...evidence().versions, generation } });
      expect(buildRecoveryAdvice(bad).fingerprint.evidence).toBeNull();
    }
    expect(buildRecoveryAdvice(null as unknown as RunFailureEvidence, null as unknown as RunFailureEvidence[])).toMatchObject({ classification: "unknown", action: "inspect", historyCoverage: "unknown" });
  });
});

describe("recovery comparison boundaries", () => {
  it("keeps different machine failures distinct on the same input versions", () => {
    const prior = evidence({ receiptId: "prior", failureCode: "check_missing" });
    const current = evidence({ failureCode: "check_mismatch" });
    expect(buildRecoveryAdvice(current, [prior])).toMatchObject({ action: "review-output", evidenceChange: "unknown" });
    expect(buildRecoveryAdvice(current).fingerprint.failure).not.toBe(buildRecoveryAdvice(prior).fingerprint.failure);
  });

  it("does not revive an older matching version after an intervening change", () => {
    const original = evidence({ receiptId: "original" });
    const changed = evidence({ receiptId: "changed", versions: { verifierDigest: digest("c"), inputDigest: digest("b") } });
    expect(buildRecoveryAdvice(evidence(), [original, changed]).evidenceChange).toBe("changed");
  });
});
