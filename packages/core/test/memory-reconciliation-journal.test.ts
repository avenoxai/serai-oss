import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createDemoDataset } from "../src/fixtures.js";
import { sha256 } from "../src/receipt.js";
import { JsonlHubStore, SqliteHubStore } from "../src/store.js";
import type {
  MemoryRecord,
  ReconcileMemoryResult,
  ReconcileMemoryProposal,
  ReconcileMemoryTrustedBinding,
  ToolInvocationOutboxRecord
} from "../src/types.js";

function fixture(filePath: string) {
  const dataset = createDemoDataset();
  dataset.memories = [];
  dataset.resourceMarkings = dataset.resourceMarkings.filter((item) => item.resourceKind !== "memory");
  const receiptId = dataset.receipts.find((receipt) => receipt.status === "executed")!.id;
  const proposal: ReconcileMemoryProposal = {
    operation: "ADD",
    candidate: {
      namespace: "g02.journal",
      subject: "single event",
      content: "One JSONL reconciliation event replays the complete memory unit.",
      source: "agent",
      confidence: 0.9,
      audience: { audience: "seat-private", seatOwnerId: "user_avenox" }
    },
    priors: [],
    sourceReceiptIds: [receiptId],
    rationale: "Prove atomic journal replay."
  };
  const saga: ToolInvocationOutboxRecord = {
    id: "g02-journal-saga",
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    actorId: "agent_codex",
    toolName: "hub.record_memory",
    provider: "native",
    inputHash: sha256(proposal),
    inputPayload: proposal as unknown as Record<string, unknown>,
    idempotent: true,
    finalReceiptId: "g02-journal-final",
    providerIdempotencyKey: "g02-journal-key",
    state: "pending_effect",
    attemptCount: 1,
    createdAt: "2026-09-12T12:00:00.000Z",
    updatedAt: "2026-09-12T12:00:00.000Z"
  };
  const binding: ReconcileMemoryTrustedBinding = {
    sagaId: saga.id,
    invocationId: saga.id,
    workspaceId: saga.workspaceId,
    projectId: saga.projectId,
    actorId: saga.actorId,
    finalReceiptId: saga.finalReceiptId,
    inputHash: saga.inputHash,
    idempotencyKey: saga.providerIdempotencyKey!
  };
  return { dataset, proposal, saga, binding, store: new JsonlHubStore(dataset, filePath) };
}

describe("memory reconciliation JSONL journal", () => {
  let directory: string;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-12T12:00:00.000Z"));
    directory = mkdtempSync(join(tmpdir(), "serai-g02-journal-"));
  });

  afterEach(() => {
    vi.useRealTimers();
    rmSync(directory, { recursive: true, force: true });
  });

  it("writes one composite reconciliation event and replays the complete unit", () => {
    const filePath = join(directory, "store.jsonl");
    const { store, proposal, saga, binding } = fixture(filePath);
    store.appendToolInvocationOutboxRecord(saga);
    const applied = store.reconcileMemory(proposal, binding);
    if (applied.status !== "applied") throw new Error("expected applied result");

    const events = readFileSync(filePath, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    expect(events.filter((event) => event.type === "memory_reconciliation")).toHaveLength(1);

    const reopenedSeed = createDemoDataset();
    reopenedSeed.memories = [];
    reopenedSeed.resourceMarkings = reopenedSeed.resourceMarkings.filter((item) => item.resourceKind !== "memory");
    const reopened = new JsonlHubStore(reopenedSeed, filePath);
    expect(reopened.snapshot().memories).toContainEqual(applied.memory);
    expect(reopened.snapshot().resourceMarkings).toContainEqual(applied.marking);
    expect(reopened.snapshot().toolInvocationOutbox?.find((item) => item.id === saga.id)).toMatchObject({
      state: "effect_observed",
      resultEnvelope: { disposition: "effect_applied" }
    });
  });

  it("ignores a torn tail without partially replaying another reconciliation", () => {
    const filePath = join(directory, "store.jsonl");
    const { store, proposal, saga, binding } = fixture(filePath);
    store.appendToolInvocationOutboxRecord(saga);
    const applied = store.reconcileMemory(proposal, binding);
    if (applied.status !== "applied") throw new Error("expected applied result");
    appendFileSync(filePath, '{"type":"memory_reconciliation","result":');

    const reopenedSeed = createDemoDataset();
    reopenedSeed.memories = [];
    reopenedSeed.resourceMarkings = reopenedSeed.resourceMarkings.filter((item) => item.resourceKind !== "memory");
    const reopened = new JsonlHubStore(reopenedSeed, filePath);
    expect(reopened.snapshot().memories.filter((item) => item.id === applied.memory.id)).toHaveLength(1);
    expect(reopened.snapshot().resourceMarkings.filter((item) => item.resourceId === applied.memory.id)).toHaveLength(1);
  });

  it("rolls back the live projection when the authoritative JSONL append fails", () => {
    const filePath = join(directory, "store.jsonl");
    const { store, proposal, saga, binding } = fixture(filePath);
    store.appendToolInvocationOutboxRecord(saga);
    const before = structuredClone({
      memories: store.snapshot().memories,
      markings: store.snapshot().resourceMarkings,
      sagas: store.snapshot().toolInvocationOutbox
    });
    const savedJournalPath = `${filePath}.saved`;
    renameSync(filePath, savedJournalPath);
    mkdirSync(filePath);

    expect(() => store.reconcileMemory(proposal, binding)).toThrow(/EISDIR|illegal operation on a directory/i);
    expect({
      memories: store.snapshot().memories,
      markings: store.snapshot().resourceMarkings,
      sagas: store.snapshot().toolInvocationOutbox
    }).toEqual(before);

    rmSync(filePath, { recursive: true });
    renameSync(savedJournalPath, filePath);
    const reopenedSeed = createDemoDataset();
    reopenedSeed.memories = [];
    reopenedSeed.resourceMarkings = reopenedSeed.resourceMarkings.filter((item) => item.resourceKind !== "memory");
    const reopened = new JsonlHubStore(reopenedSeed, filePath);
    expect(reopened.snapshot().memories).toEqual([]);
    expect(reopened.snapshot().resourceMarkings.filter((item) => item.resourceKind === "memory")).toEqual([]);
    const reopenedSaga = reopened.snapshot().toolInvocationOutbox?.find((item) => item.id === saga.id);
    expect(reopenedSaga).toMatchObject({ state: "pending_effect" });
    expect(reopenedSaga?.resultEnvelope).toBeUndefined();
  });

  it("commits the composite event inside SQLite's real transaction and replays it", () => {
    const preparation = fixture(join(directory, "unused.jsonl"));
    const databasePath = join(directory, "store.sqlite");
    const store = new SqliteHubStore(preparation.dataset, databasePath, { createIfMissing: true });
    store.appendToolInvocationOutboxRecord(preparation.saga);
    const applied = store.reconcileMemory(preparation.proposal, preparation.binding);
    if (applied.status !== "applied") throw new Error("expected applied result");
    store.close();

    const reopenedSeed = createDemoDataset();
    reopenedSeed.memories = [];
    reopenedSeed.resourceMarkings = reopenedSeed.resourceMarkings.filter((item) => item.resourceKind !== "memory");
    const reopened = new SqliteHubStore(reopenedSeed, databasePath, { createIfMissing: false });
    expect(reopened.snapshot().memories).toContainEqual(applied.memory);
    expect(reopened.snapshot().resourceMarkings).toContainEqual(applied.marking);
    expect(reopened.snapshot().toolInvocationOutbox?.find((item) => item.id === preparation.saga.id)).toMatchObject({
      state: "effect_observed"
    });
    reopened.close();
  });

  it.each(["jsonl", "sqlite"] as const)("replays %s ADD comparison priors without implicit same-subject retirement", (backend) => {
    const filePath = join(directory, `comparisons.${backend}`);
    const preparation = fixture(filePath);
    const seed = structuredClone(preparation.dataset);
    const store = backend === "jsonl"
      ? new JsonlHubStore(structuredClone(seed), filePath)
      : new SqliteHubStore(structuredClone(seed), filePath, { createIfMissing: true });
    const apply = (proposal: ReconcileMemoryProposal, key: string) => {
      const saga: ToolInvocationOutboxRecord = {
        ...preparation.saga,
        id: key,
        finalReceiptId: `${key}-final`,
        providerIdempotencyKey: key,
        inputHash: sha256(proposal),
        inputPayload: proposal as unknown as Record<string, unknown>
      };
      const binding = {
        ...preparation.binding,
        sagaId: saga.id,
        invocationId: saga.id,
        finalReceiptId: saga.finalReceiptId,
        idempotencyKey: key,
        inputHash: saga.inputHash
      };
      store.appendToolInvocationOutboxRecord(saga);
      const result = store.reconcileMemory(proposal, binding);
      if (result.status !== "applied") throw new Error("expected applied comparison ADD");
      return { result, binding };
    };
    const relations = ["contradictory", "unrelated", "uncertain"] as const;
    let added: {
      result: Extract<ReconcileMemoryResult, { status: "applied" }>;
      binding: ReconcileMemoryTrustedBinding;
    };
    let priorRows: MemoryRecord[];
    try {
      const priors = relations.map((relation) => {
        const { result } = apply(preparation.proposal, `prior-${relation}`);
        return { id: result.memory.id, expectedRevision: 1, relation };
      });
      priorRows = structuredClone(store.snapshot().memories);
      added = apply({ ...preparation.proposal, priors }, "comparison-add");
      expect(added.result.retired).toEqual([]);
      expect(added.result.memory.supersedes ?? []).toEqual([]);
      expect(store.snapshot().memories).toEqual([...priorRows, added.result.memory]);
    } finally {
      if (store instanceof SqliteHubStore) store.close();
    }
    const reopened = backend === "jsonl"
      ? new JsonlHubStore(structuredClone(seed), filePath)
      : new SqliteHubStore(structuredClone(seed), filePath, { createIfMissing: false });
    try {
      expect(reopened.snapshot().memories).toEqual([...priorRows, added.result.memory]);
      expect(reopened.reconcileMemory({
        ...preparation.proposal,
        priors: priorRows.map((prior, index) => ({
          id: prior.id,
          expectedRevision: 1,
          relation: relations[index]!
        }))
      }, added.binding)).toEqual({ ...added.result, idempotent: true });
      expect(reopened.snapshot().memories).toEqual([...priorRows, added.result.memory]);
    } finally {
      if (reopened instanceof SqliteHubStore) reopened.close();
    }
  });
});
