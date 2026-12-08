// Tool enrichment feedback rows (hint usage/outcome signals).
import type { SupabaseStoreContext } from "../context.js";
import { deterministicUuid, isUuid, scopedRow } from "../row-mappers.js";
import type { ToolEnrichmentFeedback } from "../../types.js";

export function appendToolEnrichmentFeedback(
  ctx: SupabaseStoreContext,
  feedback: ToolEnrichmentFeedback
): ToolEnrichmentFeedback {
  const index = ctx.dataset.toolEnrichmentFeedback.findIndex((item) => item.id === feedback.id);
  if (index >= 0) {
    ctx.dataset.toolEnrichmentFeedback[index] = feedback;
  } else {
    ctx.dataset.toolEnrichmentFeedback.push(feedback);
  }
  ctx.enqueue(() => persistToolEnrichmentFeedback(ctx, feedback));
  return feedback;
}

export async function persistToolEnrichmentFeedback(ctx: SupabaseStoreContext, feedback: ToolEnrichmentFeedback) {
  const refs = await ctx.resolveActorRefs(feedback);
  const sessionId = await ctx.resolveSessionId(refs, refs.actorId, feedback.sessionId);
  await ctx.upsert("tool_enrichment_feedback", {
    id: isUuid(feedback.id) ? feedback.id : deterministicUuid(`tool-enrichment-feedback:${feedback.id}`),
    ...scopedRow(refs, feedback),
    owner_id: refs.ownerId,
    actor_id: refs.actorId,
    session_id: sessionId,
    trace_id: feedback.traceId,
    component: feedback.component ?? null,
    verdict: feedback.verdict,
    comment: feedback.comment ?? null,
    goal_id: feedback.goalId && isUuid(feedback.goalId) ? feedback.goalId : null,
    retrieval_receipt_id: feedback.retrievalReceiptId && isUuid(feedback.retrievalReceiptId) ? feedback.retrievalReceiptId : null,
    context_snapshot_id: feedback.contextSnapshotId && isUuid(feedback.contextSnapshotId) ? feedback.contextSnapshotId : null,
    source_receipt_id: feedback.sourceReceiptId && isUuid(feedback.sourceReceiptId) ? feedback.sourceReceiptId : null,
    used_items: feedback.usedItems ?? null,
    created_at: feedback.createdAt
  });
}
