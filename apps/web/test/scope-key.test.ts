import { describe, expect, it } from "vitest";
import { scopeKeyOf } from "../lib/scope-key";

// scopeKeyOf is the basis of the mid-mutation stale-scope guard on the members/positions
// pages: a response is dropped when the current scope key no longer equals the one the
// mutation captured. These cases pin the derivation that guard depends on.
describe("scopeKeyOf", () => {
  it("joins workspace and project with a colon", () => {
    expect(scopeKeyOf("ws_1", "proj_1")).toBe("ws_1:proj_1");
  });

  it("treats null/undefined as empty segments", () => {
    expect(scopeKeyOf(null, null)).toBe(":");
    expect(scopeKeyOf("ws_1", null)).toBe("ws_1:");
    expect(scopeKeyOf(undefined, "proj_1")).toBe(":proj_1");
  });

  it("changes when the workspace changes (so the guard fires on a switch)", () => {
    expect(scopeKeyOf("ws_1", "p") === scopeKeyOf("ws_2", "p")).toBe(false);
  });

  it("is stable for the same scope (so the guard does not false-fire)", () => {
    expect(scopeKeyOf("ws_1", null) === scopeKeyOf("ws_1", null)).toBe(true);
  });
});
