import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { createDemoDataset } from "../src/fixtures.js";
import type { LatencySpanRecord } from "../src/latency/index.js";
import { createEmptyDataset } from "../src/store/empty-dataset.js";
import { InMemoryHubStore } from "../src/store/in-memory.js";
import { JsonlHubStore } from "../src/store/jsonl.js";
import { openSqliteDatabase } from "../src/store/sqlite-schema.js";
import { SqliteHubStore } from "../src/store/sqlite.js";
import type { WorkspaceTuningOverrideRecord } from "../src/tuning/index.js";

const WORKSPACE_ID = "ws_demo";
const PROJECT_ID = "proj_serai";
const ACTOR_ID = "agent_codex";
const SEED_REVISION = 7;
const SEED_TTL = 42;

/**
 * A seed that already carries an active tuning override. Every backend must serve it: the seed
 * is the store's declared initial state, and the record is read through sidecar-only paths.
 */
function seedWithActiveOverride() {
  const seed = createEmptyDataset();
  const override: WorkspaceTuningOverrideRecord = {
    id: "00000000-0000-4000-8000-0000000009a1",
    workspaceId: WORKSPACE_ID,
    projectId: PROJECT_ID,
    revision: SEED_REVISION,
    values: { approvalPendingTtlMinutes: SEED_TTL },
    status: "active",
    proposedBy: ACTOR_ID,
    proposedAt: "2026-01-01T00:00:00.000Z",
    activatedAt: "2026-01-01T00:00:00.000Z",
    reason: "seeded override"
  };
  seed.workspaceTuningOverrides.push(override);
  return { seed, override };
}

/**
 * The revision a follow-up proposal gets, and the TTL the active override still carries. Both
 * regress together when a seeded override is invisible: nextWorkspaceTuningRevision reads the
 * in-memory list, so a dropped seed restarts numbering at 1 and the new proposal supersedes the
 * wrong record.
 */
async function observe(store: {
  listWorkspaceTuningOverrides: (query: { workspaceId: string }) => Promise<WorkspaceTuningOverrideRecord[]>;
  getActiveWorkspaceTuningOverride: (workspaceId: string) => Promise<WorkspaceTuningOverrideRecord | undefined>;
  proposeWorkspaceTuningOverride: (input: {
    workspaceId: string; projectId: string; actorId: string; surface: "codex";
    values: Record<string, number>;
  }) => Promise<{ override: WorkspaceTuningOverrideRecord }>;
}): Promise<{ seedVisible: number; nextRevision: number; activeTtl: number | undefined }> {
  const before = await store.listWorkspaceTuningOverrides({ workspaceId: WORKSPACE_ID });
  const proposal = await store.proposeWorkspaceTuningOverride({
    workspaceId: WORKSPACE_ID,
    projectId: PROJECT_ID,
    actorId: ACTOR_ID,
    surface: "codex",
    values: { "embedding.defaultBatchConcurrency": 3 }
  });
  const active = await store.getActiveWorkspaceTuningOverride(WORKSPACE_ID);
  return {
    seedVisible: before.filter((record) => record.revision === SEED_REVISION).length,
    nextRevision: proposal.override.revision,
    activeTtl: active?.values.approvalPendingTtlMinutes as number | undefined
  };
}

const expected = { seedVisible: 1, nextRevision: SEED_REVISION + 1, activeTtl: SEED_TTL };

describe("a seed's own tuning override is served by every durable backend", () => {
  it("in-memory serves it from the dataset", async () => {
    const { seed } = seedWithActiveOverride();
    await expect(observe(new InMemoryHubStore(seed))).resolves.toEqual(expected);
  });

  it("sqlite serves it through the sidecar table", async () => {
    const directory = mkdtempSync(join(tmpdir(), "serai-jsonl-seed-parity-sqlite-"));
    try {
      const { seed } = seedWithActiveOverride();
      const store = new SqliteHubStore(seed, join(directory, "hub.sqlite"));
      try {
        await expect(observe(store)).resolves.toEqual(expected);
      } finally {
        store.close();
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("jsonl serves it through the sidecar file, and reopens without duplicating it", async () => {
    const directory = mkdtempSync(join(tmpdir(), "serai-jsonl-seed-parity-"));
    try {
      const { seed } = seedWithActiveOverride();
      await expect(observe(new JsonlHubStore(seed, join(directory, "hub.jsonl")))).resolves.toEqual(expected);

      // Reopening with the same seed must not append the seeded row twice: the sidecar is
      // append-only and keyed by id, so a second copy would be an unreadable duplicate.
      const reopened = new JsonlHubStore(seed, join(directory, "hub.jsonl"));
      const rows = await reopened.listWorkspaceTuningOverrides({ workspaceId: WORKSPACE_ID });
      expect(rows.filter((record) => record.revision === SEED_REVISION)).toHaveLength(1);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

const OTHER_WORKSPACE_ID = "ws_other";

const seededSpan: LatencySpanRecord = {
  id: "00000000-0000-4000-8000-0000000009a2",
  traceId: "00000000-0000-4000-8000-0000000009a3",
  at: "2026-01-01T00:00:00.000Z",
  workspaceId: WORKSPACE_ID,
  projectId: PROJECT_ID,
  actorId: ACTOR_ID,
  surface: "codex",
  sessionRef: "seed-sidecar-session",
  unitKind: "store",
  unitName: "seed.sidecar",
  startOffsetMs: 0,
  durationMs: 4,
  status: "ok",
  codeVersion: "test",
  sampleRate: 1
};

/** The demo dataset (it carries the approver) plus one active override and one latency span. */
function demoSeedWithSidecars() {
  const seed = createDemoDataset();
  const { override } = seedWithActiveOverride();
  seed.workspaceTuningOverrides.push(override);
  seed.benchLatencySpans.push({ ...seededSpan });
  return { seed, override };
}

interface DurableBackend {
  name: "sqlite" | "jsonl";
  open(directory: string): { store: SqliteHubStore | JsonlHubStore; close(): void };
  /** How many versions of one override id, and how many copies of one span id, are on disk. */
  durableCounts(directory: string, overrideId: string, spanId: string): { overrideVersions: number; spans: number };
}

function jsonlLines<T extends { id: string }>(filePath: string): T[] {
  return readFileSync(filePath, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as T);
}

const durableBackends: DurableBackend[] = [
  {
    name: "sqlite",
    open(directory) {
      const store = new SqliteHubStore(demoSeedWithSidecars().seed, join(directory, "hub.sqlite"));
      return { store, close: () => store.close() };
    },
    durableCounts(directory, overrideId, spanId) {
      const database = openSqliteDatabase(join(directory, "hub.sqlite"));
      try {
        const count = (kind: string, id: string) => (database.prepare(
          "SELECT count(*) AS count FROM store_sidecar_records WHERE kind = ? AND record_id = ?"
        ).get(kind, id) as { count: number }).count;
        return {
          overrideVersions: count("workspace-tuning-override", overrideId),
          spans: count("bench-latency-span", spanId)
        };
      } finally {
        database.close();
      }
    }
  },
  {
    name: "jsonl",
    open(directory) {
      const store = new JsonlHubStore(demoSeedWithSidecars().seed, join(directory, "hub.jsonl"));
      return { store, close: () => undefined };
    },
    durableCounts(directory, overrideId, spanId) {
      const main = join(directory, "hub.jsonl");
      return {
        overrideVersions: jsonlLines(`${main}.tuning-overrides.jsonl`).filter((record) => record.id === overrideId).length,
        spans: jsonlLines(`${main}.bench-latency-spans.jsonl`).filter((record) => record.id === spanId).length
      };
    }
  }
];

describe.each(durableBackends)("a seed's sidecar records across reopen on $name", (backend) => {
  function withDirectory<T>(run: (directory: string) => Promise<T>): Promise<T> {
    const directory = mkdtempSync(join(tmpdir(), `serai-seed-sidecar-${backend.name}-`));
    return run(directory).finally(() => rmSync(directory, { recursive: true, force: true }));
  }

  it("never puts the seeded status back over a newer transition of the same record", async () => {
    await withDirectory(async (directory) => {
      const { override: seeded } = demoSeedWithSidecars();
      const first = backend.open(directory);
      const proposal = await first.store.proposeWorkspaceTuningOverride({
        workspaceId: WORKSPACE_ID,
        projectId: PROJECT_ID,
        actorId: ACTOR_ID,
        surface: "codex",
        values: { "embedding.defaultBatchConcurrency": 3 }
      });
      first.store.decideApproval({
        workspaceId: WORKSPACE_ID,
        projectId: PROJECT_ID,
        actorId: ACTOR_ID,
        approvalId: proposal.approval.id,
        decision: "approved",
        decidedBy: "user_avenox",
        ownerOverride: true
      });
      const activated = await first.store.activateWorkspaceTuningOverride({
        workspaceId: WORKSPACE_ID,
        projectId: PROJECT_ID,
        actorId: ACTOR_ID,
        revisionId: proposal.override.id,
        approvalId: proposal.approval.id
      });
      expect(activated.override).toMatchObject({ revision: SEED_REVISION + 1, status: "active" });
      expect(activated.superseded.map((record) => record.id)).toEqual([seeded.id]);
      first.close();

      // The seed still says "active" for its own record. Reopening twice with it must leave the
      // newer, durable "superseded" version as the latest one, and must add no version.
      for (let reopen = 0; reopen < 2; reopen += 1) {
        const next = backend.open(directory);
        try {
          const rows = await next.store.listWorkspaceTuningOverrides({ workspaceId: WORKSPACE_ID });
          expect(rows.map((record) => [record.id, record.revision, record.status])).toEqual([
            [proposal.override.id, SEED_REVISION + 1, "active"],
            [seeded.id, SEED_REVISION, "superseded"]
          ]);
          await expect(next.store.getActiveWorkspaceTuningOverride(WORKSPACE_ID)).resolves.toMatchObject({
            id: proposal.override.id
          });
          expect(next.store.snapshot().workspaceTuningOverrides.find((record) => record.id === seeded.id))
            .toMatchObject({ status: "superseded" });
        } finally {
          next.close();
        }
      }
      expect(backend.durableCounts(directory, seeded.id, seededSpan.id)).toEqual({ overrideVersions: 2, spans: 1 });
    });
  });

  it("serves the seeded latency span once, on every open", async () => {
    await withDirectory(async (directory) => {
      for (let open = 0; open < 3; open += 1) {
        const handle = backend.open(directory);
        try {
          await expect(handle.store.listBenchLatencySpans({ workspaceId: WORKSPACE_ID })).resolves.toEqual([seededSpan]);
          expect(handle.store.snapshot().benchLatencySpans.filter((record) => record.id === seededSpan.id)).toHaveLength(1);
        } finally {
          handle.close();
        }
      }
      const { override: seeded } = demoSeedWithSidecars();
      expect(backend.durableCounts(directory, seeded.id, seededSpan.id)).toEqual({ overrideVersions: 1, spans: 1 });
    });
  });

  it("keeps the seeded records inside their own workspace", async () => {
    await withDirectory(async (directory) => {
      const handle = backend.open(directory);
      try {
        await expect(handle.store.listWorkspaceTuningOverrides({ workspaceId: OTHER_WORKSPACE_ID })).resolves.toEqual([]);
        await expect(handle.store.getActiveWorkspaceTuningOverride(OTHER_WORKSPACE_ID)).resolves.toBeUndefined();
        await expect(handle.store.listBenchLatencySpans({ workspaceId: OTHER_WORKSPACE_ID })).resolves.toEqual([]);
        // Revision numbering is per workspace: the seeded revision does not leak into another one.
        const elsewhere = await handle.store.proposeWorkspaceTuningOverride({
          workspaceId: OTHER_WORKSPACE_ID,
          projectId: PROJECT_ID,
          actorId: ACTOR_ID,
          surface: "codex",
          values: { "embedding.defaultBatchConcurrency": 3 }
        });
        expect(elsewhere.override.revision).toBe(1);
        await expect(handle.store.getActiveWorkspaceTuningOverride(WORKSPACE_ID)).resolves.toMatchObject({
          revision: SEED_REVISION,
          values: { approvalPendingTtlMinutes: SEED_TTL }
        });
      } finally {
        handle.close();
      }
    });
  });
});
