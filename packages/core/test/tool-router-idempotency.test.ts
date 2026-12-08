import type { SupabaseClient } from "@supabase/supabase-js";
import { describe, expect, it } from "vitest";
import type { ComposioAdapter } from "../src/composio.js";
import { createDemoDataset } from "../src/fixtures.js";
import { buildHubErrorEnvelope } from "../src/error-envelope.js";
import { classifyHubFailure, hubFailureProjection } from "../src/public-failure.js";
import { createReceipt } from "../src/receipt.js";
import { InMemoryHubStore } from "../src/store.js";
import { SupabaseHubStore } from "../src/supabase-store.js";
import { invokeToolThroughHub } from "../src/tool-router.js";
import {
  DURABLE_IDEMPOTENCY_CANDIDATE_LIMIT,
  ReceiptDurabilityUnconfirmedError,
  replayIdempotentFinalReceiptWithDurableFallback,
  selectPriorReceiptForKey
} from "../src/tool-router/idempotency.js";
import { findPostSideEffectRecoveryReceipt, IdempotencyConflictError } from "../src/tool-router/recovery.js";
import type { ToolInvocationInput } from "../src/tool-router/types.js";
import type {
  HubDataset,
  ToolCallReceipt,
  ToolCatalogEntry,
  ToolInspectionTrace,
  ToolInvocationEnrichment
} from "../src/types.js";

const WORKSPACE_ID = "ws_demo";
const PROJECT_ID = "proj_serai";
const ACTOR_ID = "agent_codex";
const SESSION_ID = "session_tool_router_idempotency";
const IDEMPOTENCY_KEY = "tool-router-durable-retry";
const INPUT_HASH = "tool-router-input-hash";

const TOOL: ToolCatalogEntry = {
  id: "tool_router_idempotency_test",
  workspaceId: WORKSPACE_ID,
  projectId: PROJECT_ID,
  scope: "project",
  provider: "native",
  name: "test.idempotent_side_effect",
  namespace: "test",
  description: "Test-only tool for durable idempotency resolution.",
  riskLevel: "write",
  requiresApproval: false,
  inputSchema: { value: "string" }
};

// The replay helper carries these already-built envelopes through unchanged; their construction is
// outside this unit's contract, so the test supplies opaque sentinels instead of rebuilding the
// enrichment and inspector pipelines.
const ENRICHMENT = { status: "ready" } as ToolInvocationEnrichment;
const INSPECTION = { id: "inspection_tool_router_idempotency" } as ToolInspectionTrace;

function invocation(store: ToolInvocationInput["store"], idempotencyKey = IDEMPOTENCY_KEY): ToolInvocationInput {
  return {
    store,
    workspaceId: WORKSPACE_ID,
    projectId: PROJECT_ID,
    actorId: ACTOR_ID,
    surface: "codex",
    sessionId: SESSION_ID,
    toolName: TOOL.name,
    toolInput: { value: "same-input" },
    idempotencyKey
  };
}

function priorFinalReceipt(): ToolCallReceipt {
  return createReceipt({
    workspaceId: WORKSPACE_ID,
    projectId: PROJECT_ID,
    actorId: ACTOR_ID,
    sessionId: SESSION_ID,
    toolName: "hub_invoke_tool",
    riskLevel: TOOL.riskLevel,
    status: "executed",
    input: { value: "same-input" },
    outputHash: "durable-output-hash",
    idempotencyKey: IDEMPOTENCY_KEY,
    metadata: {
      targetToolName: TOOL.name,
      targetInputHash: INPUT_HASH
    }
  });
}

function receiptRow(receipt: ToolCallReceipt): Record<string, unknown> {
  return {
    id: receipt.id,
    workspace_id: receipt.workspaceId,
    project_id: receipt.projectId ?? null,
    actor_id: receipt.actorId,
    session_id: receipt.sessionId ?? null,
    tool_name: receipt.toolName,
    risk: receipt.riskLevel,
    input_hash: receipt.inputHash,
    output_hash: receipt.outputHash ?? null,
    approval_id: receipt.approvalId ?? null,
    status: receipt.status,
    idempotency_key: receipt.idempotencyKey ?? null,
    request_hash: receipt.requestHash ?? null,
    sequence: receipt.sequence ?? 1,
    started_at: receipt.startedAt,
    completed_at: receipt.completedAt ?? null,
    previous_receipt_hash: receipt.previousReceiptHash ?? null,
    receipt_hash: receipt.receiptHash,
    safe_summary: receipt.safeSummary ?? null,
    metadata: receipt.metadata ?? {}
  };
}

/** What the durable read actually asked the ledger for — filters, ordering, and window size. */
interface DurableQueryRecord {
  filters: string[];
  orders: string[];
  limit?: number;
}

/**
 * Honors the predicates, ordering, and limit the repository builds, so a test can pin the SHAPE of
 * the durable read (tenant predicates present, deterministic order, bounded window) and not merely
 * its result. Dropping `.eq("actor_id", …)` or `.order(…)` from the real repository changes what
 * this returns.
 */
class ReceiptSelectQuery {
  private readonly filters = new Map<string, unknown>();
  private readonly orders: Array<{ column: string; ascending: boolean }> = [];
  private limitCount?: number;

  constructor(
    private readonly durableRows: Array<Record<string, unknown>>,
    private readonly queryLog?: DurableQueryRecord[]
  ) {}

  select(_columns: string): this {
    return this;
  }

  eq(column: string, value: unknown): this {
    this.filters.set(column, value);
    return this;
  }

  is(column: string, value: unknown): this {
    this.filters.set(column, value);
    return this;
  }

  order(column: string, options?: { ascending?: boolean }): this {
    this.orders.push({ column, ascending: options?.ascending !== false });
    return this;
  }

  limit(count: number): this {
    this.limitCount = count;
    return this;
  }

  then(
    onFulfilled: (value: { data: Array<Record<string, unknown>>; error: null }) => unknown,
    onRejected?: (reason: unknown) => unknown
  ): Promise<unknown> {
    this.queryLog?.push({
      filters: [...this.filters.keys()],
      orders: this.orders.map((order) => `${order.column}:${order.ascending ? "asc" : "desc"}`),
      limit: this.limitCount
    });
    const matched = this.durableRows.filter((row) =>
      [...this.filters].every(([column, value]) => (row[column] ?? null) === value)
    );
    const ordered = [...matched].sort((left, right) => {
      for (const { column, ascending } of this.orders) {
        const leftValue = String(left[column] ?? "");
        const rightValue = String(right[column] ?? "");
        if (leftValue !== rightValue) return (leftValue < rightValue ? -1 : 1) * (ascending ? 1 : -1);
      }
      return 0;
    });
    const data = this.limitCount === undefined ? ordered : ordered.slice(0, this.limitCount);
    return Promise.resolve({ data, error: null }).then(onFulfilled, onRejected);
  }
}

function receiptClient(durableReceipts: ToolCallReceipt[], queryLog?: DurableQueryRecord[]): SupabaseClient {
  const durableRows = durableReceipts.map((receipt) => receiptRow(receipt));
  return {
    from(table: string) {
      if (table !== "tool_call_receipts") throw new Error(`Unexpected table read: ${table}`);
      return new ReceiptSelectQuery(durableRows, queryLog);
    }
  } as unknown as SupabaseClient;
}

function coldSupabaseStore(
  durable?: ToolCallReceipt | ToolCallReceipt[],
  queryLog?: DurableQueryRecord[]
): SupabaseHubStore {
  const dataset = createDemoDataset();
  dataset.receipts = [];
  return new SupabaseHubStore(dataset, {
    url: "http://127.0.0.1:1",
    serviceRoleKey: "TEST_ONLY_NOT_A_CREDENTIAL",
    client: receiptClient(durable === undefined ? [] : Array.isArray(durable) ? durable : [durable], queryLog)
  });
}

/**
 * A process that restarted: its snapshot holds no receipts, but the durable ledger it reconnects to
 * still has the prior final receipt. `durableLedger` enforces the same session predicate the SQL
 * read does, so a session-pinned lookup genuinely misses a receipt written under another session.
 */
class ColdRestartHubStore extends InMemoryHubStore {
  readonly durableReads: Array<{ sessionId?: string; sessionScope?: "exact" | "any" }> = [];

  constructor(dataset: HubDataset, private readonly durableLedger: ToolCallReceipt[]) {
    super(dataset);
  }

  async ensureReceiptLoadedByIdempotencyKey(scope: {
    workspaceId: string;
    projectId?: string;
    actorId: string;
    sessionId?: string;
    sessionScope?: "exact" | "any";
    idempotencyKey: string;
  }): Promise<ToolCallReceipt | undefined> {
    this.durableReads.push({ sessionId: scope.sessionId, sessionScope: scope.sessionScope });
    const matches = this.durableLedger.filter(
      (receipt) =>
        receipt.workspaceId === scope.workspaceId &&
        (receipt.projectId ?? undefined) === (scope.projectId ?? undefined) &&
        receipt.actorId === scope.actorId &&
        receipt.idempotencyKey === scope.idempotencyKey &&
        (scope.sessionScope === "any" || (receipt.sessionId ?? undefined) === (scope.sessionId ?? undefined))
    );
    const match = selectPriorReceiptForKey(matches, scope.sessionId);
    if (!match) return undefined;
    const dataset = this.snapshot();
    if (!dataset.receipts.some((receipt) => receipt.id === match.id)) dataset.receipts.push(match);
    return match;
  }
}

function composioReadTool(): ToolCatalogEntry {
  return {
    id: "tool_composio_read_idempotency",
    workspaceId: WORKSPACE_ID,
    projectId: PROJECT_ID,
    scope: "project",
    integrationConnectionId: "int_composio",
    provider: "composio",
    providerToolSlug: "COMPOSIO_READ",
    name: "composio.read",
    namespace: "composio",
    description: "Read-only Composio tool used to exercise the cold-retry boundary.",
    riskLevel: "read",
    requiresApproval: false,
    inputSchema: { id: "string?" }
  };
}

function replayParams(store: ToolInvocationInput["store"]) {
  return {
    dataset: store.snapshot(),
    invocation: invocation(store),
    tool: TOOL,
    inputHash: INPUT_HASH,
    enrichment: ENRICHMENT,
    inspection: INSPECTION
  };
}

describe("next-wave router boundaries: snapshot receipt selection", () => {
  it.each([undefined, "session_concrete_holder"])(
    "preserves executed replay without treating absent session as ownership (%s)",
    async (sessionId) => {
      const dataset = createDemoDataset();
      dataset.tools.push(composioReadTool());
      const store = new InMemoryHubStore(dataset);
      let effects = 0;
      const call = (callerSession: string | undefined) => invokeToolThroughHub({
        store,
        workspaceId: WORKSPACE_ID,
        projectId: PROJECT_ID,
        actorId: ACTOR_ID,
        surface: "codex",
        sessionId: callerSession,
        toolName: "COMPOSIO_READ",
        toolInput: { id: "next-wave-replay" },
        idempotencyKey: "next-wave-real-receipt",
        enrichment: false,
        composioAdapter: {
          executeTool: async () => {
            effects += 1;
            return { successful: true, data: { ok: true } };
          }
        }
      });
      const executed = await call("session_executed_sibling");
      expect(executed.decision).toBe("executed");
      store.appendReceipt(createReceipt({
        workspaceId: WORKSPACE_ID,
        projectId: PROJECT_ID,
        actorId: ACTOR_ID,
        sessionId,
        toolName: executed.receipt.toolName,
        riskLevel: executed.receipt.riskLevel,
        status: "planned",
        idempotencyKey: "next-wave-real-receipt",
        input: { id: "next-wave-replay" },
        metadata: executed.receipt.metadata
      }));
      const beforeRetry = store.snapshot().receipts.length;
      if (sessionId === undefined) {
        const replay = await call(undefined);
        expect(replay.receipt.id).toBe(executed.receipt.id);
        expect(replay.output).toMatchObject({ replayed: true, priorReceiptId: executed.receipt.id });
      } else {
        await expect(call(sessionId)).rejects.toThrow(IdempotencyConflictError);
      }
      expect(effects).toBe(1);
      expect(store.snapshot().receipts).toHaveLength(beforeRetry);
    }
  );

  it.each([
    ["offset chronology", "2026-10-15T12:00:00+03:00", "2026-10-15T10:00:00Z", "receipt_z"],
    ["one nanosecond", "2026-10-15T10:00:00.000000001Z", "2026-10-15T10:00:00.000000002Z", "receipt_z"],
    ["equal instant aliases", "2026-10-15T09:00:00Z", "2026-10-15T12:00:00+03:00", "receipt_A"],
    ["binary ID tie", "2026-10-15T09:00:00Z", "2026-10-15T09:00:00Z", "receipt_A"],
    ["unavailable versus pre-1970", "unavailable", "1969-12-31T23:59:59Z", "receipt_z"],
    ["impossible calendar versus pre-1970", "2026-02-30T00:00:00Z", "1969-12-31T23:59:59Z", "receipt_z"]
  ] as const)("orders %s independently of snapshot order", (_name, firstAt, secondAt, expectedId) => {
    const first = { ...priorFinalReceipt(), id: "receipt_A", sessionId: "session_first", startedAt: firstAt };
    const second = { ...priorFinalReceipt(), id: "receipt_z", sessionId: "session_second", startedAt: secondAt };
    for (const candidates of [[first, second], [second, first]]) {
      expect(selectPriorReceiptForKey(candidates, "session_retry")?.id).toBe(expectedId);
    }
    expect(selectPriorReceiptForKey([first, first], "session_retry")).toBe(first);
  });
});

describe("tool-router durable idempotency fallback", () => {
  it("resolves a cold-process durable receipt before a retry can execute a second side effect", async () => {
    const prior = priorFinalReceipt();
    const store = coldSupabaseStore(prior);
    let secondSideEffectCalls = 0;

    const replay = await replayIdempotentFinalReceiptWithDurableFallback(replayParams(store));
    if (!replay) secondSideEffectCalls += 1;

    expect(secondSideEffectCalls).toBe(0);
    expect(replay?.decision).toBe("executed");
    expect(replay?.receipt.id).toBe(prior.id);
    expect(replay?.output).toEqual({
      replayed: true,
      priorReceiptId: prior.id,
      outputHash: prior.outputHash
    });
    expect(store.snapshot().receipts).toContainEqual(expect.objectContaining({ id: prior.id }));
  });

  it("keeps fully hydrated stores without a durable ensure hook self-contained", async () => {
    const prior = priorFinalReceipt();
    const dataset = createDemoDataset();
    dataset.receipts = [prior];
    const store = new InMemoryHubStore(dataset);

    await expect(replayIdempotentFinalReceiptWithDurableFallback(replayParams(store))).resolves.toMatchObject({
      decision: "executed",
      receipt: { id: prior.id },
      output: { replayed: true, priorReceiptId: prior.id }
    });
  });

  it("refuses to replay an optimistic Supabase cache row that has no durable row", async () => {
    const optimistic = priorFinalReceipt();
    const queryLog: DurableQueryRecord[] = [];
    const store = coldSupabaseStore([], queryLog);
    store.snapshot().receipts.push(optimistic);

    await expect(replayIdempotentFinalReceiptWithDurableFallback(replayParams(store))).rejects.toBeInstanceOf(
      ReceiptDurabilityUnconfirmedError
    );
    await expect(replayIdempotentFinalReceiptWithDurableFallback(replayParams(store))).rejects.toThrow(
      /refusing both replay and a second side effect.*Reconcile the original receipt/u
    );
    expect(queryLog).toHaveLength(2);
  });

  it("promotes a byte-identical optimistic cache row only after the durable read confirms it", async () => {
    const durable = priorFinalReceipt();
    const queryLog: DurableQueryRecord[] = [];
    const store = coldSupabaseStore(durable, queryLog);
    store.snapshot().receipts.push(structuredClone(durable));

    await expect(replayIdempotentFinalReceiptWithDurableFallback(replayParams(store))).resolves.toMatchObject({
      decision: "executed",
      receipt: { id: durable.id },
      output: { replayed: true, priorReceiptId: durable.id }
    });
    expect(queryLog).toHaveLength(1);
  });

  it("rejects conflicting optimistic bytes even when the durable key exists", async () => {
    const durable = priorFinalReceipt();
    const optimistic = structuredClone(durable);
    optimistic.metadata = { ...optimistic.metadata, targetInputHash: "optimistic-conflict" };
    const store = coldSupabaseStore(durable);
    store.snapshot().receipts.push(optimistic);

    await expect(replayIdempotentFinalReceiptWithDurableFallback(replayParams(store))).rejects.toThrow(
      /Idempotency receipt read durable receipt .* conflicts with cached receipt content/u
    );
  });

  it("returns no replay when neither the snapshot nor durable ledger contains the key", async () => {
    const store = coldSupabaseStore();
    let normalExecutionCalls = 0;

    const replay = await replayIdempotentFinalReceiptWithDurableFallback(replayParams(store));
    if (!replay) normalExecutionCalls += 1;

    expect(replay).toBeUndefined();
    expect(normalExecutionCalls).toBe(1);
    expect(store.snapshot().receipts).toEqual([]);
  });

  it("resolves a durable receipt written under a DIFFERENT session and never re-fires the effect", async () => {
    const prior = { ...priorFinalReceipt(), sessionId: "session_previous_process" };
    const queryLog: DurableQueryRecord[] = [];
    const store = coldSupabaseStore(prior, queryLog);

    const replay = await replayIdempotentFinalReceiptWithDurableFallback(replayParams(store));

    expect(replay?.decision).toBe("executed");
    expect(replay?.receipt.id).toBe(prior.id);
    expect(replay?.output).toMatchObject({ replayed: true, priorReceiptId: prior.id });
    // Scope decision: the durable point read must NOT pin session_id. A restarted process carries a
    // new session, so a session-filtered read would miss its own prior effect and execute again.
    expect(queryLog).toHaveLength(1);
    expect(queryLog[0]?.filters).toEqual(expect.arrayContaining(["workspace_id", "actor_id", "idempotency_key", "project_id"]));
    expect(queryLog[0]?.filters).not.toContain("session_id");
    // Bounded AND totally ordered: an unordered limit(1) would let two processes replay different
    // receipts for the same key.
    expect(queryLog[0]?.orders).toEqual(["started_at:desc", "id:asc"]);
    expect(queryLog[0]?.limit).toBe(DURABLE_IDEMPOTENCY_CANDIDATE_LIMIT);
  });

  it("fails closed when the durable receipt under the same key ran a DIFFERENT tool", async () => {
    const prior = priorFinalReceipt();
    prior.metadata = { targetToolName: "test.other_side_effect", targetInputHash: INPUT_HASH };
    const store = coldSupabaseStore(prior);

    await expect(replayIdempotentFinalReceiptWithDurableFallback(replayParams(store))).rejects.toThrow(
      IdempotencyConflictError
    );
    await expect(replayIdempotentFinalReceiptWithDurableFallback(replayParams(store))).rejects.toThrow(
      /different tool or input; refusing to execute a new side effect under a reused key/
    );
  });

  it("fails closed when the durable receipt under the same key ran a DIFFERENT input", async () => {
    const prior = priorFinalReceipt();
    prior.metadata = { targetToolName: TOOL.name, targetInputHash: "some-other-input-hash" };
    const store = coldSupabaseStore(prior);

    await expect(replayIdempotentFinalReceiptWithDurableFallback(replayParams(store))).rejects.toThrow(
      IdempotencyConflictError
    );
    await expect(replayIdempotentFinalReceiptWithDurableFallback(replayParams(store))).rejects.toThrow(
      new RegExp(`Idempotency key "${IDEMPOTENCY_KEY}" was already used by receipt ${prior.id}`)
    );
  });

  it("fails closed when the durable receipt under the same key is not final yet", async () => {
    const prior = { ...priorFinalReceipt(), status: "planned" as const };
    const store = coldSupabaseStore(prior);

    await expect(replayIdempotentFinalReceiptWithDurableFallback(replayParams(store))).rejects.toThrow(
      new RegExp(`already held by a non-final receipt ${prior.id} \\(status planned\\); retry with a fresh idempotency key`)
    );
  });

  it("refuses to replay a durable FAILED receipt whose side effect may have partially committed", async () => {
    const prior = { ...priorFinalReceipt(), status: "failed" as const };
    const store = coldSupabaseStore(prior);

    await expect(replayIdempotentFinalReceiptWithDurableFallback(replayParams(store))).rejects.toThrow(
      /held by a prior FAILED receipt .*may have produced a partial side effect/
    );
  });

  it("keeps a real stored failed write on uncertainty guidance rather than recommending a fresh key", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    store.appendReceipt(createReceipt({
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      actorId: ACTOR_ID,
      sessionId: SESSION_ID,
      toolName: TOOL.name,
      riskLevel: "write",
      status: "failed",
      idempotencyKey: IDEMPOTENCY_KEY,
      input: { value: "same-input" },
      metadata: {
        targetToolName: TOOL.name,
        targetInputHash: INPUT_HASH,
        executorOutcome: "timed_out"
      }
    }));

    const error: unknown = await replayIdempotentFinalReceiptWithDurableFallback(replayParams(store))
      .then(() => undefined, (failure: unknown) => failure);
    expect(error).toBeInstanceOf(ReceiptDurabilityUnconfirmedError);
    expect(error).not.toBeInstanceOf(IdempotencyConflictError);
    const failure = hubFailureProjection(buildHubErrorEnvelope({
      code: classifyHubFailure(error),
      message: (error as Error).message
    })).failure;
    expect(failure.code).toBe("DURABLE_WRITE_UNCONFIRMED");
    expect(failure.recovery).toMatch(/same.*idempotencyKey/);
    expect(failure.recovery).not.toMatch(/fresh|new.*key/i);
  });

  it("fails closed on a cross-session key collision instead of executing a second, DIFFERENT effect", async () => {
    // Owned behavior change from widening the dedupe scope: the session-pinned guard could not see
    // the other session's receipt and executed happily. Reusing one key for a different input is
    // exactly the case that must fail closed, so this pins the WIDER conflict surface as intended.
    const prior = { ...priorFinalReceipt(), sessionId: "session_previous_process" };
    const store = coldSupabaseStore(prior);
    const params = replayParams(store);

    await expect(
      replayIdempotentFinalReceiptWithDurableFallback({ ...params, inputHash: "a-different-input-hash" })
    ).rejects.toThrow(IdempotencyConflictError);
    await expect(
      replayIdempotentFinalReceiptWithDurableFallback({ ...params, inputHash: "a-different-input-hash" })
    ).rejects.toThrow(/different tool or input/);
  });

  it("misses a durable receipt belonging to a different actor or workspace", async () => {
    const otherActor = { ...priorFinalReceipt(), id: "receipt_other_actor", actorId: "agent_someone_else" };
    const otherWorkspace = { ...priorFinalReceipt(), id: "receipt_other_ws", workspaceId: "ws_other_tenant" };
    const queryLog: DurableQueryRecord[] = [];
    const store = coldSupabaseStore([otherActor, otherWorkspace], queryLog);

    const replay = await replayIdempotentFinalReceiptWithDurableFallback(replayParams(store));

    // Neither row may be reachable: the key alone must never cross an actor or a tenant boundary.
    expect(replay).toBeUndefined();
    expect(store.snapshot().receipts).toEqual([]);
    expect(queryLog).toHaveLength(1);
    expect(queryLog[0]?.filters).toEqual(expect.arrayContaining(["workspace_id", "actor_id"]));
  });

  it("prefers a FINAL receipt over a newer non-final holder in another session", async () => {
    const dangling = {
      ...priorFinalReceipt(),
      id: "receipt_dangling_newer",
      sessionId: "session_crashed_sibling",
      status: "planned" as const,
      startedAt: "2026-08-09T00:00:00.000Z"
    };
    const settled = {
      ...priorFinalReceipt(),
      id: "receipt_settled_older",
      sessionId: "session_previous_process",
      startedAt: "2026-08-08T00:00:00.000Z"
    };
    const store = coldSupabaseStore([dangling, settled]);

    const replay = await replayIdempotentFinalReceiptWithDurableFallback(replayParams(store));

    // Newest-first alone would pick the dangling `planned` row and throw "non-final holder"; the
    // documented rule puts final receipts ahead of it so a real prior effect is still replayed.
    expect(replay?.receipt.id).toBe(settled.id);
    expect(replay?.output).toMatchObject({ replayed: true, priorReceiptId: settled.id });
  });

  it("replays the NEWEST candidate when several final receipts share the key", async () => {
    const older = {
      ...priorFinalReceipt(),
      id: "receipt_final_older",
      sessionId: "session_two_ago",
      startedAt: "2026-08-07T00:00:00.000Z"
    };
    const newer = {
      ...priorFinalReceipt(),
      id: "receipt_final_newer",
      sessionId: "session_one_ago",
      startedAt: "2026-08-09T00:00:00.000Z"
    };

    for (const ordering of [[older, newer], [newer, older]]) {
      const store = coldSupabaseStore(ordering);
      const replay = await replayIdempotentFinalReceiptWithDurableFallback(replayParams(store));
      // Deterministic regardless of the order the ledger hands rows back.
      expect(replay?.receipt.id).toBe(newer.id);
    }
  });

  it("still prefers the caller's OWN session over any cross-session candidate", async () => {
    const own = {
      ...priorFinalReceipt(),
      id: "receipt_same_session",
      startedAt: "2026-08-01T00:00:00.000Z"
    };
    const newerOtherSession = {
      ...priorFinalReceipt(),
      id: "receipt_other_session_newer",
      sessionId: "session_previous_process",
      startedAt: "2026-08-09T00:00:00.000Z"
    };
    const store = coldSupabaseStore([newerOtherSession, own]);

    const replay = await replayIdempotentFinalReceiptWithDurableFallback(replayParams(store));

    expect(replay?.receipt.id).toBe(own.id);
  });

  it("replays through the real invokeToolThroughHub entry point after a process restart", async () => {
    const key = "cold-restart-real-entry-point";
    let executeCalls = 0;
    const adapter: ComposioAdapter = {
      executeTool: async () => {
        executeCalls += 1;
        return { successful: true, data: { ok: true } };
      }
    };
    const call = (store: InMemoryHubStore, sessionId: string) =>
      invokeToolThroughHub({
        store,
        workspaceId: WORKSPACE_ID,
        projectId: PROJECT_ID,
        actorId: ACTOR_ID,
        surface: "codex" as const,
        sessionId,
        toolName: "COMPOSIO_READ",
        toolInput: { id: "cold-restart" },
        idempotencyKey: key,
        enrichment: false as const,
        composioAdapter: adapter
      });

    const hotDataset = createDemoDataset();
    hotDataset.tools.push(composioReadTool());
    const hotStore = new InMemoryHubStore(hotDataset);
    const first = await call(hotStore, "session_before_restart");
    expect(first.decision).toBe("executed");
    expect(executeCalls).toBe(1);
    const durableFinal = hotStore.snapshot().receipts.find((receipt) => receipt.idempotencyKey === key);
    if (!durableFinal) throw new Error("expected a durable final receipt under the bare key");

    // The process dies. A new one boots with an empty receipt projection and a fresh session id.
    const coldDataset = createDemoDataset();
    coldDataset.tools.push(composioReadTool());
    coldDataset.receipts = [];
    const coldStore = new ColdRestartHubStore(coldDataset, [durableFinal]);

    const retry = await call(coldStore, "session_after_restart");

    expect(executeCalls).toBe(1);
    expect(retry.decision).toBe("executed");
    expect(retry.receipt.id).toBe(durableFinal.id);
    expect(retry.output).toMatchObject({ replayed: true, priorReceiptId: durableFinal.id });
    expect(retry.reason).toMatch(/idempotent replay/i);
    expect(coldStore.durableReads).toEqual([
      { sessionId: "session_after_restart", sessionScope: "any" }
    ]);
    expect(coldStore.snapshot().receipts.filter((receipt) => receipt.idempotencyKey === key)).toHaveLength(1);
  });

  it("still point-reads the durable ledger when the snapshot is genuinely empty and executes once", async () => {
    const key = "cold-restart-first-ever-call";
    let executeCalls = 0;
    const adapter: ComposioAdapter = {
      executeTool: async () => {
        executeCalls += 1;
        return { successful: true, data: { ok: true } };
      }
    };
    const dataset = createDemoDataset();
    dataset.tools.push(composioReadTool());
    dataset.receipts = [];
    const store = new ColdRestartHubStore(dataset, []);

    const result = await invokeToolThroughHub({
      store,
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      actorId: ACTOR_ID,
      surface: "codex" as const,
      sessionId: SESSION_ID,
      toolName: "COMPOSIO_READ",
      toolInput: { id: "first-ever" },
      idempotencyKey: key,
      enrichment: false as const,
      composioAdapter: adapter
    });

    expect(result.decision).toBe("executed");
    expect(result.output).not.toMatchObject({ replayed: true });
    expect(executeCalls).toBe(1);
    expect(store.durableReads).toHaveLength(1);
  });

  it("leaves post-side-effect recovery matching intact when no bare final receipt exists", async () => {
    const dataset = createDemoDataset();
    const recoveryReceipt = createReceipt({
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      actorId: ACTOR_ID,
      sessionId: SESSION_ID,
      toolName: "hub_invoke_tool",
      riskLevel: TOOL.riskLevel,
      status: "planned",
      input: { recovery: true },
      idempotencyKey: `${IDEMPOTENCY_KEY}:recovery`,
      metadata: {
        attemptStage: "after_execution",
        attemptPurpose: "post_side_effect_recovery",
        targetToolName: TOOL.name,
        targetInputHash: INPUT_HASH,
        finalReceiptId: "receipt_pending_finalization"
      }
    });
    dataset.receipts = [recoveryReceipt];
    const store = new InMemoryHubStore(dataset);
    const params = replayParams(store);

    await expect(replayIdempotentFinalReceiptWithDurableFallback(params)).resolves.toBeUndefined();
    expect(findPostSideEffectRecoveryReceipt({
      dataset: store.snapshot(),
      invocation: params.invocation,
      tool: TOOL,
      inputHash: INPUT_HASH
    })).toMatchObject({
      id: recoveryReceipt.id,
      idempotencyKey: `${IDEMPOTENCY_KEY}:recovery`,
      metadata: {
        attemptPurpose: "post_side_effect_recovery",
        targetToolName: TOOL.name,
        targetInputHash: INPUT_HASH
      }
    });
  });
});
