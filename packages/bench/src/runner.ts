import {
  buildContextBundle,
  buildContextFrameFromBundle,
  clearRetrievalCache,
  countTokens,
  createDemoDataset,
  createEmptyDataset,
  type AgentSurface,
  type ContextBundleInput,
  type ContextFrameInclude,
  type HubTuning,
  type HubDataset
} from "@serai/core";
import {
  BENCH_KNOWN_GAP_TOLERANCE,
  type BenchCorpusResult,
  type BenchFrame,
  type BenchKnownGapBreach,
  type BenchScenario,
  type BenchScenarioRequest,
  type BenchScenarioResult,
  type BenchScenarioVerdict
} from "./types.js";
import { allScorers, BENCH_DECISION_SCORERS, computeComposite, hasWeightedEvidence } from "./scorers/index.js";
import { withFrozenClock } from "./micro/clock.js";
import { buildL0DiagnosticCoverage, diagnosticObservations } from "./diagnostic-coverage.js";
import {
  classifyScenarioVerdict,
  describeKnownGapBreach,
  isBaselineTuning,
  meetsScenarioBar
} from "./known-gap.js";

const DEMO_DEFAULTS = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  surface: "codex"
} as const;

export type ScenarioContextInput = ContextBundleInput & Pick<
  BenchScenarioRequest,
  "maxFrameTokens" | "knownContractHash" | "knownStateHash"
>;

function cloneOverlayRows<T>(rows: T[]): T[] {
  return JSON.parse(JSON.stringify(rows)) as T[];
}

/** The context input the runner issues for a scenario request (demo scope defaults filled in). */
export function scenarioContextInput(request: BenchScenarioRequest, tuning?: HubTuning): ScenarioContextInput {
  return {
    workspaceId: request.workspaceId ?? DEMO_DEFAULTS.workspaceId,
    projectId: request.projectId ?? DEMO_DEFAULTS.projectId,
    actorId: request.actorId ?? DEMO_DEFAULTS.actorId,
    surface: (request.surface ?? DEMO_DEFAULTS.surface) as AgentSurface,
    lifecycle: request.lifecycle as ContextBundleInput["lifecycle"],
    framePurpose: request.framePurpose ?? "boot",
    task: request.task,
    taskHint: request.taskHint,
    sessionIntent: request.sessionIntent,
    goalId: request.goalId,
    include: request.include as ContextFrameInclude[] | undefined,
    budget: request.budget,
    maxFrameTokens: request.maxFrameTokens,
    knownContractHash: request.knownContractHash === "AUTO_WARM" ? undefined : request.knownContractHash,
    knownStateHash: request.knownStateHash === "AUTO_WARM" ? undefined : request.knownStateHash,
    ...(tuning ? { tuning } : {})
  };
}

function resolveAutoWarm(dataset: HubDataset, request: BenchScenarioRequest, tuning?: HubTuning): ScenarioContextInput {
  if (request.knownContractHash !== "AUTO_WARM" && request.knownStateHash !== "AUTO_WARM") {
    return scenarioContextInput(request, tuning);
  }

  clearRetrievalCache();
  const warmInput = scenarioContextInput(request, tuning);
  const warmBundle = buildContextBundle(dataset, warmInput);
  return {
    ...warmInput,
    knownContractHash: request.knownContractHash === "AUTO_WARM" ? warmBundle.contractHash : warmInput.knownContractHash,
    knownStateHash: request.knownStateHash === "AUTO_WARM" ? warmBundle.stateHash : warmInput.knownStateHash
  };
}

export function buildScenarioFrame(dataset: HubDataset, scenario: BenchScenario, tuning?: HubTuning) {
  const input = resolveAutoWarm(dataset, scenario.request, tuning);
  clearRetrievalCache();
  const bundle = buildContextBundle(dataset, input);
  return buildContextFrameFromBundle(bundle, input);
}

export function buildScenarioDataset(scenario: BenchScenario, opts: { reversedOverlay?: boolean } = {}): HubDataset {
  const dataset = scenario.dataset.base === "empty" ? createEmptyDataset() : createDemoDataset();
  const overlay = scenario.dataset.overlay;
  if (!overlay) return dataset;

  for (const key of Object.keys(overlay) as Array<keyof HubDataset>) {
    const rows = overlay[key];
    if (!Array.isArray(rows)) continue;
    const target = dataset[key];
    if (!Array.isArray(target)) continue;
    const overlayRows = opts.reversedOverlay ? [...rows].reverse() : rows;
    (target as unknown[]).push(...cloneOverlayRows(overlayRows));
  }

  return dataset;
}

/**
 * The two frames a scenario is scored over: the compiled frame and the rebuild
 * used for byte-stability. The caller owns the clock — core stamps frames off the
 * wall clock, so build these inside `withFrozenClock(scenario.dataset.nowIso, …)`.
 */
export function buildScenarioFrames(
  scenario: BenchScenario,
  tuning?: HubTuning
): { frame: BenchFrame; rebuiltFrame: BenchFrame } {
  const dataset = buildScenarioDataset(scenario);
  const frame = buildScenarioFrame(dataset, scenario, tuning);
  const rebuiltDataset = buildScenarioDataset(scenario, { reversedOverlay: Boolean(scenario.dataset.rebuildOverlayReversed) });
  const rebuiltFrame = buildScenarioFrame(rebuiltDataset, scenario, tuning);
  return { frame, rebuiltFrame };
}

/**
 * Score a scenario over frames the caller already compiled — the seam that lets an
 * observer (the offline readiness evaluator) measure and score the SAME bytes instead
 * of compiling a second time and reporting metrics for a frame nothing scored (W-37-3).
 * Pure over its inputs: it never compiles a frame and never reads the clock.
 */
export function scoreScenarioFrames(
  scenario: BenchScenario,
  frames: { frame: BenchFrame; rebuiltFrame?: BenchFrame }
): BenchScenarioResult {
  const { frame, rebuiltFrame } = frames;
  const scorerNames = BENCH_DECISION_SCORERS[scenario.decision] ?? [];
  const scorerResults = scorerNames.map((name) => allScorers[name]!({ scenario, frame, rebuiltFrame }));
  const composite = computeComposite(scorerResults);
  const violationCount = scorerResults.reduce((count, result) => count + result.violations.length, 0);
  // A known gap is judged by the same bar as every other scenario. It used to be hardcoded
  // `passed: true` (HUBREV P0-26): an expected shortfall now reads `passed: false`, and `verdict`
  // says whether that shortfall is the pinned one.
  const observed = { composite, violationCount };
  const passed = meetsScenarioBar(scenario, observed);
  const verdict = classifyScenarioVerdict(scenario, observed);

  return {
    scenarioId: scenario.scenarioId,
    decision: scenario.decision,
    knownGap: scenario.knownGap,
    ...(scenario.knownGap !== undefined
      ? {
          knownGapReason: scenario.knownGapReason,
          expectedComposite: scenario.expectedComposite,
          expectedViolationCount: scenario.expectedViolationCount,
          knownGapPinMode: scenario.knownGapPinMode,
          // A floor only ever reads EXPECTED_SHORTFALL while it holds, so without this a donor
          // could climb a long way and nobody would see the floor is now far below the score.
          ...(verdict === "EXPECTED_SHORTFALL" &&
          scenario.knownGapPinMode === "at-least" &&
          typeof scenario.expectedComposite === "number" &&
          composite > scenario.expectedComposite + BENCH_KNOWN_GAP_TOLERANCE
            ? { knownGapFloorImprovedBy: composite - scenario.expectedComposite }
            : {})
        }
      : {}),
    verdict,
    scorerResults,
    composite,
    weightedEvidence: hasWeightedEvidence(scorerResults),
    passed,
    frameTokens: frame.diagnostics?.bodyTokens ?? countTokens(JSON.stringify(frame), "mixed"),
    timingMs: 0
  };
}

export function runScenario(scenario: BenchScenario, tuning?: HubTuning): BenchScenarioResult {
  return withFrozenClock(scenario.dataset.nowIso, () =>
    scoreScenarioFrames(scenario, buildScenarioFrames(scenario, tuning))
  );
}

function emptyVerdictCounts(): Record<BenchScenarioVerdict, number> {
  return {
    PASS: 0,
    FAIL: 0,
    EXPECTED_SHORTFALL: 0,
    KNOWN_GAP_REGRESSED: 0,
    KNOWN_GAP_IMPROVED: 0,
    KNOWN_GAP_UNEXPECTED_PASS: 0,
    KNOWN_GAP_UNPINNED: 0
  };
}

function violationTotal(result: BenchScenarioResult): number {
  return result.scorerResults.reduce((count, scorer) => count + scorer.violations.length, 0);
}

export interface RunCorpusOptions {
  scoredAt: string;
  tuning?: HubTuning;
  codeVersion?: string;
  /**
   * A declared floor on the scored mean composite. The run is red below it — and red when nothing
   * was scored, since an unmeasured corpus cannot meet a floor. Omit it for corpora that declare
   * none; the public corpus declares BENCH_PUBLIC_CORPUS_AGGREGATE_FLOOR.
   */
  aggregateFloor?: number;
}

function assertAggregateFloor(floor: number | undefined): void {
  if (floor !== undefined && (typeof floor !== "number" || !Number.isFinite(floor) || floor < 0 || floor > 1)) {
    throw new Error(`runCorpus aggregateFloor must be a number between 0 and 1, got ${String(floor)}.`);
  }
}

export function runCorpus(scenarios: BenchScenario[], opts: RunCorpusOptions): BenchCorpusResult {
  assertAggregateFloor(opts.aggregateFloor);
  const executionFailures: string[] = [];
  const results = scenarios.map((scenario) => {
    try {
      return runScenario(scenario, opts.tuning);
    } catch {
      // A pinned quality shortfall cannot excuse a scenario that never ran. Preserve the
      // pin provenance, but fail the corpus independently of known-gap scoring. Exception
      // text can contain provider credentials or source content, so report a fixed code.
      executionFailures.push(`${scenario.scenarioId}: FAIL (scenario_execution_failed)`);
      return {
        scenarioId: scenario.scenarioId,
        decision: scenario.decision,
        knownGap: scenario.knownGap,
        knownGapReason: scenario.knownGapReason,
        expectedComposite: scenario.expectedComposite,
        expectedViolationCount: scenario.expectedViolationCount,
        knownGapPinMode: scenario.knownGapPinMode,
        verdict: "FAIL" as const,
        scorerResults: [],
        composite: 0,
        weightedEvidence: false,
        passed: false,
        frameTokens: 0,
        timingMs: 0
      };
    }
  });
  const summary = summarizeCorpusRun(scenarios, results, opts);
  if (executionFailures.length === 0) return summary;
  return { ...summary, passed: false, failures: [...summary.failures, ...executionFailures] };
}

/**
 * The corpus verdict over results a caller already scored — shared by `runCorpus` and by
 * runners whose scenarios cannot go through the synchronous `runScenario` (the async vector-arm
 * corpus), so every corpus is judged by the same known-gap pins and aggregate floor.
 */
export function summarizeCorpusRun(
  scenarios: readonly BenchScenario[],
  results: BenchScenarioResult[],
  opts: RunCorpusOptions
): BenchCorpusResult {
  assertAggregateFloor(opts.aggregateFloor);
  // Any declared knownGap (even a malformed one) leaves the scored set: it is judged by its pin,
  // and a malformed pin is itself a KNOWN_GAP_UNPINNED failure rather than a silent re-entry.
  const scored = results.filter((result) => result.knownGap === undefined);
  const composite = scored.length
    ? scored.reduce((sum, result) => {
        const score = Number.isNaN(result.composite) ? 0 : Math.max(0, Math.min(1, result.composite));
        return sum + score;
      }, 0) / scored.length
    : 0;
  // A corpus that scored nothing measured nothing: `composite 0 / passed true` is a
  // legacy placeholder, never a verdict. Status and measuredComposite say so out loud
  // so a caller (the CLI exit code, a comparator) cannot read a vacuous pass (W-37-1).
  const status = scored.length === 0 ? "INSUFFICIENT_COVERAGE" : "SCORED";
  const measuredComposite = status === "INSUFFICIENT_COVERAGE" ? null : composite;

  const verdictCounts = emptyVerdictCounts();
  for (const result of results) verdictCounts[result.verdict] += 1;

  const scenarioById = new Map(scenarios.map((scenario) => [scenario.scenarioId, scenario]));
  const breaches = results.flatMap((result): BenchKnownGapBreach[] => {
    const scenario = scenarioById.get(result.scenarioId);
    if (!scenario) return [];
    const breach = describeKnownGapBreach(scenario, {
      composite: result.composite,
      violationCount: violationTotal(result),
      verdict: result.verdict
    });
    return breach ? [breach] : [];
  });
  // Pins are recorded under DEFAULT_TUNING; only a baseline run is judged by them.
  const enforced = isBaselineTuning(opts.tuning);

  const aggregateFloor = opts.aggregateFloor === undefined
    ? null
    : {
        floor: opts.aggregateFloor,
        measuredComposite,
        met: measuredComposite !== null && measuredComposite >= opts.aggregateFloor
      };

  const failures: string[] = [];
  for (const result of scored) {
    if (!result.passed) {
      failures.push(`${result.scenarioId}: FAIL (composite ${result.composite.toFixed(4)}, ${violationTotal(result)} violation(s))`);
    }
  }
  if (enforced) failures.push(...breaches.map((breach) => breach.detail));
  if (aggregateFloor && !aggregateFloor.met) {
    failures.push(aggregateFloor.measuredComposite === null
      ? `aggregate floor ${aggregateFloor.floor} unmet: nothing was scored`
      : `aggregate floor unmet: scored mean composite ${aggregateFloor.measuredComposite.toFixed(4)} < declared floor ${aggregateFloor.floor}`);
  }

  return {
    diagnosticCoverage: buildL0DiagnosticCoverage({ scenarios, observations: diagnosticObservations(results) }),
    results,
    composite,
    measuredComposite,
    passed: failures.length === 0,
    failures,
    verdictCounts,
    knownGaps: {
      enforced,
      expectedShortfallCount: verdictCounts.EXPECTED_SHORTFALL,
      breaches
    },
    aggregateFloor,
    status,
    scoredScenarioCount: scored.length,
    knownGapCount: results.length - scored.length,
    scoredAt: opts.scoredAt,
    codeVersion: opts.codeVersion ?? process.env.SERAI_COMMIT
  };
}
