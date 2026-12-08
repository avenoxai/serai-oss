import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { classifyWarRoomExecutionLogLevel, createDemoDataset, createHubToken } from "@serai/core";
import type { WarRoomEvent } from "@serai/core";

// jevfix2-0920 C: `hub_evaluate_run_liveness` parks a run for a human and broadcasts it to the
// war room. The level table (packages/core/src/war-room.ts classifyWarRoomExecutionLogLevel)
// classifies on the safe payload's `status` / `decision` keys, and this emitter wrote neither —
// so a run waiting on a human rendered at `info`, the same level as routine chatter. The run
// event beside it has said `status: "blocked"` all along; the war-room payload now says the same.

const SECRET = "sk-FAKE_TEST_TOKEN_agent_liveness_war_room_xxxxxxxxxxxxxxxxxxxxx";
const BASE = "2026-03-01T00:00:00.000Z";
const baseMs = Date.parse(BASE);

function parseToolResponse<T>(response: { content: Array<{ text: string }> }): T {
  return JSON.parse(response.content[0]!.text) as T;
}

function demoScope() {
  const dataset = createDemoDataset();
  const actor = dataset.actors.find((item) => item.id === "agent_codex");
  const project = dataset.projects.find((item) => item.id === "proj_serai");
  if (!actor || !project) throw new Error("demo dataset is missing the codex actor or the Serai project");
  return { actorId: actor.id, workspaceId: actor.workspaceId, projectId: project.id };
}

function mintToken(workspaceId: string, actorId: string): string {
  return createHubToken({ secret: SECRET, userId: "user_avenox", workspaceId, actorId, expiresInSeconds: 900 }).token;
}

async function loadLivenessHandler() {
  const context = await import("../src/server-context.js");
  const { registerAgentsTools } = await import("../src/tools/agents.js");
  registerAgentsTools();
  const handler = context.toolLoader.getEntry("hub_evaluate_run_liveness")?.handler;
  expect(handler, "hub_evaluate_run_liveness is not registered").toBeDefined();
  return { context, handler: handler! as (input: Record<string, unknown>) => Promise<{ content: Array<{ text: string }> }> };
}

/** A run whose only task is still waiting on its agent — the stall surface the evaluator reads. */
function seedStalledRun(context: Pick<typeof import("../src/server-context.js"), "getRuntimeStore">, scope: ReturnType<typeof demoScope>) {
  const run = context.getRuntimeStore().startRun({
    workspaceId: scope.workspaceId,
    projectId: scope.projectId,
    actorId: scope.actorId,
    surface: "mcp",
    task: "liveness escalation fixture"
  }).run;
  const created = context.getRuntimeStore().createWorkflowTask({
    workspaceId: scope.workspaceId,
    projectId: scope.projectId,
    actorId: scope.actorId,
    surface: "mcp",
    kind: "manual",
    title: "waits on the agent",
    runId: run.id,
    assignedActorId: scope.actorId,
    requiresApproval: false
  });
  expect(created.task.status).toBe("waiting_agent");
  return run;
}

describe("hub_evaluate_run_liveness war-room escalation", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(BASE));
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

  it("emits a war-room payload the level table reads as warn, not info", async () => {
    const scope = demoScope();
    const { context, handler } = await loadLivenessHandler();
    const run = seedStalledRun(context, scope);

    const response = parseToolResponse<{
      materialized: boolean;
      descriptor: { action: string; openTaskCount?: number; stalledSince?: string };
      event: { status: string; safePayload: Record<string, unknown> };
      warRoomEvent?: { event: WarRoomEvent };
    }>(
      await handler({
        hubToken: mintToken(scope.workspaceId, scope.actorId),
        projectId: scope.projectId,
        runId: run.id,
        surface: "mcp",
        intervalSeconds: 60,
        escalateToWarRoom: true,
        now: new Date(baseMs + 120_000).toISOString()
      })
    );

    expect(response.materialized).toBe(true);
    expect(response.descriptor.action).toBe("checkpoint-and-escalate");
    const emitted = response.warRoomEvent?.event;
    expect(emitted, "an escalation with a projectId must reach the war room").toBeDefined();
    expect(emitted!.eventType).toBe("agent_liveness_escalated");

    // The payload the war room stores, read back from the store rather than the response.
    const stored = context.getRuntimeStore()
      .snapshot()
      .warRoomEvents!.find((event: WarRoomEvent) => event.id === emitted!.id);
    expect(stored, "the emitted event must be durable in the war-room stream").toBeDefined();

    // 1. The evidence keys survive untouched.
    expect(stored!.safePayload).toMatchObject({
      checkpointId: expect.stringMatching(/./),
      stalledSince: response.descriptor.stalledSince,
      openTaskCount: 1
    });
    // 2. The whole point — the real classifier now calls this attention-worthy. Pre-fix this
    //    assertion read `info`, because the payload said nothing the level table can classify.
    expect(classifyWarRoomExecutionLogLevel(stored!)).toBe("warn");
    // 3. The new key that earns it: the same non-terminal vocabulary the sibling run event uses.
    expect(stored!.safePayload.status).toBe("blocked");
    expect(response.event.status).toBe("blocked");
  });

  it("keeps the escalation on the timeline lane and leaves the run event payload alone", async () => {
    const scope = demoScope();
    const { context, handler } = await loadLivenessHandler();
    const run = seedStalledRun(context, scope);

    const response = parseToolResponse<{
      event: { id: string; eventType: string; status: string; safePayload: Record<string, unknown> };
      warRoomEvent?: { event: WarRoomEvent };
    }>(
      await handler({
        hubToken: mintToken(scope.workspaceId, scope.actorId),
        projectId: scope.projectId,
        runId: run.id,
        surface: "mcp",
        intervalSeconds: 60,
        escalateToWarRoom: true,
        now: new Date(baseMs + 120_000).toISOString()
      })
    );

    // The run event is a separate record with its own top-level status column; it keeps the
    // three evidence keys and gains no payload noise from the war-room copy.
    expect(response.event.eventType).toBe("RunLivenessEscalated");
    expect(response.event.status).toBe("blocked");
    expect(Object.keys(response.event.safePayload).sort()).toEqual([
      "checkpointId",
      "openTaskCount",
      "stalledSince"
    ]);

    // `agent_liveness_escalated` is not a tool-call event, so it stays on the timeline lane and
    // out of the debug lane; only the level moved.
    const stored = context.getRuntimeStore()
      .snapshot()
      .warRoomEvents!.find((event: WarRoomEvent) => event.id === response.warRoomEvent!.event.id)!;
    expect(stored.safePayload.debug).toBeUndefined();
    expect(stored.safePayload.logLevel).toBeUndefined();
  });

  it.each(["2026-03-01T00:00:30Z", "2026-03-01T00:00:30+00:00", "2026-03-01T00:00:30"])("preserves accepted nonempty clock spelling %s", async (now) => {
    // A spelling without an offset is local time by Date.parse's supported contract.
    // Seed the run 30s before that instant, rather than before a fixed UTC clock.
    vi.setSystemTime(new Date(Date.parse(now) - 30_000));
    const scope = demoScope();
    const { context, handler } = await loadLivenessHandler();
    const run = seedStalledRun(context, scope);
    const before = context.getRuntimeStore().snapshot().warRoomEvents?.length ?? 0;

    const response = parseToolResponse<{ materialized: boolean; descriptor: { action: string }; warRoomEvent?: unknown }>(
      await handler({
        hubToken: mintToken(scope.workspaceId, scope.actorId),
        projectId: scope.projectId,
        runId: run.id,
        surface: "mcp",
        // Last sign of life is the run start, 30s ago — inside the interval.
        intervalSeconds: 600,
        escalateToWarRoom: true,
        now
      })
    );

    expect(response.descriptor.action).toBe("none");
    expect(response.materialized).toBe(false);
    expect(response.warRoomEvent).toBeUndefined();
    expect(context.getRuntimeStore().snapshot().warRoomEvents?.length ?? 0).toBe(before);
  });

  it.each(["", "not-a-date"])("rejects invalid now %j before evaluating or writing anything", async (now) => {
    const scope = demoScope();
    const { context, handler } = await loadLivenessHandler();
    const run = seedStalledRun(context, scope);
    // Run events, war-room events and every checkpoint collection the escalation path writes.
    const writes = () => {
      const snapshot = context.getRuntimeStore().snapshot() as unknown as Record<string, unknown>;
      return Object.fromEntries(
        Object.entries(snapshot)
          .filter(([key, value]) => Array.isArray(value) && /runEvents|warRoomEvents|checkpoint/i.test(key))
          .map(([key, value]) => [key, (value as unknown[]).length])
      );
    };
    const before = writes();

    await expect(
      handler({
        hubToken: mintToken(scope.workspaceId, scope.actorId),
        projectId: scope.projectId,
        runId: run.id,
        surface: "mcp",
        intervalSeconds: 600,
        escalateToWarRoom: true,
        now
      })
    ).rejects.toThrow(/^hub_evaluate_run_liveness now must be an ISO-8601 timestamp\.$/);
    expect(writes()).toEqual(before);
  });

  it("still escalates the run event when the war-room broadcast is switched off", async () => {
    const scope = demoScope();
    const { context, handler } = await loadLivenessHandler();
    const run = seedStalledRun(context, scope);
    const before = context.getRuntimeStore().snapshot().warRoomEvents?.length ?? 0;

    const response = parseToolResponse<{
      materialized: boolean;
      event: { status: string; safePayload: Record<string, unknown> };
      warRoomEvent?: unknown;
    }>(
      await handler({
        hubToken: mintToken(scope.workspaceId, scope.actorId),
        projectId: scope.projectId,
        runId: run.id,
        surface: "mcp",
        intervalSeconds: 60,
        escalateToWarRoom: false,
        now: new Date(baseMs + 120_000).toISOString()
      })
    );

    expect(response.materialized).toBe(true);
    expect(response.event.status).toBe("blocked");
    expect(response.warRoomEvent).toBeUndefined();
    expect(context.getRuntimeStore().snapshot().warRoomEvents?.length ?? 0).toBe(before);
  });

  it("does not re-emit a second war-room event for an idempotent replay of the same stall", async () => {
    const scope = demoScope();
    const { context, handler } = await loadLivenessHandler();
    const run = seedStalledRun(context, scope);
    const call = () =>
      handler({
        hubToken: mintToken(scope.workspaceId, scope.actorId),
        projectId: scope.projectId,
        runId: run.id,
        surface: "mcp",
        intervalSeconds: 60,
        escalateToWarRoom: true,
        now: new Date(baseMs + 120_000).toISOString()
      });

    parseToolResponse<unknown>(await call());
    const afterFirst = context.getRuntimeStore()
      .snapshot()
      .warRoomEvents!.filter((event: WarRoomEvent) => event.eventType === "agent_liveness_escalated");
    const replay = parseToolResponse<{ idempotentReplay?: boolean; warRoomEvent?: unknown }>(await call());

    expect(replay.idempotentReplay).toBe(true);
    expect(replay.warRoomEvent).toBeUndefined();
    expect(
      context.getRuntimeStore()
        .snapshot()
        .warRoomEvents!.filter((event: WarRoomEvent) => event.eventType === "agent_liveness_escalated")
    ).toHaveLength(afterFirst.length);
  });
});
