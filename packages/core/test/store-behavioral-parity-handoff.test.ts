import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDemoDataset } from "../src/fixtures.js";
import { loadAgentHandoff, openAgentHandoff } from "../src/handoff.js";
import { InMemoryHubStore, JsonlHubStore } from "../src/store.js";
import { SqliteHubStore } from "../src/store/sqlite.js";

type HandoffStore = Pick<
  InMemoryHubStore,
  "appendHandoff" | "appendReceipt" | "appendRetrievalReceipt" | "markHandoffLoaded" | "snapshot"
>;

interface Backend {
  name: string;
  durable: boolean;
  make(): HandoffStore;
  reopen?(): HandoffStore;
  close?(store: HandoffStore): void;
}

const NOW = "2026-09-20T10:00:00.000Z";
const WORKSPACE = "ws_demo";
const PROJECT = "proj_serai";
const OTHER_PROJECT = "proj_avenoxos";
const SOURCE = "agent_hermes";
const TARGET = "agent_codex";
const TASK_PREFIX = "PAR-HANDOFF fixture";

let directory: string;
let serial = 0;
const sqliteStores = new Set<SqliteHubStore>();

function backends(): Backend[] {
  const jsonlName = `handoffs-${serial++}.jsonl`;
  const sqliteName = `handoffs-${serial++}.sqlite`;
  return [
    {
      name: "InMemoryHubStore",
      durable: false,
      make: () => new InMemoryHubStore(createDemoDataset())
    },
    {
      name: "JsonlHubStore",
      durable: true,
      make: () => new JsonlHubStore(createDemoDataset(), join(directory, jsonlName)),
      reopen: () => new JsonlHubStore(createDemoDataset(), join(directory, jsonlName))
    },
    {
      name: "SqliteHubStore",
      durable: true,
      make: () => trackSqlite(new SqliteHubStore(createDemoDataset(), join(directory, sqliteName))),
      reopen: () => trackSqlite(new SqliteHubStore(createDemoDataset(), join(directory, sqliteName))),
      close: (store) => {
        const sqlite = store as SqliteHubStore;
        sqlite.close();
        sqliteStores.delete(sqlite);
      }
    }
  ];
}

function trackSqlite(store: SqliteHubStore): SqliteHubStore {
  sqliteStores.add(store);
  return store;
}

function openAndPersist(store: HandoffStore, projectId: string | undefined, label: string) {
  const result = openAgentHandoff({
    dataset: store.snapshot(),
    workspaceId: WORKSPACE,
    projectId,
    sourceActorId: SOURCE,
    sessionId: "session-open",
    targetActorId: TARGET,
    targetSurface: "codex",
    task: `${TASK_PREFIX} ${label}`,
    summary: `${label} summary`,
    receiptIds: [`evidence-${label}`],
    blockers: [`blocker-${label}`]
  });
  store.appendHandoff(result.handoff);
  store.appendRetrievalReceipt(result.retrievalReceipt);
  store.appendReceipt(result.receipt);
  return result.handoff;
}

function exercise(store: HandoffStore) {
  const project = openAndPersist(store, PROJECT, "project");
  openAndPersist(store, PROJECT, "project-chained");
  openAndPersist(store, undefined, "workspace");
  const otherProject = openAndPersist(store, OTHER_PROJECT, "other-project");
  const loaded = loadAgentHandoff({
    dataset: store.snapshot(),
    workspaceId: WORKSPACE,
    projectId: PROJECT,
    actorId: TARGET,
    sessionId: "session-load",
    handoffId: project.id,
    surface: "codex"
  });
  store.appendReceipt(loaded.receipt);
  expect(loaded.blocked).toBeUndefined();
  expect(store.markHandoffLoaded(project.id, TARGET, "2026-09-20T10:01:00.000Z")).toBeDefined();
  const crossProject = loadAgentHandoff({
    dataset: store.snapshot(),
    workspaceId: WORKSPACE,
    projectId: PROJECT,
    actorId: TARGET,
    sessionId: "session-scope-check",
    handoffId: otherProject.id,
    surface: "codex"
  });
  store.appendReceipt(crossProject.receipt);
  expect(crossProject).toMatchObject({ blocked: true, reason: `Unknown handoff: ${otherProject.id}` });
  return summarize(store);
}

function summarize(store: HandoffStore) {
  const snapshot = store.snapshot();
  const handoffs = snapshot.handoffs.filter((row) => row.task.startsWith(TASK_PREFIX));
  const ids = new Map(handoffs.map((row) => [row.id, row.task.slice(TASK_PREFIX.length + 1)]));
  const retrievalReceiptIds = new Set(
    handoffs.map((row) => row.metadata?.retrievalReceiptId).filter((id): id is string => typeof id === "string")
  );
  return {
    handoffs: handoffs.map((row) => ({
      label: ids.get(row.id),
      workspaceId: row.workspaceId,
      projectId: row.projectId ?? null,
      scope: row.scope,
      status: row.status,
      loadedByActorId: row.loadedByActorId ?? null,
      loadedAt: row.loadedAt ?? null,
      evidenceCount: row.receiptIds.length,
      blockerCount: row.blockers.length
    })),
    retrievalReceiptCount: snapshot.retrievalReceipts.filter((row) => retrievalReceiptIds.has(row.id)).length,
    receipts: snapshot.receipts
      .filter((row) => ["session-open", "session-load", "session-scope-check"].includes(row.sessionId ?? ""))
      .map((row) => ({
        toolName: row.toolName,
        projectId: row.projectId ?? null,
        actorId: row.actorId,
        sessionId: row.sessionId,
        status: row.status,
        sequence: row.sequence,
        chained: row.previousReceiptHash !== undefined,
        // A chained receipt has to name the hash of the receipt one step earlier on its own
        // (project, session) chain, not merely carry some previous hash.
        linksToPredecessor: row.previousReceiptHash === undefined
          ? null
          : snapshot.receipts.some((prior) =>
              prior.workspaceId === row.workspaceId
              && prior.projectId === row.projectId
              && prior.sessionId === row.sessionId
              && prior.sequence === (row.sequence ?? 0) - 1
              && prior.receiptHash !== undefined
              && prior.receiptHash === row.previousReceiptHash)
      }))
  };
}

const EXPECTED = {
  handoffs: [
    { label: "project", workspaceId: WORKSPACE, projectId: PROJECT, scope: "project", status: "loaded", loadedByActorId: TARGET, loadedAt: "2026-09-20T10:01:00.000Z", evidenceCount: 1, blockerCount: 1 },
    { label: "project-chained", workspaceId: WORKSPACE, projectId: PROJECT, scope: "project", status: "open", loadedByActorId: null, loadedAt: null, evidenceCount: 1, blockerCount: 1 },
    { label: "workspace", workspaceId: WORKSPACE, projectId: null, scope: "global", status: "open", loadedByActorId: null, loadedAt: null, evidenceCount: 1, blockerCount: 1 },
    { label: "other-project", workspaceId: WORKSPACE, projectId: OTHER_PROJECT, scope: "project", status: "open", loadedByActorId: null, loadedAt: null, evidenceCount: 1, blockerCount: 1 }
  ],
  retrievalReceiptCount: 4,
  receipts: [
    { toolName: "hub_open_handoff", projectId: PROJECT, actorId: SOURCE, sessionId: "session-open", status: "executed", sequence: 1, chained: false, linksToPredecessor: null },
    { toolName: "hub_open_handoff", projectId: PROJECT, actorId: SOURCE, sessionId: "session-open", status: "executed", sequence: 2, chained: true, linksToPredecessor: true },
    { toolName: "hub_open_handoff", projectId: null, actorId: SOURCE, sessionId: "session-open", status: "executed", sequence: 1, chained: false, linksToPredecessor: null },
    { toolName: "hub_open_handoff", projectId: OTHER_PROJECT, actorId: SOURCE, sessionId: "session-open", status: "executed", sequence: 1, chained: false, linksToPredecessor: null },
    { toolName: "hub_load_handoff", projectId: PROJECT, actorId: TARGET, sessionId: "session-load", status: "executed", sequence: 1, chained: false, linksToPredecessor: null },
    { toolName: "hub_load_handoff", projectId: PROJECT, actorId: TARGET, sessionId: "session-scope-check", status: "blocked", sequence: 1, chained: false, linksToPredecessor: null }
  ]
} as const;

describe("handoff store behavioral parity", () => {
  beforeEach(() => {
    directory = realpathSync(mkdtempSync(join(tmpdir(), "serai-handoff-parity-")));
    serial = 0;
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
  });

  afterEach(() => {
    vi.useRealTimers();
    for (const store of sqliteStores) store.close();
    sqliteStores.clear();
    rmSync(directory, { recursive: true, force: true });
  });

  it.each(backends())("$name writes, reads, scopes, orders, and closes handoffs", ({ make }) => {
    expect(exercise(make())).toEqual(EXPECTED);
  });

  it("is identical on every backend", () => {
    const all = backends();
    const reference = exercise(all[0]!.make());
    expect(reference.handoffs).toHaveLength(4);
    expect(reference.receipts).toHaveLength(6);
    for (const backend of all.slice(1)) {
      expect(exercise(backend.make()), `${backend.name} diverged from ${all[0]!.name}`).toEqual(reference);
    }
  });

  it.each(backends().filter((backend) => backend.durable))(
    "$name restores the same non-empty state after reopen",
    ({ make, reopen, close }) => {
      const writer = make();
      const before = exercise(writer);
      close?.(writer);
      const after = summarize(reopen!());
      expect(after.handoffs).toHaveLength(4);
      expect(after.receipts).toHaveLength(6);
      expect(after.retrievalReceiptCount).toBe(4);
      expect(after).toEqual(before);
    }
  );
});
