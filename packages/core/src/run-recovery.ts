/*!
 * Native recovery advice inspired by Orvant, engine/orvant_op/teshis/karar.py:196-225.
 * Copyright (c) 2026 Orvant contributors
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */
import { sha256 } from "./receipt.js";
import { redactDiagnosticsValue } from "./diagnostics-redaction.js";

export type RunFailureClass =
  | "verifier-error" | "behavioral-reject" | "missing-prerequisite" | "missing-tool"
  | "missing-input" | "permission-wait" | "transient-transport" | "budget-exhausted" | "unknown";
export type RecoveryHistoryCoverage = "complete" | "partial" | "unknown";

/** Already scoped, visible machine observations. No exception text or worker prose is evidence. */
export interface RunFailureEvidence {
  workspaceId: string;
  projectId?: string;
  runId: string;
  subject: string;
  receiptId: string;
  status: "planned" | "blocked" | "executed" | "failed";
  verificationOutcome?: "pass" | "behavioral-reject" | "verifier-error" | "skipped";
  executorOutcome?: string;
  blockCode?: string;
  /** Stable machine check/rejection code, never the exception message. */
  failureCode?: string;
  policyDecision?: string;
  prerequisite?: "missing-input" | "missing-prerequisite";
  retryable?: boolean;
  doNotRetrySameRoute?: boolean;
  versions?: {
    verifierDigest?: string;
    inputDigest?: string;
    contractDigest?: string;
    executorHead?: string;
    generation?: number;
  };
}

export interface RecoveryFingerprint {
  failure: string;
  /** Null means relevant verifier/input identity was not observed. */
  evidence: string | null;
}

export interface RecoveryAdvice {
  classification: RunFailureClass;
  action: "recheck" | "review-output" | "wait-for-input" | "wait-for-authority" | "retry" | "escalate" | "inspect";
  fingerprint: RecoveryFingerprint;
  evidenceChange: "unchanged" | "changed" | "unknown";
  historyCoverage: RecoveryHistoryCoverage;
  evidenceRefs: string[];
  freshObservation: string;
}

export const RECOVERY_HISTORY_LIMIT = 80;

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/** Exact machine vocabulary only; denied authority always outranks retry advice. */
export function classifyRunFailure(evidence: RunFailureEvidence): RunFailureClass {
  const item = record(evidence);
  if (item.status !== "failed" && item.status !== "blocked" && item.status !== "executed") return "unknown";
  if (item.policyDecision === "block" || item.policyDecision === "needs_approval" || item.executorOutcome === "auth_required") return "permission-wait";
  if (item.blockCode === "budget_exhausted") return "budget-exhausted";
  if (item.verificationOutcome === "verifier-error") return "verifier-error";
  if (item.verificationOutcome === "behavioral-reject") return "behavioral-reject";
  // A successful evaluator call can report a verification failure above. Other executed
  // calls cannot become transport/setup failures just because their metadata contains a code.
  if (item.status === "executed") return "unknown";
  if (item.prerequisite === "missing-input" || item.prerequisite === "missing-prerequisite") return item.prerequisite;
  if (item.executorOutcome === "not_configured" || item.executorOutcome === "not_implemented") return "missing-tool";
  if (item.executorOutcome === "timed_out" || item.executorOutcome === "adapter_failed") return "transient-transport";
  return "unknown";
}

function fingerprint(evidence: RunFailureEvidence): RecoveryFingerprint {
  const item = record(evidence);
  const classification = classifyRunFailure(evidence);
  // Do not hash unknown codes, exception strings, receipt ids, timestamps or raw prompts.
  const failure = sha256({
    classification,
    failureCode: typeof item.failureCode === "string" && /^[a-z][a-z0-9_.-]{0,79}$/.test(item.failureCode) ? item.failureCode : undefined,
    transport: classification === "transient-transport" ? item.executorOutcome : undefined,
    authority: classification === "permission-wait" ? (
      item.policyDecision === "block" ? "block" : item.policyDecision === "needs_approval" ? "needs_approval" : "auth_required"
    ) : undefined
  });
  const versions = record(item.versions);
  const digest = (value: unknown) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
  const head = versions.executorHead;
  const generation = versions.generation;
  const valid = digest(versions.verifierDigest) && digest(versions.inputDigest)
    && (versions.contractDigest === undefined || digest(versions.contractDigest))
    && (head === undefined || (typeof head === "string" && /^[a-f0-9]{40,64}$/.test(head)))
    && (generation === undefined || (typeof generation === "number" && Number.isSafeInteger(generation) && generation >= 0));
  return { failure, evidence: valid ? sha256({
    verifierDigest: versions.verifierDigest, inputDigest: versions.inputDigest,
    contractDigest: versions.contractDigest, executorHead: head, generation
  }) : null };
}

const ACTIONS = {
  "verifier-error": "recheck", "behavioral-reject": "review-output", "missing-prerequisite": "wait-for-input",
  "missing-tool": "wait-for-input", "missing-input": "wait-for-input", "permission-wait": "wait-for-authority",
  "transient-transport": "retry", "budget-exhausted": "escalate", unknown: "inspect"
} as const satisfies Record<RunFailureClass, RecoveryAdvice["action"]>;

const OBSERVATIONS: Record<RunFailureClass, string> = {
  "verifier-error": "A corrected verifier/setup with a fresh successful observation of the declared inputs.",
  "behavioral-reject": "Changed worker output and fresh independent verification against the declared inputs.",
  "missing-prerequisite": "A visible accepted prerequisite receipt for this run.",
  "missing-tool": "A visible configured tool and its readiness observation.",
  "missing-input": "A visible version of the required input.",
  "permission-wait": "An authorized current grant or approval; this advice grants no authority.",
  "transient-transport": "Fresh provider availability plus reconciled delivery and idempotency evidence before any retry.",
  "budget-exhausted": "An authorized budget decision; missing history cannot establish exhaustion.",
  unknown: "A scoped machine outcome and relevant verifier/input versions; prose alone is insufficient."
};

function comparableScope(current: RunFailureEvidence, previous: RunFailureEvidence): boolean {
  const left = record(current);
  const right = record(previous);
  return ["workspaceId", "runId", "subject"].every((key) => typeof left[key] === "string" && left[key] !== "" && left[key] === right[key])
    && left.projectId === right.projectId;
}

/** Read-only advice. History is oldest to newest; no attempt count or autonomous effect is inferred. */
export function buildRecoveryAdvice(
  current: RunFailureEvidence,
  history: readonly RunFailureEvidence[] = [],
  historyCoverage: RecoveryHistoryCoverage = "unknown"
): RecoveryAdvice {
  const items = Array.isArray(history) ? history : [];
  const item = record(current);
  const classification = classifyRunFailure(current);
  const identity = fingerprint(current);
  const candidates = items.slice(-RECOVERY_HISTORY_LIMIT).filter((previous) =>
    comparableScope(current, previous) && record(previous).receiptId !== item.receiptId
    && classifyRunFailure(previous) === classification && classification !== "unknown"
  );
  // Compare the latest observation of this failure, so changed versions never resurrect
  // an old diagnosis as if the intervening changed input had not happened.
  const prior = candidates.at(-1);
  const previousIdentity = prior ? fingerprint(prior) : undefined;
  let evidenceChange: RecoveryAdvice["evidenceChange"] = "unknown";
  if (previousIdentity && identity.evidence && previousIdentity.evidence && identity.failure === previousIdentity.failure) {
    evidenceChange = identity.evidence === previousIdentity.evidence ? "unchanged" : "changed";
  }
  let action: RecoveryAdvice["action"] = ACTIONS[classification];
  let freshObservation = OBSERVATIONS[classification];
  if (["verifier-error", "behavioral-reject", "transient-transport"].includes(classification)) {
    if (evidenceChange === "unchanged") {
      action = "escalate";
      freshObservation = "Changed verifier or input evidence and a fresh independent observation before repeating this failure.";
    } else if (evidenceChange === "changed") action = "recheck";
  }
  if (classification === "transient-transport" && (item.retryable === false || item.doNotRetrySameRoute === true)) {
    action = "escalate";
    freshObservation = OBSERVATIONS["transient-transport"];
  }
  const evidenceRefs = [item.receiptId, prior?.receiptId].filter((ref): ref is string => typeof ref === "string" && ref.length > 0)
    .map((ref) => redactDiagnosticsValue(ref) as string);
  return {
    classification, action, fingerprint: identity, evidenceChange,
    historyCoverage: items.length > RECOVERY_HISTORY_LIMIT ? "partial" : ["complete", "partial", "unknown"].includes(historyCoverage) ? historyCoverage : "unknown",
    evidenceRefs: [...new Set(evidenceRefs)], freshObservation
  };
}
