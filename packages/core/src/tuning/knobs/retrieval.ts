import type { HubTuningKnob } from "../types.js";

// Owned by extraction lane 1 (hub-tuning-v1.md §5): top-15 leverage knobs + the
// §3 unifications that live on retrieval hot paths. Consumers import accessors
// (knobNumber et al.), never these literals.

export const retrievalKnobs: Readonly<Record<string, HubTuningKnob<unknown>>> = Object.freeze({
  "retrieval.rrfK": {
    value: 60,
    class: "T",
    mutable: true,
    bounds: { min: 20, max: 120, scale: "linear" },
    subsystem: "retrieval",
    rationale:
      "Reciprocal-rank fusion damping constant; lower values sharpen rank gaps, higher values flatten lexical/semantic rank influence."
  },
  "retrieval.lexicalIdfEnabled": {
    value: 0,
    class: "T",
    mutable: true,
    bounds: { min: 0, max: 1, scale: "linear" },
    subsystem: "retrieval",
    rationale:
      "Gates corpus-aware BM25-style IDF weighting for the in-memory lexical and fallback semantic arms; ships dark until the context-v5 bench sweep."
  },
  "retrieval.fusionMode": {
    value: 0,
    class: "T",
    mutable: true,
    bounds: { enum: [0, 1] },
    subsystem: "retrieval",
    rationale:
      "Selects hybrid score fusion: 0 keeps incumbent rank-only RRF; 1 uses per-arm min-max relative scores so margin magnitude survives."
  },
  "retrieval.rerankMode": {
    value: 0,
    class: "T",
    mutable: true,
    bounds: { enum: [0, 1] },
    subsystem: "retrieval",
    rationale:
      "Compatibility request for the quarantined post-fusion judge rerank stage. Value 1 records fixed unavailable telemetry and preserves fused order; 0 remains the default."
  },
  "retrieval.relevanceFloor": {
    value: 0,
    class: "T",
    mutable: true,
    bounds: { min: 0, max: 1, scale: "linear" },
    subsystem: "retrieval",
    rationale:
      "Reserved legacy floor for rerankMode=1. It is inert while semantic judging is quarantined and remains 0 by default."
  },
  "retrieval.cosineFloor": {
    value: 0,
    class: "T",
    mutable: true,
    bounds: { min: 0, max: 1, scale: "linear" },
    subsystem: "retrieval",
    rationale:
      "Minimum real vector-arm cosine admitted to context; 0 disables the floor and lexical-only candidates remain exempt."
  },
  "retrieval.autocutEnabled": {
    value: 0,
    class: "T",
    mutable: true,
    bounds: { min: 0, max: 1, scale: "linear" },
    subsystem: "retrieval",
    rationale:
      "Gates score-cliff slate cutting after ranking; ships dark so existing fixed-cap selection remains byte-identical until benchmarked."
  },
  "retrieval.entityAnchorEnabled": {
    value: 0,
    class: "T",
    mutable: true,
    bounds: { min: 0, max: 1, scale: "linear" },
    subsystem: "retrieval",
    rationale:
      "Gates context-v5 soft entity anchors as a dark hypothesis; exact-anchor extraction and priority remain separate and unchanged."
  },
  "retrieval.entityAnchorBoost": {
    value: 50,
    class: "T",
    mutable: true,
    bounds: { min: 0, max: 100, scale: "linear" },
    subsystem: "retrieval",
    rationale:
      "Maximum soft entity-anchor boost in percentage points; 50 means a bounded 1.5x multiplier at full anchor coverage."
  },
  "retrieval.cacheTtlMs": {
    value: 5 * 60 * 1000,
    class: "T",
    mutable: true,
    bounds: { min: 30_000, max: 30 * 60 * 1000, scale: "log" },
    subsystem: "retrieval",
    governance: true,
    rationale:
      "Retrieval result cache lifetime; longer TTL reduces churn but extends exposure to stale tuning/data."
  },
  "retrieval.cacheMaxEntries": {
    value: 100,
    class: "S",
    mutable: false,
    bounds: { min: 25, max: 500, scale: "linear" },
    subsystem: "retrieval",
    rationale:
      "In-process retrieval cache capacity guard; bounds memory growth without changing ranking semantics."
  },
  // §3.4 — ONE pure-semantic escape boundary for BOTH arms. The TS arm reads it
  // via knobNumber (retrieval/engine.ts); the SQL arm receives it as an RPC
  // argument so Postgres stops hardcoding its own `= 0` variant.
  "retrieval.pureSemanticBoundary": {
    value: 0.05,
    class: "T",
    mutable: true,
    bounds: { min: 0, max: 0.2, scale: "linear" },
    subsystem: "retrieval",
    rationale:
      "Lexical-top score below which retrieval escapes to pure semantic ranking; raising it widens the semantic-only regime."
  },
  "retrieval.promptDocumentInjectionMinScore": {
    value: 0.03,
    class: "T",
    mutable: true,
    bounds: { min: 0, max: 0.2, scale: "linear" },
    subsystem: "retrieval",
    rationale:
      "Minimum prompt-time document injection score floor before adaptive corpus thresholding; lowering increases opportunistic doc hints, raising reduces prompt noise."
  },
  "retrieval.exactMatchScoreMultiplier": {
    value: 100,
    class: "T",
    mutable: true,
    bounds: { min: 25, max: 250, scale: "linear" },
    subsystem: "retrieval",
    rationale:
      "Exact-anchor multiplier for UUID/ADR/path matches; preserves exact-first anchoring while allowing bounded strength tests."
  },
  "retrieval.maxBudgetItems": {
    value: 100,
    class: "S",
    mutable: false,
    bounds: { min: 40, max: 200, scale: "linear" },
    subsystem: "retrieval",
    rationale:
      "Hard ceiling for caller-supplied custom item budgets; protects downstream token and RPC fanout costs."
  },
  "retrieval.maxBudgetTokens": {
    value: 50_000,
    class: "S",
    mutable: false,
    bounds: { min: 10_000, max: 100_000, scale: "linear" },
    subsystem: "retrieval",
    rationale:
      "Hard ceiling for caller-supplied custom token budgets; far above built-in tiers but bounded against absurd inputs."
  },
  "retrieval.lowBudgetMaxTokens": {
    value: 1_000,
    class: "T",
    mutable: true,
    bounds: { min: 250, max: 3_000, scale: "linear" },
    subsystem: "retrieval",
    rationale:
      "Low-tier retrieval token budget for generic boot/context requests; higher values increase recall at wire cost."
  },
  "retrieval.lowBudgetMaxItems": {
    value: 5,
    class: "T",
    mutable: true,
    bounds: { min: 1, max: 12, scale: "linear" },
    subsystem: "retrieval",
    rationale:
      "Low-tier retrieval item budget; keeps generic requests compact while allowing bounded recall experiments."
  },
  "retrieval.bootMaxTokens": {
    value: 400,
    class: "T",
    mutable: true,
    bounds: { min: 250, max: 1_000, scale: "linear" },
    subsystem: "retrieval",
    rationale:
      "Boot/session-start auto-retrieval TOKEN cap. A boot frame is orientation, not deep task work, and is re-injected on every (re)boot — the dominant repeat-injection cost in live L2. Clamps boot auto-retrieval tokens (item + per-source caps unchanged so high-value/live-external hits survive); the agent re-retrieves at the full task budget on its first explicit non-boot call. Lower = leaner boots, higher = more boot-time recall."
  },
  "retrieval.mediumBudgetMaxTokens": {
    value: 4_000,
    class: "T",
    mutable: true,
    bounds: { min: 1_000, max: 10_000, scale: "linear" },
    subsystem: "retrieval",
    rationale:
      "Medium-tier retrieval token budget for ordinary task context; main recall/cost tradeoff below high tier."
  },
  "retrieval.mediumBudgetMaxItems": {
    value: 18,
    class: "T",
    mutable: true,
    bounds: { min: 6, max: 40, scale: "linear" },
    subsystem: "retrieval",
    rationale:
      "Medium-tier retrieval item budget; adjusts breadth for non-generic work without entering audit mode."
  },
  "retrieval.highBudgetMaxTokens": {
    value: 10_000,
    class: "T",
    mutable: true,
    bounds: { min: 4_000, max: 25_000, scale: "linear" },
    subsystem: "retrieval",
    rationale:
      "High-tier retrieval token budget for deep implementation, debug, audit, and review tasks; primary recall lever."
  },
  "retrieval.highBudgetMaxItems": {
    value: 40,
    class: "T",
    mutable: true,
    bounds: { min: 16, max: 80, scale: "linear" },
    subsystem: "retrieval",
    rationale:
      "High-tier retrieval item budget; main breadth knob for deep context assembly."
  },
  "retrieval.defaultPerSourceSoftCap": {
    value: 0.5,
    class: "T",
    mutable: true,
    bounds: { min: 0.1, max: 1, scale: "linear" },
    subsystem: "retrieval",
    rationale:
      "Default per-source soft cap fraction; lower values diversify sources, higher values let one source dominate."
  },
  "retrieval.defaultSourceWeight.docs": {
    value: 1,
    class: "T",
    mutable: true,
    bounds: { min: 0.25, max: 2.5, scale: "linear" },
    subsystem: "retrieval",
    rationale:
      "Baseline document source weight; changes the default relevance prior before classifier overrides."
  },
  "retrieval.defaultSourceWeight.chats": {
    value: 0.75,
    class: "T",
    mutable: true,
    bounds: { min: 0.1, max: 2, scale: "linear" },
    subsystem: "retrieval",
    rationale:
      "Baseline chat source weight; lower than durable docs because chat context is noisier."
  },
  "retrieval.defaultSourceWeight.receipts": {
    value: 1,
    class: "T",
    mutable: true,
    bounds: { min: 0.25, max: 2.5, scale: "linear" },
    subsystem: "retrieval",
    rationale:
      "Baseline receipt source weight; preserves execution provenance parity with docs."
  },
  "retrieval.defaultSourceWeight.repoCode": {
    value: 1,
    class: "T",
    mutable: true,
    bounds: { min: 0.25, max: 2.5, scale: "linear" },
    subsystem: "retrieval",
    rationale:
      "Baseline repository-code source weight; lets code evidence compete with documents by default."
  },
  "retrieval.defaultSourceWeight.memories": {
    value: 1,
    class: "T",
    mutable: true,
    bounds: { min: 0.25, max: 2.5, scale: "linear" },
    subsystem: "retrieval",
    rationale:
      "Baseline durable-memory source weight; keeps remembered facts in the same retrieval band as docs."
  },
  "retrieval.defaultSourceWeight.skills": {
    value: 0.9,
    class: "T",
    mutable: true,
    bounds: { min: 0.25, max: 2.5, scale: "linear" },
    subsystem: "retrieval",
    rationale:
      "Baseline skill source weight; slightly below docs to avoid procedural hints crowding factual context."
  },
  "retrieval.defaultSourceWeight.tools": {
    value: 0.85,
    class: "T",
    mutable: true,
    bounds: { min: 0.25, max: 2.5, scale: "linear" },
    subsystem: "retrieval",
    rationale:
      "Baseline tool source weight; tools surface primarily through structured hints, so retrieval starts modestly."
  },
  "retrieval.classifierWeight.uuid.receipts": {
    value: 1.4,
    class: "T",
    mutable: true,
    bounds: { min: 0.5, max: 3, scale: "linear" },
    subsystem: "retrieval",
    rationale:
      "UUID queries bias receipts because IDs often name audit artifacts."
  },
  "retrieval.classifierWeight.uuid.docs": {
    value: 1.1,
    class: "T",
    mutable: true,
    bounds: { min: 0.5, max: 3, scale: "linear" },
    subsystem: "retrieval",
    rationale:
      "UUID queries keep documents in play for design and migration references."
  },
  "retrieval.classifierWeight.adr.docs": {
    value: 1.8,
    class: "T",
    mutable: true,
    bounds: { min: 0.5, max: 3, scale: "linear" },
    subsystem: "retrieval",
    rationale:
      "ADR queries strongly bias documents because ADRs are durable design records."
  },
  "retrieval.classifierWeight.adr.repoCode": {
    value: 1.1,
    class: "T",
    mutable: true,
    bounds: { min: 0.5, max: 3, scale: "linear" },
    subsystem: "retrieval",
    rationale:
      "ADR queries lightly include repository code to catch implementations linked to the design."
  },
  "retrieval.classifierWeight.path.repoCode": {
    value: 1.7,
    class: "T",
    mutable: true,
    bounds: { min: 0.5, max: 3, scale: "linear" },
    subsystem: "retrieval",
    rationale:
      "Path-shaped queries bias repository code because the user is naming source files."
  },
  "retrieval.classifierWeight.path.docs": {
    value: 1.2,
    class: "T",
    mutable: true,
    bounds: { min: 0.5, max: 3, scale: "linear" },
    subsystem: "retrieval",
    rationale:
      "Path-shaped queries keep documents nearby for PRD and ADR references to files."
  },
  "retrieval.classifierWeight.tool.tools": {
    value: 1.7,
    class: "T",
    mutable: true,
    bounds: { min: 0.5, max: 3, scale: "linear" },
    subsystem: "retrieval",
    rationale:
      "Tool/connector queries bias tool records to expose callable capability metadata."
  },
  "retrieval.classifierWeight.tool.skills": {
    value: 1.1,
    class: "T",
    mutable: true,
    bounds: { min: 0.5, max: 3, scale: "linear" },
    subsystem: "retrieval",
    rationale:
      "Tool/connector queries include skills because workflows often wrap tool usage."
  },
  "retrieval.classifierWeight.approval.receipts": {
    value: 1.3,
    class: "T",
    mutable: true,
    bounds: { min: 0.5, max: 3, scale: "linear" },
    subsystem: "retrieval",
    rationale:
      "Approval/policy queries bias receipts for prior decisions and gate evidence."
  },
  "retrieval.classifierWeight.approval.docs": {
    value: 1.1,
    class: "T",
    mutable: true,
    bounds: { min: 0.5, max: 3, scale: "linear" },
    subsystem: "retrieval",
    rationale:
      "Approval/policy queries keep docs in scope for written rules and ADRs."
  },
  "retrieval.classifierWeight.receipt.receipts": {
    value: 1.8,
    class: "T",
    mutable: true,
    bounds: { min: 0.5, max: 3, scale: "linear" },
    subsystem: "retrieval",
    rationale:
      "Receipt/ledger queries strongly bias receipts because provenance is the object of search."
  },
  "retrieval.classifierWeight.receipt.docs": {
    value: 1,
    class: "T",
    mutable: true,
    bounds: { min: 0.5, max: 3, scale: "linear" },
    subsystem: "retrieval",
    rationale:
      "Receipt/ledger queries preserve document parity for schema and process docs."
  },
  "retrieval.classifierWeight.memory.memories": {
    value: 1.8,
    class: "T",
    mutable: true,
    bounds: { min: 0.5, max: 3, scale: "linear" },
    subsystem: "retrieval",
    rationale:
      "Memory/recall queries strongly bias durable memory records."
  },
  "retrieval.classifierWeight.memory.docs": {
    value: 1,
    class: "T",
    mutable: true,
    bounds: { min: 0.5, max: 3, scale: "linear" },
    subsystem: "retrieval",
    rationale:
      "Memory/recall queries keep docs available for documented knowledge sources."
  },
  "retrieval.classifierWeight.skill.skills": {
    value: 1.8,
    class: "T",
    mutable: true,
    bounds: { min: 0.5, max: 3, scale: "linear" },
    subsystem: "retrieval",
    rationale:
      "Skill/workflow queries strongly bias procedural skill records."
  },
  "retrieval.classifierWeight.skill.tools": {
    value: 1,
    class: "T",
    mutable: true,
    bounds: { min: 0.5, max: 3, scale: "linear" },
    subsystem: "retrieval",
    rationale:
      "Skill/workflow queries include tool records because procedures often depend on tools."
  },
  "retrieval.classifierWeight.repoCode.repoCode": {
    value: 1.5,
    class: "T",
    mutable: true,
    bounds: { min: 0.5, max: 3, scale: "linear" },
    subsystem: "retrieval",
    rationale:
      "Implementation queries bias repository code for source-grounded recall."
  },
  "retrieval.classifierWeight.repoCode.docs": {
    value: 1,
    class: "T",
    mutable: true,
    bounds: { min: 0.5, max: 3, scale: "linear" },
    subsystem: "retrieval",
    rationale:
      "Implementation queries preserve docs for PRD/ADR context around code."
  },
  "retrieval.classifierWeight.docs.docs": {
    value: 1.6,
    class: "T",
    mutable: true,
    bounds: { min: 0.5, max: 3, scale: "linear" },
    subsystem: "retrieval",
    rationale:
      "Docs/architecture queries strongly bias document records."
  },
  "retrieval.classifierWeight.docs.repoCode": {
    value: 1,
    class: "T",
    mutable: true,
    bounds: { min: 0.5, max: 3, scale: "linear" },
    subsystem: "retrieval",
    rationale:
      "Docs/architecture queries keep repository code available for implementation references."
  },
  "retrieval.usageMaxBoost": {
    value: 0.15,
    class: "T",
    mutable: true,
    bounds: { min: 0, max: 0.4, scale: "linear" },
    subsystem: "retrieval",
    rationale:
      "Maximum usage-feedback multiplier lift; lets proven useful sources break ties without overruling relevance."
  },
  "retrieval.usageSaturationHalfCount": {
    value: 3,
    class: "T",
    mutable: true,
    bounds: { min: 1, max: 12, scale: "linear" },
    subsystem: "retrieval",
    rationale:
      "Use-count half-saturation; smaller values make usage boosts ramp faster."
  },
  "retrieval.usageRecencyHalfLifeDays": {
    value: 30,
    class: "T",
    mutable: true,
    bounds: { min: 3, max: 180, scale: "log" },
    subsystem: "retrieval",
    rationale:
      "Half-life for usage feedback; shorter values fade stale popularity faster."
  },
  "retrieval.maxUsageItemsPerFeedback": {
    value: 64,
    class: "S",
    mutable: false,
    bounds: { min: 40, max: 160, scale: "linear" },
    subsystem: "retrieval",
    rationale:
      "Per-feedback write guard; exceeds high-tier retrieval breadth while bounding malformed calls."
  },
  // Top-15 — recency DEFAULT half-lives (recency.ts RECENCY_CONFIGS). The P2.A6
  // per-workspace setting (workspaces.settings.retrieval.recencyHalfLifeDays)
  // still overrides per workspace ON TOP of these defaults; floor/strength stay
  // code constants by the P2.A6 ruling. Bounds mirror that path's [1, 3650] clamp.
  "retrieval.recencyHalfLifeDays.receipts": {
    value: 7,
    class: "T",
    mutable: true,
    bounds: { min: 1, max: 3650, scale: "log" },
    subsystem: "retrieval",
    rationale:
      "Receipt recency half-life; execution provenance goes stale fastest of all sources."
  },
  "retrieval.recencyHalfLifeDays.chats": {
    value: 14,
    class: "T",
    mutable: true,
    bounds: { min: 1, max: 3650, scale: "log" },
    subsystem: "retrieval",
    rationale:
      "Chat recency half-life; conversational context decays quickly but slower than receipts."
  },
  "retrieval.recencyHalfLifeDays.docs": {
    value: 365,
    class: "T",
    mutable: true,
    bounds: { min: 1, max: 3650, scale: "log" },
    subsystem: "retrieval",
    rationale:
      "Document recency half-life; durable knowledge ages slowly and floors high."
  },
  "retrieval.recencyHalfLifeDays.memories": {
    value: 90,
    class: "T",
    mutable: true,
    bounds: { min: 1, max: 3650, scale: "log" },
    subsystem: "retrieval",
    rationale:
      "Memory recency half-life; remembered facts sit between chats and docs on the decay curve."
  },
  "retrieval.recencyHalfLifeDays.skills": {
    value: 180,
    class: "T",
    mutable: true,
    bounds: { min: 1, max: 3650, scale: "log" },
    subsystem: "retrieval",
    rationale:
      "Skill recency half-life; procedural memory decays slowly once proven."
  },
  "retrieval.recencyHalfLifeDays.tools": {
    value: 180,
    class: "T",
    mutable: true,
    bounds: { min: 1, max: 3650, scale: "log" },
    subsystem: "retrieval",
    rationale:
      "Tool recency half-life; tool relevance tracks skill decay."
  },
  "retrieval.recencyRepoCodeMaxBoost": {
    value: 0.06,
    class: "T",
    mutable: true,
    bounds: { min: 0, max: 0.2, scale: "linear" },
    subsystem: "retrieval",
    rationale:
      "Relative recency boost cap for repo code; raising it favors fresh code, but only in proportion to relevance."
  },
  "retrieval.slugExactMatchEnabled": {
    value: 1,
    class: "T",
    mutable: true,
    bounds: { min: 0, max: 1, scale: "linear" },
    subsystem: "retrieval",
    rationale:
      "Gates the slug/title exact-match branch in hybrid retrieval (SQL slug_match CTE + TS twin). Default ON since the 2026-07-11 candidate cycle: bench A/B on battery v2 (sonnet, 2 reps) measured candidate 55/58 vs incumbent 53/58 — dSuccessPp +3.4, U +3.5, zero task regressions, token-neutral (runs slugab2-{inc,cand}-claude-v2; commit f847d491). Bare slugs otherwise depend entirely on stemmed lexical overlap, which can miss hyphenated identifiers outright."
  },
  "retrieval.authorityContextEnabled": {
    value: 0,
    class: "T",
    mutable: true,
    bounds: { min: 0, max: 1, scale: "linear" },
    subsystem: "retrieval",
    // Names the two knobs this alias stands for, so an automatic candidate search can drop the
    // alias (isDeprecatedAliasKnob / tuningSearchDomain) instead of counting one intervention
    // twice. Declaring it here keeps the successor list next to the value it gates.
    deprecatedAliasFor: ["retrieval.authorityDemotionEnabled", "retrieval.authorityAnnotationEnabled"],
    rationale:
      "DEPRECATED compatibility alias for retrieval.authorityDemotionEnabled + retrieval.authorityAnnotationEnabled. One value used to gate three mechanisms (ranked-record demotion, the dead item-list demotion overload, and frame annotation), so the recorded conflict-family verdict was unattributable. It still implies BOTH successors whenever neither is explicitly set, so the pinned bench arms that flip it keep their exact meaning; an explicitly-set successor wins over it. Prefer the split knobs in new arms."
  },
  "retrieval.authorityDemotionEnabled": {
    value: 0,
    class: "T",
    mutable: true,
    bounds: { min: 0, max: 1, scale: "linear" },
    subsystem: "retrieval",
    rationale:
      "Gates authority-aware SCORE DEMOTION (retired/superseded 0.15x and confidence <= 0.5 0.5x) plus the re-sort of ranked records before the budget walk. There is no provenance leg: only confirmed-provenance facts reach ranking (an absent provenance counts as confirmed). Demotion is the half the spec names as the suspect for the conflict-family regression: it can bury the contradicting row the agent needs to notice a conflict."
  },
  "retrieval.authorityAnnotationEnabled": {
    value: 0,
    class: "T",
    mutable: true,
    bounds: { min: 0, max: 1, scale: "linear" },
    subsystem: "retrieval",
    rationale:
      "Gates compact authority ANNOTATION only: bundle collection records carry authorityStatus/authorityLabel and the frame appends [authority: superseded] (confidence x) to included collections and to the answer-bearing retrieval evidence. Annotation removes nothing from the candidate set, so it is separable from demotion and safe under the standing 'never demote a source that contradicts the top hit' rule."
  },
  "retrieval.collectionBudgetAllocatorEnabled": {
    value: 0,
    class: "T",
    mutable: true,
    bounds: { min: 0, max: 1, scale: "linear" },
    subsystem: "retrieval",
    rationale:
      "Gates the query-aware per-collection budget allocator in context compilation (replaces the flat 16-per-collection clamp with retrieval-mass-proportional allocation). Ships inert (0) for hub-candidate A/B; the flat cap starves dense collections regardless of where relevance actually concentrates."
  },
  "retrieval.requirePositiveEvidenceEnabled": {
    value: 0,
    class: "T",
    mutable: true,
    bounds: { min: 0, max: 1, scale: "linear" },
    subsystem: "retrieval",
    rationale:
      "Gates the positive-evidence admission gate: a candidate must be an exact-anchor match or carry a non-zero lexical or semantic arm score to survive to the budget walk. Ships dark (0) as a single A/B candidate. Default RRF fuses RANK POSITIONS, and every record holds a semantic rank, so a record scoring zero in BOTH arms still earns a positive fused score and can be admitted on rank position alone."
  },
  "retrieval.explicitSupersessionDropEnabled": {
    value: 0,
    class: "T",
    mutable: true,
    bounds: { min: 0, max: 1, scale: "linear" },
    subsystem: "retrieval",
    rationale:
      "Gates hard-dropping explicitly retired candidates from ordinary current-context frames: a candidate is dropped only when the record that explicitly supersedes it is itself present in the candidate set. Ships dark (0). Uses the durable supersedes/supersededBy relation, never model judgment, and mutates no durable row; the incumbent 0.15 authority demotion stays available as the alternative arm."
  },
  "retrieval.bootQueryBasisEnabled": {
    value: 0,
    class: "T",
    mutable: true,
    bounds: { min: 0, max: 1, scale: "linear" },
    subsystem: "retrieval",
    rationale:
      "Gates deriving a real query basis for bare lifecycle boots that otherwise retrieve on the literal constant \"workspace context\" (session intent first, then project name/slug/about). Ships dark (0). Only the terminal fallback moves — taskHint/task/eventName still win — and the budget tier is deliberately untouched, so the arm isolates query formation alone."
  },
  "retrieval.opportunisticRepairLimit": {
    value: 50,
    class: "T",
    mutable: true,
    bounds: { min: 25, max: 500, scale: "log" },
    subsystem: "retrieval",
    rationale:
      "Max stale embedding rows repaired per table in a maintenance pass. Bulk-written records above the cap are repaired over later passes; raising it trades maintenance cost for freshness."
  },
  // HUBREV-P9 / HUBREV-D3 valve 2. A safety cap, not an optimizer dial: class S, so neither a
  // workspace override nor the tuning optimizer can reopen it; lifting it is a reviewed default change.
  "retrieval.receiptChatRepairLimit": {
    value: 0,
    class: "S",
    mutable: false,
    bounds: { min: 0, max: 500, scale: "linear" },
    subsystem: "retrieval",
    rationale:
      "Per-pass embedding budget for the two high-volume record families, tool receipts (embedding_receipts) and hook events (embedding_chats), in the background maintenance job per identity. Worklog entries, compaction artifacts and scratchpad notes share those tables but stay on the general limit, because the local vector mirror still ranks context from them. 0 holds both families: once the maintenance job moved to the sync daemon on 2026-09-21 it embedded ~47k receipt/chat rows (~0.8 GB) in four days while the vector arm served no reads. Raise it only after an arm contrast shows vector lift. The daily write ceiling is this value x identities x passes per day, so even 1 costs ~10 MB/day."
  }
});
