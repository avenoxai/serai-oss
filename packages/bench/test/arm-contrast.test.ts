import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { applyTuningOverrides, DEFAULT_TUNING } from "@serai/core";
import {
  armContrastClaimIssues,
  classifyArmContrast,
  L0_ARM_CONTRAST_CLAIMS,
  L0_ARM_CONTRAST_MIN_DELTA,
  runL0ArmContrast,
  runL0ArmContrasts,
  type L0ArmContrastClaim,
  type L0ArmContrastCorpora
} from "../src/arm-contrast.js";
import { loadCorpusDir } from "../src/corpus.js";
import { runCorpus } from "../src/runner.js";
import { SYSTEM_EVAL_SPEC } from "../src/system-eval/spec.js";
import { createVectorArmScenarios, runVectorArmCorpus } from "../src/vector-arm.js";

// HUBREV-P2 / P0-14: on 2026-09-12 the public corpus scored a bit-identical 1.0000 with seven
// retrieval subsystems switched off. These tests pin the arm-contrast gate that replaces that
// blindness: every subsystem has a claim with real scenarios behind it, the healthy registry is
// green, and switching any one subsystem off turns it red.

const corpora: L0ArmContrastCorpora = {
  public: loadCorpusDir(fileURLToPath(new URL("../corpus/public", import.meta.url))),
  generated: loadCorpusDir(fileURLToPath(new URL("../corpus/generated", import.meta.url))),
  contrast: loadCorpusDir(fileURLToPath(new URL("../corpus/contrast", import.meta.url))),
  vectorArm: createVectorArmScenarios()
};

/** The seven subsystems the 2026-09-12 review switched off without moving the corpus. */
const P0_14_KNOBS = [
  "retrieval.authorityContextEnabled",
  "retrieval.authorityDemotionEnabled",
  "retrieval.entityAnchorEnabled",
  "retrieval.slugExactMatchEnabled",
  "retrieval.explicitSupersessionDropEnabled",
  "retrieval.usageMaxBoost",
  "retrieval.cosineFloor"
];

// Whole-claim runs compile real frames for every claimed scenario under two arms; generous
// ceilings keep a loaded machine from reading slowness as failure.
const HEAVY = { timeout: 300_000 };

function claim(id: string): L0ArmContrastClaim {
  const found = L0_ARM_CONTRAST_CLAIMS.find((entry) => entry.id === id);
  if (!found) throw new Error(`no claim ${id}`);
  return found;
}

describe("classifyArmContrast", () => {
  it("uses the frozen SystemEval noise band as its minimum delta", () => {
    expect(L0_ARM_CONTRAST_MIN_DELTA).toBe(SYSTEM_EVAL_SPEC.noiseBand);
    expect(L0_ARM_CONTRAST_MIN_DELTA).toBeGreaterThan(0);
  });

  it.each([
    ["ON scores higher by more than the noise band", { composite: 1, violationCount: 0 }, { composite: 0.858, violationCount: 0 }, "DISCRIMINATES"],
    ["ON removes a hard violation at equal composite", { composite: 1, violationCount: 0 }, { composite: 1, violationCount: 2 }, "DISCRIMINATES"],
    ["the arms are identical (delta = 0)", { composite: 0.858, violationCount: 0 }, { composite: 0.858, violationCount: 0 }, "NO_CONTRAST"],
    ["the delta sits inside the noise band", { composite: 0.865, violationCount: 1 }, { composite: 0.858, violationCount: 1 }, "NO_CONTRAST"],
    ["ON scores lower by the noise band or more", { composite: 0.858, violationCount: 0 }, { composite: 1, violationCount: 0 }, "INVERTED"],
    ["ON adds a hard violation", { composite: 1, violationCount: 1 }, { composite: 1, violationCount: 0 }, "INVERTED"],
    ["ON trades a new violation for composite", { composite: 1, violationCount: 1 }, { composite: 0.5, violationCount: 0 }, "INVERTED"]
  ] as const)("classifies %s", (_label, on, off, verdict) => {
    expect(classifyArmContrast(on, off)).toBe(verdict);
  });

  it("treats a delta exactly at the noise band as a real difference", () => {
    expect(classifyArmContrast({ composite: 0.5 + L0_ARM_CONTRAST_MIN_DELTA, violationCount: 0 }, { composite: 0.5, violationCount: 0 })).toBe("DISCRIMINATES");
  });

  it.each([-0.01, Number.NaN, Number.POSITIVE_INFINITY])("rejects a minDelta of %s", (minDelta) => {
    expect(() => classifyArmContrast({ composite: 1, violationCount: 0 }, { composite: 0, violationCount: 0 }, minDelta)).toThrow(
      /^arm contrast minDelta must be a finite non-negative number, got /
    );
  });
});

describe("L0_ARM_CONTRAST_CLAIMS registry", () => {
  it("is structurally sound", () => {
    expect(armContrastClaimIssues(L0_ARM_CONTRAST_CLAIMS)).toEqual([]);
  });

  it("covers every subsystem the review switched off", () => {
    expect([...new Set(L0_ARM_CONTRAST_CLAIMS.map((entry) => entry.knob))].sort()).toEqual([...P0_14_KNOBS].sort());
  });

  it("names only scenarios that exist in the corpus they point at", () => {
    const ids = {
      public: new Set(corpora.public.map((scenario) => scenario.scenarioId)),
      generated: new Set(corpora.generated.map((scenario) => scenario.scenarioId)),
      contrast: new Set(corpora.contrast.map((scenario) => scenario.scenarioId)),
      "vector-arm": new Set(corpora.vectorArm.map((entry) => entry.scenario.scenarioId))
    };
    for (const entry of L0_ARM_CONTRAST_CLAIMS) {
      for (const { corpus, scenarioId } of entry.scenarios) expect(ids[corpus], `${entry.id} -> ${corpus}/${scenarioId}`).toContain(scenarioId);
    }
  });

  it.each([
    ["a duplicate claim id", [claim("usage-boost"), claim("usage-boost")], "usage-boost: duplicate claim id"],
    ["an unknown knob", [{ ...claim("usage-boost"), knob: "retrieval.noSuchKnob" }], "usage-boost: unknown knob retrieval.noSuchKnob"],
    ["arms that are the same tuning", [{ ...claim("usage-boost"), off: { "retrieval.usageMaxBoost": 0.15 } }], "usage-boost: on and off arms are the same tuning"],
    ["a claim with no scenario", [{ ...claim("usage-boost"), scenarios: [] }], "usage-boost: names no scenario"],
    ["a scenario named twice", [{ ...claim("slug-exact-match"), scenarios: [...claim("slug-exact-match").scenarios, ...claim("slug-exact-match").scenarios] }], "slug-exact-match: names a scenario twice"]
  ] as Array<[string, L0ArmContrastClaim[], string]>)("flags %s", (_label, claims, issue) => {
    expect(armContrastClaimIssues(claims)).toContain(issue);
  });

  it("flags an arm value the tuning validator refuses", () => {
    const issues = armContrastClaimIssues([{ ...claim("usage-boost"), off: { "retrieval.usageMaxBoost": 9 } }]);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatch(/^usage-boost: off arm is not a valid tuning: Invalid tuning override: retrieval\.usageMaxBoost/);
  });
});

// HUBREV-P2-F3 (review F4): the contrast only asked that ON beat OFF, so a subsystem cut down
// rather than cut off (a boost at 5% of its value) still read DISCRIMINATES. A claim with
// onMeetsBar also needs every claimed ON arm to meet its scenario's own bar.
describe("onMeetsBar", () => {
  const usage = claim("usage-boost");
  const usageScenarioId = usage.scenarios[0]!.scenarioId;
  /** The usage scenario with a bar no frame can reach: ON still beats OFF, but misses it. */
  const unreachableBar: L0ArmContrastCorpora = {
    ...corpora,
    public: corpora.public.map((scenario) => (scenario.scenarioId === usageScenarioId ? { ...scenario, minScore: 1.1 } : scenario))
  };

  it("fails WEAKENED when ON still beats OFF but misses its scenario bar, and names the bar", async () => {
    const result = await runL0ArmContrast({ ...usage, onMeetsBar: true }, unreachableBar);

    expect(result.verdict).toBe("WEAKENED");
    expect(result.passed).toBe(false);
    expect(result.scenarios[0]).toMatchObject({ verdict: "WEAKENED", onBar: { minScore: 1.1, met: false } });
    expect(result.scenarios[0]!.compositeDelta).toBeGreaterThanOrEqual(L0_ARM_CONTRAST_MIN_DELTA);
    expect(result.detail).toMatch(
      /^usage-boost \(retrieval\.usageMaxBoost\): WEAKENED: public\/rank-usage-feedback-breaks-relevance-tie WEAKENED \(on \d\.\d{4}\/0v, off \d\.\d{4}\/\d+v; ON misses its bar: minScore 1\.1, 0v\)$/
    );
  }, HEAVY);

  it("leaves the same contrast DISCRIMINATES when the claim does not ask for the bar", async () => {
    const result = await runL0ArmContrast({ ...usage, onMeetsBar: false }, unreachableBar);

    expect(result.verdict).toBe("DISCRIMINATES");
    expect(result.scenarios[0]!.onBar).toEqual({ minScore: 1.1, met: false });
  }, HEAVY);

  it("keeps NO_CONTRAST for a severed subsystem rather than calling it WEAKENED", async () => {
    const result = await runL0ArmContrast({ ...usage, on: usage.off, onMeetsBar: true }, unreachableBar);
    expect(result.verdict).toBe("NO_CONTRAST");
  }, HEAVY);

  it("ranks WEAKENED above NO_CONTRAST when a claim's scenarios disagree", async () => {
    // The slug scenario does not move under the usage arms, so it is NO_CONTRAST beside the WEAKENED one.
    const result = await runL0ArmContrast(
      { ...usage, onMeetsBar: true, scenarios: [...usage.scenarios, ...claim("slug-exact-match").scenarios] },
      unreachableBar
    );
    expect(result.scenarios.map((entry) => entry.verdict)).toEqual(["WEAKENED", "NO_CONTRAST"]);
    expect(result.verdict).toBe("WEAKENED");
  }, HEAVY);

  it("reports no bar for a missing scenario", async () => {
    const result = await runL0ArmContrast({ ...usage, onMeetsBar: true, scenarios: [{ corpus: "public", scenarioId: "no-such-scenario" }] }, corpora);
    expect(result.scenarios[0]).toMatchObject({ verdict: "MISSING_SCENARIO", onBar: null });
  });
});

describe("the L0 arm-contrast gate", () => {
  // One test per claim, each running only its own claim: a real regression in one subsystem fails
  // exactly the test named after it, and the failure message is that claim's detail line.
  it.each(L0_ARM_CONTRAST_CLAIMS.map((entry) => [entry.id, entry] as const))(
    "%s: discriminates on the healthy code",
    async (_id, entry) => {
      const result = await runL0ArmContrast(entry, corpora);

      expect(result.verdict, result.detail).toBe("DISCRIMINATES");
      expect(result.passed).toBe(true);
      expect(result.detail).toBe("");
      for (const scenario of result.scenarios) {
        // Each discrimination is a real move: composite past the noise band or a removed violation.
        expect(
          (scenario.compositeDelta ?? 0) >= L0_ARM_CONTRAST_MIN_DELTA || (scenario.violationDelta ?? 0) > 0,
          `${entry.id} -> ${scenario.corpus}/${scenario.scenarioId}`
        ).toBe(true);
      }
      // onMeetsBar is set exactly where it can hold: a claim whose ON arm passes every claimed
      // scenario must ask for it, so a weakened subsystem cannot hide behind a claim that forgot to.
      const onArmPasses = result.scenarios.every((scenario) => scenario.onBar?.met === true);
      expect(Boolean(entry.onMeetsBar), `${entry.id}: its ON arm ${onArmPasses ? "meets" : "misses"} the bar; onMeetsBar must be ${onArmPasses}`).toBe(onArmPasses);
    },
    HEAVY.timeout
  );
});

describe("runL0ArmContrasts", () => {
  // Tied arms are NO_CONTRAST whether or not the subsystem works, so these aggregation tests do not
  // depend on the health of any real subsystem.
  const tied = (id: string): L0ArmContrastClaim => ({ ...claim(id), on: claim(id).off });

  it("fails the report and lists every failing claim's detail in order", HEAVY, async () => {
    const report = await runL0ArmContrasts([tied("slug-exact-match"), tied("usage-boost")], corpora);

    expect(report.passed).toBe(false);
    expect(report.minDelta).toBe(L0_ARM_CONTRAST_MIN_DELTA);
    expect(report.results.map((result) => result.verdict)).toEqual(["NO_CONTRAST", "NO_CONTRAST"]);
    expect(report.failures).toEqual(report.results.map((result) => result.detail));
    expect(report.failures[0]!.startsWith("slug-exact-match (retrieval.slugExactMatchEnabled): NO_CONTRAST: ")).toBe(true);
    expect(report.failures[1]!.startsWith("usage-boost (retrieval.usageMaxBoost): NO_CONTRAST: ")).toBe(true);
  });

  it("passes the report when its one claim (usage-boost) discriminates", HEAVY, async () => {
    const report = await runL0ArmContrasts([claim("usage-boost")], corpora);
    expect(report.failures).toEqual([]);
    expect(report.passed).toBe(true);
  });

  it("is red when the report has no claim at all", async () => {
    expect((await runL0ArmContrasts([], corpora)).passed).toBe(false);
  });
});

describe("switching a subsystem off turns the bench red", () => {
  // A subsystem that is disabled, severed or a no-op scores the same with its knob on as off.
  // Running each claim with its ON arm replaced by its OFF arm is exactly that state. Each test
  // runs only its own claim, so it names its own subsystem.
  it.each(L0_ARM_CONTRAST_CLAIMS.map((entry) => [entry.id, entry] as const))(
    "%s: the contrast reports NO_CONTRAST and fails",
    async (_id, entry) => {
      const switchedOff: L0ArmContrastClaim = { ...entry, on: entry.off };

      const result = await runL0ArmContrast(switchedOff, corpora);
      expect(result.verdict).toBe("NO_CONTRAST");
      expect(result.passed).toBe(false);
      expect(result.scenarios.every((scenario) => scenario.verdict === "NO_CONTRAST" && scenario.compositeDelta === 0 && scenario.violationDelta === 0)).toBe(true);
      expect(result.detail.startsWith(`${entry.id} (${entry.knob}): NO_CONTRAST: `)).toBe(true);
    },
    HEAVY.timeout
  );

  // Subsystems that ship ON must also turn the ordinary baseline corpus run red when switched off.
  const defaultOn = L0_ARM_CONTRAST_CLAIMS.filter((entry) => Object.keys(entry.on).length === 0);

  it("has a default-on claim for slug exact match, usage feedback and the vector arm", () => {
    expect(defaultOn.map((entry) => entry.id).sort()).toEqual(["slug-exact-match", "usage-boost", "vector-arm"]);
  });

  it.each(defaultOn.map((entry) => [entry.id, entry] as const))(
    "%s: the corpus run is green by default and red with the subsystem off",
    async (_id, entry) => {
      const off = applyTuningOverrides(DEFAULT_TUNING, { ...entry.off }, 0);
      const scoredAt = "2026-09-24T00:00:00.000Z";
      const vector = entry.scenarios.every((scenario) => scenario.corpus === "vector-arm");
      const claimed = new Set(entry.scenarios.map((scenario) => scenario.scenarioId));
      const run = async (tuning?: typeof off) => vector
        ? runVectorArmCorpus(corpora.vectorArm.filter((input) => claimed.has(input.scenario.scenarioId)), { scoredAt, tuning })
        : runCorpus(corpora.public.filter((scenario) => claimed.has(scenario.scenarioId)), { scoredAt, tuning, aggregateFloor: 1 });

      const healthy = await run();
      expect(healthy.passed).toBe(true);
      expect(healthy.results.every((result) => result.verdict === "PASS")).toBe(true);

      // A scored FAIL fails `runCorpus` whatever else the corpus holds, so the full public run is
      // red too; the subset keeps this per-subsystem proof cheap.
      const switchedOff = await run(off);
      expect(switchedOff.passed).toBe(false);
      expect(switchedOff.results.map((result) => result.verdict)).toEqual(entry.scenarios.map(() => "FAIL"));
      expect(switchedOff.failures.some((failure) => /: FAIL \(composite /.test(failure))).toBe(true);
    },
    HEAVY.timeout
  );

  it("catches a subsystem neutralised by its own parameter, not just by its switch", HEAVY, async () => {
    // Entity anchoring switched on with a zero boost is live code doing nothing.
    const neutralised: L0ArmContrastClaim = {
      ...claim("entity-anchor"),
      on: { "retrieval.entityAnchorEnabled": 1, "retrieval.entityAnchorBoost": 0 }
    };
    const result = await runL0ArmContrast(neutralised, corpora);
    expect(result.verdict).toBe("NO_CONTRAST");
    expect(result.passed).toBe(false);
  });

  it("fails a claim whose ON arm scores worse than its OFF arm", HEAVY, async () => {
    const entry = claim("slug-exact-match");
    const result = await runL0ArmContrast({ ...entry, on: entry.off, off: entry.on }, corpora);
    expect(result.verdict).toBe("INVERTED");
    expect(result.passed).toBe(false);
    expect(result.detail).toMatch(/^slug-exact-match \(retrieval\.slugExactMatchEnabled\): INVERTED: public\/rank-slug-exact-match-bare-slug INVERTED \(on 0\.8884\/0v, off 1\.0000\/0v\)$/);
  });

  it("fails a claim whose scenario is missing, or that names none", async () => {
    const missing = await runL0ArmContrast(
      { ...claim("usage-boost"), scenarios: [{ corpus: "public", scenarioId: "no-such-scenario" }] },
      corpora
    );
    expect(missing.verdict).toBe("MISSING_SCENARIO");
    expect(missing.passed).toBe(false);
    expect(missing.detail).toBe("usage-boost (retrieval.usageMaxBoost): MISSING_SCENARIO: public/no-such-scenario is missing");

    const empty = await runL0ArmContrast({ ...claim("usage-boost"), scenarios: [] }, corpora);
    expect(empty.verdict).toBe("MISSING_SCENARIO");
    expect(empty.detail).toBe("usage-boost (retrieval.usageMaxBoost): MISSING_SCENARIO: the claim names no scenario");
  });
});
