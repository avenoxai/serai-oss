import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createDemoDataset } from "../src/fixtures.js";
import { evaluateHookEvent } from "../src/harness.js";
import { persistHookEvaluationOnHostStore } from "../src/host-integration.js";
import { createReceipt } from "../src/receipt.js";
import { reflectOnSkillForgeCloseout } from "../src/skill-reflection.js";
import { createSkillForgeObservation } from "../src/skill-forge.js";
import {
  acknowledgeOutboxDlqLoss,
  appendOutboxRecord,
  createEmptyDataset,
  drainOutbox,
  InMemoryHubStore,
  loadMirrorSnapshot,
  MirrorSnapshotStore,
  OutboxFlushDeadlineError,
  OutboxFlushWedgeError,
  OUTBOX_CAPTURE_METHODS,
  OUTBOX_WRITE_METHODS,
  persistMirrorSnapshot,
  readOutboxDeadLetters,
  readOutboxDlqStats,
  readOutboxRecords,
  readOutboxRetryState,
  readSyncState,
  RetryableOutboxError,
  writeSyncState
} from "../src/store.js";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "serai-mirror-batches-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const SCOPE = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  surface: "codex" as const
};

function receipt(index: number, payloadBytes = 0) {
  return createReceipt({
    ...SCOPE,
    sessionId: `sess_batch_${index}`,
    toolName: `hub.batch.${index}`,
    riskLevel: "write",
    status: "planned",
    input: payloadBytes > 0 ? { payload: "x".repeat(payloadBytes) } : { index }
  });
}

function appendReceipts(count: number, payloadBytes = 0) {
  return Array.from({ length: count }, (_, index) => {
    const item = receipt(index, payloadBytes);
    appendOutboxRecord(dir, "appendReceipt", [item]);
    return item;
  });
}

function segmentFiles(): string[] {
  return readdirSync(join(dir, "outbox.segments")).sort();
}

describe("MirrorSnapshotStore outbox capture", () => {
  it("keeps derived clusters in the snapshot without journaling them", () => {
    const cluster = {
      ...createDemoDataset().skillForgeClusters[0]!,
      id: "cluster_local_only",
      workflowFingerprint: "wf_local_only"
    };
    const mirror = new MirrorSnapshotStore(createDemoDataset(), dir);

    mirror.appendSkillForgeCluster(cluster);
    persistMirrorSnapshot(dir, mirror.snapshot(), SCOPE);

    // The in-memory dataset keeps the cluster verbatim; the SNAPSHOT is a content projection
    // (introduced at MIRROR_PROJECTION_VERSION 2, gptpro-0916 W-36-12), so the persisted row is
    // the same cluster minus `centroidEmbedding` and byte-identical in every other field. The
    // invariant this test exists for — a derived cluster reaches the snapshot and is never
    // journaled — is unchanged.
    const { centroidEmbedding, ...persistedShape } = cluster;
    expect(centroidEmbedding).toBeDefined();
    expect(mirror.snapshot().skillForgeClusters).toContainEqual(cluster);
    expect(loadMirrorSnapshot(dir)?.dataset.skillForgeClusters).toContainEqual(persistedShape);
    expect(loadMirrorSnapshot(dir)?.dataset.skillForgeClusters.find((row) => row.id === cluster.id))
      .not.toHaveProperty("centroidEmbedding");
    expect(existsSync(join(dir, "outbox.segments"))).toBe(false);
    expect(mirror.hasPendingOutbox()).toBe(false);
  });

  it("continues journaling representative non-derived capture methods once each", () => {
    const dataset = createDemoDataset();
    const mirror = new MirrorSnapshotStore(dataset, dir);

    mirror.appendReceipt(dataset.receipts[0]!);
    mirror.appendHookEvent(dataset.hookEvents[0]!);
    mirror.appendSkillForgeObservation(createSkillForgeObservation({
      ...SCOPE,
      sessionId: "session_representative_capture",
      eventName: "PostToolUse",
      summary: "representative mirror observation capture"
    }));

    expect(readOutboxRecords(dir).map((record) => record.method)).toEqual([
      "appendReceipt",
      "appendHookEvent",
      "appendSkillForgeObservation"
    ]);
    expect(mirror.hasPendingOutbox()).toBe(true);
  });

  it("replays the complete closeout skill-reflection delegation unit", async () => {
    const dataset = createDemoDataset();
    const workspace = dataset.workspaces.find((item) => item.id === SCOPE.workspaceId);
    if (!workspace) throw new Error("missing demo workspace");
    workspace.settings = {
      ...(workspace.settings ?? {}),
      skillForge: {
        reflection: { enabled: true, maxReflectionsPerSeatPerDay: 1 }
      }
    };
    const sessionId = "session_mirror_reflection_replay";
    const mirror = new MirrorSnapshotStore(dataset, dir);
    for (const content of ["first repeated reflection result", "second repeated reflection result"]) {
      const observed = evaluateHookEvent(mirror.snapshot(), {
        ...SCOPE,
        sessionId,
        eventName: "PostToolUse",
        toolName: "hub.get_context",
        toolOutput: { content }
      });
      if (observed.receipt) mirror.appendReceipt(observed.receipt);
    }
    const evaluation = evaluateHookEvent(mirror.snapshot(), {
      ...SCOPE,
      sessionId,
      eventName: "Stop",
      task: "close the repeated reflection workflow"
    });

    persistHookEvaluationOnHostStore({
      store: mirror,
      evaluation,
      ...SCOPE,
      sessionId,
      genuineSessionEnd: true,
      onSkillReflectionLane: (hostStore, hookEvaluation) =>
        reflectOnSkillForgeCloseout(
          hostStore as unknown as Parameters<typeof reflectOnSkillForgeCloseout>[0],
          hookEvaluation
        )
    });

    expect(evaluation.event.metadata?.skillReflection).toMatchObject({ status: "delegated" });
    expect(readOutboxRecords(dir).map((record) => record.method)).toEqual(expect.arrayContaining([
      "appendRun",
      "appendRunEvent",
      "appendWorkflowTask",
      "appendDelegationRecord"
    ]));

    const target = new InMemoryHubStore(createDemoDataset());
    const drained = await drainOutbox(dir, target);
    expect(drained).toMatchObject({ deferred: false, errors: [] });
    const reflectedTask = target.snapshot().workflowTasks.find((task) => task.metadata?.kind === "skill-reflection");
    expect(reflectedTask).toMatchObject({ status: "waiting_agent", runId: expect.any(String), delegationId: expect.any(String) });
    expect(target.snapshot().runs.some((run) => run.id === reflectedTask?.runId)).toBe(true);
    expect(target.snapshot().delegationRecords).toContainEqual(expect.objectContaining({
      id: reflectedTask?.delegationId,
      taskId: reflectedTask?.id,
      runId: reflectedTask?.runId
    }));
    expect(target.snapshot().runEvents.some((event) => event.runId === reflectedTask?.runId)).toBe(true);
  });

  it.each(["PostToolUse", "UserPromptSubmit", "Stop", "PreCompact"] as const)(
    "journals each %s delivery while leaving the accepted projection unchanged",
    (eventName) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-08-12T01:00:00.000Z"));
      try {
        const dataset = createDemoDataset();
        dataset.skillForgeObservations = [];
        const mirror = new MirrorSnapshotStore(dataset, dir);
        const first = {
          ...createSkillForgeObservation({
            ...SCOPE,
            sessionId: "session_coalesced_outbox",
            eventName,
            task: "coalesce mirror forge observations",
            summary: "coalesce mirror forge observations"
          }),
          createdAt: "2026-08-12T00:00:00.000Z"
        };
        const duplicate = {
          ...first,
          id: "observation_coalesced_outbox_duplicate",
          sourceObservationId: "observation_coalesced_outbox_duplicate",
          createdAt: "2026-08-12T00:05:00.000Z"
        };

        mirror.appendSkillForgeObservation(first);
        const canonical = mirror.appendSkillForgeObservation(duplicate);

        const records = readOutboxRecords(dir);
        expect(records).toHaveLength(2);
        // Producer identity and admitted provenance remain exact; only PostToolUse's
        // never-persisted embedding group is intentionally absent from the journal.
        const { embedding: _embedding, embeddingProvenance: _provenance, mintInputHash: _mintHash, ...persisted } = duplicate;
        expect(records[1]?.args[0]).toEqual(eventName === "PostToolUse" ? persisted : duplicate);
        expect(records[1]?.args[0]).toMatchObject({
          id: duplicate.id,
          sourceObservationId: duplicate.sourceObservationId,
          sourceReceiptIds: duplicate.sourceReceiptIds
        });
        expect(canonical).toEqual(duplicate);
        expect(mirror.snapshot().skillForgeObservations).toHaveLength(0);
      } finally {
        vi.useRealTimers();
      }
    }
  );

  it("pins capture as a strict subset of the legacy replay superset", () => {
    expect(new Set(OUTBOX_CAPTURE_METHODS).size).toBe(OUTBOX_CAPTURE_METHODS.length);
    expect(OUTBOX_CAPTURE_METHODS.every((method) => OUTBOX_WRITE_METHODS.includes(method))).toBe(true);
    expect(OUTBOX_CAPTURE_METHODS).not.toContain("appendSkillForgeCluster");
    expect(OUTBOX_WRITE_METHODS).toContain("appendSkillForgeCluster");
    expect(OUTBOX_CAPTURE_METHODS.length).toBeLessThan(OUTBOX_WRITE_METHODS.length);
  });
});

describe("appendOutboxRecord crash recovery", () => {
  it("recovers a stale sequence sidecar before reserving the next append", () => {
    const first = receipt(1001);
    const second = receipt(1002);
    const firstQueued = appendOutboxRecord(dir, "appendReceipt", [first]);
    const sidecarPath = join(dir, "outbox.seq.json");
    const sidecar = JSON.parse(readFileSync(sidecarPath, "utf8")) as {
      schemaVersion: number;
      activeSegment: string;
    };

    writeFileSync(sidecarPath, JSON.stringify({
      ...sidecar,
      schemaVersion: 1,
      nextSeq: firstQueued.seq
    }));

    const secondQueued = appendOutboxRecord(dir, "appendReceipt", [second]);

    expect(secondQueued.seq).toBe(2);
    expect(readOutboxRecords(dir).map((record) => record.seq)).toEqual([1, 2]);
    expect(JSON.parse(readFileSync(sidecarPath, "utf8"))).toMatchObject({ nextSeq: 3 });
  });

  it("reserves a sequence before the body append so an append failure leaves a safe gap", async () => {
    const segmentsDir = join(dir, "outbox.segments");
    const activeSegment = "00000000000000000001.jsonl";
    const activePath = join(segmentsDir, activeSegment);
    mkdirSync(activePath, { recursive: true });
    const sidecarPath = join(dir, "outbox.seq.json");
    writeFileSync(sidecarPath, JSON.stringify({
      schemaVersion: 2,
      nextSeq: 1,
      committedSeq: 0,
      activeSegment
    }));

    expect(() => appendOutboxRecord(dir, "appendReceipt", [receipt(1101)])).toThrow();
    expect(JSON.parse(readFileSync(sidecarPath, "utf8"))).toMatchObject({ nextSeq: 2, committedSeq: 0 });

    rmSync(activePath, { recursive: true, force: true });
    const gapOnlyDrain = await drainOutbox(dir, new InMemoryHubStore(createEmptyDataset()));
    expect(gapOnlyDrain).toMatchObject({ pushed: 0, lastSeq: 0, deferred: false });
    expect(readSyncState(dir).outboxDrain).toMatchObject({ classification: "empty", pendingBefore: 0, pendingAfter: 0 });

    const queued = appendOutboxRecord(dir, "appendReceipt", [receipt(1102)]);

    expect(queued.seq).toBe(2);
    expect(readOutboxRecords(dir).map((record) => record.seq)).toEqual([2]);
    expect(JSON.parse(readFileSync(sidecarPath, "utf8"))).toMatchObject({ nextSeq: 3, committedSeq: 2 });

    const target = new InMemoryHubStore(createEmptyDataset());
    const drained = await drainOutbox(dir, target);
    expect(drained).toMatchObject({ pushed: 1, lastSeq: 2, deferred: false });
    expect(readSyncState(dir).outboxDrain).toMatchObject({ pendingAfter: 0 });
    expect(target.snapshot().receipts.some((item) => item.toolName === "hub.batch.1102")).toBe(true);
  });
});

describe("drainOutbox batching", () => {
  it("reconciles stale and quarantined retry-ledger rows before an empty cycle", async () => {
    writeSyncState(dir, { schemaVersion: 1, lastPushedSeq: 5, pushedKeys: [] });
    writeFileSync(join(dir, "outbox.retry.json"), JSON.stringify({
      schemaVersion: 1,
      entries: [
        { seq: 1, key: "stale-old", method: "flush", classification: "flush", attempts: 338, lastError: "old", lastAttemptAt: "2026-07-10T00:00:00.000Z" },
        { seq: 5, key: "stale-equal", method: "flush", classification: "flush", attempts: 4, lastError: "old", lastAttemptAt: "2026-07-11T00:00:00.000Z" },
        { seq: 6, key: "quarantined", method: "flush", classification: "flush", attempts: 3, lastError: "permanent", lastAttemptAt: "2026-07-12T00:00:00.000Z" }
      ]
    }));
    writeFileSync(join(dir, "outbox.dlq.jsonl"), `${JSON.stringify({
      schemaVersion: 2,
      failedAt: "2026-07-12T00:00:01.000Z",
      seq: 6,
      key: "quarantined",
      method: "appendReceipt",
      errorKind: "permanent",
      error: "invalid enum",
      record: {
        schemaVersion: 2,
        seq: 6,
        key: "quarantined",
        method: "appendReceipt",
        args: [],
        createdAt: "2026-07-12T00:00:00.000Z"
      }
    })}\n`);

    const result = await drainOutbox(dir, new InMemoryHubStore(createEmptyDataset()));

    expect(result).toMatchObject({ pushed: 0, skipped: 0, lastSeq: 5, deferred: false });
    expect(readOutboxRetryState(dir).entries).toEqual([]);
    expect(JSON.parse(readFileSync(join(dir, "outbox.retry.json"), "utf8"))).toEqual({
      schemaVersion: 1,
      entries: []
    });
  });

  it("deduplicates pending retry-ledger rows by sequence while preserving the newest cause and attempt ceiling", async () => {
    writeFileSync(join(dir, "outbox.retry.json"), JSON.stringify({
      schemaVersion: 1,
      entries: [
        { seq: 7, key: "old-batch-key", method: "flush", classification: "flush", attempts: 338, lastError: "old conflict", lastAttemptAt: "2026-07-11T00:00:00.000Z" },
        { seq: 7, key: "new-record-key", method: "appendReceipt", classification: "replay-retryable", attempts: 2, lastError: "new timeout", lastAttemptAt: "2026-07-12T00:00:00.000Z" }
      ]
    }));

    await drainOutbox(dir, new InMemoryHubStore(createEmptyDataset()));

    expect(readOutboxRetryState(dir).entries).toEqual([
      expect.objectContaining({
        seq: 7,
        key: "new-record-key",
        method: "appendReceipt",
        classification: "replay-retryable",
        attempts: 338,
        lastError: "new timeout",
        lastAttemptAt: "2026-07-12T00:00:00.000Z"
      })
    ]);
    expect(JSON.parse(readFileSync(join(dir, "outbox.retry.json"), "utf8")).entries).toHaveLength(1);
  });

  it.each([
    { label: "missing", segment: undefined, method: "outbox.read", errorNeedle: "no parseable record" },
    { label: "unparseable", segment: "not-json\n", method: "outbox.parse", errorNeedle: "unparseable line" }
  ])("defers when the sequence sidecar advertises $label committed records", async ({ segment, method, errorNeedle }) => {
    writeFileSync(join(dir, "outbox.seq.json"), JSON.stringify({ schemaVersion: 2, nextSeq: 5, committedSeq: 4 }));
    if (segment !== undefined) {
      const segmentsDir = join(dir, "outbox.segments");
      const segmentPath = join(segmentsDir, "00000000000000000001.jsonl");
      mkdirSync(segmentsDir, { recursive: true });
      writeFileSync(segmentPath, segment);
    }

    const result = await drainOutbox(dir, new InMemoryHubStore(createEmptyDataset()));

    expect(result).toMatchObject({ pushed: 0, skipped: 0, lastSeq: 0, deferred: true });
    expect(result.errors).toMatchObject([
      { seq: 1, method, error: expect.stringContaining(errorNeedle) }
    ]);
    expect(readSyncState(dir).outboxDrain).toMatchObject({
      classification: "replay-deferred",
      ackedSeq: 0,
      pendingBefore: 4,
      pendingAfter: 4,
      firstBlocked: { seq: 1, method, classification: "replay-retryable" }
    });
  });

  it("does not replay past a malformed pending line or compact its evidence", async () => {
    const segmentsDir = join(dir, "outbox.segments");
    const segmentFile = "00000000000000000001.jsonl";
    const segmentPath = join(segmentsDir, segmentFile);
    const item = receipt(1202);
    const valid = JSON.stringify({
      schemaVersion: 2,
      seq: 2,
      operationId: "op_after_malformed",
      key: "op_after_malformed",
      method: "appendReceipt",
      args: [item],
      createdAt: "2026-07-11T00:00:00.000Z"
    });
    mkdirSync(segmentsDir, { recursive: true });
    writeFileSync(segmentPath, `not-json\n${valid}\n`);
    writeFileSync(join(dir, "outbox.seq.json"), JSON.stringify({
      schemaVersion: 2,
      nextSeq: 3,
      committedSeq: 2,
      activeSegment: segmentFile
    }));
    const before = readFileSync(segmentPath, "utf8");
    const target = new InMemoryHubStore(createEmptyDataset());

    const result = await drainOutbox(dir, target);

    expect(result).toMatchObject({ pushed: 0, skipped: 0, lastSeq: 0, deferred: true });
    expect(result.errors).toMatchObject([{ method: "outbox.parse", error: expect.stringContaining("unparseable line") }]);
    expect(readSyncState(dir)).toMatchObject({
      lastPushedSeq: 0,
      outboxDrain: { classification: "replay-deferred", firstBlocked: { method: "outbox.parse" } }
    });
    expect(target.snapshot().receipts.some((candidate) => candidate.id === item.id)).toBe(false);
    expect(readFileSync(segmentPath, "utf8")).toBe(before);
  });

  it("keeps an existing duplicate-sequence group atomic across drain and flush limits", async () => {
    const first = receipt(2001);
    const second = receipt(2002);
    appendOutboxRecord(dir, "appendReceipt", [first]);
    appendOutboxRecord(dir, "appendReceipt", [second]);
    const segmentPath = join(dir, "outbox.segments", segmentFiles()[0]!);
    const duplicateGroup = readFileSync(segmentPath, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    duplicateGroup[1]!.seq = duplicateGroup[0]!.seq;
    writeFileSync(segmentPath, `${duplicateGroup.map((record) => JSON.stringify(record)).join("\n")}\n`);
    const target = new InMemoryHubStore(createEmptyDataset());
    const flush = vi.fn(async () => undefined);

    const result = await drainOutbox(dir, target, flush, {
      maxRecordsPerDrain: 1,
      maxRecordsPerFlush: 1
    });

    expect(result).toMatchObject({ pushed: 2, skipped: 0, lastSeq: 1, deferred: false });
    expect(flush).toHaveBeenCalledTimes(1);
    expect(target.snapshot().receipts.map((item) => item.id)).toEqual(expect.arrayContaining([first.id, second.id]));
    expect(readOutboxRecords(dir)).toEqual([]);
  });

  it("checkpoints a flushed duplicate-sequence prefix without acknowledging its retryable twin", async () => {
    const first = receipt(3001);
    const permanent = receipt(3002);
    const retryable = receipt(3003);
    const firstQueued = appendOutboxRecord(dir, "appendReceipt", [first]);
    appendOutboxRecord(dir, "appendReceipt", [permanent]);
    appendOutboxRecord(dir, "appendReceipt", [retryable]);
    const segmentPath = join(dir, "outbox.segments", segmentFiles()[0]!);
    const duplicateGroup = readFileSync(segmentPath, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    duplicateGroup[1]!.seq = duplicateGroup[0]!.seq;
    duplicateGroup[2]!.seq = duplicateGroup[0]!.seq;
    writeFileSync(segmentPath, `${duplicateGroup.map((record) => JSON.stringify(record)).join("\n")}\n`);

    class MixedOutcomeStore extends InMemoryHubStore {
      retryHealthy = false;

      override appendReceipt(item: Parameters<InMemoryHubStore["appendReceipt"]>[0]) {
        if (item.id === permanent.id) throw new Error("invalid permanent receipt");
        if (item.id === retryable.id && !this.retryHealthy) throw new RetryableOutboxError("supabase 503");
        return super.appendReceipt(item);
      }
    }

    const target = new MixedOutcomeStore(createEmptyDataset());
    const flush = vi.fn(async () => undefined);
    const firstDrain = await drainOutbox(dir, target, flush, {
      maxRecordsPerDrain: 1,
      maxRecordsPerFlush: 1
    });

    expect(firstDrain).toMatchObject({ pushed: 1, skipped: 0, lastSeq: 0, deferred: true });
    expect(flush).toHaveBeenCalledTimes(1);
    expect(readSyncState(dir)).toMatchObject({
      lastPushedSeq: 0,
      pushedKeys: [firstQueued.key]
    });
    expect(target.snapshot().receipts.map((item) => item.id)).toEqual([first.id]);
    expect(readOutboxDeadLetters(dir)).toEqual([]);
    expect(readOutboxRecords(dir)).toHaveLength(3);
    expect(readOutboxRetryState(dir).entries).toHaveLength(1);

    target.retryHealthy = true;
    const secondDrain = await drainOutbox(dir, target, flush, {
      maxRecordsPerDrain: 1,
      maxRecordsPerFlush: 1
    });

    expect(secondDrain).toMatchObject({ pushed: 1, skipped: 2, lastSeq: 1, deferred: false });
    expect(flush).toHaveBeenCalledTimes(2);
    expect(target.snapshot().receipts.map((item) => item.id)).toEqual(expect.arrayContaining([first.id, retryable.id]));
    expect(readOutboxDeadLetters(dir)).toHaveLength(1);
    expect(readOutboxDeadLetters(dir)[0]).toMatchObject({ key: duplicateGroup[1]!.key, seq: 1 });
    expect(readOutboxRecords(dir)).toEqual([]);
    expect(readOutboxRetryState(dir).entries).toEqual([]);
  });

  it("flushes each bounded batch", async () => {
    appendReceipts(25);
    const flush = vi.fn(async () => undefined);

    const result = await drainOutbox(dir, new InMemoryHubStore(createEmptyDataset()), flush, {
      maxRecordsPerFlush: 10
    });

    expect(result).toMatchObject({ pushed: 25, skipped: 0, lastSeq: 25, deferred: false });
    expect(flush).toHaveBeenCalledTimes(3);
  });

  it("turns a never-resolving flush into a retryable per-batch deadline", async () => {
    vi.useFakeTimers();
    vi.stubEnv("SERAI_OUTBOX_FLUSH_TIMEOUT_MS", "250");
    try {
      appendReceipts(1);
      let abortReason: unknown;
      const flush = vi.fn((signal: AbortSignal) => new Promise<void>(() => {
        signal.addEventListener("abort", () => {
          abortReason = signal.reason;
        }, { once: true });
      }));

      const draining = drainOutbox(dir, new InMemoryHubStore(createEmptyDataset()), flush);
      await vi.advanceTimersByTimeAsync(250);
      const result = await draining;

      expect(abortReason).toBeInstanceOf(OutboxFlushDeadlineError);
      expect(abortReason).toMatchObject({ name: "OutboxFlushDeadlineError", timeoutMs: 250 });
      expect(result).toMatchObject({ pushed: 0, skipped: 0, lastSeq: 0, deferred: true });
      expect(result.errors).toEqual([
        { seq: 1, method: "flush", error: "Outbox flush batch exceeded its 250ms deadline" }
      ]);
      expect(readOutboxRetryState(dir).entries).toMatchObject([
        { seq: 1, method: "flush", classification: "flush", attempts: 1 }
      ]);
      expect(readSyncState(dir).outboxDrain).toMatchObject({
        classification: "flush-deferred",
        ackedSeq: 0,
        firstBlocked: { seq: 1, method: "flush", classification: "flush", attempts: 1 }
      });
    } finally {
      vi.unstubAllEnvs();
      vi.useRealTimers();
    }
  });

  it("keeps an oversized DLQ record visible and receipts the oldest-generation loss on rotation", async () => {
    vi.stubEnv("SERAI_DLQ_MAX_BYTES", "1");
    let alarmObservedBeforeUnlink = false;
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation((message) => {
      if (String(message).includes("DLQ retention dropped generation")) {
        alarmObservedBeforeUnlink =
          existsSync(join(dir, "outbox.dlq.jsonl.1")) &&
          (readOutboxDlqStats(dir).loss?.droppedGenerations ?? 0) > 0;
      }
      return true;
    });
    try {
      for (let index = 0; index < 3; index += 1) {
        appendReceipts(1, 4000 + index);
        await drainOutbox(
          dir,
          new InMemoryHubStore(createEmptyDataset()),
          vi.fn(async () => {
            throw Object.assign(new Error("duplicate key value violates unique constraint test"), { code: "23505" });
          })
        );
      }

      const stats = readOutboxDlqStats(dir);
      expect(stats.generations).toBe(2);
      expect(stats.count).toBe(2);
      expect(stats.bytes).toBeGreaterThan(1);
      expect(stats.loss).toMatchObject({
        droppedGenerations: 1,
        droppedCount: 1,
        droppedSeqRange: { first: 1, last: 1 }
      });
      expect(stderr).toHaveBeenCalledWith(expect.stringContaining("DLQ retention dropped generation"));
      expect(alarmObservedBeforeUnlink).toBe(true);
    } finally {
      stderr.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it("warns when the DLQ crosses 80% before rotating or dropping a generation", async () => {
    const permanentFlush = vi.fn(async () => {
      throw Object.assign(new Error("duplicate key value violates unique constraint test"), { code: "23505" });
    });
    vi.stubEnv("SERAI_DLQ_MAX_BYTES", String(1024 * 1024));
    appendReceipts(1, 4100);
    await drainOutbox(dir, new InMemoryHubStore(createEmptyDataset()), permanentFlush);
    const firstBytes = statSync(join(dir, "outbox.dlq.jsonl")).size;
    vi.stubEnv("SERAI_DLQ_MAX_BYTES", String(Math.ceil(firstBytes * 2.2)));
    let warnedBeforeLoss = false;
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation((message) => {
      if (String(message).includes("DLQ at or above 80%")) {
        warnedBeforeLoss =
          !existsSync(join(dir, "outbox.dlq.jsonl.1")) &&
          readOutboxDlqStats(dir).loss === undefined;
      }
      return true;
    });
    try {
      appendReceipts(1, 4101);
      await drainOutbox(dir, new InMemoryHubStore(createEmptyDataset()), permanentFlush);
      expect(warnedBeforeLoss).toBe(true);
      const stats = readOutboxDlqStats(dir);
      expect(stats).toMatchObject({ generations: 1, count: 2 });
      expect(stats.loss).toBeUndefined();
    } finally {
      stderr.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it("acknowledges a recorded DLQ generation drop without erasing its loss evidence", async () => {
    vi.stubEnv("SERAI_DLQ_MAX_BYTES", "1");
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      for (let index = 0; index < 3; index += 1) {
        appendReceipts(1, 4200 + index);
        await drainOutbox(
          dir,
          new InMemoryHubStore(createEmptyDataset()),
          vi.fn(async () => {
            throw Object.assign(new Error("duplicate key value violates unique constraint test"), { code: "23505" });
          })
        );
      }
      const acknowledged = acknowledgeOutboxDlqLoss(dir, "2026-08-20T04:00:00.000Z");
      expect(acknowledged).toMatchObject({
        droppedGenerations: 1,
        droppedCount: 1,
        acknowledgedAt: "2026-08-20T04:00:00.000Z"
      });
      expect(readOutboxDlqStats(dir).loss).toEqual(acknowledged);
    } finally {
      stderr.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it("does not rotate at the exact DLQ cap and rotates only when the next line exceeds it", async () => {
    vi.stubEnv("SERAI_DLQ_MAX_BYTES", String(1024 * 1024));
    const permanentFlush = vi.fn(async () => {
      throw Object.assign(new Error("duplicate key value violates unique constraint test"), { code: "23505" });
    });
    try {
      appendReceipts(1, 4000);
      await drainOutbox(dir, new InMemoryHubStore(createEmptyDataset()), permanentFlush);
      const firstBytes = statSync(join(dir, "outbox.dlq.jsonl")).size;
      vi.stubEnv("SERAI_DLQ_MAX_BYTES", String(firstBytes * 2));

      appendReceipts(1, 4001);
      await drainOutbox(dir, new InMemoryHubStore(createEmptyDataset()), permanentFlush);
      expect(readOutboxDlqStats(dir)).toMatchObject({ generations: 1, count: 2, bytes: firstBytes * 2 });

      appendReceipts(1, 4002);
      await drainOutbox(dir, new InMemoryHubStore(createEmptyDataset()), permanentFlush);
      const rotated = readOutboxDlqStats(dir);
      expect(rotated).toMatchObject({ generations: 2, count: 3 });
      expect(rotated.loss).toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("never overlaps a retry with a timed-out flush that ignores abort", async () => {
    vi.useFakeTimers();
    try {
      appendReceipts(1);
      let settleFirst!: () => void;
      let active = 0;
      let maxActive = 0;
      const flush = vi.fn(async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        if (flush.mock.calls.length === 1) {
          await new Promise<void>((resolve) => {
            settleFirst = resolve;
          });
        }
        active -= 1;
      });
      const target = new InMemoryHubStore(createEmptyDataset());

      const firstPending = drainOutbox(dir, target, flush, {
        flushTimeoutMs: 100,
        flushSettlementTimeoutMs: 50
      });
      await vi.advanceTimersByTimeAsync(100);
      const first = await firstPending;
      expect(first).toMatchObject({ deferred: true, lastSeq: 0 });

      const secondPending = drainOutbox(dir, target, flush, {
        flushTimeoutMs: 100,
        flushSettlementTimeoutMs: 50
      });
      await vi.advanceTimersByTimeAsync(50);
      const second = await secondPending;
      expect(second).toMatchObject({ deferred: true, lastSeq: 0 });
      expect(second.errors[0]).toMatchObject({ method: "flush-settlement" });
      expect(flush).toHaveBeenCalledTimes(1);
      expect(maxActive).toBe(1);

      settleFirst();
      await vi.runAllTimersAsync();
      const third = await drainOutbox(dir, target, flush, {
        flushTimeoutMs: 100,
        flushSettlementTimeoutMs: 50
      });
      expect(third).toMatchObject({ deferred: false, lastSeq: 1 });
      expect(flush).toHaveBeenCalledTimes(2);
      expect(maxActive).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("takes over a flush wedged past the ceiling instead of deferring forever", async () => {
    // Reproduces the Jul 14 wedge: a store flush that hangs AND ignores its abort
    // signal keeps the settlement slot occupied forever, so every later drain used to
    // defer with "previous flush still running". Past the wedge ceiling the stuck
    // flush must be abandoned and the next drain must take over and push.
    vi.useFakeTimers();
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      appendReceipts(1);
      // call 1 hangs forever and ignores abort (the poison store call); calls 2+ succeed.
      const flush = vi.fn(async (_signal: AbortSignal) => {
        if (flush.mock.calls.length === 1) {
          await new Promise<void>(() => {}); // never settles, ignores abort
        }
      });
      const target = new InMemoryHubStore(createEmptyDataset());

      const firstPending = drainOutbox(dir, target, flush, {
        flushTimeoutMs: 100,
        flushSettlementTimeoutMs: 50,
        flushWedgeCeilingMs: 1_000
      });
      await vi.advanceTimersByTimeAsync(100); // per-batch deadline fires; flush 1 still hung
      expect(await firstPending).toMatchObject({ deferred: true, lastSeq: 0 });

      // Advance past the wedge ceiling while the first flush is still in-flight.
      await vi.advanceTimersByTimeAsync(1_000);
      const second = await drainOutbox(dir, target, flush, {
        flushTimeoutMs: 100,
        flushSettlementTimeoutMs: 50,
        flushWedgeCeilingMs: 1_000
      });

      // Takeover: the second drain did NOT defer — it re-pushed and advanced the HWM.
      expect(second).toMatchObject({ deferred: false, lastSeq: 1, pushed: 1 });
      expect(flush).toHaveBeenCalledTimes(2);
      expect(readSyncState(dir).lastPushedSeq).toBe(1);
      expect(stderr).toHaveBeenCalledWith(expect.stringContaining("mirror outbox flush wedged"));
      // The wedge reason is retryable — abandoning it and re-pushing is safe, not a failure.
      expect(new OutboxFlushWedgeError(1_100, 1_000)).toBeInstanceOf(RetryableOutboxError);
      // Idempotence guarantee that makes takeover safe: replay dedups by
      // seq (scan starts after lastPushedSeq) + operationId/key (pushedKeys), so
      // even if the abandoned flush is secretly still running, the receipt lands once.
      expect(target.snapshot().receipts).toHaveLength(1);
    } finally {
      stderr.mockRestore();
      vi.useRealTimers();
    }
  });

  it("still defers a slow-but-not-yet-wedged flush within the ceiling", async () => {
    // Guard the boundary: below the ceiling the prior-flush guard must keep deferring
    // (no overlap), exactly as before — the watchdog only fires past the ceiling.
    vi.useFakeTimers();
    try {
      appendReceipts(1);
      let settleFirst!: () => void;
      const flush = vi.fn(async () => {
        if (flush.mock.calls.length === 1) {
          await new Promise<void>((resolve) => { settleFirst = resolve; });
        }
      });
      const target = new InMemoryHubStore(createEmptyDataset());
      const firstPending = drainOutbox(dir, target, flush, {
        flushTimeoutMs: 100,
        flushSettlementTimeoutMs: 50,
        flushWedgeCeilingMs: 60_000
      });
      await vi.advanceTimersByTimeAsync(100);
      expect(await firstPending).toMatchObject({ deferred: true, lastSeq: 0 });

      const secondPending = drainOutbox(dir, target, flush, {
        flushTimeoutMs: 100,
        flushSettlementTimeoutMs: 50,
        flushWedgeCeilingMs: 60_000
      });
      await vi.advanceTimersByTimeAsync(50);
      const second = await secondPending;
      expect(second).toMatchObject({ deferred: true, lastSeq: 0 });
      expect(second.errors[0]).toMatchObject({ method: "flush-settlement" });
      expect(flush).toHaveBeenCalledTimes(1);

      settleFirst();
      await vi.runAllTimersAsync();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    {
      label: "missing workspace",
      error: () => new Error("Workspace not found for SupabaseHubStore: ws_removed"),
      errorKind: "permanent",
      // Something is wrong, so the drain reports growth and the operator gets an alarm.
      dlqGrowth: 1
    },
    {
      // A secondary unique collision does not prove the replayed row exists. Treating every
      // 23505 as "already applied" can silently acknowledge a missing receipt.
      label: "secondary unique-key conflict",
      error: () => Object.assign(new Error('duplicate key value violates unique constraint "tool_call_receipts_ledger_sequence_uidx"'), { code: "23505" }),
      errorKind: "permanent",
      dlqGrowth: 1
    },
    {
      label: "invalid enum value",
      error: () => Object.assign(new Error("invalid input value for enum workflow_live_kind: subagent"), { code: "22P02" }),
      errorKind: "permanent",
      dlqGrowth: 1
    },
    {
      label: "check constraint rejection",
      error: () => Object.assign(new Error("new row violates check constraint workflow_live_kind_check"), { code: "23514" }),
      errorKind: "permanent",
      dlqGrowth: 1
    },
    {
      // Receipt reconciliation found the deterministic id but proved that its immutable
      // ledger identity differs. Retrying cannot change either side of that comparison.
      label: "receipt identity mismatch",
      error: () => new Error("tool_call_receipts atomic append reconciliation found receipt identity mismatch for receipt_abc"),
      errorKind: "permanent",
      dlqGrowth: 1
    }
  ])("quarantines a $label flush failure as $errorKind", async ({ error, errorKind, dlqGrowth }) => {
    appendReceipts(1);
    const failure = error();
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const result = await drainOutbox(
        dir,
        new InMemoryHubStore(createEmptyDataset()),
        vi.fn(async () => { throw failure; })
      );

      expect(result).toMatchObject({ pushed: 0, skipped: 1, lastSeq: 1, deferred: false });
      expect(result.errors).toMatchObject([{ seq: 1, method: "flush" }]);
      expect(readOutboxDeadLetters(dir)).toMatchObject([
        { seq: 1, method: "appendReceipt", errorKind, error: expect.stringContaining(failure.message) }
      ]);
      expect(readOutboxRetryState(dir).entries).toEqual([]);
      expect(readSyncState(dir).outboxDrain).toMatchObject({
        classification: "completed-with-errors",
        ackedSeq: 1,
        pendingAfter: 0,
        dlqGrowth
      });
      expect(stderr).toHaveBeenCalledWith(expect.stringContaining(`quarantined ${errorKind} flush failure seq=1`));
    } finally {
      stderr.mockRestore();
    }
  });

  it("does not mistake a receipt ledger-sequence collision for a durably applied replay", async () => {
    const [queued] = appendReceipts(1);
    if (!queued) throw new Error("expected a queued receipt fixture");
    const durableReceiptIds = new Set(["different-receipt-owning-the-sequence"]);
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const result = await drainOutbox(
        dir,
        new InMemoryHubStore(createEmptyDataset()),
        vi.fn(async () => {
          if (durableReceiptIds.has(queued.id)) return;
          // Another receipt owns the candidate sequence, but the outbox receipt itself is absent.
          // The unique violation therefore cannot establish the replay intent.
          throw Object.assign(new Error('tool_call_receipts insert failed: duplicate key value violates unique constraint "tool_call_receipts_ledger_sequence_uidx"'), { code: "23505" });
        })
      );

      expect(durableReceiptIds.has(queued.id)).toBe(false);
      expect(result).toMatchObject({ pushed: 0, skipped: 1, lastSeq: 1, deferred: false });
      const letters = readOutboxDeadLetters(dir);
      expect(letters).toMatchObject([
        { seq: 1, method: "appendReceipt", errorKind: "permanent" }
      ]);
      expect(readOutboxDlqStats(dir).byErrorKind).toMatchObject({ permanent: 1 });
      expect(readOutboxDlqStats(dir).byErrorKind["already-applied"]).toBeUndefined();
      expect(readSyncState(dir).outboxDrain).toMatchObject({
        classification: "completed-with-errors",
        ackedSeq: 1,
        dlqGrowth: 1,
        pendingAfter: 0
      });
      expect(stderr).toHaveBeenCalledWith(expect.stringContaining("quarantined permanent flush failure seq=1"));
    } finally {
      stderr.mockRestore();
    }
  });

  it("isolates a permanent flush poison pill without quarantining good batch neighbors", async () => {
    const queued = appendReceipts(3);
    const poison = queued[1]!;
    class PendingReceiptStore extends InMemoryHubStore {
      readonly pendingReceiptIds: string[] = [];

      override appendReceipt(item: Parameters<InMemoryHubStore["appendReceipt"]>[0]) {
        this.pendingReceiptIds.push(item.id);
        return super.appendReceipt(item);
      }
    }
    const target = new PendingReceiptStore(createEmptyDataset());
    const flush = vi.fn(async () => {
      const pending = target.pendingReceiptIds.splice(0);
      if (pending.includes(poison.id)) {
        throw Object.assign(new Error("new row violates check constraint coach_suppressions_scope_check"), { code: "23514" });
      }
    });
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const result = await drainOutbox(dir, target, flush);

      expect(result).toMatchObject({ pushed: 2, skipped: 1, lastSeq: 3, deferred: false });
      expect(flush).toHaveBeenCalledTimes(4);
      expect(readOutboxDeadLetters(dir)).toMatchObject([
        { seq: 2, method: "appendReceipt", errorKind: "permanent", record: { args: [{ id: poison.id }] } }
      ]);
      expect(readOutboxRecords(dir)).toEqual([]);
      expect(readOutboxRetryState(dir).entries).toEqual([]);
      expect(readSyncState(dir).outboxDrain).toMatchObject({ ackedSeq: 3, dlqGrowth: 1 });
      expect(stderr).toHaveBeenCalledTimes(1);
    } finally {
      stderr.mockRestore();
    }
  });

  it("preserves earlier batch checkpoints when a later flush fails", async () => {
    const queued = appendReceipts(35);
    class TrackingStore extends InMemoryHubStore {
      readonly appendedIds: string[] = [];

      override appendReceipt(item: Parameters<InMemoryHubStore["appendReceipt"]>[0]) {
        this.appendedIds.push(item.id);
        return super.appendReceipt(item);
      }
    }
    const target = new TrackingStore(createEmptyDataset());
    const flush = vi.fn(async () => {
      if (flush.mock.calls.length === 3) throw new Error("supabase 503");
    });

    const failed = await drainOutbox(dir, target, flush, { maxRecordsPerFlush: 10 });

    expect(failed).toMatchObject({ pushed: 20, lastSeq: 20, deferred: true });
    expect(readSyncState(dir)).toMatchObject({
      lastPushedSeq: 20,
      outboxDrain: { classification: "flush-deferred", ackedSeq: 20 }
    });
    expect(readSyncState(dir).pushedKeys).toHaveLength(20);

    const callsBeforeRetry = target.appendedIds.length;
    const healthyFlush = vi.fn(async () => undefined);
    const retried = await drainOutbox(dir, target, healthyFlush, { maxRecordsPerFlush: 10 });
    const retriedIds = target.appendedIds.slice(callsBeforeRetry);

    expect(retried).toMatchObject({ pushed: 15, lastSeq: 35, deferred: false });
    expect(retriedIds).not.toEqual(expect.arrayContaining(queued.slice(0, 20).map((item) => item.id)));
    expect(target.snapshot().receipts).toHaveLength(35);
  });

  it("reports success when a capped drain leaves a shrinking healthy backlog", async () => {
    appendReceipts(25);
    const target = new InMemoryHubStore(createEmptyDataset());

    const first = await drainOutbox(dir, target, undefined, {
      maxRecordsPerFlush: 10,
      maxRecordsPerDrain: 12
    });

    expect(first).toMatchObject({ pushed: 12, lastSeq: 12, deferred: false });
    expect(readSyncState(dir).outboxDrain).toMatchObject({
      classification: "success",
      ackedSeq: 12,
      pendingBefore: 25,
      pendingAfter: 13
    });

    const second = await drainOutbox(dir, target, undefined, {
      maxRecordsPerFlush: 10,
      maxRecordsPerDrain: 25
    });
    expect(second).toMatchObject({ pushed: 13, lastSeq: 25, deferred: false });
    expect(readSyncState(dir).outboxDrain?.pendingAfter).toBe(0);
  });

  it("reports falling-behind when concurrent writes replace every drained record", async () => {
    appendReceipts(12);
    const target = new InMemoryHubStore(createEmptyDataset());
    const flush = vi.fn(async () => {
      if (flush.mock.calls.length === 1) appendReceipts(12);
    });

    const drained = await drainOutbox(dir, target, flush, {
      maxRecordsPerFlush: 12,
      maxRecordsPerDrain: 12
    });

    expect(drained).toMatchObject({ pushed: 12, lastSeq: 12, deferred: false });
    expect(readSyncState(dir).outboxDrain).toMatchObject({
      classification: "falling-behind",
      ackedSeq: 12,
      pendingBefore: 12,
      pendingAfter: 12,
      // A clean replay still counts toward flush-batch recovery (see the next case).
      consecutiveSuccesses: 1
    });
  });

  it("keeps recovering a shrunken flush batch while a clean drain is falling behind", async () => {
    appendReceipts(12);
    const timestamp = "2026-08-27T20:00:00.000Z";
    writeSyncState(dir, {
      schemaVersion: 1,
      lastPushedSeq: 0,
      pushedKeys: [],
      outboxDrain: {
        attemptedAt: timestamp,
        completedAt: timestamp,
        classification: "flush-deferred",
        ackedSeq: 0,
        pushed: 0,
        skipped: 0,
        pendingBefore: 12,
        pendingAfter: 12,
        dlqBefore: 0,
        dlqAfter: 0,
        flushBatchSize: 3,
        consecutiveSuccesses: 0,
        errors: []
      }
    });
    const target = new InMemoryHubStore(createEmptyDataset());
    const flush = vi.fn(async () => {
      if (flush.mock.calls.length === 1) appendReceipts(12);
    });

    const drained = await drainOutbox(dir, target, flush, {
      maxRecordsPerFlush: 12,
      maxRecordsPerDrain: 12
    });

    // Every flush ACKed, so the halved batch must keep growing back: holding it at the
    // floor exactly when writers outpace the drain would make the backlog worse.
    expect(drained).toMatchObject({ pushed: 12, deferred: false, errors: [] });
    expect(flush).toHaveBeenCalledTimes(4);
    expect(readSyncState(dir).outboxDrain).toMatchObject({
      classification: "falling-behind",
      pendingBefore: 12,
      pendingBeforeEstimateKind: "exact",
      pendingAfter: 12,
      pendingAfterEstimateKind: "exact",
      flushBatchSize: 6,
      consecutiveSuccesses: 1
    });
  });

  it("does not report falling-behind from a saturated fallback estimate when the backlog shrank", async () => {
    appendReceipts(30);
    // No readable sequence sidecar: the pending estimate falls back to a bounded scan that
    // saturates at maxRecordsPerDrain + 1 both before and after this drain.
    rmSync(join(dir, "outbox.seq.json"));
    const target = new InMemoryHubStore(createEmptyDataset());

    const drained = await drainOutbox(dir, target, async () => undefined, {
      maxRecordsPerFlush: 12,
      maxRecordsPerDrain: 12
    });

    expect(drained).toMatchObject({ pushed: 12, lastSeq: 12, deferred: false });
    expect(readOutboxRecords(dir, 12)).toHaveLength(18);
    expect(readSyncState(dir).outboxDrain).toMatchObject({
      classification: "success",
      ackedSeq: 12,
      pendingBeforeEstimateKind: "saturated",
      pendingAfterEstimateKind: "saturated",
      consecutiveSuccesses: 1
    });
  });

  it("reads back only a known estimate kind from persisted drain diagnostics", () => {
    const timestamp = "2026-10-01T00:00:00.000Z";
    const readBack = (kinds: Record<string, unknown>) => {
      writeSyncState(dir, {
        ...readSyncState(dir),
        outboxDrain: {
          attemptedAt: timestamp,
          completedAt: timestamp,
          classification: "success",
          ackedSeq: 0,
          pushed: 0,
          skipped: 0,
          pendingBefore: 1,
          pendingAfter: 0,
          dlqBefore: 0,
          dlqAfter: 0,
          flushBatchSize: 3,
          consecutiveSuccesses: 0,
          errors: [],
          ...kinds
        } as never
      });
      return readSyncState(dir).outboxDrain;
    };

    expect(readBack({ pendingBeforeEstimateKind: "saturated", pendingAfterEstimateKind: "exact" })).toMatchObject({
      pendingBeforeEstimateKind: "saturated",
      pendingAfterEstimateKind: "exact"
    });
    // State written before the fields existed stays readable and gains nothing.
    const legacy = readBack({});
    expect(legacy).toMatchObject({ classification: "success", pendingBefore: 1, pendingAfter: 0 });
    expect(legacy).not.toHaveProperty("pendingBeforeEstimateKind");
    expect(legacy).not.toHaveProperty("pendingAfterEstimateKind");
    // An unknown value is dropped, never passed through as a kind.
    const unknown = readBack({ pendingBeforeEstimateKind: "approximate", pendingAfterEstimateKind: 1 });
    expect(unknown).toMatchObject({ classification: "success", pendingBefore: 1, pendingAfter: 0 });
    expect(unknown).not.toHaveProperty("pendingBeforeEstimateKind");
    expect(unknown).not.toHaveProperty("pendingAfterEstimateKind");
  });

  it("replays a legacy derived-cluster record instead of dead-lettering it", async () => {
    const cluster = {
      ...createDemoDataset().skillForgeClusters[0]!,
      id: "cluster_legacy_replay",
      workflowFingerprint: "wf_legacy_replay"
    };
    writeFileSync(join(dir, "outbox.jsonl"), `${JSON.stringify({
      schemaVersion: 2,
      seq: 1,
      operationId: "op_legacy_cluster",
      key: "op_legacy_cluster",
      method: "appendSkillForgeCluster",
      args: [cluster],
      createdAt: "2026-07-11T00:00:00.000Z"
    })}\n`);
    const target = new InMemoryHubStore(createEmptyDataset());

    const result = await drainOutbox(dir, target, undefined, { maxRecordsPerFlush: 1 });

    expect(result).toMatchObject({ pushed: 1, skipped: 0, lastSeq: 1, deferred: false });
    expect(target.snapshot().skillForgeClusters).toContainEqual(cluster);
    expect(readOutboxDeadLetters(dir)).toEqual([]);
  });

  // --- Poison-pill escape: one bad record must not wedge the whole queue -------
  // 2026-07-25: a replayed cross-tenant session-intent write failed with an error the
  // classifier could not prove permanent, so it was retried forever at the head of the
  // queue and ~8,900 later records stopped syncing behind it.
  describe("retry budget", () => {
    it("quarantines a record whose retry budget runs out and drains the queue behind it", async () => {
      const poison = receipt(9001);
      const behind = receipt(9002);
      appendOutboxRecord(dir, "appendReceipt", [poison]);
      appendOutboxRecord(dir, "appendReceipt", [behind]);

      class AlwaysRetryableStore extends InMemoryHubStore {
        override appendReceipt(item: Parameters<InMemoryHubStore["appendReceipt"]>[0]) {
          if (item.id === poison.id) throw new RetryableOutboxError("supabase 503");
          return super.appendReceipt(item);
        }
      }
      const target = new AlwaysRetryableStore(createEmptyDataset());

      // Four drains burn the budget without giving up; the queue stays blocked.
      for (let attempt = 1; attempt < 5; attempt += 1) {
        const deferred = await drainOutbox(dir, target, undefined, { maxRecordsPerFlush: 1 });
        expect(deferred).toMatchObject({ pushed: 0, deferred: true });
        expect(readOutboxDeadLetters(dir)).toEqual([]);
        expect(target.snapshot().receipts).toEqual([]);
        expect(readOutboxRetryState(dir).entries[0]).toMatchObject({ seq: 1, attempts: attempt });
      }

      // The fifth exhausts it: quarantine, advance, and drain the record behind it.
      const result = await drainOutbox(dir, target, undefined, { maxRecordsPerFlush: 1 });

      expect(result).toMatchObject({ pushed: 1, skipped: 1, lastSeq: 2, deferred: false });
      const letters = readOutboxDeadLetters(dir);
      expect(letters).toHaveLength(1);
      expect(letters[0]).toMatchObject({
        seq: 1,
        errorKind: "attempts-exhausted",
        error: expect.stringContaining("gave up after 5 attempts")
      });
      expect(target.snapshot().receipts.map((item) => item.id)).toEqual([behind.id]);
      // The quarantined seq must not keep raising "outbox retry record(s) pending".
      expect(readOutboxRetryState(dir).entries).toEqual([]);
      expect(readOutboxDlqStats(dir).byErrorKind).toMatchObject({ "attempts-exhausted": 1 });
    });

    it.each([
      {
        label: "a cross-tenant tenancy refusal",
        message: "Session e6e6fdb0 is bound to a different workspace/actor/project scope; refusing a cross-tenant session-intent write."
      },
      {
        label: "an enum validation rejection",
        message: 'workflow_live_items upsert failed: invalid input value for enum workflow_live_kind: "subagent"'
      },
      {
        // An immutability guard: the row exists with a different payload, so replay can never
        // reconcile. Observed live re-driving the 2026-07-25 backlog, where burning the full
        // budget on each one advanced the queue at roughly one record per five cycles.
        label: "an immutable-payload conflict",
        message: "Persisted skill outcome event skill_outcome_abc_2026-07-16T12:03:40.283Z_0 differs from its replay payload."
      }
    ])("quarantines $label immediately instead of spending the retry budget", async ({ message }) => {
      const rejected = receipt(9101);
      const behind = receipt(9102);
      appendOutboxRecord(dir, "appendReceipt", [rejected]);
      appendOutboxRecord(dir, "appendReceipt", [behind]);

      class RejectingStore extends InMemoryHubStore {
        override appendReceipt(item: Parameters<InMemoryHubStore["appendReceipt"]>[0]) {
          if (item.id === rejected.id) throw new Error(message);
          return super.appendReceipt(item);
        }
      }
      const target = new RejectingStore(createEmptyDataset());

      const result = await drainOutbox(dir, target, undefined, { maxRecordsPerFlush: 1 });

      expect(result).toMatchObject({ deferred: false });
      expect(readOutboxDeadLetters(dir)).toMatchObject([{ seq: 1, errorKind: "permanent" }]);
      expect(readOutboxRetryState(dir).entries).toEqual([]);
      expect(target.snapshot().receipts.map((item) => item.id)).toEqual([behind.id]);
    });
  });
});

describe("readOutboxRecords segment bounds", () => {
  // 20s budget: appends ~1,700 receipts through real segment files — I/O-bound,
  // and the vitest default 5s times out on loaded CI runners (490ms locally).
  it("skips fully drained segments and limits ordered reads across a boundary", () => {
    appendReceipts(800, 900);
    const segments = segmentFiles();
    expect(segments.length).toBeGreaterThanOrEqual(3);
    const secondStart = Number(segments[1]!.slice(0, 20));
    const firstEnd = secondStart - 1;
    const firstPath = join(dir, "outbox.segments", segments[0]!);

    const acrossBoundary = readOutboxRecords(dir, secondStart - 3, { limit: 5 });
    expect(acrossBoundary.map((record) => record.seq)).toEqual([
      secondStart - 2,
      secondStart - 1,
      secondStart,
      secondStart + 1,
      secondStart + 2
    ]);

    const sentinelSeq = 999_999;
    writeFileSync(firstPath, `${JSON.stringify({
      schemaVersion: 2,
      seq: sentinelSeq,
      operationId: "op_should_never_be_read",
      key: "op_should_never_be_read",
      method: "appendReceipt",
      args: [],
      createdAt: "2026-07-11T00:00:00.000Z"
    })}\n`);
    writeSyncState(dir, { schemaVersion: 1, lastPushedSeq: firstEnd, pushedKeys: [] });

    const afterDrainedSegment = readOutboxRecords(dir, firstEnd, { limit: 5 });
    expect(afterDrainedSegment).toHaveLength(5);
    expect(afterDrainedSegment.map((record) => record.seq)).toEqual(
      Array.from({ length: 5 }, (_, index) => secondStart + index)
    );
    expect(afterDrainedSegment.some((record) => record.seq === sentinelSeq)).toBe(false);
  }, 20_000);

  it("handles empty limits, missing files, and garbage lines", () => {
    expect(readOutboxRecords(dir, 0, { limit: 0 })).toEqual([]);
    expect(readOutboxRecords(join(dir, "missing"), 0, { limit: 5 })).toEqual([]);
    writeFileSync(join(dir, "outbox.jsonl"), "garbage\n{\"torn\":\n");
    expect(readOutboxRecords(dir, 0, { limit: 5 })).toEqual([]);
    expect(readFileSync(join(dir, "outbox.jsonl"), "utf8")).toContain("garbage");
  });
});
