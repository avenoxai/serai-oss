import { buildEmptyCollections } from "./fixtures/empties-seed.js";
import { createDemoExtensions } from "./fixtures/extensions-seed.js";
import { buildIdentitySeed } from "./fixtures/identity-seed.js";
import { buildLedgerSeed } from "./fixtures/ledger-seed.js";
import { buildSkillsSoulCrew } from "./fixtures/skills-soul-crew-seed.js";
import { buildDemoTools } from "./fixtures/tools-seed.js";
import type { HubDataset } from "./types.js";

const now = "2026-05-17T12:00:00.000Z";

export function createDemoDataset(): HubDataset {
  const {
    extensionCatalog,
    nativeExtension,
    extensionInstalls,
    projectToolBindings,
    extensionTools,
    sampleRecipeManifest
  } = createDemoExtensions(now);
  return {
    ...buildIdentitySeed(now, nativeExtension),
    ...buildEmptyCollections(),
    extensionCatalog,
    extensionInstalls,
    projectToolBindings,
    tools: buildDemoTools(extensionTools),
    recipes: [
      {
        id: "recipe_release_review",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        scope: "project",
        slug: "governed-release-review",
        title: sampleRecipeManifest.title,
        description: sampleRecipeManifest.description,
        purpose: sampleRecipeManifest.purpose,
        status: "published",
        currentVersionId: "recipe_version_release_review_v1",
        manifest: sampleRecipeManifest,
        createdBy: "agent_codex",
        createdAt: now,
        updatedAt: now,
        publishedAt: now,
        receiptId: "receipt_recipe_release_review"
      }
    ],
    recipeVersions: [
      {
        id: "recipe_version_release_review_v1",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        scope: "project",
        recipeId: "recipe_release_review",
        versionNumber: 1,
        status: "published",
        manifestHash: "hash_recipe_release_review_v1",
        manifest: sampleRecipeManifest,
        sourceFormat: "object",
        sourceReceiptId: "receipt_recipe_release_review",
        createdBy: "agent_codex",
        createdAt: now,
        publishedAt: now
      }
    ],
    ...buildSkillsSoulCrew(now),
    ...buildLedgerSeed(now),
    agentHeartbeats: []
  };
}

export const demoDataset = createDemoDataset();
