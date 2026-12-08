import { readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parsePerfGoal, readHistoricalPerfGoal, readPerfGoal, verifyProtectedArtifacts } from "../../../src/system-eval/perf/goal.js";

const historicalGoalPath = fileURLToPath(new URL("../../../goals/serai-perf.v1.json", import.meta.url));
const currentGoalPath = fileURLToPath(new URL("../../../goals/serai-perf.v2.json", import.meta.url));
const repoRoot = fileURLToPath(new URL("../../../../../", import.meta.url));

describe("serai perf goal schema", () => {
  it("keeps v1 historical and uses v2 to pin the current perf harness", () => {
    // v1 is superseded, so it is only readable through the inspection loader.
    const historical = readHistoricalPerfGoal(historicalGoalPath);
    const goal = readPerfGoal(currentGoalPath);
    expect(goal.schemaVersion).toBe("serai.perf-goal.v1");
    expect(historical.goalId).toBe("serai-perf-v1");
    expect(goal.goalId).toBe("serai-perf-v2");
    // Identical to the historical metric set apart from the W-36-3 provenance flag.
    expect(goal.metrics.map(({ requiredProvenance, ...metric }) => metric)).toEqual(historical.metrics);
    expect(goal.metrics.find((metric) => metric.key === "context.mcp.hydration_reads")?.requiredProvenance)
      .toBe("measured");
    expect(goal.quality).toEqual(historical.quality);
    expect(goal.decision).toMatchObject({
      requireAllQuality: true,
      requireAllBudgets: true,
      requireOnePrimaryImproves: true
    });
    expect(goal.requiredCollectors).toEqual(["database", "context", "local-io", "transport", "quality"]);
    expect(goal.metrics.some((metric) => metric.role === "primary")).toBe(true);
    expect(goal.metrics.some((metric) => metric.role === "protected")).toBe(true);
    expect(verifyProtectedArtifacts(goal, repoRoot)).toEqual([]);
  });
});

describe("numeric performance policy validation", () => {
  const invalidConstraints: Array<[string, unknown]> = [
    ...[null, Number.NaN, Infinity, -Infinity, 0, -1, "1"].map((value): [string, unknown] => ["maxBaselineRatio", value]),
    ...[null, Number.NaN, Infinity, -Infinity, "540"].map((value): [string, unknown] => ["absoluteMax", value]),
    ...[null, Number.NaN, Infinity, -Infinity, -0.01, "0.01"].map((value): [string, unknown] => ["minimumImprovementPct", value]),
    ...["other", "", null].map((value): [string, unknown] => ["role", value]),
    ...["other", "", null].map((value): [string, unknown] => ["direction", value]),
    ...["mesured", "", null, 1].map((value): [string, unknown] => ["requiredProvenance", value]),
    ...["true", null, 1].map((value): [string, unknown] => ["required", value])
  ];

  it.each(invalidConstraints)("rejects malformed %s: %s", (field, value) => {
    const input = structuredClone(readPerfGoal(currentGoalPath));
    Object.assign(input.metrics[0]!, { [field]: value });
    expect(() => parsePerfGoal(input)).toThrow(new RegExp(`metrics\\[0\\]\\.${field}`));
  });

  it("rejects duplicate keys instead of scoring one observation under two policies", () => {
    const input = structuredClone(readPerfGoal(currentGoalPath));
    input.metrics.push({ ...input.metrics[0]! });
    expect(() => parsePerfGoal(input)).toThrow(/duplicate metric key/);
  });

  it.each([{ value: null }, { value: [] }, { value: "metric" }])("rejects a non-object metric: $value", ({ value }) => {
    const input = { ...readPerfGoal(currentGoalPath), metrics: [value] };
    expect(() => parsePerfGoal(input)).toThrow(/metrics\[0\] must be an object/);
  });

  it("preserves finite zero constraints and optional absent bounds", () => {
    const input = structuredClone(readPerfGoal(currentGoalPath));
    input.metrics[0]!.absoluteMax = 0;
    input.metrics[0]!.minimumImprovementPct = 0;
    const bounded = input.metrics.find((metric) => metric.maxBaselineRatio !== undefined)!;
    expect(bounded).toBeDefined();
    expect(bounded.maxBaselineRatio).toBeGreaterThan(0);
    expect(parsePerfGoal(input).metrics.find((metric) => metric.key === bounded.key)!.maxBaselineRatio)
      .toBe(bounded.maxBaselineRatio);
    delete bounded.maxBaselineRatio;
    const parsed = parsePerfGoal(input);
    expect(parsed.metrics[0]).toMatchObject({ absoluteMax: 0, minimumImprovementPct: 0 });
    expect(parsed.metrics.find((metric) => metric.key === bounded.key)!.maxBaselineRatio).toBeUndefined();
  });
});

describe("checked-in goal compatibility", () => {
  const goalsDir = fileURLToPath(new URL("../../../goals/", import.meta.url));
  const goalFiles = readdirSync(goalsDir).filter((name) => name.endsWith(".json"));

  it("discovers every checked-in goal, including the historical and active epochs", () => {
    expect(goalFiles).toEqual(expect.arrayContaining(["serai-perf.v1.json", "serai-perf.v2.json"]));
  });

  it.each(goalFiles)("parses %s through the historical inspection loader", (name) => {
    expect(readHistoricalPerfGoal(join(goalsDir, name)).metrics.length).toBeGreaterThan(0);
  });

  it.each(["measured", "structural"])("accepts %s provenance", (requiredProvenance) => {
    const input = structuredClone(readPerfGoal(currentGoalPath));
    Object.assign(input.metrics[0]!, { requiredProvenance });
    expect(parsePerfGoal(input).metrics[0]!.requiredProvenance).toBe(requiredProvenance);
  });
});
