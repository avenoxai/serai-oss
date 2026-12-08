import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { collectPerfEvidence } from "../../../src/system-eval/perf/collectors/index.js";
import { readHistoricalPerfGoal } from "../../../src/system-eval/perf/goal.js";
import { PERF_WEB_METRIC_KEY } from "../../../src/system-eval/perf/types.js";
import type { PerfCapture } from "../../../src/system-eval/perf/types.js";
import { requireExportedPath } from "../../helpers/public-export-absent.js";

// Resolve the real repo root the same way the other perf suites do so the
// structural collectors read the live tree, not a fixture copy.
const repoRoot = fileURLToPath(new URL("../../../../../", import.meta.url));
// The metric contract is pinned against the historical v1 goal, which is frozen
// alongside the accepted baseline below. v1 is superseded, so it is read through the
// inspection loader — never through the running loader.
const goalPath = fileURLToPath(new URL("../../../goals/serai-perf.v1.json", import.meta.url));
const baselinePath = fileURLToPath(new URL("../../../../../.bench/baselines/accepted.json", import.meta.url));
// The accepted baseline lives under .bench/, which the public export does not carry; tests that read
// it skip there with that reason.
const ACCEPTED_BASELINE = ".bench/baselines/accepted.json";
const CERTIFIED_EXTERNAL_METRIC_KEYS = new Set<string>([PERF_WEB_METRIC_KEY]);

function readAcceptedBaseline(): PerfCapture {
  return JSON.parse(readFileSync(baselinePath, "utf8")) as PerfCapture;
}

describe("no-orphan metric contract", () => {
  it("every collector-backed goal metric is produced by the live collectors (superset guard)", () => {
    const goal = readHistoricalPerfGoal(goalPath);
    const evidence = collectPerfEvidence(repoRoot);
    const liveKeys = new Set(Object.keys(evidence.metrics));

    const goalKeys = goal.metrics.map((metric) => metric.key);
    const collectorGoalKeys = goalKeys.filter((key) => !CERTIFIED_EXTERNAL_METRIC_KEYS.has(key));
    expect(goalKeys.length).toBeGreaterThan(0);

    // Certified external metrics cross the artifact boundary instead. Every other
    // goal metric must remain present in the live collector output.
    const orphans = collectorGoalKeys.filter((key) => !liveKeys.has(key));
    expect(orphans, `goal metrics with no live collector output: ${orphans.join(", ")}`).toEqual([]);

    // Spell out the superset relationship explicitly so the failure message is legible.
    for (const key of collectorGoalKeys) {
      expect(liveKeys.has(key), `live collectors must emit goal metric "${key}"`).toBe(true);
    }
  });

  it("the live collector metric keyset equals the accepted-baseline metric keyset (no silent add/drop)", (context) => {
    requireExportedPath(context, ACCEPTED_BASELINE);
    const evidence = collectPerfEvidence(repoRoot);
    const baseline = readAcceptedBaseline();

    const liveKeys = Object.keys(evidence.metrics).sort();
    const baselineKeys = Object.keys(baseline.metrics)
      .filter((key) => !CERTIFIED_EXTERNAL_METRIC_KEYS.has(key))
      .sort();

    const droppedSinceBaseline = baselineKeys.filter((key) => !liveKeys.includes(key));
    const addedSinceBaseline = liveKeys.filter((key) => !baselineKeys.includes(key));

    // A descriptive metric silently removed from a collector (or one silently added
    // without re-accepting the baseline) is a drift the gate would not otherwise
    // surface, because comparePerfCaptures only iterates goal.metrics. Pin the full
    // keyset against the frozen start line.
    expect(droppedSinceBaseline, `metrics in accepted baseline but missing from live collectors: ${droppedSinceBaseline.join(", ")}`).toEqual([]);
    expect(addedSinceBaseline, `metrics in live collectors but absent from accepted baseline: ${addedSinceBaseline.join(", ")}`).toEqual([]);
    expect(liveKeys).toEqual(baselineKeys);
  });

  it("keeps the web release metric in the goal and historical baseline but outside local collector output", (context) => {
    const goal = readHistoricalPerfGoal(goalPath);
    const live = collectPerfEvidence(repoRoot);
    expect(goal.metrics.some((metric) => metric.key === PERF_WEB_METRIC_KEY)).toBe(true);
    expect(live.metrics).not.toHaveProperty(PERF_WEB_METRIC_KEY);
    // The goal and live-collector halves above run in any tree; the baseline half needs .bench/.
    requireExportedPath(context, ACCEPTED_BASELINE);
    const baseline = readAcceptedBaseline();
    expect(baseline.metrics[PERF_WEB_METRIC_KEY]).toBeTypeOf("number");
  });

  it("the accepted baseline itself covers every goal-referenced metric", (context) => {
    requireExportedPath(context, ACCEPTED_BASELINE);
    // Defense in depth: the frozen start line must not be missing a goal metric,
    // otherwise a comparison against it would short-circuit that dimension.
    const goal = readHistoricalPerfGoal(goalPath);
    const baseline = readAcceptedBaseline();
    const baselineKeys = new Set(Object.keys(baseline.metrics));
    for (const metric of goal.metrics) {
      expect(baselineKeys.has(metric.key), `accepted baseline must carry goal metric "${metric.key}"`).toBe(true);
    }
  });
});
