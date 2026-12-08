import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDemoDataset, createHubToken } from "@serai/core";
import { makeRunEventStore, runEventFixture } from "../../../packages/core/test/helpers/run-event-client.js";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { z } from "zod";

// FW-F3 regression: hub_list_run_events served the OLDEST `limit` events on a cross-run read
// (it ordered by the per-run `sequence`, which restarts at 1 in every run), and had no cursor
// that could express forward paging across runs. It now returns the NEWEST `limit` events at the
// head of the stream and pages forward from an `after` cursor, matching buildRunTimeline and the
// web Activity History view.

const SECRET = "sk-FAKE_TEST_TOKEN_runs_event_paging_xxxxxxxxxxxxxxxxxxxxx";
const SESSION = "session_fwf3_event_paging";
// Every seeded tick is strictly newer than the demo fixture's own run event, and the session
// filter keeps the assertions to exactly the rows this test seeded.
const EPOCH = Date.parse("2026-09-05T00:00:00.000Z");
const TICK_MS = 60_000;

interface RunEventLike {
  id: string;
  runId: string;
  sequence: number;
  occurredAt: string;
  actorId?: string;
}
interface Cursor {
  occurredAt: string;
  sequence: number;
  id: string;
}
interface ListResponse {
  events: RunEventLike[];
  nextCursor?: Cursor;
}

function parseToolResponse<T>(response: { content: Array<{ text: string }> }): T {
  return JSON.parse(response.content[0]!.text) as T;
}

function isoAt(tick: number): string {
  return new Date(EPOCH + tick * TICK_MS).toISOString();
}

function tickOf(event: { occurredAt: string }): number {
  return (Date.parse(event.occurredAt) - EPOCH) / TICK_MS;
}

function demoScope() {
  const dataset = createDemoDataset();
  const actorA = dataset.actors.find((item) => item.id === "agent_codex");
  const actorB = dataset.actors.find((item) => item.id === "agent_readonly");
  const project = dataset.projects.find((item) => item.id === "proj_serai");
  if (!actorA || !actorB || !project) throw new Error("demo dataset is missing codex/readonly actor or Serai project");
  return { actorA, actorB, workspaceId: actorA.workspaceId, projectId: project.id };
}

function mintToken(workspaceId: string, actorId: string): string {
  return createHubToken({ secret: SECRET, userId: "user_avenox", workspaceId, actorId, expiresInSeconds: 900 }).token;
}

async function loadListRunEvents() {
  const context = await import("../src/server-context.js");
  const { registerRunsTools } = await import("../src/tools/runs.js");
  registerRunsTools();
  const entry = context.toolLoader.getEntry("hub_list_run_events");
  expect(entry, "hub_list_run_events is not registered").toBeDefined();
  return {
    context,
    entry: entry!,
    call: (input: Record<string, unknown>) =>
      entry!.handler(input, undefined as never) as Promise<{ content: Array<{ text: string }> }>
  };
}

/**
 * Three lanes appending round-robin (lane L owns ticks L, L+3, L+6, ...), so NO run's own
 * sequence ordering agrees with the global clock ordering. This is the shape that exposes a
 * cross-run read paging on the per-run counter.
 */
function seedInterleavedLanes(
  store: {
    startRun: (input: Record<string, unknown>) => { run: { id: string } };
    recordRunEvent: (input: Record<string, unknown>) => unknown;
  },
  scope: { workspaceId: string; projectId: string; actorA: { id: string }; actorB: { id: string } },
  laneCount = 3,
  eventsPerLane = 5
): string[] {
  return Array.from({ length: laneCount }, (_, laneIndex) => {
    const actorId = laneIndex % 2 === 0 ? scope.actorA.id : scope.actorB.id;
    const run = store.startRun({
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      actorId,
      surface: "codex",
      sessionId: SESSION,
      task: `FW-F3 lane ${laneIndex}`,
      now: isoAt(laneIndex)
    }).run;
    for (let eventIndex = 1; eventIndex < eventsPerLane; eventIndex += 1) {
      store.recordRunEvent({
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        runId: run.id,
        actorId,
        surface: "codex",
        sessionId: SESSION,
        eventType: "ToolRequested",
        occurredAt: isoAt(eventIndex * laneCount + laneIndex)
      });
    }
    return run.id;
  });
}

describe("hub_list_run_events newest-N paging and cross-run cursor (FW-F3)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-05T12:00:00Z"));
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

  it.each([false, true])("B1 dispatches durable filtered pages before snapshot isolation (prepared=%s)", async (prepared) => {
    const fixtureHome = mkdtempSync(join(tmpdir(), "serai-p7b-mcp-"));
    vi.stubEnv("HOME", fixtureHome);
    vi.stubEnv("SERAI_MCP_SURFACE", "mcp");
    vi.stubEnv("SERAI_REFRESH_EVENT_WINDOW", "2000");
    const scope = demoScope();
    const token = mintToken(scope.workspaceId, scope.actorA.id);
    const { context, entry } = await loadListRunEvents();
    const events = Array.from({ length: 8 }, (_, index) => runEventFixture(index, { surface: "mcp", runId: "run_shared", sequence: index + 1 }));
    const { store } = makeRunEventStore([
      ...events, ...Array.from({ length: 2001 }, (_, index) => runEventFixture(20 + index, {
        actorId: scope.actorB.id, surface: "mcp"
      }))
    ]);
    const calls: Array<Record<string, unknown>> = [];
    const extras = context.getRuntimeStoreExtras();
    const original = { refresh: extras.refresh, prepareRefresh: extras.prepareRefresh, commitRefresh: extras.commitRefresh };
    extras.refresh = async (input = {}, options = {}) => {
      calls.push(input);
      if (options.sections?.every((section) => section === "kernel")) return store.snapshot();
      await store.refresh(input, { sections: ["executionEvents"] });
      context.getRuntimeStore().snapshot().runEvents = store.snapshot().runEvents;
      return store.snapshot();
    };
    if (prepared) {
      extras.prepareRefresh = async (input = {}, options = {}) => {
        calls.push(input);
        return store.prepareRefresh(input, { sections: options.sections?.every((section) => section === "kernel")
          ? ["kernel"] : ["executionEvents"] });
      };
      extras.commitRefresh = (handle) => {
        store.commitRefresh(handle);
        if (handle.plannedFacets.includes("executionEvents")) {
          context.getRuntimeStore().snapshot().runEvents = store.snapshot().runEvents;
        }
      };
    }
    const observedEntry = { ...entry, handler: async (input: Parameters<typeof entry.handler>[0], ctx: Parameters<typeof entry.handler>[1]) => {
      if (!ctx) throw new Error("Dispatcher did not supply an isolated handler context");
      expect(ctx.store).not.toBe(context.getRuntimeStore());
      expect(ctx.store.constructor.name).toBe("InMemoryHubStore");
      expect("refresh" in ctx.store).toBe(false);
      return entry.handler(input, ctx);
    } };
    try {
      const response = await context.executeToolEntry("hub_list_run_events", observedEntry, {
        hubToken: token, projectId: scope.projectId, filterActorId: scope.actorA.id,
        sessionId: "session_cursor", surface: "mcp", after: events[0]!, limit: 2
      });
      const page = parseToolResponse<ListResponse>(response);
      expect(page.events.map((event) => event.id)).toEqual(events.slice(1, 3).map((event) => event.id));
      expect(page.nextCursor).toEqual({ occurredAt: events[2]!.occurredAt, sequence: 3, id: events[2]!.id });
      expect(calls).toContainEqual(expect.objectContaining({
        workspaceId: scope.workspaceId, projectId: scope.projectId, actorId: scope.actorA.id,
        sessionId: "session_cursor", surface: "mcp", limit: 2,
        after: { occurredAt: events[0]!.occurredAt, sequence: 1, id: events[0]!.id }
      }));
      const perRun = parseToolResponse<ListResponse>(await context.executeToolEntry("hub_list_run_events", observedEntry, {
        hubToken: token, projectId: scope.projectId, runId: "run_shared", sinceSequence: 2, limit: 2
      }));
      expect(perRun.events.map((event) => event.id)).toEqual(events.slice(2, 4).map((event) => event.id));
      expect(calls.at(-1)).toMatchObject({ runId: "run_shared", sinceSequence: 2, actorId: undefined });
      const acrossActors = parseToolResponse<ListResponse>(await context.executeToolEntry("hub_list_run_events", observedEntry, {
        hubToken: token, projectId: scope.projectId, sessionId: "session_cursor", surface: "mcp",
        after: events[7]!, limit: 2
      }));
      expect(acrossActors.events.map((event) => event.id)).toEqual([runEventFixture(20).id, runEventFixture(21).id]);
      expect(acrossActors.events.every((event) => event.actorId === scope.actorB.id)).toBe(true);
    } finally {
      Object.assign(extras, original);
      rmSync(fixtureHome, { recursive: true, force: true });
    }
  });

  it("forwards the authorized cursor and filters into a durable read before choosing the page", async () => {
    vi.stubEnv("SERAI_REFRESH_EVENT_WINDOW", "2000");
    const scope = demoScope();
    const token = mintToken(scope.workspaceId, scope.actorA.id);
    const { entry } = await loadListRunEvents();
    const events = Array.from({ length: 8 }, (_, index) => runEventFixture(index));
    const { store } = makeRunEventStore([
      ...events, ...Array.from({ length: 2001 }, (_, index) => runEventFixture(20 + index, { actorId: scope.actorB.id }))
    ]);
    await store.refresh({ workspaceId: scope.workspaceId, projectId: scope.projectId }, { sections: ["executionEvents"] });
    expect(store.snapshot().runEvents.some((event) => event.id === events[0]!.id)).toBe(false);
    const response = await entry.handler({
      hubToken: token, projectId: scope.projectId, filterActorId: scope.actorA.id,
      sessionId: "session_cursor", surface: "codex", after: events[0]!, limit: 2
    }, { store, dataset: store.snapshot() } as never) as { content: Array<{ text: string }> };
    const page = parseToolResponse<ListResponse>(response);
    expect(page.events.map((event) => event.id)).toEqual(events.slice(1, 3).map((event) => event.id));
    expect(page.nextCursor?.id).toBe(events[2]!.id);
  });

  it("accepts the `after` cursor in its declared input schema and documents the paging contract", async () => {
    const { entry } = await loadListRunEvents();
    const shape = entry.inputSchema as z.ZodRawShape;

    expect(Object.keys(shape)).toContain("after");
    const parsed = z.object(shape).parse({
      after: { occurredAt: isoAt(3), sequence: 2, id: "run_event_seed" },
      limit: 5
    });
    expect(parsed.after).toEqual({ occurredAt: isoAt(3), sequence: 2, id: "run_event_seed" });
    // A partial cursor is not total, so it must not typecheck as one.
    expect(z.object(shape).safeParse({ after: { occurredAt: isoAt(3) } }).success).toBe(false);

    expect(entry.description).toMatch(/NEWEST `limit` events/);
    expect(entry.description).toMatch(/nextCursor/);
    expect(entry.description).toMatch(/per-run cursor and is only meaningful together with `runId`/);
  });

  it("returns the NEWEST limit events across runs, not the oldest slice of every run", async () => {
    const scope = demoScope();
    const token = mintToken(scope.workspaceId, scope.actorA.id);
    const { context, call } = await loadListRunEvents();
    seedInterleavedLanes(context.getRuntimeStore() as never, scope, 3, 5);

    const listed = parseToolResponse<ListResponse>(
      await call({ hubToken: token, projectId: scope.projectId, sessionId: SESSION, limit: 6 })
    );

    // Pre-fix this returned ticks 0,1,2,3,4,5 — sequences 1-2 of every lane, the oldest events.
    expect(listed.events.map(tickOf)).toEqual([9, 10, 11, 12, 13, 14]);
    expect(listed.events.map((event) => event.sequence)).toEqual([4, 4, 4, 5, 5, 5]);
  });

  it("hands back a nextCursor that resumes exactly where the page stopped", async () => {
    const scope = demoScope();
    const token = mintToken(scope.workspaceId, scope.actorA.id);
    const { context, call } = await loadListRunEvents();
    const runIds = seedInterleavedLanes(context.getRuntimeStore() as never, scope, 3, 5);

    const head = parseToolResponse<ListResponse>(
      await call({ hubToken: token, projectId: scope.projectId, sessionId: SESSION, limit: 4 })
    );
    const last = head.events.at(-1)!;
    expect(head.nextCursor).toEqual({ occurredAt: last.occurredAt, sequence: last.sequence, id: last.id });

    // Nothing newer yet.
    const idle = parseToolResponse<ListResponse>(
      await call({
        hubToken: token,
        projectId: scope.projectId,
        sessionId: SESSION,
        after: head.nextCursor
      })
    );
    expect(idle.events).toEqual([]);
    // An empty page has nothing to resume from; echoing the request cursor would read as progress.
    expect(idle.nextCursor).toBeUndefined();

    (context.getRuntimeStore() as never as { recordRunEvent: (input: Record<string, unknown>) => unknown }).recordRunEvent({
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      runId: runIds[0]!,
      actorId: scope.actorA.id,
      surface: "codex",
      sessionId: SESSION,
      eventType: "ToolResult",
      occurredAt: isoAt(99)
    });

    const followed = parseToolResponse<ListResponse>(
      await call({
        hubToken: token,
        projectId: scope.projectId,
        sessionId: SESSION,
        after: head.nextCursor
      })
    );
    expect(followed.events.map(tickOf)).toEqual([99]);
  });

  it("walks the whole scoped stream forward with no gaps and no duplicates", async () => {
    const scope = demoScope();
    const token = mintToken(scope.workspaceId, scope.actorA.id);
    const { context, call } = await loadListRunEvents();
    seedInterleavedLanes(context.getRuntimeStore() as never, scope, 3, 5);

    const everything = parseToolResponse<ListResponse>(
      await call({ hubToken: token, projectId: scope.projectId, sessionId: SESSION })
    ).events;
    expect(everything).toHaveLength(15);

    const walked: RunEventLike[] = [];
    // Start from a cursor older than the stream: the no-cursor read is the HEAD, so a caller that
    // wants the whole stream forward supplies a cursor it holds (here, one before everything).
    let after: Cursor | undefined = { occurredAt: "1970-01-01T00:00:00.000Z", sequence: 0, id: "" };
    for (let guard = 0; guard <= 50; guard += 1) {
      const page: ListResponse = parseToolResponse<ListResponse>(
        await call({ hubToken: token, projectId: scope.projectId, sessionId: SESSION, after, limit: 4 })
      );
      if (page.events.length === 0) break;
      expect(page.events.length).toBeLessThanOrEqual(4);
      walked.push(...page.events);
      after = page.nextCursor;
      expect(after).toBeDefined();
    }

    expect(walked.map((event) => event.id)).toEqual(everything.map((event) => event.id));
    expect(new Set(walked.map((event) => event.id)).size).toBe(everything.length);
  });

  it("keeps filterActorId opt-in and lets the cursor narrow, never widen, the read", async () => {
    const scope = demoScope();
    const token = mintToken(scope.workspaceId, scope.actorA.id);
    const { context, call } = await loadListRunEvents();
    seedInterleavedLanes(context.getRuntimeStore() as never, scope, 3, 5);

    const unfiltered = parseToolResponse<ListResponse>(
      await call({ hubToken: token, projectId: scope.projectId, sessionId: SESSION })
    );
    expect(new Set(unfiltered.events.map((event) => event.actorId)))
      .toEqual(new Set([scope.actorA.id, scope.actorB.id]));

    const narrowed = parseToolResponse<ListResponse>(
      await call({
        hubToken: token,
        projectId: scope.projectId,
        sessionId: SESSION,
        filterActorId: scope.actorB.id,
        after: { occurredAt: "1970-01-01T00:00:00.000Z", sequence: 0, id: "" },
        limit: 3
      })
    );
    expect(narrowed.events.length).toBeGreaterThan(0);
    expect(new Set(narrowed.events.map((event) => event.actorId))).toEqual(new Set([scope.actorB.id]));
  });

  it("still orders a single run by its own sequence and honors the per-run sinceSequence cursor", async () => {
    const scope = demoScope();
    const token = mintToken(scope.workspaceId, scope.actorA.id);
    const { context, call } = await loadListRunEvents();
    const runIds = seedInterleavedLanes(context.getRuntimeStore() as never, scope, 1, 6);

    const whole = parseToolResponse<ListResponse>(
      await call({ hubToken: token, projectId: scope.projectId, runId: runIds[0] })
    );
    expect(whole.events.map((event) => event.sequence)).toEqual([1, 2, 3, 4, 5, 6]);

    const forward = parseToolResponse<ListResponse>(
      await call({ hubToken: token, projectId: scope.projectId, runId: runIds[0], sinceSequence: 3, limit: 2 })
    );
    expect(forward.events.map((event) => event.sequence)).toEqual([4, 5]);

    const newest = parseToolResponse<ListResponse>(
      await call({ hubToken: token, projectId: scope.projectId, runId: runIds[0], limit: 2 })
    );
    expect(newest.events.map((event) => event.sequence)).toEqual([5, 6]);
  });
});
