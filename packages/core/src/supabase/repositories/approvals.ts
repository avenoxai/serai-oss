import type { SupabaseStoreContext } from "../context.js";
import {
  deterministicUuid,
  getRowObject,
  isUuid,
  scopedRow,
  type DbRecord,
  type SupabaseResult
} from "../row-mappers.js";
import type { ApprovalPlan } from "../../approvals.js";
import type { UUID } from "../../types.js";
import { isoInstantToEpochMs } from "../../iso-instant.js";

import {
  type ApprovalInput,
  type ExpireApprovalStoreInput,
  APPROVAL_DECISION_RUN_EVENT_SKIP_KEY,
  approvalDecisionRunEventSkipReason,
  approvalLifetimeState,
  createApprovalPlan,
  findApprovalRequestReplay,
  isHostExecutionTicketApproval
} from "../../approvals.js";
import { createReceipt } from "../../receipt.js";
import type { DecideApprovalStoreInput } from "../../store.js";
import {
  buildApprovalDecidedRunEventInput,
  buildApprovalDecisionReceiptInput,
  buildApprovalExpiryReceiptInput,
  planApprovalDecision,
  planApprovalExpiry
} from "../../store/contract.js";
import type { ToolCallReceipt } from "../../types.js";
import { appendReceiptWithPersistence, persistReceipt } from "./receipts.js";
export function appendApproval(ctx: SupabaseStoreContext, approval: ApprovalPlan["approval"]): ApprovalPlan["approval"] {
  const existing = ctx.dataset.approvals.find((item) => item.requestHash && item.requestHash === approval.requestHash);
  if (existing) return existing;
  ctx.dataset.approvals.push(approval);
  const request = structuredClone(approval);
  ctx.enqueue(() => persistApproval(ctx, request));
  return approval;
}

export function consumeApproval(ctx: SupabaseStoreContext, approvalId: UUID, receiptId: UUID, consumedAt = new Date().toISOString()): ApprovalPlan["approval"] | undefined {
  const index = ctx.dataset.approvals.findIndex((item) => item.id === approvalId);
  if (index < 0) return undefined;
  const existing = ctx.dataset.approvals[index]!;
  if (existing.status !== "approved" && !(existing.status === "pending" && isHostExecutionTicketApproval(existing))) return undefined;
  const finalizingReservation = existing.consumptionReservationId === receiptId;
  const hubClockMs = Date.now();
  const consumedAtMs = isoInstantToEpochMs(consumedAt);
  if (!finalizingReservation
    && (consumedAtMs === null || approvalLifetimeState(existing, hubClockMs).expired
      || approvalLifetimeState(existing, Math.max(hubClockMs, consumedAtMs)).expired)) return undefined;
  // Two-phase consume continuity: an approval reserved before the side effect ran
  // (`reserve_approval_once` stamps consumedAt + consumptionReservationId but NOT
  // consumed_receipt_id) is finalized by the SAME receipt id whose value equals that
  // reservation id. Treat that as the same logical owner finishing its own consume — not a
  // conflicting double-consume — so finalization (orchestrator post-execution) does not
  // spuriously fail on an operation that actually succeeded. A genuine foreign double-consume
  // (consumedReceiptId already pinned to a different receipt) still rejects.
  const ownsReservation = existing.consumptionReservationId === receiptId;
  if (existing.consumedAt && existing.consumedReceiptId !== receiptId && !ownsReservation) {
    return undefined;
  }
  const approval = {
    ...existing,
    // Preserve the original reservation timestamp if this consume is finalizing a prior
    // reservation, so the persisted consumed_at stays monotonic with the reservation.
    consumedAt: ownsReservation && existing.consumedAt ? existing.consumedAt : consumedAt,
    consumedReceiptId: receiptId,
    consumptionReservationId: existing.consumptionReservationId ?? receiptId
  };
  ctx.dataset.approvals[index] = approval;
  if (ctx.dataset.receipts.some((receipt) => receipt.id === receiptId)) {
    ctx.enqueue(() => persistApprovalConsumption(ctx, approval, receiptId, approval.consumedAt ?? consumedAt));
  }
  return approval;
}

// PostgREST parses error JSON without validating code. Even JSON-only objects
// (for example { toString: null }) can throw during primitive conversion; retain
// the RPC's diagnostic or ordinary consumed-refusal instead of masking it.
function isUniqueViolationCode(code: unknown): boolean {
  try { return String(code) === "23505"; }
  catch { return false; }
}

export async function reserveApprovalConsumption(ctx: SupabaseStoreContext, approvalId: UUID, reservationId: UUID, consumedAt = new Date().toISOString()): Promise<ApprovalPlan["approval"] | undefined> {
  const index = ctx.dataset.approvals.findIndex((item) => item.id === approvalId);
  if (index < 0) return undefined;
  const approval = ctx.dataset.approvals[index]!;
  const hubClockMs = Date.now();
  const consumedAtMs = isoInstantToEpochMs(consumedAt);
  if (approval.consumptionReservationId !== reservationId
    && (consumedAtMs === null || approvalLifetimeState(approval, hubClockMs).expired
      || approvalLifetimeState(approval, Math.max(hubClockMs, consumedAtMs)).expired)) return undefined;
  const resolvedApprovalId = ctx.resolveAlias(approval.id);
  const durableApprovalId = isUuid(resolvedApprovalId) ? resolvedApprovalId : deterministicUuid(`approval:${resolvedApprovalId}`);
  // Host transport tickets are pending internal state and have their own checked claim
  // path. They must not be converted into human-approved requests to use the human RPC.
  if (isHostExecutionTicketApproval(approval)) {
    ctx.recordStoreWrite("reserve_approval_once", "rpc");
    const { data, error } = await ctx.client.rpc("reserve_approval_once", {
      p_approval_id: durableApprovalId, p_reservation_id: reservationId, p_consumed_at: consumedAt
    }) as SupabaseResult<DbRecord>;
    if (error) {
      if (isUniqueViolationCode((error as { code?: unknown }).code)) return undefined;
      throw new Error(`reserve_approval_once rpc failed: ${error.message}`);
    }
    if (!data?.id) return undefined;
    mutateApproval(ctx, approval, data);
    return approval;
  }
  // The database rechecks the exact hydrated request binding and its own clock atomically.
  // Caller time is diagnostic only; it must not extend an expired durable approval.
  void consumedAt;
  const refs = await ctx.resolveActorRefs(approval);
  const sessionId = await ctx.resolveSessionId(refs, refs.actorId, approval.sessionId);
  ctx.recordStoreWrite("approval_reserve", "rpc");
  const { data, error } = await ctx.client.rpc("approval_reserve", {
    p_approval_id: durableApprovalId,
    p_reservation_id: reservationId,
    p_binding: {
      workspace_id: refs.workspaceId, project_id: refs.projectId ?? null, actor_id: refs.actorId,
      session_id: sessionId ?? null, surface: approval.surface ?? null,
      run_id: approval.runId && isUuid(approval.runId) ? approval.runId : null,
      tool_name: approval.toolName, risk: approval.riskLevel,
      input_hash: approval.inputHash ?? null, request_hash: approval.requestHash ?? null
    }
  }) as SupabaseResult<DbRecord>;
  if (error) {
    if (isUniqueViolationCode((error as { code?: unknown }).code) || /already been consumed/i.test(error.message)) {
      return undefined;
    }
    throw new Error(`approval_reserve rpc failed: ${error.message}`);
  }
  if (!data?.id) return undefined;
  mutateApproval(ctx, approval, data);
  return approval;
}

export function releaseApprovalConsumption(ctx: SupabaseStoreContext, approvalId: UUID, receiptId: UUID): ApprovalPlan["approval"] | undefined {
  const index = ctx.dataset.approvals.findIndex((item) => item.id === approvalId);
  if (index < 0) return undefined;
  const existing = ctx.dataset.approvals[index]!;
  // Release a finalized consume OR an outstanding reservation taken by this same id.
  if (existing.consumedReceiptId !== receiptId && existing.consumptionReservationId !== receiptId) {
    return undefined;
  }
  const approval = {
    ...existing,
    consumedAt: undefined,
    consumedReceiptId: undefined,
    consumptionReservationId: undefined
  };
  ctx.dataset.approvals[index] = approval;
  return approval;
}

export async function releaseApprovalConsumptionReservation(ctx: SupabaseStoreContext, approvalId: UUID, reservationId: UUID): Promise<ApprovalPlan["approval"] | undefined> {
  const index = ctx.dataset.approvals.findIndex((item) => item.id === approvalId);
  if (index < 0) return undefined;
  const approval = ctx.dataset.approvals[index]!;
  const resolvedApprovalId = ctx.resolveAlias(approval.id);
  const durableApprovalId = isUuid(resolvedApprovalId) ? resolvedApprovalId : deterministicUuid(`approval:${resolvedApprovalId}`);
  ctx.recordStoreWrite("release_approval_reservation", "rpc");
  const { data, error } = await ctx.client.rpc("release_approval_reservation", {
    p_approval_id: durableApprovalId,
    p_reservation_id: reservationId
  }) as SupabaseResult<DbRecord>;
  if (error) throw new Error(`release_approval_reservation rpc failed: ${error.message}`);
  if (data) {
    mutateApproval(ctx, approval, data);
    return approval;
  }
  // The release RPC matched nothing (it returns no row unless `consumption_reservation_id =
  // p_reservation_id AND consumed_receipt_id IS NULL`). Two very different situations land here:
  //  1. The approval row was never durably persisted yet (appendApproval's enqueued
  //     persistApproval has not flushed / aliased demo flows) — the original purpose of the
  //     hydrated fallback below: release locally so the orchestrator's normal
  //     failed-pre-dispatch release keeps working on rows that only exist in the dataset.
  //  2. The durable row EXISTS but the RPC refused: the consume is FINALIZED
  //     (consumed_receipt_id is set) or the reservation id does not match. Falling back to the
  //     hydrated-only mutation here would report a release that never happened durably —
  //     the F1 force-release hatch would falsely claim a finalized one-time approval was
  //     reopened while the durable row stays consumed, and the hydrated dataset would desync.
  // Distinguish them with a fresh durable read and fail closed (undefined) on (2).
  const { data: durableRow, error: lookupError } = await ctx.client
    .from("approval_requests")
    .select("id")
    .eq("id", durableApprovalId)
    .maybeSingle() as SupabaseResult<DbRecord>;
  if (lookupError) throw new Error(`approval_requests release lookup failed: ${lookupError.message}`);
  if (durableRow) return undefined;
  return releaseApprovalConsumption(ctx, approvalId, reservationId);
}

export async function persistApproval(ctx: SupabaseStoreContext, approval: ApprovalPlan["approval"]) {
  const refs = await ctx.resolveActorRefs(approval);
  const sessionId = await ctx.resolveSessionId(refs, refs.actorId, approval.sessionId);
  const approvalId = isUuid(approval.id) ? approval.id : deterministicUuid(`approval:${approval.id}`);
  const findExistingByRequestHash = async (): Promise<DbRecord | undefined> => {
    if (!approval.requestHash) return undefined;
    const { data, error } = await ctx.client
      .from("approval_requests")
      .select("*")
      .eq("workspace_id", refs.workspaceId)
      .eq("actor_id", refs.actorId)
      .eq("request_hash", approval.requestHash)
      .maybeSingle() as SupabaseResult<DbRecord>;
    if (error) throw new Error(`approval_requests request hash lookup failed: ${error.message}`);
    return data?.id ? data : undefined;
  };
  const existing = await findExistingByRequestHash();
  if (existing && String(existing.id) !== approvalId) {
    const previousId = approval.id;
    mutateApproval(ctx, approval, existing);
    ctx.idAliases.set(previousId, approval.id);
    return;
  }
  // approval.requestReceiptId and receipt.approvalId form a circular FK pair. The receipt
  // persists AFTER this approval (same FIFO write queue), so referencing it here would fail
  // approval_requests_request_receipt_id_fkey, and the receipt insert would then fail
  // tool_call_receipts_approval_id_fkey — the whole gated path dies on ordering. Reference
  // the receipt only once its row exists; requestApproval() enqueues a backfill re-persist.
  let requestReceiptId: string | null = null;
  const requestReceiptRef = approval.requestReceiptId ? ctx.resolveAlias(approval.requestReceiptId) : undefined;
  if (requestReceiptRef && isUuid(requestReceiptRef)) {
    const { data: receiptRow } = await ctx.client
      .from("tool_call_receipts")
      .select("id")
      .eq("id", requestReceiptRef)
      .maybeSingle() as SupabaseResult<DbRecord>;
    if (receiptRow?.id) requestReceiptId = requestReceiptRef;
  }
  ctx.recordStoreWrite("approval_request_create", "rpc");
  const { data, error } = await ctx.client.rpc("approval_request_create", { p_request: {
    id: approvalId,
    ...scopedRow(refs, { scope: refs.projectId ? "project" : "global" }),
    actor_id: refs.actorId,
    session_id: sessionId ?? null,
    tool_name: approval.toolName,
    reason: approval.reason,
    decision_note: approval.details ?? null,
    risk: approval.riskLevel,
    status: "pending",
    surface: approval.surface ?? null,
    run_id: approval.runId && isUuid(approval.runId) ? approval.runId : null,
    policy_decision_event_id: approval.policyDecisionEventId && isUuid(approval.policyDecisionEventId) ? approval.policyDecisionEventId : null,
    request_receipt_id: requestReceiptId,
    request_hash: approval.requestHash ?? null,
    input_hash: approval.inputHash ?? null,
    reusable: approval.reusable ?? false,
    requested_at: approval.requestedAt,
    expires_at: approval.expiresAt ?? null,
    metadata: approval.metadata ?? {}
    } }) as SupabaseResult<DbRecord>;
  if (error) {
    const duplicate = await findExistingByRequestHash();
    if (duplicate && String(duplicate.id) !== approvalId) {
      const previousId = approval.id;
      mutateApproval(ctx, approval, duplicate);
      ctx.idAliases.set(previousId, approval.id);
      return;
    }
    throw new Error(`approval_request_create rpc failed: ${error.message}`);
  }
  if (data) mutateApproval(ctx, approval, data);
}

export async function persistApprovalConsumption(ctx: SupabaseStoreContext, approval: ApprovalPlan["approval"], receiptId: UUID, consumedAt: string) {
  if (!isUuid(receiptId)) return;
  const resolvedApprovalId = ctx.resolveAlias(approval.id);
  const approvalId = isUuid(resolvedApprovalId) ? resolvedApprovalId : deterministicUuid(`approval:${resolvedApprovalId}`);
  ctx.recordStoreWrite("consume_approval_once", "rpc");
  const { data, error } = await ctx.client.rpc("consume_approval_once", {
    p_approval_id: approvalId,
    p_receipt_id: receiptId,
    p_consumed_at: consumedAt
  }) as SupabaseResult<DbRecord>;
  if (error) throw new Error(`consume_approval_once rpc failed: ${error.message}`);
  if (data) mutateApproval(ctx, approval, data);
}

export function mutateApproval(ctx: SupabaseStoreContext, approval: ApprovalPlan["approval"], row: DbRecord) {
  const previousId = approval.id;
  const stored = mapApprovalRow(row);
  Object.assign(approval, stored);
  ctx.idAliases.set(previousId, stored.id);
  const index = ctx.dataset.approvals.findIndex((item) => item.id === previousId || item.id === stored.id);
  if (index >= 0) {
    ctx.dataset.approvals[index] = approval;
  } else {
    ctx.dataset.approvals.push(approval);
  }
}

export function mapApprovalRow(row: DbRecord): ApprovalPlan["approval"] {
  return {
    id: String(row.id),
    workspaceId: String(row.workspace_id),
    projectId: row.project_id ? String(row.project_id) : undefined,
    actorId: String(row.actor_id),
    toolName: String(row.tool_name),
    reason: String(row.reason),
    details: row.decision_note ? String(row.decision_note) : undefined,
    riskLevel: String(row.risk) as import("../../types.js").RiskLevel,
    status: String(row.status) as import("../../types.js").ApprovalStatus,
    surface: row.surface ? (String(row.surface) as import("../../types.js").AgentSurface) : undefined,
    sessionId: row.session_id ? String(row.session_id) : undefined,
    runId: row.run_id ? String(row.run_id) : undefined,
    policyDecisionEventId: row.policy_decision_event_id ? String(row.policy_decision_event_id) : undefined,
    requestReceiptId: row.request_receipt_id ? String(row.request_receipt_id) : undefined,
    requestHash: row.request_hash ? String(row.request_hash) : undefined,
    inputHash: row.input_hash ? String(row.input_hash) : undefined,
    reusable: row.reusable === undefined ? undefined : Boolean(row.reusable),
    requestedAt: String(row.requested_at),
    decidedBy: row.decided_by ? String(row.decided_by) : undefined,
    decidedAt: row.decided_at ? String(row.decided_at) : undefined,
    decisionReason: row.decision_reason ? String(row.decision_reason) : undefined,
    decisionReceiptId: row.decision_receipt_id ? String(row.decision_receipt_id) : undefined,
    expiresAt: row.expires_at ? String(row.expires_at) : undefined,
    consumedAt: row.consumed_at ? String(row.consumed_at) : undefined,
    consumedReceiptId: row.consumed_receipt_id ? String(row.consumed_receipt_id) : undefined,
    consumptionReservationId: row.consumption_reservation_id ? String(row.consumption_reservation_id) : undefined,
    metadata: getRowObject(row, "metadata")
  };
}

// --- Store-level approvals orchestration, extracted from supabase-store.ts ---

export function decideApproval(ctx: SupabaseStoreContext, input: DecideApprovalStoreInput): { approval: ApprovalPlan["approval"]; receipt: ToolCallReceipt } {
  const plan = planApprovalDecision(ctx.dataset, input);
  // This backend copies on write: the decided approval replaces the stored row by index.
  const approval = { ...plan.current, ...plan.update };
  ctx.dataset.approvals[plan.index] = approval;
  const receipt = appendDecisionReceipt(ctx, approval,
    createReceipt(buildApprovalDecisionReceiptInput(approval, input, plan, ctx.dataset)), input
  );
  approval.decisionReceiptId = receipt.id;
  ctx.dataset.approvals[plan.index] = approval;
  const runEventSkipped = recordApprovalDecisionRunEvent(ctx, approval, input, receipt.id, plan.decidedBy);
  if (runEventSkipped) {
    approval.metadata = { ...(approval.metadata ?? {}), [APPROVAL_DECISION_RUN_EVENT_SKIP_KEY]: runEventSkipped };
    ctx.dataset.approvals[plan.index] = approval;
  }
  return { approval, receipt };
}

/**
 * A139 — the ApprovalDecided event annotates the REQUESTER's run timeline, which is out of the
 * decider's scope. Two rules follow:
 *
 *  1. The event's (actor, session) pair stays the run's own durable binding. Pairing the
 *     deciding owner's actor with the requester's session is the same unresolvable pair that
 *     B134 fixed on the receipt; who decided belongs in the payload, not in the FK columns.
 *  2. The annotation may never veto the decision. The decision already passed its own
 *     authorization and carries its receipt, so a refusal degrades to a recorded skip rather
 *     than rolling the whole decision back and leaving the approval pending.
 *
 * Scope of (2), precisely: `ctx.recordRunEvent` is synchronous, so this catch covers the
 * refusals it raises inline — the run not matching the decision's scope, and a run already in a
 * terminal status. It does NOT cover a durable run-event write that fails later: that write is
 * only enqueued here and its failure surfaces at flush(), outside this call.
 *
 * Returns the skip reason when the annotation was not applied, otherwise undefined.
 */
function recordApprovalDecisionRunEvent(
  ctx: SupabaseStoreContext,
  approval: ApprovalPlan["approval"],
  input: DecideApprovalStoreInput,
  receiptId: UUID,
  decidedBy: UUID
): string | undefined {
  const runEvent = buildApprovalDecidedRunEventInput(ctx.dataset, approval, input, receiptId, decidedBy);
  if (!runEvent) return undefined;
  try {
    ctx.recordRunEvent(runEvent);
    return undefined;
  } catch (error) {
    return approvalDecisionRunEventSkipReason(error);
  }
}

export function expireApproval(ctx: SupabaseStoreContext, input: ExpireApprovalStoreInput): { approval: ApprovalPlan["approval"]; receipt: ToolCallReceipt } {
  const plan = planApprovalExpiry(ctx.dataset, input);
  // This backend copies on write: the expired approval replaces the stored row by index.
  const approval = { ...plan.current, ...plan.update };
  ctx.dataset.approvals[plan.index] = approval;
  const receipt = appendDecisionReceipt(ctx, approval,
    createReceipt(buildApprovalExpiryReceiptInput(approval, input, ctx.dataset)),
    { decision: "expired", reason: "expired-unattended" }
  );
  approval.decisionReceiptId = receipt.id;
  ctx.dataset.approvals[plan.index] = approval;
  return { approval, receipt };
}

export function requestApproval(ctx: SupabaseStoreContext, input: ApprovalInput): ApprovalPlan {
  const plan = createApprovalPlan(input);
  const replay = findApprovalRequestReplay(ctx.dataset, plan);
  if (replay) return replay;
  const approval = ctx.appendApproval(plan.approval);
  plan.receipt.approvalId = approval.id;
  const receipt = ctx.appendReceipt(plan.receipt);
  // Backfill the circular request_receipt_id reference now that the receipt's persist is
  // queued ahead of this re-persist (see persistApproval's FK-ordering note).
  const request = structuredClone(approval);
  ctx.enqueue(() => persistApproval(ctx, request));
  return { approval, receipt };
}

/** Capture the decision, never a mutable approval row or its consumption state. */
function appendDecisionReceipt(
  ctx: SupabaseStoreContext,
  approval: ApprovalPlan["approval"],
  receipt: ToolCallReceipt,
  input: { decision: "approved" | "rejected" | "expired"; reason?: string; ownerOverride?: boolean }
): ToolCallReceipt {
  const decision = { decision: input.decision, reason: input.reason, ownerOverride: input.ownerOverride };
  return appendReceiptWithPersistence(ctx, receipt, item => persistReceipt(ctx, item, {
    ...decision,
    onCommitted: row => mutateApproval(ctx, approval, row)
  }));
}
