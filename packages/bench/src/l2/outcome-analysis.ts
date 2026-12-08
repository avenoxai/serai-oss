import { createHash } from "node:crypto";
import { computeL2Attrition, type L2AttritionAnalysis, type L2MissingTokenCaps } from "./attrition.js";
import { computeL2Economics, type L2EconomicsReport, type L2EconomicValuation } from "./economics.js";
import { computeL2Generalization, type L2GeneralizationReport } from "./generalization.js";
import { parseL2OutcomeSource } from "./outcome-input.js";
import { resolveCacheAttribution } from "./cache-attribution.js";
import { buildComparedTasks, computeL2ArmContrast } from "./stats.js";
import { L2_BOOTSTRAP_RESAMPLES, L2_U_WEIGHTS, type L2ArmContrast, type L2ArmId } from "./types.js";

export const L2_OUTCOME_ANALYSIS_SCHEMA = "serai.l2.outcome-analysis.v1" as const;

export interface L2OutcomeAnalysisOptions {
  contrasts?: readonly (readonly [L2ArmId, L2ArmId])[];
  resamples?: number;
  valuations?: readonly L2EconomicValuation[];
  tokenCaps?: L2MissingTokenCaps;
  /** Optional exact input-file hash. It binds bytes, not the truth of their declarations. */
  sourceSha256?: string;
}

export interface L2OutcomeContrastAnalysis {
  arms: [L2ArmId, L2ArmId];
  /** Recomputed by the existing stats-v1 function; stored report verdicts are ignored. */
  headline: L2ArmContrast | null;
  generalization: L2GeneralizationReport;
  attrition: L2AttritionAnalysis;
  economics: L2EconomicsReport;
  cautions: string[];
}

export interface L2OutcomeAnalysis {
  schemaVersion: typeof L2_OUTCOME_ANALYSIS_SCHEMA;
  role: "diagnostic-only";
  source: {
    runId: string;
    inputFileSha256: string | null;
    analysisInputSha256: string;
    batteryVersion: string;
    batteryDigest: string | null;
    statsVersion: string;
    scoredAt: string | null;
    codeVersion: string | null;
    adapter: string | null;
    contextDeliveryModel: string | null;
    tuningVersions: Partial<Record<L2ArmId, string>>;
    protocol: string | null;
    runStatus: string | null;
    identityTrust: "declared-not-authenticated";
  };
  settings: {
    seed: number;
    resamples: number;
    taskUnit: "task-cluster";
    frozenUWeights: typeof L2_U_WEIGHTS;
    changesUOrPromotion: false;
  };
  contrasts: L2OutcomeContrastAnalysis[];
  limitations: string[];
}

function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function defaultContrasts(arms: readonly L2ArmId[]): [L2ArmId, L2ArmId][] {
  const pairs: [L2ArmId, L2ArmId][] = [];
  if (arms.includes("hub-off")) {
    for (const arm of arms) if (arm !== "hub-off") pairs.push([arm, "hub-off"]);
  }
  if (arms.includes("hub-candidate") && arms.includes("hub-incumbent")) pairs.push(["hub-candidate", "hub-incumbent"]);
  return pairs;
}

function assertFiniteOutput(value: unknown): void {
  if (typeof value === "number" && !Number.isFinite(value)) throw new Error("analysis arithmetic exceeded finite precision; cannot serialize a false observation");
  if (Array.isArray(value)) value.forEach(assertFiniteOutput);
  else if (value && typeof value === "object") Object.values(value).forEach(assertFiniteOutput);
}

/** Analyze one saved run. No store, runner, model, promotion evaluator or network is called. */
export function analyzeL2OutcomeReport(value: unknown, options: L2OutcomeAnalysisOptions = {}): L2OutcomeAnalysis {
  const source = parseL2OutcomeSource(value);
  const resamples = options.resamples ?? L2_BOOTSTRAP_RESAMPLES;
  if (!Number.isSafeInteger(resamples) || resamples < 1 || resamples > 100_000) throw new Error("resamples must be an integer between 1 and 100000");
  if (options.sourceSha256 !== undefined && !/^[a-f0-9]{64}$/.test(options.sourceSha256)) throw new Error("sourceSha256 must be a 64-hex SHA-256");
  const pairs = options.contrasts ?? defaultContrasts(source.arms);
  if (!pairs.length) throw new Error("no default contrast is available; explicitly select two declared arms");
  const unique = new Set<string>();
  for (const pair of pairs) {
    if (pair.length !== 2 || pair[0] === pair[1] || pair.some((arm) => !source.arms.includes(arm))) throw new Error("contrasts require two distinct arms declared by the report");
    const key = JSON.stringify(pair);
    if (unique.has(key)) throw new Error("duplicate contrast");
    unique.add(key);
  }
  const taskIds = source.coverage.tasks.map((task) => task.taskId);
  const contrasts = pairs.map((pair): L2OutcomeContrastAnalysis => {
    const arms: [L2ArmId, L2ArmId] = [pair[0], pair[1]];
    const cells = source.cells.filter((cell) => arms.includes(cell.arm));
    const headline = buildComparedTasks(cells.filter((cell) => cell.outcome !== "infra-failure"), arms).length
      ? { ...computeL2ArmContrast(cells, arms, { seed: source.seed, resamples }), cacheAttribution: resolveCacheAttribution(cells) } : null;
    const generalization = computeL2Generalization({ cells, coverage: source.coverage, arms, seed: source.seed, resamples });
    const attrition = computeL2Attrition(cells, arms, { taskIds, reps: source.reps, tokenCaps: options.tokenCaps });
    const economics = computeL2Economics(cells, arms, {
      seed: source.seed, resamples, valuations: options.valuations, plannedTaskIds: taskIds, expectedReps: source.reps
    });
    const cautions = ["All directions and valuations are diagnostic for this declared battery. No promotion or release verdict is supplied."];
    if (!headline) cautions.push("No task has scored observations in both arms; the headline is unavailable, while missing-outcome bounds remain visible.");
    if (headline && headline.deltaSuccessPp > 0 && attrition.success.identificationBoundsPp[0] <= 0) {
      cautions.push("The positive complete-case lift is not positive under every supported completion of the planned outcomes.");
    }
    if (headline?.u === null) cautions.push("Frozen U is unknown because its observed token terms are incomplete; a capped sensitivity range does not replace U.");
    if (attrition.perArm.some((arm) => arm.missingOutcomeCells > 0)) cautions.push("Subgroup tests condition on surviving observations. Read planned-cohort attrition bounds before interpreting helps or harms.");
    if (!economics.cohort.planComplete) cautions.push("Economic points condition on scored cells; incomplete execution prevents a whole-battery economic conclusion.");
    return { arms, headline, generalization, attrition, economics, cautions };
  });
  const analysis: L2OutcomeAnalysis = {
    schemaVersion: L2_OUTCOME_ANALYSIS_SCHEMA,
    role: "diagnostic-only",
    source: {
      runId: source.runId,
      inputFileSha256: options.sourceSha256 ?? null,
      analysisInputSha256: digest({
        runId: source.runId, batteryVersion: source.batteryVersion, statsVersion: source.statsVersion,
        seed: source.seed, reps: source.reps, arms: source.arms,
        tasks: source.coverage.tasks, cells: source.cells
      }),
      batteryVersion: source.batteryVersion, batteryDigest: source.batteryDigest ?? null,
      statsVersion: source.statsVersion, scoredAt: source.scoredAt ?? null,
      codeVersion: source.codeVersion ?? null, adapter: source.adapter ?? null,
      contextDeliveryModel: source.contextDeliveryModel ?? null, tuningVersions: source.tuningVersions ?? {},
      protocol: source.evidenceProfile?.protocol ?? null,
      runStatus: source.evidenceProfile?.cohort?.runStatus ?? null,
      identityTrust: "declared-not-authenticated"
    },
    settings: { seed: source.seed, resamples, taskUnit: "task-cluster", frozenUWeights: L2_U_WEIGHTS, changesUOrPromotion: false },
    contrasts,
    limitations: [
      "This analysis describes one saved run. It does not execute an experiment, authenticate provenance, establish causality, or certify real-world advantage.",
      "Synthetic, real-trace and friction labels describe task provenance; even real-derived fixture replays are not fresh production outcomes.",
      "Declared task surfaces describe intended coverage, not observed cross-adapter performance. The actual adapter is shown separately.",
      "Intervals resample tasks in this battery. Repeated cells, task templates, and common donor traces may remain dependent; unseen families and future versions are not covered.",
      "Generalization multiplicity control applies within each arm contrast, and economic valuation control applies to the supplied grid. Comparisons across contrasts or newly chosen grids remain exploratory.",
      "Finite-battery missing-data bounds are identification ranges, not confidence intervals. Capped token ranges depend on the recorded operator assumption.",
      "Existing stored headline, certification, promotion and coverage-count claims are not used as evidence. Frozen U and promotion semantics remain unchanged."
    ]
  };
  if ([source.adapter, source.codeVersion, source.batteryVersion].some((identity) => !identity || identity === "mixed")) {
    analysis.limitations.push("Adapter, code, or battery identity is missing or mixed; numerical decompositions cannot attribute the result to one verified configuration.");
  }
  assertFiniteOutput(analysis);
  return analysis;
}
