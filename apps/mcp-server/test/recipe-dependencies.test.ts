import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

describe("MCP recipe dependency validation", () => {
  beforeEach(() => {
    vi.stubEnv("SERAI_RUNTIME_MODE", "demo");
    vi.stubEnv("SERAI_STORE_PATH", "");
    vi.stubEnv("SUPABASE_URL", "");
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "");
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "");
    vi.stubEnv("SERAI_HUB_TOKEN_SECRET", "");
    vi.stubEnv("SUPABASE_JWT_SECRET", "");
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.resetModules(); });
  it.each([
    { dependsOn: ["load"], error: "dependency cycle 'load -> load'." },
    { dependsOn: ["producer", "producer"], error: "duplicate dependency 'producer'." },
    { dependsOn: ["missing"], error: "unknown dependency 'missing'." }
  ])("returns the same path-named errors as CLI for $error", async ({ dependsOn, error }) => {
    const context = await import("../src/server-context.js");
    const { registerWorkflowsTools } = await import("../src/tools/workflows.js");
    registerWorkflowsTools();
    const handler = context.toolLoader.getEntry("hub_validate_recipe")!.handler;
    const manifest = { version: "serai.recipe.v1", title: "Dependency test", description: "Validation", purpose: "Parity",
      params: [], retryPolicy: { maxAttempts: 1 }, steps: [
        { id: "load", title: "Load", type: "manual", dependsOn }, { id: "producer", title: "Producer", type: "manual" }
      ] };
    for (const input of [{ manifest }, { source: JSON.stringify(manifest), format: "json" }]) {
      const response = await handler({ workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", ...input });
      expect(JSON.parse(response.content[0].text)).toEqual({ valid: false, errors: [`steps.load.dependsOn: ${error}`] });
    }
  });
});
