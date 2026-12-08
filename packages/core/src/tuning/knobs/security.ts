import type { HubTuningKnob } from "../types.js";

// Security invariants (hub-tuning-v1.md §1-§2): bench-readable, never optimizer-mutable.
// Consumers import accessors (knobNumber et al.), never these literals.

export const securityKnobs: Readonly<Record<string, HubTuningKnob<unknown>>> = Object.freeze({
  "secret.highEntropyThreshold": {
    value: 3.8,
    class: "SEC",
    mutable: false,
    bounds: { min: 3.8, max: 3.8, scale: "linear" },
    subsystem: "security",
    rationale: "Reserved entropy floor for explicitly-labeled credential values. No detector consumes it today: labeled credential assignments are flagged by shape, not by measured entropy. If an entropy gate lands, lowering it increases false positives and raising it risks leakage."
  },
  "secret.minTokenLength": {
    value: 32,
    class: "SEC",
    mutable: false,
    bounds: { min: 32, max: 32, scale: "linear" },
    subsystem: "security",
    rationale: "Minimum labeled credential token length for high-entropy and base64/hex-shaped detection."
  },
  "secret.longNumericMinLength": {
    value: 16,
    class: "SEC",
    mutable: false,
    bounds: { min: 16, max: 16, scale: "linear" },
    subsystem: "security",
    rationale: "Minimum length for labeled numeric secrets; raising it can leak PIN-like credentials."
  },
  "secret.seraiTokenMinLength": {
    value: 20,
    class: "SEC",
    mutable: false,
    bounds: { min: 20, max: 20, scale: "linear" },
    subsystem: "security",
    rationale: "Minimum suffix length for Serai sat_, serai_pat_, and serai_sk_ token detection."
  },
  "secret.claimCodeGroupCount": {
    value: 3,
    class: "SEC",
    mutable: false,
    bounds: { min: 3, max: 3, scale: "linear" },
    subsystem: "security",
    rationale: "Number of dash-separated groups in Serai one-time claim-code detection."
  },
  "secret.claimCodeGroupLength": {
    value: 4,
    class: "SEC",
    mutable: false,
    bounds: { min: 4, max: 4, scale: "linear" },
    subsystem: "security",
    rationale: "Characters per Serai one-time claim-code group; changing it breaks claim-code redaction parity."
  }
});
