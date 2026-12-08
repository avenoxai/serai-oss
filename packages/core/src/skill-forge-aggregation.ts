import {
  cosineSimilarity,
  defaultSkillForgeEmbeddingProvider,
  guardedCosineSimilarity,
  resolveSkillForgeDedupThresholds,
  SKILL_FORGE_CLUSTER_EVIDENCE_FLOOR,
  skillForgeEmbeddingMetadata,
  type SkillForgeEmbeddingProvider
} from "./skill-forge/embeddings.js";
import { excludeBenchSkills } from "./skill-telemetry-scope.js";
import { isNoiseSkillCandidateName, slugifySkillName } from "./skills.js";
import { createReceipt, sha256 } from "./receipt.js";
import { compareIsoInstants } from "./iso-instant.js";
import { stampSkillForgeAggregateProvenance } from "./skill-forge/provenance.js";
import type {
  HubDataset,
  SkillCandidate,
  SkillForgeCluster,
  SkillForgeObservation,
  SkillForgeRecommendedAction,
  ToolCallReceipt,
  UUID
} from "./types.js";
import type { HubTuning } from "./tuning/types.js";

export interface SkillForgeAggregationInput {
  dataset: HubDataset;
  workspaceId: UUID;
  projectId?: UUID;
  now?: string;
  minObservationCount?: number;
  minSessionCount?: number;
  embeddingProvider?: SkillForgeEmbeddingProvider;
  similarityThreshold?: number;
  maxObservationsPerGroup?: number;
  tuning?: HubTuning;
  /**
   * SKR-5: let the `bench-*` golden-corpus fixtures act as dedup targets. Default false —
   * a real workflow must never be recommended as an "update" to a synthetic bench skill,
   * and a cluster must never be suppressed because a fixture already looks like it.
   */
  includeBench?: boolean;
}

export type SkillForgeAggregationResult = SkillForgeCluster[] & {
  readonly suppressedLowSignal: number;
};

interface SkillForgeObservationBucket {
  observations: SkillForgeObservation[];
  /** Every `workflowFingerprint` in `observations`, so a fingerprint match is a lookup, not a scan. */
  fingerprints: Set<string>;
  vectors: number[][];
  vectorSum: number[];
  vectorCount: number;
  centroid?: number[];
  /** `squaredNorm(centroid)`; refreshed by `setBucketCentroid` whenever `centroid` is reassigned. */
  centroidSquaredNorm: number;
  primaryWorkflowFingerprint: string;
}

/**
 * An observation vector prepared once for bucket assignment: its squared norm plus the ascending
 * indices and values of its non-zero entries. A lexical token-hash vector has one non-zero entry
 * per distinct token out of 1536, so a dot product over them replaces a dense pass per bucket.
 */
interface AssignmentVector {
  vector: number[];
  nonzeroIndices: number[];
  nonzeroValues: number[];
  squaredNorm: number;
}

function inScope(resource: { workspaceId: UUID; scope: "global" | "project"; projectId?: UUID }, workspaceId: UUID, projectId?: UUID): boolean {
  if (resource.workspaceId !== workspaceId) return false;
  if (resource.scope === "global") return true;
  return Boolean(projectId && resource.projectId === projectId);
}

/**
 * autoskill-0912 W3-A (DESIGN §13 N16) — CLUSTER IDENTITY IS CORRECTION-INDEPENDENT.
 *
 * This key and the deterministic id seed below both used to carry `correctionHash ?? "none"`. That
 * was invisible only because `correction_hash` was NULL on all 146,630 live rows: the moment W3-A's
 * detectors start supplying one, a corrected observation would bucket separately from the
 * uncorrected observations of the SAME workflow, take a different deterministic cluster id, and
 * orphan every open `skill_improvements` row keyed on the old id (`skill-gardener.ts` keys on
 * `clusterId`). The correction is EVIDENCE ABOUT a workflow, not a different workflow.
 *
 * The component is kept — as the fixed literal `"none"` — rather than removed, so the key and the
 * id seed keep their exact byte shape and every cluster id that already exists stays stable.
 * Per-cluster correction evidence lives in the additive `metadata.corrections` facet instead.
 */
const CORRECTION_INDEPENDENT_IDENTITY_COMPONENT = "none";

function groupKey(observation: SkillForgeObservation): string {
  return [
    observation.workspaceId,
    observation.projectId ?? "global",
    CORRECTION_INDEPENDENT_IDENTITY_COMPONENT
  ].join(":");
}

export interface SkillForgeClusterCorrectionsFacet {
  /** Observations in this cluster that carry a correction — not the number of distinct hashes. */
  count: number;
  /** Distinct correction hashes, sorted, capped at 20 so one noisy cluster cannot grow unbounded. */
  hashes: string[];
  /** Newest `createdAt` among the corrected observations. */
  latestAt?: string;
}

function correctionsFacet(observations: readonly SkillForgeObservation[]): SkillForgeClusterCorrectionsFacet {
  const corrected = observations.filter((observation) => Boolean(observation.correctionHash));
  const hashes = Array.from(new Set(corrected.map((observation) => observation.correctionHash!))).sort();
  const latestAt = corrected
    .map((observation) => observation.createdAt)
    .sort()
    .at(-1);
  return {
    count: corrected.length,
    hashes: hashes.slice(0, 20),
    ...(latestAt ? { latestAt } : {})
  };
}

function deterministicUuid(seed: string): UUID {
  const hash = sha256(seed);
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-${((parseInt(hash[16] ?? "0", 16) & 0x3) | 0x8).toString(16)}${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

function meanEmbedding(vectors: number[][]): number[] | undefined {
  if (!vectors.length) return undefined;
  const dimensions = vectors[0]?.length ?? 0;
  if (!dimensions) return undefined;
  const centroid = Array.from({ length: dimensions }, () => 0);
  for (const vector of vectors) {
    for (let index = 0; index < dimensions; index += 1) {
      centroid[index] = (centroid[index] ?? 0) + (vector[index] ?? 0);
    }
  }
  return centroid.map((value) => value / vectors.length);
}

/** The `rightNorm` accumulator of `cosineSimilarity`: same `?? 0` read, same ascending order. */
function squaredNorm(vector: readonly number[] | undefined): number {
  if (!vector) return 0;
  let sum = 0;
  for (let index = 0; index < vector.length; index += 1) {
    const value = vector[index] ?? 0;
    sum += value * value;
  }
  return sum;
}

function prepareAssignmentVector(vector: number[]): AssignmentVector {
  const nonzeroIndices: number[] = [];
  const nonzeroValues: number[] = [];
  let sum = 0;
  for (let index = 0; index < vector.length; index += 1) {
    const value = vector[index] ?? 0;
    sum += value * value;
    if (value !== 0) {
      nonzeroIndices.push(index);
      nonzeroValues.push(value);
    }
  }
  return { vector, nonzeroIndices, nonzeroValues, squaredNorm: sum };
}

/**
 * Bit-identical to `cosineSimilarity(prepared.vector, bucket.centroid)`, without the dense pass.
 *
 * The dense loop sums `dot` and both norms from +0 in ascending index order. On same-length
 * operands whose squared norms are finite (so every entry is finite and below the overflow
 * bound), a zero entry of `prepared.vector` contributes a ±0 product, and adding ±0 leaves a +0
 * or non-zero IEEE accumulator unchanged (an accumulator that starts at +0 never becomes -0).
 * Summing only the non-zero entries in the same ascending order therefore reproduces `dot`
 * exactly, and the norms are the same loops computed once instead of on every call. Every other
 * shape (a missing or empty side, a length mismatch, a NaN or Infinity) takes the dense path.
 */
function bucketCentroidSimilarity(prepared: AssignmentVector, bucket: SkillForgeObservationBucket): number {
  const centroid = bucket.centroid;
  if (
    !centroid?.length ||
    prepared.vector.length !== centroid.length ||
    !Number.isFinite(prepared.squaredNorm) ||
    !Number.isFinite(bucket.centroidSquaredNorm)
  ) {
    return cosineSimilarity(prepared.vector, centroid);
  }
  const { nonzeroIndices, nonzeroValues } = prepared;
  let dot = 0;
  for (let position = 0; position < nonzeroIndices.length; position += 1) {
    dot += (nonzeroValues[position] ?? 0) * (centroid[nonzeroIndices[position] ?? 0] ?? 0);
  }
  if (!prepared.squaredNorm || !bucket.centroidSquaredNorm) return 0;
  return dot / Math.sqrt(prepared.squaredNorm * bucket.centroidSquaredNorm);
}

function setBucketCentroid(bucket: SkillForgeObservationBucket, centroid: number[] | undefined): void {
  bucket.centroid = centroid;
  bucket.centroidSquaredNorm = squaredNorm(centroid);
}

function addVectorToBucket(bucket: SkillForgeObservationBucket, vector: number[]): void {
  const dimensions = vector.length;
  if (!dimensions) return;
  if (bucket.vectorSum.length !== dimensions || bucket.vectorCount <= 0) {
    const rebuilt = meanEmbedding(bucket.vectors);
    bucket.vectorCount = bucket.vectors.length;
    bucket.vectorSum = rebuilt ? rebuilt.map((value) => value * bucket.vectorCount) : [];
    setBucketCentroid(bucket, rebuilt);
    return;
  }
  for (let index = 0; index < dimensions; index += 1) {
    bucket.vectorSum[index] = (bucket.vectorSum[index] ?? 0) + (vector[index] ?? 0);
  }
  bucket.vectorCount += 1;
  setBucketCentroid(bucket, bucket.vectorSum.map((value) => value / bucket.vectorCount));
}

function skillText(skill: SkillCandidate): string {
  return [skill.name, skill.description, skill.triggerReason].join(" ");
}

function compactSkillSlug(value: string): string {
  const slug = slugifySkillName(value);
  return slug.length > 72 ? slug.slice(0, 72).replace(/-+$/g, "") : slug;
}

/**
 * The first observation summary that makes a usable skill name, or undefined when none does.
 *
 * FORGE-NOISE-0925: a hook observation summarizes itself as `<Event> · task <prompt> · tool <tool>`
 * (`observationForHook`, harness.ts), so its slug is a hook event plus a tool name or pasted prompt
 * text (`posttooluse-tool-bash`, `userpromptsubmit-task-task-notification-…`). Those shapes, and the
 * old `workflow <fingerprint>` fallback, are refused rather than proposed as a new skill's name.
 */
function candidateSlugForObservations(observations: SkillForgeObservation[]): string | undefined {
  // Telemetry summaries repeat heavily within a bucket, and a pasted prompt can be kilobytes long;
  // judge each distinct summary once (review F5).
  const judged = new Set<string>();
  for (const observation of observations) {
    const summary = observation.summary.trim();
    if (!summary || judged.has(summary)) continue;
    judged.add(summary);
    const slug = compactSkillSlug(summary);
    if (!isNoiseSkillCandidateName(summary) && !isNoiseSkillCandidateName(slug)) return slug;
  }
  return undefined;
}

/** Recorded when a refused name turns a cluster into `record-no-skill`, so the verdict explains itself. */
const SKILL_FORGE_UNNAMED_CLUSTER_REASON =
  "Every observation summary is a hook event, tool name, prompt text or identifier, none of which can name a skill.";

/**
 * A cluster without a usable name cannot propose a NEW skill (umbrella or cross-actor shared): that
 * proposal is exactly "save a skill under this name". It can still point at an existing skill the
 * dedup matched, which carries its own real name.
 */
function clusterRecommendedAction(
  candidateSlug: string | undefined,
  crossActor: boolean,
  recommended: SkillForgeRecommendedAction
): SkillForgeRecommendedAction {
  if (candidateSlug) return crossActor ? "create-cross-actor-skill" : recommended;
  return recommended === "create-umbrella-skill" ? "record-no-skill" : recommended;
}

const legacyTemplateNoisePattern = /^(Session stopped for|Prompt submitted for|Tool result recorded for|Session compacted for).*\buntitled task$/;

function isLowSignalObservation(observation: SkillForgeObservation): boolean {
  if (observation.metadata?.lowSignal === true) return true;
  return legacyTemplateNoisePattern.test(observation.summary.trim());
}

function withSuppressedLowSignal(clusters: SkillForgeCluster[], suppressedLowSignal: number): SkillForgeAggregationResult {
  Object.defineProperty(clusters, "suppressedLowSignal", {
    value: suppressedLowSignal,
    enumerable: false,
    configurable: false,
    writable: false
  });
  return clusters as SkillForgeAggregationResult;
}

export function suppressedLowSignalObservationCount(clusters: readonly SkillForgeCluster[]): number {
  const value = (clusters as { suppressedLowSignal?: unknown }).suppressedLowSignal;
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function recommendAction(input: {
  centroid?: number[];
  skills: SkillCandidate[];
  embeddingProvider: SkillForgeEmbeddingProvider;
  /** `embeddingProvider.embedText`, memoized per aggregation call: every cluster re-embeds the same skills. */
  embedText: (value: string) => number[];
  thresholds: ReturnType<typeof resolveSkillForgeDedupThresholds>;
}): { action: SkillForgeRecommendedAction; skillId?: UUID; similarity: number } {
  const providerMetadata = skillForgeEmbeddingMetadata({
    provider: input.embeddingProvider.name,
    model: input.embeddingProvider.model,
    inputVersion: input.embeddingProvider.inputVersion,
    dims: input.embeddingProvider.dimensions
  });
  const matches = input.skills
    .map((skill) => {
      const storedComparison = guardedCosineSimilarity({
        left: input.centroid,
        right: skill.embedding,
        leftMetadata: providerMetadata,
        rightMetadata: skill.embeddingMetadata
      });
      if (storedComparison.comparable) {
        return { skill, similarity: storedComparison.similarity };
      }
      const lexicalEmbedding = input.embedText(skillText(skill));
      const lexicalComparison = guardedCosineSimilarity({
        left: input.centroid,
        right: lexicalEmbedding,
        leftMetadata: providerMetadata,
        rightMetadata: providerMetadata
      });
      return {
        skill,
        similarity: lexicalComparison.comparable ? lexicalComparison.similarity : 0
      };
    })
    .sort((left, right) => right.similarity - left.similarity);
  const best = matches[0];
  if (!best) return { action: "create-umbrella-skill", similarity: 0 };
  if (best.similarity >= input.thresholds.duplicate) {
    return { action: "update-existing-skill", skillId: best.skill.id, similarity: best.similarity };
  }
  if (best.similarity >= input.thresholds.mergeCandidate) {
    return { action: "merge-into-umbrella", skillId: best.skill.id, similarity: best.similarity };
  }
  return { action: "create-umbrella-skill", similarity: best.similarity };
}

export function aggregateSkillForgeObservations(input: SkillForgeAggregationInput): SkillForgeAggregationResult {
  const provider = input.embeddingProvider ?? defaultSkillForgeEmbeddingProvider;
  const thresholds = resolveSkillForgeDedupThresholds(input.tuning);
  const minObservationCount = input.minObservationCount ?? SKILL_FORGE_CLUSTER_EVIDENCE_FLOOR.minObservationCount;
  const minSessionCount = input.minSessionCount ?? SKILL_FORGE_CLUSTER_EVIDENCE_FLOOR.minSessionCount;
  const similarityThreshold = input.similarityThreshold ?? thresholds.mergeCandidate;
  const maxObservationsPerGroup = input.maxObservationsPerGroup === undefined || !Number.isFinite(input.maxObservationsPerGroup)
    ? 2_000
    : Math.max(0, Math.floor(input.maxObservationsPerGroup));
  const now = input.now ?? new Date().toISOString();
  const scopedObservations = input.dataset.skillForgeObservations
    .filter((observation) => inScope(observation, input.workspaceId, input.projectId))
    .sort((left, right) => compareIsoInstants(left.createdAt, right.createdAt) || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
  const observationsByGroup = new Map<string, SkillForgeObservation[]>();
  for (const observation of scopedObservations) {
    const key = groupKey(observation);
    const group = observationsByGroup.get(key) ?? [];
    group.push(observation);
    observationsByGroup.set(key, group);
  }
  const observations = [...observationsByGroup.values()]
    .flatMap((group) => maxObservationsPerGroup === 0 ? [] : group.slice(-maxObservationsPerGroup))
    .sort((left, right) => compareIsoInstants(left.createdAt, right.createdAt) || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
  const groups = new Map<string, SkillForgeObservationBucket[]>();
  // Per-call memos. Telemetry summaries repeat heavily, every cluster's dedup pass embeds the same
  // skill texts, and the lexical provider hashes every token, so each distinct text is embedded
  // once and each distinct vector is prepared once.
  const embeddings = new Map<string, number[]>();
  const embedText = (value: string): number[] => {
    let vector = embeddings.get(value);
    if (vector === undefined) {
      vector = provider.embedText(value);
      embeddings.set(value, vector);
    }
    return vector;
  };
  const assignmentVectors = new Map<number[], AssignmentVector>();
  const assignmentVector = (vector: number[]): AssignmentVector => {
    let prepared = assignmentVectors.get(vector);
    if (prepared === undefined) {
      prepared = prepareAssignmentVector(vector);
      assignmentVectors.set(vector, prepared);
    }
    return prepared;
  };

  for (const observation of observations) {
    const key = groupKey(observation);
    const vector = observation.embedding ?? embedText(observation.summary);
    const prepared = assignmentVector(vector);
    const buckets = groups.get(key) ?? [];
    // First match wins, in bucket creation order: a shared fingerprint, else centroid similarity.
    const bucket = buckets.find((candidate) =>
      candidate.fingerprints.has(observation.workflowFingerprint) ||
      bucketCentroidSimilarity(prepared, candidate) >= similarityThreshold
    );
    if (bucket) {
      bucket.observations.push(observation);
      bucket.fingerprints.add(observation.workflowFingerprint);
      bucket.vectors.push(vector);
      addVectorToBucket(bucket, vector);
    } else {
      buckets.push({
        observations: [observation],
        fingerprints: new Set([observation.workflowFingerprint]),
        vectors: [vector],
        vectorSum: [...vector],
        vectorCount: vector.length ? 1 : 0,
        centroid: vector,
        // The centroid IS the vector, whose squared norm `prepareAssignmentVector` already summed.
        centroidSquaredNorm: prepared.squaredNorm,
        primaryWorkflowFingerprint: observation.workflowFingerprint
      });
    }
    groups.set(key, buckets);
  }

  // SKR-5: bench fixtures are excluded from the dedup corpus. They live in the same workspace as
  // real skills on the live hub, and a `bench-*` neighbour scoring above the duplicate threshold
  // would silently retarget a genuine cluster's recommendedSkillId at a synthetic row.
  const scopedSkills = excludeBenchSkills(
    input.dataset.skills.filter((skill) => inScope(skill, input.workspaceId, input.projectId) && skill.status !== "archived"),
    { includeBench: input.includeBench }
  );
  const clusters: SkillForgeCluster[] = [];
  let suppressedLowSignal = 0;

  for (const buckets of groups.values()) {
    for (const bucket of buckets) {
      const group = bucket.observations;
      // Session diversity is an eligibility signal, not an observation-count fallback.
      // Missing session ids carry unknown provenance and cannot be promoted into synthetic
      // distinct sessions by substituting observation ids.
      const sessionIds = new Set(
        group.flatMap((observation) => observation.sessionId ? [observation.sessionId] : [])
      );
      if (group.length < minObservationCount || sessionIds.size < minSessionCount) continue;
      if (group.every(isLowSignalObservation)) {
        suppressedLowSignal += group.length;
        continue;
      }

      const centroid = bucket.centroid ?? meanEmbedding(bucket.vectors);
      const recommended = recommendAction({ centroid, skills: scopedSkills, embeddingProvider: provider, embedText, thresholds });
      const signalKinds = Array.from(new Set(group.flatMap((observation) => observation.signalKinds)));
      const workflowFingerprints = Array.from(new Set(group.map((observation) => observation.workflowFingerprint))).sort();
      const workflowFingerprint = bucket.primaryWorkflowFingerprint;
      // N16: a cluster can now hold corrected AND uncorrected observations, so the single
      // `correction_hash` column is a REPRESENTATIVE, not a partition key. The lowest distinct hash
      // is used rather than "whichever row happened to sort first" so the column is stable under
      // re-aggregation, and it stays a real observation hash (joinable against
      // `skill_forge_observations.correction_hash`) rather than a digest of digests.
      const corrections = correctionsFacet(group);
      const correctionHash = corrections.hashes[0];
      const actorIds = Array.from(new Set(group.map((observation) => observation.actorId)));
      // P1.R6: a workflow learned by more than one actor is a cross-agent
      // transfer — flag it so the agent materializes the skill to the shared
      // `.agents/skills/<slug>` path every surface discovers, instead of the
      // dedup recommendation. recommendedSkillId is preserved so the agent
      // still knows whether an existing skill should be updated in place.
      const crossActor = actorIds.length > 1;
      const id = deterministicUuid([
        input.workspaceId,
        input.projectId ?? "global",
        workflowFingerprint,
        CORRECTION_INDEPENDENT_IDENTITY_COMPONENT
      ].join(":"));
      const existingCluster = input.dataset.skillForgeClusters.find((item) => item.id === id);
      const candidateSlug = candidateSlugForObservations(group);
      const recommendedAction = clusterRecommendedAction(candidateSlug, crossActor, recommended.action);
      // Both keys are recomputed on every pass; a stale copy carried from the persisted cluster (a
      // name refused since, or a refusal a usable summary has since cleared) must not survive.
      const carriedMetadata: Record<string, unknown> = { ...(existingCluster?.metadata ?? {}) };
      delete carriedMetadata.candidateSlug;
      delete carriedMetadata.noSkillReason;

      const cluster: SkillForgeCluster = {
        id,
        revision: existingCluster?.revision ?? 0,
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        scope: input.projectId ? "project" : "global",
        workflowFingerprint,
        correctionHash,
        observationIds: group.map((observation) => observation.id),
        observationCount: group.length,
        sessionCount: sessionIds.size,
        actorIds,
        signalKinds,
        centroidEmbedding: centroid,
        recommendedAction,
        recommendedSkillId: recommended.skillId,
        confidence: Number(Math.min(0.98, 0.5 + group.length * 0.08 + sessionIds.size * 0.06 + recommended.similarity * 0.2).toFixed(4)),
        createdAt: existingCluster?.createdAt ?? now,
        updatedAt: now,
        metadata: {
          ...carriedMetadata,
          noGenerativeModel: true,
          crossActor,
          ...(candidateSlug ? { candidateSlug } : {}),
          ...(recommendedAction === "record-no-skill" ? { noSkillReason: SKILL_FORGE_UNNAMED_CLUSTER_REASON } : {}),
          similarity: Number(recommended.similarity.toFixed(4)),
          threshold: thresholds,
          aggregationSimilarityThreshold: similarityThreshold,
          workflowFingerprints,
          // Additive N16 facet: the correction evidence that used to be expressed by FORKING the
          // cluster. Kept as metadata so no column, CHECK constraint, or cluster id has to move.
          corrections
        }
      };
      clusters.push(stampSkillForgeAggregateProvenance(cluster, group));
    }
  }

  return withSuppressedLowSignal(clusters, suppressedLowSignal);
}

export interface CrossActorClusterArtifact {
  clusterId: UUID;
  /** Shared discovered path (`.agents/skills/<slug>`) every connected surface loads from. */
  sharedPath: string;
  /** Every actor that independently produced this workflow — the cross-agent provenance. */
  actorIds: UUID[];
  crossActor: true;
  /** Discoverable slug derived from observed workflow text; the agent authors the real body. */
  candidateName: string;
}

/**
 * P1.R6 — surface the shared install location for a cross-agent cluster.
 *
 * Pure value-object: no filesystem write, no model call, no body authoring. The
 * hub only computes WHERE a multi-actor skill should live so every surface can
 * discover it; the connected agent still authors the body and installs it
 * through the P1.R1 path. Throws on a single-actor cluster — materialization is
 * only meaningful when a workflow was learned by more than one actor.
 */
export function materializeCrossActorCluster(cluster: SkillForgeCluster): CrossActorClusterArtifact {
  if (cluster.actorIds.length <= 1) {
    throw new Error(
      `materializeCrossActorCluster requires a multi-actor cluster; cluster ${cluster.id} has ${cluster.actorIds.length} actor(s).`
    );
  }
  const metadataSlug = typeof cluster.metadata?.candidateSlug === "string" ? cluster.metadata.candidateSlug : undefined;
  const candidateName = metadataSlug ? compactSkillSlug(metadataSlug) : compactSkillSlug(`workflow ${cluster.workflowFingerprint.slice(0, 12)}`);
  return {
    clusterId: cluster.id,
    sharedPath: `.agents/skills/${candidateName}`,
    actorIds: cluster.actorIds,
    crossActor: true,
    candidateName
  };
}

// skills.continuous-learning.v1 D5 — cross-actor actuation. `materializeCrossActorCluster`
// computes WHERE a multi-actor skill should live but, until now, its value object was thrown
// away in the durable/scheduled paths: nothing receipted the "N actors converged; create ONE
// shared skill" recommendation, so it only lived as an ephemeral context-frame coach nudge.
// This turns the computed artifact into a DURABLE, auditable recommendation receipt (verdict:null,
// no skill body minted) that both the CLI aggregate path and the scheduled gardener pass emit.
export const CROSS_ACTOR_RECOMMENDATION_TOOL_NAME = "hub_skill_forge_cross_actor_recommendation";

export interface CrossActorRecommendationStore {
  snapshot(): HubDataset;
  appendSkillForgeCluster(cluster: SkillForgeCluster): SkillForgeCluster;
  appendReceipt(receipt: ToolCallReceipt): ToolCallReceipt;
}

export interface CrossActorRecommendationRecord {
  clusterId: UUID;
  receiptId: UUID;
  recommendedSkillId?: UUID;
  artifact: CrossActorClusterArtifact;
}

function crossActorRecommendationAlreadyEmitted(dataset: HubDataset, cluster: SkillForgeCluster): boolean {
  const receiptId = cluster.metadata?.crossActorRecommendationReceiptId;
  if (typeof receiptId === "string" && receiptId.trim().length > 0) return true;
  // Clusters that emitted before the marker existed carry no metadata; a visible receipt still counts.
  return (dataset.receipts ?? []).some((receipt) =>
    receipt.toolName === CROSS_ACTOR_RECOMMENDATION_TOOL_NAME &&
    (receipt.metadata?.clusterId === cluster.id || receipt.idempotencyKey === `${CROSS_ACTOR_RECOMMENDATION_TOOL_NAME}:${cluster.id}`)
  );
}

/**
 * Emit a durable, idempotent cross-actor shared-skill recommendation receipt for every in-scope
 * `create-cross-actor-skill` cluster that has not been receipted yet. The receipt records the
 * cross-agent provenance + the shared discovered path (from `materializeCrossActorCluster`) so an
 * operator/agent sees, once and auditably, that a single shared skill should be authored — the hub
 * never authors the body (`verdict:null`, `hubGeneratesSkillBody:false`). Idempotent per cluster
 * so repeated aggregation passes never duplicate the recommendation.
 *
 * A cluster is skipped unless its `candidateSlug`, the name the shared path is built from, exists
 * and passes `isNoiseSkillCandidateName`: a persisted cluster keeps the name it was last aggregated
 * under, and before FORGE-NOISE-0925 that could be a hook summary (`stop`), re-receipted on every
 * pass. A nameless cluster would get the `workflow <fingerprint>` fallback, which the name heuristic
 * cannot reliably refuse, so it is refused by construction instead (review F3).
 */
export function emitCrossActorClusterRecommendationsOnStore(
  store: CrossActorRecommendationStore,
  input: { workspaceId: UUID; projectId?: UUID; actorId: UUID; now?: string }
): CrossActorRecommendationRecord[] {
  const dataset = store.snapshot();
  const now = input.now ?? new Date().toISOString();
  const clusters = (dataset.skillForgeClusters ?? [])
    .filter((cluster) => inScope(cluster, input.workspaceId, input.projectId))
    .filter((cluster) => cluster.recommendedAction === "create-cross-actor-skill" && cluster.actorIds.length > 1)
    .filter((cluster) => {
      const slug = cluster.metadata?.candidateSlug;
      return typeof slug === "string" && slug.trim().length > 0 && !isNoiseSkillCandidateName(slug);
    })
    .filter((cluster) => !crossActorRecommendationAlreadyEmitted(dataset, cluster))
    .sort((left, right) => left.id.localeCompare(right.id));
  const emitted: CrossActorRecommendationRecord[] = [];
  for (const cluster of clusters) {
    const artifact = materializeCrossActorCluster(cluster);
    const receipt = store.appendReceipt(createReceipt({
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId,
      toolName: CROSS_ACTOR_RECOMMENDATION_TOOL_NAME,
      riskLevel: "read",
      status: "executed",
      completedAt: now,
      idempotencyKey: `${CROSS_ACTOR_RECOMMENDATION_TOOL_NAME}:${cluster.id}`,
      input: {
        clusterId: cluster.id,
        actorCount: cluster.actorIds.length,
        recommendedSkillId: cluster.recommendedSkillId,
        observationCount: cluster.observationCount,
        sessionCount: cluster.sessionCount
      },
      outputHash: sha256({ clusterId: cluster.id, sharedPath: artifact.sharedPath, candidateName: artifact.candidateName }),
      metadata: {
        verdict: null,
        recommendedAction: "create-cross-actor-skill",
        modelAuthority: "hub-records-state-only",
        hubGeneratesSkillBody: false,
        clusterId: cluster.id,
        sharedPath: artifact.sharedPath,
        candidateName: artifact.candidateName,
        // The receipt names how many actors converged, not which: the cluster row stays the record
        // of membership and is projected per reader (SEC-ISO-2c).
        actorCount: cluster.actorIds.length,
        recommendedSkillId: cluster.recommendedSkillId
      }
    }));
    store.appendSkillForgeCluster({
      ...cluster,
      updatedAt: now,
      metadata: {
        ...(cluster.metadata ?? {}),
        crossActorRecommendationReceiptId: receipt.id
      }
    });
    emitted.push({ clusterId: cluster.id, receiptId: receipt.id, recommendedSkillId: cluster.recommendedSkillId, artifact });
  }
  return emitted;
}
