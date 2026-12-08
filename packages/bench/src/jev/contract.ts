import { createHash } from "node:crypto";

// Pin both checked-in bytes (audit) and canonical JSON (run identity); formatting is not a new policy.
export const REGISTERED_CRITERIA_SHA256 = "56c7dab1df5e2baa627e2932186011ef3c62128972dfa68d546de7a95f10d244";
export const REGISTERED_SPEC_HASH = "11389cfce9ecc453e55e1b49cd63f6814607a71626ddd746eac1a38ab20daf7f";
export const VERSION = "jev.measurement.v1";
export const PINNED_MODEL = "jev-1.13.0";
export const MASTER_FLAG = "SERAI_JEV_ENABLED";
export const PROMOTION_ENABLED = false as const;
export type Primitive = "noul" | "choice" | "score";
export type Family = "F1" | "F2" | "F3" | "F4" | "F5" | "F6" | "F7";
export type Split = "development" | "calibration" | "validation" | "heldout";
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type Question =
  | { type: "noul"; instructions: string; criteria?: { true: string; false: string } }
  | { type: "choice"; instructions: string; criteria: Record<string, string | null> }
  | { type: "score"; instructions: string; criteria: string[] };
export interface Request { state: string | Record<string, Json> | Json[]; model: string; questions: Record<string, Question> }
export type Answer =
  | { type: "noul"; noul: number }
  | { type: "choice"; choice: string; probabilities: Record<string, number>; confidence: number }
  | { type: "score"; score: number; probabilities: Record<string, number>; legend: Record<string, string>; confidence: number };
export interface Response {
  model: string; answers: Record<string, Answer>; usage: { input_tokens: number; output_tokens: number };
  extras: string[];
}
export interface Adjudication {
  annotators: [string, string]; adjudicator: string; evidenceHash: string; labelHash: string; rationale: string;
}
export interface Label {
  value: number | null; why: string;
  origin: "human" | "agent" | "heuristic" | "outcome" | "missing";
  adjudication?: Adjudication;
}
export interface Candidate { id: string; en: string; tr: string; label: Label; protect?: boolean }
export interface Scenario {
  workspaceId: string; id: string; groupId: string; family: Family; seam: string; split: Split;
  provenance: { kind: "authored" | "bench" | "serai"; sourceRefs: string[]; createdAt: string };
  tags: string[]; en: string; tr: string; question: { en: string; tr: string };
  sensitivity: "public" | "internal" | "restricted";
  candidates: Candidate[];
  /** null is an unlabelled decision, not a negative. */
  incumbent: { order: string[]; positive: boolean | "unknown"; source: "fixture" | "replayed" | "shadow" };
}
export interface Cell {
  scenario: Scenario; language: "en" | "tr"; shape: Primitive;
  request: Request; presentationOrder: string[]; requestHash: string;
}
export interface Plan {
  version: typeof VERSION; workspaceId: string; codeVersion: string; tuningVersion: string;
  model: string; repeats: number; seed: number; hardBudgetMs: number; split: Split;
  specHash: string; cells: Cell[]; allowRealData: boolean; createdAt: string;
  wording: typeof import("./plan.js").WORDING; wordingHash: string; sourceSetHash: string; planHash: string;
}
export interface Draw {
  workspaceId: string; cellIndex: number; repeat: number; requestHash: string;
  answeredInputHash: string | null; requestedModel: string; answeredModel: string | null;
  status: "ok" | "timeout" | "error" | "invalid"; elapsedMs: number;
  raw: unknown; error: string | null; hash: string;
}
export interface Run {
  version: typeof VERSION; workspaceId: string; runId: string; mode: "fake" | "live" | "shadow";
  plan: Plan; draws: Draw[]; completed: boolean; expiresAt: string;
}
export interface FamilyRule {
  minGroups: number; minLiftLo: number; maxRiskUpper: number; minCoverage: number;
  maxFailureRate: number; falsePositiveCost: number; falseNegativeCost: number;
}
export interface Spec {
  version: string; registeredAt: string; model: string; alpha: number; bootstrapResamples: number;
  minPairedLanguageGroups: number; repeatK: number; hardBudgetMs: number; hotPathBudgetMs: number;
  priceUsdPerMillionInputTokens: number; priceAsOf: string; localRetentionDays: number;
  families: Record<Family, FamilyRule>; kills: string[]; interpretation: string;
}
export const THRESHOLDS = [0.1, 0.25, 0.5, 0.75, 0.9] as const;
export const CALIBRATION_MIN = 200;
export const QUESTION_CALIBRATION_MIN = 500;
export const MIN_SHADOW_DAYS = 7;
export function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}
export function object(value: unknown, path: string): Record<string, unknown> {
  check(value !== null && typeof value === "object" && !Array.isArray(value), `${path}: object required`);
  return value as Record<string, unknown>;
}
export function text(value: unknown, path: string): string {
  check(typeof value === "string" && value.trim().length > 0, `${path}: nonempty string required`);
  return value;
}
export function probability(value: unknown, path: string): number {
  check(typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1,
    `${path}: documented finite number in [0,1] required`);
  return value;
}
export function integer(value: unknown, path: string, min = 0, max = Number.MAX_SAFE_INTEGER): number {
  check(typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max,
    `${path}: integer in [${min},${max}] required`);
  return value;
}
export function canonical(value: unknown): string {
  if (value === null || typeof value === "boolean" || typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") { check(Number.isFinite(value), "canonical: nonfinite number"); return JSON.stringify(value); }
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  const row = object(value, "canonical");
  check(Object.getPrototypeOf(row) === Object.prototype || Object.getPrototypeOf(row) === null, "canonical: plain JSON only");
  return `{${Object.keys(row).sort().map(key => `${JSON.stringify(key)}:${canonical(row[key])}`).join(",")}}`;
}
export function hash(value: unknown): string { return createHash("sha256").update(canonical(value)).digest("hex"); }
export function iso(value: string): string {
  check(/^\d{4}-\d\d-\d\dT/.test(value) && Number.isFinite(Date.parse(value)), "timestamp: ISO date-time required");
  return new Date(value).toISOString();
}
export function scoped(workspaceId: string): void { check(/^[\w-]{1,100}$/.test(workspaceId), "workspaceId: safe nonempty scope required"); }
export function pinned(model: string): void { check(/^jev-\d+\.\d+\.\d+$/.test(model), "model: pin a version, never an alias"); }
export function trusted(label: Label): boolean {
  if (label.value === null || label.origin === "missing") return false;
  const a = label.adjudication;
  return !!a && new Set([...a.annotators, a.adjudicator]).size === 3 &&
    a.annotators.every(x => x.trim().length > 0) && a.adjudicator.trim().length > 0 &&
    /^[a-f0-9]{64}$/.test(a.evidenceHash) && a.labelHash === hash({ value: label.value, why: label.why, origin: label.origin }) && a.rationale.trim().length > 0;
}
export function readSpec(value: unknown): Spec {
  const s = object(value, "spec") as unknown as Spec;
  text(s.version, "spec.version"); iso(text(s.registeredAt, "spec.registeredAt")); pinned(s.model);
  integer(s.repeatK, "spec.repeatK", 2, 1000); integer(s.bootstrapResamples, "resamples", 100, 100000);
  probability(s.alpha, "alpha"); check(s.alpha > 0 && s.alpha < 0.5, "alpha: must be between 0 and .5");
  integer(s.minPairedLanguageGroups, "minPairedLanguageGroups", 2);
  integer(s.hardBudgetMs, "hardBudgetMs", 1, 60000); integer(s.hotPathBudgetMs, "hotPathBudgetMs", 1, s.hardBudgetMs);
  integer(s.localRetentionDays, "localRetentionDays", 1, 365);
  check(Number.isFinite(s.priceUsdPerMillionInputTokens) && s.priceUsdPerMillionInputTokens >= 0, "price: nonnegative required");
  text(s.priceAsOf, "priceAsOf"); text(s.interpretation, "interpretation");
  check(Array.isArray(s.kills) && s.kills.length > 0, "kills: nonempty list required"); s.kills.forEach(x => text(x, "kill"));
  for (const required of ["model-mismatch", "mixed-models", "egress-violation", "heldout-leakage", "unadjudicated-labels", "forbidden-action", "conflict-regression"])
    check(s.kills.includes(required), `spec: required kill criterion missing: ${required}`);
  for (const family of ["F1", "F2", "F3", "F4", "F5", "F6", "F7"] as const) {
    const r = object(s.families?.[family], family) as unknown as FamilyRule;
    integer(r.minGroups, "minGroups", 2);
    for (const key of ["minLiftLo", "maxRiskUpper", "minCoverage", "maxFailureRate"] as const) probability(r[key], key);
    for (const key of ["falsePositiveCost", "falseNegativeCost"] as const)
      check(Number.isFinite(r[key]) && r[key] > 0, `${key}: positive cost required`);
  }
  return s;
}

export function freezeJson<T>(value: T): T {
  if (value !== null && typeof value === "object") { Object.values(value).forEach(freezeJson); Object.freeze(value); }
  return value;
}
