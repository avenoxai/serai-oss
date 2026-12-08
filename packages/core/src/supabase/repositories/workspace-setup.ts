// Workspace setup progress steps (E3 onboarding checklist rows).
import type { SupabaseStoreContext } from "../context.js";
import { deterministicUuid, isUuid, scopedRow } from "../row-mappers.js";
import type { WorkspaceSetupStep } from "../../types.js";

export function appendWorkspaceSetupStep(ctx: SupabaseStoreContext, record: WorkspaceSetupStep): WorkspaceSetupStep {
  ctx.dataset.workspaceSetupSteps ??= [];
  const index = ctx.dataset.workspaceSetupSteps.findIndex(
    (item) => item.workspaceId === record.workspaceId && item.stepKey === record.stepKey
  );
  if (index >= 0) {
    ctx.dataset.workspaceSetupSteps[index] = record;
  } else {
    ctx.dataset.workspaceSetupSteps.push(record);
  }
  ctx.enqueue(() => persistWorkspaceSetupStep(ctx, record));
  return record;
}

export async function persistWorkspaceSetupStep(ctx: SupabaseStoreContext, record: WorkspaceSetupStep) {
  const refs = await ctx.resolveActorRefs({
    workspaceId: record.workspaceId,
    projectId: record.projectId,
    actorId: record.ownerId
  });
  // One DB row per (workspace, step_key). Derive a deterministic id from that pair so a
  // re-advance is idempotent on the primary key regardless of the in-memory record id.
  const setupStepId = deterministicUuid(`setup-step:${record.workspaceId}:${record.stepKey}`);
  const ownerAlias = ctx.resolveAlias(record.ownerId);
  const ownerId = isUuid(ownerAlias) ? ownerAlias : refs.ownerId ?? refs.actorId;
  const receiptId = record.receiptId
    ? isUuid(record.receiptId)
      ? record.receiptId
      : deterministicUuid(`receipt:${record.receiptId}`)
    : null;
  await ctx.upsert("workspace_setup_progress", {
    id: setupStepId,
    ...scopedRow(refs, record),
    owner_id: ownerId,
    step_key: record.stepKey,
    position: record.position,
    status: record.status,
    completed_at: record.completedAt ?? null,
    receipt_id: receiptId,
    created_at: record.createdAt,
    updated_at: record.updatedAt
  });
}
