import {
  generateJoinInvitationCode,
  hashJoinInvitationCode,
  isValidJoinInvitationCodeShape,
  joinInvitationSummary,
  JoinInvitationError,
  previewJoinInvitationCode,
  type ConsumeJoinInvitationInput,
  type JoinInvitationSummary,
  type ListJoinInvitationsInput,
  type MintJoinInvitationInput,
  type RevokeJoinInvitationInput
} from "../../join-invitations.js";
import type { JoinInvitation, JoinInvitationRecord } from "../../types.js";
import type { SupabaseStoreContext } from "../context.js";
import type { DbRecord } from "../row-mappers.js";

type InvitationRpcRow = DbRecord & { outcome?: unknown; invitation?: unknown };

function firstRow(data: unknown): InvitationRpcRow | undefined {
  return (Array.isArray(data) ? data[0] : data) as InvitationRpcRow | undefined;
}

function rowValue(row: DbRecord, camel: string, snake: string): unknown {
  return row[camel] ?? row[snake];
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export function mapInvitationRecord(value: unknown): JoinInvitationRecord {
  const row = (value && typeof value === "object" ? value : {}) as DbRecord;
  return {
    id: String(rowValue(row, "id", "id")),
    workspaceId: String(rowValue(row, "workspaceId", "workspace_id")),
    projectId: optionalString(rowValue(row, "projectId", "project_id")),
    seatRole: String(rowValue(row, "seatRole", "seat_role")) as JoinInvitationRecord["seatRole"],
    positionId: optionalString(rowValue(row, "positionId", "position_id")),
    surface: optionalString(rowValue(row, "surface", "surface")),
    status: String(rowValue(row, "status", "status")) as JoinInvitationRecord["status"],
    expiresAt: String(rowValue(row, "expiresAt", "expires_at")),
    createdByActorId: String(rowValue(row, "createdByActorId", "created_by_actor_id")),
    claimedByActorId: optionalString(rowValue(row, "claimedByActorId", "claimed_by_actor_id")),
    claimedAt: optionalString(rowValue(row, "claimedAt", "claimed_at")),
    codeHash: String(rowValue(row, "codeHash", "code_hash") ?? ""),
    codePreview: String(rowValue(row, "codePreview", "code_preview") ?? ""),
    createdAt: String(rowValue(row, "createdAt", "created_at")),
    revokedAt: optionalString(rowValue(row, "revokedAt", "revoked_at")),
    inviteEmail: optionalString(rowValue(row, "inviteEmail", "invite_email")),
    pendingMemberId: optionalString(rowValue(row, "pendingMemberId", "pending_member_id"))
  };
}

function throwOutcome(outcome: string): never {
  switch (outcome) {
    case "expired": throw new JoinInvitationError("invitation_expired");
    case "revoked": throw new JoinInvitationError("invitation_revoked");
    case "claimed":
    case "already_claimed": throw new JoinInvitationError("invitation_claimed");
    case "forbidden": throw new JoinInvitationError("invitation_forbidden");
    case "invalid_scope": throw new JoinInvitationError("invitation_invalid_scope");
    case "email_mismatch": throw new JoinInvitationError("invitation_email_mismatch");
    case "not_found": throw new JoinInvitationError("invitation_not_found");
    default: throw new JoinInvitationError("invitation_not_found", `Join invitation operation failed (${outcome}).`);
  }
}

function upsertProjection(ctx: SupabaseStoreContext, record: JoinInvitationRecord): void {
  const index = ctx.dataset.joinInvitations.findIndex((candidate) => candidate.id === record.id);
  if (index >= 0) ctx.dataset.joinInvitations[index] = record;
  else ctx.dataset.joinInvitations.push(record);
}

export async function mintJoinInvitation(
  ctx: SupabaseStoreContext,
  input: MintJoinInvitationInput
): Promise<JoinInvitation> {
  const code = input.code ?? generateJoinInvitationCode();
  if (!isValidJoinInvitationCodeShape(code)) throw new JoinInvitationError("invitation_invalid_code");
  const refs = await ctx.resolveActorRefs({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId
  });
  await ctx.flush();
  ctx.recordStoreWrite("mint_join_invitation", "rpc");
  const { data, error } = await ctx.client.rpc("mint_join_invitation", {
    p_workspace_id: refs.workspaceId,
    p_project_id: refs.projectId ?? null,
    p_seat_role: input.seatRole ?? "viewer",
    p_position_id: input.positionId ? ctx.resolveAlias(input.positionId) : null,
    p_surface: input.surface?.trim() || null,
    p_created_by_actor_id: refs.actorId,
    p_code_hash: hashJoinInvitationCode(code),
    p_code_preview: previewJoinInvitationCode(code),
    p_ttl_minutes: Math.max(1, Math.trunc(input.ttlMinutes ?? 7 * 24 * 60)),
    p_invite_email: input.inviteEmail?.trim().toLowerCase() || null,
    p_now: input.now ?? null
  });
  if (error) throw new Error(`mint_join_invitation failed: ${error.message}`);
  const rpc = firstRow(data);
  const outcome = String(rpc?.outcome ?? "not_found");
  if (outcome !== "minted") throwOutcome(outcome);
  const record = mapInvitationRecord(rpc?.invitation);
  upsertProjection(ctx, record);
  return {
    id: record.id,
    workspaceId: record.workspaceId,
    projectId: record.projectId,
    seatRole: record.seatRole,
    positionId: record.positionId,
    surface: record.surface,
    code,
    status: record.status,
    expiresAt: record.expiresAt,
    createdByActorId: record.createdByActorId
  };
}

export async function consumeJoinInvitation(
  ctx: SupabaseStoreContext,
  input: ConsumeJoinInvitationInput
): Promise<JoinInvitation> {
  if (!isValidJoinInvitationCodeShape(input.code)) throw new JoinInvitationError("invitation_invalid_code");
  await ctx.flush();
  ctx.recordStoreWrite("consume_join_invitation", "rpc");
  const { data, error } = await ctx.client.rpc("consume_join_invitation", {
    p_code_hash: hashJoinInvitationCode(input.code),
    p_claimed_by_actor_id: ctx.resolveAlias(input.claimedByActorId),
    p_claimant_user_id: input.claimantUserId ? ctx.resolveAlias(input.claimantUserId) : null,
    p_claimant_email: input.claimantEmail?.trim().toLowerCase() || null,
    p_now: input.now ?? null
  });
  if (error) throw new Error(`consume_join_invitation failed: ${error.message}`);
  const rpc = firstRow(data);
  const outcome = String(rpc?.outcome ?? "not_found");
  if (outcome !== "claimed") throwOutcome(outcome);
  const record = mapInvitationRecord(rpc?.invitation);
  upsertProjection(ctx, record);
  return {
    id: record.id,
    workspaceId: record.workspaceId,
    projectId: record.projectId,
    seatRole: record.seatRole,
    positionId: record.positionId,
    surface: record.surface,
    code: input.code,
    status: record.status,
    expiresAt: record.expiresAt,
    createdByActorId: record.createdByActorId,
    claimedByActorId: record.claimedByActorId,
    claimedAt: record.claimedAt
  };
}

export async function revokeJoinInvitation(
  ctx: SupabaseStoreContext,
  input: RevokeJoinInvitationInput
): Promise<JoinInvitationSummary> {
  const refs = await ctx.resolveActorRefs({ workspaceId: input.workspaceId, actorId: input.actorId });
  await ctx.flush();
  ctx.recordStoreWrite("revoke_join_invitation", "rpc");
  const { data, error } = await ctx.client.rpc("revoke_join_invitation", {
    p_invitation_id: ctx.resolveAlias(input.invitationId),
    p_workspace_id: refs.workspaceId,
    p_actor_id: refs.actorId,
    p_now: input.now ?? null
  });
  if (error) throw new Error(`revoke_join_invitation failed: ${error.message}`);
  const rpc = firstRow(data);
  const outcome = String(rpc?.outcome ?? "not_found");
  if (outcome !== "revoked") throwOutcome(outcome);
  const record = mapInvitationRecord(rpc?.invitation);
  upsertProjection(ctx, record);
  return joinInvitationSummary(record, input.now);
}

export async function listJoinInvitations(
  ctx: SupabaseStoreContext,
  input: ListJoinInvitationsInput
): Promise<JoinInvitationSummary[]> {
  const refs = await ctx.resolveActorRefs({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId
  });
  ctx.recordStoreRead("list_join_invitations", "rpc");
  const { data, error } = await ctx.client.rpc("list_join_invitations", {
    p_workspace_id: refs.workspaceId,
    p_project_id: refs.projectId ?? null,
    p_actor_id: refs.actorId,
    p_status: input.status ?? null,
    p_now: input.now ?? null
  });
  if (error) throw new Error(`list_join_invitations failed: ${error.message}`);
  const rows = (Array.isArray(data) ? data : []) as unknown[];
  if (rows.length === 1 && typeof rows[0] === "object" && rows[0] && "outcome" in rows[0] && (rows[0] as InvitationRpcRow).outcome === "forbidden") {
    throwOutcome("forbidden");
  }
  const records = rows.map((row) => mapInvitationRecord((row as InvitationRpcRow).invitation ?? row));
  for (const record of records) upsertProjection(ctx, record);
  return records.map((record) => joinInvitationSummary(record, input.now));
}
