import { createDemoDataset } from "@serai/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getRequestDbClient: vi.fn(),
  loadRuntimeStoreSnapshot: vi.fn()
}));

vi.mock("../lib/request-context", async (importOriginal) => ({
  ...await importOriginal<typeof import("../lib/request-context")>(),
  getRequestDbClient: mocks.getRequestDbClient
}));

vi.mock("../lib/runtime-store", async (importOriginal) => ({
  // Keep the independent current-principal loader real; this fixture controls content only.
  ...await importOriginal<typeof import("../lib/runtime-store")>(),
  loadRuntimeStoreSnapshot: mocks.loadRuntimeStoreSnapshot
}));

import { GET as getAgents } from "../app/api/agents/route";

describe("/api/agents private-beta session wall", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("SERAI_ACCESS_MODE", "closed");
    vi.stubEnv("SERAI_ACCESS_ALLOWLIST", "operator@serai.run");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("denies a non-allowlisted existing session before workspace discovery or store hydration", async () => {
    const from = vi.fn(() => {
      throw new Error("closed-mode agent discovery reached a tenant query");
    });
    mocks.getRequestDbClient.mockResolvedValue({
      kind: "supabase",
      url: "https://example.supabase.co",
      client: {
        auth: {
          getUser: vi.fn().mockResolvedValue({
            data: {
              user: {
                id: "user_existing",
                email: "stranger@example.com",
                user_metadata: {}
              }
            },
            error: null
          })
        },
        from
      }
    });

    const response = await getAgents(
      new Request("http://localhost/api/agents")
    );

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({
      error: expect.stringMatching(/private beta/i)
    });
    expect(from).not.toHaveBeenCalled();
    expect(mocks.loadRuntimeStoreSnapshot).not.toHaveBeenCalled();
  });
});

describe("/api/agents viewer wall", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("SERAI_ACCESS_MODE", "open");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("answers 403 for a signed-in user with no seat in their resolved workspace instead of throwing", async () => {
    // The user owns a workspace row the runtime store holds no seat for, so the refusal comes from
    // the viewer wall (a WebAuthError). The DAO returns every other auth refusal as a typed error.
    const chain: Record<string, unknown> = {};
    for (const name of ["select", "eq", "order", "limit"]) chain[name] = () => chain;
    chain.maybeSingle = async () => ({ data: { id: "ws_unseated" }, error: null });
    mocks.getRequestDbClient.mockResolvedValue({
      kind: "supabase",
      url: "https://example.supabase.co",
      client: {
        auth: {
          getUser: vi.fn().mockResolvedValue({
            data: { user: { id: "user_stranger", email: "stranger@example.com", user_metadata: {} } },
            error: null
          })
        },
        from: () => chain
      }
    });
    mocks.loadRuntimeStoreSnapshot.mockResolvedValue({ snapshot: () => createDemoDataset() });

    const response = await getAgents(new Request("http://localhost/api/agents"));

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({ error: "You do not have access to this workspace." });
  });
});
