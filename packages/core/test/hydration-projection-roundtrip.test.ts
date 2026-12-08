import type { SupabaseClient } from "@supabase/supabase-js";
import { describe, expect, it } from "vitest";
import { createDemoDataset } from "../src/fixtures.js";
import {
  BENCH_LATENCY_SPAN_HYDRATION_COLUMNS,
  DELEGATION_MESSAGE_HYDRATION_COLUMNS,
  SKILL_ATTRIBUTION_EVENT_HYDRATION_COLUMNS,
  WORKFLOW_SCHEDULE_HYDRATION_COLUMNS
} from "../src/supabase/refresh.js";
import type { SupabaseStoreContext } from "../src/supabase/context.js";
import {
  appendBenchLatencySpans
} from "../src/supabase/repositories/bench-traces.js";
import {
  mapDelegationMessageRow,
  persistDelegationMessage
} from "../src/supabase/repositories/delegation.js";
import {
  mapSkillAttributionEventRow,
  persistSkillAttributionEvent
} from "../src/supabase/repositories/skills.js";
import {
  mapWorkflowScheduleRow,
  persistWorkflowSchedule
} from "../src/supabase/repositories/workflow-tasks.js";
import { mapBenchLatencySpanRow } from "../src/supabase/row-mappers.js";
import type { DbRecord } from "../src/supabase/row-mappers.js";

const WORKSPACE_ID = "00000000-0000-4000-8000-000000000001";
const PROJECT_ID = "00000000-0000-4000-8000-000000000002";
const OWNER_ID = "00000000-0000-4000-8000-000000000003";
const ACTOR_ID = "00000000-0000-4000-8000-000000000004";
const FUTURE_COLUMN = "future_durable_column";

interface UpsertOptions {
  onConflict?: string;
  ignoreDuplicates?: boolean;
}

interface DurableWrite {
  op: "upsert" | "update";
  options?: UpsertOptions;
  columns: string[];
}

function projectionColumns(columns: string): string[] {
  const names = columns.split(",").map((column) => column.trim()).filter(Boolean);
  expect(names).not.toContain("*");
  return names;
}

function project(row: DbRecord, columns: string): DbRecord {
  return Object.fromEntries(projectionColumns(columns).flatMap((column) =>
    Object.hasOwn(row, column) ? [[column, row[column]]] : []
  ));
}

/**
 * Every fixture column carries a real value. A `null` placeholder is indistinguishable from a
 * column the write-back just erased, so a fixture full of nulls is a projection test that
 * cannot fail — the exact hole this suite exists to close.
 */
function expectFullyPopulated(row: DbRecord): void {
  const empty = Object.entries(row)
    .filter(([, value]) => value === null || value === undefined)
    .map(([column]) => column);
  expect(empty).toEqual([]);
}

/**
 * The invariant the explicit projections rest on: a row READ through a bounded projection and
 * written back must leave every column the projection did not carry exactly as it was. Drop a
 * real column from a HYDRATION_COLUMNS list and it becomes unprojected — the writer then sends
 * its `?? null` fallback over durable content, and this comparison goes red.
 */
function expectUnprojectedColumnsSurvive(before: DbRecord, after: DbRecord, columns: string): void {
  const projected = new Set(projectionColumns(columns));
  const unprojected = Object.keys(before).filter((column) => !projected.has(column));
  expect(unprojected.length).toBeGreaterThan(0);
  expect(Object.fromEntries(unprojected.map((column) => [column, after[column]])))
    .toStrictEqual(Object.fromEntries(unprojected.map((column) => [column, before[column]])));
}

/**
 * Mirrors what the durable side actually does with a write-back payload:
 *  - PostgREST `upsert` with `ignoreDuplicates` is `ON CONFLICT DO NOTHING` — an existing row is
 *    left completely alone.
 *  - any other `upsert`, and the full-row `.update(row)` the delegation resolution path issues,
 *    writes every column present in the payload over the durable row and leaves omitted columns
 *    untouched.
 * A merge that never deletes keys is therefore faithful; the loss it must catch is a payload
 * column whose value arrived as `null` because the projection stopped carrying it.
 */
function makeRoundTripContext(table: string, durable: DbRecord) {
  const writes: DurableWrite[] = [];
  const applyWrite = (value: DbRecord | DbRecord[], op: DurableWrite["op"], options?: UpsertOptions) => {
    for (const row of Array.isArray(value) ? value : [value]) {
      if (!row) continue;
      writes.push({ op, options, columns: Object.keys(row) });
      if (op === "upsert" && options?.ignoreDuplicates === true && durable.id === row.id) continue;
      Object.assign(durable, row);
    }
  };
  const client = {
    from: (target: string) => {
      expect(target).toBe(table);
      return {
        upsert: (value: DbRecord | DbRecord[], options?: UpsertOptions) => {
          applyWrite(value, "upsert", options);
          return Promise.resolve({ data: null, error: null });
        },
        update: (row: DbRecord) => {
          const builder = {
            eq: () => builder,
            or: () => builder,
            select: () => {
              applyWrite(row, "update");
              return Promise.resolve({ data: [{ id: row.id }], error: null });
            }
          };
          return builder;
        }
      };
    }
  } as unknown as SupabaseClient;
  const ctx = {
    client,
    dataset: createDemoDataset(),
    queuedWriteSequence: 0,
    resolveAlias: (value: string) => value,
    resolveScope: async () => ({ workspaceId: WORKSPACE_ID, projectId: PROJECT_ID, ownerId: OWNER_ID }),
    resolveActorRefs: async () => ({ workspaceId: WORKSPACE_ID, projectId: PROJECT_ID, ownerId: OWNER_ID, actorId: ACTOR_ID }),
    resolveOptionalActorId: async () => undefined,
    resolveSessionId: async (_scope: unknown, _actorId: string, sessionId?: string) => sessionId,
    isMissingTableError: () => false,
    recordStoreWrite: () => undefined,
    upsert: async (_target: string, row: DbRecord, onConflict?: string, options?: { ignoreDuplicates?: boolean }) => {
      applyWrite(row, "upsert", { onConflict: onConflict ?? "id", ignoreDuplicates: options?.ignoreDuplicates });
    }
  } as unknown as SupabaseStoreContext;
  return { ctx, writes };
}

const scoped = {
  workspace_id: WORKSPACE_ID,
  project_id: PROJECT_ID,
  owner_id: OWNER_ID,
  scope: "project"
} satisfies DbRecord;

function workflowScheduleRow(): DbRecord {
  return {
    ...scoped,
    id: "00000000-0000-4000-8000-000000000101",
    actor_id: ACTOR_ID,
    surface: "codex",
    name: "projection schedule",
    description: "durable description that must survive the round trip",
    status: "active",
    target_kind: "tool",
    target_recipe_id: "00000000-0000-4000-8000-000000000111",
    target_recipe_slug: "projection-recipe",
    target_tool_name: "echo",
    target_workflow_id: "00000000-0000-4000-8000-000000000112",
    param_values: { window: "7d" },
    tool_input: { message: "hello" },
    interval_minutes: 15,
    timezone: "UTC",
    next_run_at: "2026-08-20T02:00:00.000Z",
    last_run_at: "2026-08-19T02:00:00.000Z",
    last_run_id: "00000000-0000-4000-8000-000000000113",
    last_task_id: "00000000-0000-4000-8000-000000000114",
    created_by: ACTOR_ID,
    created_at: "2026-08-20T00:00:00.000Z",
    updated_at: "2026-08-20T00:00:00.000Z",
    version: 3,
    claimed_by_actor_id: "00000000-0000-4000-8000-000000000115",
    claim_token: "projection-claim-token",
    claim_lease_expires_at: "2026-08-20T02:05:00.000Z",
    claim_due_at: "2026-08-20T02:00:00.000Z",
    paused_at: "2026-08-18T02:00:00.000Z",
    archived_at: "2026-08-17T02:00:00.000Z",
    receipt_id: "00000000-0000-4000-8000-000000000116",
    metadata: { origin: "projection-test" },
    [FUTURE_COLUMN]: "keep-workflow"
  };
}

function delegationMessageRow(overrides: DbRecord = {}): DbRecord {
  return {
    ...scoped,
    id: "00000000-0000-4000-8000-000000000201",
    delegation_id: "00000000-0000-4000-8000-000000000204",
    task_id: "00000000-0000-4000-8000-000000000202",
    run_id: "00000000-0000-4000-8000-000000000203",
    kind: "question",
    status: "pending",
    author_actor_id: ACTOR_ID,
    author_surface: "codex",
    author_user_id: "00000000-0000-4000-8000-000000000205",
    body: "Keep the durable extension column?",
    options: ["keep", "drop"],
    proposed_default: "keep",
    expires_at: "2026-08-20T03:00:00.000Z",
    answer: "keep every durable column",
    resolution: "answered",
    resolved_by_actor_id: ACTOR_ID,
    resolved_by_user_id: "00000000-0000-4000-8000-000000000206",
    resolved_surface: "claude-code",
    resolved_at: "2026-08-20T02:30:00.000Z",
    request_receipt_id: "00000000-0000-4000-8000-000000000207",
    resolution_receipt_id: "00000000-0000-4000-8000-000000000208",
    safe_body: { redacted: false },
    created_at: "2026-08-20T00:00:00.000Z",
    updated_at: "2026-08-20T00:00:00.000Z",
    metadata: { origin: "projection-test" },
    [FUTURE_COLUMN]: "keep-message",
    ...overrides
  };
}

function skillAttributionEventRow(): DbRecord {
  return {
    ...scoped,
    id: "00000000-0000-4000-8000-000000000301",
    skill_id: "00000000-0000-4000-8000-000000000302",
    event_kind: "application",
    evidence_class: "observed",
    source_kind: "manual",
    polarity: "positive",
    confidence: 1,
    receipt_ids: ["00000000-0000-4000-8000-000000000303"],
    session_id: "00000000-0000-4000-8000-000000000304",
    run_id: "00000000-0000-4000-8000-000000000305",
    context_snapshot_id: "00000000-0000-4000-8000-000000000306",
    context_render_id: "00000000-0000-4000-8000-000000000307",
    source_event_id: "00000000-0000-4000-8000-000000000308",
    source_hash: "projection-source-hash",
    metadata: { origin: "projection-test" },
    occurred_at: "2026-08-20T00:00:00.000Z",
    created_at: "2026-08-20T00:00:00.000Z",
    [FUTURE_COLUMN]: "keep-attribution"
  };
}

function benchLatencySpanRow(): DbRecord {
  return {
    ...scoped,
    id: "00000000-0000-4000-8000-000000000401",
    trace_id: "00000000-0000-4000-8000-000000000402",
    parent_span_id: "00000000-0000-4000-8000-000000000403",
    at: "2026-08-20T00:00:00.000Z",
    actor_id: ACTOR_ID,
    surface: "codex",
    session_ref: "projection-session-ref",
    request_id: "projection-request-id",
    unit_kind: "tool",
    unit_name: "projection-test",
    start_offset_ms: 4,
    duration_ms: 5,
    status: "ok",
    sample_rate: 1,
    code_version: "test",
    metadata: { origin: "projection-test" },
    [FUTURE_COLUMN]: "keep-bench"
  };
}

describe("bounded explicit hydration projections", () => {
  it("extracts typed question blocking without leaking the legacy metadata key", () => {
    const hydrated = mapDelegationMessageRow(delegationMessageRow({ metadata: { blocking: true } }));

    expect(hydrated.blocking).toBe(true);
    expect(Object.hasOwn(hydrated, "metadata")).toBe(false);
  });

  it("preserves an explicit false blocking value on a question", () => {
    const hydrated = mapDelegationMessageRow(delegationMessageRow({ metadata: { blocking: false } }));

    expect(hydrated.blocking).toBe(false);
    expect(Object.hasOwn(hydrated, "metadata")).toBe(false);
  });

  it.each(["false", 0, null, { malformed: true }])(
    "strips a non-boolean question blocking value instead of lifting it (%j)",
    (blocking) => {
      const hydrated = mapDelegationMessageRow(delegationMessageRow({
        metadata: { blocking, origin: "projection-test" }
      }));

      expect(Object.hasOwn(hydrated, "blocking")).toBe(false);
      expect(hydrated.metadata).toEqual({ origin: "projection-test" });
    }
  );

  it("leaves metadata of non-question messages intact, including a legacy blocking key", () => {
    const hydrated = mapDelegationMessageRow(delegationMessageRow({
      kind: "guidance",
      metadata: { blocking: true, origin: "projection-test" }
    }));

    expect(hydrated.metadata).toEqual({ blocking: true, origin: "projection-test" });
  });

  it("round-trips workflow_schedules without erasing any unprojected durable column", async () => {
    const durable = workflowScheduleRow();
    const before = { ...durable };
    expectFullyPopulated(before);

    const { ctx, writes } = makeRoundTripContext("workflow_schedules", durable);
    const hydrated = mapWorkflowScheduleRow(project(durable, WORKFLOW_SCHEDULE_HYDRATION_COLUMNS));
    await persistWorkflowSchedule(ctx, hydrated);

    // An overwriting upsert: the survival of unprojected columns is a property of the payload,
    // not of a conflict clause that skips the write.
    expect(writes).toHaveLength(1);
    expect(writes[0]?.op).toBe("upsert");
    expect(writes[0]?.options?.ignoreDuplicates).not.toBe(true);
    expectUnprojectedColumnsSurvive(before, durable, WORKFLOW_SCHEDULE_HYDRATION_COLUMNS);
    expect(durable[FUTURE_COLUMN]).toBe("keep-workflow");
  });

  it("round-trips a pending delegation_message without erasing any unprojected durable column", async () => {
    const durable = delegationMessageRow();
    const before = { ...durable };
    expectFullyPopulated(before);

    const { ctx, writes } = makeRoundTripContext("delegation_messages", durable);
    const hydrated = mapDelegationMessageRow(project(durable, DELEGATION_MESSAGE_HYDRATION_COLUMNS));
    await persistDelegationMessage(ctx, hydrated);

    expect(writes).toHaveLength(1);
    expect(writes[0]?.op).toBe("upsert");
    expect(writes[0]?.options?.ignoreDuplicates).not.toBe(true);
    expectUnprojectedColumnsSurvive(before, durable, DELEGATION_MESSAGE_HYDRATION_COLUMNS);
    expect(durable[FUTURE_COLUMN]).toBe("keep-message");
  });

  it("round-trips a RESOLVED delegation_message through the full-row update writer", async () => {
    // The resolution path is the sharpest edge in the suite: it issues `.update(row)` with every
    // column the projection produced, so a dropped column lands as an explicit NULL over content.
    const durable = delegationMessageRow({ status: "answered" });
    const before = { ...durable };
    expectFullyPopulated(before);

    const { ctx, writes } = makeRoundTripContext("delegation_messages", durable);
    const hydrated = mapDelegationMessageRow(project(durable, DELEGATION_MESSAGE_HYDRATION_COLUMNS));
    await persistDelegationMessage(ctx, hydrated);

    expect(writes.map((write) => write.op)).toEqual(["update"]);
    expectUnprojectedColumnsSurvive(before, durable, DELEGATION_MESSAGE_HYDRATION_COLUMNS);
    expect(durable.answer).toBe("keep every durable column");
    expect(durable.resolution).toBe("answered");
    expect(durable[FUTURE_COLUMN]).toBe("keep-message");
  });

  it("keeps skill_attribution_events insert-only so no projection can overwrite a durable row", async () => {
    const durable = skillAttributionEventRow();
    const before = { ...durable };
    expectFullyPopulated(before);

    const { ctx, writes } = makeRoundTripContext("skill_attribution_events", durable);
    const hydrated = mapSkillAttributionEventRow(project(durable, SKILL_ATTRIBUTION_EVENT_HYDRATION_COLUMNS));
    await persistSkillAttributionEvent(ctx, hydrated);

    // ON CONFLICT DO NOTHING is what makes this projection safe. Assert the write shape, because
    // the column comparison alone cannot see a regression that only a real overwrite would cause.
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({ op: "upsert", options: { ignoreDuplicates: true } });
    expectUnprojectedColumnsSurvive(before, durable, SKILL_ATTRIBUTION_EVENT_HYDRATION_COLUMNS);
    expect(durable).toStrictEqual(before);
  });

  it("keeps bench_latency_spans insert-only so no projection can overwrite a durable row", async () => {
    const durable = benchLatencySpanRow();
    const before = { ...durable };
    expectFullyPopulated(before);

    const { ctx, writes } = makeRoundTripContext("bench_latency_spans", durable);
    const hydrated = mapBenchLatencySpanRow(project(durable, BENCH_LATENCY_SPAN_HYDRATION_COLUMNS));
    await appendBenchLatencySpans(ctx, [hydrated]);

    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({ op: "upsert", options: { ignoreDuplicates: true } });
    expectUnprojectedColumnsSurvive(before, durable, BENCH_LATENCY_SPAN_HYDRATION_COLUMNS);
    expect(durable).toStrictEqual(before);
  });

  it("rejects a timezone-less bench latency projection before any persistence write", () => {
    const durable = benchLatencySpanRow();
    durable.at = "2026-08-20T00:00:00";
    const { writes } = makeRoundTripContext("bench_latency_spans", durable);

    expect(() => mapBenchLatencySpanRow(project(durable, BENCH_LATENCY_SPAN_HYDRATION_COLUMNS)))
      .toThrow(/^Latency timestamp must match /u);
    expect(writes).toEqual([]);
  });
});
