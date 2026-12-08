import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  createEmptyDataset,
  drainOutbox,
  InMemoryHubStore,
  MirrorSnapshotStore,
  readOutboxDeadLetters,
  readOutboxRecords,
  readSyncState
} from "../src/store.js";
import { emitWarRoomEventOnStore, type EmitWarRoomEventInput } from "../src/war-room.js";

const SCOPE = {
  workspaceId: "00000000-0000-4000-8000-000000000101",
  projectId: "00000000-0000-4000-8000-000000000102",
  actorId: "00000000-0000-4000-8000-000000000103",
  surface: "codex" as const
};

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "serai-war-room-live-kind-"));
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

function queueSubagentEmit(idempotencyKey: string): void {
  const mirror = new MirrorSnapshotStore(createEmptyDataset(), dir);
  mirror.emitWarRoomEvent({
    ...SCOPE,
    eventType: "workflow_state_changed",
    title: `Subagent ${idempotencyKey}`,
    idempotencyKey,
    liveItem: {
      kind: "subagent",
      status: "running",
      title: `Subagent ${idempotencyKey}`
    }
  });
}

describe("war-room subagent live-kind schema compatibility", () => {
  it("preserves audit rows while stripping unsupported subagent live items", async () => {
    queueSubagentEmit("unsupported_1");
    queueSubagentEmit("unsupported_2");
    class SchemaLagStore extends InMemoryHubStore {
      lastEmitIncludedLiveItem = false;

      override emitWarRoomEvent(input: EmitWarRoomEventInput, options?: { forcePersist?: boolean }) {
        this.lastEmitIncludedLiveItem = input.liveItem !== undefined;
        return emitWarRoomEventOnStore(this, input, options);
      }
    }

    const target = new SchemaLagStore(createEmptyDataset());
    const durableAuditEventIds = new Set<string>();
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const flush = vi.fn(async () => {
      if (target.lastEmitIncludedLiveItem) {
        throw Object.assign(
          new Error('workflow_live_items upsert failed: invalid input value for enum workflow_live_kind: "subagent"'),
          { code: "22P02" }
        );
      }
      for (const event of target.snapshot().warRoomEvents) durableAuditEventIds.add(event.id);
    });

    const result = await drainOutbox(dir, target, flush);

    expect(result).toMatchObject({
      pushed: 2,
      skipped: 2,
      skippedByReason: { "unsupported-subagent-live-kind": 2 },
      lastSeq: 2,
      deferred: false
    });
    expect(readOutboxRecords(dir)).toEqual([]);
    expect(readOutboxDeadLetters(dir)).toEqual([]);
    expect(readSyncState(dir).outboxDrain?.skippedByReason).toEqual({
      "unsupported-subagent-live-kind": 2
    });
    expect([...durableAuditEventIds]).toHaveLength(2);
    expect(target.snapshot().warRoomEvents.map((event) => event.safeTitle)).toEqual([
      "Subagent unsupported_1",
      "Subagent unsupported_2"
    ]);
    expect(
      stderr.mock.calls.filter(([message]) => String(message).includes("preserved a subagent war-room audit event"))
    ).toHaveLength(1);
  });

  it("writes subagent emits normally when the backend supports the enum value", async () => {
    queueSubagentEmit("supported");
    const target = new InMemoryHubStore(createEmptyDataset());
    const flush = vi.fn(async () => undefined);

    const result = await drainOutbox(dir, target, flush);

    expect(result).toMatchObject({ pushed: 1, skipped: 0, lastSeq: 1, deferred: false });
    expect(target.snapshot().workflowLiveItems).toMatchObject([{ kind: "subagent", status: "running" }]);
    expect(target.snapshot().warRoomEvents).toHaveLength(1);
    expect(readOutboxDeadLetters(dir)).toEqual([]);
  });

  it("still dead-letters a different permanent failure from the same emit method", async () => {
    queueSubagentEmit("different_permanent");
    const target = new InMemoryHubStore(createEmptyDataset());
    const flush = vi.fn(async () => {
      throw Object.assign(
        new Error("workflow_live_items upsert failed: new row violates check constraint workflow_live_items_scope_check"),
        { code: "23514" }
      );
    });

    const result = await drainOutbox(dir, target, flush);

    expect(result).toMatchObject({ pushed: 0, skipped: 1, lastSeq: 1, deferred: false });
    expect(readOutboxDeadLetters(dir)).toMatchObject([
      { seq: 1, method: "emitWarRoomEvent", errorKind: "permanent" }
    ]);
  });
});
