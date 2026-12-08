import { describe, expect, it } from "vitest";
import { validateL2TaskSpec } from "../../src/l2/battery.js";

function taskWithHubSeed(hubSeed: Record<string, unknown>): Record<string, unknown> {
  return {
    schemaVersion: 1,
    taskId: "l2-authority-seed-test",
    title: "Authority seed test",
    family: "conflict",
    stratum: "quality",
    parity: "workdir",
    prompt: "Resolve the planted authority conflict.",
    timeoutMinutes: 1,
    markers: ["authority-marker-7f3a"],
    provenance: {
      kind: "synthetic",
      sourceRefs: ["test"],
      adjudicatedBy: "test",
      createdAt: "2026-07-11T00:00:00.000Z"
    },
    expected: { summary: "authority resolved", checkerModule: "checker.ts" },
    hubSeed
  };
}

describe("L2 authority seed schema", () => {
  it("accepts confidence, document authority, and same-kind supersession targets", () => {
    const issues = validateL2TaskSpec(taskWithHubSeed({
      memories: [
        { slug: "retired-memory", content: "old", confidence: 0.4, supersededBySlug: "current-memory" },
        { slug: "current-memory", content: "new", confidence: 1 }
      ],
      facts: [
        { slug: "retired-fact", statement: "old", confidence: 0, supersededBySlug: "current-fact" },
        { slug: "current-fact", statement: "new", confidence: 0.95 }
      ],
      documents: [
        { path: "old.md", title: "Old", content: "old", authority: "draft", supersededBySlug: "current.md" },
        { path: "current.md", title: "Current", content: "new", authority: "approved-adr" }
      ]
    }));

    expect(issues).toEqual([]);
  });

  it.each([-0.01, 1.01, Number.POSITIVE_INFINITY])("rejects out-of-bounds confidence %s", (confidence) => {
    const issues = validateL2TaskSpec(taskWithHubSeed({
      facts: [{ slug: "fact", statement: "value", confidence }]
    }));

    expect(issues.some((issue) => issue.field === "hubSeed.facts[0].confidence")).toBe(true);
  });

  it("rejects authority and confidence on unsupported seed kinds", () => {
    const issues = validateL2TaskSpec(taskWithHubSeed({
      memories: [{ slug: "memory", content: "value", authority: "human" }],
      facts: [{ slug: "fact", statement: "value", authority: "receipt" }],
      documents: [{ path: "doc.md", title: "Doc", content: "value", confidence: 0.5 }],
      skills: [{ name: "skill", description: "desc", instructions: "steps", authority: "owner" }]
    }));

    expect(issues.map((issue) => issue.field)).toEqual(expect.arrayContaining([
      "hubSeed.memories[0].authority",
      "hubSeed.facts[0].authority",
      "hubSeed.documents[0].confidence",
      "hubSeed.skills[0].authority"
    ]));
  });

  it("rejects dangling, cross-kind, and self supersession references", () => {
    const issues = validateL2TaskSpec(taskWithHubSeed({
      memories: [{ slug: "memory", content: "value", supersededBySlug: "fact" }],
      facts: [
        { slug: "fact", statement: "value", supersededBySlug: "missing-fact" },
        { slug: "self-fact", statement: "value", supersededBySlug: "self-fact" }
      ],
      documents: [{ path: "doc.md", title: "Doc", content: "value", supersededBySlug: "missing.md" }]
    }));

    expect(issues.filter((issue) => issue.field.endsWith("supersededBySlug"))).toHaveLength(4);
    expect(issues.map((issue) => issue.message)).toEqual(expect.arrayContaining([
      expect.stringContaining("missing hubSeed.memories sibling 'fact'"),
      expect.stringContaining("missing hubSeed.facts sibling 'missing-fact'"),
      expect.stringContaining("another hubSeed.facts sibling"),
      expect.stringContaining("missing hubSeed.documents sibling 'missing.md'")
    ]));
  });
});
