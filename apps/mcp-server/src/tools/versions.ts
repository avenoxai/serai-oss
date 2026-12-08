import { authenticateMcpRequest } from "../auth.js";
import { applyCheckpointRollbackOnStore, buildVersionLedger, createFeatureCheckpoint, ensureCheckpointRollbackVersions, filterReadableResourceVersions, planCheckpointRollbackOnStore } from "@serai/core";
import type { VersionedResourceKind } from "@serai/core";
import { z } from "zod";
import { toolInputError } from "../errors.js";
import {
  authInputSchema,
  governedInvocationInputSchema,
  invokeGovernedMcpTool,
  jsonResponse,
  registerTool,
  resourceVersionOperationSchema,
  versionedResourceKindSchema
} from "../server-context.js";

/** versions domain tools — registerTool() calls extracted verbatim from the pre-split index.ts. */
export function registerVersionsTools(): void {


registerTool(
  "hub_list_versions",
  "List the append-only version ledger and recent checkpoints for memories, skills, context sources, MCPs, connectors, tools, and workflow state.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    resourceKind: versionedResourceKindSchema.optional(),
    resourceId: z.string().optional(),
    limit: z.number().int().positive().max(50).optional(),
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = authenticateMcpRequest(input);
    const limit = input.limit ?? 12;
    const snapshot = handlerContext.store.snapshot();
    // Filter the complete scoped candidates before applying the caller's page size so hidden
    // skill rows cannot consume slots that should be filled by readable resource versions.
    const reader = { workspaceId: auth.workspaceId, projectId: input.projectId, actorId: auth.actorId };
    const readableSnapshot = {
      ...snapshot,
      resourceVersions: filterReadableResourceVersions(snapshot, reader, snapshot.resourceVersions)
    };
    const historyKind = input.resourceId
      ? input.resourceKind ?? snapshot.resourceVersions.find((version) =>
        version.workspaceId === auth.workspaceId &&
        (version.scope === "global" || version.projectId === input.projectId) &&
        version.resourceId === input.resourceId
      )?.resourceKind
      : undefined;
    const versions = input.resourceId && historyKind && handlerContext.store.listResourceVersionHistory
      ? await handlerContext.store.listResourceVersionHistory({
        workspaceId: auth.workspaceId,
        projectId: input.projectId,
        resourceKind: historyKind,
        resourceId: input.resourceId,
        limit
      })
      : readableSnapshot.resourceVersions
        .filter((version) => version.workspaceId === auth.workspaceId && (version.scope === "global" || version.projectId === input.projectId))
        .filter((version) => !input.resourceKind || version.resourceKind === input.resourceKind)
        .filter((version) => !input.resourceId || version.resourceId === input.resourceId)
        .slice(0, limit);
    // The service-role store bypasses row-level security, so audience is enforced here: a skill
    // version carries the skill's body, and a seat that cannot load the skill (or a caller bound to
    // no actor) must not read it (adr-skill-body-ledger-v0; `isResourceVersionReadableByActor`).
    const ledger = buildVersionLedger(readableSnapshot, auth.workspaceId, input.projectId, limit);
    return jsonResponse({
      ledger,
      versions: filterReadableResourceVersions(snapshot, reader, versions)
    });
  }
);


registerTool(
  "hub_record_resource_version",
  "Record a resource version snapshot. This is append-only and should be called after governed changes to memories, skills, docs, MCPs, connectors, tools, or workflow state.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    resourceKind: versionedResourceKindSchema,
    resourceId: z.string().optional(),
    resourceName: z.string(),
    operation: resourceVersionOperationSchema.default("update"),
    snapshot: z.record(z.unknown()),
    changeSummary: z.string(),
    sourceReceiptIds: z.array(z.string()).optional(),
    ...governedInvocationInputSchema,
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = authenticateMcpRequest(input);
    return invokeGovernedMcpTool({ ...input, ...auth }, "hub.record_resource_version", {
      resourceKind: input.resourceKind,
      resourceId: input.resourceId,
      resourceName: input.resourceName,
      operation: input.operation,
      snapshot: input.snapshot,
      changeSummary: input.changeSummary,
      sourceReceiptIds: input.sourceReceiptIds
    });
  }
);


registerTool(
  "hub_create_checkpoint",
  "Create a named checkpoint from the latest scoped resource versions. Rollbacks restore from this snapshot without deleting newer history.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    name: z.string(),
    description: z.string().optional(),
    resourceKinds: z.array(versionedResourceKindSchema).optional(),
    sourceReceiptIds: z.array(z.string()).optional(),
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = authenticateMcpRequest(input);
    if (!auth.actorId) throw new Error("hub_create_checkpoint requires an actor (pass actorId or a hub token bound to an actor).");
    const result = handlerContext.store.createFeatureCheckpoint({
      dataset: handlerContext.store.snapshot(),
      workspaceId: auth.workspaceId,
      projectId: input.projectId,
      actorId: auth.actorId,
      name: input.name,
      description: input.description,
      resourceKinds: input.resourceKinds as VersionedResourceKind[] | undefined,
      sourceReceiptIds: input.sourceReceiptIds
    });

    return jsonResponse(result);
  }
);


registerTool(
  "hub_plan_checkpoint_rollback",
  "Plan a rollback to a checkpoint. The plan is safe-by-default: it requires approval and creates restore versions instead of deleting current progress.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    checkpointId: z.string(),
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = authenticateMcpRequest(input);
    if (!auth.actorId) throw new Error("hub_plan_checkpoint_rollback requires an actor (pass actorId or a hub token bound to an actor).");
    await ensureCheckpointRollbackVersions(handlerContext.store, {
      workspaceId: auth.workspaceId,
      projectId: input.projectId,
      checkpointId: input.checkpointId
    });
    const result = planCheckpointRollbackOnStore(handlerContext.store, {
      workspaceId: auth.workspaceId,
      projectId: input.projectId,
      actorId: auth.actorId,
      checkpointId: input.checkpointId
    });

    return jsonResponse(result);
  }
);


registerTool(
  "hub_apply_checkpoint_rollback",
  "Apply an APPROVED checkpoint-rollback plan as a real, reversible undo (P4.R4). It APPENDS a restore version per action from the checkpoint snapshot — it NEVER deletes current progress and NEVER self-approves. Pass the plan from hub_plan_checkpoint_rollback plus the approvedApprovalId of a human/web-approved approval; a tampered plan or a missing/pending/consumed approval is rejected before anything is written.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    plan: z.record(z.unknown()),
    approvedApprovalId: z.string(),
    sourceReceiptIds: z.array(z.string()).optional(),
    sessionId: z.string().optional(),
    runId: z.string().optional(),
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = authenticateMcpRequest(input);
    if (!auth.actorId) throw new Error("hub_apply_checkpoint_rollback requires an actor (pass actorId or a hub token bound to an actor).");
    const isObject = (value: unknown) => !!value && typeof value === "object" && !Array.isArray(value);
    const { checkpoint, actions, safety } = input.plan;
    if (!isObject(checkpoint) || !Array.isArray((checkpoint as Record<string, unknown>).versionIds) || !Array.isArray(actions) || !actions.every(isObject) || !isObject(safety)) {
      throw toolInputError("plan must be the checkpoint rollback plan returned by hub_plan_checkpoint_rollback.");
    }
    await ensureCheckpointRollbackVersions(handlerContext.store, {
      workspaceId: auth.workspaceId,
      projectId: input.projectId,
      plan: input.plan
    });
    return jsonResponse(await applyCheckpointRollbackOnStore(handlerContext.store, {
      workspaceId: auth.workspaceId,
      projectId: input.projectId,
      actorId: auth.actorId,
      surface: "mcp",
      sessionId: input.sessionId,
      runId: input.runId,
      plan: input.plan,
      approvedApprovalId: input.approvedApprovalId,
      sourceReceiptIds: input.sourceReceiptIds
    }));
  }
);

}
