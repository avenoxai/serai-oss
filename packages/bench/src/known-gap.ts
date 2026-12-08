import { DEFAULT_TUNING, type HubTuning } from "@serai/core";
import { scenarioSourceFile } from "./scenario-source.js";
import { SYSTEM_EVAL_SPEC } from "./system-eval/spec.js";
import {
  BENCH_DEFAULT_MIN_SCORE,
  BENCH_KNOWN_GAP_BREACH_VERDICTS,
  BENCH_KNOWN_GAP_TOLERANCE,
  type BenchKnownGapBreach,
  type BenchScenario,
  type BenchScenarioVerdict
} from "./types.js";

/**
 * Known-gap verdicts (HUBREV-P2 / P0-26). A known gap used to be a free pass: the runner
 * hardcoded `passed: true` and dropped it from every aggregate, so a scenario could regress to
 * noise, or quietly start passing, and the bench stayed green either way. A known gap is now a
 * PINNED SHORTFALL: it carries why it falls short (`knownGapReason`) and exactly how short
 * (`expectedComposite`, `expectedViolationCount`), and a run on the baseline tuning is red
 * unless it still scores exactly that.
 */

type KnownGapFields = Pick<
  BenchScenario,
  "knownGap" | "knownGapReason" | "expectedComposite" | "expectedViolationCount" | "knownGapPinMode" | "knownGapPinSource" | "minScore"
>;

export interface KnownGapExpectationIssue {
  field: "knownGap" | "knownGapReason" | "expectedComposite" | "expectedViolationCount" | "knownGapPinMode" | "knownGapPinSource";
  message: string;
}

/**
 * Why a scenario's known-gap declaration is not a usable pin, or undefined when it is (or when
 * the scenario declares no gap at all). The corpus loader throws on it; the runner turns it into
 * a KNOWN_GAP_UNPINNED verdict for scenarios built in code, which never pass through the loader.
 */
export function knownGapExpectationIssue(scenario: KnownGapFields): KnownGapExpectationIssue | undefined {
  if (scenario.knownGap === undefined) {
    for (const field of ["knownGapReason", "expectedComposite", "expectedViolationCount", "knownGapPinMode", "knownGapPinSource"] as const) {
      if (scenario[field] !== undefined) return { field, message: "is only valid on a knownGap scenario" };
    }
    return undefined;
  }
  if (typeof scenario.knownGap !== "string" || scenario.knownGap.trim().length === 0) {
    return { field: "knownGap", message: "must be a non-empty string" };
  }
  if (typeof scenario.knownGapReason !== "string" || scenario.knownGapReason.trim().length === 0) {
    return { field: "knownGapReason", message: "is required with knownGap: say why the default path falls short" };
  }
  const expected = scenario.expectedComposite;
  if (typeof expected !== "number" || !Number.isFinite(expected) || expected < 0 || expected > 1) {
    return { field: "expectedComposite", message: "is required with knownGap and must be a number between 0 and 1" };
  }
  const expectedViolations = scenario.expectedViolationCount;
  if (expectedViolations !== undefined && (!Number.isInteger(expectedViolations) || expectedViolations < 0)) {
    return { field: "expectedViolationCount", message: "must be a non-negative integer" };
  }
  if (scenario.knownGapPinMode !== undefined && scenario.knownGapPinMode !== "exact" && scenario.knownGapPinMode !== "at-least") {
    return { field: "knownGapPinMode", message: "must be exact or at-least" };
  }
  if (scenario.knownGapPinSource !== undefined &&
    (typeof scenario.knownGapPinSource !== "string" || scenario.knownGapPinSource.trim().length === 0)) {
    return { field: "knownGapPinSource", message: "must be a non-empty string" };
  }
  const minScore = scenario.minScore ?? BENCH_DEFAULT_MIN_SCORE;
  if ((expectedViolations ?? 0) === 0 && expected >= minScore) {
    return {
      field: "expectedComposite",
      message: `${expected} with no expected violations meets minScore ${minScore}: a known gap must pin a shortfall`
    };
  }
  return undefined;
}

export function meetsScenarioBar(
  scenario: Pick<BenchScenario, "minScore">,
  observed: { composite: number; violationCount: number }
): boolean {
  return observed.violationCount === 0 && observed.composite >= (scenario.minScore ?? BENCH_DEFAULT_MIN_SCORE);
}

/** The verdict for one scored result; see BenchScenarioVerdict for what each one means. */
export function classifyScenarioVerdict(
  scenario: KnownGapFields,
  observed: { composite: number; violationCount: number }
): BenchScenarioVerdict {
  const meetsBar = meetsScenarioBar(scenario, observed);
  if (scenario.knownGap === undefined) return meetsBar ? "PASS" : "FAIL";
  if (knownGapExpectationIssue(scenario)) return "KNOWN_GAP_UNPINNED";
  if (meetsBar) return "KNOWN_GAP_UNEXPECTED_PASS";
  const expected = scenario.expectedComposite as number;
  const expectedViolations = scenario.expectedViolationCount ?? 0;
  // Worse on either axis is a regression, even if the other axis improved: a known gap may not
  // trade a hard violation for composite (or the reverse) without a human re-pinning it.
  if (observed.composite < expected - BENCH_KNOWN_GAP_TOLERANCE || observed.violationCount > expectedViolations) {
    return "KNOWN_GAP_REGRESSED";
  }
  // An "at-least" pin is a floor: still short of the bar and no worse than pinned is what it expects.
  if (scenario.knownGapPinMode !== "at-least" &&
    (observed.composite > expected + BENCH_KNOWN_GAP_TOLERANCE || observed.violationCount < expectedViolations)) {
    return "KNOWN_GAP_IMPROVED";
  }
  return "EXPECTED_SHORTFALL";
}

export function isKnownGapBreach(verdict: BenchScenarioVerdict): boolean {
  return BENCH_KNOWN_GAP_BREACH_VERDICTS.includes(verdict);
}

function fixed(value: number): string {
  return value.toFixed(4);
}

/** The digest a public-corpus pin edit must re-bless (read by perf:compare / perf:gate, not by `pnpm test`). */
export const PUBLIC_CORPUS_DIGEST_NOTE = "then re-bless l0.public_corpus.digest in .bench/baselines/accepted.json";

/**
 * Where to edit a scenario's pin: its declared `knownGapPinSource` (in-code donors, generator
 * templates, the vector arm), else the corpus file `loadCorpusDir` read it from, else null.
 */
export function knownGapPinSource(scenario: BenchScenario): string | null {
  if (typeof scenario.knownGapPinSource === "string" && scenario.knownGapPinSource.trim()) return scenario.knownGapPinSource;
  const file = scenarioSourceFile(scenario);
  if (!file) return null;
  return file.includes("packages/bench/corpus/public/") ? `${file}, ${PUBLIC_CORPUS_DIGEST_NOTE}` : file;
}

/** A breach entry for a corpus report, or undefined when the verdict is not a breach. */
export function describeKnownGapBreach(
  scenario: BenchScenario,
  observed: { composite: number; violationCount: number; verdict: BenchScenarioVerdict }
): BenchKnownGapBreach | undefined {
  if (!isKnownGapBreach(observed.verdict)) return undefined;
  const expectedComposite = typeof scenario.expectedComposite === "number" ? scenario.expectedComposite : null;
  const expectedViolationCount = expectedComposite === null ? null : scenario.expectedViolationCount ?? 0;
  const pinSource = knownGapPinSource(scenario);
  const where = pinSource ?? "the scenario's definition (no source recorded)";
  const measured = `composite ${fixed(observed.composite)}, ${observed.violationCount} violation(s)`;
  const pinned = expectedComposite === null
    ? "no pin"
    : `pinned composite ${fixed(expectedComposite)}, ${expectedViolationCount} violation(s)`;
  let detail: string;
  switch (observed.verdict) {
    case "KNOWN_GAP_REGRESSED":
      detail = `known gap REGRESSED: ${measured} is worse than its ${pinned}; fix the regression, or if the new score is intended re-pin expectedComposite/expectedViolationCount in ${where}`;
      break;
    case "KNOWN_GAP_IMPROVED":
      detail = `known gap moved: ${measured} is better than its ${pinned} but still short of its bar; re-pin expectedComposite/expectedViolationCount in ${where}`;
      break;
    case "KNOWN_GAP_UNEXPECTED_PASS":
      detail = `known gap unexpectedly PASSES (${measured}, minScore ${scenario.minScore ?? BENCH_DEFAULT_MIN_SCORE}); the gap closed: drop knownGap and its pins in ${where} and let it gate`;
      break;
    default: {
      const issue = knownGapExpectationIssue(scenario);
      detail = `known gap is UNPINNED: ${issue ? `${issue.field} ${issue.message}` : "no valid expectation"}; pin it in ${where}`;
    }
  }
  return {
    scenarioId: scenario.scenarioId,
    verdict: observed.verdict,
    composite: observed.composite,
    expectedComposite,
    violationCount: observed.violationCount,
    expectedViolationCount,
    pinSource,
    detail: `${scenario.scenarioId}: ${detail}`
  };
}

function knobValueKey(value: unknown): string {
  return JSON.stringify(value) ?? "undefined";
}

/**
 * True when `tuning` is absent or every knob carries its DEFAULT_TUNING value — the arm the
 * known-gap pins were recorded under. Compared by value, not by `tuningVersion`, because a
 * candidate descriptor stamps a new version on a sparse override that may change nothing.
 */
export function isBaselineTuning(tuning?: HubTuning): boolean {
  if (!tuning) return true;
  const keys = new Set([...Object.keys(DEFAULT_TUNING.knobs), ...Object.keys(tuning.knobs)]);
  for (const key of keys) {
    if (knobValueKey(DEFAULT_TUNING.knobs[key]?.value) !== knobValueKey(tuning.knobs[key]?.value)) return false;
  }
  return true;
}

function declaredL0CompositeFloor(): number {
  const floor = SYSTEM_EVAL_SPEC.floors.find((entry) => entry.key === "l0_composite");
  if (!floor || floor.direction !== "atLeast") {
    throw new Error("SYSTEM_EVAL_SPEC must declare an atLeast l0_composite floor for the public L0 corpus.");
  }
  return floor.threshold;
}

/**
 * The declared aggregate floor for the public L0 corpus: the frozen SystemEval `l0_composite`
 * floor, whose named harness is `bench-run`. One number, declared once in the spec, so the CLI
 * run, the bench suite and `measure:release` cannot drift apart. A `bench-run` over the public
 * corpus whose scored mean composite falls below it is red, even when every scenario clears its
 * own (lower) minScore.
 */
export const BENCH_PUBLIC_CORPUS_AGGREGATE_FLOOR: number = declaredL0CompositeFloor();
