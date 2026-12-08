import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDemoDataset } from "../src/fixtures.js";
import {
  refreshRunEventsForRead,
  resolveRunEventCursorForRead,
  buildRunTimeline,
  listRunEventsFromDataset,
  type ListRunEventsInput,
  type RunEventCursor
} from "../src/run-events.js";
import { InMemoryHubStore, JsonlHubStore, MirrorSnapshotStore } from "../src/store.js";
import type { HubDataset, RunEventRecord } from "../src/types.js";

import { SqliteHubStore } from "../src/store/sqlite.js";
import { makeRunEventStore, runEventFixture } from "./helpers/run-event-client.js";

const WORKSPACE = "ws_demo";
const PROJECT = "proj_serai";
// Every seeded tick is strictly newer than the demo fixture's single run event
// (run_event_approval_required, 2026-05-17T12:00:00.000Z), so "newest in scope" is always ours
// while the fixture row still proves these reads are genuinely workspace-wide.
const EPOCH = Date.parse("2026-09-05T00:00:00.000Z");
const TICK_MS = 60_000;

/**
 * A cursor strictly older than anything seeded here. The no-cursor read is the HEAD of the stream
 * (the newest page), so a caller that wants to walk the WHOLE stream forward starts from a cursor
 * older than it — exactly as it would resume from a cursor it had persisted earlier.
 */
const BEFORE_EVERYTHING: RunEventCursor = { occurredAt: "1970-01-01T00:00:00.000Z", sequence: 0, id: "" };

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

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

/**
 * Three lanes appending round-robin: lane L owns ticks L, L+3, L+6, ... so NO run's own sequence
 * ordering agrees with the global clock ordering. This is the shape that exposes a cross-run read
 * paging on the per-run counter.
 */
function seedInterleavedLanes(store: InMemoryHubStore, laneCount = 3, eventsPerLane = 6) {
  return Array.from({ length: laneCount }, (_, laneIndex) =>
    seedRun(store, {
      actorId: laneIndex % 2 === 0 ? "agent_codex" : "agent_readonly",
      title: `lane-${laneIndex}`,
      ticks: Array.from({ length: eventsPerLane }, (_, eventIndex) => eventIndex * laneCount + laneIndex)
    })
  );
}

function cursorFor(event: Pick<RunEventRecord, "id" | "sequence" | "occurredAt">): RunEventCursor {
  return { occurredAt: event.occurredAt, sequence: event.sequence, id: event.id };
}

function occurredTicks(events: readonly Pick<RunEventRecord, "occurredAt">[]): number[] {
  return events.map((event) => (Date.parse(event.occurredAt) - EPOCH) / TICK_MS);
}

function isNonDecreasing(values: number[]): boolean {
  return values.every((value, index) => index === 0 || value >= values[index - 1]!);
}

/** Walk the whole stream forward in `pageSize` chunks, starting from `from`. */
function walkForward(
  dataset: HubDataset,
  base: ListRunEventsInput,
  pageSize: number,
  from: RunEventCursor
): RunEventRecord[][] {
  const pages: RunEventRecord[][] = [];
  let after: RunEventCursor = from;
  // Hard stop: a cursor that failed to advance would otherwise spin forever, and a silent infinite
  // loop is a worse test failure than an explicit one.
  for (let guard = 0; guard <= 200; guard += 1) {
    const page = listRunEventsFromDataset(dataset, { ...base, after, limit: pageSize });
    if (page.length === 0) return pages;
    pages.push(page);
    after = cursorFor(page[page.length - 1]!);
  }
  throw new Error("walkForward never terminated — the cursor is not advancing.");
}

describe("listRunEventsFromDataset cross-run ordering and newest-N paging", () => {
  it("returns the NEWEST limit events across runs, not the oldest slice of every run", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const lanes = seedInterleavedLanes(store, 3, 6);

    const page = listRunEventsFromDataset(store.snapshot(), {
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      limit: 6
    });

    // The regression: ordering by the per-run `sequence` first put every lane's #1 ahead of any
    // lane's #4, so `slice(0, limit)` returned sequences 1-2 of all three lanes — the OLDEST
    // events — and this read never surfaced the newest activity.
    expect(occurredTicks(page)).toEqual([12, 13, 14, 15, 16, 17]);
    expect(page.map((event) => event.sequence)).toEqual([5, 5, 5, 6, 6, 6]);
    expect(new Set(page.map((event) => event.runId))).toEqual(new Set(lanes.map((lane) => lane.id)));
  });

  it("presents the newest window oldest-first, matching buildRunTimeline over the same scope", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    seedInterleavedLanes(store, 3, 6);
    const scope = { workspaceId: WORKSPACE, projectId: PROJECT, limit: 7 };

    const page = listRunEventsFromDataset(store.snapshot(), scope);
    const timeline = buildRunTimeline(store.snapshot(), { ...scope, now: new Date(EPOCH) });

    expect(isNonDecreasing(occurredTicks(page))).toBe(true);
    // The store read and the canonical timeline page must be the SAME page, item for item.
    expect(page.map((event) => event.id)).toEqual(timeline.items.map((item) => item.id));
  });

  it("returns every matching event, unsliced, when the scope fits inside the limit", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    seedInterleavedLanes(store, 2, 3);
    const dataset = store.snapshot();
    const matched = (dataset.runEvents ?? []).filter(
      (event) => event.workspaceId === WORKSPACE && event.projectId === PROJECT
    );

    const page = listRunEventsFromDataset(dataset, { workspaceId: WORKSPACE, projectId: PROJECT, limit: 500 });

    expect(page).toHaveLength(matched.length);
    expect(isNonDecreasing(occurredTicks(page))).toBe(true);
  });

  it("returns nothing for an empty scope and for a zero limit", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    seedInterleavedLanes(store, 2, 2);

    expect(listRunEventsFromDataset(store.snapshot(), { workspaceId: "ws_with_no_runs" })).toEqual([]);
    expect(listRunEventsFromDataset(store.snapshot(), {
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      limit: 0
    })).toEqual([]);
  });

  it("keeps the newest window inside an actor filter", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    seedInterleavedLanes(store, 3, 6);

    const page = listRunEventsFromDataset(store.snapshot(), {
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      actorId: "agent_readonly",
      limit: 2
    });

    expect(page.every((event) => event.actorId === "agent_readonly")).toBe(true);
    // Lane 1 is the only agent_readonly lane; its newest two events sit at ticks 13 and 16.
    expect(occurredTicks(page)).toEqual([13, 16]);
  });

  it("sinks an unparseable occurredAt to the oldest end instead of scrambling the newest page", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const lane = seedRun(store, { actorId: "agent_codex", title: "malformed lane", ticks: [0, 1] });
    store.recordRunEvent({
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      runId: lane.id,
      eventType: "ToolResult",
      occurredAt: "not-a-timestamp"
    });
    seedRun(store, { actorId: "agent_readonly", title: "clean lane", ticks: [20, 21] });

    const page = listRunEventsFromDataset(store.snapshot(), {
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      limit: 3
    });

    expect(page.map((event) => event.occurredAt)).toEqual([isoAt(1), isoAt(20), isoAt(21)]);
  });
});

describe("listRunEventsFromDataset within-run reads keep per-run sequence semantics", () => {
  it("orders one run by its own sequence and pages the newest N of it", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const run = seedRun(store, { actorId: "agent_codex", title: "solo", ticks: [0, 1, 2, 3, 4, 5] });
    const scope = { workspaceId: WORKSPACE, projectId: PROJECT, runId: run.id };

    expect(listRunEventsFromDataset(store.snapshot(), scope).map((event) => event.sequence))
      .toEqual([1, 2, 3, 4, 5, 6]);
    expect(listRunEventsFromDataset(store.snapshot(), { ...scope, limit: 2 }).map((event) => event.sequence))
      .toEqual([5, 6]);
  });

  it("keeps sequence authoritative inside a run when an event carries a backdated timestamp", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const run = seedRun(store, { actorId: "agent_codex", title: "backdated", ticks: [10, 11] });
    store.recordRunEvent({
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      runId: run.id,
      eventType: "ToolResult",
      // Older than the event before it: the run's own counter, not the clock, places sequence 3.
      occurredAt: isoAt(5)
    });

    const page = listRunEventsFromDataset(store.snapshot(), {
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      runId: run.id
    });

    expect(page.map((event) => event.sequence)).toEqual([1, 2, 3]);
    expect(page.at(-1)?.eventType).toBe("ToolResult");
  });

  it("still pages forward from a per-run sinceSequence cursor rather than jumping to the newest", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const run = seedRun(store, { actorId: "agent_codex", title: "cursor lane", ticks: [0, 1, 2, 3, 4, 5, 6, 7] });

    const page = listRunEventsFromDataset(store.snapshot(), {
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      runId: run.id,
      sinceSequence: 3,
      limit: 3
    });

    expect(page.map((event) => event.sequence)).toEqual([4, 5, 6]);
  });
});

describe("listRunEventsFromDataset forward paging with the `after` cursor", () => {
  it("walks the whole cross-run stream with no gaps and no duplicates", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    seedInterleavedLanes(store, 3, 6);
    const dataset = store.snapshot();
    const base = { workspaceId: WORKSPACE, projectId: PROJECT };
    const everything = listRunEventsFromDataset(dataset, base);

    const pages = walkForward(dataset, base, 4, BEFORE_EVERYTHING);
    const walked = pages.flat();

    expect(walked.map((event) => event.id)).toEqual(everything.map((event) => event.id));
    expect(new Set(walked.map((event) => event.id)).size).toBe(everything.length);
    expect(pages.every((page) => page.length <= 4)).toBe(true);
    expect(pages.length).toBe(Math.ceil(everything.length / 4));
  });

  it("keeps the walk exact when events across different runs share one occurredAt", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const lanes = Array.from({ length: 3 }, (_, index) =>
      seedRun(store, { actorId: "agent_codex", title: `tie-lane-${index}`, ticks: [index] })
    );
    // Six events on three runs all stamped at the SAME instant: the boundary case where a cursor
    // built from occurredAt alone would either replay the tied rows or skip past them.
    for (const lane of lanes) {
      for (let extra = 0; extra < 2; extra += 1) {
        store.recordRunEvent({
          workspaceId: WORKSPACE,
          projectId: PROJECT,
          runId: lane.id,
          eventType: "ToolResult",
          occurredAt: isoAt(50)
        });
      }
    }
    const dataset = store.snapshot();
    const base = { workspaceId: WORKSPACE, projectId: PROJECT };
    const everything = listRunEventsFromDataset(dataset, base);
    const tied = everything.filter((event) => event.occurredAt === isoAt(50));
    expect(tied).toHaveLength(6);

    // A page size of 2 lands a boundary INSIDE the tie group three times over.
    const walked = walkForward(dataset, base, 2, BEFORE_EVERYTHING).flat();

    expect(walked.map((event) => event.id)).toEqual(everything.map((event) => event.id));
    expect(new Set(walked.map((event) => event.id)).size).toBe(everything.length);
  });

  it("follows the tail from a head read: the next page is exactly what was appended since", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    seedInterleavedLanes(store, 3, 4);
    const base = { workspaceId: WORKSPACE, projectId: PROJECT };

    const head = listRunEventsFromDataset(store.snapshot(), { ...base, limit: 5 });
    const after = cursorFor(head.at(-1)!);

    expect(listRunEventsFromDataset(store.snapshot(), { ...base, after })).toEqual([]);

    const late = seedRun(store, { actorId: "agent_codex", title: "late lane", ticks: [90, 91] });
    const followed = listRunEventsFromDataset(store.snapshot(), { ...base, after });

    expect(followed.map((event) => event.runId)).toEqual([late.id, late.id]);
    expect(occurredTicks(followed)).toEqual([90, 91]);
  });

  it("pages FORWARD from the cursor instead of returning the newest window", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    seedInterleavedLanes(store, 3, 6);
    const dataset = store.snapshot();
    const base = { workspaceId: WORKSPACE, projectId: PROJECT };
    const everything = listRunEventsFromDataset(dataset, base);

    const forward = listRunEventsFromDataset(dataset, { ...base, after: cursorFor(everything[1]!), limit: 4 });
    const head = listRunEventsFromDataset(dataset, { ...base, limit: 4 });

    expect(forward.map((event) => event.id)).toEqual(everything.slice(2, 6).map((event) => event.id));
    expect(forward[0]?.id).not.toBe(head[0]?.id);
  });

  it("returns an empty page once the cursor has passed the newest event in scope", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    seedInterleavedLanes(store, 2, 3);
    const dataset = store.snapshot();
    const base = { workspaceId: WORKSPACE, projectId: PROJECT };
    const everything = listRunEventsFromDataset(dataset, base);

    expect(listRunEventsFromDataset(dataset, { ...base, after: cursorFor(everything.at(-1)!) })).toEqual([]);
    expect(listRunEventsFromDataset(dataset, {
      ...base,
      after: { occurredAt: isoAt(9_999), sequence: 0, id: "" }
    })).toEqual([]);
  });

  it("treats a cursor with an unparseable occurredAt as older than the stream, deterministically", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    seedInterleavedLanes(store, 2, 3);
    const dataset = store.snapshot();
    const base = { workspaceId: WORKSPACE, projectId: PROJECT };
    const everything = listRunEventsFromDataset(dataset, base);

    // Date.parse -> NaN is normalized to 0, so the cursor sorts with the epoch rather than making
    // the comparison NaN (which would leave Array#sort order implementation-defined).
    const page = listRunEventsFromDataset(dataset, {
      ...base,
      after: { occurredAt: "not-a-timestamp", sequence: 0, id: "" }
    });

    expect(page.map((event) => event.id)).toEqual(everything.map((event) => event.id));
  });

  it("applies the cursor inside a single run on that run's own sequence", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const run = seedRun(store, { actorId: "agent_codex", title: "single-run cursor", ticks: [0, 1, 2, 3, 4] });
    const dataset = store.snapshot();
    const base = { workspaceId: WORKSPACE, projectId: PROJECT, runId: run.id };
    const everything = listRunEventsFromDataset(dataset, base);

    const page = listRunEventsFromDataset(dataset, { ...base, after: cursorFor(everything[1]!), limit: 2 });

    expect(page.map((event) => event.sequence)).toEqual([3, 4]);
  });

  it("composes with the actor filter: the cursor never widens the read", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    seedInterleavedLanes(store, 3, 6);
    const dataset = store.snapshot();

    const walked = walkForward(
      dataset,
      { workspaceId: WORKSPACE, projectId: PROJECT, actorId: "agent_readonly" },
      2,
      BEFORE_EVERYTHING
    ).flat();

    expect(walked.length).toBeGreaterThan(0);
    expect(walked.every((event) => event.actorId === "agent_readonly")).toBe(true);
  });
});

describe("buildRunTimeline honors the `after` cursor", () => {
  it("pages forward, counts only what matched after the cursor, and reports the newest as head", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    seedInterleavedLanes(store, 3, 6);
    const dataset = store.snapshot();
    const base = { workspaceId: WORKSPACE, projectId: PROJECT };
    const everything = listRunEventsFromDataset(dataset, base);
    const after = cursorFor(everything[3]!);

    const timeline = buildRunTimeline(dataset, { ...base, after, limit: 3, now: new Date(EPOCH) });

    expect(timeline.items.map((item) => item.id)).toEqual(everything.slice(4, 7).map((event) => event.id));
    expect(timeline.truncated).toBe(true);
    expect(Object.values(timeline.counts).reduce((sum, value) => sum + value, 0))
      .toBe(everything.length - 4);
    expect(timeline.cursors.latestOccurredAt).toBe(everything.at(-1)!.occurredAt);
  });

  it("returns an honest empty page, untruncated, once the cursor is at the head", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    seedInterleavedLanes(store, 2, 3);
    const dataset = store.snapshot();
    const everything = listRunEventsFromDataset(dataset, { workspaceId: WORKSPACE, projectId: PROJECT });

    const timeline = buildRunTimeline(dataset, {
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      after: cursorFor(everything.at(-1)!),
      now: new Date(EPOCH)
    });

    expect(timeline.items).toEqual([]);
    expect(timeline.truncated).toBe(false);
    expect(timeline.cursors).toEqual({ latestSequence: undefined, latestOccurredAt: undefined });
  });
});

describe("HubStore.listRunEvents backend parity", () => {
  it("serves the identical newest-N page and forward walk on in-memory, JSONL, and mirror stores", () => {
    const seed = new InMemoryHubStore(createDemoDataset());
    seedInterleavedLanes(seed, 3, 6);
    const dataset = seed.snapshot();
    const base = { workspaceId: WORKSPACE, projectId: PROJECT };
    const expectedHead = listRunEventsFromDataset(dataset, { ...base, limit: 5 }).map((event) => event.id);
    const expectedWalk = walkForward(dataset, base, 4, BEFORE_EVERYTHING).flat().map((event) => event.id);
    expect(expectedHead).toHaveLength(5);
    expect(expectedWalk.length).toBeGreaterThan(expectedHead.length);

    const backends: Array<[string, { listRunEvents: (input: ListRunEventsInput) => RunEventRecord[] }]> = [
      ["in-memory", new InMemoryHubStore(structuredClone(dataset))],
      ["jsonl", new JsonlHubStore(structuredClone(dataset), join(tempDir("serai-run-cursor-jsonl-"), "events.jsonl"))],
      ["mirror", new MirrorSnapshotStore(structuredClone(dataset), tempDir("serai-run-cursor-mirror-"))]
    ];

    for (const [name, store] of backends) {
      expect(store.listRunEvents({ ...base, limit: 5 }).map((event) => event.id), name).toEqual(expectedHead);

      const walked: string[] = [];
      let after: RunEventCursor = BEFORE_EVERYTHING;
      for (let guard = 0; guard <= 200; guard += 1) {
        const page = store.listRunEvents({ ...base, after, limit: 4 });
        if (page.length === 0) break;
        walked.push(...page.map((event) => event.id));
        after = cursorFor(page[page.length - 1]!);
      }
      expect(walked, name).toEqual(expectedWalk);
    }
  });
});

describe("the Supabase hydration keyset orders on the same triple the comparator does", () => {
  /**
   * The cross-run comparator and `RunEventCursor` are both built on `(occurredAt, sequence, id)`
   * BECAUSE that is the triple `selectRecentRunEventRows` keysets its newest-first window on. If
   * the SQL window ever ordered on different keys, the Supabase store would hydrate one page and
   * core would then select a different one out of it — silently, with no failing read anywhere.
   * This pins the two together; it is a source read because the method is private and the query
   * is only expressible against a live PostgREST client.
   */
  const supabaseStore = readFileSync(new URL("../src/supabase-store.ts", import.meta.url), "utf8");
  const keysetMethod = supabaseStore.match(
    /private async selectRecentRunEventRows\([\s\S]*?\n  \}\n/
  )?.[0];

  it("keysets run_events on occurred_at, then sequence, then id — newest first", () => {
    expect(keysetMethod, "selectRecentRunEventRows moved or was renamed").toBeTruthy();
    const orderColumns = [...keysetMethod!.matchAll(/\.order\("([a-z_]+)", \{ ascending: (true|false) \}\)/g)]
      .map((match) => [match[1], match[2]]);
    expect(orderColumns).toEqual([
      ["occurred_at", "false"],
      ["sequence", "false"],
      ["id", "false"]
    ]);
  });

  it("resumes each page on all three of those columns, so the cursor is total there too", () => {
    expect(keysetMethod).toBeTruthy();
    // The `.or(a.lt.X, and(a.eq.X, b.lt.Y), and(a.eq.X, b.eq.Y, c.lt.Z))` predicate is the strict
    // row comparison spelled out for PostgREST: dropping the id leg would repeat or skip the rows
    // that share an occurred_at and a sequence across a page boundary.
    expect(keysetMethod).toContain("occurred_at.lt.${cursor.occurredAt}");
    expect(keysetMethod).toContain("and(occurred_at.eq.${cursor.occurredAt},sequence.lt.${cursor.sequence})");
    expect(keysetMethod)
      .toContain("and(occurred_at.eq.${cursor.occurredAt},sequence.eq.${cursor.sequence},id.lt.${cursor.id})");
  });
});


describe("run-event timestamp precision across durable reads and cursors", () => {
  const scope = { workspaceId: WORKSPACE, projectId: PROJECT };
  function datasetWithTimes(times: string[], sequences = times.map(() => 1)): HubDataset {
    const dataset = createDemoDataset();
    const template = dataset.runEvents![0]!;
    dataset.runEvents = times.map((occurredAt, index) => ({
      ...template,
      ...scope,
      id: `precision-${index}`,
      runId: `precision-run-${index}`,
      sequence: sequences[index]!,
      occurredAt
    }));
    return dataset;
  }

  it.each([
    ["2026-09-08T00:00:00.123100Z", "2026-09-08T00:00:00.123900Z"],
    ["2026-09-08T03:00:00.123100+03:00", "2026-09-08T00:00:00.123900+00:00"],
    ["2026-09-08T00:00:00.123000001Z", "2026-09-08T00:00:00.123000009Z"]
  ])("orders %s before %s despite inverse per-run sequences", (earlier, later) => {
    const dataset = datasetWithTimes([earlier, later], [9, 1]);
    expect(listRunEventsFromDataset(dataset, scope).map((event) => event.id))
      .toEqual(["precision-0", "precision-1"]);
    expect(listRunEventsFromDataset(dataset, { ...scope, limit: 1 }).map((event) => event.id))
      .toEqual(["precision-1"]);
    const timeline = buildRunTimeline(dataset, { ...scope, limit: 1, now: new Date("2026-09-08T01:00:00Z") });
    expect(timeline.items.map((event) => event.id)).toEqual(["precision-1"]);
    expect(listRunEventsFromDataset(dataset, { ...scope, after: cursorFor(dataset.runEvents![0]!) })
      .map((event) => event.id)).toEqual(["precision-1"]);
    expect(walkForward(dataset, scope, 1, BEFORE_EVERYTHING).flat().map((event) => event.id))
      .toEqual(["precision-0", "precision-1"]);
  });

  it("uses sequence and id only when exact instants tie across zone spellings", () => {
    const dataset = datasetWithTimes([
      "2026-09-08T03:00:00.123400+03:00",
      "2026-09-08T00:00:00.1234Z",
      "2026-09-08T00:00:00.123400000+00:00"
    ], [2, 1, 1]);
    expect(listRunEventsFromDataset(dataset, scope).map((event) => event.id))
      .toEqual(["precision-1", "precision-2", "precision-0"]);
  });

  it("preserves accepted legacy date strings and invalid-date epoch fallback", () => {
    const dataset = datasetWithTimes([
      "not-a-timestamp",
      "Tue, 08 Sep 2026 00:00:00 GMT",
      "2026-09-08T00:00:00.000001Z"
    ], [3, 2, 1]);
    expect(listRunEventsFromDataset(dataset, scope).map((event) => event.id))
      .toEqual(["precision-0", "precision-1", "precision-2"]);
  });

  it("keeps the run's sequence primary even when precise times run backwards", () => {
    const dataset = datasetWithTimes([
      "2026-09-08T00:00:00.123900Z",
      "2026-09-08T00:00:00.123100Z"
    ], [1, 2]);
    for (const event of dataset.runEvents!) event.runId = "same-run";
    expect(listRunEventsFromDataset(dataset, { ...scope, runId: "same-run" }).map((event) => event.id))
      .toEqual(["precision-0", "precision-1"]);
  });
});

describe("durable run-event cursor paging across hydration windows", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-09T00:00:00.000Z"));
    vi.stubEnv("SERAI_REFRESH_EVENT_WINDOW", "3");
    vi.stubEnv("SERAI_REFRESH_EVENT_PAGE_SIZE", "2");
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.useRealTimers(); });
  const scope = { workspaceId: WORKSPACE, projectId: PROJECT, actorId: "agent_codex", sessionId: "session_cursor", surface: "codex" } as const;
  const ids = (events: RunEventRecord[]) => events.map((event) => event.id);

  it("pages the first unseen durable events even when unrelated actors, sessions and runs fill the recent window", async () => {
    const events = Array.from({ length: 8 }, (_, index) => runEventFixture(index));
    const decoys = [
      ...Array.from({ length: 8 }, (_, index) => runEventFixture(index + 20, { actorId: "agent_readonly" })),
      runEventFixture(40, { sessionId: "foreign_session" }), runEventFixture(41, { surface: "mcp" }),
      runEventFixture(42, { workspaceId: "ws_foreign" }), runEventFixture(43, { projectId: "proj_foreign" })
    ];
    const { store, traces } = makeRunEventStore([...events, ...decoys]);
    await store.refresh({ workspaceId: WORKSPACE, projectId: PROJECT }, { sections: ["executionEvents"] });
    expect(store.snapshot().runEvents.some((event) => event.id === events[0]!.id)).toBe(false);
    let after: RunEventCursor = events[0]!;
    const seen: RunEventRecord[] = [];
    for (let pageIndex = 0; pageIndex < 5; pageIndex++) {
      const input = { ...scope, after, limit: 2 };
      await refreshRunEventsForRead(store, input);
      const page = store.listRunEvents(input);
      if (page.length === 0) break;
      seen.push(...page);
      after = page.at(-1)!;
    }
    expect(ids(seen)).toEqual(ids(events.slice(1)));
    expect(new Set(ids(seen)).size).toBe(seen.length);
    expect(traces.some((trace) => trace.filters.some(([, method, filter]) => method === "or" && String(filter).includes("occurred_at.gt.")))).toBe(true);
    expect(traces.every((trace) => trace.limit! <= 2)).toBe(true);
  });

  it.each([false, true])("keeps tied timestamps and IDs exact across durable keyset pages (single run %s)", async (singleRun) => {
    vi.stubEnv("SERAI_REFRESH_EVENT_PAGE_SIZE", "1");
    const events = Array.from({ length: 6 }, (_, index) => runEventFixture(index, {
      occurredAt: runEventFixture(0).occurredAt, runId: singleRun ? "run_shared" : `run_${index}`,
      sequence: singleRun ? Math.floor(index / 2) + 1 : 1
    }));
    const { store } = makeRunEventStore(events);
    const input = { ...scope, runId: singleRun ? "run_shared" : undefined, after: events[1]!, limit: 2 };
    await refreshRunEventsForRead(store, input);
    expect(ids(store.listRunEvents(input))).toEqual(ids(events.slice(2, 4)));
  });

  it("selects the first per-run sequence after an old cursor even when timestamps run backwards", async () => {
    const events = Array.from({ length: 7 }, (_, index) => runEventFixture(20 - index, { runId: "run_shared", sequence: index + 1 }));
    const { store } = makeRunEventStore(events);
    const input = { ...scope, runId: "run_shared", sinceSequence: 1, limit: 2 };
    await refreshRunEventsForRead(store, input);
    expect(store.listRunEvents(input).map((event) => event.sequence)).toEqual([2, 3]);
  });

  it("resolves an event ID outside the snapshot using a fully scoped durable point read", async () => {
    const events = Array.from({ length: 7 }, (_, index) => runEventFixture(index));
    const { store, traces } = makeRunEventStore(events);
    const cursor = await resolveRunEventCursorForRead(store, scope, events[0]!.id);
    expect(cursor).toEqual({ id: events[0]!.id, occurredAt: events[0]!.occurredAt, sequence: 1 });
    expect(traces[0]!.filters).toContainEqual(["id", "eq", events[0]!.id]);
    expect(traces[0]!.limit).toBe(1);
  });

  it.each([
    { workspaceId: "ws_foreign" }, { projectId: "proj_foreign" }, { actorId: "agent_readonly" },
    { sessionId: "foreign_session" }, { surface: "mcp" as const }, { runId: "run_foreign" }
  ])("rejects a point cursor outside the requested scope: %j", async (mismatch) => {
    const event = runEventFixture(0, mismatch);
    const { store } = makeRunEventStore([event]);
    await expect(resolveRunEventCursorForRead(store, { ...scope, runId: "run_0" }, event.id))
      .rejects.toThrow(/not visible in this scope/);
  });

  it("partitions in-flight pages by cursor and filters and bypasses stale page freshness", async () => {
    const events = Array.from({ length: 8 }, (_, index) => runEventFixture(index));
    const { store } = makeRunEventStore(events);
    store.setFreshnessPolicy({ ttlMs: 60_000, alwaysFresh: [] });
    const inputs = [
      { ...scope, after: events[0]!, limit: 2 },
      { ...scope, after: events[3]!, limit: 2 },
      { ...scope, actorId: "agent_readonly", after: events[0]!, limit: 2 }
    ];
    const handles = await Promise.all(inputs.map((input) => store.prepareRefresh(input, { sections: ["executionEvents"] })));
    expect(new Set(handles.map((handle) => handle.scopeKey)).size).toBe(3);
    expect(handles[0]!.prepared).not.toBe(handles[1]!.prepared);
    const expected = [[events[1]!, events[2]!], [events[4]!, events[5]!], []];
    for (let i = 0; i < handles.length; i++) {
      store.commitRefresh(handles[i]!);
      expect(ids(store.listRunEvents(inputs[i]!))).toEqual(ids(expected[i]!));
    }
    // Reusing the old cursor after another projection must fetch it again, even inside the TTL.
    await refreshRunEventsForRead(store, inputs[0]!);
    expect(ids(store.listRunEvents(inputs[0]!))).toEqual(ids(expected[0]!));
  });

  it("B3 rejects a head handle whose skipped fresh event projection was replaced", async () => {
    const events = Array.from({ length: 9 }, (_, index) => runEventFixture(index));
    const { store } = makeRunEventStore(events);
    store.setFreshnessPolicy({ ttlMs: 60_000, alwaysFresh: [] });
    const headScope = { workspaceId: WORKSPACE, projectId: PROJECT };
    await store.refresh(headScope, { sections: ["executionEvents"] });
    const head = await store.prepareRefresh(headScope, { sections: ["executionEvents"] });
    expect(head.plannedFacets).not.toContain("executionEvents");
    await refreshRunEventsForRead(store, { ...headScope, after: events[0]!, limit: 1 });
    expect(ids(store.listRunEvents(headScope))).toEqual(ids(events.slice(1, 3)));
    expect(() => store.commitRefresh(head)).toThrow(/stale.*executionEvents/);
    await store.refresh(headScope, { sections: ["executionEvents"] });
    expect(ids(store.listRunEvents(headScope))).toEqual(ids(events.slice(-3)));
  });

  it("refreshes an unfiltered head after a narrower projection even inside the freshness TTL", async () => {
    const events = Array.from({ length: 7 }, (_, index) => runEventFixture(index));
    const { store } = makeRunEventStore(events);
    store.setFreshnessPolicy({ ttlMs: 60_000, alwaysFresh: [] });
    const workspaceScope = { workspaceId: WORKSPACE, projectId: PROJECT };
    await store.refresh(workspaceScope, { sections: ["executionEvents"] });
    await refreshRunEventsForRead(store, { ...scope, actorId: "agent_readonly" });
    expect(store.listRunEvents(workspaceScope)).toEqual([]);
    await refreshRunEventsForRead(store, workspaceScope);
    expect(ids(store.listRunEvents(workspaceScope))).toEqual(ids(events.slice(-3)));
  });

  it("freezes caller-owned cursor and selectors before asynchronous scope resolution", async () => {
    const events = Array.from({ length: 8 }, (_, index) => runEventFixture(index));
    const { store } = makeRunEventStore(events);
    const after = { id: events[0]!.id, occurredAt: events[0]!.occurredAt, sequence: 1 };
    const input = { ...scope, after, limit: 2 };
    const handlePromise = store.prepareRefresh(input, { sections: ["executionEvents"] });
    after.id = events[6]!.id;
    after.occurredAt = events[6]!.occurredAt;
    input.limit = 1;
    store.commitRefresh(await handlePromise);
    expect(ids(store.snapshot().runEvents)).toEqual(ids(events.slice(1, 4)));
  });

  it("freezes the cursor before the public refresh helper yields to pending writes", async () => {
    const events = Array.from({ length: 8 }, (_, index) => runEventFixture(index));
    const { store } = makeRunEventStore(events);
    const after = { id: events[0]!.id, occurredAt: events[0]!.occurredAt, sequence: 1 };
    const input = { ...scope, after, limit: 2 };
    const refreshPromise = refreshRunEventsForRead(store, input);
    after.id = events[6]!.id;
    after.occurredAt = events[6]!.occurredAt;
    input.limit = 1;
    await refreshPromise;
    expect(ids(store.snapshot().runEvents)).toEqual(ids(events.slice(1, 4)));
  });
});


describe("durable cursor read boundary contracts", () => {
  const scope = { workspaceId: WORKSPACE, projectId: PROJECT };
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-09T00:00:00.000Z"));
    vi.stubEnv("SERAI_REFRESH_EVENT_WINDOW", "3");
    vi.stubEnv("SERAI_REFRESH_EVENT_PAGE_SIZE", "1");
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.useRealTimers(); });

  it.each(["memory", "jsonl", "sqlite"])("resolves old IDs and pages complete %s history", async (backend) => {
    const dataset = createDemoDataset();
    const events = Array.from({ length: 9 }, (_, index) => runEventFixture(index));
    dataset.runEvents = events;
    const store = backend === "memory" ? new InMemoryHubStore(dataset) : backend === "jsonl"
      ? new JsonlHubStore(dataset, join(tempDir("serai-cursor-jsonl-"), "events.jsonl"))
      : new SqliteHubStore(dataset, join(tempDir("serai-cursor-sqlite-"), "events.sqlite"));
    try {
      const after = await resolveRunEventCursorForRead(store, { ...scope, limit: 1 }, events[0]!.id);
      const input = { ...scope, after, limit: 2 };
      await refreshRunEventsForRead(store, input);
      expect(store.listRunEvents(input).map((event) => event.id)).toEqual(events.slice(1, 3).map((event) => event.id));
      await expect(resolveRunEventCursorForRead(store, scope, "missing-event")).rejects.toThrow(/not visible in this scope/);
    } finally {
      if (store instanceof SqliteHubStore) store.close();
    }
  });

  it.each([false, true])("pages exact fractional instants and equivalent offsets (per-run %s)", async (perRun) => {
    const events = [
      runEventFixture(0, { occurredAt: "2026-09-08T03:00:00.123100+03:00", sequence: 9 }),
      runEventFixture(1, { occurredAt: "2026-09-08T00:00:00.123100000Z", sequence: 10 }),
      runEventFixture(2, { occurredAt: "2026-09-08T00:00:00.123100009Z", sequence: 1 }),
      runEventFixture(3, { occurredAt: "2026-09-08T00:00:00.123900Z", sequence: 2 })
    ];
    if (perRun) events.forEach((event) => { event.runId = "precise-run"; });
    const { store } = makeRunEventStore(events);
    const ordered = perRun ? [events[2]!, events[3]!, events[0]!, events[1]!] : events;
    const seen: string[] = [];
    let after = cursorFor(ordered[0]!);
    for (let i = 0; i < ordered.length; i++) {
      const input = { ...scope, runId: perRun ? "precise-run" : undefined, after, limit: 1 };
      await refreshRunEventsForRead(store, input);
      const page = store.listRunEvents(input);
      if (!page.length) break;
      seen.push(page[0]!.id);
      after = cursorFor(page[0]!);
    }
    expect(seen).toEqual(ordered.slice(1).map((event) => event.id));
  });

  it("keeps global events visible in project reads and excludes project events from global reads", async () => {
    const events = [runEventFixture(0, { scope: "global", projectId: undefined }), runEventFixture(1)];
    const { store } = makeRunEventStore(events);
    expect(await resolveRunEventCursorForRead(store, scope, events[0]!.id)).toEqual(cursorFor(events[0]!));
    await expect(resolveRunEventCursorForRead(store, { workspaceId: WORKSPACE }, events[1]!.id))
      .rejects.toThrow(/not visible in this scope/);
    await refreshRunEventsForRead(store, { workspaceId: WORKSPACE, limit: 2 });
    expect(store.listRunEvents({ workspaceId: WORKSPACE }).map((event) => event.id)).toEqual([events[0]!.id]);
  });

  it.each([
    { occurredAt: "not-a-date", sequence: 1, id: "event_000" },
    { occurredAt: "2026-09-08T00:00:00Z", sequence: -1, id: "event_000" },
    { occurredAt: "2026-09-08T00:00:00Z", sequence: 1.5, id: "event_000" }
  ])("rejects malformed durable cursors: %j", async (after) => {
    const { store } = makeRunEventStore([]);
    await expect(refreshRunEventsForRead(store, { ...scope, after })).rejects.toThrow(/Invalid run-event cursor/);
  });

  it("quotes cursor IDs containing PostgREST punctuation as a literal value", async () => {
    const time = "2026-09-08T00:00:00.123400Z";
    const events = [
      runEventFixture(0, { id: 'a,or(id.gt.0),"\\', occurredAt: time }),
      runEventFixture(1, { id: "b", occurredAt: time }),
      runEventFixture(2, { id: "c", occurredAt: time })
    ];
    const { store } = makeRunEventStore(events);
    const input = { ...scope, after: cursorFor(events[0]!), limit: 1 };
    await refreshRunEventsForRead(store, input);
    expect(store.listRunEvents(input).map((event) => event.id)).toEqual(["b"]);
  });

  it("fails a required event read instead of serving a stale snapshot on a durable error", async () => {
    const { store } = makeRunEventStore([], { beforeRead: async () => { throw new Error("fixture durable read unavailable"); } });
    const rejected = expect(refreshRunEventsForRead(store, { ...scope, limit: 2 }))
      .rejects.toThrow(/fixture durable read unavailable/);
    await vi.runAllTimersAsync();
    await rejected;
  });

  it("treats empty optional selectors like the canonical dataset read", async () => {
    const events = [runEventFixture(0), runEventFixture(1)];
    const { store } = makeRunEventStore(events);
    const input = { ...scope, actorId: "", sessionId: "", runId: "", limit: 2 };
    await refreshRunEventsForRead(store, input);
    expect(store.listRunEvents(input).map((event) => event.id)).toEqual(events.map((event) => event.id));
  });

  it("freezes the cursor lookup scope before the durable read yields", async () => {
    const event = runEventFixture(0);
    const { store } = makeRunEventStore([event]);
    const input = { ...scope, actorId: event.actorId };
    const cursorPromise = resolveRunEventCursorForRead(store, input, event.id);
    input.actorId = "agent_readonly";
    expect(await cursorPromise).toEqual(cursorFor(event));
  });

  it("refreshes an ordinary workspace head after a filtered page invalidates its projection", async () => {
    const events = Array.from({ length: 9 }, (_, index) => runEventFixture(index));
    const { store } = makeRunEventStore(events);
    store.setFreshnessPolicy({ ttlMs: 60_000, alwaysFresh: [] });
    await store.refresh(scope, { sections: ["executionEvents"] });
    await refreshRunEventsForRead(store, { ...scope, after: events[0]!, limit: 1 });
    await store.refresh(scope, { sections: ["executionEvents"] });
    expect(store.listRunEvents(scope).map((event) => event.id)).toEqual(events.slice(-3).map((event) => event.id));
  });
});
