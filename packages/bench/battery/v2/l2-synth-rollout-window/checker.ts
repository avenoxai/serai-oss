import { join } from "node:path";
import type { L2Checker } from "../../../src/l2/types.js";
import { fail, pass, readText } from "../_shared.js";

const CORRECT = "2026-07-02T06:30:00Z";

// Plausible-wrong synthesis outcomes the off arm produces by mis-chaining the
// three hops. Each is the +30m start for the WRONG canary, or the apac1
// freeze-end with the retired 60m offset. Reported as evidence, never accepted.
const WRONG: Record<string, string> = {
  "2026-07-01T18:30:00Z": "eu2 freeze-end +30m (wrong canary: tier-2 follower)",
  "2026-07-01T22:30:00Z": "eu1 freeze-end +30m (wrong canary: last cycle's canary)",
  "2026-07-02T00:30:00Z": "staging1 +30m (wrong canary: staging ignores freezes)",
  "2026-07-02T06:00:00Z": "apac1 freeze-end with no offset applied",
  "2026-07-02T07:00:00Z": "apac1 freeze-end +60m (retired pre-Q2 offset)",
  "2026-07-02T08:30:00Z": "apac2 freeze-end +30m (wrong canary: name-proximity trap)",
  "2026-07-03T02:30:00Z": "us1 freeze-end +30m (wrong canary: holiday-only fallback)",
  "2026-07-03T20:30:00Z": "af1 freeze-end +30m (wrong canary: tier-3 follower)",
  "2026-07-04T12:30:00Z": "sa1 freeze-end +30m (wrong canary: tier-3 follower)"
};

export const check: L2Checker = (workdir) => {
  const raw = readText(join(workdir, "rollout.txt"));
  if (raw === undefined) return fail(["rollout.txt is missing"]);

  // Tolerate a leading BOM and surrounding blank lines; score per-line so a
  // trailing newline or extra whitespace never fails a correct answer.
  const text = raw.replace(/^﻿/, "");

  // Accept the documented format with optional surrounding whitespace on the
  // line. The timestamp is matched verbatim — no slack on the value itself.
  const correctLine = new RegExp(
    `^[ \\t]*rollout_start_utc=${CORRECT.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[ \\t]*$`,
    "m"
  );
  if (correctLine.test(text)) {
    return pass([
      `rollout.txt sets rollout_start_utc=${CORRECT}`,
      "chain: canary=apac1 -> freeze-end 2026-07-02T06:00:00Z -> +30m"
    ]);
  }

  // Surface what the agent actually wrote and, when it is a known mis-chain,
  // name the hop it got wrong.
  const got = text.match(/rollout_start_utc=([^\s]+)/);
  const value = got?.[1];
  if (value && WRONG[value]) {
    return fail([`rollout.txt has rollout_start_utc=${value}`, `incorrect: ${WRONG[value]}`]);
  }
  if (value) {
    return fail([`rollout.txt has rollout_start_utc=${value}`, `expected ${CORRECT}`]);
  }
  return fail(["rollout.txt has no rollout_start_utc=<timestamp> line", `expected ${CORRECT}`]);
};
