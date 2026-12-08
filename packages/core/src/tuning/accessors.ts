import { DEFAULT_TUNING } from "./defaults.js";
import type { HubTuning, HubTuningKnob } from "./types.js";

// The ONLY sanctioned way for decision code to read a knob. Hot paths take an
// optional `tuning` parameter (resolved workspace tuning, or a replay candidate)
// and fall back to DEFAULT_TUNING — so the same pure function serves live
// requests, L1 counterfactual replay, and L2 candidate arms.
//
// An unknown key or a type mismatch throws: both are programmer errors that the
// standing registry test makes unreachable once extraction lands.

export function getTuningKnob(key: string, tuning: HubTuning = DEFAULT_TUNING): HubTuningKnob<unknown> {
  const knob = tuning.knobs[key];
  if (!knob) {
    throw new Error(`Unknown tuning knob: ${key}`);
  }
  return knob;
}

export function knobNumber(key: string, tuning?: HubTuning): number {
  const { value } = getTuningKnob(key, tuning);
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`Tuning knob ${key} is not a finite number`);
  }
  return value;
}

export function knobString(key: string, tuning?: HubTuning): string {
  const { value } = getTuningKnob(key, tuning);
  if (typeof value !== "string") {
    throw new Error(`Tuning knob ${key} is not a string`);
  }
  return value;
}

export function knobBoolean(key: string, tuning?: HubTuning): boolean {
  const { value } = getTuningKnob(key, tuning);
  if (typeof value !== "boolean") {
    throw new Error(`Tuning knob ${key} is not a boolean`);
  }
  return value;
}

export function knobStringList(key: string, tuning?: HubTuning): readonly string[] {
  const { value } = getTuningKnob(key, tuning);
  if (!Array.isArray(value) || !value.every((entry) => typeof entry === "string")) {
    throw new Error(`Tuning knob ${key} is not a string list`);
  }
  return value;
}
