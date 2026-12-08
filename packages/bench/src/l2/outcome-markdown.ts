import type { L2GeneralizationRow } from "./generalization.js";
import type { L2OutcomeAnalysis } from "./outcome-analysis.js";
import type { L2AttritionInterval } from "./attrition.js";

function escape(value: unknown): string {
  return String(value ?? "unknown").replace(/[\r\n]+/g, " ").replace(/\|/g, "\\|").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function number(value: number | null | undefined, digits = 3): string {
  if (value === null || value === undefined) return "unavailable";
  return value !== 0 && Math.abs(value) < 10 ** -digits ? value.toExponential(2) : value.toFixed(digits);
}

function ci(value: readonly [number, number] | null | undefined, digits = 3): string {
  return value ? `[${number(value[0], digits)}, ${number(value[1], digits)}]` : "unavailable";
}

function bounds(value: L2AttritionInterval): string {
  return `[${value.lowerUnbounded ? "−∞" : number(value.lower)}, ${value.upperUnbounded ? "+∞" : number(value.upper)}]`;
}

function table(headers: string[], rows: unknown[][]): string[] {
  return [
    `| ${headers.map(escape).join(" | ")} |`,
    `| ${headers.map(() => "---").join(" | ")} |`,
    ...rows.map((row) => `| ${row.map(escape).join(" | ")} |`),
    ""
  ];
}

function strata(title: string, rows: L2GeneralizationRow[]): string[] {
  const present = rows.filter((row) => row.taskCount > 0);
  const absent = rows.filter((row) => row.taskCount === 0).map((row) => row.value);
  return [
    `#### ${title}`, "",
    ...table(["Stratum", "Paired / declared tasks", "Δ success (pp)", "Pointwise 90% CI", "Holm p", "Conditional evidence"], present.map((row) => [
      row.value, `${row.tasksCompared} / ${row.taskCount}`, number(row.estimate?.deltaSuccessPp),
      ci(row.estimate?.deltaSuccessPpCi90), number(row.estimate?.holmAdjustedP, 5), row.evidence
    ])),
    ...(absent.length ? [`No declared tasks, therefore no evidence: ${absent.map(escape).join(", ")}.`, ""] : []),
    ...present.filter((row) => row.reasons.length).map((row) => `- ${escape(row.value)}: ${row.reasons.map(escape).join("; ")}`),
    ""
  ];
}

/** Human-readable projection of exactly the same diagnostic JSON, without raw transcripts. */
export function renderL2OutcomeAnalysisMarkdown(report: L2OutcomeAnalysis): string {
  const output = [
    "# L2 outcome evidence", "",
    "**Diagnostic analysis of one saved run. Real-world advantage is not established by this report.**", "",
    ...table(["Source", "Declared value"], [
      ["Run", report.source.runId], ["Battery", report.source.batteryVersion],
      ["Battery digest", report.source.batteryDigest], ["Code", report.source.codeVersion],
      ["Observed adapter", report.source.adapter], ["Context delivery", report.source.contextDeliveryModel],
      ["Scored at", report.source.scoredAt], ["Protocol / run status", `${report.source.protocol ?? "unknown"} / ${report.source.runStatus ?? "unknown"}`],
      ["Input file SHA-256", report.source.inputFileSha256], ["Analysis inputs SHA-256", report.source.analysisInputSha256]
    ]),
    `Schema: ${report.schemaVersion}. Statistics: ${report.source.statsVersion}; seed ${report.settings.seed}; ${report.settings.resamples} task-cluster resamples. Identities and provenance are declarations, not authenticated attestations.`, "",
    "Frozen U and all promotion semantics are unchanged. No stored headline or certificate is substituted for the observed cells.", ""
  ];
  for (const contrast of report.contrasts) {
    const { headline, generalization, attrition, economics } = contrast;
    output.push(
      `## ${escape(contrast.arms[0])} versus ${escape(contrast.arms[1])}`, "",
      "All deltas are treatment minus baseline. Positive success is better; positive cost, time, and context overhead are larger burdens.", "",
      ...table(["View", "Result", "Population / meaning"], [
        ["Existing complete-case Δ success", `${number(headline?.deltaSuccessPp)} pp; CI ${ci(headline?.deltaSuccessPpCi90)}`, `${headline?.tasksCompared ?? 0} tasks with scored observations in both arms`],
        ["Existing frozen U", `${number(headline?.u)}; CI ${ci(headline?.uCi90)}`, `${headline?.tokenEvidence ?? "no comparable outcomes"}; cache attribution: ${headline?.cacheAttribution ?? "unavailable"}`],
        ["Planned success identification range", `${ci(attrition.success.identificationBoundsPp)} pp`, `${attrition.plannedTasks} declared tasks × ${attrition.plannedRepsPerTask} repetitions; not a confidence interval`],
        ["Operational Δ delivered success", `${number(attrition.success.operationalDeltaSuccessPp)} pp`, "Infra / absent executions deliver no success"],
        ["Matched scored-repetition Δ success", `${number(attrition.success.matchedRep.deltaSuccessPp)} pp`, `${attrition.success.matchedRep.pairsCompared} surviving paired repetitions; still selected`]
      ]),
      ...contrast.cautions.map((caution) => `- ${escape(caution)}`), "",
      "### Where the observed lift occurs", "",
      `Unit: independent task clusters as assumed by stats-v1. Directional labels use Holm adjustment over ${generalization.inference.hypothesesPlanned} declared unique task subsets within this contrast (${generalization.inference.hypothesesTested} testable; α = ${generalization.inference.alpha}). Intervals remain pointwise; sparse or incomplete strata cannot inherit pooled evidence.`, "",
      ...strata("Task family", generalization.strata.family),
      ...strata("Information parity", generalization.strata.parity),
      ...strata("Task provenance", generalization.strata.provenance),
      ...strata("Parity × provenance", generalization.parityProvenance),
      ...strata("Declared task surface (not observed cross-adapter performance)", generalization.strata.surface),
      ...strata("Serai domain", generalization.strata.domain),
      ...strata("Presence / quality", generalization.strata.stratum),
      ...strata("Leave one family out (influence sensitivity, not held-out validation)", generalization.leaveFamilyOut),
      ...generalization.warnings.map((warning) => `- ${escape(warning)}`), "",
      "### Infrastructure loss and missing usage", "",
      ...table(["Arm", "Planned", "Returned", "Scored", "Infra loss", "Absent", "Missing outcomes", "Retried"], attrition.perArm.map((arm) => [
        arm.arm, arm.plannedCells, arm.returnedCells, arm.scoredCells, arm.infraFailureCells.length,
        arm.absentCells.length, `${number(100 * arm.missingOutcomeRate)}%`, arm.retriedCells.length
      ])),
      `Treatment minus baseline missing-outcome rate: ${number(attrition.missingOutcomeRateDifferencePp)} pp. Tasks absent from the complete-case contrast: ${attrition.lostTaskIds.length ? attrition.lostTaskIds.map(escape).join(", ") : "none"}.`, "",
      ...table(["Treatment status", "Baseline status", "Planned repetition pairs"], attrition.pairStatuses.map((pair) => [pair.treatment, pair.baseline, pair.pairs])),
      "The following completion scenarios fill only unknown binary outcomes. They are assumptions for sensitivity, not estimated failure corrections.", "",
      ...table(["Missing treatment success rate", "Missing baseline success rate", "Planned Δ success (pp)"], attrition.success.sensitivity.scenarios.map((scenario) => [
        number(scenario.treatmentMissingSuccessRate), number(scenario.baselineMissingSuccessRate), number(scenario.deltaSuccessPp)
      ])),
      ...table(["Assumed missing baseline success", "Missing treatment success must exceed", "Tipping point"], attrition.success.sensitivity.tippingPoints.map((point) => [
        number(point.baselineMissingSuccessRate), number(point.treatmentMissingSuccessRateMustExceed), point.status
      ])),
      ...table(["Arm", "Observed both token terms / planned cells", "Uncached gaps", "Cached gaps", "Producer-estimated cells"], attrition.tokenCensoring.perArm.map((arm) => [
        arm.arm, `${arm.observedBothCells} / ${arm.plannedCells}`, arm.missingUncachedCells.length, arm.missingCachedCells.length, arm.estimatedCells.length
      ])),
      `Token support: ${attrition.tokenCensoring.support}. ${attrition.tokenCensoring.tokenCaps ? `Operator cap: uncached ${number(attrition.tokenCensoring.tokenCaps.uncachedKtok)} kTokens; cached ${number(attrition.tokenCensoring.tokenCaps.cachedKtok)} kTokens per cell. Reason: ${escape(attrition.tokenCensoring.tokenCaps.reason)}.` : "Unobserved nonnegative usage has no invented finite upper limit."}`, "",
      ...table(["Planned-population sensitivity", "Identification range"], [
        ["Δ uncached kTokens", bounds(attrition.tokenCensoring.deltaKtokUncached)],
        ["Δ cached kTokens", bounds(attrition.tokenCensoring.deltaKtokCached)],
        ["Frozen-weight utility sensitivity", bounds(attrition.tokenCensoring.plannedFrozenWeightUtility)]
      ]),
      "**The sensitivity range never becomes headline U or promotion evidence.** Named missing coordinates and per-task bounds are retained in the JSON.", "",
      "### Observed economics and operator valuations", "",
      "Dollars are recorded provider spend, with missing or incompletely observed retry cost withheld. Duration is agent execution time, including recorded retries, not setup-inclusive wall time. Context overhead is estimated first-turn injected tokens, not a provider billing count.", "",
      ...table(["Metric", "Unit", "Paired tasks", "Treatment", "Baseline", "Δ", "Pointwise 90% CI", "Coverage"], Object.entries(economics.metrics).map(([axis, metric]) => [
        axis, metric.unit, metric.taskIds.length, number(metric.treatmentMean, 5), number(metric.baselineMean, 5), number(metric.delta, 5), ci(metric.ci90, 5), metric.evidence
      ])),
      `Joint four-axis cohort: ${economics.cohort.jointTaskIds.length} tasks; ${economics.cohort.jointExcludedTaskIds.length} excluded scored tasks. Planned execution complete: ${economics.cohort.planComplete}. Individual metric rows may use different named cohorts; joint decisions use one shared cohort.`, "",
      `Pareto point: **${economics.pareto.point}**. Uncertainty: **${economics.pareto.uncertainty}**.`, "",
      ...table(["Joint axis", "Δ", "Simultaneous nominal 90% interval"], Object.keys(economics.pareto.deltas).map((key) => {
        const axis = key as keyof typeof economics.pareto.deltas;
        return [axis, number(economics.pareto.deltas[axis], 5), ci(economics.pareto.simultaneousCi90[axis], 5)];
      })),
      ...economics.pareto.reasons.map((reason) => `- ${escape(reason)}`), "",
      "Net value per task = success-rate lift × value of one additional success − observed dollar-cost delta − time delta × time value − injected-context delta × optional context penalty. The context penalty is nonbilling and may double-count costs if chosen carelessly.", "",
      `Valuation source: ${economics.valuationSource}. Defaults are illustrative preferences, not current prices. The grid conclusion applies only to the displayed points.`, "",
      ...table(["Valuation", "$/success", "$/second", "$/context kToken", "Net $/task", "Simultaneous nominal 90% CI", "Evidence"], economics.valuations.map((row) => [
        row.valuation.id, row.valuation.successValueUsd, row.valuation.latencyValueUsdPerSecond, row.valuation.contextValueUsdPerKtok,
        number(row.netValueUsdPerTask, 5), ci(row.simultaneousCi90, 5), row.conclusion
      ])),
      ...table(["Valuation", "Advantage condition", "Break-even $/success", "Threshold interval", "Uncertainty"], economics.valuations.map((row) => [
        row.valuation.id, row.breakEven.advantageWhen, number(row.breakEven.thresholdUsdPerSuccess, 5), ci(row.breakEven.thresholdCi90, 5), row.breakEven.uncertainty
      ])),
      `Grid points: **${economics.sensitivity.point}**. Grid uncertainty: **${economics.sensitivity.uncertainty}**. Equality at a break-even threshold is a tie.`, "",
      ...economics.sensitivity.reasons.map((reason) => `- ${escape(reason)}`), "",
      ...economics.notes.map((note) => `- ${escape(note)}`), ""
    );
  }
  output.push("## Interpretation limits", "", ...report.limitations.map((limit) => `- ${escape(limit)}`), "");
  return output.join("\n");
}
