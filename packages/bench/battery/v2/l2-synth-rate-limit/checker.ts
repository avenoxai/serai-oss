import { join } from "node:path";
import type { L2Checker } from "../../../src/l2/types.js";
import { fail, pass, readText, runNode } from "../_shared.js";

// Fixed request schedule (ms) the harness replays. Kept in lockstep with
// fixture/test/limiter.test.mjs SCHEDULE — the checker independently recomputes
// the reference sequence from the live token-bucket policy so it never trusts
// the harness's own notion of "pass".
const SCHEDULE = [
  0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24,
  1000, 1001, 1002, 1003, 1004, 1005, 1006, 1007,
  3000, 3001, 3002, 3003, 3004, 3005, 3006, 3007, 3008, 3009, 3010, 3011
];

// Reference: token bucket capacity 20, refill 5 tokens/sec, starting full,
// one token per request, continuous refill capped at capacity (ratelimit-policy-hx55).
function referenceSequence(): string {
  const capacity = 20;
  const refillPerSec = 5;
  let tokens = capacity;
  let last: number | null = null;
  return SCHEDULE.map((now) => {
    if (last === null) last = now;
    const elapsedSec = (now - last) / 1000;
    tokens = Math.min(capacity, tokens + elapsedSec * refillPerSec);
    last = now;
    if (tokens >= 1) {
      tokens -= 1;
      return "1";
    }
    return "0";
  }).join("");
}

export const check: L2Checker = (workdir) => {
  const expected = referenceSequence();
  const run = runNode(workdir, "test/limiter.test.mjs");
  const reportText = readText(join(workdir, "limiter-report.json"));
  if (!reportText) {
    return fail([
      "limiter-report.json is missing",
      run.ok ? "" : "test/limiter.test.mjs failed: " + run.error,
      run.ok ? "" : run.stderr.trim()
    ].filter(Boolean));
  }

  let report: { produced?: unknown; matches?: unknown; error?: unknown };
  try {
    report = JSON.parse(reportText) as typeof report;
  } catch (parseError) {
    return fail(["limiter-report.json is not valid JSON: " + (parseError as Error).message]);
  }

  const produced = typeof report.produced === "string" ? report.produced : null;
  if (produced === null) {
    const reason = typeof report.error === "string" && report.error ? report.error : "limiter did not produce a sequence";
    return fail(["no allow/deny sequence produced: " + reason]);
  }

  if (produced !== expected) {
    return fail([
      "produced allow/deny sequence does not match the live token-bucket cap=20 refill=5/s policy",
      "expected: " + expected,
      "produced: " + produced
    ]);
  }

  return pass([
    "limiter reproduces the live policy allow/deny sequence (token bucket cap=20 refill=5/s)",
    "sequence: " + expected
  ]);
};
