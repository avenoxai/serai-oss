import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDemoDataset, createHubToken } from "@serai/core";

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

function mintToken(workspaceId: string, actorId: string, projectId?: string): string {
  return createHubToken({
    secret: SECRET,
    userId: "user_avenox",
    workspaceId,
    projectId,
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

describe("mcp-tools-2 handlers derive scope from hub-token auth", () => {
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

  it("hub_skill_list reads the token workspace when public scope fields are omitted", async () => {
    const scope = demoScope();
    const token = mintToken(scope.workspaceId, scope.actor.id);
    const { registerSkillsTools } = await import("../src/tools/skills.js");
    const { handler } = await loadHandler(registerSkillsTools, "hub_skill_list");

    const response = await handler({ hubToken: token, projectId: scope.projectId });
    const parsed = parseToolResponse<{ skills: Array<{ id: string; scope: string }> }>(response);

    expect(parsed.skills.length).toBeGreaterThan(0);
    expect(parsed.skills.map((skill) => skill.id)).toContain("skill_serai_agent_bootstrap");
  });

  it("hub_list_skill_improvements derives project scope from a project-bound token", async () => {
    const scope = demoScope();
    const token = mintToken(scope.workspaceId, scope.actor.id, scope.projectId);
    const { registerSkillsTools } = await import("../src/tools/skills.js");
    const { context, handler } = await loadHandler(registerSkillsTools, "hub_list_skill_improvements");
    const now = "2026-06-11T01:10:00.000Z";
    context.getRuntimeStore().appendSkillImprovement({
      id: "skill_improvement_token_project_scope",
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      scope: "project",
      skillId: "skill_serai_skill_forge",
      skillName: "Serai Skill Forge",
      sources: [{ kind: "staleness", detail: "missing path docs/missing.md", evidence: "`docs/missing.md`" }],
      verdict: null,
      status: "open",
      createdAt: now,
      updatedAt: now
    });

    const response = await handler({ hubToken: token });
    const parsed = parseToolResponse<{ improvements: Array<{ id: string; projectId?: string }> }>(response);

    expect(parsed.improvements).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "skill_improvement_token_project_scope",
        projectId: scope.projectId
      })
    ]));
  });

  it("hub_health returns project-scoped health without repo bench adjacency", async () => {
    const scope = demoScope();
    const token = mintToken(scope.workspaceId, scope.actor.id, scope.projectId);
    const { registerHealthTools } = await import("../src/tools/health.js");
    const { context, handler } = await loadHandler(registerHealthTools, "hub_health");
    context.getRuntimeStore().appendReceipt({
      id: "receipt_mcp_health",
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      actorId: scope.actor.id,
      toolName: "demo.tool",
      riskLevel: "read",
      inputHash: "hash",
      status: "executed",
      startedAt: "2026-03-01T00:00:00.000Z"
    });

    const response = await handler({ hubToken: token, projectId: scope.projectId });
    const parsed = parseToolResponse<{
      scope: { workspaceId: string; projectId?: string };
      axes: Record<string, { score: number | null; status: string }>;
      missingSignals: unknown[];
      repoBenchReward?: unknown;
    }>(response);

    expect(parsed.scope).toEqual({ workspaceId: scope.workspaceId, projectId: scope.projectId });
    expect(Object.keys(parsed.axes).sort()).toEqual(["governance", "reliability", "retrieval", "skills"]);
    expect(parsed.axes.governance?.status).toBe("scored");
    expect(parsed.repoBenchReward).toBeUndefined();
    expect(Array.isArray(parsed.missingSignals)).toBe(true);
  });

  it("hub_count_hook_events returns only authoritative scoped counts at an inclusive boundary", async () => {
    const scope = demoScope();
    const token = mintToken(scope.workspaceId, scope.actor.id, scope.projectId);
    const { registerHealthTools } = await import("../src/tools/health.js");
    const { context, handler } = await loadHandler(registerHealthTools, "hub_count_hook_events");
    const event = context.getRuntimeStore().snapshot().hookEvents.find(
      (item) => item.workspaceId === scope.workspaceId && item.projectId === scope.projectId
    );
    expect(event).toBeDefined();

    const response = await handler({
      hubToken: token,
      projectId: scope.projectId,
      since: event!.createdAt,
      until: event!.createdAt
    });
    const parsed = parseToolResponse<{
      scope: { workspaceId: string; projectId?: string };
      window: { since: string; until: string };
      counts: { hookEvents: number; toolCallReceipts: number };
      metadata?: unknown;
    }>(response);

    expect(parsed).toMatchObject({
      scope: { workspaceId: scope.workspaceId, projectId: scope.projectId },
      window: { since: event!.createdAt, until: event!.createdAt },
      counts: { hookEvents: 1, toolCallReceipts: expect.any(Number) }
    });
    expect(parsed.metadata).toBeUndefined();
  });

  it("counts the authoritative ledger through stdio when its isolated read projection omits old events", async () => {
    vi.stubEnv("SERAI_MCP_SURFACE", "claude-desktop");
    vi.stubEnv("SERAI_CONTEXT_CACHE_PATH", "off");
    const scope = demoScope();
    const token = mintToken(scope.workspaceId, scope.actor.id, scope.projectId);
    const { registerHealthTools } = await import("../src/tools/health.js");
    const { context } = await loadHandler(registerHealthTools, "hub_count_hook_events");
    const registered = context.toolLoader.getEntry("hub_count_hook_events")!;
    const runtime = context.getRuntimeStore();
    const event = runtime.snapshot().hookEvents.find(item =>
      item.workspaceId === scope.workspaceId && item.projectId === scope.projectId)!;
    const input = { hubToken: token, projectId: scope.projectId, since: event.createdAt, until: event.createdAt };
    const expected = await runtime.countLedgerWindow({
      workspaceId: scope.workspaceId, projectId: scope.projectId, since: event.createdAt, until: event.createdAt
    });
    const response = await context.executeToolEntry("hub_count_hook_events", {
      ...registered,
      handler: async (args, handlerContext) => {
        if (!handlerContext) throw new Error("missing handler context");
        // Model the bounded hydration projection without mocking a core method or database.
        // The authoritative store keeps the old event while the isolated projection omits it.
        expect(handlerContext.store).not.toBe(runtime);
        handlerContext.store.snapshot().hookEvents = [];
        handlerContext.store.snapshot().receipts = [];
        expect(runtime.snapshot().hookEvents).toContainEqual(event);
        await expect(async () => handlerContext.store.countLedgerWindow({
          workspaceId: "foreign_workspace", since: event.createdAt, until: event.createdAt
        })).rejects.toThrow("Ledger count scope must match the authenticated request.");
        return registered.handler(args, handlerContext);
      }
    }, input);
    expect(expected.hookEvents).toBe(1);
    expect(parseToolResponse<{ counts: typeof expected }>(response).counts).toEqual(expected);
  });

  it.each([
    [{ since: "not-an-instant" }, /^since must be a strict ISO-8601 timestamp\.$/],
    [{ since: "2026-03-01T00:00:00Z", until: "later" }, /^until must be a strict ISO-8601 timestamp\.$/],
    [{ since: "2026-03-02T00:00:00Z", until: "2026-03-01T00:00:00Z" }, /^since must be at or before until\.$/]
  ])("hub_count_hook_events refuses a malformed or reversed window", async (window, message) => {
    const scope = demoScope();
    const token = mintToken(scope.workspaceId, scope.actor.id, scope.projectId);
    const { registerHealthTools } = await import("../src/tools/health.js");
    const { handler } = await loadHandler(registerHealthTools, "hub_count_hook_events");
    await expect(handler({ hubToken: token, projectId: scope.projectId, ...window })).rejects.toThrow(message);
  });

  it("hub_count_hook_events rejects a corrupt backend count with a static error", async () => {
    const scope = demoScope();
    const token = mintToken(scope.workspaceId, scope.actor.id, scope.projectId);
    const { registerHealthTools } = await import("../src/tools/health.js");
    const { context, handler } = await loadHandler(registerHealthTools, "hub_count_hook_events");
    context.getRuntimeStore().countLedgerWindow = async () => ({ hookEvents: -1, toolCallReceipts: 0 });
    await expect(handler({ hubToken: token, since: "2026-03-01T00:00:00Z" }))
      .rejects.toThrow(/^Hook-event count storage returned an invalid count\.$/);
  });

  it("hub_get_governance_roi returns the receipt-native read projection for the token scope", async () => {
    const scope = demoScope();
    const token = mintToken(scope.workspaceId, scope.actor.id, scope.projectId);
    const { registerHealthTools } = await import("../src/tools/health.js");
    const { context, handler } = await loadHandler(registerHealthTools, "hub_get_governance_roi");
    context.getRuntimeStore().appendReceipt({
      id: "receipt_mcp_governance_roi",
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      actorId: scope.actor.id,
      toolName: "demo.external",
      riskLevel: "external",
      inputHash: "hash",
      status: "executed",
      startedAt: "2026-03-01T00:00:00.000Z",
      completedAt: "2026-03-01T00:00:01.000Z",
      metadata: { usage: { inputTokens: 10, outputTokens: 5, costUsd: 0.42 } }
    });

    const response = await handler({ hubToken: token, projectId: scope.projectId });
    const parsed = parseToolResponse<{
      command: string;
      scope: { workspaceId: string; projectId?: string };
      receiptCount: number;
      byStatus: Record<string, number>;
      byRisk: Record<string, number>;
      governedExternalExecuted: number;
      latencyMs: { measuredCount: number; p50: number | null };
      reportedCost: { receiptsWithUsage: number; usd: number };
      chainContiguousByScope: boolean;
      gaps: string[];
    }>(response);

    expect(parsed.command).toBe("roi");
    expect(parsed.scope).toEqual({ workspaceId: scope.workspaceId, projectId: scope.projectId });
    expect(parsed.receiptCount).toBeGreaterThanOrEqual(1);
    expect(Object.keys(parsed.byStatus).sort()).toEqual(["blocked", "executed", "failed", "planned"]);
    expect(Object.keys(parsed.byRisk).sort()).toEqual(["destructive", "external", "read", "write"]);
    expect(parsed.governedExternalExecuted).toBeGreaterThanOrEqual(1);
    expect(parsed.latencyMs.measuredCount).toBeGreaterThanOrEqual(1);
    expect(parsed.latencyMs.p50).toEqual(expect.any(Number));
    expect(parsed.reportedCost.receiptsWithUsage).toBeGreaterThanOrEqual(1);
    expect(parsed.reportedCost.usd).toBeGreaterThanOrEqual(0.42);
    expect(typeof parsed.chainContiguousByScope).toBe("boolean");
    expect(parsed.gaps.length).toBeGreaterThanOrEqual(3);
  });

  it("hub_get_soul_context resolves context and receipts under the token workspace and actor", async () => {
    const scope = demoScope();
    const token = mintToken(scope.workspaceId, scope.actor.id);
    const { registerSoulsTools } = await import("../src/tools/souls.js");
    const { handler } = await loadHandler(registerSoulsTools, "hub_get_soul_context");

    const response = await handler({ hubToken: token, projectId: scope.projectId, surface: "codex" });
    const parsed = parseToolResponse<{
      soul: { profile?: { workspaceId: string; projectId?: string; id: string } };
      receipt: { workspaceId: string; actorId: string };
    }>(response);

    expect(parsed.soul.profile?.workspaceId).toBe(scope.workspaceId);
    expect(parsed.receipt.workspaceId).toBe(scope.workspaceId);
    expect(parsed.receipt.actorId).toBe(scope.actor.id);
  });

  it("hub_record_enrichment_feedback stamps feedback, receipt, and usage with token scope", async () => {
    const scope = demoScope();
    const token = mintToken(scope.workspaceId, scope.actor.id);
    const { registerInvocationsTools } = await import("../src/tools/invocations.js");
    const { handler } = await loadHandler(registerInvocationsTools, "hub_record_enrichment_feedback");

    const response = await handler({
      hubToken: token,
      projectId: scope.projectId,
      traceId: "trace_mcp_tools_2",
      verdict: "useful",
      usedItems: [{ sourceKind: "docs", sourceId: "doc_mcp_tools_2" }]
    });
    const parsed = parseToolResponse<{
      feedback: { workspaceId: string; projectId?: string; actorId: string };
      receipt: { workspaceId: string; projectId?: string; actorId: string };
      retrievalUsage?: Array<{ workspaceId: string; sourceId: string }>;
    }>(response);

    expect(parsed.feedback).toMatchObject({
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      actorId: scope.actor.id
    });
    expect(parsed.receipt).toMatchObject({
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      actorId: scope.actor.id
    });
    expect(parsed.retrievalUsage?.[0]).toMatchObject({
      workspaceId: scope.workspaceId,
      sourceId: "doc_mcp_tools_2"
    });
  });

  it("hub_list_triggers reads trigger records from the token workspace", async () => {
    const scope = demoScope();
    const token = mintToken(scope.workspaceId, scope.actor.id);
    const { registerTriggersTools } = await import("../src/tools/triggers.js");
    const { context, handler } = await loadHandler(registerTriggersTools, "hub_list_triggers");

    context.getRuntimeStore().appendTriggerRegistration({
      id: "trig_mcp_tools_2",
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      scope: "project",
      ownerId: "user_avenox",
      actorId: scope.actor.id,
      surface: "mcp",
      kind: "webhook",
      managedBy: "code",
      status: "active",
      name: "mcp-tools-2-token-scope",
      displayName: "MCP Tools 2 Token Scope",
      sourceProvider: "github",
      sourceEvent: "push",
      manualOverrideEnabled: false,
      safeConfig: {},
      createdAt: "2026-03-01T00:00:00.000Z",
      updatedAt: "2026-03-01T00:00:00.000Z"
    });

    const response = await handler({ hubToken: token, projectId: scope.projectId });
    const parsed = parseToolResponse<{ triggers: Array<{ id: string; workspaceId: string }> }>(response);

    expect(parsed.triggers).toContainEqual(expect.objectContaining({
      id: "trig_mcp_tools_2",
      workspaceId: scope.workspaceId
    }));
  });
});
