import type { SupabaseClient } from "@supabase/supabase-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createReceipt } from "../src/receipt.js";
import { storedSessionIntentFromValue } from "../src/session-intent.js";
import { createSkillAttributionEvent } from "../src/skill-attribution.js";
import {
  createEmptyDataset,
  drainOutbox,
  InMemoryHubStore,
  MirrorSnapshotStore,
  readOutboxRecords,
  readSyncState
} from "../src/store.js";
import { SupabaseHubStore } from "../src/supabase-store.js";
import { buildWorkflowLiveItem } from "../src/war-room.js";
import type { SkillOutcomeEvent } from "../src/types.js";

const WORKSPACE_ID = "00000000-0000-4000-8000-000000000101";
const PROJECT_ID = "00000000-0000-4000-8000-000000000102";
const OWNER_ID = "00000000-0000-4000-8000-000000000103";
const ACTOR_ID = "00000000-0000-4000-8000-000000000104";
const FIXED_NOW = "2026-07-11T20:00:00.000Z";

type RetryTable = "tool_call_receipts" | "skill_attribution_events" | "skill_outcome_events";

interface RetryClientState {
  attempts: number;
  persistedRows: Array<Record<string, unknown>>;
}

function createFailOnceClient(targetTable: RetryTable): { client: SupabaseClient; state: RetryClientState } {
  const state: RetryClientState = { attempts: 0, persistedRows: [] };

  function targetResult(row: Record<string, unknown>) {
    state.attempts += 1;
    if (state.attempts === 1) {
      return { data: null, error: { code: "PGRST500", message: `transient ${targetTable} write failure` } };
    }
    state.persistedRows.push(row);
    return { data: row, error: null };
  }

  function builderFor(table: string): Record<string, unknown> {
    let single = false;
    const base: Record<string, unknown> = {};
    const proxy = new Proxy(base, {
      get(target, property, receiver) {
        if (property === "upsert") {
          return (row: Record<string, unknown>) => Promise.resolve(
            table === targetTable ? targetResult(row) : { data: null, error: null }
          );
        }
        if (property === "insert") {
          return (row: Record<string, unknown>) => {
            const insertProxy: Record<string, unknown> = {
              select: () => insertProxy,
              single: () => Promise.resolve(
                table === targetTable ? targetResult(row) : { data: row, error: null }
              )
            };
            return insertProxy;
          };
        }
        if (property === "maybeSingle" || property === "single") {
          return () => {
            single = true;
            return proxy;
          };
        }
        if (property === "then") {
          return (onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) => {
            const data = table === "workspaces" && single
              ? { id: WORKSPACE_ID, owner_id: OWNER_ID, slug: "northwind" }
              : table === "projects" && single
                ? { id: PROJECT_ID, owner_id: OWNER_ID, slug: "serai" }
                : single
                  ? null
                  : [];
            return Promise.resolve({ data, error: null }).then(onFulfilled, onRejected);
          };
        }
        if (property in target) return Reflect.get(target, property, receiver);
        return () => proxy;
      }
    });
    return proxy;
  }

  return {
    client: { from: (table: string) => builderFor(table) } as unknown as SupabaseClient,
    state
  };
}

type CompositeWrite =
  | "actor_scope_intents"
  | "rpc:append_run_event"
  | "runs"
  | "sessions"
  | "tool_call_receipts"
  | "war_room_events"
  | "workflow_live_items";

interface CompositeRetryClientState {
  attempts: Record<string, number>;
  attemptedRows: Record<string, Array<Record<string, unknown>>>;
  persistedRows: Record<string, Array<Record<string, unknown>>>;
}

function createCompositeFailOnceClient(
  failedWrite: CompositeWrite,
  failAtAttempt = 1
): { client: SupabaseClient; state: CompositeRetryClientState } {
  const state: CompositeRetryClientState = { attempts: {}, attemptedRows: {}, persistedRows: {} };

  function writeResult(key: string, row: Record<string, unknown>) {
    state.attempts[key] = (state.attempts[key] ?? 0) + 1;
    (state.attemptedRows[key] ??= []).push(row);
    if (key === failedWrite && state.attempts[key] === failAtAttempt) {
      return { data: null, error: { code: "PGRST500", message: `transient ${key} write failure` } };
    }
    (state.persistedRows[key] ??= []).push(row);
    return { data: row, error: null };
  }

  function builderFor(table: string): Record<string, unknown> {
    let operation: "delete" | "insert" | "select" | "upsert" = "select";
    let row: Record<string, unknown> = {};
    let selectedAfterWrite = false;
    let single = false;
    const proxy = new Proxy<Record<string, unknown>>({}, {
      get(_target, property) {
        if (property === "insert" || property === "upsert") {
          return (nextRow: Record<string, unknown>) => {
            operation = property;
            row = nextRow;
            return proxy;
          };
        }
        if (property === "delete") {
          return () => {
            operation = "delete";
            return proxy;
          };
        }
        if (property === "select") {
          return () => {
            if (operation !== "select") selectedAfterWrite = true;
            return proxy;
          };
        }
        if (property === "single" || property === "maybeSingle") {
          return () => {
            single = true;
            return proxy;
          };
        }
        if (property === "then") {
          return (onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) => {
            let result: { data: unknown; error: { code: string; message: string } | null };
            if (operation === "select") {
              const data = table === "workspaces"
                ? { id: WORKSPACE_ID, owner_id: OWNER_ID, slug: "northwind" }
                : table === "projects"
                  ? { id: PROJECT_ID, owner_id: OWNER_ID, slug: "serai" }
                  // The durable session-binding guard reads sessions back before AND after
                  // materialization; serve whatever this fake already persisted.
                  : table === "sessions"
                    ? state.persistedRows.sessions?.[state.persistedRows.sessions.length - 1] ?? null
                    : null;
              result = { data: single ? data : data ? [data] : [], error: null };
            } else {
              const write = writeResult(table, row);
              const data = write.error
                ? null
                : !selectedAfterWrite
                  ? null
                  : single
                    ? write.data
                    : [{ ...write.data, sequence: 1 }];
              result = { data, error: write.error };
            }
            return Promise.resolve(result).then(onFulfilled, onRejected);
          };
        }
        return () => proxy;
      }
    });
    return proxy;
  }

  return {
    client: {
      from: (table: string) => builderFor(table),
      rpc: (name: string, params: Record<string, unknown>) => Promise.resolve(
        writeResult(`rpc:${name}`, params)
      )
    } as unknown as SupabaseClient,
    state
  };
}

let dir: string;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(FIXED_NOW));
  dir = mkdtempSync(join(tmpdir(), "serai-mirror-same-store-retry-"));
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});

async function expectSameStoreRetry(input: {
  table: RetryTable;
  method: string;
  append: (mirror: MirrorSnapshotStore) => void;
  persistedRow: Record<string, unknown>;
}) {
  const mirror = new MirrorSnapshotStore(createEmptyDataset(), dir);
  input.append(mirror);
  expect(readOutboxRecords(dir).map((record) => record.method)).toEqual([input.method]);

  const fake = createFailOnceClient(input.table);
  const target = new SupabaseHubStore(createEmptyDataset(), {
    url: "http://127.0.0.1:1",
    serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
    client: fake.client
  });

  const first = await drainOutbox(dir, target, () => target.flush());

  expect(first).toMatchObject({ deferred: true, pushed: 0, lastSeq: 0 });
  expect(fake.state.attempts).toBe(1);
  expect(fake.state.persistedRows).toHaveLength(0);
  expect(readSyncState(dir).lastPushedSeq).toBe(0);
  expect(readOutboxRecords(dir)).toHaveLength(1);

  const second = await drainOutbox(dir, target, () => target.flush());

  expect(second).toMatchObject({ deferred: false, pushed: 1, lastSeq: 1 });
  expect(fake.state.attempts).toBe(2);
  expect(fake.state.persistedRows).toHaveLength(1);
  expect(fake.state.persistedRows[0]).toMatchObject(input.persistedRow);
  expect(readSyncState(dir).lastPushedSeq).toBe(1);
  expect(readOutboxRecords(dir)).toHaveLength(0);
}

describe("mirror same-store replay after a failed flush", () => {
  it("force-persists an idempotent receipt replay before advancing the high-water mark", async () => {
    await expectSameStoreRetry({
      table: "tool_call_receipts",
      method: "appendReceipt",
      append: (mirror) => {
        mirror.appendReceipt(createReceipt({
          id: "00000000-0000-4000-8000-000000000201",
          workspaceId: WORKSPACE_ID,
          projectId: PROJECT_ID,
          actorId: ACTOR_ID,
          toolName: "hub_same_store_retry",
          riskLevel: "write",
          status: "executed",
          input: { retry: true }
        }));
      },
      persistedRow: { tool_name: "hub_same_store_retry", status: "executed" }
    });
  });

  it("force-persists an idempotent attribution replay before advancing the high-water mark", async () => {
    const event = createSkillAttributionEvent({
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      skillId: "skill_same_store_retry",
      eventKind: "load",
      evidenceClass: "hook_observed_load",
      sourceKind: "hook_event",
      polarity: "neutral",
      occurredAt: FIXED_NOW
    });
    await expectSameStoreRetry({
      table: "skill_attribution_events",
      method: "appendSkillAttributionEvent",
      append: (mirror) => mirror.appendSkillAttributionEvent(event),
      persistedRow: { source_hash: event.sourceHash, event_kind: "load" }
    });
  });

  it("force-persists an idempotent outcome replay while preserving the schema-v2 write gate", async () => {
    vi.stubEnv("SERAI_SCHEMA_V2_WRITES", "1");
    const event: SkillOutcomeEvent = {
      id: "00000000-0000-4000-8000-000000000301",
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      scope: "project",
      skillId: "skill_same_store_retry",
      outcome: "helped",
      recordedAt: FIXED_NOW,
      inferred: false,
      createdAt: FIXED_NOW
    };
    await expectSameStoreRetry({
      table: "skill_outcome_events",
      method: "appendSkillOutcomeEvent",
      append: (mirror) => mirror.appendSkillOutcomeEvent(event),
      persistedRow: { outcome: "helped", recorded_at: FIXED_NOW }
    });
  });

  it("does not force an outcome write when the schema-v2 gate is disabled", async () => {
    vi.stubEnv("SERAI_SCHEMA_V2_WRITES", "0");
    const mirror = new MirrorSnapshotStore(createEmptyDataset(), dir);
    mirror.appendSkillOutcomeEvent({
      id: "00000000-0000-4000-8000-000000000302",
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      scope: "project",
      skillId: "skill_same_store_retry",
      outcome: "helped",
      recordedAt: FIXED_NOW,
      inferred: false,
      createdAt: FIXED_NOW
    });
    const fake = createFailOnceClient("skill_outcome_events");
    const target = new SupabaseHubStore(createEmptyDataset(), {
      url: "http://127.0.0.1:1",
      serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
      client: fake.client
    });

    const result = await drainOutbox(dir, target, () => target.flush());

    expect(result).toMatchObject({ deferred: false, pushed: 1, lastSeq: 1 });
    expect(fake.state.attempts).toBe(0);
    expect(fake.state.persistedRows).toHaveLength(0);
    expect(readOutboxRecords(dir)).toHaveLength(0);
  });

  it("re-enqueues a duplicate run event and its run projection before ACKing the retry", async () => {
    const seed = createEmptyDataset();
    const planning = new InMemoryHubStore(seed, { clone: false });
    const { run } = planning.startRun({
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      actorId: ACTOR_ID,
      surface: "codex",
      idempotencyKey: "run_same_store_retry"
    });
    const mirror = new MirrorSnapshotStore(seed, dir);
    mirror.recordRunEvent({
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      actorId: ACTOR_ID,
      runId: run.id,
      eventType: "ContextCompiled",
      idempotencyKey: "run_event_same_store_retry"
    });

    const fake = createCompositeFailOnceClient("rpc:append_run_event");
    const target = new SupabaseHubStore(seed, {
      url: "http://127.0.0.1:1",
      serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
      client: fake.client
    });

    const first = await drainOutbox(dir, target, () => target.flush());
    expect(first).toMatchObject({ deferred: true, pushed: 0, lastSeq: 0 });
    expect(fake.state.attempts["rpc:append_run_event"]).toBe(1);
    expect(fake.state.attempts.runs).toBe(1);

    const second = await drainOutbox(dir, target, () => target.flush());
    expect(second).toMatchObject({ deferred: false, pushed: 1, lastSeq: 1 });
    expect(fake.state.attempts["rpc:append_run_event"]).toBe(2);
    expect(fake.state.attempts.runs).toBe(2);
    expect(fake.state.persistedRows["rpc:append_run_event"]).toHaveLength(1);
    expect(fake.state.persistedRows.runs).toHaveLength(2);
    expect(fake.state.persistedRows["rpc:append_run_event"]?.[0]).toMatchObject({
      p_event_type: "ContextCompiled",
      p_idempotency_key: "run_event_same_store_retry"
    });
    expect(readOutboxRecords(dir)).toHaveLength(0);
  });

  it("re-enqueues the session-intent receipt and authoritative session row before ACKing", async () => {
    const mirror = new MirrorSnapshotStore(createEmptyDataset(), dir);
    mirror.setSessionIntentState({
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      actorId: ACTOR_ID,
      sessionId: "00000000-0000-4000-8000-000000000401",
      intent: storedSessionIntentFromValue("same-store session retry", FIXED_NOW)
    });
    const fake = createCompositeFailOnceClient("tool_call_receipts");
    const target = new SupabaseHubStore(createEmptyDataset(), {
      url: "http://127.0.0.1:1",
      serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
      client: fake.client
    });

    const first = await drainOutbox(dir, target, () => target.flush());
    expect(first).toMatchObject({ deferred: true, pushed: 0, lastSeq: 0 });
    const sessionsAfterFirst = fake.state.attempts.sessions ?? 0;

    const second = await drainOutbox(dir, target, () => target.flush());
    expect(second).toMatchObject({ deferred: false, pushed: 1, lastSeq: 1 });
    expect(fake.state.attempts.tool_call_receipts).toBe(2);
    expect(fake.state.attempts.sessions).toBeGreaterThan(sessionsAfterFirst);
    expect(fake.state.persistedRows.tool_call_receipts).toHaveLength(1);
    expect(fake.state.persistedRows.sessions?.at(-1)).toMatchObject({
      state: { intent: { text: "same-store session retry" } }
    });
    expect(readOutboxRecords(dir)).toHaveLength(0);
  });

  it("re-enqueues the actor-intent receipt and authoritative scope row before ACKing", async () => {
    const mirror = new MirrorSnapshotStore(createEmptyDataset(), dir);
    mirror.setActorScopeIntentState({
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      actorId: ACTOR_ID,
      intent: storedSessionIntentFromValue("same-store actor retry", FIXED_NOW)
    });
    const fake = createCompositeFailOnceClient("tool_call_receipts");
    const target = new SupabaseHubStore(createEmptyDataset(), {
      url: "http://127.0.0.1:1",
      serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
      client: fake.client
    });

    const first = await drainOutbox(dir, target, () => target.flush());
    expect(first).toMatchObject({ deferred: true, pushed: 0, lastSeq: 0 });
    const intentsAfterFirst = fake.state.attempts.actor_scope_intents ?? 0;

    const second = await drainOutbox(dir, target, () => target.flush());
    expect(second).toMatchObject({ deferred: false, pushed: 1, lastSeq: 1 });
    expect(fake.state.attempts.tool_call_receipts).toBe(2);
    expect(fake.state.attempts.actor_scope_intents).toBeGreaterThan(intentsAfterFirst);
    expect(fake.state.persistedRows.tool_call_receipts).toHaveLength(1);
    expect(fake.state.persistedRows.actor_scope_intents?.at(-1)).toMatchObject({
      intent: { text: "same-store actor retry" }
    });
    expect(readOutboxRecords(dir)).toHaveLength(0);
  });

  it("re-enqueues a duplicate war-room composite while preserving non-fatal event persistence", async () => {
    const mirror = new MirrorSnapshotStore(createEmptyDataset(), dir);
    mirror.emitWarRoomEvent({
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      actorId: ACTOR_ID,
      surface: "codex",
      eventType: "workflow_state_changed",
      title: "same-store war-room retry",
      idempotencyKey: "war_room_same_store_retry",
      liveItem: { kind: "subagent", status: "running" }
    });
    const fake = createCompositeFailOnceClient("workflow_live_items");
    const target = new SupabaseHubStore(createEmptyDataset(), {
      url: "http://127.0.0.1:1",
      serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
      client: fake.client
    });

    const first = await drainOutbox(dir, target, () => target.flush());
    expect(first).toMatchObject({ deferred: true, pushed: 0, lastSeq: 0 });
    expect(fake.state.attempts.workflow_live_items).toBe(1);
    expect(fake.state.attempts.war_room_events).toBe(1);
    expect(target.snapshot().workflowLiveItems).toHaveLength(0);
    expect(readSyncState(dir).lastPushedSeq).toBe(0);
    expect(readOutboxRecords(dir)).toHaveLength(1);

    vi.advanceTimersByTime(60_000);
    const second = await drainOutbox(dir, target, () => target.flush());
    expect(second).toMatchObject({ deferred: false, pushed: 1, lastSeq: 1 });
    expect(fake.state.attempts.workflow_live_items).toBe(2);
    expect(fake.state.attempts.war_room_events).toBe(2);
    expect(fake.state.persistedRows.workflow_live_items).toHaveLength(1);
    expect(fake.state.persistedRows.workflow_live_items?.[0]).toEqual(fake.state.attemptedRows.workflow_live_items?.[0]);
    expect(fake.state.persistedRows.war_room_events).toHaveLength(2);
    expect(fake.state.persistedRows.workflow_live_items?.[0]).toMatchObject({
      kind: "subagent",
      status: "running",
      title: "same-store war-room retry"
    });
    expect(readOutboxRecords(dir)).toHaveLength(0);
  });

  it.each([false, true])("retries a rolled-back live-item update while preserving later progress (superseded: %s)", async (superseded) => {
    const fake = createCompositeFailOnceClient("workflow_live_items", 2);
    const target = new SupabaseHubStore(createEmptyDataset(), {
      url: "http://127.0.0.1:1",
      serviceRoleKey: ["sk", "FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx"].join("-"),
      client: fake.client
    });
    const original = target.appendWorkflowLiveItem(buildWorkflowLiveItem({
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      surface: "codex",
      kind: "subagent",
      status: "running",
      title: "original live item",
      now: FIXED_NOW
    }));
    await target.flush();
    const mirror = new MirrorSnapshotStore(target.snapshot(), dir);
    vi.advanceTimersByTime(60_000);
    mirror.emitWarRoomEvent({
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      surface: "codex",
      eventType: "workflow_state_changed",
      title: "finished live item",
      idempotencyKey: "war_room_update_same_store_retry",
      liveItem: { id: original.id, kind: "subagent", status: "succeeded" }
    });

    const first = await drainOutbox(dir, target, () => target.flush());
    expect(first).toMatchObject({ deferred: true, pushed: 0, lastSeq: 0 });
    expect(target.snapshot().workflowLiveItems).toEqual([original]);
    expect(fake.state.attempts.workflow_live_items).toBe(2);
    expect(readOutboxRecords(dir)).toHaveLength(1);

    vi.advanceTimersByTime(60_000);
    if (superseded) {
      target.appendWorkflowLiveItem(buildWorkflowLiveItem({
        id: original.id,
        workspaceId: WORKSPACE_ID,
        projectId: PROJECT_ID,
        surface: "codex",
        kind: "subagent",
        status: "failed",
        title: "later live item",
        now: new Date().toISOString()
      }, original));
      await target.flush();
    }
    const second = await drainOutbox(dir, target, () => target.flush());
    expect(second).toMatchObject({ deferred: false, pushed: 1, lastSeq: 1 });
    expect(fake.state.attempts.workflow_live_items).toBe(superseded ? 4 : 3);
    expect(fake.state.persistedRows.workflow_live_items).toHaveLength(superseded ? 3 : 2);
    expect(fake.state.persistedRows.workflow_live_items?.at(-1)).toEqual(fake.state.attemptedRows.workflow_live_items?.[superseded ? 2 : 1]);
    expect(target.snapshot().workflowLiveItems).toEqual([expect.objectContaining({
      id: original.id,
      status: superseded ? "failed" : "succeeded",
      title: superseded ? "later live item" : "finished live item",
      startedAt: original.startedAt
    })]);
    expect(fake.state.attempts.war_room_events).toBe(2);
    expect(readOutboxRecords(dir)).toHaveLength(0);
  });
});
