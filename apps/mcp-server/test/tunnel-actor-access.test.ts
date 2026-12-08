import {
  createDemoDataset,
  createHubToken,
  InMemoryHubStore
} from "@serai/core";
import type {
  HubDataset,
  HubStoreHydrationFacetName
} from "@serai/core";
import { describe, expect, it } from "vitest";
import { GENERIC_MCP_TOOL_ERROR } from "../src/errors.js";
import { createTunnelMcpHandler } from "../src/http.js";
import type { TunnelOAuthConfig } from "../src/oauth.js";

const JWT_SECRET = "test-tunnel-actor-access-secret-not-real";
const CONFIG: TunnelOAuthConfig = { jwtSecret: JWT_SECRET, required: true };
const WORKSPACE_ID = "ws_demo";
const ACTOR_ID = "agent_readonly";
const ENROLLMENT_ID = "enroll_readonly_tunnel_sec02";

class TunnelActorAccessStore extends InMemoryHubStore {
  readonly calls: string[] = [];

  constructor(private readonly disableMemberOnRefresh: boolean) {
    const dataset = createDemoDataset();
    const actor = dataset.actors.find((item) => item.id === ACTOR_ID)!;
    actor.capabilities = [...actor.capabilities, "workspace-global"];
    const template = dataset.agentEnrollments[0]!;
    dataset.agentEnrollments.push({
      ...template,
      id: ENROLLMENT_ID,
      agentId: ACTOR_ID,
      tokenHash: "sec02_tunnel_readonly_durable_hash",
      tokenPreview: "…sec02",
      claimedBy: "user_reader",
      claimedWorkspaceId: WORKSPACE_ID,
      metadata: { surface: "cli" }
    });
    super(dataset);
  }

  override snapshot(): HubDataset {
    this.calls.push("snapshot");
    return super.snapshot();
  }

  async refresh(
    _input?: { workspaceId?: string; projectId?: string },
    options?: { sections?: HubStoreHydrationFacetName[] }
  ): Promise<void> {
    this.calls.push(`refresh:${options?.sections?.join(",") ?? "all"}`);
    if (!this.disableMemberOnRefresh) return;
    const member = this.dataset.members.find((item) => item.id === "member_observer");
    if (!member) throw new Error("demo dataset is missing member_observer");
    this.updateWorkspaceMember({ ...member, status: "disabled" });
  }

  async flush(): Promise<void> {
    this.calls.push("flush");
  }

  receiptCount(): number {
    return this.dataset.receipts.length;
  }
}

function bearer(): string {
  const token = createHubToken({
    secret: JWT_SECRET,
    userId: "user_reader",
    workspaceId: WORKSPACE_ID,
    actorId: ACTOR_ID,
    enrollmentId: ENROLLMENT_ID,
    scopeMode: "workspace-global",
    expiresInSeconds: 900
  }).token;
  return `Bearer ${token}`;
}

async function listGlobalRecipes(store: TunnelActorAccessStore) {
  const handler = createTunnelMcpHandler({ store, config: CONFIG });
  return await handler({
    headers: { authorization: bearer() },
    body: { tool: "hub_list_recipes", input: {} }
  });
}

describe("HTTP tunnel actor access gate", () => {
  it("rejects a roleless actor-bound JWT after refresh and before direct recipe dispatch", async () => {
    const store = new TunnelActorAccessStore(true);
    const receiptCount = store.receiptCount();

    const response = await listGlobalRecipes(store);

    expect(response.status).toBe(400);
    // The generic body carries the correlation ref the stdio boundary also returns; the
    // access verdict itself (and the fact that no receipt is written) is unchanged.
    const envelope = {
      ok: false,
      code: "ACTOR_ROLE_INACTIVE",
      category: "identity",
      message: GENERIC_MCP_TOOL_ERROR,
      retryable: false,
      restartRequired: false,
      recovery: "Ask a workspace owner to restore this agent's seat.",
      doNotRetrySameRoute: true
    };
    expect(response.body).toEqual({
      error: GENERIC_MCP_TOOL_ERROR,
      diagnosticRef: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/),
      ...envelope,
      // The additive canonical slot mirrors the root envelope, including its correlation ref.
      failure: { ...envelope, diagnosticRef: (response.body as { diagnosticRef: string }).diagnosticRef }
    });
    expect(store.calls).toEqual(["refresh:all", "snapshot", "flush"]);
    expect(store.receiptCount()).toBe(receiptCount);
  });

  it("allows an active-role actor-bound JWT to reach direct global recipe dispatch", async () => {
    const store = new TunnelActorAccessStore(false);

    const response = await listGlobalRecipes(store);

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      ok: true,
      result: { recipes: expect.any(Array) }
    });
    expect(store.calls).toEqual(["refresh:all", "snapshot", "snapshot", "flush"]);
  });
});
