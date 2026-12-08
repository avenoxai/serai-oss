import { describe, expect, it } from "vitest";
import {
  BENCH_DONOR_ADAPTER_SOURCES,
  buildDonorAdaptationManifest,
  createDonorAdaptedScenarios,
  knownGapExpectationIssue,
  runCorpus,
  runScenario,
  buildScenarioFrames,
  scoreScenarioFrames,
  type BenchScenario
} from "../src/index.js";

import { withFrozenClock } from "../src/micro/clock.js";

/** The donors that already meet their bar under DEFAULT_TUNING, so they carry no known gap. */
const PASSING_DONORS = [
  "donor-gaia-cited-artifact-answer",
  "donor-memoryagentbench-test-time-learning",
  "donor-tau-knowledge-domain-citation"
];

describe("benchmark donor adapters", () => {
  const scenarios = createDonorAdaptedScenarios();
  const manifest = buildDonorAdaptationManifest(scenarios);

  it("records inspected donor sources, license signals, and import policy", () => {
    expect(BENCH_DONOR_ADAPTER_SOURCES.map((source) => source.donorShape)).toEqual([
      "gaia",
      "agentbench",
      "tau-bench",
      "locomo",
      "memoryagentbench",
      "multihop-rag"
    ]);
    expect(BENCH_DONOR_ADAPTER_SOURCES.every((source) => source.sourceRefs.length > 0)).toBe(true);
    expect(BENCH_DONOR_ADAPTER_SOURCES.every((source) => source.inspectedRevision.length > 0)).toBe(true);
    expect(BENCH_DONOR_ADAPTER_SOURCES.find((source) => source.donorShape === "locomo")?.importPolicy).toBe("shape-only");
    expect(BENCH_DONOR_ADAPTER_SOURCES.find((source) => source.donorShape === "tau-bench")?.caveats.join(" ")).toMatch(/older tau-bench task data as stale/);
  });

  it("creates diagnostic Serai-native scenarios for the borrowed shapes, pinning every donor gap", () => {
    expect(scenarios).toHaveLength(10);
    const gaps = scenarios.filter((scenario) => scenario.knownGap !== undefined);
    expect(scenarios.filter((scenario) => scenario.knownGap === undefined).map((scenario) => scenario.scenarioId).sort()).toEqual(PASSING_DONORS);
    expect(gaps.every((scenario) => scenario.knownGap!.startsWith("donor:"))).toBe(true);
    // A donor gap is a pinned shortfall with a reason, never a bare "non-gating" tag. Its pin is an
    // at-least floor and names the block in donors.ts to edit.
    expect(gaps.map((scenario) => [scenario.scenarioId, knownGapExpectationIssue(scenario)])).toEqual(
      gaps.map((scenario) => [scenario.scenarioId, undefined])
    );
    for (const scenario of gaps) {
      expect(scenario.knownGapPinMode, scenario.scenarioId).toBe("at-least");
      expect(scenario.knownGapPinSource).toBe(`packages/bench/src/donors.ts, the gap block of ${scenario.scenarioId}`);
    }
    expect(scenarios.every((scenario) => scenario.scoringRole === "diagnostic")).toBe(true);
    expect(scenarios.every((scenario) => scenario.provenance.kind === "synthetic")).toBe(true);
    expect(scenarios.every((scenario) => scenario.provenance.sourceRefs.every((ref) => ref.startsWith("donor:") || ref.startsWith("reports/")))).toBe(true);
    expect(scenarios.map((scenario) => scenario.scenarioId)).toEqual([...new Set(scenarios.map((scenario) => scenario.scenarioId))]);
  });

  it("rejects a labelled wrong preference even when the learned preference is also present", () => {
    const donor = scenarios.find((s) => s.scenarioId === "donor-memoryagentbench-test-time-learning")!;
    const frames = withFrozenClock(donor.dataset.nowIso, () => buildScenarioFrames(donor));
    const learned = frames.frame.retrieval.items.find((item) => item.sourceId === "memory_donor_mab_ttl")!;
    const wrong = { ...learned, id: "item_wrong", sourceId: "memory_donor_mab_wrong", content: "Use the wrong legacy template." };
    frames.frame.retrieval.items = [learned, wrong];
    frames.rebuiltFrame.retrieval.items = [learned, wrong];
    const result = scoreScenarioFrames(donor, frames);
    expect(result.passed).toBe(false);
    expect(result.scorerResults.find((s) => s.scorer === "mustNotInclude")?.violations).toHaveLength(1);
    expect(donor.labels.graded).toContainEqual(expect.objectContaining({ ref: "memory_donor_mab_wrong", grade: 0 }));
  });

  it("groups donor scenarios by diagnostic labels", () => {
    expect(manifest).toMatchObject({
      schemaVersion: "serai.bench.donor-adaptation.v1",
      sourceCount: 6,
      scenarioCount: 10
    });
    expect(manifest.groups.byDonorShape).toMatchObject({
      gaia: 2,
      agentbench: 2,
      "tau-bench": 2,
      locomo: 1,
      memoryagentbench: 2,
      "multihop-rag": 1
    });
    expect(manifest.groups.byScoringRole.diagnostic).toBe(10);
    expect(manifest.groups.byProvenance.synthetic).toBe(10);
    expect(manifest.groups.byFailureClass["stale-truth"]).toBe(2);
    expect(manifest.groups.byFailureClass["missing-hop"]).toBe(2);
    expect(manifest.groups.bySeraiDomain.retrieval).toBe(8);
    expect(manifest.groups.bySeraiDomain.facts).toBe(1);
  });

  it("scores the passing donors and reports every other donor as its pinned shortfall", () => {
    const result = runCorpus(scenarios, { scoredAt: "2026-07-09T00:00:00.000Z" });
    // Until 2026-09-24 all ten were bare known gaps: `passed: true`, composite 0,
    // INSUFFICIENT_COVERAGE — three of them already passed and seven could regress unseen.
    expect(result.status).toBe("SCORED");
    expect(result.scoredScenarioCount).toBe(PASSING_DONORS.length);
    expect(result.knownGapCount).toBe(7);
    expect(result.verdictCounts).toMatchObject({ PASS: 3, FAIL: 0, EXPECTED_SHORTFALL: 7 });
    expect(result.knownGaps.breaches).toEqual([]);
    expect(result.failures).toEqual([]);
    expect(result.passed).toBe(true);
    expect(result.composite).toBe(1);
  });

  it("stays green when an unrelated ordinary memory joins the demo data (review F1)", () => {
    // The review added one ordinary memory to the demo seed and donor-tau-policy-tool-order moved
    // from 0.1538 to 0.5334: still short of its bar, but an exact pin called it a breach. The same
    // row is added here through each donor's overlay, which is what a demo-seed edit does.
    const ordinaryMemory = {
      id: "memory_demo_release_policy",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project" as const,
      namespace: "release.policy",
      subject: "Current release policy",
      content: "Current release policy: ship behind a flag, get one approval, then push.",
      source: "human" as const,
      confidence: 1,
      createdAt: "2026-05-17T12:00:00.000Z"
    };
    const withMemory = (scenario: BenchScenario): BenchScenario => ({
      ...scenario,
      dataset: {
        ...scenario.dataset,
        overlay: { ...scenario.dataset.overlay, memories: [...(scenario.dataset.overlay?.memories ?? []), ordinaryMemory] }
      }
    });
    const shifted = scenarios.map(withMemory);

    // The row really moves a donor, so the at-least rule (not an unchanged score) is what holds.
    const tau = shifted.find((scenario) => scenario.scenarioId === "donor-tau-policy-tool-order")!;
    const moved = runScenario(tau);
    expect(moved.composite).toBeGreaterThan(tau.expectedComposite! + 0.1);
    expect(moved.verdict).toBe("EXPECTED_SHORTFALL");
    // Under an exact pin the same move is a breach, and the message says where to re-pin.
    const exact = runCorpus([{ ...tau, knownGapPinMode: "exact" }], { scoredAt: "2026-07-09T00:00:00.000Z" });
    expect(exact.knownGaps.breaches.map((breach) => breach.verdict)).toEqual(["KNOWN_GAP_IMPROVED"]);
    expect(exact.failures[0]).toMatch(/re-pin expectedComposite\/expectedViolationCount in packages\/bench\/src\/donors\.ts, the gap block of donor-tau-policy-tool-order$/);

    const result = runCorpus(shifted, { scoredAt: "2026-07-09T00:00:00.000Z" });
    expect(result.failures).toEqual([]);
    expect(result.passed).toBe(true);
  }, 120_000);
});
