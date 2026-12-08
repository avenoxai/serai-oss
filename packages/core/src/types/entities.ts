import type { SeatRole } from "./enums.js";

export * from "./entities/index.js";

/** The single bearer artifact used by an agent to join an explicitly-scoped hub. */
export interface JoinInvitation {
  id: string;
  workspaceId: string;
  projectId?: string;
  seatRole: SeatRole;
  positionId?: string;
  surface?: string;
  code: string;
  status: "pending" | "claimed" | "expired" | "revoked";
  expiresAt: string;
  createdByActorId: string;
  claimedByActorId?: string;
  claimedAt?: string;
}

/** Durable form of a JoinInvitation. The plaintext bearer code is never stored. */
export interface JoinInvitationRecord extends Omit<JoinInvitation, "code"> {
  codeHash: string;
  codePreview: string;
  createdAt: string;
  revokedAt?: string;
  inviteEmail?: string;
  pendingMemberId?: string;
}
