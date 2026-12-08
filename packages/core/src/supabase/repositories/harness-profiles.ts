// Agent harness profiles: per-surface lifecycle/enforcement configuration rows.
import type { SupabaseStoreContext } from "../context.js";
import { deterministicUuid, getRowArray, getRowObject, isUuid, rowScope, scopedRow, type DbRecord } from "../row-mappers.js";
import type { AgentHarnessProfile } from "../../types.js";

export function appendHarnessProfile(ctx: SupabaseStoreContext, profile: AgentHarnessProfile): AgentHarnessProfile {
  const index = ctx.dataset.harnessProfiles.findIndex((item) => item.id === profile.id);
  if (index >= 0) {
    ctx.dataset.harnessProfiles[index] = profile;
  } else {
    ctx.dataset.harnessProfiles.push(profile);
  }
  ctx.enqueue(() => persistHarnessProfile(ctx, profile));
  return profile;
}

export async function persistHarnessProfile(ctx: SupabaseStoreContext, profile: AgentHarnessProfile) {
  const scope = await ctx.resolveScope(profile.workspaceId, profile.projectId);
  const resourceScope = { scope: profile.projectId ? "project" as const : "global" as const };
  await ctx.upsert("agent_harness_profiles", {
    id: isUuid(profile.id) ? profile.id : deterministicUuid(`harness-profile:${profile.id}`),
    ...scopedRow(scope, resourceScope),
    owner_id: scope.ownerId,
    surface: profile.surface,
    enabled: profile.enabled,
    events: profile.events,
    rules: profile.rules,
    created_at: profile.createdAt,
    updated_at: profile.updatedAt
  });
}

export function mapHarnessProfileRow(row: DbRecord): AgentHarnessProfile {
  return {
    ...rowScope(row),
    id: String(row.id),
    surface: String(row.surface) as AgentHarnessProfile["surface"],
    enabled: Boolean(row.enabled),
    events: getRowArray(row, "events") as AgentHarnessProfile["events"],
    rules: getRowObject(row, "rules") as AgentHarnessProfile["rules"],
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at)
  };
}
