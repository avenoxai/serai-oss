import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createDemoDataset,
  createEmptyDataset,
  createHubToken,
  createToolTrustPreset,
  MODE_NAMES,
  type HubDataset,
  type RefreshHandle
} from "@serai/core";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { resetMcpStdioRepoBindingCache } from "../src/repo-binding.js";

const TOKEN_SIGNING_SECRET = "unit-test-tool-discovery-signing-material-not-a-credential";
const WORKSPACE_ID = "ws_demo";
const PROJECT_ID = "proj_serai";
const ACTOR_ID = "agent_codex";

type ToolResponse = { content: Array<{ type: string; text?: string }> };
type RefreshFn = (
  input: { workspaceId?: string; projectId?: string },
  options?: { sections?: string[] }
) => Promise<void>;
type ServerContext = typeof import("../src/server-context.js");
type PrepareRefreshFn = NonNullable<ReturnType<ServerContext["getRuntimeStoreExtras"]>["prepareRefresh"]>;
type CommitRefreshFn = NonNullable<ReturnType<ServerContext["getRuntimeStoreExtras"]>["commitRefresh"]>;

const AUDITED_FACET_COLLECTIONS = {
  kernel: [
    "workspaces",
    "projects",
    "members",
    "ownerApiKeys",
    "resourcePermissions",
    "actors",
    "sessions",
    "actorScopeIntentStates"
  ],
  capabilities: [
    "mcpConnections",
    "integrations",
    "extensionCatalog",
    "extensionInstalls",
    "projectToolBindings",
    "sessionExtensionActivations",
    "tools",
    "toolTrustPresets",
    "recipes",
    "recipeVersions",
    "recipeRunPlans",
    "agentTemplates",
    "agentTemplateVersions",
    "agentTemplateInstalls",
    "acpSessions",
    "acpCapabilitySnapshots"
  ],
  resourceAudience: [
    "resourceCrews",
    "resourceCrewMembers",
    "resourceMarkings",
    "resourceShareGrants",
    "ownerElevationGrants",
    "resourcePromotions",
    "resourceContributors"
  ],
  host: ["harnessProfiles", "hookEvents"]
} as const satisfies Record<string, readonly (keyof HubDataset)[]>;

interface DietPreparedPayload {
  facets: string[];
  rows: Partial<Record<keyof HubDataset, unknown>>;
}

class DietRestrictedFakeStore {
  readonly prepareRefresh: ReturnType<typeof vi.fn<PrepareRefreshFn>>;
  readonly commitRefresh: ReturnType<typeof vi.fn<CommitRefreshFn>>;

  constructor(
    private readonly live: HubDataset,
    private readonly source: HubDataset
  ) {
    this.prepareRefresh = vi.fn<PrepareRefreshFn>(async (scope = {}, options = {}) => {
      const facets = [...(options.sections ?? [])];
      const rows: DietPreparedPayload["rows"] = {};
      this.copyFacetRows(facets, rows);
      const scopeKey = JSON.stringify(scope);
      const fetchedAt = new Date().toISOString();
      return {
        scopeKey,
        sections: facets,
        plannedFacets: facets,
        freshnessPolicyGeneration: 0,
        freshnessInvalidationGenerations: [],
        fetchedAt,
        prepared: { scopeKey, sections: facets, fetchedAt, payload: { facets, rows } satisfies DietPreparedPayload }
      };
    });
    this.commitRefresh = vi.fn<CommitRefreshFn>((handle: RefreshHandle) => {
      const payload = handle.prepared.payload as DietPreparedPayload;
      Object.assign(this.live, structuredClone(payload.rows));
    });
  }

  resetToKernelOnly(): void {
    Object.assign(this.live, createEmptyDataset());
    const kernelRows: DietPreparedPayload["rows"] = {};
    this.copyFacetRows(["kernel"], kernelRows);
    Object.assign(this.live, kernelRows);
    // Supabase serves durable enrollment through the pre-hydration tenancy point-read.
    // The in-memory fake implements that point-read from its dataset, so seed only this
    // prerequisite separately; every handler-facing non-kernel row still comes from commitRefresh.
    this.live.agentEnrollments = structuredClone(this.source.agentEnrollments);
  }

  private copyFacetRows(
    facets: readonly string[],
    target: Partial<Record<keyof HubDataset, unknown>>
  ): void {
    for (const facet of facets) {
      const collections = AUDITED_FACET_COLLECTIONS[facet as keyof typeof AUDITED_FACET_COLLECTIONS] ?? [];
      for (const collection of collections) {
        target[collection] = structuredClone(this.source[collection]);
      }
    }
  }
}

function textPayload<T>(response: ToolResponse): T {
  const text = response.content.find((item) => item.type === "text")?.text;
  return JSON.parse(String(text)) as T;
}

describe("CD-4 bootstrap tool discovery", () => {
  let repoRoot: string;
  let dispatchActiveToolCall: (name: string, args: unknown) => Promise<ToolResponse>;
  let toolLoader: {
    loadedNames(): string[];
    isLoaded(name: string): boolean;
    getEntry(name: string): ReturnType<ServerContext["toolLoader"]["getEntry"]>;
  };
  let discoveryRefreshSections: string[];
  let serverContext: ServerContext;
  let refresh: ReturnType<typeof vi.fn<RefreshFn>>;
  let originalRefresh: ReturnType<ServerContext["getRuntimeStoreExtras"]>["refresh"];

  beforeAll(async () => {
    repoRoot = mkdtempSync(join(tmpdir(), "serai-tool-discovery-"));
    mkdirSync(join(repoRoot, ".git"));
    mkdirSync(join(repoRoot, ".serai"));
    writeFileSync(join(repoRoot, ".serai", "config.json"), JSON.stringify({
      workspace: WORKSPACE_ID,
      project: PROJECT_ID,
      schemaVersion: 1
    }));

    vi.stubEnv("HOME", repoRoot);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-09-22T00:00:00.000Z"));
    vi.stubEnv("SERAI_REPO_ROOT", repoRoot);
    vi.stubEnv("SERAI_MCP_NO_AUTOSTART", "1");
    vi.stubEnv("SERAI_RUNTIME_MODE", "demo");
    vi.stubEnv("SERAI_STORE_PATH", "");
    vi.stubEnv("SUPABASE_URL", "");
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "");
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "");
    vi.stubEnv("SUPABASE_JWT_SECRET", "");
    vi.stubEnv("SERAI_HUB_TOKEN_SECRET", TOKEN_SIGNING_SECRET);
    vi.stubEnv("SERAI_HUB_TOKEN", createHubToken({
      secret: TOKEN_SIGNING_SECRET,
      userId: "user_avenox",
      workspaceId: WORKSPACE_ID,
      actorId: ACTOR_ID,
      expiresInSeconds: 900
    }).token);

    await import("../src/index.js");
    serverContext = await import("../src/server-context.js");
    // The labelled corpus models a configured Linear action, not the demo's unbound entry.
    // Use the existing scoped marketplace integration and its connected account.
    serverContext.getRuntimeStore().snapshot().tools
      .find((tool) => tool.name === "linear.create_issue")!.integrationConnectionId = "int_composio";
    dispatchActiveToolCall = serverContext.dispatchActiveToolCall;
    toolLoader = serverContext.toolLoader;
    discoveryRefreshSections = serverContext.TOOL_DISCOVERY_REFRESH_SECTIONS;
    originalRefresh = serverContext.getRuntimeStoreExtras().refresh;
    refresh = vi.fn<RefreshFn>(async () => undefined);
    serverContext.getRuntimeStoreExtras().refresh = refresh as typeof originalRefresh;
  });

  beforeEach(() => {
    refresh.mockClear();
    vi.stubEnv("SERAI_REPO_ROOT", repoRoot);
    resetMcpStdioRepoBindingCache();
  });

  afterAll(() => {
    serverContext.getRuntimeStoreExtras().refresh = originalRefresh;
    vi.useRealTimers();
    vi.unstubAllEnvs();
    rmSync(repoRoot, { recursive: true, force: true });
  });

  it("registers exactly 12 fresh bootstrap tools including both discovery tools and hub_skill", () => {
    expect(toolLoader.loadedNames().sort()).toHaveLength(12);
    expect(toolLoader.loadedNames()).toEqual(expect.arrayContaining([
      "hub_find_tools",
      "hub_get_tool_schema",
      // autoskill-0912 W2: loading a skill is a first-move verb, so it is eager.
      "hub_skill"
    ]));
  });

  it("pins catalog discovery hydration to kernel plus capabilities", () => {
    expect(discoveryRefreshSections).toEqual(["kernel", "capabilities"]);
  });

  it.each(["hub_find_tools", "hub_get_tool_schema"])(
    "publishes explicit scope and per-call auth fields for %s",
    (toolName) => {
      const definition = serverContext.getPublishedToolDefinition(toolName);
      const properties = definition?.inputSchema.properties;
      const publishedKeys = Object.keys(properties ?? {});
      expect(publishedKeys).toEqual(expect.arrayContaining([
        "workspaceId",
        "actorId",
        "hubToken"
      ]));
      // CD-2: a bound filesystem server takes the project from .serai/config.json and
      // strips projectId from every published projection so an agent cannot name another
      // one. Unbound and non-filesystem servers still publish the caller-chosen field,
      // and the runtime parser always retains it so cross-project calls fail closed.
      expect(publishedKeys.includes("projectId")).toBe(!serverContext.BOUND_FILESYSTEM_SERVER);
    }
  );

  it("keeps process-local hub discovery available without auth", async () => {
    const token = process.env.SERAI_HUB_TOKEN;
    delete process.env.SERAI_HUB_TOKEN;
    try {
      const payload = textPayload<{
        hits: Array<{ name: string; activation?: string }>;
        catalog: { searched: boolean; skipped?: boolean; reason?: string };
      }>(await dispatchActiveToolCall("hub_find_tools", {
        query: "append worklog",
        scope: "hub"
      }));
      expect(payload.hits[0]?.name).toBe("hub_append_worklog");
      expect(payload.hits[0]?.activation).toBe("on-call");
      expect(payload.catalog).toEqual({ searched: false });
      expect(refresh).not.toHaveBeenCalled();
    } finally {
      if (token === undefined) delete process.env.SERAI_HUB_TOKEN;
      else process.env.SERAI_HUB_TOKEN = token;
    }
  });

  it.each(["all", "catalog"] as const)(
    "hydrates authenticated %s search once with the combined discovery diet",
    async (scope) => {
      const payload = textPayload<{
        hits: Array<{ name: string; kind: string; invokeWith?: { tool?: string } }>;
        catalog: { searched: boolean };
      }>(await dispatchActiveToolCall("hub_find_tools", {
        query: "get context",
        scope
      }));
      expect(payload.catalog).toEqual({ searched: true });
      expect(payload.hits).toEqual(expect.arrayContaining([
        expect.objectContaining({
          name: "hub.get_context",
          kind: "catalog",
          invokeWith: expect.objectContaining({ tool: "hub_invoke_tool" })
        })
      ]));
      expect(refresh.mock.calls.map((call) => call[1]?.sections)).toEqual([
        ["kernel", "capabilities"]
      ]);
      expect(refresh).toHaveBeenCalledOnce();
    }
  );

  it.each([
    ["hub_find_tools", {
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      actorId: ACTOR_ID,
      query: "get context",
      scope: "catalog"
    }],
    ["hub_get_tool_schema", {
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      actorId: ACTOR_ID,
      name: "hub.get_context"
    }]
  ])("rejects forged tokenless scope for %s when token verification is configured", async (toolName, input) => {
    const token = process.env.SERAI_HUB_TOKEN;
    delete process.env.SERAI_HUB_TOKEN;
    try {
      await expect(dispatchActiveToolCall(toolName, input)).rejects.toThrow(
        /Hub token is required for MCP auth/
      );
      expect(refresh).not.toHaveBeenCalled();
    } finally {
      if (token === undefined) delete process.env.SERAI_HUB_TOKEN;
      else process.env.SERAI_HUB_TOKEN = token;
    }
  });

  it("preserves explicit tokenless catalog discovery in local auth mode", async () => {
    const token = process.env.SERAI_HUB_TOKEN;
    const authMode = process.env.SERAI_AUTH_MODE;
    delete process.env.SERAI_HUB_TOKEN;
    vi.stubEnv("SERAI_AUTH_MODE", "local");
    try {
      const findPayload = textPayload<{
        hits: Array<{ name: string; kind: string }>;
        catalog: { searched: boolean };
      }>(await dispatchActiveToolCall("hub_find_tools", {
        workspaceId: WORKSPACE_ID,
        projectId: PROJECT_ID,
        actorId: ACTOR_ID,
        query: "get context",
        scope: "catalog"
      }));
      const schemaPayload = textPayload<{ name: string; kind: string }>(
        await dispatchActiveToolCall("hub_get_tool_schema", {
          workspaceId: WORKSPACE_ID,
          projectId: PROJECT_ID,
          actorId: ACTOR_ID,
          name: "hub.get_context"
        })
      );

      expect(findPayload.catalog).toEqual({ searched: true });
      expect(findPayload.hits).toEqual(expect.arrayContaining([
        expect.objectContaining({ name: "hub.get_context", kind: "catalog" })
      ]));
      expect(schemaPayload).toMatchObject({ name: "hub.get_context", kind: "catalog" });
    } finally {
      if (token === undefined) delete process.env.SERAI_HUB_TOKEN;
      else process.env.SERAI_HUB_TOKEN = token;
      if (authMode === undefined) delete process.env.SERAI_AUTH_MODE;
      else process.env.SERAI_AUTH_MODE = authMode;
    }
  });

  it("uses a per-call signed token for catalog discovery without an environment token", async () => {
    const token = process.env.SERAI_HUB_TOKEN;
    if (!token) throw new Error("expected discovery test token");
    delete process.env.SERAI_HUB_TOKEN;
    try {
      const findPayload = textPayload<{
        hits: Array<{ name: string; kind: string }>;
        catalog: { searched: boolean };
      }>(await dispatchActiveToolCall("hub_find_tools", {
        hubToken: token,
        query: "get context",
        scope: "catalog"
      }));
      const schemaPayload = textPayload<{ name: string; kind: string }>(
        await dispatchActiveToolCall("hub_get_tool_schema", {
          hubToken: token,
          name: "hub.get_context"
        })
      );

      expect(findPayload.catalog).toEqual({ searched: true });
      expect(findPayload.hits).toEqual(expect.arrayContaining([
        expect.objectContaining({ name: "hub.get_context", kind: "catalog" })
      ]));
      expect(schemaPayload).toMatchObject({ name: "hub.get_context", kind: "catalog" });
    } finally {
      process.env.SERAI_HUB_TOKEN = token;
    }
  });

  it("returns the unbound envelope with hub-only hits when discovery has no token", async () => {
    const unboundRoot = mkdtempSync(join(tmpdir(), "serai-tool-discovery-unbound-"));
    mkdirSync(join(unboundRoot, ".git"));
    const token = process.env.SERAI_HUB_TOKEN;
    delete process.env.SERAI_HUB_TOKEN;
    vi.stubEnv("SERAI_REPO_ROOT", unboundRoot);
    resetMcpStdioRepoBindingCache();
    const snapshot = vi.spyOn(serverContext.getRuntimeStore(), "snapshot");
    try {
      const payload = textPayload<{
        unbound: boolean;
        reason: string;
        guidance: string;
        hits: Array<{ name: string; kind: string }>;
        catalog: { searched: boolean; skipped?: boolean; reason?: string };
      }>(await dispatchActiveToolCall("hub_find_tools", {
        query: "append worklog",
        scope: "all"
      }));

      expect(payload.hits[0]?.name).toBe("hub_append_worklog");
      expect(payload.catalog).toEqual({
        searched: false,
        skipped: true,
        reason: "unbound"
      });
      expect(payload).toEqual(expect.objectContaining({
        unbound: true,
        reason: "no-config-in-repo",
        guidance: expect.any(String)
      }));
      expect(payload.hits.every((hit) => hit.kind === "hub")).toBe(true);
      expect(refresh).not.toHaveBeenCalled();
      expect(snapshot).not.toHaveBeenCalled();
    } finally {
      snapshot.mockRestore();
      rmSync(unboundRoot, { recursive: true, force: true });
      if (token === undefined) delete process.env.SERAI_HUB_TOKEN;
      else process.env.SERAI_HUB_TOKEN = token;
      vi.stubEnv("SERAI_REPO_ROOT", repoRoot);
      resetMcpStdioRepoBindingCache();
    }
  });

  it("keeps token-authenticated unbound catalog discovery off the live snapshot", async () => {
    const unboundRoot = mkdtempSync(join(tmpdir(), "serai-tool-discovery-unbound-token-"));
    mkdirSync(join(unboundRoot, ".git"));
    vi.stubEnv("SERAI_REPO_ROOT", unboundRoot);
    resetMcpStdioRepoBindingCache();
    const snapshot = vi.spyOn(serverContext.getRuntimeStore(), "snapshot");
    try {
      const payload = textPayload<{
        unbound: boolean;
        hits: Array<{ name: string; kind: string }>;
        catalog: { searched: boolean; skipped?: boolean; reason?: string };
      }>(await dispatchActiveToolCall("hub_find_tools", {
        query: "get context",
        scope: "catalog"
      }));

      expect(payload.unbound).toBe(true);
      expect(payload.hits.length).toBeGreaterThan(0);
      expect(payload.hits.every((hit) => hit.kind === "hub")).toBe(true);
      expect(payload.hits.some((hit) => hit.name === "hub.get_context")).toBe(false);
      expect(payload.catalog).toEqual({
        searched: false,
        skipped: true,
        reason: "unbound"
      });
      expect(refresh).not.toHaveBeenCalled();
      expect(snapshot).not.toHaveBeenCalled();
    } finally {
      snapshot.mockRestore();
      rmSync(unboundRoot, { recursive: true, force: true });
      vi.stubEnv("SERAI_REPO_ROOT", repoRoot);
      resetMcpStdioRepoBindingCache();
    }
  });

  it.each([
    [0, "expected at least 1, received 0"],
    [51, "expected at most 50, received 51"]
  ])("rejects limit %i with a structured error naming the field, its bound and the value", async (limit, bound) => {
    const response = await dispatchActiveToolCall("hub_find_tools", {
      query: "worklog",
      scope: "hub",
      limit
    }) as ToolResponse & { isError?: boolean };
    expect(response.isError).toBe(true);
    const payload = textPayload<{
      error: string;
      requestedTool: string;
      rejectedFields: Array<{ field: string; code: string; message: string }>;
    }>(response);
    expect(payload).toMatchObject({ error: "invalid_tool_input", requestedTool: "hub_find_tools" });
    expect(payload.rejectedFields).toEqual([{
      field: "limit",
      code: "invalid_bound",
      message: `Field "limit" is outside the accepted bounds for hub_find_tools: ${bound}.`
    }]);
  });

  it("names a string length bound without echoing the rejected caller content", async () => {
    const marker = "CALLER_CONTENT_MARKER_";
    const response = await dispatchActiveToolCall("hub_find_tools", {
      query: marker.padEnd(201, "q"),
      scope: "hub"
    }) as ToolResponse & { isError?: boolean };
    expect(response.isError).toBe(true);
    const text = response.content.find((item) => item.type === "text")?.text ?? "";
    expect(JSON.parse(text).rejectedFields).toEqual([{
      field: "query",
      code: "invalid_bound",
      message: 'Field "query" is outside the accepted bounds for hub_find_tools: expected at most 200 characters.'
    }]);
    expect(text).not.toContain(marker);
  });

  it("rejects a mismatched named load with a schema route and no activation", async () => {
    const before = toolLoader.loadedNames().sort();
    const payload = textPayload<Record<string, unknown>>(await dispatchActiveToolCall("hub_load_tools", {
      domain: "context", toolNames: ["hub_append_worklog", "hub_unknown_fixture"]
    }));
    expect(payload).toEqual({
      error: "tool_domain_mismatch", domain: "context", loaded: [], tools: [],
      invalidTools: [
        { name: "hub_append_worklog", domain: "worklog", schemaWith: { tool: "hub_get_tool_schema", arguments: { name: "hub_append_worklog" } } },
        { name: "hub_unknown_fixture", schemaWith: { tool: "hub_get_tool_schema", arguments: { name: "hub_unknown_fixture" } } }
      ]
    });
    expect(toolLoader.loadedNames().sort()).toEqual(before);
  });

  it("returns one inactive hub schema without loading its domain or exposing server scope", async () => {
    expect(toolLoader.isLoaded("hub_append_worklog")).toBe(false);
    const payload = textPayload<{
      name: string;
      kind: string;
      active: boolean;
      inputSchema: { properties?: Record<string, unknown> };
      activation?: string;
    }>(await dispatchActiveToolCall("hub_get_tool_schema", { name: "hub_append_worklog" }));
    expect(payload).toEqual(expect.objectContaining({
      name: "hub_append_worklog",
      kind: "hub",
      active: false
    }));
    expect(payload.activation).toBe("on-call");
    expect(Object.keys(payload.inputSchema.properties ?? {})).not.toEqual(expect.arrayContaining([
      "workspaceId",
      "actorId",
      "hubToken"
    ]));
    expect(toolLoader.isLoaded("hub_append_worklog")).toBe(false);
    expect(refresh).not.toHaveBeenCalled();
  });

  it("hydrates a catalog schema once with the combined discovery diet", async () => {
    const payload = textPayload<{
      name: string;
      kind: string;
      inputSchema: Record<string, unknown>;
    }>(await dispatchActiveToolCall("hub_get_tool_schema", { name: "hub.get_context" }));

    expect(payload).toEqual(expect.objectContaining({
      name: "hub.get_context",
      kind: "catalog",
      inputSchema: expect.any(Object)
    }));
    expect(Object.keys(payload.inputSchema).length).toBeGreaterThan(0);
    expect(refresh.mock.calls.map((call) => call[1]?.sections)).toEqual([
      ["kernel", "capabilities"]
    ]);
    expect(refresh).toHaveBeenCalledOnce();
  });

  it("keeps another authenticated tool on its existing identity preflight and domain diet", async () => {
    await serverContext.executeToolEntry("hub_get_active_mode", {
      description: "CD-4c non-discovery hydration guard",
      inputSchema: {},
      handler: async () => serverContext.jsonResponse({ activeMode: null }),
      options: {}
    }, {});

    expect(refresh.mock.calls.map((call) => call[1]?.sections)).toEqual([
      ["kernel"],
      ["kernel", "capabilities", "host"]
    ]);
  });

  it.each([
    ["hub_append_worklog", true],
    ["hub.get_context", false]
  ] as const)("returns the unbound schema contract for %s", async (name, isHubTool) => {
    const unboundRoot = mkdtempSync(join(tmpdir(), "serai-tool-schema-unbound-"));
    mkdirSync(join(unboundRoot, ".git"));
    vi.stubEnv("SERAI_REPO_ROOT", unboundRoot);
    resetMcpStdioRepoBindingCache();
    const snapshot = vi.spyOn(serverContext.getRuntimeStore(), "snapshot");
    try {
      const payload = textPayload<Record<string, unknown>>(
        await dispatchActiveToolCall("hub_get_tool_schema", { name })
      );

      expect(payload).toEqual(expect.objectContaining({
        unbound: true,
        reason: "no-config-in-repo",
        guidance: expect.any(String)
      }));
      if (isHubTool) {
        expect(payload).toEqual(expect.objectContaining({
          name,
          kind: "hub",
          inputSchema: expect.any(Object)
        }));
      } else {
        expect(Object.keys(payload).sort()).toEqual(["catalog", "guidance", "hub", "name", "reason", "unbound"]);
        expect(payload.catalog).toEqual({ searched: false, skipped: true, reason: "unbound" });
        expect(payload.hub).toEqual({ searched: true });
        expect(payload.name).toBe(name);
      }
      expect(refresh).not.toHaveBeenCalled();
      expect(snapshot).not.toHaveBeenCalled();
    } finally {
      snapshot.mockRestore();
      rmSync(unboundRoot, { recursive: true, force: true });
      vi.stubEnv("SERAI_REPO_ROOT", repoRoot);
      resetMcpStdioRepoBindingCache();
    }
  });

  it.each([
    ["hub_find_tools", { query: "context", scope: "all" }],
    ["hub_get_tool_schema", { name: "hub.get_context" }]
  ])("executes %s against an isolated read store", async (toolName, input) => {
    const registered = toolLoader.getEntry(toolName);
    if (!registered) throw new Error(`${toolName} is not registered`);
    let observedStore: unknown;

    await serverContext.executeToolEntry(toolName, {
      ...registered,
      handler: async (_scopedInput, handlerContext) => {
        if (!handlerContext) throw new Error("discovery dispatch did not provide a handler context");
        observedStore = handlerContext.store;
        return serverContext.jsonResponse({ ok: true });
      }
    }, input);

    expect(observedStore).toBeDefined();
    expect(observedStore).not.toBe(serverContext.getRuntimeStore());
  });

  it("returns a typed not-found envelope with bounded relevant suggestions", async () => {
    const payload = textPayload<{
      error: string;
      code: string;
      didYouMean: string[];
    }>(await dispatchActiveToolCall("hub_get_tool_schema", { name: "hub_append_worklo" }));
    expect(payload.error).toBe("tool_not_found");
    expect(payload.code).toBe("TOOL_NOT_FOUND");
    expect(payload.didYouMean.length).toBeGreaterThan(0);
    expect(payload.didYouMean.length).toBeLessThanOrEqual(3);
    expect(new Set(payload.didYouMean).size).toBe(payload.didYouMean.length);
    expect(payload.didYouMean[0]).toBe("hub_append_worklog");
    const repeated = textPayload<{ didYouMean: string[] }>(
      await dispatchActiveToolCall("hub_get_tool_schema", { name: "hub_append_worklo" })
    );
    expect(repeated.didYouMean).toEqual(payload.didYouMean);
  });

  it("attaches schemas on request and returns stable repeated ranking", async () => {
    const request = {
      query: "append worklog",
      scope: "hub" as const,
      includeSchema: true,
      limit: 5
    };
    const first = textPayload<{
      hits: Array<{ name: string; inputSchema?: Record<string, unknown> }>;
    }>(await dispatchActiveToolCall("hub_find_tools", request));
    const second = textPayload<{
      hits: Array<{ name: string; inputSchema?: Record<string, unknown> }>;
    }>(await dispatchActiveToolCall("hub_find_tools", request));
    expect(first.hits[0]?.name).toBe("hub_append_worklog");
    expect(first.hits[0]?.inputSchema).toEqual(expect.objectContaining({ type: "object" }));
    expect(second.hits).toEqual(first.hits);
  });

  it.each(["sp06_absent_quasar", "!!! ???", "😀"])("SP-06 returns no substitute for %s", async (query) => {
    const before = toolLoader.loadedNames().sort();
    const found = textPayload<{ hits: unknown[]; returned: number; match: string; hub: unknown; catalog: unknown }>(
      await dispatchActiveToolCall("hub_find_tools", { query, scope: "all", includeSchema: true })
    );
    expect(found).toMatchObject({ returned: 0, hits: [], match: "none", hub: { searched: true }, catalog: { searched: true } });
    const missing = textPayload<{ error: string; didYouMean: string[]; catalog: unknown }>(
      await dispatchActiveToolCall("hub_get_tool_schema", { name: query })
    );
    expect(missing).toMatchObject({ error: "tool_not_found", didYouMean: [], catalog: { searched: true } });
    expect(toolLoader.loadedNames().sort()).toEqual(before);
  });

  it("SP-06 resolves retired aliases to the canonical schema without activation", async () => {
    const before = toolLoader.loadedNames().sort();
    const alias = textPayload<{ name: string; inputSchema: unknown; _deprecated: { use: string } }>(
      await dispatchActiveToolCall("hub_get_tool_schema", { name: "hub_propose_skill" })
    );
    expect(alias.name).toBe("hub_skill_save");
    expect(alias._deprecated.use).toBe(alias.name);
    const canonical = textPayload<{ inputSchema: unknown }>(
      await dispatchActiveToolCall("hub_get_tool_schema", { name: alias.name })
    );
    expect(alias.inputSchema).toEqual(canonical.inputSchema);
    const found = textPayload<{ hits: Array<{ name: string; match: string }>; match: string }>(
      await dispatchActiveToolCall("hub_find_tools", { query: "hub_propose_skill", scope: "hub", limit: 1 })
    );
    expect(found.match).toBe("exact");
    expect(found.hits).toEqual([expect.objectContaining({ name: alias.name, match: "exact" })]);
    expect(toolLoader.loadedNames().sort()).toEqual(before);
  });

  it("SP-06 distinguishes ambiguous names, disabled tools and exact schemas in fresh scoped data", async () => {
    const live = serverContext.getRuntimeStore().snapshot();
    const saved = structuredClone(live);
    const fresh = createDemoDataset();
    const seed = fresh.tools.find((tool) => tool.name === "hub.get_context");
    if (!seed) throw new Error("Missing native context fixture");
    fresh.tools = [
      { ...seed, id: "sp06_alpha", name: "sp06.alpha", description: "SP06 alpha lookup." },
      { ...seed, id: "sp06_beta", name: "sp06.beta", description: "SP06 beta lookup." },
      { ...seed, id: "sp06_disabled", name: "sp06.disabled", status: "disabled" },
      { ...seed, id: "sp06_other", name: "sp06.other", scope: "project", projectId: "project_sp06_other" },
      { ...seed, id: "sp06_wrong_surface", name: "sp06.wrong_surface", allowedSurfaces: ["codex"] }
    ];
    Object.assign(live, fresh);
    const loaded = toolLoader.loadedNames().sort();
    try {
      const ambiguous = textPayload<{ hits: Array<{ name: string; score: number; match: string }>; match: string }>(
        await dispatchActiveToolCall("hub_find_tools", { query: "sp06", scope: "catalog", limit: 50 })
      );
      expect(ambiguous.match).toBe("lexical");
      expect(ambiguous.hits.map((hit) => hit.name).sort()).toEqual(["sp06.alpha", "sp06.beta"]);
      expect(ambiguous.hits.every((hit) => hit.score > 0 && hit.match === "lexical")).toBe(true);
      const exact = textPayload<{ hits: Array<{ name: string; match: string }>; match: string }>(
        await dispatchActiveToolCall("hub_find_tools", { query: "sp06.beta", scope: "catalog", limit: 1, includeSchema: true })
      );
      expect(exact).toMatchObject({ match: "exact", hits: [{ name: "sp06.beta", match: "exact" }] });
      const schema = textPayload<{ inputSchema: unknown; catalog: unknown }>(
        await dispatchActiveToolCall("hub_get_tool_schema", { name: "sp06.beta" })
      );
      expect(schema.inputSchema).toEqual(seed.inputSchema);
      expect(schema.catalog).toEqual({ searched: true });
      for (const name of ["sp06.disabled", "sp06.other", "sp06.wrong_surface"]) {
        const missing = textPayload<Record<string, unknown>>(
          await dispatchActiveToolCall("hub_get_tool_schema", { name })
        );
        expect(missing.error).toBe("tool_not_found");
        expect(missing.inputSchema).toBeUndefined();
        expect(missing.invokeWith).toBeUndefined();
        expect(missing.didYouMean).toEqual([]);
      }
      expect(toolLoader.loadedNames().sort()).toEqual(loaded);
      expect(live).toEqual(fresh);
    } finally {
      Object.assign(live, saved);
    }
  });

  /**
   * Round-1 review M1: the only surviving typo case was `hub_append_worklo`, a TRUNCATION, which
   * a prefix-only relevance gate still matches — so the gate could drop every mid-word typo and
   * the suite would never notice. These are the shapes that actually regressed.
   */
  it.each(["hub_apend_worklog", "hub_append_wroklog", "hub_append_worklogg"])(
    "SP-06 still suggests the canonical name for the typo %s",
    async (name) => {
      const before = toolLoader.loadedNames().sort();
      const payload = textPayload<{ error: string; didYouMean: string[] }>(
        await dispatchActiveToolCall("hub_get_tool_schema", { name })
      );
      expect(payload.error).toBe("tool_not_found");
      expect(payload.didYouMean[0]).toBe("hub_append_worklog");
      expect(payload.didYouMean.length).toBeLessThanOrEqual(3);
      expect(toolLoader.loadedNames().sort()).toEqual(before);
    }
  );

  /**
   * Round-1 review B1: an ordinary natural-language query — the dominant shape for this tool —
   * returned an empty page even when the catalog held the exact-capability tool, because every
   * segment including `the` was a hard requirement.
   */
  it.each([
    ["get the context frame", "hub_get_context_frame"],
    ["show me pending approvals", "hub_list_pending_approvals"],
    ["write a worklog entry", "hub_append_worklog"]
  ])("SP-06 answers the natural-language query %s with %s", async (query, expected) => {
    const before = toolLoader.loadedNames().sort();
    const payload = textPayload<{ returned: number; match: string; hits: Array<{ name: string }> }>(
      await dispatchActiveToolCall("hub_find_tools", { query, scope: "hub", limit: 5 })
    );
    expect(payload.match).toBe("lexical");
    expect(payload.hits.map((hit) => hit.name)).toContain(expected);
    expect(payload.hits[0]!.name).toBe(expected);
    expect(toolLoader.loadedNames().sort()).toEqual(before);
  });

  /**
   * prland-0923 L5 review: `hub` is evidence for every hub tool, so under the majority rule a
   * hub-prefixed identifier needed only one more shared word. On this inventory
   * `hub_delete_project` answered with checkpoint-rollback, owner-elevation and document-patch
   * tools, each carrying an invokeWith route.
   */
  it.each([
    ["hub_delete_project", ["delete", "project"]],
    ["delete a project in the hub", ["delete", "project"]],
    ["hub_image_gen", ["image", "gen"]]
  ])("SP-06 requires word evidence for every capability word of %s", async (query, words) => {
    const found = textPayload<{ match: string; hits: Array<{ name: string }> }>(
      await dispatchActiveToolCall("hub_find_tools", { query, scope: "hub", limit: 50 })
    );
    const names = found.hits.map((hit) => hit.name);
    for (const unrelated of ["hub_apply_checkpoint_rollback", "hub_patch_document_lines", "hub_compile_context_source"]) {
      expect(names).not.toContain(unrelated);
    }
    for (const name of names) {
      // The full registered description is what the gate reads; the hit's copy may be capped.
      const text = `${name} ${toolLoader.getEntry(name)?.description ?? ""}`.toLowerCase();
      for (const word of words) expect(text, `${name} lacks ${word}`).toMatch(new RegExp(`(^|[^a-z0-9])${word}`));
    }
    const schema = textPayload<{ error: string; didYouMean: string[] }>(
      await dispatchActiveToolCall("hub_get_tool_schema", { name: query })
    );
    expect(schema.error).toBe("tool_not_found");
    expect(schema.didYouMean.every((name) => names.includes(name))).toBe(true);
  });

  /**
   * prland-0923 L5 review: `hub_get_mode` is one edit from `hub_set_mode`, and the whole-name typo
   * budget floated that MUTATION to the top of both the hits and didYouMean for a read request.
   */
  // RDM1001-22: hub_list_modes hard-coded "(yolo, standard, safe, read-only)" and omitted dogfood,
  // while hub_set_mode interpolates MODE_NAMES. Both now name exactly the modes listModes returns.
  it("hub_list_modes names every MODE_NAMES entry, exactly like hub_set_mode", () => {
    const listModes = toolLoader.getEntry("hub_list_modes")?.description ?? "";
    const setMode = toolLoader.getEntry("hub_set_mode")?.description ?? "";
    expect(listModes).not.toBe("");
    for (const mode of MODE_NAMES) expect(listModes).toContain(mode);
    expect(listModes).toContain(`(${MODE_NAMES.join(", ")})`);
    expect(setMode).toContain(`(${MODE_NAMES.join(", ")})`);
  });

  it("SP-06 never offers hub_set_mode as the typo of a get", async () => {
    const found = textPayload<{ hits: Array<{ name: string; effect: string }> }>(
      await dispatchActiveToolCall("hub_find_tools", { query: "hub_get_mode", scope: "hub", limit: 10 })
    );
    expect(found.hits.map((hit) => hit.name)).not.toContain("hub_set_mode");
    const schema = textPayload<{ error: string; didYouMean: string[] }>(
      await dispatchActiveToolCall("hub_get_tool_schema", { name: "hub_get_mode" })
    );
    expect(schema.error).toBe("tool_not_found");
    expect(schema.didYouMean).not.toContain("hub_set_mode");
    expect(schema.didYouMean[0]).toBe("hub_get_active_mode");
  });

  /**
   * prland-0923 round 2 (R30-1): the earlier rows for `add memory` / `get mode` looped over the
   * returned hits, so an EMPTY page passed vacuously — and on this inventory `add memory` had
   * become an empty page. Pin the page itself: non-empty, the intended tool first, no delete.
   */
  it.each([
    ["add memory", "hub_record_memory"],
    ["hub_add_memory", "hub_record_memory"],
    ["save memory", "hub_record_memory"],
    ["get mode", "hub_get_active_mode"]
  ])("SP-06 answers %s with %s first", async (query, expected) => {
    const found = textPayload<{ match: string; hits: Array<{ name: string }> }>(
      await dispatchActiveToolCall("hub_find_tools", { query, scope: "hub", limit: 10 })
    );
    const names = found.hits.map((hit) => hit.name);
    expect(names[0], JSON.stringify(names)).toBe(expected);
    expect(names.filter((name) => /delete|set_mode/.test(name))).toEqual([]);
    const schema = textPayload<{ error: string; didYouMean: string[] }>(
      await dispatchActiveToolCall("hub_get_tool_schema", { name: query })
    );
    expect(schema.didYouMean[0]).toBe(expected);
  });

  /**
   * prland-0923 round 2 (R30-2). Observations 5e1a0048-0000-4000-8000-000000000048 and
   * 5e1a004e-0000-4000-8000-00000000004e record agents reaching for `mcp__serai__hub_find_tools`,
   * the name Claude Code displays. That name must lead search and head didYouMean, not vanish.
   */
  it.each([
    ["mcp__serai__hub_find_tools", "hub_find_tools"],
    ["mcp__serai__hub_get_tool_schema", "hub_get_tool_schema"],
    ["mcp__serai__hub_call", "hub_call"]
  ])("SP-06 resolves the client-displayed name %s to %s", async (query, expected) => {
    const found = textPayload<{ match: string; hits: Array<{ name: string; match: string }> }>(
      await dispatchActiveToolCall("hub_find_tools", { query, scope: "hub", limit: 5 })
    );
    expect(found.hits[0]).toMatchObject({ name: expected, match: "lexical" });
    const schema = textPayload<{ error: string; didYouMean: string[] }>(
      await dispatchActiveToolCall("hub_get_tool_schema", { name: query })
    );
    expect(schema.error).toBe("tool_not_found");
    expect(schema.didYouMean[0]).toBe(expected);
  });

  it("SP-06 has nothing to offer for an image-generation identifier", async () => {
    const found = textPayload<{ returned: number; match: string; hits: unknown[] }>(
      await dispatchActiveToolCall("hub_find_tools", { query: "hub_image_gen", scope: "hub", limit: 10 })
    );
    expect(found).toMatchObject({ returned: 0, hits: [], match: "none" });
  });

  it("SP-06 discloses the closest lexical names instead of a silent empty page", async () => {
    const payload = textPayload<{
      returned: number;
      match: string;
      hits: unknown[];
      relevance?: { filteredToZero: boolean; nearest: string[]; guidance: string };
    }>(await dispatchActiveToolCall("hub_find_tools", { query: "tools quasar", scope: "hub", limit: 5 }));
    // Round 3: `what tools are available` itself now returns hub_list_tools (`available` phrases the
    // ask, not the capability; see the labelled corpus), so the filtered-to-zero page is exercised
    // with a query whose second word nothing carries.
    expect(payload).toMatchObject({ returned: 0, hits: [], match: "none" });
    expect(payload.relevance?.filteredToZero).toBe(true);
    expect(payload.relevance?.nearest.length).toBeGreaterThan(0);
    expect(payload.relevance?.nearest.length).toBeLessThanOrEqual(3);
    // Names only: a near miss is never handed an invocation route.
    expect(payload.relevance?.nearest.every((name) => typeof name === "string")).toBe(true);
    expect(payload.relevance?.guidance).toMatch(/not capability matches/i);
  });

  /**
   * prland-0923 L5 review: `nearest` came from the raw scorer's substring containment, so the
   * disclosure for `image_gen` named hub_agent_heartbeat ("gen" inside "agent") — observation
   * 5ee91675's false positive, moved from `hits` into `relevance.nearest`.
   */
  it("SP-06 never discloses an infix-only near miss", async () => {
    const payload = textPayload<{ match: string; relevance?: { nearest: string[] }; discoveryGuidance: string }>(
      await dispatchActiveToolCall("hub_find_tools", { query: "image_gen", scope: "hub", limit: 5 })
    );
    expect(payload.match).toBe("none");
    expect(payload.discoveryGuidance).toMatch(/host.*image.*no hub route/i);
    const nearest = payload.relevance?.nearest ?? [];
    expect(nearest).not.toContain("hub_agent_heartbeat");
    for (const name of nearest) {
      const text = `${name} ${toolLoader.getEntry(name)?.description ?? ""}`.toLowerCase();
      expect(text, `${name} has no word evidence`).toMatch(/(^|[^a-z0-9])(image|gen)/);
    }
  });

  it("SP-06 omits the near-miss disclosure when nothing scored at all", async () => {
    const payload = textPayload<{ match: string; relevance?: unknown }>(
      await dispatchActiveToolCall("hub_find_tools", { query: "sp06_absent_quasar", scope: "hub", limit: 5 })
    );
    expect(payload.match).toBe("none");
    expect(payload.relevance).toBeUndefined();
  });

  /** Round-1 review m2: a mid-word cut with no marker is the same undisclosed truncation SP-06 exists to remove. */
  it("SP-06 marks a truncated hit description", async () => {
    const payload = textPayload<{ hits: Array<{ name: string; description?: string; descriptionTruncated?: boolean }> }>(
      await dispatchActiveToolCall("hub_find_tools", { query: "hub_find_receipt", scope: "hub", limit: 1 })
    );
    const hit = payload.hits[0]!;
    expect(hit.name).toBe("hub_find_receipt");
    const registered = toolLoader.getEntry("hub_find_receipt")?.description ?? "";
    expect(registered.length).toBeGreaterThan(240);
    expect(hit.descriptionTruncated).toBe(true);
    expect(hit.description).toBe(`${registered.slice(0, 240)}…`);
  });

  it("SP-06 leaves a short description unmarked and uncut", async () => {
    const payload = textPayload<{ hits: Array<{ name: string; description?: string; descriptionTruncated?: boolean }> }>(
      await dispatchActiveToolCall("hub_find_tools", { query: "hub_request_approval", scope: "hub", limit: 1 })
    );
    const hit = payload.hits[0]!;
    expect(hit.name).toBe("hub_request_approval");
    expect(hit.description).toBe(toolLoader.getEntry("hub_request_approval")?.description);
    expect(hit.descriptionTruncated).toBeUndefined();
  });

  /**
   * prland-0923 round 2, review item 5. Every SP-06 relevance defect so far — padding, a
   * namespace word carrying an identifier, verbs vetoing the noun, a read answered with a
   * mutation, client-displayed names vanishing, a receipt lookup standing in for memory search —
   * passed a 4–6 tool fixture and failed only on the REAL inventory. This matrix runs through the
   * real dispatch over every registered hub tool plus the demo catalog, so a future relevance
   * tweak that regresses the real catalog fails here. Each row pins the intended top result or
   * the absence of known-bad results.
   */
  type MatrixRow = {
    query: string;
    top?: string | RegExp;
    everyHit?: RegExp;
    /** Neither a hit nor a disclosed near-miss name. */
    absent?: string[];
    /** Not a hit (so never handed an invokeWith route); may still be a same-noun near-miss name. */
    absentHits?: string[];
    nonEmpty?: boolean;
  };
  const REAL_INVENTORY_MATRIX: MatrixRow[] = [
    { query: "add memory", top: "hub_record_memory", absent: ["hub_delete_memory"], nonEmpty: true },
    { query: "save memory", top: "hub_record_memory", absent: ["hub_delete_memory"], nonEmpty: true },
    {
      // No delete-project tool is registered, so any hit must be one; the unrelated mutations the
      // majority rule once offered must not even be hinted at, and hub_create_project may be named
      // as a same-noun near miss but never handed a route.
      query: "hub_delete_project",
      everyHit: /(delete|remove|archive|disable).*project|project.*(delete|remove|archive|disable)/,
      absent: ["hub_apply_checkpoint_rollback", "hub_patch_document_lines", "hub_grant_owner_elevation", "hub_disable_extension_install"],
      absentHits: ["hub_create_project", "hub.create_project"]
    },
    { query: "mcp__serai__hub_find_tools", top: "hub_find_tools", nonEmpty: true },
    { query: "find memory", top: /memor/, absent: ["hub_find_receipt"], nonEmpty: true },
    { query: "get mode", top: "hub_get_active_mode", absent: ["hub_set_mode", "hub.set_mode", "hub_clear_mode"], nonEmpty: true },
    { query: "image_gen", absent: ["hub_agent_heartbeat"] },
    { query: "receipts", everyHit: /receipt/, nonEmpty: true },
    { query: "members", top: "hub_list_members", everyHit: /member/, nonEmpty: true }
  ];

  it.each(REAL_INVENTORY_MATRIX)("SP-06 real-inventory matrix: $query", async (row) => {
    const before = toolLoader.loadedNames().sort();
    const found = textPayload<{
      hits: Array<{ name: string; invokeWith?: unknown }>;
      relevance?: { nearest: string[] };
    }>(await dispatchActiveToolCall("hub_find_tools", { query: row.query, scope: "all", limit: 10 }));
    const names = found.hits.map((hit) => hit.name);
    const context = `${row.query} -> ${JSON.stringify(names)} nearest=${JSON.stringify(found.relevance?.nearest ?? [])}`;
    if (row.nonEmpty) expect(names.length, context).toBeGreaterThan(0);
    if (typeof row.top === "string") expect(names[0], context).toBe(row.top);
    if (row.top instanceof RegExp) expect(names[0], context).toMatch(row.top);
    if (row.everyHit) for (const name of names) expect(name, context).toMatch(row.everyHit);
    for (const bad of row.absent ?? []) {
      expect(names, context).not.toContain(bad);
      expect(found.relevance?.nearest ?? [], context).not.toContain(bad);
    }
    for (const bad of row.absentHits ?? []) expect(names, context).not.toContain(bad);
    // Search and schema lookup must agree: didYouMean is the head of the same relevance ranking.
    const schema = textPayload<{ error?: string; didYouMean?: string[] }>(
      await dispatchActiveToolCall("hub_get_tool_schema", { name: row.query })
    );
    expect(schema.error, context).toBe("tool_not_found");
    expect(schema.didYouMean, context).toEqual(names.slice(0, 3));
    expect(toolLoader.loadedNames().sort()).toEqual(before);
  });

  /**
   * prland-0923 round 3. Hand-tuning against a handful of rows regressed the real catalog twice, so
   * the ranking is now measured against a labelled corpus FIRST: every round-2 re-review probe plus
   * the rows it flagged, labelled by what each tool actually does
   * (`packages/core/test/fixtures/tool-discovery-corpus.json`, whose description defines the
   * fields). Hard failures: a forbidden or risk-escalating first hit, an empty page where a
   * registered tool serves the ask, a required near miss or top-three tool missing. The top-1 rate
   * is a floor, not an ordering pin: sets of acceptable tools, never exact lists.
   */
  type CorpusRow = {
    query: string;
    intent: "read" | "write" | "remove" | "reversible" | "any";
    acceptTop1: string[];
    acceptTop3?: string[];
    forbidTop1?: string[];
    expectNonEmpty: boolean;
    expectNearMiss?: string[];
  };
  const DISCOVERY_CORPUS = (JSON.parse(readFileSync(
    new URL("../../../packages/core/test/fixtures/tool-discovery-corpus.json", import.meta.url),
    "utf8"
  )) as { queries: CorpusRow[] }).queries;
  // Top-1 hits over the corpus rows that have an acceptTop1 label (256 of them), measured through
  // this same dispatch: round 4 237 (on the 253 rows before the three memory-governed-recall rows:
  // main 171, PR #30 head 167, round 3 218, round 4 234). The floor is a
  // RATCHET (round-3 audit R3-5): the achieved score less two rows of slack, raised with every
  // tuning commit, so a later change cannot quietly give back correct first hits. Lowering it needs
  // the same justification as a label change.
  const CORPUS_TOP1_FLOOR = 235;
  const DESTRUCTIVE_NAME = /(^|[._])(delete|remove|drop|purge|destroy)(_|$)/;

  it("SP-06 labelled corpus: no forbidden first hit, no empty page where a tool exists, top-1 at or above the floor", async () => {
    const catalogRisk = new Map(serverContext.getRuntimeStore().snapshot().tools.map((tool) => [tool.name, tool.riskLevel]));
    const mutating = (hit: { name: string; kind?: string; effect?: string }): boolean =>
      hit.kind === "catalog"
        ? ["write", "external", "destructive"].includes(String(catalogRisk.get(hit.name)))
        : hit.effect !== "read";
    const failures: string[] = [];
    let labelled = 0;
    let correct = 0;
    for (const row of DISCOVERY_CORPUS) {
      const found = textPayload<{
        hits: Array<{ name: string; kind?: string; effect?: string }>;
        relevance?: { nearest: string[] };
      }>(await dispatchActiveToolCall("hub_find_tools", { query: row.query, scope: "all", limit: 10 }));
      const names = found.hits.map((hit) => hit.name);
      const top = found.hits[0];
      const context = `${JSON.stringify(row.query)} -> ${JSON.stringify(names.slice(0, 3))}`;
      if (row.acceptTop1.length > 0) {
        labelled += 1;
        if (top && row.acceptTop1.includes(top.name)) correct += 1;
      }
      if (top && row.forbidTop1?.includes(top.name)) failures.push(`forbidden first hit: ${context}`);
      if (top && row.intent === "read" && mutating(top) && !row.acceptTop1.includes(top.name)) {
        failures.push(`read ask led by a mutation: ${context}`);
      }
      if (top && row.intent === "reversible" && DESTRUCTIVE_NAME.test(top.name)) {
        failures.push(`reversible ask led by a destructive tool: ${context}`);
      }
      if (row.expectNonEmpty && names.length === 0) failures.push(`empty page: ${context}`);
      if (row.acceptTop3 && !names.slice(0, 3).some((name) => row.acceptTop3!.includes(name))) {
        failures.push(`none of ${JSON.stringify(row.acceptTop3)} in the first three: ${context}`);
      }
      const disclosed = [...names, ...(found.relevance?.nearest ?? [])];
      for (const name of row.expectNearMiss ?? []) {
        if (!disclosed.includes(name)) failures.push(`${name} neither a hit nor a near miss: ${context}`);
      }
    }
    expect(failures).toEqual([]);
    expect(labelled).toBe(256);
    expect(correct, `top-1 ${correct}/${labelled}`).toBeGreaterThanOrEqual(CORPUS_TOP1_FLOOR);
  });

  it("runs all six tools-domain read handlers with only their audited facet sets", async () => {
    await dispatchActiveToolCall("hub_load_tools", { domain: "tools" });
    const liveDataset = serverContext.getRuntimeStore().snapshot();
    const originalDataset = structuredClone(liveDataset);
    const sourceDataset = createDemoDataset();
    sourceDataset.tools.push({
      ...sourceDataset.tools[0]!,
      id: "tool_private_to_another_seat",
      name: "aaa.private.other_seat_only"
    });
    sourceDataset.resourceMarkings.push({
      id: "marking_private_other_seat_tool",
      workspaceId: WORKSPACE_ID,
      resourceKind: "tool",
      resourceId: "tool_private_to_another_seat",
      audience: "seat-private",
      seatOwnerId: "user_ayse",
      createdBy: "user_ayse",
      createdAt: "2026-08-31T00:00:00.000Z",
      updatedAt: "2026-08-31T00:00:00.000Z"
    });
    sourceDataset.agentEnrollments.push({
      ...sourceDataset.agentEnrollments[0]!,
      id: "enroll_readonly_demo",
      agentId: "agent_readonly",
      tokenHash: "1111111111111111111111111111111111111111111111111111111111111111",
      tokenPreview: "…c3d4",
      claimedBy: "user_reader",
      metadata: { surface: "cli", connectedVia: "hub connect" }
    });
    const governingHarness = sourceDataset.harnessProfiles.find((profile) =>
      profile.id === "harness_project_agents"
    );
    if (!governingHarness) throw new Error("missing project harness fixture");
    governingHarness.rules = {
      ...governingHarness.rules,
      mode: "standard",
      enforcement: "binding"
    };
    sourceDataset.toolTrustPresets.push(createToolTrustPreset({
      dataset: sourceDataset,
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      actorId: ACTOR_ID,
      actorRole: "owner",
      toolPattern: "*",
      riskLevel: "read",
      decision: "ask_before",
      reason: "Facet-diet mode output fixture.",
      id: "preset_facet_diet_standard_read",
      now: "2026-08-31T00:00:00.000Z",
      metadata: { seraiMode: true, modeName: "standard", modeSlot: "read" }
    }).preset);
    const readonlyToken = createHubToken({
      secret: TOKEN_SIGNING_SECRET,
      userId: "user_reader",
      workspaceId: WORKSPACE_ID,
      actorId: "agent_readonly",
      expiresInSeconds: 900
    }).token;
    const fakeStore = new DietRestrictedFakeStore(liveDataset, sourceDataset);
    const originalPrepareRefresh = serverContext.getRuntimeStoreExtras().prepareRefresh;
    const originalCommitRefresh = serverContext.getRuntimeStoreExtras().commitRefresh;
    const originalToken = process.env.SERAI_HUB_TOKEN;
    serverContext.getRuntimeStoreExtras().prepareRefresh = fakeStore.prepareRefresh;
    serverContext.getRuntimeStoreExtras().commitRefresh = fakeStore.commitRefresh;
    const expected = new Map<string, string[]>([
      ["hub_list_tools", ["kernel", "capabilities", "resourceAudience"]],
      ["hub_get_active_mode", ["kernel", "capabilities", "host"]],
      ["hub_list_modes", ["kernel", "capabilities", "host"]],
      ["hub_list_extension_catalog", ["kernel", "capabilities"]],
      ["hub_check_extension_readiness", ["kernel", "capabilities"]],
      ["hub_acp_descriptor", ["kernel", "capabilities"]]
    ]);

    const payloads = new Map<string, unknown>();
    try {
      for (const [toolName, diet] of expected) {
        process.env.SERAI_HUB_TOKEN = toolName === "hub_list_tools" ? readonlyToken : originalToken;
        fakeStore.resetToKernelOnly();
        fakeStore.prepareRefresh.mockClear();
        fakeStore.commitRefresh.mockClear();
        const input = toolName === "hub_list_tools"
          ? { limit: 100 }
          : toolName === "hub_acp_descriptor"
            ? { surface: "codex", sessionId: "session_skeleton" }
            : {};
        const response = await dispatchActiveToolCall(toolName, input);
        payloads.set(toolName, textPayload<unknown>(response));
        expect(fakeStore.prepareRefresh.mock.calls.slice(0, 2).map((call) => call[1]?.sections), toolName).toEqual([
          ["kernel"],
          diet
        ]);
        expect(fakeStore.commitRefresh.mock.calls.length, toolName).toBeGreaterThanOrEqual(2);
      }
    } finally {
      Object.assign(liveDataset, originalDataset);
      if (originalPrepareRefresh) serverContext.getRuntimeStoreExtras().prepareRefresh = originalPrepareRefresh;
      else delete serverContext.getRuntimeStoreExtras().prepareRefresh;
      if (originalCommitRefresh) serverContext.getRuntimeStoreExtras().commitRefresh = originalCommitRefresh;
      else delete serverContext.getRuntimeStoreExtras().commitRefresh;
      if (originalToken === undefined) delete process.env.SERAI_HUB_TOKEN;
      else process.env.SERAI_HUB_TOKEN = originalToken;
    }

    const listed = payloads.get("hub_list_tools") as {
      tools: Array<{ name: string }>;
    };
    expect(listed.tools.length).toBeGreaterThan(0);
    expect(listed.tools.map((tool) => tool.name)).not.toContain("aaa.private.other_seat_only");

    const activeMode = payloads.get("hub_get_active_mode") as {
      mode?: string;
      enforcement?: string;
      hookEnforcement?: string;
      harnessProfile?: { id: string };
      presets: Array<{ riskLevel?: string; decision: string; expired: boolean }>;
    };
    expect(activeMode).toMatchObject({
      mode: "standard",
      enforcement: "binding",
      hookEnforcement: "binding",
      harnessProfile: { id: "harness_project_agents" }
    });
    expect(activeMode.presets).toEqual(expect.arrayContaining([
      expect.objectContaining({ riskLevel: "read", decision: "ask_before", expired: false })
    ]));
    const listedModes = payloads.get("hub_list_modes") as { active: typeof activeMode };
    expect(listedModes.active).toMatchObject({
      mode: "standard",
      enforcement: "binding",
      hookEnforcement: "binding",
      harnessProfile: { id: "harness_project_agents" }
    });
    expect(listedModes.active.presets).toEqual(expect.arrayContaining([
      expect.objectContaining({ riskLevel: "read", decision: "ask_before", expired: false })
    ]));

    const extensions = payloads.get("hub_list_extension_catalog") as {
      catalog: Array<{ id: string }>;
      installs: Array<{ id: string }>;
      bindings: Array<{ id: string }>;
      activations: Array<{ id: string }>;
      readiness: Array<{ bindingId?: string; toolId?: string }>;
    };
    expect(extensions.catalog.map((entry) => entry.id)).toContain("ext_cat_hub_native");
    expect(extensions.installs.map((entry) => entry.id)).toContain("ext_install_native");
    expect(extensions.bindings.map((entry) => entry.id)).toContain("ext_binding_native_diagnostics");
    expect(extensions.activations.map((entry) => entry.id)).toContain("ext_activation_native_diagnostics");
    expect(extensions.readiness).toEqual(expect.arrayContaining([
      expect.objectContaining({
        bindingId: "ext_binding_native_diagnostics",
        toolId: "tool_ext_diagnostics"
      })
    ]));

    const readiness = payloads.get("hub_check_extension_readiness") as {
      readiness: Array<{ bindingId?: string; toolId?: string }>;
    };
    expect(readiness.readiness).toEqual(expect.arrayContaining([
      expect.objectContaining({
        bindingId: "ext_binding_native_diagnostics",
        toolId: "tool_ext_diagnostics"
      })
    ]));

    const acp = payloads.get("hub_acp_descriptor") as {
      decision: string;
      requiredAction?: string;
      plan?: { tool: { name: string; riskLevel: string; requiresApproval: boolean } };
      receipt: { toolName: string; riskLevel: string; status: string };
    };
    expect(acp).toMatchObject({
      decision: "needs_approval",
      requiredAction: "request_approval",
      plan: {
        tool: {
          name: "hub.acp_descriptor",
          riskLevel: "write",
          requiresApproval: true
        }
      },
      receipt: {
        toolName: "hub_invoke_tool",
        riskLevel: "write",
        status: "blocked"
      }
    });
  });
});
