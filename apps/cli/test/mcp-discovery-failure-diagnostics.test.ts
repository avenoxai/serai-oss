import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createDemoDataset,
  InMemoryHubStore,
  registerMcpConnectionAdapter,
  resolveMcpPassthroughToolOnStore,
  sha256,
  syncMcpConnectionToolsOnStore,
  type McpConnection
} from "@serai/core";
import { createMcpClientAdapter } from "../src/mcp-client-adapter.js";

const scope = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" };
const secret = ["sk", "FAKE_TEST_TOKEN_diagnostics"].join("-");

function fixture(error: unknown) {
  const dataset = createDemoDataset();
  const connection: McpConnection = {
    ...scope, id: "mcp_diagnostics", name: "diagnostics", scope: "project", ownerId: "user_avenox",
    transport: "http", endpoint: "https://mcp.example.test", credentialRef: "vault://diagnostics/token",
    enabled: true, createdAt: "2026-10-17T00:00:00.000Z"
  };
  dataset.mcpConnections = [connection];
  const store = new InMemoryHubStore(dataset);
  const close = vi.fn(() => { throw error; });
  // Public host SDK-session seam: a synchronous cleanup failure escapes the adapter's
  // operation catch through finally, so core must still preserve its failed receipt.
  const openClient = vi.fn(async () => ({
    listTools: async () => ({ tools: [{ name: "echo", inputSchema: { type: "object" } }] }),
    callTool: async () => ({}), close
  }));
  const adapter = createMcpClientAdapter({ openClient });
  return { store, connection, adapter, openClient, close, resolveCredential: async () => secret };
}

afterEach(() => registerMcpConnectionAdapter(undefined));

const failures: [string, () => unknown, string][] = [
  ["null-prototype thrown value", () => Object.create(null), "[unprintable error]"],
  ["throwing message getter", () => Object.defineProperty(new Error(), "message", {
    get() { throw new Error("message accessor failed"); }
  }), "[unprintable error]"],
  ["non-string Error.message", () => Object.defineProperty(new Error(), "message", { value: null }), "[unprintable error]"],
  ["ordinary error containing resolved credential", () => new Error(`cleanup ${secret} ${secret}`), "cleanup [REDACTED] [REDACTED]"],
  ["string rejection containing resolved credential", () => `cleanup ${secret}`, "cleanup [REDACTED]"]
];

describe("MCP discovery diagnostics after host session cleanup fails", () => {
  it.each(failures)("records a failed sync for %s", async (_label, makeError, reason) => {
    const f = fixture(makeError());
    const beforeTools = f.store.snapshot().tools;
    const result = await syncMcpConnectionToolsOnStore(f.store, {
      ...scope, ...f, connectionId: f.connection.id, importTools: true
    });
    expect(result).toMatchObject({ decision: "failed", reason, imported: false, discoveredTools: [],
      upsertedTools: [], disabledTools: [], receipt: { status: "failed", toolName: "hub_mcp_tools" } });
    expect(result.receipt.outputHash).toBe(sha256({ reason, drift: undefined }));
    expect(f.store.snapshot().receipts.filter((receipt) => receipt.id === result.receipt.id)).toHaveLength(1);
    expect(f.store.snapshot().tools).toEqual(beforeTools);
    expect(JSON.stringify(result)).not.toContain(secret);
    expect(f.openClient).toHaveBeenCalledWith(f.connection, secret);
    expect(f.close).toHaveBeenCalledOnce();
  });

  it.each(failures)("keeps schema-verification context for %s", async (_label, makeError, reason) => {
    const error = makeError();
    const f = fixture(error);
    await expect(resolveMcpPassthroughToolOnStore(f.store, {
      ...scope, ...f, connectionRef: f.connection.id, providerToolName: "echo"
    })).rejects.toMatchObject({ message: `Unable to verify MCP schema for diagnostics/echo: ${reason}`, cause: error });
    expect(f.openClient).toHaveBeenCalledWith(f.connection, secret);
    expect(f.close).toHaveBeenCalledOnce();
  });
});
