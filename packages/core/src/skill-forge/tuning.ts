import { randomUUID } from "node:crypto";
import {
  skillForgeDuplicateSimilarityThreshold,
  skillForgeMergeCandidateThreshold
} from "./embeddings.js";
import { normalizeText } from "./internal.js";
import { knobNumber } from "../tuning/accessors.js";
import type {
  HubDataset,
  SkillForgeFeedback,
  SkillForgeFeedbackVerdict,
  SkillForgeSignal,
  UUID
} from "../types.js";
import type { HubTuning } from "../tuning/types.js";

export function defaultSkillForgeSignalWeightsForTuning(tuning?: HubTuning): Record<SkillForgeSignal["kind"], number> {
  return {
    "receipt-threshold": knobNumber("skillForge.signalWeight.receiptThreshold", tuning),
    "tool-sequence": knobNumber("skillForge.signalWeight.toolSequence", tuning),
    "loaded-skill-used": knobNumber("skillForge.signalWeight.loadedSkillUsed", tuning),
    "existing-skill-gap": knobNumber("skillForge.signalWeight.existingSkillGap", tuning),
    "user-correction": knobNumber("skillForge.signalWeight.userCorrection", tuning),
    "workflow-correction": knobNumber("skillForge.signalWeight.workflowCorrection", tuning),
    "error-recovery": knobNumber("skillForge.signalWeight.errorRecovery", tuning),
    "integration-pattern": knobNumber("skillForge.signalWeight.integrationPattern", tuning),
    "repo-convention": knobNumber("skillForge.signalWeight.repoConvention", tuning),
    "explicit-human-request": knobNumber("skillForge.signalWeight.explicitHumanRequest", tuning)
  };
}

export const defaultSkillForgeSignalWeights: Record<SkillForgeSignal["kind"], number> =
  defaultSkillForgeSignalWeightsForTuning();

export interface SkillForgeTuningState {
  weights: Record<SkillForgeSignal["kind"], number>;
  mergeThreshold: number;
  promptExemplars: string[];
  feedbackCount: number;
  updatedAt?: string;
}

function feedbackInScope(feedback: SkillForgeFeedback, workspaceId: UUID, projectId?: UUID): boolean {
  if (feedback.workspaceId !== workspaceId) return false;
  if (feedback.scope === "global") return true;
  return Boolean(projectId && feedback.projectId === projectId);
}

export function resolveSkillForgeTuning(dataset: HubDataset, workspaceId: UUID, projectId?: UUID, tuning?: HubTuning): SkillForgeTuningState {
  const weights = { ...defaultSkillForgeSignalWeightsForTuning(tuning) };
  let mergeThreshold: number = skillForgeMergeCandidateThreshold(tuning);
  const promptExemplars: string[] = [];
  const feedback = dataset.skillForgeFeedback
    .filter((item) => feedbackInScope(item, workspaceId, projectId))
    .sort((left, right) => left.createdAt.localeCompare(right.createdAt));

  for (const item of feedback) {
    if (Number.isFinite(item.newWeight)) weights[item.signalKind] = item.newWeight;
    if (Number.isFinite(item.mergeThreshold)) mergeThreshold = item.mergeThreshold;
    if (item.reasonCode && !promptExemplars.includes(item.reasonCode)) promptExemplars.push(item.reasonCode);
  }

  return {
    weights,
    mergeThreshold,
    promptExemplars,
    feedbackCount: feedback.length,
    updatedAt: feedback.at(-1)?.createdAt
  };
}

function clamp(min: number, max: number, value: number): number {
  return Math.max(min, Math.min(max, value));
}

function mergeThresholdAdjustment(input: { verdict: SkillForgeFeedbackVerdict; reasonCode?: string }): number {
  const reason = normalizeText(input.reasonCode ?? "");
  let adjustment = 0;
  if (input.verdict === "rejected_duplicate") adjustment -= 0.02;
  if (/(duplicate|missed[- ]?merge|merge[- ]?miss|should[- ]?merge|too[- ]?split)/.test(reason)) adjustment -= 0.01;
  if (/(false[- ]?positive|too[- ]?broad|wrong[- ]?skill|not[- ]?similar|bad[- ]?merge)/.test(reason)) adjustment += 0.01;
  return adjustment;
}

export function skillForgeFeedbackVerdictForDismissalReason(reasonCode: string | undefined): SkillForgeFeedbackVerdict {
  const reason = normalizeText(reasonCode ?? "");
  if (/(duplicate|missed[- ]?merge|merge[- ]?miss|should[- ]?merge|too[- ]?split)/.test(reason)) {
    return "rejected_duplicate";
  }
  if (/(ignore|irrelevant|not[- ]?useful|no[- ]?skill|no_skill|nothing[- ]?durable|not[- ]?durable)/.test(reason)) {
    return "ignored";
  }
  // wave2-0924 review finding 5: an environment or tooling failure says nothing about whether the
  // signal that raised the recommendation was a good one. "ignored" keeps the signal's weight where
  // it is; "rejected" would down-weight it for a missing binary on one host.
  if (/(environment[- ]?(only|condition|cause|failure|issue)|env[- ]?only|tooling[- ]?failure)/.test(reason)) {
    return "ignored";
  }
  return "rejected";
}

export function applySkillForgeFeedback(input: {
  workspaceId: UUID;
  projectId?: UUID;
  signalKind: SkillForgeSignal["kind"];
  verdict: SkillForgeFeedbackVerdict;
  clusterId?: UUID;
  candidateId?: UUID;
  reasonCode?: string;
  weights?: Record<SkillForgeSignal["kind"], number>;
  mergeThreshold?: number;
  observedLift?: number;
  now?: string;
  tuning?: HubTuning;
}): { feedback: SkillForgeFeedback; weights: Record<SkillForgeSignal["kind"], number>; mergeThreshold: number; promptExemplars: string[] } {
  const weights = { ...(input.weights ?? defaultSkillForgeSignalWeightsForTuning(input.tuning)) };
  const oldWeight = weights[input.signalKind];
  const observedLift =
    input.observedLift ??
    (input.verdict === "approved" || input.verdict === "patched"
      ? knobNumber("skillForge.feedbackApprovedObservedLift", input.tuning)
      : input.verdict === "rejected" || input.verdict === "rejected_duplicate"
        ? knobNumber("skillForge.feedbackRejectedObservedLift", input.tuning)
        : oldWeight);
  const newWeight = clamp(
    knobNumber("skillForge.feedbackWeightMin", input.tuning),
    knobNumber("skillForge.feedbackWeightMax", input.tuning),
    knobNumber("skillForge.feedbackOldWeightEma", input.tuning) * oldWeight +
      knobNumber("skillForge.feedbackObservedLiftEma", input.tuning) * observedLift
  );
  weights[input.signalKind] = Number(newWeight.toFixed(4));
  const mergeThreshold = Number(clamp(
    knobNumber("skillForge.feedbackMergeThresholdMin", input.tuning),
    skillForgeDuplicateSimilarityThreshold(input.tuning),
    (input.mergeThreshold ?? skillForgeMergeCandidateThreshold(input.tuning)) + mergeThresholdAdjustment(input)
  ).toFixed(4));

  const feedback: SkillForgeFeedback = {
    id: randomUUID(),
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    scope: input.projectId ? "project" : "global",
    clusterId: input.clusterId,
    candidateId: input.candidateId,
    signalKind: input.signalKind,
    verdict: input.verdict,
    oldWeight,
    newWeight: weights[input.signalKind],
    mergeThreshold,
    reasonCode: input.reasonCode,
    createdAt: input.now ?? new Date().toISOString(),
    metadata: {
      formula: "clamp(skillForge.feedbackWeightMin, skillForge.feedbackWeightMax, old_weight_ema*old_weight + observed_lift_ema*observed_lift)"
    }
  };

  return {
    feedback,
    weights,
    mergeThreshold,
    promptExemplars: input.reasonCode ? [input.reasonCode] : []
  };
}
