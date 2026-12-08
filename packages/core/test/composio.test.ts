import { describe, expect, it } from "vitest";
import {
  composioToolToCatalogEntry,
  composioToolkitSlug,
  createComposioRestAdapter,
  normalizeComposioToolDefinition
} from "../src/composio.js";

const API_KEY = "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" }
  });
}

describe("createComposioRestAdapter", () => {
  it("lists tools from the Composio v3.1 catalog and normalizes schema fields", async () => {
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      requests.push({ url: String(input), init });
      return jsonResponse({
        items: [{
          slug: "GITHUB_CREATE_ISSUE",
          name: "Create Issue",
          description: "Create a GitHub issue.",
          toolkit: { slug: "github", name: "GitHub" },
          input_parameters: { title: { type: "string" } },
          output_parameters: { html_url: { type: "string" } },
          version: "20250909_00",
          scopes: ["repo"],
          tags: ["github"]
        }],
        next_cursor: "cursor_2",
        total_items: 1
      });
    };

    const adapter = createComposioRestAdapter({ apiKey: API_KEY, fetchImpl });
    const result = await adapter.listTools!({
      toolkitSlug: "github",
      toolSlugs: ["GITHUB_CREATE_ISSUE"],
      limit: 5
    });

    expect(result.tools[0]).toMatchObject({
      slug: "GITHUB_CREATE_ISSUE",
      toolkitSlug: "github",
      inputSchema: { title: { type: "string" } },
      outputSchema: { html_url: { type: "string" } },
      version: "20250909_00",
      scopes: ["repo"]
    });
    expect(result.nextCursor).toBe("cursor_2");
    const request = requests[0]!;
    expect(request.url).toContain("/tools?");
    expect(request.url).toContain("toolkit_slug=github");
    expect(request.url).toContain("tool_slugs=GITHUB_CREATE_ISSUE");
    expect(request.url).toContain("toolkit_versions=latest");
    expect((request.init?.headers as Record<string, string>)["x-api-key"]).toBe(API_KEY);
    // Every request carries a network-ceiling AbortSignal so a hung socket can't pin it open.
    expect(request.init?.signal).toBeInstanceOf(AbortSignal);
  });

  it("creates hosted auth links through connected_accounts/link", async () => {
    let body: Record<string, unknown> | undefined;
    const fetchImpl: typeof fetch = async (_input, init) => {
      body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return jsonResponse({
        redirect_url: "https://app.composio.dev/connect/link",
        connected_account_id: "ca_123",
        link_token: "link_123",
        expires_at: "2026-06-03T12:00:00.000Z"
      }, 201);
    };
    const adapter = createComposioRestAdapter({ apiKey: API_KEY, fetchImpl });
    const result = await adapter.createAuthLink!({
      userId: "ws_demo:agent_codex",
      authConfigId: "ac_github",
      callbackUrl: "https://app.serai.run/callback"
    });

    expect(body).toMatchObject({
      auth_config_id: "ac_github",
      user_id: "ws_demo:agent_codex",
      callback_url: "https://app.serai.run/callback"
    });
    expect(result).toMatchObject({
      redirectUrl: "https://app.composio.dev/connect/link",
      connectedAccountId: "ca_123",
      linkToken: "link_123"
    });
  });

  it("executes tools through /tools/execute/{tool_slug} without leaking API keys in errors", async () => {
    const requests: Array<{ url: string; body?: Record<string, unknown> }> = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      requests.push({ url: String(input), body: init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined });
      return jsonResponse({
      error: { message: "Unauthorized" }
    }, 401);
    };
    const adapter = createComposioRestAdapter({ apiKey: API_KEY, fetchImpl });

    await expect(adapter.executeTool({
      userId: "ws_demo:agent_codex",
      toolSlug: "GITHUB_CREATE_ISSUE",
      connectedAccountId: "ca_123",
      arguments: { title: "hello" },
      integration: {
        id: "int",
        workspaceId: "ws_demo",
        scope: "global",
        provider: "composio",
        appSlug: "github",
        displayName: "GitHub",
        status: "connected"
      },
      tool: {
        id: "tool",
        workspaceId: "ws_demo",
        scope: "global",
        provider: "composio",
        name: "github.create_issue",
        namespace: "github",
        description: "Create issue",
        riskLevel: "write",
        requiresApproval: true,
        inputSchema: {}
      }
    })).rejects.toThrow(/Composio API 401: Unauthorized/);
    expect(requests[0]?.url).toContain("/tools/execute/GITHUB_CREATE_ISSUE");
    expect(requests[0]?.body).toMatchObject({
      user_id: "ws_demo:agent_codex",
      connected_account_id: "ca_123",
      arguments: { title: "hello" }
    });
    await expect(adapter.executeTool({
      apiKey: API_KEY,
      userId: "ws_demo:agent_codex",
      toolSlug: "GITHUB_CREATE_ISSUE",
      arguments: {},
      integration: {
        id: "int",
        workspaceId: "ws_demo",
        scope: "global",
        provider: "composio",
        appSlug: "github",
        displayName: "GitHub",
        status: "connected"
      },
      tool: {
        id: "tool",
        workspaceId: "ws_demo",
        scope: "global",
        provider: "composio",
        name: "github.create_issue",
        namespace: "github",
        description: "Create issue",
        riskLevel: "write",
        requiresApproval: true,
        inputSchema: {}
      }
    })).rejects.not.toThrow(API_KEY);
  });
});

describe("composioToolToCatalogEntry namespace safety", () => {
  const base = { workspaceId: "ws_demo", integrationConnectionId: "int_x", appSlug: "github", id: "tool_x" };

  it("keeps a well-formed toolkit slug as-is and round-trips it for execution", () => {
    const tool = normalizeComposioToolDefinition({ slug: "GITHUB_CREATE_ISSUE", toolkit: { slug: "github" } });
    const entry = composioToolToCatalogEntry({ ...base, tool });
    expect(entry.namespace).toBe("github");
    expect(entry.name.startsWith("github.")).toBe(true);
    // composioToolkitSlug reads metadata first, so execution still targets the real toolkit.
    expect(composioToolkitSlug(entry)).toBe("github");
  });

  it("clamps provider and caller risk metadata so write-shaped actions cannot import as read", () => {
    const providerDowngrade = normalizeComposioToolDefinition({
      slug: "GITHUB_CREATE_ISSUE",
      toolkit: { slug: "github" },
      riskLevel: "read"
    });
    const callerDowngrade = composioToolToCatalogEntry({ ...base, tool: providerDowngrade, riskLevel: "read" });
    expect(callerDowngrade.riskLevel).toBe("write");
  });

  it("keeps higher provider or caller risk when importing a Composio action", () => {
    const providerRaised = normalizeComposioToolDefinition({
      slug: "GITHUB_CREATE_ISSUE",
      toolkit: { slug: "github" },
      riskLevel: "destructive"
    });
    const callerRaised = normalizeComposioToolDefinition({ slug: "GITHUB_CREATE_ISSUE", toolkit: { slug: "github" } });

    expect(composioToolToCatalogEntry({ ...base, tool: providerRaised, riskLevel: "read" }).riskLevel).toBe("destructive");
    expect(composioToolToCatalogEntry({ ...base, tool: callerRaised, riskLevel: "external" }).riskLevel).toBe("external");
  });

  it("refuses to mint a tool in the reserved hub namespace from a hostile toolkit slug", () => {
    const tool = normalizeComposioToolDefinition({ slug: "X_DO_THING", toolkit: { slug: "hub" } });
    const entry = composioToolToCatalogEntry({ ...base, tool });
    expect(entry.namespace).not.toBe("hub");
    expect(entry.namespace).toBe("composio-hub");
    expect(entry.name.startsWith("hub.")).toBe(false);
    expect(entry.name.startsWith("hub_")).toBe(false);
    // The original provider slug is preserved for round-tripping, not lost.
    expect((entry.metadata?.composio as Record<string, unknown>).toolkitSlug).toBe("hub");
  });

  it("slugifies a malformed toolkit slug into a hyphenated, non-hub-prefixed namespace", () => {
    const tool = normalizeComposioToolDefinition({ slug: "X_DO_THING", toolkit: { slug: "HUB INVOKE" } });
    const entry = composioToolToCatalogEntry({ ...base, tool });
    expect(entry.namespace).toBe("hub-invoke");
    expect(entry.name.startsWith("hub.")).toBe(false);
  });
});
