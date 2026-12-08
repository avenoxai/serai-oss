import { buildDemoTools } from "./fixtures/tools-seed.js";
import {
  NATIVE_MEMORY_RECORD_INPUT_SCHEMA,
  NATIVE_MEMORY_RECORD_PREDECESSOR_INPUT_SCHEMAS
} from "./agent-enrollment.js";
import { createReceipt, hashReceipt, sha256, stableJson } from "./receipt.js";
import type { HubStore } from "./store/contract.js";
import { deterministicUuid, isUuid } from "./ids.js";
import type {
  HubDataset,
  ResourceVersionRecord,
  ToolCallReceipt,
  ToolCatalogEntry,
  UUID
} from "./types.js";
import { createResourceVersion } from "./versioning.js";

export const TOOL_CATALOG_RECONCILE_RECEIPT_NAME = "hub.reconcile_tool_catalog";

export const toolCatalogSeedOwnedFields = [
  "scope",
  "projectId",
  "provider",
  "namespace",
  "name",
  "description",
  "riskLevel",
  "requiresApproval",
  "inputSchema",
  "executorBackend",
  "allowedSurfaces",
  "status",
  "metadata"
] as const satisfies readonly (keyof ToolCatalogEntry)[];

export type ToolCatalogSeedOwnedField = typeof toolCatalogSeedOwnedFields[number];

export interface ToolCatalogReconcileChange {
  action: "add" | "update";
  name: string;
  changedFields: ToolCatalogSeedOwnedField[];
  before?: ToolCatalogEntry;
  after: ToolCatalogEntry;
}

export interface ToolCatalogReconcileConflict {
  name: string;
  liveIds: UUID[];
}

export interface ToolCatalogReconcileReviewedRow {
  id: UUID;
  projectId: UUID | null;
  scope: ToolCatalogEntry["scope"];
  provider: ToolCatalogEntry["provider"];
  namespace: string;
  name: string;
  description: string | null;
  riskLevel: ToolCatalogEntry["riskLevel"];
  requiresApproval: boolean;
  inputSchema: Record<string, unknown> | null;
  executorBackend: ToolCatalogEntry["executorBackend"] | null;
  allowedSurfaces: ToolCatalogEntry["allowedSurfaces"] | null;
  status: NonNullable<ToolCatalogEntry["status"]>;
  metadata: Record<string, unknown>;
}

export interface ToolCatalogReconcilePlan {
  workspaceId: UUID;
  projectId: UUID;
  seedCount: number;
  seedHubToolCount: number;
  seedHash: string;
  projectionHash: string;
  planHash: string;
  reviewedProjection: ToolCatalogReconcileReviewedRow[];
  add: ToolCatalogReconcileChange[];
  update: ToolCatalogReconcileChange[];
  unchanged: string[];
  liveOnly: ToolCatalogEntry[];
  conflicts: ToolCatalogReconcileConflict[];
  hasDrift: boolean;
}

export interface CompareAndApplyToolCatalogReconcileInput {
  workspaceId: UUID;
  projectId: UUID;
  expectedPlanHash: string;
  expectedProjection: ToolCatalogReconcileReviewedRow[];
  changes: ToolCatalogReconcileChange[];
}

export interface ToolCatalogReconcileStore extends Pick<
  HubStore,
  "snapshot" | "appendReceipt" | "appendResourceVersion" | "appendTool" |
  "ensureScopedReceiptLoadedById"
> {
  ensureToolCatalogReconcileAttemptsLoadedByHash?: (scope: {
    workspaceId: UUID;
    projectId: UUID;
    actorId: UUID;
    hashField: "planHash" | "postPlanHash";
    hash: string;
    limit?: number;
  }) => Promise<ToolCallReceipt[]>;
  flush?: () => Promise<unknown>;
  compareAndApplyToolCatalogReconcile?: (
    input: CompareAndApplyToolCatalogReconcileInput
  ) => Promise<ToolCatalogEntry[]>;
}

export interface ApplyToolCatalogReconcileInput {
  workspaceId: UUID;
  projectId: UUID;
  actorId: UUID;
  expectedPlanHash: string;
  plan?: ToolCatalogReconcilePlan;
}

export interface ApplyToolCatalogReconcileResult {
  status: "noop" | "executed";
  plan: ToolCatalogReconcilePlan;
  applied: ToolCatalogReconcileChange[];
  versions: ResourceVersionRecord[];
  attemptReceipt?: ToolCallReceipt;
  receipt?: ToolCallReceipt;
}

function canonicalTool(input: {
  seed: ToolCatalogEntry;
  workspaceId: UUID;
  projectId: UUID;
}): ToolCatalogEntry {
  const projectId = input.seed.scope === "project" ? input.projectId : undefined;
  const durableScope = input.seed.scope === "project"
    ? `${input.workspaceId}:${input.projectId}`
    : `${input.workspaceId}:global`;
  return {
    id: deterministicUuid(`tool:${durableScope}:${input.seed.id}`),
    workspaceId: input.workspaceId,
    projectId,
    scope: input.seed.scope,
    provider: input.seed.provider,
    providerToolSlug: input.seed.providerToolSlug,
    name: input.seed.name,
    namespace: input.seed.namespace,
    description: input.seed.description,
    riskLevel: input.seed.riskLevel,
    requiresApproval: input.seed.requiresApproval,
    inputSchema: input.seed.inputSchema,
    executorBackend: input.seed.executorBackend,
    allowedSurfaces: input.seed.allowedSurfaces,
    status: input.seed.status ?? "active",
    metadata: input.seed.metadata ?? {}
  };
}

function seedOwnedProjection(tool: ToolCatalogEntry): Record<ToolCatalogSeedOwnedField, unknown> {
  return Object.fromEntries(
    toolCatalogSeedOwnedFields.map((field) => [field, tool[field]])
  ) as Record<ToolCatalogSeedOwnedField, unknown>;
}

function changedSeedOwnedFields(
  current: ToolCatalogEntry,
  desired: ToolCatalogEntry
): ToolCatalogSeedOwnedField[] {
  return toolCatalogSeedOwnedFields.filter((field) =>
    sha256({ value: comparableFieldValue(field, current[field]) }) !==
      sha256({ value: comparableFieldValue(field, desired[field]) })
  );
}

// Mirror the Supabase row-mapper's read contract: mapToolRow yields "" for an
// absent description, {} for absent jsonb, and [] for absent arrays, so an empty
// value and an absent value are the same claim and must hash identically.
function normalizeEmptyClaim(value: unknown): unknown {
  if (value === "") return undefined;
  if (Array.isArray(value) && value.length === 0) return undefined;
  if (value && typeof value === "object" && Object.keys(value).length === 0) return undefined;
  return value;
}

function comparableFieldValue(field: ToolCatalogSeedOwnedField, value: unknown): unknown {
  const normalized = normalizeEmptyClaim(value);
  if (field === "status") return normalized ?? "active";
  if (field === "metadata") return normalized ?? {};
  return normalized ?? null;
}

function reviewedProjectionRow(tool: ToolCatalogEntry): ToolCatalogReconcileReviewedRow {
  return {
    id: tool.id,
    projectId: tool.projectId ?? null,
    scope: tool.scope,
    provider: tool.provider,
    namespace: tool.namespace,
    name: tool.name,
    description: comparableFieldValue("description", tool.description) as string | null,
    riskLevel: tool.riskLevel,
    requiresApproval: tool.requiresApproval,
    inputSchema: comparableFieldValue("inputSchema", tool.inputSchema) as Record<string, unknown> | null,
    executorBackend: comparableFieldValue("executorBackend", tool.executorBackend) as ToolCatalogEntry["executorBackend"] | null,
    allowedSurfaces: comparableFieldValue("allowedSurfaces", tool.allowedSurfaces) as ToolCatalogEntry["allowedSurfaces"] | null,
    status: comparableFieldValue("status", tool.status) as NonNullable<ToolCatalogEntry["status"]>,
    metadata: comparableFieldValue("metadata", tool.metadata) as Record<string, unknown>
  };
}

function desiredUpdate(current: ToolCatalogEntry, canonical: ToolCatalogEntry): ToolCatalogEntry {
  return {
    ...current,
    ...seedOwnedProjection(canonical),
    id: current.id,
    workspaceId: current.workspaceId
  } as ToolCatalogEntry;
}

function schemaMatches(left: Record<string, unknown>, right: Readonly<Record<string, unknown>>): boolean {
  return stableJson(left) === stableJson(right);
}

/**
 * hub.record_memory changed from the original flat write payload to the typed
 * reconciliation proposal. Its stored schema is an execution boundary, so only
 * the exact shipped predecessor may advance inside the explicit, receipt/version-
 * backed catalog reconcile. All other fields remain live-owned.
 */
function planMemoryRecordSchemaUpgrade(
  current: ToolCatalogEntry,
  canonical: ToolCatalogEntry
): ToolCatalogReconcileChange | "current" {
  if (
    current.provider !== canonical.provider ||
    current.namespace !== canonical.namespace ||
    current.name !== canonical.name
  ) {
    throw new Error(
      `Tool catalog reconcile refused hub.record_memory row ${current.id}: stored ownership tuple ` +
      `(provider ${current.provider}, namespace ${current.namespace}, name ${current.name}) is outside the canonical native hub namespace. ` +
      "No catalog changes were planned. Preserve the operator-owned row and resolve its namespace explicitly before rerunning the dry run."
    );
  }
  if (schemaMatches(current.inputSchema, NATIVE_MEMORY_RECORD_INPUT_SCHEMA)) return "current";
  if (NATIVE_MEMORY_RECORD_PREDECESSOR_INPUT_SCHEMAS.some((schema) =>
    schemaMatches(current.inputSchema, schema)
  )) {
    return {
      action: "update",
      name: canonical.name,
      changedFields: ["inputSchema"],
      before: current,
      after: {
        ...current,
        inputSchema: { ...NATIVE_MEMORY_RECORD_INPUT_SCHEMA }
      }
    };
  }
  throw new Error(
    `Tool catalog reconcile refused hub.record_memory row ${current.id}: stored inputSchema is customized or unknown. ` +
    "No catalog changes were planned. Preserve the custom row, or after operator review restore its inputSchema to the exact canonical predecessor and rerun the dry run before apply."
  );
}

function visibleToProject(tool: ToolCatalogEntry, workspaceId: UUID, projectId: UUID): boolean {
  return tool.workspaceId === workspaceId && (tool.projectId === undefined || tool.projectId === projectId);
}

function sortTools(tools: ToolCatalogEntry[]): ToolCatalogEntry[] {
  const compareText = (left: string, right: string) => left < right ? -1 : left > right ? 1 : 0;
  return [...tools].sort((left, right) => compareText(left.name, right.name) || compareText(left.id, right.id));
}

export function buildCanonicalNativeToolCatalog(input: {
  workspaceId: UUID;
  projectId: UUID;
}): ToolCatalogEntry[] {
  return buildDemoTools([])
    .filter((tool) => tool.provider === "native")
    .map((seed) => canonicalTool({ ...input, seed }))
    .sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0);
}

export function planToolCatalogReconcile(input: {
  dataset: HubDataset;
  workspaceId: UUID;
  projectId: UUID;
}): ToolCatalogReconcilePlan {
  const canonical = buildCanonicalNativeToolCatalog(input);
  const duplicateSeedNames = canonical
    .filter((tool, index) => canonical.findIndex((candidate) => candidate.name === tool.name) !== index)
    .map((tool) => tool.name);
  if (duplicateSeedNames.length > 0) {
    throw new Error(`Native tool fixture contains duplicate names: ${[...new Set(duplicateSeedNames)].join(", ")}.`);
  }

  const canonicalByName = new Map(canonical.map((tool) => [tool.name, tool]));
  const liveNative = input.dataset.tools.filter((tool) =>
    tool.provider === "native" &&
    visibleToProject(tool, input.workspaceId, input.projectId)
  );
  const liveByName = new Map<string, ToolCatalogEntry[]>();
  for (const tool of liveNative) {
    const matches = liveByName.get(tool.name) ?? [];
    matches.push(tool);
    liveByName.set(tool.name, matches);
  }

  const add: ToolCatalogReconcileChange[] = [];
  const update: ToolCatalogReconcileChange[] = [];
  const unchanged: string[] = [];
  const conflicts: ToolCatalogReconcileConflict[] = [];

  for (const desired of canonical) {
    const matches = liveByName.get(desired.name) ?? [];
    if (matches.length > 1) {
      conflicts.push({ name: desired.name, liveIds: matches.map((tool) => tool.id).sort() });
      continue;
    }
    const current = matches[0];
    if (!current) {
      add.push({
        action: "add",
        name: desired.name,
        changedFields: [...toolCatalogSeedOwnedFields],
        after: desired
      });
      continue;
    }
    if (desired.name === "hub.record_memory") {
      const memoryUpgrade = planMemoryRecordSchemaUpgrade(current, desired);
      if (memoryUpgrade === "current") unchanged.push(desired.name);
      else update.push(memoryUpgrade);
      continue;
    }
    const after = desiredUpdate(current, desired);
    const changedFields = changedSeedOwnedFields(current, after);
    if (changedFields.length === 0) {
      unchanged.push(desired.name);
      continue;
    }
    update.push({
      action: "update",
      name: desired.name,
      changedFields,
      before: current,
      after
    });
  }

  const liveOnly = sortTools(liveNative.filter((tool) => !canonicalByName.has(tool.name)));
  const reviewedProjection = sortTools(liveNative).map(reviewedProjectionRow);
  const seedHash = sha256(canonical.map((tool) => ({
    id: tool.id,
    workspaceId: tool.workspaceId,
    ...seedOwnedProjection(tool)
  })));
  const projectionHash = sha256(reviewedProjection);
  const hashInput = {
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    seedHash,
    projectionHash,
    add: add.map((change) => ({ name: change.name, after: change.after })),
    update: update.map((change) => ({
      name: change.name,
      liveId: change.after.id,
      changedFields: change.changedFields,
      before: change.before ? {
        id: change.before.id,
        workspaceId: change.before.workspaceId,
        ...seedOwnedProjection(change.before)
      } : undefined,
      after: seedOwnedProjection(change.after)
    })),
    liveOnly: liveOnly.map((tool) => ({ id: tool.id, name: tool.name, scope: tool.scope, projectId: tool.projectId })),
    conflicts
  };
  const planHash = sha256(hashInput);
  // Live-only rows are outside the seed-owned managed set. They stay in the plan
  // (and its hash) for operator review, but they are not actionable reconcile
  // drift because apply deliberately preserves them.
  const hasDrift = add.length > 0 || update.length > 0 || conflicts.length > 0;

  return {
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    seedCount: canonical.length,
    seedHubToolCount: canonical.filter((tool) => tool.name.startsWith("hub.")).length,
    seedHash,
    projectionHash,
    planHash,
    reviewedProjection,
    add,
    update,
    unchanged,
    liveOnly,
    conflicts,
    hasDrift
  };
}

function changeSummary(change: ToolCatalogReconcileChange): string {
  if (change.action === "add") return `Add native tool ${change.name} from the canonical fixture catalog.`;
  return `Reconcile native tool ${change.name} fields: ${change.changedFields.join(", ")}.`;
}

function planCounts(plan: ToolCatalogReconcilePlan) {
  return {
    seed: plan.seedCount,
    add: plan.add.length,
    update: plan.update.length,
    unchanged: plan.unchanged.length,
    liveOnly: plan.liveOnly.length,
    conflicts: plan.conflicts.length
  };
}

interface ToolCatalogReconcileRecoveryChangeV1 {
  action: ToolCatalogReconcileChange["action"];
  name: string;
  changedFields: ToolCatalogSeedOwnedField[];
  resourceId: UUID;
  seedProjectionHash: string;
  versionId: UUID;
  versionNumber: number;
  parentVersionId: UUID | null;
  previousContentHash: string | null;
  versionCreatedAt: string;
}

interface ToolCatalogReconcileRecoveryV1 {
  version: 1;
  planHash: string;
  projectionHash: string;
  postPlanHash: string;
  finalReceiptId: UUID;
  artifactCreatedAt: string;
  counts: ReturnType<typeof planCounts>;
  changes: ToolCatalogReconcileRecoveryChangeV1[];
}

interface ToolCatalogReconcileRecoveryAttempt {
  receipt: ToolCallReceipt;
  recovery: ToolCatalogReconcileRecoveryV1;
}

function recordValue(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function receiptHashIsValid(receipt: ToolCallReceipt): boolean {
  const { receiptHash, ...hashable } = receipt;
  return typeof receiptHash === "string" && receiptHash === hashReceipt(hashable);
}

function receiptHasValidCompletionWindow(receipt: ToolCallReceipt): boolean {
  const startedAt = Date.parse(receipt.startedAt);
  const completedAt = Date.parse(receipt.completedAt ?? "");
  return Number.isFinite(startedAt) && Number.isFinite(completedAt) && completedAt >= startedAt;
}

function completeReceiptAtFinalization(receipt: ToolCallReceipt): ToolCallReceipt {
  const { receiptHash: _discardedHash, ...hashable } = receipt;
  const startedAt = Date.parse(receipt.startedAt);
  if (!Number.isFinite(startedAt)) throw new Error(`Receipt ${receipt.id} has an invalid startedAt timestamp.`);
  const completed = {
    ...hashable,
    completedAt: new Date(Math.max(Date.now(), startedAt)).toISOString()
  };
  return { ...completed, receiptHash: hashReceipt(completed) };
}

function normalizedToolVersionSnapshot(tool: ToolCatalogEntry): Record<string, unknown> {
  return {
    id: tool.id,
    workspaceId: tool.workspaceId,
    ...(tool.projectId ? { projectId: tool.projectId } : {}),
    scope: tool.scope,
    ...(tool.connectionId ? { connectionId: tool.connectionId } : {}),
    ...(tool.integrationConnectionId ? { integrationConnectionId: tool.integrationConnectionId } : {}),
    provider: tool.provider,
    ...(tool.providerToolSlug ? { providerToolSlug: tool.providerToolSlug } : {}),
    name: tool.name,
    namespace: tool.namespace,
    description: tool.description ?? "",
    riskLevel: tool.riskLevel,
    requiresApproval: tool.requiresApproval,
    inputSchema: tool.inputSchema ?? {},
    ...(tool.executorBackend ? { executorBackend: tool.executorBackend } : {}),
    ...(tool.allowedSurfaces?.length ? { allowedSurfaces: [...tool.allowedSurfaces] } : {}),
    status: tool.status ?? "active",
    metadata: tool.metadata ?? {}
  };
}

function datasetAfterToolCatalogChanges(
  dataset: HubDataset,
  changes: ToolCatalogReconcileChange[]
): HubDataset {
  const tools = [...dataset.tools];
  for (const change of changes) {
    const index = tools.findIndex((tool) => tool.id === change.after.id);
    if (index >= 0) tools[index] = change.after;
    else tools.push(change.after);
  }
  return { ...dataset, tools };
}

function toolCatalogReconcileAttemptId(input: {
  dataset: HubDataset;
  plan: ToolCatalogReconcilePlan;
  changes: ToolCatalogReconcileChange[];
  actorId: UUID;
}): UUID {
  const targetIds = new Set(input.changes.map((change) => change.after.id));
  const versionLineage = input.dataset.resourceVersions
    .filter((version) => version.workspaceId === input.plan.workspaceId)
    .filter((version) => version.resourceKind === "tool" && targetIds.has(version.resourceId))
    .map((version) => ({
      id: version.id,
      resourceId: version.resourceId,
      version: version.version,
      contentHash: version.contentHash,
      parentVersionId: version.parentVersionId ?? null
    }))
    .sort((left, right) =>
      left.resourceId.localeCompare(right.resourceId) || left.version - right.version || left.id.localeCompare(right.id)
    );
  return deterministicUuid(`tool-catalog-reconcile:attempt:${sha256({
    workspaceId: input.plan.workspaceId,
    projectId: input.plan.projectId,
    actorId: input.actorId,
    planHash: input.plan.planHash,
    versionLineage
  })}`);
}

function buildToolCatalogReconcileRecovery(input: {
  dataset: HubDataset;
  plan: ToolCatalogReconcilePlan;
  changes: ToolCatalogReconcileChange[];
  actorId: UUID;
  attemptReceiptId: UUID;
  artifactCreatedAt: string;
}): ToolCatalogReconcileRecoveryV1 {
  const postPlan = planToolCatalogReconcile({
    workspaceId: input.plan.workspaceId,
    projectId: input.plan.projectId,
    dataset: datasetAfterToolCatalogChanges(input.dataset, input.changes)
  });
  if (postPlan.hasDrift || postPlan.conflicts.length > 0) {
    throw new Error("Tool catalog reconcile could not derive a converged post-commit plan.");
  }
  const changes = input.changes.map((change) => {
    const built = createResourceVersion({
      dataset: input.dataset,
      workspaceId: input.plan.workspaceId,
      projectId: change.after.projectId,
      actorId: input.actorId,
      resourceKind: "tool",
      resourceId: change.after.id,
      resourceName: change.name,
      operation: change.action === "add" ? "create" : "update",
      snapshot: normalizedToolVersionSnapshot(change.after),
      changeSummary: changeSummary(change),
      sourceReceiptIds: [input.attemptReceiptId]
    });
    return {
      action: change.action,
      name: change.name,
      changedFields: [...change.changedFields],
      resourceId: change.after.id,
      seedProjectionHash: sha256(reviewedProjectionRow(change.after)),
      versionId: deterministicUuid(
        `tool-catalog-reconcile:${input.attemptReceiptId}:version:${change.after.id}`
      ),
      versionNumber: built.version.version,
      parentVersionId: built.version.parentVersionId ?? null,
      previousContentHash: built.version.previousContentHash ?? null,
      versionCreatedAt: input.artifactCreatedAt
    } satisfies ToolCatalogReconcileRecoveryChangeV1;
  });
  return {
    version: 1,
    planHash: input.plan.planHash,
    projectionHash: input.plan.projectionHash,
    postPlanHash: postPlan.planHash,
    finalReceiptId: deterministicUuid(`tool-catalog-reconcile:${input.attemptReceiptId}:final`),
    artifactCreatedAt: input.artifactCreatedAt,
    counts: planCounts(input.plan),
    changes
  };
}

function parseToolCatalogReconcileRecovery(
  receipt: ToolCallReceipt
): ToolCatalogReconcileRecoveryV1 | undefined {
  const raw = recordValue(receipt.metadata?.reconcileRecovery);
  if (!raw) return undefined;
  const counts = recordValue(raw.counts);
  const changes = Array.isArray(raw.changes) ? raw.changes : undefined;
  const finalReceiptId = typeof raw.finalReceiptId === "string" ? raw.finalReceiptId : undefined;
  const countKeys = ["seed", "add", "update", "unchanged", "liveOnly", "conflicts"] as const;
  if (
    raw.version !== 1 || typeof raw.planHash !== "string" || typeof raw.projectionHash !== "string" ||
    typeof raw.postPlanHash !== "string" || !finalReceiptId || !isUuid(finalReceiptId) || !isUuid(receipt.id) ||
    finalReceiptId !== deterministicUuid(`tool-catalog-reconcile:${receipt.id}:final`) ||
    typeof raw.artifactCreatedAt !== "string" || !Number.isFinite(Date.parse(raw.artifactCreatedAt)) ||
    !counts || !changes ||
    countKeys.some((key) => !Number.isSafeInteger(counts[key]) || (counts[key] as number) < 0) ||
    raw.planHash !== receipt.metadata?.planHash || raw.projectionHash !== receipt.metadata?.projectionHash ||
    raw.postPlanHash !== receipt.metadata?.postPlanHash || receipt.metadata?.recoveryVersion !== 1 ||
    receipt.idempotencyKey !== `tool-catalog-reconcile:${receipt.id}:attempt` ||
    sha256(counts) !== sha256(receipt.metadata?.counts) || !receiptHashIsValid(receipt)
  ) {
    throw new Error(`Tool catalog reconcile attempt receipt ${receipt.id} has invalid recovery metadata.`);
  }
  const parsedChanges: ToolCatalogReconcileRecoveryChangeV1[] = changes.map((value) => {
    const change = recordValue(value);
    const changedFields = Array.isArray(change?.changedFields) ? change.changedFields : undefined;
    const resourceId = typeof change?.resourceId === "string" ? change.resourceId : undefined;
    const versionId = typeof change?.versionId === "string" ? change.versionId : undefined;
    if (
      !change || (change.action !== "add" && change.action !== "update") ||
      typeof change.name !== "string" || !resourceId || typeof change.seedProjectionHash !== "string" ||
      !versionId || !isUuid(versionId) ||
      versionId !== deterministicUuid(`tool-catalog-reconcile:${receipt.id}:version:${resourceId}`) ||
      !Number.isSafeInteger(change.versionNumber) || (change.versionNumber as number) < 1 ||
      (change.parentVersionId !== null && typeof change.parentVersionId !== "string") ||
      (change.previousContentHash !== null && typeof change.previousContentHash !== "string") ||
      typeof change.versionCreatedAt !== "string" || !Number.isFinite(Date.parse(change.versionCreatedAt)) ||
      change.versionCreatedAt !== raw.artifactCreatedAt ||
      !changedFields || changedFields.some((field) =>
        typeof field !== "string" || !toolCatalogSeedOwnedFields.includes(field as ToolCatalogSeedOwnedField)
      )
    ) {
      throw new Error(`Tool catalog reconcile attempt receipt ${receipt.id} has invalid recovery changes.`);
    }
    return {
      action: change.action,
      name: change.name,
      changedFields: changedFields as ToolCatalogSeedOwnedField[],
      resourceId,
      seedProjectionHash: change.seedProjectionHash,
      versionId,
      versionNumber: change.versionNumber as number,
      parentVersionId: change.parentVersionId as UUID | null,
      previousContentHash: change.previousContentHash as string | null,
      versionCreatedAt: change.versionCreatedAt
    };
  });
  if (
    new Set(parsedChanges.map((change) => change.name)).size !== parsedChanges.length ||
    new Set(parsedChanges.map((change) => change.resourceId)).size !== parsedChanges.length ||
    new Set(parsedChanges.map((change) => change.versionId)).size !== parsedChanges.length ||
    parsedChanges.filter((change) => change.action === "add").length !== counts.add ||
    parsedChanges.filter((change) => change.action === "update").length !== counts.update
  ) {
    throw new Error(`Tool catalog reconcile attempt receipt ${receipt.id} has ambiguous recovery changes.`);
  }
  return {
    version: 1,
    planHash: raw.planHash,
    projectionHash: raw.projectionHash,
    postPlanHash: raw.postPlanHash,
    finalReceiptId,
    artifactCreatedAt: raw.artifactCreatedAt,
    counts: counts as unknown as ReturnType<typeof planCounts>,
    changes: parsedChanges
  };
}

function authoritativeToolCatalogReconcileAttempt(input: {
  store: ToolCatalogReconcileStore;
  applyInput: ApplyToolCatalogReconcileInput;
  attemptReceiptId: UUID;
}): ToolCatalogReconcileRecoveryAttempt {
  const matches = input.store.snapshot().receipts.filter((receipt) => receipt.id === input.attemptReceiptId);
  if (matches.length !== 1) {
    throw new Error(
      `Tool catalog reconcile attempt ${input.attemptReceiptId} has ${matches.length} authoritative receipts.`
    );
  }
  const receipt = matches[0]!;
  if (
    receipt.workspaceId !== input.applyInput.workspaceId || receipt.projectId !== input.applyInput.projectId ||
    receipt.actorId !== input.applyInput.actorId || receipt.toolName !== TOOL_CATALOG_RECONCILE_RECEIPT_NAME ||
    receipt.status !== "planned" || receipt.metadata?.operation !== "tool_catalog_reconcile" ||
    receipt.metadata.phase !== "attempt"
  ) {
    throw new Error(`Tool catalog reconcile attempt ${input.attemptReceiptId} has invalid receipt identity.`);
  }
  const recovery = parseToolCatalogReconcileRecovery(receipt);
  if (!recovery) {
    throw new Error(`Tool catalog reconcile attempt ${input.attemptReceiptId} has no recovery metadata.`);
  }
  return { receipt, recovery };
}

function assertRecoveryAttemptUnchanged(
  expected: ToolCatalogReconcileRecoveryAttempt,
  actual: ToolCatalogReconcileRecoveryAttempt
): void {
  if (expected.receipt.id !== actual.receipt.id || stableJson(expected.recovery) !== stableJson(actual.recovery)) {
    throw new Error(`Tool catalog reconcile attempt ${expected.receipt.id} changed after its durable barrier.`);
  }
}

function completedRecoveryReceiptIsValid(
  receipt: ToolCallReceipt,
  attempt: ToolCatalogReconcileRecoveryAttempt,
  input: ApplyToolCatalogReconcileInput
): boolean {
  const versionIds = attempt.recovery.changes.map((change) => change.versionId);
  return receipt.id === attempt.recovery.finalReceiptId && isUuid(receipt.id) &&
    receipt.workspaceId === input.workspaceId && receipt.projectId === input.projectId &&
    receipt.actorId === input.actorId && receipt.toolName === TOOL_CATALOG_RECONCILE_RECEIPT_NAME &&
    receipt.status === "executed" && receipt.metadata?.operation === "tool_catalog_reconcile" &&
    receipt.metadata.phase === "final" && receipt.metadata.planHash === attempt.recovery.planHash &&
    receipt.metadata.recoveryVersion === attempt.recovery.version &&
    receipt.metadata.projectionHash === attempt.recovery.projectionHash &&
    receipt.metadata.postPlanHash === attempt.recovery.postPlanHash &&
    receipt.metadata.attemptReceiptId === attempt.receipt.id &&
    receipt.idempotencyKey === `tool-catalog-reconcile:${attempt.receipt.id}:final` &&
    sha256(receipt.metadata.counts) === sha256(attempt.recovery.counts) &&
    sha256(receipt.metadata.versionIds) === sha256(versionIds) &&
    receiptHasValidCompletionWindow(receipt) && receiptHashIsValid(receipt) &&
    receipt.outputHash === sha256({
      planHash: attempt.recovery.planHash,
      toolIds: attempt.recovery.changes.map((change) => change.resourceId),
      versionIds
    });
}

type ToolCatalogReconcileRecoveryState = {
  status: "pending" | "completed";
  attempt: ToolCatalogReconcileRecoveryAttempt;
};

function toolCatalogReconcileRecoveryState(input: {
  dataset: HubDataset;
  applyInput: ApplyToolCatalogReconcileInput;
  currentPlan: ToolCatalogReconcilePlan;
  authoritativeFinalReceiptIds?: ReadonlySet<UUID>;
}): ToolCatalogReconcileRecoveryState | undefined {
  const candidates: ToolCatalogReconcileRecoveryState[] = [];
  for (const receipt of input.dataset.receipts) {
    if (
      receipt.workspaceId !== input.applyInput.workspaceId ||
      receipt.projectId !== input.applyInput.projectId ||
      receipt.actorId !== input.applyInput.actorId ||
      receipt.toolName !== TOOL_CATALOG_RECONCILE_RECEIPT_NAME || receipt.status !== "planned" ||
      receipt.metadata?.operation !== "tool_catalog_reconcile" || receipt.metadata.phase !== "attempt"
    ) continue;
    const raw = recordValue(receipt.metadata.reconcileRecovery);
    if (!raw || raw.version !== 1) continue;
    const relevant = raw.planHash === input.applyInput.expectedPlanHash ||
      (input.currentPlan.planHash === input.applyInput.expectedPlanHash &&
        raw.postPlanHash === input.currentPlan.planHash);
    if (!relevant) continue;
    const recovery = parseToolCatalogReconcileRecovery(receipt);
    if (!recovery) continue;
    const attempt = { receipt, recovery };
    const finalReceipts = input.dataset.receipts.filter((candidate) =>
      candidate.id === recovery.finalReceiptId
    );
    if (finalReceipts.length > 1) {
      throw new Error(`Tool catalog reconcile attempt ${receipt.id} has duplicate final receipts.`);
    }
    const finalIsAuthoritative = input.authoritativeFinalReceiptIds === undefined ||
      input.authoritativeFinalReceiptIds.has(recovery.finalReceiptId);
    if (finalReceipts[0] && finalIsAuthoritative) {
      assertCompletedToolCatalogReconcileArtifacts({
        dataset: input.dataset,
        applyInput: input.applyInput,
        attempt
      });
      candidates.push({ status: "completed", attempt });
      continue;
    }
    candidates.push({ status: "pending", attempt });
  }
  const exact = candidates.filter((candidate) =>
    candidate.attempt.recovery.planHash === input.applyInput.expectedPlanHash
  );
  if (exact.length > 1) {
    throw new Error(`Tool catalog reconcile has multiple recovery attempts for plan ${input.applyInput.expectedPlanHash}.`);
  }
  if (exact[0]) return exact[0];
  const postCommit = candidates.filter((candidate) =>
    input.currentPlan.planHash === input.applyInput.expectedPlanHash &&
    candidate.attempt.recovery.postPlanHash === input.currentPlan.planHash
  );
  if (postCommit.length > 1) {
    throw new Error(`Tool catalog reconcile has multiple recovery attempts for post-commit plan ${input.currentPlan.planHash}.`);
  }
  return postCommit[0];
}

async function hydrateToolCatalogReconcileRecoveryReceipts(input: {
  store: ToolCatalogReconcileStore;
  applyInput: ApplyToolCatalogReconcileInput;
  currentPlan: ToolCatalogReconcilePlan;
}): Promise<{ authoritativeFinalReceiptIds?: ReadonlySet<UUID> }> {
  const loadAttempts = input.store.ensureToolCatalogReconcileAttemptsLoadedByHash;
  const common = {
    workspaceId: input.applyInput.workspaceId,
    projectId: input.applyInput.projectId,
    actorId: input.applyInput.actorId,
    limit: 4
  };
  const hashQueries = [
    {
      hashField: "planHash" as const,
      hash: input.applyInput.expectedPlanHash
    },
    {
      hashField: "postPlanHash" as const,
      hash: input.currentPlan.planHash
    }
  ];
  const loaded = new Map<UUID, ToolCallReceipt>();
  if (loadAttempts) {
    // These reads also hydrate the store. Join both before reporting a failure so no
    // sibling can continue changing recovery evidence after apply has returned.
    const queryResults = await Promise.allSettled(hashQueries.map(async (hashQuery) =>
      loadAttempts.call(input.store, { ...common, ...hashQuery })
    ));
    for (const result of queryResults) {
      if (result.status === "rejected") throw result.reason;
    }
    // Query order, rather than response order, owns the deterministic receipt merge.
    for (const result of queryResults) {
      if (result.status !== "fulfilled") continue;
      for (const receipt of result.value) {
        loaded.set(receipt.id, receipt);
      }
    }
  }
  const loadFinal = input.store.ensureScopedReceiptLoadedById;
  if (!loadFinal) {
    if (loadAttempts) {
      throw new Error("Tool catalog reconcile recovery requires scoped final receipt point reads.");
    }
    return {};
  }
  for (const receipt of input.store.snapshot().receipts) {
    if (
      receipt.workspaceId !== input.applyInput.workspaceId ||
      receipt.projectId !== input.applyInput.projectId ||
      receipt.actorId !== input.applyInput.actorId ||
      receipt.toolName !== TOOL_CATALOG_RECONCILE_RECEIPT_NAME || receipt.status !== "planned" ||
      receipt.metadata?.operation !== "tool_catalog_reconcile" || receipt.metadata.phase !== "attempt" ||
      (receipt.metadata.planHash !== input.applyInput.expectedPlanHash &&
        receipt.metadata.postPlanHash !== input.currentPlan.planHash)
    ) continue;
    loaded.set(receipt.id, receipt);
  }
  const authoritativeFinalReceiptIds = new Set<UUID>();
  for (const receipt of loaded.values()) {
    const recovery = parseToolCatalogReconcileRecovery(receipt);
    if (!recovery) {
      throw new Error(`Tool catalog reconcile attempt ${receipt.id} has no recovery metadata.`);
    }
    const finalReceipt = await loadFinal.call(input.store, {
      workspaceId: input.applyInput.workspaceId,
      projectId: input.applyInput.projectId,
      actorId: input.applyInput.actorId,
      receiptId: recovery.finalReceiptId
    });
    if (!finalReceipt) continue;
    if (
      finalReceipt.id !== recovery.finalReceiptId ||
      finalReceipt.workspaceId !== input.applyInput.workspaceId ||
      finalReceipt.projectId !== input.applyInput.projectId ||
      finalReceipt.actorId !== input.applyInput.actorId
    ) {
      throw new Error(`Tool catalog reconcile attempt ${receipt.id} loaded invalid final receipt evidence.`);
    }
    authoritativeFinalReceiptIds.add(recovery.finalReceiptId);
  }
  return { authoritativeFinalReceiptIds };
}

function committedChanges(
  changes: ToolCatalogReconcileChange[],
  tools: ToolCatalogEntry[]
): ToolCatalogReconcileChange[] {
  if (tools.length !== changes.length) {
    throw new Error(
      `Tool catalog reconcile atomic primitive returned ${tools.length} rows for ${changes.length} changes.`
    );
  }
  const byId = new Map(tools.map((tool) => [tool.id, tool]));
  if (byId.size !== tools.length) {
    throw new Error("Tool catalog reconcile atomic primitive returned duplicate tool rows.");
  }
  return changes.map((change) => {
    const committed = byId.get(change.after.id);
    if (!committed || committed.name !== change.name || committed.workspaceId !== change.after.workspaceId) {
      throw new Error(`Tool catalog reconcile atomic primitive returned no matching row for ${change.name}.`);
    }
    const mismatchedFields = changedSeedOwnedFields(committed, change.after);
    if (mismatchedFields.length > 0) {
      throw new Error(
        `Tool catalog reconcile atomic primitive returned mismatched seed-owned fields for ${change.name}: ${mismatchedFields.join(", ")}.`
      );
    }
    return { ...change, after: committed };
  });
}

function assertRecoveryMatchesReviewedPlan(input: {
  dataset: HubDataset;
  plan: ToolCatalogReconcilePlan;
  changes: ToolCatalogReconcileChange[];
  actorId: UUID;
  attempt: ToolCatalogReconcileRecoveryAttempt;
}): void {
  const rebuilt = buildToolCatalogReconcileRecovery({
    dataset: input.dataset,
    plan: input.plan,
    changes: input.changes,
    actorId: input.actorId,
    attemptReceiptId: input.attempt.receipt.id,
    artifactCreatedAt: input.attempt.recovery.artifactCreatedAt
  });
  if (stableJson(rebuilt) !== stableJson(input.attempt.recovery)) {
    throw new Error(
      `Tool catalog reconcile attempt ${input.attempt.receipt.id} no longer matches its reviewed plan or version lineage.`
    );
  }
}

function committedChangesFromRecovery(input: {
  dataset: HubDataset;
  workspaceId: UUID;
  projectId: UUID;
  attempt: ToolCatalogReconcileRecoveryAttempt;
}): ToolCatalogReconcileChange[] {
  return input.attempt.recovery.changes.map((recoveryChange) => {
    const matches = input.dataset.tools.filter((tool) =>
      tool.id === recoveryChange.resourceId && tool.workspaceId === input.workspaceId &&
      visibleToProject(tool, input.workspaceId, input.projectId)
    );
    const committed = matches[0];
    if (
      matches.length !== 1 || !committed || committed.name !== recoveryChange.name ||
      sha256(reviewedProjectionRow(committed)) !== recoveryChange.seedProjectionHash
    ) {
      throw new Error(
        `Tool catalog reconcile committed state changed before audit recovery for ${recoveryChange.name}.`
      );
    }
    return {
      action: recoveryChange.action,
      name: recoveryChange.name,
      changedFields: [...recoveryChange.changedFields],
      after: committed
    };
  });
}

function assertAppliedChangesMatchRecovery(
  applied: ToolCatalogReconcileChange[],
  attempt: ToolCatalogReconcileRecoveryAttempt
): void {
  if (applied.length !== attempt.recovery.changes.length) {
    throw new Error(`Tool catalog reconcile attempt ${attempt.receipt.id} committed an unexpected change count.`);
  }
  for (let index = 0; index < applied.length; index += 1) {
    const change = applied[index];
    const expected = attempt.recovery.changes[index];
    if (
      !change || !expected || change.action !== expected.action || change.name !== expected.name ||
      change.after.id !== expected.resourceId ||
      stableJson(change.changedFields) !== stableJson(expected.changedFields) ||
      sha256(reviewedProjectionRow(change.after)) !== expected.seedProjectionHash
    ) {
      throw new Error(`Tool catalog reconcile attempt ${attempt.receipt.id} committed changes outside its recovery manifest.`);
    }
  }
}

interface RecoveryResourceVersionInput {
  applyInput: ApplyToolCatalogReconcileInput;
  attempt: ToolCatalogReconcileRecoveryAttempt;
  recoveryChange: ToolCatalogReconcileRecoveryChangeV1;
  change: ToolCatalogReconcileChange;
}

function expectedRecoveryResourceVersion(input: RecoveryResourceVersionInput): ResourceVersionRecord {
  const snapshot = normalizedToolVersionSnapshot(input.change.after);
  const contentHash = sha256({
    resourceKind: "tool",
    resourceId: input.change.after.id,
    resourceName: input.change.name,
    snapshot
  });
  return {
    id: input.recoveryChange.versionId,
    workspaceId: input.applyInput.workspaceId,
    ...(input.change.after.projectId
      ? { scope: "project" as const, projectId: input.change.after.projectId }
      : { scope: "global" as const }),
    resourceKind: "tool",
    resourceId: input.change.after.id,
    resourceName: input.change.name,
    version: input.recoveryChange.versionNumber,
    operation: input.change.action === "add" ? "create" : "update",
    status: "active",
    actorId: input.applyInput.actorId,
    parentVersionId: input.recoveryChange.parentVersionId ?? undefined,
    sourceReceiptIds: [input.attempt.receipt.id],
    contentHash,
    previousContentHash: input.recoveryChange.previousContentHash ?? undefined,
    snapshot,
    changeSummary: changeSummary(input.change),
    createdAt: input.recoveryChange.versionCreatedAt
  };
}

function existingRecoveryResourceVersion(
  dataset: HubDataset,
  expected: ResourceVersionRecord,
  options: { required: boolean }
): ResourceVersionRecord | undefined {
  const existing = dataset.resourceVersions.filter((version) => version.id === expected.id);
  if (existing.length > 1) {
    throw new Error(`Tool catalog reconcile version ${expected.id} is duplicated.`);
  }
  if (!existing[0]) {
    if (options.required) throw new Error(`Tool catalog reconcile version ${expected.id} is missing.`);
    return undefined;
  }
  if (stableJson(existing[0]) !== stableJson(expected)) {
    throw new Error(`Tool catalog reconcile version ${expected.id} conflicts with recovery evidence.`);
  }
  return existing[0];
}

function appendRecoveryResourceVersion(input: RecoveryResourceVersionInput & {
  store: ToolCatalogReconcileStore;
}): ResourceVersionRecord {
  const expected = expectedRecoveryResourceVersion(input);
  const existing = existingRecoveryResourceVersion(input.store.snapshot(), expected, { required: false });
  if (existing) return existing;
  const snapshot = normalizedToolVersionSnapshot(input.change.after);
  const built = createResourceVersion({
    dataset: input.store.snapshot(),
    workspaceId: input.applyInput.workspaceId,
    projectId: input.change.after.projectId,
    actorId: input.applyInput.actorId,
    resourceKind: "tool",
    resourceId: input.change.after.id,
    resourceName: input.change.name,
    operation: input.change.action === "add" ? "create" : "update",
    snapshot,
    changeSummary: changeSummary(input.change),
    sourceReceiptIds: [input.attempt.receipt.id]
  });
  if (
    built.version.version !== input.recoveryChange.versionNumber ||
    (built.version.parentVersionId ?? null) !== input.recoveryChange.parentVersionId ||
    (built.version.previousContentHash ?? null) !== input.recoveryChange.previousContentHash
  ) {
    throw new Error(`Tool catalog reconcile version lineage changed before recovery for ${input.change.name}.`);
  }
  return input.store.appendResourceVersion(expected);
}

function authoritativeRecoveryResourceVersion(input: RecoveryResourceVersionInput & {
  dataset: HubDataset;
}): ResourceVersionRecord {
  const expected = expectedRecoveryResourceVersion(input);
  return existingRecoveryResourceVersion(input.dataset, expected, { required: true })!;
}

function assertCompletedToolCatalogReconcileArtifacts(input: {
  dataset: HubDataset;
  applyInput: ApplyToolCatalogReconcileInput;
  attempt: ToolCatalogReconcileRecoveryAttempt;
}): {
  applied: ToolCatalogReconcileChange[];
  versions: ResourceVersionRecord[];
  receipt: ToolCallReceipt;
} {
  const applied = committedChangesFromRecovery({
    dataset: input.dataset,
    workspaceId: input.applyInput.workspaceId,
    projectId: input.applyInput.projectId,
    attempt: input.attempt
  });
  assertAppliedChangesMatchRecovery(applied, input.attempt);
  const versions = applied.map((change, index) => authoritativeRecoveryResourceVersion({
    dataset: input.dataset,
    applyInput: input.applyInput,
    attempt: input.attempt,
    recoveryChange: input.attempt.recovery.changes[index]!,
    change
  }));
  const finalReceipts = input.dataset.receipts.filter((receipt) =>
    receipt.id === input.attempt.recovery.finalReceiptId
  );
  if (finalReceipts.length !== 1) {
    throw new Error(
      `Tool catalog reconcile attempt ${input.attempt.receipt.id} has ${finalReceipts.length} final receipts.`
    );
  }
  const receipt = finalReceipts[0]!;
  if (!completedRecoveryReceiptIsValid(receipt, input.attempt, input.applyInput)) {
    throw new Error(`Tool catalog reconcile attempt ${input.attempt.receipt.id} has invalid final receipt evidence.`);
  }
  return { applied, versions, receipt };
}

async function finalizeToolCatalogReconcileAudit(input: {
  store: ToolCatalogReconcileStore;
  applyInput: ApplyToolCatalogReconcileInput;
  resultPlan: ToolCatalogReconcilePlan;
  attempt: ToolCatalogReconcileRecoveryAttempt;
  applied: ToolCatalogReconcileChange[];
}): Promise<ApplyToolCatalogReconcileResult> {
  let authoritativeAttempt = authoritativeToolCatalogReconcileAttempt({
    store: input.store,
    applyInput: input.applyInput,
    attemptReceiptId: input.attempt.receipt.id
  });
  assertRecoveryAttemptUnchanged(input.attempt, authoritativeAttempt);
  assertAppliedChangesMatchRecovery(input.applied, authoritativeAttempt);
  input.applied.forEach((change, index) => appendRecoveryResourceVersion({
    store: input.store,
    applyInput: input.applyInput,
    attempt: authoritativeAttempt,
    recoveryChange: authoritativeAttempt.recovery.changes[index]!,
    change
  }));

  await input.store.flush?.();

  const afterVersionFlushAttempt = authoritativeToolCatalogReconcileAttempt({
    store: input.store,
    applyInput: input.applyInput,
    attemptReceiptId: authoritativeAttempt.receipt.id
  });
  assertRecoveryAttemptUnchanged(authoritativeAttempt, afterVersionFlushAttempt);
  authoritativeAttempt = afterVersionFlushAttempt;
  const versions = input.applied.map((change, index) => authoritativeRecoveryResourceVersion({
    dataset: input.store.snapshot(),
    applyInput: input.applyInput,
    attempt: authoritativeAttempt,
    recoveryChange: authoritativeAttempt.recovery.changes[index]!,
    change
  }));
  const versionIds = versions.map((version) => version.id);
  const outputHash = sha256({
    planHash: authoritativeAttempt.recovery.planHash,
    toolIds: input.applied.map((change) => change.after.id),
    versionIds
  });
  const receipt = input.store.appendReceipt(completeReceiptAtFinalization(createReceipt({
    id: authoritativeAttempt.recovery.finalReceiptId,
    workspaceId: input.applyInput.workspaceId,
    projectId: input.applyInput.projectId,
    actorId: input.applyInput.actorId,
    toolName: TOOL_CATALOG_RECONCILE_RECEIPT_NAME,
    riskLevel: "write",
    status: "executed",
    idempotencyKey: `tool-catalog-reconcile:${authoritativeAttempt.receipt.id}:final`,
    outputHash,
    input: {
      planHash: authoritativeAttempt.recovery.planHash,
      attemptReceiptId: authoritativeAttempt.receipt.id
    },
    metadata: {
      operation: "tool_catalog_reconcile",
      phase: "final",
      recoveryVersion: authoritativeAttempt.recovery.version,
      planHash: authoritativeAttempt.recovery.planHash,
      projectionHash: authoritativeAttempt.recovery.projectionHash,
      postPlanHash: authoritativeAttempt.recovery.postPlanHash,
      attemptReceiptId: authoritativeAttempt.receipt.id,
      counts: authoritativeAttempt.recovery.counts,
      versionIds
    }
  })));
  if (!completedRecoveryReceiptIsValid(receipt, authoritativeAttempt, input.applyInput)) {
    throw new Error(
      `Tool catalog reconcile attempt ${authoritativeAttempt.receipt.id} produced invalid final receipt evidence.`
    );
  }

  await input.store.flush?.();

  const finalAttempt = authoritativeToolCatalogReconcileAttempt({
    store: input.store,
    applyInput: input.applyInput,
    attemptReceiptId: authoritativeAttempt.receipt.id
  });
  assertRecoveryAttemptUnchanged(authoritativeAttempt, finalAttempt);
  const completed = assertCompletedToolCatalogReconcileArtifacts({
    dataset: input.store.snapshot(),
    applyInput: input.applyInput,
    attempt: finalAttempt
  });
  return {
    status: "executed",
    plan: input.resultPlan,
    applied: completed.applied,
    versions: completed.versions,
    attemptReceipt: finalAttempt.receipt,
    receipt: completed.receipt
  };
}

export async function applyToolCatalogReconcile(
  store: ToolCatalogReconcileStore,
  input: ApplyToolCatalogReconcileInput
): Promise<ApplyToolCatalogReconcileResult> {
  const currentPlan = planToolCatalogReconcile({ ...input, dataset: store.snapshot() });
  if (input.plan && (input.plan.workspaceId !== input.workspaceId || input.plan.projectId !== input.projectId)) {
    throw new Error("Tool catalog reconcile plan scope does not match the requested apply scope.");
  }
  const hydration = await hydrateToolCatalogReconcileRecoveryReceipts({ store, applyInput: input, currentPlan });
  const recoveryState = toolCatalogReconcileRecoveryState({
    dataset: store.snapshot(),
    applyInput: input,
    currentPlan,
    authoritativeFinalReceiptIds: hydration.authoritativeFinalReceiptIds
  });
  if (input.plan && input.plan.planHash !== input.expectedPlanHash && !recoveryState) {
    throw new Error(
      `Tool catalog reconcile plan hash changed: expected ${input.expectedPlanHash}, reviewed ${input.plan.planHash}. Run a new dry run before apply.`
    );
  }
  let plan = currentPlan;
  let plannedChanges = [...plan.add, ...plan.update];
  let attempt: ToolCatalogReconcileRecoveryAttempt;

  if (recoveryState?.status === "completed") {
    const completed = recoveryState.attempt;
    if (currentPlan.planHash !== completed.recovery.postPlanHash) {
      throw new Error(
        `Tool catalog reconcile state changed after completed attempt ${completed.receipt.id}: expected post-commit ${completed.recovery.postPlanHash}, current ${currentPlan.planHash}.`
      );
    }
    if (
      input.plan && input.plan.planHash !== currentPlan.planHash &&
      input.plan.planHash !== completed.recovery.planHash
    ) {
      throw new Error(
        `Tool catalog reconcile plan hash changed: reviewed ${input.plan.planHash}, current ${currentPlan.planHash}. Run a new dry run before apply.`
      );
    }
    return { status: "noop", plan: currentPlan, applied: [], versions: [] };
  }

  const pending = recoveryState?.attempt;
  if (pending) {
    if (currentPlan.planHash === pending.recovery.postPlanHash) {
      const applied = committedChangesFromRecovery({
        dataset: store.snapshot(),
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        attempt: pending
      });
      return await finalizeToolCatalogReconcileAudit({
        store,
        applyInput: input,
        resultPlan: input.plan ?? currentPlan,
        attempt: pending,
        applied
      });
    }
    if (currentPlan.planHash !== pending.recovery.planHash) {
      throw new Error(
        `Tool catalog reconcile state changed after attempt ${pending.receipt.id}: expected pre-commit ${pending.recovery.planHash} or post-commit ${pending.recovery.postPlanHash}, current ${currentPlan.planHash}.`
      );
    }
    plan = currentPlan;
    plannedChanges = [...plan.add, ...plan.update];
    assertRecoveryMatchesReviewedPlan({
      dataset: store.snapshot(),
      plan,
      changes: plannedChanges,
      actorId: input.actorId,
      attempt: pending
    });
    const resumedReceipt = store.appendReceipt(pending.receipt);
    if (resumedReceipt.id !== pending.receipt.id || resumedReceipt.idempotencyKey !== pending.receipt.idempotencyKey) {
      throw new Error(`Tool catalog reconcile attempt ${pending.receipt.id} could not re-establish its durable barrier.`);
    }
    await store.flush?.();
    attempt = authoritativeToolCatalogReconcileAttempt({
      store,
      applyInput: input,
      attemptReceiptId: pending.receipt.id
    });
    assertRecoveryMatchesReviewedPlan({
      dataset: store.snapshot(),
      plan,
      changes: plannedChanges,
      actorId: input.actorId,
      attempt
    });
  } else {
    if (input.plan && input.plan.planHash !== currentPlan.planHash) {
      throw new Error(
        `Tool catalog reconcile plan hash changed: reviewed ${input.plan.planHash}, current ${currentPlan.planHash}. Run a new dry run before apply.`
      );
    }
    if (input.expectedPlanHash !== currentPlan.planHash) {
      throw new Error(
        `Tool catalog reconcile plan hash changed: expected ${input.expectedPlanHash}, current ${currentPlan.planHash}. Run a new dry run before apply.`
      );
    }
    if (currentPlan.conflicts.length > 0) {
      throw new Error(
        `Tool catalog reconcile has duplicate live matches: ${currentPlan.conflicts.map((conflict) => conflict.name).join(", ")}. No changes were applied.`
      );
    }
    if (plannedChanges.length === 0) {
      return { status: "noop", plan: currentPlan, applied: [], versions: [] };
    }

    const attemptReceiptId = toolCatalogReconcileAttemptId({
      dataset: store.snapshot(),
      plan: currentPlan,
      changes: plannedChanges,
      actorId: input.actorId
    });
    const artifactCreatedAt = new Date().toISOString();
    const recovery = buildToolCatalogReconcileRecovery({
      dataset: store.snapshot(),
      plan: currentPlan,
      changes: plannedChanges,
      actorId: input.actorId,
      attemptReceiptId,
      artifactCreatedAt
    });
    const attemptReceipt = store.appendReceipt(createReceipt({
      id: attemptReceiptId,
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId,
      toolName: TOOL_CATALOG_RECONCILE_RECEIPT_NAME,
      riskLevel: "write",
      status: "planned",
      idempotencyKey: `tool-catalog-reconcile:${attemptReceiptId}:attempt`,
      input: {
        planHash: currentPlan.planHash,
        seedHash: currentPlan.seedHash,
        projectionHash: currentPlan.projectionHash,
        counts: recovery.counts,
        changedNames: plannedChanges.map((change) => change.name),
        liveOnlyNames: currentPlan.liveOnly.map((tool) => tool.name)
      },
      metadata: {
        operation: "tool_catalog_reconcile",
        phase: "attempt",
        recoveryVersion: recovery.version,
        planHash: currentPlan.planHash,
        projectionHash: currentPlan.projectionHash,
        postPlanHash: recovery.postPlanHash,
        counts: recovery.counts,
        reconcileRecovery: recovery
      }
    }));
    const persistedRecovery = parseToolCatalogReconcileRecovery(attemptReceipt);
    if (!persistedRecovery || stableJson(persistedRecovery) !== stableJson(recovery)) {
      throw new Error(`Tool catalog reconcile attempt ${attemptReceipt.id} could not preserve its recovery metadata.`);
    }
    await store.flush?.();
    attempt = authoritativeToolCatalogReconcileAttempt({
      store,
      applyInput: input,
      attemptReceiptId
    });
    assertRecoveryMatchesReviewedPlan({
      dataset: store.snapshot(),
      plan: currentPlan,
      changes: plannedChanges,
      actorId: input.actorId,
      attempt
    });
  }

  let applied: ToolCatalogReconcileChange[];
  if (store.compareAndApplyToolCatalogReconcile) {
    let committed: ToolCatalogEntry[];
    try {
      committed = await store.compareAndApplyToolCatalogReconcile({
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        expectedPlanHash: plan.planHash,
        expectedProjection: plan.reviewedProjection,
        changes: plannedChanges
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Tool catalog reconcile atomic primitive failed closed: ${message}`, { cause: error });
    }
    applied = committedChanges(plannedChanges, committed);
  } else {
    // Generic/in-memory stores are single-writer within this synchronous append
    // section. Replan after the awaited attempt-receipt barrier so a mutation
    // delivered by that flush either invalidates the reviewed projection or is
    // merged into the fresh `after` rows when it touches extension-owned fields.
    const postAttemptPlan = planToolCatalogReconcile({ ...input, dataset: store.snapshot() });
    if (postAttemptPlan.planHash !== plan.planHash) {
      throw new Error(
        `Tool catalog reconcile plan hash changed after attempt receipt flush: reviewed ${plan.planHash}, current ${postAttemptPlan.planHash}. Run a new dry run before apply.`
      );
    }
    applied = [...postAttemptPlan.add, ...postAttemptPlan.update];
    assertAppliedChangesMatchRecovery(applied, attempt);
    for (const change of applied) store.appendTool(change.after);
    await store.flush?.();
  }

  const postCommitPlan = planToolCatalogReconcile({ ...input, dataset: store.snapshot() });
  if (postCommitPlan.planHash !== attempt.recovery.postPlanHash) {
    throw new Error(
      `Tool catalog reconcile state changed after catalog commit: expected ${attempt.recovery.postPlanHash}, current ${postCommitPlan.planHash}.`
    );
  }
  return await finalizeToolCatalogReconcileAudit({
    store,
    applyInput: input,
    resultPlan: input.plan ?? plan,
    attempt,
    applied
  });
}
