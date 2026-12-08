import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createDemoDataset, importRecipeOnStore, InMemoryHubStore } from "@serai/core";
import type { TunnelOAuthConfig } from "../src/oauth.js";

const SCOPE = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex"
};

const manifest = {
  version: "serai.recipe.v1",
  title: "Input contract",
  description: "Recipe validation input contract",
  purpose: "Pin exactly one representation",
  params: [],
  retryPolicy: { maxAttempts: 1 },
  steps: [{ id: "validate", title: "Validate", type: "manual" }]
};

describe("hub_validate_recipe input contract", () => {
  beforeEach(() => {
    vi.stubEnv("SERAI_RUNTIME_MODE", "demo");
    vi.stubEnv("SERAI_STORE_PATH", "");
    vi.stubEnv("SUPABASE_URL", "");
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "");
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "");
    vi.stubEnv("SERAI_HUB_TOKEN_SECRET", "");
    vi.stubEnv("SUPABASE_JWT_SECRET", "");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  async function surface() {
    const context = await import("../src/server-context.js");
    const { registerWorkflowsTools } = await import("../src/tools/workflows.js");
    registerWorkflowsTools();
    const handler = context.toolLoader.getEntry("hub_validate_recipe")!.handler;
    return { context, handler };
  }

  it.each([
    ["both", { manifest: { ...manifest, version: "definitely.invalid" }, source: JSON.stringify(manifest), format: "json" }],
    ["neither", {}]
  ])("rejects %s representations as INVALID_TOOL_INPUT", async (_case, input) => {
    const { context, handler } = await surface();
    let error: unknown;
    try {
      await handler({ ...SCOPE, ...input });
    } catch (caught) {
      error = caught;
    }

    const response = context.mcpToolError(error, "hub_validate_recipe");
    expect(response.isError).toBe(true);
    expect(response.structuredContent).toMatchObject({ code: "INVALID_TOOL_INPUT" });
  });

  it.each([
    ["an empty source beside a manifest", { manifest, source: "" }],
    ["a null manifest beside a source", { manifest: null, source: JSON.stringify(manifest), format: "json" }]
  ])("rejects %s with the actionable message", async (_case, input) => {
    const { context, handler } = await surface();
    let error: unknown;
    try {
      await handler({ ...SCOPE, ...input });
    } catch (caught) {
      error = caught;
    }

    const response = context.mcpToolError(error, "hub_validate_recipe");
    expect(response.structuredContent).toMatchObject({
      ok: false,
      code: "INVALID_TOOL_INPUT",
      message: "hub_validate_recipe requires exactly one of manifest or source.",
      retryable: false
    });
    expect(response.content[0]!.text).toBe("hub_validate_recipe requires exactly one of manifest or source.");
  });

  it.each([
    ["manifest", { manifest }],
    ["source", { source: JSON.stringify(manifest), format: "json" }]
  ])("accepts the %s representation by itself", async (_case, input) => {
    const { handler } = await surface();
    const response = await handler({ ...SCOPE, ...input });
    expect(JSON.parse(response.content[0]!.text)).toMatchObject({ valid: true, errors: [] });
  });

  it("treats an empty source as the selected representation instead of silently validating undefined", async () => {
    const { handler } = await surface();

    await expect(handler({ ...SCOPE, source: "", format: "json" })).rejects.toThrow();
  });
});

// The HTTP tunnel re-implements this tool's input handling instead of sharing the stdio schema.
// Each row runs the same arguments through both transports — the stdio schema plus handler, and
// the tunnel handler — and requires the same accept/refuse decision and the same failure code.
describe("hub_validate_recipe stdio and tunnel input parity", () => {
  const TUNNEL_CONFIG: TunnelOAuthConfig = {
    staticToken: "recipe-parity-token",
    staticWorkspaceId: SCOPE.workspaceId,
    staticActorId: SCOPE.actorId,
    required: true
  };
  const source = JSON.stringify(manifest);
  const invalid = { ...manifest, version: "definitely.invalid" };
  const EXACTLY_ONE = "hub_validate_recipe requires exactly one of manifest or source.";

  beforeEach(() => {
    vi.stubEnv("SERAI_RUNTIME_MODE", "demo");
    vi.stubEnv("SERAI_STORE_PATH", "");
    vi.stubEnv("SUPABASE_URL", "");
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "");
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "");
    vi.stubEnv("SERAI_HUB_TOKEN_SECRET", "");
    vi.stubEnv("SUPABASE_JWT_SECRET", "");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  type Outcome = { accepted: true; valid: boolean } | { accepted: false; code: unknown; message: unknown };

  async function stdio(input: Record<string, unknown>): Promise<Outcome> {
    const context = await import("../src/server-context.js");
    const { registerWorkflowsTools } = await import("../src/tools/workflows.js");
    registerWorkflowsTools();
    const entry = context.toolLoader.getEntry("hub_validate_recipe")!;
    try {
      // The MCP SDK parses the arguments with the registered schema before the handler runs.
      // passthrough keeps the scope fields the registration wrapper adds to that schema.
      const parsed = z.object(entry.inputSchema as z.ZodRawShape).passthrough().parse({ ...SCOPE, ...input });
      const response = await entry.handler(parsed);
      return { accepted: true, valid: (JSON.parse(response.content[0]!.text) as { valid: boolean }).valid };
    } catch (error) {
      const failure = context.mcpToolError(error, "hub_validate_recipe").structuredContent as { code?: unknown; message?: unknown };
      return { accepted: false, code: failure.code, message: failure.message };
    }
  }

  async function tunnel(input: Record<string, unknown>): Promise<Outcome & { status: number }> {
    const { createTunnelMcpHandler } = await import("../src/http.js");
    const handler = createTunnelMcpHandler({ store: new InMemoryHubStore(createDemoDataset()), config: TUNNEL_CONFIG });
    const response = await handler({
      headers: { authorization: `Bearer ${TUNNEL_CONFIG.staticToken}` },
      body: { tool: "hub_validate_recipe", input: { ...SCOPE, ...input } }
    });
    const body = response.body as { result?: { valid: boolean }; code?: unknown; error?: unknown };
    return response.status === 200
      ? { accepted: true, valid: body.result!.valid, status: response.status }
      : { accepted: false, code: body.code, message: body.error, status: response.status };
  }

  it.each([
    ["a source by itself", { source, format: "json" }, true],
    ["a source with the format omitted", { source }, true],
    ["a manifest by itself", { manifest }, true],
    ["an invalid manifest by itself", { manifest: invalid }, false],
    ["a null manifest by itself", { manifest: null }, false]
  ] as Array<[string, Record<string, unknown>, boolean]>)("both transports accept %s and report the same verdict", async (_label, input, valid) => {
    const [fromStdio, fromTunnel] = [await stdio(input), await tunnel(input)];

    expect(fromStdio).toEqual({ accepted: true, valid });
    expect(fromTunnel).toEqual({ accepted: true, valid, status: 200 });
  });

  it.each([
    ["both a manifest and a source", { manifest: invalid, source, format: "json" }],
    ["a valid manifest beside a source that would fail", { manifest, source: JSON.stringify(invalid) }],
    ["neither", {}],
    ["only a format", { format: "yaml" }],
    ["an empty source beside a manifest", { manifest, source: "" }],
    ["a null manifest beside a source", { manifest: null, source }]
  ] as Array<[string, Record<string, unknown>]>)("both transports refuse %s with the same message", async (_label, input) => {
    const [fromStdio, fromTunnel] = [await stdio(input), await tunnel(input)];

    expect(fromStdio).toEqual({ accepted: false, code: "INVALID_TOOL_INPUT", message: EXACTLY_ONE });
    expect(fromTunnel).toEqual({ accepted: false, code: "INVALID_TOOL_INPUT", message: EXACTLY_ONE, status: 400 });
  });

  it.each([
    ["a numeric source", { source: 5 }],
    ["a numeric source beside a valid manifest", { source: 5, manifest }],
    ["a boolean source beside a valid manifest", { source: false, manifest }],
    ["a null source", { source: null }],
    ["a null source beside a valid manifest", { source: null, manifest }],
    ["an array source", { source: [source] }],
    ["an object source beside a valid manifest", { source: { toString: "x" }, manifest }]
  ] as Array<[string, Record<string, unknown>]>)("both transports refuse %s as INVALID_TOOL_INPUT instead of ignoring it", async (_label, input) => {
    const [fromStdio, fromTunnel] = [await stdio(input), await tunnel(input)];

    expect(fromStdio).toMatchObject({ accepted: false, code: "INVALID_TOOL_INPUT" });
    expect(fromTunnel).toMatchObject({ accepted: false, code: "INVALID_TOOL_INPUT", status: 400 });
    // The tunnel names the field; it never validates the manifest that rode along.
    expect((fromTunnel as { message: unknown }).message).toMatch(/^(?:source must be a string\.|hub_validate_recipe requires exactly one of manifest or source\.)$/);
  });

  it.each([
    ["an empty source", { source: "" }],
    ["an empty source with a format", { source: "", format: "json" }],
    ["a source that is not JSON", { source: "{", format: "json" }]
  ] as Array<[string, Record<string, unknown>]>)("both transports treat %s as the selected representation and fail to parse it", async (_label, input) => {
    const [fromStdio, fromTunnel] = [await stdio(input), await tunnel(input)];

    expect(fromStdio.accepted).toBe(false);
    expect(fromTunnel.accepted).toBe(false);
    expect(fromTunnel.status).toBe(400);
    expect((fromTunnel as { code: unknown }).code).toBe((fromStdio as { code: unknown }).code);
  });
});

describe("hub_export_recipe reference refusals", () => {
  beforeEach(() => {
    vi.stubEnv("SERAI_RUNTIME_MODE", "demo");
    vi.stubEnv("SERAI_STORE_PATH", "");
    vi.stubEnv("SUPABASE_URL", "");
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "");
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "");
    vi.stubEnv("SERAI_HUB_TOKEN_SECRET", "");
    vi.stubEnv("SUPABASE_JWT_SECRET", "");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("names the tool arguments the schema accepts, not CLI flags", async () => {
    const context = await import("../src/server-context.js");
    const { registerWorkflowsTools } = await import("../src/tools/workflows.js");
    registerWorkflowsTools();
    const handler = context.toolLoader.getEntry("hub_export_recipe")!.handler;

    let message = "";
    let failure: unknown;
    try {
      await handler(SCOPE);
    } catch (caught) {
      failure = caught;
      message = caught instanceof Error ? caught.message : String(caught);
    }

    expect(message).toContain("hub_export_recipe requires recipeId");
    expect(message).toContain("slug");
    expect(message).not.toContain("--");
    expect(context.mcpToolError(failure, "hub_export_recipe").structuredContent).toMatchObject({
      ok: false,
      code: "MISSING_REQUIRED_ARGUMENT",
      message,
      retryable: false
    });
  });

  const references = ["recipeId", "resourceId", "slug", "name"] as const;
  const misses = references.flatMap((key) => [
    [key, "absent"], [key, "another project"]
  ] as const);
  it.each(misses)("reports %s from %s as a scoped miss at the public boundary", async (key, location) => {
    const context = await import("../src/server-context.js");
    const { registerWorkflowsTools } = await import("../src/tools/workflows.js");
    registerWorkflowsTools();
    const handler = context.toolLoader.getEntry("hub_export_recipe")!.handler;
    const store = context.getRuntimeStore();
    const foreign = location === "another project" ? importRecipeOnStore(store, {
      ...SCOPE,
      projectId: "proj_other",
      manifest,
      now: "2026-07-01T00:00:00Z"
    }).recipe : undefined;
    const reference = foreign
      ? key === "recipeId" || key === "resourceId" ? foreign.id : foreign.slug
      : "no-such-recipe-in-scope";
    const before = structuredClone(store.snapshot());
    const failure = await handler({ ...SCOPE, [key]: reference })
      .then(() => undefined, (error: unknown) => error);

    expect(failure).toBeInstanceOf(Error);
    const response = context.mcpToolError(failure, "hub_export_recipe");
    expect(response.isError).toBe(true);
    expect(response.structuredContent).toMatchObject({
      ok: false,
      code: "RESOURCE_NOT_IN_SCOPE",
      message: "Recipe not found in scope.",
      retryable: false
    });
    expect(response.content[0]!.text).toBe("Recipe not found in scope.");
    expect(context.getRuntimeStore().snapshot()).toEqual(before);
  });


  it.each(references)("exports a visible recipe through %s", async (key) => {
    const context = await import("../src/server-context.js");
    const { registerWorkflowsTools } = await import("../src/tools/workflows.js");
    registerWorkflowsTools();
    const store = context.getRuntimeStore();
    const { recipe } = importRecipeOnStore(store, { ...SCOPE, manifest, now: "2026-07-01T00:00:00Z" });
    const handler = context.toolLoader.getEntry("hub_export_recipe")!.handler;
    const reference = key === "recipeId" || key === "resourceId" ? recipe.id : recipe.slug;
    const before = structuredClone(store.snapshot());
    const response = await handler({ ...SCOPE, [key]: reference });
    expect(JSON.parse(response.content[0]!.text)).toMatchObject({ format: "json" });
    expect(store.snapshot()).toEqual(before);
  });

  it("falls back to populated aliases when preferred aliases are empty", async () => {
    const context = await import("../src/server-context.js");
    const { registerWorkflowsTools } = await import("../src/tools/workflows.js");
    registerWorkflowsTools();
    const store = context.getRuntimeStore();
    const { recipe } = importRecipeOnStore(store, { ...SCOPE, manifest, now: "2026-07-01T00:00:00Z" });
    const handler = context.toolLoader.getEntry("hub_export_recipe")!.handler;

    const byId = await handler({ ...SCOPE, recipeId: "", resourceId: recipe.id });
    expect(JSON.parse(byId.content[0]!.text)).toMatchObject({ format: "json" });

    const bySlug = await handler({ ...SCOPE, slug: "", name: recipe.slug });
    expect(JSON.parse(bySlug.content[0]!.text)).toMatchObject({ format: "json" });
  });

});
