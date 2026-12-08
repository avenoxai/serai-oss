import { describe, expect, it } from "vitest";
import { createDemoDataset } from "../src/fixtures.js";
import { listGoalProfilesForScope } from "../src/goals.js";
import { listOperationsForScope } from "../src/operations.js";
import type { GoalProfile, OperationRecord } from "../src/types.js";

const WORKSPACE = "ws_demo";
const PROJECT = "proj_serai";
const OLD = "2026-06-01T00:00:00.000Z";
const RECENT = "2026-06-02T00:00:00.000Z";
const NEWEST = "2026-06-03T00:00:00.000Z";

function goal(id: string, status: GoalProfile["status"], updatedAt = OLD): GoalProfile {
  return {
    id, workspaceId: WORKSPACE, projectId: PROJECT, scope: "project", ownerId: "user_test",
    name: id, description: "", anchors: [], sourceWeightOverrides: {}, toolBoosts: {}, skillBoosts: {},
    status, sourceReceiptIds: [], createdAt: OLD, updatedAt
  };
}

function operation(id: string, status: OperationRecord["status"], updatedAt = OLD): OperationRecord {
  return {
    id, workspaceId: WORKSPACE, projectId: PROJECT, scope: "project", ownerId: "user_test",
    name: id, slug: id, objective: "", status, kpis: [], createdAt: OLD, updatedAt
  };
}

function permutations<T>(items: T[]): T[][] {
  if (items.length < 2) return [items];
  return items.flatMap((item, index) =>
    permutations(items.filter((_, other) => other !== index)).map((rest) => [item, ...rest])
  );
}

describe("goal list ordering", () => {
  it.each([false, true])("orders mixed inactive goals newest first, reversed=%s", (reverse) => {
    const dataset = createDemoDataset();
    const inactive = [goal("old-draft", "draft"), goal("new-archived", "archived", RECENT)];
    dataset.goalProfiles = [...(reverse ? inactive.reverse() : inactive), goal("active", "active")];
    expect(listGoalProfilesForScope(dataset, WORKSPACE, PROJECT).map((item) => item.id))
      .toEqual(["active", "new-archived", "old-draft"]);
  });

  it("also places a newer draft ahead of an older archived goal", () => {
    const dataset = createDemoDataset();
    dataset.goalProfiles = [goal("old-archived", "archived"), goal("new-draft", "draft", RECENT)];
    expect(listGoalProfilesForScope(dataset, WORKSPACE, PROJECT).map((item) => item.id))
      .toEqual(["new-draft", "old-archived"]);
  });

  it("keeps scope priority and stable ties without modifying a shared input", () => {
    const dataset = createDemoDataset();
    dataset.goalProfiles = [
      { ...goal("global-active", "active", NEWEST), scope: "global", projectId: undefined },
      goal("project-archived", "archived"),
      goal("project-draft", "draft"),
      goal("project-active", "active"),
      { ...goal("foreign-workspace", "active", NEWEST), workspaceId: "ws_other" },
      { ...goal("foreign-project", "active", NEWEST), projectId: "proj_other" }
    ];
    const shared = dataset.goalProfiles;
    const before = structuredClone(shared);
    shared.forEach(Object.freeze);
    Object.freeze(shared);
    const expected = ["project-active", "project-archived", "project-draft", "global-active"];
    expect(listGoalProfilesForScope(dataset, WORKSPACE, PROJECT).map((item) => item.id)).toEqual(expected);
    expect(listGoalProfilesForScope(dataset, WORKSPACE, PROJECT).map((item) => item.id)).toEqual(expected);
    expect(dataset.goalProfiles).toBe(shared);
    expect(shared).toEqual(before);
  });
});

describe("operation list ordering", () => {
  it.each(permutations(["draft", "paused", "archived"] as const))(
    "orders mixed inactive operations newest first: %s, %s, %s",
    (...statuses) => {
      const dataset = createDemoDataset();
      const timestamps = { draft: OLD, paused: RECENT, archived: NEWEST };
      dataset.operations = [
        ...statuses.map((status) => operation(status, status, timestamps[status])),
        operation("active", "active")
      ];
      expect(listOperationsForScope(dataset, WORKSPACE, PROJECT).map((item) => item.id))
        .toEqual(["active", "archived", "paused", "draft"]);
    }
  );

  it("orders inactive operations by recency rather than a fixed status rank", () => {
    const dataset = createDemoDataset();
    dataset.operations = [
      operation("archived", "archived"),
      operation("paused", "paused", RECENT),
      operation("draft", "draft", NEWEST)
    ];
    expect(listOperationsForScope(dataset, WORKSPACE, PROJECT).map((item) => item.id))
      .toEqual(["draft", "paused", "archived"]);
  });

  it("preserves equal-priority input order and scope filtering without modifying shared records", () => {
    const dataset = createDemoDataset();
    dataset.operations = [
      operation("archived", "archived"),
      operation("draft", "draft"),
      operation("paused", "paused"),
      { ...operation("foreign-project", "active", NEWEST), projectId: "proj_other" },
      { ...operation("global-active", "active"), scope: "global", projectId: undefined },
      { ...operation("foreign-workspace", "active", NEWEST), workspaceId: "ws_other" }
    ];
    const shared = dataset.operations;
    const before = structuredClone(shared);
    shared.forEach(Object.freeze);
    Object.freeze(shared);
    const expected = ["global-active", "archived", "draft", "paused"];
    expect(listOperationsForScope(dataset, WORKSPACE, PROJECT).map((item) => item.id)).toEqual(expected);
    expect(listOperationsForScope(dataset, WORKSPACE, PROJECT).map((item) => item.id)).toEqual(expected);
    expect(dataset.operations).toBe(shared);
    expect(shared).toEqual(before);
  });
});
