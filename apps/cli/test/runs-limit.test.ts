import { describe, expect, it } from "vitest";
import { createDemoDataset, InMemoryHubStore } from "@serai/core";
import { handleRunsCommand } from "../src/handlers/runs.js";
import type { WorkflowSchedule, WorkflowTask } from "@serai/core";

const WS = "ws_demo";
const ACTOR = "agent_codex";

describe("runs CLI flags without --limit", () => {
  it.each([undefined, NaN, Infinity])("preserves schedules and tasks for an omitted or nonfinite limit %s", async (limit) => {
    const dataset = createDemoDataset();
    const schedule: WorkflowSchedule = {
      id: "00000000-0000-4000-8000-000000000010",
      workspaceId: WS,
      scope: "global",
      name: "daily-sync",
      intervalMinutes: 60,
      actorId: ACTOR,
      surface: "codex",
      status: "active",
      targetKind: "tool",
      targetToolName: "github.push_branch",
      nextRunAt: "2026-06-12T12:00:00Z",
      createdBy: ACTOR,
      createdAt: "2026-06-12T10:00:00Z",
      updatedAt: "2026-06-12T10:00:00Z"
    };

    const task: WorkflowTask = {
      id: "00000000-0000-4000-8000-000000000020",
      workspaceId: WS,
      scope: "global",
      actorId: ACTOR,
      kind: "manual",
      runId: "00000000-0000-4000-8000-000000000030",
      title: "Task 1",
      status: "running",
      safeInput: {},
      sourceReceiptIds: [],
      createdAt: "2026-06-12T10:00:00Z",
      updatedAt: "2026-06-12T10:00:00Z"
    };

    dataset.workflowSchedules = [schedule];
    dataset.workflowTasks = [task];
    const runtimeStore = new InMemoryHubStore(dataset);

    const result = await handleRunsCommand({
      command: "schedules",
      flags: { limit },
      runtimeStore,
      workspaceId: WS,
      actorId: ACTOR,
      argv: [],
      invokeGovernedTool: async () => ({}),
      withDoctorHubRoundTrip: async (w) => w
    }) as { schedules: unknown[]; tasks: unknown[] };

    expect(result.schedules.length).toBe(1);
    expect(result.tasks.length).toBe(1);
  });

  it("refuses negative infinity as a negative --limit", async () => {
    await expect(handleRunsCommand({
      command: "schedules",
      flags: { limit: Number.NEGATIVE_INFINITY },
      runtimeStore: new InMemoryHubStore(createDemoDataset()),
      workspaceId: WS,
      actorId: ACTOR,
      argv: [],
      invokeGovernedTool: async () => ({}),
      withDoctorHubRoundTrip: async (w) => w
    })).rejects.toThrow(/^schedules-list --limit must be a non-negative integer\.$/);
  });
});
