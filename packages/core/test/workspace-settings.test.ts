import { afterEach, describe, expect, it } from "vitest";

import { UnknownWorkspaceError } from "../src/context/scope.js";
import { createDemoDataset } from "../src/fixtures.js";
import { registerMcpConnectionAdapter } from "../src/extensions/mcp-connections.js";
import { rehomeOffboardedSeatBindingsOnStore } from "../src/sharing/orchestrators.js";
import { InMemoryHubStore } from "../src/store.js";
import type { SupabaseStoreContext } from "../src/supabase/context.js";
import { updateWorkspaceSettings as updateSupabaseWorkspaceSettings } from "../src/supabase/repositories/workspace.js";
import { executeGovernedTool } from "../src/tool-executors.js";
import type { McpConnection, ToolCatalogEntry } from "../src/types.js";

afterEach(() => {
  registerMcpConnectionAdapter(undefined);
});

describe("workspace settings", () => {
  it("merge-patches settings and deletes null keys", () => {
    const store = new InMemoryHubStore(createDemoDataset());

    const added = store.updateWorkspaceSettings("ws_demo", { theme: "dark", allowHostExecution: false });
    expect(added.settings).toMatchObject({ theme: "dark", allowHostExecution: false });

    const deleted = store.updateWorkspaceSettings("ws_demo", { allowHostExecution: null });
    expect(deleted.settings).toMatchObject({ theme: "dark" });
    expect(deleted.settings).not.toHaveProperty("allowHostExecution");
  });

  it("blocks non-admin actors and receipts only boolean before/after values", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const result = store.setWorkspaceHostExecution({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_readonly",
      allowHostExecution: false
    });

    expect(result).toMatchObject({ decision: "block", requiredPermission: "admin" });
    expect(result.receipt).toMatchObject({ toolName: "hub_workspace_settings", status: "blocked" });
    expect(result.receipt.metadata).toEqual({ setting: "allowHostExecution", before: true, after: false });
    expect(store.snapshot().workspaces.find((item) => item.id === "ws_demo")?.settings?.allowHostExecution).toBe(true);
  });

  it("persists the planned receipt before applying an admin mutation", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const result = store.setWorkspaceHostExecution({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      allowHostExecution: false
    });

    expect(result).toMatchObject({
      decision: "allow",
      resource: { before: true, after: false },
      workspace: { settings: { allowHostExecution: false } }
    });
    expect(result.receipt).toMatchObject({ toolName: "hub_workspace_settings", status: "planned" });
    expect(result.receipt.metadata).toEqual({ setting: "allowHostExecution", before: true, after: false });
    expect(store.snapshot().receipts.some((receipt) => receipt.id === result.receipt.id)).toBe(true);
  });

  it("closes the host-execution gate on a fresh real-store snapshot", async () => {
    const dataset = createDemoDataset();
    const connection: McpConnection = {
      id: "mcp_workspace_setting",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      ownerId: "user_avenox",
      name: "Workspace setting fixture",
      transport: "stdio",
      endpoint: JSON.stringify({ command: "node", args: [] }),
      enabled: true,
      createdAt: "2026-07-12T00:00:00.000Z"
    };
    const tool: ToolCatalogEntry = {
      id: "tool_workspace_setting",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      connectionId: connection.id,
      provider: "mcp",
      providerToolSlug: "fixture.echo",
      name: "fixture.echo",
      namespace: "fixture",
      description: "Exercise the workspace host-execution gate.",
      riskLevel: "read",
      requiresApproval: false,
      inputSchema: {}
    };
    dataset.workspaces[0]!.settings = { allowHostExecution: false };
    dataset.mcpConnections.push(connection);
    dataset.tools.push(tool);
    const store = new InMemoryHubStore(dataset);

    store.setWorkspaceHostExecution({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      allowHostExecution: true
    });
    registerMcpConnectionAdapter({
      listTools: async () => ({ tools: [] }),
      callTool: async () => ({ echoed: true })
    });

    const result = await executeGovernedTool({
      dataset: store.snapshot(),
      store,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      tool,
      executorBackend: "local-mcp",
      toolInput: { message: "serai" }
    });

    expect(result).toMatchObject({ outcome: "executed", output: { echoed: true } });
  });
});

// Issue #435: the CLI and MCP boundaries classify on the error TYPE. These producers threw a plain
// Error with the same text, so the caller got the generic code and no workspace list.
describe("unknown workspace producers raise the typed error", () => {
  const producers: Array<[string, (dataset: ReturnType<typeof createDemoDataset>, workspaceId: string) => unknown]> = [
    ["InMemoryHubStore.updateWorkspaceSettings", (dataset, workspaceId) =>
      new InMemoryHubStore(dataset).updateWorkspaceSettings(workspaceId, { theme: "dark" })],
    ["the Supabase workspace repository's updateWorkspaceSettings", (dataset, workspaceId) =>
      // Throws before any client call: the lookup reads only the hydrated dataset.
      updateSupabaseWorkspaceSettings({ dataset } as unknown as SupabaseStoreContext, workspaceId, { theme: "dark" })],
    ["rehomeOffboardedSeatBindingsOnStore", (dataset, workspaceId) =>
      rehomeOffboardedSeatBindingsOnStore(new InMemoryHubStore(dataset), { workspaceId, actorId: "user_avenox", disabledOwnerId: "user_gone" })]
  ];

  function thrown(run: () => unknown): unknown {
    try {
      run();
    } catch (error) {
      return error;
    }
    return undefined;
  }

  it.each(producers)("%s names the workspaces the store really holds", (_name, produce) => {
    const dataset = createDemoDataset();
    const held = dataset.workspaces.map((item) => item.id);
    expect(held.length).toBeGreaterThan(0);

    const error = thrown(() => produce(dataset, "ws_not_here"));

    expect(error).toBeInstanceOf(UnknownWorkspaceError);
    // The text other code matches on (`/^Unknown workspace:/`) stays byte-identical.
    expect((error as UnknownWorkspaceError).message).toBe("Unknown workspace: ws_not_here");
    expect((error as UnknownWorkspaceError).workspaceId).toBe("ws_not_here");
    expect((error as UnknownWorkspaceError).availableWorkspaces).toEqual(held);
  });

  it.each(producers)("%s reports an empty list for an empty store", (_name, produce) => {
    const dataset = createDemoDataset();
    dataset.workspaces = [];

    const error = thrown(() => produce(dataset, "ws_demo"));

    expect(error).toBeInstanceOf(UnknownWorkspaceError);
    expect((error as UnknownWorkspaceError).availableWorkspaces).toEqual([]);
  });

  it.each(producers)("%s leaves a known workspace alone", (_name, produce) => {
    const dataset = createDemoDataset();
    const error = thrown(() => produce(dataset, dataset.workspaces[0]!.id));
    expect(error).not.toBeInstanceOf(UnknownWorkspaceError);
  });
});
