import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SupabaseClient } from "@supabase/supabase-js";
import { agentIdentityInScope, findAgentIdentityInActors, isRetiredActor } from "../src/actors.js";
import { createEmptyDataset, InMemoryHubStore, JsonlHubStore, SqliteHubStore } from "../src/store.js";
import { MirrorSnapshotStore } from "../src/store/mirror.js";
import { SupabaseHubStore } from "../src/supabase-store.js";
import type { HubActor, HubDataset } from "../src/types.js";

// FW-F2. `dataset.actors` is hydrated through a newest-first REFRESH_ROW_WINDOW slice, so it
// cannot answer "does this identity exist in this workspace?" — an identity older than the window
// is simply absent. `HubStore.readAgentIdentity` is the targeted, window-independent point read
// that can, and every backend must answer it the same way or an authorization decision made on
// top of it means different things on different backends.

const WORKSPACE = "ws-identity-read";
const OTHER_WORKSPACE = "ws-identity-read-other";
const PROJECT = "proj-identity-read";
const OTHER_PROJECT = "proj-identity-read-sibling";

function actor(overrides: Partial<HubActor> & Pick<HubActor, "id" | "workspaceId">): HubActor {
  return {
    projectId: PROJECT,
    ownerId: "user-identity-read",
    surface: "codex",
    label: "Lane",
    runtimeFamily: "coding-agent",
    connectionMode: "cli",
    capabilities: ["context-read"],
    displayName: "Lane",
    ...overrides
  };
}

const PROJECT_BOUND = actor({ id: "agent-project-bound", workspaceId: WORKSPACE });
const WORKSPACE_GLOBAL = actor({ id: "agent-workspace-global", workspaceId: WORKSPACE, projectId: undefined });
const SIBLING_PROJECT = actor({ id: "agent-sibling-project", workspaceId: WORKSPACE, projectId: OTHER_PROJECT });
const RETIRED = actor({
  id: "agent-retired",
  workspaceId: WORKSPACE,
  metadata: { retired: true, retiredReason: "lane closed", retiredAt: "2026-07-11T00:00:00.000Z" }
});
const FOREIGN_WORKSPACE = actor({ id: "agent-foreign", workspaceId: OTHER_WORKSPACE });

function seedDataset(): HubDataset {
  const dataset = createEmptyDataset();
  dataset.actors = [PROJECT_BOUND, WORKSPACE_GLOBAL, SIBLING_PROJECT, RETIRED, FOREIGN_WORKSPACE].map((row) => ({
    ...row
  }));
  return dataset;
}

describe("agentIdentityInScope", () => {
  it.each([
    {
      label: "a project-bound identity inside its own project",
      row: PROJECT_BOUND,
      scope: { workspaceId: WORKSPACE, projectId: PROJECT },
      expected: true
    },
    {
      label: "a project-bound identity in a sibling project",
      row: SIBLING_PROJECT,
      scope: { workspaceId: WORKSPACE, projectId: PROJECT },
      expected: false
    },
    {
      label: "a workspace-global identity inside any project scope",
      row: WORKSPACE_GLOBAL,
      scope: { workspaceId: WORKSPACE, projectId: PROJECT },
      expected: true
    },
    {
      label: "a project-bound identity asked workspace-wide (no project narrowing)",
      row: SIBLING_PROJECT,
      scope: { workspaceId: WORKSPACE },
      expected: true
    },
    {
      label: "an identity in another workspace",
      row: FOREIGN_WORKSPACE,
      scope: { workspaceId: WORKSPACE, projectId: PROJECT },
      expected: false
    },
    {
      label: "an identity in another workspace even without project narrowing",
      row: FOREIGN_WORKSPACE,
      scope: { workspaceId: WORKSPACE },
      expected: false
    }
  ])("accepts/rejects $label", ({ row, scope, expected }) => {
    expect(agentIdentityInScope(row, scope)).toBe(expected);
  });

  // The wall's 403 is about SCOPE, never about lifecycle: a retired seat's run history is still
  // part of the workspace timeline, so it must stay an addressable explicit filter target even
  // though `isRetiredActor` removes it from implicit selection.
  it("keeps a retired identity in scope (retirement gates selection, not history)", () => {
    expect(isRetiredActor(RETIRED)).toBe(true);
    expect(agentIdentityInScope(RETIRED, { workspaceId: WORKSPACE, projectId: PROJECT })).toBe(true);
  });
});

describe("findAgentIdentityInActors", () => {
  it("keys on id AND workspace so a same-id row in another tenant is never returned", () => {
    const collision = actor({ id: PROJECT_BOUND.id, workspaceId: OTHER_WORKSPACE });
    const actors = [collision, PROJECT_BOUND];

    expect(findAgentIdentityInActors(actors, { workspaceId: WORKSPACE, actorId: PROJECT_BOUND.id }))
      .toBe(PROJECT_BOUND);
    expect(findAgentIdentityInActors(actors, { workspaceId: OTHER_WORKSPACE, actorId: PROJECT_BOUND.id }))
      .toBe(collision);
  });

  it("returns undefined for an empty relation and for an unknown id", () => {
    expect(findAgentIdentityInActors([], { workspaceId: WORKSPACE, actorId: PROJECT_BOUND.id })).toBeUndefined();
    expect(findAgentIdentityInActors([PROJECT_BOUND], { workspaceId: WORKSPACE, actorId: "agent-ghost" }))
      .toBeUndefined();
  });
});

describe("HubStore.readAgentIdentity backend parity", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "serai-identity-read-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function backends(): Array<{ label: string; store: { readAgentIdentity: InMemoryHubStore["readAgentIdentity"] } }> {
    return [
      { label: "in-memory", store: new InMemoryHubStore(seedDataset()) },
      { label: "jsonl", store: new JsonlHubStore(seedDataset(), join(dir, "store.jsonl")) },
      { label: "sqlite", store: new SqliteHubStore(seedDataset(), join(dir, "store.sqlite")) },
      { label: "mirror", store: new MirrorSnapshotStore(seedDataset(), join(dir, "mirror")) }
    ];
  }

  it("returns the identity by id inside its workspace on every backend", async () => {
    for (const { label, store } of backends()) {
      const found = await store.readAgentIdentity({ workspaceId: WORKSPACE, actorId: PROJECT_BOUND.id });
      expect(found, label).toBeDefined();
      expect(found!.id, label).toBe(PROJECT_BOUND.id);
      expect(found!.workspaceId, label).toBe(WORKSPACE);
      expect(found!.projectId, label).toBe(PROJECT);
    }
  });

  it("refuses to cross the workspace boundary on every backend", async () => {
    for (const { label, store } of backends()) {
      // The row exists — in another tenant. The read is workspace-scoped, so this is `undefined`,
      // not a leak.
      expect(await store.readAgentIdentity({ workspaceId: WORKSPACE, actorId: FOREIGN_WORKSPACE.id }), label)
        .toBeUndefined();
      expect(await store.readAgentIdentity({ workspaceId: OTHER_WORKSPACE, actorId: FOREIGN_WORKSPACE.id }), label)
        .toBeDefined();
    }
  });

  it("returns undefined for an id that exists nowhere, on every backend", async () => {
    for (const { label, store } of backends()) {
      expect(await store.readAgentIdentity({ workspaceId: WORKSPACE, actorId: "agent-ghost" }), label)
        .toBeUndefined();
    }
  });

  // The store answers "does this row exist in this workspace", not "may this caller use it here".
  // Returning the sibling-project row is what lets the caller distinguish "bound elsewhere" from
  // "does not exist"; collapsing them in the store would make the two indistinguishable forever.
  it("returns a sibling-project identity and leaves project scoping to the caller, on every backend", async () => {
    for (const { label, store } of backends()) {
      const found = await store.readAgentIdentity({ workspaceId: WORKSPACE, actorId: SIBLING_PROJECT.id });
      expect(found, label).toBeDefined();
      expect(found!.projectId, label).toBe(OTHER_PROJECT);
      expect(agentIdentityInScope(found!, { workspaceId: WORKSPACE, projectId: PROJECT }), label).toBe(false);
    }
  });

  it("keeps a retired identity addressable on every backend", async () => {
    for (const { label, store } of backends()) {
      const found = await store.readAgentIdentity({ workspaceId: WORKSPACE, actorId: RETIRED.id });
      expect(found, label).toBeDefined();
      expect(isRetiredActor(found!), label).toBe(true);
    }
  });

  it("is a pure read: the ambient dataset is unchanged afterwards", async () => {
    const dataset = seedDataset();
    const store = new InMemoryHubStore(dataset);
    const before = JSON.stringify(store.snapshot());

    await store.readAgentIdentity({ workspaceId: WORKSPACE, actorId: PROJECT_BOUND.id });
    await store.readAgentIdentity({ workspaceId: WORKSPACE, actorId: "agent-ghost" });

    expect(JSON.stringify(store.snapshot())).toBe(before);
  });
});

// --- Supabase: the backend the window actually bites on ---------------------------------------

const WORKSPACE_UUID = "11111111-1111-4111-8111-111111111111";
const OWNER_UUID = "22222222-2222-4222-8222-222222222222";
const IDENTITY_UUID = "33333333-3333-4333-8333-333333333333";
const PROFILE_UUID = "44444444-4444-4444-8444-444444444444";

type FakeRow = Record<string, unknown>;

/**
 * A SupabaseHubStore over a recording fake PostgREST client. Every builder method is a chainable
 * no-op except `eq` (recorded, so the workspace boundary can be proven to live in the QUERY rather
 * than in a post-filter) and the awaited result (per-table canned rows). `from(table)` is recorded
 * so the read's table footprint — its hydration diet — is observable.
 */
function makeRecordingSupabaseStore(rowsByTable: Record<string, FakeRow | null>) {
  const touchedTables: string[] = [];
  const equalityFilters: Record<string, Array<[string, unknown]>> = {};

  function makeBuilder(table: string): Record<string, unknown> {
    let single = false;
    const proxy: Record<string, unknown> = new Proxy(
      {
        maybeSingle: () => {
          single = true;
          return proxy;
        },
        eq: (column: string, value: unknown) => {
          (equalityFilters[table] ??= []).push([column, value]);
          return proxy;
        },
        then: (onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) => {
          const row = rowsByTable[table] ?? null;
          return Promise.resolve({ data: single ? row : row ? [row] : [], error: null }).then(
            onFulfilled,
            onRejected
          );
        }
      } as Record<string, unknown>,
      {
        get(target, prop, receiver) {
          if (prop in target) return Reflect.get(target, prop, receiver);
          return () => proxy;
        }
      }
    );
    return proxy;
  }

  const store = new SupabaseHubStore(createEmptyDataset(), {
    url: "http://127.0.0.1:1",
    serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
    client: {
      from: (table: string) => {
        touchedTables.push(table);
        return makeBuilder(table);
      }
    } as unknown as SupabaseClient
  });

  return { store, touchedTables, equalityFilters };
}

const WORKSPACE_ROW: FakeRow = { id: WORKSPACE_UUID, owner_id: OWNER_UUID, slug: "identity-read" };
const IDENTITY_ROW: FakeRow = {
  id: IDENTITY_UUID,
  workspace_id: WORKSPACE_UUID,
  project_id: null,
  owner_id: OWNER_UUID,
  scope: "global",
  surface: "codex",
  label: "Windowed-out lane",
  runtime_family: "coding-agent",
  connection_mode: "cli",
  capabilities: ["context-read"],
  display_name: "Windowed-out lane",
  metadata: {}
};
const PROFILE_ROW: FakeRow = {
  id: PROFILE_UUID,
  workspace_id: WORKSPACE_UUID,
  project_id: null,
  owner_id: OWNER_UUID,
  member_id: OWNER_UUID,
  scope: "global",
  preferred_name: "Windowed-out profile",
  status: "active",
  visibility: "workspace",
  injection_mode: "session-start",
  applies_to_surfaces: [],
  source_receipt_ids: [],
  metadata: {},
  created_at: "2026-07-11T00:00:00.000Z",
  updated_at: "2026-07-11T00:00:00.000Z"
};

describe("SupabaseHubStore.readSeatProfile", () => {
  it("performs one workspace-keyed point read outside the hydration window", async () => {
    const { store, equalityFilters, touchedTables } = makeRecordingSupabaseStore({
      workspaces: WORKSPACE_ROW,
      seat_profiles: PROFILE_ROW
    });
    expect(store.snapshot().seatProfiles).toHaveLength(0);

    await expect(store.readSeatProfile({ workspaceId: WORKSPACE_UUID, profileId: PROFILE_UUID }))
      .resolves.toMatchObject({ id: PROFILE_UUID, workspaceId: WORKSPACE_UUID, scope: "global" });
    expect(equalityFilters.seat_profiles).toEqual([
      ["id", PROFILE_UUID],
      ["workspace_id", WORKSPACE_UUID]
    ]);
    expect(new Set(touchedTables)).toEqual(new Set(["workspaces", "seat_profiles"]));
    expect(store.snapshot().seatProfiles).toHaveLength(0);
  });

  it("returns absent without querying for malformed non-uuid ids", async () => {
    const { store, touchedTables } = makeRecordingSupabaseStore({ workspaces: WORKSPACE_ROW });
    await expect(store.readSeatProfile({ workspaceId: WORKSPACE_UUID, profileId: "" })).resolves.toBeUndefined();
    expect(touchedTables).not.toContain("seat_profiles");
  });
});

describe("SupabaseHubStore.readAgentIdentity", () => {
  it("reads a row the hydrated dataset never loaded, mapped through the shared row mapper", async () => {
    const { store } = makeRecordingSupabaseStore({
      workspaces: WORKSPACE_ROW,
      agent_identities: IDENTITY_ROW
    });
    // Precondition for the whole fix: the identity is NOT in the windowed snapshot.
    expect(store.snapshot().actors).toHaveLength(0);

    const found = await store.readAgentIdentity({ workspaceId: WORKSPACE_UUID, actorId: IDENTITY_UUID });

    expect(found).toMatchObject({
      id: IDENTITY_UUID,
      workspaceId: WORKSPACE_UUID,
      projectId: undefined,
      ownerId: OWNER_UUID,
      surface: "codex"
    });
    // Still a pure read — nothing was folded into the ambient dataset.
    expect(store.snapshot().actors).toHaveLength(0);
  });

  it("scopes the select by id AND workspace_id in the query itself", async () => {
    const { store, equalityFilters } = makeRecordingSupabaseStore({
      workspaces: WORKSPACE_ROW,
      agent_identities: IDENTITY_ROW
    });

    await store.readAgentIdentity({ workspaceId: WORKSPACE_UUID, actorId: IDENTITY_UUID });

    expect(equalityFilters.agent_identities).toEqual([
      ["id", IDENTITY_UUID],
      ["workspace_id", WORKSPACE_UUID]
    ]);
  });

  // The hydration-diet pin: an authorization point read must not drag a facet refresh behind it.
  it("stays on the identity diet — only scope resolution and agent_identities are touched", async () => {
    const { store, touchedTables } = makeRecordingSupabaseStore({
      workspaces: WORKSPACE_ROW,
      agent_identities: IDENTITY_ROW
    });

    await store.readAgentIdentity({ workspaceId: WORKSPACE_UUID, actorId: IDENTITY_UUID });

    expect(new Set(touchedTables)).toEqual(new Set(["workspaces", "agent_identities"]));
    for (const wideFacet of ["run_events", "runs", "tool_call_receipts", "documents", "workflow_tasks", "facts"]) {
      expect(touchedTables).not.toContain(wideFacet);
    }
  });

  it("returns undefined when the workspace holds no such identity", async () => {
    const { store } = makeRecordingSupabaseStore({ workspaces: WORKSPACE_ROW, agent_identities: null });

    expect(await store.readAgentIdentity({ workspaceId: WORKSPACE_UUID, actorId: IDENTITY_UUID })).toBeUndefined();
  });

  // A seed/demo alias that was never persisted is not a uuid. Sending it to PostgREST raises
  // 22P02 (`invalid input syntax for type uuid`), which would surface as a 500 on a question whose
  // honest answer is "no such identity here" — so the keyed select is never issued.
  it("answers a non-uuid actor id as absent without issuing the keyed select", async () => {
    const { store, touchedTables } = makeRecordingSupabaseStore({
      workspaces: WORKSPACE_ROW,
      agent_identities: IDENTITY_ROW
    });

    expect(await store.readAgentIdentity({ workspaceId: WORKSPACE_UUID, actorId: "agent_codex" })).toBeUndefined();
    expect(touchedTables).not.toContain("agent_identities");
  });

  it("surfaces a workspace that cannot be resolved as an error rather than a silent accept", async () => {
    const { store } = makeRecordingSupabaseStore({ workspaces: null, agent_identities: IDENTITY_ROW });

    await expect(
      store.readAgentIdentity({ workspaceId: WORKSPACE_UUID, actorId: IDENTITY_UUID })
    ).rejects.toThrow(/Workspace not found for SupabaseHubStore/);
  });
});
