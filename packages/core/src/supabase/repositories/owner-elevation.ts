import type { SupabaseStoreContext } from "../context.js";
import {
  deterministicUuid,
  isUuid
} from "../row-mappers.js";
import type { OwnerElevationGrant } from "../../types.js";

export function appendOwnerElevationGrant(ctx: SupabaseStoreContext, grant: OwnerElevationGrant): OwnerElevationGrant {
  const index = ctx.dataset.ownerElevationGrants.findIndex((item) => item.id === grant.id);
  if (index >= 0) {
    ctx.dataset.ownerElevationGrants[index] = grant;
  } else {
    ctx.dataset.ownerElevationGrants.push(grant);
  }
  ctx.enqueue(() => persistOwnerElevationGrant(ctx, grant));
  return grant;
}

export async function persistOwnerElevationGrant(ctx: SupabaseStoreContext, grant: OwnerElevationGrant) {
  const refs = await ctx.resolveActorRefs({ workspaceId: grant.workspaceId, actorId: grant.actorId });
  const ownerId = isUuid(grant.ownerId) ? grant.ownerId : refs.ownerId;
  const grantedBy = isUuid(ctx.resolveAlias(grant.grantedBy)) ? ctx.resolveAlias(grant.grantedBy) : ownerId;
  const resolvedRevokedBy = grant.revokedBy ? ctx.resolveAlias(grant.revokedBy) : undefined;
  const revokedBy = resolvedRevokedBy
    ? isUuid(resolvedRevokedBy)
      ? resolvedRevokedBy
      : resolvedRevokedBy === grant.ownerId || resolvedRevokedBy === grant.grantedBy
        ? ownerId
        : null
    : null;
  await ctx.upsert("owner_elevation_grants", {
    id: isUuid(grant.id) ? grant.id : deterministicUuid(`owner-elevation:${grant.id}`),
    workspace_id: refs.workspaceId,
    actor_id: refs.actorId,
    owner_id: ownerId,
    tier: grant.tier,
    status: grant.status,
    granted_by: grantedBy,
    granted_at: grant.grantedAt,
    expires_at: grant.expiresAt ?? null,
    revoked_at: grant.revokedAt ?? null,
    revoked_by: revokedBy,
    last_used_at: grant.lastUsedAt ?? null,
    reason: grant.reason ?? null,
    source_receipt_ids: (grant.sourceReceiptIds ?? []).filter(isUuid),
    metadata: grant.metadata ?? {}
  });
}
