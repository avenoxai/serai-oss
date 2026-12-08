import { L2_KNOWN_BATTERY_TASK_IDS, L2_LONGITUDINAL_BATTERY_VERSION } from "../l2/types.js";
import { SYSTEM_EVAL_SPEC } from "./spec.js";

/**
 * measurements-map — pure key converters from each external truth-harness output
 * shape to the FLAT SystemEval axis/floor keys that `score.ts` / `spec.ts`
 * consume.
 *
 * The two lanes of the MEASURE step speak different dialects:
 *   - The truth harnesses (bench-l2, the apps/cli + apps/web bench scripts, the
 *     frontend bench) emit their own nested report shapes.
 *   - The perf collectors emit DOTTED metric keys ("web.first_load_js_kb").
 *   - `score.ts` only understands the FLAT spec keys ("web_first_load_js_kb",
 *     "l2_u", "cli_cold_start_p50", …).
 *
 * Each mapper takes a parsed report object and returns a Partial<flat
 * measurement>: it reads only the fields it understands, tolerates missing
 * fields (omits the key — never throws, never fabricates), and never invents a
 * value the harness did not measure. The orchestrator (`measure-all.ts`) merges
 * the partials into one flat `SystemEvalMeasurement`.
 *
 * ── Mapping table ───────────────────────────────────────────────────────────
 *  source harness / report           field read                 → flat spec key
 *  --------------------------------   ------------------------     ----------------------
 *  bench-l2 L2RunReport.hubLift       u                          → l2_u
 *   (standing health contrast)        deltaSuccessPp             → l2_delta_success_pp (FLOOR)
 *                                     deltaKtokUncached          → l2_ktok_uncached
 *                                     deltaKtokCached            → l2_ktok_cached
 *  bench-l2 candidateDelta            u                          → l2_candidate_u (REPORT ONLY)
 *   (candidate contrast)              deltaSuccessPp             → l2_candidate_delta_success_pp
 *                                     deltaKtokUncached          → l2_candidate_ktok_uncached
 *  bench-l2 candidateVsOff            deltaSuccessPp             → l2_candidate_off_delta_success_pp
 *   (absolute reference)                                            (REPORT ONLY — never a health axis)
 *  bench-cold-start.mjs               warm.p50                   → cli_cold_start_p50
 *  bench-hook-latency.mjs             warm.p50 | warmProcessP50  → cli_hook_warm_p50
 *                                     hotPath.p50 | hotPathP50   → cli_hook_hotpath_p50
 *  bench-latency-run/report           report.aggregates[*].avgMs → latency_bundle_frame_avg
 *  verified web-build evidence        current /app/layout assets → web_first_load_js_kb
 *  bench-frontend (FrontendReport)    web-vital.LCP.p50          → web_lcp_p50
 *                                     web-vital.TTFB.p50         → web_ttfb_p50
 *                                     profiles/API/smoothness    → diagnostics only
 *  governance eligibility fixture    metrics + denominator counts → gov_* diagnostics
 *  perf collectors (dotted metrics)   web.*                      → diagnostics only
 *
 * The perf-collector flattener is a WHITELIST (DOTTED_TO_FLAT_AXIS), not a blind
 * prefix strip: only metric keys that are real spec axes cross over. The perf
 * quality floors (l0_composite, token_micro_survived, l1_*) are ALREADY flat and
 * are pulled directly from `quality.floors` by the orchestrator, not here.
 */

/** A flat measurement fragment keyed by spec axis/floor keys. */
export type FlatMeasurement = Record<string, number | boolean>;

/** Coerce to a finite number, else undefined (tolerant — never throws). */
function num(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function positiveCount(value: unknown): boolean {
  const n = num(value);
  return n !== undefined && n > 0;
}

function hasReportError(report: Record<string, unknown>): boolean {
  const error = report.error;
  if (error === undefined || error === null || error === false) return false;
  if (typeof error === "string") return error.trim().length > 0;
  return true;
}

const KNOWN_SHAPED_L2_BATTERY_VERSION_RE = /^battery-v\d+$/;
function str(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function expectedKnownBatteryTaskIds(value: unknown): readonly string[] | null | undefined {
  const version = str(value);
  if (!version) return undefined;
  const expectedTasks = (L2_KNOWN_BATTERY_TASK_IDS as Readonly<Record<string, readonly string[]>>)[version];
  if (expectedTasks !== undefined) return expectedTasks;
  return KNOWN_SHAPED_L2_BATTERY_VERSION_RE.test(version) ? null : undefined;
}

function expectedKnownBatteryRepCount(value: unknown): number | undefined {
  if (value === undefined) return 1;
  const reps = num(value);
  return reps !== undefined && Number.isInteger(reps) && reps > 0 ? reps : undefined;
}

function scoredRepKey(value: unknown, expectedReps: number): string | undefined {
  if (expectedReps <= 1) return "covered";
  const rep = num(value);
  return rep !== undefined && Number.isInteger(rep) && rep >= 0 && rep < expectedReps ? String(rep) : undefined;
}

function hasScoredL2Outcome(cell: Record<string, unknown>): boolean {
  return cell.outcome === "success" || cell.outcome === "failure" || cell.outcome === "timeout";
}

function hasKnownBatteryTaskCoverage(report: Record<string, unknown>, contrast: Record<string, unknown>): boolean {
  const expectedTaskIds = expectedKnownBatteryTaskIds(report.batteryVersion);
  if (expectedTaskIds === undefined) return true;
  if (expectedTaskIds === null) return false;
  const batteryVersion = str(report.batteryVersion);
  if (batteryVersion && batteryVersion !== L2_LONGITUDINAL_BATTERY_VERSION) return false;
  const expectedTaskSet = new Set(expectedTaskIds);
  const expectedTasks = expectedTaskIds.length;
  const expectedReps = expectedKnownBatteryRepCount(report.reps);
  if (expectedReps === undefined) return false;
  if (num(contrast.tasksCompared) !== expectedTasks) return false;

  const arms = Array.isArray(contrast.arms) ? contrast.arms.map(str).filter((arm): arm is string => arm !== undefined) : [];
  if (arms.length !== 2) return false;
  if (!Array.isArray(report.cells)) return false;

  const taskRepsByArm = new Map<string, Map<string, Set<string>>>();
  for (const arm of arms) {
    taskRepsByArm.set(arm, new Map());
  }
  for (const cell of report.cells) {
    if (!isRecord(cell)) continue;
    const taskId = str(cell.taskId);
    const arm = str(cell.arm);
    if (!taskId || !arm || !taskRepsByArm.has(arm)) continue;
    if (!expectedTaskSet.has(taskId)) continue;
    if (!hasScoredL2Outcome(cell)) continue;
    const repKey = scoredRepKey(cell.rep, expectedReps);
    if (!repKey) continue;
    const repsByTask = taskRepsByArm.get(arm);
    const reps = repsByTask?.get(taskId) ?? new Set<string>();
    reps.add(repKey);
    repsByTask?.set(taskId, reps);
  }

  const leftArm = arms[0];
  const rightArm = arms[1];
  if (!leftArm || !rightArm) return false;
  const leftTasks = taskRepsByArm.get(leftArm) ?? new Map<string, Set<string>>();
  const rightTasks = taskRepsByArm.get(rightArm) ?? new Map<string, Set<string>>();
  return expectedTaskIds.every((taskId) => {
    const leftReps = leftTasks.get(taskId);
    const rightReps = rightTasks.get(taskId);
    return Boolean(leftReps && rightReps && leftReps.size >= expectedReps && rightReps.size >= expectedReps);
  });
}

/** Assign `key` from the first finite candidate; skip if none finite. */
function put(out: FlatMeasurement, key: string, ...candidates: unknown[]): void {
  for (const candidate of candidates) {
    const n = num(candidate);
    if (n !== undefined) {
      out[key] = n;
      return;
    }
  }
}

/* ------------------------------------------------------------------ */
/* bench-l2 — standing health and candidate contrasts                   */
/* ------------------------------------------------------------------ */

export const CANDIDATE_L2_HEALTH_MAPPING_ERROR =
  "Candidate-bearing L2 reports cannot populate standing health measurements from hubLift.";

function hasCandidateArm(value: unknown): boolean {
  return Array.isArray(value) && value.some((arm) => arm === "hub-candidate" || arm === "candidate");
}

function isCandidateBearingL2Report(report: Record<string, unknown>): boolean {
  return report.candidateDelta !== undefined || hasCandidateArm(report.arms);
}

function candidateContrast(report: Record<string, unknown>): Record<string, unknown> | undefined {
  if (isRecord(report.candidateDelta)) return report.candidateDelta;
  return hasCandidateArm(report.arms) ? report : undefined;
}

function mapCandidateL2Report(report: Record<string, unknown>): FlatMeasurement {
  const out: FlatMeasurement = {};
  const contrast = candidateContrast(report);
  if (!contrast || !hasKnownBatteryTaskCoverage(report, contrast)) return out;
  put(out, "l2_candidate_delta_success_pp", contrast.deltaSuccessPp);
  // Absolute reference (W-37-4): candidate vs hub-off. Diagnostic only — it is deliberately
  // absent from SYSTEM_EVAL_SPEC and must never be mapped onto a frozen `l2_*` health axis.
  const absoluteReference = isRecord(report.candidateVsOff) ? report.candidateVsOff : undefined;
  if (absoluteReference) put(out, "l2_candidate_off_delta_success_pp", absoluteReference.deltaSuccessPp);
  const hasTokenGap = Array.isArray(contrast.tokenGapCells) && contrast.tokenGapCells.length > 0;
  if (!hasTokenGap) {
    put(out, "l2_candidate_u", contrast.u);
    put(out, "l2_candidate_ktok_uncached", contrast.deltaKtokUncached);
  }
  return out;
}

/**
 * Force-map a standing-health report to the frozen L2 axes + success floor.
 *
 * Accepts either a full `L2RunReport` (reads `.hubLift`, the standing weekly
 * health contrast) or a bare `L2ArmContrast` object. `deltaKtokCached` is only
 * emitted when present (defaults to 0 in the harness but we honor an explicit
 * value); `l2_delta_success_pp` is a FLOOR, not an axis. If the contrast reports
 * token-gap cells, the token-priced axes are omitted instead of treating missing
 * accounting as free hub context.
 *
 * Known battery versions also carry a fixed task identity contract. For `battery-v1`,
 * scorecard input requires all 14 pinned task ids to be compared and backed by the
 * declared rep count of scored cells in both contrast arms; partial or decoy task
 * sets leave the L2 keys missing.
 *
 * Candidate-bearing reports are rejected with a hard error. They have a distinct
 * candidate-vs-incumbent contrast and must never borrow standing hubLift as their
 * reward. Use `mapL2Report` for automatic candidate-safe routing.
 */
export function mapL2HealthReport(report: unknown): FlatMeasurement {
  const out: FlatMeasurement = {};
  if (!isRecord(report)) return out;
  if (isCandidateBearingL2Report(report)) {
    throw new Error(CANDIDATE_L2_HEALTH_MAPPING_ERROR);
  }
  // Prefer the standing hub-lift contrast; fall back to a bare contrast object.
  const contrast = isRecord(report.hubLift) ? report.hubLift : report;
  if (!isRecord(contrast)) return out;
  if (!hasKnownBatteryTaskCoverage(report, contrast)) return out;
  put(out, "l2_delta_success_pp", contrast.deltaSuccessPp);
  const hasTokenGap = Array.isArray(contrast.tokenGapCells) && contrast.tokenGapCells.length > 0;
  if (!hasTokenGap) {
    put(out, "l2_u", contrast.u);
    put(out, "l2_ktok_uncached", contrast.deltaKtokUncached);
    put(out, "l2_ktok_cached", contrast.deltaKtokCached);
  }
  return out;
}

/**
 * Map a bench-l2 report without conflating its two meanings:
 *
 * - candidate-bearing report → report-only `l2_candidate_*` entries from
 *   `candidateDelta` (or a bare candidate-arm contrast);
 * - incumbent/health report → the frozen `l2_*` axes/floor from `hubLift`.
 *
 * The candidate keys are deliberately absent from `spec.ts`; measure-all carries
 * them in `measurement` / diagnostic observability without changing the frozen
 * composite.
 */
export function mapL2Report(report: unknown): FlatMeasurement {
  if (!isRecord(report)) return {};
  return isCandidateBearingL2Report(report)
    ? mapCandidateL2Report(report)
    : mapL2HealthReport(report);
}

/* ------------------------------------------------------------------ */
/* governance eligibility — diagnostic-only AX-13 report              */
/* ------------------------------------------------------------------ */

const GOVERNANCE_REPORT_VERSIONS = {
  "governance-eligibility.v1": {
    classifierVersion: "gov-eligibility.v1",
    classifierNumber: 1,
    degenerateRoutingAxes: true
  },
  "governance-eligibility.v2": {
    classifierVersion: "gov-eligibility.v2",
    classifierNumber: 2,
    degenerateRoutingAxes: false
  },
  "governance-eligibility.v3": {
    classifierVersion: "gov-eligibility.v3",
    classifierNumber: 3,
    degenerateRoutingAxes: false
  }
} as const;

function governanceReportVersion(report: Record<string, unknown>):
  | (typeof GOVERNANCE_REPORT_VERSIONS)[keyof typeof GOVERNANCE_REPORT_VERSIONS]
  | undefined {
  const version = report.version;
  if (typeof version !== "string" || !(version in GOVERNANCE_REPORT_VERSIONS)) return undefined;
  const contract = GOVERNANCE_REPORT_VERSIONS[version as keyof typeof GOVERNANCE_REPORT_VERSIONS];
  return report.classifierVersion === contract.classifierVersion ? contract : undefined;
}

function nonNegativeInteger(value: unknown): number | undefined {
  const n = num(value);
  return n !== undefined && Number.isInteger(n) && n >= 0 ? n : undefined;
}

function finiteRatio(value: unknown): number | undefined {
  const n = num(value);
  return n !== undefined && n >= 0 && n <= 1 ? n : undefined;
}

/**
 * Map a fixture-produced core governance report into report-only `gov_*` axes.
 * Counts remain visible when ratios are null/unsound; ratios never receive a
 * zero fallback. The keys deliberately stay outside SYSTEM_EVAL_SPEC this wave.
 */
export function mapGovernanceReport(report: unknown): FlatMeasurement {
  const out: FlatMeasurement = {};
  if (!isRecord(report) || hasReportError(report)) return out;
  const version = governanceReportVersion(report);
  if (!version) return out;

  const counts = isRecord(report.counts) ? report.counts : undefined;
  if (!counts) return out;
  const totalN = nonNegativeInteger(counts.totalN);
  const eligibleN = nonNegativeInteger(counts.eligibleN);
  const ineligibleN = nonNegativeInteger(counts.ineligibleN);
  const unknownN = nonNegativeInteger(counts.unknownN);
  const governedN = nonNegativeInteger(counts.governedN);
  if (
    totalN === undefined || eligibleN === undefined || ineligibleN === undefined ||
    unknownN === undefined || governedN === undefined ||
    eligibleN + ineligibleN + unknownN !== totalN || governedN > totalN ||
    (version.classifierNumber === 1 && governedN > eligibleN)
  ) {
    return out;
  }

  const governedEligibleN = nonNegativeInteger(counts.governedEligibleN);
  const governedIneligibleN = nonNegativeInteger(counts.governedIneligibleN);
  const bypassedEligibleN = nonNegativeInteger(counts.bypassedEligibleN);
  const detailedCounts = [governedEligibleN, governedIneligibleN, bypassedEligibleN];
  const hasAnyDetailedCount = detailedCounts.some((value) => value !== undefined);
  const hasAllDetailedCounts = detailedCounts.every((value) => value !== undefined);
  if ((version.classifierNumber === 2 || hasAnyDetailedCount) && !hasAllDetailedCounts) return out;
  if (hasAllDetailedCounts) {
    const governedUnknownN = governedN - governedEligibleN! - governedIneligibleN!;
    if (
      governedEligibleN! > eligibleN || governedIneligibleN! > ineligibleN ||
      governedUnknownN < 0 || governedUnknownN > unknownN ||
      governedEligibleN! + bypassedEligibleN! !== eligibleN
    ) {
      return out;
    }
  }

  put(out, "gov_classifier_v", version.classifierNumber);
  put(out, "gov_total_n", totalN);
  put(out, "gov_eligible_n", eligibleN);
  put(out, "gov_ineligible_n", ineligibleN);
  put(out, "gov_unknown_n", unknownN);
  put(out, "gov_governed_n", governedN);
  if (hasAllDetailedCounts) {
    put(out, "gov_governed_eligible_n", governedEligibleN);
    put(out, "gov_governed_ineligible_n", governedIneligibleN);
    put(out, "gov_bypassed_eligible_n", bypassedEligibleN);
  }

  const nativeEgressReadN = nonNegativeInteger(counts.nativeEgressReadN);
  if (nativeEgressReadN !== undefined && nativeEgressReadN <= eligibleN) {
    put(out, "gov_native_egress_read_n", nativeEgressReadN);
  }

  const approvalRequiredN = nonNegativeInteger(counts.approvalRequiredN);
  const approvalSatisfiedN = nonNegativeInteger(counts.approvalSatisfiedN);
  if (
    approvalRequiredN !== undefined && approvalSatisfiedN !== undefined &&
    approvalRequiredN <= eligibleN && approvalSatisfiedN <= approvalRequiredN
  ) {
    put(out, "gov_approval_required_n", approvalRequiredN);
    put(out, "gov_approval_satisfied_n", approvalSatisfiedN);
  }

  const executedEligibleN = nonNegativeInteger(counts.executedEligibleN);
  const terminalReceiptN = nonNegativeInteger(counts.terminalReceiptN);
  if (
    executedEligibleN !== undefined && terminalReceiptN !== undefined &&
    executedEligibleN <= eligibleN && terminalReceiptN <= executedEligibleN
  ) {
    put(out, "gov_executed_eligible_n", executedEligibleN);
    put(out, "gov_terminal_receipt_n", terminalReceiptN);
  }

  const metrics = isRecord(report.metrics) ? report.metrics : undefined;
  const ratiosStructurallySound = unknownN <= eligibleN + ineligibleN;
  if (report.ratioSignalsSound === true && ratiosStructurallySound && metrics) {
    if (eligibleN > 0) {
      put(out, "gov_eligible_coverage", finiteRatio(metrics.eligibleCoverage));
      put(out, "gov_bypass_rate", finiteRatio(metrics.bypassRate));
    }
    if (governedN > 0 && !version.degenerateRoutingAxes) {
      put(out, "gov_routing_precision", finiteRatio(metrics.routingPrecision));
    }
    if (ineligibleN > 0 && !version.degenerateRoutingAxes) {
      put(out, "gov_unnecessary_governance", finiteRatio(metrics.unnecessaryGovernance));
    }
    if (approvalRequiredN !== undefined && approvalRequiredN > 0 && approvalSatisfiedN !== undefined) {
      put(out, "gov_approval_compliance", finiteRatio(metrics.approvalCompliance));
    }
    if (executedEligibleN !== undefined && executedEligibleN > 0 && terminalReceiptN !== undefined) {
      put(out, "gov_receipt_completeness", finiteRatio(metrics.receiptCompleteness));
    }
  }

  put(out, "gov_legacy_governed_share", finiteRatio(report.legacyGovernedShare));
  return out;
}

/* ------------------------------------------------------------------ */
/* bench-cold-start.mjs                                                 */
/* ------------------------------------------------------------------ */

/**
 * Map bench-cold-start.mjs JSON ({ scenario, cold, warm:{p50,…}, … }) to
 * `cli_cold_start_p50`. The warm steady-state p50 is the stable axis (the cold
 * first-spawn `cold.ms` is the fresh-laptop worst case, not the axis).
 */
export function mapColdStartReport(report: unknown): FlatMeasurement {
  const out: FlatMeasurement = {};
  if (!isRecord(report)) return out;
  const cold = isRecord(report.cold) ? report.cold : undefined;
  if (report.ok === false || cold?.ok === false || hasReportError(report)) return out;
  const warm = isRecord(report.warm) ? report.warm : undefined;
  put(out, "cli_cold_start_p50", warm?.p50, report.p50);
  return out;
}

/* ------------------------------------------------------------------ */
/* bench-hook-latency.mjs                                               */
/* ------------------------------------------------------------------ */

/**
 * Map bench-hook-latency output to `cli_hook_warm_p50` (warm hook process p50)
 * and `cli_hook_hotpath_p50` (in-process warm hot-path p50). The script is
 * currently console-only; this mapper reads a structured JSON shape so a `--json`
 * mode can feed it. Tolerant of several plausible field spellings:
 *   warm:    warm.p50 | warmProcess.p50 | warmProcessP50 | warm_p50
 *   hotPath: hotPath.p50 | hotpath.p50 | hotPathP50 | hotpath_p50
 */
export function mapHookLatencyReport(report: unknown): FlatMeasurement {
  const out: FlatMeasurement = {};
  if (!isRecord(report)) return out;
  const freshness = isRecord(report.freshness) ? report.freshness : undefined;
  if (freshness?.expectedMode === "source") return out;
  if (report.zeroNetwork === false || hasReportError(report)) return out;
  const warmObj = isRecord(report.warm) ? report.warm : undefined;
  const warmProcObj = isRecord(report.warmProcess) ? report.warmProcess : undefined;
  put(
    out,
    "cli_hook_warm_p50",
    warmObj?.p50,
    warmProcObj?.p50,
    report.warmProcessP50,
    report.warm_p50
  );
  const hotPathObj = isRecord(report.hotPath)
    ? report.hotPath
    : isRecord(report.hotpath)
      ? report.hotpath
      : undefined;
  put(
    out,
    "cli_hook_hotpath_p50",
    hotPathObj?.p50,
    report.hotPathP50,
    report.hotpath_p50
  );
  return out;
}

/* ------------------------------------------------------------------ */
/* bench-latency-run / bench-latency-report                            */
/* ------------------------------------------------------------------ */

/** The benchmark aggregate tracked by the `latency_bundle_frame_avg` axis. */
export const LATENCY_BUNDLE_FRAME_UNIT = "bench-latency.context.bundle-frame";
const BENCH_LATENCY_UNIT_PREFIX = "bench-latency.";
const MANDATORY_STANDARD_BENCH_LATENCY_SCENARIOS = Object.freeze([
  "retrieval.mem0-vector-boot",
  "retrieval.host-vector-cache-boot"
]);

function addBenchLatencyScenarioName(names: Set<string>, value: unknown): void {
  if (typeof value !== "string") return;
  const name = value.trim();
  if (!name) return;
  names.add(name);
  if (name.startsWith(BENCH_LATENCY_UNIT_PREFIX)) {
    names.add(name.slice(BENCH_LATENCY_UNIT_PREFIX.length));
  }
}

function collectBenchLatencyScenarioNames(report: Record<string, unknown>, body: Record<string, unknown>): Set<string> {
  const names = new Set<string>();
  const collectFromItems = (items: unknown, key: "name" | "unitName") => {
    if (!Array.isArray(items)) return;
    for (const item of items) {
      if (isRecord(item)) addBenchLatencyScenarioName(names, item[key]);
    }
  };

  collectFromItems(report.scenarios, "name");
  collectFromItems(body.scenarios, "name");
  collectFromItems(report.spans, "unitName");
  collectFromItems(body.spans, "unitName");
  collectFromItems(report.aggregates, "unitName");
  collectFromItems(body.aggregates, "unitName");
  return names;
}

function hasMandatoryBenchLatencyCoverage(report: Record<string, unknown>, body: Record<string, unknown>): boolean {
  const names = collectBenchLatencyScenarioNames(report, body);
  return MANDATORY_STANDARD_BENCH_LATENCY_SCENARIOS.every((scenario) => names.has(scenario));
}

/**
 * Map a bench-latency report to `latency_bundle_frame_avg`.
 *
 * Accepts either:
 *   - the `bench-latency-run --reportPath` envelope (`.report.aggregates`), or
 *   - a bare `bench-latency-report` body (`.aggregates`).
 *
 * The axis intentionally uses `avgMs`, matching the spec's "average full
 * context bundle + frame" metric. Other aggregates remain diagnostic only.
 */
export function mapBenchLatencyReport(report: unknown): FlatMeasurement {
  const out: FlatMeasurement = {};
  if (!isRecord(report)) return out;
  const body = isRecord(report.report) ? report.report : report;
  if (positiveCount(report.failedScenarioCount) || (isRecord(body) && positiveCount(body.failedScenarioCount))) {
    return out;
  }
  const scenarios = Array.isArray(report.scenarios)
    ? report.scenarios
    : isRecord(body) && Array.isArray(body.scenarios)
      ? body.scenarios
      : undefined;
  if (scenarios?.some((scenario) => isRecord(scenario) && scenario.status !== "ok")) {
    return out;
  }
  const spans = isRecord(body) && Array.isArray(body.spans)
    ? body.spans
    : Array.isArray(report.spans)
      ? report.spans
      : undefined;
  if (spans?.some((span) => isRecord(span) && span.status !== undefined && span.status !== "ok")) {
    return out;
  }
  if (!hasMandatoryBenchLatencyCoverage(report, body)) {
    return out;
  }
  const aggregates = isRecord(body) && Array.isArray(body.aggregates)
    ? body.aggregates
    : undefined;
  if (!aggregates) {
    put(out, "latency_bundle_frame_avg", report.latency_bundle_frame_avg);
    return out;
  }
  const row = aggregates.find(
    (a): a is Record<string, unknown> => isRecord(a) && a.unitName === LATENCY_BUNDLE_FRAME_UNIT
  );
  put(out, "latency_bundle_frame_avg", row?.avgMs);
  return out;
}

/* ------------------------------------------------------------------ */
/* apps/web check-build-budgets.mjs                                     */
/* ------------------------------------------------------------------ */

/** The shared-bundle route the `web_first_load_js_kb` axis tracks. */
export const WEB_FIRST_LOAD_ROUTE = "/app/layout";

/**
 * Raw web-budget JSON is deliberately not a measurement mapper. The release
 * axis is produced only by `verifyWebBudgetReport`, which reopens the current
 * source-bound build provenance, manifest, and emitted assets.
 */
export function mapWebBudgetReport(_report: unknown): FlatMeasurement {
  return {};
}

/* ------------------------------------------------------------------ */
/* bench-frontend — FrontendBenchmarkReport                            */
/* ------------------------------------------------------------------ */

/**
 * Map a frontend bench report to `web_lcp_p50` / `web_ttfb_p50`. The frontend
 * bench also emits profile/API/smoothness coverage, but those are diagnostic
 * report fields today — not formal SystemEval axes in spec.ts.
 * Accepts either the full run result (reads `.frontend.metricSummaries`) or a
 * bare report (`.metricSummaries`).
 */
export function mapFrontendReport(report: unknown): FlatMeasurement {
  const out: FlatMeasurement = {};
  if (!isRecord(report)) return out;
  const inner = isRecord(report.frontend) ? report.frontend : report;
  if (!hasFrontendFullGateEvidence(inner)) return out;
  const topLevelFailures = num(report.failedScenarioCount);
  const innerFailures = num(inner.failedScenarioCount);
  const coverage = isRecord(inner.coverage) ? inner.coverage : undefined;
  const failedFlowCount = coverage ? num(coverage.failedFlowCount) : undefined;
  const failedApiProbeCount = coverage ? num(coverage.failedApiProbeCount) : undefined;
  if (
    (topLevelFailures ?? 0) > 0 ||
    (innerFailures ?? 0) > 0 ||
    (failedFlowCount ?? 0) > 0 ||
    (failedApiProbeCount ?? 0) > 0
  ) return out;
  const summaries = isRecord(inner) && Array.isArray(inner.metricSummaries)
    ? inner.metricSummaries
    : undefined;
  if (!summaries) return out;
  const p50For = (metric: string): unknown => {
    const row = summaries.find(
      (s): s is Record<string, unknown> => isRecord(s) && s.metric === metric
    );
    return row?.p50;
  };
  put(out, "web_lcp_p50", p50For("web-vital.LCP"));
  put(out, "web_ttfb_p50", p50For("web-vital.TTFB"));
  return out;
}

const REQUIRED_FRONTEND_CACHE_MODES = ["cold", "warm"] as const;
const REQUIRED_FRONTEND_PROFILES = ["desktop", "mobile", "reduced-motion", "throttled"] as const;
export const FRONTEND_FULL_GATE_MEASUREMENT_KEYS = Object.freeze(["web_lcp_p50", "web_ttfb_p50"] as const);

/**
 * Every full-gate spec axis/floor key is backed by a real collector or an
 * ingested truth-harness report — each spec entry names a `harness`. A commit
 * gate must therefore be satisfied by that source-backed truth, NEVER by a
 * hand-authored flat `--measurements` value. This generalizes
 * `FRONTEND_FULL_GATE_MEASUREMENT_KEYS` (which sealed only the two web vitals):
 * measure-all rejects a `--measurements` contribution to ANY of these keys, so a
 * fabricated L2 / cold-start / hook-latency / bench-latency / web number can
 * never satisfy `commitReady`. Derived from the frozen spec so the seal can
 * never drift out of sync with the axes/floors it protects. `--measurements`
 * remains a gap-filler for NON-spec diagnostic keys only.
 */
export const SOURCE_REQUIRED_FULL_GATE_MEASUREMENT_KEYS: readonly string[] = Object.freeze([
  ...SYSTEM_EVAL_SPEC.axes.map((axis) => axis.key),
  ...SYSTEM_EVAL_SPEC.floors.map((floor) => floor.key)
]);

function stringArrayIncludesAll(value: unknown, required: readonly string[]): boolean {
  if (!Array.isArray(value)) return false;
  const values = new Set(value.filter((item): item is string => typeof item === "string"));
  return required.every((item) => values.has(item));
}

function positiveFiniteNumber(value: unknown): number | undefined {
  const n = num(value);
  return n !== undefined && n > 0 ? n : undefined;
}

function recordArray(value: unknown): Array<Record<string, unknown>> {
  return Array.isArray(value) ? value.filter(isRecord) : [];
}

function stringSet(value: unknown): Set<string> {
  return new Set(Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []);
}

function countRows(rows: Array<Record<string, unknown>>, key: string, expected: string): number {
  return rows.filter((row) => row[key] === expected).length;
}

function hasStaleChunkOrInfrastructureFailure(frontendReport: Record<string, unknown>): boolean {
  const fullGate = isRecord(frontendReport.fullGate) ? frontendReport.fullGate : undefined;
  const observed = fullGate && isRecord(fullGate.observed) ? fullGate.observed : undefined;
  if ((num(observed?.staleChunkFailureCount) ?? 0) > 0 || (num(observed?.infrastructureFailureCount) ?? 0) > 0) {
    return true;
  }
  const staleOrInfra = /ChunkLoadError|Loading chunk|failed to load chunk|\/_next\/static\/chunks\/|missing chunk|ERR_EMPTY_RESPONSE|ERR_CONNECTION_RESET|EADDRINUSE|stale process/i;
  const samples = [
    ...recordArray(frontendReport.flows).flatMap((flow) => [
      flow.error,
      ...recordArray(flow.steps).flatMap((step) => [
        step.error,
        ...(Array.isArray(step.consoleErrors) ? step.consoleErrors : []),
        ...(Array.isArray(step.pageErrors) ? step.pageErrors : []),
        ...(Array.isArray(step.requestFailures) ? step.requestFailures : [])
      ])
    ]),
    ...recordArray(frontendReport.apiProbes).map((probe) => probe.error)
  ];
  return samples.some((sample) => typeof sample === "string" && staleOrInfra.test(sample));
}

function hasFrontendCoverageMatrix(frontendReport: Record<string, unknown>, evidence: Record<string, unknown>): boolean {
  const coverage = isRecord(frontendReport.coverage) ? frontendReport.coverage : undefined;
  if (!coverage) return false;

  const routes = isRecord(evidence.routes) ? evidence.routes : undefined;
  const selectedRouteCount = routes ? positiveFiniteNumber(routes.selectedRouteCount) : undefined;
  const expectedFlowCount = positiveFiniteNumber(evidence.expectedFlowCount);
  if (!selectedRouteCount || !expectedFlowCount) return false;

  const cacheModes = Array.isArray(evidence.cacheModes)
    ? evidence.cacheModes.filter((item): item is string => typeof item === "string")
    : [];
  const profiles = Array.isArray(evidence.profiles)
    ? evidence.profiles.filter((item): item is string => typeof item === "string")
    : [];
  const reps = num(evidence.reps);
  if (!reps || !Number.isInteger(reps) || reps <= 0) return false;

  if (num(coverage.routeCount) !== selectedRouteCount) return false;
  if (num(coverage.flowCount) !== expectedFlowCount) return false;
  if ((num(coverage.failedFlowCount) ?? 0) > 0) return false;
  if ((num(coverage.failedApiProbeCount) ?? 0) > 0) return false;

  const fullGate = isRecord(frontendReport.fullGate) ? frontendReport.fullGate : undefined;
  if (fullGate && fullGate.ready !== true) return false;

  const flows = recordArray(frontendReport.flows);
  if (flows.length !== expectedFlowCount) return false;
  const flowRouteIds = new Set<string>();
  for (const flow of flows) {
    if (flow.status !== "ok") return false;
    const route = isRecord(flow.route) ? flow.route : undefined;
    const routeId = str(route?.id);
    const profile = str(flow.profile);
    const cacheMode = str(flow.cacheMode);
    if (!routeId || !profile || !cacheMode) return false;
    flowRouteIds.add(routeId);
    if (!profiles.includes(profile) || !cacheModes.includes(cacheMode)) return false;
    const stepErrors = recordArray(flow.steps).some((step) =>
      step.status === "error" ||
      Boolean(step.error) ||
      (Array.isArray(step.consoleErrors) && step.consoleErrors.length > 0) ||
      (Array.isArray(step.pageErrors) && step.pageErrors.length > 0) ||
      (Array.isArray(step.requestFailures) && step.requestFailures.length > 0)
    );
    if (stepErrors) return false;
  }
  if (flowRouteIds.size !== selectedRouteCount) return false;
  for (const routeId of flowRouteIds) {
    for (const profile of REQUIRED_FRONTEND_PROFILES) {
      for (const cacheMode of REQUIRED_FRONTEND_CACHE_MODES) {
        const count = flows.filter((flow) => {
          const route = isRecord(flow.route) ? flow.route : undefined;
          return route?.id === routeId && flow.profile === profile && flow.cacheMode === cacheMode;
        }).length;
        if (count !== reps) return false;
      }
    }
  }

  const profilesRows = recordArray(coverage.profiles);
  const expectedPerProfile = selectedRouteCount * cacheModes.length * reps;
  if (profilesRows.length < REQUIRED_FRONTEND_PROFILES.length) return false;
  for (const profile of REQUIRED_FRONTEND_PROFILES) {
    const row = profilesRows.find((item) => item.profile === profile);
    if (!row || num(row.flowCount) !== expectedPerProfile || (num(row.failedFlowCount) ?? 0) > 0) return false;
  }

  const routesByArea = recordArray(coverage.routesByArea);
  if (routesByArea.length === 0) return false;
  const areaRouteCount = routesByArea.reduce((sum, area) => sum + (num(area.routeCount) ?? 0), 0);
  if (areaRouteCount !== selectedRouteCount) return false;
  const expectedAreaFlowMultiplier = cacheModes.length * profiles.length * reps;
  for (const area of routesByArea) {
    const routeCount = num(area.routeCount) ?? 0;
    if (routeCount <= 0 || num(area.flowCount) !== routeCount * expectedAreaFlowMultiplier) return false;
    if ((num(area.failedFlowCount) ?? 0) > 0) return false;
  }

  const dashboardDomains = recordArray(coverage.dashboardDomains);
  if (dashboardDomains.length === 0) return false;
  for (const domain of dashboardDomains) {
    const routeCount = num(domain.routeCount) ?? 0;
    if (routeCount <= 0 || num(domain.flowCount) !== routeCount * expectedAreaFlowMultiplier) return false;
  }

  const apiDependencies = recordArray(coverage.apiDependencies);
  if (apiDependencies.length === 0) return false;
  const dashboardDependencies = apiDependencies.filter((dependency) => {
    const path = str(dependency.path);
    return path?.startsWith("/api/dashboards/") && (num(dependency.routeCount) ?? 0) > 0;
  });
  if (dashboardDependencies.length === 0) return false;
  if (dashboardDependencies.some((dependency) => (num(dependency.probeCount) ?? 0) <= 0)) return false;

  const apiProbes = isRecord(coverage.apiProbes) ? coverage.apiProbes : undefined;
  if (!apiProbes || (num(apiProbes.routesWithProbeCoverage) ?? 0) <= 0) return false;
  const bySource = recordArray(apiProbes.bySource);
  for (const source of ["route-metadata", "dashboard-domain", "core-api"]) {
    const row = bySource.find((item) => item.source === source);
    if (!row || (num(row.probeCount) ?? 0) <= 0 || (num(row.failedProbeCount) ?? 0) > 0) return false;
  }

  const expectedApiSources = stringSet(isRecord(fullGate?.required) ? fullGate.required.apiProbeSources : undefined);
  if (expectedApiSources.size > 0) {
    for (const source of expectedApiSources) {
      if (countRows(bySource, "source", source) !== 1) return false;
    }
  }

  return !hasStaleChunkOrInfrastructureFailure(frontendReport);
}

function hasFrontendFullGateEvidence(frontendReport: Record<string, unknown>): boolean {
  const evidence = isRecord(frontendReport.evidence) ? frontendReport.evidence : undefined;
  if (!evidence) return false;

  const server = isRecord(evidence.server) ? evidence.server : undefined;
  if (!server || server.startedByBenchmark !== true || server.webMode !== "build") return false;

  const routes = isRecord(evidence.routes) ? evidence.routes : undefined;
  const discoveredRouteCount = routes ? positiveFiniteNumber(routes.discoveredRouteCount) : undefined;
  const selectedRouteCount = routes ? positiveFiniteNumber(routes.selectedRouteCount) : undefined;
  if (!routes || !discoveredRouteCount || !selectedRouteCount) return false;
  if (selectedRouteCount !== discoveredRouteCount) return false;
  if (routes.routeLimit !== undefined || routes.routeFilter !== undefined) return false;
  const reportRouteCount = positiveFiniteNumber(frontendReport.routeCount);
  if (reportRouteCount !== selectedRouteCount) return false;

  if (!stringArrayIncludesAll(evidence.cacheModes, REQUIRED_FRONTEND_CACHE_MODES)) return false;
  if (!stringArrayIncludesAll(evidence.profiles, REQUIRED_FRONTEND_PROFILES)) return false;

  const apiProbes = isRecord(evidence.apiProbes) ? evidence.apiProbes : undefined;
  const plannedApiProbeCount = apiProbes ? positiveFiniteNumber(apiProbes.plannedCount) : undefined;
  const completedApiProbeCount = apiProbes ? positiveFiniteNumber(apiProbes.completedCount) : undefined;
  if (!apiProbes || apiProbes.enabled !== true) return false;
  if (apiProbes.limit !== undefined) return false;
  if (!plannedApiProbeCount || !completedApiProbeCount || completedApiProbeCount !== plannedApiProbeCount) return false;
  const coverage = isRecord(frontendReport.coverage) ? frontendReport.coverage : undefined;
  const coverageApiProbeCount = coverage ? positiveFiniteNumber(coverage.apiProbeCount) : undefined;
  if (coverageApiProbeCount !== plannedApiProbeCount) return false;

  const expectedFlowCount = positiveFiniteNumber(evidence.expectedFlowCount);
  const flowCount = positiveFiniteNumber(frontendReport.flowCount);
  if (!expectedFlowCount || flowCount !== expectedFlowCount) return false;

  return hasFrontendCoverageMatrix(frontendReport, evidence);
}

/* ------------------------------------------------------------------ */
/* perf collectors — dotted metric keys                                */
/* ------------------------------------------------------------------ */

/**
 * Perf-collector dotted metrics are diagnostic signals. No dotted collector
 * key may become a release axis without a dedicated evidence verifier.
 */
export const DOTTED_TO_FLAT_AXIS: Readonly<Record<string, string>> = Object.freeze({});

/**
 * Flatten a perf-collector metrics map ({ "web.first_load_js_kb": 520, … }) to
 * the flat spec axis keys it covers, via the DOTTED_TO_FLAT_AXIS whitelist. Only
 * whitelisted, finite metrics cross over. The quality floors live in
 * `quality.floors` (already flat) and are pulled by the orchestrator directly.
 */
export function flattenCaptureMetrics(metrics: unknown): FlatMeasurement {
  const out: FlatMeasurement = {};
  if (!isRecord(metrics)) return out;
  for (const [dotted, flat] of Object.entries(DOTTED_TO_FLAT_AXIS)) {
    put(out, flat, metrics[dotted]);
  }
  return out;
}
