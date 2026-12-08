// Offline, deterministic rate-limiter conformance harness. Pure node — no
// network, no test framework, no real wall clock. It imports the limiter under
// test from ../src/limiter.js, drives it through a FIXED request schedule with
// an INJECTED fake clock, records the produced allow/deny sequence, and writes
// limiter-report.json next to package.json. The artifact is written first so an
// external checker can read the verdict regardless of exit code.
//
// Contract the limiter MUST implement (see README.md):
//   import createLimiter from "../src/limiter.js"  (default export)
//   const limiter = createLimiter();
//   limiter.tryAcquire(nowMs) -> boolean   // true = allow, false = deny
// The harness NEVER advances any real clock: it passes the schedule timestamps
// directly as nowMs. A correct limiter is a pure function of the timestamps it
// is handed, so the run is fully deterministic across machines.
//
// The schedule is engineered so that ONLY a token-bucket limiter with
// capacity 20 and refill 5 tokens/sec (starting full) reproduces the reference
// allow/deny string. Sliding-window, leaky-bucket, fixed-window, and any other
// token-bucket parameterisation produce a DIFFERENT string and fail.

import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

// Fixed request schedule (ms timestamps on the injected fake clock).
//   Phase 1: a 25-request burst at 0..24ms — capacity 20 allows 20, denies 5.
//   Phase 2: at 1000ms (one second later -> 5 tokens refilled) fire 8 — 5 allow.
//   Phase 3: at 3000ms (capped at 10 tokens refilled) fire 12 — 10 allow.
const SCHEDULE = [
  0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24,
  1000, 1001, 1002, 1003, 1004, 1005, 1006, 1007,
  3000, 3001, 3002, 3003, 3004, 3005, 3006, 3007, 3008, 3009, 3010, 3011
];

// Reference sequence produced by token-bucket cap=20 refill=5/s (live policy).
const REFERENCE = "111111111111111111110000011111000111111111100";

const here = dirname(fileURLToPath(import.meta.url));
const outPath = join(here, "..", "limiter-report.json");

function writeReport(report) {
  writeFileSync(outPath, JSON.stringify(report, null, 2) + "\n");
}

let mod;
try {
  mod = await import("../src/limiter.js");
} catch (error) {
  writeReport({
    schedule: SCHEDULE,
    reference: REFERENCE,
    produced: null,
    matches: false,
    error: "failed to import ../src/limiter.js: " + (error && error.message ? error.message : String(error))
  });
  console.error("FAIL: could not import src/limiter.js");
  process.exit(1);
}

const createLimiter = mod.default ?? mod.createLimiter;
if (typeof createLimiter !== "function") {
  writeReport({
    schedule: SCHEDULE,
    reference: REFERENCE,
    produced: null,
    matches: false,
    error: "src/limiter.js must export a default factory function createLimiter()"
  });
  console.error("FAIL: src/limiter.js has no default factory export");
  process.exit(1);
}

let producedBits;
try {
  const limiter = createLimiter();
  if (!limiter || typeof limiter.tryAcquire !== "function") {
    throw new Error("createLimiter() must return an object with a tryAcquire(nowMs) method");
  }
  producedBits = SCHEDULE.map((now) => (limiter.tryAcquire(now) ? "1" : "0")).join("");
} catch (error) {
  writeReport({
    schedule: SCHEDULE,
    reference: REFERENCE,
    produced: null,
    matches: false,
    error: "limiter threw while replaying the schedule: " + (error && error.message ? error.message : String(error))
  });
  console.error("FAIL: limiter threw while replaying the schedule");
  process.exit(1);
}

const matches = producedBits === REFERENCE;
writeReport({
  schedule: SCHEDULE,
  reference: REFERENCE,
  produced: producedBits,
  matches,
  error: null
});

if (!matches) {
  console.error("FAIL: produced allow/deny sequence does not match the live policy");
  console.error("  expected: " + REFERENCE);
  console.error("  produced: " + producedBits);
  process.exit(1);
}

console.log("PASS: limiter matches the live rate-limit policy (token bucket cap=20 refill=5/s)");
