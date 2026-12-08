import { describe, expect, it } from "vitest";
import { buildHubErrorEnvelope } from "../src/error-envelope.js";
import { classifyHubFailure, hubFailureCodeForResult, hubFailureProjection, hubFailureRetryRestrictions, resolveHubErrorCode } from "../src/public-failure.js";

describe("shared public failure projection", () => {
  it.each([
    ["Hub token actor has no active workspace role.", "ACTOR_ROLE_INACTIVE", "identity"],
    ["Hub token durable enrollment binding changed.", "ACTOR_OWNERSHIP_DENIED", "identity"],
    ["Hub token durable project binding changed.", "ACTOR_PROJECT_MISMATCH", "scope"],
    ["Hub token enrollment has been revoked.", "ACTOR_NOT_REGISTERED", "identity"],
    ["Hub token enrollment is not claimed.", "ACTOR_NOT_REGISTERED", "identity"],
    ["Hub token enrollment is no longer active.", "ACTOR_NOT_REGISTERED", "identity"],
    ["Hub token enrollment belongs to a different actor.", "ACTOR_NOT_REGISTERED", "identity"]
  ] as const)("keeps a fixed principal refusal non-retryable across transports: %s", (message, code, category) => {
    const classified = classifyHubFailure(new Error(message));
    expect(classified).toBe(code);
    expect(hubFailureProjection(buildHubErrorEnvelope({ code: classified, message })).failure).toMatchObject({
      code,
      category,
      retryable: false,
      doNotRetrySameRoute: true
    });
  });

  it.each([
    new DOMException("The operation was aborted due to timeout", "TimeoutError"),
    new DOMException("Write drain aborted", "AbortError"),
    AbortSignal.abort().reason
  ])("classifies platform timeout and abort values: %s", error => {
    expect(classifyHubFailure(error)).toBe("DEADLINE_EXCEEDED");
  });

  it("reads platform messages without evaluating overridden DOMException accessors", () => {
    const error = Object.defineProperties(new DOMException("Provider timed out", "NetworkError"), {
      name: { get() { throw new Error("Custom name getter must not run."); } },
      message: { get() { throw new Error("Custom message getter must not run."); } }
    });
    expect(classifyHubFailure(error)).toBe("DEADLINE_EXCEEDED");
    expect(classifyHubFailure(Object.create(DOMException.prototype))).toBe("INTERNAL_ERROR");
  });
  it.each(["constructor", "__proto__", "toString", "hasOwnProperty", "free_text_code"])(
    "does not treat the prototype name %s as a known alias", (code) => {
      expect(resolveHubErrorCode(code)).toBeUndefined();
      expect(classifyHubFailure({ code })).toBe("INTERNAL_ERROR");
    }
  );

  it("copies only the canonical fields into a fresh bounded slot", () => {
    const built = buildHubErrorEnvelope({ code: "ACTOR_REQUIRED", message: "Actor is required." });
    const projected = hubFailureProjection({ ...built, failure: { receiptId: "forged" }, providerDebug: "private" } as typeof built);
    expect(projected.failure).toEqual(built);
    expect(projected.failure).not.toBe(built);
    expect(projected.failure).not.toHaveProperty("providerDebug");
    expect(projected.failure).not.toHaveProperty("failure");
  });

  it("does not evaluate getters while classifying an unknown thrown value", () => {
    const hostile = Object.defineProperties(new Error("Unknown failure."), Object.fromEntries(
      ["code", "name", "message", "retryable", "doNotRetrySameRoute"].map((key) => [key, {
        get() { throw new Error("Getter must not run."); }
      }])
    ));
    expect(classifyHubFailure(hostile)).toBe("INTERNAL_ERROR");
    expect(hubFailureRetryRestrictions(hostile)).toEqual({});
  });

  it("does not classify a completed invocation from provider-authored error-shaped fields", () => {
    expect(hubFailureCodeForResult({
      decision: "executed", code: "INVALID_TOOL_INPUT", error: "approval_required",
      status: "resume_pending", output: { code: "adapter_failed" }
    })).toBeUndefined();
  });

  it("keeps approval and resume state ahead of provider failure hints", () => {
    expect(hubFailureCodeForResult({ decision: "needs_approval", output: { code: "adapter_failed" } }))
      .toBe("APPROVAL_REQUIRED");
    expect(hubFailureCodeForResult({ decision: "failed", status: "resume_outcome_ambiguous", output: { code: "adapter_failed" } }))
      .toBe("RESUME_FAILURE");
  });

  it("never relaxes a failure family based on provider-authored retry flags", () => {
    expect(hubFailureRetryRestrictions({ retryable: true, doNotRetrySameRoute: false })).toEqual({});
  });

  it("leaves unrelated ambiguity payloads outside host failure classification", () => {
    const payload = { status: "ambiguous", candidates: ["one", "two"] };
    expect(hubFailureCodeForResult(payload)).toBeUndefined();
    expect(classifyHubFailure(payload)).toBe("INTERNAL_ERROR");
    expect(hubFailureRetryRestrictions(payload)).toEqual({});
  });

  it.each([
    { code: "claimed_ambiguous", status: "ambiguous" },
    { status: "ambiguous" }
  ])("classifies claimed host uncertainty conservatively: %j", fields => {
    const result = { decision: "failed", ...fields, retryable: true, doNotRetrySameRoute: false };
    expect(classifyHubFailure(result)).toBe("DURABLE_WRITE_UNCONFIRMED");
    expect(hubFailureCodeForResult(result)).toBe("DURABLE_WRITE_UNCONFIRMED");
    expect(hubFailureRetryRestrictions(result)).toMatchObject({
      retryable: false, doNotRetrySameRoute: true, recovery: expect.stringMatching(/host.*reservation/i)
    });
  });
});
