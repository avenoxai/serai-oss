import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createDemoDataset,
  InMemoryHubStore,
  JsonlHubStore,
  SCRATCHPAD_METADATA_KEY_LIMIT,
  SCRATCHPAD_METADATA_STRING_LIMIT,
  type AgentSurface,
  type ScratchpadIntakeRequest,
  type ScratchpadNote,
  type ScratchpadNoteOccurrence
} from "../src/index.js";
import {
  appendScratchpadNote as appendSupabaseScratchpadNote,
  persistScratchpadNote
} from "../src/supabase-store.js";
import type { SupabaseStoreContext } from "../src/supabase/context.js";
import {
  mapScratchpadNoteOccurrenceRow,
  mapScratchpadNoteRow
} from "../src/supabase/row-mappers.js";

const FIRST_AT = "2026-07-20T10:00:00.000Z";
const SECOND_AT = "2026-07-20T11:00:00.000Z";
const THIRD_AT = "2026-07-20T12:00:00.000Z";
const WORKSPACE_ID = "00000000-0000-4000-8000-000000000001";
const PROJECT_A = "00000000-0000-4000-8000-000000000002";
const PROJECT_B = "00000000-0000-4000-8000-000000000003";
const OWNER_ID = "00000000-0000-4000-8000-000000000004";
const ACTOR_A = "00000000-0000-4000-8000-000000000005";
const ACTOR_B = "00000000-0000-4000-8000-000000000006";
const FAKE_AWS_ACCESS_KEY = `AKIA${"FAKE".repeat(4)}`;

function uuid(sequence: number): string {
  return `00000000-0000-4000-8000-${String(sequence).padStart(12, "0")}`;
}

function freshDataset() {
  const dataset = createDemoDataset();
  dataset.scratchpadNotes = [];
  dataset.scratchpadNoteOccurrences = [];
  return dataset;
}

interface RequestOptions {
  sequence: number;
  contentKey?: string;
  occurrenceKey?: string;
  projectId?: string;
  actorId?: string;
  surface?: AgentSurface;
  note?: Partial<ScratchpadNote>;
  occurrence?: Partial<ScratchpadNoteOccurrence>;
}

function intakeRequest(options: RequestOptions): ScratchpadIntakeRequest {
  const noteId = uuid(100 + options.sequence);
  const projectId = options.projectId ?? PROJECT_A;
  const actorId = options.actorId ?? ACTOR_A;
  const surface = options.surface ?? "codex";
  const record: ScratchpadNote = {
    id: noteId,
    workspaceId: WORKSPACE_ID,
    projectId,
    scope: "project",
    ownerId: OWNER_ID,
    createdBy: actorId,
    surface,
    runtimeFamily: "coding-agent",
    kind: "friction",
    area: "scratchpad",
    severity: "low",
    status: "open",
    title: `Candidate ${options.sequence}`,
    body: `Candidate body ${options.sequence}`,
    sourceReceiptIds: [],
    metadata: { candidate: options.sequence },
    createdAt: FIRST_AT,
    updatedAt: FIRST_AT,
    ...options.note
  };
  return {
    record,
    contentKey: options.contentKey ?? "content-key-a",
    normalizationVersion: 1,
    occurrence: {
      id: uuid(200 + options.sequence),
      workspaceId: WORKSPACE_ID,
      projectId,
      noteId,
      occurrenceKey: options.occurrenceKey ?? `occurrence-${options.sequence}`,
      actorId,
      surface,
      createdAt: FIRST_AT,
      ...options.occurrence
    }
  };
}

describe("scratchpad intake substrate", () => {
  const tempDirectories: string[] = [];

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(FIRST_AT));
  });

  afterEach(() => {
    vi.useRealTimers();
    for (const directory of tempDirectories.splice(0)) {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("creates a canonical note and seeds exact-count provenance", async () => {
    const store = new InMemoryHubStore(freshDataset());
    const request = intakeRequest({
      sequence: 1,
      note: {
        labels: ["ux", "performance", "ux"],
        reporterActorIds: [ACTOR_B],
        reporterSurfaces: ["hermes"]
      }
    });

    const result = await store.intakeScratchpadNote(request);

    expect(result.outcome).toBe("created");
    expect(result.note).toMatchObject({
      id: request.record.id,
      contentKey: "content-key-a",
      normalizationVersion: 1,
      labels: ["performance", "ux"],
      occurrenceCount: 1,
      firstSeenAt: FIRST_AT,
      lastSeenAt: FIRST_AT,
      reporterActorIds: [ACTOR_A],
      reporterSurfaces: ["codex"]
    });
    expect(store.snapshot().scratchpadNoteOccurrences).toEqual([
      { ...request.occurrence, noteId: request.record.id }
    ]);
  });

  it("bounds direct Supabase append and persist paths before mutation or lookup", async () => {
    const dataset = freshDataset();
    let enqueueCalls = 0;
    let actorLookupCalls = 0;
    const context = {
      dataset,
      enqueue() {
        enqueueCalls += 1;
      },
      async resolveActorRefs() {
        actorLookupCalls += 1;
        throw new Error("metadata validation must run before actor lookup");
      }
    } as unknown as SupabaseStoreContext;
    const oversized = intakeRequest({
      sequence: 90,
      note: { metadata: { payload: "x".repeat(1_000_000) } }
    }).record;

    expect(() => appendSupabaseScratchpadNote(context, oversized))
      .toThrow(/metadata string.*4096 UTF-16 code units/i);
    expect(dataset.scratchpadNotes).toHaveLength(0);
    expect(enqueueCalls).toBe(0);
    await expect(persistScratchpadNote(context, oversized))
      .rejects.toThrow(/metadata string.*4096 UTF-16 code units/i);
    expect(actorLookupCalls).toBe(0);

    const edge = intakeRequest({
      sequence: 91,
      note: { metadata: { payload: "x".repeat(SCRATCHPAD_METADATA_STRING_LIMIT) } }
    }).record;
    expect(() => appendSupabaseScratchpadNote(context, edge)).not.toThrow();
    expect(dataset.scratchpadNotes).toHaveLength(1);
    expect(enqueueCalls).toBe(1);
  });

  it("redacts direct Supabase append and persist metadata while preserving provenance columns", async () => {
    const dataset = freshDataset();
    const queued: Array<() => Promise<void>> = [];
    const rows: Array<Record<string, unknown>> = [];
    const context = {
      dataset,
      enqueue(action: () => Promise<void>) {
        queued.push(action);
        return queued.length;
      },
      async resolveActorRefs() {
        return {
          workspaceId: WORKSPACE_ID,
          projectId: PROJECT_A,
          ownerId: OWNER_ID,
          actorId: ACTOR_A
        };
      },
      resolveAlias(value: string) {
        return value;
      },
      async upsert(table: string, row: Record<string, unknown>) {
        expect(table).toBe("scratchpad_notes");
        rows.push(row);
      }
    } as unknown as SupabaseStoreContext;
    const sourceReceiptIds = [uuid(500)];
    const record = intakeRequest({
      sequence: 92,
      note: {
        sourceReceiptIds,
        metadata: {
          password: "FAKE_TEST_PASSWORD",
          authorization: "Bearer FAKE_TEST_AUTHORIZATION_xxx",
          token: "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx",
          safeContext: "kept"
        }
      }
    }).record;

    const saved = appendSupabaseScratchpadNote(context, record);
    expect(saved.metadata).toEqual({ safeContext: "kept" });
    expect(saved).toMatchObject({
      createdBy: ACTOR_A,
      surface: "codex",
      sourceReceiptIds
    });
    expect(dataset.scratchpadNotes[0]?.metadata).toEqual({ safeContext: "kept" });
    expect(queued).toHaveLength(1);

    await queued[0]!();
    expect(rows[0]).toMatchObject({
      created_by: ACTOR_A,
      surface: "codex",
      source_receipt_ids: sourceReceiptIds,
      metadata: { safeContext: "kept" }
    });

    rows.length = 0;
    await persistScratchpadNote(context, record);
    expect(rows[0]).toMatchObject({
      created_by: ACTOR_A,
      surface: "codex",
      source_receipt_ids: sourceReceiptIds,
      metadata: { safeContext: "kept" }
    });
    expect(JSON.stringify({ dataset, rows })).not.toMatch(
      /FAKE_TEST_PASSWORD|FAKE_TEST_AUTHORIZATION|FAKE_TEST_TOKEN/
    );
    expect(record.metadata).toHaveProperty("password", "FAKE_TEST_PASSWORD");
  });

  it("replays one occurrence key without changing the canonical aggregate", async () => {
    const store = new InMemoryHubStore(freshDataset());
    const request = intakeRequest({ sequence: 2, occurrenceKey: "same-transport" });
    const created = await store.intakeScratchpadNote(request);
    vi.setSystemTime(new Date(SECOND_AT));

    const replayed = await store.intakeScratchpadNote({
      ...request,
      record: { ...request.record, severity: "high", labels: ["security"] }
    });

    expect(replayed).toEqual({ note: created.note, outcome: "replayed" });
    expect(replayed.note.occurrenceCount).toBe(1);
    expect(replayed.note.lastSeenAt).toBe(FIRST_AT);
    expect(store.snapshot().scratchpadNoteOccurrences).toHaveLength(1);
  });

  it("validates legacy canonical metadata before duplicate occurrence append or JSONL journal", async () => {
    const directory = mkdtempSync(join(tmpdir(), "serai-scratchpad-legacy-"));
    tempDirectories.push(directory);
    const jsonlPath = join(directory, "store.jsonl");
    const stores: Array<{ store: InMemoryHubStore | JsonlHubStore; path?: string }> = [
      { store: new InMemoryHubStore(freshDataset()) },
      { store: new JsonlHubStore(freshDataset(), jsonlPath), path: jsonlPath }
    ];

    for (const { store, path } of stores) {
      const first = intakeRequest({ sequence: 93, occurrenceKey: "legacy-first" });
      await store.intakeScratchpadNote(first);
      const canonical = store.snapshot().scratchpadNotes.find((note) => note.id === first.record.id)!;
      canonical.metadata = { payload: "x".repeat(1_000_000) };
      const duplicate = intakeRequest({
        sequence: 94,
        contentKey: first.contentKey,
        occurrenceKey: "legacy-retry"
      });
      const occurrenceCountBefore = store.snapshot().scratchpadNoteOccurrences.length;
      const journalBefore = path ? readFileSync(path, "utf8") : undefined;

      await expect(store.intakeScratchpadNote(duplicate))
        .rejects.toThrow(/metadata string.*4096 UTF-16 code units/i);
      expect(store.snapshot().scratchpadNoteOccurrences).toHaveLength(occurrenceCountBefore);
      expect(store.snapshot().scratchpadNoteOccurrences).not.toContainEqual(
        expect.objectContaining({ occurrenceKey: "legacy-retry" })
      );
      expect(canonical.occurrenceCount).toBe(1);
      if (path) expect(readFileSync(path, "utf8")).toBe(journalBefore);

      canonical.metadata = { repaired: true };
      const retried = await store.intakeScratchpadNote(duplicate);
      expect(retried.outcome).toBe("aggregated");
      expect(retried.note.occurrenceCount).toBe(2);
      expect(store.snapshot().scratchpadNoteOccurrences.filter(
        (occurrence) => occurrence.occurrenceKey === "legacy-retry"
      )).toHaveLength(1);
    }

    const replayed = new JsonlHubStore(freshDataset(), jsonlPath);
    expect(replayed.snapshot().scratchpadNotes.find(
      (note) => note.contentKey === "content-key-a"
    )?.metadata).toEqual({ repaired: true });
    expect(replayed.snapshot().scratchpadNoteOccurrences.filter(
      (occurrence) => occurrence.occurrenceKey === "legacy-retry"
    )).toHaveLength(1);
  });

  it("preflights resolved-note metadata growth before consuming the recurrence key", async () => {
    const store = new InMemoryHubStore(freshDataset());
    const metadata = Object.fromEntries(
      Array.from({ length: SCRATCHPAD_METADATA_KEY_LIMIT }, (_, index) => [`key${index}`, index])
    );
    const first = intakeRequest({
      sequence: 95,
      occurrenceKey: "resolved-first",
      note: { status: "resolved", metadata }
    });
    await store.intakeScratchpadNote(first);
    const canonical = store.snapshot().scratchpadNotes.find((note) => note.id === first.record.id)!;
    const recurrence = intakeRequest({
      sequence: 96,
      contentKey: first.contentKey,
      occurrenceKey: "resolved-retry"
    });

    await expect(store.intakeScratchpadNote(recurrence))
      .rejects.toThrow(/metadata.*total object keys/i);
    expect(store.snapshot().scratchpadNoteOccurrences).not.toContainEqual(
      expect.objectContaining({ occurrenceKey: "resolved-retry" })
    );
    expect(canonical.status).toBe("resolved");
    expect(canonical.occurrenceCount).toBe(1);

    for (const key of ["key0", "key1", "key2", "key3"]) {
      delete (canonical.metadata as Record<string, unknown>)[key];
    }
    const retried = await store.intakeScratchpadNote(recurrence);
    expect(retried.outcome).toBe("reopened");
    expect(retried.note.status).toBe("open");
    expect(retried.note.occurrenceCount).toBe(2);
    expect(store.snapshot().scratchpadNoteOccurrences.filter(
      (occurrence) => occurrence.occurrenceKey === "resolved-retry"
    )).toHaveLength(1);
  });

  it("aggregates distinct occurrences while preserving first-seen content", async () => {
    const store = new InMemoryHubStore(freshDataset());
    const first = intakeRequest({
      sequence: 3,
      note: { labels: ["ux", "performance"], sourceReceiptIds: [uuid(301)] },
      occurrence: { sourceReceiptId: uuid(301) }
    });
    await store.intakeScratchpadNote(first);
    vi.setSystemTime(new Date(SECOND_AT));
    const second = intakeRequest({
      sequence: 4,
      contentKey: first.contentKey,
      actorId: ACTOR_B,
      surface: "hermes",
      note: {
        title: "Later title must not replace the canonical",
        body: "Later body must not replace the canonical",
        severity: "high",
        labels: ["security", "ux"],
        sourceReceiptIds: [uuid(303)]
      },
      occurrence: { sourceReceiptId: uuid(302) }
    });

    const result = await store.intakeScratchpadNote(second);

    expect(result.outcome).toBe("aggregated");
    expect(result.note).toMatchObject({
      id: first.record.id,
      title: first.record.title,
      body: first.record.body,
      severity: "high",
      labels: ["performance", "security", "ux"],
      occurrenceCount: 2,
      firstSeenAt: FIRST_AT,
      lastSeenAt: SECOND_AT,
      reporterActorIds: [ACTOR_A, ACTOR_B],
      reporterSurfaces: ["codex", "hermes"],
      sourceReceiptIds: [uuid(301), uuid(302), uuid(303)]
    });
    expect(store.snapshot().scratchpadNoteOccurrences[1]?.noteId).toBe(first.record.id);
  });

  it("uses NULL-as-lowest maximum-severity semantics", async () => {
    const store = new InMemoryHubStore(freshDataset());
    const created = intakeRequest({ sequence: 5, note: { severity: undefined } });
    expect((await store.intakeScratchpadNote(created)).note.severity).toBeUndefined();

    const severities: Array<[ScratchpadNote["severity"], ScratchpadNote["severity"]]> = [
      [undefined, undefined],
      ["low", "low"],
      [undefined, "low"],
      ["high", "high"],
      ["medium", "high"]
    ];
    for (const [index, [candidate, expected]] of severities.entries()) {
      const sequence = 6 + index;
      const request = intakeRequest({
        sequence,
        contentKey: created.contentKey,
        note: { severity: candidate }
      });
      const result = await store.intakeScratchpadNote(request);
      expect(result.note.severity).toBe(expected);
    }
  });

  it("reopens resolved notes with recurrence metadata", async () => {
    const store = new InMemoryHubStore(freshDataset());
    const first = intakeRequest({
      sequence: 11,
      note: { status: "resolved", metadata: { existing: true } }
    });
    await store.intakeScratchpadNote(first);
    vi.setSystemTime(new Date(SECOND_AT));
    const recurring = intakeRequest({
      sequence: 12,
      contentKey: first.contentKey,
      occurrenceKey: "resolved-recurrence"
    });

    const result = await store.intakeScratchpadNote(recurring);

    expect(result.outcome).toBe("reopened");
    expect(result.note.status).toBe("open");
    expect(result.note.occurrenceCount).toBe(2);
    expect(result.note.metadata).toEqual({
      existing: true,
      reopen: {
        at: SECOND_AT,
        occurrenceKey: "resolved-recurrence",
        previousStatus: "resolved"
      }
    });
  });

  it("keeps wontfix closed while recording a fresh occurrence", async () => {
    const store = new InMemoryHubStore(freshDataset());
    const first = intakeRequest({ sequence: 13, note: { status: "wontfix" } });
    await store.intakeScratchpadNote(first);
    vi.setSystemTime(new Date(SECOND_AT));

    const result = await store.intakeScratchpadNote(intakeRequest({
      sequence: 14,
      contentKey: first.contentKey
    }));

    expect(result.outcome).toBe("aggregated");
    expect(result.note.status).toBe("wontfix");
    expect(result.note.occurrenceCount).toBe(2);
    expect(result.note.lastSeenAt).toBe(SECOND_AT);
  });

  it("leaves legacy NULL keys and duplicate-link rows outside canonical resolution", async () => {
    const store = new InMemoryHubStore(freshDataset());
    const legacy = intakeRequest({ sequence: 15 }).record;
    const linkedDuplicate = {
      ...intakeRequest({ sequence: 16 }).record,
      contentKey: "content-key-a",
      duplicateOfId: uuid(999)
    };
    store.appendScratchpadNote(legacy);
    store.appendScratchpadNote(linkedDuplicate);

    const result = await store.intakeScratchpadNote(intakeRequest({ sequence: 17 }));
    const snapshot = store.snapshot();

    expect(result.outcome).toBe("created");
    expect(snapshot.scratchpadNotes.find((note) => note.id === legacy.id)?.contentKey).toBeUndefined();
    expect(snapshot.scratchpadNotes.find((note) => note.id === linkedDuplicate.id)?.duplicateOfId).toBe(uuid(999));
    expect(snapshot.scratchpadNotes.filter(
      (note) => note.contentKey === "content-key-a" && note.duplicateOfId === undefined
    )).toHaveLength(1);
  });

  it("isolates the same content key across projects", async () => {
    const store = new InMemoryHubStore(freshDataset());
    const first = await store.intakeScratchpadNote(intakeRequest({ sequence: 18, projectId: PROJECT_A }));
    const second = await store.intakeScratchpadNote(intakeRequest({
      sequence: 19,
      projectId: PROJECT_B,
      contentKey: first.note.contentKey
    }));

    expect(first.outcome).toBe("created");
    expect(second.outcome).toBe("created");
    expect(second.note.id).not.toBe(first.note.id);
    expect(store.snapshot().scratchpadNotes).toHaveLength(2);
  });

  it("rejects malformed occurrence linkage before mutating", async () => {
    const store = new InMemoryHubStore(freshDataset());
    await expect(store.intakeScratchpadNote(intakeRequest({
      sequence: 20,
      occurrence: { projectId: PROJECT_B }
    }))).rejects.toThrow(/^Scratchpad occurrence scope must match the candidate note scope\.$/);
    await expect(store.intakeScratchpadNote(intakeRequest({
      sequence: 21,
      occurrence: { noteId: uuid(998) }
    }))).rejects.toThrow(/^Scratchpad occurrence noteId must be the candidate note id\.$/);
    expect(store.snapshot().scratchpadNotes).toEqual([]);
    expect(store.snapshot().scratchpadNoteOccurrences).toEqual([]);
  });

  it("rejects secret-looking labels at the repository boundary before mutating", async () => {
    const store = new InMemoryHubStore(freshDataset());
    const request = intakeRequest({
      sequence: 21,
      note: { labels: [`team:${FAKE_AWS_ACCESS_KEY}`] }
    });

    await expect(store.intakeScratchpadNote(request)).rejects.toThrow(
      "Scratchpad labels must not contain secret-looking content."
    );
    expect(JSON.stringify(store.snapshot())).not.toContain(FAKE_AWS_ACCESS_KEY);
    expect(store.snapshot().scratchpadNotes).toEqual([]);
    expect(store.snapshot().scratchpadNoteOccurrences).toEqual([]);
  });

  it("rejects one occurrence key being reused for a different canonical note", async () => {
    const store = new InMemoryHubStore(freshDataset());
    await store.intakeScratchpadNote(intakeRequest({
      sequence: 22,
      contentKey: "content-key-one",
      occurrenceKey: "collision"
    }));

    await expect(store.intakeScratchpadNote(intakeRequest({
      sequence: 23,
      contentKey: "content-key-two",
      occurrenceKey: "collision"
    }))).rejects.toThrow(/^Scratchpad occurrence key already belongs to a different content key\.$/);
  });

  it("keeps in-memory and JSONL aggregation/replay behavior identical after reload", async () => {
    const directory = mkdtempSync(join(tmpdir(), "serai-scratchpad-intake-"));
    tempDirectories.push(directory);
    const path = join(directory, "store.jsonl");
    const inMemory = new InMemoryHubStore(freshDataset());
    const jsonl = new JsonlHubStore(freshDataset(), path);
    const first = intakeRequest({ sequence: 24, note: { labels: ["ux"] } });
    const second = intakeRequest({
      sequence: 25,
      contentKey: first.contentKey,
      actorId: ACTOR_B,
      surface: "hermes",
      note: { labels: ["security"], severity: "high" }
    });

    const exercise = async (store: InMemoryHubStore | JsonlHubStore) => {
      vi.setSystemTime(new Date(FIRST_AT));
      const created = await store.intakeScratchpadNote(first);
      vi.setSystemTime(new Date(SECOND_AT));
      const aggregated = await store.intakeScratchpadNote(second);
      vi.setSystemTime(new Date(THIRD_AT));
      const replayed = await store.intakeScratchpadNote(second);
      return { created, aggregated, replayed, snapshot: store.snapshot() };
    };

    const memoryResult = await exercise(inMemory);
    const jsonlResult = await exercise(jsonl);
    expect(jsonlResult).toEqual(memoryResult);

    const reopened = new JsonlHubStore(freshDataset(), path);
    expect(reopened.snapshot().scratchpadNotes).toEqual(memoryResult.snapshot.scratchpadNotes);
    expect(reopened.snapshot().scratchpadNoteOccurrences).toEqual(
      memoryResult.snapshot.scratchpadNoteOccurrences
    );
    const replayedAfterReload = await reopened.intakeScratchpadNote(second);
    expect(replayedAfterReload.outcome).toBe("replayed");
    expect(replayedAfterReload.note.occurrenceCount).toBe(2);
  });

  it("maps every canonical and occurrence column from Supabase rows", () => {
    const mapped = mapScratchpadNoteRow({
      id: uuid(401),
      workspace_id: WORKSPACE_ID,
      project_id: PROJECT_A,
      owner_id: OWNER_ID,
      scope: "project",
      created_by: ACTOR_A,
      surface: "codex",
      runtime_family: "coding-agent",
      kind: "bug",
      severity: "medium",
      status: "open",
      title: "Mapped note",
      body: "Mapped body",
      source_receipt_ids: [uuid(402)],
      content_key: "mapped-key",
      normalization_version: 1,
      labels: ["reliability"],
      occurrence_count: 3,
      first_seen_at: FIRST_AT,
      last_seen_at: THIRD_AT,
      reporter_actor_ids: [ACTOR_A, ACTOR_B],
      reporter_surfaces: ["codex", "hermes"],
      duplicate_of_id: uuid(403),
      related_note_ids: [uuid(404)],
      metadata: { mapped: true },
      created_at: FIRST_AT,
      updated_at: THIRD_AT
    });
    const occurrence = mapScratchpadNoteOccurrenceRow({
      id: uuid(405),
      workspace_id: WORKSPACE_ID,
      project_id: PROJECT_A,
      note_id: uuid(401),
      occurrence_key: "mapped-occurrence",
      actor_id: ACTOR_B,
      surface: "hermes",
      session_id: "session-1",
      source_receipt_id: uuid(406),
      task_id: uuid(407),
      run_id: uuid(408),
      created_at: SECOND_AT
    });

    expect(mapped).toMatchObject({
      contentKey: "mapped-key",
      normalizationVersion: 1,
      labels: ["reliability"],
      occurrenceCount: 3,
      firstSeenAt: FIRST_AT,
      lastSeenAt: THIRD_AT,
      reporterActorIds: [ACTOR_A, ACTOR_B],
      reporterSurfaces: ["codex", "hermes"],
      duplicateOfId: uuid(403),
      relatedNoteIds: [uuid(404)]
    });
    expect(occurrence).toEqual({
      id: uuid(405),
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_A,
      noteId: uuid(401),
      occurrenceKey: "mapped-occurrence",
      actorId: ACTOR_B,
      surface: "hermes",
      sessionId: "session-1",
      sourceReceiptId: uuid(406),
      taskId: uuid(407),
      runId: uuid(408),
      createdAt: SECOND_AT
    });
  });
});
