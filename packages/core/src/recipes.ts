import { resolveWorkspaceTuningFromRecords } from "./tuning/resolve.js";
import { randomUUID } from "node:crypto";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { containsRawSecret } from "./mcp-config.js";
import { createReceipt, sha256 } from "./receipt.js";
import { createResourceVersion } from "./versioning.js";
import { gateApprovalPendingTtlMinutes } from "./approvals.js";
import { validateTaskDependencyGraph } from "./task-dependencies.js";
import type { ApprovalInput, ApprovalPlan } from "./approvals.js";
import type { AppendRunEventInput, RunLifecycleResult, StartRunInput } from "./run-events.js";
import type {
  AgentSurface,
  ApprovalRequest,
  CapabilityRecipe,
  CapabilityRecipeVersion,
  HubDataset,
  RecipeManifest,
  RecipeReadiness,
  RecipeReadinessCheck,
  RecipeReadinessStatus,
  RecipeRunPlan,
  RecipeStepDefinition,
  ResourceVersionRecord,
  RiskLevel,
  RunEventRecord,
  ToolCallReceipt,
  ToolCatalogEntry,
  UUID
} from "./types.js";
import type { AppendPersistOptions, AppendResourceVersionOptions } from "./contracts/kernel-ledgers.js";

export type RecipeProjectionFormat = "json" | "yaml";

export interface RecipeValidationResult {
  valid: boolean;
  errors: string[];
  manifest?: RecipeManifest;
}

export interface RecipeImportInput {
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  manifest: unknown;
  recipeId?: UUID;
  publish?: boolean;
  sourceFormat?: RecipeProjectionFormat | "object";
  now?: string;
}

export interface RecipeImportResult {
  recipe: CapabilityRecipe;
  version: CapabilityRecipeVersion;
  receipt: ToolCallReceipt;
  resourceVersion: ResourceVersionRecord;
  validation: RecipeValidationResult;
}

export interface RecipePlanRunInput {
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  surface: AgentSurface;
  recipeId?: UUID;
  slug?: string;
  versionId?: UUID;
  paramValues?: Record<string, unknown>;
  sessionId?: UUID;
  idempotencyKey?: string;
  now?: string;
}

export interface RecipePlanRunResult {
  plan: RecipeRunPlan;
  recipe: CapabilityRecipe;
  version: CapabilityRecipeVersion;
  run: RunLifecycleResult["run"];
  receipt: ToolCallReceipt;
  approval?: ApprovalRequest;
  approvalReceipt?: ToolCallReceipt;
}

export interface RecipeStore {
  snapshot(): HubDataset;
  appendRecipe(recipe: CapabilityRecipe): CapabilityRecipe;
  appendRecipeVersion(version: CapabilityRecipeVersion): CapabilityRecipeVersion;
  appendRecipeRunPlan(plan: RecipeRunPlan): RecipeRunPlan;
  appendReceipt(receipt: ToolCallReceipt, options?: AppendPersistOptions): ToolCallReceipt;
  // Mirrors VersionLedger exactly: this port is composed into HubStoreComposedFacets, so a narrower
  // signature here makes the composed interface reject both declarations (TS2320).
  appendResourceVersion(
    version: ResourceVersionRecord,
    options?: AppendResourceVersionOptions
  ): ResourceVersionRecord;
  startRun(input: StartRunInput): RunLifecycleResult;
  recordRunEvent(input: AppendRunEventInput, options?: AppendPersistOptions): RunEventRecord;
  requestApproval(input: ApprovalInput): ApprovalPlan;
}

type MutableRecipeStore = Pick<RecipeStore, "snapshot" | "appendRecipe" | "appendRecipeVersion" | "appendRecipeRunPlan" | "appendReceipt" | "appendResourceVersion" | "startRun" | "recordRunEvent" | "requestApproval">;

const surfaces: AgentSurface[] = ["mcp", "cli", "skill", "web", "codex", "claude-code", "chatgpt-desktop", "claude-desktop", "cursor", "hermes", "flowly", "openclaw", "claude-managed-agent"];
const riskRank: Record<RiskLevel, number> = { read: 0, write: 1, external: 2, destructive: 3 };

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string" && item.length > 0) : [];
}

function cleanSlug(value: string): string {
  return value
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80) || "recipe";
}

function isLocalPath(value: string): boolean {
  return value.startsWith("/") || value.startsWith("~/") || value.startsWith("./") || value.startsWith("../") || /^[A-Za-z]:[\\/]/.test(value);
}

function normalizeManifest(value: unknown): RecipeManifest | undefined {
  if (!isRecord(value)) return undefined;
  return {
    version: value.version as RecipeManifest["version"],
    title: String(value.title ?? ""),
    description: String(value.description ?? ""),
    purpose: String(value.purpose ?? ""),
    params: Array.isArray(value.params) ? value.params as RecipeManifest["params"] : [],
    requiredContextSources: stringArray(value.requiredContextSources),
    requiredMemories: stringArray(value.requiredMemories),
    requiredFacts: stringArray(value.requiredFacts),
    requiredSkills: stringArray(value.requiredSkills),
    requiredTools: Array.isArray(value.requiredTools) ? value.requiredTools as RecipeManifest["requiredTools"] : [],
    requiredConnectors: Array.isArray(value.requiredConnectors) ? value.requiredConnectors as RecipeManifest["requiredConnectors"] : [],
    approvalPolicy: isRecord(value.approvalPolicy) ? value.approvalPolicy as RecipeManifest["approvalPolicy"] : { mode: "inherit" },
    receiptPolicy: isRecord(value.receiptPolicy) ? value.receiptPolicy as RecipeManifest["receiptPolicy"] : { mode: "standard", required: true },
    outputContract: isRecord(value.outputContract) ? value.outputContract : {},
    retryPolicy: isRecord(value.retryPolicy) ? value.retryPolicy as RecipeManifest["retryPolicy"] : { maxAttempts: 1 },
    targetSurfaces: Array.isArray(value.targetSurfaces) ? value.targetSurfaces as AgentSurface[] : ["codex", "cli", "mcp"],
    steps: Array.isArray(value.steps) ? value.steps as RecipeManifest["steps"] : [],
    metadata: isRecord(value.metadata) ? value.metadata : undefined
  };
}

export function recipeSlugForTitle(title: string): string {
  return cleanSlug(title);
}

export function parseRecipeManifestProjection(source: string, format?: RecipeProjectionFormat): unknown {
  const effective = format ?? (source.trimStart().startsWith("{") ? "json" : "yaml");
  return effective === "json" ? JSON.parse(source) : parseYaml(source);
}

export function exportRecipeManifestProjection(manifest: RecipeManifest, format: RecipeProjectionFormat = "json"): string {
  return format === "json"
    ? `${JSON.stringify(manifest, null, 2)}\n`
    : stringifyYaml(manifest, { lineWidth: 120 });
}

export function validateRecipeManifest(value: unknown): RecipeValidationResult {
  const errors: string[] = [];
  const manifest = normalizeManifest(value);
  if (!manifest) return { valid: false, errors: ["manifest: expected object."] };

  if (manifest.version !== "serai.recipe.v1") errors.push("version: expected serai.recipe.v1.");
  for (const key of ["title", "description", "purpose"] as const) {
    if (!manifest[key].trim()) errors.push(`${key}: required string.`);
  }
  if (containsRawSecret(JSON.stringify(manifest))) errors.push("manifest: raw secret-looking material is not allowed.");

  const paramNames = new Set<string>();
  manifest.params.forEach((param, index) => {
    const path = `params[${index}]`;
    if (!isRecord(param)) {
      errors.push(`${path}: expected object.`);
      return;
    }
    if (typeof param.name !== "string" || !param.name.trim()) errors.push(`${path}.name: required string.`);
    if (paramNames.has(String(param.name))) errors.push(`${path}.name: duplicate param name '${String(param.name)}'.`);
    paramNames.add(String(param.name));
    if (!["string", "number", "boolean", "select", "file", "json"].includes(String(param.type))) errors.push(`${path}.type: unsupported param type '${String(param.type)}'.`);
    if (param.type === "select" && (!Array.isArray(param.options) || param.options.length === 0)) errors.push(`${path}.options: select params require at least one option.`);
    if (param.type === "file" && typeof param.default === "string" && isLocalPath(param.default) && param.allowLocalPathDefault !== true) {
      errors.push(`${path}.default: file params cannot default to a local path unless allowLocalPathDefault is true.`);
    }
  });

  for (const [index, connector] of (manifest.requiredConnectors ?? []).entries()) {
    if (!connector || typeof connector.provider !== "string" || connector.provider.length === 0) errors.push(`requiredConnectors[${index}].provider: required string.`);
  }
  for (const [index, tool] of (manifest.requiredTools ?? []).entries()) {
    if (!tool || typeof tool.name !== "string" || tool.name.length === 0) errors.push(`requiredTools[${index}].name: required string.`);
  }

  if (!["inherit", "always", "never"].includes(String(manifest.approvalPolicy?.mode ?? "inherit"))) errors.push("approvalPolicy.mode: expected inherit, always, or never.");
  if (!["standard", "verbose"].includes(String(manifest.receiptPolicy?.mode ?? "standard"))) errors.push("receiptPolicy.mode: expected standard or verbose.");
  if (!manifest.retryPolicy || !Number.isInteger(manifest.retryPolicy.maxAttempts) || manifest.retryPolicy.maxAttempts < 1) errors.push("retryPolicy.maxAttempts: integer >= 1 required.");
  for (const surface of manifest.targetSurfaces ?? []) {
    if (!surfaces.includes(surface)) errors.push(`targetSurfaces: unsupported surface '${String(surface)}'.`);
  }

  const stepIds = new Set<string>();
  manifest.steps.forEach((step, index) => {
    const path = `steps[${index}]`;
    if (!isRecord(step)) {
      errors.push(`${path}: expected object.`);
      return;
    }
    if ("command" in step) errors.push(`${path}.command: recipes cannot directly execute local commands.`);
    if (typeof step.id !== "string" || !step.id.trim()) errors.push(`${path}.id: required string.`);
    if (stepIds.has(String(step.id))) errors.push(`${path}.id: duplicate step id '${String(step.id)}'.`);
    stepIds.add(String(step.id));
    if (typeof step.title !== "string" || !step.title.trim()) errors.push(`${path}.title: required string.`);
    if (!["context", "tool", "approval", "handoff", "manual"].includes(String(step.type))) errors.push(`${path}.type: unsupported step type '${String(step.type)}'.`);
    if (step.type === "tool" && (typeof step.toolName !== "string" || !step.toolName.trim())) errors.push(`${path}.toolName: tool steps require a toolName.`);
  });
  if (manifest.steps.length === 0) errors.push("steps: at least one step is required.");
  errors.push(...recipeDependencyErrors(manifest, true));

  return { valid: errors.length === 0, errors, manifest: errors.length === 0 ? manifest : undefined };
}

function recipeDependencyErrors(manifest: RecipeManifest, identityAlreadyChecked = false): string[] {
  return validateTaskDependencyGraph(manifest.steps).flatMap((issue) => {
    // Step object/identity diagnostics above already preserve the recipe validator's contract.
    if (identityAlreadyChecked && (issue.code === "duplicate-node" || (issue.code === "malformed" && /^nodes\[\d+\](\.id)?$/.test(issue.path)))) return [];
    const index = /^nodes\[(\d+)\]/.exec(issue.path)?.[1];
    const step = index === undefined ? undefined : manifest.steps[Number(index)];
    const path = issue.path.includes(".dependsOn") && step && typeof step.id === "string" ? `steps.${step.id}.dependsOn` : issue.path.replace(/^nodes/, "steps");
    return [`${path}: ${issue.message}`];
  });
}

function inScope(resource: { workspaceId: UUID; projectId?: UUID; scope?: string }, workspaceId: UUID, projectId?: UUID): boolean {
  if (resource.workspaceId !== workspaceId) return false;
  if (!resource.projectId || resource.scope === "global") return true;
  return Boolean(projectId && resource.projectId === projectId);
}

function check(status: RecipeReadinessStatus, kind: RecipeReadinessCheck["kind"], ref: string, reason: string): RecipeReadinessCheck {
  return { status, kind, ref, reason };
}

function maxStatus(checks: RecipeReadinessCheck[]): RecipeReadinessStatus {
  if (checks.some((item) => item.status === "blocked")) return "blocked";
  if (checks.some((item) => item.status === "needs_approval")) return "needs_approval";
  return "ready";
}

export function buildRecipeReadiness(input: {
  dataset: HubDataset;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  surface: AgentSurface;
  manifest: RecipeManifest;
  paramValues?: Record<string, unknown>;
}): RecipeReadiness {
  const checks: RecipeReadinessCheck[] = [];
  for (const error of recipeDependencyErrors(input.manifest)) {
    checks.push(check("blocked", "policy", "recipe-dependencies", error));
  }
  const paramValues = input.paramValues ?? {};
  // NOTE: manifest.targetSurfaces is validated (for valid surface names) at recipe creation
  // (validateRecipeManifest), but it is intentionally NOT hard-blocked here at plan readiness.
  // Recipes are routinely planned from the managed-agent tunnel (surface "claude-managed-agent"),
  // an orchestration surface that legitimately plans recipes targeting [codex,cli,mcp]. Enforcing
  // targetSurfaces as a readiness block here breaks that path; the cross-domain semantics
  // of targetSurfaces still need a product decision. Surface-level
  // availability IS still enforced per required tool below via tool.allowedSurfaces.
  for (const param of input.manifest.params) {
    if (param.required && param.default === undefined &&
        (!Object.prototype.hasOwnProperty.call(paramValues, param.name) || paramValues[param.name] === undefined)) {
      checks.push(check("blocked", "param", param.name, "Required recipe param is missing."));
    }
  }

  for (const alias of input.manifest.requiredContextSources ?? []) {
    const source = input.dataset.contextSources.find((item) => inScope(item, input.workspaceId, input.projectId) && (item.alias === alias || item.name === alias || item.id === alias));
    checks.push(source ? check("ready", "context-source", alias, "Context source is available.") : check("blocked", "context-source", alias, "Required context source is missing."));
  }
  for (const skillName of input.manifest.requiredSkills ?? []) {
    const skill = input.dataset.skills.find((item) => inScope(item, input.workspaceId, input.projectId) && item.name === skillName && ["approved", "active"].includes(item.status));
    checks.push(skill ? check("ready", "skill", skillName, "Required skill is active.") : check("blocked", "skill", skillName, "Required skill is missing or inactive."));
  }
  // Facts and durable memories are tenant-authored truth, not portable recipe
  // dependencies with a canonical resolver yet. Failing closed is deliberate: silently
  // ignoring these declarations lets a recipe run while claiming prerequisites the hub
  // never verified. Once identifier and confirmation semantics exist, replace these
  // policy blocks with real scoped lookups.
  for (const factRef of input.manifest.requiredFacts ?? []) {
    checks.push(check("blocked", "policy", `fact:${factRef}`, "Required fact readiness is unsupported until fact reference semantics are defined."));
  }
  for (const memoryRef of input.manifest.requiredMemories ?? []) {
    checks.push(check("blocked", "policy", `memory:${memoryRef}`, "Required memory readiness is unsupported until memory reference semantics are defined."));
  }
  for (const required of input.manifest.requiredConnectors ?? []) {
    const ref = required.appSlug ?? required.connectionId ?? required.provider;
    const connection = input.dataset.integrations.find((item) =>
      inScope(item, input.workspaceId, input.projectId) &&
      (!required.connectionId || item.id === required.connectionId) &&
      String(item.provider) === String(required.provider) &&
      (!required.appSlug || item.appSlug === required.appSlug)
    );
    if (!connection) {
      checks.push(check("blocked", "connector", ref, "Required connector is not connected."));
    } else if (connection.status === "connected") {
      checks.push(check("ready", "connector", ref, "Required connector is connected."));
    } else {
      checks.push(check("blocked", "credential", ref, `Required connector is ${connection.status}.`));
    }
  }
  for (const required of input.manifest.requiredTools ?? []) {
    const candidates = input.dataset.tools.filter((item) =>
      inScope(item, input.workspaceId, input.projectId) && item.name === required.name
    );
    const availableOnSurface = (tool: ToolCatalogEntry) =>
      !Array.isArray(tool.allowedSurfaces) || tool.allowedSurfaces.includes(input.surface);
    // Public tool names can legitimately have several catalog rows while an old extension
    // binding is disabled and its replacement is active. Readiness is capability-oriented:
    // prefer an active candidate that this surface can actually invoke instead of letting
    // insertion order turn a healthy replacement into a false block.
    const tool = candidates.find((candidate) =>
      (!candidate.status || candidate.status === "active") && availableOnSurface(candidate)
    ) ?? candidates.find(availableOnSurface) ?? candidates.find((candidate) =>
      !candidate.status || candidate.status === "active"
    ) ?? candidates[0];
    if (!tool) {
      checks.push(check("blocked", "tool", required.name, "Required tool is missing."));
      continue;
    }
    if (!availableOnSurface(tool)) {
      checks.push(check("blocked", "tool", required.name, `Required tool is not available on surface ${input.surface}.`));
      continue;
    }
    if (tool.status && tool.status !== "active") {
      checks.push(check(tool.status === "needs_credentials" ? "blocked" : "blocked", tool.status === "needs_credentials" ? "credential" : "tool", required.name, `Required tool is ${tool.status}.`));
      continue;
    }
    if (tool.requiresApproval || riskRank[tool.riskLevel] >= riskRank.write) {
      checks.push(check("needs_approval", "approval", required.name, "Required tool crosses an approval gate."));
    } else {
      checks.push(check("ready", "tool", required.name, "Required tool is available."));
    }
  }
  if (input.manifest.approvalPolicy?.mode === "always") {
    checks.push(check("needs_approval", "approval", input.manifest.title, "Recipe approval policy always requires approval."));
  }

  return {
    status: maxStatus(checks),
    checks,
    missingConnectors: checks.filter((item) => item.kind === "connector" && item.status === "blocked").map((item) => item.ref),
    missingCredentials: checks.filter((item) => item.kind === "credential" && item.status === "blocked").map((item) => item.ref),
    missingTools: checks.filter((item) => item.kind === "tool" && item.status === "blocked").map((item) => item.ref),
    missingSkills: checks.filter((item) => item.kind === "skill" && item.status === "blocked").map((item) => item.ref),
    missingContextSources: checks.filter((item) => item.kind === "context-source" && item.status === "blocked").map((item) => item.ref),
    approvalGates: checks.filter((item) => item.kind === "approval").map((item) => item.ref),
    policyBlocks: checks.filter((item) => item.kind === "policy" && item.status === "blocked").map((item) => item.ref)
  };
}

export function listRecipes(dataset: HubDataset, input: { workspaceId: UUID; projectId?: UUID }): CapabilityRecipe[] {
  return dataset.recipes
    .filter((item) => inScope(item, input.workspaceId, input.projectId))
    .sort((a, b) => a.title.localeCompare(b.title));
}

export function resolveRecipe(dataset: HubDataset, input: { workspaceId: UUID; projectId?: UUID; recipeId?: UUID; slug?: string }): CapabilityRecipe | undefined {
  const recipes = listRecipes(dataset, input);
  const exact = recipes.find((item) => input.recipeId && item.id === input.recipeId)
    ?? recipes.find((item) => input.slug && item.slug === input.slug);
  if (exact) return exact;
  const slug = input.slug?.trim();
  const trimmed = recipes.find((item) => slug && item.slug === slug);
  if (trimmed) return trimmed;
  // Import derives the slug from the title. Punctuation-only text must not select the fallback "recipe".
  const normalized = slug && /[a-z0-9]/i.test(slug) ? recipeSlugForTitle(slug) : undefined;
  return recipes.find((item) => normalized && item.slug === normalized);
}

export function currentRecipeVersion(dataset: HubDataset, recipe: CapabilityRecipe, versionId?: UUID): CapabilityRecipeVersion | undefined {
  if (versionId) return dataset.recipeVersions.find((item) => item.id === versionId && item.recipeId === recipe.id);
  return dataset.recipeVersions.find((item) => item.id === recipe.currentVersionId) ??
    [...dataset.recipeVersions].reverse().find((item) => item.recipeId === recipe.id);
}

export function importRecipeOnStore(store: MutableRecipeStore, input: RecipeImportInput): RecipeImportResult {
  const validation = validateRecipeManifest(input.manifest);
  if (!validation.valid || !validation.manifest) {
    throw new Error(`Invalid recipe manifest: ${validation.errors.join(" ")}`);
  }
  const now = input.now ?? new Date().toISOString();
  const manifest = validation.manifest;
  const dataset = store.snapshot();
  const slug = recipeSlugForTitle(manifest.title);
  let existing: CapabilityRecipe | undefined;
  if (input.recipeId) {
    existing = dataset.recipes.find((item) => item.id === input.recipeId);
    if (existing && (existing.workspaceId !== input.workspaceId || existing.projectId !== input.projectId)) {
      throw new Error(`Recipe ${input.recipeId} belongs to a different workspace/project scope.`);
    }
  } else {
    existing = dataset.recipes.find((item) => item.workspaceId === input.workspaceId && item.projectId === input.projectId && item.slug === slug);
  }
  const recipeId = existing?.id ?? input.recipeId ?? randomUUID();
  const priorVersions = dataset.recipeVersions.filter((item) => item.recipeId === recipeId);
  const versionNumber = priorVersions.reduce((max, item) => Math.max(max, item.versionNumber), 0) + 1;
  const manifestHash = sha256(manifest);
  const version: CapabilityRecipeVersion = {
    id: randomUUID(),
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    scope: input.projectId ? "project" : "global",
    recipeId,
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
    toolName: "hub_import_recipe",
    riskLevel: "write",
    status: "planned",
    outputHash: sha256({ recipeId, versionId: version.id, manifestHash }),
    metadata: { recipeId, recipeVersionId: version.id, manifestHash, published: Boolean(input.publish) },
    input: { recipeId, manifestHash, publish: Boolean(input.publish), sourceFormat: input.sourceFormat ?? "object" }
  }));
  version.sourceReceiptId = receipt.id;
  const recipe: CapabilityRecipe = {
    id: recipeId,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    scope: input.projectId ? "project" : "global",
    slug,
    title: manifest.title,
    description: manifest.description,
    purpose: manifest.purpose,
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
    resourceKind: "recipe",
    resourceId: recipe.id,
    resourceName: recipe.title,
    operation: existing ? "update" : "create",
    snapshot: { recipe, version },
    changeSummary: `${input.publish ? "Published" : "Imported"} recipe ${recipe.title} v${versionNumber}.`,
    sourceReceiptIds: [receipt.id]
  }).version);
  store.appendRecipeVersion(version);
  store.appendRecipe(recipe);
  return { recipe, version, receipt, resourceVersion, validation };
}

function stepStatus(step: RecipeStepDefinition, readiness: RecipeReadiness): RecipeRunPlan["stepPlan"][number]["status"] {
  if (readiness.status === "blocked") return "blocked";
  if (step.type === "approval" || readiness.approvalGates.includes(step.toolName ?? step.id)) return "approval_required";
  return "pending_agent";
}

export function planRecipeRunOnStore(store: MutableRecipeStore, input: RecipePlanRunInput): RecipePlanRunResult {
  const dataset = store.snapshot();
  const recipe = resolveRecipe(dataset, input);
  if (!recipe) throw new Error("Recipe not found in this workspace/project scope.");
  const version = currentRecipeVersion(dataset, recipe, input.versionId);
  if (!version) throw new Error("Recipe has no version to plan.");
  const dependencyErrors = recipeDependencyErrors(version.manifest);
  if (dependencyErrors.length) throw new Error(`Invalid recipe dependencies: ${dependencyErrors.join(" ")}`);
  const readiness = buildRecipeReadiness({
    dataset,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    surface: input.surface,
    manifest: version.manifest,
    paramValues: input.paramValues
  });
  const now = input.now ?? new Date().toISOString();
  const run = store.startRun({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    surface: input.surface,
    sessionId: input.sessionId,
    title: `Recipe: ${recipe.title}`,
    task: recipe.purpose,
    idempotencyKey: input.idempotencyKey ? `${input.idempotencyKey}:recipe-run` : undefined,
    safeSummary: {
      recipeId: recipe.id,
      recipeVersionId: version.id,
      readiness: readiness.status
    },
    metadata: {
      recipeId: recipe.id,
      recipeVersionId: version.id,
      manifestHash: version.manifestHash
    },
    now
  });
  store.recordRunEvent({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    runId: run.run.id,
    actorId: input.actorId,
    surface: input.surface,
    sessionId: input.sessionId,
    eventType: "RecipeLoaded",
    status: readiness.status === "blocked" ? "blocked" : "running",
    title: `${recipe.title} loaded`,
    safePayload: {
      recipeId: recipe.id,
      recipeVersionId: version.id,
      manifestHash: version.manifestHash,
      readiness: readiness.status,
      checks: readiness.checks
    },
    idempotencyKey: `${run.run.id}:RecipeLoaded`
  });
  const plan: RecipeRunPlan = {
    id: randomUUID(),
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    scope: input.projectId ? "project" : "global",
    recipeId: recipe.id,
    recipeVersionId: version.id,
    runId: run.run.id,
    actorId: input.actorId,
    surface: input.surface,
    status: readiness.status === "blocked" ? "blocked" : readiness.status === "needs_approval" ? "waiting_approval" : "waiting_agent",
    manifestHash: version.manifestHash,
    paramValues: input.paramValues ?? {},
    readiness,
    stepPlan: version.manifest.steps.map((step) => ({
      id: step.id,
      title: step.title,
      type: step.type,
      status: stepStatus(step, readiness),
      dependsOn: step.dependsOn ?? [],
      toolName: step.toolName
    })),
    createdAt: now
  };
  let approval: ApprovalRequest | undefined;
  let approvalReceipt: ToolCallReceipt | undefined;
  if (readiness.status === "needs_approval") {
    const approvalPlan = store.requestApproval({
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId,
      surface: input.surface,
      sessionId: input.sessionId,
      runId: run.run.id,
      toolName: `recipe.${recipe.slug}`,
      reason: version.manifest.approvalPolicy?.reason ?? "Recipe run crosses an approval gate.",
      riskLevel: version.manifest.approvalPolicy?.riskLevel ?? "write",
      inputHash: sha256({ recipeId: recipe.id, versionId: version.id, paramValues: input.paramValues ?? {} }),
      details: readiness.checks.filter((item) => item.kind === "approval").map((item) => item.reason).join("\n"),
      // Pending lifetime only, and deliberately no gate marker: this grant is consumed by the
      // recipe runner, never through `validateApprovalForTool` (a `recipe.<slug>` name has no
      // tool-catalog entry to match), so a decision-anchored grant window would bound nothing
      // while lengthening the row's usable life past the deadline a human can see.
      ttlMinutes: gateApprovalPendingTtlMinutes(resolveWorkspaceTuningFromRecords(dataset.workspaceTuningOverrides, input.workspaceId)),
      metadata: { recipeId: recipe.id, recipeVersionId: version.id, readiness }
    });
    approval = approvalPlan.approval;
    approvalReceipt = approvalPlan.receipt;
    plan.approvalId = approval.id;
    store.recordRunEvent({
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      runId: run.run.id,
      actorId: input.actorId,
      surface: input.surface,
      sessionId: input.sessionId,
      eventType: "ApprovalRequired",
      status: "waiting_approval",
      title: `${recipe.title} needs approval`,
      approvalId: approval.id,
      receiptId: approvalReceipt.id,
      safePayload: { recipeId: recipe.id, recipeVersionId: version.id, reason: approval.reason, readiness: readiness.status },
      idempotencyKey: `${run.run.id}:RecipeApprovalRequired`
    });
  }
  const receipt = store.appendReceipt(createReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    sessionId: input.sessionId,
    toolName: "hub_plan_recipe_run",
    riskLevel: "write",
    status: readiness.status === "blocked" ? "blocked" : "planned",
    outputHash: sha256(plan),
    idempotencyKey: input.idempotencyKey ? `${input.idempotencyKey}:hub_plan_recipe_run` : undefined,
    metadata: {
      recipeId: recipe.id,
      recipeVersionId: version.id,
      runId: run.run.id,
      readiness: readiness.status,
      approvalId: approval?.id
    },
    input: { recipeId: recipe.id, recipeVersionId: version.id, paramHash: sha256(input.paramValues ?? {}) }
  }));
  plan.receiptId = receipt.id;
  store.appendRecipeRunPlan(plan);
  store.recordRunEvent({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    runId: run.run.id,
    actorId: input.actorId,
    surface: input.surface,
    sessionId: input.sessionId,
    eventType: "RecipeRunStarted",
    status: plan.status === "blocked" ? "blocked" : plan.status === "waiting_approval" ? "waiting_approval" : "running",
    title: `${recipe.title} run planned`,
    receiptId: receipt.id,
    approvalId: approval?.id,
    safePayload: {
      recipeId: recipe.id,
      recipeVersionId: version.id,
      planId: plan.id,
      status: plan.status,
      stepCount: plan.stepPlan.length
    },
    idempotencyKey: `${run.run.id}:RecipeRunStarted`
  });
  return { plan, recipe, version, run: run.run, receipt, approval, approvalReceipt };
}
