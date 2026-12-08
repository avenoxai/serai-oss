import { describe, expect, it } from "vitest";
import { deriveAvatarSeed } from "../lib/avatar-seed";

describe("deriveAvatarSeed", () => {
  const userId = "user-abc-123";

  it("returns the stored seed when it is a non-empty string", () => {
    expect(deriveAvatarSeed(userId, "chosen-seed")).toBe("chosen-seed");
  });

  it("falls back to the user id when the stored seed is an empty string", () => {
    expect(deriveAvatarSeed(userId, "")).toBe(userId);
  });

  it.each([
    ["undefined", undefined],
    ["null", null],
    ["number", 42],
    ["object", { avatar_seed: "x" }],
    ["array", ["seed"]],
    ["boolean", true]
  ])("falls back to the user id when the stored seed is %s", (_label, stored) => {
    expect(deriveAvatarSeed(userId, stored)).toBe(userId);
  });
});
