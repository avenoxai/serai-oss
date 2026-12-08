import type { HubTuningKnob } from "../types.js";

// Owned by extraction lane 2 (hub-tuning-v1.md §5): source multipliers, chars-per-token estimates (bounds per hub-tuning-v1.md §2).
// Consumers import accessors (knobNumber et al.), never these literals.

export const tokenizerKnobs: Readonly<Record<string, HubTuningKnob<unknown>>> = Object.freeze({
  "tokenizer.proseSourceMultiplier": {
    value: 1.05,
    class: "T",
    mutable: true,
    bounds: { min: 1.0, max: 1.5, scale: "linear" },
    subsystem: "tokenizer",
    rationale: "Safety multiplier for prose token counts; raising it over-truncates prose budgets."
  },
  "tokenizer.markdownSourceMultiplier": {
    value: 1.1,
    class: "T",
    mutable: true,
    bounds: { min: 1.0, max: 1.5, scale: "linear" },
    subsystem: "tokenizer",
    rationale: "Safety multiplier for markdown token counts; raising it reserves more budget for markup overhead."
  },
  "tokenizer.codeSourceMultiplier": {
    value: 1.2,
    class: "T",
    mutable: true,
    bounds: { min: 1.0, max: 1.5, scale: "linear" },
    subsystem: "tokenizer",
    rationale: "Safety multiplier for code token counts; raising it over-truncates code snippets."
  },
  "tokenizer.mixedSourceMultiplier": {
    value: 1.25,
    class: "T",
    mutable: true,
    bounds: { min: 1.0, max: 1.5, scale: "linear" },
    subsystem: "tokenizer",
    rationale: "Safety multiplier for mixed-source token counts; raising it reduces frame overflow risk at higher truncation."
  },
  "tokenizer.fallbackCharsPerToken": {
    value: 4,
    class: "T",
    mutable: true,
    bounds: { min: 2, max: 8, scale: "linear" },
    subsystem: "tokenizer",
    rationale: "Fallback characters-per-token estimate when tokenizer calls fail; raising it lowers fallback token estimates."
  }
});
