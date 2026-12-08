import { afterEach, describe, expect, it, vi } from "vitest";

import { createDemoDataset, InMemoryHubStore } from "@serai/core";
import { handleRecipesCommand } from "../src/handlers/recipes.js";

const WS = "ws_demo";
const PROJECT = "proj_serai";
const ACTOR = "agent_codex";
const NOW = "2026-07-05T03:20:00.000Z";

const RECIPE_MANIFEST = {
  version: "serai.recipe.v1",
  title: "Handler Recipe",
  description: "Focused handler recipe test.",
  purpose: "Prove direct import/export wiring.",
  params: [{ name: "branch", type: "string", required: true }],
  requiredTools: [{ name: "hub.get_context", required: true }],
  approvalPolicy: { mode: "inherit" },
  receiptPolicy: { mode: "standard", required: true },
  retryPolicy: { maxAttempts: 1 },
  targetSurfaces: ["codex", "cli"],
  steps: [{ id: "load", title: "Load context", type: "context" }]
};

function run(store: InMemoryHubStore, command: string, flags: Record<string, unknown> = {}) {
  return handleRecipesCommand({
    command,
    flags: { surface: "codex", ...flags },
    runtimeStore: store,
    workspaceId: WS,
    projectId: PROJECT,
    actorId: ACTOR
  });
}

describe("handleRecipesCommand", () => {
  it.each([
    { dependsOn: ["load"], error: "dependency cycle 'load -> load'." },
    { dependsOn: ["producer", "producer"], error: "duplicate dependency 'producer'." },
    { dependsOn: ["missing"], error: "unknown dependency 'missing'." }
  ])("preserves path-named dependency errors through validation and import $error", ({ dependsOn, error }) => {
    const store = new InMemoryHubStore(createDemoDataset());
    const before = structuredClone(store.snapshot());
    const content = JSON.stringify({ ...RECIPE_MANIFEST, steps: [
      { id: "load", title: "Load", type: "manual", dependsOn },
      { id: "producer", title: "Producer", type: "manual" }
    ] });
    expect(run(store, "recipes:validate", { content })).toEqual({ valid: false, errors: [`steps.load.dependsOn: ${error}`], manifest: undefined });
    expect(() => run(store, "recipes:import", { content })).toThrow(error);
    expect(store.snapshot()).toEqual(before);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("imports, exports, and re-imports a recipe without changing the manifest shape", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
    const store = new InMemoryHubStore(createDemoDataset());
    const content = JSON.stringify(RECIPE_MANIFEST);

    expect(run(store, "recipes:validate", { content })).toMatchObject({ valid: true });

    const imported = run(store, "recipes:import", { content, publish: true }) as {
      recipe: { id: string; slug: string };
      version: { versionNumber: number; status: string; manifest: unknown };
      receipt: { toolName: string };
    };
    expect(imported.recipe.slug).toBe("handler-recipe");
    expect(imported.version).toMatchObject({ versionNumber: 1, status: "published" });
    expect(imported.receipt.toolName).toBe("hub_import_recipe");

    const exported = run(store, "recipes:export", {
      slug: "handler-recipe",
      format: "json"
    }) as { format: string; projection: string };
    expect(exported.format).toBe("json");
    const exportedManifest = JSON.parse(exported.projection);
    expect(exportedManifest).toEqual(imported.version.manifest);

    const reimported = run(store, "recipes:import", {
      content: exported.projection,
      publish: true
    }) as {
      recipe: { id: string; slug: string };
      version: { versionNumber: number; status: string; manifest: unknown };
    };
    expect(reimported.recipe).toMatchObject({
      id: imported.recipe.id,
      slug: "handler-recipe"
    });
    expect(reimported.version).toMatchObject({
      versionNumber: 2,
      status: "published",
      manifest: exportedManifest
    });
  });
});
