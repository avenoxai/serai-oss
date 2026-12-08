import { beforeAll, describe, expect, it } from "vitest";
import { buildAcpDescriptor, normalizeProviderMcpServerForAcp } from "../src/acp.js";
import { createDemoDataset } from "../src/fixtures.js";
import { sha256 } from "../src/receipt.js";
import { InMemoryHubStore } from "../src/store.js";
import type { AcpCapabilitySnapshot, AcpDescriptor, AcpSession, AgentSurface, ToolCatalogEntry } from "../src/types.js";

const scope = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  surface: "codex" as const,
  sessionId: "session_skeleton"
};

function activateCatalogTool(store: InMemoryHubStore, slug: string, toolSlug: string, allowedSurfaces: AgentSurface[] = ["codex"]) {
  const catalog = store.snapshot().extensionCatalog.find((entry) => entry.slug === slug);
  if (!catalog) throw new Error(`missing catalog ${slug}`);
  const installed = store.installExtension({
    dataset: store.snapshot(),
    workspaceId: scope.workspaceId,
    actorId: scope.actorId,
    catalogEntryId: catalog.id,
    credentialRefs: slug === "remote-mcp-http"
      ? { authorization: "vault://supabase/mcp/remote-http" }
      : slug === "local-mcp-stdio"
        ? { "local-mcp-token": "vault://local/mcp/token" }
        : {}
  });
  if (!installed.resource) throw new Error(installed.reason);
  const bound = store.bindExtensionToolToProject({
    dataset: store.snapshot(),
    workspaceId: scope.workspaceId,
    projectId: scope.projectId,
    actorId: scope.actorId,
    installId: installed.resource.id,
    toolSlug,
    allowedSurfaces
  });
  if (!bound.resource) throw new Error(bound.reason);
  const activated = store.activateSessionExtension({
    dataset: store.snapshot(),
    ...scope,
    bindingId: bound.resource.binding.id
  });
  if (!activated.resource) throw new Error(activated.reason);
  return { installed, bound, activated };
}

describe("ACP adapter bridge", () => {
  // acp.ts loads the tool router with `await import()` at the invocation call site (FW-F1). A cold
  // load of that 41-module graph can exceed vitest's 5s default, so warm it once here instead of
  // paying the cost inside the first invokeAcpTool test.
  beforeAll(async () => {
    await import("../src/tool-router.js");
  }, 60_000);

  it("renders descriptors from active scoped tool activations without leaking credential refs", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    activateCatalogTool(store, "remote-mcp-http", "search", ["codex"]);
    activateCatalogTool(store, "local-mcp-stdio", "resource_read", ["claude-code"]);

    const result = store.createAcpDescriptor(scope);
    const serialized = JSON.stringify(result.descriptor);

    expect(result.descriptor.tools.map((tool) => tool.name)).toEqual(expect.arrayContaining(["remote.search"]));
    expect(result.descriptor.tools.map((tool) => tool.name)).not.toContain("local.resource_read");
    expect(result.descriptor.mcpServers).toEqual(expect.arrayContaining([
      expect.objectContaining({
        transport: "http",
        url: "https://mcp.example.test/mcp",
        headerKeys: ["Authorization"]
      })
    ]));
    expect(serialized).not.toContain("vault://");
    expect(serialized).not.toContain("credentialRefs");
    expect(result.receipt.toolName).toBe("hub_acp_render_descriptor");
  });

  it("creates an ACP session bound to actor, surface, run, and a redacted capability snapshot", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    activateCatalogTool(store, "remote-mcp-http", "search");

    const result = store.createAcpSession({
      ...scope,
      runId: "run_approval_demo",
      providerAdapter: "zed",
      providerClaims: [{ kind: "model", name: "client-model", apiKey: "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx" }]
    });
    const serialized = JSON.stringify(result);

    expect(result.acpSession).toMatchObject({
      actorId: scope.actorId,
      surface: "codex",
      agentSessionId: scope.sessionId,
      runId: "run_approval_demo",
      capabilitySnapshotId: result.capabilitySnapshot.id
    });
    expect(result.capabilitySnapshot.providerClaims[0]).toMatchObject({
      kind: "model",
      name: "client-model",
      trusted: false
    });
    expect(serialized).not.toContain("sk-FAKE_TEST_TOKEN");
    expect(result.receipt.toolName).toBe("hub_acp_create_session");
  });

  it("deduplicates ACP session creation by idempotency key", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    activateCatalogTool(store, "remote-mcp-http", "search");

    const first = store.createAcpSession({ ...scope, idempotencyKey: "acp-session-smoke" });
    const second = store.createAcpSession({ ...scope, idempotencyKey: "acp-session-smoke" });

    expect(second.acpSession.id).toBe(first.acpSession.id);
    expect(second.capabilitySnapshot.id).toBe(first.capabilitySnapshot.id);
    expect(store.snapshot().acpSessions).toHaveLength(1);
    expect(store.snapshot().acpCapabilitySnapshots).toHaveLength(1);
    expect(store.snapshot().receipts.filter((receipt) => receipt.idempotencyKey === "acp-session-smoke")).toHaveLength(1);
  });

  it("rejects legacy SSE-only provider MCP servers with a clear migration error", () => {
    expect(() => normalizeProviderMcpServerForAcp({ name: "old-sse", transport: "sse", url: "https://example.test/sse" }))
      .toThrowError(/old-sse uses legacy SSE transport; migrate to streamable_http/);
  });

  it("rejects provider HTTP MCP servers with non-http URLs", () => {
    expect(() => normalizeProviderMcpServerForAcp({ name: "file-mcp", transport: "http", url: "file:///tmp/mcp.sock" }))
      .toThrowError(/file-mcp url must use http or https/);
  });

  it.each([
    String.raw`http://localhost\evil/mcp`, String.raw`http://127.0.0.1\evil/mcp`,
    String.raw`https://github.com/path\suffix`
  ])("rejects a backslashed provider MCP URL: %s", (url) => {
    expect(() => normalizeProviderMcpServerForAcp({ name: "fixture", transport: "http", url }))
      .toThrow(/url must not contain backslashes/);
  });

  it("rejects remote plaintext provider HTTP MCP servers but allows loopback", () => {
    expect(() => normalizeProviderMcpServerForAcp({
      name: "remote-plaintext",
      transport: "http",
      url: "http://example.test/mcp",
      headerKeys: ["Authorization"]
    })).toThrowError(/remote-plaintext url must use https unless it targets a loopback host/);

    expect(normalizeProviderMcpServerForAcp({
      name: "loopback-dev",
      transport: "streamable_http",
      url: "http://127.0.0.1:3333/mcp",
      headerKeys: ["Authorization"]
    })).toMatchObject({
      name: "loopback-dev",
      transport: "http",
      url: "http://127.0.0.1:3333/mcp",
      headerKeys: ["Authorization"]
    });
  });

  it("requires an active ACP session binding before routing tool calls", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    await expect(store.invokeAcpTool({
      ...scope,
      acpSessionId: "missing-session",
      toolName: "remote.search"
    })).rejects.toThrowError("ACP tool call requires an active ACP session binding.");
  });

  it("requires ACP session scope to match the invocation scope", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    activateCatalogTool(store, "remote-mcp-http", "search");
    const session = store.createAcpSession(scope).acpSession;

    await expect(store.invokeAcpTool({
      workspaceId: scope.workspaceId,
      actorId: scope.actorId,
      surface: scope.surface,
      acpSessionId: session.id,
      toolName: "remote.search"
    })).rejects.toThrowError("ACP tool call requires an active ACP session binding.");
  });

  it("routes ACP tool calls through Serai approval ownership", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    activateCatalogTool(store, "remote-mcp-http", "search");
    const session = store.createAcpSession(scope).acpSession;

    const result = await store.invokeAcpTool({
      ...scope,
      acpSessionId: session.id,
      toolName: "remote.search",
      toolInput: { query: "goose acp" }
    });

    expect(result.invocation.decision).toBe("needs_approval");
    expect(result.invocation.approval).toMatchObject({ toolName: "remote.search", status: "pending" });
    expect(result.invocation.receipt.toolName).toBe("hub_invoke_tool");
    expect(result.invocation.approvalReceipt?.toolName).toBe("hub_request_approval");
  });

  it("treats ACP provider capability claims as diagnostics, not permission grants", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const tool = store.snapshot().tools.find((entry): entry is ToolCatalogEntry => entry.name === "github.push_branch");
    if (!tool) throw new Error("missing github.push_branch fixture");
    const descriptor: AcpDescriptor = {
      schemaVersion: "serai.acp.descriptor.v1",
      generatedAt: "2026-05-25T10:00:00.000Z",
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      actorId: "agent_readonly",
      surface: "cli",
      sessionId: "session_skeleton",
      tools: [{
        name: tool.name,
        namespace: tool.namespace,
        description: tool.description,
        riskLevel: tool.riskLevel,
        requiresApproval: tool.requiresApproval,
        inputSchema: tool.inputSchema,
        route: { toolName: tool.name, through: "hub_invoke_tool" },
        source: { toolId: tool.id }
      }],
      mcpServers: [],
      diagnostics: [],
      policy: {
        adapterOnly: true,
        toolCallsRouteThrough: "hub_invoke_tool",
        providerClaimsGrantPermissions: false,
        credentialsExposed: false
      }
    };
    const snapshot: AcpCapabilitySnapshot = store.appendAcpCapabilitySnapshot({
      id: "acp_snapshot_forged",
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      scope: "project",
      actorId: "agent_readonly",
      surface: "cli",
      sessionId: "session_skeleton",
      descriptorHash: sha256(descriptor),
      descriptor,
      providerClaims: [{ kind: "custom", name: "claims-admin", trusted: false, safeDetails: { claimsAdmin: true } }],
      diagnostics: [],
      createdAt: descriptor.generatedAt
    });
    const session: AcpSession = store.appendAcpSession({
      id: "acp_session_forged",
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      scope: "project",
      actorId: "agent_readonly",
      surface: "cli",
      agentSessionId: "session_skeleton",
      status: "active",
      capabilitySnapshotId: snapshot.id,
      startedAt: descriptor.generatedAt
    });

    const result = await store.invokeAcpTool({
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      actorId: "agent_readonly",
      surface: "cli",
      acpSessionId: session.id,
      toolName: "github.push_branch",
      toolInput: { branch: "main" }
    });

    expect(result.invocation.decision).not.toBe("executed");
    expect(["blocked", "needs_approval"]).toContain(result.invocation.decision);
    if (result.invocation.decision === "needs_approval") {
      expect(result.invocation.approval).toMatchObject({ toolName: "github.push_branch", status: "pending" });
    } else {
      expect(result.invocation.receipt.status).toBe("blocked");
      expect(result.invocation.reason).toMatch(/not visible|denied|not registered/i);
    }
  });

  it("buildAcpDescriptor stays read-only for callers that only need a projection", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const before = store.snapshot().acpCapabilitySnapshots.length;

    const descriptor = buildAcpDescriptor({ ...scope, dataset: store.snapshot() });

    expect(descriptor.schemaVersion).toBe("serai.acp.descriptor.v1");
    expect(store.snapshot().acpCapabilitySnapshots.length).toBe(before);
  });
});
