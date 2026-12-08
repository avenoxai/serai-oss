import "../src/scheduler-runners.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createDemoDataset } from "../src/fixtures.js";
import {
  planWorkflowScheduleRun,
  runWorkflowScheduleNowViaStore,
  workflowScheduleResultForCaller,
  workflowSchedulesDueResultForCaller
} from "../src/scheduler.js";
import { InMemoryHubStore } from "../src/store.js";
import { executeNative } from "../src/tool-executors/native-dispatch.js";

// A schedule row holds a live run claim token while a run is in flight. The governed schedule tools
// echo that stored row in their results, to whoever called them. These cases claim a schedule as one
// actor and call each tool as another.

const WS = "ws_demo";
const PROJECT = "proj_serai";
const HOLDER = "agent_codex";
const OTHER = "agent_claude_code";
const NOW = "2026-05-25T09:00:00.000Z";
const LEASE = "2026-05-25T09:15:00.000Z";
const CLAIM = "claim-probe-9d27-result-must-not-carry-this";
const IDEMPOTENCY_KEY = "native-result-claim-probe";

function storeWithClaimedSchedule() {
  const store = new InMemoryHubStore(createDemoDataset());
  const schedule = store.createWorkflowSchedule({
    workspaceId: WS, projectId: PROJECT, actorId: HOLDER, surface: "codex", name: "Claimed result probe",
    targetKind: "tool", targetToolName: "hub.get_context", paramValues: { branch: "main" },
    intervalMinutes: 60, nextRunAt: NOW, now: NOW, idempotencyKey: IDEMPOTENCY_KEY
  }).schedule;
  const plan = planWorkflowScheduleRun(store.snapshot(), {
    workspaceId: WS, projectId: PROJECT, actorId: HOLDER, surface: "codex", scheduleId: schedule.id, now: NOW
  }, CLAIM);
  if (plan.kind !== "claim") throw new Error(`expected a claim plan, got ${plan.kind}`);
  store.appendWorkflowSchedule(plan.claimedSchedule);
  expect(storedToken(store, schedule.id)).toBe(CLAIM);
  return { store, schedule };
}

function storedToken(store: InMemoryHubStore, scheduleId: string): string | undefined {
  return store.snapshot().workflowSchedules.find((item) => item.id === scheduleId)?.claimToken;
}

async function callTool(store: InMemoryHubStore, toolName: string, toolInput: Record<string, unknown>, actorId = OTHER) {
  const dataset = store.snapshot();
  const tool = dataset.tools.find((item) => item.name === toolName);
  if (!tool) throw new Error(`demo catalog lost ${toolName}`);
  return executeNative({
    dataset, store, workspaceId: WS, projectId: PROJECT, actorId, surface: "claude-code", tool, toolInput, executorBackend: "direct"
  });
}

function everyKey(value: unknown, keys: string[] = []): string[] {
  if (Array.isArray(value)) for (const item of value) everyKey(item, keys);
  else if (value && typeof value === "object") {
    for (const [key, nested] of Object.entries(value)) {
      keys.push(key);
      everyKey(nested, keys);
    }
  }
  return keys;
}

function expectNoToken(result: unknown) {
  expect(everyKey(result)).not.toContain("claimToken");
  expect(JSON.stringify(result)).not.toContain(CLAIM);
}

describe("governed schedule tool results never carry a run claim token", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });
  afterEach(() => vi.useRealTimers());

  it.each([
    ["pausing", true, "paused"],
    ["resuming", false, "active"]
  ] as const)("omits the token when %s a claimed schedule, and the stored row keeps it", async (_label, paused, status) => {
    const { store, schedule } = storeWithClaimedSchedule();
    const result = await callTool(store, "hub.pause_workflow_schedule", { scheduleId: schedule.id, paused }) as {
      schedule: Record<string, unknown>; receipt: { id: string };
    };

    expectNoToken(result);
    expect(result.schedule).toMatchObject({
      id: schedule.id, status, claimedByActorId: HOLDER, claimLeaseExpiresAt: LEASE, claimDueAt: NOW, paramValues: { branch: "main" }
    });
    expect(result.receipt.id).toEqual(expect.any(String));
    expect(storedToken(store, schedule.id)).toBe(CLAIM);
  });

  it("omits the token from a run-now that is skipped because another run holds the claim", async () => {
    const { store, schedule } = storeWithClaimedSchedule();
    const result = await callTool(store, "hub.run_workflow_schedule_now", { scheduleId: schedule.id }) as Record<string, unknown>;

    expect(result).toMatchObject({
      skipped: true, existing: true,
      schedule: { id: schedule.id, claimedByActorId: HOLDER, claimLeaseExpiresAt: LEASE, claimDueAt: NOW }
    });
    expectNoToken(result);
    expect(storedToken(store, schedule.id)).toBe(CLAIM);
    expect(store.snapshot().workflowTasks.filter((task) => task.scheduleId === schedule.id)).toHaveLength(0);
  });

  it("omits the token from every skipped row of a due sweep", async () => {
    const { store, schedule } = storeWithClaimedSchedule();
    const result = await callTool(store, "hub.run_due_workflow_schedules", { now: NOW }) as {
      ran: unknown[]; skipped: Array<Record<string, unknown>>;
    };

    const skipped = result.skipped.find((item) => item.id === schedule.id);
    expect(skipped).toMatchObject({ claimedByActorId: HOLDER, claimLeaseExpiresAt: LEASE, claimDueAt: NOW });
    expectNoToken(result);
    expect(storedToken(store, schedule.id)).toBe(CLAIM);
  });

  it("omits the token from a due sweep row that is skipped because the schedule is paused", async () => {
    const { store, schedule } = storeWithClaimedSchedule();
    store.pauseWorkflowSchedule({ workspaceId: WS, projectId: PROJECT, actorId: HOLDER, scheduleId: schedule.id, paused: true, now: NOW });
    expect(storedToken(store, schedule.id)).toBe(CLAIM);
    const result = await callTool(store, "hub.run_due_workflow_schedules", { now: NOW }) as {
      skipped: Array<Record<string, unknown>>;
    };

    expect(result.skipped.find((item) => item.id === schedule.id)).toMatchObject({ status: "paused", claimedByActorId: HOLDER });
    expectNoToken(result);
  });

  it("omits the token when a create is replayed under the idempotency key of a claimed schedule", async () => {
    const { store, schedule } = storeWithClaimedSchedule();
    const before = store.snapshot().workflowSchedules.length;
    const result = await callTool(store, "hub.create_workflow_schedule", {
      name: "Claimed result probe", targetKind: "tool", targetToolName: "hub.get_context", nextRunAt: NOW, idempotencyKey: IDEMPOTENCY_KEY
    }) as Record<string, unknown>;

    expect(result).toMatchObject({ existing: true, schedule: { id: schedule.id, claimedByActorId: HOLDER, claimLeaseExpiresAt: LEASE } });
    expectNoToken(result);
    expect(store.snapshot().workflowSchedules).toHaveLength(before);
    expect(storedToken(store, schedule.id)).toBe(CLAIM);
  });

  it("omits the token for the claim holder as well", async () => {
    const { store, schedule } = storeWithClaimedSchedule();
    expectNoToken(await callTool(store, "hub.run_workflow_schedule_now", { scheduleId: schedule.id }, HOLDER));
    expectNoToken(await callTool(store, "hub.pause_workflow_schedule", { scheduleId: schedule.id, paused: true }, HOLDER));
  });

  it("returns an unclaimed run with its task and receipt, and the same schedule fields as the store", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const schedule = store.createWorkflowSchedule({
      workspaceId: WS, projectId: PROJECT, actorId: HOLDER, surface: "codex", name: "Unclaimed result probe",
      targetKind: "tool", targetToolName: "hub.get_context", nextRunAt: NOW, now: NOW
    }).schedule;
    const result = await callTool(store, "hub.run_workflow_schedule_now", { scheduleId: schedule.id, dueAt: NOW }, HOLDER) as {
      schedule: Record<string, unknown>; task?: { id: string }; receipt?: { id: string };
    };

    expect(result.task?.id).toEqual(expect.any(String));
    expect(result.receipt?.id).toEqual(expect.any(String));
    const stored = store.snapshot().workflowSchedules.find((item) => item.id === schedule.id)!;
    expect(stored.claimToken).toBeUndefined();
    expect(result.schedule).toEqual(stored);
  });
});

describe("workflowScheduleResultForCaller", () => {
  it("copies the result, leaving the raw result and its row untouched for the in-hub caller", async () => {
    const { store, schedule } = storeWithClaimedSchedule();
    const raw = await runWorkflowScheduleNowViaStore(store, {
      workspaceId: WS, projectId: PROJECT, actorId: OTHER, surface: "claude-code", scheduleId: schedule.id, now: NOW
    });
    expect(raw.schedule.claimToken).toBe(CLAIM);

    const projected = workflowScheduleResultForCaller(raw);
    expect(projected).not.toBe(raw);
    expect(projected.schedule).not.toBe(raw.schedule);
    expect(Object.keys(projected.schedule)).not.toContain("claimToken");
    expect(projected).toMatchObject({ skipped: true, existing: true });
    expect(raw.schedule.claimToken).toBe(CLAIM);
  });
});

describe("workflowSchedulesDueResultForCaller", () => {
  it("projects both lists and keeps an empty batch empty", () => {
    expect(workflowSchedulesDueResultForCaller({ ran: [], skipped: [] })).toEqual({ ran: [], skipped: [] });

    const { store, schedule } = storeWithClaimedSchedule();
    const row = store.snapshot().workflowSchedules.find((item) => item.id === schedule.id)!;
    const projected = workflowSchedulesDueResultForCaller({ ran: [{ schedule: row, existing: true }], skipped: [row] });
    expect(JSON.stringify(projected)).not.toContain(CLAIM);
    expect(projected.ran[0]).toMatchObject({ existing: true, schedule: { id: schedule.id, claimedByActorId: HOLDER } });
    expect(projected.skipped[0]).toMatchObject({ id: schedule.id, claimLeaseExpiresAt: LEASE });
    expect(row.claimToken).toBe(CLAIM);
  });
});
