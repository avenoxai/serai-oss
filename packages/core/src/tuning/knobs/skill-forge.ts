import type { HubTuningKnob } from "../types.js";

// Owned by extraction lane 1 (hub-tuning-v1.md §5): merge/duplicate thresholds (§3.1, §3.2), forge cadence.
// Consumers import accessors (knobNumber et al.), never these literals.

export const skillForgeKnobs: Readonly<Record<string, HubTuningKnob<unknown>>> = Object.freeze({
  "skillForge.mergeCandidateThreshold": {
    value: 0.84,
    class: "T",
    mutable: true,
    bounds: { min: 0.7, max: 0.92, scale: "linear" },
    subsystem: "skillForge",
    rationale:
      "Similarity threshold for review-merge candidates; lower values merge more aggressively, higher values create more new candidates."
  },
  "skillForge.duplicateSimilarityThreshold": {
    value: 0.92,
    class: "T",
    mutable: true,
    bounds: { min: 0.84, max: 0.99, scale: "linear" },
    subsystem: "skillForge",
    rationale:
      "Similarity threshold for duplicate skills; also caps learned merge threshold so dedup and feedback remain coupled."
  },
  "skillForge.signalWeight.receiptThreshold": {
    value: 0.26,
    class: "T",
    mutable: true,
    bounds: { min: 0.05, max: 0.6, scale: "linear" },
    subsystem: "skillForge",
    rationale:
      "Skill Forge signal weight for repeated receipt volume; tunes closeout cadence sensitivity."
  },
  "skillForge.signalWeight.toolSequence": {
    value: 0.2,
    class: "T",
    mutable: true,
    bounds: { min: 0.05, max: 0.6, scale: "linear" },
    subsystem: "skillForge",
    rationale:
      "Signal weight for repeated tool sequences; raises durable workflow detection from action patterns."
  },
  "skillForge.signalWeight.loadedSkillUsed": {
    value: 0.14,
    class: "T",
    mutable: true,
    bounds: { min: 0.05, max: 0.6, scale: "linear" },
    subsystem: "skillForge",
    rationale:
      "Signal weight for loaded skill participation; favors updating active procedures after reuse."
  },
  "skillForge.signalWeight.existingSkillGap": {
    value: 0.18,
    class: "T",
    mutable: true,
    bounds: { min: 0.05, max: 0.6, scale: "linear" },
    subsystem: "skillForge",
    rationale:
      "Signal weight when no active skill covers the workflow; pushes candidate creation only when evidence exists."
  },
  "skillForge.signalWeight.userCorrection": {
    value: 0.24,
    class: "T",
    mutable: true,
    bounds: { min: 0.05, max: 0.6, scale: "linear" },
    subsystem: "skillForge",
    rationale:
      "Signal weight for human corrections; captures durable procedure fixes from explicit feedback."
  },
  "skillForge.signalWeight.workflowCorrection": {
    value: 0.24,
    class: "T",
    mutable: true,
    bounds: { min: 0.05, max: 0.6, scale: "linear" },
    subsystem: "skillForge",
    rationale:
      "Signal weight for workflow corrections; preserves repeatable process changes."
  },
  "skillForge.signalWeight.errorRecovery": {
    value: 0.22,
    class: "T",
    mutable: true,
    bounds: { min: 0.05, max: 0.6, scale: "linear" },
    subsystem: "skillForge",
    rationale:
      "Signal weight for error recovery patterns; converts proven recovery steps into procedural memory."
  },
  "skillForge.signalWeight.integrationPattern": {
    value: 0.2,
    class: "T",
    mutable: true,
    bounds: { min: 0.05, max: 0.6, scale: "linear" },
    subsystem: "skillForge",
    rationale:
      "Signal weight for integration patterns; captures reusable connector or tool workflows."
  },
  "skillForge.signalWeight.repoConvention": {
    value: 0.18,
    class: "T",
    mutable: true,
    bounds: { min: 0.05, max: 0.6, scale: "linear" },
    subsystem: "skillForge",
    rationale:
      "Signal weight for repository conventions; preserves local engineering rules when repeated."
  },
  "skillForge.signalWeight.explicitHumanRequest": {
    value: 0.4,
    class: "T",
    mutable: true,
    bounds: { min: 0.1, max: 0.8, scale: "linear" },
    subsystem: "skillForge",
    rationale:
      "Signal weight for explicit human requests; strongest default because the operator directly asked for durability."
  },
  "skillForge.feedbackWeightMin": {
    value: 0.05,
    class: "S",
    mutable: false,
    bounds: { min: 0, max: 0.2, scale: "linear" },
    subsystem: "skillForge",
    rationale:
      "Lower clamp for learned signal weights; prevents feedback from erasing a signal entirely."
  },
  "skillForge.feedbackWeightMax": {
    value: 0.6,
    class: "S",
    mutable: false,
    bounds: { min: 0.3, max: 1, scale: "linear" },
    subsystem: "skillForge",
    rationale:
      "Upper clamp for learned signal weights; bounds one feedback stream from dominating Skill Forge."
  },
  "skillForge.feedbackOldWeightEma": {
    value: 0.85,
    class: "T",
    mutable: true,
    bounds: { min: 0.5, max: 0.98, scale: "linear" },
    subsystem: "skillForge",
    rationale:
      "EMA retention for old signal weight during feedback learning; lower values react faster."
  },
  "skillForge.feedbackObservedLiftEma": {
    value: 0.15,
    class: "T",
    mutable: true,
    bounds: { min: 0.02, max: 0.5, scale: "linear" },
    subsystem: "skillForge",
    rationale:
      "EMA share for observed lift during feedback learning; complements old-weight retention."
  },
  "skillForge.feedbackApprovedObservedLift": {
    value: 0.6,
    class: "T",
    mutable: true,
    bounds: { min: 0.2, max: 0.9, scale: "linear" },
    subsystem: "skillForge",
    rationale:
      "Default observed lift for approved or patched recommendations; stronger values amplify validated signals."
  },
  "skillForge.feedbackRejectedObservedLift": {
    value: 0.05,
    class: "T",
    mutable: true,
    bounds: { min: 0, max: 0.2, scale: "linear" },
    subsystem: "skillForge",
    rationale:
      "Default observed lift for rejected recommendations; keeps rejected signals weak but nonzero."
  },
  "skillForge.feedbackMergeThresholdMin": {
    value: 0.7,
    class: "S",
    mutable: false,
    bounds: { min: 0.5, max: 0.84, scale: "linear" },
    subsystem: "skillForge",
    rationale:
      "Lower clamp for learned merge threshold; prevents feedback from merging unrelated skills."
  },
  "skillForge.outcomeHardDerankThreshold": {
    value: 0.35,
    class: "T",
    mutable: true,
    bounds: { min: 0.15, max: 0.5, scale: "linear" },
    subsystem: "skillForge",
    rationale:
      "Effectiveness threshold below which enough non-neutral outcomes hard-derank a skill behind unproven skills."
  },
  "skillForge.outcomeMinNonNeutral": {
    value: 2,
    class: "T",
    mutable: true,
    bounds: { min: 1, max: 8, scale: "linear" },
    subsystem: "skillForge",
    rationale:
      "Minimum non-neutral outcomes before hard derank can fire; avoids overreacting to single reports."
  },
  "skillForge.defaultEffectiveness": {
    value: 0.5,
    class: "T",
    mutable: true,
    bounds: { min: 0.25, max: 0.75, scale: "linear" },
    subsystem: "skillForge",
    rationale:
      "Fallback effectiveness for skills with no usage record; sets the prior for outcome-aware ranking."
  },
  "skillForge.outcomePriorWeight": {
    value: 2,
    class: "T",
    mutable: true,
    bounds: { min: 0.5, max: 10, scale: "linear" },
    subsystem: "skillForge",
    rationale:
      "Laplace prior strength for outcome-aware skill ranking; higher values keep sparse outcomes closer to neutral."
  },
  "skillForge.positiveOutcomeHalfLifeDays": {
    value: 90,
    class: "T",
    mutable: true,
    bounds: { min: 1, max: 3650, scale: "log" },
    subsystem: "skillForge",
    rationale:
      "Half-life for positive helped outcomes; old positive evidence decays toward neutral while negative evidence remains load-bearing."
  },
  "skillForge.hintIgnoredDerateMax": {
    value: 0.3,
    class: "T",
    mutable: true,
    bounds: { min: 0, max: 0.6, scale: "linear" },
    subsystem: "skillForge",
    rationale:
      "Max ranking derate for a skill that keeps getting hinted and ignored (multiplier floor 1-max). Bounded so a popular-but-niche skill that is often offered-and-skipped is nudged down but never nuked; 0 disables the ignore-ratio derate entirely."
  },
  "skillForge.hintIgnoredMinOffers": {
    value: 4,
    class: "T",
    mutable: true,
    bounds: { min: 1, max: 20, scale: "linear" },
    subsystem: "skillForge",
    rationale:
      "Minimum recorded hint offers before the ignore-ratio derate can fire; below it a couple of skips are noise, not a pattern. Default 4 needs a repeated ignore signal before deranking."
  },
  "skillForge.autonomousPromotionMaxPerPass": {
    value: 25,
    class: "T",
    mutable: true,
    bounds: { min: 1, max: 200, scale: "linear" },
    subsystem: "skillForge",
    rationale:
      "Max staged candidates the gardener may autonomously promote to active (seat-private) in one pass; bounds actuation work at thousands-scale while the evidence gate still decides each one."
  },
  "skillForge.candidateHygieneIdleDays": {
    value: 45,
    class: "T",
    mutable: true,
    bounds: { min: 7, max: 365, scale: "linear" },
    subsystem: "skillForge",
    rationale:
      "Idle threshold (days since last update) after which a never-activated, unused, non-deduped lifecycle-owned staged candidate is eligible for reversible hygiene archive; keeps the candidate pool clean without touching proven or human/imported/pinned skills."
  },
  "skillForge.candidateHygieneMaxArchivesPerPass": {
    value: 10,
    class: "T",
    mutable: true,
    bounds: { min: 1, max: 100, scale: "linear" },
    subsystem: "skillForge",
    rationale:
      "Max idle staged candidates the gardener may reversibly archive (tombstone cause 'unused') in one pass; caps hygiene churn so a large idle backlog is drained gradually, not in one sweep."
  },
  "skillForge.annCandidateLimit": {
    value: 50,
    class: "T",
    mutable: true,
    bounds: { min: 1, max: 200, scale: "linear" },
    subsystem: "skillForge",
    rationale:
      "skills.continuous-learning.v1 D2 (thousands-scale retrieval): top-K cap for the store-side skill-embedding ANN search AND the shared cap for the union(lexical prefilter, ANN top-K, loaded) candidate set that feeds the unchanged hint/dedup scorers. Bounds the shortlist so a large catalog never hydrates or scores its full self; small catalogs (<= cap) skip narrowing entirely and stay byte-stable."
  },
  "skillForge.annHintArmEnabled": {
    value: 0,
    class: "T",
    mutable: true,
    bounds: { min: 0, max: 1, scale: "linear" },
    subsystem: "skillForge",
    rationale:
      "W0.3 G0 off-switch for the semantic skill-hint arm ON THE HOOK PATH (installed --harness lifecycle + hub hook-event). Ships DARK (0). Without it the arm's only enable gate was the shared SERAI_SKILL_FORGE_EMBEDDING_PROVIDER env that skill-forge dedup/embeddings already sets on the live workspace, so wiring the hook path would have started POSTing every user prompt to the embedding provider with no operator act. Flip to 1 per workspace for the L27 dogfood; 0 reports skipped-disabled and spends nothing. Does not gate the frame/pull callers that were already live."
  },
  "skillForge.annEmbedTimeoutMs": {
    value: 500,
    class: "T",
    mutable: true,
    bounds: { min: 0, max: 5000, scale: "linear" },
    subsystem: "skillForge",
    rationale:
      "W0.3 budget split: wall-clock budget for the QUERY-EMBEDDING stage of the semantic skill-hint arm. Sized for a COLD embed on every eligible filesystem hook: the process-per-command CLI cannot carry annCache to the next prompt. Long-lived MCP session-start/context-frame handlers do carry a bounded per-session cache, so their repeated task text can report a warm hit. 0 means this stage has no budget of its own and rides the whole-arm bound (which floors at the 5000ms hard ceiling, so it is never unbounded)."
  },
  "skillForge.annSearchTimeoutMs": {
    value: 300,
    class: "T",
    mutable: true,
    bounds: { min: 0, max: 5000, scale: "linear" },
    subsystem: "skillForge",
    rationale:
      "W0.3 budget split: wall-clock budget for the ANN SEARCH stage of the semantic skill-hint arm, paid on every eligible hook. Kept tight because it rides the hot path. WORST CASE PER ELIGIBLE HOOK, at defaults: 500ms embed + 300ms search = 800ms of arm, clipped by the whole-arm bound, plus one resolveWorkspaceTuning read (skipped entirely when no remote provider is configured). There is no repo-wide 'hook overall budget' constant to compare that against — this sum IS the arm's bound. 0 means this stage has no budget of its own and rides the whole-arm bound."
  },
  "skillForge.forcedReadRecencyWindowHours": {
    value: 24,
    class: "T",
    mutable: true,
    bounds: { min: 1, max: 168, scale: "linear" },
    subsystem: "skillForge",
    rationale:
      "skills.continuous-learning.v1 D5 (forced-read gate): how recently a same-actor read of a similar skill must have happened (hub_get_skill / hub skill-get view marker) for an agent create-new-despite-match to be allowed. A same-session read always qualifies regardless of this window; otherwise the read must fall inside it, else the fork is rejected with an instructive read-then-retry error."
  },
  "skillForge.opportunisticAggregationMinObservations": {
    value: 6,
    class: "T",
    mutable: true,
    bounds: { min: 2, max: 50, scale: "linear" },
    subsystem: "skillForge",
    rationale:
      "skills.continuous-learning.v1 D7 (MCP closeout parity): minimum scoped Skill Forge observations newer than the newest cluster before a Stop closeout opportunistically re-aggregates them into clusters (and emits cross-actor recommendations). Shared by the CLI and MCP closeout spines so both surfaces trigger identically; lower values aggregate sooner, higher values wait for more evidence."
  }
});
