import { SYSTEM_EVAL_SPEC } from "./system-eval/spec.js";
import type { BenchScenarioVerdict } from "./types.js";

/**
 * Where a claimed scenario lives. `contrast` (corpus/contrast) holds scenarios that exist only to
 * back a claim about a DARK subsystem: pinned known gaps at the default tuning, kept out of
 * corpus/public so they do not raise the bar every candidate must clear there (strict offline
 * readiness fails a candidate on any public gap it leaves open).
 */
export type L0ArmContrastCorpus = "public" | "generated" | "contrast" | "vector-arm";

export interface L0ArmContrastClaim {
  /** Stable claim id. */
  id: string;
  /** The subsystem, in words. */
  subsystem: string;
  /** The knob that switches it (for reports; the arms below are what actually run). */
  knob: string;
  /** Sparse overrides over DEFAULT_TUNING for the subsystem-ON arm ({} = the default). */
  on: Readonly<Record<string, unknown>>;
  /** Sparse overrides over DEFAULT_TUNING for the subsystem-OFF arm ({} = the default). */
  off: Readonly<Record<string, unknown>>;
  /** The scenarios that claim the ON arm scores better than the OFF arm. */
  scenarios: ReadonlyArray<{ corpus: L0ArmContrastCorpus; scenarioId: string }>;
  /**
   * Also require each claimed scenario's ON arm to meet its own bar (zero hard violations and
   * composite >= minScore). ON beating OFF while short of that bar is WEAKENED, and the claim
   * fails. Set it on every claim whose ON arm passes its scenarios on the healthy code; the arm
   * contrast test fails a claim that could set it and does not.
   */
  onMeetsBar?: boolean;
}

/**
 * The composite delta a claimed scenario must clear. L0 runs are deterministic, so "noise" is
 * the frozen SystemEval noise band rather than a sampling error; the smallest real subsystem
 * effect measured on the corpus (0.111, usage feedback breaking a tie) is an order larger.
 */
export const L0_ARM_CONTRAST_MIN_DELTA: number = SYSTEM_EVAL_SPEC.noiseBand;

const AUTHORITY_SCENARIOS = [
  { corpus: "public", scenarioId: "authority-inferred-fact-never-federated" },
  { corpus: "public", scenarioId: "authority-mutual-supersession-no-current-side" },
  { corpus: "public", scenarioId: "authority-supersedes-current-outranks-retired" },
  { corpus: "generated", scenarioId: "generated-conflicting-authority-17" }
] as const;

/**
 * One claim per retrieval subsystem the 2026-09-12 review switched off without moving the corpus
 * (P0-14), plus the vector arm the cosine floor governs. Every claim is backed by a scenario that
 * exists for it; `test/arm-contrast.test.ts` runs them all as part of the bench suite.
 */
export const L0_ARM_CONTRAST_CLAIMS: readonly L0ArmContrastClaim[] = [
  {
    id: "authority-context",
    subsystem: "authority context (deprecated alias: demotion + annotation)",
    knob: "retrieval.authorityContextEnabled",
    on: { "retrieval.authorityContextEnabled": 1 },
    off: {},
    scenarios: AUTHORITY_SCENARIOS,
    onMeetsBar: true
  },
  {
    id: "authority-demotion",
    subsystem: "authority score demotion (superseded, low-confidence, inferred)",
    knob: "retrieval.authorityDemotionEnabled",
    on: { "retrieval.authorityDemotionEnabled": 1 },
    off: {},
    scenarios: AUTHORITY_SCENARIOS,
    onMeetsBar: true
  },
  {
    id: "explicit-supersession-drop",
    subsystem: "explicit supersession drop",
    knob: "retrieval.explicitSupersessionDropEnabled",
    on: { "retrieval.explicitSupersessionDropEnabled": 1 },
    off: {},
    scenarios: [
      { corpus: "public", scenarioId: "authority-mutual-supersession-no-current-side" },
      { corpus: "public", scenarioId: "authority-supersedes-current-outranks-retired" }
    ],
    onMeetsBar: true
  },
  {
    id: "entity-anchor",
    subsystem: "soft entity anchoring",
    knob: "retrieval.entityAnchorEnabled",
    on: { "retrieval.entityAnchorEnabled": 1 },
    off: {},
    scenarios: [{ corpus: "contrast", scenarioId: "rank-entity-anchor-named-system" }],
    onMeetsBar: true
  },
  {
    id: "slug-exact-match",
    subsystem: "slug/title exact-match branch",
    knob: "retrieval.slugExactMatchEnabled",
    on: {},
    off: { "retrieval.slugExactMatchEnabled": 0 },
    scenarios: [{ corpus: "public", scenarioId: "rank-slug-exact-match-bare-slug" }],
    onMeetsBar: true
  },
  {
    id: "usage-boost",
    subsystem: "usage-feedback boost",
    knob: "retrieval.usageMaxBoost",
    on: {},
    off: { "retrieval.usageMaxBoost": 0 },
    scenarios: [{ corpus: "public", scenarioId: "rank-usage-feedback-breaks-relevance-tie" }],
    onMeetsBar: true
  },
  {
    id: "vector-arm",
    subsystem: "vector-arm admission (the review's cosineFloor=0.99 ablation shuts it)",
    knob: "retrieval.cosineFloor",
    on: {},
    off: { "retrieval.cosineFloor": 0.99 },
    scenarios: [{ corpus: "vector-arm", scenarioId: "vector-arm-semantic-neighbour-admitted" }],
    onMeetsBar: true
  },
  {
    id: "cosine-floor",
    subsystem: "cosine floor as a noise filter",
    knob: "retrieval.cosineFloor",
    on: { "retrieval.cosineFloor": 0.3 },
    off: {},
    scenarios: [{ corpus: "vector-arm", scenarioId: "vector-arm-weak-neighbour-floored" }],
    onMeetsBar: true
  }
];

export type L0ArmContrastVerdict = "DISCRIMINATES" | "NO_CONTRAST" | "WEAKENED" | "INVERTED" | "MISSING_SCENARIO";

export interface L0ArmObservation {
  composite: number;
  violationCount: number;
  verdict: BenchScenarioVerdict;
}

export interface L0ArmContrastScenarioResult {
  corpus: L0ArmContrastCorpus;
  scenarioId: string;
  verdict: L0ArmContrastVerdict;
  /** The scenario's own bar for its ON arm (null when the scenario is missing). */
  onBar: { minScore: number; met: boolean } | null;
  on: L0ArmObservation | null;
  off: L0ArmObservation | null;
  /** on.composite - off.composite (null when the scenario is missing). */
  compositeDelta: number | null;
  /** off.violationCount - on.violationCount: positive when the ON arm removed violations. */
  violationDelta: number | null;
}

export interface L0ArmContrastResult {
  claimId: string;
  subsystem: string;
  knob: string;
  verdict: L0ArmContrastVerdict;
  passed: boolean;
  scenarios: L0ArmContrastScenarioResult[];
  /** One human line naming what failed; empty string when the claim holds. */
  detail: string;
}

export interface L0ArmContrastReport {
  passed: boolean;
  minDelta: number;
  results: L0ArmContrastResult[];
  failures: string[];
}


/**
 * The verdict for one claimed scenario. ON must be better on at least one axis (composite by
 * more than `minDelta`, or fewer hard violations) and worse on none; a composite move inside
 * the noise band is no move at all.
 */
export function classifyArmContrast(
  on: Pick<L0ArmObservation, "composite" | "violationCount">,
  off: Pick<L0ArmObservation, "composite" | "violationCount">,
  minDelta: number = L0_ARM_CONTRAST_MIN_DELTA
): Exclude<L0ArmContrastVerdict, "MISSING_SCENARIO"> {
  if (!Number.isFinite(minDelta) || minDelta < 0) throw new Error(`arm contrast minDelta must be a finite non-negative number, got ${minDelta}.`);
  const compositeDelta = on.composite - off.composite;
  const violationDelta = off.violationCount - on.violationCount;
  if (compositeDelta <= -minDelta || violationDelta < 0) return "INVERTED";
  if (compositeDelta >= minDelta || violationDelta > 0) return "DISCRIMINATES";
  return "NO_CONTRAST";
}
