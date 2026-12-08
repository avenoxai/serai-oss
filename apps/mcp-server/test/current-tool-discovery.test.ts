import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createDemoDataset, type ComposioExecuteToolInput, type ToolCatalogEntry } from "@serai/core";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { availableTransportCapability, createTransportCapabilitySet } from "../src/tool-loader.js";

const scope = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" };
type Context = typeof import("../src/server-context.js");

describe("current callable discovery over the actual MCP wrappers", () => {
  let root: string;
  let context: Context;
  let domains: typeof import("../src/domain-modules.js");
  let client: Client;
  const execute = vi.fn(async (_request: ComposioExecuteToolInput) => ({ successful: true, data: { value: "provider result" } }));

  async function call(name: string, args: Record<string, unknown>) {
    const response = await client.callTool({ name, arguments: args });
    const content = response.content as Array<{ type: string; text?: string }>;
    return { response, payload: JSON.parse(content.find((item) => item.type === "text")!.text!) };
  }

  function addProxy(name = "fixture.echo"): ToolCatalogEntry {
    const tool: ToolCatalogEntry = {
      id: `tool_${name}`, ...scope, scope: "project", name, namespace: "fixture",
      description: "Echo one value.", provider: "composio", executorBackend: "composio",
      integrationConnectionId: "int_composio", providerToolSlug: "FIXTURE_ECHO",
      riskLevel: "read", requiresApproval: false, status: "active",
      inputSchema: { type: "object", properties: { value: { type: "string", minLength: 1 } }, required: ["value"], additionalProperties: false }
    };
    context.getRuntimeStore().snapshot().tools.push(tool);
    return tool;
  }

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), "serai-current-discovery-"));
    mkdirSync(join(root, ".git"));
    mkdirSync(join(root, ".serai"));
    writeFileSync(join(root, ".serai/config.json"), JSON.stringify({ workspace: scope.workspaceId, project: scope.projectId, schemaVersion: 1 }));
    for (const [key, value] of Object.entries({ HOME: root, SERAI_REPO_ROOT: root, SERAI_MCP_NO_AUTOSTART: "1", SERAI_MCP_ADVERTISE_FULL_CATALOG: "", SERAI_RUNTIME_MODE: "demo", SERAI_AUTH_MODE: "demo" })) vi.stubEnv(key, value);
    await import("../src/index.js");
    context = await import("../src/server-context.js");
    domains = await import("../src/domain-modules.js");
    context.configureStdioTransportCapabilities(createTransportCapabilitySet({
      transport: "stdio",
      composioAdapter: availableTransportCapability({ executeTool: execute }),
      credentialResolver: availableTransportCapability(async () => "fixture-account")
    }));
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: "current-discovery", version: "1" });
    await context.server.connect(serverTransport);
    await client.connect(clientTransport);
  });

  beforeEach(() => {
    Object.assign(context.getRuntimeStore().snapshot(), createDemoDataset());
    const connection = context.getRuntimeStore().snapshot().integrations.find((row) => row.id === "int_composio")!;
    connection.status = "connected";
    connection.providerConnectionId = "fixture-connected-account";
    execute.mockClear();
  });

  afterAll(async () => {
    await client?.close();
    await context?.server.close();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  it("keeps the twelve-tool startup and imports only the exact requested schema domain", async () => {
    expect((await client.listTools()).tools).toHaveLength(12);
    expect(domains.loadedDomainModules()).toEqual([...domains.BOOTSTRAP_DOMAINS]);
    const before = context.toolLoader.loadedNames();
    const { payload } = await call("hub_get_tool_schema", { name: "hub_war_room_snapshot" });
    expect(new Set(domains.loadedDomainModules())).toEqual(new Set([...domains.BOOTSTRAP_DOMAINS, "war-room"]));
    expect(context.toolLoader.loadedNames()).toEqual(before);
    expect(payload).toMatchObject({
      identity: "hub:hub_war_room_snapshot", active: false,
      exposure: { advertised: false, callableVia: "hub_call", permissionCheck: "not_evaluated" }
    });
    expect(payload.schemaRevision).toMatch(/^[a-f0-9]{64}$/);
    const { payload: loaded } = await call("hub_load_tools", { domain: "war-room", detail: "full", toolNames: [payload.name] });
    expect(loaded.tools[0].inputSchema).toEqual(payload.inputSchema);
    expect(loaded.tools[0].schemaRevision).toBe(payload.schemaRevision);
    expect(loaded.tools[0].exposure.advertised).toBe(true);
  });

  it("pays no static-domain imports for catalog-only search and matches tokenless published schemas", async () => {
    const before = domains.loadedDomainModules();
    await call("hub_find_tools", { ...scope, query: "github", scope: "catalog" });
    expect(domains.loadedDomainModules()).toEqual(before);
    const { payload } = await call("hub_get_tool_schema", { name: "hub_get_context_frame" });
    const listed = (await client.listTools()).tools.find((tool) => tool.name === payload.name)!;
    expect(listed).not.toHaveProperty("_meta.serai");
    expect(payload.schemaRevision).toMatch(/^[a-f0-9]{64}$/);
    expect(payload.identity).toBe("hub:hub_get_context_frame");
    expect(payload.inputSchema).toEqual(listed.inputSchema);
    expect(payload.inputSchema.properties.workspaceId).toBeDefined();
    expect(payload.inputSchema.properties.actorId).toBeDefined();
  });

  it("pages complete owned schemas and refuses cursors from a different selection", async () => {
    const { payload: first } = await call("hub_load_tools", { domain: "workflows", detail: "full", limit: 2 });
    expect(first.tools).toHaveLength(2);
    expect(first.total).toBeGreaterThan(2);
    const names = first.tools.map((tool: { name: string }) => tool.name);
    let cursor = first.nextCursor;
    while (cursor) {
      const { payload } = await call("hub_load_tools", { domain: "workflows", detail: "full", limit: 2, cursor });
      expect(payload.tools.length).toBeLessThanOrEqual(2);
      expect(payload.loaded).toEqual([]);
      for (const tool of payload.tools) {
        names.push(tool.name);
        expect(tool.inputSchema).toEqual(context.getPublishedToolDefinition(tool.name)!.inputSchema);
      }
      cursor = payload.nextCursor;
    }
    expect(names).toEqual(context.toolLoader.domainNames("workflows"));
    const { payload: stale } = await call("hub_load_tools", { domain: "workflows", toolNames: [names[0]], cursor: first.nextCursor });
    expect(stale).toMatchObject({ code: "TOOL_SCHEMA_STALE", restartRequired: false, retryable: false });
    expect(stale).not.toHaveProperty("tools");
    expect(stale.message).toBe("The tool page cursor is invalid or its catalog changed. Reload the first page without a cursor.");
    expect(stale.failure.message).toBe(stale.message);
  });

  it("captures immutable schemas, refuses current catalog drift, and rejects old revision after explicit reload", async () => {
    const tool = addProxy();
    await call("hub_load_tools", { ...scope, domain: "proxies" });
    const { payload: original } = await call("hub_get_tool_schema", { ...scope, name: "hub_fixture_echo" });
    expect(original).toMatchObject({ kind: "proxy", identity: `catalog:${tool.id}`, active: true });
    const schema = tool.inputSchema as { properties: { value: { minLength: number } } };
    schema.properties.value.minLength = 3;
    const listed = (await client.listTools()).tools.find((row) => row.name === "hub_fixture_echo")!;
    expect((listed.inputSchema.properties!.value as { minLength: number }).minLength).toBe(1);
    const receipts = context.getRuntimeStore().snapshot().receipts.length;
    const { payload: stale } = await call("hub_fixture_echo", { value: "good" });
    expect(stale).toMatchObject({ code: "TOOL_SCHEMA_STALE", restartRequired: false, retryable: false });
    expect(stale.message).toBe("The tool contract changed. Inspect its current schema before retrying.");
    expect(stale.failure.message).toBe(stale.message);
    expect(execute).not.toHaveBeenCalled();
    expect(context.getRuntimeStore().snapshot().receipts).toHaveLength(receipts);
    const { payload: current } = await call("hub_get_tool_schema", { ...scope, name: "hub_fixture_echo" });
    expect(current).toMatchObject({ reloadRequired: true, active: false });
    expect(current.inputSchema.properties.value.minLength).toBe(3);
    expect(current).not.toHaveProperty("invokeWith");
    await call("hub_load_tools", { ...scope, domain: "proxies" });
    const { payload: oldCall } = await call("hub_call", { tool: "hub_fixture_echo", input: { value: "good" }, expectedSchemaRevision: original.schemaRevision });
    expect(oldCall.code).toBe("TOOL_SCHEMA_STALE");
    expect(execute).not.toHaveBeenCalled();
    const { payload: fresh } = await call("hub_get_tool_schema", { ...scope, name: "hub_fixture_echo" });
    expect(fresh.schemaRevision).not.toBe(original.schemaRevision);
    const { payload: successful } = await call("hub_call", { ...fresh.invokeWith.arguments, input: { value: "good" } });
    expect(successful).toMatchObject({ value: "provider result" });
    expect(execute).toHaveBeenCalledOnce();
  });

  it("emits one changed-batch notification, none for no-op reload, and removes disabled tools without calling providers", async () => {
    const first = addProxy();
    addProxy("fixture.second");
    await call("hub_load_tools", { ...scope, domain: "proxies" });
    const retainedEntry = context.toolLoader.getEntry("hub_fixture_echo");
    const notify = vi.spyOn(context.server, "sendToolListChanged");
    try {
      const { payload: noChange } = await call("hub_load_tools", { ...scope, domain: "proxies" });
      expect(noChange.loaded).toEqual([]);
      expect(context.toolLoader.getEntry("hub_fixture_echo")).toBe(retainedEntry);
      expect(notify).not.toHaveBeenCalled();
      first.status = "disabled";
      const { payload } = await call("hub_fixture_echo", { value: "good" });
      expect(payload.code).toBe("TOOL_NOT_ACTIVE");
      expect(payload.message).toBe("This proxy is no longer available in the current scope. Reload the proxies domain.");
      expect(payload.failure.message).toBe(payload.message);
      expect(payload.failure.recovery).toMatch(/hub_load_tools.*proxies/);
      expect(payload.failure.recovery).not.toContain("domainHint");
      expect(execute).not.toHaveBeenCalled();
      const { payload: missing } = await call("hub_get_tool_schema", { ...scope, name: "hub_fixture_echo" });
      expect(missing).not.toHaveProperty("inputSchema");
      const { payload: reloaded } = await call("hub_load_tools", { ...scope, domain: "proxies" });
      expect(notify).toHaveBeenCalledTimes(1);
      expect(reloaded.removed).toContain("hub_fixture_echo");
      expect((await client.listTools()).tools.some((tool) => tool.name === "hub_fixture_echo")).toBe(false);
    } finally {
      notify.mockRestore();
    }
  });

  it("binds cached direct-call revisions to catalog identity even when a replacement has the same shape", async () => {
    const tool = addProxy();
    await call("hub_load_tools", { ...scope, domain: "proxies" });
    const { payload: original } = await call("hub_get_tool_schema", { ...scope, name: "hub_fixture_echo" });
    const { payload: search } = await call("hub_find_tools", { ...scope, query: "hub_fixture_echo", includeSchema: true });
    expect(search.hits[0]).toMatchObject({ name: "hub_fixture_echo", identity: original.identity, schemaRevision: original.schemaRevision });
    tool.id = "tool_replacement_same_shape";
    await call("hub_load_tools", { ...scope, domain: "proxies" });
    const { payload: current } = await call("hub_get_tool_schema", { ...scope, name: "hub_fixture_echo" });
    expect(current.inputSchema).toEqual(original.inputSchema);
    expect(current.schemaRevision).not.toBe(original.schemaRevision);
    const direct = await client.callTool({
      name: "hub_fixture_echo", arguments: { value: "good" },
      _meta: { serai: { schemaRevision: original.schemaRevision } }
    });
    expect(direct.structuredContent).toMatchObject({ code: "TOOL_SCHEMA_STALE" });
    for (const echo of [null, "bad", [], { schemaRevision: 42 }, { schemaRevision: "" }, { schemaRevision: "z".repeat(64) }]) {
      const invalid = await client.callTool({ name: "hub_fixture_echo", arguments: { value: "good" }, _meta: { serai: echo } });
      expect(invalid.structuredContent).toMatchObject({ code: "INVALID_TOOL_INPUT" });
    }
    expect(execute).not.toHaveBeenCalled();
    const successful = await client.callTool({
      name: "hub_fixture_echo", arguments: { value: "good" },
      _meta: { serai: { schemaRevision: current.schemaRevision } }
    });
    expect(successful.isError).not.toBe(true);
    expect(execute).toHaveBeenCalledOnce();
  });

  it("binds a proxy to the same catalog row the router resolves when a global row shares its name", async () => {
    const project = addProxy();
    const global: ToolCatalogEntry = {
      ...project, id: "tool_fixture.echo_global", scope: "global", projectId: undefined,
      inputSchema: { type: "object", properties: { other: { type: "number" } }, additionalProperties: false }
    };
    context.getRuntimeStore().snapshot().tools.push(global);
    await call("hub_load_tools", { ...scope, domain: "proxies" });
    const { payload: schema } = await call("hub_get_tool_schema", { ...scope, name: "hub_fixture_echo" });
    expect(schema).toMatchObject({ kind: "proxy", identity: `catalog:${project.id}`, active: true });
    const { payload } = await call("hub_fixture_echo", { value: "good" });
    expect(payload).toMatchObject({ value: "provider result" });
    expect(execute).toHaveBeenCalledOnce();
  });

  it("discovers proxies under their actual captured agent surface", async () => {
    const tool = addProxy();
    tool.allowedSurfaces = ["codex"];
    await call("hub_session_start", { ...scope, surface: "codex", memoryMode: "wiki", sessionId: "proxy-surface-session" });
    const { payload: schema } = await call("hub_get_tool_schema", { ...scope, name: "hub_fixture_echo" });
    expect(schema).toMatchObject({ kind: "proxy", active: true, identity: `catalog:${tool.id}` });
    const { payload: search } = await call("hub_find_tools", { ...scope, query: "hub_fixture_echo" });
    expect(search.hits[0]).toMatchObject({ name: "hub_fixture_echo", identity: schema.identity, exposure: { callableVia: "hub_call" } });
  });

  it("keeps every advertised duplicate-name alias usable with reversed lexical row IDs", async () => {
    const project = addProxy();
    project.id = "z-project";
    project.description = "First visible project contract.";
    project.providerToolSlug = "PROJECT_ECHO";
    context.getRuntimeStore().snapshot().tools.push({
      ...project, id: "a-global", scope: "global", projectId: undefined,
      description: "Shadowed global contract.", providerToolSlug: "GLOBAL_ECHO",
      inputSchema: { type: "object", properties: { other: { type: "number" } }, required: ["other"], additionalProperties: false }
    });
    await call("hub_load_tools", { ...scope, domain: "proxies" });
    const aliases = (await client.listTools()).tools.filter(tool => tool.name.startsWith("hub_fixture_echo"));
    for (const alias of aliases) {
      const { payload: schema } = await call("hub_get_tool_schema", { ...scope, name: alias.name });
      expect.soft(schema).toMatchObject({ identity: "catalog:z-project", active: true });
      expect.soft(alias.inputSchema).toEqual(project.inputSchema);
      expect.soft(alias.description).toContain(project.description);
      for (const viaHubCall of [false, true]) {
        const input = { value: `${alias.name}-${viaHubCall ? "wrapper" : "direct"}` };
        const { payload, response } = await call(viaHubCall ? "hub_call" : alias.name,
          viaHubCall ? { tool: alias.name, input, expectedSchemaRevision: schema.schemaRevision } : input);
        expect.soft(response.isError).not.toBe(true);
        expect.soft(payload).toMatchObject({ value: "provider result" });
      }
    }
    expect(aliases).toHaveLength(1);
    expect(execute).toHaveBeenCalledTimes(2);
    expect(execute.mock.calls.every(([request]) => request.toolSlug === "PROJECT_ECHO")).toBe(true);
  });

  it("retains the whole prior manifest when a replacement schema is unsupported", async () => {
    addProxy();
    await call("hub_load_tools", { ...scope, domain: "proxies" });
    const before = await client.listTools();
    const invalid = addProxy("fixture.invalid");
    invalid.inputSchema = { type: "object", properties: { bad: { type: "not-a-json-schema-type" } } };
    const notify = vi.spyOn(context.server, "sendToolListChanged");
    try {
      const { payload, response } = await call("hub_load_tools", { ...scope, domain: "proxies" });
      expect(response.isError).toBe(true);
      expect(payload.code).toBe("UNSUPPORTED_TOOL_INPUT_SCHEMA");
      expect(await client.listTools()).toEqual(before);
      expect(notify).not.toHaveBeenCalled();
    } finally {
      notify.mockRestore();
    }
  });

  it.each(["disabled", "surface"])("suppresses a shadowed global proxy when the router winner becomes %s", async unavailable => {
    const project = addProxy();
    project.id = "z-project";
    await call("hub_load_tools", { ...scope, domain: "proxies" });
    context.getRuntimeStore().snapshot().tools.push({
      ...project, id: "a-global", scope: "global", projectId: undefined,
      description: "Shadowed global contract.", providerToolSlug: "GLOBAL_ECHO"
    });
    if (unavailable === "disabled") project.status = "disabled";
    else project.allowedSurfaces = ["cursor"];

    for (const viaHubCall of [false, true]) {
      const { payload, response } = await call(viaHubCall ? "hub_call" : "hub_fixture_echo",
        viaHubCall ? { tool: "hub_fixture_echo", input: { value: "good" } } : { value: "good" });
      expect.soft(response.isError).toBe(true);
      expect.soft(payload.code).toBe("TOOL_NOT_ACTIVE");
    }
    for (const name of [project.name, "hub_fixture_echo"]) {
      const { payload } = await call("hub_get_tool_schema", { ...scope, name });
      expect.soft(payload).not.toHaveProperty("inputSchema");
      expect.soft(payload).not.toHaveProperty("invokeWith");
    }
    const { payload: search } = await call("hub_find_tools", { ...scope, query: project.name, scope: "all" });
    expect.soft(search.hits.some((hit: { identity?: string }) => hit.identity === "catalog:a-global")).toBe(false);
    const { payload: reload } = await call("hub_load_tools", { ...scope, domain: "proxies" });
    expect.soft(reload.tools.some((tool: { name: string }) => tool.name.startsWith("hub_fixture_echo"))).toBe(false);
    expect.soft((await client.listTools()).tools.some(tool => tool.name.startsWith("hub_fixture_echo"))).toBe(false);
    expect(execute).not.toHaveBeenCalled();
  });

  it("uses the same revision for equivalent schema key order and for the redacted published schema", async () => {
    const tool = addProxy();
    const sentinel = ["sk", "FAKE_TEST_TOKEN_discovery_xxxxxxxxxxxxxxxxxxxxx"].join("-");
    tool.inputSchema = { type: "object", properties: { value: { type: "string", default: sentinel } }, additionalProperties: false };
    await call("hub_load_tools", { ...scope, domain: "proxies" });
    const { payload: schema } = await call("hub_get_tool_schema", { ...scope, name: "hub_fixture_echo" });
    const published = (await client.listTools()).tools.find((row) => row.name === "hub_fixture_echo")!;
    expect(JSON.stringify(schema)).not.toContain(sentinel);
    expect(schema.inputSchema).toEqual(published.inputSchema);
    expect(schema.schemaRevision).toBe((published._meta!.serai as { schemaRevision: string }).schemaRevision);
    tool.inputSchema = { additionalProperties: false, properties: { value: { default: sentinel, type: "string" } }, type: "object" };
    const { payload: noChange } = await call("hub_load_tools", { ...scope, domain: "proxies" });
    expect(noChange.loadedCount).toBe(0);
    const { payload: equivalent } = await call("hub_get_tool_schema", { ...scope, name: "hub_fixture_echo" });
    expect(equivalent.schemaRevision).toBe(schema.schemaRevision);
  });

  it("bounds dynamic full-schema pages and invalidates their cursors after a schema update", async () => {
    for (let i = 0; i < 520; i += 1) addProxy(`fixture.item_${i}`);
    const { payload: first } = await call("hub_load_tools", { ...scope, domain: "proxies", detail: "full", limit: 3 });
    expect(first.tools).toHaveLength(3);
    expect(first.total).toBeGreaterThanOrEqual(520);
    expect(first.loaded).toHaveLength(20);
    expect(first.loadedCount).toBeGreaterThanOrEqual(520);
    expect(first.loadedTruncated).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(first))).toBeLessThan(12_000);
    expect(first.nextCursor).toBeTruthy();
    const manifest = await client.listTools();
    expect(manifest.tools).toHaveLength(context.MCP_TOOL_LIST_PAGE_SIZE);
    expect(manifest.nextCursor).toBeTruthy();
    const next = await client.listTools({ cursor: manifest.nextCursor });
    expect(next.nextCursor).toBeUndefined();
    expect(new Set([...manifest.tools, ...next.tools].map((tool) => tool.name)))
      .toEqual(new Set(context.toolLoader.loadedNames()));
    const tool = context.getRuntimeStore().snapshot().tools.find((row) => row.name === "fixture.item_0")!;
    tool.inputSchema = { type: "object", properties: { changed: { type: "boolean" } } };
    const { payload: stale } = await call("hub_load_tools", { ...scope, domain: "proxies", detail: "full", limit: 3, cursor: first.nextCursor });
    expect(stale.code).toBe("TOOL_SCHEMA_STALE");
    expect(stale).not.toHaveProperty("tools");
    await call("hub_load_tools", { ...scope, domain: "proxies" });
    await expect(client.listTools({ cursor: manifest.nextCursor })).rejects.toMatchObject({
      data: { code: "TOOL_SCHEMA_STALE", restartRequired: false, retryable: false }
    });
  });
});
