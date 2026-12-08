import { randomUUID } from "node:crypto";
import { knobNumber } from "../tuning/index.js";
import type {
  ResourceAudience,
  ResourceMarking,
  ResourceMarkingHorizon,
  ResourceScope,
  ShareableResourceKind,
  SharePermission,
  UUID
} from "../types.js";

export const resourceAudiences: ResourceAudience[] = [
  "seat-private",
  "seat-crew",
  "project-shared",
  "workspace-shared"
];

export const shareableResourceKinds: ShareableResourceKind[] = [
  "memory",
  "skill",
  "receipt",
  "tool",
  "context-source",
  "document",
  "fact",
  "integration",
  "mcp-connection"
];

export const sharePermissions: SharePermission[] = ["read", "use", "write", "raw-io"];

// TTLs locked in the PRD: read/use/write grants 7d, raw-receipt-I/O 24h, hard max 30d.
export const shareGrantTtlMs = {
  read: knobNumber("sharing.readGrantTtlMs"),
  use: knobNumber("sharing.useGrantTtlMs"),
  write: knobNumber("sharing.writeGrantTtlMs"),
  "raw-io": knobNumber("sharing.rawIoGrantTtlMs")
} as const satisfies Record<SharePermission, number>;

export const maxShareGrantTtlMs = knobNumber("sharing.maxGrantTtlMs");

const audienceRank: Record<ResourceAudience, number> = {
  "seat-private": 0,
  "seat-crew": 1,
  "project-shared": 2,
  "workspace-shared": 3
};

const permissionCoverage = {
  read: ["read"],
  use: ["read", "use"],
  write: ["read", "use", "write"],
  "raw-io": ["read", "use", "raw-io"]
} as const satisfies Record<SharePermission, readonly SharePermission[]>;

export function audienceIsBroader(target: ResourceAudience, from: ResourceAudience): boolean {
  return audienceRank[target] > audienceRank[from];
}

// A demotion: the target audience is strictly NARROWER (lower rank) than the current one.
// This is the direction the demotion-safety gate (design §C3) keys on — audienceIsBroader
// alone cannot distinguish a same-rank no-op from a genuine narrowing.
export function audienceIsNarrower(target: ResourceAudience, from: ResourceAudience): boolean {
  return audienceRank[target] < audienceRank[from];
}

// A "shared" audience is any audience above the seat-private/seat-crew personal floor — i.e.
// project-shared or workspace-shared. These are the audiences whose binding leaves seat_owner_id
// NULL (the resource_scope_bindings CHECK only populates it for seat-private), so the demotion
// gate must anchor on created_by provenance, never seat_owner_id, for these rows.
export function audienceIsShared(audience: ResourceAudience): boolean {
  return audienceRank[audience] >= audienceRank["project-shared"];
}

export function audienceRankValue(audience: ResourceAudience): number {
  return audienceRank[audience];
}

export function audienceExceedsCeiling(audience: ResourceAudience, maxAudience: ResourceAudience | undefined): boolean {
  return maxAudience !== undefined && audienceRank[audience] > audienceRank[maxAudience];
}

export function permissionCovers(granted: SharePermission, required: SharePermission): boolean {
  return (permissionCoverage[granted] as readonly SharePermission[]).includes(required);
}

// ---------------------------------------------------------------------------
// Backward-compatible shim between the legacy binary scope and the audience model.
// ---------------------------------------------------------------------------

export function toAudience(scope: ResourceScope): ResourceAudience {
  return scope === "project" ? "project-shared" : "workspace-shared";
}

export function toLegacyScope(audience: ResourceAudience, options?: { projectId?: UUID }): ResourceScope {
  if (audience === "project-shared") return "project";
  if (audience === "workspace-shared") return "global";
  // seat-private / seat-crew fall back to the narrowest legacy scope that still
  // localizes the resource; the real protection is canReadResource, not `scope`.
  return options?.projectId ? "project" : "global";
}

export function defaultAudienceForNewResource(): ResourceAudience {
  return "seat-private";
}

// ---------------------------------------------------------------------------
// Markings (resource_scope_bindings).
// ---------------------------------------------------------------------------

export interface ResourceMarkingInput {
  workspaceId: UUID;
  resourceKind: ShareableResourceKind;
  resourceId: UUID;
  audience: ResourceAudience;
  maxAudience?: ResourceAudience | null;
  seatOwnerId?: UUID;
  crewId?: UUID;
  projectId?: UUID;
  createdBy?: UUID;
  now?: string;
}

export function createResourceMarking(input: ResourceMarkingInput): ResourceMarking {
  const now = input.now ?? new Date().toISOString();
  return {
    id: randomUUID(),
    workspaceId: input.workspaceId,
    resourceKind: input.resourceKind,
    resourceId: input.resourceId,
    audience: input.audience,
    maxAudience: input.maxAudience ?? undefined,
    seatOwnerId: input.seatOwnerId,
    crewId: input.crewId,
    projectId: input.projectId,
    createdBy: input.createdBy,
    createdAt: now,
    updatedAt: now
  };
}

export function findResourceMarking(
  markings: readonly ResourceMarking[],
  resourceKind: ShareableResourceKind,
  resourceId: UUID,
  options: { workspaceId?: UUID; projectId?: UUID } = {}
): ResourceMarking | undefined {
  return markings.find(
    (marking) =>
      marking.resourceKind === resourceKind &&
      marking.resourceId === resourceId &&
      (!options.workspaceId || marking.workspaceId === options.workspaceId) &&
      (!options.projectId || !marking.projectId || marking.projectId === options.projectId)
  );
}

// ---------------------------------------------------------------------------
// Marking completeness (PRLAND-0923-F10).
//
// Dual-read below turns an ABSENT marking into the resource's scope audience, which is wider than
// any seat-scoped marking. That is only sound when the snapshot can prove the absence: a marking
// that exists durably but was not hydrated would otherwise widen a seat-private resource to every
// seat in its scope. `resourceMarkingHorizons` is the snapshot's completeness evidence; a resource
// whose absence it cannot vouch for resolves to an owner-only UNKNOWN marking instead.
// ---------------------------------------------------------------------------

// Where audience resolution reads markings from: the dataset, or any object carrying BOTH
// collections, so the completeness evidence always travels with the rows. The evidence is required
// and a bare marking array is not accepted, so a local, filtered or spread array cannot silently
// drop it (review F6). A caller that genuinely holds every marking of a resource (for example right
// after an authoritative point read) says so visibly with `resourceMarkingHorizons: []` next to a
// `complete-marking-set:` comment; a source ratchet test holds production code to that form.
export interface ResourceMarkingSource {
  resourceMarkings: readonly ResourceMarking[];
  resourceMarkingHorizons: readonly ResourceMarkingHorizon[];
}

// A marking is written with the same clock reading as its resource or later, so a resource created
// after the oldest loaded marking cannot own a missing one. Wall clocks of different writers still
// disagree, so the proof only starts this far past the horizon.
export const MARKING_HORIZON_SKEW_MS = 24 * 60 * 60 * 1000;

export const UNKNOWN_AUDIENCE_MARKING_ID_PREFIX = "unknown_audience_";

// Catalog and connection kinds keep their scope audience when the evidence cannot vouch for an
// absent marking (review F4). No hub write path creates a marking for them: creation auto-marks
// only memory, skill and document; skill sync marks skills; promotion, grants and demotion all
// require an EXPLICIT marking to exist first. They also carry no creation instant, so no horizon
// could ever prove them unmarked, and failing them closed switches the whole tool catalog off for
// every non-owner seat on one degraded read. An explicit marking of one of these kinds is still
// honoured whenever it is loaded.
export const AUDIENCE_EVIDENCE_EXEMPT_KINDS: readonly ShareableResourceKind[] = [
  "tool",
  "integration",
  "mcp-connection",
  "context-source"
];


// True when "no marking in the snapshot" really means "the resource is unmarked" for this resource.
function markingRowsOf(source: ResourceMarkingSource): readonly ResourceMarking[] {
  return Array.isArray(source.resourceMarkings) ? source.resourceMarkings : [];
}

export function markingAbsenceIsConclusive(
  source: ResourceMarkingSource,
  resource: { workspaceId: UUID; createdAt?: string },
  resourceKind?: ShareableResourceKind
): boolean {
  if (resourceKind && AUDIENCE_EVIDENCE_EXEMPT_KINDS.includes(resourceKind)) return true;
  // The type requires the evidence; an untyped caller that still omits it gets "unknown", never
  // "unmarked".
  if (!Array.isArray(source.resourceMarkingHorizons)) return false;
  const horizons = source.resourceMarkingHorizons.filter((horizon) => horizon.workspaceId === resource.workspaceId);
  for (const horizon of horizons) {
    if (horizon.state === "complete") continue;
    if (horizon.state !== "truncated") return false;
    const cutoffMs = horizon.oldestLoadedAt ? Date.parse(horizon.oldestLoadedAt) : Number.NaN;
    const createdMs = resource.createdAt ? Date.parse(resource.createdAt) : Number.NaN;
    if (!Number.isFinite(cutoffMs) || !Number.isFinite(createdMs)) return false;
    if (createdMs <= cutoffMs + MARKING_HORIZON_SKEW_MS) return false;
  }
  return true;
}

// The fail-closed stand-in for a marking the snapshot cannot rule out: seat-private under a
// seat-private ceiling with no seat owner. canReadResource then admits only the workspace owner
// (who reads every same-workspace resource under any marking), refuses raw-io and grants, so the
// result is never wider than whatever the real marking says.
export function unknownAudienceMarking(
  resource: { workspaceId: UUID; projectId?: UUID },
  resourceKind: ShareableResourceKind,
  resourceId: UUID
): ResourceMarking {
  const epoch = new Date(0).toISOString();
  return {
    id: `${UNKNOWN_AUDIENCE_MARKING_ID_PREFIX}${resourceKind}_${resourceId}`,
    workspaceId: resource.workspaceId,
    resourceKind,
    resourceId,
    audience: "seat-private",
    maxAudience: "seat-private",
    projectId: resource.projectId,
    createdAt: epoch,
    updatedAt: epoch
  };
}

export function isUnknownAudienceMarking(marking: Pick<ResourceMarking, "id">): boolean {
  return marking.id.startsWith(UNKNOWN_AUDIENCE_MARKING_ID_PREFIX);
}

// For readers that treat "unmarked" specially instead of synthesizing the legacy scope marking
// (context receipts, graph redaction): the explicit marking, else the UNKNOWN marking when the
// absence is not conclusive, else undefined (genuinely unmarked).
export function findEffectiveResourceMarking(
  source: ResourceMarkingSource,
  resource: { workspaceId: UUID; projectId?: UUID; createdAt?: string },
  resourceKind: ShareableResourceKind,
  resourceId: UUID,
  options: { workspaceId?: UUID; projectId?: UUID } = {}
): ResourceMarking | undefined {
  const explicit = findResourceMarking(markingRowsOf(source), resourceKind, resourceId, options);
  if (explicit) return explicit;
  return markingAbsenceIsConclusive(source, resource, resourceKind)
    ? undefined
    : unknownAudienceMarking(resource, resourceKind, resourceId);
}

// Dual-read: return the explicit marking if present, otherwise synthesize one from
// the legacy scope so unmarked resources keep their pre-Batch-3 visibility — but only when the
// source proves the resource is unmarked; otherwise the owner-only UNKNOWN marking.
export function resolveResourceMarking(
  source: ResourceMarkingSource,
  resource: { workspaceId: UUID; scope: ResourceScope; projectId?: UUID; createdAt?: string },
  resourceKind: ShareableResourceKind,
  resourceId: UUID
): ResourceMarking {
  const explicit = findResourceMarking(markingRowsOf(source), resourceKind, resourceId, {
    workspaceId: resource.workspaceId,
    projectId: resource.projectId
  });
  if (explicit) return explicit;
  if (!markingAbsenceIsConclusive(source, resource, resourceKind)) {
    return unknownAudienceMarking(resource, resourceKind, resourceId);
  }
  const now = new Date(0).toISOString();
  return {
    id: `legacy_${resourceKind}_${resourceId}`,
    workspaceId: resource.workspaceId,
    resourceKind,
    resourceId,
    audience: toAudience(resource.scope),
    projectId: resource.projectId,
    createdAt: now,
    updatedAt: now
  };
}

export function isShareableResourceKind(value: string): value is ShareableResourceKind {
  return shareableResourceKinds.includes(value as ShareableResourceKind);
}
