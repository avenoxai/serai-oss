import { createHubToken } from "@serai/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const SCOPE = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex"
};

function parseToolResponse<T>(response: { content: Array<{ text: string }> }): T {
  return JSON.parse(response.content[0]!.text) as T;
}

describe("approval list workspace tuning", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-03T00:00:00.000Z"));
    vi.resetModules();
    vi.stubEnv("SERAI_RUNTIME_MODE", "demo");
    vi.stubEnv("SERAI_STORE_PATH", "");
    vi.stubEnv("SUPABASE_URL", "");
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "");
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "");
    vi.stubEnv("SUPABASE_JWT_SECRET", "");
    vi.stubEnv("SERAI_HUB_TOKEN_SECRET", "");
    vi.stubEnv("SERAI_HUB_TOKEN", "");
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("uses the caller workspace override when limit is omitted and lets an explicit limit win", async () => {
    const context = await import("../src/server-context.js");
    const { registerApprovalsTools } = await import("../src/tools/approvals.js");
    registerApprovalsTools();
    const request = context.toolLoader.getEntry("hub_request_approval")?.handler;
    const list = context.toolLoader.getEntry("hub_list_pending_approvals")?.handler;
    expect(request).toBeDefined();
    expect(list).toBeDefined();
    if (!request || !list) throw new Error("approval tools are not registered");

    const store = context.getRuntimeStore();
    const proposed = await store.proposeWorkspaceTuningOverride({
      ...SCOPE,
      values: { "approvals.listDefaultLimit": 10 },
      reason: "test scoped pending approval list limit"
    });
    store.decideApproval({
      ...SCOPE,
      approvalId: proposed.approval.id,
      decision: "approved",
      decidedBy: "user_avenox",
      ownerOverride: true
    });
    await store.activateWorkspaceTuningOverride({
      ...SCOPE,
      revisionId: proposed.override.id,
      approvalId: proposed.approval.id
    });

    for (let index = 0; index < 12; index += 1) {
      vi.setSystemTime(new Date(Date.UTC(2026, 9, 3, 0, index)));
      await request({
        ...SCOPE,
        sessionId: "sess_tuned_list",
        toolName: "github.push_branch",
        reason: `approval-${index + 1}`,
        riskLevel: "write"
      });
    }

    const tuned = parseToolResponse<{ approvals: Array<{ reason: string }> }>(await list({
      ...SCOPE,
      sessionId: "sess_tuned_list"
    }));
    expect(tuned.approvals.map((approval) => approval.reason)).toEqual(
      Array.from({ length: 10 }, (_, index) => `approval-${index + 1}`)
    );

    const explicit = parseToolResponse<{ approvals: Array<{ reason: string }> }>(await list({
      ...SCOPE,
      sessionId: "sess_tuned_list",
      limit: 11
    }));
    expect(explicit.approvals.map((approval) => approval.reason)).toEqual(
      Array.from({ length: 11 }, (_, index) => `approval-${index + 1}`)
    );
  });

  it("derives tuning scope from the token and keeps an untuned workspace at the registry default", async () => {
    const context = await import("../src/server-context.js");
    const { registerApprovalsTools } = await import("../src/tools/approvals.js");
    registerApprovalsTools();
    const list = context.toolLoader.getEntry("hub_list_pending_approvals")?.handler;
    if (!list) throw new Error("approval list tool is not registered");
    const store = context.getRuntimeStore();
    const proposed = await store.proposeWorkspaceTuningOverride({
      ...SCOPE,
      values: { "approvals.listDefaultLimit": 10 },
      reason: "test workspace isolation"
    });
    store.decideApproval({
      ...SCOPE,
      approvalId: proposed.approval.id,
      decision: "approved",
      decidedBy: "user_avenox",
      ownerOverride: true
    });
    await store.activateWorkspaceTuningOverride({
      ...SCOPE,
      revisionId: proposed.override.id,
      approvalId: proposed.approval.id
    });
    for (const workspaceId of [SCOPE.workspaceId, "ws_untuned"]) {
      for (let index = 0; index < 55; index += 1) {
        vi.setSystemTime(new Date(Date.UTC(2026, 9, 3, 0, index)));
        store.requestApproval({
          workspaceId,
          actorId: SCOPE.actorId,
          sessionId: "sess_workspace_isolation",
          toolName: "github.push_branch",
          reason: `${workspaceId}-${index}`,
          riskLevel: "write"
        });
      }
    }
    const secret = "FAKE_TEST_APPROVAL_LIST_SECRET";
    vi.stubEnv("SERAI_HUB_TOKEN_SECRET", secret);
    for (const [workspaceId, expectedCount] of [[SCOPE.workspaceId, 10], ["ws_untuned", 50]] as const) {
      const { token } = createHubToken({ secret, userId: "user_avenox", workspaceId, actorId: SCOPE.actorId });
      const result = parseToolResponse<{ approvals: Array<{ reason: string }> }>(await list({
        hubToken: token,
        sessionId: "sess_workspace_isolation"
      }));
      expect(result.approvals.map((approval) => approval.reason)).toEqual(
        Array.from({ length: expectedCount }, (_, index) => `${workspaceId}-${index}`)
      );
    }
  });
});
