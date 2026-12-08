import { CALIBRATION_MIN, QUESTION_CALIBRATION_MIN, check, hash, pinned, probability, scoped } from "./contract.js";
import type { Primitive } from "./contract.js";
import { assertDisjoint } from "./protocol.js";
import { reliability } from "./statistics.js";
import type { ProbabilityRow } from "./statistics.js";

export interface CalibrationMap {
  workspaceId: string; model: string; primitive: Primitive; event: string; wordingHash: string;
  questionHash: string | null; trainingGroups: string[]; trainingHash: string;
  blocks: { upper: number; value: number }[]; range: [number, number]; id: string;
}
export type CalRow = ProbabilityRow & { event: string; wordingHash: string; mode: "live" | "fake" | "shadow" };
function validateRows(rows: readonly CalRow[], scope: Omit<CalibrationMap, "id" | "blocks" | "trainingGroups" | "trainingHash" | "range">, split: "calibration" | "validation") {
  scoped(scope.workspaceId); pinned(scope.model); const seen = new Set<string>();
  for (const r of rows) {
    probability(r.p, "calibration.p"); check(r.y === 0 || r.y === 1, "calibration: binary gold required");
    check(r.mode !== "fake", "calibration: fake transport is not model evidence");
    check(r.adjudicated && r.split === split, "calibration: independently adjudicated rows from the required split only");
    check(r.workspaceId === scope.workspaceId && r.model === scope.model && r.primitive === scope.primitive &&
      r.event === scope.event && r.wordingHash === scope.wordingHash, "calibration: scope/model/primitive/event/wording mismatch");
    check(scope.questionHash === null || r.questionHash === scope.questionHash, "calibration: question changed");
    check(!seen.has(r.itemId), "calibration: repeated item/draw is not independent evidence"); seen.add(r.itemId);
  }
}
/** Group-balanced PAV isotonic regression. Fitting consumes only the calibration split. */
export function fitCalibration(rows: readonly CalRow[], scope: Pick<CalibrationMap,
  "workspaceId" | "model" | "primitive" | "event" | "wordingHash" | "questionHash">): CalibrationMap {
  validateRows(rows, scope, "calibration");
  const trainingGroups = [...new Set(rows.map(r => r.groupId))].sort();
  check(trainingGroups.length >= (scope.questionHash === null ? CALIBRATION_MIN : QUESTION_CALIBRATION_MIN), "calibration: insufficient independent groups");
  for (const y of [0, 1]) check(new Set(rows.filter(r => r.y === y).map(r => r.groupId)).size >= 20, "calibration: fewer than 20 groups in a label class");
  const sizes = new Map(trainingGroups.map(g => [g, rows.filter(r => r.groupId === g).length]));
  const tied = new Map<number, { upper: number; sum: number; weight: number }>();
  for (const r of rows) {
    const b = tied.get(r.p) ?? { upper: r.p, sum: 0, weight: 0 }, weight = 1 / sizes.get(r.groupId)!;
    b.sum += r.y * weight; b.weight += weight; tied.set(r.p, b);
  }
  const blocks: { upper: number; sum: number; weight: number }[] = [];
  for (const b of [...tied.values()].sort((a, b) => a.upper - b.upper)) {
    blocks.push({ ...b });
    while (blocks.length > 1) {
      const a = blocks.at(-2)!, z = blocks.at(-1)!; if (a.sum / a.weight <= z.sum / z.weight) break;
      blocks.splice(-2, 2, { upper: z.upper, sum: a.sum + z.sum, weight: a.weight + z.weight });
    }
  }
  const base = { ...scope, trainingGroups, trainingHash: hash(rows),
    range: [Math.min(...rows.map(r => r.p)), Math.max(...rows.map(r => r.p))] as [number, number],
    blocks: blocks.map(b => ({ upper: b.upper, value: b.sum / b.weight })) };
  return { ...base, id: hash(base) };
}
export function calibrate(p: number, map: CalibrationMap): number {
  probability(p, "calibrate.p"); const { id, ...base } = map; check(hash(base) === id, "calibration map: hash mismatch");
  check(map.blocks.length > 0, "calibration map: empty");
  return (map.blocks.find(b => p <= b.upper) ?? map.blocks.at(-1)!).value;
}
export function validateCalibration(map: CalibrationMap, rows: readonly CalRow[], seed: number, alpha = .05) {
  validateRows(rows, map, "validation");
  assertDisjoint([map.trainingGroups.map(groupId => ({ groupId })), rows]);
  check(new Set(rows.map(r => r.groupId)).size >= CALIBRATION_MIN, "calibration validation: insufficient independent groups");
  const calibrated = rows.map(r => ({ ...r, p: calibrate(r.p, map) }));
  // Bonferroni across the ten displayed bins. Still conditional on independent, representative groups.
  const base = { map, validationHash: hash(rows), validationGroups: [...new Set(rows.map(r => r.groupId))].sort(),
    raw: reliability(rows, seed, 10, alpha / 10), mapped: reliability(calibrated, seed, 10, alpha / 10),
    interpretation: "Validation is not fitting. Bounds are conservative binwise group-residual diagnostics, not per-item correctness or a distribution-shift guarantee." };
  return { ...base, id: hash(base) };
}
export type ValidatedCalibration = ReturnType<typeof validateCalibration>;
export function uncertaintyBand(p: number, minoritySideHalfWidth: number, artifact: ValidatedCalibration,
  identity: Pick<CalRow, "workspaceId" | "model" | "primitive" | "event" | "wordingHash" | "questionHash">) {
  const { id, ...body } = artifact; check(hash(body) === id, "validated calibration: hash mismatch");
  const map = artifact.map;
  check(identity.workspaceId === map.workspaceId && identity.model === map.model && identity.primitive === map.primitive &&
    identity.event === map.event && identity.wordingHash === map.wordingHash && (map.questionHash === null || identity.questionHash === map.questionHash),
  "calibration: invalid after model, wording, event or scope change");
  probability(minoritySideHalfWidth, "variance half-width");
  const mapped = calibrate(p, map), bin = artifact.mapped.bins[Math.min(9, Math.floor(mapped * 10))]!;
  const calibration = p < map.range[0] || p > map.range[1] ? 1 : bin.calibrationHalfWidth ?? 1;
  // Map the variance endpoints too; adding raw variance to a calibrated probability uses the wrong scale.
  const variation = Math.max(Math.abs(calibrate(Math.max(0, p - minoritySideHalfWidth), map) - mapped),
    Math.abs(calibrate(Math.min(1, p + minoritySideHalfWidth), map) - mapped));
  return { p: mapped, halfWidth: Math.min(1, calibration + variation), calibration, variation,
    interpretation: "Conservative engineering abstention envelope, not conformal coverage. No observed crossing does not establish stability." };
}
