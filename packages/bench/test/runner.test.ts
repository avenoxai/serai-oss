import { describe, expect, it, vi } from "vitest";
import { buildContextFrame, type HubDataset } from "@serai/core";
import { buildScenarioDataset, buildScenarioFrames, runCorpus, runScenario, scoreScenarioFrames, summarizeCorpusRun } from "../src/runner.js";
import { withFrozenClock } from "../src/micro/clock.js";
import type { BenchScenario, BenchScenarioResult } from "../src/types.js";

const baseScenario = {
  schemaVersion: 1,
  scenarioId: "runner-test-scenario",
  title: "Runner test scenario",
  decision: "frame.compile",
  provenance: {
    kind: "synthetic",
    sourceRefs: ["packages/bench/test/runner.test.ts"],
    adjudicatedBy: "echo",
    createdAt: "2026-06-12T00:00:00.000Z"
  },
  dataset: {
    base: "demo",
    nowIso: "2026-06-12T00:00:00.000Z"
  },
  request: {
    task: "runner test"
  },
  labels: {}
} satisfies BenchScenario;

describe("buildScenarioDataset", () => {
  it("appends overlay rows and can reverse per collection", () => {
    const scenario: BenchScenario = {
      ...baseScenario,
      dataset: {
        ...baseScenario.dataset,
        overlay: {
          memories: [
            {
              id: "memory_runner_a",
              workspaceId: "ws_demo",
              projectId: "proj_serai",
              scope: "project",
              namespace: "runner",
              subject: "first",
              content: "first overlay row",
              source: "human",
              confidence: 1,
              createdAt: "2026-06-12T00:00:00.000Z"
            },
            {
              id: "memory_runner_b",
              workspaceId: "ws_demo",
              projectId: "proj_serai",
              scope: "project",
              namespace: "runner",
              subject: "second",
              content: "second overlay row",
              source: "human",
              confidence: 1,
              createdAt: "2026-06-12T00:00:00.000Z"
            }
          ]
        }
      }
    };

    expect(buildScenarioDataset(scenario).memories.slice(-2).map((item) => item.id)).toEqual(["memory_runner_a", "memory_runner_b"]);
    expect(buildScenarioDataset(scenario, { reversedOverlay: true }).memories.slice(-2).map((item) => item.id)).toEqual(["memory_runner_b", "memory_runner_a"]);
  });

  it("returns isolated fresh datasets per call", () => {
    const first = buildScenarioDataset(baseScenario);
    first.memories.push({
      id: "memory_mutation_probe",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      namespace: "runner",
      subject: "mutation",
      content: "mutation should not leak",
      source: "human",
      confidence: 1,
      createdAt: "2026-06-12T00:00:00.000Z"
    });

    const second = buildScenarioDataset(baseScenario);
    expect(second.memories.some((item) => item.id === "memory_mutation_probe")).toBe(false);
  });
});

describe("runScenario", () => {
  it("freezes the core frame clock to the scenario timestamp without caller fake timers", () => {
    const result = runScenario({
      ...baseScenario,
      decision: "render.stability",
      labels: {}
    });

    expect(result.passed).toBe(true);
    expect(result.scorerResults).toContainEqual(
      expect.objectContaining({
        scorer: "stability",
        score: 1,
        violations: []
      })
    );
  });

  it("passes AUTO_WARM hashes into the scored build", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(baseScenario.dataset.nowIso));
    try {
      const coldDataset = buildScenarioDataset(baseScenario);
      const coldFrame = buildContextFrame(coldDataset as HubDataset, {
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        surface: "codex",
        framePurpose: "boot",
        task: "runner test"
      });
      const result = runScenario({
        ...baseScenario,
        request: {
          ...baseScenario.request,
          knownContractHash: "AUTO_WARM",
          knownStateHash: "AUTO_WARM"
        },
        labels: {
          mustInclude: [
            {
              kind: "frame-text",
              ref: "\"status\":\"known\"",
              why: "AUTO_WARM should pass the pre-built contract hash into the scored frame."
            }
          ]
        }
      });

      expect(coldFrame.contract.status).toBe("included");
      expect(result.scenarioId).toBe("runner-test-scenario");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("runScenario weighted-evidence flag", () => {
  it("marks a result whose decision scorers carry weight as weighted evidence", () => {
    // frame.compile runs mustInclude (0.3) and tokenBudget (0.1): real weight ran.
    expect(runScenario(baseScenario).weightedEvidence).toBe(true);
  });
});

describe("runCorpus coverage status", () => {
  const scoredAt = "2026-06-12T00:00:00.000Z";
  // A pinned known gap (HUBREV-P2): an unsatisfiable must-include scores mustInclude 0 with one
  // violation, so the frame.compile composite is (0.1 + 0.05) / 0.45 = 1/3.
  const gap = (scenarioId: string): BenchScenario => ({
    ...baseScenario,
    scenarioId,
    labels: {
      mustInclude: [{ kind: "frame-text", ref: "RUNNER_TEST_ABSENT_SENTINEL_8841", why: "pins a known shortfall" }]
    },
    knownGap: `test-only:${scenarioId}`,
    knownGapReason: "fixture: the must-include marker is never rendered",
    expectedComposite: 0.3333,
    expectedViolationCount: 1
  });

  it("reports an empty corpus as INSUFFICIENT_COVERAGE instead of a vacuous pass", () => {
    const result = runCorpus([], { scoredAt });

    expect(result.status).toBe("INSUFFICIENT_COVERAGE");
    expect(result.scoredScenarioCount).toBe(0);
    expect(result.knownGapCount).toBe(0);
    expect(result.measuredComposite).toBeNull();
    // Frozen legacy fields keep their shape for existing callers.
    expect(result.composite).toBe(0);
    expect(result.passed).toBe(true);
    expect(result.scoredAt).toBe(scoredAt);
  });

  it("reports an all-known-gap corpus as INSUFFICIENT_COVERAGE", () => {
    const result = runCorpus([gap("gap-a"), gap("gap-b")], { scoredAt });

    expect(result.status).toBe("INSUFFICIENT_COVERAGE");
    expect(result.scoredScenarioCount).toBe(0);
    expect(result.knownGapCount).toBe(2);
    expect(result.measuredComposite).toBeNull();
    expect(result.composite).toBe(0);
    // Nothing scored, but both gaps held their pinned shortfall, so nothing failed either.
    expect(result.passed).toBe(true);
    expect(result.knownGaps).toEqual({ enforced: true, expectedShortfallCount: 2, breaches: [] });
    expect(result.results.map((entry) => entry.scenarioId)).toEqual(["gap-a", "gap-b"]);
  });

  it("scores a corpus that still holds one non-gap scenario", () => {
    const scored: BenchScenario = { ...baseScenario, scenarioId: "scored-a" };
    const result = runCorpus([scored, gap("gap-a")], { scoredAt });
    const scoredResult = result.results.find((entry) => entry.scenarioId === "scored-a")!;

    expect(result.status).toBe("SCORED");
    expect(result.scoredScenarioCount).toBe(1);
    expect(result.knownGapCount).toBe(1);
    expect(result.composite).toBe(scoredResult.composite);
    expect(result.measuredComposite).toBe(result.composite);
  });

  it("keeps the frozen mean-composite arithmetic over the scored scenarios", () => {
    const first: BenchScenario = { ...baseScenario, scenarioId: "scored-a" };
    const second: BenchScenario = {
      ...baseScenario,
      scenarioId: "scored-b",
      labels: {
        mustInclude: [
          { kind: "frame-text", ref: "DEFINITELY_ABSENT_SENTINEL_371295", why: "forces a non-perfect composite" }
        ]
      }
    };
    const result = runCorpus([first, second], { scoredAt });
    const composites = result.results.map((entry) => entry.composite);

    expect(result.status).toBe("SCORED");
    expect(result.scoredScenarioCount).toBe(2);
    expect(composites[0]).not.toBe(composites[1]);
    expect(result.composite).toBeCloseTo((composites[0]! + composites[1]!) / 2, 12);
    expect(result.measuredComposite).toBe(result.composite);
    expect(result.passed).toBe(false);
  });

  it("isolates scenario execution failure and reports verdict FAIL instead of aborting corpus", () => {
    const badScenario: BenchScenario = {
      ...baseScenario,
      scenarioId: "throwing-scenario",
      dataset: {
        ...baseScenario.dataset,
        nowIso: "not-a-valid-date-throws-clock-error"
      }
    };
    const goodScenario: BenchScenario = {
      ...baseScenario,
      scenarioId: "good-scenario"
    };

    const corpusResult = runCorpus([badScenario, goodScenario], { scoredAt: "2026-06-12T00:00:00.000Z" });
    expect(corpusResult.results).toHaveLength(2);
    expect(corpusResult.results[0]!.scenarioId).toBe("throwing-scenario");
    expect(corpusResult.results[0]!.verdict).toBe("FAIL");
    expect(corpusResult.results[0]!.passed).toBe(false);
    expect(corpusResult.results[1]!.scenarioId).toBe("good-scenario");
    expect(corpusResult.results[1]!.verdict).toBe("PASS");
  });

  it.each([true, false])("fails a throwing pinned known gap even when a good scenario is present: %s", (includeGoodScenario) => {
    const throwingGap: BenchScenario = {
      ...gap("throwing-known-gap"),
      dataset: { ...baseScenario.dataset, nowIso: "PRIVATE_EXECUTION_ERROR_SENTINEL" }
    };
    const scenarios = includeGoodScenario ? [baseScenario, throwingGap] : [throwingGap];
    const result = runCorpus(scenarios, { scoredAt });

    expect(result.passed).toBe(false);
    expect(result.failures).toContain("throwing-known-gap: FAIL (scenario_execution_failed)");
    expect(result.results.at(-1)).toMatchObject({
      scenarioId: throwingGap.scenarioId, knownGap: throwingGap.knownGap,
      knownGapReason: throwingGap.knownGapReason,
      expectedComposite: throwingGap.expectedComposite,
      expectedViolationCount: throwingGap.expectedViolationCount,
      verdict: "FAIL", passed: false
    });
    expect(JSON.stringify(result)).not.toContain("PRIVATE_EXECUTION_ERROR_SENTINEL");
  });
});

describe("scoreScenarioFrames", () => {
  const overlayScenario: BenchScenario = {
    ...baseScenario,
    scenarioId: "runner-seam-scenario",
    dataset: {
      ...baseScenario.dataset,
      rebuildOverlayReversed: true,
      overlay: {
        memories: [
          {
            id: "memory_seam_a",
            workspaceId: "ws_demo",
            projectId: "proj_serai",
            scope: "project",
            namespace: "runner",
            subject: "seam first",
            content: "runner seam first overlay row",
            source: "human",
            confidence: 1,
            createdAt: "2026-06-12T00:00:00.000Z"
          },
          {
            id: "memory_seam_b",
            workspaceId: "ws_demo",
            projectId: "proj_serai",
            scope: "project",
            namespace: "runner",
            subject: "seam second",
            content: "runner seam second overlay row",
            source: "human",
            confidence: 1,
            createdAt: "2026-06-12T00:00:00.000Z"
          }
        ]
      }
    }
  };

  it.each([
    ["plain scenario", baseScenario as BenchScenario],
    ["overlay scenario rebuilt in reverse", overlayScenario]
  ])("scores caller-supplied frames exactly as runScenario scores its own build (%s)", (_label, scenario) => {
    const viaRunner = runScenario(scenario);
    const viaSeam = withFrozenClock(scenario.dataset.nowIso, () =>
      scoreScenarioFrames(scenario, buildScenarioFrames(scenario))
    );

    expect(viaSeam).toEqual(viaRunner);
    expect(viaSeam.composite).toBe(viaRunner.composite);
    expect(viaSeam.scorerResults).toEqual(viaRunner.scorerResults);
    expect(viaSeam.frameTokens).toBe(viaRunner.frameTokens);
  });

  it("scores the exact frames it is handed rather than recompiling them", () => {
    const scenario: BenchScenario = { ...overlayScenario, decision: "render.stability" };
    const { frame, rebuiltFrame } = withFrozenClock(scenario.dataset.nowIso, () => buildScenarioFrames(scenario));

    // Handing the SAME frame in twice must read as perfectly stable — proof the scorer
    // sees the supplied bytes and does not rebuild a second frame of its own.
    const selfPaired = scoreScenarioFrames(scenario, { frame, rebuiltFrame: frame });
    expect(selfPaired.scorerResults.find((entry) => entry.scorer === "stability")).toMatchObject({
      score: 1,
      violations: [],
      detail: { stable: true }
    });
    expect(scoreScenarioFrames(scenario, { frame, rebuiltFrame })).toEqual(
      withFrozenClock(scenario.dataset.nowIso, () => runScenario(scenario))
    );
  });

  it("reports a zero-weight scoring pass as unmeasured, not perfect", () => {
    const scenario: BenchScenario = { ...baseScenario, decision: "render.stability" };
    const { frame } = withFrozenClock(scenario.dataset.nowIso, () => buildScenarioFrames(scenario));
    const result = scoreScenarioFrames(scenario, { frame });

    // render.stability without a rebuilt frame skips stability and leaves only the
    // zero-weight mustNotInclude scorer: composite 1 by the frozen contract, but no evidence.
    expect(result.composite).toBe(1);
    expect(result.weightedEvidence).toBe(false);
    expect(result.scorerResults.find((entry) => entry.scorer === "stability")?.detail).toEqual({ skipped: true });
  });
});

describe("buildScenarioFrames", () => {
  it("builds the scored frame and the reversed-overlay rebuild the runner uses", () => {
    const scenario: BenchScenario = {
      ...baseScenario,
      scenarioId: "runner-frames-scenario",
      dataset: { ...baseScenario.dataset, rebuildOverlayReversed: true }
    };
    const frames = withFrozenClock(scenario.dataset.nowIso, () => buildScenarioFrames(scenario));

    expect(frames.frame.version).toBe("context-frame.v1");
    expect(frames.rebuiltFrame.version).toBe("context-frame.v1");
    expect(frames.frame).not.toBe(frames.rebuiltFrame);
  });
});

describe("summarizeCorpusRun numeric boundaries", () => {
  it.each([
    { score: NaN, expected: 0.5 },
    { score: -Infinity, expected: 0.5 },
    { score: -1, expected: 0.5 },
    { score: Infinity, expected: 1 },
    { score: 2, expected: 1 }
  ])("normalizes $score before averaging scenario evidence", ({ score, expected }) => {
    const scenarios: BenchScenario[] = [
      { ...baseScenario, scenarioId: "numeric-boundary" },
      { ...baseScenario, scenarioId: "valid-score" }
    ];
    const results: BenchScenarioResult[] = scenarios.map((scenario, index) => ({
      scenarioId: scenario.scenarioId,
      decision: scenario.decision,
      verdict: "PASS",
      scorerResults: [],
      composite: index === 0 ? score : 1,
      weightedEvidence: true,
      passed: true,
      timingMs: 0
    }));
    const summary = summarizeCorpusRun(scenarios, results, {
      scoredAt: "2026-06-12T00:00:00.000Z",
      aggregateFloor: 0.75
    });

    expect(summary.composite).toBe(expected);
    expect(summary.measuredComposite).toBe(expected);
    expect(summary.aggregateFloor?.met).toBe(expected >= 0.75);
    expect(summary.passed).toBe(expected >= 0.75);
    // The summary normalizes its aggregate without rewriting the caller's evidence.
    expect(summary.results).toBe(results);
    expect(Object.is(results[0]?.composite, score)).toBe(true);
  });
});
