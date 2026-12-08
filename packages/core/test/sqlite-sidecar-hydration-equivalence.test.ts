import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { BenchExperimentEventRecord, BenchTraceRecord } from "../src/bench-trace/index.js";
import { createDemoDataset } from "../src/fixtures.js";
import type { LatencySpanRecord } from "../src/latency/index.js";
import { createReceipt } from "../src/receipt.js";
import { openSqliteDatabase } from "../src/store/sqlite-schema.js";
import { SqliteHubStore } from "../src/store/sqlite.js";
import type { WorkspaceTuningOverrideRecord } from "../src/tuning/types.js";
import type { HubDataset, MemoryRecord } from "../src/types.js";

// Every SQLite write projects two sidecar kinds (latency spans, tuning overrides) into the
// dataset. That projection used to re-read and re-verify every row of both kinds on every
// write; it now reads only the rows added since the last write. These tests hold the
// incremental projection to the full one: after every kind of write, after writes that fail
// and roll back, and after another connection or another process appended rows, the in-memory
// dataset must equal what a fresh open of the same file reads from scratch, and an edit made to
// a live sidecar row must not survive the next journaled write.

const WORKSPACE_ID = "ws_demo";
const PROJECT_ID = "proj_serai";
const ACTOR_ID = "agent_codex";
const AT = "2026-07-13T05:00:00.000Z";

const SEEDED_SPAN_ID = "31000000-0000-4000-8000-000000000001";
const SEEDED_OVERRIDE_ID = "31000000-0000-4000-8000-000000000002";

function makeSpan(id: string, durationMs = 4): LatencySpanRecord {
  return {
    id, traceId: "hydration-" + id, at: AT, workspaceId: WORKSPACE_ID, projectId: PROJECT_ID,
    actorId: ACTOR_ID, surface: "codex", sessionRef: "hydration-" + id, unitKind: "store",
    unitName: "sqlite.hydration", startOffsetMs: 0, durationMs, status: "ok", codeVersion: "test",
    sampleRate: 1
  };
}

function makeOverride(
  id: string,
  revision: number,
  status: WorkspaceTuningOverrideRecord["status"]
): WorkspaceTuningOverrideRecord {
  return {
    id, workspaceId: WORKSPACE_ID, projectId: PROJECT_ID, revision,
    values: { "embedding.defaultBatchConcurrency": revision }, status, proposedBy: ACTOR_ID,
    proposedAt: AT, reason: "hydration " + id + " " + status
  } as WorkspaceTuningOverrideRecord;
}

function makeTrace(id: string): BenchTraceRecord {
  return {
    id, at: AT, workspaceId: WORKSPACE_ID, projectId: PROJECT_ID, actorId: ACTOR_ID,
    surface: "codex", sessionRef: "hydration-" + id, decisionKind: "hints.skills", inputsRef: {},
    payload: { kind: "hints.skills", limit: 3, candidates: [] }, timingMs: 12,
    tuningVersion: "default", codeVersion: "test"
  };
}

function makeExperiment(id: string): BenchExperimentEventRecord {
  return {
    id, at: AT, completedAt: AT, workspaceId: WORKSPACE_ID, projectId: PROJECT_ID,
    runId: "hydration-run", adapter: "codex", battery: "hydration-v1", codeVersion: "test",
    tuningVersion: "default", runStatus: "completed", expectedArmCells: 1,
    scenarioId: "hydration-scenario", arm: "hub-candidate", scorerVersion: "score-v1",
    traceRefs: []
  };
}

function makeMemory(id: string): MemoryRecord {
  return {
    id, workspaceId: WORKSPACE_ID, scope: "global", namespace: "project.fact",
    subject: "subject-" + id, content: "hydration probe", confidence: 1, source: "human",
    createdAt: AT
  };
}

function makeReceipt(id: string, sessionId: string) {
  return createReceipt({
    id, workspaceId: WORKSPACE_ID, projectId: PROJECT_ID, actorId: ACTOR_ID, sessionId,
    toolName: "hub.hydration_probe", riskLevel: "write", status: "executed", input: { id }
  });
}

/** The demo seed plus one seeded span and one seeded active override, the same on every open. */
function seed(): HubDataset {
  const dataset = createDemoDataset();
  dataset.benchLatencySpans.push(makeSpan(SEEDED_SPAN_ID));
  dataset.workspaceTuningOverrides.push({
    ...makeOverride(SEEDED_OVERRIDE_ID, 4, "active"), activatedAt: AT
  });
  return dataset;
}

/** What a caller holding live rows can do to the two projected sidecar collections. */
function scribble(dataset: HubDataset, mark: string): void {
  for (const span of dataset.benchLatencySpans) {
    span.durationMs = 987_654;
    span.unitName = mark;
  }
  for (const override of dataset.workspaceTuningOverrides) {
    override.reason = mark;
    (override.values as Record<string, unknown>)[mark] = 1;
  }
  dataset.benchLatencySpans.push(makeSpan("scribbled-" + mark));
  dataset.benchLatencySpans.reverse();
  dataset.workspaceTuningOverrides.reverse();
}

interface SidecarInternals {
  appendSidecarRecords(kind: string, records: readonly unknown[], allowRecordVersions?: boolean): unknown[];
  hydrateSidecarProjections(): void;
  committedProjection: HubDataset;
}

class ProbeStore extends SqliteHubStore {
  live(): HubDataset {
    return this.dataset;
  }

  committed(): HubDataset {
    return (this as unknown as SidecarInternals).committedProjection;
  }

  /** Insert real sidecar rows inside a write transaction, optionally project them, then fail. */
  failAfterSidecarInsert(mark: string, projectInside: boolean): void {
    const internals = this as unknown as SidecarInternals;
    this.mutate(() => {
      internals.appendSidecarRecords("bench-latency-span", [makeSpan("rolled-back-span-" + mark)]);
      internals.appendSidecarRecords(
        "workspace-tuning-override",
        [
          makeOverride("rolled-back-override-" + mark, 90, "proposed"),
          { ...makeOverride(SEEDED_OVERRIDE_ID, 4, "superseded"), reason: "rolled back " + mark }
        ],
        true
      );
      if (projectInside) {
        internals.hydrateSidecarProjections();
        expect(this.dataset.benchLatencySpans.map((span) => span.id)).toContain("rolled-back-span-" + mark);
      }
      throw new Error(`sidecar write failed ${mark}`);
    });
  }
}

describe("SqliteHubStore incremental sidecar hydration equals a full rehydrate", () => {
  let directory: string;
  let databasePath: string;
  const stores: SqliteHubStore[] = [];

  beforeEach(() => {
    directory = realpathSync(mkdtempSync(join(tmpdir(), "serai-sqlite-hydration-")));
    databasePath = join(directory, "hub.sqlite");
  });

  afterEach(() => {
    for (const store of stores.splice(0)) {
      try {
        store.close();
      } catch {
        // Already closed by the test.
      }
    }
    rmSync(directory, { recursive: true, force: true });
  });

  function track<T extends SqliteHubStore>(store: T): T {
    stores.push(store);
    return store;
  }

  /** A fresh open has no cursor: it reads and verifies every sidecar row from scratch. */
  function fullRehydrate(): HubDataset {
    const reopened = new SqliteHubStore(seed(), databasePath);
    try {
      return reopened.snapshot();
    } finally {
      reopened.close();
    }
  }

  function expectEqualsFullRehydrate(store: ProbeStore, step: string): HubDataset {
    const full = fullRehydrate();
    const live = store.snapshot();
    // Order included: the projection is an array, and a snapshot hash covers its order.
    expect(JSON.stringify(live.benchLatencySpans), `${step}: latency spans`)
      .toBe(JSON.stringify(full.benchLatencySpans));
    expect(JSON.stringify(live.workspaceTuningOverrides), `${step}: tuning overrides`)
      .toBe(JSON.stringify(full.workspaceTuningOverrides));
    expect(live, `${step}: in-memory dataset differs from a fresh reopen`).toEqual(full);
    expect(JSON.stringify(store.committed()), `${step}: committed image`).toBe(JSON.stringify(store.live()));
    return full;
  }

  let probeCount = 0;
  /**
   * After `step` the store must equal a full rehydrate. Then the live sidecar rows are edited in
   * place and one journaled write runs: the full projection re-read the table on every write and
   * so dropped such edits, and the incremental one must drop them too.
   */
  function expectHydrationSurvives(store: ProbeStore, step: string): void {
    expectEqualsFullRehydrate(store, step);

    probeCount += 1;
    const mark = `leak-${probeCount}`;
    scribble(store.live(), mark);
    store.appendMemory(makeMemory(`hydration-probe-${probeCount}`));
    const full = expectEqualsFullRehydrate(store, `${step}, then a journaled write over edited live rows`);
    const sidecars = JSON.stringify([full.benchLatencySpans, full.workspaceTuningOverrides]);
    expect(sidecars).not.toContain("leak-");
    expect(sidecars).not.toContain("scribbled-");
    expect(sidecars).not.toContain("987654");
  }

  async function approveAndActivate(store: SqliteHubStore, values: Record<string, number>): Promise<string> {
    const proposal = await store.proposeWorkspaceTuningOverride({
      workspaceId: WORKSPACE_ID, projectId: PROJECT_ID, actorId: ACTOR_ID, surface: "codex", values
    });
    store.decideApproval({
      workspaceId: WORKSPACE_ID, projectId: PROJECT_ID, actorId: ACTOR_ID,
      approvalId: proposal.approval.id, decision: "approved", decidedBy: "user_avenox",
      ownerOverride: true
    });
    await store.activateWorkspaceTuningOverride({
      workspaceId: WORKSPACE_ID, projectId: PROJECT_ID, actorId: ACTOR_ID,
      revisionId: proposal.override.id, approvalId: proposal.approval.id
    });
    return proposal.override.id;
  }

  it("matches a fresh reopen after every kind of write, rolled-back writes and a peer connection", async () => {
    const store = track(new ProbeStore(seed(), databasePath));
    const peer = track(new SqliteHubStore(seed(), databasePath));
    expect(store.snapshot().benchLatencySpans.map((span) => span.id)).toEqual([SEEDED_SPAN_ID]);
    expectHydrationSurvives(store, "first open of a seeded store");

    store.appendReceipt(makeReceipt("32000000-0000-4000-8000-000000000001", "hydration-own"));
    expectHydrationSurvives(store, "a receipt append that adds no sidecar row");

    await store.appendBenchLatencySpans([makeSpan("own-span-1"), makeSpan("own-span-2")]);
    expectHydrationSurvives(store, "appending latency spans");

    // Same ids again, one with different content: the table keeps the first row per span id.
    await store.appendBenchLatencySpans([makeSpan("own-span-1"), makeSpan("own-span-2", 77), makeSpan("own-span-3")]);
    expect(store.snapshot().benchLatencySpans.find((span) => span.id === "own-span-2")?.durationMs).toBe(4);
    expectHydrationSurvives(store, "re-appending existing latency span ids");

    await store.appendBenchTraces([makeTrace("33000000-0000-4000-8000-000000000001")]);
    await store.appendBenchExperimentEvents([makeExperiment("33000000-0000-4000-8000-000000000002")]);
    expectHydrationSurvives(store, "appending sidecar kinds that are not projected");

    const proposal = await store.proposeWorkspaceTuningOverride({
      workspaceId: WORKSPACE_ID, projectId: PROJECT_ID, actorId: ACTOR_ID, surface: "codex",
      values: { "embedding.defaultBatchConcurrency": 3 }
    });
    expect(proposal.override.revision).toBe(5);
    expectHydrationSurvives(store, "proposing a tuning override");

    // Activation writes a new version of the proposed override and of the seeded active one.
    const activatedId = await approveAndActivate(store, { "embedding.defaultBatchConcurrency": 6 });
    const afterActivation = store.snapshot().workspaceTuningOverrides;
    expect(afterActivation.find((record) => record.id === activatedId)?.status).toBe("active");
    expect(afterActivation.find((record) => record.id === SEEDED_OVERRIDE_ID)?.status).toBe("superseded");
    expect(afterActivation.map((record) => record.id).indexOf(SEEDED_OVERRIDE_ID)).toBe(0);
    expectHydrationSurvives(store, "activating a tuning override over the seeded one");

    store.importWorkspaceTuningOverrideVersions([
      makeOverride("imported-override", 20, "proposed"),
      makeOverride("imported-override", 20, "rejected")
    ]);
    expect(store.snapshot().workspaceTuningOverrides.find((record) => record.id === "imported-override")?.status)
      .toBe("rejected");
    expectHydrationSurvives(store, "importing two versions of one override");

    await expect(store.activateWorkspaceTuningOverride({
      workspaceId: WORKSPACE_ID, projectId: PROJECT_ID, actorId: ACTOR_ID,
      revisionId: proposal.override.id, approvalId: "not-the-approval"
    })).rejects.toThrow(/requires approval/);
    expectHydrationSurvives(store, "a refused activation");

    expect(() => store.failAfterSidecarInsert("plain", false)).toThrow("sidecar write failed plain");
    expect(store.snapshot().benchLatencySpans.map((span) => span.id)).not.toContain("rolled-back-span-plain");
    expectHydrationSurvives(store, "a rolled-back write that inserted sidecar rows");

    expect(() => store.failAfterSidecarInsert("projected", true)).toThrow("sidecar write failed projected");
    expect(store.snapshot().benchLatencySpans.map((span) => span.id)).not.toContain("rolled-back-span-projected");
    expect(store.snapshot().workspaceTuningOverrides.map((record) => record.id))
      .not.toContain("rolled-back-override-projected");
    expectHydrationSurvives(store, "a rolled-back write that had projected its own sidecar rows");

    // A failed write projected three rows of its own and rolled back. Before this store writes
    // again a peer commits four rows, which take the same sequence numbers and one more: a cursor
    // left where the failed write put it would skip the peer's first three rows and keep the
    // rolled-back ones.
    expect(() => store.failAfterSidecarInsert("reused", true)).toThrow("sidecar write failed reused");
    await peer.appendBenchLatencySpans([makeSpan("peer-reuse-1"), makeSpan("peer-reuse-2")]);
    peer.importWorkspaceTuningOverrideVersions([
      makeOverride("peer-reuse-override", 31, "proposed"),
      makeOverride("peer-reuse-override", 31, "rejected")
    ]);
    store.appendReceipt(makeReceipt("32000000-0000-4000-8000-000000000003", "hydration-own"));
    expect(store.snapshot().benchLatencySpans.map((span) => span.id))
      .toEqual(expect.arrayContaining(["peer-reuse-1", "peer-reuse-2"]));
    expect(store.snapshot().benchLatencySpans.map((span) => span.id)).not.toContain("rolled-back-span-reused");
    expect(store.snapshot().workspaceTuningOverrides.map((record) => record.id))
      .not.toContain("rolled-back-override-reused");
    expectHydrationSurvives(store, "a peer reusing the sequence numbers of a rolled-back projection");

    await peer.appendBenchLatencySpans([makeSpan("peer-span-1")]);
    peer.importWorkspaceTuningOverrideVersions([makeOverride("peer-override", 30, "proposed")]);
    store.appendReceipt(makeReceipt("32000000-0000-4000-8000-000000000002", "hydration-own"));
    expect(store.snapshot().benchLatencySpans.map((span) => span.id)).toContain("peer-span-1");
    expect(store.snapshot().workspaceTuningOverrides.map((record) => record.id)).toContain("peer-override");
    expectHydrationSurvives(store, "a write that first folded in a peer's sidecar rows");

    await peer.appendBenchLatencySpans([makeSpan("peer-span-2")]);
    expect(() => store.failAfterSidecarInsert("after-peer", true)).toThrow("sidecar write failed after-peer");
    // The peer's committed span stays; only the failed write's own rows are undone.
    expect(store.snapshot().benchLatencySpans.map((span) => span.id)).toContain("peer-span-2");
    expect(store.snapshot().benchLatencySpans.map((span) => span.id)).not.toContain("rolled-back-span-after-peer");
    expectHydrationSurvives(store, "a rolled-back write that had folded in a peer's sidecar rows");

    await peer.appendBenchLatencySpans([makeSpan("peer-span-3")]);
    await approveAndActivate(peer, { "embedding.defaultBatchConcurrency": 7 });
    store.syncFromDisk();
    expect(store.snapshot().benchLatencySpans.map((span) => span.id)).toContain("peer-span-3");
    expectHydrationSurvives(store, "a refresh from disk after a peer's sidecar writes");
  });

  it("keeps its prior view when a new sidecar row fails verification, without a half-updated projection", async () => {
    const store = track(new ProbeStore(seed(), databasePath));
    const peer = track(new SqliteHubStore(seed(), databasePath));
    await store.appendBenchLatencySpans([makeSpan("own-span-1")]);
    store.appendReceipt(makeReceipt("34000000-0000-4000-8000-000000000001", "hydration-own"));
    const before = store.snapshot();

    // A valid span followed by an override row whose stored hash does not match its payload.
    await peer.appendBenchLatencySpans([makeSpan("peer-span-before-bad-row")]);
    const database = openSqliteDatabase(databasePath);
    try {
      database.prepare(
        "INSERT INTO store_sidecar_records(" +
        "kind, record_id, record_hash, workspace_id, project_id, recorded_at, payload_json" +
        ") VALUES (?, ?, ?, ?, ?, ?, ?)"
      ).run(
        "workspace-tuning-override", "tampered-override", "0".repeat(64), WORKSPACE_ID, PROJECT_ID, AT,
        JSON.stringify(makeOverride("tampered-override", 40, "proposed"))
      );
    } finally {
      database.close();
    }

    for (const attempt of [1, 2]) {
      expect(
        () => store.appendReceipt(makeReceipt(`34000000-0000-4000-8000-00000000001${attempt}`, "hydration-own")),
        `attempt ${attempt}`
      ).toThrow(/SQLite sidecar workspace-tuning-override sequence \d+ failed payload hash verification\./);
      expect(store.snapshot(), `attempt ${attempt}`).toEqual(before);
      expect(JSON.stringify(store.committed())).toBe(JSON.stringify(store.live()));
    }
    expect(() => store.syncFromDisk()).toThrow(/failed payload hash verification/);
    expect(store.snapshot()).toEqual(before);
    // A full rehydrate refuses the same row: the incremental read did not skip verification.
    expect(() => fullRehydrate()).toThrow(/failed payload hash verification/);
  });

  it("folds in sidecar rows another process appended, on a write and on a refresh", () => {
    const store = track(new ProbeStore(seed(), databasePath));
    store.appendReceipt(makeReceipt("35000000-0000-4000-8000-000000000001", "hydration-own"));
    const fixtureHome = join(directory, "home");
    for (const name of ["home", "config", "cache", "data", "tmp"]) mkdirSync(join(directory, name));

    const runChild = (round: number): void => {
      const script = `
        import { createDemoDataset } from "./src/fixtures.js";
        import { SqliteHubStore } from "./src/store/sqlite.js";
        const dataset = createDemoDataset();
        dataset.benchLatencySpans.push(${JSON.stringify(makeSpan(SEEDED_SPAN_ID))});
        dataset.workspaceTuningOverrides.push(${JSON.stringify({ ...makeOverride(SEEDED_OVERRIDE_ID, 4, "active"), activatedAt: AT })});
        const store = new SqliteHubStore(dataset, ${JSON.stringify(databasePath)});
        await store.appendBenchLatencySpans([${JSON.stringify(makeSpan(`child-span-${round}`))}]);
        await store.appendBenchTraces([${JSON.stringify(makeTrace(`36000000-0000-4000-8000-00000000000${round}`))}]);
        store.importWorkspaceTuningOverrideVersions([
          ${JSON.stringify(makeOverride(`child-override-${round}`, 50 + round, "proposed"))},
          ${JSON.stringify({ ...makeOverride(SEEDED_OVERRIDE_ID, 4, "superseded"), reason: `child ${round}` })}
        ]);
        store.close();
      `;
      execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", script], {
        cwd: realpathSync(join(import.meta.dirname, "..")),
        env: {
          HOME: fixtureHome,
          XDG_CONFIG_HOME: join(directory, "config"),
          XDG_CACHE_HOME: join(directory, "cache"),
          XDG_DATA_HOME: join(directory, "data"),
          TMPDIR: join(directory, "tmp")
        },
        timeout: 100_000,
        stdio: "pipe"
      });
    };

    runChild(1);
    expect(store.snapshot().benchLatencySpans.map((span) => span.id)).not.toContain("child-span-1");
    store.appendReceipt(makeReceipt("35000000-0000-4000-8000-000000000002", "hydration-own"));
    expect(store.snapshot().benchLatencySpans.map((span) => span.id)).toContain("child-span-1");
    expect(store.snapshot().workspaceTuningOverrides.find((record) => record.id === SEEDED_OVERRIDE_ID)?.reason)
      .toBe("child 1");
    expectHydrationSurvives(store, "a write after another process appended sidecar rows");

    runChild(2);
    store.syncFromDisk();
    expect(store.snapshot().benchLatencySpans.map((span) => span.id)).toContain("child-span-2");
    expect(store.snapshot().workspaceTuningOverrides.map((record) => record.id)).toContain("child-override-2");
    expectHydrationSurvives(store, "a refresh after another process appended sidecar rows");

    runChild(3);
    expect(() => store.failAfterSidecarInsert("after-child", true)).toThrow("sidecar write failed after-child");
    expect(store.snapshot().benchLatencySpans.map((span) => span.id)).toContain("child-span-3");
    expectHydrationSurvives(store, "a rolled-back write after another process appended sidecar rows");
  }, 240_000);
});
