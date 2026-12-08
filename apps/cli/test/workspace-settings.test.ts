import { describe, expect, it } from "vitest";

import { createDemoDataset, InMemoryHubStore, UnknownWorkspaceError } from "@serai/core";
import { handleWorkspaceSettingsCommand } from "../src/handlers/workspace-settings.js";

describe("workspace-settings handler", () => {
  it("shows settings without mutation flags", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    expect(handleWorkspaceSettingsCommand({
      flags: {},
      runtimeStore: store,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex"
    })).toMatchObject({ workspaceId: "ws_demo", settings: expect.any(Object) });
  });

  it("sets allowHostExecution through the admin-gated store path", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const result = handleWorkspaceSettingsCommand({
      flags: { allowHostExecution: "true" },
      runtimeStore: store,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex"
    }) as { decision: string; workspace?: { settings?: { allowHostExecution?: boolean } } };

    expect(result.decision).toBe("allow");
    expect(result.workspace?.settings?.allowHostExecution).toBe(true);
  });

  it("rejects non-boolean values", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    expect(() => handleWorkspaceSettingsCommand({
      flags: { allowHostExecution: "yes" },
      runtimeStore: store,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex"
    })).toThrow(/must be true or false/);
  });

  // Issue #435: the CLI boundary classifies on the error TYPE, so a plain Error with the same
  // text was reported as command_error with no workspace list.
  describe("showing settings for a workspace the store does not hold", () => {
    function show(store: InMemoryHubStore, workspaceId: string): unknown {
      try {
        handleWorkspaceSettingsCommand({ flags: {}, runtimeStore: store, workspaceId, projectId: "proj_serai", actorId: "agent_codex" });
      } catch (error) {
        return error;
      }
      return undefined;
    }

    it("raises the typed error with the ids the store really holds", () => {
      const dataset = createDemoDataset();
      const error = show(new InMemoryHubStore(dataset), "ws_not_here");

      expect(error).toBeInstanceOf(UnknownWorkspaceError);
      expect((error as UnknownWorkspaceError).message).toBe("Unknown workspace: ws_not_here");
      expect((error as UnknownWorkspaceError).workspaceId).toBe("ws_not_here");
      expect((error as UnknownWorkspaceError).availableWorkspaces).toEqual(dataset.workspaces.map((item) => item.id));
      expect((error as UnknownWorkspaceError).availableWorkspaces.length).toBeGreaterThan(0);
    });

    it("reports an empty list for an empty store instead of inventing one", () => {
      const dataset = createDemoDataset();
      dataset.workspaces = [];
      const error = show(new InMemoryHubStore(dataset), "ws_demo");

      expect(error).toBeInstanceOf(UnknownWorkspaceError);
      expect((error as UnknownWorkspaceError).availableWorkspaces).toEqual([]);
    });
  });
});
