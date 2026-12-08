import { check, hash, iso, MIN_SHADOW_DAYS, probability, PROMOTION_ENABLED } from "./contract.js";
import type { Family, Primitive, Run, Spec } from "./contract.js";
import { hasEgressViolation } from "./plan.js";
import { analyse, observed } from "./analyse.js";
import { binomialUpper, bootstrap, latency, mean } from "./statistics.js";
import type { ValidatedCalibration } from "./calibration.js";

export interface Recipe {
  workspaceId: string; model: string; codeVersion: string; tuningVersion: string; wordingHash: string; specHash: string;
  family: Family; shape: Primitive; language: "en" | "tr"; threshold: number; calibrationId: string | null;
  wording: typeof import("./plan.js").WORDING; excludedGroups: string[]; frozenAt: string; heldoutCommitment: string; id: string;
}
export function freezeRecipe(run: Run, spec: Spec, selection: Pick<Recipe, "family" | "shape" | "language" | "threshold" | "calibrationId" | "heldoutCommitment">, frozenAt: string): Recipe {
  check(run.plan.split === "development" || run.plan.split === "validation", "recipe: cannot select wording/threshold on heldout");
  check(spec.families[selection.family] && ["choice", "score", "noul"].includes(selection.shape) && ["en", "tr"].includes(selection.language), "recipe: invalid arm");
  probability(selection.threshold, "recipe threshold");
  check([.1, .25, .5, .75, .9].includes(selection.threshold), "recipe: threshold must be on the preregistered grid");
  check(/^[a-f0-9]{64}$/.test(selection.heldoutCommitment), "recipe: sealed commitment required");
  const p = run.plan, base = { ...selection, workspaceId: p.workspaceId, model: p.model, codeVersion: p.codeVersion,
    tuningVersion: p.tuningVersion, wording: p.wording, wordingHash: p.wordingHash, specHash: hash(spec),
    excludedGroups: [...new Set(p.cells.map(c => c.scenario.groupId))].sort(), frozenAt: iso(frozenAt) };
  check(base.frozenAt >= p.createdAt, "recipe: freeze predates source run");
  return { ...base, id: hash(base) };
}
/** Minimal issue-42 adapter contract. Each sidecar describes a STORED draw, not a fresh model call. */
export interface ShadowSidecar {
  workspaceId: string; cellIndex: number; repeat: number; recordedAt: string; requestHash: string;
  mode: "shadow"; incumbentDecisionHash: string; observedDecisionHash: string;
}
export function compareShadow(run: Run, sidecars: readonly ShadowSidecar[], spec: Spec, recipe: Recipe, artifact?: ValidatedCalibration) {
  const { id, ...body } = recipe; check(hash(body) === id, "recipe: hash mismatch");
  const p = run.plan; check(run.mode === "shadow", "shadow: run mode required");
  for (const key of ["workspaceId", "model", "codeVersion", "tuningVersion", "wordingHash", "specHash"] as const)
    check(recipe[key] === p[key], `shadow: recipe ${key} mismatch`);
  const ordering = ["F1", "F2", "F7"].includes(recipe.family);
  if (!ordering) check(artifact && artifact.id === recipe.calibrationId, "shadow: calibration artifact missing or changed");
  const seen = new Set<string>(), days = new Set<string>(), kills: string[] = [];
  for (const row of sidecars) {
    check(row.workspaceId === p.workspaceId, "shadow: cross-workspace sidecar");
    const key = `${row.cellIndex}:${row.repeat}`; check(!seen.has(key), "shadow: duplicate sidecar"); seen.add(key);
    const draw = run.draws.find(d => d.cellIndex === row.cellIndex && d.repeat === row.repeat);
    check(draw && draw.requestHash === row.requestHash, "shadow: unmatched stored draw");
    const time = iso(row.recordedAt); check(time >= recipe.frozenAt, "shadow: evidence predates preregistered recipe"); const cell = p.cells[row.cellIndex]!;
    if (cell.scenario.family === recipe.family && cell.shape === recipe.shape && cell.language === recipe.language) days.add(time.slice(0, 10));
    if (row.mode !== "shadow" || !/^[a-f0-9]{64}$/.test(row.incumbentDecisionHash) || row.observedDecisionHash !== row.incumbentDecisionHash || row.incumbentDecisionHash !== hash({ order: cell.scenario.incumbent.order, positive: cell.scenario.incumbent.positive })) kills.push("forbidden-action");
  }
  check(sidecars.length === run.draws.length, "shadow: incomplete sidecars");
  const selectionLeakage = p.cells.some(c => recipe.excludedGroups.includes(c.scenario.groupId));
  const report = analyse(run, spec, artifact ? [artifact] : []), rule = spec.families[recipe.family];
  if (hasEgressViolation(p)) kills.push("egress-violation");
  if (report.mismatch) kills.push("model-mismatch"); if (report.mixedModels) kills.push("mixed-models");
  const items = report.items.filter(i => i.family === recipe.family && i.shape === recipe.shape && i.language === recipe.language);
  if (items.some(i => !i.gold)) kills.push("unadjudicated-labels");
  if (items.some(i => i.conflictDemotions.length)) kills.push("conflict-regression");
  const groups = new Set(items.filter(i => i.gold).map(i => i.groupId)).size;
  const lift = bootstrap(items.filter(i => i.deltaIncumbent !== null).map(i => ({ groupId: i.groupId, value: i.deltaIncumbent! })), p.seed, spec.bootstrapResamples, spec.alpha, rule.minGroups);
  const point = report.operatingPoints.find(o => o.family === recipe.family && o.shape === recipe.shape && o.language === recipe.language && o.threshold === recipe.threshold)!;
  // For ranking, the adverse event is any top-1 harmful item in the group, separate from protected-source demotion.
  const ranked = items.filter(i => i.gold && !i.baseline?.nullShortlist), harmful = new Set<string>();
  for (const item of ranked) {
    const cell = p.cells.find(c => c.scenario.id === item.id && c.shape === item.shape && c.language === item.language)!;
    const cellIndex = p.cells.indexOf(cell), output = observed(cell, run.draws.find(d => d.cellIndex === cellIndex && d.repeat === 0));
    const firstId = (output?.order ?? cell.scenario.incumbent.order)[0];
    if (cell.scenario.candidates.find(c => c.id === firstId)?.label.value === 0) harmful.add(item.groupId);
  }
  const riskUpper = ordering ? binomialUpper(harmful.size, new Set(ranked.map(i => i.groupId)).size, spec.alpha) : point.addedRiskUpper;
  const coverage = ordering ? mean(items.map(i => i.fallback ? 0 : 1)) : point.coverage;
  const chosenLift = ordering ? lift : point.costLift;
  const languageGroups = new Set(items.filter(i => i.gold && report.items.some(j => j.id === i.id && j.shape === i.shape && j.language !== i.language && j.gold)).map(i => i.groupId));
  const reasons = [...new Set(kills)];
  if (p.sourceSetHash !== recipe.heldoutCommitment) { kills.push("heldout-leakage"); reasons.push("heldout-commitment-mismatch"); }
  if (selectionLeakage) { kills.push("heldout-leakage"); reasons.push("selection-evaluation-leakage"); }
  if (artifact && p.cells.some(c => [...artifact.map.trainingGroups, ...artifact.validationGroups].includes(c.scenario.groupId))) { kills.push("heldout-leakage"); reasons.push("calibration-evaluation-leakage"); }
  if (languageGroups.size < spec.minPairedLanguageGroups) reasons.push("underpowered-paired-language-evidence");
  if (p.repeats < spec.repeatK) reasons.push("insufficient-variance-repeats");
  if (p.split !== "heldout") reasons.push("not-heldout-shadow");
  if (!run.completed || groups < rule.minGroups || days.size < MIN_SHADOW_DAYS) reasons.push("insufficient-complete-independent-shadow-evidence");
  if (items.some(i => i.incumbentSource !== "shadow")) reasons.push("incumbent-not-observed-in-shadow");
  const measuredLatency = latency(run.draws.filter(d => { const c = p.cells[d.cellIndex]!; return c.scenario.family === recipe.family && c.shape === recipe.shape && c.language === recipe.language; }), p.hardBudgetMs, spec.hotPathBudgetMs);
  if ((measuredLatency.failureRate ?? 1) > rule.maxFailureRate) reasons.push("failure-rate");
  if (coverage === null || coverage < rule.minCoverage || riskUpper === null || riskUpper > rule.maxRiskUpper) reasons.push("risk-coverage-unproven");
  if (chosenLift.lo === null || chosenLift.lo <= rule.minLiftLo) reasons.push("no-confirmed-lift");
  if (artifact && (artifact.map.model !== p.model || artifact.map.wordingHash !== p.wordingHash)) reasons.push("invalid-calibration");
  return { workspaceId: p.workspaceId, family: recipe.family, recipeId: recipe.id, specHash: p.specHash, registeredSpec: report.registeredSpec, groups, days: days.size,
    lift: chosenLift, riskUpper, coverage, verdict: kills.length ? "NO_GO" : reasons.length ? "INSUFFICIENT_EVIDENCE" : "GO_FOR_SEPARATE_PROMOTION_REVIEW",
    kills: [...new Set(kills)], reasons: [...new Set([...reasons, ...kills])], promotionEnabled: PROMOTION_ENABLED, retention: { expiresAt: run.expiresAt, rawStateEgress: p.allowRealData },
    interpretation: "GO is evidence for a later code-reviewed promotion only. No live action, routing, authorization or threshold is changed." };
}
