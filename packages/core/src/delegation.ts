import { randomUUID } from "node:crypto";
import { buildSafeEnvelope } from "./war-room.js";
import { createReceipt, sha256, stableJson } from "./receipt.js";
import { assertFleetBatchLaneClaims, assertFleetLaneClaims, resolveFleetLanePolicy } from "./fleet-lanes.js";
import { listRecipes } from "./recipes.js";
import { knobNumber } from "./tuning/index.js";
import { executionReadDegradedFacet } from "./store/hydration.js";
import { StoreTemporarilyUnavailableError } from "./store/transient-retry.js";
import { notImplementedBackends } from "./tool-router/backends.js";
import { riskRank } from "./policy.js";
import { validateTaskDependencyGraph } from "./task-dependencies.js";
import { resolveActorAccess } from "./access.js";
import { isSkillLoadableByActor } from "./skills.js";
import { inspectCompactionArtifactContinuation } from "./compaction-artifacts.js";
import {
  assertFanoutAcceptsChildren,
  createWorkflowTaskOnStore,
  delegatedTargetRiskLevel,
  evaluateFanoutJoinForGroupOnStore,
  hasCompleteFanoutInventory,
  isTerminalWorkflowTaskStatus,
  readWorkflowTaskFromDataset,
  repairWorkflowTaskCreationReceipt,
  validateBatchJoinPolicy,
  type CreateWorkflowTaskResult,
  type JoinPolicy,
  type WorkflowTaskStore
} from "./workflow-runs.js";
import type { AppendRunEventInput, RunLifecycleResult, StartRunInput } from "./run-events.js";
import type {
  AgentSurface,
  DelegationRecord,
  DelegationRecordStatus,
  HubDataset,
  LoadableSource,
  LoadableSourceKind,
  ResourceScope,
  RiskLevel,
  RunEventRecord,
  ToolCallReceipt,
  ToolCatalogEntry,
  ToolExecutorBackend,
  UUID,
  WorkflowTask
} from "./types.js";
import type { AppendPersistOptions } from "./contracts/kernel-ledgers.js";

export interface DelegationStore extends WorkflowTaskStore {
  delegateTaskAtomic?(input: DelegateTaskInput, options?: DelegationEffectOptions): Promise<DelegateTaskResult>;
  appendDelegationRecord(record: DelegationRecord): DelegationRecord;
  appendWorkflowTask(task: WorkflowTask): WorkflowTask;
  startRun(input: StartRunInput): RunLifecycleResult;
}

// A batch fan-out additionally records ONE BatchDelegationStarted run event on the
// shared parent run, so the batch store must expose recordRunEvent.
export interface BatchDelegationStore extends DelegationStore {
  recordRunEvent(input: AppendRunEventInput, options?: AppendPersistOptions): RunEventRecord;
}

export interface ToolRegistrationStore {
  snapshot(): HubDataset;
  appendTool(tool: ToolCatalogEntry): ToolCatalogEntry;
  appendReceipt(receipt: ToolCallReceipt): ToolCallReceipt;
}

export interface RegisterLocalToolInput {
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  surface: AgentSurface;
  name: string;
  riskLevel: RiskLevel;
  description: string;
  requiresApproval?: boolean;
  executorBackend?: ToolExecutorBackend | "local";
  allowedSurfaces?: AgentSurface[];
  inputSchema?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
  now?: string;
}

export interface RegisterLocalToolResult {
  tool: ToolCatalogEntry;
  receipt: ToolCallReceipt;
}

export interface LoadSourcesInput {
  workspaceId: UUID;
  projectId?: UUID;
  actorId?: UUID;
  source?: string;
  kinds?: LoadableSourceKind[];
  limit?: number;
}

export interface LoadSourcesResult {
  sources: LoadableSource[];
  selected?: LoadableSource;
  continuation?: ReturnType<typeof inspectCompactionArtifactContinuation>;
}

export interface DelegateTaskInput {
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  surface: AgentSurface;
  instructions: string;
  source?: string;
  runId?: UUID;
  assignedActorId?: UUID;
  assignedSurface?: AgentSurface;
  providerAdapter?: string;
  laneRole?: string;
  fleetCategory?: string;
  targetToolName?: string;
  targetRecipeId?: UUID;
  targetWorkflowId?: UUID;
  context?: Record<string, unknown>;
  sourceReceiptIds?: UUID[];
  idempotencyKey?: string;
  requiresApproval?: boolean;
  approvalReason?: string;
  now?: string;
  metadata?: Record<string, unknown>;
  // Fleet linkage (P3.R1): populated when this task is one child of a
  // hub_delegate_batch fan-out. fanOutGroupId/parentTaskId/contextSnapshotId are stored
  // by reference on the task + delegation record (children inherit the parent's
  // already-compiled frame via contextSnapshotId — no per-child re-compile). When
  // batchReceipt is supplied it is used as the child's receipt instead of minting a
  // per-child hub_delegate_task receipt, so a batch produces exactly one batch receipt.
  fanOutGroupId?: UUID;
  parentTaskId?: UUID;
  contextSnapshotId?: UUID;
  batchReceipt?: ToolCallReceipt;
  // Delegation bridge: file-scope claim (path globs) recorded on the task and
  // delegation record so parallel agents can see each other's working set. Writable
  // fleet lanes must declare claims; batch fan-outs reject overlapping writable claims
  // unless the orchestrator marks the overlap intentional in metadata.fleetClaimPolicy.
  laneClaims?: string[];
  /** Explicit prerequisite task ids in the same run and scope. */
  dependsOn?: UUID[];
}

export interface DelegateTaskResult extends CreateWorkflowTaskResult {
  delegation: DelegationRecord;
  run: RunLifecycleResult["run"];
  delegationReceipt: ToolCallReceipt;
}

function scoped(projectId?: UUID): { scope: ResourceScope; projectId?: UUID } {
  return projectId ? { scope: "project", projectId } : { scope: "global" };
}

function inScope(resource: { workspaceId: UUID; projectId?: UUID; scope?: ResourceScope }, input: { workspaceId: UUID; projectId?: UUID }): boolean {
  if (resource.workspaceId !== input.workspaceId) return false;
  if (!input.projectId) return !resource.projectId || resource.scope === "global";
  return !resource.projectId || resource.scope === "global" || resource.projectId === input.projectId;
}

/** Most prerequisite ids one delegation may name. Stored on the task row, so it stays small. */
export const DELEGATION_DEPENDS_ON_MAX = 64;

function storedDependsOn(metadata: Record<string, unknown> | undefined): string[] {
  const value = metadata?.dependsOn;
  return Array.isArray(value) && value.every((id) => typeof id === "string" && id.trim())
    ? value as string[]
    : [];
}

/**
 * `metadata` is opaque caller data that lands on the task row beside the validated edges, so a
 * `dependsOn` key in it would be read back as edges nobody checked. Refused, not rewritten.
 */
function assertNoMetadataDependsOn(metadata: Record<string, unknown> | undefined): void {
  if (metadata && Object.prototype.hasOwnProperty.call(metadata, "dependsOn")) {
    throw new Error("Invalid delegation metadata: metadata.dependsOn is reserved; pass dependsOn so the edges are validated.");
  }
}

function validateDelegationDependencies(
  dataset: HubDataset,
  input: { workspaceId: UUID; projectId?: UUID; actorId: UUID },
  runId: UUID,
  dependsOn: unknown,
  taskId = "__new_delegation_task__"
): void {
  if (dependsOn === undefined) return;
  if (Array.isArray(dependsOn) && dependsOn.length > DELEGATION_DEPENDS_ON_MAX) {
    throw new Error(
      `Invalid delegation dependsOn: at most ${DELEGATION_DEPENDS_ON_MAX} prerequisite task ids are allowed (received ${dependsOn.length}).`
    );
  }
  // Same participant rule as the question-pack read: a caller may name a task it created or is
  // assigned to; owner and admin seats may name any task in the run. Everything else is reported
  // exactly like an id that does not exist, so the refusal is not an existence oracle.
  const access = resolveActorAccess(dataset, input.workspaceId, input.actorId);
  const seesEveryTask = access.role === "owner" || access.role === "admin";
  const tasks = dataset.workflowTasks.filter((task) => task.id !== taskId && task.runId === runId && inScope(task, input)
    && (seesEveryTask || task.actorId === input.actorId || task.assignedActorId === input.actorId));
  const known = new Set([...tasks.map((task) => task.id), taskId]);
  const issues = validateTaskDependencyGraph([
    // Stored edges are read leniently: dangling, repeated and self edges on an existing row are
    // dropped, so one damaged sibling cannot make every later delegation in the run fail.
    ...tasks.map((task) => ({
      id: task.id,
      dependsOn: [...new Set(storedDependsOn(task.metadata))].filter((id) => id !== task.id && known.has(id))
    })),
    { id: taskId, dependsOn }
  ]);
  if (issues.length) {
    const issue = issues[0]!;
    throw new Error(`Invalid delegation dependsOn: ${issue.message}`);
  }
}

export function isRawObjectJsonSchema(schema: unknown): schema is Record<string, unknown> {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) return false;
  const record = schema as Record<string, unknown>;
  if (record.type !== "object") return false;
  return record.properties === undefined || (
    typeof record.properties === "object" &&
    record.properties !== null &&
    !Array.isArray(record.properties)
  );
}

export function registerLocalToolOnStore(store: ToolRegistrationStore, input: RegisterLocalToolInput): RegisterLocalToolResult {
  const name = input.name.trim();
  if (!name) throw new Error("Tool name is required.");
  const description = input.description.trim();
  if (!description) throw new Error("Tool description is required.");
  const requestedExecutorBackend = input.executorBackend ?? "local";
  if (requestedExecutorBackend === "host-command") {
    throw new Error(
      'host_command_catalog_persistence_refused: executorBackend "host-command" is ephemeral under ADR governed-host-command.v0 section 2 and cannot be registered or persisted in the tool catalog; use hub invoke-host-command.'
    );
  }
  if (requestedExecutorBackend !== "local" && notImplementedBackends.includes(requestedExecutorBackend)) {
    throw new Error(
      `Executor backend '${requestedExecutorBackend}' is declared for historical compatibility but is not executable. ` +
      "It cannot be selected for a new tool registration."
    );
  }
  // D15 containment: every entry produced by this legacy API was provider=manual. Normalizing
  // its "local" alias to direct made a reference look executable even though no native handler
  // or provider adapter was wired. Keep the read shape and API symbol for compatibility, but
  // fail before either the tool or receipt ledger can be mutated.
  void store;
  void description;
  throw new Error(
    `Tool '${name}' cannot be registered as an executable manual tool. Manual tools are reference-only; ` +
    "connect an MCP or Composio provider, or add a native tool with a wired handler."
  );
}

function isActorOwned(input: { actorId?: UUID }, actorId?: UUID): boolean {
  return Boolean(input.actorId && actorId && input.actorId === actorId);
}

function asSource(
  kind: LoadableSourceKind,
  id: UUID,
  title: string,
  ref: string,
  summary: Record<string, unknown>,
  status?: string,
  updatedAt?: string
): LoadableSource {
  return { id, kind, title, ref, status, updatedAt, summary: buildSafeEnvelope(summary) };
}

export function loadSourcesFromDataset(dataset: HubDataset, input: LoadSourcesInput): LoadSourcesResult {
  const kinds = input.kinds ? new Set(input.kinds) : undefined;
  const include = (kind: LoadableSourceKind) => !kinds || kinds.has(kind);
  const sources: LoadableSource[] = [];

  if (include("recipe")) {
    for (const recipe of listRecipes(dataset, input)) {
      sources.push(asSource("recipe", recipe.id, recipe.title, recipe.slug, {
        slug: recipe.slug,
        status: recipe.status,
        description: recipe.description,
        purpose: recipe.purpose,
        currentVersionId: recipe.currentVersionId
      }, recipe.status, recipe.updatedAt));
    }
  }

  if (include("skill")) {
    // Same audience and pre-publication gate as listSkills/getSkill: a skill the actor cannot read
    // must not surface here with its description and trigger either.
    const readableSkill = (item: NonNullable<HubDataset["skills"]>[number]) =>
      !input.actorId || isSkillLoadableByActor({ dataset, workspaceId: input.workspaceId, projectId: input.projectId, actorId: input.actorId, skill: item });
    for (const skill of (dataset.skills ?? []).filter((item) => inScope(item, input) && readableSkill(item))) {
      sources.push(asSource("skill", skill.id, skill.name, skill.name, {
        description: skill.description,
        status: skill.status,
        triggerReason: skill.triggerReason,
        sourceReceiptIds: skill.sourceReceiptIds
      }, skill.status, skill.updatedAt));
    }
  }

  if (include("workflow-task")) {
    for (const task of (dataset.workflowTasks ?? []).filter((item) => inScope(item, input))) {
      sources.push(asSource("workflow-task", task.id, task.title, task.id, {
        kind: task.kind,
        status: task.status,
        runId: task.runId,
        scheduleId: task.scheduleId,
        safeResult: task.safeResult,
        sourceReceiptIds: task.sourceReceiptIds
      }, task.status, task.updatedAt));
    }
  }

  if (include("workflow-schedule")) {
    for (const schedule of (dataset.workflowSchedules ?? []).filter((item) => inScope(item, input))) {
      sources.push(asSource("workflow-schedule", schedule.id, schedule.name, schedule.id, {
        status: schedule.status,
        targetKind: schedule.targetKind,
        targetRecipeId: schedule.targetRecipeId,
        targetRecipeSlug: schedule.targetRecipeSlug,
        nextRunAt: schedule.nextRunAt,
        lastRunId: schedule.lastRunId,
        lastTaskId: schedule.lastTaskId
      }, schedule.status, schedule.updatedAt));
    }
  }

  if (include("run")) {
    for (const run of (dataset.runs ?? []).filter((item) => inScope(item, input))) {
      sources.push(asSource("run", run.id, run.title ?? run.id, run.id, {
        status: run.status,
        surface: run.surface,
        task: run.task,
        lastSequence: run.lastSequence,
        safeSummary: run.safeSummary
      }, run.status, run.updatedAt));
    }
  }

  if (include("diagnostics")) {
    for (const receipt of (dataset.receipts ?? []).filter((item) => item.workspaceId === input.workspaceId && (!item.projectId || item.projectId === input.projectId) && item.toolName === "hub_generate_diagnostics_bundle")) {
      sources.push(asSource("diagnostics", receipt.id, "Diagnostics bundle", receipt.id, {
        status: receipt.status,
        receiptHash: receipt.receiptHash,
        metadata: receipt.metadata
      }, receipt.status, receipt.completedAt ?? receipt.startedAt));
    }
  }

  if (include("compaction-artifact")) {
    const activeActorAccess = input.actorId && resolveActorAccess(dataset, input.workspaceId, input.actorId).role;
    for (const artifact of (dataset.compactionArtifacts ?? []).filter((item) => inScope(item, input) && isActorOwned(input, item.actorId))) {
      if (!activeActorAccess) {
        if (input.source === artifact.id || input.source === artifact.title) {
          throw new Error("Compaction artifact continuation requires current active actor access to this workspace.");
        }
        continue;
      }
      sources.push(asSource("compaction-artifact", artifact.id, artifact.title, artifact.id, {
        kind: artifact.kind,
        summary: artifact.summary,
        runId: artifact.runId,
        sourceRunId: artifact.sourceRunId,
        sourceReceiptIds: artifact.sourceReceiptIds.slice(0, 128),
        ...(artifact.sourceReceiptIds.length > 128 ? { sourceReceiptsTruncated: true } : {}),
        contentHash: artifact.contentHash
      }, artifact.kind, artifact.createdAt));
    }
  }

  sources.sort((left, right) => (right.updatedAt ?? "").localeCompare(left.updatedAt ?? "") || left.title.localeCompare(right.title));
  const limited = input.limit === undefined ? sources : sources.slice(0, Math.max(0, Math.floor(input.limit)));
  const selected = input.source
    ? sources.find((item) => item.id === input.source || item.ref === input.source || item.title === input.source)
    : undefined;
  // P5.R6: expand the SELECTED compaction artifact's curated safeContent (already
  // redaction-enveloped at create time) so a resume rehydrates the full briefing in one read.
  // Strictly selected-only — list entries stay lean and no raw secret passes through.
  let continuation: LoadSourcesResult["continuation"];
  if (selected && selected.kind === "compaction-artifact") {
    const artifact = (dataset.compactionArtifacts ?? []).find((item) => inScope(item, input) &&
      isActorOwned(input, item.actorId) && (item.id === selected.id || item.id === selected.ref));
    if (artifact) {
      continuation = inspectCompactionArtifactContinuation(dataset, artifact);
      if (continuation.artifactIntegrity === "digest-mismatch") {
        throw new Error("Compaction artifact content digest does not match; rebuild current scoped context before continuing.");
      }
      if (continuation.artifactIntegrity === "digest-matched") selected.content = artifact.safeContent;
    }
  }
  return { sources: limited, selected, ...(continuation ? { continuation } : {}) };
}

function statusForTask(taskStatus: WorkflowTask["status"]): DelegationRecordStatus {
  if (taskStatus === "waiting_agent") return "waiting_agent";
  if (taskStatus === "waiting_approval") return "waiting_approval";
  return taskStatus;
}

function normalizedLaneClaims(laneClaims?: string[]): string[] {
  return [...new Set((laneClaims ?? []).map((claim) => claim.trim()).filter(Boolean))].sort();
}

interface BatchSiblingLaneClaim {
  index: number;
  laneRole?: string;
  fleetCategory?: string;
  readOnly?: boolean;
  laneClaims: string[];
}

function batchSiblingLaneClaims(items: DelegateBatchItem[], currentIndex: number): BatchSiblingLaneClaim[] {
  return items
    .map((item, index): BatchSiblingLaneClaim | undefined => {
      if (index === currentIndex) return undefined;
      const laneClaims = normalizedLaneClaims(item.laneClaims);
      if (laneClaims.length === 0) return undefined;
      const policy = resolveFleetLanePolicy({
        laneRole: item.laneRole,
        fleetCategory: item.fleetCategory,
        providerAdapter: item.providerAdapter,
        metadata: item.metadata
      });
      return {
        index,
        laneRole: policy.laneRole ?? item.laneRole,
        fleetCategory: policy.fleetCategory ?? item.fleetCategory,
        readOnly: policy.fleet?.readOnly,
        laneClaims
      };
    })
    .filter((item): item is BatchSiblingLaneClaim => Boolean(item));
}

function withFleetBatchLaneContext(input: {
  metadata?: Record<string, unknown>;
  fanOutGroupId: UUID;
  itemIndex: number;
  siblingLaneClaims: BatchSiblingLaneClaim[];
}): Record<string, unknown> | undefined {
  if (input.siblingLaneClaims.length === 0) return input.metadata;
  return {
    ...(input.metadata ?? {}),
    fleetBatch: {
      schemaVersion: "fleet-batch-lanes.v1",
      fanOutGroupId: input.fanOutGroupId,
      itemIndex: input.itemIndex,
      siblingLaneClaims: input.siblingLaneClaims
    }
  };
}

export function deriveDelegateIdempotencyKey(input: {
  instructions: string;
  runId?: UUID;
  assignedActorId?: UUID;
  assignedSurface?: AgentSurface;
  providerAdapter?: string;
  laneRole?: string;
  fleetCategory?: string;
  laneClaims?: string[];
  targetToolName?: string;
  targetRecipeId?: UUID;
  targetWorkflowId?: UUID;
  requiresApproval?: boolean;
  source?: string;
  context?: Record<string, unknown>;
  parentTaskId?: UUID;
}): string {
  // A request that asks for an approval gate, names a source, carries context or hangs under a
  // parent task is a different request from one that does not, so each is part of the key. Each
  // joins the hash only when it says something: an absent field, an approval requirement that is
  // not asked for and a context with no members all hash as before, so a delegation stored before
  // these fields were scoped is still found by its replay.
  const context = input.context !== undefined && stableJson(input.context) !== "{}" ? input.context : undefined;
  return `delegate:${sha256({
    instructions: input.instructions.trim(),
    runId: input.runId,
    assignedActorId: input.assignedActorId,
    assignedSurface: input.assignedSurface,
    providerAdapter: input.providerAdapter,
    laneRole: input.laneRole,
    fleetCategory: input.fleetCategory,
    laneClaims: normalizedLaneClaims(input.laneClaims),
    targetToolName: input.targetToolName,
    targetRecipeId: input.targetRecipeId,
    targetWorkflowId: input.targetWorkflowId,
    requiresApproval: input.requiresApproval === true ? true : undefined,
    source: input.source,
    context,
    parentTaskId: input.parentTaskId
  })}`;
}

export const DELEGATE_TASK_KEY_SUFFIX = ":workflow-task";
export const DELEGATE_TASK_MAX_GENERATION = 100;
const DELEGATE_TASK_GENERATION_LIKE_SUFFIX = /#(?:g|gen)\d+$/;

export function delegateTaskGenerationKey(baseKey: string, generation: number): string {
  const generatedSuffix = generation === 1
    ? (DELEGATE_TASK_GENERATION_LIKE_SUFFIX.test(baseKey) ? "#g1" : "")
    : `#g${generation}`;
  return `${baseKey}${generatedSuffix}${DELEGATE_TASK_KEY_SUFFIX}`;
}

export function delegateTaskGenerationCapError(baseKey: string): Error {
  return new Error(`Delegation idempotency generation cap #g${DELEGATE_TASK_MAX_GENERATION} reached for base key "${baseKey}".`);
}

function deterministicDelegationLineageId(input: {
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  effectiveIdempotencyKey: string;
  resource: "run" | "delegation" | "receipt";
}): UUID {
  const hash = sha256({
    workspaceId: input.workspaceId,
    projectId: input.projectId ?? null,
    actorId: input.actorId,
    effectiveIdempotencyKey: input.effectiveIdempotencyKey,
    resource: input.resource
  });
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-${((parseInt(hash[16] ?? "0", 16) & 0x3) | 0x8).toString(16)}${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

export interface DelegateTaskGeneration {
  baseKey: string;
  generation: number;
}

const DELEGATION_IDEMPOTENCY_METADATA_KEY = "delegationIdempotency";

function delegationIdempotencyMetadata(baseKey: string, generation: number): Record<string, unknown> {
  return { version: 1, baseKey, generation };
}

function storedDelegationIdempotencyMetadata(metadata: Record<string, unknown> | undefined): DelegateTaskGeneration | undefined {
  const value = metadata?.[DELEGATION_IDEMPOTENCY_METADATA_KEY];
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  return record.version === 1
    && typeof record.baseKey === "string"
    && typeof record.generation === "number"
    && Number.isInteger(record.generation)
    && record.generation >= 1
    && record.generation <= DELEGATE_TASK_MAX_GENERATION
    ? { baseKey: record.baseKey, generation: record.generation }
    : undefined;
}

/**
 * Parse a complete workflow-task idempotency key. New generation-looking caller
 * bases carry an explicit system-appended `#g1`, so the final suffix is always
 * the generation rather than caller text. `#genN` remains readable for rows
 * minted by the cancelled-only implementation.
 *
 * A pre-existing caller base that itself ended in repeated generation-looking
 * suffixes is inherently ambiguous. Preserve the historical parse for those old
 * rows; all new writes use the explicit generation-one form.
 */
export function parseDelegateTaskGenerationKey(taskIdempotencyKey: string | undefined): DelegateTaskGeneration | undefined {
  if (!taskIdempotencyKey?.endsWith(DELEGATE_TASK_KEY_SUFFIX)) return undefined;
  const effective = taskIdempotencyKey.slice(0, -DELEGATE_TASK_KEY_SUFFIX.length);
  const explicitGenerationOne = /^(.*#(?:g|gen)\d+)#g1$/.exec(effective);
  if (explicitGenerationOne) return { baseKey: explicitGenerationOne[1]!, generation: 1 };
  const generated = /^(.*)#g(\d+)$/.exec(effective) ?? /^(.*)#gen(\d+)$/.exec(effective);
  if (!generated) return { baseKey: effective, generation: 1 };
  const generation = Number(generated[2]);
  if (!Number.isInteger(generation) || generation < 2) return { baseKey: effective, generation: 1 };
  return { baseKey: generated[1]!, generation };
}

/**
 * Parse a stored workflow-task idempotency key back into its generation within a
 * base key's family. Base (generation 1) is `${base}:workflow-task`; a re-minted
 * generation is `${base}#g<N>:workflow-task` (N >= 2). Legacy `#gen<N>` keys are
 * also recognized so a live task created by the previous implementation still
 * deduplicates.
 */
export function delegateTaskKeyGeneration(
  taskIdempotencyKey: string | undefined,
  baseKey: string,
  metadata?: Record<string, unknown>
): number | undefined {
  const binding = storedDelegationIdempotencyMetadata(metadata);
  if (binding) {
    if (binding.baseKey !== baseKey) return undefined;
    const canonical = delegateTaskGenerationKey(baseKey, binding.generation);
    const legacy = binding.generation >= 2
      ? `${baseKey}#gen${binding.generation}${DELEGATE_TASK_KEY_SUFFIX}`
      : `${baseKey}${DELEGATE_TASK_KEY_SUFFIX}`;
    if (taskIdempotencyKey !== canonical && taskIdempotencyKey !== legacy) {
      throw new Error(`Delegation idempotency metadata does not match stored key "${taskIdempotencyKey ?? "missing"}".`);
    }
    return binding.generation;
  }
  if (taskIdempotencyKey === delegateTaskGenerationKey(baseKey, 1)) return 1;
  // Rows minted before explicit generation-one escaping used the caller base verbatim.
  if (taskIdempotencyKey === `${baseKey}${DELEGATE_TASK_KEY_SUFFIX}`) return 1;
  for (const prefix of [`${baseKey}#g`, `${baseKey}#gen`]) {
    if (!taskIdempotencyKey?.startsWith(prefix) || !taskIdempotencyKey.endsWith(DELEGATE_TASK_KEY_SUFFIX)) continue;
    const generation = Number(taskIdempotencyKey.slice(prefix.length, -DELEGATE_TASK_KEY_SUFFIX.length));
    if (Number.isInteger(generation) && generation >= 2) {
      // Default content-derived keys are structurally unambiguous. Arbitrary
      // legacy caller keys are not: `customer#g2` could be generation two of
      // `customer` or generation one of caller base `customer#g2`. Never adopt
      // the wrong task/instructions silently; require an explicit binding.
      if (!/^delegate:[a-f0-9]{64}$/.test(baseKey)) {
        throw new Error(
          `Ambiguous legacy delegation idempotency key "${taskIdempotencyKey}"; migrate workflow_tasks.metadata.${DELEGATION_IDEMPOTENCY_METADATA_KEY} before reusing base "${baseKey}".`
        );
      }
      return generation;
    }
  }
  return undefined;
}

/** Every exact stored-key shape that can belong to a base, bounded by the generation cap. */
export function delegateTaskGenerationFamilyKeys(baseKey: string): string[] {
  return delegateTaskGenerationFamilyEntries(baseKey).map((entry) => entry.key);
}

/** Bounded key-to-generation map consumed by the Supabase family allocator. */
export function delegateTaskGenerationFamilyEntries(
  baseKey: string
): Array<{ key: string; generation: number }> {
  const entries = new Map<string, number>([
    [delegateTaskGenerationKey(baseKey, 1), 1],
    [`${baseKey}${DELEGATE_TASK_KEY_SUFFIX}`, 1]
  ]);
  for (let generation = 2; generation <= DELEGATE_TASK_MAX_GENERATION; generation += 1) {
    entries.set(delegateTaskGenerationKey(baseKey, generation), generation);
    entries.set(`${baseKey}#gen${generation}${DELEGATE_TASK_KEY_SUFFIX}`, generation);
  }
  return [...entries].map(([key, generation]) => ({ key, generation }));
}

/** Read the explicit binding on current rows, with a safe parser fallback for legacy generation one. */
export function delegateTaskStoredGeneration(task: WorkflowTask): DelegateTaskGeneration | undefined {
  return storedDelegationIdempotencyMetadata(task.metadata)
    ?? parseDelegateTaskGenerationKey(task.idempotencyKey);
}

interface DelegateTaskFamilyMember {
  task: WorkflowTask;
  generation: number;
}

/** Every actor-scoped workflow task derived from the same base idempotency key. */
function delegateTaskFamily(store: DelegationStore, input: DelegateTaskInput & { baseIdempotencyKey: string }): DelegateTaskFamilyMember[] {
  const dataset = store.snapshot();
  return (dataset.workflowTasks ?? [])
    .flatMap((task): DelegateTaskFamilyMember[] => {
      if (!inScope(task, input) || task.actorId !== input.actorId) return [];
      const generation = delegateTaskKeyGeneration(task.idempotencyKey, input.baseIdempotencyKey, task.metadata);
      return generation === undefined ? [] : [{ task, generation }];
    })
    .sort((left, right) =>
      right.generation - left.generation ||
      right.task.createdAt.localeCompare(left.task.createdAt) ||
      right.task.id.localeCompare(left.task.id));
}

function buildExistingDelegateResult(store: DelegationStore, input: DelegateTaskInput, task: WorkflowTask): DelegateTaskResult {
  const receipt = repairWorkflowTaskCreationReceipt(store, task);
  const dataset = store.snapshot();
  const delegation = (dataset.delegationRecords ?? []).find((item) => item.taskId === task.id);
  const run = task.runId
    ? (dataset.runs ?? []).find((item) => item.id === task.runId && inScope(item, input))
    : undefined;
  if (!run) throw new Error(`Workflow task ${task.id} is missing its parent run.`);
  const approval = task.approvalId ? dataset.approvals.find((item) => item.id === task.approvalId) : undefined;
  if (delegation && task.delegationId === delegation.id) {
    // Complete lineage: a replay is a read. A delegation receipt outside the loaded window falls
    // back to the creation receipt, as before; it is never re-minted under the stored id.
    const delegationReceipt = dataset.receipts.find((item) => item.id === delegation.receiptId) ?? receipt;
    return { task, receipt, delegation, run, delegationReceipt, approval, existing: true, deduplicated: true };
  }
  return {
    ...repairDelegationLineage(store, input, { task, run, creationReceipt: receipt, delegation, approval }),
    receipt,
    run,
    approval,
    existing: true,
    deduplicated: true
  };
}

/** The fields a retry must repeat before it may rebuild lineage for a stored task. */
function delegationRepairMismatch(input: DelegateTaskInput, task: WorkflowTask): string | undefined {
  const checks: Array<[string, unknown, unknown]> = [
    ["instructions", input.instructions, task.description],
    ["assignedActorId", input.assignedActorId, task.assignedActorId],
    ["assignedSurface", input.assignedSurface, task.assignedSurface],
    ["targetToolName", input.targetToolName, task.targetToolName],
    ["targetRecipeId", input.targetRecipeId, task.targetRecipeId],
    ["targetWorkflowId", input.targetWorkflowId, task.targetWorkflowId],
    // An absent runId asks for the implicit run the task already has; a named one must be it.
    ["runId", input.runId ?? task.runId, task.runId],
    ["parentTaskId", input.parentTaskId, task.parentTaskId],
    ["fanOutGroupId", input.fanOutGroupId, task.fanOutGroupId]
  ];
  return checks.find(([, requested, stored]) => (requested ?? undefined) !== (stored ?? undefined))?.[0];
}

/**
 * Finish a delegation whose writes stopped part-way: the workflow task is durable, but its
 * delegation receipt, delegation record or the task's back-link is not. Each step is keyed
 * (receipt by idempotency key, record by deterministic id, task by id), so running it again
 * writes nothing new.
 *
 * A missing record is rebuilt from the retry's own request, so the retry must BE the request the
 * task was created from: an idempotency key alone would let a different request stamp its
 * instructions, assignee, target or parent onto someone else's task. A record that already exists
 * is never rewritten; the task is linked to what that record says, not to what the retry says.
 */
function repairDelegationLineage(
  store: DelegationStore,
  input: DelegateTaskInput,
  state: {
    task: WorkflowTask;
    run: RunLifecycleResult["run"];
    creationReceipt: ToolCallReceipt;
    delegation?: DelegationRecord;
    approval?: DelegateTaskResult["approval"];
  }
): Pick<DelegateTaskResult, "task" | "delegation" | "delegationReceipt"> {
  const { task, run, creationReceipt, approval } = state;
  const dataset = store.snapshot();
  // Same read-path honesty as an explicit run miss: a dataset whose execution facets degraded on
  // hydrate cannot tell "never written" from "not loaded", and repairing the second would rewrite
  // a durable record from a retry's arguments.
  const degradedFacet = executionReadDegradedFacet(dataset);
  if (degradedFacet) {
    throw new StoreTemporarilyUnavailableError(
      `delegation lineage for workflow task ${task.id} could not be read because the ${degradedFacet} facet failed to hydrate — retry; this is not a confirmed missing record`
    );
  }

  let delegation = state.delegation;
  let delegationReceipt: ToolCallReceipt;
  if (delegation) {
    const stored = delegation;
    delegationReceipt = dataset.receipts.find((item) => item.id === stored.receiptId) ?? creationReceipt;
  } else {
    const effectiveIdempotencyKey = task.idempotencyKey?.endsWith(DELEGATE_TASK_KEY_SUFFIX)
      ? task.idempotencyKey.slice(0, -DELEGATE_TASK_KEY_SUFFIX.length)
      : undefined;
    if (!effectiveIdempotencyKey) {
      throw new Error(`Workflow task ${task.id} is missing its delegation idempotency key.`);
    }
    const mismatch = delegationRepairMismatch(input, task);
    if (mismatch) {
      throw new Error(
        `Workflow task ${task.id} has incomplete delegation lineage and this retry differs from the request that created it (${mismatch}); repeat the original request to repair it.`
      );
    }
    const delegationId = deterministicDelegationLineageId({ ...input, effectiveIdempotencyKey, resource: "delegation" });
    if ((dataset.delegationRecords ?? []).some((item) => item.id === delegationId)) {
      throw new Error(`Delegation record ${delegationId} already belongs to another workflow task; refusing to relink it to ${task.id}.`);
    }
    const receiptKey = `${effectiveIdempotencyKey}:hub_delegate_task`;
    // A batch child shares the single batch receipt; otherwise reuse this actor's own keyed
    // receipt when the first attempt got that far, and only then mint one.
    delegationReceipt = input.batchReceipt
      ?? dataset.receipts.find((item) =>
        item.workspaceId === input.workspaceId &&
        (item.projectId ?? undefined) === (input.projectId ?? undefined) &&
        item.actorId === input.actorId &&
        item.toolName === "hub_delegate_task" &&
        item.idempotencyKey === receiptKey)
      ?? store.appendReceipt(createReceipt({
        id: deterministicDelegationLineageId({ ...input, effectiveIdempotencyKey, resource: "receipt" }),
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        toolName: "hub_delegate_task",
        riskLevel: delegatedTargetRiskLevel(dataset, input),
        status: approval ? "blocked" : "planned",
        idempotencyKey: receiptKey,
        outputHash: sha256({ taskId: task.id, runId: run.id, instructions: input.instructions }),
        input: { source: input.source, targetToolName: input.targetToolName, instructionsHash: sha256(input.instructions) },
        metadata: { runId: run.id, taskId: task.id, approvalId: approval?.id }
      }));
    delegation = store.appendDelegationRecord({
      id: delegationId,
      workspaceId: input.workspaceId,
      ...scoped(input.projectId),
      taskId: task.id,
      runId: run.id,
      fanOutGroupId: input.fanOutGroupId,
      parentTaskId: input.parentTaskId,
      contextSnapshotId: input.contextSnapshotId,
      actorId: input.actorId,
      assignedActorId: input.assignedActorId,
      assignedSurface: input.assignedSurface,
      providerAdapter: task.providerAdapter,
      targetToolName: input.targetToolName,
      targetRecipeId: input.targetRecipeId,
      targetWorkflowId: input.targetWorkflowId,
      status: statusForTask(task.status),
      approvalId: approval?.id,
      receiptId: delegationReceipt.id,
      instructions: input.instructions,
      safeContext: buildSafeEnvelope(input.context),
      laneClaims: input.laneClaims,
      createdAt: task.createdAt,
      updatedAt: task.createdAt,
      metadata: buildSafeEnvelope(task.metadata)
    });
  }

  // Link the task to what the record says (the creating path writes the same fields last).
  const linkedReceiptIds = [...new Set([...task.sourceReceiptIds, ...(delegation.receiptId ? [delegation.receiptId] : [])])];
  const linked = task.delegationId === delegation.id && linkedReceiptIds.length === task.sourceReceiptIds.length;
  const linkedTask = linked
    ? task
    : store.appendWorkflowTask({
        ...task,
        delegationId: delegation.id,
        fanOutGroupId: delegation.fanOutGroupId ?? task.fanOutGroupId,
        parentTaskId: delegation.parentTaskId ?? task.parentTaskId,
        contextSnapshotId: delegation.contextSnapshotId ?? task.contextSnapshotId,
        laneClaims: delegation.laneClaims ?? task.laneClaims,
        sourceReceiptIds: linkedReceiptIds
      });
  return { task: linkedTask, delegation, delegationReceipt };
}

interface DelegateIdempotencyResolution {
  /** Set when a live (non-terminal) task with this content already exists — dedup. */
  existing?: DelegateTaskResult;
  /** The key the new task must be created under (possibly a fresh generation). */
  effectiveIdempotencyKey: string;
}

/**
 * Resolve the idempotency key for a delegation, generation-aware.
 *
 *  - The latest live (non-terminal) generation dedups (unchanged).
 *  - A terminal latest generation mints the next deterministic `#gN` key for
 *    every terminal status in the workflow vocabulary.
 *  - Generation 100 is the final allowed key. A terminal `#g100` fails clearly
 *    instead of looping or silently reusing terminal work.
 */
function resolveDelegateIdempotency(store: DelegationStore, input: DelegateTaskInput & { baseIdempotencyKey: string }): DelegateIdempotencyResolution {
  const family = delegateTaskFamily(store, input);
  const latest = family[0];
  if (!latest) {
    return {
      effectiveIdempotencyKey: delegateTaskGenerationKey(input.baseIdempotencyKey, 1)
        .slice(0, -DELEGATE_TASK_KEY_SUFFIX.length)
    };
  }
  if (!isTerminalWorkflowTaskStatus(latest.task.status)) {
    return { existing: buildExistingDelegateResult(store, input, latest.task), effectiveIdempotencyKey: input.baseIdempotencyKey };
  }
  if (latest.generation >= DELEGATE_TASK_MAX_GENERATION) {
    throw delegateTaskGenerationCapError(input.baseIdempotencyKey);
  }
  const nextGeneration = latest.generation + 1;
  return {
    effectiveIdempotencyKey: delegateTaskGenerationKey(input.baseIdempotencyKey, nextGeneration)
      .slice(0, -DELEGATE_TASK_KEY_SUFFIX.length)
  };
}

export interface DelegateTaskPlanningOptions {
  /** Supabase-only authoritative family allocation completed before any lineage artifact is appended. */
  allocatedGeneration?: DelegateTaskGeneration;
}

export function delegateTaskOnStore(
  store: DelegationStore,
  input: DelegateTaskInput,
  options: DelegateTaskPlanningOptions = {}
): DelegateTaskResult {
  if (!input.instructions.trim()) throw new Error("Delegation instructions are required.");
  assertNoMetadataDependsOn(input.metadata);
  const now = input.now ?? new Date().toISOString();
  const fleetPolicy = resolveFleetLanePolicy({
    laneRole: input.laneRole,
    fleetCategory: input.fleetCategory,
    providerAdapter: input.providerAdapter,
    metadata: input.metadata
  });
  assertFleetLaneClaims({
    fleet: fleetPolicy.fleet,
    laneClaims: input.laneClaims,
    metadata: fleetPolicy.metadata,
    label: "delegation"
  });
  const baseIdempotencyKey = input.idempotencyKey ?? deriveDelegateIdempotencyKey({
    ...input,
    providerAdapter: fleetPolicy.providerAdapter,
    laneRole: fleetPolicy.laneRole,
    fleetCategory: fleetPolicy.fleetCategory
  });
  if (options.allocatedGeneration?.baseKey !== undefined
      && options.allocatedGeneration.baseKey !== baseIdempotencyKey) {
    throw new Error("Allocated delegation generation does not match the normalized idempotency base key.");
  }
  if (options.allocatedGeneration
      && (!Number.isInteger(options.allocatedGeneration.generation)
        || options.allocatedGeneration.generation < 1
        || options.allocatedGeneration.generation > DELEGATE_TASK_MAX_GENERATION)) {
    throw new Error("Allocated delegation generation is outside the supported range.");
  }
  const resolution: DelegateIdempotencyResolution = options.allocatedGeneration
    ? {
        effectiveIdempotencyKey: delegateTaskGenerationKey(
          baseIdempotencyKey,
          options.allocatedGeneration.generation
        ).slice(0, -DELEGATE_TASK_KEY_SUFFIX.length)
      }
    : resolveDelegateIdempotency(store, { ...input, baseIdempotencyKey });
  if (resolution.existing) {
    const live = resolution.existing.task;
    validateDelegationDependencies(store.snapshot(), input, live.runId!, input.dependsOn, live.id);
    // The live task keeps the edges it was created with. A replay that asks for other edges
    // would otherwise be answered with a success that recorded none of them.
    if (input.dependsOn !== undefined) {
      const stored = new Set(storedDependsOn(live.metadata));
      if (stored.size !== input.dependsOn.length || input.dependsOn.some((id) => !stored.has(id))) {
        throw new Error(
          `Invalid delegation dependsOn: live task ${live.id} was created with different prerequisites; a replay cannot change them.`
        );
      }
    }
    return resolution.existing;
  }
  const effectiveIdempotencyKey = resolution.effectiveIdempotencyKey;
  const generation = parseDelegateTaskGenerationKey(`${effectiveIdempotencyKey}${DELEGATE_TASK_KEY_SUFFIX}`)?.generation ?? 1;
  // The existing durable allocator can prove that an omitted task already committed.
  // A batch retry must not use ordinary redelegation's next-generation semantics.
  if (input.batchReceipt && generation > 1) {
    throw new Error(`A batch child cannot allocate generation ${generation}; its prior work is already terminal. Reconcile the original batch before submitting distinct work with new item idempotency keys.`);
  }
  const taskMetadata = {
    ...(fleetPolicy.metadata ?? {}),
    ...(input.dependsOn !== undefined ? { dependsOn: input.dependsOn } : {}),
    [DELEGATION_IDEMPOTENCY_METADATA_KEY]: delegationIdempotencyMetadata(baseIdempotencyKey, generation)
  };

  // A fresh implicit run cannot contain prerequisite tasks. Validate before startRun writes.
  if (!input.runId) validateDelegationDependencies(store.snapshot(), input, "__new_delegation_run__", input.dependsOn);

  const run = input.runId
    ? store.snapshot().runs.find((item) => item.id === input.runId && inScope(item, input))
    : store.startRun({
        runId: deterministicDelegationLineageId({
          ...input,
          effectiveIdempotencyKey,
          resource: "run"
        }),
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        surface: input.surface,
        title: `Delegation: ${input.instructions.slice(0, 60)}`,
        task: input.instructions,
        idempotencyKey: `${effectiveIdempotencyKey}:delegation-run`,
        safeSummary: { source: input.source, targetToolName: input.targetToolName },
        now
      }).run;
  if (!run) {
    // READ-path honesty (same seam as delegation-messages): an explicit runId that misses in a
    // dataset whose execution facets degraded on hydrate is ambiguous, not absent. The CLI's
    // delegate transient retry recognizes the honest error and replays; a clean miss stays
    // the genuine not-found.
    const degradedFacet = executionReadDegradedFacet(store.snapshot());
    if (degradedFacet) {
      throw new StoreTemporarilyUnavailableError(
        `run ${input.runId} could not be read because the ${degradedFacet} facet failed to hydrate — retry; this is not a confirmed scope miss`
      );
    }
    throw new Error(`Run ${input.runId} not found in scope.`);
  }

  validateDelegationDependencies(store.snapshot(), input, run.id, input.dependsOn);

  const delegatedRiskLevel = delegatedTargetRiskLevel(store.snapshot(), input);
  const taskResult = createWorkflowTaskOnStore(store, {
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    surface: input.surface,
    kind: "delegation",
    title: `Delegated task: ${input.source ?? input.targetToolName ?? "ad-hoc"}`,
    description: input.instructions,
    runId: run.id,
    assignedActorId: input.assignedActorId,
    assignedSurface: input.assignedSurface,
    providerAdapter: fleetPolicy.providerAdapter,
    targetToolName: input.targetToolName,
    targetRecipeId: input.targetRecipeId,
    targetWorkflowId: input.targetWorkflowId,
    fanOutGroupId: input.fanOutGroupId,
    parentTaskId: input.parentTaskId,
    safeInput: {
      instructions: input.instructions,
      source: input.source,
      context: input.context
    },
    sourceReceiptIds: input.sourceReceiptIds,
    idempotencyKey: `${effectiveIdempotencyKey}:workflow-task`,
    requiresApproval: input.requiresApproval,
    approvalReason: input.approvalReason,
    riskLevel: delegatedRiskLevel,
    now,
    metadata: taskMetadata
  });

  // When this is a batch child, reuse the single batch receipt instead of minting a
  // per-child receipt — the fan-out has one audit lineage, not N.
  const receipt = input.batchReceipt ?? store.appendReceipt(createReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    toolName: "hub_delegate_task",
    riskLevel: delegatedRiskLevel,
    status: taskResult.approval ? "blocked" : "planned",
    idempotencyKey: `${effectiveIdempotencyKey}:hub_delegate_task`,
    outputHash: sha256({ taskId: taskResult.task.id, runId: run.id, instructions: input.instructions }),
    input: { source: input.source, targetToolName: input.targetToolName, instructionsHash: sha256(input.instructions) },
    metadata: { runId: run.id, taskId: taskResult.task.id, approvalId: taskResult.approval?.id }
  }));

  const delegation = store.appendDelegationRecord({
    id: deterministicDelegationLineageId({
      ...input,
      effectiveIdempotencyKey,
      resource: "delegation"
    }),
    workspaceId: input.workspaceId,
    ...scoped(input.projectId),
    taskId: taskResult.task.id,
    runId: run.id,
    fanOutGroupId: input.fanOutGroupId,
    parentTaskId: input.parentTaskId,
    contextSnapshotId: input.contextSnapshotId,
    actorId: input.actorId,
    assignedActorId: input.assignedActorId,
    assignedSurface: input.assignedSurface,
    providerAdapter: fleetPolicy.providerAdapter,
    targetToolName: input.targetToolName,
    targetRecipeId: input.targetRecipeId,
    targetWorkflowId: input.targetWorkflowId,
    status: statusForTask(taskResult.task.status),
    approvalId: taskResult.approval?.id,
    receiptId: receipt.id,
    instructions: input.instructions,
    safeContext: buildSafeEnvelope(input.context),
    laneClaims: input.laneClaims,
    createdAt: now,
    updatedAt: now,
    metadata: buildSafeEnvelope(taskMetadata)
  });

  const linkedTask = store.appendWorkflowTask({
    ...taskResult.task,
    delegationId: delegation.id,
    fanOutGroupId: input.fanOutGroupId,
    parentTaskId: input.parentTaskId,
    contextSnapshotId: input.contextSnapshotId,
    laneClaims: input.laneClaims,
    sourceReceiptIds: [...new Set([...taskResult.task.sourceReceiptIds, receipt.id])],
    updatedAt: now
  });

  return { ...taskResult, task: linkedTask, delegation, run, delegationReceipt: receipt };
}

export interface DelegateTaskRouteStore {
  delegateTask(input: DelegateTaskInput): DelegateTaskResult;
  delegateTaskAtomic?(input: DelegateTaskInput, options?: DelegationEffectOptions): Promise<DelegateTaskResult>;
}

export async function delegateTaskViaStore(store: DelegateTaskRouteStore, input: DelegateTaskInput): Promise<DelegateTaskResult> {
  if (store.delegateTaskAtomic) return store.delegateTaskAtomic(input);
  return store.delegateTask(input);
}

export interface DelegateBatchItem {
  instructions: string;
  source?: string;
  assignedActorId?: UUID;
  assignedSurface?: AgentSurface;
  providerAdapter?: string;
  laneRole?: string;
  fleetCategory?: string;
  targetToolName?: string;
  targetRecipeId?: UUID;
  targetWorkflowId?: UUID;
  context?: Record<string, unknown>;
  sourceReceiptIds?: UUID[];
  requiresApproval?: boolean;
  approvalReason?: string;
  metadata?: Record<string, unknown>;
  laneClaims?: string[];
  idempotencyKey?: string;
  dependsOn?: UUID[];
}

export interface DelegateBatchInput {
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  surface: AgentSurface;
  // Reuse an existing parent run (e.g. the session run) or mint one when omitted.
  runId?: UUID;
  // The already-compiled frame children inherit by reference (no per-child re-compile).
  contextSnapshotId?: UUID;
  // Caller may supply a group id for cross-batch correlation; otherwise the hub mints one.
  fanOutGroupId?: UUID;
  joinPolicy?: JoinPolicy;
  /** Durable opt-in: an all join succeeds only when fleet verification is ready. */
  requireFleetVerification?: boolean;
  items: DelegateBatchItem[];
  idempotencyKey?: string;
  now?: string;
  metadata?: Record<string, unknown>;
}

export interface DelegateBatchResult {
  parentRun: RunLifecycleResult["run"];
  fanOutGroupId: UUID;
  contextSnapshotId?: UUID;
  items: DelegateTaskResult[];
  batchReceipt: ToolCallReceipt;
  batchEvent: RunEventRecord;
}

interface DelegateBatchPreparation {
  parentRun: RunLifecycleResult["run"];
  fanOutGroupId: UUID;
  contextSnapshotId?: UUID;
  batchReceipt: ToolCallReceipt;
  batchEvent: RunEventRecord;
  now: string;
}

interface DelegateBatchReceiptPreparation {
  plannedParentRunId: UUID;
  fanOutGroupId: UUID;
  batchReceipt: ToolCallReceipt;
  now: string;
}

// Mirrors the MCP/CLI surface cap so a batch cannot fan out unbounded children.
export const DELEGATE_BATCH_MAX_ITEMS = knobNumber("delegation.batchMaxItems");

function stringField(record: Record<string, unknown> | undefined, key: string): UUID | undefined {
  const value = record?.[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function hasCompleteManualFanoutHistory(dataset: HubDataset, run: RunLifecycleResult["run"], children: WorkflowTask[]): boolean {
  const events = dataset.runEvents.filter((event) => event.runId === run.id && event.workspaceId === run.workspaceId && event.projectId === run.projectId);
  const sequences = [...new Set(events.map((event) => event.sequence))].sort((left, right) => left - right);
  if (sequences.length !== run.lastSequence || !sequences.every((sequence, index) => sequence === index + 1)) return false;
  const createdIds = new Set(events.filter((event) => event.eventType === "DelegationStarted" || event.eventType === "CheckpointWritten")
    .map((event) => event.safePayload?.taskId).filter((id): id is UUID => typeof id === "string"));
  const runTasks = dataset.workflowTasks.filter((task) => task.runId === run.id && task.workspaceId === run.workspaceId &&
    (!run.projectId || task.projectId === run.projectId));
  return children.length > 0 && children.every((task) => createdIds.has(task.id)) &&
    [...createdIds].every((id) => runTasks.some((task) => task.id === id));
}

interface DelegateBatchReplayScope {
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  idempotencyKey?: string;
}

function delegateBatchReceiptIdempotencyKey(idempotencyKey: string | undefined): string | undefined {
  return idempotencyKey ? `${idempotencyKey}:hub_delegate_batch` : undefined;
}

// The one predicate for "this key already has a batch receipt": batch preparation replays its
// lineage, and callers that name local state after the group resolve it the same way first.
function findDelegateBatchReplayReceipt(dataset: HubDataset, scope: DelegateBatchReplayScope): ToolCallReceipt | undefined {
  const batchReceiptIdempotencyKey = delegateBatchReceiptIdempotencyKey(scope.idempotencyKey);
  if (!batchReceiptIdempotencyKey) return undefined;
  return dataset.receipts.find(
    (receipt) =>
      receipt.workspaceId === scope.workspaceId &&
      receipt.projectId === scope.projectId &&
      receipt.actorId === scope.actorId &&
      receipt.idempotencyKey === batchReceiptIdempotencyKey
  );
}

// Phase one of the durable fleet primitive. The receipt owns the idempotent
// run/group/context/join lineage and therefore must resolve before parent writes.
function prepareDelegateBatchReceiptOnStore(
  store: BatchDelegationStore,
  input: DelegateBatchInput
): DelegateBatchReceiptPreparation {
  if (input.items.length < 1) throw new Error("A batch delegation requires at least one item.");
  if (input.items.length > DELEGATE_BATCH_MAX_ITEMS) {
    throw new Error(`A batch delegation is capped at ${DELEGATE_BATCH_MAX_ITEMS} items (received ${input.items.length}).`);
  }
  for (const item of input.items) {
    if (!item.instructions.trim()) throw new Error("Each batch item requires instructions.");
  }
  // An OMITTED joinPolicy stays undeclared: legacy fan-outs keep the all-terminal join +
  // GC settle behavior byte-identical, and the join-time verification gate keeps its bite.
  // Only an explicit declaration opts the group into lazy settle-on-terminal evaluation.
  const requestedJoinPolicy =
    input.joinPolicy === undefined ? undefined : validateBatchJoinPolicy(input.joinPolicy, input.items.length);
  if (input.requireFleetVerification !== undefined && typeof input.requireFleetVerification !== "boolean") {
    throw new Error("requireFleetVerification must be a boolean.");
  }
  if (input.requireFleetVerification === true && requestedJoinPolicy !== "all") {
    throw new Error('requireFleetVerification requires an explicit joinPolicy "all"; early joins cannot cancel or bypass required verifier work.');
  }
  assertFleetBatchLaneClaims({
    items: input.items.map((item, index) => ({
      laneRole: item.laneRole,
      fleetCategory: item.fleetCategory,
      providerAdapter: item.providerAdapter,
      laneClaims: item.laneClaims,
      metadata: item.metadata ?? input.metadata,
      label: `batch item ${index}`
    })),
    metadata: input.metadata
  });
  if (input.runId && !store.snapshot().runs.some((run) => run.id === input.runId && inScope(run, input))) {
    throw new Error(`Run ${input.runId} not found in scope.`);
  }
  for (const item of input.items) {
    assertNoMetadataDependsOn(item.metadata ?? input.metadata);
    validateDelegationDependencies(
      store.snapshot(),
      input,
      input.runId ?? "__new_batch_delegation_run__",
      item.dependsOn
    );
  }

  const now = input.now ?? new Date().toISOString();
  const batchReceiptIdempotencyKey = delegateBatchReceiptIdempotencyKey(input.idempotencyKey);
  const existingBatchReceipt = findDelegateBatchReplayReceipt(store.snapshot(), input);
  const fanOutGroupId = stringField(existingBatchReceipt?.metadata, "fanOutGroupId") ?? input.fanOutGroupId ?? randomUUID();
  const storedJoinPolicy = stringField(existingBatchReceipt?.metadata, "joinPolicy");
  const joinPolicy =
    storedJoinPolicy !== undefined || requestedJoinPolicy !== undefined
      ? validateBatchJoinPolicy(storedJoinPolicy ?? requestedJoinPolicy!, input.items.length)
      : undefined;
  const requestedContextSnapshotId = existingBatchReceipt
    ? stringField(existingBatchReceipt.metadata, "contextSnapshotId")
    : input.contextSnapshotId;
  const plannedParentRunId =
    stringField(existingBatchReceipt?.metadata, "runId") ??
    input.runId ??
    randomUUID();
  const priorRun = store.snapshot().runs.find((run) => run.id === plannedParentRunId && inScope(run, input));
  if (priorRun) assertFanoutAcceptsChildren(store.snapshot(), priorRun, fanOutGroupId);
  const policies = priorRun?.safeSummary?.fanOutJoinPolicies as Record<string, unknown> | undefined;
  const requirements = priorRun?.safeSummary?.fanOutVerificationRequired as Record<string, unknown> | undefined;
  const requireFleetVerification = existingBatchReceipt
    ? existingBatchReceipt.metadata?.requireFleetVerification === true
    : requirements?.[fanOutGroupId] === true || input.requireFleetVerification === true;
  if (requireFleetVerification && joinPolicy !== "all") {
    throw new Error('requireFleetVerification requires joinPolicy "all" for this group.');
  }
  if (policies?.[fanOutGroupId] && (policies[fanOutGroupId] !== joinPolicy ||
      (requirements?.[fanOutGroupId] !== true && requireFleetVerification))) {
    throw new Error("A declared fan-out contract cannot change; create a new fanOutGroupId for a different join or verification requirement.");
  }

  // One receipt stands for every child, so it carries the highest risk any child targets. Never
  // below `write` (an all-untargeted batch keeps that value); raise-only, like each child.
  const batchDataset = store.snapshot();
  let batchRiskLevel: RiskLevel = "write";
  for (const item of input.items) {
    const itemRisk = delegatedTargetRiskLevel(batchDataset, {
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      targetToolName: item.targetToolName
    });
    if (riskRank(itemRisk) > riskRank(batchRiskLevel)) batchRiskLevel = itemRisk;
  }

  const batchReceipt = store.appendReceipt(createReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    toolName: "hub_delegate_batch",
    riskLevel: batchRiskLevel,
    status: "planned",
    idempotencyKey: batchReceiptIdempotencyKey,
    outputHash: sha256({ fanOutGroupId, runId: plannedParentRunId, itemCount: input.items.length, joinPolicy, ...(requireFleetVerification ? { requireFleetVerification } : {}) }),
    input: { itemCount: input.items.length, contextSnapshotId: requestedContextSnapshotId, joinPolicy, ...(requireFleetVerification ? { requireFleetVerification } : {}) },
    metadata: {
      runId: plannedParentRunId,
      fanOutGroupId,
      contextSnapshotId: requestedContextSnapshotId,
      joinPolicy,
      ...(requireFleetVerification ? { requireFleetVerification } : {})
    }
  }));

  return {
    plannedParentRunId,
    fanOutGroupId,
    batchReceipt,
    now
  };
}

function materializeDelegateBatchParentOnStore(
  store: BatchDelegationStore,
  input: DelegateBatchInput,
  receiptPreparation: DelegateBatchReceiptPreparation
): DelegateBatchPreparation {
  // The receipt is the durable idempotency authority. Supabase may mutate this
  // optimistic object to an already-persisted winner during the receipt-only
  // flush, so no parent lineage may be derived before these fields are read.
  const metadata = receiptPreparation.batchReceipt.metadata;
  const runId = stringField(metadata, "runId") ?? receiptPreparation.plannedParentRunId;
  const fanOutGroupId = stringField(metadata, "fanOutGroupId") ?? receiptPreparation.fanOutGroupId;
  const contextSnapshotId = stringField(metadata, "contextSnapshotId");
  const storedJoinPolicy = stringField(metadata, "joinPolicy");
  const joinPolicy = storedJoinPolicy === undefined
    ? undefined
    : validateBatchJoinPolicy(storedJoinPolicy, input.items.length);
  const requireFleetVerification = metadata?.requireFleetVerification === true;
  if (requireFleetVerification && joinPolicy !== "all") throw new Error('requireFleetVerification requires joinPolicy "all".');

  let initialParentRun = store.snapshot().runs.find((item) => item.id === runId && inScope(item, input));
  const creatingRun = !initialParentRun;
  if (initialParentRun) assertFanoutAcceptsChildren(store.snapshot(), initialParentRun, fanOutGroupId);
  if (!initialParentRun) {
    if (input.runId === runId) throw new Error(`Run ${input.runId} not found in scope.`);
    initialParentRun = store.startRun({
      runId,
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId,
      surface: input.surface,
      title: `Batch delegation: ${input.items.length} task(s)`,
      task: input.items[0]?.instructions,
      idempotencyKey: input.idempotencyKey ? `${input.idempotencyKey}:batch-run` : undefined,
      safeSummary: {
        fanOutGroupId,
        itemCount: input.items.length,
        contextSnapshotId,
        ...(joinPolicy ? { joinPolicy, fanOutJoinPolicies: { [fanOutGroupId]: joinPolicy } } : {}),
        ...(requireFleetVerification ? { fanOutVerificationRequired: { [fanOutGroupId]: true } } : {})
      },
      contextSnapshotId,
      now: receiptPreparation.now
    }).run;
  }
  const priorJoinPolicies = initialParentRun.safeSummary?.fanOutJoinPolicies;
  const previousInventories = initialParentRun.safeSummary?.fanOutInventories;
  const fanOutInventories: Record<string, unknown> = previousInventories && typeof previousInventories === "object" && !Array.isArray(previousInventories)
    ? { ...previousInventories as Record<string, unknown> } : {};
  const previousInventory = fanOutInventories[fanOutGroupId] as Record<string, unknown> | undefined;
  const existingChildren = store.snapshot().workflowTasks.filter((task) => task.runId === runId &&
    task.fanOutGroupId === fanOutGroupId && task.workspaceId === input.workspaceId && task.projectId === input.projectId);
  const groupAlreadyStarted = store.snapshot().runEvents.some((event) => event.runId === runId && inScope(event, input) &&
    event.eventType === "BatchDelegationStarted" && event.safePayload?.fanOutGroupId === fanOutGroupId);
  const groupPreviouslyNamed = !creatingRun && (initialParentRun.safeSummary?.fanOutGroupId === fanOutGroupId ||
    Boolean(priorJoinPolicies && typeof priorJoinPolicies === "object" && Object.hasOwn(priorJoinPolicies, fanOutGroupId)));
  if (existingChildren.some((task) => isTerminalWorkflowTaskStatus(task.status) &&
      task.sourceReceiptIds.includes(receiptPreparation.batchReceipt.id))) {
    throw new Error(`Fan-out group ${fanOutGroupId} already has a terminal child from this batch; replay requires operator review and cannot redelegate committed work.`);
  }
  // The marker survives a crash between child writes. An idempotent retry retains the
  // original prior IDs, so a partially hydrated retry cannot redefine the inventory.
  if (previousInventory?.state === "registering") {
    if (previousInventory.batchReceiptId !== receiptPreparation.batchReceipt.id) {
      throw new Error(`Fan-out group ${fanOutGroupId} has unfinished batch registration; retry the original batch before extending it.`);
    }
  } else {
    const manualHistoryComplete = !previousInventory && !groupAlreadyStarted &&
      hasCompleteManualFanoutHistory(store.snapshot(), initialParentRun, existingChildren);
    const priorComplete = !previousInventory && existingChildren.length === 0 && !groupAlreadyStarted && !groupPreviouslyNamed || manualHistoryComplete ||
      hasCompleteFanoutInventory(initialParentRun, fanOutGroupId, existingChildren, store.snapshot().runEvents);
    if (joinPolicy && !priorComplete) {
      throw new Error(`Fan-out group ${fanOutGroupId} has incomplete declaration evidence; refresh its existing children before extending it.`);
    }
    fanOutInventories[fanOutGroupId] = {
      state: "registering", batchReceiptId: receiptPreparation.batchReceipt.id,
      ...(priorComplete ? { priorTaskIds: existingChildren.map((task) => task.id) } : {})
    };
  }
  const fanOutJoinPolicies =
    priorJoinPolicies && typeof priorJoinPolicies === "object" && !Array.isArray(priorJoinPolicies)
      ? { ...priorJoinPolicies as Record<string, unknown> }
      : {};
  if (receiptPreparation.fanOutGroupId !== fanOutGroupId) {
    delete fanOutJoinPolicies[receiptPreparation.fanOutGroupId];
  }
  const parentRun = store.appendRun({
    ...initialParentRun,
    safeSummary: {
      ...(initialParentRun.safeSummary ?? {}),
      fanOutGroupId,
      itemCount: input.items.length,
      contextSnapshotId,
      fanOutInventories,
      ...(joinPolicy
        ? {
            joinPolicy,
            fanOutJoinPolicies: {
              ...fanOutJoinPolicies,
              [fanOutGroupId]: joinPolicy
            }
          }
        : {}),
      ...(requireFleetVerification ? {
        fanOutVerificationRequired: {
          ...(initialParentRun.safeSummary?.fanOutVerificationRequired as Record<string, unknown> ?? {}),
          [fanOutGroupId]: true
        }
      } : {})
    },
    contextSnapshotId,
    updatedAt: receiptPreparation.now
  });

  const batchEvent = store.recordRunEvent({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    runId: parentRun.id,
    actorId: input.actorId,
    surface: input.surface,
    eventType: "BatchDelegationStarted",
    receiptId: receiptPreparation.batchReceipt.id,
    contextSnapshotId,
    idempotencyKey: input.idempotencyKey ? `${input.idempotencyKey}:batch-delegation-started` : undefined,
    safePayload: { fanOutGroupId, itemCount: input.items.length, contextSnapshotId, joinPolicy, ...(requireFleetVerification ? { requireFleetVerification } : {}) }
  });

  return {
    parentRun,
    fanOutGroupId,
    contextSnapshotId,
    batchReceipt: receiptPreparation.batchReceipt,
    batchEvent,
    now: receiptPreparation.now
  };
}

/**
 * P3.R1 — the fleet primitive. Mints ONE parent run + ONE batch receipt + ONE
 * BatchDelegationStarted audit event, then links N child tasks/delegation records that
 * share a single fanOutGroupId and contextSnapshotId. The hub LINKS and STORES only:
 * the connected agent's own Task/Workflow fan-out spawns and merges the children. No
 * context is re-compiled per child — contextSnapshotId is propagated by reference, the
 * observable proxy for "one compiled frame, N readers".
 */
export function prepareDelegateBatchOnStore(store: BatchDelegationStore, input: DelegateBatchInput): DelegateBatchPreparation {
  return materializeDelegateBatchParentOnStore(store, input, prepareDelegateBatchReceiptOnStore(store, input));
}

function delegateBatchChildInput(
  input: DelegateBatchInput,
  prepared: DelegateBatchPreparation,
  item: DelegateBatchItem,
  index: number
): DelegateTaskInput {
    const itemIdempotencyKey = item.idempotencyKey ?? (input.idempotencyKey ? `${input.idempotencyKey}:item-${index}` : undefined);
    return {
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId,
      surface: input.surface,
      instructions: item.instructions,
      source: item.source,
      runId: prepared.parentRun.id,
      assignedActorId: item.assignedActorId,
      assignedSurface: item.assignedSurface,
      providerAdapter: item.providerAdapter,
      laneRole: item.laneRole,
      fleetCategory: item.fleetCategory,
      targetToolName: item.targetToolName,
      targetRecipeId: item.targetRecipeId,
      targetWorkflowId: item.targetWorkflowId,
      context: item.context,
      sourceReceiptIds: item.sourceReceiptIds,
      requiresApproval: item.requiresApproval,
      approvalReason: item.approvalReason,
      laneClaims: item.laneClaims,
      dependsOn: item.dependsOn,
      idempotencyKey: itemIdempotencyKey,
      fanOutGroupId: prepared.fanOutGroupId,
      contextSnapshotId: prepared.contextSnapshotId,
      batchReceipt: prepared.batchReceipt,
      now: prepared.now,
      metadata: withFleetBatchLaneContext({
        metadata: item.metadata ?? input.metadata,
        fanOutGroupId: prepared.fanOutGroupId,
        itemIndex: index,
        siblingLaneClaims: batchSiblingLaneClaims(input.items, index)
      })
    };
}

function finalizeDelegateBatchOnStore(
  store: BatchDelegationStore,
  input: DelegateBatchInput,
  prepared: DelegateBatchPreparation,
  items: DelegateTaskResult[]
): DelegateBatchResult {
  const { parentRun, fanOutGroupId, contextSnapshotId, batchReceipt, batchEvent, now } = prepared;
  if (items.some(({ task }) => task.runId !== parentRun.id || task.fanOutGroupId !== fanOutGroupId ||
      task.workspaceId !== input.workspaceId || task.projectId !== input.projectId)) {
    throw new Error("A batch item idempotency key belongs to another fan-out group; retry with distinct per-item idempotency keys. Batch registration remains unresolved.");
  }

  const currentRun = store.snapshot().runs.find((run) => run.id === parentRun.id && inScope(run, input)) ?? parentRun;
  const inventories = currentRun.safeSummary?.fanOutInventories as Record<string, Record<string, unknown>> | undefined;
  const registering = inventories?.[fanOutGroupId];
  if (registering?.state === "registering" && registering.batchReceiptId === batchReceipt.id &&
      Array.isArray(registering.priorTaskIds) && registering.priorTaskIds.every((id) => typeof id === "string")) {
    const expectedIds = [...new Set([...registering.priorTaskIds as UUID[], ...items.map((item) => item.task.id)])].sort();
    const visibleIds = store.snapshot().workflowTasks.filter((task) => task.runId === parentRun.id &&
      task.fanOutGroupId === fanOutGroupId && task.workspaceId === input.workspaceId && task.projectId === input.projectId)
      .map((task) => task.id).sort();
    if (expectedIds.length > 0 && sha256(expectedIds) === sha256(visibleIds)) {
      store.appendRun({ ...currentRun, safeSummary: { ...currentRun.safeSummary,
        fanOutInventories: { ...inventories, [fanOutGroupId]: {
          state: "ready", childCount: expectedIds.length, taskIdsHash: sha256(expectedIds)
        } }
      }, updatedAt: now });
    }
  }

  // A caller may deliberately attach a new declaration to a pre-existing group that
  // already contains terminal children. Evaluate once after the declaration and new
  // children are durable so first-success/quorum cannot wait forever for another write.
  if (store.snapshot().workflowTasks.some((task) =>
    task.runId === parentRun.id &&
    task.fanOutGroupId === fanOutGroupId &&
    isTerminalWorkflowTaskStatus(task.status)
  )) {
    evaluateFanoutJoinForGroupOnStore(store, {
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      runId: parentRun.id,
      fanOutGroupId,
      actorId: input.actorId,
      surface: input.surface,
      now
    });
  }

  const settledParentRun = store.snapshot().runs.find((run) => run.id === parentRun.id) ?? parentRun;
  return { parentRun: settledParentRun, fanOutGroupId, contextSnapshotId, items, batchReceipt, batchEvent };
}

export function delegateBatchOnStore(store: BatchDelegationStore, input: DelegateBatchInput): DelegateBatchResult {
  const prepared = prepareDelegateBatchOnStore(store, input);
  const items = input.items.map((item, index) =>
    delegateTaskOnStore(store, delegateBatchChildInput(input, prepared, item, index))
  );
  return finalizeDelegateBatchOnStore(store, input, prepared, items);
}

export interface DelegateBatchRouteStore extends BatchDelegationStore {
  delegateBatch(input: DelegateBatchInput): DelegateBatchResult;
  delegateBatchAtomic?(input: DelegateBatchInput, options?: DelegationEffectOptions): Promise<DelegateBatchResult>;
  ensureReceiptLoadedByIdempotencyKey?(scope: {
    workspaceId: string;
    projectId?: string;
    actorId: string;
    sessionId?: string;
    sessionScope?: "exact" | "any";
    idempotencyKey: string;
  }): Promise<ToolCallReceipt | undefined>;
}

export interface DelegationEffectOptions {
  /** Synchronous ownership/effect fence. Call immediately before each durable phase. */
  beforeEffect?: () => void;
}

/**
 * The fan-out group an idempotent `hub_delegate_batch` replay of `idempotencyKey` will return, or
 * undefined when the key has no batch receipt yet. A replay always rejoins the stored group, even
 * over an explicit `fanOutGroupId`, so a caller that reserves local state named after the group
 * (a fleet manifest) resolves it here before reserving; otherwise every retry of a lost response
 * would reserve under a group the hub then refuses to hand back.
 */
export async function resolveDelegateBatchReplayFanOutGroupId(
  store: Pick<DelegateBatchRouteStore, "snapshot" | "ensureReceiptLoadedByIdempotencyKey">,
  scope: DelegateBatchReplayScope
): Promise<UUID | undefined> {
  const batchReceiptIdempotencyKey = delegateBatchReceiptIdempotencyKey(scope.idempotencyKey);
  if (!batchReceiptIdempotencyKey) return undefined;
  // Same keyed read delegateBatchViaStore performs: the receipts facet is not hydrated on
  // Supabase, so the snapshot scan alone would miss a committed batch.
  const loaded = store.ensureReceiptLoadedByIdempotencyKey
    ? await store.ensureReceiptLoadedByIdempotencyKey({
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        actorId: scope.actorId,
        idempotencyKey: batchReceiptIdempotencyKey
      })
    : undefined;
  return stringField(findDelegateBatchReplayReceipt(store.snapshot(), scope)?.metadata, "fanOutGroupId")
    ?? stringField(loaded?.idempotencyKey === batchReceiptIdempotencyKey ? loaded.metadata : undefined, "fanOutGroupId");
}

export async function delegateBatchViaStore(
  store: DelegateBatchRouteStore,
  input: DelegateBatchInput,
  options: DelegationEffectOptions = {}
): Promise<DelegateBatchResult> {
  // prepareDelegateBatchOnStore is synchronous and resolves the prior batch receipt by scanning
  // the snapshot for its idempotency key. Since the delegation diets stopped hydrating the
  // `receipts` facet (2026-07-25) that scan finds nothing on Supabase, and a retry would mint a
  // fresh fanOutGroupId instead of rejoining its own fan-out — silently splitting a fleet across
  // two groups. Pull that one receipt in by keyed read first; backends that hydrate the whole
  // ledger omit the hook and keep the equivalent scan.
  if (input.idempotencyKey && store.ensureReceiptLoadedByIdempotencyKey) {
    await store.ensureReceiptLoadedByIdempotencyKey({
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId,
      idempotencyKey: `${input.idempotencyKey}:hub_delegate_batch`
    });
  }
  options.beforeEffect?.();
  if (store.delegateBatchAtomic) return store.delegateBatchAtomic(input, options);
  return store.delegateBatch(input);
}

export async function delegateBatchChildrenAtomicallyOnStore(
  store: BatchDelegationStore & {
    delegateTaskAtomic(input: DelegateTaskInput, options?: DelegationEffectOptions): Promise<DelegateTaskResult>;
  },
  input: DelegateBatchInput,
  flushPhase: () => Promise<void>,
  options: DelegationEffectOptions = {}
): Promise<DelegateBatchResult> {
  options.beforeEffect?.();
  const receiptPreparation = prepareDelegateBatchReceiptOnStore(store, input);
  // Phase 1 is receipt-only: its durable idempotency winner owns every lineage
  // field, so no run/event write may race ahead with provisional metadata.
  options.beforeEffect?.();
  await flushPhase();
  options.beforeEffect?.();
  const prepared = materializeDelegateBatchParentOnStore(store, input, receiptPreparation);
  // Phase 2 materializes the authoritative parent and audit event before child
  // RPCs reference either foreign key.
  options.beforeEffect?.();
  await flushPhase();
  const items: DelegateTaskResult[] = [];
  for (const [index, item] of input.items.entries()) {
    options.beforeEffect?.();
    items.push(await store.delegateTaskAtomic(delegateBatchChildInput(input, prepared, item, index), options));
  }
  options.beforeEffect?.();
  return finalizeDelegateBatchOnStore(store, input, prepared, items);
}

export function readDelegatedTaskFromDataset(dataset: HubDataset, input: { workspaceId: UUID; projectId?: UUID; taskId: UUID }): WorkflowTask | undefined {
  return readWorkflowTaskFromDataset(dataset, input);
}
