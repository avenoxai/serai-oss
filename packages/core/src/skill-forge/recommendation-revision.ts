import { createForgeActionEvent } from "./action-ledger.js";
import type { ForgeActionEvent, HubDataset, SkillForgeCluster, UUID } from "../types.js";

export interface RecommendationRevisionInput {
  workspaceId: UUID;
  projectId?: UUID;
  recommendationId?: UUID;
  expectedRevision?: number;
}

export type RecommendationRevisionCheck =
  | { status: "ok"; recommendation?: SkillForgeCluster }
  | { status: "stale_recommendation"; recommendation: SkillForgeCluster; expectedRevision: number; actualRevision: number };

export interface RecommendationRevisionStore {
  snapshot(): HubDataset;
  appendSkillForgeCluster(cluster: SkillForgeCluster): SkillForgeCluster;
  appendForgeActionEvent(event: ForgeActionEvent): ForgeActionEvent;
}

export interface RecommendationRevisionCasStore extends RecommendationRevisionStore {
  compareAndSetSkillForgeCluster(cluster: SkillForgeCluster, expectedRevision: number): Promise<boolean>;
}

function inScope(cluster: SkillForgeCluster, workspaceId: UUID, projectId?: UUID): boolean {
  if (cluster.workspaceId !== workspaceId) return false;
  if (cluster.scope === "global") return true;
  return Boolean(projectId && cluster.projectId === projectId);
}

export function recommendationRevision(cluster: Pick<SkillForgeCluster, "revision">): number {
  const revision = cluster.revision === undefined ? 0 : cluster.revision;
  requireRevision(revision, "Stored recommendation revision");
  return revision;
}

function requireRevision(revision: number, field: string): void {
  if (!Number.isSafeInteger(revision) || revision < 0) {
    throw new RangeError(`${field} must be a nonnegative safe integer.`);
  }
}

function nextRecommendationRevision(cluster: SkillForgeCluster): number {
  const revision = recommendationRevision(cluster);
  if (revision === Number.MAX_SAFE_INTEGER) {
    throw new RangeError("Stored recommendation revision cannot be safely incremented.");
  }
  return revision + 1;
}

export function checkRecommendationRevision(dataset: HubDataset, input: RecommendationRevisionInput): RecommendationRevisionCheck {
  if (!input.recommendationId) return { status: "ok" };
  const recommendation = dataset.skillForgeClusters.find((item) =>
    item.id === input.recommendationId && inScope(item, input.workspaceId, input.projectId)
  );
  // One answer for "no such id" and "exists in a scope you cannot read"; the caller-supplied id
  // is not repeated back (CLI and MCP print this message verbatim).
  if (!recommendation) throw new Error("Recommendation was not found in this scope.");
  const actualRevision = recommendationRevision(recommendation);
  if (input.expectedRevision === undefined) return { status: "ok", recommendation };
  requireRevision(input.expectedRevision, "Expected recommendation revision");
  if (actualRevision !== input.expectedRevision) {
    return { status: "stale_recommendation", recommendation, expectedRevision: input.expectedRevision, actualRevision };
  }
  return { status: "ok", recommendation };
}

export function advanceRecommendationRevision(
  store: RecommendationRevisionStore,
  input: RecommendationRevisionInput & {
    now?: string;
    action: string;
    actorId?: UUID;
    sessionId?: UUID;
    targetId?: UUID;
    reason?: string;
  }
): SkillForgeCluster | undefined {
  if (!input.recommendationId) return undefined;
  const check = checkRecommendationRevision(store.snapshot(), input);
  if (check.status !== "ok" || !check.recommendation) return undefined;
  const now = input.now ?? new Date().toISOString();
  const current = check.recommendation;
  const nextRevision = nextRecommendationRevision(current);
  const actions = Array.isArray(current.metadata?.actions) ? current.metadata.actions : [];
  if (input.action === "hub_dismiss_forge_recommendation") {
    store.appendForgeActionEvent(createForgeActionEvent({
      dataset: store.snapshot(),
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actionKind: "abandon",
      decisionIdentity: { recommendationId: current.id },
      recommendationId: current.id,
      expectedRecommendationRevision: input.expectedRevision,
      actorId: input.actorId,
      sessionId: input.sessionId,
      reason: input.reason ?? "Dismissed Forge recommendation.",
      now
    }));
  }
  return store.appendSkillForgeCluster({
    ...current,
    revision: nextRevision,
    updatedAt: now,
    metadata: {
      ...(current.metadata ?? {}),
      actions: [
        ...actions,
        {
          action: input.action,
          actorId: input.actorId,
          targetId: input.targetId,
          at: now
        }
      ]
    }
  });
}

/**
 * What a write tells its caller when it landed but the recommendation it answered had already
 * moved: the write is not undone, so the answer must not read as "nothing was written".
 */
export interface RecommendationAdvanceNotice {
  status: "stale_recommendation";
  recommendationId: UUID;
  expectedRevision: number;
  actualRevision: number;
  message: string;
}

/**
 * The writes that answer a recommendation and are NOT undone when its revision moved underneath
 * them. Each names what landed, so the notice never says "saved" about a merge.
 */
const RECOMMENDATION_ADVANCE_WRITES = {
  save: { landed: "The skill was saved", noun: "save" },
  proposal: { landed: "The skill proposal was recorded", noun: "proposal" },
  contribution: { landed: "The skill contribution was recorded", noun: "contribution" },
  merge: { landed: "The skills were merged", noun: "merge" }
} as const;

export type RecommendationAdvanceWrite = keyof typeof RECOMMENDATION_ADVANCE_WRITES;

export function recommendationAdvanceNotice(
  check: RecommendationRevisionCheck,
  write: RecommendationAdvanceWrite = "save"
): RecommendationAdvanceNotice | undefined {
  if (check.status !== "stale_recommendation") return undefined;
  const { landed, noun } = RECOMMENDATION_ADVANCE_WRITES[write];
  return {
    status: check.status,
    recommendationId: check.recommendation.id,
    expectedRevision: check.expectedRevision,
    actualRevision: check.actualRevision,
    message:
      `${landed}, but recommendation ${check.recommendation.id} moved past revision ` +
      `${check.expectedRevision} while the ${noun} ran, so this ${noun} is not recorded as its answer. ` +
      "Read the recommendation again before acting on it."
  };
}

/**
 * Advance a recommendation only if it is still at the revision the caller read
 * (WAVE2-0924-SKILL-FU2). `advanceRecommendationRevision` checks the snapshot and then writes, so
 * two writers that both read revision N both advance it and one recorded action is lost; here the
 * store decides, under its own isolation, and the loser gets `stale_recommendation`.
 *
 * A call WITHOUT `expectedRevision` asked for no gate. It keeps the unconditional advance, so a
 * save that names a recommendation but no revision still records its action as it always did.
 *
 * The compare-and-set is as strong as the backend: one conditional UPDATE on Supabase, the file
 * lock / write transaction on the JSONL and SQLite stores (which fold in other writers first),
 * and process-local on the in-memory and mirror stores. `actualRevision` is the revision the
 * snapshot shows after a refusal; when the snapshot cannot see the other writer yet it is the
 * lower bound `expectedRevision + 1`.
 */
export async function advanceRecommendationRevisionCas(
  store: RecommendationRevisionCasStore,
  input: RecommendationRevisionInput & {
    now?: string;
    action: string;
    actorId?: UUID;
    sessionId?: UUID;
    targetId?: UUID;
    reason?: string;
  }
): Promise<RecommendationRevisionCheck> {
  const check = checkRecommendationRevision(store.snapshot(), input);
  if (check.status !== "ok" || !check.recommendation) return check;
  if (input.expectedRevision === undefined) {
    const advanced = advanceRecommendationRevision(store, input);
    return { status: "ok", recommendation: advanced ?? check.recommendation };
  }
  const now = input.now ?? new Date().toISOString();
  const current = check.recommendation;
  const nextRevision = nextRecommendationRevision(current);
  const actions = Array.isArray(current.metadata?.actions) ? current.metadata.actions : [];
  // A dismissal's ledger row is built from the revision the caller read (building it after the
  // advance would refuse it as stale) and written only once the compare-and-set is won, so a
  // dismissal that lost the race leaves no abandon event behind.
  const dismissal = input.action === "hub_dismiss_forge_recommendation"
    ? createForgeActionEvent({
        dataset: store.snapshot(),
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actionKind: "abandon",
        decisionIdentity: { recommendationId: current.id },
        recommendationId: current.id,
        expectedRecommendationRevision: input.expectedRevision,
        actorId: input.actorId,
        sessionId: input.sessionId,
        reason: input.reason ?? "Dismissed Forge recommendation.",
        now
      })
    : undefined;
  const next = {
    ...current,
    revision: nextRevision,
    updatedAt: now,
    metadata: { ...(current.metadata ?? {}), actions: [...actions, { action: input.action, actorId: input.actorId, targetId: input.targetId, at: now }] }
  };
  if (await store.compareAndSetSkillForgeCluster(next, input.expectedRevision)) {
    if (dismissal) store.appendForgeActionEvent(dismissal);
    return { status: "ok", recommendation: next };
  }
  const fresh = checkRecommendationRevision(store.snapshot(), input);
  if (fresh.status === "stale_recommendation") return fresh;
  return { status: "stale_recommendation", recommendation: current, expectedRevision: input.expectedRevision, actualRevision: input.expectedRevision + 1 };
}
