import { describe, expect, it } from "vitest";
import {
  createCycleComparator,
  createL0CycleComparator,
  cycleComparatorExitCode
} from "../src/comparator.js";
import type { L0CorpusPairResult } from "../src/pair.js";
import type { BenchCorpusResult } from "../src/types.js";

function pair(input: {
  incumbent: number;
  candidate: number;
  scenarioCount?: number;
  knownGapCount?: number;
}): L0CorpusPairResult {
  const scenarioCount = input.scenarioCount ?? 1;
  const knownGapCount = input.knownGapCount ?? 0;
  const scoredScenarioCount = Math.max(0, scenarioCount - knownGapCount);
  const result = (composite: number): BenchCorpusResult => ({
    results: Array.from({ length: scenarioCount }, (_, index) => ({
      scenarioId: `scenario-${index}`,
      decision: "retrieval.rank" as const,
      scorerResults: [],
      composite,
      // No scorer ran in this synthetic fixture, so nothing carried weight.
      weightedEvidence: false,
      passed: true,
      verdict: "PASS" as const,
      frameTokens: 0,
      timingMs: 0
    })),
    composite,
    measuredComposite: scoredScenarioCount === 0 ? null : composite,
    passed: true,
    failures: [],
    verdictCounts: {
      PASS: scenarioCount,
      FAIL: 0,
      EXPECTED_SHORTFALL: 0,
      KNOWN_GAP_REGRESSED: 0,
      KNOWN_GAP_IMPROVED: 0,
      KNOWN_GAP_UNEXPECTED_PASS: 0,
      KNOWN_GAP_UNPINNED: 0
    },
    knownGaps: { enforced: true, expectedShortfallCount: 0, breaches: [] },
    aggregateFloor: null,
    status: scoredScenarioCount === 0 ? "INSUFFICIENT_COVERAGE" : "SCORED",
    scoredScenarioCount,
    knownGapCount,
    scoredAt: "2026-08-04T00:00:00.000Z",
    codeVersion: "fixture-code-v1"
  });
  return {
    incumbent: result(input.incumbent),
    candidate: result(input.candidate),
    delta: { compositeDelta: input.candidate - input.incumbent, perScenarioDeltas: [] },
    candidateHash: "a".repeat(64),
    byteStable: { incumbent: true, candidate: true }
  };
}

describe("cycle comparator contract", () => {
  it.each([
    { candidate: 0.8, incumbent: 0.8, verdict: "pass", code: 0 },
    { candidate: 0.9, incumbent: 0.8, verdict: "pass", code: 0 },
    { candidate: 0.79, incumbent: 0.8, verdict: "fail", code: 3 }
  ] as const)("maps $verdict to exit $code", ({ candidate, incumbent, verdict, code }) => {
    const comparator = createCycleComparator({
      cycleId: "cycle-l0",
      manifestHash: "a".repeat(64),
      incumbent,
      candidate
    });

    expect(comparator).toEqual({
      cycleId: "cycle-l0",
      manifestHash: "a".repeat(64),
      incumbent,
      candidate,
      delta: candidate - incumbent,
      insufficientData: false,
      verdict
    });
    expect(cycleComparatorExitCode(comparator.verdict)).toBe(code);
  });

  it("treats an empty or all-known-gap corpus as insufficient data, never pass", () => {
    for (const input of [
      pair({ incumbent: 0, candidate: 0, scenarioCount: 0 }),
      pair({ incumbent: 0, candidate: 0, scenarioCount: 2, knownGapCount: 2 })
    ]) {
      const comparator = createL0CycleComparator({
        cycleId: "cycle-empty",
        manifestHash: input.candidateHash,
        pair: input
      });
      expect(comparator).toMatchObject({
        delta: null,
        insufficientData: true,
        verdict: "insufficient-data"
      });
      expect(cycleComparatorExitCode(comparator.verdict)).toBe(4);
    }
  });

  it.each(["incumbent", "candidate"] as const)("honors the runner's published count for %s", arm => {
    const input = pair({ incumbent: 1, candidate: 1 });
    // The comparator consumes the runner's measurement, not a second reconstruction.
    input[arm].scoredScenarioCount = 0;
    input[arm].status = "INSUFFICIENT_COVERAGE";
    input[arm].measuredComposite = null;
    expect(createL0CycleComparator({ cycleId: "count-contract", manifestHash: input.candidateHash, pair: input }))
      .toMatchObject({ insufficientData: true, verdict: "insufficient-data", delta: null });
  });

  it("treats absent or non-finite composites as insufficient data", () => {
    const comparator = createCycleComparator({
      cycleId: "cycle-missing",
      manifestHash: "b".repeat(64),
      incumbent: undefined,
      candidate: Number.NaN
    });

    expect(comparator).toEqual({
      cycleId: "cycle-missing",
      manifestHash: "b".repeat(64),
      incumbent: 0,
      candidate: 0,
      delta: null,
      insufficientData: true,
      verdict: "insufficient-data"
    });
  });
});
