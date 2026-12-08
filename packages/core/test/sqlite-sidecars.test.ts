import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BenchExperimentEventRecord, BenchTraceRecord } from "../src/bench-trace/index.js";
import { createDemoDataset } from "../src/fixtures.js";
import { createReceipt } from "../src/receipt.js";
import type { LatencySpanRecord } from "../src/latency/index.js";
import { openSqliteDatabase, type SqliteDatabase } from "../src/store/sqlite-schema.js";
import { SqliteHubStore } from "../src/store/sqlite.js";

const WORKSPACE_ID = "ws_demo";
const PROJECT_ID = "proj_serai";
const ACTOR_ID = "agent_codex";
const NOW = "2026-07-13T05:00:00.000Z";

function trace(): BenchTraceRecord {
  return {
    id: "00000000-0000-4000-8000-000000000901",
    at: NOW,
    workspaceId: WORKSPACE_ID,
    projectId: PROJECT_ID,
    actorId: ACTOR_ID,
    surface: "codex",
    sessionRef: "sqlite-sidecar-session",
    decisionKind: "hints.skills",
    inputsRef: {},
    payload: { kind: "hints.skills", limit: 3, candidates: [] },
    timingMs: 12,
    tuningVersion: "default",
    codeVersion: "test"
  };
}

function experiment(): BenchExperimentEventRecord {
  return {
    id: "00000000-0000-4000-8000-000000000902",
    at: NOW,
    completedAt: NOW,
    workspaceId: WORKSPACE_ID,
    projectId: PROJECT_ID,
    runId: "sqlite-sidecar-run",
    adapter: "codex",
    battery: "sqlite-sidecar-v1",
    codeVersion: "test",
    tuningVersion: "default",
    runStatus: "completed",
    expectedArmCells: 1,
    scenarioId: "sqlite-sidecar-scenario",
    arm: "hub-candidate",
    scorerVersion: "score-v1",
    traceRefs: [trace().id]
  };
}

function latency(): LatencySpanRecord {
  return {
    id: "00000000-0000-4000-8000-000000000903",
    traceId: trace().id,
    at: NOW,
    workspaceId: WORKSPACE_ID,
    projectId: PROJECT_ID,
    actorId: ACTOR_ID,
    surface: "codex",
    sessionRef: "sqlite-sidecar-session",
    unitKind: "store",
    unitName: "sqlite.sidecar",
    startOffsetMs: 0,
    durationMs: 4,
    status: "ok",
    codeVersion: "test",
    sampleRate: 1
  };
}

describe("SqliteHubStore sidecar durability", () => {
  let directory: string;
  let databasePath: string;
  const stores: SqliteHubStore[] = [];

  beforeEach(() => {
    directory = realpathSync(mkdtempSync(join(tmpdir(), "serai-sqlite-sidecars-")));
    databasePath = join(directory, "hub.sqlite");

});

  afterEach(() => {
    for (const store of stores.splice(0)) {
      try {
        store.close();
      } catch {
        // A test may close a store before reopening the database.
      }
    }
    rmSync(directory, { recursive: true, force: true });
  });

  function open(): SqliteHubStore {
    const store = new SqliteHubStore(createDemoDataset(), databasePath);
    stores.push(store);
    return store;
  }

  function close(store: SqliteHubStore): void {
    store.close();
    stores.splice(stores.indexOf(store), 1);
  }

  it("round-trips all bench sidecars across restart with idempotent hashes and filters", async () => {
    const first = open();
    const traceRecord = trace();
    const experimentRecord = experiment();
    const latencyRecord = latency();

    await first.appendBenchTraces([traceRecord, traceRecord]);
    await first.appendBenchExperimentEvents([experimentRecord, experimentRecord]);
    await first.appendBenchLatencySpans([latencyRecord, latencyRecord]);
    expect(first.snapshot().benchLatencySpans).toContainEqual(latencyRecord);
    close(first);

    const second = open();
    await expect(second.listBenchTraces({
      workspaceId: WORKSPACE_ID,
      sessionRef: "sqlite-sidecar-session"
    })).resolves.toEqual([traceRecord]);
    await expect(second.listBenchExperimentEvents({
      workspaceId: WORKSPACE_ID,
      scenarioId: "sqlite-sidecar-scenario"
    })).resolves.toEqual([experimentRecord]);
    await expect(second.listBenchLatencySpans({
      workspaceId: WORKSPACE_ID,
      unitKind: "store"
    })).resolves.toEqual([latencyRecord]);

    await second.appendBenchTraces([traceRecord]);
    await second.appendBenchExperimentEvents([experimentRecord]);
    await second.appendBenchLatencySpans([latencyRecord]);
    close(second);

    const database = openSqliteDatabase(databasePath);
    try {
      expect(database.prepare(
        "SELECT kind, count(*) AS count FROM store_sidecar_records GROUP BY kind ORDER BY kind"
      ).all()).toEqual([
        { kind: "bench-experiment", count: 1 },
        { kind: "bench-latency-span", count: 1 },
        { kind: "bench-trace", count: 1 }
      ]);
    } finally {
      database.close();
    }
  });

  it("does not fetch unchanged sidecar payloads during an ordinary receipt write", async () => {
    const populated = open();
    await populated.appendBenchLatencySpans([latency()]);
    await populated.proposeWorkspaceTuningOverride({
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      actorId: ACTOR_ID,
      surface: "codex",
      values: { "embedding.defaultBatchConcurrency": 3 }
    });
    close(populated);

    const store = open();
    const database = (store as unknown as { database: SqliteDatabase }).database;
    const prepare = vi.spyOn(database, "prepare");
    store.appendReceipt(createReceipt({
      id: "00000000-0000-4000-8000-000000000907",
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      actorId: ACTOR_ID,
      sessionId: "sqlite-sidecar-write",
      toolName: "hub.sidecar_probe",
      riskLevel: "write",
      status: "executed",
      sequence: 1,
      input: { probe: true }
    }));

    const sidecarPayloadReads = prepare.mock.calls.filter(([sql]) =>
      String(sql).includes("payload_json") && String(sql).includes("store_sidecar_records")
    );
    expect(sidecarPayloadReads).toHaveLength(0);
  });

  it("projects the seed's own tuning overrides and latency spans so they survive every open", async () => {
    const seeded = createDemoDataset();
    const seededOverride = {
      id: "00000000-0000-4000-8000-000000000906",
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      revision: 4,
      values: { "embedding.defaultBatchConcurrency": 5 },
      status: "active" as const,
      proposedBy: ACTOR_ID,
      proposedAt: NOW,
      activatedAt: NOW,
      reason: "seeded override"
    };
    const seededSpan = latency();
    seeded.workspaceTuningOverrides.push(seededOverride);
    seeded.benchLatencySpans.push(seededSpan);

    const first = new SqliteHubStore(seeded, databasePath);
    stores.push(first);
    // The read path is the sidecar table alone, so a seed record with no row is invisible here.
    await expect(first.listWorkspaceTuningOverrides({ workspaceId: WORKSPACE_ID })).resolves.toEqual([
      expect.objectContaining({ id: seededOverride.id, revision: 4, status: "active" })
    ]);
    await expect(first.listBenchLatencySpans({ workspaceId: WORKSPACE_ID })).resolves.toEqual([seededSpan]);
    close(first);

    // Reopening with the same seed must not duplicate: appendSidecarRecords dedupes by record hash.
    const second = new SqliteHubStore(seeded, databasePath);
    stores.push(second);
    await expect(second.listWorkspaceTuningOverrides({ workspaceId: WORKSPACE_ID })).resolves.toEqual([
      expect.objectContaining({ id: seededOverride.id, revision: 4, status: "active" })
    ]);
    await expect(second.listBenchLatencySpans({ workspaceId: WORKSPACE_ID })).resolves.toEqual([seededSpan]);
    close(second);

    const database = openSqliteDatabase(databasePath);
    try {
      expect(database.prepare(
        "SELECT kind, count(*) AS count FROM store_sidecar_records WHERE record_id IN (?, ?) " +
        "GROUP BY kind ORDER BY kind"
      ).all(seededOverride.id, seededSpan.id)).toEqual([
        { kind: "bench-latency-span", count: 1 },
        { kind: "workspace-tuning-override", count: 1 }
      ]);
    } finally {
      database.close();
    }
  });

  it("commits tuning proposal, receipts, activation, and sidecar versions atomically across restarts", async () => {
    const first = open();
    const proposal = await first.proposeWorkspaceTuningOverride({
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      actorId: ACTOR_ID,
      surface: "codex",
      values: { "embedding.defaultBatchConcurrency": 3 },
      reason: "SQLite sidecar candidate"
    });
    first.decideApproval({
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      actorId: ACTOR_ID,
      approvalId: proposal.approval.id,
      decision: "approved",
      decidedBy: "user_avenox",
      ownerOverride: true
    });
    close(first);

    const second = open();
    const activated = await second.activateWorkspaceTuningOverride({
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      actorId: ACTOR_ID,
      revisionId: proposal.override.id,
      approvalId: proposal.approval.id
    });
    expect(activated.override).toMatchObject({ revision: 1, status: "active" });
    close(second);

    const third = open();
    await expect(third.getActiveWorkspaceTuningOverride(WORKSPACE_ID)).resolves.toMatchObject({
      id: proposal.override.id,
      revision: 1,
      status: "active"
    });
    const next = await third.proposeWorkspaceTuningOverride({
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      actorId: ACTOR_ID,
      surface: "codex",
      values: { "embedding.defaultBatchConcurrency": 4 }
    });
    expect(next.override.revision).toBe(2);
    close(third);

    const database = openSqliteDatabase(databasePath);
    try {
      expect(database.prepare(
        "SELECT count(*) AS count FROM store_sidecar_records " +
        "WHERE kind = 'workspace-tuning-override' AND record_id = ?"
      ).get(proposal.override.id)).toEqual({ count: 2 });
      expect(database.prepare(
        "SELECT count(*) AS count FROM tool_call_receipts"
      ).get()).toMatchObject({ count: expect.any(Number) });
      expect(database.prepare(
        "SELECT count(*) AS count FROM store_events"
      ).get()).toMatchObject({ count: expect.any(Number) });
    } finally {
      database.close();
    }
  });
});


describe("SqliteHubStore sidecar concurrency and rollback", () => {
  it("serializes competing tuning proposals against the latest SQLite sidecar revision", async () => {
    const directory = mkdtempSync(join(tmpdir(), "serai-sqlite-sidecars-concurrency-"));
    const databasePath = join(directory, "hub.sqlite");
    const left = new SqliteHubStore(createDemoDataset(), databasePath);
    const right = new SqliteHubStore(createDemoDataset(), databasePath);
    try {
      const first = await left.proposeWorkspaceTuningOverride({
        workspaceId: WORKSPACE_ID,
        projectId: PROJECT_ID,
        actorId: ACTOR_ID,
        surface: "codex",
        values: { "embedding.defaultBatchConcurrency": 3 }
      });
      const second = await right.proposeWorkspaceTuningOverride({
        workspaceId: WORKSPACE_ID,
        projectId: PROJECT_ID,
        actorId: ACTOR_ID,
        surface: "codex",
        values: { "embedding.defaultBatchConcurrency": 4 }
      });

      expect(first.override.revision).toBe(1);
      expect(second.override.revision).toBe(2);
      await expect(left.listWorkspaceTuningOverrides({
        workspaceId: WORKSPACE_ID
      })).resolves.toEqual([
        expect.objectContaining({ id: second.override.id, revision: 2 }),
        expect.objectContaining({ id: first.override.id, revision: 1 })
      ]);
    } finally {
      left.close();
      right.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("rolls receipts, events, RAM, and tuning sidecar back when sidecar persistence fails", async () => {
    const directory = mkdtempSync(join(tmpdir(), "serai-sqlite-sidecars-rollback-"));
    const databasePath = join(directory, "hub.sqlite");
    const setup = openSqliteDatabase(databasePath);
    setup.exec(`
      CREATE TRIGGER fail_tuning_sidecar_insert
      BEFORE INSERT ON store_sidecar_records
      FOR EACH ROW
      WHEN NEW.kind = 'workspace-tuning-override'
      BEGIN
        SELECT RAISE(ABORT, 'forced tuning sidecar failure');
      END;
    `);
    setup.close();

    const store = new SqliteHubStore(createDemoDataset(), databasePath);
    try {
      const receiptIds = store.snapshot().receipts.map((receipt) => receipt.id);
      const approvalIds = store.snapshot().approvals.map((approval) => approval.id);

      await expect(store.proposeWorkspaceTuningOverride({
        workspaceId: WORKSPACE_ID,
        projectId: PROJECT_ID,
        actorId: ACTOR_ID,
        surface: "codex",
        values: { "embedding.defaultBatchConcurrency": 3 }
      })).rejects.toThrow(/forced tuning sidecar failure/);

      expect(store.snapshot().receipts.map((receipt) => receipt.id)).toEqual(receiptIds);
      expect(store.snapshot().approvals.map((approval) => approval.id)).toEqual(approvalIds);
      expect(store.snapshot().workspaceTuningOverrides).toEqual([]);
    } finally {
      store.close();
    }

    const database = openSqliteDatabase(databasePath);
    try {
      expect(database.prepare(
        "SELECT count(*) AS count FROM store_sidecar_records"
      ).get()).toEqual({ count: 0 });
      expect(database.prepare(
        "SELECT count(*) AS count FROM store_events"
      ).get()).toEqual({ count: 0 });
      expect(database.prepare(
        "SELECT count(*) AS count FROM tool_call_receipts"
      ).get()).toEqual({ count: createDemoDataset().receipts.length });
    } finally {
      database.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});


describe("SqliteHubStore bench sidecar transaction rollback", () => {
  it("rolls back an earlier bench insert when a later record in the batch fails", async () => {
    const directory = mkdtempSync(join(tmpdir(), "serai-sqlite-bench-rollback-"));
    const databasePath = join(directory, "hub.sqlite");
    const setup = openSqliteDatabase(databasePath);
    setup.exec(`
      CREATE TRIGGER fail_second_bench_trace
      BEFORE INSERT ON store_sidecar_records
      FOR EACH ROW
      WHEN NEW.kind = 'bench-trace'
        AND NEW.record_id = '00000000-0000-4000-8000-000000000905'
      BEGIN
        SELECT RAISE(ABORT, 'forced second bench trace failure');
      END;
    `);
    setup.close();

    const store = new SqliteHubStore(createDemoDataset(), databasePath);
    const first = trace();
    const second = { ...trace(), id: "00000000-0000-4000-8000-000000000905" };
    try {
      await expect(store.appendBenchTraces([first, second])).rejects.toThrow(
        /forced second bench trace failure/
      );
      await expect(store.listBenchTraces({
        workspaceId: WORKSPACE_ID
      })).resolves.toEqual([]);
    } finally {
      store.close();
    }

    const database = openSqliteDatabase(databasePath);
    try {
      expect(database.prepare(
        "SELECT count(*) AS count FROM store_sidecar_records WHERE kind = 'bench-trace'"
      ).get()).toEqual({ count: 0 });
    } finally {
      database.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
