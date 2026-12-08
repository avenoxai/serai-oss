// Domain persistence fixture: isolate the web configuration wall; production
// anonymous JSONL refusal is exercised without mocks in execution-trust.test.ts.
vi.mock("../lib/data-source-coherence", async () => {
  const actual = await vi.importActual<typeof import("../lib/data-source-coherence")>("../lib/data-source-coherence");
  return { ...actual, assertCoherentDataSource: (source: Parameters<typeof actual.assertCoherentDataSource>[0]) =>
    actual.assertCoherentDataSource(source, { env: { ...process.env, SERAI_STORE_PATH: undefined } }) };
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { NextRequest } from "next/server";
import {
  createDemoDataset,
  createRuntimeStore,
  demoDataset,
  InMemoryHubStore,
  isRetiredActor,
  type HubDataset
} from "@serai/core";
import type { DbClient } from "../lib/db";
import { resetDbClientForTesting } from "../lib/db";
import {
  authorizeWebViewer,
  resolveRequestedActorFilter,
  WebAuthError,
  type AgentIdentityReader
} from "../lib/actor-auth";
import * as runEventsDao from "../lib/dao/run-events";
import { runTimelineRecord } from "../lib/dao/run-events";
import { GET as getRunTimeline } from "../app/api/runs/timeline/route";

const daoSource = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), "../lib/dao/run-events.ts"), "utf8");

const ENV_KEYS = [
  "NEXT_PUBLIC_SUPABASE_URL",
  "SUPABASE_SERVICE_ROLE_KEY",
  "NEXT_PUBLIC_SUPABASE_ANON_KEY",
  "SERAI_FORCE_DEMO",
  "SERAI_STORE_PATH"
];

// Two lanes owned by DIFFERENT humans in one workspace/project — the shape the Activity
// History surface is actually opened for during a fleet run. SERAI_STORE_PATH must already
// point at the JSONL file the DAO will read back.
async function seedTwoActorTimeline(): Promise<{ codexRunId: string; readonlyRunId: string }> {
  const store = createRuntimeStore(createDemoDataset());
  const codex = store.startRun({
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    surface: "codex",
    sessionId: "session_skeleton",
    title: "Codex lane"
  });
  const readonly = store.startRun({
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_readonly",
    surface: "cli",
    title: "CLI lane"
  });
  await (store as { flush?: () => Promise<void> }).flush?.();
  return { codexRunId: codex.run.id, readonlyRunId: readonly.run.id };
}

describe("apps/web run timeline DAO + route", () => {
  const original: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const key of ENV_KEYS) {
      original[key] = process.env[key];
      delete process.env[key];
    }
    resetDbClientForTesting();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    for (const key of ENV_KEYS) {
      if (original[key] === undefined) delete process.env[key];
      else process.env[key] = original[key];
    }
    resetDbClientForTesting();
  });

  it("reads canonical run events from the runtime store and API", async () => {
    const dir = mkdtempSync(join(tmpdir(), "serai-web-runs-"));
    process.env.SERAI_STORE_PATH = join(dir, "store.jsonl");
    resetDbClientForTesting();
    try {
      const store = createRuntimeStore(JSON.parse(JSON.stringify(demoDataset)) as typeof demoDataset);
      const started = store.startRun({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        surface: "codex",
        sessionId: "session_skeleton",
        title: "Web timeline"
      });
      store.recordRunEvent({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        runId: started.run.id,
        eventType: "ContextCompiled",
        safePayload: { contextSnapshotId: "snap_web", token: "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx" }
      });
      await (store as { flush?: () => Promise<void> }).flush?.();

      const dao = await runTimelineRecord({ actorId: "agent_codex", runId: started.run.id });
      expect(dao.source).toBe("demo");
      expect(dao.timeline.items.map((item) => item.eventType)).toEqual(["RunStarted", "ContextCompiled"]);
      expect(dao.timeline.items[1]?.safePayload).toEqual({ contextSnapshotId: "snap_web" });

      const response = await getRunTimeline(
        new Request(`http://localhost/api/runs/timeline?projectId=proj_serai&actorId=agent_codex&runId=${started.run.id}`) as NextRequest
      );
      expect(response.status).toBe(200);
      const payload = await response.json();
      expect(payload.timeline.cursors.latestSequence).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("uses active request-scope cookies when timeline query scope is omitted", async () => {
    const dir = mkdtempSync(join(tmpdir(), "serai-web-runs-cookie-scope-"));
    process.env.SERAI_STORE_PATH = join(dir, "store.jsonl");
    resetDbClientForTesting();
    try {
      const store = createRuntimeStore(JSON.parse(JSON.stringify(demoDataset)) as typeof demoDataset);
      const started = store.startRun({
        workspaceId: "ws_demo",
        projectId: "proj_avenoxos",
        actorId: "agent_codex",
        surface: "codex",
        sessionId: "session_avenoxos",
        title: "Cookie scoped timeline"
      });
      await (store as { flush?: () => Promise<void> }).flush?.();

      const response = await getRunTimeline(
        new Request(`http://localhost/api/runs/timeline?runId=${started.run.id}`, {
          headers: { cookie: "serai_workspace_id=ws_demo; serai_project_id=proj_avenoxos" }
        }) as NextRequest
      );

      expect(response.status).toBe(200);
      const payload = await response.json();
      expect(payload.timeline.items.map((item: { runId: string }) => item.runId)).toEqual([started.run.id]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("asks Supabase refresh for the requested run timeline instead of relying on project-wide cached rows", () => {
    expect(daoSource).toContain("runId?: string");
    expect(daoSource).toContain("sinceSequence?: number");
    expect(daoSource).toContain("runId: input.runId");
    expect(daoSource).toContain("sinceSequence: input.sinceSequence");
  });

  // C7. The predecessor of this block was a source-text pin
  // (`expect(daoSource).toMatch(/getRunTimeline\(\{[^}]*\n\s+actorId,\n/)`) that asserted the
  // DEFECT as correct: it required the wall's RESOLVED actorId to be passed into the store as a
  // filter, which silently narrowed History to one arbitrary owned seat (or to an empty page for
  // a member holding no seat, since the wall then falls back to the owner id, which matches no
  // run event). Run timelines are workspace/project-scoped, not actor-private — commit 5e284abbc
  // adjudicated that for MCP to match the CLI's `--actor` opt-in. The half of T1-9 that was a
  // real invariant (a client actorId is never identity) is now pinned behaviorally: a requested
  // actorId is validated against the authorized scope and 403s outside it.
  it("still routes the raw query-string actorId through the wall as a request, never as identity (T1-9)", () => {
    // A verified Supabase session is not constructible through the DAO (it resolves its own db
    // client), so this one wiring fact stays structural; the SEMANTICS it protects are covered
    // behaviorally by the resolveRequestedActorFilter suite below and by actor-auth.test.ts.
    expect(daoSource).toContain("requestedActorId: input.actorId");

    // Anchored on the actual call site rather than on a string nobody would type: whatever else
    // moves in this file, the store's actorId must come from the VALIDATED filter and never from
    // the wall's resolved identity (`actorId,` / `auth.actorId` — the shape of the original
    // defect) nor from raw client input (`input.actorId`) smuggled past resolveRequestedActorFilter.
    const timelineCall = daoSource.match(/store\.getRunTimeline\(\{[\s\S]*?\n\s*\}\)/);
    expect(timelineCall).not.toBeNull();
    expect(timelineCall![0]).toMatch(/actorId: filterActorId\b/);
    expect(timelineCall![0]).not.toMatch(/actorId: (?:auth\.actorId|input\.actorId)\b/);
    expect(timelineCall![0]).not.toMatch(/\n\s*actorId,\s*\n/);
  });

  it("returns every actor's events in the authorized scope when no actor filter is requested", async () => {
    const dir = mkdtempSync(join(tmpdir(), "serai-web-runs-multi-actor-"));
    process.env.SERAI_STORE_PATH = join(dir, "store.jsonl");
    resetDbClientForTesting();
    try {
      await seedTwoActorTimeline();

      const dao = await runTimelineRecord({});

      const actorIds = new Set(dao.timeline.items.map((item) => item.actorId));
      expect(actorIds.has("agent_codex")).toBe(true);
      expect(actorIds.has("agent_readonly")).toBe(true);
      // The echoed filter must stay empty too, so the surface cannot advertise a narrowing it
      // never applied.
      expect(dao.timeline.actorId).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("narrows to a requested actor that exists inside the authorized scope", async () => {
    const dir = mkdtempSync(join(tmpdir(), "serai-web-runs-requested-actor-"));
    process.env.SERAI_STORE_PATH = join(dir, "store.jsonl");
    resetDbClientForTesting();
    try {
      await seedTwoActorTimeline();

      const dao = await runTimelineRecord({ actorId: "agent_readonly" });

      expect(dao.timeline.items.length).toBeGreaterThan(0);
      expect(new Set(dao.timeline.items.map((item) => item.actorId))).toEqual(new Set(["agent_readonly"]));
      expect(dao.timeline.actorId).toBe("agent_readonly");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("treats an empty actorId query value as no filter rather than an out-of-scope request", async () => {
    const dir = mkdtempSync(join(tmpdir(), "serai-web-runs-empty-actor-"));
    process.env.SERAI_STORE_PATH = join(dir, "store.jsonl");
    resetDbClientForTesting();
    try {
      await seedTwoActorTimeline();

      // `?actorId=` reaches the DAO as "" (route: `params.get("actorId") ?? undefined`).
      const dao = await runTimelineRecord({ actorId: "" });

      expect(dao.timeline.actorId).toBeUndefined();
      expect(new Set(dao.timeline.items.map((item) => item.actorId))).toEqual(
        new Set(["agent_codex", "agent_readonly"])
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects a requested actor outside the authorized scope with the wall's 403", async () => {
    await expect(runTimelineRecord({ actorId: "agent_not_in_this_workspace" })).rejects.toMatchObject({
      name: "WebAuthError",
      status: 403
    });
    await expect(runTimelineRecord({ actorId: "agent_not_in_this_workspace" })).rejects.toThrow(
      /^That agent identity is not in this workspace scope\.$/
    );
  });

  it("maps an out-of-scope timeline actor request onto a 403 response body", async () => {
    const response = await getRunTimeline(
      new Request(
        "http://localhost/api/runs/timeline?projectId=proj_serai&actorId=agent_not_in_this_workspace"
      ) as NextRequest
    );

    expect(response.status).toBe(403);
    const body = (await response.json()) as { error: string };
    expect(body.error).toBe("That agent identity is not in this workspace scope.");
  });

  it("clamps public timeline limits to the dashboard window", async () => {
    const response = await getRunTimeline(
      new Request("http://localhost/api/runs/timeline?limit=999") as NextRequest
    );
    expect(response.status).toBe(200);
    const routeSource = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), "../app/api/runs/timeline/route.ts"), "utf8");
    expect(routeSource).toContain("boundedIntegerParam");
    expect(routeSource).toContain("max: 100");
  });

  it("logs unexpected timeline faults without echoing raw backend details", async () => {
    const raw = "PostgREST failed: relation public.run_events_shadow does not exist";
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(runEventsDao, "runTimelineRecord").mockRejectedValue(new Error(raw));

    const response = await getRunTimeline(new Request("http://localhost/api/runs/timeline") as NextRequest);

    expect(response.status).toBe(500);
    const body = (await response.json()) as { error: string };
    expect(body.error).toBe("Failed to load run timeline.");
    expect(body.error).not.toContain("PostgREST");
    expect(body.error).not.toContain("run_events_shadow");
    expect(consoleError).toHaveBeenCalledWith("[runs.timeline] failed", { name: "Error", message: expect.any(String) });
  });
});

// The Supabase SESSION seam — the one the DAO's own tests cannot reach, because runTimelineRecord
// resolves its own db client. Only `auth.getUser` is stubbed; the real @serai/core viewer
// resolvers, the real demo dataset and the real wall run end to end.
describe("resolveRequestedActorFilter (run timeline visibility contract)", () => {
  const WS = "ws_demo";
  const PROJECT = "proj_serai";
  const OWNER = "user_avenox";

  function supabaseSessionDb(userId: string): DbClient {
    return {
      kind: "supabase",
      url: "https://example.supabase.co",
      client: {
        auth: {
          getUser: async () => ({
            data: { user: { id: userId, email: "operator@serai.run", user_metadata: {} } },
            error: null
          })
        }
      }
    } as unknown as DbClient;
  }

  // FW-F2. The resolver's authority is a targeted store read, not the hydrated snapshot, so these
  // tests model the two as separate objects: `durable` is what the store can reach (the real
  // relation), `windowed` is what hydration actually loaded. On Supabase they genuinely differ —
  // `dataset.actors` is a newest-first REFRESH_ROW_WINDOW slice — and pruning the windowed copy is
  // the only faithful way to reproduce that here. The read itself is the real InMemoryHubStore
  // one; the wrapper only counts calls so "accepted without an extra read" can be asserted.
  function identityReader(durable: HubDataset) {
    const store = new InMemoryHubStore(durable, { clone: false });
    const calls: Array<{ workspaceId: string; actorId: string }> = [];
    return {
      calls,
      reader: {
        readAgentIdentity: (input: { workspaceId: string; actorId: string }) => {
          calls.push(input);
          return store.readAgentIdentity(input);
        }
      } as AgentIdentityReader
    };
  }

  // A dataset whose identity rows have been dropped, exactly as a row window would drop them.
  function windowedWithout(dataset: HubDataset, ...actorIds: string[]): HubDataset {
    const dropped = new Set(actorIds);
    return { ...dataset, actors: dataset.actors.filter((actor) => !dropped.has(actor.id)) };
  }

  beforeEach(() => {
    // access-control fails safe to "closed" when unset; these tests pin the open product.
    vi.stubEnv("SERAI_ACCESS_MODE", "open");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("does not substitute the wall's resolved seat for an absent filter request", async () => {
    const dataset = createDemoDataset();
    const ownedSeats = dataset.actors.filter((actor) => actor.workspaceId === WS && actor.ownerId === OWNER);
    // Precondition for the defect: one human holds SEVERAL seats (one per surface), so the wall's
    // `.find()` lands on one arbitrary identity out of many.
    expect(ownedSeats.length).toBeGreaterThan(1);

    const authority = new InMemoryHubStore(dataset);
    const auth = await authorizeWebViewer(supabaseSessionDb(OWNER), dataset, { workspaceId: WS, projectId: PROJECT }, async () => authority.snapshot());
    expect(ownedSeats.some((seat) => seat.id === auth.actorId)).toBe(true);

    const { reader, calls } = identityReader(dataset);
    expect(await resolveRequestedActorFilter(reader, dataset, { workspaceId: WS, projectId: PROJECT }, auth, undefined))
      .toBeUndefined();
    // No request, no question to ask the store.
    expect(calls).toEqual([]);
  });

  it("returns no filter for a session member who holds no agent seat in scope", async () => {
    const dataset = createDemoDataset();
    dataset.actors = dataset.actors.filter((actor) => actor.ownerId !== OWNER);

    const authority = new InMemoryHubStore(dataset);
    const auth = await authorizeWebViewer(supabaseSessionDb(OWNER), dataset, { workspaceId: WS, projectId: PROJECT }, async () => authority.snapshot());

    // The wall falls back to the OWNER id, which is not an actor and matches no run event...
    expect(auth.ownedSeatId).toBeUndefined();
    expect(auth.actorId).toBe(OWNER);
    expect((dataset.runEvents ?? []).some((event) => event.actorId === auth.actorId)).toBe(false);
    // ...so using it as a filter would render a permanently empty history.
    const { reader } = identityReader(dataset);
    expect(await resolveRequestedActorFilter(reader, dataset, { workspaceId: WS, projectId: PROJECT }, auth, undefined))
      .toBeUndefined();
  });

  it("honors a request for the viewer's own resolved owner id without spending a read", async () => {
    const dataset = createDemoDataset();
    dataset.actors = dataset.actors.filter((actor) => actor.ownerId !== OWNER);
    const authority = new InMemoryHubStore(dataset);
    const auth = await authorizeWebViewer(supabaseSessionDb(OWNER), dataset, { workspaceId: WS, projectId: PROJECT }, async () => authority.snapshot());

    const { reader, calls } = identityReader(dataset);
    expect(await resolveRequestedActorFilter(reader, dataset, { workspaceId: WS, projectId: PROJECT }, auth, OWNER))
      .toBe(OWNER);
    // An owner id is not an agent identity; proving that durably would always come back empty, so
    // the wall's own actor must be accepted before the read, not after it.
    expect(calls).toEqual([]);
  });

  it("honors a request for another human's agent identity in the same scope (workspace-scoped, not actor-private)", async () => {
    const dataset = createDemoDataset();
    const foreignSeat = dataset.actors.find((actor) => actor.workspaceId === WS && actor.ownerId !== OWNER);
    expect(foreignSeat).toBeDefined();
    const authority = new InMemoryHubStore(dataset);
    const auth = await authorizeWebViewer(supabaseSessionDb(OWNER), dataset, { workspaceId: WS, projectId: PROJECT }, async () => authority.snapshot());

    const { reader, calls } = identityReader(dataset);
    expect(
      await resolveRequestedActorFilter(reader, dataset, { workspaceId: WS, projectId: PROJECT }, auth, foreignSeat!.id)
    ).toBe(foreignSeat!.id);
    // Already in the window: the fast path answers it.
    expect(calls).toEqual([]);
  });

  it("honors a workspace-global identity inside a project scope", async () => {
    const dataset = createDemoDataset();
    const base = dataset.actors.find((actor) => actor.id === "agent_codex");
    expect(base).toBeDefined();
    dataset.actors.push({ ...base!, id: "agent_workspace_global", projectId: undefined });

    const { reader } = identityReader(dataset);
    expect(
      await resolveRequestedActorFilter(
        reader,
        dataset,
        { workspaceId: WS, projectId: PROJECT },
        { ownerId: OWNER },
        "agent_workspace_global"
      )
    ).toBe("agent_workspace_global");
  });

  // PRESERVATION half of FW-F2: the case the retired run-event fallback used to cover — a seat
  // outside the identity window that owns an event visible right here — must still be accepted,
  // now through the targeted read instead. The call log proves which mechanism answered it.
  it("still accepts a windowed-out seat that owns a visible event, now via the targeted read", async () => {
    const durable = createDemoDataset();
    const visible = (durable.runEvents ?? []).find(
      (event) => event.workspaceId === WS && event.projectId === PROJECT && event.actorId
    );
    expect(visible).toBeDefined();
    const seat = durable.actors.find((actor) => actor.id === visible!.actorId);
    expect(seat).toBeDefined();
    expect(seat!.id).not.toBe(OWNER);
    const windowed = windowedWithout(durable, seat!.id);
    expect(windowed.actors.some((actor) => actor.id === seat!.id)).toBe(false);

    const { reader, calls } = identityReader(durable);
    expect(
      await resolveRequestedActorFilter(reader, windowed, { workspaceId: WS, projectId: PROJECT }, { ownerId: OWNER }, seat!.id)
    ).toBe(seat!.id);
    expect(calls).toEqual([{ workspaceId: WS, actorId: seat!.id }]);
  });

  // THE FW-F2 regression. Same window state, but the seat owns NO run event at all: the old
  // run-event fallback was itself run_events-window bounded, so it could only ever rescue a seat
  // whose events were also still hydrated — an identity older than BOTH windows drew the wall's
  // 403 while its row existed. This case 403'd before the targeted read and is accepted after it.
  it("accepts a windowed-out seat that has not emitted a single run event", async () => {
    const durable = createDemoDataset();
    const seat = durable.actors.find((actor) => actor.workspaceId === WS && actor.projectId === PROJECT);
    expect(seat).toBeDefined();
    durable.runEvents = [];
    const windowed = windowedWithout(durable, seat!.id);
    expect((windowed.runEvents ?? []).length).toBe(0);

    const { reader } = identityReader(durable);
    expect(
      await resolveRequestedActorFilter(reader, windowed, { workspaceId: WS, projectId: PROJECT }, { ownerId: OWNER }, seat!.id)
    ).toBe(seat!.id);
  });

  // Retirement gates implicit actor SELECTION, not history: a retired lane's runs are still part
  // of this project's timeline, so filtering History to it must keep working.
  it("accepts a retired identity as an explicit filter target", async () => {
    const durable = createDemoDataset();
    const seat = durable.actors.find((actor) => actor.workspaceId === WS && actor.projectId === PROJECT);
    expect(seat).toBeDefined();
    seat!.metadata = { ...seat!.metadata, retired: true, retiredReason: "lane closed" };
    expect(isRetiredActor(seat!)).toBe(true);
    const windowed = windowedWithout(durable, seat!.id);

    const { reader } = identityReader(durable);
    expect(
      await resolveRequestedActorFilter(reader, windowed, { workspaceId: WS, projectId: PROJECT }, { ownerId: OWNER }, seat!.id)
    ).toBe(seat!.id);
  });

  // The targeted read replaced the run-event fallback, so an identity bound to a SIBLING project
  // must 403 even when it owns an event visible in the requested scope — the identity row, not the
  // event, is the authority on where a seat lives.
  it("403s an identity bound to a different project even when it owns a visible event here", async () => {
    const durable = createDemoDataset();
    const visible = (durable.runEvents ?? []).find(
      (event) => event.workspaceId === WS && event.projectId === PROJECT
    );
    expect(visible).toBeDefined();
    const seat = durable.actors.find((actor) => actor.id === visible!.actorId);
    expect(seat).toBeDefined();
    seat!.projectId = "proj_avenoxos";
    const windowed = windowedWithout(durable, seat!.id);

    const { reader } = identityReader(durable);
    await expect(
      resolveRequestedActorFilter(reader, windowed, { workspaceId: WS, projectId: PROJECT }, { ownerId: OWNER }, seat!.id)
    ).rejects.toThrow(/^That agent identity is not in this workspace scope\.$/);
  });

  // The fast path is keyed by (workspaceId, actorId), not by id alone, so a same-id row belonging
  // to another tenant can never be the row that accepts the request — it falls through to the
  // targeted read, which is workspace-scoped and answers the same way.
  it("never lets a same-id row from another workspace satisfy the fast path", async () => {
    const durable = createDemoDataset();
    const seat = durable.actors.find((actor) => actor.workspaceId === WS && actor.projectId === PROJECT);
    expect(seat).toBeDefined();
    // A dataset that (impossibly, but defensively) carries the id under a foreign workspace only.
    const windowed: HubDataset = {
      ...durable,
      actors: [{ ...seat!, workspaceId: "ws_other", projectId: undefined }]
    };
    durable.actors = durable.actors.filter((actor) => actor.id !== seat!.id);

    const { reader, calls } = identityReader(durable);
    await expect(
      resolveRequestedActorFilter(reader, windowed, { workspaceId: WS, projectId: PROJECT }, { ownerId: OWNER }, seat!.id)
    ).rejects.toThrow(/^That agent identity is not in this workspace scope\.$/);
    expect(calls).toEqual([{ workspaceId: WS, actorId: seat!.id }]);
  });

  it("does not let the targeted read reach across workspaces", async () => {
    const durable = createDemoDataset();
    const seat = durable.actors.find((actor) => actor.workspaceId === WS);
    expect(seat).toBeDefined();
    const windowed = windowedWithout(durable, seat!.id);

    const { reader } = identityReader(durable);
    await expect(
      resolveRequestedActorFilter(reader, windowed, { workspaceId: "ws_other" }, { ownerId: OWNER }, seat!.id)
    ).rejects.toThrow(/^That agent identity is not in this workspace scope\.$/);
  });

  it.each([
    { label: "undefined", requested: undefined },
    { label: "an empty string", requested: "" }
  ])("treats $label as no filter at all", async ({ requested }) => {
    const dataset = createDemoDataset();
    const { reader } = identityReader(dataset);
    expect(
      await resolveRequestedActorFilter(reader, dataset, { workspaceId: WS, projectId: PROJECT }, { ownerId: OWNER }, requested)
    ).toBeUndefined();
  });

  it.each([
    { label: "an identity bound to a different project", scope: { workspaceId: WS, projectId: "proj_avenoxos" }, requested: "agent_codex" },
    { label: "an identity in a different workspace", scope: { workspaceId: "ws_other" }, requested: "agent_codex" },
    { label: "an identity that does not exist", scope: { workspaceId: WS, projectId: PROJECT }, requested: "agent_not_in_this_workspace" }
  ])("rejects $label with the wall's 403", async ({ scope, requested }) => {
    const dataset = createDemoDataset();
    const { reader } = identityReader(dataset);
    await expect(
      resolveRequestedActorFilter(reader, dataset, scope, { ownerId: OWNER }, requested)
    ).rejects.toThrow(/^That agent identity is not in this workspace scope\.$/);
  });

  it("raises the wall's own error class and status, not a bare Error", async () => {
    const dataset = createDemoDataset();
    const { reader } = identityReader(dataset);
    let thrown: unknown;
    try {
      await resolveRequestedActorFilter(reader, dataset, { workspaceId: WS, projectId: PROJECT }, { ownerId: OWNER }, "agent_ghost");
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(WebAuthError);
    expect(thrown).toMatchObject({ name: "WebAuthError", status: 403 });
  });

  it("rejects an out-of-scope request even when the viewer has no resolved owner id", async () => {
    const dataset = createDemoDataset();
    const { reader } = identityReader(dataset);
    await expect(
      resolveRequestedActorFilter(reader, dataset, { workspaceId: WS, projectId: PROJECT }, {}, "agent_ghost")
    ).rejects.toThrow(/^That agent identity is not in this workspace scope\.$/);
  });
});

// The cursor is a nonnegative integer or it is absent, the rule the war room snapshot route and the
// stdio tool already hold. This route used to run the raw query value through Number() and drop
// whatever was not finite, so a malformed cursor read as "no cursor" and returned the whole
// timeline, and a negative, fractional, exponent or hex one reached the timeline builder.
describe("GET /api/runs/timeline sinceSequence", () => {
  const original: Record<string, string | undefined> = {};
  const refusal = { error: "sinceSequence must be a nonnegative integer." };
  const url = (query: string) => `http://localhost/api/runs/timeline?projectId=proj_serai${query}`;

  beforeEach(() => {
    for (const key of ENV_KEYS) {
      original[key] = process.env[key];
      delete process.env[key];
    }
    resetDbClientForTesting();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    for (const key of ENV_KEYS) {
      if (original[key] === undefined) delete process.env[key];
      else process.env[key] = original[key];
    }
    resetDbClientForTesting();
  });

  function recordedDao() {
    return vi
      .spyOn(runEventsDao, "runTimelineRecord")
      .mockResolvedValue({ source: "demo", timeline: { events: [] } } as unknown as Awaited<ReturnType<typeof runTimelineRecord>>);
  }

  it.each([
    ["abc"],
    ["-1"],
    ["1.5"],
    ["1e3"],
    ["0x10"],
    [""],
    ["9007199254740993"],
    ["-0"],
    ["+1"],
    [" 42"],
    ["42 "],
    ["NaN"],
    ["Infinity"],
    ["1_000"],
    ["٤٢"]
  ])("answers a malformed sinceSequence (case %#) with 400 before the DAO runs", async (raw) => {
    const record = recordedDao();

    const response = await getRunTimeline(new Request(url(`&sinceSequence=${encodeURIComponent(raw)}`)) as NextRequest);

    expect({ status: response.status, body: await response.json() }).toEqual({ status: 400, body: refusal });
    expect(record).not.toHaveBeenCalled();
  });

  it("refuses a repeated sinceSequence whose first value is malformed", async () => {
    const record = recordedDao();

    const response = await getRunTimeline(new Request(url("&sinceSequence=abc&sinceSequence=3")) as NextRequest);

    expect(response.status).toBe(400);
    expect(record).not.toHaveBeenCalled();
  });

  it("answers the refusal with fixed text that does not repeat the value", async () => {
    recordedDao();

    const response = await getRunTimeline(new Request(url(`&sinceSequence=${encodeURIComponent("<script>probe</script>")}`)) as NextRequest);

    expect(await response.text()).toBe(JSON.stringify(refusal));
  });

  it.each([
    ["0", 0],
    ["42", 42],
    ["007", 7],
    ["9007199254740991", Number.MAX_SAFE_INTEGER]
  ])("passes sinceSequence=%j to the DAO as the number %d", async (raw, expected) => {
    const record = recordedDao();

    const response = await getRunTimeline(new Request(url(`&sinceSequence=${raw}`)) as NextRequest);

    expect(response.status).toBe(200);
    expect(record).toHaveBeenCalledTimes(1);
    expect(record.mock.calls[0]![0].sinceSequence).toBe(expected);
  });

  it("passes an absent sinceSequence to the DAO as undefined", async () => {
    const record = recordedDao();

    const response = await getRunTimeline(new Request(url("")) as NextRequest);

    expect(response.status).toBe(200);
    expect(record.mock.calls[0]![0]).toHaveProperty("sinceSequence", undefined);
  });

  it("filters a real run's events by the cursor through the route and refuses a malformed one", async () => {
    const dir = mkdtempSync(join(tmpdir(), "serai-web-runs-cursor-"));
    process.env.SERAI_STORE_PATH = join(dir, "store.jsonl");
    resetDbClientForTesting();
    try {
      const store = createRuntimeStore(createDemoDataset());
      const started = store.startRun({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        surface: "codex",
        sessionId: "session_skeleton",
        title: "Cursor lane"
      });
      store.recordRunEvent({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        runId: started.run.id,
        eventType: "ContextCompiled",
        safePayload: { contextSnapshotId: "snap_cursor" }
      });
      await (store as { flush?: () => Promise<void> }).flush?.();
      const sequences = async (query: string) => {
        const response = await getRunTimeline(new Request(url(`&runId=${started.run.id}${query}`)) as NextRequest);
        expect(response.status).toBe(200);
        const body = (await response.json()) as { timeline: { items: Array<{ sequence: number }> } };
        return body.timeline.items.map((item) => item.sequence);
      };

      expect(await sequences("&sinceSequence=0")).toEqual([1, 2]);
      expect(await sequences("&sinceSequence=1")).toEqual([2]);
      expect(await sequences("&sinceSequence=2")).toEqual([]);

      for (const raw of ["abc", "-1", "1.5"]) {
        const refused = await getRunTimeline(new Request(url(`&runId=${started.run.id}&sinceSequence=${raw}`)) as NextRequest);
        expect({ status: refused.status, body: await refused.json() }).toEqual({ status: 400, body: refusal });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
