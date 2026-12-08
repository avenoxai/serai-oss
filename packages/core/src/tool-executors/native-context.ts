import { resolveActorAccess } from "../access.js";
import {
  applyPreparedSkillForgeEmbeddings,
  checkRecommendationRevision,
  type PreparedSkillForgeEmbeddings
} from "../skill-forge.js";
import type { HubStore } from "../store.js";
import type {
  ContextBundleInput,
  HubDataset,
  HookEventName,
  SkillCandidate,
  SkillForgeFeedbackVerdict,
  SkillSignalKind,
  UUID
} from "../types.js";
import type { ToolExecutionInput } from "../tool-executors.js";
import { numberField, recordInput, stringField } from "./field-parsers.js";

export function requireProjectId(input: ToolExecutionInput): UUID {
  if (!input.projectId) throw new Error(`${input.tool.name} requires projectId.`);
  return input.projectId;
}

export function getNativeStore(input: ToolExecutionInput): HubStore {
  if (!input.store) throw new Error(`${input.tool.name} requires a mutable hub store executor.`);
  return input.store;
}

export function nativeContextInput(input: ToolExecutionInput): ContextBundleInput {
  const toolInput = recordInput(input.toolInput);
  const budgetTier = typeof toolInput.budget === "string" ? toolInput.budget : recordInput(toolInput.budget).tier;
  if (budgetTier !== undefined && !["low", "medium", "high", "custom"].includes(budgetTier as string)) {
    throw new Error("budget tier must be one of low, medium, high, custom.");
  }
  return {
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    surface: input.surface,
    goalId: toolInput.goalId === null ? null : stringField(toolInput, "goalId"),
    sessionIntent: toolInput.sessionIntent === null ? null : stringField(toolInput, "sessionIntent"),
    task: stringField(toolInput, "task"),
    taskHint: stringField(toolInput, "taskHint"),
    eventName: stringField(toolInput, "eventName") as HookEventName | undefined,
    budget: toolInput.budget as ContextBundleInput["budget"],
    forceRefresh: typeof toolInput.forceRefresh === "boolean" ? toolInput.forceRefresh : undefined,
    limit: numberField(toolInput, "limit"),
    collectionLimits: typeof toolInput.collectionLimits === "object" && toolInput.collectionLimits
      ? toolInput.collectionLimits as ContextBundleInput["collectionLimits"]
      : undefined
  };
}

export function skillsForForgeDedup(
  snapshot: HubDataset,
  workspaceId: UUID,
  projectId?: UUID,
  includeArchived = true
): SkillCandidate[] {
  return snapshot.skills.filter((skill) =>
    skill.workspaceId === workspaceId &&
    (skill.scope === "global" || skill.projectId === projectId) &&
    (includeArchived || skill.status !== "archived")
  );
}

export function cachePreparedSkillEmbeddings(
  store: HubStore,
  skills: SkillCandidate[],
  prepared: PreparedSkillForgeEmbeddings
): void {
  for (const skill of applyPreparedSkillForgeEmbeddings({ skills, prepared })) {
    store.appendSkillCandidate(skill);
  }
}

export function dedupDecisionField(record: Record<string, unknown>) {
  const value = stringField(record, "dedupDecision");
  if (value === undefined || value === "create-new" || value === "update-existing" || value === "abandon") return value;
  throw new Error("dedupDecision must be one of create-new, update-existing, abandon.");
}

export function skillSignalKindField(record: Record<string, unknown>) {
  const value = stringField(record, "signalKind");
  const allowed: SkillSignalKind[] = [
    "receipt-threshold",
    "tool-sequence",
    "loaded-skill-used",
    "existing-skill-gap",
    "user-correction",
    "workflow-correction",
    "error-recovery",
    "integration-pattern",
    "repo-convention",
    "explicit-human-request"
  ];
  if (value === undefined || (allowed as string[]).includes(value)) {
    return (value ?? "tool-sequence") as SkillSignalKind;
  }
  throw new Error("signalKind must be a supported Skill Forge signal kind.");
}

export function skillForgeFeedbackVerdictField(record: Record<string, unknown>) {
  const value = stringField(record, "verdict");
  const allowed: SkillForgeFeedbackVerdict[] = ["approved", "rejected", "rejected_duplicate", "patched", "ignored"];
  if (value === undefined || (allowed as string[]).includes(value)) return (value ?? "approved") as SkillForgeFeedbackVerdict;
  throw new Error("verdict must be one of approved, rejected, rejected_duplicate, patched, ignored.");
}

export function checkSkillRecommendation(input: ToolExecutionInput, toolInput: Record<string, unknown>) {
  return checkRecommendationRevision(input.dataset, {
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    recommendationId: stringField(toolInput, "recommendationId"),
    expectedRevision: numberField(toolInput, "expectedRevision")
  });
}

export function actorOwnerIdForNativeMutation(store: HubStore, input: ToolExecutionInput, action: string): string {
  const access = resolveActorAccess(store.snapshot(), input.workspaceId, input.actorId);
  if (!access.userId || !access.role) throw new Error(`${action} requires an actor bound to a workspace member.`);
  return access.userId;
}
