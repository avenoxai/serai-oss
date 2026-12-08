import { describe, expect, it } from "vitest";
import type { WorkflowSchedule } from "@serai/core";
import { scheduleTargetLabel } from "../../app/app/automations/schedule-target.js";

function schedule(overrides: Partial<WorkflowSchedule>): WorkflowSchedule {
  return {
    id: "schedule_test",
    workspaceId: "workspace_test",
    name: "Test schedule",
    status: "active",
    cadenceKind: "interval",
    intervalMinutes: 60,
    targetKind: "tool",
    targetToolName: "hub.get_context",
    nextRunAt: "2026-07-11T00:00:00.000Z",
    createdAt: "2026-07-11T00:00:00.000Z",
    updatedAt: "2026-07-11T00:00:00.000Z",
    ...overrides
  } as WorkflowSchedule;
}

describe("automations schedule target labels", () => {
  it("shows operation targets added by the operations layer", () => {
    expect(
      scheduleTargetLabel(
        schedule({
          targetKind: "operation",
          targetToolName: undefined,
          targetOperationId: "operation_release_review"
        })
      )
    ).toBe("operation_release_review");
  });

  it("keeps existing explicit recipe and tool targets readable", () => {
    expect(scheduleTargetLabel(schedule({ targetKind: "tool", targetToolName: "hub.get_context" }))).toBe(
      "hub.get_context"
    );
    expect(
      scheduleTargetLabel(
        schedule({ targetKind: "recipe", targetToolName: undefined, targetRecipeSlug: "release-review" })
      )
    ).toBe("release-review");
  });

  it("uses honest labels for targetless system schedules instead of rendering undefined", () => {
    expect(scheduleTargetLabel(schedule({ targetKind: "gardener", targetToolName: undefined }))).toBe(
      "workspace gardener pass"
    );
    expect(scheduleTargetLabel(schedule({ targetKind: "metric-snapshot", targetToolName: undefined }))).toBe(
      "workspace metric snapshot"
    );
  });
});
