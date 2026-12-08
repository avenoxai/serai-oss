import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHubToken } from "@serai/core";
import { HUB_TOOL_DOMAINS } from "../src/tool-domains.js";

const repoRoot = mkdtempSync(join(tmpdir(), "serai-tools-schema-"));
mkdirSync(join(repoRoot, ".git"));
mkdirSync(join(repoRoot, ".serai"));
writeFileSync(join(repoRoot, ".serai", "config.json"), JSON.stringify({
  schemaVersion: 1, workspace: "ws_demo", project: "proj_serai"
}));
afterAll(() => { rmSync(repoRoot, { recursive: true, force: true }); });

type ToolResponse = { content: Array<{ text: string }> };
type ToolHandler = (input: Record<string, unknown>) => Promise<ToolResponse>;

type LoadedTool = {
  name: string;
  schemaRevision: string;
  description: string;
  invokeWith: { tool: string; arguments: { tool: string; input: Record<string, unknown>; expectedSchemaRevision: string } };
  inputFields: string[];
  inputSchema?: {
    type?: string;
    properties?: Record<string, Record<string, unknown>>;
    required?: string[];
    additionalProperties?: boolean;
  };
};

let toolsContext: Promise<typeof import("../src/server-context.js")> | undefined;

function parseToolResponse<T>(response: ToolResponse): T {
  return JSON.parse(response.content[0]!.text) as T;
}

async function loadHubLoadToolsHandler(): Promise<ToolHandler> {
  toolsContext ??= (async () => {
    const context = await import("../src/server-context.js");
    const { registerToolsTools } = await import("../src/tools/tools.js");
    registerToolsTools();
    return context;
  })();
  const { toolLoader } = await toolsContext;
  const handler = toolLoader.getEntry("hub_load_tools")?.handler;
  expect(handler, "hub_load_tools is not registered").toBeDefined();
  return handler!;
}

async function invokeHubLoadTools<T>(input: Record<string, unknown>): Promise<T> {
  const handler = await loadHubLoadToolsHandler();
  return parseToolResponse<T>(await handler(input));
}

async function invokeHubListTools<T>(input: Record<string, unknown>): Promise<T> {
  await loadHubLoadToolsHandler();
  const { toolLoader } = await toolsContext!;
  const handler = toolLoader.getEntry("hub_list_tools")?.handler;
  expect(handler, "hub_list_tools is not registered").toBeDefined();
  return parseToolResponse<T>(await handler!(input));
}

describe("hub_load_tools", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv("SERAI_REPO_ROOT", repoRoot);
    vi.stubEnv("SERAI_RUNTIME_MODE", "demo");
    vi.stubEnv("SERAI_STORE_PATH", "");
    vi.stubEnv("SUPABASE_URL", "");
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "");
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "");
    vi.stubEnv("SUPABASE_JWT_SECRET", "");
    vi.stubEnv("SERAI_HUB_TOKEN", "");
    vi.stubEnv("SERAI_HUB_TOKEN_SECRET", "test-hub-token-secret-not-real");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
    toolsContext = undefined;
  });

  // G162: the description used to carry a hand-written 20-name domain sentence that omitted
  // scratchpad, worklog, coach, templates, operations, admin, health, lifecycle, elevation and
  // proxies — so those domains were discoverable only by making a failing call and reading the
  // unknown_domain hint. The sentence is now derived from HUB_TOOL_DOMAINS.
  it("advertises every registered domain in its own description", async () => {
    const { HUB_LOAD_TOOLS_DESCRIPTION } = await import("../src/tools/tools.js");

    for (const domain of HUB_TOOL_DOMAINS) {
      expect(HUB_LOAD_TOOLS_DESCRIPTION, `hub_load_tools does not advertise "${domain}"`).toContain(domain);
    }
    expect(HUB_LOAD_TOOLS_DESCRIPTION).toContain(`(${[...HUB_TOOL_DOMAINS].join(", ")})`);
  });

  it("publishes the derived description on the registered tool entry", async () => {
    const { HUB_LOAD_TOOLS_DESCRIPTION } = await import("../src/tools/tools.js");
    await loadHubLoadToolsHandler();
    const { toolLoader } = await toolsContext!;

    expect(toolLoader.getEntry("hub_load_tools")?.description).toBe(HUB_LOAD_TOOLS_DESCRIPTION);
  });

  it("returns a friendly unknown-domain error with the trimmed domain and canonical choices", async () => {
    const payload = await invokeHubLoadTools<{
      error: string;
      domain: string;
      knownDomains: string[];
    }>({ domain: "  not-a-domain  " });

    expect(payload).toEqual({
      error: "unknown_domain",
      domain: "not-a-domain",
      knownDomains: [...HUB_TOOL_DOMAINS]
    });
  });

  it.each([
    { name: "missing domain", input: {} },
    { name: "malformed domain", input: { domain: 42 } }
  ])("treats $name as an empty unknown-domain request", async ({ input }) => {
    const payload = await invokeHubLoadTools<{
      error: string;
      domain: string;
      knownDomains: string[];
    }>(input);

    expect(payload.error).toBe("unknown_domain");
    expect(payload.domain).toBe("");
    expect(payload.knownDomains).toEqual([...HUB_TOOL_DOMAINS]);
  });

  it("loads a domain exactly once and returns full tagged schemas for callable tools", async () => {
    const first = await invokeHubLoadTools<{
      domain: string;
      loaded: string[];
      tools: LoadedTool[];
    }>({ domain: " memory ", detail: "full" });

    expect(first.domain).toBe("memory");
    expect(first.loaded).toEqual(expect.arrayContaining([
      "hub_record_memory",
      "hub_get_memory_provider",
      "hub_search_external_memory"
    ]));
    const names = first.tools.map((tool) => tool.name);
    expect(names).toEqual(expect.arrayContaining(first.loaded));
    expect(names).toEqual(expect.arrayContaining([
      "hub_record_memory",
      "hub_get_memory_provider",
      "hub_plan_memory_offload"
    ]));
    expect(first.tools.filter((tool) => !tool.description.startsWith("[memory] "))).toEqual([]);
    expect(first.tools.map((tool) => tool.invokeWith)).toEqual(first.tools.map((tool) => ({
      tool: "hub_call",
      arguments: { tool: tool.name, input: {}, expectedSchemaRevision: tool.schemaRevision }
    })));
    for (const tool of first.tools) expect(tool.schemaRevision).toMatch(/^[a-f0-9]{64}$/);

    const recordMemory = first.tools.find((tool) => tool.name === "hub_record_memory");
    expect(recordMemory).toBeDefined();
    expect(recordMemory!.inputFields).toEqual(expect.arrayContaining([
      "operation",
      "candidate",
      "priors",
      "sourceReceiptIds",
      "rationale",
      "approvalId",
      "sessionId",
      "idempotencyKey"
    ]));
    // This suite uses its own explicit repository binding. The repository injects projectId,
    // so every public schema path omits it alongside the token-derived scope keys.
    expect(recordMemory!.inputFields).not.toEqual(expect.arrayContaining([
      "projectId",
      "workspaceId",
      "actorId",
      "hubToken"
    ]));
    expect(recordMemory!.inputSchema!.type).toBe("object");
    expect(recordMemory!.inputSchema!.properties?.operation).toEqual({
      type: "string", enum: ["ADD", "UPDATE", "DELETE", "NOOP"]
    });
    expect(recordMemory!.inputSchema!.properties?.candidate).toMatchObject({
      type: "object",
      properties: { namespace: { type: "string", minLength: 1 } },
      required: ["namespace", "subject", "content", "source", "confidence", "audience"],
      additionalProperties: false
    });
    expect(recordMemory!.inputSchema!.properties?.sourceReceiptIds).toEqual({
      type: "array", items: { type: "string", minLength: 1 }, minItems: 1, maxItems: 32
    });
    expect(recordMemory!.inputSchema!.properties?.namespace).toBeUndefined();
    expect(recordMemory!.inputSchema!.properties?.projectId).toBeUndefined();
    expect(recordMemory!.inputSchema!.required).toEqual(["operation", "priors", "sourceReceiptIds", "rationale"]);
    expect(recordMemory!.inputSchema!.required).not.toContain("projectId");
    expect(recordMemory!.inputSchema!.properties?.workspaceId).toBeUndefined();
    expect(recordMemory!.inputSchema!.properties?.actorId).toBeUndefined();
    expect(recordMemory!.inputSchema!.properties?.hubToken).toBeUndefined();

    const second = await invokeHubLoadTools<{
      domain: string;
      loaded: string[];
      tools: LoadedTool[];
    }>({ domain: "memory", detail: "full" });

    expect(second.domain).toBe("memory");
    expect(second.loaded).toEqual([]);
    expect(second.tools.map((tool) => tool.name)).toEqual(names);
    expect(second.tools.map((tool) => tool.invokeWith)).toEqual(first.tools.map((tool) => tool.invokeWith));
  });

  it("defaults to compact descriptors and hydrates full schemas only for requested names", async () => {
    const compact = await invokeHubLoadTools<{
      detail: string;
      tools: LoadedTool[];
    }>({ domain: "memory" });
    expect(compact.detail).toBe("compact");
    expect(compact.tools.length).toBeGreaterThan(1);
    expect(compact.tools.every((tool) => tool.inputSchema === undefined)).toBe(true);

    const full = await invokeHubLoadTools<{
      detail: string;
      tools: LoadedTool[];
    }>({ domain: "memory", detail: "full", toolNames: ["hub_record_memory"] });
    expect(full.detail).toBe("full");
    expect(full.tools.map((tool) => tool.name)).toEqual(["hub_record_memory"]);
    expect(full.tools[0]?.inputSchema?.type).toBe("object");
  });

  it("paginates compact scoped tool descriptors and keeps full route plans opt-in", async () => {
    const hubToken = createHubToken({
      secret: "test-hub-token-secret-not-real",
      userId: "user_avenox",
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      expiresInSeconds: 900
    }).token;
    const scope = { hubToken, projectId: "proj_serai", surface: "mcp" };
    const first = await invokeHubListTools<{
      detail: string;
      total: number;
      returned: number;
      nextCursor?: string;
      tools: Array<Record<string, unknown>>;
    }>({ ...scope, limit: 3 });
    expect(first).toMatchObject({ detail: "compact", returned: 3 });
    expect(first.total).toBeGreaterThan(3);
    expect(first.nextCursor).toEqual(expect.any(String));
    expect(first.tools.every((tool) => "name" in tool && !("tool" in tool))).toBe(true);
    expect(first.tools.every((tool) => Array.isArray(tool.inputFields))).toBe(true);

    const second = await invokeHubListTools<typeof first>({ ...scope, limit: 3, cursor: first.nextCursor });
    expect(second.tools[0]?.name).not.toBe(first.tools[0]?.name);

    const full = await invokeHubListTools<typeof first>({ ...scope, detail: "full", limit: 1 });
    expect(full.detail).toBe("full");
    expect(full.tools[0]).toHaveProperty("tool");
  });
});

/**
 * L5: `hub_list_tools` used to expose only detail/limit/cursor, so an agent that already knew the
 * provider or the name prefix had to page the entire scoped catalog and filter client-side. These
 * pin the exact/prefix filters: AND composition, case-insensitivity, filtering BEFORE pagination,
 * and an honest `totalMatched` next to the unfiltered `total`.
 */
describe("hub_list_tools catalog filters", () => {
  type ListResponse = {
    detail: string;
    total: number;
    totalMatched: number;
    returned: number;
    nextCursor?: string;
    filters?: Record<string, string>;
    tools: Array<{ name: string; provider: string }>;
  };

  function demoScope(): Record<string, unknown> {
    const hubToken = createHubToken({
      secret: "test-hub-token-secret-not-real",
      userId: "user_avenox",
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      expiresInSeconds: 900
    }).token;
    return { hubToken, projectId: "proj_serai", surface: "mcp", limit: 100 };
  }

  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv("SERAI_RUNTIME_MODE", "demo");
    vi.stubEnv("SERAI_STORE_PATH", "");
    vi.stubEnv("SUPABASE_URL", "");
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "");
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "");
    vi.stubEnv("SUPABASE_JWT_SECRET", "");
    vi.stubEnv("SERAI_HUB_TOKEN", "");
    vi.stubEnv("SERAI_HUB_TOKEN_SECRET", "test-hub-token-secret-not-real");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
    toolsContext = undefined;
  });

  it("publishes every filter field on its own input schema", async () => {
    await loadHubLoadToolsHandler();
    const { toolLoader } = await toolsContext!;
    const { buildPublishedToolJsonSchema } = await import("../src/published-schema.js");
    const entry = toolLoader.getEntry("hub_list_tools");
    expect(entry, "hub_list_tools is not registered").toBeDefined();
    const schema = buildPublishedToolJsonSchema("hub_list_tools", entry!.inputSchema, { stripScope: false }) as {
      properties?: Record<string, { description?: string }>;
    };
    expect(schema.properties, "hub_list_tools has no published input schema").toBeDefined();
    for (const field of ["provider", "namespace", "namePrefix", "nameContains"]) {
      const property = schema.properties![field];
      expect(property, `hub_list_tools is missing the ${field} filter`).toBeDefined();
      expect(property!.description?.length ?? 0, `${field} filter is undocumented`).toBeGreaterThan(0);
    }
  });

  it("narrows by provider and reports the filtered size next to the unfiltered total", async () => {
    const scope = demoScope();
    const unfiltered = await invokeHubListTools<ListResponse>(scope);
    const filtered = await invokeHubListTools<ListResponse>({ ...scope, provider: "composio" });

    expect(filtered.tools.length).toBeGreaterThan(0);
    expect(filtered.tools.every((tool) => tool.provider === "composio")).toBe(true);
    expect(filtered.totalMatched).toBeLessThan(unfiltered.totalMatched);
    expect(filtered.total).toBe(unfiltered.total);
    expect(filtered.filters).toEqual({ provider: "composio" });
    expect(unfiltered.filters).toBeUndefined();
    expect(unfiltered.totalMatched).toBe(unfiltered.total);
  });

  it("matches provider, namespace, prefix, and substring case-insensitively", async () => {
    const scope = demoScope();
    const lower = await invokeHubListTools<ListResponse>({ ...scope, provider: "composio", namespace: "github" });
    const upper = await invokeHubListTools<ListResponse>({ ...scope, provider: "COMPOSIO", namespace: "GitHub" });
    expect(upper.tools.map((tool) => tool.name)).toEqual(lower.tools.map((tool) => tool.name));
    expect(lower.tools.length).toBeGreaterThan(0);
    expect(lower.tools.every((tool) => tool.name.startsWith("github."))).toBe(true);

    const prefix = await invokeHubListTools<ListResponse>({ ...scope, namePrefix: "GITHUB." });
    expect(prefix.tools.map((tool) => tool.name)).toEqual(lower.tools.map((tool) => tool.name));

    const contains = await invokeHubListTools<ListResponse>({ ...scope, nameContains: "PUSH_BRANCH" });
    expect(contains.tools.length).toBeGreaterThan(0);
    expect(contains.tools.every((tool) => tool.name.toLowerCase().includes("push_branch"))).toBe(true);
  });

  it("composes filters with AND", async () => {
    const scope = demoScope();
    const both = await invokeHubListTools<ListResponse>({
      ...scope,
      provider: "composio",
      namePrefix: "hub."
    });
    // Every demo `hub.` tool is provider=native, so the AND of the two must be empty even though
    // each filter alone matches a non-empty set.
    expect((await invokeHubListTools<ListResponse>({ ...scope, provider: "composio" })).totalMatched).toBeGreaterThan(0);
    expect((await invokeHubListTools<ListResponse>({ ...scope, namePrefix: "hub." })).totalMatched).toBeGreaterThan(0);
    expect(both.tools).toEqual([]);
    expect(both.totalMatched).toBe(0);
    expect(both.filters).toEqual({ provider: "composio", namePrefix: "hub." });
  });

  it("returns an empty list rather than an error for an unknown provider", async () => {
    const result = await invokeHubListTools<ListResponse>({
      ...demoScope(),
      provider: "not-a-real-provider"
    });
    expect(result.tools).toEqual([]);
    expect(result.totalMatched).toBe(0);
    expect(result.returned).toBe(0);
    expect(result.nextCursor).toBeUndefined();
    expect(result.total).toBeGreaterThan(0);
  });

  it("paginates within the filtered set instead of the full catalog", async () => {
    const scope = { ...demoScope(), namePrefix: "hub.s" };
    const all = await invokeHubListTools<ListResponse>(scope);
    expect(all.totalMatched).toBeGreaterThan(1);

    const first = await invokeHubListTools<ListResponse>({ ...scope, limit: 1 });
    expect(first.returned).toBe(1);
    expect(first.totalMatched).toBe(all.totalMatched);
    expect(first.nextCursor).toBe(all.tools[0]!.name);

    const second = await invokeHubListTools<ListResponse>({ ...scope, limit: 1, cursor: first.nextCursor });
    expect(second.tools[0]!.name).toBe(all.tools[1]!.name);
    expect(second.tools[0]!.name.startsWith("hub.s")).toBe(true);
  });

  it("ignores blank filter values instead of matching nothing", async () => {
    const scope = demoScope();
    const unfiltered = await invokeHubListTools<ListResponse>(scope);
    const blank = await invokeHubListTools<ListResponse>({ ...scope, provider: "  ", namePrefix: "" });
    expect(blank.totalMatched).toBe(unfiltered.totalMatched);
    expect(blank.filters).toBeUndefined();
  });
});
