import { describe, expect, it } from "vitest";
import { buildL2CoverageManifest } from "../src/l2/coverage.js";
import { computeL2Generalization } from "../src/l2/generalization.js";
import { computeL2ArmContrast } from "../src/l2/stats.js";
import type { L2ArmId, L2CellOutcome, L2CoverageManifest, L2TaskSpec } from "../src/l2/types.js";

const arms: [L2ArmId, L2ArmId] = ["hub-incumbent", "hub-off"];

function task(taskId: string, overrides: Partial<L2TaskSpec> = {}): L2TaskSpec {
  return {
    schemaVersion: 1,
    taskId,
    title: taskId,
    family: "fact-recall",
    stratum: "quality",
    parity: "workdir",
    surface: ["codex"],
    seraiDomain: ["context"],
    prompt: "Produce the fixture output.",
    timeoutMinutes: 1,
    markers: ["fixture-marker"],
    expected: { summary: "Fixture passes.", checkerModule: "checker.ts" },
    hubSeed: { facts: [{ slug: "fixture", statement: "fixture-marker" }] },
    provenance: {
      kind: "synthetic",
      sourceRefs: ["test:l2-generalization"],
      adjudicatedBy: "fixture",
      createdAt: "2026-10-09T00:00:00.000Z"
    },
    ...overrides
  };
}

function cell(spec: L2TaskSpec, arm: L2ArmId, success: boolean, rep = 0): L2CellOutcome {
  return {
    cellId: `${spec.taskId}:${arm}:r${rep}`,
    taskId: spec.taskId,
    family: spec.family,
    stratum: spec.stratum,
    arm,
    rep,
    outcome: success ? "success" : "failure",
    success,
    durationMs: 1,
    retried: false,
    groundTruthReadObserved: null,
    ktokInjectedUncached: arm === "hub-off" ? 0 : 1,
    ktokInjectedCached: 0,
    evidence: []
  };
}

function coverage(tasks: L2TaskSpec[]): L2CoverageManifest {
  return buildL2CoverageManifest({ batteryVersion: "fixture-generalization", tasks });
}

function cellsFor(tasks: L2TaskSpec[], direction: 1 | 0 | -1): L2CellOutcome[] {
  return tasks.flatMap((spec) => [cell(spec, arms[0], direction >= 0), cell(spec, arms[1], direction <= 0)]);
}

function analyze(tasks: L2TaskSpec[], cells: L2CellOutcome[], resamples = 200) {
  return computeL2Generalization({ cells, coverage: coverage(tasks), arms, seed: 7, resamples });
}

describe("L2 generalization sidecar", () => {
  it("preserves the frozen task-macro estimator, uncertainty and original contrast", () => {
    const tasks = [task("positive"), task("negative", { family: "procedure" })];
    const cells = [
      ...Array.from({ length: 20 }, (_, rep) => cell(tasks[0]!, arms[0], true, rep)),
      cell(tasks[0]!, arms[1], false),
      cell(tasks[1]!, arms[0], false),
      cell(tasks[1]!, arms[1], true)
    ];
    const beforeCells = structuredClone(cells);
    const beforeTasks = structuredClone(tasks);
    const frozen = computeL2ArmContrast(cells, arms, { seed: 7, resamples: 100 });
    const report = analyze(tasks, cells, 100);

    expect(report.pooled.estimate).toMatchObject({
      deltaSuccessPp: 0,
      deltaSuccessPpCi90: frozen.deltaSuccessPpCi90,
      signFlipP: frozen.signFlipP,
      signFlipExact: frozen.signFlipExact
    });
    expect(report.pooled.tasksCompared).toBe(2);
    expect(report.pooled.observedCellsByArm).toEqual({ "hub-incumbent": 21, "hub-off": 2 });
    expect(cells).toEqual(beforeCells);
    expect(tasks).toEqual(beforeTasks);
    expect(computeL2ArmContrast(cells, arms, { seed: 7, resamples: 100 })).toEqual(frozen);
    expect(report).toMatchObject({
      role: "diagnostic-only",
      estimator: "paired-task-macro",
      populationScope: "observed-paired-tasks-only",
      realWorldGeneralization: "not-established"
    });
    expect(report).not.toHaveProperty("u");
    expect(report).not.toHaveProperty("promotion");
  });

  it("exposes workdir harm and source provenance despite positive pooled lift", () => {
    const hubOnly = Array.from({ length: 20 }, (_, index) => task(`hub-${index}`, { parity: "hub-only", stratum: "presence" }));
    const workdir = Array.from({ length: 10 }, (_, index) => task(`workdir-${index}`, {
      family: "procedure",
      provenance: { ...task("template").provenance, kind: "real-trace" }
    }));
    const report = analyze([...hubOnly, ...workdir], [...cellsFor(hubOnly, 1), ...cellsFor(workdir, -1)]);

    expect(report.pooled.estimate?.deltaSuccessPp).toBeCloseTo(100 / 3);
    expect(report.strata.parity.find((group) => group.value === "hub-only")).toMatchObject({
      evidence: "helps", tasksCompared: 20, estimate: { deltaSuccessPp: 100 }
    });
    expect(report.strata.parity.find((group) => group.value === "workdir")).toMatchObject({
      evidence: "harms", tasksCompared: 10, estimate: { deltaSuccessPp: -100 }
    });
    expect(report.parityProvenance.find((group) => group.value === "workdir / real-trace")).toMatchObject({
      evidence: "harms", tasksCompared: 10, estimate: { deltaSuccessPp: -100 }
    });
    expect(report.strata.provenance.find((group) => group.value === "synthetic")?.comparedTaskIds).toEqual(
      hubOnly.map((spec) => spec.taskId).sort()
    );
    expect(report.pooled.reasons).toContain("This view mixes task provenance; its pooled estimate is not a real-work generalization claim.");
    expect(report.warnings).toContain("Positive pooled lift does not establish benefit on tasks with workdir information parity.");
    expect(report.leaveFamilyOut.find((group) => group.value === "fact-recall")).toMatchObject({
      tasksCompared: 10, estimate: { deltaSuccessPp: -100 }, evidence: "harms"
    });
    expect(report.limitations.some((note) => note.includes("not held-out validation"))).toBe(true);
  });

  it("keeps absent categories and sparse source-derived strata unresolved", () => {
    const synthetic = Array.from({ length: 12 }, (_, index) => task(`synthetic-${index}`, { parity: "hub-only" }));
    const real = task("one-real", { family: "procedure", provenance: { ...task("template").provenance, kind: "real-trace" } });
    const cells = [...cellsFor(synthetic, 1), ...Array.from({ length: 100 }, (_, rep) => [
      cell(real, arms[0], true, rep), cell(real, arms[1], false, rep)
    ]).flat()];
    const report = analyze([...synthetic, real], cells);
    const realGroup = report.strata.provenance.find((group) => group.value === "real-trace")!;

    expect(report.pooled.evidence).toBe("helps");
    expect(realGroup).toMatchObject({
      taskCount: 1,
      tasksCompared: 1,
      nonzeroTasks: 1,
      evidence: "insufficient",
      estimate: { deltaSuccessPp: 100, deltaSuccessPpCi90: [100, 100], signFlipP: 1, minimumTwoSidedP: 1, bootstrapDegenerate: true }
    });
    expect(realGroup.reasons.some((reason) => reason.includes("does not prove population certainty"))).toBe(true);
    expect(report.strata.provenance.find((group) => group.value === "friction")).toMatchObject({
      taskCount: 0, tasksCompared: 0, estimate: null, evidence: "no-evidence"
    });
    expect(report.strata.family.find((group) => group.value === "abstention")?.evidence).toBe("no-evidence");
    expect(report.strata.surface.find((group) => group.value === "hermes")?.evidence).toBe("no-evidence");
    expect(report.strata.domain.find((group) => group.value === "approvals")?.evidence).toBe("no-evidence");
  });

  it("does not turn a raw significant sparse subgroup into a discovery after many views", () => {
    const strong = Array.from({ length: 8 }, (_, index) => task(`strong-${index}`, { family: "procedure" }));
    const marginal = Array.from({ length: 5 }, (_, index) => task(`marginal-${index}`, {
      provenance: { ...task("template").provenance, kind: "friction" }
    }));
    const flat = Array.from({ length: 10 }, (_, index) => task(`flat-${index}`, {
      family: "convention",
      provenance: { ...task("template").provenance, kind: "real-trace" }
    }));
    const report = analyze([...strong, ...marginal, ...flat], [...cellsFor(strong, 1), ...cellsFor(marginal, 1), ...cellsFor(flat, 0)]);
    const subgroup = report.strata.provenance.find((group) => group.value === "friction")!;

    expect(subgroup.estimate).toMatchObject({ signFlipP: 0.0625, holmAdjustedP: 0.1875, deltaSuccessPpCi90: [100, 100] });
    expect(subgroup.evidence).toBe("inconclusive");
    expect(report.inference.hypothesesTested).toBe(7);
    expect(report.strata.provenance.find((group) => group.value === "real-trace")?.evidence).toBe("inconclusive");
    expect(report.inference.interval).toBe("pointwise-task-cluster-percentile-90");
  });

  it("uses one hypothesis for identical metadata subsets and deduplicates multi-label membership", () => {
    const tasks = Array.from({ length: 8 }, (_, index) => task(`multi-${index}`, {
      surface: ["codex", "mcp", "codex"],
      seraiDomain: ["context", "retrieval", "context"]
    }));
    const report = analyze(tasks, cellsFor(tasks, 1));

    expect(report.inference.hypothesesTested).toBe(1);
    for (const value of ["codex", "mcp"]) {
      expect(report.strata.surface.find((group) => group.value === value)).toMatchObject({ taskCount: 8, tasksCompared: 8 });
      expect(report.strata.surface.find((group) => group.value === value)?.reasons).toContain(
        "Surface is declared task metadata, not proof that cells ran through this client."
      );
    }
    expect(report.strata.domain.find((group) => group.value === "retrieval")?.tasksCompared).toBe(8);
    expect(report.limitations.some((note) => note.includes("rows must not be summed"))).toBe(true);
    expect(report.warnings).toContain("No paired real-trace tasks; synthetic and friction fixtures cannot fill this evidence gap.");
  });

  it("retains untestable declared hypotheses and distinguishes subsets with identical surviving tasks", () => {
    const observed = Array.from({ length: 5 }, (_, index) => task(`observed-${index}`));
    const missing = Array.from({ length: 5 }, (_, index) => task(`missing-${index}`, {
      family: "procedure",
      provenance: { ...task("template").provenance, kind: "real-trace" }
    }));
    const report = analyze([...observed, ...missing], cellsFor(observed, 1));
    const observedGroup = report.strata.family.find((group) => group.value === "fact-recall")!;
    const missingGroup = report.strata.family.find((group) => group.value === "procedure")!;

    expect(report.inference).toMatchObject({ hypothesesPlanned: 3, hypothesesTested: 2, untestableHypotheses: "retained-at-p-one" });
    expect(report.pooled.comparedTaskIds).toEqual(observedGroup.comparedTaskIds);
    expect(report.pooled.taskIds).not.toEqual(observedGroup.taskIds);
    expect(missingGroup).toMatchObject({ taskCount: 5, tasksCompared: 0, estimate: null, evidence: "no-evidence" });
    expect(observedGroup.estimate).toMatchObject({ signFlipP: 0.0625, holmAdjustedP: 0.1875 });
    expect(report.pooled.estimate?.holmAdjustedP).toBe(0.1875);
    const allMissing = analyze([...observed, ...missing], []);
    expect(allMissing.inference).toMatchObject({ hypothesesPlanned: 3, hypothesesTested: 0 });
  });

  it("withholds directional labels when bootstrap tails have inadequate computational resolution", () => {
    const tasks = Array.from({ length: 8 }, (_, index) => task(`win-${index}`));
    const cells = cellsFor(tasks, 1);
    for (const resamples of [1, 199]) {
      const report = analyze(tasks, cells, resamples);
      expect(report.pooled).toMatchObject({ evidence: "insufficient", estimate: { deltaSuccessPp: 100, deltaSuccessPpCi90: [100, 100] } });
      expect(report.pooled.reasons.some((reason) => reason.includes("bootstrap resamples"))).toBe(true);
    }
    expect(analyze(tasks, cells, 200).pooled.evidence).toBe("helps");
  });

  it("retains entirely missing and infra-starved tasks in declared denominators", () => {
    const tasks = [task("paired"), task("infra"), task("absent")];
    const cells = [
      ...cellsFor([tasks[0]!], 1),
      { ...cell(tasks[1]!, arms[0], false), outcome: "infra-failure" as const },
      cell(tasks[1]!, arms[1], false)
    ];
    const report = analyze(tasks, cells);

    expect(report.pooled).toMatchObject({
      taskCount: 3,
      observedTaskCount: 2,
      tasksCompared: 1,
      comparedTaskIds: ["paired"],
      unpairedTaskIds: ["absent", "infra"],
      evidence: "insufficient",
      estimate: { deltaSuccessPp: 100 }
    });
    expect(report.pooled.reasons.some((reason) => reason.includes("conditional on surviving pairs"))).toBe(true);
    expect(analyze(tasks, []).pooled).toMatchObject({ taskCount: 3, tasksCompared: 0, estimate: null, evidence: "no-evidence" });
    expect(analyze([], []).inference.hypothesesTested).toBe(0);
  });

  it("does not count many flat tasks as informative directional support for one outlier", () => {
    const positive = [task("one-discordant")];
    const flat = Array.from({ length: 9 }, (_, index) => task(`flat-${index}`));
    const report = analyze([...positive, ...flat], [...cellsFor(positive, 1), ...cellsFor(flat, 0)]);

    expect(report.pooled).toMatchObject({
      tasksCompared: 10,
      nonzeroTasks: 1,
      evidence: "insufficient",
      estimate: { deltaSuccessPp: 10, minimumTwoSidedP: 1 }
    });
  });

  it("preserves unknown and malformed metadata without inferring real provenance or client evidence", () => {
    const spec = task("unknown");
    const manifest = coverage([spec]);
    manifest.tasks[0]!.provenance = undefined as never;
    manifest.tasks[0]!.parity = undefined as never;
    manifest.tasks[0]!.surface = ["codex", "invented-client", "codex"] as never;
    manifest.tasks[0]!.seraiDomain = [];
    const report = computeL2Generalization({ coverage: manifest, cells: cellsFor([spec], 1), arms, seed: 7, resamples: 30 });

    for (const dimension of ["provenance", "parity", "surface", "domain"] as const) {
      expect(report.strata[dimension].find((group) => group.value === "unknown")?.taskCount).toBe(1);
      expect(report.warnings).toContain(`1 tasks have unknown ${dimension} metadata.`);
    }
    expect(report.strata.provenance.find((group) => group.value === "real-trace")?.taskCount).toBe(0);
    expect(report.strata.surface.find((group) => group.value === "codex")?.taskCount).toBe(1);
  });

  it("preserves deterministic intervals under input reordering", () => {
    const tasks = [task("a"), task("b", { family: "procedure" }), task("c", { family: "convention" })];
    const cells = [...cellsFor([tasks[0]!], 1), ...cellsFor([tasks[1]!], -1), ...cellsFor([tasks[2]!], 0)];
    expect(analyze(tasks, cells)).toEqual(analyze([...tasks].reverse(), [...cells].reverse()));
  });

  it("retains raw Monte Carlo p while preventing zero p from entering Holm adjustment", () => {
    const tasks = Array.from({ length: 24 }, (_, index) => task(`all-win-${index}`));
    const report = analyze(tasks, cellsFor(tasks, 1), 30);

    expect(report.pooled.estimate).toMatchObject({ signFlipP: 0, signFlipExact: false });
    expect(report.pooled.estimate?.multiplicityInputP).toBe(1 / 10001);
    expect(report.pooled.estimate?.holmAdjustedP).toBe(1 / 10001);
    expect(report.inference.monteCarloCorrection).toBe("plus-one-for-multiplicity-only");
  });

  it("rejects duplicate identities and contradictory metadata rather than inventing strata", () => {
    const spec = task("duplicate");
    const manifest = coverage([spec]);
    const cells = cellsFor([spec], 1);
    const input = { cells, coverage: manifest, arms, seed: 7, resamples: 30 };

    expect(() => computeL2Generalization({ ...input, coverage: { ...manifest, tasks: [...manifest.tasks, manifest.tasks[0]!] } })).toThrow("duplicate coverage task");
    expect(() => computeL2Generalization({ ...input, cells: [...cells, { ...cells[0]!, cellId: "different-id-same-coordinate" }] })).toThrow("duplicate cell coordinate");
    expect(() => computeL2Generalization({ ...input, cells: [{ ...cells[0]!, family: "procedure" }, cells[1]!] })).toThrow("metadata disagrees");
    expect(() => computeL2Generalization({ ...input, cells: [{ ...cells[0]!, taskId: "foreign" }, cells[1]!] })).toThrow("unjoined task");
    expect(() => computeL2Generalization({ ...input, cells: [{ ...cells[0]!, success: false }, cells[1]!] })).toThrow("inconsistent outcome");
    expect(() => computeL2Generalization({ ...input, arms: [arms[0], arms[0]] })).toThrow("distinct known arms");
    expect(() => computeL2Generalization({ ...input, resamples: 0 })).toThrow("positive integer");
  });
});
