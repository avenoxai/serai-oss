import {
  DEFAULT_TUNING,
  createHubToken,
  resolveWorkspaceTuning,
  type BenchTraceRecord
} from "@serai/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const SECRET = "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx";
const SCOPE = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  surface: "codex" as const
};
const TASK = "serai governed session skill forge diagnostics context";

function parseToolResponse<T>(response: { content: Array<{ text: string }> }): T {
  return JSON.parse(response.content[0]!.text) as T;
}

function frameTrace(records: BenchTraceRecord[]): BenchTraceRecord {
  const trace = records.find((record) => record.decisionKind === "frame.compile");
  if (!trace || trace.payload.kind !== "frame.compile") throw new Error("missing MCP frame.compile trace");
  return trace;
}

describe("MCP candidate tuning propagation", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-10T00:00:00.000Z"));
    vi.resetModules();
    vi.stubEnv("SERAI_RUNTIME_MODE", "demo");
    vi.stubEnv("SERAI_BENCH_TRACE", "1");
    vi.stubEnv("SERAI_STORE_PATH", "");
    vi.stubEnv("SUPABASE_URL", "");
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "");
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "");
    vi.stubEnv("SUPABASE_JWT_SECRET", "");
    vi.stubEnv("SERAI_HUB_TOKEN_SECRET", SECRET);
    vi.stubEnv("SERAI_HUB_TOKEN", "");
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("threads the active override through hub_get_context_frame output and trace metadata", async () => {
    const context = await import("../src/server-context.js");
    const { registerContextTools } = await import("../src/tools/context.js");
    registerContextTools();
    const handler = context.toolLoader.getEntry("hub_get_context_frame")?.handler;
    expect(handler).toBeDefined();
    if (!handler) throw new Error("hub_get_context_frame is not registered");

    const hubToken = createHubToken({
      secret: SECRET,
      userId: "user_avenox",
      workspaceId: SCOPE.workspaceId,
      actorId: SCOPE.actorId,
      expiresInSeconds: 900
    }).token;
    const incumbentResponse = await handler({
      hubToken,
      projectId: SCOPE.projectId,
      surface: SCOPE.surface,
      task: TASK,
      framePurpose: "boot",
      noExternalMemory: true,
      sessionId: "mcp-tuning-incumbent"
    });
    const incumbent = parseToolResponse<{
      frame: { untrustedEvidence: unknown[]; toolHints: unknown[] };
    }>(incumbentResponse);
    expect(incumbent.frame.untrustedEvidence.length).toBeGreaterThan(0);
    expect(incumbent.frame.toolHints.length).toBeGreaterThan(0);

    const proposed = await context.getRuntimeStore().proposeWorkspaceTuningOverride({
      ...SCOPE,
      values: {
        "hints.skillDefaultLimit": 0,
        "hints.toolDefaultLimit": 0
      },
      reason: "bench-l2 candidate override"
    });
    context.getRuntimeStore().decideApproval({
      ...SCOPE,
      approvalId: proposed.approval.id,
      decision: "approved",
      decidedBy: "user_avenox",
      ownerOverride: true
    });
    await context.getRuntimeStore().activateWorkspaceTuningOverride({
      ...SCOPE,
      revisionId: proposed.override.id,
      approvalId: proposed.approval.id
    });
    const activeTuning = await resolveWorkspaceTuning(context.getRuntimeStore(), SCOPE.workspaceId);

    const candidateResponse = await handler({
      hubToken,
      projectId: SCOPE.projectId,
      surface: SCOPE.surface,
      task: TASK,
      framePurpose: "boot",
      noExternalMemory: true,
      sessionId: "mcp-tuning-candidate"
    });
    const candidate = parseToolResponse<{
      frame: { untrustedEvidence: unknown[]; toolHints: unknown[] };
    }>(candidateResponse);

    expect(activeTuning.tuningVersion).toBe(`${DEFAULT_TUNING.tuningVersion}+ws.1`);
    expect(candidate.frame.untrustedEvidence).toEqual([]);
    expect(candidate.frame.toolHints).toEqual([]);

    const incumbentTraces = await context.getRuntimeStore().listBenchTraces({
      workspaceId: SCOPE.workspaceId,
      sessionRef: "mcp-tuning-incumbent"
    });
    const candidateTraces = await context.getRuntimeStore().listBenchTraces({
      workspaceId: SCOPE.workspaceId,
      sessionRef: "mcp-tuning-candidate"
    });
    expect(candidateTraces.every((trace) => trace.tuningVersion === activeTuning.tuningVersion)).toBe(true);
    expect(candidateTraces.find((trace) => trace.decisionKind === "hints.skills")?.payload).toMatchObject({
      kind: "hints.skills",
      limit: 0
    });
    expect(candidateTraces.find((trace) => trace.decisionKind === "hints.tools")?.payload).toMatchObject({
      kind: "hints.tools",
      limit: 0
    });

    const incumbentFrameTrace = frameTrace(incumbentTraces);
    const candidateFrameTrace = frameTrace(candidateTraces);
    expect(candidateFrameTrace.tuningVersion).toBe(activeTuning.tuningVersion);
    if (incumbentFrameTrace.payload.kind !== "frame.compile" || candidateFrameTrace.payload.kind !== "frame.compile") {
      throw new Error("expected MCP frame.compile payloads");
    }
    expect(candidateFrameTrace.payload.renderedFrameHash).not.toBe(incumbentFrameTrace.payload.renderedFrameHash);
  });

  it("threads the active compact-card budget into the executable MCP response", async () => {
    const context = await import("../src/server-context.js");
    const { registerContextTools } = await import("../src/tools/context.js");
    registerContextTools();
    const handler = context.toolLoader.getEntry("hub_get_context_frame")?.handler;
    expect(handler).toBeDefined();
    if (!handler) throw new Error("hub_get_context_frame is not registered");

    const hubToken = createHubToken({
      secret: SECRET,
      userId: "user_avenox",
      workspaceId: SCOPE.workspaceId,
      actorId: SCOPE.actorId,
      expiresInSeconds: 900
    }).token;
    const proposed = await context.getRuntimeStore().proposeWorkspaceTuningOverride({
      ...SCOPE,
      values: { "frame.gateMaxTokens": 100 },
      reason: "verify MCP compact rendering uses active tuning"
    });
    context.getRuntimeStore().decideApproval({
      ...SCOPE,
      approvalId: proposed.approval.id,
      decision: "approved",
      decidedBy: "user_avenox",
      ownerOverride: true
    });
    await context.getRuntimeStore().activateWorkspaceTuningOverride({
      ...SCOPE,
      revisionId: proposed.override.id,
      approvalId: proposed.approval.id
    });

    const response = await handler({
      hubToken,
      projectId: SCOPE.projectId,
      surface: SCOPE.surface,
      task: TASK,
      framePurpose: "gate",
      compact: true,
      noExternalMemory: true
    });
    const payload = parseToolResponse<{
      frame: {
        text: string;
        diagnostics: {
          budget: {
            maxTokens: number;
            bodyTokens: number;
            overBudget: boolean;
          };
        };
      };
      receipt: { outputHash: string };
    }>(response);

    expect(payload.frame.diagnostics.budget.maxTokens).toBe(100);
    expect(payload.frame.diagnostics.budget.overBudget).toBe(true);
    expect(payload.frame.diagnostics.budget.bodyTokens).toBeGreaterThan(100);
    expect(payload.frame.text).toContain("hashes contract=");
    expect(payload.frame.text).toContain("hub invoke-tool");
    expect(payload.receipt.outputHash).toMatch(/^[a-f0-9]{64}$/);
  });
});
