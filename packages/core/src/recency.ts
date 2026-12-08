import { knobNumber } from "./tuning/accessors.js";
import type { HubTuning } from "./tuning/types.js";
import type { RetrievalSourceKind } from "./types.js";

export type RecencyMode = "exponential" | "relative_capped";

export interface RecencyConfig {
  mode: RecencyMode;
  halfLifeDays?: number;
  floor?: number;
  strength?: number;
  maxBoost?: number;
}

// Half-life defaults are HubTuning knobs (bench B3 top-15); the P2.A6 per-workspace
// setting still overrides half-life on top of these. Floor/strength stay code
// constants by the P2.A6 ruling — only half-life is tunable.
export const RECENCY_CONFIGS: Record<RetrievalSourceKind, RecencyConfig> = {
  receipts: { mode: "exponential", halfLifeDays: knobNumber("retrieval.recencyHalfLifeDays.receipts"), floor: 0.08, strength: 1.4 },
  chats: { mode: "exponential", halfLifeDays: knobNumber("retrieval.recencyHalfLifeDays.chats"), floor: 0.15, strength: 1.0 },
  docs: { mode: "exponential", halfLifeDays: knobNumber("retrieval.recencyHalfLifeDays.docs"), floor: 0.75, strength: 0.35 },
  repo_code: { mode: "relative_capped", maxBoost: knobNumber("retrieval.recencyRepoCodeMaxBoost") },
  memories: { mode: "exponential", halfLifeDays: knobNumber("retrieval.recencyHalfLifeDays.memories"), floor: 0.45, strength: 0.5 },
  skills: { mode: "exponential", halfLifeDays: knobNumber("retrieval.recencyHalfLifeDays.skills"), floor: 0.55, strength: 0.35 },
  tools: { mode: "exponential", halfLifeDays: knobNumber("retrieval.recencyHalfLifeDays.tools"), floor: 0.55, strength: 0.35 }
};

export interface FinalRetrievalScoreInput {
  sourceKind: RetrievalSourceKind;
  fusedRelevance: number;
  ageDays?: number;
  recencyPercentile?: number;
  // P2.A6: per-workspace half-life override (workspaces.settings.retrieval). Only the
  // half-life is tunable; floor/strength stay the source-kind defaults, and the
  // relative_capped mode (repo_code) has no half-life to override.
  halfLifeDaysOverride?: number;
}

export function recencyFactor(config: RecencyConfig, ageDays: number): number {
  if (config.mode !== "exponential") return 1;
  const halfLife = config.halfLifeDays ?? 1;
  const floor = config.floor ?? 0;
  const decay = Math.pow(0.5, Math.max(0, ageDays) / halfLife);
  return floor + (1 - floor) * decay;
}

export function finalRetrievalScore(input: FinalRetrievalScoreInput, tuning?: HubTuning): number {
  // RECENCY_CONFIGS holds the default knob values, read once at load. A caller that ranks under
  // another tuning snapshot (a workspace's resolved tuning, a replay candidate) passes it here so
  // the half-life and the repo-code boost come from that snapshot, like every other ranking knob.
  const defaults = RECENCY_CONFIGS[input.sourceKind];
  const config: RecencyConfig = tuning === undefined
    ? defaults
    : defaults.mode === "relative_capped"
      ? { ...defaults, maxBoost: knobNumber("retrieval.recencyRepoCodeMaxBoost", tuning) }
      : { ...defaults, halfLifeDays: knobNumber(`retrieval.recencyHalfLifeDays.${input.sourceKind}`, tuning) };
  if (config.mode === "relative_capped") {
    return input.fusedRelevance * (1 + (config.maxBoost ?? 0.06) * Math.max(0, Math.min(1, input.recencyPercentile ?? 0)));
  }
  const effective = input.halfLifeDaysOverride !== undefined
    ? { ...config, halfLifeDays: input.halfLifeDaysOverride }
    : config;
  const factor = recencyFactor(effective, input.ageDays ?? 0);
  return input.fusedRelevance * Math.pow(factor, effective.strength ?? 1);
}

// P2.A6: per-workspace recency tuning, parsed from the untyped workspaces.settings jsonb:
//   settings.retrieval.recencyHalfLifeDays = { receipts: 30, memories: 365, ... }
// Defensive by design — unknown kinds, non-numeric values, and out-of-range numbers are
// ignored (clamped to [1, 3650] days), so a hand-edited settings blob can never break
// retrieval, only tune it.
const MIN_HALF_LIFE_DAYS = 1;
const MAX_HALF_LIFE_DAYS = 3650;

export function workspaceRecencyHalfLifeOverrides(
  settings: Record<string, unknown> | undefined
): Partial<Record<RetrievalSourceKind, number>> {
  const retrieval = settings?.retrieval;
  if (!retrieval || typeof retrieval !== "object" || Array.isArray(retrieval)) return {};
  const raw = (retrieval as { recencyHalfLifeDays?: unknown }).recencyHalfLifeDays;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const overrides: Partial<Record<RetrievalSourceKind, number>> = {};
  for (const kind of Object.keys(RECENCY_CONFIGS) as RetrievalSourceKind[]) {
    if (RECENCY_CONFIGS[kind].mode !== "exponential") continue;
    const value = (raw as Record<string, unknown>)[kind];
    if (typeof value !== "number" || !Number.isFinite(value)) continue;
    overrides[kind] = Math.min(MAX_HALF_LIFE_DAYS, Math.max(MIN_HALF_LIFE_DAYS, value));
  }
  return overrides;
}
