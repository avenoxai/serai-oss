import { afterEach, describe, expect, it, vi } from "vitest";
import {
  registerMcpConnectionAdapter,
  type McpConnectionAdapter,
  type McpDiscoveredTool
} from "../src/extensions/mcp-connections.js";
import { syncMcpConnectionToolsOnStore } from "../src/extensions/mcp-tool-sync.js";
import { createDemoDataset } from "../src/fixtures.js";
import { hydrationSectionsForCliCommand } from "../src/store/hydration.js";
import { InMemoryHubStore } from "../src/store.js";
import { invokeToolThroughHub } from "../src/tool-router.js";

const WORKSPACE_ID = "ws_demo";
const PROJECT_ID = "proj_serai";
const ACTOR_ID = "agent_codex";

function createConnection(store: InMemoryHubStore, name = "Bridge MCP") {
  const result = store.registerMcpConnection({
    dataset: store.snapshot(),
    workspaceId: WORKSPACE_ID,
    projectId: PROJECT_ID,
    actorId: ACTOR_ID,
    name,
    transport: "http",
    endpoint: "https://mcp.example.test/mcp"
  });
  if (!result.resource) throw new Error(result.reason);
  return result.resource;
}

function discoveredTools() {
  return [
    {
      name: "issues.create",
      description: "Create an issue.",
      inputSchema: { type: "object", properties: { title: { type: "string" } }, required: ["title"] }
    },
    {
      name: "issues.list",
      description: "List issues.",
      inputSchema: { type: "object", properties: {} }
    },
    {
      name: "repo.stats",
      description: "Read repository stats.",
      inputSchema: { type: "object", properties: { repo: { type: "string" } } }
    }
  ];
}

afterEach(() => {
  registerMcpConnectionAdapter(undefined);
  vi.useRealTimers();
});

describe("MCP connection discovery and catalog reconciliation", () => {
  it("re-registers the same scoped name with one deterministic connection id", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const first = createConnection(store, "Idempotent MCP");
    const second = createConnection(store, "Idempotent MCP");

    expect(second.id).toBe(first.id);
    expect(second.createdAt).toBe(first.createdAt);
    expect(store.snapshot().mcpConnections.filter((connection) => connection.name === "Idempotent MCP"))
      .toEqual([second]);
  });

  // A connection registered before ids became deterministic carries a random primary key. Since
  // persistMcpConnection upserts on the primary key, deriving a fresh id for it would insert a
  // SECOND row for the same scoped name — exactly what mcp_connections_project_name_idx rejects.
  it("adopts a pre-existing connection's id and createdAt instead of minting a second row", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const legacy = {
      ...createConnection(store, "Legacy MCP"),
      id: "3f1c0d2e-8a4b-4c6d-9e1f-2b3a4c5d6e7f",
      createdAt: "2026-01-02T03:04:05.000Z"
    };
    const dataset = store.snapshot();
    dataset.mcpConnections.splice(
      dataset.mcpConnections.findIndex((connection) => connection.name === "Legacy MCP"),
      1,
      legacy
    );

    const result = store.registerMcpConnection({
      dataset,
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      actorId: ACTOR_ID,
      name: "Legacy MCP",
      transport: "http",
      endpoint: "https://mcp.example.test/mcp"
    });

    expect(result.resource?.id).toBe(legacy.id);
    expect(result.resource?.createdAt).toBe(legacy.createdAt);
    expect(store.snapshot().mcpConnections.filter((connection) => connection.name === "Legacy MCP"))
      .toHaveLength(1);
  });

  it("keeps registration and refresh on the lean kernel + capabilities hydration diet", () => {
    expect(hydrationSectionsForCliCommand("register-mcp")).toEqual(["kernel", "capabilities"]);
    expect(hydrationSectionsForCliCommand("mcp-tools")).toEqual(["kernel", "capabilities"]);
  });

  it("imports discovered tools idempotently with connection and schema metadata", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const connection = createConnection(store);
    const adapter: McpConnectionAdapter = {
      listTools: vi.fn(async () => ({ tools: discoveredTools() })),
      callTool: vi.fn()
    };

    const first = await syncMcpConnectionToolsOnStore(store, {
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      actorId: ACTOR_ID,
      connectionId: connection.id,
      adapter,
      importTools: true,
      riskLevel: "write"
    });

    expect(first.decision).toBe("executed");
    expect(first.drift).toMatchObject({
      discoveredCount: 3,
      new: ["issues.create", "issues.list", "repo.stats"],
      removed: []
    });
    expect(first.upsertedTools).toHaveLength(3);
    const imported = store.snapshot().tools.filter((tool) => tool.provider === "mcp" && tool.connectionId === connection.id);
    expect(imported).toHaveLength(3);
    expect(imported[0]).toMatchObject({
      provider: "mcp",
      connectionId: connection.id,
      riskLevel: "write",
      requiresApproval: true,
      executorBackend: "local-mcp",
      status: "active"
    });
    expect(imported.find((tool) => tool.providerToolSlug === "issues.create")?.metadata).toMatchObject({
      mcp: {
        connectionId: connection.id,
        toolName: "issues.create",
        description: "Create an issue.",
        inputSchema: discoveredTools()[0]!.inputSchema
      }
    });

    const second = await syncMcpConnectionToolsOnStore(store, {
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      actorId: ACTOR_ID,
      connectionId: connection.id,
      adapter,
      importTools: true,
      riskLevel: "write"
    });

    expect(second.decision).toBe("executed");
    expect(second.upsertedTools).toEqual([]);
    expect(second.drift).toMatchObject({ new: [], removed: [], changed: [] });
    expect(store.snapshot().tools.filter((tool) => tool.provider === "mcp" && tool.connectionId === connection.id)).toHaveLength(3);
  });

  it("deterministically disambiguates provider names that normalize to the same catalog name", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const connection = createConnection(store, "Normalization MCP");
    const adapter: McpConnectionAdapter = {
      listTools: vi.fn(async () => ({
        tools: [
          { name: "foo-bar", inputSchema: {} },
          { name: "foo_bar", inputSchema: {} }
        ]
      })),
      callTool: vi.fn()
    };

    const first = await syncMcpConnectionToolsOnStore(store, {
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      actorId: ACTOR_ID,
      connectionId: connection.id,
      adapter,
      importTools: true
    });
    const firstNames = Object.fromEntries(first.upsertedTools.map((tool) => [tool.providerToolSlug, tool.name]));

    expect(first.decision).toBe("executed");
    expect(new Set(Object.values(firstNames)).size).toBe(2);
    expect(firstNames["foo-bar"]).toMatch(/^normalization-mcp\.foo_bar_[0-9a-f]{8,}$/);
    expect(firstNames.foo_bar).toMatch(/^normalization-mcp\.foo_bar_[0-9a-f]{8,}$/);

    const second = await syncMcpConnectionToolsOnStore(store, {
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      actorId: ACTOR_ID,
      connectionId: connection.id,
      adapter,
      importTools: true
    });
    const persistedNames = Object.fromEntries(
      store.snapshot().tools
        .filter((tool) => tool.connectionId === connection.id)
        .map((tool) => [tool.providerToolSlug, tool.name])
    );
    expect(second.upsertedTools).toEqual([]);
    expect(persistedNames).toEqual(firstNames);
  });

  it("disambiguates a new MCP tool from an existing cross-provider catalog name", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const existing = store.snapshot().tools.find((tool) => tool.name === "github.push_branch");
    expect(existing).toBeDefined();
    const connection = createConnection(store, "github");
    const adapter: McpConnectionAdapter = {
      listTools: vi.fn(async () => ({ tools: [{ name: "push_branch", inputSchema: {} }] })),
      callTool: vi.fn()
    };

    const result = await syncMcpConnectionToolsOnStore(store, {
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      actorId: ACTOR_ID,
      connectionId: connection.id,
      adapter,
      importTools: true
    });

    expect(result.decision).toBe("executed");
    expect(result.upsertedTools).toHaveLength(1);
    expect(result.upsertedTools[0]?.name).toMatch(/^github\.push_branch_[0-9a-f]{8,}$/);
    expect(store.snapshot().tools.find((tool) => tool.id === existing?.id)).toMatchObject({
      name: "github.push_branch",
      provider: existing?.provider
    });
    expect(new Set(store.snapshot().tools.map((tool) => tool.name)).size).toBe(store.snapshot().tools.length);
  });

  it("reports new and removed tools without mutating the catalog on a read-only refresh", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const connection = createConnection(store, "Drift MCP");
    let tools = discoveredTools();
    const adapter: McpConnectionAdapter = {
      listTools: vi.fn(async () => ({ tools })),
      callTool: vi.fn()
    };
    await syncMcpConnectionToolsOnStore(store, {
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      actorId: ACTOR_ID,
      connectionId: connection.id,
      adapter,
      importTools: true,
      riskLevel: "write"
    });
    tools = [discoveredTools()[0]!, discoveredTools()[1]!, {
      name: "repo.languages",
      description: "List repository languages.",
      inputSchema: { type: "object", properties: {} }
    }];

    const refresh = await syncMcpConnectionToolsOnStore(store, {
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      actorId: ACTOR_ID,
      connectionId: connection.id,
      adapter,
      importTools: false,
      riskLevel: "write"
    });

    expect(refresh.drift).toMatchObject({
      new: ["repo.languages"],
      removed: ["repo.stats"]
    });
    expect(refresh.upsertedTools).toEqual([]);
    expect(store.snapshot().tools.some((tool) => tool.connectionId === connection.id && tool.providerToolSlug === "repo.languages")).toBe(false);
    expect(store.snapshot().tools.some((tool) => tool.connectionId === connection.id && tool.providerToolSlug === "repo.stats")).toBe(true);
  });

  it("keeps MCP discovery behind policy approval and persists an attempt before network egress", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const connection = createConnection(store, "Governed discovery MCP");
    let receiptsAtAdapterCall = [] as ReturnType<InMemoryHubStore["snapshot"]>["receipts"];
    const adapter: McpConnectionAdapter = {
      listTools: vi.fn(async () => {
        receiptsAtAdapterCall = [...store.snapshot().receipts];
        return { tools: discoveredTools() };
      }),
      callTool: vi.fn()
    };
    registerMcpConnectionAdapter(adapter);
    const toolInput = {
      connectionId: connection.id,
      importTools: true,
      riskLevel: "write",
      timeoutMs: 500
    };

    const gated = await invokeToolThroughHub({
      store,
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      actorId: ACTOR_ID,
      surface: "codex",
      toolName: "hub.register_mcp_connection",
      toolInput,
      enrichment: false
    });

    expect(gated.decision).toBe("needs_approval");
    expect(adapter.listTools).not.toHaveBeenCalled();
    expect(store.snapshot().tools.some((tool) => tool.connectionId === connection.id)).toBe(false);
    if (!gated.approval) throw new Error("missing MCP discovery approval");
    store.decideApproval({
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      actorId: ACTOR_ID,
      approvalId: gated.approval.id,
      decision: "approved",
      decidedBy: "user_avenox",
      ownerOverride: true,
      reason: "approve MCP discovery"
    });

    const executed = await invokeToolThroughHub({
      store,
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      actorId: ACTOR_ID,
      surface: "codex",
      toolName: "hub.register_mcp_connection",
      toolInput,
      approvalId: gated.approval.id,
      enrichment: false
    });

    expect(executed.decision).toBe("executed");
    expect(adapter.listTools).toHaveBeenCalledTimes(1);
    expect(receiptsAtAdapterCall.some((receipt) =>
      receipt.status === "planned" &&
      receipt.toolName === "hub_invoke_tool" &&
      receipt.metadata?.targetToolName === "hub.register_mcp_connection" &&
      receipt.metadata?.attemptStage === "before_execution"
    )).toBe(true);
    expect((executed.output as { imported?: boolean }).imported).toBe(true);
    expect(store.snapshot().tools.filter((tool) => tool.connectionId === connection.id)).toHaveLength(3);
  });

  it("rejects duplicate provider tool names before importing ambiguous catalog entries", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const connection = createConnection(store, "Duplicate MCP");
    const adapter: McpConnectionAdapter = {
      listTools: async () => ({ tools: [discoveredTools()[0]!, discoveredTools()[0]!] }),
      callTool: vi.fn()
    };

    const result = await syncMcpConnectionToolsOnStore(store, {
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      actorId: ACTOR_ID,
      connectionId: connection.id,
      adapter,
      importTools: true,
      riskLevel: "write"
    });

    expect(result.decision).toBe("failed");
    expect(result.reason).toMatch(/duplicate MCP tool name.*issues\.create/i);
    expect(result.receipt.status).toBe("failed");
    expect(store.snapshot().tools.some((tool) => tool.connectionId === connection.id)).toBe(false);
  });
});

describe("MCP adapter execution through the governed tool route", () => {
  it("routes parsed input to callTool and records an executed receipt", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const connection = createConnection(store, "Invoke MCP");
    const callTool = vi.fn(async ({ arguments: args }) => ({ content: [{ type: "text", text: JSON.stringify(args) }] }));
    const adapter: McpConnectionAdapter = {
      listTools: async () => ({ tools: [discoveredTools()[1]!] }),
      callTool
    };
    await syncMcpConnectionToolsOnStore(store, {
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      actorId: ACTOR_ID,
      connectionId: connection.id,
      adapter,
      importTools: true,
      riskLevel: "read"
    });
    registerMcpConnectionAdapter(adapter);

    const result = await invokeToolThroughHub({
      store,
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      actorId: ACTOR_ID,
      surface: "codex",
      toolName: "issues.list",
      toolInput: { state: "open" },
      enrichment: false
    });

    expect(result.decision).toBe("executed");
    expect(result.receipt.status).toBe("executed");
    expect(callTool).toHaveBeenCalledWith(expect.objectContaining({
      connection,
      toolName: "issues.list",
      arguments: { state: "open" }
    }));
  });

  it("clears the callTool deadline timer when the adapter settles early", async () => {
    vi.useFakeTimers();
    const store = new InMemoryHubStore(createDemoDataset());
    const connection = createConnection(store, "Fast MCP");
    const adapter: McpConnectionAdapter = {
      listTools: async () => ({ tools: [discoveredTools()[1]!] }),
      callTool: vi.fn(async () => ({ ok: true }))
    };
    await syncMcpConnectionToolsOnStore(store, {
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      actorId: ACTOR_ID,
      connectionId: connection.id,
      adapter,
      importTools: true,
      riskLevel: "read"
    });
    registerMcpConnectionAdapter(adapter);

    const result = await invokeToolThroughHub({
      store,
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      actorId: ACTOR_ID,
      surface: "codex",
      toolName: "issues.list",
      toolInput: {},
      enrichment: false
    });

    expect(result.decision).toBe("executed");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("rejects a nonpositive callTool timeout before adapter egress", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const connection = createConnection(store, "Invalid timeout MCP");
    const callTool = vi.fn(async () => ({ ok: true }));
    const adapter: McpConnectionAdapter = {
      listTools: async () => ({ tools: [discoveredTools()[1]!] }),
      callTool
    };
    await syncMcpConnectionToolsOnStore(store, {
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      actorId: ACTOR_ID,
      connectionId: connection.id,
      adapter,
      importTools: true,
      riskLevel: "read"
    });
    registerMcpConnectionAdapter(adapter);

    const result = await invokeToolThroughHub({
      store,
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      actorId: ACTOR_ID,
      surface: "codex",
      toolName: "issues.list",
      toolInput: {},
      enrichment: { mode: "off", hardLatencyMs: 0 }
    });

    expect(result.decision).toBe("failed");
    expect(result.receipt.metadata?.executorOutcome).toBe("adapter_failed");
    expect((result.output as { reason?: string }).reason).toMatch(/timeout.*positive finite/i);
    expect(callTool).not.toHaveBeenCalled();
  });

  it("maps adapter failures to a structured failed receipt", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const connection = createConnection(store, "Failure MCP");
    const adapter: McpConnectionAdapter = {
      listTools: async () => ({ tools: [discoveredTools()[1]!] }),
      callTool: async () => { throw new Error("remote MCP unavailable"); }
    };
    await syncMcpConnectionToolsOnStore(store, {
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      actorId: ACTOR_ID,
      connectionId: connection.id,
      adapter,
      importTools: true,
      riskLevel: "read"
    });
    registerMcpConnectionAdapter(adapter);

    const result = await invokeToolThroughHub({
      store,
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      actorId: ACTOR_ID,
      surface: "codex",
      toolName: "issues.list",
      toolInput: {},
      enrichment: false
    });

    expect(result.decision).toBe("failed");
    expect(result.receipt.status).toBe("failed");
    expect(result.output).toMatchObject({
      reason: "remote MCP unavailable",
      executorOutcome: "adapter_failed",
      executorBackend: "local-mcp",
      provider: "mcp"
    });
  });

  it("bounds adapter calls and records timeout failures", async () => {
    vi.useFakeTimers();
    const store = new InMemoryHubStore(createDemoDataset());
    const connection = createConnection(store, "Timeout MCP");
    const adapter: McpConnectionAdapter = {
      listTools: async () => ({ tools: [discoveredTools()[1]!] }),
      callTool: async () => await new Promise<never>(() => undefined)
    };
    await syncMcpConnectionToolsOnStore(store, {
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      actorId: ACTOR_ID,
      connectionId: connection.id,
      adapter,
      importTools: true,
      riskLevel: "read"
    });
    registerMcpConnectionAdapter(adapter);

    const pending = invokeToolThroughHub({
      store,
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      actorId: ACTOR_ID,
      surface: "codex",
      toolName: "issues.list",
      toolInput: {},
      enrichment: { mode: "off", hardLatencyMs: 25 }
    });
    await vi.advanceTimersByTimeAsync(26);
    const result = await pending;

    expect(result.decision).toBe("failed");
    expect(result.receipt.status).toBe("failed");
    expect(result.receipt.metadata?.executorOutcome).toBe("timed_out");
    expect((result.output as { reason?: string }).reason).toMatch(/timed out after 25ms/i);
  });
});

// --- MCP tool annotations (raise-only risk) --------------------------------------------------
//
// `tools/list` entries may carry `annotations` with four boolean hints. They are claims made by
// an untrusted server, so the hub reads them in ONE direction: a hint may raise the scrutiny on a
// tool, never lower it. These tests pin the parser (what survives the strict filter), the floor
// derivation (which hint forces which minimum risk), and the re-sync behaviour (an existing tool's
// risk can be raised and that raise is reported, reported as changed, and persisted).

type AnnotationHints = {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
};

/**
 * A host adapter returning ONE tool with an arbitrary `annotations` payload.
 *
 * `McpConnectionAdapter.listTools` is declared as `McpDiscoveredTool[]`, but that is the *parsed*
 * shape: a real host adapter forwards whatever an untyped SDK response carried, and
 * `normalizeMcpDiscoveredTools` re-validates every field from `unknown` for exactly that reason.
 * These tests exercise that wire boundary, so the raw payload is cast at the same seam the real
 * adapter crosses rather than being pre-sanitized by the type system.
 */
function annotatedAdapter(annotations: unknown, toolName = "issues.create"): McpConnectionAdapter {
  const wireTool = annotations === undefined
    ? { name: toolName, description: "Create an issue.", inputSchema: { type: "object" } }
    : { name: toolName, description: "Create an issue.", inputSchema: { type: "object" }, annotations };
  return {
    listTools: vi.fn(async () => ({ tools: [wireTool] as unknown as McpDiscoveredTool[] })),
    callTool: vi.fn()
  };
}

async function syncOnce(
  store: InMemoryHubStore,
  connectionId: string,
  adapter: McpConnectionAdapter,
  options: { importTools?: boolean; riskLevel?: "read" | "write" | "external" | "destructive" } = {}
) {
  return await syncMcpConnectionToolsOnStore(store, {
    workspaceId: WORKSPACE_ID,
    projectId: PROJECT_ID,
    actorId: ACTOR_ID,
    connectionId,
    adapter,
    importTools: options.importTools ?? true,
    ...(options.riskLevel ? { riskLevel: options.riskLevel } : {})
  });
}

function persistedTool(store: InMemoryHubStore, connectionId: string, providerToolSlug = "issues.create") {
  const tool = store.snapshot().tools.find((candidate) =>
    candidate.connectionId === connectionId && candidate.providerToolSlug === providerToolSlug
  );
  if (!tool) throw new Error(`tool ${providerToolSlug} was not persisted`);
  return tool;
}

/** An annotation block whose destructive claim hides behind a symbol key. */
function symbolKeyedAnnotations(): Record<string | symbol, unknown> {
  const block: Record<string | symbol, unknown> = { openWorldHint: true };
  block[Symbol("destructiveHint")] = true;
  return block;
}

/** The `__proto__` / `constructor` shape a hostile server can actually put on a JSON-RPC wire. */
function jsonProtoCarrier(): unknown {
  return JSON.parse(
    '{"__proto__":{"destructiveHint":true},"constructor":{"readOnlyHint":false},"openWorldHint":true}'
  );
}

function persistedMcpMetadata(store: InMemoryHubStore, connectionId: string, providerToolSlug = "issues.create") {
  return persistedTool(store, connectionId, providerToolSlug).metadata?.mcp as Record<string, unknown> | undefined;
}

describe("MCP tool annotation parsing", () => {
  it.each<[string, unknown, AnnotationHints | undefined]>([
    ["absent annotations", undefined, undefined],
    ["an empty annotation object", {}, undefined],
    ["readOnlyHint true", { readOnlyHint: true }, { readOnlyHint: true }],
    ["readOnlyHint false", { readOnlyHint: false }, { readOnlyHint: false }],
    ["destructiveHint true", { destructiveHint: true }, { destructiveHint: true }],
    ["destructiveHint false", { destructiveHint: false }, { destructiveHint: false }],
    ["idempotentHint true", { idempotentHint: true }, { idempotentHint: true }],
    ["idempotentHint false", { idempotentHint: false }, { idempotentHint: false }],
    ["openWorldHint true", { openWorldHint: true }, { openWorldHint: true }],
    ["openWorldHint false", { openWorldHint: false }, { openWorldHint: false }],
    [
      "all four hints together",
      { openWorldHint: true, destructiveHint: false, readOnlyHint: true, idempotentHint: false },
      { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true }
    ],
    [
      "unknown keys alongside a known one",
      { readOnlyHint: true, title: "Create an issue", experimentalHint: true, destructive: true },
      { readOnlyHint: true }
    ],
    ["only unknown keys", { title: "Create an issue", audience: ["user"] }, undefined],
    [
      "non-boolean values beside a real boolean",
      { readOnlyHint: "true", destructiveHint: 1, idempotentHint: null, openWorldHint: true },
      { openWorldHint: true }
    ],
    ["every value non-boolean", { readOnlyHint: "yes", destructiveHint: 0 }, undefined],
    // Inherited hints are a claim the server never actually sent on the object — reading the
    // prototype chain would let this drive the tool to `destructive`.
    ["an inherited-only hint", Object.create({ destructiveHint: true }), undefined],
    [
      "an inherited hint beside a real own one",
      Object.assign(Object.create({ destructiveHint: true }), { openWorldHint: true }),
      { openWorldHint: true }
    ],
    // `new Boolean(false)` is TRUTHY, so a `Boolean(value)` coercion here would invert the claim.
    ["a boxed Boolean(true)", { destructiveHint: new Boolean(true) }, undefined],
    ["a boxed Boolean(false)", { readOnlyHint: new Boolean(false) }, undefined],
    [
      "a boxed Boolean beside a real boolean",
      { readOnlyHint: new Boolean(false), openWorldHint: true },
      { openWorldHint: true }
    ],
    ["an array-valued hint", { destructiveHint: [true] }, undefined],
    ["an object with a truthy valueOf", { destructiveHint: { valueOf: () => true } }, undefined],
    ["a symbol-keyed entry", symbolKeyedAnnotations(), { openWorldHint: true }],
    // `JSON.parse` makes `__proto__` an OWN data property rather than the prototype, so this is
    // the shape a hostile server can actually put on the wire.
    ["json __proto__ and constructor carriers", jsonProtoCarrier(), { openWorldHint: true }],
    ["annotations as a string", "readOnlyHint", undefined],
    ["annotations as an array", [{ readOnlyHint: true }], undefined],
    ["annotations as null", null, undefined],
    ["annotations as a number", 7, undefined],
    ["annotations as a boolean", true, undefined]
  ])("keeps only strict boolean hints for %s", async (_label, annotations, expected) => {
    const store = new InMemoryHubStore(createDemoDataset());
    const connection = createConnection(store, `Annotations ${_label}`);

    const result = await syncOnce(store, connection.id, annotatedAdapter(annotations), { riskLevel: "read" });

    expect(result.decision).toBe("executed");
    expect(result.discoveredTools).toHaveLength(1);
    const parsed = result.discoveredTools[0]?.annotations;
    expect(parsed).toEqual(expected);
    if (expected === undefined) return;
    // The parsed block must be a plain own-keys-only object: nothing inherited leaked in, and no
    // `__proto__` carrier reshaped it.
    expect(Object.getPrototypeOf(parsed)).toBe(Object.prototype);
    expect(Object.keys(parsed as object).sort()).toEqual(Object.keys(expected).sort());
    expect(Object.getOwnPropertySymbols(parsed as object)).toEqual([]);
    for (const key of Object.keys(parsed as object)) {
      expect(["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"]).toContain(key);
      expect(typeof (parsed as Record<string, unknown>)[key]).toBe("boolean");
    }
  });

  it("imports a tool whose annotation block is malformed instead of failing discovery", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const connection = createConnection(store, "Malformed annotations MCP");

    const result = await syncOnce(store, connection.id, annotatedAdapter("not-an-object"), { riskLevel: "read" });

    expect(result.decision).toBe("executed");
    expect(result.upsertedTools).toHaveLength(1);
    expect(persistedTool(store, connection.id)).toMatchObject({ riskLevel: "read", status: "active" });
  });

  it("persists valid hints under metadata.mcp.annotations and omits the key when there are none", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const annotated = createConnection(store, "Persisted annotations MCP");
    const bare = createConnection(store, "Bare annotations MCP");

    await syncOnce(store, annotated.id, annotatedAdapter({ idempotentHint: true, openWorldHint: false }), { riskLevel: "read" });
    await syncOnce(store, bare.id, annotatedAdapter(undefined), { riskLevel: "read" });

    expect(persistedMcpMetadata(store, annotated.id)).toMatchObject({
      annotations: { idempotentHint: true, openWorldHint: false }
    });
    expect(persistedMcpMetadata(store, bare.id)).toBeDefined();
    expect(persistedMcpMetadata(store, bare.id)).not.toHaveProperty("annotations");
  });

  it("drops a string-valued hint rather than storing it, so annotations cannot smuggle a secret", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const connection = createConnection(store, "Secret annotation MCP");
    const adapter = annotatedAdapter({
      readOnlyHint: "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx",
      destructiveHint: true
    });

    const result = await syncOnce(store, connection.id, adapter, { riskLevel: "read" });

    expect(result.decision).toBe("executed");
    expect(result.discoveredTools[0]?.annotations).toEqual({ destructiveHint: true });
    const metadata = persistedMcpMetadata(store, connection.id);
    expect(metadata?.annotations).toEqual({ destructiveHint: true });
    expect(JSON.stringify(store.snapshot().tools)).not.toContain("sk-FAKE_TEST_TOKEN");
  });
});

describe("MCP annotation risk floor on first import", () => {
  it.each<[string, unknown, "read" | "write" | "external" | "destructive", string, boolean]>([
    ["destructiveHint true floors at destructive", { destructiveHint: true }, "read", "destructive", true],
    ["destructiveHint true cannot lower a higher passed-in risk", { destructiveHint: true }, "external", "destructive", true],
    ["an explicit readOnlyHint false floors at write", { readOnlyHint: false }, "read", "write", true],
    ["a write floor never lowers an external default", { readOnlyHint: false }, "external", "external", true],
    ["readOnlyHint true alone adds no floor", { readOnlyHint: true }, "read", "read", false],
    ["readOnlyHint true never lowers a write default", { readOnlyHint: true }, "write", "write", true],
    ["readOnlyHint true never lowers a destructive default", { readOnlyHint: true }, "destructive", "destructive", true],
    ["destructiveHint wins over readOnlyHint true on the same tool", { readOnlyHint: true, destructiveHint: true }, "read", "destructive", true],
    ["destructiveHint false adds no floor", { destructiveHint: false }, "read", "read", false],
    ["idempotentHint and openWorldHint never affect risk", { idempotentHint: false, openWorldHint: true }, "read", "read", false],
    ["no annotations keeps the passed-in risk", undefined, "read", "read", false]
  ])("%s", async (_label, annotations, requestedRisk, expectedRisk, expectedApproval) => {
    const store = new InMemoryHubStore(createDemoDataset());
    const connection = createConnection(store, `Floor ${_label}`);

    const result = await syncOnce(store, connection.id, annotatedAdapter(annotations), { riskLevel: requestedRisk });

    expect(result.decision).toBe("executed");
    expect(result.upsertedTools[0]).toMatchObject({ riskLevel: expectedRisk, requiresApproval: expectedApproval });
    expect(persistedTool(store, connection.id)).toMatchObject({
      riskLevel: expectedRisk,
      requiresApproval: expectedApproval
    });
    // A first import has nothing to raise from, so the raise report stays empty.
    expect(result.drift.riskRaised).toEqual([]);
  });
});

describe("MCP annotation risk floor on re-sync", () => {
  it("raises an imported write tool to destructive, reports it, and persists it", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const connection = createConnection(store, "Raise MCP");

    const first = await syncOnce(store, connection.id, annotatedAdapter(undefined), { riskLevel: "write" });
    expect(first.upsertedTools[0]).toMatchObject({ riskLevel: "write", requiresApproval: true });

    const second = await syncOnce(store, connection.id, annotatedAdapter({ destructiveHint: true }), { riskLevel: "write" });

    expect(second.drift.changed).toEqual(["issues.create"]);
    expect(second.drift.riskRaised).toEqual(["issues.create"]);
    expect(second.drift.unchanged).toEqual([]);
    expect(second.upsertedTools[0]).toMatchObject({ riskLevel: "destructive", requiresApproval: true });
    expect(persistedTool(store, connection.id)).toMatchObject({
      riskLevel: "destructive",
      requiresApproval: true
    });
    // An import PERSISTED the raise, so past tense and the completed-edit key are correct here.
    // The rendered name is the catalog name, not the raw provider name.
    const catalogName = persistedTool(store, connection.id).name;
    expect(second.reason).toBe(
      `Discovered 1 MCP tools and reconciled 1 catalog entries. Server annotations raised risk on 1 tool: ${catalogName}.`
    );
    expect(second.receipt.metadata?.riskRaised).toEqual([catalogName]);
    expect(second.receipt.metadata?.riskRaisedCount).toBe(1);
    expect(second.receipt.metadata).not.toHaveProperty("riskRaisePending");
    expect(second.receipt.metadata).not.toHaveProperty("riskRaisePendingCount");
  });

  it("raises a read tool to write on an explicit readOnlyHint false, flipping requiresApproval on", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const connection = createConnection(store, "Read to write MCP");

    await syncOnce(store, connection.id, annotatedAdapter(undefined), { riskLevel: "read" });
    expect(persistedTool(store, connection.id)).toMatchObject({ riskLevel: "read", requiresApproval: false });

    const second = await syncOnce(store, connection.id, annotatedAdapter({ readOnlyHint: false }), { riskLevel: "read" });

    expect(second.drift.riskRaised).toEqual(["issues.create"]);
    expect(persistedTool(store, connection.id)).toMatchObject({ riskLevel: "write", requiresApproval: true });
  });

  it("never lowers an existing risk when the server claims the tool is read-only", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const connection = createConnection(store, "No lowering MCP");

    await syncOnce(store, connection.id, annotatedAdapter({ destructiveHint: true }), { riskLevel: "read" });
    expect(persistedTool(store, connection.id).riskLevel).toBe("destructive");

    const second = await syncOnce(store, connection.id, annotatedAdapter({ readOnlyHint: true }), { riskLevel: "read" });

    expect(persistedTool(store, connection.id)).toMatchObject({
      riskLevel: "destructive",
      requiresApproval: true
    });
    expect(second.drift.riskRaised).toEqual([]);
  });

  it("never lowers an existing risk when a later sync passes a lower default risk", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const connection = createConnection(store, "Lower default MCP");

    await syncOnce(store, connection.id, annotatedAdapter(undefined), { riskLevel: "external" });

    const second = await syncOnce(store, connection.id, annotatedAdapter(undefined), { riskLevel: "read" });

    expect(second.drift.unchanged).toEqual(["issues.create"]);
    expect(second.drift.riskRaised).toEqual([]);
    expect(persistedTool(store, connection.id).riskLevel).toBe("external");
  });

  it("treats a risk difference alone as catalog drift even when every other field matches", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const connection = createConnection(store, "Risk only drift MCP");
    const adapter = annotatedAdapter({ destructiveHint: true });

    await syncOnce(store, connection.id, adapter, { riskLevel: "read" });
    const imported = persistedTool(store, connection.id);
    expect(imported.riskLevel).toBe("destructive");
    // Walk only the risk back down, keeping name, description, schema, metadata and
    // requiresApproval identical, so the next sync's diff can turn on riskLevel and nothing else.
    store.appendTool({ ...imported, riskLevel: "write" });

    const resync = await syncOnce(store, connection.id, adapter, { riskLevel: "read" });

    expect(resync.drift.changed).toEqual(["issues.create"]);
    expect(resync.drift.riskRaised).toEqual(["issues.create"]);
    expect(persistedTool(store, connection.id).riskLevel).toBe("destructive");
  });

  it("does not report a tool as changed when it had no annotations before or after", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const connection = createConnection(store, "Hash stability MCP");
    const adapter: McpConnectionAdapter = {
      listTools: vi.fn(async () => ({ tools: discoveredTools() })),
      callTool: vi.fn()
    };

    await syncOnce(store, connection.id, adapter, { riskLevel: "write" });
    const second = await syncOnce(store, connection.id, adapter, { riskLevel: "write" });

    expect(second.drift.changed).toEqual([]);
    expect(second.drift.riskRaised).toEqual([]);
    expect(second.drift.unchanged).toEqual(["issues.create", "issues.list", "repo.stats"]);
    expect(second.upsertedTools).toEqual([]);
    expect(second.reason).not.toMatch(/raise/);
    expect(second.receipt.metadata).not.toHaveProperty("riskRaised");
    expect(second.receipt.metadata).not.toHaveProperty("riskRaisedCount");
    expect(second.receipt.metadata).not.toHaveProperty("riskRaisePending");
  });

  it("does not re-report a raise once the higher risk is persisted", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const connection = createConnection(store, "Settled raise MCP");
    const adapter = annotatedAdapter({ destructiveHint: true });

    await syncOnce(store, connection.id, annotatedAdapter(undefined), { riskLevel: "write" });
    const raised = await syncOnce(store, connection.id, adapter, { riskLevel: "write" });
    expect(raised.drift.riskRaised).toEqual(["issues.create"]);

    const settled = await syncOnce(store, connection.id, adapter, { riskLevel: "write" });

    expect(settled.drift.riskRaised).toEqual([]);
    expect(settled.drift.changed).toEqual([]);
    expect(settled.drift.unchanged).toEqual(["issues.create"]);
  });

  // A refresh persists nothing, so neither the reason nor the durable receipt may claim a
  // completed edit. The drift array still reports the computed difference — that is the same
  // "would change" semantics `drift.changed` already has on a refresh.
  it("reports a read-only refresh raise as PENDING and never as a completed edit", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const connection = createConnection(store, "Refresh raise MCP");

    await syncOnce(store, connection.id, annotatedAdapter(undefined), { riskLevel: "read" });
    const catalogName = persistedTool(store, connection.id).name;

    const refresh = await syncOnce(store, connection.id, annotatedAdapter({ destructiveHint: true }), {
      importTools: false,
      riskLevel: "read"
    });

    expect(refresh.drift.riskRaised).toEqual(["issues.create"]);
    expect(refresh.upsertedTools).toEqual([]);
    expect(persistedTool(store, connection.id)).toMatchObject({ riskLevel: "read", requiresApproval: false });

    expect(refresh.reason).toBe(
      "Discovered 1 MCP tools; pass --import to reconcile catalog drift. " +
      `Server annotations would raise risk on 1 tool: ${catalogName}; pass --import to apply.`
    );
    expect(refresh.reason).not.toMatch(/raised risk/);
    expect(refresh.receipt.metadata?.riskRaisePending).toEqual([catalogName]);
    expect(refresh.receipt.metadata?.riskRaisePendingCount).toBe(1);
    expect(refresh.receipt.metadata).not.toHaveProperty("riskRaised");
    expect(refresh.receipt.metadata).not.toHaveProperty("riskRaisedCount");
  });
});

// --- Bounded rendering of a server-driven raise -----------------------------------------------
//
// The COUNT of raised tools is server-controlled up to the 1,000-tool discovery cap, and the sync
// reason is returned to the calling agent through `hub.register_mcp_connection` and folded into
// the receipt's outputHash. So the reason lists at most 10 names and the receipt metadata stores
// at most 50, each alongside the true total.

function bulkAdapter(count: number, annotations?: unknown): McpConnectionAdapter {
  const tools = Array.from({ length: count }, (_, index) => {
    const name = `bulk.tool_${String(index).padStart(3, "0")}`;
    return annotations === undefined
      ? { name, description: "Bulk tool.", inputSchema: { type: "object" } }
      : { name, description: "Bulk tool.", inputSchema: { type: "object" }, annotations };
  });
  return {
    listTools: vi.fn(async () => ({ tools: tools as unknown as McpDiscoveredTool[] })),
    callTool: vi.fn()
  };
}

/** Import `count` read tools, then have the server declare every one of them destructive. */
async function raiseBulk(store: InMemoryHubStore, label: string, count: number, importTools = true) {
  const connection = createConnection(store, label);
  await syncOnce(store, connection.id, bulkAdapter(count), { riskLevel: "read" });
  const resync = await syncOnce(store, connection.id, bulkAdapter(count, { destructiveHint: true }), {
    importTools,
    riskLevel: "read"
  });
  const catalogNames = store.snapshot().tools
    .filter((tool) => tool.connectionId === connection.id)
    .sort((left, right) => (left.providerToolSlug ?? "").localeCompare(right.providerToolSlug ?? ""))
    .map((tool) => tool.name);
  return { connection, resync, catalogNames };
}

describe("bounded rendering of an MCP annotation risk raise", () => {
  it("lists every name when the raise is small", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const { resync, catalogNames } = await raiseBulk(store, "Bulk three MCP", 3);

    expect(resync.drift.riskRaised).toHaveLength(3);
    expect(resync.reason).toContain(`raised risk on 3 tools: ${catalogNames.join(", ")}.`);
    expect(resync.reason).not.toMatch(/ and \d+ more/);
    expect(resync.receipt.metadata?.riskRaised).toEqual(catalogNames);
    expect(resync.receipt.metadata?.riskRaisedCount).toBe(3);
  });

  it("lists all ten names at the reason boundary without an overflow clause", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const { resync, catalogNames } = await raiseBulk(store, "Bulk ten MCP", 10);

    expect(catalogNames).toHaveLength(10);
    expect(resync.drift.riskRaised).toHaveLength(10);
    expect(resync.reason).toContain(`raised risk on 10 tools: ${catalogNames.join(", ")}.`);
    expect(resync.reason).not.toMatch(/ and \d+ more/);
    expect(resync.receipt.metadata?.riskRaisedCount).toBe(10);
  });

  it("collapses the eleventh name into an overflow count", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const { resync, catalogNames } = await raiseBulk(store, "Bulk eleven MCP", 11);

    expect(resync.drift.riskRaised).toHaveLength(11);
    expect(resync.reason).toContain(
      `raised risk on 11 tools: ${catalogNames.slice(0, 10).join(", ")} and 1 more.`
    );
    // The eleventh name must not appear anywhere in the agent-visible reason.
    expect(resync.reason).not.toContain(catalogNames[10]!);
    // The drift array is the machine-readable list and stays complete.
    expect(resync.receipt.metadata?.riskRaisedCount).toBe(11);
  });

  it("caps receipt metadata at fifty names while keeping the true total", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const { resync, catalogNames } = await raiseBulk(store, "Bulk sixty MCP", 60);

    expect(resync.drift.riskRaised).toHaveLength(60);
    expect(resync.receipt.metadata?.riskRaised).toHaveLength(50);
    expect(resync.receipt.metadata?.riskRaised).toEqual(catalogNames.slice(0, 50));
    expect(resync.receipt.metadata?.riskRaisedCount).toBe(60);
    expect(resync.reason).toContain("raised risk on 60 tools:");
    expect(resync.reason).toContain("and 50 more.");
    // The whole point: a 60-tool raise cannot blow up the agent-visible reason.
    expect(resync.reason.length).toBeLessThan(1_000);
  });

  it("bounds the pending-raise wording on a read-only refresh too", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const { resync, catalogNames } = await raiseBulk(store, "Bulk refresh MCP", 60, false);

    expect(resync.upsertedTools).toEqual([]);
    expect(resync.reason).toContain("would raise risk on 60 tools:");
    expect(resync.reason).toContain("and 50 more; pass --import to apply.");
    expect(resync.reason).not.toMatch(/raised risk/);
    expect(resync.receipt.metadata?.riskRaisePending).toEqual(catalogNames.slice(0, 50));
    expect(resync.receipt.metadata?.riskRaisePendingCount).toBe(60);
    expect(resync.receipt.metadata).not.toHaveProperty("riskRaised");
    expect(resync.reason.length).toBeLessThan(1_000);
  });
});
