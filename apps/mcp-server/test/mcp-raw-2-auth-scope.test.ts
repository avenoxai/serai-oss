import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDemoDataset, createHubToken } from "@serai/core";

const SECRET = "test-jwt-secret-value-not-real";

function parseToolResponse<T>(response: { content: Array<{ text: string }> }): T {
  return JSON.parse(response.content[0]!.text) as T;
}

function demoScope() {
  const dataset = createDemoDataset();
  const actor = dataset.actors.find((item) => item.id === "agent_codex");
  const project = dataset.projects.find((item) => item.id === "proj_serai");
  if (!actor || !project) throw new Error("demo dataset is missing the codex actor or Serai project");
  return { actor, project, workspaceId: actor.workspaceId, projectId: project.id };
}

function mintToken(workspaceId: string, actorId: string): string {
  return createHubToken({
    secret: SECRET,
    userId: "user_avenox",
    workspaceId,
    actorId,
    expiresInSeconds: 900
  }).token;
}

function recipeManifest() {
  return {
    version: "serai.recipe.v1",
    title: "MCP Recipe Parity",
    description: "MCP recipe import/export parity smoke.",
    purpose: "Prove MCP recipe import and export preserve manifest shape.",
    params: [{ name: "branch", type: "string", required: true }],
    requiredTools: [],
    approvalPolicy: { mode: "inherit" },
    receiptPolicy: { mode: "standard", required: true },
    retryPolicy: { maxAttempts: 1 },
    targetSurfaces: ["mcp", "codex"],
    steps: [{ id: "load", title: "Load context", type: "context" }]
  };
}

async function loadHandler(register: () => void, name: string) {
  const context = await import("../src/server-context.js");
  register();
  const handler = context.toolLoader.getEntry(name)?.handler;
  expect(handler, `tool ${name} is not registered`).toBeDefined();
  return { context, handler: handler! };
}

describe("mcp-raw-2 handlers derive scope from hub-token auth", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-03-01T00:00:00Z"));
    vi.stubEnv("SERAI_RUNTIME_MODE", "demo");
    vi.stubEnv("SERAI_STORE_PATH", "");
    vi.stubEnv("SUPABASE_URL", "");
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "");
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "");
    vi.stubEnv("SERAI_HUB_TOKEN_SECRET", SECRET);
    vi.stubEnv("SERAI_HUB_TOKEN", "");
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("hub_list_pending_approvals reads pending approvals from the token workspace", async () => {
    const scope = demoScope();
    const token = mintToken(scope.workspaceId, scope.actor.id);
    const { registerApprovalsTools } = await import("../src/tools/approvals.js");
    const { handler } = await loadHandler(registerApprovalsTools, "hub_list_pending_approvals");

    const response = await handler({ hubToken: token, projectId: scope.projectId });
    const parsed = parseToolResponse<{ approvals: Array<{ id: string; workspaceId: string; actorId: string }> }>(response);

    expect(parsed.approvals).toContainEqual(expect.objectContaining({
      id: "approval_github_push",
      workspaceId: scope.workspaceId,
      actorId: scope.actor.id
    }));
  });

  it("hub_list_extension_catalog reads extension rows from the token workspace", async () => {
    const scope = demoScope();
    const token = mintToken(scope.workspaceId, scope.actor.id);
    const { registerToolsTools } = await import("../src/tools/tools.js");
    const { handler } = await loadHandler(registerToolsTools, "hub_list_extension_catalog");

    const response = await handler({ hubToken: token, projectId: scope.projectId });
    const parsed = parseToolResponse<{
      installs: Array<{ id: string; workspaceId: string }>;
      bindings: Array<{ id: string; workspaceId: string; projectId?: string }>;
    }>(response);

    expect(parsed.installs).toContainEqual(expect.objectContaining({
      id: "ext_install_native",
      workspaceId: scope.workspaceId
    }));
    expect(parsed.bindings).toContainEqual(expect.objectContaining({
      id: "ext_binding_native_diagnostics",
      workspaceId: scope.workspaceId,
      projectId: scope.projectId
    }));
  });

  it("hub_list_seat_profiles reads crew profiles from the token workspace", async () => {
    const scope = demoScope();
    const token = mintToken(scope.workspaceId, scope.actor.id);
    const { registerCrewTools } = await import("../src/tools/crew.js");
    const { handler } = await loadHandler(registerCrewTools, "hub_list_seat_profiles");

    const response = await handler({ hubToken: token, projectId: scope.projectId });
    const parsed = parseToolResponse<{ profiles: Array<{ id: string; workspaceId: string }> }>(response);

    expect(parsed.profiles.map((profile) => profile.id)).toEqual(expect.arrayContaining(["seat_avenox", "seat_ayse"]));
    expect(parsed.profiles.every((profile) => profile.workspaceId === scope.workspaceId)).toBe(true);
  });

  it("hub_list_recipes reads workflow recipes from the token workspace", async () => {
    const scope = demoScope();
    const token = mintToken(scope.workspaceId, scope.actor.id);
    const { registerWorkflowsTools } = await import("../src/tools/workflows.js");
    const { handler } = await loadHandler(registerWorkflowsTools, "hub_list_recipes");

    const response = await handler({ hubToken: token, projectId: scope.projectId, surface: "codex" });
    const parsed = parseToolResponse<{ recipes: Array<{ id: string; slug: string }> }>(response);

    expect(parsed.recipes).toContainEqual(expect.objectContaining({
      id: "recipe_release_review",
      slug: "governed-release-review"
    }));
  });

  it("hub_import_recipe and hub_export_recipe round-trip a recipe projection in token scope", async () => {
    const scope = demoScope();
    const token = mintToken(scope.workspaceId, scope.actor.id);
    const { registerWorkflowsTools } = await import("../src/tools/workflows.js");
    const { context, handler: importHandler } = await loadHandler(registerWorkflowsTools, "hub_import_recipe");
    const exportHandler = context.toolLoader.getEntry("hub_export_recipe")?.handler;
    expect(exportHandler, "hub_export_recipe is not registered").toBeDefined();

    const importedResponse = await importHandler({
      hubToken: token,
      projectId: scope.projectId,
      manifest: recipeManifest(),
      publish: true
    });
    const imported = parseToolResponse<{
      recipe: { id: string; slug: string; title: string };
      version: { id: string; versionNumber: number; status: string; manifest: { title: string } };
      receipt: { toolName: string; workspaceId: string; projectId?: string; actorId: string };
    }>(importedResponse);

    expect(imported.recipe).toMatchObject({
      slug: "mcp-recipe-parity",
      title: "MCP Recipe Parity"
    });
    expect(imported.version.status).toBe("published");
    expect(imported.receipt).toMatchObject({
      toolName: "hub_import_recipe",
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      actorId: scope.actor.id
    });

    const exportedResponse = await exportHandler!({
      hubToken: token,
      projectId: scope.projectId,
      slug: "mcp-recipe-parity",
      format: "json"
    });
    const exported = parseToolResponse<{ format: string; projection: string }>(exportedResponse);
    const exportedManifest = JSON.parse(exported.projection) as { title: string; steps: Array<{ id: string }> };

    expect(exported.format).toBe("json");
    expect(exportedManifest.title).toBe("MCP Recipe Parity");
    expect(exportedManifest.steps).toEqual([{ id: "load", title: "Load context", type: "context" }]);

    const reimportedResponse = await importHandler({
      hubToken: token,
      projectId: scope.projectId,
      source: exported.projection,
      format: "json",
      publish: true
    });
    const reimported = parseToolResponse<{
      recipe: { id: string; slug: string };
      version: { versionNumber: number; manifest: { title: string } };
    }>(reimportedResponse);

    expect(reimported.recipe).toMatchObject({
      id: imported.recipe.id,
      slug: imported.recipe.slug
    });
    expect(reimported.version.versionNumber).toBe(imported.version.versionNumber + 1);
    expect(reimported.version.manifest).toEqual(exportedManifest);
  });
});
