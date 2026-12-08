import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  PERF_TIMING_LANE_HOOK_HOT_PATH,
  PERF_TIMING_LANE_HOOK_STARTUP,
  PERF_TIMING_RESULT_SCHEMA_VERSION,
  perfTimingResultPath,
  recordPerfTimingLane
} from "./perf-timing-lane.js";

// W-36-23. The emitting half of the timing-evidence contract lives here because the lanes that
// produce it are CLI tests; the consuming half (`readPerfTimingStatus`) is pinned in
// packages/bench/test/system-eval/perf/timing-status.test.ts. These tests hold three things:
// the emitter is a hard no-op unless explicitly switched on, the artifact it writes is the shape
// the bench reader accepts, and the two opt-in perf lanes are actually wired to it while keeping
// their opt-in structure.

const cliRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = resolve(cliRoot, "..", "..");
const benchTimingStatusSrc = join(repoRoot, "packages", "bench", "src", "system-eval", "perf", "timing-status.ts");

let dir: string;
let artifact: string;
const originalResultPath = process.env.SERAI_PERF_TIMING_RESULT;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "serai-perf-timing-emit-"));
  artifact = join(dir, "nested", "timing-result.json");
  process.env.SERAI_PERF_TIMING_RESULT = artifact;
});

afterEach(() => {
  if (originalResultPath === undefined) delete process.env.SERAI_PERF_TIMING_RESULT;
  else process.env.SERAI_PERF_TIMING_RESULT = originalResultPath;
  rmSync(dir, { recursive: true, force: true });
});

function readArtifact(): {
  schemaVersion: string;
  lanes: Array<{ lane: string; status: string; reason?: string; measuredAt: string }>;
} {
  return JSON.parse(readFileSync(artifact, "utf8"));
}

describe("perfTimingResultPath", () => {
  it("reports the configured artifact path", () => {
    expect(perfTimingResultPath()).toBe(artifact);
  });

  it.each([
    ["unset", undefined],
    ["empty", ""],
    ["whitespace", "   "]
  ])("returns undefined when SERAI_PERF_TIMING_RESULT is %s", (_label, value) => {
    if (value === undefined) delete process.env.SERAI_PERF_TIMING_RESULT;
    else process.env.SERAI_PERF_TIMING_RESULT = value;

    expect(perfTimingResultPath()).toBeUndefined();
  });
});

describe("recordPerfTimingLane", () => {
  it.each([
    ["unset", undefined],
    ["empty", ""],
    ["whitespace", "   "]
  ])("is a hard no-op when SERAI_PERF_TIMING_RESULT is %s", (_label, value) => {
    if (value === undefined) delete process.env.SERAI_PERF_TIMING_RESULT;
    else process.env.SERAI_PERF_TIMING_RESULT = value;

    expect(recordPerfTimingLane({ lane: PERF_TIMING_LANE_HOOK_HOT_PATH, status: "ok", metrics: { p50_ms: 1 } })).toBe(
      false
    );
    expect(existsSync(artifact)).toBe(false);
  });

  it("writes a schema-stamped artifact and creates its parent directory", () => {
    expect(recordPerfTimingLane({ lane: PERF_TIMING_LANE_HOOK_HOT_PATH, status: "ok", metrics: { p50_ms: 2.5 } })).toBe(
      true
    );

    const result = readArtifact();
    expect(result.schemaVersion).toBe(PERF_TIMING_RESULT_SCHEMA_VERSION);
    expect(result.lanes).toHaveLength(1);
    expect(result.lanes[0]).toMatchObject({ lane: PERF_TIMING_LANE_HOOK_HOT_PATH, status: "ok" });
  });

  it("stamps measuredAt when the caller supplies none, and preserves an explicit one", () => {
    recordPerfTimingLane({ lane: PERF_TIMING_LANE_HOOK_HOT_PATH, status: "ok", metrics: { p50_ms: 1 } });
    const stamped = readArtifact().lanes[0]!;
    expect(new Date(stamped.measuredAt).toISOString()).toBe(stamped.measuredAt);

    recordPerfTimingLane({
      lane: PERF_TIMING_LANE_HOOK_STARTUP,
      status: "ok",
      measuredAt: "2026-09-16T12:00:00.000Z",
      metrics: { hub_p50_ms: 400 }
    });
    expect(readArtifact().lanes.find((lane) => lane.lane === PERF_TIMING_LANE_HOOK_STARTUP)).toMatchObject({
      measuredAt: "2026-09-16T12:00:00.000Z"
    });
  });

  it("MERGES a second lane into the same artifact instead of clobbering the first", () => {
    // The two lanes live in separate test files and run as separate suites; the artifact has to
    // accumulate or the required job would only ever see whichever file ran last.
    recordPerfTimingLane({ lane: PERF_TIMING_LANE_HOOK_HOT_PATH, status: "ok", metrics: { p50_ms: 2 } });
    recordPerfTimingLane({ lane: PERF_TIMING_LANE_HOOK_STARTUP, status: "ok", metrics: { hub_p50_ms: 400 } });

    expect(readArtifact().lanes.map((lane) => lane.lane)).toEqual([
      PERF_TIMING_LANE_HOOK_HOT_PATH,
      PERF_TIMING_LANE_HOOK_STARTUP
    ]);
  });

  it("REPLACES a lane record with the same id rather than emitting a duplicate", () => {
    // The bench reader treats duplicates as INVALID, so an `ok` that lands after a `skipped`
    // placeholder must overwrite it, not stack on top of it.
    recordPerfTimingLane({ lane: PERF_TIMING_LANE_HOOK_HOT_PATH, status: "skipped", reason: "opt-in off" });
    recordPerfTimingLane({ lane: PERF_TIMING_LANE_HOOK_HOT_PATH, status: "ok", metrics: { p50_ms: 2 } });

    const lanes = readArtifact().lanes;
    expect(lanes).toHaveLength(1);
    expect(lanes[0]).toMatchObject({ lane: PERF_TIMING_LANE_HOOK_HOT_PATH, status: "ok" });
  });

  it("rebuilds from scratch over a corrupt pre-existing artifact instead of throwing", () => {
    const flat = join(dir, "flat.json");
    writeFileSync(flat, "{ not json");
    process.env.SERAI_PERF_TIMING_RESULT = flat;

    expect(recordPerfTimingLane({ lane: PERF_TIMING_LANE_HOOK_STARTUP, status: "ok", metrics: { hub_p50_ms: 1 } })).toBe(
      true
    );
    const rebuilt = JSON.parse(readFileSync(flat, "utf8")) as { schemaVersion: string; lanes: unknown[] };
    expect(rebuilt.schemaVersion).toBe(PERF_TIMING_RESULT_SCHEMA_VERSION);
    expect(rebuilt.lanes).toHaveLength(1);
  });

  it("leaves no temp file behind", () => {
    recordPerfTimingLane({ lane: PERF_TIMING_LANE_HOOK_HOT_PATH, status: "ok", metrics: { p50_ms: 2 } });
    expect(existsSync(`${artifact}.${process.pid}.tmp`)).toBe(false);
  });

  it("records a skipped lane with its reason — the case that used to be silence", () => {
    recordPerfTimingLane({
      lane: PERF_TIMING_LANE_HOOK_STARTUP,
      status: "skipped",
      reason: "SERAI_RUN_WALL_CLOCK_BENCHMARKS is not 1"
    });

    expect(readArtifact().lanes[0]).toMatchObject({
      status: "skipped",
      reason: "SERAI_RUN_WALL_CLOCK_BENCHMARKS is not 1"
    });
  });
});

describe("timing-evidence cross-package contract", () => {
  // The emitter cannot import the bench reader (that would drag the whole measurement barrel into
  // a latency test), so the shared literals are duplicated. This is what stops them drifting.
  const benchSource = readFileSync(benchTimingStatusSrc, "utf8");

  it("shares the schema version with the bench reader", () => {
    expect(benchSource).toContain(`export const PERF_TIMING_RESULT_SCHEMA_VERSION = "${PERF_TIMING_RESULT_SCHEMA_VERSION}"`);
  });

  it.each([
    ["hot path", PERF_TIMING_LANE_HOOK_HOT_PATH],
    ["startup", PERF_TIMING_LANE_HOOK_STARTUP]
  ])("shares the %s lane id with the bench reader", (_label, lane) => {
    expect(benchSource).toContain(`"${lane}"`);
  });

  it("is listed as a required lane on the reading side, so an absent emitter is INVALID", () => {
    const required = benchSource.slice(benchSource.indexOf("PERF_TIMING_REQUIRED_LANES"));
    expect(required).toContain("hookHotPath");
    expect(required).toContain("hookStartup");
  });
});

describe("opt-in perf lanes stay opt-in while reporting their outcome", () => {
  it.each([
    ["hook-latency", "hook-latency.perf.test.ts", PERF_TIMING_LANE_HOOK_HOT_PATH],
    ["hook-startup", "hook-startup.perf.test.ts", PERF_TIMING_LANE_HOOK_STARTUP]
  ])("%s keeps its wall-clock opt-in AND emits a lane record", (_label, file, _lane) => {
    const source = readFileSync(join(cliRoot, "test", file), "utf8");

    // The opt-in must survive: raw scheduler time never fails the default functional suite.
    expect(source).toContain('process.env.SERAI_RUN_WALL_CLOCK_BENCHMARKS === "1"');
    expect(source).toContain("describe.runIf(");
    // …but the lane must no longer be able to stay silent about not running.
    expect(source).toContain("recordPerfTimingLane");
    expect(source).toContain('status: "ok"');
    expect(source).toMatch(/status: (runWallClockBenchmarks|ran) \? "failed" : "skipped"/);
  });
});
