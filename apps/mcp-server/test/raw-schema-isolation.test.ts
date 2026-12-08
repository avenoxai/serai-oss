import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  registerMcpConnectionAdapter,
  syncMcpConnectionToolsOnStore,
  type McpDiscoveredTool
} from "@serai/core";
import { afterEach, expect, it, vi } from "vitest";

afterEach(() => {
  registerMcpConnectionAdapter(undefined);
  vi.unstubAllEnvs();
});

it("isolates shared provider schema ids across imported proxy tools and refreshed contracts", async () => {
  const fixture = mkdtempSync(join(tmpdir(), "serai-schema-isolation-"));
  mkdirSync(join(fixture, ".git"));
  mkdirSync(join(fixture, ".serai"));
  writeFileSync(join(fixture, ".serai/config.json"), JSON.stringify({
    workspace: "ws_demo", project: "proj_serai", schemaVersion: 1
  }));
  vi.stubEnv("SERAI_REPO_ROOT", fixture);
  vi.stubEnv("SERAI_MCP_NO_AUTOSTART", "1");
  vi.stubEnv("SERAI_RUNTIME_MODE", "demo");
  vi.stubEnv("SERAI_AUTH_MODE", "demo");
  const context = await import("../src/server-context.js");
  await import("../src/index.js");
  const scope = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" };
  const schema = (field: string, type: string) => ({
    $id: "https://schemas.example.test/provider-input.json",
    type: "object",
    definitions: { value: { type } },
    properties: { [field]: { $ref: "#/definitions/value" } },
    required: [field],
    additionalProperties: false
  });
  let tools: McpDiscoveredTool[] = [
    { name: "alpha", inputSchema: schema("query", "string") },
    { name: "beta", inputSchema: schema("count", "integer") }
  ];
  const callTool = vi.fn(async ({ arguments: args }: { arguments: Record<string, unknown> }) => ({
    content: [{ type: "text", text: JSON.stringify(args) }]
  }));
  const adapter = { listTools: async () => ({ tools }), callTool };
  const store = context.getRuntimeStore();
  const registered = store.registerMcpConnection({
    dataset: store.snapshot(), ...scope, name: "Schema fixture", transport: "http",
    endpoint: "https://mcp.example.test/mcp"
  });
  if (!registered.resource) throw new Error(registered.reason);
  const connection = registered.resource;
  const sync = () => syncMcpConnectionToolsOnStore(store, {
    ...scope, connectionId: connection.id, adapter, importTools: true, riskLevel: "read"
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "raw-schema-isolation-test", version: "1" });
  try {
    expect((await sync()).decision).toBe("executed");
    registerMcpConnectionAdapter(adapter);
    await context.server.connect(serverTransport);
    await client.connect(clientTransport);
    const load = () => client.callTool({ name: "hub_load_tools", arguments: { ...scope, domain: "proxies" } });
    expect((await load()).isError ?? false).toBe(false);
    const specs = (await client.listTools()).tools;
    const alpha = specs.find((tool) => tool.name.endsWith("_alpha"));
    const beta = specs.find((tool) => tool.name.endsWith("_beta"));
    expect(alpha?.inputSchema).toEqual(tools[0]!.inputSchema);
    expect(beta?.inputSchema).toEqual(tools[1]!.inputSchema);
    if (!alpha || !beta) throw new Error("Missing imported proxy tools");
    for (const dispatched of [false, true]) {
      const call = (name: string, input: Record<string, unknown>) => client.callTool(dispatched
        ? { name: "hub_call", arguments: { tool: name, input } }
        : { name, arguments: input });
      for (const [name, input] of [[alpha.name, { query: dispatched ? "dispatched" : "direct" }], [beta.name, { count: dispatched ? 3 : 2 }]] as const) {
        const before = callTool.mock.calls.length;
        expect((await call(name, input)).isError ?? false).toBe(false);
        expect(callTool).toHaveBeenCalledTimes(before + 1);
        expect(callTool.mock.lastCall?.[0].arguments).toEqual(input);
      }
      for (const [name, invalid] of [
        [alpha.name, [{}, { query: 2 }, { query: "hello", count: 2 }]],
        [beta.name, [{}, { count: "2" }, { count: 2.5 }, { count: 2, query: "hello" }, { query: "hello" }]]
      ] as const) {
        const before = callTool.mock.calls.length;
        for (const input of invalid) expect((await call(name, input)).isError).toBe(true);
        expect(callTool).toHaveBeenCalledTimes(before);
      }
    }
    // Discovery can replace a tool's schema while the upstream $id stays constant.
    tools = [{ name: "alpha", inputSchema: schema("limit", "integer") }, tools[1]!];
    expect((await sync()).decision).toBe("executed");
    expect((await load()).isError ?? false).toBe(false);
    expect((await client.listTools()).tools.find((tool) => tool.name === alpha.name)?.inputSchema)
      .toEqual(tools[0]!.inputSchema);
    for (const dispatched of [false, true]) {
      const call = (input: Record<string, unknown>) => client.callTool(dispatched
        ? { name: "hub_call", arguments: { tool: alpha.name, input } }
        : { name: alpha.name, arguments: input });
      const before = callTool.mock.calls.length;
      for (const input of [{ query: "old" }, {}, { limit: "3" }, { limit: 3, query: "old" }]) {
        expect((await call(input)).isError).toBe(true);
      }
      expect(callTool).toHaveBeenCalledTimes(before);
      // Repeated use of the same schema object must keep its compiled contract stable.
      for (let repeat = 0; repeat < 2; repeat += 1) {
        const input = { limit: 3 + repeat + (dispatched ? 2 : 0) };
        expect((await call(input)).isError ?? false).toBe(false);
        expect(callTool.mock.lastCall?.[0].arguments).toEqual(input);
      }
      expect(callTool).toHaveBeenCalledTimes(before + 2);
    }
  } finally {
    await client.close();
    await context.server.close();
    rmSync(fixture, { recursive: true, force: true });
  }
});
