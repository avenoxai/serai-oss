/** Stricter observations alongside the frozen L0 reward; never a promotion certificate.
 * weightedEvidence: did any executed scorer carry composite weight (scorers/index.ts)?
 * INSUFFICIENT_COVERAGE: did the corpus score any non-known-gap task (runner.ts)?
 * INSUFFICIENT_EVIDENCE: did this task/arm adjudicate its decision-lens obligations?
 * Zero-weight exclusions remain hard evidence; they cannot alone turn the frozen
 * zero-weight composite placeholder into a measured score.
 */
import { scorerWeight } from "./scorers/index.js";
import { readinessPropertyEligibility } from "./context-readiness-offline.js";
import { CYCLE_COMPARATOR_EXIT_CODES } from "./comparator.js";
import { BENCH_DEFAULT_MIN_SCORE, type BenchScenario, type BenchScenarioResult } from "./types.js";

export type OfflineAcceptance = "PASS" | "KNOWN_GAP" | "INSUFFICIENT_EVIDENCE" | "OBSERVED_FAILURE";
export interface OfflineAdmission {
  acceptance: OfflineAcceptance;
  weightedEvidence: boolean;
  assertedScorers: string[];
  missingEvidence: string[];
  failures: string[];
}

/** The task's decision lens determines its obligation. Empty hint expectations are
 * real negative assertions; absent expectations and vacuous mustInclude are not. */
export function observeOfflineAdmission(
  scenario: BenchScenario,
  result: BenchScenarioResult,
  boundaryFailures: readonly string[] = []
): OfflineAdmission {
  const failures = [...boundaryFailures];
  const missingEvidence: string[] = [];
  const assertedScorers: string[] = [];
  const counts = new Map<string, number>();
  for (const score of result.scorerResults) {
    counts.set(score.scorer, (counts.get(score.scorer) ?? 0) + 1);
    if (!Number.isFinite(score.score) || score.score < 0 || score.score > 1) failures.push(`invalid-score:${score.scorer}`);
    if (score.violations.length) failures.push(`violation:${score.scorer}`);
    if (scorerWeight(score) <= 0 && (score.scorer !== "mustNotInclude" || score.detail?.skipped === true)) continue;
    const labels = scenario.labels;
    const asserted = score.scorer === "mustInclude" ? Boolean(labels.mustInclude?.length)
      : score.scorer === "mustNotInclude" ? Boolean(labels.mustNotInclude?.length)
      : score.scorer === "ndcg" ? Boolean(labels.graded?.some(label => label.kind === "retrieval-item" && label.grade > 0))
      : score.scorer === "skillHints" ? Array.isArray(labels.expectedSkillHints)
      : score.scorer === "toolHints" ? Array.isArray(labels.expectedToolHints)
      : score.scorer === "stability" ? typeof score.detail?.stable === "boolean"
      : score.scorer === "tokenBudget" ? typeof score.detail?.actual === "number" && Number.isFinite(score.detail.actual)
        && score.detail.actual >= 0 && typeof score.detail.ceiling === "number" && Number.isFinite(score.detail.ceiling)
        && score.detail.ceiling >= 0
      : false;
    if (asserted) assertedScorers.push(score.scorer);
    if (score.scorer === "stability" && score.detail?.stable === false) failures.push("observed-instability");
    if (score.scorer === "tokenBudget" && asserted && (score.detail!.actual as number) > (score.detail!.ceiling as number)) {
      failures.push("observed-token-budget-overrun");
    }
  }
  if (result.scenarioId !== scenario.scenarioId || result.decision !== scenario.decision) failures.push("scenario-identity-mismatch");
  for (const [scorer, count] of counts) if (count !== 1) failures.push(`duplicate-scorer:${scorer}`);
  const minScore = scenario.minScore ?? BENCH_DEFAULT_MIN_SCORE;
  if (!Number.isFinite(minScore) || minScore < 0 || minScore > 1) failures.push("invalid-minimum-score");
  if (!Number.isFinite(result.composite) || result.composite < 0 || result.composite > 1) failures.push("invalid-composite");
  else if (result.composite < minScore) failures.push("composite-below-frozen-minimum");

  const membershipAsserted = assertedScorers.includes("mustInclude") || assertedScorers.includes("mustNotInclude");
  const requireScorer = (scorer: string, alternative = false, label = scorer) => {
    if (!assertedScorers.includes(scorer) && !alternative) missingEvidence.push(`unobserved-obligation:${label}`);
  };
  if (!result.weightedEvidence) missingEvidence.push("unweighted-composite");
  switch (scenario.decision) {
    case "retrieval.rank": requireScorer("ndcg", membershipAsserted, "ranking-evidence"); break;
    case "hints.skills": requireScorer("skillHints", membershipAsserted, "skill-hint-evidence"); break;
    case "hints.tools": requireScorer("toolHints", membershipAsserted, "tool-hint-evidence"); break;
    case "frame.compile": requireScorer("stability"); requireScorer("tokenBudget", !readinessPropertyEligibility(scenario).budget); break;
    case "render.stability": requireScorer("stability"); break;
    case "digest.delta":
      if (!membershipAsserted) missingEvidence.push("unobserved-obligation:digest-assertion");
      break;
    default: missingEvidence.push("unknown-decision");
  }
  // Every declared membership assertion must actually run, including zero-weight
  // exclusions. A successful unrelated scorer cannot substitute for it.
  if (scenario.labels.mustInclude?.length) requireScorer("mustInclude");
  if (scenario.labels.mustNotInclude?.length) requireScorer("mustNotInclude");

  return {
    acceptance: failures.length ? "OBSERVED_FAILURE" : missingEvidence.length ? "INSUFFICIENT_EVIDENCE"
      : scenario.knownGap ? "KNOWN_GAP" : "PASS",
    weightedEvidence: result.weightedEvidence,
    assertedScorers: [...new Set(assertedScorers)].sort(),
    missingEvidence: [...new Set(missingEvidence)].sort(),
    failures: [...new Set(failures)].sort()
  };
}

/** Red dominates missing evidence. This status certifies only offline assertions. */
export function summarizeOfflineAdmission(observations: readonly OfflineAdmission[]) {
  const counts = { PASS: 0, KNOWN_GAP: 0, INSUFFICIENT_EVIDENCE: 0, OBSERVED_FAILURE: 0 };
  for (const observation of observations) {
    if (!Object.hasOwn(counts, observation.acceptance)) throw new Error("Invalid offline admission status.");
    counts[observation.acceptance]++;
  }
  const status = counts.OBSERVED_FAILURE ? "FAIL" as const
    : !observations.length || counts.INSUFFICIENT_EVIDENCE || counts.PASS === 0 ? "UNKNOWN" as const : "PASS" as const;
  return { status, counts, modelBenefit: "UNKNOWN" as const, promotionEligible: false as const };
}

export function offlineAdmissionExitCode(status: "PASS" | "FAIL" | "UNKNOWN"): number {
  return status === "PASS" ? 0 : status === "FAIL" ? 1 : CYCLE_COMPARATOR_EXIT_CODES["insufficient-data"];
}
