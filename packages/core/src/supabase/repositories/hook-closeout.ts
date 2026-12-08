import type { HostHookCloseoutAtomicInput } from "../../host-integration.js";
import type { SupabaseStoreContext } from "../context.js";
import {
  deterministicUuid,
  isUuid,
  scopedRow,
  type DbRecord,
  type ScopeRefs,
  type SupabaseResult
} from "../row-mappers.js";
import { canonicalReceiptTimestamps } from "../../receipt.js";
import { vectorValue } from "../retrieval-embeddings.js";
import {
  isReceiptAtomicAppendRow,
  mutateReceipt,
  receiptStableJsonFields
} from "./receipts.js";

export const HOOK_CLOSEOUT_ATOMIC_RPC = "append_hook_closeout_atomic";
export const HOOK_CLOSEOUT_ATOMIC_VERSION = "hook-closeout-atomic.v2";

export interface HookCloseoutAtomicPersistResult {
  mode: "atomic" | "fallback";
  replayed: boolean;
}

interface HookCloseoutAtomicRpcResult {
  version: typeof HOOK_CLOSEOUT_ATOMIC_VERSION;
  checkpointIdempotency: string;
  replayed: boolean;
  receipt: DbRecord;
  hookEventId: string;
  counts: {
    skillUsage: number;
    skillOutcomeEvents: number;
    skillAttributionEvents: number;
    skillForgeClusters: number;
    forgeActionEvents: number;
  };
}

function durableId(ctx: SupabaseStoreContext, value: string, prefix: string): string {
  const resolved = ctx.resolveAlias(value);
  return isUuid(resolved) ? resolved : deterministicUuid(`${prefix}:${resolved}`);
}

async function durableSessionId(
  ctx: SupabaseStoreContext,
  scope: ScopeRefs,
  actorId: string,
  sessionId: string | undefined
): Promise<string | undefined> {
  if (!sessionId) return undefined;
  try {
    return await ctx.resolveSessionId(scope, actorId, sessionId);
  } catch {
    const resolved = ctx.resolveAlias(sessionId);
    return isUuid(resolved) ? resolved : undefined;
  }
}

async function skillUsageRow(ctx: SupabaseStoreContext, record: HostHookCloseoutAtomicInput["skillUsage"][number]): Promise<DbRecord> {
  const scope = await ctx.resolveScope(record.workspaceId, record.projectId);
  return {
    id: durableId(ctx, record.id, "skill-usage"),
    ...scopedRow(scope, record),
    owner_id: scope.ownerId,
    skill_id: durableId(ctx, record.skillId, "skill"),
    name: record.name,
    origin: record.origin,
    lifecycle_state: record.lifecycleState,
    agent_created: record.agentCreated,
    pinned: record.pinned,
    view_count: record.viewCount,
    use_count: record.useCount,
    patch_count: record.patchCount,
    outcomes: record.outcomes ?? {},
    last_outcome_at: record.lastOutcomeAt ?? null,
    created_at: record.createdAt,
    updated_at: record.updatedAt,
    last_viewed_at: record.lastViewedAt ?? null,
    last_used_at: record.lastUsedAt ?? null,
    last_patched_at: record.lastPatchedAt ?? null,
    archived_at: record.archivedAt ?? null,
    metadata: record.metadata ?? {}
  };
}

async function skillOutcomeEventRow(
  ctx: SupabaseStoreContext,
  record: HostHookCloseoutAtomicInput["skillOutcomeEvents"][number],
  actorId: string
): Promise<DbRecord> {
  const scope = await ctx.resolveScope(record.workspaceId, record.projectId);
  const sessionId = await durableSessionId(ctx, scope, actorId, record.sessionId);
  return {
    id: durableId(ctx, record.id, "skill-outcome-event"),
    ...scopedRow(scope, record),
    owner_id: scope.ownerId,
    skill_id: durableId(ctx, record.skillId, "skill"),
    outcome: record.outcome,
    recorded_at: record.recordedAt,
    session_id: sessionId ?? null,
    run_id: record.runId ? durableId(ctx, record.runId, "run") : null,
    receipt_id: record.receiptId ? durableId(ctx, record.receiptId, "receipt") : null,
    inferred: record.inferred,
    note: record.note ?? null,
    created_at: record.createdAt
  };
}

async function skillAttributionEventRow(
  ctx: SupabaseStoreContext,
  record: HostHookCloseoutAtomicInput["skillAttributionEvents"][number],
  actorId: string
): Promise<DbRecord> {
  const scope = await ctx.resolveScope(record.workspaceId, record.projectId);
  const sessionId = await durableSessionId(ctx, scope, actorId, record.sessionId);
  return {
    id: durableId(ctx, record.id, "skill-attribution-event"),
    ...scopedRow(scope, record),
    owner_id: scope.ownerId,
    skill_id: durableId(ctx, record.skillId, "skill"),
    event_kind: record.eventKind,
    evidence_class: record.evidenceClass,
    source_kind: record.sourceKind,
    polarity: record.polarity,
    confidence: record.confidence,
    receipt_ids: record.receiptIds.map((id) => durableId(ctx, id, "receipt")),
    session_id: sessionId ?? null,
    run_id: record.runId ? durableId(ctx, record.runId, "run") : null,
    context_snapshot_id: record.contextSnapshotId ?? null,
    context_render_id: record.contextRenderId ?? null,
    source_event_id: record.sourceEventId ? durableId(ctx, record.sourceEventId, "run-event") : null,
    source_hash: record.sourceHash,
    metadata: record.metadata ?? {},
    occurred_at: record.occurredAt,
    created_at: record.createdAt
  };
}

async function skillForgeClusterRow(
  ctx: SupabaseStoreContext,
  record: HostHookCloseoutAtomicInput["skillForgeClusters"][number]
): Promise<DbRecord> {
  const scope = await ctx.resolveScope(record.workspaceId, record.projectId);
  return {
    id: durableId(ctx, record.id, "skill-forge-cluster"),
    ...scopedRow(scope, record),
    owner_id: scope.ownerId,
    workflow_fingerprint: record.workflowFingerprint,
    correction_hash: record.correctionHash ?? null,
    observation_ids: record.observationIds.map((id) => durableId(ctx, id, "skill-forge-observation")),
    observation_count: record.observationCount,
    session_count: record.sessionCount,
    actor_ids: record.actorIds.map((id) => durableId(ctx, id, "actor")),
    signal_kinds: record.signalKinds,
    centroid_embedding: vectorValue(record.centroidEmbedding),
    recommended_action: record.recommendedAction,
    recommended_skill_id: record.recommendedSkillId ? durableId(ctx, record.recommendedSkillId, "skill") : null,
    confidence: record.confidence,
    revision: record.revision ?? 0,
    metadata: record.metadata ?? {},
    created_at: record.createdAt,
    updated_at: record.updatedAt
  };
}

async function forgeActionEventRow(
  ctx: SupabaseStoreContext,
  event: HostHookCloseoutAtomicInput["forgeActionEvents"][number],
  closeoutReceiptId: string,
  durableReceiptId: string
): Promise<DbRecord> {
  if (!event.actorId) throw new Error("Atomic hook closeout Forge actions require an actor identity.");
  if (event.receiptId !== closeoutReceiptId) {
    throw new Error("Atomic hook closeout Forge actions must reference the closeout receipt.");
  }
  const refs = await ctx.resolveActorRefs({
    workspaceId: event.workspaceId,
    projectId: event.projectId,
    actorId: event.actorId
  });
  const sessionId = await durableSessionId(ctx, refs, refs.actorId, event.sessionId);
  const linkedId = (value: string | undefined, prefix: string): string | null =>
    value ? durableId(ctx, value, prefix) : null;
  return {
    id: durableId(ctx, event.id, "forge-action-event"),
    ...scopedRow(refs, event),
    owner_id: refs.ownerId,
    decision_key: event.decisionKey,
    action_kind: event.actionKind,
    recommendation_id: linkedId(event.recommendationId, "skill-forge-cluster"),
    recommendation_revision: event.recommendationRevision ?? null,
    target_skill_id: linkedId(event.targetSkillId, "skill"),
    target_skill_revision: event.targetSkillRevision ?? null,
    candidate_id: linkedId(event.candidateId, "skill"),
    candidate_revision: event.candidateRevision ?? null,
    source_skill_ids: event.sourceSkillIds.map((id) => durableId(ctx, id, "skill")),
    actor_id: refs.actorId,
    session_id: sessionId ?? null,
    receipt_id: durableReceiptId,
    reason: event.reason,
    created_at: event.createdAt
  };
}

async function rpcArgs(ctx: SupabaseStoreContext, input: HostHookCloseoutAtomicInput): Promise<{
  params: Record<string, unknown>;
  expectedReceipt: Parameters<typeof isReceiptAtomicAppendRow>[1];
}> {
  // The FOURTH receipt-hash signing site. `append_hook_closeout_atomic` signs the client-supplied
  // `p_receipt_hash_fields` server-side and stores `p_receipt` alongside it, exactly like the
  // receipt allocator — but this path reaches neither `recomputeReceiptHash` nor `persistReceipt`,
  // so it carries its own canonicalisation gate. A COPY, not an in-place rewrite: only the RPC
  // payload needs it, and `persistHookCloseoutAtomic` republishes the durable row onto the
  // caller's receipt through `mutateReceipt` when the call lands.
  const receipt = canonicalReceiptTimestamps(input.receipt);
  const receiptRefs = await ctx.resolveActorRefs(receipt);
  const receiptSessionId = await ctx.resolveSessionId(receiptRefs, receiptRefs.actorId, receipt.sessionId);
  const receiptId = durableId(ctx, receipt.id, "receipt");
  const approvalId = receipt.approvalId ? ctx.resolveAlias(receipt.approvalId) : undefined;
  const resolvedApprovalId = approvalId && isUuid(approvalId) ? approvalId : undefined;

  const hookRefs = await ctx.resolveActorRefs(input.hookEvent);
  const hookSessionId = await ctx.resolveSessionId(hookRefs, hookRefs.actorId, input.hookEvent.sessionId);
  if (
    hookRefs.workspaceId !== receiptRefs.workspaceId
    || (hookRefs.projectId ?? null) !== (receiptRefs.projectId ?? null)
    || hookRefs.actorId !== receiptRefs.actorId
    || (hookSessionId ?? null) !== (receiptSessionId ?? null)
  ) {
    throw new Error("Atomic hook closeout receipt and hook event must share one workspace/project/actor/session identity.");
  }

  const skillUsage = await Promise.all(input.skillUsage.map((record) => skillUsageRow(ctx, record)));
  const skillOutcomeEvents = await Promise.all(
    input.skillOutcomeEvents.map((record) => skillOutcomeEventRow(ctx, record, receiptRefs.actorId))
  );
  const skillAttributionEvents = await Promise.all(
    input.skillAttributionEvents.map((record) => skillAttributionEventRow(ctx, record, receiptRefs.actorId))
  );
  const skillForgeClusters = await Promise.all(
    input.skillForgeClusters.map((record) => skillForgeClusterRow(ctx, record))
  );
  const forgeActionEvents = await Promise.all(
    input.forgeActionEvents.map((event) => forgeActionEventRow(ctx, event, receipt.id, receiptId))
  );
  const hookEventId = durableId(ctx, input.hookEvent.id, "hook-event");
  const hookReceiptId = input.hookEvent.receiptId
    ? input.hookEvent.receiptId === receipt.id
      ? receiptId
      : durableId(ctx, input.hookEvent.receiptId, "receipt")
    : null;
  const hookApprovalId = input.hookEvent.approvalId ? ctx.resolveAlias(input.hookEvent.approvalId) : undefined;

  return {
    params: {
      p_checkpoint_idempotency: input.checkpointIdempotency,
      p_receipt: {
        id: receiptId,
        workspace_id: receiptRefs.workspaceId,
        project_id: receiptRefs.projectId ?? null,
        owner_id: receiptRefs.ownerId,
        scope: receiptRefs.projectId ? "project" : "global",
        actor_id: receiptRefs.actorId,
        session_id: receiptSessionId ?? null,
        approval_id: resolvedApprovalId ?? null,
        tool_name: receipt.toolName,
        risk: receipt.riskLevel,
        input_hash: receipt.inputHash,
        output_hash: receipt.outputHash ?? null,
        status: receipt.status,
        idempotency_key: input.checkpointIdempotency,
        request_hash: receipt.requestHash ?? null,
        safe_summary: receipt.safeSummary ?? null,
        metadata: receipt.metadata ?? {},
        started_at: receipt.startedAt,
        completed_at: receipt.completedAt ?? null
      },
      p_receipt_hash_fields: receiptStableJsonFields({
        ...receipt,
        idempotencyKey: input.checkpointIdempotency,
        ...(resolvedApprovalId ? { approvalId: resolvedApprovalId } : {})
      }),
      p_skill_usage: skillUsage,
      p_skill_outcome_events: skillOutcomeEvents,
      p_skill_attribution_events: skillAttributionEvents,
      p_skill_forge_clusters: skillForgeClusters,
      p_forge_action_events: forgeActionEvents,
      p_hook_event: {
        id: hookEventId,
        ...scopedRow(hookRefs, input.hookEvent),
        owner_id: hookRefs.ownerId,
        actor_id: hookRefs.actorId,
        surface: input.hookEvent.surface,
        session_id: hookSessionId ?? null,
        event_name: input.hookEvent.eventName,
        tool_name: input.hookEvent.toolName ?? null,
        decision: input.hookEvent.decision,
        reason: input.hookEvent.reason,
        receipt_id: hookReceiptId,
        approval_id: hookApprovalId && isUuid(hookApprovalId) ? hookApprovalId : null,
        payload_hash: input.hookEvent.payloadHash ?? null,
        metadata: input.hookEvent.metadata ?? {},
        created_at: input.hookEvent.createdAt
      }
    },
    expectedReceipt: {
      id: receiptId,
      workspaceId: receiptRefs.workspaceId,
      projectId: receiptRefs.projectId ?? null,
      actorId: receiptRefs.actorId,
      sessionId: receiptSessionId ?? null,
      toolName: receipt.toolName,
      risk: receipt.riskLevel,
      inputHash: receipt.inputHash,
      status: receipt.status
    }
  };
}

function isAtomicResult(
  value: unknown,
  input: HostHookCloseoutAtomicInput,
  expectedReceipt: Parameters<typeof isReceiptAtomicAppendRow>[1]
): value is HookCloseoutAtomicRpcResult {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const result = value as Record<string, unknown>;
  if (
    result.version !== HOOK_CLOSEOUT_ATOMIC_VERSION
    || result.checkpointIdempotency !== input.checkpointIdempotency
    || typeof result.replayed !== "boolean"
    || typeof result.hookEventId !== "string"
  ) return false;
  const receiptValue = result.receipt;
  if (!receiptValue || typeof receiptValue !== "object" || Array.isArray(receiptValue)) return false;
  const receiptRecord = receiptValue as DbRecord;
  const expectedId = result.replayed === true && typeof receiptRecord.id === "string"
    ? receiptRecord.id
    : expectedReceipt.id;
  if (
    !isReceiptAtomicAppendRow(receiptRecord, { ...expectedReceipt, id: expectedId })
    || receiptRecord.idempotency_key !== input.checkpointIdempotency
  ) return false;
  const counts = result.counts;
  if (!counts || typeof counts !== "object" || Array.isArray(counts)) return false;
  const countRecord = counts as Record<string, unknown>;
  return ["skillUsage", "skillOutcomeEvents", "skillAttributionEvents", "skillForgeClusters", "forgeActionEvents"]
    .every((key) => {
      const count = countRecord[key];
      return typeof count === "number" && Number.isInteger(count) && count >= 0;
    });
}

/**
 * Persist one Stop closeout transaction when the migration is present. Any RPC failure or unusable
 * result transparently executes the captured legacy appends in their original order.
 */
export async function persistHookCloseoutAtomic(
  ctx: SupabaseStoreContext,
  input: HostHookCloseoutAtomicInput,
  fallback: () => Promise<void>
): Promise<HookCloseoutAtomicPersistResult> {
  if (typeof ctx.client.rpc !== "function") {
    await fallback();
    return { mode: "fallback", replayed: false };
  }

  const prepared = await rpcArgs(ctx, input);
  ctx.recordStoreWrite(HOOK_CLOSEOUT_ATOMIC_RPC, "rpc");
  let rpcResult: SupabaseResult<unknown> | undefined;
  try {
    rpcResult = await ctx.client.rpc(HOOK_CLOSEOUT_ATOMIC_RPC, prepared.params) as SupabaseResult<unknown>;
  } catch {
    // A lost response may still mean the transaction committed. The receipt carries the same
    // checkpoint idempotency key, so the captured fallback converges on that durable row.
  }
  const returned = Array.isArray(rpcResult?.data) ? rpcResult.data[0] : rpcResult?.data;
  if (rpcResult?.error || !isAtomicResult(returned, input, prepared.expectedReceipt)) {
    await fallback();
    return { mode: "fallback", replayed: false };
  }

  mutateReceipt(ctx, input.receipt, returned.receipt);
  return { mode: "atomic", replayed: returned.replayed };
}
