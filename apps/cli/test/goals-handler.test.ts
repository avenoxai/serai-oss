import { afterEach, describe, expect, it, vi } from "vitest";

import { createDemoDataset, InMemoryHubStore, type GoalProfile } from "@serai/core";
import { handleGoalsCommand } from "../src/handlers/goals.js";

const WS = "ws_demo";
const PROJECT = "proj_serai";

function goal(overrides: Pick<GoalProfile, "id" | "name" | "status">): GoalProfile {
  return {
    id: overrides.id,
    workspaceId: WS,
    projectId: PROJECT,
    scope: "project",
    ownerId: "user_avenox",
    name: overrides.name,
    description: `${overrides.name} goal`,
    anchors: [],
    sourceWeightOverrides: {},
    toolBoosts: {},
    skillBoosts: {},
    status: overrides.status,
    sourceReceiptIds: [],
    createdAt: "2026-06-10T12:00:00.000Z",
    updatedAt: "2026-06-10T12:00:00.000Z"
  };
}

describe("handleGoalsCommand", () => {
  it("lists every goal status unless --goalStatus was explicitly provided", () => {
    const dataset = createDemoDataset();
    dataset.goalProfiles = [
      goal({ id: "goal_active_cli", name: "Active", status: "active" }),
      goal({ id: "goal_archived_cli", name: "Archived", status: "archived" })
    ];
    const runtimeStore = new InMemoryHubStore(dataset);

    const unfiltered = handleGoalsCommand({
      command: "goals",
      flags: { goalStatus: "active", limit: 16 },
      runtimeStore,
      workspaceId: WS,
      projectId: PROJECT,
      actorId: "agent_codex",
      goalStatusProvided: false
    }) as { goals: GoalProfile[] };
    expect(unfiltered.goals.map((item) => item.id)).toEqual(["goal_active_cli", "goal_archived_cli"]);

    const archivedOnly = handleGoalsCommand({
      command: "goals",
      flags: { goalStatus: "archived", limit: 16 },
      runtimeStore,
      workspaceId: WS,
      projectId: PROJECT,
      actorId: "agent_codex",
      goalStatusProvided: true
    }) as { goals: GoalProfile[] };
    expect(archivedOnly.goals.map((item) => item.id)).toEqual(["goal_archived_cli"]);
  });
  it("refuses a negative --limit instead of answering an empty page or dropping only the last rows", () => {
    const dataset = createDemoDataset();
    dataset.goalProfiles = [
      goal({ id: "goal_one_cli", name: "One", status: "active" }),
      goal({ id: "goal_two_cli", name: "Two", status: "active" }),
      goal({ id: "goal_three_cli", name: "Three", status: "active" })
    ];
    const runtimeStore = new InMemoryHubStore(dataset);
    const list = (limit: unknown, extra: Record<string, unknown> = {}) => (handleGoalsCommand({
      command: "goals",
      flags: { goalStatus: "active", limit, ...extra },
      runtimeStore,
      workspaceId: WS,
      projectId: PROJECT,
      actorId: "agent_codex"
    }) as { goals: GoalProfile[] }).goals.length;

    expect(list(2)).toBe(2);
    expect(list(0)).toBe(0);
    expect(list(-0)).toBe(0);
    expect(list(1.9)).toBe(1);
    for (const negative of [-1, -1000, -0.5, "-1", Number.NEGATIVE_INFINITY]) {
      expect(() => list(negative)).toThrow(/^goals --limit must be a non-negative integer\.$/);
    }
    // The link listing shares the flag, so it is refused before either page is read.
    expect(() => list(-1, { resourceId: "goal_one_cli" })).toThrow(/^goals --limit must be a non-negative integer\.$/);
  });

  describe("goal-update description handling", () => {
    it.each([
      ["omitted flags", {}, "Original goal"],
      ["empty description", { description: "" }, ""],
      ["empty content alias", { content: "" }, ""],
      ["description update", { description: "New description" }, "New description"],
      ["content alias update", { content: "New content" }, "New content"],
      ["description precedence", { description: "Preferred", content: "Fallback" }, "Preferred"],
      ["empty description precedence", { description: "", content: "Fallback" }, ""],
      ["both empty", { description: "", content: "" }, ""],
      ["whitespace description", { description: "  ", content: "Fallback" }, "  "],
      ["whitespace content", { content: "  " }, "  "]
    ])("preserves %s semantics", (_label, flags, description) => {
      const dataset = createDemoDataset();
      dataset.goalProfiles = [goal({ id: "goal_description_cli", name: "Original", status: "archived" })];
      const runtimeStore = new InMemoryHubStore(dataset);

      const result = handleGoalsCommand({
        command: "goal-update",
        flags: { goal: "goal_description_cli", ...flags },
        runtimeStore,
        workspaceId: WS,
        projectId: PROJECT,
        actorId: "agent_codex"
      }) as { profile: GoalProfile };

      expect(result.profile).toMatchObject({ description, name: "Original", status: "archived" });
      expect(runtimeStore.snapshot().goalProfiles.find((item) => item.id === "goal_description_cli")?.description)
        .toBe(description);
    });
  });

  describe("goal-update status handling", () => {
    // The parser always fills --goalStatus with its "active" default, so `flags.goalStatus` alone
    // cannot tell "the caller asked for active" from "the caller said nothing".
    const update = (
      runtimeStore: InMemoryHubStore,
      flags: Record<string, unknown>,
      goalStatusProvided?: boolean
    ) => (handleGoalsCommand({
      command: "goal-update",
      flags: { goal: "goal_status_cli", goalStatus: "active", ...flags },
      runtimeStore,
      workspaceId: WS,
      projectId: PROJECT,
      actorId: "agent_codex",
      ...(goalStatusProvided === undefined ? {} : { goalStatusProvided })
    }) as { profile: GoalProfile }).profile;

    function storeWithGoal(status: GoalProfile["status"]): InMemoryHubStore {
      const dataset = createDemoDataset();
      dataset.goalProfiles = [goal({ id: "goal_status_cli", name: "Status", status })];
      return new InMemoryHubStore(dataset);
    }

    it.each(["archived", "draft"] as const)(
      "keeps status %s when only the parser default is present",
      (status) => {
        const store = storeWithGoal(status);

        expect(update(store, { name: "Renamed" }, false)).toMatchObject({ name: "Renamed", status });
        // A caller that predates the provided-flag signal gets the same non-destructive answer.
        expect(update(store, { description: "Reworded" })).toMatchObject({ description: "Reworded", status });
        expect(store.snapshot().goalProfiles.find((item) => item.id === "goal_status_cli")?.status).toBe(status);
      }
    );

    it("still applies an explicitly requested status, including the default value itself", () => {
      const store = storeWithGoal("archived");

      expect(update(store, { goalStatus: "active" }, true).status).toBe("active");
      expect(update(store, { goalStatus: "draft" }, true).status).toBe("draft");
    });

    it("rejects an explicit unknown status without changing the goal", () => {
      const store = storeWithGoal("archived");

      expect(() => update(store, { goalStatus: "retired" }, true)).toThrow(/retired/);
      expect(store.snapshot().goalProfiles.find((item) => item.id === "goal_status_cli")?.status).toBe("archived");
    });
  });
});


describe("goal numeric flag validation", () => {
  afterEach(() => vi.useRealTimers());

  it.each(["sourceWeights", "toolBoosts", "skillBoosts"])(
    "rejects malformed --%s before creating or updating a goal",
    (flag) => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-06-10T12:00:00.000Z"));
      const dataset = createDemoDataset();
      dataset.goalProfiles = [goal({ id: "goal_numeric_cli", name: "Existing", status: "active" })];
      const runtimeStore = new InMemoryHubStore(dataset);
      const before = structuredClone(runtimeStore.snapshot());
      for (const command of ["goal", "goal-update"]) {
        for (const value of ["docs", "docs=", "docs=1=2"]) {
          expect(() => handleGoalsCommand({
            command,
            flags: { name: "New name", goal: "goal_numeric_cli", goalStatus: "active", [flag]: value },
            runtimeStore,
            workspaceId: WS,
            projectId: PROJECT,
            actorId: "agent_codex"
          })).toThrow(/Invalid numeric map item/);
          expect(runtimeStore.snapshot()).toEqual(before);
        }
      }
    }
  );
});
