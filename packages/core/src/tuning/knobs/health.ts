import type { HubTuningKnob } from "../types.js";

// Owned by ctx-v3 T1a: the rolling time window for the retrieval health axis.
// Without it the axis heals only by dataset row turnover, so healed wounds and
// stale successes both linger; the window ages both out honestly.
// Consumers import accessors (knobNumber et al.), never these literals.

export const healthKnobs: Readonly<Record<string, HubTuningKnob<unknown>>> = Object.freeze({
  "health.retrievalAxisWindowDays": {
    value: 14,
    class: "T",
    mutable: true,
    bounds: { min: 1, max: 365, scale: "linear" },
    subsystem: "health",
    rationale: "Rolling window (days) over which retrieval receipts and usage feed the retrieval health axis; shrinking it makes the score react faster to recent degradation, widening it smooths over transient dips but lets stale signal linger."
  }
});
