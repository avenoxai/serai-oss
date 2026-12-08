import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SupabaseClient } from "@supabase/supabase-js";
import { createEmptyDataset, InMemoryHubStore, JsonlHubStore } from "../src/store.js";
import { SqliteHubStore } from "../src/store/sqlite.js";
import { SupabaseHubStore } from "../src/supabase-store.js";
import { createReceipt } from "../src/receipt.js";
import { approvalLifetimeState, createApprovalPlan } from "../src/approvals.js";
import { createSkillAttributionEvent } from "../src/skill-attribution.js";
import { createSkillCandidate } from "../src/skills.js";
import type { ApprovalRequest, FactRecord, SkillAttributionEvent, ToolCallReceipt } from "../src/types.js";
import { createIsolatedLiveScope, createSupabaseTestClient, hasDisposableSupabaseEnv, type LiveSupabaseScope } from "./helpers/live-supabase.js";

// The four HubStore backends — InMemory, JSONL, SQLite, and the independently implemented
// Supabase store — already share a *type* contract (contracts-conformance.test.ts)
// and a *receipt hash-chain* contract (receipt-chain-parity.test.ts, two backends). But the
// audit's worry is sharper: "methods can diverge by BEHAVIOR while still type-checking."
// This suite pins behavioral parity for the higher-level mutators that carry real in-core logic
// — memory supersession, fact upsert-by-id, receipt chaining across scopes — across ALL FOUR
// backends at once, plus the JSONL-only durability invariant (a ledger replay must re-derive the
// same state). It asserts STRUCTURE (sequence, linkage, live/retired counts, upserted values),
// not random uuids/timestamps, so it never rots on a legitimate field addition while any drift
// between the implementations fails loudly. By default no database is touched: the Supabase client
// is a fake whose async persistence queue is absorbed. When a disposable local Supabase env is
// present, the same structural assertions also run against a real Supabase client.

// Offline SupabaseHubStore: a Proxy query builder makes every PostgREST method a chainable no-op
// and resolves awaits to an empty result, so the enqueue'd persistence chain can run (and swallow)
// without a network while the synchronous append/record math executes against the real dataset.
function makeOfflineSupabaseStore(dataset: ReturnType<typeof createEmptyDataset>): SupabaseHubStore {
  function makeBuilder(): Record<string, unknown> {
    let single = false;
    const base: Record<string, unknown> = {
      maybeSingle: () => {
        single = true;
        return proxy;
      },
      then: (onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) =>
        Promise.resolve({ data: single ? null : [], error: null }).then(onFulfilled, onRejected)
    };
    const proxy: Record<string, unknown> = new Proxy(base, {
      get(target, prop, receiver) {
        if (prop in target) return Reflect.get(target, prop, receiver);
        // select / eq / is / order / limit / range / upsert / insert / update / delete / … —
        // every other builder method is a chainable no-op that returns the same builder.
        return () => proxy;
      }
    });
    return proxy;
  }
  return new SupabaseHubStore(dataset, {
    url: "http://127.0.0.1:1",
    serviceRoleKey: ["sk", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("-"),
    client: { from: () => makeBuilder() } as unknown as SupabaseClient
  });
}

const STATIC_SCOPE = {
  workspaceId: "ws-parity",
  projectId: "proj-parity",
  actorId: "actor-parity",
  sessionId: "sess-parity"
} as const;

const MEMORY_KEY = { namespace: "project.fact", subject: "Parity probe" } as const;
let factA = "11111111-1111-4111-8111-111111111111";
let factB = "22222222-2222-4222-8222-222222222222";

// recordMemory is a concrete-class orchestrator method, not part of the carved HubStore interface,
// so the structural slice we actually exercise is pinned here — every backend must satisfy it.
type ParityStore = Pick<InMemoryHubStore, "recordMemory" | "appendFact" | "appendReceipt" | "appendSkillAttributionEvent" | "appendApproval" | "consumeApproval" | "reserveApprovalConsumption" | "snapshot">;

interface Backend {
  name: string;
  durable: boolean;
  make: () => ParityStore;
}

let tempDir: string;
let jsonlSeq = 0;
let liveScope: LiveSupabaseScope | undefined;
let randomSessionId: string = STATIC_SCOPE.sessionId;
let receiptIds = Array.from({ length: 7 }, (_, index) => `00000000-0000-4000-8000-0000000000${String(index + 1).padStart(2, "0")}`);
const liveStores = new Set<SupabaseHubStore>();
const sqliteStores = new Set<SqliteHubStore>();

function scope() {
  return liveScope
    ? {
        workspaceId: liveScope.workspaceId,
        projectId: liveScope.projectId,
        actorId: liveScope.actorId,
        sessionId: randomSessionId
      }
    : STATIC_SCOPE;
}

function makeLiveSupabaseStore(): SupabaseHubStore {
  const store = new SupabaseHubStore(createEmptyDataset(), { client: createSupabaseTestClient() });
  liveStores.add(store);
  return store;
}

function backends(): Backend[] {
  const entries: Backend[] = [
    { name: "InMemoryHubStore", durable: false, make: () => new InMemoryHubStore(createEmptyDataset()) },
    {
      name: "JsonlHubStore",
      durable: true,
      make: () => new JsonlHubStore(createEmptyDataset(), join(tempDir, `store-${jsonlSeq++}.jsonl`))
    },
    {
      name: "SqliteHubStore",
      durable: true,
      make: () => {
        const store = new SqliteHubStore(createEmptyDataset(), join(tempDir, `store-${jsonlSeq++}.sqlite`));
        sqliteStores.add(store);
        return store;
      }
    },
    { name: "SupabaseHubStore (offline)", durable: false, make: () => makeOfflineSupabaseStore(createEmptyDataset()) }
  ];
  if (hasDisposableSupabaseEnv()) {
    entries.push({ name: "SupabaseHubStore (live)", durable: true, make: () => makeLiveSupabaseStore() });
  }
  return entries;
}

function makeFact(id: string, value: string): FactRecord {
  return {
    id,
    workspaceId: scope().workspaceId,
    projectId: scope().projectId,
    scope: "project",
    entityType: "parity",
    entityId: "entity-parity",
    predicate: "has_value",
    value,
    source: "agent",
    confidence: 0.8,
    createdAt: new Date().toISOString()
  };
}

// A normalized, id/hash/timestamp-free projection of the supersession behavior so cross-backend
// equality compares STRUCTURE, not the random uuids/hashes each backend independently mints.
function memoryBehavior(store: ParityStore) {
  const first = store.recordMemory({ ...scope(), ...MEMORY_KEY, content: "first value", confidence: 0.9 });
  const second = store.recordMemory({ ...scope(), ...MEMORY_KEY, content: "second value", confidence: 0.9 });
  const mine = store.snapshot().memories.filter((memory) => memory.subject === MEMORY_KEY.subject);
  const supersededMeta = second.receipt.metadata?.supersededIds as string[] | undefined;
  return {
    secondSupersedesFirst: second.memory.supersedes?.includes(first.memory.id) ?? false,
    firstReceiptSequence: first.receipt.sequence,
    secondReceiptSequence: second.receipt.sequence,
    secondReceiptChainsToFirst: second.receipt.previousReceiptHash === first.receipt.receiptHash,
    receiptRecordsSupersededId: supersededMeta?.includes(first.memory.id) ?? false,
    liveCount: mine.filter((memory) => !memory.invalidAt).length,
    retiredCount: mine.filter((memory) => memory.invalidAt).length,
    totalCount: mine.length
  };
}

function factState(store: ParityStore): Array<{ id: string; value: string; retired: boolean }> {
  store.appendFact(makeFact(factA, "v1"));
  store.appendFact(makeFact(factA, "v2")); // same id → upsert in place, not a second row
  // factB has a different id but the SAME (entityType, entityId, predicate) triple as makeFact,
  // so on append it supersedes the live factA: A is retired (invalidAt) and B becomes the survivor.
  store.appendFact(makeFact(factB, "v3"));
  return store
    .snapshot()
    .facts.filter((fact) => fact.entityType === "parity")
    .map((fact) => ({ id: fact.id, value: fact.value, retired: Boolean(fact.invalidAt) }))
    .sort((left, right) => (left.id === factA ? -1 : right.id === factA ? 1 : left.id.localeCompare(right.id)));
}

// A receipt sequence spanning five distinct ledger scopes (a 3-deep chain plus project/global and
// session/sessionless siblings). Explicit ids + identical inputs make the resulting hash chain
// byte-identical across backends.
function buildReceipt(index: number, spec: { workspaceId: string; projectId?: string; sessionId?: string; actorId?: string }): ToolCallReceipt {
  return createReceipt({
    id: receiptIds[index - 1] ?? randomUUID(),
    workspaceId: spec.workspaceId,
    projectId: spec.projectId,
    actorId: spec.actorId ?? scope().actorId,
    sessionId: spec.sessionId,
    toolName: `hub.parity_probe_${index}`,
    riskLevel: "write",
    status: "executed",
    input: { index }
  });
}

function receiptSequence(): ToolCallReceipt[] {
  const current = scope();
  return [
    buildReceipt(1, { workspaceId: current.workspaceId, projectId: current.projectId, sessionId: "sess-1" }),
    buildReceipt(2, { workspaceId: current.workspaceId, projectId: current.projectId, sessionId: "sess-1" }),
    buildReceipt(3, { workspaceId: current.workspaceId, projectId: current.projectId, sessionId: "sess-1" }),
    buildReceipt(4, { workspaceId: current.workspaceId, projectId: current.projectId }),
    buildReceipt(5, { workspaceId: current.workspaceId, sessionId: "sess-1" }),
    buildReceipt(6, { workspaceId: current.workspaceId }),
    buildReceipt(7, { workspaceId: current.workspaceId, projectId: current.projectId, sessionId: "sess-2" })
  ];
}

function chainShape(store: ParityStore) {
  return receiptSequence().map((receipt) => {
    const appended = store.appendReceipt(receipt);
    return {
      id: appended.id,
      sequence: appended.sequence,
      previousReceiptHash: appended.previousReceiptHash,
      receiptHash: appended.receiptHash
    };
  });
}

function makeSkillAttributionEvent(metadata: Record<string, unknown>, skillId = "skill-parity-attribution"): SkillAttributionEvent {
  return createSkillAttributionEvent({
    workspaceId: scope().workspaceId,
    projectId: scope().projectId,
    skillId,
    eventKind: "load",
    evidenceClass: "hook_observed_load",
    sourceKind: "hook_event",
    polarity: "neutral",
    confidence: 1,
    sessionId: scope().sessionId,
    sourceEventId: "event-parity-attribution",
    occurredAt: "2026-06-10T12:00:00.000Z",
    metadata
  });
}

it("requires a disposable Supabase environment for durable release evidence", () => {
  if (process.env.SERAI_REQUIRE_DISPOSABLE_SUPABASE !== "1") return;
  expect(hasDisposableSupabaseEnv()).toBe(true);
});

describe("store behavioral parity across backends", () => {
  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "serai-store-parity-"));
    jsonlSeq = 0;
    randomSessionId = randomUUID();
    factA = hasDisposableSupabaseEnv() ? randomUUID() : "11111111-1111-4111-8111-111111111111";
    factB = hasDisposableSupabaseEnv() ? randomUUID() : "22222222-2222-4222-8222-222222222222";
    receiptIds = Array.from({ length: 7 }, (_, index) =>
      hasDisposableSupabaseEnv()
        ? randomUUID()
        : `00000000-0000-4000-8000-0000000000${String(index + 1).padStart(2, "0")}`
    );
    liveStores.clear();
    sqliteStores.clear();
    liveScope = hasDisposableSupabaseEnv() ? await createIsolatedLiveScope() : undefined;
    // Deterministic time: createMemoryRecord/createReceipt stamp new Date(); a fixed clock keeps
    // the only remaining cross-backend nondeterminism the random uuids, which the projections drop.
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-10T12:00:00.000Z"));
  });
  afterEach(async () => {
    vi.useRealTimers();
    try {
      for (const store of sqliteStores) store.close();
      for (const store of liveStores) {
        await store.flush();
      }
    } finally {
      await liveScope?.cleanup();
      liveScope = undefined;
      liveStores.clear();
      sqliteStores.clear();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  describe("consumeApproval refuses non-approved or expired approvals", () => {
    function approvalFixture(patch: Partial<ApprovalRequest> = {}): ApprovalRequest {
      return {
        ...createApprovalPlan({
          ...scope(), surface: "codex", toolName: "parity.consume", riskLevel: "write", reason: "Consumption parity"
        }).approval,
        status: "approved", expiresAt: "2026-06-10T12:10:00.000Z", requestReceiptId: undefined, ...patch
      };
    }

    function consumptionReceipt(store: ParityStore, approval: ApprovalRequest): ToolCallReceipt {
      return store.appendReceipt(createReceipt({
        ...scope(), toolName: approval.toolName, riskLevel: "write", status: "planned", approvalId: approval.id, input: {}
      }));
    }

    const refusals: Array<{ label: string; patch: Partial<ApprovalRequest> }> = [
      { label: "pending human request", patch: { status: "pending" } },
      { label: "rejected request", patch: { status: "rejected" } },
      { label: "expired status", patch: { status: "expired" } },
      { label: "past TTL", patch: { expiresAt: "2026-06-10T11:59:59.999Z" } },
      { label: "TTL boundary", patch: { expiresAt: "2026-06-10T12:00:00.000Z" } },
      { label: "malformed TTL", patch: { expiresAt: "not-a-date" } },
      { label: "malformed host ticket", patch: { status: "pending", metadata: { hostExecutionTicket: "invalid" } } },
      { label: "elapsed gate grant", patch: { expiresAt: "2026-06-10T13:00:00.000Z", decidedAt: "2026-06-10T11:55:00.000Z", metadata: { lifetime: { kind: "gate", grantTtlMinutes: 5 } } } },
      { label: "elapsed grant without wait deadline", patch: { expiresAt: undefined, decidedAt: "2026-06-10T11:55:00.000Z", metadata: { lifetime: { kind: "gate", grantTtlMinutes: 5 } } } },
      { label: "invalid grant decision time", patch: { expiresAt: "2026-06-10T13:00:00.000Z", decidedAt: "not-a-date", metadata: { lifetime: { kind: "gate", grantTtlMinutes: 5 } } } }
    ];
    it.each(backends().flatMap((backend) => refusals.map((entry) => ({ ...backend, ...entry }))))(
      "$name refuses $label without changing the approval row", ({ make, patch }) => {
        const store = make();
        const approval = store.appendApproval(approvalFixture(patch));
        const receipt = consumptionReceipt(store, approval);
        expect(store.snapshot().receipts.some((row) => row.id === receipt.id)).toBe(true);
        const before = JSON.stringify(store.snapshot().approvals);
        const batch = store instanceof SupabaseHubStore ? store.beginTrackedWriteBatch() : undefined;
        expect(store.consumeApproval(approval.id, receipt.id)).toBeUndefined();
        expect(JSON.stringify(store.snapshot().approvals)).toBe(before);
        if (store instanceof SupabaseHubStore) {
          expect(store.sealTrackedWriteBatch(batch)).toBe(true);
          expect(store.consumeTrackedWriteBatch(batch)).toEqual({ outcomes: [] });
        }
      }
    );

    it.each(backends())("$name consumes a future approval and refuses a second owner", ({ make }) => {
      const store = make();
      const approval = store.appendApproval(approvalFixture());
      const receipt = consumptionReceipt(store, approval);
      expect(store.consumeApproval(approval.id, receipt.id)).toMatchObject({
        consumedReceiptId: receipt.id, consumptionReservationId: receipt.id, consumedAt: new Date().toISOString()
      });
      const foreignReceipt = consumptionReceipt(store, approval);
      const before = JSON.stringify(store.snapshot().approvals);
      expect(store.consumeApproval(approval.id, foreignReceipt.id)).toBeUndefined();
      expect(JSON.stringify(store.snapshot().approvals)).toBe(before);
    });

    it.each(backends())("$name consumes a pending host transport ticket", ({ make }) => {
      const store = make();
      const approval = store.appendApproval(approvalFixture({ status: "pending", metadata: { hostExecutionTicket: {} } }));
      const receipt = consumptionReceipt(store, approval);
      expect(store.consumeApproval(approval.id, receipt.id)?.consumedReceiptId).toBe(receipt.id);
    });

    it.each(backends())("$name finalizes its own reservation after expiry", async ({ make }) => {
      const store = make();
      const reservationId = randomUUID();
      const reservedAt = new Date().toISOString();
      // Offline Supabase starts from a hydrated RPC reservation; the local stores
      // create the equivalent reservation through their real public method.
      const approval = store.appendApproval(approvalFixture(store instanceof SupabaseHubStore
        ? { consumptionReservationId: reservationId, consumedAt: reservedAt }
        : {}));
      if (!(store instanceof SupabaseHubStore)) {
        expect(await store.reserveApprovalConsumption(approval.id, reservationId)).toBeDefined();
      }
      store.appendReceipt(createReceipt({
        ...scope(), id: reservationId, toolName: approval.toolName, riskLevel: "write", status: "planned", approvalId: approval.id, input: {}
      }));
      vi.setSystemTime(new Date("2026-06-10T12:10:00.001Z"));
      const finalized = store.consumeApproval(approval.id, reservationId);
      expect(finalized).toMatchObject({ consumedReceiptId: reservationId, consumptionReservationId: reservationId });
      if (store instanceof SupabaseHubStore) expect(finalized?.consumedAt).toBe(reservedAt);
    });

    it.each(backends())("$name finalizes its own reservation after the grant lapses", async ({ make }) => {
      const store = make();
      const reservationId = randomUUID();
      const reservedAt = new Date().toISOString();
      const approval = store.appendApproval(approvalFixture({
        requestedAt: "2026-06-10T11:55:00.000Z", decidedAt: "2026-06-10T11:56:00.000Z",
        metadata: { lifetime: { kind: "gate", grantTtlMinutes: 5 } },
        ...(store instanceof SupabaseHubStore ? { consumptionReservationId: reservationId, consumedAt: reservedAt } : {})
      }));
      if (!(store instanceof SupabaseHubStore)) {
        expect(await store.reserveApprovalConsumption(approval.id, reservationId)).toBeDefined();
      }
      store.appendReceipt(createReceipt({
        ...scope(), id: reservationId, toolName: approval.toolName, riskLevel: "write", status: "planned", approvalId: approval.id, input: {}
      }));
      vi.setSystemTime(new Date("2026-06-10T12:01:00.001Z"));
      expect(approvalLifetimeState(approval, Date.now())).toMatchObject({
        kind: "grant", deadline: "2026-06-10T12:01:00.000Z", expired: true
      });
      const finalized = store.consumeApproval(approval.id, reservationId);
      expect(finalized).toMatchObject({ consumedReceiptId: reservationId, consumptionReservationId: reservationId });
      if (store instanceof SupabaseHubStore) expect(finalized?.consumedAt).toBe(reservedAt);
    });

    it.each(backends()
      .flatMap((backend) => [
        { label: "backdated consumption", expiresAt: "2026-06-10T12:00:00.000Z", consumedAt: "2026-06-10T11:00:00.000Z" },
        { label: "future consumption", expiresAt: "2026-06-10T12:10:00.000Z", consumedAt: "2026-06-10T12:10:00.000Z" },
        { label: "invalid consumption time", expiresAt: "2026-06-10T12:10:00.000Z", consumedAt: "not-a-date" },
        { label: "invalid consumption time without a deadline", expiresAt: undefined, consumedAt: "not-a-date" }
      ].map((entry) => ({ ...backend, ...entry }))))(
      "$name refuses $label without extending authority", ({ make, expiresAt, consumedAt }) => {
        const store = make();
        const approval = store.appendApproval(approvalFixture({ expiresAt }));
        const receipt = consumptionReceipt(store, approval);
        const before = JSON.stringify(store.snapshot().approvals);
        const batch = store instanceof SupabaseHubStore ? store.beginTrackedWriteBatch() : undefined;
        expect(store.consumeApproval(approval.id, receipt.id, consumedAt)).toBeUndefined();
        expect(JSON.stringify(store.snapshot().approvals)).toBe(before);
        if (store instanceof SupabaseHubStore) {
          expect(store.sealTrackedWriteBatch(batch)).toBe(true);
          expect(store.consumeTrackedWriteBatch(batch)).toEqual({ outcomes: [] });
        }
      }
    );
  });

  describe("approval consumption journal replay", () => {
    it("keeps a historical JSONL consumption after the approval expires", () => {
      const journal = join(tempDir, "consumption-replay.jsonl");
      const store = new JsonlHubStore(createEmptyDataset(), journal);
      const approval = store.appendApproval({
        ...createApprovalPlan({ ...scope(), surface: "codex", toolName: "parity.consume", riskLevel: "write", reason: "Replay" }).approval,
        status: "approved", requestReceiptId: undefined, expiresAt: "2026-06-10T12:10:00.000Z",
        decidedAt: "2026-06-10T11:59:00.000Z", metadata: { lifetime: { kind: "gate", grantTtlMinutes: 5 } }
      });
      const receipt = store.appendReceipt(createReceipt({
        ...scope(), toolName: approval.toolName, riskLevel: "write", status: "planned", approvalId: approval.id, input: {}
      }));
      expect(store.consumeApproval(approval.id, receipt.id)?.consumedReceiptId).toBe(receipt.id);
      vi.setSystemTime(new Date("2026-06-10T13:00:00.000Z"));
      const replayed = new JsonlHubStore(createEmptyDataset(), journal);
      expect(replayed.snapshot().approvals.find((row) => row.id === approval.id)).toMatchObject({
        consumedReceiptId: receipt.id, consumptionReservationId: receipt.id, consumedAt: "2026-06-10T12:00:00.000Z"
      });
    });
  });

  describe("recordMemory supersession + receipt chaining", () => {
    it.each(backends())("$name retires the prior memory and chains the supersession receipt", ({ make }) => {
      const behavior = memoryBehavior(make());
      expect(behavior).toEqual({
        secondSupersedesFirst: true,
        firstReceiptSequence: 1,
        secondReceiptSequence: 2,
        secondReceiptChainsToFirst: true,
        receiptRecordsSupersededId: true,
        liveCount: 1,
        retiredCount: 1,
        totalCount: 2
      });
    });

    it("produces identical supersession behavior on every backend", () => {
      const all = backends();
      const reference = memoryBehavior(all[0]!.make());
      for (const backend of all.slice(1)) {
        expect(memoryBehavior(backend.make()), `${backend.name} diverged from ${all[0]!.name}`).toEqual(reference);
      }
    });
  });

  describe("appendFact supersession + upsert-by-id", () => {
    it.each(backends())("$name upserts by id and retires the prior triple on the new write", ({ make }) => {
      expect(factState(make())).toEqual([
        { id: factA, value: "v2", retired: true },
        { id: factB, value: "v3", retired: false }
      ]);
    });

    it("produces identical fact state on every backend", () => {
      const all = backends();
      const reference = factState(all[0]!.make());
      for (const backend of all.slice(1)) {
        expect(factState(backend.make()), `${backend.name} diverged from ${all[0]!.name}`).toEqual(reference);
      }
    });
  });

  describe("appendSkillAttributionEvent idempotency", () => {
    it.each(backends())(
      "$name treats a repeated canonical source as the same immutable event",
      async ({ name, make }) => {
        const store = make();
        const skillId = name === "SupabaseHubStore (live)" ? randomUUID() : "skill-parity-attribution";
        if (name === "SupabaseHubStore (live)") {
          const liveStore = store as SupabaseHubStore;
          liveStore.appendSkillCandidate(createSkillCandidate({
            id: skillId,
            workspaceId: scope().workspaceId,
            projectId: scope().projectId,
            actorId: scope().actorId,
            name: `Parity attribution ${skillId}`,
            description: "Disposable live-store attribution parity fixture.",
            triggerReason: "Prove append, flush, and refresh behavior against the durable store."
          }));
          await liveStore.flush();
        }

        const first = makeSkillAttributionEvent({ phase: "first" }, skillId);
        const replay = { ...first, metadata: { phase: "replayed-with-richer-context" } };
        const hydratedReplay = {
          ...replay,
          id: "11111111-1111-4111-8111-111111111111"
        };

        expect(store.appendSkillAttributionEvent(first)).toEqual(first);
        expect(store.appendSkillAttributionEvent(replay)).toEqual(first);
        expect(store.appendSkillAttributionEvent(hydratedReplay)).toEqual(first);
        expect(store.snapshot().skillAttributionEvents.filter((event) => event.id === first.id)).toEqual([first]);
        expect(store.snapshot().skillAttributionEvents).toHaveLength(1);

        if (name === "SupabaseHubStore (live)") {
          const liveStore = store as SupabaseHubStore;
          await liveStore.flush();
          const client = createSupabaseTestClient();
          const durable = await client
            .from("skill_attribution_events")
            .select("id,source_hash")
            .eq("workspace_id", scope().workspaceId)
            .eq("source_hash", first.sourceHash);
          expect(durable.error).toBeNull();
          expect(durable.data).toHaveLength(1);

          const refreshed = makeLiveSupabaseStore();
          await refreshed.refresh(
            { workspaceId: scope().workspaceId, projectId: scope().projectId },
            { sections: ["skills", "skillUsage"] }
          );
          expect(
            refreshed.snapshot().skillAttributionEvents.filter(
              (event) => event.sourceHash === first.sourceHash
            )
          ).toHaveLength(1);
        }
      }
    );

    it("still rejects a same-id event whose canonical source hash differs", () => {
      const store = new InMemoryHubStore(createEmptyDataset());
      const first = makeSkillAttributionEvent({ phase: "first" });
      store.appendSkillAttributionEvent(first);

      expect(() => store.appendSkillAttributionEvent({ ...first, sourceHash: "different-source" }))
        .toThrow(/already exists and cannot be mutated/);
    });

    it("does not append a second JSONL record for a canonical replay", () => {
      const file = join(tempDir, "skill-attribution-idempotency.jsonl");
      const store = new JsonlHubStore(createEmptyDataset(), file);
      const first = makeSkillAttributionEvent({ phase: "first" });
      store.appendSkillAttributionEvent(first);
      store.appendSkillAttributionEvent({ ...first, metadata: { phase: "replayed-with-richer-context" } });

      const records = readFileSync(file, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { type?: string });
      expect(records.filter((record) => record.type === "skill_attribution_event")).toHaveLength(1);
    });
  });

  describe("receipt hash chain", () => {
    it("is byte-identical across InMemory, JSONL, SQLite, and Supabase for the same input sequence", () => {
      const all = backends();
      const reference = chainShape(all[0]!.make());

      // The fixture is non-trivial: five ledgers, the longest a 3-deep chain.
      expect(reference).toHaveLength(7);
      expect(reference.every((row) => Boolean(row.receiptHash))).toBe(true);
      expect(reference.filter((row) => row.previousReceiptHash === undefined).length).toBe(5);

      for (const backend of all.slice(1)) {
        expect(chainShape(backend.make()), `${backend.name} diverged from ${all[0]!.name}`).toEqual(reference);
      }
    });
  });

  describe("JsonlHubStore durability", () => {
    function chainForSession(store: ParityStore) {
      return store
        .snapshot()
        .receipts.filter((receipt) => receipt.sessionId === scope().sessionId)
        .sort((left, right) => (left.sequence ?? 0) - (right.sequence ?? 0))
        .map((receipt) => ({
          sequence: receipt.sequence,
          previousReceiptHash: receipt.previousReceiptHash,
          receiptHash: receipt.receiptHash
        }));
    }

    it("replays memory supersession + the receipt chain deterministically across a reopen", () => {
      const file = join(tempDir, "durable.jsonl");

      const writer = new JsonlHubStore(createEmptyDataset(), file);
      const live = writer.recordMemory({ ...scope(), ...MEMORY_KEY, content: "first value", confidence: 0.9 });
      writer.recordMemory({ ...scope(), ...MEMORY_KEY, content: "second value", confidence: 0.9 });

      // Two fresh stores over the SAME ledger file each replay every appended event from scratch.
      const reopened = new JsonlHubStore(createEmptyDataset(), file);
      const reopenedAgain = new JsonlHubStore(createEmptyDataset(), file);

      // Supersession is re-DERIVED on replay (the single chokepoint runs again), not persisted as a
      // side fact: exactly one live memory survives, the prior is retired, and the survivor is the
      // second write still carrying the supersedes link to the (persisted, stable) first id.
      const memories = reopened.snapshot().memories.filter((memory) => memory.subject === MEMORY_KEY.subject);
      expect(memories.filter((memory) => !memory.invalidAt)).toHaveLength(1);
      expect(memories.filter((memory) => memory.invalidAt)).toHaveLength(1);
      const survivor = memories.find((memory) => !memory.invalidAt);
      expect(survivor?.content).toBe("second value");
      expect(survivor?.supersedes).toContain(live.memory.id);

      // The receipt chain is internally consistent after replay: contiguous sequence, every hash
      // present, and each link points at its predecessor's hash.
      const chain = chainForSession(reopened);
      expect(chain.map((row) => row.sequence)).toEqual([1, 2]);
      expect(chain.every((row) => Boolean(row.receiptHash))).toBe(true);
      expect(chain[0]!.previousReceiptHash).toBeUndefined();
      expect(chain[1]!.previousReceiptHash).toBe(chain[0]!.receiptHash);

      // Replay is deterministic: a second reopen of the same file reproduces byte-identical
      // hashes + memory state — the ledger, not transient in-memory order, is the source of truth.
      expect(chainForSession(reopenedAgain)).toEqual(chain);
      const survivorAgain = reopenedAgain
        .snapshot()
        .memories.find((memory) => memory.subject === MEMORY_KEY.subject && !memory.invalidAt);
      expect(survivorAgain?.id).toBe(survivor?.id);
      expect(survivorAgain?.supersedes).toEqual(survivor?.supersedes);
    });
  });
});
