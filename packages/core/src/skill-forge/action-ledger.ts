import { sha256 } from "../receipt.js";
import type {
  ForgeActionEvent,
  ForgeActionEventKind,
  HubDataset,
  SkillForgeEvaluation,
  UUID
} from "../types.js";
import type { AppendPersistOptions } from "../contracts/kernel-ledgers.js";

export interface ForgeActionLedgerStore {
  snapshot(): HubDataset;
  appendForgeActionEvent(event: ForgeActionEvent, options?: AppendPersistOptions): ForgeActionEvent;
}

export interface CreateForgeActionEventInput {
  dataset: HubDataset;
  workspaceId: UUID;
  projectId?: UUID;
  actionKind: ForgeActionEventKind;
  decisionIdentity: string | Record<string, unknown>;
  recommendationId?: UUID;
  expectedRecommendationRevision?: number;
  targetSkillId?: UUID;
  targetSkillRevision?: number;
  candidateId?: UUID;
  candidateRevision?: number;
  sourceSkillIds?: UUID[];
  actorId?: UUID;
  sessionId?: UUID;
  receiptId?: UUID;
  reason: string;
  now?: string;
}

export class ForgeActionStaleRevisionError extends Error {
  readonly code = "forge_action_stale_revision";
  readonly recommendationId: UUID;
  readonly expectedRevision: number;
  readonly actualRevision: number;

  constructor(recommendationId: UUID, expectedRevision: number, actualRevision: number) {
    super("Forge recommendation changed before this action completed; refresh and retry.");
    this.name = "ForgeActionStaleRevisionError";
    this.recommendationId = recommendationId;
    this.expectedRevision = expectedRevision;
    this.actualRevision = actualRevision;
  }
}


function nonNegativeRevision(value: number | undefined, label: string): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isInteger(value) || value < 0) throw new Error(`${label} must be a non-negative integer.`);
  return value;
}

export function forgeRecommendationRevisionSnapshot(
  dataset: HubDataset,
  input: {
    workspaceId: UUID;
    projectId?: UUID;
    recommendationId?: UUID;
    expectedRecommendationRevision?: number;
  }
): number | undefined {
  if (!input.recommendationId) return undefined;
  const recommendation = dataset.skillForgeClusters.find((candidate) =>
    candidate.id === input.recommendationId &&
    candidate.workspaceId === input.workspaceId &&
    (candidate.scope === "global" || candidate.projectId === input.projectId)
  );
  // The id is the caller's own input and may name a recommendation in a scope the caller cannot
  // read, so the refusal does not repeat it (CLI and MCP print this message verbatim).
  if (!recommendation) throw new Error("Forge recommendation was not found in this scope.");
  const actualRevision = nonNegativeRevision(recommendation.revision ?? 0, "recommendation revision")!;
  const expectedRevision = nonNegativeRevision(input.expectedRecommendationRevision, "expected recommendation revision");
  if (expectedRevision !== undefined && expectedRevision !== actualRevision) {
    throw new ForgeActionStaleRevisionError(input.recommendationId, expectedRevision, actualRevision);
  }
  return actualRevision;
}

export function forgeSkillRevisionSnapshot(dataset: HubDataset, skillId: UUID | undefined): number | undefined {
  if (!skillId) return undefined;
  const versionRevision = dataset.resourceVersions
    .filter((version) => version.resourceKind === "skill" && version.resourceId === skillId)
    .reduce((latest, version) => Math.max(latest, version.version), -1);
  if (versionRevision >= 0) return versionRevision;
  const skill = dataset.skills.find((candidate) => candidate.id === skillId);
  const manifestVersion = skill?.draftManifest?.version;
  const parsed = typeof manifestVersion === "number"
    ? manifestVersion
    : typeof manifestVersion === "string" ? Number.parseInt(manifestVersion, 10) : Number.NaN;
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : 0;
}


export function createForgeActionEvent(input: CreateForgeActionEventInput): ForgeActionEvent {
  const reason = input.reason.trim();
  if (!reason) throw new Error("Forge action events require a reason.");
  const recommendationRevision = forgeRecommendationRevisionSnapshot(input.dataset, {
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    recommendationId: input.recommendationId,
    expectedRecommendationRevision: input.expectedRecommendationRevision
  });
  const targetSkillRevision = nonNegativeRevision(
    input.targetSkillRevision ?? forgeSkillRevisionSnapshot(input.dataset, input.targetSkillId),
    "target skill revision"
  );
  const candidateRevision = nonNegativeRevision(
    input.candidateRevision ?? forgeSkillRevisionSnapshot(input.dataset, input.candidateId),
    "candidate revision"
  );
  const decisionKey = sha256({
    workspaceId: input.workspaceId,
    projectId: input.projectId ?? null,
    actionKind: input.actionKind,
    recommendationId: input.recommendationId ?? null,
    recommendationRevision: recommendationRevision ?? null,
    decisionIdentity: input.decisionIdentity
  });
  const createdAt = input.now ?? new Date().toISOString();
  return {
    id: `forge_action_${decisionKey.slice(0, 24)}`,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    scope: input.projectId ? "project" : "global",
    decisionKey,
    actionKind: input.actionKind,
    recommendationId: input.recommendationId,
    recommendationRevision,
    targetSkillId: input.targetSkillId,
    targetSkillRevision,
    candidateId: input.candidateId,
    candidateRevision,
    sourceSkillIds: [...new Set(input.sourceSkillIds ?? [])].sort(),
    actorId: input.actorId,
    sessionId: input.sessionId,
    receiptId: input.receiptId,
    reason,
    createdAt
  };
}


export function appendForgeAction(
  store: ForgeActionLedgerStore,
  input: Omit<CreateForgeActionEventInput, "dataset">
): ForgeActionEvent {
  return store.appendForgeActionEvent(createForgeActionEvent({ ...input, dataset: store.snapshot() }));
}

export function recordSkillForgeEvaluationAction(
  store: ForgeActionLedgerStore,
  evaluation: SkillForgeEvaluation
): ForgeActionEvent | undefined {
  const event = createSkillForgeEvaluationActionEvent(store.snapshot(), evaluation);
  return event ? store.appendForgeActionEvent(event) : undefined;
}

export function createSkillForgeEvaluationActionEvent(
  dataset: HubDataset,
  evaluation: SkillForgeEvaluation
): ForgeActionEvent | undefined {
  if (evaluation.decision.action !== "record-no-skill") return undefined;
  const sessionId = evaluation.receipt.sessionId;
  return createForgeActionEvent({
    dataset,
    workspaceId: evaluation.workspaceId,
    projectId: evaluation.projectId,
    actionKind: "no-skill",
    decisionIdentity: sessionId
      ? { sessionId, closeout: "no-skill" }
      : { receiptId: evaluation.receipt.id, closeout: "no-skill" },
    actorId: evaluation.actorId,
    sessionId,
    receiptId: evaluation.receipt.id,
    reason: evaluation.decision.noSkillReason ?? evaluation.decision.rationale,
    now: evaluation.generatedAt
  });
}
