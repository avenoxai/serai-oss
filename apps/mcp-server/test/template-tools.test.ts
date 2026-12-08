import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHubToken } from "@serai/core";

const SECRET = "template-tools-test-jwt-secret-not-real";
const SCOPE = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex"
};

function manifest(id = "mcp-template-proof") {
  return {
    version: "serai.template.v1" as const,
    id,
    templateVersion: "1.0.0",
    displayName: "MCP Template Proof",
    description: "Proves the deferred MCP template surface.",
    targetSurfaces: ["mcp" as const],
    soul: {
      name: "MCP Template Soul",
      summary: "A precise template test persona.",
      body: "Plan carefully and preserve receipts."
    }
  };
}

function parse(response: { content: Array<{ text: string }> }): any {
  return JSON.parse(response.content[0]!.text);
}

describe("template MCP tools", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-15T01:00:00.000Z"));
    vi.stubEnv("SERAI_RUNTIME_MODE", "demo");
    vi.stubEnv("SERAI_STORE_PATH", "");
    vi.stubEnv("SUPABASE_URL", "");
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "");
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "");
    vi.stubEnv("SERAI_HUB_TOKEN_SECRET", "");
    vi.stubEnv("SUPABASE_JWT_SECRET", "");
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  async function surface() {
    const context = await import("../src/server-context.js");
    const { registerTemplatesTools } = await import("../src/tools/templates.js");
    registerTemplatesTools();
    const invoke = async (name: string, input: Record<string, unknown>) => {
      const handler = context.toolLoader.getEntry(name)?.handler;
      expect(handler, `tool ${name} is not registered`).toBeDefined();
      return parse(await handler!(input));
    };
    return { ...context, invoke };
  }

  it("registers the complete template set in one deferred domain", async () => {
    const { toolLoader } = await surface();
    expect(toolLoader.domainNames("templates").sort()).toEqual([
      "hub_import_agent_template",
      "hub_install_agent_template",
      "hub_list_agent_templates",
      "hub_plan_agent_template_install",
      "hub_show_agent_template",
      "hub_template_status"
    ]);
  });

  it("returns a non-retryable scoped miss for an absent template at the stdio boundary", async () => {
    vi.useRealTimers();
    const repoRoot = realpathSync(mkdtempSync(join(tmpdir(), "serai-template-miss-")));
    mkdirSync(join(repoRoot, ".git"));
    mkdirSync(join(repoRoot, ".serai"));
    writeFileSync(join(repoRoot, ".serai", "config.json"), JSON.stringify({
      workspace: SCOPE.workspaceId,
      project: SCOPE.projectId,
      schemaVersion: 1
    }));
    vi.stubEnv("SERAI_MCP_NO_AUTOSTART", "1");
    vi.stubEnv("SERAI_AUTH_MODE", "demo");
    vi.stubEnv("SERAI_REPO_ROOT", repoRoot);

    let client: Client | undefined;
    let server: { connect(transport: unknown): Promise<void>; close(): Promise<void> } | undefined;
    try {
      const context = await import("../src/server-context.js");
      await import("../src/index.js");
      server = context.server;
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      await server.connect(serverTransport);
      client = new Client({ name: "template-miss-test", version: "1.0.0" });
      await client.connect(clientTransport);

      const response = await client.callTool({
        name: "hub_call",
        arguments: {
          tool: "hub_show_agent_template",
          input: { ...SCOPE, slug: "absent-template" }
        }
      });

      expect(response.isError).toBe(true);
      expect(response.structuredContent).toMatchObject({
        code: "RESOURCE_NOT_IN_SCOPE",
        retryable: false
      });
    } finally {
      await client?.close();
      await server?.close();
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  it("imports, lists, shows, plans, installs, and reports status", async () => {
    const { invoke } = await surface();
    const imported = await invoke("hub_import_agent_template", {
      ...SCOPE,
      manifest: manifest(),
      publish: true
    });
    expect(imported.template).toMatchObject({ slug: "mcp-template-proof", status: "published" });
    expect(imported.receipt.toolName).toBe("hub_import_agent_template");

    const listed = await invoke("hub_list_agent_templates", SCOPE);
    expect(listed.templates).toContainEqual(expect.objectContaining({
      slug: "mcp-template-proof",
      templateVersion: "1.0.0",
      targetSurfaces: ["mcp"]
    }));

    const shown = await invoke("hub_show_agent_template", { ...SCOPE, slug: "mcp-template-proof" });
    expect(shown.version.manifest.soul.name).toBe("MCP Template Soul");
    expect(shown.install).toBeUndefined();

    const plan = await invoke("hub_plan_agent_template_install", { ...SCOPE, slug: "mcp-template-proof" });
    expect(plan.status).toBe("ready");
    expect(plan.steps).toContainEqual(expect.objectContaining({ kind: "soul", action: "create" }));

    const installed = await invoke("hub_install_agent_template", { ...SCOPE, slug: "mcp-template-proof" });
    expect(installed.install.status).toBe("installed");
    expect(installed.receipt.toolName).toBe("hub_install_agent_template");

    const status = await invoke("hub_template_status", { ...SCOPE, slug: "mcp-template-proof" });
    expect(status).toMatchObject({ status: "installed", install: { status: "installed" } });

  });

  it("parses YAML and rejects raw credential material before persistence", async () => {
    const { invoke, getRuntimeStore } = await surface();
    const runtimeStore = getRuntimeStore();
    const yaml = [
      "version: serai.template.v1",
      "id: yaml-template-proof",
      "templateVersion: 1.0.0",
      "displayName: YAML Template Proof",
      "description: YAML import path",
      "targetSurfaces:",
      "  - mcp"
    ].join("\n");
    const imported = await invoke("hub_import_agent_template", { ...SCOPE, source: yaml, format: "yaml" });
    expect(imported.template.slug).toBe("yaml-template-proof");

    const count = runtimeStore.snapshot().agentTemplates.length;
    await expect(invoke("hub_import_agent_template", {
      ...SCOPE,
      manifest: {
        ...manifest("raw-secret-template"),
        connections: [{
          catalogEntrySlug: "github-composio",
          credentials: { provider: { credentialRef: "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx" } }
        }]
      }
    })).rejects.toThrow(/Invalid agent template manifest|vault:\/\/|secret/i);
    expect(runtimeStore.snapshot().agentTemplates).toHaveLength(count);
  });

  it("derives workspace and actor from a verified hub token", async () => {
    vi.stubEnv("SERAI_HUB_TOKEN_SECRET", SECRET);
    const { invoke } = await surface();
    const token = createHubToken({
      secret: SECRET,
      userId: "user_avenox",
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      actorId: SCOPE.actorId,
      expiresInSeconds: 900
    }).token;

    const imported = await invoke("hub_import_agent_template", {
      hubToken: token,
      manifest: manifest("token-scoped-template")
    });
    expect(imported.template).toMatchObject({
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      slug: "token-scoped-template"
    });
    expect(imported.version.createdBy).toBe(SCOPE.actorId);
  });

  it("classifies a missing acting actor ACTOR_REQUIRED like every other governed tool", async () => {
    vi.stubEnv("SERAI_HUB_TOKEN_SECRET", SECRET);
    const { invoke, mcpToolError, getRuntimeStore } = await surface();
    const { classifyMcpError } = await import("../src/errors.js");
    const token = createHubToken({
      secret: SECRET,
      userId: "user_avenox",
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      expiresInSeconds: 900
    }).token;
    const before = structuredClone(getRuntimeStore().snapshot());
    const failure = await invoke("hub_show_agent_template", { hubToken: token, slug: "any-template" }).then(() => undefined, (error: unknown) => error);

    expect(failure).toBeInstanceOf(Error);
    expect(classifyMcpError(failure)).toBe("ACTOR_REQUIRED");
    const response = mcpToolError(failure, "hub_show_agent_template");
    expect(response.isError).toBe(true);
    expect(response.structuredContent).toMatchObject({
      ok: false,
      code: "ACTOR_REQUIRED",
      message: "actorId is required for agent template tools (pass actorId or a hub token bound to an actor).",
      retryable: false
    });
    expect(response.content[0]!.text).toBe(response.structuredContent.message);
    expect(getRuntimeStore().snapshot()).toEqual(before);
  });

  it("requires exactly one import source and an admin-capable actor for mutations", async () => {
    const { invoke, getRuntimeStore } = await surface();
    const runtimeStore = getRuntimeStore();
    await expect(invoke("hub_import_agent_template", {
      ...SCOPE,
      manifest: manifest("ambiguous-template"),
      source: JSON.stringify(manifest("ambiguous-template"))
    })).rejects.toThrow(/exactly one/);

    const before = runtimeStore.snapshot().agentTemplates.length;
    await expect(invoke("hub_import_agent_template", {
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      actorId: "agent_readonly",
      manifest: manifest("viewer-template")
    })).rejects.toThrow(/owner or admin/);
    expect(runtimeStore.snapshot().agentTemplates).toHaveLength(before);
  });
});
