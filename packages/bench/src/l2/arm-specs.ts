import {
  DEFAULT_TUNING,
  validateTuningOverrideValues,
  type HubTuning,
  type HubTuningOverrideValues
} from "@serai/core";
import {
  L2_PROMPT_FRAGMENT_IDS,
  type L2ArmId,
  type L2ArmSpec,
  type L2PromptFragmentId,
  type L2TaskFamily
} from "./types.js";

export const L2_STYLE_MARKER_PREFIX = "[[SERAI_STYLE:";

export interface L2PromptFragmentDefinition {
  id: L2PromptFragmentId;
  text: string;
  expectedOutputMarker?: string;
  executorOnly: boolean;
}

const MICRO_TERSE_V1 = [
  "Keep every technical fact; make the response terse.",
  "Delete greetings, filler, repetition, and narration of obvious steps.",
  "Fragments are fine when meaning stays exact.",
  "Keep code, commands, paths, identifiers, and error strings byte-exact.",
  "Use the pattern: [thing] [state/action] [reason]. [next step].",
  `End the final response with ${L2_STYLE_MARKER_PREFIX}micro-terse-v1]].`
].join("\n");

const CONTRACT_TERSE_V1 = [
  "This output contract applies to all prose in the response.",
  "Respond terse; retain all technical substance and remove filler.",
  "Drop articles and pleasantries; fragments are acceptable.",
  "Keep code, commands, paths, identifiers, and error strings byte-exact.",
  "State security warnings, irreversible actions, and genuine uncertainty explicitly.",
  `End the final response with ${L2_STYLE_MARKER_PREFIX}contract-terse-v1]].`
].join("\n");

const CONTRACT_YAGNI_V1 = [
  "Apply this YAGNI ladder only to the requested executor task.",
  "1. Name the concrete requested outcome.",
  "2. Inspect only evidence needed to produce that outcome.",
  "3. Implement the smallest complete change.",
  "4. Preserve unrelated behavior and interfaces.",
  "5. Add no speculative abstraction, option, fallback, or compatibility layer.",
  "6. Keep validation proportional to the touched behavior.",
  "7. Stop when the requested outcome and checks are complete.",
  "Report result first, then material evidence.",
  "Keep code, commands, paths, identifiers, and error strings byte-exact.",
  "Call out genuine uncertainty instead of inventing scope.",
  `End the final response with ${L2_STYLE_MARKER_PREFIX}contract-yagni-v1]].`
].join("\n");

export const L2_PROMPT_FRAGMENT_REGISTRY: Readonly<Record<L2PromptFragmentId, L2PromptFragmentDefinition>> =
  Object.freeze({
    control: Object.freeze({
      id: "control",
      text: "",
      executorOnly: false
    }),
    "micro-terse-v1": Object.freeze({
      id: "micro-terse-v1",
      text: MICRO_TERSE_V1,
      expectedOutputMarker: `${L2_STYLE_MARKER_PREFIX}micro-terse-v1]]`,
      executorOnly: false
    }),
    "contract-terse-v1": Object.freeze({
      id: "contract-terse-v1",
      text: CONTRACT_TERSE_V1,
      expectedOutputMarker: `${L2_STYLE_MARKER_PREFIX}contract-terse-v1]]`,
      executorOnly: false
    }),
    "contract-yagni-v1": Object.freeze({
      id: "contract-yagni-v1",
      text: CONTRACT_YAGNI_V1,
      expectedOutputMarker: `${L2_STYLE_MARKER_PREFIX}contract-yagni-v1]]`,
      executorOnly: true
    })
  });

export const L2_CONTROL_ARM_SPEC: Readonly<L2ArmSpec> = Object.freeze({
  promptFragment: "control"
});

const EXECUTOR_TASK_FAMILIES = new Set<L2TaskFamily>([
  "anti-pattern",
  "convention",
  "procedure",
  "synthesis"
]);

export function isL2ExecutorTaskFamily(family: L2TaskFamily): boolean {
  return EXECUTOR_TASK_FAMILIES.has(family);
}

export function parseL2ArmSpec(value: unknown, context = "L2 arm spec"): L2ArmSpec {
  if (value === undefined || value === null) return { ...L2_CONTROL_ARM_SPEC };
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${context} must be an object.`);
  }
  const fragment = (value as Record<string, unknown>).promptFragment ?? "control";
  if (typeof fragment !== "string" || !(L2_PROMPT_FRAGMENT_IDS as readonly string[]).includes(fragment)) {
    throw new Error(
      `Unknown L2 promptFragment "${String(fragment)}". Expected one of: ${L2_PROMPT_FRAGMENT_IDS.join(", ")}.`
    );
  }
  return { promptFragment: fragment as L2PromptFragmentId };
}

export function resolveL2PromptFragment(spec: L2ArmSpec | undefined): L2PromptFragmentDefinition {
  return L2_PROMPT_FRAGMENT_REGISTRY[spec?.promptFragment ?? "control"];
}

/** Frozen A1+A2 candidate values. Entity anchoring is deliberately absent: it
 * belongs only to hub-v2e so the sweep can identify its marginal effect. */
export const L2_HUB_V2_TUNING_OVERRIDES: Readonly<HubTuningOverrideValues> = Object.freeze({
  "frame.sufficiencyGateEnabled": 1,
  "frame.evidencePresentationEnabled": 1,
  "retrieval.lexicalIdfEnabled": 1,
  "retrieval.fusionMode": 1,
  "retrieval.rerankMode": 1,
  "retrieval.relevanceFloor": 0.5,
  "retrieval.cosineFloor": 0.3,
  "retrieval.autocutEnabled": 1,
  "retrieval.authorityContextEnabled": 1
});

export const L2_SWEEP_ARM_TUNING_OVERRIDES: Readonly<
  Partial<Record<L2ArmId, Readonly<HubTuningOverrideValues>>>
> = Object.freeze({
  "hub-v2": L2_HUB_V2_TUNING_OVERRIDES,
  "hub-v2e": Object.freeze({
    ...L2_HUB_V2_TUNING_OVERRIDES,
    "retrieval.entityAnchorEnabled": 1
  }),
  "hub-pointer": Object.freeze({
    ...L2_HUB_V2_TUNING_OVERRIDES,
    "frame.pointerManifestEnabled": 1
  })
});

/** Resolve and validate before a run spec can reach an adapter. This intentionally
 * rejects hub-pointer until its render knob lands in the core registry. */
export function resolveL2ArmTuningOverrides(
  arm: L2ArmId,
  tuning: HubTuning = DEFAULT_TUNING
): Record<string, unknown> | undefined {
  const values = L2_SWEEP_ARM_TUNING_OVERRIDES[arm];
  if (!values) return undefined;
  const issues = validateTuningOverrideValues(values, tuning);
  if (issues.length > 0) {
    const detail = issues
      .map((issue) => `"${issue.knobKey}" (${issue.code}: ${issue.message})`)
      .join("; ");
    throw new Error(`Cannot build L2 agent run spec for arm "${arm}": invalid tuning knob ${detail}.`);
  }
  return { ...values };
}
