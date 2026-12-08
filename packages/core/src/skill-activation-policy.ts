import type { AgentSurface, HubDataset, SkillStatus, UUID } from "./types.js";
import type { AgentHarnessProfile } from "./types/runtime-state.js";

export type SkillActivationMode = "autonomous" | "manual-review";

export interface SkillActivationPolicy {
  mode: SkillActivationMode;
  source: "harness-profile" | "workspace-settings" | "default";
  harnessProfileId?: UUID;
  reason: string;
}

export function coerceSkillActivationMode(value: unknown): SkillActivationMode | undefined {
  return value === "autonomous" || value === "manual-review" ? value : undefined;
}

function actorSurface(dataset: HubDataset, actorId?: UUID): AgentSurface | undefined {
  return actorId ? dataset.actors.find((actor) => actor.id === actorId)?.surface : undefined;
}

function profileInScope(profile: AgentHarnessProfile, input: { workspaceId: UUID; projectId?: UUID; surface?: AgentSurface }): boolean {
  if (!profile.enabled) return false;
  if (profile.workspaceId !== input.workspaceId) return false;
  if (profile.scope === "project" && profile.projectId !== input.projectId) return false;
  if (profile.surface !== "all" && input.surface && profile.surface !== input.surface) return false;
  if (profile.surface !== "all" && !input.surface) return false;
  return true;
}

function selectHarnessProfile(dataset: HubDataset, input: { workspaceId: UUID; projectId?: UUID; surface?: AgentSurface }): AgentHarnessProfile | undefined {
  return dataset.harnessProfiles
    .filter((profile) => profileInScope(profile, input))
    .sort((left, right) => {
      const scopeRank = (profile: AgentHarnessProfile) => (profile.scope === "project" ? 0 : 1);
      const surfaceRank = (profile: AgentHarnessProfile) => (profile.surface === "all" ? 1 : 0);
      return (
        scopeRank(left) - scopeRank(right) ||
        surfaceRank(left) - surfaceRank(right) ||
        Date.parse(right.updatedAt) - Date.parse(left.updatedAt) ||
        left.id.localeCompare(right.id)
      );
    })[0];
}

function workspaceSettingMode(dataset: HubDataset, workspaceId: UUID): SkillActivationMode | undefined {
  const workspace = dataset.workspaces.find((item) => item.id === workspaceId);
  const raw = workspace?.settings?.skillForge;
  const config = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : undefined;
  return coerceSkillActivationMode(config?.activationMode);
}

export function resolveSkillActivationPolicy(
  dataset: HubDataset,
  input: { workspaceId: UUID; projectId?: UUID; actorId?: UUID; surface?: AgentSurface }
): SkillActivationPolicy {
  const surface = input.surface ?? actorSurface(dataset, input.actorId);
  const profile = selectHarnessProfile(dataset, { workspaceId: input.workspaceId, projectId: input.projectId, surface });
  const profileMode = coerceSkillActivationMode(profile?.rules.skillActivationMode);
  if (profileMode) {
    return {
      mode: profileMode,
      source: "harness-profile",
      harnessProfileId: profile?.id,
      reason: `Harness profile ${profile?.id} sets skillActivationMode=${profileMode}.`
    };
  }

  const settingsMode = workspaceSettingMode(dataset, input.workspaceId);
  if (settingsMode) {
    return {
      mode: settingsMode,
      source: "workspace-settings",
      reason: `Workspace settings set skillForge.activationMode=${settingsMode}.`
    };
  }

  return {
    mode: "manual-review",
    source: "default",
    reason: "Default skill activation is staged; set skillForge.activationMode=autonomous to activate authored skills automatically."
  };
}

export function skillStatusForPolicy(input: { policy: SkillActivationPolicy; hasAuthoredBody: boolean }): SkillStatus {
  return input.policy.mode === "autonomous" && input.hasAuthoredBody ? "active" : "candidate";
}
