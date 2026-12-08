import { slugifySkillName } from "@serai/core/hook";
import type { HarnessPreToolDecision, HubDataset, SkillCandidate, UUID } from "@serai/core";

export const HERMES_CURATOR_TRANSITION_TOOL = "hermes.curator.transition";

export type HermesCuratorTransitionAction = "mark-stale" | "reactivate" | "archive";

export interface HermesCuratorTransitionDecision {
  permission: HarnessPreToolDecision["permission"];
  category: HarnessPreToolDecision["category"];
  reason: string;
  transitionId?: string;
  action?: HermesCuratorTransitionAction;
  candidateId?: UUID;
  skillName?: string;
}

interface DecideHermesCuratorTransitionInput {
  dataset: HubDataset;
  workspaceId: UUID;
  projectId?: UUID;
  transition: unknown;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

export function hasHermesNativeLifecycleCustody(skill: SkillCandidate): boolean {
  return record(skill.evidence)?.lifecycleAuthority === "hermes-native";
}

function matchingCandidates(
  dataset: HubDataset,
  workspaceId: UUID,
  projectId: UUID | undefined,
  slug: string
): SkillCandidate[] {
  const scoped = dataset.skills.filter((skill) =>
    skill.workspaceId === workspaceId && slugifySkillName(skill.name) === slug
  );
  if (!projectId) return scoped.filter((skill) => skill.scope === "global" || !skill.projectId);
  const projectMatches = scoped.filter((skill) => skill.projectId === projectId);
  if (projectMatches.length > 0) return projectMatches;
  return scoped.filter((skill) => skill.scope === "global" || !skill.projectId);
}

function deny(reason: string, metadata: Partial<HermesCuratorTransitionDecision> = {}): HermesCuratorTransitionDecision {
  return { permission: "deny", category: "governed-block", reason, ...metadata };
}

export function decideHermesCuratorTransition(
  input: DecideHermesCuratorTransitionInput
): HermesCuratorTransitionDecision {
  const transition = record(input.transition);
  const transitionId = typeof transition?.transition_id === "string" ? transition.transition_id.trim() : "";
  const skillName = typeof transition?.skill_name === "string" ? transition.skill_name.trim() : "";
  const slug = slugifySkillName(skillName);
  const action = transition?.action;
  const validAction: HermesCuratorTransitionAction | undefined = action === "mark-stale" || action === "reactivate" || action === "archive"
    ? action as HermesCuratorTransitionAction
    : undefined;
  if (!transitionId || transitionId.length > 256 || !skillName || !slug || skillName.includes("/") || !validAction) {
    return deny("Malformed or unsupported Hermes Curator transition.");
  }

  const metadata: Pick<HermesCuratorTransitionDecision, "transitionId" | "action" | "skillName"> = {
    transitionId,
    action: validAction,
    skillName
  };
  const candidates = matchingCandidates(input.dataset, input.workspaceId, input.projectId, slug);
  if (candidates.length > 1) {
    return deny("Multiple scoped canonical skills match the Hermes Curator transition.", metadata);
  }
  const candidate = candidates[0];
  if (candidate && !hasHermesNativeLifecycleCustody(candidate)) {
    return deny("The matching canonical skill is not in Hermes-native lifecycle custody.", {
      ...metadata,
      candidateId: candidate.id
    });
  }
  if (candidate?.metadata?.pinned === true) {
    return deny("Pinned skills cannot be transitioned by the Hermes Curator.", {
      ...metadata,
      candidateId: candidate.id
    });
  }

  if (validAction !== "archive") {
    return {
      permission: "allow",
      category: "governed-allow",
      reason: "Serai recorded the non-destructive Hermes lifecycle telemetry; Hermes remains the mutator.",
      ...metadata,
      candidateId: candidate?.id
    };
  }

  if (!candidate) {
    return {
      permission: "ask",
      category: "governed-needs-approval",
      reason: "Archive deferred until the skill is represented by one exact Hermes-native Serai candidate.",
      ...metadata
    };
  }
  if (candidate.status === "archived" || candidate.status === "deprecated") {
    return {
      permission: "allow",
      category: "governed-allow",
      reason: `Serai lifecycle already decided ${candidate.status}; Hermes may apply the reversible local archive.`,
      ...metadata,
      candidateId: candidate.id
    };
  }
  return {
    permission: "ask",
    category: "governed-needs-approval",
    reason: "Archive deferred pending the existing Serai lifecycle decision.",
    ...metadata,
    candidateId: candidate.id
  };
}
