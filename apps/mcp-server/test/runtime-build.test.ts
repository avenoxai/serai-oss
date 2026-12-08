import { afterEach, describe, expect, it, vi } from "vitest";
import type { McpLaunchBuildContract } from "@serai/core";

const BUILD: McpLaunchBuildContract = {
  schemaVersion: 1,
  launchMode: "package",
  commit: "abcdef1234567890",
  builtAt: "2026-08-31T12:00:00.000Z",
  bundleSha256: "f".repeat(64),
  distNewestAt: "2026-08-31T11:59:00.000Z",
  srcNewestAt: "2026-08-31T11:58:00.000Z",
  distStale: false,
  launchedAt: "2026-08-31T12:01:00.000Z"
};

function stubRuntime(buildJson?: string): void {
  vi.resetModules();
  vi.stubEnv("SERAI_MCP_NO_AUTOSTART", "1");
  vi.stubEnv("SERAI_MCP_SURFACE", "mcp");
  vi.stubEnv("SERAI_RUNTIME_MODE", "demo");
  vi.stubEnv("SERAI_STORE_PATH", "");
  vi.stubEnv("SUPABASE_URL", "");
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "");
  vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "");
  vi.stubEnv("SUPABASE_JWT_SECRET", "");
  vi.stubEnv("SERAI_HUB_TOKEN", "");
  vi.stubEnv("SERAI_HUB_TOKEN_SECRET", "");
  if (buildJson === undefined) vi.stubEnv("SERAI_MCP_BUILD_JSON", "");
  else vi.stubEnv("SERAI_MCP_BUILD_JSON", buildJson);
}

function textPayload<T>(response: { content: Array<{ type: string; text?: string }> }): T {
  const text = response.content.find((item) => item.type === "text")?.text;
  return JSON.parse(String(text)) as T;
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.resetModules();
});

describe("MCP runtime build identity", () => {
  it("parses the launch contract once and uses commit-short plus launchMode as the server version", async () => {
    stubRuntime(JSON.stringify(BUILD));
    const context = await import("../src/server-context.js");

    expect(context.MCP_RUNTIME_BUILD).toEqual(BUILD);
    expect(context.MCP_SERVER_VERSION).toBe("abcdef123456+package");
  });

  it.each([
    ["absent", undefined, "dev+source-tsx"],
    ["null commit", JSON.stringify({ ...BUILD, launchMode: "source-tsx", commit: null }), "dev+source-tsx"]
  ] as const)("degrades an %s build identity without crashing", async (_case, value, expectedVersion) => {
    stubRuntime(value);
    const context = await import("../src/server-context.js");

    expect(context.MCP_SERVER_VERSION).toBe(expectedVersion);
    if (value === undefined) expect(context.MCP_RUNTIME_BUILD).toBeNull();
  });

  it.each([
    ["malformed JSON", "{not-json"],
    ["wrong schemaVersion", JSON.stringify({ ...BUILD, schemaVersion: 2 })]
  ])("reports %s exactly once and exposes no fabricated build", async (_case, value) => {
    stubRuntime(value);
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const context = await import("../src/server-context.js");

    expect(context.MCP_RUNTIME_BUILD).toBeNull();
    expect(context.MCP_SERVER_VERSION).toBe("dev+source-tsx");
    expect(stderr).toHaveBeenCalledOnce();
    expect(String(stderr.mock.calls[0]?.[0])).toMatch(/serai_mcp_build_contract_invalid/);
    expect(String(stderr.mock.calls[0]?.[0])).not.toContain(value);
  });

  it("reports runtime.build in session-start and both context-frame response shapes", async () => {
    stubRuntime(JSON.stringify(BUILD));
    await import("../src/index.js");
    const context = await import("../src/server-context.js");
    const scope = {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "mcp"
    };

    const started = textPayload<{ runtime: { build: McpLaunchBuildContract | null } }>(
      await context.dispatchActiveToolCall("hub_session_start", scope)
    );
    const full = textPayload<{
      frame: unknown;
      runtime: { build: McpLaunchBuildContract | null };
    }>(await context.dispatchActiveToolCall("hub_get_context_frame", scope));
    const compact = textPayload<{
      frame: unknown;
      runtime: { build: McpLaunchBuildContract | null };
    }>(await context.dispatchActiveToolCall("hub_get_context_frame", { ...scope, compact: true }));

    expect(started.runtime.build).toEqual(BUILD);
    expect(full.runtime.build).toEqual(BUILD);
    expect(compact.runtime.build).toEqual(BUILD);
    expect(full.frame).toEqual(expect.any(Object));
    expect(compact.frame).toEqual(expect.objectContaining({
      version: "context-frame.compact.v1",
      text: expect.any(String)
    }));
  }, 30_000);
});
