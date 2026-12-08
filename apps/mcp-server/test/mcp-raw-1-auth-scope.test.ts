import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDemoDataset, createHubToken, createResourceVersion } from "@serai/core";
import { loadRawStdioHandlers } from "./helpers/raw-stdio-handler.js";

const SECRET = "sk-FAKE_TEST_TOKEN_mcp_raw_1_xxxxxxxxxxxxxxxxxxxxx";

function parseToolResponse<T>(response: { content: Array<{ text: string }> }): T {
  return JSON.parse(response.content[0]!.text) as T;
}

function demoScope() {
  const dataset = createDemoDataset();
  const actor = dataset.actors.find((item) => item.id === "agent_codex");
  const project = dataset.projects.find((item) => item.id === "proj_serai");
  if (!actor || !project) throw new Error("demo dataset is missing the codex actor or Serai project");
  return { actor, project, workspaceId: actor.workspaceId, projectId: project.id };
}

function mintToken(workspaceId: string, actorId: string): string {
  return createHubToken({
    secret: SECRET,
    userId: "user_avenox",
    workspaceId,
    actorId,
    expiresInSeconds: 900
  }).token;
}

describe("mcp-raw-1 handlers derive scope from hub-token auth", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-03-01T00:00:00Z"));
    vi.stubEnv("SERAI_RUNTIME_MODE", "demo");
    vi.stubEnv("SERAI_STORE_PATH", "");
    vi.stubEnv("SUPABASE_URL", "");
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "");
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "");
    vi.stubEnv("SERAI_HUB_TOKEN_SECRET", SECRET);
    vi.stubEnv("SERAI_HUB_TOKEN", "");
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("runs reads use the token workspace when public scope fields are omitted", async () => {
    const scope = demoScope();
    const token = mintToken(scope.workspaceId, scope.actor.id);
    const { registerRunsTools } = await import("../src/tools/runs.js");
    const { context, handlers } = await loadRawStdioHandlers(registerRunsTools, ["hub_list_run_events"]);

    const started = context.getRuntimeStore().startRun({
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      actorId: scope.actor.id,
      surface: "codex",
      task: "mcp raw 1 run"
    });
    const listed = parseToolResponse<{ events: Array<{ id: string; workspaceId: string; actorId: string }> }>(
      await handlers.hub_list_run_events({
        hubToken: token,
        projectId: scope.projectId,
        runId: started.run.id
      })
    );

    expect(listed.events).toContainEqual(expect.objectContaining({
      id: started.event.id,
      workspaceId: scope.workspaceId,
      actorId: scope.actor.id
    }));
  });

  it("version reads and checkpoint mutations use token workspace and actor", async () => {
    const scope = demoScope();
    const token = mintToken(scope.workspaceId, scope.actor.id);
    const { registerVersionsTools } = await import("../src/tools/versions.js");
    const { context, handlers } = await loadRawStdioHandlers(registerVersionsTools, [
      "hub_record_resource_version",
      "hub_create_checkpoint",
      "hub_list_versions"
    ]);

    const seededVersion = context.getRuntimeStore().appendResourceVersion(createResourceVersion({
      dataset: context.getRuntimeStore().snapshot(),
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      actorId: scope.actor.id,
      resourceKind: "document",
      resourceId: "doc_mcp_raw_1",
      resourceName: "MCP raw 1 doc",
      snapshot: { body: "v1" },
      changeSummary: "mcp raw 1 regression"
    }).version);
    const gated = parseToolResponse<{ decision: string; approval?: { workspaceId: string; actorId?: string } }>(
      await handlers.hub_record_resource_version({
        hubToken: token,
        projectId: scope.projectId,
        resourceKind: "document",
        resourceId: "doc_mcp_raw_1_pending",
        resourceName: "MCP raw 1 pending doc",
        snapshot: { body: "pending" },
        changeSummary: "mcp raw 1 governed regression"
      })
    );
    const checkpoint = parseToolResponse<{ checkpoint: { workspaceId: string; actorId: string } }>(
      await handlers.hub_create_checkpoint({
        hubToken: token,
        projectId: scope.projectId,
        name: "mcp raw 1 checkpoint",
        resourceKinds: ["document"]
      })
    );
    const listed = parseToolResponse<{ versions: Array<{ id: string; workspaceId: string }> }>(
      await handlers.hub_list_versions({
        hubToken: token,
        projectId: scope.projectId,
        resourceId: "doc_mcp_raw_1"
      })
    );

    expect(gated.decision).toBe("needs_approval");
    expect(gated.approval).toMatchObject({ workspaceId: scope.workspaceId, actorId: scope.actor.id });
    expect(checkpoint.checkpoint).toMatchObject({ workspaceId: scope.workspaceId, actorId: scope.actor.id });
    expect(listed.versions).toContainEqual(expect.objectContaining({
      id: seededVersion.id,
      workspaceId: scope.workspaceId
    }));
  });

  it("handoff open/load uses the token actor as the source and loader", async () => {
    const scope = demoScope();
    const token = mintToken(scope.workspaceId, scope.actor.id);
    const { registerHandoffsTools } = await import("../src/tools/handoffs.js");
    const { context, handlers } = await loadRawStdioHandlers(registerHandoffsTools, ["hub_open_handoff", "hub_load_handoff"]);

    const opened = parseToolResponse<{ handoff: { id: string; workspaceId: string; sourceActorId: string } }>(
      await handlers.hub_open_handoff({
        hubToken: token,
        projectId: scope.projectId,
        targetActorId: scope.actor.id,
        task: "mcp raw 1 handoff"
      })
    );
    const loaded = parseToolResponse<{ handoff?: { id: string }; blocked?: { reason: string }; receipt: { actorId: string } }>(
      await handlers.hub_load_handoff({
        hubToken: token,
        projectId: scope.projectId,
        handoffId: opened.handoff.id
      })
    );

    expect(opened.handoff).toMatchObject({
      workspaceId: scope.workspaceId,
      sourceActorId: scope.actor.id
    });
    expect(loaded.handoff?.id).toBe(opened.handoff.id);
    expect(loaded.receipt.actorId).toBe(scope.actor.id);
    expect(context.getRuntimeStore().snapshot().handoffs.find((handoff) => handoff.id === opened.handoff.id)?.loadedAt).toBeDefined();
  });

  it("war room snapshot reads events from the token workspace", async () => {
    const scope = demoScope();
    const token = mintToken(scope.workspaceId, scope.actor.id);
    const { registerWarRoomTools } = await import("../src/tools/war-room.js");
    const { context, handlers } = await loadRawStdioHandlers(registerWarRoomTools, ["hub_war_room_snapshot"]);

    const emitted = context.getRuntimeStore().emitWarRoomEvent({
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      actorId: scope.actor.id,
      surface: "codex",
      eventType: "agent_presence_changed",
      title: "MCP raw 1 war room",
      safePayload: {}
    });
    const snapshot = parseToolResponse<{ events: Array<{ id: string; workspaceId: string }> }>(
      await handlers.hub_war_room_snapshot({
        hubToken: token,
        projectId: scope.projectId
      })
    );

    expect(emitted.event.workspaceId).toBe(scope.workspaceId);
    expect(snapshot.events).toContainEqual(expect.objectContaining({
      id: emitted.event.id,
      workspaceId: scope.workspaceId
    }));
  });

  it("goals list reads token-scoped goals and links", async () => {
    const scope = demoScope();
    const token = mintToken(scope.workspaceId, scope.actor.id);
    const { registerGoalsTools } = await import("../src/tools/goals.js");
    const { context, handlers } = await loadRawStdioHandlers(registerGoalsTools, ["hub_list_goals"]);

    const created = context.getRuntimeStore().createGoalProfile({
      dataset: context.getRuntimeStore().snapshot(),
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      actorId: scope.actor.id,
      name: "MCP raw 1 goal",
      status: "active"
    });
    const linked = context.getRuntimeStore().linkResourceToGoal({
      dataset: context.getRuntimeStore().snapshot(),
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      actorId: scope.actor.id,
      goalId: created.profile.id,
      resourceKind: "tool",
      resourceId: "tool_smartlead_campaign"
    });
    const listed = parseToolResponse<{
      goals: Array<{ id: string; workspaceId: string }>;
      links?: Array<{ goalId: string; workspaceId: string; createdBy: string }>;
    }>(
      await handlers.hub_list_goals({
        hubToken: token,
        projectId: scope.projectId,
        includeLinksForGoalId: created.profile.id
      })
    );

    expect(created.profile).toMatchObject({ workspaceId: scope.workspaceId });
    expect(linked.link).toMatchObject({ workspaceId: scope.workspaceId, createdBy: scope.actor.id });
    expect(listed.goals).toContainEqual(expect.objectContaining({
      id: created.profile.id,
      workspaceId: scope.workspaceId
    }));
    expect(listed.links).toContainEqual(expect.objectContaining({
      goalId: created.profile.id,
      workspaceId: scope.workspaceId,
      createdBy: scope.actor.id
    }));
  });

  it("scratchpad write/list persists notes under the token workspace", async () => {
    const scope = demoScope();
    const token = mintToken(scope.workspaceId, scope.actor.id);
    const { registerScratchpadTools } = await import("../src/tools/scratchpad.js");
    const { handlers } = await loadRawStdioHandlers(registerScratchpadTools, ["hub_scratchpad_write", "hub_scratchpad_list"]);

    const written = parseToolResponse<{ note: { id: string; workspaceId: string; createdBy: string; ownerId: string }; receipt: { actorId: string } }>(
      await handlers.hub_scratchpad_write({
        hubToken: token,
        projectId: scope.projectId,
        surface: "codex",
        kind: "improvement",
        body: "mcp raw 1 scratchpad"
      })
    );
    const listed = parseToolResponse<{ scratchpad: Array<{ id: string; workspaceId: string }> }>(
      await handlers.hub_scratchpad_list({
        hubToken: token,
        projectId: scope.projectId,
        kind: "improvement"
      })
    );

    expect(written.note).toMatchObject({
      workspaceId: scope.workspaceId,
      createdBy: scope.actor.id,
      ownerId: scope.actor.ownerId
    });
    expect(written.receipt.actorId).toBe(scope.actor.id);
    expect(listed.scratchpad).toContainEqual(expect.objectContaining({
      id: written.note.id,
      workspaceId: scope.workspaceId
    }));
  });

  it("coach dismiss records suppression with token workspace and actor", async () => {
    const scope = demoScope();
    const token = mintToken(scope.workspaceId, scope.actor.id);
    const { registerCoachTools } = await import("../src/tools/coach.js");
    const { handlers } = await loadRawStdioHandlers(registerCoachTools, ["hub_coach_dismiss"]);

    const dismissed = parseToolResponse<{ record: { workspaceId: string; actorId: string; seatId?: string }; receipt: { workspaceId: string; actorId: string } }>(
      await handlers.hub_coach_dismiss({
        hubToken: token,
        projectId: scope.projectId,
        suggestionKey: "coach:checkpoint-unused:proj_serai"
      })
    );

    expect(dismissed.record).toMatchObject({
      workspaceId: scope.workspaceId,
      actorId: scope.actor.id,
      seatId: scope.actor.id
    });
    expect(dismissed.receipt).toMatchObject({
      workspaceId: scope.workspaceId,
      actorId: scope.actor.id
    });
  });
});
