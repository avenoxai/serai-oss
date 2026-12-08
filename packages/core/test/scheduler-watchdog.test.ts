import "../src/scheduler-runners.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SupabaseClient } from "@supabase/supabase-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  readScheduleWatchdogState,
  runDueWorkflowSchedulesViaStore,
  runWorkflowScheduleNowViaStore,
  SCHEDULE_WATCHDOG_MISSED_TICKS
} from "../src/scheduler.js";
import { createEmptyDataset, InMemoryHubStore, JsonlHubStore } from "../src/store.js";
import { SupabaseHubStore } from "../src/supabase-store.js";
import type { HubDataset, WorkflowSchedule } from "../src/types.js";

const WS = "ws_scheduler_watchdog";
const PROJECT = "proj_scheduler_watchdog";
const ACTOR = "actor_scheduler_watchdog";
const NOW = "2026-07-16T12:03:00.000Z";

function schedule(overrides: Partial<WorkflowSchedule> = {}): WorkflowSchedule {
  return {
    id: "schedule_watchdog",
    workspaceId: WS,
    projectId: PROJECT,
    scope: "project",
    name: "Watchdog fixture",
    actorId: ACTOR,
    surface: "codex",
    status: "active",
    targetKind: "tool",
    targetToolName: "hub_context",
    intervalMinutes: 1,
    nextRunAt: "2026-07-16T12:01:00.000Z",
    createdBy: ACTOR,
    createdAt: "2026-07-16T12:00:00.000Z",
    updatedAt: "2026-07-16T12:00:00.000Z",
    ...overrides
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(NOW));
});

afterEach(() => vi.useRealTimers());

describe("scheduler watchdog", () => {
  it("turns overdue after exactly three missed cadence ticks", () => {
    expect(SCHEDULE_WATCHDOG_MISSED_TICKS).toBe(3);
    expect(readScheduleWatchdogState(schedule(), "2026-07-16T12:02:59.999Z")).toMatchObject({
      missedTicks: 2,
      overdue: false
    });
    expect(readScheduleWatchdogState(schedule(), NOW)).toMatchObject({
      lastAttemptAt: null,
      lastSuccessAt: null,
      cadenceMs: 60_000,
      missedTicks: 3,
      overdue: true
    });
  });

  it("persists last-attempt and last-success when a due tick materializes", () => {
    const dataset = createEmptyDataset();
    dataset.workflowSchedules.push(schedule());
    const store = new InMemoryHubStore(dataset);

    const result = store.runDueWorkflowSchedules({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: "codex",
      now: NOW
    });

    expect(result.ran).toHaveLength(1);
    expect(store.snapshot().workflowSchedules[0]?.metadata).toMatchObject({
      schedulerLastAttemptAt: NOW,
      schedulerLastSuccessAt: NOW
    });
    expect(readScheduleWatchdogState(store.snapshot().workflowSchedules[0]!, NOW)).toMatchObject({
      lastAttemptAt: NOW,
      lastSuccessAt: NOW,
      missedTicks: 0,
      overdue: false
    });
  });

  it("persists a failed attempt without advancing last-success", () => {
    const dataset = createEmptyDataset();
    dataset.workflowSchedules.push(schedule({
      targetKind: "recipe",
      targetToolName: undefined,
      targetRecipeId: "missing_recipe"
    }));
    const store = new InMemoryHubStore(dataset);

    const result = store.runDueWorkflowSchedules({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: "codex",
      now: NOW
    });

    expect(result.ran).toHaveLength(0);
    expect(result.skipped).toHaveLength(1);
    expect(store.snapshot().workflowSchedules[0]?.metadata).toMatchObject({
      schedulerLastAttemptAt: NOW,
      lastRunErrorAt: NOW
    });
    expect(store.snapshot().workflowSchedules[0]?.metadata?.schedulerLastSuccessAt).toBeUndefined();
    expect(readScheduleWatchdogState(store.snapshot().workflowSchedules[0]!, NOW).overdue).toBe(true);
  });

  it("does not let a repeatedly-skipping operation schedule mask a broken cadence as success", () => {
    // Regression: appendSkippedScheduleState used to stamp schedulerLastSuccessAt on every
    // skip, so an operation schedule with a missing target refreshed its success timestamp
    // each poll and never read overdue. A skip is an attempt, not a success.
    const dataset = createEmptyDataset();
    dataset.workflowSchedules.push(schedule({
      id: "schedule_operation_skip",
      targetKind: "operation",
      targetToolName: undefined,
      targetOperationId: undefined
    }));
    const store = new InMemoryHubStore(dataset);

    // Poll well past three cadence intervals; every poll skips (no operation target).
    for (const tick of ["2026-07-16T12:01:30.000Z", "2026-07-16T12:03:30.000Z", "2026-07-16T12:05:30.000Z"]) {
      const result = store.runDueWorkflowSchedules({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: "codex", now: tick });
      expect(result.ran).toHaveLength(0);
      expect(result.skipped).toHaveLength(1);
    }

    const settled = store.snapshot().workflowSchedules[0]!;
    expect(settled.metadata?.schedulerLastSuccessAt).toBeUndefined();
    expect(settled.metadata?.lastSkipReason).toBe("operation-target-missing");
    const state = readScheduleWatchdogState(settled, "2026-07-16T12:05:30.000Z");
    expect(state.missedTicks).toBeGreaterThanOrEqual(SCHEDULE_WATCHDOG_MISSED_TICKS);
    expect(state.overdue).toBe(true);
  });

  it("rejects an unparseable sweep clock before selecting or mutating any schedule", async () => {
    const dataset = createEmptyDataset();
    dataset.workflowSchedules.push(schedule());
    const store = new InMemoryHubStore(dataset);
    const before = structuredClone(store.snapshot().workflowSchedules);
    const input = { workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: "codex" as const, now: "not-a-date" };

    expect(() => store.runDueWorkflowSchedules(input)).toThrow(/sweep now must be an ISO timestamp/);
    await expect(runDueWorkflowSchedulesViaStore(store, input)).rejects.toThrow(/sweep now must be an ISO timestamp/);
    expect(store.snapshot().workflowSchedules).toEqual(before);
  });

  it("keeps non-recurring schedules unknown and rejects invalid clocks", () => {
    expect(readScheduleWatchdogState(schedule({ intervalMinutes: undefined }), NOW)).toMatchObject({
      cadenceMs: null,
      missedTicks: null,
      overdue: false
    });
    expect(() => readScheduleWatchdogState(schedule(), "bad-clock"))
      .toThrow(/Scheduler watchdog now must be an ISO timestamp; got bad-clock\./);
  });
});

// 2026-10-04T12:00:00+03:00 is 09:00Z. Compared as a string it sorts after "2026-10-04T10:00:00.000Z"
// (so it was hours late) and before "2026-10-04T13:00:00+03:00" clocks written in the same offset.
describe("a numeric-offset instant is ordered by the instant", () => {
  const OFFSET_DUE = "2026-10-04T12:00:00+03:00";
  const input = { workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: "codex" as const };

  function legacySeeded(nextRunAt: string): HubDataset {
    const dataset = createEmptyDataset();
    dataset.workflowSchedules.push(schedule({ nextRunAt }));
    return dataset;
  }

  it.each([
    ["Z clock after the instant", "2026-10-04T10:00:00.000Z", 1],
    ["Z clock before the instant", "2026-10-04T08:30:00.000Z", 0],
    ["offset clock after the instant", "2026-10-04T13:00:00+03:00", 1],
    ["offset clock before the instant", "2026-10-04T11:30:00+03:00", 0]
  ] as const)("a stored offset nextRunAt with a %s", async (_label, now, ran) => {
    expect(new InMemoryHubStore(legacySeeded(OFFSET_DUE)).runDueWorkflowSchedules({ ...input, now }).ran).toHaveLength(ran);
    const viaStore = await runDueWorkflowSchedulesViaStore(new InMemoryHubStore(legacySeeded(OFFSET_DUE)), { ...input, now });
    expect(viaStore.ran).toHaveLength(ran);
  });

  it("a Z nextRunAt with an offset clock", () => {
    const due = new InMemoryHubStore(legacySeeded("2026-10-04T09:00:00.000Z"));
    expect(due.runDueWorkflowSchedules({ ...input, now: "2026-10-04T12:30:00+03:00" }).ran).toHaveLength(1);
    const early = new InMemoryHubStore(legacySeeded("2026-10-04T09:00:00.000Z"));
    expect(early.runDueWorkflowSchedules({ ...input, now: "2026-10-04T11:30:00+03:00" }).ran).toHaveLength(0);
  });

  it("creating a schedule stores the UTC instant and the sweep honours it", () => {
    const store = new InMemoryHubStore(createEmptyDataset());
    const created = store.createWorkflowSchedule({
      ...input,
      name: "Offset schedule",
      targetKind: "tool",
      targetToolName: "hub_context",
      nextRunAt: OFFSET_DUE
    });
    expect(created.schedule.nextRunAt).toBe("2026-10-04T09:00:00.000Z");
    expect(store.runDueWorkflowSchedules({ ...input, now: "2026-10-04T08:30:00.000Z" }).ran).toHaveLength(0);
    expect(store.runDueWorkflowSchedules({ ...input, now: "2026-10-04T10:00:00.000Z" }).ran).toHaveLength(1);
  });
});

// The sweep's order is observable without running anything: a due row that is not active is pushed to
// `skipped` in sweep order, so paused rows read back exactly what the filter and the sort decided.
describe("the due sweep orders stored instants as a total order", () => {
  const input = { workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: "codex" as const };
  const SWEEP_NOW = "2026-10-04T10:00:00.000Z";

  function seeded(rows: ReadonlyArray<readonly [id: string, nextRunAt: string]>): HubDataset {
    const dataset = createEmptyDataset();
    for (const [id, nextRunAt] of rows) dataset.workflowSchedules.push(schedule({ id, nextRunAt, status: "paused" }));
    return dataset;
  }

  async function sweepOrders(rows: ReadonlyArray<readonly [string, string]>, now = SWEEP_NOW): Promise<string[]> {
    const sync = new InMemoryHubStore(seeded(rows)).runDueWorkflowSchedules({ ...input, now });
    const viaStore = await runDueWorkflowSchedulesViaStore(new InMemoryHubStore(seeded(rows)), { ...input, now });
    expect(sync.ran).toEqual([]);
    expect(viaStore.skipped.map((row) => row.id)).toEqual(sync.skipped.map((row) => row.id));
    return sync.skipped.map((row) => row.id);
  }

  // 09:00Z, 08:30Z and 09:45Z. As strings they sort minus4 ("05:45"), zulu ("08:30"), plus3 ("12:00").
  const MIXED = [
    ["plus3", "2026-10-04T12:00:00+03:00"],
    ["zulu", "2026-10-04T08:30:00.000Z"],
    ["minus4", "2026-10-04T05:45:00-04:00"]
  ] as const;

  it("runs mixed-offset rows in instant order, whatever order they were stored in", async () => {
    expect(await sweepOrders(MIXED)).toEqual(["zulu", "plus3", "minus4"]);
    expect(await sweepOrders([...MIXED].reverse())).toEqual(["zulu", "plus3", "minus4"]);
  });

  it("leaves out a mixed-offset row whose instant is after the clock", async () => {
    // 09:30Z: minus4 (09:45Z) is not due although its string sorts below the clock's.
    expect(await sweepOrders(MIXED, "2026-10-04T09:30:00.000Z")).toEqual(["zulu", "plus3"]);
    expect(await sweepOrders(MIXED, "2026-10-04T12:30:00+03:00")).toEqual(["zulu", "plus3"]);
  });

  it("treats an instant equal to the clock as due, in every spelling of that instant", async () => {
    const equal = [
      ["offset", "2026-10-04T13:00:00+03:00"],
      ["bare", "2026-10-04T10:00:00Z"],
      ["fraction", "2026-10-04T10:00:00.000Z"]
    ] as const;
    // Equal instants keep one deterministic order (their string), not the order they were stored in.
    expect(await sweepOrders(equal)).toEqual(["fraction", "bare", "offset"]);
    expect(await sweepOrders([...equal].reverse())).toEqual(["fraction", "bare", "offset"]);
    // One nanosecond later is not due against the same clock.
    expect(await sweepOrders([["late", "2026-10-04T10:00:00.000000001Z"]])).toEqual([]);
  });

  it("orders sub-millisecond instants exactly", async () => {
    const rows = [["later", "2026-10-04T09:00:00.000500Z"], ["earlier", "2026-10-04T12:00:00.000400+03:00"]] as const;
    expect(await sweepOrders(rows)).toEqual(["earlier", "later"]);
  });

  it("keeps the string compare for a stored value that does not parse, after every real instant", async () => {
    // Neither parses (no zone, a space for the T). A space sorts below "T", so both read as due, as before.
    const unparseable = [["junk-b", "2026-10-04 09:00"], ["junk-a", "2026-10-03 nope"]] as const;
    const expected = ["zulu", "plus3", "minus4", "junk-a", "junk-b"];
    expect(await sweepOrders([...unparseable, ...MIXED])).toEqual(expected);
    expect(await sweepOrders([...MIXED, ...unparseable].reverse())).toEqual(expected);
    expect(await sweepOrders([MIXED[0], unparseable[0], MIXED[1], unparseable[1], MIXED[2]])).toEqual(expected);
    // A value that does not parse and sorts above the clock stays not due.
    expect(await sweepOrders([["zoneless", "2026-10-04T11:00:00"], ["far", "not-a-date"]])).toEqual([]);
  });
});

// The sweep orders schedules against its clock as STRINGS, so both the stored nextRunAt and an
// injected clock have to be strict ISO instants. A value Date.parse merely tolerates is as wrong as
// one it rejects: it sorts above every stored timestamp (everything due) or below it (nothing due).
describe("schedule clocks are strict ISO instants on every store", () => {
  const NOT_INSTANTS = [
    ["free text", "not-a-date"],
    ["an empty string", ""],
    ["a locale date that sorts below every ISO clock", "10/05/2026"],
    ["a month name that sorts above every ISO clock", "Dec 2026"],
    ["a date with no time", "2026-07-16"],
    ["a time with no zone", "2026-07-16T12:03:00"],
    ["a calendar-impossible day Date.parse would move", "2026-02-30T00:00:00.000Z"]
  ] as const;

  const temporaryDirectories: string[] = [];
  afterEach(() => {
    for (const directory of temporaryDirectories.splice(0)) rmSync(directory, { recursive: true, force: true });
  });

  /** A Supabase client that fails the test if the refused call reaches it at all. */
  function untouchedClient(calls: string[]): SupabaseClient {
    return {
      from: (table: string) => {
        calls.push(`from:${table}`);
        throw new Error(`unexpected database read or write on ${table}`);
      },
      rpc: (name: string) => {
        calls.push(`rpc:${name}`);
        throw new Error(`unexpected database rpc ${name}`);
      }
    } as unknown as SupabaseClient;
  }

  function stores(seed: () => HubDataset) {
    const directory = mkdtempSync(join(tmpdir(), "serai-schedule-clock-"));
    temporaryDirectories.push(directory);
    const databaseCalls: string[] = [];
    return {
      databaseCalls,
      all: [
        ["in-memory", new InMemoryHubStore(seed())],
        ["jsonl", new JsonlHubStore(seed(), join(directory, "events.jsonl"))],
        ["supabase", new SupabaseHubStore(seed(), {
          url: "http://127.0.0.1:1",
          serviceRoleKey: ["sk", "FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx"].join("-"),
          client: untouchedClient(databaseCalls)
        })]
      ] as const
    };
  }

  function seeded(): HubDataset {
    const dataset = createEmptyDataset();
    dataset.workflowSchedules.push(schedule());
    return dataset;
  }

  it.each(NOT_INSTANTS)("refuses %s as nextRunAt and writes no schedule or receipt", (_label, nextRunAt) => {
    const { all, databaseCalls } = stores(createEmptyDataset);
    for (const [name, store] of all) {
      expect(() =>
        store.createWorkflowSchedule({
          workspaceId: WS,
          projectId: PROJECT,
          actorId: ACTOR,
          surface: "codex",
          name: "Refused schedule",
          targetKind: "tool",
          targetToolName: "hub_context",
          nextRunAt
        }), name
      ).toThrow(/^Workflow schedule nextRunAt must be an ISO timestamp; got /);
      expect(store.snapshot().workflowSchedules, name).toEqual([]);
      expect(store.snapshot().receipts, name).toEqual([]);
    }
    expect(databaseCalls).toEqual([]);
  });

  it.each([
    ["zero", 0],
    ["a negative count", -5],
    ["a fraction", 1.5],
    ["NaN", Number.NaN],
    ["Infinity", Number.POSITIVE_INFINITY],
    ["null", null],
    ["a numeric string", "60"]
  ])("refuses %s as intervalMinutes and writes no schedule or receipt", (_label, intervalMinutes) => {
    const { all, databaseCalls } = stores(createEmptyDataset);
    for (const [name, store] of all) {
      expect(() =>
        store.createWorkflowSchedule({
          workspaceId: WS,
          projectId: PROJECT,
          actorId: ACTOR,
          surface: "codex",
          name: "Refused schedule",
          targetKind: "tool",
          targetToolName: "hub_context",
          nextRunAt: NOW,
          intervalMinutes: intervalMinutes as unknown as number
        }), name
      ).toThrow(/^Workflow schedule intervalMinutes must be a positive integer when provided\.$/);
      expect(store.snapshot().workflowSchedules, name).toEqual([]);
      expect(store.snapshot().receipts, name).toEqual([]);
    }
    expect(databaseCalls).toEqual([]);
  });

  it.each([
    ["no interval (a one-shot)", undefined],
    ["the smallest interval", 1],
    ["a weekly interval", 7 * 24 * 60]
  ])("accepts %s", (_label, intervalMinutes) => {
    const { all } = stores(createEmptyDataset);
    // The Supabase store would go on to persist; acceptance is a planner property, so the two
    // local stores are enough here.
    for (const [name, store] of all.filter(([storeName]) => storeName !== "supabase")) {
      const created = store.createWorkflowSchedule({
        workspaceId: WS,
        projectId: PROJECT,
        actorId: ACTOR,
        surface: "codex",
        name: "Accepted schedule",
        targetKind: "tool",
        targetToolName: "hub_context",
        nextRunAt: NOW,
        intervalMinutes
      });
      expect(created.schedule.intervalMinutes, name).toBe(intervalMinutes);
      expect(store.snapshot().workflowSchedules, name).toHaveLength(1);
    }
  });

  it.each([0, -5, 1.5])("does not re-validate a stored schedule whose interval is %s when it is paused", (intervalMinutes) => {
    // Rows written before the refusal existed (the local stores never checked) must stay operable.
    const seededWithInterval = (): HubDataset => {
      const dataset = createEmptyDataset();
      dataset.workflowSchedules.push(schedule({ intervalMinutes }));
      return dataset;
    };
    const { all } = stores(seededWithInterval);
    for (const [name, store] of all.filter(([storeName]) => storeName !== "supabase")) {
      const paused = store.pauseWorkflowSchedule({
        workspaceId: WS,
        projectId: PROJECT,
        actorId: ACTOR,
        scheduleId: "schedule_watchdog"
      });
      expect(paused.schedule, name).toMatchObject({ status: "paused", intervalMinutes });
    }
  });

  it.each(NOT_INSTANTS)("refuses %s as the sweep clock and leaves every schedule as it was", async (_label, now) => {
    const { all, databaseCalls } = stores(seeded);
    const input = { workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: "codex" as const, now };
    for (const [name, store] of all) {
      const before = structuredClone(store.snapshot().workflowSchedules);
      expect(() => store.runDueWorkflowSchedules(input), name)
        .toThrow(/^Workflow schedule sweep now must be an ISO timestamp; got /);
      await expect(runDueWorkflowSchedulesViaStore(store, input), name)
        .rejects.toThrow(/^Workflow schedule sweep now must be an ISO timestamp; got /);
      expect(store.snapshot().workflowSchedules, name).toEqual(before);
      expect(store.snapshot().workflowTasks ?? [], name).toEqual([]);
    }
    expect(databaseCalls).toEqual([]);
  });

  it("still accepts a zoned instant, and an omitted clock reads the host clock", () => {
    const dataset = seeded();
    const store = new InMemoryHubStore(dataset);
    const input = { workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: "codex" as const };

    // One second before the fixture's 12:01 nextRunAt: nothing is due yet.
    expect(store.runDueWorkflowSchedules({ ...input, now: "2026-07-16T12:00:59.000Z" })).toEqual({ ran: [], skipped: [] });

    // No clock supplied: the frozen host clock (12:03) decides, and it is what gets recorded.
    const result = store.runDueWorkflowSchedules(input);
    expect(result.ran).toHaveLength(1);
    expect(store.snapshot().workflowSchedules[0]?.metadata).toMatchObject({ schedulerLastAttemptAt: NOW });

    const created = store.createWorkflowSchedule({
      ...input,
      name: "Accepted schedule",
      targetKind: "tool",
      targetToolName: "hub_context",
      nextRunAt: "2026-07-17T09:00:00+03:00"
    });
    expect(created.schedule.nextRunAt).toBe("2026-07-17T06:00:00.000Z");
  });
});

describe("workflow schedule run-now clock", () => {
  const runInput = (now: string) => ({
    workspaceId: WS,
    projectId: PROJECT,
    actorId: ACTOR,
    surface: "codex" as const,
    scheduleId: "schedule_watchdog",
    idempotencyKey: "run-now-clock",
    now
  });

  it("rejects an unparseable now before claiming the schedule", () => {
    const dataset = createEmptyDataset();
    dataset.workflowSchedules.push(schedule());
    const store = new InMemoryHubStore(dataset);
    const before = structuredClone(store.snapshot());

    expect(() => store.runWorkflowScheduleNow(runInput("not-a-date")))
      .toThrow(/^Workflow schedule run now must be an ISO timestamp; got "not-a-date"\.$/);
    expect(store.snapshot().workflowSchedules).toEqual(before.workflowSchedules);
    expect(store.snapshot().workflowTasks).toEqual(before.workflowTasks);
  });

  it("does not write an unparseable now into a schedule whose task already exists", () => {
    // The task for this key is committed but the schedule row was never advanced (for example a
    // crash between the two writes). Re-running the key repairs the row with the caller's clock.
    const dataset = createEmptyDataset();
    dataset.workflowSchedules.push(schedule());
    const first = new InMemoryHubStore(dataset);
    expect(first.runWorkflowScheduleNow(runInput(NOW)).task).toBeDefined();
    const crashed = first.snapshot();
    crashed.workflowSchedules = [schedule()];
    const store = new InMemoryHubStore(crashed);

    expect(() => store.runWorkflowScheduleNow(runInput("not-a-date")))
      .toThrow(/^Workflow schedule run now must be an ISO timestamp; got "not-a-date"\.$/);
    expect(store.snapshot().workflowSchedules).toEqual([schedule()]);
  });

  // The run-now clock is written into the row and into the claim lease, and the sweep compares those
  // as strings: the rule is the strict instant nextRunAt and the sweep clock use, not Date.parse.
  it.each([
    ["an empty string", ""],
    ["a locale date Date.parse accepts", "10/05/2026"],
    ["a month name Date.parse accepts", "Dec 2026"],
    ["a date with no time", "2026-07-16"],
    ["a time with no zone", "2026-07-16T12:03:00"],
    ["a calendar-impossible day Date.parse would move", "2026-02-30T00:00:00.000Z"]
  ] as const)("refuses %s as the run-now clock on every store and writes nothing", async (_label, now) => {
    const directory = mkdtempSync(join(tmpdir(), "serai-run-now-clock-"));
    try {
      const databaseCalls: string[] = [];
      const seed = () => {
        const dataset = createEmptyDataset();
        dataset.workflowSchedules.push(schedule());
        return dataset;
      };
      const stores = [
        ["in-memory", new InMemoryHubStore(seed())],
        ["jsonl", new JsonlHubStore(seed(), join(directory, "events.jsonl"))],
        ["supabase", new SupabaseHubStore(seed(), {
          url: "http://127.0.0.1:1",
          serviceRoleKey: ["sk", "FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx"].join("-"),
          client: {
            from: (table: string) => {
              databaseCalls.push(`from:${table}`);
              throw new Error(`unexpected database read or write on ${table}`);
            },
            rpc: (name: string) => {
              databaseCalls.push(`rpc:${name}`);
              throw new Error(`unexpected database rpc ${name}`);
            }
          } as unknown as SupabaseClient
        })]
      ] as const;
      for (const [name, store] of stores) {
        const before = structuredClone(store.snapshot().workflowSchedules);
        expect(() => store.runWorkflowScheduleNow(runInput(now)), name)
          .toThrow(/^Workflow schedule run now must be an ISO timestamp; got /);
        await expect(runWorkflowScheduleNowViaStore(store, runInput(now)), name)
          .rejects.toThrow(/^Workflow schedule run now must be an ISO timestamp; got /);
        expect(store.snapshot().workflowSchedules, name).toEqual(before);
        expect(store.snapshot().workflowTasks ?? [], name).toEqual([]);
        expect(store.snapshot().receipts ?? [], name).toEqual([]);
      }
      expect(databaseCalls).toEqual([]);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("still runs with a zoned instant and with no clock supplied", () => {
    const dataset = createEmptyDataset();
    dataset.workflowSchedules.push(schedule(), schedule({ id: "schedule_watchdog_host_clock" }));
    const store = new InMemoryHubStore(dataset);

    expect(store.runWorkflowScheduleNow(runInput("2026-07-16T15:03:00+03:00")).task).toBeDefined();
    const { now: _omitted, ...withoutClock } = runInput(NOW);
    const hostClock = store.runWorkflowScheduleNow({ ...withoutClock, scheduleId: "schedule_watchdog_host_clock", idempotencyKey: "host-clock" });
    expect(hostClock.task).toBeDefined();
    expect(hostClock.schedule.lastRunAt).toBe(NOW);
  });
});

describe("workflow schedule run-now dueAt", () => {
  const runInput = (dueAt: string) => ({
    workspaceId: WS,
    projectId: PROJECT,
    actorId: ACTOR,
    surface: "codex" as const,
    scheduleId: "schedule_watchdog",
    idempotencyKey: "run-now-due-at",
    now: NOW,
    dueAt
  });

  it.each([
    ["an empty string", ""],
    ["a locale date Date.parse accepts", "10/05/2026"],
    ["a month name Date.parse accepts", "Dec 2026"],
    ["a time with no zone", "2026-07-16T12:03:00"]
  ] as const)("refuses %s as dueAt and writes nothing", async (_label, dueAt) => {
    const dataset = createEmptyDataset();
    dataset.workflowSchedules.push(schedule());
    const store = new InMemoryHubStore(dataset);
    const before = structuredClone(store.snapshot().workflowSchedules);

    expect(() => store.runWorkflowScheduleNow(runInput(dueAt)))
      .toThrow(/^Workflow schedule run dueAt must be an ISO timestamp; got /);
    await expect(runWorkflowScheduleNowViaStore(store, runInput(dueAt)))
      .rejects.toThrow(/^Workflow schedule run dueAt must be an ISO timestamp; got /);
    expect(store.snapshot().workflowSchedules).toEqual(before);
    expect(store.snapshot().workflowTasks ?? []).toEqual([]);
    expect(store.snapshot().receipts ?? []).toEqual([]);
  });

  it.each([
    ["Z", "2026-07-16T12:00:00.000Z"],
    ["a numeric offset", "2026-07-16T15:00:00+03:00"]
  ] as const)("still runs with a dueAt in %s", (_label, dueAt) => {
    const dataset = createEmptyDataset();
    dataset.workflowSchedules.push(schedule());
    const store = new InMemoryHubStore(dataset);

    expect(store.runWorkflowScheduleNow(runInput(dueAt)).task).toBeDefined();
  });
});
