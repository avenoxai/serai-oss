import {
  buildRecipeReadiness,
  currentRecipeVersion,
  exportRecipeManifestProjection,
  listRecipes,
  resolveRecipe,
  type HubStore,
  type UUID
} from "@serai/core";
import { assertProjectionFormat, assertSurface, parseRecordPayload, readRecipeManifestFromFlags } from "../cli-validators.js";

export interface RecipesCommandInput {
  command: string;
  flags: Record<string, unknown>;
  runtimeStore: HubStore;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
}

export function handleRecipesCommand(input: RecipesCommandInput): unknown {
  const { command, flags, runtimeStore, workspaceId, projectId, actorId } = input;

  if (command === "recipes" || command === "recipes-list" || command === "recipes:list") {
    const snapshot = runtimeStore.snapshot();
    return {
      recipes: listRecipes(snapshot, { workspaceId, projectId }).map((recipe) => {
        const version = currentRecipeVersion(snapshot, recipe);
        const readiness = version
          ? buildRecipeReadiness({
              dataset: snapshot,
              workspaceId,
              projectId,
              actorId,
              surface: assertSurface(String(flags.surface)),
              manifest: version.manifest
            })
          : undefined;
        return {
          id: recipe.id,
          slug: recipe.slug,
          title: recipe.title,
          status: recipe.status,
          currentVersionId: recipe.currentVersionId,
          version: version?.versionNumber,
          readiness: readiness?.status
        };
      })
    };
  }

  if (command === "recipes-show" || command === "recipes:show") {
    const snapshot = runtimeStore.snapshot();
    const recipe = resolveRecipe(snapshot, {
      workspaceId,
      projectId,
      recipeId: flags.resourceId ? String(flags.resourceId) : undefined,
      slug: flags.slug ? String(flags.slug) : flags.name ? String(flags.name) : undefined
    });
    if (!recipe) throw new Error("recipes show requires --resourceId or --slug for a recipe in scope.");
    const version = currentRecipeVersion(snapshot, recipe, flags.parentVersion ? String(flags.parentVersion) : undefined);
    const readiness = version
      ? buildRecipeReadiness({
          dataset: snapshot,
          workspaceId,
          projectId,
          actorId,
          surface: assertSurface(String(flags.surface)),
          manifest: version.manifest
        })
      : undefined;
    return { recipe, version, readiness };
  }

  if (command === "recipes-validate" || command === "recipes:validate") {
    const { manifest } = readRecipeManifestFromFlags(flags);
    return runtimeStore.validateRecipe({ manifest });
  }

  if (command === "recipes-import" || command === "recipes:import") {
    const { manifest, sourceFormat } = readRecipeManifestFromFlags(flags);
    return runtimeStore.importRecipe({
      workspaceId,
      projectId,
      actorId,
      recipeId: flags.resourceId ? String(flags.resourceId) : undefined,
      manifest,
      sourceFormat,
      publish: flags.publish === true
    });
  }

  if (command === "recipes-export" || command === "recipes:export") {
    const snapshot = runtimeStore.snapshot();
    const recipe = resolveRecipe(snapshot, {
      workspaceId,
      projectId,
      recipeId: flags.resourceId ? String(flags.resourceId) : undefined,
      slug: flags.slug ? String(flags.slug) : flags.name ? String(flags.name) : undefined
    });
    if (!recipe) throw new Error("recipes export requires --resourceId or --slug for a recipe in scope.");
    const version = currentRecipeVersion(snapshot, recipe, flags.parentVersion ? String(flags.parentVersion) : undefined);
    if (!version) throw new Error("Recipe has no version to export.");
    const format = assertProjectionFormat(String(flags.format ?? "json"));
    return { format, projection: exportRecipeManifestProjection(version.manifest, format) };
  }

  if (command === "recipes-plan-run" || command === "recipes:plan-run") {
    return runtimeStore.planRecipeRun({
      workspaceId,
      projectId,
      actorId,
      surface: assertSurface(String(flags.surface)),
      sessionId: flags.session ? String(flags.session) : undefined,
      recipeId: flags.resourceId ? String(flags.resourceId) : undefined,
      slug: flags.slug ? String(flags.slug) : flags.name ? String(flags.name) : undefined,
      versionId: flags.parentVersion ? String(flags.parentVersion) : undefined,
      paramValues: parseRecordPayload(flags.input, "--input"),
      idempotencyKey: flags.idempotencyKey ? String(flags.idempotencyKey) : undefined
    });
  }

  throw new Error(`Unsupported recipes command: ${command}`);
}
