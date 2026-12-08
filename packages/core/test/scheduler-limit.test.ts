import { describe, expect, it } from "vitest";
import { createDemoDataset } from "../src/fixtures.js";
import { listWorkflowSchedules } from "../src/scheduler.js";
import type { WorkflowSchedule } from "../src/types.js";

const WS = "ws_demo";

describe("listWorkflowSchedules limit handling", () => {
  it("does not truncate schedules to empty array when limit is NaN or undefined", () => {
    const dataset = createDemoDataset();
    const schedule: WorkflowSchedule = {
      id: "00000000-0000-4000-8000-000000000010",
      workspaceId: WS,
      scope: "global",
      name: "daily-sync",
      intervalMinutes: 60,
      actorId: "00000000-0000-4000-8000-000000000002",
      surface: "codex",
      status: "active",
      targetKind: "tool",
      targetToolName: "github.push_branch",
      nextRunAt: "2026-06-12T12:00:00Z",
      createdBy: "00000000-0000-4000-8000-000000000002",
      createdAt: "2026-06-12T10:00:00Z",
      updatedAt: "2026-06-12T10:00:00Z"
    };
    dataset.workflowSchedules = [schedule];

    // Call with NaN limit (produced when callers do Number(flags.limit) without checking undefined)
    const resultWithNan = listWorkflowSchedules(dataset, {
      workspaceId: WS,
      limit: Number(undefined)
    });

    // Under the bug: schedules.slice(0, NaN) evaluates to slice(0, 0) -> []
    // Expected: NaN should be treated as no limit, preserving the schedules.
    expect(resultWithNan.length).toBe(1);
    expect(resultWithNan[0]!.id).toBe(schedule.id);
    for (const limit of [undefined, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(listWorkflowSchedules(dataset, { workspaceId: WS, limit }).map((item) => item.id)).toEqual([schedule.id]);
    }
    for (const limit of [0, -1]) {
      expect(listWorkflowSchedules(dataset, { workspaceId: WS, limit })).toEqual([]);
    }
    expect(listWorkflowSchedules(dataset, { workspaceId: WS, limit: 1 }).map((item) => item.id)).toEqual([schedule.id]);
  });
});
