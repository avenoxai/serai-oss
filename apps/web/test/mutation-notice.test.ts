import { describe, expect, it } from "vitest";
import { networkErrorNotice } from "../lib/mutation-notice";

// Regression coverage for the swallowed-rejection fix on the workspace write mutators
// (members invite/role/disable, positions create/edit/archive, owner-elevation grant/revoke).
// Their catch arms feed the thrown value through networkErrorNotice; before the fix a thrown
// fetch produced no notice at all. The mapping is the unit under test here (node env, no DOM).
describe("networkErrorNotice", () => {
  it("keeps the message of a thrown Error", () => {
    expect(networkErrorNotice(new Error("Failed to fetch"), "fallback")).toBe("Failed to fetch");
  });

  it("preserves a TypeError — the actual shape browsers reject fetch() with on network failure", () => {
    expect(networkErrorNotice(new TypeError("Load failed"), "fb")).toBe("Load failed");
  });

  it("uses the fallback for an Error with a blank/whitespace message", () => {
    expect(networkErrorNotice(new Error(""), "Network error — please retry.")).toBe("Network error — please retry.");
    expect(networkErrorNotice(new Error("   "), "fb")).toBe("fb");
  });

  it.each([
    ["a string throw", "string boom"],
    ["an error-shaped object that is not an Error", { message: "lies" }],
    ["undefined", undefined],
    ["null", null],
    ["a number", 503]
  ])("uses the fallback for non-Error throws: %s", (_label, thrown) => {
    expect(networkErrorNotice(thrown, "Owner-elevation update failed — please retry.")).toBe(
      "Owner-elevation update failed — please retry."
    );
  });
});
