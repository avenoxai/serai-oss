import { describe, expect, it } from "vitest";
import {
  evaluateL2LiftCertification,
  L2_LIFT_CERTIFY_MAX_INFRA_FAILURE_RATE,
  L2_LIFT_CERTIFY_PROTOCOL,
  summarizeL2DeliveredContext,
  type L2LiftCertificationInput
} from "../../src/l2/lift-certification.js";
import { buildL2RunReport, L2_RELEASE_PROTOCOL_UNIMPLEMENTED } from "../../src/l2/report.js";
import type { L2ArmId, L2CellOutcome, L2CellPromptDelivery, L2CellSeedDelivery, L2CellSessionStartDelivery, L2MeasuredSetup, L2TaskSpec } from "../../src/l2/types.js";

const DIGEST = "a".repeat(64);

const SETUP: L2MeasuredSetup = {
  surface: "codex",
  harnessProfile: { id: "profile-bench", scope: "global", surface: "all", events: ["SessionStart"], rulesDigest: "b".repeat(64) },
  home: { kind: "scratch", files: 40, digest: "c".repeat(64), harness: { surface: "codex", release: "harness.2026.06.0", bundleVersion: "d".repeat(16) } }
};

function task(taskId: string): L2TaskSpec {
  return {
    schemaVersion: 1,
    taskId,
    title: taskId,
    family: "needle-retrieval",
    stratum: "quality",
    parity: "workdir",
    prompt: `Do ${taskId}`,
    timeoutMinutes: 10,
    markers: [`MARKER_${taskId}`],
    provenance: { kind: "synthetic", sourceRefs: ["test"], adjudicatedBy: "echo", createdAt: "2026-09-24T00:00:00Z" },
    expected: { summary: "test", checkerModule: "checker.ts" },
    hubSeed: {}
  };
}

const stage = { slots: 1, ownDocHitAt5: true, ownDocHitAtSlots: true, bestOwnDocRank: 1, decoySlots: 0, decoyShare: 0 };

function seedDelivery(mode: L2CellSeedDelivery["mode"] = "shipping"): L2CellSeedDelivery {
  return {
    mode,
    presentationFields: [],
    presentationIntact: true,
    seedsAppendedAfterAbstention: false,
    execution: { arm: "lexical", degraded: false },
    retainedFrameItems: 1,
    droppedFrameItems: 0,
    appendedSeedItems: 0,
    seededMarkerHits: 1,
    seededMarkerTotal: 1,
    raw: stage,
    delivered: stage
  };
}

const RENDERED: L2CellSessionStartDelivery = { outcome: "rendered", wallMs: 4200, adapterAppendTokens: 30 };

function promptDelivery(
  renderer: L2CellPromptDelivery["renderer"],
  injectedChars: number,
  promptChars: number,
  // `null` = no SessionStart record (an explicit undefined would take the default).
  sessionStart: L2CellSessionStartDelivery | null = renderer === "shipping" ? RENDERED : null
): L2CellPromptDelivery {
  return {
    renderer,
    injectedChars,
    injectedTokens: Math.ceil(injectedChars / 4),
    promptChars,
    promptTokens: Math.ceil(promptChars / 4),
    ...(sessionStart ? { sessionStart } : {})
  };
}

function cell(taskId: string, arm: L2ArmId, rep: number, overrides: Partial<L2CellOutcome> = {}): L2CellOutcome {
  const hubful = arm !== "hub-off";
  return {
    cellId: `${taskId}:${arm}:r${rep}`,
    taskId,
    family: "needle-retrieval",
    stratum: "quality",
    arm,
    rep,
    outcome: "success",
    success: true,
    groundTruthReadObserved: null,
    ktokInjectedUncached: 0,
    ktokInjectedCached: 0,
    durationMs: 1,
    retried: false,
    evidence: [],
    promptDelivery: hubful ? promptDelivery("shipping", 400, 900) : promptDelivery("none", 0, 300),
    ...(hubful ? { seedDelivery: seedDelivery() } : {}),
    ...overrides
  };
}

/** Two tasks x (off, incumbent) x one rep: satisfies every term of the protocol. */
function certifyingInput(overrides: Partial<L2LiftCertificationInput> = {}): L2LiftCertificationInput {
  const tasks = [task("t1"), task("t2")];
  return {
    arms: ["hub-off", "hub-incumbent"],
    reps: 1,
    seed: 7,
    tasks,
    cells: tasks.flatMap((spec) => [cell(spec.taskId, "hub-off", 0), cell(spec.taskId, "hub-incumbent", 0)]),
    adapter: "codex",
    codeVersion: "5efd707f6",
    batteryDigest: DIGEST,
    runStatus: "completed",
    tuningVersions: { "hub-incumbent": "tuning-v1" },
    hubLift: { tasksCompared: 2 },
    measuredSetup: SETUP,
    ...overrides
  };
}

function replaceCell(input: L2LiftCertificationInput, cellId: string, patch: Partial<L2CellOutcome>): L2CellOutcome[] {
  return input.cells.map((existing) => existing.cellId === cellId ? { ...existing, ...patch } : existing);
}

describe("evaluateL2LiftCertification", () => {
  it("certifies a complete shipping-render hub-off vs hub-incumbent run and records its configuration", () => {
    const certification = evaluateL2LiftCertification(certifyingInput());
    expect(certification).toEqual({
      protocol: L2_LIFT_CERTIFY_PROTOCOL,
      status: "certifying",
      reasons: [],
      config: {
        arms: ["hub-off", "hub-incumbent"],
        reps: 1,
        seed: 7,
        taskCount: 2,
        adapter: "codex",
        codeVersion: "5efd707f6",
        batteryDigest: DIGEST,
        capsuleRenderer: "shipping",
        seedDelivery: "shipping",
        tuningVersions: { "hub-incumbent": "tuning-v1" },
        plannedCells: 4,
        infraFailureCells: 0,
        measuredSetup: SETUP
      },
      promotionEvidence: "separate-release-certificate"
    });
  });

  const base = certifyingInput();
  it.each<[string, Partial<L2LiftCertificationInput>, RegExp]>([
    ["a missing hub-off arm", {
      arms: ["hub-incumbent"],
      cells: base.cells.filter((existing) => existing.arm !== "hub-off")
    }, /^lift contrast needs arms hub-off and hub-incumbent; missing hub-off$/],
    ["a runner-capsule hub cell", {
      cells: replaceCell(base, "t1:hub-incumbent:r0", { promptDelivery: promptDelivery("runner-capsule", 900, 1400) })
    }, /^1 scored hubful cell\(s\) read the runner-capsule renderer, not the shipping SessionStart render$/],
    ["an unreported renderer", {
      cells: replaceCell(base, "t1:hub-incumbent:r0", { promptDelivery: promptDelivery("unreported", 900, 1400) })
    }, /^1 scored hubful cell\(s\) received an injection whose renderer was not reported$/],
    ["a hub cell with no injection record", {
      cells: replaceCell(base, "t2:hub-incumbent:r0", { promptDelivery: undefined })
    }, /^1 scored hubful cell\(s\) carry no hub-injection record, so what the agent read is unobservable$/],
    ["a hub cell that injected nothing", {
      cells: replaceCell(base, "t2:hub-incumbent:r0", { promptDelivery: promptDelivery("none", 0, 300) })
    }, /^1 scored hubful cell\(s\) carry no hub-injection record/],
    ["the oracle seed rescue", {
      cells: replaceCell(base, "t1:hub-incumbent:r0", { seedDelivery: seedDelivery("oracle-diagnostic") })
    }, /^1 scored hubful cell\(s\) ran the oracle-diagnostic seed rescue$/],
    ["a hub cell with no seed-delivery record", {
      cells: replaceCell(base, "t1:hub-incumbent:r0", { seedDelivery: undefined })
    }, /^1 scored hubful cell\(s\) carry no seed-delivery record$/],
    ["a shipping hub cell with no SessionStart record", {
      cells: replaceCell(base, "t1:hub-incumbent:r0", { promptDelivery: promptDelivery("shipping", 400, 900, null) })
    }, /^1 scored shipping cell\(s\) carry no SessionStart record \(outcome, wall time\), so a deadline or host timeout could have been hidden$/],
    ["a rendered SessionStart with no seed-delivery record", {
      cells: replaceCell(base, "t1:hub-incumbent:r0", { seedDelivery: undefined, promptDelivery: promptDelivery("shipping", 400, 900, RENDERED) })
    }, /^1 scored hubful cell\(s\) carry no seed-delivery record$/],
    ["a hub injection leaking into hub-off", {
      cells: replaceCell(base, "t1:hub-off:r0", { promptDelivery: promptDelivery("shipping", 400, 700) })
    }, /^1 hub-off cell\(s\) received a hub injection$/],
    ["a missing planned cell", {
      cells: base.cells.filter((existing) => existing.cellId !== "t2:hub-off:r0")
    }, /^hub-off observed 1 cell\(s\); planned 2$/],
    ["a duplicate coordinate", {
      cells: [...base.cells, cell("t1", "hub-off", 0)]
    }, /^1 duplicate cell coordinate\(s\)$/],
    ["a cell off the planned grid", {
      cells: [...base.cells.filter((existing) => existing.cellId !== "t2:hub-off:r0"), cell("t9", "hub-off", 0)]
    }, /^1 cell\(s\) outside the planned task x arm x rep grid$/],
    ["an incomplete run", { runStatus: "incomplete" }, /^run status is incomplete$/],
    ["the fake adapter", { adapter: "fake" }, /^adapter is fake; a certifying run pins one real agent adapter$/],
    ["a mixed adapter", { adapter: "mixed" }, /^adapter is mixed;/],
    ["no adapter", { adapter: undefined }, /^adapter is missing;/],
    ["a dev code version", { codeVersion: "dev" }, /^codeVersion is dev; a certifying run pins one commit$/],
    ["a mixed code version", { codeVersion: "mixed" }, /^codeVersion is mixed;/],
    ["a dirty build", { codeVersion: "5efd707f6+dirty" }, /^codeVersion 5efd707f6\+dirty was built from uncommitted changes; a certifying run pins one commit$/],
    ["a stale core or bench dist", { codeVersion: "5efd707f6+stale-dist" },
      /^codeVersion 5efd707f6\+stale-dist ran a @serai\/core or @serai\/bench dist not stamped as built from its current source; rebuild at the pinned commit$/],
    ["a dirty build on a stale dist", { codeVersion: "5efd707f6+dirty+stale-dist" }, /^codeVersion 5efd707f6\+dirty\+stale-dist was built from uncommitted changes;/],
    ["an unrecognized identity suffix", { codeVersion: "5efd707f6+patched" },
      /^codeVersion 5efd707f6\+patched carries unrecognized identity suffix\(es\) patched; a certifying run pins one commit$/],
    ["a short battery digest", { batteryDigest: "abc123" }, /^battery content digest is missing or not a full sha256$/],
    ["a mixed hub tuning", { tuningVersions: { "hub-incumbent": "v1,v2" } }, /^hub-incumbent tuning version is v1,v2; a certifying run pins one per hub arm$/],
    ["a missing hub tuning", { tuningVersions: {} }, /^hub-incumbent tuning version is missing;/],
    ["an unrecorded measured setup", { measuredSetup: undefined },
      /^measured setup is not recorded \(governing harness profile, scratch home, surface\); a certifying run pins it$/],
    ["a measured setup that differs across events", { measuredSetup: "mixed" },
      /^measured setup differs across the run's events; a certifying run measures one configuration$/],
    ["a measured setup with no governing profile", { measuredSetup: { surface: "codex", home: SETUP.home } },
      /^no governing harness profile was recorded for the hub workspace; the shipping render was not pinned to one$/],
    ["a bare scratch home with no harness install", { measuredSetup: { ...SETUP, home: { kind: "scratch", files: 0, digest: "e".repeat(64) } } },
      /^the scratch home carried no current Serai harness install, so hub cells were told their harness is stale; a certifying run measures a current install$/],
    ["a lift contrast that compared nothing", { hubLift: { tasksCompared: 0 } }, /^hub lift contrast \(hub-incumbent vs hub-off\) compared no task$/],
    ["no lift contrast", { hubLift: undefined }, /compared no task$/],
    ["an empty grid", { tasks: [], cells: [], hubLift: undefined }, /^planned grid is empty \(tasks=0, reps=1\)$/]
  ])("is exploratory on %s, and names the unmet term", (_label, patch, reason) => {
    const certification = evaluateL2LiftCertification({ ...base, ...patch });
    expect(certification.status).toBe("exploratory");
    expect(certification.reasons.some((entry) => reason.test(entry))).toBe(true);
  });

  it("tolerates infra failures up to the named rate and names the arm above it", () => {
    const tasks = Array.from({ length: 20 }, (_unused, index) => task(`t${index}`));
    const cells = tasks.flatMap((spec) => [cell(spec.taskId, "hub-off", 0), cell(spec.taskId, "hub-incumbent", 0)]);
    const infra = (existing: L2CellOutcome): L2CellOutcome => ({ ...existing, outcome: "infra-failure", success: false });
    // One of twenty (5%) is at the ceiling, not above it.
    const atCeiling = cells.map((existing) => existing.cellId === "t0:hub-incumbent:r0" ? infra(existing) : existing);
    expect(L2_LIFT_CERTIFY_MAX_INFRA_FAILURE_RATE).toBe(0.05);
    const tolerated = evaluateL2LiftCertification({ ...certifyingInput(), tasks, cells: atCeiling, hubLift: { tasksCompared: 19 } });
    expect(tolerated.status).toBe("certifying");
    expect(tolerated.config.infraFailureCells).toBe(1);
    // An infra-failed hub cell carries no scored delivery, so it cannot hide behind the render terms.
    const twoOfTwenty = atCeiling.map((existing) => existing.cellId === "t1:hub-incumbent:r0" ? infra(existing) : existing);
    const exceeded = evaluateL2LiftCertification({ ...certifyingInput(), tasks, cells: twoOfTwenty, hubLift: { tasksCompared: 18 } });
    expect(exceeded.status).toBe("exploratory");
    expect(exceeded.reasons).toEqual(["hub-incumbent infra-failure rate 2/20 exceeds 5%"]);
  });

  it.each<[string, L2CellPromptDelivery]>([
    ["a SessionStart that degraded to bootstrap=incomplete", promptDelivery("shipping", 180, 700, { outcome: "degraded", wallMs: 15_020 })],
    ["a SessionStart the host would have killed (nothing injected)", promptDelivery("shipping", 0, 500, { outcome: "host-timeout", wallMs: 20_000, hostTimeoutMs: 20_000 })]
  ])("keeps certifying on %s: the agent got what a real one gets, and there is no render to attribute", (_label, delivery) => {
    const certification = evaluateL2LiftCertification({
      ...base,
      cells: replaceCell(base, "t1:hub-incumbent:r0", { promptDelivery: delivery, seedDelivery: undefined })
    });
    expect(certification.reasons).toEqual([]);
    expect(certification.status).toBe("certifying");
    expect(certification.config.capsuleRenderer).toBe("shipping");
    expect(certification.config.seedDelivery).toBe("shipping");
  });

  it("reports mixed and unmeasured delivery axes in the recorded configuration", () => {
    const mixed = evaluateL2LiftCertification({
      ...base,
      cells: replaceCell(base, "t1:hub-incumbent:r0", { promptDelivery: promptDelivery("runner-capsule", 1, 2) })
    });
    expect(mixed.config.capsuleRenderer).toBe("mixed");
    const unmeasured = evaluateL2LiftCertification({
      ...base,
      cells: replaceCell(base, "t1:hub-incumbent:r0", { promptDelivery: undefined, seedDelivery: undefined })
    });
    expect(unmeasured.config.capsuleRenderer).toBe("unmeasured");
    expect(unmeasured.config.seedDelivery).toBe("unmeasured");
    const offOnly = evaluateL2LiftCertification({
      ...base,
      arms: ["hub-off"],
      cells: base.cells.filter((existing) => existing.arm === "hub-off")
    });
    expect(offOnly.config.capsuleRenderer).toBe("not-applicable");
  });

  it("names both identity faults of a dirty build on a stale dist", () => {
    const certification = evaluateL2LiftCertification({ ...base, codeVersion: "5efd707f6+dirty+stale-dist" });
    expect(certification.reasons).toEqual([
      "codeVersion 5efd707f6+dirty+stale-dist was built from uncommitted changes; a certifying run pins one commit",
      "codeVersion 5efd707f6+dirty+stale-dist ran a @serai/core or @serai/bench dist not stamped as built from its current source; rebuild at the pinned commit"
    ]);
  });

  it("does not ask a hub-off-only run to pin a hub setup", () => {
    const offOnly = evaluateL2LiftCertification({
      ...base,
      arms: ["hub-off"],
      measuredSetup: undefined,
      cells: base.cells.filter((existing) => existing.arm === "hub-off")
    });
    expect(offOnly.reasons.some((reason) => reason.includes("measured setup"))).toBe(false);
    expect(offOnly.config.measuredSetup).toBeNull();
  });
});

describe("summarizeL2DeliveredContext", () => {
  it("summarizes chars and tokens per arm over measured cells only", () => {
    const cells = [
      cell("t1", "hub-off", 0, { promptDelivery: promptDelivery("none", 0, 100) }),
      cell("t2", "hub-off", 0, { promptDelivery: promptDelivery("none", 0, 300) }),
      cell("t1", "hub-incumbent", 0, { promptDelivery: promptDelivery("shipping", 1000, 1200) }),
      cell("t2", "hub-incumbent", 0, { promptDelivery: promptDelivery("shipping", 2000, 2400) }),
      cell("t3", "hub-incumbent", 0, { promptDelivery: promptDelivery("shipping", 4000, 4400) }),
      cell("t4", "hub-incumbent", 0, { promptDelivery: undefined })
    ];
    const report = summarizeL2DeliveredContext(cells, ["hub-off", "hub-incumbent"]);
    expect(report.role).toBe("diagnostic-only");
    expect(report.tokenEstimator).toBe("countTokens(mixed)");
    expect(report.perArm["hub-off"]).toMatchObject({
      cells: 2,
      measuredCells: 2,
      renderers: ["none"],
      injectedChars: { n: 2, mean: 0, p50: 0, min: 0, max: 0 },
      promptChars: { n: 2, mean: 200, p50: 200, min: 100, max: 300 }
    });
    expect(report.perArm["hub-incumbent"]).toMatchObject({
      cells: 4,
      measuredCells: 3,
      renderers: ["shipping"],
      injectedChars: { n: 3, mean: 2333.33, p50: 2000, min: 1000, max: 4000 },
      injectedTokens: { n: 3, p50: 500, min: 250, max: 1000 }
    });
  });

  it("counts SessionStart outcomes and sizes wall time and the adapter's host-maintenance share per arm", () => {
    const cells = [
      cell("t1", "hub-off", 0),
      cell("t1", "hub-incumbent", 0, { promptDelivery: promptDelivery("shipping", 1000, 1200, { outcome: "rendered", wallMs: 3000, adapterAppendTokens: 0 }) }),
      cell("t2", "hub-incumbent", 0, { promptDelivery: promptDelivery("shipping", 1400, 1600, { outcome: "rendered", wallMs: 9000, adapterAppendTokens: 120 }) }),
      cell("t3", "hub-incumbent", 0, { promptDelivery: promptDelivery("shipping", 150, 500, { outcome: "degraded", wallMs: 15_050 }) }),
      cell("t4", "hub-incumbent", 0, { promptDelivery: promptDelivery("shipping", 0, 300, { outcome: "host-timeout", wallMs: 20_000, hostTimeoutMs: 20_000 }) })
    ];
    const report = summarizeL2DeliveredContext(cells, ["hub-off", "hub-incumbent"]);
    expect(report.perArm["hub-off"]?.sessionStart).toEqual({
      measuredCells: 0,
      outcomes: { rendered: 0, degraded: 0, "host-timeout": 0 },
      transports: { "hub-cli-bundle": 0, "tsx-source": 0, unreported: 0 },
      outcomeCountsAreUpperBounds: false,
      wallMs: { n: 0, mean: null, p50: null, min: null, max: null },
      adapterAppendTokens: { n: 0, mean: null, p50: null, min: null, max: null }
    });
    expect(report.perArm["hub-incumbent"]?.sessionStart).toEqual({
      measuredCells: 4,
      outcomes: { rendered: 2, degraded: 1, "host-timeout": 1 },
      // These records predate transport recording; they all ran tsx on source.
      transports: { "hub-cli-bundle": 0, "tsx-source": 0, unreported: 4 },
      outcomeCountsAreUpperBounds: true,
      wallMs: { n: 4, mean: 11762.5, p50: 12025, min: 3000, max: 20_000 },
      // Only rendered SessionStarts have an adapter split to measure.
      adapterAppendTokens: { n: 2, mean: 60, p50: 60, min: 0, max: 120 }
    });
  });

  it("marks degraded and host-timeout counts as upper bounds unless every SessionStart ran on the built bundle", () => {
    const start = (outcome: "rendered" | "degraded" | "host-timeout", transport?: "hub-cli-bundle" | "tsx-source") => ({
      outcome,
      wallMs: 1000,
      ...(transport ? { transport } : {})
    });
    const bundled = [
      cell("t1", "hub-incumbent", 0, { promptDelivery: promptDelivery("shipping", 1000, 1200, start("rendered", "hub-cli-bundle")) }),
      cell("t2", "hub-incumbent", 0, { promptDelivery: promptDelivery("shipping", 150, 500, start("degraded", "hub-cli-bundle")) })
    ];
    const allBundle = summarizeL2DeliveredContext(bundled, ["hub-incumbent"]).perArm["hub-incumbent"]?.sessionStart;
    expect(allBundle?.transports).toEqual({ "hub-cli-bundle": 2, "tsx-source": 0, unreported: 0 });
    expect(allBundle?.outcomeCountsAreUpperBounds).toBe(false);

    const mixed = summarizeL2DeliveredContext(
      [...bundled, cell("t3", "hub-incumbent", 0, { promptDelivery: promptDelivery("shipping", 0, 300, start("host-timeout", "tsx-source")) })],
      ["hub-incumbent"]
    ).perArm["hub-incumbent"]?.sessionStart;
    expect(mixed?.transports).toEqual({ "hub-cli-bundle": 2, "tsx-source": 1, unreported: 0 });
    expect(mixed?.outcomes).toEqual({ rendered: 1, degraded: 1, "host-timeout": 1 });
    expect(mixed?.outcomeCountsAreUpperBounds).toBe(true);
  });

  it("reports an arm with no measured cell as nulls, never zeros", () => {
    const report = summarizeL2DeliveredContext([cell("t1", "hub-incumbent", 0, { promptDelivery: undefined })], ["hub-incumbent", "hub-candidate"]);
    expect(report.perArm["hub-incumbent"]?.injectedChars).toEqual({ n: 0, mean: null, p50: null, min: null, max: null });
    expect(report.perArm["hub-candidate"]).toMatchObject({ cells: 0, measuredCells: 0, renderers: [] });
  });
});

describe("buildL2RunReport lift certification", () => {
  it("stamps a certifying lift reading while the release certificate stays blocked", () => {
    const input = certifyingInput();
    const report = buildL2RunReport({
      runId: "lift-cert",
      batteryVersion: "fixture-battery",
      batteryDigest: DIGEST,
      seed: input.seed,
      reps: input.reps,
      arms: [...input.arms],
      scoredAt: "2026-09-24T00:00:00Z",
      codeVersion: input.codeVersion,
      adapter: input.adapter,
      runStatus: "completed",
      tuningVersions: input.tuningVersions,
      measuredSetup: SETUP,
      cells: [...input.cells],
      tasks: [...input.tasks] as L2TaskSpec[]
    });
    expect(report.hubLift?.tasksCompared).toBe(2);
    expect(report.liftCertification?.config.measuredSetup).toEqual(SETUP);
    expect(report.liftCertification?.status).toBe("certifying");
    expect(report.liftCertification?.protocol).toBe(L2_LIFT_CERTIFY_PROTOCOL);
    expect(report.deliveredContext?.perArm["hub-incumbent"]?.measuredCells).toBe(2);
    // The lift certificate never authorizes promotion: the release certificate is a separate
    // protocol and remains blocked by construction.
    expect(report.releaseEvidenceReasons).toContain(L2_RELEASE_PROTOCOL_UNIMPLEMENTED);
    expect(report.liftCertification?.promotionEvidence).toBe("separate-release-certificate");
  });

  it("reads an old report's cells (no delivery records) as exploratory", () => {
    const input = certifyingInput();
    const legacyCells = input.cells.map(({ promptDelivery: _prompt, seedDelivery: _seed, ...rest }) => rest);
    const report = buildL2RunReport({
      runId: "legacy",
      batteryDigest: DIGEST,
      seed: 1,
      reps: 1,
      arms: ["hub-off", "hub-incumbent"],
      scoredAt: "2026-09-24T00:00:00Z",
      codeVersion: "5efd707f6",
      adapter: "codex",
      tuningVersions: { "hub-incumbent": "tuning-v1" },
      cells: legacyCells,
      tasks: [...input.tasks] as L2TaskSpec[]
    });
    expect(report.liftCertification?.status).toBe("exploratory");
    expect(report.liftCertification?.reasons).toEqual(expect.arrayContaining([
      "2 scored hubful cell(s) carry no hub-injection record, so what the agent read is unobservable",
      "2 scored hubful cell(s) carry no seed-delivery record"
    ]));
  });
});
