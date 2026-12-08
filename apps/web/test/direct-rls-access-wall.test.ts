import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getDbClient: vi.fn(),
  getRequestDbClient: vi.fn(),
  loadRuntimeStore: vi.fn(),
  loadRuntimeStoreSnapshot: vi.fn()
}));

vi.mock("../lib/db", async (importOriginal) => ({
  ...await importOriginal<typeof import("../lib/db")>(),
  getDbClient: mocks.getDbClient
}));

vi.mock("../lib/request-context", async (importOriginal) => ({
  ...await importOriginal<typeof import("../lib/request-context")>(),
  getRequestDbClient: mocks.getRequestDbClient
}));

vi.mock("../lib/runtime-store", async (importOriginal) => ({
  ...await importOriginal<typeof import("../lib/runtime-store")>(),
  loadRuntimeStore: mocks.loadRuntimeStore,
  loadRuntimeStoreSnapshot: mocks.loadRuntimeStoreSnapshot
}));

import { getMembersDashboard } from "../lib/dao/dashboard";
import { POST as inviteMember } from "../app/api/members/route";
import {
  decideSkillImprovement,
  listSkillDashboard,
  recordSkillCandidateAction,
  recordSkillCurationRun,
  recordSkillForgeReview,
  recordSkillRecommendationDismissal
} from "../lib/dao/skills";

function closedSessionClient() {
  const from = vi.fn(() => {
    throw new Error("closed-mode request reached a tenant query");
  });
  const rpc = vi.fn(() => {
    throw new Error("closed-mode request reached an RPC");
  });
  const client = {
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
    from,
    rpc
  };
  return { client, from, rpc };
}

describe("direct-RLS web DAOs inherit the private-beta session wall", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("SERAI_ACCESS_MODE", "closed");
    vi.stubEnv("SERAI_ACCESS_ALLOWLIST", "operator@serai.run");
    mocks.loadRuntimeStore.mockRejectedValue(new Error("closed-mode request hydrated the runtime store"));
    mocks.loadRuntimeStoreSnapshot.mockRejectedValue(new Error("closed-mode request hydrated the runtime snapshot"));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each([
    ["skill dashboard", () => listSkillDashboard()],
    ["skill candidate action", () => recordSkillCandidateAction({ skillId: "skill_1", action: "approve" })],
    ["skill review", () => recordSkillForgeReview({})],
    [
      "skill recommendation dismissal",
      () => recordSkillRecommendationDismissal({ recommendationId: "recommendation_1", reason: "not useful" })
    ],
    ["skill curation", () => recordSkillCurationRun({})],
    [
      "skill improvement decision",
      () => decideSkillImprovement({ improvementId: "improvement_1", resolution: "resolved" })
    ],
    ["member dashboard", () => getMembersDashboard()]
  ])("denies the %s before any tenant backend work", async (_label, invoke) => {
    const { client, from, rpc } = closedSessionClient();
    mocks.getRequestDbClient.mockResolvedValue({
      kind: "supabase",
      url: "https://example.supabase.co",
      client
    });

    const result = await invoke();

    expect(result).toMatchObject({
      kind: "error",
      status: 403,
      message: expect.stringMatching(/private beta/i)
    });
    expect(from).not.toHaveBeenCalled();
    expect(rpc).not.toHaveBeenCalled();
    expect(mocks.loadRuntimeStore).not.toHaveBeenCalled();
    expect(mocks.loadRuntimeStoreSnapshot).not.toHaveBeenCalled();
  });

  it("denies member mutations before scope queries, seat-template reads, or RPCs", async () => {
    const { client, from, rpc } = closedSessionClient();
    mocks.getDbClient.mockResolvedValue({
      kind: "supabase",
      url: "https://example.supabase.co",
      client
    });

    const response = await inviteMember(new Request("http://localhost/api/members", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        workspaceId: "00000000-0000-4000-8000-000000000001",
        projectId: "00000000-0000-4000-8000-000000000002",
        inviteEmail: "new-editor@example.invalid",
        role: "editor"
      })
    }));

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({
      error: expect.stringMatching(/private beta/i)
    });
    expect(from).not.toHaveBeenCalled();
    expect(rpc).not.toHaveBeenCalled();
    expect(mocks.loadRuntimeStore).not.toHaveBeenCalled();
    expect(mocks.loadRuntimeStoreSnapshot).not.toHaveBeenCalled();
  });
});
