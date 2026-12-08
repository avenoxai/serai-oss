import type { HubTuning, HubTuningKnob } from "./types.js";
import { delegationKnobs } from "./knobs/delegation.js";
import { documentsKnobs } from "./knobs/documents.js";
import { emissionKnobs } from "./knobs/emission.js";
import { embeddingKnobs } from "./knobs/embedding.js";
import { frameKnobs } from "./knobs/frame.js";
import { healthKnobs } from "./knobs/health.js";
import { hintsKnobs } from "./knobs/hints.js";
import { memoryKnobs } from "./knobs/memory.js";
import { policyTtlKnobs } from "./knobs/policy-ttl.js";
import { retrievalKnobs } from "./knobs/retrieval.js";
import { securityKnobs } from "./knobs/security.js";
import { skillForgeKnobs } from "./knobs/skill-forge.js";
import { tokenizerKnobs } from "./knobs/tokenizer.js";

export const DEFAULT_TUNING_VERSION = "1.0.0";

/** Merges per-subsystem knob maps into one registry. Throws on duplicate keys —
 * two extraction lanes landing the same knob must collide loudly at module load,
 * never last-write-wins silently. */
export function assembleTuningKnobs(
  ...maps: Array<Readonly<Record<string, HubTuningKnob<unknown>>>>
): Record<string, HubTuningKnob<unknown>> {
  const knobs: Record<string, HubTuningKnob<unknown>> = {};
  for (const map of maps) {
    for (const [knobKey, knob] of Object.entries(map)) {
      if (knobs[knobKey]) {
        throw new Error(`Duplicate tuning knob key: ${knobKey}`);
      }
      knobs[knobKey] = knob;
    }
  }
  return knobs;
}

/** The incumbent tuning — a code literal, frozen. The optimizer mutates via
 * workspace overrides (applyTuningOverrides), never this object. Knob defaults
 * live in ./knobs/<subsystem>.ts; this file only assembles. */
export const DEFAULT_TUNING: HubTuning = Object.freeze({
  tuningVersion: DEFAULT_TUNING_VERSION,
  knobs: Object.freeze(
    assembleTuningKnobs(
      retrievalKnobs,
      frameKnobs,
      hintsKnobs,
      skillForgeKnobs,
      delegationKnobs,
      emissionKnobs,
      memoryKnobs,
      policyTtlKnobs,
      embeddingKnobs,
      tokenizerKnobs,
      documentsKnobs,
      securityKnobs,
      healthKnobs
    )
  )
});
