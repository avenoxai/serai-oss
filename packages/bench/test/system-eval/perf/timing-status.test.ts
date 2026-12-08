import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  PERF_TIMING_LANES,
  PERF_TIMING_REQUIRED_LANES,
  PERF_TIMING_RESULT_SCHEMA_VERSION,
  evaluatePerfTimingResult,
  readPerfTimingStatus,
  type PerfTimingLaneRecord
} from "../../../src/system-eval/perf/timing-status.js";
import { runPerfTimingStatusCli } from "../../../src/system-eval/perf/timing-status-cli.js";

// W-36-23. Every wall-clock lane in this repo is opt-in, so a run that never executed one and a
// run that executed them all and passed emit the SAME signal: nothing. These tests pin the
// inversion — timing evidence counts only when it is positively present and complete, and every
// flavour of absence resolves to INVALID rather than to a free pass.

const HOT = PERF_TIMING_LANES.hookHotPath;
const STARTUP = PERF_TIMING_LANES.hookStartup;

function okLane(lane: string, overrides: Partial<PerfTimingLaneRecord> = {}): PerfTimingLaneRecord {
  return {
    lane,
    status: "ok",
    measuredAt: "2026-09-16T00:00:00.000Z",
    samples: 120,
    metrics: { p50_ms: 3.2, p99_ms: 9.1 },
    ...overrides
  };
}

function completeResult(lanes: PerfTimingLaneRecord[] = [okLane(HOT), okLane(STARTUP)]) {
  return { schemaVersion: PERF_TIMING_RESULT_SCHEMA_VERSION, runId: "run_test", lanes };
}

function reasons(missing: Array<{ reason: string }>): string[] {
  return missing.map((item) => item.reason);
}

describe("PERF_TIMING_REQUIRED_LANES", () => {
  it("requires both CLI hook timing lanes and nothing else", () => {
    expect([...PERF_TIMING_REQUIRED_LANES]).toEqual([HOT, STARTUP]);
  });

  it("is frozen so a caller cannot widen or empty the required set in place", () => {
    expect(Object.isFrozen(PERF_TIMING_REQUIRED_LANES)).toBe(true);
  });
});

describe("evaluatePerfTimingResult", () => {
  it("accepts a complete result whose required lanes all report ok with measurements", () => {
    const status = evaluatePerfTimingResult(completeResult(), { source: "result.json" });

    expect(status.status).toBe("VALID");
    expect(status.missingEvidence).toEqual([]);
    expect(status.lanes).toEqual({ [HOT]: "ok", [STARTUP]: "ok" });
    expect(status.metrics[HOT]).toEqual({ p50_ms: 3.2, p99_ms: 9.1 });
  });

  it("rejects an undefined value — a run that produced no evidence at all", () => {
    const status = evaluatePerfTimingResult(undefined, { source: "result.json" });

    expect(status.status).toBe("INVALID");
    expect(status.missingEvidence).toEqual([{ path: "result.json", reason: "timing result file is absent" }]);
  });

  it("rejects a result whose lane list is INCOMPLETE", () => {
    const status = evaluatePerfTimingResult(completeResult([okLane(HOT)]), { source: "result.json" });

    expect(status.status).toBe("INVALID");
    expect(status.missingEvidence).toContainEqual({
      path: `result.json#${STARTUP}`,
      reason: "required timing lane is absent from the result"
    });
    // The lane that DID report is still recorded — the failure is specific, not blanket.
    expect(status.lanes).toEqual({ [HOT]: "ok" });
  });

  it.each([
    ["skipped", "timing lane reported skipped"],
    ["failed", "timing lane reported failed"]
  ])("rejects a result whose lane reports %s", (laneStatus, reason) => {
    const status = evaluatePerfTimingResult(
      completeResult([okLane(HOT), { lane: STARTUP, status: laneStatus as "skipped" | "failed", reason: "dist absent" }]),
      { source: "result.json" }
    );

    expect(status.status).toBe("INVALID");
    expect(status.missingEvidence).toContainEqual({ path: `result.json#${STARTUP}`, reason });
    expect(status.lanes[STARTUP]).toBe(laneStatus);
  });

  it("rejects a lane that claims ok while carrying no measurement", () => {
    const status = evaluatePerfTimingResult(completeResult([okLane(HOT), okLane(STARTUP, { metrics: {} })]), {
      source: "result.json"
    });

    expect(status.status).toBe("INVALID");
    expect(status.missingEvidence).toContainEqual({
      path: `result.json#${STARTUP}`,
      reason: "timing lane reported ok without any finite metric"
    });
    expect(status.metrics[STARTUP]).toBeUndefined();
  });

  it.each([
    ["missing metrics", undefined],
    ["a NaN metric", { p50_ms: Number.NaN }],
    ["an Infinity metric", { p50_ms: Number.POSITIVE_INFINITY }],
    ["a stringly metric", { p50_ms: "3.2" as unknown as number }]
  ])("rejects an ok lane with %s", (_label, metrics) => {
    const status = evaluatePerfTimingResult(
      completeResult([okLane(HOT), okLane(STARTUP, { metrics: metrics as Record<string, number> | undefined })]),
      { source: "result.json" }
    );

    expect(status.status).toBe("INVALID");
    expect(reasons(status.missingEvidence)).toContain("timing lane reported ok without any finite metric");
  });

  it("rejects an empty lane array", () => {
    const status = evaluatePerfTimingResult(completeResult([]), { source: "result.json" });

    expect(status.status).toBe("INVALID");
    expect(status.missingEvidence).toContainEqual({
      path: "result.json.lanes",
      reason: "timing result lanes must be a non-empty array"
    });
  });

  it.each([
    ["a missing lanes key", { schemaVersion: PERF_TIMING_RESULT_SCHEMA_VERSION }],
    ["a non-array lanes key", { schemaVersion: PERF_TIMING_RESULT_SCHEMA_VERSION, lanes: { [HOT]: "ok" } }]
  ])("rejects %s", (_label, value) => {
    const status = evaluatePerfTimingResult(value, { source: "result.json" });

    expect(status.status).toBe("INVALID");
    expect(reasons(status.missingEvidence)).toContain("timing result lanes must be a non-empty array");
  });

  it("rejects a result carrying the wrong schema version even when every lane is green", () => {
    const status = evaluatePerfTimingResult(
      { ...completeResult(), schemaVersion: "serai.perf-timing-result.v0" },
      { source: "result.json" }
    );

    expect(status.status).toBe("INVALID");
    expect(status.missingEvidence).toContainEqual({
      path: "result.json.schemaVersion",
      reason: `timing result schemaVersion must be ${PERF_TIMING_RESULT_SCHEMA_VERSION}`
    });
  });

  it.each([
    ["null", null],
    ["an array", [okLane(HOT)]],
    ["a string", "ok"],
    ["a number", 1]
  ])("rejects %s as the top-level value", (_label, value) => {
    const status = evaluatePerfTimingResult(value, { source: "result.json" });

    expect(status.status).toBe("INVALID");
    expect(reasons(status.missingEvidence)).toContain("timing result is not an object");
  });

  it("rejects an unknown lane status rather than treating it as ok", () => {
    const status = evaluatePerfTimingResult(
      completeResult([okLane(HOT), { lane: STARTUP, status: "passed" as unknown as "ok" }]),
      { source: "result.json" }
    );

    expect(status.status).toBe("INVALID");
    expect(status.missingEvidence).toContainEqual({
      path: `result.json#${STARTUP}`,
      reason: "timing lane status must be one of ok|skipped|failed"
    });
    // An unrecognised status must not be recorded as a satisfied lane either.
    expect(status.lanes[STARTUP]).toBeUndefined();
    expect(reasons(status.missingEvidence)).toContain("required timing lane is absent from the result");
  });

  it.each([
    ["a non-object lane entry", "cli.hook-latency.hot-path"],
    ["a lane entry with no id", { status: "ok", metrics: { p50_ms: 1 } }],
    ["a lane entry with an empty id", { lane: "", status: "ok", metrics: { p50_ms: 1 } }]
  ])("rejects %s", (_label, entry) => {
    const status = evaluatePerfTimingResult(completeResult([entry as unknown as PerfTimingLaneRecord]), {
      source: "result.json"
    });

    expect(status.status).toBe("INVALID");
    expect(status.missingEvidence).toContainEqual({
      path: "result.json.lanes[0]",
      reason: "timing lane must be an object with a non-empty lane id"
    });
  });

  it("rejects duplicate lane records instead of letting the last one win", () => {
    // Two records for one lane is ambiguous evidence: a merge that appended a stale `skipped`
    // after a fresh `ok` (or the reverse) must not resolve silently in either direction.
    const status = evaluatePerfTimingResult(
      completeResult([okLane(HOT), okLane(STARTUP), { lane: STARTUP, status: "skipped" }]),
      { source: "result.json" }
    );

    expect(status.status).toBe("INVALID");
    expect(status.missingEvidence).toContainEqual({ path: `result.json#${STARTUP}`, reason: "duplicate timing lane record" });
  });

  it("fails closed when the required-lane list is EMPTY", () => {
    // A gate that requires nothing certifies nothing. Without this, `--lanes ''` would be the
    // cheapest way to make the check green.
    const status = evaluatePerfTimingResult(completeResult(), { source: "result.json", requiredLanes: [] });

    expect(status.status).toBe("INVALID");
    expect(status.missingEvidence).toContainEqual({ path: "result.json", reason: "no required timing lanes configured" });
  });

  it("accepts an explicit narrower required set when that set is fully satisfied", () => {
    const status = evaluatePerfTimingResult(completeResult([okLane(HOT)]), {
      source: "result.json",
      requiredLanes: [HOT]
    });

    expect(status.status).toBe("VALID");
    expect(status.requiredLanes).toEqual([HOT]);
  });

  it("still rejects a non-required lane that reports skipped", () => {
    // An extra lane is evidence too: if it ran and bailed, the run is not clean.
    const status = evaluatePerfTimingResult(
      completeResult([okLane(HOT), okLane(STARTUP), { lane: "cli.vault-sync.bulk", status: "skipped" }]),
      { source: "result.json" }
    );

    expect(status.status).toBe("INVALID");
    expect(status.missingEvidence).toContainEqual({
      path: "result.json#cli.vault-sync.bulk",
      reason: "timing lane reported skipped"
    });
  });

  it("defaults the source label when the caller supplies none", () => {
    expect(evaluatePerfTimingResult(undefined).source).toBe("timing-result");
  });
});

describe("readPerfTimingStatus", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "serai-perf-timing-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function write(name: string, body: string): string {
    const path = join(dir, name);
    writeFileSync(path, body);
    return path;
  }

  it("rejects an ABSENT result file", () => {
    const path = join(dir, "never-written.json");
    const status = readPerfTimingStatus({ path });

    expect(status.status).toBe("INVALID");
    expect(status.missingEvidence).toEqual([{ path, reason: "timing result file is absent" }]);
  });

  it.each([
    ["an empty file", "", "timing result file is empty"],
    ["a whitespace-only file", "   \n\t ", "timing result file is empty"],
    ["a truncated JSON file", '{"schemaVersion":', "timing result is not valid JSON"],
    ["a non-JSON file", "not json at all", "timing result is not valid JSON"]
  ])("rejects %s", (_label, body, reason) => {
    const path = write("result.json", body);
    const status = readPerfTimingStatus({ path });

    expect(status.status).toBe("INVALID");
    expect(status.missingEvidence).toEqual([{ path, reason }]);
  });

  it("rejects a directory handed in where a result file was expected, without throwing", () => {
    // EISDIR, not ENOENT: the reader must classify it rather than crash the required job.
    const status = readPerfTimingStatus({ path: dir });

    expect(status.status).toBe("INVALID");
    expect(reasons(status.missingEvidence)[0]).toMatch(/^timing result could not be read: /);
  });

  it("reads and accepts a complete result from disk", () => {
    const path = write("result.json", JSON.stringify(completeResult()));
    const status = readPerfTimingStatus({ path });

    expect(status.status).toBe("VALID");
    expect(status.missingEvidence).toEqual([]);
    expect(status.source).toBe(path);
  });

  it("reads and rejects a skipped lane from disk", () => {
    const path = write(
      "result.json",
      JSON.stringify(completeResult([okLane(HOT), { lane: STARTUP, status: "skipped", reason: "opt-in off" }]))
    );
    const status = readPerfTimingStatus({ path });

    expect(status.status).toBe("INVALID");
    expect(status.missingEvidence).toContainEqual({ path: `${path}#${STARTUP}`, reason: "timing lane reported skipped" });
  });

  it("keeps the empty-required-lanes complaint even when the file is unreadable", () => {
    const path = write("result.json", "");
    const status = readPerfTimingStatus({ path, requiredLanes: [] });

    expect(status.status).toBe("INVALID");
    expect(reasons(status.missingEvidence)).toEqual([
      "no required timing lanes configured",
      "timing result file is empty"
    ]);
  });

  it("honours an explicit source label over the path", () => {
    const path = write("result.json", JSON.stringify(completeResult([okLane(HOT)])));
    const status = readPerfTimingStatus({ path, source: "required-perf-job" });

    expect(status.source).toBe("required-perf-job");
    expect(status.missingEvidence).toContainEqual({
      path: `required-perf-job#${STARTUP}`,
      reason: "required timing lane is absent from the result"
    });
  });
});

describe("runPerfTimingStatusCli", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "serai-perf-timing-cli-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  /** Capture stdout for exactly the duration of the call so no reporter output leaks in. */
  function run(argv: string[]): { code: number; stdout: string } {
    const original = process.stdout.write.bind(process.stdout);
    let stdout = "";
    process.stdout.write = ((chunk: string | Uint8Array) => {
      stdout += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
      return true;
    }) as typeof process.stdout.write;
    try {
      return { code: runPerfTimingStatusCli(argv), stdout };
    } finally {
      process.stdout.write = original;
    }
  }

  it("exits 0 and prints a VALID status for a complete result", () => {
    const path = join(dir, "result.json");
    writeFileSync(path, JSON.stringify(completeResult()));

    const { code, stdout } = run(["--result", path]);
    expect(code).toBe(0);
    expect(JSON.parse(stdout).status).toBe("VALID");
  });

  it("exits 2 when the result file is absent — silence is never a pass", () => {
    const { code, stdout } = run(["--result", join(dir, "missing.json")]);

    expect(code).toBe(2);
    expect(JSON.parse(stdout).status).toBe("INVALID");
  });

  it("exits 2 when a lane reports skipped", () => {
    const path = join(dir, "result.json");
    writeFileSync(path, JSON.stringify(completeResult([okLane(HOT), { lane: STARTUP, status: "skipped" }])));

    expect(run(["--result", path]).code).toBe(2);
  });

  it("honours an explicit --lanes override", () => {
    const path = join(dir, "result.json");
    writeFileSync(path, JSON.stringify(completeResult([okLane(HOT)])));

    expect(run(["--result", path, "--lanes", HOT]).code).toBe(0);
    expect(run(["--result", path, "--lanes", `${HOT},${STARTUP}`]).code).toBe(2);
  });

  it("exits 2 rather than 0 when --lanes is emptied", () => {
    const path = join(dir, "result.json");
    writeFileSync(path, JSON.stringify(completeResult()));

    const { code, stdout } = run(["--result", path, "--lanes", "  ,  "]);
    expect(code).toBe(2);
    expect(JSON.parse(stdout).missingEvidence).toContainEqual({
      path,
      reason: "no required timing lanes configured"
    });
  });

  it.each([
    [[], /^missing --result$/],
    [["--lanes", "a"], /^missing --result$/],
    [["--result"], /^--result requires a path$/],
    [["--result", "--lanes", "a"], /^--result requires a path$/],
    [["--result", ""], /^--result requires a path$/],
    [["--result", "old.json", "--result", "--lanes", "a"], /^--result requires a path$/],
    [["--result", "old.json", "--lanes"], /^--lanes requires a value$/],
    [["--result", "old.json", "--lanes", ""], /^--lanes requires a value$/],
    [["--lanes", "--result", "old.json"], /^--lanes requires a value$/],
    [["--result", "old.json", "--lanes", "a", "--lanes", "--result", "new.json"], /^--lanes requires a value$/],
    [["--bogus"], /^unexpected argument --bogus$/]
  ])("throws on malformed argv %j", (argv, message) => {
    expect(() => runPerfTimingStatusCli(argv as string[])).toThrow(message as RegExp);
  });
});
