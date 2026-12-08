import type { HubTuningKnob } from "../types.js";

// Owned by extraction lane 2 (hub-tuning-v1.md §5): memory recall limits, usage-correlation windows.
// Consumers import accessors (knobNumber et al.), never these literals.

export const memoryKnobs: Readonly<Record<string, HubTuningKnob<unknown>>> = Object.freeze({
  "memory.maxContentCharacters": {
    value: 8000,
    class: "S",
    mutable: false,
    bounds: { min: 1000, max: 32000, scale: "linear" },
    subsystem: "memory",
    rationale: "Maximum durable memory payload length; raising it admits broader dumps that should be documents."
  },
  "memory.defaultConfidence": {
    value: 0.72,
    class: "T",
    mutable: true,
    bounds: { min: 0, max: 1, scale: "linear" },
    subsystem: "memory",
    rationale: "Default confidence for agent-created memories; lowering it makes unscored recall less trusted."
  },
  "mem0.defaultSearchLimit": {
    value: 10,
    class: "T",
    mutable: true,
    bounds: { min: 1, max: 10, scale: "linear" },
    subsystem: "memory",
    rationale: "Default mem0 search top_k; raising it increases external recall breadth and cost."
  },
  "mem0.defaultSearchThreshold": {
    value: 0.1,
    class: "T",
    mutable: true,
    bounds: { min: 0, max: 1, scale: "linear" },
    subsystem: "memory",
    rationale: "Default mem0 search threshold; raising it drops marginal semantic recall."
  },
  "mem0.defaultListPageSize": {
    value: 50,
    class: "T",
    mutable: true,
    bounds: { min: 1, max: 100, scale: "linear" },
    subsystem: "memory",
    rationale: "Default mem0 list page size; raising it increases provider payload per page."
  },
  "mem0.offloadPlanMaxCandidates": {
    value: 12,
    class: "T",
    mutable: true,
    bounds: { min: 1, max: 50, scale: "linear" },
    subsystem: "memory",
    rationale: "Maximum candidate memories in offload plans; raising it increases review load."
  },
  "mem0.failureSearchLimit": {
    value: 5,
    class: "T",
    mutable: true,
    bounds: { min: 1, max: 10, scale: "linear" },
    subsystem: "memory",
    rationale: "Mem0 anti-pattern search hits on failure path; raising it can surface more lessons at higher cost."
  },
  "sessionIntent.maxText": {
    value: 240,
    class: "T",
    mutable: true,
    bounds: { min: 80, max: 480, scale: "linear" },
    subsystem: "memory",
    rationale: "Maximum sanitized session-intent text length; raising it stores richer intent in frames and cache keys."
  },
  "sessionIntent.maxTokens": {
    value: 32,
    class: "T",
    mutable: true,
    bounds: { min: 4, max: 64, scale: "linear" },
    subsystem: "memory",
    rationale: "Maximum distinct session-intent tokens; raising it lets intent affect more hint matching."
  },
  "sessionIntent.maxPreviewTokens": {
    value: 8,
    class: "T",
    mutable: true,
    bounds: { min: 2, max: 16, scale: "linear" },
    subsystem: "memory",
    rationale: "Maximum session-intent preview tokens; raising it adds explainability text to frames."
  },
  "sessionIntent.minTokenLength": {
    value: 3,
    class: "T",
    mutable: true,
    bounds: { min: 2, max: 6, scale: "linear" },
    subsystem: "memory",
    rationale: "Minimum session-intent token length; raising it drops short anchors like API/MCP."
  }
});
