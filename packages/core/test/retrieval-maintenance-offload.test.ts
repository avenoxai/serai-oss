import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_EMBEDDING_DIMENSIONS, type EmbeddingProvider } from "../src/embedding.js";
import { buildSearchableRecords } from "../src/retrieval/records.js";
import { buildContextFrameFromBundle } from "../src/context/frame.js";
import { renderCompactContextFrame } from "../src/context/compact.js";
import { createDemoDataset } from "../src/fixtures.js";
import * as storeExports from "../src/supabase-store.js";
import { SupabaseHubStore } from "../src/supabase-store.js";
import { createSupabaseStoreContext } from "../src/supabase/context.js";
import {
  checkRetrievalMaintenanceDue,
  readRetrievalMaintenanceStamp,
  rememberRetrievalMaintenanceStamp,
  resetRetrievalMaintenanceState,
  retrievalMaintenanceScopeKey,
  writeRetrievalMaintenanceStamp,
  RETRIEVAL_MAINTENANCE_RECHECK_MS,
  RETRIEVAL_MAINTENANCE_TABLE
} from "../src/supabase/retrieval-maintenance.js";
import { RETRIEVAL_EMBEDDING_TABLES } from "../src/supabase/retrieval-embeddings.js";
import {
  noteRetrievalMaintenanceDue,
  runRetrievalEmbeddingMaintenance
} from "../src/supabase/retrieval-runtime.js";
import { DEFAULT_TUNING, applyTuningOverrides } from "../src/tuning/index.js";
import type { ContextBundle, ContextBundleInput } from "../src/types.js";

// gptpro-0916 W-36-17. The opportunistic retrieval-index repair/GC pass used to be AWAITED on every
// context read, throttled only by a cooldown map on the store INSTANCE — which is empty in every
// fresh CLI process and in apps/web's per-request runtime store, so the throttle did not hold on the
// request-scoped stores. These tests pin the replacement contract:
//   (a) a durable stamp inside the window => only a memoized stamp-health read;
//   (b) stale/absent/unreadable host stamps never trigger a read-owned repair;
//   (c) retrieval still degrades to the existing rows exactly as before (the RPC arm is untouched);
//   (d) the maintenance job performs the same repairs the read path used to, and stamps durably.

const NOW = new Date("2026-09-16T12:00:00.000Z");
const WINDOW_MS = 15 * 60_000; // knob embedding.maintenanceIntervalMs default
const EMBEDDING_TABLES = new Set<string>(RETRIEVAL_EMBEDDING_TABLES);

const INPUT: ContextBundleInput = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  surface: "codex",
  task: "retrieval maintenance offload"
};

interface ClientCall {
  table: string;
  op: "select" | "insert" | "update" | "delete" | "upsert";
  payload?: unknown;
}

interface HarnessOptions {
  /** ISO string for the scope's durable stamp, or undefined for "no row". */
  stampCompletedAt?: string;
  /** Force the stamp SELECT to fail (e.g. the migration is not applied yet). */
  stampSelectError?: { message: string; code?: string };
  /** Force the stamp UPSERT to fail. */
  stampUpsertError?: { message: string };
  /** Force one embedding table's maintenance SELECT to fail. */
  embeddingSelectError?: { table: string; message: string };
  rpcError?: { message: string };
  stamps?: Map<string, string>;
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

function harness(options: HarnessOptions = {}) {
  const calls: ClientCall[] = [];
  const rpcCalls: string[] = [];

  const resultFor = (table: string, op: ClientCall["op"], single: boolean, job?: string): unknown => {
    if (table === "workspaces") {
      return { data: single ? { id: "ws_demo", owner_id: "owner_demo", slug: "serai" } : [], error: null };
    }
    if (table === "projects") {
      return { data: single ? { id: "proj_serai", owner_id: "owner_demo", slug: "serai" } : [], error: null };
    }
    if (table === RETRIEVAL_MAINTENANCE_TABLE) {
      if (op === "upsert") return { data: null, error: options.stampUpsertError ?? null };
      if (options.stampSelectError) return { data: null, error: options.stampSelectError };
      return {
        data: (options.stamps?.get(job ?? "") ?? options.stampCompletedAt)
          ? [{ completed_at: options.stamps?.get(job ?? "") ?? options.stampCompletedAt }] : [],
        error: null
      };
    }
    if (EMBEDDING_TABLES.has(table) && op === "select" && options.embeddingSelectError?.table === table) {
      return { data: null, error: { message: options.embeddingSelectError.message } };
    }
    return { data: single ? null : [], error: null };
  };

  const builderFor = (table: string) => {
    let op: ClientCall["op"] = "select";
    let single = false;
    let job: string | undefined;
    const builder: Record<string, unknown> = {};
    for (const method of [
      "eq", "neq", "is", "or", "in", "not", "gt", "gte", "lt", "lte",
      "order", "limit", "range", "filter", "contains", "overlaps"
    ]) {
      builder[method] = () => builder;
    }
    builder.eq = (column: string, value: string) => {
      if (column === "job") job = value;
      return builder;
    };
    for (const mutation of ["select", "insert", "update", "delete", "upsert"] as const) {
      builder[mutation] = (payload?: unknown) => {
        op = mutation;
        if (table === RETRIEVAL_MAINTENANCE_TABLE && mutation === "upsert" && !options.stampUpsertError) {
          const row = payload as { job: string; completed_at: string };
          options.stamps?.set(row.job, row.completed_at);
        }
        calls.push({ table, op: mutation, payload });
        return builder;
      };
    }
    builder.maybeSingle = () => {
      single = true;
      return builder;
    };
    builder.single = builder.maybeSingle;
    builder.then = (onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) =>
      Promise.resolve(resultFor(table, op, single, job)).then(onFulfilled, onRejected);
    return builder;
  };

  const client = {
    from: (table: string) => builderFor(table),
    rpc: (fn: string) => {
      rpcCalls.push(fn);
      if (fn === "hybrid_retrieve_embeddings" && options.rpcError) {
        return Promise.reject(new Error(options.rpcError.message));
      }
      return Promise.resolve({ data: [], error: null });
    }
  } as unknown as SupabaseClient;

  const dataset = createDemoDataset();
  dataset.hookEvents.push({ ...dataset.hookEvents[0]!, id: "reader_private_event",
    actorId: "agent_claude_code", surface: "claude-code" });
  dataset.tools.push({ ...dataset.tools[0]!, id: "reader_surface_tool", allowedSurfaces: ["claude-code"] });
  const store = new SupabaseHubStore(dataset, {
    url: "https://test.supabase.co",
    serviceRoleKey: "service_role_test_key_not_a_real_secret",
    retrievalEmbeddingProvider: fixedEmbeddingProvider(),
    client
  });
  const ctx = createSupabaseStoreContext(store);

  const tableCalls = (table: string, op?: ClientCall["op"]) =>
    calls.filter((call) => call.table === table && (op === undefined || call.op === op));
  const embeddingCalls = () => calls.filter((call) => EMBEDDING_TABLES.has(call.table));

  return { store, ctx, calls, rpcCalls, tableCalls, embeddingCalls };
}

function readContext(store: SupabaseHubStore, input: ContextBundleInput = INPUT): Promise<ContextBundle> {
  return store.getContextFromSnapshotAsync({
    ...input,
    taskHint: "store refresh hydration concurrency boot trim budget",
    budget: { tier: "custom", maxItems: 3, maxTokens: 1_200 },
    limit: 20
  } as Parameters<SupabaseHubStore["getContextFromSnapshotAsync"]>[0]);
}

function isoAgo(ms: number): string {
  return new Date(NOW.getTime() - ms).toISOString();
}

function degradeWarnings(warn: ReturnType<typeof vi.spyOn>): unknown[][] {
  return warn.mock.calls.filter((args) => String(args[0]).includes("pgvector context retrieval degraded"));
}

describe("retrieval maintenance offload (W-36-17)", () => {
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

  it("extends the tools fixture and preserves ordinary host-visible tool coverage", () => {
    const baseline = createDemoDataset();
    const { ctx } = harness();
    expect(ctx.dataset.tools.map((tool) => tool.id)).toEqual([
      ...baseline.tools.map((tool) => tool.id), "reader_surface_tool"
    ]);
    expect(buildSearchableRecords(ctx.dataset, INPUT).some((record) => baseline.tools.some((tool) => tool.id === record.sourceId))).toBe(true);
  });

  describe("read path: maintenance never blocks a frame", () => {
    it("leaves stale-stamp repair to the maintenance host for latency-critical reads", async () => {
      const { store, embeddingCalls, tableCalls, rpcCalls } = harness({ stampCompletedAt: isoAgo(WINDOW_MS * 3) });

      await readContext(store, { ...INPUT, latencyCriticalRead: true });

      expect(embeddingCalls()).toEqual([]);
      expect(tableCalls(RETRIEVAL_MAINTENANCE_TABLE)).toEqual([]);
      expect(rpcCalls).toContain("hybrid_retrieve_embeddings");
    });

    it("skips the stamp check on a latency-critical frame read and still reports it on an ordinary read", async () => {
      const { store, embeddingCalls, tableCalls, rpcCalls } = harness({ stampCompletedAt: isoAgo(WINDOW_MS * 3) });

      const critical = await readContext(store, { ...INPUT, latencyCriticalRead: true });

      expect(rpcCalls).toContain("hybrid_retrieve_embeddings");
      expect(tableCalls(RETRIEVAL_MAINTENANCE_TABLE, "select")).toEqual([]);
      expect(tableCalls(RETRIEVAL_MAINTENANCE_TABLE)).toEqual([]);
      expect(critical.retrieval.retrievalMaintenance).toEqual({ maintenanceDue: null, reason: "not_checked" });
      const criticalFrame = buildContextFrameFromBundle(critical, {});
      expect(criticalFrame.diagnostics.retrievalMaintenance).toEqual({ maintenanceDue: null, reason: "not_checked" });

      const ordinary = await readContext(store);

      expect(tableCalls(RETRIEVAL_MAINTENANCE_TABLE, "select")).toHaveLength(1);
      expect(tableCalls(RETRIEVAL_MAINTENANCE_TABLE, "upsert")).toEqual([]);
      expect(embeddingCalls()).toEqual([]);
      expect(ordinary.retrieval.retrievalMaintenance).toMatchObject({ maintenanceDue: true });
      expect(buildContextFrameFromBundle(ordinary, {}).diagnostics.retrievalMaintenance)
        .toMatchObject({ maintenanceDue: true });
    });

    it("serves session-start from existing vectors without waiting for inline maintenance", async () => {
      const { store, embeddingCalls, tableCalls, rpcCalls } = harness();

      await readContext(store, { ...INPUT, lifecycle: "session-start" });

      expect(tableCalls(RETRIEVAL_MAINTENANCE_TABLE, "upsert")).toEqual([]);
      expect(tableCalls(RETRIEVAL_MAINTENANCE_TABLE, "select")).toHaveLength(1);
      expect(embeddingCalls()).toEqual([]);
      expect(rpcCalls).toContain("hybrid_retrieve_embeddings");
    });

    it("(a) reports a fresh index after the retrieval RPC without embedding maintenance", async () => {
      const { store, embeddingCalls, tableCalls, rpcCalls } = harness({ stampCompletedAt: isoAgo(10_000) });

      const bundle = await readContext(store);

      expect(embeddingCalls(), "the read path must not touch any embedding_* table").toEqual([]);
      expect(tableCalls(RETRIEVAL_MAINTENANCE_TABLE, "select")).toHaveLength(1);
      expect(rpcCalls).toContain("hybrid_retrieve_embeddings");
      expect(bundle.retrieval.retrievalMaintenance).toMatchObject({ maintenanceDue: false });
      const frame = buildContextFrameFromBundle(bundle, {});
      expect(frame.diagnostics.retrievalMaintenance)
        .toMatchObject({ maintenanceDue: false });
      expect(renderCompactContextFrame(frame).diagnostics.retrievalMaintenance)
        .toMatchObject({ maintenanceDue: false });
      expect(await noteRetrievalMaintenanceDue(createSupabaseStoreContext(store), INPUT)).toMatchObject({ due: false });
    });

    it.each([
      [15 * 60_000 + 30_000, false],
      [17 * 60_000 - 1, false],
      [17 * 60_000, true],
      [15 * 60_000 + 5 * 60_000, true]
    ])("reader stamp age %i permits one daemon cycle of grace (due=%s)", async (age, due) => {
      const { store, ctx, embeddingCalls, tableCalls, rpcCalls } = harness({ stampCompletedAt: isoAgo(age) });
      expect(await noteRetrievalMaintenanceDue(ctx, INPUT)).toMatchObject({ due });
      await readContext(store);
      expect(embeddingCalls()).toEqual([]);
      await vi.runOnlyPendingTimersAsync();
      expect(embeddingCalls()).toEqual([]);
      expect(tableCalls(RETRIEVAL_MAINTENANCE_TABLE, "upsert")).toEqual([]);
      expect(rpcCalls).toContain("hybrid_retrieve_embeddings");
    });

    it("the job remains due at its exact interval even after a reader memoizes grace", async () => {
      const { ctx, tableCalls } = harness({ stampCompletedAt: isoAgo(WINDOW_MS) });
      expect(await noteRetrievalMaintenanceDue(ctx, INPUT)).toMatchObject({ due: false });
      expect(await runRetrievalEmbeddingMaintenance(ctx, INPUT)).toMatchObject({ ran: true, stamped: true });
      expect(tableCalls(RETRIEVAL_MAINTENANCE_TABLE, "upsert")).toHaveLength(1);
    });

    it("future durable and memoized stamps do not trigger read repair", async () => {
      const { store, ctx, embeddingCalls } = harness({ stampCompletedAt: isoAgo(-60_000) });
      expect(await noteRetrievalMaintenanceDue(ctx, INPUT)).toMatchObject({ due: true, source: "durable" });
      expect(await noteRetrievalMaintenanceDue(ctx, INPUT)).toMatchObject({ due: true, source: "memo" });
      await readContext(store);
      expect(embeddingCalls()).toEqual([]);
      await vi.runOnlyPendingTimersAsync();
      expect(embeddingCalls()).toEqual([]);
    });

    it("(a') answers a second read from the process memo with no round trip at all", async () => {
      const { store, tableCalls, embeddingCalls } = harness({ stampCompletedAt: isoAgo(10_000) });

      await readContext(store);
      const afterFirst = tableCalls(RETRIEVAL_MAINTENANCE_TABLE).length;
      vi.setSystemTime(new Date(NOW.getTime() + 20_000)); // still inside the 60s window
      await readContext(store);

      expect(tableCalls(RETRIEVAL_MAINTENANCE_TABLE)).toHaveLength(afterFirst);
      expect(embeddingCalls()).toEqual([]);
    });

    it("(b) a stale stamp is reported in the frame after retrieval without repair", async () => {
      const { store, ctx, embeddingCalls, rpcCalls } = harness({ stampCompletedAt: isoAgo(WINDOW_MS * 3) });

      const bundle = await readContext(store);

      expect(embeddingCalls()).toEqual([]);
      expect(rpcCalls).toContain("hybrid_retrieve_embeddings");
      expect(buildContextFrameFromBundle(bundle, {}).diagnostics.retrievalMaintenance)
        .toMatchObject({ maintenanceDue: true, reason: "stale_stamp" });
      const due = await noteRetrievalMaintenanceDue(ctx, INPUT);
      expect(due).toMatchObject({ due: true, reason: "stale_stamp", completedAtMs: NOW.getTime() - WINDOW_MS * 3 });
      await vi.runOnlyPendingTimersAsync();
      expect(embeddingCalls()).toEqual([]);
    });

    it("(b') an absent stamp remains due without read repair", async () => {
      const { store, ctx, embeddingCalls } = harness({});

      const bundle = await readContext(store);

      expect(embeddingCalls()).toEqual([]);
      expect(bundle.retrieval.retrievalMaintenance).toMatchObject({ maintenanceDue: true, reason: "no_stamp" });
      expect(await noteRetrievalMaintenanceDue(ctx, INPUT)).toMatchObject({ due: true, reason: "no_stamp", completedAtMs: undefined });
      expect(await store.retrievalMaintenanceDue({ ...INPUT, actorId: INPUT.actorId! }))
        .toMatchObject({ due: true, reason: "no_stamp" });
      await vi.runOnlyPendingTimersAsync();
      expect(embeddingCalls()).toEqual([]);
    });

    it("(b'') an unreadable stamp table (migration not applied) degrades to due, never throws", async () => {
      const { store, ctx, embeddingCalls, rpcCalls } = harness({
        stampSelectError: {
          code: "PGRST205",
          message: `Could not find the table 'public.${RETRIEVAL_MAINTENANCE_TABLE}' in the schema cache`
        }
      });

      const bundle = await readContext(store, { ...INPUT,
        tuning: applyTuningOverrides(DEFAULT_TUNING, { "retrieval.opportunisticRepairLimit": 500 }, 1)
      });

      expect(embeddingCalls()).toEqual([]);
      expect(bundle.retrieval.retrievalMaintenance).toMatchObject({ maintenanceDue: true, reason: "stamp_unreadable" });
      expect(rpcCalls).toContain("hybrid_retrieve_embeddings");
      const due = await noteRetrievalMaintenanceDue(ctx, INPUT);
      expect(due).toMatchObject({ reason: "stamp_unreadable" });
      expect(due.detail).toMatch(/schema cache/);
      expect(warn).not.toHaveBeenCalled();
      await vi.runOnlyPendingTimersAsync();
      expect(embeddingCalls()).toEqual([]);
    });

    it("repeated MCP reads leave maintenance to the host across cooldown boundaries", async () => {
      const { store, embeddingCalls, tableCalls, rpcCalls } = harness();
      const input: ContextBundleInput = { ...INPUT, surface: "mcp" };
      await readContext(store, input);
      expect(embeddingCalls()).toEqual([]);
      await vi.runOnlyPendingTimersAsync();
      expect(embeddingCalls()).toEqual([]);
      vi.setSystemTime(new Date(NOW.getTime() + 59_999));
      await readContext(store, input);
      await vi.runOnlyPendingTimersAsync();
      expect(embeddingCalls()).toEqual([]);
      vi.setSystemTime(new Date(NOW.getTime() + 60_000));
      await readContext(store, input);
      expect(embeddingCalls()).toEqual([]);
      await vi.runOnlyPendingTimersAsync();
      expect(embeddingCalls()).toEqual([]);
      expect(tableCalls(RETRIEVAL_MAINTENANCE_TABLE, "upsert")).toEqual([]);
      expect(rpcCalls.filter((name) => name === "hybrid_retrieve_embeddings")).toHaveLength(3);
    });

    it("fresh web request stores never start a repair", async () => {
      for (const elapsed of [0, 1_000, 59_999]) {
        vi.setSystemTime(new Date(NOW.getTime() + elapsed));
        const { store, embeddingCalls, tableCalls, rpcCalls } = harness();
        await readContext(store, { ...INPUT, surface: "web" });
        expect(embeddingCalls()).toEqual([]);
        await vi.runOnlyPendingTimersAsync();
        expect(embeddingCalls()).toEqual([]);
        expect(tableCalls(RETRIEVAL_MAINTENANCE_TABLE, "upsert")).toEqual([]);
        expect(rpcCalls).toContain("hybrid_retrieve_embeddings");
      }
    });

    it.each(["web", "mcp"] as const)("%s reads the existing index with a fresh maintenance stamp", async (surface) => {
      const { store, embeddingCalls, rpcCalls } = harness({ stampCompletedAt: isoAgo(10_000) });
      await readContext(store, { ...INPUT, surface });
      expect(embeddingCalls()).toEqual([]);
      expect(rpcCalls).toContain("hybrid_retrieve_embeddings");
    });

    it("preserves stamp_unreadable and its detail on a memo hit", async () => {
      const { ctx, tableCalls } = harness({ stampSelectError: { message: "schema cache unavailable" } });
      const scope = { workspaceId: "ws_demo" };
      await checkRetrievalMaintenanceDue(ctx, scope, { intervalMs: WINDOW_MS, nowMs: NOW.getTime() });
      const memo = await checkRetrievalMaintenanceDue(ctx, scope, {
        intervalMs: WINDOW_MS, nowMs: NOW.getTime() + 1
      });
      expect(memo).toMatchObject({ due: true, source: "memo", reason: "stamp_unreadable" });
      expect(memo).toMatchObject({
        reason: "stamp_unreadable", detail: expect.stringContaining("schema cache unavailable")
      });
      expect(tableCalls(RETRIEVAL_MAINTENANCE_TABLE, "select")).toHaveLength(1);
    });

    it("re-reads the durable stamp for a due scope at most once per recheck floor", async () => {
      const { ctx, tableCalls } = harness({ stampCompletedAt: isoAgo(WINDOW_MS * 3) });
      const scope = { workspaceId: "ws_demo", projectId: "proj_serai" };

      const first = await checkRetrievalMaintenanceDue(ctx, scope, { intervalMs: WINDOW_MS, nowMs: NOW.getTime() });
      const second = await checkRetrievalMaintenanceDue(ctx, scope, {
        intervalMs: WINDOW_MS,
        nowMs: NOW.getTime() + RETRIEVAL_MAINTENANCE_RECHECK_MS - 1
      });
      const third = await checkRetrievalMaintenanceDue(ctx, scope, {
        intervalMs: WINDOW_MS,
        nowMs: NOW.getTime() + RETRIEVAL_MAINTENANCE_RECHECK_MS
      });

      expect([first.due, second.due, third.due]).toEqual([true, true, true]);
      expect([first.roundTrips, second.roundTrips, third.roundTrips]).toEqual([1, 0, 1]);
      expect(second.source).toBe("memo");
      expect(tableCalls(RETRIEVAL_MAINTENANCE_TABLE, "select")).toHaveLength(2);
      expect([first.reason, second.reason, third.reason]).toEqual(["stale_stamp", "stale_stamp", "stale_stamp"]);
    });

    it("tracks workspace-global and project scopes independently", async () => {
      const { ctx } = harness({ stampCompletedAt: isoAgo(WINDOW_MS * 3) });
      rememberRetrievalMaintenanceStamp({ workspaceId: "ws_demo" }, NOW.getTime());
      expect(await checkRetrievalMaintenanceDue(ctx, { workspaceId: "ws_demo" }, {
        intervalMs: WINDOW_MS, nowMs: NOW.getTime()
      })).toMatchObject({ due: false, source: "memo" });
      expect(await checkRetrievalMaintenanceDue(ctx, { workspaceId: "ws_demo", projectId: "proj_serai" }, {
        intervalMs: WINDOW_MS, nowMs: NOW.getTime()
      })).toMatchObject({ due: true, reason: "stale_stamp", source: "durable" });
    });

    it("treats intervalMs=0 as always-due without ever repairing inline", async () => {
      const { ctx, embeddingCalls } = harness({ stampCompletedAt: isoAgo(0) });

      const check = await checkRetrievalMaintenanceDue(ctx, { workspaceId: "ws_demo" }, {
        intervalMs: 0,
        nowMs: NOW.getTime()
      });

      expect(check).toMatchObject({ due: true, reason: "stale_stamp" });
      expect(embeddingCalls()).toEqual([]);
    });

    it("rechecks a stale scope when the stamp comes back fresh", async () => {
      const stale = harness({ stampCompletedAt: isoAgo(WINDOW_MS * 3) });
      expect(await noteRetrievalMaintenanceDue(stale.ctx, INPUT)).toMatchObject({ due: true });

      const fresh = harness({ stampCompletedAt: isoAgo(1_000) });
      vi.setSystemTime(new Date(NOW.getTime() + RETRIEVAL_MAINTENANCE_RECHECK_MS));
      expect(await noteRetrievalMaintenanceDue(fresh.ctx, INPUT)).toMatchObject({ due: false, source: "durable" });
    });
  });

  describe("read path: retrieval behavior is unchanged", () => {
    it("(c) a scope with no embeddings still returns through the RPC arm, no degrade", async () => {
      const { store, rpcCalls } = harness({ stampCompletedAt: isoAgo(10_000) });

      await readContext(store);

      expect(rpcCalls.filter((name) => name === "hybrid_retrieve_embeddings")).toHaveLength(1);
      expect(degradeWarnings(warn)).toHaveLength(0);
    });

    it("(c') an RPC failure still degrades to in-memory lexical exactly as before", async () => {
      const { store } = harness({
        stampCompletedAt: isoAgo(10_000),
        rpcError: { message: "permission denied for function hybrid_retrieve_embeddings" }
      });

      await expect(readContext(store)).resolves.toBeDefined();

      expect(degradeWarnings(warn)).toHaveLength(1);
    });
  });

  describe("runRetrievalEmbeddingMaintenance: the job does the repairs the read path used to", () => {
    it("(d) repairs a different reader actor and surface after the daemon actor completes", async () => {
      const { ctx, embeddingCalls, tableCalls } = harness({});

      // Completeness of this audience comparison must not be truncated by the repair budget.
      const overridden = applyTuningOverrides(DEFAULT_TUNING, { "retrieval.opportunisticRepairLimit": 500 }, 1);
      // Nor by the HUBREV-P9 receipt/chat hold: reader_private_event is a chat record. The hold is
      // a class-S cap no override can lift, so the tuning is built the way a reviewed default
      // change would ship it.
      const tuning = {
        ...overridden,
        knobs: {
          ...overridden.knobs,
          "retrieval.receiptChatRepairLimit": { ...overridden.knobs["retrieval.receiptChatRepairLimit"]!, value: 500 }
        }
      };
      await runRetrievalEmbeddingMaintenance(ctx, { ...INPUT, tuning });
      expect(tableCalls("tools_embeddings", "upsert").length).toBeGreaterThan(0);
      const readerInput: ContextBundleInput = { ...INPUT, tuning, actorId: "agent_claude_code", surface: "claude-code" };
      const readerRecords = buildSearchableRecords(ctx.dataset, readerInput);
      const hostRecords = buildSearchableRecords(ctx.dataset, INPUT);
      expect(hostRecords.some((record) => record.sourceId === "reader_private_event")).toBe(false);
      expect(hostRecords.some((record) => record.sourceId === "reader_surface_tool")).toBe(false);
      const result = await runRetrievalEmbeddingMaintenance(ctx, readerInput);
      const repaired = embeddingCalls().filter((call) => call.op === "upsert")
        .flatMap((call) => call.payload as Array<{ source_metadata: { originalSourceId: string } }>).map((row) => row.source_metadata.originalSourceId);
      const readerOnly = readerRecords.filter((record) => !hostRecords.some((host) => host.id === record.id));
      expect(readerOnly.map((record) => record.sourceId)).toEqual(expect.arrayContaining([
        "reader_private_event", "reader_surface_tool"
      ]));
      expect(repaired).toEqual(expect.arrayContaining(readerOnly.map((record) => record.sourceId)));

      expect(result.ran).toBe(true);
      expect(result.tables).toBeGreaterThan(0);
      expect(result.degraded).toEqual([]);
      expect(result.stamped).toBe(true);
      expect(result.completedAtMs).toBe(NOW.getTime());
      // The repair enumerated real embedding tables and issued the same SELECT/upsert/GC-delete
      // shape the read path used to issue inline.
      expect(new Set(embeddingCalls().map((call) => call.table)).size).toBeGreaterThan(0);
      expect(embeddingCalls().some((call) => call.op === "select")).toBe(true);
      expect(embeddingCalls().some((call) => call.op === "upsert")).toBe(true);
      const stampUpserts = tableCalls(RETRIEVAL_MAINTENANCE_TABLE, "upsert");
      expect(stampUpserts).toHaveLength(2);
      expect(stampUpserts[0]!.payload).not.toMatchObject({ job: (stampUpserts[1]!.payload as { job: string }).job });
      expect(stampUpserts[0]!.payload).toMatchObject({
        workspace_id: "ws_demo",
        project_id: "proj_serai",
        owner_id: "owner_demo",
        scope: "project",
        job: expect.stringMatching(/^retrieval_embeddings:[0-9a-f-]{36}$/),
        completed_at: NOW.toISOString()
      });
    });

    it("does not reuse another identity's durable stamp in a fresh process", async () => {
      const stamps = new Map<string, string>();
      await runRetrievalEmbeddingMaintenance(harness({ stamps }).ctx, INPUT);
      resetRetrievalMaintenanceState();
      const other = harness({ stamps });
      expect(await runRetrievalEmbeddingMaintenance(other.ctx, {
        ...INPUT, actorId: "agent_claude_code", surface: "claude-code"
      })).toMatchObject({ ran: true, stamped: true });
      expect(stamps.size).toBe(2);
      expect([...stamps.keys()].every((key) => Buffer.byteLength(key) <= 64)).toBe(true);
      resetRetrievalMaintenanceState();
      const repeat = harness({ stamps });
      expect(await runRetrievalEmbeddingMaintenance(repeat.ctx, INPUT)).toMatchObject({ ran: false, reason: "fresh" });
      expect(repeat.embeddingCalls()).toEqual([]);
    });

    it("the public host entrypoint resolves the promoted workspace interval", async () => {
      const { store, ctx, embeddingCalls } = harness({ stampCompletedAt: isoAgo(120_000) });
      ctx.dataset.workspaceTuningOverrides.push({
        id: "test_maintenance_override", workspaceId: INPUT.workspaceId, revision: 1,
        values: { "embedding.maintenanceIntervalMs": 120_000 }, status: "active",
        proposedBy: INPUT.actorId!, proposedAt: NOW.toISOString(), activatedAt: NOW.toISOString()
      });
      expect(await store.runRetrievalMaintenance({
        workspaceId: INPUT.workspaceId, projectId: INPUT.projectId,
        actorId: INPUT.actorId!, surface: INPUT.surface
      })).toMatchObject({ ran: true });
      expect(embeddingCalls().some((call) => call.op === "upsert")).toBe(true);
    });

    it("the public host skips tuning IO inside the minimum interval and still honors force and new overrides", async () => {
      const { store, ctx, tableCalls } = harness();
      const input = { ...INPUT, actorId: INPUT.actorId! };
      expect(await store.runRetrievalMaintenance(input)).toMatchObject({ ran: true });
      expect(tableCalls("workspace_tuning_overrides", "select")).toHaveLength(1);
      vi.setSystemTime(new Date(NOW.getTime() + 59_999));
      expect(await store.runRetrievalMaintenance(input)).toMatchObject({ reason: "fresh" });
      expect(tableCalls("workspace_tuning_overrides", "select")).toHaveLength(1);
      ctx.dataset.workspaceTuningOverrides.push({
        id: "test_shorter_interval", workspaceId: INPUT.workspaceId, revision: 1,
        values: { "embedding.maintenanceIntervalMs": 60_000 }, status: "active",
        proposedBy: INPUT.actorId!, proposedAt: NOW.toISOString(), activatedAt: NOW.toISOString()
      });
      vi.setSystemTime(new Date(NOW.getTime() + 60_000));
      expect(await store.runRetrievalMaintenance(input)).toMatchObject({ ran: true });
      expect(tableCalls("workspace_tuning_overrides", "select")).toHaveLength(2);
      expect(await store.runRetrievalMaintenance({ ...input, force: true })).toMatchObject({ ran: true });
      expect(tableCalls("workspace_tuning_overrides", "select")).toHaveLength(3);
    });

    it("the public host uses supplied binding tuning without selecting an override", async () => {
      const { store, tableCalls } = harness({ stampCompletedAt: isoAgo(120_000) });
      const tuning = applyTuningOverrides(DEFAULT_TUNING, { "embedding.maintenanceIntervalMs": 120_000 }, 1);
      expect(await store.runRetrievalMaintenance({ ...INPUT, actorId: INPUT.actorId!, tuning }))
        .toMatchObject({ ran: true });
      expect(tableCalls("workspace_tuning_overrides")).toEqual([]);
    });

    // This checks the bounded identity map, not throughput; 257 sequential jobs can exceed
    // Vitest's 5 s default on a busy host without changing the eviction contract.
    it("bounds completed job identities and evicts the oldest after 257 runs", async () => {
      const { ctx, calls } = harness();
      // This stress case measures identity-map growth, not bulk tool repair throughput.
      ctx.dataset.tools = ctx.dataset.tools.slice(0, 1);
      const actor = ctx.dataset.actors.find((entry) => entry.id === INPUT.actorId)!;
      const keys: string[] = [];
      for (let index = 0; index < 257; index++) {
        const actorId = `test_reader_${index}`;
        ctx.dataset.actors.push({ ...actor, id: actorId });
        const input = { ...INPUT, actorId };
        expect(await runRetrievalEmbeddingMaintenance(ctx, input, { force: true }))
          .toMatchObject({ ran: true, stamped: true });
        keys.push(`job:${retrievalMaintenanceScopeKey(input)}`);
        calls.length = 0; // Keep the query ledger bounded independently of the map under test.
      }
      expect(ctx.retrievalEnsureCompletedAt.size).toBe(256);
      expect(ctx.retrievalEnsureCompletedAt.has(keys[0]!)).toBe(false);
      expect(ctx.retrievalEnsureCompletedAt.has(keys[256]!)).toBe(true);
      expect(ctx.retrievalEnsureCompletedAt.get(keys[256]!)).toBe(NOW.getTime());
    }, 60_000);

    it("a clock rollback cannot suppress a job through its local completion", async () => {
      const { ctx } = harness();
      expect(await runRetrievalEmbeddingMaintenance(ctx, INPUT)).toMatchObject({ ran: true });
      vi.setSystemTime(new Date(NOW.getTime() - 60_000));
      expect(await runRetrievalEmbeddingMaintenance(ctx, INPUT)).toMatchObject({ ran: true });
    });

    it("skips the pass while the durable stamp is inside the window", async () => {
      const { ctx, embeddingCalls } = harness({ stampCompletedAt: isoAgo(14 * 60_000) });

      const result = await runRetrievalEmbeddingMaintenance(ctx, INPUT);

      expect(result).toMatchObject({ ran: false, reason: "fresh", stamped: false });
      expect(embeddingCalls()).toEqual([]);
    });

    it("runs anyway under force, even with a fresh stamp", async () => {
      const { ctx, embeddingCalls } = harness({ stampCompletedAt: isoAgo(10_000) });

      const result = await runRetrievalEmbeddingMaintenance(ctx, INPUT, { force: true });

      expect(result.ran).toBe(true);
      expect(embeddingCalls().length).toBeGreaterThan(0);
    });

    it("leaves the stamp unwritten when a table degrades, so the next cycle retries", async () => {
      // Discover a table this scope actually enumerates rather than pinning a fixture literal:
      // which embedding_* tables the demo scope populates is not this test's invariant.
      const discovery = harness({});
      await runRetrievalEmbeddingMaintenance(discovery.ctx, INPUT);
      const target = [...new Set(
        discovery.embeddingCalls().filter((call) => call.op === "select").map((call) => call.table)
      )][0];
      expect(target, "the maintenance job must read at least one embedding table").toBeDefined();
      resetRetrievalMaintenanceState();

      const { ctx, tableCalls } = harness({
        embeddingSelectError: { table: target!, message: "connection reset" }
      });
      const result = await runRetrievalEmbeddingMaintenance(ctx, INPUT);

      expect(result.ran).toBe(true);
      expect(result.degraded).toContain(target);
      expect(result.stamped).toBe(false);
      expect(result.completedAtMs).toBeUndefined();
      expect(tableCalls(RETRIEVAL_MAINTENANCE_TABLE, "upsert")).toEqual([]);
      expect(
        warn.mock.calls.filter((args) =>
          String(args[0]).includes(`retrieval embedding maintenance for ${target} degraded`)
        )
      ).toHaveLength(1);
    });

    it("reports no_records for a scope that enumerates nothing embeddable", async () => {
      const { ctx, embeddingCalls, tableCalls } = harness({});

      const result = await runRetrievalEmbeddingMaintenance(ctx, {
        ...INPUT,
        projectId: "proj_unknown_for_this_test",
        actorId: "agent_nobody"
      });

      expect(result).toMatchObject({ ran: false, reason: "no_records", stamped: false });
      expect(embeddingCalls()).toEqual([]);
      expect(tableCalls(RETRIEVAL_MAINTENANCE_TABLE, "upsert")).toEqual([]);
    });

    it("survives a stamp upsert failure without failing the cycle", async () => {
      const { ctx } = harness({ stampUpsertError: { message: "permission denied" } });

      const result = await runRetrievalEmbeddingMaintenance(ctx, INPUT);

      expect(result.ran).toBe(true);
      expect(result.stamped).toBe(false);
      expect(
        warn.mock.calls.filter((args) => String(args[0]).includes("retrieval maintenance stamp not persisted"))
      ).toHaveLength(1);
    });

    it("hands the next read a warm memo: a completed job makes the following read free", async () => {
      const job = harness({});
      await runRetrievalEmbeddingMaintenance(job.ctx, INPUT);

      // A different store instance stands in for the next process/request on the same box.
      const reader = harness({});
      await readContext(reader.store);

      expect(reader.tableCalls(RETRIEVAL_MAINTENANCE_TABLE)).toEqual([]);
      expect(reader.embeddingCalls()).toEqual([]);
    });
  });

  describe("durable stamp primitives", () => {
    it("does not export an unconsumed cross-process due registry", () => {
      expect(storeExports).not.toHaveProperty("takeRetrievalMaintenanceDue");
      expect(storeExports).not.toHaveProperty("listRetrievalMaintenanceDue");
      expect(storeExports).not.toHaveProperty("clearRetrievalMaintenanceDue");
    });

    it("readRetrievalMaintenanceStamp parses the row and returns undefined for an empty scope", async () => {
      const present = harness({ stampCompletedAt: isoAgo(5_000) });
      await expect(readRetrievalMaintenanceStamp(present.ctx, { workspaceId: "ws_demo" }))
        .resolves.toBe(NOW.getTime() - 5_000);

      const absent = harness({});
      await expect(readRetrievalMaintenanceStamp(absent.ctx, { workspaceId: "ws_demo" }))
        .resolves.toBeUndefined();
    });

    it("readRetrievalMaintenanceStamp returns undefined for a malformed timestamp", async () => {
      const { ctx } = harness({ stampCompletedAt: "not-a-timestamp" });
      await expect(readRetrievalMaintenanceStamp(ctx, { workspaceId: "ws_demo" })).resolves.toBeUndefined();
    });

    it("writeRetrievalMaintenanceStamp throws with the table name when the upsert errors", async () => {
      const { ctx } = harness({ stampUpsertError: { message: "permission denied" } });
      await expect(
        writeRetrievalMaintenanceStamp(ctx, { workspaceId: "ws_demo" }, NOW.getTime())
      ).rejects.toThrow(
        new RegExp(`^${RETRIEVAL_MAINTENANCE_TABLE} stamp upsert failed: permission denied$`)
      );
    });

    it("retrievalMaintenanceScopeKey folds a missing project to the global lane", () => {
      expect(retrievalMaintenanceScopeKey({ workspaceId: "ws" })).toBe("ws:global");
      expect(retrievalMaintenanceScopeKey({ workspaceId: "ws", projectId: "p" })).toBe("ws:p");
    });

    it("memoizes an absent stamp distinctly from an unreadable stamp", async () => {
      const { ctx } = harness();
      const scope = { workspaceId: "ws_demo" };
      await checkRetrievalMaintenanceDue(ctx, scope, { intervalMs: WINDOW_MS, nowMs: NOW.getTime() });
      expect(await checkRetrievalMaintenanceDue(ctx, scope, {
        intervalMs: WINDOW_MS, nowMs: NOW.getTime() + 1
      })).toMatchObject({ due: true, source: "memo", reason: "no_stamp", detail: undefined });
    });

    it("rememberRetrievalMaintenanceStamp seeds the memo so the next check costs nothing", async () => {
      const { ctx, tableCalls } = harness({});
      rememberRetrievalMaintenanceStamp({ workspaceId: "ws_demo" }, NOW.getTime());

      const check = await checkRetrievalMaintenanceDue(ctx, { workspaceId: "ws_demo" }, {
        intervalMs: WINDOW_MS,
        nowMs: NOW.getTime() + 1_000
      });

      expect(check).toMatchObject({ due: false, source: "memo", roundTrips: 0 });
      expect(tableCalls(RETRIEVAL_MAINTENANCE_TABLE)).toEqual([]);
    });
  });
});

// SPSOL-0926 #124. `hub status` races this check against a 1.5 s deadline. Without cancellation the
// losing tuning-override and stamp fetches stayed in flight against a blackholed host and held the
// process open long after status printed. Only the HTTP transport is faked: the real supabase-js
// client builds the requests and the real store owns signal propagation.
describe("explicit maintenance health check cancellation (#124)", () => {
  const FIXTURE_URL = "https://maintenance-abort.invalid";
  const HEALTH_INPUT = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "codex" as const };
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    resetRetrievalMaintenanceState();
    warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });

  afterEach(() => {
    warn.mockRestore();
    resetRetrievalMaintenanceState();
  });

  interface FakeRequest { table: string; aborted: boolean; settled: boolean }

  /** Requests to `hang` tables never answer until their signal aborts; every other table answers []. */
  function abortRecordingStore(hang: ReadonlySet<string>) {
    const requests: FakeRequest[] = [];
    const fetch: typeof globalThis.fetch = (input, init) => {
      const request = new Request(input, init);
      const record: FakeRequest = { table: new URL(request.url).pathname.replace("/rest/v1/", ""), aborted: false, settled: false };
      requests.push(record);
      if (!hang.has(record.table)) {
        record.settled = true;
        return Promise.resolve(new Response("[]", { status: 200, headers: { "content-type": "application/json" } }));
      }
      const signal = init?.signal ?? undefined;
      return new Promise<Response>((_resolve, reject) => {
        const onAbort = () => {
          record.aborted = true;
          record.settled = true;
          reject(signal?.reason ?? new DOMException("The operation was aborted.", "AbortError"));
        };
        if (signal?.aborted) onAbort();
        else signal?.addEventListener("abort", onAbort, { once: true });
      });
    };
    const client = createClient(FIXTURE_URL, "FAKE_TEST_SERVICE_ROLE_KEY", {
      auth: { persistSession: false, autoRefreshToken: false },
      global: { fetch }
    });
    const store = new SupabaseHubStore(createDemoDataset(), {
      url: FIXTURE_URL,
      serviceRoleKey: "FAKE_TEST_SERVICE_ROLE_KEY",
      retrievalEmbeddingProvider: fixedEmbeddingProvider(),
      client
    });
    return { store, requests };
  }

  /** Settle or report "still pending" so a missing cancellation fails fast instead of hanging. */
  async function settleWithin<T>(pending: Promise<T>, ms = 2_000): Promise<{ value?: T; error?: unknown; pending?: true }> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        pending.then((value) => ({ value }), (error: unknown) => ({ error })),
        new Promise<{ pending: true }>((resolve) => { timer = setTimeout(() => resolve({ pending: true }), ms); })
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  // What `hub status` aborts with. An AbortError-named reason is what stops postgrest-js from
  // retrying the rejected fetch (it retries any other rejection of an idempotent GET).
  const abortReason = () => new DOMException("fixture status deadline", "AbortError");

  async function waitForRequest(requests: FakeRequest[], table: string): Promise<void> {
    await vi.waitFor(() => expect(requests.map((request) => request.table)).toContain(table), { timeout: 2_000, interval: 5 });
  }

  it("aborts the in-flight tuning-override read and never issues the stamp read", async () => {
    const { store, requests } = abortRecordingStore(new Set(["workspace_tuning_overrides", RETRIEVAL_MAINTENANCE_TABLE]));
    const controller = new AbortController();
    const pending = store.retrievalMaintenanceDue(HEALTH_INPUT, { signal: controller.signal });
    await waitForRequest(requests, "workspace_tuning_overrides");

    controller.abort(abortReason());
    const outcome = await settleWithin(pending);

    expect(outcome.pending, "the check must settle once its caller aborts").toBeUndefined();
    expect((outcome.error as Error).name).toBe("AbortError");
    expect((outcome.error as Error).message).toBe("fixture status deadline");
    expect(requests).toEqual([{ table: "workspace_tuning_overrides", aborted: true, settled: true }]);
    // A cancelled override read is not a broken override: no DEFAULT_TUNING fallback warning.
    expect(warn).not.toHaveBeenCalled();
  });

  it("aborts the in-flight stamp read and does not memoize it as stamp_unreadable", async () => {
    const { store, requests } = abortRecordingStore(new Set([RETRIEVAL_MAINTENANCE_TABLE]));
    const controller = new AbortController();
    const pending = store.retrievalMaintenanceDue(HEALTH_INPUT, { signal: controller.signal });
    await waitForRequest(requests, RETRIEVAL_MAINTENANCE_TABLE);

    controller.abort(abortReason());
    const outcome = await settleWithin(pending);

    expect(outcome.pending, "the check must settle once its caller aborts").toBeUndefined();
    expect((outcome.error as Error | undefined)?.message).toBe("fixture status deadline");
    expect(requests).toEqual([
      { table: "workspace_tuning_overrides", aborted: false, settled: true },
      { table: RETRIEVAL_MAINTENANCE_TABLE, aborted: true, settled: true }
    ]);
    expect(requests.every((request) => request.settled), "no Supabase request may stay pending").toBe(true);
    expect(warn).not.toHaveBeenCalled();

    // The stamp memo is process-wide. Had the aborted read been memoized as unreadable, this
    // check (inside the 5 s recheck floor) would answer from the memo with zero round trips.
    const unaborted = abortRecordingStore(new Set());
    expect(await unaborted.store.retrievalMaintenanceDue(HEALTH_INPUT))
      .toMatchObject({ due: true, source: "durable", roundTrips: 1, reason: "no_stamp" });
    expect(unaborted.requests.map((request) => request.table)).toContain(RETRIEVAL_MAINTENANCE_TABLE);
  });

  it("refuses to start any read once the signal is already aborted", async () => {
    const { store, requests } = abortRecordingStore(new Set());
    const controller = new AbortController();
    controller.abort(new Error("already cancelled"));

    await expect(store.retrievalMaintenanceDue(HEALTH_INPUT, { signal: controller.signal })).rejects.toThrow("already cancelled");
    await expect(checkRetrievalMaintenanceDue(createSupabaseStoreContext(store), HEALTH_INPUT, {
      intervalMs: WINDOW_MS, nowMs: Date.now(), signal: controller.signal
    })).rejects.toThrow("already cancelled");
    expect(requests).toEqual([]);
  });

  it("is unchanged without a signal: both reads run and a missing stamp reports no_stamp", async () => {
    const { store, requests } = abortRecordingStore(new Set());

    expect(await store.retrievalMaintenanceDue(HEALTH_INPUT)).toMatchObject({ due: true, source: "durable", reason: "no_stamp" });
    expect(requests.map((request) => request.table)).toEqual(["workspace_tuning_overrides", RETRIEVAL_MAINTENANCE_TABLE]);
    expect(requests.every((request) => !request.aborted)).toBe(true);
  });

  it("a real stamp-read failure under a live signal still reports stamp_unreadable", async () => {
    const requests: string[] = [];
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const table = new URL(new Request(input, init).url).pathname.replace("/rest/v1/", "");
      requests.push(table);
      return table === RETRIEVAL_MAINTENANCE_TABLE
        ? new Response(JSON.stringify({ code: "PGRST205", message: "Could not find the table in the schema cache" }), { status: 404, headers: { "content-type": "application/json" } })
        : new Response("[]", { status: 200, headers: { "content-type": "application/json" } });
    };
    const client = createClient(FIXTURE_URL, "FAKE_TEST_SERVICE_ROLE_KEY", { auth: { persistSession: false, autoRefreshToken: false }, global: { fetch } });
    const store = new SupabaseHubStore(createDemoDataset(), { url: FIXTURE_URL, serviceRoleKey: "FAKE_TEST_SERVICE_ROLE_KEY", client });

    const check = await store.retrievalMaintenanceDue(HEALTH_INPUT, { signal: new AbortController().signal });

    expect(check).toMatchObject({ due: true, source: "unavailable", reason: "stamp_unreadable" });
    expect(check.detail).toMatch(/schema cache/);
    expect(requests).toEqual(["workspace_tuning_overrides", RETRIEVAL_MAINTENANCE_TABLE]);
  });
});
