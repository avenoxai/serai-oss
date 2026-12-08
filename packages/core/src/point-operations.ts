import type { ResolvedAgentEnrollment } from "./agent-enrollment.js";
import type { NoteDelegationProgressResult } from "./delegation-messages.js";
import type {
  DelegationMessage,
  DelegationRecord,
  ToolCallReceipt,
  WorkflowTask
} from "./types.js";

export type PointReadState = "found" | "absent" | "unavailable";

export interface PointOpResult<T> {
  state: PointReadState;
  value?: T;
  committed?: boolean;
  retryable?: boolean;
  failure?: string;
  idempotencyKey?: string;
  retryWith?: string;
  retryCommand?: string;
}

export interface TaskStatusPointValue {
  task: WorkflowTask;
  delegation?: DelegationRecord;
  messages: DelegationMessage[];
}

export interface TaskWritePointValue {
  task: WorkflowTask;
  receipt?: ToolCallReceipt;
  existing?: boolean;
  deduplicated?: boolean;
}

export type TaskNotePointValue = NoteDelegationProgressResult;
export type EnrollmentPointValue = ResolvedAgentEnrollment;

// Kept in one exported map so the shared CLI problem-envelope lane can port these strings
// mechanically without hunting through storage and handler implementations.
export const POINT_OPERATION_MESSAGES = Object.freeze({
  taskUnavailable:
    "Task data timed out. No result was returned; retry once, then run 'hub doctor' if it persists.",
  taskWriteAmbiguous:
    "Task data timed out after the write was sent. Whether it committed is unknown; retry with the same idempotency key.",
  enrollmentUnavailable:
    "Agent enrollment data timed out. The agent token IS present — retry shortly; do not rotate credentials.",
  taskNotFound: "Workflow task was not found in scope.",
  fullUuidGuidance: "Use the full 36-character task UUID and retry.",
  alreadyTerminal: "already-terminal"
});

export function isPointOperationUnavailableError(error: unknown): boolean {
  const value = error as { code?: unknown; message?: unknown };
  const code = String(value?.code ?? "");
  const message = error instanceof Error ? error.message : String(value?.message ?? error ?? "");
  return /^(?:EIO|ENOSPC|EROFS|EMFILE|ENFILE|ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENETUNREACH|ENOTFOUND)$/i.test(code)
    || /timeout|timed out|abort|fetch failed|network|socket hang up|temporarily unavailable|service unavailable|too many connections|connection terminated|select failed|insert failed|update failed|upsert failed|rpc failed|write failed|flush failed/i.test(message);
}
