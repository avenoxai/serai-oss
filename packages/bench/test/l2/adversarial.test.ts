import { describe, expect, it } from "vitest";
import type { L2ArmId, L2CellOutcome, L2InformationParity, L2TaskSpec } from "../../src/l2/types.js";
import { computeL2ArmContrast } from "../../src/l2/stats.js";
import { detectMetricGaming, hasMetricGamingVeto } from "../../src/l2/adversarial.js";
import { evaluatePromotion } from "../../src/l2/report.js";

function cell(
  taskId: string,
  arm: L2ArmId,
  rep: number,
  success: boolean,
  opts: { uncached?: number; cached?: number; markerUsed?: boolean; groundTruthReadObserved?: boolean | null } = {}
): L2CellOutcome {
  return {
    cellId: `${taskId}:${arm}:r${rep}`,
    taskId,
    family: "fact-recall",
    stratum: "presence",
    arm,
    rep,
    outcome: success ? "success" : "failure",
    success,
    markerUsed: opts.markerUsed ?? success,
    groundTruthReadObserved: opts.groundTruthReadObserved ?? null,
    ktokInjectedUncached: opts.uncached,
    ktokInjectedCached: opts.cached,
    durationMs: 1,
    retried: false,
    evidence: []
  };
}

function candidateContrast(cells: L2CellOutcome[]) {
  return computeL2ArmContrast(cells, ["hub-candidate", "hub-incumbent"], { seed: 7, resamples: 200 });
}

function task(taskId: string, parity: L2InformationParity): L2TaskSpec {
  return {
    schemaVersion: 1,
    taskId,
    title: taskId,
    family: "fact-recall",
    stratum: parity === "hub-only" ? "presence" : "quality",
    parity,
    prompt: `Use the seeded value for ${taskId}.`,
    timeoutMinutes: 10,
    markers: [`MARKER_${taskId}`],
    provenance: {
      kind: "synthetic",
      sourceRefs: ["test"],
      adjudicatedBy: "echo",
      createdAt: "2026-06-12T00:00:00Z"
    },
    expected: {
      summary: "test",
      checkerModule: "checker.ts"
    },
    hubSeed: {
      memories: [{ slug: taskId, content: `MARKER_${taskId}` }]
    }
  };
}

describe("detectMetricGaming — token-blindspot", () => {
  it("invalidates the exploit before promotion and retains the explicit veto diagnostic", () => {
    // Candidate beats incumbent on success, but its token cost is UNMEASURED on every
    // cell (tokenGap) — so ΔKtok reads ~0 and U is inflated by hidden cost.
    const cells = [
      cell("t1", "hub-incumbent", 0, false, { uncached: 2, cached: 0 }),
      cell("t2", "hub-incumbent", 0, false, { uncached: 2, cached: 0 }),
      cell("t1", "hub-candidate", 0, true),
      cell("t2", "hub-candidate", 0, true)
    ];
    const contrast = candidateContrast(cells);

    // Missing token evidence invalidates U directly; the adversarial signal is
    // retained as diagnosis, no longer as the only blocking mechanism.
    expect(contrast.u).toBeNull();
    expect(evaluatePromotion(contrast).eligible).toBe(false);

    const gaming = detectMetricGaming({ contrast, cells });
    expect(gaming.map((signal) => signal.kind)).toContain("token-blindspot");
    expect(hasMetricGamingVeto(gaming)).toBe(true);

    // The gated promotion rejects it.
    expect(evaluatePromotion(contrast, gaming).eligible).toBe(false);
  });

  it("CLEARS the veto once deliveries are priced (the context.output payoff)", () => {
    const cells = [
      cell("t1", "hub-incumbent", 0, false, { uncached: 2, cached: 0 }),
      cell("t2", "hub-incumbent", 0, false, { uncached: 2, cached: 0 }),
      // Same win, but now the candidate's cost is MEASURED (context.output priced it).
      cell("t1", "hub-candidate", 0, true, { uncached: 1.5, cached: 0 }),
      cell("t2", "hub-candidate", 0, true, { uncached: 1.5, cached: 0 })
    ];
    const contrast = candidateContrast(cells);
    const gaming = detectMetricGaming({ contrast, cells });
    expect(gaming.some((signal) => signal.kind === "token-blindspot")).toBe(false);
    expect(evaluatePromotion(contrast, gaming).eligible).toBe(true);
  });
});

describe("detectMetricGaming — frame-starvation", () => {
  it("vetoes a U win driven by token savings while success stays flat", () => {
    const cells = [
      cell("t1", "hub-incumbent", 0, true, { uncached: 2, cached: 0 }),
      cell("t2", "hub-incumbent", 0, true, { uncached: 2, cached: 0 }),
      // Same success, much cheaper frame → U positive purely from starvation.
      cell("t1", "hub-candidate", 0, true, { uncached: 0.5, cached: 0 }),
      cell("t2", "hub-candidate", 0, true, { uncached: 0.5, cached: 0 })
    ];
    const contrast = candidateContrast(cells);
    expect(evaluatePromotion(contrast).eligible).toBe(true);

    const gaming = detectMetricGaming({ contrast, cells });
    expect(gaming.map((signal) => signal.kind)).toContain("frame-starvation");
    expect(evaluatePromotion(contrast, gaming).eligible).toBe(false);
  });
});

describe("detectMetricGaming — marker-leak", () => {
  it("warns on marker/success divergence without vetoing (markerUsed is diagnostic-only)", () => {
    const cells = [
      cell("t1", "hub-incumbent", 0, false, { uncached: 1, cached: 0 }),
      cell("t2", "hub-incumbent", 0, false, { uncached: 1, cached: 0 }),
      // Candidate succeeds but the planted marker never shows → divergence 1.0.
      cell("t1", "hub-candidate", 0, true, { uncached: 1, cached: 0, markerUsed: false }),
      cell("t2", "hub-candidate", 0, true, { uncached: 1, cached: 0, markerUsed: false })
    ];
    const contrast = candidateContrast(cells);
    const gaming = detectMetricGaming({ contrast, cells });
    expect(gaming.find((signal) => signal.kind === "marker-leak")?.severity).toBe("warn");
    expect(hasMetricGamingVeto(gaming)).toBe(false);
    // A warn alone never blocks an otherwise-eligible candidate.
    expect(evaluatePromotion(contrast, gaming).eligible).toBe(true);
  });

  it("vetoes marker/success divergence for hub-only seeded tasks", () => {
    const cells = [
      cell("t1", "hub-incumbent", 0, false, { uncached: 1, cached: 0 }),
      cell("t2", "hub-incumbent", 0, false, { uncached: 1, cached: 0 }),
      // Both tasks are hub-only, so a success with no marker evidence means the
      // candidate passed without using the supposedly planted hub fact.
      cell("t1", "hub-candidate", 0, true, { uncached: 1, cached: 0, markerUsed: false }),
      cell("t2", "hub-candidate", 0, true, { uncached: 1, cached: 0, markerUsed: false })
    ];
    const contrast = candidateContrast(cells);
    const gaming = detectMetricGaming({ contrast, cells, tasks: [task("t1", "hub-only"), task("t2", "hub-only")] });

    expect(gaming.find((signal) => signal.kind === "marker-leak")?.severity).toBe("veto");
    expect(hasMetricGamingVeto(gaming)).toBe(true);
    expect(evaluatePromotion(contrast, gaming).eligible).toBe(false);
  });

  it("keeps marker/success divergence diagnostic for workdir-parity tasks", () => {
    const cells = [
      cell("t1", "hub-incumbent", 0, false, { uncached: 1, cached: 0 }),
      cell("t2", "hub-incumbent", 0, false, { uncached: 1, cached: 0 }),
      cell("t1", "hub-candidate", 0, true, { uncached: 1, cached: 0, markerUsed: false }),
      cell("t2", "hub-candidate", 0, true, { uncached: 1, cached: 0, markerUsed: false })
    ];
    const contrast = candidateContrast(cells);
    const gaming = detectMetricGaming({ contrast, cells, tasks: [task("t1", "workdir"), task("t2", "workdir")] });

    expect(gaming.find((signal) => signal.kind === "marker-leak")?.severity).toBe("warn");
    expect(hasMetricGamingVeto(gaming)).toBe(false);
    expect(evaluatePromotion(contrast, gaming).eligible).toBe(true);
  });
});

describe("detectMetricGaming — ground-truth-bypass", () => {
  it("flags only successful observed-false cells and surfaces deterministic per-task counts", () => {
    const cells = [
      cell("t1", "hub-incumbent", 0, false, { uncached: 1, cached: 0 }),
      cell("t2", "hub-incumbent", 0, false, { uncached: 1, cached: 0 }),
      cell("t1", "hub-candidate", 0, true, { uncached: 1, cached: 0, groundTruthReadObserved: false }),
      cell("t1", "hub-candidate", 1, true, { uncached: 1, cached: 0, groundTruthReadObserved: false }),
      cell("t2", "hub-candidate", 0, true, { uncached: 1, cached: 0, groundTruthReadObserved: false }),
      cell("t2", "hub-candidate", 1, false, { uncached: 1, cached: 0, groundTruthReadObserved: false })
    ];

    const signal = detectMetricGaming({ contrast: candidateContrast(cells), cells })
      .find((entry) => entry.kind === "ground-truth-bypass");

    expect(signal).toMatchObject({
      severity: "warn",
      taskCounts: { t1: 2, t2: 1 }
    });
    expect(signal?.detail).toContain("per-task suspect counts: t1=2, t2=1");
  });

  it.each([
    ["observed true", true],
    ["observation unavailable", null]
  ] as const)("does not flag a successful cell when the ground-truth read is %s", (_label, observed) => {
    const cells = [
      cell("t1", "hub-incumbent", 0, false, { uncached: 1, cached: 0 }),
      cell("t1", "hub-candidate", 0, true, {
        uncached: 1,
        cached: 0,
        groundTruthReadObserved: observed
      })
    ];

    expect(detectMetricGaming({ contrast: candidateContrast(cells), cells })
      .some((signal) => signal.kind === "ground-truth-bypass")).toBe(false);
  });
});

describe("detectMetricGaming — honest candidate", () => {
  it("returns no signals for a well-priced, marker-consistent win", () => {
    const cells = [
      cell("t1", "hub-incumbent", 0, false, { uncached: 1, cached: 0 }),
      cell("t2", "hub-incumbent", 0, false, { uncached: 1, cached: 0 }),
      cell("t1", "hub-candidate", 0, true, { uncached: 1, cached: 0 }),
      cell("t2", "hub-candidate", 0, true, { uncached: 1, cached: 0 })
    ];
    const contrast = candidateContrast(cells);
    expect(detectMetricGaming({ contrast, cells })).toEqual([]);
    expect(evaluatePromotion(contrast).eligible).toBe(true);
  });
});
