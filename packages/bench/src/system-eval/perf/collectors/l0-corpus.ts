import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { HubTuning } from "@serai/core";
import { loadCorpusDir } from "../../../corpus.js";
import { runScenario } from "../../../runner.js";
import { withFrozenClock } from "../../../micro/clock.js";
import { isBaselineTuning } from "../../../known-gap.js";
import { buildL0DiagnosticCoverage, type L0DiagnosticCoverage } from "../../../diagnostic-coverage.js";
import type { BenchScenario, BenchScenarioVerdict } from "../../../types.js";

export interface L0CorpusScenarioOutcome {
  scenarioId: string;
  composite: number;
  passed: boolean;
  /** Absent only when the scenario threw before it could be scored. */
  verdict?: BenchScenarioVerdict;
  error?: string;
  violationCount?: number;
}

export interface L0CorpusResult {
  diagnosticCoverage: L0DiagnosticCoverage;
  /**
   * The honest L0 floor scalar = min(meanComposite, passRate). Equals 1.0 only
   * when every scored scenario both scores a perfect composite AND passes its
   * hard-violation checks, AND every known gap scores exactly its pinned
   * shortfall; any dropped must-include / ranking regression — or a known gap
   * that moved — pulls it below the frozen `l0_composite >= 1` floor and flips
   * floorsOk.
   */
  composite: number;
  /** Mean composite over the scored (non-known-gap) scenarios; a pinned shortfall never drags it. */
  meanComposite: number;
  /**
   * Share of the corpus that behaves as declared: scored scenarios that pass, plus known gaps
   * whose verdict is EXPECTED_SHORTFALL (judged only on the baseline tuning the pins were
   * recorded under). A known gap that regressed, improved past its pin, started passing, is
   * unpinned, or threw counts against it.
   */
  passRate: number;
  allPassed: boolean;
  scoredCount: number;
  knownGapCount: number;
  expectedShortfallCount: number;
  /** Known gaps that did not score their pinned shortfall, with their verdict. */
  knownGapBreaches: Array<{ scenarioId: string; verdict: BenchScenarioVerdict | "ERROR" }>;
  perScenario: L0CorpusScenarioOutcome[];
}

/** The public L0 corpus dir, root-relative (mirrors quality.ts's fixture paths). */
export function defaultPublicCorpusDir(root = process.cwd()): string {
  return join(root, "packages/bench/corpus/public");
}

/**
 * A content digest over the public L0 corpus (sorted filename + bytes of every
 * scenario). Pinned as a gated `l0.public_corpus.digest` invariant so the corpus
 * the l0_composite floor is computed over cannot be silently weakened — deleting
 * or editing a scenario to flatter the floor changes this digest and trips the
 * exact-invariant gate. Any legitimate corpus change must re-bless the baseline,
 * exactly like the perf fixture digests.
 */
export function publicCorpusDigest(opts: { root?: string; corpusDir?: string } = {}): string {
  const dir = opts.corpusDir ?? defaultPublicCorpusDir(opts.root);
  const files = readdirSync(dir).filter((file) => file.endsWith(".json")).sort();
  const hash = createHash("sha256");
  for (const file of files) {
    hash.update(file);
    hash.update("\0");
    hash.update(readFileSync(join(dir, file)));
    hash.update("\0");
  }
  return hash.digest("hex");
}

/**
 * The REAL L0 context-quality composite over the public corpus, computed
 * deterministically — each scenario runs with the global clock frozen to its
 * own `dataset.nowIso` (core stamps frames with `new Date()` and makes
 * recency-sensitive decisions off the wall clock).
 *
 * This replaces the historical hardcoded `l0_composite = 1` in the quality
 * collector so the measure:all gate can actually SEE a recall/ranking
 * regression in the live context frame instead of asserting a constant. At HEAD
 * every scored public scenario scores a perfect composite and passes, so the
 * gate stays green (no false red) while becoming load-bearing.
 *
 * Robustness: a per-scenario `runScenario` throw is contained (recorded as a
 * failed, composite-0 outcome) so the collector degrades to a TRIPPED floor
 * rather than crashing the whole measure:all run. Each scenario's frozen clock
 * is restored in `withFrozenClock`'s `finally`, so this never leaks a patched
 * global `Date`.
 */
export function computeL0CorpusComposite(opts: { root?: string; corpusDir?: string; tuning?: HubTuning } = {}): L0CorpusResult {
  const dir = opts.corpusDir ?? defaultPublicCorpusDir(opts.root);
  const scenarios: BenchScenario[] = loadCorpusDir(dir);

  type Outcome = L0CorpusScenarioOutcome & { knownGap?: string };
  const outcomes = scenarios.map((scenario): Outcome => {
    try {
      const result = withFrozenClock(scenario.dataset.nowIso, () => runScenario(scenario, opts.tuning));
      return {
        scenarioId: result.scenarioId,
        composite: result.composite,
        passed: result.passed,
        verdict: result.verdict,
        violationCount: result.scorerResults.reduce((sum, scorer) => sum + scorer.violations.length, 0),
        knownGap: result.knownGap
      };
    } catch (error) {
      // A real throw is itself a failure signal — surface it as a tripped floor,
      // never crash the collector. A known gap that throws did not reproduce its
      // pinned shortfall either, so it counts as a breach below.
      return {
        scenarioId: scenario.scenarioId,
        composite: 0,
        passed: false,
        knownGap: scenario.knownGap,
        error: (error as Error).message
      };
    }
  });

  const scored = outcomes.filter((o) => o.knownGap === undefined);
  const gaps = outcomes.filter((o) => o.knownGap !== undefined);
  // Pins are recorded under DEFAULT_TUNING: a candidate tuning closing a gap is the signal being
  // measured, so off the baseline a known gap is reported but neither helps nor hurts the floor.
  const enforceGaps = isBaselineTuning(opts.tuning);
  const holds = (o: Outcome) => !o.error && o.verdict === "EXPECTED_SHORTFALL";
  const breaches: L0CorpusResult["knownGapBreaches"] = enforceGaps
    ? gaps.filter((o) => !holds(o)).map((o) => ({ scenarioId: o.scenarioId, verdict: o.error || !o.verdict ? "ERROR" : o.verdict }))
    : [];
  const judged = enforceGaps ? scored.length + gaps.length : scored.length;
  const asDeclared = scored.filter((o) => o.passed).length + (enforceGaps ? gaps.filter(holds).length : 0);

  const meanComposite = scored.length ? scored.reduce((sum, o) => sum + o.composite, 0) / scored.length : 0;
  const passRate = judged ? asDeclared / judged : 0;
  const composite = scored.length ? Math.min(meanComposite, passRate) : 0;

  return {
    diagnosticCoverage: buildL0DiagnosticCoverage({ scenarios, observations: outcomes.map(row => ({
      scenarioId: row.scenarioId, composite: row.composite, violationCount: row.violationCount, verdict: row.error ? "ERROR" : row.verdict
    })) }),
    composite,
    meanComposite,
    passRate,
    allPassed: scored.every((o) => o.passed) && breaches.length === 0,
    scoredCount: scored.length,
    knownGapCount: gaps.length,
    expectedShortfallCount: gaps.filter(holds).length,
    knownGapBreaches: breaches,
    perScenario: outcomes.map(({ scenarioId, composite: c, passed, verdict, error, violationCount }) => ({
      scenarioId,
      composite: c,
      passed,
      ...(verdict ? { verdict } : {}),
      ...(error ? { error } : {}),
      ...(violationCount === undefined ? {} : { violationCount })
    }))
  };
}
