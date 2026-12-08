import { expectedPublicFailure } from "./helpers/public-failure";
// Domain persistence fixture: isolate the web configuration wall; production
// anonymous JSONL refusal is exercised without mocks in execution-trust.test.ts.
vi.mock("../lib/data-source-coherence", async () => {
  const actual = await vi.importActual<typeof import("../lib/data-source-coherence")>("../lib/data-source-coherence");
  return { ...actual, assertCoherentDataSource: (source: Parameters<typeof actual.assertCoherentDataSource>[0]) =>
    actual.assertCoherentDataSource(source, { env: { ...process.env, SERAI_STORE_PATH: undefined } }) };
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { NextRequest } from "next/server";
import { resetDbClientForTesting } from "../lib/db";
import { emitWarRoomEventRecord, warRoomSnapshotRecord } from "../lib/dao/war-room";
import { GET as getSnapshot } from "../app/api/war-room/snapshot/route";
import { POST as postEvent } from "../app/api/war-room/events/route";

const ENV_KEYS = [
  "NEXT_PUBLIC_SUPABASE_URL",
  "SUPABASE_SERVICE_ROLE_KEY",
  "NEXT_PUBLIC_SUPABASE_ANON_KEY",
  "SERAI_FORCE_DEMO",
  "SERAI_STORE_PATH"
];

function jsonRequest(url: string, body: unknown, method = "POST"): NextRequest {
  return new Request(url, {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body)
  }) as NextRequest;
}

function rawJsonRequest(url: string, body: string, headers: HeadersInit = {}): NextRequest {
  return new Request(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body
  }) as NextRequest;
}

describe("apps/web war room DAO + routes (demo mode)", () => {
  const original: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const key of ENV_KEYS) {
      original[key] = process.env[key];
      delete process.env[key];
    }
    resetDbClientForTesting();
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (original[key] === undefined) delete process.env[key];
      else process.env[key] = original[key];
    }
    resetDbClientForTesting();
  });

  it("emits a tool_call_started event whose safe payload omits raw input", async () => {
    const result = await emitWarRoomEventRecord({
      eventType: "tool_call_started",
      title: "Codex ran github.create_issue",
      safePayload: { toolName: "github.create_issue", toolInput: { secret: "leak" } },
      actorId: "agent_codex",
      liveItem: { kind: "tool_call", status: "running" }
    });
    expect(result.source).toBe("demo");
    expect(result.event.safePayload.toolName).toBe("github.create_issue");
    expect(result.event.safePayload).not.toHaveProperty("toolInput");
    expect(result.liveItem?.status).toBe("running");
  });

  it("returns a well-formed (empty) snapshot in stateless demo mode", async () => {
    const result = await warRoomSnapshotRecord({ actorId: "agent_codex" });
    expect(result.source).toBe("demo");
    expect(Array.isArray(result.snapshot.events)).toBe(true);
    expect(result.snapshot.window.liveWindowMinutes).toBe(60);
    expect(result.snapshot.window.maxEvents).toBe(250);
  });

  it("shares emit → snapshot state through a JSONL store and redacts cross-seat", async () => {
    const dir = mkdtempSync(join(tmpdir(), "serai-web-warroom-"));
    process.env.SERAI_STORE_PATH = join(dir, "store.jsonl");
    resetDbClientForTesting();
    try {
      await emitWarRoomEventRecord({
        eventType: "tool_call_started",
        title: "Codex tool call",
        actorId: "agent_codex",
        receiptId: "rcpt_web",
        payloadRef: "payload_web"
      });

      const owner = await warRoomSnapshotRecord({ actorId: "agent_codex" });
      expect(owner.snapshot.events.length).toBeGreaterThanOrEqual(1);
      expect(owner.snapshot.events.every((event) => event.redacted === false)).toBe(true);

      // A second emit in a separate DAO call (separate store instance) must be visible
      // on the next snapshot with a higher sequence — the DAO loads/refreshes one durable
      // store per request rather than writing one fresh seed and reading another.
      const firstLatest = owner.snapshot.latestSequence;
      await emitWarRoomEventRecord({
        eventType: "tool_call_finished",
        title: "Codex tool call done",
        actorId: "agent_codex",
        receiptId: "rcpt_web_2"
      });
      const afterSecond = await warRoomSnapshotRecord({ actorId: "agent_codex" });
      expect(afterSecond.snapshot.events.length).toBeGreaterThanOrEqual(2);
      expect(afterSecond.snapshot.latestSequence).toBeGreaterThan(firstLatest);

      // agent_readonly is owned by user_reader — a different seat → redacted.
      const crossSeat = await warRoomSnapshotRecord({ actorId: "agent_readonly" });
      expect(crossSeat.snapshot.events.length).toBeGreaterThanOrEqual(1);
      expect(crossSeat.snapshot.events.every((event) => event.redacted === true)).toBe(true);
      expect(crossSeat.snapshot.events.every((event) => !("payloadRef" in event))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("GET /api/war-room/snapshot returns 200 with a snapshot", async () => {
    const response = await getSnapshot(
      new Request("http://localhost/api/war-room/snapshot?projectId=proj_serai&actorId=agent_codex") as NextRequest
    );
    expect(response.status).toBe(200);
    const payload = await response.json();
    expect(payload.snapshot.window.maxEvents).toBe(250);
  });

  it("POST /api/war-room/events emits an event and rejects an invalid event type", async () => {
    const ok = await postEvent(
      jsonRequest("http://localhost/api/war-room/events", {
        eventType: "workflow_state_changed",
        title: "planning",
        actorId: "agent_codex"
      })
    );
    expect(ok.status).toBe(201);

    const bad = await postEvent(
      jsonRequest("http://localhost/api/war-room/events", { eventType: "not_a_real_type", title: "x" })
    );
    expect(bad.status).toBe(400);

    const huge = JSON.stringify({ eventType: "workflow_state_changed", title: "x", padding: "x".repeat(65 * 1024) });
    const oversized = await postEvent(
      rawJsonRequest("http://localhost/api/war-room/events", huge, { "content-length": String(huge.length) })
    );
    expect(oversized.status).toBe(413);
    await expect(oversized.json()).resolves.toEqual({ error: "payload_too_large", failure: expectedPublicFailure("INVALID_TOOL_INPUT", "The request body exceeds the allowed size.") });
  });

  it("POST /api/war-room/events answers a null JSON body with 400 instead of throwing", async () => {
    const response = await postEvent(rawJsonRequest("http://localhost/api/war-room/events", "null"));
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: "eventType must be a valid war room event type." });
  });

  it("POST /api/war-room/events uses active request-scope cookies when body scope is omitted", async () => {
    const response = await postEvent(
      new Request("http://localhost/api/war-room/events", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: "serai_workspace_id=ws_demo; serai_project_id=proj_avenoxos"
        },
        body: JSON.stringify({
          eventType: "workflow_state_changed",
          title: "planning",
          actorId: "agent_codex"
        })
      }) as NextRequest
    );

    expect(response.status).toBe(201);
    const payload = await response.json();
    expect(payload.event.projectId).toBe("proj_avenoxos");
  });
});

describe("apps/web war room route error mapping", () => {
  const ROUTE_ERROR_MAPPING_TIMEOUT_MS = 15_000;

  afterEach(() => {
    vi.resetModules();
    vi.restoreAllMocks();
  });

  it("POST /api/war-room/events does not echo raw backend errors", async () => {
    vi.resetModules();
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.doMock("../lib/dao/war-room", async (importOriginal) => {
      const actual = await importOriginal<typeof import("../lib/dao/war-room")>();
      return {
        ...actual,
        emitWarRoomEventRecord: vi.fn(async () => {
          throw new Error("permission denied for function public.emit_war_room_event");
        })
      };
    });

    const { POST } = await import("../app/api/war-room/events/route");
    const response = await POST(
      jsonRequest("http://localhost/api/war-room/events", {
        eventType: "workflow_state_changed",
        title: "planning",
        actorId: "agent_codex"
      })
    );

    const text = await response.text();
    expect(text).not.toContain("permission denied");
    expect(text).not.toContain("emit_war_room_event");
    expect(response.status).toBe(500);
    expect(JSON.parse(text)).toEqual({ error: "Unable to emit war room event." });
    expect(consoleError).toHaveBeenCalledWith("[war_room_events] failed", { name: "Error", message: expect.any(String) });
  }, ROUTE_ERROR_MAPPING_TIMEOUT_MS);

  it("GET /api/war-room/snapshot does not echo raw backend errors", async () => {
    vi.resetModules();
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.doMock("../lib/dao/war-room", async (importOriginal) => {
      const actual = await importOriginal<typeof import("../lib/dao/war-room")>();
      return {
        ...actual,
        warRoomSnapshotRecord: vi.fn(async () => {
          throw new Error("relation public.war_room_events_internal does not exist");
        })
      };
    });

    const { GET } = await import("../app/api/war-room/snapshot/route");
    const response = await GET(new Request("http://localhost/api/war-room/snapshot?projectId=proj_serai") as NextRequest);

    const text = await response.text();
    expect(text).not.toContain("relation public");
    expect(text).not.toContain("war_room_events_internal");
    expect(response.status).toBe(500);
    expect(JSON.parse(text)).toEqual({ error: "Unable to load war room snapshot." });
    expect(consoleError).toHaveBeenCalledWith("[war_room_snapshot] failed", { name: "Error", message: expect.any(String) });
  }, ROUTE_ERROR_MAPPING_TIMEOUT_MS);
});

// The stdio tool declares sinceSequence as a nonnegative integer and the tunnel answers 400 for
// anything else. The web route used to run the raw query value through Number() and drop whatever
// was not finite, so a malformed cursor read as "no cursor" and a negative or fractional one reached
// the snapshot builder.
describe("GET /api/war-room/snapshot sinceSequence", () => {
  const original: Record<string, string | undefined> = {};
  const url = (query: string) => `http://localhost/api/war-room/snapshot?projectId=proj_serai${query}`;

  beforeEach(() => {
    for (const key of ENV_KEYS) {
      original[key] = process.env[key];
      delete process.env[key];
    }
    resetDbClientForTesting();
  });

  afterEach(() => {
    vi.doUnmock("../lib/dao/war-room");
    vi.resetModules();
    for (const key of ENV_KEYS) {
      if (original[key] === undefined) delete process.env[key];
      else process.env[key] = original[key];
    }
    resetDbClientForTesting();
  });

  async function routeWithRecordedDao() {
    vi.resetModules();
    const record = vi.fn(async (_input: Record<string, unknown>) => ({ source: "demo", snapshot: {}, actorId: "user_avenox", ownedSeatId: null }));
    vi.doMock("../lib/dao/war-room", async (importOriginal) => {
      const actual = await importOriginal<typeof import("../lib/dao/war-room")>();
      return { ...actual, warRoomSnapshotRecord: record };
    });
    const { GET } = await import("../app/api/war-room/snapshot/route");
    return { GET, record };
  }

  it.each([
    ["-1"],
    ["1.5"],
    ["0x10"],
    ["abc"],
    [""],
    ["-0"],
    ["+1"],
    ["1e3"],
    [" 42"],
    ["42 "],
    ["4 2"],
    ["NaN"],
    ["Infinity"],
    ["0b11"],
    ["1_000"],
    ["١٢"],
    // One past Number.MAX_SAFE_INTEGER: all digits, but it cannot name an exact sequence.
    ["9007199254740992"],
    ["9".repeat(400)]
  ])("answers a malformed sinceSequence (case %#) with 400 before the DAO runs", async (raw) => {
    const { GET, record } = await routeWithRecordedDao();

    const response = await GET(new Request(url(`&sinceSequence=${encodeURIComponent(raw)}`)) as NextRequest);

    expect({ status: response.status, body: await response.json() }).toEqual({
      status: 400,
      body: { error: "sinceSequence must be a nonnegative integer." }
    });
    expect(record).not.toHaveBeenCalled();
  });

  it("refuses a repeated sinceSequence whose first value is malformed", async () => {
    const { GET, record } = await routeWithRecordedDao();

    const response = await GET(new Request(url("&sinceSequence=abc&sinceSequence=3")) as NextRequest);

    expect(response.status).toBe(400);
    expect(record).not.toHaveBeenCalled();
  });

  it.each([
    ["0", 0],
    ["42", 42],
    ["007", 7],
    ["9007199254740991", Number.MAX_SAFE_INTEGER]
  ])("passes sinceSequence=%j to the DAO as the number %d", async (raw, expected) => {
    const { GET, record } = await routeWithRecordedDao();

    const response = await GET(new Request(url(`&sinceSequence=${raw}`)) as NextRequest);

    expect(response.status).toBe(200);
    expect(record).toHaveBeenCalledTimes(1);
    expect(record.mock.calls[0]![0].sinceSequence).toBe(expected);
  });

  it("passes an absent sinceSequence to the DAO as undefined", async () => {
    const { GET, record } = await routeWithRecordedDao();

    const response = await GET(new Request(url("")) as NextRequest);

    expect(response.status).toBe(200);
    expect(record).toHaveBeenCalledTimes(1);
    expect(record.mock.calls[0]![0]).toHaveProperty("sinceSequence", undefined);
  });

  // Unmocked: the real DAO (requireWebScope + authorizeWebViewer) behind the route.
  it("applies a valid cursor through the real DAO and refuses a malformed one", async () => {
    process.env.SERAI_FORCE_DEMO = "1";
    const headers = { cookie: "serai_workspace_id=ws_demo; serai_project_id=proj_serai" };
    const get = (query: string) => getSnapshot(new Request(url(query), { headers }) as NextRequest);

    const all = await get("&sinceSequence=0");
    expect(all.status).toBe(200);
    const events = ((await all.json()) as { snapshot: { events: Array<{ sequence: number }> } }).snapshot.events;
    const cursor = events.length > 0 ? Math.max(...events.map((event) => event.sequence)) : 0;

    const after = await get(`&sinceSequence=${cursor}`);
    expect(after.status).toBe(200);
    const afterBody = (await after.json()) as { snapshot: { sinceSequence?: number; events: Array<{ sequence: number }> } };
    expect(afterBody.snapshot.sinceSequence).toBe(cursor);
    expect(afterBody.snapshot.events.every((event) => event.sequence > cursor)).toBe(true);

    const refused = await get("&sinceSequence=-1");
    expect({ status: refused.status, body: await refused.json() }).toEqual({
      status: 400,
      body: { error: "sinceSequence must be a nonnegative integer." }
    });
  });

  // The stateless demo store holds no war room events, so the case above cannot show the cursor
  // filtering anything. This one puts two real events behind the route.
  it("returns only the events after a valid cursor from a store that holds some", async () => {
    const dir = mkdtempSync(join(tmpdir(), "serai-web-warroom-cursor-"));
    process.env.SERAI_STORE_PATH = join(dir, "store.jsonl");
    resetDbClientForTesting();
    try {
      const first = await emitWarRoomEventRecord({ eventType: "tool_call_started", title: "first", actorId: "agent_codex" });
      const second = await emitWarRoomEventRecord({ eventType: "tool_call_finished", title: "second", actorId: "agent_codex" });
      expect(second.event.sequence).toBeGreaterThan(first.event.sequence);
      const sequences = async (query: string) => {
        const response = await getSnapshot(new Request(url(`&actorId=agent_codex${query}`)) as NextRequest);
        expect(response.status).toBe(200);
        const body = (await response.json()) as { snapshot: { events: Array<{ sequence: number }> } };
        return body.snapshot.events.map((event) => event.sequence);
      };

      const everything = await sequences("");
      expect(everything).toEqual(expect.arrayContaining([first.event.sequence, second.event.sequence]));

      const afterFirst = await sequences(`&sinceSequence=${first.event.sequence}`);
      expect(afterFirst).toContain(second.event.sequence);
      expect(afterFirst.every((sequence) => sequence > first.event.sequence)).toBe(true);

      expect(await sequences(`&sinceSequence=${second.event.sequence}`)).toEqual([]);

      // A refused cursor is not read as "no cursor": nothing is returned with it.
      const refused = await getSnapshot(new Request(url("&actorId=agent_codex&sinceSequence=-1")) as NextRequest);
      expect(refused.status).toBe(400);
      expect(await refused.json()).toEqual({ error: "sinceSequence must be a nonnegative integer." });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("POST /api/war-room/events with a non-string body scope", () => {
  const original: Record<string, string | undefined> = {};
  const emit = (scope: Record<string, unknown>) =>
    postEvent(
      new Request("http://localhost/api/war-room/events", {
        method: "POST",
        headers: { "content-type": "application/json", cookie: "serai_workspace_id=ws_demo; serai_project_id=proj_avenoxos" },
        body: JSON.stringify({ eventType: "workflow_state_changed", title: "planning", actorId: "agent_codex", ...scope })
      }) as NextRequest
    );

  beforeEach(() => {
    for (const key of ENV_KEYS) {
      original[key] = process.env[key];
      delete process.env[key];
    }
    resetDbClientForTesting();
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (original[key] === undefined) delete process.env[key];
      else process.env[key] = original[key];
    }
    resetDbClientForTesting();
  });

  it.each([
    [{ workspaceId: true }, "Workspace scope must be a string."],
    [{ projectId: 7 }, "Project scope must be a string."],
    [{ projectId: { id: "proj_serai" } }, "Project scope must be a string."]
  ] as const)("refuses %j with 400 instead of emitting in the cookie scope", async (scope, error) => {
    const response = await emit(scope);

    expect({ status: response.status, body: await response.json() }).toEqual({ status: 400, body: { error } });
  });

  it("still reads a null body scope as absent and emits in the cookie scope", async () => {
    const response = await emit({ workspaceId: null, projectId: null });

    expect(response.status).toBe(201);
    const payload = await response.json();
    expect(payload.event.projectId).toBe("proj_avenoxos");
  });
});
