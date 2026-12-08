import { describe, expect, it } from "vitest";
import { buildLivePaths } from "../../src/system-eval/attribution-bridge.js";
import { buildDelayLedger } from "../../src/system-eval/attribution.js";
import type { collectPerfEvidence } from "../../src/system-eval/perf/collectors/index.js";

/**
 * attribution-bridge tests. The bridge is the LIVE INPUT BOUNDARY: it turns real
 * probes into PathInput[]. All probes are INJECTED here (synthetic perf metrics,
 * a fixed latency p50, a controllable readJson) so every assertion is exact and
 * deterministic — no wall-clock, no disk, no real micro-bench variance.
 */

/** A synthetic perf-evidence result carrying the metric keys the bridge reads. */
function fakePerf(overrides: Record<string, number> = {}) {
  return () =>
    ({
      metrics: {
        "context.compile.ms_estimate": 1.6,
        "context.frame.trim_tokenizations": 7,
        "local_io.frame_cache.ms_estimate": 0.064,
        "local_io.outbox.ms_estimate": 0.256,
        "local_io.refresh_structure.ms_estimate": 0.016,
        ...overrides
      },
      quality: { floors: {}, signals: {}, invariants: {}, coverage: {} },
      collectors: {},
      artifactPaths: []
    }) as unknown as ReturnType<typeof collectPerfEvidence>;
}

const fakeLatency = (p50Ms = 10.5) => () => ({ p50Ms });

const baseDeps = (overrides: Partial<Parameters<typeof buildLivePaths>[1]> = {}) => ({
  perf: fakePerf(),
  latency: fakeLatency(),
  ...overrides
});

describe("buildLivePaths — in-process evidence", () => {
  it("emits bundle-frame and local-io from available inputs, no external report", () => {
    const { paths, sources } = buildLivePaths({ root: "/x" }, baseDeps());
    const ids = paths.map((p) => p.path);
    expect(ids).toContain("bundle-frame");
    expect(ids).toContain("local-io");
    expect(ids).not.toContain("session-start");
    expect(ids).not.toContain("hook-warm");
    expect(sources).toMatchObject({ perf: true, latency: true, coldStart: false, hookLatency: false });
  });

  it("keeps timed latency measured and labels the byte-derived compile proxy as an estimate", () => {
    const { paths } = buildLivePaths({ root: "/x" }, baseDeps({ latency: fakeLatency(10.5) }));
    const bundle = paths.find((p) => p.path === "bundle-frame")!;
    const build = bundle.stages.find((s) => s.stage === "context.bundle-frame build")!;
    const compile = bundle.stages.find((s) => s.stage === "frame compile serialize")!;
    expect(build.ms).toBe(10.5);
    expect(build.source).toBe("measured");
    expect(compile.ms).toBe(1.6);
    expect(compile.source).toBe("estimate");
    expect(compile.note).toContain("not timed milliseconds");
  });

  it("carries the trim_tokenizations COUNT as a NOTE, never converts a count to ms", () => {
    const { paths } = buildLivePaths({ root: "/x" }, baseDeps());
    const bundle = paths.find((p) => p.path === "bundle-frame")!;
    const build = bundle.stages.find((s) => s.stage === "context.bundle-frame build")!;
    expect(build.note).toContain("7");
    expect(build.note).toMatch(/trim tokenization/i);
    // No stage's ms equals the raw count 7 (the count must never become ms).
    expect(bundle.stages.some((s) => s.ms === 7)).toBe(false);
  });

  it("keeps operation-count proxy values while refusing to label them timed milliseconds", () => {
    const { paths } = buildLivePaths({ root: "/x" }, baseDeps());
    const local = paths.find((p) => p.path === "local-io")!;
    expect(local.stages.map((s) => s.ms).sort((a, b) => a - b)).toEqual([0.016, 0.064, 0.256]);
    expect(local.stages.every((s) => s.source === "estimate" && s.note?.includes("not timed milliseconds"))).toBe(true);
  });

  it("runs end-to-end through the engine with REAL probe numbers (not the frozen demo)", () => {
    const { paths } = buildLivePaths({ root: "/x" }, baseDeps({ latency: fakeLatency(10.5) }));
    const ledger = buildDelayLedger(paths, "STAMP");
    // 10.5 + 1.6 + 0.064 + 0.256 + 0.016 = 12.436 → rounded
    expect(ledger.totalMs).toBeCloseTo(12.436, 3);
    // nowhere near the frozen 1467ms demo total
    expect(ledger.totalMs).toBeLessThan(100);
    // bundle-frame's single frame compile must NOT be flagged
    expect(ledger.antipatterns).toEqual([]);
  });

  it("is deterministic: same injected deps → same paths", () => {
    const a = buildLivePaths({ root: "/x" }, baseDeps());
    const b = buildLivePaths({ root: "/x" }, baseDeps());
    expect(a.paths).toEqual(b.paths);
  });

  it("omits local-io entirely when no local_io metrics are present", () => {
    const perf = () =>
      ({
        metrics: { "context.compile.ms_estimate": 1.6 },
        quality: { floors: {} },
        collectors: {},
        artifactPaths: []
      }) as unknown as ReturnType<typeof collectPerfEvidence>;
    const { paths } = buildLivePaths({ root: "/x" }, { perf, latency: fakeLatency() });
    expect(paths.map((p) => p.path)).not.toContain("local-io");
    expect(paths.map((p) => p.path)).toContain("bundle-frame");
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, -1])("does not replace unavailable timed latency (%s) with a measured zero", (p50Ms) => {
    const { paths, sources } = buildLivePaths({ root: "/x" }, baseDeps({ latency: fakeLatency(p50Ms) }));
    expect(sources.latency).toBe(false);
    expect(paths.flatMap((path) => path.stages).some((stage) => stage.source === "measured")).toBe(false);
    expect(paths.flatMap((path) => path.stages).some((stage) => stage.stage === "context.bundle-frame build")).toBe(false);
  });
});

describe("buildLivePaths — external big-path ingestion (cold-start / hook-latency)", () => {
  it("emits session-start with a MEASURED total and ESTIMATE sub-stages from a cold-start report", () => {
    const report = { warm: { p50: 1200 } };
    const { paths, sources } = buildLivePaths(
      { root: "/x", coldStartPath: "/cold.json" },
      baseDeps({ readJson: () => report })
    );
    const ss = paths.find((p) => p.path === "session-start")!;
    expect(ss).toBeDefined();
    expect(sources.coldStart).toBe(true);
    // total is the measured warm p50, distributed across the sub-stages
    const total = ss.stages.reduce((acc, s) => acc + s.ms, 0);
    expect(total).toBeCloseTo(1200, 6);
    // every sub-stage is tagged estimate (the split is not independently measured)
    expect(ss.stages.every((s) => s.source === "estimate")).toBe(true);
  });

  it("uses a cold-start import breakdown as a measured floor and estimates the remaining split", () => {
    const report = { warm: { p50: 1200 }, breakdown: { nodeCoreImportP50Ms: 300 } };
    const { paths, sources } = buildLivePaths(
      { root: "/x", coldStartPath: "/cold.json" },
      baseDeps({ readJson: () => report })
    );
    const ss = paths.find((p) => p.path === "session-start")!;

    expect(sources.coldStart).toBe(true);
    expect(ss.stages.reduce((acc, s) => acc + s.ms, 0)).toBeCloseTo(1200, 6);

    const importFloor = ss.stages.find((s) => s.stage === "node+core import")!;
    expect(importFloor.ms).toBe(300);
    expect(importFloor.source).toBe("measured");
    expect(importFloor.note).toBe("bench-cold-start breakdown");

    const hydrate = ss.stages.find((s) => s.stage === "hydrate reads")!;
    const compile = ss.stages.find((s) => s.stage === "session-start frame compile")!;
    const serialize = ss.stages.find((s) => s.stage === "serialize frame")!;
    expect(hydrate.source).toBe("estimate");
    expect(compile.source).toBe("estimate");
    expect(serialize.source).toBe("estimate");
    expect(hydrate.ms).toBeCloseTo((520 / 790) * 900, 6);
    expect(compile.ms).toBeCloseTo((210 / 790) * 900, 6);
    expect(serialize.ms).toBeCloseTo((60 / 790) * 900, 6);
  });

  it("falls back to the all-estimate cold-start split when the import floor exceeds the total", () => {
    const report = { warm: { p50: 1200 }, breakdown: { nodeCoreImportP50Ms: 1300 } };
    const { paths } = buildLivePaths(
      { root: "/x", coldStartPath: "/cold.json" },
      baseDeps({ readJson: () => report })
    );
    const ss = paths.find((p) => p.path === "session-start")!;

    expect(ss.stages.reduce((acc, s) => acc + s.ms, 0)).toBeCloseTo(1200, 6);
    expect(ss.stages.every((s) => s.source === "estimate")).toBe(true);
    expect(ss.stages.find((s) => s.stage === "node+core import")?.note).toBeUndefined();
  });

  it("the cold-start session-start split reflects one frame compile after hook metadata reuse", () => {
    const { paths } = buildLivePaths(
      { root: "/x", coldStartPath: "/cold.json" },
      baseDeps({ readJson: () => ({ warm: { p50: 1200 } }) })
    );
    const ledger = buildDelayLedger(paths, "STAMP");
    const ss = ledger.paths.find((p) => p.path === "session-start")!;
    const compiles = ss.stages.filter((s) => s.cause === "frame compile");
    expect(compiles).toHaveLength(1);
    expect(compiles[0]?.stage).toBe("session-start frame compile");
    expect(compiles.every((s) => s.knownAntipattern)).toBe(false);
    expect(compiles.every((s) => s.source === "estimate")).toBe(true);
    expect(ledger.antipatterns).toEqual([]);
  });

  it("emits hook-warm with a measured total + estimate split from a hook-latency report", () => {
    const { paths, sources } = buildLivePaths(
      { root: "/x", hookLatencyPath: "/hook.json" },
      baseDeps({ readJson: () => ({ warm: { p50: 239 } }) })
    );
    const hw = paths.find((p) => p.path === "hook-warm")!;
    expect(hw).toBeDefined();
    expect(sources.hookLatency).toBe(true);
    expect(hw.stages.reduce((a, s) => a + s.ms, 0)).toBeCloseTo(239, 6);
    expect(hw.stages.every((s) => s.source === "estimate")).toBe(true);
  });

  it("OMITS the path and does NOT throw when the report read throws", () => {
    const { paths, sources } = buildLivePaths(
      { root: "/x", coldStartPath: "/missing.json" },
      baseDeps({
        readJson: () => {
          throw new Error("ENOENT");
        }
      })
    );
    expect(paths.map((p) => p.path)).not.toContain("session-start");
    expect(sources.coldStart).toBe(false);
    // in-process measured paths still present
    expect(paths.map((p) => p.path)).toContain("bundle-frame");
  });

  it("OMITS the path when the report is garbled (no usable warm p50)", () => {
    const { paths, sources } = buildLivePaths(
      { root: "/x", coldStartPath: "/garbled.json" },
      baseDeps({ readJson: () => ({ nonsense: true }) })
    );
    expect(paths.map((p) => p.path)).not.toContain("session-start");
    expect(sources.coldStart).toBe(false);
  });
});
