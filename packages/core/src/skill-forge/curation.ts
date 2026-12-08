import {
  cosineSimilarity,
  defaultSkillForgeEmbeddingProvider,
  resolveSkillForgeDedupThresholds,
  type SkillForgeEmbeddingProvider
} from "./embeddings.js";
import { inScope } from "./internal.js";
import { effectivenessScore } from "./usage.js";
import { AUTO_CURATION_ORIGINS } from "../skill-promotion-policy.js";
import { isoInstantToEpochMs } from "../iso-instant.js";
import type {
  AgentCreatedSkillLifecycle,
  HubDataset,
  SkillCurationAction,
  SkillCurationPlan,
  SkillUsageRecord,
  UUID
} from "../types.js";
import type { HubTuning } from "../tuning/types.js";

export interface SkillCurationInput {
  dataset: HubDataset;
  workspaceId: UUID;
  projectId?: UUID;
  now?: string;
  staleAfterDays?: number;
  archiveAfterDays?: number;
  embeddingProvider?: SkillForgeEmbeddingProvider;
  tuning?: HubTuning;
}

function synthesizeUsage(dataset: HubDataset, workspaceId: UUID, projectId?: UUID): SkillUsageRecord[] {
  const existing = dataset.skillUsage.filter((item) => inScope(item, workspaceId, projectId));
  const existingSkillIds = new Set(existing.map((item) => item.skillId));
  const missing: SkillUsageRecord[] = dataset.skills.filter((skill) => inScope(skill, workspaceId, projectId) && !existingSkillIds.has(skill.id)).map((skill) => ({
    id: `usage_${skill.id}`,
    workspaceId: skill.workspaceId,
    projectId: skill.projectId,
    scope: skill.scope,
    skillId: skill.id,
    name: skill.name,
    origin: skill.origin,
    // A retired skill (archived, or deprecated by a merge) is synthesized as archived so a missing
    // usage row can never make it a stale-marking or merge candidate again.
    lifecycleState: skill.status === "archived" || skill.status === "deprecated" ? "archived" : "active",
    agentCreated: AUTO_CURATION_ORIGINS.some((origin) => origin === skill.origin),
    pinned: skill.origin === "human" || skill.origin === "hub-provided",
    viewCount: 0,
    useCount: 0,
    patchCount: 0,
    createdAt: skill.createdAt,
    updatedAt: skill.updatedAt
  }));
  return [...existing, ...missing];
}

function isAutoTransitionEligible(record: Pick<SkillUsageRecord, "agentCreated" | "origin">): boolean {
  return record.agentCreated === true && AUTO_CURATION_ORIGINS.some((origin) => origin === record.origin);
}

function daysSince(now: number, iso?: string): number {
  if (!iso) return Number.POSITIVE_INFINITY;
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return Number.POSITIVE_INFINITY;
  return Math.max(0, (now - parsed) / 86_400_000);
}

function lowEffectivenessReason(record: SkillUsageRecord): string | undefined {
  const outcomes = record.outcomes;
  if (!outcomes) return undefined;
  if ((outcomes.misled ?? 0) < 2 && (outcomes.stale ?? 0) < 1) return undefined;
  return `low-effectiveness: recorded outcomes indicate this skill needs review (score ${effectivenessScore(record).toFixed(2)}, misled ${outcomes.misled ?? 0}, stale ${outcomes.stale ?? 0}).`;
}

function lifecycleActionFor(record: SkillUsageRecord, nowMs: number, staleAfterDays: number, archiveAfterDays: number): SkillCurationAction {
  if (!isAutoTransitionEligible(record)) {
    return {
      type: "keep",
      skillId: record.skillId,
      skillName: record.name,
      reason: "Only background-review and gardener-authored skills are automatically transitioned; foreground agent, human, imported, and hub-provided skills stay review-only.",
      requiresApproval: false
    };
  }
  if (record.pinned || record.lifecycleState === "pinned") {
    return {
      type: "keep",
      skillId: record.skillId,
      skillName: record.name,
      reason: "Pinned skills are explicitly protected from automatic stale/archive transitions.",
      requiresApproval: false
    };
  }
  const lastActivity = record.lastUsedAt ?? record.lastPatchedAt ?? record.lastViewedAt ?? record.updatedAt ?? record.createdAt;
  const age = daysSince(nowMs, lastActivity);
  if (record.lifecycleState === "stale" && age >= archiveAfterDays) {
    return {
      type: "archive",
      skillId: record.skillId,
      skillName: record.name,
      reason: `Agent-created skill has been stale for ${Number.isFinite(age) ? Math.floor(age) : "unknown"} days; archive is reversible and never deletes the files.`,
      requiresApproval: true
    };
  }
  const lowEffectiveness = lowEffectivenessReason(record);
  if (lowEffectiveness) {
    return {
      type: record.lifecycleState === "active" ? "mark-stale" : "keep",
      skillId: record.skillId,
      skillName: record.name,
      reason: lowEffectiveness,
      requiresApproval: false
    };
  }
  if (record.lifecycleState === "active" && age >= staleAfterDays) {
    return {
      type: "mark-stale",
      skillId: record.skillId,
      skillName: record.name,
      reason: `Agent-created skill has no recorded activity for ${Number.isFinite(age) ? Math.floor(age) : "unknown"} days.`,
      requiresApproval: false
    };
  }
  return {
    type: "keep",
    skillId: record.skillId,
    skillName: record.name,
    reason: "Skill remains recently active or already archived.",
    requiresApproval: false
  };
}

function mergeActions(
  records: SkillUsageRecord[],
  embeddingProvider: SkillForgeEmbeddingProvider,
  mergeCandidateThreshold: number
): SkillCurationAction[] {
  const eligible = records.filter((item) => isAutoTransitionEligible(item) && !item.pinned && item.lifecycleState !== "pinned" && item.lifecycleState !== "archived");
  const actions: SkillCurationAction[] = [];
  const used = new Set<UUID>();
  const embeddings = new Map<UUID, number[]>();
  const embeddingFor = (record: SkillUsageRecord): number[] => {
    const existing = embeddings.get(record.skillId);
    if (existing) return existing;
    const embedding = embeddingProvider.embedText(record.name);
    embeddings.set(record.skillId, embedding);
    return embedding;
  };
  for (const seed of eligible) {
    if (used.has(seed.skillId)) continue;
    const seedEmbedding = embeddingFor(seed);
    const group = eligible.filter((record) => {
      if (used.has(record.skillId)) return false;
      if (record.skillId === seed.skillId) return true;
      return cosineSimilarity(seedEmbedding, embeddingFor(record)) >= mergeCandidateThreshold;
    });
    if (group.length < 2) continue;
    const target = group.slice().sort((left, right) => {
      const rightTotal = (Number.isFinite(right.useCount) ? right.useCount : 0) + (Number.isFinite(right.patchCount) ? right.patchCount : 0);
      const leftTotal = (Number.isFinite(left.useCount) ? left.useCount : 0) + (Number.isFinite(left.patchCount) ? left.patchCount : 0);
      return rightTotal - leftTotal;
    })[0];
    if (!target) continue;
    used.add(target.skillId);
    for (const record of group) {
      if (record.skillId === target.skillId) continue;
      // The group was gathered by similarity to the SEED, and the target is its best-used member,
      // which need not be the seed. Each source is therefore judged again against the skill it
      // would actually be merged into: a pair under the threshold is not proposed (the reason
      // below would be untrue), and that source stays free to seed or join a later group. The
      // seed itself always qualifies, so a group that named a target proposes at least one merge.
      const similarity = cosineSimilarity(embeddingFor(record), embeddingFor(target));
      if (similarity < mergeCandidateThreshold) continue;
      used.add(record.skillId);
      actions.push({
        type: "merge-into-umbrella",
        skillId: record.skillId,
        skillName: record.name,
        targetSkillId: target.skillId,
        targetSkillName: target.name,
        reason: `Embedding similarity ${similarity.toFixed(2)} crossed the merge-candidate threshold; merge details into the best-used umbrella skill instead of keeping duplicates.`,
        requiresApproval: true
      });
    }
  }
  return actions;
}

// A non-positive window makes every age pass its threshold (0 days old is already "stale"), and a
// NaN one makes none pass, so either silently turns the plan into "mark everything" or "keep everything".
function requirePositiveDays(value: number, field: string): number {
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`Skill curation ${field} must be a positive, finite number of days; got ${String(value)}.`);
  }
  return value;
}

export function planSkillCuration(input: SkillCurationInput): SkillCurationPlan {
  const staleAfterDays = requirePositiveDays(input.staleAfterDays ?? 30, "staleAfterDays");
  const archiveAfterDays = requirePositiveDays(input.archiveAfterDays ?? 90, "archiveAfterDays");
  const now = isoInstantToEpochMs(input.now ?? new Date().toISOString());
  if (now === null) throw new Error("Skill curation now must be a strict ISO-8601 instant.");
  const usage = synthesizeUsage(input.dataset, input.workspaceId, input.projectId);
  const lifecycleActions = usage.map((record) => lifecycleActionFor(record, now, staleAfterDays, archiveAfterDays));
  const mergeCandidates = mergeActions(
    usage,
    input.embeddingProvider ?? defaultSkillForgeEmbeddingProvider,
    resolveSkillForgeDedupThresholds(input.tuning).mergeCandidate
  );
  const actions = [...lifecycleActions, ...mergeCandidates];

  return {
    generatedAt: new Date().toISOString(),
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actions,
    summary: {
      agentCreated: usage.filter((item) => item.agentCreated).length,
      pinned: usage.filter((item) => item.pinned || item.lifecycleState === "pinned").length,
      stale: actions.filter((item) => item.type === "mark-stale").length,
      archive: actions.filter((item) => item.type === "archive").length,
      mergeCandidates: mergeCandidates.length
    },
    policy: {
      humanAuthoredSkillsUntouched: true,
      pinnedUntouched: true,
      deleteNeverAutomatic: true,
      autoTransitionOrigins: [...AUTO_CURATION_ORIGINS],
      staleAfterDays,
      archiveAfterDays
    }
  };
}

export function describeSkillLifecycle(state: AgentCreatedSkillLifecycle): string {
  switch (state) {
    case "active":
      return "Available for use and eligible for patching.";
    case "stale":
      return "Still available, but should be reviewed before future promotion.";
    case "archived":
      return "Hidden from normal agent context; recoverable through curation history.";
    case "pinned":
      return "Protected from automatic stale/archive transitions.";
  }
}
