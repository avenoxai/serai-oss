import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createDemoDataset, JsonlHubStore, type RecipeManifest } from "@serai/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { runHub } from "./cli-subprocess-helpers.js";

describe("recipe manifest numeric-array output fidelity", () => {
  const fixture = mkdtempSync(join(tmpdir(), "serai-recipe-output-"));
  const storePath = join(fixture, "store.jsonl");
  const values = Array.from({ length: 20 }, (_, index) => (index + 1) / 10);
  const manifest: RecipeManifest = {
    version: "serai.recipe.v1",
    title: "Decimal schedule",
    description: "Preserve authored JSON parameter values in read output.",
    purpose: "Inspect a schedule without changing its values.",
    params: [
      { name: "schedule", type: "json", default: values },
      { name: "nested", type: "json", default: { stages: [values] } }
    ],
    requiredTools: [],
    approvalPolicy: { mode: "inherit" },
    receiptPolicy: { mode: "standard", required: true },
    retryPolicy: { maxAttempts: 1 },
    targetSurfaces: ["codex"],
    steps: [{ id: "inspect", title: "Inspect schedule", type: "manual", params: { values } }],
    outputContract: { example: { values } },
    metadata: { expectedValues: values }
  };
  const scope = ["--workspace", "ws_demo", "--project", "proj_serai", "--actor", "agent_codex", "--surface", "codex"];
  let savedManifest: RecipeManifest;

  beforeAll(() => {
    const store = new JsonlHubStore(createDemoDataset(), storePath);
    const imported = store.importRecipe({
      workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", manifest, publish: true
    });
    savedManifest = imported.version.manifest;
    expect(savedManifest.params[0]?.default).toEqual(values);
  });

  afterAll(() => rmSync(fixture, { recursive: true, force: true }));

  it.each([
    { verb: ["recipes", "show"], json: true },
    { verb: ["recipes-show"], json: true },
    { verb: ["recipes:show"], json: true },
    { verb: ["recipes", "show"], json: false }
  ])("preserves the stored manifest through $verb (json=$json)", async ({ verb, json }) => {
    const before = readFileSync(storePath, "utf8");
    const result = await runHub([
      ...verb, "--slug", "decimal-schedule", ...scope, ...(json ? ["--json"] : [])
    ], { SERAI_STORE_PATH: storePath }, "", fixture);
    expect(result.code, result.stderr || result.stdout).toBe(0);
    // Whole-stdout parsing also requires one complete document with no human prefix or suffix.
    const payload = JSON.parse(result.stdout);
    expect(payload.version.manifest).toEqual(savedManifest);
    expect(readFileSync(storePath, "utf8")).toBe(before);
  });

  it("preserves the normalized manifest returned by read-only validation", async () => {
    const result = await runHub([
      "recipes", "validate", "--content", JSON.stringify(manifest), ...scope, "--json"
    ], { SERAI_STORE_PATH: storePath }, "", fixture);
    expect(result.code, result.stderr || result.stdout).toBe(0);
    const payload = JSON.parse(result.stdout);
    expect(payload.valid).toBe(true);
    expect(payload.manifest.params).toEqual(savedManifest.params);
    expect(payload.manifest.metadata).toEqual(savedManifest.metadata);
  });

  it.each([
    { verb: ["recipes", "import"], json: true },
    { verb: ["recipes-import"], json: true },
    { verb: ["recipes:import"], json: true },
    { verb: ["recipes", "import"], json: false }
  ])("preserves the imported manifest through $verb (json=$json)", async ({ verb, json }) => {
    const importedManifest = { ...manifest, title: `Imported ${verb.join(" ")} ${json}` };
    const result = await runHub([
      ...verb, "--content", JSON.stringify(importedManifest), "--publish", ...scope, ...(json ? ["--json"] : [])
    ], { SERAI_STORE_PATH: storePath }, "", fixture);
    expect(result.code, result.stderr || result.stdout).toBe(0);
    const payload = JSON.parse(result.stdout);
    const storedVersion = new JsonlHubStore(createDemoDataset(), storePath).snapshot().recipeVersions
      .find((version) => version.id === payload.version.id);
    expect(storedVersion?.manifest.params[0]?.default).toEqual(values);
    expect(payload.version.manifest).toEqual(storedVersion?.manifest);
    expect(payload.recipe.manifest).toEqual(storedVersion?.manifest);
    expect(payload.validation.manifest).toEqual(storedVersion?.manifest);
    expect(payload.resourceVersion.snapshot.recipe.manifest).toEqual(storedVersion?.manifest);
    expect(payload.resourceVersion.snapshot.version.manifest).toEqual(storedVersion?.manifest);
  });

  it.each([
    { verb: ["recipes", "plan-run"], json: true },
    { verb: ["recipes-plan-run"], json: true },
    { verb: ["recipes:plan-run"], json: true },
    { verb: ["recipes", "plan-run"], json: false }
  ])("preserves the planned manifest and input through $verb (json=$json)", async ({ verb, json }) => {
    const paramValues = { schedule: values, nested: { stages: [values] } };
    const result = await runHub([
      ...verb, "--slug", "decimal-schedule", "--input", JSON.stringify(paramValues),
      ...scope, ...(json ? ["--json"] : [])
    ], { SERAI_STORE_PATH: storePath }, "", fixture);
    expect(result.code, result.stderr || result.stdout).toBe(0);
    const payload = JSON.parse(result.stdout);
    const storedPlan = new JsonlHubStore(createDemoDataset(), storePath).snapshot().recipeRunPlans
      .find((plan) => plan.id === payload.plan.id);
    expect(storedPlan?.paramValues).toEqual(paramValues);
    expect(payload.plan.paramValues).toEqual(paramValues);
    expect(payload.version.manifest).toEqual(savedManifest);
    expect(payload.recipe.manifest).toEqual(savedManifest);
  });
});
