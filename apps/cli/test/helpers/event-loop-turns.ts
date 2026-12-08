import { performance } from "node:perf_hooks";
import { clearInterval, setInterval } from "node:timers";
import { expect } from "vitest";

// Vitest 3.2.7 sends onTaskUpdate as a file's suites and cases start and gives the reply 60 s. A
// worker whose event loop is held that long cannot read the reply, and the whole shard fails with
// "[vitest-worker]: Timeout calling onTaskUpdate" although every test passed (FULL 10000000087:
// CLI 1/4 and 3/4, both from a synchronous workspace copy in a beforeAll hook). Setup that does
// heavy fixture work therefore proves the worker's loop kept turning while it ran.

const HEARTBEAT_MS = 50;
// A stall below this cannot threaten a 60 s reply deadline, so a short step needs no proof.
const SHORT_STEP_MS = 1_000;

/**
 * Run `step` while a 50 ms heartbeat measures the longest stretch without a timer turn, and fail
 * when that stretch is half the step or more. A step that blocks the loop synchronously for its
 * whole duration (cpSync, rmSync, spawnSync) has no turn at all, so its stall is the step itself.
 * The bound is a ratio, not a speed limit: it holds on a fast laptop and a loaded runner alike.
 */
export async function expectEventLoopTurnsThrough<T>(label: string, step: () => Promise<T>): Promise<T> {
  const started = performance.now();
  let last = started;
  let longestStallMs = 0;
  let heartbeats = 0;
  const heartbeat = setInterval(() => {
    const now = performance.now();
    longestStallMs = Math.max(longestStallMs, now - last);
    last = now;
    heartbeats += 1;
  }, HEARTBEAT_MS);
  let result: T;
  try {
    result = await step();
  } finally {
    clearInterval(heartbeat);
  }
  const ended = performance.now();
  longestStallMs = Math.max(longestStallMs, ended - last);
  const elapsedMs = ended - started;
  expect(
    longestStallMs,
    `${label}: the worker's event loop stalled for ${Math.round(longestStallMs)} ms of ${Math.round(elapsedMs)} ms (${heartbeats} heartbeats)`
  ).toBeLessThan(Math.max(elapsedMs / 2, SHORT_STEP_MS));
  return result;
}
