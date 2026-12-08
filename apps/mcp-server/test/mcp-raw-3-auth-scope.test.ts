import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createDemoDataset,
  createHubToken,
  DOCUMENT_SEARCH_SNIPPET_MAX_CHARS
} from "@serai/core";

const SECRET = "test-jwt-secret-value-not-real";

function parseToolResponse<T>(response: { content: Array<{ text: string }> }): T {
  return JSON.parse(response.content[0]!.text) as T;
}

function demoScope() {
  const dataset = createDemoDataset();
  const actor = dataset.actors.find((item) => item.id === "agent_codex");
  const project = dataset.projects.find((item) => item.id === "proj_serai");
  if (!actor || !project) throw new Error("demo dataset is missing the codex actor or Serai project");
  return { actor, project, workspaceId: actor.workspaceId, projectId: project.id };
}

function mintToken(workspaceId: string, actorId: string): string {
  return createHubToken({
    secret: SECRET,
    userId: "user_avenox",
    workspaceId,
    actorId,
    expiresInSeconds: 900
  }).token;
}

async function loadHandler(register: () => void, name: string) {
  const context = await import("../src/server-context.js");
  register();
  const handler = context.toolLoader.getEntry(name)?.handler;
  expect(handler, `tool ${name} is not registered`).toBeDefined();
  return { context, handler: handler! };
}

describe("mcp-raw-3 handlers derive scope from hub-token auth", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-03-01T00:00:00Z"));
    vi.stubEnv("SERAI_RUNTIME_MODE", "demo");
    vi.stubEnv("SERAI_STORE_PATH", "");
    vi.stubEnv("SUPABASE_URL", "");
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "");
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "");
    vi.stubEnv("SERAI_HUB_TOKEN_SECRET", SECRET);
    vi.stubEnv("SERAI_HUB_TOKEN", "");
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("hub_list_documents reads the token workspace and actor when public scope fields are omitted", async () => {
    const scope = demoScope();
    const token = mintToken(scope.workspaceId, scope.actor.id);
    const { registerDocumentsTools } = await import("../src/tools/documents.js");
    const { context, handler } = await loadHandler(registerDocumentsTools, "hub_list_documents");

    const created = context.getRuntimeStore().upsertDocument({
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      actorId: scope.actor.id,
      path: "reports/mcp-raw-3.md",
      title: "MCP Raw 3",
      mimeType: "text/markdown",
      content: "# MCP Raw 3\n\nToken scoped document.",
      sessionId: "session_mcp_raw_3"
    });

    const response = await handler({ hubToken: token, projectId: scope.projectId, surface: "codex" });
    const parsed = parseToolResponse<{ documents: Array<{ id: string; workspaceId: string }>; retrievalReceipt: { workspaceId: string; actorId?: string } }>(response);

    expect(parsed.documents).toContainEqual(expect.objectContaining({
      id: created.document.id,
      workspaceId: scope.workspaceId
    }));
    expect(parsed.retrievalReceipt).toMatchObject({
      workspaceId: scope.workspaceId,
      actorId: scope.actor.id
    });
  });

  it("hub_search_documents centers late query evidence and preserves includeFullContent", async () => {
    const scope = demoScope();
    const token = mintToken(scope.workspaceId, scope.actor.id);
    const { registerDocumentsTools } = await import("../src/tools/documents.js");
    const { context, handler } = await loadHandler(registerDocumentsTools, "hub_search_documents");
    const marker = "mcp-late-query-anchor";
    context.getRuntimeStore().upsertDocument({
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      actorId: scope.actor.id,
      path: "reports/mcp-late-query.md",
      title: "MCP Late Query",
      content: `${"a".repeat(850)} ${marker} ${"z".repeat(850)}`
    });

    const compactResponse = await handler({
      hubToken: token,
      projectId: scope.projectId,
      surface: "mcp",
      query: marker,
      maxItems: 1
    });
    const compact = parseToolResponse<{
      items: Array<{
        revision: Record<string, unknown>;
        chunk: {
          snippet: string;
          snippetMatchKind: string;
          snippetTruncatedAtStart: boolean;
          snippetTruncatedAtEnd: boolean;
          content?: string;
        };
        citationId: string;
      }>;
      retrievalReceipt: { citationIds: string[] };
    }>(compactResponse);

    expect(compact.items).toHaveLength(1);
    expect(compact.items[0]?.chunk.snippet).toContain(marker);
    expect(compact.items[0]?.chunk.snippet.length).toBeLessThanOrEqual(DOCUMENT_SEARCH_SNIPPET_MAX_CHARS);
    expect(compact.items[0]?.chunk).toMatchObject({
      snippetMatchKind: "literal-query",
      snippetTruncatedAtStart: true,
      snippetTruncatedAtEnd: true
    });
    expect(compact.items[0]?.revision).not.toHaveProperty("content");
    expect(compact.items[0]?.chunk).not.toHaveProperty("content");
    expect(compact.items[0]?.citationId).toBe(compact.retrievalReceipt.citationIds[0]);

    const fullResponse = await handler({
      hubToken: token,
      projectId: scope.projectId,
      surface: "mcp",
      query: marker,
      maxItems: 1,
      includeFullContent: true
    });
    const full = parseToolResponse<{
      items: Array<{ revision: { content: string }; chunk: { content: string } }>;
    }>(fullResponse);
    expect(full.items[0]?.revision.content).toContain(marker);
    expect(full.items[0]?.chunk.content).toContain(marker);
  });

  it("hub_identify_agent resolves identity from token scope when public scope fields are omitted", async () => {
    const scope = demoScope();
    const token = mintToken(scope.workspaceId, scope.actor.id);
    const { registerAgentsTools } = await import("../src/tools/agents.js");
    const { handler } = await loadHandler(registerAgentsTools, "hub_identify_agent");

    const response = await handler({ hubToken: token, projectId: scope.projectId, surface: "codex" });
    const parsed = parseToolResponse<{
      actor?: { id: string; workspaceId: string };
      actorAccess: { userId?: string; role?: string };
      contract: { actorId?: string };
    }>(response);

    expect(parsed.actor).toMatchObject({
      id: scope.actor.id,
      workspaceId: scope.workspaceId
    });
    expect(parsed.actorAccess.userId).toBe("user_avenox");
    expect(parsed.contract.actorId).toBe(scope.actor.id);
  });

  it("hub_get_context_frame compiles and receipts the token workspace and actor when public scope fields are omitted", async () => {
    const scope = demoScope();
    const token = mintToken(scope.workspaceId, scope.actor.id);
    const { registerContextTools } = await import("../src/tools/context.js");
    const { handler } = await loadHandler(registerContextTools, "hub_get_context_frame");

    const response = await handler({
      hubToken: token,
      projectId: scope.projectId,
      surface: "codex",
      noExternalMemory: true,
      include: ["agentDirectory"]
    });
    const parsed = parseToolResponse<{
      frame: {
        scope: { workspaceId: string; projectId?: string; actorId?: string };
      };
      receipt: { workspaceId: string; projectId?: string; actorId: string };
    }>(response);

    expect(parsed.frame.scope).toMatchObject({
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      actorId: scope.actor.id
    });
    expect(parsed.receipt).toMatchObject({
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      actorId: scope.actor.id
    });
  });

  it("hub_context_stats returns the read-only stats contract for the token scope", async () => {
    const scope = demoScope();
    const token = mintToken(scope.workspaceId, scope.actor.id);
    const { registerContextTools } = await import("../src/tools/context.js");
    const { handler } = await loadHandler(registerContextTools, "hub_context_stats");

    const response = await handler({
      hubToken: token,
      projectId: scope.projectId,
      surface: "mcp",
      sinceHours: 24,
      now: "2026-03-01T00:00:00.000Z"
    });
    const parsed = parseToolResponse<{
      window: { sinceHours: number; since: string; until: string };
      scope: { workspaceId: string; projectId?: string; actorId?: string; surface?: string };
      correlation: { usageSignals: number; sessionExactUsageSignals: number; sessionFallbackUsageSignals: number };
      totalInjections: number;
      totalDocumentInjections: number;
      distinctDocsInjected: number;
      distinctDocsUsed: number;
      perDoc: unknown[];
      neverUsedInjectedDocs: unknown[];
      usedButNeverInjectedDocs: unknown[];
      feedbackSignals: unknown[];
      suggestedThreshold: { value?: number; direction?: string };
      recordedFeedback?: unknown;
    }>(response);

    expect(parsed.window).toMatchObject({
      sinceHours: 24,
      until: "2026-03-01T00:00:00.000Z"
    });
    expect(parsed.scope).toMatchObject({
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      actorId: scope.actor.id,
      surface: "mcp"
    });
    expect(parsed.correlation.usageSignals).toEqual(expect.any(Number));
    expect(parsed.correlation.sessionExactUsageSignals).toEqual(expect.any(Number));
    expect(parsed.correlation.sessionFallbackUsageSignals).toEqual(expect.any(Number));
    expect(parsed.totalInjections).toEqual(expect.any(Number));
    expect(parsed.totalDocumentInjections).toEqual(expect.any(Number));
    expect(parsed.distinctDocsInjected).toEqual(expect.any(Number));
    expect(parsed.distinctDocsUsed).toEqual(expect.any(Number));
    expect(Array.isArray(parsed.perDoc)).toBe(true);
    expect(Array.isArray(parsed.neverUsedInjectedDocs)).toBe(true);
    expect(Array.isArray(parsed.usedButNeverInjectedDocs)).toBe(true);
    expect(Array.isArray(parsed.feedbackSignals)).toBe(true);
    expect(parsed.suggestedThreshold.value).toEqual(expect.any(Number));
    expect(parsed.suggestedThreshold.direction).toMatch(/^(keep|raise|lower)$/);
    expect(parsed.recordedFeedback).toBeUndefined();
  });
});
