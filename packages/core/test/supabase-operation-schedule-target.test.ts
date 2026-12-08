import "../src/scheduler-runners.js";
import { createClient } from "@supabase/supabase-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InMemoryHubStore } from "../src/store.js";
import { createEmptyDataset } from "../src/store/empty-dataset.js";
import { SupabaseHubStore } from "../src/supabase-store.js";
import { mapWorkflowScheduleRow } from "../src/supabase/repositories/workflow-tasks.js";
import type { DbRecord } from "../src/supabase/row-mappers.js";
import type { OperationRecord, WorkflowSchedule } from "../src/types.js";
import {
  createDbRequestRecorder,
  DB_FIXTURE_KEY,
  DB_FIXTURE_URL,
  DB_NOW,
  DB_SCOPE,
  pinDbBudgetEnv
} from "./helpers/db-request-recorder.js";

const OWNER_ID = "10000000-0000-4000-8000-000000000003";
const ACTOR_ID = "10000000-0000-4000-8000-000000000010";
const OPERATION_ID = "10000000-0000-4000-8000-000000000020";
const SCHEDULE_ID = "10000000-0000-4000-8000-000000000030";
const DUE_AT = "2026-09-27T23:00:00.000Z";

function operation(id = OPERATION_ID): OperationRecord {
  return {
    ...DB_SCOPE, scope: "project", id, ownerId: OWNER_ID, name: "Daily report", slug: "daily-report",
    objective: "Review the daily report", status: "active", kpis: [], createdAt: DUE_AT, updatedAt: DUE_AT
  };
}

function schedule(overrides: Partial<WorkflowSchedule> = {}): WorkflowSchedule {
  return {
    ...DB_SCOPE, scope: "project", id: SCHEDULE_ID, name: "Daily report schedule", actorId: ACTOR_ID,
    surface: "codex", status: "active", targetKind: "operation", targetOperationId: OPERATION_ID,
    intervalMinutes: 60, nextRunAt: DUE_AT, createdBy: ACTOR_ID, createdAt: DUE_AT, updatedAt: DUE_AT,
    ...overrides
  };
}

function remoteScheduleRow(overrides: DbRecord = {}): DbRecord {
  return {
    id: SCHEDULE_ID, workspace_id: DB_SCOPE.workspaceId, project_id: DB_SCOPE.projectId,
    scope: "project", owner_id: OWNER_ID, actor_id: ACTOR_ID, surface: "codex", name: "Daily report schedule",
    status: "active", target_kind: "operation", target_operation_id: OPERATION_ID, interval_minutes: 60,
    next_run_at: DUE_AT, created_by: ACTOR_ID, created_at: DUE_AT, updated_at: DUE_AT, version: 1,
    ...overrides
  };
}

function remoteOperationRow(overrides: DbRecord = {}): DbRecord {
  return {
    id: OPERATION_ID, workspace_id: DB_SCOPE.workspaceId, project_id: DB_SCOPE.projectId,
    scope: "project", owner_id: OWNER_ID, name: "Daily report", slug: "daily-report", objective: "Review report",
    status: "active", kpis: [], created_at: DUE_AT, updated_at: DUE_AT,
    ...overrides
  };
}

/** Real store/client/writers; only HTTP is replaced. The recorder applies the actual SELECT. */
function fixture(initial: Record<string, DbRecord[]> = {}, beforeClaimResponse?: () => Promise<void>) {
  const rows = new Map<string, DbRecord[]>(Object.entries({
    agent_identities: [{
      id: ACTOR_ID, workspace_id: DB_SCOPE.workspaceId, owner_id: OWNER_ID, surface: "codex",
      label: "Report agent", display_name: "Report agent", runtime_family: "coding-agent",
      connection_mode: "local", capabilities: []
    }],
    ...initial
  }));
  const writes: Array<{ table: string; row: DbRecord }> = [];
  const claims: DbRecord[] = [];
  const recorder = createDbRequestRecorder((request) => {
    if (request.table === "rpc/claim_workflow_schedule_once") {
      const claim = claims.at(-1)!;
      const current = rows.get("workflow_schedules")?.find((row) => row.id === claim.p_schedule_id);
      expect(current).toBeDefined();
      return { body: {
        ...current, claim_token: claim.p_claim_token, claimed_by_actor_id: claim.p_actor_id,
        claim_due_at: claim.p_claim_due_at, claim_lease_expires_at: claim.p_lease_expires_at,
        version: Number(current!.version) + 1
      } };
    }
    if (request.method === "POST" && ["operations", "workflow_schedules"].includes(request.table)) {
      return { body: [] };
    }
    if (request.method === "GET" && rows.has(request.table)) return { body: rows.get(request.table)! };
    return undefined;
  });
  const client = createClient(DB_FIXTURE_URL, DB_FIXTURE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: async (input, init) => {
      const request = new Request(input, init);
      const table = new URL(request.url).pathname.slice("/rest/v1/".length);
      if (request.method === "POST" && table === "rpc/claim_workflow_schedule_once") {
        claims.push(await request.clone().json() as DbRecord);
        await beforeClaimResponse?.();
      }
      if (request.method === "POST" && ["operations", "workflow_schedules"].includes(table)) {
        const row = await request.clone().json() as DbRecord;
        writes.push({ table, row });
        const existing = rows.get(table) ?? [];
        rows.set(table, [...existing.filter((item) => item.id !== row.id), row]);
      }
      return recorder.fetch(request);
    } }
  });
  const store = new SupabaseHubStore(createEmptyDataset(), { url: DB_FIXTURE_URL, serviceRoleKey: DB_FIXTURE_KEY, client });
  return { store, rows, writes, claims, requests: recorder.requests };
}

let restoreEnv: () => void;
beforeEach(() => {
  restoreEnv = pinDbBudgetEnv("schema-v2-off");
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(DB_NOW);
});
afterEach(() => {
  vi.useRealTimers();
  restoreEnv();
});

describe("Supabase operation schedule targets", () => {
  it.each([
    [OPERATION_ID, "project"],
    ["operation-local-report", "project"],
    [OPERATION_ID, "global"],
    ["operation-local-report", "global"]
  ] as const)("persists and hydrates the same operation identity for %s in %s scope", async (operationId, scope) => {
    const { store, writes } = fixture();
    const projectId = scope === "project" ? DB_SCOPE.projectId : undefined;
    store.appendOperation({ ...operation(operationId), scope, projectId });
    store.appendWorkflowSchedule(schedule({ scope, projectId, targetOperationId: operationId }));
    await store.flush();

    // Derive the expected FK from the real operation writer, not a duplicate UUID formula.
    const persistedOperation = writes.find((write) => write.table === "operations")!.row;
    const persistedSchedule = writes.find((write) => write.table === "workflow_schedules")!.row;
    expect(persistedOperation.id).toEqual(expect.any(String));
    expect(persistedSchedule.target_operation_id).toBe(persistedOperation.id);
    expect(persistedSchedule).toMatchObject({ scope, project_id: projectId ?? null });
    expect(persistedOperation).toMatchObject({ scope, project_id: projectId ?? null });
    if (operationId === OPERATION_ID) expect(persistedOperation.id).toBe(operationId);
    else expect(persistedOperation.id).not.toBe(operationId);

    await store.refresh(DB_SCOPE, { sections: ["executionControl", "operations"] });
    const hydrated = store.snapshot().workflowSchedules.find((item) => item.id === SCHEDULE_ID)!;
    expect(hydrated.targetOperationId).toBe(persistedOperation.id);
    expect(store.snapshot().operations.find((item) => item.id === hydrated.targetOperationId)?.slug).toBe("daily-report");

    store.appendWorkflowSchedule({ ...hydrated, status: "paused", pausedAt: DB_NOW });
    await store.flush();
    expect(writes.filter((write) => write.table === "workflow_schedules").at(-1)?.row)
      .toMatchObject({ status: "paused", target_operation_id: persistedOperation.id });
  });

  it("retains a projected remote operation target and runs that operation after hydration", async () => {
    const { store, requests } = fixture({
      workflow_schedules: [remoteScheduleRow()],
      operations: [remoteOperationRow()]
    });
    await store.refresh(DB_SCOPE, { sections: ["executionControl", "operations"] });
    const reads = requests.filter((request) => request.table === "workflow_schedules" && request.method === "GET");
    expect(reads.length).toBeGreaterThan(0);
    for (const read of reads) {
      expect(read.select?.split(",")).toContain("target_operation_id");
      expect(read.select?.split(",")).not.toContain("*");
    }
    const hydrated = store.snapshot().workflowSchedules.find((item) => item.id === SCHEDULE_ID)!;
    expect(hydrated.targetOperationId).toBe(OPERATION_ID);

    // Exercise the real scheduler against exactly the hydrated state, with no external execution.
    const execution = new InMemoryHubStore(store.snapshot());
    const result = execution.runWorkflowScheduleNow({
      ...DB_SCOPE, actorId: ACTOR_ID, surface: "codex", scheduleId: SCHEDULE_ID, dueAt: DUE_AT, now: DB_NOW
    });
    expect(result.skipped).not.toBe(true);
    expect(result.task).toMatchObject({ kind: "operation-cycle", scheduleId: SCHEDULE_ID, safeInput: { operationId: OPERATION_ID } });
    expect(execution.snapshot().operationCycles).toHaveLength(1);
    expect(execution.snapshot().operationCycles[0]).toMatchObject({ operationId: OPERATION_ID, taskId: result.task?.id });
  });

  it("keeps the operation target when mapping the atomic schedule claim response", () => {
    const claimed = mapWorkflowScheduleRow(remoteScheduleRow({
      claim_token: "operation-target-test-claim", claimed_by_actor_id: ACTOR_ID,
      claim_due_at: DUE_AT, claim_lease_expires_at: "2026-09-28T00:15:00.000Z", version: 2
    }));
    expect(claimed).toMatchObject({
      targetKind: "operation", targetOperationId: OPERATION_ID, claimToken: "operation-target-test-claim", version: 2
    });
  });

  it("dispatches a real atomic schedule claim to its already-open operation", async () => {
    // An open cycle without a linked run is a valid reservation awaiting materialization. This
    // exercises the real claim RPC mapper and operation overrun path without simulating ledger RPCs.
    const cycleId = "10000000-0000-4000-8000-000000000040";
    const { store, claims, writes, requests } = fixture({
      workflow_schedules: [remoteScheduleRow()],
      operations: [remoteOperationRow()],
      operation_cycles: [{
        id: cycleId, operation_id: OPERATION_ID, workspace_id: DB_SCOPE.workspaceId,
        project_id: DB_SCOPE.projectId, scope: "project", cycle_number: 1, status: "open",
        actor_id: ACTOR_ID, opened_at: DUE_AT, window_start: DUE_AT, window_end: DB_NOW,
        kpi_measurements: {}, created_at: DUE_AT, updated_at: DUE_AT
      }]
    });
    await store.refresh(DB_SCOPE, { sections: ["executionControl", "operations"] });
    const result = await store.runWorkflowScheduleNowAtomic({
      ...DB_SCOPE, actorId: ACTOR_ID, surface: "codex", scheduleId: SCHEDULE_ID, dueAt: DUE_AT, now: DB_NOW
    });
    await store.flush();

    expect(claims).toHaveLength(1);
    expect(claims[0]).toMatchObject({ p_schedule_id: SCHEDULE_ID, p_workspace_id: DB_SCOPE.workspaceId });
    expect(result.skipped).not.toBe(true);
    expect(result.schedule).toMatchObject({ targetOperationId: OPERATION_ID, lastRunAt: DB_NOW });
    expect(result.schedule.claimToken).toBeUndefined();
    expect(store.snapshot().operationCycles.map((cycle) => cycle.id)).toEqual([cycleId]);
    expect(store.snapshot().workflowTasks).toEqual([]);
    expect(requests.some((request) => request.table === "rpc/operation_cycle_open_once")).toBe(false);
    expect(writes.filter((write) => write.table === "workflow_schedules").at(-1)?.row.target_operation_id).toBe(OPERATION_ID);
  });

  it.each([
    { elapsedMinutes: 15, rollBackWallClock: false, expired: true },
    { elapsedMinutes: 16, rollBackWallClock: true, expired: true },
    { elapsedMinutes: 14, rollBackWallClock: true, expired: false }
  ])("counts $elapsedMinutes minutes acquiring the claim toward admission (wall rollback: $rollBackWallClock)", async ({ elapsedMinutes, rollBackWallClock, expired }) => {
    // Reinstall the shim: this suite's normal fixture fakes Date only.
    vi.useRealTimers();
    vi.useFakeTimers({ toFake: ["Date", "performance"] });
    vi.setSystemTime(DB_NOW);
    const cycleId = "10000000-0000-4000-8000-000000000040";
    const { store, claims } = fixture({
      workflow_schedules: [remoteScheduleRow()],
      operations: [remoteOperationRow()],
      operation_cycles: [{
        id: cycleId, operation_id: OPERATION_ID, workspace_id: DB_SCOPE.workspaceId,
        project_id: DB_SCOPE.projectId, scope: "project", cycle_number: 1, status: "open",
        actor_id: ACTOR_ID, opened_at: DUE_AT, window_start: DUE_AT, window_end: DB_NOW,
        kpi_measurements: {}, created_at: DUE_AT, updated_at: DUE_AT
      }]
    }, async () => {
      // The real client's pending claim HTTP response spends this time before
      // the scheduler receives the row. A wall-clock rollback cannot restore it.
      const beforeDelay = performance.now();
      vi.advanceTimersByTime(elapsedMinutes * 60_000);
      if (rollBackWallClock) vi.setSystemTime(DB_NOW);
      expect(performance.now() - beforeDelay).toBe(elapsedMinutes * 60_000);
    });
    await store.refresh(DB_SCOPE, { sections: ["executionControl", "operations"] });
    const result = await store.runWorkflowScheduleNowAtomic({
      ...DB_SCOPE, actorId: ACTOR_ID, surface: "codex", scheduleId: SCHEDULE_ID, dueAt: DUE_AT, now: DB_NOW
    });
    await store.flush();
    expect(claims).toHaveLength(1);
    expect(claims[0]).toMatchObject({ p_now: DB_NOW, p_lease_expires_at: new Date(Date.parse(DB_NOW) + 15 * 60_000).toISOString() });
    expect(store.snapshot().operationCycles.map((cycle) => cycle.id)).toEqual([cycleId]);
    expect(store.snapshot().workflowTasks).toEqual([]);
    if (expired) {
      expect(result).toMatchObject({ skipped: true, recovery: { state: "lease-expired", materialized: false } });
      expect(result.schedule.claimToken).toBeDefined();
      expect(result.schedule.lastRunAt).toBeUndefined();
    } else {
      expect(result.skipped).not.toBe(true);
      expect(result.schedule.claimToken).toBeUndefined();
      // Only admission advances its clock; durable event timestamps stay deterministic.
      expect(result.schedule.lastRunAt).toBe(DB_NOW);
    }
  });

  it.each([
    { workspace_id: "10000000-0000-4000-8000-000000000050" },
    { project_id: "10000000-0000-4000-8000-000000000060" }
  ])("does not dispatch a hydrated target outside the caller's scope (%j)", async (foreignScope) => {
    const { store } = fixture({
      workflow_schedules: [remoteScheduleRow()],
      operations: [remoteOperationRow(foreignScope)]
    });
    await store.refresh(DB_SCOPE, { sections: ["executionControl", "operations"] });
    const execution = new InMemoryHubStore(store.snapshot());
    expect(() => execution.runWorkflowScheduleNow({
      ...DB_SCOPE, actorId: ACTOR_ID, surface: "codex", scheduleId: SCHEDULE_ID, dueAt: DUE_AT, now: DB_NOW
    })).toThrow(`Unknown operation: ${OPERATION_ID}`);
    expect(execution.snapshot().operationCycles).toEqual([]);
    expect(execution.snapshot().workflowTasks).toEqual([]);
  });

  it.each([null, undefined])("keeps an absent operation target optional for tool schedules (%s)", async (target) => {
    const mapped = mapWorkflowScheduleRow(remoteScheduleRow({
      target_kind: "tool", target_tool_name: "hub.get_context", target_operation_id: target
    }));
    expect(mapped.targetOperationId).toBeUndefined();
    const { store, writes } = fixture();
    store.appendWorkflowSchedule(mapped);
    await store.flush();
    expect(writes.find((write) => write.table === "workflow_schedules")?.row)
      .toMatchObject({ target_kind: "tool", target_tool_name: "hub.get_context", target_operation_id: null });
  });
});
