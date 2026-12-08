import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import {
  createDemoDataset,
  createEmptyDataset,
  createReceipt,
  MirrorSnapshotStore,
  persistMirrorSnapshot
} from "@serai/core";
import { PERF_TIMING_LANE_HOOK_HOT_PATH, recordPerfTimingLane } from "./perf-timing-lane.js";

// Regression guard for the local-first hook hot path (PRD docs/prd/local-first-hook-sync.md
// §7.2). The original hook read 12–57 s of transatlantic Supabase I/O per message
// (docs/prd/local-first-hook-sync.md §2.1; the historical report path is a tombstone).
// The fix moves the
// hot path onto a warm on-disk mirror read with ZERO network. These tests pin that:
// the structural one (always runs, environment-independent) proves the mirror store
// uses the SYNC, network-free read path; the latency one (skippable) proves the read
// stays in the single-digit-ms budget so a future change that reintroduces network
// or heavy per-hook work trips CI. Full process-level numbers (incl. node/oclif
// startup, the separate slim-hook lane) come from apps/cli/scripts/bench-hook-latency.mjs.

const WS = "ws_demo";
const PROJ = "proj_serai";
const SURFACE = "claude-code";

const tmpRoots: string[] = [];
function warmMirrorDir() {
  const dir = join(mkdtempSync(join(tmpdir(), "serai-hooklat-")), "cache");
  tmpRoots.push(dir);
  persistMirrorSnapshot(dir, createDemoDataset(), { workspaceId: WS, projectId: PROJ });
  return dir;
}

afterEach(() => {
  while (tmpRoots.length) {
    try {
      rmSync(join(tmpRoots.pop() as string, ".."), { recursive: true, force: true });
    } catch {
      // best-effort tmp cleanup
    }
  }
});

describe("local-first hook hot path — network-free read", () => {
  it("the mirror store exposes the SYNC getContext and omits getContextAsync", () => {
    // getRuntimeContext (apps/cli/src/runtime-store.ts) prefers getContextAsync when present;
    // the mirror store deliberately omits it so a cold hook reads the warm snapshot
    // synchronously with no network round-trip. If this ever gains getContextAsync the
    // hot path silently regresses to the remote read this whole feature removed.
    const store = new MirrorSnapshotStore(createEmptyDataset(), warmMirrorDir(), { clone: false });
    expect(typeof store.getContext).toBe("function");
    expect((store as { getContextAsync?: unknown }).getContextAsync).toBeUndefined();
  });

  it("warm-boots the bound scope from snapshot.json with no store hydration", () => {
    // A fresh process constructs the store from disk only — no refresh()/network. The
    // bundle must already carry the bound workspace/project, proving the read is served
    // entirely from the local mirror.
    const dir = warmMirrorDir();
    const ctx = new MirrorSnapshotStore(createEmptyDataset(), dir, { clone: false }).getContext({
      workspaceId: WS,
      projectId: PROJ,
      surface: SURFACE
    });
    expect(ctx.workspace?.id).toBe(WS);
    expect(ctx.project?.id).toBe(PROJ);
  });

  it("records an audit write to the outbox without touching the network", () => {
    const dir = warmMirrorDir();
    const store = new MirrorSnapshotStore(createEmptyDataset(), dir, { clone: false });
    expect(store.hasPendingOutbox()).toBe(false);
    store.appendReceipt(
      createReceipt({
        workspaceId: WS,
        projectId: PROJ,
        actorId: "agent_claude_code",
        sessionId: "test",
        toolName: "test.noop",
        riskLevel: "read",
        status: "executed",
        input: { probe: true }
      })
    );
    expect(store.hasPendingOutbox()).toBe(true);
  });
});

// Explicit benchmark lane. The structural test above remains in the default suite;
// raw scheduler time runs only when an operator requests wall-clock benchmarks.
const runWallClockBenchmarks = process.env.SERAI_RUN_WALL_CLOCK_BENCHMARKS === "1";
let hotPathLaneRecorded = false;
let hotPathMeasurement: { samples: number; metrics: Record<string, number> } | undefined;

// W-36-23. The opt-in above is correct — scheduler noise must never fail a functional suite — but
// it made "never ran" indistinguishable from "ran and passed". So when a required timing job points
// SERAI_PERF_TIMING_RESULT at an artifact, this lane always reports SOMETHING: `ok` with the
// measurements when it completes, otherwise `skipped`/`failed` with the reason. The bench reader
// (packages/bench/src/system-eval/perf/timing-status.ts) treats every non-ok outcome as INVALID, so
// absence can no longer be laundered into a pass. With the env var unset this writes nothing.
afterAll(() => {
  if (hotPathLaneRecorded) return;
  recordPerfTimingLane({
    lane: PERF_TIMING_LANE_HOOK_HOT_PATH,
    status: runWallClockBenchmarks ? "failed" : "skipped",
    reason: runWallClockBenchmarks
      ? "benchmark lane did not complete"
      : "SERAI_RUN_WALL_CLOCK_BENCHMARKS is not 1"
  });
});

describe.runIf(runWallClockBenchmarks)("local-first hook hot path — latency budget", () => {
  // `ok` must mean MEASURED AND WITHIN BUDGET, so it is derived from the task result rather than
  // from a line at the end of the test body: on the timeout path vitest fails the test while the
  // synchronous body runs to completion, and a trailing `recordPerfTimingLane` would have written
  // `ok` for a lane the suite had already failed.
  afterEach((ctx) => {
    hotPathLaneRecorded = true;
    const state = ctx.task.result?.state;
    recordPerfTimingLane(
      state === "pass" && hotPathMeasurement
        ? { lane: PERF_TIMING_LANE_HOOK_HOT_PATH, status: "ok", ...hotPathMeasurement }
        : {
            lane: PERF_TIMING_LANE_HOOK_HOT_PATH,
            status: "failed",
            reason: `benchmark lane did not pass (${state ?? "unknown"})`
          }
    );
  });

  it("warm read + getContext + outbox write stays well under the 50ms hot-path budget", () => {
    const dir = warmMirrorDir();
    const mkReceipt = (i: number) =>
      createReceipt({
        workspaceId: WS,
        projectId: PROJ,
        actorId: "agent_claude_code",
        sessionId: "perf",
        toolName: "perf.noop",
        riskLevel: "read",
        status: "executed",
        input: { i }
      });
    // Each iteration models a fresh cold-hook process: re-read snapshot.json, build the
    // context bundle, append one audit write.
    const run = (i: number) => {
      const store = new MirrorSnapshotStore(createEmptyDataset(), dir, { clone: false });
      store.getContext({ workspaceId: WS, projectId: PROJ, surface: SURFACE });
      store.appendReceipt(mkReceipt(i));
    };
    for (let i = 0; i < 10; i++) run(i); // warmup (JIT)
    const samples: number[] = [];
    for (let i = 0; i < 120; i++) {
      const t0 = performance.now();
      run(i);
      samples.push(performance.now() - t0);
    }
    samples.sort((a, b) => a - b);
    const p50 = samples[Math.floor(0.5 * samples.length)];
    const p99 = samples[Math.floor(0.99 * samples.length)];
    hotPathMeasurement = { samples: samples.length, metrics: { p50_ms: p50 as number, p99_ms: p99 as number } };
    expect(p50).toBeLessThan(50);
    expect(p99).toBeLessThan(150);
  });
});
