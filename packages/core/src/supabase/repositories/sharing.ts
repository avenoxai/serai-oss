import type { SupabaseStoreContext } from "../context.js";
import { enqueueOptimisticWrite, trackOptimisticRecord } from "./workspace.js";
import {
  deterministicUuid,
  getRowArray,
  getRowObject,
  getRowString,
  isUuid,
  rowScope,
  scopedRow,
  type DbRecord
} from "../row-mappers.js";
import { audienceExceedsCeiling } from "../../sharing/audience.js";
import type {
  AgentHandoff,
  ResourceAudience,
  ResourceContributor,
  ResourceCrew,
  ResourceCrewMember,
  ResourceMarking,
  ResourcePromotion,
  ResourceShareGrant,
  ShareableResourceKind,
  UUID
} from "../../types.js";

export function appendHandoff(ctx: SupabaseStoreContext, handoff: AgentHandoff): AgentHandoff {
  ctx.dataset.handoffs.push(handoff);
  ctx.enqueue(() => persistHandoff(ctx, handoff));
  return handoff;
}

export function markHandoffLoaded(
  ctx: SupabaseStoreContext,
  handoffId: UUID,
  actorId: UUID,
  loadedAt = new Date().toISOString()
): AgentHandoff | undefined {
  const handoff = ctx.dataset.handoffs.find((item) => item.id === handoffId);
  if (!handoff) return undefined;
  handoff.status = "loaded";
  handoff.loadedAt = loadedAt;
  handoff.loadedByActorId = actorId;
  ctx.enqueue(() => persistHandoff(ctx, handoff));
  return handoff;
}

export function appendResourceMarking(
  ctx: SupabaseStoreContext,
  marking: ResourceMarking,
  options?: { clearMaxAudience?: boolean }
): ResourceMarking {
  const index = ctx.dataset.resourceMarkings.findIndex(
    (item) => item.workspaceId === marking.workspaceId && item.resourceKind === marking.resourceKind && item.resourceId === marking.resourceId
  );
  const previous = index >= 0 ? ctx.dataset.resourceMarkings[index] : undefined;
  if (index >= 0) {
    ctx.dataset.resourceMarkings[index] = marking;
  } else {
    ctx.dataset.resourceMarkings.push(marking);
  }
  trackOptimisticRecord(marking, previous);
  enqueueOptimisticWrite(ctx, ctx.dataset.resourceMarkings, marking, () => persistResourceMarking(ctx, marking, options));
  return marking;
}

export function appendResourceShareGrant(ctx: SupabaseStoreContext, grant: ResourceShareGrant): ResourceShareGrant {
  const index = ctx.dataset.resourceShareGrants.findIndex((item) => item.id === grant.id);
  if (index >= 0) {
    ctx.dataset.resourceShareGrants[index] = grant;
  } else {
    ctx.dataset.resourceShareGrants.push(grant);
  }
  ctx.enqueue(() => persistResourceShareGrant(ctx, grant));
  return grant;
}

export function appendResourcePromotion(ctx: SupabaseStoreContext, promotion: ResourcePromotion): ResourcePromotion {
  const index = ctx.dataset.resourcePromotions.findIndex((item) => item.id === promotion.id);
  if (index >= 0) {
    ctx.dataset.resourcePromotions[index] = promotion;
  } else {
    ctx.dataset.resourcePromotions.push(promotion);
  }
  ctx.enqueue(() => persistResourcePromotion(ctx, promotion));
  return promotion;
}

export function appendResourceContributor(ctx: SupabaseStoreContext, contributor: ResourceContributor): ResourceContributor {
  const index = ctx.dataset.resourceContributors.findIndex((item) => item.id === contributor.id);
  if (index >= 0) {
    ctx.dataset.resourceContributors[index] = contributor;
  } else {
    ctx.dataset.resourceContributors.push(contributor);
  }
  ctx.enqueue(() => persistResourceContributor(ctx, contributor));
  return contributor;
}

export function appendResourceCrew(ctx: SupabaseStoreContext, crew: ResourceCrew): ResourceCrew {
  const index = ctx.dataset.resourceCrews.findIndex((item) => item.id === crew.id);
  if (index >= 0) {
    ctx.dataset.resourceCrews[index] = crew;
  } else {
    ctx.dataset.resourceCrews.push(crew);
  }
  ctx.enqueue(() => persistResourceCrew(ctx, crew));
  return crew;
}

export function appendResourceCrewMember(ctx: SupabaseStoreContext, member: ResourceCrewMember): ResourceCrewMember {
  const index = ctx.dataset.resourceCrewMembers.findIndex((item) => item.id === member.id);
  if (index >= 0) {
    ctx.dataset.resourceCrewMembers[index] = member;
  } else {
    ctx.dataset.resourceCrewMembers.push(member);
  }
  ctx.enqueue(() => persistResourceCrewMember(ctx, member));
  return member;
}

export function shareGrantResourceIdForDb(ctx: SupabaseStoreContext, kind: ShareableResourceKind, resourceId: UUID): UUID {
  const resolved = ctx.resolveAlias(resourceId);
  if (isUuid(resolved)) return resolved;
  switch (kind) {
    case "memory":
      return deterministicUuid(`memory:${resourceId}`);
    case "skill":
      return deterministicUuid(`skill:${resourceId}`);
    case "receipt":
      return deterministicUuid(`receipt:${resourceId}`);
    case "tool":
      return deterministicUuid(`tool:${resourceId}`);
    case "context-source":
      return deterministicUuid(`context-source:${resourceId}`);
    case "document":
      return deterministicUuid(`document:${resourceId}`);
    case "fact":
      return deterministicUuid(`fact:${resourceId}`);
    case "integration":
      return deterministicUuid(`integration:${resourceId}`);
    case "mcp-connection":
      return deterministicUuid(`mcp:${resourceId}`);
  }
}

export async function persistHandoff(ctx: SupabaseStoreContext, handoff: AgentHandoff) {
  const refs = await ctx.resolveActorRefs({ workspaceId: handoff.workspaceId, projectId: handoff.projectId, actorId: handoff.sourceActorId });
  await ctx.upsert("agent_handoffs", {
    id: isUuid(handoff.id) ? handoff.id : deterministicUuid(`handoff:${handoff.id}`),
    ...scopedRow(refs, handoff),
    owner_id: refs.ownerId,
    source_actor_id: refs.actorId,
    source_surface: handoff.sourceSurface,
    target_actor_id: handoff.targetActorId && isUuid(handoff.targetActorId) ? handoff.targetActorId : null,
    target_surface: handoff.targetSurface ?? null,
    task: handoff.task,
    summary: handoff.summary,
    receipt_ids: handoff.receiptIds.filter(isUuid),
    memory_ids: handoff.memoryIds.filter(isUuid),
    file_refs: handoff.fileRefs,
    pending_approval_ids: handoff.pendingApprovalIds.filter(isUuid),
    skill_ids: handoff.skillIds.filter(isUuid),
    blockers: handoff.blockers,
    context_snapshot_id: handoff.contextSnapshotId ?? null,
    expires_at: handoff.expiresAt ?? null,
    status: handoff.status,
    handoff_hash: handoff.handoffHash,
    metadata: handoff.metadata ?? {},
    created_at: handoff.createdAt,
    loaded_at: handoff.loadedAt ?? null,
    loaded_by_actor_id: handoff.loadedByActorId && isUuid(handoff.loadedByActorId) ? handoff.loadedByActorId : null
  });
}

export async function persistResourceMarking(
  ctx: SupabaseStoreContext,
  marking: ResourceMarking,
  options?: { clearMaxAudience?: boolean }
) {
  // The hydrated audience projection is bounded. Read this exact binding immediately before the
  // write so a stale snapshot cannot erase the durable creator or ceiling (PRLAND-0923-F15/F7).
  const [existing] = await ctx.selectRows("resource_scope_bindings", "created_by,created_at,max_audience", (query) => query
    .eq("workspace_id", ctx.resolveAlias(marking.workspaceId))
    .eq("resource_kind", marking.resourceKind)
    .eq("resource_id", marking.resourceId)
    .limit(1));
  const maxAudience = options?.clearMaxAudience
    ? null
    : marking.maxAudience ?? (getRowString(existing ?? {}, "max_audience") as ResourceAudience | undefined) ?? null;
  // The orchestrator checked the ceiling against the snapshot copy. When the snapshot did not hold
  // the durable ceiling, the write must not widen the audience past it (the table CHECK refuses
  // that too; refusing here keeps the failure static and before any write is attempted).
  if (maxAudience && audienceExceedsCeiling(marking.audience, maxAudience)) {
    throw new Error("Resource audience exceeds the durable resource ceiling.");
  }
  const createdBy = getRowString(existing ?? {}, "created_by") ??
    (marking.createdBy && isUuid(marking.createdBy) ? marking.createdBy : undefined);
  const createdAt = getRowString(existing ?? {}, "created_at") ?? marking.createdAt;
  await ctx.upsert(
    "resource_scope_bindings",
    {
      workspace_id: ctx.resolveAlias(marking.workspaceId),
      resource_kind: marking.resourceKind,
      resource_id: marking.resourceId,
      audience: marking.audience,
      max_audience: maxAudience,
      seat_owner_id: marking.seatOwnerId && isUuid(marking.seatOwnerId) ? marking.seatOwnerId : null,
      crew_id: marking.crewId && isUuid(marking.crewId) ? marking.crewId : null,
      project_id: marking.projectId ? ctx.resolveAlias(marking.projectId) : null,
      created_by: createdBy ?? null,
      created_at: createdAt,
      updated_at: marking.updatedAt
    },
    "workspace_id,resource_kind,resource_id"
  );
  // Reconcile the object that was persisted, including a rollback target held by a later
  // queued update. Do not replace the snapshot slot: it may already hold a newer object.
  marking.maxAudience = maxAudience ?? undefined;
  marking.createdBy = createdBy;
  marking.createdAt = createdAt;
}

export async function persistResourceShareGrant(ctx: SupabaseStoreContext, grant: ResourceShareGrant) {
  const resourceId = shareGrantResourceIdForDb(ctx, grant.resourceKind, grant.resourceId);
  await ctx.upsert("resource_share_grants", {
    id: isUuid(grant.id) ? grant.id : deterministicUuid(`grant:${grant.id}`),
    workspace_id: ctx.resolveAlias(grant.workspaceId),
    resource_kind: grant.resourceKind,
    resource_id: resourceId,
    grantee_workspace_id: ctx.resolveAlias(grant.granteeWorkspaceId),
    grantee_owner_id: grant.granteeOwnerId && isUuid(grant.granteeOwnerId) ? grant.granteeOwnerId : null,
    permission: grant.permission,
    status: grant.status,
    granted_by: grant.grantedBy && isUuid(grant.grantedBy) ? grant.grantedBy : null,
    granted_at: grant.grantedAt,
    expires_at: grant.expiresAt,
    revoked_at: grant.revokedAt ?? null,
    revoked_by: grant.revokedBy && isUuid(grant.revokedBy) ? grant.revokedBy : null,
    source_receipt_ids: grant.sourceReceiptIds.filter(isUuid),
    metadata: {
      ...(grant.metadata ?? {}),
      ...(!isUuid(grant.resourceId) ? { semanticResourceId: grant.resourceId } : {})
    }
  });
}

export async function persistResourcePromotion(ctx: SupabaseStoreContext, promotion: ResourcePromotion) {
  await ctx.upsert("resource_promotions", {
    id: isUuid(promotion.id) ? promotion.id : deterministicUuid(`promotion:${promotion.id}`),
    workspace_id: ctx.resolveAlias(promotion.workspaceId),
    project_id: promotion.projectId ? ctx.resolveAlias(promotion.projectId) : null,
    resource_kind: promotion.resourceKind,
    resource_id: promotion.resourceId,
    from_audience: promotion.fromAudience,
    to_audience: promotion.toAudience,
    status: promotion.status,
    policy_decision: promotion.policyDecision,
    requested_by: promotion.requestedBy && isUuid(promotion.requestedBy) ? promotion.requestedBy : null,
    decided_by: promotion.decidedBy && isUuid(promotion.decidedBy) ? promotion.decidedBy : null,
    approval_id: promotion.approvalId && isUuid(promotion.approvalId) ? promotion.approvalId : null,
    receipt_id: promotion.receiptId && isUuid(promotion.receiptId) ? promotion.receiptId : null,
    crew_id: promotion.crewId && isUuid(promotion.crewId) ? promotion.crewId : null,
    reason: promotion.reason ?? null,
    created_at: promotion.createdAt,
    decided_at: promotion.decidedAt ?? null
  });
}

export async function persistResourceContributor(ctx: SupabaseStoreContext, contributor: ResourceContributor) {
  await ctx.upsert("resource_contributors", {
    id: isUuid(contributor.id) ? contributor.id : deterministicUuid(`contributor:${contributor.id}`),
    workspace_id: ctx.resolveAlias(contributor.workspaceId),
    resource_kind: contributor.resourceKind,
    resource_id: contributor.resourceId,
    canonical_key: contributor.canonicalKey,
    contributor_owner_id: isUuid(contributor.contributorOwnerId)
      ? contributor.contributorOwnerId
      : deterministicUuid(`owner:${contributor.contributorOwnerId}`),
    contributor_actor_id:
      contributor.contributorActorId && isUuid(ctx.resolveAlias(contributor.contributorActorId))
        ? ctx.resolveAlias(contributor.contributorActorId)
        : null,
    content_hash: contributor.contentHash,
    parent_version_id: contributor.parentVersionId && isUuid(contributor.parentVersionId) ? contributor.parentVersionId : null,
    contribution_kind: contributor.contributionKind,
    source_receipt_ids: contributor.sourceReceiptIds.filter(isUuid),
    created_at: contributor.createdAt
  });
}

export async function persistResourceCrew(ctx: SupabaseStoreContext, crew: ResourceCrew) {
  await ctx.upsert("resource_crews", {
    id: isUuid(crew.id) ? crew.id : deterministicUuid(`crew:${crew.id}`),
    workspace_id: ctx.resolveAlias(crew.workspaceId),
    project_id: crew.projectId ? ctx.resolveAlias(crew.projectId) : null,
    scope: crew.scope,
    name: crew.name,
    slug: crew.slug,
    description: crew.description ?? null,
    created_by: crew.createdBy && isUuid(crew.createdBy) ? crew.createdBy : null,
    created_at: crew.createdAt,
    updated_at: crew.updatedAt ?? crew.createdAt
  });
}

export async function persistResourceCrewMember(ctx: SupabaseStoreContext, member: ResourceCrewMember) {
  await ctx.upsert(
    "resource_crew_members",
    {
      id: isUuid(member.id) ? member.id : deterministicUuid(`crew-member:${member.id}`),
      workspace_id: ctx.resolveAlias(member.workspaceId),
      crew_id: isUuid(member.crewId) ? member.crewId : deterministicUuid(`crew:${member.crewId}`),
      owner_id: isUuid(member.ownerId) ? member.ownerId : deterministicUuid(`owner:${member.ownerId}`),
      member_id: member.memberId && isUuid(member.memberId) ? member.memberId : null,
      role: member.role ?? null,
      added_by: member.addedBy && isUuid(member.addedBy) ? member.addedBy : null,
      created_at: member.createdAt
    },
    "crew_id,owner_id"
  );
}

export function mapHandoffRow(row: DbRecord): AgentHandoff {
  return {
    ...rowScope(row),
    id: String(row.id),
    ownerId: String(row.owner_id),
    sourceActorId: String(row.source_actor_id),
    sourceSurface: String(row.source_surface) as AgentHandoff["sourceSurface"],
    targetActorId: getRowString(row, "target_actor_id"),
    targetSurface: getRowString(row, "target_surface") as AgentHandoff["targetSurface"],
    task: String(row.task),
    summary: String(row.summary),
    receiptIds: getRowArray(row, "receipt_ids"),
    memoryIds: getRowArray(row, "memory_ids"),
    fileRefs: getRowArray(row, "file_refs"),
    pendingApprovalIds: getRowArray(row, "pending_approval_ids"),
    skillIds: getRowArray(row, "skill_ids"),
    blockers: getRowArray(row, "blockers"),
    contextSnapshotId: getRowString(row, "context_snapshot_id"),
    expiresAt: getRowString(row, "expires_at"),
    status: String(row.status) as AgentHandoff["status"],
    handoffHash: String(row.handoff_hash),
    createdAt: String(row.created_at),
    loadedAt: getRowString(row, "loaded_at"),
    loadedByActorId: getRowString(row, "loaded_by_actor_id"),
    metadata: getRowObject(row, "metadata")
  };
}
