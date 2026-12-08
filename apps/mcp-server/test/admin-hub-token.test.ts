import { afterEach, describe, expect, it, vi } from "vitest";

// MCP hub_create_hub_token uses the shared core owner resolver: explicit userId wins, then
// actor.ownerId when the actor is visible. It must not guess from workspace.ownerId when an
// actor is absent, because admin-claimed actors are not necessarily owned by the workspace owner.

function parseToolResponse<T>(response: { content: Array<{ text: string }> }): T {
  return JSON.parse(response.content[0]!.text) as T;
}

describe("hub_create_hub_token owner resolution (S1/BUG-B3)", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("requires an explicit userId when the actor is absent from the snapshot", async () => {
    vi.resetModules();
    // Auth NOT required (so assertCanIssueHubToken short-circuits) but the token secret IS
    // present, so getHubTokenSecret() resolves and the handler can actually mint.
    vi.stubEnv("SERAI_ALLOW_UNAUTHENTICATED_HUB", "1");
    vi.stubEnv("SERAI_HUB_TOKEN", "");
    // Obvious fake secret — never a real value (test discipline #8).
    vi.stubEnv("SERAI_HUB_TOKEN_SECRET", "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx");
    vi.stubEnv("SERAI_RUNTIME_MODE", "demo");

    const [{ registerAdminTools }, { toolLoader, getRuntimeStore }] = await Promise.all([
      import("../src/tools/admin.js"),
      import("../src/server-context.js")
    ]);
    const runtimeStore = getRuntimeStore();
    registerAdminTools();
    const handler = toolLoader.getEntry("hub_create_hub_token")?.handler;
    expect(handler).toBeDefined();

    // Precondition: the workspace HAS an owner, and the target actor is genuinely ABSENT
    // from the snapshot. The handler may not infer a subject from the workspace owner.
    const snapshot = runtimeStore.snapshot();
    const absentActorId = "agent_absent_scope_filtered";
    const workspaceOwner = snapshot.workspaces.find((ws) => ws.id === "ws_demo")?.ownerId;
    expect(workspaceOwner, "demo workspace must carry an owner for this scenario").toBeDefined();
    expect(
      snapshot.actors.some((actor) => actor.workspaceId === "ws_demo" && actor.id === absentActorId),
      "the target actor must be absent from the snapshot to mimic the live scope filter"
    ).toBe(false);

    await expect(handler!({
      workspaceId: "ws_demo",
      actorId: absentActorId,
      expiresInSeconds: 900
    })).rejects.toThrow(/requires userId/);

    const response = await handler!({
      workspaceId: "ws_demo",
      actorId: absentActorId,
      userId: workspaceOwner,
      expiresInSeconds: 900
    });
    const parsed = parseToolResponse<{ claims: { sub: string; workspace_id: string; actor_id?: string } }>(response);

    expect(parsed.claims.sub).toBe(workspaceOwner);
    expect(parsed.claims.workspace_id).toBe("ws_demo");
  });
});
