import { randomUUID } from "node:crypto";
import { sha256 } from "../receipt.js";
import { cosineSimilarity, skillForgeDedupThresholds } from "../skill-forge.js";
import { slugifySkillName } from "../skills.js";
import type {
  ResourceContributionKind,
  ResourceContributor,
  ShareableResourceKind,
  UUID
} from "../types.js";

function normalizeText(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, " ");
}

// ---------------------------------------------------------------------------
// Evidence-first skill de-dup + contributor attribution.
// ---------------------------------------------------------------------------

export interface CanonicalKeyInput {
  name: string;
  triggerReason?: string;
  toolSequence?: string[];
  compatibility?: string[];
  supportFiles?: string[];
}

export function computeCanonicalKey(input: CanonicalKeyInput): string {
  const normalizeList = (values?: string[]) =>
    [...(values ?? [])].map((value) => value.trim().toLowerCase()).filter(Boolean).sort();
  return sha256({
    name: slugifySkillName(input.name),
    trigger: normalizeText(input.triggerReason ?? ""),
    tools: normalizeList(input.toolSequence),
    compat: normalizeList(input.compatibility),
    support: normalizeList(input.supportFiles)
  });
}

export type SkillContributionAction = "attach" | "variant" | "merge-review" | "new-umbrella";

export interface SkillContributionInput {
  workspaceId: UUID;
  resourceKind?: ShareableResourceKind;
  proposedResourceId: UUID;
  canonicalKey: string;
  contentHash: string;
  contributorOwnerId: UUID;
  contributorActorId?: UUID;
  parentVersionId?: UUID;
  sourceReceiptIds?: UUID[];
  existingContributors: ResourceContributor[];
  embedding?: number[];
  candidateEmbeddings?: Array<{ resourceId: UUID; embedding?: number[] }>;
  duplicateThreshold?: number;
  mergeThreshold?: number;
  now?: string;
}

export interface SkillContributionResolution {
  action: SkillContributionAction;
  targetResourceId: UUID;
  similarity?: number;
  contributor: ResourceContributor;
}

function buildContributor(input: {
  workspaceId: UUID;
  resourceKind: ShareableResourceKind;
  resourceId: UUID;
  canonicalKey: string;
  contributorOwnerId: UUID;
  contributorActorId?: UUID;
  contentHash: string;
  parentVersionId?: UUID;
  contributionKind: ResourceContributionKind;
  sourceReceiptIds: UUID[];
  now: string;
}): ResourceContributor {
  return {
    id: randomUUID(),
    workspaceId: input.workspaceId,
    resourceKind: input.resourceKind,
    resourceId: input.resourceId,
    canonicalKey: input.canonicalKey,
    contributorOwnerId: input.contributorOwnerId,
    contributorActorId: input.contributorActorId,
    contentHash: input.contentHash,
    parentVersionId: input.parentVersionId,
    contributionKind: input.contributionKind,
    sourceReceiptIds: input.sourceReceiptIds,
    createdAt: input.now
  };
}

// Evidence-first: exact contentHash attaches a co-author to the same resource;
// same canonicalKey with different content becomes a variant with version lineage;
// semantic-similar surfaces a merge-into-umbrella review; otherwise a new umbrella.
// No silent overwrite — every contributor is retained.
export function resolveSkillContribution(input: SkillContributionInput): SkillContributionResolution {
  const kind = input.resourceKind ?? "skill";
  const now = input.now ?? new Date().toISOString();
  const duplicateThreshold = input.duplicateThreshold ?? skillForgeDedupThresholds.duplicate;
  const mergeThreshold = input.mergeThreshold ?? skillForgeDedupThresholds.mergeCandidate;
  const pool = input.existingContributors.filter(
    (contributor) => contributor.workspaceId === input.workspaceId && contributor.resourceKind === kind
  );

  const make = (
    action: SkillContributionAction,
    targetResourceId: UUID,
    contributionKind: ResourceContributionKind,
    similarity?: number
  ): SkillContributionResolution => ({
    action,
    targetResourceId,
    similarity,
    contributor: buildContributor({
      workspaceId: input.workspaceId,
      resourceKind: kind,
      resourceId: targetResourceId,
      canonicalKey: input.canonicalKey,
      contributorOwnerId: input.contributorOwnerId,
      contributorActorId: input.contributorActorId,
      contentHash: input.contentHash,
      parentVersionId: contributionKind === "variant" ? input.parentVersionId : undefined,
      contributionKind,
      sourceReceiptIds: input.sourceReceiptIds ?? [],
      now
    })
  });

  const exact = pool.find(
    (contributor) => contributor.canonicalKey === input.canonicalKey && contributor.contentHash === input.contentHash
  );
  if (exact) return make("attach", exact.resourceId, "author");

  const sameKey = pool.find((contributor) => contributor.canonicalKey === input.canonicalKey);
  if (sameKey) return make("variant", sameKey.resourceId, "variant");

  if (input.embedding && input.candidateEmbeddings?.length) {
    const best = input.candidateEmbeddings
      .map((candidate) => ({
        resourceId: candidate.resourceId,
        similarity: cosineSimilarity(input.embedding, candidate.embedding)
      }))
      .sort((left, right) => right.similarity - left.similarity)[0];
    if (best && best.similarity >= duplicateThreshold) {
      return make("attach", best.resourceId, "author", best.similarity);
    }
    if (best && best.similarity >= mergeThreshold) {
      return make("merge-review", best.resourceId, "merge", best.similarity);
    }
  }

  return make("new-umbrella", input.proposedResourceId, "author");
}
