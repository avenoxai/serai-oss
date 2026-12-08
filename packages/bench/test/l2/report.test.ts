import { describe, expect, it } from "vitest";
import type { L2ArmContrast, L2ArmId, L2CacheAttribution, L2CellOutcome, L2TaskSpec } from "../../src/l2/types.js";
import {
  L2_KNOWN_BATTERY_TASK_IDS,
  L2_LEGACY_RELEASE_BATTERY_DIGESTS,
  L2_LONGITUDINAL_BATTERY_VERSION,
  L2_RELEASE_BATTERY_DIGEST,
  L2_STATS_VERSION
} from "../../src/l2/types.js";
import { L2_BATTERY_MANIFEST_SCHEMA_VERSION } from "../../src/l2/battery.js";
import {
  buildL2RunReport,
  evaluateL2ReleaseEvidence,
  evaluatePromotion,
  isL2ReleaseEvidence,
  L2_POWER_NOTE,
  L2_PRODUCED_EVIDENCE_PROTOCOL,
  L2_RELEASE_PROTOCOL_UNIMPLEMENTED,
  L2_RELEASE_REQUIRED_PROTOCOL
} from "../../src/l2/report.js";

function task(taskId: string, family: L2TaskSpec["family"]): L2TaskSpec {
  return {
    schemaVersion: 1,
    taskId,
    title: taskId,
    family,
    stratum: family === "fact-recall" ? "presence" : "quality",
    parity: family === "fact-recall" ? "hub-only" : "workdir",
    prompt: `Do ${taskId}`,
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
    hubSeed: {}
  };
}

function cell(taskId: string, arm: L2ArmId, rep: number, success: boolean, markerUsed = success): L2CellOutcome {
  return {
    cellId: `${taskId}:${arm}:r${rep}`,
    taskId,
    family: taskId === "task-a" ? "fact-recall" : "needle-retrieval",
    stratum: taskId === "task-a" ? "presence" : "quality",
    arm,
    rep,
    outcome: success ? "success" : "failure",
    success,
    markerUsed,
    groundTruthReadObserved: null,
    ktokInjectedUncached: arm === "hub-off" ? 0 : 0,
    ktokInjectedCached: arm === "hub-off" ? 0 : 0,
    durationMs: 1,
    retried: false,
    evidence: []
  };
}

function contrast(overrides: Partial<L2ArmContrast>): L2ArmContrast {
  return {
    arms: ["hub-candidate", "hub-incumbent"],
    tasksCompared: 2,
    deltaSuccessPp: 1,
    deltaSuccessPpCi90: [1, 1],
    signFlipP: 0.5,
    signFlipExact: true,
    deltaKtokUncached: 0,
    deltaKtokCached: 0,
    tokenEvidence: "complete",
    tokenEvidenceTasks: { compared: 2, withUncachedDelta: 2, withCachedDelta: 2, withBothDeltas: 2 },
    u: 1,
    uCi90: [1, 1],
    excludedCells: [],
    tokenGapCells: [],
    ...overrides
  };
}

/**
 * A cohort that satisfies every frozen release-evidence term EXCEPT the protocol
 * literal: the 14 pinned battery-v1 tasks, all labelled held-out, two of them from
 * real friction provenance, the release battery digest, a stable adapter/code/tuning
 * identity, and a structurally complete task-arm-rep grid.
 */
function releaseCohortTasks(): L2TaskSpec[] {
  return L2_KNOWN_BATTERY_TASK_IDS[L2_LONGITUDINAL_BATTERY_VERSION].map((taskId, index) => ({
    ...task(taskId, "needle-retrieval"),
    scoringRole: "held-out" as const,
    provenance: index < 2
      ? {
          kind: "friction" as const,
          sourceRefs: [`reports/friction-${index}`],
          adjudicatedBy: "echo",
          createdAt: "2026-09-16T00:00:00Z"
        }
      : {
          kind: "synthetic" as const,
          sourceRefs: [`test-${index}`],
          adjudicatedBy: "echo",
          createdAt: "2026-09-16T00:00:00Z"
        }
  }));
}

/**
 * A cohort of `taskCount` tasks where each arm succeeds on exactly the task indexes it
 * is given. Success sets are explicit so the per-arm rates (and therefore every pairwise
 * contrast) are exact rather than incidental.
 */
function armCohort(
  taskCount: number,
  arms: readonly L2ArmId[],
  successTaskIndexes: Partial<Record<L2ArmId, readonly number[]>>
): { tasks: L2TaskSpec[]; cells: L2CellOutcome[] } {
  const tasks = Array.from({ length: taskCount }, (_unused, index) =>
    task(`abs-task-${String(index).padStart(2, "0")}`, "needle-retrieval"));
  const cells = tasks.flatMap((spec, index) =>
    arms.map((arm) => {
      const success = (successTaskIndexes[arm] ?? []).includes(index);
      return cell(spec.taskId, arm, 0, success, success);
    }));
  return { tasks, cells };
}

function range(from: number, toExclusive: number): number[] {
  return Array.from({ length: toExclusive - from }, (_unused, index) => from + index);
}

function buildCleanReleaseCohortReport(): ReturnType<typeof buildL2RunReport> {
  const tasks = releaseCohortTasks();
  const cells = tasks.flatMap((item) => [
    cell(item.taskId, "hub-incumbent", 0, false, false),
    cell(item.taskId, "hub-candidate", 0, true)
  ]);
  return buildL2RunReport({
    runId: "dead-release-certificate",
    batteryVersion: L2_LONGITUDINAL_BATTERY_VERSION,
    batteryDigest: L2_RELEASE_BATTERY_DIGEST,
    seed: 11,
    reps: 1,
    arms: ["hub-incumbent", "hub-candidate"],
    scoredAt: "2026-09-16T00:00:00Z",
    codeVersion: "abc123",
    adapter: "codex",
    tuningVersions: { "hub-incumbent": "inc", "hub-candidate": "cand" },
    cells,
    tasks
  });
}

describe("buildL2RunReport", () => {
  it.each([undefined, "session-start-argv", "session-start+user-prompt"] as const)(
    "records the %s context delivery model in the report header",
    (contextDeliveryModel) => {
      const report = buildL2RunReport({
        runId: "delivery-model", seed: 1, reps: 1, arms: ["hub-off"],
        scoredAt: "2026-10-03T00:00:00Z", tuningVersions: {}, cells: [], tasks: [],
        contextDeliveryModel
      });
      expect(report.contextDeliveryModel).toBe(contextDeliveryModel ?? "session-start-argv");
    }
  );

  it.each([null, {}, { coverage: {} }, { evidenceProfile: {} }])(
    "fails closed on a malformed release profile %#",
    (value) => {
      expect(isL2ReleaseEvidence(value)).toBe(false);
    }
  );

  it("builds contrasts, diagnostics, power note, versions, and promotion", () => {
    const tasks = [task("task-a", "fact-recall"), task("task-b", "needle-retrieval")];
    const cells = [
      cell("task-a", "hub-off", 0, false, false),
      cell("task-a", "hub-incumbent", 0, true),
      cell("task-a", "hub-candidate", 0, true),
      cell("task-b", "hub-off", 0, false, false),
      cell("task-b", "hub-incumbent", 0, false, false),
      cell("task-b", "hub-candidate", 0, true)
    ];

    const report = buildL2RunReport({
      runId: "run-1",
      batteryDigest: "a".repeat(64),
      seed: 11,
      reps: 1,
      arms: ["hub-off", "hub-incumbent", "hub-candidate"],
      scoredAt: "2026-06-12T00:00:00Z",
      codeVersion: "abc123",
      tuningVersions: { "hub-incumbent": "inc", "hub-candidate": "cand" },
      cells,
      tasks
    });

    expect(report.batteryVersion).toBe(L2_LONGITUDINAL_BATTERY_VERSION);
    expect(report.batteryDigest).toBe("a".repeat(64));
    expect(report.statsVersion).toBe(L2_STATS_VERSION);
    expect(report.hubLift?.arms).toEqual(["hub-incumbent", "hub-off"]);
    expect(report.candidateDelta?.arms).toEqual(["hub-candidate", "hub-incumbent"]);
    expect(report.candidateDelta?.tokenEvidence).toBe("complete");
    expect(report.powerNote).toBe(L2_POWER_NOTE);
    expect(report.coverage).toMatchObject({
      schemaVersion: "serai.l2.coverage.v1",
      batteryVersion: L2_LONGITUDINAL_BATTERY_VERSION,
      taskCount: 2,
      groups: {
        bySurface: { unknown: 2 },
        byFailureClass: { unknown: 2 },
        byScoringRole: { unknown: 2 }
      }
    });
    expect(report.evidenceProfile).toEqual({
      protocol: "single-fold",
      heldOutTaskCount: 0,
      dogfoodTaskCount: 0,
      syntheticTaskCount: 2,
      dogfoodRatio: 0,
      cohort: {
        runStatus: "completed",
        expectedArmCells: { "hub-off": 2, "hub-incumbent": 2, "hub-candidate": 2 },
        complete: true,
        reasons: []
      }
    });
    expect(report.releaseEvidenceReasons).toEqual(expect.arrayContaining([
      "held-out labels cover 0/2 tasks",
      L2_RELEASE_PROTOCOL_UNIMPLEMENTED,
      "evidence profile reports 0/2 held-out tasks"
    ]));
    expect(report.failureSummary).toMatchObject({
      failedCellCount: 3,
      failedTaskCount: 2,
      groups: {
        byArm: { "hub-off": 2, "hub-incumbent": 1 },
        byOutcome: { failure: 3 },
        byFailureClass: { unknown: 3 },
        byProvenance: { synthetic: 3 }
      }
    });
    expect(report.promotion?.eligible).toBe(true);
    // floors, U_point, U_lo90, deltaSuccessPp, candidateVsOff (this run has a hub-off arm).
    expect(report.promotion?.reasons).toHaveLength(5);
    expect(report.promotion?.reasons[4]).toMatch(/^pass: candidateVsOff deltaSuccessPp /);
    expect(report.promotionActuator).toMatchObject({
      mode: "bounded-proposal",
      boundedProposerImplemented: true,
      activationRequiresApproval: true,
      status: "not-eligible"
    });
    expect(report.promotionActuator.reason).toMatch(/not stable longitudinal release evidence/);
    expect(report.families).toEqual([
      {
        family: "fact-recall",
        perArmSuccess: { "hub-off": 0, "hub-incumbent": 1, "hub-candidate": 1 },
        perArmMarkerUsed: { "hub-off": 0, "hub-incumbent": 1, "hub-candidate": 1 },
        perArmGroundTruthRead: {}
      },
      {
        family: "needle-retrieval",
        perArmSuccess: { "hub-off": 0, "hub-incumbent": 0, "hub-candidate": 1 },
        perArmMarkerUsed: { "hub-off": 0, "hub-incumbent": 0, "hub-candidate": 1 },
        perArmGroundTruthRead: {}
      }
    ]);
  });

  it("refuses an otherwise stable release cohort until genuine held-out folds exist", () => {
    const tasks = L2_KNOWN_BATTERY_TASK_IDS[L2_LONGITUDINAL_BATTERY_VERSION].map((taskId, index) => ({
      ...task(taskId, "needle-retrieval"),
      scoringRole: "gating" as const,
      provenance: index < 2
        ? {
            kind: "friction" as const,
            sourceRefs: [`reports/friction-${index}`],
            adjudicatedBy: "echo",
            createdAt: "2026-07-14T00:00:00Z"
          }
        : {
            kind: "synthetic" as const,
            sourceRefs: [`test-${index}`],
            adjudicatedBy: "echo",
            createdAt: "2026-07-14T00:00:00Z"
          }
    }));
    const cells = tasks.flatMap((item) => [
      cell(item.taskId, "hub-off", 0, false, false),
      cell(item.taskId, "hub-incumbent", 0, false, false),
      cell(item.taskId, "hub-candidate", 0, true)
    ]);

    const report = buildL2RunReport({
      runId: "release-run",
      batteryVersion: L2_LONGITUDINAL_BATTERY_VERSION,
      batteryDigest: L2_RELEASE_BATTERY_DIGEST,
      seed: 11,
      reps: 1,
      arms: ["hub-off", "hub-incumbent", "hub-candidate"],
      scoredAt: "2026-07-14T00:00:00Z",
      codeVersion: "abc123",
      adapter: "codex",
      tuningVersions: { "hub-incumbent": "inc", "hub-candidate": "cand" },
      cells,
      tasks
    });

    expect(report.promotion?.eligible).toBe(true);
    expect(isL2ReleaseEvidence(report)).toBe(false);
    expect(report.evidenceProfile).toMatchObject({ protocol: "single-fold", heldOutTaskCount: 0 });
    expect(report.releaseEvidenceReasons).toEqual(expect.arrayContaining([
      `held-out labels cover 0/${tasks.length} tasks`,
      L2_RELEASE_PROTOCOL_UNIMPLEMENTED
    ]));
    expect(report.releaseEvidenceReasons).not.toContain("report carries no battery content digest");
    expect(report.promotionActuator).toMatchObject({ status: "not-eligible", activationRequiresApproval: true });

    const forgedProfile = {
      ...report,
      evidenceProfile: {
        ...report.evidenceProfile,
        protocol: "runner-isolated-held-out" as const,
        heldOutTaskCount: report.coverage.taskCount
      }
    };
    expect(isL2ReleaseEvidence(forgedProfile)).toBe(false);
  });

  // W-37-7: the release certificate is dead by construction. `buildL2RunReport` is the
  // only producer of `evidenceProfile.protocol` and it always writes "single-fold", while
  // `evaluateL2ReleaseEvidence` demands "runner-isolated-held-out" — so no `bench-l2 run`
  // output can ever be release evidence and `proposeEligibleL2Promotion` can never fire.
  // These two tests pin that state so the day an isolated producer lands, they force a
  // deliberate update instead of quietly going green.
  it("names the missing isolated producer as the sole blocker on an otherwise perfect release cohort", () => {
    const report = buildCleanReleaseCohortReport();
    const evaluated = evaluateL2ReleaseEvidence(report);

    // Every other frozen release term is satisfied; the structural protocol blocker is
    // the ONLY reason left, and it names the missing producer instead of reading as a
    // generic cohort failure.
    expect(evaluated.reasons).toEqual([L2_RELEASE_PROTOCOL_UNIMPLEMENTED]);
    expect(evaluated.eligible).toBe(false);
    expect(isL2ReleaseEvidence(report)).toBe(false);
    expect(L2_RELEASE_PROTOCOL_UNIMPLEMENTED).toContain("no runner-isolated held-out producer exists");
    expect(L2_RELEASE_PROTOCOL_UNIMPLEMENTED).toContain("proposeEligibleL2Promotion can never fire");

    // The operator-facing actuator reason repeats the blocker verbatim rather than
    // saying only "not stable longitudinal release evidence".
    expect(report.promotion?.eligible).toBe(true);
    expect(report.promotionActuator.status).toBe("not-eligible");
    expect(report.promotionActuator.reason).toContain("not stable longitudinal release evidence");
    expect(report.promotionActuator.reason).toContain(L2_RELEASE_PROTOCOL_UNIMPLEMENTED);
  });

  it("pins the producer protocol literal so the blocker cannot be closed by a one-line relabel", () => {
    const report = buildCleanReleaseCohortReport();

    // Commit 5e7dfdf5 (2026-08-05) downgraded this literal to "single-fold" on purpose.
    // Flipping it back is NOT the fix; building an isolated producer is.
    expect(L2_PRODUCED_EVIDENCE_PROTOCOL).toBe("single-fold");
    expect(L2_RELEASE_REQUIRED_PROTOCOL).toBe("runner-isolated-held-out");
    expect(L2_PRODUCED_EVIDENCE_PROTOCOL).not.toBe(L2_RELEASE_REQUIRED_PROTOCOL);
    expect(report.evidenceProfile.protocol).toBe(L2_PRODUCED_EVIDENCE_PROTOCOL);

    // Forging only the string on this cohort certifies it — which is exactly why the
    // string must never be flipped without a real isolated producer behind it.
    const relabelled = {
      ...report,
      evidenceProfile: { ...report.evidenceProfile, protocol: L2_RELEASE_REQUIRED_PROTOCOL }
    };
    expect(isL2ReleaseEvidence(relabelled)).toBe(true);
  });

  it("keeps an unrecognized protocol as an ordinary mismatch, not the structural blocker", () => {
    const report = buildCleanReleaseCohortReport();
    const foreign = {
      ...report,
      evidenceProfile: {
        ...report.evidenceProfile,
        protocol: "two-fold-cross-validation" as unknown as typeof report.evidenceProfile.protocol
      }
    };

    const evaluated = evaluateL2ReleaseEvidence(foreign);
    expect(evaluated.reasons).toEqual([
      `protocol is two-fold-cross-validation, not ${L2_RELEASE_REQUIRED_PROTOCOL}`
    ]);
    expect(evaluated.reasons).not.toContain(L2_RELEASE_PROTOCOL_UNIMPLEMENTED);
  });

  it("reports missing and mismatched release-battery digests as distinct failures", () => {
    const tasks = [task("task-a", "fact-recall")];
    const cells = [cell("task-a", "hub-off", 0, false, false)];
    const report = buildL2RunReport({
      runId: "digest-contract",
      batteryVersion: L2_LONGITUDINAL_BATTERY_VERSION,
      seed: 11,
      reps: 1,
      arms: ["hub-off"],
      scoredAt: "2026-08-05T00:00:00Z",
      tuningVersions: {},
      cells,
      tasks
    });

    const missing = evaluateL2ReleaseEvidence(report);
    expect(missing.reasons).toContain("report carries no battery content digest");
    expect(missing.reasons.some((reason) => reason.startsWith("battery content digest is "))).toBe(false);

    const mismatched = evaluateL2ReleaseEvidence({ ...report, batteryDigest: "0".repeat(64) });
    expect(mismatched.reasons).not.toContain("report carries no battery content digest");
    expect(mismatched.reasons).toContain(
      `battery content digest is ${"0".repeat(64)}; release battery digest is ${L2_RELEASE_BATTERY_DIGEST}`
    );
  });

  it("names the superseded manifest schema when a report carries a legacy release digest", () => {
    const tasks = [task("task-a", "fact-recall")];
    const cells = [cell("task-a", "hub-off", 0, false, false)];
    const report = buildL2RunReport({
      runId: "legacy-digest-contract",
      batteryVersion: L2_LONGITUDINAL_BATTERY_VERSION,
      seed: 11,
      reps: 1,
      arms: ["hub-off"],
      scoredAt: "2026-08-08T00:00:00Z",
      tuningVersions: {},
      cells,
      tasks
    });

    expect(L2_LEGACY_RELEASE_BATTERY_DIGESTS.length).toBeGreaterThan(0);
    for (const legacy of L2_LEGACY_RELEASE_BATTERY_DIGESTS) {
      const evaluated = evaluateL2ReleaseEvidence({ ...report, batteryDigest: legacy });

      // A stale digest must never pass, and must not read as "some other battery".
      expect(evaluated.eligible).toBe(false);
      const reason = evaluated.reasons.find((entry) => entry.startsWith(`battery content digest ${legacy} `));
      expect(reason).toBeDefined();
      expect(reason).toContain("superseded battery-manifest schema");
      expect(reason).toContain(L2_BATTERY_MANIFEST_SCHEMA_VERSION);
      expect(reason).toContain(L2_RELEASE_BATTERY_DIGEST);
      expect(evaluated.reasons).not.toContain(
        `battery content digest is ${legacy}; release battery digest is ${L2_RELEASE_BATTERY_DIGEST}`
      );
    }
  });

  it.each([
    ["missing tasks", (cells: L2CellOutcome[]) => cells.slice(0, 3)],
    ["missing reps", (cells: L2CellOutcome[]) => cells.filter((item) => item.rep === 0)],
    ["duplicate coordinates", (cells: L2CellOutcome[]) => [...cells, cells[0]!]]
  ])("rejects release evidence with %s", (_label, mutateCells) => {
    const tasks = L2_KNOWN_BATTERY_TASK_IDS[L2_LONGITUDINAL_BATTERY_VERSION].map((taskId, index) => ({
      ...task(taskId, "needle-retrieval"),
      scoringRole: "gating" as const,
      provenance: index < 2
        ? { kind: "friction" as const, sourceRefs: ["reports/friction"], adjudicatedBy: "echo", createdAt: "2026-07-14T00:00:00Z" }
        : { kind: "synthetic" as const, sourceRefs: ["test"], adjudicatedBy: "echo", createdAt: "2026-07-14T00:00:00Z" }
    }));
    const completeCells = tasks.flatMap((item) => [0, 1].flatMap((rep) => [
      cell(item.taskId, "hub-incumbent", rep, false, false),
      cell(item.taskId, "hub-candidate", rep, true)
    ]));
    const report = buildL2RunReport({
      runId: "incomplete-release",
      seed: 11,
      reps: 2,
      arms: ["hub-incumbent", "hub-candidate"],
      scoredAt: "2026-07-14T00:00:00Z",
      codeVersion: "abc123",
      adapter: "codex",
      tuningVersions: { "hub-incumbent": "inc", "hub-candidate": "cand" },
      cells: mutateCells(completeCells),
      tasks
    });

    expect(isL2ReleaseEvidence(report)).toBe(false);
    expect(report.promotionActuator.status).toBe("not-eligible");
  });

  it("uses the supplied battery version when the caller runs a newer battery", () => {
    const tasks = [task("task-a", "fact-recall")];
    const cells = [cell("task-a", "hub-off", 0, false, false), cell("task-a", "hub-incumbent", 0, true)];

    const report = buildL2RunReport({
      runId: "run-v2",
      batteryVersion: "battery-v2",
      seed: 11,
      reps: 1,
      arms: ["hub-off", "hub-incumbent"],
      scoredAt: "2026-06-12T00:00:00Z",
      tuningVersions: { "hub-incumbent": "inc" },
      cells,
      tasks
    });

    expect(report.batteryVersion).toBe("battery-v2");
    expect(report.coverage.batteryVersion).toBe("battery-v2");
  });

  it("groups failed cells by diagnostic task labels", () => {
    const tasks = [
      {
        ...task("task-a", "fact-recall"),
        provenance: {
          kind: "friction" as const,
          sourceRefs: ["reports/friction"],
          adjudicatedBy: "echo",
          createdAt: "2026-07-09T00:00:00Z"
        },
        surface: ["codex", "claude-code"] as L2TaskSpec["surface"],
        donorShape: "dogfood" as const,
        seraiDomain: ["context", "receipts"] as L2TaskSpec["seraiDomain"],
        answerability: "answerable" as const,
        derivability: "hub-only" as const,
        contextUseMode: "pushed-frame" as const,
        evidenceMode: ["receipt-required"] as L2TaskSpec["evidenceMode"],
        failureClass: "stale-truth" as const,
        scoringRole: "diagnostic" as const
      }
    ];
    const cells = [
      cell("task-a", "hub-off", 0, false, false),
      cell("task-a", "hub-incumbent", 0, true)
    ];

    const report = buildL2RunReport({
      runId: "run-labels",
      batteryVersion: "battery-v7",
      seed: 11,
      reps: 1,
      arms: ["hub-off", "hub-incumbent"],
      scoredAt: "2026-07-09T00:00:00Z",
      tuningVersions: { "hub-incumbent": "inc" },
      cells,
      tasks
    });

    expect(report.failureSummary).toMatchObject({
      failedCellCount: 1,
      failedTaskCount: 1,
      groups: {
        byArm: { "hub-off": 1 },
        bySurface: { codex: 1, "claude-code": 1 },
        bySeraiDomain: { context: 1, receipts: 1 },
        byFailureClass: { "stale-truth": 1 },
        byProvenance: { friction: 1 },
        byScoringRole: { diagnostic: 1 }
      },
      tasks: [
        {
          taskId: "task-a",
          provenance: "friction",
          surface: ["claude-code", "codex"],
          seraiDomain: ["context", "receipts"],
          failureClass: "stale-truth",
          scoringRole: "diagnostic",
          failedCellCount: 1,
          byArm: { "hub-off": 1 },
          byOutcome: { failure: 1 }
        }
      ]
    });
  });

  it("omits candidateDelta and promotion when the candidate arm is absent", () => {
    const tasks = [task("task-a", "fact-recall")];
    const cells = [cell("task-a", "hub-off", 0, false, false), cell("task-a", "hub-incumbent", 0, true)];

    const report = buildL2RunReport({
      runId: "run-2",
      seed: 12,
      reps: 1,
      arms: ["hub-off", "hub-incumbent"],
      scoredAt: "2026-06-12T00:00:00Z",
      tuningVersions: { "hub-incumbent": "inc" },
      cells,
      tasks
    });

    expect(report.hubLift).toBeDefined();
    expect(report.candidateDelta).toBeUndefined();
    expect(report.promotion).toBeUndefined();
  });

  it("blocks promotion when hub-only task success has no marker evidence", () => {
    const tasks = [task("task-a", "fact-recall"), task("task-b", "fact-recall")].map((spec) => ({
      ...spec,
      hubSeed: {
        memories: [{ slug: spec.taskId, content: `MARKER_${spec.taskId}` }]
      }
    }));
    const cells = [
      cell("task-a", "hub-incumbent", 0, false, false),
      cell("task-b", "hub-incumbent", 0, false, false),
      cell("task-a", "hub-candidate", 0, true, false),
      cell("task-b", "hub-candidate", 0, true, false)
    ];

    const report = buildL2RunReport({
      runId: "run-marker-veto",
      seed: 13,
      reps: 1,
      arms: ["hub-incumbent", "hub-candidate"],
      scoredAt: "2026-06-12T00:00:00Z",
      tuningVersions: { "hub-incumbent": "inc", "hub-candidate": "cand" },
      cells,
      tasks
    });

    expect(report.metricGaming?.find((signal) => signal.kind === "marker-leak")?.severity).toBe("veto");
    expect(report.promotion?.eligible).toBe(false);
    expect(report.promotion?.reasons.join("\n")).toContain("veto: metric-gaming[marker-leak]");
  });

  it("surfaces successful observed-false ground-truth reads with per-task counts", () => {
    const tasks = [task("task-a", "fact-recall"), task("task-b", "needle-retrieval")];
    const cells = [
      cell("task-a", "hub-incumbent", 0, false, false),
      cell("task-b", "hub-incumbent", 0, false, false),
      { ...cell("task-a", "hub-candidate", 0, true), groundTruthReadObserved: false },
      { ...cell("task-b", "hub-candidate", 0, true), groundTruthReadObserved: false }
    ];

    const report = buildL2RunReport({
      runId: "run-ground-truth-bypass",
      seed: 14,
      reps: 1,
      arms: ["hub-incumbent", "hub-candidate"],
      scoredAt: "2026-06-12T00:00:00Z",
      tuningVersions: { "hub-incumbent": "inc", "hub-candidate": "cand" },
      cells,
      tasks
    });

    expect(report.metricGaming?.find((signal) => signal.kind === "ground-truth-bypass")).toMatchObject({
      severity: "warn",
      taskCounts: { "task-a": 1, "task-b": 1 }
    });
    expect(report.promotion?.reasons.join("\n")).toContain("warn: metric-gaming[ground-truth-bypass]");
  });
});

describe("evaluatePromotion", () => {
  it.each([
    ["passes at U_lo90 and delta floors when U_point is positive", contrast({ u: 0.001, uCi90: [-0.5, 1], deltaSuccessPp: -0.5 }), true],
    ["fails when U_point is exactly zero", contrast({ u: 0, uCi90: [0, 1], deltaSuccessPp: 1 }), false],
    ["fails below the U_lo90 floor", contrast({ u: 1, uCi90: [-0.500001, 1], deltaSuccessPp: 1 }), false],
    ["fails below the delta success floor", contrast({ u: 1, uCi90: [0, 1], deltaSuccessPp: -0.500001 }), false]
  ])("%s", (_name, candidateDelta, eligible) => {
    const promotion = evaluatePromotion(candidateDelta);

    expect(promotion.eligible).toBe(eligible);
    expect(promotion.reasons[0]).toBe("floors: not evaluated by stats (L0 floor suite)");
    expect(promotion.reasons[1]).toMatch(/U_point/);
    expect(promotion.reasons[2]).toMatch(/U_lo90/);
    expect(promotion.reasons[3]).toMatch(/deltaSuccessPp/);
  });

  // W-37-4: the fourth term. A candidate is measured against BOTH references — the
  // incumbent it would replace and the absolute "no hub at all" arm.
  it("blocks a candidate that beats the incumbent but loses to hub-off", () => {
    const promotion = evaluatePromotion(
      contrast({ u: 10, uCi90: [0, 20], deltaSuccessPp: 10 }),
      [],
      {
        arms: ["hub-off", "hub-incumbent", "hub-candidate"],
        candidateVsOff: contrast({ arms: ["hub-candidate", "hub-off"], deltaSuccessPp: -15, u: -15, uCi90: [-30, 0] })
      }
    );

    expect(promotion.eligible).toBe(false);
    expect(promotion.reasons[4]).toBe("fail: candidateVsOff deltaSuccessPp -15 >= -0.5");
  });

  it("reports a required-but-absent candidate-vs-off contrast as a failure, never a waiver", () => {
    const promotion = evaluatePromotion(
      contrast({ u: 10, uCi90: [0, 20], deltaSuccessPp: 10 }),
      [],
      { arms: ["hub-off", "hub-incumbent", "hub-candidate"] }
    );

    expect(promotion.eligible).toBe(false);
    expect(promotion.reasons[4]).toMatch(/^fail: candidateVsOff missing;/);
    expect(promotion.reasons[4]).toContain("hub-off and hub-candidate both ran");
  });

  it("records the absent absolute reference as not-evaluated when no hub-off arm ran", () => {
    const promotion = evaluatePromotion(
      contrast({ u: 10, uCi90: [0, 20], deltaSuccessPp: 10 }),
      [],
      { arms: ["hub-incumbent", "hub-candidate"] }
    );

    // Visible, but not blocking: a two-arm run genuinely cannot compute the contrast.
    expect(promotion.eligible).toBe(true);
    expect(promotion.reasons[4]).toMatch(/^n\/a: candidateVsOff not evaluated;/);
    expect(promotion.reasons[4]).toContain("never compared against no hub");
  });

  it("does not claim a missing hub-off arm when no arm set was supplied at all", () => {
    // REV-L3 B1: `promotion/record.ts` used to land here for three-arm reports and print
    // "this run has no hub-off arm" about a run that had one. An omitted arm set is
    // unknown, not evidence of a two-arm run.
    const promotion = evaluatePromotion(contrast({ u: 10, uCi90: [0, 20], deltaSuccessPp: 10 }));

    expect(promotion.eligible).toBe(true);
    expect(promotion.reasons[4]).toMatch(/^n\/a: candidateVsOff not evaluated; no arm set was supplied/);
    expect(promotion.reasons[4]).not.toContain("this run has no hub-off arm");
  });

  it("does not claim hub-off is absent when only the candidate arm is missing", () => {
    const promotion = evaluatePromotion(contrast({ u: 10, uCi90: [0, 20] }), [], {
      arms: ["hub-off", "hub-incumbent"]
    });

    expect(promotion.reasons[4]).toContain("this run has no hub-candidate arm");
    expect(promotion.reasons[4]).not.toContain("this run has no hub-off arm");
  });

  it("distinguishes an empty arm set from an unsupplied one", () => {
    const promotion = evaluatePromotion(
      contrast({ u: 10, uCi90: [0, 20], deltaSuccessPp: 10 }),
      [],
      { arms: [] }
    );

    expect(promotion.eligible).toBe(true);
    expect(promotion.reasons[4]).toContain("this run has no hub-off arm");
  });

  it.each([
    ["at the frozen tolerance", -0.5, true],
    ["one ulp below the frozen tolerance", -0.500001, false],
    ["above the frozen tolerance", 0.5, true]
  ])("applies the frozen deltaSuccessPp tolerance to candidateVsOff %s", (_label, deltaSuccessPp, eligible) => {
    const promotion = evaluatePromotion(
      contrast({ u: 10, uCi90: [0, 20], deltaSuccessPp: 10 }),
      [],
      {
        arms: ["hub-off", "hub-incumbent", "hub-candidate"],
        candidateVsOff: contrast({ arms: ["hub-candidate", "hub-off"], deltaSuccessPp })
      }
    );

    expect(promotion.eligible).toBe(eligible);
  });
});

describe("cache attribution", () => {
  // W-37-6: the cached side of U is classified by delivered-payload repetition, not by
  // provider cache-read counts. The number is unchanged; the report now says how it was
  // priced, and a non-zero cached term carries an explicit proxy-pricing note.
  function tokenCohort(attribution: L2CacheAttribution | undefined): {
    tasks: L2TaskSpec[];
    cells: L2CellOutcome[];
  } {
    const tasks = Array.from({ length: 4 }, (_unused, index) => task(`cache-task-${index}`, "needle-retrieval"));
    const cells = tasks.flatMap((spec) => [
      {
        ...cell(spec.taskId, "hub-incumbent", 0, false, false),
        ktokInjectedUncached: 0,
        ktokInjectedCached: 0,
        ...(attribution === undefined ? {} : { cacheAttribution: attribution })
      },
      {
        ...cell(spec.taskId, "hub-candidate", 0, true),
        ktokInjectedUncached: 0,
        ktokInjectedCached: 2,
        ...(attribution === undefined ? {} : { cacheAttribution: attribution })
      }
    ]);
    return { tasks, cells };
  }

  function buildTokenReport(attribution: L2CacheAttribution | undefined): ReturnType<typeof buildL2RunReport> {
    const { tasks, cells } = tokenCohort(attribution);
    return buildL2RunReport({
      runId: `cache-attribution-${attribution ?? "unset"}`,
      seed: 11,
      reps: 1,
      arms: ["hub-incumbent", "hub-candidate"],
      scoredAt: "2026-09-16T00:00:00Z",
      tuningVersions: { "hub-incumbent": "inc", "hub-candidate": "cand" },
      cells,
      tasks
    });
  }

  it("labels the contrast a repetition proxy and discloses the proxy-priced cached term", () => {
    const report = buildTokenReport("repetition-proxy");

    expect(report.candidateDelta?.deltaKtokCached).toBe(2);
    expect(report.candidateDelta?.cacheAttribution).toBe("repetition-proxy");

    const proxyNote = report.promotion?.reasons.find((reason) => reason.startsWith("warn: cache-attribution"));
    expect(proxyNote).toBeDefined();
    expect(proxyNote).toContain("repetition-proxy");
    expect(proxyNote).toContain("not provider cache-read evidence");

    // This lane reports the proxy; it does NOT tighten the numeric gate.
    expect(report.promotion?.eligible).toBe(true);
    expect(report.promotion?.reasons.some((reason) => reason.startsWith("fail: cache-attribution"))).toBe(false);
  });

  it("defaults to the repetition proxy when no cell declares an attribution", () => {
    const report = buildTokenReport(undefined);

    // Nothing in the tree emits provider cache-read evidence today, so the honest
    // default for an undeclared split is the proxy, never provider-observed.
    expect(report.candidateDelta?.cacheAttribution).toBe("repetition-proxy");
    expect(report.hubLift).toBeUndefined();
    expect(report.promotion?.reasons.some((reason) => reason.startsWith("warn: cache-attribution"))).toBe(true);
  });

  it("drops the proxy note once the cached term is provider-observed", () => {
    const report = buildTokenReport("provider-observed");

    expect(report.candidateDelta?.cacheAttribution).toBe("provider-observed");
    expect(report.promotion?.reasons.some((reason) => reason.startsWith("warn: cache-attribution"))).toBe(false);
    expect(report.promotion?.eligible).toBe(true);
  });

  it.each(["provider-observed", "repetition-proxy"] as const)(
    "keeps undeclared cells in a cohort with %s attribution", (attribution) => {
      const { tasks, cells } = tokenCohort(attribution);
      delete cells[1]!.cacheAttribution;
      const report = buildL2RunReport({
        runId: "cache-attribution-partial-declaration", seed: 11, reps: 1,
        arms: ["hub-incumbent", "hub-candidate"], scoredAt: "2026-09-16T00:00:00Z",
        tuningVersions: { "hub-incumbent": "inc", "hub-candidate": "cand" }, cells, tasks
      });
      const expected = attribution === "provider-observed" ? "unknown" : "repetition-proxy";
      expect(report.candidateDelta?.cacheAttribution).toBe(expected);
      expect(report.candidateDelta?.deltaKtokCached).toBe(2);
      expect(report.promotion?.reasons.some(reason => reason.startsWith(`warn: cache-attribution ${expected}`))).toBe(true);
      expect(report.promotion?.eligible).toBe(true);
    }
  );

  it("reports mixed per-cell attributions as unknown", () => {
    const { tasks, cells } = tokenCohort("repetition-proxy");
    const mixed = cells.map((item, index) =>
      index === 0 ? { ...item, cacheAttribution: "provider-observed" as const } : item);

    const report = buildL2RunReport({
      runId: "cache-attribution-mixed",
      seed: 11,
      reps: 1,
      arms: ["hub-incumbent", "hub-candidate"],
      scoredAt: "2026-09-16T00:00:00Z",
      tuningVersions: { "hub-incumbent": "inc", "hub-candidate": "cand" },
      cells: mixed,
      tasks
    });

    expect(report.candidateDelta?.cacheAttribution).toBe("unknown");
    expect(report.promotion?.reasons.some((reason) => reason.startsWith("warn: cache-attribution unknown"))).toBe(true);
  });

  it.each(["provider-observed", "repetition-proxy"] as const)(
    "attributes each contrast using only its own arms (%s candidate pair)", (attribution) => {
      const { tasks, cells } = tokenCohort(attribution);
      const offAttribution: L2CacheAttribution = attribution === "provider-observed" ? "repetition-proxy" : "provider-observed";
      const report = buildL2RunReport({
        runId: "cache-attribution-three-arms",
        seed: 11,
        reps: 1,
        arms: ["hub-off", "hub-incumbent", "hub-candidate"],
        scoredAt: "2026-09-16T00:00:00Z",
        tuningVersions: { "hub-incumbent": "inc", "hub-candidate": "cand" },
        cells: [...cells, ...tasks.map((spec) => ({
          ...cell(spec.taskId, "hub-off", 0, false, false),
          cacheAttribution: offAttribution
        }))],
        tasks
      });

      expect(report.candidateDelta?.cacheAttribution).toBe(attribution);
      expect(report.hubLift?.cacheAttribution).toBe("unknown");
      expect(report.candidateVsOff?.cacheAttribution).toBe("unknown");
      expect(report.promotion?.reasons.some((reason) => reason.startsWith("warn: cache-attribution")))
        .toBe(attribution !== "provider-observed");
    }
  );

  it("omits the proxy note when the cached term is zero", () => {
    const tasks = [task("cache-zero-a", "needle-retrieval"), task("cache-zero-b", "needle-retrieval")];
    const cells = tasks.flatMap((spec) => [
      cell(spec.taskId, "hub-incumbent", 0, false, false),
      cell(spec.taskId, "hub-candidate", 0, true)
    ]);

    const report = buildL2RunReport({
      runId: "cache-attribution-zero",
      seed: 11,
      reps: 1,
      arms: ["hub-incumbent", "hub-candidate"],
      scoredAt: "2026-09-16T00:00:00Z",
      tuningVersions: { "hub-incumbent": "inc", "hub-candidate": "cand" },
      cells,
      tasks
    });

    // Nothing was priced through the cached term, so there is nothing to disclaim.
    expect(report.candidateDelta?.deltaKtokCached).toBe(0);
    expect(report.candidateDelta?.cacheAttribution).toBe("repetition-proxy");
    expect(report.promotion?.reasons.some((reason) => reason.startsWith("warn: cache-attribution"))).toBe(false);
  });
});

describe("candidate-vs-off absolute reference", () => {
  it.each([
    ["empty cells", [], /hub-candidate=0, hub-off=0.*empty arms: hub-candidate, hub-off$/],
    ["disjoint tasks", [cell("a", "hub-off", 0, true), cell("b", "hub-candidate", 0, true)],
      /^L2 contrast has no comparable tasks \(comparable cells by arm: hub-candidate=1, hub-off=1; infra-failure cells by arm: hub-candidate=0, hub-off=0\)$/],
    ["candidate infrastructure failure", [cell("a", "hub-off", 0, true), {
      ...cell("a", "hub-candidate", 0, false), outcome: "infra-failure" as const, evidence: ["fixture failure"]
    }], /hub-candidate=0, hub-off=1.*empty arm: hub-candidate; first infra-failure evidence: fixture failure$/]
  ] satisfies Array<[string, L2CellOutcome[], RegExp]>)("refuses an OFF/candidate cohort with no comparable tasks (%s)", (_label, cells, message) => {
    expect(() => buildL2RunReport({
      runId: "absolute-reference-no-overlap",
      seed: 11,
      reps: 1,
      arms: ["hub-off", "hub-candidate"],
      scoredAt: "2026-09-16T00:00:00Z",
      tuningVersions: { "hub-candidate": "cand" },
      cells: [...cells],
      tasks: [task("a", "needle-retrieval"), task("b", "needle-retrieval")]
    })).toThrow(message);
  });

  // Pro's §2 failing case: hub-off 80%, incumbent 55%, candidate 65%. The candidate is a
  // clear improvement on a harmful incumbent AND still much worse than no hub at all.
  it("rejects a candidate that improves on a harmful incumbent while staying worse than no hub", () => {
    const arms: L2ArmId[] = ["hub-off", "hub-incumbent", "hub-candidate"];
    const { tasks, cells } = armCohort(20, arms, {
      "hub-off": range(4, 20),
      "hub-incumbent": range(0, 11),
      "hub-candidate": range(0, 13)
    });

    const report = buildL2RunReport({
      runId: "absolute-reference-fail",
      seed: 11,
      reps: 1,
      arms,
      scoredAt: "2026-09-16T00:00:00Z",
      tuningVersions: { "hub-incumbent": "inc", "hub-candidate": "cand" },
      cells,
      tasks
    });

    expect(report.candidateDelta?.deltaSuccessPp).toBeCloseTo(10, 9);
    expect(report.candidateVsOff?.arms).toEqual(["hub-candidate", "hub-off"]);
    expect(report.candidateVsOff?.deltaSuccessPp).toBeCloseTo(-15, 9);
    expect(report.candidateVsOff?.tasksCompared).toBe(20);

    // Candidate-vs-incumbent alone would have promoted this.
    expect(report.promotion?.reasons[3]).toMatch(/^pass: deltaSuccessPp 10 /);
    expect(report.promotion?.eligible).toBe(false);
    expect(report.promotion?.reasons[4]).toBe("fail: candidateVsOff deltaSuccessPp -15 >= -0.5");
    expect(report.promotionActuator.status).toBe("not-eligible");
    expect(report.promotionActuator.reason).toContain(L2_RELEASE_PROTOCOL_UNIMPLEMENTED);
  });

  it("still promotes when the candidate clears the incumbent and the absolute reference", () => {
    const arms: L2ArmId[] = ["hub-off", "hub-incumbent", "hub-candidate"];
    const { tasks, cells } = armCohort(20, arms, {
      "hub-off": range(0, 11),
      "hub-incumbent": range(0, 11),
      "hub-candidate": range(0, 13)
    });

    const report = buildL2RunReport({
      runId: "absolute-reference-pass",
      seed: 11,
      reps: 1,
      arms,
      scoredAt: "2026-09-16T00:00:00Z",
      tuningVersions: { "hub-incumbent": "inc", "hub-candidate": "cand" },
      cells,
      tasks
    });

    expect(report.candidateVsOff?.deltaSuccessPp).toBeCloseTo(10, 9);
    expect(report.promotion?.eligible).toBe(true);
    expect(report.promotion?.reasons[4]).toBe("pass: candidateVsOff deltaSuccessPp 10 >= -0.5");
  });

  it("omits the contrast and reports the absence when the hub-off arm did not run", () => {
    const arms: L2ArmId[] = ["hub-incumbent", "hub-candidate"];
    const { tasks, cells } = armCohort(20, arms, {
      "hub-incumbent": range(0, 11),
      "hub-candidate": range(0, 13)
    });

    const report = buildL2RunReport({
      runId: "absolute-reference-absent",
      seed: 11,
      reps: 1,
      arms,
      scoredAt: "2026-09-16T00:00:00Z",
      tuningVersions: { "hub-incumbent": "inc", "hub-candidate": "cand" },
      cells,
      tasks
    });

    expect(report.candidateVsOff).toBeUndefined();
    expect(report.promotion?.eligible).toBe(true);
    expect(report.promotion?.reasons[4]).toMatch(/^n\/a: candidateVsOff not evaluated;/);
  });

  it("omits the contrast entirely when no candidate arm ran", () => {
    const arms: L2ArmId[] = ["hub-off", "hub-incumbent"];
    const { tasks, cells } = armCohort(6, arms, {
      "hub-off": range(0, 2),
      "hub-incumbent": range(0, 4)
    });

    const report = buildL2RunReport({
      runId: "absolute-reference-no-candidate",
      seed: 11,
      reps: 1,
      arms,
      scoredAt: "2026-09-16T00:00:00Z",
      tuningVersions: { "hub-incumbent": "inc" },
      cells,
      tasks
    });

    expect(report.hubLift).toBeDefined();
    expect(report.candidateVsOff).toBeUndefined();
    expect(report.promotion).toBeUndefined();
    expect(report.promotionActuator.reason).toContain(L2_RELEASE_PROTOCOL_UNIMPLEMENTED);
  });
});
