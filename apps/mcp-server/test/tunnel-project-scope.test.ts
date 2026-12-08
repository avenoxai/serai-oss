import { describe, expect, it } from "vitest";
import {
  createDemoDataset,
  createHubToken,
  InMemoryHubStore,
  type ContextBundle,
  type ContextBundleInput
} from "@serai/core";
import { createTunnelMcpHandler } from "../src/http.js";
import type { TunnelOAuthConfig } from "../src/oauth.js";

// F-MCP-HTTP-PROJECT-TOKEN-BYPASS regression. The tunnel OAuth shim minted a JWT
// principal from claims.sub/workspace_id/actor_id but DROPPED claims.project_id,
// and the HTTP scope binding read projectId straight from request args with no
// check. So a JWT bound to project A could operate against project B in the same
// workspace over the tunnel — even though the stdio path (auth.ts) already
// rejected the identical mismatch. These pin the tunnel to the same contract:
// a project-bound token may not select a different project, an omitted request
// project derives from the claim, and a JWT with no project claim stays open.

const JWT_SECRET = "test-hub-token-secret-not-a-real-credential";
const CONFIG: TunnelOAuthConfig = { jwtSecret: JWT_SECRET, required: true };

function bearerFor(projectId?: string): string {
  return `Bearer ${createHubToken({
    secret: JWT_SECRET,
    userId: "user_avenox",
    workspaceId: "ws_demo",
    projectId,
    actorId: "agent_codex"
  }).token}`;
}

// Captures the ContextBundleInput the store receives so we can assert the
// effective project scope after binding. No getContextAsync override, so dispatch
// falls back to this synchronous getContext (mirrors tunnel-input-bounds.test).
class RecordingContextStore extends InMemoryHubStore {
  lastContextInput?: ContextBundleInput;

  getContext(input: ContextBundleInput): ContextBundle {
    this.lastContextInput = input;
    return super.getContext(input);
  }
}

describe("createTunnelMcpHandler — project-bound JWT scope (F-MCP-HTTP-PROJECT-TOKEN-BYPASS)", () => {
  it("rejects a request whose projectId differs from the token's project_id claim", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const handler = createTunnelMcpHandler({ store, config: CONFIG });
    const response = await handler({
      headers: { authorization: bearerFor("proj_serai") },
      body: {
        tool: "hub_war_room_snapshot",
        input: { workspaceId: "ws_demo", projectId: "proj_avenoxos", maxEvents: 10 }
      }
    });

    expect(response.status).toBe(400);
    expect(String((response.body as { error: string }).error)).toMatch(/project mismatch/i);
  });

  it("accepts a request whose projectId matches the token's project_id claim", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const handler = createTunnelMcpHandler({ store, config: CONFIG });
    const response = await handler({
      headers: { authorization: bearerFor("proj_serai") },
      body: {
        tool: "hub_war_room_snapshot",
        input: { workspaceId: "ws_demo", projectId: "proj_serai", maxEvents: 10 }
      }
    });

    expect(response.status).toBe(200);
  });

  it("derives project scope from the claim when the request omits projectId", async () => {
    const store = new RecordingContextStore(createDemoDataset());
    const handler = createTunnelMcpHandler({ store, config: CONFIG });
    const response = await handler({
      headers: { authorization: bearerFor("proj_serai") },
      body: {
        tool: "hub_get_context_frame",
        input: { workspaceId: "ws_demo", actorId: "agent_codex" }
      }
    });

    expect(response.status).toBe(200);
    expect(store.lastContextInput?.projectId).toBe("proj_serai");
  });

  it("leaves a JWT with no project_id claim project-open (back-compat)", async () => {
    const store = new RecordingContextStore(createDemoDataset());
    const handler = createTunnelMcpHandler({ store, config: CONFIG });
    const response = await handler({
      headers: { authorization: bearerFor(undefined) },
      body: {
        tool: "hub_get_context_frame",
        input: { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" }
      }
    });

    expect(response.status).toBe(200);
    expect(store.lastContextInput?.projectId).toBe("proj_serai");
  });
});
