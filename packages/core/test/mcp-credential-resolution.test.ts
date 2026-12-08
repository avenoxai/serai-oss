import { describe, expect, it, vi } from "vitest";

import { createDemoDataset } from "../src/fixtures.js";
import { resolveMcpCredentialRef } from "../src/extensions/mcp-connections.js";
import { resolveMcpPassthroughToolOnStore } from "../src/extensions/mcp-tool-sync.js";
import { invokeToolThroughHub } from "../src/index.js";
import { MEM0_WORKSPACE_SECRET_NAME, buildMem0CredentialRef, buildMem0WorkspaceSecretCredentialRef } from "../src/mem0.js";
import { setWorkspaceSecretOnStore } from "../src/secrets.js";
import { InMemoryHubStore } from "../src/store.js";
import type { McpConnection } from "../src/types.js";

const WORKSPACE = "ws_demo";
const PROJECT = "proj_serai";
const ADMIN_ACTOR = "agent_codex";

function connectionScope(): Pick<McpConnection, "workspaceId" | "projectId"> {
  return { workspaceId: WORKSPACE, projectId: PROJECT };
}

function storeWithMem0Secret(value: string): InMemoryHubStore {
  const store = new InMemoryHubStore(createDemoDataset());
  setWorkspaceSecretOnStore(store, {
    workspaceId: WORKSPACE,
    projectId: PROJECT,
    actorId: ADMIN_ACTOR,
    name: MEM0_WORKSPACE_SECRET_NAME,
    value
  });
  return store;
}

function mcpConnection(overrides: Partial<McpConnection> = {}): McpConnection {
  return {
    id: "mcp_conn_mem0_fixture",
    workspaceId: WORKSPACE,
    projectId: PROJECT,
    scope: "project",
    ownerId: "user_avenox",
    name: "mem0",
    transport: "stdio",
    endpoint: JSON.stringify({ command: "mem0-mcp", args: [], envKeys: ["MEM0_API_KEY"] }),
    enabled: true,
    createdAt: "2026-09-03T00:00:00.000Z",
    ...overrides
  };
}

describe("resolveMcpCredentialRef", () => {
  it("resolves the canonical vault://workspace-secret ref out of the hub's own secret store", async () => {
    const store = storeWithMem0Secret("mem0-store-credential");

    await expect(resolveMcpCredentialRef({
      store,
      connection: connectionScope(),
      credentialRef: buildMem0WorkspaceSecretCredentialRef()
    })).resolves.toBe("mem0-store-credential");
  });

  // Regression (night-0903): a mem0 MCP connection registered in the legacy shape carries the LEGACY
  // `vault://mem0/<workspaceId>/<actorId>` ref. The generic resolver only understood
  // `vault://workspace-secret/NAME`, so every governed hub_invoke_tool against mem0 died with
  // "Configure the host vault resolver" even though the hub already held the key.
  it("resolves the legacy vault://mem0 ref from the workspace secret with no host resolver present", async () => {
    const store = storeWithMem0Secret("mem0-store-credential");

    await expect(resolveMcpCredentialRef({
      store,
      connection: connectionScope(),
      credentialRef: buildMem0CredentialRef(WORKSPACE, ADMIN_ACTOR)
    })).resolves.toBe("mem0-store-credential");
  });

  it("never sends a mem0 ref that names another workspace to a host-global resolver", async () => {
    const store = storeWithMem0Secret("mem0-store-credential");
    const resolveCredential = vi.fn(async () => "host-resolver-credential");

    await expect(resolveMcpCredentialRef({
      store,
      connection: connectionScope(),
      credentialRef: buildMem0CredentialRef("ws_other_tenant", ADMIN_ACTOR),
      resolveCredential
    })).rejects.toThrow(/No credential source was available\./);
    expect(resolveCredential).not.toHaveBeenCalled();
  });

  // The stub resolver above proves the ref did not reach hub custody, but only because something
  // else answered. With NO host resolver at all there is nothing to mask the boundary: a
  // foreign-workspace ref must fail outright rather than hand back the local secret.
  it("fails closed on a foreign-workspace mem0 ref when no host resolver can answer", async () => {
    const store = storeWithMem0Secret("mem0-store-credential");

    await expect(resolveMcpCredentialRef({
      store,
      connection: connectionScope(),
      credentialRef: buildMem0CredentialRef("ws_other_tenant", ADMIN_ACTOR)
    })).rejects.toThrow(/No credential source was available\./);
  });

  it.each([
    ["vault://mem0", "vault://mem0"],
    ["a mem0 ref with a missing actor segment", `vault://mem0/${WORKSPACE}`],
    ["a mem0 ref with an extra path segment", `vault://mem0/${WORKSPACE}/${ADMIN_ACTOR}/extra`]
  ])("does not treat or forward %s as credential custody", async (_label, credentialRef) => {
    const store = storeWithMem0Secret("mem0-store-credential");
    const resolveCredential = vi.fn(async () => "host-resolver-credential");

    await expect(resolveMcpCredentialRef({
      store,
      connection: connectionScope(),
      credentialRef,
      resolveCredential
    })).rejects.toThrow(/No credential source was available\./);
    expect(resolveCredential).not.toHaveBeenCalled();
  });

  // Previously a hub-shaped ref whose secret was simply not stored threw out of the store branch
  // and never reached the host resolver, so a host that COULD resolve it was silently skipped.
  it("falls back to the host resolver when the hub-shaped ref has no stored secret", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const resolveCredential = vi.fn(async () => "host-resolver-credential");

    await expect(resolveMcpCredentialRef({
      store,
      connection: connectionScope(),
      credentialRef: buildMem0WorkspaceSecretCredentialRef(),
      resolveCredential
    })).resolves.toBe("host-resolver-credential");
    expect(resolveCredential).toHaveBeenCalledWith(buildMem0WorkspaceSecretCredentialRef());
  });

  it("prefers hub custody over the host resolver when both can answer", async () => {
    const store = storeWithMem0Secret("mem0-store-credential");
    const resolveCredential = vi.fn(async () => "host-resolver-credential");

    await expect(resolveMcpCredentialRef({
      store,
      connection: connectionScope(),
      credentialRef: buildMem0CredentialRef(WORKSPACE, ADMIN_ACTOR),
      resolveCredential
    })).resolves.toBe("mem0-store-credential");
    expect(resolveCredential).not.toHaveBeenCalled();
  });

  it("names every attempted source and the exact repair when nothing resolves", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const resolveCredential = vi.fn(async () => {
      throw new Error("vault resolver offline");
    });

    await expect(resolveMcpCredentialRef({
      store,
      connection: connectionScope(),
      credentialRef: buildMem0CredentialRef(WORKSPACE, ADMIN_ACTOR),
      resolveCredential
    })).rejects.toThrow(
      new RegExp(
        `Unable to resolve MCP credential ref vault://mem0/${WORKSPACE}/${ADMIN_ACTOR}\\.`
        + ` Tried: workspace secret ${MEM0_WORKSPACE_SECRET_NAME}, host vault resolver\\.`
        + ` Store the secret in this workspace \\(vault://workspace-secret/${MEM0_WORKSPACE_SECRET_NAME}\\)`
        + " or configure a host vault resolver\\."
      )
    );
  });

  it("treats an empty resolver answer as unresolved rather than a credential", async () => {
    const store = new InMemoryHubStore(createDemoDataset());

    await expect(resolveMcpCredentialRef({
      store,
      connection: connectionScope(),
      credentialRef: buildMem0WorkspaceSecretCredentialRef(),
      resolveCredential: async () => ""
    })).rejects.toThrow(/Tried: workspace secret SERAI_MEM0_API_KEY, host vault resolver\./);
  });

  it("rejects a pending vault entry before consulting any resolver", async () => {
    const resolveCredential = vi.fn(async () => "should-not-be-used");

    await expect(resolveMcpCredentialRef({
      store: storeWithMem0Secret("mem0-store-credential"),
      connection: connectionScope(),
      credentialRef: "vault://pending/mem0",
      resolveCredential
    })).rejects.toThrow(/the vault entry is still pending\./);
    expect(resolveCredential).not.toHaveBeenCalled();
  });

  it("never leaks the resolved credential into the failure message", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    let caught: unknown;
    try {
      await resolveMcpCredentialRef({
        store,
        connection: connectionScope(),
        credentialRef: buildMem0WorkspaceSecretCredentialRef(),
        resolveCredential: async () => {
          throw new Error("boom");
        }
      });
    } catch (error) {
      caught = error;
    }
    expect((caught as Error).message).not.toMatch(/boom/);
  });
});

describe("resolveMcpPassthroughToolOnStore connection readiness", () => {
  // Regression (night-0903 / SP-3a): a legacy mem0 row can be `transport: stdio, endpoint: null`.
  // That connection can never be opened, but the router still treated it as invocable and burned
  // an adapter round trip before returning a generic `mcp_schema_discovery_failed`.
  it("fails fast with the connection identity when the row has no endpoint descriptor", async () => {
    const dataset = createDemoDataset();
    const broken = mcpConnection({ endpoint: undefined });
    dataset.mcpConnections = [broken];
    const store = new InMemoryHubStore(dataset);
    const listTools = vi.fn(async () => ({ tools: [] }));

    await expect(resolveMcpPassthroughToolOnStore(store, {
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      connectionRef: broken.id,
      providerToolName: "search_memories",
      adapter: { listTools, callTool: async () => ({ ok: true }) }
    })).rejects.toThrow(
      new RegExp(
        `MCP connection ${broken.id} \\(mem0\\) has no endpoint descriptor, so its stdio transport cannot be opened\\.`
        + " Re-register the connection with an endpoint before invoking search_memories through the hub\\."
      )
    );
    expect(listTools).not.toHaveBeenCalled();
  });

  it.each([
    ["an empty endpoint", ""],
    ["a whitespace-only endpoint", "   "]
  ])("treats %s as an unopenable connection", async (_label, endpoint) => {
    const dataset = createDemoDataset();
    const broken = mcpConnection({ endpoint });
    dataset.mcpConnections = [broken];
    const store = new InMemoryHubStore(dataset);

    await expect(resolveMcpPassthroughToolOnStore(store, {
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      connectionRef: broken.id,
      providerToolName: "search_memories"
    })).rejects.toThrow(/has no endpoint descriptor/);
  });

  // R1 regression: `resolveMcpProviderToolLocally` fans `resolveMcpPassthroughToolOnStore` over
  // EVERY enabled connection inside one Promise.all with no per-connection catch. A half-registered
  // row the caller never named must therefore not fail the whole fan-out — the legacy shape under
  // test (an endpoint-less mem0 row sitting beside working connections).
  it("drops an unopenable connection from a providerToolName-only fan-out instead of failing it", async () => {
    const dataset = createDemoDataset();
    const broken = mcpConnection({ id: "mcp_conn_broken_mem0", name: "mem0", endpoint: undefined });
    const healthy = mcpConnection({ id: "mcp_conn_healthy_github", name: "github" });
    dataset.mcpConnections = [broken, healthy];
    const store = new InMemoryHubStore(dataset);

    const result = await invokeToolThroughHub({
      store,
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      actorId: ADMIN_ACTOR,
      surface: "codex",
      providerToolName: "create_issue",
      toolInput: {},
      enrichment: false,
      inspection: false
    });

    // Policy still governs the call; the point is that resolution reached a decision at all
    // instead of rejecting on a connection the caller never named.
    expect(result.decision).not.toBe("failed");
    expect(JSON.stringify(result.output ?? {})).not.toMatch(/has no endpoint descriptor/);
    expect(result.plan?.tool.connectionId ?? healthy.id).toBe(healthy.id);
  });

  it("reports every unopenable connection when the whole fan-out is half-registered", async () => {
    const dataset = createDemoDataset();
    const broken = mcpConnection({ id: "mcp_conn_broken_only", name: "mem0", endpoint: undefined });
    dataset.mcpConnections = [broken];
    const store = new InMemoryHubStore(dataset);

    await expect(invokeToolThroughHub({
      store,
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      actorId: ADMIN_ACTOR,
      surface: "codex",
      providerToolName: "create_issue",
      toolInput: {},
      enrichment: false,
      inspection: false
    })).rejects.toThrow(
      /Every enabled MCP connection in this scope is missing an endpoint descriptor while resolving provider tool "create_issue"\./
    );
  });

  it("still resolves a connection that carries an endpoint descriptor", async () => {
    const dataset = createDemoDataset();
    const healthy = mcpConnection();
    dataset.mcpConnections = [healthy];
    const store = new InMemoryHubStore(dataset);

    const resolution = await resolveMcpPassthroughToolOnStore(store, {
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      connectionRef: healthy.id,
      providerToolName: "search_memories",
      adapter: {
        listTools: async () => ({
          tools: [{
            name: "search_memories",
            description: "Provider search.",
            inputSchema: { type: "object", properties: { query: { type: "string" } } }
          }]
        }),
        callTool: async () => ({ ok: true })
      }
    });

    expect(resolution.connection.id).toBe(healthy.id);
    expect(resolution.tool.providerToolSlug).toBe("search_memories");
    expect(resolution.schemaVerified).toBe(true);
  });
});
