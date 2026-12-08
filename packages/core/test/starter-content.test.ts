import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CedarPolicyEngine,
  createDefaultCapabilityRecipeManifest,
  createDefaultExtensionCatalog,
  createDemoDataset,
  createStarterCatalog,
  provisionStarterContent
} from "../src/index.js";
import type { ExtensionCatalogEntry, HubDataset } from "../src/types.js";

const NOW = "2026-06-16T12:00:00.000Z";
const FRESH_WS = "ws_fresh_activation";
const FRESH_OWNER = "user_fresh_owner";

/** Strip the generated id so two catalogs are compared on content, not identity. */
function normalizeCatalog(entries: ExtensionCatalogEntry[]): Array<Omit<ExtensionCatalogEntry, "id">> {
  return entries
    .map(({ id: _id, ...rest }) => rest)
    .sort((a, b) => a.slug.localeCompare(b.slug));
}

/**
 * The workspace-agnostic shape of a catalog: strip id, workspaceId, and createdAt so
 * two different workspaces (demo vs a freshly provisioned one) can be compared on the
 * starter shape they share, not the per-workspace fields that legitimately differ.
 */
function catalogShape(entries: ExtensionCatalogEntry[]) {
  return entries
    .map(({ id: _id, workspaceId: _ws, createdAt: _at, ...rest }) => rest)
    .sort((a, b) => a.slug.localeCompare(b.slug));
}

function scopedTo(dataset: HubDataset, workspaceId: string) {
  return {
    extensionCatalog: dataset.extensionCatalog.filter((e) => e.workspaceId === workspaceId),
    tools: dataset.tools.filter((t) => t.workspaceId === workspaceId),
    recipes: dataset.recipes.filter((r) => r.workspaceId === workspaceId),
    recipeVersions: dataset.recipeVersions.filter((v) => v.workspaceId === workspaceId),
    toolTrustPresets: dataset.toolTrustPresets.filter((p) => p.workspaceId === workspaceId),
    receipts: dataset.receipts.filter((r) => r.workspaceId === workspaceId)
  };
}

describe("createDefaultCapabilityRecipeManifest", () => {
  it("returns the Governed Release Review starter manifest", () => {
    const manifest = createDefaultCapabilityRecipeManifest();
    expect(manifest.title).toBe("Governed Release Review");
    expect(manifest.version).toBe("serai.recipe.v1");
    expect((manifest.requiredTools ?? []).map((t) => t.name)).toContain("github.push_branch");
    expect(manifest.targetSurfaces).toEqual(["codex", "cli", "mcp"]);
  });

  it("is the single source of truth shared with the demo dataset (E1.A5)", () => {
    const demo = createDemoDataset();
    const demoRecipe = demo.recipes.find((r) => r.slug === "governed-release-review");
    expect(demoRecipe).toBeDefined();
    // The demo dataset must derive its starter recipe from the same builder, not a
    // hand-written divergent copy.
    expect(demoRecipe!.manifest).toEqual(createDefaultCapabilityRecipeManifest());
  });
});

describe("createStarterCatalog", () => {
  it("boots a workspace non-empty: >=1 of every starter primitive (E1.A1)", () => {
    const catalog = createStarterCatalog(FRESH_WS, { now: NOW });
    expect(catalog.extensionCatalog.length).toBeGreaterThanOrEqual(1);
    expect(catalog.toolCatalog.length).toBeGreaterThanOrEqual(1);
    expect(catalog.policyBundle.rules.length).toBeGreaterThanOrEqual(1);
    expect(catalog.recipes.length).toBeGreaterThanOrEqual(1);
    expect(catalog.recipeVersions.length).toBeGreaterThanOrEqual(1);
    expect(catalog.recipes.every((r) => r.status === "published")).toBe(true);
  });

  it("derives the extension catalog from createDefaultExtensionCatalog content (E1.A2)", () => {
    const catalog = createStarterCatalog(FRESH_WS, { now: NOW });
    // Ids are generated per entry, so compare on content (slug/source/tools/etc.).
    expect(normalizeCatalog(catalog.extensionCatalog)).toEqual(
      normalizeCatalog(createDefaultExtensionCatalog(FRESH_WS, NOW))
    );
  });

  it("scopes records workspace-global when no projectId is given", () => {
    const catalog = createStarterCatalog(FRESH_WS, { now: NOW });
    for (const tool of catalog.toolCatalog) {
      expect(tool.scope).toBe("global");
      expect(tool.projectId).toBeUndefined();
    }
    for (const recipe of catalog.recipes) {
      expect(recipe.scope).toBe("global");
      expect(recipe.projectId).toBeUndefined();
    }
  });

  it("scopes records to a project when projectId is given", () => {
    const catalog = createStarterCatalog(FRESH_WS, { now: NOW, projectId: "proj_x" });
    for (const recipe of catalog.recipes) {
      expect(recipe.scope).toBe("project");
      expect(recipe.projectId).toBe("proj_x");
    }
    for (const version of catalog.recipeVersions) {
      expect(version.scope).toBe("project");
      expect(version.projectId).toBe("proj_x");
    }
  });

  it("stamps every starter record with the provided timestamp", () => {
    const catalog = createStarterCatalog(FRESH_WS, { now: NOW });
    expect(catalog.recipes[0]!.createdAt).toBe(NOW);
    expect(catalog.recipes[0]!.publishedAt).toBe(NOW);
    expect(catalog.recipeVersions[0]!.createdAt).toBe(NOW);
  });

  it("links the recipe to its published version", () => {
    const catalog = createStarterCatalog(FRESH_WS, { now: NOW });
    expect(catalog.recipes[0]!.currentVersionId).toBe(catalog.recipeVersions[0]!.id);
    expect(catalog.recipeVersions[0]!.recipeId).toBe(catalog.recipes[0]!.id);
  });
});

describe("createDefaultPolicyBundle (starter policy)", () => {
  it("validates every rule through Cedar with zero errors (E1.A3)", () => {
    const engine = new CedarPolicyEngine();
    const bundle = createStarterCatalog(FRESH_WS, { now: NOW }).policyBundle;
    const validation = engine.validateDraft(bundle.rules.map((rule) => rule.policyText).join("\n\n"));
    expect(validation.errors).toEqual([]);
    expect(validation.valid).toBe(true);
  });
});

describe("provisionStarterContent", () => {
  let dataset: HubDataset;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
    dataset = createDemoDataset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("provisions a fresh workspace non-empty end-to-end (E1.A1)", () => {
    const result = provisionStarterContent({ dataset, workspaceId: FRESH_WS, actorId: FRESH_OWNER, now: NOW });
    expect(result.alreadyProvisioned).toBe(false);

    const scoped = scopedTo(dataset, FRESH_WS);
    expect(scoped.extensionCatalog.length).toBeGreaterThanOrEqual(1);
    expect(scoped.tools.length).toBeGreaterThanOrEqual(1);
    expect(scoped.recipes.filter((r) => r.status === "published").length).toBeGreaterThanOrEqual(1);
    expect(scoped.toolTrustPresets.length).toBeGreaterThanOrEqual(1);
  });

  it("mints a receipt + resource-version backed starter trust preset", () => {
    const result = provisionStarterContent({ dataset, workspaceId: FRESH_WS, actorId: FRESH_OWNER, now: NOW });
    const preset = result.toolTrustPresets[0]!;
    expect(preset.decision).toBe("ask_before");
    expect(preset.toolPattern).toBe("github.create_issue");
    expect(preset.receiptId).toBe(result.receipts[0]!.id);
    // The receipt and its resource version are persisted into the dataset.
    expect(dataset.receipts.some((r) => r.id === preset.receiptId)).toBe(true);
    expect(dataset.resourceVersions.some((v) => v.id === preset.policyBundleResourceVersionId)).toBe(true);
  });

  it("is idempotent: provisioning twice does not duplicate starter content", () => {
    provisionStarterContent({ dataset, workspaceId: FRESH_WS, actorId: FRESH_OWNER, now: NOW });
    const afterFirst = scopedTo(dataset, FRESH_WS);
    const second = provisionStarterContent({ dataset, workspaceId: FRESH_WS, actorId: FRESH_OWNER, now: NOW });
    const afterSecond = scopedTo(dataset, FRESH_WS);

    expect(second.alreadyProvisioned).toBe(true);
    expect(afterSecond.extensionCatalog.length).toBe(afterFirst.extensionCatalog.length);
    expect(afterSecond.tools.length).toBe(afterFirst.tools.length);
    expect(afterSecond.toolTrustPresets.length).toBe(afterFirst.toolTrustPresets.length);
  });

  it("no-ops on a workspace that already has starter content (E1 edge)", () => {
    // The demo dataset's ws_demo already carries a full catalog.
    const before = scopedTo(dataset, "ws_demo").extensionCatalog.length;
    const result = provisionStarterContent({ dataset, workspaceId: "ws_demo", actorId: "user_avenox", now: NOW });
    expect(result.alreadyProvisioned).toBe(true);
    expect(scopedTo(dataset, "ws_demo").extensionCatalog.length).toBe(before);
  });

  it("shares one catalog shape with the demo dataset (E1.A5)", () => {
    provisionStarterContent({ dataset, workspaceId: FRESH_WS, actorId: FRESH_OWNER, now: NOW });
    const freshCatalog = scopedTo(dataset, FRESH_WS).extensionCatalog;
    const demoCatalog = scopedTo(dataset, "ws_demo").extensionCatalog;
    // Both derive from createDefaultExtensionCatalog — identical shape across
    // workspaces (distinct ids/workspaceId/createdAt, same starter content).
    expect(catalogShape(freshCatalog)).toEqual(catalogShape(demoCatalog));
  });

  it("keeps starter records workspace-global (scope='global' => projectId null) (E1.A4 data invariant)", () => {
    provisionStarterContent({ dataset, workspaceId: FRESH_WS, actorId: FRESH_OWNER, now: NOW });
    const scoped = scopedTo(dataset, FRESH_WS);
    for (const record of [...scoped.tools, ...scoped.recipes, ...scoped.recipeVersions]) {
      if (record.scope === "global") {
        expect(record.projectId).toBeUndefined();
      }
    }
  });
});
