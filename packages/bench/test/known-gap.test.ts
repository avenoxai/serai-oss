import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { applyTuningOverrides, DEFAULT_TUNING } from "@serai/core";
import { resolveCandidateDescriptor } from "../src/candidate.js";
import { loadCorpusDir } from "../src/corpus.js";
import { runCorpusPair } from "../src/pair.js";
import {
  BENCH_PUBLIC_CORPUS_AGGREGATE_FLOOR,
  classifyScenarioVerdict,
  isBaselineTuning,
  knownGapExpectationIssue
} from "../src/known-gap.js";
import { runCorpus, runScenario } from "../src/runner.js";
import { SYSTEM_EVAL_SPEC } from "../src/system-eval/spec.js";
import { BENCH_KNOWN_GAP_TOLERANCE, type BenchScenario } from "../src/types.js";

// HUBREV-P2 / P0-26: a known gap used to be `passed: true` by fiat and vanished from every
// aggregate. These tests pin the replacement contract: a known gap is a PINNED SHORTFALL, a
// baseline run is red the moment it stops scoring exactly that, and a declared aggregate floor
// can fail a run whose scenarios each clear their own lower bar.

const scoredAt = "2026-06-12T00:00:00.000Z";

const passing: BenchScenario = {
  schemaVersion: 1,
  scenarioId: "known-gap-test-passing",
  title: "Known-gap test: a scenario that meets its bar",
  decision: "frame.compile",
  provenance: {
    kind: "synthetic",
    sourceRefs: ["packages/bench/test/known-gap.test.ts"],
    adjudicatedBy: "echo",
    createdAt: scoredAt
  },
  dataset: { base: "demo", nowIso: scoredAt },
  request: { task: "known gap test" },
  labels: {}
};

/**
 * The same frame with a must-include that can never appear: mustInclude scores 0 with one hard
 * violation, while tokenBudget (0.1) and stability (0.05) still score 1 — composite
 * (0.1 + 0.05) / (0.3 + 0.1 + 0.05) = 1/3. The pins below are derived from that arithmetic, not
 * read back from a run, so a scorer change that moves the number turns these tests red.
 */
const SHORTFALL_COMPOSITE = 1 / 3;
const shortfallLabels: BenchScenario["labels"] = {
  mustInclude: [{ kind: "frame-text", ref: "KNOWN_GAP_TEST_ABSENT_SENTINEL_5521", why: "forces a pinned shortfall" }]
};

function gap(overrides: Partial<BenchScenario> = {}): BenchScenario {
  return {
    ...passing,
    scenarioId: "known-gap-test-shortfall",
    labels: shortfallLabels,
    knownGap: "test:known-gap",
    knownGapReason: "fixture: the must-include marker is never rendered",
    expectedComposite: Number(SHORTFALL_COMPOSITE.toFixed(4)),
    expectedViolationCount: 1,
    ...overrides
  };
}

/** A retrieval.rank scenario scoring 0.858 with zero hard violations (imperfect nDCG only). */
function imperfectButClean(): BenchScenario {
  const scenario = JSON.parse(
    readFileSync(new URL("../corpus/public/authority-supersedes-current-outranks-retired.json", import.meta.url), "utf8")
  ) as BenchScenario;
  delete scenario.knownGap;
  delete scenario.knownGapReason;
  delete scenario.expectedComposite;
  delete scenario.expectedViolationCount;
  return { ...scenario, scenarioId: "known-gap-test-imperfect-clean", minScore: 0.7 };
}

describe("knownGapExpectationIssue", () => {
  it("accepts a scenario that declares no gap, and a fully pinned shortfall", () => {
    expect(knownGapExpectationIssue(passing)).toBeUndefined();
    expect(knownGapExpectationIssue(gap())).toBeUndefined();
    expect(knownGapExpectationIssue(gap({ expectedViolationCount: undefined, expectedComposite: 0.5, minScore: 1 }))).toBeUndefined();
  });

  it.each([
    ["an empty gap id", { knownGap: "  " }, "knownGap", /must be a non-empty string/],
    ["a missing reason", { knownGapReason: undefined }, "knownGapReason", /is required with knownGap/],
    ["a blank reason", { knownGapReason: " " }, "knownGapReason", /is required with knownGap/],
    ["a missing expectedComposite", { expectedComposite: undefined }, "expectedComposite", /is required with knownGap and must be a number between 0 and 1/],
    ["an expectedComposite above 1", { expectedComposite: 1.2 }, "expectedComposite", /between 0 and 1/],
    ["a negative expectedComposite", { expectedComposite: -0.1 }, "expectedComposite", /between 0 and 1/],
    ["a NaN expectedComposite", { expectedComposite: Number.NaN }, "expectedComposite", /between 0 and 1/],
    ["a fractional violation count", { expectedViolationCount: 1.5 }, "expectedViolationCount", /non-negative integer/],
    ["a negative violation count", { expectedViolationCount: -1 }, "expectedViolationCount", /non-negative integer/],
    ["an unknown pin mode", { knownGapPinMode: "loose" }, "knownGapPinMode", /must be exact or at-least/],
    ["a blank pin source", { knownGapPinSource: " " }, "knownGapPinSource", /must be a non-empty string/],
    [
      "a pin that is not a shortfall",
      { expectedComposite: 0.9, expectedViolationCount: 0 },
      "expectedComposite",
      /0\.9 with no expected violations meets minScore 0\.7: a known gap must pin a shortfall/
    ]
  ] as const)("rejects %s", (_label, overrides, field, message) => {
    const issue = knownGapExpectationIssue(gap(overrides as Partial<BenchScenario>));
    expect(issue?.field).toBe(field);
    expect(issue?.message).toMatch(message);
  });

  it.each(["knownGapReason", "expectedComposite", "expectedViolationCount", "knownGapPinMode", "knownGapPinSource"] as const)(
    "rejects %s on a scenario that declares no gap",
    (field) => {
      const values = {
        knownGapReason: "orphan",
        expectedComposite: 0.5,
        expectedViolationCount: 1,
        knownGapPinMode: "at-least",
        knownGapPinSource: "somewhere.ts"
      };
      const issue = knownGapExpectationIssue({ ...passing, [field]: values[field] });
      expect(issue).toEqual({ field, message: "is only valid on a knownGap scenario" });
    }
  );
});

describe("classifyScenarioVerdict", () => {
  const pinned = gap({ expectedComposite: 0.5, expectedViolationCount: 1, minScore: 0.7 });
  const tol = BENCH_KNOWN_GAP_TOLERANCE;

  it.each([
    ["an ordinary scenario that meets its bar", passing, { composite: 1, violationCount: 0 }, "PASS"],
    ["an ordinary scenario below minScore", passing, { composite: 0.69, violationCount: 0 }, "FAIL"],
    ["an ordinary scenario with a hard violation", passing, { composite: 1, violationCount: 1 }, "FAIL"],
    ["a gap exactly on its pin", pinned, { composite: 0.5, violationCount: 1 }, "EXPECTED_SHORTFALL"],
    ["a gap just inside the upper tolerance", pinned, { composite: 0.5 + tol * 0.9, violationCount: 1 }, "EXPECTED_SHORTFALL"],
    ["a gap just inside the lower tolerance", pinned, { composite: 0.5 - tol * 0.9, violationCount: 1 }, "EXPECTED_SHORTFALL"],
    ["a gap just below the tolerance", pinned, { composite: 0.5 - tol * 1.1, violationCount: 1 }, "KNOWN_GAP_REGRESSED"],
    ["a gap with an extra violation", pinned, { composite: 0.5, violationCount: 2 }, "KNOWN_GAP_REGRESSED"],
    ["a gap that trades a violation for composite", pinned, { composite: 0.6, violationCount: 2 }, "KNOWN_GAP_REGRESSED"],
    ["a gap that trades composite for a violation", pinned, { composite: 0.3, violationCount: 0 }, "KNOWN_GAP_REGRESSED"],
    ["a gap just above the tolerance", pinned, { composite: 0.5 + tol * 1.1, violationCount: 1 }, "KNOWN_GAP_IMPROVED"],
    ["a gap that lost a violation but still misses its bar", pinned, { composite: 0.5, violationCount: 0 }, "KNOWN_GAP_IMPROVED"],
    ["a gap that now meets its bar", pinned, { composite: 0.7, violationCount: 0 }, "KNOWN_GAP_UNEXPECTED_PASS"],
    ["a bare knownGap tag", { ...passing, knownGap: "tag-only" }, { composite: 0.1, violationCount: 3 }, "KNOWN_GAP_UNPINNED"],
    ["a knownGap pinned at a pass", gap({ expectedComposite: 1, expectedViolationCount: 0 }), { composite: 1, violationCount: 0 }, "KNOWN_GAP_UNPINNED"]
  ] as const)("classifies %s", (_label, scenario, observed, verdict) => {
    expect(classifyScenarioVerdict(scenario as BenchScenario, observed)).toBe(verdict);
  });

  // An "at-least" pin is a floor: improving but still short is the expected outcome, while a
  // regression or a closed gap breaches exactly as an exact pin does.
  const floor = gap({ expectedComposite: 0.5, expectedViolationCount: 2, minScore: 0.7, knownGapPinMode: "at-least" });

  it.each([
    ["on its pin", { composite: 0.5, violationCount: 2 }, "EXPECTED_SHORTFALL"],
    ["past its pin on composite", { composite: 0.65, violationCount: 2 }, "EXPECTED_SHORTFALL"],
    ["past its pin on violations", { composite: 0.5, violationCount: 1 }, "EXPECTED_SHORTFALL"],
    ["below its pin", { composite: 0.5 - tol * 1.1, violationCount: 2 }, "KNOWN_GAP_REGRESSED"],
    ["with an extra violation", { composite: 0.65, violationCount: 3 }, "KNOWN_GAP_REGRESSED"],
    ["meeting its bar", { composite: 0.7, violationCount: 0 }, "KNOWN_GAP_UNEXPECTED_PASS"]
  ] as const)("classifies an at-least gap %s", (_label, observed, verdict) => {
    expect(classifyScenarioVerdict(floor, observed)).toBe(verdict);
  });

  it("keeps IMPROVED for the same move under the default exact pin", () => {
    expect(classifyScenarioVerdict({ ...floor, knownGapPinMode: undefined }, { composite: 0.65, violationCount: 2 })).toBe("KNOWN_GAP_IMPROVED");
    expect(classifyScenarioVerdict({ ...floor, knownGapPinMode: "exact" }, { composite: 0.65, violationCount: 2 })).toBe("KNOWN_GAP_IMPROVED");
  });
});

describe("runScenario on a known gap", () => {
  it("reports the pinned shortfall as EXPECTED_SHORTFALL and not as a pass", () => {
    const result = runScenario(gap());

    expect(result.composite).toBeCloseTo(SHORTFALL_COMPOSITE, 12);
    expect(result.verdict).toBe("EXPECTED_SHORTFALL");
    // The free pass is gone: a known gap is judged by the same bar as every other scenario.
    expect(result.passed).toBe(false);
    expect(result.knownGap).toBe("test:known-gap");
    expect(result.knownGapReason).toBe("fixture: the must-include marker is never rendered");
    expect(result.expectedComposite).toBe(0.3333);
    expect(result.expectedViolationCount).toBe(1);
  });

  it("does not echo gap fields onto an ordinary scenario", () => {
    const result = runScenario(passing);
    expect(result.verdict).toBe("PASS");
    expect(result).not.toHaveProperty("knownGapReason");
    expect(result).not.toHaveProperty("expectedComposite");
  });

  // HUBREV-P2-N1 D1: a floor never breaches when it improves, so without this a donor could climb
  // a long way above its pin and nothing would say so.
  it("reports how far an at-least floor improved while the verdict stays EXPECTED_SHORTFALL", () => {
    const result = runScenario(gap({ expectedComposite: 0.2, knownGapPinMode: "at-least" }));
    expect(result.verdict).toBe("EXPECTED_SHORTFALL");
    expect(result.passed).toBe(false);
    expect(result.knownGapFloorImprovedBy).toBeCloseTo(SHORTFALL_COMPOSITE - 0.2, 12);
  });

  it.each([
    ["an at-least floor on its pin (inside the tolerance)", gap({ knownGapPinMode: "at-least" }), "EXPECTED_SHORTFALL"],
    ["an exact pin that improved", gap({ expectedComposite: 0.2 }), "KNOWN_GAP_IMPROVED"],
    // Composite rose but a violation was added: that is a regression, not a higher floor.
    ["an at-least floor that rose on composite but gained a violation", gap({ expectedComposite: 0.2, expectedViolationCount: 0, knownGapPinMode: "at-least" }), "KNOWN_GAP_REGRESSED"],
    ["an at-least floor whose gap closed", {
      ...passing,
      knownGap: "test:known-gap",
      knownGapReason: "fixture: a floor the frame now clears",
      expectedComposite: 0.5,
      expectedViolationCount: 0,
      knownGapPinMode: "at-least",
      minScore: 1
    } satisfies BenchScenario, "KNOWN_GAP_UNEXPECTED_PASS"]
  ] as const)("does not report a floor improvement for %s", (_label, scenario, verdict) => {
    const result = runScenario(scenario);
    expect(result.verdict).toBe(verdict);
    expect(result).not.toHaveProperty("knownGapFloorImprovedBy");
  });
});

describe("runCorpus known-gap enforcement", () => {
  it("stays green when every known gap scores its pinned shortfall, and reports the shortfall", () => {
    const result = runCorpus([passing, gap()], { scoredAt });

    expect(result.passed).toBe(true);
    expect(result.failures).toEqual([]);
    expect(result.knownGaps).toEqual({ enforced: true, expectedShortfallCount: 1, breaches: [] });
    expect(result.verdictCounts).toMatchObject({ PASS: 1, EXPECTED_SHORTFALL: 1, FAIL: 0 });
    // Reported, not excluded: the gap is in results with its verdict, outside the scored mean.
    expect(result.results.map((entry) => [entry.scenarioId, entry.verdict])).toEqual([
      ["known-gap-test-passing", "PASS"],
      ["known-gap-test-shortfall", "EXPECTED_SHORTFALL"]
    ]);
    expect(result.composite).toBe(1);
  });

  it.each([
    [
      "a gap that regressed below its pin",
      gap({ expectedComposite: 0.5 }),
      "KNOWN_GAP_REGRESSED",
      /known-gap-test-shortfall: known gap REGRESSED: composite 0\.3333, 1 violation\(s\) is worse than its pinned composite 0\.5000, 1 violation\(s\)/
    ],
    [
      "a gap that gained a hard violation",
      gap({ expectedComposite: 0.3333, expectedViolationCount: 0 }),
      "KNOWN_GAP_REGRESSED",
      /known gap REGRESSED: .* is worse than its pinned composite 0\.3333, 0 violation\(s\)/
    ],
    [
      "a gap that improved past its pin",
      gap({ expectedComposite: 0.2 }),
      "KNOWN_GAP_IMPROVED",
      /known gap moved: composite 0\.3333, 1 violation\(s\) is better than its pinned composite 0\.2000, 1 violation\(s\) but still short of its bar; re-pin expectedComposite\/expectedViolationCount in the scenario's definition \(no source recorded\)$/
    ],
    [
      "a gap that now passes",
      { ...passing, scenarioId: "known-gap-test-closed", knownGap: "test:closed", knownGapReason: "was short", expectedComposite: 0.5, expectedViolationCount: 1 },
      "KNOWN_GAP_UNEXPECTED_PASS",
      /known-gap-test-closed: known gap unexpectedly PASSES \(composite 1\.0000, 0 violation\(s\), minScore 0\.7\); the gap closed: drop knownGap and its pins in the scenario's definition \(no source recorded\) and let it gate$/
    ],
    [
      "a bare, unpinned knownGap",
      { ...passing, scenarioId: "known-gap-test-bare", labels: shortfallLabels, knownGap: "tag-only" },
      "KNOWN_GAP_UNPINNED",
      /known-gap-test-bare: known gap is UNPINNED: knownGapReason is required with knownGap: say why the default path falls short; pin it in the scenario's definition \(no source recorded\)$/
    ]
  ] as const)("turns a baseline run red on %s", (_label, breaching, verdict, detail) => {
    const result = runCorpus([passing, breaching as BenchScenario], { scoredAt });

    expect(result.passed).toBe(false);
    expect(result.knownGaps.enforced).toBe(true);
    expect(result.knownGaps.breaches).toHaveLength(1);
    expect(result.knownGaps.breaches[0]!.verdict).toBe(verdict);
    expect(result.knownGaps.breaches[0]!.detail).toMatch(detail);
    expect(result.failures).toEqual([result.knownGaps.breaches[0]!.detail]);
    expect(result.verdictCounts[verdict]).toBe(1);
    // The ordinary scenario still scored and still counts: the gap is what failed the run.
    expect(result.status).toBe("SCORED");
    expect(result.composite).toBe(1);
  });

  it("reports but does not enforce pins under a candidate tuning, where closing a gap is the signal", () => {
    const candidate = applyTuningOverrides(DEFAULT_TUNING, { "retrieval.usageMaxBoost": 0.2 }, 0);
    const breaching = gap({ expectedComposite: 0.5 });

    const result = runCorpus([passing, breaching], { scoredAt, tuning: candidate });

    expect(result.knownGaps.enforced).toBe(false);
    expect(result.knownGaps.breaches.map((breach) => breach.verdict)).toEqual(["KNOWN_GAP_REGRESSED"]);
    expect(result.failures).toEqual([]);
    expect(result.passed).toBe(true);
  });

  it("still enforces pins when an explicit tuning equals the baseline", () => {
    const sameAsDefault = applyTuningOverrides(DEFAULT_TUNING, { "retrieval.usageMaxBoost": 0.15 }, 3);
    const result = runCorpus([passing, gap({ expectedComposite: 0.5 })], { scoredAt, tuning: sameAsDefault });

    expect(result.knownGaps.enforced).toBe(true);
    expect(result.passed).toBe(false);
  });

  it("keeps a scored FAIL red alongside a healthy known gap and names it", () => {
    const failing: BenchScenario = { ...passing, scenarioId: "known-gap-test-scored-fail", labels: shortfallLabels };
    const result = runCorpus([failing, gap()], { scoredAt });

    expect(result.passed).toBe(false);
    expect(result.failures).toEqual(["known-gap-test-scored-fail: FAIL (composite 0.3333, 1 violation(s))"]);
    expect(result.knownGaps.breaches).toEqual([]);
  });
});

describe("breach messages name where the pin lives", () => {
  const tempDirs: string[] = [];
  afterEach(() => {
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  const regression = { expectedComposite: 0.5, expectedViolationCount: 1 };

  it("names a declared pin source (in-code donors, generator templates, the vector arm)", () => {
    const source = "packages/bench/src/donors.ts, the gap block of known-gap-test-shortfall";
    const result = runCorpus([gap({ ...regression, knownGapPinSource: source })], { scoredAt });

    expect(result.knownGaps.breaches[0]!.pinSource).toBe(source);
    expect(result.failures[0]).toMatch(
      /; fix the regression, or if the new score is intended re-pin expectedComposite\/expectedViolationCount in packages\/bench\/src\/donors\.ts, the gap block of known-gap-test-shortfall$/
    );
  });

  it("names the corpus file a loaded scenario came from", () => {
    const dir = mkdtempSync(join(tmpdir(), "bench-known-gap-source-"));
    tempDirs.push(dir);
    writeFileSync(join(dir, "moved-gap.json"), JSON.stringify(gap(regression)));

    const result = runCorpus(loadCorpusDir(dir), { scoredAt });
    expect(result.knownGaps.breaches[0]!.pinSource).toBe(join(dir, "moved-gap.json"));
    expect(result.failures[0]!.endsWith(`re-pin expectedComposite/expectedViolationCount in ${join(dir, "moved-gap.json")}`)).toBe(true);
  });

  it("names the public corpus file and the digest a public re-pin must re-bless", () => {
    const publicDir = fileURLToPath(new URL("../corpus/public", import.meta.url));
    const scenario = loadCorpusDir(publicDir).find((entry) => entry.scenarioId === "authority-supersedes-current-outranks-retired")!;
    scenario.expectedComposite = 0.95; // edited in place, so the loaded object keeps its recorded file

    const result = runCorpus([scenario], { scoredAt });
    expect(result.knownGaps.breaches[0]!.pinSource).toBe(
      "packages/bench/corpus/public/authority-supersedes-current-outranks-retired.json, then re-bless l0.public_corpus.digest in .bench/baselines/accepted.json"
    );
  });

  it("keeps the source through the candidate-pair clone of the corpus", () => {
    const dir = mkdtempSync(join(tmpdir(), "bench-known-gap-pair-"));
    tempDirs.push(dir);
    writeFileSync(join(dir, "moved-gap.json"), JSON.stringify(gap(regression)));
    const overrideValues = { "retrieval.usageMaxBoost": 0.2 };
    const candidateTuning = applyTuningOverrides(DEFAULT_TUNING, overrideValues, 0);
    const candidateDescriptor = resolveCandidateDescriptor({ tuningVersion: candidateTuning.tuningVersion, overrideValues, codeVersion: "test" });

    const pair = runCorpusPair(loadCorpusDir(dir), { candidateTuning, candidateDescriptor });
    // The incumbent is the baseline arm, so its breach is enforced and must say where to re-pin.
    expect(pair.incumbent.knownGaps.enforced).toBe(true);
    expect(pair.incumbent.knownGaps.breaches[0]!.pinSource).toBe(join(dir, "moved-gap.json"));
    expect(pair.candidate.knownGaps.breaches[0]!.pinSource).toBe(join(dir, "moved-gap.json"));
  });

  it("says so when no source was recorded", () => {
    const result = runCorpus([gap(regression)], { scoredAt });
    expect(result.knownGaps.breaches[0]!.pinSource).toBeNull();
    expect(result.failures[0]).toMatch(/re-pin expectedComposite\/expectedViolationCount in the scenario's definition \(no source recorded\)$/);
  });
});

describe("runCorpus aggregate floor", () => {
  it("fails a run whose scenarios each clear their own bar but whose mean sits under the floor", () => {
    const clean = imperfectButClean();
    const result = runCorpus([passing, clean], { scoredAt, aggregateFloor: 1 });
    const cleanResult = result.results.find((entry) => entry.scenarioId === clean.scenarioId)!;

    // Both scenarios pass individually — the floor is the only reason the run is red.
    expect(result.results.every((entry) => entry.verdict === "PASS")).toBe(true);
    expect(cleanResult.composite).toBeLessThan(1);
    expect(result.aggregateFloor).toEqual({ floor: 1, measuredComposite: result.composite, met: false });
    expect(result.passed).toBe(false);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]).toMatch(/^aggregate floor unmet: scored mean composite 0\.\d{4} < declared floor 1$/);
  });

  it("passes the same run when the declared floor is at or under its mean", () => {
    const withoutFloor = runCorpus([passing, imperfectButClean()], { scoredAt });
    const atMean = runCorpus([passing, imperfectButClean()], { scoredAt, aggregateFloor: withoutFloor.composite });

    expect(withoutFloor.aggregateFloor).toBeNull();
    expect(withoutFloor.passed).toBe(true);
    expect(atMean.aggregateFloor?.met).toBe(true);
    expect(atMean.passed).toBe(true);
  });

  it("does not let known gaps count toward (or against) the scored mean the floor reads", () => {
    const result = runCorpus([passing, gap()], { scoredAt, aggregateFloor: 1 });
    expect(result.aggregateFloor).toEqual({ floor: 1, measuredComposite: 1, met: true });
    expect(result.passed).toBe(true);
  });

  it("cannot be met by a run that scored nothing", () => {
    const result = runCorpus([gap()], { scoredAt, aggregateFloor: 0 });

    expect(result.status).toBe("INSUFFICIENT_COVERAGE");
    expect(result.aggregateFloor).toEqual({ floor: 0, measuredComposite: null, met: false });
    expect(result.passed).toBe(false);
    expect(result.failures).toEqual(["aggregate floor 0 unmet: nothing was scored"]);
  });

  it.each([1.5, -0.1, Number.NaN, Number.POSITIVE_INFINITY])("rejects a declared floor of %s", (floor) => {
    expect(() => runCorpus([passing], { scoredAt, aggregateFloor: floor })).toThrow(
      /^runCorpus aggregateFloor must be a number between 0 and 1, got /
    );
  });
});

describe("BENCH_PUBLIC_CORPUS_AGGREGATE_FLOOR", () => {
  it("is the frozen SystemEval l0_composite floor, whose named harness is bench-run", () => {
    const floor = SYSTEM_EVAL_SPEC.floors.find((entry) => entry.key === "l0_composite");
    expect(floor).toMatchObject({ direction: "atLeast", harness: "bench-run" });
    expect(BENCH_PUBLIC_CORPUS_AGGREGATE_FLOOR).toBe(floor!.threshold);
  });
});

describe("isBaselineTuning", () => {
  it("treats an absent tuning and a value-identical override as the baseline", () => {
    expect(isBaselineTuning()).toBe(true);
    expect(isBaselineTuning(DEFAULT_TUNING)).toBe(true);
    expect(isBaselineTuning(applyTuningOverrides(DEFAULT_TUNING, {}, 7))).toBe(true);
  });

  it("detects any knob that moved off its default value", () => {
    expect(isBaselineTuning(applyTuningOverrides(DEFAULT_TUNING, { "retrieval.slugExactMatchEnabled": 0 }, 0))).toBe(false);
    expect(isBaselineTuning(applyTuningOverrides(DEFAULT_TUNING, { "retrieval.authorityDemotionEnabled": 1 }, 0))).toBe(false);
  });
});
