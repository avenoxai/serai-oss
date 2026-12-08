import {
  buildRecipeReadiness,
  currentRecipeVersion,
  listRecipes,
  type CapabilityRecipe,
  type CapabilityRecipeVersion,
  type RecipeReadiness,
  type RecipeRunPlan
} from "@serai/core";
import { authorizeWebViewer } from "../actor-auth";
import { getRequestDbClient } from "../request-context";
import { loadRuntimeStoreSnapshot } from "../runtime-store";
import { resolveWebScope } from "../scope-resolver";

// The recipes dashboard reads recipes/versions/run-plans/tools/integrations (capabilities) and
// the readiness check's contextSources/skills (knowledge), plus the always-included kernel.
// Read-only: getRecipesDashboard only projects over the snapshot and never flushes, so it is served
// from the shared read snapshot (short TTL). See lib/runtime-snapshot-cache.ts.
// NOTE: any future recipe IMPORT path must use a full unsectioned refresh via loadRuntimeStore —
// importRecipeOnStore appends a resource version whose parent lookup needs the complete version
// ledger, and the write must not share a snapshot store.
async function loadStore(scope: { workspaceId?: string; projectId?: string }) {
  return loadRuntimeStoreSnapshot(scope, { sections: ["capabilities", "knowledge"] });
}

function inRecipeProjectScope(
  item: { workspaceId: string; projectId?: string; scope?: string },
  input: { workspaceId: string; projectId?: string }
): boolean {
  if (item.workspaceId !== input.workspaceId) return false;
  if (!input.projectId) return item.scope === "global";
  return item.scope === "global" || item.projectId === input.projectId;
}

export type RecipeDashboardRow = {
  recipe: CapabilityRecipe;
  version?: CapabilityRecipeVersion;
  readiness?: RecipeReadiness;
  recentPlans: RecipeRunPlan[];
};

export type RecipesDashboard = {
  source: "demo" | "supabase";
  stats: {
    recipes: number;
    published: number;
    blocked: number;
    approvals: number;
  };
  rows: RecipeDashboardRow[];
};

export async function getRecipesDashboard(input: {
  workspaceId?: string;
  projectId?: string;
  actorId?: string;
} = {}): Promise<RecipesDashboard> {
  const db = await getRequestDbClient();
  const scope = await resolveWebScope(db, input);
  if ("error" in scope) {
    return {
      source: db.kind === "supabase" ? "supabase" : "demo",
      stats: { recipes: 0, published: 0, blocked: 0, approvals: 0 },
      rows: []
    };
  }
  const { workspaceId, projectId } = scope;
  const store = await loadStore({ workspaceId, projectId });
  const dataset = store.snapshot();
  await authorizeWebViewer(db, dataset, { workspaceId, projectId, requestedActorId: input.actorId });

  const rows = listRecipes(dataset, { workspaceId, projectId }).map((recipe) => {
    const version = currentRecipeVersion(dataset, recipe);
    const readiness = version
      ? buildRecipeReadiness({
          dataset,
          workspaceId,
          projectId,
          actorId: input.actorId ?? "agent_codex",
          surface: "web",
          manifest: version.manifest
        })
      : undefined;
    return {
      recipe,
      version,
      readiness,
      recentPlans: dataset.recipeRunPlans
        .filter((plan) => plan.recipeId === recipe.id && inRecipeProjectScope(plan, { workspaceId, projectId }))
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .slice(0, 3)
    };
  });

  return {
    source: db.kind === "supabase" ? "supabase" : "demo",
    stats: {
      recipes: rows.length,
      published: rows.filter((row) => row.recipe.status === "published").length,
      blocked: rows.filter((row) => row.readiness?.status === "blocked").length,
      approvals: rows.filter((row) => row.readiness?.status === "needs_approval").length
    },
    rows
  };
}
