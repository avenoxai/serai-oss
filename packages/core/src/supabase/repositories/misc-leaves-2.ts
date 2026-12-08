import type { SupabaseStoreContext } from "../context.js";
import type { AppendPersistOptions } from "../../contracts/kernel-ledgers.js";
import {
  deterministicUuid,
  getRowArray,
  getRowBoolean,
  getRowObject,
  getRowOptionalObject,
  getRowString,
  isUuid,
  rowScope,
  scopedRow,
  type DbRecord,
  type SupabaseResult
} from "../row-mappers.js";
import { createReceipt, sha256 } from "../../receipt.js";
import type {
  ActorScopeIntentState,
  AgentSession,
  AgentSessionIntentState,
  CompactionArtifact,
  ToolCallReceipt,
  ToolInvocationAttemptRecord,
  ToolInvocationOutboxRecord,
  UUID
} from "../../types.js";

export async function assertDurableSessionBinding(ctx: SupabaseStoreContext, input: {
  sessionId: UUID;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
}): Promise<DbRecord | undefined> {
  const { data, error } = await ctx.client
    .from("sessions")
    .select("id, workspace_id, project_id, agent_id, title, state, created_at, updated_at")
    .eq("id", input.sessionId)
    .maybeSingle() as SupabaseResult<DbRecord>;
  if (error) throw new Error(`sessions binding lookup failed: ${error.message}`);
  if (!data) return undefined;
  if (
    getRowString(data, "workspace_id") !== input.workspaceId ||
    (getRowString(data, "project_id") ?? null) !== (input.projectId ?? null) ||
    getRowString(data, "agent_id") !== input.actorId
  ) {
    throw new Error(
      `Session ${input.sessionId} is bound to a different workspace/actor/project scope; refusing a cross-tenant session-intent write.`
    );
  }
  return data;
}

export function setSessionIntentState(ctx: SupabaseStoreContext, input: {
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  sessionId: UUID;
  intent: AgentSessionIntentState | null;
  idempotencyKey?: string;
}, options: AppendPersistOptions = {}): { session: AgentSession; receipt: ToolCallReceipt } {
  const now = input.intent?.updatedAt ?? new Date().toISOString();
  let session = ctx.dataset.sessions.find((item) => item.id === input.sessionId);
  // Tenant isolation: a session id is not an authorization boundary. Refuse to mutate a session
  // bound to a different workspace, actor, or normalized project scope rather than clobbering it.
  if (session && (
    session.workspaceId !== input.workspaceId ||
    session.actorId !== input.actorId ||
    (session.projectId ?? null) !== (input.projectId ?? null)
  )) {
    throw new Error(
      `Session ${input.sessionId} is bound to a different workspace/actor/project scope; refusing a cross-tenant session-intent write.`
    );
  }
  if (!session) {
    session = {
      id: input.sessionId,
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      scope: input.projectId ? "project" : "global",
      actorId: input.actorId,
      state: {},
      createdAt: now,
      updatedAt: now
    };
    ctx.dataset.sessions.push(session);
  }
  const previousHash = (session.state.intent as AgentSessionIntentState | undefined)?.hash ?? null;
  const nextState: Record<string, unknown> = { ...session.state };
  if (input.intent) {
    nextState.intent = input.intent;
  } else {
    delete nextState.intent;
  }
  session.state = nextState;
  session.updatedAt = now;
  // Queue the guarded session write before its success receipt. The durable receipt path also
  // re-verifies this session binding through resolveSessionId, so a hidden sibling conflict can
  // neither relink the row nor leave an executed receipt claiming that the rejected write landed.
  const persisted = session;
  ctx.enqueue(() => persistSessionIntentState(ctx, persisted));
  const receipt = ctx.appendReceipt(createReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    sessionId: input.sessionId,
    toolName: "hub_set_session_intent",
    riskLevel: "write",
    status: "executed",
    idempotencyKey: input.idempotencyKey,
    outputHash: sha256({ sessionId: input.sessionId, intentHash: input.intent?.hash ?? null }),
    input: { sessionId: input.sessionId, cleared: input.intent === null },
    metadata: { previousIntentHash: previousHash, nextIntentHash: input.intent?.hash ?? null }
  }), options);
  return { session, receipt };
}

export function setActorScopeIntentState(ctx: SupabaseStoreContext, input: {
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  intent: AgentSessionIntentState | null;
  idempotencyKey?: string;
}, options: AppendPersistOptions = {}): { state?: ActorScopeIntentState; receipt: ToolCallReceipt } {
  const now = input.intent?.updatedAt ?? new Date().toISOString();
  const index = ctx.dataset.actorScopeIntentStates.findIndex((item) =>
    item.workspaceId === input.workspaceId &&
    item.actorId === input.actorId &&
    (item.projectId ?? "") === (input.projectId ?? "")
  );
  const existing = index >= 0 ? ctx.dataset.actorScopeIntentStates[index] : undefined;
  const previousHash = existing?.intent.hash ?? null;
  let state: ActorScopeIntentState | undefined;
  if (input.intent) {
    state = {
      id: existing?.id ?? `actor_intent_${sha256({ workspaceId: input.workspaceId, projectId: input.projectId ?? null, actorId: input.actorId }).slice(0, 24)}`,
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      scope: input.projectId ? "project" : "global",
      actorId: input.actorId,
      intent: input.intent,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now
    };
    if (index >= 0) ctx.dataset.actorScopeIntentStates[index] = state;
    else ctx.dataset.actorScopeIntentStates.push(state);
  } else if (index >= 0) {
    ctx.dataset.actorScopeIntentStates.splice(index, 1);
  }
  const receipt = ctx.appendReceipt(createReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    toolName: "hub_set_actor_scope_intent",
    riskLevel: "write",
    status: "executed",
    idempotencyKey: input.idempotencyKey,
    outputHash: sha256({
      actorId: input.actorId,
      projectId: input.projectId ?? null,
      intentHash: input.intent?.hash ?? null
    }),
    input: { actorId: input.actorId, cleared: input.intent === null },
    metadata: { previousIntentHash: previousHash, nextIntentHash: input.intent?.hash ?? null }
  }), options);
  ctx.enqueue(() => persistActorScopeIntentState(ctx, input, state));
  return { state, receipt };
}

// R01-wire — durable persistence for one tool-invocation saga row. Upsert in memory on id, then
// enqueue a durable upsert to tool_invocation_sagas so each ledger transition survives a crash.
export function appendToolInvocationOutboxRecord(ctx: SupabaseStoreContext, record: ToolInvocationOutboxRecord): ToolInvocationOutboxRecord {
  ctx.dataset.toolInvocationOutbox ??= [];
  const index = ctx.dataset.toolInvocationOutbox.findIndex((item) => item.id === record.id);
  if (index >= 0) {
    ctx.dataset.toolInvocationOutbox[index] = record;
  } else {
    ctx.dataset.toolInvocationOutbox.push(record);
  }
  ctx.enqueue(() => persistToolInvocationOutboxRecord(ctx, record));
  return record;
}

export function appendCompactionArtifact(ctx: SupabaseStoreContext, artifact: CompactionArtifact): CompactionArtifact {
  const index = ctx.dataset.compactionArtifacts.findIndex((item) => item.id === artifact.id);
  if (index >= 0) {
    ctx.dataset.compactionArtifacts[index] = artifact;
  } else {
    ctx.dataset.compactionArtifacts.push(artifact);
  }
  ctx.enqueue(() => persistCompactionArtifact(ctx, artifact));
  return artifact;
}

export function appendToolInvocationAttempt(ctx: SupabaseStoreContext, attempt: ToolInvocationAttemptRecord): ToolInvocationAttemptRecord {
  ctx.enqueue(() => persistToolInvocationAttempt(ctx, attempt));
  return attempt;
}

export async function persistSessionIntentState(ctx: SupabaseStoreContext, session: AgentSession) {
  const refs = await ctx.resolveActorRefs({
    workspaceId: session.workspaceId,
    projectId: session.projectId,
    actorId: session.actorId
  });
  const sessionId = isUuid(session.id) ? session.id : deterministicUuid(`session:${session.id}`);
  // Hydration is project-scoped, while sessions.id is globally unique. Always inspect the durable
  // row by id before writing: a sibling-project row can legitimately be absent from ctx.dataset.
  // The DB immutability trigger closes the SELECT/upsert race; this lookup also makes old,
  // not-yet-migrated deployments fail closed for already-present conflicts.
  const durable = await assertDurableSessionBinding(ctx, {
    sessionId,
    workspaceId: refs.workspaceId,
    projectId: refs.projectId,
    actorId: refs.actorId
  });
  const state = durable ? { ...getRowObject(durable, "state") } : { ...(session.state ?? {}) };
  if (durable) {
    if (Object.prototype.hasOwnProperty.call(session.state ?? {}, "intent") && session.state.intent !== undefined) {
      state.intent = session.state.intent;
    } else {
      delete state.intent;
    }
  }
  await ctx.upsert("sessions", {
    id: sessionId,
    ...scopedRow(refs, session),
    agent_id: refs.actorId,
    title: durable ? (durable.title ?? null) : (session.title ?? session.id),
    state,
    created_at: durable ? durable.created_at : session.createdAt,
    updated_at: session.updatedAt
  });
}

export async function persistActorScopeIntentState(
  ctx: SupabaseStoreContext,
  input: { workspaceId: UUID; projectId?: UUID; actorId: UUID },
  state?: ActorScopeIntentState
) {
  try {
    const refs = await ctx.resolveScope(input.workspaceId, input.projectId);
    const actorAlias = ctx.resolveAlias(input.actorId);
    const actorId = isUuid(actorAlias) ? actorAlias : refs.ownerId;
    const id = deterministicUuid(`actor-scope-intent:${refs.workspaceId}:${refs.projectId ?? "global"}:${actorId}`);
    if (!state) {
      ctx.recordStoreWrite("actor_scope_intents", "delete");
      const query = ctx.client.from("actor_scope_intents").delete().eq("id", id);
      const { error } = await query as SupabaseResult<null>;
      if (error) throw error;
      return;
    }
    await ctx.upsert("actor_scope_intents", {
      id,
      ...scopedRow(refs, state),
      actor_id: actorId,
      intent: state.intent,
      created_at: state.createdAt,
      updated_at: state.updatedAt
    });
  } catch (error) {
    if (ctx.isMissingTableError(error)) {
      console.warn("[serai] actor_scope_intents table missing; sticky intent persistence is in-memory until migrations run.");
      return;
    }
    throw error;
  }
}

// R01-wire — one durable upsert per saga transition. The row id is the ledger's own id (the
// orchestrator allocates a real UUID), so onConflict="id" overwrites the same row as it walks
// pending_effect → effect_observed → terminal. FKs (final_receipt_id, approval_id) resolve to a
// durable UUID only when the referenced row is already persisted; otherwise null (the migration
// declares those FKs `on delete set null`, never blocking the saga write on FK timing).
export async function persistToolInvocationOutboxRecord(ctx: SupabaseStoreContext, record: ToolInvocationOutboxRecord) {
  const refs = await ctx.resolveActorRefs({
    workspaceId: record.workspaceId,
    projectId: record.projectId,
    actorId: record.actorId
  });
  const sagaId = isUuid(record.id) ? record.id : deterministicUuid(`tool-invocation-saga:${record.id}`);
  // The pre-allocated final receipt id is pinned BEFORE the receipt exists, so it must be stored
  // durably as-is (not resolved against an existing receipt, which nulls it pre-finalize and
  // breaks crash recovery). The FK to tool_call_receipts was dropped in
  // 20260620000200_tool_invocation_sagas_final_receipt_id_durable.sql precisely so this id can
  // persist before its receipt exists.
  const finalReceiptId = record.finalReceiptId
    ? isUuid(record.finalReceiptId)
      ? record.finalReceiptId
      : deterministicUuid(`tool-invocation-saga-receipt:${record.finalReceiptId}`)
    : null;
  const approvalAlias = record.approvalId ? ctx.resolveAlias(record.approvalId) : undefined;
  const approvalId = approvalAlias && isUuid(approvalAlias) ? approvalAlias : null;
  await ctx.upsert("tool_invocation_sagas", {
    id: sagaId,
    ...scopedRow(refs, record),
    actor_id: refs.actorId,
    session_id: record.sessionId && isUuid(record.sessionId) ? record.sessionId : null,
    tool_name: record.toolName,
    provider: record.provider,
    input_hash: record.inputHash,
    idempotent: record.idempotent,
    final_receipt_id: finalReceiptId,
    approval_id: approvalId,
    provider_idempotency_key: record.providerIdempotencyKey ?? null,
    provider_trace_id: record.providerTraceId ?? null,
    output_hash: record.outputHash ?? null,
    input_payload: record.inputPayload ?? null,
    result_envelope: record.resultEnvelope ?? null,
    state: record.state,
    attempt_count: record.attemptCount,
    last_error: record.lastError ?? null,
    created_at: record.createdAt,
    updated_at: record.updatedAt
  });
}

export async function persistCompactionArtifact(ctx: SupabaseStoreContext, artifact: CompactionArtifact) {
  const refs = await ctx.resolveActorRefs({ workspaceId: artifact.workspaceId, projectId: artifact.projectId, actorId: artifact.actorId });
  await ctx.upsert("compaction_artifacts", {
    id: isUuid(artifact.id) ? artifact.id : deterministicUuid(`compaction-artifact:${artifact.id}`),
    ...scopedRow(refs, artifact),
    owner_id: refs.ownerId,
    kind: artifact.kind,
    title: artifact.title,
    summary: artifact.summary,
    actor_id: refs.actorId,
    surface: artifact.surface,
    session_id: artifact.sessionId && isUuid(ctx.resolveAlias(artifact.sessionId)) ? ctx.resolveAlias(artifact.sessionId) : null,
    run_id: artifact.runId && isUuid(ctx.resolveAlias(artifact.runId)) ? ctx.resolveAlias(artifact.runId) : null,
    source_run_id: artifact.sourceRunId && isUuid(ctx.resolveAlias(artifact.sourceRunId)) ? ctx.resolveAlias(artifact.sourceRunId) : null,
    source_event_ids: artifact.sourceEventIds.map((id) => ctx.resolveAlias(id)).filter(isUuid),
    source_receipt_ids: artifact.sourceReceiptIds.map((id) => ctx.resolveAlias(id)).filter(isUuid),
    safe_content: artifact.safeContent,
    content_hash: artifact.contentHash,
    receipt_id: artifact.receiptId && isUuid(ctx.resolveAlias(artifact.receiptId)) ? ctx.resolveAlias(artifact.receiptId) : null,
    created_at: artifact.createdAt,
    metadata: artifact.metadata ?? {}
  });
}

export async function persistToolInvocationAttempt(ctx: SupabaseStoreContext, attempt: ToolInvocationAttemptRecord) {
  const refs = await ctx.resolveActorRefs(attempt);
  const sessionId = await ctx.resolveSessionId(refs, refs.actorId, attempt.sessionId);
  const approvalId = attempt.approvalId ? ctx.resolveAlias(attempt.approvalId) : undefined;
  const receiptId = attempt.receiptId ? ctx.resolveAlias(attempt.receiptId) : undefined;
  const canonicalToolId = attempt.canonicalToolId ? ctx.resolveAlias(attempt.canonicalToolId) : undefined;
  await ctx.upsert("tool_invocation_attempts", {
    id: isUuid(attempt.id) ? attempt.id : deterministicUuid(`tool-invocation-attempt:${attempt.id}`),
    ...scopedRow(refs, { scope: refs.projectId ? "project" : "global" }),
    actor_id: refs.actorId,
    session_id: sessionId ?? null,
    tool_name: attempt.toolName,
    canonical_tool_id: canonicalToolId && isUuid(canonicalToolId) ? canonicalToolId : null,
    provider: attempt.provider,
    input_hash: attempt.inputHash,
    approval_id: approvalId && isUuid(approvalId) ? approvalId : null,
    receipt_id: receiptId && isUuid(receiptId) ? receiptId : null,
    status: attempt.status,
    idempotency_key: attempt.idempotencyKey ?? null,
    provider_trace_id: attempt.providerTraceId ?? null,
    metadata: attempt.metadata ?? {},
    started_at: attempt.startedAt,
    completed_at: attempt.completedAt ?? null
  });
}

export const mapCompactionArtifactRow = (row: DbRecord): CompactionArtifact => ({
  ...rowScope(row),
  id: String(row.id),
  kind: String(row.kind) as CompactionArtifact["kind"],
  title: String(row.title),
  summary: String(row.summary),
  actorId: String(row.actor_id),
  surface: String(row.surface) as CompactionArtifact["surface"],
  sessionId: getRowString(row, "session_id"),
  runId: getRowString(row, "run_id"),
  sourceRunId: getRowString(row, "source_run_id"),
  sourceEventIds: getRowArray(row, "source_event_ids"),
  sourceReceiptIds: getRowArray(row, "source_receipt_ids"),
  safeContent: getRowObject(row, "safe_content"),
  contentHash: String(row.content_hash),
  receiptId: String(row.receipt_id),
  createdAt: String(row.created_at),
  metadata: getRowObject(row, "metadata")
});

export function mapToolInvocationOutboxRow(row: DbRecord): ToolInvocationOutboxRecord {
  const rawState = String(row.state) as ToolInvocationOutboxRecord["state"];
  const finalReceiptId = getRowString(row, "final_receipt_id");
  const missingFinalReceiptId = !finalReceiptId && rawState !== "compensated" && rawState !== "needs_manual";
  return {
    ...rowScope(row),
    id: String(row.id),
    actorId: String(row.actor_id),
    sessionId: getRowString(row, "session_id"),
    toolName: String(row.tool_name),
    provider: String(row.provider),
    inputHash: String(row.input_hash),
    idempotent: getRowBoolean(row, "idempotent"),
    finalReceiptId: finalReceiptId ?? String(row.id),
    approvalId: getRowString(row, "approval_id"),
    providerIdempotencyKey: getRowString(row, "provider_idempotency_key"),
    providerTraceId: getRowString(row, "provider_trace_id"),
    outputHash: getRowString(row, "output_hash"),
    inputPayload: getRowOptionalObject(row, "input_payload"),
    resultEnvelope: getRowOptionalObject(row, "result_envelope"),
    state: missingFinalReceiptId ? "needs_manual" : rawState,
    attemptCount: Number(row.attempt_count ?? 1),
    lastError: getRowString(row, "last_error") ?? (missingFinalReceiptId
      ? "legacy saga row is missing final_receipt_id; manual recovery is required before finalization"
      : undefined),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at)
  };
}
