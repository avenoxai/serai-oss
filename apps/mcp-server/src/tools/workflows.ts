import { authenticateMcpRequest } from "../auth.js";
import {
  buildDelegationBrief,
  buildFleetOverview,
  buildQuestionPacksForActor,
  buildRecipeReadiness,
  currentRecipeVersion,
  delegateTaskStoredGeneration,
  delegationSkillExecutionContext,
  describeWorkflowTaskRecovery,
  exportRecipeManifestProjection,
  enforceContextReadRequirements,
  FLEET_LANE_CATEGORIES,
  FLEET_LANE_ROLES,
  isoInstantToEpochMs,
  listRecipes,
  parseRecipeManifestProjection,
  readSafeEnvelopeTruncation,
  readWorkflowScheduleLease,
  resolveActorAccess,
  resolveRecipe,
  resolveSourceLoadReadRequirements,
  selectDelegationSkillPointers,
  workflowScheduleForListing
} from "@serai/core";
import type { AgentSurface, HubDataset, HubStore, WorkflowTask } from "@serai/core";
import { z } from "zod";
import {
  agentSurfaceSchema,
  authInputSchema,
  compactionArtifactKindSchema,
  governedInvocationInputSchema,
  governedInvocationWithoutRunInputSchema,
  invokeGovernedMcpTool,
  jsonResponse,
  registerTool,
  workflowScheduleStatusSchema,
  workflowScheduleTargetKindSchema,
  workflowTaskKindSchema,
  workflowTaskStatusSchema
} from "../server-context.js";
import { toolInputError } from "../errors.js";
import { mcpToolRefreshSections } from "../refresh-sections.js";

const fleetLaneRoleSchema = z.enum(FLEET_LANE_ROLES);
const fleetLaneCategorySchema = z.enum(FLEET_LANE_CATEGORIES);

// G161: hub_list_workflow_tasks returned full WorkflowTask rows — description, safeInput,
// safeResult and metadata included — with no server-side narrowing, so a busy inbox blew
// past the host's response budget and got truncated mid-row. The compact projection carries
// exactly what an inbox decision needs; `full: true` opts back into the whole row.
export function compactWorkflowTask(task: WorkflowTask): Record<string, unknown> {
  return {
    id: task.id,
    title: task.title,
    status: task.status,
    kind: task.kind,
    ...(task.assignedActorId ? { assignedActorId: task.assignedActorId } : {}),
    ...(task.runId ? { runId: task.runId } : {}),
    updatedAt: task.updatedAt
  };
}

/**
 * Validates the caller's `updatedSince` at the MCP boundary. The narrowing itself now happens
 * inside `listWorkflowTasks` (F4), which takes the raw ISO string — so the parsed number is
 * deliberately discarded at the call site and only the throw path matters there.
 */
export function parseUpdatedSince(value?: string): number | undefined {
  if (value === undefined) return undefined;
  // The same strict, zoned instant rule the store applies, so the boundary never accepts a value
  // (a month name, a date, a zone-less time) whose meaning depends on the host's timezone.
  const parsed = isoInstantToEpochMs(value);
  if (parsed === null) {
    throw new Error(`hub_list_workflow_tasks updatedSince must be an ISO-8601 timestamp with a zone; got ${JSON.stringify(value)}.`);
  }
  return parsed;
}

// T1-8: shared read-authorization for delegation dialogue state. Task/question/guidance
// reads are tenant-internal but actor-private: only the task creator (orchestrator), the
// assigned delegate, or an owner/admin seat may read them. Under token auth the wrapper
// injects the verified actor into input.actorId, so the identity asserted here is bound.
type DelegationTaskView = { id: string; workspaceId: string; actorId: string; assignedActorId?: string };
type RecipeProjectionFormat = "json" | "yaml";

function delegationTaskById(dataset: HubDataset, workspaceId: string | undefined, taskId: string): DelegationTaskView | undefined {
  return dataset.workflowTasks.find((task) => task.id === taskId && (!workspaceId || task.workspaceId === workspaceId));
}

function actorMayReadDelegation(
  dataset: HubDataset,
  input: { workspaceId?: string; actorId?: string },
  task: DelegationTaskView | undefined
): boolean {
  if (!task) return false;
  if (input.actorId && (input.actorId === task.actorId || input.actorId === task.assignedActorId)) return true;
  const access = resolveActorAccess(dataset, input.workspaceId ?? task.workspaceId, input.actorId);
  return access.role === "owner" || access.role === "admin";
}

function assertDelegationReadAccess(
  dataset: HubDataset,
  input: { workspaceId?: string; actorId?: string },
  task: DelegationTaskView | undefined,
  ref: string
): asserts task is DelegationTaskView {
  if (!task) throw new Error(`Workflow task ${ref} not found in scope.`);
  if (actorMayReadDelegation(dataset, input, task)) return;
  throw new Error(
    `Actor ${input.actorId ?? "(unidentified)"} may not read delegation state for task ${ref}: requires the task creator, the assigned delegate, or an owner/admin seat.`
  );
}

function governedWorkflowIdentity(input: {
  workspaceId?: string;
  actorId?: string;
  hubToken?: string;
}): { workspaceId: string; actorId: string } {
  const auth = authenticateMcpRequest(input);
  if (!auth.actorId) throw new Error("actorId is required for governed workflow mutations.");
  return { workspaceId: auth.workspaceId, actorId: auth.actorId };
}

type GovernedMcpResponse = Awaited<ReturnType<typeof invokeGovernedMcpTool>>;

function recordValue(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/**
 * N1-FU1: name the strings the stored-envelope size cap cut on the task this call just wrote.
 * Core records them on the envelope (`truncatedFields`: path, original length, kept length —
 * never content); this lifts them to one top-level `truncation` field so a caller does not have
 * to sniff stored strings for a `...[truncated]` suffix. Only an executed call that actually cut
 * something is rewritten: every other response is returned as the same object, byte for byte.
 *
 * N1-FU1c: a same-key repeat is answered by the governed replay envelope (`replayed: true`, the
 * prior receipt, an output hash — no task), so the task is looked up in the snapshot this
 * process already holds (`replayedTasks`). No lookup result, no field: the replay stays as it is.
 */
function withStoredTruncationReport(
  response: GovernedMcpResponse,
  envelope: "safeInput" | "safeResult" | "batchSafeInput",
  replayedTasks: () => WorkflowTask[] | undefined
): GovernedMcpResponse {
  const text = response.content[0]?.text;
  if (typeof text !== "string") return response;
  let payload: Record<string, unknown> | undefined;
  try {
    payload = recordValue(JSON.parse(text));
  } catch {
    return response;
  }
  if (!payload || payload.decision !== "executed") return response;
  const replayed = payload.replayed === true && typeof payload.outputHash === "string" && payload.task === undefined && payload.items === undefined;
  let stored: WorkflowTask[] | undefined;
  if (replayed) {
    try {
      stored = replayedTasks();
    } catch {
      // The report is advisory: a lookup that cannot be answered leaves the replay untouched.
      return response;
    }
    if (!stored) return response;
  }
  let truncation: Record<string, unknown> | undefined;
  if (envelope === "batchSafeInput") {
    const tasks: unknown[] = stored ?? (Array.isArray(payload.items) ? payload.items : []).map((item) => recordValue(item)?.task);
    const items = tasks.flatMap((entry, index) => {
      const task = recordValue(entry);
      const read = readSafeEnvelopeTruncation(recordValue(task?.safeInput));
      return read.truncated ? [{ index, taskId: task?.id, safeInput: read.fields }] : [];
    });
    if (items.length > 0) truncation = { items };
  } else {
    const task = recordValue(stored ? stored[0] : payload.task);
    const read = readSafeEnvelopeTruncation(recordValue(task?.[envelope]));
    if (read.truncated) truncation = { [envelope]: read.fields };
  }
  if (!truncation) return response;
  // Re-emit through the chokepoint so the added field passes the same redactor and envelope rules.
  return { ...response, content: jsonResponse({ ...payload, truncation }).content };
}

type ReplayScope = { store: { snapshot(): HubDataset }; workspaceId: string; projectId?: string; actorId: string };

function replayScopedTasks(scope: ReplayScope): WorkflowTask[] {
  return (scope.store.snapshot().workflowTasks ?? []).filter((task) =>
    task.workspaceId === scope.workspaceId && (!scope.projectId || !task.projectId || task.projectId === scope.projectId)
  );
}

/**
 * The one task a caller key created. Core binds each delegated task to its caller key
 * (`metadata.delegationIdempotency`), so the match is exact; a key that has been reused across
 * generations names more than one task, and then nothing is reported rather than a guess.
 */
function replayedDelegateTask(tasks: readonly WorkflowTask[], actorId: string, baseKey: string | undefined): WorkflowTask | undefined {
  if (!baseKey) return undefined;
  const family = tasks.filter((task) => task.actorId === actorId && delegateTaskStoredGeneration(task)?.baseKey === baseKey);
  return family.length === 1 ? family[0] : undefined;
}

function replayedDelegateTasks(scope: ReplayScope, baseKeys: ReadonlyArray<string | undefined>): WorkflowTask[] | undefined {
  const tasks = replayScopedTasks(scope);
  const resolved = baseKeys.map((baseKey) => replayedDelegateTask(tasks, scope.actorId, baseKey));
  // All or nothing: a partial batch list would read as "the other children were not cut".
  return resolved.length > 0 && resolved.every((task): task is WorkflowTask => task !== undefined) ? resolved : undefined;
}

function recipeSourceFormat(source: string | undefined, format: RecipeProjectionFormat | undefined): RecipeProjectionFormat | "object" {
  if (!source) return "object";
  if (format) return format;
  return source.trimStart().startsWith("{") ? "json" : "yaml";
}

/** workflows domain tools — registerTool() calls extracted verbatim from the pre-split index.ts. */
export function registerWorkflowsTools(): void {


registerTool(
  "hub_list_recipes",
  "List governed capability recipes in scope with their current readiness.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    surface: agentSurfaceSchema.default("mcp"),
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = authenticateMcpRequest(input);
    if (!auth.actorId) throw new Error("hub_list_recipes requires an actor (pass actorId or a hub token bound to an actor).");
    const actorId = auth.actorId;
    const snapshot = handlerContext.store.snapshot();
    const recipes = listRecipes(snapshot, { workspaceId: auth.workspaceId, projectId: input.projectId }).map((recipe) => {
      const version = currentRecipeVersion(snapshot, recipe);
      const readiness = version
        ? buildRecipeReadiness({
            dataset: snapshot,
            workspaceId: auth.workspaceId,
            projectId: input.projectId,
            actorId,
            surface: input.surface as AgentSurface,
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
    });
    return jsonResponse({ recipes });
  }
);


registerTool(
  "hub_validate_recipe",
  "Validate a Serai recipe manifest from object, JSON, or YAML without importing it.",
  {
    manifest: z.unknown().optional(),
    source: z.string().optional(),
    format: z.enum(["json", "yaml"]).optional().default("json"),
    ...authInputSchema
  },
  async (input, handlerContext) => {
    authenticateMcpRequest(input);
    if ((input.source === undefined) === (input.manifest === undefined)) {
      throw toolInputError("hub_validate_recipe requires exactly one of manifest or source.");
    }
    const manifest = input.source !== undefined
      ? parseRecipeManifestProjection(input.source, input.format)
      : input.manifest;
    return jsonResponse(handlerContext.store.validateRecipe({ manifest }));
  }
);


registerTool(
  "hub_import_recipe",
  "Import a Serai recipe manifest into the authenticated workspace/project scope. Internal hub write; returns the core import receipt and version record.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    recipeId: z.string().optional(),
    resourceId: z.string().optional(),
    manifest: z.unknown().optional(),
    source: z.string().optional(),
    format: z.enum(["json", "yaml"]).optional(),
    publish: z.boolean().optional(),
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = authenticateMcpRequest(input);
    if (!auth.actorId) throw new Error("hub_import_recipe requires an actor (pass actorId or a hub token bound to an actor).");
    if (input.source === undefined && input.manifest === undefined) {
      throw new Error("hub_import_recipe requires manifest or source.");
    }
    const sourceFormat = recipeSourceFormat(input.source, input.format);
    const manifest = input.source ? parseRecipeManifestProjection(input.source, input.format) : input.manifest;
    return jsonResponse(handlerContext.store.importRecipe({
      workspaceId: auth.workspaceId,
      projectId: input.projectId,
      actorId: auth.actorId,
      recipeId: input.recipeId ?? input.resourceId,
      manifest,
      sourceFormat,
      publish: input.publish === true
    }));
  }
);


registerTool(
  "hub_export_recipe",
  "Export the current or requested recipe version as JSON or YAML from the authenticated workspace/project scope.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    recipeId: z.string().optional(),
    resourceId: z.string().optional(),
    slug: z.string().optional(),
    name: z.string().optional(),
    versionId: z.string().optional(),
    parentVersion: z.string().optional(),
    format: z.enum(["json", "yaml"]).optional(),
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = authenticateMcpRequest(input);
    const snapshot = handlerContext.store.snapshot();
    const recipeId = input.recipeId || input.resourceId;
    const slug = input.slug || input.name;
    if (!recipeId && !slug) {
      throw new Error("hub_export_recipe requires recipeId (or resourceId) or slug (or name) for a recipe in scope.");
    }
    const recipe = resolveRecipe(snapshot, {
      workspaceId: auth.workspaceId,
      projectId: input.projectId,
      recipeId,
      slug
    });
    if (!recipe) throw new Error("Recipe not found in scope.");
    const version = currentRecipeVersion(snapshot, recipe, input.versionId ?? input.parentVersion);
    if (!version) throw new Error("Recipe has no version to export.");
    const format = input.format ?? "json";
    return jsonResponse({ format, projection: exportRecipeManifestProjection(version.manifest, format) });
  }
);


registerTool(
  "hub_plan_recipe_run",
  "Create a governed recipe run plan and run timeline events. The hub does not execute recipe steps.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    surface: agentSurfaceSchema.default("mcp"),
    recipeId: z.string().optional(),
    slug: z.string().optional(),
    versionId: z.string().optional(),
    paramValues: z.record(z.unknown()).optional(),
    ...governedInvocationInputSchema,
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = governedWorkflowIdentity(input);
    return invokeGovernedMcpTool({ ...input, ...auth }, "hub.plan_recipe_run", {
      projectId: input.projectId,
      surface: input.surface as AgentSurface,
      sessionId: input.sessionId,
      recipeId: input.recipeId,
      slug: input.slug,
      versionId: input.versionId,
      paramValues: input.paramValues,
      idempotencyKey: input.idempotencyKey
    });
  }
);


registerTool(
  "hub_load_sources",
  "Discover loadable Serai sources for delegation: recipes, skills, schedules, tasks, prior runs, diagnostics, and compaction artifacts.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    source: z.string().optional(),
    kinds: z.array(z.enum(["recipe", "skill", "workflow-task", "workflow-schedule", "run", "diagnostics", "compaction-artifact"])).optional(),
    limit: z.number().optional().default(20),
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = authenticateMcpRequest(input);
    const requirements = resolveSourceLoadReadRequirements(input.kinds, mcpToolRefreshSections("hub_load_sources", input));
    const originBackend = (handlerContext.store as HubStore & { readSourceBackendKind?: HubStore["capabilities"]["backendKind"] })
      .readSourceBackendKind ?? handlerContext.store.capabilities.backendKind;
    const hydration = enforceContextReadRequirements(handlerContext.dataset, requirements, originBackend,
      { workspaceId: auth.workspaceId, projectId: input.projectId });
    const result = handlerContext.store.loadSources({
      workspaceId: auth.workspaceId,
      projectId: input.projectId,
      actorId: auth.actorId,
      source: input.source,
      kinds: input.kinds,
      limit: input.limit
    });
    return jsonResponse({ ...result, hydration, ...(hydration.status === "degraded" ? { degraded: true } : {}) });
  }
);


registerTool(
  "hub_delegate_task",
  "Create a governed async delegation task assigned to an external agent/surface/provider adapter.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    surface: agentSurfaceSchema.default("mcp"),
    instructions: z.string(),
    source: z.string().optional(),
    runId: z.string().optional(),
    assignedActorId: z.string().optional(),
    assignedSurface: agentSurfaceSchema.optional(),
    providerAdapter: z.string().optional(),
    laneRole: fleetLaneRoleSchema.optional(),
    fleetCategory: fleetLaneCategorySchema.optional(),
    laneClaims: z.array(z.string()).optional(),
    dependsOn: z.array(z.string().min(1)).optional(),
    targetToolName: z.string().optional(),
    targetRecipeId: z.string().optional(),
    targetWorkflowId: z.string().optional(),
    context: z.record(z.unknown()).optional(),
    sourceReceiptIds: z.array(z.string()).optional(),
    requiresApproval: z.boolean().optional(),
    approvalReason: z.string().optional(),
    metadata: z.record(z.unknown()).optional(),
    ...governedInvocationWithoutRunInputSchema,
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = governedWorkflowIdentity(input);
    return withStoredTruncationReport(await invokeGovernedMcpTool({ ...input, ...auth }, "hub.delegate_task", {
      projectId: input.projectId,
      surface: input.surface as AgentSurface,
      instructions: input.instructions,
      source: input.source,
      runId: input.runId,
      assignedActorId: input.assignedActorId,
      assignedSurface: input.assignedSurface as AgentSurface | undefined,
      providerAdapter: input.providerAdapter,
      laneRole: input.laneRole,
      fleetCategory: input.fleetCategory,
      laneClaims: input.laneClaims,
      dependsOn: input.dependsOn,
      targetToolName: input.targetToolName,
      targetRecipeId: input.targetRecipeId,
      targetWorkflowId: input.targetWorkflowId,
      context: input.context,
      sourceReceiptIds: input.sourceReceiptIds,
      idempotencyKey: input.idempotencyKey,
      requiresApproval: input.requiresApproval,
      approvalReason: input.approvalReason,
      metadata: input.metadata
    }), "safeInput", () => replayedDelegateTasks({ ...auth, projectId: input.projectId, store: handlerContext.store }, [input.idempotencyKey]));
  }
);


registerTool(
  "hub_delegate_batch",
  "Fan out N governed child tasks under ONE parent run with a shared contextSnapshotId (P3.R1). The hub links + stores + audits the fan-out; the calling agent's own Task/Workflow concurrency spawns and merges the children. Children inherit the parent's already-compiled frame by reference — no per-child re-compile.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    surface: agentSurfaceSchema.default("mcp"),
    runId: z.string().optional(),
    contextSnapshotId: z.string().optional(),
    fanOutGroupId: z.string().optional(),
    joinPolicy: z.union([z.literal("all"), z.literal("first-success"), z.string().regex(/^quorum:[1-9]\d*$/)]).optional(),
    requireFleetVerification: z.boolean().optional().describe('Durable success gate; requires joinPolicy "all".'),
    items: z
      .array(
        z.object({
          instructions: z.string(),
          source: z.string().optional(),
          assignedActorId: z.string().optional(),
          assignedSurface: agentSurfaceSchema.optional(),
          providerAdapter: z.string().optional(),
          laneRole: fleetLaneRoleSchema.optional(),
          fleetCategory: fleetLaneCategorySchema.optional(),
          laneClaims: z.array(z.string()).optional(),
          dependsOn: z.array(z.string().min(1)).optional(),
          targetToolName: z.string().optional(),
          targetRecipeId: z.string().optional(),
          targetWorkflowId: z.string().optional(),
          context: z.record(z.unknown()).optional(),
          sourceReceiptIds: z.array(z.string()).optional(),
          requiresApproval: z.boolean().optional(),
          approvalReason: z.string().optional(),
          metadata: z.record(z.unknown()).optional()
        })
      )
      .min(1)
      .max(50),
    metadata: z.record(z.unknown()).optional(),
    ...governedInvocationWithoutRunInputSchema,
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = governedWorkflowIdentity(input);
    return withStoredTruncationReport(await invokeGovernedMcpTool({ ...input, ...auth }, "hub.delegate_batch", {
      projectId: input.projectId,
      surface: input.surface as AgentSurface,
      runId: input.runId,
      contextSnapshotId: input.contextSnapshotId,
      fanOutGroupId: input.fanOutGroupId,
      joinPolicy: input.joinPolicy,
      requireFleetVerification: input.requireFleetVerification,
      idempotencyKey: input.idempotencyKey,
      items: input.items.map((item: Record<string, unknown>) => ({
        instructions: item.instructions as string,
        source: item.source as string | undefined,
        assignedActorId: item.assignedActorId as string | undefined,
        assignedSurface: item.assignedSurface as AgentSurface | undefined,
        providerAdapter: item.providerAdapter as string | undefined,
        laneRole: item.laneRole as string | undefined,
        fleetCategory: item.fleetCategory as string | undefined,
        laneClaims: item.laneClaims as string[] | undefined,
        dependsOn: item.dependsOn as string[] | undefined,
        targetToolName: item.targetToolName as string | undefined,
        targetRecipeId: item.targetRecipeId as string | undefined,
        targetWorkflowId: item.targetWorkflowId as string | undefined,
        context: item.context as Record<string, unknown> | undefined,
        sourceReceiptIds: item.sourceReceiptIds as string[] | undefined,
        requiresApproval: item.requiresApproval as boolean | undefined,
        approvalReason: item.approvalReason as string | undefined,
        metadata: item.metadata as Record<string, unknown> | undefined
      })),
      metadata: input.metadata
    }), "batchSafeInput", () => replayedDelegateTasks(
      { ...auth, projectId: input.projectId, store: handlerContext.store },
      // Children carry no key of their own on this tool: core derives `<batch key>:item-<index>`.
      input.items.map((_item: unknown, index: number) => input.idempotencyKey ? `${input.idempotencyKey}:item-${index}` : undefined)
    ));
  }
);


registerTool(
  "hub_get_workflow_task",
  "Read workflow task status and any linked delegation record. Readable by the task creator, the assigned delegate, or an owner/admin seat.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    taskId: z.string(),
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = authenticateMcpRequest(input);
    const scopedInput = { ...input, workspaceId: auth.workspaceId, actorId: auth.actorId };
    const task = handlerContext.store.readWorkflowTask(scopedInput);
    assertDelegationReadAccess(handlerContext.dataset, scopedInput, task, input.taskId);
    return jsonResponse({
      task,
      recovery: describeWorkflowTaskRecovery(handlerContext.store.snapshot(), task, { capabilities: handlerContext.sourceBackendCapabilities ?? handlerContext.store.capabilities }),
      // Scope the delegation lookup to the authorized task's workspace — the raw
      // taskId match alone could surface another workspace's delegation record.
      delegation: handlerContext.store
        .snapshot()
        .delegationRecords.find((record) => record.taskId === task.id && record.workspaceId === task.workspaceId)
    });
  }
);


registerTool(
  "hub_join_fanout",
  "Collect every child of a fan-out group and its receipt. The join evaluates unsettled declared groups against their complete child evidence and may cancel first-success siblings and close the parent under its declared contract. Settled declared groups return their immutable decision and winners; undeclared legacy joins collect terminal children and store the joinPolicy label without interpreting it. requireFleetVerification rejects the join unless every successful writable executor has an approving verifier; failed or blocked verification fails closed. That join-time check reads current verifier evidence and never changes the original declaration; declare requireFleetVerification with joinPolicy all at batch creation to gate parent success on verification.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    runId: z.string(),
    fanOutGroupId: z.string(),
    joinPolicy: z
      .union([z.literal("all"), z.literal("first-success"), z.string().regex(/^quorum:\d+$/, "quorum policy must be quorum:N")])
      .default("all"),
    requireFleetVerification: z.boolean().optional().default(false),
    ...governedInvocationWithoutRunInputSchema,
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = governedWorkflowIdentity(input);
    return invokeGovernedMcpTool({ ...input, ...auth }, "hub.join_fanout", {
      projectId: input.projectId,
      runId: input.runId,
      fanOutGroupId: input.fanOutGroupId,
      joinPolicy: input.joinPolicy,
      requireFleetVerification: input.requireFleetVerification,
      idempotencyKey: input.idempotencyKey
    });
  }
);


registerTool(
  "hub_fleet_lane_status",
  "Read-only fleet lane rollup for desktop agents: groups delegation lanes by fan-out/run/task, summarizes lane completion, quietness, questions, and fleet verifier readiness.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    key: z.string().optional(),
    fanOutGroupId: z.string().optional(),
    runId: z.string().optional(),
    taskId: z.string().optional(),
    now: z.string().optional(),
    quietAfterMinutes: z.number().int().positive().optional(),
    settledLimit: z.number().int().nonnegative().optional().default(50),
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = authenticateMcpRequest(input);
    const snapshot = handlerContext.store.snapshot();
    const now = input.now ?? new Date().toISOString();
    const overview = buildFleetOverview({
      workspaceId: auth.workspaceId,
      projectId: input.projectId,
      actors: snapshot.actors,
      questionPacks: buildQuestionPacksForActor(snapshot, { workspaceId: auth.workspaceId, projectId: input.projectId, actorId: auth.actorId, now }),
      tasks: snapshot.workflowTasks.filter((task) => actorMayReadDelegation(snapshot, { workspaceId: auth.workspaceId, actorId: auth.actorId }, task)),
      delegations: snapshot.delegationRecords,
      messages: snapshot.delegationMessages.filter((message) => actorMayReadDelegation(snapshot, { workspaceId: auth.workspaceId, actorId: auth.actorId }, delegationTaskById(snapshot, message.workspaceId, message.taskId))),
      runs: snapshot.runs,
      runEvents: snapshot.runEvents,
      declarationActorId: auth.actorId ?? null,
      now,
      quietAfterMinutes: input.quietAfterMinutes,
      settledLimit: input.settledLimit
    });
    const groups = [...overview.active, ...overview.settled].filter((group) => {
      if (input.key && group.key !== input.key) return false;
      if (input.fanOutGroupId && group.fanOutGroupId !== input.fanOutGroupId) return false;
      if (input.runId && group.runId !== input.runId) return false;
      if (input.taskId && !group.lanes.some((lane) => lane.taskId === input.taskId)) return false;
      return true;
    });
    return jsonResponse({
      generatedAt: overview.generatedAt,
      quietAfterMinutes: overview.quietAfterMinutes,
      stats: overview.stats,
      filters: {
        key: input.key,
        fanOutGroupId: input.fanOutGroupId,
        runId: input.runId,
        taskId: input.taskId
      },
      groups
    });
  }
);


registerTool(
  "hub_complete_workflow_task",
  "Write a terminal result for a claimed workflow task after approval gates are satisfied and no pending blocking questions remain.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    taskId: z.string(),
    claimToken: z.string().optional(),
    status: z.enum(["succeeded", "failed", "blocked"]).optional().default("succeeded"),
    safeResult: z.record(z.unknown()).optional(),
    error: z.string().optional(),
    ...governedInvocationInputSchema,
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = governedWorkflowIdentity(input);
    return withStoredTruncationReport(await invokeGovernedMcpTool({ ...input, ...auth }, "hub.complete_workflow_task", {
      projectId: input.projectId,
      taskId: input.taskId,
      claimToken: input.claimToken,
      status: input.status,
      safeResult: input.safeResult,
      error: input.error
    }), "safeResult", () => {
      // The replay matched this actor, key and input hash, and the input names the task.
      const task = replayScopedTasks({ ...auth, projectId: input.projectId, store: handlerContext.store }).find((item) => item.id === input.taskId);
      return task ? [task] : undefined;
    });
  }
);


registerTool(
  "hub_cancel_workflow_task",
  "Cancel a pending or claimed workflow task and write a cancellation receipt.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    taskId: z.string(),
    claimToken: z.string().optional(),
    reason: z.string().optional(),
    ...governedInvocationInputSchema,
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = governedWorkflowIdentity(input);
    return invokeGovernedMcpTool({ ...input, ...auth }, "hub.cancel_workflow_task", {
      projectId: input.projectId,
      taskId: input.taskId,
      claimToken: input.claimToken,
      reason: input.reason
    });
  }
);


registerTool(
  "hub_claim_workflow_task",
  "Claim an assigned workflow task before acting. Returns a claim token and lease; terminal complete/cancel calls must include that token.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    taskId: z.string(),
    leaseSeconds: z.number().optional(),
    ...governedInvocationInputSchema,
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = governedWorkflowIdentity(input);
    return invokeGovernedMcpTool({ ...input, ...auth }, "hub.claim_workflow_task", {
      projectId: input.projectId,
      taskId: input.taskId,
      leaseSeconds: input.leaseSeconds
    });
  }
);


registerTool(
  "hub_list_workflow_tasks",
  "List the workflow tasks assigned to an actor, scoped by status (P3.R3) — the claimable inbox. A worker agent pulls its own queue (default status waiting_agent), claims a task via hub_claim_workflow_task, then completes or cancels with the returned claim token. Returns a COMPACT projection (id, title, status, kind, assignedActorId, updatedAt, runId) by default; pass full:true for the whole row including description/safeInput/safeResult/metadata. Narrow server-side with text (title/description substring), source (task kind), and updatedSince. Scoped by assignedActorId AND status[], distinct from hub_list_workflow_schedules (which lists schedules + recent tasks by workspace/project only).",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    assignedActorId: z.string().optional(),
    status: z.array(workflowTaskStatusSchema).optional().default(["waiting_agent"]),
    // G161: server-side narrowing. Without these the caller had to pull every full row and
    // filter client-side, and a host truncation could silently cut the row it needed.
    text: z.string().optional(),
    source: z.array(workflowTaskKindSchema).optional(),
    updatedSince: z.string().optional(),
    full: z.boolean().optional().default(false),
    limit: z.number().optional().default(20),
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = authenticateMcpRequest(input);
    const scopedInput = { ...input, workspaceId: auth.workspaceId, actorId: auth.actorId };
    // T1-8: the inbox is the AUTHENTICATED actor's by default. Reading another actor's
    // queue is an explicit owner/admin inspection, never a free same-workspace read.
    const inboxActorId = input.assignedActorId ?? auth.actorId;
    if (!inboxActorId) {
      throw new Error("hub_list_workflow_tasks requires an authenticated actorId or an explicit assignedActorId.");
    }
    if (input.assignedActorId && input.assignedActorId !== auth.actorId) {
      const access = resolveActorAccess(handlerContext.store.snapshot(), auth.workspaceId, auth.actorId);
      if (access.role !== "owner" && access.role !== "admin") {
        throw new Error(
          `Actor ${auth.actorId ?? "(unidentified)"} may not list another actor's task inbox: requires an owner/admin seat.`
        );
      }
    }
    parseUpdatedSince(input.updatedSince);
    // The authoritative store applies all narrowing BEFORE its own limit. Ask it for the full
    // matched set so `matched`/`omitted` remain honest beyond the store's default page of 50.
    const matched = handlerContext.store.listWorkflowTasks({
      workspaceId: scopedInput.workspaceId,
      projectId: input.projectId,
      assignedActorId: inboxActorId,
      status: input.status,
      text: input.text,
      source: input.source,
      updatedSince: input.updatedSince,
      limit: Number.MAX_SAFE_INTEGER
    });
    const limit = Math.max(0, Math.floor(input.limit ?? 20));
    const page = matched.slice(0, limit);
    return jsonResponse({
      tasks: page.map((task) => ({ ...(input.full ? task : compactWorkflowTask(task)),
        recovery: describeWorkflowTaskRecovery(handlerContext.store.snapshot(), task, { capabilities: handlerContext.sourceBackendCapabilities ?? handlerContext.store.capabilities })
      })),
      projection: input.full ? "full" : "compact",
      matched: matched.length,
      omitted: Math.max(0, matched.length - page.length)
    });
  }
);


registerTool(
  "hub_list_workflow_schedules",
  "List governed workflow schedules and recent task rows in scope.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    status: workflowScheduleStatusSchema.optional(),
    limit: z.number().optional().default(20),
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = authenticateMcpRequest(input);
    const snapshot = handlerContext.store.snapshot();
    // Same clamp as hub_list_workflow_tasks and the store's schedule listing: a negative limit
    // is an empty page, not slice(0, -n) (everything but the last n rows).
    // `?? 20` is the declared default again, for a caller that reaches the handler without the
    // schema's default applied: Math.floor(undefined) is NaN, and slice(0, NaN) is an empty page.
    const taskLimit = Math.max(0, Math.floor(input.limit ?? 20));
    return jsonResponse({
      // A listing never carries a schedule's run claim token, whoever asks.
      schedules: handlerContext.store.listWorkflowSchedules({
        workspaceId: auth.workspaceId,
        projectId: input.projectId,
        status: input.status,
        limit: input.limit
      }).map((schedule) => ({ ...workflowScheduleForListing(schedule),
        lease: readWorkflowScheduleLease(schedule, { capabilities: handlerContext.sourceBackendCapabilities ?? handlerContext.store.capabilities })
      })),
      // Same readership as hub_get_workflow_task: creator, assigned delegate, or owner/admin.
      tasks: snapshot.workflowTasks
        .filter((task) => task.workspaceId === auth.workspaceId && (!input.projectId || !task.projectId || task.projectId === input.projectId))
        .filter((task) => actorMayReadDelegation(snapshot, { workspaceId: auth.workspaceId, actorId: auth.actorId }, task))
        .slice(0, taskLimit)
        .map((task) => ({ ...task, recovery: describeWorkflowTaskRecovery(snapshot, task, { capabilities: handlerContext.sourceBackendCapabilities ?? handlerContext.store.capabilities }) }))
    });
  }
);


registerTool(
  "hub_create_workflow_schedule",
  "Create a governed schedule whose due runs use the same receipts, approvals, and run timeline as manual runs.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    surface: agentSurfaceSchema.default("mcp"),
    name: z.string(),
    description: z.string().optional(),
    targetKind: workflowScheduleTargetKindSchema.default("recipe"),
    scope: z.enum(["project", "workspace"]).default("project"),
    targetRecipeId: z.string().optional(),
    targetRecipeSlug: z.string().optional(),
    targetToolName: z.string().optional(),
    targetWorkflowId: z.string().optional(),
    targetOperationId: z.string().optional(),
    paramValues: z.record(z.unknown()).optional(),
    toolInput: z.record(z.unknown()).optional(),
    intervalMinutes: z.number().optional(),
    timezone: z.string().optional(),
    nextRunAt: z.string(),
    metadata: z.record(z.unknown()).optional(),
    ...governedInvocationInputSchema,
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = governedWorkflowIdentity(input);
    return invokeGovernedMcpTool({ ...input, ...auth }, "hub.create_workflow_schedule", {
      projectId: input.projectId,
      surface: input.surface as AgentSurface,
      name: input.name,
      description: input.description,
      targetKind: input.targetKind,
      scope: input.scope,
      targetRecipeId: input.targetRecipeId,
      targetRecipeSlug: input.targetRecipeSlug,
      targetToolName: input.targetToolName,
      targetWorkflowId: input.targetWorkflowId,
      targetOperationId: input.targetOperationId,
      paramValues: input.paramValues,
      toolInput: input.toolInput,
      intervalMinutes: input.intervalMinutes,
      timezone: input.timezone,
      nextRunAt: input.nextRunAt,
      idempotencyKey: input.idempotencyKey,
      metadata: input.metadata
    });
  }
);


registerTool(
  "hub_pause_workflow_schedule",
  "Pause or resume a governed workflow schedule.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    scheduleId: z.string(),
    paused: z.boolean().optional().default(true),
    ...governedInvocationInputSchema,
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = governedWorkflowIdentity(input);
    return invokeGovernedMcpTool({ ...input, ...auth }, "hub.pause_workflow_schedule", {
      projectId: input.projectId,
      scheduleId: input.scheduleId,
      paused: input.paused
    });
  }
);


registerTool(
  "hub_run_workflow_schedule_now",
  "Run a schedule immediately using an idempotency key and the normal governed execution path.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    surface: agentSurfaceSchema.default("mcp"),
    scheduleId: z.string(),
    dueAt: z.string().optional(),
    ...governedInvocationInputSchema,
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = governedWorkflowIdentity(input);
    return invokeGovernedMcpTool({ ...input, ...auth }, "hub.run_workflow_schedule_now", {
      projectId: input.projectId,
      surface: input.surface as AgentSurface,
      scheduleId: input.scheduleId,
      dueAt: input.dueAt,
      idempotencyKey: input.idempotencyKey
    });
  }
);


registerTool(
  "hub_run_due_workflow_schedules",
  "Materialize a claimable task for every workflow schedule whose nextRunAt is due (P4.R2). Pass `now` for determinism. This is a PASSIVE worker — drive it on a cadence from a HOST process such as a systemd .timer, pg_cron, or a Claude Code ScheduleWakeup, never from inside packages/core. Cross-process durability needs SERAI_STORE_PATH or the SUPABASE env, since the default runtime store is in-memory.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    surface: agentSurfaceSchema.default("mcp"),
    now: z.string().optional(),
    ...governedInvocationInputSchema,
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = governedWorkflowIdentity(input);
    return invokeGovernedMcpTool({ ...input, ...auth }, "hub.run_due_workflow_schedules", {
      projectId: input.projectId,
      surface: input.surface as AgentSurface,
      now: input.now
    });
  }
);


registerTool(
  "hub_create_compaction_artifact",
  "Create a redacted compaction artifact from run events and receipts, with source receipt citations.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    surface: agentSurfaceSchema.default("mcp"),
    kind: compactionArtifactKindSchema.default("run-summary"),
    title: z.string(),
    summary: z.string(),
    runId: z.string().optional(),
    sourceRunId: z.string().optional(),
    sourceEventIds: z.array(z.string()).optional(),
    sourceReceiptIds: z.array(z.string()).optional(),
    content: z.record(z.unknown()).optional(),
    metadata: z.record(z.unknown()).optional(),
    ...governedInvocationWithoutRunInputSchema,
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = governedWorkflowIdentity(input);
    return invokeGovernedMcpTool({ ...input, ...auth }, "hub.create_compaction_artifact", {
      projectId: input.projectId,
      surface: input.surface as AgentSurface,
      kind: input.kind,
      title: input.title,
      summary: input.summary,
      sessionId: input.sessionId,
      runId: input.runId,
      sourceRunId: input.sourceRunId,
      sourceEventIds: input.sourceEventIds,
      sourceReceiptIds: input.sourceReceiptIds,
      content: input.content,
      idempotencyKey: input.idempotencyKey,
      metadata: input.metadata
    });
  }
);


// ---- Delegation bridge dialogue (ADR delegation-bridge.v1) -------------------
// MCP exposes the NON-blocking halves only: an MCP client cannot hold a tool call
// open as a long-poll, so the delegate posts (hub_ask_delegation_question) and
// re-checks between turns (hub_check_delegation_answer). The blocking loops live
// on the CLI (`hub task ask --wait`, `hub task watch`).


registerTool(
  "hub_ask_delegation_question",
  "Post a mid-flight question from a delegate to its orchestrator (non-blocking call). Set blocking true only with a proposed default and TTL; task completion then waits for answer or expiry. Poll hub_check_delegation_answer for the resolution.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    surface: agentSurfaceSchema.default("mcp"),
    taskId: z.string(),
    question: z.string(),
    options: z.array(z.string()).optional(),
    proposedDefault: z.string().optional(),
    blocking: z.boolean().optional(),
    ttlMinutes: z.number().positive().optional(),
    metadata: z.record(z.unknown()).optional(),
    ...governedInvocationInputSchema,
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = governedWorkflowIdentity(input);
    return invokeGovernedMcpTool({ ...input, ...auth }, "hub.ask_delegation_question", {
      projectId: input.projectId,
      surface: input.surface as AgentSurface,
      taskId: input.taskId,
      body: input.question,
      options: input.options,
      proposedDefault: input.proposedDefault,
      blocking: input.blocking,
      ttlMinutes: input.ttlMinutes,
      idempotencyKey: input.idempotencyKey,
      metadata: input.metadata
    });
  }
);


registerTool(
  "hub_check_delegation_answer",
  "Read a delegation question's current state (the poll half of ask). A pending question past its TTL reads as expired — the asker has contractually proceeded with its proposed default.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    messageId: z.string(),
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = authenticateMcpRequest(input);
    const scopedInput = { ...input, workspaceId: auth.workspaceId, actorId: auth.actorId };
    const message = handlerContext.store.readDelegationMessage({
      workspaceId: auth.workspaceId,
      projectId: input.projectId,
      messageId: input.messageId,
      now: new Date().toISOString()
    });
    if (message) {
      // T1-8: dialogue state is private to the delegation's participants.
      assertDelegationReadAccess(handlerContext.dataset, scopedInput, delegationTaskById(handlerContext.dataset, message.workspaceId, message.taskId), message.taskId);
    }
    return jsonResponse({ message });
  }
);


registerTool(
  "hub_answer_delegation_question",
  "Answer a delegate's pending question. Separation of duties is enforced by owner identity: a same-owner answer requires ownerOverride and is marked on the receipt. Shared actor identity in a solo-operator fleet is not treated as proof that the delegate answered itself. Requires write privilege (editor or above).",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    surface: agentSurfaceSchema.default("mcp"),
    messageId: z.string(),
    answer: z.string(),
    decidedBy: z.string().optional(),
    ownerOverride: z.boolean().optional(),
    reason: z.string().optional(),
    ...governedInvocationInputSchema,
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = governedWorkflowIdentity(input);
    return invokeGovernedMcpTool({ ...input, ...auth }, "hub.answer_delegation_question", {
      projectId: input.projectId,
      surface: input.surface as AgentSurface,
      messageId: input.messageId,
      answer: input.answer,
      decidedBy: input.decidedBy,
      ownerOverride: input.ownerOverride,
      reason: input.reason
    });
  }
);


registerTool(
  "hub_advise_delegation",
  "Issue unsolicited mid-flight guidance to a delegation. The task creator (orchestrator) or any write-privileged seat may advise; the assigned delegate acknowledges at its next checkpoint.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    surface: agentSurfaceSchema.default("mcp"),
    taskId: z.string(),
    guidance: z.string(),
    decidedBy: z.string().optional(),
    metadata: z.record(z.unknown()).optional(),
    ...governedInvocationInputSchema,
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = governedWorkflowIdentity(input);
    return invokeGovernedMcpTool({ ...input, ...auth }, "hub.advise_delegation", {
      projectId: input.projectId,
      surface: input.surface as AgentSurface,
      taskId: input.taskId,
      body: input.guidance,
      decidedBy: input.decidedBy,
      idempotencyKey: input.idempotencyKey,
      metadata: input.metadata
    });
  }
);


registerTool(
  "hub_acknowledge_delegation_guidance",
  "Acknowledge pending guidance as the assigned delegate (only it may ack), optionally with a note recorded in the message metadata.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    surface: agentSurfaceSchema.default("mcp"),
    messageId: z.string(),
    note: z.string().optional(),
    ...governedInvocationInputSchema,
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = governedWorkflowIdentity(input);
    return invokeGovernedMcpTool({ ...input, ...auth }, "hub.acknowledge_delegation_guidance", {
      projectId: input.projectId,
      surface: input.surface as AgentSurface,
      messageId: input.messageId,
      note: input.note
    });
  }
);


registerTool(
  "hub_note_delegation_progress",
  "Post a milestone progress note onto the delegation run timeline (run event only — no message row, no receipt). Notes inform the orchestrator's watch payload but never wake it on their own.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    surface: agentSurfaceSchema.default("mcp"),
    taskId: z.string(),
    note: z.string(),
    ...governedInvocationInputSchema,
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = governedWorkflowIdentity(input);
    return invokeGovernedMcpTool({ ...input, ...auth }, "hub.note_delegation_progress", {
      projectId: input.projectId,
      surface: input.surface as AgentSurface,
      taskId: input.taskId,
      note: input.note,
      idempotencyKey: input.idempotencyKey
    });
  }
);


registerTool(
  "hub_list_delegation_messages",
  "List delegation dialogue messages in scope (default: pending only, oldest first). Filter by task, run, delegation, kind, or status; pending questions past their TTL read as expired.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    taskId: z.string().optional(),
    runId: z.string().optional(),
    delegationId: z.string().optional(),
    kind: z.enum(["question", "guidance"]).optional(),
    status: z.array(z.enum(["pending", "answered", "acknowledged", "expired"])).optional(),
    limit: z.number().optional(),
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = authenticateMcpRequest(input);
    const scopedInput = { ...input, workspaceId: auth.workspaceId, actorId: auth.actorId };
    const result = handlerContext.store.listDelegationMessages({
      workspaceId: auth.workspaceId,
      projectId: input.projectId,
      taskId: input.taskId,
      runId: input.runId,
      delegationId: input.delegationId,
      kind: input.kind,
      status: input.status,
      limit: input.limit,
      now: new Date().toISOString()
    });
    // T1-8: a list never throws — it silently drops messages whose delegation the caller
    // may not read (creator, assigned delegate, or owner/admin per task).
    const readableByTask = new Map<string, boolean>();
    const messages = result.messages.filter((message) => {
      const cached = readableByTask.get(message.taskId);
      if (cached !== undefined) return cached;
      const readable = actorMayReadDelegation(handlerContext.dataset, scopedInput, delegationTaskById(handlerContext.dataset, message.workspaceId, message.taskId));
      readableByTask.set(message.taskId, readable);
      return readable;
    });
    return jsonResponse({ ...result, messages,
      questionPacks: buildQuestionPacksForActor(handlerContext.dataset, { workspaceId: auth.workspaceId, projectId: input.projectId, actorId: auth.actorId,
        now: new Date().toISOString(), messages })
    });
  }
);


registerTool(
  "hub_build_delegation_brief",
  "Render the protocol brief for a delegated task — the markdown the orchestrator hands the spawned delegate (task, lane claims, and the exact hub commands for ask/note/ack/complete).",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    taskId: z.string(),
    defaultTtlMinutes: z.number().positive().optional(),
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = authenticateMcpRequest(input);
    const scopedInput = { ...input, workspaceId: auth.workspaceId, actorId: auth.actorId };
    const task = handlerContext.store.readWorkflowTask({
      workspaceId: auth.workspaceId,
      projectId: input.projectId,
      taskId: input.taskId
    });
    assertDelegationReadAccess(handlerContext.dataset, scopedInput, task, input.taskId);
    const delegation = handlerContext.store
      .snapshot()
      .delegationRecords.find((record) => record.taskId === task.id && record.workspaceId === task.workspaceId);
    return jsonResponse({
      taskId: task.id,
      runId: task.runId,
      brief: buildDelegationBrief({
        task,
        delegation,
        defaultTtlMinutes: input.defaultTtlMinutes,
        // D9 delegate-brief convention, hub-owned (2026-07-11): parity with the CLI task
        // brief — the rendered brief carries the lane's matching skill pointers.
        // SEC-1: the quarantine viewer is the READING actor (the authenticated caller), never
        // the assignee — see the CLI task:brief twin for the rationale.
        skillPointers: selectDelegationSkillPointers(handlerContext.store.snapshot(), {
          workspaceId: task.workspaceId,
          projectId: task.projectId,
          actorId: auth.actorId,
          text: [task.title, task.description, delegation?.instructions].filter(Boolean).join(" "),
          // Provider, assigned surface, and lane role are durable task facts. MCP availability
          // has no trusted per-lane fact here, so that dimension intentionally stays unknown.
          executionContext: delegationSkillExecutionContext({ task, delegation })
        })
      })
    });
  }
);

}
