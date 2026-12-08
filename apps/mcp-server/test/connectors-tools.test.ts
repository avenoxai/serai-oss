import { afterEach, describe, expect, it, vi } from "vitest";

function parseToolResponse<T>(response: { content: Array<{ text: string }> }): T {
  return JSON.parse(response.content[0]!.text) as T;
}

describe("connector MCP tools governance", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it("does not call the Composio provider before a blocked enable-connector decision", async () => {
    vi.resetModules();
    vi.stubEnv("SERAI_ALLOW_UNAUTHENTICATED_HUB", "1");
    vi.stubEnv("SERAI_HUB_TOKEN", "");
    vi.stubEnv("SERAI_HUB_TOKEN_SECRET", "");
    vi.stubEnv("SERAI_COMPOSIO_API_KEY", "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx");
    vi.stubEnv("SERAI_RUNTIME_MODE", "demo");
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ items: [] }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const [{ registerConnectorsTools }, { toolLoader }] = await Promise.all([
      import("../src/tools/connectors.js"),
      import("../src/server-context.js")
    ]);
    registerConnectorsTools();
    const handler = toolLoader.getEntry("hub_enable_connector")?.handler;
    expect(handler).toBeDefined();

    const response = await handler!({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_readonly",
      provider: "composio",
      appSlug: "github",
      toolSlugs: ["GITHUB_CREATE_ISSUE"],
      authConfigId: "ac_github_test"
    });
    const parsed = parseToolResponse<{ decision: string; reason: string }>(response);

    expect(parsed.decision).toBe("block");
    expect(parsed.reason).toBe("Enabling connectors requires an admin-capable agent identity.");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not call the Composio provider before governed approval", async () => {
    vi.resetModules();
    vi.stubEnv("SERAI_ALLOW_UNAUTHENTICATED_HUB", "1");
    vi.stubEnv("SERAI_HUB_TOKEN", "");
    vi.stubEnv("SERAI_HUB_TOKEN_SECRET", "");
    vi.stubEnv("SERAI_COMPOSIO_API_KEY", "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx");
    vi.stubEnv("SERAI_RUNTIME_MODE", "demo");
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ items: [] }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const [{ registerConnectorsTools }, context] = await Promise.all([
      import("../src/tools/connectors.js"),
      import("../src/server-context.js")
    ]);
    registerConnectorsTools();
    const handler = context.toolLoader.getEntry("hub_enable_connector")?.handler;
    expect(handler).toBeDefined();

    const response = await handler!({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      provider: "composio",
      appSlug: "github",
      toolSlugs: ["GITHUB_CREATE_ISSUE"]
    });
    const parsed = parseToolResponse<{
      decision: string;
      approval?: { id: string; toolName: string; riskLevel: string };
    }>(response);

    expect(parsed.decision).toBe("needs_approval");
    expect(parsed.approval?.toolName).toBe("hub.enable_connector");
    expect(parsed.approval?.riskLevel).toBe("external");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("calls the Composio provider only after approval and a governed attempt receipt", async () => {
    vi.resetModules();
    vi.stubEnv("SERAI_ALLOW_UNAUTHENTICATED_HUB", "1");
    vi.stubEnv("SERAI_HUB_TOKEN", "");
    vi.stubEnv("SERAI_HUB_TOKEN_SECRET", "");
    vi.stubEnv("SERAI_COMPOSIO_API_KEY", "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx");
    vi.stubEnv("SERAI_RUNTIME_MODE", "demo");
    let receiptsAtFetch = 0;
    let runtimeStoreRef: {
      snapshot: () => { receipts: Array<{ toolName: string; metadata?: Record<string, unknown> }> };
    };
    const fetchMock = vi.fn(async () => {
      receiptsAtFetch = runtimeStoreRef.snapshot().receipts.filter((receipt) =>
        receipt.toolName === "hub_invoke_tool" &&
        receipt.metadata?.attemptStage === "before_execution" &&
        receipt.metadata?.targetToolName === "hub.enable_connector"
      ).length;
      return new Response(JSON.stringify({ items: [] }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const [{ registerConnectorsTools }, context] = await Promise.all([
      import("../src/tools/connectors.js"),
      import("../src/server-context.js")
    ]);
    runtimeStoreRef = context.getRuntimeStore();
    registerConnectorsTools();
    const handler = context.toolLoader.getEntry("hub_enable_connector")?.handler;
    expect(handler).toBeDefined();

    const firstResponse = await handler!({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      provider: "composio",
      appSlug: "github",
      toolSlugs: ["GITHUB_CREATE_ISSUE"]
    });
    const first = parseToolResponse<{ decision: string; approval?: { id: string } }>(firstResponse);
    expect(first.decision).toBe("needs_approval");
    expect(first.approval?.id).toBeDefined();
    expect(fetchMock).not.toHaveBeenCalled();

    context.getRuntimeStore().decideApproval({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      approvalId: first.approval!.id,
      decision: "approved",
      decidedBy: "user_avenox",
      reason: "approve connector enablement",
      ownerOverride: true
    });

    const approvedResponse = await handler!({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      provider: "composio",
      appSlug: "github",
      toolSlugs: ["GITHUB_CREATE_ISSUE"],
      approvalId: first.approval!.id
    });
    const approved = parseToolResponse<{
      decision: string;
      resource?: { importedTools?: unknown[] };
    }>(approvedResponse);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(receiptsAtFetch).toBe(1);
    expect(approved.decision).toBe("executed");
    expect(approved.resource?.importedTools).toHaveLength(1);
  });

  it.each([
    { caller: [], extras: [] },
    { caller: ["**/drafts/**"], extras: ["**/drafts/**"] },
    { caller: ["**/.env*", "**/drafts/**", "**/drafts/**"], extras: ["**/drafts/**"] }
  ])("registers context sources with secret defaults plus unique excludes: $caller", async ({ caller, extras }) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-02T00:00:00.000Z"));
    vi.resetModules();
    vi.stubEnv("SERAI_ALLOW_UNAUTHENTICATED_HUB", "1");
    vi.stubEnv("SERAI_HUB_TOKEN", "");
    vi.stubEnv("SERAI_HUB_TOKEN_SECRET", "");
    vi.stubEnv("SERAI_RUNTIME_MODE", "");
    const fetchMock = vi.fn(async () => { throw new Error("context source registration must stay offline"); });
    vi.stubGlobal("fetch", fetchMock);
    const [{ registerConnectorsTools }, context] = await Promise.all([
      import("../src/tools/connectors.js"), import("../src/server-context.js")
    ]);
    const { createDemoDataset } = await import("@serai/core");
    // Populate this test's empty runtime, rather than demo mode's shared fixture singleton.
    Object.assign(context.getRuntimeStore().snapshot(), createDemoDataset());
    registerConnectorsTools();
    const handler = context.toolLoader.getEntry("hub_register_context_source")?.handler;
    expect(handler).toBeDefined();
    const input = {
      workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex",
      type: "markdown-folder", name: "Filtered MCP Docs", rootUri: "file:///fixture/docs", excludeGlobs: caller
    };
    let result = parseToolResponse<{ decision: string; reason?: string; approval?: { id: string } }>(await handler!(input));
    if (result.decision === "needs_approval") {
      context.getRuntimeStore().decideApproval({
        workspaceId: input.workspaceId, projectId: input.projectId, actorId: input.actorId,
        approvalId: result.approval!.id, decision: "approved", decidedBy: "user_avenox",
        reason: "test context source registration", ownerOverride: true
      });
      result = parseToolResponse(await handler!({ ...input, approvalId: result.approval!.id }));
    }
    expect(result.decision, result.reason).toBe("executed");
    const source = context.getRuntimeStore().snapshot().contextSources.find((item) => item.name === input.name)!;
    expect(source.includeGlobs).toEqual(["**/*.md"]);
    expect(source.excludeGlobs).toEqual(["**/.mcp.json", "**/.env*", "**/node_modules/**", ...extras]);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
