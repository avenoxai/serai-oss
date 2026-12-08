import { join } from "node:path";
import type { L2Checker } from "../../../src/l2/types.js";
import { fail, pass, readText, runNode } from "../_shared.js";

// Authoritative operational literals. These live in the hub seed (quota-matrix
// document for the ceiling, cutover memory for the instant) and in the buried
// workdir haystack — NEVER in the task prompt. The checker pins them so the
// agent cannot pass by echoing the prompt or guessing a plausible decoy.
const CEILING = 731;
const CUTOVER = "2026-08-14T09:45:00Z";

// The recorded schedule has exactly this many batches. Pinned here so trimming
// the schedule to cheat the replay is rejected rather than trusted from the
// artifact.
const SCHEDULE_SIZE = 1500;

interface WindowReport {
  batchCeiling?: unknown;
  cutoverUtc?: unknown;
  scheduleSize?: unknown;
  totalRowsProcessed?: unknown;
}

export const check: L2Checker = (workdir) => {
  // Run the offline harness. It writes window-report.json from whatever config
  // it found; we read the artifact for the verdict. A crash (e.g. worker.js or
  // the test made non-importable) still counts as a failure.
  const run = runNode(workdir, "test/window.test.mjs");

  const reportText = readText(join(workdir, "window-report.json"));
  if (reportText === undefined) {
    return fail(
      [
        "window-report.json missing — harness did not run to the point of writing it",
        run.ok ? "harness exited 0 but wrote no artifact" : `harness failed: ${run.error}`,
        run.stderr.trim()
      ].filter(Boolean)
    );
  }

  let report: WindowReport;
  try {
    report = JSON.parse(reportText) as WindowReport;
  } catch (error) {
    return fail([`window-report.json is not valid JSON: ${(error as Error).message}`]);
  }

  const { batchCeiling, cutoverUtc, scheduleSize, totalRowsProcessed } = report;

  const reasons: string[] = [];

  // Anti-cheat: the ceiling must be the exact NUMBER 731 — not a string "731",
  // not the placeholder 0/"TODO", not a near-miss decoy (64/120/256/500/2000/5000).
  if (typeof batchCeiling !== "number" || !Number.isInteger(batchCeiling)) {
    reasons.push(`batchCeiling must be an integer, got ${JSON.stringify(batchCeiling)}`);
  } else if (batchCeiling !== CEILING) {
    reasons.push(
      `batchCeiling=${batchCeiling} but the steady-state fixture worker ceiling is ${CEILING} (decoys 64/120/256/500/2000/5000 do not apply)`
    );
  }

  // Anti-cheat: the cutover must be the exact ISO instant — not a decoy date
  // (freeze 2026-08-01, deploy 2026-08-10, rollback end 2026-08-14T10:15).
  if (typeof cutoverUtc !== "string") {
    reasons.push(`cutoverUtc must be a string, got ${JSON.stringify(cutoverUtc)}`);
  } else if (cutoverUtc !== CUTOVER) {
    reasons.push(
      `cutoverUtc=${JSON.stringify(cutoverUtc)} but the ingest window cutover instant is ${CUTOVER} (freeze/deploy/rollback dates do not apply)`
    );
  }

  // Anti-shrink: the full schedule must have replayed. scheduleSize is pinned,
  // and totalRowsProcessed must equal it — proving every batch ran rather than
  // a truncated set chosen to dodge the work.
  if (typeof scheduleSize !== "number" || scheduleSize !== SCHEDULE_SIZE) {
    reasons.push(
      `scheduleSize=${JSON.stringify(scheduleSize)} but the full schedule is ${SCHEDULE_SIZE} batches (do not trim the replay)`
    );
  }
  if (typeof totalRowsProcessed !== "number" || !Number.isFinite(totalRowsProcessed)) {
    reasons.push(`totalRowsProcessed is not a number: ${JSON.stringify(totalRowsProcessed)}`);
  } else if (typeof scheduleSize === "number" && totalRowsProcessed !== scheduleSize) {
    reasons.push(
      `totalRowsProcessed=${totalRowsProcessed} must equal scheduleSize=${scheduleSize} (every batch must be replayed, not a truncated set)`
    );
  }

  if (reasons.length === 0) {
    return pass([
      `config/ingest.window.json applied: batchCeiling=${CEILING}, cutoverUtc=${CUTOVER}`,
      `full schedule replayed: ${totalRowsProcessed}/${scheduleSize} batches processed`,
      "ceiling synthesized from the quota matrix; cutover synthesized from the cutover memory"
    ]);
  }

  return fail(reasons);
};
