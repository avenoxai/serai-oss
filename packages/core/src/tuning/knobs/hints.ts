import type { HubTuningKnob } from "../types.js";

// Owned by extraction lane 1 (hub-tuning-v1.md §5): skill/tool hint floors, limits, intent multiplier (§3.5 one shared knob).
// Consumers import accessors (knobNumber et al.), never these literals.

export const SKILL_ADVERTISEMENT_MODES = ["off", "hints", "full-index", "compact-categories"] as const;
export type SkillAdvertisementMode = (typeof SKILL_ADVERTISEMENT_MODES)[number];

export const hintsKnobs: Readonly<Record<string, HubTuningKnob<unknown>>> = Object.freeze({
  "hints.intentMultiplier": {
    value: 0.6,
    class: "T",
    mutable: true,
    bounds: { min: 0, max: 2, scale: "linear" },
    subsystem: "hints",
    rationale:
      "Shared multiplier for session-intent token matches in tool and skill hints; raises or lowers soft intent influence."
  },
  "hints.tieBreakPenalty": {
    value: 0.001,
    class: "T",
    mutable: true,
    bounds: { min: 0, max: 0.01, scale: "linear" },
    subsystem: "hints",
    rationale:
      "Small catalog-order penalty for otherwise tied hint candidates; explicit id/name tiebreaks remain deterministic."
  },
  "hints.skillDefaultLimit": {
    value: 3,
    class: "T",
    mutable: true,
    bounds: { min: 0, max: 8, scale: "linear" },
    subsystem: "hints",
    rationale:
      "Default number of skill hints in full frames; higher values increase procedural suggestions."
  },
  "hints.skillDelegateLimit": {
    value: 2,
    class: "T",
    mutable: true,
    bounds: { min: 0, max: 6, scale: "linear" },
    subsystem: "hints",
    rationale:
      "Skill hint limit for delegate frames; keeps delegated context compact."
  },
  "hints.skillInstructionExcerptMaxChars": {
    value: 700,
    class: "T",
    mutable: true,
    bounds: { min: 0, max: 2000, scale: "linear" },
    subsystem: "hints",
    rationale:
      "Maximum characters carried in each skill hint instruction excerpt; workspace overrides can shrink it without changing the global default."
  },
  "hints.toolDefaultLimit": {
    value: 8,
    class: "T",
    mutable: true,
    bounds: { min: 0, max: 16, scale: "linear" },
    subsystem: "hints",
    rationale:
      "Default number of tool hints in full frames; tunes breadth of callable capability suggestions."
  },
  "hints.toolDelegateLimit": {
    value: 4,
    class: "T",
    mutable: true,
    bounds: { min: 0, max: 12, scale: "linear" },
    subsystem: "hints",
    rationale:
      "Tool hint limit for delegate frames; balances useful routes against compact delegated context."
  },
  "hints.skillScoreFloor": {
    value: 1,
    class: "T",
    mutable: true,
    bounds: { min: 0, max: 5, scale: "linear" },
    subsystem: "hints",
    rationale:
      "Minimum score for selecting a skill hint; higher values suppress weak procedural matches."
  },
  "hints.skillDominanceRatio": {
    value: 0.65,
    class: "T",
    mutable: true,
    bounds: { min: 0, max: 1, scale: "linear" },
    subsystem: "hints",
    rationale:
      "Minimum selected skill-hint score as a fraction of the top candidate; suppresses weakly related tails when one trigger match clearly dominates."
  },
  "hints.skillEffectivenessCenter": {
    value: 0.5,
    class: "T",
    mutable: true,
    bounds: { min: 0.25, max: 0.75, scale: "linear" },
    subsystem: "hints",
    rationale:
      "Center point for skill outcome effectiveness; values above center lift, below center derank."
  },
  "hints.skillEffectivenessSpread": {
    value: 2,
    class: "T",
    mutable: true,
    bounds: { min: 0, max: 5, scale: "linear" },
    subsystem: "hints",
    rationale:
      "Multiplier converting skill outcome effectiveness into hint score weight."
  },
  "hints.skillRetrievalBoost": {
    value: 2,
    class: "T",
    mutable: true,
    bounds: { min: 0, max: 8, scale: "linear" },
    subsystem: "hints",
    rationale:
      "Boost applied to a skill hint's normalized retrieval (semantic) score, bridging the lexical/embedding split-brain (skill-system-research-v1 Gap S6) so a paraphrased task surfaces skills the retrieval arm ranked highly even with zero token overlap; 0 restores lexical-only skill-hint selection."
  },
  "hints.toolRetrievalBoost": {
    value: 4,
    class: "T",
    mutable: true,
    bounds: { min: 0, max: 10, scale: "linear" },
    subsystem: "hints",
    rationale:
      "Boost for tool hints already surfaced by retrieval; keeps retrieved tools ahead of weak text matches."
  },
  "hints.toolScoreFloor": {
    value: 0,
    class: "T",
    mutable: true,
    bounds: { min: -1, max: 5, scale: "linear" },
    subsystem: "hints",
    rationale:
      "Minimum non-core tool-hint score; filters weak catalog-order tails while always allowing core hub route helpers."
  },
  "hints.toolConflictPenalty": {
    value: 5,
    class: "T",
    mutable: true,
    bounds: { min: 0, max: 10, scale: "linear" },
    subsystem: "hints",
    rationale:
      "Penalty for tool action families that conflict with the task intent, such as refund tasks versus dispute-evidence tools."
  },
  "hints.toolReadRiskAdjustment": {
    value: 0.25,
    class: "T",
    mutable: true,
    bounds: { min: 0, max: 1, scale: "linear" },
    subsystem: "hints",
    rationale:
      "Positive adjustment for read-only tools; nudges safer tools upward when otherwise comparable."
  },
  "hints.toolApprovalRiskAdjustment": {
    value: -0.1,
    class: "T",
    mutable: true,
    bounds: { min: -1, max: 0, scale: "linear" },
    subsystem: "hints",
    rationale:
      "Adjustment for approval-gated tools; mildly deranks risky routes without hiding them."
  },
  "hints.skillAdvertisementMode": {
    value: "hints" satisfies SkillAdvertisementMode,
    class: "T",
    mutable: true,
    bounds: { enum: SKILL_ADVERTISEMENT_MODES },
    subsystem: "hints",
    rationale:
      "Selects the skill advertisement render shape; hints preserves the incumbent output while paired captures measure opt-in alternatives."
  },
  "hints.skillLoadContract": {
    value: "load a hinted skill when its matched terms are specific to your task; read each SKILL.md in its own call; when no hint fits, run hub skill-find --query \"<your task>\" before proceeding; if a chosen skill's local pointer is absent, run hub skill-get <slug>",
    class: "C",
    mutable: false,
    subsystem: "hints",
    rationale:
      "Human-facing copy contract for skill hint hydration; copy changes require explicit review. Reviewed change (SKR-3, 2026-09-05): the incumbent 'err on the side of loading' asked for an unpriced unconditional purchase and measured a 68.3% ignore rate on the live workspace, and no model-facing string named the catalog's search verb — so a missed hint was a dead end. The hint line now carries matched terms and a load cost, which is what makes a specificity test answerable. The added per-call reading clause bounds combined skill output while preserving that selection rule verbatim."
  }
});
