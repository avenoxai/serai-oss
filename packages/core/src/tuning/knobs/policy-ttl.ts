import type { HubTuningKnob } from "../types.js";

// Owned by extraction lane 2 (hub-tuning-v1.md §5): mode/share/approval TTLs — governance: true on every knob here.
// Consumers import accessors (knobNumber et al.), never these literals.

/**
 * Bounds for the two approval-gate lifetimes, exported so the validation path in approvals.ts
 * can reject an out-of-range stamped marker against the SAME numbers the tuning validator
 * enforces, without importing the tuning registry (which would close an import cycle).
 */
export const GATE_REQUEST_TTL_MIN_MINUTES = 5;
export const GATE_REQUEST_TTL_MAX_MINUTES = 30 * 24 * 60;
export const GATE_GRANT_TTL_MIN_MINUTES = 5;
export const GATE_GRANT_TTL_MAX_MINUTES = 7 * 24 * 60;

export const policyTtlKnobs: Readonly<Record<string, HubTuningKnob<unknown>>> = Object.freeze({
  "modes.defaultModeTtlMs": {
    value: 86400000,
    class: "T",
    mutable: true,
    bounds: { min: 3_600_000, max: 7 * 24 * 60 * 60 * 1000, scale: "linear" },
    subsystem: "policyTtl",
    governance: true,
    rationale: "Default auto-expiry for mode activations; raising it leaves elevated modes active longer."
  },
  "sharing.readGrantTtlMs": {
    value: 604800000,
    class: "T",
    mutable: true,
    bounds: { min: 3_600_000, max: 30 * 24 * 60 * 60 * 1000, scale: "linear" },
    subsystem: "policyTtl",
    governance: true,
    rationale: "Default read share-grant TTL; raising it extends cross-workspace exposure."
  },
  "sharing.useGrantTtlMs": {
    value: 604800000,
    class: "T",
    mutable: true,
    bounds: { min: 3_600_000, max: 30 * 24 * 60 * 60 * 1000, scale: "linear" },
    subsystem: "policyTtl",
    governance: true,
    rationale: "Default use share-grant TTL; raising it extends delegated use exposure."
  },
  "sharing.writeGrantTtlMs": {
    value: 604800000,
    class: "T",
    mutable: true,
    bounds: { min: 3_600_000, max: 30 * 24 * 60 * 60 * 1000, scale: "linear" },
    subsystem: "policyTtl",
    governance: true,
    rationale: "Default write share-grant TTL; raising it extends cross-workspace write exposure."
  },
  "sharing.rawIoGrantTtlMs": {
    value: 86400000,
    class: "T",
    mutable: true,
    bounds: { min: 3_600_000, max: 7 * 24 * 60 * 60 * 1000, scale: "linear" },
    subsystem: "policyTtl",
    governance: true,
    rationale: "Default raw-I/O share-grant TTL; raising it extends sensitive raw access."
  },
  "sharing.maxGrantTtlMs": {
    value: 2592000000,
    class: "S",
    mutable: false,
    bounds: { min: 86_400_000, max: 90 * 24 * 60 * 60 * 1000, scale: "linear" },
    subsystem: "policyTtl",
    governance: true,
    rationale: "Hard max share-grant TTL; raising it permits longer exposure windows."
  },
  "approvals.listDefaultLimit": {
    value: 50,
    class: "T",
    mutable: true,
    bounds: { min: 10, max: 200, scale: "linear" },
    subsystem: "policyTtl",
    governance: true,
    rationale: "Default pending approval list size; raising it returns more gate rows per call."
  },
  "approvals.gateRequestTtlMinutes": {
    value: 10080,
    class: "T",
    mutable: true,
    bounds: { min: GATE_REQUEST_TTL_MIN_MINUTES, max: GATE_REQUEST_TTL_MAX_MINUTES, scale: "linear" },
    subsystem: "policyTtl",
    governance: true,
    rationale: "How long an approval the governed-invocation gate opened WAITS for a human decision, and the hard ceiling on the grant that decision produces: a granted approval is usable for 24 hours after the decision, and never later than 7 days after the request. Long enough to survive a weekend or a holiday so a request is not dead before anyone reads it, short enough that an unanswered request is swept instead of staying approvable for ever. Lowering it discards requests humans would still have answered AND shortens late-decided grants."
  },
  "approvals.gateGrantTtlMinutes": {
    value: 1440,
    class: "T",
    mutable: true,
    bounds: { min: GATE_GRANT_TTL_MIN_MINUTES, max: GATE_GRANT_TTL_MAX_MINUTES, scale: "linear" },
    subsystem: "policyTtl",
    governance: true,
    rationale: "How long a GRANTED gate approval stays usable, measured from the decision rather than from the request, so a slow human decision does not hand back an already-dead grant: a granted approval is usable for 24 hours after the decision, and never later than 7 days after the request (approvals.gateRequestTtlMinutes is the hard ceiling, which the durable reservation guard also enforces). Raising it lengthens the window in which a single human decision can still authorise the side effect."
  },
  "approvals.pendingStalenessTtlMs": {
    value: 1_800_000,
    class: "T",
    mutable: true,
    bounds: { min: 300_000, max: 7 * 24 * 60 * 60 * 1000, scale: "linear" },
    subsystem: "policyTtl",
    governance: true,
    rationale: "Age after which a pending approval/delegate question without an explicit expiresAt counts as stale in the UserPromptSubmit staleness check; raising it quiets the per-prompt nag, lowering it escalates sooner."
  }
});
