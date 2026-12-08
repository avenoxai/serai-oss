import { buildQuestionPacks } from "../src/delegation-question-packs.js";
import { describe, expect, it } from "vitest";
import {
  buildFleetOverview,
  computeFleetHygiene,
  findFleetGroup,
  fleetGroupKeyForTask,
  parseProviderAdapter,
  DEFAULT_FLEET_STALE_HOURS,
  DEFAULT_QUIET_AFTER_MINUTES
} from "../src/fleet.js";
import { createDemoDataset } from "../src/fixtures.js";
import { InMemoryHubStore } from "../src/store.js";
import type {
  DelegationMessage,
  RunRecord,
  WorkflowTask
} from "../src/types.js";

const WS = "ws_fleet_test";
const PROJ = "proj_fleet_test";
const ACTOR = "agent_orchestrator";
const NOW = "2026-06-12T12:00:00.000Z";

it.each(["running", "succeeded"] as const)("orders tied %s fleets independently of input order", (status) => {
  const tasks = ["beta", "alpha"].map((key) => makeTask({
    id: `task_${key}`,
    fanOutGroupId: `group_${key}`,
    status,
    updatedAt: "2026-06-12T10:00:00.000Z"
  }));
  for (const ordered of [tasks, [...tasks].reverse()]) {
    const overview = buildFleetOverview({ workspaceId: WS, projectId: PROJ, tasks: ordered, now: NOW });
    const groups = status === "running" ? overview.active : overview.settled;
    expect(groups.map((group) => group.key)).toEqual(["fanout:group_alpha", "fanout:group_beta"]);
  }
});

function isoMinutesBefore(minutes: number): string {
  return new Date(Date.parse(NOW) - minutes * 60_000).toISOString();
}

function makeTask(overrides: Partial<WorkflowTask> & { id: string }): WorkflowTask {
  const base: WorkflowTask = {
    id: overrides.id,
    kind: "delegation",
    status: "running",
    title: `Lane ${overrides.id}`,
    actorId: ACTOR,
    safeInput: {},
    sourceReceiptIds: [],
    workspaceId: WS,
    scope: "project",
    projectId: PROJ,
    createdAt: isoMinutesBefore(60),
    updatedAt: isoMinutesBefore(5)
  };
  return { ...base, ...overrides };
}

function makeRun(overrides: Partial<RunRecord> & { id: string }): RunRecord {
  const base: RunRecord = {
    id: overrides.id,
    actorId: ACTOR,
    surface: "codex",
    status: "running",
    safeSummary: {},
    lastSequence: 0,
    workspaceId: WS,
    scope: "project",
    projectId: PROJ,
    startedAt: isoMinutesBefore(60),
    updatedAt: isoMinutesBefore(5)
  };
  return { ...base, ...overrides };
}

function makeQuestion(overrides: Partial<DelegationMessage> & { id: string; taskId: string }): DelegationMessage {
  const base: DelegationMessage = {
    id: overrides.id,
    taskId: overrides.taskId,
    runId: "run_x",
    kind: "question",
    status: "pending",
    body: "Which port should the bench listener use?",
    options: [],
    safeBody: {},
    workspaceId: WS,
    scope: "project",
    projectId: PROJ,
    createdAt: isoMinutesBefore(10),
    updatedAt: isoMinutesBefore(10)
  };
  return { ...base, ...overrides };
}

describe("parseProviderAdapter", () => {
  it.each([
    ["codex/gpt-5.5/high", "codex", "gpt-5.5", "high"],
    ["codex/gpt-5.5", "codex", "gpt-5.5", undefined],
    ["codex", "codex", undefined, undefined]
  ])("parses %s", (raw, provider, model, effort) => {
    expect(parseProviderAdapter(raw)).toEqual({ raw, provider, model, effort });
  });

  it("keeps the raw string and tolerates empty segments", () => {
    expect(parseProviderAdapter("codex//high")).toEqual({
      raw: "codex//high",
      provider: "codex",
      model: undefined,
      effort: "high"
    });
  });
});

describe("fleetGroupKeyForTask", () => {
  it("prefers fanOutGroupId, then shared runId, then solo", () => {
    const shared = new Set(["run_shared"]);
    expect(fleetGroupKeyForTask(makeTask({ id: "t1", fanOutGroupId: "fog_1", runId: "run_shared" }), shared)).toBe("fanout:fog_1");
    expect(fleetGroupKeyForTask(makeTask({ id: "t2", runId: "run_shared" }), shared)).toBe("run:run_shared");
    expect(fleetGroupKeyForTask(makeTask({ id: "t3", runId: "run_solo" }), shared)).toBe("task:t3");
    expect(fleetGroupKeyForTask(makeTask({ id: "t4" }), shared)).toBe("task:t4");
  });
});

describe("buildFleetOverview", () => {
  it("returns an empty overview for no tasks", () => {
    const overview = buildFleetOverview({ workspaceId: WS, projectId: PROJ, tasks: [], now: NOW });
    expect(overview.stats).toEqual({
      totalFleets: 0,
      activeFleets: 0,
      settledFleets: 0,
      totalLanes: 0,
      liveLanes: 0,
      pendingQuestions: 0,
      quietLanes: 0
    });
    expect(overview.active).toEqual([]);
    expect(overview.settled).toEqual([]);
    expect(overview.generatedAt).toBe(NOW);
    expect(overview.quietAfterMinutes).toBe(DEFAULT_QUIET_AFTER_MINUTES);
  });

  it("groups fan-out lanes into one live fleet and aggregates lane state", () => {
    const tasks = [
      makeTask({ id: "t1", fanOutGroupId: "fog_1", runId: "run_parent", status: "running", providerAdapter: "codex/gpt-5.5/high", assignedSurface: "codex", laneClaims: ["packages/core/src/a.ts"] }),
      makeTask({ id: "t2", fanOutGroupId: "fog_1", runId: "run_parent", status: "waiting_agent", providerAdapter: "codex/gpt-5.5/medium", assignedSurface: "codex" }),
      makeTask({ id: "t3", fanOutGroupId: "fog_1", runId: "run_parent", status: "succeeded", startedAt: isoMinutesBefore(50), completedAt: isoMinutesBefore(20) })
    ];
    const messages = [
      makeQuestion({ id: "q1", taskId: "t1", runId: "run_parent" }),
      makeQuestion({ id: "q2", taskId: "t1", runId: "run_parent", status: "answered", resolution: "answered", answer: "8080" })
    ];
    const runs = [makeRun({ id: "run_parent", title: "Bench fleet B3" })];

    const overview = buildFleetOverview({ workspaceId: WS, projectId: PROJ, tasks, messages, runs, now: NOW });

    expect(overview.active).toHaveLength(1);
    expect(overview.settled).toHaveLength(0);
    const fleet = overview.active[0]!;
    expect(fleet.key).toBe("fanout:fog_1");
    expect(fleet.kind).toBe("fan-out");
    expect(fleet.fanOutGroupId).toBe("fog_1");
    expect(fleet.runId).toBe("run_parent");
    expect(fleet.title).toBe("Bench fleet B3");
    expect(fleet.status).toBe("live");
    expect(fleet.outcome).toBeUndefined();
    expect(fleet.laneCount).toBe(3);
    expect(fleet.statusCounts).toEqual({ running: 1, waiting_agent: 1, succeeded: 1 });
    expect(fleet.pendingQuestions).toBe(1);
    expect(fleet.answeredQuestions).toBe(1);
    expect(fleet.surfaces).toEqual(["codex"]);
    expect(fleet.adapters).toEqual(["codex/gpt-5.5/high", "codex/gpt-5.5/medium"]);
    expect(overview.stats.liveLanes).toBe(2);
    expect(overview.stats.pendingQuestions).toBe(1);

    const lane1 = fleet.lanes.find((lane) => lane.taskId === "t1")!;
    expect(lane1.providerAdapter).toEqual({ raw: "codex/gpt-5.5/high", provider: "codex", model: "gpt-5.5", effort: "high" });
    expect(lane1.laneClaims).toEqual(["packages/core/src/a.ts"]);
    expect(lane1.pendingQuestions).toBe(1);
    expect(lane1.terminal).toBe(false);
    const lane3 = fleet.lanes.find((lane) => lane.taskId === "t3")!;
    expect(lane3.terminal).toBe(true);
    expect(lane3.durationMs).toBe(30 * 60_000);
  });

  it("groups solo delegations sharing an explicit runId, leaves true solos alone", () => {
    const tasks = [
      makeTask({ id: "t1", runId: "run_shared" }),
      makeTask({ id: "t2", runId: "run_shared" }),
      makeTask({ id: "t3", runId: "run_own" })
    ];
    const overview = buildFleetOverview({ workspaceId: WS, projectId: PROJ, tasks, now: NOW });
    const keys = overview.active.map((group) => group.key).sort();
    expect(keys).toEqual(["run:run_shared", "task:t3"]);
    const runGroup = overview.active.find((group) => group.key === "run:run_shared")!;
    expect(runGroup.kind).toBe("run");
    expect(runGroup.laneCount).toBe(2);
    const solo = overview.active.find((group) => group.key === "task:t3")!;
    expect(solo.kind).toBe("solo");
    expect(solo.title).toBe("Lane t3");
  });

  it("settles a fleet only when every lane is terminal and derives the settlement-aligned outcome", () => {
    const settledAt = isoMinutesBefore(30);
    const base = { fanOutGroupId: "fog_done", runId: "run_done", completedAt: settledAt, startedAt: isoMinutesBefore(55) };
    const succeeded = buildFleetOverview({
      workspaceId: WS,
      projectId: PROJ,
      tasks: [
        makeTask({ id: "t1", ...base, status: "succeeded" }),
        makeTask({ id: "t2", ...base, status: "succeeded" })
      ],
      now: NOW
    }).settled[0]!;
    expect(succeeded.status).toBe("settled");
    expect(succeeded.outcome).toBe("succeeded");
    expect(succeeded.successRate).toBe(1);
    expect(succeeded.completedAt).toBe(settledAt);
    expect(succeeded.durationMs).toBeGreaterThan(0);

    const failed = buildFleetOverview({
      workspaceId: WS,
      projectId: PROJ,
      tasks: [
        makeTask({ id: "t1", ...base, status: "succeeded" }),
        makeTask({ id: "t2", ...base, status: "blocked" })
      ],
      now: NOW
    }).settled[0]!;
    expect(failed.outcome).toBe("failed");
    expect(failed.successRate).toBe(0.5);

    const cancelled = buildFleetOverview({
      workspaceId: WS,
      projectId: PROJ,
      tasks: [
        makeTask({ id: "t1", ...base, status: "succeeded" }),
        makeTask({ id: "t2", ...base, status: "cancelled" })
      ],
      now: NOW
    }).settled[0]!;
    expect(cancelled.outcome).toBe("cancelled");
  });

  it("flags quiet lanes past the threshold and skips terminal lanes", () => {
    const tasks = [
      makeTask({ id: "quiet", status: "running", updatedAt: isoMinutesBefore(45) }),
      makeTask({ id: "fresh", status: "running", updatedAt: isoMinutesBefore(2) }),
      makeTask({ id: "done", status: "succeeded", updatedAt: isoMinutesBefore(500), completedAt: isoMinutesBefore(500) })
    ];
    const overview = buildFleetOverview({ workspaceId: WS, projectId: PROJ, tasks, now: NOW, quietAfterMinutes: 10 });
    expect(overview.stats.quietLanes).toBe(1);
    const quietLane = overview.active
      .flatMap((group) => group.lanes)
      .find((lane) => lane.taskId === "quiet")!;
    expect(quietLane.quietMinutes).toBe(45);
    const doneLane = overview.settled.flatMap((group) => group.lanes).find((lane) => lane.taskId === "done")!;
    expect(doneLane.quietMinutes).toBeUndefined();
  });

  it("counts a message activity as lane activity", () => {
    const tasks = [makeTask({ id: "t1", status: "running", updatedAt: isoMinutesBefore(45) })];
    const messages = [makeQuestion({ id: "q1", taskId: "t1", createdAt: isoMinutesBefore(3), updatedAt: isoMinutesBefore(3) })];
    const overview = buildFleetOverview({ workspaceId: WS, projectId: PROJ, tasks, messages, now: NOW, quietAfterMinutes: 10 });
    const lane = overview.active[0]!.lanes[0]!;
    expect(lane.quietMinutes).toBe(3);
  });

  it("projects a pending question past its TTL as expired", () => {
    const tasks = [makeTask({ id: "t1", status: "running" })];
    const messages = [
      makeQuestion({ id: "q1", taskId: "t1", expiresAt: isoMinutesBefore(1), proposedDefault: "yes" })
    ];
    const overview = buildFleetOverview({ workspaceId: WS, projectId: PROJ, tasks, messages, now: NOW });
    const lane = overview.active[0]!.lanes[0]!;
    expect(lane.pendingQuestions).toBe(0);
    expect(lane.expiredQuestions).toBe(1);
  });

  it("excludes non-delegation tasks and out-of-scope records", () => {
    const tasks = [
      makeTask({ id: "t1" }),
      makeTask({ id: "t2", kind: "scheduled-run" }),
      makeTask({ id: "t3", workspaceId: "ws_other" }),
      makeTask({ id: "t4", projectId: "proj_other" })
    ];
    const overview = buildFleetOverview({ workspaceId: WS, projectId: PROJ, tasks, now: NOW });
    expect(overview.stats.totalLanes).toBe(1);
    expect(overview.active.flatMap((group) => group.lanes.map((lane) => lane.taskId))).toEqual(["t1"]);
  });

  it("caps settled fleets at settledLimit but reports the full count in stats", () => {
    const tasks = Array.from({ length: 5 }, (_, index) =>
      makeTask({
        id: `t${index}`,
        status: "succeeded",
        completedAt: isoMinutesBefore(10 + index)
      })
    );
    const overview = buildFleetOverview({ workspaceId: WS, projectId: PROJ, tasks, now: NOW, settledLimit: 2 });
    expect(overview.settled).toHaveLength(2);
    expect(overview.stats.settledFleets).toBe(5);
    // Most recently completed first.
    expect(overview.settled[0]!.lanes[0]!.taskId).toBe("t0");
  });

  it("orders active fleets by most recent activity", () => {
    const tasks = [
      makeTask({ id: "stale", updatedAt: isoMinutesBefore(50) }),
      makeTask({ id: "busy", updatedAt: isoMinutesBefore(1) })
    ];
    const overview = buildFleetOverview({ workspaceId: WS, projectId: PROJ, tasks, now: NOW });
    expect(overview.active.map((group) => group.lanes[0]!.taskId)).toEqual(["busy", "stale"]);
  });
});

describe("findFleetGroup", () => {
  it("finds settled groups beyond the default cap and returns undefined for unknown keys", () => {
    const tasks = [makeTask({ id: "t1", status: "succeeded", completedAt: isoMinutesBefore(10) })];
    const found = findFleetGroup({ workspaceId: WS, projectId: PROJ, tasks, now: NOW, key: "task:t1" });
    expect(found?.kind).toBe("solo");
    expect(found?.lanes[0]!.taskId).toBe("t1");
    expect(findFleetGroup({ workspaceId: WS, projectId: PROJ, tasks, now: NOW, key: "task:missing" })).toBeUndefined();
  });
});

describe("computeFleetHygiene", () => {
  it("reports zero totals on an empty dataset", () => {
    const report = computeFleetHygiene({ workspaceId: WS, projectId: PROJ, tasks: [], now: NOW });
    expect(report.staleHours).toBe(DEFAULT_FLEET_STALE_HOURS);
    expect(report.totals).toEqual({
      runs: 0,
      openRuns: 0,
      tasks: 0,
      openTasks: 0,
      lanes: 0,
      openLanes: 0,
      pendingQuestions: 0,
      expiredPendingQuestions: 0,
      recordedEvents: 0
    });
    expect(report.candidates).toEqual([]);
    expect(report.heaviestRuns).toEqual([]);
  });

  it("flags a non-terminal run whose tasks are all terminal as a stale run", () => {
    const runs = [makeRun({ id: "run_1", status: "running", title: "Never settled" })];
    const tasks = [makeTask({ id: "t1", runId: "run_1", status: "succeeded" })];
    const report = computeFleetHygiene({ workspaceId: WS, projectId: PROJ, tasks, runs, now: NOW });
    const candidate = report.candidates.find((item) => item.kind === "stale-run");
    expect(candidate?.runId).toBe("run_1");
    expect(candidate?.reason).toMatch(/all 1 task\(s\) are terminal/);
  });

  it("flags a taskless run as stale only past the threshold", () => {
    const fresh = makeRun({ id: "run_fresh", updatedAt: isoMinutesBefore(60) });
    const old = makeRun({ id: "run_old", updatedAt: isoMinutesBefore(60 * 30) });
    const report = computeFleetHygiene({ workspaceId: WS, projectId: PROJ, tasks: [], runs: [fresh, old], now: NOW, staleHours: 24 });
    const staleIds = report.candidates.filter((item) => item.kind === "stale-run").map((item) => item.runId);
    expect(staleIds).toEqual(["run_old"]);
    expect(report.candidates[0]!.ageHours).toBe(30);
  });

  it("flags orphan lanes (live lane on a terminal run) and stuck lanes (quiet past threshold)", () => {
    const runs = [makeRun({ id: "run_done", status: "succeeded" })];
    const tasks = [
      makeTask({ id: "orphan", runId: "run_done", status: "running" }),
      makeTask({ id: "stuck", status: "waiting_agent", updatedAt: isoMinutesBefore(60 * 48) }),
      makeTask({ id: "healthy", status: "running", updatedAt: isoMinutesBefore(1) })
    ];
    const report = computeFleetHygiene({ workspaceId: WS, projectId: PROJ, tasks, runs, now: NOW, staleHours: 24 });
    const kindsById = new Map(report.candidates.map((item) => [item.id, item.kind]));
    expect(kindsById.get("orphan")).toBe("orphan-lane");
    expect(kindsById.get("stuck")).toBe("stuck-lane");
    expect(kindsById.has("healthy")).toBe(false);
  });

  it("flags pending questions past their TTL and counts live ones separately", () => {
    const messages = [
      makeQuestion({ id: "q_live", taskId: "t1" }),
      makeQuestion({ id: "q_expired", taskId: "t1", expiresAt: isoMinutesBefore(120), proposedDefault: "yes" })
    ];
    const report = computeFleetHygiene({ workspaceId: WS, projectId: PROJ, tasks: [], messages, now: NOW });
    expect(report.totals.pendingQuestions).toBe(1);
    expect(report.totals.expiredPendingQuestions).toBe(1);
    const candidate = report.candidates.find((item) => item.kind === "expired-question");
    expect(candidate?.id).toBe("q_expired");
    expect(candidate?.ageHours).toBe(2);
  });

  it("sums recorded events from run.lastSequence and ranks the heaviest runs", () => {
    const runs = [
      makeRun({ id: "run_a", lastSequence: 10 }),
      makeRun({ id: "run_b", lastSequence: 250 }),
      makeRun({ id: "run_c", lastSequence: 0 })
    ];
    const report = computeFleetHygiene({ workspaceId: WS, projectId: PROJ, tasks: [], runs, now: NOW });
    expect(report.totals.recordedEvents).toBe(260);
    expect(report.heaviestRuns.map((run) => run.runId)).toEqual(["run_b", "run_a"]);
    expect(report.heaviestRuns[0]!.eventCount).toBe(250);
  });

  it("sorts candidates oldest first", () => {
    const tasks = [
      makeTask({ id: "older", status: "running", updatedAt: isoMinutesBefore(60 * 72) }),
      makeTask({ id: "newer", status: "running", updatedAt: isoMinutesBefore(60 * 30) })
    ];
    const report = computeFleetHygiene({ workspaceId: WS, projectId: PROJ, tasks, now: NOW, staleHours: 24 });
    expect(report.candidates.map((item) => item.id)).toEqual(["older", "newer"]);
  });
});

describe("fleet view over the real delegation path", () => {
  const scope = {
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    surface: "codex" as const
  };

  it("projects a delegateBatch fan-out, mid-flight questions, and completion settling end-to-end", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const t0 = "2026-06-12T08:00:00.000Z";
    const batch = store.delegateBatch({
      ...scope,
      now: t0,
      items: [
        { instructions: "Port the secrets module", providerAdapter: "codex/gpt-5.5/high", assignedSurface: "codex", laneClaims: ["packages/core/src/secrets.ts"] },
        { instructions: "Port the encryption module", providerAdapter: "codex/gpt-5.5/medium", assignedSurface: "codex" }
      ]
    });

    const overviewInput = () => {
      const dataset = store.snapshot();
      return {
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        tasks: dataset.workflowTasks,
        delegations: dataset.delegationRecords,
        messages: dataset.delegationMessages,
        runs: dataset.runs,
        now: "2026-06-12T09:00:00.000Z"
      };
    };

    const key = `fanout:${batch.fanOutGroupId}`;
    let fleet = findFleetGroup({ ...overviewInput(), key });
    expect(fleet).toBeDefined();
    expect(fleet!.kind).toBe("fan-out");
    expect(fleet!.status).toBe("live");
    expect(fleet!.laneCount).toBe(2);
    expect(fleet!.runId).toBe(batch.parentRun.id);
    // Batch children share one createdAt, so lane order tie-breaks on adapter deterministically
    expect([...fleet!.adapters]).toEqual(["codex/gpt-5.5/high", "codex/gpt-5.5/medium"]);

    const firstTask = batch.items[0]!.task;
    store.askDelegationQuestion({
      ...scope,
      taskId: firstTask.id,
      body: "Keep the legacy keyring shim?",
      options: ["yes", "no"],
      proposedDefault: "no",
      now: "2026-06-12T08:30:00.000Z"
    });
    fleet = findFleetGroup({ ...overviewInput(), key });
    expect(fleet!.pendingQuestions).toBe(1);

    for (const item of batch.items) {
      store.completeWorkflowTask({
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        actorId: scope.actorId,
        taskId: item.task.id,
        status: "succeeded",
        now: "2026-06-12T10:00:00.000Z"
      });
    }
    fleet = findFleetGroup({ ...overviewInput(), key });
    expect(fleet!.status).toBe("settled");
    expect(fleet!.outcome).toBe("succeeded");
    expect(fleet!.successRate).toBe(1);
    expect(fleet!.lanes.every((lane) => lane.terminal)).toBe(true);
  });

  it("surfaces fleet lane roles and verifier readiness in the read model", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const batch = store.delegateBatch({
      ...scope,
      now: "2026-06-12T08:00:00.000Z",
      items: [
        {
          instructions: "Implement the fleet read model.",
          laneRole: "executor",
          laneClaims: ["packages/core/src/fleet.ts"]
        },
        {
          instructions: "Review the fleet read model.",
          laneRole: "code-reviewer"
        }
      ]
    });
    const [executor, reviewer] = batch.items;
    const key = `fanout:${batch.fanOutGroupId}`;
    const overviewInput = () => {
      const dataset = store.snapshot();
      return {
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        tasks: dataset.workflowTasks,
        delegations: dataset.delegationRecords,
        messages: dataset.delegationMessages,
        runs: dataset.runs,
        now: "2026-06-12T09:00:00.000Z"
      };
    };

    let fleet = findFleetGroup({ ...overviewInput(), key })!;
    expect(fleet.lanes.find((lane) => lane.taskId === executor!.task.id)).toMatchObject({
      laneRole: "executor",
      fleetCategory: "standard",
      readOnly: false,
      externalVerifierRequired: true
    });
    expect(fleet.lanes.find((lane) => lane.taskId === reviewer!.task.id)).toMatchObject({
      laneRole: "code-reviewer",
      fleetCategory: "gate",
      readOnly: true,
      externalVerifierRequired: false
    });
    expect(fleet.fleetVerification).toMatchObject({
      required: false,
      ready: true,
      requiredExecutorTaskIds: []
    });

    store.completeWorkflowTask({
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      actorId: scope.actorId,
      taskId: executor!.task.id,
      status: "succeeded",
      safeResult: {
        summary: "implemented",
        commands: ["pnpm --filter @serai/core test -- fleet.test.ts"],
        touchedFiles: ["packages/core/src/fleet.ts"],
        diagnostics: [
          {
            command: "pnpm --filter @serai/core typecheck",
            scope: "packages/core/src/fleet.ts",
            status: "passed",
            evidenceRef: "packages/core/test/fleet.test.ts"
          }
        ],
        evidenceRefs: ["packages/core/test/fleet.test.ts"],
        verificationStatus: "passed"
      },
      now: "2026-06-12T09:15:00.000Z"
    });

    fleet = findFleetGroup({ ...overviewInput(), key })!;
    expect(fleet.fleetVerification).toMatchObject({
      required: true,
      ready: false,
      requiredExecutorTaskIds: [executor!.task.id],
      unverifiedExecutorTaskIds: [executor!.task.id]
    });

    store.completeWorkflowTask({
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      actorId: scope.actorId,
      taskId: reviewer!.task.id,
      status: "succeeded",
      safeResult: {
        summary: "reviewed",
        reviewDecision: "approve",
        findings: ["no blocking issues"],
        reviewedTaskIds: [executor!.task.id],
        reviewedHeads: { [executor!.task.id]: "a".repeat(40) },
        evidenceRefs: ["packages/core/test/fleet.test.ts"]
      },
      now: "2026-06-12T09:30:00.000Z"
    });

    fleet = findFleetGroup({ ...overviewInput(), key })!;
    expect(fleet.fleetVerification).toMatchObject({
      required: true,
      ready: true,
      approvedVerifierTaskIds: [reviewer!.task.id],
      unverifiedExecutorTaskIds: []
    });
  });
});

it("projects exact scoped question packs on fleet groups while keeping every lane/message count", () => {
  const tasks = [makeTask({ id: "root", version: 1, fanOutGroupId: "pack" }), makeTask({ id: "peer", fanOutGroupId: "pack" })];
  const decisionRoot = { workspaceId: WS, projectId: PROJ, kind: "workflow-task", id: "root", version: 1 };
  const messages = tasks.map((task) => makeQuestion({ id: `q_${task.id}`, taskId: task.id, blocking: true, metadata: { decisionRoot } }));
  const questionPacks = buildQuestionPacks({ workspaceId: WS, projectId: PROJ, visibleTasks: tasks, messages, now: NOW });
  const result = buildFleetOverview({ workspaceId: WS, projectId: PROJ, tasks, messages, questionPacks, now: NOW });
  expect(result.active[0]?.pendingQuestions).toBe(2);
  expect(result.active[0]?.questionPacks).toMatchObject([{ messageIds: ["q_peer", "q_root"], directlyBlockedTaskIds: ["peer", "root"], coverage: { messages: "unknown", dependencies: "unknown" } }]);
});

it("keeps raw dialogue out of count-only fleet projections until visible packs are explicitly supplied", () => {
  const tasks = [makeTask({ id: "private_lane" })];
  const messages = [makeQuestion({ id: "private_question", taskId: "private_lane", body: "PRIVATE_DIALOGUE_COUNTEREXAMPLE" })];
  const overview = buildFleetOverview({ workspaceId: WS, projectId: PROJ, tasks, messages, now: NOW });
  expect(overview.stats.pendingQuestions).toBe(1);
  expect(overview.active[0]?.questionPacks).toBeUndefined();
  expect(JSON.stringify(overview)).not.toContain("PRIVATE_DIALOGUE_COUNTEREXAMPLE");
});

it("guarantees deterministic group sorting in buildFleetOverview even with identical timestamps", () => {
  const taskA = makeTask({ id: "tA", updatedAt: NOW });
  const taskB = makeTask({ id: "tB", updatedAt: NOW });
  const runA = makeRun({ id: "rA", updatedAt: NOW });
  const runB = makeRun({ id: "rB", updatedAt: NOW });

  const overview1 = buildFleetOverview({
    workspaceId: WS,
    projectId: PROJ,
    tasks: [taskA, taskB],
    runs: [runA, runB],
    now: NOW
  });

  const overview2 = buildFleetOverview({
    workspaceId: WS,
    projectId: PROJ,
    tasks: [taskB, taskA],
    runs: [runB, runA],
    now: NOW
  });

  expect(overview1.active.map((g) => g.key)).toEqual(overview2.active.map((g) => g.key));
});

it("prevents NaN ageHours on an orphan lane with an invalid now timestamp", () => {
  const task = makeTask({ id: "t1", runId: "r1" });
  const run = makeRun({ id: "r1", status: "succeeded" });
  const report = computeFleetHygiene({
    now: "invalid-now-timestamp",
    workspaceId: WS,
    projectId: PROJ,
    tasks: [task],
    runs: [run]
  });

  expect(report.candidates).toHaveLength(1);
  expect(report.candidates[0]).toMatchObject({ kind: "orphan-lane", taskId: task.id, runId: run.id, ageHours: 0 });
});
