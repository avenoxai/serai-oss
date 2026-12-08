import { findResourceMarking, resolveResourceMarking, shareableResourceKinds } from "./audience.js";
import type {
  HubDataset,
  ResourceMarking,
  ResourceScope,
  ShareableResourceKind,
  UUID
} from "../types.js";

type ShareTargetRecord = {
  id: UUID;
  workspaceId: UUID;
  projectId?: UUID;
  scope?: ResourceScope;
  ownerId?: UUID;
  actorId?: UUID;
  createdBy?: UUID;
  updatedBy?: UUID;
  createdAt?: string;
};

export interface ShareTargetResolutionInput {
  workspaceId: UUID;
  projectId?: UUID;
  resourceKind: ShareableResourceKind;
  resourceId: UUID;
  requireExplicitMarking?: boolean;
}

export interface ResolvedShareTarget {
  workspaceId: UUID;
  projectId?: UUID;
  scope: ResourceScope;
  resourceKind: ShareableResourceKind;
  resourceId: UUID;
  record: ShareTargetRecord;
  marking: ResourceMarking;
  explicitMarking?: ResourceMarking;
  ownerId?: UUID;
}

function recordsForKind(dataset: HubDataset, resourceKind: ShareableResourceKind): ShareTargetRecord[] {
  switch (resourceKind) {
    case "memory":
      return dataset.memories;
    case "skill":
      return dataset.skills;
    case "receipt":
      return dataset.receipts.map((receipt) => ({
        ...receipt,
        scope: receipt.projectId ? "project" : "global",
        createdAt: receipt.startedAt
      }));
    case "tool":
      return dataset.tools;
    case "context-source":
      return dataset.contextSources;
    case "document":
      return dataset.documents;
    case "fact":
      return dataset.facts;
    case "integration":
      return dataset.integrations;
    case "mcp-connection":
      return dataset.mcpConnections;
    default:
      // An out-of-enum kind (e.g. the CLI casting a bogus --resourceKind) previously fell
      // through every case and returned undefined, which then raised a raw
      // "Cannot read properties of undefined (reading 'find')" TypeError in resolveShareTarget.
      // Fail with a clean, typed, enumerated error instead.
      throw new Error(
        `Unknown resourceKind "${String(resourceKind)}". Expected one of: ${shareableResourceKinds.join(", ")}.`
      );
  }
}

/**
 * The IMMUTABLE creation instant of a shareable resource, for the marking-completeness backstop
 * (`markingAbsenceIsConclusive`). Only a creation time proves that a resource's marking cannot
 * predate a truncation horizon, because a marking is written with its resource or later; an edit,
 * revision, re-index or validity timestamp moves forward while the marking stays old, so it must
 * never stand in (PRLAND-0923-F10 round 2, F1). Receipts answer `startedAt`. A kind with no
 * creation instant (tool, context source) answers undefined, which never proves an absence.
 * Per-kind indexes are built lazily, once per lookup.
 */
export function createResourceCreationTimeLookup(
  dataset: HubDataset
): (resourceKind: ShareableResourceKind, resourceId: UUID) => string | undefined {
  const byKind = new Map<ShareableResourceKind, Map<UUID, string | undefined>>();
  return (resourceKind, resourceId) => {
    let index = byKind.get(resourceKind);
    if (!index) {
      index = new Map();
      for (const record of recordsForKind(dataset, resourceKind)) index.set(record.id, record.createdAt);
      byKind.set(resourceKind, index);
    }
    return index.get(resourceId);
  };
}

function ownerFromActor(dataset: HubDataset, workspaceId: UUID, id?: UUID): UUID | undefined {
  if (!id) return undefined;
  const actor = dataset.actors.find((item) => item.workspaceId === workspaceId && item.id === id);
  return actor?.ownerId ?? id;
}

function resolveRecordOwner(dataset: HubDataset, record: ShareTargetRecord, marking?: ResourceMarking): UUID | undefined {
  return (
    marking?.seatOwnerId ??
    ownerFromActor(dataset, record.workspaceId, record.ownerId) ??
    ownerFromActor(dataset, record.workspaceId, record.createdBy) ??
    ownerFromActor(dataset, record.workspaceId, record.updatedBy) ??
    ownerFromActor(dataset, record.workspaceId, record.actorId)
  );
}

export function resolveShareTarget(
  dataset: HubDataset,
  input: ShareTargetResolutionInput
): ResolvedShareTarget {
  const records = recordsForKind(dataset, input.resourceKind);
  const record = records.find((item) => item.id === input.resourceId);
  if (!record) {
    throw new Error(`Unknown share target ${input.resourceKind}:${input.resourceId}.`);
  }
  if (record.workspaceId !== input.workspaceId) {
    throw new Error(
      `Share target ${input.resourceKind}:${input.resourceId} belongs to a different workspace.`
    );
  }
  const scope = record.scope ?? (record.projectId ? "project" : "global");
  if (scope === "project" && !record.projectId) {
    throw new Error(`Share target ${input.resourceKind}:${input.resourceId} is project-scoped but has no projectId.`);
  }
  if (record.projectId && record.projectId !== input.projectId) {
    throw new Error(
      `Share target ${input.resourceKind}:${input.resourceId} requires matching projectId ${record.projectId}.`
    );
  }
  const explicitMarking = findResourceMarking(dataset.resourceMarkings, input.resourceKind, input.resourceId, {
    workspaceId: input.workspaceId,
    projectId: input.projectId
  });
  if (input.requireExplicitMarking && !explicitMarking) {
    throw new Error(`Share target ${input.resourceKind}:${input.resourceId} has no explicit audience marking.`);
  }
  const marking =
    explicitMarking ??
    resolveResourceMarking(
      dataset,
      { workspaceId: record.workspaceId, scope, projectId: record.projectId, createdAt: record.createdAt },
      input.resourceKind,
      input.resourceId
    );
  if (marking.workspaceId !== input.workspaceId) {
    throw new Error(`Share target ${input.resourceKind}:${input.resourceId} has a foreign audience marking.`);
  }
  if (marking.projectId && marking.projectId !== input.projectId) {
    throw new Error(
      `Share target ${input.resourceKind}:${input.resourceId} has audience marking for a different project.`
    );
  }
  return {
    workspaceId: record.workspaceId,
    projectId: record.projectId,
    scope,
    resourceKind: input.resourceKind,
    resourceId: input.resourceId,
    record,
    marking,
    explicitMarking,
    ownerId: resolveRecordOwner(dataset, record, explicitMarking)
  };
}

export function assertShareTargetMutableByActor(
  target: ResolvedShareTarget,
  actorOwnerId: UUID | undefined,
  options: { admin: boolean; action: string }
): void {
  if (target.marking.audience !== "seat-private") return;
  if (!target.ownerId || target.ownerId === actorOwnerId) return;
  if (options.admin) return;
  throw new Error(
    `${options.action} requires target owner or admin authority for seat-private ${target.resourceKind}:${target.resourceId}.`
  );
}
