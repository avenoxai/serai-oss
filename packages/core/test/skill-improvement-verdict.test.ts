import { describe, expect, it } from "vitest";

import { mapSkillImprovementVerdict } from "../src/supabase/repositories/skills.js";

describe("mapSkillImprovementVerdict (ctx-audit-v1 P4c)", () => {
  it.each(["keep", "split", "deprecate", "merge"])("accepts a well-formed %s verdict", (kind) => {
    const verdict = { kind, reason: "because", decidedAt: "2026-07-03T00:00:00.000Z" };
    expect(mapSkillImprovementVerdict(verdict)).toEqual(verdict);
  });

  it("reads null / absent as null", () => {
    expect(mapSkillImprovementVerdict(null)).toBeNull();
    expect(mapSkillImprovementVerdict(undefined)).toBeNull();
  });

  it.each([
    ["a non-object", "keep"],
    ["an array", ["keep"]],
    ["an unknown kind", { kind: "rewrite", reason: "x", decidedAt: "2026-07-03T00:00:00.000Z" }],
    ["a missing reason", { kind: "keep", decidedAt: "2026-07-03T00:00:00.000Z" }],
    ["a non-string reason", { kind: "keep", reason: 5, decidedAt: "2026-07-03T00:00:00.000Z" }],
    ["a missing decidedAt", { kind: "keep", reason: "x" }]
  ])("rejects %s by reading it back as null", (_label, value) => {
    expect(mapSkillImprovementVerdict(value)).toBeNull();
  });
});
