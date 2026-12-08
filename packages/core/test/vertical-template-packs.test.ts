import { existsSync, readFileSync, readdirSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  containsRawSecret,
  createDemoDataset,
  parseAgentTemplateManifestProjection,
  recipeSlugForTitle,
  TEMPLATE_PUZZLE_PIECES,
  validateAgentTemplateManifest,
  validateDatasetDims,
  validateDatasetRowSchema,
  validateOperationKpis,
  validateRecipeManifest
} from "../src/index.js";
import { InMemoryHubStore } from "../src/store.js";
import type { TemplatePuzzlePiece } from "../src/sdk-evolution.js";
import type { AgentTemplateManifest, HubDataset, TemplateCredentialSpec } from "../src/types.js";

const NOW = "2026-07-15T06:00:00.000Z";
const SCOPE = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  surface: "codex" as const
};

const TEMPLATES_DIR = new URL("../../../templates/", import.meta.url);
const PACKS = readdirSync(TEMPLATES_DIR, { withFileTypes: true })
  .filter((entry) =>
    entry.isDirectory() &&
    existsSync(new URL(`${entry.name}/manifest.yaml`, TEMPLATES_DIR)) &&
    existsSync(new URL(`${entry.name}/README.md`, TEMPLATES_DIR))
  )
  .map((entry) => entry.name)
  .sort();

function readPack(slug: string): { source: string; readme: string } {
  return {
    source: readFileSync(new URL(`../../../templates/${slug}/manifest.yaml`, import.meta.url), "utf8"),
    readme: readFileSync(new URL(`../../../templates/${slug}/README.md`, import.meta.url), "utf8")
  };
}

function manifestFor(slug: string): AgentTemplateManifest {
  const { source, readme } = readPack(slug);
  expect(source.trim().length).toBeGreaterThan(0);
  expect(readme.trim().length).toBeGreaterThan(0);
  expect(containsRawSecret(source)).toBe(false);
  expect(containsRawSecret(readme)).toBe(false);
  const validation = validateAgentTemplateManifest(parseAgentTemplateManifestProjection(source, "yaml"));
  expect(validation.errors).toEqual([]);
  if (!validation.manifest) throw new Error(`Pack ${slug} did not produce a normalized manifest.`);
  return validation.manifest;
}

/**
 * B-C3-TEMPLATE-MODE-PRECONDITION: a pack never sets its own operating mode, so the operator sets
 * it first (`hub mode set`, per the pack README). `store.applyMode` is what that governed tool
 * executes once approved.
 */
function establishPackMode(store: InMemoryHubStore, manifest: AgentTemplateManifest): void {
  if (manifest.policy?.mode) store.applyMode({ ...SCOPE, mode: manifest.policy.mode, now: NOW });
}

function manifestHasPiece(manifest: AgentTemplateManifest, piece: TemplatePuzzlePiece): boolean {
  const value = manifest[piece];
  return Array.isArray(value) ? value.length > 0 : value !== undefined && value !== null;
}

function credentialOverrides(manifest: AgentTemplateManifest): Record<string, string> {
  return Object.fromEntries((manifest.connections ?? []).flatMap((connection) =>
    Object.values(connection.credentials ?? {}).flatMap((spec: TemplateCredentialSpec) =>
      "prompt" in spec
        ? [[
            `${connection.catalogEntrySlug}.${spec.key}`,
            `vault://workspace-secret/fake-test-${manifest.id}-${connection.catalogEntrySlug}-${spec.key}`
          ]]
        : []
    )
  ));
}

function expectedPlanRefs(manifest: AgentTemplateManifest): string[] {
  return [
    ...(manifest.policy?.seatTemplateKey ? [`seat-template:${manifest.policy.seatTemplateKey}`] : []),
    ...(manifest.policy?.mode ? [`mode:${manifest.policy.mode}`] : []),
    ...(manifest.policy?.trustPresetOverrides ?? []).map((preset) => `trust-preset:${preset.toolPattern}`),
    ...(manifest.soul ? [`soul:${manifest.soul.name}`] : []),
    ...(manifest.goal ? [`goal:${manifest.goal.name}`] : []),
    ...(manifest.connections ?? []).map((connection) => `connection:${connection.catalogEntrySlug}`),
    ...(manifest.recipes ?? []).map((recipe) => `recipe:${"inline" in recipe ? recipeSlugForTitle(recipe.inline.title) : recipe.ref.slug}`),
    ...(manifest.datasets ?? []).map((dataset) => `dataset:${dataset.slug}`),
    ...(manifest.documents ?? []).map((document) => `document:${document.path}`),
    ...(manifest.operations ?? []).flatMap((operation) => [
      `operation:${operation.slug}`,
      ...(operation.datasetLinks ?? []).map((link) => `operation-dataset-link:${operation.slug}:${link.datasetRef}`)
    ]),
    ...(manifest.schedules ?? []).map((schedule) => `schedule:${schedule.name}`),
    ...(manifest.harness ? [`harness:${manifest.harness.surface}`] : [])
  ];
}

function affectedCounts(dataset: HubDataset): Record<string, number> {
  return {
    members: dataset.members.length,
    souls: dataset.soulProfiles.length,
    goals: dataset.goalProfiles.length,
    trustPresets: dataset.toolTrustPresets.length,
    extensionInstalls: dataset.extensionInstalls.length,
    projectToolBindings: dataset.projectToolBindings.length,
    tools: dataset.tools.length,
    recipes: dataset.recipes.length,
    recipeVersions: dataset.recipeVersions.length,
    datasets: dataset.datasets.length,
    datasetRows: dataset.datasetRows.length,
    datasetIngests: dataset.datasetIngests.length,
    documents: dataset.documents.length,
    documentRevisions: dataset.documentRevisions.length,
    documentChunks: dataset.documentChunks.length,
    documentIndexJobs: dataset.documentIndexJobs.length,
    operations: dataset.operations.length,
    operationDatasetLinks: dataset.operationDatasetLinks.length,
    operationCycles: dataset.operationCycles.length,
    schedules: dataset.workflowSchedules.length,
    harnessProfiles: dataset.harnessProfiles.length,
    installs: dataset.agentTemplateInstalls.length,
    receipts: dataset.receipts.length,
    resourceVersions: dataset.resourceVersions.length
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("checked-in vertical agent-template packs", () => {
  it("refuses to install a legacy template with a cyclic recipe without writing state", () => {
    const slug = PACKS[0]!;
    const manifest = manifestFor(slug);
    const importedStore = new InMemoryHubStore(createDemoDataset());
    const imported = importedStore.importAgentTemplate({ ...SCOPE, manifest, publish: true, now: NOW });
    const dataset = structuredClone(importedStore.snapshot());
    const version = dataset.agentTemplateVersions.find((item) => item.id === imported.version.id)!;
    const entry = version.manifest.recipes!.find((recipe) => "inline" in recipe)!;
    if (!("inline" in entry)) throw new Error("Pack needs an inline recipe.");
    entry.inline.steps = [{ id: "a", title: "A", type: "manual", dependsOn: ["a"] }];
    const store = new InMemoryHubStore(dataset);
    const before = structuredClone(store.snapshot());
    const credentials = credentialOverrides(manifest);
    const plan = store.planAgentTemplateInstall({ ...SCOPE, slug, credentials, now: NOW });
    expect(plan.status).toBe("blocked");
    expect(plan.recipeReadiness.some((item) => item.installBlockingChecks.some((check) => /dependency cycle/.test(check.reason)))).toBe(true);
    expect(() => store.installAgentTemplate({ ...SCOPE, slug, credentials, now: NOW })).toThrow(/install is blocked/);
    expect(store.snapshot()).toEqual(before);
  });

  it.each(PACKS)("keeps %s installed after a rejected cyclic upgrade, then upgrades and uninstalls valid dependencies", (slug) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
    const manifest = manifestFor(slug);
    const entry = manifest.recipes!.find((recipe) => "inline" in recipe)!;
    if (!("inline" in entry)) throw new Error("Pack needs an inline recipe.");
    entry.inline.steps = [
      { id: "review", title: "Review", type: "manual", dependsOn: ["prepare"] },
      { id: "prepare", title: "Prepare", type: "manual" }
    ];
    const store = new InMemoryHubStore(createDemoDataset());
    store.importAgentTemplate({ ...SCOPE, manifest, publish: true, now: NOW });
    establishPackMode(store, manifest);
    const credentials = credentialOverrides(manifest);
    expect(store.planAgentTemplateInstall({ ...SCOPE, slug, credentials, now: NOW }).status).toBe("ready");
    const installed = store.installAgentTemplate({ ...SCOPE, slug, credentials, now: NOW });
    expect(installed.install.status).toBe("installed");
    const before = structuredClone(store.snapshot());
    const invalid = structuredClone(manifest);
    invalid.templateVersion = "2.0.0";
    const invalidEntry = invalid.recipes!.find((recipe) => "inline" in recipe)!;
    if (!("inline" in invalidEntry)) throw new Error("Pack needs an inline recipe.");
    invalidEntry.inline.steps[1]!.dependsOn = ["review"];
    expect(() => store.importAgentTemplate({ ...SCOPE, manifest: invalid, publish: true, now: NOW })).toThrow(/dependency cycle/);
    expect(store.snapshot()).toEqual(before);
    manifest.templateVersion = "2.0.0";
    store.importAgentTemplate({ ...SCOPE, manifest, publish: true, now: NOW });
    const upgraded = store.installAgentTemplate({ ...SCOPE, slug, credentials, now: NOW });
    expect(upgraded.install).toMatchObject({ id: installed.install.id, status: "installed" });
    expect(upgraded.failedStep).toBeUndefined();
    const removed = store.uninstallAgentTemplate({ ...SCOPE, slug, now: NOW });
    expect(removed.install.status).toBe("uninstalled");
    expect(store.snapshot().recipeVersions.some((version) => version.manifest.steps.some((step) => step.dependsOn?.includes("prepare")))).toBe(true);
  });

  it("keeps every portable puzzle piece represented by a checked-in vertical", () => {
    expect(PACKS.length).toBeGreaterThan(0);
    const manifests = PACKS.map(manifestFor);
    for (const piece of Object.keys(TEMPLATE_PUZZLE_PIECES) as TemplatePuzzlePiece[]) {
      expect(
        manifests.some((manifest) => manifestHasPiece(manifest, piece)),
        `portable puzzle piece ${piece} needs a checked-in vertical consumer`
      ).toBe(true);
    }
  });

  it.each(PACKS)("imports, plans, installs, and converges %s", (slug) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
    const manifest = manifestFor(slug);
    expect(manifest).toMatchObject({
      id: slug,
      soul: expect.any(Object),
      goal: expect.any(Object),
      policy: expect.objectContaining({ seatTemplateKey: expect.any(String), mode: expect.any(String) }),
      harness: expect.any(Object)
    });
    for (const piece of Object.keys(TEMPLATE_PUZZLE_PIECES) as TemplatePuzzlePiece[]) {
      expect(manifestHasPiece(manifest, piece), `${slug} must exercise puzzle piece ${piece}`).toBe(true);
    }

    const initialDataset = createDemoDataset();
    const baselineRows = initialDataset.datasetRows.length;
    const baselineIngests = initialDataset.datasetIngests.length;
    const baselineCycles = initialDataset.operationCycles.length;
    const store = new InMemoryHubStore(initialDataset);
    const imported = store.importAgentTemplate({
      ...SCOPE,
      manifest,
      publish: true,
      sourceFormat: "yaml",
      now: NOW
    });
    expect(imported.template).toMatchObject({ slug, status: "published" });
    expect(imported.version).toMatchObject({ status: "published", manifest });

    // Straight after import the pack is NOT installable: its mode is not established yet, the
    // plan says so with the command to run, and the README tells the operator the same.
    const unestablished = store.planAgentTemplateInstall({ ...SCOPE, slug, credentials: credentialOverrides(manifest), now: NOW });
    expect(unestablished.status).toBe("blocked");
    expect(unestablished.blockedRefs).toEqual([`mode:${manifest.policy!.mode}`]);
    expect(unestablished.steps.find((step) => step.kind === "mode")?.reason)
      .toContain(`\`hub mode set --name ${manifest.policy!.mode} --scope project\``);
    expect(readPack(slug).readme).toContain(`hub mode set --name ${manifest.policy!.mode}`);
    establishPackMode(store, manifest);

    const expectedCredentials = credentialOverrides(manifest);
    const pendingPlan = store.planAgentTemplateInstall({ ...SCOPE, slug, now: NOW });
    expect(pendingPlan.status).toBe("pending_activation");
    expect(pendingPlan.blockedRefs).toEqual([]);
    expect(pendingPlan.pendingCredentials.map(({ connectionSlug, key }) => `${connectionSlug}.${key}`).sort())
      .toEqual(Object.keys(expectedCredentials).sort());

    const readyPlan = store.planAgentTemplateInstall({ ...SCOPE, slug, credentials: expectedCredentials, now: NOW });
    expect(readyPlan.status).toBe("ready");
    expect(readyPlan.blockedRefs).toEqual([]);
    expect(readyPlan.recipeReadiness.every((recipe) => recipe.installBlockingChecks.length === 0)).toBe(true);
    expect(readyPlan.recipeReadiness.every((recipe) => recipe.activationPendingChecks.length === 0)).toBe(true);
    const planRefs = new Set(readyPlan.steps.map((step) => `${step.kind}:${step.ref}`));
    for (const ref of expectedPlanRefs(manifest)) expect(planRefs.has(ref), `missing install-plan step ${ref}`).toBe(true);

    const first = store.installAgentTemplate({ ...SCOPE, slug, credentials: expectedCredentials, now: NOW });
    expect(first.alreadyInstalled).toBe(false);
    expect(first.failedStep).toBeUndefined();
    expect(first.install.status).toBe("installed");
    expect(first.receipt?.toolName).toBe("hub_install_agent_template");
    const snapshot = store.snapshot();
    const resolved = first.install.resolvedResources;

    const seat = snapshot.members.find((member) => member.id === resolved.seatMemberId);
    expect(seat).toMatchObject({ seatTemplateKey: manifest.policy!.seatTemplateKey, status: "invited" });
    const soul = snapshot.soulProfiles.find((profile) => profile.id === resolved.soulProfileId);
    expect(soul).toMatchObject({ name: manifest.soul!.name, summary: manifest.soul!.summary, body: manifest.soul!.body });
    const goal = snapshot.goalProfiles.find((profile) => profile.id === resolved.goalProfileId);
    expect(goal).toMatchObject({ name: manifest.goal!.name, description: manifest.goal!.description });

    for (const override of manifest.policy!.trustPresetOverrides ?? []) {
      expect(snapshot.toolTrustPresets.some((preset) =>
        resolved.trustPresetIds.includes(preset.id) &&
        preset.toolPattern === override.toolPattern &&
        preset.riskLevel === override.riskLevel &&
        preset.decision === override.decision
      )).toBe(true);
    }

    expect(resolved.extensionInstallIds).toHaveLength(manifest.connections!.length);
    for (const [index, connection] of manifest.connections!.entries()) {
      const install = snapshot.extensionInstalls.find((item) => item.id === resolved.extensionInstallIds[index]);
      const catalog = snapshot.extensionCatalog.find((entry) => entry.id === install?.catalogEntryId);
      expect(catalog?.slug).toBe(connection.catalogEntrySlug);
      const expectedRefs = Object.fromEntries(Object.values(connection.credentials ?? {}).map((spec) => {
        if ("credentialRef" in spec) return ["credentialRef", spec.credentialRef];
        return [spec.key, expectedCredentials[`${connection.catalogEntrySlug}.${spec.key}`]];
      }));
      expect(install?.credentialRefs).toEqual(expectedRefs);
      const bindings = snapshot.projectToolBindings.filter((binding) => binding.installId === install?.id);
      expect(bindings).toHaveLength(connection.bindToProjectTools ? catalog?.tools.length ?? 0 : 0);
      expect(bindings.every((binding) => binding.status === "active")).toBe(true);
    }

    expect(resolved.recipeIds).toHaveLength(manifest.recipes!.length);
    for (const recipeSpec of manifest.recipes!) {
      if (!("inline" in recipeSpec)) continue;
      const expected = validateRecipeManifest(recipeSpec.inline).manifest;
      const recipe = snapshot.recipes.find((item) => item.slug === recipeSlugForTitle(recipeSpec.inline.title));
      const version = snapshot.recipeVersions.find((item) => item.id === recipe?.currentVersionId);
      expect(recipe).toMatchObject({ status: "published", manifest: expected });
      expect(version).toMatchObject({ status: "published", manifest: expected });
      expect(resolved.recipeIds).toContain(recipe?.id);
    }

    expect(resolved.datasetIds).toHaveLength(manifest.datasets!.length);
    for (const spec of manifest.datasets!) {
      const dataset = snapshot.datasets.find((item) => item.slug === spec.slug);
      expect(dataset).toMatchObject({
        name: spec.name,
        description: spec.description ?? "",
        status: "active",
        rowSchema: validateDatasetRowSchema(spec.rowSchema),
        dims: validateDatasetDims(spec.dims)
      });
      expect(resolved.datasetIds).toContain(dataset?.id);
    }
    expect(snapshot.datasetRows).toHaveLength(baselineRows);
    expect(snapshot.datasetIngests).toHaveLength(baselineIngests);

    expect(resolved.documentIds).toHaveLength(manifest.documents!.length);
    for (const spec of manifest.documents!) {
      const document = snapshot.documents.find((item) => item.path === spec.path);
      const revision = snapshot.documentRevisions.find((item) => item.id === document?.currentRevisionId);
      expect(document).toMatchObject({ title: spec.title, status: "active" });
      expect(revision).toMatchObject({ content: spec.content });
      expect(snapshot.documentChunks.some((chunk) => chunk.documentId === document?.id)).toBe(true);
      expect(snapshot.documentIndexJobs.some((job) => job.documentId === document?.id)).toBe(true);
      expect(resolved.documentIds).toContain(document?.id);
    }

    expect(resolved.operationIds).toHaveLength(manifest.operations!.length);
    expect(resolved.operationDatasetLinkIds).toHaveLength(
      manifest.operations!.reduce((count, operation) => count + (operation.datasetLinks?.length ?? 0), 0)
    );
    for (const spec of manifest.operations!) {
      const operation = snapshot.operations.find((item) => item.slug === spec.slug);
      expect(operation).toMatchObject({
        name: spec.name,
        objective: spec.objective,
        status: spec.status ?? "draft",
        kpis: validateOperationKpis(spec.kpis)
      });
      expect(resolved.operationIds).toContain(operation?.id);
      if (spec.goalRef) expect(snapshot.goalProfiles.find((item) => item.id === operation?.goalProfileId)?.name).toBe(spec.goalRef);
      if (spec.recipeRef) expect(snapshot.recipes.find((item) => item.id === operation?.recipeId)?.slug).toBe(spec.recipeRef);
      if (spec.runbookDocumentRef) expect(snapshot.documents.find((item) => item.id === operation?.runbookDocumentId)?.path).toBe(spec.runbookDocumentRef);
      if (spec.scheduleRef) expect(snapshot.workflowSchedules.find((item) => item.id === operation?.scheduleId)?.name).toBe(spec.scheduleRef);
      for (const linkSpec of spec.datasetLinks ?? []) {
        const target = snapshot.datasets.find((item) => item.slug === linkSpec.datasetRef);
        const link = snapshot.operationDatasetLinks.find((item) => item.operationId === operation?.id && item.datasetId === target?.id);
        expect(link).toMatchObject({ role: linkSpec.role ?? "read" });
        expect(resolved.operationDatasetLinkIds).toContain(link?.id);
      }
    }
    expect(snapshot.operationCycles).toHaveLength(baselineCycles);

    expect(resolved.scheduleIds).toHaveLength(manifest.schedules!.length);
    for (const spec of manifest.schedules!) {
      const schedule = snapshot.workflowSchedules.find((item) => item.name === spec.name);
      expect(schedule).toMatchObject({
        targetKind: spec.targetKind,
        intervalMinutes: spec.intervalMinutes,
        paramValues: spec.paramValues ?? {},
        status: "active"
      });
      expect(schedule?.nextRunAt).toBe(new Date(Date.parse(NOW) + spec.intervalMinutes * 60_000).toISOString());
      if (spec.targetKind === "operation") {
        expect(snapshot.operations.find((operation) => operation.id === schedule?.targetOperationId)?.slug).toBe(spec.targetRef);
      }
      expect(resolved.scheduleIds).toContain(schedule?.id);
    }

    const harness = snapshot.harnessProfiles.find((profile) => profile.id === resolved.harnessProfileId);
    expect(harness).toMatchObject({ surface: manifest.harness!.surface, enabled: true });
    expect(harness?.rules).toEqual(expect.objectContaining(manifest.harness!.rules));
    expect(snapshot.harnessProfiles.some((profile) => profile.surface === "all" && profile.rules.mode === manifest.policy!.mode)).toBe(true);
    for (const receiptId of first.stepReceiptIds) expect(snapshot.receipts.some((receipt) => receipt.id === receiptId)).toBe(true);

    const countsAfterFirst = affectedCounts(snapshot);
    const second = store.installAgentTemplate({ ...SCOPE, slug, credentials: expectedCredentials, now: NOW });
    expect(second.alreadyInstalled).toBe(true);
    expect(second.receipt?.id).toBe(first.receipt?.id);
    expect(second.install.id).toBe(first.install.id);
    expect(second.install.receiptId).toBe(first.install.receiptId);
    expect(second.install.resolvedResources).toEqual(first.install.resolvedResources);
    expect(affectedCounts(store.snapshot())).toEqual(countsAfterFirst);
  });
});
