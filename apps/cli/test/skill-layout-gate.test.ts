import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SKILL_LAYOUT, parseSkillLayout } from "@serai/core";
import { assertSkillLayoutAvailable } from "../src/skill-layout-gate.js";

describe("assertSkillLayoutAvailable", () => {
  afterEach(() => vi.unstubAllEnvs());

  it.each([undefined, "flat"] as const)("passes through %j", (layout) => {
    expect(assertSkillLayoutAvailable(layout)).toBe(layout);
  });

  it.each([undefined, "", "0", "1", "true", "yes"])("accepts nested regardless of the retired opt-in value %j", (value) => {
    vi.stubEnv("SERAI_SKILL_LAYOUT_PREVIEW", value);
    expect(assertSkillLayoutAvailable("nested")).toBe("nested");
  });

  it("keeps flat as the default and nested as an explicit choice", () => {
    expect(DEFAULT_SKILL_LAYOUT).toBe("flat");
    expect(parseSkillLayout(undefined)).toBe("flat");
    expect(parseSkillLayout("nested")).toBe("nested");
  });
});
