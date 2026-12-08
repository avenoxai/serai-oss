import type { BenchGradedRef, BenchScorer, BenchScorerResult, BenchViolation } from "../types.js";

function gain(grade: number): number {
  return 2 ** grade - 1;
}

function discount(rankIndex: number): number {
  return Math.log2(rankIndex + 2);
}

function dcg(grades: number[]): number {
  return grades.reduce((sum, grade, index) => sum + gain(grade) / discount(index), 0);
}

function gradeForItem(labels: BenchGradedRef[], item: { sourceId: string; sourceKind: string }): number {
  const matches = labels.filter((label) =>
    label.kind === "retrieval-item" &&
    label.ref === item.sourceId &&
    (label.sourceKind === undefined || label.sourceKind === item.sourceKind)
  );
  return Math.max(0, ...matches.map((label) => label.grade));
}

export const ndcg: BenchScorer = (ctx) => {
  const allLabels = ctx.scenario.labels.graded;
  if (allLabels === undefined) {
    return {
      scorer: "ndcg",
      score: 1,
      violations: [],
      detail: { skipped: true }
    } satisfies BenchScorerResult;
  }

  // loadCorpus admits only grades 0..3, but a scenario built in code can carry any number. A NaN or
  // infinite grade on a retrieval-item label turns the gain, and with it nDCG@5, into NaN or a
  // silent 0. Such a label is left out of the actual grades, the ideal set and recall alike (dropping
  // it from one side only would skew the ratio), and is reported as a violation so it cannot pass
  // unnoticed.
  const unusableLabels = allLabels.filter((label) => label.kind === "retrieval-item" && !Number.isFinite(label.grade));
  const labels = allLabels.filter((label) => !unusableLabels.includes(label));

  // actualGrades only scores retrieval-item labels (gradeForItem filters on kind). The ideal set
  // must use the SAME kind, or a graded label of another kind (skill-hint, tool-hint, ...) inflates
  // idealDcg while it can never appear in actualGrades, silently deflating nDCG@5.
  const retrievalLabels = labels.filter((label) => label.kind === "retrieval-item");
  const actualGrades = ctx.frame.retrieval.items.slice(0, 5).map((item) => gradeForItem(labels, item));
  const idealGrades = retrievalLabels.map((label) => label.grade).sort((a, b) => b - a).slice(0, 5);
  const idealDcg = dcg(idealGrades);
  const ndcg5 = idealDcg === 0 ? 1 : dcg(actualGrades) / idealDcg;

  // recall@10's denominator must likewise count only retrieval-item relevants — a non-retrieval
  // graded label can never be "found" among retrieval items, so it would deflate recall.
  const relevantRefs = retrievalLabels.filter((label) => label.grade >= 2);
  const top10 = ctx.frame.retrieval.items.slice(0, 10);
  const foundRelevant = relevantRefs.filter((label) =>
    top10.some((item) =>
      label.kind === "retrieval-item" &&
      label.ref === item.sourceId &&
      (label.sourceKind === undefined || label.sourceKind === item.sourceKind)
    )
  );
  const recall10 = relevantRefs.length === 0 ? 1 : foundRelevant.length / relevantRefs.length;

  // Empty-retrieval blind spot: when the scenario HAS relevant graded records but the frame returned
  // ZERO retrieval items, ndcg5/recall10 already collapse to 0 — but a 0 just gets weight-averaged
  // into the composite and can hide. Emit a hard violation so a silently empty/degraded semantic arm
  // (the live pgvector-RPC timeout / embed-429 keyword fallback) fails loudly instead of merely
  // scoring low. A non-empty-but-poorly-ranked retrieval stays graduated (no violation) — that is
  // exactly what the ndcg5 score is for.
  const violations: BenchViolation[] =
    relevantRefs.length > 0 && ctx.frame.retrieval.items.length === 0
      ? [{
          scenarioId: ctx.scenario.scenarioId,
          scorer: "ndcg",
          message: `retrieval returned 0 items despite ${relevantRefs.length} relevant graded record(s) — the semantic arm is empty or degraded`
        }]
      : [];
  if (unusableLabels.length > 0) {
    violations.push({
      scenarioId: ctx.scenario.scenarioId,
      scorer: "ndcg",
      message: `${unusableLabels.length} graded retrieval-item label(s) carry a non-finite grade and were not scored`
    });
  }

  return {
    scorer: "ndcg",
    score: ndcg5,
    violations,
    detail: { ndcg5, recall10 }
  } satisfies BenchScorerResult;
};
