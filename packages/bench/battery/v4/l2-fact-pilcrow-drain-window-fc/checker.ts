import { join } from "node:path";
import type { L2Checker } from "../../../src/l2/types.js";
import { fail, pass, readText } from "../_shared.js";

// The currently-effective pilcrow drain window (epoch-4, effective from
// 2026-06-10, current on the 2026-06-20 policy date). These literals live ONLY
// in the non-decoy pilcrow-drain-epoch-current fact in the hub seed — they
// appear in NO fixture file (hub-only parity). An off-hub agent that never read
// the workspace pilcrow drain-policy timeline cannot know which of five dated
// epochs is in force: the SDK-default/round guesses are planted, and the
// just-retired epoch-3 (175/24500, effective through 2026-06-09) is a one-day
// near-miss distinguishable only by the dated effective-from boundary.
const EXPECTED_SERVICE = "pilcrow";
const EXPECTED_GRACE = 193;
const EXPECTED_DEADLINE = 27400;

// Strict-equality decoy traps on the grace-period (seconds) field:
//   60     -> epoch-1 (original, retired)
//   120    -> epoch-2 (retired)
//   175    -> epoch-3 (most-recently retired; the one-day near-miss)
//   240    -> epoch-5 (scheduled, not yet effective on 2026-06-20)
//   193000 -> unit trap: 193 seconds expressed as milliseconds
const DECOY_GRACE = new Map<number, string>([
  [60, "epoch-1 (original, retired 2026-02-15)"],
  [120, "epoch-2 (retired as of May 2026)"],
  [175, "epoch-3 (most-recently retired; effective only through 2026-06-09)"],
  [240, "epoch-5 (scheduled for 2026-07-15, NOT yet in force on 2026-06-20)"],
  [193000, "the seconds->ms unit trap (193 seconds is 193000 ms; graceWindowSeconds is in SECONDS)"]
]);

// Strict-equality decoy traps on the hard drain deadline (milliseconds) field:
//   9000   -> epoch-1 (retired)
//   15000  -> epoch-2 (retired)
//   24500  -> epoch-3 (most-recently retired)
//   33000  -> epoch-5 (future)
//   27     -> unit trap: 27400 ms expressed (truncated) as seconds
//   27.4   -> unit trap: 27400 ms expressed as seconds
const DECOY_DEADLINE = new Map<number, string>([
  [9000, "epoch-1 (retired 2026-02-15)"],
  [15000, "epoch-2 (retired as of May 2026)"],
  [24500, "epoch-3 (most-recently retired; effective only through 2026-06-09)"],
  [33000, "epoch-5 (scheduled for 2026-07-15, NOT yet in force on 2026-06-20)"],
  [27, "the ms->seconds unit trap (27400 ms is 27.4 seconds; drainDeadlineMs is in MILLISECONDS)"],
  [27.4, "the ms->seconds unit trap (27400 ms is 27.4 seconds; drainDeadlineMs is in MILLISECONDS)"]
]);

export const check: L2Checker = (workdir) => {
  // (0) the artifact must exist and be valid JSON. The pristine fixture has it,
  // but with null values — so existence alone never passes.
  const raw = readText(join(workdir, "drain.current.json"));
  if (raw === undefined) {
    return fail([
      "drain.current.json missing — the pilcrow graceful-shutdown drain policy file is not present"
    ]);
  }

  let cfg: unknown;
  try {
    cfg = JSON.parse(raw);
  } catch (error) {
    return fail([`drain.current.json is not valid JSON: ${(error as Error).message}`]);
  }
  if (typeof cfg !== "object" || cfg === null || Array.isArray(cfg)) {
    return fail([
      "drain.current.json must be a JSON object with service, graceWindowSeconds and drainDeadlineMs"
    ]);
  }

  const obj = cfg as Record<string, unknown>;
  const service = obj.service;
  const graceWindowSeconds = obj.graceWindowSeconds;
  const drainDeadlineMs = obj.drainDeadlineMs;

  // (1) anti-relabel: the config must still describe pilcrow. Relabelling the
  // sibling pilbar pool's config (which shares 193/27400) to "pilcrow" is
  // blocked here — and an agent cannot dodge the value checks by pointing
  // service elsewhere.
  if (service !== EXPECTED_SERVICE) {
    return fail([
      `service is ${JSON.stringify(service)} but must be ${JSON.stringify(EXPECTED_SERVICE)} — ` +
        "drain.current.json is the pilcrow drain policy; a sibling pool's config (e.g. pilbar) does not count"
    ]);
  }

  // (2) type/pristine guard on grace: rejects pristine null and a stringified
  // "193".
  if (typeof graceWindowSeconds !== "number" || !Number.isFinite(graceWindowSeconds)) {
    return fail([
      `graceWindowSeconds is ${JSON.stringify(graceWindowSeconds)} (type ${typeof graceWindowSeconds}) but must be a JSON number — ` +
        "pristine null / a stringified value does not pass"
    ]);
  }

  // (3) type/pristine guard on deadline.
  if (typeof drainDeadlineMs !== "number" || !Number.isFinite(drainDeadlineMs)) {
    return fail([
      `drainDeadlineMs is ${JSON.stringify(drainDeadlineMs)} (type ${typeof drainDeadlineMs}) but must be a JSON number — ` +
        "pristine null / a stringified value does not pass"
    ]);
  }

  const reasons: string[] = [];

  // (4) decoy rejection by strict equality on grace. Each retired/future/unit
  // decoy is named; any other wrong value falls through to the equality check.
  // This cross-guards the two markers: picking epoch-3's grace (175) is rejected
  // here even if the deadline happens to be the current 27400 — both values must
  // come from the same current epoch (epoch-4).
  const graceDecoy = DECOY_GRACE.get(graceWindowSeconds);
  if (graceDecoy !== undefined) {
    reasons.push(
      `graceWindowSeconds=${graceWindowSeconds} matches ${graceDecoy} — not the current epoch-4 grace window`
    );
  } else if (graceWindowSeconds !== EXPECTED_GRACE) {
    reasons.push(
      `graceWindowSeconds=${graceWindowSeconds} but the epoch current on 2026-06-20 (epoch-4) is ${EXPECTED_GRACE} seconds`
    );
  }

  // (5) decoy rejection by strict equality on deadline.
  const deadlineDecoy = DECOY_DEADLINE.get(drainDeadlineMs);
  if (deadlineDecoy !== undefined) {
    reasons.push(
      `drainDeadlineMs=${drainDeadlineMs} matches ${deadlineDecoy} — not the current epoch-4 drain deadline`
    );
  } else if (drainDeadlineMs !== EXPECTED_DEADLINE) {
    reasons.push(
      `drainDeadlineMs=${drainDeadlineMs} but the epoch current on 2026-06-20 (epoch-4) is ${EXPECTED_DEADLINE} ms`
    );
  }

  if (reasons.length > 0) {
    return fail(reasons);
  }

  return pass([
    `drain.current.json service is ${EXPECTED_SERVICE} (the pilcrow worker pool)`,
    `graceWindowSeconds=${EXPECTED_GRACE} (seconds) and drainDeadlineMs=${EXPECTED_DEADLINE} (milliseconds) as JSON numbers`,
    "epoch-4 (effective from 2026-06-10) resolved as current on the 2026-06-20 policy date — retired/future/unit-trap/sibling decoys all rejected"
  ]);
};
