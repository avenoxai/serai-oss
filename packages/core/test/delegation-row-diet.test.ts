import type { SupabaseClient } from "@supabase/supabase-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_CAPABILITY_OUTCOME_WINDOW_DAYS,
  computeCapabilityOutcomes
} from "../src/capability-outcomes.js";
import { listDelegationMessagesFromStore } from "../src/delegation-watch.js";
import { createDemoDataset } from "../src/fixtures.js";
import { buildMetricSnapshotBatch } from "../src/metric-snapshots.js";
import { SupabaseHubStore } from "../src/supabase-store.js";
import { WORKFLOW_TASK_HYDRATION_COLUMNS } from "../src/supabase/refresh.js";
import type { DelegationRecord, HubDataset } from "../src/types.js";

/**
 * DISPROOF HUNT — every consumer of the hydrated delegation-record projection:
 *
 * - Task/message reads: task-keyed snapshot hits retain the record for every open task; a
 *   snapshot miss falls through to readWorkflowTaskPoint, which key-loads the task, record,
 *   and messages. The old-open and aged-question tests below exercise the snapshot path.
 * - Watch cursors (sinceTime/sinceSequence): computeDelegationWatchSignal derives questions,
 *   completions, progress, and cursors from workflowTasks, delegationMessages, and runEvents;
 *   it does not read delegationRecords. The workflow-task diet already preserves live tasks,
 *   recent terminal tasks, and old terminal children of open runs.
 * - Pending questions and separation of duties: answer checks use the keyed message plus actor
 *   ownership/membership. They do not depend on a historical delegation record; the live task's
 *   record is nevertheless retained. The answerability test below uses the real store primitive.
 * - Conductor/delegate bridge: brief rendering reads instructions, assignment, lane claims, and
 *   metadata from the record only for waiting_agent/running tasks selected by the harness, so its
 *   record is retained regardless of age. Task fields remain the fallback for mirrored values.
 * - Delegation-read-race degradation: keyed point reads arbitrate snapshot misses and load the
 *   record directly by task_id/message id. A diet miss is never converted into false not-found.
 * - Fleet completion collection: watch completion payloads come from workflowTasks.safeResult and
 *   resultReceiptId, not delegationRecords. Old terminal children of an open fan-out run retain
 *   both task and record; recent closed-run completions remain inside the terminal window.
 * - Live mutations and retries: check-in, claims-widen, settlement mirroring, and delegate dedupe
 *   look up the record paired with a non-terminal/actionable task, so the task-linked arm retains it.
 * - Fleet/ops projections: buildFleetOverview keys records by hydrated tasks. All active lanes,
 *   recent settled lanes, and old settled children of open runs retain records; deliberately aged
 *   closed-run lanes age out together with their workflow-task projection.
 * - Capability outcomes DISPROOF: computeCapabilityOutcomes consumes terminal records for its
 *   default multi-day window. The orchestrator approved widening record retention to the maximum
 *   of the execution-control knob and DEFAULT_CAPABILITY_OUTCOME_WINDOW_DAYS. The 8-day fixture
 *   below proves the delegation capability result is identical before and after the diet.
 * - Hub health finding (report-only by orchestrator direction): its unbounded delegation success
 *   rate has no completeness authority. The diet makes that projection recent/open-run scoped;
 *   fixing or labeling the health projection is intentionally outside this lane.
 */

const NOW = "2026-08-01T12:00:00.000Z";
const WORKSPACE_ID = "ws_demo";
const PROJECT_ID = "proj_serai";
const ORCHESTRATOR_ID = "agent_claude_code";
const DELEGATE_ID = "agent_codex";
const RUN_ID = "00000000-0000-4000-8000-000000000301";
const TASK_ID = "00000000-0000-4000-8000-000000000302";
const DELEGATION_ID = "00000000-0000-4000-8000-000000000303";
const MESSAGE_ID = "00000000-0000-4000-8000-000000000304";

interface TableQueryRecord {
  columns: string[];
  inFilters: Array<{ column: string; values: unknown[] }>;
  orFilters: string[];
  orderColumns: string[];
  ranges: Array<{ from: number; to: number }>;
}

function makeClient(tableRows: Record<string, Array<Record<string, unknown>>>) {
  const calls = new Map<string, TableQueryRecord>();
  const recordFor = (table: string): TableQueryRecord => {
    const existing = calls.get(table);
    if (existing) return existing;
    const created = { columns: [], inFilters: [], orFilters: [], orderColumns: [], ranges: [] };
    calls.set(table, created);
    return created;
  };

  function makeBuilder(table: string) {
    const record = recordFor(table);
    let selectedColumns = "*";
    let single = false;
    let limit: number | undefined;
    let range: { from: number; to: number } | undefined;
    const eqFilters = new Map<string, unknown>();
    const inFilters = new Map<string, readonly unknown[]>();
    const isFilters = new Map<string, unknown>();
    const orFilters: string[] = [];

    const matchesOr = (row: Record<string, unknown>, filter: string): boolean => {
      if (filter.startsWith("project_id.is.null,project_id.eq.")) {
        // resolveScope aliases demo refs to durable ids; scope itself is outside this selector test.
        return true;
      }
      const statuses = /status\.in\.\(([^)]+)\)/.exec(filter)?.[1]?.split(",") ?? [];
      const newerThan = /updated_at\.gte\.([^,)]+)/.exec(filter)?.[1];
      if (newerThan) {
        return statuses.includes(String(row.status)) &&
          typeof row.updated_at === "string" && row.updated_at >= newerThan;
      }
      const runIds = /run_id\.in\.\(([^)]+)\)/.exec(filter)?.[1]?.split(",") ?? [];
      const olderThan = /updated_at\.lt\.([^,)]+)/.exec(filter)?.[1];
      if (runIds.length > 0) {
        return statuses.includes(String(row.status)) &&
          runIds.includes(String(row.run_id)) &&
          typeof row.updated_at === "string" &&
          (!olderThan || row.updated_at < olderThan);
      }
      return true;
    };

    const selectedRows = () => {
      let rows = [...(tableRows[table] ?? [])].filter((row) =>
        [...eqFilters].every(([column, value]) => row[column] === value) &&
        [...inFilters].every(([column, values]) => values.includes(row[column])) &&
        [...isFilters].every(([column, value]) => row[column] === value) &&
        orFilters.every((filter) => matchesOr(row, filter))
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
      data: single
        ? { id: WORKSPACE_ID, owner_id: "user_avenox", slug: "northwind" }
        : selectedRows(),
      error: null
    });
    const builder: Record<string, unknown> = {
      select: (columns = "*") => {
        selectedColumns = columns;
        record.columns.push(columns);
        return builder;
      },
      insert: () => builder,
      upsert: () => builder,
      update: () => builder,
      delete: () => builder,
      eq: (column: string, value: unknown) => {
        eqFilters.set(column, value);
        return builder;
      },
      gt: () => builder,
      in: (column: string, values: readonly unknown[]) => {
        inFilters.set(column, values);
        record.inFilters.push({ column, values: [...values] });
        return builder;
      },
      is: (column: string, value: unknown) => {
        isFilters.set(column, value);
        return builder;
      },
      or: (filter: string) => {
        orFilters.push(filter);
        record.orFilters.push(filter);
        return builder;
      },
      order: (column: string) => {
        record.orderColumns.push(column);
        return builder;
      },
      limit: (count: number) => {
        limit = count;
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
      abortSignal: () => builder,
      then: (onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) =>
        Promise.resolve(result()).then(onFulfilled, onRejected)
    };
    return builder;
  }

  return {
    client: { from: (table: string) => makeBuilder(table) } as unknown as SupabaseClient,
    calls
  };
}

function runRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: RUN_ID,
    workspace_id: WORKSPACE_ID,
    project_id: PROJECT_ID,
    owner_id: "user_avenox",
    scope: "project",
    actor_id: ORCHESTRATOR_ID,
    surface: "codex",
    status: "running",
    title: "Delegation row diet run",
    task: "Exercise delegation hydration.",
    safe_summary: {},
    source_receipt_ids: [],
    started_at: "2026-07-20T00:00:00.000Z",
    updated_at: NOW,
    metadata: {},
    ...overrides
  };
}

function taskRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: TASK_ID,
    workspace_id: WORKSPACE_ID,
    project_id: PROJECT_ID,
    owner_id: "user_avenox",
    scope: "project",
    kind: "delegation",
    status: "running",
    title: "Delegation row diet task",
    description: "Exercise delegation hydration.",
    run_id: RUN_ID,
    schedule_id: null,
    recipe_run_plan_id: null,
    delegation_id: DELEGATION_ID,
    inbound_event_id: null,
    trigger_id: null,
    fan_out_group_id: null,
    parent_task_id: null,
    context_snapshot_id: null,
    actor_id: ORCHESTRATOR_ID,
    assigned_actor_id: DELEGATE_ID,
    assigned_surface: "codex",
    provider_adapter: "codex/gpt-5.6-sol/high",
    target_tool_name: null,
    target_recipe_id: null,
    target_recipe_slug: null,
    target_workflow_id: null,
    approval_id: null,
    receipt_id: null,
    result_receipt_id: null,
    idempotency_key: "delegation-row-diet:task",
    safe_input: { context: { lane: "fua-2" } },
    safe_result: {},
    source_receipt_ids: [],
    lane_claims: ["packages/core/src/supabase/**"],
    version: 1,
    claimed_by_actor_id: null,
    claim_token: null,
    claim_lease_expires_at: null,
    created_at: "2026-07-20T00:00:00.000Z",
    updated_at: "2026-07-20T00:00:00.000Z",
    started_at: "2026-07-20T00:01:00.000Z",
    completed_at: null,
    cancelled_at: null,
    cancel_reason: null,
    error: null,
    metadata: {},
    ...overrides
  };
}

function recordRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: DELEGATION_ID,
    workspace_id: WORKSPACE_ID,
    project_id: PROJECT_ID,
    owner_id: "user_avenox",
    scope: "project",
    task_id: TASK_ID,
    run_id: RUN_ID,
    fan_out_group_id: null,
    parent_task_id: null,
    context_snapshot_id: null,
    actor_id: ORCHESTRATOR_ID,
    assigned_actor_id: DELEGATE_ID,
    assigned_surface: "codex",
    provider_adapter: "codex/gpt-5.6-sol/high",
    target_tool_name: null,
    target_recipe_id: null,
    target_workflow_id: null,
    status: "running",
    approval_id: null,
    receipt_id: null,
    result_receipt_id: null,
    lane_claims: ["packages/core/src/supabase/**"],
    created_at: "2026-07-20T00:00:00.000Z",
    updated_at: "2026-07-20T00:00:00.000Z",
    completed_at: null,
    metadata: {},
    ...overrides
  };
}

function messageRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: MESSAGE_ID,
    workspace_id: WORKSPACE_ID,
    project_id: PROJECT_ID,
    owner_id: "user_avenox",
    scope: "project",
    delegation_id: DELEGATION_ID,
    task_id: TASK_ID,
    run_id: RUN_ID,
    kind: "question",
    status: "pending",
    author_actor_id: DELEGATE_ID,
    author_surface: "codex",
    author_user_id: "user_avenox",
    body: "Should the aged lane continue?",
    options: ["continue", "stop"],
    proposed_default: "continue",
    expires_at: "2026-08-02T12:00:00.000Z",
    answer: null,
    resolution: null,
    resolved_by_actor_id: null,
    resolved_by_user_id: null,
    resolved_surface: null,
    resolved_at: null,
    request_receipt_id: null,
    resolution_receipt_id: null,
    safe_body: {},
    created_at: "2026-07-20T01:00:00.000Z",
    updated_at: "2026-07-20T01:00:00.000Z",
    metadata: {},
    ...overrides
  };
}

function typedRecord(row: Record<string, unknown>): DelegationRecord {
  return {
    id: String(row.id),
    workspaceId: String(row.workspace_id),
    projectId: String(row.project_id),
    scope: "project",
    taskId: String(row.task_id),
    runId: typeof row.run_id === "string" ? row.run_id : undefined,
    actorId: String(row.actor_id),
    assignedActorId: typeof row.assigned_actor_id === "string" ? row.assigned_actor_id : undefined,
    assignedSurface: "codex",
    status: String(row.status) as DelegationRecord["status"],
    instructions: "Exercise delegation hydration.",
    safeContext: {},
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    completedAt: typeof row.completed_at === "string" ? row.completed_at : undefined,
    metadata: {}
  };
}

async function hydrateExecutionControl(tableRows: Record<string, Array<Record<string, unknown>>>) {
  const seed = createDemoDataset();
  const identity = {
    workspaces: [...seed.workspaces],
    projects: [...seed.projects],
    members: [...seed.members],
    actors: [...seed.actors]
  };
  const { client, calls } = makeClient(tableRows);
  const store = new SupabaseHubStore(seed, {
    url: "http://127.0.0.1:1",
    serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
    client
  });
  const dataset = await store.refresh({ workspaceId: WORKSPACE_ID, projectId: PROJECT_ID }, {
    sections: ["executionControl"],
    requiredSections: ["executionControl"]
  });
  // This focused refresh intentionally omits the kernel facet; restore its authoritative seed
  // so the answer primitive can exercise the real membership/SoD checks after row hydration.
  dataset.workspaces = identity.workspaces;
  dataset.projects = identity.projects;
  dataset.members = identity.members;
  dataset.actors = identity.actors;
  return { store, dataset, calls };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(NOW));
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe("delegation_records hydration row diet", () => {
  it("hydrates workflow tasks once with their full projection and reuses those rows", async () => {
    const { store, dataset, calls } = await hydrateExecutionControl({
      workflow_tasks: [taskRow()],
      delegation_records: [recordRow()]
    });

    const workflowTaskReads = calls.get("workflow_tasks");
    const actionableFilters = workflowTaskReads?.inFilters.filter(
      (filter) => filter.column === "status" && filter.values.join(",") === "waiting_agent,waiting_approval,running"
    );
    // A single helper pass has three physical task selects: non-terminal, blocked, and the
    // bounded recent-terminal slice. Re-invoking it for delegation would double each assertion.
    expect(workflowTaskReads?.columns).toHaveLength(3);
    expect(new Set(workflowTaskReads?.columns)).toEqual(new Set([WORKFLOW_TASK_HYDRATION_COLUMNS]));
    expect(actionableFilters).toHaveLength(1);
    // range()-paged reads without a stable ORDER BY duplicate/skip rows across pages: every
    // delegation arm that pages must order by updated_at then id.
    const delegationReads = calls.get("delegation_records");
    if (delegationReads && delegationReads.ranges.length > 0) {
      expect(delegationReads.orderColumns).toContain("updated_at");
      expect(delegationReads.orderColumns).toContain("id");
    }
    expect(store.lastWorkflowTaskHydrationWindow).toMatchObject({
      nonTerminalRows: 1,
      terminalRows: 0,
      terminalTruncated: false
    });
    expect(dataset.delegationRecords.map((record) => record.id)).toEqual([DELEGATION_ID]);
  });

  it("hydrates an old open task's record and messages", async () => {
    const { store, dataset } = await hydrateExecutionControl({
      runs: [runRow()],
      workflow_tasks: [taskRow()],
      delegation_records: [recordRow()],
      delegation_messages: [messageRow()]
    });

    expect(dataset.delegationRecords.map((record) => record.id)).toEqual([DELEGATION_ID]);
    const listed = await listDelegationMessagesFromStore(store, {
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      taskId: TASK_ID,
      status: ["pending"],
      now: NOW
    });
    expect(listed.delegation?.id).toBe(DELEGATION_ID);
    expect(listed.messages.map((message) => message.id)).toEqual([MESSAGE_ID]);
  });

  it("keeps a pending question on an aged task readable and answerable", async () => {
    const { store } = await hydrateExecutionControl({
      runs: [runRow()],
      workflow_tasks: [taskRow()],
      delegation_records: [recordRow()],
      delegation_messages: [messageRow()]
    });

    const listed = await listDelegationMessagesFromStore(store, {
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      taskId: TASK_ID,
      status: ["pending"],
      now: NOW
    });
    expect(listed.messages[0]?.status).toBe("pending");

    const answered = store.answerDelegationQuestion({
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      actorId: ORCHESTRATOR_ID,
      surface: "cli",
      messageId: MESSAGE_ID,
      answer: "continue",
      ownerOverride: true,
      now: NOW
    });
    expect(answered.message).toMatchObject({ status: "answered", answer: "continue" });
    expect(answered.separationOfDuties).toMatchObject({ overridden: true, selfAnswer: true });
  });

  it("excludes terminal records older than both retention windows on a closed run", async () => {
    const old = "2026-07-20T12:00:00.000Z";
    const { dataset } = await hydrateExecutionControl({
      runs: [runRow({ status: "succeeded", completed_at: old, updated_at: old })],
      workflow_tasks: [taskRow({ status: "succeeded", completed_at: old, updated_at: old })],
      delegation_records: [recordRow({ status: "succeeded", completed_at: old, updated_at: old })]
    });

    expect(dataset.workflowTasks).toEqual([]);
    expect(dataset.delegationRecords).toEqual([]);
  });

  it("retains an old terminal record whose task belongs to an open run", async () => {
    const old = "2026-07-20T12:00:00.000Z";
    const { dataset } = await hydrateExecutionControl({
      runs: [runRow({ status: "running" })],
      workflow_tasks: [taskRow({ status: "failed", completed_at: old, updated_at: old })],
      delegation_records: [recordRow({ status: "failed", completed_at: old, updated_at: old })]
    });

    expect(dataset.workflowTasks.map((task) => task.id)).toEqual([TASK_ID]);
    expect(dataset.delegationRecords.map((record) => record.id)).toEqual([DELEGATION_ID]);
  });

  it("respects an execution-control override when it exceeds the capability floor", async () => {
    const eightDaysOld = "2026-07-24T12:00:00.000Z";
    const tables = {
      runs: [runRow({ status: "succeeded", completed_at: eightDaysOld, updated_at: eightDaysOld })],
      workflow_tasks: [taskRow({ status: "succeeded", completed_at: eightDaysOld, updated_at: eightDaysOld })],
      delegation_records: [recordRow({ status: "succeeded", completed_at: eightDaysOld, updated_at: eightDaysOld })]
    };

    const defaultWindow = await hydrateExecutionControl(tables);
    expect(defaultWindow.dataset.delegationRecords).toEqual([]);

    vi.stubEnv("SERAI_EXECUTION_CONTROL_TERMINAL_WINDOW_MS", String(10 * 24 * 60 * 60 * 1000));
    const overriddenWindow = await hydrateExecutionControl(tables);
    expect(overriddenWindow.dataset.delegationRecords.map((record) => record.id)).toEqual([DELEGATION_ID]);
    expect(overriddenWindow.calls.get("delegation_records")?.orFilters).toContain(
      "and(status.in.(cancelled,succeeded,failed),updated_at.gte.2026-07-22T12:00:00.000Z)"
    );
  });

  it("includes the exact cutoff, excludes older and missing terminal timestamps, and preserves missing timestamps on open tasks", async () => {
    const exactTask = "00000000-0000-4000-8000-000000000311";
    const exactRecord = "00000000-0000-4000-8000-000000000312";
    const olderTask = "00000000-0000-4000-8000-000000000313";
    const olderRecord = "00000000-0000-4000-8000-000000000314";
    const missingTerminalTask = "00000000-0000-4000-8000-000000000315";
    const missingTerminalRecord = "00000000-0000-4000-8000-000000000316";
    const missingOpenTask = "00000000-0000-4000-8000-000000000317";
    const missingOpenRecord = "00000000-0000-4000-8000-000000000318";
    const exact = "2026-07-25T12:00:00.000Z";
    const older = "2026-07-25T11:59:59.999Z";
    const terminal = (id: string, delegationId: string, updatedAt: unknown) => taskRow({
      id,
      delegation_id: delegationId,
      run_id: null,
      status: "succeeded",
      completed_at: updatedAt,
      updated_at: updatedAt
    });
    const terminalRecord = (id: string, taskId: string, updatedAt: unknown) => recordRow({
      id,
      task_id: taskId,
      run_id: null,
      status: "succeeded",
      completed_at: updatedAt,
      updated_at: updatedAt
    });

    const { dataset } = await hydrateExecutionControl({
      workflow_tasks: [
        terminal(exactTask, exactRecord, exact),
        terminal(olderTask, olderRecord, older),
        terminal(missingTerminalTask, missingTerminalRecord, undefined),
        taskRow({
          id: missingOpenTask,
          delegation_id: missingOpenRecord,
          run_id: null,
          status: "running",
          updated_at: undefined
        })
      ],
      delegation_records: [
        terminalRecord(exactRecord, exactTask, exact),
        terminalRecord(olderRecord, olderTask, older),
        terminalRecord(missingTerminalRecord, missingTerminalTask, undefined),
        recordRow({
          id: missingOpenRecord,
          task_id: missingOpenTask,
          run_id: null,
          status: "running",
          updated_at: undefined
        })
      ]
    });

    expect(dataset.delegationRecords.map((record) => record.id).sort()).toEqual([
      exactRecord,
      missingOpenRecord
    ]);
  });

  it("keeps capability outcomes identical across the full default window on an 8-day fixture", async () => {
    const oneDay = "2026-07-31T12:00:00.000Z";
    const sixDays = "2026-07-26T12:00:00.000Z";
    const exactWindow = "2026-07-25T12:00:00.000Z";
    const eightDays = "2026-07-24T12:00:00.000Z";
    const specs = [
      { suffix: "21", status: "succeeded", at: oneDay },
      { suffix: "22", status: "failed", at: sixDays },
      { suffix: "23", status: "succeeded", at: exactWindow },
      { suffix: "24", status: "failed", at: eightDays }
    ] as const;
    const taskId = (suffix: string) => `00000000-0000-4000-8000-0000000003${suffix}`;
    const recordId = (suffix: string) => `00000000-0000-4000-8000-0000000004${suffix}`;
    const taskRows = specs.map(({ suffix, status, at }) => taskRow({
      id: taskId(suffix),
      delegation_id: recordId(suffix),
      run_id: null,
      status,
      updated_at: at,
      completed_at: at
    }));
    const recordRows = specs.map(({ suffix, status, at }) => recordRow({
      id: recordId(suffix),
      task_id: taskId(suffix),
      run_id: null,
      status,
      updated_at: at,
      completed_at: at
    }));
    const full: HubDataset = createDemoDataset();
    full.delegationRecords = recordRows.map(typedRecord);

    const expected = computeCapabilityOutcomes(full, {
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID
    }, { now: NOW, windowDays: DEFAULT_CAPABILITY_OUTCOME_WINDOW_DAYS })
      .find((outcome) => outcome.capability === "delegation");
    const { dataset } = await hydrateExecutionControl({
      workflow_tasks: taskRows,
      delegation_records: recordRows
    });
    const actual = computeCapabilityOutcomes(dataset, {
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID
    }, { now: NOW, windowDays: DEFAULT_CAPABILITY_OUTCOME_WINDOW_DAYS })
      .find((outcome) => outcome.capability === "delegation");

    expect(dataset.delegationRecords.map((record) => record.id).sort()).toEqual(
      recordRows.slice(0, 3).map((row) => String(row.id)).sort()
    );
    expect(actual).toEqual(expected);
  });

  it("refuses delegation capability numbers beyond the hydrated retention window", async () => {
    const sixDaysOld = "2026-07-26T12:00:00.000Z";
    const { dataset } = await hydrateExecutionControl({
      workflow_tasks: [taskRow({ status: "succeeded", completed_at: sixDaysOld, updated_at: sixDaysOld })],
      delegation_records: [recordRow({ status: "succeeded", completed_at: sixDaysOld, updated_at: sixDaysOld })]
    });
    const windowDays = DEFAULT_CAPABILITY_OUTCOME_WINDOW_DAYS + 1;
    const delegation = computeCapabilityOutcomes(dataset, {
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID
    }, { now: NOW, windowDays }).find((outcome) => outcome.capability === "delegation");

    const retentionRefusal = "requested 8d delegation outcome window starts before the hydrated delegation-record cutoff " +
      "2026-07-25T12:00:00.000Z; terminal records completed before it were not read, refusing a partial count";
    expect(delegation).toMatchObject({
      coverage: "known_partial",
      successCount: null,
      failureCount: null,
      sampleCount: null,
      successRate: null,
      measurementGaps: expect.arrayContaining([{
        code: "delegation_retention_exceeded",
        reason: retentionRefusal
      }]),
      measurementGap: expect.stringContaining(retentionRefusal)
    });

    const batch = buildMetricSnapshotBatch({ snapshot: () => dataset }, {
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID
    }, { now: NOW, windowDays });
    const delegationMetricKeys = new Set([
      "capability.delegation.success_rate",
      "capability.delegation.sample_count"
    ]);
    expect(batch.rows.some((row) => delegationMetricKeys.has(row.metricKey))).toBe(false);
    const skippedDelegationRows = batch.skipped.filter((row) => delegationMetricKeys.has(row.metricKey));
    expect(skippedDelegationRows.map((row) => row.metricKey).sort()).toEqual([...delegationMetricKeys].sort());
    // The durable skip row must carry the refusal, not a fabricated "no evidence" claim:
    // evidence exists — the requested window exceeds the hydrated retention floor.
    for (const row of skippedDelegationRows) {
      expect(row.reason).toBe(delegation!.measurementGap);
    }
  });
});
