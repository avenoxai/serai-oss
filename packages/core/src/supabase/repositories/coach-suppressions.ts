// Coach suppression rows: seat-scoped teaching-suppression state (Coach v2).
import type { SupabaseStoreContext } from "../context.js";
import {
  assertRowScopeUnchanged,
  deterministicUuid,
  isUuid,
  rowScopeBindingRefusal,
  scopedRow,
  type ActorRefs,
  type DbRecord,
  type ScopeRefs
} from "../row-mappers.js";
import type { CoachSuppression, UUID } from "../../types.js";
import { enqueueOptimisticWrite, trackOptimisticRecord } from "./workspace.js";

const COACH_SUPPRESSION_KEY_CONSTRAINT = "coach_suppressions_key_unique";

async function findDurableCoachSuppression(
  ctx: SupabaseStoreContext,
  scoped: DbRecord,
  suggestionKey: string,
  seatId: UUID | null
): Promise<DbRecord | undefined> {
  const rows = await ctx.selectRows("coach_suppressions", "id,created_at", (builder) => {
    let query = builder
      .eq("workspace_id", scoped.workspace_id)
      .eq("suggestion_key", suggestionKey);
    query = scoped.project_id === null
      ? query.is("project_id", null)
      : query.eq("project_id", scoped.project_id);
    query = seatId === null
      ? query.is("seat_id", null)
      : query.eq("seat_id", seatId);
    return query.limit(1);
  });
  return rows[0];
}

function isCoachSuppressionKeyConflict(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message.includes(COACH_SUPPRESSION_KEY_CONSTRAINT) &&
    /(23505|duplicate key|unique constraint|unique violation)/i.test(message);
}

export function appendCoachSuppression(ctx: SupabaseStoreContext, record: CoachSuppression): CoachSuppression {
  const index = ctx.dataset.coachSuppressions.findIndex((item) => item.id === record.id);
  const previous = index >= 0 ? ctx.dataset.coachSuppressions[index] : undefined;
  if (index >= 0) {
    ctx.dataset.coachSuppressions[index] = record;
  } else {
    ctx.dataset.coachSuppressions.push(record);
  }
  trackOptimisticRecord(record, previous);
  // Shared with projects and workspaces: a refused write and a write skipped behind a failed
  // prerequisite both settle the record as failed.
  enqueueOptimisticWrite(ctx, ctx.dataset.coachSuppressions, record, () => persistCoachSuppression(ctx, record));
  return record;
}

export async function persistCoachSuppression(ctx: SupabaseStoreContext, record: CoachSuppression) {
  let refs: ScopeRefs | ActorRefs;
  let actorId: UUID | null = null;
  if (record.actorId) {
    const actorRefs = await ctx.resolveActorRefs({ workspaceId: record.workspaceId, projectId: record.projectId, actorId: record.actorId });
    refs = actorRefs;
    actorId = actorRefs.actorId;
  } else {
    refs = await ctx.resolveScope(record.workspaceId, record.projectId);
  }
  const seatId = await ctx.resolveOptionalActorId({
    workspaceId: record.workspaceId,
    projectId: record.projectId,
    actorId: record.seatId
  });
  const createdByAlias = ctx.resolveAlias(record.createdBy);
  const createdBy = isUuid(createdByAlias) ? createdByAlias : actorId ?? refs.ownerId;
  const scoped = scopedRow(refs, record);
  const recordId = isUuid(record.id) ? record.id : deterministicUuid(`coach-suppression:${record.id}`);
  const rowFor = (durable: DbRecord | undefined): DbRecord => ({
    id: typeof durable?.id === "string" ? durable.id : recordId,
    ...scoped,
    seat_id: seatId,
    actor_id: actorId,
    suggestion_key: record.suggestionKey,
    signal_class: record.signalClass,
    status: record.status,
    reason_code: record.reasonCode ?? null,
    ttl_expires_at: record.ttlExpiresAt ?? null,
    created_by: createdBy,
    source_receipt_ids: record.sourceReceiptIds.filter(isUuid),
    metadata: record.metadata ?? {},
    created_at: typeof durable?.created_at === "string" ? durable.created_at : record.createdAt,
    updated_at: record.updatedAt
  });

  const durable = await findDurableCoachSuppression(ctx, scoped, record.suggestionKey, seatId);
  // A durable row found by key is this scope's own. Without one the write lands on the record's
  // own id, which a replayed or hand-built record may share with another workspace's row; the
  // upsert conflicts on `id` and would move that row here.
  if (!durable) {
    await assertRowScopeUnchanged(ctx, {
      table: "coach_suppressions",
      id: recordId,
      bound: { workspace_id: String(scoped.workspace_id) },
      refusal: () => rowScopeBindingRefusal("Coach suppression", record.id, "workspace")
    });
  }
  try {
    await ctx.upsert("coach_suppressions", rowFor(durable));
  } catch (error) {
    if (!isCoachSuppressionKeyConflict(error)) throw error;
    const raceWinner = await findDurableCoachSuppression(ctx, scoped, record.suggestionKey, seatId);
    await ctx.upsert("coach_suppressions", rowFor(raceWinner));
  }
}
