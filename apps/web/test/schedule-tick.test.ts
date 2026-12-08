import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkflowSchedule } from "@serai/core";
import { createDemoDataset, hubStoreHydrationFacetNames } from "@serai/core";
import { getRuntimeStore } from "../lib/runtime-store";
import { DUE_CHECK_SECTIONS, refreshWorkspace, resolveScheduleTickConfig, runScheduleTickOnce, startScheduleTicker } from "../lib/schedule-tick";
import { register } from "../instrumentation";

// skills.continuous-learning.v1 D8 — the schedule ticker. Workflow schedules previously had no
// server-side driver at all (materialization only ran via manual CLI verbs), so the "scheduled"
// gardener pass never fired. These tests pin the ticker's contract: env-gated dormancy, due-only
// firing through the schedule's own scope, per-schedule error isolation, and the overlap guard.

const NOW = "2026-07-05T12:00:00.000Z";

const SUPABASE_ENV = {
  NEXT_PUBLIC_SUPABASE_URL: "https://example-project.supabase.co",
  SUPABASE_SERVICE_ROLE_KEY: "sb-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxx"
};

function scheduleFixture(workspaceId: string, projectId: string, actorId: string, overrides: Partial<WorkflowSchedule> = {}): WorkflowSchedule {
  return {
    id: overrides.id ?? "00000000-0000-4000-8000-00000000aa01",
    workspaceId,
    projectId,
    scope: "project",
    name: "test-gardener",
    actorId,
    surface: "cli",
    status: "active",
    targetKind: "gardener",
    nextRunAt: "2026-07-05T11:00:00.000Z",
    createdBy: actorId,
    createdAt: "2026-07-01T00:00:00.000Z",
    updatedAt: "2026-07-01T00:00:00.000Z",
    version: 1,
    ...overrides
  } as WorkflowSchedule;
}

function tickFixture() {
  const dataset = createDemoDataset();
  const workspace = dataset.workspaces[0];
  if (!workspace) throw new Error("demo dataset has no workspace");
  const project = dataset.projects.find((item) => item.workspaceId === workspace.id);
  const actor = dataset.actors.find((item) => item.workspaceId === workspace.id) ?? dataset.actors[0];
  if (!project || !actor) throw new Error("demo dataset missing project or actor fixture");
  return { dataset, workspaceId: workspace.id, projectId: project.id, actorId: actor.id };
}

describe("resolveScheduleTickConfig", () => {
  it("is dormant under test mode even when fully configured", () => {
    const config = resolveScheduleTickConfig({
      VITEST: "1",
      ...SUPABASE_ENV,
      SERAI_SCHEDULE_TICK_WORKSPACES: "ws-1"
    });
    expect(config.enabled).toBe(false);
    expect(config.reason).toBe("test mode");
  });

  it("walks the disable ladder deterministically", () => {
    expect(resolveScheduleTickConfig({ SERAI_RUNTIME_MODE: "demo" }).reason).toBe("demo mode");
    expect(resolveScheduleTickConfig({ SERAI_SCHEDULE_TICK_MS: "0", SERAI_SCHEDULE_TICK_WORKSPACES: "ws-1" }).reason)
      .toBe("SERAI_SCHEDULE_TICK_MS=0");
    expect(resolveScheduleTickConfig({ ...SUPABASE_ENV }).reason).toBe("no SERAI_SCHEDULE_TICK_WORKSPACES configured");
    expect(resolveScheduleTickConfig({ SERAI_SCHEDULE_TICK_WORKSPACES: "ws-1" }).reason).toBe("no supabase runtime env");
  });

  it("carries the host-trusted system-maintenance actor id, and refuses a blank one", () => {
    // The ONLY place SERAI_SYSTEM_MAINTENANCE_ACTOR_ID is read. Core never touches process.env,
    // so without this the scheduled janitor can never reach the SQL-global lifecycle steps.
    expect(resolveScheduleTickConfig({
      ...SUPABASE_ENV,
      SERAI_SCHEDULE_TICK_WORKSPACES: "ws-1",
      SERAI_SYSTEM_MAINTENANCE_ACTOR_ID: "  actor-maintenance  "
    })).toMatchObject({ enabled: true, systemMaintenanceActorId: "actor-maintenance" });

    // A blank/whitespace value must not become an actor id.
    for (const blank of ["", "   "]) {
      expect(resolveScheduleTickConfig({
        ...SUPABASE_ENV,
        SERAI_SCHEDULE_TICK_WORKSPACES: "ws-1",
        SERAI_SYSTEM_MAINTENANCE_ACTOR_ID: blank
      }).systemMaintenanceActorId).toBeUndefined();
    }
    // Unset is the default posture: no elevation anywhere.
    expect(resolveScheduleTickConfig({
      ...SUPABASE_ENV,
      SERAI_SCHEDULE_TICK_WORKSPACES: "ws-1"
    }).systemMaintenanceActorId).toBeUndefined();
  });

  it("enables with the parsed allowlist (workspace and workspace:project forms) and a floored interval", () => {
    const config = resolveScheduleTickConfig({
      ...SUPABASE_ENV,
      SERAI_SCHEDULE_TICK_WORKSPACES: " ws-1 , ws-2:proj-2 ,",
      SERAI_SCHEDULE_TICK_MS: "60000"
    });
    expect(config).toMatchObject({
      enabled: true,
      targets: [{ workspaceId: "ws-1" }, { workspaceId: "ws-2", projectId: "proj-2" }],
      intervalMs: 60000
    });
    // Below the floor or unparsable → default interval, never a hot loop.
    expect(resolveScheduleTickConfig({
      ...SUPABASE_ENV,
      SERAI_SCHEDULE_TICK_WORKSPACES: "ws-1",
      SERAI_SCHEDULE_TICK_MS: "5"
    }).intervalMs).toBe(5 * 60 * 1000);
  });
});

beforeEach(() => {
  vi.stubEnv("SERAI_FORCE_DEMO", "1");
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("runScheduleTickOnce", () => {
  it("drives a due schedule through materialization and ignores paused/future rows", async () => {
    const { dataset, workspaceId, projectId, actorId } = tickFixture();
    dataset.workflowSchedules = [
      scheduleFixture(workspaceId, projectId, actorId),
      scheduleFixture(workspaceId, projectId, actorId, {
        id: "00000000-0000-4000-8000-00000000aa02",
        status: "paused",
        pausedAt: "2026-07-02T00:00:00.000Z"
      }),
      scheduleFixture(workspaceId, projectId, actorId, {
        id: "00000000-0000-4000-8000-00000000aa03",
        nextRunAt: "2026-07-09T00:00:00.000Z"
      })
    ];
    const store = getRuntimeStore(dataset);

    const result = await runScheduleTickOnce({
      targets: [{ workspaceId, projectId }],
      now: NOW,
      storeForTarget: async () => store
    });

    expect(result.overlapped).toBe(false);
    expect(result.errors).toEqual([]);
    // The due schedule was materialized (ran or deliberately skipped by the target's own gate —
    // e.g. gardener-disabled); either way the ticker DROVE it, which is the contract under test.
    expect([...result.ranScheduleIds, ...result.skippedScheduleIds])
      .toContain("00000000-0000-4000-8000-00000000aa01");
    // Paused and future rows were never touched.
    expect(result.ranScheduleIds).not.toContain("00000000-0000-4000-8000-00000000aa02");
    expect(result.skippedScheduleIds).not.toContain("00000000-0000-4000-8000-00000000aa03");
    // Materialization advanced/claimed the due row: it is no longer due at the same instant.
    const after = store.snapshot().workflowSchedules.find((item) => item.id === "00000000-0000-4000-8000-00000000aa01");
    expect(after).toBeDefined();
    expect(after?.updatedAt).not.toBe("2026-07-01T00:00:00.000Z");
  });

  it("isolates a store-build failure to its workspace and continues", async () => {
    const { dataset, workspaceId, projectId, actorId } = tickFixture();
    dataset.workflowSchedules = [scheduleFixture(workspaceId, projectId, actorId)];
    const store = getRuntimeStore(dataset);

    const result = await runScheduleTickOnce({
      targets: [{ workspaceId: "ws-broken" }, { workspaceId, projectId }],
      now: NOW,
      storeForTarget: async (target) => {
        if (target.workspaceId === "ws-broken") throw new Error("hydration exploded");
        return store;
      }
    });

    expect(result.errors).toEqual([
      { workspaceId: "ws-broken", message: "hydration exploded" }
    ]);
    expect([...result.ranScheduleIds, ...result.skippedScheduleIds])
      .toContain("00000000-0000-4000-8000-00000000aa01");
  });

  // Two-phase hydration. A tick used to pay a full ~70-select workspace refresh BEFORE it could
  // ask whether anything was due — on every interval and, via the boot kickoff, on every
  // container boot. Live 2026-07-27: store.hydrate at 32s/135s/68s/44s against
  // max_connections=60 right after a deploy, with /api/ready truthfully reporting the database
  // as unable to answer. Phase 1 now hydrates only the facet holding workflow_schedules.
  describe("two-phase hydration", () => {
    it("never deepens hydration when nothing is due", async () => {
      const { dataset, workspaceId, projectId, actorId } = tickFixture();
      dataset.workflowSchedules = [
        scheduleFixture(workspaceId, projectId, actorId, { nextRunAt: "2026-07-09T00:00:00.000Z" }),
        scheduleFixture(workspaceId, projectId, actorId, {
          id: "00000000-0000-4000-8000-00000000aa02",
          status: "paused",
          pausedAt: "2026-07-02T00:00:00.000Z"
        })
      ];
      const store = getRuntimeStore(dataset);
      const deepened: string[] = [];

      const result = await runScheduleTickOnce({
        targets: [{ workspaceId, projectId }],
        now: NOW,
        storeForTarget: async () => store,
        hydrateForRun: async (_store, target) => { deepened.push(target.workspaceId); }
      });

      expect(deepened).toEqual([]);
      expect(result.ranScheduleIds).toEqual([]);
      expect(result.errors).toEqual([]);
    });

    it("deepens exactly once, before firing, when a schedule is due", async () => {
      const { dataset, workspaceId, projectId, actorId } = tickFixture();
      dataset.workflowSchedules = [scheduleFixture(workspaceId, projectId, actorId)];
      const store = getRuntimeStore(dataset);
      const order: string[] = [];

      const result = await runScheduleTickOnce({
        targets: [{ workspaceId, projectId }],
        now: NOW,
        storeForTarget: async () => store,
        hydrateForRun: async () => { order.push("hydrate"); }
      });

      expect(order).toEqual(["hydrate"]);
      expect([...result.ranScheduleIds, ...result.skippedScheduleIds])
        .toContain("00000000-0000-4000-8000-00000000aa01");
    });

    it("deepens per target only for targets that have due work", async () => {
      const { dataset, workspaceId, projectId, actorId } = tickFixture();
      dataset.workflowSchedules = [scheduleFixture(workspaceId, projectId, actorId)];
      const store = getRuntimeStore(dataset);
      const deepened: string[] = [];

      await runScheduleTickOnce({
        // An idle workspace must not drag a full hydration along with a busy one.
        targets: [{ workspaceId: "ws-idle" }, { workspaceId, projectId }],
        now: NOW,
        storeForTarget: async () => store,
        hydrateForRun: async (_store, target) => { deepened.push(target.workspaceId); }
      });

      expect(deepened).toEqual([workspaceId]);
    });

    it("fires nothing when the deepening fails, and records the error", async () => {
      // Materializing against the narrow phase-1 snapshot would be exactly the silent
      // empty-facet pass the full refresh exists to prevent.
      const { dataset, workspaceId, projectId, actorId } = tickFixture();
      dataset.workflowSchedules = [scheduleFixture(workspaceId, projectId, actorId)];
      const store = getRuntimeStore(dataset);

      const result = await runScheduleTickOnce({
        targets: [{ workspaceId, projectId }],
        now: NOW,
        storeForTarget: async () => store,
        hydrateForRun: async () => { throw new Error("hydrate exploded"); }
      });

      expect(result.ranScheduleIds).toEqual([]);
      expect(result.skippedScheduleIds).toEqual([]);
      expect(result.errors).toEqual([
        { workspaceId, message: "hydrate: hydrate exploded" }
      ]);
      // The due row was left untouched for the next tick rather than half-materialized.
      const after = store.snapshot().workflowSchedules.find((item) => item.id === "00000000-0000-4000-8000-00000000aa01");
      expect(after?.updatedAt).toBe("2026-07-01T00:00:00.000Z");
    });

    it("checks due-ness against a strictly narrower hydration than a full refresh", () => {
      // The invariant that makes phase 1 cheap: it must cover the facet that actually holds
      // workflow_schedules (refresh.ts:515 reads the table under executionControl) and must not
      // quietly grow back into a full refresh.
      expect(DUE_CHECK_SECTIONS).toContain("executionControl");
      expect(DUE_CHECK_SECTIONS.length).toBeLessThan(hubStoreHydrationFacetNames.length);
    });
  });

  // The scheduled janitor was structurally incapable of its job: the scheduler always ran it under
  // tenant-lifecycle authority, which refuses all four SQL-global lifecycle steps. The ticker is
  // the host that can lift that, and these pin both directions of the seam.
  describe("system-maintenance authority forwarding", () => {
    // The janitor freezes a plan with a wall-clock expiry and refuses to apply an expired one, so
    // the fixture clock and the trusted clock have to be the same instant.
    beforeEach(() => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date(NOW));
    });
    afterEach(() => vi.useRealTimers());

    function janitorScheduleFixture(workspaceId: string, actorId: string): WorkflowSchedule {
      return {
        ...scheduleFixture(workspaceId, "", actorId, {
          id: "00000000-0000-4000-8000-00000000bb01",
          name: "daily-janitor",
          targetKind: "janitor",
          intervalMinutes: 1440
        }),
        projectId: undefined,
        scope: "global"
      } as WorkflowSchedule;
    }

    it("does not spend a janitor's new claim lease on the pre-claim full refresh", async () => {
      const { dataset, workspaceId, actorId } = tickFixture();
      const schedule = janitorScheduleFixture(workspaceId, actorId);
      dataset.workflowSchedules = [schedule];
      const store = getRuntimeStore(dataset);
      const result = await runScheduleTickOnce({
        targets: [{ workspaceId }],
        now: NOW,
        storeForTarget: async () => store,
        hydrateForRun: async () => { await vi.advanceTimersByTimeAsync(16 * 60_000); }
      });
      expect(result.errors).toEqual([]);
      expect(result.skippedScheduleIds).toEqual([]);
      expect(result.ranScheduleIds).toEqual([schedule.id]);
      const after = store.snapshot().workflowSchedules.find((item) => item.id === schedule.id)!;
      expect(after.lastRunAt).toBe(new Date(Date.parse(NOW) + 16 * 60_000).toISOString());
      expect(after.nextRunAt).toBe(new Date(Date.parse(schedule.nextRunAt) + 1440 * 60_000).toISOString());
    });

    it("lets a janitor schedule owned by the trusted actor run at system authority", async () => {
      const { dataset, workspaceId, actorId } = tickFixture();
      dataset.workflowSchedules = [janitorScheduleFixture(workspaceId, actorId)];
      const store = getRuntimeStore(dataset);

      const result = await runScheduleTickOnce({
        targets: [{ workspaceId }],
        now: NOW,
        storeForTarget: async () => store,
        trustedSystemMaintenanceActorId: actorId
      });

      expect(result.errors).toEqual([]);
      expect(result.ranScheduleIds).toContain("00000000-0000-4000-8000-00000000bb01");
      const after = store.snapshot().workflowSchedules.find((item) => item.id === "00000000-0000-4000-8000-00000000bb01");
      expect(after?.metadata?.lastJanitorAuthority).toBe("system-maintenance");
    });

    it("leaves the same schedule on refusing tenant authority when the env names nobody", async () => {
      const { dataset, workspaceId, actorId } = tickFixture();
      dataset.workflowSchedules = [janitorScheduleFixture(workspaceId, actorId)];
      const store = getRuntimeStore(dataset);

      const result = await runScheduleTickOnce({
        targets: [{ workspaceId }],
        now: NOW,
        storeForTarget: async () => store
      });

      expect(result.errors).toEqual([]);
      const after = store.snapshot().workflowSchedules.find((item) => item.id === "00000000-0000-4000-8000-00000000bb01");
      expect(after?.metadata?.lastJanitorAuthority).toBe("tenant-lifecycle");
    });

    it("does not let a caller-chosen actor id elevate a schedule it does not own", async () => {
      const { dataset, workspaceId, actorId } = tickFixture();
      dataset.workflowSchedules = [janitorScheduleFixture(workspaceId, actorId)];
      const store = getRuntimeStore(dataset);

      // A misconfigured (or hostile) env value names an actor that owns nothing. Naming an actor
      // is not granting authority: the schedule row's own actorId still has to match.
      const result = await runScheduleTickOnce({
        targets: [{ workspaceId }],
        now: NOW,
        storeForTarget: async () => store,
        trustedSystemMaintenanceActorId: "actor-i-just-made-up"
      });

      expect(result.errors).toEqual([]);
      const after = store.snapshot().workflowSchedules.find((item) => item.id === "00000000-0000-4000-8000-00000000bb01");
      expect(after?.metadata?.lastJanitorAuthority).toBe("tenant-lifecycle");
    });
  });

  it("guards against overlapping ticks", async () => {
    const { dataset, workspaceId } = tickFixture();
    const store = getRuntimeStore(dataset);
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });

    const slow = runScheduleTickOnce({
      targets: [{ workspaceId }],
      now: NOW,
      storeForTarget: async () => { await gate; return store; }
    });
    const second = await runScheduleTickOnce({ targets: [{ workspaceId }], now: NOW, storeForTarget: async () => store });
    expect(second.overlapped).toBe(true);

    release?.();
    const first = await slow;
    expect(first.overlapped).toBe(false);
  });
});

// nextRunAt is stored as supplied, so a row written before it was validated can carry an offset. The
// ticker selects and orders by the instant; a string compare ticked such a row early or late by its offset.
describe("runScheduleTickOnce selects and orders due schedules by instant", () => {
  const ID = (n: number) => `00000000-0000-4000-8000-00000000bb0${n}`;

  async function tick(rows: Array<Partial<WorkflowSchedule>>, now = NOW) {
    const { dataset, workspaceId, projectId, actorId } = tickFixture();
    // An operation target with no operation takes the cheap skipped-materialization path after the
    // claim, so every driven row lands in the same list, in the order the ticker drove it.
    dataset.workflowSchedules = rows.map((row) =>
      scheduleFixture(workspaceId, projectId, actorId, { targetKind: "operation", ...row }));
    const before = new Map(dataset.workflowSchedules.map((row) => [row.id, row.updatedAt]));
    const store = getRuntimeStore(dataset);
    const result = await runScheduleTickOnce({ targets: [{ workspaceId, projectId }], now, storeForTarget: async () => store });
    const touched = store.snapshot().workflowSchedules
      .filter((row) => row.updatedAt !== before.get(row.id))
      .map((row) => row.id)
      .sort();
    return { result, driven: [...result.ranScheduleIds, ...result.skippedScheduleIds], touched };
  }

  it("drives an offset row whose instant has passed though its string sorts after the clock", async () => {
    // 14:30+03:00 is 11:30Z, half an hour before NOW; as a string it sorts after it.
    const { result, driven, touched } = await tick([{ id: ID(1), nextRunAt: "2026-07-05T14:30:00+03:00" }]);
    expect(result.errors).toEqual([]);
    expect(driven).toEqual([ID(1)]);
    expect(touched).toEqual([ID(1)]);
  });

  it("leaves an offset row whose instant is still ahead though its string sorts before the clock", async () => {
    // 11:00-03:00 is 14:00Z, two hours after NOW; as a string it sorts before it.
    let hydrations = 0;
    const { dataset, workspaceId, projectId, actorId } = tickFixture();
    dataset.workflowSchedules = [
      scheduleFixture(workspaceId, projectId, actorId, { id: ID(1), targetKind: "operation", nextRunAt: "2026-07-05T11:00:00-03:00" })
    ];
    const store = getRuntimeStore(dataset);
    const result = await runScheduleTickOnce({
      targets: [{ workspaceId, projectId }], now: NOW, storeForTarget: async () => store,
      hydrateForRun: async () => { hydrations++; }
    });
    expect(result).toEqual({ ranScheduleIds: [], skippedScheduleIds: [], errors: [], overlapped: false });
    // Not due, so the tick never pays the full hydration either.
    expect(hydrations).toBe(0);
    expect(store.snapshot().workflowSchedules[0]).toEqual(dataset.workflowSchedules[0]);
  });

  it("drives the due rows and leaves the not-yet-due ones when both kinds disagree with their strings", async () => {
    const { result, driven, touched } = await tick([
      { id: ID(1), nextRunAt: "2026-07-05T11:00:00-03:00" },     // 14:00Z, ahead
      { id: ID(2), nextRunAt: "2026-07-05T14:30:00+03:00" },     // 11:30Z, due
      { id: ID(3), nextRunAt: "2026-07-05T12:00:00.001Z" },      // one millisecond ahead
      { id: ID(4), nextRunAt: "2026-07-05T15:00:00+03:00" }      // exactly NOW, due
    ]);
    expect(result.errors).toEqual([]);
    expect([...driven].sort()).toEqual([ID(2), ID(4)]);
    expect(touched).toEqual([ID(2), ID(4)]);
  });

  it.each([
    ["stored earliest-instant first", [0, 1, 2]],
    ["stored earliest-instant last", [2, 1, 0]]
  ])("drives due rows in instant order, %s", async (_label, storedOrder) => {
    const rows = [
      { id: ID(3), nextRunAt: "2026-07-05T14:15:00+03:00" },     // 11:15Z — sorts last as a string
      { id: ID(1), nextRunAt: "2026-07-05T11:30:00.000Z" },      // 11:30Z
      { id: ID(2), nextRunAt: "2026-07-05T07:45:00-04:00" }      // 11:45Z — sorts first as a string
    ];
    const { result, driven } = await tick(storedOrder.map((index) => rows[index]!));
    expect(result.errors).toEqual([]);
    expect(driven).toEqual([ID(3), ID(1), ID(2)]);
  });

  it.each([
    // Not strict instants: the string compare the ticker always had decides, and nothing throws.
    ["a zone-less value that sorts before the clock", "2026-07-05T11:00:00", true],
    ["a zone-less value that sorts after the clock", "2026-07-05T13:00:00", false],
    ["a month name", "Dec 1999", false],
    ["garbage", "not-a-timestamp", false]
  ])("keeps the string order for %s", async (_label, nextRunAt, selected) => {
    const { result, driven } = await tick([{ id: ID(1), nextRunAt }]);
    const reached = [...driven, ...result.errors.map((entry) => entry.scheduleId)];
    expect(reached).toEqual(selected ? [ID(1)] : []);
  });

  it("drives strict instants before a value that is not one", async () => {
    const { result, driven } = await tick([
      { id: ID(1), nextRunAt: "2026-07-05T11:00:00" },
      { id: ID(2), nextRunAt: "2026-07-05T14:30:00+03:00" }
    ]);
    const reached = [...driven, ...result.errors.map((entry) => entry.scheduleId)];
    expect(reached[0]).toBe(ID(2));
    expect([...reached].sort()).toEqual([ID(1), ID(2)]);
  });
});

describe("refreshWorkspace store binding (prod regression, 2026-08-27)", () => {
  // The live ticker logged "schedule tick: ran=0 skipped=0 errors=1 first=Cannot read properties of
  // undefined (reading 'freshness')" on every tick: the sectioned phase-1 refresh was detached into
  // a local and called unbound, and SupabaseHubStore.refresh dereferences this.freshness first.
  // A store whose refresh depends on `this` is the exact prod shape.
  class ThisBoundStore {
    private readonly freshness = { planned: [] as string[] };
    readonly calls: { input: unknown; options: unknown }[] = [];
    async refresh(input: { workspaceId?: string; projectId?: string }, options?: { sections?: string[] }): Promise<unknown> {
      this.freshness.planned.push(...(options?.sections ?? ["all"]));
      this.calls.push({ input, options });
      return {};
    }
  }
  type RefreshStore = Parameters<typeof refreshWorkspace>[0];

  it("invokes the sectioned phase-1 refresh as a method call on the store", async () => {
    const store = new ThisBoundStore();
    await refreshWorkspace(store as unknown as RefreshStore, { workspaceId: "ws-1", projectId: "pj-1" }, DUE_CHECK_SECTIONS);
    expect(store.calls).toEqual([
      { input: { workspaceId: "ws-1", projectId: "pj-1" }, options: { sections: [...DUE_CHECK_SECTIONS] } }
    ]);
  });

  it("invokes the full phase-2 refresh the same way, with no sections option", async () => {
    const store = new ThisBoundStore();
    await refreshWorkspace(store as unknown as RefreshStore, { workspaceId: "ws-1", projectId: "pj-1" });
    expect(store.calls).toEqual([{ input: { workspaceId: "ws-1", projectId: "pj-1" }, options: undefined }]);
  });

  it("is a no-op for stores without a refresh method", async () => {
    await expect(refreshWorkspace({} as RefreshStore, { workspaceId: "ws-1" })).resolves.toBeUndefined();
  });
});

describe("next-wave schedule clock boundaries", () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date(NOW)); });
  afterEach(() => vi.useRealTimers());

  it.each(["not-a-valid-date", "2026-02-30T12:00:00Z", "2026-07-05T12:00:00"])("refuses invalid supplied tick clock %s before store or hydration work", async (now) => {
    const { dataset, workspaceId, projectId, actorId } = tickFixture();
    dataset.workflowSchedules = [scheduleFixture(workspaceId, projectId, actorId)];
    const store = getRuntimeStore(dataset);
    const before = structuredClone(store.snapshot());
    let stores = 0;
    let hydrations = 0;
    const result = await runScheduleTickOnce({
      targets: [{ workspaceId, projectId }], now,
      storeForTarget: async () => { stores++; return store; },
      hydrateForRun: async () => { hydrations++; }
    });
    expect(result.ranScheduleIds).toEqual([]);
    expect(result.skippedScheduleIds).toEqual([]);
    expect(result.overlapped).toBe(false);
    expect(result.errors).toEqual([expect.objectContaining({ workspaceId, message: expect.stringMatching(/clock|valid.*(?:date|timestamp|instant)|ISO/i) })]);
    expect(stores).toBe(0);
    expect(hydrations).toBe(0);
    expect(store.snapshot()).toEqual(before);
  });
});

describe("next-wave schedule ticker lifecycle boundaries", () => {
  type TickerGlobals = typeof globalThis & { __seraiScheduleTickerStop?: () => void };
  const globals = globalThis as TickerGlobals;
  const config = { enabled: true, targets: [{ workspaceId: "workspace_fixture" }], intervalMs: 60_000 };
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
    vi.spyOn(console, "log").mockImplementation(() => {});
    globals.__seraiScheduleTickerStop?.();
    delete globals.__seraiScheduleTickerStop;
  });
  afterEach(() => {
    globals.__seraiScheduleTickerStop?.();
    delete globals.__seraiScheduleTickerStop;
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.each([NaN, Infinity, 0, -1, 0.5, 2 ** 31, Number.MAX_SAFE_INTEGER])("does not arm timers for an unsafe direct interval %s", (intervalMs) => {
    let calls = 0;
    const stop = startScheduleTicker({ ...config, intervalMs }, {
      runOnce: async () => { calls++; return { ranScheduleIds: [], skippedScheduleIds: [], errors: [], overlapped: false }; }
    });
    try {
      expect(vi.getTimerCount()).toBe(0);
      expect(calls).toBe(0);
    } finally {
      stop();
    }
  });

  it("runs the actual kickoff and interval once each and stops all future ticks", async () => {
    const calls: Parameters<typeof runScheduleTickOnce>[0][] = [];
    const stop = startScheduleTicker(config, {
      runOnce: async (input) => { calls.push(input); return { ranScheduleIds: [], skippedScheduleIds: [], errors: [], overlapped: false }; }
    });
    expect(vi.getTimerCount()).toBe(2);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(calls).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toEqual([{ targets: config.targets, trustedSystemMaintenanceActorId: undefined }]);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(calls).toHaveLength(2);
    stop();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(calls).toHaveLength(2);
  });

  it("keeps an overflowing environment interval on the existing safe default policy", () => {
    expect(resolveScheduleTickConfig({
      ...SUPABASE_ENV, SERAI_SCHEDULE_TICK_WORKSPACES: "workspace_fixture", SERAI_SCHEDULE_TICK_MS: String(2 ** 31)
    })).toMatchObject({ enabled: true, intervalMs: 5 * 60 * 1000 });
  });

  function enableRegistration() {
    for (const [key, value] of Object.entries(SUPABASE_ENV)) vi.stubEnv(key, value);
    vi.stubEnv("NEXT_RUNTIME", "nodejs");
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("VITEST", "");
    vi.stubEnv("SERAI_FORCE_DEMO", "");
    vi.stubEnv("VEGRUN_FORCE_DEMO", "");
    vi.stubEnv("SERAI_RUNTIME_MODE", "");
    vi.stubEnv("SERAI_SCHEDULE_TICK_WORKSPACES", "workspace_fixture");
    vi.stubEnv("SERAI_SCHEDULE_TICK_MS", "60000");
  }

  it("keeps exactly one real ticker after sequential registration", async () => {
    enableRegistration();
    await register();
    expect(vi.getTimerCount()).toBe(2);
    await register();
    expect(vi.getTimerCount()).toBe(2);
    expect(globals.__seraiScheduleTickerStop).toBeTypeOf("function");
  });

  it("keeps exactly one real ticker after concurrent registration crosses the dynamic import", async () => {
    enableRegistration();
    await Promise.all([register(), register()]);
    expect(vi.getTimerCount()).toBe(2);
    expect(globals.__seraiScheduleTickerStop).toBeTypeOf("function");
  });

  it("stops the real registered ticker when re-registration disables scheduling", async () => {
    enableRegistration();
    await register();
    expect(vi.getTimerCount()).toBe(2);
    vi.stubEnv("SERAI_SCHEDULE_TICK_MS", "0");
    await register();
    expect(vi.getTimerCount()).toBe(0);
    expect(globals.__seraiScheduleTickerStop).toBeUndefined();
  });
});
