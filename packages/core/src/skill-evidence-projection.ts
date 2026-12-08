import { sha256 } from "./receipt.js";
import { resolveResourceViewer } from "./sharing.js";
import type { CrossActorClusterArtifact } from "./skill-forge-aggregation.js";
import type {
  HubDataset,
  SeatRole,
  SkillForgeCluster,
  SkillImprovementRecommendation,
  UUID
} from "./types.js";

export interface SkillEvidenceProjectionViewer {
  role?: SeatRole;
  /** Every agent identity owned by the viewing seat, not only the current surface actor. */
  actorIds?: readonly UUID[];
}

const UUID_PATTERN = /[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/gi;
const SENSITIVE_EVIDENCE_KEY = /(?:actor|observation|evidence|receipt).*(?:id|ids|hash)|(?:fingerprint|correctionHash)$/i;

function opaqueRef(scope: { workspaceId: UUID; projectId?: UUID }, kind: string, value: string): string {
  return `opaque:${kind}:${sha256({ workspaceId: scope.workspaceId, projectId: scope.projectId, kind, value }).slice(0, 24)}`;
}

function scrubEvidenceText(
  value: string,
  scope: { workspaceId: UUID; projectId?: UUID },
  protectedValues: readonly string[],
  visibleValues: readonly string[] = []
): string {
  const visibleSet = new Set(visibleValues);
  let output = value.replace(UUID_PATTERN, (match) => visibleSet.has(match) ? match : opaqueRef(scope, "identifier", match));
  for (const raw of protectedValues.filter((raw) => raw && !visibleSet.has(raw)).sort((left, right) => right.length - left.length)) {
    output = output.replaceAll(raw, opaqueRef(scope, "identifier", raw));
  }
  return output;
}

function scrubEvidenceValue(
  value: unknown,
  scope: { workspaceId: UUID; projectId?: UUID },
  protectedValues: readonly string[],
  key?: string
): unknown {
  if (typeof value === "string") {
    if (key && SENSITIVE_EVIDENCE_KEY.test(key)) return opaqueRef(scope, key, value);
    return scrubEvidenceText(value, scope, protectedValues);
  }
  if (Array.isArray(value)) {
    return value.map((item) => scrubEvidenceValue(item, scope, protectedValues, key));
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([entryKey, entryValue]) => [
        entryKey,
        scrubEvidenceValue(entryValue, scope, protectedValues, entryKey)
      ])
    );
  }
  return value;
}

export function viewerIsAlignedWithSkillForgeCluster(
  cluster: SkillForgeCluster,
  viewer: SkillEvidenceProjectionViewer
): boolean {
  if (viewer.role === "owner") return true;
  const viewerActors = new Set(viewer.actorIds ?? []);
  return cluster.actorIds.some((actorId) => viewerActors.has(actorId));
}

/**
 * Cross-seat cluster projection. Owners and a seat represented in the cluster receive the
 * original object unchanged; every other viewer receives stable project-scoped opaque refs.
 */
export function projectSkillForgeClusterForViewer(
  cluster: SkillForgeCluster,
  viewer: SkillEvidenceProjectionViewer
): SkillForgeCluster {
  if (viewerIsAlignedWithSkillForgeCluster(cluster, viewer)) return cluster;
  const scope = { workspaceId: cluster.workspaceId, projectId: cluster.projectId };
  const protectedValues = [
    ...cluster.actorIds,
    ...cluster.observationIds,
    cluster.workflowFingerprint,
    cluster.correctionHash ?? ""
  ];
  return {
    ...cluster,
    workflowFingerprint: opaqueRef(scope, "workflowFingerprint", cluster.workflowFingerprint),
    correctionHash: cluster.correctionHash
      ? opaqueRef(scope, "correctionHash", cluster.correctionHash)
      : undefined,
    observationIds: cluster.observationIds.map((id) => opaqueRef(scope, "observationId", id)),
    actorIds: cluster.actorIds.map((id) => opaqueRef(scope, "actorId", id)),
    centroidEmbedding: undefined,
    metadata: cluster.metadata
      ? scrubEvidenceValue(cluster.metadata, scope, protectedValues) as Record<string, unknown>
      : undefined
  };
}

function improvementIsAligned(
  improvement: SkillImprovementRecommendation,
  viewer: SkillEvidenceProjectionViewer,
  cluster?: SkillForgeCluster
): boolean {
  if (viewer.role === "owner") return true;
  if (cluster && viewerIsAlignedWithSkillForgeCluster(cluster, viewer)) return true;
  // ISO-2b: only a verified repair aligns its resolver. Resolving needs the resolver's own recorded
  // contribution to the skill and proof that the opening signals stopped firing; dismissing needs
  // neither, so a dismissal must never be the way a seat outside a cluster reads its evidence.
  return improvement.status === "resolved" &&
    Boolean(improvement.resolvedBy && (viewer.actorIds ?? []).includes(improvement.resolvedBy));
}

/** Project-safe improvement view: raw source payloads and actor/receipt identifiers never cross seats. */
export function projectSkillImprovementForViewer<T extends SkillImprovementRecommendation>(
  improvement: T,
  viewer: SkillEvidenceProjectionViewer,
  cluster?: SkillForgeCluster
): T {
  if (improvementIsAligned(improvement, viewer, cluster)) return improvement;
  // The viewing seat's own identity is not evidence about anyone else (a dismisser sees its name).
  const ownResolver = Boolean(improvement.resolvedBy && (viewer.actorIds ?? []).includes(improvement.resolvedBy));
  const scope = { workspaceId: improvement.workspaceId, projectId: improvement.projectId };
  const protectedValues = [
    improvement.resolvedBy ?? "",
    improvement.decisionReceiptId ?? "",
    ...(cluster?.actorIds ?? []),
    ...(cluster?.observationIds ?? [])
  ];
  return {
    ...improvement,
    sources: improvement.sources.map((source) => ({
      ...source,
      detail: scrubEvidenceText(source.detail, scope, protectedValues),
      evidence: source.evidence ? opaqueRef(scope, "evidence", source.evidence) : undefined,
      verification: source.verification
        ? {
            ...source.verification,
            detail: scrubEvidenceText(source.verification.detail, scope, protectedValues),
            remainingSources: source.verification.remainingSources?.map((remaining) => ({
              ...remaining,
              detail: scrubEvidenceText(remaining.detail, scope, protectedValues),
              evidence: remaining.evidence ? opaqueRef(scope, "evidence", remaining.evidence) : undefined
            }))
          }
        : undefined
    })),
    verdict: improvement.verdict
      ? {
          ...improvement.verdict,
          reason: scrubEvidenceText(improvement.verdict.reason, scope, protectedValues)
        }
      : null,
    decisionReceiptId: improvement.decisionReceiptId
      ? opaqueRef(scope, "receiptId", improvement.decisionReceiptId)
      : undefined,
    resolvedBy: improvement.resolvedBy
      ? ownResolver ? improvement.resolvedBy : opaqueRef(scope, "actorId", improvement.resolvedBy)
      : undefined,
    dismissReason: improvement.dismissReason
      ? scrubEvidenceText(improvement.dismissReason, scope, protectedValues, ownResolver ? [improvement.resolvedBy!] : [])
      : undefined
  } as T;
}

/**
 * The SEC-05A viewer for an acting agent, derived exactly as context frames derive it
 * (`buildContextBundle`): the actor's seat role, plus every agent identity that seat owns in the
 * workspace. An unknown or absent actor resolves to no role and no identities, so every row
 * projects (fail closed).
 */
export function resolveSkillEvidenceViewer(
  dataset: HubDataset,
  input: { workspaceId: UUID; projectId?: UUID; actorId?: UUID }
): SkillEvidenceProjectionViewer {
  const viewer = resolveResourceViewer(dataset, input.workspaceId, input.actorId, { projectId: input.projectId });
  return {
    role: viewer.role,
    actorIds: viewer.ownerId
      ? dataset.actors
          .filter((candidate) => candidate.workspaceId === input.workspaceId && candidate.ownerId === viewer.ownerId)
          .map((candidate) => candidate.id)
      : []
  };
}

/**
 * The viewer a shared, persisted index must assume. Retrieval records feed embedding rows that
 * every reader of the project matches against, so they carry the project-safe projection for
 * everyone, owner included (ISO-2).
 */
export const PROJECT_SAFE_SKILL_EVIDENCE_VIEWER: SkillEvidenceProjectionViewer = Object.freeze({ actorIds: Object.freeze([]) });

/** SEC-05A over a list read: each improvement is projected together with its own cluster. */
export function projectSkillImprovementsForViewer<T extends SkillImprovementRecommendation>(
  dataset: Pick<HubDataset, "skillForgeClusters">,
  improvements: readonly T[],
  viewer: SkillEvidenceProjectionViewer
): T[] {
  const clusterById = new Map((dataset.skillForgeClusters ?? []).map((cluster) => [cluster.id, cluster]));
  return improvements.map((improvement) =>
    projectSkillImprovementForViewer(
      improvement,
      viewer,
      improvement.clusterId ? clusterById.get(improvement.clusterId) : undefined
    )
  );
}

/**
 * A cross-actor artifact names every actor that converged on a workflow: cluster evidence. A seat
 * with an agent among them, and the owner, read it as is; any other seat gets opaque refs. The
 * shared path and candidate name stay, since they are where the one shared skill is installed.
 */
export function projectCrossActorArtifactForViewer<T extends CrossActorClusterArtifact>(
  artifact: T,
  viewer: SkillEvidenceProjectionViewer,
  scope: { workspaceId: UUID; projectId?: UUID }
): T {
  if (viewer.role === "owner") return artifact;
  const viewerActors = new Set(viewer.actorIds ?? []);
  if (artifact.actorIds.some((actorId) => viewerActors.has(actorId))) return artifact;
  return { ...artifact, actorIds: artifact.actorIds.map((actorId) => opaqueRef(scope, "actorId", actorId)) };
}

/** The evidence-bearing sections a Skill Forge aggregation or gardener pass reports. */
export interface SkillEvidenceReport {
  clusters?: readonly SkillForgeCluster[];
  recommendations?: readonly SkillImprovementRecommendation[];
  forgeClusterInboxUpserts?: readonly SkillImprovementRecommendation[];
  crossActorArtifacts?: readonly CrossActorClusterArtifact[];
  crossActorRecommendations?: ReadonlyArray<{ artifact: CrossActorClusterArtifact }>;
}

/**
 * The top-level report fields a seat other than the owner reads exactly as reported: counts,
 * modes, configuration, and the records a pass writes about its own run. This is every field the
 * three reports in the tree carry today besides the five evidence sections of
 * {@link SkillEvidenceReport}, which are projected: the two aggregation reports (`hub.run_skill_forge_aggregation`,
 * `hub skill-forge-aggregate`) and the gardener pass (`runGardenerPassOnStore`).
 *
 * It is a list on purpose. A field that is not named here, and is not one of the five sections,
 * is left out of a non-owner's view, so a new field that carries rows is withheld until someone
 * decides how it is read. `skill-evidence-projection.test.ts` runs the real reports through the
 * projection and fails when one of them gains a field this list does not know.
 */
export const SKILL_EVIDENCE_REPORT_PASS_THROUGH_FIELDS = [
  // Aggregation reports.
  "persisted",
  "policy",
  // Gardener pass.
  "mode",
  "config",
  "candidateRecommendationCount",
  "clearedRecommendationIds",
  "prunedSourceCount",
  "reactivatedRecommendationCount",
  "confirmedDeferredOutcomeCount",
  "reopenedDeferredOutcomeCount",
  "awaitingOutcomeEvidenceCount",
  "awaitingOutcomeEvidence",
  "reopenedDismissedCount",
  "reopenedResolvedCount",
  "autonomyMode",
  "promotedCandidateCount",
  "promotions",
  "archivedCandidateCount",
  "hygieneArchives",
  "crossActorRecommendationCount",
  "forgeClusterInboxUpsertCount",
  "autoDismissedForgeImprovementCount",
  "capped",
  "receipt",
  "delegation"
] as const;

const PASS_THROUGH_REPORT_FIELDS: ReadonlySet<string> = new Set(SKILL_EVIDENCE_REPORT_PASS_THROUGH_FIELDS);
const EVIDENCE_REPORT_SECTIONS: ReadonlySet<string> = new Set([
  "clusters",
  "recommendations",
  "forgeClusterInboxUpserts",
  "crossActorArtifacts",
  "crossActorRecommendations"
] satisfies Array<keyof SkillEvidenceReport>);

function withHiddenCount<T>(source: readonly unknown[], projected: T[]): T[] {
  // The aggregator carries its low-signal count as a hidden array property; keep it on the copy.
  const hidden = Object.getOwnPropertyDescriptor(source, "suppressedLowSignal");
  if (hidden) Object.defineProperty(projected, "suppressedLowSignal", hidden);
  return projected;
}

/**
 * ISO-2b: SEC-05A over what a Skill Forge aggregation or gardener pass returns to the acting seat.
 * Each inbox row is judged with its own cluster, looked up in the report first, then extra unsaved
 * clusters, then the store; a row whose cluster none of them holds projects
 * for every non-owner (fail closed). Of the report's other top-level fields a non-owner reads only
 * the ones named in {@link SKILL_EVIDENCE_REPORT_PASS_THROUGH_FIELDS}, unchanged and in the
 * report's own order; a field this module does not know is left out. The owner reads the report
 * itself. Nothing here touches what persists.
 */
export function projectSkillEvidenceReportForViewer<T extends SkillEvidenceReport>(
  dataset: Pick<HubDataset, "skillForgeClusters">,
  report: T,
  viewer: SkillEvidenceProjectionViewer,
  scope: { workspaceId: UUID; projectId?: UUID },
  extraClusters: readonly SkillForgeCluster[] = []
): T {
  if (viewer.role === "owner") return report;
  const clusterById = new Map(
    [...(dataset.skillForgeClusters ?? []), ...extraClusters, ...(report.clusters ?? [])].map((cluster) => [cluster.id, cluster])
  );
  const improvements = <R extends SkillImprovementRecommendation>(rows: readonly R[]) =>
    rows.map((row) => projectSkillImprovementForViewer(row, viewer, row.clusterId ? clusterById.get(row.clusterId) : undefined));
  const artifact = <A extends CrossActorClusterArtifact>(value: A) => {
    const cluster = clusterById.get(value.clusterId);
    return projectCrossActorArtifactForViewer(
      value,
      viewer,
      cluster ? { workspaceId: cluster.workspaceId, projectId: cluster.projectId } : scope
    );
  };
  // Built key by key in the report's own order, never by spreading it: the five evidence sections
  // are projected, a listed field is copied, anything else is not part of this view.
  const projected: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(report as Record<string, unknown>)) {
    if (key === "clusters" && report.clusters) {
      projected.clusters = withHiddenCount(report.clusters, report.clusters.map((cluster) => projectSkillForgeClusterForViewer(cluster, viewer)));
    } else if (key === "recommendations" && report.recommendations) {
      projected.recommendations = improvements(report.recommendations);
    } else if (key === "forgeClusterInboxUpserts" && report.forgeClusterInboxUpserts) {
      projected.forgeClusterInboxUpserts = improvements(report.forgeClusterInboxUpserts);
    } else if (key === "crossActorArtifacts" && report.crossActorArtifacts) {
      projected.crossActorArtifacts = report.crossActorArtifacts.map(artifact);
    } else if (key === "crossActorRecommendations" && report.crossActorRecommendations) {
      projected.crossActorRecommendations = report.crossActorRecommendations.map((recommendation) => ({
        ...recommendation,
        artifact: artifact(recommendation.artifact)
      }));
    } else if (PASS_THROUGH_REPORT_FIELDS.has(key) || EVIDENCE_REPORT_SECTIONS.has(key)) {
      // A listed field, or a section key holding `undefined`/`null`: copied as it is.
      projected[key] = value;
    }
  }
  return projected as T;
}
