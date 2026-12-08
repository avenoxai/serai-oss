import type { HubTuningKnob } from "../types.js";

// Owned by extraction lane 1 (hub-tuning-v1.md §5): frame budget, section drop order, include flags.
// Consumers import accessors (knobNumber et al.), never these literals.

const defaultSectionDropOrder = [
  "agentDirectory",
  "mcpConnections",
  "versionLedger",
  "checkpoints",
  "skillForgeClusters",
  "skillImprovements",
  "tools",
  "documents",
  "receipts",
  "facts",
  "goals",
  "skills",
  "memories",
  "contractBody"
] as const;

export const frameKnobs: Readonly<Record<string, HubTuningKnob<unknown>>> = Object.freeze({
  "frame.sufficiencyGateEnabled": {
    value: 0,
    class: "T",
    mutable: true,
    bounds: { min: 0, max: 1, scale: "linear" },
    subsystem: "frame",
    rationale:
      "Compatibility request for the quarantined context-v5 sufficiency judge. Value 1 records a fixed unavailable diagnostic without changing the frame; 0 preserves incumbent bytes."
  },
  "frame.evidencePresentationEnabled": {
    value: 0,
    class: "T",
    mutable: true,
    bounds: { min: 0, max: 1, scale: "linear" },
    subsystem: "frame",
    rationale:
      "Gates context-v5 evidence framing, provenance suffixes, and confidence bands; ships dark until the presentation ablation is measured."
  },
  "frame.insufficiencyHonestyEnabled": {
    value: 0,
    class: "T",
    mutable: true,
    bounds: { min: 0, max: 1, scale: "linear" },
    subsystem: "frame",
    rationale:
      "Gates a concise context-frame preamble that legitimizes abstention when the supplied evidence cannot verify a claim; 0 preserves incumbent frame bytes."
  },
  "frame.sectionDropOrder": {
    value: [...defaultSectionDropOrder],
    class: "T",
    mutable: true,
    bounds: {
      permutationOf: defaultSectionDropOrder,
      frozenTail: ["contractBody"]
    },
    subsystem: "frame",
    rationale:
      "Order for dropping included frame sections under maxFrameTokens pressure; governance contract body remains the frozen tail."
  },
  // SP-9: a caller who asks for a section explicitly used to get either the whole section or
  // nothing — under budget pressure an explicit include[] was deleted wholesale, so
  // `overBudget: true` with zero delivered sections was reachable on an explicit ask. This
  // knob is the reserved floor: an array-valued requested section is truncated to this many
  // entries BEFORE it may be dropped, and a section is removed only when even the floor does
  // not fit (reported in diagnostics.budget.droppedRequested).
  "frame.requestedIncludeFloorItems": {
    value: 1,
    class: "T",
    mutable: true,
    bounds: { min: 1, max: 25, scale: "log" },
    subsystem: "frame",
    rationale:
      "Reserved minimum entries kept for an explicitly requested include[] section before the frame budget may drop it; 1 guarantees a requested ask is answered with evidence rather than silence."
  },
  "frame.implicitPurposeBudgetEnabled": {
    value: 0,
    class: "T",
    mutable: true,
    bounds: { min: 0, max: 1, scale: "linear" },
    subsystem: "frame",
    rationale:
      "Opt-in boot-sized frame-body budget for callers that omit purpose and maxFrameTokens. Zero preserves the legacy unbudgeted path; explicit purposes and caps are unchanged. Does not claim an all-in transport cap."
  },
  // Top-15 — per-purpose frame budgets (context/purpose.ts). The delegate purpose
  // reads delegate.contextTokenCap (§3.7, delegation subsystem) — not duplicated here.
  "frame.bootWarmMaxTokens": {
    value: 2_000,
    class: "T",
    mutable: true,
    bounds: { min: 500, max: 8_000, scale: "log" },
    subsystem: "frame",
    rationale:
      "Boot frame budget when the agent already holds a warm contract; the steady-state session-start cost."
  },
  "frame.bootColdMaxTokens": {
    value: 3_400,
    class: "T",
    mutable: true,
    bounds: { min: 1_000, max: 16_000, scale: "log" },
    subsystem: "frame",
    rationale:
      "Boot frame budget on a cold contract; first-contact onboarding cost ceiling. Sized to keep goals, memories, and skills inline while offloading bulk tools/receipts/facts through the resource resolver."
  },
  "frame.reanchorMaxTokens": {
    value: 1_000,
    class: "T",
    mutable: true,
    bounds: { min: 250, max: 4_000, scale: "log" },
    subsystem: "frame",
    rationale:
      "Re-anchor frame budget after compaction; enough to restore footing without re-paying boot."
  },
  "frame.gateMaxTokens": {
    value: 300,
    class: "T",
    mutable: true,
    bounds: { min: 100, max: 1_000, scale: "log" },
    subsystem: "frame",
    rationale:
      "Gate/liveness diagnostic budget for the COMPACT card (context-frame.compact.v1) only; mandatory identity, hashes, and governance text remain intact when a configured cap is exceeded."
  },
  // The STRUCTURED context-frame.v1 has an irreducible JSON floor (scope UUIDs +
  // 64-hex content hashes + contract summary + version envelope) of ~800-1600 tokens
  // — it provably cannot reach the 300-token compact-card budget (see context/compact.ts).
  // session-start compiles a structured frame at gate/liveness purpose, so it needs its
  // own realistic ceiling; otherwise every frame reports overBudget=true with nothing
  // dropped, and the signal is meaningless. defaultMaxFrameTokensForPurpose reads THIS
  // for structured gate/liveness frames; the compact card reports against frame.gateMaxTokens.
  "frame.gateStructuredMaxTokens": {
    value: 2_000,
    class: "T",
    mutable: true,
    bounds: { min: 800, max: 8_000, scale: "log" },
    subsystem: "frame",
    rationale:
      "Structured gate/liveness frame budget; sized above the irreducible structured-frame floor so overBudget stays a real signal."
  },
  // C11 honest-truncation: the filesystem SessionStart injection (apps/cli/src/harness-hook.ts)
  // budgets its optional enrichment sections against this ceiling.
  //
  // W0.2 honesty fix: this doc used to claim the required transport copy was "reserved outside"
  // the cap while the builder charged it INSIDE — it seeded the running total from the scope,
  // scratchpad and governance blocks (~459 mixed tokens under the internal-testing-stage posture)
  // and then ran the greedy admission loop against the same 600. So the documented contract said
  // "600 tokens of enrichment" and the code delivered ~141, which is why the skill prewarm — 277
  // mixed tokens for three entries, 139 for one — could never be admitted. The builder now charges
  // required copy OUTSIDE this number, exactly as written here, and reports both halves in the
  // trim marker (`required=N optional=M/cap`). Raising this buys enrichment room and only that.
  "frame.sessionStartInjectionMaxTokens": {
    value: 600,
    class: "T",
    mutable: true,
    bounds: { min: 200, max: 4_000, scale: "log" },
    subsystem: "frame",
    rationale:
      "Optional-section budget for the filesystem SessionStart injection. Required transport copy (scope line, scratchpad/testing-stage contract, governance line, trim marker) is charged outside it and never subtracted from it, so raising this buys enrichment room rather than identity."
  },
  // ctx-audit-v1 P3c: renderSoulInjection concatenated summary+body+lists+events with no
  // per-field cap, and soul is the FIRST soft block the frame budget drops — so a fat Soul
  // silently evicted itself whole instead of rendering trimmed. These caps bound the two
  // unbounded fields (the profile body and each evolution-event summary); a capped Soul
  // survives the budget instead of vanishing.
  "frame.soulBodyMaxChars": {
    value: 1_400,
    class: "T",
    mutable: true,
    bounds: { min: 200, max: 8_000, scale: "log" },
    subsystem: "frame",
    rationale:
      "Soul profile body render cap; larger keeps more persona texture but pushes the soul block toward budget eviction."
  },
  "frame.soulEventSummaryMaxChars": {
    value: 200,
    class: "T",
    mutable: true,
    bounds: { min: 40, max: 1_000, scale: "log" },
    subsystem: "frame",
    rationale:
      "Per-event cap for the soul block's recent-evolution lines; evolution summaries are agent-written and can sprawl."
  }
});
