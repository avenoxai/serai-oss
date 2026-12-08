import { effectivenessScore, skillHintOfferStats } from "./skill-forge/usage.js";
import { knobNumber } from "./tuning/accessors.js";
import type { HubTuning } from "./tuning/types.js";
import type { SkillCandidate, SkillUsageRecord } from "./types.js";

const MS_PER_DAY = 24 * 60 * 60 * 1000;

export interface SkillRankingSignals {
  skillId: string;
  relevanceScore: number;
  effectivenessScore: number;
  recencyScore: number;
  importanceScore: number;
  useScore: number;
  useCount: number;
  hardDeranked: boolean;
  /** ctx-audit-v1 P4b: bounded multiplier (1 = no derate) for the hinted-but-ignored signal. */
  hintIgnoreDerate: number;
  blendedScore: number;
  lastActivityAt?: string;
}

export interface SkillRankingInput {
  skill: SkillCandidate;
  usage?: SkillUsageRecord;
  relevanceScore?: number;
  tuning?: HubTuning;
  now?: string | Date;
}

export interface SkillOutcomeStats {
  helped: number;
  neutral: number;
  misled: number;
  stale: number;
  nonNeutral: number;
  total: number;
}

type SkillOutcomeCounts = NonNullable<SkillUsageRecord["outcomes"]>;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function numericValue(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

function parseTime(value: string | Date | undefined): number | undefined {
  if (!value) return undefined;
  const parsed = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function metadataNamespace(skill: SkillCandidate): Record<string, unknown> | undefined {
  const metadata = asRecord(skill.metadata);
  return asRecord(metadata?.serai) ?? metadata;
}

export function skillOutcomeStats(usage?: SkillUsageRecord): SkillOutcomeStats {
  const outcomes: Partial<SkillOutcomeCounts> = usage?.outcomes ?? {};
  const helped = Math.max(0, outcomes.helped ?? 0);
  const neutral = Math.max(0, outcomes.neutral ?? 0);
  const misled = Math.max(0, outcomes.misled ?? 0);
  const stale = Math.max(0, outcomes.stale ?? 0);
  const nonNeutral = helped + misled + stale;
  return {
    helped,
    neutral,
    misled,
    stale,
    nonNeutral,
    total: nonNeutral + neutral
  };
}

export function skillImportanceValue(skill: SkillCandidate): number {
  const metadata = metadataNamespace(skill);
  const manifest = asRecord(skill.draftManifest);
  const raw = numericValue(metadata?.importance) ?? numericValue(manifest?.importance);
  return Math.max(1, Math.min(10, raw ?? 5));
}

export function skillImportanceScore(skill: SkillCandidate): number {
  return (skillImportanceValue(skill) - 1) / 9;
}

export function skillAuthoredAt(skill: SkillCandidate): string | undefined {
  const metadata = metadataNamespace(skill);
  return stringValue(metadata?.authoredOn) ??
    stringValue(metadata?.authoredAt) ??
    stringValue(asRecord(skill.draftManifest)?.authoredOn) ??
    skill.createdAt;
}

export function skillLastActivityAt(skill: SkillCandidate, usage?: SkillUsageRecord): string | undefined {
  return usage?.lastUsedAt ??
    usage?.lastPatchedAt ??
    usage?.lastViewedAt ??
    skillAuthoredAt(skill) ??
    skill.updatedAt ??
    skill.createdAt;
}

export function skillRecencyScore(input: Pick<SkillRankingInput, "skill" | "usage" | "tuning" | "now">): number {
  const nowMs = parseTime(input.now);
  const activityAt = skillLastActivityAt(input.skill, input.usage);
  const activityMs = parseTime(activityAt);
  if (nowMs === undefined || activityMs === undefined) return 0.5;
  if (activityMs >= nowMs) return 1;
  const halfLifeDays = Math.max(1, knobNumber("retrieval.recencyHalfLifeDays.skills", input.tuning));
  return clamp01(Math.pow(0.5, (nowMs - activityMs) / MS_PER_DAY / halfLifeDays));
}

function skillUseScore(usage?: SkillUsageRecord): number {
  if (!usage || usage.useCount <= 0) return 0;
  return clamp01(1 - Math.pow(0.5, usage.useCount / 12));
}

/**
 * ctx-audit-v1 P4b — the bounded ignore-ratio derate. A skill offered in prompt hints
 * many times and rarely loaded accrues a hintIgnoredCount/hintOfferCount ratio; the
 * ranker multiplies its blended score by (1 - derateMax * ratio). It stays inert until
 * `skillForge.hintIgnoredMinOffers` offers accrue (a couple of skips are noise), and is
 * bounded by `skillForge.hintIgnoredDerateMax` so a popular-but-niche skill is nudged
 * down but never nuked. Returns 1 (no derate) when disabled, below threshold, or clean.
 */
export function skillHintIgnoreDerate(usage: SkillUsageRecord | undefined, tuning?: HubTuning): number {
  if (!usage) return 1;
  const { offers, ignored } = skillHintOfferStats(usage);
  const minOffers = Math.max(1, knobNumber("skillForge.hintIgnoredMinOffers", tuning));
  if (offers < minOffers || offers <= 0) return 1;
  const ratio = clamp01(ignored / offers);
  const derateMax = Math.max(0, Math.min(1, knobNumber("skillForge.hintIgnoredDerateMax", tuning)));
  return 1 - derateMax * ratio;
}

export function isSkillHardDeranked(usage: SkillUsageRecord | undefined, tuning?: HubTuning, now?: string | Date): boolean {
  if (!usage) return false;
  const stats = skillOutcomeStats(usage);
  return stats.nonNeutral >= knobNumber("skillForge.outcomeMinNonNeutral", tuning) &&
    effectivenessScore(usage, tuning, { now }) < knobNumber("skillForge.outcomeHardDerankThreshold", tuning);
}

export function skillRankingSignals(input: SkillRankingInput): SkillRankingSignals {
  const relevanceScore = clamp01(input.relevanceScore ?? 0);
  const effectiveness = input.usage
    ? effectivenessScore(input.usage, input.tuning, { now: input.now })
    : knobNumber("skillForge.defaultEffectiveness", input.tuning);
  const hardDeranked = isSkillHardDeranked(input.usage, input.tuning, input.now);
  const recencyScore = skillRecencyScore(input);
  const importanceScore = skillImportanceScore(input.skill);
  const useScore = skillUseScore(input.usage);
  const hintIgnoreDerate = skillHintIgnoreDerate(input.usage, input.tuning);
  const structuralScore =
    relevanceScore * 0.56 +
    recencyScore * 0.18 +
    useScore * 0.18 +
    importanceScore * 0.08;
  return {
    skillId: input.skill.id,
    relevanceScore,
    effectivenessScore: effectiveness,
    recencyScore,
    importanceScore,
    useScore,
    useCount: input.usage?.useCount ?? 0,
    hardDeranked,
    hintIgnoreDerate,
    blendedScore: hardDeranked ? 0 : effectiveness * structuralScore * hintIgnoreDerate,
    lastActivityAt: skillLastActivityAt(input.skill, input.usage)
  };
}

export function compareSkillRankingSignals(left: SkillRankingSignals, right: SkillRankingSignals): number {
  if (left.hardDeranked !== right.hardDeranked) return left.hardDeranked ? 1 : -1;
  if (right.blendedScore !== left.blendedScore) return right.blendedScore - left.blendedScore;
  if (right.effectivenessScore !== left.effectivenessScore) return right.effectivenessScore - left.effectivenessScore;
  if (right.useCount !== left.useCount) return right.useCount - left.useCount;
  const leftTime = parseTime(left.lastActivityAt) ?? 0;
  const rightTime = parseTime(right.lastActivityAt) ?? 0;
  if (rightTime !== leftTime) return rightTime - leftTime;
  return 0;
}
