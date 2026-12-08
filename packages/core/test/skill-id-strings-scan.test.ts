import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  ACTOR,
  authored,
  executionInput,
  FAKE_SECRET,
  freshStore,
  graphAdd,
  meta,
  NATIVE_TOOLS,
  nativeCall,
  NOW,
  PROJECT,
  READONLY_ACTOR,
  SESSION,
  withRecordingEmbeddingTransport,
  WS,
  type DoorOutput
} from "./helpers/skill-save-doors.js";
import { skillIdStringsRefusal } from "../src/self-service.js";
import { saveSkillBody } from "../src/skill-save.js";
import type { InMemoryHubStore } from "../src/store.js";
import { handleSkills } from "../src/tool-executors/native-handlers/skills.js";

// rev-skill A-7. `sourceReceiptIds` and `sessionId` were free strings no gate read: a
// secret-shaped value in either landed on the stored row and in the answer (the session id also on
// the forge action event and, on a save, in the receipt's session column). One validator
// (`skillIdStringsRefusal`) now runs on every door before any row, receipt content, forge event or
// embedding request can carry the value. These drive the real doors over a real store.

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const FIELDS = [
  { field: "sourceReceiptIds", carry: (value: unknown) => ({ sourceReceiptIds: [value] }) },
  { field: "sourceReceiptIds (second entry)", carry: (value: unknown) => ({ sourceReceiptIds: ["receipt_context", value] }) },
  { field: "sessionId", carry: (value: unknown) => ({ sessionId: value }) }
] as const;

const BAD_VALUES = [
  { label: "a secret-shaped value", value: () => FAKE_SECRET, code: "secret_detected", secret: true },
  { label: "a secret inside a longer token", value: () => `session:${FAKE_SECRET}`, code: "secret_detected", secret: true },
  { label: "free text", value: () => "see the notes from tuesday", code: "validation_failed", secret: false },
  { label: "a multi-line value", value: () => "session_one\nsession_two", code: "validation_failed", secret: false },
  { label: "an over-long value", value: () => `session_${"a".repeat(240)}`, code: "validation_failed", secret: false },
  { label: "an empty entry", value: () => "", code: "validation_failed", secret: false }
] as const;

type Answer = DoorOutput & { error?: { code?: string; message?: string; findings?: string[] }; applied?: boolean; decisionReason?: string };

interface Door {
  door: string;
  /** True when a value the tool-input parser treats as absent never reaches the validator. */
  dropsEmptySessionId?: boolean;
  /** A first, legitimate write the call under test then revises (the update doors). */
  prepare?(store: InMemoryHubStore, name: string): Promise<void>;
  call(store: InMemoryHubStore, name: string, ids: Record<string, unknown>, actorId?: string): Promise<Answer>;
  /** The typed code this door's refusal carries, and its human reason. */
  read(answer: Answer): { code: unknown; reason: string | undefined; refused: boolean };
}

type IdInputs = { sourceReceiptIds?: string[]; sessionId?: string };

const directSave: Door = {
  door: "direct saveSkillBody (create)",
  call: (store, name, ids, actorId) => saveSkillBody({
    store, workspaceId: WS, projectId: PROJECT, actorId: actorId ?? ACTOR, slug: name, name, body: authored(name), ...meta, now: NOW,
    ...(ids as IdInputs)
  }),
  read: (answer) => ({ code: answer.error?.code, reason: answer.error?.message, refused: answer.saved === false })
};

const directUpdate: Door = {
  door: "direct saveSkillBody (update)",
  prepare: async (store, name) => {
    const first = await saveSkillBody({
      store, workspaceId: WS, projectId: PROJECT, actorId: ACTOR, sessionId: SESSION, slug: name, name, body: authored(name), ...meta, now: NOW
    });
    expect(first.saved).toBe(true);
  },
  call: (store, name, ids, actorId) => saveSkillBody({
    store, workspaceId: WS, projectId: PROJECT, actorId: actorId ?? ACTOR, slug: name, body: authored(name, "A revised second line."), now: NOW,
    ...(ids as IdInputs)
  }),
  read: directSave.read
};

function nativeBody(toolName: string, update: boolean): Door {
  return {
    door: `native ${toolName} with a body (${update ? "update" : "create"})`,
    dropsEmptySessionId: true,
    ...(update
      ? {
          prepare: async (store: InMemoryHubStore, name: string) => {
            const first = await nativeCall(store, toolName, { name, ...meta, draftContent: authored(name) });
            expect(first.saved).toBe(true);
          }
        }
      : {}),
    call: (store, name, ids, actorId) =>
      nativeCall(store, toolName, { name, ...meta, draftContent: authored(name, "A revised second line."), ...ids }, actorId),
    read: (answer) => ({ code: answer.error?.code, reason: answer.error?.message, refused: answer.saved === false })
  };
}

function nativeBodyless(toolName: string): Door {
  return {
    door: `native ${toolName} bodyless`,
    dropsEmptySessionId: true,
    call: (store, name, ids, actorId) => nativeCall(store, toolName, { name, ...meta, ...ids }, actorId),
    read: (answer) => ({ code: answer.error?.code, reason: answer.reason, refused: answer.decision === "block" && !answer.candidate })
  };
}

function graphDoor(withBody: boolean): Door {
  return {
    door: `graph add_skill ${withBody ? "with a body" : "bodyless"}`,
    call: async (store, name, ids) => {
      const result = graphAdd(store, { name, ...(withBody ? { draftContent: authored(name) } : {}), ...ids });
      return { applied: result.applied, decisionReason: result.decisionReason, receipt: result.receipt } as Answer;
    },
    read: (answer) => ({ code: answer.receipt?.metadata?.refusal, reason: answer.decisionReason, refused: answer.applied === false })
  };
}

const storeDoor: Door = {
  door: "store.addAgentSkill",
  call: async (store, name, ids, actorId) => store.addAgentSkill({
    dataset: store.snapshot(), workspaceId: WS, projectId: PROJECT, actorId: actorId ?? ACTOR, name, ...meta, now: NOW,
    ...(ids as IdInputs)
  }) as unknown as Answer,
  read: (answer) => ({ code: answer.receipt?.metadata?.refusal, reason: answer.reason, refused: answer.decision === "block" })
};

const DOORS: Door[] = [
  directSave,
  directUpdate,
  ...NATIVE_TOOLS.flatMap((tool) => [nativeBody(tool, false), nativeBody(tool, true)]),
  nativeBodyless("hub.add_skill"),
  nativeBodyless("hub.propose_skill"),
  graphDoor(false),
  graphDoor(true),
  storeDoor
];

function durable(store: InMemoryHubStore) {
  const snapshot = store.snapshot();
  return structuredClone({
    skills: snapshot.skills,
    versions: snapshot.resourceVersions,
    ledger: snapshot.skillSyncStates,
    forge: snapshot.forgeActionEvents,
    attribution: snapshot.skillAttributionEvents,
    warRoom: snapshot.warRoomEvents
  });
}

describe.each(DOORS)("$door: an id string that is not an id is refused before anything carries it", (door) => {
  const matrix = FIELDS.flatMap((field) => BAD_VALUES.map((bad) => ({ ...field, ...bad })));

  it.each(matrix)("$field carrying $label → $code, nothing stored, nothing embedded", async ({ field, carry, value, code, secret }) => {
    // The native tool-input parser reads an empty `sessionId` as absent, so that call is ordinary.
    if (door.dropsEmptySessionId && field === "sessionId" && value() === "") return;
    await withRecordingEmbeddingTransport(async (requests) => {
      const store = freshStore();
      const name = "W9 id strings refused";
      await door.prepare?.(store, name);
      const before = durable(store);
      const receiptsBefore = store.snapshot().receipts.length;
      requests.length = 0;

      const answer = await door.call(store, name, carry(value()));

      const read = door.read(answer);
      expect(read.refused).toBe(true);
      expect(read.code).toBe(code);
      // The reason names the FIELD and never the value.
      expect(read.reason).toContain(field.startsWith("sourceReceiptIds") ? "sourceReceiptIds" : "sessionId");
      if (value() !== "") expect(JSON.stringify(answer)).not.toContain(value().slice(0, 24));
      // No row, version, ledger row, forge event or attribution event; at most one blocked receipt.
      expect(durable(store)).toEqual(before);
      const written = store.snapshot().receipts.slice(receiptsBefore);
      expect(written.length).toBeLessThanOrEqual(1);
      expect(written.every((receipt) => receipt.status === "blocked")).toBe(true);
      expect(requests).toEqual([]);
      if (secret) {
        expect(JSON.stringify(store.snapshot())).not.toContain(FAKE_SECRET);
      }
    });
  });

  it("accepts every ordinary id shape the suites and the runtime pass", async () => {
    const uuid = randomUUID();
    const shapes: Array<Record<string, unknown>> = [
      {},
      { sourceReceiptIds: [] },
      { sourceReceiptIds: ["receipt_context", "receipt_approval"], sessionId: "session_w7_save_doors" },
      { sourceReceiptIds: [uuid, "rcpt_iso2b_cli_source"], sessionId: uuid },
      { sourceReceiptIds: ["a".repeat(64)], sessionId: "sess-render" },
      { sessionId: `${uuid}:verdict:3f9a1c` },
      { sessionId: "20260927_101500_ab12cd" },
      { sessionId: "codex-thread/0199a7c2.lane@w9" }
    ];
    for (const [index, ids] of shapes.entries()) {
      const store = freshStore();
      await door.prepare?.(store, `W9 id strings accepted ${index}`);
      const answer = await door.call(store, `W9 id strings accepted ${index}`, ids);
      expect(door.read(answer).refused, JSON.stringify(ids)).toBe(false);
    }
  });
});

describe("a seat without write keeps its own answer and still leaks nothing", () => {
  it.each(DOORS.filter((door) => !door.door.startsWith("graph")))("$door", async (door) => {
    const store = freshStore();
    await door.prepare?.(store, "W9 id strings seat");
    const before = durable(store);
    const answer = await door.call(store, "W9 id strings seat", { sessionId: FAKE_SECRET, sourceReceiptIds: [FAKE_SECRET] }, READONLY_ACTOR);
    expect(answer.decision).toBe("block");
    expect(answer.reason).toMatch(/requires an editor-capable agent identity\.$/);
    expect(answer.error).toBeUndefined();
    expect(answer.receipt?.metadata?.refusal).toBeUndefined();
    expect(durable(store)).toEqual(before);
    expect(JSON.stringify(store.snapshot())).not.toContain(FAKE_SECRET);
    expect(JSON.stringify(answer)).not.toContain(FAKE_SECRET);
  });
});

describe("the envelope session id is the same field", () => {
  it.each(["hub.add_skill", "hub.propose_skill"])("%s: a secret-shaped host session id is refused, body or no body", async (toolName) => {
    for (const draft of [{}, { draftContent: authored("W9 envelope session") }]) {
      await withRecordingEmbeddingTransport(async (requests) => {
        const store = freshStore();
        const before = durable(store);
        const answer = (await handleSkills(
          { ...executionInput(store, toolName), sessionId: FAKE_SECRET },
          { name: "W9 envelope session", ...meta, ...draft }
        )) as Answer;
        expect(answer.error?.code).toBe("secret_detected");
        expect(durable(store)).toEqual(before);
        expect(JSON.stringify(store.snapshot())).not.toContain(FAKE_SECRET);
        expect(JSON.stringify(answer)).not.toContain(FAKE_SECRET);
        expect(requests).toEqual([]);
      });
    }
  });
});

describe("skillIdStringsRefusal", () => {
  it("allows absent fields", () => {
    expect(skillIdStringsRefusal({})).toBeUndefined();
    expect(skillIdStringsRefusal({ sourceReceiptIds: undefined, sessionId: undefined })).toBeUndefined();
    expect(skillIdStringsRefusal({ sourceReceiptIds: [], sessionId: null })).toBeUndefined();
  });

  it.each([
    { input: { sourceReceiptIds: "receipt_context" }, field: "sourceReceiptIds" },
    { input: { sourceReceiptIds: [42] }, field: "sourceReceiptIds" },
    { input: { sourceReceiptIds: [{ id: "receipt_context" }] }, field: "sourceReceiptIds" },
    { input: { sessionId: 42 }, field: "sessionId" },
    { input: { sessionId: ["session_a"] }, field: "sessionId" },
    { input: { sessionId: " session_a" }, field: "sessionId" },
    { input: { sessionId: "session a" }, field: "sessionId" },
    { input: { sessionId: "-leading-dash" }, field: "sessionId" },
    { input: { sessionId: "a".repeat(201) }, field: "sessionId" }
  ])("answers validation_failed for a malformed $field: $input", ({ input, field }) => {
    const refusal = skillIdStringsRefusal(input);
    expect(refusal).toMatchObject({ code: "validation_failed", field, kinds: [`${field}-malformed`] });
    expect(refusal?.reason).toContain(field);
  });

  it("answers secret_detected ahead of a malformed sibling, and for a secret nested in a non-string", () => {
    expect(skillIdStringsRefusal({ sourceReceiptIds: ["not an id"], sessionId: FAKE_SECRET }))
      .toMatchObject({ code: "secret_detected", field: "sessionId", kinds: ["sessionId-secret"] });
    expect(skillIdStringsRefusal({ sourceReceiptIds: [{ token: FAKE_SECRET }] }))
      .toMatchObject({ code: "secret_detected", field: "sourceReceiptIds" });
  });

  it("never quotes the value in the reason", () => {
    for (const value of [FAKE_SECRET, "see the notes from tuesday"]) {
      expect(skillIdStringsRefusal({ sessionId: value })?.reason).not.toContain(value);
      expect(skillIdStringsRefusal({ sourceReceiptIds: [value] })?.reason).not.toContain(value);
    }
  });

  it("accepts a 200-character id and the boundary characters", () => {
    expect(skillIdStringsRefusal({ sessionId: "a".repeat(200) })).toBeUndefined();
    expect(skillIdStringsRefusal({ sessionId: "A9._:@/+=~#-" })).toBeUndefined();
  });
});
