import { describe, expect, it } from "vitest";
import { buildContextBundle, buildContextFrameFromBundle } from "../src/context.js";
import { createBufferingBenchTraceCollector } from "../src/bench-trace/index.js";
import { createDemoDataset } from "../src/fixtures.js";
import { DEFAULT_TUNING, type HubTuning } from "../src/tuning/index.js";
import type { ToolCatalogEntry } from "../src/types.js";

type ExecutableHint = {
  name: string;
  risk: string;
  route: "hub" | "native";
  invoke?: string;
};

const input = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  surface: "codex" as const,
  task: "github create issue search repository"
};

function catalogTool(overrides: Partial<ToolCatalogEntry> = {}): ToolCatalogEntry {
  return {
    id: "tool_hint_proxy",
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    scope: "project",
    provider: "composio",
    integrationConnectionId: "int_composio",
    name: "github.create_issue",
    namespace: "github",
    description: "Create a GitHub issue.",
    riskLevel: "write",
    requiresApproval: true,
    executorBackend: "composio",
    status: "active",
    inputSchema: { type: "object", properties: { title: { type: "string" } } },
    ...overrides
  };
}

function executableHints(frame: ReturnType<typeof buildContextFrameFromBundle>): ExecutableHint[] {
  return frame.toolHints as ExecutableHint[];
}

describe("context-frame executable tool hints", () => {
  it("uses binary tool-name order at a real score tie regardless of catalog order", () => {
    const tuning: HubTuning = {
      tuningVersion: DEFAULT_TUNING.tuningVersion,
      knobs: {
        ...DEFAULT_TUNING.knobs,
        "hints.tieBreakPenalty": { ...DEFAULT_TUNING.knobs["hints.tieBreakPenalty"]!, value: 0 },
        "hints.toolDefaultLimit": { ...DEFAULT_TUNING.knobs["hints.toolDefaultLimit"]!, value: 1 }
      }
    };
    const tools = ["github.issue_A", "github.issue_a"].map((name) => catalogTool({
      id: `tool_${name}`, name, description: "Create a GitHub issue in a repository."
    }));
    for (const ordered of [tools, [...tools].reverse()]) {
      const dataset = createDemoDataset();
      dataset.tools = ordered;
      const collector = createBufferingBenchTraceCollector();
      const bundle = buildContextBundle(dataset, { ...input, forceRefresh: true, tuning });
      const frame = buildContextFrameFromBundle(bundle, { tuning, maxFrameTokens: 999_999 }, collector);
      const trace = collector.drain().find((record) => record.payload.kind === "hints.tools");
      if (!trace || trace.payload.kind !== "hints.tools") throw new Error("missing tool ranking trace");
      expect(trace.payload.candidates).toHaveLength(2);
      expect(trace.payload.candidates.map((candidate) => candidate.indexPenalty)).toEqual([0, 0]);
      expect(new Set(trace.payload.candidates.map((candidate) => candidate.totalScore)).size).toBe(1);
      expect(executableHints(frame).map((hint) => hint.name)).toEqual(["github.issue_A"]);
    }
  });

  it("adds the exact generated proxy call for a proxy-eligible catalog tool", () => {
    const dataset = createDemoDataset();
    dataset.tools.push(catalogTool());
    const frame = buildContextFrameFromBundle(buildContextBundle(dataset, input), { maxFrameTokens: 999_999 });

    expect(executableHints(frame).find((hint) => hint.name === "github.create_issue")).toMatchObject({
      route: "hub",
      invoke: "hub_github_create_issue({...})"
    });
  });

  it("adds a concrete passthrough call when a non-proxy MCP tool has connection identity", () => {
    const dataset = createDemoDataset();
    dataset.tools.push(catalogTool({
      id: "tool_hint_passthrough",
      connectionId: "mcp_local_tools",
      provider: "mcp",
      providerToolSlug: "search_repository",
      name: "github.search_repository",
      description: "Search a GitHub repository.",
      inputSchema: { query: "string" }
    }));
    const frame = buildContextFrameFromBundle(buildContextBundle(dataset, input), { maxFrameTokens: 999_999 });

    expect(executableHints(frame).find((hint) => hint.name === "github.search_repository")).toMatchObject({
      route: "hub",
      invoke: 'hub_invoke_tool({connectionRef:"mcp_local_tools",providerToolName:"search_repository",toolInput:{...}})'
    });
  });

  it.each([
    ["manual reference", { provider: "manual" as const }],
    ["declared-only backend", { provider: "native" as const, executorBackend: "daytona" as const }]
  ])("keeps a historical %s hint readable without an invocation affordance", (_label, overrides) => {
    const dataset = createDemoDataset();
    dataset.tools.push(catalogTool(overrides));
    const frame = buildContextFrameFromBundle(buildContextBundle(dataset, input), { maxFrameTokens: 999_999 });
    const hint = executableHints(frame).find((candidate) => candidate.name === "github.create_issue");

    expect(hint).toBeDefined();
    expect(hint).not.toHaveProperty("invoke");
  });

  it("trims executable hints atomically under frame pressure", () => {
    const dataset = createDemoDataset();
    dataset.tools = Array.from({ length: 6 }, (_, index) => catalogTool({
      id: `tool_hint_budget_${index}`,
      name: `github.issue_${index}`,
      description: `Create issue ${index} for the repository. ` + "detail ".repeat(20)
    }));
    const bundleInput = { ...input, framePurpose: "delegate" as const, task: "github issue repository" };
    const bundle = buildContextBundle(dataset, bundleInput);
    const unbudgeted = buildContextFrameFromBundle(bundle, { framePurpose: "delegate", maxFrameTokens: 999_999 });
    const original = executableHints(unbudgeted);
    const originalExecutable = original.filter((hint) => hint.invoke);
    expect(original.length).toBeGreaterThan(1);
    expect(originalExecutable.length).toBeGreaterThan(1);
    expect(originalExecutable.every((hint) => hint.invoke?.endsWith("({...})"))).toBe(true);

    let trimmed: ReturnType<typeof buildContextFrameFromBundle> | undefined;
    for (let cap = unbudgeted.diagnostics.bodyTokens - 1; cap > 0; cap -= 2) {
      const candidate = buildContextFrameFromBundle(bundle, { framePurpose: "delegate", maxFrameTokens: cap });
      if (candidate.toolHints.length > 0 && candidate.toolHints.length < original.length) {
        trimmed = candidate;
        break;
      }
    }

    expect(trimmed, "expected frame pressure to drop a whole executable hint").toBeDefined();
    const delivered = executableHints(trimmed!);
    expect(delivered).toEqual(original.slice(0, delivered.length));
    expect(delivered.filter((hint) => hint.invoke).every((hint) => hint.invoke?.endsWith("({...})"))).toBe(true);
    expect(trimmed!.diagnostics.budget?.overBudget).toBe(false);
  });
});
