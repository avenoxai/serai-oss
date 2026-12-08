import { randomUUID } from "node:crypto";
import { maxShareGrantTtlMs, shareGrantTtlMs } from "./audience.js";
import type { ResourceShareGrant, ShareableResourceKind, SharePermission, UUID } from "../types.js";

// ---------------------------------------------------------------------------
// Share grant lifecycle (pure builders; receipts are attached by the store).
// ---------------------------------------------------------------------------

export interface CreateShareGrantInput {
  workspaceId: UUID;
  resourceKind: ShareableResourceKind;
  resourceId: UUID;
  granteeWorkspaceId: UUID;
  granteeOwnerId?: UUID;
  permission: SharePermission;
  grantedBy: UUID;
  ttlMs?: number;
  sourceReceiptIds?: UUID[];
  metadata?: Record<string, unknown>;
  now?: string;
}

export function createResourceShareGrant(input: CreateShareGrantInput): ResourceShareGrant {
  if (input.ttlMs !== undefined && (!Number.isFinite(input.ttlMs) || input.ttlMs < 1)) {
    // NaN would otherwise flow into Date.parse arithmetic and throw an opaque RangeError;
    // zero/negative would mint a grant that is born expired, and so would a positive value under
    // one millisecond: Date arithmetic truncates it to the grant instant.
    throw new Error("Share grant ttlMs must be a positive, finite number of milliseconds (at least 1).");
  }
  const grantedAt = input.now ?? new Date().toISOString();
  const defaultTtl = shareGrantTtlMs[input.permission];
  const ttl = Math.min(input.ttlMs ?? defaultTtl, maxShareGrantTtlMs);
  const expiresAt = new Date(Date.parse(grantedAt) + ttl).toISOString();
  return {
    id: randomUUID(),
    workspaceId: input.workspaceId,
    resourceKind: input.resourceKind,
    resourceId: input.resourceId,
    granteeWorkspaceId: input.granteeWorkspaceId,
    granteeOwnerId: input.granteeOwnerId,
    permission: input.permission,
    status: "active",
    grantedBy: input.grantedBy,
    grantedAt,
    expiresAt,
    sourceReceiptIds: input.sourceReceiptIds ?? [],
    metadata: input.metadata
  };
}

export function markShareGrantRevoked(
  grant: ResourceShareGrant,
  input: { revokedBy: UUID; now?: string }
): ResourceShareGrant {
  return {
    ...grant,
    status: "revoked",
    revokedAt: input.now ?? new Date().toISOString(),
    revokedBy: input.revokedBy
  };
}
