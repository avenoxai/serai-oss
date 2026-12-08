import { fileURLToPath } from "node:url";
import { applyTuningOverrides, DEFAULT_TUNING, type HubTuning } from "@serai/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cycleComparatorExitCode } from "../src/comparator.js";
import {
  readL1CounterfactualFixture,
  runL1CounterfactualPair,
  type L1CounterfactualFixture
} from "../src/l1-counterfactual.js";

const fixturePath = fileURLToPath(new URL("../fixtures/l1-counterfactual/cases.json", import.meta.url));

function candidateTuning(): HubTuning {
  return applyTuningOverrides(DEFAULT_TUNING, {
    "retrieval.entityAnchorEnabled": 1,
    "retrieval.entityAnchorBoost": 100
  }, 1);
}

function run(input: {
  fixture?: L1CounterfactualFixture;
  incumbentTuning?: HubTuning;
  candidate?: HubTuning;
}) {
  return runL1CounterfactualPair({
    fixture: input.fixture ?? readL1CounterfactualFixture(fixturePath),
    incumbentTuning: input.incumbentTuning ?? DEFAULT_TUNING,
    candidateTuning: input.candidate ?? candidateTuning(),
    cycleId: "cycle-l1",
    manifestHash: "c".repeat(64)
  });
}

describe("candidate-aware L1 counterfactual fixture", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2035-01-01T00:00:00.000Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("rehydrates deterministic cases that discriminate between the two tunings", () => {
    const first = run({});
    const second = run({});

    expect(second).toEqual(first);
    expect(first.discriminatingCaseIds).toContain("entity-anchor-selection");
    expect(first.incumbent.decisions.find((item) => item.caseId === "entity-anchor-selection")?.selectedSourceIds)
      .toEqual(["memory_lexical_control"]);
    expect(first.candidate.decisions.find((item) => item.caseId === "entity-anchor-selection")?.selectedSourceIds)
      .toEqual(["memory_entity_target"]);
    expect(first.incumbent.metrics.neverUsedRate).toBe(1 / 2);
    expect(first.candidate.metrics.neverUsedRate).toBe(0);
    expect(first.comparator).toMatchObject({
      cycleId: "cycle-l1",
      manifestHash: "c".repeat(64),
      incumbent: 5 / 6,
      candidate: 1,
      insufficientData: false,
      verdict: "pass"
    });
    expect(first.comparator.delta).toBeCloseTo(1 / 6);
    expect(Object.keys(first.comparator)).toEqual([
      "cycleId",
      "manifestHash",
      "incumbent",
      "candidate",
      "delta",
      "insufficientData",
      "verdict"
    ]);
    expect(cycleComparatorExitCode(first.comparator.verdict)).toBe(0);
  });

  it("emits fail and exit 3 when the candidate tuning regresses the frozen outcomes", () => {
    const result = run({ incumbentTuning: candidateTuning(), candidate: DEFAULT_TUNING });

    expect(result.comparator).toMatchObject({
      incumbent: 1,
      candidate: 5 / 6,
      insufficientData: false,
      verdict: "fail"
    });
    expect(result.comparator.delta).toBeCloseTo(-1 / 6);
    expect(cycleComparatorExitCode(result.comparator.verdict)).toBe(3);
  });

  it("keeps empty floor denominators undefined and maps them to insufficient-data exit 4", () => {
    const fixture = readL1CounterfactualFixture(fixturePath);
    for (const item of fixture.cases) item.observed.skillUsage = [];
    const skillCase = fixture.cases.find((item) => item.caseId === "skill-hint-outcome");
    if (!skillCase) throw new Error("skill-hint-outcome fixture missing");
    skillCase.request.task = "qzxv uncorrelated fixture";
    const result = run({ fixture });

    expect(result.incumbent.metrics.hintHitRate).toBeUndefined();
    expect(result.incumbent.metrics.badHintRate).toBeUndefined();
    expect(result.candidate.metrics.hintHitRate).toBeUndefined();
    expect(result.candidate.metrics.badHintRate).toBeUndefined();
    expect(result.comparator).toMatchObject({
      delta: null,
      insufficientData: true,
      verdict: "insufficient-data"
    });
    expect(cycleComparatorExitCode(result.comparator.verdict)).toBe(4);
  });

  it(
    "rejects a frozen fixture that compiles to identical decisions under both tunings",
    () => {
      expect(() => run({ candidate: DEFAULT_TUNING })).toThrow(/does not discriminate/);
    },
    // This is sub-second in isolation, but the full bench corpus can CPU-starve its synchronous
    // compile behind checker subprocesses. Preserve the assertion while allowing that suite load.
    120_000
  );
});
