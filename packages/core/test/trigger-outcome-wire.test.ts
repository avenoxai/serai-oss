import { createHash } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDemoDataset } from "../src/fixtures.js";
import { createEmptyDataset, InMemoryHubStore } from "../src/store.js";
import { SupabaseHubStore } from "../src/supabase-store.js";
import { deterministicUuid } from "../src/ids.js";
import { hashReceipt, stableJson } from "../src/receipt.js";
import { mapReceiptRow } from "../src/supabase/repositories/receipts.js";
import { mapInboundEventRow } from "../src/supabase/repositories/triggers.js";
import { mapWorkflowTaskRow } from "../src/supabase/repositories/workflow-tasks.js";
import { readInboundEventOutcome, recordInboundEventAndDispatchViaStore } from "../src/triggers.js";
import * as triggerApi from "../src/triggers.js";
import { postgrestTimestampRow } from "./helpers/postgrest-timestamptz.js";
import { DB_FIXTURE_KEY, DB_FIXTURE_URL } from "./helpers/db-request-recorder.js";
import type { ToolCallReceipt } from "../src/types.js";
import type { RecordInboundEventInput, RecordInboundEventOnStoreResult } from "../src/triggers.js";

type Row = Record<string, unknown>;
const NOW = "2026-10-09T12:00:00.120Z";
const WS = "10000000-0000-4000-8000-000000000001";
const PROJECT = "10000000-0000-4000-8000-000000000002";
const OWNER = "10000000-0000-4000-8000-000000000003";
const ACTOR = "10000000-0000-4000-8000-000000000004";
const SCOPE = { workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: "codex" as const };

// PostgREST lists split only unquoted commas; backslashes escape characters inside
// double-quoted values. URL decoding has already happened in URL.searchParams.
function postgrestListValues(expression: string): string[] {
  if (!expression.startsWith("(") || !expression.endsWith(")")) throw new Error("Invalid fixture IN list.");
  const body = expression.slice(1, -1);
  const values: string[] = [];
  let index = 0;
  do {
    let value = "";
    if (body[index] === '"') {
      index += 1;
      let closed = false;
      while (index < body.length) {
        const character = body[index++]!;
        if (character === "\\") {
          if (index === body.length) throw new Error("Unterminated fixture IN escape.");
          value += body[index++]!;
        } else if (character === '"') { closed = true; break; }
        else value += character;
      }
      if (!closed || index < body.length && body[index] !== ",") throw new Error("Invalid fixture quoted IN value.");
    } else {
      // An embedded quote or backslash in an unquoted value is literal; only a
      // leading double quote starts a quoted PostgREST list value.
      while (index < body.length && body[index] !== ",") value += body[index++]!;
    }
    values.push(value);
  } while (index++ < body.length);

  return values;
}

function postgrestColumnMatches(row: Row, column: string, filter: string): boolean {
  if (filter === "is.null") return row[column] === null || row[column] === undefined;
  // SQL equality/IN never matches a NULL column, even for the text literal "null".
  if (row[column] === null || row[column] === undefined) return false;
  if (filter.startsWith("eq.")) {
    const value = filter.slice(3);
    if (typeof row[column] === "object") return stableJson(row[column]) === stableJson(JSON.parse(value));
    const decoded = value.startsWith('"') ? postgrestListValues(`(${value})`)[0] : value;
    return String(row[column]) === decoded;
  }
  if (filter.startsWith("in.")) return postgrestListValues(filter.slice(3)).includes(String(row[column]));
  throw new Error(`Unsupported fixture column filter: ${filter}`);
}

// Run the same behavioral regression on stores predating the async record-only seam.
async function recordOnly(store: SupabaseHubStore, input: RecordInboundEventInput): Promise<RecordInboundEventOnStoreResult> {
  const routed = Reflect.get(triggerApi, "recordInboundEventViaStore");
  return typeof routed === "function" ? routed(store, input) : store.recordInboundEvent(input);
}

function datasetFixture() {
  const demo = createDemoDataset();
  const dataset = createEmptyDataset();
  dataset.workspaces = [{ ...demo.workspaces[0]!, id: WS, ownerId: OWNER }];
  dataset.projects = [{ ...demo.projects[0]!, id: PROJECT, workspaceId: WS, ownerId: OWNER }];
  dataset.actors = [{ ...demo.actors[0]!, id: ACTOR, workspaceId: WS, projectId: PROJECT, ownerId: OWNER }];
  dataset.members = [{ ...demo.members[0]!, workspaceId: WS, userId: OWNER, role: "owner", status: "active" }];
  return dataset;
}

/** Real Supabase client and Serai adapters, fixture HTTP only. This does not execute SQL or prove database atomics. */
function adapterFixture(options: { committedTarget?: string; committedTrigger?: string; omitTask?: boolean; failEventRead?: boolean; failDispatchCount?: number } = {}) {
  vi.useFakeTimers(); vi.setSystemTime(new Date(NOW));
  const tables: Record<string, Row[]> = {
    workspaces: [{ id: WS, owner_id: OWNER, name: "Fixture", slug: "fixture", settings: {}, created_at: NOW }],
    projects: [{ id: PROJECT, workspace_id: WS, owner_id: OWNER, name: "Fixture", slug: "fixture", created_at: NOW }],
    tool_call_receipts: [], trigger_registrations: [], inbound_events: [], workflow_tasks: []
  };
  const dispatchCalls: Row[] = [];
  const dispatchFaults = { loseResponse: false, committed: undefined as { events: Row[]; tasks: Row[] } | undefined };
  const requestHooks: { beforeRequest?: (table: string, method: string) => Promise<void> } = {};
  const receiptReads: URL[] = [];
  const eventReads: URL[] = [];
  const gardenerAppends: ToolCallReceipt[] = [];
  let dispatchFailures = options.failDispatchCount ?? 0;
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.origin !== DB_FIXTURE_URL || !url.pathname.startsWith("/rest/v1/")) throw new Error("Unexpected fixture endpoint.");
    const table = url.pathname.slice("/rest/v1/".length);
    const single = request.headers.get("accept")?.includes("application/vnd.pgrst.object+json");
    await requestHooks.beforeRequest?.(table, request.method);
    if (request.method === "GET" || request.method === "HEAD") {
      if (table === "tool_call_receipts") {
        receiptReads.push(url);
        if (url.searchParams.get("id")?.includes("not-a-uuid")) {
          return Response.json({ message: "invalid input syntax for type uuid" }, { status: 400 });
        }
      }
      if (table === "inbound_events") {
        eventReads.push(url);
        if (options.failEventRead) return Response.json({ message: "fixture keyed read unavailable" }, { status: 400 });
      }
      const rows = (tables[table] ?? []).filter((row) => [...url.searchParams].every(([key, value]) => {
        if (value.startsWith("eq.") || value === "is.null" || value.startsWith("in.")) return postgrestColumnMatches(row, key, value);
        if (key === "or" && value.includes("inbound_event_id.eq.")) return value.slice(1, -1).split(",").some((term) => {
          const [column, operator, ...parts] = term.split(".");
          if (operator !== "eq") throw new Error("Unsupported fixture OR predicate.");
          return String(row[column!]) === parts.join(".");
        });
        if (key === "or" && value.includes("project_id.")) return value.slice(1, -1).split(",").some((term) =>
          term === "project_id.is.null" ? row.project_id === null || row.project_id === undefined :
            term.startsWith("project_id.eq.") && row.project_id === term.slice("project_id.eq.".length));
        return true;
      }));
      return Response.json(single ? rows[0] ?? null : rows);
    }
    const params = JSON.parse(await request.text()) as Row;
    if (request.method === "PATCH" && tables[table]) {
      const rows = tables[table]!.filter((row) => [...url.searchParams].every(([key, value]) =>
        key === "select" ? true : postgrestColumnMatches(row, key, value)));
      for (const row of rows) Object.assign(row, params);
      return Response.json(single ? rows[0] ?? null : rows);
    }
    if (table === "rpc/append_tool_call_receipt_atomic") {
      const receipts = tables.tool_call_receipts!;
      const previous = receipts.filter((row) => row.actor_id === params.p_actor_id && row.workspace_id === params.p_workspace_id &&
        row.project_id === params.p_project_id && row.session_id === params.p_session_id).at(-1);
      const sequence = Number(previous?.sequence ?? 0) + 1;
      const fragments: Record<string, string> = { ...params.p_receipt_hash_fields as Record<string, string>, sequence: String(sequence),
        ...(previous ? { previousReceiptHash: JSON.stringify(previous.receipt_hash) } : {}) };
      const hashPayload = `{${Object.keys(fragments).sort().map((key) => `${JSON.stringify(key)}:${fragments[key]}`).join(",")}}`;
      const row = postgrestTimestampRow({ id: params.p_id, workspace_id: params.p_workspace_id, project_id: params.p_project_id,
        owner_id: params.p_owner_id, scope: params.p_scope, actor_id: params.p_actor_id, session_id: params.p_session_id,
        approval_id: params.p_approval_id, tool_name: params.p_tool_name, risk: params.p_risk,
        input_hash: params.p_input_hash, output_hash: params.p_output_hash, status: params.p_status,
        idempotency_key: params.p_idempotency_key, request_hash: params.p_request_hash,
        previous_receipt_hash: previous?.receipt_hash ?? null, sequence,
        receipt_hash: createHash("sha256").update(hashPayload).digest("hex"), safe_summary: params.p_safe_summary,
        metadata: params.p_metadata, started_at: params.p_started_at, completed_at: params.p_completed_at });
      receipts.push(row);
      return Response.json(row);
    }
    if (table === "rpc/record_inbound_event_dispatch_once") {
      dispatchCalls.push(params);
      if (dispatchFailures-- > 0) return Response.json({ message: "fixture dispatch RPC interruption" }, { status: 400 });
      // Match the SQL index/RPC: registration is NOT part of hosted uniqueness.
      const existing = tables.inbound_events!.find((row) => row.workspace_id === params.p_workspace_id &&
        (row.project_id ?? null) === params.p_project_id && row.source_provider === params.p_source_provider &&
        row.source_event === params.p_source_event && row.idempotency_key === params.p_idempotency_key);
      const existingTask = tables.workflow_tasks!.find((row) => row.id === existing?.workflow_task_id);
      // SQL retains accepted input on a pending row and updates only its dispatch linkage.
      const event: Row = existingTask ? existing! : { ...(existing ?? {
        id: params.p_event_id, workspace_id: params.p_workspace_id, project_id: params.p_project_id,
        trigger_id: options.committedTrigger ?? params.p_trigger_id, actor_id: params.p_actor_id, surface: params.p_surface,
        source_provider: params.p_source_provider, source_event: params.p_source_event,
        external_event_id: params.p_external_event_id, idempotency_key: params.p_idempotency_key,
        payload_hash: params.p_payload_hash, safe_payload: params.p_safe_payload, orphaned: false,
        received_at: params.p_received_at, metadata: params.p_event_metadata
      }), metadata: { ...existing?.metadata as Row, ...params.p_event_metadata as Row },
        status: "dispatched", dispatched_at: params.p_dispatched_at,
        workflow_task_id: params.p_task_id
      };
      // Fault injection represents an incompatible durable RPC result, including when
      // acceptance was already recorded separately before materialization.
      if (options.committedTrigger) event.trigger_id = options.committedTrigger;
      const task: Row = existingTask ?? {
        id: params.p_task_id, workspace_id: params.p_workspace_id, project_id: params.p_project_id, scope: "project",
        actor_id: params.p_actor_id, assigned_actor_id: params.p_assigned_actor_id, kind: "triggered-run", status: "waiting_agent",
        title: params.p_task_title, description: params.p_task_description,
        target_tool_name: options.committedTarget ?? params.p_target_tool_name, target_workflow_id: params.p_target_workflow_id,
        safe_input: params.p_safe_input, receipt_id: params.p_receipt_id, idempotency_key: params.p_task_idempotency_key,
        source_receipt_ids: params.p_source_receipt_ids, inbound_event_id: event.id, trigger_id: event.trigger_id,
        created_at: params.p_dispatched_at, updated_at: params.p_dispatched_at, metadata: params.p_task_metadata
      };
      if (!existingTask) {
        tables.inbound_events = [...tables.inbound_events!.filter((row) => row.id !== event.id), event];
        tables.workflow_tasks!.push(task);
      }
      if (dispatchFaults.loseResponse) {
        dispatchFaults.loseResponse = false;
        dispatchFaults.committed = structuredClone({ events: tables.inbound_events!, tasks: tables.workflow_tasks! });
        return Response.json({ message: "fixture response lost after commit" }, { status: 400 });
      }
      return Response.json({ event, ...(options.omitTask ? {} : { task }), dispatched: true });
    }
    if (request.method === "POST" && tables[table]) {
      const rows = Array.isArray(params) ? params as Row[] : [params];
      const inserted: Row[] = [];
      for (const row of rows) {
        // The SQL key excludes registration and treats the nullable project as one scope.
        const conflict = tables[table]!.some((item) => item.id === row.id || table === "inbound_events" &&
          item.workspace_id === row.workspace_id && (item.project_id ?? null) === (row.project_id ?? null) &&
          item.source_provider === row.source_provider && item.source_event === row.source_event &&
          item.idempotency_key === row.idempotency_key);
        if (!conflict) { tables[table]!.push(row); inserted.push(row); }
      }
      return Response.json(single ? inserted[0] ?? null : inserted);
    }
    throw new Error(`Unexpected fixture request: ${request.method} ${table}`);
  };
  const client = createClient(DB_FIXTURE_URL, DB_FIXTURE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false }, global: { fetch }
  });
  class FixtureStore extends SupabaseHubStore {
    override appendReceipt(receipt: ToolCallReceipt): ToolCallReceipt {
      if (receipt.toolName === "hub_gardener_run") gardenerAppends.push(receipt);
      return super.appendReceipt(receipt);
    }
  }
  const createStore = (dataset = datasetFixture()) => new FixtureStore(dataset, { url: DB_FIXTURE_URL, serviceRoleKey: DB_FIXTURE_KEY, client });
  const store = createStore();
  const registration = store.registerTrigger({ ...SCOPE, id: "wire-registration-alias", kind: "webhook", managedBy: "code",
    name: "wire-outcome", sourceProvider: "fixture", sourceEvent: "arrived", targetToolName: "fixture.read", now: NOW }).registration;
  const input = { ...SCOPE, triggerId: registration.id, sourceProvider: "fixture", sourceEvent: "arrived",
    idempotencyKey: "wire-delivery", safePayload: { action: "original" }, now: NOW };
  const coldStore = () => {
    const dataset = datasetFixture();
    dataset.triggerRegistrations = [{ ...registration, id: deterministicUuid(`trigger-registration:${registration.id}`) }];
    dataset.inboundEvents = tables.inbound_events!.map(mapInboundEventRow);
    dataset.workflowTasks = tables.workflow_tasks!.map(mapWorkflowTaskRow);
    dataset.receipts = tables.tool_call_receipts!.map(mapReceiptRow);
    return createStore(dataset);
  };
  const windowedStore = () => createStore({ ...structuredClone(store.snapshot()), inboundEvents: [], workflowTasks: [], receipts: [] });
  return { store, input, registration, tables, dispatchCalls, coldStore, createStore, windowedStore, receiptReads, eventReads, gardenerAppends, requestHooks, dispatchFaults, client };
}

afterEach(() => vi.useRealTimers());

describe("trigger outcome projection after durable adapter mapping", () => {
  it("applies identical quoted IN semantics to fixture reads and lifecycle PATCHes", async () => {
    const fixture = adapterFixture();
    const selected = ["plain", "comma,value", "parenthesis(value)", 'escaped"quote', "back\\slash", "null"];
    const providers = [...selected, "comma", "value", "unselected", null];
    fixture.tables.inbound_events = providers.map((source_provider, id) => ({ id, source_provider, status: "received" }));
    const expression = '(plain,"comma,value","parenthesis(value)","escaped\\"quote","back\\\\slash",null)';
    const expected = fixture.tables.inbound_events.filter((row) => selected.includes(row.source_provider as string));
    const read = await fixture.client.from("inbound_events").select("*").filter("source_provider", "in", expression);
    expect(read.error).toBeNull();
    expect(read.data).toEqual(expected);
    const serialized = await fixture.client.from("inbound_events").select("*").in("source_provider", selected);
    expect(serialized.error).toBeNull();
    expect(serialized.data).toEqual(expected);
    const updated = await fixture.client.from("inbound_events").update({ status: "queued" })
      .filter("source_provider", "in", expression).select("*");
    expect(updated.error).toBeNull();
    expect(updated.data).toEqual(expected.map((row) => ({ ...row, status: "queued" })));
    expect(fixture.tables.inbound_events).toEqual(providers.map((source_provider, id) => ({ id, source_provider,
      status: selected.includes(source_provider as string) ? "queued" : "received" })));
  });

  it.each(["queued", "failed", "dispatched"] as const)("a %s PATCH checks lifecycle status after its acceptance read", async (proposal) => {
    const fixture = adapterFixture();
    await recordOnly(fixture.store, { ...fixture.input, status: "queued" });
    await fixture.store.flush();
    const accepted = mapInboundEventRow(structuredClone(fixture.tables.inbound_events![0]!));
    const other = fixture.windowedStore();
    let committed: { events: Row[]; tasks: Row[] } | undefined;
    fixture.requestHooks.beforeRequest = async (table, method) => {
      if (committed || table !== "inbound_events" || method !== "PATCH") return;
      // Disable the hook before dispatch's nested writes. This dispatch lands after
      // the stale writer's acceptance SELECT and before its lifecycle UPDATE.
      fixture.requestHooks.beforeRequest = undefined;
      await recordInboundEventAndDispatchViaStore(other, fixture.input);
      await other.flush();
      committed = structuredClone({ events: fixture.tables.inbound_events!, tasks: fixture.tables.workflow_tasks! });
    };
    fixture.store.appendInboundEvent({ ...accepted, status: proposal });
    await fixture.store.flush();
    expect(committed).toBeDefined();
    expect(fixture.tables.inbound_events).toEqual(committed!.events);
    expect(fixture.tables.workflow_tasks).toEqual(committed!.tasks);
  });

  it.each(["queued", "received"] as const)("preserves committed dispatch when a %s event's RPC response is lost", async (status) => {
    const fixture = adapterFixture();
    await recordOnly(fixture.store, { ...fixture.input, status });
    await fixture.store.flush();
    const cold = fixture.windowedStore();
    fixture.dispatchFaults.loseResponse = true;
    let thrown = "";
    try { await recordInboundEventAndDispatchViaStore(cold, fixture.input); }
    catch (error) { thrown = error instanceof Error ? error.message : String(error); }
    await cold.flush();
    expect(thrown).toContain("record_inbound_event_dispatch_once");
    expect(fixture.dispatchFaults.committed).toBeDefined();
    expect(fixture.tables.inbound_events).toEqual(fixture.dispatchFaults.committed!.events);
    expect(fixture.tables.workflow_tasks).toEqual(fixture.dispatchFaults.committed!.tasks);
    expect(fixture.tables.workflow_tasks).toHaveLength(1);
    expect(fixture.tables.tool_call_receipts!.map((row) => row.tool_name)).toEqual([
      "hub_trigger_ingress", "hub_create_workflow_task", "hub_trigger_dispatch_interrupted"
    ]);
  });

  it("preserves dispatched linkage when a queued payload-conflict redelivery races dispatch", async () => {
    const fixture = adapterFixture();
    await recordOnly(fixture.store, { ...fixture.input, status: "queued" });
    await fixture.store.flush();
    const cold = fixture.windowedStore();
    const other = fixture.windowedStore();
    let raced = false;
    let committed: { events: Row[]; tasks: Row[] } | undefined;
    fixture.requestHooks.beforeRequest = async (table) => {
      // Admission already hydrated the queued row. Dispatch in the other process
      // before this writer persists its rejection receipt and queued diagnostic copy.
      if (raced || table !== "rpc/append_tool_call_receipt_atomic") return;
      raced = true;
      const result = await recordInboundEventAndDispatchViaStore(other, fixture.input);
      await other.flush();
      expect(result.dispatched).toBe(true);
      committed = structuredClone({ events: fixture.tables.inbound_events!, tasks: fixture.tables.workflow_tasks! });
    };
    const replay = await recordOnly(cold, { ...fixture.input, status: "received", safePayload: { action: "replacement" } });
    await cold.flush();
    expect(raced).toBe(true);
    expect(replay.replayConflict).toBe("payload-conflict");
    expect(fixture.tables.inbound_events).toEqual(committed!.events);
    expect(fixture.tables.workflow_tasks).toEqual(committed!.tasks);
    const reader = fixture.coldStore();
    expect(readInboundEventOutcome(reader.snapshot(), reader.snapshot().inboundEvents[0]!)).toMatchObject({
      state: "dispatched", reason: "task-materialized", linkRepairRequired: false
    });
    const again = await recordInboundEventAndDispatchViaStore(fixture.windowedStore(), fixture.input);
    expect(again.dispatched).toBe(true);
    expect(fixture.tables.inbound_events).toEqual(committed!.events);
    expect(fixture.tables.workflow_tasks).toEqual(committed!.tasks);
    expect(new Set(fixture.tables.workflow_tasks!.map((row) => row.id)).size).toBe(1);
  });

  it.each((["received", "queued", "failed"] as const).flatMap((proposal) =>
    (["received", "queued", "dispatched", "failed"] as const).map((status) => ({ proposal, status }))))(
    "a stale $proposal persistence only advances accepted $status input", async ({ proposal, status }) => {
    const fixture = adapterFixture();
    if (status === "dispatched") await recordInboundEventAndDispatchViaStore(fixture.store, fixture.input);
    else await recordOnly(fixture.store, { ...fixture.input, status });
    await fixture.store.flush();
    const before = structuredClone(fixture.tables);
    const acceptedRow = before.inbound_events![0]!;
    const accepted = mapInboundEventRow(acceptedRow);
    const diagnosticId = deterministicUuid("stale-lifecycle-diagnostic");
    const metadata: Row = { ...accepted.metadata, triggerDiagnosticReceiptIds: [diagnosticId] };
    delete metadata.workflowTaskIdempotencyKey;
    delete metadata.triggerDispatchReceiptId;
    const stale = { ...accepted, status: proposal, metadata, workflowTaskId: undefined, dispatchedAt: undefined,
      queuedAt: proposal === "queued" ? NOW : undefined, failedAt: proposal === "failed" ? NOW : undefined,
      error: proposal === "failed" ? "stale failure" : undefined };
    const advances = proposal === "received" ? status === "received"
      : status === "received" || status === "queued" || proposal === "failed" && status === "failed";
    const expected = !advances ? before : { ...before, inbound_events: [{ ...acceptedRow,
      ...(proposal === "received" ? {} : { status: proposal, queued_at: stale.queuedAt ?? null,
        dispatched_at: null, failed_at: stale.failedAt ?? null, workflow_task_id: null,
        error: stale.error ?? null }), metadata }] };
    fixture.store.appendInboundEvent(stale);
    await fixture.store.flush();
    expect(fixture.tables).toEqual(expected);

    // An ignored insert conflict never authorizes replacement of accepted bytes.
    fixture.store.appendInboundEvent({ ...stale, safePayload: { action: "replacement" } });
    await expect(fixture.store.flush()).rejects.toThrow("Inbound event insert conflict cannot replace accepted input.");
    expect(fixture.tables).toEqual(expected);
  });

  it.each([false, true])("a dispatched copy cannot clear task linkage or dispatch time (diagnostics=%s)", async (diagnostics) => {
    const fixture = adapterFixture();
    await recordInboundEventAndDispatchViaStore(fixture.store, fixture.input);
    await fixture.store.flush();
    const before = structuredClone(fixture.tables);
    const accepted = mapInboundEventRow(before.inbound_events![0]!);
    const diagnosticId = deterministicUuid("dispatched-copy-diagnostic");
    fixture.store.appendInboundEvent({ ...accepted, workflowTaskId: undefined, dispatchedAt: undefined,
      metadata: { unrelated: "stale replacement", ...(diagnostics ? { triggerDiagnosticReceiptIds: [diagnosticId] } : {}) } });
    await fixture.store.flush();
    expect(fixture.tables).toEqual(diagnostics ? { ...before, inbound_events: [{ ...before.inbound_events![0],
      metadata: { ...before.inbound_events![0]!.metadata as Row, triggerDiagnosticReceiptIds: [diagnosticId] } }] } : before);
  });

  it.each(["both", "task", "time"] as const)("only fills missing dispatched linkage (%s), preserving committed values", async (missing) => {
    const fixture = adapterFixture();
    await recordInboundEventAndDispatchViaStore(fixture.store, fixture.input);
    await fixture.store.flush();
    const complete = structuredClone(fixture.tables.inbound_events![0]!);
    const row = fixture.tables.inbound_events![0]!;
    if (missing !== "time") row.workflow_task_id = null;
    if (missing !== "task") row.dispatched_at = null;
    else row.dispatched_at = "2026-10-09T12:00:01.120Z";
    const before = structuredClone(fixture.tables);
    fixture.store.appendInboundEvent(mapInboundEventRow(complete));
    await fixture.store.flush();
    expect(fixture.tables).toEqual({ ...before, inbound_events: [{ ...before.inbound_events![0],
      workflow_task_id: complete.workflow_task_id,
      dispatched_at: missing === "task" ? before.inbound_events![0]!.dispatched_at : complete.dispatched_at }] });
  });

  it("a racing dispatched diagnostic writer cannot lose accepted binding, dispatch receipt or other diagnostics", async () => {
    const fixture = adapterFixture();
    await recordInboundEventAndDispatchViaStore(fixture.store, fixture.input);
    await fixture.store.flush();
    const stale = mapInboundEventRow(structuredClone(fixture.tables.inbound_events![0]!));
    let concurrent: Record<string, Row[]> | undefined;
    fixture.requestHooks.beforeRequest = async (table, method) => {
      if (table !== "inbound_events" || method !== "PATCH") return;
      const row = fixture.tables.inbound_events![0]!;
      row.metadata = { ...row.metadata as Row, triggerDiagnosticReceiptIds: [deterministicUuid("other-diagnostic")],
        triggerDispatchReceiptId: deterministicUuid("other-dispatch-receipt") };
      concurrent = structuredClone(fixture.tables);
    };
    fixture.store.appendInboundEvent({ ...stale, metadata: { ...stale.metadata,
      triggerDiagnosticReceiptIds: [deterministicUuid("stale-diagnostic")] } });
    await fixture.store.flush();
    expect(concurrent).toBeDefined();
    expect(fixture.tables).toEqual(concurrent);
  });

  it("a dispatched repair checks missing linkage inside UPDATE after its acceptance read", async () => {
    const fixture = adapterFixture();
    await recordInboundEventAndDispatchViaStore(fixture.store, fixture.input);
    await fixture.store.flush();
    const complete = mapInboundEventRow(structuredClone(fixture.tables.inbound_events![0]!));
    fixture.tables.inbound_events![0]!.workflow_task_id = null;
    fixture.tables.inbound_events![0]!.dispatched_at = null;
    let concurrent: Record<string, Row[]> | undefined;
    fixture.requestHooks.beforeRequest = async (table, method) => {
      if (table !== "inbound_events" || method !== "PATCH") return;
      fixture.tables.inbound_events![0]!.workflow_task_id = deterministicUuid("concurrent-dispatched-task");
      fixture.tables.inbound_events![0]!.dispatched_at = "2026-10-09T12:00:01.120Z";
      concurrent = structuredClone(fixture.tables);
    };
    fixture.store.appendInboundEvent(complete);
    await fixture.store.flush();
    expect(concurrent).toBeDefined();
    expect(fixture.tables).toEqual(concurrent);
  });

  it("a received redelivery of dispatched input only appends its rejection evidence references", async () => {
    const fixture = adapterFixture();
    await recordInboundEventAndDispatchViaStore(fixture.store, fixture.input);
    const before = structuredClone(fixture.tables.inbound_events!);
    const tasks = structuredClone(fixture.tables.workflow_tasks!);
    const cold = fixture.windowedStore();
    const replay = await recordOnly(cold, { ...fixture.input,
      status: "received", safePayload: { action: "replacement" } });
    await cold.flush();
    expect(replay.replayConflict).toBe("payload-conflict");
    expect(fixture.tables.inbound_events).toEqual([{ ...before[0], metadata: {
      ...before[0]!.metadata as Row, triggerDiagnosticReceiptIds: [replay.rejectionReceipt!.id]
    } }]);
    expect(fixture.tables.workflow_tasks).toEqual(tasks);
    expect(fixture.tables.tool_call_receipts!.map((row) => row.tool_name)).toEqual([
      "hub_trigger_ingress", "hub_create_workflow_task", "hub_trigger_replay_rejected"
    ]);
  });

  it("rejects direct synchronous hosted replay before receipts or tasks can mutate", async () => {
    const fixture = adapterFixture();
    await recordOnly(fixture.store, fixture.input);
    await fixture.store.flush();
    const cold = fixture.createStore(datasetFixture());
    const replacement = { ...fixture.input, safePayload: { action: "replacement" } };
    const before = cold.snapshot();

    expect(() => cold.recordInboundEvent(replacement)).toThrow(/async authoritative-admission adapter/);
    expect(() => cold.recordInboundEventAndDispatch(replacement)).toThrow(/async authoritative-admission adapter/);
    expect(cold.snapshot().receipts).toHaveLength(before.receipts.length);
    expect(cold.snapshot().workflowTasks).toHaveLength(before.workflowTasks.length);
    expect(cold.snapshot().inboundEvents).toHaveLength(before.inboundEvents.length);
  });

  it("key-loads a committed gardener pass before retrying an event whose dispatch link never landed", async () => {
    const fixture = adapterFixture();
    fixture.store.appendTriggerRegistration({ ...fixture.registration, kind: "gardener-pass", targetToolName: undefined });
    fixture.store.snapshot().workspaces[0]!.settings = { gardener: { enabled: true } };
    fixture.tables.workspaces![0]!.settings = { gardener: { enabled: true } };
    const first = await recordInboundEventAndDispatchViaStore(fixture.store, fixture.input);
    await fixture.store.flush();
    expect(first).toMatchObject({ dispatched: true, receipt: { toolName: "hub_gardener_run" } });
    const event = fixture.tables.inbound_events![0]!;
    event.status = "received";
    event.workflow_task_id = null;
    const metadata = { ...event.metadata as Row };
    delete metadata.triggerDispatchReceiptId;
    event.metadata = metadata;
    const count = fixture.gardenerAppends.length;
    const retry = await recordInboundEventAndDispatchViaStore(fixture.windowedStore(), fixture.input);
    expect(retry).toMatchObject({ dispatched: true, receipt: { id: first.receipt!.id } });
    expect(fixture.gardenerAppends).toHaveLength(count);
    expect(fixture.dispatchCalls).toHaveLength(0);
  });

  it("retains accepted input and interruption evidence after a real hosted dispatch RPC failure", async () => {
    const fixture = adapterFixture({ failDispatchCount: 1 });
    await expect(recordInboundEventAndDispatchViaStore(fixture.store, fixture.input)).rejects.toThrow(/dispatch.*rpc failed/);
    expect(fixture.tables.inbound_events).toHaveLength(1);
    const cold = fixture.createStore();
    await cold.refresh({ workspaceId: WS, projectId: PROJECT }, { sections: ["execution"] });
    expect(readInboundEventOutcome(cold.snapshot(), cold.snapshot().inboundEvents[0]!)).toMatchObject({
      state: "unresolved", reason: "dispatch-interrupted", acceptance: "receipted",
      diagnosticCoverage: "referenced-receipts-only", interruptedReceiptIds: [expect.any(String)] });
    const retry = await recordInboundEventAndDispatchViaStore(fixture.windowedStore(), fixture.input);
    expect(retry).toMatchObject({ dispatched: true, task: { safeInput: { action: "original" } } });
    expect(fixture.tables.workflow_tasks).toHaveLength(1);
  });

  it("bounds diagnostic preload for the refresh while retaining every acceptance pointer", async () => {
    const fixture = adapterFixture();
    // This case exercises refresh, not 297 serial hosted admissions. Generate the same signed
    // admission/replay evidence in memory, then expose its durable row shape through fixture HTTP.
    // Neighboring tests keep admission, persistence and replay on the real Supabase adapter.
    const admission = new InMemoryHubStore(fixture.store.snapshot());
    const diagnosticIds: string[] = [];
    for (let eventIndex = 0; eventIndex < 9; eventIndex++) {
      const input = { ...fixture.input, idempotencyKey: `diagnostic-${eventIndex}` };
      admission.recordInboundEvent(input);
      for (let attempt = 0; attempt < 32; attempt++) {
        diagnosticIds.push(admission.recordInboundEvent({ ...input, safePayload: { attempt } }).rejectionReceipt!.id);
      }
    }
    // Persist the registration through its existing adapter seam; only the bulk read fixture is seeded.
    await fixture.store.flush();
    const toRow = (record: object): Row => Object.fromEntries(Object.entries(record).map(([key, value]) => [
      key === "riskLevel" ? "risk" : key.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`), value ?? null
    ]));
    const admitted = admission.snapshot();
    fixture.tables.inbound_events = admitted.inboundEvents.map((event) => ({ ...toRow(event),
      trigger_id: deterministicUuid(`trigger-registration:${fixture.registration.id}`) }));
    fixture.tables.tool_call_receipts = admitted.receipts.map((receipt) => postgrestTimestampRow({
      ...toRow(receipt), owner_id: OWNER, scope: "project"
    }));
    expect(fixture.tables.inbound_events).toHaveLength(9);
    expect(new Set(diagnosticIds).size).toBe(288);
    expect(fixture.tables.tool_call_receipts).toHaveLength(297);
    for (const event of admitted.inboundEvents) expect(event.metadata?.triggerDiagnosticReceiptIds).toHaveLength(32);
    for (const row of fixture.tables.tool_call_receipts) {
      const { receiptHash, ...body } = mapReceiptRow(row);
      expect(receiptHash).toBe(hashReceipt(body));
    }
    fixture.receiptReads.length = 0;
    const cold = fixture.createStore();
    await cold.refresh({ workspaceId: WS, projectId: PROJECT }, { sections: ["execution"] });
    expect(cold.snapshot().inboundEvents).toHaveLength(9);
    expect(cold.snapshot().inboundEvents.map((event) => event.id).sort()).toEqual(admitted.inboundEvents.map((event) => event.id).sort());
    const queriedIds = new Set(fixture.receiptReads.flatMap((url) => url.searchParams.get("id")?.slice(4, -1).split(",") ?? []));
    expect(diagnosticIds.filter((id) => queriedIds.has(String(id))).length).toBe(256);
    expect(cold.snapshot().inboundEvents.every((event) => cold.snapshot().receipts.some((receipt) =>
      receipt.id === event.metadata?.triggerIngressReceiptId))).toBe(true);
    expect(cold.snapshot().inboundEvents.every((event) =>
      readInboundEventOutcome(cold.snapshot(), event).acceptance === "receipted")).toBe(true);
    expect(cold.snapshot().inboundEvents.some((event) =>
      readInboundEventOutcome(cold.snapshot(), event).diagnosticCoverage === "incomplete")).toBe(true);
  });

  it.each(["malformed", "foreign-workspace", "foreign-project"])("execution-only refresh filters %s metadata receipt pointers", async (kind) => {
    const fixture = adapterFixture();
    await recordOnly(fixture.store, fixture.input);
    await fixture.store.flush();
    const foreignId = "10000000-0000-4000-8000-000000000099";
    if (kind !== "malformed") fixture.tables.tool_call_receipts!.push({ ...fixture.tables.tool_call_receipts![0], id: foreignId,
      ...(kind === "foreign-workspace" ? { workspace_id: foreignId } : { project_id: foreignId }) });
    const pointer = kind === "malformed" ? "not-a-uuid" : foreignId;
    const event = fixture.tables.inbound_events![0]!;
    event.metadata = { ...event.metadata as Row, triggerIngressReceiptId: pointer, triggerDispatchReceiptId: pointer,
      triggerDiagnosticReceiptIds: [pointer] };
    fixture.receiptReads.length = 0;
    const cold = fixture.createStore();
    await expect(cold.refresh({ workspaceId: WS, projectId: PROJECT }, { sections: ["execution"] })).resolves.toBeDefined();
    expect(cold.snapshot().receipts.some((receipt) => receipt.id === foreignId)).toBe(false);
    expect(fixture.receiptReads.every((url) => !url.searchParams.get("id")?.includes("not-a-uuid"))).toBe(true);
    expect(readInboundEventOutcome(cold.snapshot(), cold.snapshot().inboundEvents[0]!)).toMatchObject({
      state: "unresolved", acceptance: "legacy-or-unavailable" });
  });

  it("binds durable receipt IDs after a failed dispatch RPC and fresh-store retry", async () => {
    const fixture = adapterFixture({ failDispatchCount: 1 });
    await expect(recordInboundEventAndDispatchViaStore(fixture.store, fixture.input)).rejects.toThrow(/dispatch.*rpc failed/);
    expect(fixture.tables.workflow_tasks).toHaveLength(0);
    const retry = await recordInboundEventAndDispatchViaStore(fixture.windowedStore(), fixture.input);
    const ids = new Set(fixture.tables.tool_call_receipts!.map((row) => row.id));
    expect(ids.has(retry.event.metadata!.triggerIngressReceiptId)).toBe(true);
    expect(ids.has(retry.event.metadata!.triggerDispatchReceiptId)).toBe(true);
    expect(fixture.tables.tool_call_receipts!.filter((row) => row.tool_name === "hub_trigger_ingress")).toHaveLength(1);
    expect(fixture.tables.workflow_tasks).toHaveLength(1);
    const cold = fixture.createStore();
    await cold.refresh({ workspaceId: WS, projectId: PROJECT }, { sections: ["execution"] });
    expect(readInboundEventOutcome(cold.snapshot(), cold.snapshot().inboundEvents[0]!)).toMatchObject({
      state: "dispatched", acceptance: "receipted", task: { id: retry.task!.id } });
  });

  it("binds the persisted ingress ID when record-only retry reuses a preparatory receipt", async () => {
    const fixture = adapterFixture();
    await recordOnly(fixture.store, fixture.input);
    await fixture.store.flush();
    // Model a receipt-only partial commit without manufacturing a second receipt.
    fixture.tables.inbound_events = [];
    const cold = fixture.windowedStore();
    const retry = await recordOnly(cold, fixture.input);
    await cold.flush();
    expect(fixture.tables.tool_call_receipts).toHaveLength(1);
    expect(fixture.tables.inbound_events![0]!.metadata).toMatchObject({ triggerIngressReceiptId: retry.ingressReceipt!.id });
    const refreshed = fixture.createStore();
    await refreshed.refresh({ workspaceId: WS, projectId: PROJECT }, { sections: ["execution"] });
    expect(readInboundEventOutcome(refreshed.snapshot(), refreshed.snapshot().inboundEvents[0]!)).toMatchObject({
      state: "pending", acceptance: "receipted" });
  });

  it.each(["received", "queued"] as const)("record-only cold replay preserves accepted %s input and records rejection", async (status) => {
    const fixture = adapterFixture();
    const accepted = await recordOnly(fixture.store, { ...fixture.input, status });
    await fixture.store.flush();
    const cold = fixture.windowedStore();
    const replay = await recordOnly(cold, { ...fixture.input, status, safePayload: { action: "replacement" } });
    await cold.flush();
    expect(replay).toMatchObject({ idempotent: true, replayConflict: "payload-conflict",
      event: { id: accepted.event.id, safePayload: { action: "original" } } });
    expect(replay.rejectionReceipt).toBeDefined();
    expect(fixture.tables.tool_call_receipts!.filter((row) => row.tool_name === "hub_trigger_ingress")).toHaveLength(1);
    expect(fixture.tables.inbound_events![0]!).toMatchObject({ safe_payload: { action: "original" },
      metadata: { triggerIngressReceiptId: accepted.ingressReceipt!.id } });
    const dispatched = await recordInboundEventAndDispatchViaStore(fixture.windowedStore(), fixture.input);
    expect(dispatched).toMatchObject({ dispatched: true, task: { safeInput: { action: "original" } } });
  });

  it.each(["received", "queued"] as const)("record-only cold replay refuses cross-registration %s collisions before mutation", async (status) => {
    const fixture = adapterFixture();
    await recordOnly(fixture.store, { ...fixture.input, status });
    const other = fixture.store.registerTrigger({ ...SCOPE, id: "wire-record-other", kind: "webhook", managedBy: "code",
      name: "wire-record-other", sourceProvider: "fixture", sourceEvent: "arrived", targetToolName: "fixture.other", now: NOW }).registration;
    await fixture.store.flush();
    const before = structuredClone(fixture.tables);
    const cold = fixture.windowedStore();
    await expect(recordOnly(cold, { ...fixture.input, triggerId: other.id, status })).rejects.toThrow(/already bound to another registration/);
    await cold.flush();
    expect(fixture.tables).toEqual(before);
    expect(fixture.dispatchCalls).toHaveLength(0);
  });

  it("record-only cold replay does not mint acceptance when the bound receipt is missing", async () => {
    const fixture = adapterFixture();
    await recordOnly(fixture.store, fixture.input);
    await fixture.store.flush();
    fixture.tables.tool_call_receipts = [];
    const cold = fixture.windowedStore();
    const replay = await recordOnly(cold, fixture.input);
    await cold.flush();
    expect(replay.idempotent).toBe(true);
    expect(replay.ingressReceipt).toBeUndefined();
    expect(fixture.tables.tool_call_receipts).toHaveLength(0);
  });

  it.each([false, true])("retains rejected replay receipts through a fresh execution-only refresh (dispatched=%s)", async (dispatched) => {
    const fixture = adapterFixture();
    if (dispatched) await recordInboundEventAndDispatchViaStore(fixture.store, fixture.input);
    else await recordOnly(fixture.store, fixture.input);
    const replay = dispatched
      ? await recordInboundEventAndDispatchViaStore(fixture.store, { ...fixture.input, safePayload: { action: "replacement" } })
      : await recordOnly(fixture.store, { ...fixture.input, safePayload: { action: "replacement" } });
    await fixture.store.flush();
    fixture.receiptReads.length = 0;
    const cold = fixture.createStore();
    await cold.refresh({ workspaceId: WS, projectId: PROJECT }, { sections: ["execution"] });
    const event = cold.snapshot().inboundEvents.find((row) => row.id === replay.event.id)!;

    expect(readInboundEventOutcome(cold.snapshot(), event)).toMatchObject({ state: dispatched ? "dispatched" : "pending",
      rejectedReplayReceiptIds: [replay.rejectionReceipt!.id], diagnosticCoverage: "referenced-receipts-only" });
    expect(event.metadata?.triggerDiagnosticReceiptIds).toEqual([replay.rejectionReceipt!.id]);
    expect(fixture.receiptReads.every((url) => url.searchParams.get("id")?.startsWith("in.("))).toBe(true);
  });

  it("retains dispatch interruption receipts through a fresh execution-only refresh", async () => {
    const fixture = adapterFixture({ failDispatchCount: 1 });
    await expect(recordInboundEventAndDispatchViaStore(fixture.store, fixture.input)).rejects.toThrow(/dispatch.*rpc failed/);
    fixture.receiptReads.length = 0;
    const cold = fixture.createStore();
    await cold.refresh({ workspaceId: WS, projectId: PROJECT }, { sections: ["execution"] });
    const event = cold.snapshot().inboundEvents[0]!;

    expect(readInboundEventOutcome(cold.snapshot(), event)).toMatchObject({ state: "unresolved", reason: "dispatch-interrupted",
      interruptedReceiptIds: [expect.any(String)], diagnosticCoverage: "referenced-receipts-only" });
    expect(fixture.tables.workflow_tasks).toHaveLength(0);
    expect(fixture.receiptReads.every((url) => url.searchParams.get("id")?.startsWith("in.("))).toBe(true);
  });

  it("exposes a missing diagnostic reference after fresh refresh instead of claiming clean pending work", async () => {
    const fixture = adapterFixture();
    await recordOnly(fixture.store, fixture.input);
    const replay = await recordOnly(fixture.store, { ...fixture.input, safePayload: { action: "replacement" } });
    await fixture.store.flush();
    // Model durable loss independently of the reader: the referenced receipt is gone.
    fixture.tables.inbound_events![0]!.metadata = { ...fixture.tables.inbound_events![0]!.metadata as Row,
      triggerDiagnosticReceiptIds: [replay.rejectionReceipt!.id] };
    fixture.tables.tool_call_receipts = fixture.tables.tool_call_receipts!.filter((row) => row.id !== replay.rejectionReceipt!.id);
    const cold = fixture.createStore();
    await cold.refresh({ workspaceId: WS, projectId: PROJECT }, { sections: ["execution"] });
    const event = cold.snapshot().inboundEvents.find((row) => row.id === replay.event.id)!;
    expect(readInboundEventOutcome(cold.snapshot(), event)).toMatchObject({ state: "unresolved",
      reason: "diagnostic-evidence-unavailable", diagnosticCoverage: "incomplete", rejectedReplayReceiptIds: [] });
    const retry = await recordInboundEventAndDispatchViaStore(fixture.windowedStore(), fixture.input);
    expect(retry.dispatched).toBe(false);
    expect(fixture.dispatchCalls).toHaveLength(0);
  });

  it("key-loads a windowed pending event before rejecting replacement bytes and dispatching only accepted input", async () => {
    const fixture = adapterFixture();
    const accepted = await recordOnly(fixture.store, fixture.input);
    await fixture.store.flush();
    const replay = await recordInboundEventAndDispatchViaStore(fixture.windowedStore(), {
      ...fixture.input, safePayload: { action: "replacement" }
    });

    expect(replay).toMatchObject({ dispatched: true, idempotent: true, replayConflict: "payload-conflict",
      event: { id: accepted.event.id, safePayload: { action: "original" } },
      task: { safeInput: { action: "original" } } });
    expect(replay.ingressReceipt?.id).toBe(accepted.ingressReceipt!.id);
    expect(fixture.tables.workflow_tasks).toHaveLength(1);
    expect(fixture.dispatchCalls[0]!.p_safe_input).toMatchObject({ action: "original" });
    for (const [key, value] of Object.entries({ workspace_id: WS, project_id: PROJECT,
      source_provider: "fixture", source_event: "arrived", idempotency_key: "wire-delivery" })) {
      expect(fixture.eventReads[0]!.searchParams.get(key)).toBe(`eq.${value}`);
    }
    expect(fixture.eventReads[0]!.searchParams.has("trigger_id")).toBe(false);
  });

  it.each([false, true])("refuses cross-registration explicit-key collisions before materialization (windowed=%s)", async (windowed) => {
    const fixture = adapterFixture();
    const accepted = await recordOnly(fixture.store, fixture.input);
    const other = fixture.store.registerTrigger({ ...SCOPE, id: "wire-second-alias", kind: "webhook", managedBy: "code",
      name: "wire-second", sourceProvider: "fixture", sourceEvent: "arrived", targetToolName: "fixture.other", now: NOW }).registration;
    await fixture.store.flush();
    const before = structuredClone(fixture.tables);
    await expect(recordInboundEventAndDispatchViaStore(windowed ? fixture.windowedStore() : fixture.store, {
      ...fixture.input, triggerId: other.id
    })).rejects.toThrow(/already bound to another registration/);
    expect(fixture.tables).toEqual(before);
    expect(fixture.tables.inbound_events![0]!.id).toBe(accepted.event.id);
    expect(fixture.dispatchCalls).toHaveLength(0);
  });

  it("refuses dispatch when the authoritative keyed event read fails", async () => {
    const fixture = adapterFixture({ failEventRead: true });
    await expect(recordInboundEventAndDispatchViaStore(fixture.store, fixture.input)).rejects.toThrow(/inbound event.*load/i);
    expect(fixture.dispatchCalls).toHaveLength(0);
    expect(fixture.tables.tool_call_receipts).toHaveLength(0);
  });

  it("does not invent acceptance for a windowed event whose bound receipt is unavailable", async () => {
    const fixture = adapterFixture();
    await recordOnly(fixture.store, fixture.input);
    await fixture.store.flush();
    fixture.tables.tool_call_receipts = [];
    const result = await recordInboundEventAndDispatchViaStore(fixture.windowedStore(), fixture.input);
    expect(result).toMatchObject({ dispatched: false, outcome: { state: "unresolved", reason: "acceptance-evidence-unavailable" } });
    expect(fixture.dispatchCalls).toHaveLength(0);
    expect(fixture.tables.workflow_tasks).toHaveLength(0);
  });

  it("recovers windowed committed work and its receipts without creating a second task", async () => {
    const fixture = adapterFixture();
    const first = await recordInboundEventAndDispatchViaStore(fixture.store, fixture.input);
    const replay = await recordInboundEventAndDispatchViaStore(fixture.windowedStore(), {
      ...fixture.input, safePayload: { action: "replacement" }
    });
    expect(replay).toMatchObject({ dispatched: true, replayConflict: "payload-conflict",
      event: { id: first.event.id }, task: { id: first.task!.id, safeInput: { action: "original" } } });
    expect(replay.ingressReceipt!.id).toBe(first.ingressReceipt!.id);
    expect(replay.outcome?.rejectedReplayReceiptIds).toEqual([replay.rejectionReceipt!.id]);
    expect(fixture.tables.workflow_tasks).toHaveLength(1);
  });

  it("retains a generated delivery key and original dispatch key on a windowed pending replay", async () => {
    const fixture = adapterFixture();
    const input = { ...fixture.input, idempotencyKey: undefined, externalEventId: "generated-windowed" };
    const accepted = await recordOnly(fixture.store, input);
    await fixture.store.flush();
    const replay = await recordInboundEventAndDispatchViaStore(fixture.windowedStore(), {
      ...input, safePayload: { action: "replacement" }
    });
    expect(replay).toMatchObject({ dispatched: true, replayConflict: "payload-conflict",
      event: { id: accepted.event.id, idempotencyKey: accepted.event.idempotencyKey },
      task: { idempotencyKey: accepted.ingressReceipt!.metadata!.dispatchKey, safeInput: { action: "original" } } });
    expect(fixture.tables.workflow_tasks).toHaveLength(1);
  });

  it("loads the bound acceptance receipt on an execution-only cold refresh without a receipt-window scan", async () => {
    const fixture = adapterFixture();
    const first = await recordInboundEventAndDispatchViaStore(fixture.store, fixture.input);
    fixture.receiptReads.length = 0;
    const cold = fixture.createStore();
    await cold.refresh({ workspaceId: WS, projectId: PROJECT }, { sections: ["execution"] });

    const event = cold.snapshot().inboundEvents.find((row) => row.id === first.event.id)!;
    expect(event).toBeDefined();
    expect(readInboundEventOutcome(cold.snapshot(), event)).toMatchObject({
      state: "dispatched", acceptance: "receipted", ingressReceiptId: first.ingressReceipt!.id,
      task: { id: first.task!.id }, targetDrift: false
    });
    expect(event.metadata?.triggerIngressReceiptId).toBe(first.ingressReceipt!.id);
    expect(fixture.receiptReads.length).toBeGreaterThan(0);
    expect(fixture.receiptReads.every((url) => url.searchParams.get("id")?.startsWith("in.("))).toBe(true);
  });

  it("keeps accepted unmaterialized input pending after an execution-only cold refresh", async () => {
    const fixture = adapterFixture();
    const accepted = await recordOnly(fixture.store, fixture.input);
    await fixture.store.flush();
    fixture.receiptReads.length = 0;
    const cold = fixture.createStore();
    await cold.refresh({ workspaceId: WS, projectId: PROJECT }, { sections: ["execution"] });

    const event = cold.snapshot().inboundEvents.find((row) => row.id === accepted.event.id)!;
    expect(readInboundEventOutcome(cold.snapshot(), event)).toMatchObject({
      state: "pending", reason: "awaiting-dispatch", acceptance: "receipted",
      ingressReceiptId: accepted.ingressReceipt!.id, targetDrift: false
    });
    expect(cold.snapshot().workflowTasks).toHaveLength(0);
    expect(fixture.receiptReads.every((url) => url.searchParams.get("id")?.startsWith("in.("))).toBe(true);
  });

  it("verifies receipt hashes and recovers the same event/task after alias and PostgREST timestamp mapping", async () => {
    const fixture = adapterFixture();
    const first = await recordInboundEventAndDispatchViaStore(fixture.store, fixture.input);
    expect(first).toMatchObject({ dispatched: true, outcome: { state: "dispatched", acceptance: "receipted", targetDrift: false } });
    expect(first.event.triggerId).toBe(deterministicUuid(`trigger-registration:${fixture.registration.id}`));
    const cold = fixture.coldStore();
    for (const receipt of cold.snapshot().receipts) {
      const { receiptHash, ...body } = receipt;
      expect(receiptHash).toBe(hashReceipt(body));
    }
    expect(readInboundEventOutcome(cold.snapshot(), cold.snapshot().inboundEvents[0]!)).toMatchObject({
      state: "dispatched", acceptance: "receipted", targetDrift: false
    });
    const replay = await recordInboundEventAndDispatchViaStore(cold, { ...fixture.input, triggerId: first.event.triggerId });
    expect(replay.dispatched).toBe(true);
    expect(replay.task?.id).toBe(first.task?.id);
    expect(replay.event.id).toBe(first.event.id);
    expect(fixture.tables.workflow_tasks).toHaveLength(1);
  });

  it("retains rejected replay evidence while sending only the original accepted bytes", async () => {
    const fixture = adapterFixture();
    await recordOnly(fixture.store, fixture.input);
    const result = await recordInboundEventAndDispatchViaStore(fixture.store, {
      ...fixture.input, safePayload: { action: "replacement" }
    });
    expect(result).toMatchObject({ dispatched: true, replayConflict: "payload-conflict" });
    expect(result.task?.safeInput.action).toBe("original");
    expect(result.outcome?.rejectedReplayReceiptIds).toEqual([result.rejectionReceipt!.id]);
    expect(fixture.dispatchCalls[0]!.p_safe_payload).toEqual({ action: "original" });
    expect(fixture.tables.tool_call_receipts!.some((row) => row.id === result.rejectionReceipt!.id)).toBe(true);
  });

  it.each([
    [{ committedTarget: "fixture.changed" }, "committed-target-mismatch"],
    [{ committedTrigger: "10000000-0000-4000-8000-000000000099" }, "committed-input-mismatch"],
    [{ omitTask: true }, "dispatch-evidence-unavailable"]
  ] as const)("does not reuse a successful plan verdict when committed evidence differs (%s)", async (options, reason) => {
    const fixture = adapterFixture(options);
    const result = await recordInboundEventAndDispatchViaStore(fixture.store, fixture.input);
    expect(result).toMatchObject({ dispatched: false, outcome: { state: "unresolved", reason } });
    expect(fixture.dispatchCalls).toHaveLength(1);
  });
});
