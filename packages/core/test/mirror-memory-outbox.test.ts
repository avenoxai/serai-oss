import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createDemoDataset } from "../src/fixtures.js";
import { evaluateHookEvent } from "../src/harness.js";
import { persistHookEvaluationOnHostStore } from "../src/host-integration.js";
import { createReceipt } from "../src/receipt.js";
import {
  appendOutboxRecord,
  createEmptyDataset,
  drainAndPersistMirror,
  drainOutbox,
  InMemoryHubStore,
  loadMirrorSnapshot,
  MirrorSnapshotStore,
  persistMirrorSnapshot,
  readOutboxDeadLetters,
  readOutboxRecords,
  readOutboxRetryState,
  readSyncState
} from "../src/store.js";
import { evaluateMemoryAddOutboxAdmission, type QueuedMemoryAdd } from "../src/store/memory-outbox.js";
import { invokeToolThroughHub } from "../src/tool-router.js";
import type { HookEventRecord, HubDataset, ReconcileMemoryProposal, ToolCallReceipt } from "../src/types.js";

const SCOPE = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "codex" as const };

let dir: string;
const extraDirs: string[] = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "serai-memory-outbox-"));
  // The governed memory invoke seals its persisted invocation; tests run without a vault key.
  vi.stubEnv("SERAI_ENCRYPTION_STRICT", "0");
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
  for (const extra of extraDirs.splice(0)) rmSync(extra, { recursive: true, force: true });
});

/** A demo dataset whose project runs in yolo, so policy admits hub.record_memory without approval. */
function yoloSeed(): HubDataset {
  const seed = createDemoDataset();
  new InMemoryHubStore(seed, { clone: false }).applyMode({ ...SCOPE, mode: "yolo", scope: "project" });
  return seed;
}

/** An eligible, in-scope evidence receipt derived from the fixture instead of a pinned id. */
function evidenceReceiptId(seed: HubDataset): string {
  const receipt = seed.receipts.find((candidate) =>
    candidate.workspaceId === SCOPE.workspaceId &&
    candidate.projectId === SCOPE.projectId &&
    candidate.actorId === SCOPE.actorId &&
    candidate.status === "executed"
  );
  if (!receipt) throw new Error("demo dataset has no eligible evidence receipt");
  return receipt.id;
}

function memoryProposal(seed: HubDataset, subject: string, content = `Remember ${subject}.`): ReconcileMemoryProposal {
  const seatOwnerId = seed.actors.find((actor) => actor.workspaceId === SCOPE.workspaceId && actor.id === SCOPE.actorId)?.ownerId;
  return {
    operation: "ADD",
    candidate: {
      namespace: "agent",
      subject,
      content,
      source: "agent",
      confidence: 0.8,
      audience: { audience: "seat-private", seatOwnerId }
    },
    priors: [],
    sourceReceiptIds: [evidenceReceiptId(seed)],
    rationale: "Mirror memory outbox contract."
  };
}

function wellFormedPrior(seed: HubDataset, relation: ReconcileMemoryProposal["priors"][number]["relation"]): ReconcileMemoryProposal["priors"] {
  const prior = seed.memories.find((memory) => memory.workspaceId === SCOPE.workspaceId);
  if (!prior) throw new Error("demo dataset has no workspace memory to use as a prior");
  return [{ id: prior.id, expectedRevision: prior.revision ?? 1, relation }];
}

function intent(seed: HubDataset, subject: string, overrides: Partial<QueuedMemoryAdd> = {}): QueuedMemoryAdd {
  return { ...SCOPE, idempotencyKey: `idem-${subject}`, proposal: memoryProposal(seed, subject), ...overrides };
}

function mirrorOver(seed: HubDataset, mirrorDir = dir): MirrorSnapshotStore {
  persistMirrorSnapshot(mirrorDir, seed, SCOPE);
  return new MirrorSnapshotStore(seed, mirrorDir, { expectedScope: SCOPE });
}

function memoriesWithSubject(store: { snapshot(): HubDataset }, subject: string) {
  return store.snapshot().memories.filter((memory) => memory.subject === subject);
}

function receiptRecord(toolName: string): ToolCallReceipt {
  return createReceipt({ ...SCOPE, sessionId: `sess_${toolName}`, toolName, riskLevel: "write", status: "planned", input: {} });
}

/**
 * The write contract of SupabaseHubStore, which the memory replay must survive: appends land in
 * the projection at once but become durable only at flush(); a failed queued write is held as
 * ONE store-wide pendingFailure that the next flush() throws once and clears
 * (supabase-store.ts flush); and refresh() flushes before it reads (supabase-store.ts refresh).
 */
class SupabaseShapedStore extends InMemoryHubStore {
  pendingFailure: unknown;
  /** Receipt tool names whose queued insert fails, with the failure it reports. */
  readonly failingReceipts = new Map<string, () => Error>();
  /** Hook event ids whose queued insert fails. */
  readonly failingHookEvents = new Map<string, () => Error>();
  /** What reached durable storage, in flush order. */
  readonly durable: string[] = [];
  /** Store operations in call order, to prove the replay's settle/refresh placement. */
  readonly journal: string[] = [];
  private queued: string[] = [];

  constructor(dataset: HubDataset, private readonly hydrateOnRefresh?: HubDataset) {
    super(dataset, { clone: false });
  }

  override appendReceipt(receipt: Parameters<InMemoryHubStore["appendReceipt"]>[0]): ReturnType<InMemoryHubStore["appendReceipt"]> {
    const result = super.appendReceipt(receipt);
    const failure = this.failingReceipts.get(receipt.toolName);
    if (failure) this.pendingFailure ??= failure();
    else this.queued.push(`receipt:${receipt.toolName}`);
    return result;
  }

  override appendHookEvent(event: HookEventRecord): ReturnType<InMemoryHubStore["appendHookEvent"]> {
    const result = super.appendHookEvent(event);
    const failure = this.failingHookEvents.get(event.id);
    if (failure) this.pendingFailure ??= failure();
    else this.queued.push(`hook:${event.id}`);
    return result;
  }

  async flush(): Promise<{ writtenTables: string[] }> {
    this.journal.push("flush");
    this.durable.push(...this.queued);
    this.queued = [];
    if (this.pendingFailure) {
      const failure = this.pendingFailure;
      this.pendingFailure = undefined;
      throw failure;
    }
    return { writtenTables: [] };
  }

  async refresh(scope: { workspaceId?: string }, options: { sections?: readonly string[] } = {}): Promise<HubDataset> {
    await this.flush();
    this.journal.push(`refresh:${scope.workspaceId ?? "?"}:${(options.sections ?? []).join(",")}`);
    if (this.hydrateOnRefresh && !this.snapshot().workspaces.some((workspace) => workspace.id === scope.workspaceId)) {
      Object.assign(this.snapshot(), structuredClone(this.hydrateOnRefresh));
    }
    return this.snapshot();
  }
}

function drainWithStoreFlush(store: SupabaseShapedStore) {
  return drainOutbox(dir, store, async () => store.flush());
}

function fetchFailed(code: string): Error {
  return Object.assign(new TypeError("fetch failed"), {
    cause: Object.assign(new Error(`connect ${code} 127.0.0.1:443`), { code })
  });
}

describe("MirrorSnapshotStore.queueMemoryAdd admission", () => {
  it("journals an ADD the governed invoke would execute without approval, and nothing else", async () => {
    const seed = yoloSeed();
    const mirror = mirrorOver(seed);

    await expect(mirror.queueMemoryAdd(intent(seed, "admitted"))).resolves.toEqual({
      queued: true,
      durability: "pending-sync",
      idempotencyKey: "idem-admitted"
    });

    const records = readOutboxRecords(dir);
    expect(records.map((record) => record.method)).toEqual(["invokeMemoryAdd"]);
    expect(records[0]!.args[0]).toMatchObject({ ...SCOPE, idempotencyKey: "idem-admitted" });
    expect(records[0]!.args[0]).not.toHaveProperty("runId");
    expect(records[0]!.args[0]).not.toHaveProperty("approvalId");
    // Pending-sync: the local projection does not pretend the memory exists yet.
    expect(memoriesWithSubject(mirror, "admitted")).toEqual([]);
  });

  it("does not journal an approval-required ADD, and reports the gate instead", async () => {
    const seed = createDemoDataset();
    const mirror = mirrorOver(seed);

    const result = await mirror.queueMemoryAdd(intent(seed, "gated"));

    expect(result).toMatchObject({ queued: false, reason: expect.stringMatching(/needs_approval/) });
    expect(readOutboxRecords(dir)).toEqual([]);
  });

  it.each([
    ["an ADD with priors", (seed: HubDataset) => intent(seed, "priors", {
      proposal: { ...memoryProposal(seed, "priors"), priors: wellFormedPrior(seed, "unrelated") }
    }), /memoryPriors/],
    ["an approval-bearing ADD", (seed: HubDataset) => intent(seed, "approval", { approvalId: "approval_1" }), /approval/],
    ["a run-scoped ADD", (seed: HubDataset) => intent(seed, "run", { runId: "run_1" }), /session budget/],
    ["an UPDATE", (seed: HubDataset) => intent(seed, "update", {
      proposal: { ...memoryProposal(seed, "update"), operation: "UPDATE", priors: wellFormedPrior(seed, "supersedes") }
    }), /revision-checked/],
    ["an ADD without an idempotency key", (seed: HubDataset) => intent(seed, "no-key", { idempotencyKey: " " }), /idempotency key/],
    ["a malformed proposal", (seed: HubDataset) => intent(seed, "malformed", {
      proposal: { operation: "ADD" } as unknown as ReconcileMemoryProposal
    }), /invalid/]
  ] as const)("keeps %s on the live governed path", async (_label, build, reason) => {
    const seed = yoloSeed();
    const mirror = mirrorOver(seed);

    const result = await mirror.queueMemoryAdd(build(seed));

    expect(result).toMatchObject({ queued: false, reason: expect.stringMatching(reason) });
    expect(readOutboxRecords(dir)).toEqual([]);
  });

  it.each([
    ["yolo", true, "executed"],
    ["standard", false, "needs_approval"]
  ] as const)("predicts the orchestrator's own gate in %s mode", async (_mode, yolo, decision) => {
    const seed = yolo ? yoloSeed() : createDemoDataset();
    const queued = intent(seed, `parity-${decision}`);

    const admission = evaluateMemoryAddOutboxAdmission(seed, queued);
    const live = await invokeToolThroughHub({
      store: new InMemoryHubStore(structuredClone(seed)),
      ...SCOPE,
      idempotencyKey: queued.idempotencyKey,
      toolName: "hub.record_memory",
      toolInput: queued.proposal as unknown as Record<string, unknown>
    });

    expect(live.decision).toBe(decision);
    expect(admission.admitted).toBe(decision === "executed");
  });
});

describe("drainOutbox memory ADD isolation", () => {
  it("never acks a neighbour write whose failure the memory replay's refresh would otherwise consume", async () => {
    const seed = yoloSeed();
    const mirror = mirrorOver(seed);
    appendOutboxRecord(dir, "appendReceipt", [receiptRecord("hub.lost_write")]);
    await mirror.queueMemoryAdd(intent(seed, "isolated"));
    appendOutboxRecord(dir, "appendReceipt", [receiptRecord("hub.after")]);
    const target = new SupabaseShapedStore(structuredClone(seed));
    target.failingReceipts.set("hub.lost_write", () => fetchFailed("ECONNRESET"));

    const first = await drainWithStoreFlush(target);

    // The failed write is neither acked nor attributed to the memory record, and the memory
    // replay did not run while that failure was still pending on the shared store.
    expect(first.deferred).toBe(true);
    expect(readSyncState(dir).lastPushedSeq).toBe(0);
    expect(readSyncState(dir).pushedKeys).toEqual([]);
    expect(readOutboxDeadLetters(dir)).toEqual([]);
    expect(memoriesWithSubject(target, "isolated")).toEqual([]);
    expect(target.journal.some((entry) => entry.startsWith("refresh:"))).toBe(false);

    target.failingReceipts.clear();
    const second = await drainWithStoreFlush(target);

    expect(second).toMatchObject({ deferred: false, errors: [] });
    expect(readSyncState(dir).lastPushedSeq).toBe(3);
    expect(target.durable.filter((entry) => entry === "receipt:hub.lost_write")).toHaveLength(1);
    expect(target.durable).toContain("receipt:hub.after");
    expect(memoriesWithSubject(target, "isolated")).toHaveLength(1);
    // The memory replay settled the store, then hydrated its scope, then invoked.
    const refreshAt = target.journal.findIndex((entry) => entry.startsWith(`refresh:${SCOPE.workspaceId}:kernel`));
    expect(refreshAt).toBeGreaterThan(0);
    expect(target.journal[refreshAt - 1]).toBe("flush");
  });

  it("quarantines a permanently failing hook write instead of acking it beside a memory ADD", async () => {
    const seed = yoloSeed();
    const mirror = mirrorOver(seed);
    const evaluation = evaluateHookEvent(mirror.snapshot(), {
      ...SCOPE,
      sessionId: "sess_mixed_batch",
      eventName: "PostToolUse",
      toolName: "Bash",
      toolOutput: { ok: true }
    });
    persistHookEvaluationOnHostStore({ store: mirror, evaluation, ...SCOPE, sessionId: "sess_mixed_batch", toolName: "Bash" });
    await mirror.queueMemoryAdd(intent(seed, "mixed"));
    const queuedSeqs = readOutboxRecords(dir).map((record) => record.seq);
    const hookRecord = readOutboxRecords(dir).find((record) => record.method === "appendHookEvent")!;
    const target = new SupabaseShapedStore(structuredClone(seed));
    target.failingHookEvents.set(
      evaluation.event.id,
      () => new Error('new row for relation "hook_events" violates check constraint "hook_events_kind_check"')
    );

    const result = await drainWithStoreFlush(target);

    expect(result.deferred).toBe(false);
    expect(readSyncState(dir).lastPushedSeq).toBe(Math.max(...queuedSeqs));
    expect(readOutboxDeadLetters(dir)).toEqual([
      expect.objectContaining({ seq: hookRecord.seq, method: "appendHookEvent", errorKind: "permanent" })
    ]);
    expect(readSyncState(dir).pushedKeys).not.toContain(hookRecord.operationId);
    expect(target.durable).not.toContain(`hook:${evaluation.event.id}`);
    expect(memoriesWithSubject(target, "mixed")).toHaveLength(1);
  });

  it("drainAndPersistMirror publishes no prefix after a quarantine, even when a later memory ADD is acked", async () => {
    const seed = yoloSeed();
    const mirror = mirrorOver(seed);
    const evaluation = evaluateHookEvent(mirror.snapshot(), {
      ...SCOPE,
      sessionId: "sess_prefix_after_quarantine",
      eventName: "PostToolUse",
      toolName: "Bash",
      toolOutput: { ok: true }
    });
    persistHookEvaluationOnHostStore({ store: mirror, evaluation, ...SCOPE, sessionId: "sess_prefix_after_quarantine", toolName: "Bash" });
    await mirror.queueMemoryAdd(intent(seed, "prefix-after-quarantine"));
    const target = new SupabaseShapedStore(structuredClone(seed));
    target.failingHookEvents.set(
      evaluation.event.id,
      () => new Error('new row for relation "hook_events" violates check constraint "hook_events_kind_check"')
    );

    const { drained, persisted } = await drainAndPersistMirror(dir, target, async () => { await target.flush(); }, SCOPE);

    // The hook write was quarantined and the memory ADD acked after it...
    expect(drained.deferred).toBe(false);
    expect(drained.errors.length).toBeGreaterThan(0);
    expect(readOutboxDeadLetters(dir)).toEqual([
      expect.objectContaining({ method: "appendHookEvent", errorKind: "permanent" })
    ]);
    expect(memoriesWithSubject(target, "prefix-after-quarantine")).toHaveLength(1);
    // ...and the target still carries the quarantined optimistic row, so nothing may be published.
    expect(target.snapshot().hookEvents.some((event) => event.id === evaluation.event.id)).toBe(true);
    expect(persisted).toBeUndefined();
    const published = loadMirrorSnapshot(dir)?.dataset;
    expect(published?.hookEvents.some((event) => event.id === evaluation.event.id)).toBe(false);
    expect(memoriesWithSubject({ snapshot: () => published! }, "prefix-after-quarantine")).toEqual([]);
  });

  it("defers without invoking when a write queued before the memory ADD fails at the settle", async () => {
    const seed = yoloSeed();
    const mirror = mirrorOver(seed);
    await mirror.queueMemoryAdd(intent(seed, "stray"));
    const target = new SupabaseShapedStore(structuredClone(seed));
    // A write some earlier drain left queued on the shared daemon store.
    target.pendingFailure = fetchFailed("EAI_AGAIN");

    const first = await drainWithStoreFlush(target);

    expect(first.deferred).toBe(true);
    expect(target.journal).toEqual(["flush"]);
    expect(memoriesWithSubject(target, "stray")).toEqual([]);
    expect(readOutboxDeadLetters(dir)).toEqual([]);
    expect(readOutboxRetryState(dir).entries).toMatchObject([{ seq: 1, method: "flush", attempts: 1 }]);

    const second = await drainWithStoreFlush(target);
    expect(second).toMatchObject({ deferred: false, pushed: 1 });
    expect(memoriesWithSubject(target, "stray")).toHaveLength(1);
    expect(readOutboxRetryState(dir).entries).toEqual([]);
  });

  it.each(["empty", "foreign"] as const)("hydrates a %s daemon projection before replaying", async (initial) => {
    const seed = yoloSeed();
    const mirror = mirrorOver(seed);
    await mirror.queueMemoryAdd(intent(seed, `hydrated-${initial}`));
    const cold = initial === "empty" ? createEmptyDataset() : createDemoDataset();
    if (initial === "foreign") cold.workspaces.forEach((workspace) => { workspace.id = `${workspace.id}_foreign`; });
    const target = new SupabaseShapedStore(cold, structuredClone(seed));

    const result = await drainWithStoreFlush(target);

    expect(result).toMatchObject({ pushed: 1, deferred: false, errors: [] });
    expect(memoriesWithSubject(target, `hydrated-${initial}`)).toHaveLength(1);
  });
});

describe("drainOutbox memory ADD exactly-once replay", () => {
  it("replays after a crash between the durable write and the ack without writing twice", async () => {
    const seed = yoloSeed();
    const mirror = mirrorOver(seed);
    await mirror.queueMemoryAdd(intent(seed, "crash"));
    // The on-disk mirror state a daemon that dies after the durable write, before its ack, leaves.
    const crashDir = mkdtempSync(join(tmpdir(), "serai-memory-outbox-crash-"));
    extraDirs.push(crashDir);
    cpSync(dir, crashDir, { recursive: true });
    const durable = new InMemoryHubStore(structuredClone(seed));
    await drainOutbox(dir, durable);
    expect(memoriesWithSubject(durable, "crash")).toHaveLength(1);

    // The restarted daemon hydrates from the durable store and replays the un-acked record.
    const restarted = new InMemoryHubStore(structuredClone(durable.snapshot()));
    const replay = await drainOutbox(crashDir, restarted);

    expect(replay).toMatchObject({ pushed: 1, deferred: false, errors: [] });
    expect(memoriesWithSubject(restarted, "crash")).toHaveLength(1);
    expect(readSyncState(crashDir).lastPushedSeq).toBe(1);
  });

  it("applies duplicate queued records that share an idempotency key once", async () => {
    const seed = yoloSeed();
    const mirror = mirrorOver(seed);
    const queued = intent(seed, "duplicate");
    await mirror.queueMemoryAdd(queued);
    await mirror.queueMemoryAdd(queued);
    const durable = new InMemoryHubStore(structuredClone(seed));

    const result = await drainOutbox(dir, durable);

    expect(result).toMatchObject({ pushed: 2, deferred: false, errors: [] });
    expect(memoriesWithSubject(durable, "duplicate")).toHaveLength(1);
    expect((await drainOutbox(dir, durable)).pushed).toBe(0);
    expect(memoriesWithSubject(durable, "duplicate")).toHaveLength(1);
  });

  it("quarantines a reused idempotency key bound to a different proposal instead of acking it", async () => {
    const seed = yoloSeed();
    const mirror = mirrorOver(seed);
    await mirror.queueMemoryAdd(intent(seed, "first-meaning", { idempotencyKey: "idem-reused" }));
    await mirror.queueMemoryAdd(intent(seed, "second-meaning", { idempotencyKey: "idem-reused" }));
    const durable = new InMemoryHubStore(structuredClone(seed));

    const result = await drainOutbox(dir, durable);

    expect(result).toMatchObject({ pushed: 1, skipped: 1, deferred: false });
    expect(memoriesWithSubject(durable, "first-meaning")).toHaveLength(1);
    expect(memoriesWithSubject(durable, "second-meaning")).toEqual([]);
    expect(readOutboxDeadLetters(dir)).toEqual([
      expect.objectContaining({ seq: 2, method: "invokeMemoryAdd", errorKind: "permanent" })
    ]);
  });

  it("keeps the record pending through a network error after the write, then recovers without a duplicate", async () => {
    const seed = yoloSeed();
    const mirror = mirrorOver(seed);
    await mirror.queueMemoryAdd(intent(seed, "network"));
    const durable = new InMemoryHubStore(structuredClone(seed));
    let failNextSettleAfterWrite = true;
    const flush = async () => {
      if (failNextSettleAfterWrite && memoriesWithSubject(durable, "network").length > 0) {
        failNextSettleAfterWrite = false;
        throw fetchFailed("ECONNREFUSED");
      }
    };

    const first = await drainOutbox(dir, durable, flush);

    expect(first.deferred).toBe(true);
    expect(readSyncState(dir).lastPushedSeq).toBe(0);
    expect(readOutboxDeadLetters(dir)).toEqual([]);
    expect(readOutboxRetryState(dir).entries).toMatchObject([
      { seq: 1, method: "flush", classification: "flush", attempts: 1, lastError: "fetch failed" }
    ]);

    const second = await drainOutbox(dir, durable, flush);

    expect(second).toMatchObject({ pushed: 1, deferred: false, errors: [] });
    expect(readSyncState(dir).lastPushedSeq).toBe(1);
    expect(memoriesWithSubject(durable, "network")).toHaveLength(1);
    expect(readOutboxRetryState(dir).entries).toEqual([]);
  });

  it.each([
    ["an undici fetch failure", () => fetchFailed("ECONNREFUSED")],
    ["a DNS failure", () => Object.assign(new Error("getaddrinfo EAI_AGAIN db.supabase.invalid"), { code: "EAI_AGAIN" })],
    ["a missing host", () => Object.assign(new Error("getaddrinfo ENOTFOUND db.supabase.invalid"), { code: "ENOTFOUND" })]
  ])("retries %s during replay hydration instead of dead-lettering", async (_label, failure) => {
    const seed = yoloSeed();
    const mirror = mirrorOver(seed);
    await mirror.queueMemoryAdd(intent(seed, "outage"));
    const target = new SupabaseShapedStore(structuredClone(seed));
    const refresh = target.refresh.bind(target);
    let outage = true;
    target.refresh = async (...args: Parameters<SupabaseShapedStore["refresh"]>) => {
      if (outage) throw failure();
      return refresh(...args);
    };

    const during = await drainWithStoreFlush(target);
    expect(during.deferred).toBe(true);
    expect(readOutboxDeadLetters(dir)).toEqual([]);
    expect(readOutboxRetryState(dir).entries).toMatchObject([
      { seq: 1, method: "invokeMemoryAdd", classification: "replay-retryable", attempts: 1 }
    ]);

    outage = false;
    const after = await drainWithStoreFlush(target);
    expect(after).toMatchObject({ pushed: 1, deferred: false });
    expect(memoriesWithSubject(target, "outage")).toHaveLength(1);
  });
});

describe("drainOutbox memory ADD policy re-check", () => {
  it.each(["standard", "read-only"] as const)(
    "dead-letters an ADD that %s durable policy no longer admits, without opening an approval",
    async (mode) => {
      const seed = yoloSeed();
      const mirror = mirrorOver(seed);
      await mirror.queueMemoryAdd(intent(seed, `policy-${mode}`));
      const target = new InMemoryHubStore(createDemoDataset());
      if (mode === "read-only") target.applyMode({ ...SCOPE, mode, scope: "project" });
      const approvalsBefore = target.snapshot().approvals.length;
      const receiptsBefore = target.snapshot().receipts.length;

      const result = await drainOutbox(dir, target);

      expect(result).toMatchObject({ pushed: 0, skipped: 1, deferred: false });
      expect(readOutboxDeadLetters(dir)).toEqual([
        expect.objectContaining({ seq: 1, method: "invokeMemoryAdd", errorKind: "permanent" })
      ]);
      expect(target.snapshot().approvals).toHaveLength(approvalsBefore);
      expect(target.snapshot().receipts).toHaveLength(receiptsBefore);
      expect(memoriesWithSubject(target, `policy-${mode}`)).toEqual([]);
    }
  );
});

describe("drainOutbox replay error classification", () => {
  class ThrowingStore extends InMemoryHubStore {
    constructor(private readonly failure: () => unknown) {
      super(createDemoDataset());
    }

    override appendReceipt(receipt: Parameters<InMemoryHubStore["appendReceipt"]>[0]): ReturnType<InMemoryHubStore["appendReceipt"]> {
      if (receipt.toolName === "hub.classified") throw this.failure();
      return super.appendReceipt(receipt);
    }
  }

  it.each([
    ["TypeError('fetch failed') with an ECONNREFUSED cause", () => fetchFailed("ECONNREFUSED")],
    ["an ENOTFOUND code", () => Object.assign(new Error("getaddrinfo ENOTFOUND host"), { code: "ENOTFOUND" })],
    ["an EAI_AGAIN code", () => Object.assign(new Error("lookup failed"), { code: "EAI_AGAIN" })],
    ["an ECONNREFUSED message", () => new Error("connect ECONNREFUSED 10.0.0.1:5432")],
    ["a socket hang up", () => new Error("socket hang up")],
    ["a 503", () => new Error("supabase 503 Service Unavailable")]
  ])("retries %s", async (_label, failure) => {
    appendOutboxRecord(dir, "appendReceipt", [receiptRecord("hub.classified")]);

    const result = await drainOutbox(dir, new ThrowingStore(failure));

    expect(result.deferred).toBe(true);
    expect(readOutboxDeadLetters(dir)).toEqual([]);
    expect(readOutboxRetryState(dir).entries).toMatchObject([
      { seq: 1, classification: "replay-retryable", attempts: 1 }
    ]);
  });

  it.each([
    ["a validation error", () => new Error("receipt status is not a valid enum member")],
    ["an explicit permanent marker", () => Object.assign(new Error("fetch failed"), { permanent: true })],
    ["a check-constraint violation", () => new Error("violates check constraint \"receipts_status_check\"")],
    // The network classification must not widen into unique violations: an unverified 23505 is
    // not proof the write applied, so it stays on the conservative permanent path.
    ["a unique violation (SQLSTATE 23505)", () => Object.assign(
      new Error('duplicate key value violates unique constraint "tool_call_receipts_pkey"'),
      { code: "23505" }
    )]
  ])("dead-letters %s immediately", async (_label, failure) => {
    appendOutboxRecord(dir, "appendReceipt", [receiptRecord("hub.classified")]);

    const result = await drainOutbox(dir, new ThrowingStore(failure));

    expect(result).toMatchObject({ deferred: false, skipped: 1 });
    expect(readOutboxDeadLetters(dir)).toEqual([
      expect.objectContaining({ seq: 1, errorKind: "permanent" })
    ]);
  });

  it("bounds a non-memory record's network retries by the shared attempt budget", async () => {
    // The classification is method-agnostic and not behind SERAI_CLI_MIRROR_FIRST_WRITES: a
    // plain receipt replay retries a transport failure, then quarantines once the budget is spent.
    appendOutboxRecord(dir, "appendReceipt", [receiptRecord("hub.classified")]);
    const target = new ThrowingStore(() => fetchFailed("ENOTFOUND"));

    for (let attempt = 1; attempt < 5; attempt += 1) {
      const deferred = await drainOutbox(dir, target);
      expect(deferred.deferred).toBe(true);
      expect(readOutboxDeadLetters(dir)).toEqual([]);
      expect(readOutboxRetryState(dir).entries).toMatchObject([
        { seq: 1, method: "appendReceipt", classification: "replay-retryable", attempts: attempt }
      ]);
    }

    const exhausted = await drainOutbox(dir, target);

    expect(exhausted).toMatchObject({ deferred: false, pushed: 0, skipped: 1 });
    expect(readOutboxDeadLetters(dir)).toEqual([
      expect.objectContaining({
        seq: 1,
        method: "appendReceipt",
        errorKind: "attempts-exhausted",
        error: expect.stringContaining("gave up after 5 attempts")
      })
    ]);
    expect(readOutboxRetryState(dir).entries).toEqual([]);
  });
});
