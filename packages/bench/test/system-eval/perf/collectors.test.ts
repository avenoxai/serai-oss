import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { createPerfCapture } from "../../../src/system-eval/perf/capture.js";
import { collectPerfEvidence } from "../../../src/system-eval/perf/collectors/index.js";
import { collectDatabaseMetrics } from "../../../src/system-eval/perf/collectors/database.js";
import { collectTransportMetrics } from "../../../src/system-eval/perf/collectors/transport.js";
import type { PerfGoal } from "../../../src/system-eval/perf/types.js";
import { measurePerfMicroBenches } from "../../../src/system-eval/perf/microbenches.js";

const repoRoot = fileURLToPath(new URL("../../../../../", import.meta.url));

describe("structural perf collectors", () => {
  it("produce deterministic metrics, quality signals, and artifact paths", () => {
    const first = collectPerfEvidence(repoRoot);
    const second = collectPerfEvidence(repoRoot);
    expect(second).toEqual(first);
    expect(first.collectors).toMatchObject({
      database: { enabled: true, status: "ok" },
      context: { enabled: true, status: "ok" },
      "local-io": {
        enabled: true,
        status: "ok",
        reason: expect.stringContaining("web.first_load_js_kb unavailable")
      },
      transport: { enabled: true, status: "ok" },
      quality: { enabled: true, status: "ok" }
    });
    expect(first.metrics["context.mcp.hydration_reads"]).toBeGreaterThanOrEqual(1);
    expect(first.metrics["web.agents_overview.query_count"]).toBeGreaterThan(0);
    expect(first.metrics["context.refresh.reads_by_facet"]).toBeGreaterThanOrEqual(1);
    expect(first.metrics["context.compile.bytes"]).toBeGreaterThan(0);
    expect(first.metrics["context.frame.trim_passes"]).toBeGreaterThan(0);
    expect(first.metrics["local_io.frame_cache.bytes"]).toBeGreaterThan(0);
    expect(first.metrics["local_io.outbox.bytes"]).toBeGreaterThan(0);
    expect(first.metrics["transport.command_center_source_tokens"]).toBeGreaterThan(0);
    expect(first.metrics).not.toHaveProperty("web.first_load_js_kb");
    expect(first.quality.floors?.l0_composite).toBe(1);
    expect(first.artifactPaths).toContain("apps/mcp-server/src/server-context.ts");
  });

  it("keeps the database and transport source counts, now declared structural", () => {
    // The values themselves are unchanged by W-36-3; what is new is that they no longer
    // masquerade as measurements. Both collectors still emit every key they emitted before.
    const database = collectDatabaseMetrics(repoRoot);
    const transport = collectTransportMetrics(repoRoot);

    expect(Object.keys(database.metrics).sort()).toEqual([
      "web.agents_overview.integration_fanout",
      "web.agents_overview.query_count",
      "web.agents_overview.serial_awaits"
    ]);
    expect(database.metrics["web.agents_overview.query_count"]).toBeGreaterThan(0);
    expect(Object.values(database.metricProvenance)).toEqual(["structural", "structural", "structural"]);
    expect(database.evidence).toMatchObject({ enabled: true, status: "ok", provenance: "structural" });

    expect(transport.metrics["web.command_center.dashboard_queries"]).toBeGreaterThanOrEqual(0);
    expect(transport.metrics["transport.command_center_source_tokens"]).toBeGreaterThan(0);
    expect(Object.values(transport.metricProvenance).every((value) => value === "structural")).toBe(true);
    expect(transport.evidence).toMatchObject({ enabled: true, status: "ok", provenance: "structural" });
  });

  it("keeps collected evidence when supplemental measurements are supplied", () => {
    const goal = {
      goalId: "supplemental-evidence",
      requiredCollectors: ["context", "missing-required"],
      metrics: [],
      quality: {
        absoluteFloors: [],
        baselineNonRegression: [],
        exactInvariants: [],
        minimumSignalCoverageRatio: 0
      },
      protectedArtifacts: []
    } as unknown as PerfGoal;

    const capture = createPerfCapture({
      goal,
      ref: "candidate",
      profile: "test",
      root: repoRoot,
      quality: { floors: { l2_delta_success_pp: 12 } }
    });

    expect(capture.collectors.context).toMatchObject({ enabled: true, status: "ok" });
    expect(capture.collectors["missing-required"]).toMatchObject({
      enabled: true,
      status: "failed"
    });
    expect(capture.metrics["context.mcp.hydration_reads"]).toBeGreaterThanOrEqual(1);
    expect(capture.quality.floors.l2_delta_success_pp).toBe(12);
    expect(capture.quality.floors.l0_composite).toBe(1);
  });

  it("runs the frame-cache, frame-trim, outbox, and refresh-structure microbenches deterministically", () => {
    const first = measurePerfMicroBenches();
    const second = measurePerfMicroBenches();
    expect(second).toEqual(first);
    expect(first.map((bench) => bench.id)).toEqual(["frame-cache", "frame-trim", "outbox", "refresh-structure"]);
    expect(first.every((bench) => bench.operations > 0 && bench.bytes > 0)).toBe(true);
  });
});
