import type { SupabaseClient } from "@supabase/supabase-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_EMBEDDING_DIMENSIONS, type EmbeddingProvider } from "../src/embedding.js";
import { createDemoDataset } from "../src/fixtures.js";
import { buildSearchableRecords } from "../src/retrieval/records.js";
import { SupabaseHubStore } from "../src/supabase-store.js";
import { createSupabaseStoreContext } from "../src/supabase/context.js";
import {
  highVolumeEmbeddingFamily,
  RETRIEVAL_EMBEDDING_TABLES,
  receiptChatRepairBudget,
  retrievalEmbeddingTable
} from "../src/supabase/retrieval-embeddings.js";
import { resetRetrievalMaintenanceState, RETRIEVAL_MAINTENANCE_TABLE } from "../src/supabase/retrieval-maintenance.js";
import { runRetrievalEmbeddingMaintenance } from "../src/supabase/retrieval-runtime.js";
import {
  DEFAULT_TUNING,
  PROMOTED_TUNING_OVERRIDE_KEYS,
  validateTuningOverrideValues,
  validateTuningRegistry,
  type HubTuning
} from "../src/tuning/index.js";
import { HUBREV_P9_RECEIPT_CHAT_HOLD_SDK_IMPACT } from "../src/sdk-evolution.js";
import type { ContextBundleInput } from "../src/types.js";

// HUBREV-P9 / HUBREV-D3 valve 2. Once retrieval-index maintenance moved to the sync daemon
// (2026-09-21) it embedded every tool receipt and every hook event in reach: ~47k receipt/chat
// rows, ~0.8 GB, in four days, while the vector arm served no reads. These pin the hold: by default
// those two record families are not read, embedded or written by either maintenance path; the
// low-volume records sharing their tables (worklog, compaction artifacts, scratchpad notes) and
// every other table keep their repair; and a raised budget is a hard per-pass cap under the
// general limit.

const NOW = new Date("2026-09-24T12:00:00.000Z");
const KNOB = "retrieval.receiptChatRepairLimit";
const INPUT: ContextBundleInput = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  surface: "codex",
  task: "receipt chat embedding hold"
};

interface ClientCall {
  table: string;
  op: "select" | "insert" | "update" | "delete" | "upsert";
  payload?: unknown;
}

function fixedEmbeddingProvider(): EmbeddingProvider {
  return {
    name: "test-fixed-embedding",
    defaultModel: "test-embedding",
    embed: async () => ({
      model: "test-embedding",
      dimensions: DEFAULT_EMBEDDING_DIMENSIONS,
      vector: new Array(DEFAULT_EMBEDDING_DIMENSIONS).fill(0.01)
    })
  };
}

/** Every embedding table starts empty, so every candidate is stale and the limit is what binds. */
function harness(extraReceipts = 0) {
  const calls: ClientCall[] = [];
  const builderFor = (table: string) => {
    let op: ClientCall["op"] = "select";
    let single = false;
    const builder: Record<string, unknown> = {};
    for (const method of [
      "eq", "neq", "is", "or", "in", "not", "gt", "gte", "lt", "lte",
      "order", "limit", "range", "filter", "contains", "overlaps"
    ]) {
      builder[method] = () => builder;
    }
    for (const mutation of ["select", "insert", "update", "delete", "upsert"] as const) {
      builder[mutation] = (payload?: unknown) => {
        // A trailing .select() after a write is a returning modifier, not a new read.
        if (!(mutation === "select" && op !== "select")) op = mutation;
        calls.push({ table, op: mutation, payload });
        return builder;
      };
    }
    builder.maybeSingle = () => {
      single = true;
      return builder;
    };
    builder.single = builder.maybeSingle;
    builder.then = (onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) => {
      let data: unknown = single ? null : [];
      if (table === "workspaces" && single) data = { id: "ws_demo", owner_id: "owner_demo", slug: "serai" };
      if (table === "projects" && single) data = { id: "proj_serai", owner_id: "owner_demo", slug: "serai" };
      if (table === RETRIEVAL_MAINTENANCE_TABLE && op === "upsert") data = null;
      return Promise.resolve({ data, error: null }).then(onFulfilled, onRejected);
    };
    return builder;
  };
  const client = {
    from: (table: string) => builderFor(table),
    rpc: () => Promise.resolve({ data: [], error: null })
  } as unknown as SupabaseClient;

  const dataset = createDemoDataset();
  const template = dataset.receipts.find((receipt) => receipt.projectId === INPUT.projectId) ?? dataset.receipts[0]!;
  for (let index = 0; index < extraReceipts; index += 1) {
    dataset.receipts.push({ ...template, id: `rcpt_hold_${index}`, sequence: undefined });
  }
  const store = new SupabaseHubStore(dataset, {
    url: "https://test.supabase.co",
    serviceRoleKey: "service_role_test_key_not_a_real_secret",
    retrievalEmbeddingProvider: fixedEmbeddingProvider(),
    client
  });
  const ctx = createSupabaseStoreContext(store);
  const touched = (table: string) => calls.filter((call) => call.table === table);
  const upsertedRows = (table: string) => calls
    .filter((call) => call.table === table && call.op === "upsert")
    .reduce((sum, call) => sum + (Array.isArray(call.payload) ? call.payload.length : 0), 0);
  return { store, ctx, calls, touched, upsertedRows };
}

/** A tuning snapshot as a reviewed code change would ship it: the class-S knob with a new default. */
function tuningWith(values: Record<string, number>): HubTuning {
  const knobs = { ...DEFAULT_TUNING.knobs };
  for (const [key, value] of Object.entries(values)) knobs[key] = { ...knobs[key]!, value };
  return { ...DEFAULT_TUNING, knobs };
}

function recordTables(): Map<string, number> {
  const counts = new Map<string, number>();
  for (const record of buildSearchableRecords(harness().ctx.dataset, INPUT)) {
    const table = retrievalEmbeddingTable(record.sourceKind);
    if (table) counts.set(table, (counts.get(table) ?? 0) + 1);
  }
  return counts;
}

describe("retrieval.receiptChatRepairLimit knob", () => {
  it("ships as an immutable class-S cap at 0 that no workspace override can reopen", () => {
    expect(DEFAULT_TUNING.knobs[KNOB]).toMatchObject({
      value: 0,
      class: "S",
      mutable: false,
      subsystem: "retrieval",
      bounds: { min: 0, max: 500 }
    });
    expect(validateTuningRegistry(DEFAULT_TUNING)).toEqual([]);
    expect(PROMOTED_TUNING_OVERRIDE_KEYS).not.toContain(KNOB);
    expect(validateTuningOverrideValues({ [KNOB]: 50 }, DEFAULT_TUNING)).toEqual([
      expect.objectContaining({ knobKey: KNOB, code: "immutable-knob" })
    ]);
  });

  it("is classified runtime-only in the SDK evolution ledger", () => {
    expect(HUBREV_P9_RECEIPT_CHAT_HOLD_SDK_IMPACT.ownerCapabilities).toEqual(["retrieval"]);
    expect(HUBREV_P9_RECEIPT_CHAT_HOLD_SDK_IMPACT.receiptChatEmbeddingHold.disposition).toBe("runtime-only");
  });

  it("holds exactly the tool-receipt and hook-event families, and nothing else that shares their tables", () => {
    const dataset = harness().ctx.dataset;
    const families = new Map<string, string | undefined>();
    for (const record of buildSearchableRecords(dataset, INPUT)) {
      families.set(record.id, highVolumeEmbeddingFamily(record));
    }
    for (const [id, family] of families) {
      if (id.startsWith("retr_receipt_")) expect(family, id).toBe("tool-receipts");
      else if (id.startsWith("retr_chat_") && !id.startsWith("retr_chat_scratchpad_")) expect(family, id).toBe("hook-events");
      else expect(family, id).toBeUndefined();
    }
    const base = { workspaceId: "ws_demo", scope: "project" as const, title: "t", content: "c", semanticPath: "s" };
    expect(highVolumeEmbeddingFamily({ ...base, id: "retr_worklog_x", sourceKind: "receipts", sourceId: "x", scopePath: "worklog/decision" })).toBeUndefined();
    expect(highVolumeEmbeddingFamily({ ...base, id: "retr_compaction_x", sourceKind: "receipts", sourceId: "x", scopePath: "compaction/summary" })).toBeUndefined();
    expect(highVolumeEmbeddingFamily({ ...base, id: "retr_chat_scratchpad_x", sourceKind: "chats", sourceId: "x", scopePath: "scratchpad/codex/friction" })).toBeUndefined();
  });

  it.each<[Record<string, number>, number]>([
    [{}, 0],
    [{ [KNOB]: 7 }, 7],
    [{ [KNOB]: 500, "retrieval.opportunisticRepairLimit": 25 }, 25],
    [{ [KNOB]: 3.9 }, 3]
  ])("caps a budget %o under the general limit at %i", (values, expected) => {
    expect(receiptChatRepairBudget(tuningWith(values))).toBe(expected);
  });
});

describe("retrieval maintenance under the receipt/chat hold", () => {
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    resetRetrievalMaintenanceState();
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });

  afterEach(() => {
    warn.mockRestore();
    vi.useRealTimers();
    resetRetrievalMaintenanceState();
  });

  it("has receipt and chat records in scope, so the hold below is not vacuous", () => {
    const counts = recordTables();
    expect(counts.get("embedding_receipts") ?? 0).toBeGreaterThan(0);
    expect(counts.get("embedding_chats") ?? 0).toBeGreaterThan(0);
  });

  it("never reads, embeds or writes a held family on the background job, and still repairs the rest", async () => {
    const { ctx, touched, upsertedRows } = harness();

    const result = await runRetrievalEmbeddingMaintenance(ctx, INPUT, { force: true });

    expect(result).toMatchObject({ ran: true, stamped: true, degraded: [] });
    expect(result.held).toEqual(["hook-events", "tool-receipts"]);
    // The demo scope holds no worklog, compaction or scratchpad records, so both shared tables
    // are untouched: no presence SELECT and no write.
    for (const table of ["embedding_chats", "embedding_receipts"]) expect(touched(table), table).toEqual([]);
    const repaired = RETRIEVAL_EMBEDDING_TABLES
      .filter((table) => table !== "embedding_chats" && table !== "embedding_receipts")
      .reduce((sum, table) => sum + upsertedRows(table), 0);
    expect(repaired).toBeGreaterThan(0);
  });

  it("holds high-volume families when a daemon first runs without a stamp", async () => {
    const { ctx, touched } = harness();

    const result = await runRetrievalEmbeddingMaintenance(ctx, INPUT);

    expect(result).toMatchObject({ ran: true, stamped: true });
    expect(result.held).toEqual(["hook-events", "tool-receipts"]);
    for (const table of ["embedding_chats", "embedding_receipts"]) expect(touched(table), table).toEqual([]);
  });

  // Review F3: the hold is for the two high-volume families only. Scratchpad notes and worklog
  // entries (~65 a week) share the receipt/chat tables but must keep their vectors, because the
  // local vector mirror ranks CLI/MCP context from them.
  it("keeps embedding scratchpad notes and worklog entries while tool receipts and hook events are held", async () => {
    const { ctx, calls } = harness();
    ctx.dataset.scratchpadNotes = [...(ctx.dataset.scratchpadNotes ?? []), {
      id: "note_hold_probe",
      workspaceId: INPUT.workspaceId,
      projectId: INPUT.projectId,
      scope: "project",
      ownerId: "owner_demo",
      createdBy: INPUT.actorId!,
      surface: "codex",
      runtimeFamily: "coding-agent",
      kind: "friction",
      status: "open",
      title: "Hold probe note",
      body: "a scratchpad note written after the hold",
      sourceReceiptIds: [],
      createdAt: NOW.toISOString(),
      updatedAt: NOW.toISOString()
    } as NonNullable<typeof ctx.dataset.scratchpadNotes>[number]];
    ctx.dataset.worklogEntries = [...(ctx.dataset.worklogEntries ?? []), {
      id: "worklog_hold_probe",
      workspaceId: INPUT.workspaceId,
      projectId: INPUT.projectId,
      scope: "project",
      actorId: INPUT.actorId!,
      surface: "codex",
      kind: "decision",
      title: "Hold probe decision",
      summary: "a worklog entry written after the hold",
      recordedAt: NOW.toISOString(),
      createdAt: NOW.toISOString()
    } as NonNullable<typeof ctx.dataset.worklogEntries>[number]];
    const records = buildSearchableRecords(ctx.dataset, INPUT);
    expect(records.some((record) => record.id === "retr_chat_scratchpad_note_hold_probe")).toBe(true);
    expect(records.some((record) => record.id === "retr_worklog_worklog_hold_probe")).toBe(true);
    const toolReceiptIds = records.filter((record) => record.id.startsWith("retr_receipt_")).map((record) => record.id);
    const hookEventIds = records
      .filter((record) => record.sourceKind === "chats" && !record.id.startsWith("retr_chat_scratchpad_"))
      .map((record) => record.id);
    expect(toolReceiptIds.length).toBeGreaterThan(0);
    expect(hookEventIds.length).toBeGreaterThan(0);

    await runRetrievalEmbeddingMaintenance(ctx, INPUT, { force: true });

    const upserted = new Set(calls
      .filter((call) => call.op === "upsert" && Array.isArray(call.payload))
      .flatMap((call) => call.payload as Array<{ source_metadata?: { retrievalRecordId?: string } }>)
      .map((row) => row.source_metadata?.retrievalRecordId)
      .filter((id): id is string => typeof id === "string"));
    expect(upserted.has("retr_chat_scratchpad_note_hold_probe")).toBe(true);
    expect(upserted.has("retr_worklog_worklog_hold_probe")).toBe(true);
    expect(toolReceiptIds.filter((id) => upserted.has(id))).toEqual([]);
    expect(hookEventIds.filter((id) => upserted.has(id))).toEqual([]);
  });

  it("embeds at most the raised budget per pass and defers the rest", async () => {
    const { ctx, upsertedRows } = harness(40);
    const receiptRecords = buildSearchableRecords(ctx.dataset, INPUT)
      .filter((record) => retrievalEmbeddingTable(record.sourceKind) === "embedding_receipts").length;
    expect(receiptRecords).toBeGreaterThan(5);

    const result = await runRetrievalEmbeddingMaintenance(
      ctx,
      { ...INPUT, tuning: tuningWith({ [KNOB]: 5 }) },
      { force: true }
    );

    expect(result.held).toBeUndefined();
    expect(upsertedRows("embedding_receipts")).toBe(5);
    expect(upsertedRows("embedding_chats")).toBeLessThanOrEqual(5);
    // Everything the budget left behind is reported as deferred, never silently dropped.
    expect(result.deferred).toBeGreaterThanOrEqual(receiptRecords - 5);
  });
});
