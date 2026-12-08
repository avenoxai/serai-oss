import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import { expect, it, vi } from "vitest";

it("scrubs provider schema values in actual tools/list while retaining valid schema grammar", async () => {
  const fixture = mkdtempSync(join(tmpdir(), "serai-proxy-schema-"));
  mkdirSync(join(fixture, ".git"));
  mkdirSync(join(fixture, ".serai"));
  writeFileSync(join(fixture, ".serai/config.json"), JSON.stringify({ workspace: "ws_demo", project: "proj_serai", schemaVersion: 1 }));
  for (const [key, value] of Object.entries({ HOME: fixture, SERAI_REPO_ROOT: fixture, SERAI_MCP_NO_AUTOSTART: "1", SERAI_RUNTIME_MODE: "demo", SERAI_AUTH_MODE: "demo" })) vi.stubEnv(key, value);
  const context = await import("../src/server-context.js");
  await import("../src/index.js");
  const sentinel = ["sk", "FAKE_TEST_TOKEN_proxy_schema_xxxxxxxxxxxxxxxxxxxxx"].join("-");
  const inputSchema = {
    type: "object", properties: {
      hubToken: { type: "string", description: `provider ${sentinel}`, default: sentinel, examples: [sentinel], enum: [sentinel], const: sentinel },
      nested: { type: "object", properties: { apiToken: { type: "string" } } }
    }, required: ["hubToken"], additionalProperties: false, "x-provider-secret": sentinel
  };
  context.getRuntimeStore().snapshot().tools.push({
    id: randomUUID(), workspaceId: "ws_demo", projectId: "proj_serai", scope: "project",
    provider: "native", namespace: "fixture", name: "fixture.secret_schema",
    description: "Synthetic provider schema", riskLevel: "read", requiresApproval: false,
    status: "active", inputSchema
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "schema-test", version: "1" });
  try {
    await context.server.connect(serverTransport);
    await client.connect(clientTransport);
    const response = await client.callTool({ name: "hub_call", arguments: { tool: "hub_load_tools", input: {
      workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", domain: "proxies"
    } } });
    expect(JSON.stringify(response)).not.toContain(sentinel);
    const listed = (await client.listTools()).tools.find((tool) => tool.name === "hub_fixture_secret_schema");
    expect(listed).toBeDefined();
    expect(JSON.stringify(listed)).not.toContain(sentinel);
    const schema = listed!.inputSchema;
    expect(schema.properties?.hubToken).toMatchObject({ type: "string", default: "[redacted]", examples: ["[redacted]"], enum: ["[redacted]"], const: "[redacted]" });
    expect(schema.properties?.nested).toEqual({ type: "object", properties: { apiToken: { type: "string" } } });
    expect(schema.required).toEqual(["hubToken"]);
    expect(new AjvJsonSchemaValidator().getValidator(schema)({ hubToken: "[redacted]" }).valid).toBe(true);
    expect(inputSchema.properties.hubToken.const).toBe(sentinel);
  } finally {
    await client.close();
    await context.server.close();
    vi.unstubAllEnvs();
    rmSync(fixture, { recursive: true, force: true });
  }
});
