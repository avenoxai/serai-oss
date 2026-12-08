import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDemoDataset } from "../src/fixtures.js";
import { InMemoryHubStore, JsonlHubStore } from "../src/store.js";
import {
  buildBenchExperimentEventRow,
  buildBenchTraceRow,
  mapBenchExperimentEventRow,
  mapBenchTraceRow
} from "../src/supabase-store.js";
import type { BenchExperimentEventRecord, BenchTraceRecord } from "../src/bench-trace/index.js";

const WORKSPACE_ID = "ws_demo";
const PROJECT_ID = "proj_serai";
const OTHER_PROJECT_ID = "proj_other";
const UUID_WORKSPACE_ID = "5e1a0000-0000-4000-8000-00000000a001";
const UUID_PROJECT_ID = "5e1a0000-0000-4000-8000-00000000b002";
const UUID_ACTOR_ID = "5e1a0000-0000-4000-8000-00000000c003";

function trace(id: string, overrides: Partial<BenchTraceRecord> = {}): BenchTraceRecord {
  return {
    id,
    at: "2026-06-12T09:00:00.000Z",
    workspaceId: WORKSPACE_ID,
    projectId: PROJECT_ID,
    actorId: "actor_demo",
    surface: "codex",
    sessionRef: "session-a",
    decisionKind: "hints.skills",
    inputsRef: {},
    payload: { kind: "hints.skills", limit: 3, candidates: [] },
    timingMs: 12,
    tuningVersion: "default",
    codeVersion: "dev",
    ...overrides
  };
}

function event(id: string, overrides: Partial<BenchExperimentEventRecord> = {}): BenchExperimentEventRecord {
  return {
    id,
    at: "2026-06-12T09:00:00.000Z",
    completedAt: "2026-06-12T09:01:00.000Z",
    workspaceId: WORKSPACE_ID,
    projectId: PROJECT_ID,
    runId: "run-a",
    adapter: "codex",
    battery: "core-v1",
    codeVersion: "abc123",
    tuningVersion: "candidate-v1",
    runStatus: "completed",
    expectedArmCells: 1,
    scenarioId: "scenario-a",
    arm: "hub-candidate",
    scorerVersion: "score-v1",
    seed: "seed-a",
    traceRefs: ["00000000-0000-4000-8000-000000000001"],
    metadata: { sample: true },
    ...overrides
  };
}

async function exerciseStore(makeStore: () => InMemoryHubStore | JsonlHubStore): Promise<void> {
  const store = makeStore();
  const records = [
    trace("00000000-0000-4000-8000-000000000003", {
      at: "2026-06-12T09:00:02.000Z",
      sessionRef: "session-b",
      decisionKind: "retrieval.rank",
      payload: {
        kind: "retrieval.rank",
        arm: "in-memory",
        queryHash: "hash-a",
        sourceWeights: {},
        pureSemantic: false,
        exactMatch: false,
        appliedResourceLinkCount: 0,
        candidates: []
      }
    }),
    trace("00000000-0000-4000-8000-000000000001", { at: "2026-06-12T09:00:00.000Z" }),
    trace("00000000-0000-4000-8000-000000000002", { at: "2026-06-12T09:00:00.000Z" }),
    trace("00000000-0000-4000-8000-000000000004", { projectId: OTHER_PROJECT_ID })
  ];

  await store.appendBenchTraces(records);
  await store.appendBenchTraces([records[0]!]);

  await expect(store.listBenchTraces({ workspaceId: "missing" })).resolves.toEqual([]);
  await expect(store.listBenchTraces({ workspaceId: WORKSPACE_ID })).resolves.toEqual([
    records[1],
    records[2],
    records[3],
    records[0]
  ]);
  await expect(store.listBenchTraces({ workspaceId: WORKSPACE_ID, projectId: PROJECT_ID })).resolves.toEqual([
    records[1],
    records[2],
    records[0]
  ]);
  await expect(store.listBenchTraces({ workspaceId: WORKSPACE_ID, sessionRef: "session-b" })).resolves.toEqual([records[0]]);
  await expect(store.listBenchTraces({ workspaceId: WORKSPACE_ID, decisionKind: "retrieval.rank" })).resolves.toEqual([records[0]]);
  await expect(store.listBenchTraces({ workspaceId: WORKSPACE_ID, since: "2026-06-12T09:00:01.000Z" })).resolves.toEqual([records[0]]);
  await expect(store.listBenchTraces({ workspaceId: WORKSPACE_ID, limit: 2.8 })).resolves.toEqual([records[1], records[2]]);
  await expect(store.listBenchTraces({ workspaceId: WORKSPACE_ID, limit: Number.NaN })).resolves.toHaveLength(4);
  await expect(store.listBenchTraces({ workspaceId: WORKSPACE_ID, limit: -1 })).resolves.toEqual([]);
}

describe("BenchTraceRepository", () => {
  let tempDirs: string[] = [];

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-12T09:00:00.000Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
    for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
    tempDirs = [];
  });

  function tempStorePath(): string {
    const dir = mkdtempSync(join(tmpdir(), "serai-bench-trace-store-"));
    tempDirs.push(dir);
    return join(dir, "hub.jsonl");
  }

  it("round-trips bench traces through the in-memory side-channel with filters, ordering, caps, and idempotency", async () => {
    await exerciseStore(() => new InMemoryHubStore(createDemoDataset()));
  });

  it("round-trips bench traces through JSONL sibling files without changing the main log", async () => {
    const filePath = tempStorePath();
    await exerciseStore(() => new JsonlHubStore(createDemoDataset(), filePath));

    expect(existsSync(`${filePath}.bench-traces.jsonl`)).toBe(true);
    expect(existsSync(filePath)).toBe(false);
  });

  it("persists JSONL bench traces across store reopen and dedupes replayed ids on read", async () => {
    const filePath = tempStorePath();
    const first = new JsonlHubStore(createDemoDataset(), filePath);
    const record = trace("00000000-0000-4000-8000-000000000010");

    await first.appendBenchTraces([record, record]);
    const second = new JsonlHubStore(createDemoDataset(), filePath);

    await expect(second.listBenchTraces({ workspaceId: WORKSPACE_ID })).resolves.toEqual([record]);
  });

  it.each(["missing-newline", "torn-record"])("repairs a %s bench tail before appending and preserves deduplication", async (tail) => {
    const path = tempStorePath();
    const first = trace("00000000-0000-4000-8000-000000000301");
    const second = trace("00000000-0000-4000-8000-000000000302");
    writeFileSync(`${path}.bench-traces.jsonl`, JSON.stringify(first) + (tail === "torn-record" ? '\n{"id":' : ""));
    const writer = new JsonlHubStore(createDemoDataset(), path);
    await writer.appendBenchTraces([first, second]);
    const restarted = new JsonlHubStore(createDemoDataset(), path);
    expect((await restarted.listBenchTraces({ workspaceId: WORKSPACE_ID })).map(record => record.id).sort()).toEqual([first.id, second.id]);
    expect(readFileSync(`${path}.bench-traces.jsonl`, "utf8").trim().split("\n")).toHaveLength(2);
  });

  it("loads existing JSONL main-log events and keeps trace appends out of that file", async () => {
    const filePath = tempStorePath();
    const oldEvent = {
      type: "project",
      record: {
        id: "proj_existing_format",
        workspaceId: WORKSPACE_ID,
        slug: "existing-format",
        name: "Existing Format",
        createdAt: "2026-06-12T09:00:00.000Z"
      }
    };
    rmSync(filePath, { force: true });
    await import("node:fs").then(({ writeFileSync }) => writeFileSync(filePath, `${JSON.stringify(oldEvent)}\n`));
    const before = readFileSync(filePath, "utf8");
    const store = new JsonlHubStore(createDemoDataset(), filePath);

    expect(store.snapshot().projects.some((project) => project.id === "proj_existing_format")).toBe(true);
    await store.appendBenchTraces([trace("00000000-0000-4000-8000-000000000011")]);

    expect(readFileSync(filePath, "utf8")).toBe(before);
  });

  it("round-trips bench experiment events with filters, ordering, caps, and idempotency", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const records = [
      event("00000000-0000-4000-8000-000000000102", { at: "2026-06-12T09:00:01.000Z", scenarioId: "scenario-b" }),
      event("00000000-0000-4000-8000-000000000101", { at: "2026-06-12T09:00:00.000Z" }),
      event("00000000-0000-4000-8000-000000000103", { at: "2026-06-12T09:00:01.000Z" })
    ];

    await store.appendBenchExperimentEvents(records);
  await store.appendBenchExperimentEvents([records[0]!]);

    await expect(store.listBenchExperimentEvents({ workspaceId: WORKSPACE_ID })).resolves.toEqual([
      records[1],
      records[0],
      records[2]
    ]);
    await expect(store.listBenchExperimentEvents({ workspaceId: WORKSPACE_ID, scenarioId: "scenario-b" })).resolves.toEqual([records[0]]);
    await expect(store.listBenchExperimentEvents({ workspaceId: WORKSPACE_ID, since: "2026-06-12T09:00:01.000Z", limit: 1 })).resolves.toEqual([records[0]]);
    await expect(store.listBenchExperimentEvents({ workspaceId: "missing" })).resolves.toEqual([]);
  });

  it("maps bench trace rows to and from Supabase snake_case", () => {
    const record = trace("00000000-0000-4000-8000-000000000201", {
      workspaceId: UUID_WORKSPACE_ID,
      projectId: UUID_PROJECT_ID,
      actorId: UUID_ACTOR_ID
    });

    const row = buildBenchTraceRow(record);

    expect(row).toMatchObject({
      workspace_id: UUID_WORKSPACE_ID,
      project_id: UUID_PROJECT_ID,
      actor_id: UUID_ACTOR_ID,
      session_ref: "session-a",
      decision_kind: "hints.skills",
      tuning_version: "default",
      code_version: "dev",
      timing_ms: 12
    });
    expect(mapBenchTraceRow(row)).toEqual(record);
  });

  it("round-trips a context.output trace through the Supabase mapper", () => {
    const record = trace("00000000-0000-4000-8000-000000000202", {
      workspaceId: UUID_WORKSPACE_ID,
      projectId: UUID_PROJECT_ID,
      actorId: UUID_ACTOR_ID,
      decisionKind: "context.output",
      payload: {
        kind: "context.output",
        command: "document-context",
        outputKind: "document",
        outputHash: "a".repeat(64),
        outputBytes: 1234,
        estimatedTokens: { total: 321 }
      }
    });

    const row = buildBenchTraceRow(record);
    expect(row).toMatchObject({ decision_kind: "context.output" });
    expect(mapBenchTraceRow(row)).toEqual(record);
  });

  it("round-trips a privacy-safe context.contribution trace through the existing payload column", () => {
    const record = trace("00000000-0000-4000-8000-000000000203", {
      workspaceId: UUID_WORKSPACE_ID,
      projectId: UUID_PROJECT_ID,
      actorId: UUID_ACTOR_ID,
      decisionKind: "context.contribution",
      payload: {
        kind: "context.contribution",
        emissionId: "emission-1",
        profileId: "changed-prompt",
        contextEpoch: "epoch-1",
        contributionId: "hint-1",
        contributionKind: "skill-hint",
        producer: "skill-hints",
        channel: "hook.additional-context",
        sourceRefHash: "a".repeat(64),
        sourceHash: "b".repeat(64),
        deliveredHash: "c".repeat(64),
        disposition: "degraded",
        variantId: "compact",
        survivingEntryIds: ["skill-1"],
        recovery: { kind: "skill", routeHash: "d".repeat(64) },
        outputBytes: 80,
        rawTokens: 20,
        budgetDeltaR: 4,
        cacheClass: "session",
        repeatContent: true,
        cacheEligibility: "eligible",
        observedCache: "unknown",
        operationTimingMs: 2,
        coverageComplete: true
      }
    });

    const row = buildBenchTraceRow(record);
    expect(row).toMatchObject({ decision_kind: "context.contribution" });
    expect(mapBenchTraceRow(row)).toEqual(record);
  });

  it("maps bench experiment event rows to and from Supabase snake_case", () => {
    const record = event("00000000-0000-4000-8000-000000000301", {
      workspaceId: UUID_WORKSPACE_ID,
      projectId: UUID_PROJECT_ID
    });

    const row = buildBenchExperimentEventRow(record);

    expect(row).toMatchObject({
      workspace_id: UUID_WORKSPACE_ID,
      project_id: UUID_PROJECT_ID,
      run_id: "run-a",
      adapter: "codex",
      battery: "core-v1",
      code_version: "abc123",
      tuning_version: "candidate-v1",
      run_status: "completed",
      expected_arm_cells: 1,
      scenario_id: "scenario-a",
      scorer_version: "score-v1"
    });
    expect(mapBenchExperimentEventRow(row)).toEqual(record);
  });
});
