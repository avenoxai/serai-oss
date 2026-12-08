import { afterEach, describe, expect, it } from "vitest";
import { resolveToolBindingReadiness, resolveToolMcpConnection } from "../src/context.js";
import { registerMcpConnectionAdapter, type McpConnectionAdapter } from "../src/extensions/mcp-connections.js";
import { createDemoDataset } from "../src/fixtures.js";
import { InMemoryHubStore } from "../src/store.js";
import { executeGovernedTool } from "../src/tool-executors.js";
import { invokeToolThroughHub } from "../src/tool-router.js";
import type { HubDataset, McpConnection, ToolCatalogEntry } from "../src/types.js";

// The local MCP executor must resolve a tool's connection with the same project-scope rule as
// readiness (`resolveToolBindingReadiness`), and additionally require the connection to be in
// scope for the invocation. A binding that readiness calls "not registered" must never reach the
// host adapter, the emergency-disable lookup, or a host-execution ticket.

const WORKSPACE = "ws_demo";
const PROJECT_A = "proj_serai";
const PROJECT_B = "proj_avenoxos";
const CONNECTION_ID = "mcp_scope_matrix";
const CONNECTION_NAME = "Scope matrix MCP";
const ENDPOINT = "https://mcp-scope-matrix.example.test/mcp";
const CREDENTIAL_REF = "vault://mcp/ws_demo/scope-matrix";
const FAKE_VAULT_SECRET = ["sk", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("-");
const NOT_CONFIGURED = `MCP connection ${CONNECTION_ID} is not configured in this scope.`;

type ScopeName = "global" | "A" | "B";
type InvocationName = "A" | "B" | "none";

function projectFor(name: ScopeName | InvocationName): string | undefined {
  if (name === "A") return PROJECT_A;
  if (name === "B") return PROJECT_B;
  return undefined;
}

function scopedConnection(scope: ScopeName, overrides: Partial<McpConnection> = {}): McpConnection {
  const projectId = projectFor(scope);
  return {
    id: CONNECTION_ID,
    workspaceId: WORKSPACE,
    scope: projectId ? "project" : "global",
    ...(projectId ? { projectId } : {}),
    ownerId: "user_avenox",
    name: CONNECTION_NAME,
    transport: "http",
    endpoint: ENDPOINT,
    credentialRef: CREDENTIAL_REF,
    enabled: true,
    createdAt: "2026-05-17T12:00:00.000Z",
    ...overrides
  };
}

function scopedTool(scope: Exclude<ScopeName, "B">, overrides: Partial<ToolCatalogEntry> = {}): ToolCatalogEntry {
  const projectId = projectFor(scope);
  return {
    id: "tool_mcp_scope_matrix",
    workspaceId: WORKSPACE,
    scope: projectId ? "project" : "global",
    ...(projectId ? { projectId } : {}),
    connectionId: CONNECTION_ID,
    provider: "mcp",
    providerToolSlug: "scope.read",
    name: "scope_matrix.read",
    namespace: "scope_matrix",
    description: "Read-only MCP tool used to exercise connection scope resolution.",
    riskLevel: "read",
    requiresApproval: false,
    inputSchema: { id: "string?" },
    executorBackend: "local-mcp",
    status: "active",
    ...overrides
  };
}

type AdapterCall = Parameters<McpConnectionAdapter["callTool"]>[0];

function installRecordingAdapter(): AdapterCall[] {
  const calls: AdapterCall[] = [];
  registerMcpConnectionAdapter({
    listTools: async () => ({ tools: [] }),
    callTool: async (input) => {
      calls.push(input);
      return { content: [{ type: "text", text: "connector-result" }] };
    }
  });
  return calls;
}

async function executeDirect(
  dataset: HubDataset,
  tool: ToolCatalogEntry,
  invocation: InvocationName,
  extra: { workspaceId?: string; hostTransport?: "offer"; adapter?: boolean } = {}
) {
  const calls = extra.adapter === false ? [] : installRecordingAdapter();
  const credentialLookups: string[] = [];
  const result = await executeGovernedTool({
    dataset,
    workspaceId: extra.workspaceId ?? WORKSPACE,
    projectId: projectFor(invocation),
    actorId: "agent_codex",
    surface: "codex",
    sessionId: "session_mcp_scope_matrix",
    tool,
    executorBackend: "local-mcp",
    toolInput: { id: "read-fixture" },
    timeoutMs: 1_000,
    ...(extra.hostTransport ? { hostTransport: extra.hostTransport } : {}),
    resolveCredential: async (vaultRef) => {
      credentialLookups.push(vaultRef);
      return FAKE_VAULT_SECRET;
    }
  });
  return { result, calls, credentialLookups };
}

function comparable(result: Awaited<ReturnType<typeof executeGovernedTool>>) {
  const { durationMs: _durationMs, ...rest } = result;
  return rest;
}

/** What a tool whose connection id exists nowhere gets; refused scope cells must be indistinguishable. */
async function unknownConnectionReference(toolScope: Exclude<ScopeName, "B">, invocation: InvocationName) {
  const dataset = createDemoDataset();
  const tool = scopedTool(toolScope);
  dataset.tools.push(tool);
  const { result, calls } = await executeDirect(dataset, tool, invocation);
  expect(calls).toHaveLength(0);
  return comparable(result);
}

// Written out by hand, not derived from the rule under test: executes only when the connection is
// in scope for the tool row (global, or the tool's own project) AND for the invocation.
const MATRIX: ReadonlyArray<readonly [Exclude<ScopeName, "B">, ScopeName, InvocationName, boolean]> = [
  ["global", "global", "A", true],
  ["global", "global", "B", true],
  ["global", "global", "none", true],
  ["global", "A", "A", false],
  ["global", "A", "B", false],
  ["global", "A", "none", false],
  ["global", "B", "A", false],
  ["global", "B", "B", false],
  ["global", "B", "none", false],
  ["A", "global", "A", true],
  ["A", "global", "B", true],
  ["A", "global", "none", true],
  ["A", "A", "A", true],
  ["A", "A", "B", false],
  ["A", "A", "none", false],
  ["A", "B", "A", false],
  ["A", "B", "B", false],
  ["A", "B", "none", false]
];

afterEach(() => registerMcpConnectionAdapter(undefined));

describe("local MCP executor connection scope", () => {
  it.each(MATRIX)(
    "tool scope %s, connection scope %s, invocation project %s: reaches the adapter = %s",
    async (toolScope, connectionScope, invocation, executes) => {
      const dataset = createDemoDataset();
      const tool = scopedTool(toolScope);
      dataset.mcpConnections.push(scopedConnection(connectionScope));
      dataset.tools.push(tool);

      const { result, calls } = await executeDirect(dataset, tool, invocation);

      if (executes) {
        expect(result.outcome).toBe("executed");
        expect(calls).toHaveLength(1);
        expect(calls[0]).toMatchObject({ toolName: "scope.read", connection: { id: CONNECTION_ID } });
        return;
      }

      expect(calls).toHaveLength(0);
      expect(result.outcome).toBe("not_configured");
      expect(result.error).toBe(NOT_CONFIGURED);
      // Same answer as a connection id that exists nowhere: no existence oracle.
      expect(comparable(result)).toEqual(await unknownConnectionReference(toolScope, invocation));
      const serialized = JSON.stringify(result);
      for (const secret of [CREDENTIAL_REF, FAKE_VAULT_SECRET, ENDPOINT, CONNECTION_NAME, PROJECT_B]) {
        expect(serialized).not.toContain(secret);
      }
    }
  );

  it("refuses a connection id that belongs to another workspace", async () => {
    const dataset = createDemoDataset();
    const tool = scopedTool("global");
    dataset.mcpConnections.push(scopedConnection("global", { workspaceId: "ws_other" }));
    dataset.tools.push(tool);

    const { result, calls } = await executeDirect(dataset, tool, "none");

    expect(result.outcome).toBe("not_configured");
    expect(result.error).toBe(NOT_CONFIGURED);
    expect(calls).toHaveLength(0);
  });

  it("refuses a tool row from another workspace even when the connection is in the invocation workspace", async () => {
    const dataset = createDemoDataset();
    const tool = scopedTool("global", { workspaceId: "ws_other" });
    dataset.mcpConnections.push(scopedConnection("global"));

    const { result, calls } = await executeDirect(dataset, tool, "none");

    expect(result.outcome).toBe("not_configured");
    expect(result.error).toBe(NOT_CONFIGURED);
    expect(calls).toHaveLength(0);
  });

  it("refuses another workspace's tool row and connection pair invoked from this workspace", async () => {
    const dataset = createDemoDataset();
    const tool = scopedTool("global", { workspaceId: "ws_other" });
    dataset.mcpConnections.push(scopedConnection("global", { workspaceId: "ws_other" }));

    const { result, calls } = await executeDirect(dataset, tool, "none");

    expect(result.outcome).toBe("not_configured");
    expect(calls).toHaveLength(0);
  });

  it("answers a tool with no connection id as not configured, never matching a connection that has no id", async () => {
    const dataset = createDemoDataset();
    const tool = scopedTool("global", { connectionId: undefined });
    dataset.mcpConnections.push({ ...scopedConnection("global"), id: undefined as unknown as string });
    dataset.tools.push(tool);

    const { result, calls } = await executeDirect(dataset, tool, "none");

    expect(result.outcome).toBe("not_configured");
    expect(result.error).toBe("MCP connection (missing) is not configured in this scope.");
    expect(calls).toHaveLength(0);
  });

  it("keeps the disabled gate on an in-scope connection", async () => {
    const dataset = createDemoDataset();
    const tool = scopedTool("A");
    dataset.mcpConnections.push(scopedConnection("A", { enabled: false }));
    dataset.tools.push(tool);

    const { result, calls } = await executeDirect(dataset, tool, "A");

    expect(result.outcome).toBe("feature_flag_disabled");
    expect(result.error).toMatch(/MCP connection is disabled\.$/);
    expect(calls).toHaveLength(0);
  });

  it("keeps the emergency-disable gate on an in-scope connection", async () => {
    const dataset = createDemoDataset();
    const tool = scopedTool("A");
    dataset.mcpConnections.push(scopedConnection("A"));
    dataset.tools.push(tool);
    const workspace = dataset.workspaces.find((item) => item.id === WORKSPACE)!;
    workspace.settings = { ...workspace.settings, connectorEgressEmergencyDisable: { [CONNECTION_ID]: "Project A incident note" } };

    const { result, calls } = await executeDirect(dataset, tool, "A");

    expect(result.outcome).toBe("feature_flag_disabled");
    expect(result.error).toMatch(/Project A incident note$/);
    expect(calls).toHaveLength(0);
  });

  it.each([
    ["global", "B", "B"],
    ["global", "B", "none"],
    ["A", "B", "B"],
    ["A", "A", "none"]
  ] as const)(
    "does not leak an out-of-scope connection's emergency-disable reason (tool %s, connection %s, invocation %s)",
    async (toolScope, connectionScope, invocation) => {
      const dataset = createDemoDataset();
      const tool = scopedTool(toolScope);
      dataset.mcpConnections.push(scopedConnection(connectionScope));
      dataset.tools.push(tool);
      const workspace = dataset.workspaces.find((item) => item.id === WORKSPACE)!;
      workspace.settings = { ...workspace.settings, connectorEgressEmergencyDisable: { [CONNECTION_ID]: "Other project incident note" } };

      const { result, calls } = await executeDirect(dataset, tool, invocation);

      expect(result.outcome).toBe("not_configured");
      expect(result.error).toBe(NOT_CONFIGURED);
      expect(JSON.stringify(result)).not.toContain("Other project incident note");
      expect(calls).toHaveLength(0);
    }
  );

  it.each([
    ["global", "B", "B"],
    ["global", "A", "none"],
    ["A", "B", "none"]
  ] as const)(
    "issues no host-execution ticket describing an out-of-scope connection (tool %s, connection %s, invocation %s)",
    async (toolScope, connectionScope, invocation) => {
      const dataset = createDemoDataset();
      const tool = scopedTool(toolScope);
      dataset.mcpConnections.push(scopedConnection(connectionScope));
      dataset.tools.push(tool);

      const { result } = await executeDirect(dataset, tool, invocation, { hostTransport: "offer", adapter: false });

      expect(result.outcome).toBe("not_configured");
      expect(result.metadata).not.toHaveProperty("resolvedDescriptor");
    }
  );

  it("still offers a host-execution ticket for an in-scope connection", async () => {
    const dataset = createDemoDataset();
    const tool = scopedTool("A");
    dataset.mcpConnections.push(scopedConnection("A"));
    dataset.tools.push(tool);

    const { result } = await executeDirect(dataset, tool, "A", { hostTransport: "offer", adapter: false });

    expect(result.outcome).toBe("host_execution_ticket");
    expect(result.metadata.resolvedDescriptor).toMatchObject({ connectionId: CONNECTION_ID, scope: "project", projectId: PROJECT_A });
  });
});

describe("MCP readiness and executor agreement", () => {
  it("readiness is ready exactly when the executor reaches the adapter, for every cell the invocation can see the tool in", async () => {
    let compared = 0;
    for (const [toolScope, connectionScope, invocation, executes] of MATRIX) {
      // A project tool is only invocable from its own project (the router refuses it elsewhere as
      // not_found before the executor), so readiness and the executor are compared on those cells.
      const toolVisibleFromInvocation = toolScope === "global" || invocation === "A";
      if (!toolVisibleFromInvocation) continue;
      const dataset = createDemoDataset();
      const tool = scopedTool(toolScope);
      dataset.mcpConnections.push(scopedConnection(connectionScope));
      dataset.tools.push(tool);

      const ready = resolveToolBindingReadiness(dataset, tool).status === "ready";
      const { calls } = await executeDirect(dataset, tool, invocation);

      expect({ toolScope, connectionScope, invocation, ready }).toEqual({ toolScope, connectionScope, invocation, ready: executes });
      expect({ toolScope, connectionScope, invocation, reachedAdapter: calls.length === 1 }).toEqual({
        toolScope,
        connectionScope,
        invocation,
        reachedAdapter: ready
      });
      compared += 1;
    }
    expect(compared).toBe(12);
  });

  it("never executes a binding readiness rejects, on any cell", async () => {
    for (const [toolScope, connectionScope, invocation] of MATRIX) {
      const dataset = createDemoDataset();
      const tool = scopedTool(toolScope);
      dataset.mcpConnections.push(scopedConnection(connectionScope));
      dataset.tools.push(tool);
      const ready = resolveToolBindingReadiness(dataset, tool).status === "ready";
      const { calls } = await executeDirect(dataset, tool, invocation);
      // The executor is the stricter side: it may refuse a ready binding (invocation outside the
      // connection's project), but it never executes one readiness rejects.
      if (calls.length === 1) expect({ toolScope, connectionScope, invocation, ready }).toMatchObject({ ready: true });
    }
  });

  it("keeps readiness's existing answers for registered, unregistered and disabled connections", () => {
    const registered = createDemoDataset();
    registered.mcpConnections.push(scopedConnection("A"));
    expect(resolveToolBindingReadiness(registered, scopedTool("A"))).toEqual({ status: "ready", reason: "Tool binding is ready." });

    const foreign = createDemoDataset();
    foreign.mcpConnections.push(scopedConnection("B"));
    expect(resolveToolBindingReadiness(foreign, scopedTool("A"))).toEqual({
      status: "needs_credentials",
      reason: "MCP connection is not registered."
    });

    const disabled = createDemoDataset();
    disabled.mcpConnections.push(scopedConnection("A", { enabled: false }));
    expect(resolveToolBindingReadiness(disabled, scopedTool("A"))).toEqual({
      status: "disabled",
      reason: "MCP connection is disabled."
    });
  });
});

describe("MCP connection scope through the governed router", () => {
  it.each([
    ["A", "B"],
    ["global", "A"],
    ["global", "B"]
  ] as const)("blocks a %s tool bound to a project-%s connection with no dispatch", async (toolScope, connectionScope) => {
    const dataset = createDemoDataset();
    const tool = scopedTool(toolScope);
    dataset.mcpConnections.push(scopedConnection(connectionScope));
    dataset.tools.push(tool);
    const store = new InMemoryHubStore(dataset);
    const calls = installRecordingAdapter();

    const result = await invokeToolThroughHub({
      store,
      workspaceId: WORKSPACE,
      projectId: PROJECT_A,
      actorId: "agent_codex",
      surface: "codex",
      sessionId: "session_mcp_scope_matrix",
      toolName: tool.name,
      toolInput: { id: "read-fixture" },
      enrichment: false
    });

    expect(result.decision).toBe("blocked");
    expect(result.receipt.status).toBe("blocked");
    expect(result.receipt.metadata?.bindingStatus).toBe("needs_credentials");
    expect(result.reason).toBe("MCP connection is not registered.");
    expect(calls).toHaveLength(0);
    const written = JSON.stringify([result, store.snapshot().receipts.filter((receipt) => receipt.sessionId === "session_mcp_scope_matrix")]);
    for (const secret of [CREDENTIAL_REF, FAKE_VAULT_SECRET, ENDPOINT]) {
      expect(written).not.toContain(secret);
    }
  });

  it("executes a project tool bound to its own project's connection", async () => {
    const dataset = createDemoDataset();
    const tool = scopedTool("A");
    dataset.mcpConnections.push(scopedConnection("A"));
    dataset.tools.push(tool);
    const calls = installRecordingAdapter();

    const result = await invokeToolThroughHub({
      store: new InMemoryHubStore(dataset),
      workspaceId: WORKSPACE,
      projectId: PROJECT_A,
      actorId: "agent_codex",
      surface: "codex",
      sessionId: "session_mcp_scope_matrix",
      toolName: tool.name,
      toolInput: { id: "read-fixture" },
      enrichment: false
    });

    expect(result.decision).toBe("executed");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.connection.id).toBe(CONNECTION_ID);
  });
});

describe("resolveToolMcpConnection", () => {
  function datasetWith(connection: McpConnection): HubDataset {
    const dataset = createDemoDataset();
    dataset.mcpConnections.push(connection);
    return dataset;
  }

  it("returns the connection for a tool-only lookup when it is global or in the tool's project", () => {
    expect(resolveToolMcpConnection(datasetWith(scopedConnection("global")), scopedTool("global"))?.id).toBe(CONNECTION_ID);
    expect(resolveToolMcpConnection(datasetWith(scopedConnection("global")), scopedTool("A"))?.id).toBe(CONNECTION_ID);
    expect(resolveToolMcpConnection(datasetWith(scopedConnection("A")), scopedTool("A"))?.id).toBe(CONNECTION_ID);
  });

  it.each([
    ["a project connection for a global tool", scopedConnection("A"), scopedTool("global")],
    ["another project's connection", scopedConnection("B"), scopedTool("A")],
    ["another workspace's connection", scopedConnection("global", { workspaceId: "ws_other" }), scopedTool("global")],
    ["a project-scoped row with no project id", scopedConnection("global", { scope: "project" }), scopedTool("A")]
  ] as const)("returns undefined for %s", (_label, connection, tool) => {
    expect(resolveToolMcpConnection(datasetWith(connection), tool)).toBeUndefined();
  });

  // A global row that also carries a project id: the database refuses it, a JSONL or in-memory
  // snapshot can hold it. The `scope` field decides, so it resolves exactly what a global tool does.
  describe("a global tool row that carries a project id", () => {
    const stray = () => scopedTool("global", { projectId: PROJECT_A });

    it.each([
      ["no invocation", undefined],
      ["the stray id's own project", { workspaceId: WORKSPACE, projectId: PROJECT_A }],
      ["another project", { workspaceId: WORKSPACE, projectId: PROJECT_B }],
      ["a workspace-level caller", { workspaceId: WORKSPACE }]
    ] as const)("never resolves that project's row: %s", (_label, invocation) => {
      expect(resolveToolMcpConnection(datasetWith(scopedConnection("A")), stray(), invocation)).toBeUndefined();
    });

    it("still resolves a global row, for every caller in the workspace", () => {
      const dataset = datasetWith(scopedConnection("global"));
      expect(resolveToolMcpConnection(dataset, stray())?.id).toBe(CONNECTION_ID);
      expect(resolveToolMcpConnection(dataset, stray(), { workspaceId: WORKSPACE, projectId: PROJECT_B })?.id).toBe(CONNECTION_ID);
      expect(resolveToolMcpConnection(dataset, stray(), { workspaceId: WORKSPACE })?.id).toBe(CONNECTION_ID);
      expect(resolveToolMcpConnection(dataset, stray(), { workspaceId: "ws_other" })).toBeUndefined();
    });

    it("reads as not registered and never reaches the adapter through that project's row", async () => {
      const dataset = datasetWith(scopedConnection("A"));
      const tool = stray();
      dataset.tools.push(tool);

      expect(resolveToolBindingReadiness(dataset, tool)).toEqual({ status: "needs_credentials", reason: "MCP connection is not registered." });
      const { result, calls } = await executeDirect(dataset, tool, "A");
      expect(calls).toHaveLength(0);
      expect(result.outcome).toBe("not_configured");
      expect(result.error).toBe(NOT_CONFIGURED);
    });

    it("executes through a global row", async () => {
      const dataset = datasetWith(scopedConnection("global"));
      const tool = stray();
      dataset.tools.push(tool);

      expect(resolveToolBindingReadiness(dataset, tool).status).toBe("ready");
      const { result, calls } = await executeDirect(dataset, tool, "B");
      expect(result.outcome).toBe("executed");
      expect(calls).toHaveLength(1);
    });
  });

  it("returns undefined for an unbound tool and for an unknown id, including on an empty connection list", () => {
    const dataset = datasetWith(scopedConnection("global"));
    expect(resolveToolMcpConnection(dataset, scopedTool("global", { connectionId: undefined }))).toBeUndefined();
    expect(resolveToolMcpConnection(dataset, scopedTool("global", { connectionId: "mcp_missing" }))).toBeUndefined();
    expect(resolveToolMcpConnection({ mcpConnections: [] }, scopedTool("global"))).toBeUndefined();
  });

  it("does not match a connection that has no id against an unbound tool", () => {
    const dataset = createDemoDataset();
    dataset.mcpConnections.push({ ...scopedConnection("global"), id: undefined as unknown as string });
    expect(resolveToolMcpConnection(dataset, scopedTool("global", { connectionId: undefined }))).toBeUndefined();
  });

  it("additionally requires the invocation scope when one is given", () => {
    const dataset = datasetWith(scopedConnection("A"));
    const tool = scopedTool("A");
    expect(resolveToolMcpConnection(dataset, tool, { workspaceId: WORKSPACE, projectId: PROJECT_A })?.id).toBe(CONNECTION_ID);
    expect(resolveToolMcpConnection(dataset, tool, { workspaceId: WORKSPACE, projectId: PROJECT_B })).toBeUndefined();
    expect(resolveToolMcpConnection(dataset, tool, { workspaceId: WORKSPACE })).toBeUndefined();
    expect(resolveToolMcpConnection(dataset, tool, { workspaceId: "ws_other", projectId: PROJECT_A })).toBeUndefined();
  });
});
