import { createHash, randomBytes, randomUUID } from "node:crypto";
import { hasGovernancePrivilege, resolveActorAccess } from "./access.js";
import type {
  HubDataset,
  JoinInvitation,
  JoinInvitationRecord,
  SeatRole,
  UUID,
  WorkspaceMember
} from "./types.js";

export const JOIN_INVITATION_CODE_PREFIX = "SERAI-JOIN-";
export const DEFAULT_JOIN_INVITATION_TTL_MINUTES = 7 * 24 * 60;

/** Stable wire contract shared by `hub join` and `/api/agents/claim`. */
export interface JoinInvitationClaimRequest {
  claimCode: string;
  invitationCode: string;
  surface?: string;
}

export type ClaimedJoinInvitation = Omit<JoinInvitation, "code" | "status"> & {
  status: "claimed";
};

export interface JoinInvitationClaimResponse {
  invitation: ClaimedJoinInvitation;
  workspaceId: string;
  projectId: string;
  actorId: string;
  ownedBy: "inviter" | "invitee";
}

export interface JoinInvitationTypeProbe {
  inviteEmailPresent: boolean;
  workspaceName: string;
}

export type JoinInvitationClaimWireErrorCode =
  | "invitation_invalid_code"
  | "invitation_claimed"
  | "email_mismatch"
  | "workspace_required"
  | "invitation_requires_browser";

export interface JoinInvitationClaimErrorResponse {
  error: string;
  code: JoinInvitationClaimWireErrorCode | string;
}

// 26 Crockford-base32 symbols carry 130 bits. Ambiguous glyphs are excluded for
// terminal-to-browser copy, and rejection sampling keeps every symbol unbiased.
const JOIN_CODE_ALPHABET = "23456789ABCDEFGHJKMNPQRSTVWXYZ";
const JOIN_CODE_PAYLOAD_LENGTH = 26;
const JOIN_CODE_MAX_UNBIASED_BYTE = Math.floor(256 / JOIN_CODE_ALPHABET.length) * JOIN_CODE_ALPHABET.length;

export type JoinInvitationErrorCode =
  | "invitation_not_found"
  | "invitation_expired"
  | "invitation_revoked"
  | "invitation_claimed"
  | "invitation_forbidden"
  | "invitation_invalid_scope"
  | "invitation_invalid_code"
  | "invitation_email_mismatch";

const JOIN_INVITATION_ERROR_MESSAGES: Record<JoinInvitationErrorCode, string> = {
  invitation_not_found: "Join invitation not found.",
  invitation_expired: "This join invitation has expired.",
  invitation_revoked: "This join invitation has been revoked.",
  invitation_claimed: "This join invitation has already been claimed.",
  invitation_forbidden: "Join invitations require an owner or admin actor.",
  invitation_invalid_scope: "Join invitations require an explicit valid workspaceId.",
  invitation_invalid_code: "Enter a valid join invitation code.",
  invitation_email_mismatch: "This join invitation is addressed to a different verified email."
};

export class JoinInvitationError extends Error {
  constructor(readonly code: JoinInvitationErrorCode, message = JOIN_INVITATION_ERROR_MESSAGES[code]) {
    super(message);
    this.name = "JoinInvitationError";
  }
}

export interface MintJoinInvitationInput {
  workspaceId: UUID;
  projectId?: UUID;
  seatRole?: SeatRole;
  positionId?: UUID;
  surface?: string;
  actorId: UUID;
  inviteEmail?: string;
  ttlMinutes?: number;
  now?: string;
  /** Deterministic seams for tests/imports. Production callers omit both. */
  id?: UUID;
  code?: string;
}

export interface ConsumeJoinInvitationInput {
  code: string;
  claimedByActorId: UUID;
  claimantUserId?: UUID;
  claimantEmail?: string;
  now?: string;
}

export interface RevokeJoinInvitationInput {
  invitationId: UUID;
  workspaceId: UUID;
  actorId: UUID;
  now?: string;
}

export interface ListJoinInvitationsInput {
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  status?: JoinInvitationRecord["status"];
  now?: string;
}

export type JoinInvitationSummary = Omit<JoinInvitation, "code"> & {
  codePreview: string;
  createdAt: string;
  revokedAt?: string;
  inviteEmail?: string;
  pendingMemberId?: string;
};

export interface JoinInvitationsRepository {
  mintJoinInvitation(input: MintJoinInvitationInput): Promise<JoinInvitation>;
  consumeJoinInvitation(input: ConsumeJoinInvitationInput): Promise<JoinInvitation>;
  revokeJoinInvitation(input: RevokeJoinInvitationInput): Promise<JoinInvitationSummary>;
  listJoinInvitations(input: ListJoinInvitationsInput): Promise<JoinInvitationSummary[]>;
}

export function generateJoinInvitationCode(): string {
  let payload = "";
  while (payload.length < JOIN_CODE_PAYLOAD_LENGTH) {
    for (const byte of randomBytes(JOIN_CODE_PAYLOAD_LENGTH)) {
      if (byte >= JOIN_CODE_MAX_UNBIASED_BYTE) continue;
      payload += JOIN_CODE_ALPHABET[byte % JOIN_CODE_ALPHABET.length];
      if (payload.length === JOIN_CODE_PAYLOAD_LENGTH) break;
    }
  }
  return `${JOIN_INVITATION_CODE_PREFIX}${payload.match(/.{1,4}/g)!.join("-")}`;
}

export function normalizeJoinInvitationCode(input: string): string {
  const cleaned = (input ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  return cleaned.startsWith("SERAIJOIN") ? cleaned.slice("SERAIJOIN".length) : cleaned;
}

export function isValidJoinInvitationCodeShape(input: string): boolean {
  const payload = normalizeJoinInvitationCode(input);
  return payload.length === JOIN_CODE_PAYLOAD_LENGTH && [...payload].every((char) => JOIN_CODE_ALPHABET.includes(char));
}

export function hashJoinInvitationCode(input: string): string {
  return createHash("sha256").update(normalizeJoinInvitationCode(input)).digest("hex");
}

export function previewJoinInvitationCode(input: string): string {
  return `…${normalizeJoinInvitationCode(input).slice(-4)}`;
}

export function joinInvitationSummary(record: JoinInvitationRecord, now = new Date().toISOString()): JoinInvitationSummary {
  const status = record.status === "pending" && Date.parse(record.expiresAt) <= Date.parse(now)
    ? "expired"
    : record.status;
  const { codeHash: _codeHash, ...safe } = record;
  return { ...safe, status };
}

function requireInvitationAdmin(dataset: HubDataset, workspaceId: UUID, actorId: UUID): ReturnType<typeof resolveActorAccess> {
  const access = resolveActorAccess(dataset, workspaceId, actorId);
  if (!hasGovernancePrivilege(access.role)) throw new JoinInvitationError("invitation_forbidden");
  return access;
}

function normalizedEmail(value?: string): string | undefined {
  const email = value?.trim().toLowerCase();
  return email || undefined;
}

function assertMintScope(dataset: HubDataset, input: MintJoinInvitationInput): void {
  if (!input.workspaceId || !dataset.workspaces.some((workspace) => workspace.id === input.workspaceId)) {
    throw new JoinInvitationError("invitation_invalid_scope");
  }
  if (input.projectId && !dataset.projects.some(
    (project) => project.id === input.projectId && project.workspaceId === input.workspaceId
  )) {
    throw new JoinInvitationError("invitation_invalid_scope", "Invitation projectId must belong to the explicit workspaceId.");
  }
  if (input.positionId && !dataset.seatTemplates.some(
    (position) => position.id === input.positionId && position.workspaceId === input.workspaceId && position.status === "active"
  )) {
    throw new JoinInvitationError("invitation_invalid_scope", "Invitation positionId must name an active position in the explicit workspaceId.");
  }
}

function pendingSeatForInvitation(
  dataset: HubDataset,
  input: MintJoinInvitationInput,
  inviteEmail: string | undefined,
  role: SeatRole,
  invitedBy: UUID,
  now: string
): WorkspaceMember | undefined {
  if (!inviteEmail) return undefined;
  const existing = dataset.members.find((member) =>
    member.workspaceId === input.workspaceId &&
    member.status !== "disabled" &&
    normalizedEmail(member.inviteEmail) === inviteEmail
  );
  if (existing?.status === "active") {
    throw new JoinInvitationError("invitation_invalid_scope", "That email already has an active workspace seat.");
  }
  if (existing) return existing;
  const position = input.positionId
    ? dataset.seatTemplates.find((candidate) => candidate.id === input.positionId)
    : undefined;
  const member: WorkspaceMember = {
    id: randomUUID(),
    workspaceId: input.workspaceId,
    inviteEmail,
    role,
    status: "invited",
    invitedBy,
    seatTemplateKey: position?.key,
    seatTemplateId: position?.id,
    createdAt: now,
    updatedAt: now
  };
  dataset.members.push(member);
  return member;
}

export function mintJoinInvitationInDataset(dataset: HubDataset, input: MintJoinInvitationInput): JoinInvitation {
  assertMintScope(dataset, input);
  const access = requireInvitationAdmin(dataset, input.workspaceId, input.actorId);
  const seatRole = input.seatRole ?? "viewer";
  if (seatRole === "owner" && access.role !== "owner") {
    throw new JoinInvitationError("invitation_forbidden", "Only a workspace owner can mint an owner invitation.");
  }
  const code = input.code ?? generateJoinInvitationCode();
  if (!isValidJoinInvitationCodeShape(code)) throw new JoinInvitationError("invitation_invalid_code");
  const codeHash = hashJoinInvitationCode(code);
  if (dataset.joinInvitations.some((invitation) => invitation.codeHash === codeHash)) {
    throw new JoinInvitationError("invitation_invalid_code", "Join invitation code collision; mint a new invitation.");
  }
  const now = input.now ?? new Date().toISOString();
  const ttlMinutes = Math.max(1, Math.trunc(input.ttlMinutes ?? DEFAULT_JOIN_INVITATION_TTL_MINUTES));
  const inviteEmail = normalizedEmail(input.inviteEmail);
  const pendingMember = pendingSeatForInvitation(
    dataset,
    input,
    inviteEmail,
    seatRole,
    access.userId ?? input.actorId,
    now
  );
  const record: JoinInvitationRecord = {
    id: input.id ?? randomUUID(),
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    seatRole,
    positionId: input.positionId,
    surface: input.surface?.trim() || undefined,
    status: "pending",
    expiresAt: new Date(Date.parse(now) + ttlMinutes * 60_000).toISOString(),
    createdByActorId: input.actorId,
    codeHash,
    codePreview: previewJoinInvitationCode(code),
    createdAt: now,
    inviteEmail,
    pendingMemberId: pendingMember?.id
  };
  dataset.joinInvitations.push(record);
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

function invitationErrorForStatus(status: JoinInvitationRecord["status"]): JoinInvitationError {
  if (status === "expired") return new JoinInvitationError("invitation_expired");
  if (status === "revoked") return new JoinInvitationError("invitation_revoked");
  if (status === "claimed") return new JoinInvitationError("invitation_claimed");
  return new JoinInvitationError("invitation_not_found");
}

export function consumeJoinInvitationInDataset(dataset: HubDataset, input: ConsumeJoinInvitationInput): JoinInvitation {
  if (!isValidJoinInvitationCodeShape(input.code)) throw new JoinInvitationError("invitation_invalid_code");
  const record = dataset.joinInvitations.find((candidate) => candidate.codeHash === hashJoinInvitationCode(input.code));
  if (!record) throw new JoinInvitationError("invitation_not_found");
  const now = input.now ?? new Date().toISOString();
  if (record.status === "pending" && Date.parse(record.expiresAt) <= Date.parse(now)) {
    record.status = "expired";
  }
  if (record.status !== "pending") throw invitationErrorForStatus(record.status);

  if (record.inviteEmail) {
    if (!input.claimantUserId || normalizedEmail(input.claimantEmail) !== record.inviteEmail) {
      throw new JoinInvitationError("invitation_email_mismatch");
    }
    const pending = record.pendingMemberId
      ? dataset.members.find((member) => member.id === record.pendingMemberId && member.workspaceId === record.workspaceId)
      : undefined;
    if (pending) {
      const duplicate = dataset.members.find((member) =>
        member.id !== pending.id &&
        member.workspaceId === record.workspaceId &&
        member.userId === input.claimantUserId &&
        member.status !== "disabled"
      );
      if (duplicate) {
        pending.status = "disabled";
        pending.disabledAt = now;
      } else {
        pending.userId = input.claimantUserId;
        pending.status = "active";
      }
      pending.updatedAt = now;
    }
  }

  record.status = "claimed";
  record.claimedByActorId = input.claimedByActorId;
  record.claimedAt = now;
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

export function revokeJoinInvitationInDataset(
  dataset: HubDataset,
  input: RevokeJoinInvitationInput
): JoinInvitationSummary {
  requireInvitationAdmin(dataset, input.workspaceId, input.actorId);
  const record = dataset.joinInvitations.find(
    (candidate) => candidate.id === input.invitationId && candidate.workspaceId === input.workspaceId
  );
  if (!record) throw new JoinInvitationError("invitation_not_found");
  const now = input.now ?? new Date().toISOString();
  if (record.status === "pending" && Date.parse(record.expiresAt) <= Date.parse(now)) record.status = "expired";
  if (record.status === "claimed") throw new JoinInvitationError("invitation_claimed");
  if (record.status === "expired") throw new JoinInvitationError("invitation_expired");
  if (record.status !== "revoked") {
    record.status = "revoked";
    record.revokedAt = now;
  }
  return joinInvitationSummary(record, now);
}

export function listJoinInvitationsInDataset(
  dataset: HubDataset,
  input: ListJoinInvitationsInput
): JoinInvitationSummary[] {
  requireInvitationAdmin(dataset, input.workspaceId, input.actorId);
  const now = input.now ?? new Date().toISOString();
  return dataset.joinInvitations
    .filter((record) =>
      record.workspaceId === input.workspaceId &&
      (!input.projectId || record.projectId === input.projectId)
    )
    .map((record) => joinInvitationSummary(record, now))
    .filter((record) => !input.status || record.status === input.status)
    .sort((left, right) => right.createdAt.localeCompare(left.createdAt));
}
