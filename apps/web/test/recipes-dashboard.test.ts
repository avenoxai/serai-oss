// Domain persistence fixture: isolate the web configuration wall; production
// anonymous JSONL refusal is exercised without mocks in execution-trust.test.ts.
vi.mock("../lib/data-source-coherence", async () => {
  const actual = await vi.importActual<typeof import("../lib/data-source-coherence")>("../lib/data-source-coherence");
  return { ...actual, assertCoherentDataSource: (source: Parameters<typeof actual.assertCoherentDataSource>[0]) =>
    actual.assertCoherentDataSource(source, { env: { ...process.env, SERAI_STORE_PATH: undefined } }) };
});

import { vi } from "vitest";
import { createElement } from "react";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDemoDataset, JsonlHubStore } from "@serai/core";
import { RecipesPageClient } from "../app/app/recipes/page-client";
import { getRecipesDashboard } from "../lib/dao/recipes";
import { resetDbClientForTesting } from "../lib/db";
import { createTestQueryClient, renderWithHubProviders, seedDashboard } from "./helpers/render-with-hub-providers";

const ENV_KEYS = [
  "NEXT_PUBLIC_SUPABASE_URL",
  "SUPABASE_URL",
  "SUPABASE_SERVICE_ROLE_KEY",
  "NEXT_PUBLIC_SUPABASE_ANON_KEY",
  "SERAI_FORCE_DEMO",
  "SERAI_STORE_PATH"
];

describe("apps/web recipes dashboard", () => {
  const original: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const key of ENV_KEYS) {
      original[key] = process.env[key];
      delete process.env[key];
    }
    resetDbClientForTesting();
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (original[key] === undefined) delete process.env[key];
      else process.env[key] = original[key];
    }
    resetDbClientForTesting();
  });

  it("derives recipe readiness and stats from runtime state", async () => {
    const dashboard = await getRecipesDashboard();

    expect(dashboard.source).toBe("demo");
    expect(dashboard.stats.recipes).toBeGreaterThanOrEqual(1);
    expect(dashboard.stats.published).toBeGreaterThanOrEqual(1);
    expect(dashboard.stats.blocked).toBeGreaterThanOrEqual(1);
    expect(dashboard.rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          recipe: expect.objectContaining({ slug: "governed-release-review" }),
          readiness: expect.objectContaining({ status: "blocked" })
        })
      ])
    );
  });

  it("does not show sibling-project run plans for a shared global recipe", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-web-recipes-scope-"));
    try {
      const storePath = join(tempDir, "store.jsonl");
      const dataset = createDemoDataset();
      const baseRecipe = dataset.recipes.find((recipe) => recipe.slug === "governed-release-review");
      if (!baseRecipe) throw new Error("expected demo recipe");
      const baseVersion = dataset.recipeVersions.find((version) => version.recipeId === baseRecipe.id);
      if (!baseVersion) throw new Error("expected demo recipe version");

      const store = new JsonlHubStore(dataset, storePath);
      const recipe = store.appendRecipe({
        ...baseRecipe,
        id: "recipe_global_project_scope_guard",
        slug: "shared-project-scope-guard",
        title: "Shared Project Scope Guard",
        projectId: undefined,
        scope: "global",
        currentVersionId: "recipe_global_project_scope_guard_v1"
      });
      store.appendRecipeVersion({
        ...baseVersion,
        id: "recipe_global_project_scope_guard_v1",
        recipeId: recipe.id,
        projectId: undefined,
        scope: "global"
      });
      const visible = store.planRecipeRun({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        surface: "web",
        recipeId: recipe.id,
        now: "2026-05-25T09:00:00.000Z"
      }).plan;
      const sibling = store.planRecipeRun({
        workspaceId: "ws_demo",
        projectId: "proj_avenoxos",
        actorId: "agent_codex",
        surface: "web",
        recipeId: recipe.id,
        now: "2026-05-26T09:00:00.000Z"
      }).plan;
      process.env.SERAI_STORE_PATH = storePath;

      const dashboard = await getRecipesDashboard({ workspaceId: "ws_demo", projectId: "proj_serai" });
      const row = dashboard.rows.find((item) => item.recipe.id === recipe.id);

      expect(row?.recentPlans.map((plan) => plan.id)).toEqual([visible.id]);
      expect(row?.recentPlans.map((plan) => plan.id)).not.toContain(sibling.id);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("keeps recent recipe plans scoped to global plus the resolved project", () => {
    const source = readFileSync(new URL("../lib/dao/recipes.ts", import.meta.url), "utf8");

    expect(source).toContain("function inRecipeProjectScope");
    expect(source).toContain("inRecipeProjectScope(plan, { workspaceId, projectId })");
  });

  it("renders recipe contracts without local mutation affordances", async () => {
    const dashboard = await getRecipesDashboard();
    const client = createTestQueryClient();
    seedDashboard(client, "recipes", dashboard);
    const html = renderWithHubProviders(createElement(RecipesPageClient), { client });

    expect(html).toContain("Governed Release Review");
    expect(html).toContain("governed-release-review");
    expect(html).toContain("blocked");
    expect(html).toContain("hub recipes plan-run --slug");
    expect(html).toContain("--input");
    expect(html).toContain("plan-only");
    expect(html).not.toContain("toast");
  });
});
