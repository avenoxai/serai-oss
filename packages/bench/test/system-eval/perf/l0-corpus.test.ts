import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { applyTuningOverrides, DEFAULT_TUNING } from "@serai/core";
import { loadCorpusDir } from "../../../src/corpus.js";
import {
  computeL0CorpusComposite,
  defaultPublicCorpusDir,
  publicCorpusDigest
} from "../../../src/system-eval/perf/collectors/l0-corpus.js";

// The honest L0 recall gate. collectQualityMetrics historically emitted a hardcoded
// l0_composite = 1, so a recall/ranking regression in the live context frame passed
// the measure:all gate silently. computeL0CorpusComposite replaces that constant with
// the REAL composite over the public corpus (deterministic, per-scenario frozen clock).
// These tests pin three properties: GREEN at HEAD (no false red), DETERMINISTIC + no
// clock leak, and LOAD-BEARING (a dropped must-include trips it).

const repoRoot = fileURLToPath(new URL("../../../../../", import.meta.url));

/**
 * The CLOSED set of public scenarios allowed to sit outside the scored floor. `knownGap` is the
 * ONLY way a public scenario escapes `l0_composite`, so the escape hatch is pinned by MEMBERSHIP.
 * It is deliberately NOT pinned as `scoredCount + knownGapCount === perScenario.length`: the
 * collector satisfies that by construction (`knownGapCount = outcomes.length - scored.length`,
 * `perScenario = outcomes.map(...)`), so such an assertion cannot fail for any corpus and would
 * leave a real regression free to hide behind a fresh `knownGap` stamp — see the "REFUSES a new
 * knownGap" probe below, which demonstrates that exact bypass.
 *
 * The three entries are the durable-authority family (corpus/public/authority-*), measured against
 * the dark authority knobs: reported in perScenario and judged against their pinned shortfall (a
 * moved gap trips the floor). Adding a fourth is a deliberate corpus-policy decision that must edit
 * this list.
 */
const KNOWN_GAP_PUBLIC_SCENARIOS = [
  "authority-inferred-fact-never-federated",
  "authority-mutual-supersession-no-current-side",
  "authority-supersedes-current-outranks-retired"
] as const;

/**
 * boot-cold-budget with an unsatisfiable must-include scores mustInclude 0 with one hard violation
 * while tokenBudget (0.1) and stability (0.05) hold: composite (0.1 + 0.05) / 0.45 = 1/3.
 */
const SHORTFALL_PIN = { expectedComposite: 0.3333, expectedViolationCount: 1 } as const;

function readPassing(): Record<string, unknown> {
  return JSON.parse(
    readFileSync(join(repoRoot, "packages/bench/corpus/public/boot-cold-budget.json"), "utf8")
  ) as Record<string, unknown>;
}

function impossibleIncludeGap(
  passing: Record<string, unknown>,
  pin: { expectedComposite: number; expectedViolationCount: number }
): Record<string, unknown> {
  return {
    ...passing,
    scenarioId: "l0-knowngap-impossible-include",
    knownGap: "fixture: measured but not gating",
    knownGapReason: "fixture: the must-include marker is never rendered",
    ...pin,
    labels: {
      ...(passing.labels as Record<string, unknown>),
      mustInclude: [{ kind: "frame-text", ref: "__definitely_absent_marker_zzz__", why: "knownGap probe" }]
    }
  };
}

/** The scenario ids the public corpus actually declares as knownGap, read from the corpus itself. */
function publicKnownGapIds(corpusDir = defaultPublicCorpusDir(repoRoot)): string[] {
  return loadCorpusDir(corpusDir)
    .filter((scenario) => scenario.knownGap !== undefined)
    .map((scenario) => scenario.scenarioId)
    .sort();
}

describe("computeL0CorpusComposite — the honest L0 recall gate", () => {
  it("is GREEN at HEAD: every scored public scenario scores a perfect composite (no false red)", () => {
    const r = computeL0CorpusComposite({ root: repoRoot });
    expect(r.scoredCount).toBeGreaterThan(0);
    // The knownGap escape hatch is a closed, named list — not "whatever the corpus happens to
    // declare". Marking any other public scenario knownGap to dodge a red turns this red.
    expect(publicKnownGapIds()).toEqual([...KNOWN_GAP_PUBLIC_SCENARIOS]);
    expect(r.knownGapCount).toBe(KNOWN_GAP_PUBLIC_SCENARIOS.length);
    // Excluded from the floor but still REPORTED, checked here on the REAL corpus (the fixture test
    // below pins the same contract on a synthetic dir). Deliberately NOT
    // `scoredCount === perScenario.length - gaps`: the collector satisfies that by construction
    // (same `knownGapCount = outcomes.length - scored.length` identity noted above), so such an
    // assertion reads as a second guard while carrying no coverage of its own.
    expect(r.perScenario.map((s) => s.scenarioId)).toEqual(
      expect.arrayContaining([...KNOWN_GAP_PUBLIC_SCENARIOS])
    );
    expect(r.meanComposite).toBe(1);
    expect(r.passRate).toBe(1);
    expect(r.composite).toBe(1); // min(meanComposite, passRate) — holds the frozen l0_composite>=1 floor
    expect(r.allPassed).toBe(true);
    expect(r.perScenario.every((s) => !s.error)).toBe(true);
    // Each known gap is judged against its pin (HUBREV-P2): all three hold their expected shortfall.
    expect(r.expectedShortfallCount).toBe(KNOWN_GAP_PUBLIC_SCENARIOS.length);
    expect(r.knownGapBreaches).toEqual([]);
    expect(
      r.perScenario.filter((s) => s.verdict === "EXPECTED_SHORTFALL").map((s) => s.scenarioId).sort()
    ).toEqual([...KNOWN_GAP_PUBLIC_SCENARIOS]);
  });

  it("is DETERMINISTIC across runs and never leaks a patched global Date", () => {
    const RealDate = globalThis.Date;
    const a = computeL0CorpusComposite({ root: repoRoot });
    const b = computeL0CorpusComposite({ root: repoRoot });
    expect(globalThis.Date).toBe(RealDate); // withFrozenClock restored the real clock in finally
    expect(b).toEqual(a);
  });

  it("REPORTS a pinned known gap as its expected shortfall without moving the floor", () => {
    const dir = mkdtempSync(join(tmpdir(), "serai-l0-knowngap-"));
    try {
      const passing = readPassing();
      writeFileSync(join(dir, "passing.json"), JSON.stringify(passing));

      // The same tampered twin the sensitivity probe uses — but declared as a known gap, pinned at
      // exactly its shortfall. It must land in perScenario (reported) and leave the floor at 1.
      writeFileSync(join(dir, "aspirational.json"), JSON.stringify(impossibleIncludeGap(passing, SHORTFALL_PIN)));

      const r = computeL0CorpusComposite({ corpusDir: dir });
      expect(r.scoredCount).toBe(1);
      expect(r.knownGapCount).toBe(1);
      expect(r.expectedShortfallCount).toBe(1);
      expect(r.knownGapBreaches).toEqual([]);
      expect(r.perScenario.map((s) => [s.scenarioId, s.verdict]).sort()).toEqual([
        ["boot-cold-budget", "PASS"],
        ["l0-knowngap-impossible-include", "EXPECTED_SHORTFALL"]
      ]);
      expect(r.meanComposite).toBe(1);
      expect(r.passRate).toBe(1);
      expect(r.composite).toBe(1);
      expect(r.allPassed).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([
    ["REGRESSED below its pin", { expectedComposite: 0.5, expectedViolationCount: 1 }, false, "KNOWN_GAP_REGRESSED"],
    ["IMPROVED past its pin", { expectedComposite: 0.2, expectedViolationCount: 1 }, false, "KNOWN_GAP_IMPROVED"],
    ["unexpectedly PASSING", { expectedComposite: 0.5, expectedViolationCount: 1 }, true, "KNOWN_GAP_UNEXPECTED_PASS"]
  ] as const)("TRIPS the floor when a known gap has %s", (_label, pin, satisfiable, verdict) => {
    const dir = mkdtempSync(join(tmpdir(), "serai-l0-gapbreach-"));
    try {
      const passing = readPassing();
      writeFileSync(join(dir, "passing.json"), JSON.stringify(passing));
      const gapScenario = satisfiable
        ? { ...passing, scenarioId: "l0-knowngap-impossible-include", knownGap: "fixture", knownGapReason: "fixture", ...pin }
        : impossibleIncludeGap(passing, pin);
      writeFileSync(join(dir, "gap.json"), JSON.stringify(gapScenario));

      const r = computeL0CorpusComposite({ corpusDir: dir });
      // The scored mean is untouched — the moved gap alone pulls passRate, and so the floor, below 1.
      expect(r.meanComposite).toBe(1);
      expect(r.passRate).toBe(0.5);
      expect(r.composite).toBe(0.5); // would flip floorsOk (l0_composite >= 1)
      expect(r.allPassed).toBe(false);
      expect(r.knownGapBreaches).toEqual([{ scenarioId: "l0-knowngap-impossible-include", verdict }]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not judge pins under a candidate tuning (the arm may close a gap on purpose)", () => {
    const dir = mkdtempSync(join(tmpdir(), "serai-l0-gaptuned-"));
    try {
      const passing = readPassing();
      writeFileSync(join(dir, "passing.json"), JSON.stringify(passing));
      writeFileSync(join(dir, "gap.json"), JSON.stringify(impossibleIncludeGap(passing, { expectedComposite: 0.5, expectedViolationCount: 1 })));
      const tuning = applyTuningOverrides(DEFAULT_TUNING, { "retrieval.authorityDemotionEnabled": 1 }, 0);

      const r = computeL0CorpusComposite({ corpusDir: dir, tuning });
      expect(r.knownGapBreaches).toEqual([]);
      expect(r.passRate).toBe(1);
      expect(r.composite).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("REFUSES a new knownGap: parking a real regression as an accepted gap trips the membership pin", () => {
    const dir = mkdtempSync(join(tmpdir(), "serai-l0-parked-"));
    try {
      cpSync(defaultPublicCorpusDir(repoRoot), dir, { recursive: true });

      // The exact bypass the membership pin exists to catch: take a GATING public scenario, break
      // its must-include so it can never score, then stamp it knownGap so the floor stops looking.
      // A careful saboteur also pins the shortfall exactly, so the parked gap reads as expected.
      const target = join(dir, "boot-cold-budget.json");
      const parked = JSON.parse(readFileSync(target, "utf8")) as Record<string, unknown>;
      parked.knownGap = "sabotage: a real regression parked as an accepted gap";
      parked.knownGapReason = "sabotage";
      parked.expectedComposite = SHORTFALL_PIN.expectedComposite;
      parked.expectedViolationCount = SHORTFALL_PIN.expectedViolationCount;
      parked.labels = {
        ...(parked.labels as Record<string, unknown>),
        mustInclude: [{ kind: "frame-text", ref: "__definitely_absent_marker_zzz__", why: "sabotage probe" }]
      };
      writeFileSync(target, JSON.stringify(parked));

      const r = computeL0CorpusComposite({ corpusDir: dir });

      // Every aggregate stays perfect — which is precisely why no aggregate can be the guard.
      expect(r.meanComposite).toBe(1);
      expect(r.passRate).toBe(1);
      expect(r.composite).toBe(1);
      expect(r.allPassed).toBe(true);
      // And the arithmetic identity holds too, on a corpus that has just been sabotaged.
      expect(r.scoredCount + r.knownGapCount).toBe(r.perScenario.length);

      // Membership is the one thing that sees it.
      expect(publicKnownGapIds(dir)).toContain("boot-cold-budget");
      expect(publicKnownGapIds(dir)).not.toEqual([...KNOWN_GAP_PUBLIC_SCENARIOS]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("is LOAD-BEARING: an unsatisfiable must-include drops the composite below the floor", () => {
    const dir = mkdtempSync(join(tmpdir(), "serai-l0-sensitivity-"));
    try {
      // A real, passing scenario...
      const passing = JSON.parse(
        readFileSync(join(repoRoot, "packages/bench/corpus/public/boot-cold-budget.json"), "utf8")
      ) as Record<string, unknown>;
      writeFileSync(join(dir, "passing.json"), JSON.stringify(passing));

      // ...plus a tampered twin whose must-include can never appear in the frame → a
      // mustInclude score of 0 and a hard violation (must-include.ts:46-52).
      const failing = {
        ...passing,
        scenarioId: "l0-sensitivity-impossible-include",
        labels: {
          ...(passing.labels as Record<string, unknown>),
          mustInclude: [{ kind: "frame-text", ref: "__definitely_absent_marker_zzz__", why: "sensitivity probe" }]
        }
      };
      writeFileSync(join(dir, "failing.json"), JSON.stringify(failing));

      const r = computeL0CorpusComposite({ corpusDir: dir });
      expect(r.scoredCount).toBe(2);
      expect(r.passRate).toBeLessThan(1);
      expect(r.composite).toBeLessThan(1); // would flip floorsOk (l0_composite >= 1) — the gate bites
      const failed = r.perScenario.find((s) => s.scenarioId === "l0-sensitivity-impossible-include");
      expect(failed?.passed).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("publicCorpusDigest — pins the L0 corpus against silent weakening", () => {
  it("is a deterministic 64-hex digest over the real corpus", () => {
    const a = publicCorpusDigest({ root: repoRoot });
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(publicCorpusDigest({ root: repoRoot })).toBe(a);
  });

  it("changes when a scenario is removed or edited (the corpus can't be trimmed to flatter the floor)", () => {
    const dir = mkdtempSync(join(tmpdir(), "serai-l0-digest-"));
    try {
      cpSync(join(repoRoot, "packages/bench/corpus/public"), dir, { recursive: true });
      const full = publicCorpusDigest({ corpusDir: dir });
      expect(full).toMatch(/^[0-9a-f]{64}$/);

      // Remove a scenario → digest must change (gated invariant would trip).
      rmSync(join(dir, "boot-cold-budget.json"));
      const afterRemove = publicCorpusDigest({ corpusDir: dir });
      expect(afterRemove).not.toBe(full);

      // Edit a scenario in place → digest must change too.
      const edited = join(dir, "boot-warm-budget.json");
      writeFileSync(edited, readFileSync(edited, "utf8").replace(/}\s*$/, ', "extra": 1}'));
      expect(publicCorpusDigest({ corpusDir: dir })).not.toBe(afterRemove);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
