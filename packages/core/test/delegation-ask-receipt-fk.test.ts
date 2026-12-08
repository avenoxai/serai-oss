import type { SupabaseClient } from "@supabase/supabase-js";
import { describe, expect, it } from "vitest";

import { createReceipt } from "../src/receipt.js";
import { issueDelegationGuidanceOnStore } from "../src/delegation-messages.js";
import { createDemoDataset } from "../src/fixtures.js";
import { createEmptyDataset, InMemoryHubStore } from "../src/store.js";
import { SupabaseHubStore, type SupabaseStoreContext } from "../src/supabase-store.js";
import { RECEIPT_INSERT_MAX_ATTEMPTS } from "../src/supabase/repositories/receipts.js";
import type { DelegationMessage, RunEventRecord, ToolCallReceipt, WarRoomEvent, WorkflowLiveItem } from "../src/types.js";

// The delegation bridge's escalation channel (`hub task ask --wait`) writes a receipt and then
// three dependents that carry its id across a foreign key: delegation_messages.request_receipt_id,
// war_room_events.receipt_id and workflow_live_items.receipt_id. Postgres enforces those FKs;
// InMemoryHubStore does not, so this suite drives the REAL SupabaseHubStore write path against a
// fake client that enforces them exactly as the live schema does
// (supabase/migrations/20260521000200_war_room.sql, 20260610000600_delegation_bridge.sql).
//
// Live failure being pinned (2026-08-14, hub tool issue 5e10b119): a receipt insert lost a
// tool_call_receipts_ledger_sequence_uidx race under fleet load, the caller retried, and
// appendReceipt's in-memory idempotency fast path returned the UNPERSISTED receipt without
// re-enqueuing its insert. The retry's dependents were rebuilt and died on their FKs, so the
// delegate could neither persist its question nor safely retry.

const WORKSPACE_ID = "11111111-1111-4111-8111-111111111111";
const PROJECT_ID = "22222222-2222-4222-8222-222222222222";
const OWNER_ID = "33333333-3333-4333-8333-333333333333";
const ACTOR_ID = "44444444-4444-4444-8444-444444444444";
const RUN_ID = "55555555-5555-4555-8555-555555555555";
const TASK_ID = "66666666-6666-4666-8666-666666666666";

const LEDGER_SEQUENCE_CONFLICT =
  'duplicate key value violates unique constraint "tool_call_receipts_ledger_sequence_uidx"';

type Row = Record<string, unknown>;

interface FkClientControl {
  /** How many `tool_call_receipts` inserts still fail with the ledger-sequence race. */
  failReceiptInserts: number;
}

/** The receipt-bearing FK columns this fake enforces, keyed by table. */
const RECEIPT_FOREIGN_KEYS: Record<string, Array<{ column: string; constraint: string }>> = {
  delegation_messages: [
    { column: "request_receipt_id", constraint: "delegation_messages_request_receipt_id_fkey" },
    { column: "resolution_receipt_id", constraint: "delegation_messages_resolution_receipt_id_fkey" }
  ],
  war_room_events: [{ column: "receipt_id", constraint: "war_room_events_receipt_id_fkey" }],
  workflow_live_items: [{ column: "receipt_id", constraint: "workflow_live_items_receipt_id_fkey" }]
};

function createFkEnforcingClient(control: FkClientControl) {
  const rows = new Map<string, Row[]>();
  const persistedReceiptRowIds = new Set<string>();
  // Every write the store ATTEMPTED, including ones the fake rejected. This is the only way to
  // tell a deferred write (never sent) from one that was sent and bounced off its foreign key —
  // both leave the table empty, and both surface the receipt's error because `pendingFailure`
  // keeps the FIRST failure.
  const attempts: Array<{ table: string; row: Row }> = [];

  function tableRows(table: string): Row[] {
    let value = rows.get(table);
    if (!value) {
      value = [];
      rows.set(table, value);
    }
    return value;
  }

  function receiptFkViolation(table: string, row: Row): { code: string; message: string } | undefined {
    for (const { column, constraint } of RECEIPT_FOREIGN_KEYS[table] ?? []) {
      const value = row[column];
      if (typeof value !== "string" || !value) continue;
      if (persistedReceiptRowIds.has(value)) continue;
      return {
        code: "23503",
        message:
          `insert or update on table "${table}" violates foreign key constraint "${constraint}"` +
          ` (Key (${column})=(${value}) is not present in table "tool_call_receipts".)`
      };
    }
    return undefined;
  }

  function makeBuilder(table: string) {
    let single = false;
    let settled: { data: unknown; error: unknown } | undefined;
    // Captured so tool_call_receipts reads behave like the real table: persistReceipt's
    // idempotency lookup MUST find a row this fake already stored, or a legitimate re-persist
    // inserts a duplicate the real durable unique index would have collapsed.
    const filters = new Map<string, unknown>();

    const write = (row: Row) => {
      attempts.push({ table, row });
      if (table === "tool_call_receipts") {
        if (control.failReceiptInserts > 0) {
          control.failReceiptInserts -= 1;
          settled = { data: null, error: { code: "23505", message: LEDGER_SEQUENCE_CONFLICT } };
          return;
        }
        tableRows(table).push(row);
        persistedReceiptRowIds.add(String(row.id));
        settled = { data: { ...row }, error: null };
        return;
      }
      const violation = receiptFkViolation(table, row);
      if (violation) {
        settled = { data: null, error: violation };
        return;
      }
      tableRows(table).push(row);
      settled = { data: { ...row, sequence: tableRows(table).length }, error: null };
    };

    const read = () => {
      if (table === "tool_call_receipts" && single) {
        // Match every accumulated PostgREST predicate. Atomic-append reconciliation adds an
        // exact `id` filter; returning the ledger head instead would fabricate an identity
        // mismatch whenever a second distinct receipt falls back from the unimplemented RPC.
        const scoped = tableRows(table).filter((row) =>
          [...filters].every(([column, value]) => row[column] === value)
        );
        if (filters.has("idempotency_key")) {
          // persistReceipt's idempotency lookup.
          const hit = scoped.find((row) => row.idempotency_key === filters.get("idempotency_key"));
          return { data: hit ?? null, error: null };
        }
        // persistReceipt's ledger lookup: newest sequence for the scope.
        const newest = [...scoped].sort((left, right) => Number(right.sequence ?? 0) - Number(left.sequence ?? 0))[0];
        return { data: newest ?? null, error: null };
      }
      if (table === "workspaces") {
        return { data: { id: WORKSPACE_ID, owner_id: OWNER_ID, slug: "northwind" }, error: null };
      }
      if (table === "projects") {
        return {
          data: { id: PROJECT_ID, workspace_id: WORKSPACE_ID, owner_id: OWNER_ID, slug: "serai" },
          error: null
        };
      }
      if (table === "agent_identities") return { data: { id: ACTOR_ID }, error: null };
      return { data: single ? null : [], error: null };
    };

    const builder: Record<string, unknown> = {
      select: () => builder,
      eq: (column: string, value: unknown) => {
        filters.set(column, value);
        return builder;
      },
      is: (column: string, value: unknown) => {
        filters.set(column, value);
        return builder;
      },
      or: () => builder,
      in: () => builder,
      gt: () => builder,
      gte: () => builder,
      order: () => builder,
      limit: () => builder,
      range: () => builder,
      update: () => builder,
      delete: () => builder,
      maybeSingle: () => {
        single = true;
        return builder;
      },
      single: () => {
        single = true;
        return builder;
      },
      insert: (row: Row) => {
        write(row);
        return builder;
      },
      upsert: (row: Row) => {
        write(row);
        return builder;
      },
      then: (onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) => {
        if (settled) {
          const resolved = settled;
          settled = undefined;
          const data = resolved.error ? null : single ? resolved.data : [resolved.data];
          return Promise.resolve({ data, error: resolved.error }).then(onFulfilled, onRejected);
        }
        return Promise.resolve(read()).then(onFulfilled, onRejected);
      }
    };
    return builder;
  }

  // run_events is written through the append_run_event RPC, so its FK lives here rather than in
  // the table builder. Same enforcement: p_receipt_id must name a row that exists.
  const rpc = (name: string, params: Record<string, unknown>) => {
    if (name !== "append_run_event") return Promise.resolve({ data: [], error: null });
    attempts.push({ table: "run_events", row: params });
    const receiptId = params.p_receipt_id;
    if (typeof receiptId === "string" && receiptId && !persistedReceiptRowIds.has(receiptId)) {
      return Promise.resolve({
        data: null,
        error: {
          code: "23503",
          message:
            `insert or update on table "run_events" violates foreign key constraint` +
            ` "run_events_receipt_id_fkey" (Key (receipt_id)=(${receiptId}) is not present in table "tool_call_receipts".)`
        }
      });
    }
    const row = { id: params.p_id, run_id: params.p_run_id, receipt_id: receiptId ?? null, sequence: tableRows("run_events").length + 1 };
    tableRows("run_events").push(row);
    return Promise.resolve({ data: [row], error: null });
  };

  const client = {
    from: (table: string) => makeBuilder(table),
    rpc
  } as unknown as SupabaseClient;

  /** Seeds a tool_call_receipts row this process never appended (the windowed-out case). */
  const seedReceiptRow = (receiptId: string) => {
    tableRows("tool_call_receipts").push({ id: receiptId, tool_name: "hub_ask_delegation" });
    persistedReceiptRowIds.add(receiptId);
  };

  const attemptedTables = () => attempts.map((attempt) => attempt.table);

  return { client, rows, tableRows, seedReceiptRow, attempts, attemptedTables };
}

function createStore(control: FkClientControl = { failReceiptInserts: 0 }, seed = createEmptyDataset()) {
  const fake = createFkEnforcingClient(control);
  const store = new SupabaseHubStore(seed, {
    url: "http://127.0.0.1:1",
    serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
    client: fake.client
  });
  const ctx = (store as unknown as { ctx: SupabaseStoreContext }).ctx;
  return { store, ctx, control, ...fake };
}

describe("guidance replay repair on the hosted write path", () => {
  const GUIDANCE_SCOPE = {
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_claude_code",
    surface: "claude-code"
  } as const;
  const GUIDANCE_KEY = "guidance-hosted-repair";
  const GUIDANCE_BODY = "Keep the hosted receipt ahead of its run event.";

  /**
   * A guidance row and its receipt are held in memory while the run event is not, and neither the
   * receipt nor the event has a durable row yet: the state a keyed replay has to repair.
   */
  function seedGuidanceWithoutRunEvent() {
    const seedStore = new InMemoryHubStore(createDemoDataset());
    const delegated = seedStore.delegateTask({
      ...GUIDANCE_SCOPE,
      assignedActorId: "agent_codex",
      assignedSurface: "codex",
      instructions: "Verify the hosted guidance retry ordering.",
      source: "guidance-fk-test",
      now: "2026-08-14T17:32:00.000Z"
    });
    const first = issueDelegationGuidanceOnStore(seedStore, {
      ...GUIDANCE_SCOPE,
      taskId: delegated.task.id,
      body: GUIDANCE_BODY,
      idempotencyKey: GUIDANCE_KEY,
      now: "2026-08-14T17:33:00.000Z"
    });
    const seed = seedStore.snapshot();
    seed.runEvents = seed.runEvents.filter((event) => event.id !== first.runEvent.id);
    return { seed, taskId: delegated.task.id, first };
  }

  function replayGuidance(harness: ReturnType<typeof createStore>, taskId: string) {
    return issueDelegationGuidanceOnStore(harness.store, {
      ...GUIDANCE_SCOPE,
      taskId,
      body: GUIDANCE_BODY,
      idempotencyKey: GUIDANCE_KEY,
      now: "2026-08-14T17:34:00.000Z"
    });
  }

  it("lands the held receipt before the repaired run event that references it", async () => {
    const { seed, taskId, first } = seedGuidanceWithoutRunEvent();
    const harness = createStore({ failReceiptInserts: 0 }, seed);

    const replay = replayGuidance(harness, taskId);

    // The same message and the same receipt: the repair mints neither a second guidance row nor
    // a second receipt.
    expect(replay.existing).toBe(true);
    expect(replay.message.id).toBe(first.message.id);
    expect(replay.receipt.id).toBe(first.receipt.id);
    expect(replay.runEvent.receiptId).toBe(first.receipt.id);
    expect(replay.runEvent.idempotencyKey).toBe(`delegation-guidance:${first.message.id}:issued`);

    expect(await flushSwallowing(harness.store)).toBeUndefined();
    const attempted = harness.attemptedTables();
    expect(attempted).toContain("tool_call_receipts");
    expect(attempted).toContain("run_events");
    expect(attempted.indexOf("tool_call_receipts")).toBeLessThan(attempted.indexOf("run_events"));
    expect(harness.tableRows("tool_call_receipts")).toHaveLength(1);
    const runEventRows = harness.tableRows("run_events");
    expect(runEventRows).toHaveLength(1);
    expect(runEventRows[0]?.receipt_id).toBe(harness.tableRows("tool_call_receipts")[0]?.id);
  });

  it("still refuses a replay whose receipt is gone, and writes nothing durable", async () => {
    const { seed, taskId, first } = seedGuidanceWithoutRunEvent();
    seed.receipts = seed.receipts.filter((receipt) => receipt.id !== first.receipt.id);
    const harness = createStore({ failReceiptInserts: 0 }, seed);

    expect(() => replayGuidance(harness, taskId)).toThrow(
      new RegExp(`^Delegation guidance ${first.message.id} exists but its receipt/run event is missing\\.$`)
    );

    expect(await flushSwallowing(harness.store)).toBeUndefined();
    expect(harness.tableRows("tool_call_receipts")).toEqual([]);
    expect(harness.tableRows("run_events")).toEqual([]);
  });
});

type Harness = ReturnType<typeof createStore>;

/** The receipt `askDelegationQuestionOnStore` mints for one `hub task ask` attempt. */
function askReceipt(idempotencyKey: string): ToolCallReceipt {
  return createReceipt({
    workspaceId: WORKSPACE_ID,
    projectId: PROJECT_ID,
    actorId: ACTOR_ID,
    toolName: "hub_ask_delegation",
    riskLevel: "read",
    status: "executed",
    idempotencyKey: `${idempotencyKey}:hub_ask_delegation`,
    input: { taskId: TASK_ID, runId: RUN_ID }
  });
}

function askMessage(id: string, requestReceiptId: string | undefined): DelegationMessage {
  return {
    id,
    workspaceId: WORKSPACE_ID,
    projectId: PROJECT_ID,
    scope: "project",
    delegationId: undefined,
    taskId: TASK_ID,
    runId: RUN_ID,
    kind: "question",
    status: "pending",
    authorActorId: ACTOR_ID,
    authorSurface: "codex",
    body: "Which of the three options should this lane take?",
    options: ["pause", "amend", "proceed"],
    proposedDefault: "pause",
    expiresAt: "2026-08-14T17:42:00.000Z",
    requestReceiptId,
    safeBody: { body: "Which of the three options should this lane take?" },
    createdAt: "2026-08-14T17:32:00.000Z",
    updatedAt: "2026-08-14T17:32:00.000Z"
  } as DelegationMessage;
}

function askWarRoomEvent(id: string, receiptId: string | undefined): WarRoomEvent {
  return {
    id,
    workspaceId: WORKSPACE_ID,
    projectId: PROJECT_ID,
    sequence: 0,
    surface: "codex",
    eventType: "delegation_question_asked",
    sensitivity: "internal",
    safeTitle: "Question asked: which option?",
    safePayload: { taskId: TASK_ID },
    actorId: ACTOR_ID,
    receiptId,
    idempotencyKey: undefined,
    occurredAt: "2026-08-14T17:32:00.000Z"
  } as WarRoomEvent;
}

function askLiveItem(id: string, receiptId: string | undefined): WorkflowLiveItem {
  return {
    id,
    workspaceId: WORKSPACE_ID,
    projectId: PROJECT_ID,
    scope: "project",
    surface: "codex",
    kind: "subagent",
    status: "waiting_approval",
    title: "Question asked: which option?",
    sensitivity: "internal",
    safeSummary: { taskId: TASK_ID },
    actorId: ACTOR_ID,
    receiptId,
    startedAt: "2026-08-14T17:32:00.000Z",
    updatedAt: "2026-08-14T17:32:00.000Z",
    expiresLiveAt: "2026-08-14T18:32:00.000Z"
  } as WorkflowLiveItem;
}

async function flushSwallowing(store: SupabaseHubStore): Promise<string | undefined> {
  try {
    await store.flush();
    return undefined;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

function askRunEvent(id: string, receiptId: string | undefined): RunEventRecord {
  return {
    id,
    workspaceId: WORKSPACE_ID,
    projectId: PROJECT_ID,
    scope: "project",
    runId: RUN_ID,
    sequence: 1,
    actorId: ACTOR_ID,
    surface: "codex",
    eventType: "DelegationQuestionAsked",
    sensitivity: "internal",
    title: "Question asked: which option?",
    safePayload: { taskId: TASK_ID },
    receiptId,
    idempotencyKey: `delegation-question:${id}:asked`,
    occurredAt: "2026-08-14T17:32:00.000Z"
  } as RunEventRecord;
}

describe("appendReceipt idempotency fast path (delegation escalation ordering)", () => {
  it("re-enqueues the durable insert when the in-memory receipt was never persisted", async () => {
    const harness = createStore({ failReceiptInserts: RECEIPT_INSERT_MAX_ATTEMPTS });
    const key = "ask-idem-1";

    const first = harness.store.appendReceipt(askReceipt(key));
    const firstFailure = await flushSwallowing(harness.store);
    expect(firstFailure).toMatch(/tool_call_receipts_ledger_sequence_uidx/);
    expect(harness.tableRows("tool_call_receipts")).toEqual([]);

    // The retry re-derives the same receipt (same full ledger key). Pre-fix this returned the
    // unpersisted in-memory row and enqueued NOTHING, so the row could never land.
    const second = harness.store.appendReceipt(askReceipt(key));
    expect(second.id).toBe(first.id);
    expect(await flushSwallowing(harness.store)).toBeUndefined();

    const receiptRows = harness.tableRows("tool_call_receipts");
    expect(receiptRows).toHaveLength(1);
    expect(receiptRows[0]?.tool_name).toBe("hub_ask_delegation");
  });

  it("stays a durable no-op once the receipt row is proven persisted", async () => {
    const harness = createStore();
    const key = "ask-idem-2";

    harness.store.appendReceipt(askReceipt(key));
    expect(await flushSwallowing(harness.store)).toBeUndefined();
    expect(harness.tableRows("tool_call_receipts")).toHaveLength(1);

    harness.store.appendReceipt(askReceipt(key));
    expect(await flushSwallowing(harness.store)).toBeUndefined();
    // The idempotent re-append must not create a second ledger row.
    expect(harness.tableRows("tool_call_receipts")).toHaveLength(1);
  });
});

// Dependent protection is DEFERRAL, not falsification: a dependent whose receipt write fails is
// SKIPPED, so no row is ever written carrying a NULL where a real receipt id belongs, and the
// retry lands it with the link intact. (rev-task-ask-fk.md §3.3: the earlier "null it when not
// known persisted" rule mislabels an unobserved commit as absent, and because these are FULL-ROW
// upserts a later status transition could DOWNGRADE an already-correct receipt_id to NULL.)
describe("receipt-bearing dependents defer behind the receipt write", () => {
  const dependents: Array<[string, string, (harness: Harness, receiptId: string) => unknown]> = [
    ["delegation_messages", "request_receipt_id", (harness, receiptId) =>
      harness.store.appendDelegationMessage(askMessage("88888888-8888-4888-8888-888888888888", receiptId))],
    ["war_room_events", "receipt_id", (harness, receiptId) =>
      harness.store.appendWarRoomEvent(askWarRoomEvent("cccccccc-cccc-4ccc-8ccc-cccccccccccc", receiptId))],
    ["workflow_live_items", "receipt_id", (harness, receiptId) =>
      harness.store.appendWorkflowLiveItem(askLiveItem("eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee", receiptId))],
    ["run_events", "receipt_id", (harness, receiptId) =>
      harness.store.appendRunEvent(askRunEvent("22221111-1111-4111-8111-111111111111", receiptId))]
  ];

  it.each(dependents)(
    "skips the %s write instead of violating its FK when the receipt insert fails",
    async (table, _column, append) => {
      const harness = createStore({ failReceiptInserts: RECEIPT_INSERT_MAX_ATTEMPTS });
      const token = harness.store.beginTrackedWriteBatch();
      const receipt = harness.store.appendReceipt(askReceipt(`defer-${table}`));
      append(harness, receipt.id);

      const failure = await flushSwallowing(harness.store);
      const outcomes = harness.store.consumeTrackedWriteBatch(token)?.outcomes ?? [];
      // The receipt's own error is what surfaces — NOT a downstream FK cascade.
      expect(failure).toMatch(/tool_call_receipts_ledger_sequence_uidx/);
      expect(failure).not.toMatch(/foreign key constraint/);
      expect(harness.rows.get(table) ?? []).toHaveLength(0);
      // The load-bearing assertion: the dependent write was never ATTEMPTED. Pre-fix it was
      // dispatched and bounced off its foreign key — which leaves the table empty too, so
      // "no rows" alone cannot tell the two apart.
      expect(harness.attemptedTables()).not.toContain(table);
      expect(harness.attemptedTables()).toContain("tool_call_receipts");
      // And the batch reports it honestly as skipped, not silently dropped.
      expect(outcomes.map((entry) => entry.outcome)).toContain("skipped");
    }
  );

  it.each(dependents)(
    "writes %s.%s verbatim once the receipt lands (link preserved, never nulled)",
    async (table, column, append) => {
      const harness = createStore();
      const receipt = harness.store.appendReceipt(askReceipt(`link-${table}`));
      append(harness, receipt.id);

      expect(await flushSwallowing(harness.store)).toBeUndefined();
      const written = harness.tableRows(table);
      expect(written).toHaveLength(1);
      expect(written[0]?.[column]).toBe(receipt.id);
      // Deferral must not become suppression: with the receipt landed the dependent still runs.
      expect(harness.attemptedTables()).toContain(table);
    }
  );

  it.each(dependents)(
    "passes %s.%s through untouched for a receipt this process never loaded",
    async (table, column, append) => {
      const harness = createStore();
      // tool_call_receipts is windowed, so an id absent from the local dataset is NOT evidence
      // the row is missing. Seed it as an existing durable row: the reference must be written
      // verbatim. A rule that nulled "unproven" receipts would drop real audit linkage here —
      // which is what backlog A18's 316 orphaned workflow_tasks.receipt_id rows look like.
      const outOfWindowReceiptId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
      harness.seedReceiptRow(outOfWindowReceiptId);
      append(harness, outOfWindowReceiptId);

      expect(await flushSwallowing(harness.store)).toBeUndefined();
      const written = harness.tableRows(table);
      expect(written).toHaveLength(1);
      expect(written[0]?.[column]).toBe(outOfWindowReceiptId);
    }
  );

  it("never downgrades an already-correct receipt link on a later full-row re-write", async () => {
    // persistWorkflowLiveItem is a FULL-ROW upsert re-enqueued on every status transition. A
    // policy that nulls "not proven persisted" would overwrite a correct receipt_id with NULL
    // inside the unobserved-commit window (rev-task-ask-fk.md §3.3 consequence 1).
    const harness = createStore();
    const receipt = harness.store.appendReceipt(askReceipt("no-downgrade"));
    const item = askLiveItem("eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee", receipt.id);
    harness.store.appendWorkflowLiveItem(item);
    expect(await flushSwallowing(harness.store)).toBeUndefined();
    expect(harness.tableRows("workflow_live_items")[0]?.receipt_id).toBe(receipt.id);

    // The unobserved-commit window: the row exists durably, but this process lost its proof.
    harness.ctx.persistedReceiptIds.delete(receipt.id);
    harness.store.appendWorkflowLiveItem({ ...item, status: "succeeded", updatedAt: "2026-08-14T17:40:00.000Z" });
    expect(await flushSwallowing(harness.store)).toBeUndefined();

    const written = harness.tableRows("workflow_live_items");
    expect(written).toHaveLength(2);
    expect(written[1]?.receipt_id).toBe(receipt.id);
    expect(written[1]?.status).toBe("succeeded");
  });

  it("keeps a null receipt reference null when there is no receipt id at all", async () => {
    const harness = createStore();
    harness.store.appendDelegationMessage(askMessage("12121212-1212-4121-8121-121212121212", undefined));
    expect(await flushSwallowing(harness.store)).toBeUndefined();
    expect(harness.tableRows("delegation_messages")[0]?.request_receipt_id).toBeNull();
  });

  it("does not let a settled write sequence skip a later dependent", async () => {
    // failedWriteSequences is cleared on settle, so a dependency recorded in an earlier drain
    // must be inert — otherwise every later row referencing that receipt would be skipped.
    const harness = createStore();
    const receipt = harness.store.appendReceipt(askReceipt("stale-dependency"));
    expect(await flushSwallowing(harness.store)).toBeUndefined();

    harness.store.appendDelegationMessage(askMessage("13131313-1313-4131-8131-131313131313", receipt.id));
    expect(await flushSwallowing(harness.store)).toBeUndefined();
    expect(harness.tableRows("delegation_messages")).toHaveLength(1);
  });
});

// The deferral is armed per drain: `failedWriteSequences` is cleared on settle, so a sequence
// recorded in an earlier drain is inert. That is the right default (a permanently-poisoning
// sequence would be worse), but it means anything that enqueues a dependent in a LATER drain
// must re-enter appendReceipt so the prerequisite is re-armed at a fresh sequence.
// rev-task-ask-fk-r2.md F3 reproduced the miss: the ask replay short-circuited appendReceipt on
// a dataset hit, so its repaired run event rode an inert dependency and died on the FK.
describe("receipt prerequisites re-arm across drains", () => {
  it("defers a later-drain dependent when the receipt is re-appended and still unlanded", async () => {
    const harness = createStore({ failReceiptInserts: RECEIPT_INSERT_MAX_ATTEMPTS * 2 });
    const key = "rearm-across-drains";

    // Drain 1: the receipt insert fails permanently and settles.
    harness.store.appendReceipt(askReceipt(key));
    expect(await flushSwallowing(harness.store)).toMatch(/tool_call_receipts_ledger_sequence_uidx/);
    expect(harness.tableRows("tool_call_receipts")).toEqual([]);

    // Drain 2: re-entering appendReceipt re-arms the prerequisite at a fresh sequence, so a
    // dependent enqueued now is deferred rather than attempted against the absent row.
    const receipt = harness.store.appendReceipt(askReceipt(key));
    harness.store.appendDelegationMessage(askMessage("14141414-1414-4141-8141-141414141414", receipt.id));
    const failure = await flushSwallowing(harness.store);

    expect(failure).toMatch(/tool_call_receipts_ledger_sequence_uidx/);
    expect(failure).not.toMatch(/foreign key constraint/);
    expect(harness.attemptedTables()).not.toContain("delegation_messages");
    expect(harness.rows.get("delegation_messages") ?? []).toHaveLength(0);
  });

  it("attempts a later-drain dependent whose receipt was never re-appended (documented inertness)", async () => {
    // The flip side, pinned so the single-drain scope stays visible: a dependent enqueued after
    // settle WITHOUT re-entering appendReceipt carries an inert dependency and is attempted.
    // This is why the replay path must always call appendReceipt.
    const harness = createStore({ failReceiptInserts: RECEIPT_INSERT_MAX_ATTEMPTS });
    const receipt = harness.store.appendReceipt(askReceipt("inert-after-settle"));
    expect(await flushSwallowing(harness.store)).toMatch(/tool_call_receipts_ledger_sequence_uidx/);

    harness.store.appendDelegationMessage(askMessage("15151515-1515-4151-8151-151515151515", receipt.id));
    const failure = await flushSwallowing(harness.store);

    expect(harness.attemptedTables()).toContain("delegation_messages");
    expect(failure).toMatch(/delegation_messages_request_receipt_id_fkey/);
  });

  it("reclaims every receipt prerequisite once the drain settles, including failed ones", async () => {
    // mutateReceipt only deletes on success, so without the settle-seam reclaim a permanently
    // failed receipt kept its entry for the life of the process (rev-task-ask-fk-r2.md F2).
    const harness = createStore({ failReceiptInserts: RECEIPT_INSERT_MAX_ATTEMPTS * 3 });
    for (const key of ["leak-1", "leak-2", "leak-3"]) {
      harness.store.appendReceipt(askReceipt(key));
    }
    expect(await flushSwallowing(harness.store)).toMatch(/tool_call_receipts_ledger_sequence_uidx/);
    expect(harness.ctx.receiptWriteSequences.size).toBe(0);
  });

  it("reclaims a succeeded receipt's prerequisite without waiting for settle", async () => {
    const harness = createStore();
    harness.store.appendReceipt(askReceipt("reclaim-on-success"));
    expect(await flushSwallowing(harness.store)).toBeUndefined();
    expect(harness.ctx.receiptWriteSequences.size).toBe(0);
  });
});

// appendReceipt's fast path matches on IDENTITY before the ledger key. A deliberate re-append —
// the mirror retry, and the ask replay re-arming a write prerequisite — must return the receipt
// this store already holds. The ledger-key comparison alone cannot promise that: it resolves the
// candidate's scope ids through idAliases while the held copy still carries the pre-alias ids, so
// under alias skew it misses and mints a SECOND receipt for one logical event, silently changing
// the id every dependent row points at.
describe("appendReceipt identity match on re-append", () => {
  it("returns the held receipt and re-arms its prerequisite under alias skew", async () => {
    const harness = createStore({ failReceiptInserts: RECEIPT_INSERT_MAX_ATTEMPTS * 2 });
    const held = harness.store.appendReceipt(askReceipt("identity-skew"));
    expect(await flushSwallowing(harness.store)).toMatch(/tool_call_receipts_ledger_sequence_uidx/);

    // Alias the workspace the way registerSeedAliases does after a refresh, so the held copy's
    // scope ids no longer equal the resolved ones.
    harness.ctx.idAliases.set(WORKSPACE_ID, "77777777-7777-4777-8777-777777777777");

    const reAppended = harness.store.appendReceipt(held);
    expect(reAppended.id).toBe(held.id);
    expect(harness.ctx.dataset.receipts.filter((item) => item.id === held.id)).toHaveLength(1);

    // Re-armed: a dependent enqueued now defers behind the receipt instead of hitting its FK.
    harness.store.appendDelegationMessage(askMessage("16161616-1616-4161-8161-161616161616", held.id));
    const failure = await flushSwallowing(harness.store);
    expect(failure).toMatch(/tool_call_receipts_ledger_sequence_uidx/);
    expect(failure).not.toMatch(/foreign key constraint/);
    expect(harness.attemptedTables()).not.toContain("delegation_messages");
  });

  it("still dedupes a distinct object on the shared ledger key", async () => {
    // The identity match is additive: the pre-existing ledger-key dedupe must keep working for a
    // freshly built receipt that carries the same idempotency key.
    const harness = createStore();
    const first = harness.store.appendReceipt(askReceipt("identity-ledger"));
    const second = harness.store.appendReceipt(askReceipt("identity-ledger"));
    expect(second.id).toBe(first.id);
    expect(await flushSwallowing(harness.store)).toBeUndefined();
    expect(harness.tableRows("tool_call_receipts")).toHaveLength(1);
  });

  it("keeps distinct receipts distinct through atomic fallback reconciliation", async () => {
    const harness = createStore();
    const first = harness.store.appendReceipt(askReceipt("identity-a"));
    const second = harness.store.appendReceipt(askReceipt("identity-b"));
    expect(second.id).not.toBe(first.id);
    expect(await flushSwallowing(harness.store)).toBeUndefined();
    expect(harness.tableRows("tool_call_receipts")).toHaveLength(2);
  });
});
