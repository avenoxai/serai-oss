import { randomUUID } from "node:crypto";
import { resolveActorAccess } from "./access.js";
import { isIsoInstant } from "./iso-instant.js";
import { createReceipt, sha256 } from "./receipt.js";
import { buildSafeEnvelope } from "./war-room.js";
import type {
  CoachSignalClass,
  CoachSuppression,
  CoachSuppressionStatus,
  HubDataset,
  ResourceScope,
  ScopedResource,
  ToolCallReceipt,
  UUID
} from "./types.js";

/**
 * CoachSuppression is the durable training signal behind Serai Coach. When an
 * agent or operator dismisses (or accepts) a suggestion, a suppression record is
 * written so the deterministic generator ({@link ../coach.js}) never re-surfaces
 * the same `suggestionKey`. This module is the pure domain layer: it builds the
 * record + receipt off a {@link HubDataset} snapshot; the store layer persists.
 *
 * Scope stays `global | project` (Serai has no `seat` scope). Per-seat targeting
 * is modelled with an optional `seatId`/`actorId` column so one operator's
 * dismissal never hides another seat's suggestions.
 */

function scoped(projectId?: UUID): { scope: ResourceScope; projectId?: UUID } {
  return projectId ? { scope: "project", projectId } : { scope: "global" };
}

function inScope(resource: ScopedResource, workspaceId: UUID, projectId?: UUID): boolean {
  if (resource.workspaceId !== workspaceId) return false;
  if (resource.scope === "global") return true;
  return Boolean(projectId && resource.projectId === projectId);
}

function assertCoachWriteAccess(dataset: HubDataset, workspaceId: UUID, actorId: UUID): void {
  const access = resolveActorAccess(dataset, workspaceId, actorId);
  if (!access.permissions.includes("write")) {
    throw new Error("Coach suppression mutations require an editor-capable agent identity.");
  }
}

/** A suppression is active until its TTL lapses; permanent records carry no TTL. */
export function isCoachSuppressionActive(record: CoachSuppression, now: string): boolean {
  if (!record.ttlExpiresAt) return true;
  return Date.parse(record.ttlExpiresAt) > Date.parse(now);
}

export function listCoachSuppressionsForScope(
  dataset: HubDataset,
  workspaceId: UUID,
  projectId?: UUID
): CoachSuppression[] {
  return (dataset.coachSuppressions ?? [])
    .filter((record) => inScope(record, workspaceId, projectId))
    .sort((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt));
}

/**
 * The set of `suggestionKey`s currently suppressed for a given viewer. A record
 * with no `seatId` suppresses for everyone in scope; a seat-scoped record only
 * suppresses for that seat — so per-seat dismissals never leak across seats.
 */
export function suppressedSuggestionKeys(
  dataset: HubDataset,
  input: { workspaceId: UUID; projectId?: UUID; seatId?: UUID; now: string }
): Set<string> {
  const keys = new Set<string>();
  for (const record of listCoachSuppressionsForScope(dataset, input.workspaceId, input.projectId)) {
    if (!isCoachSuppressionActive(record, input.now)) continue;
    if (record.seatId && record.seatId !== input.seatId) continue;
    keys.add(record.suggestionKey);
  }
  return keys;
}

export interface CreateCoachSuppressionInput {
  dataset: HubDataset;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  suggestionKey: string;
  signalClass: CoachSignalClass;
  status?: CoachSuppressionStatus;
  seatId?: UUID;
  reasonCode?: string;
  ttlExpiresAt?: string;
  sourceReceiptIds?: UUID[];
  metadata?: Record<string, unknown>;
  now?: string;
}

/**
 * Record (or re-record) a suppression for a suggestionKey. Idempotent per
 * (scope, suggestionKey, seat): re-dismissing an already-suppressed key updates
 * the existing record in place rather than piling up duplicates.
 */
export function createCoachSuppression(
  input: CreateCoachSuppressionInput
): { record: CoachSuppression; receipt: ToolCallReceipt } {
  assertCoachWriteAccess(input.dataset, input.workspaceId, input.actorId);
  const suggestionKey = input.suggestionKey.trim();
  if (!suggestionKey) throw new Error("Coach suppression requires a suggestionKey.");
  const status: CoachSuppressionStatus = input.status ?? "dismissed";
  if (status === "snoozed" && !input.ttlExpiresAt) {
    throw new Error("A snoozed coach suppression requires a ttlExpiresAt.");
  }
  // The TTL is compared to the clock with Date.parse: an unparseable value makes that comparison
  // false, so a snooze stored with it would lapse immediately instead of suppressing.
  if (input.ttlExpiresAt !== undefined && !isIsoInstant(input.ttlExpiresAt)) {
    throw new Error(`Coach suppression ttlExpiresAt must be an ISO-8601 timestamp with a zone; got ${JSON.stringify(input.ttlExpiresAt)}.`);
  }
  const now = input.now ?? new Date().toISOString();
  const actor = input.dataset.actors.find(
    (item) => item.workspaceId === input.workspaceId && item.id === input.actorId
  );
  const workspace = input.dataset.workspaces.find((item) => item.id === input.workspaceId);
  const ownerId = actor?.ownerId ?? workspace?.ownerId ?? input.actorId;
  const targetScope = scoped(input.projectId);

  const existing = (input.dataset.coachSuppressions ?? []).find(
    (record) => record.workspaceId === input.workspaceId
      && record.scope === targetScope.scope
      && (record.projectId ?? undefined) === (targetScope.projectId ?? undefined)
      && record.suggestionKey === suggestionKey
      && (record.seatId ?? undefined) === (input.seatId ?? undefined)
  );

  const record: CoachSuppression = {
    id: existing?.id ?? randomUUID(),
    workspaceId: input.workspaceId,
    ...targetScope,
    ownerId,
    seatId: input.seatId,
    actorId: input.actorId,
    suggestionKey,
    signalClass: input.signalClass,
    status,
    reasonCode: input.reasonCode?.trim() || undefined,
    ttlExpiresAt: input.ttlExpiresAt,
    createdBy: input.actorId,
    sourceReceiptIds: input.sourceReceiptIds ?? [],
    metadata: input.metadata ? buildSafeEnvelope(input.metadata) : undefined,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now
  };

  const receipt = createReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    toolName: "hub_coach_dismiss",
    riskLevel: "write",
    status: "planned",
    outputHash: sha256(record),
    input: {
      suggestionKey: record.suggestionKey,
      signalClass: record.signalClass,
      status: record.status,
      ttlExpiresAt: record.ttlExpiresAt
    }
  });

  return { record, receipt };
}
