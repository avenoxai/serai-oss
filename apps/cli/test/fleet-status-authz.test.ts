import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDemoDataset, InMemoryHubStore } from "@serai/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { handleDelegationCommand } from "../src/handlers/delegation.js";

// `hub fleet status` projects lane task state; like `hub_fleet_lane_status` it must drop the task
// of a lane the asking actor cannot read (not the creator, not the assignee, not owner/admin).
describe("fleet status task readership", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "serai-fleet-status-authz-"));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  const statusFor = async (actorId: string, verbose = false): Promise<{ lanes: Array<Record<string, unknown>> }> => {
    const manifestPath = join(tempDir, "manifest.json");
    writeFileSync(manifestPath, JSON.stringify({
      schemaVersion: 1,
      kind: "serai-fleet-manifest",
      createdAt: "2026-07-16T10:00:00.000Z",
      updatedAt: "2026-07-16T10:00:00.000Z",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      surface: "codex",
      profile: "laptop_safe",
      resourceBudget: {},
      plan: { kind: "fleet-supervisor-plan.v1", generatedAt: "2026-07-16T10:00:00.000Z", laneCount: 1, waves: [], warnings: [] },
      lanes: [{
        index: 0, laneId: "lane-a", taskId: "task-a", baseCommit: "abc123", worktreePath: tempDir, setupCommands: [],
        spawnCommand: "true", prompt: "p", model: "gpt-5.6-sol", tier: "high", staggerOffsetMs: 0, title: "lane-a",
        laneClaims: [], env: {}, status: "planned", respawnCount: 0
      }]
    }), "utf8");
    const dataset = createDemoDataset();
    dataset.workflowTasks.push({
      id: "task-a",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      kind: "delegation",
      status: "succeeded",
      title: "lane task",
      actorId: "agent_codex",
      assignedActorId: "agent_codex",
      safeInput: {},
      safeResult: { summary: "PRIVATE LANE SUMMARY" },
      sourceReceiptIds: [],
      resultReceiptId: "receipt-task-a",
      createdAt: "2026-07-16T10:00:00.000Z",
      updatedAt: "2026-07-16T10:00:03.000Z"
    });
    return await handleDelegationCommand({
      command: "fleet:status",
      flags: { manifest: manifestPath, surface: "codex", verbose },
      runtimeStore: new InMemoryHubStore(dataset),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId,
      argv: ["node", "hub", "fleet", "status"],
      flushRuntimeStore: async () => {},
      refreshRuntimeStoreForPoll: async () => {}
    }) as { lanes: Array<Record<string, unknown>> };
  };

  it.each([false, true])("omits private task data even with verbose=%s and keeps it for the assignee", async (verbose) => {
    const owner = await statusFor("agent_codex", verbose);
    expect(owner.lanes[0]).toMatchObject({ taskStatus: "succeeded", resultReceiptId: "receipt-task-a" });
    expect(JSON.stringify(owner)).toContain("PRIVATE LANE SUMMARY");

    const stranger = await statusFor("agent_readonly", verbose);
    expect(stranger.lanes[0]).not.toHaveProperty("taskStatus");
    expect(stranger.lanes[0]).not.toHaveProperty("resultReceiptId");
    expect(stranger.lanes[0]).not.toHaveProperty("safeResult");
    expect(JSON.stringify(stranger)).not.toContain("PRIVATE LANE SUMMARY");
  });
});
