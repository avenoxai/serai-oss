import {
  applyJanitorPlanOnStore,
  COLD_TIER_DROP_TOOL,
  coldTierDropInputHash,
  computeLifecycleHealth,
  createSupabaseColdTierHotPartitionDropExecutor,
  createSupabaseRuntimeClient,
  createSupabaseStorageColdTierAdapter,
  createLifecycleHold,
  ColdTierObjectStoreRestoreTarget,
  DEFAULT_COLD_TIER_BUCKET,
  dropColdTierHotPartitionOnStore,
  inspectDataLifecycleRegistry,
  listColdTierManifests,
  lifecycleExecutionRuntimeFromStore,
  planJanitorOnStore,
  restoreColdEvidencePartitionOnStore,
  sealColdEvidencePartitionFromStore,
  releaseLifecycleHold,
  SYSTEM_MAINTENANCE_ACTOR_ENV,
  summarizeLifecycleStatus,
  trustedSystemMaintenanceAuthority
} from "@serai/core";
import { z } from "zod";
import { authenticateMcpRequest } from "../auth.js";
import {
  agentSurfaceSchema,
  authInputSchema,
  jsonResponse,
  registerTool
} from "../server-context.js";

/**
 * The two bench-purge postures core accepts. Kept as a literal enum so the MCP tool schema
 * advertises the exact legal values to a calling agent and rejects anything else before the
 * store is touched — the same refusal core makes, one hop earlier.
 */
const benchPurgeModeSchema = z.enum(["coverage-gated", "blocked"]);

function lifecycleAuthority(actorId: string, projectId: string | undefined, systemMaintenance: boolean) {
  const system = trustedSystemMaintenanceAuthority(
    actorId,
    process.env[SYSTEM_MAINTENANCE_ACTOR_ENV],
    systemMaintenance
  );
  return system
    ? { ...system, projectId: undefined }
    : {
        authority: { kind: "tenant-lifecycle" as const },
        trustedSystemMaintenanceActorId: undefined,
        projectId
      };
}

/** Shared production data-lifecycle surface. All mutation semantics live in core. */
export function registerLifecycleTools(): void {
registerTool(
  "hub_lifecycle_inspect",
    "Inspect the exact typed lifecycle registry and class counts. Read-only.",
    {
      workspaceId: z.string().optional(),
      projectId: z.string().optional(),
      actorId: z.string().optional(),
      ...authInputSchema
    },
    async (input) => {
      authenticateMcpRequest(input);
      return jsonResponse(inspectDataLifecycleRegistry());
    }
);

registerTool(
  "hub_lifecycle_plan",
    `Persist an immutable lifecycle plan with frozen selectors, row/byte estimates, expiry, holds, and a content hash. Set systemMaintenance=true to request system scope; the server also requires ${SYSTEM_MAINTENANCE_ACTOR_ENV} to name the authenticated actor. benchPurge defaults to 'blocked' in core: raw-bench compaction is refused unless this call opts into 'coverage-gated'.`,
    {
      workspaceId: z.string().optional(),
      projectId: z.string().optional(),
      actorId: z.string().optional(),
      surface: agentSurfaceSchema.default("mcp"),
      // Operator kill-switch for the raw-bench compaction step. Omitted means core's default
      // (`blocked`) applies — this schema deliberately declares no default of its own, so the
      // posture has exactly one owner and MCP cannot drift from the CLI or the scheduler.
      benchPurge: benchPurgeModeSchema.optional(),
      benchRetentionDays: z.number().int().positive().optional(),
      eventRetentionDays: z.number().int().positive().optional(),
      enrollmentGraceMinutes: z.number().int().positive().optional(),
      expiresInMinutes: z.number().int().positive().max(1440).optional(),
      systemMaintenance: z.boolean().default(false).describe(
        "Explicitly request system-global maintenance. Fails unless trusted server configuration names the authenticated actor."
      ),
      idempotencyKey: z.string().min(1).optional(),
      now: z.string().optional(),
      ...authInputSchema
    },
    async (input, handlerContext) => {
      const auth = authenticateMcpRequest(input);
      if (!auth.actorId) throw new Error("hub_lifecycle_plan requires an authenticated actor.");
      const authority = lifecycleAuthority(auth.actorId, input.projectId, input.systemMaintenance);
      return jsonResponse(await planJanitorOnStore(handlerContext.store, {
        workspaceId: auth.workspaceId,
        projectId: authority.projectId,
        actorId: auth.actorId,
        surface: input.surface,
        authority: authority.authority,
        trustedSystemMaintenanceActorId: authority.trustedSystemMaintenanceActorId,
        benchPurge: input.benchPurge,
        benchRetentionDays: input.benchRetentionDays,
        eventRetentionDays: input.eventRetentionDays,
        enrollmentGraceMinutes: input.enrollmentGraceMinutes,
        expiresInMinutes: input.expiresInMinutes,
        idempotencyKey: input.idempotencyKey,
        now: input.now
      }));
    }
);

registerTool(
  "hub_lifecycle_apply",
    `Apply one unexpired frozen lifecycle plan. Requires the exact plan id and hash; set systemMaintenance=true only for a system-global plan, with ${SYSTEM_MAINTENANCE_ACTOR_ENV} naming the authenticated actor.`,
    {
      workspaceId: z.string().optional(),
      projectId: z.string().optional(),
      actorId: z.string().optional(),
      surface: agentSurfaceSchema.default("mcp"),
      planId: z.string().min(1),
      planHash: z.string().regex(/^[a-f0-9]{64}$/),
      systemMaintenance: z.boolean().default(false).describe(
        "Explicitly select a system-global plan. Fails unless trusted server configuration names the authenticated actor."
      ),
      now: z.string().optional(),
      ...authInputSchema
    },
    async (input, handlerContext) => {
      const auth = authenticateMcpRequest(input);
      if (!auth.actorId) throw new Error("hub_lifecycle_apply requires an authenticated actor.");
      const authority = lifecycleAuthority(auth.actorId, input.projectId, input.systemMaintenance);
      return jsonResponse(await applyJanitorPlanOnStore(handlerContext.store, {
        workspaceId: auth.workspaceId,
        projectId: authority.projectId,
        actorId: auth.actorId,
        trustedSystemMaintenanceActorId: authority.trustedSystemMaintenanceActorId,
        surface: input.surface,
        planId: input.planId,
        planHash: input.planHash,
        now: input.now
      }));
    }
);

registerTool(
  "hub_lifecycle_status",
    "Read lifecycle plans, holds, growth, executable coverage, and terminal outcomes for the authenticated scope. Missing or stale execution and unavailable hosted maintenance are explicit. Read-only.",
    {
      workspaceId: z.string().optional(),
      projectId: z.string().optional(),
      actorId: z.string().optional(),
      now: z.string().optional(),
      ...authInputSchema
    },
    async (input, handlerContext) => {
      const auth = authenticateMcpRequest(input);
      const snapshot = handlerContext.store.snapshot();
      const scope = {
        workspaceId: auth.workspaceId,
        projectId: input.projectId
      };
      const health = computeLifecycleHealth(snapshot, scope, {
        now: input.now,
        executionRuntime: lifecycleExecutionRuntimeFromStore(handlerContext.store),
        workflowTaskScanWindowSource: handlerContext.store
      });
      return jsonResponse({
        ...summarizeLifecycleStatus(snapshot, scope, input.now),
        readout: health.executionReadout
      });
    }
);

registerTool(
  "hub_lifecycle_seal",
    "Seal one closed monthly safe-evidence partition into private immutable storage, verify upload readback, and persist a manifest. The first pilot supports tool_call_receipts only. Requires a write-privileged seat (owner, admin, or editor).",
    {
      workspaceId: z.string().optional(),
      projectId: z.string().optional(),
      actorId: z.string().optional(),
      surface: agentSurfaceSchema.default("mcp"),
      registryId: z.literal("table:tool_call_receipts"),
      partitionKey: z.string().regex(/^\d{4}-\d{2}$/),
      schemaVersion: z.string().min(1).optional(),
      coldBucket: z.string().min(1).optional(),
      now: z.string().optional(),
      ...authInputSchema
    },
    async (input, handlerContext) => {
      const auth = authenticateMcpRequest(input);
      if (!auth.actorId) throw new Error("hub_lifecycle_seal requires an authenticated actor.");
      const objectStore = createSupabaseStorageColdTierAdapter(
        createSupabaseRuntimeClient(),
        input.coldBucket ?? process.env.SERAI_COLD_TIER_BUCKET ?? DEFAULT_COLD_TIER_BUCKET
      );
      return jsonResponse(await sealColdEvidencePartitionFromStore(handlerContext.store, objectStore, {
        workspaceId: auth.workspaceId,
        projectId: input.projectId,
        actorId: auth.actorId,
        surface: input.surface,
        registryId: input.registryId,
        partitionKey: input.partitionKey,
        schemaVersion: input.schemaVersion,
        now: input.now
      }));
    }
);

registerTool(
  "hub_lifecycle_restore",
    "Read a verified private cold-tier object, restore it into an isolated target, and record count/hash/Merkle verification. The hot partition is never changed. Requires a write-privileged seat (owner, admin, or editor).",
    {
      workspaceId: z.string().optional(),
      projectId: z.string().optional(),
      actorId: z.string().optional(),
      surface: agentSurfaceSchema.default("mcp"),
      manifestId: z.string().min(1),
      targetId: z.string().min(1).optional(),
      bucket: z.string().min(1).optional(),
      ...authInputSchema
    },
    async (input, handlerContext) => {
      const auth = authenticateMcpRequest(input);
      if (!auth.actorId) throw new Error("hub_lifecycle_restore requires an authenticated actor.");
      const objectStore = createSupabaseStorageColdTierAdapter(
        createSupabaseRuntimeClient(),
        input.bucket ?? process.env.SERAI_COLD_TIER_BUCKET ?? DEFAULT_COLD_TIER_BUCKET
      );
      const target = new ColdTierObjectStoreRestoreTarget(
        input.targetId ?? `isolated:verify:${input.manifestId}`,
        objectStore
      );
      return jsonResponse(await restoreColdEvidencePartitionOnStore(
        handlerContext.store,
        objectStore,
        target,
        {
          workspaceId: auth.workspaceId,
          projectId: input.projectId,
          actorId: auth.actorId,
          surface: input.surface,
          manifestId: input.manifestId
        }
      ));
    }
);

registerTool(
  "hub_lifecycle_drop_hot_partition",
    `Plan or apply a destructive logical hot receipt-partition drop. Apply requires verified restore, no hold, an exact approval, ${SYSTEM_MAINTENANCE_ACTOR_ENV} server authority, and the frozen Supabase row-set RPC.`,
    {
      workspaceId: z.string().optional(),
      projectId: z.string().optional(),
      actorId: z.string().optional(),
      surface: agentSurfaceSchema.default("mcp"),
      manifestId: z.string().min(1),
      apply: z.boolean().default(false),
      approvalId: z.string().min(1).optional(),
      ...authInputSchema
    },
    async (input, handlerContext) => {
      const auth = authenticateMcpRequest(input);
      if (!auth.actorId) throw new Error(`${COLD_TIER_DROP_TOOL} requires an authenticated actor.`);
      const manifest = listColdTierManifests(handlerContext.store.snapshot(), {
        workspaceId: auth.workspaceId,
        projectId: input.projectId
      }).find((candidate) => candidate.id === input.manifestId);
      if (!manifest) throw new Error(`Cold-tier manifest ${input.manifestId} was not found in scope.`);
      const approvalInputHash = coldTierDropInputHash(manifest);
      if (!input.apply) {
        return jsonResponse({
          mode: "approval-plan",
          toolName: COLD_TIER_DROP_TOOL,
          riskLevel: "destructive",
          manifestId: manifest.id,
          manifestHash: manifest.manifestHash,
          approvalInputHash,
          requirements: [
            "verified isolated restore",
            "no active lifecycle hold",
            "exact approved input hash",
            `authenticated actor named by ${SYSTEM_MAINTENANCE_ACTOR_ENV}`,
            "apply=true"
          ]
        });
      }
      const system = trustedSystemMaintenanceAuthority(
        auth.actorId,
        process.env[SYSTEM_MAINTENANCE_ACTOR_ENV],
        true
      );
      if (!input.approvalId) {
        throw new Error(`${COLD_TIER_DROP_TOOL} apply requires approvalId.`);
      }
      return jsonResponse(await dropColdTierHotPartitionOnStore(
        handlerContext.store,
        createSupabaseColdTierHotPartitionDropExecutor(createSupabaseRuntimeClient()),
        {
          workspaceId: auth.workspaceId,
          projectId: input.projectId,
          actorId: auth.actorId,
          surface: input.surface,
          manifestId: input.manifestId,
          approvalId: input.approvalId,
          systemAuthorityId: system.authority.authorityId,
          trustedSystemMaintenanceActorId: system.trustedSystemMaintenanceActorId
        }
      ));
    }
);

registerTool(
  "hub_lifecycle_hold_create",
    "Create a receipt-backed lifecycle hold that blocks matching plan candidates, cache artifacts, and cold partition drops. Requires a write-privileged seat (owner, admin, or editor).",
    {
      workspaceId: z.string().optional(),
      projectId: z.string().optional(),
      actorId: z.string().optional(),
      registryId: z.string().min(1).optional(),
      candidateId: z.string().min(1).optional(),
      artifactPattern: z.string().min(1).optional(),
      reason: z.string().min(1),
      expiresAt: z.string().optional(),
      ...authInputSchema
    },
    async (input, handlerContext) => {
      const auth = authenticateMcpRequest(input);
      if (!auth.actorId) throw new Error("hub_lifecycle_hold_create requires an authenticated actor.");
      return jsonResponse(createLifecycleHold(handlerContext.store, {
        workspaceId: auth.workspaceId,
        projectId: input.projectId,
        registryId: input.registryId,
        candidateId: input.candidateId,
        artifactPattern: input.artifactPattern,
        reason: input.reason,
        createdBy: auth.actorId,
        expiresAt: input.expiresAt
      }));
    }
);

registerTool(
  "hub_lifecycle_hold_release",
    "Release an active receipt-backed lifecycle hold in the authenticated scope. Requires an explicit reason and a write-privileged seat (owner, admin, or editor). A hold created by another member can be released only by an owner or admin.",
    {
      workspaceId: z.string().optional(),
      projectId: z.string().optional(),
      actorId: z.string().optional(),
      holdId: z.string().min(1),
      reason: z.string().min(1),
      ...authInputSchema
    },
    async (input, handlerContext) => {
      const auth = authenticateMcpRequest(input);
      if (!auth.actorId) throw new Error("hub_lifecycle_hold_release requires an authenticated actor.");
      return jsonResponse({
        holdId: input.holdId,
        receipt: releaseLifecycleHold(handlerContext.store, {
          workspaceId: auth.workspaceId,
          projectId: input.projectId,
          actorId: auth.actorId,
          holdId: input.holdId,
          reason: input.reason
        })
      });
    }
);
}
