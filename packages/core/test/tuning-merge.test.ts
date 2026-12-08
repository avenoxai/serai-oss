import { describe, expect, it } from "vitest";
import { applyTuningOverrides } from "../src/tuning/validate.js";
import { DEFAULT_TUNING } from "../src/tuning/defaults.js";
import { knobNumber } from "../src/tuning/accessors.js";
import type { HubTuningOverrideValues } from "../src/tuning/types.js";

describe("Tuning Merge Prototype Invariance", () => {
  const knobKey = "retrieval.opportunisticRepairLimit";
  const baseValue = knobNumber(knobKey, DEFAULT_TUNING);
  const min = DEFAULT_TUNING.knobs[knobKey]?.bounds?.min;
  if (typeof min !== "number") throw new Error(`${knobKey} must declare a numeric lower bound for this suite`);
  // Below the declared lower bound, so write-time validation would refuse it as an own entry.
  const outOfBounds = min - 1;

  it("prevents unvalidated prototype inheritance from overriding knob values", () => {
    (Object.prototype as any)[knobKey] = outOfBounds;
    try {
      const tuning = applyTuningOverrides(DEFAULT_TUNING, {}, 1);
      const val = knobNumber(knobKey, tuning);
      expect(val).not.toBe(outOfBounds);
      expect(val).toBe(baseValue);
    } finally {
      delete (Object.prototype as any)[knobKey];
    }
    expect(knobKey in {}).toBe(false);
  });

  it("refuses the same value when it is an own entry", () => {
    expect(() => applyTuningOverrides(DEFAULT_TUNING, { [knobKey]: outOfBounds }, 1)).toThrow(
      /^Invalid tuning override: retrieval\.opportunisticRepairLimit \(out-of-bounds: /
    );
  });

  it.each([
    ["a plain object", (value: number): HubTuningOverrideValues => ({ [knobKey]: value })],
    ["an object with no prototype", (value: number): HubTuningOverrideValues =>
      Object.assign(Object.create(null) as HubTuningOverrideValues, { [knobKey]: value })]
  ])("still applies an own in-bounds override carried by %s", (_label, build) => {
    const override = baseValue === min ? min + 1 : min;
    const tuning = applyTuningOverrides(DEFAULT_TUNING, build(override), 3);
    expect(knobNumber(knobKey, tuning)).toBe(override);
    expect(tuning.tuningVersion).toBe(`${DEFAULT_TUNING.tuningVersion.split("+")[0]}+ws.3`);
    // Every other knob is the base knob, untouched.
    for (const [key, knob] of Object.entries(DEFAULT_TUNING.knobs)) {
      if (key !== knobKey) expect(tuning.knobs[key]).toBe(knob);
    }
  });
});
