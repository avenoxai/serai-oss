import type { SupabaseClient } from "@supabase/supabase-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createDemoDataset } from "../src/fixtures.js";
import { InMemoryHubStore } from "../src/store.js";
import { createResourceShareGrant } from "../src/sharing.js";
import { SupabaseHubStore } from "../src/supabase-store.js";
import type { SupabaseStoreContext } from "../src/supabase/context.js";
import { persistWarRoomEvent } from "../src/supabase/repositories/war-room.js";
import {
  buildSafeEnvelope,
  buildWarRoomExecutionLog,
  buildWarRoomExecutionLogs,
  buildWarRoomEvent,
  buildWarRoomSnapshot,
  buildWorkflowLiveItem,
  emitWarRoomEventOnStore,
  classifyWarRoomExecutionLogLane,
  classifyWarRoomExecutionLogLevel,
  isLiveItemInWindow,
  isLiveItemStale,
  isTerminalLiveStatus,
  nextWarRoomConnectionState,
  nextWarRoomSequence,
  redactWarRoomEventForViewer,
  redactWarRoomSnapshotForViewer,
  viewerCanSeeRawWarRoomEvent,
  warRoomExecutionLogLanes,
  warRoomExecutionLogLevels,
  warRoomChannelName,
  warRoomEventTypes,
  workflowLiveKinds,
  sanitizeWarRoomText,
  WAR_ROOM_LIVE_WINDOW_MS,
  WAR_ROOM_SNAPSHOT_MAX_EVENTS,
  WAR_ROOM_STALE_MS,
  type WarRoomViewer
} from "../src/war-room.js";
import type { WarRoomEvent } from "../src/types.js";

const WS = "ws_demo";
const PROJECT = "proj_serai";
const AVENOX = "user_avenox";
const READER = "user_reader";
// agent_codex + agent_claude_code are both owned by user_avenox (same seat, two surfaces);
// agent_readonly is owned by user_reader (a different seat).
const CODEX = "agent_codex";
const CLAUDE_CODE = "agent_claude_code";
const READONLY = "agent_readonly";

function freshStore() {
  return new InMemoryHubStore(createDemoDataset());
}

function sampleEvent(overrides: Partial<WarRoomEvent> = {}): WarRoomEvent {
  return buildWarRoomEvent({
    sequence: 1,
    workspaceId: WS,
    projectId: PROJECT,
    actorId: CODEX,
    seatOwnerId: AVENOX,
    surface: "codex",
    eventType: "tool_call_started",
    safeTitle: "Codex ran github.create_issue",
    receiptId: "rcpt_1",
    ...overrides
  });
}

interface CapturedUpsert {
  table: string;
  row: Record<string, unknown>;
  options?: { onConflict?: string; ignoreDuplicates?: boolean };
}

function makeOfflineSupabaseStore(captures: CapturedUpsert[] = []): SupabaseHubStore {
  function makeBuilder(table: string): Record<string, unknown> {
    let single = false;
    const base: Record<string, unknown> = {
      upsert: (row: Record<string, unknown>, options?: { onConflict?: string; ignoreDuplicates?: boolean }) => {
        captures.push({ table, row, options });
        return proxy;
      },
      select: () => proxy,
      single: () => {
        single = true;
        return proxy;
      },
      maybeSingle: () => {
        single = true;
        return proxy;
      },
      then: (onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) => {
        const latest = lastCapturedUpsert(captures, table)?.row;
        const value = table === "war_room_events" && single
          ? { data: latest ? {
              id: latest.id,
              workspace_id: latest.workspace_id,
              project_id: latest.project_id,
              sequence: 42
            } : null, error: null }
          : { data: single ? null : [], error: null };
        return Promise.resolve(value).then(onFulfilled, onRejected);
      }
    };
    const proxy: Record<string, unknown> = new Proxy(base, {
      get(target, prop, receiver) {
        if (prop in target) return Reflect.get(target, prop, receiver);
        return () => proxy;
      }
    });
    return proxy;
  }

  return new SupabaseHubStore(createDemoDataset(), {
    url: "http://127.0.0.1:1",
    serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
    client: { from: (table: string) => makeBuilder(table) } as unknown as SupabaseClient
  });
}

function lastCapturedUpsert(captures: CapturedUpsert[], table: string): CapturedUpsert | undefined {
  for (let index = captures.length - 1; index >= 0; index -= 1) {
    const capture = captures[index];
    if (capture?.table === table) return capture;
  }
  return undefined;
}

describe("war room constants", () => {
  it("exposes the locked event types including the Coach suggestion and delegation bridge lanes", () => {
    expect(warRoomEventTypes).toHaveLength(16);
    expect(warRoomEventTypes).toEqual([
      "agent_presence_changed",
      "workflow_state_changed",
      "tool_call_started",
      "tool_call_finished",
      "approval_requested",
      "approval_decided",
      "handoff_offered",
      "receipt_committed",
      "agent_liveness_escalated",
      "coach_suggestion_offered",
      "coach_suggestion_accepted",
      "coach_suggestion_dismissed",
      "delegation_question_asked",
      "delegation_question_answered",
      "delegation_guidance_issued",
      "delegation_progress_noted"
    ]);
  });

  it("exposes locked execution log lanes and levels", () => {
    expect(warRoomExecutionLogLanes).toEqual(["timeline", "execution", "debug"]);
    expect(warRoomExecutionLogLevels).toEqual(["debug", "info", "warn", "error"]);
  });

  it("includes the subagent live kind for fan-out lanes (P3.R5)", () => {
    // The runtime constant must stay in lockstep with the WorkflowLiveKind type so a
    // SubagentStart/Stop hook can key a war-room live item into a fan-out lane.
    expect(workflowLiveKinds).toContain("subagent");
    expect(workflowLiveKinds).toEqual(["session", "tool_call", "approval", "handoff", "checkpoint", "subagent"]);
  });

  it("locks the 60-minute live window and 15-minute stale marker", () => {
    expect(WAR_ROOM_LIVE_WINDOW_MS).toBe(60 * 60 * 1000);
    expect(WAR_ROOM_STALE_MS).toBe(15 * 60 * 1000);
    expect(WAR_ROOM_SNAPSHOT_MAX_EVENTS).toBe(250);
  });

  it("derives the private per-project channel name", () => {
    expect(warRoomChannelName(PROJECT)).toBe("warroom:project:proj_serai");
  });
});

describe("SupabaseHubStore war-room flush isolation", () => {
  it("swallows non-fatal queued failures without poisoning flush or later queued effects", async () => {
    const store = makeOfflineSupabaseStore();
    const effects: string[] = [];
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const queue = store as unknown as {
      enqueue(action: () => Promise<void>, options?: { nonFatal?: boolean }): void;
      pendingFailure?: unknown;
    };

    try {
      queue.enqueue(async () => {
        throw new Error("war-room insert failed");
      }, { nonFatal: true });
      queue.enqueue(async () => {
        effects.push("scratchpad persisted");
      });

      await expect(store.flush()).resolves.toMatchObject({ writtenTables: expect.any(Array) });
      expect(effects).toEqual(["scratchpad persisted"]);
      expect(queue.pendingFailure).toBeUndefined();
      expect(warn).toHaveBeenCalledWith("[serai] non-fatal persistence action failed:", "war-room insert failed");
    } finally {
      warn.mockRestore();
    }
  });

  it("nulls live_item_id when the resolved parent is not present in workflowLiveItems", async () => {
    const captures: CapturedUpsert[] = [];
    const store = makeOfflineSupabaseStore(captures);
    const liveItemId = "11111111-1111-4111-8111-111111111111";
    (store as unknown as { persistedWorkflowLiveItemIds: Set<string> }).persistedWorkflowLiveItemIds.add(liveItemId);

    store.appendWarRoomEvent(sampleEvent({ id: "evt_absent_parent", liveItemId }));
    await expect(store.flush()).resolves.toMatchObject({ writtenTables: expect.any(Array) });

    const eventRow = lastCapturedUpsert(captures, "war_room_events")?.row;
    expect(eventRow?.live_item_id).toBeNull();
  });

  it("preserves live_item_id when the resolved parent is present in workflowLiveItems", async () => {
    const captures: CapturedUpsert[] = [];
    const store = makeOfflineSupabaseStore(captures);
    const liveItemId = "22222222-2222-4222-8222-222222222222";
    store.appendWorkflowLiveItem(buildWorkflowLiveItem({
      id: liveItemId,
      workspaceId: WS,
      projectId: PROJECT,
      actorId: CODEX,
      surface: "codex",
      kind: "tool_call",
      status: "running",
      title: "Tool call"
    }));
    await expect(store.flush()).resolves.toMatchObject({ writtenTables: expect.any(Array) });

    store.appendWarRoomEvent(sampleEvent({ id: "evt_present_parent", liveItemId }));
    await expect(store.flush()).resolves.toMatchObject({ writtenTables: expect.any(Array) });

    const eventRow = lastCapturedUpsert(captures, "war_room_events")?.row;
    expect(eventRow?.live_item_id).toBe(liveItemId);
  });

  it("uses DO NOTHING for primary-key replay instead of taking the WORM-rejected update branch", async () => {
    const captures: CapturedUpsert[] = [];
    const store = makeOfflineSupabaseStore(captures);
    store.appendWarRoomEvent(sampleEvent({
      id: "33333333-3333-4333-8333-333333333333",
      idempotencyKey: undefined
    }));

    await expect(store.flush()).resolves.toMatchObject({ writtenTables: expect.any(Array) });

    expect(lastCapturedUpsert(captures, "war_room_events")?.options).toEqual({
      onConflict: "id",
      ignoreDuplicates: true
    });
  });
});

interface WarRoomClientTrace {
  upsertOptions: Array<{ onConflict?: string; ignoreDuplicates?: boolean } | undefined>;
  filters: Array<[string, unknown]>;
}

function warRoomReplayContext(
  responses: Array<{ data: unknown; error: { message: string } | null }>
): { ctx: SupabaseStoreContext; trace: WarRoomClientTrace } {
  const trace: WarRoomClientTrace = { upsertOptions: [], filters: [] };
  let responseIndex = 0;
  function from() {
    const builder = {
      upsert: (_row: unknown, options?: { onConflict?: string; ignoreDuplicates?: boolean }) => {
        trace.upsertOptions.push(options);
        return builder;
      },
      select: () => builder,
      eq: (column: string, value: unknown) => {
        trace.filters.push([column, value]);
        return builder;
      },
      maybeSingle: () => builder,
      then: (resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) => {
        const response = responses[responseIndex++];
        return Promise.resolve(response).then(resolve, reject);
      }
    };
    return builder;
  }
  const store = new SupabaseHubStore(createDemoDataset(), {
    url: "http://127.0.0.1:1",
    serviceRoleKey: ["fixture", "service", "role"].join("-"),
    client: { from } as unknown as SupabaseClient
  });
  return { ctx: store as unknown as SupabaseStoreContext, trace };
}

describe("war-room WORM-safe replay persistence", () => {
  const id = "44444444-4444-4444-8444-444444444444";
  const persisted = {
    id,
    workspace_id: WS,
    project_id: PROJECT,
    sequence: 73
  };

  it("adopts the exact same-scope identity and authoritative sequence after a no-op replay", async () => {
    const event = sampleEvent({ id, idempotencyKey: undefined, sequence: 999 });
    const responses: Array<{ data: unknown; error: { message: string } | null }> = [];
    const { ctx, trace } = warRoomReplayContext(responses);
    const persistedIdentity = {
      ...persisted,
      id: event.id,
      workspace_id: ctx.resolveAlias(WS),
      project_id: ctx.resolveAlias(PROJECT)
    };
    responses.push(
      { data: [], error: null },
      { data: persistedIdentity, error: null }
    );

    await persistWarRoomEvent(ctx, event);

    expect(trace.upsertOptions).toEqual([{ onConflict: "id", ignoreDuplicates: true }]);
    expect(trace.filters).toEqual([["id", persistedIdentity.id]]);
    expect(event).toMatchObject({ id: persistedIdentity.id, sequence: 73 });
  });

  it("refuses a replay whose exact-id readback is missing", async () => {
    const { ctx } = warRoomReplayContext([
      { data: [], error: null },
      { data: null, error: null }
    ]);
    await expect(persistWarRoomEvent(
      ctx,
      sampleEvent({ id, idempotencyKey: undefined })
    )).rejects.toThrow("war_room_events replay lookup returned no row");
  });

  it("adopts a natural-key replay only from the exact workspace and project scope", async () => {
    const responses: Array<{ data: unknown; error: { message: string } | null }> = [];
    const { ctx, trace } = warRoomReplayContext(responses);
    const event = sampleEvent({ idempotencyKey: "stable-replay-key", sequence: 999 });
    const databaseIdentity = {
      id: "66666666-6666-4666-8666-666666666666",
      workspace_id: ctx.resolveAlias(WS),
      project_id: ctx.resolveAlias(PROJECT),
      sequence: 74
    };
    responses.push(
      { data: [], error: null },
      { data: databaseIdentity, error: null }
    );

    await persistWarRoomEvent(ctx, event);

    expect(trace.upsertOptions).toEqual([{
      onConflict: "workspace_id,project_id,idempotency_key",
      ignoreDuplicates: true
    }]);
    expect(trace.filters).toEqual([
      ["workspace_id", databaseIdentity.workspace_id],
      ["project_id", databaseIdentity.project_id],
      ["idempotency_key", "stable-replay-key"]
    ]);
    expect(event).toMatchObject({ id: databaseIdentity.id, sequence: 74 });
  });

  it.each([
    { conflict: { ...persisted, id: "55555555-5555-4555-8555-555555555555" }, label: "id" },
    { conflict: { ...persisted, workspace_id: "ws_other" }, label: "workspace" },
    { conflict: { ...persisted, project_id: "project_other" }, label: "project" },
    { conflict: { ...persisted, sequence: 0 }, label: "sequence" }
  ])("refuses conflicting $label replay identity", async ({ conflict }) => {
    const event = sampleEvent({ id, idempotencyKey: undefined });
    const expectedId = event.id;
    const response = {
      ...conflict,
      id: conflict.id === persisted.id ? expectedId : conflict.id
    };
    const { ctx } = warRoomReplayContext([
      { data: [], error: null },
      { data: response, error: null }
    ]);
    await expect(persistWarRoomEvent(
      ctx,
      event
    )).rejects.toThrow("war_room_events replay lookup returned a conflicting identity");
  });
});

describe("buildSafeEnvelope", () => {
  it("returns an empty object for undefined", () => {
    expect(buildSafeEnvelope(undefined)).toEqual({});
  });

  it("drops raw / sensitive keys at the top level", () => {
    const safe = buildSafeEnvelope({
      toolName: "github.create_issue",
      status: "running",
      toolInput: { title: "secret plan" },
      output: "raw output",
      apiKey: "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"
    });
    expect(safe).toEqual({ toolName: "github.create_issue", status: "running" });
    expect(safe).not.toHaveProperty("toolInput");
    expect(safe).not.toHaveProperty("output");
    expect(safe).not.toHaveProperty("apiKey");
  });

  it("strips raw keys deeply inside nested objects and arrays", () => {
    const safe = buildSafeEnvelope({
      step: { label: "draft", input: { body: "raw" } },
      steps: [{ label: "a", secret: "x" }, { label: "b" }]
    });
    expect(safe).toEqual({
      step: { label: "draft" },
      steps: [{ label: "a" }, { label: "b" }]
    });
  });

  // G193: the envelope redactor is SURGICAL — it replaces the matched credential span (with the
  // named marker for that credential class) and keeps the surrounding prose, instead of collapsing
  // the whole line to a bare marker. These expectations were flipped from the old all-or-nothing
  // shape: what must hold is that no secret survives, not that the author's sentence is destroyed
  // along with it.
  it("redacts secret-looking string values under otherwise allowed keys", () => {
    const safe = buildSafeEnvelope({
      summary: "Token was Bearer abcdefghijklmnopqrstuvwxyz1234567890",
      message: "request failed",
      details: {
        note: "github_pat_abcdefghijklmnopqrstuvwxyz1234567890"
      },
      outputs: ["ok", "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"]
    });

    expect(safe).toEqual({
      summary: "Token was [REDACTED:bearer-token]",
      message: "request failed",
      details: { note: "[REDACTED:github-pat]" },
      outputs: ["ok", "[REDACTED:openai-key]"]
    });
  });

  it("redacts large serialized payload strings that masquerade as safe summaries", () => {
    const rawBlob = JSON.stringify({
      status: "failed",
      output: "x".repeat(160)
    });

    expect(buildSafeEnvelope({ safeOutput: rawBlob })).toEqual({
      safeOutput: "[redacted:structured-payload]"
    });
  });

  // G226: the strip stays, but it must stop being SILENT. Opt-in marking names every
  // dropped path so a caller that believed its payload was stored verbatim can see
  // exactly what was removed.
  describe("markRedactions (G226)", () => {
    it("does not add a marker by default", () => {
      const safe = buildSafeEnvelope({ command: "curl -sS https://app.serai.run", output: "HTTP 200" });
      expect(safe).toEqual({ command: "curl -sS https://app.serai.run" });
      expect(safe).not.toHaveProperty("redactedKeys");
    });

    it("names top-level stripped keys when marking is on", () => {
      const safe = buildSafeEnvelope(
        { command: "curl -sS https://app.serai.run", output: "HTTP 200", summary: "reachable" },
        { markRedactions: true }
      );
      expect(safe).toEqual({
        command: "curl -sS https://app.serai.run",
        summary: "reachable",
        redactedKeys: ["output"]
      });
    });

    it("names stripped paths nested inside arrays and objects", () => {
      const safe = buildSafeEnvelope(
        {
          diagnostics: [
            { command: "pnpm test", scope: "packages/core", output: "112 passed" },
            { command: "pnpm typecheck", scope: ".", status: "pass" }
          ],
          detail: { step: { label: "recheck", body: "raw" } }
        },
        { markRedactions: true }
      );
      expect(safe.redactedKeys).toEqual(["diagnostics[0].output", "detail.step.body"]);
      expect(safe.diagnostics).toEqual([
        { command: "pnpm test", scope: "packages/core" },
        { command: "pnpm typecheck", scope: ".", status: "pass" }
      ]);
    });

    it("omits the marker when nothing was stripped", () => {
      const safe = buildSafeEnvelope({ summary: "all good" }, { markRedactions: true });
      expect(safe).toEqual({ summary: "all good" });
    });

    it("overwrites caller-supplied redactedKeys with sanitizer-generated paths", () => {
      const safe = buildSafeEnvelope(
        { redactedKeys: ["upstream.secret"], output: "dropped here" },
        { markRedactions: true }
      );
      expect(safe.redactedKeys).toEqual(["output"]);
      expect(JSON.stringify(safe)).not.toContain("upstream.secret");
    });

    it("keeps the marker to key paths, never the redacted values", () => {
      const safe = buildSafeEnvelope(
        { authorization: "dropped-value-must-not-appear", summary: "ok" },
        { markRedactions: true }
      );
      expect(safe.redactedKeys).toEqual(["authorization"]);
      expect(JSON.stringify(safe)).not.toContain("dropped-value-must-not-appear");
    });
  });

  // Regression (P0 — Codex review 2026-05-21): the exact reproduction the reviewer
  // showed leaking. Nested arrays must be recursed (not returned verbatim) and
  // auth/header/cookie/token-shaped keys must be denied regardless of casing/separators.
  it("recurses arrays nested inside arrays and denies auth-shaped keys", () => {
    const safe = buildSafeEnvelope({
      headers: { authorization: "Bearer secret" },
      steps: [[{ input: "raw" }]],
      accessToken: "tok"
    });
    expect(safe).toEqual({ steps: [[{}]] });
    expect(safe).not.toHaveProperty("headers");
    expect(safe).not.toHaveProperty("accessToken");
  });

  it("denies casing and separator variants of sensitive keys", () => {
    const safe = buildSafeEnvelope({
      "Access-Token": "a",
      access_token: "b",
      Authorization: "c",
      "Set-Cookie": "d",
      refreshToken: "e",
      privateKey: "f",
      clientSecret: "g",
      keep: "visible"
    });
    expect(safe).toEqual({ keep: "visible" });
  });

  it("strips sensitive keys buried in deeply nested arrays", () => {
    const safe = buildSafeEnvelope({
      runs: [{ attempts: [[{ label: "ok", authorization: "Bearer x", payload: { y: 1 } }]] }]
    });
    expect(safe).toEqual({ runs: [{ attempts: [[{ label: "ok" }]] }] });
  });
});

describe("war room execution logs", () => {
  it.each([
    ["tool_call_started", {}, "execution", "info"],
    ["workflow_state_changed", {}, "timeline", "info"],
    ["workflow_state_changed", { debug: true }, "debug", "debug"],
    ["approval_decided", { decision: "rejected" }, "timeline", "warn"],
    ["tool_call_finished", { status: "failed" }, "execution", "error"],
    ["receipt_committed", { logLane: "execution", logLevel: "warn" }, "execution", "warn"]
  ] as const)("classifies %s with %j as %s/%s", (eventType, safePayload, lane, level) => {
    const event = sampleEvent({ eventType, safePayload });
    expect(classifyWarRoomExecutionLogLane(event)).toBe(lane);
    expect(classifyWarRoomExecutionLogLevel(event)).toBe(level);
  });

  // The production emitter (tool-router/run-events-projection) writes `{ toolName, decision }`
  // and NO `status` key. The classifier used to compare `decision` only against `block` /
  // `rejected`, which that emitter never writes, so every governed tool call — executed,
  // blocked or failed — landed on `info` and the level column was a constant function.
  describe("classifyWarRoomExecutionLogLevel over emitter-shaped payloads", () => {
    it.each([
      // decision values the tool router actually writes (no `status` key at all)
      ["tool_call_finished", { toolName: "github.create_issue", decision: "executed" }, "info"],
      ["tool_call_finished", { toolName: "github.create_issue", decision: "blocked" }, "warn"],
      ["tool_call_finished", { toolName: "github.create_issue", decision: "failed" }, "error"],
      // Fifth ToolInvocationDecision member: a ticket is the SUCCESS-path handoff of an already
      // approved host command awaiting its pre-spawn claim, not a condition needing a human.
      ["tool_call_finished", { toolName: "host.run_command", decision: "host_execution_ticket" }, "info"],
      ["approval_requested", { toolName: "github.push_branch", decision: "needs_approval" }, "warn"],
      // needs_approval on any other event type is still a human being waited on
      ["workflow_state_changed", { decision: "needs_approval" }, "warn"],
      // `failed` off the tool-call lane is attention, not an execution error
      ["receipt_committed", { status: "failed" }, "warn"],
      ["workflow_state_changed", { decision: "failed" }, "warn"],
      // an approval_requested event with no decision key still reads as attention
      ["approval_requested", { toolName: "github.push_branch" }, "warn"],
      // delegation dialogue
      ["delegation_question_asked", { messageId: "msg_1", blocking: true }, "warn"],
      ["delegation_question_answered", { messageId: "msg_1", resolution: "answered" }, "info"],
      ["delegation_guidance_issued", { messageId: "msg_2" }, "info"],
      ["delegation_progress_noted", { taskId: "task_1" }, "info"],
      // legacy strings kept for hand-written / client-supplied emitters
      ["tool_call_finished", { status: "error" }, "error"],
      ["tool_call_finished", { status: "failed" }, "error"],
      ["workflow_state_changed", { status: "blocked" }, "warn"],
      ["approval_decided", { decision: "rejected" }, "warn"],
      ["workflow_state_changed", { decision: "block" }, "warn"],
      // debug lane, and the default
      ["workflow_state_changed", { debug: true }, "debug"],
      ["tool_call_started", { logLane: "debug" }, "debug"],
      ["tool_call_started", { toolName: "github.create_issue" }, "info"],
      // an unrecognised decision string must not invent a level
      ["tool_call_finished", { toolName: "shell", decision: "partially_executed" }, "info"],
      ["workflow_state_changed", {}, "info"]
    ] as const)("classifies %s with %j as %s", (eventType, safePayload, level) => {
      expect(classifyWarRoomExecutionLogLevel(sampleEvent({ eventType, safePayload }))).toBe(level);
    });

    it.each([
      // an explicit, valid logLevel wins over every derived rule, in both directions
      ["tool_call_finished", { decision: "failed", logLevel: "info" }, "info"],
      ["tool_call_finished", { decision: "executed", logLevel: "error" }, "error"],
      ["delegation_question_asked", { logLevel: "debug" }, "debug"],
      ["approval_requested", { decision: "needs_approval", logLevel: "info" }, "info"]
    ] as const)("lets an explicit logLevel override the derived level for %s %j", (eventType, safePayload, level) => {
      expect(classifyWarRoomExecutionLogLevel(sampleEvent({ eventType, safePayload }))).toBe(level);
    });

    it("ignores an explicit logLevel that is not a known level and falls through to the table", () => {
      const event = sampleEvent({ eventType: "tool_call_finished", safePayload: { decision: "blocked", logLevel: "critical" } });
      expect(classifyWarRoomExecutionLogLevel(event)).toBe("warn");
    });

    it("regression: a blocked governed tool call is never info", () => {
      // Exactly the payload projectToolCallToWarRoom emits for a policy-blocked call.
      const log = buildWarRoomExecutionLog(
        sampleEvent({
          eventType: "tool_call_finished",
          safeTitle: "codex → github.push_branch",
          safePayload: { toolName: "github.push_branch", decision: "blocked" }
        })
      );
      expect(log.level).toBe("warn");
      expect(log.lane).toBe("execution");
    });

    it("regression: a failed governed tool call surfaces as error, not info", () => {
      const log = buildWarRoomExecutionLog(
        sampleEvent({
          eventType: "tool_call_finished",
          safePayload: { toolName: "github.push_branch", decision: "failed", executorBackend: "native" }
        })
      );
      expect(log.level).toBe("error");
    });

    it("does not change lane classification", () => {
      const blocked = sampleEvent({ eventType: "tool_call_finished", safePayload: { toolName: "shell", decision: "blocked" } });
      const approval = sampleEvent({ eventType: "approval_requested", safePayload: { decision: "needs_approval" } });
      expect(classifyWarRoomExecutionLogLane(blocked)).toBe("execution");
      expect(classifyWarRoomExecutionLogLane(approval)).toBe("timeline");
    });

    it("never returns a level outside the locked level list", () => {
      const cases: Array<Record<string, unknown>> = [
        { decision: "executed" },
        { decision: "blocked" },
        { decision: "failed" },
        { decision: "needs_approval" },
        { decision: "host_execution_ticket" },
        { status: "blocked" },
        { status: "cancelled" },
        { debug: true },
        {}
      ];
      for (const eventType of warRoomEventTypes) {
        for (const safePayload of cases) {
          const level = classifyWarRoomExecutionLogLevel(sampleEvent({ eventType, safePayload }));
          expect(warRoomExecutionLogLevels).toContain(level);
        }
      }
    });
  });

  it("projects safe events into ordered execution logs", () => {
    const events = [
      sampleEvent({ idempotencyKey: "later", sequence: 4, safeTitle: "finished", safePayload: { status: "failed" }, eventType: "tool_call_finished" }),
      sampleEvent({ idempotencyKey: "earlier", sequence: 3, safeTitle: "started", safePayload: { toolName: "github.create_issue", input: "raw" } })
    ];

    const logs = buildWarRoomExecutionLogs(events);

    expect(logs.map((log) => log.sequence)).toEqual([3, 4]);
    expect(logs[0]).toMatchObject({
      eventId: events[1]!.id,
      lane: "execution",
      level: "info",
      message: "started",
      safePayload: { toolName: "github.create_issue" }
    });
    expect(logs[1]).toMatchObject({ lane: "execution", level: "error", message: "finished" });
    expect(JSON.stringify(logs)).not.toContain("raw");
  });

  it("omits payload references from the log projection", () => {
    const event = sampleEvent({ payloadRef: "payload_secret", safePayload: { toolName: "shell" } });
    const log = buildWarRoomExecutionLog(event);
    expect(log.safePayload).toEqual({ toolName: "shell" });
    expect(log).not.toHaveProperty("payloadRef");
  });

  it("redacts safe titles before they become execution-log messages", () => {
    const event = sampleEvent({
      safeTitle: "Failed with Bearer abcdefghijklmnopqrstuvwxyz1234567890"
    });
    const log = buildWarRoomExecutionLog(event);

    // G193: flipped from the all-or-nothing marker — the credential span is replaced, the rest
    // of the title survives so the log line still says what failed.
    expect(sanitizeWarRoomText("plain status")).toBe("plain status");
    // Defensive floor: a non-string envelope field still yields a marker, never a crash.
    expect(sanitizeWarRoomText(undefined as unknown as string)).toBe("[redacted]");
    expect(event.safeTitle).toBe("Failed with [REDACTED:bearer-token]");
    expect(log.message).toBe("Failed with [REDACTED:bearer-token]");
  });
});

describe("nextWarRoomSequence", () => {
  it("starts at 1 with no events", () => {
    expect(nextWarRoomSequence([])).toBe(1);
  });

  it("returns max + 1 regardless of insertion order", () => {
    const events = [sampleEvent({ sequence: 3 }), sampleEvent({ sequence: 7 }), sampleEvent({ sequence: 5 })];
    expect(nextWarRoomSequence(events)).toBe(8);
  });
});

describe("live item lifecycle", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-21T12:00:00.000Z"));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("marks an item in-window while expiresLiveAt is in the future", () => {
    const item = buildWorkflowLiveItem({
      workspaceId: WS,
      projectId: PROJECT,
      surface: "codex",
      kind: "tool_call",
      status: "running",
      title: "running"
    });
    expect(isLiveItemInWindow(item)).toBe(true);
    vi.setSystemTime(new Date(Date.parse(item.expiresLiveAt) + 1000));
    expect(isLiveItemInWindow(item)).toBe(false);
  });

  it("flags an item stale after 15 minutes without progress", () => {
    const item = buildWorkflowLiveItem({
      workspaceId: WS,
      projectId: PROJECT,
      surface: "codex",
      kind: "tool_call",
      status: "running",
      title: "running"
    });
    expect(isLiveItemStale(item)).toBe(false);
    vi.setSystemTime(new Date(Date.parse(item.lastProgressAt!) + WAR_ROOM_STALE_MS + 1000));
    expect(isLiveItemStale(item)).toBe(true);
  });

  it("never marks a terminal item stale", () => {
    const item = buildWorkflowLiveItem({
      workspaceId: WS,
      projectId: PROJECT,
      surface: "codex",
      kind: "tool_call",
      status: "succeeded",
      title: "done"
    });
    expect(isTerminalLiveStatus("succeeded")).toBe(true);
    vi.setSystemTime(new Date(Date.parse(item.lastProgressAt!) + WAR_ROOM_STALE_MS + 60_000));
    expect(isLiveItemStale(item)).toBe(false);
  });
});

describe("redactWarRoomEventForViewer", () => {
  const grants = (input: { receiptId: string; permission?: "read" | "use" | "raw-io"; expiresAt?: string }) => [
    createResourceShareGrant({
      workspaceId: WS,
      resourceKind: "receipt",
      resourceId: input.receiptId,
      granteeWorkspaceId: WS,
      permission: input.permission ?? "raw-io",
      grantedBy: AVENOX,
      now: "2026-05-21T12:00:00.000Z"
    })
  ];

  it("gives the owning seat the raw input and output", () => {
    const event = sampleEvent();
    const viewer: WarRoomViewer = { workspaceId: WS, projectId: PROJECT, ownerId: AVENOX };
    const view = redactWarRoomEventForViewer(event, viewer, { input: { title: "ship it" }, output: { ok: true } });
    expect(view.redacted).toBe(false);
    expect(view.input).toEqual({ title: "ship it" });
    expect(view.output).toEqual({ ok: true });
  });

  it("redacts a cross-seat viewer and strips the payload ref", () => {
    const event = sampleEvent({ payloadRef: "payload_1" });
    const viewer: WarRoomViewer = { workspaceId: WS, projectId: PROJECT, ownerId: READER };
    const view = redactWarRoomEventForViewer(event, viewer, { input: { title: "ship it" } });
    expect(view.redacted).toBe(true);
    expect(view.input).toBeUndefined();
    expect(view.output).toBeUndefined();
    expect(view).not.toHaveProperty("payloadRef");
    // The safe envelope still reaches the cross-seat viewer.
    expect(view.safeTitle).toBe(event.safeTitle);
  });

  it("expands raw for a cross-seat viewer holding an active raw-io grant on the receipt", () => {
    const event = sampleEvent({ receiptId: "rcpt_42" });
    const viewer: WarRoomViewer = { workspaceId: WS, projectId: PROJECT, ownerId: READER };
    const view = redactWarRoomEventForViewer(event, viewer, {
      input: { title: "ship it" },
      grants: grants({ receiptId: "rcpt_42" }),
      now: new Date("2026-05-21T12:30:00.000Z")
    });
    expect(view.redacted).toBe(false);
    expect(view.input).toEqual({ title: "ship it" });
  });

  it("does not expand raw from a same-receipt grant owned by another workspace", () => {
    const event = sampleEvent({ receiptId: "rcpt_42" });
    const viewer: WarRoomViewer = { workspaceId: WS, projectId: PROJECT, ownerId: READER };
    const crossWorkspaceGrant = createResourceShareGrant({
      workspaceId: "ws_other",
      resourceKind: "receipt",
      resourceId: "rcpt_42",
      granteeWorkspaceId: WS,
      permission: "raw-io",
      grantedBy: AVENOX,
      now: "2026-05-21T12:00:00.000Z"
    });

    const view = redactWarRoomEventForViewer(event, viewer, {
      input: { title: "ship it" },
      grants: [crossWorkspaceGrant],
      now: new Date("2026-05-21T12:30:00.000Z")
    });

    expect(view.redacted).toBe(true);
    expect(view.input).toBeUndefined();
  });

  it("does not expand raw for a read-only grant (insufficient permission)", () => {
    const event = sampleEvent({ receiptId: "rcpt_42" });
    const viewer: WarRoomViewer = { workspaceId: WS, projectId: PROJECT, ownerId: READER };
    expect(
      viewerCanSeeRawWarRoomEvent(event, viewer, {
        grants: grants({ receiptId: "rcpt_42", permission: "read" }),
        now: new Date("2026-05-21T12:30:00.000Z")
      })
    ).toBe(false);
  });

  it("does not expand raw for an expired grant", () => {
    const event = sampleEvent({ receiptId: "rcpt_42" });
    const viewer: WarRoomViewer = { workspaceId: WS, projectId: PROJECT, ownerId: READER };
    expect(
      viewerCanSeeRawWarRoomEvent(event, viewer, {
        grants: grants({ receiptId: "rcpt_42" }),
        // raw-io TTL is 24h; 48h later the grant is expired.
        now: new Date("2026-05-23T12:30:00.000Z")
      })
    ).toBe(false);
  });
});

describe("emitWarRoomEventOnStore (acceptance scenarios)", () => {
  it("A1: a tool call emits tool_call_started whose broadcast payload carries NO raw input", () => {
    const store = freshStore();
    const { event, liveItem } = store.emitWarRoomEvent({
      workspaceId: WS,
      projectId: PROJECT,
      eventType: "tool_call_started",
      surface: "codex",
      actorId: CODEX,
      title: "Codex ran github.create_issue",
      // A caller may carelessly include the raw input in the payload; it must be stripped.
      safePayload: { toolName: "github.create_issue", risk: "external", toolInput: { title: "secret" } },
      receiptId: "rcpt_a1",
      liveItem: { kind: "tool_call", status: "running" }
    });

    expect(event.eventType).toBe("tool_call_started");
    expect(event.safePayload).toEqual({ toolName: "github.create_issue", risk: "external" });
    expect(event.safePayload).not.toHaveProperty("toolInput");
    expect(event.seatOwnerId).toBe(AVENOX);
    expect(liveItem?.status).toBe("running");
    // The live item title and event title are projected; raw stays out of both.
    expect(JSON.stringify(store.snapshot().warRoomEvents)).not.toContain("secret");
  });

  it("P3.R5: emits a subagent live item keyed by fanOutGroupId (no real sub-agent spawned)", () => {
    const store = freshStore();
    const { event, liveItem } = store.emitWarRoomEvent({
      workspaceId: WS,
      projectId: PROJECT,
      eventType: "workflow_state_changed",
      surface: "codex",
      actorId: CODEX,
      title: "Sub-agent started (fog_1)",
      safePayload: { fanOutGroupId: "fog_1", eventName: "SubagentStart" },
      liveItem: { kind: "subagent", status: "running", title: "Sub-agent started (fog_1)", safeSummary: { fanOutGroupId: "fog_1" }, fanOutGroupId: "fog_1" }
    });

    expect(event.eventType).toBe("workflow_state_changed");
    expect(liveItem?.kind).toBe("subagent");
    expect(liveItem?.status).toBe("running");
    expect(liveItem?.fanOutGroupId).toBe("fog_1");
    // The hook-event → war-room mapping persists both records.
    expect(store.snapshot().warRoomEvents.some((item) => item.id === event.id)).toBe(true);
    expect(store.snapshot().workflowLiveItems.some((item) => item.id === liveItem?.id && item.fanOutGroupId === "fog_1")).toBe(true);
  });

  it("redacts secret-looking event titles, live-item titles, and scalar safe payload values", () => {
    const store = freshStore();
    const { event, liveItem } = store.emitWarRoomEvent({
      workspaceId: WS,
      projectId: PROJECT,
      eventType: "tool_call_finished",
      surface: "codex",
      actorId: CODEX,
      title: "Failed with sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx",
      safePayload: {
        summary: "Bearer abcdefghijklmnopqrstuvwxyz1234567890",
        details: JSON.stringify({ output: "x".repeat(160) })
      },
      liveItem: { kind: "tool_call", status: "failed" }
    });

    // G193: flipped to the surgical shape. The credential span is gone (asserted below against
    // the persisted snapshot); the prose around it is not collateral damage.
    expect(event.safeTitle).toBe("Failed with [REDACTED:openai-key]");
    expect(liveItem?.title).toBe("Failed with [REDACTED:openai-key]");
    expect(event.safePayload).toEqual({
      summary: "[REDACTED:bearer-token]",
      details: "[redacted:structured-payload]"
    });
    expect(JSON.stringify(store.snapshot().warRoomEvents)).not.toContain("FAKE_TEST_TOKEN");
    expect(JSON.stringify(store.snapshot().warRoomEvents)).not.toContain("abcdefghijklmnopqrstuvwxyz1234567890");
    expect(JSON.stringify(store.snapshot().workflowLiveItems)).not.toContain("FAKE_TEST_TOKEN");
  });

  it("A2: cross-seat viewer is redacted while same-seat viewer (other surface) sees inputs", () => {
    const store = freshStore();
    const { event } = store.emitWarRoomEvent({
      workspaceId: WS,
      projectId: PROJECT,
      eventType: "tool_call_started",
      surface: "codex",
      actorId: CODEX,
      title: "Codex ran github.create_issue",
      receiptId: "rcpt_a2",
      payloadRef: "payload_a2"
    });

    // Same human, different surface (Claude Code) → same seat → sees inputs.
    const sameSeat = redactWarRoomEventForViewer(
      event,
      { workspaceId: WS, projectId: PROJECT, ownerId: AVENOX },
      { input: { title: "ship" } }
    );
    expect(sameSeat.redacted).toBe(false);
    expect(sameSeat.input).toEqual({ title: "ship" });

    // Different human → cross seat → redacted.
    const crossSeat = redactWarRoomEventForViewer(
      event,
      { workspaceId: WS, projectId: PROJECT, ownerId: READER },
      { input: { title: "ship" } }
    );
    expect(crossSeat.redacted).toBe(true);
    expect(crossSeat.input).toBeUndefined();
  });

  it("A3: snapshot returns active live items plus bounded recent events", () => {
    const store = freshStore();
    store.emitWarRoomEvent({
      workspaceId: WS,
      projectId: PROJECT,
      eventType: "tool_call_started",
      surface: "codex",
      actorId: CODEX,
      title: "started",
      liveItem: { kind: "tool_call", status: "running" }
    });
    const { liveItem } = store.emitWarRoomEvent({
      workspaceId: WS,
      projectId: PROJECT,
      eventType: "tool_call_finished",
      surface: "codex",
      actorId: CODEX,
      title: "finished",
      liveItem: { kind: "tool_call", status: "succeeded" }
    });

    const snapshot = buildWarRoomSnapshot(store.snapshot(), { workspaceId: WS, projectId: PROJECT });
    expect(snapshot.events.length).toBeGreaterThanOrEqual(2);
    expect(snapshot.executionLogs.length).toBe(snapshot.events.length);
    expect(snapshot.executionLogs.map((log) => log.eventId)).toEqual(snapshot.events.map((event) => event.id));
    expect(snapshot.liveItems.length).toBeGreaterThanOrEqual(1);
    expect(snapshot.latestSequence).toBe(snapshot.events[snapshot.events.length - 1]!.sequence);
    // events come back in ascending sequence order
    const sequences = snapshot.events.map((event) => event.sequence);
    expect([...sequences]).toEqual([...sequences].sort((a, b) => a - b));
    expect(liveItem?.id).toBeDefined();
  });

  it("emits monotonically increasing sequences across calls", () => {
    const store = freshStore();
    const first = store.emitWarRoomEvent({ workspaceId: WS, projectId: PROJECT, eventType: "workflow_state_changed", surface: "codex", actorId: CODEX, title: "a" });
    const second = store.emitWarRoomEvent({ workspaceId: WS, projectId: PROJECT, eventType: "workflow_state_changed", surface: "codex", actorId: CODEX, title: "b" });
    expect(second.event.sequence).toBe(first.event.sequence + 1);
  });

  it("is idempotent when an idempotency key is reused", () => {
    const store = freshStore();
    const first = store.emitWarRoomEvent({ workspaceId: WS, projectId: PROJECT, eventType: "receipt_committed", surface: "codex", actorId: CODEX, title: "commit", idempotencyKey: "evt_dupe" });
    const before = store.snapshot().warRoomEvents.length;
    const second = store.emitWarRoomEvent({ workspaceId: WS, projectId: PROJECT, eventType: "receipt_committed", surface: "codex", actorId: CODEX, title: "commit", idempotencyKey: "evt_dupe" });
    expect(second.event.id).toBe(first.event.id);
    expect(store.snapshot().warRoomEvents.length).toBe(before);
  });

  it("does not restore a missing live projection on a duplicate audit-only forced replay", () => {
    const store = freshStore();
    const input = {
      workspaceId: WS,
      projectId: PROJECT,
      eventType: "workflow_state_changed" as const,
      surface: "codex" as const,
      title: "audit-only replay",
      idempotencyKey: "evt_audit_only_replay"
    };
    const first = store.emitWarRoomEvent({
      ...input,
      liveItem: { kind: "subagent", status: "running" }
    });
    // The event can survive a refused live-item write; model that readable snapshot.
    store.snapshot().workflowLiveItems = [];

    const ordinary = store.emitWarRoomEvent({
      ...input,
      liveItem: { kind: "subagent", status: "running" }
    });
    expect(ordinary.liveItem).toBeUndefined();
    const replay = emitWarRoomEventOnStore(store, input, { forcePersist: true });
    expect(replay.event.id).toBe(first.event.id);
    expect(replay.liveItem).toBeUndefined();
    expect(store.snapshot().workflowLiveItems).toHaveLength(0);
    expect(store.snapshot().warRoomEvents).toHaveLength(1);
  });

  it("updates an existing live item in place rather than appending a duplicate", () => {
    const store = freshStore();
    const started = store.emitWarRoomEvent({
      workspaceId: WS,
      projectId: PROJECT,
      eventType: "tool_call_started",
      surface: "codex",
      actorId: CODEX,
      title: "started",
      liveItem: { kind: "tool_call", status: "running" }
    });
    const liveItemId = started.liveItem!.id;
    store.emitWarRoomEvent({
      workspaceId: WS,
      projectId: PROJECT,
      eventType: "tool_call_finished",
      surface: "codex",
      actorId: CODEX,
      title: "finished",
      liveItem: { id: liveItemId, kind: "tool_call", status: "succeeded" }
    });
    const items = store.snapshot().workflowLiveItems.filter((item) => item.id === liveItemId);
    expect(items).toHaveLength(1);
    expect(items[0]!.status).toBe("succeeded");
    expect(items[0]!.startedAt).toBe(started.liveItem!.startedAt);
  });

  it("rejects live item updates outside the exact project scope", () => {
    const store = freshStore();
    const started = store.emitWarRoomEvent({
      workspaceId: WS,
      projectId: "proj_other",
      eventType: "tool_call_started",
      surface: "codex",
      actorId: CODEX,
      title: "started elsewhere",
      liveItem: { kind: "tool_call", status: "running" }
    });

    expect(() =>
      store.emitWarRoomEvent({
        workspaceId: WS,
        projectId: PROJECT,
        eventType: "tool_call_finished",
        surface: "codex",
        actorId: CODEX,
        title: "cross-project finish",
        liveItem: { id: started.liveItem!.id, kind: "tool_call", status: "succeeded" }
      })
    ).toThrow(/not found in project scope/);

    const original = store.snapshot().workflowLiveItems.find((item) => item.id === started.liveItem!.id);
    expect(original).toMatchObject({ projectId: "proj_other", status: "running" });
  });

  it("rejects known encrypted payload refs outside the event project scope", () => {
    const store = freshStore();
    store.snapshot().encryptedPayloads.push({
      id: "00000000-0000-4000-8000-000000000999",
      workspaceId: WS,
      projectId: "proj_other",
      scope: "project",
      resourceType: "war-room-event",
      sensitivity: "sensitive",
      keyId: "key_demo",
      algorithm: "aes-256-gcm",
      nonce: "nonce",
      ciphertext: "ciphertext",
      authTag: "tag",
      aad: {},
      contentHash: "hash",
      createdAt: "2026-05-21T12:00:00.000Z"
    });

    expect(() =>
      store.emitWarRoomEvent({
        workspaceId: WS,
        projectId: PROJECT,
        eventType: "tool_call_started",
        surface: "codex",
        actorId: CODEX,
        title: "cross-project payload",
        payloadRef: "00000000-0000-4000-8000-000000000999",
        liveItem: { kind: "tool_call", status: "running" }
      })
    ).toThrow(/Encrypted payload .* was not found in project scope/);
    expect(store.snapshot().warRoomEvents.some((event) => event.safeTitle === "cross-project payload")).toBe(false);
  });
});

describe("buildWarRoomSnapshot bounds", () => {
  it("filters by sinceSequence so reconnect only fetches the gap", () => {
    const store = freshStore();
    for (let i = 0; i < 5; i += 1) {
      store.emitWarRoomEvent({ workspaceId: WS, projectId: PROJECT, eventType: "workflow_state_changed", surface: "codex", actorId: CODEX, title: `e${i}` });
    }
    const snapshot = buildWarRoomSnapshot(store.snapshot(), { workspaceId: WS, projectId: PROJECT, sinceSequence: 3 });
    expect(snapshot.events.every((event) => event.sequence > 3)).toBe(true);
    expect(snapshot.events).toHaveLength(2);
  });

  it("caps events at maxEvents keeping the most recent and flags truncation", () => {
    const store = freshStore();
    for (let i = 0; i < 6; i += 1) {
      store.emitWarRoomEvent({ workspaceId: WS, projectId: PROJECT, eventType: "workflow_state_changed", surface: "codex", actorId: CODEX, title: `e${i}` });
    }
    const snapshot = buildWarRoomSnapshot(store.snapshot(), { workspaceId: WS, projectId: PROJECT, maxEvents: 3 });
    expect(snapshot.truncated).toBe(true);
    expect(snapshot.events).toHaveLength(3);
    expect(snapshot.executionLogs).toHaveLength(3);
    // The most recent three are retained (sequences 4,5,6).
    expect(snapshot.events.map((event) => event.sequence)).toEqual([4, 5, 6]);
    expect(snapshot.executionLogs.map((log) => log.sequence)).toEqual([4, 5, 6]);
    expect(snapshot.latestSequence).toBe(6);
  });

  it("excludes events older than the 60-minute window", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-21T12:00:00.000Z"));
    const store = freshStore();
    store.emitWarRoomEvent({ workspaceId: WS, projectId: PROJECT, eventType: "workflow_state_changed", surface: "codex", actorId: CODEX, title: "old" });
    // Two hours later, the old event has dropped out of the live window.
    vi.setSystemTime(new Date("2026-05-21T14:00:00.000Z"));
    store.emitWarRoomEvent({ workspaceId: WS, projectId: PROJECT, eventType: "workflow_state_changed", surface: "codex", actorId: CODEX, title: "fresh" });
    const snapshot = buildWarRoomSnapshot(store.snapshot(), { workspaceId: WS, projectId: PROJECT });
    expect(snapshot.events).toHaveLength(1);
    expect(snapshot.events[0]!.safeTitle).toBe("fresh");
    // latestSequence still reflects the true head so resume math stays correct.
    expect(snapshot.latestSequence).toBe(2);
    vi.useRealTimers();
  });

  it("scopes strictly to one project", () => {
    const store = freshStore();
    store.emitWarRoomEvent({ workspaceId: WS, projectId: PROJECT, eventType: "workflow_state_changed", surface: "codex", actorId: CODEX, title: "in-scope" });
    store.emitWarRoomEvent({ workspaceId: WS, projectId: "proj_other", eventType: "workflow_state_changed", surface: "codex", actorId: CODEX, title: "out-of-scope" });
    const snapshot = buildWarRoomSnapshot(store.snapshot(), { workspaceId: WS, projectId: PROJECT });
    expect(snapshot.events.every((event) => event.projectId === PROJECT)).toBe(true);
    expect(snapshot.events.map((event) => event.safeTitle)).not.toContain("out-of-scope");
  });
});

describe("redactWarRoomSnapshotForViewer", () => {
  it("redacts every event in the snapshot for a cross-seat viewer", () => {
    const store = freshStore();
    store.emitWarRoomEvent({ workspaceId: WS, projectId: PROJECT, eventType: "tool_call_started", surface: "codex", actorId: CODEX, title: "a", receiptId: "rcpt_s", payloadRef: "payload_s" });
    const snapshot = buildWarRoomSnapshot(store.snapshot(), { workspaceId: WS, projectId: PROJECT });
    const viewed = redactWarRoomSnapshotForViewer(snapshot, { workspaceId: WS, projectId: PROJECT, ownerId: READER });
    expect(viewed.events.every((event) => event.redacted)).toBe(true);
    expect(viewed.events.every((event) => !("payloadRef" in event))).toBe(true);
    expect(viewed.executionLogs.every((log) => !("payloadRef" in log))).toBe(true);
  });

  it("strips payloadRef from cross-seat live items but keeps it for the owning seat", () => {
    const store = freshStore();
    store.emitWarRoomEvent({
      workspaceId: WS,
      projectId: PROJECT,
      eventType: "tool_call_started",
      surface: "codex",
      actorId: CODEX,
      title: "a",
      payloadRef: "payload_live",
      liveItem: { kind: "tool_call", status: "running" }
    });
    const snapshot = buildWarRoomSnapshot(store.snapshot(), { workspaceId: WS, projectId: PROJECT });
    expect(snapshot.liveItems[0]!.payloadRef).toBe("payload_live");

    const owner = redactWarRoomSnapshotForViewer(snapshot, { workspaceId: WS, projectId: PROJECT, ownerId: AVENOX });
    expect(owner.liveItems[0]!.payloadRef).toBe("payload_live");

    const crossSeat = redactWarRoomSnapshotForViewer(snapshot, { workspaceId: WS, projectId: PROJECT, ownerId: READER });
    expect(crossSeat.liveItems.every((item) => !("payloadRef" in item))).toBe(true);
  });
});

describe("nextWarRoomConnectionState", () => {
  it("returns delayed when realtime is unhealthy", () => {
    expect(nextWarRoomConnectionState({ realtimeHealthy: false, caughtUp: true })).toBe("delayed");
  });

  it("returns catching-up while replaying the gap", () => {
    expect(nextWarRoomConnectionState({ realtimeHealthy: true, caughtUp: false })).toBe("catching-up");
  });

  it("returns live once caught up", () => {
    expect(nextWarRoomConnectionState({ realtimeHealthy: true, caughtUp: true })).toBe("live");
  });
});

describe("batch6 war-room clock boundaries", () => {
  const now = "2026-03-01T12:00:00.000Z";
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date(now)); });
  afterEach(() => vi.useRealTimers());

  it.each(["bad-clock", "2026-02-30T12:00:00Z", "2026-03-01T12:00:00"])("refuses explicit event/live-item clock %s before store mutation", (clock) => {
    const store = freshStore();
    const before = structuredClone(store.snapshot());
    expect(() => store.emitWarRoomEvent({ workspaceId: WS, projectId: PROJECT, actorId: CODEX, surface: "codex",
      eventType: "workflow_state_changed", title: "Invalid explicit clock", now: clock,
      liveItem: { kind: "session", status: "running" } })).toThrow(/clock|ISO|timestamp|instant/i);
    expect(store.snapshot()).toEqual(before);
  });

  it("refuses invalid explicit Date clocks instead of producing a false liveness answer", () => {
    const store = freshStore();
    const item = store.appendWorkflowLiveItem(buildWorkflowLiveItem({ workspaceId: WS, projectId: PROJECT,
      surface: "codex", kind: "session", status: "running", title: "Clock control", now }));
    const before = structuredClone(store.snapshot());
    const clock = new Date(NaN);
    expect(() => isLiveItemInWindow(item, clock)).toThrow(/clock|valid.*date|instant/i);
    expect(() => isLiveItemStale(item, clock)).toThrow(/clock|valid.*date|instant/i);
    expect(() => buildWarRoomSnapshot(store.snapshot(), { workspaceId: WS, projectId: PROJECT, now: clock }))
      .toThrow(/clock|valid.*date|instant/i);
    expect(store.snapshot()).toEqual(before);
  });

  it.each(["bad-progress", "2026-02-30T12:00:00Z", "2026-02-28T12:00:00"])("does not certify staleness from unknown stored progress %s", (lastProgressAt) => {
    const store = freshStore();
    const base = buildWorkflowLiveItem({ workspaceId: WS, projectId: PROJECT, surface: "codex", kind: "session",
      status: "running", title: "Unknown progress", now: "2026-02-28T12:00:00Z" });
    // The real persistence seam admits historical timestamps without reinterpreting them.
    const item = store.appendWorkflowLiveItem({ ...base, lastProgressAt });
    expect(store.snapshot().workflowLiveItems.find((row) => row.id === item.id)?.lastProgressAt).toBe(lastProgressAt);
    // false means stale is not proven. Do not fall back to base.updatedAt or the wall clock.
    expect(isLiveItemStale(item, new Date("2026-03-04T12:00:00Z"))).toBe(false);
    expect(item.lastProgressAt).toBe(lastProgressAt);
  });

  it.each(["bad-expiry", "2026-02-30T12:00:00Z", "2026-03-02T12:00:00"])("does not certify a live window from unknown stored expiry %s", (expiresLiveAt) => {
    const store = freshStore();
    const item = store.appendWorkflowLiveItem({ ...buildWorkflowLiveItem({ workspaceId: WS, projectId: PROJECT,
      surface: "codex", kind: "session", status: "running", title: "Unknown expiry", now }), expiresLiveAt });
    expect(store.snapshot().workflowLiveItems.find((row) => row.id === item.id)?.expiresLiveAt).toBe(expiresLiveAt);
    expect(isLiveItemInWindow(item, new Date(now))).toBe(false);
    expect(buildWarRoomSnapshot(store.snapshot(), { workspaceId: WS, projectId: PROJECT, now: new Date(now) })
      .liveItems.some((row) => row.id === item.id)).toBe(false);
  });

  it("preserves expiry nanoseconds and the strict valid stale threshold", () => {
    const store = freshStore();
    const base = buildWorkflowLiveItem({ workspaceId: WS, projectId: PROJECT, surface: "codex", kind: "session",
      status: "running", title: "Precision expiry", now });
    const item = store.appendWorkflowLiveItem({ ...base, expiresLiveAt: "2026-03-01T12:00:00.000000500Z" });
    expect(isLiveItemInWindow(item, new Date(now))).toBe(true);
    expect(isLiveItemInWindow(item, new Date("2026-03-01T12:00:00.001Z"))).toBe(false);
    expect(isLiveItemStale(base, new Date("2026-03-01T12:15:00Z"))).toBe(false);
    expect(isLiveItemStale(base, new Date("2026-03-01T12:15:00.001Z"))).toBe(true);
    expect(isLiveItemStale({ ...base, status: "succeeded" }, new Date("2026-03-02T12:00:00Z"))).toBe(false);
    expect(isLiveItemInWindow({ ...base, archivedAt: now }, new Date(now))).toBe(false);
  });

  it("orders admitted live items by exact updated instants with unknown evidence below known", () => {
    for (const reverse of [false, true]) {
      const store = freshStore();
      store.snapshot().workflowLiveItems = [];
      const base = buildWorkflowLiveItem({ workspaceId: WS, projectId: PROJECT, surface: "codex", kind: "session",
        status: "running", title: "Stored live item", now });
      const rows = [
        { ...base, id: "live_older", updatedAt: "2026-03-01T12:00:00.000400Z" },
        { ...base, id: "live_newer", updatedAt: "2026-03-01T14:00:00.000500+02:00" },
        { ...base, id: "live_unknown", updatedAt: "not-an-instant" }
      ];
      for (const row of reverse ? [...rows].reverse() : rows) store.appendWorkflowLiveItem(row);
      expect(store.snapshot().workflowLiveItems.map((row) => row.updatedAt)).toEqual((reverse ? [...rows].reverse() : rows).map((row) => row.updatedAt));
      const before = structuredClone(store.snapshot());
      expect(buildWarRoomSnapshot(store.snapshot(), { workspaceId: WS, projectId: PROJECT, now: new Date(now) })
        .liveItems.map((row) => row.id)).toEqual(["live_newer", "live_older", "live_unknown"]);
      expect(store.snapshot()).toEqual(before);
    }
  });

  it("withholds invalid stored event-time evidence while preserving the durable sequence head", () => {
    const store = freshStore();
    store.snapshot().warRoomEvents = [];
    const events = [
      buildWarRoomEvent({ sequence: 1, workspaceId: WS, projectId: PROJECT, actorId: CODEX, surface: "codex",
        eventType: "workflow_state_changed", safeTitle: "Valid recent", now }),
      buildWarRoomEvent({ sequence: 2, workspaceId: WS, projectId: PROJECT, actorId: CODEX, surface: "codex",
        eventType: "workflow_state_changed", safeTitle: "Expired", now: "2026-03-01T10:00:00Z" }),
      { ...buildWarRoomEvent({ sequence: 3, workspaceId: WS, projectId: PROJECT, actorId: CODEX, surface: "codex",
        eventType: "workflow_state_changed", safeTitle: "Unknown legacy", now }), occurredAt: "2026-02-30T12:00:00Z" }
    ];
    for (const event of events) store.appendWarRoomEvent(event);
    expect(store.snapshot().warRoomEvents.at(-1)?.occurredAt).toBe("2026-02-30T12:00:00Z");
    const before = structuredClone(store.snapshot());
    const snapshot = buildWarRoomSnapshot(store.snapshot(), { workspaceId: WS, projectId: PROJECT, now: new Date(now) });
    expect(snapshot.events.map((event) => event.sequence)).toEqual([1]);
    expect(snapshot.latestSequence).toBe(3);
    expect(buildWarRoomSnapshot(store.snapshot(), { workspaceId: WS, projectId: PROJECT,
      now: new Date(now), sinceSequence: 1 }).events).toEqual([]);
    expect(store.snapshot()).toEqual(before);
  });
});
