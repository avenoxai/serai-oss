import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createDemoDataset, createReceipt, InMemoryHubStore, planWorkflowScheduleRun, type HubStore } from "@serai/core";
import { makeRunEventStore, runEventFixture } from "../../../packages/core/test/helpers/run-event-client.js";
import { handleRunsCommand } from "../src/handlers/runs.js";
import type { WiringReport } from "../src/wire.js";

const WS = "ws_demo";
const PROJECT = "proj_serai";
const ACTOR = "agent_codex";

function baseInput(command: string, flags: Record<string, unknown>, store: HubStore = new InMemoryHubStore(createDemoDataset())) {
  return {
    command,
    flags,
    runtimeStore: store,
    workspaceId: WS,
    projectId: PROJECT,
    actorId: ACTOR,
    argv: [],
    invokeGovernedTool: async () => ({ decision: "executed" }),
    withDoctorHubRoundTrip: async (wiring: WiringReport) => wiring
  };
}

describe("CLI scheduler refactor behavior", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime("2026-05-25T09:00:00.000Z");
  });
  afterEach(() => vi.useRealTimers());

  it.each(["schedules-run-now", "schedules:run-now", "schedules-due", "schedules:due"])(
    "materializes a scoped schedule through %s with the full core runtime",
    async (command) => {
      const store = new InMemoryHubStore(createDemoDataset());
      const now = "2026-05-25T09:00:00.000Z";
      const schedule = store.createWorkflowSchedule({
        workspaceId: WS,
        projectId: PROJECT,
        actorId: ACTOR,
        surface: "codex",
        name: "CLI runner registration",
        targetKind: "tool",
        targetToolName: "hub.get_context",
        nextRunAt: now,
        now
      }).schedule;

      await handleRunsCommand(baseInput(command, {
        surface: "codex", scheduleId: schedule.id, nextRunAt: now
      }, store));

      const tasks = store.snapshot().workflowTasks.filter((task) => task.scheduleId === schedule.id);
      expect(tasks).toHaveLength(1);
      expect(tasks[0]).toMatchObject({ workspaceId: WS, projectId: PROJECT, assignedActorId: ACTOR });
      expect(store.snapshot().workflowSchedules.find((item) => item.id === schedule.id)?.status).toBe("archived");
    }
  );

  it.each([
    ["schedules-pause", "archived"],
    ["schedules:pause", "executed"],
    ["schedules-pause", "unsupported"]
  ])("rejects unsupported schedule status %s --status %s without changing stored state", async (command, status) => {
    const store = new InMemoryHubStore(createDemoDataset());
    const schedule = store.createWorkflowSchedule({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: "codex",
      name: "Pause status validation",
      targetKind: "tool",
      targetToolName: "hub.get_context",
      nextRunAt: "2026-05-26T09:00:00.000Z"
    }).schedule;
    const before = store.snapshot().workflowSchedules;

    await expect(handleRunsCommand({
      ...baseInput(command, { scheduleId: schedule.id, status }, store),
      argv: command.includes(":")
        ? ["schedules", "pause", "--scheduleId", schedule.id, "--status", status]
        : [command, "--scheduleId", schedule.id, `--status=${status}`]
    })).rejects.toThrow(`Unknown schedule pause status "${status}". Expected one of: active, paused`);

    expect(store.snapshot().workflowSchedules).toEqual(before);
  });

  it.each([
    ["paused", false],
    ["active", true]
  ] as const)("applies the supported explicit schedule status %s", async (status, initiallyPaused) => {
    const store = new InMemoryHubStore(createDemoDataset());
    const schedule = store.createWorkflowSchedule({
      workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: "codex",
      name: "Supported pause status", targetKind: "tool", targetToolName: "hub.get_context",
      nextRunAt: "2026-05-26T09:00:00.000Z"
    }).schedule;
    if (initiallyPaused) store.pauseWorkflowSchedule({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, scheduleId: schedule.id });

    await handleRunsCommand({
      ...baseInput("schedules:pause", { scheduleId: schedule.id, status }, store),
      argv: ["schedules", "pause", "--status", status]
    });

    expect(store.snapshot().workflowSchedules.find((item) => item.id === schedule.id)?.status).toBe(status);
  });

  it("treats --status after the argv terminator as positional and keeps the default pause behavior", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const schedule = store.createWorkflowSchedule({
      workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: "codex",
      name: "Terminated pause status", targetKind: "tool", targetToolName: "hub.get_context",
      nextRunAt: "2026-05-26T09:00:00.000Z"
    }).schedule;

    await handleRunsCommand({
      ...baseInput("schedules:pause", { scheduleId: schedule.id, status: "executed" }, store),
      argv: ["schedules", "pause", "--", "--status", "active"]
    });

    expect(store.snapshot().workflowSchedules.find((item) => item.id === schedule.id)?.status).toBe("paused");
  });

});

describe("handleRunsCommand", () => {
  it.each(["run-timeline", "policy-timeline"])("%s keeps explicit filters and bounds when the caller's surface is only a default", async (command) => {
    const dataset = createDemoDataset();
    const selected = [
      runEventFixture(1, { id: "timeline_codex", actorId: ACTOR, surface: "codex" }),
      runEventFixture(2, { id: "timeline_claude", actorId: ACTOR, surface: "claude-code" })
    ];
    dataset.runEvents = [
      ...selected,
      runEventFixture(3, { workspaceId: "foreign" }),
      runEventFixture(4, { projectId: "foreign" }),
      runEventFixture(5, { actorId: "agent_readonly" }),
      runEventFixture(6, { sessionId: "foreign" })
    ];
    const store = new InMemoryHubStore(dataset);
    const read = async (surfaceProvided: boolean | undefined, limit = 16) => await handleRunsCommand({
      ...baseInput(command, { surface: "codex", actor: ACTOR, session: "session_cursor", limit }, store),
      surfaceProvided
    }) as { timeline: { items: Array<{ id: string }> } };

    expect((await read(false)).timeline.items.map((item) => item.id)).toEqual(selected.map((event) => event.id));
    expect((await read(false, 1)).timeline.items.map((item) => item.id)).toEqual(["timeline_claude"]);
    expect((await read(false, 0)).timeline.items).toEqual([]);
    expect((await read(true)).timeline.items.map((item) => item.id)).toEqual(["timeline_codex"]);
    // Direct handler callers that predate parser provenance keep their supplied surface filter.
    expect((await read(undefined)).timeline.items.map((item) => item.id)).toEqual(["timeline_codex"]);
  });

  it.each([-1, -1000, -0.5, "-1", Number.NEGATIVE_INFINITY])(
    "refuses schedules-list --limit %s before returning an ambiguous empty page",
    async (limit) => {
      await expect(handleRunsCommand(baseInput("schedules-list", { limit })))
        .rejects.toThrow(/^schedules-list --limit must be a non-negative integer\.$/);
    }
  );

  it.each([0, -0])("keeps schedules-list --limit %s as an empty page", async (limit) => {
    const result = await handleRunsCommand(baseInput("schedules-list", { limit })) as { schedules: unknown[]; tasks: unknown[] };
    expect(result.schedules).toEqual([]);
    expect(result.tasks).toEqual([]);
  });

  it("starts a scoped run through the runtime store", async () => {
    const store = new InMemoryHubStore(createDemoDataset());

    const result = await handleRunsCommand(baseInput("run-start", {
      surface: "codex",
      title: "Carve lane",
      task: "Move run handlers"
    }, store)) as { run: { id: string; title?: string } };

    expect(result.run.title).toBe("Carve lane");
    expect(store.snapshot().runs.find((run) => run.id === result.run.id)?.task).toBe("Move run handlers");
  });

  it.each(["run-start", "run-event", "run-finish", "run-fail", "run-cancel"])(
    "blocks %s for viewer-backed actors before writing run state",
    async (command) => {
      const store = new InMemoryHubStore(createDemoDataset());
      const runCount = store.snapshot().runs.length;
      const eventCount = store.snapshot().runEvents.length;

      await expect(handleRunsCommand({
        ...baseInput(command, {
          surface: "codex",
          task: "Viewer write attempt"
        }, store),
        actorId: "agent_readonly"
      })).rejects.toThrow(new RegExp(`requires write permission to execute ${command}`));

      expect(store.snapshot().runs).toHaveLength(runCount);
      expect(store.snapshot().runEvents).toHaveLength(eventCount);
    }
  );

  it("preserves the run-event required flag error", async () => {
    await expect(handleRunsCommand(baseInput("run-event", {
      surface: "codex",
      runEvent: "ProgressNoted"
    }))).rejects.toThrow(/run-event requires --runId\./);
  });

  // The parsed CLI flag is a number (`Flags.integer`); the strings cover a raw flag record.
  it.each([0, -1, "0", "-1", "1.5", "not-a-number", ""])(
    "rejects invalid --intervalMinutes %j without creating a one-shot schedule",
    async (intervalMinutes) => {
      const store = new InMemoryHubStore(createDemoDataset());
      const before = store.snapshot().workflowSchedules.length;

      await expect(handleRunsCommand(baseInput("schedules:create", {
        surface: "codex",
        title: "Invalid repeat interval",
        targetKind: "tool",
        targetToolName: "hub.get_context",
        nextRunAt: "2026-09-05T00:00:00.000Z",
        intervalMinutes
      }, store))).rejects.toThrow(/intervalMinutes must be a positive integer/);

      expect(store.snapshot().workflowSchedules).toHaveLength(before);
    }
  );

  it("routes an explicitly workspace-scoped janitor schedule through the governed approval path", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const before = store.snapshot().workflowSchedules.length;
    const invokeGovernedTool = vi.fn(async () => ({
      decision: "needs_approval",
      approval: { id: "approval_fixture" }
    }));

    const result = await handleRunsCommand({
      ...baseInput("schedules:create", {
        surface: "codex",
        title: "Daily system janitor",
        targetKind: "janitor",
        scope: "workspace",
        nextRunAt: "2026-09-05T00:00:00.000Z",
        intervalMinutes: 1440
      }, store),
      invokeGovernedTool
    });

    expect(result).toMatchObject({ decision: "needs_approval", approval: { id: "approval_fixture" } });
    expect(invokeGovernedTool).toHaveBeenCalledOnce();
    expect(invokeGovernedTool).toHaveBeenCalledWith("hub.create_workflow_schedule", expect.objectContaining({
      targetKind: "janitor",
      scope: "workspace",
      nextRunAt: "2026-09-05T00:00:00.000Z"
    }));
    expect(store.snapshot().workflowSchedules).toHaveLength(before);
  });

  it("refuses an implicit project janitor instead of bypassing the governed workspace route", async () => {
    const invokeGovernedTool = vi.fn(async () => ({ decision: "executed" }));

    await expect(handleRunsCommand({
      ...baseInput("schedules:create", {
        surface: "codex",
        targetKind: "janitor",
        nextRunAt: "2026-09-05T00:00:00.000Z"
      }),
      invokeGovernedTool
    })).rejects.toThrow(/requires explicit --scope workspace/);
    expect(invokeGovernedTool).not.toHaveBeenCalled();
  });
});

// `--olderThanHours` is a plain decimal count of hours. `Number()` alone also reads hex, exponent and
// space-padded spellings, so the threshold the reaper applied could differ from the one written.
describe("handleRunsCommand runs:reap --olderThanHours", () => {
  const STARTED_AT = "2026-09-05T00:00:00.000Z";
  const REFUSAL = /^runs reap requires --olderThanHours to be a non-negative number when provided\.$/;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(STARTED_AT);
  });
  afterEach(() => vi.useRealTimers());

  // One run, last active exactly `ageHours` ago when the reap is evaluated.
  async function storeWithRunAged(ageHours: number): Promise<{ store: InMemoryHubStore; runId: string }> {
    const store = new InMemoryHubStore(createDemoDataset());
    const started = await handleRunsCommand(baseInput("run-start", {
      surface: "codex", title: "Reap threshold fixture", task: "age out"
    }, store)) as { run: { id: string } };
    vi.setSystemTime(Date.parse(STARTED_AT) + ageHours * 3_600_000);
    return { store, runId: started.run.id };
  }

  async function reap(store: HubStore, flags: Record<string, unknown>): Promise<{ dryRun?: boolean; ids: string[]; reaped: number }> {
    return await handleRunsCommand(baseInput("runs:reap", { surface: "codex", ...flags }, store)) as {
      dryRun?: boolean; ids: string[]; reaped: number;
    };
  }

  it.each([
    "0x10", "0X10", "0b11", "0o17", " 5 ", "5 ", " 5", "\t5", "5\n", "1e2", "1E2", "5h", "", "   ",
    "+5", "-5", "-0", ".5", "5.", "1.2.3", "1,5", "1_000", "Infinity", "NaN", "\u0665"
  ])("refuses the non-decimal threshold %j and settles nothing", async (threshold) => {
    // Old enough that every numeric reading of the spellings above (16, 5, 100, 0.5 ...) would reap it.
    const { store, runId } = await storeWithRunAged(500);

    await expect(reap(store, { olderThanHours: threshold })).rejects.toThrow(REFUSAL);
    await expect(reap(store, { olderThanHours: threshold, dryRun: true })).rejects.toThrow(REFUSAL);
    await expect(reap(store, { olderThanHours: threshold, abandonStalled: true })).rejects.toThrow(REFUSAL);

    expect(store.snapshot().runs.find((run) => run.id === runId)?.status).toBe("running");
  });

  it("does not read a hex threshold as 16 hours", async () => {
    const { store, runId } = await storeWithRunAged(17);
    // The decimal spelling of the same number does select the run, so the refusal is the only guard.
    expect((await reap(store, { olderThanHours: "16", dryRun: true })).ids).toContain(runId);

    await expect(reap(store, { olderThanHours: "0x10" })).rejects.toThrow(REFUSAL);
    expect(store.snapshot().runs.find((run) => run.id === runId)?.status).toBe("running");
  });

  it.each([
    ["0", 1, true],
    ["12", 13, true],
    ["12", 11, false],
    ["1.5", 2, true],
    ["1.5", 1, false],
    ["007", 8, true],
    ["007", 6, false]
  ])("applies the decimal threshold %j to a run idle for %i hours (selected: %s)", async (threshold, ageHours, selected) => {
    const { store, runId } = await storeWithRunAged(ageHours);

    const dry = await reap(store, { olderThanHours: threshold, dryRun: true });

    expect(dry.dryRun).toBe(true);
    expect(dry.reaped).toBe(0);
    expect(dry.ids.includes(runId)).toBe(selected);
  });

  // A raw flag record may carry a number; it is read through the same decimal form.
  it.each([[0, true], [12, true], [1.5, true], [600, false]])(
    "accepts the numeric threshold %j for a run idle for 500 hours (selected: %s)",
    async (threshold, selected) => {
      const { store, runId } = await storeWithRunAged(500);
      const dry = await reap(store, { olderThanHours: threshold, dryRun: true });
      expect(dry.ids.includes(runId)).toBe(selected);
    }
  );

  it.each([-1, Number.NaN, Number.POSITIVE_INFINITY, 1e21, true, null])(
    "refuses the non-decimal raw threshold %j",
    async (threshold) => {
      const { store } = await storeWithRunAged(500);
      await expect(reap(store, { olderThanHours: threshold, dryRun: true })).rejects.toThrow(REFUSAL);
    }
  );

  it("still runs the unbounded reap when the flag is absent, and keeps the --abandonStalled bound", async () => {
    const { store } = await storeWithRunAged(500);
    await expect(reap(store, { dryRun: true })).resolves.toMatchObject({ dryRun: true, reaped: 0 });
    await expect(reap(store, { abandonStalled: true })).rejects.toThrow(
      /^runs reap --abandonStalled requires --olderThanHours to bound what counts as stalled\.$/
    );
  });
});

// FW-F3: `hub run-timeline` had only the PER-RUN `--sinceSequence` cursor, so a cross-run walk
// could not be expressed at all, and an unfiltered page returned the oldest slice of every run.
// `--afterEvent` carries the cross-run cursor; the CLI resolves the total (occurredAt, sequence,
// id) triple from the event id an operator already has in the previous page's JSON.
describe("handleRunsCommand run-timeline cross-run paging", () => {
  const EPOCH = Date.parse("2026-09-05T00:00:00.000Z");
  const TICK_MS = 60_000;
  const SESSION = "session_fwf3_cli_paging";

  function isoAt(tick: number): string {
    return new Date(EPOCH + tick * TICK_MS).toISOString();
  }

  function tickOf(item: { occurredAt: string }): number {
    return (Date.parse(item.occurredAt) - EPOCH) / TICK_MS;
  }

  /** Three lanes appending round-robin, so no run's own sequence agrees with the global clock. */
  function seedLanes(store: InMemoryHubStore, laneCount = 3, eventsPerLane = 5): string[] {
    return Array.from({ length: laneCount }, (_, laneIndex) => {
      const run = store.startRun({
        workspaceId: WS,
        projectId: PROJECT,
        actorId: ACTOR,
        surface: "codex",
        sessionId: SESSION,
        title: `lane-${laneIndex}`,
        now: isoAt(laneIndex)
      }).run;
      for (let eventIndex = 1; eventIndex < eventsPerLane; eventIndex += 1) {
        store.recordRunEvent({
          workspaceId: WS,
          projectId: PROJECT,
          runId: run.id,
          sessionId: SESSION,
          eventType: "ToolRequested",
          occurredAt: isoAt(eventIndex * laneCount + laneIndex)
        });
      }
      return run.id;
    });
  }

  type Timeline = { timeline: { items: Array<{ id: string; sequence: number; occurredAt: string }>; truncated: boolean } };

  async function timeline(store: InMemoryHubStore, flags: Record<string, unknown>): Promise<Timeline["timeline"]> {
    return (await handleRunsCommand(baseInput("run-timeline", { session: SESSION, ...flags }, store)) as Timeline).timeline;
  }

  it("pages the newest events across runs when no cursor is supplied", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    seedLanes(store);

    const page = await timeline(store, { limit: 6 });

    // Pre-fix this was ticks 0-5: sequences 1-2 of every lane, the oldest events in scope.
    expect(page.items.map(tickOf)).toEqual([9, 10, 11, 12, 13, 14]);
    expect(page.truncated).toBe(true);
  });

  it("walks forward from --afterEvent with no gaps and no duplicates", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    seedLanes(store);
    const everything = (await timeline(store, {})).items;
    expect(everything).toHaveLength(15);

    const walked: string[] = [];
    let afterEvent: string | undefined = everything[0]!.id;
    walked.push(everything[0]!.id);
    for (let guard = 0; guard <= 40; guard += 1) {
      const page: Timeline["timeline"] = await timeline(store, { afterEvent, limit: 4 });
      if (page.items.length === 0) break;
      walked.push(...page.items.map((item) => item.id));
      afterEvent = page.items.at(-1)!.id;
    }

    expect(walked).toEqual(everything.map((item) => item.id));
    expect(new Set(walked).size).toBe(everything.length);
  });

  it("rejects an --afterEvent id that is not visible in the read's own scope", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    seedLanes(store);

    await expect(timeline(store, { afterEvent: "run_event_does_not_exist" }))
      .rejects.toThrow(
        /^Run event run_event_does_not_exist is not visible in this scope, so it cannot be used as an --afterEvent cursor\.$/
      );
  });

  it("scopes the cursor lookup to the same rows the page can return", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const runIds = seedLanes(store);
    const otherLaneEventId = (await timeline(store, { runId: runIds[1] })).items[0]!.id;

    // The id is a real, readable event — but not one THIS filtered read could ever return, so it
    // is refused rather than silently paging the other lane's stream.
    await expect(timeline(store, { runId: runIds[0], afterEvent: otherLaneEventId }))
      .rejects.toThrow(/is not visible in this scope/);

    // Inside its own run it resolves and pages that run forward on its own sequence.
    const within = await timeline(store, { runId: runIds[1], afterEvent: otherLaneEventId, limit: 2 });
    expect(within.items.map((item) => item.sequence)).toEqual([2, 3]);
  });
});

describe("run-timeline durable old-event cursors", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-09T00:00:00.000Z"));
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.useRealTimers(); });
  it.each([9, 2109])("B2 preserves complete scope counts and head for a bounded page of %i events", async (size) => {
    vi.stubEnv("SERAI_REFRESH_EVENT_WINDOW", "2000");
    const events = Array.from({ length: size }, (_, index) => runEventFixture(index, {
      eventType: index % 2 ? "ToolResult" : "RunStarted"
    }));
    const decoys = [
      runEventFixture(size + 1, { actorId: "agent_readonly" }),
      runEventFixture(size + 2, { sessionId: "other" }),
      runEventFixture(size + 3, { surface: "mcp" }),
      runEventFixture(size + 4, { workspaceId: "foreign" }),
      runEventFixture(size + 5, { projectId: "foreign" })
    ];
    const { store } = makeRunEventStore([...events, ...decoys]);
    const result = await handleRunsCommand(baseInput("run-timeline", {
      actor: ACTOR, session: "session_cursor", surface: "codex", afterEvent: events[0]!.id, limit: 2
    }, store)) as { timeline: { items: Array<{ id: string }>; truncated: boolean;
      counts: Record<string, number>; cursors: { latestSequence: number; latestOccurredAt: string } } };
    expect(result.timeline.items.map((event) => event.id)).toEqual(events.slice(1, 3).map((event) => event.id));
    expect(result.timeline.cursors).toEqual({ latestSequence: 1, latestOccurredAt: events.at(-1)!.occurredAt });
    expect(result.timeline.counts.ToolResult).toBe((size - 1) / 2);
    expect(result.timeline.counts.RunStarted).toBe((size - 1) / 2);
    expect(Object.values(result.timeline.counts).reduce((sum, count) => sum + count, 0)).toBe(size - 1);
    expect(result.timeline.truncated).toBe(true);
    expect(store.snapshot().runEvents).toHaveLength(3);
  });

  it("B2 keeps head and empty-scope metadata and per-run sequence order", async () => {
    const events = Array.from({ length: 9 }, (_, index) => runEventFixture(20 - index, {
      runId: "run_shared", sequence: index + 1
    }));
    const { store } = makeRunEventStore(events);
    const read = async (flags: Record<string, unknown>) => (await handleRunsCommand(baseInput("run-timeline", {
      runId: "run_shared", surface: "codex", limit: 2, ...flags
    }, store)) as { timeline: { items: Array<{ id: string }>; truncated: boolean;
      counts: Record<string, number>; cursors: { latestSequence?: number; latestOccurredAt?: string } } }).timeline;
    const head = await read({});
    expect(head.items.map((event) => event.id)).toEqual(events.slice(-2).map((event) => event.id));
    expect(head.counts.ToolResult).toBe(9);
    expect(head.cursors).toEqual({ latestSequence: 9, latestOccurredAt: events[8]!.occurredAt });
    const forward = await read({ sinceSequence: 2 });
    expect(forward.items.map((event) => event.id)).toEqual(events.slice(2, 4).map((event) => event.id));
    expect(forward.counts.ToolResult).toBe(7);
    expect(forward.cursors).toEqual(head.cursors);
    const empty = await read({ sinceSequence: 9 });
    expect(empty.items).toEqual([]);
    expect(empty.cursors).toEqual({ latestSequence: undefined, latestOccurredAt: undefined });
    expect(Object.values(empty.counts).every((count) => count === 0)).toBe(true);
    expect(empty.truncated).toBe(false);
  });

  it("resolves an old ID then reads the earliest unseen scoped page through Supabase", async () => {
    vi.stubEnv("SERAI_REFRESH_EVENT_WINDOW", "2000");
    const events = Array.from({ length: 8 }, (_, index) => runEventFixture(index));
    const { store, traces } = makeRunEventStore([
      ...events, ...Array.from({ length: 2001 }, (_, index) => runEventFixture(20 + index, { actorId: "agent_readonly" }))
    ]);
    await store.refresh({ workspaceId: WS, projectId: PROJECT }, { sections: ["executionEvents"] });
    expect(store.snapshot().runEvents.some((event) => event.id === events[0]!.id)).toBe(false);
    const result = await handleRunsCommand(baseInput("run-timeline", {
      actor: ACTOR, session: "session_cursor", surface: "codex", afterEvent: events[0]!.id, limit: 2
    }, store)) as { timeline: { items: Array<{ id: string }>; truncated: boolean } };
    expect(result.timeline.items.map((event) => event.id)).toEqual(events.slice(1, 3).map((event) => event.id));
    expect(result.timeline.truncated).toBe(true);
    expect(traces.some((trace) => trace.filters.some(([column, , value]) => column === "id" && value === events[0]!.id))).toBe(true);
  });
});


describe("CLI schedule listing never carries a run claim token", () => {
  const NOW = "2026-05-25T09:00:00.000Z";
  const CLAIM = "claim-probe-5c1e-listing-must-not-carry-this";

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });
  afterEach(() => vi.useRealTimers());

  // A due run takes its claim by writing the planned row, exactly as done here; the row then holds a
  // live token until the run is materialized.
  function storeWithClaimedSchedule() {
    const store = new InMemoryHubStore(createDemoDataset());
    const schedule = store.createWorkflowSchedule({
      workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: "codex", name: "Claimed listing probe",
      targetKind: "tool", targetToolName: "hub.get_context", paramValues: { branch: "main" }, toolInput: { query: "probe" },
      intervalMinutes: 60, nextRunAt: NOW, now: NOW
    }).schedule;
    const plan = planWorkflowScheduleRun(store.snapshot(), {
      workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: "codex", scheduleId: schedule.id, now: NOW
    }, CLAIM);
    if (plan.kind !== "claim") throw new Error(`expected a claim plan, got ${plan.kind}`);
    store.appendWorkflowSchedule(plan.claimedSchedule);
    expect(store.snapshot().workflowSchedules.find((item) => item.id === schedule.id)?.claimToken).toBe(CLAIM);
    return { store, schedule };
  }

  it.each([
    ["schedules", ACTOR],
    ["schedules-list", ACTOR],
    ["schedules:list", ACTOR],
    ["schedules", "agent_claude_code"],
    ["schedules", "agent_readonly"],
    ["schedules", "agent_that_does_not_exist"]
  ])("omits the token from %s for caller %s, the claim holder included", async (command, actorId) => {
    const { store, schedule } = storeWithClaimedSchedule();
    const result = await handleRunsCommand({ ...baseInput(command, { limit: 1000 }, store), actorId }) as {
      schedules: Array<Record<string, unknown>>;
    };

    const listed = result.schedules.find((item) => item.id === schedule.id);
    expect(listed).toBeDefined();
    expect(Object.keys(listed!)).not.toContain("claimToken");
    for (const row of result.schedules) expect(Object.keys(row)).not.toContain("claimToken");
    expect(JSON.stringify(result)).not.toContain(CLAIM);
    // The rest of the claim state stays readable: who holds the run and until when.
    expect(listed).toMatchObject({
      claimedByActorId: ACTOR,
      claimLeaseExpiresAt: "2026-05-25T09:15:00.000Z",
      claimDueAt: NOW,
      // Readership of the two payload fields is unchanged by this projection.
      paramValues: { branch: "main" },
      toolInput: { query: "probe" }
    });
  });

  it.each(["active", "paused", "archived"] as const)("omits the token under the %s status filter", async (status) => {
    const { store, schedule } = storeWithClaimedSchedule();
    const stored = store.snapshot().workflowSchedules.find((item) => item.id === schedule.id)!;
    store.appendWorkflowSchedule({ ...stored, status });
    const result = await handleRunsCommand(baseInput("schedules", { limit: 1000, status }, store)) as {
      schedules: Array<Record<string, unknown>>;
    };

    expect(result.schedules.map((item) => item.id)).toContain(schedule.id);
    expect(result.schedules.every((item) => item.status === status)).toBe(true);
    expect(JSON.stringify(result)).not.toContain(CLAIM);
  });

  it("leaves the stored row and its token untouched, so the claim still excludes a second run", async () => {
    const { store, schedule } = storeWithClaimedSchedule();
    await handleRunsCommand(baseInput("schedules", { limit: 1000 }, store));

    expect(store.snapshot().workflowSchedules.find((item) => item.id === schedule.id)?.claimToken).toBe(CLAIM);
    const second = planWorkflowScheduleRun(store.snapshot(), {
      workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: "codex", scheduleId: schedule.id, now: NOW
    });
    expect(second).toMatchObject({ kind: "skipped", existing: true });
  });

  it("preserves unclaimed schedule fields and adds the lease observation", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const schedule = store.createWorkflowSchedule({
      workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: "codex", name: "Unclaimed listing probe",
      targetKind: "tool", targetToolName: "hub.get_context", nextRunAt: NOW, now: NOW
    }).schedule;
    const result = await handleRunsCommand(baseInput("schedules", { limit: 1000 }, store)) as {
      schedules: Array<Record<string, unknown>>;
    };

    expect(result.schedules.find((item) => item.id === schedule.id)).toEqual({
      ...schedule,
      lease: {
        state: "unclaimed", observedAt: NOW, owned: false, recoveryAction: "rerun-same-slot",
        expiresAt: null, holderActorId: null, claimAtomicity: "process-local"
      }
    });
  });

  // The mutating verbs echo the stored row too, to whoever ran them. The schedule is claimed by ACTOR
  // and each verb is run by a second actor.
  const OTHER = "agent_claude_code";
  const CLAIM_STATE = { claimedByActorId: ACTOR, claimLeaseExpiresAt: "2026-05-25T09:15:00.000Z", claimDueAt: NOW };

  function keysOf(value: unknown, keys: string[] = []): string[] {
    if (Array.isArray(value)) for (const item of value) keysOf(item, keys);
    else if (value && typeof value === "object") {
      for (const [key, nested] of Object.entries(value)) {
        keys.push(key);
        keysOf(nested, keys);
      }
    }
    return keys;
  }

  function expectNoToken(result: unknown) {
    expect(keysOf(result)).not.toContain("claimToken");
    expect(JSON.stringify(result)).not.toContain(CLAIM);
  }

  it.each([
    ["schedules-pause", [] as string[], "paused"],
    ["schedules:pause", [] as string[], "paused"],
    ["schedules-pause", ["--status", "active"], "active"]
  ])("omits the token from %s %j run by another actor", async (command, argv, status) => {
    const { store, schedule } = storeWithClaimedSchedule();
    const result = await handleRunsCommand({
      ...baseInput(command, { scheduleId: schedule.id, status }, store), actorId: OTHER, argv
    }) as { schedule: Record<string, unknown>; receipt: { id: string } };

    expectNoToken(result);
    expect(result.schedule).toMatchObject({ id: schedule.id, status, ...CLAIM_STATE, paramValues: { branch: "main" } });
    expect(result.receipt.id).toEqual(expect.any(String));
    expect(store.snapshot().workflowSchedules.find((item) => item.id === schedule.id)?.claimToken).toBe(CLAIM);
  });

  it.each(["schedules-run-now", "schedules:run-now"])("omits the token from a %s skipped by the live claim", async (command) => {
    const { store, schedule } = storeWithClaimedSchedule();
    const result = await handleRunsCommand({
      ...baseInput(command, { surface: "claude-code", scheduleId: schedule.id }, store), actorId: OTHER
    }) as Record<string, unknown>;

    expect(result).toMatchObject({ skipped: true, existing: true, schedule: { id: schedule.id, ...CLAIM_STATE } });
    expectNoToken(result);
    expect(store.snapshot().workflowSchedules.find((item) => item.id === schedule.id)?.claimToken).toBe(CLAIM);
    expect(store.snapshot().workflowTasks.filter((task) => task.scheduleId === schedule.id)).toHaveLength(0);
  });

  it.each(["schedules-due", "schedules:due"])("omits the token from every skipped row of %s", async (command) => {
    const { store, schedule } = storeWithClaimedSchedule();
    const result = await handleRunsCommand({
      ...baseInput(command, { surface: "claude-code", nextRunAt: NOW }, store), actorId: OTHER
    }) as { ran: unknown[]; skipped: Array<Record<string, unknown>> };

    expect(result.skipped.find((item) => item.id === schedule.id)).toMatchObject(CLAIM_STATE);
    expectNoToken(result);
    expect(store.snapshot().workflowSchedules.find((item) => item.id === schedule.id)?.claimToken).toBe(CLAIM);
  });

  it("omits the token when schedules-create replays the idempotency key of a claimed schedule", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const flags = {
      surface: "codex", title: "Claimed replay probe", targetKind: "tool", targetToolName: "hub.get_context",
      nextRunAt: NOW, intervalMinutes: 60, idempotencyKey: "cli-claimed-replay-probe"
    };
    const created = await handleRunsCommand(baseInput("schedules-create", flags, store)) as { schedule: { id: string } };
    const plan = planWorkflowScheduleRun(store.snapshot(), {
      workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: "codex", scheduleId: created.schedule.id, now: NOW
    }, CLAIM);
    if (plan.kind !== "claim") throw new Error(`expected a claim plan, got ${plan.kind}`);
    store.appendWorkflowSchedule(plan.claimedSchedule);
    const before = store.snapshot().workflowSchedules.length;

    const replay = await handleRunsCommand({ ...baseInput("schedules:create", flags, store), actorId: OTHER }) as Record<string, unknown>;

    expect(replay).toMatchObject({ existing: true, schedule: { id: created.schedule.id, ...CLAIM_STATE } });
    expectNoToken(replay);
    expect(store.snapshot().workflowSchedules).toHaveLength(before);
    expect(store.snapshot().workflowSchedules.find((item) => item.id === created.schedule.id)?.claimToken).toBe(CLAIM);
  });

  it("omits the token for the claim holder as well, and an unclaimed run still returns its task", async () => {
    const { store, schedule } = storeWithClaimedSchedule();
    expectNoToken(await handleRunsCommand(baseInput("schedules-run-now", { surface: "codex", scheduleId: schedule.id }, store)));
    expectNoToken(await handleRunsCommand(baseInput("schedules-pause", { scheduleId: schedule.id }, store)));

    const fresh = new InMemoryHubStore(createDemoDataset());
    const unclaimed = fresh.createWorkflowSchedule({
      workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: "codex", name: "Unclaimed run probe",
      targetKind: "tool", targetToolName: "hub.get_context", nextRunAt: NOW, now: NOW
    }).schedule;
    const ran = await handleRunsCommand(baseInput("schedules-run-now", {
      surface: "codex", scheduleId: unclaimed.id, nextRunAt: NOW
    }, fresh)) as { schedule: Record<string, unknown>; task?: { id: string } };
    expect(ran.task?.id).toEqual(expect.any(String));
    expect(ran.schedule).toEqual(fresh.snapshot().workflowSchedules.find((item) => item.id === unclaimed.id));
  });
});


describe("war-room-emit enum flags", () => {
  const emit = (flags: Record<string, unknown>, store: HubStore) =>
    handleRunsCommand(baseInput("war-room-emit", { surface: "codex", title: "Lane started", ...flags }, store));

  it("refuses an unknown --warEventType, --liveItemKind or --liveItemStatus before anything is emitted", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const before = store.snapshot().warRoomEvents.length;
    await expect(emit({ warEventType: "bogus" }, store)).rejects.toThrow(/Unknown war room event type "bogus"\. Expected one of: agent_presence_changed/);
    await expect(emit({ warEventType: "tool_call_started", liveItemKind: "bogus", liveItemStatus: "running" }, store)).rejects.toThrow(
      /Unknown live item kind "bogus"\. Expected one of: session, tool_call/
    );
    await expect(emit({ warEventType: "tool_call_started", liveItemKind: "tool_call", liveItemStatus: "bogus" }, store)).rejects.toThrow(
      /Unknown live item status "bogus"\. Expected one of: open, running/
    );
    expect(store.snapshot().warRoomEvents).toHaveLength(before);
    expect(store.snapshot().workflowLiveItems ?? []).toHaveLength(0);
  });

  it("still emits for known values", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const result = (await emit({ warEventType: "tool_call_started", liveItemKind: "tool_call", liveItemStatus: "running" }, store)) as {
      event: { eventType: string };
      liveItem?: { kind: string; status: string };
    };
    expect(result.event.eventType).toBe("tool_call_started");
    expect(result.liveItem).toMatchObject({ kind: "tool_call", status: "running" });
  });

  it.each([{ liveItemKind: "bogus" }, { liveItemStatus: "bogus" }])("validates a supplied live item flag without its companion: %j", async (flags) => {
    const store = new InMemoryHubStore(createDemoDataset());
    const before = store.snapshot().warRoomEvents.length;
    await expect(emit({ warEventType: "tool_call_started", ...flags }, store)).rejects.toThrow(/Unknown live item/);
    expect(store.snapshot().warRoomEvents).toHaveLength(before);
    expect(store.snapshot().workflowLiveItems).toHaveLength(0);
  });
});

describe("CLI diagnostics recovery projection", () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date("2026-05-17T12:00:00.000Z")); });
  afterEach(() => vi.useRealTimers());

  it("returns core recovery advice through the diagnostics handler using a fixture home", async () => {
    const homeDir = mkdtempSync(join(tmpdir(), "serai-c6-cli-home-"));
    try {
      const store = new InMemoryHubStore(createDemoDataset());
      const run = store.startRun({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: "codex" }).run;
      const receipt = store.appendReceipt({ ...createReceipt({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, toolName: "fixture.check", riskLevel: "read", status: "failed", input: {} }), metadata: { verificationOutcome: "verifier-error" } });
      store.recordRunEvent({ workspaceId: WS, projectId: PROJECT, runId: run.id, eventType: "ToolResult", receiptId: receipt.id, status: "failed", surface: "codex" });
      const invokeGovernedTool = vi.fn(async () => { throw new Error("unexpected external tool call"); });
      const result = await handleRunsCommand({ ...baseInput("diagnostics", { homeDir, surfaces: "codex", surface: "codex", runId: run.id }, store), invokeGovernedTool });
      expect(result).toHaveProperty("bundle.sections.recoveryAdvice.data.items.0.classification", "verifier-error");
      expect(result).toHaveProperty("bundle.sections.recoveryAdvice.data.items.0.evidenceRefs", [receipt.id]);
      expect(result).toHaveProperty("bundle.sections.recoveryAdvice.data.historyCoverage", "unknown");
      expect(invokeGovernedTool).not.toHaveBeenCalled();
    } finally {
      rmSync(homeDir, { recursive: true, force: true });
    }
  });
});
