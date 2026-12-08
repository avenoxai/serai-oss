import { readFileSync } from "node:fs";
import type { PerfMissingEvidence } from "./types.js";

/**
 * Wall-clock timing evidence status (W-36-23).
 *
 * The repo's only latency assertions are positively opt-in: every timing lane hides behind
 * `describe.runIf(process.env.SERAI_RUN_WALL_CLOCK_BENCHMARKS === "1")`. That is the right
 * default — raw scheduler time must never fail a functional suite on a noisy machine — but it
 * made ABSENCE indistinguishable from SUCCESS. A suite that never ran a single timing lane
 * reports exactly what a suite that ran them all and passed reports: nothing. A green run
 * therefore proved nothing about latency, which is the failure mode this module closes.
 *
 * The rule here is one-directional and deliberately unforgiving: timing evidence is VALID only
 * when it is POSITIVELY present and complete. Absent file, empty file, unparseable file, wrong
 * schema, empty lane list, a required lane the result never mentions, a lane that reports
 * `skipped` or `failed`, a lane that claims `ok` while carrying no measurement at all — every
 * one of those is INVALID, never a pass. There is no path through this module where silence
 * resolves to "fine".
 *
 * `evaluatePerfTimingResult` is pure and takes an already-parsed value so callers can feed it a
 * literal; `readPerfTimingStatus` adds the filesystem and, critically, NEVER throws — a required
 * job that crashes instead of returning INVALID is one `continue-on-error` away from being green
 * for the wrong reason.
 *
 * Producers: `apps/cli/test/hook-latency.perf.test.ts` and `apps/cli/test/hook-startup.perf.test.ts`
 * append their lane records when `SERAI_PERF_TIMING_RESULT` names an output path. They report
 * `skipped` (not silence) when the wall-clock opt-in is off, so the reason the evidence is missing
 * survives into the artifact.
 */

export const PERF_TIMING_RESULT_SCHEMA_VERSION = "serai.perf-timing-result.v1" as const;

/**
 * Stable lane ids. These are a cross-package contract: the emitting CLI perf tests write these
 * exact strings, and `apps/cli/test/perf-timing-evidence.test.ts` reads THIS file to prove the two
 * sides never drift apart silently.
 */
export const PERF_TIMING_LANES = {
  hookHotPath: "cli.hook-latency.hot-path",
  hookStartup: "cli.hook-startup.slim-vs-full"
} as const;

/**
 * Default scope is the CLI hook timing job: hot-path latency and process startup.
 * Only these two suites currently emit this artifact. The other opt-in timings in
 * packages/core/test/policy-cedar.test.ts, packages/core/test/obsidian-vault.test.ts,
 * and apps/cli/test/vault-sync.test.ts measure separate policy/vault budgets and have
 * no artifact producers yet. Requiring them here before wiring those producers would
 * make every hook-only run INVALID. VALID with this default therefore certifies only
 * the two CLI hook lanes, never all repository timing budgets. An all-five job needs
 * producers for the other three and a matching requiredLanes/--lanes set.
 */
export const PERF_TIMING_REQUIRED_LANES: readonly string[] = Object.freeze([
  PERF_TIMING_LANES.hookHotPath,
  PERF_TIMING_LANES.hookStartup
]);

export type PerfTimingLaneStatus = "ok" | "skipped" | "failed";
export type PerfTimingStatusVerdict = "VALID" | "INVALID";

const LANE_STATUSES: readonly PerfTimingLaneStatus[] = ["ok", "skipped", "failed"];

export interface PerfTimingLaneRecord {
  lane: string;
  status: PerfTimingLaneStatus;
  measuredAt?: string;
  samples?: number;
  metrics?: Record<string, number>;
  reason?: string;
}

export interface PerfTimingResult {
  schemaVersion: typeof PERF_TIMING_RESULT_SCHEMA_VERSION;
  runId?: string;
  lanes: PerfTimingLaneRecord[];
}

export interface PerfTimingStatus {
  status: PerfTimingStatusVerdict;
  /** Where the evidence came from; used as the `path` prefix of every missing-evidence entry. */
  source: string;
  requiredLanes: string[];
  /** Observed status per lane id, including lanes beyond the required set. */
  lanes: Record<string, PerfTimingLaneStatus>;
  /** Observed measurements per lane id, so a caller can log the numbers it accepted. */
  metrics: Record<string, Record<string, number>>;
  missingEvidence: PerfMissingEvidence[];
}

export interface PerfTimingStatusOptions {
  requiredLanes?: readonly string[];
  /** Label for the evidence origin. `readPerfTimingStatus` passes the file path. */
  source?: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function finiteMetrics(value: unknown): Record<string, number> | undefined {
  if (!isPlainObject(value)) return undefined;
  const metrics: Record<string, number> = {};
  for (const [key, raw] of Object.entries(value)) {
    if (typeof raw !== "number" || !Number.isFinite(raw)) return undefined;
    metrics[key] = raw;
  }
  return metrics;
}

/**
 * Classify an already-parsed timing result. `value === undefined` means "no evidence at all",
 * which is the single most important INVALID case: it is what a run that never executed a timing
 * lane produces.
 */
export function evaluatePerfTimingResult(value: unknown, options: PerfTimingStatusOptions = {}): PerfTimingStatus {
  const source = options.source ?? "timing-result";
  const requiredLanes = [...(options.requiredLanes ?? PERF_TIMING_REQUIRED_LANES)];
  const missingEvidence: PerfMissingEvidence[] = [];
  const lanes: Record<string, PerfTimingLaneStatus> = {};
  const metrics: Record<string, Record<string, number>> = {};

  // A gate that requires nothing cannot certify anything. Fail closed rather than let an empty
  // required list hand out a free VALID.
  if (requiredLanes.length === 0) {
    missingEvidence.push({ path: source, reason: "no required timing lanes configured" });
  }

  if (value === undefined) {
    missingEvidence.push({ path: source, reason: "timing result file is absent" });
    return { status: "INVALID", source, requiredLanes, lanes, metrics, missingEvidence };
  }

  if (!isPlainObject(value)) {
    missingEvidence.push({ path: source, reason: "timing result is not an object" });
    return { status: "INVALID", source, requiredLanes, lanes, metrics, missingEvidence };
  }

  if (value.schemaVersion !== PERF_TIMING_RESULT_SCHEMA_VERSION) {
    missingEvidence.push({
      path: `${source}.schemaVersion`,
      reason: `timing result schemaVersion must be ${PERF_TIMING_RESULT_SCHEMA_VERSION}`
    });
  }

  const rawLanes = value.lanes;
  if (!Array.isArray(rawLanes) || rawLanes.length === 0) {
    missingEvidence.push({ path: `${source}.lanes`, reason: "timing result lanes must be a non-empty array" });
    return { status: "INVALID", source, requiredLanes, lanes, metrics, missingEvidence };
  }

  rawLanes.forEach((entry, index) => {
    const path = `${source}.lanes[${index}]`;
    if (!isPlainObject(entry) || typeof entry.lane !== "string" || entry.lane.length === 0) {
      missingEvidence.push({ path, reason: "timing lane must be an object with a non-empty lane id" });
      return;
    }
    const lane = entry.lane;
    const lanePath = `${source}#${lane}`;
    if (Object.prototype.hasOwnProperty.call(lanes, lane)) {
      missingEvidence.push({ path: lanePath, reason: "duplicate timing lane record" });
      return;
    }
    if (typeof entry.status !== "string" || !LANE_STATUSES.includes(entry.status as PerfTimingLaneStatus)) {
      missingEvidence.push({ path: lanePath, reason: "timing lane status must be one of ok|skipped|failed" });
      return;
    }
    const status = entry.status as PerfTimingLaneStatus;
    lanes[lane] = status;
    if (status !== "ok") {
      // `skipped` is the one that used to read as success. It never does here.
      missingEvidence.push({ path: lanePath, reason: `timing lane reported ${status}` });
      return;
    }
    const laneMetrics = finiteMetrics(entry.metrics);
    if (!laneMetrics || Object.keys(laneMetrics).length === 0) {
      missingEvidence.push({ path: lanePath, reason: "timing lane reported ok without any finite metric" });
      return;
    }
    metrics[lane] = laneMetrics;
  });

  for (const lane of requiredLanes) {
    if (!Object.prototype.hasOwnProperty.call(lanes, lane)) {
      missingEvidence.push({ path: `${source}#${lane}`, reason: "required timing lane is absent from the result" });
    }
  }

  return {
    status: missingEvidence.length === 0 ? "VALID" : "INVALID",
    source,
    requiredLanes,
    lanes,
    metrics,
    missingEvidence
  };
}

export interface ReadPerfTimingStatusOptions extends PerfTimingStatusOptions {
  path: string;
}

/**
 * An INVALID status for evidence that never became a parsed value. It keeps whatever structural
 * complaints `evaluatePerfTimingResult` already raised (an empty required-lane list is one) and
 * swaps the generic "absent" reason for the specific one the filesystem gave us.
 */
function unreadableStatus(reason: string, options: PerfTimingStatusOptions): PerfTimingStatus {
  const base = evaluatePerfTimingResult(undefined, options);
  const source = base.source;
  return {
    ...base,
    missingEvidence: [
      ...base.missingEvidence.filter((item) => item.reason !== "timing result file is absent"),
      { path: source, reason }
    ]
  };
}

/**
 * Read and classify a timing result file. Never throws: an unreadable, empty, or malformed file
 * resolves to INVALID with the reason attached, because a consumer that crashes is a consumer a
 * job can swallow.
 */
export function readPerfTimingStatus(options: ReadPerfTimingStatusOptions): PerfTimingStatus {
  const source = options.source ?? options.path;
  const evaluateOptions: PerfTimingStatusOptions = { source, requiredLanes: options.requiredLanes };

  let text: string;
  try {
    text = readFileSync(options.path, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT") return evaluatePerfTimingResult(undefined, evaluateOptions);
    return unreadableStatus(`timing result could not be read: ${code ?? "unknown error"}`, evaluateOptions);
  }

  if (text.trim().length === 0) {
    return unreadableStatus("timing result file is empty", evaluateOptions);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return unreadableStatus("timing result is not valid JSON", evaluateOptions);
  }

  return evaluatePerfTimingResult(parsed, evaluateOptions);
}
