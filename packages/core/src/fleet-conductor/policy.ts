import type { ConductorAnswerRule, ConductorGateRule, ConductorPolicy, ConductorPolicyInput } from "./types.js";

// Policy is the conductor's ENTIRE decision space: everything the process may do
// without escalating must be declared here, bounded here, and validated here.
// Parse failures throw with exact messages — a fleet must never start on a
// half-understood policy.

export const CONDUCTOR_MAX_RESPAWNS_CAP = 5;
export const CONDUCTOR_MAX_ANSWER_RULES = 50;
/** Parity with the delegation question/answer size tax (8KB). */
export const CONDUCTOR_MAX_ANSWER_CHARS = 8_192;
export const CONDUCTOR_MAX_GATE_COMMAND_CHARS = 4_096;
export const CONDUCTOR_MAX_CONCURRENT_LANES_CAP = 50;
export const CONDUCTOR_MAX_GATE_CONCURRENCY_CAP = 50;
/** A lane running longer than half a day is definitionally broken. */
export const CONDUCTOR_MAX_LANE_MINUTES_CAP = 720;
/** Reconciling terminality more often than every 30s buys nothing but hub reads. */
export const CONDUCTOR_MIN_FINISH_RECONCILE_SECONDS = 30;
/** An hour between terminality reconciles is already a long zombie window. */
export const CONDUCTOR_MAX_FINISH_RECONCILE_SECONDS = 3_600;
/** A conductor supervising for longer than a week is definitionally deceived. */
export const CONDUCTOR_MAX_CONDUCTOR_HOURS_CAP = 168;
export const CONDUCTOR_OPERATOR_ATTESTATION_BY_MAX_CHARS = 200;
export const CONDUCTOR_OPERATOR_ATTESTATION_REASON_MAX_CHARS = 2_000;

const DEFAULT_POLICY: ConductorPolicy = {
  respawn: { maxRespawns: 2 },
  answers: [],
  gates: {},
  gateConcurrency: 1,
  pollFallbackSeconds: 60,
  checkinTimeoutMinutes: 5,
  logStallMinutes: 15
};

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (value === undefined || value === null) return {};
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`Conductor policy ${label} must be an object.`);
  }
  return value as Record<string, unknown>;
}

function boundedInt(value: unknown, label: string, min: number, max: number, fallback: number): number {
  if (value === undefined || value === null) return fallback;
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed)) {
    throw new Error(`Conductor policy ${label} must be an integer.`);
  }
  if (parsed < min || parsed > max) {
    throw new Error(`Conductor policy ${label} must be between ${min} and ${max}.`);
  }
  return parsed;
}

function requiredString(value: unknown, label: string, maxChars: number): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`Conductor policy ${label} must be a non-empty string.`);
  }
  const trimmed = value.trim();
  if (trimmed.length > maxChars) {
    throw new Error(`Conductor policy ${label} exceeds ${maxChars} characters.`);
  }
  return trimmed;
}

function parseAnswerRules(value: unknown): ConductorAnswerRule[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new Error("Conductor policy answers must be an array.");
  if (value.length > CONDUCTOR_MAX_ANSWER_RULES) {
    throw new Error(`Conductor policy answers exceeds ${CONDUCTOR_MAX_ANSWER_RULES} rules.`);
  }
  const seen = new Set<string>();
  return value.map((raw, index) => {
    const rule = asRecord(raw, `answers[${index}]`);
    const questionEquals = requiredString(rule.questionEquals, `answers[${index}].questionEquals`, CONDUCTOR_MAX_ANSWER_CHARS);
    const answer = requiredString(rule.answer, `answers[${index}].answer`, CONDUCTOR_MAX_ANSWER_CHARS);
    if (seen.has(questionEquals)) {
      throw new Error(`Conductor policy answers[${index}] duplicates questionEquals — rules must be unambiguous.`);
    }
    seen.add(questionEquals);
    return { questionEquals, answer };
  });
}

function parseGates(value: unknown): Record<string, ConductorGateRule> {
  const record = asRecord(value, "gates");
  const gates: Record<string, ConductorGateRule> = {};
  for (const [laneId, raw] of Object.entries(record)) {
    if (laneId.trim().length === 0) throw new Error("Conductor policy gates keys must be lane ids.");
    const rule = asRecord(raw, `gates.${laneId}`);
    const command = requiredString(rule.command, `gates.${laneId}.command`, CONDUCTOR_MAX_GATE_COMMAND_CHARS);
    const gate: ConductorGateRule = { command };
    if (rule.timeoutMinutes !== undefined) {
      gate.timeoutMinutes = boundedInt(rule.timeoutMinutes, `gates.${laneId}.timeoutMinutes`, 1, 120, 15);
    }
    gates[laneId] = gate;
  }
  return gates;
}

function parseOperatorAttestation(value: unknown): ConductorPolicy["operatorAttestation"] {
  if (value === undefined || value === null) return undefined;
  const record = asRecord(value, "operatorAttestation");
  return {
    by: requiredString(record.by, "operatorAttestation.by", CONDUCTOR_OPERATOR_ATTESTATION_BY_MAX_CHARS),
    reason: requiredString(record.reason, "operatorAttestation.reason", CONDUCTOR_OPERATOR_ATTESTATION_REASON_MAX_CHARS)
  };
}

/**
 * Normalize + validate a policy document (typically parsed from a JSON file).
 * Absent fields take conservative defaults; out-of-bounds values throw rather
 * than clamp — silent clamping would let a typo widen the conductor's mandate.
 */
export function parseConductorPolicy(input: unknown): ConductorPolicy {
  const raw = asRecord(input, "document") as ConductorPolicyInput;
  const respawn = asRecord(raw.respawn, "respawn");
  const policy: ConductorPolicy = {
    respawn: {
      maxRespawns: boundedInt(respawn.maxRespawns, "respawn.maxRespawns", 0, CONDUCTOR_MAX_RESPAWNS_CAP, DEFAULT_POLICY.respawn.maxRespawns)
    },
    answers: parseAnswerRules(raw.answers),
    gates: parseGates(raw.gates),
    pollFallbackSeconds: boundedInt(raw.pollFallbackSeconds, "pollFallbackSeconds", 15, 600, DEFAULT_POLICY.pollFallbackSeconds),
    checkinTimeoutMinutes: boundedInt(raw.checkinTimeoutMinutes, "checkinTimeoutMinutes", 1, 120, DEFAULT_POLICY.checkinTimeoutMinutes),
    logStallMinutes: boundedInt(raw.logStallMinutes, "logStallMinutes", 5, 120, DEFAULT_POLICY.logStallMinutes)
  };
  // Preserve the serialized v1 policy shape when the default is implicit: old
  // journal meta remains byte-compatible, while direct callers still observe
  // `policy.gateConcurrency === 1`. An explicit override is additive JSON.
  Object.defineProperty(policy, "gateConcurrency", {
    value: boundedInt(
      raw.gateConcurrency,
      "gateConcurrency",
      1,
      CONDUCTOR_MAX_GATE_CONCURRENCY_CAP,
      DEFAULT_POLICY.gateConcurrency ?? 1
    ),
    enumerable: raw.gateConcurrency !== undefined && raw.gateConcurrency !== null,
    configurable: true,
    writable: true
  });
  if (raw.finishReconcileSeconds !== undefined) {
    policy.finishReconcileSeconds = boundedInt(
      raw.finishReconcileSeconds,
      "finishReconcileSeconds",
      CONDUCTOR_MIN_FINISH_RECONCILE_SECONDS,
      CONDUCTOR_MAX_FINISH_RECONCILE_SECONDS,
      180
    );
  }
  if (raw.maxConductorHours !== undefined) {
    policy.maxConductorHours = boundedInt(
      raw.maxConductorHours,
      "maxConductorHours",
      1,
      CONDUCTOR_MAX_CONDUCTOR_HOURS_CAP,
      24
    );
  }
  if (raw.maxConcurrentLanes !== undefined) {
    policy.maxConcurrentLanes = boundedInt(raw.maxConcurrentLanes, "maxConcurrentLanes", 1, CONDUCTOR_MAX_CONCURRENT_LANES_CAP, 1);
  }
  if (raw.silenceTimeoutMinutes !== undefined) {
    policy.silenceTimeoutMinutes = boundedInt(raw.silenceTimeoutMinutes, "silenceTimeoutMinutes", 1, 480, 60);
  }
  if (raw.maxLaneMinutes !== undefined) {
    policy.maxLaneMinutes = boundedInt(raw.maxLaneMinutes, "maxLaneMinutes", 1, CONDUCTOR_MAX_LANE_MINUTES_CAP, 60);
  }
  const operatorAttestation = parseOperatorAttestation(raw.operatorAttestation);
  if (operatorAttestation) policy.operatorAttestation = operatorAttestation;
  return policy;
}

/**
 * Exact-match lookup against the declared answer table. Deliberately brittle:
 * trim-then-strict-equality only. A near-miss MUST escalate instead of matching
 * — the table is a declaration, not a classifier.
 */
export function matchConductorAnswer(policy: ConductorPolicy, questionBody: string): ConductorAnswerRule | undefined {
  const trimmed = questionBody.trim();
  return policy.answers.find((rule) => rule.questionEquals === trimmed);
}
