import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createDemoDataset } from "../src/fixtures.js";
import "../src/scheduler-runners.js";
import { InMemoryHubStore, JsonlHubStore } from "../src/store.js";
import { SqliteHubStore } from "../src/store/sqlite.js";

const SCOPE = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_hermes", surface: "codex" as const };
const NOW = "2026-09-18T12:00:00.000Z";
const DUE = "2026-09-18T11:00:00.000Z";
const FUTURE = "2026-09-18T13:00:00.000Z";

type Store = InMemoryHubStore;
type Summary = Record<string, unknown>;
type Scenario = { name: string; run(store: Store): Summary; inspect(store: Store): Summary };
type Backend = { name: string; durable: boolean; open(path: string): Store };

let tempDir: string;
const sqliteStores = new Set<SqliteHubStore>();

function backends(): Backend[] {
  return [
    { name: "InMemoryHubStore", durable: false, open: () => new InMemoryHubStore(createDemoDataset()) },
    { name: "JsonlHubStore", durable: true, open: (path) => new JsonlHubStore(createDemoDataset(), path) },
    {
      name: "SqliteHubStore",
      durable: true,
      open: (path) => {
        const store = new SqliteHubStore(createDemoDataset(), path);
        sqliteStores.add(store);
        return store;
      }
    }
  ];
}

function scheduleState(store: Store, name: string): Summary {
  const snapshot = store.snapshot();
  const schedule = snapshot.workflowSchedules.find((row) => row.name === name);
  const tasks = snapshot.workflowTasks.filter((row) => row.scheduleId === schedule?.id);
  const receipts = snapshot.receipts.filter((row) => tasks.some((task) => task.receiptId === row.id));
  return {
    present: Boolean(schedule),
    status: schedule?.status,
    nextRunAt: schedule?.nextRunAt,
    lastRunAt: schedule?.lastRunAt,
    claimCleared: !schedule?.claimToken,
    taskCount: tasks.length,
    taskStatuses: tasks.map((task) => task.status),
    receiptCount: receipts.length,
    receiptStatuses: receipts.map((receipt) => receipt.status)
  };
}

const runNow: Scenario = {
  name: "schedule run-now",
  run(store) {
    const schedule = store.createWorkflowSchedule({
      ...SCOPE,
      name: "parity-run-now",
      targetKind: "tool",
      targetToolName: "parity_tool",
      nextRunAt: FUTURE,
      intervalMinutes: 60,
      now: DUE
    }).schedule;
    const input = { ...SCOPE, scheduleId: schedule.id, dueAt: FUTURE, now: NOW, idempotencyKey: "parity-run-now-fire" };
    const first = store.runWorkflowScheduleNow(input);
    const replay = store.runWorkflowScheduleNow(input);
    return { ...runNow.inspect(store), firstExisting: Boolean(first.existing), replayExisting: Boolean(replay.existing) };
  },
  inspect: (store) => scheduleState(store, "parity-run-now")
};

const dueDispatch: Scenario = {
  name: "due schedule dispatch",
  run(store) {
    store.createWorkflowSchedule({
      ...SCOPE,
      name: "parity-due",
      targetKind: "tool",
      targetToolName: "parity_tool",
      nextRunAt: DUE,
      intervalMinutes: 120,
      now: DUE
    });
    store.createWorkflowSchedule({
      ...SCOPE,
      name: "parity-future",
      targetKind: "tool",
      targetToolName: "parity_tool",
      nextRunAt: FUTURE,
      intervalMinutes: 60,
      now: DUE
    });
    const first = store.runDueWorkflowSchedules({ ...SCOPE, now: NOW });
    const replay = store.runDueWorkflowSchedules({ ...SCOPE, now: NOW });
    return {
      ...dueDispatch.inspect(store),
      firstRan: first.ran.length,
      replayRan: replay.ran.length,
      futureTaskCount: (scheduleState(store, "parity-future").taskCount as number)
    };
  },
  inspect: (store) => scheduleState(store, "parity-due")
};

function inboundState(store: Store): Summary {
  const snapshot = store.snapshot();
  const trigger = snapshot.triggerRegistrations.find((row) => row.name === "parity-inbound");
  const events = snapshot.inboundEvents.filter((row) => row.externalEventId === "evt_parity_claim");
  const tasks = snapshot.workflowTasks.filter((row) => row.triggerId === trigger?.id && row.kind === "triggered-run");
  const event = events[0];
  return {
    triggerPresent: Boolean(trigger),
    eventCount: events.length,
    eventStatus: event?.status,
    eventLinksTask: Boolean(event?.workflowTaskId && tasks.some((task) => task.id === event.workflowTaskId)),
    taskCount: tasks.length,
    taskStatus: tasks[0]?.status,
    taskLinksEvent: tasks[0]?.inboundEventId === event?.id,
    receiptStatus: snapshot.receipts.find((row) => row.id === tasks[0]?.receiptId)?.status
  };
}

const inboundClaim: Scenario = {
  name: "inbound trigger event claim",
  run(store) {
    const trigger = store.registerTrigger({
      ...SCOPE,
      kind: "webhook",
      managedBy: "code",
      name: "parity-inbound",
      sourceProvider: "parity",
      sourceEvent: "claim.requested",
      codePath: "workflows/parity.ts",
      codeSymbol: "claimRequested",
      targetToolName: "parity_tool"
    }).registration;
    const input = {
      ...SCOPE,
      triggerId: trigger.id,
      sourceProvider: "parity",
      sourceEvent: "claim.requested",
      externalEventId: "evt_parity_claim",
      safePayload: { claim: true },
      now: NOW
    };
    const first = store.recordInboundEventAndDispatch(input);
    const replay = store.recordInboundEventAndDispatch(input);
    return { ...inboundClaim.inspect(store), firstIdempotent: first.idempotent, replayIdempotent: replay.idempotent };
  },
  inspect: inboundState
};

const scenarios = [runNow, dueDispatch, inboundClaim];

// Exact, not partial: a backend that stamps a different next slot, leaves the fired task in another
// state or writes a second receipt has to fail here rather than hide behind a subset match.
const EXPECTED = new Map<Scenario, Summary>([
  [runNow, {
    present: true,
    status: "active",
    // The fired slot is the schedule's own FUTURE due time, so the next one is an interval after it.
    nextRunAt: "2026-09-18T14:00:00.000Z",
    lastRunAt: NOW,
    claimCleared: true,
    taskCount: 1,
    taskStatuses: ["waiting_agent"],
    receiptCount: 1,
    receiptStatuses: ["planned"],
    firstExisting: false,
    replayExisting: true
  }],
  [dueDispatch, {
    present: true,
    status: "active",
    nextRunAt: "2026-09-18T13:00:00.000Z",
    lastRunAt: NOW,
    claimCleared: true,
    taskCount: 1,
    taskStatuses: ["waiting_agent"],
    receiptCount: 1,
    receiptStatuses: ["planned"],
    firstRan: 1,
    replayRan: 0,
    futureTaskCount: 0
  }],
  [inboundClaim, {
    triggerPresent: true,
    eventCount: 1,
    eventStatus: "dispatched",
    eventLinksTask: true,
    taskCount: 1,
    taskStatus: "waiting_agent",
    taskLinksEvent: true,
    receiptStatus: "planned",
    firstIdempotent: false,
    replayIdempotent: true
  }]
]);

describe("schedule and trigger store behavioral parity", () => {
  beforeEach(() => {
    tempDir = realpathSync(mkdtempSync(join(tmpdir(), "serai-schedule-parity-")));
    sqliteStores.clear();
    // Every call passes its own clock; pinning the wall clock keeps any internal stamp from
    // depending on the day the suite runs.
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
  });

  afterEach(() => {
    vi.useRealTimers();
    for (const store of sqliteStores) store.close();
    sqliteStores.clear();
    rmSync(tempDir, { recursive: true, force: true });
  });

  describe.each(scenarios)("$name", (scenario) => {
    it.each(backends())("changes state exactly once on $name", (backend) => {
      const summary = scenario.run(backend.open(join(tempDir, `${scenario.name}-${backend.name}`)));
      expect(summary).toEqual(EXPECTED.get(scenario));
    });

    it("is identical on every backend and survives durable reopen", () => {
      const summaries = backends().map((backend, index) => {
        const path = join(tempDir, `${scenario.name}-${index}`);
        const store = backend.open(path);
        const summary = scenario.run(store);
        if (!backend.durable) return summary;
        const persisted = scenario.inspect(store);
        if (store instanceof SqliteHubStore) {
          store.close();
          sqliteStores.delete(store);
        }
        const reopened = backend.open(path);
        expect(scenario.inspect(reopened)).toEqual(persisted);
        return summary;
      });
      expect(summaries.slice(1)).toEqual([summaries[0], summaries[0]]);
    });
  });

  describe("schedule creation target conflicts", () => {
    it.each(backends())("rejects a keyed replay for a different target on $name", (backend) => {
      const store = backend.open(join(tempDir, `target-conflict-${backend.name}`));
      const input = {
        ...SCOPE,
        name: "target-bound schedule",
        targetKind: "tool" as const,
        targetToolName: "hub.get_context",
        nextRunAt: FUTURE,
        idempotencyKey: "target-bound-key",
        now: NOW
      };
      const first = store.createWorkflowSchedule(input);
      const before = structuredClone(store.snapshot());

      expect(() => store.createWorkflowSchedule({ ...input, targetToolName: "github.push_branch" }))
        .toThrow(/^Workflow schedule idempotency key conflicts with a different target\.$/);
      expect(() => store.createWorkflowSchedule({ ...input, targetToolName: undefined }))
        .toThrow(/^Workflow schedule idempotency key conflicts with a different target\.$/);
      expect(store.snapshot()).toEqual(before);

      const replay = store.createWorkflowSchedule({
        ...input,
        actorId: "agent_claude_code",
        name: "replay from another actor"
      });
      expect(replay).toMatchObject({ existing: true, schedule: { id: first.schedule.id, actorId: SCOPE.actorId } });
      expect(store.snapshot().workflowSchedules.filter((row) => row.metadata?.idempotencyKey === input.idempotencyKey)).toHaveLength(1);

      // The stored target survives a reopen: the same target still replays, a different one does not.
      if (backend.durable) {
        const reopened = backend.open(join(tempDir, `target-conflict-${backend.name}`));
        expect(reopened.createWorkflowSchedule(input)).toMatchObject({ existing: true, schedule: { id: first.schedule.id } });
        expect(() => reopened.createWorkflowSchedule({ ...input, targetKind: "workflow", targetToolName: undefined, targetWorkflowId: "wf_other" }))
          .toThrow(/^Workflow schedule idempotency key conflicts with a different target\.$/);
      }
    });

    it.each(backends())("treats a stored null target field as unset on $name", (backend) => {
      const store = backend.open(join(tempDir, `target-null-${backend.name}`));
      const input = {
        ...SCOPE,
        name: "null-target schedule",
        targetKind: "tool" as const,
        targetToolName: "hub.get_context",
        nextRunAt: FUTURE,
        idempotencyKey: "null-target-key",
        now: NOW
      };
      const first = store.createWorkflowSchedule(input);
      // A hydrated row may spell an unset column as null.
      const row = store.snapshot().workflowSchedules.find((item) => item.id === first.schedule.id)!;
      Object.assign(row, { targetRecipeId: null, targetWorkflowId: null, targetOperationId: null });
      expect(store.createWorkflowSchedule(input)).toMatchObject({ existing: true, schedule: { id: first.schedule.id } });
    });
  });
});
