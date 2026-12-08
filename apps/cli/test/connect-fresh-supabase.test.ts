import type { SupabaseClient } from "@supabase/supabase-js";
import { describe, expect, it, vi } from "vitest";
import {
  CONTEXT_ACTOR_ACCESS_REQUIRED_MESSAGE,
  createDemoDataset,
  hydrationSectionsForCliCommand,
  SupabaseHubStore,
  type ContextSource,
  type HubDataset
} from "@serai/core";

import type { ConnectContextSource } from "../src/onboard.js";
import { planNewInitProject, projectIdForSlug } from "../src/repo-binding-init.js";
import { registerConnectContextSource, verifyConnectSurfaceContext } from "../src/runtime-store.js";

// Issue #207: `hub connect` against a fresh hosted project failed three ways. These cases drive
// the three fixes through the real SupabaseHubStore over a recording PostgREST double: no
// database, no network, no environment. The store runs its own dataset math and persistence
// queue; the double only records what would have been sent.

const WS = "ws_demo";
const PROJECT = "proj_serai";
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

interface Recording {
  reads: string[];
  writes: Array<{ table: string; op: "upsert" | "insert"; row: Record<string, unknown> }>;
}

function hostedStore(seed: HubDataset = createDemoDataset()): { store: SupabaseHubStore; dataset: HubDataset } & Recording {
  const reads: string[] = [];
  const writes: Recording["writes"] = [];
  const singleRows: Record<string, Record<string, unknown>> = {
    workspaces: { id: WS, owner_id: "user_avenox", slug: "northwind" },
    projects: { id: PROJECT, workspace_id: WS, owner_id: "user_avenox", slug: "serai" }
  };
  function makeBuilder(table: string): Record<string, unknown> {
    let single = false;
    const record = (op: "upsert" | "insert") => (payload: unknown) => {
      for (const row of Array.isArray(payload) ? payload : [payload]) writes.push({ table, op, row: row as Record<string, unknown> });
      return proxy;
    };
    const base: Record<string, unknown> = {
      select: () => {
        reads.push(table);
        return proxy;
      },
      upsert: record("upsert"),
      insert: record("insert"),
      maybeSingle: () => {
        single = true;
        return proxy;
      },
      single: () => {
        single = true;
        return proxy;
      },
      then: (onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) =>
        Promise.resolve({ data: single ? singleRows[table] ?? null : [], error: null }).then(onFulfilled, onRejected)
    };
    const proxy: Record<string, unknown> = new Proxy(base, {
      get(target, prop, receiver) {
        if (prop in target) return Reflect.get(target, prop, receiver);
        return () => proxy;
      }
    });
    return proxy;
  }
  const store = new SupabaseHubStore(seed, {
    url: "http://127.0.0.1:1",
    serviceRoleKey: ["sk", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("-"),
    client: {
      from: (table: string) => makeBuilder(table),
      rpc: () => Promise.resolve({ data: [], error: null })
    } as unknown as SupabaseClient
  });
  // The store normalizes its seed, so fixtures are added to the dataset the store actually serves.
  return { store, dataset: store.snapshot(), reads, writes };
}

/** A freshly enrolled, unclaimed agent: present in the workspace, owned by nobody with a seat. */
function withUnclaimedAgent(dataset: HubDataset): string {
  const template = dataset.actors.find((actor) => actor.id === "agent_codex");
  if (!template) throw new Error("demo dataset lost agent_codex");
  const agentId = "agent_fresh_unclaimed";
  dataset.actors.push({ ...template, id: agentId, ownerId: "user_provisional_unclaimed", label: "Fresh", displayName: "Fresh" });
  return agentId;
}

describe("verifyConnectSurfaceContext on a hosted store", () => {
  it("reports awaiting-claim for a fresh unclaimed enrollment instead of aborting connect", () => {
    const { store, dataset } = hostedStore();
    const actorId = withUnclaimedAgent(dataset);

    // The refusal itself is untouched: the unclaimed agent still reads no context.
    expect(() => store.getContext({ workspaceId: WS, projectId: PROJECT, actorId, surface: "codex", task: "x" }))
      .toThrow(CONTEXT_ACTOR_ACCESS_REQUIRED_MESSAGE);

    expect(verifyConnectSurfaceContext({
      store, workspaceId: WS, projectId: PROJECT, actorId, actorFound: false, surface: "codex", enrollmentClaimed: false
    })).toEqual({ surface: "codex", actorId, actorFound: false, contextSources: 0, hookDecision: "awaiting-claim" });
  });

  it("verifies a claimed agent with a workspace role as before", () => {
    const { store } = hostedStore();
    const result = verifyConnectSurfaceContext({
      store, workspaceId: WS, projectId: PROJECT, actorId: "agent_codex", actorFound: true, surface: "codex", enrollmentClaimed: true
    });
    expect(result).toMatchObject({ surface: "codex", actorId: "agent_codex", actorFound: true, hookDecision: "awaiting-session-start" });
    expect(result.contextSnapshotId).toEqual(expect.any(String));
    expect(result.contextSources).toBeGreaterThanOrEqual(0);
  });

  it("rethrows the access refusal for a CLAIMED enrollment: a claimed agent without a role is a real fault", () => {
    const { store, dataset } = hostedStore();
    const actorId = withUnclaimedAgent(dataset);
    expect(() => verifyConnectSurfaceContext({
      store, workspaceId: WS, projectId: PROJECT, actorId, actorFound: true, surface: "codex", enrollmentClaimed: true
    })).toThrow(CONTEXT_ACTOR_ACCESS_REQUIRED_MESSAGE);
  });

  it("rethrows a different store failure for an unclaimed enrollment instead of calling it a pending claim", () => {
    const { store, dataset } = hostedStore();
    const actorId = withUnclaimedAgent(dataset);
    let thrown: unknown;
    try {
      verifyConnectSurfaceContext({
        store, workspaceId: "ws_does_not_exist", projectId: PROJECT, actorId, actorFound: false, surface: "codex", enrollmentClaimed: false
      });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).not.toBe(CONTEXT_ACTOR_ACCESS_REQUIRED_MESSAGE);
  });

  it.each([
    ["a TypeError from a bug", new TypeError("cannot read properties of undefined")],
    ["a hydration failure", new Error("hydrate failed: facets timed out")],
    ["a message that only contains the refusal text", new Error(`wrapped: ${CONTEXT_ACTOR_ACCESS_REQUIRED_MESSAGE}`)],
    ["a non-Error throwable carrying the refusal text", CONTEXT_ACTOR_ACCESS_REQUIRED_MESSAGE]
  ])("rethrows %s unchanged while unclaimed", (_label, failure) => {
    const store = { getContext: () => { throw failure; } };
    let thrown: unknown;
    try {
      verifyConnectSurfaceContext({
        store, workspaceId: WS, projectId: PROJECT, actorId: "agent_x", actorFound: false, surface: "codex", enrollmentClaimed: false
      });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBe(failure);
  });
});

describe("planNewInitProject", () => {
  const uuid = "5b0c1d2e-3f4a-4b5c-8d6e-7f8091a2b3c4";
  const newUuid = () => uuid;

  it("gives a hosted store a real UUID so the binding file and the store name the same project", async () => {
    const planned = planNewInitProject({ workspaceId: WS, desiredSlug: "acme-app", workspaceProjects: [], hostedStore: true, newUuid });
    expect(planned).toEqual({ id: uuid, slug: "acme-app" });

    const { store, writes } = hostedStore();
    store.appendProject({ id: planned.id, workspaceId: WS, ownerId: "user_avenox", slug: planned.slug, name: "acme", createdAt: "2026-10-01T00:00:00.000Z" });
    await store.flush();
    // What .serai/config.json would record is exactly what the hosted store persists and serves.
    expect(writes.filter((write) => write.table === "projects").map((write) => write.row.id)).toEqual([planned.id]);
    expect(store.snapshot().projects.some((project) => project.id === planned.id)).toBe(true);
  });

  it("shows why proj_<slug> could not stay on a hosted store: the persisted id is a different, derived UUID", async () => {
    const legacyId = projectIdForSlug("acme-app");
    const { store, writes } = hostedStore();
    store.appendProject({ id: legacyId, workspaceId: WS, ownerId: "user_avenox", slug: "acme-app", name: "acme", createdAt: "2026-10-01T00:00:00.000Z" });
    await store.flush();
    const persisted = writes.filter((write) => write.table === "projects").map((write) => String(write.row.id));
    expect(persisted).toHaveLength(1);
    expect(persisted[0]).not.toBe(legacyId);
    expect(persisted[0]).toMatch(UUID_PATTERN);
  });

  it("keeps the readable proj_<slug> id on a local store, even in a UUID workspace", () => {
    expect(planNewInitProject({
      workspaceId: "5e1a0042-0000-4000-8000-000000000042", desiredSlug: "acme-app", workspaceProjects: [], hostedStore: false, newUuid
    })).toEqual({ id: "proj_acme_app", slug: "acme-app" });
  });

  it.each([true, false])("falls back to the default slug for an empty one (hosted=%s)", (hosted) => {
    const planned = planNewInitProject({ workspaceId: WS, desiredSlug: "", workspaceProjects: [], hostedStore: hosted, newUuid });
    expect(planned.slug).toBe("default");
    expect(planned.id).toBe(hosted ? uuid : "proj_default");
  });

  it("refuses a second hosted project with the same slug and names the one to bind to", () => {
    const existing = { id: "5e1a0000-0000-4000-8000-00000000b002", slug: "acme-app" };
    expect(() => planNewInitProject({ workspaceId: WS, desiredSlug: "acme-app", workspaceProjects: [existing], hostedStore: true, newUuid }))
      .toThrow(/^Cannot create project "acme-app": project 5e1a0000-0000-4000-8000-00000000b002 already uses that slug in workspace ws_demo\. Pass --project 5e1a0000-0000-4000-8000-00000000b002 to bind to it\.$/);
  });

  it("does not treat another slug as a collision on a hosted store", () => {
    expect(planNewInitProject({
      workspaceId: WS, desiredSlug: "acme-app", workspaceProjects: [{ id: "5e1a0000-0000-4000-8000-00000000b002", slug: "acme-api" }], hostedStore: true, newUuid
    }).id).toBe(uuid);
  });

  it("keeps the local id-collision refusal byte for byte", () => {
    expect(() => planNewInitProject({
      workspaceId: WS, desiredSlug: "acme-app", workspaceProjects: [{ id: "proj_acme_app", slug: "something-else" }], hostedStore: false, newUuid
    })).toThrow(/^Cannot create project proj_acme_app: id already exists\. Pass --project proj_acme_app to bind to it\.$/);
  });
});

describe("registerConnectContextSource idempotency on a hosted store", () => {
  const candidate: ConnectContextSource = {
    status: "detected",
    kind: "managed-memory" as ConnectContextSource["kind"],
    type: "markdown-folder",
    name: "connect-fixture-source",
    rootUri: "file:///current/path",
    path: "/current/path",
    alias: "connect-fixture",
    includeGlobs: [],
    excludeGlobs: [],
    indexStrategy: "manual"
  };
  const existing = (overrides: Partial<ContextSource>): ContextSource => ({
    id: "ctx_existing",
    workspaceId: WS,
    projectId: PROJECT,
    scope: "project",
    type: "markdown-folder",
    name: candidate.name,
    rootUri: "file:///an/older/path",
    alias: "older-alias",
    includeGlobs: [],
    excludeGlobs: [],
    indexStrategy: "manual",
    enabled: true,
    ...overrides
  });
  const register = (store: SupabaseHubStore) =>
    registerConnectContextSource({ store, source: candidate, workspaceId: WS, projectId: PROJECT, actorId: "agent_codex" });

  it("hydrates context sources for connect, so a re-run can see the rows it already wrote", async () => {
    const sections = hydrationSectionsForCliCommand("connect");
    expect(sections).toContain("contextSources");
    const { store, reads } = hostedStore();
    await store.refresh({ workspaceId: WS, projectId: PROJECT }, { sections });
    expect(reads).toContain("context_sources");
  });

  it("skips a source whose name the same project already holds (the duplicate-key case)", async () => {
    const { store, dataset, writes } = hostedStore();
    dataset.contextSources.push(existing({}));
    const result = register(store);
    expect(result).toMatchObject({ skipped: true, reason: "already registered" });
    expect(result.source?.id).toBe("ctx_existing");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(writes.filter((write) => write.table === "context_sources")).toEqual([]);
    expect(store.snapshot().contextSources.filter((source) => source.name === candidate.name)).toHaveLength(1);
  });

  it.each([
    ["a global source with the same name", { id: "ctx_global", scope: "global", projectId: undefined }],
    ["another project's source with the same name", { id: "ctx_other", projectId: "proj_other" }],
    ["another workspace's source with the same name", { id: "ctx_foreign", workspaceId: "ws_other" }]
  ] as const)("still registers the project source next to %s", async (_label, overrides) => {
    const { store, dataset, writes } = hostedStore();
    dataset.contextSources.push(existing(overrides as Partial<ContextSource>));
    const result = register(store);
    expect(result.skipped).toBeUndefined();
    expect(result.source).toMatchObject({ scope: "project", projectId: PROJECT, name: candidate.name });
    expect(result.receipt?.toolName).toBe("hub_connect_context_source");
    // The double has no receipt ledger, so the queue is observed rather than flushed.
    await vi.waitFor(() =>
      expect(writes.some((write) => write.table === "context_sources" && write.row.name === candidate.name)).toBe(true)
    );
  });

  it("skips a global registration when a global source already has the name", () => {
    const { store, dataset } = hostedStore();
    dataset.contextSources.push(existing({ id: "ctx_global", scope: "global", projectId: undefined }));
    expect(registerConnectContextSource({ store, source: candidate, workspaceId: WS, actorId: "agent_codex" }))
      .toMatchObject({ skipped: true, reason: "already registered", source: { id: "ctx_global" } });
  });

  it("does not let a project source block a global registration with the same name", () => {
    const { store, dataset } = hostedStore();
    dataset.contextSources.push(existing({}));
    const result = registerConnectContextSource({ store, source: candidate, workspaceId: WS, actorId: "agent_codex" });
    expect(result.skipped).toBeUndefined();
    expect(result.source).toMatchObject({ scope: "global", name: candidate.name });
  });

  it("keeps the original rule: same root and alias is already registered, whatever the name", () => {
    const { store, dataset } = hostedStore();
    dataset.contextSources.push(existing({ id: "ctx_same_root", name: "renamed", rootUri: candidate.rootUri, alias: candidate.alias, scope: "global", projectId: undefined }));
    const result = register(store);
    expect(result).toMatchObject({ skipped: true, reason: "already registered" });
    expect(result.source?.id).toBe("ctx_same_root");
  });

  it("is idempotent across two runs on one store", () => {
    const { store } = hostedStore();
    const first = register(store);
    const second = register(store);
    expect(first.skipped).toBeUndefined();
    expect(second).toMatchObject({ skipped: true, reason: "already registered" });
    expect(second.source?.id).toBe(first.source?.id);
    expect(store.snapshot().contextSources.filter((source) => source.name === candidate.name)).toHaveLength(1);
  });

  it("does nothing for a source that was not detected", () => {
    const { store } = hostedStore();
    expect(registerConnectContextSource({
      store, source: { ...candidate, status: "missing" }, workspaceId: WS, projectId: PROJECT, actorId: "agent_codex"
    })).toEqual({ skipped: true, reason: "source path was not detected" });
  });
});
