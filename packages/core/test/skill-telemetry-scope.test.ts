import { describe, expect, it } from "vitest";
import {
  BENCH_SKILL_NAME_PREFIX,
  excludeBenchSkills,
  isBenchSkillRecord
} from "../src/skill-telemetry-scope.js";
import type { SkillCandidate, SkillUsageRecord } from "../src/types.js";

// SKR-5 — the bench quarantine discriminator. On 2026-09-05 the live hub carried 92 `bench-*`
// golden-corpus fixtures (46.5% of skill_candidates) and 30,652 of 59,042 skill loads (51.9%)
// against them, so every skill aggregate was roughly half synthetic. This predicate is the single
// place that answers "is this row a bench fixture?"; every aggregation seam delegates to it, so its
// edges (prefix vs stamp, malformed metadata, case) are the contract the whole quarantine rests on.

describe("BENCH_SKILL_NAME_PREFIX", () => {
  it("is the exact machine-minted namespace the bench seeder uses", () => {
    expect(BENCH_SKILL_NAME_PREFIX).toBe("bench-");
  });
});

describe("isBenchSkillRecord — name/slug prefix (legacy fallback)", () => {
  it.each([
    ["bench-release-nightly"],
    ["bench-tideway-seed-first-pq"],
    ["bench-l2-incumbent"],
    ["bench-"]
  ])("classifies %s as bench by name prefix", (name) => {
    expect(isBenchSkillRecord({ name })).toBe(true);
  });

  it("classifies a bench slug even when the name is absent", () => {
    expect(isBenchSkillRecord({ slug: "bench-build-docs" })).toBe(true);
  });

  it("classifies a bench slug when the name is a benign human string", () => {
    expect(isBenchSkillRecord({ name: "Release ritual", slug: "bench-release-ritual" })).toBe(true);
  });

  it.each([
    ["serai-skill-forge"],
    ["benchmark-suite-runner"],
    ["bench"],
    ["benchpress"],
    ["a-bench-skill"],
    [""]
  ])("does not classify %s as bench", (name) => {
    expect(isBenchSkillRecord({ name })).toBe(false);
  });

  // The prefix is case SENSITIVE on purpose: `bench-` is machine-minted, while a capitalised
  // human name must never be silently erased from the operator's numbers.
  it.each([["Bench-press-log"], ["BENCH-RELEASE"], ["BeNcH-thing"]])(
    "treats the capitalised %s as a real skill, not a fixture",
    (name) => {
      expect(isBenchSkillRecord({ name })).toBe(false);
    }
  );

  it("returns false for a record with neither name nor slug", () => {
    expect(isBenchSkillRecord({})).toBe(false);
  });

  it("returns false for null and undefined records instead of throwing", () => {
    expect(isBenchSkillRecord(null)).toBe(false);
    expect(isBenchSkillRecord(undefined)).toBe(false);
  });

  it("ignores a non-string name or slug that survived an untyped wire read", () => {
    expect(isBenchSkillRecord({ name: 42 as unknown as string })).toBe(false);
    expect(isBenchSkillRecord({ slug: ["bench-x"] as unknown as string })).toBe(false);
  });
});

describe("isBenchSkillRecord — metadata stamp (source of truth)", () => {
  it("classifies a stamped row whose name carries no prefix", () => {
    expect(isBenchSkillRecord({ name: "release ritual", metadata: { bench: true } })).toBe(true);
  });

  it("classifies a row stamped with source=bench", () => {
    expect(isBenchSkillRecord({ name: "release ritual", metadata: { source: "bench" } })).toBe(true);
  });

  it("classifies the exact stamp the l2 seeder writes", () => {
    expect(isBenchSkillRecord({ name: "release ritual", metadata: { bench: true, source: "bench" } })).toBe(true);
  });

  // Strict equality, not truthiness: a malformed stamp must not quarantine a row nobody marked.
  it.each([
    ["a truthy string", { bench: "true" }],
    ["a truthy number", { bench: 1 }],
    ["an explicit false", { bench: false }],
    ["a zero", { bench: 0 }],
    ["a different source", { source: "forge" }],
    ["a capitalised source", { source: "Bench" }],
    ["an unrelated key", { benchmark: true }]
  ])("does not classify %s as a bench stamp", (_label, metadata) => {
    expect(isBenchSkillRecord({ name: "real skill", metadata })).toBe(false);
  });

  it.each([
    ["null", null],
    ["a string", "bench"],
    ["an array", [{ bench: true }]],
    ["a number", 7],
    ["undefined", undefined]
  ])("treats malformed metadata (%s) as absent rather than throwing", (_label, metadata) => {
    expect(() => isBenchSkillRecord({ name: "real skill", metadata })).not.toThrow();
    expect(isBenchSkillRecord({ name: "real skill", metadata })).toBe(false);
  });

  it("still classifies by prefix when metadata is malformed", () => {
    expect(isBenchSkillRecord({ name: "bench-orbit-comet-line-pq", metadata: "not-an-object" })).toBe(true);
  });
});

// The `evidence.bench` signal is the legacy stamp `upsertBenchSkill` has ALWAYS written on every
// candidate it seeds, including the 78-of-134 corpus fixtures whose name carries no `bench-` prefix
// (three of which reuse real repo skill names: serai-memory, serai-documents, serai-skill-forge).
// It is the only discriminator that reaches those rows without a DB backfill, and nothing but the
// bench seeder writes it — `grep -rn "evidence: { bench" src` hits l2-seed.ts and nothing else.
describe("isBenchSkillRecord — legacy evidence stamp", () => {
  it("classifies a seeded fixture that carries neither a prefix nor a metadata stamp", () => {
    expect(isBenchSkillRecord({ name: "serai-memory", evidence: { bench: true } })).toBe(true);
  });

  it("classifies a seeded fixture alongside an unrelated evidence payload", () => {
    expect(isBenchSkillRecord({ name: "legacy-skill", evidence: { bench: true, taskId: "l2-authority" } })).toBe(true);
  });

  it.each([
    ["a real forge candidate's evidence", { skillForge: { action: "create-umbrella-skill" } }],
    ["an empty evidence object", {}],
    ["a truthy-but-not-true stamp", { bench: "true" }],
    ["an explicit false", { bench: false }]
  ])("does not classify %s as bench", (_label, evidence) => {
    expect(isBenchSkillRecord({ name: "serai-memory", evidence })).toBe(false);
  });

  it.each([
    ["null", null],
    ["a string", "bench"],
    ["an array", [{ bench: true }]],
    ["a number", 7]
  ])("treats malformed evidence (%s) as absent rather than throwing", (_label, evidence) => {
    expect(() => isBenchSkillRecord({ name: "real skill", evidence })).not.toThrow();
    expect(isBenchSkillRecord({ name: "real skill", evidence })).toBe(false);
  });

  it("still classifies by the metadata stamp when evidence is clean", () => {
    expect(isBenchSkillRecord({ name: "real skill", evidence: {}, metadata: { bench: true } })).toBe(true);
  });
});

describe("excludeBenchSkills", () => {
  const rows = [
    { name: "serai-skill-forge" },
    { name: "bench-release-nightly" },
    { name: "gptpro" },
    { name: "stamped", metadata: { bench: true } },
    { name: "Bench-press-log" }
  ];

  it("drops prefixed and stamped rows, keeping real skills and the capitalised lookalike", () => {
    expect(excludeBenchSkills(rows).map((row) => row.name)).toEqual([
      "serai-skill-forge",
      "gptpro",
      "Bench-press-log"
    ]);
  });

  it("preserves input order among the kept rows", () => {
    const ordered = [{ name: "a" }, { name: "bench-x" }, { name: "b" }, { name: "bench-y" }, { name: "c" }];
    expect(excludeBenchSkills(ordered).map((row) => row.name)).toEqual(["a", "b", "c"]);
  });

  it("returns every row when includeBench is true", () => {
    expect(excludeBenchSkills(rows, { includeBench: true })).toHaveLength(rows.length);
  });

  it("returns a new array and never mutates or aliases the input", () => {
    const input = [{ name: "keep" }, { name: "bench-drop" }];
    const kept = excludeBenchSkills(input);
    const passthrough = excludeBenchSkills(input, { includeBench: true });
    expect(kept).not.toBe(input);
    expect(passthrough).not.toBe(input);
    expect(input).toHaveLength(2);
  });

  it("returns an empty array for empty and undefined inputs", () => {
    expect(excludeBenchSkills([])).toEqual([]);
    expect(excludeBenchSkills(undefined)).toEqual([]);
    expect(excludeBenchSkills(undefined, { includeBench: true })).toEqual([]);
  });

  it("drops an all-bench list down to nothing without throwing", () => {
    expect(excludeBenchSkills([{ name: "bench-a" }, { slug: "bench-b" }, { name: "c", metadata: { source: "bench" } }])).toEqual([]);
  });

  // Structural, not nominal: the real durable row types must satisfy the predicate shape so no
  // seam has to cast. These two are the tables the live pollution actually lives in.
  it("accepts real SkillCandidate rows", () => {
    const base = {
      workspaceId: "ws_1",
      scope: "global" as const,
      description: "d",
      triggerReason: "t",
      status: "approved" as const,
      origin: "agent" as const,
      sourceReceiptIds: [],
      evidence: {},
      createdAt: "2026-09-05T00:00:00.000Z",
      updatedAt: "2026-09-05T00:00:00.000Z"
    };
    const candidates: SkillCandidate[] = [
      { ...base, id: "skill_real", name: "serai-memory" },
      { ...base, id: "skill_bench", name: "bench-build-docs", metadata: { bench: true, source: "bench" } },
      // The name COLLIDES with the real repo skill above; only the legacy evidence stamp separates them.
      { ...base, id: "skill_bench_legacy", name: "serai-memory", evidence: { bench: true } }
    ];
    expect(excludeBenchSkills(candidates).map((row) => row.id)).toEqual(["skill_real"]);
  });

  it("accepts real SkillUsageRecord rows", () => {
    const base = {
      workspaceId: "ws_1",
      scope: "global" as const,
      origin: "agent" as const,
      lifecycleState: "active" as const,
      agentCreated: true,
      pinned: false,
      viewCount: 1_711,
      useCount: 0,
      patchCount: 0,
      createdAt: "2026-07-30T00:00:00.000Z",
      updatedAt: "2026-07-30T00:00:00.000Z"
    };
    const usage: SkillUsageRecord[] = [
      { ...base, id: "u1", skillId: "skill_real", name: "gptpro" },
      { ...base, id: "u2", skillId: "skill_bench", name: "bench-release-nightly" }
    ];
    expect(excludeBenchSkills(usage).map((row) => row.skillId)).toEqual(["skill_real"]);
  });
});
