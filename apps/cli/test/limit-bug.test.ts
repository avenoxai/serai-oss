import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDemoDataset, InMemoryHubStore } from "@serai/core";
import { handleRunsCommand } from "../src/handlers/runs.js";
import { handleIdentityCommand } from "../src/handlers/identity.js";
import { listRunsFromDataset } from "../../../packages/core/src/run-events.js";

const WS = "ws_demo";
const PROJECT = "proj_serai";
const ACTOR = "agent_codex";
const NOW = "2026-05-25T09:00:00.000Z";

describe("Limit coercion bugs in handlers", () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(NOW); });
  afterEach(() => vi.useRealTimers());
  it("hub schedules should not wipe out workflowTasks when --limit is omitted", async () => {
    const store = new InMemoryHubStore(createDemoDataset());

    const schedule = store.createWorkflowSchedule({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: "codex",
      name: "Bug repro",
      targetKind: "tool",
      targetToolName: "hub.get_context",
      nextRunAt: NOW,
      now: NOW
    }).schedule;

    store.appendWorkflowTask({
      id: "wt_demo123",
      workspaceId: WS,
      projectId: PROJECT,
      scope: "project",
      actorId: ACTOR,
      scheduleId: schedule.id,
      kind: "scheduled-run",
      title: "Repro task",
      status: "running",
      safeInput: {},
      sourceReceiptIds: [],
      createdAt: NOW,
      updatedAt: NOW
    });

    const snapshot = store.snapshot();
    expect(snapshot.workflowTasks.length).toBeGreaterThan(0);

    const result = await handleRunsCommand({
      command: "schedules",
      flags: {}, // NO LIMIT FLAG
      runtimeStore: store,
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      argv: [],
      invokeGovernedTool: async () => ({ decision: "executed" }),
      withDoctorHubRoundTrip: async (w: any) => w
    }) as { tasks: any[] };

    expect(result.tasks).toBeDefined();
    expect(result.tasks.length).toBeGreaterThan(0);
  });

  it("hub souls should not wipe out soul events when --limit is omitted", async () => {
    const store = new InMemoryHubStore(createDemoDataset());

    const created = store.createSoulProfile({
      dataset: store.snapshot(),
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      name: "test soul",
      summary: "summary",
      body: "body",
      status: "active",
      injectionMode: "always",
      appliesToSurfaces: ["codex"]
    });

    store.recordSoulEvolutionEvent({
      dataset: store.snapshot(),
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      profileId: created.profile.id,
      eventType: "human-note",
      summary: "testing"
    });

    const result = await handleIdentityCommand({
      command: "souls",
      flags: { surface: "codex", lifecycle: "session-start" }, // NO LIMIT FLAG
      runtimeStore: store,
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      invokeGovernedCliTool: async () => ({ decision: "executed" }),
      resolveInvitedBy: () => "agent_codex"
    }) as { events: any[] };

    expect(result.events).toBeDefined();
    expect(result.events.length).toBeGreaterThan(0);
  });

  it("core listRunsFromDataset limits should not misinterpret limit=0 or limit < 0", () => {
    const store = new InMemoryHubStore(createDemoDataset());

    store.startRun({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: "codex" });
    store.startRun({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: "codex" });
    store.startRun({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: "codex" });

    const snapshot = store.snapshot();
    const ds = { runs: snapshot.runs };

    // limit 0 should return []
    const limitedToZero = listRunsFromDataset(ds as any, { limit: 0, workspaceId: WS, projectId: PROJECT });
    expect(limitedToZero.length).toBe(0);

    // limit -1 should return [] not slice(0, -1)
    const limitedToNegative = listRunsFromDataset(ds as any, { limit: -1, workspaceId: WS, projectId: PROJECT });
    expect(limitedToNegative.length).toBe(0);
  });
});
