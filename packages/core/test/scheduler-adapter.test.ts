// The stores reach the scheduler through `store/scheduler-adapter.ts`, a dispatch table the
// scheduler fills when it is imported. Each test resets the module registry and imports a fresh
// store graph: that is the slim hook's
// situation, where the store is linked and the scheduler is not.
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { HubDataset } from "../src/types.js";

const SCOPE = { workspaceId: "ws_demo", projectId: "proj_serai" };
const ACTOR = { actorId: "agent_codex", surface: "codex" as const };
const NOW = "2026-06-02T00:00:00.000Z";
const NOT_LOADED = /^scheduler not loaded: import @serai\/core \(or its scheduler module\) before using schedule operations$/;

type InMemoryModule = typeof import("../src/store/in-memory.js");
type Hub = InstanceType<InMemoryModule["InMemoryHubStore"]>;

async function freshStore(): Promise<{ hub: Hub; dataset: () => HubDataset }> {
  const { InMemoryHubStore } = await import("../src/store/in-memory.js");
  const { createDemoDataset } = await import("../src/fixtures.js");
  const hub = new InMemoryHubStore(createDemoDataset());
  return { hub, dataset: () => hub.snapshot() };
}

function schedulesOf(dataset: HubDataset): string {
  return JSON.stringify(dataset.workflowSchedules ?? []);
}

beforeEach(() => {
  vi.resetModules();
});

describe("store schedule operations before the scheduler module is loaded", () => {
  it.each([
    ["listWorkflowSchedules", (hub: Hub) => hub.listWorkflowSchedules(SCOPE)],
    ["createWorkflowSchedule", (hub: Hub) => hub.createWorkflowSchedule({
      ...SCOPE, ...ACTOR, name: "unloaded", targetKind: "tool", targetToolName: "github.push_branch", nextRunAt: NOW, now: NOW
    })],
    ["pauseWorkflowSchedule", (hub: Hub) => hub.pauseWorkflowSchedule({ ...SCOPE, ...ACTOR, scheduleId: "missing", now: NOW })],
    ["runWorkflowScheduleNow", (hub: Hub) => hub.runWorkflowScheduleNow({ ...SCOPE, ...ACTOR, scheduleId: "missing", dueAt: NOW })],
    ["runDueWorkflowSchedules", (hub: Hub) => hub.runDueWorkflowSchedules({ ...SCOPE, ...ACTOR, now: NOW })]
  ] as const)("%s fails loudly instead of returning an empty or partial result", async (_name, call) => {
    const { hub, dataset } = await freshStore();
    const before = schedulesOf(dataset());
    expect(() => call(hub)).toThrow(NOT_LOADED);
    // The refusal happens before any write: an unloaded scheduler never leaves a half-made schedule.
    expect(schedulesOf(dataset())).toBe(before);
  });

  it("links the store without the scheduler: the unloaded state is real, not a fixture artefact", async () => {
    const { hub } = await freshStore();
    expect(() => hub.listWorkflowSchedules(SCOPE)).toThrow(NOT_LOADED);
    // Same registry, now filled by the import alone: no explicit wiring call is needed.
    await import("../src/scheduler.js");
    expect(Array.isArray(hub.listWorkflowSchedules(SCOPE))).toBe(true);
  });
});

describe("store schedule operations once the scheduler module is loaded", () => {
  it("dispatches to the scheduler's own implementations for a full create, list and pause round trip", async () => {
    const scheduler = await import("../src/scheduler.js");
    const { hub, dataset } = await freshStore();
    const listedBefore = hub.listWorkflowSchedules(SCOPE);
    expect(listedBefore).toEqual(scheduler.listWorkflowSchedules(dataset(), SCOPE));

    const { schedule } = hub.createWorkflowSchedule({
      ...SCOPE, ...ACTOR, name: "adapter round trip", targetKind: "tool", targetToolName: "github.push_branch", nextRunAt: NOW, now: NOW
    });
    const listedAfter = hub.listWorkflowSchedules(SCOPE);
    expect(listedAfter.map((row) => row.id)).toContain(schedule.id);
    expect(listedAfter).toHaveLength(listedBefore.length + 1);

    const paused = hub.pauseWorkflowSchedule({ ...SCOPE, ...ACTOR, scheduleId: schedule.id, now: NOW });
    expect(paused.schedule.status).toBe("paused");
  });

  it("the core barrel registers the scheduler, so every normal entrypoint has it", async () => {
    await import("../src/index.js");
    const { hub } = await freshStore();
    expect(Array.isArray(hub.listWorkflowSchedules(SCOPE))).toBe(true);
  });

  it("keeps the scheduler's own error for a real failure rather than the not-loaded refusal", async () => {
    await import("../src/scheduler.js");
    const { hub } = await freshStore();
    expect(() => hub.pauseWorkflowSchedule({ ...SCOPE, ...ACTOR, scheduleId: "schedule_that_does_not_exist", now: NOW }))
      .toThrow(/^Workflow schedule schedule_that_does_not_exist not found in scope\.$/);
  });

  it("replaces, never merges, on re-registration", async () => {
    const scheduler = await import("../src/scheduler.js");
    const adapter = await import("../src/store/scheduler-adapter.js");
    const { dataset } = await freshStore();
    const real = {
      listWorkflowSchedules: scheduler.listWorkflowSchedules,
      createWorkflowScheduleOnStore: scheduler.createWorkflowScheduleOnStore,
      pauseWorkflowScheduleOnStore: scheduler.pauseWorkflowScheduleOnStore,
      runWorkflowScheduleNowOnStore: scheduler.runWorkflowScheduleNowOnStore,
      runDueWorkflowSchedulesOnStore: scheduler.runDueWorkflowSchedulesOnStore
    };
    const sentinel = [] as ReturnType<typeof scheduler.listWorkflowSchedules>;
    adapter.registerInMemoryScheduleOperations({ ...real, listWorkflowSchedules: () => sentinel });
    expect(adapter.listWorkflowSchedules(dataset(), SCOPE)).toBe(sentinel);
    adapter.registerInMemoryScheduleOperations(real);
    expect(adapter.listWorkflowSchedules(dataset(), SCOPE)).toEqual(scheduler.listWorkflowSchedules(dataset(), SCOPE));
  });
});
