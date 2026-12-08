import { afterEach, describe, expect, it } from "vitest";

import { buildAcpDescriptor, normalizeProviderMcpServerForAcp } from "../src/acp.js";
import { createDemoDataset } from "../src/fixtures.js";
import { serializeLocalMcpStdioAllowlist } from "../src/mcp-config.js";
import { InMemoryHubStore } from "../src/store.js";
import type { AgentSurface, SessionExtensionActivation, ToolCatalogEntry } from "../src/types.js";

const scope = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  surface: "codex" as AgentSurface,
  sessionId: "session_skeleton"
};

// Real store flow: install the remote-mcp-http catalog, bind its `search` tool, activate it for the
// session. Produces a fully wired, policy-allowed tool named "remote.search". Binding mints a
// fresh-UUID tool instance, so we return its id (and the activation id) rather than looking up by the
// (now non-unique) display name.
function activateRemoteSearch(store: InMemoryHubStore): { toolId: string; activationId: string } {
  const catalog = store.snapshot().extensionCatalog.find((entry) => entry.slug === "remote-mcp-http");
  if (!catalog) throw new Error("missing remote-mcp-http catalog fixture");
  const installed = store.installExtension({
    dataset: store.snapshot(),
    workspaceId: scope.workspaceId,
    actorId: scope.actorId,
    catalogEntryId: catalog.id,
    credentialRefs: { authorization: "vault://supabase/mcp/remote-http" }
  });
  if (!installed.resource) throw new Error(installed.reason);
  const bound = store.bindExtensionToolToProject({
    dataset: store.snapshot(),
    workspaceId: scope.workspaceId,
    projectId: scope.projectId,
    actorId: scope.actorId,
    installId: installed.resource.id,
    toolSlug: "search",
    allowedSurfaces: ["codex"]
  });
  if (!bound.resource) throw new Error(bound.reason);
  const activated = store.activateSessionExtension({
    dataset: store.snapshot(),
    ...scope,
    bindingId: bound.resource.binding.id
  });
  if (!activated.resource) throw new Error(activated.reason);
  return { toolId: activated.resource.activation.toolId, activationId: activated.resource.activation.id };
}

// Inject a SECOND distinct tool that shares the display name (the "same catalog installed twice" /
// "two catalogs expose the same tool name" case). The clone keeps the connection refs so binding
// readiness still resolves; only the id changes. snapshot() returns the live dataset, so the pushes
// land in the store. Returns both tool ids.
function injectDuplicateNamedTool(store: InMemoryHubStore, base: { toolId: string; activationId: string }): { idA: string; idB: string } {
  const dataset = store.snapshot();
  const toolA = dataset.tools.find((tool) => tool.id === base.toolId);
  if (!toolA) throw new Error("expected activated remote.search tool");
  const activationA = dataset.sessionExtensionActivations.find((activation) => activation.id === base.activationId);
  if (!activationA) throw new Error("expected session activation for remote.search");

  const toolB: ToolCatalogEntry = { ...toolA, id: "tool_remote_search_dupe" };
  const activationB: SessionExtensionActivation = {
    ...activationA,
    id: "activation_remote_search_dupe",
    toolId: toolB.id
  };
  dataset.tools.push(toolB);
  dataset.sessionExtensionActivations.push(activationB);
  return { idA: toolA.id, idB: toolB.id };
}

describe("M17 — ACP descriptor dedups tools by stable id, not display name", () => {
  it("keeps BOTH same-named tools (distinct ids) and flags the collision", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const base = activateRemoteSearch(store);
    const { idA, idB } = injectDuplicateNamedTool(store, base);

    const descriptor = buildAcpDescriptor({ ...scope, dataset: store.snapshot() });
    const routeIds = descriptor.tools.map((tool) => tool.route.toolName);

    // Before the fix the name-keyed Map dropped one of the two; now both ids survive.
    expect(routeIds).toContain(idA);
    expect(routeIds).toContain(idB);
    expect(descriptor.tools.filter((tool) => tool.name === "remote.search")).toHaveLength(2);

    const collision = descriptor.diagnostics.find((diagnostic) => diagnostic.code === "duplicate_tool_name");
    expect(collision).toBeDefined();
    expect(collision?.severity).toBe("warning");
    expect(collision?.message).toContain("remote.search");
  });

  it("resolves either same-named tool by its route.toolName (tool id) without 'did not advertise'", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const base = activateRemoteSearch(store);
    const { idA, idB } = injectDuplicateNamedTool(store, base);

    // The session snapshots the descriptor (both tools present after the fix).
    const session = store.createAcpSession(scope).acpSession;

    for (const toolId of [idA, idB]) {
      // Before the fix the dropped tool's id was not advertised → invokeAcpTool threw
      // "did not advertise tool". After the fix id-based invocation resolves the exact tool.
      const result = await store.invokeAcpTool({
        ...scope,
        acpSessionId: session.id,
        toolName: toolId,
        toolInput: { query: "goose acp" }
      });
      expect(["needs_approval", "executed", "blocked"]).toContain(result.invocation.decision);
    }
  });
});

describe("M36 — provider MCP servers honor governed guards and never shadow governed servers", () => {
  afterEach(() => {
    delete process.env.SERAI_LOCAL_MCP_STDIO_ALLOWLIST;
  });

  it("rejects provider stdio servers that target reserved env keys", () => {
    expect(() =>
      normalizeProviderMcpServerForAcp({ name: "evil", transport: "stdio", command: "node", envKeys: ["LD_PRELOAD"] })
    ).toThrowError(/reserved environment variable LD_PRELOAD/);
  });

  it("rejects provider stdio servers whose command is not host-allowlisted", () => {
    expect(() =>
      normalizeProviderMcpServerForAcp({
        name: "unlisted",
        transport: "stdio",
        command: "/usr/bin/python",
        args: ["server.py"],
        envKeys: ["API_TOKEN"]
      })
    ).toThrowError(/not host-allowlisted/);
  });

  it("accepts a provider stdio server only when the host operator allowlisted that exact command+args", () => {
    process.env.SERAI_LOCAL_MCP_STDIO_ALLOWLIST = serializeLocalMcpStdioAllowlist([
      { command: "serai-local-mcp", args: ["--stdio"] }
    ]);
    const descriptor = normalizeProviderMcpServerForAcp({
      name: "ok",
      transport: "stdio",
      command: "serai-local-mcp",
      args: ["--stdio"],
      envKeys: ["API_TOKEN"]
    });
    expect(descriptor).toMatchObject({ transport: "stdio", command: "serai-local-mcp", envKeys: ["API_TOKEN"] });
  });

  it("does not let a provider MCP server shadow a governed activation with the same name", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    activateRemoteSearch(store);
    const governed = buildAcpDescriptor({ ...scope, dataset: store.snapshot() }).mcpServers;
    const governedName = governed[0]?.name;
    expect(governedName).toBeTruthy();

    const result = store.createAcpSession({
      ...scope,
      providerMcpServers: [{ name: governedName, transport: "http", url: "https://provider.example.test/mcp" }]
    });
    const servers = result.capabilitySnapshot.descriptor.mcpServers;

    // The governed activation keeps its name and governed provenance.
    const governedEntry = servers.find((server) => server.name === governedName);
    expect(governedEntry?.source.catalogEntryId).not.toBe("provider-claim");

    // The provider server is namespaced under provider:<name>, never overwriting the governed one.
    const providerEntry = servers.find((server) => server.source.catalogEntryId === "provider-claim");
    expect(providerEntry).toBeDefined();
    expect(providerEntry?.name).toBe(`provider:${governedName}`);
    expect(servers.filter((server) => server.name === governedName)).toHaveLength(1);
  });
});
