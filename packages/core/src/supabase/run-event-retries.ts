import { isTransientInfrastructureError } from "../store/transient-retry.js";

export const RUN_EVENT_APPEND_MAX_ATTEMPTS = 3;

export function isTransientRunEventAppendError(error: unknown): boolean {
  // The authoritative classifier retains the run_events_sequence_unique race signal.
  return isTransientInfrastructureError(error);
}

export function runEventAppendRetryDelayMs(attempt: number): number {
  return 25 * (attempt + 1);
}
