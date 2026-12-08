import { afterEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import { createDemoDataset } from "../src/fixtures.js";
import { InMemoryHubStore } from "../src/store/in-memory.js";
import {
  buildRunTimeline,
  finishRunOnStore,
  getRunTimelineForRead,
  recordRunEventOnStore,
  sanitizeRunMetadata,
  startRunOnStore,
  type RunEventReadStore,
  type RunStoreLike,
  type RunsSnapshot
} from "../src/run-events.js";
import * as envelopes from "../src/safe-envelope.js";
import * as warRoom from "../src/war-room.js";
import { minimalRunConsumer, readMinimalRunConsumer } from "./fixtures/minimal-run-consumer.js";

const scope = { workspaceId: "ws_demo", projectId: "proj_serai" };
const now = new Date("2026-10-09T12:00:00.000Z");

function exposeRunPort(store: InMemoryHubStore): RunStoreLike {
  return {
    snapshot() {
      const { runs, runEvents } = store.snapshot();
      return { runs, runEvents };
    },
    appendRun: (run) => store.appendRun(run),
    appendRunEvent: (event) => store.appendRunEvent(event)
  };
}

afterEach(() => vi.useRealTimers());

describe("run capability read authority", () => {
  it("compiles and runs a reader with only run rows and event rows", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    expectTypeOf<keyof RunsSnapshot>().toEqualTypeOf<"runs" | "runEvents">();
    expectTypeOf<ReturnType<RunStoreLike["snapshot"]>>().toEqualTypeOf<RunsSnapshot>();
    expectTypeOf<ReturnType<RunEventReadStore["snapshot"]>>().toEqualTypeOf<RunsSnapshot>();
    const snapshot = minimalRunConsumer.snapshot();
    expect(Object.keys(snapshot).sort()).toEqual(["runEvents", "runs"]);
    const timeline = readMinimalRunConsumer(snapshot, scope, now);
    expect(timeline.items).toEqual([]);
    expect(await getRunTimelineForRead(minimalRunConsumer, scope)).toEqual(timeline);
  });

  it("uses the existing engine for start, replay, event append, finish and timeline through a narrow port", () => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const store = new InMemoryHubStore(createDemoDataset());
    const port = exposeRunPort(store);
    const start = {
      ...scope,
      actorId: "agent_codex",
      surface: "codex" as const,
      idempotencyKey: "run-boundary-start"
    };
    const started = startRunOnStore(port, start);
    const repeated = startRunOnStore(port, start);
    expect(repeated.run.id).toBe(started.run.id);
    expect(repeated.event.id).toBe(started.event.id);
    const eventInput = {
      ...scope,
      runId: started.run.id,
      eventType: "ContextCompiled" as const,
      idempotencyKey: "run-boundary-context",
      safePayload: { contextSnapshotId: "fixture-context" }
    };
    const event = recordRunEventOnStore(port, eventInput);
    expect(recordRunEventOnStore(port, eventInput).id).toBe(event.id);
    finishRunOnStore(port, { ...scope, runId: started.run.id });
    const read = { ...scope, runId: started.run.id, now };
    const timeline = buildRunTimeline(port.snapshot(), read);
    expect(timeline).toEqual(buildRunTimeline(store.snapshot(), read));
    expect(timeline.items.map((item) => item.eventType)).toEqual([
      "RunStarted", "ContextCompiled", "RunFinished"
    ]);
    expect(timeline.items.map((item) => item.sequence)).toEqual([1, 2, 3]);
    expect(port.snapshot().runs.find((run) => run.id === started.run.id)?.status).toBe("succeeded");
    expect(Object.keys(port.snapshot()).sort()).toEqual(["runEvents", "runs"]);
  });

  it("keeps scoped reads and refusal behavior with unrelated domains absent", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const port = exposeRunPort(store);
    const { run } = startRunOnStore(port, { ...scope, actorId: "agent_codex", surface: "codex" });
    const foreign = { workspaceId: scope.workspaceId, projectId: "proj_avenoxos", runId: run.id };
    expect(buildRunTimeline(port.snapshot(), foreign).items).toEqual([]);
    expect(() => recordRunEventOnStore(port, { ...foreign, eventType: "ContextCompiled" })).toThrow(/not found in scope/);
  });
});

describe("shared envelope compatibility", () => {
  it("reexports the same implementation at every historical war-room name", () => {
    expect(warRoom.buildSafeEnvelope).toBe(envelopes.buildSafeEnvelope);
    expect(warRoom.sanitizeWarRoomText).toBe(envelopes.sanitizeWarRoomText);
    expect(warRoom.readSafeEnvelopeTruncation).toBe(envelopes.readSafeEnvelopeTruncation);
    expect(warRoom.SAFE_ENVELOPE_REDACTED_KEYS_FIELD).toBe(envelopes.SAFE_ENVELOPE_REDACTED_KEYS_FIELD);
    expect(warRoom.SAFE_ENVELOPE_TRUNCATED_FIELDS_FIELD).toBe(envelopes.SAFE_ENVELOPE_TRUNCATED_FIELDS_FIELD);
  });

  it("retains run metadata redaction and envelope redaction/truncation markers", () => {
    const token = ["sk", "FAKE_TEST_TOKEN_run_boundary_xxxxxxxxxxxx"].join("-");
    const metadata = { note: `Rotated ${token} safely`, nested: [{ note: "kept" }] };
    const sanitized = sanitizeRunMetadata(metadata);
    expect(sanitized).toMatchObject({ nested: [{ note: "kept" }] });
    expect(sanitized?.note).toContain("Rotated ");
    expect(JSON.stringify(sanitized)).not.toContain(token);
    const envelope = envelopes.buildSafeEnvelope({
      toolInput: { token },
      summary: "x".repeat(900),
      nested: [{ password: token, label: "kept" }]
    }, { markRedactions: true, markTruncations: true });
    expect(envelope).toMatchObject({
      nested: [{ label: "kept" }],
      redactedKeys: ["toolInput", "nested[0].password"]
    });
    expect(envelopes.readSafeEnvelopeTruncation(envelope)).toEqual({
      truncated: true,
      fields: [{ path: "summary", originalLength: 900, keptLength: 800 }]
    });
    expect(JSON.stringify(envelope)).not.toContain(token);
  });
});
