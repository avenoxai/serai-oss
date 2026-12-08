import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRuntimeStore, demoDataset, type HubDataset, type WorkspaceMember } from "@serai/core";
import type { DbClient } from "../lib/db";

// The abandon lane is destructive-ish, so `reapFleetRunsRecord` must demand a write-capable
// (editor+) seat for abandonStalled=true even in a dry-run preview. The verified-Supabase seam
// isn't reachable through the real request pipeline in a unit test, so we mock the DAO's runtime
// boundaries (db client, scope, store loader) and let the REAL actor-auth wall + REAL @serai/core
// viewer resolvers run end-to-end against the demo dataset. No auth logic is mocked.
const mocks = vi.hoisted(() => ({
  getRequestDbClient: vi.fn(),
  requireWebScope: vi.fn(),
  loadRuntimeStore: vi.fn(),
  flushRuntimeStore: vi.fn()
}));

type StubbedUser = { id: string; email?: string };
type StubbedAuthClient = {
  auth: { getUser: () => Promise<{ data: { user: StubbedUser | null }; error: unknown }> };
};

vi.mock("../lib/request-context", () => ({
  getRequestDbClient: mocks.getRequestDbClient,
  // Real verification shape: resolve the session owner from the injected client, nothing else.
  getVerifiedUserId: async (client: StubbedAuthClient) => {
    const auth = await client.auth.getUser();
    return auth.error || !auth.data.user ? null : auth.data.user.id;
  },
  // Same shape as the real primitive (id + email + avatar seed) — the actor wall reads the
  // email off it to evaluate the pre-launch allowlist.
  getVerifiedUserIdentity: async (client: StubbedAuthClient) => {
    const auth = await client.auth.getUser();
    const user = auth.error ? null : auth.data.user;
    if (!user?.email) return null;
    return { id: user.id, email: user.email, seed: "seed" };
  }
}));
vi.mock("../lib/scope-resolver", () => ({ requireWebScope: mocks.requireWebScope }));
vi.mock("../lib/runtime-store", () => ({
  loadRuntimeStore: mocks.loadRuntimeStore,
  // reapFleetRunsRecord (the mutation path under test) uses loadRuntimeStore; the read dashboards
  // use loadRuntimeStoreSnapshot. Alias it to the same fn so fleet.ts binds even though this suite
  // never drives the read path.
  loadRuntimeStoreSnapshot: mocks.loadRuntimeStore,
  flushRuntimeStore: mocks.flushRuntimeStore
}));

// Imported AFTER the mocks are registered so the DAO binds to them.
const { reapFleetRunsRecord } = await import("../lib/dao/fleet");

const WS = "ws_demo";
const PROJECT = "proj_serai";

function supabaseDb(userId: string): DbClient {
  return {
    kind: "supabase",
    url: "https://example.supabase.co",
    client: { auth: { getUser: async () => ({ data: { user: { id: userId } }, error: null }) } }
  } as unknown as DbClient;
}

// Fresh dataset per test (never mutate the shared singleton), optionally with an extra member.
function datasetWith(extraMember?: WorkspaceMember): HubDataset {
  const dataset = JSON.parse(JSON.stringify(demoDataset)) as HubDataset;
  if (extraMember) dataset.members.push(extraMember);
  return dataset;
}

function primeStore(dataset: HubDataset) {
  const store = createRuntimeStore(dataset);
  mocks.getRequestDbClient.mockReset();
  mocks.requireWebScope.mockReset();
  mocks.loadRuntimeStore.mockReset();
  mocks.flushRuntimeStore.mockReset();
  mocks.requireWebScope.mockResolvedValue({ workspaceId: WS, projectId: PROJECT });
  mocks.loadRuntimeStore.mockResolvedValue(store);
  mocks.flushRuntimeStore.mockResolvedValue(undefined);
  return store;
}

describe("reapFleetRunsRecord abandonStalled seat gate", () => {
  // Open-product precondition: this suite pins the SEAT gate. The access flag fails safe to
  // "closed" when unset, which would deny at the actor wall for every seat alike and make the
  // editor-vs-viewer distinction unobservable.
  beforeEach(() => {
    vi.stubEnv("SERAI_ACCESS_MODE", "open");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("blocks a read-only viewer from previewing the abandon lane (403)", async () => {
    primeStore(datasetWith());
    mocks.getRequestDbClient.mockResolvedValue(supabaseDb("user_reader")); // viewer member

    await expect(
      reapFleetRunsRecord({ abandonStalled: true, olderThanHours: 72 })
    ).rejects.toMatchObject({ name: "WebAuthError", status: 403 });
  });

  it("blocks an operator seat from the abandon lane (403)", async () => {
    primeStore(
      datasetWith({
        id: "member_operator",
        workspaceId: WS,
        userId: "user_operator",
        role: "operator",
        status: "active",
        createdAt: new Date().toISOString()
      } as WorkspaceMember)
    );
    mocks.getRequestDbClient.mockResolvedValue(supabaseDb("user_operator"));

    await expect(
      reapFleetRunsRecord({ abandonStalled: true, olderThanHours: 72 })
    ).rejects.toMatchObject({ name: "WebAuthError", status: 403 });
  });

  it("admits an editor seat to preview the abandon lane", async () => {
    primeStore(datasetWith());
    mocks.getRequestDbClient.mockResolvedValue(supabaseDb("user_ayse")); // editor member

    const outcome = await reapFleetRunsRecord({ abandonStalled: true, olderThanHours: 72 });
    expect(outcome.result.dryRun).toBe(true);
    expect(Array.isArray(outcome.result.abandonable)).toBe(true);
  });

  it("keeps a plain dry-run preview open to a read-only viewer (no abandon escalation)", async () => {
    primeStore(datasetWith());
    mocks.getRequestDbClient.mockResolvedValue(supabaseDb("user_reader")); // viewer member

    const outcome = await reapFleetRunsRecord({ olderThanHours: 24 });
    expect(outcome.result.dryRun).toBe(true);
    expect(outcome.result.abandonable).toEqual([]);
  });
});
