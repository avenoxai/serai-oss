import { afterEach, describe, expect, it, vi } from "vitest";
import { createDemoDataset, createRuntimeStore, type HubDataset, type HubStore } from "@serai/core";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { DbClient } from "../lib/db";
import { requireExportedPath } from "./helpers/public-export-absent";

const mocks = vi.hoisted(() => ({
  getRequestDbClient: vi.fn(),
  getVerifiedUserId: vi.fn(),
  requireWebScope: vi.fn(),
  resolveWebScope: vi.fn(),
  loadRuntimeStore: vi.fn(),
  // The operations dashboard is a pure read, so it hydrates via loadRuntimeStoreSnapshot (shared
  // read snapshot). Mock both loaders so the DAO binds cleanly regardless of which it reaches for.
  loadRuntimeStoreSnapshot: vi.fn()
}));

vi.mock("../lib/request-context", () => ({
  getRequestDbClient: mocks.getRequestDbClient,
  getVerifiedUserId: mocks.getVerifiedUserId
}));
vi.mock("../lib/scope-resolver", () => ({
  requireWebScope: mocks.requireWebScope,
  resolveWebScope: mocks.resolveWebScope
}));
vi.mock("../lib/runtime-store", () => ({
  loadRuntimeStore: mocks.loadRuntimeStore,
  loadRuntimeStoreSnapshot: mocks.loadRuntimeStoreSnapshot
}));

const { GET } = await import("../app/api/dashboards/operations/route");
const { getOperationsDashboard, shapeOperationsDashboard, OPERATIONS_FIXTURE } = await import("../lib/dao/operations");

const SCOPE = { workspaceId: "ws_demo", projectId: "proj_serai" };
const ACTOR_ID = "agent_codex";
const ENV_KEYS = ["SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY", "SERAI_RUNTIME_MODE", "SERAI_STORE_PATH"];
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

function demoDb(): DbClient {
  return { kind: "demo", reason: "explicit-demo" };
}

function supabaseDb(): DbClient {
  return {
    kind: "supabase",
    url: "https://example.supabase.co",
    client: { auth: { getUser: async () => ({ data: { user: null }, error: null }) } }
  } as unknown as DbClient;
}

function prime(store?: HubStore, db: DbClient = demoDb()) {
  process.env.SERAI_RUNTIME_MODE = "demo";
  delete process.env.SERAI_STORE_PATH;
  mocks.getRequestDbClient.mockResolvedValue(db);
  mocks.requireWebScope.mockResolvedValue(SCOPE);
  mocks.resolveWebScope.mockResolvedValue({ source: db.kind, ...SCOPE });
  const runtimeStore = store ?? createRuntimeStore(createDemoDataset());
  mocks.loadRuntimeStore.mockResolvedValue(runtimeStore);
  mocks.loadRuntimeStoreSnapshot.mockResolvedValue(runtimeStore);
}

/**
 * Seed a real runtime store end-to-end through PUBLIC store methods only (no dataset mutation):
 * dataset + rows, schedule, operation with one computed and one agent-reported KPI, dataset link,
 * cycle 1 opened + closed (measurements land in the ledger), cycle 2 left open.
 */
function seedOperationsStore(dataset: HubDataset = createDemoDataset()): HubStore {
  process.env.SERAI_RUNTIME_MODE = "demo";
  delete process.env.SERAI_STORE_PATH;
  const store = createRuntimeStore(dataset);
  const base = { workspaceId: SCOPE.workspaceId, projectId: SCOPE.projectId, actorId: ACTOR_ID };

  store.createDataset({
    ...base,
    name: "Growth Metrics",
    slug: "growth-metrics",
    description: "Weekly growth observations",
    rowSchema: { type: "object", properties: { impressions: { type: "number" } }, required: ["impressions"] },
    dims: ["channel"]
  });
  store.ingestDatasetRows({
    ...base,
    datasetRef: "growth-metrics",
    rows: [
      { observedAt: "2026-06-16T00:00:00.000Z", dims: { channel: "x" }, values: { impressions: 20000 } },
      { observedAt: "2026-06-18T00:00:00.000Z", dims: { channel: "x" }, values: { impressions: 41250 } }
    ]
  });

  const operation = store.createOperation({
    ...base,
    name: "Serai Growth Ops",
    slug: "serai-growth-ops",
    objective: "Compound weekly launch loops from measured data.",
    status: "active",
    kpis: [
      {
        key: "weekly_impressions",
        label: "Weekly X impressions",
        unit: "count",
        direction: "gte",
        target: 50000,
        source: {
          dataset: "growth-metrics",
          aggregate: { fn: "sum", field: "values.impressions" },
          where: [
            { field: "observed_at", op: "gte", value: "$cycleStart" },
            { field: "observed_at", op: "lt", value: "$cycleEnd" }
          ]
        }
      },
      { key: "cost_per_signup", label: "Cost per signup", unit: "usd", direction: "lte", target: 8 }
    ],
    goalProfileId: "goal_serai_growth",
    playbookSkillSlug: "serai-growth-operator"
  }).record;
  store.linkOperationDataset({ ...base, operationRef: "serai-growth-ops", datasetRef: "growth-metrics", role: "read" });

  const schedule = store.createWorkflowSchedule({
    ...base,
    surface: "codex",
    name: "growth weekly",
    targetKind: "operation",
    targetOperationId: operation.id,
    intervalMinutes: 7 * 24 * 60,
    nextRunAt: "2026-07-13T09:00:00.000Z"
  }).schedule;
  store.updateOperation({ ...base, operationRef: "serai-growth-ops", scheduleId: schedule.id });

  const first = store.openOperationCycle({
    ...base,
    surface: "codex",
    operationRef: "serai-growth-ops",
    windowStart: "2026-06-15T00:00:00.000Z",
    windowEnd: "2026-06-22T00:00:00.000Z"
  });
  store.closeOperationCycle({
    ...base,
    surface: "codex",
    cycleId: first.cycle.id,
    outcomeSummary: "Baseline cycle established the channel metrics.",
    nextCycleNotes: "Split founder posts from product proof posts.",
    reportedKpis: [{ key: "cost_per_signup", value: 6.4 }]
  });
  store.openOperationCycle({
    ...base,
    surface: "codex",
    operationRef: "serai-growth-ops",
    windowStart: "2026-06-22T00:00:00.000Z",
    windowEnd: "2026-06-29T00:00:00.000Z"
  });
  return store;
}

// The growth pilot's canonical operation lives in the serai-growth-cycle skill under .agents/,
// which the public export does not carry; the test that seeds it skips there with that reason.
const GROWTH_WEEKLY_OPERATION = ".agents/skills/serai-growth-cycle/references/operation-serai-growth-weekly.json";

function seedExactGrowthPilot(dataset: HubDataset = createDemoDataset()): HubStore {
  const fixture = JSON.parse(readFileSync(resolve(repoRoot, GROWTH_WEEKLY_OPERATION), "utf8")) as {
    name: string;
    slug: string;
    objective: string;
    status: "draft";
    kpis: Parameters<HubStore["createOperation"]>[0]["kpis"];
    playbook_skill_slug: string;
  };
  const store = createRuntimeStore(dataset);
  const base = { workspaceId: SCOPE.workspaceId, projectId: SCOPE.projectId, actorId: ACTOR_ID };
  store.createDataset({
    ...base,
    name: "Serai growth metrics",
    slug: "serai_growth_metrics",
    rowSchema: {
      type: "object",
      properties: { impressions: { type: "number" } },
      required: ["impressions"]
    }
  });
  store.createOperation({
    ...base,
    name: fixture.name,
    slug: fixture.slug,
    objective: fixture.objective,
    status: fixture.status,
    kpis: fixture.kpis,
    playbookSkillSlug: fixture.playbook_skill_slug
  });
  store.linkOperationDataset({
    ...base,
    operationRef: fixture.slug,
    datasetRef: "serai_growth_metrics",
    role: "read"
  });
  return store;
}

describe("operations dashboard", () => {
  const original: Record<string, string | undefined> = {};

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (original[key] === undefined) delete process.env[key];
      else process.env[key] = original[key];
    }
    vi.restoreAllMocks();
    mocks.getRequestDbClient.mockReset();
    mocks.getVerifiedUserId.mockReset();
    mocks.requireWebScope.mockReset();
    mocks.resolveWebScope.mockReset();
    mocks.loadRuntimeStore.mockReset();
    mocks.loadRuntimeStoreSnapshot.mockReset();
  });

  describe("fixture shaping oracle (shapeOperationsDashboard, store-free)", () => {
    it("shapes KPI direction deltas, insufficient-data, and freshness", () => {
      const dashboard = shapeOperationsDashboard(OPERATIONS_FIXTURE, SCOPE, { source: "demo" });
      const growth = dashboard.rows.find((row) => row.slug === "serai-growth-ops");
      const connector = dashboard.rows.find((row) => row.slug === "connector-health-review");

      expect(dashboard.stats).toMatchObject({ operations: 2, active: 1, insufficientData: 1, staleDatasets: 1 });
      expect(growth?.datasetFreshness).toMatchObject({
        linkedDatasetCount: 2,
        staleDatasetCount: 0,
        freshestObservedAt: "2026-07-06T00:00:00.000Z",
        totalRows: 2266
      });
      expect(growth?.kpis.find((kpi) => kpi.key === "weekly_impressions")).toMatchObject({
        direction: "gte",
        target: 50000,
        lastMeasured: { value: 61250, source: "computed" },
        deltaToTarget: 11250,
        met: true,
        state: "met"
      });
      expect(growth?.kpis.find((kpi) => kpi.key === "cost_per_signup")).toMatchObject({
        direction: "lte",
        target: 8,
        lastMeasured: { value: 6.4, source: "agent-reported" },
        deltaToTarget: 1.5999999999999996,
        met: true,
        state: "met"
      });
      expect(connector?.kpis.find((kpi) => kpi.key === "recovery_minutes")).toMatchObject({
        lastMeasured: { value: null, source: "insufficient-data" },
        deltaToTarget: null,
        met: null,
        state: "insufficient-data"
      });
    });

    it("returns detail cycles with ADR field names and insufficient-data pass-through", () => {
      const dashboard = shapeOperationsDashboard(OPERATIONS_FIXTURE, SCOPE, {
        source: "demo",
        detailSlug: "serai-growth-ops"
      });
      const detail = dashboard.detail;

      expect(detail).toBeDefined();
      expect(detail!.objective).toContain("Compound weekly launch");
      expect(detail!.cycles[0]).toMatchObject({
        cycle_number: 3,
        window_start: "2026-06-29T00:00:00.000Z",
        window_end: "2026-07-06T00:00:00.000Z",
        outcome_summary: expect.stringContaining("Distribution improved"),
        next_cycle_notes: expect.stringContaining("Double down")
      });
      expect(detail!.cycles[1]!.kpi_measurements.cost_per_signup).toEqual({
        value: null,
        source: "insufficient-data"
      });
      expect(detail!.kpiTrends.find((trend) => trend.key === "cost_per_signup")?.points).toEqual([
        { cycle_number: 1, value: null, source: "insufficient-data" },
        { cycle_number: 2, value: null, source: "insufficient-data" },
        { cycle_number: 3, value: 6.4, source: "agent-reported" }
      ]);
    });

    it("excludes fixture records outside the requested scope", () => {
      const foreign = shapeOperationsDashboard(OPERATIONS_FIXTURE, { workspaceId: "ws_other" }, { source: "demo" });
      expect(foreign.rows).toEqual([]);
      expect(foreign.stats).toEqual({ operations: 0, active: 0, insufficientData: 0, staleDatasets: 0 });
    });
  });

  describe("real-store source (runtime store seeded via public store methods)", () => {
    it("lists operations from the store with KPI chips computed from the cycle ledger", async () => {
      for (const key of ENV_KEYS) original[key] = process.env[key];
      prime(seedOperationsStore());

      const dashboard = await getOperationsDashboard(SCOPE);

      expect(mocks.loadRuntimeStoreSnapshot).toHaveBeenCalledWith(SCOPE, { sections: ["operations", "execution"] });
      expect(dashboard.stats).toEqual({ operations: 1, active: 1, insufficientData: 0, staleDatasets: 0 });
      const row = dashboard.rows[0]!;
      expect(row.slug).toBe("serai-growth-ops");
      expect(row.status).toBe("active");
      // Computed KPI: sum(impressions) over the closed cycle window (20000 + 41250).
      expect(row.kpis.find((kpi) => kpi.key === "weekly_impressions")).toMatchObject({
        lastMeasured: { value: 61250, source: "computed" },
        deltaToTarget: 11250,
        met: true,
        state: "met"
      });
      // Agent-reported KPI merged at cycle close.
      expect(row.kpis.find((kpi) => kpi.key === "cost_per_signup")).toMatchObject({
        lastMeasured: { value: 6.4, source: "agent-reported" },
        met: true,
        state: "met"
      });
      // Next fire comes from the live schedule the operation references.
      expect(row.nextFireAt).toBe("2026-07-13T09:00:00.000Z");
      // Freshness comes from describeDataset over the real ingested rows.
      expect(row.datasetFreshness).toMatchObject({
        linkedDatasetCount: 1,
        staleDatasetCount: 0,
        freshestObservedAt: "2026-06-18T00:00:00.000Z",
        totalRows: 2
      });
    });

    it("returns detail with the full cycle ledger (open cycle first), trends over closed cycles, and pointers", async () => {
      for (const key of ENV_KEYS) original[key] = process.env[key];
      prime(seedOperationsStore());

      const dashboard = await getOperationsDashboard({ ...SCOPE, slug: "serai-growth-ops" });
      const detail = dashboard.detail;

      expect(detail).toBeDefined();
      expect(detail!.objective).toContain("Compound weekly launch loops");
      // Newest-first ledger: cycle 2 is still open (no measurements yet), cycle 1 is closed.
      expect(detail!.cycles.map((cycle) => [cycle.cycle_number, cycle.status])).toEqual([
        [2, "open"],
        [1, "completed"]
      ]);
      expect(detail!.cycles[0]!.kpi_measurements).toEqual({});
      expect(detail!.cycles[1]).toMatchObject({
        window_start: "2026-06-15T00:00:00.000Z",
        window_end: "2026-06-22T00:00:00.000Z",
        outcome_summary: "Baseline cycle established the channel metrics.",
        next_cycle_notes: "Split founder posts from product proof posts.",
        kpi_measurements: {
          weekly_impressions: { value: 61250, source: "computed" },
          cost_per_signup: { value: 6.4, source: "agent-reported" }
        }
      });
      // Every cycle row carries run/task/receipt evidence links minted by the open/close path.
      for (const cycle of detail!.cycles) {
        expect(cycle.run_id).toBeTruthy();
        expect(cycle.task_id).toBeTruthy();
        expect(cycle.receipt_id).toBeTruthy();
      }
      // Trends only cover CLOSED cycles — the open cycle contributes no point.
      expect(detail!.kpiTrends.find((trend) => trend.key === "weekly_impressions")?.points).toEqual([
        { cycle_number: 1, value: 61250, source: "computed" }
      ]);
      expect(detail!.linkedDatasets).toEqual([
        expect.objectContaining({
          slug: "growth-metrics",
          role: "read",
          freshness: expect.objectContaining({ rowCount: 2, lastObservedAt: "2026-06-18T00:00:00.000Z" })
        })
      ]);
      expect(detail!.playbookPointers).toMatchObject({
        goalProfileId: "goal_serai_growth",
        playbookSkillSlug: "serai-growth-operator"
      });
    });

    it("pins the exact draft three-KPI zero-cycle growth pilot through DAO shaping and page empty states", async (context) => {
      requireExportedPath(context, GROWTH_WEEKLY_OPERATION);
      for (const key of ENV_KEYS) original[key] = process.env[key];
      prime(seedExactGrowthPilot());

      const dashboard = await getOperationsDashboard({ ...SCOPE, slug: "serai-growth-weekly" });
      const detail = dashboard.detail;

      expect(detail).toMatchObject({
        slug: "serai-growth-weekly",
        status: "draft",
        playbookPointers: { playbookSkillSlug: "serai-growth-cycle" },
        cycles: []
      });
      expect(detail?.kpis).toHaveLength(3);
      expect(detail?.kpis.every((kpi) => kpi.state === "insufficient-data")).toBe(true);
      expect(detail?.kpiTrends).toHaveLength(3);
      expect(detail?.kpiTrends.every((trend) => trend.points.length === 0)).toBe(true);

      const pageSource = readFileSync(resolve(repoRoot, "apps/web/app/app/operations/[slug]/page.tsx"), "utf8");
      expect(pageSource).toContain("No closed cycles yet — KPI trends appear after the first cycle closes");
      expect(pageSource).toContain("No cycles yet");
      expect(pageSource).toContain("operation.kpiTrends.every((trend) => trend.points.length === 0)");
      expect(pageSource).toContain("operation.cycles.length === 0");
    });

    it("resolves detail by operation id as well as slug, and no-match yields no detail (no crash)", async () => {
      for (const key of ENV_KEYS) original[key] = process.env[key];
      const store = seedOperationsStore();
      prime(store);
      const operationId = store.snapshot().operations[0]!.id;

      const byId = await getOperationsDashboard({ ...SCOPE, slug: operationId });
      expect(byId.detail?.slug).toBe("serai-growth-ops");

      prime(store);
      const missing = await getOperationsDashboard({ ...SCOPE, slug: "no-such-operation" });
      expect(missing.detail).toBeUndefined();
      expect(missing.rows).toHaveLength(1);
    });

    it("excludes operations scoped to a different project", async () => {
      for (const key of ENV_KEYS) original[key] = process.env[key];
      const store = seedOperationsStore();
      store.createOperation({
        workspaceId: SCOPE.workspaceId,
        projectId: "proj_avenoxos",
        actorId: ACTOR_ID,
        name: "Vault Ops",
        slug: "vault-ops",
        status: "active"
      });
      prime(store);

      const dashboard = await getOperationsDashboard(SCOPE);
      expect(dashboard.rows.map((row) => row.slug)).toEqual(["serai-growth-ops"]);
    });

    it("omits nextFireAt when the referenced schedule is not active", async () => {
      for (const key of ENV_KEYS) original[key] = process.env[key];
      const store = seedOperationsStore();
      const schedule = store.snapshot().workflowSchedules.find((item) => item.name === "growth weekly")!;
      store.appendWorkflowSchedule({ ...schedule, status: "paused" });
      prime(store);

      const dashboard = await getOperationsDashboard(SCOPE);
      expect(dashboard.rows[0]!.nextFireAt).toBeUndefined();
    });

    it("degrades to an honest empty state when the store has no operations (pre-migration facet)", async () => {
      for (const key of ENV_KEYS) original[key] = process.env[key];
      // The Supabase hydration facet returns empty operation collections until the operator pushes
      // the migration — the demo dataset ships the same empty collections, so this pins the shape:
      // empty rows, zeroed stats, no detail, no crash, nothing fabricated.
      prime(createRuntimeStore(createDemoDataset()));

      const dashboard = await getOperationsDashboard({ ...SCOPE, slug: "serai-growth-ops" });
      expect(dashboard.rows).toEqual([]);
      expect(dashboard.stats).toEqual({ operations: 0, active: 0, insufficientData: 0, staleDatasets: 0 });
      expect(dashboard.detail).toBeUndefined();
    });
  });

  it("wraps the API route in the dashboard envelope", async () => {
    for (const key of ENV_KEYS) original[key] = process.env[key];
    prime(seedOperationsStore());

    const response = await GET(new Request("http://localhost/api/dashboards/operations?slug=serai-growth-ops"));
    const body = await response.json() as { data: { detail?: { slug: string } }; meta: { workspaceId: string } };

    expect(response.status).toBe(200);
    expect(body.meta.workspaceId).toBe("ws_demo");
    expect(body.data.detail?.slug).toBe("serai-growth-ops");
    expect(mocks.requireWebScope).toHaveBeenCalledOnce();
  });

  it("maps authorizeWebViewer failures from the route to 401", async () => {
    for (const key of ENV_KEYS) original[key] = process.env[key];
    prime(undefined, supabaseDb());
    mocks.getVerifiedUserId.mockResolvedValue(null);

    const response = await GET(new Request("http://localhost/api/dashboards/operations"));
    const body = await response.json() as { error: string };

    expect(response.status).toBe(401);
    expect(body.error).toBe("Authentication required.");
    expect(mocks.loadRuntimeStoreSnapshot).toHaveBeenCalledOnce();
  });
});
