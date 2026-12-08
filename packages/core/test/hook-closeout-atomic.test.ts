import type { SupabaseClient } from "@supabase/supabase-js";
import { describe, expect, it, vi } from "vitest";
import { createDemoDataset } from "../src/fixtures.js";
import type { HostHookCloseoutAtomicInput } from "../src/host-integration.js";
import { createReceipt } from "../src/receipt.js";
import { SupabaseHubStore } from "../src/supabase-store.js";
import type { SupabaseStoreContext } from "../src/supabase/context.js";
import {
  HOOK_CLOSEOUT_ATOMIC_RPC,
  HOOK_CLOSEOUT_ATOMIC_VERSION,
  persistHookCloseoutAtomic
} from "../src/supabase/repositories/hook-closeout.js";
import type { DbRecord } from "../src/supabase/row-mappers.js";

const WORKSPACE_ID = "00000000-0000-4000-8000-00000000a171";
const PROJECT_ID = "00000000-0000-4000-8000-00000000a172";
const OWNER_ID = "00000000-0000-4000-8000-00000000a173";
const ACTOR_ID = "00000000-0000-4000-8000-00000000a174";
const SESSION_ID = "00000000-0000-4000-8000-00000000a175";
const SKILL_ID = "00000000-0000-4000-8000-00000000a176";
const EVENT_ID = "00000000-0000-4000-8000-00000000a177";
const CHECKPOINT = "hook-closeout:test-session-stop";
const NOW = "2026-08-23T21:01:00.000Z";

type AtomicMode = "atomic" | "missing" | "commit-then-throw" | "malformed";

interface AtomicState {
  checkpoints: Map<string, DbRecord>;
  receipts: Set<string>;
  skillUsage: Set<string>;
  skillOutcomes: Set<string>;
  skillAttributions: Set<string>;
  skillForgeClusters: Set<string>;
  forgeActionEvents: Set<string>;
  hookEvents: Set<string>;
  rpcCalls: number;
  fallbackCalls: number;
  rpcParams: Record<string, unknown>[];
}

function makeInput(receiptId = "00000000-0000-4000-8000-00000000a178"): HostHookCloseoutAtomicInput {
  const receipt = createReceipt({
    id: receiptId,
    workspaceId: WORKSPACE_ID,
    projectId: PROJECT_ID,
    actorId: ACTOR_ID,
    sessionId: SESSION_ID,
    toolName: "hub_hook_Stop",
    riskLevel: "write",
    status: "executed",
    input: { eventName: "Stop" },
    idempotencyKey: CHECKPOINT,
    completedAt: NOW
  });
  return {
    checkpointIdempotency: CHECKPOINT,
    receipt,
    skillUsage: [{
      id: "00000000-0000-4000-8000-00000000a179",
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      scope: "project",
      skillId: SKILL_ID,
      name: "serai-skill-forge",
      origin: "hub-provided",
      lifecycleState: "active",
      agentCreated: false,
      pinned: true,
      viewCount: 1,
      useCount: 1,
      patchCount: 0,
      outcomes: { helped: 1, neutral: 0, misled: 0, stale: 0 },
      createdAt: NOW,
      updatedAt: NOW
    }],
    skillOutcomeEvents: [{
      id: "00000000-0000-4000-8000-00000000a17a",
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      scope: "project",
      skillId: SKILL_ID,
      outcome: "helped",
      recordedAt: NOW,
      sessionId: SESSION_ID,
      receiptId,
      inferred: false,
      createdAt: NOW
    }],
    skillAttributionEvents: [{
      id: "00000000-0000-4000-8000-00000000a17b",
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      scope: "project",
      skillId: SKILL_ID,
      eventKind: "application",
      evidenceClass: "self_report",
      sourceKind: "self_report",
      polarity: "positive",
      confidence: 1,
      receiptIds: [receiptId],
      sessionId: SESSION_ID,
      sourceHash: "a".repeat(64),
      occurredAt: NOW,
      createdAt: NOW
    }],
    skillForgeClusters: [{
      id: "00000000-0000-4000-8000-00000000a17c",
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      scope: "project",
      workflowFingerprint: "stop-closeout-test",
      observationIds: [],
      observationCount: 0,
      sessionCount: 1,
      actorIds: [ACTOR_ID],
      signalKinds: ["loaded-skill-used"],
      recommendedAction: "record-no-skill",
      confidence: 0.8,
      createdAt: NOW,
      updatedAt: NOW
    }],
    forgeActionEvents: [{
      id: "forge_action_atomic_closeout",
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      scope: "project",
      decisionKey: "c".repeat(64),
      actionKind: "no-skill",
      sourceSkillIds: [],
      actorId: ACTOR_ID,
      sessionId: SESSION_ID,
      receiptId,
      reason: "No reusable skill was produced.",
      createdAt: NOW
    }],
    hookEvent: {
      id: EVENT_ID,
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      scope: "project",
      actorId: ACTOR_ID,
      surface: "codex",
      sessionId: SESSION_ID,
      eventName: "Stop",
      decision: "allow",
      reason: "closeout persisted",
      receiptId,
      createdAt: NOW,
      metadata: { closeoutEnforcement: "satisfied" }
    }
  };
}

function newState(): AtomicState {
  return {
    checkpoints: new Map(),
    receipts: new Set(),
    skillUsage: new Set(),
    skillOutcomes: new Set(),
    skillAttributions: new Set(),
    skillForgeClusters: new Set(),
    forgeActionEvents: new Set(),
    hookEvents: new Set(),
    rpcCalls: 0,
    fallbackCalls: 0,
    rpcParams: []
  };
}

function atomicReceiptRow(receipt: DbRecord): DbRecord {
  return {
    ...receipt,
    previous_receipt_hash: null,
    receipt_hash: "b".repeat(64),
    sequence: 1
  };
}

class FakeAtomicCloseoutClient {
  private threwCommittedResponse = false;

  constructor(private readonly state: AtomicState, private readonly mode: AtomicMode) {}

  async rpc(name: string, params: Record<string, unknown>): Promise<{ data: unknown; error: { code: string; message: string } | null }> {
    expect(name).toBe(HOOK_CLOSEOUT_ATOMIC_RPC);
    this.state.rpcCalls += 1;
    this.state.rpcParams.push(params);
    if (this.mode === "missing") {
      return { data: null, error: { code: "42883", message: `function public.${HOOK_CLOSEOUT_ATOMIC_RPC} does not exist` } };
    }
    if (this.mode === "malformed") return { data: { checkpointIdempotency: CHECKPOINT }, error: null };

    const key = String(params.p_checkpoint_idempotency);
    const existing = this.state.checkpoints.get(key);
    if (existing) return { data: { ...existing, replayed: true }, error: null };

    const receipt = atomicReceiptRow(params.p_receipt as DbRecord);
    const hook = params.p_hook_event as DbRecord;
    const usage = params.p_skill_usage as DbRecord[];
    const outcomes = params.p_skill_outcome_events as DbRecord[];
    const attributions = params.p_skill_attribution_events as DbRecord[];
    const clusters = params.p_skill_forge_clusters as DbRecord[];
    const forgeActions = params.p_forge_action_events as DbRecord[];
    this.state.receipts.add(String(receipt.idempotency_key));
    usage.forEach((row) => this.state.skillUsage.add(`${String(row.workspace_id)}:${String(row.skill_id)}`));
    outcomes.forEach((row) => this.state.skillOutcomes.add(String(row.id)));
    attributions.forEach((row) => this.state.skillAttributions.add(String(row.source_hash)));
    clusters.forEach((row) => this.state.skillForgeClusters.add(String(row.id)));
    forgeActions.forEach((row) => this.state.forgeActionEvents.add(String(row.decision_key)));
    this.state.hookEvents.add(String(hook.id));
    const result: DbRecord = {
      version: HOOK_CLOSEOUT_ATOMIC_VERSION,
      checkpointIdempotency: key,
      replayed: false,
      receipt,
      hookEventId: hook.id,
      counts: {
        skillUsage: usage.length,
        skillOutcomeEvents: outcomes.length,
        skillAttributionEvents: attributions.length,
        skillForgeClusters: clusters.length,
        forgeActionEvents: forgeActions.length
      }
    };
    this.state.checkpoints.set(key, result);
    if (this.mode === "commit-then-throw" && !this.threwCommittedResponse) {
      this.threwCommittedResponse = true;
      throw new Error("connection lost after commit");
    }
    return { data: result, error: null };
  }
}

function makeContext(client: FakeAtomicCloseoutClient, input: HostHookCloseoutAtomicInput): SupabaseStoreContext {
  const dataset = createDemoDataset();
  dataset.receipts = [input.receipt];
  return {
    dataset,
    client,
    idAliases: new Map(),
    materializedSessions: new Set(),
    persistedReceiptIds: new Set(),
    receiptWriteSequences: new Map(),
    resolveAlias: (value: string) => value,
    resolveScope: async (workspaceId: string, projectId?: string) => ({ workspaceId, projectId, ownerId: OWNER_ID }),
    resolveActorRefs: async (record: { workspaceId: string; projectId?: string; actorId: string }) => ({
      workspaceId: record.workspaceId,
      projectId: record.projectId,
      ownerId: OWNER_ID,
      actorId: record.actorId
    }),
    resolveSessionId: async (_scope: unknown, _actorId: string, sessionId?: string) => sessionId,
    recordStoreWrite: () => {}
  } as unknown as SupabaseStoreContext;
}

function fallback(state: AtomicState, input: HostHookCloseoutAtomicInput): () => Promise<void> {
  return async () => {
    state.fallbackCalls += 1;
    state.receipts.add(input.checkpointIdempotency);
    input.skillUsage.forEach((row) => state.skillUsage.add(`${row.workspaceId}:${row.skillId}`));
    input.skillOutcomeEvents.forEach((row) => state.skillOutcomes.add(row.id));
    input.skillAttributionEvents.forEach((row) => state.skillAttributions.add(row.sourceHash));
    input.skillForgeClusters.forEach((row) => state.skillForgeClusters.add(row.id));
    input.forgeActionEvents.forEach((row) => state.forgeActionEvents.add(row.decisionKey));
    state.hookEvents.add(input.hookEvent.id);
  };
}

describe("atomic Stop closeout persistence", () => {
  it("double-invokes one checkpoint without appending any closeout row twice", async () => {
    const state = newState();
    const client = new FakeAtomicCloseoutClient(state, "atomic");
    const first = makeInput();
    const second = makeInput("00000000-0000-4000-8000-00000000a17d");

    const firstResult = await persistHookCloseoutAtomic(makeContext(client, first), first, fallback(state, first));
    const secondResult = await persistHookCloseoutAtomic(makeContext(client, second), second, fallback(state, second));

    expect(firstResult).toEqual({ mode: "atomic", replayed: false });
    expect(secondResult).toEqual({ mode: "atomic", replayed: true });
    expect(state.rpcCalls).toBe(2);
    expect(state.fallbackCalls).toBe(0);
    expect(state.receipts.size).toBe(1);
    expect(state.skillUsage.size).toBe(1);
    expect(state.skillOutcomes.size).toBe(1);
    expect(state.skillAttributions.size).toBe(1);
    expect(state.skillForgeClusters.size).toBe(1);
    expect(state.forgeActionEvents.size).toBe(1);
    expect(state.hookEvents.size).toBe(1);
    expect(second.receipt.id).toBe(first.receipt.id);
  });

  it("uses the captured separate appends when the RPC is absent or malformed", async () => {
    for (const mode of ["missing", "malformed"] as const) {
      const state = newState();
      const input = makeInput();
      const result = await persistHookCloseoutAtomic(
        makeContext(new FakeAtomicCloseoutClient(state, mode), input),
        input,
        fallback(state, input)
      );
      expect(result).toEqual({ mode: "fallback", replayed: false });
      expect(state.fallbackCalls).toBe(1);
      expect(state.receipts.size).toBe(1);
      expect(state.hookEvents.size).toBe(1);
    }
  });

  it("converges after the RPC commits but its response is lost, then replays", async () => {
    const state = newState();
    const client = new FakeAtomicCloseoutClient(state, "commit-then-throw");
    const first = makeInput();
    const firstResult = await persistHookCloseoutAtomic(makeContext(client, first), first, fallback(state, first));
    expect(firstResult.mode).toBe("fallback");
    expect(state.fallbackCalls).toBe(1);

    const retry = makeInput("00000000-0000-4000-8000-00000000a17e");
    const retryResult = await persistHookCloseoutAtomic(makeContext(client, retry), retry, fallback(state, retry));
    expect(retryResult).toEqual({ mode: "atomic", replayed: true });
    expect(state.receipts.size).toBe(1);
    expect(state.skillOutcomes.size).toBe(1);
    expect(state.skillAttributions.size).toBe(1);
    expect(state.forgeActionEvents.size).toBe(1);
    expect(state.hookEvents.size).toBe(1);
  });

  it("returns the capped, complete-flagged session attribution read model", async () => {
    const input = makeInput();
    const receiptRow = atomicReceiptRow({
      id: input.receipt.id,
      workspace_id: WORKSPACE_ID,
      project_id: PROJECT_ID,
      owner_id: OWNER_ID,
      scope: "project",
      actor_id: ACTOR_ID,
      session_id: SESSION_ID,
      approval_id: null,
      tool_name: input.receipt.toolName,
      risk: input.receipt.riskLevel,
      input_hash: input.receipt.inputHash,
      output_hash: null,
      status: input.receipt.status,
      idempotency_key: CHECKPOINT,
      request_hash: null,
      safe_summary: null,
      metadata: {},
      started_at: NOW,
      completed_at: NOW
    });
    let rpcParams: Record<string, unknown> | undefined;
    const client = {
      rpc: async (_name: string, params: Record<string, unknown>) => {
        rpcParams = params;
        return {
          data: {
            authoritative: true,
            blockedMarkerPresent: false,
            satisfiedMarkerPresent: true,
            ratedOutcomesPresent: true,
            testingStageNotePresent: false,
            receiptSessionAttribution: {
              cap: 64,
              complete: true,
              hookEvents: [{
                id: EVENT_ID,
                workspace_id: WORKSPACE_ID,
                project_id: PROJECT_ID,
                scope: "project",
                actor_id: ACTOR_ID,
                surface: "codex",
                session_id: SESSION_ID,
                event_name: "Stop",
                tool_name: null,
                decision: "allow",
                reason: "done",
                receipt_id: input.receipt.id,
                approval_id: null,
                payload_hash: null,
                metadata: { closeoutEnforcement: "satisfied" },
                created_at: NOW
              }],
              skillForgeObservations: [{
                id: "00000000-0000-4000-8000-00000000a17f",
                workspace_id: WORKSPACE_ID,
                project_id: PROJECT_ID,
                scope: "project",
                actor_id: ACTOR_ID,
                session_id: SESSION_ID,
                surface: "codex",
                event_name: "PostToolUse",
                workflow_fingerprint: "bounded-read",
                correction_hash: null,
                summary: "work happened",
                signal_kinds: ["tool-sequence"],
                source_receipt_ids: [input.receipt.id],
                embedding: null,
                metadata: {},
                created_at: NOW
              }],
              receipts: [receiptRow]
            }
          },
          error: null
        };
      },
      from: () => { throw new Error("bounded RPC success must not hydrate fallback history"); }
    };
    const store = new SupabaseHubStore(createDemoDataset(), {
      url: "http://127.0.0.1:1",
      serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
      client: client as unknown as SupabaseClient
    });

    const result = await store.readSessionCloseoutSignals({ workspaceId: WORKSPACE_ID, sessionId: SESSION_ID });

    expect(rpcParams).toEqual({ p_workspace_id: WORKSPACE_ID, p_session_id: SESSION_ID, p_cap: 64 });
    expect(result).toMatchObject({
      authoritative: true,
      satisfiedMarkerPresent: true,
      ratedOutcomesPresent: true,
      receiptSessionAttribution: { cap: 64, complete: true }
    });
    expect(result.receiptSessionAttribution?.hookEvents).toHaveLength(1);
    expect(result.receiptSessionAttribution?.skillForgeObservations).toHaveLength(1);
    expect(result.receiptSessionAttribution?.receipts).toHaveLength(1);
  });

  it.each([
    ["a complete session slice proves every earlier ask", true],
    ["a truncated slice cannot rule one out, so it claims no coverage", false]
  ])("carries FU1 ask evidence only from a complete bounded slice (V1-skillev review G1): %s", async (_label, complete) => {
    const client = {
      rpc: async () => ({
        data: {
          authoritative: true,
          blockedMarkerPresent: false,
          satisfiedMarkerPresent: true,
          ratedOutcomesPresent: false,
          testingStageNotePresent: false,
          receiptSessionAttribution: {
            cap: 64,
            complete,
            hookEvents: [{
              id: EVENT_ID,
              workspace_id: WORKSPACE_ID,
              project_id: PROJECT_ID,
              scope: "project",
              actor_id: ACTOR_ID,
              surface: "claude-code",
              session_id: SESSION_ID,
              event_name: "Stop",
              tool_name: null,
              decision: "record",
              reason: "done",
              receipt_id: null,
              approval_id: null,
              payload_hash: null,
              metadata: { closeoutEnforcement: "satisfied", skillRepairConfirmationAsked: ["serai-skill-forge"] },
              created_at: NOW
            }],
            skillForgeObservations: [],
            receipts: []
          }
        },
        error: null
      }),
      from: () => { throw new Error("bounded RPC success must not hydrate fallback history"); }
    };
    const store = new SupabaseHubStore(createDemoDataset(), {
      url: "http://127.0.0.1:1",
      serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
      client: client as unknown as SupabaseClient
    });

    const result = await store.readSessionCloseoutSignals({ workspaceId: WORKSPACE_ID, sessionId: SESSION_ID });

    if (complete) {
      expect(result.repairAskedSlugs).toEqual(["serai-skill-forge"]);
      expect(result.repairAskEvidenceComplete).toBe(true);
    } else {
      expect(result.repairAskedSlugs).toBeUndefined();
      expect(result.repairAskEvidenceComplete).toBeUndefined();
    }
  });

  it("signs one canonical timestamp spelling into both the receipt row and the hash fragments", async () => {
    const state = newState();
    const client = new FakeAtomicCloseoutClient(state, "atomic");
    const input = makeInput();
    // This writer builds its own p_receipt and its own p_receipt_hash_fields and hands both to a
    // SQL function that signs the fragments server-side. It bypasses recomputeReceiptHash AND
    // persistReceipt, so it needs its own gate: a receipt read back out of Postgres arrives with
    // PostgREST's spelling, and a row stored under a hash signed over different bytes can never
    // verify again.
    input.receipt.startedAt = "2026-08-23T21:00:00.666+00:00";
    input.receipt.completedAt = "2026-08-23T21:01:00+00:00";

    const result = await persistHookCloseoutAtomic(makeContext(client, input), input, fallback(state, input));

    expect(result.mode).toBe("atomic");
    expect(state.fallbackCalls).toBe(0);
    const params = state.rpcParams[0];
    if (!params) throw new Error("expected the closeout RPC to be invoked");
    const row = params.p_receipt as DbRecord;
    const fields = params.p_receipt_hash_fields as Record<string, string>;

    expect(row.started_at).toBe("2026-08-23T21:00:00.666Z");
    expect(row.completed_at).toBe("2026-08-23T21:01:00.000Z");
    // The stored column and the signed fragment must be the SAME spelling, or the durable row
    // carries a hash it cannot reproduce.
    expect(JSON.parse(fields.startedAt as string)).toBe(row.started_at);
    expect(JSON.parse(fields.completedAt as string)).toBe(row.completed_at);
  });

  it("leaves a receipt whose timestamps are already canonical exactly as it found them", async () => {
    const state = newState();
    const input = makeInput();
    const startedAt = input.receipt.startedAt;

    await persistHookCloseoutAtomic(makeContext(new FakeAtomicCloseoutClient(state, "atomic"), input), input, fallback(state, input));

    const params = state.rpcParams[0];
    if (!params) throw new Error("expected the closeout RPC to be invoked");
    expect((params.p_receipt as DbRecord).started_at).toBe(startedAt);
    expect((params.p_receipt as DbRecord).completed_at).toBe(NOW);
  });

  it("redacts and bounds a secret-shaped non-fatal fallback warning", async () => {
    const secret = ["sk", "-FAKE_TEST_CLOSEOUT_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("");
    const unsafeMessage = `war-room fallback failed with ${secret} ${"w".repeat(1_200)}`;
    const failingBuilder: Record<string, unknown> = {};
    failingBuilder.upsert = () => failingBuilder;
    failingBuilder.select = () => failingBuilder;
    failingBuilder.single = () => failingBuilder;
    failingBuilder.then = (
      onFulfilled: (value: unknown) => unknown,
      onRejected?: (reason: unknown) => unknown
    ) => Promise.resolve({ data: null, error: { message: unsafeMessage } }).then(onFulfilled, onRejected);
    const client = {
      rpc: async () => ({
        data: null,
        error: { code: "42883", message: `function public.${HOOK_CLOSEOUT_ATOMIC_RPC} does not exist` }
      }),
      from: (table: string) => {
        expect(table).toBe("war_room_events");
        return failingBuilder;
      }
    };
    const store = new SupabaseHubStore(createDemoDataset(), {
      url: "http://127.0.0.1:1",
      serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
      client: client as unknown as SupabaseClient
    });
    const ctx = (store as unknown as { ctx: SupabaseStoreContext }).ctx;
    ctx.resolveScope = async (workspaceId, projectId) => ({ workspaceId, projectId, ownerId: OWNER_ID });
    ctx.resolveActorRefs = async (record) => ({
      workspaceId: record.workspaceId,
      projectId: record.projectId,
      ownerId: OWNER_ID,
      actorId: record.actorId
    });
    ctx.resolveSessionId = async (_scope, _actorId, sessionId) => sessionId;
    const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    try {
      store.appendHookCloseoutAtomic(makeInput(), () => {
        store.appendWarRoomEvent({
          id: "00000000-0000-4000-8000-00000000a17f",
          sequence: 1,
          workspaceId: WORKSPACE_ID,
          projectId: PROJECT_ID,
          actorId: ACTOR_ID,
          surface: "codex",
          eventType: "tool_call_finished",
          sensitivity: "internal",
          safeTitle: "Closeout fallback probe",
          safePayload: {},
          occurredAt: NOW
        });
      });
      await expect(store.flush()).resolves.toBeDefined();

      const output = warning.mock.calls.flat().map(String).join(" ");
      expect(output).toContain("non-fatal closeout fallback persistence action failed");
      expect(output).toMatch(/\[(?:REDACTED:[^\]]+|redacted)\]/);
      expect(output).not.toContain(secret);
      expect(output).toContain("...[truncated]");
      expect(output.length).toBeLessThan(950);
    } finally {
      warning.mockRestore();
    }
  });
});
