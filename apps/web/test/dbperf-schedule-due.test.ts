import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createClient } from "@supabase/supabase-js";
import {
  createDemoDataset,
  createEmptyDataset,
  getRuntimeSupabaseClient,
  JsonlHubStore,
  isoInstantToEpochNanos,
  SqliteHubStore,
  SupabaseHubStore,
  runWorkflowScheduleNowViaStore,
  type WorkflowSchedule
} from "@serai/core";
import {
  describeScheduleDueFailure,
  readDueScheduleHeaders,
  resetScheduleDueFallbackWarningsForTests,
  SCHEDULE_DUE_FALLBACK_WARN_INTERVAL_MS,
  SCHEDULE_DUE_PAGE_SIZE,
  ScheduleDueQueryError,
  usesScheduleDueHeaders,
  warnScheduleDueFallback
} from "../lib/schedule-due";
import { runScheduleTickOnce } from "../lib/schedule-tick";
import { getRuntimeStore } from "../lib/runtime-store";

const NOW = "2026-09-28T12:00:00.000Z";
const WS = "10000000-0000-4000-8000-000000000001";
const PROJECT = "10000000-0000-4000-8000-000000000002";
const OTHER = "10000000-0000-4000-8000-000000000003";
const id = (n: number) => `20000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
type Row = { id: string; workspace_id: string; project_id: string | null; next_run_at: string; status: string };
const row = (n: number, overrides: Partial<Row> = {}): Row => ({
  id: id(n), workspace_id: WS, project_id: PROJECT, next_run_at: NOW, status: "active", ...overrides
});

const HEADER_SELECT = "id,workspace_id,project_id,next_run_at";
const FIXTURE_URL = "https://schedule-fixture.invalid";
const FIXTURE_SERVICE_ROLE_KEY = "sb-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxx";
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

type TransportOptions = {
  cap?: number;
  /** 1-based request numbers answered with `failWith` (default: a 400 "fixture query failure"). */
  failAt?: number | number[];
  failWith?: { status: number; body: unknown };
  /** Answer for every request that is not a header read (hydration, scope lookups, writes). */
  otherwise?: (url: URL) => Response;
};

// A hermetic PostgREST transport: records every request and answers header reads from `rows`.
// It is handed to a REAL supabase-js client (injected, or the runtime's own shared client via a
// stubbed global fetch); no core functions or production database calls are mocked.
function transport(rows: Row[], options: TransportOptions = {}) {
  const requests: URL[] = [];
  const headers: Headers[] = [];
  const failures = new Set(Array.isArray(options.failAt) ? options.failAt : options.failAt ? [options.failAt] : []);
  const fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    requests.push(url);
    headers.push(new Headers(init?.headers));
    if (failures.has(requests.length)) {
      return json(options.failWith?.body ?? { message: "fixture query failure" }, options.failWith?.status ?? 400);
    }
    if (url.pathname !== "/rest/v1/workflow_schedules" || url.searchParams.get("select") !== HEADER_SELECT) {
      return options.otherwise?.(url) ?? json([]);
    }
    const params = url.searchParams;
    const disjunctions = params.getAll("or");
    const projectFilter = disjunctions.find((value) => value.includes("project_id.eq."));
    const project = projectFilter?.match(/project_id\.eq\.([^,)]+)/)?.[1];
    const cursor = disjunctions.find((value) => value.includes("id.gt."));
    const cursorId = cursor?.match(/id\.gt\.([^,)]+)/)?.[1];
    const cursorTime = cursor?.match(/next_run_at\.gt\.([^,)]+)/)?.[1];
    const selected = rows.filter((item) =>
      `eq.${item.workspace_id}` === params.get("workspace_id") &&
      `eq.${item.status}` === params.get("status") &&
      Date.parse(item.next_run_at) <= Date.parse(params.get("next_run_at")!.slice(4)) &&
      (item.project_id === null || item.project_id === project) &&
      (!cursorId || item.next_run_at > cursorTime! || (item.next_run_at === cursorTime && item.id > cursorId))
    ).sort((a, b) => a.next_run_at.localeCompare(b.next_run_at) || a.id.localeCompare(b.id))
      .slice(0, Math.min(Number(params.get("limit")), options.cap ?? Infinity))
      .map(({ status: _status, ...header }) => header);
    return json(selected);
  };
  const isHeaderRead = (url: URL) =>
    url.pathname === "/rest/v1/workflow_schedules" && url.searchParams.get("select") === HEADER_SELECT;
  return { fetch, requests, headers, isHeaderRead };
}

function recorder(rows: Row[], options: TransportOptions = {}) {
  const wire = transport(rows, options);
  const client = createClient(FIXTURE_URL, "FAKE_TEST_KEY", {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: wire.fetch }
  });
  return { client, requests: wire.requests };
}

// core/store/runtime.ts keeps ONE service-role client per process in this global slot and creates
// it lazily. Clearing it lets the next getRuntimeSupabaseClient() capture the test's stubbed
// global fetch — the real default client, over a fake transport.
const SHARED_SUPABASE_CLIENT = Symbol.for("serai.runtime.supabase-client");
function clearSharedSupabaseClient(): void {
  Reflect.deleteProperty(globalThis, SHARED_SUPABASE_CLIENT);
}

beforeEach(() => {
  vi.useFakeTimers(); vi.setSystemTime(NOW); vi.stubEnv("SERAI_FORCE_DEMO", "1");
  resetScheduleDueFallbackWarningsForTests();
});
afterEach(() => {
  vi.useRealTimers(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks();
  resetScheduleDueFallbackWarningsForTests();
});

function fixture() {
  let dataset = createDemoDataset();
  const originalWorkspace = dataset.workspaces[0]!.id;
  const originalProject = dataset.projects.find((p) => p.workspaceId === originalWorkspace)!.id;
  dataset = JSON.parse(JSON.stringify(dataset).replaceAll(JSON.stringify(originalWorkspace), JSON.stringify(WS)).replaceAll(JSON.stringify(originalProject), JSON.stringify(PROJECT))) as typeof dataset;
  const workspaceId = dataset.workspaces[0]!.id;
  const projectId = dataset.projects.find((p) => p.workspaceId === workspaceId)!.id;
  const actorId = dataset.actors.find((a) => a.workspaceId === workspaceId)!.id;
  const schedule: WorkflowSchedule = {
    id: id(1), workspaceId, projectId, actorId, scope: "project", surface: "cli",
    name: "due fixture", status: "active", targetKind: "gardener", nextRunAt: NOW,
    createdBy: actorId, createdAt: NOW, updatedAt: NOW, version: 1
  };
  dataset.workflowSchedules = [schedule];
  return { dataset, schedule, target: { workspaceId, projectId } };
}

describe("bounded schedule due discovery", () => {
  it("answers idle ticks with one header read and zero hydration or store construction", async () => {
    const { client, requests } = recorder([
      row(1, { status: "paused" }), row(2, { status: "archived" }),
      row(3, { next_run_at: "2026-09-29T00:00:00Z" })
    ]);
    let stores = 0;
    let hydrations = 0;
    const result = await runScheduleTickOnce({ targets: [{ workspaceId: WS, projectId: PROJECT }], now: NOW,
      dueClient: client,
      storeForTarget: async () => { stores++; return getRuntimeStore(createDemoDataset()); },
      hydrateForRun: async () => { hydrations++; }
    });
    expect(result.errors).toEqual([]);
    expect(stores).toBe(0);
    expect(hydrations).toBe(0);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.pathname).toBe("/rest/v1/workflow_schedules");
    expect(requests[0]!.searchParams.get("select")!.split(",")).toEqual(["id", "workspace_id", "project_id", "next_run_at"]);
    expect(Number(requests[0]!.searchParams.get("limit"))).toBeGreaterThan(0);
  });

  it("returns every due header over short server pages, with a stable tie breaker and no offsets", async () => {
    const rows = Array.from({ length: SCHEDULE_DUE_PAGE_SIZE * 2 + 3 }, (_, n) => row(n));
    const { client, requests } = recorder(rows, { cap: 37 });
    const headers = await readDueScheduleHeaders({ workspaceId: WS, projectId: PROJECT }, NOW, client);
    expect(headers.map((h) => h.id)).toEqual(rows.map((h) => h.id));
    expect(requests.length).toBeGreaterThan(2);
    for (const request of requests) {
      expect(request.searchParams.has("offset")).toBe(false);
      expect(Number(request.searchParams.get("limit"))).toBeLessThanOrEqual(SCHEDULE_DUE_PAGE_SIZE);
      expect(request.searchParams.get("order")).toBe("next_run_at.asc,id.asc");
    }
  });

  it("matches project plus global visibility without crossing workspace or sibling project", async () => {
    const { client } = recorder([row(1), row(2, { project_id: null }), row(3, { project_id: OTHER }), row(4, { workspace_id: OTHER })]);
    expect((await readDueScheduleHeaders({ workspaceId: WS, projectId: PROJECT }, NOW, client)).map((h) => h.id)).toEqual([id(1), id(2)]);
    expect((await readDueScheduleHeaders({ workspaceId: WS }, NOW, client)).map((h) => h.id)).toEqual([id(2)]);
  });

  it("rejects unresolved aliases rather than silently returning an empty target", async () => {
    const { client, requests } = recorder([]);
    await expect(readDueScheduleHeaders({ workspaceId: "workspace-slug" }, NOW, client)).rejects.toThrow(/durable scope IDs/);
    expect(requests).toHaveLength(0);
  });

  it("does not return partial candidates after a later page fails", async () => {
    const { client } = recorder([row(1), row(2)], { cap: 1, failAt: 2 });
    await expect(readDueScheduleHeaders({ workspaceId: WS, projectId: PROJECT }, NOW, client)).rejects.toThrow(/Schedule due query failed/);
  });

  it("falls back once to the existing preparation and execution path after query failure", async () => {
    const { dataset, schedule, target } = fixture();
    const store = getRuntimeStore(dataset);
    const { client } = recorder([], { failAt: 1 });
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    let preparations = 0;
    const result = await runScheduleTickOnce({ targets: [target], now: NOW, dueClient: client,
      storeForTarget: async () => store, hydrateForRun: async () => { preparations++; }
    });
    expect(preparations).toBe(1);
    expect([...result.ranScheduleIds, ...result.skippedScheduleIds]).toContain(schedule.id);
    expect(warning).toHaveBeenCalledTimes(1);
    expect(warning.mock.calls[0]![0]).toMatch(/falling back to hydration/);
    expect(result.errors).toEqual([]);
  });

  it("runs only discovered candidates and rechecks paused state after preparation", async () => {
    const { dataset, schedule, target } = fixture();
    const store = getRuntimeStore(dataset);
    const { client } = recorder([row(1, { workspace_id: target.workspaceId, project_id: target.projectId })]);
    const result = await runScheduleTickOnce({ targets: [target], now: NOW, dueClient: client,
      storeForTarget: async () => store,
      hydrateForRun: async () => {
        store.appendWorkflowSchedule({ ...schedule, status: "paused" });
        store.appendWorkflowSchedule({ ...schedule, id: id(2) });
      }
    });
    expect(result.ranScheduleIds).toEqual([]);
    expect(result.skippedScheduleIds).toEqual([]);
    expect(result.errors).toEqual([]);
  });

  it("executes every candidate across pages and prepares the due target only once", async () => {
    const { dataset, schedule, target } = fixture();
    dataset.workflowSchedules = Array.from({ length: SCHEDULE_DUE_PAGE_SIZE + 3 }, (_, n) => ({ ...schedule, id: id(n) }));
    const store = getRuntimeStore(dataset);
    const { client } = recorder(dataset.workflowSchedules.map((item) => row(Number(item.id.slice(-12)))));
    let preparations = 0;
    const result = await runScheduleTickOnce({ targets: [target], now: NOW, dueClient: client,
      storeForTarget: async () => store, hydrateForRun: async () => { preparations++; }
    });
    expect(preparations).toBe(1);
    expect(result.errors).toEqual([]);
    expect([...result.ranScheduleIds, ...result.skippedScheduleIds].sort())
      .toEqual(dataset.workflowSchedules.map((item) => item.id).sort());
  });

  it.each([
    { project: false, trusted: false, owned: true },
    { project: false, trusted: true, owned: false },
    { project: true, trusted: true, owned: true },
    { project: false, trusted: true, owned: true }
  ])("preserves the global maintenance principal boundary: %j", async ({ project, trusted, owned }) => {
    const { dataset, schedule, target } = fixture();
    const janitor = { ...schedule, targetKind: "janitor" as const,
      projectId: project ? target.projectId : undefined, scope: project ? "project" as const : "global" as const };
    dataset.workflowSchedules = [janitor];
    const store = getRuntimeStore(dataset);
    const { client } = recorder([row(1, { project_id: janitor.projectId ?? null })]);
    const result = await runScheduleTickOnce({ targets: [target], now: NOW, dueClient: client,
      storeForTarget: async () => store,
      trustedSystemMaintenanceActorId: trusted ? (owned ? schedule.actorId : "untrusted-fixture-actor") : undefined
    });
    expect(result.errors).toEqual([]);
    expect(store.snapshot().workflowSchedules.find((item) => item.id === schedule.id)?.metadata?.lastJanitorAuthority)
      .toBe(!project && trusted && owned ? "system-maintenance" : "tenant-lifecycle");
  });

  it("keeps the Supabase CAS as the arbiter when two stores discover the same due header", async () => {
    const { dataset, schedule, target } = fixture();
    // Missing operation target takes the existing cheap skipped-materialization path after
    // claiming. This isolates the claim boundary without replacing any core behavior.
    const candidate = { ...schedule, actorId: OTHER, targetKind: "operation" as const };
    dataset.workflowSchedules = [candidate];
    const claims: Record<string, unknown>[] = [];
    let durableVersion = candidate.version!;
    const client = createClient("https://schedule-fixture.invalid", "FAKE_TEST_KEY", {
      auth: { persistSession: false, autoRefreshToken: false },
      global: { fetch: async (request, init) => {
        const url = new URL(String(request));
        let data: unknown = null;
        if (url.pathname.endsWith("/workspaces")) data = { id: WS, owner_id: OTHER, slug: "fixture" };
        else if (url.pathname.endsWith("/projects")) data = { id: PROJECT, owner_id: OTHER, slug: "fixture" };
        else if (url.pathname.endsWith("/rpc/claim_workflow_schedule_once")) {
          const input = JSON.parse(String(init?.body)) as Record<string, unknown>;
          claims.push(input);
          if (input.p_expected_version === durableVersion) {
            durableVersion++;
            data = { id: candidate.id, workspace_id: WS, project_id: PROJECT, scope: "project",
              actor_id: OTHER, surface: "cli", name: candidate.name, status: "active", target_kind: "operation",
              next_run_at: NOW, created_at: NOW, updated_at: NOW, created_by: OTHER, version: durableVersion,
              claim_token: input.p_claim_token, claim_due_at: input.p_claim_due_at,
              claimed_by_actor_id: OTHER, claim_lease_expires_at: input.p_lease_expires_at, metadata: {} };
          }
        }
        return new Response(JSON.stringify(data), { status: 200, headers: { "content-type": "application/json" } });
      } }
    });
    const stores = [0, 1].map(() => new SupabaseHubStore(dataset, {
      client, url: "https://schedule-fixture.invalid", serviceRoleKey: "FAKE_TEST_KEY", clone: true
    }));
    const outcomes = await Promise.all(stores.map((store) => runWorkflowScheduleNowViaStore(store, {
      ...target, actorId: OTHER, surface: "cli", scheduleId: candidate.id, dueAt: NOW, now: NOW
    })));
    expect(claims).toHaveLength(2);
    expect(claims.every((claim) => claim.p_expected_version === candidate.version &&
      claim.p_workspace_id === WS && claim.p_project_id === PROJECT && claim.p_claim_due_at === NOW)).toBe(true);
    expect(new Set(claims.map((claim) => claim.p_claim_token)).size).toBe(2);
    expect(outcomes.filter((outcome) => outcome.existing)).toHaveLength(1);
    expect(outcomes.filter((outcome) => outcome.schedule.version! > candidate.version!)).toHaveLength(1);
    await Promise.all(stores.map((store) => store.flush()));
  });

});

// ---------------------------------------------------------------------------------------------
// Discovery follows the backend core SELECTED, never env presence (review blocker, #155). The
// production branch below runs with NO store seam: the tick builds the real runtime store, and the
// Supabase leg talks to the runtime's own shared client over a stubbed global fetch.
// ---------------------------------------------------------------------------------------------

const EARLIER = "2026-09-28T11:00:00.000Z";

function withSupabaseEnv(): void {
  vi.stubEnv("SERAI_FORCE_DEMO", "");
  vi.stubEnv("SUPABASE_URL", FIXTURE_URL);
  vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", FIXTURE_SERVICE_ROLE_KEY);
}

function durableSchedule(overrides: Partial<WorkflowSchedule> = {}): WorkflowSchedule {
  return {
    id: id(1), workspaceId: WS, projectId: PROJECT, actorId: OTHER, scope: "project", surface: "cli",
    name: "durable due fixture", status: "active", targetKind: "gardener", nextRunAt: EARLIER,
    createdBy: OTHER, createdAt: EARLIER, updatedAt: EARLIER, version: 1, ...overrides
  };
}

function closeStore(store: unknown): void {
  (store as { close?: () => void }).close?.();
}

describe("usesScheduleDueHeaders: derived from the runtime store core selects", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "serai-schedule-due-gate-"));
    vi.stubEnv("SERAI_STORE_MODE", "");
    vi.stubEnv("SERAI_STORE_PATH", "");
    vi.stubEnv("SERAI_FORCE_DEMO", "");
  });
  afterEach(() => { clearSharedSupabaseClient(); rmSync(dir, { recursive: true, force: true }); });

  it.each([
    { name: "Supabase service-role env", supabase: true, env: {}, backend: "supabase", headers: true },
    { name: "SQLite store mode plus Supabase env", supabase: true,
      env: { SERAI_STORE_MODE: "sqlite", SERAI_STORE_PATH: "store.sqlite", SERAI_SQLITE_CREATE_IF_MISSING: "1" },
      backend: "sqlite", headers: false },
    { name: "a JSONL store path plus Supabase env (Supabase outranks JSONL)", supabase: true,
      env: { SERAI_STORE_PATH: "store.jsonl" }, backend: "supabase", headers: true },
    { name: "a JSONL store path alone", supabase: false, env: { SERAI_STORE_PATH: "store.jsonl" }, backend: "jsonl", headers: false },
    { name: "no durable env", supabase: false, env: {}, backend: "in-memory", headers: false },
    { name: "Supabase env under an explicit demo override", supabase: true, env: { SERAI_FORCE_DEMO: "1" },
      backend: "in-memory", headers: false },
    { name: "Supabase env in demo runtime mode", supabase: true, env: { SERAI_RUNTIME_MODE: "demo" },
      backend: "in-memory", headers: false }
  ])("$name -> $backend", ({ supabase, env, backend, headers }) => {
    if (supabase) withSupabaseEnv();
    for (const [key, value] of Object.entries(env)) {
      vi.stubEnv(key, key === "SERAI_STORE_PATH" ? join(dir, value) : value);
    }
    const store = getRuntimeStore();
    try {
      expect(store.capabilities.backendKind).toBe(backend);
      expect(usesScheduleDueHeaders(store)).toBe(headers);
    } finally {
      closeStore(store);
    }
  });
});

describe("runScheduleTickOnce production branch (no store seam)", () => {
  let dir: string;
  beforeEach(() => {
    // Real timers for the transient-retry backoff and the store's own timeouts; Date stays pinned.
    vi.useRealTimers();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    clearSharedSupabaseClient();
    dir = mkdtempSync(join(tmpdir(), "serai-schedule-due-tick-"));
    vi.stubEnv("SERAI_STORE_MODE", "");
    vi.stubEnv("SERAI_STORE_PATH", "");
    vi.stubEnv("SERAI_FORCE_DEMO", "");
  });
  afterEach(() => { clearSharedSupabaseClient(); rmSync(dir, { recursive: true, force: true }); });

  it("SQLite store mode with Supabase env present sends no Supabase traffic and still runs the due SQLite schedule", async () => {
    withSupabaseEnv();
    const path = join(dir, "store.sqlite");
    vi.stubEnv("SERAI_STORE_MODE", "sqlite");
    vi.stubEnv("SERAI_STORE_PATH", path);
    vi.stubEnv("SERAI_SQLITE_CREATE_IF_MISSING", "1");
    // An EMPTY Supabase answer: exactly the reply that used to make the tick skip this schedule.
    const wire = transport([]);
    vi.stubGlobal("fetch", wire.fetch);
    const schedule = durableSchedule();
    const seeded = new SqliteHubStore(createEmptyDataset(), path, { createIfMissing: true });
    seeded.appendWorkflowSchedule(schedule);
    closeStore(seeded);
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});

    const result = await runScheduleTickOnce({ targets: [{ workspaceId: WS, projectId: PROJECT }], now: NOW });

    expect(wire.requests).toEqual([]);
    expect(warning).not.toHaveBeenCalled();
    expect(result.errors).toEqual([]);
    expect([...result.ranScheduleIds, ...result.skippedScheduleIds]).toContain(schedule.id);
    const reopened = new SqliteHubStore(createEmptyDataset(), path);
    try {
      const after = reopened.snapshot().workflowSchedules.find((item) => item.id === schedule.id);
      expect(after?.version ?? 0).toBeGreaterThan(schedule.version!);
    } finally {
      closeStore(reopened);
    }
  });

  it.each(["jsonl", "in-memory"] as const)("the %s backend keeps the original discovery: no header query, no fallback", async (backend) => {
    const wire = transport([]);
    vi.stubGlobal("fetch", wire.fetch);
    const demo = createDemoDataset();
    const workspaceId = demo.workspaces[0]!.id;
    const projectId = demo.projects.find((project) => project.workspaceId === workspaceId)!.id;
    const actorId = demo.actors.find((actor) => actor.workspaceId === workspaceId)!.id;
    const schedule = durableSchedule({ workspaceId, projectId, actorId, createdBy: actorId });
    if (backend === "jsonl") {
      const path = join(dir, "store.jsonl");
      vi.stubEnv("SERAI_STORE_PATH", path);
      // The web seed for a Supabase-less runtime is the demo dataset; the journal replays on top.
      new JsonlHubStore(createDemoDataset(), path).appendWorkflowSchedule(schedule);
    }
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    let deepened = 0;

    const result = await runScheduleTickOnce({ targets: [{ workspaceId, projectId }], now: NOW,
      hydrateForRun: async () => { deepened++; } });

    expect(wire.requests).toEqual([]);
    expect(warning).not.toHaveBeenCalled();
    expect(result.errors).toEqual([]);
    const fired = [...result.ranScheduleIds, ...result.skippedScheduleIds];
    if (backend === "jsonl") {
      expect(fired).toContain(schedule.id);
      expect(deepened).toBe(1);
    } else {
      // A fresh in-memory store holds only the demo seed: nothing of ours is due there.
      expect(fired).not.toContain(schedule.id);
    }
  });

  it("the Supabase backend answers an idle tick with exactly one header read through the shared service-role client", async () => {
    withSupabaseEnv();
    const wire = transport([row(3, { next_run_at: "2026-09-29T00:00:00Z" }), row(4, { status: "paused" })]);
    vi.stubGlobal("fetch", wire.fetch);
    let deepened = 0;

    const result = await runScheduleTickOnce({ targets: [{ workspaceId: WS, projectId: PROJECT }], now: NOW,
      hydrateForRun: async () => { deepened++; } });

    expect(result).toEqual({ ranScheduleIds: [], skippedScheduleIds: [], errors: [], overlapped: false });
    expect(deepened).toBe(0);
    expect(wire.requests).toHaveLength(1);
    expect(wire.isHeaderRead(wire.requests[0]!)).toBe(true);
    // The default runtime client, configured from the service-role env.
    expect(wire.headers[0]!.get("apikey")).toBe(FIXTURE_SERVICE_ROLE_KEY);
  });

  it("the Supabase backend deepens the unhydrated runtime store once for a due candidate, with no phase-1 read first", async () => {
    withSupabaseEnv();
    const wire = transport([row(1)]);
    vi.stubGlobal("fetch", wire.fetch);
    const deepened: { onlyHeaderReadsBefore: boolean; backend: string }[] = [];

    const result = await runScheduleTickOnce({ targets: [{ workspaceId: WS, projectId: PROJECT }], now: NOW,
      hydrateForRun: async (store) => {
        deepened.push({
          onlyHeaderReadsBefore: wire.requests.length > 0 && wire.requests.every(wire.isHeaderRead),
          backend: store.capabilities.backendKind
        });
      } });

    // Header pages only (the keyset loop confirms the short page is the last one), then phase 2.
    expect(deepened).toEqual([{ onlyHeaderReadsBefore: true, backend: "supabase" }]);
    // Headers never confer authority: a candidate absent from the hydrated rows runs nothing.
    expect(result.ranScheduleIds).toEqual([]);
    expect(result.skippedScheduleIds).toEqual([]);
    expect(result.errors).toEqual([]);
  });

  it("reuses the process-shared runtime client across ticks instead of building one per tick", async () => {
    withSupabaseEnv();
    const first = transport([]);
    vi.stubGlobal("fetch", first.fetch);
    const shared = getRuntimeSupabaseClient();
    // A client built after this point would capture this transport instead.
    const later = transport([]);
    vi.stubGlobal("fetch", later.fetch);
    const target = { workspaceId: WS, projectId: PROJECT };

    await runScheduleTickOnce({ targets: [target], now: NOW });
    await runScheduleTickOnce({ targets: [target], now: NOW });

    expect(first.requests.filter(first.isHeaderRead)).toHaveLength(2);
    expect(later.requests).toEqual([]);
    expect(getRuntimeSupabaseClient()).toBe(shared);
  });

  it("retries one transient header-read failure before paying any fallback hydration", async () => {
    withSupabaseEnv();
    // A pool-acquisition timeout: the failure PostgREST logged first in the 09-26 outage. supabase-js
    // retries only 503/520 and network errors on its own, so this blip is the store policy's to absorb.
    const wire = transport([], {
      failAt: 1,
      failWith: { status: 504, body: { code: "PGRST003", message: "Timed out acquiring connection from connection pool." } }
    });
    vi.stubGlobal("fetch", wire.fetch);
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});

    const result = await runScheduleTickOnce({ targets: [{ workspaceId: WS, projectId: PROJECT }], now: NOW });

    expect(result.errors).toEqual([]);
    expect(wire.requests).toHaveLength(2);
    expect(wire.requests.every(wire.isHeaderRead)).toBe(true);
    expect(warning).not.toHaveBeenCalled();
  });

  it("falls back to phase-1 hydration of the same runtime store after a permanent header failure", async () => {
    withSupabaseEnv();
    const wire = transport([], {
      failAt: 1,
      failWith: { status: 400, body: { code: "42703", message: "column workflow_schedules.fixture_detail does not exist" } }
    });
    vi.stubGlobal("fetch", wire.fetch);
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    let deepened = 0;

    await runScheduleTickOnce({ targets: [{ workspaceId: WS, projectId: PROJECT }], now: NOW,
      hydrateForRun: async () => { deepened++; } });

    expect(wire.isHeaderRead(wire.requests[0]!)).toBe(true);
    // Phase 1 went to the store's own hydration: later requests exist and none is a header read.
    expect(wire.requests.length).toBeGreaterThan(1);
    expect(wire.requests.slice(1).some(wire.isHeaderRead)).toBe(false);
    expect(deepened).toBe(0);
    expect(warning).toHaveBeenCalledTimes(1);
    const line = String(warning.mock.calls[0]![0]);
    expect(line).toMatch(/reason=query-failed status=400 code=42703 transient=false/);
    expect(line).toMatch(/falling back to hydration/);
    expect(line).not.toMatch(/fixture_detail/);
  });
});

describe("schedule due fallback warning", () => {
  it("logs a sanitized reason class once per target per window and counts suppressed repeats", () => {
    const lines: string[] = [];
    const warn = (message: string) => { lines.push(message); };
    const error = new ScheduleDueQueryError("query-failed", "Schedule due query failed.", {
      status: 503, code: "57P01", cause: { message: "terminating connection for https://leak.invalid/?apikey=sb-FAKE_TEST" }
    });
    const target = { workspaceId: WS, projectId: PROJECT };
    const t0 = Date.parse(NOW);

    expect(warnScheduleDueFallback(target, error, { nowMs: t0, warn })).toBe(true);
    expect(warnScheduleDueFallback(target, error, { nowMs: t0 + 60_000, warn })).toBe(false);
    expect(warnScheduleDueFallback({ workspaceId: WS }, error, { nowMs: t0 + 60_000, warn })).toBe(true);
    expect(warnScheduleDueFallback(target, error, { nowMs: t0 + SCHEDULE_DUE_FALLBACK_WARN_INTERVAL_MS - 1, warn })).toBe(false);
    expect(warnScheduleDueFallback(target, error, { nowMs: t0 + SCHEDULE_DUE_FALLBACK_WARN_INTERVAL_MS, warn })).toBe(true);
    // A clock that moved backwards re-arms instead of muting the target indefinitely.
    expect(warnScheduleDueFallback(target, error, { nowMs: t0, warn })).toBe(true);

    expect(lines).toHaveLength(4);
    expect(lines[0]).toBe(
      `[serai] schedule due query failed for target ${WS}:${PROJECT} (reason=query-failed status=503 code=57P01 transient=true); falling back to hydration`
    );
    expect(lines[1]).toContain(`for target ${WS} (`);
    expect(lines[2]).toMatch(/\(2 repeat\(s\) suppressed\)$/);
    for (const line of lines) expect(line).not.toMatch(/leak\.invalid|apikey|terminating/);
  });

  it.each([
    { name: "alias scope", error: new ScheduleDueQueryError("alias-scope", "Schedule due query requires durable scope IDs."),
      expected: "reason=alias-scope transient=false" },
    { name: "code and status that are not code-shaped are dropped",
      error: new ScheduleDueQueryError("query-failed", "Schedule due query failed.", { status: 0, code: "x'; select 1" }),
      expected: "reason=query-failed transient=false" },
    { name: "an unexpected Error prints only its name", error: new TypeError("fetch failed for https://leak.invalid"),
      expected: "reason=unexpected error=TypeError transient=true" },
    { name: "a non-Error throw prints only its type", error: "boom https://leak.invalid",
      expected: "reason=unexpected error=string transient=false" }
  ])("describeScheduleDueFailure: $name", ({ error, expected }) => {
    expect(describeScheduleDueFailure(error)).toBe(expected);
  });

  it("warns once across consecutive failing ticks for the same target inside the window", async () => {
    const { dataset, target } = fixture();
    const store = getRuntimeStore(dataset);
    const { client } = recorder([], { failAt: [1, 2, 3] });
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    const tick = () => runScheduleTickOnce({ targets: [target], dueClient: client,
      storeForTarget: async () => store, hydrateForRun: async () => {} });

    await tick();
    vi.setSystemTime(Date.parse(NOW) + 60_000);
    await tick();
    vi.setSystemTime(Date.parse(NOW) + SCHEDULE_DUE_FALLBACK_WARN_INTERVAL_MS + 60_000);
    await tick();

    expect(warning).toHaveBeenCalledTimes(2);
    expect(String(warning.mock.calls[0]![0])).toMatch(/reason=query-failed status=400 transient=false/);
    expect(String(warning.mock.calls[1]![0])).toMatch(/\(1 repeat\(s\) suppressed\)$/);
  });
});

describe("due discovery scope on the snapshot path", () => {
  it("a workspace-only target fires its global-scope schedule and never a project-scoped one", async () => {
    const { dataset, schedule, target } = fixture();
    const globalSchedule: WorkflowSchedule = { ...schedule, id: id(2), scope: "global", projectId: undefined };
    dataset.workflowSchedules = [schedule, globalSchedule];
    const store = getRuntimeStore(dataset);

    const result = await runScheduleTickOnce({ targets: [{ workspaceId: target.workspaceId }], now: NOW,
      storeForTarget: async () => store, hydrateForRun: async () => {} });

    expect(result.errors).toEqual([]);
    const fired = [...result.ranScheduleIds, ...result.skippedScheduleIds];
    expect(fired).toContain(globalSchedule.id);
    expect(fired).not.toContain(schedule.id);
  });
});

describe("next-wave schedule due HTTP clock boundaries", () => {
  it.each(["invalid-now", "2026-02-30T12:00:00Z", "2026-09-28T12:00:00"])("refuses invalid query clock %s as a typed error before HTTP", async (now) => {
    const { client, requests } = recorder([]);
    let thrown: unknown;
    try {
      await readDueScheduleHeaders({ workspaceId: WS, projectId: PROJECT }, now, client);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ScheduleDueQueryError);
    expect(thrown).toMatchObject({ message: expect.stringMatching(/clock|valid.*(?:date|timestamp|instant)|ISO/i) });
    expect(requests).toEqual([]);
  });

  it.each(["2026-09-28T12:00:00.000500Z", "2026-09-28T14:00:00.000500+02:00"])("keeps the exact due cutoff instant %s across the real client HTTP boundary", async (now) => {
    const rows = [row(1, { next_run_at: "2026-09-28T12:00:00.000400Z" }), row(2, { next_run_at: "2026-09-28T12:00:00.000600Z" })];
    const requests: URL[] = [];
    const instant = (value: string): bigint => {
      const parsed = isoInstantToEpochNanos(value);
      if (parsed === null) throw new Error(`Invalid precision fixture instant ${value}`);
      return parsed;
    };
    const client = createClient(FIXTURE_URL, "FAKE_TEST_KEY", {
      auth: { persistSession: false, autoRefreshToken: false },
      global: { fetch: async (input) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        requests.push(url);
        if (url.origin !== FIXTURE_URL || url.pathname !== "/rest/v1/workflow_schedules") throw new Error("Unexpected precision fixture request");
        const cutoff = url.searchParams.get("next_run_at");
        if (!cutoff?.startsWith("lte.")) throw new Error("Missing precision fixture cutoff");
        const cursor = url.searchParams.getAll("or").find((part) => part.includes("id.gt."));
        const cursorId = cursor?.match(/id\.gt\.([^,)]+)/)?.[1];
        const cursorTime = cursor?.match(/next_run_at\.gt\.([^,)]+)/)?.[1];
        const selected = rows.filter((candidate) =>
          instant(candidate.next_run_at) <= instant(cutoff.slice(4)) &&
          (!cursorId || (cursorTime !== undefined && (instant(candidate.next_run_at) > instant(cursorTime) ||
            (instant(candidate.next_run_at) === instant(cursorTime) && candidate.id > cursorId))))
        ).map(({ status: _status, ...header }) => header);
        return json(selected);
      } }
    });
    const headers = await readDueScheduleHeaders({ workspaceId: WS, projectId: PROJECT }, now, client);
    expect(headers.map((header) => header.id)).toEqual([id(1)]);
    expect(requests).toHaveLength(2);
    for (const request of requests) expect(instant(request.searchParams.get("next_run_at")!.slice(4))).toBe(instant(now));
    expect(requests[1]?.searchParams.getAll("or").some((part) => part.includes(rows[0]!.next_run_at))).toBe(true);
  });
});
