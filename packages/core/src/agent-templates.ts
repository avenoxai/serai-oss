import { randomUUID } from "node:crypto";
import {
  normalizeDatasetSlug,
  validateDatasetQuery,
  validateDatasetDims,
  validateDatasetRowSchema,
  type createDataset as createDatasetCore,
  type updateDataset as updateDatasetCore
} from "./datasets.js";
import type {
  archiveDocument as archiveDocumentCore,
  upsertDocument as upsertDocumentCore
} from "./documents.js";
import {
  getDocumentContent as getDocumentContentCore,
  listDocumentInventory as listDocumentInventoryCore
} from "./documents.js";
import { canMutateDocument } from "./documents/internal.js";
import type {
  bindExtensionToolToProject as bindExtensionToolToProjectCore,
  disableExtensionInstall as disableExtensionInstallCore,
  installExtension as installExtensionCore,
  ExtensionBindingResource,
  ExtensionDisableResource,
  ExtensionMutationResult
} from "./extensions.js";
import type { createGoalProfile, updateGoalProfile as updateGoalProfileCore } from "./goals.js";
import { resourceMutableInExactScope } from "./context.js";
import { adoptDormantHarnessProfile, createHarnessProfile, resolveHarnessProfiles } from "./harness.js";
import { isVaultCredentialRef } from "./mcp-config.js";
import type { disableWorkspaceMember as disableWorkspaceMemberCore } from "./members.js";
import { AGENT_SURFACES } from "./agent-surfaces.js";
import { effectiveModeEnforcement, resolveModeScope, type ModeName } from "./modes.js";
import {
  validateOperationKpis,
  type createOperation as createOperationCore,
  type linkOperationDataset as linkOperationDatasetCore,
  type setOperationStatus as setOperationStatusCore,
  type updateOperation as updateOperationCore
} from "./operations.js";
import {
  buildRecipeReadiness,
  recipeSlugForTitle,
  validateRecipeManifest,
  type RecipeImportInput,
  type RecipeImportResult
} from "./recipes.js";
import { createReceipt, sha256 } from "./receipt.js";
import { notImplementedBackends } from "./tool-router/backends.js";
import type {
  CreateWorkflowScheduleInput,
  CreateWorkflowScheduleResult,
  PauseWorkflowScheduleInput
} from "./scheduler.js";
import {
  resolveSeatTemplate,
  type OnboardSeatFromTemplateInput,
  type OnboardSeatFromTemplateResult
} from "./seat-templates.js";
import { createSoulProfile } from "./soul.js";
import type { ToolTrustPresetInput, ToolTrustPresetPlan } from "./trust-presets.js";
import { createResourceVersion } from "./versioning.js";
import type {
  AgentHarnessProfile,
  AgentSurface,
  AgentTemplate,
  AgentTemplateInstall,
  AgentTemplateManifest,
  AgentTemplateVersion,
  CapabilityRecipe,
  DatasetRecord,
  DatasetQueryRequest,
  GoalProfile,
  HubDataset,
  OperationRecord,
  ResourceVersionRecord,
  RecipeManifest,
  RecipeReadiness,
  RecipeReadinessCheck,
  SoulProfile,
  TemplateCredentialSpec,
  TemplateDatasetSpec,
  TemplateDocumentSpec,
  TemplateGoalSpec,
  TemplateHarnessSpec,
  TemplateOperationSpec,
  TemplateRecipeSpec,
  TemplateScheduleSpec,
  TemplateSoulSpec,
  TemplateTrustPresetOverride,
  ToolCallReceipt,
  ToolCatalogEntry,
  ToolTrustPreset,
  UUID,
  WorkflowSchedule,
  WorkspaceExtensionInstall
} from "./types.js";

export {
  FLYWHEEL_SETTLEMENT_REAPER_SCHEDULE_TEMPLATE,
  FLYWHEEL_WEEKLY_DIGEST_SCHEDULE_TEMPLATE,
  exportAgentTemplateManifestProjection,
  parseAgentTemplateManifestProjection,
  validateAgentTemplateManifest,
  type AgentTemplateProjectionFormat,
  type AgentTemplateValidationResult,
  type FlywheelScheduleRowTemplate
} from "./agent-templates/manifest.js";
import {
  normalizeTemplateDocumentPath,
  validateAgentTemplateManifest,
  type AgentTemplateProjectionFormat,
  type AgentTemplateValidationResult
} from "./agent-templates/manifest.js";
import { isoInstantAtOrBefore, isoInstantToEpochNanos } from "./iso-instant.js";

function trustPresetCoversOverride(
  preset: ToolTrustPreset,
  override: TemplateTrustPresetOverride,
  input: { now?: string } = {}
): boolean {
  // A stored expiry that is not an instant never counts as cover (it used to be compared as a
  // string, or skipped when empty): the plan creates a fresh preset instead of relying on it.
  if (input.now && preset.expiresAt != null && (
    isoInstantToEpochNanos(preset.expiresAt) === null ||
    isoInstantAtOrBefore(preset.expiresAt, input.now)
  )) return false;
  if (preset.toolPattern !== override.toolPattern || preset.decision !== override.decision) return false;
  return preset.riskLevel === undefined || preset.riskLevel === override.riskLevel;
}

function normalizeTemplateDocumentContent(value: string): string {
  return value.replace(/\r\n?/g, "\n");
}

// ---------------------------------------------------------------------------------
// Import + install planning. Import persists the manifest as a versioned template
// (clone of importRecipeOnStore); planning is a READ-ONLY walk that resolves every
// manifest section against workspace state and reports what apply would do. The
// apply orchestrator builds on both.
// ---------------------------------------------------------------------------------

export interface AgentTemplateImportInput {
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  manifest: unknown;
  templateId?: UUID;
  publish?: boolean;
  sourceFormat?: AgentTemplateProjectionFormat | "object";
  now?: string;
}

export interface AgentTemplateImportResult {
  template: AgentTemplate;
  version: AgentTemplateVersion;
  receipt: ToolCallReceipt;
  resourceVersion: ResourceVersionRecord;
  validation: AgentTemplateValidationResult;
}

export interface AgentTemplateStore {
  snapshot(): HubDataset;
  appendAgentTemplate(template: AgentTemplate): AgentTemplate;
  appendAgentTemplateVersion(version: AgentTemplateVersion): AgentTemplateVersion;
  appendReceipt(receipt: ToolCallReceipt): ToolCallReceipt;
  appendResourceVersion(version: ResourceVersionRecord): ResourceVersionRecord;
}

// Same scope rule recipes.ts keeps module-private: workspace match, global rows
// visible everywhere in the workspace, project rows only in their project.
function inScope(resource: { workspaceId: UUID; projectId?: UUID; scope?: string }, workspaceId: UUID, projectId?: UUID): boolean {
  if (resource.workspaceId !== workspaceId) return false;
  if (!resource.projectId || resource.scope === "global") return true;
  return Boolean(projectId && resource.projectId === projectId);
}

export function listAgentTemplates(dataset: HubDataset, input: { workspaceId: UUID; projectId?: UUID }): AgentTemplate[] {
  return dataset.agentTemplates
    .filter((item) => inScope(item, input.workspaceId, input.projectId))
    .sort((a, b) => a.displayName.localeCompare(b.displayName));
}

export function resolveAgentTemplate(dataset: HubDataset, input: { workspaceId: UUID; projectId?: UUID; templateId?: UUID; slug?: string }): AgentTemplate | undefined {
  // Template ids are pinned to a lowercase slug (TEMPLATE_ID_PATTERN); the web install route trims, so read it alike here.
  const slug = input.slug?.trim().toLowerCase();
  return listAgentTemplates(dataset, input).find((item) =>
    (input.templateId && item.id === input.templateId) ||
    (slug && item.slug === slug)
  );
}

export function currentAgentTemplateVersion(dataset: HubDataset, template: AgentTemplate, versionId?: UUID): AgentTemplateVersion | undefined {
  if (versionId) return dataset.agentTemplateVersions.find((item) => item.id === versionId && item.templateId === template.id);
  return dataset.agentTemplateVersions.find((item) => item.id === template.currentVersionId) ??
    [...dataset.agentTemplateVersions].reverse().find((item) => item.templateId === template.id);
}

export function importAgentTemplateOnStore(store: AgentTemplateStore, input: AgentTemplateImportInput): AgentTemplateImportResult {
  const validation = validateAgentTemplateManifest(input.manifest);
  if (!validation.valid || !validation.manifest) {
    throw new Error(`Invalid agent template manifest: ${validation.errors.join(" ")}`);
  }
  const now = input.now ?? new Date().toISOString();
  const manifest = validation.manifest;
  const dataset = store.snapshot();
  // The manifest id IS the durable slug (the validator pins its shape), unlike
  // recipes where the slug derives from the display title.
  const slug = manifest.id;
  let existing: AgentTemplate | undefined;
  if (input.templateId) {
    existing = dataset.agentTemplates.find((item) => item.id === input.templateId);
    if (existing && (existing.workspaceId !== input.workspaceId || existing.projectId !== input.projectId)) {
      throw new Error(`Agent template ${input.templateId} belongs to a different workspace/project scope.`);
    }
  } else {
    existing = dataset.agentTemplates.find((item) => item.workspaceId === input.workspaceId && item.projectId === input.projectId && item.slug === slug);
  }
  const templateId = existing?.id ?? input.templateId ?? randomUUID();
  const priorVersions = dataset.agentTemplateVersions.filter((item) => item.templateId === templateId);
  const versionNumber = priorVersions.reduce((max, item) => Math.max(max, item.versionNumber), 0) + 1;
  const manifestHash = sha256(manifest);
  const version: AgentTemplateVersion = {
    id: randomUUID(),
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    scope: input.projectId ? "project" : "global",
    templateId,
    versionNumber,
    status: input.publish ? "published" : "draft",
    manifestHash,
    manifest,
    sourceFormat: input.sourceFormat ?? "object",
    createdBy: input.actorId,
    createdAt: now,
    publishedAt: input.publish ? now : undefined
  };
  const receipt = store.appendReceipt(createReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    toolName: "hub_import_agent_template",
    riskLevel: "write",
    status: "planned",
    outputHash: sha256({ templateId, versionId: version.id, manifestHash }),
    metadata: { templateId, templateVersionId: version.id, manifestHash, published: Boolean(input.publish) },
    input: { templateId, manifestHash, publish: Boolean(input.publish), sourceFormat: input.sourceFormat ?? "object" }
  }));
  version.sourceReceiptId = receipt.id;
  const template: AgentTemplate = {
    id: templateId,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    scope: input.projectId ? "project" : "global",
    slug,
    displayName: manifest.displayName,
    description: manifest.description,
    status: input.publish ? "published" : (existing?.status ?? "draft"),
    currentVersionId: version.id,
    manifest,
    createdBy: existing?.createdBy ?? input.actorId,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
    publishedAt: input.publish ? now : existing?.publishedAt,
    receiptId: receipt.id,
    metadata: existing?.metadata
  };
  const resourceVersion = store.appendResourceVersion(createResourceVersion({
    dataset,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    resourceKind: "agent_template",
    resourceId: template.id,
    resourceName: template.displayName,
    operation: existing ? "update" : "create",
    snapshot: { template, version },
    changeSummary: `${input.publish ? "Published" : "Imported"} agent template ${template.displayName} ${manifest.templateVersion} (rev ${versionNumber}).`,
    sourceReceiptIds: [receipt.id]
  }).version);
  store.appendAgentTemplateVersion(version);
  store.appendAgentTemplate(template);
  return { template, version, receipt, resourceVersion, validation };
}

export type AgentTemplateInstallStepKind =
  | "seat-template"
  | "mode"
  | "trust-preset"
  | "soul"
  | "goal"
  | "dataset"
  | "document"
  | "operation"
  | "operation-dataset-link"
  | "connection"
  | "recipe"
  | "schedule"
  | "harness";

/**
 * What apply will do for one manifest section:
 * - create: the resource does not exist in scope; apply creates it.
 * - converge: an equivalent resource exists; apply reuses/reconciles it instead of duplicating.
 * - skip: nothing to materialize (e.g. a referenced recipe the workspace already provides).
 * - blocked: a reference the workspace cannot satisfy; apply must not run.
 * - pending_activation: a prompt credential must be collected and vaulted first; apply
 *   defers this step and records the install as pending_activation.
 */
export type AgentTemplateInstallStepAction = "create" | "converge" | "skip" | "blocked" | "pending_activation";

export interface AgentTemplateInstallPlanStep {
  kind: AgentTemplateInstallStepKind;
  ref: string;
  action: AgentTemplateInstallStepAction;
  reason: string;
}

export type AgentTemplateInstallPlanStatus = "ready" | "pending_activation" | "blocked";

export interface AgentTemplateInstallPlan {
  templateId: UUID;
  templateVersionId: UUID;
  manifestHash: string;
  status: AgentTemplateInstallPlanStatus;
  steps: AgentTemplateInstallPlanStep[];
  recipeReadiness: AgentTemplateRecipeReadinessPlan[];
  pendingCredentials: Array<{ connectionSlug: string; key: string }>;
  blockedRefs: string[];
}

export interface AgentTemplateRecipeReadinessPlan {
  recipeRef: string;
  source: "inline" | "reference";
  /** Runtime readiness as evaluated by the canonical recipe planner. */
  readiness: RecipeReadiness;
  /** Checks that must be satisfied before this template can be installed. */
  installBlockingChecks: RecipeReadinessCheck[];
  /** Runtime inputs collected when the recipe runs; these never block installation. */
  runtimeParameterChecks: RecipeReadinessCheck[];
  /** Credential checks deferred by a template connection's prompt placeholders. */
  activationPendingChecks: RecipeReadinessCheck[];
}

export interface AgentTemplatePlanInstallInput {
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  surface: AgentSurface;
  templateId?: UUID;
  slug?: string;
  versionId?: UUID;
  /**
   * Vault references collected for `{ prompt: true }` credential slots, keyed
   * `"<connectionSlug>.<key>"`. The wizard/CLI vaults the collected secret and passes
   * the reference here — a raw secret is rejected, never accepted as an override.
   */
  credentials?: Record<string, string>;
  now?: string;
}

/** Recipe slugs the template itself provides (inline manifests + workspace refs). */
function templateRecipeSlugs(recipes: TemplateRecipeSpec[] | undefined): Set<string> {
  const slugs = new Set<string>();
  for (const entry of recipes ?? []) {
    if ("inline" in entry) slugs.add(recipeSlugForTitle(entry.inline.title));
    else slugs.add(entry.ref.slug);
  }
  return slugs;
}

function activeTemplateInstall(
  dataset: HubDataset,
  input: AgentTemplatePlanInstallInput,
  templateId: UUID
): AgentTemplateInstall | undefined {
  return dataset.agentTemplateInstalls.find((item) =>
    item.workspaceId === input.workspaceId &&
    item.projectId === input.projectId &&
    item.templateId === templateId &&
    item.status !== "uninstalled"
  );
}

function installedManifest(dataset: HubDataset, install: AgentTemplateInstall | undefined): AgentTemplateManifest | undefined {
  if (!install) return undefined;
  return dataset.agentTemplateVersions.find((item) => item.id === install.templateVersionId)?.manifest;
}

function sameCanonical(left: unknown, right: unknown): boolean {
  return sha256(left) === sha256(right);
}

function canonicalSoulSpec(spec: TemplateSoulSpec): Record<string, unknown> {
  return {
    name: spec.name,
    summary: spec.summary,
    body: spec.body,
    toneTags: spec.toneTags ?? [],
    boundaries: spec.boundaries ?? [],
    anchors: spec.anchors ?? [],
    injectionMode: spec.injectionMode ?? "session-start",
    appliesToSurfaces: spec.appliesToSurfaces ?? []
  };
}

function canonicalSoulProfile(profile: SoulProfile): Record<string, unknown> {
  return canonicalSoulSpec(profile);
}

function clampTemplateNumber(value: number, maximum: number): number {
  return Number(Math.max(0.25, Math.min(maximum, value)).toFixed(3));
}

function canonicalGoalSpec(spec: TemplateGoalSpec): Record<string, unknown> {
  const sourceWeightOverrides = Object.fromEntries(Object.entries(spec.sourceWeightOverrides ?? {})
    .map(([key, value]) => [key, clampTemplateNumber(value, 3)]));
  const canonicalBoosts = (boosts: Record<string, number> | undefined) => Object.fromEntries(
    Object.entries(boosts ?? {})
      .map(([key, value]) => [key.trim(), clampTemplateNumber(value, 5)] as const)
      .filter(([key]) => Boolean(key))
  );
  return {
    name: spec.name,
    description: spec.description ?? "",
    anchors: [...new Set((spec.anchors ?? []).map((item) => item.trim()).filter(Boolean))],
    sourceWeightOverrides,
    toolBoosts: canonicalBoosts(spec.toolBoosts),
    skillBoosts: canonicalBoosts(spec.skillBoosts)
  };
}

function canonicalGoalProfile(profile: GoalProfile): Record<string, unknown> {
  return {
    name: profile.name,
    description: profile.description,
    anchors: profile.anchors,
    sourceWeightOverrides: profile.sourceWeightOverrides,
    toolBoosts: profile.toolBoosts,
    skillBoosts: profile.skillBoosts
  };
}

function canonicalRecipeManifest(manifest: RecipeManifest): RecipeManifest {
  return validateRecipeManifest(manifest).manifest ?? manifest;
}

function canonicalDatasetShape(spec: Pick<TemplateDatasetSpec, "slug" | "rowSchema" | "dims">): Record<string, unknown> {
  return {
    slug: normalizeDatasetSlug(spec.slug),
    rowSchema: validateDatasetRowSchema(spec.rowSchema),
    dims: validateDatasetDims(spec.dims)
  };
}

function canonicalDatasetRecordShape(dataset: DatasetRecord): Record<string, unknown> {
  return canonicalDatasetShape(dataset);
}

function canonicalDatasetMutable(spec: Pick<TemplateDatasetSpec, "name" | "description">): Record<string, unknown> {
  return { name: spec.name.trim(), description: (spec.description ?? "").trim() };
}

function canonicalDatasetRecordMutable(dataset: DatasetRecord): Record<string, unknown> {
  return { name: dataset.name.trim(), description: dataset.description.trim() };
}

function canonicalDocumentSpec(spec: TemplateDocumentSpec): Record<string, unknown> {
  return {
    path: normalizeTemplateDocumentPath(spec.path),
    title: spec.title.trim(),
    content: normalizeTemplateDocumentContent(spec.content)
  };
}

function canonicalDocumentState(
  dataset: HubDataset,
  document: HubDataset["documents"][number]
): Record<string, unknown> | undefined {
  const revision = dataset.documentRevisions.find((item) =>
    item.id === document.currentRevisionId && item.documentId === document.id
  );
  if (!revision) return undefined;
  return {
    path: document.path,
    title: document.title.trim(),
    content: normalizeTemplateDocumentContent(revision.content)
  };
}

function authorizedCanonicalDocumentState(
  dataset: HubDataset,
  input: Pick<AgentTemplatePlanInstallInput, "workspaceId" | "projectId" | "actorId" | "surface" | "now">,
  document: HubDataset["documents"][number]
): Record<string, unknown> | undefined {
  try {
    const result = getDocumentContentCore({
      dataset,
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId,
      surface: input.surface,
      documentId: document.id,
      now: input.now
    });
    return {
      path: result.document.path,
      title: result.document.title.trim(),
      content: normalizeTemplateDocumentContent(result.content)
    };
  } catch {
    // Planning must not turn private or incomplete document state into a content oracle.
    return undefined;
  }
}

function visibleActiveExactScopeDocumentsAtPath(
  dataset: HubDataset,
  input: Pick<AgentTemplatePlanInstallInput, "workspaceId" | "projectId" | "actorId" | "surface" | "now">,
  path: string
): HubDataset["documents"] {
  const visible = listDocumentInventoryCore({
    dataset,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    surface: input.surface,
    status: "active",
    now: input.now
  }).documents;
  return visible.filter((document) =>
    document.path === path &&
    resourceMutableInExactScope(document, input.workspaceId, input.projectId)
  );
}

function templateDocumentSourceUri(
  input: Pick<AgentTemplatePlanInstallInput, "workspaceId" | "projectId" | "actorId">,
  templateId: UUID,
  path: string
): string {
  return `serai://agent-templates/${input.workspaceId}/${input.projectId ?? "global"}/${templateId}/${input.actorId}/${path}`;
}

function visibleTemplateSourceUriCollisions(
  dataset: HubDataset,
  input: Pick<AgentTemplatePlanInstallInput, "workspaceId" | "projectId" | "actorId" | "surface" | "now">,
  templateId: UUID,
  path: string
): HubDataset["documents"] {
  const sourceUri = templateDocumentSourceUri(input, templateId, path);
  const visible = listDocumentInventoryCore({
    dataset,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    surface: input.surface,
    status: "active",
    now: input.now
  }).documents;
  return visible.filter((document) =>
    document.sourceUri === sourceUri &&
    document.path !== path &&
    resourceMutableInExactScope(document, input.workspaceId, input.projectId)
  );
}

/**
 * Agent-template installs keep a scope-wide ownership ledger so uninstall can
 * reverse every resource the install created. Document ids in that ledger are
 * audience-sensitive, however, and must never be returned raw to another seat.
 */
export function projectAgentTemplateInstallForActor(
  dataset: HubDataset,
  install: AgentTemplateInstall,
  input: Pick<AgentTemplatePlanInstallInput, "workspaceId" | "projectId" | "actorId" | "surface" | "now">
): AgentTemplateInstall {
  const visibleDocumentIds = new Set(listDocumentInventoryCore({
    dataset,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    surface: input.surface,
    status: "all",
    now: input.now
  }).documents.map((document) => document.id));
  const resolvedResources: AgentTemplateInstall["resolvedResources"] = {
    ...install.resolvedResources,
    documentIds: install.resolvedResources.documentIds?.filter((id) => visibleDocumentIds.has(id)) ?? []
  };
  if (install.resolvedResources.created) {
    resolvedResources.created = {
      ...install.resolvedResources.created,
      documentIds: install.resolvedResources.created.documentIds?.filter((id) => visibleDocumentIds.has(id)) ?? []
    };
  }
  return { ...install, resolvedResources };
}

function projectAgentTemplateResourceVersionForActor(
  resourceVersion: ResourceVersionRecord | undefined,
  install: AgentTemplateInstall
): ResourceVersionRecord | undefined {
  if (!resourceVersion) return undefined;
  return {
    ...resourceVersion,
    snapshot: { ...resourceVersion.snapshot, install }
  };
}

function ownedTemplateDocumentForPath(
  dataset: HubDataset,
  install: AgentTemplateInstall | undefined,
  path: string
): HubDataset["documents"][number] | undefined {
  const createdIds = new Set(install?.resolvedResources.created?.documentIds ?? []);
  if (createdIds.size === 0) return undefined;
  return dataset.documents.find((document) =>
    createdIds.has(document.id) &&
    document.metadata?.installedByTemplateId === install?.templateId &&
    document.metadata?.installedByTemplateDocumentPath === path
  );
}

function templateOwnsDocument(
  install: AgentTemplateInstall | undefined,
  document: HubDataset["documents"][number],
  path: string,
  input: Pick<AgentTemplatePlanInstallInput, "workspaceId" | "projectId">
): boolean {
  return install?.resolvedResources.created?.documentIds?.includes(document.id) === true &&
    document.metadata?.installedByTemplateId === install.templateId &&
    document.metadata?.installedByTemplateDocumentPath === path &&
    resourceMutableInExactScope(document, input.workspaceId, input.projectId);
}

function templateDatasetBackrefsMaterialized(
  dataset: HubDataset,
  install: AgentTemplateInstall,
  manifest: AgentTemplateManifest
): boolean {
  const resolvedIds = new Set(install.resolvedResources.datasetIds ?? []);
  return (manifest.datasets ?? []).every((spec) => {
    const slug = normalizeDatasetSlug(spec.slug);
    const matches = dataset.datasets.filter((item) =>
      item.workspaceId === install.workspaceId &&
      item.status !== "archived" &&
      normalizeDatasetSlug(item.slug) === slug
    );
    if (matches.length !== 1) return false;
    const existing = matches[0];
    if (!existing || (existing.projectId && existing.projectId !== install.projectId)) return false;
    return resolvedIds.has(existing.id) &&
      sameCanonical(canonicalDatasetRecordShape(existing), canonicalDatasetShape(spec));
  });
}

function templateDocumentBackrefsMaterialized(
  dataset: HubDataset,
  install: AgentTemplateInstall,
  manifest: AgentTemplateManifest,
  input: Pick<AgentTemplatePlanInstallInput, "workspaceId" | "projectId" | "actorId" | "surface" | "now">
): boolean {
  const resolvedIds = new Set(install.resolvedResources.documentIds ?? []);
  return (manifest.documents ?? []).every((spec) => {
    const path = normalizeTemplateDocumentPath(spec.path);
    const matches = visibleActiveExactScopeDocumentsAtPath(dataset, input, path);
    if (matches.length !== 1) return false;
    const document = matches[0];
    const actual = document ? authorizedCanonicalDocumentState(dataset, input, document) : undefined;
    return Boolean(document && actual && resolvedIds.has(document.id) && sameCanonical(actual, canonicalDocumentSpec(spec)));
  });
}

function canonicalOperationSpec(spec: TemplateOperationSpec): Record<string, unknown> {
  return {
    name: spec.name.trim(),
    slug: normalizeDatasetSlug(spec.slug),
    objective: spec.objective.trim(),
    status: spec.status ?? "draft",
    kpis: validateOperationKpis(spec.kpis ?? []),
    goalRef: spec.goalRef?.trim(),
    recipeRef: spec.recipeRef?.trim(),
    runbookDocumentRef: spec.runbookDocumentRef ? normalizeTemplateDocumentPath(spec.runbookDocumentRef) : undefined,
    scheduleRef: spec.scheduleRef?.trim()
  };
}

function canonicalOperationBody(value: Record<string, unknown>): Record<string, unknown> {
  const { scheduleRef: _scheduleRef, status: _status, ...rest } = value;
  return rest;
}

function activeOperationBySlug(dataset: HubDataset, workspaceId: UUID, slug: string): OperationRecord | undefined {
  return dataset.operations.find((operation) =>
    operation.workspaceId === workspaceId &&
    operation.status !== "archived" &&
    normalizeDatasetSlug(operation.slug) === normalizeDatasetSlug(slug)
  );
}

function datasetByTemplateRef(
  dataset: HubDataset,
  input: Pick<AgentTemplatePlanInstallInput, "workspaceId" | "projectId">,
  datasetRef: string
): DatasetRecord | undefined {
  const slug = normalizeDatasetSlug(datasetRef);
  const matches = dataset.datasets.filter((item) =>
    item.workspaceId === input.workspaceId && item.status !== "archived" && normalizeDatasetSlug(item.slug) === slug
  );
  if (matches.length !== 1) return undefined;
  const match = matches[0];
  return match && (!match.projectId || match.projectId === input.projectId) ? match : undefined;
}

function projectedDatasetByTemplateRef(
  dataset: HubDataset,
  manifest: AgentTemplateManifest,
  input: Pick<AgentTemplatePlanInstallInput, "workspaceId" | "projectId">,
  datasetRef: string
): DatasetRecord | undefined {
  const existing = datasetByTemplateRef(dataset, input, datasetRef);
  if (existing) return existing;
  const slug = normalizeDatasetSlug(datasetRef);
  const spec = (manifest.datasets ?? []).find((candidate) => normalizeDatasetSlug(candidate.slug) === slug);
  if (!spec) return undefined;
  return {
    id: `projected-dataset:${slug}`,
    workspaceId: input.workspaceId,
    scope: input.projectId ? "project" : "global",
    ...(input.projectId ? { projectId: input.projectId } : {}),
    ownerId: "projected-template-owner",
    name: spec.name.trim(),
    slug,
    description: spec.description?.trim() ?? "",
    status: "active",
    rowSchema: spec.rowSchema,
    dims: spec.dims ?? [],
    createdAt: "1970-01-01T00:00:00.000Z",
    updatedAt: "1970-01-01T00:00:00.000Z"
  };
}

function validateOperationKpiDatasetSchemas(
  dataset: HubDataset,
  manifest: AgentTemplateManifest,
  input: Pick<AgentTemplatePlanInstallInput, "workspaceId" | "projectId">,
  spec: TemplateOperationSpec
): string[] {
  const errors: string[] = [];
  for (const kpi of validateOperationKpis(spec.kpis ?? [])) {
    if (!kpi.source) continue;
    const target = projectedDatasetByTemplateRef(dataset, manifest, input, kpi.source.dataset);
    if (!target) continue;
    const substituteCycleBound = (value: unknown): unknown =>
      value === "$cycleStart" ? "2026-01-01T00:00:00.000Z" :
        value === "$cycleEnd" ? "2026-01-02T00:00:00.000Z" : value;
    const request: DatasetQueryRequest = {
      dataset: target.slug,
      where: kpi.source.where?.map((condition) => ({
        ...condition,
        value: Array.isArray(condition.value)
          ? condition.value.map(substituteCycleBound) as typeof condition.value
          : substituteCycleBound(condition.value) as typeof condition.value
      })),
      aggregates: [{ ...kpi.source.aggregate, as: kpi.key }]
    };
    try {
      validateDatasetQuery(request, target);
    } catch (error) {
      errors.push(`KPI '${kpi.key}' is incompatible with dataset '${target.slug}': ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return errors;
}

function canonicalOperationRecord(
  dataset: HubDataset,
  input: Pick<AgentTemplatePlanInstallInput, "workspaceId" | "projectId" | "actorId" | "surface" | "now">,
  operation: OperationRecord
): Record<string, unknown> {
  const goal = operation.goalProfileId
    ? dataset.goalProfiles.find((item) => item.id === operation.goalProfileId && inScope(item, input.workspaceId, input.projectId))
    : undefined;
  const recipe = operation.recipeId
    ? dataset.recipes.find((item) => item.id === operation.recipeId && inScope(item, input.workspaceId, input.projectId))
    : undefined;
  const visibleDocumentIds = new Set(listDocumentInventoryCore({
    dataset,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    surface: input.surface,
    status: "all",
    now: input.now
  }).documents.map((document) => document.id));
  const runbook = operation.runbookDocumentId && visibleDocumentIds.has(operation.runbookDocumentId)
    ? dataset.documents.find((item) => item.id === operation.runbookDocumentId)
    : undefined;
  const schedule = operation.scheduleId
    ? dataset.workflowSchedules.find((item) => item.id === operation.scheduleId && inScope(item, input.workspaceId, input.projectId))
    : undefined;
  return {
    name: operation.name.trim(),
    slug: normalizeDatasetSlug(operation.slug),
    objective: operation.objective.trim(),
    status: operation.status,
    kpis: validateOperationKpis(operation.kpis),
    goalRef: operation.goalProfileId ? goal?.name ?? "__unresolved_goal__" : undefined,
    recipeRef: operation.recipeId ? recipe?.slug ?? "__unresolved_recipe__" : undefined,
    runbookDocumentRef: operation.runbookDocumentId ? runbook?.path ?? "__unresolved_runbook__" : undefined,
    scheduleRef: operation.scheduleId ? schedule?.name ?? "__unresolved_schedule__" : undefined
  };
}

function templateOwnsOperation(
  install: AgentTemplateInstall | undefined,
  operation: OperationRecord,
  operationSlug: string,
  input: Pick<AgentTemplatePlanInstallInput, "workspaceId" | "projectId">
): boolean {
  return install?.resolvedResources.created?.operationIds?.includes(operation.id) === true &&
    operation.metadata?.installedByTemplateId === install.templateId &&
    operation.metadata?.installedByTemplateOperationSlug === normalizeDatasetSlug(operationSlug) &&
    resourceMutableInExactScope(operation, input.workspaceId, input.projectId);
}

function templateOperationLinkRef(operationSlug: string, datasetRef: string): string {
  return `${normalizeDatasetSlug(operationSlug)}:${normalizeDatasetSlug(datasetRef)}`;
}

function templateOperationBackrefsMaterialized(
  dataset: HubDataset,
  install: AgentTemplateInstall,
  manifest: AgentTemplateManifest,
  input: Pick<AgentTemplatePlanInstallInput, "workspaceId" | "projectId" | "actorId" | "surface" | "now">
): boolean {
  const operationIds = new Set(install.resolvedResources.operationIds ?? []);
  const linkIds = new Set(install.resolvedResources.operationDatasetLinkIds ?? []);
  return (manifest.operations ?? []).every((spec) => {
    const operation = activeOperationBySlug(dataset, input.workspaceId, spec.slug);
    if (!operation || !inScope(operation, input.workspaceId, input.projectId) || !operationIds.has(operation.id)) return false;
    if (!sameCanonical(canonicalOperationRecord(dataset, input, operation), canonicalOperationSpec(spec))) return false;
    return (spec.datasetLinks ?? []).every((linkSpec) => {
      const target = datasetByTemplateRef(dataset, input, linkSpec.datasetRef);
      if (!target) return false;
      const link = dataset.operationDatasetLinks.find((candidate) =>
        candidate.operationId === operation.id && candidate.datasetId === target.id
      );
      return Boolean(link && linkIds.has(link.id) && link.role === (linkSpec.role ?? "read"));
    });
  });
}

function templateBackrefsMaterialized(
  dataset: HubDataset,
  install: AgentTemplateInstall,
  manifest: AgentTemplateManifest,
  input: Pick<AgentTemplatePlanInstallInput, "workspaceId" | "projectId" | "actorId" | "surface" | "now">
): boolean {
  return templateDatasetBackrefsMaterialized(dataset, install, manifest) &&
    templateDocumentBackrefsMaterialized(dataset, install, manifest, input) &&
    templateOperationBackrefsMaterialized(dataset, install, manifest, input);
}

function scheduleTargetRef(dataset: HubDataset, schedule: WorkflowSchedule): string | undefined {
  if (schedule.targetKind === "recipe") return schedule.targetRecipeSlug ?? schedule.targetRecipeId;
  if (schedule.targetKind === "tool") return schedule.targetToolName;
  if (schedule.targetKind === "workflow") return schedule.targetWorkflowId;
  if (schedule.targetKind === "operation") {
    return dataset.operations.find((operation) => operation.id === schedule.targetOperationId)?.slug ?? schedule.targetOperationId;
  }
  return undefined;
}

function canonicalScheduleSpec(spec: TemplateScheduleSpec): Record<string, unknown> {
  return {
    name: spec.name,
    targetKind: spec.targetKind,
    targetRef: spec.targetRef,
    intervalMinutes: spec.intervalMinutes,
    paramValues: spec.paramValues ?? {}
  };
}

function canonicalSchedule(dataset: HubDataset, schedule: WorkflowSchedule): Record<string, unknown> {
  return {
    name: schedule.name,
    targetKind: schedule.targetKind,
    targetRef: scheduleTargetRef(dataset, schedule),
    intervalMinutes: schedule.intervalMinutes,
    paramValues: schedule.paramValues ?? {}
  };
}

function harnessMatchesSpec(profile: AgentHarnessProfile, spec: TemplateHarnessSpec): boolean {
  return Object.entries(spec.rules).every(([key, value]) =>
    sameCanonical(profile.rules[key as keyof AgentHarnessProfile["rules"]], value)
  );
}

/**
 * The harness section a template may write (B-C3-TEMPLATE-MODE-PRECONDITION). The operating-mode
 * marker (`rules.mode`) is written only by the governed mode tools. validateAgentTemplateManifest
 * refuses it, but a version imported before that check can still carry one, so it is dropped here:
 * a template can neither forge the marker the mode precondition reads nor erase a real one.
 *
 * The same holds for the three safety controls (`requireHubForTools`, `requireReceipts`,
 * `blockRawCredentials`): validation refuses `false`, and a version stored before that check is
 * read with the control on, so no install path can layer `false` onto a profile. An owned profile
 * an older install already wrote `false` into then no longer matches its prior version, and the
 * upgrade plan reports it as drift instead of carrying the disabled control forward.
 */
function templateHarnessSpec(spec: TemplateHarnessSpec): TemplateHarnessSpec {
  const { mode: _marker, ...rules } = spec.rules;
  for (const key of ["requireHubForTools", "requireReceipts", "blockRawCredentials"] as const) {
    if (rules[key] === false) rules[key] = true;
  }
  return { surface: spec.surface, rules };
}

/**
 * A template may tighten the hook posture to `binding`; it may not lower it. `advisory` turns the
 * PreToolUse gate into record-only, which is the hook half of what `yolo` does, so a template that
 * asks for it is honored only where every surface its profile would govern is ALREADY effectively
 * advisory.
 *
 * "Effectively" is what the hook reads, not one profile's raw `rules.enforcement`:
 *  - expiry-aware: a time-boxed mode whose presets lapsed is binding again although its profile
 *    still says advisory (effectiveModeEnforcement, on the hub wall clock);
 *  - per surface: an `all`-surface profile governs every surface that has no exact-surface profile
 *    of its own in the install scope, so each of those is checked, not whichever profile happens
 *    to sort first.
 * A surface no enabled profile governs yet has no posture to lower.
 */
function templateHarnessLowersEnforcement(
  dataset: HubDataset,
  input: { workspaceId: UUID; projectId?: UUID },
  spec: TemplateHarnessSpec
): boolean {
  if (spec.rules.enforcement !== "advisory") return false;
  const now = new Date().toISOString();
  const surfaces = spec.surface === "all"
    ? AGENT_SURFACES.filter((surface) => !dataset.harnessProfiles.some((profile) =>
        profile.enabled && profile.surface === surface && resourceMutableInExactScope(profile, input.workspaceId, input.projectId)))
    : [spec.surface];
  return surfaces.some((surface) => {
    const scope = { workspaceId: input.workspaceId, projectId: input.projectId, surface };
    if (resolveHarnessProfiles(dataset, scope).length === 0) return false;
    return effectiveModeEnforcement(dataset, { ...scope, now }).enforcement !== "advisory";
  });
}

const TEMPLATE_HARNESS_LOWERS_ENFORCEMENT =
  "Harness enforcement 'advisory' would lower this scope's hook enforcement. A template never lowers the enforcement posture: establish an advisory operating mode with `hub mode set` first, or drop harness.rules.enforcement from the template.";

function harnessBaselineRules(
  dataset: HubDataset,
  input: { workspaceId: UUID; projectId?: UUID },
  surface: AgentHarnessProfile["surface"]
): AgentHarnessProfile["rules"] {
  const base = createHarnessProfile({ workspaceId: input.workspaceId, projectId: input.projectId, surface });
  const governingAll = dataset.harnessProfiles.find(
    (profile) => resourceMutableInExactScope(profile, input.workspaceId, input.projectId) && profile.surface === "all" && profile.enabled
  );
  return {
    ...base.rules,
    ...(governingAll
      ? { enforcement: governingAll.rules.enforcement, ...(governingAll.rules.mode ? { mode: governingAll.rules.mode } : {}) }
      : {})
  };
}

function upgradeConvergenceStep(input: {
  kind: AgentTemplateInstallStepKind;
  ref: string;
  actual: unknown;
  priorDesired: unknown;
  nextDesired: unknown;
  owned: boolean;
}): AgentTemplateInstallPlanStep {
  // A version bump that leaves this section unchanged must preserve the existing
  // convergence contract, including legacy installs that reused a non-owned row.
  if (sameCanonical(input.priorDesired, input.nextDesired)) {
    return { kind: input.kind, ref: input.ref, action: "converge", reason: "Template section is unchanged from the installed version." };
  }
  if (sameCanonical(input.actual, input.nextDesired)) {
    return { kind: input.kind, ref: input.ref, action: "converge", reason: "Resource already matches the requested template version." };
  }
  if (input.owned && sameCanonical(input.actual, input.priorDesired)) {
    return { kind: input.kind, ref: input.ref, action: "converge", reason: "Template-owned resource will be updated in place." };
  }
  return {
    kind: input.kind,
    ref: input.ref,
    action: "blocked",
    reason: input.owned
      ? "Template-owned resource has manual drift; refusing to overwrite operator changes."
      : "Existing resource differs from the requested template version and is not owned by this install."
  };
}

export interface AgentTemplateModePrecondition {
  /** True only when the requested mode is the live, governing mode for the install scope. */
  established: boolean;
  /** The scope `hub mode set` must target to satisfy the template. */
  scope: "workspace" | "project";
  /** The mode governing the scope right now; undefined means hub defaults (no mode was set). */
  activeMode?: ModeName;
  /** The governing mode is time-boxed and every one of its presets has lapsed. */
  expiredOut: boolean;
  /** The exact governed command that establishes the requested mode. */
  command: string;
  reason: string;
}

/**
 * B-C3-TEMPLATE-MODE-PRECONDITION. A template never changes an operating mode.
 *
 * `policy.mode` used to be applied by the installer with a direct `store.applyMode`, so installing
 * or upgrading a template could move a scope to `yolo` without the per-action approval that
 * `hub mode set` (the governed `hub.set_mode` tool) requires on every other surface. The manifest
 * mode is now a PRECONDITION: it must already be the governing mode for the install scope, put
 * there through the governed mode workflow. A match installs with no mode write at all (so a
 * time-boxed mode is neither extended nor re-provisioned); anything else blocks the plan before
 * any write and names the command to run.
 *
 * "Governing" is what the PreToolUse gate reads (effectiveModeEnforcement): the harness-profile
 * mode marker for the scope, which an implicit, never-set scope does not have. A lapsed
 * time-boxed mode has reverted to hub defaults and does not count. Expiry is measured against the
 * hub wall clock: the caller's `now` is install bookkeeping and may not revive a lapsed mode.
 */
export function agentTemplateModePrecondition(
  dataset: HubDataset,
  input: Pick<AgentTemplatePlanInstallInput, "workspaceId" | "projectId" | "surface">,
  mode: string
): AgentTemplateModePrecondition {
  const scope = resolveModeScope({ projectId: input.projectId }) === "project" ? "project" : "workspace";
  const active = effectiveModeEnforcement(dataset, {
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    surface: input.surface,
    now: new Date().toISOString()
  });
  const command = `hub mode set --name ${mode} --scope ${scope}`;
  const established = active.modeName === mode && !active.expiredOut;
  if (established) {
    return {
      established,
      scope,
      activeMode: active.modeName,
      expiredOut: false,
      command,
      reason: `Mode '${mode}' is already active for this scope; the template does not change operating modes.`
    };
  }
  const current = active.modeName
    ? `'${active.modeName}'${active.expiredOut ? " (expired)" : ""}`
    : "hub defaults (no mode set)";
  return {
    established,
    scope,
    activeMode: active.modeName,
    expiredOut: active.expiredOut,
    command,
    reason: `Mode '${mode}' is not the active operating mode for this ${scope} (active: ${current}). A template never changes an operating mode: run \`${command}\`, complete its approval, then install again.`
  };
}

/**
 * Read-only install plan: resolves every manifest section against workspace state and
 * reports what apply would do, without writing anything (only `snapshot` is touched).
 * This is the workspace-resolution half the manifest validator deliberately leaves
 * out — catalog slugs, seat-template keys, recipe refs, and schedule targets are
 * checked HERE, mirroring how recipe readiness is separate from recipe validation.
 */
export function planAgentTemplateInstallOnStore(store: Pick<AgentTemplateStore, "snapshot">, input: AgentTemplatePlanInstallInput): AgentTemplateInstallPlan {
  const dataset = store.snapshot();
  const template = resolveAgentTemplate(dataset, input);
  if (!template) throw new Error("Agent template not found in this workspace/project scope.");
  const version = currentAgentTemplateVersion(dataset, template, input.versionId);
  if (!version) throw new Error("Agent template has no version to plan.");
  const manifest = version.manifest;
  const priorInstall = activeTemplateInstall(dataset, input, template.id);
  const priorManifest = installedManifest(dataset, priorInstall);
  const isUpgrade = Boolean(priorInstall && priorInstall.templateVersionId !== version.id && priorManifest);
  const now = input.now ?? new Date().toISOString();
  const steps: AgentTemplateInstallPlanStep[] = [];
  const pendingCredentials: Array<{ connectionSlug: string; key: string }> = [];

  if (manifest.policy?.seatTemplateKey) {
    const key = manifest.policy.seatTemplateKey;
    const seatTemplate = resolveSeatTemplate(dataset, input.workspaceId, key, { projectId: input.projectId, now });
    steps.push(seatTemplate
      ? { kind: "seat-template", ref: key, action: "create", reason: `Seat will be onboarded from template '${key}'.` }
      : { kind: "seat-template", ref: key, action: "blocked", reason: `Seat template key '${key}' does not resolve in this workspace.` });
  }
  if (manifest.policy?.mode) {
    const precondition = agentTemplateModePrecondition(dataset, input, manifest.policy.mode);
    steps.push({
      kind: "mode",
      ref: manifest.policy.mode,
      action: precondition.established ? "converge" : "blocked",
      reason: precondition.reason
    });
  }
  for (const override of manifest.policy?.trustPresetOverrides ?? []) {
    const equivalent = dataset.toolTrustPresets.find((preset) =>
      inScope(preset, input.workspaceId, input.projectId) &&
      trustPresetCoversOverride(preset, override, { now })
    );
    steps.push(equivalent
      ? { kind: "trust-preset", ref: override.toolPattern, action: "converge", reason: "An equivalent trust preset already exists in scope." }
      : { kind: "trust-preset", ref: override.toolPattern, action: "create", reason: `Trust preset '${override.toolPattern} -> ${override.decision}' will be created.` });
  }
  if (manifest.soul) {
    if (isUpgrade && priorInstall?.resolvedResources.soulProfileId && priorManifest?.soul) {
      const existing = dataset.soulProfiles.find((soul) => soul.id === priorInstall.resolvedResources.soulProfileId);
      if (!existing) {
        steps.push({ kind: "soul", ref: manifest.soul.name, action: "blocked", reason: "Previously resolved Soul profile is missing." });
      } else {
        steps.push(upgradeConvergenceStep({
          kind: "soul",
          ref: manifest.soul.name,
          actual: canonicalSoulProfile(existing),
          priorDesired: canonicalSoulSpec(priorManifest.soul),
          nextDesired: canonicalSoulSpec(manifest.soul),
          owned: priorInstall.resolvedResources.created?.soulProfileId === existing.id
        }));
      }
    } else {
      const existing = dataset.soulProfiles.find((soul) => inScope(soul, input.workspaceId, input.projectId) && soul.name === manifest.soul?.name);
      steps.push(existing
        ? { kind: "soul", ref: manifest.soul.name, action: "converge", reason: `Soul profile '${manifest.soul.name}' already exists; install reuses it.` }
        : { kind: "soul", ref: manifest.soul.name, action: "create", reason: `Soul profile '${manifest.soul.name}' will be created.` });
    }
  }
  if (manifest.goal) {
    if (isUpgrade && priorInstall?.resolvedResources.goalProfileId && priorManifest?.goal) {
      const existing = dataset.goalProfiles.find((goal) => goal.id === priorInstall.resolvedResources.goalProfileId);
      if (!existing) {
        steps.push({ kind: "goal", ref: manifest.goal.name, action: "blocked", reason: "Previously resolved Goal profile is missing." });
      } else {
        steps.push(upgradeConvergenceStep({
          kind: "goal",
          ref: manifest.goal.name,
          actual: canonicalGoalProfile(existing),
          priorDesired: canonicalGoalSpec(priorManifest.goal),
          nextDesired: canonicalGoalSpec(manifest.goal),
          owned: priorInstall.resolvedResources.created?.goalProfileId === existing.id
        }));
      }
    } else {
      const existing = dataset.goalProfiles.find((goal) => inScope(goal, input.workspaceId, input.projectId) && goal.name === manifest.goal?.name);
      steps.push(existing
        ? { kind: "goal", ref: manifest.goal.name, action: "converge", reason: `Goal profile '${manifest.goal.name}' already exists; install reuses it.` }
        : { kind: "goal", ref: manifest.goal.name, action: "create", reason: `Goal profile '${manifest.goal.name}' will be created.` });
    }
  }
  for (const spec of manifest.datasets ?? []) {
    const slug = normalizeDatasetSlug(spec.slug);
    const activeMatches = dataset.datasets.filter((item) =>
      item.workspaceId === input.workspaceId && item.status !== "archived" && normalizeDatasetSlug(item.slug) === slug
    );
    if (activeMatches.length > 1) {
      steps.push({ kind: "dataset", ref: slug, action: "blocked", reason: `Dataset slug '${slug}' resolves to multiple active resources.` });
      continue;
    }
    const existing = activeMatches[0];
    if (existing?.projectId && existing.projectId !== input.projectId) {
      steps.push({ kind: "dataset", ref: slug, action: "blocked", reason: `Dataset slug '${slug}' is already owned by another project in this workspace.` });
      continue;
    }
    const priorSpec = priorManifest?.datasets?.find((candidate) => normalizeDatasetSlug(candidate.slug) === slug);
    if (isUpgrade && priorSpec) {
      if (!sameCanonical(canonicalDatasetShape(priorSpec), canonicalDatasetShape(spec))) {
        steps.push({ kind: "dataset", ref: slug, action: "blocked", reason: "Dataset rowSchema and ordered dims are immutable; use a new slug for the new shape." });
        continue;
      }
      if (!existing) {
        steps.push({ kind: "dataset", ref: slug, action: "create", reason: `Dataset '${slug}' has no active container and will be recreated without rows or ingests.` });
        continue;
      }
      if (!sameCanonical(canonicalDatasetRecordShape(existing), canonicalDatasetShape(spec))) {
        steps.push({ kind: "dataset", ref: slug, action: "blocked", reason: "Resolved dataset shape differs from the template's immutable contract." });
        continue;
      }
      const actualMutable = canonicalDatasetRecordMutable(existing);
      const priorMutable = canonicalDatasetMutable(priorSpec);
      const nextMutable = canonicalDatasetMutable(spec);
      const owned = priorInstall?.resolvedResources.created?.datasetIds?.includes(existing.id) === true &&
        resourceMutableInExactScope(existing, input.workspaceId, input.projectId);
      if (!owned) {
        steps.push({ kind: "dataset", ref: slug, action: "converge", reason: "Compatible external dataset metadata remains operator-owned." });
      } else if (sameCanonical(actualMutable, nextMutable)) {
        steps.push({ kind: "dataset", ref: slug, action: "converge", reason: "Dataset already matches the requested template version." });
      } else if (sameCanonical(actualMutable, priorMutable)) {
        steps.push({ kind: "dataset", ref: slug, action: "converge", reason: "Template-owned dataset metadata will be updated in place." });
      } else {
        steps.push({
          kind: "dataset",
          ref: slug,
          action: "blocked",
          reason: "Template-owned dataset metadata has manual drift; refusing to overwrite operator changes."
        });
      }
      continue;
    }
    if (existing && !sameCanonical(canonicalDatasetRecordShape(existing), canonicalDatasetShape(spec))) {
      steps.push({ kind: "dataset", ref: slug, action: "blocked", reason: `Dataset '${slug}' exists with an incompatible rowSchema or ordered dims.` });
      continue;
    }
    steps.push(existing
      ? { kind: "dataset", ref: slug, action: "converge", reason: `Dataset '${slug}' has the same immutable shape; install reuses it without changing its metadata.` }
      : { kind: "dataset", ref: slug, action: "create", reason: `Dataset '${slug}' will be created without rows or ingests.` });
  }
  for (const spec of manifest.documents ?? []) {
    const path = normalizeTemplateDocumentPath(spec.path);
    const matches = visibleActiveExactScopeDocumentsAtPath(dataset, input, path);
    const sourceCollisions = visibleTemplateSourceUriCollisions(dataset, input, template.id, path);
    if (matches.length > 1) {
      steps.push({ kind: "document", ref: path, action: "blocked", reason: `Document path '${path}' resolves to multiple active resources in the install scope.` });
      continue;
    }
    if (sourceCollisions.length > 0) {
      steps.push({ kind: "document", ref: path, action: "blocked", reason: `Document path '${path}' has a conflicting active template source binding.` });
      continue;
    }
    const existing = matches[0];
    const priorSpec = priorManifest?.documents?.find((candidate) =>
      normalizeTemplateDocumentPath(candidate.path) === path
    );
    if (!existing) {
      const priorOwned = ownedTemplateDocumentForPath(dataset, priorInstall, path);
      if (priorOwned?.status === "active" &&
        resourceMutableInExactScope(priorOwned, input.workspaceId, input.projectId) &&
        authorizedCanonicalDocumentState(dataset, input, priorOwned)) {
        steps.push({
          kind: "document",
          ref: path,
          action: "blocked",
          reason: `Template-owned document '${path}' moved after install; refusing to recreate over operator changes.`
        });
      } else {
        steps.push({ kind: "document", ref: path, action: "create", reason: `Inline document '${path}' will be created.` });
      }
      continue;
    }
    const actual = authorizedCanonicalDocumentState(dataset, input, existing);
    if (!actual) {
      steps.push({ kind: "document", ref: path, action: "blocked", reason: `Document '${path}' cannot be safely read and compared in this install scope.` });
      continue;
    }
    const nextDesired = canonicalDocumentSpec(spec);
    if (sameCanonical(actual, nextDesired)) {
      steps.push({ kind: "document", ref: path, action: "converge", reason: `Document '${path}' already matches the requested template version.` });
      continue;
    }
    if (isUpgrade && priorSpec) {
      const owned = templateOwnsDocument(priorInstall, existing, path, input);
      if (owned && sameCanonical(actual, canonicalDocumentSpec(priorSpec)) &&
        canMutateDocument(dataset, existing, input)) {
        steps.push({ kind: "document", ref: path, action: "converge", reason: "Template-owned document will be updated in place." });
      } else {
        steps.push({
          kind: "document",
          ref: path,
          action: "blocked",
          reason: owned
            ? sameCanonical(actual, canonicalDocumentSpec(priorSpec))
              ? "Template-owned document is readable but cannot be mutated by this installer actor."
              : "Template-owned document has manual drift; refusing to overwrite operator changes."
            : "Existing document differs from the requested template version and is not owned by this install."
        });
      }
      continue;
    }
    const ownedCurrent = templateOwnsDocument(priorInstall, existing, path, input);
    steps.push({
      kind: "document",
      ref: path,
      action: "blocked",
      reason: ownedCurrent
        ? "Template-owned document has manual drift; refusing to overwrite operator changes."
        : `Existing document '${path}' differs from the template and remains operator-owned.`
    });
  }
  for (const connection of manifest.connections ?? []) {
    const ref = connection.catalogEntrySlug;
    const catalogEntry = dataset.extensionCatalog.find((entry) => inScope(entry, input.workspaceId, input.projectId) && entry.slug === ref);
    if (!catalogEntry) {
      steps.push({ kind: "connection", ref, action: "blocked", reason: `Extension catalog entry '${ref}' is not available in this workspace.` });
      continue;
    }
    if (connection.bindToProjectTools && input.projectId) {
      const unwiredTools = catalogEntry.tools.filter((tool) =>
        catalogEntry.provider === "manual" ||
        Boolean(tool.executorBackend && notImplementedBackends.includes(tool.executorBackend))
      );
      if (unwiredTools.length > 0) {
        const refs = unwiredTools.map((tool) =>
          tool.executorBackend ? `'${tool.slug}' (${tool.executorBackend})` : `'${tool.slug}'`
        );
        steps.push({
          kind: "connection",
          ref,
          action: "blocked",
          reason:
            `Project tool binding for '${ref}' would materialize reference-only or not-executable tools: ${refs.join(", ")}. ` +
            "Use an MCP, Composio, or native catalog entry whose tools have wired executors."
        });
        continue;
      }
    }
    const prompts = Object.values(connection.credentials ?? {}).filter(
      (spec): spec is Extract<TemplateCredentialSpec, { prompt: true }> => "prompt" in spec && spec.prompt === true
    );
    const invalidOverride = prompts.find((prompt) => {
      const override = input.credentials?.[`${ref}.${prompt.key}`];
      return override !== undefined && !isVaultCredentialRef(override);
    });
    if (invalidOverride) {
      steps.push({ kind: "connection", ref, action: "blocked", reason: `Credential override for '${invalidOverride.key}' must be a vault:// reference.` });
      continue;
    }
    const declaredCredentialKeys = new Set(Object.keys(connection.credentials ?? {}));
    const missingRequiredCredentialKeys = catalogEntry.credentialRequirements
      .filter((requirement) => requirement.required && !declaredCredentialKeys.has(requirement.key))
      .map((requirement) => requirement.key);
    if (missingRequiredCredentialKeys.length > 0) {
      steps.push({
        kind: "connection",
        ref,
        action: "blocked",
        reason: `Required credential slot${missingRequiredCredentialKeys.length > 1 ? "s" : ""} ${missingRequiredCredentialKeys.map((key) => `'${key}'`).join(", ")} must be declared as a vault reference or prompt.`
      });
      continue;
    }
    const unresolved = prompts.filter((prompt) => input.credentials?.[`${ref}.${prompt.key}`] === undefined);
    if (unresolved.length > 0) {
      for (const prompt of unresolved) pendingCredentials.push({ connectionSlug: ref, key: prompt.key });
      steps.push({ kind: "connection", ref, action: "pending_activation", reason: `Credential${unresolved.length > 1 ? "s" : ""} ${unresolved.map((item) => `'${item.key}'`).join(", ")} must be collected and vaulted before activation.` });
      continue;
    }
    const existingInstall = dataset.extensionInstalls.find((install) =>
      inScope(install, input.workspaceId, input.projectId) && install.catalogEntryId === catalogEntry.id && install.status !== "disabled"
    );
    steps.push(existingInstall
      ? { kind: "connection", ref, action: "converge", reason: `Extension '${ref}' is already installed; install converges credentials and config.` }
      : { kind: "connection", ref, action: "create", reason: `Extension '${ref}' will be installed.` });
  }
  for (const entry of manifest.recipes ?? []) {
    if ("inline" in entry) {
      const slug = recipeSlugForTitle(entry.inline.title);
      const existing = dataset.recipes.find((recipe) => inScope(recipe, input.workspaceId, input.projectId) && recipe.slug === slug);
      const priorInline = priorManifest?.recipes?.find((candidate): candidate is Extract<TemplateRecipeSpec, { inline: unknown }> =>
        "inline" in candidate && recipeSlugForTitle(candidate.inline.title) === slug
      );
      if (isUpgrade && existing && priorInline) {
        steps.push(upgradeConvergenceStep({
          kind: "recipe",
          ref: slug,
          actual: existing.manifest,
          priorDesired: canonicalRecipeManifest(priorInline.inline),
          nextDesired: canonicalRecipeManifest(entry.inline),
          owned: Boolean(priorInstall?.resolvedResources.created?.recipeIds?.includes(existing.id))
        }));
        continue;
      }
      steps.push(existing
        ? { kind: "recipe", ref: slug, action: "converge", reason: `Recipe '${slug}' exists; import appends a new version.` }
        : { kind: "recipe", ref: slug, action: "create", reason: `Recipe '${slug}' will be imported from the inline manifest.` });
      continue;
    }
    const slug = entry.ref.slug;
    const existing = dataset.recipes.find((recipe) => inScope(recipe, input.workspaceId, input.projectId) && recipe.slug === slug);
    steps.push(existing
      ? { kind: "recipe", ref: slug, action: "skip", reason: `Referenced recipe '${slug}' is already present in the workspace.` }
      : { kind: "recipe", ref: slug, action: "blocked", reason: `Referenced recipe '${slug}' is missing from the workspace and the template ships no inline copy.` });
  }
  const providedRecipeSlugs = templateRecipeSlugs(manifest.recipes);
  for (const spec of manifest.operations ?? []) {
    const slug = normalizeDatasetSlug(spec.slug);
    const dependencyErrors: string[] = [];
    if (spec.goalRef && manifest.goal?.name !== spec.goalRef &&
      !dataset.goalProfiles.some((goal) => inScope(goal, input.workspaceId, input.projectId) && goal.name === spec.goalRef && goal.status !== "archived")) {
      dependencyErrors.push(`goal '${spec.goalRef}' is missing`);
    }
    if (spec.recipeRef && !providedRecipeSlugs.has(spec.recipeRef) &&
      !dataset.recipes.some((recipe) => inScope(recipe, input.workspaceId, input.projectId) && recipe.slug === spec.recipeRef && recipe.status !== "archived")) {
      dependencyErrors.push(`recipe '${spec.recipeRef}' is missing`);
    }
    if (spec.runbookDocumentRef) {
      const projected = (manifest.documents ?? []).some((document) =>
        normalizeTemplateDocumentPath(document.path) === normalizeTemplateDocumentPath(spec.runbookDocumentRef as string)
      );
      const existing = visibleActiveExactScopeDocumentsAtPath(dataset, input, normalizeTemplateDocumentPath(spec.runbookDocumentRef)).length === 1;
      if (!projected && !existing) dependencyErrors.push(`runbook document '${spec.runbookDocumentRef}' is missing or not visible`);
    }
    for (const link of spec.datasetLinks ?? []) {
      if (!projectedDatasetByTemplateRef(dataset, manifest, input, link.datasetRef)) {
        dependencyErrors.push(`dataset '${link.datasetRef}' is missing`);
      }
    }
    dependencyErrors.push(...validateOperationKpiDatasetSchemas(dataset, manifest, input, spec));

    const activeMatches = dataset.operations.filter((operation) =>
      operation.workspaceId === input.workspaceId && operation.status !== "archived" &&
      normalizeDatasetSlug(operation.slug) === slug
    );
    const existing = activeMatches[0];
    if (activeMatches.length > 1) {
      steps.push({ kind: "operation", ref: slug, action: "blocked", reason: `Operation slug '${slug}' resolves to multiple active resources.` });
      continue;
    }
    if (existing?.projectId && existing.projectId !== input.projectId) {
      steps.push({ kind: "operation", ref: slug, action: "blocked", reason: `Operation slug '${slug}' is already owned by another project in this workspace.` });
      continue;
    }
    if (dependencyErrors.length > 0) {
      steps.push({ kind: "operation", ref: slug, action: "blocked", reason: `Operation '${slug}' cannot resolve: ${dependencyErrors.join("; ")}.` });
      continue;
    }
    const priorSpec = priorManifest?.operations?.find((candidate) => normalizeDatasetSlug(candidate.slug) === slug);
    if (isUpgrade && priorSpec && existing) {
      steps.push(upgradeConvergenceStep({
        kind: "operation",
        ref: slug,
        actual: canonicalOperationRecord(dataset, input, existing),
        priorDesired: canonicalOperationSpec(priorSpec),
        nextDesired: canonicalOperationSpec(spec),
        owned: templateOwnsOperation(priorInstall, existing, slug, input)
      }));
    } else if (existing) {
      const actual = canonicalOperationRecord(dataset, input, existing);
      const desired = canonicalOperationSpec(spec);
      const ownedPartial = priorInstall?.status === "failed" &&
        templateOwnsOperation(priorInstall, existing, slug, input) &&
        sameCanonical(canonicalOperationBody(actual), canonicalOperationBody(desired));
      steps.push(sameCanonical(actual, desired)
        ? { kind: "operation", ref: slug, action: "converge", reason: `Operation '${slug}' already matches the requested template version.` }
        : ownedPartial
          ? { kind: "operation", ref: slug, action: "converge", reason: `Template-owned operation '${slug}' is awaiting schedule-backlink repair.` }
          : { kind: "operation", ref: slug, action: "blocked", reason: `Existing operation '${slug}' differs from the template and is not owned by this install.` });
    } else {
      steps.push({ kind: "operation", ref: slug, action: "create", reason: `Operation '${slug}' will be created after its referenced resources.` });
    }

    const operationStep = [...steps].reverse().find((step) => step.kind === "operation" && step.ref === slug);
    for (const linkSpec of spec.datasetLinks ?? []) {
      const ref = templateOperationLinkRef(slug, linkSpec.datasetRef);
      const desiredRole = linkSpec.role ?? "read";
      const target = datasetByTemplateRef(dataset, input, linkSpec.datasetRef);
      const existingLink = existing && target
        ? dataset.operationDatasetLinks.find((link) => link.operationId === existing.id && link.datasetId === target.id)
        : undefined;
      if (operationStep?.action === "blocked") {
        steps.push({ kind: "operation-dataset-link", ref, action: "blocked", reason: `Operation '${slug}' is blocked, so its dataset link cannot be materialized.` });
        continue;
      }
      if (existingLink?.role === desiredRole) {
        steps.push({ kind: "operation-dataset-link", ref, action: "converge", reason: `Operation dataset link '${ref}' already has role '${desiredRole}'.` });
        continue;
      }
      const ownedOperation = Boolean(existing && templateOwnsOperation(priorInstall, existing, slug, input));
      if (!existingLink) {
        steps.push(!existing || ownedOperation
          ? { kind: "operation-dataset-link", ref, action: "create", reason: `Dataset '${linkSpec.datasetRef}' will be linked to operation '${slug}' as '${desiredRole}'.` }
          : { kind: "operation-dataset-link", ref, action: "blocked", reason: `External operation '${slug}' is missing required dataset link '${linkSpec.datasetRef}'; refusing to mutate it.` });
        continue;
      }
      const priorLinkSpec = priorSpec?.datasetLinks?.find((candidate) => normalizeDatasetSlug(candidate.datasetRef) === normalizeDatasetSlug(linkSpec.datasetRef));
      const linkOwned = priorInstall?.resolvedResources.created?.operationDatasetLinkIds?.includes(existingLink.id) === true;
      if (isUpgrade && ownedOperation && linkOwned && priorLinkSpec && existingLink.role === (priorLinkSpec.role ?? "read")) {
        steps.push({ kind: "operation-dataset-link", ref, action: "converge", reason: `Template-owned dataset link role will change to '${desiredRole}'.` });
      } else {
        steps.push({
          kind: "operation-dataset-link",
          ref,
          action: "blocked",
          reason: ownedOperation && linkOwned
            ? `Template-owned dataset link '${ref}' has manual role drift; refusing to overwrite it.`
            : `Existing dataset link '${ref}' has role '${existingLink.role}' and is not owned by this install.`
        });
      }
    }
  }
  for (const schedule of manifest.schedules ?? []) {
    const existing = dataset.workflowSchedules.find((item) => inScope(item, input.workspaceId, input.projectId) && item.name === schedule.name);
    const priorSchedule = priorManifest?.schedules?.find((candidate) => candidate.name === schedule.name);
    if (isUpgrade && existing && priorSchedule) {
      const convergence = upgradeConvergenceStep({
        kind: "schedule",
        ref: schedule.name,
        actual: canonicalSchedule(dataset, existing),
        priorDesired: canonicalScheduleSpec(priorSchedule),
        nextDesired: canonicalScheduleSpec(schedule),
        owned: Boolean(priorInstall?.resolvedResources.created?.scheduleIds?.includes(existing.id))
      });
      const liveClaim = existing.claimToken && existing.claimLeaseExpiresAt && !isoInstantAtOrBefore(existing.claimLeaseExpiresAt, now);
      steps.push(convergence.action === "converge" &&
        !sameCanonical(canonicalSchedule(dataset, existing), canonicalScheduleSpec(schedule)) && liveClaim
        ? { kind: "schedule", ref: schedule.name, action: "blocked", reason: "Schedule has a live claim; retry the upgrade after its lease expires." }
        : convergence);
      continue;
    }
    if (existing) {
      steps.push(sameCanonical(canonicalSchedule(dataset, existing), canonicalScheduleSpec(schedule))
        ? { kind: "schedule", ref: schedule.name, action: "converge", reason: `Schedule '${schedule.name}' already matches the requested template version.` }
        : { kind: "schedule", ref: schedule.name, action: "blocked", reason: `Existing schedule '${schedule.name}' has a different target, cadence, or parameters and is not owned by this install.` });
      continue;
    }
    if (schedule.targetKind === "gardener") {
      steps.push({ kind: "schedule", ref: schedule.name, action: "create", reason: `Schedule '${schedule.name}' will run the skill gardener.` });
      continue;
    }
    const targetRef = schedule.targetRef ?? "";
    if (schedule.targetKind === "recipe") {
      const resolved = providedRecipeSlugs.has(targetRef) ||
        dataset.recipes.some((recipe) => inScope(recipe, input.workspaceId, input.projectId) && recipe.slug === targetRef);
      steps.push(resolved
        ? { kind: "schedule", ref: schedule.name, action: "create", reason: `Schedule '${schedule.name}' will target recipe '${targetRef}'.` }
        : { kind: "schedule", ref: schedule.name, action: "blocked", reason: `Schedule target recipe '${targetRef}' resolves to neither a template recipe nor a workspace recipe.` });
      continue;
    }
    if (schedule.targetKind === "tool") {
      const resolved = dataset.tools.some((tool) => inScope(tool, input.workspaceId, input.projectId) && tool.name === targetRef);
      steps.push(resolved
        ? { kind: "schedule", ref: schedule.name, action: "create", reason: `Schedule '${schedule.name}' will target tool '${targetRef}'.` }
        : { kind: "schedule", ref: schedule.name, action: "blocked", reason: `Schedule target tool '${targetRef}' is not in the tool catalog.` });
      continue;
    }
    if (schedule.targetKind === "operation") {
      const projected = (manifest.operations ?? []).find((operation) => operation.slug === targetRef);
      const existingOperation = dataset.operations.find((operation) =>
        operation.workspaceId === input.workspaceId && operation.status !== "archived" &&
        normalizeDatasetSlug(operation.slug) === normalizeDatasetSlug(targetRef) &&
        (!operation.projectId || operation.projectId === input.projectId)
      );
      const active = projected ? (projected.status ?? "draft") === "active" : existingOperation?.status === "active";
      steps.push((projected || existingOperation) && active
        ? { kind: "schedule", ref: schedule.name, action: "create", reason: `Schedule '${schedule.name}' will target active operation '${targetRef}'.` }
        : { kind: "schedule", ref: schedule.name, action: "blocked", reason: `Schedule target operation '${targetRef}' is missing or not active.` });
      continue;
    }
    // Workflow targets are durable run handles minted at runtime — there is nothing
    // in the dataset to resolve them against at plan time, so apply records as-is.
    steps.push({ kind: "schedule", ref: schedule.name, action: "create", reason: `Schedule '${schedule.name}' records workflow target '${targetRef}' as-is.` });
  }
  if (manifest.harness) {
    const harness = templateHarnessSpec(manifest.harness);
    const priorHarness = priorManifest?.harness ? templateHarnessSpec(priorManifest.harness) : undefined;
    // T1-16: converge only onto a profile in the EXACT install scope — a project install
    // must never plan to layer rules onto (and later mutate) a workspace-global profile.
    const priorResolved = isUpgrade && priorInstall?.resolvedResources.harnessProfileId
      ? dataset.harnessProfiles.find((profile) => profile.id === priorInstall.resolvedResources.harnessProfileId)
      : undefined;
    const exactExisting = dataset.harnessProfiles.find(
      (profile) => resourceMutableInExactScope(profile, input.workspaceId, input.projectId) && profile.surface === harness.surface && profile.enabled
    );
    if (templateHarnessLowersEnforcement(dataset, input, harness)) {
      steps.push({ kind: "harness", ref: String(harness.surface), action: "blocked", reason: TEMPLATE_HARNESS_LOWERS_ENFORCEMENT });
    } else if (priorResolved && priorHarness) {
      const matchesNext = priorResolved.surface === harness.surface && harnessMatchesSpec(priorResolved, harness);
      const matchesPrior = priorResolved.surface === priorHarness.surface && harnessMatchesSpec(priorResolved, priorHarness);
      const owned = priorInstall?.resolvedResources.created?.harnessProfileId === priorResolved.id;
      steps.push(matchesNext
        ? { kind: "harness", ref: String(manifest.harness.surface), action: "converge", reason: "Harness already matches the requested template version." }
        : owned && matchesPrior
          ? { kind: "harness", ref: String(manifest.harness.surface), action: "converge", reason: "Template-owned harness rules will be updated in place." }
          : { kind: "harness", ref: String(manifest.harness.surface), action: "blocked", reason: owned
              ? "Template-owned harness rules have manual drift; refusing to overwrite operator changes."
              : "Existing harness differs from the requested template version and is not owned by this install." });
    } else {
      // A DISABLED row on this key is not a profile the template can converge onto (its rules would
      // never apply): apply creates the profile, reusing that row's id (adoptDormantHarnessProfile).
      const existing = exactExisting;
      steps.push(existing
        ? { kind: "harness", ref: String(manifest.harness.surface), action: "converge", reason: `A harness profile for surface '${manifest.harness.surface}' exists; rules will be layered onto it.` }
        : { kind: "harness", ref: String(manifest.harness.surface), action: "create", reason: `Harness profile for surface '${manifest.harness.surface}' will be created.` });
    }
  }

  // Evaluate recipes against the workspace state APPLY will produce. Connection-backed
  // tools exist only when a project binding was requested; projection is read-only and
  // deliberately carries credential-pending state so the recipe report explains why an
  // otherwise-present tool cannot activate yet.
  const projectedTools: ToolCatalogEntry[] = [];
  const activationPendingToolNames = new Set<string>();
  for (const connection of manifest.connections ?? []) {
    if (!connection.bindToProjectTools || !input.projectId) continue;
    const connectionStep = steps.find((step) => step.kind === "connection" && step.ref === connection.catalogEntrySlug);
    if (!connectionStep || connectionStep.action === "blocked") continue;
    const catalogEntry = dataset.extensionCatalog.find((entry) =>
      inScope(entry, input.workspaceId, input.projectId) && entry.slug === connection.catalogEntrySlug
    );
    if (!catalogEntry) continue;
    for (const tool of catalogEntry.tools) {
      const existingReadyTool = dataset.tools.find((candidate) =>
        inScope(candidate, input.workspaceId, input.projectId) &&
        candidate.name === tool.name &&
        (!candidate.status || candidate.status === "active") &&
        (!Array.isArray(candidate.allowedSurfaces) || candidate.allowedSurfaces.includes(input.surface))
      );
      if (existingReadyTool) continue;
      const allowedSurfaces = tool.defaultAllowedSurfaces ?? manifest.targetSurfaces ?? [input.surface];
      const pendingActivation = connectionStep.action === "pending_activation";
      if (pendingActivation) activationPendingToolNames.add(tool.name);
      projectedTools.push({
        id: `template-plan:${catalogEntry.id}:${tool.slug}`,
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        scope: "project",
        provider: catalogEntry.provider,
        providerToolSlug: tool.providerToolSlug ?? tool.slug,
        name: tool.name,
        namespace: tool.namespace,
        description: tool.description,
        riskLevel: tool.riskLevel,
        requiresApproval: tool.requiresApproval,
        inputSchema: tool.inputSchema,
        executorBackend: tool.executorBackend,
        allowedSurfaces,
        status: pendingActivation ? "needs_credentials" : "active",
        metadata: { projectedByTemplate: template.slug, extensionCatalogEntryId: catalogEntry.id }
      });
    }
  }
  const readinessDataset: HubDataset = projectedTools.length > 0
    ? { ...dataset, tools: [...projectedTools, ...dataset.tools] }
    : dataset;
  const recipeReadiness: AgentTemplateRecipeReadinessPlan[] = [];
  for (const entry of manifest.recipes ?? []) {
    const source = "inline" in entry ? "inline" as const : "reference" as const;
    const recipeRef = "inline" in entry ? recipeSlugForTitle(entry.inline.title) : entry.ref.slug;
    const recipeManifest = "inline" in entry
      ? entry.inline
      : dataset.recipes.find((recipe) => inScope(recipe, input.workspaceId, input.projectId) && recipe.slug === recipeRef)?.manifest;
    if (!recipeManifest) continue; // The materialization step already reports the missing ref.
    const readiness = buildRecipeReadiness({
      dataset: readinessDataset,
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId,
      surface: input.surface,
      manifest: recipeManifest
    });
    const runtimeParameterChecks = readiness.checks.filter((check) => check.status === "blocked" && check.kind === "param");
    const activationPendingChecks = readiness.checks.filter((check) =>
      check.status === "blocked" && check.kind === "credential" && activationPendingToolNames.has(check.ref)
    );
    const installBlockingChecks = readiness.checks.filter((check) =>
      check.status === "blocked" &&
      !runtimeParameterChecks.includes(check) &&
      !activationPendingChecks.includes(check)
    );
    recipeReadiness.push({
      recipeRef,
      source,
      readiness,
      installBlockingChecks,
      runtimeParameterChecks,
      activationPendingChecks
    });
  }

  const blocked = steps.filter((step) => step.action === "blocked");
  const recipeBlockingRefs = recipeReadiness.flatMap((item) =>
    item.installBlockingChecks.map((check) => `recipe:${item.recipeRef}:${check.kind}:${check.ref}`)
  );
  const status: AgentTemplateInstallPlanStatus = blocked.length > 0 || recipeBlockingRefs.length > 0
    ? "blocked"
    : steps.some((step) => step.action === "pending_activation")
      ? "pending_activation"
      : "ready";
  return {
    templateId: template.id,
    templateVersionId: version.id,
    manifestHash: version.manifestHash,
    status,
    steps,
    recipeReadiness,
    pendingCredentials,
    blockedRefs: [...new Set([
      ...blocked.map((step) => `${step.kind}:${step.ref}`),
      ...recipeBlockingRefs
    ])]
  };
}

export interface AgentTemplateInstallStore extends AgentTemplateStore {
  appendAgentTemplateInstall(install: AgentTemplateInstall): AgentTemplateInstall;
  onboardSeatFromTemplate(input: OnboardSeatFromTemplateInput): OnboardSeatFromTemplateResult;
  upsertToolTrustPreset(input: ToolTrustPresetInput): ToolTrustPresetPlan;
  appendSoulProfile(profile: SoulProfile): SoulProfile;
  createGoalProfile(input: Parameters<typeof createGoalProfile>[0]): ReturnType<typeof createGoalProfile> & { version: ResourceVersionRecord };
  updateGoalProfile(input: Parameters<typeof updateGoalProfileCore>[0]): ReturnType<typeof updateGoalProfileCore> & { version: ResourceVersionRecord };
  createDataset(input: Omit<Parameters<typeof createDatasetCore>[0], "dataset">): ReturnType<typeof createDatasetCore> & { version: ResourceVersionRecord };
  updateDataset(input: Omit<Parameters<typeof updateDatasetCore>[0], "dataset">): ReturnType<typeof updateDatasetCore> & { version: ResourceVersionRecord };
  upsertDocument(input: Omit<Parameters<typeof upsertDocumentCore>[0], "dataset">): ReturnType<typeof upsertDocumentCore> & { version: ResourceVersionRecord };
  createOperation(input: Omit<Parameters<typeof createOperationCore>[0], "dataset">): ReturnType<typeof createOperationCore> & { version: ResourceVersionRecord };
  updateOperation(input: Omit<Parameters<typeof updateOperationCore>[0], "dataset">): ReturnType<typeof updateOperationCore> & { version: ResourceVersionRecord };
  setOperationStatus(input: Omit<Parameters<typeof setOperationStatusCore>[0], "dataset">): ReturnType<typeof setOperationStatusCore> & { version: ResourceVersionRecord };
  linkOperationDataset(input: Omit<Parameters<typeof linkOperationDatasetCore>[0], "dataset">): ReturnType<typeof linkOperationDatasetCore>;
  installExtension(input: Parameters<typeof installExtensionCore>[0]): ExtensionMutationResult<WorkspaceExtensionInstall>;
  bindExtensionToolToProject(input: Parameters<typeof bindExtensionToolToProjectCore>[0]): ExtensionMutationResult<ExtensionBindingResource>;
  importRecipe(input: RecipeImportInput): RecipeImportResult;
  createWorkflowSchedule(input: CreateWorkflowScheduleInput): CreateWorkflowScheduleResult;
  appendWorkflowSchedule(schedule: WorkflowSchedule): WorkflowSchedule;
  appendHarnessProfile(profile: AgentHarnessProfile): AgentHarnessProfile;
}

export interface AgentTemplateInstallInput extends AgentTemplatePlanInstallInput {
  /**
   * Invite email for the seat-template step. A seat onboard always mints a fresh
   * invited member, so installs default to a deterministic scoped placeholder
   * (`seat+<template>@<workspace>.invites.serai.invalid`) the operator later claims
   * or replaces; pass a real email to invite the intended seat holder directly.
   */
  seatInviteEmail?: string;
}

export interface AgentTemplateInstallResult {
  install: AgentTemplateInstall;
  plan: AgentTemplateInstallPlan;
  /** The single parent receipt (`hub_install_agent_template`). Absent only on an idempotent re-run hit. */
  receipt?: ToolCallReceipt;
  resourceVersion?: ResourceVersionRecord;
  /** Receipts minted by the underlying orchestrators, in apply order. */
  stepReceiptIds: UUID[];
  alreadyInstalled: boolean;
  /**
   * On an upgrade (the existing install tracked a different template version):
   * section refs the prior version provided that the new one no longer does.
   * Flagged, NEVER auto-removed — the operator decides what to retire.
   */
  orphans: Array<{ kind: AgentTemplateInstallStepKind; ref: string }>;
  failedStep?: { kind: AgentTemplateInstallStepKind; ref: string; error: string };
}

/** Every section ref a manifest provides, keyed the same way plan steps are. */
function manifestSectionRefs(manifest: AgentTemplateManifest): Array<{ kind: AgentTemplateInstallStepKind; ref: string }> {
  const refs: Array<{ kind: AgentTemplateInstallStepKind; ref: string }> = [];
  if (manifest.policy?.seatTemplateKey) refs.push({ kind: "seat-template", ref: manifest.policy.seatTemplateKey });
  if (manifest.policy?.mode) refs.push({ kind: "mode", ref: manifest.policy.mode });
  for (const override of manifest.policy?.trustPresetOverrides ?? []) refs.push({ kind: "trust-preset", ref: override.toolPattern });
  if (manifest.soul) refs.push({ kind: "soul", ref: manifest.soul.name });
  if (manifest.goal) refs.push({ kind: "goal", ref: manifest.goal.name });
  for (const dataset of manifest.datasets ?? []) refs.push({ kind: "dataset", ref: normalizeDatasetSlug(dataset.slug) });
  for (const document of manifest.documents ?? []) refs.push({ kind: "document", ref: normalizeTemplateDocumentPath(document.path) });
  for (const connection of manifest.connections ?? []) refs.push({ kind: "connection", ref: connection.catalogEntrySlug });
  for (const entry of manifest.recipes ?? []) refs.push({ kind: "recipe", ref: "inline" in entry ? recipeSlugForTitle(entry.inline.title) : entry.ref.slug });
  for (const operation of manifest.operations ?? []) {
    refs.push({ kind: "operation", ref: normalizeDatasetSlug(operation.slug) });
    for (const link of operation.datasetLinks ?? []) {
      refs.push({ kind: "operation-dataset-link", ref: templateOperationLinkRef(operation.slug, link.datasetRef) });
    }
  }
  for (const schedule of manifest.schedules ?? []) refs.push({ kind: "schedule", ref: schedule.name });
  if (manifest.harness) refs.push({ kind: "harness", ref: String(manifest.harness.surface) });
  return refs;
}

/**
 * Apply an install plan by walking the EXISTING store orchestrators in dependency
 * order: seat-template -> mode -> trust-presets -> soul -> goal -> datasets ->
 * documents -> connections -> recipes -> operations -> operation dataset links ->
 * schedules -> harness. The installer adds no behavior of
 * its own — every step is a documented store member (or pure helper) that mints its
 * own receipt. The mode step is the one exception that writes nothing: it only verifies
 * that the manifest's mode already governs the scope (agentTemplateModePrecondition).
 *
 * Failure semantics are FORWARD-ONLY: no rollback, no distributed transaction. A
 * blocked plan throws before any write; a hard failure mid-apply stops at the failing
 * step and records the install as `failed` with the partial resolvedResources; a
 * re-run converges over whatever already exists (same idempotency key, same install
 * record). Unresolved `{ prompt: true }` credentials defer their connection step and
 * record the install as `pending_activation` — re-run with `credentials` overrides
 * (vault:// refs) to activate.
 */
export function installAgentTemplateOnStore(store: AgentTemplateInstallStore, input: AgentTemplateInstallInput): AgentTemplateInstallResult {
  const plan = planAgentTemplateInstallOnStore(store, input);
  if (plan.status === "blocked") {
    // The mode precondition carries its own recovery (the governed command to run); surface it
    // instead of leaving the operator with a bare `mode:<name>` ref.
    const modeRecovery = plan.steps.find((step) => step.kind === "mode" && step.action === "blocked")?.reason;
    throw new Error(
      `Agent template install is blocked: ${plan.blockedRefs.join(", ")}.${modeRecovery ? ` ${modeRecovery}` : ""} Nothing was written.`
    );
  }
  const dataset = store.snapshot();
  const template = resolveAgentTemplate(dataset, input);
  if (!template) throw new Error("Agent template not found in this workspace/project scope.");
  const version = currentAgentTemplateVersion(dataset, template, input.versionId);
  if (!version) throw new Error("Agent template has no version to plan.");
  const manifest = version.manifest;
  const now = input.now ?? new Date().toISOString();
  const idempotencyKey = sha256({
    templateId: template.id,
    templateVersionId: version.id,
    scope: { workspaceId: input.workspaceId, projectId: input.projectId ?? null }
  });

  // ONE install per template per scope. Re-installing after an uninstall starts a
  // fresh record; everything else converges onto the existing one — including a
  // prior on a DIFFERENT template version, which makes this run an UPGRADE.
  const prior = dataset.agentTemplateInstalls.find((item) =>
    item.workspaceId === input.workspaceId &&
    item.projectId === input.projectId &&
    item.templateId === template.id &&
    item.status !== "uninstalled"
  );
  const isUpgrade = Boolean(prior && prior.templateVersionId !== version.id);
  const priorVersion = prior
    ? dataset.agentTemplateVersions.find((item) => item.id === prior.templateVersionId)
    : undefined;
  const priorManifest = priorVersion?.manifest;
  if (prior && !isUpgrade && prior.status === "installed" && templateBackrefsMaterialized(dataset, prior, manifest, input)) {
    const receipt = prior.receiptId ? dataset.receipts.find((item) => item.id === prior.receiptId) : undefined;
    const resourceVersion = prior.receiptId
      ? dataset.resourceVersions.find((item) => item.sourceReceiptIds.includes(prior.receiptId as UUID))
      : undefined;
    const priorStepReceiptIds = Array.isArray(prior.metadata?.stepReceiptIds) ? prior.metadata.stepReceiptIds as UUID[] : [];
    const projectedInstall = projectAgentTemplateInstallForActor(dataset, prior, input);
    return {
      install: projectedInstall,
      plan,
      receipt,
      resourceVersion: projectAgentTemplateResourceVersionForActor(resourceVersion, projectedInstall),
      stepReceiptIds: priorStepReceiptIds,
      alreadyInstalled: true,
      orphans: []
    };
  }
  const orphans: AgentTemplateInstallResult["orphans"] = [];
  if (isUpgrade && prior) {
    if (priorVersion) {
      const nextRefs = new Set(manifestSectionRefs(manifest).map((item) => `${item.kind}:${item.ref}`));
      orphans.push(...manifestSectionRefs(priorVersion.manifest).filter((item) => !nextRefs.has(`${item.kind}:${item.ref}`)));
    }
  }

  // Forward-only converge: a re-run starts from the prior attempt's resolved resources.
  const resolved: AgentTemplateInstall["resolvedResources"] = {
    extensionInstallIds: [...(prior?.resolvedResources.extensionInstallIds ?? [])],
    recipeIds: [...(prior?.resolvedResources.recipeIds ?? [])],
    datasetIds: [...(prior?.resolvedResources.datasetIds ?? [])],
    documentIds: [...(prior?.resolvedResources.documentIds ?? [])],
    operationIds: [...(prior?.resolvedResources.operationIds ?? [])],
    operationDatasetLinkIds: [...(prior?.resolvedResources.operationDatasetLinkIds ?? [])],
    scheduleIds: [...(prior?.resolvedResources.scheduleIds ?? [])],
    trustPresetIds: [...(prior?.resolvedResources.trustPresetIds ?? [])],
    ...(prior?.resolvedResources.soulProfileId ? { soulProfileId: prior.resolvedResources.soulProfileId } : {}),
    ...(prior?.resolvedResources.goalProfileId ? { goalProfileId: prior.resolvedResources.goalProfileId } : {}),
    ...(prior?.resolvedResources.seatMemberId ? { seatMemberId: prior.resolvedResources.seatMemberId } : {}),
    ...(prior?.resolvedResources.harnessProfileId ? { harnessProfileId: prior.resolvedResources.harnessProfileId } : {})
  };
  const priorCreated = prior?.resolvedResources.created;
  const created: NonNullable<AgentTemplateInstall["resolvedResources"]["created"]> = {
    extensionInstallIds: [...(priorCreated?.extensionInstallIds ?? [])],
    recipeIds: [...(priorCreated?.recipeIds ?? [])],
    datasetIds: [...(priorCreated?.datasetIds ?? [])],
    documentIds: [...(priorCreated?.documentIds ?? [])],
    operationIds: [...(priorCreated?.operationIds ?? [])],
    operationDatasetLinkIds: [...(priorCreated?.operationDatasetLinkIds ?? [])],
    scheduleIds: [...(priorCreated?.scheduleIds ?? [])],
    trustPresetIds: [...(priorCreated?.trustPresetIds ?? [])],
    ...(priorCreated?.soulProfileId ? { soulProfileId: priorCreated.soulProfileId } : {}),
    ...(priorCreated?.goalProfileId ? { goalProfileId: priorCreated.goalProfileId } : {}),
    ...(priorCreated?.seatMemberId ? { seatMemberId: priorCreated.seatMemberId } : {}),
    ...(priorCreated?.harnessProfileId ? { harnessProfileId: priorCreated.harnessProfileId } : {})
  };
  const stepReceiptIds: UUID[] = [];
  const pendingCredentials: AgentTemplateInstall["pendingCredentials"] = [];
  const recordPreset = (id: UUID) => {
    if (!resolved.trustPresetIds.includes(id)) resolved.trustPresetIds.push(id);
  };
  const applySteps: Array<{ kind: AgentTemplateInstallStepKind; ref: string; run: () => void }> = [];

  if (manifest.policy?.seatTemplateKey) {
    const key = manifest.policy.seatTemplateKey;
    applySteps.push({ kind: "seat-template", ref: key, run: () => {
      if (resolved.seatMemberId) return;
      const snapshot = store.snapshot();
      const inviteEmail = (input.seatInviteEmail ?? `seat+${template.slug}@${input.workspaceId}.invites.serai.invalid`).toLowerCase();
      const existingInvite = snapshot.members.find((member) =>
        member.workspaceId === input.workspaceId &&
        member.status === "invited" &&
        member.inviteEmail?.toLowerCase() === inviteEmail
      );
      if (existingInvite) {
        resolved.seatMemberId = existingInvite.id;
        return;
      }
      const actor = snapshot.actors.find((item) => item.workspaceId === input.workspaceId && item.id === input.actorId);
      const result = store.onboardSeatFromTemplate({
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        templateKey: key,
        invitedBy: actor?.ownerId ?? input.actorId,
        inviteEmail,
        now
      });
      resolved.seatMemberId = result.member.id;
      created.seatMemberId = result.member.id;
      stepReceiptIds.push(result.receipt.id);
      // Seat/mode-provisioned presets are deliberately NOT in created.trustPresetIds:
      // they belong to the seat/mode lifecycle, not to this install's reversal set.
      for (const preset of result.toolPresets) recordPreset(preset.preset.id);
    } });
  }
  if (manifest.policy?.mode) {
    const mode = manifest.policy.mode;
    // B-C3-TEMPLATE-MODE-PRECONDITION: no mode write, ever. The plan already required the mode
    // to be governing; recheck against the store as it is NOW, because an earlier step (or a
    // concurrent `hub mode set` / `clear`) can have moved it since the plan was computed. A
    // mismatch fails the install forward at this step rather than falling back to a direct write.
    applySteps.push({ kind: "mode", ref: mode, run: () => {
      const precondition = agentTemplateModePrecondition(store.snapshot(), input, mode);
      if (!precondition.established) throw new Error(precondition.reason);
    } });
  }
  for (const override of manifest.policy?.trustPresetOverrides ?? []) {
    applySteps.push({ kind: "trust-preset", ref: override.toolPattern, run: () => {
      const snapshot = store.snapshot();
      // upsertToolTrustPreset mints a fresh preset per call, so a converge re-run
      // (or upgrade) must skip when an equivalent live preset already exists.
      const equivalent = snapshot.toolTrustPresets.find((preset) =>
        inScope(preset, input.workspaceId, input.projectId) &&
        trustPresetCoversOverride(preset, override, { now })
      );
      if (equivalent) {
        recordPreset(equivalent.id);
        return;
      }
      const presetPlan = store.upsertToolTrustPreset({
        dataset: snapshot,
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        toolPattern: override.toolPattern,
        ...(override.riskLevel !== undefined ? { riskLevel: override.riskLevel } : {}),
        decision: override.decision,
        reason: override.reason ?? `Installed by agent template '${template.slug}'.`,
        now
      });
      stepReceiptIds.push(presetPlan.receipt.id);
      recordPreset(presetPlan.preset.id);
      if (!(created.trustPresetIds ?? []).includes(presetPlan.preset.id)) created.trustPresetIds?.push(presetPlan.preset.id);
    } });
  }
  if (manifest.soul) {
    const soulSpec = manifest.soul;
    applySteps.push({ kind: "soul", ref: soulSpec.name, run: () => {
      const snapshot = store.snapshot();
      if (resolved.soulProfileId) {
        const existing = snapshot.soulProfiles.find((soul) => soul.id === resolved.soulProfileId);
        if (!existing || !isUpgrade || !priorManifest?.soul) return;
        if (sameCanonical(canonicalSoulSpec(priorManifest.soul), canonicalSoulSpec(soulSpec))) return;
        if (sameCanonical(canonicalSoulProfile(existing), canonicalSoulSpec(soulSpec))) return;
        if (created.soulProfileId !== existing.id) return;
        const receipt = store.appendReceipt(createReceipt({
          workspaceId: input.workspaceId,
          projectId: input.projectId,
          actorId: input.actorId,
          toolName: "hub_update_template_soul",
          riskLevel: "write",
          status: "executed",
          outputHash: sha256(canonicalSoulSpec(soulSpec)),
          input: { templateId: template.id, soulProfileId: existing.id },
          metadata: { templateId: template.id, soulProfileId: existing.id }
        }));
        store.appendSoulProfile({
          ...existing,
          name: soulSpec.name,
          summary: soulSpec.summary,
          body: soulSpec.body,
          toneTags: soulSpec.toneTags ?? [],
          boundaries: soulSpec.boundaries ?? [],
          anchors: soulSpec.anchors ?? [],
          injectionMode: soulSpec.injectionMode ?? "session-start",
          appliesToSurfaces: soulSpec.appliesToSurfaces ?? [],
          sourceReceiptIds: [...existing.sourceReceiptIds, receipt.id],
          updatedAt: now
        });
        stepReceiptIds.push(receipt.id);
        return;
      }
      const existing = snapshot.soulProfiles.find((soul) => inScope(soul, input.workspaceId, input.projectId) && soul.name === soulSpec.name);
      if (existing) {
        resolved.soulProfileId = existing.id;
        return;
      }
      const draft = createSoulProfile({
        dataset: snapshot,
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        name: soulSpec.name,
        summary: soulSpec.summary,
        body: soulSpec.body,
        status: "active",
        ...(soulSpec.injectionMode !== undefined ? { injectionMode: soulSpec.injectionMode } : {}),
        ...(soulSpec.appliesToSurfaces !== undefined ? { appliesToSurfaces: soulSpec.appliesToSurfaces } : {}),
        ...(soulSpec.toneTags !== undefined ? { toneTags: soulSpec.toneTags } : {}),
        ...(soulSpec.boundaries !== undefined ? { boundaries: soulSpec.boundaries } : {}),
        ...(soulSpec.anchors !== undefined ? { anchors: soulSpec.anchors } : {})
      });
      const receipt = store.appendReceipt(draft.receipt);
      const profile = store.appendSoulProfile({ ...draft.profile, sourceReceiptIds: [receipt.id] });
      resolved.soulProfileId = profile.id;
      created.soulProfileId = profile.id;
      stepReceiptIds.push(receipt.id);
    } });
  }
  if (manifest.goal) {
    const goalSpec = manifest.goal;
    applySteps.push({ kind: "goal", ref: goalSpec.name, run: () => {
      const snapshot = store.snapshot();
      if (resolved.goalProfileId) {
        const existing = snapshot.goalProfiles.find((goal) => goal.id === resolved.goalProfileId);
        if (!existing || !isUpgrade || !priorManifest?.goal) return;
        if (sameCanonical(canonicalGoalSpec(priorManifest.goal), canonicalGoalSpec(goalSpec))) return;
        if (sameCanonical(canonicalGoalProfile(existing), canonicalGoalSpec(goalSpec))) return;
        if (created.goalProfileId !== existing.id) return;
        const result = store.updateGoalProfile({
          dataset: snapshot,
          workspaceId: input.workspaceId,
          projectId: input.projectId,
          actorId: input.actorId,
          goalId: existing.id,
          name: goalSpec.name,
          description: goalSpec.description ?? "",
          anchors: goalSpec.anchors ?? [],
          mergeAnchors: false,
          replaceConfiguration: true,
          sourceWeightOverrides: goalSpec.sourceWeightOverrides ?? {},
          toolBoosts: goalSpec.toolBoosts ?? {},
          skillBoosts: goalSpec.skillBoosts ?? {}
        });
        stepReceiptIds.push(result.receipt.id);
        return;
      }
      // Goal names are unique per scope case-insensitively (createGoalProfile throws
      // on a duplicate), so converge matches the same way.
      const existing = snapshot.goalProfiles.find((goal) =>
        inScope(goal, input.workspaceId, input.projectId) &&
        goal.status !== "archived" &&
        goal.name.trim().toLowerCase() === goalSpec.name.trim().toLowerCase()
      );
      if (existing) {
        resolved.goalProfileId = existing.id;
        return;
      }
      const result = store.createGoalProfile({
        dataset: snapshot,
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        name: goalSpec.name,
        ...(goalSpec.description !== undefined ? { description: goalSpec.description } : {}),
        ...(goalSpec.anchors !== undefined ? { anchors: goalSpec.anchors } : {}),
        ...(goalSpec.sourceWeightOverrides !== undefined ? { sourceWeightOverrides: goalSpec.sourceWeightOverrides } : {}),
        ...(goalSpec.toolBoosts !== undefined ? { toolBoosts: goalSpec.toolBoosts } : {}),
        ...(goalSpec.skillBoosts !== undefined ? { skillBoosts: goalSpec.skillBoosts } : {})
      });
      resolved.goalProfileId = result.profile.id;
      created.goalProfileId = result.profile.id;
      stepReceiptIds.push(result.receipt.id);
    } });
  }
  for (const spec of manifest.datasets ?? []) {
    const slug = normalizeDatasetSlug(spec.slug);
    applySteps.push({ kind: "dataset", ref: slug, run: () => {
      const snapshot = store.snapshot();
      const activeMatches = snapshot.datasets.filter((item) =>
        item.workspaceId === input.workspaceId && item.status !== "archived" && normalizeDatasetSlug(item.slug) === slug
      );
      if (activeMatches.length > 1) {
        throw new Error(`Dataset slug '${slug}' resolves to multiple active resources.`);
      }
      const slugMatch = activeMatches[0];
      if (slugMatch?.projectId && slugMatch.projectId !== input.projectId) {
        throw new Error(`Dataset slug '${slug}' is already owned by another project in this workspace.`);
      }
      const existing = slugMatch;
      if (existing) {
        if (!sameCanonical(canonicalDatasetRecordShape(existing), canonicalDatasetShape(spec))) {
          throw new Error(`Dataset '${slug}' exists with an incompatible immutable shape.`);
        }
        resolved.datasetIds ??= [];
        if (!resolved.datasetIds.includes(existing.id)) resolved.datasetIds.push(existing.id);
        const priorSpec = priorManifest?.datasets?.find((candidate) => normalizeDatasetSlug(candidate.slug) === slug);
        if (!isUpgrade || !priorSpec) return;
        if (!sameCanonical(canonicalDatasetShape(priorSpec), canonicalDatasetShape(spec))) {
          throw new Error(`Dataset '${slug}' cannot change rowSchema or ordered dims in place.`);
        }
        const actualMutable = canonicalDatasetRecordMutable(existing);
        const priorMutable = canonicalDatasetMutable(priorSpec);
        const nextMutable = canonicalDatasetMutable(spec);
        if (!created.datasetIds?.includes(existing.id) || !resourceMutableInExactScope(existing, input.workspaceId, input.projectId)) return;
        if (sameCanonical(actualMutable, nextMutable)) return;
        if (!sameCanonical(actualMutable, priorMutable)) {
          throw new Error(`Dataset '${slug}' metadata drifted after install.`);
        }
        const result = store.updateDataset({
          workspaceId: input.workspaceId,
          projectId: input.projectId,
          actorId: input.actorId,
          datasetRef: existing.id,
          name: spec.name,
          description: spec.description ?? "",
          now
        });
        stepReceiptIds.push(result.receipt.id);
        return;
      }
      const result = store.createDataset({
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        name: spec.name,
        slug,
        description: spec.description,
        rowSchema: validateDatasetRowSchema(spec.rowSchema),
        dims: validateDatasetDims(spec.dims),
        metadata: { installedByTemplate: template.slug },
        now
      });
      resolved.datasetIds ??= [];
      created.datasetIds ??= [];
      resolved.datasetIds.push(result.record.id);
      created.datasetIds.push(result.record.id);
      stepReceiptIds.push(result.receipt.id);
    } });
  }
  for (const spec of manifest.documents ?? []) {
    const path = normalizeTemplateDocumentPath(spec.path);
    applySteps.push({ kind: "document", ref: path, run: () => {
      const snapshot = store.snapshot();
      const matches = visibleActiveExactScopeDocumentsAtPath(snapshot, input, path);
      if (matches.length > 1) {
        throw new Error(`Document path '${path}' resolves to multiple active resources in the install scope.`);
      }
      if (visibleTemplateSourceUriCollisions(snapshot, input, template.id, path).length > 0) {
        throw new Error(`Document path '${path}' has a conflicting active template source binding.`);
      }
      const existing = matches[0];
      const nextDesired = canonicalDocumentSpec(spec);
      resolved.documentIds ??= [];
      created.documentIds ??= [];
      if (existing) {
        const actual = canonicalDocumentState(snapshot, existing);
        if (!actual) throw new Error(`Document '${path}' has no readable current revision.`);
        if (!resolved.documentIds.includes(existing.id)) resolved.documentIds.push(existing.id);
        if (sameCanonical(actual, nextDesired)) return;
        const priorSpec = priorManifest?.documents?.find((candidate) =>
          normalizeTemplateDocumentPath(candidate.path) === path
        );
        const owned = templateOwnsDocument(prior, existing, path, input);
        if (!isUpgrade || !priorSpec || !owned || !sameCanonical(actual, canonicalDocumentSpec(priorSpec))) {
          throw new Error(`Document '${path}' differs from the template and cannot be safely overwritten.`);
        }
        if (!canMutateDocument(snapshot, existing, input)) {
          throw new Error(`Template-owned document '${path}' cannot be mutated by this installer actor.`);
        }
        const result = store.upsertDocument({
          workspaceId: input.workspaceId,
          projectId: input.projectId,
          actorId: input.actorId,
          surface: input.surface,
          documentId: existing.id,
          parentRevisionId: existing.currentRevisionId,
          sourceUri: existing.sourceUri,
          path,
          title: spec.title.trim(),
          mimeType: "text/markdown",
          content: normalizeTemplateDocumentContent(spec.content),
          metadata: {
            ...(existing.metadata ?? {}),
            installedByTemplate: template.slug,
            installedByTemplateId: template.id,
            installedByTemplateDocumentPath: path
          },
          idempotencyKey: `${idempotencyKey}:document:${path}`,
          now
        });
        stepReceiptIds.push(result.receipt.id);
        return;
      }
      const priorOwned = ownedTemplateDocumentForPath(snapshot, prior, path);
      if (priorOwned?.status === "active" &&
        resourceMutableInExactScope(priorOwned, input.workspaceId, input.projectId) &&
        authorizedCanonicalDocumentState(snapshot, input, priorOwned)) {
        throw new Error(`Template-owned document '${path}' moved after install.`);
      }
      const result = store.upsertDocument({
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        surface: input.surface,
        sourceUri: templateDocumentSourceUri(input, template.id, path),
        path,
        title: spec.title.trim(),
        mimeType: "text/markdown",
        content: normalizeTemplateDocumentContent(spec.content),
        metadata: {
          installedByTemplate: template.slug,
          installedByTemplateId: template.id,
          installedByTemplateDocumentPath: path
        },
        idempotencyKey: `${idempotencyKey}:document:${path}`,
        now
      });
      if (!resolved.documentIds.includes(result.document.id)) resolved.documentIds.push(result.document.id);
      if (!created.documentIds.includes(result.document.id)) created.documentIds.push(result.document.id);
      stepReceiptIds.push(result.receipt.id);
    } });
  }
  for (const connection of manifest.connections ?? []) {
    const ref = connection.catalogEntrySlug;
    applySteps.push({ kind: "connection", ref, run: () => {
      const credentialEntries = Object.entries(connection.credentials ?? {});
      const unresolved = credentialEntries.filter(([, spec]) =>
        "prompt" in spec && spec.prompt === true && input.credentials?.[`${ref}.${spec.key}`] === undefined
      );
      if (unresolved.length > 0) {
        for (const [, spec] of unresolved) {
          if ("prompt" in spec) pendingCredentials.push({ connectionSlug: ref, key: spec.key });
        }
        return; // Deferred, not failed: the install lands as pending_activation.
      }
      const snapshot = store.snapshot();
      const catalogEntry = snapshot.extensionCatalog.find((entry) => inScope(entry, input.workspaceId, input.projectId) && entry.slug === ref);
      if (!catalogEntry) throw new Error(`Extension catalog entry '${ref}' is not available in this workspace.`);
      const preExisting = snapshot.extensionInstalls.find((item) =>
        inScope(item, input.workspaceId, input.projectId) && item.catalogEntryId === catalogEntry.id && item.status !== "disabled"
      );
      const credentialRefs: Record<string, string> = {};
      for (const [key, spec] of credentialEntries) {
        if ("credentialRef" in spec) credentialRefs[key] = spec.credentialRef;
        else {
          const override = input.credentials?.[`${ref}.${spec.key}`];
          if (override !== undefined) credentialRefs[key] = override;
        }
      }
      const result = store.installExtension({
        dataset: snapshot,
        workspaceId: input.workspaceId,
        actorId: input.actorId,
        catalogEntryId: catalogEntry.id,
        credentialRefs,
        ...(connection.config !== undefined ? { config: connection.config } : {}),
        metadata: { installedByTemplate: template.slug }
      });
      if (result.decision !== "allow" || !result.resource) {
        throw new Error(`Extension install for '${ref}' was blocked: ${result.reason}`);
      }
      stepReceiptIds.push(result.receipt.id);
      if (!resolved.extensionInstallIds.includes(result.resource.id)) resolved.extensionInstallIds.push(result.resource.id);
      if (!preExisting && !(created.extensionInstallIds ?? []).includes(result.resource.id)) created.extensionInstallIds?.push(result.resource.id);
      if (connection.bindToProjectTools && input.projectId) {
        for (const tool of catalogEntry.tools) {
          const binding = store.bindExtensionToolToProject({
            dataset: store.snapshot(),
            workspaceId: input.workspaceId,
            projectId: input.projectId,
            actorId: input.actorId,
            installId: result.resource.id,
            toolSlug: tool.slug,
            allowedSurfaces: tool.defaultAllowedSurfaces ?? manifest.targetSurfaces ?? [input.surface]
          });
          if (binding.decision !== "allow") {
            throw new Error(`Binding tool '${tool.slug}' from '${ref}' was blocked: ${binding.reason}`);
          }
          stepReceiptIds.push(binding.receipt.id);
        }
      }
    } });
  }
  for (const entry of manifest.recipes ?? []) {
    // Workspace refs were verified by the plan and materialize nothing.
    if (!("inline" in entry)) continue;
    const slug = recipeSlugForTitle(entry.inline.title);
    applySteps.push({ kind: "recipe", ref: slug, run: () => {
      const snapshot = store.snapshot();
      const existing = snapshot.recipes.find((recipe) => inScope(recipe, input.workspaceId, input.projectId) && recipe.slug === slug);
      // Re-importing on a converge re-run would bump a fresh version each time —
      // skip only what THIS install already materialized.
      if (existing && resolved.recipeIds.includes(existing.id)) {
        const priorInline = priorManifest?.recipes?.find((candidate) =>
          "inline" in candidate && recipeSlugForTitle(candidate.inline.title) === slug
        );
        if (!isUpgrade ||
          (priorInline && "inline" in priorInline && sameCanonical(canonicalRecipeManifest(priorInline.inline), canonicalRecipeManifest(entry.inline))) ||
          sameCanonical(existing.manifest, canonicalRecipeManifest(entry.inline)) ||
          !created.recipeIds?.includes(existing.id)) return;
      }
      const result = store.importRecipe({
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        ...(existing ? { recipeId: existing.id } : {}),
        manifest: entry.inline,
        publish: true,
        now
      });
      stepReceiptIds.push(result.receipt.id);
      if (!resolved.recipeIds.includes(result.recipe.id)) resolved.recipeIds.push(result.recipe.id);
      if (!existing && !(created.recipeIds ?? []).includes(result.recipe.id)) created.recipeIds?.push(result.recipe.id);
    } });
  }
  for (const spec of manifest.operations ?? []) {
    const slug = normalizeDatasetSlug(spec.slug);
    applySteps.push({ kind: "operation", ref: slug, run: () => {
      const snapshot = store.snapshot();
      const existing = activeOperationBySlug(snapshot, input.workspaceId, slug);
      const goal = spec.goalRef
        ? snapshot.goalProfiles.find((item) => inScope(item, input.workspaceId, input.projectId) && item.status !== "archived" && item.name === spec.goalRef)
        : undefined;
      const recipe = spec.recipeRef
        ? snapshot.recipes.find((item) => inScope(item, input.workspaceId, input.projectId) && item.status !== "archived" && item.slug === spec.recipeRef)
        : undefined;
      const runbook = spec.runbookDocumentRef
        ? visibleActiveExactScopeDocumentsAtPath(snapshot, input, normalizeTemplateDocumentPath(spec.runbookDocumentRef))[0]
        : undefined;
      if (spec.goalRef && !goal) throw new Error(`Operation '${slug}' cannot resolve goal '${spec.goalRef}'.`);
      if (spec.recipeRef && !recipe) throw new Error(`Operation '${slug}' cannot resolve recipe '${spec.recipeRef}'.`);
      if (spec.runbookDocumentRef && !runbook) throw new Error(`Operation '${slug}' cannot resolve runbook document '${spec.runbookDocumentRef}'.`);
      resolved.operationIds ??= [];
      created.operationIds ??= [];
      if (!existing) {
        const result = store.createOperation({
          workspaceId: input.workspaceId,
          projectId: input.projectId,
          actorId: input.actorId,
          name: spec.name.trim(),
          slug,
          objective: spec.objective.trim(),
          status: spec.status ?? "draft",
          kpis: spec.kpis ?? [],
          goalProfileId: goal?.id,
          recipeId: recipe?.id,
          runbookDocumentId: runbook?.id,
          metadata: {
            installedByTemplate: template.slug,
            installedByTemplateId: template.id,
            installedByTemplateOperationSlug: slug
          },
          now
        });
        resolved.operationIds.push(result.record.id);
        created.operationIds.push(result.record.id);
        stepReceiptIds.push(result.receipt.id);
        return;
      }
      if (!resolved.operationIds.includes(existing.id)) resolved.operationIds.push(existing.id);
      const actual = canonicalOperationRecord(snapshot, input, existing);
      const desired = canonicalOperationSpec(spec);
      const actualBody = canonicalOperationBody(actual);
      const desiredBody = canonicalOperationBody(desired);
      if (!sameCanonical(actualBody, desiredBody)) {
        const priorSpec = priorManifest?.operations?.find((candidate) => normalizeDatasetSlug(candidate.slug) === slug);
        const owned = templateOwnsOperation(prior, existing, slug, input);
        if (!isUpgrade || !priorSpec || !owned ||
          !sameCanonical(actualBody, canonicalOperationBody(canonicalOperationSpec(priorSpec)))) {
          throw new Error(`Operation '${slug}' differs from the template and cannot be safely overwritten.`);
        }
        const result = store.updateOperation({
          workspaceId: input.workspaceId,
          projectId: input.projectId,
          actorId: input.actorId,
          operationRef: existing.id,
          name: spec.name.trim(),
          objective: spec.objective.trim(),
          kpis: spec.kpis ?? [],
          goalProfileId: goal?.id ?? null,
          recipeId: recipe?.id ?? null,
          runbookDocumentId: runbook?.id ?? null,
          ...(!spec.scheduleRef ? { scheduleId: null } : {}),
          metadata: {
            installedByTemplate: template.slug,
            installedByTemplateId: template.id,
            installedByTemplateOperationSlug: slug
          },
          now
        });
        stepReceiptIds.push(result.receipt.id);
      }
      const latest = store.snapshot().operations.find((operation) => operation.id === existing.id);
      const desiredStatus = spec.status ?? "draft";
      if (latest && latest.status !== desiredStatus) {
        const priorSpec = priorManifest?.operations?.find((candidate) => normalizeDatasetSlug(candidate.slug) === slug);
        const repairingFailedAttempt = prior?.status === "failed" && templateOwnsOperation(prior, latest, slug, input) &&
          sameCanonical(canonicalOperationBody(canonicalOperationRecord(store.snapshot(), input, latest)), desiredBody);
        if ((!isUpgrade || !priorSpec || (priorSpec.status ?? "draft") !== latest.status || !templateOwnsOperation(prior, latest, slug, input)) &&
          !repairingFailedAttempt) {
          throw new Error(`Operation '${slug}' status differs from the template and cannot be safely overwritten.`);
        }
        const result = store.setOperationStatus({
          workspaceId: input.workspaceId,
          projectId: input.projectId,
          actorId: input.actorId,
          operationRef: latest.id,
          status: desiredStatus,
          now
        });
        stepReceiptIds.push(result.receipt.id);
      }
    } });
  }
  for (const spec of manifest.operations ?? []) {
    const slug = normalizeDatasetSlug(spec.slug);
    for (const linkSpec of spec.datasetLinks ?? []) {
      const ref = templateOperationLinkRef(slug, linkSpec.datasetRef);
      applySteps.push({ kind: "operation-dataset-link", ref, run: () => {
        const snapshot = store.snapshot();
        const operation = activeOperationBySlug(snapshot, input.workspaceId, slug);
        const target = datasetByTemplateRef(snapshot, input, linkSpec.datasetRef);
        if (!operation) throw new Error(`Operation '${slug}' was not materialized before dataset linking.`);
        if (!target) throw new Error(`Dataset '${linkSpec.datasetRef}' was not materialized before operation linking.`);
        resolved.operationDatasetLinkIds ??= [];
        created.operationDatasetLinkIds ??= [];
        const existing = snapshot.operationDatasetLinks.find((link) => link.operationId === operation.id && link.datasetId === target.id);
        const desiredRole = linkSpec.role ?? "read";
        if (existing?.role === desiredRole) {
          if (!resolved.operationDatasetLinkIds.includes(existing.id)) resolved.operationDatasetLinkIds.push(existing.id);
          return;
        }
        if (existing) {
          const priorSpec = priorManifest?.operations?.find((candidate) => normalizeDatasetSlug(candidate.slug) === slug);
          const priorLink = priorSpec?.datasetLinks?.find((candidate) => normalizeDatasetSlug(candidate.datasetRef) === normalizeDatasetSlug(linkSpec.datasetRef));
          const owned = templateOwnsOperation(prior, operation, slug, input) &&
            prior?.resolvedResources.created?.operationDatasetLinkIds?.includes(existing.id) === true;
          if (!isUpgrade || !priorLink || !owned || existing.role !== (priorLink.role ?? "read")) {
            throw new Error(`Operation dataset link '${ref}' differs from the template and cannot be safely overwritten.`);
          }
        } else if (!(created.operationIds?.includes(operation.id) &&
          operation.metadata?.installedByTemplateId === template.id &&
          operation.metadata?.installedByTemplateOperationSlug === slug &&
          resourceMutableInExactScope(operation, input.workspaceId, input.projectId))) {
          throw new Error(`External operation '${slug}' is missing required dataset link '${linkSpec.datasetRef}'.`);
        }
        const result = store.linkOperationDataset({
          workspaceId: input.workspaceId,
          projectId: input.projectId,
          actorId: input.actorId,
          operationRef: operation.id,
          datasetRef: target.id,
          role: desiredRole,
          now
        });
        if (!resolved.operationDatasetLinkIds.includes(result.link.id)) resolved.operationDatasetLinkIds.push(result.link.id);
        if (!existing && !created.operationDatasetLinkIds.includes(result.link.id)) created.operationDatasetLinkIds.push(result.link.id);
        stepReceiptIds.push(result.receipt.id);
      } });
    }
  }
  for (const schedule of manifest.schedules ?? []) {
    applySteps.push({ kind: "schedule", ref: schedule.name, run: () => {
      const snapshot = store.snapshot();
      const existing = snapshot.workflowSchedules.find((item) => inScope(item, input.workspaceId, input.projectId) && item.name === schedule.name);
      const targetOperation = schedule.targetKind === "operation"
        ? activeOperationBySlug(snapshot, input.workspaceId, schedule.targetRef ?? "")
        : undefined;
      if (schedule.targetKind === "operation" && (!targetOperation || targetOperation.status !== "active")) {
        throw new Error(`Schedule '${schedule.name}' requires active operation '${schedule.targetRef ?? ""}'.`);
      }
      let materializedSchedule = existing;
      if (existing) {
        if (!resolved.scheduleIds.includes(existing.id)) resolved.scheduleIds.push(existing.id);
        const priorSchedule = priorManifest?.schedules?.find((candidate) => candidate.name === schedule.name);
        const changedByTemplate = Boolean(priorSchedule &&
          !sameCanonical(canonicalScheduleSpec(priorSchedule), canonicalScheduleSpec(schedule)));
        if (isUpgrade && changedByTemplate && created.scheduleIds?.includes(existing.id) &&
          !sameCanonical(canonicalSchedule(snapshot, existing), canonicalScheduleSpec(schedule))) {
          if (existing.claimToken && existing.claimLeaseExpiresAt && !isoInstantAtOrBefore(existing.claimLeaseExpiresAt, now)) {
            throw new Error(`Schedule '${schedule.name}' has a live claim; retry after its lease expires.`);
          }
          const cadenceChanged = existing.intervalMinutes !== schedule.intervalMinutes;
          const nextSchedule: WorkflowSchedule = {
            ...existing,
            name: schedule.name,
            targetKind: schedule.targetKind,
            targetRecipeId: undefined,
            targetRecipeSlug: schedule.targetKind === "recipe" ? schedule.targetRef : undefined,
            targetToolName: schedule.targetKind === "tool" ? schedule.targetRef : undefined,
            targetWorkflowId: schedule.targetKind === "workflow" ? schedule.targetRef : undefined,
            targetOperationId: schedule.targetKind === "operation" ? targetOperation?.id : undefined,
            paramValues: schedule.paramValues,
            intervalMinutes: schedule.intervalMinutes,
            nextRunAt: cadenceChanged
              ? new Date(new Date(now).getTime() + schedule.intervalMinutes * 60_000).toISOString()
              : existing.nextRunAt,
            version: (existing.version ?? 1) + 1,
            updatedAt: now
          };
          const receipt = store.appendReceipt(createReceipt({
            workspaceId: input.workspaceId,
            projectId: input.projectId,
            actorId: input.actorId,
            toolName: "hub_update_template_schedule",
            riskLevel: "write",
            status: "executed",
            outputHash: sha256(canonicalSchedule(snapshot, nextSchedule)),
            input: { templateId: template.id, scheduleId: existing.id },
            metadata: { templateId: template.id, scheduleId: existing.id }
          }));
          materializedSchedule = store.appendWorkflowSchedule({ ...nextSchedule, receiptId: receipt.id });
          stepReceiptIds.push(receipt.id);
        }
      } else {
        const nextRunAt = new Date(new Date(now).getTime() + schedule.intervalMinutes * 60_000).toISOString();
        const result = store.createWorkflowSchedule({
          workspaceId: input.workspaceId,
          projectId: input.projectId,
          actorId: input.actorId,
          surface: input.surface,
          name: schedule.name,
          targetKind: schedule.targetKind,
          ...(schedule.targetKind === "recipe" ? { targetRecipeSlug: schedule.targetRef } : {}),
          ...(schedule.targetKind === "tool" ? { targetToolName: schedule.targetRef } : {}),
          ...(schedule.targetKind === "workflow" ? { targetWorkflowId: schedule.targetRef } : {}),
          ...(schedule.targetKind === "operation" ? { targetOperationId: targetOperation?.id } : {}),
          ...(schedule.paramValues !== undefined ? { paramValues: schedule.paramValues } : {}),
          intervalMinutes: schedule.intervalMinutes,
          nextRunAt,
          idempotencyKey: `${idempotencyKey}:schedule:${schedule.name}`,
          now
        });
        materializedSchedule = result.schedule;
        stepReceiptIds.push(result.receipt.id);
        if (!resolved.scheduleIds.includes(result.schedule.id)) resolved.scheduleIds.push(result.schedule.id);
        if (!(created.scheduleIds ?? []).includes(result.schedule.id)) created.scheduleIds?.push(result.schedule.id);
      }
      const backlinkSpec = schedule.targetKind === "operation"
        ? (manifest.operations ?? []).find((operation) => operation.slug === schedule.targetRef && operation.scheduleRef === schedule.name)
        : undefined;
      if (backlinkSpec && targetOperation && materializedSchedule && targetOperation.scheduleId !== materializedSchedule.id) {
        const latest = store.snapshot().operations.find((operation) => operation.id === targetOperation.id);
        const owned = latest && created.operationIds?.includes(latest.id) &&
          latest.metadata?.installedByTemplateId === template.id &&
          latest.metadata?.installedByTemplateOperationSlug === backlinkSpec.slug &&
          resourceMutableInExactScope(latest, input.workspaceId, input.projectId);
        if (!owned) throw new Error(`External operation '${backlinkSpec.slug}' is missing the requested schedule backlink.`);
        const result = store.updateOperation({
          workspaceId: input.workspaceId,
          projectId: input.projectId,
          actorId: input.actorId,
          operationRef: latest.id,
          scheduleId: materializedSchedule.id,
          now
        });
        stepReceiptIds.push(result.receipt.id);
      }
    } });
  }
  if (manifest.harness) {
    const harnessSpec = templateHarnessSpec(manifest.harness);
    const priorHarness = priorManifest?.harness ? templateHarnessSpec(priorManifest.harness) : undefined;
    // Checked against the store as it is at the moment each write lands (the plan made the same
    // check on its own snapshot, possibly before a time-box lapsed or a profile changed).
    const assertNotLowering = (current: HubDataset) => {
      if (templateHarnessLowersEnforcement(current, input, harnessSpec)) throw new Error(TEMPLATE_HARNESS_LOWERS_ENFORCEMENT);
    };
    applySteps.push({ kind: "harness", ref: String(harnessSpec.surface), run: () => {
      const snapshot = store.snapshot();
      if (resolved.harnessProfileId) {
        const existing = snapshot.harnessProfiles.find((profile) => profile.id === resolved.harnessProfileId);
        if (!existing || !isUpgrade || !priorHarness) return;
        if (sameCanonical(priorHarness, harnessSpec)) return;
        if (existing.surface === harnessSpec.surface && harnessMatchesSpec(existing, harnessSpec)) return;
        if (created.harnessProfileId !== existing.id) return;
        assertNotLowering(snapshot);
        const baseline = harnessBaselineRules(snapshot, input, harnessSpec.surface);
        const rules: Record<string, unknown> = { ...existing.rules };
        for (const key of Object.keys(priorHarness.rules)) {
          if (key in harnessSpec.rules) continue;
          if (key in baseline) rules[key] = baseline[key as keyof typeof baseline];
          else delete rules[key];
        }
        Object.assign(rules, harnessSpec.rules);
        const updated = {
          ...existing,
          surface: harnessSpec.surface,
          rules: rules as AgentHarnessProfile["rules"],
          updatedAt: now
        };
        const receipt = store.appendReceipt(createReceipt({
          workspaceId: input.workspaceId,
          projectId: input.projectId,
          actorId: input.actorId,
          toolName: "hub_update_template_harness",
          riskLevel: "write",
          status: "executed",
          outputHash: sha256({ id: existing.id, surface: updated.surface, rules: updated.rules }),
          input: { templateId: template.id, harnessProfileId: existing.id },
          metadata: { templateId: template.id, harnessProfileId: existing.id }
        }));
        store.appendHarnessProfile(updated);
        stepReceiptIds.push(receipt.id);
        return;
      }
      // T1-16: mutate only an exact-scope profile. The read predicate (inScope) made a
      // workspace-global profile eligible here, so a project-scoped template install
      // could rewrite global harness rules; a project install now creates/updates its
      // own project profile and leaves global enforcement untouched.
      const existing = snapshot.harnessProfiles.find(
        (profile) => resourceMutableInExactScope(profile, input.workspaceId, input.projectId) && profile.surface === harnessSpec.surface && profile.enabled
      );
      if (existing) {
        assertNotLowering(snapshot);
        const updated = store.appendHarnessProfile({ ...existing, rules: { ...existing.rules, ...harnessSpec.rules }, updatedAt: now });
        resolved.harnessProfileId = updated.id;
        return;
      }
      // Modes fan out to an `all`-surface profile (modes.ts all-surface default), and
      // findHarnessProfile prefers exact-surface rows — so a fresh exact-surface profile
      // would SHADOW an active mode's posture for this surface. Inherit the governing
      // mode rules (enforcement + marker) from the in-scope `all` profile before layering
      // the template's own harness rules, so a template install composes with the active
      // mode instead of silently un-moding one surface.
      // A disabled row may already own this natural key (an earlier uninstall, or the workspace's
      // Jev consent in a workspace that had no profile): reuse its id and keep its consent.
      const base = adoptDormantHarnessProfile(snapshot, { ...createHarnessProfile({ workspaceId: input.workspaceId, projectId: input.projectId, surface: harnessSpec.surface }), createdAt: now });
      assertNotLowering(snapshot);
      const profile = store.appendHarnessProfile({
        ...base,
        rules: { ...harnessBaselineRules(snapshot, input, harnessSpec.surface), ...harnessSpec.rules, ...(base.rules.jev !== undefined ? { jev: base.rules.jev } : {}) },
        updatedAt: now
      });
      resolved.harnessProfileId = profile.id;
      created.harnessProfileId = profile.id;
    } });
  }

  // Last look before materialization: nothing has been written yet, so a mode that stopped
  // governing since the plan was computed still refuses with zero writes.
  if (manifest.policy?.mode) {
    const precondition = agentTemplateModePrecondition(store.snapshot(), input, manifest.policy.mode);
    if (!precondition.established) {
      throw new Error(
        `Agent template install is blocked: mode:${manifest.policy.mode}. ${precondition.reason} Nothing was written.`
      );
    }
  }

  let failedStep: AgentTemplateInstallResult["failedStep"];
  for (const step of applySteps) {
    try {
      step.run();
    } catch (error) {
      failedStep = {
        kind: step.kind,
        ref: step.ref,
        error: step.kind === "document"
          ? "Document step failed authorization, ownership, or validation checks."
          : error instanceof Error ? error.message : String(error)
      };
      break;
    }
  }

  const status: AgentTemplateInstall["status"] = failedStep
    ? "failed"
    : pendingCredentials.length > 0
      ? "pending_activation"
      : "installed";
  const receipt = store.appendReceipt(createReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    toolName: "hub_install_agent_template",
    riskLevel: "write",
    status: failedStep ? "failed" : "executed",
    outputHash: sha256({ templateId: template.id, templateVersionId: version.id, status, resolvedResources: resolved }),
    metadata: {
      templateId: template.id,
      templateVersionId: version.id,
      manifestHash: version.manifestHash,
      installStatus: status,
      stepReceiptIds,
      ...(isUpgrade && prior ? { upgradedFromVersionId: prior.templateVersionId } : {}),
      ...(orphans.length > 0 ? { orphans } : {}),
      ...(pendingCredentials.length > 0 ? { pendingCredentials } : {}),
      ...(failedStep ? { failedStep } : {})
    },
    input: { templateId: template.id, templateVersionId: version.id, surface: input.surface }
  }));
  const install: AgentTemplateInstall = {
    id: prior?.id ?? randomUUID(),
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    scope: input.projectId ? "project" : "global",
    templateId: template.id,
    templateVersionId: version.id,
    actorId: input.actorId,
    surface: input.surface,
    status,
    resolvedResources: { ...resolved, created },
    pendingCredentials,
    ...(status === "installed" ? { installedAt: now } : {}),
    receiptId: receipt.id,
    metadata: { idempotencyKey, stepReceiptIds, ...(failedStep ? { failedStep } : {}) },
    createdAt: prior?.createdAt ?? now,
    updatedAt: now
  };
  const resourceVersion = store.appendResourceVersion(createResourceVersion({
    dataset,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    resourceKind: "agent_template",
    resourceId: template.id,
    resourceName: template.displayName,
    operation: "update",
    snapshot: { install },
    changeSummary: `Installed agent template ${template.displayName} ${manifest.templateVersion} (${status}).`,
    sourceReceiptIds: [receipt.id]
  }).version);
  store.appendAgentTemplateInstall(install);
  const projectedInstall = projectAgentTemplateInstallForActor(store.snapshot(), install, input);
  return {
    install: projectedInstall,
    plan,
    receipt,
    resourceVersion: projectAgentTemplateResourceVersionForActor(resourceVersion, projectedInstall),
    stepReceiptIds,
    alreadyInstalled: false,
    orphans,
    ...(failedStep ? { failedStep } : {})
  };
}

export interface AgentTemplateUninstallInput {
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  surface: AgentSurface;
  templateId?: UUID;
  slug?: string;
  now?: string;
}

export interface AgentTemplateUninstallResult {
  install: AgentTemplateInstall;
  /** The single parent receipt (`hub_uninstall_agent_template`). Absent on an idempotent re-run hit. */
  receipt?: ToolCallReceipt;
  resourceVersion?: ResourceVersionRecord;
  stepReceiptIds: UUID[];
  alreadyUninstalled: boolean;
  failedStep?: { kind: AgentTemplateInstallStepKind; ref: string; error: string };
}

export interface AgentTemplateUninstallStore {
  snapshot(): HubDataset;
  appendReceipt(receipt: ToolCallReceipt): ToolCallReceipt;
  appendResourceVersion(version: ResourceVersionRecord): ResourceVersionRecord;
  appendAgentTemplateInstall(install: AgentTemplateInstall): AgentTemplateInstall;
  appendSoulProfile(profile: SoulProfile): SoulProfile;
  appendHarnessProfile(profile: AgentHarnessProfile): AgentHarnessProfile;
  appendRecipe(recipe: CapabilityRecipe): CapabilityRecipe;
  appendToolTrustPreset(preset: ToolTrustPreset): ToolTrustPreset;
  pauseWorkflowSchedule(input: PauseWorkflowScheduleInput): CreateWorkflowScheduleResult;
  disableExtensionInstall(input: Parameters<typeof disableExtensionInstallCore>[0]): ExtensionMutationResult<ExtensionDisableResource>;
  archiveDocument(input: Omit<Parameters<typeof archiveDocumentCore>[0], "dataset">): ReturnType<typeof archiveDocumentCore> & { version: ResourceVersionRecord };
  updateDataset(input: Omit<Parameters<typeof updateDatasetCore>[0], "dataset">): ReturnType<typeof updateDatasetCore> & { version: ResourceVersionRecord };
  setOperationStatus(input: Omit<Parameters<typeof setOperationStatusCore>[0], "dataset">): ReturnType<typeof setOperationStatusCore> & { version: ResourceVersionRecord };
  updateGoalProfile(input: Parameters<typeof updateGoalProfileCore>[0]): ReturnType<typeof updateGoalProfileCore> & { version: ResourceVersionRecord };
  disableWorkspaceMember(input: Omit<Parameters<typeof disableWorkspaceMemberCore>[0], "dataset">): ReturnType<typeof disableWorkspaceMemberCore>;
}

/**
 * Reverse the install by walking `resolvedResources.created` in reverse apply order,
 * ARCHIVING/DISABLING each created resource — never hard-deleting (receipts, versions,
 * and converged-onto resources the install merely reused are untouched). The applied
 * mode is deliberately NOT reverted: it is a scope-level posture other work may rely
 * on. Failure semantics mirror install: forward-only, idempotent per step, re-run
 * converges; the install record only flips to `uninstalled` when every step lands.
 */
export function uninstallAgentTemplateOnStore(store: AgentTemplateUninstallStore, input: AgentTemplateUninstallInput): AgentTemplateUninstallResult {
  const dataset = store.snapshot();
  const template = resolveAgentTemplate(dataset, input);
  if (!template) throw new Error("Agent template not found in this workspace/project scope.");
  const scopedInstalls = dataset.agentTemplateInstalls.filter((item) =>
    item.workspaceId === input.workspaceId &&
    item.projectId === input.projectId &&
    item.templateId === template.id
  );
  const install = scopedInstalls.find((item) => item.status !== "uninstalled") ?? scopedInstalls[0];
  if (!install) throw new Error("Agent template is not installed in this workspace/project scope.");
  if (install.status === "uninstalled") {
    const receipt = install.receiptId ? dataset.receipts.find((item) => item.id === install.receiptId) : undefined;
    return { install, receipt, stepReceiptIds: [], alreadyUninstalled: true };
  }
  const now = input.now ?? new Date().toISOString();
  const createdResources = install.resolvedResources.created ?? {};
  const stepReceiptIds: UUID[] = [];
  const reverseSteps: Array<{ kind: AgentTemplateInstallStepKind; ref: string; run: () => void }> = [];

  if (createdResources.harnessProfileId) {
    const id = createdResources.harnessProfileId;
    reverseSteps.push({ kind: "harness", ref: id, run: () => {
      const profile = store.snapshot().harnessProfiles.find((item) => item.id === id);
      if (!profile || !profile.enabled) return;
      store.appendHarnessProfile({ ...profile, enabled: false, updatedAt: now });
    } });
  }
  for (const scheduleId of createdResources.scheduleIds ?? []) {
    reverseSteps.push({ kind: "schedule", ref: scheduleId, run: () => {
      const schedule = store.snapshot().workflowSchedules.find((item) => item.id === scheduleId);
      if (!schedule || schedule.status !== "active") return;
      if (schedule.claimToken && schedule.claimLeaseExpiresAt && !isoInstantAtOrBefore(schedule.claimLeaseExpiresAt, now)) {
        throw new Error(`Schedule '${scheduleId}' has a live claim; retry uninstall after its lease expires.`);
      }
      const result = store.pauseWorkflowSchedule({
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        scheduleId,
        paused: true,
        now
      });
      stepReceiptIds.push(result.receipt.id);
    } });
  }
  for (const operationId of createdResources.operationIds ?? []) {
    reverseSteps.push({ kind: "operation", ref: operationId, run: () => {
      const snapshot = store.snapshot();
      const operation = snapshot.operations.find((item) => item.id === operationId);
      if (!operation || operation.status === "archived") return;
      if (!resourceMutableInExactScope(operation, input.workspaceId, input.projectId)) return;
      if (operation.metadata?.installedByTemplateId !== template.id ||
        typeof operation.metadata?.installedByTemplateOperationSlug !== "string") return;
      if (snapshot.operationCycles.some((cycle) => cycle.operationId === operationId && cycle.status === "open")) {
        throw new Error(`Operation '${operation.slug}' has an open cycle; close or abandon it before uninstall.`);
      }
      const result = store.setOperationStatus({
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        operationRef: operationId,
        status: "archived",
        now
      });
      stepReceiptIds.push(result.receipt.id);
    } });
  }
  for (const recipeId of createdResources.recipeIds ?? []) {
    reverseSteps.push({ kind: "recipe", ref: recipeId, run: () => {
      const recipe = store.snapshot().recipes.find((item) => item.id === recipeId);
      if (!recipe || recipe.status === "archived") return;
      store.appendRecipe({ ...recipe, status: "archived", archivedAt: now, updatedAt: now });
    } });
  }
  for (const installId of createdResources.extensionInstallIds ?? []) {
    reverseSteps.push({ kind: "connection", ref: installId, run: () => {
      const snapshot = store.snapshot();
      const extensionInstall = snapshot.extensionInstalls.find((item) => item.id === installId);
      if (!extensionInstall || extensionInstall.status === "disabled") return;
      const result = store.disableExtensionInstall({
        dataset: snapshot,
        workspaceId: input.workspaceId,
        actorId: input.actorId,
        installId
      });
      if (result.decision !== "allow") throw new Error(`Disabling extension install '${installId}' was blocked: ${result.reason}`);
      stepReceiptIds.push(result.receipt.id);
    } });
  }
  for (const documentId of createdResources.documentIds ?? []) {
    reverseSteps.push({ kind: "document", ref: documentId, run: () => {
      const document = store.snapshot().documents.find((item) => item.id === documentId);
      if (!document || document.status === "archived") return;
      if (!resourceMutableInExactScope(document, input.workspaceId, input.projectId)) return;
      if (document.metadata?.installedByTemplateId !== template.id ||
        typeof document.metadata?.installedByTemplateDocumentPath !== "string") return;
      const result = store.archiveDocument({
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        surface: input.surface,
        documentId,
        parentRevisionId: document.currentRevisionId,
        idempotencyKey: `${install.id}:uninstall:document:${documentId}`,
        now
      });
      stepReceiptIds.push(result.receipt.id);
    } });
  }
  for (const datasetId of createdResources.datasetIds ?? []) {
    reverseSteps.push({ kind: "dataset", ref: datasetId, run: () => {
      const dataset = store.snapshot().datasets.find((item) => item.id === datasetId);
      if (!dataset || dataset.status === "archived") return;
      if (!resourceMutableInExactScope(dataset, input.workspaceId, input.projectId)) return;
      const result = store.updateDataset({
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        datasetRef: datasetId,
        status: "archived",
        now
      });
      stepReceiptIds.push(result.receipt.id);
    } });
  }
  if (createdResources.goalProfileId) {
    const id = createdResources.goalProfileId;
    reverseSteps.push({ kind: "goal", ref: id, run: () => {
      const snapshot = store.snapshot();
      const goal = snapshot.goalProfiles.find((item) => item.id === id);
      if (!goal || goal.status === "archived") return;
      const result = store.updateGoalProfile({
        dataset: snapshot,
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        goalId: id,
        status: "archived"
      });
      stepReceiptIds.push(result.receipt.id);
    } });
  }
  if (createdResources.soulProfileId) {
    const id = createdResources.soulProfileId;
    reverseSteps.push({ kind: "soul", ref: id, run: () => {
      const soul = store.snapshot().soulProfiles.find((item) => item.id === id);
      if (!soul || soul.status === "archived") return;
      store.appendSoulProfile({ ...soul, status: "archived", updatedAt: now });
    } });
  }
  for (const presetId of createdResources.trustPresetIds ?? []) {
    reverseSteps.push({ kind: "trust-preset", ref: presetId, run: () => {
      const preset = store.snapshot().toolTrustPresets.find((item) => item.id === presetId);
      if (!preset || (preset.expiresAt && isoInstantAtOrBefore(preset.expiresAt, now))) return;
      store.appendToolTrustPreset({ ...preset, expiresAt: now });
    } });
  }
  if (createdResources.seatMemberId) {
    const id = createdResources.seatMemberId;
    reverseSteps.push({ kind: "seat-template", ref: id, run: () => {
      const snapshot = store.snapshot();
      const member = snapshot.members.find((item) => item.id === id);
      // Only an unclaimed invite is ours to retract — a claimed human seat is not.
      if (!member || member.status !== "invited") return;
      const result = store.disableWorkspaceMember({
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        memberId: id,
        reason: `Uninstalled agent template '${template.slug}'.`
      });
      stepReceiptIds.push(result.receipt.id);
    } });
  }

  let failedStep: AgentTemplateUninstallResult["failedStep"];
  for (const step of reverseSteps) {
    try {
      step.run();
    } catch (error) {
      failedStep = { kind: step.kind, ref: step.ref, error: error instanceof Error ? error.message : String(error) };
      break;
    }
  }

  const receipt = store.appendReceipt(createReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    toolName: "hub_uninstall_agent_template",
    riskLevel: "write",
    status: failedStep ? "failed" : "executed",
    outputHash: sha256({ templateId: template.id, installId: install.id, uninstalled: !failedStep }),
    metadata: {
      templateId: template.id,
      templateVersionId: install.templateVersionId,
      installId: install.id,
      stepReceiptIds,
      ...(failedStep ? { failedStep } : {})
    },
    input: { templateId: template.id, installId: install.id, surface: input.surface }
  }));
  const updated: AgentTemplateInstall = {
    ...install,
    // A failed reversal keeps the prior status so a re-run converges from it.
    status: failedStep ? install.status : "uninstalled",
    receiptId: receipt.id,
    metadata: {
      ...install.metadata,
      uninstallStepReceiptIds: stepReceiptIds,
      ...(failedStep ? { uninstallFailedStep: failedStep } : {})
    },
    updatedAt: now
  };
  const resourceVersion = store.appendResourceVersion(createResourceVersion({
    dataset,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    resourceKind: "agent_template",
    resourceId: template.id,
    resourceName: template.displayName,
    operation: "update",
    snapshot: { install: updated },
    changeSummary: failedStep
      ? `Uninstall of agent template ${template.displayName} failed at ${failedStep.kind} '${failedStep.ref}'.`
      : `Uninstalled agent template ${template.displayName}.`,
    sourceReceiptIds: [receipt.id]
  }).version);
  store.appendAgentTemplateInstall(updated);
  return {
    install: updated,
    receipt,
    resourceVersion,
    stepReceiptIds,
    alreadyUninstalled: false,
    ...(failedStep ? { failedStep } : {})
  };
}
