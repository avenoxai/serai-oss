import { describe, expect, it } from "vitest";
import { createDemoDataset } from "../src/fixtures.js";
import { buildRunTimeline } from "../src/run-events.js";
import { InMemoryHubStore } from "../src/store.js";
import type { HubDataset, RunEventRecord } from "../src/types.js";

const WORKSPACE = "ws_demo";
const PROJECT = "proj_serai";
// Every seeded tick is strictly newer than the demo fixture's single run event
// (run_event_approval_required, 2026-05-17T12:00:00.000Z), so "newest in scope" is always ours
// while the fixture row still proves the read is genuinely workspace-wide.
const EPOCH = Date.parse("2026-09-05T00:00:00.000Z");
const TICK_MS = 60_000;

function isoAt(tick: number): string {
  return new Date(EPOCH + tick * TICK_MS).toISOString();
}

/** One run whose N events are stamped at explicit ticks: event i occurs at `ticks[i]`. */
function seedRun(
  store: InMemoryHubStore,
  input: { actorId: string; title: string; ticks: number[]; sessionId?: string }
): { id: string; ticks: number[] } {
  const [first, ...rest] = input.ticks;
  if (first === undefined) throw new Error("seedRun needs at least one tick (the RunStarted event).");
  const started = store.startRun({
    workspaceId: WORKSPACE,
    projectId: PROJECT,
    actorId: input.actorId,
    surface: "codex",
    sessionId: input.sessionId,
    title: input.title,
    now: isoAt(first)
  });
  for (const tick of rest) {
    store.recordRunEvent({
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      runId: started.run.id,
      eventType: "ToolRequested",
      occurredAt: isoAt(tick)
    });
  }
  return { id: started.run.id, ticks: input.ticks };
}

/** 40 runs x 10 events, each run's block of ticks consecutive: run r owns ticks r*10 .. r*10+9. */
function seedFleet(store: InMemoryHubStore, runCount = 40, eventsPerRun = 10) {
  return Array.from({ length: runCount }, (_, runIndex) =>
    seedRun(store, {
      actorId: runIndex % 2 === 0 ? "agent_codex" : "agent_readonly",
      title: `lane-${runIndex}`,
      ticks: Array.from({ length: eventsPerRun }, (_, eventIndex) => runIndex * eventsPerRun + eventIndex)
    })
  );
}

function scopedEvents(dataset: HubDataset): RunEventRecord[] {
  return (dataset.runEvents ?? []).filter(
    (event) => event.workspaceId === WORKSPACE && event.projectId === PROJECT
  );
}

function countTotal(counts: Record<string, number>): number {
  return Object.values(counts).reduce((sum, value) => sum + value, 0);
}

function occurredAtValues(items: Array<{ occurredAt: string }>): number[] {
  return items.map((item) => Date.parse(item.occurredAt));
}

function isNonDecreasing(values: number[]): boolean {
  return values.every((value, index) => index === 0 || value >= values[index - 1]!);
}

describe("buildRunTimeline paging (no cursor => newest page)", () => {
  it("returns the NEWEST limit events for an unfiltered workspace read, not the oldest slice of every run", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const runs = seedFleet(store);

    const timeline = buildRunTimeline(store.snapshot(), {
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      limit: 100,
      now: new Date(EPOCH)
    });

    expect(timeline.truncated).toBe(true);
    expect(timeline.items).toHaveLength(100);
    // The regression: sorting by the per-run `sequence` first put every run's #1 ahead of any
    // run's #4, so a 100-event page was sequences 1-3 of all 40 runs and never the newest work.
    // With time as the cross-run axis the page is exactly the 10 most recent runs, whole.
    const newestTenRunIds = runs.slice(-10).map((run) => run.id);
    expect([...new Set(timeline.items.map((item) => item.runId))].sort()).toEqual([...newestTenRunIds].sort());
    for (const runId of newestTenRunIds) {
      expect(timeline.items.filter((item) => item.runId === runId).map((item) => item.sequence)).toEqual([
        1, 2, 3, 4, 5, 6, 7, 8, 9, 10
      ]);
    }
    // ...and it is still presented oldest-first inside the page.
    expect(isNonDecreasing(occurredAtValues(timeline.items))).toBe(true);
    expect(timeline.items[0]?.occurredAt).toBe(isoAt(300));
    expect(timeline.items.at(-1)?.occurredAt).toBe(isoAt(399));
  });

  it("keeps the page the newest events when runs interleave in time instead of running in blocks", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    // Round-robin: three concurrent lanes each append on their own tick, so no run's sequence
    // ordering agrees with the global time ordering.
    const lanes = Array.from({ length: 3 }, (_, laneIndex) =>
      seedRun(store, {
        actorId: "agent_codex",
        title: `interleaved-${laneIndex}`,
        ticks: Array.from({ length: 8 }, (_, eventIndex) => eventIndex * 3 + laneIndex)
      })
    );

    const timeline = buildRunTimeline(store.snapshot(), {
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      limit: 6,
      now: new Date(EPOCH)
    });

    expect(timeline.truncated).toBe(true);
    expect(occurredAtValues(timeline.items)).toEqual([18, 19, 20, 21, 22, 23].map((tick) => EPOCH + tick * TICK_MS));
    // Two lanes contribute their #7 and #8 while one contributes only #7 — the page follows the
    // clock, not any single run's counter.
    expect(new Set(timeline.items.map((item) => item.runId))).toEqual(new Set(lanes.map((lane) => lane.id)));
    expect(timeline.items.map((item) => item.sequence)).toEqual([7, 7, 7, 8, 8, 8]);
  });

  it("returns every matching event, untruncated, when the scope fits inside the limit", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    seedFleet(store, 3, 4);

    const timeline = buildRunTimeline(store.snapshot(), {
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      limit: 100,
      now: new Date(EPOCH)
    });

    expect(timeline.truncated).toBe(false);
    // 3 runs x 4 events plus the demo fixture's own approval event in this scope.
    expect(timeline.items).toHaveLength(scopedEvents(store.snapshot()).length);
    expect(isNonDecreasing(occurredAtValues(timeline.items))).toBe(true);
  });

  it("counts every matching event in scope, not just the paged window", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    seedFleet(store);
    const matched = scopedEvents(store.snapshot());

    const timeline = buildRunTimeline(store.snapshot(), {
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      limit: 100,
      now: new Date(EPOCH)
    });

    expect(countTotal(timeline.counts)).toBe(matched.length);
    expect(countTotal(timeline.counts)).toBeGreaterThan(timeline.items.length);
    expect(timeline.counts.RunStarted).toBe(matched.filter((event) => event.eventType === "RunStarted").length);
  });

  it("reports the chronologically newest event in scope as the cursor head, even when its run sequence is low", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    seedRun(store, { actorId: "agent_codex", title: "long lane", ticks: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9] });
    const latecomer = seedRun(store, { actorId: "agent_readonly", title: "fresh lane", ticks: [50] });

    const timeline = buildRunTimeline(store.snapshot(), {
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      now: new Date(EPOCH)
    });

    expect(timeline.cursors.latestOccurredAt).toBe(isoAt(50));
    expect(timeline.cursors.latestSequence).toBe(1);
    expect(timeline.items.at(-1)).toMatchObject({ runId: latecomer.id, sequence: 1 });
  });
});

describe("buildRunTimeline paging (sinceSequence cursor => forward page)", () => {
  it("walks forward from the cursor instead of jumping to the newest events", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const runs = seedFleet(store);

    const forward = buildRunTimeline(store.snapshot(), {
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      sinceSequence: 5,
      limit: 100,
      now: new Date(EPOCH)
    });

    expect(forward.truncated).toBe(true);
    expect(forward.items).toHaveLength(100);
    expect(forward.items.every((item) => item.sequence > 5)).toBe(true);
    // Forward means "the first page after the cursor": it starts at the OLDEST qualifying event.
    expect(forward.items[0]).toMatchObject({ runId: runs[0]!.id, sequence: 6 });
    expect(isNonDecreasing(occurredAtValues(forward.items))).toBe(true);

    const head = buildRunTimeline(store.snapshot(), {
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      limit: 100,
      now: new Date(EPOCH)
    });
    expect(forward.items[0]?.id).not.toBe(head.items[0]?.id);
  });

  it("pages a single run forward from the cursor in sequence order", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const run = seedRun(store, { actorId: "agent_codex", title: "cursor lane", ticks: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9] });

    const page = buildRunTimeline(store.snapshot(), {
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      runId: run.id,
      sinceSequence: 4,
      limit: 3,
      now: new Date(EPOCH)
    });

    expect(page.items.map((item) => item.sequence)).toEqual([5, 6, 7]);
    expect(page.truncated).toBe(true);
    expect(page.cursors.latestSequence).toBe(10);
  });

  it("returns the whole tail when the cursor leaves fewer events than the limit", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const run = seedRun(store, { actorId: "agent_codex", title: "tail lane", ticks: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9] });

    const page = buildRunTimeline(store.snapshot(), {
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      runId: run.id,
      sinceSequence: 7,
      now: new Date(EPOCH)
    });

    expect(page.items.map((item) => item.sequence)).toEqual([8, 9, 10]);
    expect(page.truncated).toBe(false);
  });
});

describe("buildRunTimeline single-run reads", () => {
  it("orders one run by its own sequence and returns it whole under the default limit", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const run = seedRun(store, { actorId: "agent_codex", title: "solo lane", ticks: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9] });

    const timeline = buildRunTimeline(store.snapshot(), {
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      runId: run.id,
      now: new Date(EPOCH)
    });

    expect(timeline.items.map((item) => item.sequence)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(timeline.items.every((item) => item.runId === run.id)).toBe(true);
    expect(timeline.truncated).toBe(false);
    expect(timeline.cursors).toEqual({ latestSequence: 10, latestOccurredAt: isoAt(9) });
  });

  it("pages the newest events of one run when its history exceeds the limit", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const run = seedRun(store, { actorId: "agent_codex", title: "deep lane", ticks: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9] });

    const timeline = buildRunTimeline(store.snapshot(), {
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      runId: run.id,
      limit: 3,
      now: new Date(EPOCH)
    });

    expect(timeline.items.map((item) => item.sequence)).toEqual([8, 9, 10]);
    expect(timeline.truncated).toBe(true);
    expect(timeline.cursors.latestSequence).toBe(10);
  });

  it("keeps per-run sequence authoritative when an event carries an out-of-order timestamp", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const run = seedRun(store, { actorId: "agent_codex", title: "backdated lane", ticks: [10, 11] });
    store.recordRunEvent({
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      runId: run.id,
      eventType: "ToolResult",
      // A caller-supplied timestamp older than the event before it: the run's own counter, not
      // the clock, decides where sequence 3 sits inside its run.
      occurredAt: isoAt(5)
    });

    const timeline = buildRunTimeline(store.snapshot(), {
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      runId: run.id,
      now: new Date(EPOCH)
    });

    expect(timeline.items.map((item) => item.sequence)).toEqual([1, 2, 3]);
    expect(timeline.items.at(-1)?.eventType).toBe("ToolResult");
  });
});

describe("buildRunTimeline edge cases", () => {
  it("returns an empty, honest timeline for a scope with no events", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    seedFleet(store, 2, 2);

    const timeline = buildRunTimeline(store.snapshot(), {
      workspaceId: "ws_without_any_runs",
      limit: 100,
      now: new Date(EPOCH)
    });

    expect(timeline.items).toEqual([]);
    expect(timeline.truncated).toBe(false);
    expect(timeline.cursors).toEqual({ latestSequence: undefined, latestOccurredAt: undefined });
    expect(countTotal(timeline.counts)).toBe(0);
  });

  it("pages nothing for a zero limit while still reporting the scope honestly", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    seedFleet(store, 2, 3);
    const matched = scopedEvents(store.snapshot());

    const timeline = buildRunTimeline(store.snapshot(), {
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      limit: 0,
      now: new Date(EPOCH)
    });

    expect(timeline.items).toEqual([]);
    expect(timeline.truncated).toBe(true);
    expect(countTotal(timeline.counts)).toBe(matched.length);
    expect(timeline.cursors.latestOccurredAt).toBe(isoAt(5));
  });

  it("orders deterministically around an unparseable occurredAt instead of scrambling the page", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const run = seedRun(store, { actorId: "agent_codex", title: "malformed lane", ticks: [0, 1, 2] });
    store.recordRunEvent({
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      runId: run.id,
      eventType: "ToolResult",
      occurredAt: "not-a-timestamp"
    });
    const fresh = seedRun(store, { actorId: "agent_readonly", title: "clean lane", ticks: [20, 21] });

    const timeline = buildRunTimeline(store.snapshot(), {
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      limit: 3,
      now: new Date(EPOCH)
    });

    // An unreadable timestamp sinks to the oldest end (value 0) rather than poisoning the sort:
    // the newest page is still the three most recent readable events.
    expect(timeline.items.map((item) => item.occurredAt)).toEqual([isoAt(2), isoAt(20), isoAt(21)]);
    expect(timeline.items.at(-1)?.runId).toBe(fresh.id);
    expect(timeline.truncated).toBe(true);
  });

  it("keeps the newest page inside the requested actor filter", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    seedFleet(store, 6, 4);

    const timeline = buildRunTimeline(store.snapshot(), {
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      actorId: "agent_readonly",
      limit: 4,
      now: new Date(EPOCH)
    });

    expect(timeline.items.every((item) => item.actorId === "agent_readonly")).toBe(true);
    // Runs 1, 3, 5 belong to agent_readonly; run 5 owns ticks 20-23, the newest of that actor.
    expect(occurredAtValues(timeline.items)).toEqual([20, 21, 22, 23].map((tick) => EPOCH + tick * TICK_MS));
  });
});

describe("HubStore.getRunTimeline", () => {
  it("serves the same newest-page contract through the store facade", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const runs = seedFleet(store, 12, 5);

    const timeline = store.getRunTimeline({ workspaceId: WORKSPACE, projectId: PROJECT, limit: 10 });

    expect(timeline.items).toHaveLength(10);
    expect(new Set(timeline.items.map((item) => item.runId))).toEqual(
      new Set(runs.slice(-2).map((run) => run.id))
    );
    expect(timeline.truncated).toBe(true);
  });
});
