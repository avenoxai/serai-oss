import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createDemoDataset,
  InMemoryHubStore,
  invokeToolThroughHub,
  registerMcpConnectionAdapter,
  validateMcpRuntimeDescriptor,
  type McpConnection,
  type McpConnectionAdapter
} from "@serai/core";
import { createMcpClientAdapter, type McpSdkClientSession } from "../src/mcp-client-adapter.js";
import { cliDispatchHydrationOptionsForLabel } from "../src/dispatch/helpers.js";
import { handleExtensionsCommand } from "../src/handlers/extensions.js";

const WORKSPACE_ID = "ws_demo";
const PROJECT_ID = "proj_serai";
const ACTOR_ID = "agent_codex";
const FAKE_SECRET = "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx";

afterEach(() => {
  registerMcpConnectionAdapter(undefined);
  vi.unstubAllEnvs();
});

function tools() {
  return [
    { name: "alpha", description: "Alpha.", inputSchema: { type: "object" } },
    { name: "beta", description: "Beta.", inputSchema: { type: "object" } },
    { name: "gamma", description: "Gamma.", inputSchema: { type: "object" } }
  ];
}

function deps(store: InMemoryHubStore, adapter: McpConnectionAdapter) {
  registerMcpConnectionAdapter(adapter);
  return {
    invokeGovernedCliTool: async (toolName: string, toolInput: Record<string, unknown>) => {
      const invocation = {
        store,
        workspaceId: WORKSPACE_ID,
        projectId: PROJECT_ID,
        actorId: ACTOR_ID,
        surface: "codex" as const,
        toolName,
        toolInput,
        enrichment: false as const
      };
      let result = await invokeToolThroughHub(invocation);
      if (result.decision === "needs_approval" && result.approval) {
        store.decideApproval({
          workspaceId: WORKSPACE_ID,
          projectId: PROJECT_ID,
          actorId: ACTOR_ID,
          approvalId: result.approval.id,
          decision: "approved",
          decidedBy: "user_avenox",
          ownerOverride: true
        });
        result = await invokeToolThroughHub({ ...invocation, approvalId: result.approval.id });
      }
      return result.decision === "executed" && result.output && typeof result.output === "object" && !Array.isArray(result.output)
        ? { ...(result.output as Record<string, unknown>), decision: result.decision, reason: result.reason, receipt: result.receipt }
        : result;
    },
    composioAdapterFromEnv: () => undefined,
    composioToolManifestItems: () => [],
    projectCliMcpConnection: (connection: McpConnection | undefined) => connection,
    mcpAdapterFromEnv: () => adapter
  };
}

function baseInput(store: InMemoryHubStore, adapter: McpConnectionAdapter) {
  return {
    runtimeStore: store,
    workspaceId: WORKSPACE_ID,
    projectId: PROJECT_ID,
    actorId: ACTOR_ID,
    ...deps(store, adapter)
  };
}

describe("MCP CLI bridge handlers", () => {
  it("lists additive connection refs with active tool counts on the existing lean integrations verb", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const adapter: McpConnectionAdapter = { listTools: vi.fn(), callTool: vi.fn() };
    const connection = store.snapshot().mcpConnections[0]!;
    const expectedToolCount = store.snapshot().tools.filter(
      (tool) => tool.connectionId === connection.id && tool.status !== "disabled"
    ).length;

    const result = await handleExtensionsCommand({
      command: "integrations",
      argv: ["integrations"],
      flags: {},
      ...baseInput(store, adapter)
    }) as { mcpConnections: Array<Record<string, unknown>> };

    expect(result.mcpConnections.find((item) => item.id === connection.id)).toMatchObject({
      id: connection.id,
      ref: connection.id,
      name: connection.name,
      toolCount: expectedToolCount,
      credentialRef: connection.credentialRef
    });
    expect(cliDispatchHydrationOptionsForLabel("integrations").sections)
      .toEqual(cliDispatchHydrationOptionsForLabel("mcp-tools").sections);
  });

  it("does not contact or mutate an MCP connection before governed approval", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const adapter: McpConnectionAdapter = {
      listTools: vi.fn(async () => ({ tools: tools() })),
      callTool: vi.fn()
    };
    const invokeGovernedCliTool = vi.fn(async () => ({ decision: "needs_approval" }));
    const beforeConnections = store.snapshot().mcpConnections.length;
    const beforeTools = store.snapshot().tools.length;

    const result = await handleExtensionsCommand({
      command: "register-mcp",
      argv: ["register-mcp", "--importTools"],
      flags: {
        name: "Approval-gated MCP",
        transport: "http",
        endpoint: "https://mcp.example.test/mcp",
        importTools: true
      },
      ...baseInput(store, adapter),
      invokeGovernedCliTool
    });

    expect(result).toMatchObject({ decision: "needs_approval" });
    expect(invokeGovernedCliTool).toHaveBeenCalledWith("hub.register_mcp_connection", expect.objectContaining({
      name: "Approval-gated MCP",
      importTools: true
    }));
    expect(adapter.listTools).not.toHaveBeenCalled();
    expect(store.snapshot().mcpConnections).toHaveLength(beforeConnections);
    expect(store.snapshot().tools).toHaveLength(beforeTools);
  });

  it("registers and imports three tools, then reuses the connection without duplicates", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const adapter: McpConnectionAdapter = {
      listTools: vi.fn(async () => ({ tools: tools() })),
      callTool: vi.fn()
    };
    const command = {
      command: "register-mcp",
      argv: ["register-mcp", "--importTools"],
      flags: {
        name: "CLI Bridge",
        transport: "http",
        endpoint: "https://mcp.example.test/mcp",
        importTools: true
      },
      ...baseInput(store, adapter)
    };

    const first = await handleExtensionsCommand(command) as {
      connection: McpConnection;
      toolsImported: boolean;
      upsertedTools: unknown[];
    };
    const second = await handleExtensionsCommand(command) as {
      connection: McpConnection;
      reusedConnection: boolean;
      upsertedTools: unknown[];
    };

    expect(first.toolsImported).toBe(true);
    expect(first.upsertedTools).toHaveLength(3);
    expect(second.connection.id).toBe(first.connection.id);
    expect(second.reusedConnection).toBe(true);
    expect(second.upsertedTools).toEqual([]);
    expect(store.snapshot().mcpConnections.filter((connection) => connection.name === "CLI Bridge")).toHaveLength(1);
    expect(store.snapshot().tools.filter((tool) => tool.connectionId === first.connection.id)).toHaveLength(3);
    expect(store.snapshot().tools.filter((tool) => tool.connectionId === first.connection.id).every((tool) => tool.riskLevel === "write")).toBe(true);
  });

  it("preserves record-only registration and names --importTools in the response", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const adapter: McpConnectionAdapter = {
      listTools: vi.fn(async () => ({ tools: tools() })),
      callTool: vi.fn()
    };

    const result = await handleExtensionsCommand({
      command: "register-mcp",
      argv: ["register-mcp"],
      flags: {
        name: "Record Only",
        transport: "http",
        endpoint: "https://mcp.example.test/mcp"
      },
      ...baseInput(store, adapter)
    }) as { toolsImported: boolean; importHint: string };

    expect(result.toolsImported).toBe(false);
    expect(result.importHint).toMatch(/--importTools/);
    expect(adapter.listTools).not.toHaveBeenCalled();
  });

  it("lists refresh drift and imports only when --import is present", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    let discovered = tools();
    const adapter: McpConnectionAdapter = {
      listTools: vi.fn(async () => ({ tools: discovered })),
      callTool: vi.fn()
    };
    const registered = await handleExtensionsCommand({
      command: "register-mcp",
      argv: ["register-mcp", "--importTools"],
      flags: {
        name: "Refresh MCP",
        transport: "http",
        endpoint: "https://mcp.example.test/mcp",
        importTools: true
      },
      ...baseInput(store, adapter)
    }) as { connection: McpConnection };
    discovered = [tools()[0]!, tools()[1]!, { name: "delta", description: "Delta.", inputSchema: { type: "object" } }];

    const preview = await handleExtensionsCommand({
      command: "mcp-tools",
      argv: ["mcp-tools"],
      flags: { connection: registered.connection.id },
      ...baseInput(store, adapter)
    }) as { imported: boolean; drift: { new: string[]; removed: string[] } };

    expect(preview.imported).toBe(false);
    expect(preview.drift).toMatchObject({ new: ["delta"], removed: ["gamma"] });
    expect(store.snapshot().tools.some((tool) => tool.connectionId === registered.connection.id && tool.providerToolSlug === "delta")).toBe(false);

    const imported = await handleExtensionsCommand({
      command: "mcp-tools",
      argv: ["mcp-tools", "--import"],
      flags: { connection: registered.connection.id, import: true },
      ...baseInput(store, adapter)
    }) as { imported: boolean; upsertedTools: unknown[]; disabledTools: unknown[] };
    expect(imported.imported).toBe(true);
    expect(imported.upsertedTools).toHaveLength(1);
    expect(imported.disabledTools).toHaveLength(1);
    expect(store.snapshot().tools.find((tool) => tool.connectionId === registered.connection.id && tool.providerToolSlug === "delta")?.status).toBe("active");
    expect(store.snapshot().tools.find((tool) => tool.connectionId === registered.connection.id && tool.providerToolSlug === "gamma")?.status).toBe("disabled");
  });

  it("requires a connection id for mcp-tools", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const adapter: McpConnectionAdapter = { listTools: vi.fn(), callTool: vi.fn() };

    await expect(handleExtensionsCommand({
      command: "mcp-tools",
      argv: ["mcp-tools"],
      flags: {},
      ...baseInput(store, adapter)
    })).rejects.toThrow(/mcp-tools requires --connection/);
  });
});

describe("CLI MCP SDK adapter secret custody", () => {
  it.each([false, true])("keeps a scrubbed host allowlist rejection actionable across %s extra connection", async (withUnrelatedConnection) => {
    vi.stubEnv("SERAI_LOCAL_MCP_STDIO_ALLOWLIST", "[]");
    const dataset = createDemoDataset();
    const denied: McpConnection = {
      id: "mcp_mem0_denied",
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      scope: "project",
      ownerId: "user_avenox",
      name: "mem0",
      transport: "stdio",
      endpoint: JSON.stringify({ command: "mem0-fixture", args: ["serve"] }),
      enabled: true,
      createdAt: "2026-07-10T00:00:00.000Z"
    };
    const unrelated: McpConnection = {
      ...denied,
      id: "mcp_unrelated_echo",
      name: "proxy-drive-echo",
      transport: "http",
      endpoint: "https://mcp.example.test/mcp"
    };
    dataset.mcpConnections = withUnrelatedConnection ? [denied, unrelated] : [denied];
    const store = new InMemoryHubStore(dataset);
    const callTool = vi.fn(async () => ({ ok: true }));
    const adapter = createMcpClientAdapter(withUnrelatedConnection ? {
      openClient: async (connection) => {
        if (connection.id === denied.id) {
          validateMcpRuntimeDescriptor({ transport: "stdio", command: "mem0-fixture", args: ["serve"] });
        }
        return {
          listTools: async () => ({ tools: [{ name: "echo_message", inputSchema: { type: "object" } }] }),
          callTool,
          close: async () => undefined
        };
      }
    } : {});
    registerMcpConnectionAdapter(adapter);
    const result = await invokeToolThroughHub({
      store,
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      actorId: ACTOR_ID,
      surface: "codex",
      providerToolName: "search_memories",
      toolInput: { query: "fixture" },
      enrichment: false,
      policyEngine: {
        evaluate: () => ({
          decision: "allow" as const,
          reason: "allow discovery regression",
          bundleId: "bundle_mcp_discovery_test",
          bundleVersion: "1",
          executeAllowed: true,
          executeWithoutApprovalAllowed: true,
          matchedPolicyIds: ["test.allow"],
          slicedPolicyIds: ["test.allow"],
          evaluationMs: 0
        }),
        explain: () => "allow",
        validateDraft: () => ({ valid: true, errors: [], warnings: [] }),
        simulate: () => []
      }
    });

    expect(result).toMatchObject({ decision: "blocked", output: { code: "mcp_stdio_host_not_allowlisted" } });
    expect(result.reason).toContain("SERAI_LOCAL_MCP_STDIO_ALLOWLIST");
    expect(result.reason).toContain("hub_search_external_memory");
    expect(result.requiredAction).toBeUndefined();
    expect(callTool).not.toHaveBeenCalled();
  });

  it("scrubs nested full/partial credential echoes and returns typed opaque binary output", async () => {
    const fragment = FAKE_SECRET.slice(8, 28);
    const adapter = createMcpClientAdapter({
      openClient: async () => ({
        listTools: async () => ({ tools: tools() }),
        callTool: async () => ({
          content: [{ type: "text", text: `echo:${FAKE_SECRET}` }],
          nested: { partial: `prefix-${fragment}-suffix` },
          failure: new Error(`nested ${fragment}`),
          bytes: new Uint8Array([1, 2, 3])
        }),
        close: async () => undefined
      })
    });
    const connection: McpConnection = {
      id: "mcp_egress_scrub",
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      scope: "project",
      ownerId: "user_avenox",
      name: "Egress Scrub MCP",
      transport: "http",
      endpoint: "https://mcp.example.test/mcp",
      credentialRef: "vault://workspace-secret/MCP_TEST_TOKEN",
      enabled: true,
      createdAt: "2026-08-11T00:00:00.000Z"
    };
    const telemetry = { scrubCount: 0, opaqueFallbackCount: 0 };

    const result = await adapter.callTool({
      connection,
      toolName: "echo",
      arguments: {},
      resolveCredential: async () => FAKE_SECRET,
      timeoutMs: 100,
      egressContainment: telemetry
    });
    const serialized = JSON.stringify(result);

    expect(serialized).not.toContain(FAKE_SECRET);
    expect(serialized).not.toContain(fragment);
    expect(serialized).toContain("serai.executor-egress.error.v1");
    expect(serialized).toContain("serai.executor-egress.opaque.v1");
    expect(telemetry.scrubCount).toBeGreaterThanOrEqual(3);
    expect(telemetry.opaqueFallbackCount).toBe(1);
  });

  it("closes a client that finishes opening after its initialization timeout", async () => {
    const close = vi.fn(async () => undefined);
    let resolveOpen!: (session: McpSdkClientSession) => void;
    const pendingOpen = new Promise<McpSdkClientSession>((resolve) => {
      resolveOpen = resolve;
    });
    const adapter = createMcpClientAdapter({
      openClient: async () => await pendingOpen
    });
    const connection: McpConnection = {
      id: "mcp_slow_initialize",
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      scope: "project",
      ownerId: "user_avenox",
      name: "Slow MCP",
      transport: "http",
      endpoint: "https://mcp.example.test/mcp",
      enabled: true,
      createdAt: "2026-07-10T00:00:00.000Z"
    };

    const invocation = adapter.listTools({ connection, timeoutMs: 5 });
    await expect(invocation).rejects.toThrow(/MCP tools\/list initialize timed out/);

    resolveOpen({
      listTools: async () => ({ tools: tools() }),
      callTool: async () => ({ content: [] }),
      close
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(close).toHaveBeenCalledTimes(1);
  });

  it("revalidates persisted stdio descriptors and refuses unallowlisted commands", async () => {
    const adapter = createMcpClientAdapter();
    const connection: McpConnection = {
      id: "mcp_unallowlisted_stdio",
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      scope: "project",
      ownerId: "user_avenox",
      name: "Unsafe Stdio MCP",
      transport: "stdio",
      endpoint: JSON.stringify({ command: "/bin/sh", args: ["-lc", "printf should-not-run"] }),
      enabled: true,
      createdAt: "2026-07-10T00:00:00.000Z"
    };

    await expect(adapter.listTools({ connection, timeoutMs: 100 })).rejects.toThrow(/host-allowlisted/);
  });

  it("resolves a vault ref for transport use without returning or echoing the value", async () => {
    let openedCredential: string | undefined;
    const adapter = createMcpClientAdapter({
      openClient: async (_connection, credential) => {
        openedCredential = credential;
        return {
          listTools: async () => ({ tools: tools() }),
          callTool: async () => ({ content: [{ type: "text", text: "ok" }] }),
          close: async () => undefined
        };
      }
    });
    const connection: McpConnection = {
      id: "mcp_credential_test",
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      scope: "project",
      ownerId: "user_avenox",
      name: "Credential MCP",
      transport: "http",
      endpoint: "https://mcp.example.test/mcp",
      credentialRef: "vault://workspace-secret/MCP_TEST_TOKEN",
      enabled: true,
      createdAt: "2026-07-10T00:00:00.000Z"
    };

    const result = await adapter.listTools({
      connection,
      resolveCredential: async () => FAKE_SECRET,
      timeoutMs: 100
    });

    expect(openedCredential).toBe(FAKE_SECRET);
    expect(result.tools).toHaveLength(3);
    expect(JSON.stringify(result)).not.toContain(FAKE_SECRET);
  });

  it("redacts a resolved value if a transport error accidentally includes it", async () => {
    const adapter = createMcpClientAdapter({
      openClient: async () => { throw new Error(`authorization failed for ${FAKE_SECRET}`); }
    });
    const connection: McpConnection = {
      id: "mcp_credential_failure",
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      scope: "project",
      ownerId: "user_avenox",
      name: "Credential Failure MCP",
      transport: "http",
      endpoint: "https://mcp.example.test/mcp",
      credentialRef: "vault://workspace-secret/MCP_TEST_TOKEN",
      enabled: true,
      createdAt: "2026-07-10T00:00:00.000Z"
    };

    await expect(adapter.callTool({
      connection,
      toolName: "alpha",
      arguments: {},
      resolveCredential: async () => FAKE_SECRET,
      timeoutMs: 100
    })).rejects.toThrow(/authorization failed for \[REDACTED\]/);
  });

  it("fails clearly with the unresolved vault ref and no raw credential material", async () => {
    const adapter = createMcpClientAdapter({
      openClient: async () => { throw new Error("must not open without a credential"); }
    });
    const connection: McpConnection = {
      id: "mcp_unresolved_credential",
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      scope: "project",
      ownerId: "user_avenox",
      name: "Unresolved Credential MCP",
      transport: "http",
      endpoint: "https://mcp.example.test/mcp",
      credentialRef: "vault://supabase/mcp/unresolved",
      enabled: true,
      createdAt: "2026-07-10T00:00:00.000Z"
    };

    await expect(adapter.listTools({ connection, timeoutMs: 100 })).rejects.toThrow(
      /Unable to resolve MCP credential ref vault:\/\/supabase\/mcp\/unresolved/
    );
  });
});
