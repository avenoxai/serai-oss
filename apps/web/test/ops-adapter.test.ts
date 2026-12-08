import { describe, expect, it } from "vitest";
import { createDemoDataset } from "@serai/core";
import { buildLocalOpsStatus } from "../app/api/ops-status/adapter";
import { navAreas, resolveActiveNav } from "../lib/nav";

describe("local OpsStatusRow adapter", () => {
  it("always returns the exact six-row contract in lane-7 order", async () => {
    const dataset = createDemoDataset();
    dataset.workflowSchedules = [];
    dataset.workflowTasks = [];
    dataset.delegationRecords = [];
    dataset.delegationMessages = [];
    dataset.runs = [];
    dataset.receipts = [];
    dataset.retrievalReceipts = [];
    const workspaceId = dataset.workspaces[0]!.id;
    const projectId = dataset.projects.find((project) => project.workspaceId === workspaceId)?.id;

    const rows = await buildLocalOpsStatus({ snapshot: () => dataset }, {
      workspaceId,
      projectId,
      now: "2026-07-16T12:00:00.000Z"
    });

    expect(rows.map((row) => row.key)).toEqual([
      "serving",
      "supabase",
      "sync",
      "scheduler-janitor",
      "fleets",
      "dependencies"
    ]);
    for (const row of rows) {
      expect(Object.keys(row).sort()).toEqual([
        "drilldown",
        "key",
        "lastGoodAt",
        "reason",
        "signalAgeMs",
        "status"
      ]);
    }
    expect(rows.find((row) => row.key === "sync")?.status).toBe("unknown");
    expect(rows.find((row) => row.key === "dependencies")?.status).toBe("unknown");
    expect(rows.find((row) => row.key === "fleets")?.status).toBe("green");
  });

  it("marks a three-tick scheduler miss red while keeping absent sync unknown", async () => {
    const dataset = createDemoDataset();
    const workspaceId = dataset.workspaces[0]!.id;
    const projectId = dataset.projects.find((project) => project.workspaceId === workspaceId)?.id;
    dataset.workflowSchedules = [{
      id: "schedule_overdue",
      workspaceId,
      projectId,
      scope: "project",
      name: "five minute watchdog",
      actorId: dataset.actors[0]!.id,
      surface: "codex",
      status: "active",
      targetKind: "workflow",
      targetWorkflowId: "workflow_test",
      intervalMinutes: 5,
      nextRunAt: "2026-07-16T11:40:00.000Z",
      createdBy: dataset.actors[0]!.id,
      createdAt: "2026-07-16T10:00:00.000Z",
      updatedAt: "2026-07-16T10:00:00.000Z"
    }];

    const rows = await buildLocalOpsStatus({ snapshot: () => dataset }, {
      workspaceId,
      projectId,
      now: "2026-07-16T12:00:00.000Z"
    });

    expect(rows.find((row) => row.key === "scheduler-janitor")).toEqual(expect.objectContaining({
      status: "red",
      reason: "An active schedule missed at least three expected ticks."
    }));
    expect(rows.find((row) => row.key === "sync")?.status).toBe("unknown");
  });

  it("appends Ops as the final Command Center facet", () => {
    const commandCenter = navAreas.find((area) => area.id === "command-center")!;
    expect(commandCenter.children.at(-1)).toEqual(expect.objectContaining({ label: "Ops", href: "/ops" }));
    expect(resolveActiveNav("/app/ops")?.leaf?.label).toBe("Ops");
  });
});
