import { applyTuningOverrides, DEFAULT_TUNING, type HubTuning } from "@serai/core";
import { meetsScenarioBar } from "./known-gap.js";
import { runScenario } from "./runner.js";
import { BENCH_DEFAULT_MIN_SCORE, type BenchScenario, type BenchScenarioResult } from "./types.js";
import { runVectorArmScenario, type VectorArmScenario } from "./vector-arm.js";
import { classifyArmContrast, L0_ARM_CONTRAST_MIN_DELTA, type L0ArmContrastClaim, type L0ArmContrastCorpus, type L0ArmContrastReport, type L0ArmContrastResult, type L0ArmContrastScenarioResult, type L0ArmContrastVerdict, type L0ArmObservation } from "./arm-contrast-contract.js";
export * from "./arm-contrast-contract.js";

/**
 * L0 ARM CONTRAST (HUBREV-P2 / P0-14). On 2026-09-12 the public corpus scored a bit-identical
 * 1.0000 with seven retrieval subsystems switched off: nothing in it depended on them, so the
 * bench could not tell a working subsystem from a dead one. A CLAIM names a subsystem, the knob
 * values that switch it on and off, and the scenarios that say the two arms must differ. The
 * contrast runs each claimed scenario under both arms and is red when any of them cannot tell
 * the arms apart (delta within noise), when the ON arm scores worse, or when a claimed scenario
 * is missing. A subsystem that is disabled, severed, or a no-op in the ON arm looks exactly like
 * the OFF arm, so it turns this red. A claim that also sets `onMeetsBar` is red when a claimed
 * scenario's ON arm still beats OFF but misses its own bar (WEAKENED): a subsystem that was cut
 * down rather than cut off.
 */

export interface L0ArmContrastCorpora {
  public: readonly BenchScenario[];
  generated: readonly BenchScenario[];
  contrast: readonly BenchScenario[];
  vectorArm: readonly VectorArmScenario[];
}

function armTuning(overrides: Readonly<Record<string, unknown>>): HubTuning | undefined {
  return Object.keys(overrides).length === 0 ? undefined : applyTuningOverrides(DEFAULT_TUNING, { ...overrides }, 0);
}

function violationTotal(result: BenchScenarioResult): number {
  return result.scorerResults.reduce((count, scorer) => count + scorer.violations.length, 0);
}

function observe(result: BenchScenarioResult): L0ArmObservation {
  return { composite: result.composite, violationCount: violationTotal(result), verdict: result.verdict };
}

async function runArm(
  corpora: L0ArmContrastCorpora,
  corpus: L0ArmContrastCorpus,
  scenarioId: string,
  tuning: HubTuning | undefined
): Promise<L0ArmObservation | null> {
  if (corpus === "vector-arm") {
    const input = corpora.vectorArm.find((entry) => entry.scenario.scenarioId === scenarioId);
    return input ? observe(await runVectorArmScenario(input, tuning)) : null;
  }
  const scenario = corpora[corpus].find((entry) => entry.scenarioId === scenarioId);
  return scenario ? observe(runScenario(scenario, tuning)) : null;
}

function scenarioDefinition(corpora: L0ArmContrastCorpora, corpus: L0ArmContrastCorpus, scenarioId: string): BenchScenario | undefined {
  if (corpus === "vector-arm") return corpora.vectorArm.find((entry) => entry.scenario.scenarioId === scenarioId)?.scenario;
  return corpora[corpus].find((entry) => entry.scenarioId === scenarioId);
}

const VERDICT_SEVERITY: Record<L0ArmContrastVerdict, number> = {
  DISCRIMINATES: 0,
  NO_CONTRAST: 1,
  WEAKENED: 2,
  INVERTED: 3,
  MISSING_SCENARIO: 4
};

function fixed(value: number): string {
  return value.toFixed(4);
}

function describeScenario(entry: L0ArmContrastScenarioResult): string {
  if (entry.verdict === "MISSING_SCENARIO") return `${entry.corpus}/${entry.scenarioId} is missing`;
  const { on, off } = entry;
  const bar = entry.verdict === "WEAKENED" && entry.onBar ? `; ON misses its bar: minScore ${entry.onBar.minScore}, 0v` : "";
  return `${entry.corpus}/${entry.scenarioId} ${entry.verdict} (on ${fixed(on!.composite)}/${on!.violationCount}v, off ${fixed(off!.composite)}/${off!.violationCount}v${bar})`;
}

/** Run one claim: every claimed scenario under the ON arm and the OFF arm. */
export async function runL0ArmContrast(
  claim: L0ArmContrastClaim,
  corpora: L0ArmContrastCorpora,
  opts: { minDelta?: number } = {}
): Promise<L0ArmContrastResult> {
  const minDelta = opts.minDelta ?? L0_ARM_CONTRAST_MIN_DELTA;
  const onTuning = armTuning(claim.on);
  const offTuning = armTuning(claim.off);
  const scenarios: L0ArmContrastScenarioResult[] = [];
  for (const { corpus, scenarioId } of claim.scenarios) {
    const on = await runArm(corpora, corpus, scenarioId, onTuning);
    const off = on ? await runArm(corpora, corpus, scenarioId, offTuning) : null;
    if (!on || !off) {
      scenarios.push({ corpus, scenarioId, verdict: "MISSING_SCENARIO", onBar: null, on, off, compositeDelta: null, violationDelta: null });
      continue;
    }
    // runArm found the scenario, so its definition is there too.
    const definition = scenarioDefinition(corpora, corpus, scenarioId)!;
    const onBar = { minScore: definition.minScore ?? BENCH_DEFAULT_MIN_SCORE, met: meetsScenarioBar(definition, on) };
    const contrastVerdict = classifyArmContrast(on, off, minDelta);
    // NO_CONTRAST and INVERTED already fail and say more; WEAKENED only refines a contrast that holds.
    const verdict = contrastVerdict === "DISCRIMINATES" && claim.onMeetsBar && !onBar.met ? "WEAKENED" : contrastVerdict;
    scenarios.push({
      corpus,
      scenarioId,
      verdict,
      onBar,
      on,
      off,
      compositeDelta: on.composite - off.composite,
      violationDelta: off.violationCount - on.violationCount
    });
  }
  // A claim with no scenario proves nothing: treat it as missing evidence, never a pass.
  const verdict = scenarios.length === 0
    ? "MISSING_SCENARIO"
    : scenarios.reduce<L0ArmContrastVerdict>(
        (worst, entry) => (VERDICT_SEVERITY[entry.verdict] > VERDICT_SEVERITY[worst] ? entry.verdict : worst),
        "DISCRIMINATES"
      );
  const failing = scenarios.filter((entry) => entry.verdict !== "DISCRIMINATES");
  return {
    claimId: claim.id,
    subsystem: claim.subsystem,
    knob: claim.knob,
    verdict,
    passed: verdict === "DISCRIMINATES",
    scenarios,
    detail: verdict === "DISCRIMINATES"
      ? ""
      : `${claim.id} (${claim.knob}): ${verdict}${scenarios.length === 0 ? ": the claim names no scenario" : `: ${failing.map(describeScenario).join("; ")}`}`
  };
}

/** Run every claim; the report is red if any claim fails. */
export async function runL0ArmContrasts(
  claims: readonly L0ArmContrastClaim[],
  corpora: L0ArmContrastCorpora,
  opts: { minDelta?: number } = {}
): Promise<L0ArmContrastReport> {
  const minDelta = opts.minDelta ?? L0_ARM_CONTRAST_MIN_DELTA;
  const results: L0ArmContrastResult[] = [];
  for (const claim of claims) results.push(await runL0ArmContrast(claim, corpora, { minDelta }));
  const failures = results.filter((result) => !result.passed).map((result) => result.detail);
  return { passed: claims.length > 0 && failures.length === 0, minDelta, results, failures };
}

function effectiveValues(overrides: Readonly<Record<string, unknown>>): string {
  const tuning = armTuning(overrides) ?? DEFAULT_TUNING;
  return JSON.stringify(Object.keys(tuning.knobs).sort().map((key) => [key, tuning.knobs[key]!.value]));
}

/**
 * Structural problems with a claim registry, as human lines (empty when it is sound): duplicate
 * ids, unknown or invalid knob values, arms that are the same tuning, and claims with no or
 * duplicate scenarios. The runner measures whatever it is given; this is the registry's lint.
 */
export function armContrastClaimIssues(claims: readonly L0ArmContrastClaim[]): string[] {
  const issues: string[] = [];
  const seen = new Set<string>();
  for (const claim of claims) {
    if (seen.has(claim.id)) issues.push(`${claim.id}: duplicate claim id`);
    seen.add(claim.id);
    if (!(claim.knob in DEFAULT_TUNING.knobs)) issues.push(`${claim.id}: unknown knob ${claim.knob}`);
    let armsValid = true;
    for (const [armName, arm] of [["on", claim.on], ["off", claim.off]] as const) {
      try {
        armTuning(arm);
      } catch (error) {
        armsValid = false;
        issues.push(`${claim.id}: ${armName} arm is not a valid tuning: ${(error as Error).message}`);
      }
    }
    if (armsValid && effectiveValues(claim.on) === effectiveValues(claim.off)) {
      issues.push(`${claim.id}: on and off arms are the same tuning`);
    }
    if (claim.scenarios.length === 0) issues.push(`${claim.id}: names no scenario`);
    const keys = claim.scenarios.map((entry) => `${entry.corpus}/${entry.scenarioId}`);
    if (new Set(keys).size !== keys.length) issues.push(`${claim.id}: names a scenario twice`);
  }
  return issues;
}
