import type { SupabaseClient } from "@supabase/supabase-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { computeCapabilityOutcomes } from "../src/capability-outcomes.js";
import { createDemoDataset } from "../src/fixtures.js";
import { buildMetricSnapshotBatch } from "../src/metric-snapshots.js";
import { isMissingSchemaError } from "../src/supabase/schema-capabilities.js";
import { getDatasetHydrationDiagnostics } from "../src/store/hydration.js";
import {
  isTransientHydrationError,
  MIRROR_CARRY_FORWARD_FACET_COLLECTIONS,
  MIRROR_SYNC_REFRESH_SECTIONS,
  mirrorCarryForwardFacetsNotRefreshed,
  mirrorRefreshRequiredSections,
  SupabaseHubStore
} from "../src/supabase-store.js";
import {
  BENCH_LATENCY_SPAN_HYDRATION_COLUMNS,
  DELEGATION_MESSAGE_HYDRATION_COLUMNS,
  SKILL_ATTRIBUTION_EVENT_HYDRATION_COLUMNS,
  WORKFLOW_SCHEDULE_HYDRATION_COLUMNS
} from "../src/supabase/refresh.js";
import type { DocumentRecord, DocumentRevision, HubDataset } from "../src/types.js";
import { isDeepStrictEqual } from "node:util";
import { join } from "node:path";

interface RecordedTableQuery {
  columns: string[];
  orders: Array<{ column: string; ascending: boolean }>;
  limits: number[];
  ranges: Array<{ from: number; to: number }>;
  abortSignals: AbortSignal[];
  eqFilters: Array<{ column: string; value: unknown }>;
  inFilters: Array<{ column: string; values: unknown[] }>;
  orFilters: string[];
}

function makeRefreshRecorder(options: {
  failTables?: Record<string, string>;
  delayTables?: Record<string, number>;
  tableRows?: Record<string, Array<Record<string, unknown>>>;
  onQueryStarted?: (table: string) => void;
} = {}) {
  const calls = new Map<string, RecordedTableQuery>();
  const failTables = new Map(Object.entries(options.failTables ?? {}));
  const delayTables = new Map(Object.entries(options.delayTables ?? {}));
  const recordFor = (table: string): RecordedTableQuery => {
    let entry = calls.get(table);
    if (!entry) {
      entry = {
        columns: [],
        orders: [],
        limits: [],
        ranges: [],
        abortSignals: [],
        eqFilters: [],
        inFilters: [],
        orFilters: []
      };
      calls.set(table, entry);
    }
    return entry;
  };

  function makeBuilder(table: string) {
    const record = recordFor(table);
    let single = false;
    let signal: AbortSignal | undefined;
    let selectedColumns = "*";
    let range: { from: number; to: number } | undefined;
    let limit: number | undefined;
    const eqFilters = new Map<string, unknown>();
    const inFilters = new Map<string, readonly unknown[]>();
    const orFilters: string[] = [];
    const matchesOrFilter = (row: Record<string, unknown>, filter: string): boolean => {
      // Scope lookup is deliberately stubbed below; only interpret the two row-diet filters.
      if (filter.includes("project_id.is.null")) return true;
      const statuses = /status\.in\.\(([^)]+)\)/.exec(filter)?.[1]?.split(",") ?? [];
      const cutoff = /updated_at\.gte\.([^,)]+)/.exec(filter)?.[1];
      if (cutoff) {
        return statuses.includes(String(row.status)) && String(row.updated_at) >= cutoff;
      }
      const runIds = /run_id\.in\.\(([^)]+)\)/.exec(filter)?.[1]?.split(",") ?? [];
      if (runIds.length > 0) {
        const olderThan = /updated_at\.lt\.([^,)]+)/.exec(filter)?.[1];
        return statuses.includes(String(row.status)) &&
          runIds.includes(String(row.run_id)) &&
          (!olderThan || String(row.updated_at) < olderThan);
      }
      return true;
    };
    const selectedRows = () => {
      let rows = options.tableRows?.[table] ?? [];
      rows = rows.filter((row) =>
        [...eqFilters].every(([column, value]) => row[column] === value) &&
        [...inFilters].every(([column, values]) => values.includes(row[column])) &&
        orFilters.every((filter) => matchesOrFilter(row, filter))
      );
      if (range) rows = rows.slice(range.from, range.to + 1);
      if (limit !== undefined) rows = rows.slice(0, limit);
      if (selectedColumns === "*") return rows.map((row) => ({ ...row }));
      const names = selectedColumns.split(",").map((column) => column.trim()).filter(Boolean);
      return rows.map((row) => Object.fromEntries(
        names.filter((column) => Object.hasOwn(row, column)).map((column) => [column, row[column]])
      ));
    };
    const result = () => ({
      data: failTables.has(table)
        ? null
        : single
          ? { id: "ws_demo", owner_id: "owner_demo", slug: "northwind" }
          : selectedRows(),
      error: failTables.has(table) ? { message: failTables.get(table) } : null
    });
    const builder: Record<string, unknown> = {
      select: (columns = "*") => {
        selectedColumns = columns;
        record.columns.push(columns);
        return builder;
      },
      eq: (column: string, value: unknown) => {
        eqFilters.set(column, value);
        record.eqFilters.push({ column, value });
        return builder;
      },
      is: () => builder,
      or: (filter: string) => {
        orFilters.push(filter);
        record.orFilters.push(filter);
        return builder;
      },
      gt: () => builder,
      in: (column: string, values: readonly unknown[]) => {
        inFilters.set(column, values);
        record.inFilters.push({ column, values: [...values] });
        return builder;
      },
      order: (column: string, opts?: { ascending?: boolean }) => {
        record.orders.push({ column, ascending: opts?.ascending ?? true });
        return builder;
      },
      limit: (n: number) => {
        limit = n;
        record.limits.push(n);
        return builder;
      },
      range: (from: number, to: number) => {
        range = { from, to };
        record.ranges.push({ from, to });
        return builder;
      },
      maybeSingle: () => {
        single = true;
        return builder;
      },
      abortSignal: (abortSignal: AbortSignal) => {
        record.abortSignals.push(abortSignal);
        signal = abortSignal;
        return builder;
      },
      then: (onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) => {
        options.onQueryStarted?.(table);
        const delayMs = delayTables.get(table);
        if (!delayMs) return Promise.resolve(result()).then(onFulfilled, onRejected);
        return new Promise((resolve, reject) => {
          if (signal?.aborted) {
            reject(new Error("The operation was aborted"));
            return;
          }
          const timer = setTimeout(() => resolve(result()), delayMs);
          signal?.addEventListener("abort", () => {
            clearTimeout(timer);
            reject(new Error("The operation was aborted"));
          }, { once: true });
        }).then(onFulfilled, onRejected);
      }
    };
    return builder;
  }

  const client = { from: (table: string) => makeBuilder(table) } as unknown as SupabaseClient;
  return { client, calls };
}

const TASK_ID = "00000000-0000-4000-8000-000000000101";
const DELEGATION_ID = "00000000-0000-4000-8000-000000000102";
const RUN_ID = "00000000-0000-4000-8000-000000000103";
const INSTRUCTIONS = "Inspect the hydration consumer graph and keep coordination semantics intact.";
const SAFE_CONTEXT = { branch: "fleet/ghc-w0", mode: "executor" };

function hookEventRow(): Record<string, unknown> {
  return {
    id: "00000000-0000-4000-8000-000000000107",
    workspace_id: "ws_demo",
    project_id: "proj_serai",
    scope: "project",
    actor_id: "agent_codex",
    surface: "codex",
    session_id: "session_hydration_budget",
    event_name: "PreToolUse",
    tool_name: "local.read",
    decision: "allow",
    reason: "required hydration completed",
    receipt_id: null,
    approval_id: null,
    payload_hash: null,
    created_at: "2026-08-21T00:00:00.000Z",
    metadata: {}
  };
}

function workflowTaskRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: TASK_ID,
    workspace_id: "ws_demo",
    project_id: "proj_serai",
    owner_id: "owner_demo",
    scope: "project",
    kind: "delegation",
    status: "running",
    title: "Hydration diet lane",
    description: INSTRUCTIONS,
    run_id: RUN_ID,
    schedule_id: null,
    recipe_run_plan_id: null,
    delegation_id: DELEGATION_ID,
    inbound_event_id: null,
    trigger_id: null,
    fan_out_group_id: "00000000-0000-4000-8000-000000000104",
    parent_task_id: null,
    context_snapshot_id: "00000000-0000-4000-8000-000000000105",
    actor_id: "agent_codex",
    assigned_actor_id: "agent_codex",
    assigned_surface: "codex",
    provider_adapter: "codex/gpt-5.6-sol/high",
    target_tool_name: null,
    target_recipe_id: null,
    target_recipe_slug: null,
    target_workflow_id: null,
    approval_id: null,
    receipt_id: null,
    result_receipt_id: "00000000-0000-4000-8000-000000000106",
    idempotency_key: "hydration-diet:workflow-task",
    safe_input: { instructions: INSTRUCTIONS, source: "fleet", context: SAFE_CONTEXT },
    safe_result: { summary: "still visible to task watch", evidenceRefs: ["hydration-degrade.test.ts"] },
    source_receipt_ids: [],
    lane_claims: ["packages/core/src/supabase/**"],
    version: 2,
    claimed_by_actor_id: "agent_codex",
    claim_token: "claim-token",
    claim_lease_expires_at: "2026-08-01T00:00:00.000Z",
    created_at: "2026-07-31T12:00:00.000Z",
    updated_at: "2026-07-31T12:30:00.000Z",
    started_at: "2026-07-31T12:05:00.000Z",
    completed_at: null,
    cancelled_at: null,
    cancel_reason: null,
    error: null,
    metadata: { fleet: { laneRole: "executor", readOnly: false } },
    ...overrides
  };
}

function delegationRecordRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: DELEGATION_ID,
    workspace_id: "ws_demo",
    project_id: "proj_serai",
    owner_id: "owner_demo",
    scope: "project",
    task_id: TASK_ID,
    run_id: RUN_ID,
    fan_out_group_id: "00000000-0000-4000-8000-000000000104",
    parent_task_id: null,
    context_snapshot_id: "00000000-0000-4000-8000-000000000105",
    actor_id: "agent_codex",
    assigned_actor_id: "agent_codex",
    assigned_surface: "codex",
    provider_adapter: "codex/gpt-5.6-sol/high",
    target_tool_name: null,
    target_recipe_id: null,
    target_workflow_id: null,
    status: "running",
    approval_id: null,
    receipt_id: null,
    result_receipt_id: null,
    instructions: INSTRUCTIONS,
    safe_context: SAFE_CONTEXT,
    lane_claims: ["packages/core/src/supabase/**"],
    created_at: "2026-07-31T12:00:00.000Z",
    updated_at: "2026-07-31T12:30:00.000Z",
    completed_at: null,
    metadata: { fleet: { laneRole: "executor", readOnly: false } },
    ...overrides
  };
}

function runRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: RUN_ID,
    workspace_id: "ws_demo",
    project_id: "proj_serai",
    owner_id: "owner_demo",
    scope: "project",
    actor_id: "agent_codex",
    surface: "codex",
    status: "running",
    title: "Hydration diet run",
    task: INSTRUCTIONS,
    safe_summary: {},
    source_receipt_ids: [],
    started_at: "2026-07-20T00:00:00.000Z",
    updated_at: "2026-07-31T12:30:00.000Z",
    metadata: {},
    ...overrides
  };
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

function createStoreSeedWithDocument() {
  const seed = createDemoDataset();
  const document: DocumentRecord = {
    id: "doc_hydration_degrade",
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    sourceUri: "serai://test/hydration-degrade.md",
    path: "notes/hydration-degrade.md",
    title: "Hydration Degrade",
    mimeType: "text/markdown",
    kind: "markdown",
    status: "active",
    currentRevisionId: "doc_rev_hydration_degrade",
    currentVersion: 1,
    contentHash: "hash_hydration_degrade",
    metadata: {},
    createdBy: "agent_codex",
    updatedBy: "agent_codex",
    createdAt: "2026-06-18T00:00:00.000Z",
    updatedAt: "2026-06-18T00:00:00.000Z"
  };
  const revision: DocumentRevision = {
    id: document.currentRevisionId,
    workspaceId: document.workspaceId,
    projectId: document.projectId,
    scope: document.scope,
    documentId: document.id,
    version: 1,
    operation: "create",
    actorId: "agent_codex",
    sourceUri: document.sourceUri,
    path: document.path,
    title: document.title,
    mimeType: document.mimeType,
    kind: document.kind,
    extractionMode: "plain-text",
    content: "# Hydration Degrade\n",
    contentHash: document.contentHash,
    byteLength: 20,
    metadata: {},
    createdAt: document.createdAt
  };
  seed.documents.push(document);
  seed.documentRevisions.push(revision);
  return seed;
}

describe("isTransientHydrationError", () => {
  it.each([
    ["live timeout", "TimeoutError: The operation was aborted due to timeout"],
    ["wrapped select timeout", "run_events select failed: TimeoutError: The operation was aborted due to timeout"],
    ["fetch failure", "fetch failed"],
    ["connection reset", "ECONNRESET"],
    ["service unavailable", "503 Service Unavailable"],
    ["recorder unavailable", "document_revisions select failed: document_revisions unavailable"],
    ["connection pressure", "too many connections"],
    ["error instance", new Error("statement timeout while selecting document_revisions")],
    ["plain object message", { message: "request aborted due to timeout" }]
  ])("returns true for transient backend errors: %s", (_name, error) => {
    expect(isTransientHydrationError(error)).toBe(true);
  });

  it.each([
    ["missing column", "column tool_call_receipts.created_at does not exist"],
    ["missing relation", 'relation "x" does not exist'],
    ["permission", "permission denied"],
    ["syntax", "syntax error at or near"],
    ["empty", ""],
    ["null", null],
    ["undefined", undefined]
  ])("returns false for non-transient errors: %s", (_name, error) => {
    expect(isTransientHydrationError(error)).toBe(false);
  });
});

describe("isMissingSchemaError", () => {
  it.each([
    { code: "PGRST205", message: "missing table" },
    { code: "22P02", message: 'invalid input value for enum skill_attribution_evidence_class: "hint_offer"' },
    { code: "42883", message: "function public.new_projection() does not exist" },
    new Error("skill_forge_observation_window_projections select failed: Could not find the table 'public.skill_forge_observation_window_projections' in the schema cache"),
    new Error('relation "public.skill_forge_observation_window_projections" does not exist')
  ])("recognizes a missing optional projection from codes or wrapped schema messages", (error) => {
    expect(isMissingSchemaError(error)).toBe(true);
  });

  it.each([
    new Error("task does not exist"),
    { code: "42501", message: "permission denied" },
    { code: "42501", message: "relation x does not exist" },
    { code: "22P02", message: 'invalid input syntax for type uuid: "bad-id"' },
    { code: "42883", message: "operator does not exist: uuid = integer" }
  ])("keeps unrelated failures outside schema degradation", (error) => {
    expect(isMissingSchemaError(error)).toBe(false);
  });
});

describe("SupabaseHubStore.refresh() hydration degrade", () => {
  it("does not mark a full kernel sessions page as a degraded task-note hydration", async () => {
    vi.stubEnv("SERAI_REFRESH_ROW_WINDOW_SESSIONS", "1");
    const { client } = makeRefreshRecorder({
      tableRows: { sessions: [{
        id: "session_test", workspace_id: "ws_demo", agent_id: "agent_codex",
        created_at: "2026-09-01T00:00:00.000Z", updated_at: "2026-09-01T00:00:00.000Z"
      }] }
    });
    const store = new SupabaseHubStore(createDemoDataset(), {
      url: "http://127.0.0.1:1",
      serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
      client
    });

    await store.refresh({ workspaceId: "ws_demo" }, {
      sections: ["kernel"], requiredSections: ["kernel"], degradeOnError: true
    });

    expect(store.lastHydrationDegrade).toBeUndefined();
    expect(getDatasetHydrationDiagnostics(store.snapshot())?.tables.find((status) => status.table === "sessions"))
      .toMatchObject({ status: "windowed", countsAsSaturation: false });
  });

  it("keeps the identity capability outcome measurable after a healthy kernel and host refresh", async () => {
    // The scoped workspace is read as a limit-1 point lookup, so the store stamps it
    // "windowed" (1 of 1) and excludes it from saturation. That is the complete answer for
    // the owner join; it must not withhold the identity outcome as a truncated table.
    const { client } = makeRefreshRecorder({
      tableRows: {
        workspaces: [{
          id: "ws_demo", owner_id: "owner_demo", slug: "northwind", name: "Northwind",
          created_at: "2026-08-01T00:00:00.000Z", updated_at: "2026-08-01T00:00:00.000Z"
        }],
        agent_identities: [{
          id: "agent_codex", workspace_id: "ws_demo", project_id: "proj_serai", owner_id: "owner_demo",
          surface: "codex", label: "codex", runtime_family: "codex", connection_mode: "mcp",
          capabilities: [], display_name: "Codex", metadata: {}
        }],
        hook_events: [hookEventRow()]
      }
    });
    const store = new SupabaseHubStore(createDemoDataset(), {
      url: "http://127.0.0.1:1",
      serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
      client
    });

    const snapshot = await store.refresh({ workspaceId: "ws_demo", projectId: "proj_serai" }, {
      sections: ["kernel", "host"], requiredSections: ["kernel", "host"]
    });

    expect(store.lastHydrationDegrade).toBeUndefined();
    expect(getDatasetHydrationDiagnostics(snapshot)?.tables.find((status) => status.table === "workspaces"))
      .toMatchObject({ status: "windowed", returned: 1, window: 1, countsAsSaturation: false });
    const identity = computeCapabilityOutcomes(snapshot, { workspaceId: "ws_demo", projectId: "proj_serai" }, {
      now: "2026-08-21T01:00:00.000Z"
    }).find((outcome) => outcome.capability === "identity_security");
    expect(identity).toMatchObject({
      coverage: "retained_snapshot", successCount: 1, failureCount: 0, sampleCount: 1, successRate: 1
    });
    expect(identity?.measurementGaps.map((gap) => gap.code)).not.toContain("incomplete_hydration");
  });

  it("uses explicit columns and deterministic bounds for the final four hydration diets", async () => {
    vi.stubEnv("SERAI_REFRESH_ROW_WINDOW", "17");
    const { client, calls } = makeRefreshRecorder();
    const store = new SupabaseHubStore(createDemoDataset(), {
      url: "http://127.0.0.1:1",
      serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
      client
    });

    await store.refresh({ workspaceId: "ws_demo", projectId: "proj_serai" }, {
      sections: ["skillUsage", "metrics", "executionControl"],
      requiredSections: ["skillUsage", "metrics", "executionControl"]
    });

    expect(calls.get("workflow_schedules")?.columns).toEqual([WORKFLOW_SCHEDULE_HYDRATION_COLUMNS]);
    expect(calls.get("delegation_messages")?.columns).toEqual([DELEGATION_MESSAGE_HYDRATION_COLUMNS]);
    expect(calls.get("skill_attribution_events")?.columns).toEqual([SKILL_ATTRIBUTION_EVENT_HYDRATION_COLUMNS]);
    expect(calls.get("skill_attribution_events")?.orders).toContainEqual({ column: "occurred_at", ascending: false });
    expect(calls.get("skill_attribution_events")?.limits).toEqual([17]);
    expect(calls.get("bench_latency_spans")?.columns).toEqual([BENCH_LATENCY_SPAN_HYDRATION_COLUMNS]);
    expect(calls.get("bench_latency_spans")?.orders).toContainEqual({ column: "at", ascending: false });
    expect(calls.get("bench_latency_spans")?.limits).toEqual([17]);
  });

  it("hydrates executionControl with explicit diet projections and reconstructs duplicate delegation payloads", async () => {
    const seed = createDemoDataset();
    const { client, calls } = makeRefreshRecorder({
      tableRows: {
        workflow_tasks: [workflowTaskRow()],
        delegation_records: [delegationRecordRow()]
      }
    });
    const store = new SupabaseHubStore(seed, {
      url: "http://127.0.0.1:1",
      serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
      client
    });

    const dataset = await store.refresh({ workspaceId: "ws_demo", projectId: "proj_serai" }, {
      sections: ["executionControl"],
      requiredSections: ["executionControl"]
    });

    const taskColumns = new Set(
      (calls.get("workflow_tasks")?.columns ?? []).flatMap((columns) => columns.split(",").map((column) => column.trim()))
    );
    expect(taskColumns).not.toContain("*");
    expect([...taskColumns]).toEqual(expect.arrayContaining([
      "status", "description", "idempotency_key", "safe_input", "safe_result", "lane_claims", "claimed_by_actor_id",
      "claim_token", "claim_lease_expires_at", "created_at", "updated_at"
    ]));

    const delegationColumns = new Set(
      (calls.get("delegation_records")?.columns ?? []).flatMap((columns) => columns.split(",").map((column) => column.trim()))
    );
    expect(delegationColumns).not.toContain("*");
    expect(delegationColumns).not.toContain("instructions");
    expect(delegationColumns).not.toContain("safe_context");
    expect([...delegationColumns]).toEqual(expect.arrayContaining([
      "task_id", "status", "assigned_actor_id", "lane_claims", "created_at", "updated_at"
    ]));

    const task = dataset.workflowTasks.find((item) => item.id === TASK_ID);
    const delegation = dataset.delegationRecords.find((item) => item.id === DELEGATION_ID);
    expect(task).toMatchObject({
      description: INSTRUCTIONS,
      safeInput: { instructions: INSTRUCTIONS, context: SAFE_CONTEXT },
      safeResult: { summary: "still visible to task watch" },
      claimedByActorId: "agent_codex",
      claimToken: "claim-token"
    });
    expect(delegation).toMatchObject({ instructions: INSTRUCTIONS, safeContext: SAFE_CONTEXT });
  });

  it("hydrates all actionable tasks, recent settled tasks, and old settled children of open runs", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-31T12:00:00.000Z"));
    const openRunId = "00000000-0000-4000-8000-000000000201";
    const rows = [
      workflowTaskRow({
        id: "00000000-0000-4000-8000-000000000202",
        run_id: null,
        status: "waiting_agent",
        updated_at: "2026-01-01T00:00:00.000Z"
      }),
      workflowTaskRow({
        id: "00000000-0000-4000-8000-000000000203",
        run_id: null,
        status: "blocked",
        updated_at: "2026-01-01T00:00:00.000Z"
      }),
      workflowTaskRow({
        id: "00000000-0000-4000-8000-000000000204",
        run_id: null,
        status: "succeeded",
        updated_at: "2026-07-30T12:00:00.000Z"
      }),
      workflowTaskRow({
        id: "00000000-0000-4000-8000-000000000205",
        run_id: null,
        status: "cancelled",
        updated_at: "2026-07-20T12:00:00.000Z"
      }),
      workflowTaskRow({
        id: "00000000-0000-4000-8000-000000000206",
        run_id: openRunId,
        status: "failed",
        updated_at: "2026-07-20T12:00:00.000Z"
      })
    ];
    const { client, calls } = makeRefreshRecorder({
      tableRows: {
        runs: [runRow({ id: openRunId, status: "running" })],
        workflow_tasks: rows
      }
    });
    const store = new SupabaseHubStore(createDemoDataset(), {
      url: "http://127.0.0.1:1",
      serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
      client
    });

    const dataset = await store.refresh({ workspaceId: "ws_demo", projectId: "proj_serai" }, {
      sections: ["executionControl"],
      requiredSections: ["executionControl"]
    });

    expect(dataset.workflowTasks.map((task) => task.id).sort()).toEqual([
      "00000000-0000-4000-8000-000000000202",
      "00000000-0000-4000-8000-000000000203",
      "00000000-0000-4000-8000-000000000204",
      "00000000-0000-4000-8000-000000000206"
    ]);
    expect(calls.get("workflow_tasks")?.orFilters).toContain(
      "and(status.in.(cancelled,succeeded,failed),updated_at.gte.2026-07-29T12:00:00.000Z)"
    );
    expect(calls.get("workflow_tasks")?.orFilters).toContain(
      `and(status.in.(cancelled,succeeded,failed),run_id.in.(${openRunId}),updated_at.lt.2026-07-29T12:00:00.000Z)`
    );
  });

  it("uses SERAI_EXECUTION_CONTROL_TERMINAL_WINDOW_MS to change the frozen cutoff", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-31T12:00:00.000Z"));
    const settled = workflowTaskRow({
      run_id: null,
      status: "succeeded",
      updated_at: "2026-07-31T10:00:00.000Z"
    });
    const hydrate = async () => {
      const { client, calls } = makeRefreshRecorder({ tableRows: { workflow_tasks: [settled] } });
      const store = new SupabaseHubStore(createDemoDataset(), {
        url: "http://127.0.0.1:1",
        serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
        client
      });
      const dataset = await store.refresh({ workspaceId: "ws_demo", projectId: "proj_serai" }, {
        sections: ["executionControl"],
        requiredSections: ["executionControl"]
      });
      return { dataset, calls };
    };

    const defaultWindow = await hydrate();
    expect(defaultWindow.dataset.workflowTasks.some((task) => task.id === TASK_ID)).toBe(true);
    expect(defaultWindow.calls.get("workflow_tasks")?.orFilters).toContain(
      "and(status.in.(cancelled,succeeded,failed),updated_at.gte.2026-07-29T12:00:00.000Z)"
    );

    vi.stubEnv("SERAI_EXECUTION_CONTROL_TERMINAL_WINDOW_MS", String(60 * 60 * 1000));
    const overriddenWindow = await hydrate();
    expect(overriddenWindow.dataset.workflowTasks.some((task) => task.id === TASK_ID)).toBe(false);
    expect(overriddenWindow.calls.get("workflow_tasks")?.orFilters).toContain(
      "and(status.in.(cancelled,succeeded,failed),updated_at.gte.2026-07-31T11:00:00.000Z)"
    );
  });

  it("withholds the scheduled-task outcome for a window older than the settled-task read floor", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-31T12:00:00.000Z"));
    const now = "2026-07-31T12:00:00.000Z";
    const hoursAgo = (hours: number) => new Date(Date.parse(now) - hours * 60 * 60 * 1000).toISOString();
    const scheduled = (suffix: string, status: string, at: string) => workflowTaskRow({
      id: `00000000-0000-4000-8000-0000000003${suffix}`, kind: "scheduled-run", status, run_id: null,
      delegation_id: null, created_at: at, updated_at: at, started_at: at, completed_at: at
    });
    // One success inside the 48h read floor; three failures inside the 7d window and outside it.
    const rows = [
      scheduled("01", "succeeded", hoursAgo(25)),
      scheduled("02", "failed", hoursAgo(72)),
      scheduled("03", "failed", hoursAgo(96)),
      scheduled("04", "failed", hoursAgo(120))
    ];
    const scope = { workspaceId: "ws_demo", projectId: "proj_serai" };
    const refreshed = async () => {
      const { client } = makeRefreshRecorder({ tableRows: { workflow_tasks: rows } });
      const seed = createDemoDataset();
      const retainedProject = seed.projects.find((project) => project.id === scope.projectId)!;
      const store = new SupabaseHubStore(seed, {
        url: "http://127.0.0.1:1", serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx", client
      });
      const snapshot = await store.refresh(scope, { sections: ["executionControl"], requiredSections: ["executionControl"] });
      expect(store.lastHydrationDegrade).toBeUndefined();
      snapshot.projects = [retainedProject];
      return snapshot;
    };
    const schedule = (snapshot: HubDataset, windowDays: number) =>
      computeCapabilityOutcomes(snapshot, scope, { now, windowDays }).find((outcome) => outcome.capability === "operations_schedule")!;

    const snapshot = await refreshed();
    // The store read exactly what its floor allows, and stamps the table complete.
    expect(snapshot.workflowTasks.filter((task) => task.kind === "scheduled-run").map((task) => task.status)).toEqual(["succeeded"]);
    expect(getDatasetHydrationDiagnostics(snapshot)?.tables.filter((status) => status.table === "workflow_tasks")
      .every((status) => status.status === "complete" || status.status === "empty")).toBe(true);

    const week = schedule(snapshot, 7);
    expect(week).toMatchObject({
      coverage: "known_partial", successCount: null, failureCount: null, sampleCount: null, successRate: null,
      observed: { successCount: 1, failureCount: 0, sampleCount: 1 }
    });
    expect(week.measurementGaps[0]).toMatchObject({
      code: "scheduled_task_retention_exceeded",
      reason: expect.stringMatching(/requested 7d.*starts before the hydrated settled-task cutoff 2026-07-29T12:00:00.000Z/)
    });

    // Negative control: a window the read does cover keeps its counts and rate.
    expect(schedule(snapshot, 2)).toMatchObject({
      coverage: "retained_snapshot", successCount: 1, failureCount: 0, sampleCount: 1, successRate: 1
    });

    // A historical two-day window starts before the selector's July 29 cutoff even though its
    // duration equals the retention duration. The omitted failure must not become a frozen 100%.
    const historical = computeCapabilityOutcomes(snapshot, scope, {
      now: "2026-07-30T12:00:00.000Z", windowDays: 2
    }).find((outcome) => outcome.capability === "operations_schedule")!;
    expect(historical).toMatchObject({
      coverage: "known_partial", successCount: null, failureCount: null, sampleCount: null, successRate: null,
      observed: { successCount: 1, failureCount: 0, sampleCount: 1 }
    });
    expect(historical.measurementGaps).toContainEqual(expect.objectContaining({
      code: "scheduled_task_retention_exceeded",
      reason: expect.stringContaining("2026-07-29T12:00:00.000Z")
    }));
    const historicalBatch = buildMetricSnapshotBatch({ snapshot: () => snapshot }, scope, {
      now: "2026-07-30T12:00:00.000Z", windowDays: 2
    });
    expect(historicalBatch.rows.some((row) => row.metricKey === "capability.operations_schedule.success_rate")).toBe(false);

    // With the floor raised past the window the same refresh reads all four and reports 1 of 4.
    vi.stubEnv("SERAI_EXECUTION_CONTROL_TERMINAL_WINDOW_MS", String(8 * 24 * 60 * 60 * 1000));
    const extendedSnapshot = await refreshed();
    expect(schedule(extendedSnapshot, 7)).toMatchObject({
      coverage: "retained_snapshot", successCount: 1, failureCount: 3, sampleCount: 4, successRate: 0.25
    });
    expect(computeCapabilityOutcomes(extendedSnapshot, scope, {
      now: "2026-07-30T12:00:00.000Z", windowDays: 2
    }).find((outcome) => outcome.capability === "operations_schedule")).toMatchObject({
      coverage: "retained_snapshot", successCount: 1, failureCount: 1, sampleCount: 2, successRate: 0.5
    });
  });

  it.each(["direct", "prepared"] as const)("uses the exact delegation selector cutoff after a %s refresh", async (refreshKind) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-31T12:00:00.000Z"));
    const scope = { workspaceId: "ws_demo", projectId: "proj_serai" };
    const delegation = (suffix: string, status: string, at: string) => delegationRecordRow({
      id: `00000000-0000-4000-8000-0000000004${suffix}`,
      task_id: `00000000-0000-4000-8000-0000000005${suffix}`,
      status,
      created_at: at,
      updated_at: at,
      completed_at: at
    });
    const rows = [
      delegation("01", "failed", "2026-07-22T12:00:00.000Z"),
      delegation("02", "succeeded", "2026-07-27T12:00:00.000Z")
    ];
    const refresh = async () => {
      const { client } = makeRefreshRecorder({ tableRows: { delegation_records: rows } });
      const seed = createDemoDataset();
      const retainedProject = seed.projects.find((project) => project.id === scope.projectId)!;
      const store = new SupabaseHubStore(seed, {
        url: "http://127.0.0.1:1", serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx", client
      });
      if (refreshKind === "prepared") {
        store.commitRefresh(await store.prepareRefresh(scope, { sections: ["executionControl"], requiredSections: ["executionControl"] }));
      } else {
        await store.refresh(scope, { sections: ["executionControl"], requiredSections: ["executionControl"] });
      }
      // Snapshot publication requires the same retained project scope as the outcome assertion.
      store.snapshot().projects = [retainedProject];
      return store.snapshot();
    };
    const outcome = (snapshot: HubDataset) => computeCapabilityOutcomes(snapshot, scope, {
      now: "2026-07-28T12:00:00.000Z", windowDays: 7
    }).find((item) => item.capability === "delegation")!;

    const snapshot = await refresh();
    expect(outcome(snapshot)).toMatchObject({
      coverage: "known_partial", successCount: null, failureCount: null, sampleCount: null, successRate: null,
      observed: { successCount: 1, failureCount: 0, sampleCount: 1 }
    });
    expect(outcome(snapshot).measurementGaps).toContainEqual(expect.objectContaining({
      code: "delegation_retention_exceeded",
      reason: expect.stringContaining("2026-07-24T12:00:00.000Z")
    }));
    const batch = buildMetricSnapshotBatch({ snapshot: () => snapshot }, scope, {
      now: "2026-07-28T12:00:00.000Z", windowDays: 7
    });
    expect(batch.rows.some((row) => row.metricKey === "capability.delegation.success_rate")).toBe(false);

    vi.stubEnv("SERAI_EXECUTION_CONTROL_TERMINAL_WINDOW_MS", String(10 * 24 * 60 * 60 * 1000));
    expect(outcome(await refresh())).toMatchObject({
      coverage: "retained_snapshot", successCount: 1, failureCount: 1, sampleCount: 2, successRate: 0.5
    });
  });

  it("carries the settled-task read floor through a prepared refresh", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-31T12:00:00.000Z"));
    const { client } = makeRefreshRecorder({
      tableRows: {
        workflow_tasks: [workflowTaskRow({
          kind: "scheduled-run", status: "succeeded", run_id: null, delegation_id: null,
          updated_at: "2026-07-31T11:00:00.000Z", completed_at: "2026-07-31T11:00:00.000Z"
        })]
      }
    });
    const store = new SupabaseHubStore(createDemoDataset(), {
      url: "http://127.0.0.1:1", serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx", client
    });
    const scope = { workspaceId: "ws_demo", projectId: "proj_serai" };
    store.commitRefresh(await store.prepareRefresh(scope, { sections: ["executionControl"], requiredSections: ["executionControl"] }));
    const schedule = computeCapabilityOutcomes(store.snapshot(), scope, { now: "2026-07-31T12:00:00.000Z", windowDays: 7 })
      .find((outcome) => outcome.capability === "operations_schedule")!;
    expect(schedule).toMatchObject({ coverage: "known_partial", successRate: null, observed: { successCount: 1 } });
    expect(schedule.measurementGaps.map((gap) => gap.code)).toContain("scheduled_task_retention_exceeded");

    const historical = computeCapabilityOutcomes(store.snapshot(), scope, {
      now: "2026-07-30T12:00:00.000Z", windowDays: 2
    }).find((outcome) => outcome.capability === "operations_schedule")!;
    expect(historical).toMatchObject({ coverage: "known_partial", successRate: null });
  });

  it("keeps authoritative point reads on full rows with payload fields intact", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-31T12:00:00.000Z"));
    const seed = createDemoDataset();
    const { client, calls } = makeRefreshRecorder({
      tableRows: {
        workflow_tasks: [workflowTaskRow({
          run_id: null,
          status: "succeeded",
          updated_at: "2026-07-20T12:00:00.000Z"
        })],
        delegation_records: [delegationRecordRow()]
      }
    });
    const store = new SupabaseHubStore(seed, {
      url: "http://127.0.0.1:1",
      serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
      client
    });

    const snapshot = await store.refresh({ workspaceId: "ws_demo", projectId: "proj_serai" }, {
      sections: ["executionControl"],
      requiredSections: ["executionControl"]
    });
    expect(snapshot.workflowTasks.some((task) => task.id === TASK_ID)).toBe(false);

    const result = await store.readWorkflowTaskPoint({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      taskId: TASK_ID
    });

    expect(result).toMatchObject({
      state: "found",
      value: {
        task: { description: INSTRUCTIONS, safeInput: { context: SAFE_CONTEXT } },
        delegation: { instructions: INSTRUCTIONS, safeContext: SAFE_CONTEXT }
      }
    });
    expect(calls.get("workflow_tasks")?.columns).toContain("*");
    expect(calls.get("delegation_records")?.columns).toContain("*");
  });

  it("names the facet, table, configured timeout budget, and elapsed time on select aborts", async () => {
    const seed = createDemoDataset();
    vi.stubEnv("SERAI_SUPABASE_TIMEOUT_MS", "1234");
    const { client } = makeRefreshRecorder({
      failTables: { workflow_tasks: "TimeoutError: The operation was aborted due to timeout" }
    });
    const store = new SupabaseHubStore(seed, {
      url: "http://127.0.0.1:1",
      serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
      client
    });

    let caught: unknown;
    try {
      await store.refresh({ workspaceId: "ws_demo", projectId: "proj_serai" }, {
        sections: ["executionControl"],
        requiredSections: ["executionControl"]
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toMatchObject({
      code: "store_hydration_failed",
      facet: "executionControl",
      table: "workflow_tasks"
    });
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toMatch(/configured Supabase timeout budget 1234ms/);
    expect((caught as Error).message).toMatch(/query-timeout won during query after \d+ms/);
    expect(caught).toMatchObject({
      deadline: {
        winner: "query-timeout",
        phase: "query",
        configuredDeadlineMs: 1234
      }
    });
  });

  it("degrades transient non-required facet failures without wiping the previous facet snapshot", async () => {
    const seed = createStoreSeedWithDocument();
    const { client, calls } = makeRefreshRecorder({
      failTables: {
        document_revisions: "TimeoutError: The operation was aborted due to timeout"
      }
    });
    const store = new SupabaseHubStore(seed, {
      url: "http://127.0.0.1:1",
      serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
      client
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    try {
      const dataset = await store.refresh({ workspaceId: "ws_demo" }, {
        degradeOnError: true,
        requiredSections: ["kernel", "governance", "execution", "capabilities", "host"]
      });

      expect(calls.get("document_revisions"), "the failing table was attempted").toBeDefined();
      expect(dataset.documents).toHaveLength(seed.documents.length);
      expect(dataset.documentRevisions).toHaveLength(seed.documentRevisions.length);
      expect(store.lastHydrationDegrade?.facets).toContain("documents");
      expect(store.lastHydrationDegrade?.at).toEqual(expect.any(String));
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("refresh degraded for documents/document_revisions"));
    } finally {
      warn.mockRestore();
    }
  });

  it("falls back to observations when the optional Forge projection view is absent", async () => {
    const seed = createDemoDataset();
    const fallbackRow = {
      id: "00000000-0000-4000-8000-000000000108",
      workspace_id: "ws_demo",
      project_id: "proj_serai",
      scope: "project",
      source_observation_id: null,
      actor_id: "agent_codex",
      session_id: null,
      session_ref: "session_projection_fallback",
      session_ref_kind: "opaque",
      surface: "codex",
      event_name: "Stop",
      workflow_fingerprint: "projection-fallback",
      correction_hash: null,
      summary: "Fallback observation remains available while projection migrations catch up.",
      signal_kinds: ["workflow_success"],
      source_receipt_ids: [],
      embedding: null,
      embedding_provenance: null,
      mint_input_hash: null,
      created_at: "2026-09-18T00:00:00.000Z",
      metadata: {}
    };
    const { client, calls } = makeRefreshRecorder({
      failTables: {
        skill_forge_observation_window_projections:
          "Could not find the table 'public.skill_forge_observation_window_projections' in the schema cache"
      },
      tableRows: {
        skill_forge_observations: [fallbackRow]
      }
    });
    const store = new SupabaseHubStore(seed, {
      url: "http://127.0.0.1:1",
      serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
      client
    });

    await store.refresh({ workspaceId: "ws_demo" }, {
      sections: ["kernel", "skillForgeObservationWindow"],
      requiredSections: ["kernel"],
      degradeOnError: true,
      quietDegrade: true
    });

    expect(calls.has("skill_forge_observation_window_projections")).toBe(true);
    expect(calls.has("skill_forge_observations")).toBe(true);
    expect(store.lastHydrationDegrade).toBeUndefined();
    expect(store.snapshot().skillForgeObservations).toEqual([
      expect.objectContaining({
        id: fallbackRow.id,
        sessionId: fallbackRow.session_ref,
        summary: fallbackRow.summary
      })
    ]);

    const requiredStore = new SupabaseHubStore(createDemoDataset(), {
      url: "http://127.0.0.1:1",
      serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
      client
    });
    await expect(requiredStore.refresh({ workspaceId: "ws_demo" }, {
      sections: ["kernel", "skillForgeObservationWindow"],
      requiredSections: ["kernel", "skillForgeObservationWindow"],
      degradeOnError: true,
      quietDegrade: true
    })).resolves.toEqual(expect.objectContaining({
      skillForgeObservations: [expect.objectContaining({ id: fallbackRow.id })]
    }));

    const full = makeRefreshRecorder({
      failTables: {
        skill_forge_observation_projections:
          "Could not find the table 'public.skill_forge_observation_projections' in the schema cache"
      },
      tableRows: { skill_forge_observations: [fallbackRow] }
    });
    const fullStore = new SupabaseHubStore(createDemoDataset(), {
      url: "http://127.0.0.1:1",
      serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
      client: full.client
    });
    await expect(fullStore.refresh({ workspaceId: "ws_demo" }, {
      sections: ["kernel", "skillForgeObservations"],
      requiredSections: ["kernel", "skillForgeObservations"],
      degradeOnError: true,
      quietDegrade: true
    })).resolves.toEqual(expect.objectContaining({
      skillForgeObservations: [expect.objectContaining({ id: fallbackRow.id })]
    }));
    expect(full.calls.has("skill_forge_observation_projections")).toBe(true);
    expect(full.calls.has("skill_forge_observations")).toBe(true);
  });

  describe("Forge projection fallback boundary", () => {
    const WINDOW_VIEW = "skill_forge_observation_window_projections";
    const serviceRoleKey = ["sk", "FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx"].join("-");
    const baseRow = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
      id: "00000000-0000-4000-8000-000000000201",
      workspace_id: "ws_demo",
      project_id: "proj_serai",
      scope: "project",
      source_observation_id: null,
      actor_id: "agent_codex",
      session_id: null,
      session_ref: "session_fallback_boundary",
      session_ref_kind: "opaque",
      surface: "codex",
      event_name: "Stop",
      workflow_fingerprint: "fallback-boundary",
      correction_hash: null,
      summary: "Base-table row read only when the projection relation is absent.",
      signal_kinds: ["workflow_success"],
      source_receipt_ids: [],
      embedding: null,
      embedding_provenance: null,
      mint_input_hash: null,
      created_at: "2026-09-18T00:00:00.000Z",
      metadata: {},
      ...overrides
    });
    type WindowSection = "kernel" | "skillForgeObservationWindow";
    const windowOptions = (required: boolean) => {
      const sections: WindowSection[] = ["kernel", "skillForgeObservationWindow"];
      const requiredSections: WindowSection[] = required ? ["kernel", "skillForgeObservationWindow"] : ["kernel"];
      return { sections, requiredSections, degradeOnError: true, quietDegrade: true };
    };

    it.each([
      ["a timeout", "TimeoutError: The operation was aborted due to timeout"],
      ["a missing envelope function", "function public.skill_forge_observation_projection_envelope(uuid) does not exist"],
      ["a missing function in the schema cache", "Could not find the function public.skill_forge_observation_projection_envelope(observation_id) in the schema cache"],
      ["a missing column on the view", `column ${WINDOW_VIEW}.projection_codec does not exist`],
      ["a permission refusal", `permission denied for view ${WINDOW_VIEW}`],
      ["a different absent relation", `relation "public.skill_forge_observation_deliveries" does not exist`]
    ])("does not read the base table when the projection read fails with %s", async (_label, message) => {
      const seed = createDemoDataset();
      const optional = makeRefreshRecorder({
        failTables: { [WINDOW_VIEW]: message },
        tableRows: { skill_forge_observations: [baseRow()] }
      });
      const store = new SupabaseHubStore(seed, { url: "http://127.0.0.1:1", serviceRoleKey, client: optional.client });
      // Whether the optional facet degrades or the refresh is refused depends on the error class;
      // the invariant here is that neither outcome reaches for the base table.
      await store.refresh({ workspaceId: "ws_demo" }, windowOptions(false)).catch(() => undefined);
      expect(optional.calls.has(WINDOW_VIEW)).toBe(true);
      expect(optional.calls.has("skill_forge_observations")).toBe(false);
      expect(store.snapshot().skillForgeObservations).toEqual(seed.skillForgeObservations);

      const required = makeRefreshRecorder({
        failTables: { [WINDOW_VIEW]: message },
        tableRows: { skill_forge_observations: [baseRow()] }
      });
      const requiredStore = new SupabaseHubStore(createDemoDataset(), {
        url: "http://127.0.0.1:1", serviceRoleKey, client: required.client
      });
      await expect(requiredStore.refresh({ workspaceId: "ws_demo" }, windowOptions(true))).rejects.toMatchObject({
        code: "store_hydration_failed",
        facet: "skillForgeObservationWindow"
      });
      expect(required.calls.has("skill_forge_observations")).toBe(false);
    });

    it("falls back on the Postgres spelling of an absent projection relation", async () => {
      const { client, calls } = makeRefreshRecorder({
        failTables: { [WINDOW_VIEW]: `relation "public.${WINDOW_VIEW}" does not exist` },
        tableRows: { skill_forge_observations: [baseRow()] }
      });
      const store = new SupabaseHubStore(createDemoDataset(), { url: "http://127.0.0.1:1", serviceRoleKey, client });
      await store.refresh({ workspaceId: "ws_demo" }, windowOptions(true));
      expect(calls.has("skill_forge_observations")).toBe(true);
      expect(store.snapshot().skillForgeObservations.map((observation) => observation.id)).toEqual([baseRow().id]);
    });

    it("reads the base table with exactly the scope, order and bounds of the projection read", async () => {
      const foreign = baseRow({
        id: "00000000-0000-4000-8000-000000000202",
        workspace_id: "ws_other",
        project_id: "proj_other",
        session_ref: "session_foreign"
      });
      const { client, calls } = makeRefreshRecorder({
        failTables: { [WINDOW_VIEW]: `Could not find the table 'public.${WINDOW_VIEW}' in the schema cache` },
        tableRows: { skill_forge_observations: [baseRow(), foreign] }
      });
      const store = new SupabaseHubStore(createDemoDataset(), { url: "http://127.0.0.1:1", serviceRoleKey, client });
      await store.refresh({ workspaceId: "ws_demo", projectId: "proj_serai" }, windowOptions(true));

      const projection = calls.get(WINDOW_VIEW)!;
      const fallback = calls.get("skill_forge_observations")!;
      expect(fallback.eqFilters).toEqual(projection.eqFilters);
      expect(fallback.eqFilters).toContainEqual({ column: "workspace_id", value: "ws_demo" });
      expect(fallback.orFilters).toEqual(projection.orFilters);
      // The recorder stubs scope resolution, so pin the project filter by shape, not by id.
      expect(fallback.orFilters.some((filter) => /^project_id\.is\.null,project_id\.eq\..+/.test(filter))).toBe(true);
      expect(fallback.orders).toEqual(projection.orders);
      expect(fallback.limits).toEqual(projection.limits);
      expect(fallback.limits.length).toBeGreaterThan(0);
      expect(fallback.ranges).toEqual([]);
      expect(store.snapshot().skillForgeObservations.map((observation) => observation.id)).toEqual([baseRow().id]);
      expect(getDatasetHydrationDiagnostics(store.snapshot())?.tables.find((status) => status.table === WINDOW_VIEW))
        .toMatchObject({ status: "absent", facet: "skillForgeObservationWindow" });
    });

    it("keeps an already accepted projection row over an unordered base-table row", async () => {
      const seed = createDemoDataset();
      const accepted = seed.skillForgeObservations[0];
      if (!accepted) throw new Error("demo dataset carries no Forge observation");
      seed.skillForgeObservations = [{
        ...accepted,
        sessionId: "session_fallback_boundary",
        sessionRefKind: "opaque",
        acceptedProjection: {
          codec: "postgres-jsonb-text.v1",
          scheme: "accepted-delivery-cardinality.v1",
          revision: "7",
          digest: "a".repeat(64)
        }
      }];
      const kept = structuredClone(seed.skillForgeObservations[0]!);
      const { client } = makeRefreshRecorder({
        failTables: { [WINDOW_VIEW]: `Could not find the table 'public.${WINDOW_VIEW}' in the schema cache` },
        tableRows: {
          skill_forge_observations: [baseRow({
            id: kept.id,
            workspace_id: kept.workspaceId,
            project_id: kept.projectId ?? null,
            scope: kept.scope,
            actor_id: kept.actorId,
            session_ref: "session_fallback_boundary",
            session_ref_kind: "opaque",
            surface: kept.surface,
            event_name: kept.eventName,
            workflow_fingerprint: kept.workflowFingerprint,
            correction_hash: kept.correctionHash ?? null,
            summary: "An older base-table spelling that must not replace the accepted row."
          })]
        }
      });
      const store = new SupabaseHubStore(seed, { url: "http://127.0.0.1:1", serviceRoleKey, client });
      await store.refresh({ workspaceId: "ws_demo" }, windowOptions(true));
      expect(store.snapshot().skillForgeObservations).toEqual([kept]);
    });
  });

  it("keeps host data last-known-good when an optional host read degrades", async () => {
    const seed = createDemoDataset();
    const { client } = makeRefreshRecorder({
      failTables: {
        hook_events: "TimeoutError: The operation was aborted due to timeout"
      }
    });
    const store = new SupabaseHubStore(seed, {
      url: "http://127.0.0.1:1",
      serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
      client
    });

    await store.refresh({ workspaceId: "ws_demo" }, {
      sections: ["kernel", "host"],
      requiredSections: ["kernel"],
      degradeOnError: true,
      quietDegrade: true
    });

    expect(store.lastHydrationDegrade?.facets).toContain("host");
    expect(store.snapshot().harnessProfiles).toEqual(seed.harnessProfiles);
    expect(store.snapshot().hookEvents).toEqual(seed.hookEvents);
  });

  it("keeps document rows last-known-good when audience bindings degrade in the same refresh", async () => {
    const seed = createStoreSeedWithDocument();
    const { client } = makeRefreshRecorder({
      failTables: {
        resource_scope_bindings: "TimeoutError: The operation was aborted due to timeout"
      }
    });
    const store = new SupabaseHubStore(seed, {
      url: "http://127.0.0.1:1",
      serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
      client
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    try {
      const dataset = await store.refresh({ workspaceId: "ws_demo" }, {
        sections: ["documents", "resourceAudience"],
        degradeOnError: true
      });

      expect(dataset.documents).toHaveLength(seed.documents.length);
      expect(dataset.documentRevisions).toHaveLength(seed.documentRevisions.length);
      expect(store.lastHydrationDegrade?.facets).toEqual(expect.arrayContaining(["documents", "resourceAudience"]));
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("refresh degraded for resourceAudience/resource_scope_bindings"));
    } finally {
      warn.mockRestore();
    }
  });

  it("aborts optional facets at the budget while a required facet continues and keeps its result", async () => {
    vi.useFakeTimers();
    vi.stubEnv("SERAI_SUPABASE_HYDRATE_CONCURRENCY", "100");
    const seed = createStoreSeedWithDocument();
    const { client, calls } = makeRefreshRecorder({
      delayTables: {
        document_revisions: 50,
        hook_events: 50
      },
      tableRows: {
        hook_events: [hookEventRow()]
      }
    });
    const store = new SupabaseHubStore(seed, {
      url: "http://127.0.0.1:1",
      serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
      client
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    try {
      const refresh = store.refresh({ workspaceId: "ws_demo", projectId: "proj_serai" }, {
        sections: ["documents", "host"],
        degradeOnError: true,
        requiredSections: ["host"],
        hydrationBudgetMs: 10,
        quietDegrade: true
      });
      await vi.advanceTimersByTimeAsync(0);

      const optionalSignal = calls.get("document_revisions")?.abortSignals.at(-1);
      const requiredSignal = calls.get("hook_events")?.abortSignals.at(-1);
      expect(optionalSignal).toBeDefined();
      expect(requiredSignal).toBeDefined();

      await vi.advanceTimersByTimeAsync(10);

      expect(optionalSignal?.aborted).toBe(true);
      expect(requiredSignal?.aborted).toBe(false);
      expect(store.snapshot().hookEvents).not.toContainEqual(expect.objectContaining({
        id: "00000000-0000-4000-8000-000000000107"
      }));

      await vi.advanceTimersByTimeAsync(40);
      const dataset = await refresh;

      expect(dataset.hookEvents).toContainEqual(expect.objectContaining({
        id: "00000000-0000-4000-8000-000000000107",
        reason: "required hydration completed"
      }));
      expect(dataset.documentRevisions).toHaveLength(seed.documentRevisions.length);
      expect(getDatasetHydrationDiagnostics(dataset)?.tables).toContainEqual(expect.objectContaining({
        facet: "documents",
        status: "degraded",
        returned: 0,
        reason: expect.stringMatching(
          /optional-hydration-budget won during query after 10ms.*configured optional hydration budget 10ms/
        )
      }));
      expect(store.lastHydrationDegrade).toMatchObject({
        facets: expect.arrayContaining(["documents"]),
        reason: "hydration_budget_exceeded"
      });
    } finally {
      warn.mockRestore();
    }
  });

  it("budget-aborts optional semaphore waiters without waiting for the required slot holder", async () => {
    vi.useFakeTimers();
    vi.stubEnv("SERAI_SUPABASE_HYDRATE_CONCURRENCY", "1");
    const { client, calls } = makeRefreshRecorder({
      delayTables: {
        workspace_members: 50
      }
    });
    const store = new SupabaseHubStore(createStoreSeedWithDocument(), {
      url: "http://127.0.0.1:1",
      serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
      client
    });

    const refresh = store.refresh({ workspaceId: "ws_demo", projectId: "proj_serai" }, {
      sections: ["kernel", "documents"],
      degradeOnError: true,
      requiredSections: ["kernel"],
      hydrationBudgetMs: 10,
      quietDegrade: true
    });
    await vi.advanceTimersByTimeAsync(0);

    const requiredSignal = calls.get("workspace_members")?.abortSignals.at(-1);
    expect(requiredSignal).toBeDefined();
    expect(calls.has("document_revisions")).toBe(false);

    await vi.advanceTimersByTimeAsync(10);

    expect(requiredSignal?.aborted).toBe(false);
    expect(calls.has("document_revisions")).toBe(false);

    await vi.advanceTimersByTimeAsync(40);
    await refresh;

    expect(calls.has("document_revisions")).toBe(false);
    expect(getDatasetHydrationDiagnostics(store.snapshot())?.tables).toContainEqual(expect.objectContaining({
      facet: "documents",
      status: "degraded",
      reason: expect.stringMatching(
        /optional-hydration-budget won during queue-wait after 10ms.*configured optional hydration budget 10ms/
      )
    }));
    expect(store.lastHydrationDegrade).toMatchObject({
      facets: expect.arrayContaining(["documents"]),
      reason: "hydration_budget_exceeded"
    });
  });

  it("cuts optional slow facets at the hydration budget when no required reads are in flight", async () => {
    vi.useFakeTimers();
    vi.stubEnv("SERAI_SUPABASE_HYDRATE_CONCURRENCY", "100");
    const seed = createStoreSeedWithDocument();
    const { client, calls } = makeRefreshRecorder({
      delayTables: {
        document_revisions: 50
      }
    });
    const store = new SupabaseHubStore(seed, {
      url: "http://127.0.0.1:1",
      serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
      client
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    try {
      const refresh = store.refresh({ workspaceId: "ws_demo" }, {
        sections: ["documents"],
        degradeOnError: true,
        hydrationBudgetMs: 1,
        quietDegrade: true
      });
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(1);
      const dataset = await refresh;

      expect(calls.get("document_revisions")?.abortSignals.some((signal) => signal.aborted)).toBe(true);
      expect(dataset.documentRevisions).toHaveLength(seed.documentRevisions.length);
      expect(store.lastHydrationDegrade).toMatchObject({
        facets: expect.arrayContaining(["documents"]),
        reason: "hydration_budget_exceeded"
      });
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith("[degraded] documents facets timed out; serving last-known-good");
    } finally {
      warn.mockRestore();
    }
  });

  it("does not abort required or optional facets when no hydration budget is configured", async () => {
    vi.useFakeTimers();
    vi.stubEnv("SERAI_SUPABASE_HYDRATE_CONCURRENCY", "100");
    const { client, calls } = makeRefreshRecorder({
      delayTables: {
        document_revisions: 50,
        hook_events: 50
      },
      tableRows: {
        hook_events: [hookEventRow()]
      }
    });
    const store = new SupabaseHubStore(createStoreSeedWithDocument(), {
      url: "http://127.0.0.1:1",
      serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
      client
    });

    const refresh = store.refresh({ workspaceId: "ws_demo", projectId: "proj_serai" }, {
      sections: ["documents", "host"],
      degradeOnError: true,
      requiredSections: ["host"],
      quietDegrade: true
    });
    await vi.advanceTimersByTimeAsync(0);

    const optionalSignal = calls.get("document_revisions")?.abortSignals.at(-1);
    const requiredSignal = calls.get("hook_events")?.abortSignals.at(-1);
    expect(optionalSignal).toBeDefined();
    expect(requiredSignal).toBeDefined();

    await vi.advanceTimersByTimeAsync(50);
    await refresh;

    expect(optionalSignal?.aborted).toBe(false);
    expect(requiredSignal?.aborted).toBe(false);
    expect(store.lastHydrationDegrade).toBeUndefined();
  });

  it("does not budget-degrade a required facet failure", async () => {
    const { client } = makeRefreshRecorder({
      failTables: {
        hook_events: "TimeoutError: The operation was aborted due to timeout"
      }
    });
    const store = new SupabaseHubStore(createDemoDataset(), {
      url: "http://127.0.0.1:1",
      serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
      client
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    try {
      await expect(
        store.refresh({ workspaceId: "ws_demo" }, {
          sections: ["kernel", "host"],
          degradeOnError: true,
          requiredSections: ["host"],
          hydrationBudgetMs: 1,
          quietDegrade: true
        })
      ).rejects.toMatchObject({
        code: "store_hydration_failed",
        facet: "host",
        table: "hook_events"
      });
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it("throws store_hydration_failed for non-schema permanent non-required facet failures", async () => {
    const seed = createStoreSeedWithDocument();
    const { client } = makeRefreshRecorder({
      failTables: {
        document_revisions: "permission denied for table document_revisions"
      }
    });
    const store = new SupabaseHubStore(seed, {
      url: "http://127.0.0.1:1",
      serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
      client
    });

    await expect(
      store.refresh({ workspaceId: "ws_demo" }, {
        degradeOnError: true,
        requiredSections: ["kernel", "governance", "execution", "capabilities", "host"]
      })
    ).rejects.toMatchObject({
      code: "store_hydration_failed",
      facet: "documents",
      table: "document_revisions"
    });
  });

  it("aborts sibling refresh queries when a required facet fails", async () => {
    const seed = createStoreSeedWithDocument();
    const { client, calls } = makeRefreshRecorder({
      failTables: {
        hook_events: "permission denied"
      }
    });
    const store = new SupabaseHubStore(seed, {
      url: "http://127.0.0.1:1",
      serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
      client
    });

    await expect(
      store.refresh({ workspaceId: "ws_demo" }, {
        sections: ["kernel", "documents", "host"],
        degradeOnError: true,
        requiredSections: ["host"]
      })
    ).rejects.toMatchObject({
      code: "store_hydration_failed",
      facet: "host",
      table: "hook_events"
    });

    const documentSignals = calls.get("document_revisions")?.abortSignals ?? [];
    expect(documentSignals.length).toBeGreaterThan(0);
    expect(documentSignals.some((signal) => signal.aborted)).toBe(true);
  });
});

// REFRESH-TIMEOUT-0925. The sync daemon publishes a degraded carry-forward facet from its previous
// snapshot, so MIRROR_CARRY_FORWARD_FACET_COLLECTIONS must name EXACTLY the collections that facet's
// refresh leaves untouched when it degrades: one missing would publish the store's unrelated in-memory
// rows, one extra would publish stale rows for a facet that did refresh. These run the daemon's own
// options through the real store, failing the one table each facet lost live.
describe("SupabaseHubStore.refresh() with the mirror daemon's degrade options", () => {
  const mirrorOptions = () => ({
    sections: [...MIRROR_SYNC_REFRESH_SECTIONS],
    degradeOnError: true,
    requiredSections: mirrorRefreshRequiredSections(MIRROR_SYNC_REFRESH_SECTIONS)
  });

  /**
   * Demo seed with at least one row in EVERY collection, independent of the map under test, so a
   * collection the degraded facet leaves untouched shows up whether or not the map names it.
   */
  function seedWithEveryCarriedCollection(): HubDataset {
    const seed = createStoreSeedWithDocument();
    const filled = seed as unknown as Record<string, unknown>;
    for (const [collection, rows] of Object.entries(filled)) {
      if (Array.isArray(rows) && rows.length === 0) {
        rows.push({ id: `${collection}-seeded`, workspaceId: "ws_demo", projectId: "proj_serai", scope: "project" });
      }
    }
    return seed;
  }

  async function collectionsKeptFromSeed(
    failTables: Record<string, string>,
    options: ReturnType<typeof mirrorOptions> = mirrorOptions()
  ): Promise<{
    kept: string[];
    degraded: readonly string[] | undefined;
  }> {
    const seed = seedWithEveryCarriedCollection();
    const before = structuredClone(seed);
    const { client } = makeRefreshRecorder({ failTables });
    const store = new SupabaseHubStore(seed, {
      url: "http://127.0.0.1:1",
      serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
      client
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const dataset = await store.refresh({ workspaceId: "ws_demo", projectId: "proj_serai" }, options);
      const kept = (Object.keys(before) as Array<keyof HubDataset>)
        .filter((key) => Array.isArray(before[key]) && (before[key] as unknown[]).length > 0)
        .filter((key) => isDeepStrictEqual(before[key], dataset[key]))
        .map(String)
        .sort();
      return { kept, degraded: store.lastHydrationDegrade?.facets };
    } finally {
      warn.mockRestore();
    }
  }

  it("requires every mirror facet except the carry-forward ones and the alias that names them", () => {
    const required = mirrorRefreshRequiredSections(MIRROR_SYNC_REFRESH_SECTIONS);
    const carried = Object.keys(MIRROR_CARRY_FORWARD_FACET_COLLECTIONS);
    expect(required).toEqual(MIRROR_SYNC_REFRESH_SECTIONS.filter((facet) => ![...carried, "knowledge"].includes(facet)));
    expect(required).toEqual(expect.arrayContaining(["kernel", "resourceAudience", "memory", "skills", "receipts", "executionControl"]));
  });

  it.each([
    [["documents"], ["kernel", "resourceAudience"]],
    [["knowledge"], ["kernel", "memory", "skills", "skillUsage", "goals", "operations", "handoffs", "resourceAudience"]],
    [["skillForgeObservationWindow", "retrieval"], ["kernel"]],
    [["executionControl"], ["kernel", "executionControl"]],
    [["execution"], ["kernel", "execution", "executionControl", "executionEvents", "scratchpad"]],
    // B-GPFW2-L1-DIETS: the Realtime context_sources nudge names both tags; sources ride the documents
    // read there, so they are never required beside documents. Alone they are read and fail closed.
    [["documents", "contextSources"], ["kernel", "resourceAudience"]],
    [["contextSources"], ["kernel", "contextSources", "resourceAudience"]]
  ] as const)("targets %j with required sections %j", (sections, expected) => {
    expect(mirrorRefreshRequiredSections([...sections]).sort()).toEqual([...expected].sort());
  });

  it.each([
    [MIRROR_SYNC_REFRESH_SECTIONS, []],
    [["memory"], ["documents", "retrieval", "skillForgeObservationWindow"]],
    [["knowledge"], ["skillForgeObservationWindow"]],
    [["skillForgeObservationWindow"], ["documents", "retrieval"]],
    [["documents", "retrieval"], ["skillForgeObservationWindow"]]
  ] as const)("a %j diet leaves carry-forward facets %j unrefreshed", (sections, expected) => {
    expect(mirrorCarryForwardFacetsNotRefreshed([...sections]).sort()).toEqual([...expected]);
  });

  it.each([
    ["skillForgeObservationWindow", "skill_forge_observation_window_projections"],
    ["documents", "document_chunks"],
    // Sources ride the documents read on a mirror refresh: a source timeout degrades documents (never a
    // contextSources facet the mirror cannot carry, never the whole refresh) and carries the whole group.
    ["documents", "context_sources"],
    ["retrieval", "retrieval_receipts"]
  ] as const)("a timed-out %s read (%s) leaves exactly the mapped collections untouched", async (facet, table) => {
    const baseline = await collectionsKeptFromSeed({});
    expect(baseline.degraded ?? []).toEqual([]);
    const degraded = await collectionsKeptFromSeed({ [table]: "TimeoutError: The operation was aborted due to timeout" });

    expect(degraded.degraded).toEqual([facet]);
    expect(degraded.kept.filter((key) => !baseline.kept.includes(key))).toEqual(
      [...MIRROR_CARRY_FORWARD_FACET_COLLECTIONS[facet]].sort()
    );
  });

  it("keeps contextSources out of the mirror's own facet vocabulary", () => {
    expect(MIRROR_SYNC_REFRESH_SECTIONS).toContain("documents");
    expect(MIRROR_SYNC_REFRESH_SECTIONS).not.toContain("contextSources");
    expect(Object.keys(MIRROR_CARRY_FORWARD_FACET_COLLECTIONS)).not.toContain("contextSources");
    expect(MIRROR_CARRY_FORWARD_FACET_COLLECTIONS.documents).toContain("contextSources");
  });

  it("degrades documents, not the refresh, when a Realtime context_sources nudge's source read times out", async () => {
    const sections = ["documents", "contextSources"] as const;
    const baseline = await collectionsKeptFromSeed({}, {
      sections: [...sections], degradeOnError: true, requiredSections: mirrorRefreshRequiredSections([...sections])
    });
    const degraded = await collectionsKeptFromSeed({ context_sources: "TimeoutError: The operation was aborted due to timeout" }, {
      sections: [...sections], degradeOnError: true, requiredSections: mirrorRefreshRequiredSections([...sections])
    });

    expect(degraded.degraded).toEqual(["documents"]);
    expect(degraded.kept.filter((key) => !baseline.kept.includes(key))).toEqual(
      [...MIRROR_CARRY_FORWARD_FACET_COLLECTIONS.documents].sort()
    );
  });

  it("still fails the refresh when a required facet's read times out", async () => {
    const { client } = makeRefreshRecorder({
      failTables: { skill_forge_clusters: "TimeoutError: The operation was aborted due to timeout" }
    });
    const store = new SupabaseHubStore(seedWithEveryCarriedCollection(), {
      url: "http://127.0.0.1:1",
      serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
      client
    });

    await expect(store.refresh({ workspaceId: "ws_demo", projectId: "proj_serai" }, mirrorOptions())).rejects.toMatchObject({
      code: "store_hydration_failed",
      facet: "skills",
      table: "skill_forge_clusters"
    });
  });
});

// I1-2: the caller's hydrationBudgetMs is an end-to-end ceiling. A full refresh first queues for a
// machine-wide hydrate slot; the time spent there must come out of the budget the refresh then gets,
// or a hook that waited most of its budget for a slot still lets its optional reads run the full
// budget again.
describe("full refresh budget after the machine-slot wait", () => {
  it("hands the refresh only the budget the slot wait left", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    vi.setSystemTime(new Date("2026-10-08T00:00:00.000Z"));
    // Admission limits are cached per slot directory. Give this case a fresh one-slot queue
    // rather than reusing the earlier refreshes' default two-slot queue.
    vi.stubEnv("SERAI_HYDRATE_SLOT_DIR", join(process.env.SERAI_HYDRATE_SLOT_DIR!, "budget-after-slot"));
    vi.stubEnv("SERAI_HYDRATE_MACHINE_SLOTS", "1");
    vi.stubEnv("SERAI_SUPABASE_HYDRATE_CONCURRENCY", "100");
    const { acquireHydrateMachineSlot } = await import("../src/supabase/hydrate-politeness.js");
    const held = await acquireHydrateMachineSlot();
    let noteDocumentsStarted!: () => void;
    const documentsStarted = new Promise<void>((resolve) => { noteDocumentsStarted = resolve; });
    const { client, calls } = makeRefreshRecorder({
      delayTables: { document_revisions: 500 },
      onQueryStarted: (table) => { if (table === "document_revisions") noteDocumentsStarted(); }
    });
    const store = new SupabaseHubStore(createStoreSeedWithDocument(), {
      url: "http://127.0.0.1:1",
      serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
      client
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    let released = false;
    try {
      const refresh = store.refresh({ workspaceId: "ws_demo", projectId: "proj_serai" }, {
        degradeOnError: true,
        requiredSections: ["kernel"],
        hydrationBudgetMs: 1_000,
        quietDegrade: true
      });
      await vi.advanceTimersByTimeAsync(0);
      // Queued behind the held slot: no facet read has started.
      expect(calls.has("document_revisions")).toBe(false);
      await vi.advanceTimersByTimeAsync(600);
      expect(calls.has("document_revisions")).toBe(false);
      await held.release();
      released = true;
      // Real lock I/O may take arbitrarily many event-loop turns under load. Wait for the
      // actual query admission while the fake budget clock remains frozen at 600 ms.
      await documentsStarted;
      expect(calls.has("document_revisions")).toBe(true);
      // 400 ms of budget remained; the optional 500 ms read must be cut there, not at 1000 ms.
      await vi.advanceTimersByTimeAsync(399);
      expect(calls.get("document_revisions")?.abortSignals.every((signal) => !signal.aborted)).toBe(true);
      await vi.advanceTimersByTimeAsync(1);
      await refresh;

      expect(calls.get("document_revisions")?.abortSignals.some((signal) => signal.aborted)).toBe(true);
      const documents = getDatasetHydrationDiagnostics(store.snapshot())?.tables
        .find((table) => table.facet === "documents" && table.status === "degraded");
      expect(documents?.reason).toMatch(/configured optional hydration budget 400ms/);
      expect(store.lastHydrationDegrade).toMatchObject({
        facets: expect.arrayContaining(["documents"]),
        reason: "hydration_budget_exceeded"
      });
    } finally {
      if (!released) await held.release();
      warn.mockRestore();
    }
  });
});
