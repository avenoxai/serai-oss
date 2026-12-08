import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DUE_CHECK_SECTIONS, refreshWorkspace, runScheduleTickOnce } from "../lib/schedule-tick";
import {
  assertDbRequestBudget, assertDbReadShapes, budgetForMode, createBudgetStore, DB_BUDGET_SCHEMA_MODES, DB_NOW, DB_SCOPE,
  pinDbBudgetEnv, reportDbBaseline, SCHEMA_V2_GATED_TABLES
} from "../../../packages/core/test/helpers/db-request-recorder.js";

// DBPERF physical request budget for the web schedule tick's due check (DB-J).
//
// Measured 2026-09-28 with this fixture under pinDbBudgetEnv(), once per SERAI_SCHEMA_V2_WRITES mode:
// every ceiling below is exactly the measured count. `base` is the flag-off budget; `schemaV2Reads`
// is what SERAI_SCHEMA_V2_WRITES=1 adds on top.
//
// Ceiling policy (full text in packages/core/test/helpers/db-request-recorder.ts): ceilings shrink
// as optimizations land, and the optimization lowers them in the same change. A ceiling MAY be
// raised when a feature legitimately adds a read: the commit that raises it states the reason, and a
// reviewer signs off. Re-measure with DBPERF_PRINT_BASELINE=1.
//
// Scope: the storeForTarget case measures the store-hydrating fallback due check. The production
// idle case omits that seam and records both the due client and the runtime store's transport:
// one bounded header request, no preparation reads, and no full hydration. Its independent
// one-request ceiling may only shrink. Header failure exercises the fallback separately.
const ceilings = {
  "due-check": {
    base: {
      "actor_scope_intents": 1,
      "agent_heartbeats": 1,
      "agent_identities": 1,
      "compaction_artifacts": 1,
      "delegation_messages": 1,
      "delegation_records": 1,
      "inbound_events": 1,
      "owner_api_keys": 1,
      "projects": 1,
      "resource_permissions": 1,
      "runs": 2,
      "sessions": 1,
      "tool_invocation_sagas": 1,
      "trigger_registrations": 1,
      "workflow_live_items": 1,
      "workflow_schedules": 1,
      "workflow_tasks": 3,
      "workspace_members": 1,
      "workspace_setup_progress": 1,
      "workspaces": 1
    },
    schemaV2Reads: { "health_score_snapshots": 1 }
  }
} satisfies Record<string, { base: Record<string, number>; schemaV2Reads: Record<string, number> }>;

const gatedTables: readonly string[] = SCHEMA_V2_GATED_TABLES;
// The runtime client is lazy and process-shared. Reset its slot so the real runtime store captures
// this test's offline fetch; restore any previous client after each case.
const runtimeClientKey = Symbol.for("serai.runtime.supabase-client");

describe.each(DB_BUDGET_SCHEMA_MODES)("schedule tick physical DB request budget (%s)", (mode) => {
  let restoreEnv: (() => void) | undefined;
  let runtimeClientDescriptor: PropertyDescriptor | undefined;
  let slotDir: string;
  beforeEach(() => {
    runtimeClientDescriptor = Object.getOwnPropertyDescriptor(globalThis, runtimeClientKey);
    Reflect.deleteProperty(globalThis, runtimeClientKey);
    restoreEnv = pinDbBudgetEnv(mode);
    slotDir = mkdtempSync(join(tmpdir(), "serai-schedule-budget-"));
    vi.stubEnv("SERAI_HYDRATE_SLOT_DIR", slotDir);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(DB_NOW));
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    Reflect.deleteProperty(globalThis, runtimeClientKey);
    if (runtimeClientDescriptor) Object.defineProperty(globalThis, runtimeClientKey, runtimeClientDescriptor);
    restoreEnv?.();
    rmSync(slotDir, { recursive: true, force: true });
  });

  it("hydrates the store-backed due-check path when no schedules are due", async () => {
    const { store, requests } = createBudgetStore();
    const result = await runScheduleTickOnce({
      targets: [DB_SCOPE], now: DB_NOW,
      storeForTarget: async (target) => {
        await refreshWorkspace(store, target, DUE_CHECK_SECTIONS);
        return store;
      }
    });
    expect(result).toEqual({ ranScheduleIds: [], skippedScheduleIds: [], errors: [], overlapped: false });
    expect(store.lastHydrationDegrade?.facets ?? []).toEqual([]);
    reportDbBaseline(`due-check ${mode}`, requests);
    assertDbReadShapes(requests, []);
    assertDbRequestBudget(requests, budgetForMode(ceilings["due-check"].base, ceilings["due-check"].schemaV2Reads, mode), `schedule due-check (${mode})`);
    // The pin decides the flag: its gated reads appear exactly when the mode turns it on.
    expect([...new Set(requests.map((request) => request.table))].filter((table) => gatedTables.includes(table)).sort())
      .toEqual(mode === "schema-v2-on" ? Object.keys(ceilings["due-check"].schemaV2Reads).sort() : []);
  });

  it("budgets the production Supabase due-check path at one request when the target is idle", async () => {
    const queryUrls: URL[] = [];
    const { client, requests, fetch } = createBudgetStore((_request, url) => {
      queryUrls.push(url);
      return undefined;
    });
    vi.stubEnv("SUPABASE_URL", "https://db-request-budget.invalid");
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "FAKE_TEST_SERVICE_ROLE_KEY");
    vi.stubGlobal("fetch", fetch);
    let fullHydrations = 0;

    const result = await runScheduleTickOnce({
      targets: [DB_SCOPE],
      now: DB_NOW,
      dueClient: client,
      hydrateForRun: async () => { fullHydrations++; }
    });

    expect(result).toEqual({ ranScheduleIds: [], skippedScheduleIds: [], errors: [], overlapped: false });
    expect(fullHydrations).toBe(0);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      method: "GET",
      table: "workflow_schedules",
      select: "id,workspace_id,project_id,next_run_at"
    });
    expect(requests[0]!.filters).toEqual(expect.arrayContaining([
      ["workspace_id", `eq.${DB_SCOPE.workspaceId}`],
      ["status", "eq.active"],
      ["next_run_at", `lte.${DB_NOW}`],
      ["or", `(project_id.is.null,project_id.eq.${DB_SCOPE.projectId})`]
    ]));
    const query = queryUrls[0]!.searchParams;
    expect(Number(query.get("limit"))).toBeGreaterThan(0);
    expect(Number(query.get("limit"))).toBeLessThanOrEqual(100);
    expect(query.get("order")).toBe("next_run_at.asc,id.asc");
    expect(query.has("offset")).toBe(false);
    assertDbRequestBudget(requests, { workflow_schedules: 1 }, `schedule production idle due-check (${mode})`);
  });

  it("falls back to the store path when the due-header request fails", async () => {
    let failedHeader = false;
    const { client, requests, store } = createBudgetStore((request) => {
      if (request.table !== "workflow_schedules" || failedHeader) return undefined;
      failedHeader = true;
      return { status: 400, body: { code: "FIXTURE_FAILURE" } };
    });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    let storePreparations = 0;

    const result = await runScheduleTickOnce({
      targets: [DB_SCOPE],
      now: DB_NOW,
      dueClient: client,
      storeForTarget: async (target) => {
        storePreparations++;
        await refreshWorkspace(store, target, DUE_CHECK_SECTIONS);
        return store;
      }
    });

    expect(result).toEqual({ ranScheduleIds: [], skippedScheduleIds: [], errors: [], overlapped: false });
    expect(requests[0]).toMatchObject({ table: "workflow_schedules", status: 400 });
    expect(requests.length).toBeGreaterThan(1);
    expect(storePreparations).toBe(1);
    expect(store.lastHydrationDegrade?.facets ?? []).toEqual([]);
  });
});
