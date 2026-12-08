import { applyGovernedPolicyPosture, type PolicyEngine, type PolicyEvaluationResult } from "../policy.js";
import { evaluateScopedToolPolicy } from "../trust-presets.js";
import type { AgentSurface, HubDataset, SeatRole, ToolCatalogEntry, UUID } from "../types.js";

export interface GovernedToolPolicyInput {
  dataset: HubDataset;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  actorRole?: SeatRole;
  surface: AgentSurface;
  sessionId?: UUID;
  tool: ToolCatalogEntry;
  context: Record<string, boolean | number | string | null>;
  engine?: PolicyEngine;
  activeYolo: boolean;
}

export interface GovernedToolPolicyEvaluation {
  policy: PolicyEvaluationResult;
  yoloRecommendedDecision?: "block" | "needs_approval";
  authoredRuleIds: string[];
}

/**
 * The execute decision the governed invoke takes for one tool identity. The
 * orchestrator and every caller that must predict it (the mirror memory outbox admission and
 * its replay pre-check) share this one evaluator, so a prediction cannot drift from the gate.
 */
export function evaluateGovernedToolPolicy(input: GovernedToolPolicyInput): GovernedToolPolicyEvaluation {
  const { policy: rawPolicy, authoredRuleIds } = evaluateScopedToolPolicy({ ...input, approvalPresent: false });
  const policy = applyGovernedPolicyPosture(rawPolicy, input.activeYolo);
  return {
    policy,
    yoloRecommendedDecision: input.activeYolo && rawPolicy.decision !== "allow" ? rawPolicy.decision : undefined,
    authoredRuleIds
  };
}
