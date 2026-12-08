import { delegateTaskOnStore, type DelegateTaskResult, type DelegationStore } from "./delegation.js";
import { redactSecretsForEmbedding } from "./encryption.js";
import { compactToolLookupName, isResourceInScope, toolNameAliases } from "./context.js";
import { DEFAULT_CODEX_FLEET_PROVIDER_ADAPTER } from "./fleet-lanes.js";
import { sha256 } from "./receipt.js";
// Read only inside `reflectionInstructions`, never at module load: this module and the gardener sit
// in one import cycle, so a top-level read could see the binding before it is initialized.
import { SKILL_BODY_CAPTURE_POLICY } from "./skill-gardener.js";
import type { HookEvaluation, HookEvaluationInput, HubDataset, SkillForgeRecommendation, ToolCatalogEntry, UUID } from "./types.js";

export const skillReflectionAllowedHubTools = [
  "hub.get_skill",
  "hub.list_skills",
  "hub.propose_skill",
  "hub.record_skill_contribution",
  "hub.dismiss_forge_recommendation"
] as const;

export const skillReflectionDeniedExternalTools = ["mcp__plugin_mem0_mem0__add_memory"] as const;

export interface SkillReflectionConfig {
  enabled: boolean;
  maxReflectionsPerSeatPerDay: number;
}

export interface SkillReflectionOutcome {
  status: "disabled" | "not-actionable" | "capped" | "delegated";
  reason: string;
  config: SkillReflectionConfig;
  idempotencyKey?: string;
  delegation?: DelegateTaskResult;
}

export type SkillReflectionStore = DelegationStore;

function settingsRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string" && item.trim().length > 0) : [];
}

export function skillReflectionLaneToolBlockReason(dataset: HubDataset, input: HookEvaluationInput, tool?: ToolCatalogEntry): string | undefined {
  if (input.eventName !== "PreToolUse" || !input.taskId || !input.toolName) return undefined;
  const task = (dataset.workflowTasks ?? []).find((item) =>
    item.id === input.taskId &&
    isResourceInScope(item, input.workspaceId, input.projectId) &&
    item.kind === "delegation"
  );
  if (!task || task.metadata?.kind !== "skill-reflection") return undefined;

  const denied = stringArray(task.metadata.deniedExternalTools).map(compactToolLookupName);
  const requestedName = compactToolLookupName(input.toolName);
  if (denied.includes(requestedName)) {
    return `${input.toolName} is denied for skill reflection lanes; reflection may write only through governed hub mutations.`;
  }

  const allowlist = stringArray(task.metadata.toolAllowlist);
  if (allowlist.length === 0) return "Skill reflection lane is missing a governed tool allowlist.";
  const allowed = new Set(allowlist.map(compactToolLookupName));
  const candidates = tool ? toolNameAliases(tool).map(compactToolLookupName) : [requestedName];
  if (!candidates.some((name) => allowed.has(name))) {
    return `${tool?.name ?? input.toolName} is outside the skill reflection tool allowlist (${allowlist.join(", ")}).`;
  }
  return undefined;
}

export function skillReflectionConfigFromWorkspace(workspace: { settings?: Record<string, unknown> } | undefined): SkillReflectionConfig {
  const skillForge = settingsRecord(workspace?.settings?.skillForge);
  const reflection = settingsRecord(skillForge?.reflection);
  const maxReflections = Number(reflection?.maxReflectionsPerSeatPerDay ?? 1);
  return {
    enabled: reflection?.enabled === true,
    maxReflectionsPerSeatPerDay: Number.isFinite(maxReflections) && maxReflections >= 0 ? Math.floor(maxReflections) : 1
  };
}

function isActionableReflectionRecommendation(evaluation: HookEvaluation): boolean {
  if (evaluation.event.eventName !== "Stop" && evaluation.event.eventName !== "PreCompact") return false;
  const recommendation = evaluation.skillForgeRecommendation;
  if (!recommendation || recommendation.suggestedAction === "record-no-skill") return false;
  if (recommendation.tier === "cluster-backed") return true;

  const deferred = evaluation.skillForge?.decision.evidence.deferredNewSkillCandidate;
  return Boolean(deferred && typeof deferred === "object" && !Array.isArray(deferred));
}

function redactStructured(value: unknown, maxStringLength = 1200): unknown {
  if (typeof value === "string") {
    const text = redactSecretsForEmbedding(value).text;
    return text.length > maxStringLength ? `${text.slice(0, maxStringLength)}...` : text;
  }
  if (Array.isArray(value)) return value.map((item) => redactStructured(item, maxStringLength));
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([key, item]) => [key, redactStructured(item, maxStringLength)])
  );
}

function redactedRecommendation(recommendation: SkillForgeRecommendation): Record<string, unknown> {
  return redactStructured({
    verdict: recommendation.verdict,
    revision: recommendation.revision,
    tier: recommendation.tier,
    suggestedAction: recommendation.suggestedAction,
    confidence: recommendation.confidence,
    candidateName: recommendation.candidateName,
    description: recommendation.description,
    triggerReason: recommendation.triggerReason,
    evidence: recommendation.evidence,
    dedup: recommendation.dedup
      ? {
          skillId: recommendation.dedup.skillId,
          skillName: recommendation.dedup.skillName,
          similarity: recommendation.dedup.similarity,
          thresholdBand: recommendation.dedup.thresholdBand,
          recommendedAction: recommendation.dedup.recommendedAction,
          lowConfidence: recommendation.dedup.lowConfidence
        }
      : undefined,
    howTo: recommendation.howTo,
    noSkillReason: recommendation.noSkillReason
  }) as Record<string, unknown>;
}

function reflectionContext(evaluation: HookEvaluation): Record<string, unknown> {
  return redactStructured({
    schemaVersion: "skill-reflection-context.v1",
    event: {
      id: evaluation.event.id,
      eventName: evaluation.event.eventName,
      sessionId: evaluation.event.sessionId,
      receiptId: evaluation.receipt?.id ?? evaluation.event.receiptId
    },
    task: evaluation.skillForge?.task,
    recommendation: evaluation.skillForgeRecommendation ? redactedRecommendation(evaluation.skillForgeRecommendation) : undefined,
    policy: {
      hubAuthority: "REACH/state/facts only; verdict remains null",
      modelAuthority: "delegated model authors any skill body",
      allowedHubTools: skillReflectionAllowedHubTools,
      deniedExternalTools: skillReflectionDeniedExternalTools,
      mutationSite: "governed-hub",
      requiredEffect: "candidate@seat-private",
      requiredOrigin: "background-review",
      noExternalWrites: true,
      noWideReach: true,
      noActivation: true
    }
  }) as Record<string, unknown>;
}

function reflectionInstructions(evaluation: HookEvaluation): string {
  const recommendation = evaluation.skillForgeRecommendation;
  const candidate = recommendation?.candidateName ? ` for ${recommendation.candidateName}` : "";
  return [
    `Serai closeout reflection${candidate}.`,
    "The hub did not judge or write skill content; verdict:null and hubGeneratesSkillBody:false still hold.",
    "Read the redacted recommendation context first, then decide whether a skill candidate or contribution is warranted.",
    `Allowed hub mutations only: ${skillReflectionAllowedHubTools.join(", ")}.`,
    `Denied external writes: ${skillReflectionDeniedExternalTools.join(", ")} and any direct mem0/provider write.`,
    "If you author anything, it must land as a seat-private candidate with origin background-review.",
    "Do not activate, promote, sync, push, send, or widen reach.",
    // PRLAND-0923-F4: this lane authors skill bodies, so it carries the same capture policy as the
    // gardener repair lane, verbatim, plus its own exit for a lesson that is not procedure.
    ...SKILL_BODY_CAPTURE_POLICY,
    // wave2-0924 review finding 5: the lane receives no recommendation id, so it cannot dismiss the
    // recommendation; the one exit it can take is to write nothing.
    "If the only lesson is an environment condition, author nothing and end the task: the closeout recommendation stays on record for review."
  ].join("\n");
}

function inScope(item: { workspaceId: UUID; projectId?: UUID }, workspaceId: UUID, projectId?: UUID): boolean {
  if (item.workspaceId !== workspaceId) return false;
  if (projectId) return !item.projectId || item.projectId === projectId;
  return !item.projectId;
}

function sourceReceiptIds(evaluation: HookEvaluation): UUID[] {
  return [...new Set([
    ...(evaluation.skillForgeRecommendation?.evidence.sourceReceiptIds ?? []),
    evaluation.receipt?.id,
    evaluation.event.receiptId
  ].filter((value): value is UUID => typeof value === "string" && value.length > 0))];
}

function reflectionIdempotencyKey(evaluation: HookEvaluation): string {
  const recommendation = evaluation.skillForgeRecommendation;
  return `skill-reflection:${sha256({
    workspaceId: evaluation.event.workspaceId,
    projectId: evaluation.event.projectId,
    actorId: evaluation.event.actorId,
    surface: evaluation.event.surface,
    sessionId: evaluation.event.sessionId,
    eventName: evaluation.event.eventName,
    suggestedAction: recommendation?.suggestedAction,
    candidateName: recommendation?.candidateName,
    dedupSkillId: recommendation?.dedup?.skillId,
    sourceReceiptIds: sourceReceiptIds(evaluation)
  })}`;
}

function existingReflectionTask(dataset: HubDataset, input: {
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  idempotencyKey: string;
}): boolean {
  const taskKey = `${input.idempotencyKey}:workflow-task`;
  return (dataset.workflowTasks ?? []).some((task) =>
    inScope(task, input.workspaceId, input.projectId) &&
    task.actorId === input.actorId &&
    task.kind === "delegation" &&
    task.idempotencyKey === taskKey
  );
}

function reflectionTaskCountForDay(dataset: HubDataset, input: {
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  now: string;
}): number {
  const day = input.now.slice(0, 10);
  return (dataset.workflowTasks ?? []).filter((task) =>
    inScope(task, input.workspaceId, input.projectId) &&
    task.actorId === input.actorId &&
    task.kind === "delegation" &&
    task.createdAt.slice(0, 10) === day &&
    settingsRecord(task.metadata)?.kind === "skill-reflection"
  ).length;
}

export function reflectOnSkillForgeCloseout(store: SkillReflectionStore, evaluation: HookEvaluation): SkillReflectionOutcome {
  const workspaceId = evaluation.event.workspaceId;
  const projectId = evaluation.event.projectId;
  const actorId = evaluation.event.actorId;
  const snapshot = store.snapshot();
  const workspace = snapshot.workspaces.find((item) => item.id === workspaceId);
  const config = skillReflectionConfigFromWorkspace(workspace);

  if (!isActionableReflectionRecommendation(evaluation)) {
    return { status: "not-actionable", reason: "No actionable closeout Skill Forge recommendation.", config };
  }
  if (!config.enabled) {
    return { status: "disabled", reason: "Skill reflection is disabled for this workspace.", config };
  }

  const now = new Date().toISOString();
  const idempotencyKey = reflectionIdempotencyKey(evaluation);
  const existing = existingReflectionTask(snapshot, { workspaceId, projectId, actorId, idempotencyKey });
  if (!existing && reflectionTaskCountForDay(snapshot, { workspaceId, projectId, actorId, now }) >= config.maxReflectionsPerSeatPerDay) {
    return {
      status: "capped",
      reason: "Daily skill reflection cap reached; recommendation recorded without a new delegation.",
      config,
      idempotencyKey
    };
  }

  const recommendation = evaluation.skillForgeRecommendation;
  const delegation = delegateTaskOnStore(store, {
    workspaceId,
    projectId,
    actorId,
    surface: evaluation.event.surface,
    runId: evaluation.event.runId,
    instructions: reflectionInstructions(evaluation),
    context: reflectionContext(evaluation),
    providerAdapter: DEFAULT_CODEX_FLEET_PROVIDER_ADAPTER,
    source: "skill-reflection",
    sourceReceiptIds: sourceReceiptIds(evaluation),
    idempotencyKey,
    metadata: {
      kind: "skill-reflection",
      schemaVersion: "skill-reflection.v1",
      eventName: evaluation.event.eventName,
      sessionId: evaluation.event.sessionId,
      recommendation: {
        tier: recommendation?.tier,
        suggestedAction: recommendation?.suggestedAction,
        confidence: recommendation?.confidence,
        candidateName: recommendation?.candidateName,
        dedupSkillId: recommendation?.dedup?.skillId
      },
      mutationSite: "governed-hub",
      effect: "candidate@seat-private",
      toolAllowlist: skillReflectionAllowedHubTools,
      deniedExternalTools: skillReflectionDeniedExternalTools,
      noExternalWrites: true,
      noWideReach: true
    },
    now
  });

  return {
    status: "delegated",
    reason: delegation.deduplicated
      ? "Existing skill reflection delegation reused by idempotency."
      : "Skill reflection delegated to a bounded model lane.",
    config,
    idempotencyKey,
    delegation
  };
}
