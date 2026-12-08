import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createDemoDataset,
  InMemoryHubStore,
  invokeToolThroughHub,
  registerMcpConnectionAdapter,
  type ComposioAdapter,
  type McpConnection,
  type ToolCatalogEntry
} from "../src/index.js";

const scope = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  surface: "codex" as const,
  sessionId: "session_prewarm_validation"
};

function composioReadTool(name: string, inputSchema: Record<string, unknown>): ToolCatalogEntry {
  return {
    id: `tool_${name.replace(/[^a-z0-9]+/gi, "_")}`,
    workspaceId: scope.workspaceId,
    projectId: scope.projectId,
    scope: "project",
    integrationConnectionId: "int_composio",
    provider: "composio",
    providerToolSlug: name.toUpperCase().replace(/[^A-Z0-9]+/g, "_"),
    name,
    namespace: "composio",
    description: "Read-only prewarm ordering probe.",
    riskLevel: "read",
    requiresApproval: false,
    inputSchema
  };
}

function passthroughFixture(providerToolName: string): {
  connection: McpConnection;
  imported: ToolCatalogEntry;
} {
  const connection: McpConnection = {
    id: `mcp_prewarm_${providerToolName}`,
    ...scope,
    ownerId: "user_avenox",
    scope: "project",
    name: `prewarm-${providerToolName}`,
    transport: "http",
    endpoint: "https://mcp.example.test",
    enabled: true,
    createdAt: "2026-07-16T00:00:00.000Z"
  };
  const imported: ToolCatalogEntry = {
    id: `curated_${providerToolName}`,
    workspaceId: scope.workspaceId,
    projectId: scope.projectId,
    scope: "project",
    connectionId: connection.id,
    provider: "mcp",
    providerToolSlug: providerToolName,
    name: `curated.${providerToolName}`,
    namespace: "curated",
    description: "Curated policy row with a deliberately stale phase-one schema.",
    riskLevel: "read",
    requiresApproval: false,
    inputSchema: {
      type: "object",
      properties: { imported: { type: "boolean" } },
      required: ["imported"],
      additionalProperties: false
    },
    executorBackend: "local-mcp",
    status: "active",
    metadata: { importedVia: "hub_mcp_tools" }
  };
  return { connection, imported };
}

function appendedReceipts(store: InMemoryHubStore, baselineIds: ReadonlySet<string>) {
  return store.snapshot().receipts.filter((receipt) => !baselineIds.has(receipt.id));
}

afterEach(() => {
  registerMcpConnectionAdapter(undefined);
});

describe("prewarm execution waits for target input validation", () => {
  it("fails a malformed verified target without auxiliary calls or receipts", async () => {
    const dataset = createDemoDataset();
    const tool = composioReadTool("composio.prewarm_validation", { limit: "number?" });
    dataset.tools.push(tool);
    const store = new InMemoryHubStore(dataset);
    const baselineIds = new Set(store.snapshot().receipts.map((receipt) => receipt.id));
    const execute = vi.fn();
    const composioAdapter: ComposioAdapter = {
      executeTool: async (input) => {
        execute(input);
        return { successful: true, data: { ok: true } };
      }
    };

    const result = await invokeToolThroughHub({
      store,
      ...scope,
      toolName: tool.name,
      toolInput: { limit: "not-a-number" },
      enrichment: { mode: "standard", executePrewarm: true },
      composioAdapter
    });

    expect(result.decision).toBe("failed");
    expect(result.reason).toMatch(/input field "limit" expected number/);
    expect(execute).not.toHaveBeenCalled();
    expect(result.enrichment.components.prewarm.data).not.toMatchObject({
      executedResults: expect.any(Array)
    });
    expect(appendedReceipts(store, baselineIds)).toEqual([
      expect.objectContaining({
        status: "failed",
        metadata: expect.objectContaining({
          finalizationStage: "input_validation_failed",
          targetToolName: tool.name
        })
      })
    ]);
  });

  it("discovers and validates an unverified passthrough before any prewarm executes", async () => {
    const providerToolName = "echo.invalid";
    const dataset = createDemoDataset();
    const { connection, imported } = passthroughFixture(providerToolName);
    dataset.mcpConnections.push(connection);
    dataset.tools.push(imported);
    const store = new InMemoryHubStore(dataset);
    const baselineIds = new Set(store.snapshot().receipts.map((receipt) => receipt.id));
    const listTools = vi.fn(async () => ({
      tools: [{
        name: providerToolName,
        description: "Live provider schema.",
        inputSchema: {
          type: "object",
          properties: { message: { type: "string" } },
          required: ["message"],
          additionalProperties: false
        }
      }]
    }));
    const callTool = vi.fn(async () => ({ ok: true }));
    registerMcpConnectionAdapter({ listTools, callTool });

    const result = await invokeToolThroughHub({
      store,
      ...scope,
      connectionRef: connection.id,
      providerToolName,
      toolInput: { message: 7 },
      enrichment: { mode: "standard", executePrewarm: true }
    });

    expect(listTools).toHaveBeenCalledOnce();
    expect(callTool).not.toHaveBeenCalled();
    expect(result.decision).toBe("failed");
    expect(result.reason).toMatch(/message.*string/i);
    expect(result.reason).not.toMatch(/imported|required property/i);
    expect(result.enrichment.components.prewarm.data).not.toMatchObject({
      executedResults: expect.any(Array)
    });
    expect(appendedReceipts(store, baselineIds)).toEqual([
      expect.objectContaining({
        status: "planned",
        metadata: expect.objectContaining({
          attemptStage: "before_execution",
          targetToolName: imported.name
        })
      }),
      expect.objectContaining({
        status: "failed",
        metadata: expect.objectContaining({
          finalizationStage: "input_validation_failed",
          targetToolName: imported.name
        })
      })
    ]);
  });

  it("suppresses prewarm for an unverified passthrough without orphaning valid target state", async () => {
    const providerToolName = "echo.valid";
    const dataset = createDemoDataset();
    const { connection, imported } = passthroughFixture(providerToolName);
    dataset.mcpConnections.push(connection);
    dataset.tools.push(imported);
    const store = new InMemoryHubStore(dataset);
    const baselineIds = new Set(store.snapshot().receipts.map((receipt) => receipt.id));
    const appendReceipt = store.appendReceipt.bind(store);
    const auxiliaryReceiptAttempts: string[] = [];
    const appendReceiptSpy = vi.spyOn(store, "appendReceipt").mockImplementation((receipt) => {
      const targetToolName = String(receipt.metadata?.targetToolName ?? "");
      if (targetToolName && targetToolName !== imported.name) {
        auxiliaryReceiptAttempts.push(targetToolName);
        throw new Error("forced auxiliary receipt failure");
      }
      return appendReceipt(receipt);
    });
    const listTools = vi.fn(async () => ({
      tools: [{
        name: providerToolName,
        description: "Live provider schema.",
        inputSchema: {
          type: "object",
          properties: { message: { type: "string" } },
          required: ["message"],
          additionalProperties: false
        }
      }]
    }));
    const callTool = vi.fn(async () => ({ ok: true }));
    registerMcpConnectionAdapter({ listTools, callTool });

    const result = await invokeToolThroughHub({
      store,
      ...scope,
      connectionRef: connection.id,
      providerToolName,
      toolInput: { message: "hello" },
      enrichment: { mode: "standard", executePrewarm: true }
    });

    expect(result.decision).toBe("executed");
    expect(listTools).toHaveBeenCalledOnce();
    expect(callTool).toHaveBeenCalledOnce();
    expect(auxiliaryReceiptAttempts).toEqual([]);
    expect(appendReceiptSpy).toHaveBeenCalled();
    expect(result.enrichment.components.prewarm.data).not.toMatchObject({
      executedResults: expect.any(Array)
    });
    const appended = appendedReceipts(store, baselineIds);
    expect(appended.length).toBeGreaterThanOrEqual(2);
    expect(appended.every((receipt) => receipt.metadata?.targetToolName === imported.name)).toBe(true);
    expect(appended).toEqual(expect.arrayContaining([
      expect.objectContaining({
        status: "planned",
        metadata: expect.objectContaining({
          attemptStage: "before_execution",
          targetToolName: imported.name
        })
      }),
      expect.objectContaining({
        status: "executed",
        metadata: expect.objectContaining({
          finalizationStage: "final",
          targetToolName: imported.name,
          toolInvocationAttemptId: expect.any(String)
        })
      })
    ]));
  });
});
