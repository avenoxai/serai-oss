import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  registerMcpConnectionAdapter,
  type McpConnectionAdapter
} from "../src/extensions/mcp-connections.js";
import { createDemoDataset } from "../src/fixtures.js";
import { serializeLocalMcpStdioAllowlist } from "../src/mcp-config.js";
import {
  executeLocalMcp,
  rollupLocalMcpMechanisms,
  type LocalMcpMechanism
} from "../src/tool-executors/external-boundaries.js";
import type { ToolExecutionInput, ToolExecutionResult } from "../src/tool-executors.js";
import type { HubDataset, McpConnection, ToolCatalogEntry } from "../src/types.js";

const FAKE_VAULT_SECRET = "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx";

function localFixturePath(): string {
  return fileURLToPath(new URL("./fixtures/local-mcp-stdio-fixture.mjs", import.meta.url));
}

function localMcpFixture(input: {
  transport?: McpConnection["transport"];
  endpoint?: string;
  credentialRef?: string;
  providerToolSlug?: string;
  allowHostExecution?: boolean;
} = {}): { dataset: HubDataset; execution: ToolExecutionInput } {
  const dataset = createDemoDataset();
  const workspace = dataset.workspaces.find((item) => item.id === "ws_demo");
  if (!workspace) throw new Error("Demo dataset is missing ws_demo.");
  workspace.settings = {
    ...workspace.settings,
    allowHostExecution: input.allowHostExecution ?? true
  };
  const transport = input.transport ?? "stdio";
  const connection: McpConnection = {
    id: "mcp_mechanism_fixture",
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    ownerId: "user_avenox",
    scope: "project",
    name: "Mechanism fixture",
    transport,
    endpoint: input.endpoint ?? (transport === "stdio"
      ? JSON.stringify({
          command: process.execPath,
          args: [localFixturePath()]
        })
      : "https://mcp.example.test/mcp"),
    credentialRef: input.credentialRef,
    enabled: true,
    createdAt: "2026-07-26T00:00:00.000Z"
  };
  const tool: ToolCatalogEntry = {
    id: "tool_mechanism_fixture",
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    connectionId: connection.id,
    provider: "mcp",
    providerToolSlug: input.providerToolSlug ?? "fixture.echo",
    name: "fixture.echo",
    namespace: "fixture",
    description: "Local MCP mechanism telemetry fixture.",
    riskLevel: "read",
    requiresApproval: false,
    inputSchema: {},
    executorBackend: "local-mcp",
    status: "active"
  };
  dataset.mcpConnections.push(connection);
  dataset.tools.push(tool);
  return {
    dataset,
    execution: {
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      sessionId: "session_local_mcp_mechanism",
      tool,
      toolInput: { message: "telemetry" },
      executorBackend: "local-mcp",
      timeoutMs: 1_000
    }
  };
}

function adapter(callTool: McpConnectionAdapter["callTool"]): McpConnectionAdapter {
  return {
    listTools: async () => ({ tools: [] }),
    callTool
  };
}

function enableLegacyStdio(args = [localFixturePath()]): void {
  vi.stubEnv("SERAI_LOCAL_MCP_ENABLED", "1");
  vi.stubEnv(
    "SERAI_LOCAL_MCP_STDIO_ALLOWLIST",
    serializeLocalMcpStdioAllowlist([{ command: process.execPath, args }])
  );
}

beforeEach(() => {
  registerMcpConnectionAdapter(undefined);
  vi.unstubAllEnvs();
});

afterEach(() => {
  registerMcpConnectionAdapter(undefined);
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

type ReturnPathCase = {
  name: string;
  mechanism: LocalMcpMechanism;
  outcome: ToolExecutionResult["outcome"];
  adapterSeam?: "host-injected";
  run: () => Promise<ToolExecutionResult>;
};

describe("local MCP mechanism stamping", () => {
  it.each<ReturnPathCase>([
    {
      name: "connection-missing",
      mechanism: "unresolved",
      outcome: "not_configured",
      run: async () => {
        const { execution } = localMcpFixture();
        execution.tool = { ...execution.tool, connectionId: "mcp_missing" };
        return await executeLocalMcp(execution);
      }
    },
    {
      name: "secrets-missing",
      mechanism: "unresolved",
      outcome: "not_configured",
      run: async () => {
        const { execution } = localMcpFixture({ transport: "http" });
        execution.toolInput = { token: "{{vault:MISSING_SECRET}}" };
        return await executeLocalMcp(execution);
      }
    },
    {
      name: "host-ticket offer",
      mechanism: "host-ticket",
      outcome: "host_execution_ticket",
      run: async () => {
        const { execution } = localMcpFixture({ transport: "http" });
        execution.hostTransport = "offer";
        return await executeLocalMcp(execution);
      }
    },
    {
      name: "adapter executed",
      mechanism: "host-adapter",
      outcome: "executed",
      adapterSeam: "host-injected",
      run: async () => {
        registerMcpConnectionAdapter(adapter(async () => ({ ok: true })));
        const { execution } = localMcpFixture({ transport: "http" });
        return await executeLocalMcp(execution);
      }
    },
    {
      name: "adapter timed out",
      mechanism: "host-adapter",
      outcome: "timed_out",
      adapterSeam: "host-injected",
      run: async () => {
        vi.useFakeTimers();
        registerMcpConnectionAdapter(adapter(async () => await new Promise<never>(() => undefined)));
        const { execution } = localMcpFixture({ transport: "http" });
        execution.timeoutMs = 25;
        const pending = executeLocalMcp(execution);
        await vi.advanceTimersByTimeAsync(26);
        return await pending;
      }
    },
    {
      name: "adapter failed",
      mechanism: "host-adapter",
      outcome: "adapter_failed",
      adapterSeam: "host-injected",
      run: async () => {
        registerMcpConnectionAdapter(adapter(async () => {
          throw new Error("adapter unavailable");
        }));
        const { execution } = localMcpFixture({ transport: "http" });
        return await executeLocalMcp(execution);
      }
    },
    {
      name: "adapter stdio transport with host execution disabled",
      mechanism: "host-adapter",
      outcome: "feature_flag_disabled",
      run: async () => {
        registerMcpConnectionAdapter(adapter(async () => ({ ok: true })));
        const { execution } = localMcpFixture({ allowHostExecution: false });
        return await executeLocalMcp(execution);
      }
    },
    {
      name: "legacy feature flag off",
      mechanism: "legacy-stdio",
      outcome: "feature_flag_disabled",
      run: async () => {
        vi.stubEnv("SERAI_LOCAL_MCP_ENABLED", "0");
        const { execution } = localMcpFixture();
        return await executeLocalMcp(execution);
      }
    },
    {
      name: "legacy workspace host execution disabled",
      mechanism: "legacy-stdio",
      outcome: "feature_flag_disabled",
      run: async () => {
        enableLegacyStdio();
        const { execution } = localMcpFixture({ allowHostExecution: false });
        return await executeLocalMcp(execution);
      }
    },
    {
      name: "legacy endpoint unparseable",
      mechanism: "legacy-stdio",
      outcome: "not_configured",
      run: async () => {
        enableLegacyStdio();
        const { execution } = localMcpFixture({ endpoint: "not-json" });
        return await executeLocalMcp(execution);
      }
    },
    {
      name: "legacy executed",
      mechanism: "legacy-stdio",
      outcome: "executed",
      run: async () => {
        enableLegacyStdio();
        const { execution } = localMcpFixture();
        return await executeLocalMcp(execution);
      }
    },
    {
      name: "legacy timed out",
      mechanism: "legacy-stdio",
      outcome: "timed_out",
      run: async () => {
        enableLegacyStdio();
        const { execution } = localMcpFixture();
        execution.toolInput = { message: "slow", delayMs: 100 };
        execution.timeoutMs = 20;
        return await executeLocalMcp(execution);
      }
    },
    {
      name: "legacy failed",
      mechanism: "legacy-stdio",
      outcome: "adapter_failed",
      run: async () => {
        const missingFixture = "/definitely/missing/local-mcp-fixture.mjs";
        enableLegacyStdio([missingFixture]);
        const { execution } = localMcpFixture({
          endpoint: JSON.stringify({
            command: process.execPath,
            args: [missingFixture]
          })
        });
        execution.timeoutMs = 1_000;
        return await executeLocalMcp(execution);
      }
    }
  ])("$name stamps $mechanism", async ({ run, mechanism, outcome, adapterSeam }) => {
    const result = await run();

    expect(result.outcome).toBe(outcome);
    expect(result.metadata.localMcpMechanism).toBe(mechanism);
    if (adapterSeam) {
      expect(result.metadata.adapterSeam).toBe(adapterSeam);
    } else {
      expect(result.metadata.adapterSeam).toBeUndefined();
    }
  });

  it("keeps adapter credential failures redacted while stamping fixed mechanism metadata", async () => {
    const credentialRef = "vault://mcp/ws_demo/fake-test-token";
    registerMcpConnectionAdapter(adapter(async ({ resolveCredential }) => {
      const secret = await resolveCredential!(credentialRef);
      throw new Error(`upstream rejected ${secret}`);
    }));
    const { execution } = localMcpFixture({
      transport: "http",
      credentialRef
    });
    execution.resolveCredential = async () => FAKE_VAULT_SECRET;

    const result = await executeLocalMcp(execution);

    expect(result.outcome).toBe("adapter_failed");
    expect(result.error).toBe("upstream rejected [REDACTED]");
    expect(result.error).not.toContain(FAKE_VAULT_SECRET);
    expect(result.metadata).toMatchObject({
      localMcpMechanism: "host-adapter",
      adapterSeam: "host-injected"
    });
    expect(JSON.stringify(result.metadata)).not.toContain(FAKE_VAULT_SECRET);
    expect(JSON.stringify(result)).not.toContain(FAKE_VAULT_SECRET);
  });
});

describe("rollupLocalMcpMechanisms", () => {
  it("counts mixed results and metadata bags without diluting execution share", () => {
    const rollup = rollupLocalMcpMechanisms([
      {
        outcome: "executed",
        metadata: {
          executorOutcome: "executed",
          localMcpMechanism: "legacy-stdio"
        }
      },
      {
        executorOutcome: "timed_out",
        localMcpMechanism: "legacy-stdio"
      },
      {
        metadata: {
          executorOutcome: "adapter_failed",
          localMcpMechanism: "host-adapter"
        }
      },
      {
        executorOutcome: "host_execution_ticket",
        localMcpMechanism: "host-ticket"
      },
      {
        executorOutcome: "not_configured",
        localMcpMechanism: "unresolved"
      },
      { metadata: { executorOutcome: "executed" } }
    ]);

    expect(rollup).toEqual({
      counts: {
        "host-adapter": 1,
        "legacy-stdio": 2,
        "host-ticket": 1,
        unresolved: 1
      },
      total: 5,
      resolvedExecutionTotal: 3,
      legacyShare: 2 / 3
    });
  });

  it("excludes selected but never invoked mechanisms from retirement evidence", () => {
    const rollup = rollupLocalMcpMechanisms([
      {
        metadata: {
          executorOutcome: "feature_flag_disabled",
          localMcpMechanism: "legacy-stdio"
        }
      },
      {
        executorOutcome: "not_configured",
        localMcpMechanism: "legacy-stdio"
      },
      {
        executorOutcome: "feature_flag_disabled",
        localMcpMechanism: "host-adapter"
      },
      {
        localMcpMechanism: "legacy-stdio"
      },
      {
        executorOutcome: "host_execution_ticket",
        localMcpMechanism: "host-ticket"
      },
      {
        executorOutcome: "not_configured",
        localMcpMechanism: "unresolved"
      },
      {
        outcome: "executed",
        metadata: {
          localMcpMechanism: "host-adapter"
        }
      },
      {
        executorOutcome: "timed_out",
        localMcpMechanism: "host-adapter"
      },
      {
        metadata: {
          executorOutcome: "adapter_failed",
          localMcpMechanism: "legacy-stdio"
        }
      }
    ]);

    expect(rollup).toEqual({
      counts: {
        "host-adapter": 3,
        "legacy-stdio": 4,
        "host-ticket": 1,
        unresolved: 1
      },
      total: 9,
      resolvedExecutionTotal: 3,
      legacyShare: 1 / 3
    });
  });

  it("returns zero share for an empty collection", () => {
    expect(rollupLocalMcpMechanisms([])).toEqual({
      counts: {
        "host-adapter": 0,
        "legacy-stdio": 0,
        "host-ticket": 0,
        unresolved: 0
      },
      total: 0,
      resolvedExecutionTotal: 0,
      legacyShare: 0
    });
  });

  it("returns legacy share 1 for an all-legacy collection", () => {
    expect(rollupLocalMcpMechanisms([
      {
        executorOutcome: "executed",
        localMcpMechanism: "legacy-stdio"
      },
      {
        metadata: {
          executorOutcome: "adapter_failed",
          localMcpMechanism: "legacy-stdio"
        }
      }
    ])).toMatchObject({
      counts: { "legacy-stdio": 2 },
      total: 2,
      resolvedExecutionTotal: 2,
      legacyShare: 1
    });
  });
});
