import { check, hash, PROMOTION_ENABLED, REGISTERED_SPEC_HASH, THRESHOLDS, trusted } from "./contract.js";
import type { Answer, Cell, Draw, Family, Run, Spec } from "./contract.js";
import { uncertaintyBand } from "./calibration.js";
import type { CalRow, ValidatedCalibration } from "./calibration.js";
import { bootstrap, latency, mean, ndcg, rankingBaselines, recall, reliability, riskCoverage, variance } from "./statistics.js";
import { hasEgressViolation } from "./plan.js";
import { validateRun } from "./runner.js";
import { validateResponse } from "./transport.js";

const relevant = (a: Answer, binary = false): number => a.type === "noul" ? a.noul : a.type === "score" ? Object.entries(a.probabilities).filter(([k]) => Number(k) >= (binary ? 2 : 1)).reduce((sum, [, v]) => sum + v, 0) : 1 - (a.probabilities.__none ?? 0);
export function observed(c: Cell, d: Draw | undefined) {
  if (!d || d.status !== "ok" || d.answeredModel !== c.request.model) return null;
  const response = validateResponse(c.request, d.raw), selection = response.answers.select;
  const values = c.presentationOrder.map(id => ({ id, score: selection?.type === "choice" ? selection.probabilities[id]! :
    response.answers[id]!.type === "score" ? (response.answers[id]! as Extract<Answer, { type: "score" }>).score : relevant(response.answers[id]!) }));
  values.sort((a, b) => b.score - a.score); // Stable ties preserve presentation, not fixture or gold order.
  return { response, order: values.map(v => v.id), none: selection?.type === "choice" ? selection.probabilities.__none! : relevant(response.answers.__none!),
    binary: c.scenario.candidates.length === 1 ? selection?.type === "choice" ? relevant(selection) : relevant(response.answers[c.presentationOrder[0]!]!, true) : null };
}
export function probabilityRows(c: Cell, d: Draw, wordingHash: string, mode: Run["mode"]): CalRow[] {
  check(d.repeat === 0, "probability labels: first draw only, not repeated evidence");
  const o = observed(c, d); if (!o || !c.scenario.candidates.every(x => trusted(x.label))) return [];
  const s = c.scenario, base = { workspaceId: s.workspaceId, groupId: s.groupId, primitive: c.shape,
    model: o.response.model, split: s.split, adjudicated: true, wordingHash, mode };
  const questionHash = hash({ question: s.question[c.language], language: c.language, shape: c.shape, wordingHash });
  const row = (id: string, p: number, y: boolean, event: string): CalRow => ({ ...base, questionHash,
    itemId: `${s.id}:${c.language}:${c.shape}:${id}`, p, y: y ? 1 : 0, event });
  if (c.shape === "choice") {
    if (s.candidates.length === 1) return [row("binary", o.binary!, s.candidates[0]!.label.value! > 0, "candidate-relevant")];
    const a = o.response.answers.select as Extract<Answer, { type: "choice" }>;
    const best = Math.max(...s.candidates.map(c => c.label.value!));
    return [row("selected", a.probabilities[a.choice]!, a.choice === "__none" ? best === 0 :
      best > 0 && s.candidates.find(c => c.id === a.choice)!.label.value === best, "selected-best")];
  }
  return s.candidates.map(candidate => row(candidate.id, relevant(o.response.answers[candidate.id]!, s.candidates.length === 1), candidate.label.value! > 0, "candidate-relevant"));
}
export function analyse(input: Run, spec: Spec, calibrations: readonly ValidatedCalibration[] = []) {
  const run = validateRun(input, input.workspaceId), p = run.plan;
  check(hash(spec) === p.specHash, "analysis: preregistration hash mismatch");
  const egressViolation = hasEgressViolation(p);
  const calibrationLeakage = calibrations.some(a => p.cells.some(c =>
    a.map.trainingGroups.includes(c.scenario.groupId) || a.validationGroups.includes(c.scenario.groupId)));
  const modelCounts: Record<string, number> = {}, requestedCounts: Record<string, number> = {};
  for (const d of run.draws) {
    requestedCounts[d.requestedModel] = (requestedCounts[d.requestedModel] ?? 0) + 1;
    if (d.answeredModel !== null) modelCounts[d.answeredModel] = (modelCounts[d.answeredModel] ?? 0) + 1;
  }
  const mismatch = run.draws.some(d => d.answeredModel !== null && d.answeredModel !== p.model), mixedModels = Object.keys(modelCounts).length > 1;
  const warnings = ["OFFLINE ONLY: this report cannot promote any arm."];
  if (mixedModels) warnings.push("INVALID COMBINED RUN: MORE THAN ONE ANSWERED MODEL VERSION. Separate versions and collect a fresh pinned run.");
  if (mismatch) warnings.push("REQUESTED/ANSWERED MODEL MISMATCH: affected draws fall back to incumbent; no calibrated evidence.");
  if (run.mode === "fake") warnings.push("SCHEMA FAKE: numbers test plumbing, not Jev quality, price or latency.");
  const probabilities: CalRow[] = [], confidence: Record<string, number[]> = { choice: [], score: [] }, decisiveness: number[] = [];
  const items = p.cells.map((c, cellIndex) => {
    const draws = run.draws.filter(d => d.cellIndex === cellIndex), first = draws.find(d => d.repeat === 0), o = observed(c, first);
    const s = c.scenario, gold = s.candidates.every(x => trusted(x.label)), grades = Object.fromEntries(s.candidates.map(x => [x.id, x.label.value ?? 0]));
    const baseline = gold ? rankingBaselines(s.candidates.map(x => x.id), c.presentationOrder, s.incumbent.order, grades, p.seed) : null;
    const order = o?.order ?? s.incumbent.order, score = gold ? ndcg(order, grades) : null;
    const featureValues = new Map<string, { values: number[]; labels: string[] }>();
    for (const d of draws) {
      const sample = observed(c, d); if (!sample) continue;
      for (const [question, answer] of Object.entries(sample.response.answers)) {
        if (answer.type === "noul") decisiveness.push(Math.abs(2 * answer.noul - 1)); else confidence[answer.type]!.push(answer.confidence);
        const features = answer.type === "choice" ? Object.entries(answer.probabilities).map(([key, value]) => [`${question}.${key}`, value] as const) : [[question, relevant(answer, s.candidates.length === 1)] as const];
        for (const [key, value] of features) {
          const f = featureValues.get(key) ?? { values: [], labels: [] }; f.values.push(value);
          if (answer.type === "choice") f.labels.push(answer.choice); featureValues.set(key, f);
        }
      }
    }
    const variability = Object.fromEntries([...featureValues].map(([key, v]) => [key, variance(v.values, THRESHOLDS, p.repeats, v.labels, spec.alpha)]));
    if (first) probabilities.push(...probabilityRows(c, first, p.wordingHash, run.mode));
    const conflictDemotions = gold ? s.candidates.filter(x => x.protect && order.indexOf(x.id) > s.incumbent.order.indexOf(x.id)).map(x => x.id) : [];
    return { id: s.id, groupId: s.groupId, family: s.family, seam: s.seam, tags: s.tags, language: c.language, shape: c.shape,
      gold, baseline, ndcg: score, recallAt10: gold ? recall(order, grades, 10) : null,
      deltaPresentation: score !== null && baseline?.presentationNdcg !== null && baseline ? score - baseline.presentationNdcg : null,
      deltaIncumbent: score !== null && baseline?.incumbentNdcg !== null && baseline ? score - baseline.incumbentNdcg : null,
      nullExitCorrect: gold && baseline?.nullShortlist ? o ? o.none >= .5 : null : null,
      fallback: o === null, latency: latency(draws, p.hardBudgetMs, spec.hotPathBudgetMs), variability, conflictDemotions,
      incumbentSource: s.incumbent.source, incumbentPositive: s.incumbent.positive, binary: o?.binary ?? null,
      binaryGold: gold && s.candidates.length === 1 ? (s.candidates[0]!.label.value! > 0 ? 1 : 0) : null };
  });
  const interval = (rows: { groupId: string; value: number }[], min = 30) => bootstrap(rows, p.seed, spec.bootstrapResamples, spec.alpha / 6, min);
  const languages = (["choice", "score", "noul"] as const).map(shape => {
    const paired = items.filter(x => x.shape === shape && x.language === "en").flatMap(en => {
      const tr = items.find(x => x.id === en.id && x.shape === shape && x.language === "tr");
      const metric = (x: typeof en) => x.ndcg ?? (x.nullExitCorrect === null ? null : Number(x.nullExitCorrect));
      const a = metric(en), b = tr ? metric(tr) : null;
      return a === null || b === null ? [] : [{ groupId: en.groupId, value: b - a, tags: en.tags, nullShortlist: en.baseline?.nullShortlist === true }];
    });
    return { shape, metric: "TR minus EN nDCG; null-only items use null-exit accuracy, reported separately below",
      // Do not mix units in the headline: ordering and null-exit get separate intervals.
      ordering: interval(paired.filter(x => !x.nullShortlist), spec.minPairedLanguageGroups),
      nullExit: interval(paired.filter(x => x.nullShortlist), spec.minPairedLanguageGroups),
      excludedPairs: items.filter(x => x.shape === shape && x.language === "en").length - paired.length,
      tags: [...new Set(paired.flatMap(x => x.tags))].map(tag => ({ tag, ordering: interval(paired.filter(x => x.tags.includes(tag) && !x.nullShortlist), spec.minPairedLanguageGroups), nullExit: interval(paired.filter(x => x.tags.includes(tag) && x.nullShortlist), spec.minPairedLanguageGroups) })),
      interpretation: "Tags compare different SETS OF ITEMS, not writing styles; fallback/missingness is shown per item. Public development intervals are descriptive, not population certificates." };
  });
  const calibration = [...new Set(probabilities.map(r => `${r.primitive}:${r.event}`))].map(key => {
    const rows = probabilities.filter(r => `${r.primitive}:${r.event}` === key);
    return { key, diagnosticOnly: run.mode === "fake", ...reliability(rows, p.seed, 10, spec.alpha) };
  });
  const operatingPoints = (Object.keys(spec.families) as Family[]).flatMap(family => (["choice", "score", "noul"] as const).flatMap(shape => (["en", "tr"] as const).flatMap(language => THRESHOLDS.map(threshold => {
    const rows = items.filter(i => i.family === family && i.shape === shape && i.language === language && i.binaryGold !== null && typeof i.incumbentPositive === "boolean").flatMap(i => {
      const fallback = [{ groupId: i.groupId, p: .5, halfWidth: 1, y: i.binaryGold! as 0 | 1, incumbent: i.incumbentPositive as boolean }];
      const r = probabilities.find(r => r.itemId.startsWith(`${i.id}:${i.language}:${i.shape}:`)); if (!r || i.binary === null) return fallback;
      const artifact = calibrations.find(a => a.map.workspaceId === r.workspaceId && a.map.model === r.model && a.map.primitive === r.primitive &&
        a.map.event === r.event && a.map.wordingHash === r.wordingHash && (a.map.questionHash === null || a.map.questionHash === r.questionHash));
      if (!artifact || artifact.map.trainingGroups.includes(i.groupId) || artifact.validationGroups.includes(i.groupId)) return fallback;
      const feature = i.shape === "choice" ? "select.__none" : Object.keys(i.variability).find(k => k !== "__none");
      // Choice binary probability is 1-p(none), so reflect its threshold.
      const v = feature ? i.variability[feature] : undefined;
      const t = i.shape === "choice" ? 1 - threshold : threshold;
      const half = v?.thresholds.find(v => Math.abs(v.threshold - t) < 1e-9)?.minoritySideHalfWidth;
      if (half === undefined || v!.n !== p.repeats) return fallback;
      const band = uncertaintyBand(i.binary!, half, artifact, r);
      return [{ groupId: i.groupId, p: band.p, halfWidth: band.halfWidth, y: i.binaryGold! as 0 | 1, incumbent: i.incumbentPositive as boolean }];
    });
    const rule = spec.families[family], result = riskCoverage(rows, threshold, rule.falsePositiveCost, rule.falseNegativeCost, spec.alpha / 6);
    return { family, shape, language, ...result, costLift: interval(result.gainRows, rule.minGroups), diagnosticOnly: true };
  }))));
  const families = (Object.keys(spec.families) as Family[]).map(family => {
    const rows = items.filter(i => i.family === family), rule = spec.families[family], groups = new Set(rows.filter(i => i.gold).map(i => i.groupId)).size;
    const familyLatency = latency(run.draws.filter(d => p.cells[d.cellIndex]!.scenario.family === family), p.hardBudgetMs, spec.hotPathBudgetMs);
    const kills = [egressViolation ? "egress-violation" : "", calibrationLeakage ? "heldout-leakage" : "", mismatch ? "model-mismatch" : "", mixedModels ? "mixed-models" : "",
      rows.some(i => i.conflictDemotions.length) ? "conflict-regression" : "", rows.some(i => !i.gold) ? "unadjudicated-labels" : ""].filter(Boolean);
    const comparisons = (["choice", "score", "noul"] as const).flatMap(shape => (["en", "tr"] as const).map(language => {
      const subset = rows.filter(i => i.shape === shape && i.language === language && i.deltaIncumbent !== null);
      return { shape, language, lift: interval(subset.map(i => ({ groupId: i.groupId, value: i.deltaIncumbent! })), rule.minGroups) };
    }));
    const reasons = [...kills, ...(calibrationLeakage ? ["calibration-evaluation-leakage"] : []), ...(!run.completed ? ["incomplete-run"] : []), ...(run.mode === "fake" ? ["schema-fake"] : []),
      ...(p.split !== "heldout" ? ["not-sealed-confirmation"] : []), ...(p.repeats < spec.repeatK ? ["insufficient-variance-repeats"] : []), ...(groups < rule.minGroups ? ["insufficient-independent-groups"] : []),
      ...(rows.some(i => i.incumbentSource === "fixture") ? ["incumbent-not-replayed"] : []),
      ...(rows.some(i => i.incumbentPositive === "unknown") ? ["unknown-incumbent-no-cost-contract"] : []),
      ...((familyLatency.failureRate ?? 1) > rule.maxFailureRate ? ["failure-rate"] : [])];
    // This batch intentionally lacks a promotion capability. Readiness is family-specific, not a winner selected from six exploratory arms.
    if (!comparisons.every(c => c.lift.lo !== null && c.lift.lo > rule.minLiftLo)) reasons.push("no-confirmed-incumbent-lift");
    if (!operatingPoints.some(o => o.family === family && o.coverage !== null && o.coverage >= rule.minCoverage && o.addedRiskUpper !== null && o.addedRiskUpper <= rule.maxRiskUpper)) reasons.push("risk-coverage-unproven");
    reasons.push("operator-frozen-operating-point-and-shadow-confirmation-required");
    return { family, groups, latency: familyLatency, criteria: rule, comparisons, kills, verdict: kills.length ? "NO_GO" : "INSUFFICIENT_EVIDENCE", reasons };
  });
  const classificationReplay = (["choice", "score", "noul"] as const).flatMap(shape => (["en", "tr"] as const).flatMap(language => THRESHOLDS.map(threshold => {
    const rows = items.filter(i => i.seam === "J6" && i.shape === shape && i.language === language && i.binaryGold !== null);
    const annotated = rows.filter(i => i.binary !== null && i.binary >= threshold);
    return { shape, language, threshold, n: rows.length, independentGroups: new Set(rows.map(i => i.groupId)).size,
      incumbentUnknown: rows.filter(i => i.incumbentPositive === "unknown").length, incumbentAccuracy: null,
      addedReviewAnnotations: annotated.length, stillUnknown: rows.length - annotated.length,
      coverage: rows.length ? annotated.length / rows.length : null,
      accuracyOnAnnotations: mean(annotated.map(i => i.binaryGold === 1 ? 1 : 0)),
      falseAnnotations: annotated.filter(i => i.binaryGold === 0).length,
      interpretation: "Raw-score exploratory replay only: unknown is abstention, never a negative. Negative/failed draws add nothing. Operating-point promotion additionally requires calibrated risk evidence." };
  })));
  const validResponses = run.draws.filter(d => d.status === "ok").map(d => validateResponse(p.cells[d.cellIndex]!.request, d.raw));
  return { version: "jev.analysis.v1", runId: run.runId, workspaceId: p.workspaceId, planHash: p.planHash, specHash: p.specHash, registeredSpec: p.specHash === REGISTERED_SPEC_HASH,
    codeVersion: p.codeVersion, tuningVersion: p.tuningVersion, wordingHash: p.wordingHash, mode: run.mode, split: p.split,
    promotionEnabled: PROMOTION_ENABLED, requestedCounts, answeredCounts: modelCounts, mismatch, mixedModels, warnings,
    latency: latency(run.draws, p.hardBudgetMs, spec.hotPathBudgetMs),
    usage: { observedInputTokens: validResponses.reduce((sum, r) => sum + r.usage.input_tokens, 0), missingAttempts: run.draws.length - validResponses.length,
      totalUsd: run.mode === "live" && !mismatch && !mixedModels && validResponses.length === run.draws.length ? validResponses.reduce((sum, r) => sum + r.usage.input_tokens, 0) / 1e6 * spec.priceUsdPerMillionInputTokens : null },
    confidence: { choice: { n: confidence.choice!.length, mean: mean(confidence.choice!) }, score: { n: confidence.score!.length, mean: mean(confidence.score!) } },
    noulDecisiveness: { n: decisiveness.length, mean: mean(decisiveness), definition: "abs(2p-1), NOT confidence or correctness" },
    extraFields: [...new Set(validResponses.flatMap(r => r.extras))], classificationReplay, items, languages, probabilities, calibration, operatingPoints, families };
}
