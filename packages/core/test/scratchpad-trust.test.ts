import { describe, expect, it } from "vitest";
import { createDemoDataset, createScratchpadNote, InMemoryHubStore, sha256 } from "../src/index.js";
import type { CreateScratchpadNoteInput } from "../src/index.js";
import { deterministicUuid } from "../src/supabase/row-mappers.js";

const BASE = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  surface: "codex" as const,
  kind: "friction" as const,
  area: "scratchpad",
  title: "Retry-safe note",
  body: "The note write succeeded before its receipt failed.",
  sessionId: "session-dogfood-5",
  now: "2026-07-10T12:00:00.000Z"
};
const LEGACY_LOGICAL_HASH = sha256(`${BASE.kind}${BASE.area}${BASE.title}${BASE.body}`);

function freshStore(): InMemoryHubStore {
  const dataset = createDemoDataset();
  dataset.scratchpadNotes = [];
  dataset.receipts = [];
  return new InMemoryHubStore(dataset);
}

function noteId(overrides: Partial<Omit<CreateScratchpadNoteInput, "dataset">>): string {
  return createScratchpadNote({ dataset: createDemoDataset(), ...BASE, ...overrides }).record.id;
}

function legacyNoteId(overrides: Partial<Omit<CreateScratchpadNoteInput, "dataset">> = {}): string {
  const input = { ...BASE, ...overrides };
  const kind = input.kind ?? "friction";
  const area = input.area?.trim() || undefined;
  const title = input.title!.trim();
  const body = input.body.trim();
  const sessionId = input.sessionId?.trim() || undefined;
  const idempotencyKey = input.idempotencyKey?.trim() || undefined;
  const hashComponent = idempotencyKey ?? sha256(`${kind}${area ?? ""}${title}${body}`);
  return deterministicUuid(`scratchpad:${input.workspaceId}${input.actorId}${sessionId ?? ""}${hashComponent}`);
}

describe("scratchpad trust", () => {
  it("converges the same logical note on one deterministic id and one row", () => {
    const store = freshStore();
    const first = store.createScratchpadNote({ dataset: store.snapshot(), ...BASE });
    const retried = store.createScratchpadNote({ dataset: store.snapshot(), ...BASE });

    expect(retried.record.id).toBe(first.record.id);
    expect(store.snapshot().scratchpadNotes).toHaveLength(1);
    expect(store.snapshot().scratchpadNotes[0]?.id).toBe(first.record.id);
  });

  it("keeps legacy creation compatible with the optional intake-substrate fields", () => {
    const record = createScratchpadNote({ dataset: createDemoDataset(), ...BASE }).record;

    expect(record.contentKey).toBeUndefined();
    expect(record.normalizationVersion).toBeUndefined();
    expect(record.labels).toBeUndefined();
    expect(record.occurrenceCount).toBeUndefined();
    expect(record.firstSeenAt).toBeUndefined();
    expect(record.lastSeenAt).toBeUndefined();
    expect(record.reporterActorIds).toBeUndefined();
    expect(record.reporterSurfaces).toBeUndefined();
    expect(record.duplicateOfId).toBeUndefined();
    expect(record.relatedNoteIds).toBeUndefined();
  });

  it.each([
    ["body", { body: "A different failure report." }],
    ["area", { area: "receipts" }],
    ["kind", { kind: "bug" as const }],
    ["title", { title: "A different title" }]
  ])("gives a note with a different %s a distinct id", (_field, change) => {
    const first = createScratchpadNote({ dataset: createDemoDataset(), ...BASE });
    const second = createScratchpadNote({ dataset: createDemoDataset(), ...BASE, ...change });
    expect(second.record.id).not.toBe(first.record.id);
  });

  it("lets an explicit idempotency key override the logical-content hash", () => {
    const dataset = createDemoDataset();
    const first = createScratchpadNote({
      dataset,
      ...BASE,
      body: "First transport attempt",
      idempotencyKey: "scratchpad-attempt-42"
    });
    const retried = createScratchpadNote({
      dataset,
      ...BASE,
      body: "Second transport attempt with reformatted text",
      idempotencyKey: "scratchpad-attempt-42"
    });
    const otherKey = createScratchpadNote({
      dataset,
      ...BASE,
      body: "Second transport attempt with reformatted text",
      idempotencyKey: "scratchpad-attempt-43"
    });

    expect(retried.record.id).toBe(first.record.id);
    expect(otherKey.record.id).not.toBe(first.record.id);
  });

  it.each([
    {
      boundary: "area/title delimiter",
      left: { area: "scratch", title: "pad-note", body: "body" },
      right: { area: "scratchpad-", title: "note", body: "body" }
    },
    {
      boundary: "title/body delimiter",
      left: { area: "scratch", title: "pad", body: "note-body" },
      right: { area: "scratch", title: "padnote-", body: "body" }
    },
    {
      boundary: "workspace/actor delimiter",
      left: { workspaceId: "ws-", actorId: "agent", idempotencyKey: "replay-key" },
      right: { workspaceId: "ws", actorId: "-agent", idempotencyKey: "replay-key" }
    },
    {
      boundary: "session/idempotency-key delimiter",
      left: { sessionId: "session-", idempotencyKey: "replay-key" },
      right: { sessionId: "session", idempotencyKey: "-replay-key" }
    },
    {
      boundary: "logical-content/idempotency-key mode",
      left: {},
      right: { idempotencyKey: LEGACY_LOGICAL_HASH }
    },
    {
      boundary: "project scope",
      left: { projectId: "project-alpha", idempotencyKey: "replay-key" },
      right: { projectId: "project-beta", idempotencyKey: "replay-key" }
    },
    {
      boundary: "invocation surface",
      left: { actorId: "unknown-agent", surface: "codex" as const, idempotencyKey: "replay-key" },
      right: { actorId: "unknown-agent", surface: "hermes" as const, idempotencyKey: "replay-key" }
    }
  ])("frames the $boundary so distinct note tuples cannot share an id", ({ left, right }) => {
    expect(noteId(left)).not.toBe(noteId(right));
  });

  it("reuses a pre-v2 id only for an exact canonical replay", () => {
    const dataset = createDemoDataset();
    dataset.scratchpadNotes = [];
    const canonical = createScratchpadNote({ dataset, ...BASE }).record;
    const legacyId = legacyNoteId();
    dataset.scratchpadNotes.push({ ...canonical, id: legacyId });

    expect(createScratchpadNote({ dataset, ...BASE }).record.id).toBe(legacyId);
  });

  it("does not reuse a colliding pre-v2 id for a different canonical tuple", () => {
    const dataset = createDemoDataset();
    dataset.scratchpadNotes = [];
    const left = { area: "scratch", title: "pad-note", body: "body" };
    const right = { area: "scratchpad-", title: "note", body: "body" };
    const legacyId = legacyNoteId(left);
    expect(legacyNoteId(right)).toBe(legacyId);
    const legacyRecord = createScratchpadNote({ dataset, ...BASE, ...left }).record;
    dataset.scratchpadNotes.push({ ...legacyRecord, id: legacyId });

    const replay = createScratchpadNote({ dataset, ...BASE, ...right }).record;
    expect(replay.id).not.toBe(legacyId);
    expect(replay.id).toBe(noteId(right));
  });
});
