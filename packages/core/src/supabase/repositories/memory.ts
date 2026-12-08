import type { SupabaseStoreContext } from "../context.js";
import {
  deterministicUuid,
  isUuid,
  scopedRow
} from "../row-mappers.js";
import { applyFactSupersession, assertStorableFact } from "../../facts.js";
import { applyMemorySupersession, MemoryReconciliationError } from "../../memory.js";
import type {
  FactRecord,
  MemoryOffloadCandidate,
  MemoryProviderConnection,
  MemoryRecord,
  MemoryReconciliationErrorCode,
  ReconcileMemoryProposal,
  ReconcileMemoryResult,
  ReconcileMemoryTrustedBinding
} from "../../types.js";

// Dataset-level offload confirmation from mem0.js, aliased apart from the store-level
// confirmMemoryOffload exported below (same domain verb at two layers).
import {
  buildMemoryReconciliationProposalFromOffload,
  confirmMemoryOffload as confirmMemoryOffloadOnDataset,
  findMemoryOffloadCandidate
} from "../../mem0.js";
import { createMemoryRecord } from "../../memory.js";
import { createReceipt, sha256 } from "../../receipt.js";
import type { ConfirmMemoryOffloadStoreInput, ConfirmMemoryOffloadStoreResult, MemoryStoreInput } from "../../store.js";
import type { ToolCallReceipt } from "../../types.js";
import { redactDiagnosticsText } from "../../diagnostics-redaction.js";

const DEFINITIVE_MEMORY_SQL_REJECTIONS = new Set<MemoryReconciliationErrorCode>([
  "invalid_proposal",
  "unsafe_content",
  "identity_mismatch",
  "idempotency_conflict",
  "prior_not_found",
  "prior_scope_mismatch",
  "prior_audience_unknown",
  "prior_not_readable",
  "prior_not_mutable",
  "source_receipt_not_found",
  "source_receipt_scope_mismatch",
  "source_receipt_not_readable",
  "source_receipt_not_eligible",
  "audience_intersection_empty",
  "temporal_mismatch",
  "stale_revision"
]);

function databaseErrorCode(error: unknown): string | undefined {
  return error && typeof error === "object" && "code" in error
    ? String((error as { code?: unknown }).code ?? "") || undefined
    : undefined;
}

function databaseErrorMessage(error: unknown): string {
  if (error && typeof error === "object" && "message" in error) {
    return redactDiagnosticsText(String((error as { message?: unknown }).message ?? "Atomic memory reconciliation failed."));
  }
  return redactDiagnosticsText(error instanceof Error ? error.message : String(error));
}

function applyReconciliationProjection(
  ctx: SupabaseStoreContext,
  result: ReconcileMemoryResult,
  binding: ReconcileMemoryTrustedBinding
): ReconcileMemoryResult {
  if (result.status === "applied") {
    for (const retired of result.retired) {
      const prior = ctx.dataset.memories.find((item) => item.id === retired.id);
      if (prior) {
        prior.invalidAt = result.memory.createdAt;
        prior.revision = retired.revision;
      }
    }
    if (!ctx.dataset.memories.some((item) => item.id === result.memory.id)) {
      ctx.dataset.memories.push(result.memory);
    }
    const markingIndex = ctx.dataset.resourceMarkings.findIndex(
      (item) => item.resourceKind === "memory" && item.resourceId === result.marking.resourceId
    );
    if (markingIndex >= 0) ctx.dataset.resourceMarkings[markingIndex] = result.marking;
    else ctx.dataset.resourceMarkings.push(result.marking);
  }
  const saga = ctx.dataset.toolInvocationOutbox?.find((item) => item.id === binding.sagaId);
  if (saga && saga.state !== "finalized" && saga.state !== "compensated") {
    saga.state = result.status === "applied" ? "effect_observed" : "no_effect_observed";
    saga.resultEnvelope = {
      proposalHash: binding.inputHash,
      disposition: result.status === "applied" ? "effect_applied" : result.status === "noop" ? "accepted_noop" : "stale",
      result
    };
    saga.updatedAt = new Date().toISOString();
  }
  return result;
}

async function recoverCommittedMemoryResult(
  ctx: SupabaseStoreContext,
  proposal: ReconcileMemoryProposal,
  binding: ReconcileMemoryTrustedBinding
): Promise<ReconcileMemoryResult | undefined> {
  ctx.recordStoreRead("tool_invocation_sagas", "select");
  const rows = await ctx.selectRows("tool_invocation_sagas", "*", (query) =>
    query.eq("id", binding.sagaId).limit(2)
  );
  if (rows.length === 0) return undefined;
  if (rows.length !== 1) {
    throw new MemoryReconciliationError(
      "memory_reconciliation_outcome_uncertain",
      "Atomic memory reconciliation durable saga lookup was not unique."
    );
  }
  const row = rows[0]!;
  const durableProjectId = row.project_id == null ? undefined : String(row.project_id);
  if (
    String(row.id) !== binding.sagaId ||
    String(row.workspace_id) !== binding.workspaceId ||
    durableProjectId !== binding.projectId ||
    String(row.actor_id) !== binding.actorId ||
    String(row.tool_name) !== "hub.record_memory" ||
    String(row.input_hash) !== binding.inputHash ||
    String(row.final_receipt_id) !== binding.finalReceiptId ||
    String(row.provider_idempotency_key) !== binding.idempotencyKey ||
    sha256(row.input_payload ?? {}) !== sha256(proposal)
  ) {
    throw new MemoryReconciliationError(
      "identity_mismatch",
      "Atomic memory reconciliation durable saga does not match the trusted invocation."
    );
  }

  const state = String(row.state);
  const envelope = row.result_envelope;
  if (!["effect_observed", "no_effect_observed", "finalized", "compensated"].includes(state)) {
    return undefined;
  }
  if (!envelope || typeof envelope !== "object" || Array.isArray(envelope)) {
    throw new MemoryReconciliationError(
      "memory_reconciliation_outcome_uncertain",
      "Committed memory saga has no trustworthy result envelope."
    );
  }
  const stored = envelope as Record<string, unknown>;
  const rawResult = stored.result;
  if (
    stored.proposalHash !== binding.inputHash ||
    !rawResult || typeof rawResult !== "object" || Array.isArray(rawResult)
  ) {
    throw new MemoryReconciliationError(
      "memory_reconciliation_outcome_uncertain",
      "Committed memory saga result is not bound to the trusted proposal."
    );
  }
  const result = rawResult as ReconcileMemoryResult;
  if (!["applied", "noop", "stale"].includes(result.status) || result.sagaId !== binding.sagaId) {
    throw new MemoryReconciliationError(
      "memory_reconciliation_outcome_uncertain",
      "Committed memory saga contains an invalid reconciliation result."
    );
  }
  return { ...result, idempotent: true } as ReconcileMemoryResult;
}

export function appendMemory(ctx: SupabaseStoreContext, memory: MemoryRecord): MemoryRecord {
  // P5.R4: retire any live prior for the same (namespace, subject) and flush each one's
  // invalidAt to the durable row alongside the new record's supersedes column.
  const supersededIds = applyMemorySupersession(ctx.dataset, memory);
  ctx.dataset.memories.push(memory);
  ctx.enqueue(() => persistMemory(ctx, memory));
  for (const priorId of supersededIds) {
    const prior = ctx.dataset.memories.find((item) => item.id === priorId);
    if (prior) ctx.enqueue(() => persistMemory(ctx, prior));
  }
  return memory;
}

export async function persistMemory(ctx: SupabaseStoreContext, memory: MemoryRecord) {
  const scope = await ctx.resolveScope(memory.workspaceId, memory.projectId);
  try {
    await ctx.upsert("memories", {
    id: isUuid(memory.id) ? memory.id : deterministicUuid(`memory:${memory.id}`),
    ...scopedRow(scope, memory),
    namespace: memory.namespace,
    subject: memory.subject,
    content: memory.content,
    source: memory.source,
    confidence: memory.confidence,
    valid_at: memory.validAt ?? null,
    valid_until: memory.validUntil ?? null,
    invalid_at: memory.invalidAt ?? null,
    revision: memory.revision ?? 1,
    source_receipt_ids: memory.sourceReceiptIds?.filter(isUuid) ?? [],
    aliases: memory.aliases ?? [],
    stable_entity_ref: memory.stableEntityRef ?? null,
    relation: memory.relation ?? null,
    rationale: memory.rationale ?? null,
    tombstone: memory.tombstone ?? false,
    // P5.R4: the supersession chain (the 20260530000200 migration adds this column).
    supersedes: memory.supersedes ?? null,
    metadata: {},
    created_at: memory.createdAt
    });
  } catch (error) {
    if (databaseErrorCode(error) === "42501") {
      throw new MemoryReconciliationError(
        "memory_atomic_reconciliation_required",
        "Direct memory writes are disabled; submit a governed reconciliation proposal."
      );
    }
    throw error;
  }
}

export async function reconcileMemory(
  ctx: SupabaseStoreContext,
  proposal: ReconcileMemoryProposal,
  binding: ReconcileMemoryTrustedBinding
): Promise<ReconcileMemoryResult> {
  if (typeof ctx.client.rpc !== "function") {
    throw new MemoryReconciliationError(
      "memory_reconciliation_unavailable",
      "Atomic memory reconciliation RPC is unavailable."
    );
  }
  ctx.recordStoreWrite("reconcile_memory_atomic", "rpc");
  let data: unknown;
  let rpcError: unknown;
  try {
    const response = await ctx.client.rpc("reconcile_memory_atomic", {
      p_saga_id: binding.sagaId,
      p_proposal: proposal
    }) as { data: unknown; error: { message?: string; code?: string } | null };
    data = response.data;
    rpcError = response.error;
  } catch (error) {
    rpcError = error;
  }
  if (rpcError) {
    let recovered: ReconcileMemoryResult | undefined;
    try {
      recovered = await recoverCommittedMemoryResult(ctx, proposal, binding);
    } catch (recoveryError) {
      if (recoveryError instanceof MemoryReconciliationError) throw recoveryError;
      throw new MemoryReconciliationError(
        "memory_reconciliation_outcome_uncertain",
        `Atomic memory reconciliation response and durable saga read both failed: ${databaseErrorMessage(recoveryError)}`
      );
    }
    if (recovered) return applyReconciliationProjection(ctx, recovered, binding);

    const message = databaseErrorMessage(rpcError);
    const match = /^memory_reconciliation:([a-z_]+):/.exec(message);
    const code = match?.[1] as MemoryReconciliationErrorCode | undefined;
    if (code && DEFINITIVE_MEMORY_SQL_REJECTIONS.has(code)) {
      throw new MemoryReconciliationError(code, message);
    }
    throw new MemoryReconciliationError(
      "memory_reconciliation_outcome_uncertain",
      `Atomic memory reconciliation outcome is uncertain: ${message}`
    );
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    const recovered = await recoverCommittedMemoryResult(ctx, proposal, binding);
    if (recovered) return applyReconciliationProjection(ctx, recovered, binding);
    throw new MemoryReconciliationError(
      "memory_reconciliation_outcome_uncertain",
      "Atomic memory reconciliation returned an invalid result and no committed saga result was found."
    );
  }
  const result = data as ReconcileMemoryResult;
  if (!["applied", "noop", "stale"].includes(result.status) || result.sagaId !== binding.sagaId) {
    const recovered = await recoverCommittedMemoryResult(ctx, proposal, binding);
    if (recovered) return applyReconciliationProjection(ctx, recovered, binding);
    throw new MemoryReconciliationError(
      "memory_reconciliation_outcome_uncertain",
      "Atomic memory reconciliation result is not bound to the invocation saga."
    );
  }
  return applyReconciliationProjection(ctx, result, binding);
}

export function appendFact(ctx: SupabaseStoreContext, fact: FactRecord): FactRecord {
  // Mirror appendMemory + the in-memory appendFact: retire any live prior for the same
  // (entityType, entityId, predicate) and flush each one's invalidAt to the durable row (an
  // EXISTING column — no migration). Keep upsert-by-id so a same-id re-append stays a single row,
  // identical to InMemoryHubStore (store-behavioral-parity).
  assertStorableFact(fact); // INV1: never persist an inferred fact (use InferredCorrelation)
  const index = ctx.dataset.facts.findIndex((item) => item.id === fact.id);
  const supersededIds = applyFactSupersession(ctx.dataset, fact);
  if (index >= 0) ctx.dataset.facts[index] = fact;
  else ctx.dataset.facts.push(fact);
  ctx.enqueue(() => persistFact(ctx, fact));
  for (const priorId of supersededIds) {
    const prior = ctx.dataset.facts.find((item) => item.id === priorId);
    if (prior) ctx.enqueue(() => persistFact(ctx, prior));
  }
  return fact;
}

export async function persistFact(ctx: SupabaseStoreContext, fact: FactRecord) {
  const refs = await ctx.resolveScope(fact.workspaceId, fact.projectId);
  const factId = isUuid(fact.id) ? fact.id : deterministicUuid(`fact:${fact.id}`);
  await ctx.upsert("facts", {
    id: factId,
    ...scopedRow(refs, fact),
    entity_type: fact.entityType,
    entity_id: fact.entityId,
    predicate: fact.predicate,
    value: fact.value,
    source: fact.source,
    confidence: fact.confidence,
    provenance: fact.provenance ?? "confirmed",
    supersedes: fact.supersedes ?? null,
    source_receipt_id: fact.sourceReceiptId ?? null,
    valid_at: fact.validAt ?? null,
    invalid_at: fact.invalidAt ?? null,
    created_at: fact.createdAt
  });
  ctx.idAliases.set(fact.id, factId);
}

export async function persistMemoryProviderConnection(ctx: SupabaseStoreContext, connection: MemoryProviderConnection) {
  const refs = await ctx.resolveActorRefs(connection);
  await ctx.upsert("memory_provider_connections", {
    id: isUuid(connection.id) ? connection.id : deterministicUuid(`memory-provider:${connection.id}`),
    ...scopedRow(refs, connection),
    provider: connection.provider,
    actor_id: refs.actorId,
    owner_id: refs.ownerId,
    agent_caller: connection.agentCaller,
    credential_ref: connection.credentialRef ?? null,
    key_preview: connection.keyPreview ?? null,
    status: connection.status,
    claim_command: connection.claimCommand,
    claim_url: connection.claimUrl ?? null,
    last_synced_at: connection.lastSyncedAt ?? null,
    created_at: connection.createdAt,
    updated_at: connection.updatedAt,
    metadata: connection.metadata ?? {}
  });
}

export async function persistMemoryOffloadCandidate(ctx: SupabaseStoreContext, candidate: MemoryOffloadCandidate) {
  const refs = await ctx.resolveActorRefs(candidate);
  await ctx.upsert("memory_offload_candidates", {
    id: isUuid(candidate.id) ? candidate.id : deterministicUuid(`memory-offload:${candidate.id}`),
    ...scopedRow(refs, candidate),
    owner_id: refs.ownerId,
    provider_connection_id: candidate.providerConnectionId && isUuid(candidate.providerConnectionId) ? candidate.providerConnectionId : null,
    actor_id: refs.actorId,
    namespace: candidate.namespace,
    subject: candidate.subject,
    content: candidate.content,
    source: candidate.source,
    confidence: candidate.confidence,
    status: candidate.status,
    origin_path: candidate.originPath ?? null,
    source_receipt_ids: candidate.sourceReceiptIds.filter(isUuid),
    metadata: candidate.metadata ?? {},
    created_at: candidate.createdAt
  });
}

// --- Store-level memory orchestration, extracted from supabase-store.ts ---

export function recordMemory(ctx: SupabaseStoreContext, input: MemoryStoreInput): { memory: MemoryRecord; receipt: ToolCallReceipt } {
  const memory = createMemoryRecord(input);
  // Append first so P5.R4 supersession stamps memory.supersedes, then surface the retired
  // ids in the receipt (UUIDs only — never the memory content).
  appendMemory(ctx, memory);
  const supersededIds = memory.supersedes ?? [];
  const receipt = ctx.appendReceipt(createReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    sessionId: input.sessionId,
    toolName: "hub_record_memory",
    riskLevel: "write",
    status: "planned",
    outputHash: sha256(memory),
    metadata: supersededIds.length > 0 ? { supersededIds } : undefined,
    input: memory
  }));
  ctx.autoMarkSeatPrivate({
    workspaceId: input.workspaceId,
    actorId: input.actorId,
    resourceKind: "memory",
    resourceId: memory.id,
    projectId: input.projectId
  });
  return { memory, receipt };
}

export function confirmMemoryOffload(ctx: SupabaseStoreContext, input: ConfirmMemoryOffloadStoreInput): ConfirmMemoryOffloadStoreResult {
  const existing = findMemoryOffloadCandidate(ctx.dataset, input);
  if (!existing) throw new Error(`Unknown memory offload candidate in scope: ${input.candidateId}`);
  if (existing.status === "offloaded") {
    return {
      candidate: existing,
      reconciliationProposal: buildMemoryReconciliationProposalFromOffload(existing),
      idempotent: true
    };
  }
  const result = confirmMemoryOffloadOnDataset(ctx.dataset, input);
  const receipt = ctx.appendReceipt(createReceipt({
    workspaceId: result.memory.workspaceId,
    projectId: result.memory.projectId,
    actorId: input.actorId ?? result.candidate.actorId,
    toolName: "hub_confirm_memory_offload",
    riskLevel: "write",
    status: "executed",
    outputHash: sha256({
      memoryId: undefined,
      candidateId: result.candidate.id,
      supersededIds: [],
      reconciliationRequired: true,
      providerEventId: result.candidate.metadata?.providerEventId,
      externalMemoryIds: result.candidate.metadata?.externalMemoryIds
    }),
    input: {
      candidateId: result.candidate.id,
      providerEventId: result.candidate.metadata?.providerEventId
    }
  }));
  result.candidate.metadata = {
    ...(result.candidate.metadata ?? {}),
    providerConfirmationReceiptId: receipt.id
  };
  const reconciliationProposal = buildMemoryReconciliationProposalFromOffload(result.candidate);
  ctx.enqueue(() => persistMemoryOffloadCandidate(ctx, result.candidate));
  return {
    memory: undefined,
    candidate: result.candidate,
    receipt,
    reconciliationProposal,
    idempotent: false
  };
}
