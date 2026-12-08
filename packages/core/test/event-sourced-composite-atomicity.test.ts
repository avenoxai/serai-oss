import { describe, expect, it } from "vitest";
import { EventSourcedHubStore } from "../src/store/event-sourced.js";
import { createEmptyDataset } from "../src/store/empty-dataset.js";
import { cloneDataset } from "../src/store/internal.js";
import type { StoreEvent } from "../src/store/jsonl-events.js";
import type { ScratchpadIntakeRequest } from "../src/contracts/repositories.js";
import type { HubDataset } from "../src/types.js";

function replaceDataset(target: HubDataset, source: HubDataset): void {
  const mutable = target as unknown as Record<string, unknown>;
  for (const key of Object.keys(mutable)) delete mutable[key];
  Object.assign(mutable, cloneDataset(source));
}

/**
 * Small transactional backend that deliberately mirrors SQLite's important
 * boundary semantics: a journal call outside mutate() re-anchors RAM to the
 * last committed projection, while a root mutate() commits or rolls back the
 * projection and every appended canonical event together.
 */
class TransactionalEventStore extends EventSourcedHubStore {
  private transactionDepth = 0;
  private committedProjection: HubDataset;
  private readonly events: StoreEvent[];
  private failEventType: StoreEvent["type"] | undefined;

  constructor(seed: HubDataset, events: readonly StoreEvent[] = []) {
    super(seed);
    this.events = structuredClone([...events]);
    this.replayJournalEvents(this.events);
    this.committedProjection = cloneDataset(this.dataset);
  }

  protected override journal(event: StoreEvent): void {
    if (this.transactionDepth > 0) {
      this.appendEvent(event);
      return;
    }

    replaceDataset(this.dataset, this.committedProjection);
    this.mutate(() => {
      this.applyJournalEvent(event);
      this.appendEvent(event);
    });
  }

  protected override mutate<T>(operation: () => T): T {
    if (this.transactionDepth > 0) return operation();

    const rollbackProjection = cloneDataset(this.dataset);
    const rollbackEventLength = this.events.length;
    this.transactionDepth = 1;
    try {
      const result = operation();
      this.committedProjection = cloneDataset(this.dataset);
      return result;
    } catch (error) {
      replaceDataset(this.dataset, rollbackProjection);
      this.events.splice(rollbackEventLength);
      this.committedProjection = cloneDataset(rollbackProjection);
      throw error;
    } finally {
      this.transactionDepth = 0;
    }
  }

  failNextJournalOfType(type: StoreEvent["type"]): void {
    this.failEventType = type;
  }

  durableEvents(): StoreEvent[] {
    return structuredClone(this.events);
  }

  private appendEvent(event: StoreEvent): void {
    if (this.failEventType === event.type) {
      this.failEventType = undefined;
      throw new Error(`injected ${event.type} journal failure`);
    }
    this.events.push(structuredClone(event));
  }
}

const candidateInput = {
  workspaceId: "ws_atomic",
  projectId: "proj_atomic",
  actorId: "agent_atomic",
  namespace: "project.fact",
  subject: "composite transaction boundary",
  content: "Candidate and receipt must commit or roll back together."
} as const;

const scratchpadRequest: ScratchpadIntakeRequest = {
  record: {
    id: "scratchpad_atomic_candidate",
    workspaceId: "ws_atomic",
    projectId: "proj_atomic",
    scope: "project",
    ownerId: "agent_atomic",
    createdBy: "agent_atomic",
    surface: "codex",
    runtimeFamily: "coding-agent",
    kind: "bug",
    severity: "high",
    status: "open",
    title: "Atomic intake",
    body: "Canonical note and occurrence must share one event.",
    sourceReceiptIds: [],
    createdAt: "2026-07-20T10:00:00.000Z",
    updatedAt: "2026-07-20T10:00:00.000Z"
  },
  contentKey: "scratchpad-atomic-content",
  normalizationVersion: 1,
  occurrence: {
    id: "scratchpad_atomic_occurrence",
    workspaceId: "ws_atomic",
    projectId: "proj_atomic",
    noteId: "scratchpad_atomic_candidate",
    occurrenceKey: "scratchpad-atomic-occurrence-key",
    actorId: "agent_atomic",
    surface: "codex",
    createdAt: "2026-07-20T10:00:00.000Z"
  }
};

describe("EventSourcedHubStore composite atomicity", () => {
  it("keeps createMem0OffloadCandidate live and reopened projections identical", () => {
    const store = new TransactionalEventStore(createEmptyDataset());
    const result = store.createMem0OffloadCandidate({
      ...candidateInput,
      dataset: store.snapshot()
    });

    const liveCandidates = store.snapshot().memoryOffloadCandidates.filter(
      (candidate) => candidate.id === result.candidate.id
    );
    expect(liveCandidates).toEqual([result.candidate]);

    const reopened = new TransactionalEventStore(createEmptyDataset(), store.durableEvents());
    const reopenedCandidate = reopened.snapshot().memoryOffloadCandidates.find(
      (candidate) => candidate.id === result.candidate.id
    );
    const reopenedReceipt = reopened.snapshot().receipts.find(
      (receipt) => receipt.id === result.receipt.id
    );

    expect(reopenedCandidate).toEqual(result.candidate);
    expect(reopenedReceipt).toEqual(result.receipt);
    expect(reopened.snapshot().memoryOffloadCandidates).toEqual(store.snapshot().memoryOffloadCandidates);
    expect(reopened.snapshot().receipts).toEqual(store.snapshot().receipts);
  });

  it("rolls back the nested receipt when the outer candidate journal fails", () => {
    const store = new TransactionalEventStore(createEmptyDataset());
    store.failNextJournalOfType("memory_offload_candidate");

    expect(() =>
      store.createMem0OffloadCandidate({
        ...candidateInput,
        dataset: store.snapshot()
      })
    ).toThrow("injected memory_offload_candidate journal failure");

    expect(store.snapshot().memoryOffloadCandidates).toEqual([]);
    expect(store.snapshot().receipts).toEqual([]);
    expect(store.durableEvents()).toEqual([]);

    const reopened = new TransactionalEventStore(createEmptyDataset(), store.durableEvents());
    expect(reopened.snapshot().memoryOffloadCandidates).toEqual([]);
    expect(reopened.snapshot().receipts).toEqual([]);
  });

  it("journals scratchpad canonical state and occurrence evidence as one replayable event", async () => {
    const store = new TransactionalEventStore(createEmptyDataset());

    const result = await store.intakeScratchpadNote(scratchpadRequest);

    expect(result.outcome).toBe("created");
    expect(store.durableEvents()).toEqual([
      expect.objectContaining({ type: "scratchpad_intake", note: result.note, occurrence: expect.objectContaining({ noteId: result.note.id }) })
    ]);
    const reopened = new TransactionalEventStore(createEmptyDataset(), store.durableEvents());
    expect(reopened.snapshot().scratchpadNotes).toEqual(store.snapshot().scratchpadNotes);
    expect(reopened.snapshot().scratchpadNoteOccurrences).toEqual(store.snapshot().scratchpadNoteOccurrences);
  });

  it("rolls back both scratchpad rows when the composite event append fails", async () => {
    const store = new TransactionalEventStore(createEmptyDataset());
    store.failNextJournalOfType("scratchpad_intake");

    await expect(store.intakeScratchpadNote(scratchpadRequest)).rejects.toThrow("injected scratchpad_intake journal failure");

    expect(store.snapshot().scratchpadNotes).toEqual([]);
    expect(store.snapshot().scratchpadNoteOccurrences).toEqual([]);
    expect(store.durableEvents()).toEqual([]);
    await expect(store.intakeScratchpadNote(scratchpadRequest)).resolves.toMatchObject({ outcome: "created" });
  });
});
