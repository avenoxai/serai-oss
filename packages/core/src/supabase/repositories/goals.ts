import type { SupabaseStoreContext } from "../context.js";
import {
  deterministicUuid,
  getRowArray,
  getRowNumber,
  getRowObject,
  isUuid,
  rowScope,
  scopedRow,
  type DbRecord
} from "../row-mappers.js";
import type { GoalProfile, GoalResourceLink } from "../../types.js";

export function appendGoalProfile(ctx: SupabaseStoreContext, goal: GoalProfile): GoalProfile {
  const index = ctx.dataset.goalProfiles.findIndex((item) => item.id === goal.id);
  if (index >= 0) {
    ctx.dataset.goalProfiles[index] = goal;
  } else {
    ctx.dataset.goalProfiles.push(goal);
  }
  ctx.enqueue(() => persistGoalProfile(ctx, goal));
  return goal;
}

export async function persistGoalProfile(ctx: SupabaseStoreContext, goal: GoalProfile) {
  const refs = goal.ownerId ? await ctx.resolveScope(goal.workspaceId, goal.projectId) : await ctx.resolveScope(goal.workspaceId, goal.projectId);
  await ctx.upsert("goal_profiles", {
    id: isUuid(goal.id) ? goal.id : deterministicUuid(`goal:${goal.id}`),
    ...scopedRow(refs, goal),
    owner_id: isUuid(goal.ownerId) ? goal.ownerId : refs.ownerId,
    name: goal.name,
    description: goal.description,
    anchors: goal.anchors,
    source_weight_overrides: goal.sourceWeightOverrides ?? {},
    tool_boosts: goal.toolBoosts ?? {},
    skill_boosts: goal.skillBoosts ?? {},
    status: goal.status,
    source_receipt_ids: goal.sourceReceiptIds.filter(isUuid),
    metadata: goal.metadata ?? {},
    created_at: goal.createdAt,
    updated_at: goal.updatedAt
  });
}

export function appendGoalResourceLink(ctx: SupabaseStoreContext, link: GoalResourceLink): GoalResourceLink {
  const index = ctx.dataset.goalResourceLinks.findIndex((item) => item.id === link.id);
  if (index >= 0) {
    ctx.dataset.goalResourceLinks[index] = link;
  } else {
    ctx.dataset.goalResourceLinks.push(link);
  }
  ctx.enqueue(() => persistGoalResourceLink(ctx, link));
  return link;
}

export async function persistGoalResourceLink(ctx: SupabaseStoreContext, link: GoalResourceLink) {
  const refs = await ctx.resolveScope(link.workspaceId, link.projectId);
  await ctx.upsert("goal_resource_links", {
    id: isUuid(link.id) ? link.id : deterministicUuid(`goal-resource-link:${link.id}`),
    ...scopedRow(refs, link),
    goal_id: isUuid(link.goalId) ? link.goalId : deterministicUuid(`goal:${link.goalId}`),
    resource_kind: link.resourceKind,
    resource_id: isUuid(link.resourceId) ? link.resourceId : deterministicUuid(`resource:${link.resourceKind}:${link.resourceId}`),
    boost: link.boost,
    status: link.status,
    source: link.source,
    created_by: isUuid(link.createdBy) ? link.createdBy : refs.ownerId,
    source_receipt_ids: link.sourceReceiptIds.filter(isUuid),
    metadata: link.metadata ?? {},
    created_at: link.createdAt,
    updated_at: link.updatedAt
  });
}

export function mapGoalProfileRow(row: DbRecord): GoalProfile {
  return {
    ...rowScope(row),
    id: String(row.id),
    ownerId: String(row.owner_id),
    name: String(row.name),
    description: String(row.description ?? ""),
    anchors: getRowArray(row, "anchors"),
    sourceWeightOverrides: getRowObject(row, "source_weight_overrides") as GoalProfile["sourceWeightOverrides"],
    toolBoosts: getRowObject(row, "tool_boosts") as Record<string, number>,
    skillBoosts: getRowObject(row, "skill_boosts") as Record<string, number>,
    status: String(row.status) as GoalProfile["status"],
    sourceReceiptIds: getRowArray(row, "source_receipt_ids"),
    metadata: getRowObject(row, "metadata"),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at)
  };
}

export function mapGoalResourceLinkRow(row: DbRecord): GoalResourceLink {
  return {
    ...rowScope(row),
    id: String(row.id),
    goalId: String(row.goal_id),
    resourceKind: String(row.resource_kind),
    resourceId: String(row.resource_id),
    boost: getRowNumber(row, "boost", 2),
    status: String(row.status) as GoalResourceLink["status"],
    source: String(row.source) as GoalResourceLink["source"],
    createdBy: String(row.created_by),
    sourceReceiptIds: getRowArray(row, "source_receipt_ids"),
    metadata: getRowObject(row, "metadata"),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at)
  };
}
