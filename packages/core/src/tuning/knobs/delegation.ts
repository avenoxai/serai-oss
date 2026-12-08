import type { HubTuningKnob } from "../types.js";

// Owned by extraction lane 2 (hub-tuning-v1.md §5): delegate context token cap (§3.7), brief caps, check-in cadence.
// Consumers import accessors (knobNumber et al.), never these literals.

export const delegationKnobs: Readonly<Record<string, HubTuningKnob<unknown>>> = Object.freeze({
  "delegate.contextTokenCap": {
    value: 800,
    class: "T",
    mutable: true,
    bounds: { min: 400, max: 1600, scale: "linear" },
    subsystem: "delegation",
    rationale: "Shared delegate frame and subagent brief token cap; raising it increases delegate context and spawn cost."
  },
  "delegation.questionBodyMaxChars": {
    value: 8192,
    class: "S",
    mutable: false,
    bounds: { min: 1024, max: 32768, scale: "linear" },
    subsystem: "delegation",
    rationale: "Maximum persisted question/guidance body length; raising it stores much larger dialogue rows."
  },
  "delegation.optionsMax": {
    value: 20,
    class: "S",
    mutable: false,
    bounds: { min: 2, max: 50, scale: "linear" },
    subsystem: "delegation",
    rationale: "Maximum answer options per question; raising it increases UI and cognitive load."
  },
  "delegation.optionMaxChars": {
    value: 1024,
    class: "S",
    mutable: false,
    bounds: { min: 128, max: 4096, scale: "linear" },
    subsystem: "delegation",
    rationale: "Maximum characters per answer option; raising it bloats question envelopes."
  },
  "delegation.defaultMaxChars": {
    value: 1024,
    class: "S",
    mutable: false,
    bounds: { min: 128, max: 4096, scale: "linear" },
    subsystem: "delegation",
    rationale: "Maximum proposed default and guidance-ack note length; raising it increases durable dialogue payload."
  },
  "delegation.answerMaxChars": {
    value: 8192,
    class: "S",
    mutable: false,
    bounds: { min: 1024, max: 32768, scale: "linear" },
    subsystem: "delegation",
    rationale: "Maximum answer length; raising it permits longer resolutions and larger rows."
  },
  "delegation.progressNoteMaxChars": {
    value: 2048,
    class: "S",
    mutable: false,
    bounds: { min: 256, max: 8192, scale: "linear" },
    subsystem: "delegation",
    rationale: "Maximum progress note length; raising it makes run timelines heavier."
  },
  "delegation.previewChars": {
    value: 200,
    class: "T",
    mutable: true,
    bounds: { min: 80, max: 500, scale: "linear" },
    subsystem: "delegation",
    rationale: "Safe dialogue preview length; raising it surfaces more scrubbed message text."
  },
  "delegation.defaultQuestionTtlMinutes": {
    value: 30,
    class: "T",
    mutable: true,
    bounds: { min: 5, max: 120, scale: "linear" },
    subsystem: "delegation",
    rationale: "Default TTL inserted into generated delegation briefs; raising it lets delegates wait longer before defaults."
  },
  "delegation.pendingQuestionsWatchLimit": {
    value: 100,
    class: "S",
    mutable: false,
    bounds: { min: 10, max: 500, scale: "linear" },
    subsystem: "delegation",
    rationale: "Maximum pending questions considered by watch; raising it increases watch scan payload."
  },
  "delegation.messageListDefaultLimit": {
    value: 50,
    class: "T",
    mutable: true,
    bounds: { min: 10, max: 200, scale: "linear" },
    subsystem: "delegation",
    rationale: "Default delegation message list size; raising it returns more history per call."
  },
  "delegation.batchMaxItems": {
    value: 50,
    class: "S",
    mutable: false,
    bounds: { min: 5, max: 100, scale: "linear" },
    subsystem: "delegation",
    rationale: "Maximum items in a batch delegation; raising it permits larger fan-outs."
  }
});
