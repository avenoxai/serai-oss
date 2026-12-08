import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { applyTuningOverrides, DEFAULT_TUNING } from "@serai/core";
import { describe, expect, it } from "vitest";
import { loadCorpusDir } from "../src/corpus.js";
import { frameMetrics } from "../src/context-readiness-offline.js";
import { withFrozenClock } from "../src/micro/clock.js";
import { buildScenarioFrames, runScenario } from "../src/runner.js";

const overrides = JSON.parse(readFileSync(new URL("../profiles/context-quality-v1.json", import.meta.url), "utf8")) as Record<string, number>;
const candidate = applyTuningOverrides(DEFAULT_TUNING, overrides, 1);
const golden = loadCorpusDir(fileURLToPath(new URL("../corpus/context-quality", import.meta.url)));
const existing = ["public", "generated"].flatMap(dir => loadCorpusDir(fileURLToPath(new URL(`../corpus/${dir}`, import.meta.url))));

describe("context quality candidate (offline, not live promotion)", () => {
  it.each(golden)("$scenarioId", scenario => {
    const result = runScenario(scenario, candidate);
    expect(result.passed).toBe(true);
    expect(result.composite).toBe(1);
    expect(result.scorerResults.flatMap(score => score.violations)).toEqual([]);
    withFrozenClock(scenario.dataset.nowIso, () => {
      const frame = buildScenarioFrames(scenario, candidate).frame;
      const metrics = frameMetrics(frame, scenario);
      expect(metrics.excludedMemoryCollectionReentries).toBe(0);
      expect(metrics.excludedFactCollectionReentries).toBe(0);
      expect(metrics.citationParity.status).toBe("PASS");
      expect(metrics.explainedItemCount).toBe(frame.retrieval.items.length);
    });
  });

  it("does not regress any existing case and resolves the six measured authority gaps", () => {
    const rows = existing.map(scenario => ({ before: runScenario(scenario), after: runScenario(scenario, candidate) }));
    expect(rows).toHaveLength(56);
    expect(rows.filter(row => row.before.passed)).toHaveLength(50);
    expect(rows.filter(row => !row.after.passed)).toEqual([]);
    expect(rows.filter(row => row.after.composite < row.before.composite)).toEqual([]);
  });

  it("keeps golden conflicts failing under the unchanged incumbent so the test distinguishes the arms", () => {
    const failures = golden.filter(scenario => !runScenario(scenario).passed).map(scenario => scenario.scenarioId);
    expect(failures).toEqual([
      "quality-current-decision-replaces-note",
      "quality-current-fact-without-reentry",
      "quality-needle-without-unmatched-filler",
      "quality-operator-decision-replaces-agent-guess"
    ]);
  });

  it("observes a forbidden fact returning outside retrieval as a separate collection failure", () => {
    const scenario = golden.find(row => row.scenarioId === "quality-current-fact-without-reentry")!;
    withFrozenClock(scenario.dataset.nowIso, () => {
      const frame = buildScenarioFrames(scenario).frame;
      expect(frameMetrics(frame, scenario).excludedFactCollectionReentries).toBe(1);
      expect(frameMetrics(frame, scenario).excludedMemoryCollectionReentries).toBe(0);
    });
  });
});
