/**
 * Reproduce: pnpm --filter @serai/core exec node --import tsx test/bench-compaction-economics-benchmark.ts
 * Optional before/after: append --baseline /absolute/baseline-checkout/packages/core/src/data-lifecycle/compaction.ts
 * The baseline must retain its own relative imports. Neither mode contacts a database or deletes data.
 */
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import * as current from "../src/data-lifecycle/compaction.js";
import { previewBenchTelemetryCompaction } from "../src/data-lifecycle/compaction-economics.js";
import {
  COMPACTION_ECONOMICS_CUTOFF as cutoff,
  benchCompactionEconomicsScenarios,
  highCardinalityCompactionFixture
} from "./fixtures/bench-compaction-economics.js";

for (const scenario of benchCompactionEconomicsScenarios()) {
  const start = performance.now();
  const preview = previewBenchTelemetryCompaction({ spans: scenario.spans, cutoff });
  assert.equal(preview.status, "available", scenario.name);
  if (preview.status === "available") console.log(JSON.stringify({
    kind: "economics", scenario: scenario.name, description: scenario.description,
    planningMs: Math.round(performance.now() - start), ...preview.economics
  }));
}

const baselineFlag = process.argv.indexOf("--baseline");
if (baselineFlag >= 0) {
  const baselinePath = process.argv[baselineFlag + 1];
  assert.ok(baselinePath, "--baseline needs an absolute source module path");
  const baseline = await import(pathToFileURL(resolve(baselinePath)).href) as typeof current;
  const median = (values: number[]): number => [...values].sort((left, right) => left - right)[Math.floor(values.length / 2)]!;
  for (const cohortCount of [10, 500, 1_000, 2_000]) {
    const spans = highCardinalityCompactionFixture(cohortCount);
    const rollups = [ ...baseline.buildBenchLatencyRollups(spans, "hour"), ...baseline.buildBenchLatencyRollups(spans, "day") ];
    const before: number[] = [];
    const after: number[] = [];
    for (let repeat = 0; repeat < 3; repeat += 1) {
      const beforeStart = performance.now();
      const expected = baseline.planBenchTelemetryCompaction({ spans, rollups, cutoff });
      before.push(performance.now() - beforeStart);
      const afterStart = performance.now();
      const actual = current.planBenchTelemetryCompaction({ spans, rollups, cutoff });
      after.push(performance.now() - afterStart);
      assert.equal(JSON.stringify(actual), JSON.stringify(expected), "frozen plan bytes changed");
    }
    if (cohortCount > 10) console.log(JSON.stringify({
      kind: "planning-comparison", cohortCount, spans: spans.length, rollups: rollups.length,
      beforeMedianMs: median(before), afterMedianMs: median(after), speedup: median(before) / median(after),
      planByteEquivalent: true
    }));
  }
}
