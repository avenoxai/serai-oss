import { describe, expect, it } from "vitest";
import { claimRpcErrorMessage, type ClaimRpcErrorSignal } from "../lib/agent-claim-error";

// These are the SQLSTATE errcodes raised by the claim_agent SQL function
// (supabase/migrations/20260525000100_agent_first_enrollment.sql). The helper must turn each
// distinct DB signal into clear, leak-free user copy instead of one generic "invalid or expired"
// message — the bug this fix addresses.

const NOT_AUTHORIZED = "You are not authorized to claim into this workspace.";
const EXPIRED = "This claim code has expired.";
const NOT_FOUND_OR_USED = "Claim code not found or already used.";
const NO_WORKSPACE = "No workspace found to claim into.";
const FALLBACK = "Could not claim this agent right now. Try again.";

describe("claimRpcErrorMessage", () => {
  describe("known SQLSTATE codes map to distinct messages", () => {
    it.each<[string, string, string]>([
      ["P0002", "invalid or already-used claim code", NOT_FOUND_OR_USED],
      ["P0003", "claim code expired", EXPIRED],
      ["42501", "not authorized for target workspace", NOT_AUTHORIZED],
      ["P0004", "target workspace has no project to re-home into", NO_WORKSPACE]
    ])("code %s -> %s", (code, message, expected) => {
      expect(claimRpcErrorMessage({ code, message })).toBe(expected);
    });
  });

  describe("code wins even when the message is empty or absent", () => {
    it.each<[string, string]>([
      ["P0002", NOT_FOUND_OR_USED],
      ["P0003", EXPIRED],
      ["42501", NOT_AUTHORIZED],
      ["P0004", NO_WORKSPACE]
    ])("code %s with no message -> %s", (code, expected) => {
      expect(claimRpcErrorMessage({ code })).toBe(expected);
    });

    it("treats a PostgREST zero-rows code (PGRST116) as not-found/used", () => {
      expect(claimRpcErrorMessage({ code: "PGRST116" })).toBe(NOT_FOUND_OR_USED);
    });
  });

  describe("message-substring fallback when SQLSTATE is dropped by a wrapper", () => {
    it.each<[string, string]>([
      ["This claim code has expired already", EXPIRED],
      ["permission denied for relation agent_enrollments", NOT_AUTHORIZED],
      ["caller is not authorized", NOT_AUTHORIZED],
      ["invalid or already-used claim code", NOT_FOUND_OR_USED],
      ["JSON object requested, multiple (or no) rows returned", NOT_FOUND_OR_USED],
      ["target workspace has no project to re-home into", NO_WORKSPACE]
    ])("message %j -> %s", (message, expected) => {
      expect(claimRpcErrorMessage({ message })).toBe(expected);
    });

    it("reads the details field too, not just message", () => {
      expect(claimRpcErrorMessage({ details: "the claim code has expired" })).toBe(EXPIRED);
    });

    it("is case-insensitive on the message", () => {
      expect(claimRpcErrorMessage({ message: "NOT AUTHORIZED FOR TARGET WORKSPACE" })).toBe(
        NOT_AUTHORIZED
      );
    });
  });

  describe("authorization is prioritized over expiry/not-found wording collisions", () => {
    it("returns the not-authorized message when both 42501 and an 'expired' word appear", () => {
      // Defensive: if a permission error's message also happens to contain a misleading token,
      // the SQLSTATE code must still win.
      expect(
        claimRpcErrorMessage({ code: "42501", message: "permission denied (link expired earlier)" })
      ).toBe(NOT_AUTHORIZED);
    });
  });

  describe("unknown / malformed signals fall back without leaking internals", () => {
    it.each<[string, ClaimRpcErrorSignal | null | undefined]>([
      ["null", null],
      ["undefined", undefined],
      ["empty object", {}],
      ["unknown code", { code: "XX999", message: "some internal stack trace" }],
      ["blank code and message", { code: "", message: "" }],
      ["nulled fields", { code: null, message: null, details: null }]
    ])("%s -> generic fallback", (_label, signal) => {
      expect(claimRpcErrorMessage(signal)).toBe(FALLBACK);
    });

    it("never echoes the raw DB error string in the fallback", () => {
      const raw = "duplicate key value violates unique constraint \"agent_enrollments_pkey\"";
      const result = claimRpcErrorMessage({ code: "23505", message: raw });
      expect(result).toBe(FALLBACK);
      expect(result).not.toContain("agent_enrollments");
      expect(result).not.toContain("constraint");
    });
  });
});
