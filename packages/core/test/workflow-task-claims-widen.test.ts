import { describe, expect, it } from "vitest";
import { createDemoDataset } from "../src/fixtures.js";
import { InMemoryHubStore } from "../src/store.js";

// `hub task claims-widen` core mutation (widenWorkflowTaskLaneClaimsOnStore): the write path
// behind the lane-claim guard's "ask the orchestrator to widen the lane claim" remedy.
// Orchestrator-gated, receipted (WORM), path-validated, sibling-overlap-checked.

const WS = "ws_demo";
const PROJECT = "proj_serai";
const ORCHESTRATOR = "agent_codex";
const now = "2026-07-18T12:00:00.000Z";

function newStore(): InMemoryHubStore {
  return new InMemoryHubStore(createDemoDataset());
}

function delegateLane(store: InMemoryHubStore, overrides: Record<string, unknown> = {}) {
  return store.delegateTask({
    workspaceId: WS,
    projectId: PROJECT,
    actorId: ORCHESTRATOR,
    surface: "codex",
    instructions: "Implement the fleet lane under claim.",
    laneRole: "executor",
    laneClaims: ["packages/core/src/fleet-lanes.ts"],
    assignedActorId: "agent_worker_0",
    ...overrides
  });
}

describe("widenWorkflowTaskLaneClaims", () => {
  it("appends validated claims to a live task, bumps version, and emits a WORM receipt", () => {
    const store = newStore();
    const delegated = delegateLane(store, { idempotencyKey: "widen-happy" });
    const receiptsBefore = store.snapshot().receipts.length;

    const result = store.widenWorkflowTaskLaneClaims({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ORCHESTRATOR,
      taskId: delegated.task.id,
      addClaims: ["packages/core/test/fleet-lanes.test.ts", "docs/notes/./fleet.md"],
      now
    });

    expect(result.task.laneClaims).toEqual([
      "docs/notes/fleet.md",
      "packages/core/src/fleet-lanes.ts",
      "packages/core/test/fleet-lanes.test.ts"
    ]);
    expect(result.task.version).toBe((delegated.task.version ?? 1) + 1);
    expect(result.task.updatedAt).toBe(now);
    // WORM receipt: appended (not mutated in place), carries before/after claims for audit.
    expect(store.snapshot().receipts.length).toBe(receiptsBefore + 1);
    expect(result.receipt.toolName).toBe("hub_widen_workflow_task_lane_claims");
    expect(result.receipt.status).toBe("executed");
    expect(result.receipt.metadata).toMatchObject({
      taskId: delegated.task.id,
      previousClaims: ["packages/core/src/fleet-lanes.ts"],
      addedClaims: ["packages/core/test/fleet-lanes.test.ts", "docs/notes/fleet.md"],
      allowOverlap: false
    });
    // The receipt joins the task's provenance chain.
    expect(result.task.sourceReceiptIds).toContain(result.receipt.id);
    // Durable row actually updated through the standard repository path.
    expect(store.readWorkflowTask({ workspaceId: WS, projectId: PROJECT, taskId: delegated.task.id })?.laneClaims)
      .toEqual(result.task.laneClaims);
  });

  it("mirrors the widened claims onto the delegation record", () => {
    const store = newStore();
    const delegated = delegateLane(store, { idempotencyKey: "widen-mirror" });

    const result = store.widenWorkflowTaskLaneClaims({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ORCHESTRATOR,
      taskId: delegated.task.id,
      addClaims: ["packages/core/test/fleet-lanes.test.ts"],
      now
    });

    const delegation = store.snapshot().delegationRecords.find((item) => item.taskId === delegated.task.id);
    expect(delegation?.laneClaims).toEqual(result.task.laneClaims);
  });

  it("rejects widening a terminal task", () => {
    const store = newStore();
    const delegated = delegateLane(store, { idempotencyKey: "widen-terminal" });
    store.cancelWorkflowTask({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ORCHESTRATOR,
      taskId: delegated.task.id,
      reason: "test teardown"
    });

    expect(() =>
      store.widenWorkflowTaskLaneClaims({
        workspaceId: WS,
        projectId: PROJECT,
        actorId: ORCHESTRATOR,
        taskId: delegated.task.id,
        addClaims: ["packages/core/test/fleet-lanes.test.ts"]
      })
    ).toThrow(/is already cancelled; lane claims cannot be widened on a terminal task/);
  });

  it("rejects the assigned delegate widening its own lane (orchestrator-gated)", () => {
    const store = newStore();
    const delegated = delegateLane(store, { idempotencyKey: "widen-authz" });

    expect(() =>
      store.widenWorkflowTaskLaneClaims({
        workspaceId: WS,
        projectId: PROJECT,
        actorId: "agent_worker_0",
        taskId: delegated.task.id,
        addClaims: ["packages/core/test/fleet-lanes.test.ts"]
      })
    ).toThrow(/can only be widened by its orchestrator .* ask the orchestrator to widen the lane claim/);
  });

  it.each([
    ["/etc/passwd", /is absolute; lane claims must be repo-relative/],
    ["../outside/file.ts", /escapes the repository root/],
    ["a/../../escape.ts", /escapes the repository root/],
    ["   ", /requires non-empty --add paths/]
  ])("rejects escape path %s", (path, message) => {
    const store = newStore();
    const delegated = delegateLane(store, { idempotencyKey: `widen-escape-${path.trim() || "blank"}` });

    expect(() =>
      store.widenWorkflowTaskLaneClaims({
        workspaceId: WS,
        projectId: PROJECT,
        actorId: ORCHESTRATOR,
        taskId: delegated.task.id,
        addClaims: [path]
      })
    ).toThrow(message);
  });

  it("rejects an overlap with a writable sibling lane in the same fan-out group", () => {
    const store = newStore();
    const batch = store.delegateBatch({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ORCHESTRATOR,
      surface: "codex",
      items: [
        { instructions: "Implement core fleet logic", laneRole: "executor", laneClaims: ["packages/core/src/fleet-lanes.ts"] },
        { instructions: "Implement CLI coverage", laneRole: "executor", laneClaims: ["apps/cli/test/cli.test.ts"] }
      ],
      now
    });
    const [first, second] = batch.items;

    expect(() =>
      store.widenWorkflowTaskLaneClaims({
        workspaceId: WS,
        projectId: PROJECT,
        actorId: ORCHESTRATOR,
        taskId: first!.task.id,
        addClaims: ["apps/cli/test/**"]
      })
    ).toThrow(new RegExp(`claims-widen would overlap sibling lane ${second!.task.id} \\(apps/cli/test/cli\\.test\\.ts\\) with apps/cli/test/\\*\\* in fan-out group ${batch.fanOutGroupId}`));

    // Nothing persisted on the failed widen.
    expect(store.readWorkflowTask({ workspaceId: WS, projectId: PROJECT, taskId: first!.task.id })?.laneClaims)
      .toEqual(["packages/core/src/fleet-lanes.ts"]);
  });

  it("rejects a widen whose claim differs from a sibling lane's only in letter case", () => {
    const store = newStore();
    const batch = store.delegateBatch({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ORCHESTRATOR,
      surface: "codex",
      items: [
        { instructions: "Implement core fleet logic", laneRole: "executor", laneClaims: ["packages/core/src/fleet-lanes.ts"] },
        { instructions: "Implement CLI coverage", laneRole: "executor", laneClaims: ["apps/cli/test/**"] }
      ],
      now
    });
    const [first, second] = batch.items;

    expect(() =>
      store.widenWorkflowTaskLaneClaims({
        workspaceId: WS,
        projectId: PROJECT,
        actorId: ORCHESTRATOR,
        taskId: first!.task.id,
        addClaims: ["Apps/CLI/Test/**"]
      })
    ).toThrow(new RegExp(`claims-widen would overlap sibling lane ${second!.task.id} \\(apps/cli/test/\\*\\*\\) with Apps/CLI/Test/\\*\\* in fan-out group ${batch.fanOutGroupId}`));

    expect(store.readWorkflowTask({ workspaceId: WS, projectId: PROJECT, taskId: first!.task.id })?.laneClaims)
      .toEqual(["packages/core/src/fleet-lanes.ts"]);
  });

  it("permits the sibling overlap with --allowOverlap and a reason, recording the claim policy", () => {
    const store = newStore();
    const batch = store.delegateBatch({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ORCHESTRATOR,
      surface: "codex",
      items: [
        { instructions: "Implement core fleet logic", laneRole: "executor", laneClaims: ["packages/core/src/fleet-lanes.ts"] },
        { instructions: "Implement CLI coverage", laneRole: "executor", laneClaims: ["apps/cli/test/cli.test.ts"] }
      ],
      now
    });
    const first = batch.items[0]!;

    const result = store.widenWorkflowTaskLaneClaims({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ORCHESTRATOR,
      taskId: first.task.id,
      addClaims: ["apps/cli/test/**"],
      allowOverlap: true,
      reason: "shared test sweep, sequenced after lane 2",
      now
    });

    expect(result.task.laneClaims).toContain("apps/cli/test/**");
    expect(result.task.metadata?.fleetClaimPolicy).toMatchObject({
      allowOverlap: true,
      reason: "shared test sweep, sequenced after lane 2"
    });
    expect(result.receipt.metadata).toMatchObject({ allowOverlap: true, reason: "shared test sweep, sequenced after lane 2" });
  });

  it("requires a reason when --allowOverlap is set", () => {
    const store = newStore();
    const delegated = delegateLane(store, { idempotencyKey: "widen-overlap-reason" });

    expect(() =>
      store.widenWorkflowTaskLaneClaims({
        workspaceId: WS,
        projectId: PROJECT,
        actorId: ORCHESTRATOR,
        taskId: delegated.task.id,
        addClaims: ["packages/core/test/fleet-lanes.test.ts"],
        allowOverlap: true
      })
    ).toThrow(/--allowOverlap requires a --reason/);
  });

  it("rejects a no-op widen (claims already present)", () => {
    const store = newStore();
    const delegated = delegateLane(store, { idempotencyKey: "widen-noop" });

    expect(() =>
      store.widenWorkflowTaskLaneClaims({
        workspaceId: WS,
        projectId: PROJECT,
        actorId: ORCHESTRATOR,
        taskId: delegated.task.id,
        addClaims: ["packages/core/src/fleet-lanes.ts"]
      })
    ).toThrow(/already claims packages\/core\/src\/fleet-lanes\.ts; nothing to widen/);
  });

  it("throws for an unknown task id", () => {
    const store = newStore();
    expect(() =>
      store.widenWorkflowTaskLaneClaims({
        workspaceId: WS,
        projectId: PROJECT,
        actorId: ORCHESTRATOR,
        taskId: "task_does_not_exist",
        addClaims: ["packages/core/src/fleet-lanes.ts"]
      })
    ).toThrow(/Workflow task task_does_not_exist not found in scope/);
  });
});
