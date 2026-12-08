import {
  compareMeasurementIdentity, isMeasurementInputIdentity, isFrontendBuildIdentity, measurementIdentityDigest, measurementIdentityDigestV2,
  MEASUREMENT_INPUT_SCHEMA, LEGACY_MEASUREMENT_INPUT_SCHEMA,
  type MeasurementInputIdentity, type FrontendBuildIdentity
} from "../measurement-identity.js";
import { SYSTEM_EVAL_SOURCE_CONTRACTS, type SystemEvalTruthSource } from "./admission.js";

export const LEGACY_SYSTEM_EVAL_EVIDENCE_SCHEMA = "serai.system-eval-evidence.v1" as const;
export const SYSTEM_EVAL_EVIDENCE_SCHEMA = "serai.system-eval-evidence.v2" as const;
export const SYSTEM_EVAL_EVIDENCE_MAX_AGE_MS = 24 * 60 * 60 * 1000;
export const SYSTEM_EVAL_SOURCE_MEANINGS = SYSTEM_EVAL_SOURCE_CONTRACTS;
export type SystemEvalBoundSource = SystemEvalTruthSource;

export interface SystemEvalEvidenceEnvelope {
  schemaVersion: typeof SYSTEM_EVAL_EVIDENCE_SCHEMA | typeof LEGACY_SYSTEM_EVAL_EVIDENCE_SCHEMA;
  source: SystemEvalBoundSource;
  meaningVersion: string;
  capturedAt: string;
  observedStartedAt: string;
  payloadSha256: string;
  before: MeasurementInputIdentity;
  after: MeasurementInputIdentity;
}

function record(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function payload(report: Record<string, unknown>): Record<string, unknown> {
  const { measurementEvidence: _evidence, ...body } = report;
  return body;
}

/** Called only around a newly observed producer execution, never to bless an imported file. */
export function bindSystemEvalEvidence(
  report: unknown,
  input: { source: SystemEvalBoundSource; before: MeasurementInputIdentity; after: MeasurementInputIdentity; capturedAt: string; observedStartedAt?: string }
): Record<string, unknown> {
  if (!record(report)) throw new Error("A native source report is required for measurement evidence");
  const body = payload(report);
  return {
    ...body,
    measurementEvidence: {
      schemaVersion: SYSTEM_EVAL_EVIDENCE_SCHEMA,
      source: input.source,
      meaningVersion: SYSTEM_EVAL_SOURCE_MEANINGS[input.source],
      capturedAt: input.capturedAt,
      observedStartedAt: input.observedStartedAt ?? input.capturedAt,
      payloadSha256: measurementIdentityDigestV2(body),
      before: input.before,
      after: input.after
    } satisfies SystemEvalEvidenceEnvelope
  };
}

/** Returns unmet identity obligations. Native shape/cohort and frozen floors are checked separately. */
export function assessSystemEvalEvidence(
  report: unknown,
  input: { source: SystemEvalBoundSource; currentIdentity: MeasurementInputIdentity; currentFrontendBuild?: FrontendBuildIdentity; now?: Date; maxAgeMs?: number }
): string[] {
  if (!record(report) || !record(report.measurementEvidence)) return ["No bound producer evidence; legacy/imported values are diagnostic only"];
  const evidence = report.measurementEvidence;
  const reasons: string[] = [];
  if (evidence.schemaVersion !== SYSTEM_EVAL_EVIDENCE_SCHEMA && evidence.schemaVersion !== LEGACY_SYSTEM_EVAL_EVIDENCE_SCHEMA) return ["Unknown measurement evidence schema"];
  const digest = evidence.schemaVersion === LEGACY_SYSTEM_EVAL_EVIDENCE_SCHEMA ? measurementIdentityDigest : measurementIdentityDigestV2;
  if (evidence.source !== input.source) reasons.push(`Foreign measurement source; expected ${input.source}`);
  if (evidence.meaningVersion !== SYSTEM_EVAL_SOURCE_MEANINGS[input.source]) reasons.push("Estimator/cohort meaning changed or is unknown");
  try {
    if (evidence.payloadSha256 !== digest(payload(report))) reasons.push("Source report payload does not match its evidence digest");
  } catch { reasons.push("Source report is not finite JSON evidence"); }
  const capturedAt = typeof evidence.capturedAt === "string" ? Date.parse(evidence.capturedAt) : NaN;
  const now = (input.now ?? new Date()).getTime();
  const maxAge = input.maxAgeMs ?? SYSTEM_EVAL_EVIDENCE_MAX_AGE_MS;
  if (!Number.isFinite(capturedAt) || !Number.isFinite(now) || !Number.isFinite(maxAge) || maxAge < 0) reasons.push("Missing or invalid evidence freshness clock");
  else if (capturedAt > now) reasons.push("Measurement evidence is future-dated");
  else if (now - capturedAt > maxAge) reasons.push(`Measurement evidence is older than ${maxAge}ms`);
  const timeField = input.source === "l2" ? "scoredAt" : ["coldStart", "hookLatency"].includes(input.source) ? "generatedAt" : "startedAt";
  const producerTime = typeof report[timeField] === "string" ? Date.parse(report[timeField]) : NaN;
  const observedStartedAt = typeof evidence.observedStartedAt === "string" ? Date.parse(evidence.observedStartedAt) : NaN;
  if (!Number.isFinite(observedStartedAt) || observedStartedAt > capturedAt) reasons.push("Missing or invalid producer execution interval");
  if (!Number.isFinite(producerTime)) reasons.push(`Source report ${timeField} is missing or invalid`);
  else if (producerTime > capturedAt || producerTime > now) reasons.push(`Source report ${timeField} is after its evidence capture`);
  else if (now - producerTime > maxAge) reasons.push(`Source report ${timeField} is stale; wrapping cannot refresh an old observation`);
  if (Number.isFinite(producerTime) && producerTime < observedStartedAt) reasons.push(`Source report ${timeField} predates the observed producer execution`);
  if (!isMeasurementInputIdentity(evidence.before) || !isMeasurementInputIdentity(evidence.after)) {
    reasons.push("Missing or malformed producer input identity");
  } else {
    const expectedInputSchema = evidence.schemaVersion === LEGACY_SYSTEM_EVAL_EVIDENCE_SCHEMA ? LEGACY_MEASUREMENT_INPUT_SCHEMA : MEASUREMENT_INPUT_SCHEMA;
    if (evidence.before.schemaVersion !== expectedInputSchema || evidence.after.schemaVersion !== expectedInputSchema) reasons.push("Evidence and input schema versions disagree");
    if (evidence.before.profileId !== "system-eval" || evidence.after.profileId !== "system-eval") reasons.push("Foreign measurement input profile");
    reasons.push(...compareMeasurementIdentity(evidence.before, evidence.after).reasons.map((reason) => `During producer execution: ${reason}`));
    reasons.push(...compareMeasurementIdentity(evidence.after, input.currentIdentity).reasons.map((reason) => `Current candidate: ${reason}`));
    if (evidence.before.git.dirty !== false || evidence.after.git.dirty !== false || input.currentIdentity.git.dirty !== false) reasons.push("Release evidence requires an identified clean candidate; dirty-tree evidence remains diagnostic");
    if (typeof report.codeVersion !== "string" || report.codeVersion !== evidence.after.git.head) reasons.push("Source report codeVersion is not bound to its measured candidate");
  }
  if (input.source === "frontend") {
    const build = record(report.frontendBuild) ? report.frontendBuild : undefined;
    const before = build?.before;
    const after = build?.after;
    if (!isFrontendBuildIdentity(before) || !isFrontendBuildIdentity(after) || !isFrontendBuildIdentity(input.currentFrontendBuild)) {
      reasons.push("Frontend report lacks independently checked production build bytes around its observations");
    } else if (before.errors.length || after.errors.length || input.currentFrontendBuild.errors.length || !before.digest || !after.digest || !input.currentFrontendBuild.digest) {
      reasons.push("Frontend production build identity is unavailable");
    } else if (before.digest !== after.digest || after.digest !== input.currentFrontendBuild.digest) {
      reasons.push("Frontend production build changed during observation or differs from the current build");
    }
  }
  return [...new Set(reasons)];
}
