import type {
  L2ArmId,
  L2CellOutcome,
  L2CellOutcomeKind,
  L2DurationReport,
  L2FailureSummary,
  L2FailureTaskSummary,
  L2FamilyBreakdown,
  L2MeasuredSetup,
  L2RunReport,
  L2StyleExperimentSpec,
  L2TaskFamily,
  L2TaskProvenance,
  L2TaskSpec
} from "./types.js";
import {
  L2_KNOWN_BATTERY_TASK_IDS,
  L2_LEGACY_RELEASE_BATTERY_DIGESTS,
  L2_LONGITUDINAL_BATTERY_VERSION,
  L2_PROMOTION_RULE,
  L2_RELEASE_BATTERY_DIGEST,
  L2_STATS_VERSION,
  L2_U_WEIGHTS
} from "./types.js";
import { L2_BATTERY_MANIFEST_SCHEMA_VERSION } from "./battery.js";
import { computeL2ArmContrast, summarizeL2ArmDuration } from "./stats.js";
import { detectMetricGaming, hasMetricGamingVeto, type MetricGamingSignal } from "./adversarial.js";
import { buildL2CoverageManifest, buildL2CoverageTaskEntry } from "./coverage.js";
import { buildGroundTruthReadReport } from "./ground-truth-read.js";
import { evaluateL2LiftCertification, summarizeL2DeliveredContext } from "./lift-certification.js";
import { resolveCacheAttribution } from "./cache-attribution.js";
export { resolveCacheAttribution } from "./cache-attribution.js";

export const L2_RELEASE_MIN_TASKS = 14;
export const L2_RELEASE_MIN_DOGFOOD_TASKS = 2;

/**
 * The execution protocol `buildL2RunReport` stamps on every report it produces.
 *
 * It is a literal, not a measurement: this producer runs one fold with the battery
 * visible to the same process that scores it. Commit `5e7dfdf5` (2026-08-05)
 * downgraded it TO `single-fold` deliberately, as an honesty fix.
 */
export const L2_PRODUCED_EVIDENCE_PROTOCOL = "single-fold" as const;

/** The protocol `evaluateL2ReleaseEvidence` requires before a run can certify a release. */
export const L2_RELEASE_REQUIRED_PROTOCOL = "runner-isolated-held-out" as const;

/**
 * The release certificate is dead by construction, and this constant says so out loud.
 *
 * `buildL2RunReport` is the only producer of `evidenceProfile.protocol` in the tree and
 * it always writes `L2_PRODUCED_EVIDENCE_PROTOCOL`, while `evaluateL2ReleaseEvidence`
 * only accepts `L2_RELEASE_REQUIRED_PROTOCOL`. So no `bench-l2 run` output can ever be
 * release evidence, `promotionActuator.status` can never reach `eligible-for-proposal`,
 * and `proposeEligibleL2Promotion` can never fire — regardless of how good the cohort is.
 *
 * This is emitted INSTEAD of the generic `protocol is X, not Y` mismatch whenever the
 * mismatch is the structural one (this producer's literal versus the required literal),
 * so an operator reading `releaseEvidenceReasons` can tell "the mechanism does not exist
 * yet" apart from "this particular run used the wrong protocol".
 *
 * Closing it means building an isolated producer (OSS-W1.10 / L12-F1), never relabeling
 * the string.
 */
export const L2_RELEASE_PROTOCOL_UNIMPLEMENTED =
  `protocol is ${L2_PRODUCED_EVIDENCE_PROTOCOL}, not ${L2_RELEASE_REQUIRED_PROTOCOL}: ` +
  "no runner-isolated held-out producer exists. buildL2RunReport is the only producer of " +
  `evidenceProfile.protocol and it always writes "${L2_PRODUCED_EVIDENCE_PROTOCOL}", so no ` +
  "bench-l2 run output can be release evidence and proposeEligibleL2Promotion can never fire. " +
  "Relabeling the string is not the fix (commit 5e7dfdf5 downgraded it deliberately); building " +
  "an isolated producer is.";

export function evaluateL2ReleaseEvidence(report: unknown): { eligible: boolean; reasons: string[] } {
  if (!report || typeof report !== "object" || Array.isArray(report)) {
    return { eligible: false, reasons: ["report is not an object"] };
  }
  const candidate = report as Partial<Pick<L2RunReport,
    "adapter" | "arms" | "batteryDigest" | "batteryVersion" | "cells" | "codeVersion" | "coverage" | "evidenceProfile" | "reps" | "tuningVersions"
  >>;
  const coverage = candidate.coverage;
  const profile = candidate.evidenceProfile;
  const reasons: string[] = [];
  if (!coverage) reasons.push("coverage manifest is missing");
  if (!profile) reasons.push("evidence profile is missing");
  if (!coverage || !profile) return { eligible: false, reasons };
  if (!profile.cohort?.complete) reasons.push("cohort is incomplete");
  const scoringRoles = coverage.groups?.byScoringRole ?? {};
  const gatingTasks = (scoringRoles.gating ?? 0) + (scoringRoles["held-out"] ?? 0);
  const heldOutTasks = scoringRoles["held-out"] ?? 0;
  const pinnedTasks = L2_KNOWN_BATTERY_TASK_IDS[L2_LONGITUDINAL_BATTERY_VERSION];
  const taskIds = Array.isArray(coverage.tasks) ? coverage.tasks.map((task) => task.taskId) : [];
  const taskSet = new Set(taskIds);
  const arms = Array.isArray(candidate.arms) ? candidate.arms : [];
  const cells = Array.isArray(candidate.cells) ? candidate.cells : [];
  const reps = candidate.reps ?? 0;
  const coordinates = new Set<string>();
  const structurallyComplete = Number.isInteger(reps) && reps > 0 &&
    arms.length > 0 && new Set(arms).size === arms.length &&
    taskIds.length === pinnedTasks.length && taskSet.size === pinnedTasks.length &&
    pinnedTasks.every((taskId) => taskSet.has(taskId)) &&
    cells.length === pinnedTasks.length * arms.length * reps &&
    cells.every((cell) => {
      const coordinate = `${cell.taskId}:${cell.arm}:r${cell.rep}`;
      if (!taskSet.has(cell.taskId) || !arms.includes(cell.arm) || !Number.isInteger(cell.rep) || cell.rep < 0 || cell.rep >= reps || coordinates.has(coordinate) || cell.outcome === "infra-failure") {
        return false;
      }
      coordinates.add(coordinate);
      return true;
    });
  const stableIdentity = typeof candidate.adapter === "string" && candidate.adapter.trim() !== "" && candidate.adapter !== "mixed" &&
    typeof candidate.codeVersion === "string" && candidate.codeVersion.trim() !== "" && candidate.codeVersion !== "mixed" &&
    arms.every((arm) => arm === "hub-off" || (() => {
      const version = candidate.tuningVersions?.[arm]?.trim();
      return Boolean(version && version !== "mixed" && !version.includes(","));
    })());
  if (candidate.batteryVersion !== L2_LONGITUDINAL_BATTERY_VERSION) {
    reasons.push(`battery is ${candidate.batteryVersion ?? "missing"}; release battery is ${L2_LONGITUDINAL_BATTERY_VERSION}`);
  }
  if (typeof candidate.batteryDigest !== "string" || candidate.batteryDigest.length === 0) {
    reasons.push("report carries no battery content digest");
  } else if (L2_LEGACY_RELEASE_BATTERY_DIGESTS.includes(candidate.batteryDigest)) {
    // Same battery, superseded identity: v1 could not see setup.ts, the checker import
    // closure, or any other task file, so it cannot certify what the run actually executed.
    reasons.push(
      `battery content digest ${candidate.batteryDigest} was minted by a superseded battery-manifest schema ` +
        `(pre-${L2_BATTERY_MANIFEST_SCHEMA_VERSION}: setup, checker import closure, and non-fixture task files were unhashed); ` +
        `recompute the manifest and re-run — release battery digest is ${L2_RELEASE_BATTERY_DIGEST}`
    );
  } else if (candidate.batteryDigest !== L2_RELEASE_BATTERY_DIGEST) {
    reasons.push(`battery content digest is ${candidate.batteryDigest}; release battery digest is ${L2_RELEASE_BATTERY_DIGEST}`);
  }
  if (coverage.taskCount < L2_RELEASE_MIN_TASKS) reasons.push(`task coverage is ${coverage.taskCount}/${L2_RELEASE_MIN_TASKS}`);
  if (gatingTasks !== coverage.taskCount) reasons.push(`gating-or-held-out labels cover ${gatingTasks}/${coverage.taskCount} tasks`);
  if (heldOutTasks !== coverage.taskCount) reasons.push(`held-out labels cover ${heldOutTasks}/${coverage.taskCount} tasks`);
  if (profile.protocol !== L2_RELEASE_REQUIRED_PROTOCOL) {
    // Structural blocker (producer literal vs required literal) reads differently from an
    // ordinary "this run used some other protocol" mismatch.
    reasons.push(
      profile.protocol === L2_PRODUCED_EVIDENCE_PROTOCOL
        ? L2_RELEASE_PROTOCOL_UNIMPLEMENTED
        : `protocol is ${profile.protocol}, not ${L2_RELEASE_REQUIRED_PROTOCOL}`
    );
  }
  if (profile.heldOutTaskCount !== coverage.taskCount) {
    reasons.push(`evidence profile reports ${profile.heldOutTaskCount}/${coverage.taskCount} held-out tasks`);
  }
  if (profile.dogfoodTaskCount < L2_RELEASE_MIN_DOGFOOD_TASKS) {
    reasons.push(`dogfood task coverage is ${profile.dogfoodTaskCount}/${L2_RELEASE_MIN_DOGFOOD_TASKS}`);
  }
  if (!structurallyComplete) reasons.push("cell cohort is not structurally complete for the pinned task-arm-rep grid");
  if (!stableIdentity) reasons.push("adapter, code, or hub-arm tuning identity is missing or mixed");
  return { eligible: reasons.length === 0, reasons };
}

export function isL2ReleaseEvidence(report: unknown): boolean {
  return evaluateL2ReleaseEvidence(report).eligible;
}
import { sumAgentUsage, type L2AgentCostReport } from "./cost.js";
import type {
  BenchDiagnosticFailureClass,
  BenchDiagnosticScoringRole,
  BenchDiagnosticSeraiDomain,
  BenchDiagnosticSurface
} from "../types.js";

export const L2_POWER_NOTE =
  "with T=14, k=4, the 90% CI on Δsuccess_pp is wide (order ±8–12pp). v1 detects large effects. The high-leverage growth axis is more tasks, not more reps — tasks are the bootstrap unit; k past ~4 buys little.";

export function buildL2RunReport(input: {
  runId: string;
  batteryVersion?: string;
  /** Full 64-hex manifest digest from computeL2BatteryManifest; binds the report to battery content. */
  batteryDigest?: string;
  seed: number;
  reps: number;
  arms: L2ArmId[];
  scoredAt: string;
  codeVersion?: string;
  adapter?: string;
  contextDeliveryModel?: L2RunReport["contextDeliveryModel"];
  runStatus?: "completed" | "incomplete" | "legacy" | "mixed";
  expectedArmCells?: Partial<Record<L2ArmId, number>>;
  tuningVersions: Partial<Record<L2ArmId, string>>;
  armTuningOverrides?: L2RunReport["armTuningOverrides"];
  styleExperiment?: L2StyleExperimentSpec;
  /** HUBREV-P1 F8: the measured configuration (live run) or its replay from events. */
  measuredSetup?: L2MeasuredSetup | "mixed";
  cells: L2CellOutcome[];
  tasks: L2TaskSpec[];
}): L2RunReport {
  // W-37-6: each arm contrast carries the honesty label for its own cached term.
  // The style-only contrast has no utility or cache-pricing term.
  const attributed = <T extends L2RunReport["candidateDelta"]>(contrast: T): T =>
    (contrast ? {
      ...contrast,
      cacheAttribution: resolveCacheAttribution(input.cells.filter((cell) => contrast.arms.includes(cell.arm)))
    } : contrast);
  const hubLift = attributed(
    input.arms.includes("hub-incumbent") && input.arms.includes("hub-off")
      ? computeL2ArmContrast(input.cells, ["hub-incumbent", "hub-off"], { seed: input.seed })
      : undefined);
  const candidateDelta = attributed(
    input.arms.includes("hub-candidate") && input.arms.includes("hub-incumbent")
      ? computeL2ArmContrast(input.cells, ["hub-candidate", "hub-incumbent"], { seed: input.seed })
      : undefined);
  // Absolute reference (W-37-4): beating a harmful incumbent is not the same as being
  // worth running at all. Computed whenever the run carries both endpoints.
  const candidateVsOff = attributed(
    input.arms.includes("hub-candidate") && input.arms.includes("hub-off")
      ? computeL2ArmContrast(input.cells, ["hub-candidate", "hub-off"], { seed: input.seed })
      : undefined);
  const styleCarrier = input.styleExperiment
    ? computeL2ArmContrast(input.cells, input.styleExperiment.arms, {
        seed: input.seed,
        styleExperiment: { armSpecs: input.styleExperiment.armSpecs }
      })
    : undefined;
  const styleExperiment = styleCarrier?.style && input.styleExperiment
    ? {
        arms: input.styleExperiment.arms,
        armSpecs: input.styleExperiment.armSpecs,
        contrast: styleCarrier.style
      }
    : undefined;

  // Adversarial guard: can the candidate's U be won by gaming rather than by serving
  // the agent? A veto here overrides an otherwise-passing promotion verdict.
  const metricGaming = candidateDelta
    ? detectMetricGaming({ contrast: candidateDelta, cells: input.cells, tasks: input.tasks })
    : undefined;
  const batteryVersion = input.batteryVersion ?? L2_LONGITUDINAL_BATTERY_VERSION;
  const coverage = buildL2CoverageManifest({ batteryVersion, tasks: input.tasks });
  const dogfoodTaskCount = (coverage.groups.byProvenance["real-trace"] ?? 0) + (coverage.groups.byProvenance.friction ?? 0);
  const syntheticTaskCount = coverage.groups.byProvenance.synthetic ?? 0;
  const plannedArmCells = input.tasks.length * input.reps;
  const expectedArmCells = input.expectedArmCells ?? Object.fromEntries(input.arms.map((arm) => [arm, plannedArmCells]));
  const cohortReasons: string[] = [];
  const coordinates = new Set<string>();
  for (const cell of input.cells) {
    const coordinate = `${cell.taskId}:${cell.arm}:r${cell.rep}`;
    if (coordinates.has(coordinate)) cohortReasons.push(`duplicate cell coordinate: ${coordinate}`);
    coordinates.add(coordinate);
    if (cell.outcome === "infra-failure") cohortReasons.push(`infra-failure cell: ${coordinate}`);
  }
  for (const arm of input.arms) {
    const observed = input.cells.filter((cell) => cell.arm === arm).length;
    if (expectedArmCells[arm] !== plannedArmCells) cohortReasons.push(`${arm} expected ${String(expectedArmCells[arm])}; planned ${plannedArmCells}`);
    if (observed !== plannedArmCells) cohortReasons.push(`${arm} observed ${observed}; planned ${plannedArmCells}`);
  }
  if ((input.runStatus ?? "completed") !== "completed") cohortReasons.push(`run status is ${input.runStatus ?? "incomplete"}`);
  const cohort: L2RunReport["evidenceProfile"]["cohort"] = {
    runStatus: input.runStatus ?? "completed",
    expectedArmCells,
    complete: cohortReasons.length === 0,
    reasons: cohortReasons
  };
  const evidenceProfile: L2RunReport["evidenceProfile"] = {
    protocol: L2_PRODUCED_EVIDENCE_PROTOCOL,
    heldOutTaskCount: coverage.groups.byScoringRole["held-out"] ?? 0,
    dogfoodTaskCount,
    syntheticTaskCount,
    dogfoodRatio: coverage.taskCount > 0 ? Number((dogfoodTaskCount / coverage.taskCount).toFixed(6)) : 0,
    cohort
  };
  const releaseEvidenceEvaluation = evaluateL2ReleaseEvidence({
    adapter: input.adapter,
    arms: input.arms,
    batteryDigest: input.batteryDigest,
    batteryVersion,
    cells: input.cells,
    codeVersion: input.codeVersion,
    coverage,
    evidenceProfile,
    reps: input.reps,
    tuningVersions: input.tuningVersions
  });
  const releaseEvidence = releaseEvidenceEvaluation.eligible;
  // When the dead-by-construction protocol blocker is what stands in the way, say so in the
  // operator-facing actuator reason instead of only "not stable longitudinal release evidence".
  const releaseProtocolBlocked = releaseEvidenceEvaluation.reasons.includes(L2_RELEASE_PROTOCOL_UNIMPLEMENTED);
  const agentCost: L2AgentCostReport = {
    role: "diagnostic-only",
    perArm: Object.fromEntries(input.arms.map((arm) => [arm, sumAgentUsage(input.cells.filter((cell) => cell.arm === arm))])),
    total: sumAgentUsage(input.cells)
  };
  const duration: L2DurationReport = {
    role: "diagnostic-only",
    perArm: Object.fromEntries(
      input.arms.map((arm) => [
        arm,
        summarizeL2ArmDuration(input.cells.filter((cell) => cell.arm === arm))
      ])
    )
  };
  const promotion = candidateDelta
    ? evaluatePromotion(candidateDelta, metricGaming, { candidateVsOff, arms: input.arms })
    : undefined;

  return {
    runId: input.runId,
    batteryVersion,
    batteryDigest: input.batteryDigest,
    statsVersion: L2_STATS_VERSION,
    seed: input.seed,
    reps: input.reps,
    arms: input.arms,
    scoredAt: input.scoredAt,
    codeVersion: input.codeVersion,
    adapter: input.adapter,
    contextDeliveryModel: input.contextDeliveryModel ?? "session-start-argv",
    tuningVersions: input.tuningVersions,
    armTuningOverrides: input.armTuningOverrides ?? {},
    cells: input.cells,
    hubLift,
    candidateDelta,
    candidateVsOff,
    styleExperiment,
    metricGaming,
    families: buildFamilyBreakdowns(input.cells, input.tasks, input.arms),
    groundTruthRead: buildGroundTruthReadReport(input.cells, input.tasks, input.arms),
    agentCost,
    duration,
    coverage,
    evidenceProfile,
    releaseEvidenceReasons: releaseEvidenceEvaluation.reasons,
    deliveredContext: summarizeL2DeliveredContext(input.cells, input.arms),
    liftCertification: evaluateL2LiftCertification({
      arms: input.arms,
      reps: input.reps,
      seed: input.seed,
      tasks: input.tasks,
      cells: input.cells,
      adapter: input.adapter,
      codeVersion: input.codeVersion,
      batteryDigest: input.batteryDigest,
      runStatus: input.runStatus,
      tuningVersions: input.tuningVersions,
      hubLift,
      ...(input.measuredSetup ? { measuredSetup: input.measuredSetup } : {})
    }),
    failureSummary: buildL2FailureSummary({ batteryVersion, cells: input.cells, tasks: input.tasks }),
    powerNote: L2_POWER_NOTE,
    promotion,
    promotionActuator: {
      mode: "bounded-proposal",
      boundedProposerImplemented: true,
      activationRequiresApproval: true,
      status: promotion ? (promotion.eligible && releaseEvidence ? "eligible-for-proposal" : "not-eligible") : "not-applicable",
      reason: (promotion
        ? promotion.eligible && releaseEvidence
          ? "The host may copy the active candidate override into an approval-gated incumbent proposal."
          : promotion.eligible
            ? "Statistical thresholds passed, but the run is not stable longitudinal release evidence; no proposal is authorized."
            : "Candidate evidence did not satisfy the frozen promotion rule; no proposal is authorized."
        : "This report has no candidate-versus-incumbent contrast.") +
        (releaseProtocolBlocked ? ` ${L2_RELEASE_PROTOCOL_UNIMPLEMENTED}` : "")
    }
  };
}

function increment<T extends string>(group: Partial<Record<T, number>>, key: T, amount = 1): void {
  group[key] = (group[key] ?? 0) + amount;
}

function isFailedCell(cell: L2CellOutcome): boolean {
  return cell.outcome !== "success" || cell.success !== true;
}

export function buildL2FailureSummary(input: {
  batteryVersion: string;
  cells: readonly L2CellOutcome[];
  tasks: readonly L2TaskSpec[];
}): L2FailureSummary {
  const entriesByTask = new Map(
    input.tasks.map((task) => [
      task.taskId,
      buildL2CoverageTaskEntry({ batteryVersion: input.batteryVersion, task })
    ])
  );
  const failed = input.cells.filter(isFailedCell);
  const groupedByTask = new Map<string, L2CellOutcome[]>();
  const groups: L2FailureSummary["groups"] = {
    byArm: {},
    byOutcome: {},
    bySurface: {},
    bySeraiDomain: {},
    byFailureClass: {},
    byProvenance: {},
    byScoringRole: {}
  };

  for (const cell of failed) {
    const entry = entriesByTask.get(cell.taskId);
    const prior = groupedByTask.get(cell.taskId) ?? [];
    prior.push(cell);
    groupedByTask.set(cell.taskId, prior);

    increment(groups.byArm, cell.arm);
    increment(groups.byOutcome, cell.outcome as L2CellOutcomeKind);
    if (!entry) continue;
    for (const surface of entry.surface) increment(groups.bySurface, surface as BenchDiagnosticSurface);
    for (const domain of entry.seraiDomain) increment(groups.bySeraiDomain, domain as BenchDiagnosticSeraiDomain);
    increment(groups.byFailureClass, entry.failureClass as BenchDiagnosticFailureClass);
    increment(groups.byProvenance, entry.provenance as L2TaskProvenance["kind"]);
    increment(groups.byScoringRole, entry.scoringRole as BenchDiagnosticScoringRole);
  }

  const tasks = [...groupedByTask.entries()]
    .map(([taskId, taskCells]) => {
      const entry = entriesByTask.get(taskId);
      if (!entry) return undefined;
      const byArm: Partial<Record<L2ArmId, number>> = {};
      const byOutcome: Partial<Record<L2CellOutcomeKind, number>> = {};
      for (const cell of taskCells) {
        increment(byArm, cell.arm);
        increment(byOutcome, cell.outcome);
      }
      return {
        taskId,
        family: entry.family,
        stratum: entry.stratum,
        parity: entry.parity,
        provenance: entry.provenance,
        surface: entry.surface,
        donorShape: entry.donorShape,
        seraiDomain: entry.seraiDomain,
        answerability: entry.answerability,
        authorityOrder: entry.authorityOrder,
        derivability: entry.derivability,
        contextUseMode: entry.contextUseMode,
        evidenceMode: entry.evidenceMode,
        failureClass: entry.failureClass,
        scoringRole: entry.scoringRole,
        failedCellCount: taskCells.length,
        byArm,
        byOutcome
      };
    })
    .filter((entry): entry is L2FailureTaskSummary => entry !== undefined)
    .sort((left, right) => left.taskId.localeCompare(right.taskId));

  return {
    failedCellCount: failed.length,
    failedTaskCount: tasks.length,
    groups,
    tasks
  };
}

export function buildFamilyBreakdowns(cells: L2CellOutcome[], tasks: L2TaskSpec[], arms: L2ArmId[]): L2FamilyBreakdown[] {
  const families = [...new Set(tasks.map((task) => task.family))].sort();
  return families.map((family) => ({
    family,
    perArmSuccess: Object.fromEntries(
      arms
        .map((arm) => [arm, macroFamilyRate(cells, tasks, family, arm, "success")] as const)
        .filter((entry): entry is readonly [L2ArmId, number] => entry[1] !== undefined)
    ),
    perArmMarkerUsed: Object.fromEntries(
      arms
        .map((arm) => [arm, macroFamilyRate(cells, tasks, family, arm, "markerUsed")] as const)
        .filter((entry): entry is readonly [L2ArmId, number] => entry[1] !== undefined)
    ),
    perArmGroundTruthRead: Object.fromEntries(
      arms
        .map((arm) => [arm, macroFamilyRate(cells, tasks, family, arm, "groundTruthReadObserved")] as const)
        .filter((entry): entry is readonly [L2ArmId, number] => entry[1] !== undefined)
    )
  }));
}

function macroFamilyRate(
  cells: L2CellOutcome[],
  tasks: L2TaskSpec[],
  family: L2TaskFamily,
  arm: L2ArmId,
  field: "success" | "markerUsed" | "groundTruthReadObserved"
): number | undefined {
  const taskRates = tasks
    .filter((task) => task.family === family)
    .map((task) => {
      const scored = cells.filter((cell) =>
        cell.taskId === task.taskId &&
        cell.arm === arm &&
        cell.outcome !== "infra-failure" &&
        (field !== "groundTruthReadObserved" || typeof cell.groundTruthReadObserved === "boolean")
      );
      if (scored.length === 0) {
        return undefined;
      }
      const hits = scored.filter((cell) => field === "success"
        ? cell.success
        : field === "markerUsed"
          ? cell.markerUsed === true
          : cell.groundTruthReadObserved === true).length;
      return hits / scored.length;
    })
    .filter((rate): rate is number => rate !== undefined);

  if (taskRates.length === 0) {
    return undefined;
  }
  return taskRates.reduce((sum, rate) => sum + rate, 0) / taskRates.length;
}

/**
 * The absolute-reference inputs for the fourth promotion term.
 *
 * `arms` is the run's arm list, which is what decides whether an absent `candidateVsOff`
 * is a genuine gap (both endpoints ran, so the contrast was computable) or simply
 * inapplicable (this run had no `hub-off` arm).
 */
export interface L2AbsoluteReferenceInput {
  candidateVsOff?: L2RunReport["candidateVsOff"];
  arms?: readonly L2ArmId[];
}

export function evaluatePromotion(
  contrast: L2RunReport["candidateDelta"],
  gaming: MetricGamingSignal[] = [],
  absoluteReference: L2AbsoluteReferenceInput = {}
): NonNullable<L2RunReport["promotion"]> {
  if (!contrast) {
    return {
      eligible: false,
      reasons: ["candidateDelta: missing"]
    };
  }

  const tokenEvidenceComplete = contrast.tokenEvidence === "complete";
  const uPoint = typeof contrast.u === "number" && Number.isFinite(contrast.u) ? contrast.u : null;
  const uPointAvailable = tokenEvidenceComplete && uPoint !== null;
  const uLo90 = Array.isArray(contrast.uCi90) ? contrast.uCi90[0] : null;
  const uLo90Available = tokenEvidenceComplete && typeof uLo90 === "number" && Number.isFinite(uLo90);
  const uPointPassed = uPointAvailable && uPoint > L2_PROMOTION_RULE.minUPoint;
  const uLo90Passed = uLo90Available && uLo90 >= L2_PROMOTION_RULE.minULo90;
  const deltaSuccessPassed = contrast.deltaSuccessPp >= L2_PROMOTION_RULE.minDeltaSuccessPp;
  // A gaming veto overrides U: a candidate that wins the metric by hiding cost or
  // starving the frame must not promote even when U_point/U_lo90/Δsuccess all pass.
  const gamingClear = !hasMetricGamingVeto(gaming);
  const absoluteReferenceTerm = evaluateAbsoluteReference(absoluteReference);
  const proxyPricedCacheNote = describeProxyPricedCacheTerm(contrast);

  return {
    eligible: uPointPassed && uLo90Passed && deltaSuccessPassed && absoluteReferenceTerm.passed && gamingClear,
    reasons: [
      "floors: not evaluated by stats (L0 floor suite)",
      uPointAvailable
        ? `${uPointPassed ? "pass" : "fail"}: U_point ${formatNumber(uPoint)} > ${formatNumber(L2_PROMOTION_RULE.minUPoint)}`
        : `fail: U_point unavailable because token evidence is ${contrast.tokenEvidence}; complete token evidence is required`,
      uLo90Available
        ? `${uLo90Passed ? "pass" : "fail"}: U_lo90 ${formatNumber(uLo90)} >= ${formatNumber(L2_PROMOTION_RULE.minULo90)}`
        : `fail: U_lo90 unavailable because token evidence is ${contrast.tokenEvidence}; complete token evidence is required`,
      `${deltaSuccessPassed ? "pass" : "fail"}: deltaSuccessPp ${formatNumber(contrast.deltaSuccessPp)} >= ${formatNumber(
        L2_PROMOTION_RULE.minDeltaSuccessPp
      )}`,
      absoluteReferenceTerm.reason,
      ...(proxyPricedCacheNote ? [proxyPricedCacheNote] : []),
      ...gaming.map((signal) => `${signal.severity === "veto" ? "veto" : "warn"}: metric-gaming[${signal.kind}] ${signal.detail}`)
    ]
  };
}

/**
 * Fourth eligibility term: the candidate must also clear "no hub at all".
 *
 * Reuses the FROZEN `L2_PROMOTION_RULE.minDeltaSuccessPp` tolerance — no new constant, so
 * the promotion rule stays numerically what it was for the three existing terms.
 *
 * - contrast present  → pass/fail on the frozen tolerance.
 * - contrast absent, but `hub-off` and `hub-candidate` both ran → FAIL. The contrast was
 *   computable and is missing, which is a gap, not a waiver.
 * - contrast absent and no `hub-off` arm ran → reported as not evaluated, non-blocking:
 *   a two-arm run genuinely cannot produce it, but the operator still sees that the
 *   candidate was never measured against no hub.
 * - contrast absent and NO arm set supplied → reported as not evaluated for an unknown arm
 *   set. This branch must never claim "this run has no hub-off arm": a caller that omits
 *   `arms` has told us nothing about which arms ran (REV-L3 B1 — `promotion/record.ts`
 *   used to land here for three-arm reports and print a false sentence).
 */
function evaluateAbsoluteReference(input: L2AbsoluteReferenceInput): { passed: boolean; reason: string } {
  const contrast = input.candidateVsOff;
  if (contrast) {
    const passed = contrast.deltaSuccessPp >= L2_PROMOTION_RULE.minDeltaSuccessPp;
    return {
      passed,
      reason: `${passed ? "pass" : "fail"}: candidateVsOff deltaSuccessPp ${formatNumber(contrast.deltaSuccessPp)} >= ${formatNumber(
        L2_PROMOTION_RULE.minDeltaSuccessPp
      )}`
    };
  }
  if (input.arms === undefined) {
    return {
      passed: true,
      reason:
        "n/a: candidateVsOff not evaluated; no arm set was supplied, so it is unknown whether the " +
        "candidate could have been compared against no hub"
    };
  }
  const arms = input.arms;
  if (arms.includes("hub-off") && arms.includes("hub-candidate")) {
    return {
      passed: false,
      reason:
        "fail: candidateVsOff missing; hub-off and hub-candidate both ran, so the absolute-reference " +
        "contrast was computable and its absence is a gap, not a waiver"
    };
  }
  return {
    passed: true,
    reason:
      arms.includes("hub-off")
        ? "n/a: candidateVsOff not evaluated; this run has no hub-candidate arm"
        : "n/a: candidateVsOff not evaluated; this run has no hub-off arm, so the candidate was " +
          "never compared against no hub"
  };
}

/**
 * Disclose a proxy-priced cached term (W-37-6).
 *
 * The 0.1x cached weight of U is frozen and this lane does NOT change the numeric gate.
 * What changes is that a non-zero cached term priced by content repetition rather than
 * observed provider cache reads now says so in the audit trail, as a `warn:` (never a
 * `fail:`) so no verdict moves. Tightening the gate to block a proxy-priced U is the
 * follow-on decision, not this change.
 */
function describeProxyPricedCacheTerm(contrast: NonNullable<L2RunReport["candidateDelta"]>): string | undefined {
  const attribution = contrast.cacheAttribution ?? "unknown";
  if (attribution === "provider-observed") return undefined;
  const deltaKtokCached = contrast.deltaKtokCached;
  if (typeof deltaKtokCached !== "number" || !Number.isFinite(deltaKtokCached) || deltaKtokCached === 0) {
    return undefined;
  }
  return (
    `warn: cache-attribution ${attribution}; U is proxy-priced — the ${formatNumber(L2_U_WEIGHTS.cachedKtok)}x cached term ` +
    `discounts deltaKtokCached ${formatNumber(deltaKtokCached)} classified by delivered-payload repetition, ` +
    "not provider cache-read evidence"
  );
}

function formatNumber(value: number): string {
  return Number.isInteger(value) ? String(value) : String(Number(value.toFixed(6)));
}
