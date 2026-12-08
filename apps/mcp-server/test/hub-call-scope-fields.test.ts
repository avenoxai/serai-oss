import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createHubToken } from "@serai/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Under TOKEN AUTH the published tool schema strips SERVER_SCOPE_KEYS
 * (workspaceId/actorId/hubToken) — the server derives them from the verified claims and the
 * MCP SDK's z.object() silently drops them from the handler input. The hub_call
 * unsupported-field gate builds its allowlist from that published schema, so an agent that
 * still passes its own `workspaceId` — previously harmless and ignored — started getting a
 * hard `invalid_tool_input` / `unsupported_field`.
 *
 * These tests pin the token-auth shape specifically: STRIP_SERVER_SCOPE is a module-level
 * const (`hubTokenAuthIsRequired()` at import time), so the env must be in place before
 * server-context is imported. The sibling hub-call.test.ts runs token-less
 * (SERAI_AUTH_MODE=demo), where nothing is stripped and this gate cannot regress.
 */

// Deliberately NOT secret-shaped: only its presence matters (it flips hubTokenAuthIsRequired).
const TOKEN_SIGNING_SECRET = "unit-test-hub-token-signing-material-not-a-credential";
const WORKSPACE_ID = "ws_demo";
const ACTOR_ID = "agent_codex";

function textPayload<T>(response: { content: Array<{ type: string; text?: string }> }): T {
  const text = response.content.find((item) => item.type === "text")?.text;
  return JSON.parse(String(text)) as T;
}

async function tokenAuthServerContext() {
  const context = await import("../src/server-context.js");
  const { ensureDomainModule } = await import("../src/domain-modules.js");
  await ensureDomainModule("scratchpad");
  await ensureDomainModule("tools"); // hub_call itself lives in the "tools" domain.
  // Activate the target domain, or hub_call short-circuits with `tool_not_active` before
  // the unsupported-field gate ever runs — which would make these tests pass vacuously.
  await context.dispatchActiveToolCall("hub_load_tools", { domain: "scratchpad" });
  return context;
}

async function callThroughSdk(
  context: Awaited<ReturnType<typeof tokenAuthServerContext>>,
  name: string,
  args: Record<string, unknown>
) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await context.server.connect(serverTransport);
  const client = new Client({ name: "scope-fields-test", version: "1.0.0" });
  await client.connect(clientTransport);
  try {
    return await client.callTool({ name, arguments: args });
  } finally {
    await client.close();
    await context.server.close();
  }
}

describe("hub_call unsupported-field gate under token auth", () => {
  let repoRoot: string;

  beforeEach(() => {
    // A scoped mutation checks the repo binding, so point it at a temp checkout bound to
    // the demo scope rather than this worktree's real .serai/config.json.
    repoRoot = mkdtempSync(join(tmpdir(), "serai-hub-call-scope-"));
    mkdirSync(join(repoRoot, ".git"));
    mkdirSync(join(repoRoot, ".serai"));
    writeFileSync(join(repoRoot, ".serai", "config.json"), JSON.stringify({
      workspace: WORKSPACE_ID,
      project: "proj_serai",
      schemaVersion: 1
    }));

    vi.resetModules();
    vi.stubEnv("SERAI_REPO_ROOT", repoRoot);
    vi.stubEnv("SERAI_MCP_NO_AUTOSTART", "1");
    vi.stubEnv("SERAI_RUNTIME_MODE", "demo");
    vi.stubEnv("SERAI_STORE_PATH", "");
    vi.stubEnv("SUPABASE_URL", "");
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "");
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "");
    vi.stubEnv("SUPABASE_JWT_SECRET", "");
    // Configures token auth => hubTokenAuthIsRequired() === true => STRIP_SERVER_SCOPE.
    vi.stubEnv("SERAI_HUB_TOKEN_SECRET", TOKEN_SIGNING_SECRET);
    vi.stubEnv("SERAI_HUB_TOKEN", createHubToken({
      secret: TOKEN_SIGNING_SECRET,
      userId: "user_avenox",
      workspaceId: WORKSPACE_ID,
      actorId: ACTOR_ID,
      expiresInSeconds: 900
    }).token);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
    rmSync(repoRoot, { recursive: true, force: true });
  });

  it("strips the server scope keys from the published schema", async () => {
    const { STRIP_SERVER_SCOPE, toolLoader } = await tokenAuthServerContext();
    const { publishToolSchema, SERVER_SCOPE_KEYS } = await import("../src/published-schema.js");

    expect(STRIP_SERVER_SCOPE, "this suite is meaningless without token auth").toBe(true);
    const entry = toolLoader.getEntry("hub_scratchpad_write");
    if (!entry) throw new Error("hub_scratchpad_write is not registered");
    const published = publishToolSchema("hub_scratchpad_write", entry.inputSchema, { stripScope: true });
    for (const key of SERVER_SCOPE_KEYS) {
      expect(Object.keys(published)).not.toContain(key);
    }
  });

  it("strips projectId at all four bound publication sites while runtime schemas keep it", async () => {
    const context = await tokenAuthServerContext();
    context.toolLoader.loadDomain("tools");
    const targetName = "hub_scratchpad_write";
    const targetEntry = context.toolLoader.getEntry(targetName);
    if (!targetEntry) throw new Error(`${targetName} is not registered`);
    expect(targetEntry.inputSchema).toHaveProperty("projectId");

    const stableDefinition = context.getPublishedToolDefinition(targetName);
    expect(stableDefinition?.inputSchema.properties).not.toHaveProperty("projectId");

    const source = readFileSync(new URL("../src/server-context.ts", import.meta.url), "utf8");
    const materialize = source.match(/export function materializeTool\([\s\S]*?\n}\n\nfunction unmaterializeTool/)?.[0] ?? "";
    expect(materialize).toContain("stripProject: BOUND_FILESYSTEM_SERVER");

    const found = textPayload<{
      hits: Array<{ name: string; inputSchema?: { properties?: Record<string, unknown> } }>;
    }>(await context.dispatchActiveToolCall("hub_find_tools", {
      query: targetName,
      scope: "hub",
      includeSchema: true
    }));
    expect(found.hits.find((hit) => hit.name === targetName)?.inputSchema?.properties)
      .not.toHaveProperty("projectId");

    const described = textPayload<{ inputSchema: { properties?: Record<string, unknown> } }>(
      await context.dispatchActiveToolCall("hub_get_tool_schema", { name: targetName })
    );
    expect(described.inputSchema.properties).not.toHaveProperty("projectId");
  });

  it("accepts a stripped server-scope key instead of rejecting it as unsupported", async () => {
    const { dispatchActiveToolCall } = await tokenAuthServerContext();

    const response = await dispatchActiveToolCall("hub_call", {
      tool: "hub_scratchpad_write",
      input: {
        // The agent supplies its own scope. The server derives scope from the token and the
        // SDK strips these keys — so they must be IGNORED, never rejected.
        workspaceId: WORKSPACE_ID,
        actorId: ACTOR_ID,
        projectId: "proj_serai",
        surface: "codex",
        body: "server scope keys must not be rejected"
      }
    });

    const payload = textPayload<{
      error?: string;
      note?: { body?: string };
      rejectedFields?: Array<{ field: string; code: string }>;
    }>(response);
    // The call must actually SUCCEED, not merely fail with a different code — otherwise
    // this passes vacuously on any unrelated error (e.g. tool_not_active).
    expect(payload.error).toBeUndefined();
    expect(payload.note?.body).toBe("server scope keys must not be rejected");
    expect(JSON.stringify(payload)).not.toContain("unsupported_field");
  });

  it("still rejects a genuinely unknown field alongside a stripped scope key", async () => {
    const { dispatchActiveToolCall } = await tokenAuthServerContext();

    const response = await dispatchActiveToolCall("hub_call", {
      tool: "hub_scratchpad_write",
      input: {
        workspaceId: WORKSPACE_ID,
        projectId: "proj_serai",
        surface: "codex",
        boddy: "a typo must still be caught"
      }
    });

    const payload = textPayload<{
      error: string;
      rejectedFields: Array<{ field: string; code: string }>;
    }>(response);
    expect(payload.error).toBe("invalid_tool_input");
    expect(payload.rejectedFields).toContainEqual(
      expect.objectContaining({ field: "boddy", code: "unsupported_field" })
    );
    // The scope keys the server strips are never named as rejected fields.
    expect(payload.rejectedFields.map((item) => item.field)).not.toContain("workspaceId");
    expect(payload.rejectedFields.map((item) => item.field)).not.toContain("actorId");
  });

  it("normalizes the injected project alias before a repo-bound hub_list_tools dispatch", async () => {
    const { dispatchActiveToolCall, getRuntimeStoreExtras, toolLoader } = await tokenAuthServerContext();
    const runtimeStoreExtras = getRuntimeStoreExtras();
    const warmedProjectRefs = new Set<string>();
    const resolveRuntimeId = vi.fn((value: string | undefined) => {
      if (value === "serai" && warmedProjectRefs.has(value)) return "proj_serai";
      if (value === "other-project" && warmedProjectRefs.has(value)) return "proj_avenoxos";
      return value;
    });
    const realScopeExists = runtimeStoreExtras.scopeExists!.bind(runtimeStoreExtras);
    const scopeExists = vi.fn(async ({
      workspaceId,
      projectId
    }: { workspaceId: string; projectId?: string }) => {
      if (workspaceId === WORKSPACE_ID && (projectId === "serai" || projectId === "other-project")) {
        warmedProjectRefs.add(projectId);
        return true;
      }
      return realScopeExists({ workspaceId, projectId });
    });
    Object.defineProperty(runtimeStoreExtras, "resolveRuntimeId", {
      configurable: true,
      value: resolveRuntimeId
    });
    Object.defineProperty(runtimeStoreExtras, "scopeExists", {
      configurable: true,
      value: scopeExists
    });
    toolLoader.loadDomain("tools");

    const response = await dispatchActiveToolCall("hub_call", {
      tool: "hub_list_tools",
      input: {
        projectId: "serai",
        surface: "codex",
        limit: 5
      }
    });
    const payload = textPayload<{
      error?: string;
      returned?: number;
      tools?: Array<{ name: string }>;
    }>(response);
    expect(payload.error).toBeUndefined();
    expect(payload.returned).toBeGreaterThan(0);
    expect(payload.tools).toEqual(expect.any(Array));
    expect(resolveRuntimeId).toHaveBeenCalledWith("serai");
    expect(scopeExists).toHaveBeenCalledWith({
      workspaceId: WORKSPACE_ID,
      projectId: "serai"
    });

    await expect(dispatchActiveToolCall("hub_call", {
      tool: "hub_list_tools",
      input: {
        projectId: "other-project",
        surface: "codex"
      }
    })).rejects.toThrow(/Repository binding project mismatch/);
  });

  it.each([
    ["unknown alias", async () => false],
    ["probe failure", async () => { throw new Error("transient lookup failure"); }]
  ])("returns a typed bound-project envelope for %s", async (_case, probe) => {
    const context = await tokenAuthServerContext();
    context.toolLoader.loadDomain("tools");
    Object.defineProperty(context.getRuntimeStoreExtras(), "scopeExists", {
      configurable: true,
      value: vi.fn(probe)
    });

    const response = await callThroughSdk(context, "hub_call", {
      tool: "hub_list_tools",
      input: { projectId: "missing-project", surface: "codex" }
    });
    const payload = response.structuredContent as {
      error?: string;
      code?: string;
      guidance?: string;
    };

    expect(response.isError).toBe(true);
    expect(payload).toMatchObject({
      error: "mcp_scope_mismatch",
      code: "REPO_BINDING_MISMATCH",
      boundProjectId: "proj_serai",
      requestedProjectId: "missing-project",
      guidance: expect.stringMatching(/Requested project missing-project.*project proj_serai/)
    });
    expect(payload.guidance).not.toMatch(/hub doctor/i);
  });

  it("attributes a failed repository alias probe to the binding", async () => {
    writeFileSync(join(repoRoot, ".serai", "config.json"), JSON.stringify({
      workspace: WORKSPACE_ID, project: "serai", schemaVersion: 1
    }));
    const context = await tokenAuthServerContext();
    context.toolLoader.loadDomain("tools");
    Object.defineProperty(context.getRuntimeStoreExtras(), "scopeExists", {
      configurable: true,
      value: vi.fn(async ({ projectId }: { projectId?: string }) => projectId !== "serai")
    });

    const response = await callThroughSdk(context, "hub_call", {
      tool: "hub_list_tools",
      input: { surface: "codex" }
    });
    const payload = response.structuredContent as Record<string, unknown>;
    expect(response.isError).toBe(true);
    expect(payload).toMatchObject({ error: "mcp_scope_mismatch", boundProjectId: "serai" });
    expect(payload.requestedProjectId).toBeUndefined();
    expect(payload.guidance).toMatch(/binding.*hub doctor/i);
  });

  it("skips the alias oracle for canonical project ids", async () => {
    const context = await tokenAuthServerContext();
    context.toolLoader.loadDomain("tools");
    const scopeExists = vi.fn(async () => true);
    Object.defineProperty(context.getRuntimeStoreExtras(), "scopeExists", {
      configurable: true,
      value: scopeExists
    });

    const response = await context.dispatchActiveToolCall("hub_call", {
      tool: "hub_list_tools",
      input: { projectId: "proj_serai", surface: "codex", limit: 1 }
    });

    expect(textPayload<{ returned: number }>(response).returned).toBeGreaterThan(0);
    // The alias pre-probe is skipped. resolveEffectiveMcpScope still performs its
    // one canonical durable-existence check after authentication.
    expect(scopeExists).toHaveBeenCalledOnce();
    expect(scopeExists).toHaveBeenCalledWith({ workspaceId: WORKSPACE_ID, projectId: "proj_serai" });
  });

  it("normalizes authBinding-derived aliases before re-applying the repository binding", async () => {
    const context = await tokenAuthServerContext();
    const warmed = new Set<string>();
    Object.defineProperty(context.getRuntimeStoreExtras(), "resolveRuntimeId", {
      configurable: true,
      value: vi.fn((value: string | undefined) => value === "serai" && warmed.has(value) ? "proj_serai" : value)
    });
    Object.defineProperty(context.getRuntimeStoreExtras(), "scopeExists", {
      configurable: true,
      value: vi.fn(async ({ projectId }: { projectId?: string }) => {
        if (projectId === "serai") warmed.add(projectId);
        return projectId === "serai" || projectId === "proj_serai";
      })
    });
    const handler = vi.fn(async (input: Record<string, unknown>) => context.jsonResponse({ projectId: input.projectId }));

    const result = await context.executeToolEntry("hub_ingest_harness_run_report", {
      description: "authBinding alias probe",
      inputSchema: {},
      handler,
      options: {
        authBinding: () => ({ workspaceId: WORKSPACE_ID, projectId: "serai", actorId: ACTOR_ID })
      }
    }, {});

    expect(textPayload<{ projectId: string }>(result).projectId).toBe("proj_serai");
    expect(handler).toHaveBeenCalledOnce();
  });

  it("normalizes a session-start project alias through executeToolEntry", async () => {
    const context = await tokenAuthServerContext();
    const warmed = new Set<string>();
    Object.defineProperty(context.getRuntimeStoreExtras(), "resolveRuntimeId", {
      configurable: true,
      value: vi.fn((value: string | undefined) => value === "serai" && warmed.has(value) ? "proj_serai" : value)
    });
    Object.defineProperty(context.getRuntimeStoreExtras(), "scopeExists", {
      configurable: true,
      value: vi.fn(async ({ projectId }: { projectId?: string }) => {
        if (projectId === "serai") warmed.add(projectId);
        return projectId === "serai" || projectId === "proj_serai";
      })
    });
    const handler = vi.fn(async (input: Record<string, unknown>) => context.jsonResponse({ projectId: input.projectId }));

    const result = await context.executeToolEntry("hub_session_start", {
      description: "session alias probe",
      inputSchema: {},
      handler,
      options: {}
    }, { projectId: "serai", surface: "codex" });

    expect(textPayload<{ projectId: string }>(result).projectId).toBe("proj_serai");
    expect(handler).toHaveBeenCalledOnce();
  });

  it("normalizes slug-valued workspace and project bindings against canonical token scope", async () => {
    writeFileSync(join(repoRoot, ".serai", "config.json"), JSON.stringify({
      workspace: "northwind",
      project: "serai",
      schemaVersion: 1
    }));
    const context = await tokenAuthServerContext();
    const warmed = new Set<string>();
    Object.defineProperty(context.getRuntimeStoreExtras(), "resolveRuntimeId", {
      configurable: true,
      value: vi.fn((value: string | undefined) => {
        if (value === "northwind" && warmed.has(value)) return WORKSPACE_ID;
        if (value === "serai" && warmed.has(value)) return "proj_serai";
        return value;
      })
    });
    Object.defineProperty(context.getRuntimeStoreExtras(), "scopeExists", {
      configurable: true,
      value: vi.fn(async ({ workspaceId, projectId }: { workspaceId: string; projectId?: string }) => {
        if (workspaceId === "northwind" && projectId === undefined) {
          warmed.add("northwind");
          return true;
        }
        if ((workspaceId === WORKSPACE_ID || workspaceId === "northwind") && projectId === "serai") {
          warmed.add("serai");
          return true;
        }
        if (workspaceId === WORKSPACE_ID && projectId === "proj_serai") return true;
        return false;
      })
    });
    const handler = vi.fn(async (input: Record<string, unknown>) => context.jsonResponse({
      workspaceId: input.workspaceId,
      projectId: input.projectId
    }));

    const result = await context.executeToolEntry("hub_session_start", {
      description: "binding alias probe",
      inputSchema: {},
      handler,
      options: {}
    }, { workspaceId: WORKSPACE_ID, projectId: "proj_serai", surface: "codex" });

    expect(textPayload<{ workspaceId: string; projectId: string }>(result)).toEqual({
      workspaceId: WORKSPACE_ID,
      projectId: "proj_serai"
    });
    expect(handler).toHaveBeenCalledOnce();
  });
});
