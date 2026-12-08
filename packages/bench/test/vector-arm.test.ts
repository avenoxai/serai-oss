import { describe, expect, it } from "vitest";
import { applyTuningOverrides, DEFAULT_TUNING } from "@serai/core";
import { runScenario } from "../src/runner.js";
import { createVectorArmScenarios, runVectorArmCorpus, runVectorArmScenario } from "../src/vector-arm.js";

// HUBREV-P2 / P0-14: the synchronous L0 runner has no vector provider, so `retrieval.cosineFloor`
// (which only rejects vector-provider items) could not move the corpus at any value. The vector
// arm runs the real `retrieveForContextWithVectors` path with a fixture cosine per record.

const scoredAt = "2026-09-24T00:00:00.000Z";
const HEAVY = { timeout: 180_000 };

function byId(id: string) {
  const found = createVectorArmScenarios().find((entry) => entry.scenario.scenarioId === id);
  if (!found) throw new Error(`no vector-arm scenario ${id}`);
  return found;
}

const floor = (value: number) => applyTuningOverrides(DEFAULT_TUNING, { "retrieval.cosineFloor": value }, 0);

describe("createVectorArmScenarios", () => {
  it("returns pinned, well-formed scenarios whose fixture cosines name their own rows", () => {
    const inputs = createVectorArmScenarios();
    expect(inputs.map((entry) => entry.scenario.scenarioId)).toEqual([
      "vector-arm-semantic-neighbour-admitted",
      "vector-arm-weak-neighbour-floored"
    ]);
    for (const { scenario, cosine } of inputs) {
      const rows = new Set((scenario.dataset.overlay?.memories ?? []).map((row) => `memories:${row.id}`));
      expect(Object.keys(cosine).every((key) => rows.has(key))).toBe(true);
      // A known gap here is pinned in code, and says so in any breach message.
      expect(scenario.knownGapPinSource).toBe(
        scenario.knownGap === undefined ? undefined : `packages/bench/src/vector-arm.ts, createVectorArmScenarios (${scenario.scenarioId})`
      );
    }
    // Fresh rows per call: a caller mutating one scenario cannot leak into the next call.
    inputs[0]!.scenario.dataset.overlay!.memories![0]!.content = "mutated";
    expect(createVectorArmScenarios()[0]!.scenario.dataset.overlay!.memories![0]!.content).not.toBe("mutated");
  });
});

describe("runVectorArmScenario", () => {
  it("admits the zero-overlap semantic neighbour through the vector arm", HEAVY, async () => {
    const result = await runVectorArmScenario(byId("vector-arm-semantic-neighbour-admitted"));
    expect(result.verdict).toBe("PASS");
    expect(result.composite).toBe(1);
  });

  it("needs the vector arm: the same scenario compiled lexically loses the neighbour", () => {
    // Without the fixture cosine nothing connects the request to the row, so the frame never
    // leads with it. This is what makes the vector-arm pass evidence of the arm, not of the corpus.
    const lexical = runScenario(byId("vector-arm-semantic-neighbour-admitted").scenario);
    expect(lexical.verdict).toBe("FAIL");
    expect(lexical.composite).toBeLessThan(1);
  });

  it("is deterministic across runs", HEAVY, async () => {
    const input = byId("vector-arm-weak-neighbour-floored");
    expect(await runVectorArmScenario(input)).toEqual(await runVectorArmScenario(input));
  });

  it("drops the neighbour when a 0.99 cosine floor shuts the vector arm", HEAVY, async () => {
    const result = await runVectorArmScenario(byId("vector-arm-semantic-neighbour-admitted"), floor(0.99));
    expect(result.verdict).toBe("FAIL");
    expect(result.scorerResults.find((scorer) => scorer.scorer === "mustInclude")?.score).toBe(0);
  });

  it("keeps the weak neighbour out once a floor sits between the two cosines", HEAVY, async () => {
    const input = byId("vector-arm-weak-neighbour-floored");
    const atDefault = await runVectorArmScenario(input);
    const floored = await runVectorArmScenario(input, floor(0.3));

    // Default ships no floor: the cosine-0.12 row is admitted — the pinned shortfall.
    expect(atDefault.verdict).toBe("EXPECTED_SHORTFALL");
    expect(atDefault.scorerResults.find((scorer) => scorer.scorer === "mustNotInclude")?.violations).toHaveLength(1);
    // Under the floor the gap closes (reported as such; pins only judge the baseline).
    expect(floored.verdict).toBe("KNOWN_GAP_UNEXPECTED_PASS");
    expect(floored.scorerResults.flatMap((scorer) => scorer.violations)).toEqual([]);
  });
});

describe("runVectorArmCorpus", () => {
  it("is green at the baseline: the scored scenario passes and the known gap holds its pin", HEAVY, async () => {
    const result = await runVectorArmCorpus(createVectorArmScenarios(), { scoredAt, aggregateFloor: 1 });
    expect(result.failures).toEqual([]);
    expect(result.passed).toBe(true);
    expect(result.results.map((entry) => entry.verdict)).toEqual(["PASS", "EXPECTED_SHORTFALL"]);
    expect(result.aggregateFloor).toEqual({ floor: 1, measuredComposite: 1, met: true });
  });

  it("is red with the vector arm switched off by a 0.99 floor", HEAVY, async () => {
    const result = await runVectorArmCorpus(createVectorArmScenarios(), { scoredAt, tuning: floor(0.99), aggregateFloor: 1 });
    expect(result.passed).toBe(false);
    expect(result.failures).toEqual([
      "vector-arm-semantic-neighbour-admitted: FAIL (composite 0.1538, 1 violation(s))",
      "aggregate floor unmet: scored mean composite 0.1538 < declared floor 1"
    ]);
  });
});
