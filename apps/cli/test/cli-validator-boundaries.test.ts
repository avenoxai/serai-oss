import { describe, expect, it } from "vitest";
import { createDemoDataset, InMemoryHubStore, type GoalProfile } from "@serai/core";
import { asCliProblem, cliProblemFailure, renderCliProblem } from "../src/cli-problem.js";
import { hasRequiredFlagValue, requireFlags } from "../src/cli-required-flags.js";
import { parseOptionalListLimit, preflightCliArguments } from "../src/cli-validators.js";
import { handleDatasetsCommand } from "../src/handlers/datasets.js";
import { handleGoalsCommand } from "../src/handlers/goals.js";

const scope = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" };
function store() {
  const dataset = createDemoDataset();
  const template: GoalProfile = {
    id: "one", name: "One", ...scope, scope: "project", ownerId: "user_avenox", description: "A goal",
    anchors: [], sourceWeightOverrides: {}, toolBoosts: {}, skillBoosts: {}, status: "active", sourceReceiptIds: [],
    createdAt: "2026-10-15T00:00:00Z", updatedAt: "2026-10-15T00:00:00Z"
  };
  dataset.goalProfiles = [template, { ...template, id: "two", name: "Two" }];
  return new InMemoryHubStore(dataset);
}
function list(limit?: unknown) {
  return handleGoalsCommand({ ...scope, runtimeStore: store(), command: "goals", flags: { limit } }) as { goals: GoalProfile[] };
}

describe("supported CLI validator boundaries", () => {
  it.each([NaN, Infinity, -Infinity, "NaN", "1e309", "", "   ", [], [1], {}, Object.create(null)])(
    "rejects explicit malformed list limit %j rather than returning an empty or unbounded page", limit => {
      let caught: unknown;
      try { list(limit); } catch (error) { caught = error; }
      expect(caught).toBeInstanceOf(Error);
      const problem = asCliProblem(caught);
      expect(problem.message).toBe(limit === -Infinity
        ? "goals --limit must be a non-negative integer."
        : "--limit must be a finite number.");
      expect(cliProblemFailure(problem)).toMatchObject({ code: "INVALID_TOOL_INPUT", retryable: false });
    }
  );

  it("preserves omitted, null, zero, positive and fractional page semantics", () => {
    expect(list().goals).toHaveLength(2);
    expect(list(null).goals).toHaveLength(0);
    expect(list(0).goals).toHaveLength(0);
    expect(list(1).goals).toHaveLength(1);
    expect(list("1.9").goals).toHaveLength(1);
    // The helper clamps negatives; the goals verb independently refuses them.
    expect(parseOptionalListLimit(-1)).toBe(0);
    expect(() => list(-1)).toThrow(/non-negative integer/);
  });

  it.each([NaN, Infinity, -Infinity])("does not satisfy a required flag with nonfinite numeric content %s", value => {
    expect(hasRequiredFlagValue(value)).toBe(false);
    expect(() => requireFlags({ count: value }, [{ name: "count", description: "--count" }], "sample")).toThrow(/requires --count/);
  });

  it("retains valid false and zero required flag values", () => {
    expect(() => requireFlags({ count: 0, enabled: false }, [
      { name: "count", description: "--count" }, { name: "enabled", description: "--enabled" }
    ], "sample")).not.toThrow();
  });

  it.each([NaN, Infinity, -Infinity])("does not skip a malformed optional UUID during preflight (%s)", approvalId => {
    expect(() => preflightCliArguments("approval:decide", {
      approval: "00000000-0000-4000-8000-000000000001", decision: "approve", approvalId
    })).toThrow(/--approvalId must be/);
  });

  it.each(["{", "timeout", "ECONNRESET", Object.create(null)])("reports invalid dataset JSON as canonical invalid input", async input => {
    const runtimeStore = store();
    const before = runtimeStore.snapshot();
    const caught = await handleDatasetsCommand({
      ...scope, command: "dataset:query", argv: ["dataset", "query"], flags: { input }, runtimeStore,
      invokeGovernedCliTool: async () => { throw new Error("Invalid JSON must precede execution"); }
    }).then(() => undefined, (error: unknown) => error);
    expect(caught).toBeInstanceOf(Error);
    const problem = asCliProblem(caught);
    expect(problem).toMatchObject({ code: "invalid_arguments", message: "--input must be valid JSON.", retryable: false });
    const output = renderCliProblem(problem, { json: true, write: () => undefined, setExitCode: () => undefined });
    expect(JSON.parse(output).failure).toMatchObject({ code: "INVALID_TOOL_INPUT", retryable: false });
    expect(runtimeStore.snapshot()).toEqual(before);
  });
});
