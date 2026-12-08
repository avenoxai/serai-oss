import { describe, expect, it } from "vitest";
import {
  isTransientRunEventAppendError,
  runEventAppendRetryDelayMs,
  RUN_EVENT_APPEND_MAX_ATTEMPTS
} from "../src/supabase/run-event-retries.js";

describe("run event append retry helpers", () => {
  it("keeps the retry budget explicit", () => {
    expect(RUN_EVENT_APPEND_MAX_ATTEMPTS).toBe(3);
  });

  it.each([
    ["unique violation", { code: "23505", message: "duplicate key" }, true],
    ["deadlock", { code: "40P01", message: "deadlock detected" }, true],
    ["serialization failure", { code: "40001", message: "could not serialize access" }, true],
    ["lock unavailable", { code: "55P03", message: "lock not available" }, true],
    ["foreign key", { code: "23503", message: "missing run" }, false],
    ["missing column", { code: "42703", message: "column does not exist" }, false],
    ["null", null, false]
  ])("classifies %s", (_name, error, expected) => {
    expect(isTransientRunEventAppendError(error)).toBe(expected);
  });

  it.each([
    "canceling statement due to lock timeout",
    "deadlock detected while locking tuple",
    "could not serialize access due to concurrent update",
    "serialization failure",
    "duplicate key violates unique constraint \"run_events_sequence_unique\""
  ])("treats transient run-event messages as retryable: %s", (message) => {
    expect(isTransientRunEventAppendError({ message })).toBe(true);
  });

  it("does not retry permanent or malformed message-only errors", () => {
    expect(isTransientRunEventAppendError({ message: "column run_events.nope does not exist" })).toBe(false);
    expect(isTransientRunEventAppendError({ message: "permission denied for table run_events" })).toBe(false);
    expect(isTransientRunEventAppendError("deadlock detected")).toBe(false);
  });

  it("uses a monotonic linear backoff", () => {
    expect([0, 1, 2].map(runEventAppendRetryDelayMs)).toEqual([25, 50, 75]);
    expect(runEventAppendRetryDelayMs(2)).toBeGreaterThan(runEventAppendRetryDelayMs(1));
    expect(runEventAppendRetryDelayMs(1)).toBeGreaterThan(runEventAppendRetryDelayMs(0));
  });
});
