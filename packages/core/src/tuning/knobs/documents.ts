import type { HubTuningKnob } from "../types.js";

// Owned by extraction lane 2 (hub-tuning-v1.md §5): document chunking/limit knobs.
// Consumers import accessors (knobNumber et al.), never these literals.

export const documentsKnobs: Readonly<Record<string, HubTuningKnob<unknown>>> = Object.freeze({
  "documents.contextDefaultMaxChunks": {
    value: 8,
    class: "T",
    mutable: true,
    bounds: { min: 1, max: 50, scale: "linear" },
    subsystem: "documents",
    rationale: "Default chunks returned for document context; raising it increases recall and payload."
  },
  "documents.contextMaxChunks": {
    value: 50,
    class: "S",
    mutable: false,
    bounds: { min: 1, max: 200, scale: "linear" },
    subsystem: "documents",
    rationale: "Hard cap for document context chunks; raising it allows heavier document reads."
  },
  "documents.searchDefaultMaxItems": {
    value: 10,
    class: "T",
    mutable: true,
    bounds: { min: 1, max: 50, scale: "linear" },
    subsystem: "documents",
    rationale: "Default keyword/semantic document search results; raising it broadens result payload."
  },
  "documents.searchMaxItems": {
    value: 50,
    class: "S",
    mutable: false,
    bounds: { min: 1, max: 200, scale: "linear" },
    subsystem: "documents",
    rationale: "Hard cap for document search results; raising it increases search payload."
  },
  "documents.provenanceStaleAfterDays": {
    value: 30,
    class: "T",
    mutable: true,
    bounds: { min: 1, max: 365, scale: "linear" },
    subsystem: "documents",
    rationale: "Age threshold for stale document provenance; raising it delays stale warnings."
  },
  "documents.graphMaxNodes": {
    value: 500,
    class: "S",
    mutable: false,
    bounds: { min: 50, max: 2000, scale: "linear" },
    subsystem: "documents",
    rationale: "Default max nodes in document graph; raising it makes graph builds heavier."
  },
  "documents.historyWindowDays": {
    value: 3,
    class: "T",
    mutable: true,
    bounds: { min: 1, max: 30, scale: "linear" },
    subsystem: "documents",
    rationale: "Revision history window default; raising it includes more history bytes."
  },
  "documents.historyMaxChanges": {
    value: 5,
    class: "T",
    mutable: true,
    bounds: { min: 1, max: 50, scale: "linear" },
    subsystem: "documents",
    rationale: "Fallback max revisions in history; raising it returns more changes."
  },
  "documents.historyMaxChangesCap": {
    value: 50,
    class: "S",
    mutable: false,
    bounds: { min: 1, max: 200, scale: "linear" },
    subsystem: "documents",
    rationale: "Hard cap for document history changes; raising it returns heavier history payloads."
  },
  "documents.historyMaxDiffLines": {
    value: 80,
    class: "T",
    mutable: true,
    bounds: { min: 2, max: 200, scale: "linear" },
    subsystem: "documents",
    rationale: "Max diff preview lines in document history; raising it returns larger diffs."
  },
  "documents.historyMaxDiffLinesCap": {
    value: 200,
    class: "S",
    mutable: false,
    bounds: { min: 2, max: 500, scale: "linear" },
    subsystem: "documents",
    rationale: "Hard cap for document diff preview lines; raising it increases history payload size."
  }
});
