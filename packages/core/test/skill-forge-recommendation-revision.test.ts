import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SupabaseClient } from "@supabase/supabase-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDemoDataset } from "../src/fixtures.js";
import {
  advanceRecommendationRevision,
  advanceRecommendationRevisionCas,
  checkRecommendationRevision,
  recommendationAdvanceNotice,
  recommendationRevision
} from "../src/skill-forge/index.js";
import { InMemoryHubStore, JsonlHubStore } from "../src/store.js";
import { SqliteHubStore } from "../src/store/sqlite.js";
import { compareAndSetSkillForgeCluster, persistSkillForgeCluster } from "../src/supabase/repositories/skills.js";
import type { SupabaseStoreContext } from "../src/supabase/context.js";
import type { HubDataset, SkillForgeCluster } from "../src/types.js";

function cluster(overrides: Partial<SkillForgeCluster> = {}): SkillForgeCluster {
  return {
    id: "cluster_revision_test",
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    revision: 0,
    workflowFingerprint: "fp_revision_test",
    observationIds: [],
    observationCount: 2,
    sessionCount: 2,
    actorIds: ["agent_codex"],
    signalKinds: ["tool-sequence"],
    recommendedAction: "create-umbrella-skill",
    confidence: 0.9,
    createdAt: "2026-07-05T02:00:00.000Z",
    updatedAt: "2026-07-05T02:00:00.000Z",
    metadata: {},
    ...overrides
  };
}

describe("Skill Forge recommendation revision helpers", () => {
  it("normalizes missing revisions to zero", () => {
    expect(recommendationRevision({ revision: 7 })).toBe(7);
    expect(recommendationRevision({})).toBe(0);
  });

  it("checks recommendation revision only inside the requested workspace/project scope", () => {
    const dataset = createDemoDataset();
    const projectCluster = cluster({ id: "cluster_project", revision: 3 });
    const globalCluster = cluster({ id: "cluster_global", scope: "global", projectId: undefined, revision: undefined });
    dataset.skillForgeClusters = [projectCluster, globalCluster];

    expect(checkRecommendationRevision(dataset, { workspaceId: "ws_demo", projectId: "proj_serai" })).toEqual({ status: "ok" });
    expect(checkRecommendationRevision(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      recommendationId: "cluster_project",
      expectedRevision: 3
    })).toEqual({ status: "ok", recommendation: projectCluster });
    expect(checkRecommendationRevision(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_avenoxos",
      recommendationId: "cluster_global",
      expectedRevision: 0
    })).toEqual({ status: "ok", recommendation: globalCluster });
    expect(checkRecommendationRevision(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      recommendationId: "cluster_global",
      expectedRevision: 2
    })).toEqual({
      status: "stale_recommendation",
      recommendation: globalCluster,
      expectedRevision: 2,
      actualRevision: 0
    });
  });

  // w7-echo-followups. The refusal used to repeat the caller-supplied id, and the CLI and MCP
  // print it verbatim. An id that exists in a project the caller cannot read and an id that does
  // not exist at all get the same id-free answer.
  it.each([
    ["an id that exists in another project", "cluster_project"],
    ["an id that does not exist", "cluster_never_created"]
  ])("refuses %s without repeating the id", (_label, recommendationId) => {
    const dataset = createDemoDataset();
    dataset.skillForgeClusters = [cluster({ id: "cluster_project" })];
    let thrown: unknown;
    try {
      checkRecommendationRevision(dataset, { workspaceId: "ws_demo", projectId: "proj_avenoxos", recommendationId });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toBe("Recommendation was not found in this scope.");
    expect((thrown as Error).message).not.toContain(recommendationId);
  });

  it("advances a matching recommendation exactly once and records action metadata", () => {
    const dataset = createDemoDataset();
    const initial = cluster({ id: "cluster_advance", revision: undefined, metadata: { actions: "corrupt" } });
    dataset.skillForgeClusters = [initial];
    const store = new InMemoryHubStore(dataset);

    const advanced = advanceRecommendationRevision(store, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      recommendationId: "cluster_advance",
      expectedRevision: 0,
      action: "hub_propose_skill",
      actorId: "agent_codex",
      targetId: "skill_new",
      now: "2026-07-05T02:10:00.000Z"
    });

    expect(advanced).toMatchObject({
      id: "cluster_advance",
      revision: 1,
      updatedAt: "2026-07-05T02:10:00.000Z",
      metadata: {
        actions: [
          {
            action: "hub_propose_skill",
            actorId: "agent_codex",
            targetId: "skill_new",
            at: "2026-07-05T02:10:00.000Z"
          }
        ]
      }
    });
    expect(store.snapshot().skillForgeClusters.find((item) => item.id === "cluster_advance")?.revision).toBe(1);
  });

  it("does not advance missing, stale, or omitted recommendation ids", () => {
    const dataset = createDemoDataset();
    dataset.skillForgeClusters = [cluster({ id: "cluster_stale", revision: 4 })];
    const store = new InMemoryHubStore(dataset);

    expect(advanceRecommendationRevision(store, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      action: "hub_propose_skill"
    })).toBeUndefined();
    expect(advanceRecommendationRevision(store, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      recommendationId: "cluster_stale",
      expectedRevision: 3,
      action: "hub_propose_skill",
      now: "2026-07-05T02:20:00.000Z"
    })).toBeUndefined();
    expect(store.snapshot().skillForgeClusters.find((item) => item.id === "cluster_stale")?.revision).toBe(4);
  });

  it("allows exactly one concurrent compare-and-set for the same recommendation revision", async () => {
    const dataset = createDemoDataset();
    dataset.skillForgeClusters = [cluster({ id: "cluster_race", revision: 0 })];
    const store = new InMemoryHubStore(dataset);

    const outcomes = await Promise.all([
      advanceRecommendationRevisionCas(store, {
        workspaceId: "ws_demo", projectId: "proj_serai", recommendationId: "cluster_race",
        expectedRevision: 0, action: "hub_propose_skill", targetId: "skill_left"
      }),
      advanceRecommendationRevisionCas(store, {
        workspaceId: "ws_demo", projectId: "proj_serai", recommendationId: "cluster_race",
        expectedRevision: 0, action: "hub_propose_skill", targetId: "skill_right"
      })
    ]);

    expect(outcomes.map((outcome) => outcome.status).sort()).toEqual(["ok", "stale_recommendation"]);
    expect(store.snapshot().skillForgeClusters.find((item) => item.id === "cluster_race")?.revision).toBe(1);
  });
});

const SCOPE = { workspaceId: "ws_demo", projectId: "proj_serai" } as const;

function actionsOf(store: { snapshot(): HubDataset }, id: string): unknown[] {
  const actions = store.snapshot().skillForgeClusters.find((item) => item.id === id)?.metadata?.actions;
  return Array.isArray(actions) ? actions.map((action) => (action as { targetId?: string }).targetId) : [];
}

describe("advanceRecommendationRevisionCas", () => {
  it("keeps the unconditional advance for a caller that named no revision", async () => {
    const dataset = createDemoDataset();
    dataset.skillForgeClusters = [cluster({ id: "cluster_ungated", revision: 4 })];
    const store = new InMemoryHubStore(dataset);

    const outcome = await advanceRecommendationRevisionCas(store, {
      ...SCOPE, recommendationId: "cluster_ungated", action: "hub_propose_skill", targetId: "skill_ungated",
      now: "2026-07-05T03:00:00.000Z"
    });

    expect(outcome.status).toBe("ok");
    expect(outcome.recommendation).toMatchObject({ revision: 5, updatedAt: "2026-07-05T03:00:00.000Z" });
    expect(store.snapshot().skillForgeClusters.find((item) => item.id === "cluster_ungated")?.revision).toBe(5);
    expect(actionsOf(store, "cluster_ungated")).toEqual(["skill_ungated"]);
  });

  it("writes nothing without a recommendation id and refuses an out-of-scope one", async () => {
    const dataset = createDemoDataset();
    dataset.skillForgeClusters = [cluster({ id: "cluster_other_project", projectId: "proj_other", revision: 1 })];
    const store = new InMemoryHubStore(dataset);

    await expect(advanceRecommendationRevisionCas(store, { ...SCOPE, action: "hub_propose_skill" }))
      .resolves.toEqual({ status: "ok" });
    await expect(advanceRecommendationRevisionCas(store, {
      ...SCOPE, recommendationId: "cluster_other_project", expectedRevision: 1, action: "hub_propose_skill"
    })).rejects.toThrow(/^Recommendation was not found in this scope\.$/);
    expect(store.snapshot().skillForgeClusters[0]).toMatchObject({ revision: 1, metadata: {} });
  });

  it("refuses through the store even when the snapshot it read still shows the expected revision", async () => {
    // The shape of a backend whose cached snapshot lags the durable row (the Supabase store): the
    // snapshot check passes, so only the store's compare-and-set can refuse.
    class LaggingSnapshotStore extends InMemoryHubStore {
      private readonly stale = this.snapshotCopy();
      private snapshotCopy(): HubDataset {
        return structuredClone(super.snapshot());
      }
      override snapshot(): HubDataset {
        return this.stale;
      }
      durable(): HubDataset {
        return super.snapshot();
      }
    }
    const dataset = createDemoDataset();
    dataset.skillForgeClusters = [cluster({ id: "cluster_lagging", revision: 0 })];
    const store = new LaggingSnapshotStore(dataset);
    const peer = cluster({ id: "cluster_lagging", revision: 1, metadata: { actions: [{ action: "peer", targetId: "skill_peer" }] } });
    store.appendSkillForgeCluster(peer);
    expect(checkRecommendationRevision(store.snapshot(), { ...SCOPE, recommendationId: "cluster_lagging", expectedRevision: 0 }).status)
      .toBe("ok");

    const outcome = await advanceRecommendationRevisionCas(store, {
      ...SCOPE, recommendationId: "cluster_lagging", expectedRevision: 0, action: "hub_propose_skill", targetId: "skill_late"
    });

    // The snapshot never showed the peer, so the reported revision is the lower bound.
    expect(outcome).toMatchObject({ status: "stale_recommendation", expectedRevision: 0, actualRevision: 1 });
    expect(store.durable().skillForgeClusters.find((item) => item.id === "cluster_lagging")).toEqual(peer);
  });

  it("describes a lost advance as a landed save, not a refused one", () => {
    const stale = cluster({ id: "cluster_notice", revision: 3 });
    expect(recommendationAdvanceNotice({ status: "ok", recommendation: stale })).toBeUndefined();
    expect(recommendationAdvanceNotice({ status: "ok" })).toBeUndefined();
    const notice = recommendationAdvanceNotice({
      status: "stale_recommendation", recommendation: stale, expectedRevision: 2, actualRevision: 3
    });
    expect(notice).toEqual({
      status: "stale_recommendation",
      recommendationId: "cluster_notice",
      expectedRevision: 2,
      actualRevision: 3,
      message: expect.stringMatching(/^The skill was saved, but recommendation cluster_notice moved past revision 2 /)
    });
    // The notice is a summary: it never carries the cluster row (observation ids, centroid).
    expect(Object.keys(notice!).sort()).toEqual(["actualRevision", "expectedRevision", "message", "recommendationId", "status"]);
  });
});

describe("compareAndSetSkillForgeCluster across store backends", () => {
  let directory: string | undefined;
  const opened: InMemoryHubStore[] = [];

  afterEach(() => {
    for (const store of opened.splice(0)) if (store instanceof SqliteHubStore) store.close();
    if (directory) rmSync(directory, { recursive: true, force: true });
    directory = undefined;
  });

  function tempPath(name: string): string {
    directory ??= mkdtempSync(join(tmpdir(), "serai-recommendation-cas-"));
    return join(directory, name);
  }

  const backends = [
    ["in-memory", () => { const store = new InMemoryHubStore(createDemoDataset()); return () => store; }],
    ["jsonl", () => { const path = tempPath("store.jsonl"); return () => new JsonlHubStore(createDemoDataset(), path); }],
    ["sqlite", () => { const path = tempPath("store.sqlite"); return () => new SqliteHubStore(createDemoDataset(), path); }]
  ] as const;

  function track<T extends InMemoryHubStore>(store: T): T {
    opened.push(store);
    return store;
  }

  it.each(backends)("%s: sets only at the expected revision and never creates a missing row", async (_name, prepare) => {
    const store = track(prepare()());
    store.appendSkillForgeCluster(cluster({ id: "cluster_cas", revision: undefined }));

    // A missing revision reads as 0.
    await expect(store.compareAndSetSkillForgeCluster(cluster({ id: "cluster_cas", revision: 1 }), 1)).resolves.toBe(false);
    await expect(store.compareAndSetSkillForgeCluster(cluster({ id: "cluster_cas", revision: 1 }), 0)).resolves.toBe(true);
    await expect(store.compareAndSetSkillForgeCluster(cluster({ id: "cluster_cas", revision: 1 }), 0)).resolves.toBe(false);
    await expect(store.compareAndSetSkillForgeCluster(cluster({ id: "cluster_absent", revision: 1 }), 0)).resolves.toBe(false);

    const clusters = store.snapshot().skillForgeClusters;
    expect(clusters.find((item) => item.id === "cluster_cas")?.revision).toBe(1);
    expect(clusters.some((item) => item.id === "cluster_absent")).toBe(false);
  });

  it.each(backends.filter(([name]) => name !== "in-memory"))(
    "%s: a second writer still holding the old revision loses, and its action is not written",
    async (_name, prepare) => {
      const open = prepare();
      const seeding = track(open());
      seeding.appendSkillForgeCluster(cluster({ id: "cluster_two_writers", revision: 0 }));
      // Two processes that both read revision 0 before either wrote.
      const left = track(open());
      const right = track(open());
      const request = { ...SCOPE, recommendationId: "cluster_two_writers", expectedRevision: 0, action: "hub_propose_skill" };
      expect(checkRecommendationRevision(right.snapshot(), request).status).toBe("ok");

      const won = await advanceRecommendationRevisionCas(left, { ...request, targetId: "skill_left" });
      const lost = await advanceRecommendationRevisionCas(right, { ...request, targetId: "skill_right" });

      expect(won.status).toBe("ok");
      expect(lost).toMatchObject({ status: "stale_recommendation", expectedRevision: 0, actualRevision: 1 });
      const reader = track(open());
      expect(reader.snapshot().skillForgeClusters.find((item) => item.id === "cluster_two_writers")?.revision).toBe(1);
      expect(actionsOf(reader, "cluster_two_writers")).toEqual(["skill_left"]);
    }
  );
});

describe("Supabase compareAndSetSkillForgeCluster", () => {
  const CLUSTER_UUID = "11111111-1111-4111-8111-111111111111";
  const WORKSPACE_UUID = "22222222-2222-4222-8222-222222222222";

  function recordingContext(rows: unknown, error: unknown = null) {
    const calls: Array<{ op: string; args: unknown[] }> = [];
    const writes: unknown[][] = [];
    const builder: Record<string, unknown> = {};
    for (const op of ["update", "eq", "select"]) {
      builder[op] = (...args: unknown[]) => {
        calls.push({ op, args });
        return builder;
      };
    }
    builder.then = (onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) =>
      Promise.resolve({ data: rows, error }).then(onFulfilled, onRejected);
    const ctx = {
      client: { from: (table: string) => { calls.push({ op: "from", args: [table] }); return builder; } } as unknown as SupabaseClient,
      resolveScope: async () => ({ workspaceId: WORKSPACE_UUID, projectId: null, ownerId: null }),
      recordStoreWrite: (...args: unknown[]) => { writes.push(args); }
    } as unknown as SupabaseStoreContext;
    return { ctx, calls, writes };
  }

  const next = cluster({
    id: CLUSTER_UUID, revision: 5, updatedAt: "2026-07-05T03:00:00.000Z",
    metadata: { actions: [{ action: "hub_propose_skill" }] }
  });

  it("issues one conditional update keyed on id, workspace and the expected revision", async () => {
    const { ctx, calls, writes } = recordingContext([{ id: CLUSTER_UUID }]);

    await expect(compareAndSetSkillForgeCluster(ctx, next, 4)).resolves.toBe(true);

    expect(calls).toEqual([
      { op: "from", args: ["skill_forge_clusters"] },
      // Only the revision gate's own columns: a conditional update must not rewrite the cluster.
      { op: "update", args: [{ revision: 5, metadata: next.metadata, updated_at: "2026-07-05T03:00:00.000Z" }] },
      { op: "eq", args: ["id", CLUSTER_UUID] },
      { op: "eq", args: ["workspace_id", WORKSPACE_UUID] },
      { op: "eq", args: ["revision", 4] },
      { op: "select", args: ["id"] }
    ]);
    expect(writes).toEqual([["skill_forge_clusters", "update"]]);
  });

  it.each([
    ["no row matched", []],
    ["a null result", null]
  ])("reports a lost race when %s", async (_label, rows) => {
    await expect(compareAndSetSkillForgeCluster(recordingContext(rows).ctx, next, 4)).resolves.toBe(false);
  });

  it("surfaces a database error instead of reading it as a lost race", async () => {
    const failure = new Error("connection reset");
    await expect(compareAndSetSkillForgeCluster(recordingContext(null, failure).ctx, next, 4)).rejects.toBe(failure);
  });
});

// w12-reco-cas-rest. The compare-and-set above is one conditional update, but every other cluster
// write is a full row from the writer's cached snapshot. As a plain upsert it put an older
// revision (and the older `metadata.actions`) back over a newer durable row.
describe("Supabase persistSkillForgeCluster", () => {
  const CLUSTER_UUID = "11111111-1111-4111-8111-111111111111";
  const WORKSPACE_UUID = "22222222-2222-4222-8222-222222222222";

  function recordingContext(matched: unknown, error: unknown = null) {
    const calls: Array<{ op: string; args: unknown[] }> = [];
    const writes: unknown[][] = [];
    const upserts: unknown[][] = [];
    const builder: Record<string, unknown> = {};
    for (const op of ["update", "eq", "lte", "select"]) {
      builder[op] = (...args: unknown[]) => {
        calls.push({ op, args });
        return builder;
      };
    }
    builder.then = (onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) =>
      Promise.resolve({ data: matched, error }).then(onFulfilled, onRejected);
    const ctx = {
      client: { from: (table: string) => { calls.push({ op: "from", args: [table] }); return builder; } } as unknown as SupabaseClient,
      resolveScope: async () => ({ workspaceId: WORKSPACE_UUID, projectId: null, ownerId: null }),
      resolveAlias: (id: string) => id,
      recordStoreWrite: (...args: unknown[]) => { writes.push(args); },
      upsert: async (...args: unknown[]) => { upserts.push(args); }
    } as unknown as SupabaseStoreContext;
    return { ctx, calls, writes, upserts };
  }

  const stale = cluster({
    id: CLUSTER_UUID, revision: 3, updatedAt: "2026-07-05T03:00:00.000Z",
    metadata: { actions: [{ action: "hub_propose_skill" }] }
  });

  function chain(calls: Array<{ op: string; args: unknown[] }>): unknown[] {
    return calls.map((call) => (call.op === "update" ? ["update"] : [call.op, ...call.args]));
  }

  it("updates the row only where the durable revision is at or below the one being written", async () => {
    const { ctx, calls, writes, upserts } = recordingContext([{ id: CLUSTER_UUID }]);

    await persistSkillForgeCluster(ctx, stale);

    expect(chain(calls)).toEqual([
      ["from", "skill_forge_clusters"],
      ["update"],
      ["eq", "id", CLUSTER_UUID],
      // The guard: a durable row that another writer advanced past 3 does not match.
      ["lte", "revision", 3],
      ["select", "id"]
    ]);
    const [payload] = calls.find((call) => call.op === "update")!.args as [Record<string, unknown>];
    expect(payload).toMatchObject({
      revision: 3,
      metadata: stale.metadata,
      workflow_fingerprint: stale.workflowFingerprint,
      observation_count: stale.observationCount,
      updated_at: "2026-07-05T03:00:00.000Z"
    });
    // The key is the filter, never a column the update rewrites.
    expect(payload).not.toHaveProperty("id");
    // A projection without a centroid must not clear the durable vector.
    expect(payload).not.toHaveProperty("centroid_embedding");
    // The row matched, so there is no second statement.
    expect(upserts).toEqual([]);
    expect(writes).toEqual([["skill_forge_clusters", "update"]]);
  });

  it.each([
    ["no row matched", []],
    ["a null result", null]
  ])("falls back to an insert that cannot overwrite when %s", async (_label, matched) => {
    const { ctx, upserts } = recordingContext(matched);

    await persistSkillForgeCluster(ctx, stale);

    // Either the cluster is new (inserted) or the durable row is AHEAD (left exactly as it is):
    // `ignoreDuplicates` is what keeps the second case from lowering the revision.
    expect(upserts).toHaveLength(1);
    const [table, row, onConflict, options] = upserts[0] as [string, Record<string, unknown>, string, unknown];
    expect(table).toBe("skill_forge_clusters");
    expect(row).toMatchObject({ id: CLUSTER_UUID, revision: 3, metadata: stale.metadata });
    expect(onConflict).toBe("id");
    expect(options).toEqual({ ignoreDuplicates: true });
  });

  it("writes a missing revision as 0 and guards on 0", async () => {
    const { ctx, calls } = recordingContext([{ id: CLUSTER_UUID }]);
    await persistSkillForgeCluster(ctx, cluster({ id: CLUSTER_UUID, revision: undefined }));
    expect(calls.find((call) => call.op === "lte")?.args).toEqual(["revision", 0]);
    expect((calls.find((call) => call.op === "update")!.args[0] as Record<string, unknown>).revision).toBe(0);
  });

  it("keeps an explicit centroid in the update", async () => {
    const { ctx, calls } = recordingContext([{ id: CLUSTER_UUID }]);
    await persistSkillForgeCluster(ctx, cluster({ id: CLUSTER_UUID, centroidEmbedding: [1, 0] }));
    expect(calls.find((call) => call.op === "update")!.args[0]).toHaveProperty("centroid_embedding");
  });

  it("surfaces a database error instead of falling through to the insert", async () => {
    const { ctx, upserts } = recordingContext(null, { message: "connection reset" });
    await expect(persistSkillForgeCluster(ctx, stale)).rejects.toThrow(/^skill_forge_clusters update failed: connection reset$/);
    expect(upserts).toEqual([]);
  });
});

describe("next-wave Forge recommendation revision boundaries", () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date("2026-09-20T12:00:00Z")); });
  afterEach(() => vi.useRealTimers());

  it.each([NaN, Infinity, -1, 0.5, Number.MAX_SAFE_INTEGER + 1])("refuses an invalid explicit expected revision %s", (expectedRevision) => {
    const dataset = createDemoDataset();
    dataset.skillForgeClusters = [cluster()];
    const before = structuredClone(dataset);
    expect(() => checkRecommendationRevision(dataset, { ...SCOPE, recommendationId: "cluster_revision_test", expectedRevision })).toThrow(RangeError);
    expect(dataset).toEqual(before);
  });

  it("keeps scope lookup ahead of revision detail and does not echo an inaccessible id", () => {
    const dataset = createDemoDataset();
    dataset.skillForgeClusters = [cluster({ id: "private_cluster", projectId: "private_project" })];
    expect(() => checkRecommendationRevision(dataset, { ...SCOPE, recommendationId: "private_cluster", expectedRevision: NaN }))
      .toThrow(/^Recommendation was not found in this scope\.$/);
  });

  it.each(["memory", "jsonl"] as const)("refuses admitted corrupt stored counters before either gated or ungated writes on %s", async (backend) => {
    const dir = mkdtempSync(join(tmpdir(), "serai-forge-counter-"));
    try {
      for (const [index, revision] of [-1, 0.5, Number.MAX_SAFE_INTEGER].entries()) {
        for (const gated of [false, true]) {
          const file = join(dir, `counter-${index}-${gated}.jsonl`);
          let store = backend === "memory"
            ? new InMemoryHubStore(createDemoDataset())
            : new JsonlHubStore(createDemoDataset(), file);
          store.appendSkillForgeCluster(cluster({ revision }));
          if (backend === "jsonl") store = new JsonlHubStore(createDemoDataset(), file);
          expect(store.snapshot().skillForgeClusters.find((row) => row.id === "cluster_revision_test")?.revision).toBe(revision);
          const before = structuredClone(store.snapshot());
          const input = {
            ...SCOPE, recommendationId: "cluster_revision_test", action: "hub_propose_skill",
            actorId: "agent_codex", targetId: "skill_boundary", now: new Date().toISOString(),
            ...(gated ? { expectedRevision: revision } : {})
          };
          await expect(advanceRecommendationRevisionCas(store, input), `counter ${revision}, gated=${gated}`)
            .rejects.toThrow(/revision|counter|integer/i);
          expect(store.snapshot()).toEqual(before);
          expect(() => advanceRecommendationRevision(store, input)).toThrow(/revision|counter|integer/i);
          expect(store.snapshot()).toEqual(before);
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each(["memory", "jsonl"] as const)("preserves missing revision zero, one successful advance and a genuine stale conflict on %s", async (backend) => {
    const dir = mkdtempSync(join(tmpdir(), "serai-forge-counter-control-"));
    try {
      const file = join(dir, "hub.jsonl");
      let store = backend === "memory"
        ? new InMemoryHubStore(createDemoDataset())
        : new JsonlHubStore(createDemoDataset(), file);
      store.appendSkillForgeCluster(cluster({ revision: undefined }));
      if (backend === "jsonl") store = new JsonlHubStore(createDemoDataset(), file);
      const input = { ...SCOPE, recommendationId: "cluster_revision_test", expectedRevision: 0, action: "hub_propose_skill", now: new Date().toISOString() };
      expect(await advanceRecommendationRevisionCas(store, input)).toMatchObject({ status: "ok", recommendation: { revision: 1 } });
      const before = structuredClone(store.snapshot());
      expect(await advanceRecommendationRevisionCas(store, input)).toMatchObject({ status: "stale_recommendation", expectedRevision: 0, actualRevision: 1 });
      expect(store.snapshot()).toEqual(before);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
