import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { FleetGroup, FleetLane, FleetOverview } from "@serai/core";
import { FleetBoard } from "../app/app/fleet/fleet-board";
import { FleetHistory } from "../app/app/fleet/fleet-history";

const executorLane: FleetLane = {
  taskId: "task_executor_verified_123456",
  runId: "run_verified",
  title: "Implement verified fleet surface",
  status: "succeeded",
  terminal: true,
  assignedSurface: "codex",
  providerAdapter: { raw: "codex/gpt-5.5/high", provider: "codex", model: "gpt-5.5", effort: "high" },
  laneRole: "executor",
  fleetCategory: "standard",
  readOnly: false,
  externalVerifierRequired: true,
  laneClaims: ["apps/web/app/app/fleet/fleet-board.tsx"],
  pendingQuestions: 0,
  answeredQuestions: 0,
  expiredQuestions: 0,
  guidanceCount: 0,
  createdAt: "2026-06-12T08:00:00.000Z",
  startedAt: "2026-06-12T08:00:00.000Z",
  completedAt: "2026-06-12T08:30:00.000Z",
  lastActivityAt: "2026-06-12T08:30:00.000Z",
  durationMs: 1_800_000
};

const reviewerLane: FleetLane = {
  taskId: "task_reviewer_verified_123456",
  runId: "run_verified",
  title: "Review verified fleet surface",
  status: "waiting_agent",
  terminal: false,
  assignedSurface: "codex",
  providerAdapter: { raw: "codex/gpt-5.5/medium", provider: "codex", model: "gpt-5.5", effort: "medium" },
  laneRole: "code-reviewer",
  fleetCategory: "gate",
  readOnly: true,
  externalVerifierRequired: false,
  laneClaims: ["apps/web/app/app/fleet/fleet-board.tsx"],
  pendingQuestions: 0,
  answeredQuestions: 0,
  expiredQuestions: 0,
  guidanceCount: 0,
  createdAt: "2026-06-12T08:00:00.000Z",
  startedAt: "2026-06-12T08:05:00.000Z",
  lastActivityAt: "2026-06-12T08:20:00.000Z",
  quietMinutes: 10
};

function fleetGroup(overrides: Partial<FleetGroup> = {}): FleetGroup {
  return {
    key: "fanout:fog_verified",
    kind: "fan-out",
    fanOutGroupId: "fog_verified",
    runId: "run_verified",
    title: "Verified fleet surface",
    status: "live",
    lanes: [executorLane, reviewerLane],
    laneCount: 2,
    statusCounts: { succeeded: 1, waiting_agent: 1 },
    pendingQuestions: 0,
    answeredQuestions: 0,
    expiredQuestions: 0,
    guidanceCount: 0,
    quietLanes: 1,
    surfaces: ["codex"],
    adapters: ["codex/gpt-5.5/high", "codex/gpt-5.5/medium"],
    fleetVerification: {
      schemaVersion: "fleet-join-verification.v1",
      required: true,
      ready: false,
      requiredExecutorTaskIds: [executorLane.taskId],
      approvedVerifierTaskIds: [],
      rejectedVerifierTaskIds: [],
      unanchoredVerifierTaskIds: [],
      unverifiedExecutorTaskIds: [executorLane.taskId],
      verificationNotPassedTaskIds: [],
      reasonCodes: ["executor_unverified"],
      notes: ["1 successful writable fleet executor lane requires external verifier approval."]
    },
    startedAt: "2026-06-12T08:00:00.000Z",
    lastActivityAt: "2026-06-12T08:30:00.000Z",
    ...overrides
  };
}

function overview(group: FleetGroup, active = true): FleetOverview {
  return {
    generatedAt: "2026-06-12T09:00:00.000Z",
    quietAfterMinutes: 10,
    stats: {
      totalFleets: 1,
      activeFleets: active ? 1 : 0,
      settledFleets: active ? 0 : 1,
      totalLanes: 2,
      liveLanes: active ? 1 : 0,
      pendingQuestions: 0,
      quietLanes: active ? 1 : 0
    },
    active: active ? [group] : [],
    settled: active ? [] : [group]
  };
}

describe("fleet verification UI", () => {
  it("renders verifier gate state and lane role posture on active fleet cards", () => {
    const html = renderToStaticMarkup(createElement(FleetBoard, { overview: overview(fleetGroup()) }));

    expect(html).toContain("verifier pending");
    expect(html).toContain("External verifier gate");
    expect(html).toContain("Unverified");
    expect(html).toContain("task_exe");
    expect(html).toContain("executor");
    expect(html).toContain("standard");
    expect(html).toContain("write lane");
    expect(html).toContain("needs verifier");
    expect(html).toContain("code-reviewer");
    expect(html).toContain("gate");
    expect(html).toContain("read-only");
  });

  it("shows pending executor output before verifier evidence is required", () => {
    const waitingExecutor = {
      ...executorLane,
      taskId: "task_executor_running_123456",
      status: "running",
      terminal: false,
      completedAt: undefined,
      durationMs: undefined,
      lastActivityAt: "2026-06-12T08:20:00.000Z",
      quietMinutes: 1
    } satisfies FleetLane;
    const group = fleetGroup({
      lanes: [waitingExecutor, reviewerLane],
      statusCounts: { running: 1, waiting_agent: 1 },
      fleetVerification: {
        schemaVersion: "fleet-join-verification.v1",
        required: false,
        ready: true,
        requiredExecutorTaskIds: [],
        approvedVerifierTaskIds: [],
        rejectedVerifierTaskIds: [],
        unanchoredVerifierTaskIds: [],
        unverifiedExecutorTaskIds: [],
        verificationNotPassedTaskIds: [],
        reasonCodes: [],
        notes: ["No successful writable fleet executor lanes require external verifier approval."]
      }
    });
    const html = renderToStaticMarkup(createElement(FleetBoard, { overview: overview(group) }));

    expect(html).toContain("executor pending");
    expect(html).toContain("1 executor lane awaiting output before review evidence");
    expect(html).toContain("verifier after success");
    expect(html).not.toContain("verifier idle");
    expect(html).not.toContain("0 executor lanes require review evidence");
    expect(html).not.toContain("needs verifier");
  });

  it("keeps verifier readiness visible after a fleet settles", () => {
    const settled = fleetGroup({
      status: "settled",
      outcome: "succeeded",
      statusCounts: { succeeded: 2 },
      lanes: [
        { ...executorLane, status: "succeeded", terminal: true },
        { ...reviewerLane, status: "succeeded", terminal: true, completedAt: "2026-06-12T08:45:00.000Z", durationMs: 2_400_000 }
      ],
      fleetVerification: {
        schemaVersion: "fleet-join-verification.v1",
        required: true,
        ready: true,
        requiredExecutorTaskIds: [executorLane.taskId],
        approvedVerifierTaskIds: [reviewerLane.taskId],
        rejectedVerifierTaskIds: [],
        unanchoredVerifierTaskIds: [],
        unverifiedExecutorTaskIds: [],
        verificationNotPassedTaskIds: [],
        reasonCodes: [],
        notes: ["All verifier-required executor lanes have approved reviewer evidence."]
      },
      completedAt: "2026-06-12T08:45:00.000Z",
      durationMs: 2_700_000,
      successRate: 1
    });
    const html = renderToStaticMarkup(createElement(FleetHistory, { overview: overview(settled, false) }));

    expect(html).toContain("Verification");
    expect(html).toContain("verifier ready");
  });

  it("surfaces verifier approvals that lack executor-anchored evidence", () => {
    const unanchoredReviewer = {
      ...reviewerLane,
      taskId: "task_reviewer_unanchored_123456",
      status: "succeeded",
      terminal: true,
      completedAt: "2026-06-12T08:45:00.000Z",
      durationMs: 2_400_000
    } satisfies FleetLane;
    const group = fleetGroup({
      lanes: [executorLane, unanchoredReviewer],
      fleetVerification: {
        schemaVersion: "fleet-join-verification.v1",
        required: true,
        ready: false,
        requiredExecutorTaskIds: [executorLane.taskId],
        approvedVerifierTaskIds: [],
        rejectedVerifierTaskIds: [],
        unanchoredVerifierTaskIds: [unanchoredReviewer.taskId],
        unverifiedExecutorTaskIds: [executorLane.taskId],
        verificationNotPassedTaskIds: [],
        reasonCodes: ["executor_unverified"],
        notes: [
          `Verifier task(s) lacked executor-anchored evidence: ${unanchoredReviewer.taskId}.`,
          `Unverified executor task(s): ${executorLane.taskId}.`
        ]
      }
    });
    const html = renderToStaticMarkup(createElement(FleetBoard, { overview: overview(group) }));

    expect(html).toContain("verifier unanchored");
    expect(html).toContain("Unanchored");
    expect(html).toContain("task_re");
  });

  // Issue #189: an approving reviewer whose own verification failed must never read as "ready".
  it.each([
    ["an active fleet card", true],
    ["a settled fleet row", false]
  ])("shows verification-not-passed instead of ready on %s", (_label, active) => {
    const failedGate = {
      ...reviewerLane,
      taskId: "task_gate_notpassed_123456",
      status: "succeeded",
      terminal: true,
      completedAt: "2026-06-12T08:45:00.000Z",
      durationMs: 2_400_000
    } satisfies FleetLane;
    const group = fleetGroup({
      ...(active ? {} : { status: "settled", outcome: "succeeded" }),
      lanes: [{ ...executorLane, status: "succeeded", terminal: true }, failedGate],
      fleetVerification: {
        schemaVersion: "fleet-join-verification.v1",
        required: true,
        ready: false,
        requiredExecutorTaskIds: [executorLane.taskId],
        approvedVerifierTaskIds: [],
        rejectedVerifierTaskIds: [],
        unanchoredVerifierTaskIds: [],
        unverifiedExecutorTaskIds: [executorLane.taskId],
        verificationNotPassedTaskIds: [failedGate.taskId],
        reasonCodes: ["verification_not_passed", "executor_unverified"],
        notes: [
          `Verification not passed (verification_not_passed): ${failedGate.taskId}. A review approval cannot make these ready.`,
          "1 successful writable fleet executor lane(s) require external verifier approval.",
          `Unverified executor task(s): ${executorLane.taskId}.`
        ]
      }
    });
    const html = active
      ? renderToStaticMarkup(createElement(FleetBoard, { overview: overview(group) }))
      : renderToStaticMarkup(createElement(FleetHistory, { overview: overview(group, false) }));

    expect(html).toContain("verification not passed");
    expect(html).not.toContain("verifier ready");
    expect(html).not.toContain("verifier pending");
    if (active) {
      expect(html).toContain("Not passed");
      expect(html).toContain("task_gat");
      expect(html).toContain("Verification not passed (verification_not_passed)");
    }
  });
});
