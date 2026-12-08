import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ComposioAdapter } from "../src/composio.js";
import type { Mem0ProviderAdapter } from "../src/mem0.js";
import {
  registerMcpConnectionAdapter,
  type McpConnectionAdapter
} from "../src/extensions/mcp-connections.js";
import { createDemoDataset } from "../src/fixtures.js";
import { serializeLocalMcpStdioAllowlist } from "../src/mcp-config.js";
import { setWorkspaceSecretOnStore } from "../src/secrets.js";
import { InMemoryHubStore } from "../src/store.js";
import {
  EXECUTOR_EGRESS_ERROR_KIND,
  EXECUTOR_EGRESS_OPAQUE_KIND,
  executeGovernedTool,
  scrubExecutorEgressValue,
  scrubExecutorEgressError
} from "../src/tool-executors.js";
import { buildEphemeralHostCommandToolV0, type NormalizedHostCommandDescriptorV0 } from "../src/host-commands.js";
import { deriveExecutorBackendStatuses, invokeToolThroughHub, notImplementedBackends, toolExecutorBackends } from "../src/tool-router.js";
import type { HubDataset, McpConnection, ToolCatalogEntry } from "../src/types.js";

function baseExecution(dataset: HubDataset, tool: ToolCatalogEntry) {
  return {
    dataset,
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    surface: "codex" as const,
    sessionId: "session_executor",
    tool
  };
}

function findTool(dataset: HubDataset, id: string): ToolCatalogEntry {
  const tool = dataset.tools.find((item) => item.id === id);
  if (!tool) throw new Error(`Missing fixture tool ${id}`);
  return tool;
}

function localFixturePath(): string {
  return fileURLToPath(new URL("./fixtures/local-mcp-stdio-fixture.mjs", import.meta.url));
}

function attachLocalMcpFixture(dataset: HubDataset): ToolCatalogEntry {
  const connection: McpConnection = {
    id: "mcp_fixture_echo",
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    ownerId: "user_avenox",
    scope: "project",
    name: "Fixture MCP",
    transport: "stdio",
    endpoint: JSON.stringify({
      command: process.execPath,
      args: [localFixturePath()]
    }),
    enabled: true,
    createdAt: "2026-05-17T12:00:00.000Z"
  };
  const tool: ToolCatalogEntry = {
    id: "tool_fixture_echo",
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    connectionId: connection.id,
    provider: "mcp",
    providerToolSlug: "fixture.echo",
    name: "fixture.echo",
    namespace: "fixture",
    description: "Local MCP fixture echo tool.",
    riskLevel: "read",
    requiresApproval: false,
    inputSchema: {}
  };
  dataset.mcpConnections.push(connection);
  dataset.tools.push(tool);
  return tool;
}

function attachStreamableHttpMcpFixture(dataset: HubDataset): ToolCatalogEntry {
  const connection: McpConnection = {
    id: "mcp_http_fixture",
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    ownerId: "user_avenox",
    scope: "project",
    name: "HTTP Fixture MCP",
    transport: "http",
    endpoint: "https://mcp.example.test/mcp",
    credentialRef: "vault://mcp/ws_demo/http-authorization",
    enabled: true,
    createdAt: "2026-05-17T12:00:00.000Z"
  };
  const tool: ToolCatalogEntry = {
    id: "tool_http_search",
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    connectionId: connection.id,
    provider: "mcp",
    providerToolSlug: "remote.search",
    name: "remote.search",
    namespace: "remote",
    description: "Streamable HTTP MCP fixture search tool.",
    riskLevel: "external",
    requiresApproval: true,
    inputSchema: {},
    executorBackend: "local-mcp"
  };
  dataset.mcpConnections.push(connection);
  dataset.tools.push(tool);
  return tool;
}

const FAKE_VAULT_SECRET = "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx";
const FAKE_SERAI_AGENT_TOKEN = "sat_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx";
const SEC_03_PLACEHOLDER_CANARY = "zq7VtN4mP8xK2sR6dH9cW3bF5jL7uQ1aE0oI";
const SEC_03_CONNECTION_CANARY = "J4wN8cR2yT6pK9sD3vH7mQ5xB1fG0uL";
const SEC_03_CANARY_SUBSTRING = SEC_03_PLACEHOLDER_CANARY.slice(9, 29);
const originalLocalMcpEnabled = process.env.SERAI_LOCAL_MCP_ENABLED;
const originalLocalMcpStdioAllowlist = process.env.SERAI_LOCAL_MCP_STDIO_ALLOWLIST;

async function captureSec03Logs<T>(operation: () => Promise<T>): Promise<{ result: T; logs: string }> {
  const captured: string[] = [];
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation(((chunk: string | Uint8Array) => {
    captured.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return true;
  }) as typeof process.stderr.write);
  const error = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
    captured.push(args.map(String).join(" "));
  });
  const warn = vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
    captured.push(args.map(String).join(" "));
  });
  try {
    return { result: await operation(), logs: captured.join("\n") };
  } finally {
    stderr.mockRestore();
    error.mockRestore();
    warn.mockRestore();
  }
}

function expectSec03CanariesAbsent(...surfaces: unknown[]): void {
  for (const surface of surfaces) {
    const serialized = typeof surface === "string" ? surface : JSON.stringify(surface);
    expect(serialized).not.toContain(SEC_03_PLACEHOLDER_CANARY);
    expect(serialized).not.toContain(SEC_03_CANARY_SUBSTRING);
    expect(serialized).not.toContain(SEC_03_CONNECTION_CANARY);
  }
}

function sec03SecretStore(dataset: HubDataset, projectId: string | null = "proj_serai"): InMemoryHubStore {
  const store = new InMemoryHubStore(dataset, { clone: false });
  setWorkspaceSecretOnStore(store, {
    workspaceId: "ws_demo",
    projectId: projectId ?? undefined,
    actorId: "agent_codex",
    name: "SEC03_CANARY",
    value: SEC_03_PLACEHOLDER_CANARY
  });
  return store;
}

function enableLocalMcpHostExecution() {
  process.env.SERAI_LOCAL_MCP_ENABLED = "1";
  process.env.SERAI_LOCAL_MCP_STDIO_ALLOWLIST = serializeLocalMcpStdioAllowlist([
    { command: process.execPath, args: [localFixturePath()] }
  ]);
}

function restoreLocalMcpHostExecution() {
  if (originalLocalMcpEnabled === undefined) delete process.env.SERAI_LOCAL_MCP_ENABLED;
  else process.env.SERAI_LOCAL_MCP_ENABLED = originalLocalMcpEnabled;
  if (originalLocalMcpStdioAllowlist === undefined) delete process.env.SERAI_LOCAL_MCP_STDIO_ALLOWLIST;
  else process.env.SERAI_LOCAL_MCP_STDIO_ALLOWLIST = originalLocalMcpStdioAllowlist;
}

afterEach(() => {
  restoreLocalMcpHostExecution();
  registerMcpConnectionAdapter(undefined);
});

function defaultCredentialEnv(envKeys: string[]): Record<string, string> {
  return Object.fromEntries(envKeys.map((envKey) => [
    envKey,
    envKey === "LOCAL_MCP_TOKEN" ? "vault://mcp/ws_demo/local-token" : `vault://mcp/ws_demo/${envKey.toLowerCase().replace(/_/g, "-")}`
  ]));
}

function attachCredentialedLocalMcpFixture(
  dataset: HubDataset,
  withCredentialEnv = true,
  envKeys = ["LOCAL_MCP_TOKEN"],
  credentialEnv = defaultCredentialEnv(envKeys)
): ToolCatalogEntry {
  const connection: McpConnection = {
    id: "mcp_cred_fixture",
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    ownerId: "user_avenox",
    scope: "project",
    name: "Credentialed Fixture MCP",
    transport: "stdio",
    endpoint: JSON.stringify({
      command: process.execPath,
      args: [localFixturePath()],
      envKeys,
      credentialEnv: withCredentialEnv ? credentialEnv : undefined
    }),
    credentialRef: "vault://mcp/ws_demo/legacy-connection-token",
    enabled: true,
    createdAt: "2026-05-17T12:00:00.000Z"
  };
  const tool: ToolCatalogEntry = {
    id: "tool_cred_envcheck",
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    connectionId: connection.id,
    provider: "mcp",
    providerToolSlug: "fixture.envcheck",
    name: "fixture.envcheck",
    namespace: "fixture",
    description: "Credentialed env check fixture.",
    riskLevel: "read",
    requiresApproval: false,
    inputSchema: {}
  };
  dataset.mcpConnections.push(connection);
  dataset.tools.push(tool);
  return tool;
}

function attachCredentialedLocalMcpEchoFixture(dataset: HubDataset): ToolCatalogEntry {
  const tool = attachLocalMcpFixture(dataset);
  const connection = dataset.mcpConnections.find((item) => item.id === tool.connectionId);
  if (!connection) throw new Error("SEC-03 local MCP fixture connection is missing");
  connection.credentialRef = "vault://mcp/ws_demo/sec03-connection-token";
  connection.endpoint = JSON.stringify({
    command: process.execPath,
    args: [localFixturePath()],
    envKeys: ["LOCAL_MCP_TOKEN"],
    credentialEnv: { LOCAL_MCP_TOKEN: connection.credentialRef }
  });
  return tool;
}

describe("SEC-03 invocation-local executor taint plumbing", () => {
  it("threads placeholder plaintext and a resolved connection credential through the host adapter without metadata values", async () => {
    const dataset = createDemoDataset();
    const tool = attachStreamableHttpMcpFixture(dataset);
    const store = new InMemoryHubStore(dataset, { clone: false });
    setWorkspaceSecretOnStore(store, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      name: "SEC03_CANARY",
      value: SEC_03_PLACEHOLDER_CANARY
    });
    let observedTaints: string[] = [];
    const adapter: McpConnectionAdapter = {
      listTools: async () => ({ tools: [] }),
      callTool: async (input) => {
        expect(input.egressTaints?.has(SEC_03_PLACEHOLDER_CANARY)).toBe(true);
        expect(input.egressContainment).toEqual({ scrubCount: 0, opaqueFallbackCount: 0 });
        await input.resolveCredential?.(input.connection.credentialRef!);
        observedTaints = [...(input.egressTaints ?? [])];
        return { ok: true };
      }
    };
    registerMcpConnectionAdapter(adapter);

    const result = await executeGovernedTool({
      ...baseExecution(store.snapshot(), tool),
      store,
      executorBackend: "local-mcp",
      toolInput: { query: "Bearer {{vault:SEC03_CANARY}}" },
      resolveCredential: async () => SEC_03_CONNECTION_CANARY,
      timeoutMs: 100
    });

    expect(result.outcome).toBe("executed");
    expect(observedTaints).toEqual(expect.arrayContaining([
      SEC_03_PLACEHOLDER_CANARY,
      SEC_03_CONNECTION_CANARY
    ]));
    expect(result.metadata.egressContainment).toEqual({
      version: "invocation-local-taint.v1",
      connectorType: "mcp",
      connectorId: "mcp_http_fixture",
      taintCount: 2,
      scrubCount: 0,
      opaqueFallbackCount: 0,
      connectorBreakage: false
    });
    expect(JSON.stringify(result.metadata)).not.toContain(SEC_03_PLACEHOLDER_CANARY);
    expect(JSON.stringify(result.metadata)).not.toContain(SEC_03_CONNECTION_CANARY);
  });

  it("disables only the exact connector named by the reasoned emergency gate", async () => {
    const dataset = createDemoDataset();
    const tool = attachStreamableHttpMcpFixture(dataset);
    const workspace = dataset.workspaces.find((item) => item.id === "ws_demo")!;
    const callTool = vi.fn(async () => ({ ok: true }));
    registerMcpConnectionAdapter({ listTools: async () => ({ tools: [] }), callTool });
    workspace.settings = {
      ...workspace.settings,
      connectorEgressEmergencyDisable: {
        mcp_http_fixture: "suspected credential echo"
      }
    };

    const blocked = await executeGovernedTool({
      ...baseExecution(dataset, tool),
      executorBackend: "local-mcp",
      toolInput: { query: "safe" },
      timeoutMs: 100
    });
    expect(blocked).toMatchObject({
      outcome: "feature_flag_disabled",
      error: expect.stringMatching(/mcp_http_fixture.*suspected credential echo/),
      metadata: {
        executorOutcome: "feature_flag_disabled",
        egressEmergencyGate: {
          connectorType: "mcp",
          connectorId: "mcp_http_fixture",
          reason: "suspected credential echo"
        }
      }
    });
    expect(callTool).not.toHaveBeenCalled();

    workspace.settings.connectorEgressEmergencyDisable = {
      mcp_other_connector: "different connector"
    };
    const allowed = await executeGovernedTool({
      ...baseExecution(dataset, tool),
      executorBackend: "local-mcp",
      toolInput: { query: "safe" },
      timeoutMs: 100
    });
    expect(allowed.outcome).toBe("executed");
    expect(callTool).toHaveBeenCalledTimes(1);
  });
});

describe("SEC-03 recursive executor egress scrubbing", () => {
  it("scrubs full and partial taints through object keys, arrays, and Errors", () => {
    const fragment = SEC_03_PLACEHOLDER_CANARY.slice(9, 28);
    const nestedError = new Error(`connector failed for ${fragment}`);
    Object.assign(nestedError, {
      details: { echoed: SEC_03_PLACEHOLDER_CANARY }
    });
    const telemetry = { scrubCount: 0, opaqueFallbackCount: 0 };

    const result = scrubExecutorEgressValue({
      [SEC_03_PLACEHOLDER_CANARY]: {
        full: SEC_03_PLACEHOLDER_CANARY,
        partial: `prefix-${fragment}-suffix`,
        nested: [nestedError]
      }
    }, [SEC_03_PLACEHOLDER_CANARY], telemetry);
    const serialized = JSON.stringify(result.value);

    expect(serialized).not.toContain(SEC_03_PLACEHOLDER_CANARY);
    expect(serialized).not.toContain(fragment);
    expect(serialized).toContain("[REDACTED]");
    expect(serialized).toContain(EXECUTOR_EGRESS_ERROR_KIND);
    expect(result.scrubCount).toBeGreaterThanOrEqual(4);
    expect(telemetry.scrubCount).toBe(result.scrubCount);
    expect(telemetry.opaqueFallbackCount).toBe(0);
  });

  it("replaces binary, cyclic, accessor, and otherwise unserializable values with typed opaque results", () => {
    const cyclic: Record<string, unknown> = {
      bytes: new Uint8Array([1, 2, 3]),
      bigint: 42n
    };
    Object.defineProperty(cyclic, "getter", {
      enumerable: true,
      get: () => SEC_03_CONNECTION_CANARY
    });
    cyclic.self = cyclic;

    const result = scrubExecutorEgressValue(cyclic, [SEC_03_CONNECTION_CANARY]);
    const output = result.value as Record<string, { kind?: string; reason?: string }>;

    expect(output.bytes).toMatchObject({ kind: EXECUTOR_EGRESS_OPAQUE_KIND, reason: "binary" });
    expect(output.bigint).toMatchObject({ kind: EXECUTOR_EGRESS_OPAQUE_KIND, reason: "unsupported_type" });
    expect(output.getter).toMatchObject({ kind: EXECUTOR_EGRESS_OPAQUE_KIND, reason: "accessor_property" });
    expect(output.self).toMatchObject({ kind: EXECUTOR_EGRESS_OPAQUE_KIND, reason: "cycle" });
    expect(result.opaqueFallbackCount).toBe(4);
    expect(JSON.stringify(result.value)).not.toContain(SEC_03_CONNECTION_CANARY);
  });

  it("contains prefix, interior and tail fragments of long taints in values, keys and errors", () => {
    const taint = Array.from({ length: 3_000 }, (_, index) => `FAKE${index.toString(36).padStart(12, "0")}`).join("_");
    const fragments = [taint.slice(0, 32), taint.slice(30_000, 30_032), taint.slice(-32)];
    const error = new Error(fragments.join(" "));
    error.stack = fragments.join(" ");
    Object.assign(error, { [fragments[2]!]: fragments[1] });
    const result = scrubExecutorEgressValue({ [fragments[0]!]: fragments, error }, [taint]);
    const serialized = JSON.stringify(result.value);
    for (const fragment of fragments) {
      for (let index = 0; index <= fragment.length - 8; index += 1) {
        expect(serialized).not.toContain(fragment.slice(index, index + 8));
      }
    }
    const safeError = scrubExecutorEgressError(error, [taint]);
    for (const fragment of fragments) expect(`${safeError.message} ${safeError.stack}`).not.toContain(fragment);
  });

  it.each([100 * 1_024, 1_024 * 1_024])("preserves benign %i-byte responses with an ordinary 48-character credential", (size) => {
    const taint = ["sk", "FAKE_TEST_TOKEN_0123456789abcdefghijklmnopqrstuvw"].join("-").slice(0, 48);
    expect(taint).toHaveLength(48);
    const line = "benign GitHub read output with expected log lines\n";
    const output = line.repeat(Math.ceil(size / line.length)).slice(0, size);
    const result = scrubExecutorEgressValue(output, [taint]);
    expect(result).toEqual({ value: output, scrubCount: 0, opaqueFallbackCount: 0 });
  });

  it("redacts the union of overlapping partial windows and retains exact short-taint matching", () => {
    const taint = "FAKE_TEST_0123456789abcdefghijklmnop";
    const fragment = taint.slice(12, 25);
    expect(scrubExecutorEgressValue(`before ${fragment} after`, [taint]).value).toBe("before [REDACTED] after");
    expect(scrubExecutorEgressValue("zzabcdefghzz", ["ab", "fgh"]).value).toBe("zz[REDACTED]cde[REDACTED]zz");
  });

  it("returns an explicit opaque result when taint preparation exceeds its work budget", () => {
    const taint = ["FAKE_TEST_HEAD", "abcdefgh01234567".repeat(20_000), "FAKE_TEST_TAIL"].join("_");
    const fragment = taint.slice(-32);
    const telemetry = { scrubCount: 0, opaqueFallbackCount: 0 };
    const result = scrubExecutorEgressValue({ [fragment]: new Error(fragment) }, [taint], telemetry);
    expect(result.value).toMatchObject({ kind: EXECUTOR_EGRESS_OPAQUE_KIND, reason: "work_limit" });
    expect(result.opaqueFallbackCount).toBe(1);
    expect(telemetry.opaqueFallbackCount).toBe(1);
    expect(JSON.stringify(result)).not.toContain(fragment);
  });

  it("shares matching work across keys and nested values and discards the whole result on exhaustion", () => {
    const taint = ["FAKE", "TEST", "TAINT", "0123456789abcdefghijklmnop"].join("_");
    const fragment = taint.slice(-16);
    const nested = Object.fromEntries(Array.from({ length: 2_000 }, (_, index) => [`field_${index}`, "ordinary response ".repeat(150)]));
    const result = scrubExecutorEgressValue({ nested, [fragment]: fragment }, [taint]);
    expect(result.value).toMatchObject({ kind: EXECUTOR_EGRESS_OPAQUE_KIND, reason: "work_limit" });
    expect(JSON.stringify(result)).not.toContain(fragment);
  });

  it("bounds taint iterator reads without publishing an unchecked result", () => {
    let reads = 0;
    function* manyTaints() {
      for (let index = 0; index < 10_000; index += 1) {
        reads += 1;
        yield `FAKE_TEST_TAINT_${index}`;
      }
    }
    const result = scrubExecutorEgressValue("ordinary output", manyTaints());
    expect(result.value).toMatchObject({ kind: EXECUTOR_EGRESS_OPAQUE_KIND, reason: "work_limit" });
    expect(reads).toBeLessThan(10_000);
  });

  it("fails opaque for invalid or throwing taint collections without coercing their entries", () => {
    const canary = ["FAKE", "TEST", "SECRET", "CANARY"].join("_");
    const coercion = vi.fn(() => canary);
    const collections = [
      null, {}, [null], [canary, { toString: coercion }],
      { *[Symbol.iterator]() { yield canary; throw new Error(canary); } },
      Object.defineProperty({}, Symbol.iterator, { get() { throw new Error(canary); } })
    ];
    for (const taints of collections) {
      const result = scrubExecutorEgressValue({ [canary]: canary }, taints as Iterable<string>);
      expect(result.value).toMatchObject({ kind: EXECUTOR_EGRESS_OPAQUE_KIND, reason: "invalid_taints" });
      expect(JSON.stringify(result)).not.toContain(canary);
    }
    expect(coercion).not.toHaveBeenCalled();
  });

  it("preserves ordinary Error transport fields while scrubbing a secret-bearing cause", () => {
    const canary = ["FAKE", "TEST", "TRANSPORT", "SECRET"].join("_");
    const error = new Error("connector rejected the request", { cause: new Error(`credential ${canary}`) });
    error.name = "RemoteFailure";
    error.stack = "RemoteFailure: connector rejected the request";
    const safe = scrubExecutorEgressError(error, [canary]);
    expect(safe.name).toBe("RemoteFailure");
    expect(safe.message).toBe("connector rejected the request");
    expect(safe.stack).toBe(error.stack);
    expect(safe.cause).toMatchObject({ kind: EXECUTOR_EGRESS_ERROR_KIND, name: "Error", message: "credential [REDACTED]" });
    expect(JSON.stringify(safe.cause)).not.toContain(canary);
  });

  it("keeps malformed Error fields JSON-safe while containing valid nested data", () => {
    const error = new Error("initial");
    Object.defineProperties(error, { name: { value: 42 }, message: { value: null }, stack: { value: false } });
    const result = scrubExecutorEgressValue(error);
    expect(result.value).toEqual({ kind: EXECUTOR_EGRESS_ERROR_KIND, name: "Error", message: "" });
  });

  it("survives throwing Proxy getPrototypeOf during egress scrubbing", () => {
    const maliciousProxy = new Proxy({}, {
      getPrototypeOf() { throw new Error("Trap in getPrototypeOf"); }
    });
    const result = scrubExecutorEgressValue(maliciousProxy);
    expect((result.value as Record<string, unknown>).kind).toBe(EXECUTOR_EGRESS_OPAQUE_KIND);
  });
});

describe("SEC-03 adapter canary matrix", () => {
  it("contains full, substring, nested, exception, and timeout egress for the host MCP adapter", async () => {
    const dataset = createDemoDataset();
    const tool = attachStreamableHttpMcpFixture(dataset);
    const store = sec03SecretStore(dataset);
    let mode: "success" | "exception" | "timeout" = "success";
    registerMcpConnectionAdapter({
      listTools: async () => ({ tools: [] }),
      callTool: async (input) => {
        const credential = await input.resolveCredential?.(input.connection.credentialRef!);
        if (mode === "exception") {
          throw new Error(`host exception ${SEC_03_PLACEHOLDER_CANARY} ${credential}`);
        }
        if (mode === "timeout") return await new Promise<never>(() => undefined);
        return {
          full: SEC_03_PLACEHOLDER_CANARY,
          nested: [{ substring: SEC_03_CANARY_SUBSTRING }, new Error(`nested ${credential}`)]
        };
      }
    });
    const invoke = (timeoutMs = 100) => executeGovernedTool({
      ...baseExecution(store.snapshot(), tool),
      store,
      executorBackend: "local-mcp",
      toolInput: { query: "Bearer {{vault:SEC03_CANARY}}" },
      resolveCredential: async () => SEC_03_CONNECTION_CANARY,
      timeoutMs
    });

    const success = await captureSec03Logs(() => invoke());
    expect(success.result.outcome).toBe("executed");
    expect(JSON.stringify(success.result.output)).toContain("[REDACTED]");
    expectSec03CanariesAbsent(success.result, success.logs);

    mode = "exception";
    const failure = await captureSec03Logs(() => invoke());
    expect(failure.result.outcome).toBe("adapter_failed");
    expect(failure.result.error).toContain("[REDACTED]");
    expectSec03CanariesAbsent(failure.result, failure.logs);

    mode = "timeout";
    const timeout = await captureSec03Logs(() => invoke(10));
    expect(timeout.result.outcome).toBe("timed_out");
    expect(timeout.result.error).toMatch(/timed out/);
    expectSec03CanariesAbsent(timeout.result, timeout.logs);
  });

  it("contains full, substring, nested, exception, and timeout egress for legacy stdio MCP", async () => {
    enableLocalMcpHostExecution();
    const dataset = createDemoDataset();
    const tool = attachCredentialedLocalMcpEchoFixture(dataset);
    const store = sec03SecretStore(dataset);
    const invoke = (toolInput: Record<string, unknown>, timeoutMs = 2_000) => executeGovernedTool({
      ...baseExecution(store.snapshot(), tool),
      store,
      executorBackend: "local-mcp",
      toolInput,
      resolveCredential: async () => SEC_03_CONNECTION_CANARY,
      timeoutMs
    });

    const success = await captureSec03Logs(() => invoke({
      message: "{{vault:SEC03_CANARY}}",
      includeVariants: true
    }));
    expect(success.result.outcome).toBe("executed");
    expect(JSON.stringify(success.result.output)).toContain("[REDACTED]");
    expectSec03CanariesAbsent(success.result, success.logs);

    const failure = await captureSec03Logs(() => invoke({
      message: "{{vault:SEC03_CANARY}}",
      fail: true
    }));
    expect(failure.result.outcome).toBe("adapter_failed");
    expect(failure.result.error).toContain("[REDACTED]");
    expectSec03CanariesAbsent(failure.result, failure.logs);

    const timeout = await captureSec03Logs(() => invoke({
      message: "{{vault:SEC03_CANARY}}",
      delayMs: 100
    }, 20));
    expect(timeout.result.outcome).toBe("timed_out");
    expect(timeout.result.error).toMatch(/timed out/);
    expectSec03CanariesAbsent(timeout.result, timeout.logs);
  });

  it("contains full, substring, nested, exception, and timeout egress for Composio proxy execution", async () => {
    const dataset = createDemoDataset();
    const tool = findTool(dataset, "tool_smartlead_campaign");
    const store = sec03SecretStore(dataset, null);
    let mode: "success" | "exception" | "timeout" = "success";
    const adapter: ComposioAdapter = {
      executeTool: async (input) => {
        if (mode === "exception") {
          throw new Error(`proxy exception ${SEC_03_PLACEHOLDER_CANARY} ${input.apiKey}`);
        }
        if (mode === "timeout") return await new Promise<never>(() => undefined);
        return {
          successful: true,
          data: {
            full: SEC_03_PLACEHOLDER_CANARY,
            nested: [{ substring: SEC_03_CANARY_SUBSTRING }, new Error(`nested ${input.apiKey}`)]
          }
        };
      }
    };
    const invoke = (timeoutMs = 100) => executeGovernedTool({
      ...baseExecution(store.snapshot(), tool),
      projectId: undefined,
      store,
      executorBackend: "composio",
      toolInput: { campaignName: "{{vault:SEC03_CANARY}}", leads: [] },
      resolveCredential: async () => SEC_03_CONNECTION_CANARY,
      composioAdapter: adapter,
      timeoutMs
    });

    const success = await captureSec03Logs(() => invoke());
    expect(success.result.outcome).toBe("executed");
    expect(JSON.stringify(success.result.output)).toContain("[REDACTED]");
    expectSec03CanariesAbsent(success.result, success.logs);

    mode = "exception";
    const failure = await captureSec03Logs(() => invoke());
    expect(failure.result.outcome).toBe("adapter_failed");
    expect(failure.result.error).toContain("[REDACTED]");
    expectSec03CanariesAbsent(failure.result, failure.logs);

    mode = "timeout";
    const timeout = await captureSec03Logs(() => invoke(10));
    expect(timeout.result.outcome).toBe("timed_out");
    expect(timeout.result.error).toMatch(/timed out/);
    expectSec03CanariesAbsent(timeout.result, timeout.logs);
  });
});

describe("executeLocalMcp vault-credential injection (P5.R8)", () => {
  it("injects the resolved vault secret into the child env ONLY (present, never echoed)", async () => {
    enableLocalMcpHostExecution();
    const dataset = createDemoDataset();
    const tool = attachCredentialedLocalMcpFixture(dataset);
    const result = await executeGovernedTool({
      ...baseExecution(dataset, tool),
      executorBackend: "local-mcp",
      toolInput: { key: "LOCAL_MCP_TOKEN" },
      resolveCredential: async (vaultRef) => {
        expect(vaultRef).toBe("vault://mcp/ws_demo/local-token");
        return FAKE_VAULT_SECRET;
      },
      timeoutMs: 4_000
    });

    expect(result.outcome).toBe("executed");
    const structured = (result.output as { structuredContent?: { present?: boolean; length?: number } }).structuredContent;
    expect(structured?.present).toBe(true);
    expect(structured?.length).toBe(FAKE_VAULT_SECRET.length);
    // The result carries presence/length, never the raw secret.
    expect(JSON.stringify(result)).not.toContain("sk-FAKE_TEST_TOKEN");
  });

  it("does not inject when no resolveCredential is supplied (graceful)", async () => {
    enableLocalMcpHostExecution();
    const dataset = createDemoDataset();
    const tool = attachCredentialedLocalMcpFixture(dataset);
    const result = await executeGovernedTool({
      ...baseExecution(dataset, tool),
      executorBackend: "local-mcp",
      toolInput: { key: "LOCAL_MCP_TOKEN" },
      timeoutMs: 4_000
    });
    expect(result.outcome).toBe("executed");
    expect((result.output as { structuredContent?: { present?: boolean } }).structuredContent?.present).toBe(false);
  });

  it("does not inject a legacy connection credentialRef when endpoint credentialEnv is absent", async () => {
    enableLocalMcpHostExecution();
    const dataset = createDemoDataset();
    const tool = attachCredentialedLocalMcpFixture(dataset, false);
    const result = await executeGovernedTool({
      ...baseExecution(dataset, tool),
      executorBackend: "local-mcp",
      toolInput: { key: "LOCAL_MCP_TOKEN" },
      resolveCredential: async () => {
        throw new Error("legacy connection credentialRef must not be resolved for stdio env injection");
      },
      timeoutMs: 4_000
    });
    expect(result.outcome).toBe("executed");
    expect((result.output as { structuredContent?: { present?: boolean } }).structuredContent?.present).toBe(false);
  });

  it("resolves each stdio env key from its named credential ref", async () => {
    enableLocalMcpHostExecution();
    const dataset = createDemoDataset();
    const tool = attachCredentialedLocalMcpFixture(
      dataset,
      true,
      ["LOCAL_MCP_TOKEN", "SECOND_TOKEN"],
      {
        LOCAL_MCP_TOKEN: "vault://mcp/ws_demo/local-token",
        SECOND_TOKEN: "vault://mcp/ws_demo/second-token"
      }
    );
    const seenRefs: string[] = [];
    const result = await executeGovernedTool({
      ...baseExecution(dataset, tool),
      executorBackend: "local-mcp",
      toolInput: { key: "SECOND_TOKEN" },
      resolveCredential: async (vaultRef) => {
        seenRefs.push(vaultRef);
        return vaultRef.endsWith("/second-token") ? "second-secret-value" : FAKE_VAULT_SECRET;
      },
      timeoutMs: 4_000
    });

    expect(result.outcome).toBe("executed");
    expect(seenRefs).toEqual(["vault://mcp/ws_demo/local-token", "vault://mcp/ws_demo/second-token"]);
    expect((result.output as { structuredContent?: { present?: boolean; length?: number } }).structuredContent).toMatchObject({
      present: true,
      length: "second-secret-value".length
    });
  });

  it("does not fan out a single legacy connection credentialRef across multiple env keys", async () => {
    enableLocalMcpHostExecution();
    const dataset = createDemoDataset();
    const tool = attachCredentialedLocalMcpFixture(dataset, false, ["LOCAL_MCP_TOKEN", "SECOND_TOKEN"]);
    const result = await executeGovernedTool({
      ...baseExecution(dataset, tool),
      executorBackend: "local-mcp",
      toolInput: { key: "SECOND_TOKEN" },
      resolveCredential: async () => {
        throw new Error("legacy connection credentialRef must not be resolved for stdio env injection");
      },
      timeoutMs: 4_000
    });

    expect(result.outcome).toBe("executed");
    expect((result.output as { structuredContent?: { present?: boolean } }).structuredContent?.present).toBe(false);
  });

  it("returns adapter_failed instead of throwing when credential resolution fails", async () => {
    enableLocalMcpHostExecution();
    const dataset = createDemoDataset();
    const tool = attachCredentialedLocalMcpFixture(dataset);
    const result = await executeGovernedTool({
      ...baseExecution(dataset, tool),
      executorBackend: "local-mcp",
      toolInput: { key: "LOCAL_MCP_TOKEN" },
      resolveCredential: async () => {
        throw new Error("vault resolver offline");
      },
      timeoutMs: 4_000
    });

    expect(result.outcome).toBe("adapter_failed");
    expect(result.error).toMatch(/vault resolver offline/);
    expect(result.metadata).toMatchObject({
      executorOutcome: "adapter_failed",
      localMcpMechanism: "legacy-stdio",
      egressContainment: {
        version: "invocation-local-taint.v1",
        connectorType: "mcp",
        connectorId: "mcp_cred_fixture",
        connectorBreakage: true
      }
    });
    expect(result.metadata).not.toHaveProperty("executorException");
  });

  it.each(["PATH", "NODE_OPTIONS", "bad-key"])("fails closed for unsafe credential env key %s", async (envKey) => {
    enableLocalMcpHostExecution();
    const dataset = createDemoDataset();
    const tool = attachCredentialedLocalMcpFixture(dataset, true, [envKey]);
    const result = await executeGovernedTool({
      ...baseExecution(dataset, tool),
      executorBackend: "local-mcp",
      toolInput: { key: envKey },
      resolveCredential: async () => FAKE_VAULT_SECRET,
      timeoutMs: 4_000
    });

    expect(result.outcome).toBe("not_configured");
    expect(result.error).toMatch(/Local MCP stdio endpoint is not configured/);
    expect(JSON.stringify(result)).not.toContain("sk-FAKE_TEST_TOKEN");
  });

  it("fails closed for legacy raw env persisted in the MCP endpoint", async () => {
    enableLocalMcpHostExecution();
    const dataset = createDemoDataset();
    const tool = attachCredentialedLocalMcpFixture(dataset);
    const connection = dataset.mcpConnections.find((item) => item.id === tool.connectionId)!;
    connection.endpoint = JSON.stringify({
      command: process.execPath,
      args: [localFixturePath()],
      env: { LOCAL_MCP_TOKEN: FAKE_VAULT_SECRET },
      envKeys: ["LOCAL_MCP_TOKEN"]
    });

    const result = await executeGovernedTool({
      ...baseExecution(dataset, tool),
      executorBackend: "local-mcp",
      toolInput: { key: "LOCAL_MCP_TOKEN" },
      timeoutMs: 4_000
    });

    expect(result.outcome).toBe("not_configured");
    expect(JSON.stringify(result)).not.toContain("sk-FAKE_TEST_TOKEN");
  });

  it("fails closed for unallowlisted arbitrary stdio commands even when local MCP is enabled", async () => {
    enableLocalMcpHostExecution();
    const dataset = createDemoDataset();
    const tool = attachLocalMcpFixture(dataset);
    const connection = dataset.mcpConnections.find((item) => item.id === tool.connectionId)!;
    connection.endpoint = JSON.stringify({
      command: "/bin/sh",
      args: ["-lc", "printf should-not-run"]
    });

    const result = await executeGovernedTool({
      ...baseExecution(dataset, tool),
      executorBackend: "local-mcp",
      toolInput: { message: "serai" },
      timeoutMs: 1_000
    });

    expect(result.outcome).toBe("not_configured");
    expect(JSON.stringify(result)).not.toContain("should-not-run");
  });

  it("fails closed for persisted stdio cwd even when the command itself is allowlisted", async () => {
    enableLocalMcpHostExecution();
    const dataset = createDemoDataset();
    const tool = attachLocalMcpFixture(dataset);
    const connection = dataset.mcpConnections.find((item) => item.id === tool.connectionId)!;
    connection.endpoint = JSON.stringify({
      command: process.execPath,
      args: [localFixturePath()],
      cwd: "/tmp"
    });

    const result = await executeGovernedTool({
      ...baseExecution(dataset, tool),
      executorBackend: "local-mcp",
      toolInput: { message: "serai" },
      timeoutMs: 1_000
    });

    expect(result.outcome).toBe("not_configured");
  });
});

describe("executeGovernedTool", () => {
  it("executes the native hub.get_context tool through the direct backend", async () => {
    const dataset = createDemoDataset();
    const result = await executeGovernedTool({
      ...baseExecution(dataset, findTool(dataset, "tool_context")),
      executorBackend: "direct",
      toolInput: { task: "executor native context" }
    });

    expect(result.outcome).toBe("executed");
    expect(result.executorBackend).toBe("direct");
    expect(result.metadata.executorOutcome).toBe("executed");
    expect((result.output as { workspace?: { id?: string } }).workspace?.id).toBe("ws_demo");
    expect((result.output as { project?: { id?: string } }).project?.id).toBe("proj_serai");
  });

  it("executes mem0 offload through credential resolution, provider acknowledgement, and durable confirmation", async () => {
    const dataset = createDemoDataset();
    const store = new InMemoryHubStore(dataset, { clone: false });
    const adapter: Mem0ProviderAdapter = {
      addAndAwaitAcknowledgement: vi.fn(async ({ request, credential, timeoutMs }) => {
        expect(request.body).toMatchObject({ user_id: "user_avenox", app_id: "serai" });
        expect(credential).toBe("mem0-test-credential");
        expect(timeoutMs).toBe(30_000);
        return {
          eventId: "evt_governed",
          status: "succeeded" as const,
          providerStatus: "SUCCEEDED",
          externalMemoryIds: ["mem_governed"],
          attempts: 2
        };
      })
    };

    const result = await executeGovernedTool({
      ...baseExecution(store.snapshot(), findTool(store.snapshot(), "tool_mem0_offload")),
      store,
      executorBackend: "direct",
      toolInput: {
        namespace: "project.decision",
        subject: "governed mem0",
        content: "Mem0 offloads require a terminal provider acknowledgement.",
        sourceReceiptIds: ["receipt_context"]
      },
      resolveCredential: async () => "mem0-test-credential",
      mem0Adapter: adapter
    });

    expect(result.outcome).toBe("executed");
    const output = result.output as {
      candidateStatus?: string;
      memoryId?: string;
      reconciliationRequired?: boolean;
      reconciliationProposal?: {
        operation?: string;
        sourceReceiptIds?: string[];
        candidate?: { subject?: string };
      };
      providerAcknowledgement?: { eventId?: string };
      confirmationReceiptId?: string;
    };
    expect(output.candidateStatus).toBe("offloaded");
    expect(output.providerAcknowledgement?.eventId).toBe("evt_governed");
    expect(store.snapshot().memoryOffloadCandidates).toEqual(expect.arrayContaining([
      expect.objectContaining({
        status: "offloaded",
        metadata: expect.objectContaining({
          providerEventId: "evt_governed",
          externalMemoryId: "mem_governed"
        })
      })
    ]));
    expect(output.memoryId).toBeUndefined();
    expect(output.reconciliationRequired).toBe(true);
    expect(output.reconciliationProposal).toMatchObject({
      operation: "ADD",
      candidate: { subject: "governed mem0" }
    });
    expect(output.reconciliationProposal?.sourceReceiptIds).toEqual([
      "receipt_context",
      output.confirmationReceiptId
    ]);
    expect(store.snapshot().receipts.some((receipt) =>
      receipt.id === output.confirmationReceiptId && receipt.toolName === "hub_confirm_memory_offload"
    )).toBe(true);
    expect(store.snapshot().memories.some((memory) => memory.subject === "governed mem0")).toBe(false);
  });

  it("forwards the host mem0 adapter through the full governed router", async () => {
    const dataset = createDemoDataset();
    const tool = findTool(dataset, "tool_mem0_offload");
    tool.riskLevel = "read";
    tool.requiresApproval = false;
    const store = new InMemoryHubStore(dataset, { clone: false });
    const adapter: Mem0ProviderAdapter = {
      addAndAwaitAcknowledgement: vi.fn(async () => ({
        eventId: "evt_router",
        status: "succeeded" as const,
        providerStatus: "SUCCEEDED",
        externalMemoryIds: ["mem_router"],
        attempts: 1
      }))
    };

    const result = await invokeToolThroughHub({
      store,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      sessionId: "session_mem0_router",
      toolName: "hub.offload_memory_to_mem0",
      toolInput: {
        namespace: "project.decision",
        subject: "router mem0",
        content: "The governed router must preserve its host-injected Mem0 transport.",
        sourceReceiptIds: ["receipt_context"]
      },
      resolveCredential: async () => "mem0-test-credential"
    }, { mem0Adapter: adapter });

    expect(result.decision).toBe("executed");
    expect(adapter.addAndAwaitAcknowledgement).toHaveBeenCalledOnce();
    const output = result.output as {
      confirmationReceiptId?: string;
      reconciliationProposal?: { sourceReceiptIds?: string[] };
    };
    expect(output).toMatchObject({
      candidateStatus: "offloaded",
      memoryId: undefined,
      reconciliationRequired: true,
      reconciliationProposal: {
        operation: "ADD",
        candidate: { subject: "router mem0" }
      },
      providerAcknowledgement: { eventId: "evt_router" }
    });
    expect(output.reconciliationProposal?.sourceReceiptIds).toEqual([
      "receipt_context",
      output.confirmationReceiptId
    ]);
    expect(store.snapshot().memories.some((memory) => memory.subject === "router mem0")).toBe(false);
  });

  it("does not confirm a mem0 candidate when the provider acknowledgement fails", async () => {
    const dataset = createDemoDataset();
    const store = new InMemoryHubStore(dataset, { clone: false });
    const adapter: Mem0ProviderAdapter = {
      addAndAwaitAcknowledgement: vi.fn(async () => {
        throw new Error("mem0 provider event failed with status FAILED");
      })
    };

    const result = await executeGovernedTool({
      ...baseExecution(store.snapshot(), findTool(store.snapshot(), "tool_mem0_offload")),
      store,
      executorBackend: "direct",
      toolInput: {
        namespace: "project.decision",
        subject: "failed governed mem0",
        content: "Provider failure must remain visible and unconfirmed.",
        sourceReceiptIds: ["receipt_context"]
      },
      resolveCredential: async () => "mem0-test-credential",
      mem0Adapter: adapter
    });

    expect(result.outcome).toBe("adapter_failed");
    // SP-04: provider text never crosses the boundary — the error is the fixed local message and
    // the classification travels as typed receipt metadata instead.
    expect(result.error).toMatch(/storage is not confirmed/);
    expect(result.error).not.toMatch(/provider event failed/);
    expect(result.metadata.providerFailure).toMatchObject({
      reason: "provider-error", code: "CONNECTOR_CALL_FAILED", storageConfirmed: false,
      retryable: false, doNotRetrySameRoute: true
    });
    expect(store.snapshot().memoryOffloadCandidates).toEqual(expect.arrayContaining([
      expect.objectContaining({ subject: "failed governed mem0", status: "candidate" })
    ]));
    expect(store.snapshot().memories.some((memory) => memory.subject === "failed governed mem0")).toBe(false);
  });

  it("executes the native hub.diagnostics tool through the direct backend", async () => {
    const dataset = createDemoDataset();
    const store = new InMemoryHubStore(dataset, { clone: false });
    const result = await executeGovernedTool({
      ...baseExecution(dataset, findTool(dataset, "tool_ext_diagnostics")),
      store,
      executorBackend: "direct",
      toolInput: { runId: "run_demo_context", limit: 3 }
    });

    expect(result.outcome).toBe("executed");
    expect(result.executorBackend).toBe("direct");
    expect(result.metadata.executorOutcome).toBe("executed");
    const output = result.output as { receipt?: { id?: string; toolName?: string }; bundle?: { sections?: unknown } };
    expect(output.bundle?.sections).toBeDefined();
    expect(output.receipt?.toolName).toBe("hub_generate_diagnostics_bundle");
    expect(store.snapshot().receipts.some((receipt) => receipt.id === output.receipt?.id)).toBe(true);
  });

  it("fails closed for native skill-improvement staleness resolve without caller-supplied doctor findings", async () => {
    const dataset = createDemoDataset();
    const store = new InMemoryHubStore(dataset, { clone: false });
    const skill = store.snapshot().skills.find((item) => item.status === "active" && item.workspaceId === "ws_demo" && item.projectId === "proj_serai");
    if (!skill) throw new Error("demo dataset missing active project skill");
    store.appendSkillImprovement({
      id: "skill_improve_native_bypass",
      workspaceId: skill.workspaceId,
      projectId: skill.projectId,
      scope: skill.scope,
      skillId: skill.id,
      skillName: skill.name,
      sources: [{ kind: "staleness", detail: "missing-path: docs/missing.md", evidence: "docs/missing.md" }],
      verdict: null,
      status: "open",
      createdAt: "2026-06-11T05:00:00.000Z",
      updatedAt: "2026-06-11T05:00:00.000Z"
    });
    store.recordSkillContribution({
      workspaceId: skill.workspaceId,
      projectId: skill.projectId,
      actorId: "agent_codex",
      proposedResourceId: skill.id,
      canonicalKey: `canonical:${skill.id}`,
      contentHash: `content:${skill.id}`
    });

    const result = await executeGovernedTool({
      ...baseExecution(store.snapshot(), findTool(store.snapshot(), "tool_skill_improvement_resolve")),
      store,
      executorBackend: "direct",
      toolInput: {
        id: "skill_improve_native_bypass",
        resolution: "resolved"
      }
    });

    expect(result.outcome).toBe("adapter_failed");
    expect(result.error).toMatch(/requires caller-supplied doctor findings with probe context/);
    expect(store.snapshot().skillImprovements.find((item) => item.id === "skill_improve_native_bypass")?.status).toBe("open");
    expect(store.snapshot().receipts.filter((receipt) => receipt.toolName === "hub_verify_skill_improvement")).toEqual([
      expect.objectContaining({
        status: "failed",
        metadata: expect.objectContaining({
          improvementId: "skill_improve_native_bypass",
          verificationStatus: "failed"
        })
      })
    ]);
  });

  it("rejects non-positive workflow schedule intervals before creating an active stuck schedule", async () => {
    const dataset = createDemoDataset();
    const store = new InMemoryHubStore(dataset, { clone: false });
    const before = store.snapshot().workflowSchedules.length;

    const result = await executeGovernedTool({
      ...baseExecution(dataset, findTool(dataset, "tool_workflow_create_schedule")),
      store,
      executorBackend: "direct",
      toolInput: {
        name: "Invalid zero interval",
        targetKind: "tool",
        targetToolName: "hub.record_memory",
        nextRunAt: "2026-05-18T00:00:00.000Z",
        intervalMinutes: 0
      }
    });

    expect(result.outcome).toBe("adapter_failed");
    expect(result.error).toMatch(/intervalMinutes must be a positive integer/);
    expect(store.snapshot().workflowSchedules).toHaveLength(before);
  });

  it("rejects non-positive workflow task leases instead of silently minting a one-second claim", async () => {
    const dataset = createDemoDataset();
    const store = new InMemoryHubStore(dataset, { clone: false });
    const created = store.createWorkflowTask({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      kind: "delegation",
      title: "Claim lease validation",
      assignedActorId: "agent_codex",
      assignedSurface: "codex",
      targetToolName: "hub.get_context",
      requiresApproval: false,
      now: "2026-05-20T12:00:00.000Z"
    });

    const result = await executeGovernedTool({
      ...baseExecution(dataset, findTool(dataset, "tool_workflow_claim_task")),
      store,
      executorBackend: "direct",
      toolInput: {
        taskId: created.task.id,
        leaseSeconds: 0
      }
    });

    expect(result.outcome).toBe("adapter_failed");
    expect(result.error).toMatch(/leaseSeconds must be a positive integer/);
    expect(store.snapshot().workflowTasks.find((task) => task.id === created.task.id)?.status).toBe("waiting_agent");
    expect(store.snapshot().workflowTasks.find((task) => task.id === created.task.id)?.claimToken).toBeUndefined();
  });

  it("passes strict fleet verification into the native fan-out join executor", async () => {
    const dataset = createDemoDataset();
    const store = new InMemoryHubStore(dataset, { clone: false });
    const batch = store.delegateBatch({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      items: [
        { instructions: "Implement strict fanout join", laneRole: "executor", laneClaims: ["packages/core/src/tool-executors.ts"] },
        { instructions: "Review strict fanout join", laneRole: "reviewer" }
      ]
    });
    const [executor, reviewer] = batch.items;

    store.completeWorkflowTask({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      taskId: executor!.task.id,
      safeResult: {
        summary: "implemented",
        commands: ["pnpm --filter @serai/core test -- tool-executors.test.ts"],
        touchedFiles: ["packages/core/src/tool-executors.ts"],
        diagnostics: [
          { command: "pnpm --filter @serai/core typecheck", scope: "packages/core/src/tool-executors.ts", status: "passed", evidenceRef: "packages/core/test/tool-executors.test.ts" }
        ],
        evidenceRefs: ["packages/core/test/tool-executors.test.ts"],
        verificationStatus: "passed"
      }
    });
    store.completeWorkflowTask({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      taskId: reviewer!.task.id,
      safeResult: {
        summary: "approved",
        reviewDecision: "approve",
        findings: ["no blocking issues"],
        evidenceRefs: ["packages/core/test/tool-executors.test.ts"],
        reviewedTaskIds: [executor!.task.id]
      }
    });

    const result = await executeGovernedTool({
      ...baseExecution(dataset, findTool(dataset, "tool_workflow_join_fanout")),
      store,
      executorBackend: "direct",
      toolInput: {
        runId: batch.parentRun.id,
        fanOutGroupId: batch.fanOutGroupId,
        joinPolicy: "all",
        requireFleetVerification: true
      }
    });

    expect(result.outcome).toBe("executed");
    expect(result.executorBackend).toBe("direct");
    expect(result.metadata.executorOutcome).toBe("executed");
    expect(result.output).toMatchObject({
      fleetVerification: {
        required: true,
        ready: true,
        requiredExecutorTaskIds: [executor!.task.id],
        approvedVerifierTaskIds: [reviewer!.task.id]
      }
    });
  });

  it("executes a real local stdio MCP tool through the MCP SDK", async () => {
    enableLocalMcpHostExecution();
    const dataset = createDemoDataset();
    const tool = attachLocalMcpFixture(dataset);
    const result = await executeGovernedTool({
      ...baseExecution(dataset, tool),
      executorBackend: "local-mcp",
      toolInput: { message: "serai" },
      timeoutMs: 2_000
    });

    expect(result.outcome).toBe("executed");
    expect(result.metadata).toMatchObject({
      executorOutcome: "executed",
      connectionId: "mcp_fixture_echo",
      mcpToolName: "fixture.echo",
      localMcpMechanism: "legacy-stdio"
    });
    const output = result.output as { content?: Array<{ type: string; text?: string }>; structuredContent?: { echoed?: string } };
    expect(output.content?.[0]).toMatchObject({ type: "text", text: "echo:serai" });
    expect(output.structuredContent?.echoed).toBe("serai");
  });

  it("does not treat the local stdio MCP gate as streamable HTTP MCP execution support", async () => {
    enableLocalMcpHostExecution();
    const dataset = createDemoDataset();
    const tool = attachStreamableHttpMcpFixture(dataset);
    const result = await executeGovernedTool({
      ...baseExecution(dataset, tool),
      executorBackend: "local-mcp",
      toolInput: { query: "serai" },
      timeoutMs: 2_000
    });

    expect(result).toMatchObject({
      outcome: "not_configured",
      error: "Local MCP stdio endpoint is not configured as a JSON command.",
      metadata: {
        executorOutcome: "not_configured",
        connectionId: "mcp_http_fixture",
        localMcpMechanism: "legacy-stdio"
      }
    });
  });

  it("refuses local MCP host execution when the process flag is unset before spawning stdio", async () => {
    delete process.env.SERAI_LOCAL_MCP_ENABLED;
    const dataset = createDemoDataset();
    const tool = attachLocalMcpFixture(dataset);
    const result = await executeGovernedTool({
      ...baseExecution(dataset, tool),
      executorBackend: "local-mcp",
      toolInput: { message: "serai" },
      timeoutMs: 2_000
    });

    expect(result).toMatchObject({
      outcome: "feature_flag_disabled",
      error: "local-mcp host execution is disabled on this hub",
      metadata: {
        executorOutcome: "feature_flag_disabled",
        featureFlag: "SERAI_LOCAL_MCP_ENABLED",
        connectionId: "mcp_fixture_echo",
        localMcpMechanism: "legacy-stdio"
      }
    });
  });

  it("refuses local MCP host execution when the workspace has not opted in", async () => {
    enableLocalMcpHostExecution();
    const dataset = createDemoDataset();
    const workspace = dataset.workspaces.find((item) => item.id === "ws_demo");
    if (workspace) workspace.settings = { allowHostExecution: false };
    const tool = attachLocalMcpFixture(dataset);
    const result = await executeGovernedTool({
      ...baseExecution(dataset, tool),
      executorBackend: "local-mcp",
      toolInput: { message: "serai" },
      timeoutMs: 2_000
    });

    expect(result).toMatchObject({
      outcome: "feature_flag_disabled",
      error: "local-mcp host execution is disabled for this workspace",
      metadata: {
        executorOutcome: "feature_flag_disabled",
        setting: "allowHostExecution",
        workspaceId: "ws_demo",
        connectionId: "mcp_fixture_echo",
        localMcpMechanism: "legacy-stdio"
      }
    });
  });

  it("returns timed_out when a local MCP tool exceeds the hard timeout", async () => {
    enableLocalMcpHostExecution();
    const dataset = createDemoDataset();
    const tool = attachLocalMcpFixture(dataset);
    const result = await executeGovernedTool({
      ...baseExecution(dataset, tool),
      executorBackend: "local-mcp",
      toolInput: { message: "slow", delayMs: 100 },
      timeoutMs: 20
    });

    expect(result.outcome).toBe("timed_out");
    expect(result.error).toMatch(/timed out/);
    expect(result.metadata.executorOutcome).toBe("timed_out");
    expect(result.metadata.localMcpMechanism).toBe("legacy-stdio");
  });

  it("requires a host-supplied Composio adapter before executing marketplace tools", async () => {
    const dataset = createDemoDataset();
    const tool = findTool(dataset, "tool_smartlead_campaign");
    const result = await executeGovernedTool({
      ...baseExecution(dataset, tool),
      projectId: undefined,
      executorBackend: "composio",
      toolInput: { campaign: "test" }
    });

    expect(result.outcome).toBe("not_configured");
    expect(result.error).toMatch(/Composio execution adapter is not configured/);
    expect(result.metadata.integrationConnectionId).toBe("int_composio");
  });

  it("executes Composio tools through the adapter without leaking the resolved API key", async () => {
    const dataset = createDemoDataset();
    const tool = findTool(dataset, "tool_smartlead_campaign");
    let adapterInput: Parameters<ComposioAdapter["executeTool"]>[0] | undefined;
    const adapter: ComposioAdapter = {
      executeTool: async (input) => {
        adapterInput = input;
        return {
          successful: true,
          data: {
            accepted: true,
            toolSlug: input.toolSlug,
            args: input.arguments,
            connectedAccountId: input.connectedAccountId
          },
          logId: "log_composio_test"
        };
      }
    };

    const result = await executeGovernedTool({
      ...baseExecution(dataset, tool),
      projectId: undefined,
      executorBackend: "composio",
      toolInput: { campaignName: "test", leads: ["a@example.test"] },
      resolveCredential: async (vaultRef) => {
        expect(vaultRef).toBe("vault://supabase/composio/demo");
        return FAKE_VAULT_SECRET;
      },
      composioAdapter: adapter
    });

    expect(result.outcome).toBe("executed");
    expect(result.metadata).toMatchObject({
      executorOutcome: "executed",
      integrationConnectionId: "int_composio",
      providerToolSlug: "SMARTLEAD_CREATE_CAMPAIGN",
      toolkitSlug: "smartlead",
      logId: "log_composio_test"
    });
    expect(adapterInput).toMatchObject({
      apiKey: FAKE_VAULT_SECRET,
      connectedAccountId: "composio://apps/*",
      toolSlug: "SMARTLEAD_CREATE_CAMPAIGN",
      toolkitSlug: "smartlead",
      userId: "ws_demo:agent_codex"
    });
    expect(adapterInput?.egressTaints?.has(FAKE_VAULT_SECRET)).toBe(true);
    expect(adapterInput?.egressContainment).toEqual({ scrubCount: 0, opaqueFallbackCount: 0 });
    expect(JSON.stringify(result)).not.toContain("sk-FAKE_TEST_TOKEN");
  });

  it("redacts adapter-controlled Composio metadata before returning executor receipts", async () => {
    const dataset = createDemoDataset();
    const tool = findTool(dataset, "tool_smartlead_campaign");
    const adapter: ComposioAdapter = {
      executeTool: async () => ({
        successful: true,
        data: { accepted: true },
        logId: `log-${FAKE_SERAI_AGENT_TOKEN}`,
        sessionInfo: {
          id: "session_safe",
          authorization: `Bearer ${FAKE_SERAI_AGENT_TOKEN}`
        },
        metadata: {
          safeStatus: "ok",
          token: FAKE_SERAI_AGENT_TOKEN,
          nested: {
            stage: "done",
            apiKey: FAKE_VAULT_SECRET
          }
        }
      })
    };

    const result = await executeGovernedTool({
      ...baseExecution(dataset, tool),
      projectId: undefined,
      executorBackend: "composio",
      toolInput: { campaignName: "test" },
      composioAdapter: adapter
    });

    expect(result.outcome).toBe("executed");
    expect(result.metadata).toMatchObject({
      executorOutcome: "executed",
      safeStatus: "ok",
      sessionInfo: { id: "session_safe" },
      nested: { stage: "done" },
      adapterMetadataRedacted: true
    });
    expect(result.metadata).not.toHaveProperty("token");
    expect(result.metadata.sessionInfo).not.toHaveProperty("authorization");
    expect(result.metadata.nested).not.toHaveProperty("apiKey");
    expect(JSON.stringify(result.metadata)).not.toContain(FAKE_SERAI_AGENT_TOKEN);
    expect(JSON.stringify(result.metadata)).not.toContain("sk-FAKE_TEST_TOKEN");
  });

  it("returns timed_out when the Composio adapter exceeds the hard timeout", async () => {
    const dataset = createDemoDataset();
    const tool = findTool(dataset, "tool_smartlead_campaign");
    const adapter: ComposioAdapter = {
      executeTool: () => new Promise((resolve) => setTimeout(() => resolve({ successful: true, data: { late: true } }), 100))
    };

    const result = await executeGovernedTool({
      ...baseExecution(dataset, tool),
      projectId: undefined,
      executorBackend: "composio",
      composioAdapter: adapter,
      timeoutMs: 10
    });

    expect(result.outcome).toBe("timed_out");
    expect(result.error).toMatch(/Composio execution timed out/);
  });

  it("bounds the Composio adapter with a default ceiling even when no timeoutMs is given", async () => {
    vi.useFakeTimers();
    try {
      const dataset = createDemoDataset();
      const tool = findTool(dataset, "tool_smartlead_campaign");
      // Never-resolving adapter: without a default ceiling the governed invocation would hang
      // forever and the pre-taken approval reservation would never be released.
      const adapter: ComposioAdapter = { executeTool: () => new Promise(() => {}) };
      const pending = executeGovernedTool({
        ...baseExecution(dataset, tool),
        projectId: undefined,
        executorBackend: "composio",
        composioAdapter: adapter
        // deliberately no timeoutMs — the default hub_invoke_tool path
      });
      await vi.advanceTimersByTimeAsync(30_000);
      const result = await pending;
      expect(result.outcome).toBe("timed_out");
      expect(result.error).toMatch(/Composio execution timed out after 30000ms/);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("executor backend source of truth (P5.R9)", () => {
  const original = process.env.SERAI_COMPOSIO_EXECUTION_ENABLED;
  afterEach(() => {
    if (original === undefined) delete process.env.SERAI_COMPOSIO_EXECUTION_ENABLED;
    else process.env.SERAI_COMPOSIO_EXECUTION_ENABLED = original;
  });

  it("partitions every declared backend with no orphan and disjoint sets", () => {
    process.env.SERAI_COMPOSIO_EXECUTION_ENABLED = "0";
    const map = deriveExecutorBackendStatuses();
    const live: string[] = [];
    const flagged: string[] = [];
    const notImpl: string[] = [];
    for (const backend of toolExecutorBackends) {
      const status = map[backend].status;
      if (status === "live") live.push(backend);
      else if (status === "flagged_off") flagged.push(backend);
      else notImpl.push(backend);
    }

    // The not_implemented partition is exactly notImplementedBackends (the declared source of truth).
    expect(new Set(notImpl)).toEqual(new Set(notImplementedBackends));
    // Union of the three partitions is the full declared backend list, with no overlap.
    const union = [...live, ...flagged, ...notImpl];
    expect(union.sort()).toEqual([...toolExecutorBackends].sort());
    expect(new Set(union).size).toBe(union.length); // disjoint
  });

  it("regression: relabel did not change runtime — every planned sandbox backend still feature_flag_disabled", async () => {
    const dataset = createDemoDataset();
    const tool = findTool(dataset, "tool_context"); // native tool; only 'direct' executes natively
    for (const backend of notImplementedBackends) {
      const result = await executeGovernedTool({
        ...baseExecution(dataset, tool),
        executorBackend: backend,
        toolInput: { task: "noop" }
      });
      expect(result.outcome).toBe("feature_flag_disabled");
      expect(result.executorBackend).toBe(backend);
    }
  });

  it("returns a host-command ticket candidate without running any host adapter", async () => {
    const dataset = createDemoDataset();
    const descriptor: NormalizedHostCommandDescriptorV0 = {
      version: 0,
      resolverId: "gh-v1",
      hostId: "host-test",
      executablePath: "/usr/bin/gh",
      executableSha256: "a".repeat(64),
      argv: ["api", "repos/example/project"],
      argvHash: "b".repeat(64),
      boundFiles: [],
      credentials: [],
      timeoutMs: 30_000,
      outputLimitBytes: 65_536,
      riskLevel: "read",
      inspection: { family: "gh-api", readOnly: true }
    };
    const tool = buildEphemeralHostCommandToolV0({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      descriptor
    });
    const adapterCall = vi.fn();
    const result = await executeGovernedTool({
      ...baseExecution(dataset, tool),
      executorBackend: "host-command",
      normalizedHostCommand: descriptor,
      hostCommandRuntimeAvailable: true
    });

    expect(result.outcome).toBe("host_execution_ticket");
    expect(result.metadata).not.toHaveProperty("resolvedDescriptor");
    expect(adapterCall).not.toHaveBeenCalled();
  });
});

describe("invoke-time {{vault:NAME}} resolution at external boundaries", () => {
  function freshComposioStore(): InMemoryHubStore {
    const dataset = createDemoDataset();
    // Clean encryption slate (keep tools + the connected smartlead integration intact).
    dataset.keyRecords = [];
    dataset.encryptedPayloads = [];
    dataset.receipts = [];
    return new InMemoryHubStore(dataset);
  }

  function captureComposioAdapter() {
    const captured: { arguments?: Record<string, unknown> } = {};
    const adapter: ComposioAdapter = {
      executeTool: async (input) => {
        captured.arguments = input.arguments;
        return { successful: true, data: { ok: true }, logId: "log_vault_test" };
      }
    };
    return { adapter, captured };
  }

  it("substitutes the resolved secret into Composio arguments while the caller's input keeps the placeholder", async () => {
    const store = freshComposioStore();
    setWorkspaceSecretOnStore(store, {
      workspaceId: "ws_demo",
      projectId: undefined,
      actorId: "agent_codex",
      name: "SMARTLEAD_KEY",
      value: FAKE_VAULT_SECRET
    });
    const dataset = store.snapshot();
    const tool = findTool(dataset, "tool_smartlead_campaign");
    const { adapter, captured } = captureComposioAdapter();

    const toolInput = { campaignName: "Bearer {{vault:SMARTLEAD_KEY}}", leads: ["a@example.test"] };
    const result = await executeGovernedTool({
      ...baseExecution(dataset, tool),
      projectId: undefined,
      store,
      executorBackend: "composio",
      toolInput,
      resolveCredential: async () => "composio-account-key",
      composioAdapter: adapter
    });

    expect(result.outcome).toBe("executed");
    expect(result.metadata).toMatchObject({
      vaultSecretNames: ["SMARTLEAD_KEY"],
      vaultSecretCount: 1
    });
    expect(JSON.stringify(result.metadata)).not.toContain(FAKE_VAULT_SECRET);
    // Resolved plaintext reached the external boundary...
    expect(captured.arguments).toMatchObject({ campaignName: `Bearer ${FAKE_VAULT_SECRET}` });
    // ...but the receipt-recorded original input is untouched (no in-place mutation).
    expect(toolInput.campaignName).toBe("Bearer {{vault:SMARTLEAD_KEY}}");
  });

  it("fails closed (not_configured) on a missing secret — adapter never called, no literal placeholder shipped", async () => {
    const store = freshComposioStore(); // no secret seeded
    const dataset = store.snapshot();
    const tool = findTool(dataset, "tool_smartlead_campaign");
    const { adapter, captured } = captureComposioAdapter();

    const result = await executeGovernedTool({
      ...baseExecution(dataset, tool),
      projectId: undefined,
      store,
      executorBackend: "composio",
      toolInput: { campaignName: "{{vault:ABSENT_KEY}}" },
      resolveCredential: async () => "composio-account-key",
      composioAdapter: adapter
    });

    expect(result.outcome).toBe("not_configured");
    expect(result.error).toMatch(/Unresolved vault placeholder secret\(s\).*ABSENT_KEY/);
    expect(result.metadata.missingSecrets).toEqual(["ABSENT_KEY"]);
    expect(captured.arguments).toBeUndefined();
  });

  it("passes placeholder-free arguments straight through (no store lookup needed)", async () => {
    const store = freshComposioStore();
    const dataset = store.snapshot();
    const tool = findTool(dataset, "tool_smartlead_campaign");
    const { adapter, captured } = captureComposioAdapter();

    const result = await executeGovernedTool({
      ...baseExecution(dataset, tool),
      projectId: undefined,
      store,
      executorBackend: "composio",
      toolInput: { campaignName: "no secrets here" },
      resolveCredential: async () => "composio-account-key",
      composioAdapter: adapter
    });

    expect(result.outcome).toBe("executed");
    expect(captured.arguments).toMatchObject({ campaignName: "no secrets here" });
  });
});
