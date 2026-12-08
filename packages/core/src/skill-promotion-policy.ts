import { createReceipt, sha256 } from "./receipt.js";
import { projectSkillAttribution } from "./skill-attribution.js";
import type { HubDataset, SkillCandidate, SkillStatus, SkillUsageRecord, ToolCallReceipt, UUID, Workspace } from "./types.js";

export type SkillAutonomyMode = "off" | "recommend" | "auto_bounded";

/**
 * Origins Serai's curator may transition without foreground-author custody.
 * Custody rule L12 deliberately excludes `agent`: foreground-authored skills remain review-only
 * even though they may qualify for bounded private promotion through a separate evidence gate.
 */
export const AUTO_CURATION_ORIGINS = Object.freeze(
  ["background-review", "gardener"] as const satisfies readonly SkillCandidate["origin"][]
);

/**
 * Origins eligible for evidence-gated, seat-private autonomous promotion.
 * This is intentionally a superset of AUTO_CURATION_ORIGINS: `agent` may self-activate under
 * bounded promotion, but curation still cannot stale/archive it automatically under L12.
 */
export const AUTONOMOUS_PROMOTION_ORIGINS = Object.freeze(
  ["agent", "background-review", "gardener"] as const satisfies readonly SkillCandidate["origin"][]
);

export interface SkillPromotionGateDecision {
  allowed: boolean;
  mode: SkillAutonomyMode;
  recommendedStatus: SkillStatus;
  maxAudience: "seat-private";
  reason: string;
  evidence: {
    skillId: UUID;
    currentBodyDigest: string | null;
    positiveEvidenceScope: "current-authored-body";
    adverseEvidenceScope: "historical-validated-v2";
    origin: SkillCandidate["origin"];
    distinctPositiveSessions: number;
    helped: number;
    neutral: number;
    misled: number;
    stale: number;
    outcomeCount: number;
    positiveConfidence: number;
    hasSucceededRunAttribution: boolean;
    minDistinctPositiveSessions: number;
    promotablePositiveEventIds: UUID[];
    ignoredPositiveEventIds: UUID[];
  };
}


function coerceAutonomyMode(value: unknown): SkillAutonomyMode | undefined {
  return value === "off" || value === "recommend" || value === "auto_bounded" ? value : undefined;
}

/** Origins whose skills may self-activate under bounded autonomy (D3). */
export function isAutonomousPromotionOrigin(origin: SkillCandidate["origin"]): boolean {
  return AUTONOMOUS_PROMOTION_ORIGINS.some((eligibleOrigin) => eligibleOrigin === origin);
}

/** Narrows an arbitrary value to a SkillAutonomyMode or throws with the allowed set — the
 * single validation chokepoint the CLI verb and any settings mutator share. */
export function assertSkillAutonomyMode(value: unknown): SkillAutonomyMode {
  const mode = coerceAutonomyMode(value);
  if (!mode) {
    throw new Error(`Invalid skill autonomy mode "${String(value)}". Expected one of: off, recommend, auto_bounded.`);
  }
  return mode;
}

export function resolveSkillAutonomyMode(dataset: HubDataset, workspaceId: UUID): SkillAutonomyMode {
  const workspace = dataset.workspaces.find((item) => item.id === workspaceId);
  const raw = workspace?.settings?.skillForge;
  const config = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : undefined;
  return coerceAutonomyMode(config?.autonomyMode) ?? "off";
}

export function evaluateAutonomousSkillPromotion(input: {
  dataset: HubDataset;
  candidate: SkillCandidate;
  usage?: SkillUsageRecord;
  mode?: SkillAutonomyMode;
  minDistinctPositiveSessions?: number;
}): SkillPromotionGateDecision {
  const mode = input.mode ?? resolveSkillAutonomyMode(input.dataset, input.candidate.workspaceId);
  const minDistinctPositiveSessions = input.minDistinctPositiveSessions ?? 2;
  const attribution = projectSkillAttribution({ dataset: input.dataset, skill: input.candidate });
  const netPositive = attribution.helped > attribution.misled + attribution.stale;
  const evidence = {
    skillId: input.candidate.id,
    currentBodyDigest: attribution.currentBodyDigest,
    positiveEvidenceScope: attribution.positiveEvidenceScope,
    adverseEvidenceScope: attribution.adverseEvidenceScope,
    origin: input.candidate.origin,
    distinctPositiveSessions: attribution.distinctPositiveSessions,
    helped: attribution.helped,
    neutral: attribution.neutral,
    misled: attribution.misled,
    stale: attribution.stale,
    outcomeCount: attribution.outcomeCount,
    positiveConfidence: attribution.positiveConfidence,
    hasSucceededRunAttribution: attribution.hasSucceededRunAttribution,
    minDistinctPositiveSessions,
    promotablePositiveEventIds: attribution.promotablePositiveEventIds,
    ignoredPositiveEventIds: attribution.ignoredPositiveEventIds
  };
  const recommend = (reason: string): SkillPromotionGateDecision => ({
    allowed: false,
    mode,
    recommendedStatus: "candidate",
    maxAudience: "seat-private",
    reason,
    evidence
  });

  if (mode === "off") return recommend("Autonomous skill promotion is disabled for this workspace.");
  if (mode === "recommend") return recommend("Autonomous skill promotion is in recommend-only mode for this workspace.");
  // skills.continuous-learning.v1 D3: agents accumulate the skills they author, so the
  // foreground `agent` origin now joins the background-review/gardener lanes as eligible for
  // bounded autonomous promotion. The evidence bar and the seat-private audience cap below are
  // unchanged — only the origin gate widened. Human/imported/hub-provided stay governed.
  if (!isAutonomousPromotionOrigin(input.candidate.origin)) {
    return recommend("Only agent, background-review, and gardener lanes may use bounded autonomous promotion.");
  }
  if (attribution.distinctPositiveSessions < minDistinctPositiveSessions) {
    return recommend(`Autonomous promotion requires helped outcomes from at least ${minDistinctPositiveSessions} distinct sessions.`);
  }
  if (!attribution.hasSucceededRunAttribution) return recommend("Autonomous promotion requires at least one helped outcome tied to a succeeded run.");
  if (!netPositive || attribution.positiveConfidence <= 0.5) {
    return recommend("Autonomous promotion requires helped outcomes to beat neutral, misled, and stale evidence.");
  }
  return {
    allowed: true,
    mode,
    recommendedStatus: "active",
    maxAudience: "seat-private",
    reason: "Bounded autonomous promotion evidence is satisfied for a private skill lane.",
    evidence
  };
}

export interface WorkspaceSkillAutonomyModeStore {
  snapshot(): HubDataset;
  appendWorkspace(workspace: Workspace): Workspace;
  appendReceipt(receipt: ToolCallReceipt): ToolCallReceipt;
}

export interface ApplyWorkspaceSkillAutonomyModeInput {
  workspaceId: UUID;
  actorId: UUID;
  mode: SkillAutonomyMode | string;
  now?: string;
}

export interface WorkspaceSkillAutonomyModeResult {
  workspace: Workspace;
  autonomyMode: SkillAutonomyMode;
  previousMode: SkillAutonomyMode;
  receipt: ToolCallReceipt;
}

/**
 * skills.continuous-learning.v1 D3 — the governed mutation path for a workspace's skill
 * autonomy mode (`settings.skillForge.autonomyMode`). Symmetric to the web gardener-settings
 * PATCH that writes `settings.gardener`: it validates the mode, merges it onto the existing
 * settings (never clobbering sibling keys), persists the workspace, and writes a
 * `hub_update_workspace_skill_autonomy_mode` receipt so the flip is auditable. The hub never
 * authors a skill body here — this only records the operator's autonomy dial.
 */
export function applyWorkspaceSkillAutonomyModeOnStore(
  store: WorkspaceSkillAutonomyModeStore,
  input: ApplyWorkspaceSkillAutonomyModeInput
): WorkspaceSkillAutonomyModeResult {
  const mode = assertSkillAutonomyMode(input.mode);
  const dataset = store.snapshot();
  const workspace = dataset.workspaces.find((item) => item.id === input.workspaceId);
  if (!workspace) throw new Error(`Workspace ${input.workspaceId} not found.`);
  const previousMode = resolveSkillAutonomyMode(dataset, input.workspaceId);
  const now = input.now ?? new Date().toISOString();
  const priorSettings = workspace.settings && typeof workspace.settings === "object" && !Array.isArray(workspace.settings)
    ? workspace.settings
    : {};
  const rawSkillForge = priorSettings.skillForge;
  const priorSkillForge = rawSkillForge && typeof rawSkillForge === "object" && !Array.isArray(rawSkillForge)
    ? rawSkillForge as Record<string, unknown>
    : {};
  const nextWorkspace: Workspace = {
    ...workspace,
    settings: {
      ...priorSettings,
      skillForge: { ...priorSkillForge, autonomyMode: mode }
    }
  };
  const persisted = store.appendWorkspace(nextWorkspace);
  const receipt = store.appendReceipt(createReceipt({
    workspaceId: input.workspaceId,
    actorId: input.actorId,
    toolName: "hub_update_workspace_skill_autonomy_mode",
    riskLevel: "write",
    status: "executed",
    completedAt: now,
    input: { workspaceId: input.workspaceId, autonomyMode: mode, previousMode },
    outputHash: sha256({ workspaceId: input.workspaceId, autonomyMode: mode }),
    metadata: {
      settingsKey: "skillForge.autonomyMode",
      autonomyMode: mode,
      previousMode,
      modelAuthority: "hub-records-state-only",
      hubGeneratesSkillBody: false
    }
  }));
  return { workspace: persisted, autonomyMode: mode, previousMode, receipt };
}
