import { describe, expect, it } from "vitest";
import { createDemoDataset } from "../src/fixtures.js";
import {
  generateProxyToolSpecs,
  generateProxyToolSpecsFromTools,
  MCP_TOOL_NAME_MAX_LENGTH
} from "../src/proxy-tools.js";
import type { ToolCatalogEntry } from "../src/types.js";

const scope = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  surface: "codex" as const
};

function proxyTool(overrides: Partial<ToolCatalogEntry> = {}): ToolCatalogEntry {
  return {
    id: "tool_proxy_shared",
    workspaceId: scope.workspaceId,
    projectId: scope.projectId,
    scope: "project",
    provider: "native",
    name: "github.create_issue",
    namespace: "github",
    description: "Create an issue.",
    riskLevel: "write",
    requiresApproval: true,
    executorBackend: "direct",
    status: "active",
    inputSchema: {
      type: "object",
      properties: { title: { type: "string" } },
      required: ["title"]
    },
    ...overrides
  };
}

describe("shared governed proxy specifications", () => {
  it.each([
    { status: "disabled" as const },
    { allowedSurfaces: ["cursor" as const] }
  ])("does not fall back to a shadowed row when the scoped winner is unavailable: %j", unavailable => {
    const dataset = createDemoDataset();
    dataset.tools = dataset.tools.filter(tool => tool.name !== "github.create_issue");
    dataset.tools.push(
      proxyTool({ id: "z-project", ...unavailable }),
      proxyTool({ id: "a-global", scope: "global", projectId: undefined })
    );
    expect(generateProxyToolSpecs(dataset, scope).filter(spec => spec.catalogToolName === "github.create_issue")).toEqual([]);
  });
  it("selects duplicate names before sorting and keeps all fields from the first row", () => {
    const project = proxyTool({ id: "z-project", description: "Project contract.", providerToolSlug: "PROJECT" });
    const global = proxyTool({
      id: "a-global", scope: "global", projectId: undefined, description: "Global contract.",
      providerToolSlug: "GLOBAL", inputSchema: { type: "object", properties: { other: { type: "number" } } }
    });
    const specs = generateProxyToolSpecsFromTools([project, global]);
    expect(specs).toHaveLength(1);
    expect(specs[0]).toMatchObject({
      rawInputSchema: project.inputSchema, providerToolName: "PROJECT",
      description: "Project contract.\nGoverned by Serai; policy decisions and receipts are recorded."
    });
  });

  it("does not advertise a shadowed executable row when the resolved row has no route", () => {
    expect(generateProxyToolSpecsFromTools([
      proxyTool({ id: "z-reference", provider: "manual" }),
      proxyTool({ id: "a-executable" })
    ])).toEqual([]);
  });

  it("pins the MCP generator's names, schema identity, and collision suffixes", () => {
    const firstTool = proxyTool();
    const schema = firstTool.inputSchema;
    const specs = generateProxyToolSpecsFromTools([
      firstTool,
      proxyTool({
        id: "tool_proxy_collision",
        name: "create issue",
        namespace: "github",
        inputSchema: { type: "object", properties: {} }
      }),
      proxyTool({ id: "tool_proxy_disabled", name: "disabled", status: "disabled" }),
      proxyTool({ id: "tool_proxy_non_object", name: "non_object", inputSchema: { type: "string" } })
    ], { reservedNames: ["hub_github_create_issue"] });

    expect(specs).toEqual([
      {
        name: "hub_github_create_issue_2",
        catalogToolName: "create issue",
        description: "Create an issue.\nGoverned by Serai; policy decisions and receipts are recorded.",
        rawInputSchema: { type: "object", properties: {} }
      },
      {
        name: "hub_github_create_issue_3",
        catalogToolName: "github.create_issue",
        description: "Create an issue.\nGoverned by Serai; policy decisions and receipts are recorded.",
        rawInputSchema: schema
      }
    ]);
    expect(specs[1]?.rawInputSchema).toBe(schema);
    expect(specs.every((spec) => spec.name.length <= MCP_TOOL_NAME_MAX_LENGTH)).toBe(true);
  });

  it("applies the same scoped visibility rules as MCP proxy regeneration", () => {
    const dataset = createDemoDataset();
    // The demo seed already has a same-name reference; give this visibility test its own winner.
    dataset.tools = dataset.tools.filter(tool => tool.name !== "github.create_issue");
    dataset.tools.push(
      proxyTool(),
      proxyTool({ id: "tool_proxy_other_project", projectId: "proj_other", name: "other.issue" })
    );

    expect(generateProxyToolSpecs(dataset, scope)).toContainEqual({
      name: "hub_github_create_issue",
      catalogToolName: "github.create_issue",
      description: "Create an issue.\nGoverned by Serai; policy decisions and receipts are recorded.",
      rawInputSchema: proxyTool().inputSchema
    });
    expect(generateProxyToolSpecs(dataset, scope).some((spec) => spec.catalogToolName === "other.issue")).toBe(false);
  });

  it("does not advertise proxies for manual references or declared-only backends", () => {
    const specs = generateProxyToolSpecsFromTools([
      proxyTool({ id: "tool_manual_reference", provider: "manual", name: "manual.run" }),
      proxyTool({
        id: "tool_manual_incomplete_route",
        provider: "manual",
        connectionId: "conn_manual",
        providerToolSlug: undefined,
        name: "manual.incomplete"
      }),
      proxyTool({ id: "tool_future_backend", executorBackend: "daytona", name: "sandbox.run" }),
      proxyTool({ id: "tool_wired", name: "native.run" })
    ]);

    expect(specs.map((spec) => spec.catalogToolName)).toEqual(["native.run"]);
  });

  it("advertises a historical manual tool only when its connection route is complete", () => {
    const specs = generateProxyToolSpecsFromTools([
      proxyTool({
        id: "tool_manual_connection_route",
        provider: "manual",
        connectionId: "conn_manual",
        providerToolSlug: "issue.create",
        name: "manual.issue_create"
      })
    ]);

    expect(specs).toMatchObject([{
      catalogToolName: "manual.issue_create",
      connectionRef: "conn_manual",
      providerToolName: "issue.create"
    }]);
  });
});
