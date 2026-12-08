import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDemoDataset, InMemoryHubStore, type GoalProfile } from "@serai/core";
import { handleDatasetsCommand } from "../src/handlers/datasets.js";
import { handleGoalsCommand } from "../src/handlers/goals.js";
import { handleOperationsCommand } from "../src/handlers/operations.js";

const WS = "ws_demo";
const PROJECT = "proj_serai";

describe("CLI listings with optional limits", () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime("2026-06-10T12:00:00.000Z"); });
  afterEach(() => vi.useRealTimers());
  it.each([undefined, 0, 1, 16])("lists datasets with limit %s", async (limit) => {
    const dataset = createDemoDataset();
    dataset.datasets = ["alpha", "beta"].map((slug, index) => ({
      id: `ds_${slug}`,
      workspaceId: WS,
      projectId: PROJECT,
      ownerId: "user_avenox",
      scope: "project" as const,
      slug,
      name: `${slug} dataset`,
      description: `${slug} dataset`,
      status: "active" as const,
      rowSchema: { type: "object", properties: {} },
      dims: [],
      createdAt: `2026-06-10T12:00:0${index}.000Z`,
      updatedAt: `2026-06-10T12:00:0${index}.000Z`
    }));
    const runtimeStore = new InMemoryHubStore(dataset);

    for (const command of ["datasets", "dataset:list"]) {
      const result = await handleDatasetsCommand({
        command,
        flags: { limit },
        runtimeStore,
        workspaceId: WS,
        projectId: PROJECT,
        actorId: "agent_codex",
        argv: [command],
        invokeGovernedCliTool: async () => ({})
      }) as { datasets: unknown[] };

      expect(result.datasets).toHaveLength(limit === undefined ? 2 : Math.min(2, limit));
    }
  });

  it.each([undefined, 0, 1, 16])("lists goals with limit %s", (limit) => {
    const dataset = createDemoDataset();
    const mockGoal = (id: string, name: string): GoalProfile => ({
      id,
      workspaceId: WS,
      projectId: PROJECT,
      scope: "project",
      ownerId: "user_avenox",
      name,
      description: `${name} goal`,
      anchors: [],
      sourceWeightOverrides: {},
      toolBoosts: {},
      skillBoosts: {},
      status: "active",
      sourceReceiptIds: [],
      createdAt: "2026-06-10T12:00:00.000Z",
      updatedAt: "2026-06-10T12:00:00.000Z"
    });
    dataset.goalProfiles = [
      mockGoal("goal_one", "Goal One"),
      mockGoal("goal_two", "Goal Two")
    ];
    const runtimeStore = new InMemoryHubStore(dataset);

    const result = handleGoalsCommand({
      command: "goals",
      flags: { limit },
      runtimeStore,
      workspaceId: WS,
      projectId: PROJECT,
      actorId: "agent_codex"
    }) as { goals: GoalProfile[] };

    expect(result.goals).toHaveLength(limit === undefined ? 2 : Math.min(2, limit));
  });

  it.each([undefined, 0, 1, 16])("lists operations with limit %s", async (limit) => {
    const store = new InMemoryHubStore(createDemoDataset());
    store.createOperation({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: "agent_codex",
      name: "Operation Alpha",
      status: "active"
    });
    store.createOperation({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: "agent_codex",
      name: "Operation Beta",
      status: "active"
    });

    const result = await handleOperationsCommand({
      command: "operations",
      flags: { limit },
      runtimeStore: store,
      workspaceId: WS,
      projectId: PROJECT,
      actorId: "agent_codex",
      argv: ["operations"],
      invokeGovernedCliTool: async () => ({})
    }) as { operations: unknown[] };

    expect(result.operations).toHaveLength(limit === undefined ? 2 : Math.min(2, limit));
  });
});
