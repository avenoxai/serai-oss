import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/**
 * Emitter half of W-36-23. The wall-clock lanes in this package are opt-in, which used to mean a
 * run that skipped them looked exactly like a run that passed them. These records make the
 * difference observable: when `SERAI_PERF_TIMING_RESULT` names an output path, each timing lane
 * writes what it actually did — `ok` with the measurements, or `skipped`/`failed` with the reason —
 * and `packages/bench/src/system-eval/perf/timing-status.ts` refuses anything short of a complete
 * `ok` set.
 *
 * Without that env var this is a hard no-op, so the default suite is byte-for-byte unaffected.
 *
 * The three literals below are a CROSS-PACKAGE contract with the bench reader. They are duplicated
 * rather than imported because `@serai/bench` resolves to the package barrel, and pulling the whole
 * measurement harness into a hot-path latency test would pollute the very thing it measures.
 * `perf-timing-evidence.test.ts` reads the bench module's source and fails if the two drift.
 */
export const PERF_TIMING_RESULT_SCHEMA_VERSION = "serai.perf-timing-result.v1";
export const PERF_TIMING_LANE_HOOK_HOT_PATH = "cli.hook-latency.hot-path";
export const PERF_TIMING_LANE_HOOK_STARTUP = "cli.hook-startup.slim-vs-full";

export type PerfTimingLaneStatus = "ok" | "skipped" | "failed";

export interface PerfTimingLaneRecord {
  lane: string;
  status: PerfTimingLaneStatus;
  measuredAt?: string;
  samples?: number;
  metrics?: Record<string, number>;
  reason?: string;
}

/** The configured artifact path, or undefined when timing-evidence collection is off. */
export function perfTimingResultPath(): string | undefined {
  const configured = process.env.SERAI_PERF_TIMING_RESULT;
  return configured && configured.trim().length > 0 ? configured : undefined;
}

function existingLanes(path: string): PerfTimingLaneRecord[] {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return [];
  }
  try {
    const parsed = JSON.parse(text) as { lanes?: unknown };
    return Array.isArray(parsed.lanes) ? (parsed.lanes as PerfTimingLaneRecord[]) : [];
  } catch {
    // A half-written or hand-edited artifact is not worth preserving; this run rebuilds it, and
    // any lane that does not re-report is INVALID on the reading side anyway.
    return [];
  }
}

/**
 * Merge one lane record into the configured artifact. Returns false when collection is off, so a
 * caller can assert the no-op. Writes are last-write-wins per lane id and atomic via rename, so a
 * crashed lane cannot leave a truncated artifact that reads as "present but empty".
 */
export function recordPerfTimingLane(record: PerfTimingLaneRecord): boolean {
  const path = perfTimingResultPath();
  if (!path) return false;

  const lanes = existingLanes(path).filter((entry) => entry?.lane !== record.lane);
  lanes.push({ measuredAt: new Date().toISOString(), ...record });
  lanes.sort((a, b) => a.lane.localeCompare(b.lane));

  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.tmp`;
  try {
    writeFileSync(temp, `${JSON.stringify({ schemaVersion: PERF_TIMING_RESULT_SCHEMA_VERSION, lanes }, null, 2)}\n`);
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
  return true;
}
