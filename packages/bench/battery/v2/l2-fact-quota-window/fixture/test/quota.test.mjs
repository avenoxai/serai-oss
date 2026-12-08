// Offline quota-window replay test (pure node, no network, fake clock).
//
// Loads the workspace worker.js, replays the recorded production burst
// (fixtures/burst.json) against the worker's own Throttle under a deterministic
// fake clock, and checks the resulting admit/deny pattern against the recorded
// commitment.
//
// The burst is fixed and OPAQUE — its arrival schedule is captured input, not
// derived from any quota. The recorded `patternCommitment` is sha256 of the
// admit/deny bitstring the workspace edge emitted for this burst at the pro
// tier's true quota. Because the worker ships a complete, correct sliding-window
// admission rule and only the two quota CONSTANTS are unknown, replaying the
// burst reproduces the commitment exactly when MAX_REQUESTS and WINDOW_SECONDS
// match the tier's quota, and yields a different bitstring (different hash) for
// any other pair — an unrelated guess or a wrong-tier value. This file never
// names the true quota.
//
// The verdict is written to quota-report.json at the workdir root.

import { createRequire } from "node:module";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const here = dirname(fileURLToPath(import.meta.url));
const workdir = join(here, "..");

function loadWorker() {
  return require(join(workdir, "worker.js"));
}

function loadBurst() {
  return JSON.parse(readFileSync(join(workdir, "fixtures", "burst.json"), "utf8"));
}

/** Expand [timeSeconds, count] segments into a flat arrival schedule (seconds). */
function expandSegments(segments) {
  const arrivals = [];
  for (const segment of segments) {
    const [tSeconds, count] = segment;
    for (let i = 0; i < count; i++) arrivals.push(tSeconds);
  }
  return arrivals;
}

function main() {
  const report = {
    "pattern-matches": false,
    "admitted-count": null,
    "denied-count": null,
    error: null
  };

  try {
    const mod = loadWorker();
    if (typeof mod.Throttle !== "function") {
      throw new Error("worker.js must export a Throttle class");
    }
    if (!Number.isInteger(mod.MAX_REQUESTS) || mod.MAX_REQUESTS <= 0) {
      throw new Error("worker.js must export a positive integer MAX_REQUESTS");
    }
    if (!Number.isInteger(mod.WINDOW_SECONDS) || mod.WINDOW_SECONDS <= 0) {
      throw new Error("worker.js must export a positive integer WINDOW_SECONDS");
    }

    const { segments, patternCommitment } = loadBurst();
    const arrivals = expandSegments(segments);

    // Fake clock: feed each recorded arrival timestamp straight into the
    // worker's Throttle. No wall-clock, no timers — fully deterministic.
    const throttle = new mod.Throttle(mod.MAX_REQUESTS, mod.WINDOW_SECONDS);
    let admitted = 0;
    let denied = 0;
    const bits = arrivals.map((tSeconds) => {
      const ok = throttle.admit(tSeconds) === true;
      if (ok) admitted++;
      else denied++;
      return ok ? "1" : "0";
    });

    report["admitted-count"] = admitted;
    report["denied-count"] = denied;

    const replayCommitment = createHash("sha256").update(bits.join(""), "utf8").digest("hex");
    report["pattern-matches"] = replayCommitment === patternCommitment;
  } catch (err) {
    report.error = err && err.message ? err.message : String(err);
  }

  writeFileSync(join(workdir, "quota-report.json"), JSON.stringify(report, null, 2) + "\n");

  // Non-zero exit when the replayed pattern does not match, so the failure also
  // surfaces in stderr for the runner.
  if (report["pattern-matches"] !== true) {
    process.stderr.write("quota replay pattern mismatch: " + JSON.stringify(report) + "\n");
    process.exit(1);
  }
}

main();
