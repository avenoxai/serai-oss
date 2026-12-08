import {
  aggregateSkillForgeObservations,
  applySkillForgeFeedback,
  advanceRecommendationRevisionCas,
  assertDeclaredNoSkillReason,
  assertSkillCloseoutUnavailableClaim,
  emitCrossActorClusterRecommendationsOnStore,
  evaluateSkillForge,
  hydrationErrorPayload,
  isSkillLoadableByActor,
  isoInstantToEpochNanos,
  planSkillCuration,
  prepareSkillForgeEmbeddings,
  projectSkillEvidenceReportForViewer,
  resolveSkillEvidenceViewer,
  resolveSkillForgeTuning,
  retryTransientHydration,
  readSessionCloseoutSignalsOnStore,
  skillForgeDecisionQueryText,
  renderSkillLessonBrief,
  skillForgeFeedbackVerdictForDismissalReason,
  type HubDataset,
  type HubStore,
  type SkillForgeCluster,
  type SkillForgeEvaluation,
  type UUID
} from "@serai/core";
import { compactSkillForgeAggregatePayload, compactSkillForgeEvaluation } from "../../dispatch/helpers.js";
import { assertSurface, assertSkillForgeFeedbackVerdict, assertSkillSignalKind } from "../../cli-validators.js";
import {
  type SkillsCommandContext,
  type HydrationDegradeReadableStore,
  type TargetedSkillReadStore,
  skillsForForgeDedup,
  expectedRevisionFlag,
  revisionGate
} from "./context.js";

/**
 * Skill Forge verbs: the session closeout evaluation, nightly aggregation, feedback,
 * recommendation dismissal, and the curation plan. Each verb is the former
 * `handleSkillsCommand` case body, moved verbatim behind the {@link SkillsCommandContext} the
 * dispatcher (`../skills.ts`) builds once per call.
 */

// The closeout evaluates receipts + recent observations + skill candidates; a transiently
// degraded facet in this set silently emptied the closeout's evidence (2a0026cc). Ordinary
// evaluation deliberately rescues only the bounded observation window. Full history belongs to
// explicit aggregation/gardener work and must never be pulled into this retry path.
const SKILL_FORGE_CLOSEOUT_FACETS = ["skills", "skillForgeObservationWindow", "skillUsage"] as const;

function skillForgeCloseoutDegradedFacets(runtimeStore: HubStore): string[] {
  const degraded = (runtimeStore as HydrationDegradeReadableStore).lastHydrationDegrade;
  return SKILL_FORGE_CLOSEOUT_FACETS.filter((facet) => degraded?.facets?.includes(facet));
}

export interface SkillForgeClusterSummary {
  id: UUID;
  revision: number;
  scope: "workspace" | "project" | "session" | "global";
  recommendedAction: SkillForgeCluster["recommendedAction"];
  observationCount: number;
  sessionCount: number;
  actorCount: number;
  signalKinds: SkillForgeCluster["signalKinds"];
  confidence: number;
  createdAt: string;
  updatedAt: string;
}

export interface SkillForgeClusterReadout {
  total: number;
  returned: number;
  truncated: boolean;
  items: SkillForgeClusterSummary[];
}

export const SKILL_FORGE_CLUSTER_READOUT_LIMIT = 20;

/**
 * Safe operator read model for the same workspace/project cluster scope used by Stop aggregation.
 * Deliberately omits actor ids, observation ids, embeddings, fingerprints, and metadata evidence.
 */
export function scopedSkillForgeClusterReadout(
  dataset: HubDataset,
  input: { workspaceId: UUID; projectId?: UUID }
): SkillForgeClusterReadout {
  const scoped = dataset.skillForgeClusters
    .filter((cluster) =>
      cluster.workspaceId === input.workspaceId &&
      (cluster.scope === "global" || Boolean(input.projectId && cluster.projectId === input.projectId))
    )
    .sort((left, right) => {
      const leftTime = isoInstantToEpochNanos(left.updatedAt);
      const rightTime = isoInstantToEpochNanos(right.updatedAt);
      // Unknown instants sort last; keep their original timestamp visible in the readout.
      if ((leftTime === null) !== (rightTime === null)) return leftTime === null ? 1 : -1;
      if (leftTime !== null && rightTime !== null && leftTime !== rightTime) return leftTime > rightTime ? -1 : 1;
      return left.id.localeCompare(right.id);
    });
  const items = scoped
    .slice(0, SKILL_FORGE_CLUSTER_READOUT_LIMIT)
    .map((cluster) => ({
      id: cluster.id,
      revision: cluster.revision ?? 0,
      scope: cluster.scope,
      recommendedAction: cluster.recommendedAction,
      observationCount: cluster.observationCount,
      sessionCount: cluster.sessionCount,
      actorCount: cluster.actorIds.length,
      signalKinds: [...cluster.signalKinds],
      confidence: cluster.confidence,
      createdAt: cluster.createdAt,
      updatedAt: cluster.updatedAt
    }));
  return {
    total: scoped.length,
    returned: items.length,
    truncated: scoped.length > items.length,
    items
  };
}

/**
 * autoskill-0912 §13 N23 — the lesson brief, rendered on the verb that asks the agent to write a
 * skill. The hub has always told the agent WHICH verb to call and never what a skill IS; this is
 * the checked-in content contract, the four-rung ladder in its Hermes order, and the prefilled save
 * for the target the decision already chose. Human rendering only — the JSON payload is untouched.
 */
function skillForgeBriefLines(evaluation: SkillForgeEvaluation): string[] {
  if (evaluation.decision.action === "record-no-skill") return [];
  const targetSkillName = evaluation.decision.targetSkillName ?? evaluation.decision.candidateName;
  return renderSkillLessonBrief({
    ...(targetSkillName ? { targetSkillName } : {}),
    action: evaluation.decision.action
  });
}

function skillForgeHumanLines(evaluation: SkillForgeEvaluation, readout: SkillForgeClusterReadout): string[] {
  const lines = [
    `Skill Forge: action=${evaluation.decision.action} confidence=${evaluation.decision.confidence.toFixed(2)} receipt=${evaluation.receipt.id}.`
  ];
  if (readout.total === 0) {
    return [...lines, "Forge clusters: none in the current scope.", ...skillForgeBriefLines(evaluation)];
  }
  lines.push(`Forge clusters: ${readout.total} scoped; showing ${readout.returned} newest.`);
  for (const cluster of readout.items) {
    lines.push(
      `- ${cluster.id} action=${cluster.recommendedAction} observations=${cluster.observationCount} sessions=${cluster.sessionCount} actors=${cluster.actorCount} confidence=${cluster.confidence.toFixed(2)} updated=${cluster.updatedAt}`
    );
  }
  if (readout.truncated) lines.push(`- … ${readout.total - readout.returned} additional clusters not rendered.`);
  return [...lines, ...skillForgeBriefLines(evaluation)];
}

function skillForgeResponseWithClusters(
  evaluation: SkillForgeEvaluation,
  compact: boolean,
  readout: SkillForgeClusterReadout
): Record<string, unknown> & { clusters: SkillForgeClusterSummary[]; clusterCount: number; clustersReturned: number; clustersTruncated: boolean; humanLines: string[] } {
  const response = {
    ...(compact ? compactSkillForgeEvaluation(evaluation) : evaluation),
    clusterCount: readout.total,
    clustersReturned: readout.returned,
    clustersTruncated: readout.truncated,
    clusters: readout.items
  } as Record<string, unknown> & { clusters: SkillForgeClusterSummary[]; clusterCount: number; clustersReturned: number; clustersTruncated: boolean };
  // Human rendering consumes this property, while JSON remains the stable structured payload above.
  Object.defineProperty(response, "humanLines", {
    enumerable: false,
    value: skillForgeHumanLines(evaluation, readout)
  });
  return response as typeof response & { humanLines: string[] };
}

export async function runSkillForge(ctx: SkillsCommandContext): Promise<unknown> {
  const { flags, runtimeStore, workspaceId, projectId, actorId, persistSkillForgeEvaluation, cachePreparedSkillEmbeddings } = ctx;
  const targetedStore = runtimeStore as HubStore & TargetedSkillReadStore;
  const sessionId = flags.session ? String(flags.session) : undefined;
  // SKR-19: the same floor `hub hook-stop` applies. Both verbs run the one core
  // `declaredNoSkillReason` path, so accepting "n/a" here while rejecting it there would let
  // the standalone verb write exactly the rows the floor exists to keep out of the ledger.
  // Only the CALLER's value is floored — `satisfiedNoSkillReason` below is hub-authored.
  const requestedNoSkillReason = flags.noSkillReason
    ? assertDeclaredNoSkillReason(String(flags.noSkillReason))
    : undefined;
  // SKR-19 review finding 3: `--skillCloseoutUnavailable` is a GLOBAL oclif flag, so it
  // parsed here and was then dropped on the floor. That made the floor's own remediation a
  // trap — an agent told to "use --skillCloseoutUnavailable <code>" ran it on this verb, got
  // rc=0, and had the evaluator's derived sentence recorded as a no-skill verdict: exactly
  // the forge_action_events row the unavailable closeout exists to keep out of the ledger.
  // Same claim check as `hook-stop`: `--session` is a caller assertion, so `no_session_scope`
  // beside one is a contradiction. This verb has no ambient-carrier fallback to exempt —
  // `sessionId` above reads only the explicit flag — so the source is always `flag`.
  const requestedCloseoutUnavailable = flags.skillCloseoutUnavailable
    ? assertSkillCloseoutUnavailableClaim({
        code: String(flags.skillCloseoutUnavailable),
        sessionId,
        sessionIdSource: "flag"
      })
    : undefined;
  // A caller who already declared the closeout (either shape) needs no store evidence to
  // decide it, so neither the satisfied-marker read nor the hydration guard below applies.
  const callerDeclaredCloseout = Boolean(requestedNoSkillReason || requestedCloseoutUnavailable);
  const closeoutSignals = !callerDeclaredCloseout && sessionId
    ? await readSessionCloseoutSignalsOnStore(runtimeStore, { workspaceId, sessionId })
    : undefined;
  const satisfiedNoSkillReason = closeoutSignals?.authoritative && closeoutSignals.satisfiedMarkerPresent
    ? "Session closeout was already satisfied by a prior Stop or PreCompact event."
    : undefined;
  const forcedNoSkillReason = requestedNoSkillReason ?? satisfiedNoSkillReason;
  const closeoutDegradedFacets = forcedNoSkillReason || requestedCloseoutUnavailable
    ? []
    : skillForgeCloseoutDegradedFacets(runtimeStore);
  if (closeoutDegradedFacets.length > 0) {
    if (!targetedStore.refresh) {
      return {
        error: {
          code: "skill_forge_hydration_failed",
          facet: closeoutDegradedFacets[0],
          message: `Skill Forge cannot evaluate honestly because the ${closeoutDegradedFacets.join(", ")} facet(s) are degraded.`,
          retry: "Retry hub skill-forge after store hydration recovers."
        }
      };
    }
    try {
      // Re-hydrate exactly the degraded closeout facets, REQUIRED this time so a repeat
      // transient throws (and the bounded backoff retries) instead of silently degrading
      // the closeout again. Real backoff — the earlier zero-backoff single retry re-hit
      // the same saturated pool instantly and lost (2a0026cc).
      await retryTransientHydration(
        () => targetedStore.refresh!({ workspaceId, projectId }, {
          sections: [...SKILL_FORGE_CLOSEOUT_FACETS],
          degradeOnError: false,
          requiredSections: closeoutDegradedFacets
        }),
        { retries: 2, baseMs: 500, jitterMs: 500 }
      );
    } catch (error) {
      const hydration = hydrationErrorPayload(error) ?? {};
      return {
        error: {
          ...hydration,
          code: "skill_forge_hydration_failed",
          message: `store temporarily unavailable (hydration timeout): ${error instanceof Error ? error.message : String(error)}`,
          codeDetail: hydration.code,
          retryable: true,
          retry: "Retry hub skill-forge after the named facet/table recovers."
        }
      };
    }
  }
  const snapshot = runtimeStore.snapshot();
  const explicitNoSkillReason = forcedNoSkillReason;
  const evaluationInput = {
    dataset: snapshot,
    workspaceId,
    projectId,
    actorId,
    surface: assertSurface(String(flags.surface)),
    sessionId,
    task: flags.task ? String(flags.task) : undefined,
    loadedSkillNames: flags.loadedSkill ? String(flags.loadedSkill).split(",").map((item) => item.trim()).filter(Boolean) : undefined,
    // An explicit zero overrides receipt-derived volume, just like any other count.
    toolCallCount: flags.toolCount !== undefined ? Number(flags.toolCount) : undefined,
    sourceReceiptIds: flags.sourceReceipt ? String(flags.sourceReceipt).split(",").map((item) => item.trim()).filter(Boolean) : undefined,
    observations: flags.observation ? String(flags.observation).split(",").map((item) => item.trim()).filter(Boolean) : undefined,
    workflowSummary: flags.subject ? String(flags.subject) : undefined,
    correction: flags.reason ? String(flags.reason) : undefined,
    errorRecovery: flags.errorRecovery ? String(flags.errorRecovery) : undefined,
    integrationPattern: flags.integrationPattern ? String(flags.integrationPattern) : undefined,
    repoConvention: flags.repoConvention ? String(flags.repoConvention) : undefined,
    explicitHumanRequest: Boolean(flags.forceSkill)
  };
  // One implementation of "explicit no-skill closeout", in core, for both entry points:
  // `hub skill-forge --noSkillReason X` and `hub hook-stop --noSkillReason X` now run the
  // same `declaredNoSkillReason` path. The CLI-side rewrite this replaced ran AFTER the
  // receipt was minted (so `outputHash` did not cover it) and bumped confidence to
  // max(confidence, 0.95), which made the two verbs report different confidence for the same
  // declaration.
  // An unavailable closeout outranks a declared reason (resolveSkillCloseoutUnavailable), and
  // it short-circuits the embedding round-trip for the same reason a declared reason does:
  // the decision is the caller's, so there is nothing to dedup against.
  const evaluation = explicitNoSkillReason || requestedCloseoutUnavailable
    ? evaluateSkillForge({
        ...evaluationInput,
        ...(explicitNoSkillReason ? { declaredNoSkillReason: explicitNoSkillReason } : {}),
        ...(requestedCloseoutUnavailable ? { declaredCloseoutUnavailable: requestedCloseoutUnavailable } : {})
      })
    : (() => undefined)();
  const persisted = evaluation
    ? persistSkillForgeEvaluation(evaluation)
    : await (async () => {
        const skills = skillsForForgeDedup(snapshot, workspaceId, projectId, false);
        const prepared = await prepareSkillForgeEmbeddings({
          queryText: skillForgeDecisionQueryText(evaluationInput),
          skills
        });
        cachePreparedSkillEmbeddings(skills, prepared);
        return persistSkillForgeEvaluation(evaluateSkillForge({
          ...evaluationInput,
          preparedQueryEmbedding: prepared.queryEmbedding,
          preparedSkillEmbeddings: prepared.skillEmbeddings,
          preparedEmbeddingsLowConfidence: prepared.lowConfidence
        }));
      })();
  const clusterReadout = scopedSkillForgeClusterReadout(runtimeStore.snapshot(), { workspaceId, projectId });
  return skillForgeResponseWithClusters(persisted, flags.verbose !== true, clusterReadout);
}

export async function runSkillForgeAggregate(ctx: SkillsCommandContext): Promise<unknown> {
  const { flags, runtimeStore, workspaceId, projectId, actorId, requireActorForCommand } = ctx;
  const clusters = aggregateSkillForgeObservations({
    dataset: runtimeStore.snapshot(),
    workspaceId,
    projectId
  });
  for (const cluster of clusters) runtimeStore.appendSkillForgeCluster(cluster);
  // P1.R6 + D5: emit DURABLE, idempotent cross-actor shared-skill recommendation receipts
  // for multi-actor clusters (verdict:null, no body minted) so the "N actors converged;
  // create ONE shared skill" recommendation is auditable and operator-visible — not just an
  // ephemeral frame nudge. The receipt carries the shared discovered path the agent installs to.
  const aggregatingActorId = requireActorForCommand(actorId, "skill-forge-aggregate");
  const crossActorRecommendations = emitCrossActorClusterRecommendationsOnStore(runtimeStore, {
    workspaceId,
    projectId,
    actorId: aggregatingActorId
  });
  const crossActorArtifacts = crossActorRecommendations.map((recommendation) => recommendation.artifact);
  // ISO-2b: the raw clusters persist; the acting seat reads their SEC-05A view, compact or not.
  const aggregated = runtimeStore.snapshot();
  const payload = projectSkillEvidenceReportForViewer(aggregated, {
    clusters,
    persisted: clusters.length,
    crossActorArtifacts,
    crossActorRecommendations,
    policy: {
      cadence: "nightly",
      noGenerativeModel: true
    }
  }, resolveSkillEvidenceViewer(aggregated, { workspaceId, projectId, actorId: aggregatingActorId }), { workspaceId, projectId });
  return flags.verbose ? payload : compactSkillForgeAggregatePayload(payload);
}

export async function runSkillForgeFeedback(ctx: SkillsCommandContext): Promise<unknown> {
  const { flags, runtimeStore, workspaceId, projectId } = ctx;
  const tuning = resolveSkillForgeTuning(runtimeStore.snapshot(), workspaceId, projectId);
  const feedback = applySkillForgeFeedback({
    workspaceId,
    projectId,
    clusterId: flags.clusterId ? String(flags.clusterId) : undefined,
    candidateId: flags.candidateId ? String(flags.candidateId) : undefined,
    signalKind: assertSkillSignalKind(String(flags.signalKind)),
    verdict: assertSkillForgeFeedbackVerdict(String(flags.verdict)),
    reasonCode: flags.reason ? String(flags.reason) : undefined,
    weights: tuning.weights,
    mergeThreshold: flags.mergeThreshold ? Number(flags.mergeThreshold) : tuning.mergeThreshold,
    observedLift: flags.observedLift ? Number(flags.observedLift) : undefined
  });
  feedback.feedback = runtimeStore.appendSkillForgeFeedback(feedback.feedback);
  return feedback;
}

export async function runSkillForgeDismiss(ctx: SkillsCommandContext): Promise<unknown> {
  const { flags, runtimeStore, workspaceId, projectId, actorId } = ctx;
  const recommendationId = flags.recommendationId ? String(flags.recommendationId) : flags.clusterId ? String(flags.clusterId) : flags.resourceId ? String(flags.resourceId) : "";
  if (!recommendationId) throw new Error("skill-forge-dismiss requires --clusterId or --resourceId.");
  const expectedRevision = expectedRevisionFlag(flags.expectedRevision);
  const reason = flags.reason ? String(flags.reason) : "dismissed";
  const snapshot = runtimeStore.snapshot();
  const revision = revisionGate(snapshot, { workspaceId, projectId, recommendationId, expectedRevision });
  if (revision.status === "stale_recommendation") return revision;
  const tuning = resolveSkillForgeTuning(snapshot, workspaceId, projectId);
  const feedback = applySkillForgeFeedback({
    workspaceId,
    projectId,
    clusterId: recommendationId,
    signalKind: assertSkillSignalKind(String(flags.signalKind)),
    verdict: skillForgeFeedbackVerdictForDismissalReason(reason),
    reasonCode: reason,
    weights: tuning.weights,
    mergeThreshold: tuning.mergeThreshold
  });
  // The dismissal IS the advance, so the store decides it first: a dismissal that lost the
  // compare-and-set answers like the stale check above and writes no feedback or abandon event.
  const advanced = await advanceRecommendationRevisionCas(runtimeStore, {
    workspaceId,
    projectId,
    actorId,
    recommendationId,
    expectedRevision,
    action: "hub_dismiss_forge_recommendation",
    sessionId: flags.session ? String(flags.session) : undefined,
    reason
  });
  if (advanced.status === "stale_recommendation") return advanced;
  feedback.feedback = runtimeStore.appendSkillForgeFeedback(feedback.feedback);
  return {
    dismissed: true,
    recommendationId,
    ...feedback
  };
}

export async function runSkillCuration(ctx: SkillsCommandContext): Promise<unknown> {
  const { flags, runtimeStore, workspaceId, projectId, actorId, requireActorForCommand } = ctx;
  const curatingActorId = requireActorForCommand(actorId, "skill-curation");
  const snapshot = runtimeStore.snapshot();
  // Same readership as `skill-list`: a skill (or its usage row) the caller cannot load is not
  // named in the plan.
  const readable = new Set(
    snapshot.skills
      .filter((skill) => isSkillLoadableByActor({ dataset: snapshot, workspaceId, projectId, actorId: curatingActorId, skill }))
      .map((skill) => skill.id)
  );
  return planSkillCuration({
    // The plan reads only these two tables; spreading the whole snapshot would read every facet.
    dataset: {
      skills: snapshot.skills.filter((skill) => readable.has(skill.id)),
      skillUsage: snapshot.skillUsage.filter((usage) => readable.has(usage.skillId))
    } as HubDataset,
    workspaceId,
    projectId,
    staleAfterDays: Number(flags.staleAfterDays),
    archiveAfterDays: Number(flags.archiveAfterDays)
  });
}
