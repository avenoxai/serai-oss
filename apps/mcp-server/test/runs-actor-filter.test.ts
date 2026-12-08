import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDemoDataset, createHubToken, createReceipt } from "@serai/core";

// M3 regression: hub_list_run_events / hub_get_run_timeline / hub_get_policy_timeline are
// workspace/project-scoped reads, not actor-private. They must NOT silently narrow to the
// calling token's actor (which hides every other actor's events on the run). The auth actor
// is the SCOPE gate (auth.workspaceId); the explicit, opt-in `filterActorId` is the only
// narrowing knob — mirroring the CLI's `--actor` opt-in. A distinct key (filterActorId, not
// actorId) keeps the filter alive past executeToolEntry's scope injection.

const SECRET = "sk-FAKE_TEST_TOKEN_runs_actor_filter_xxxxxxxxxxxxxxxxxxxxx";

function parseToolResponse<T>(response: { content: Array<{ text: string }> }): T {
  return JSON.parse(response.content[0]!.text) as T;
}

function demoScope() {
  const dataset = createDemoDataset();
  const actorA = dataset.actors.find((item) => item.id === "agent_codex");
  const actorB = dataset.actors.find((item) => item.id === "agent_readonly");
  const project = dataset.projects.find((item) => item.id === "proj_serai");
  if (!actorA || !actorB || !project) throw new Error("demo dataset is missing codex/readonly actor or Serai project");
  if (actorA.workspaceId !== actorB.workspaceId) throw new Error("expected both demo actors in the same workspace");
  return { actorA, actorB, workspaceId: actorA.workspaceId, projectId: project.id };
}

function mintToken(workspaceId: string, actorId: string): string {
  return createHubToken({ secret: SECRET, userId: "user_avenox", workspaceId, actorId, expiresInSeconds: 900 }).token;
}

async function loadHandlers<const Name extends string>(register: () => void, names: Name[]) {
  const context = await import("../src/server-context.js");
  register();
  const handlers = Object.fromEntries(
    names.map((name) => {
      const handler = context.toolLoader.getEntry(name)?.handler;
      expect(handler, `tool ${name} is not registered`).toBeDefined();
      return [name, handler!];
    })
  ) as Record<Name, (input: Record<string, unknown>) => Promise<{ content: Array<{ text: string }> }>>;
  return { context, handlers };
}

describe("runs timeline tools do not hide multi-actor events (M3)", () => {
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

  it("keeps project scope in the governed envelope instead of leaking it into native run tool inputs", async () => {
    const scope = demoScope();
    const token = mintToken(scope.workspaceId, scope.actorA.id);
    const { registerRunsTools } = await import("../src/tools/runs.js");
    const { context, handlers } = await loadHandlers(registerRunsTools, [
      "hub_start_run",
      "hub_append_run_event",
      "hub_finish_run"
    ]);
    const existingRun = context.getRuntimeStore().startRun({
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      actorId: scope.actorA.id,
      surface: "mcp",
      task: "project-scope fixture"
    }).run;
    const cases = [
      { name: "hub_start_run", input: { task: "project-scoped governed run" } },
      { name: "hub_append_run_event", input: { runId: existingRun.id, eventType: "ProgressNoted" } },
      { name: "hub_finish_run", input: { runId: existingRun.id, status: "succeeded" } }
    ] as const;

    for (const item of cases) {
      const result = parseToolResponse<{
        decision: string;
        output?: { code?: string };
        approval?: { status: string };
      }>(await handlers[item.name]({
        hubToken: token,
        projectId: scope.projectId,
        surface: "mcp",
        ...item.input
      }));

      expect(result.decision, item.name).toBe("needs_approval");
      expect(result.approval?.status, item.name).toBe("pending");
      expect(result.output?.code, item.name).not.toBe("invalid_tool_input");
    }
  });

  it("hub_list_run_events returns BOTH actors' events when no filterActorId is supplied", async () => {
    const scope = demoScope();
    const tokenA = mintToken(scope.workspaceId, scope.actorA.id);
    const { registerRunsTools } = await import("../src/tools/runs.js");
    const { context, handlers } = await loadHandlers(registerRunsTools, ["hub_list_run_events"]);

    const started = context.getRuntimeStore().startRun({
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      actorId: scope.actorA.id,
      surface: "codex",
      task: "M3 multi-actor run"
    });
    // A second actor records an event on the SAME run.
    const eventB = context.getRuntimeStore().recordRunEvent({
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      runId: started.run.id,
      actorId: scope.actorB.id,
      surface: "claude-code",
      eventType: "ContextCompiled",
      title: "M3 second-actor event"
    });

    const listed = parseToolResponse<{ events: Array<{ id: string; actorId: string }> }>(
      await handlers.hub_list_run_events({ hubToken: tokenA, projectId: scope.projectId, runId: started.run.id })
    );

    const actorIds = new Set(listed.events.map((event) => event.actorId));
    expect(actorIds.has(scope.actorA.id)).toBe(true);
    // Pre-fix this failed: the caller (agent_codex) only ever saw its own actor's slice.
    expect(actorIds.has(scope.actorB.id)).toBe(true);
    expect(listed.events.map((event) => event.id)).toContain(eventB.id);
  });

  it("hub_list_run_events narrows to a single actor when filterActorId is explicit", async () => {
    const scope = demoScope();
    const tokenA = mintToken(scope.workspaceId, scope.actorA.id);
    const { registerRunsTools } = await import("../src/tools/runs.js");
    const { context, handlers } = await loadHandlers(registerRunsTools, ["hub_list_run_events"]);

    const started = context.getRuntimeStore().startRun({
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      actorId: scope.actorA.id,
      surface: "codex",
      task: "M3 narrowing run"
    });
    context.getRuntimeStore().recordRunEvent({
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      runId: started.run.id,
      actorId: scope.actorB.id,
      surface: "claude-code",
      eventType: "ContextCompiled",
      title: "M3 second-actor event"
    });

    const narrowed = parseToolResponse<{ events: Array<{ actorId: string }> }>(
      await handlers.hub_list_run_events({
        hubToken: tokenA,
        projectId: scope.projectId,
        runId: started.run.id,
        filterActorId: scope.actorB.id
      })
    );

    expect(narrowed.events.length).toBeGreaterThan(0);
    expect(new Set(narrowed.events.map((event) => event.actorId))).toEqual(new Set([scope.actorB.id]));
  });

  it("hub_get_run_timeline includes every actor in scope by default", async () => {
    const scope = demoScope();
    const tokenA = mintToken(scope.workspaceId, scope.actorA.id);
    const { registerRunsTools } = await import("../src/tools/runs.js");
    const { context, handlers } = await loadHandlers(registerRunsTools, ["hub_get_run_timeline"]);

    const started = context.getRuntimeStore().startRun({
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      actorId: scope.actorA.id,
      surface: "codex",
      task: "M3 timeline run"
    });
    context.getRuntimeStore().recordRunEvent({
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      runId: started.run.id,
      actorId: scope.actorB.id,
      surface: "claude-code",
      eventType: "ContextCompiled",
      title: "M3 second-actor timeline event"
    });

    const result = parseToolResponse<{ timeline: { items: Array<{ actorId?: string }> } }>(
      await handlers.hub_get_run_timeline({ hubToken: tokenA, projectId: scope.projectId, runId: started.run.id })
    );
    const actorIds = new Set(result.timeline.items.map((item) => item.actorId));
    expect(actorIds.has(scope.actorA.id)).toBe(true);
    expect(actorIds.has(scope.actorB.id)).toBe(true);
  });

  it("hub_get_policy_timeline joins every actor's run events in scope by default", async () => {
    const scope = demoScope();
    const tokenA = mintToken(scope.workspaceId, scope.actorA.id);
    const { registerRunsTools } = await import("../src/tools/runs.js");
    const { context, handlers } = await loadHandlers(registerRunsTools, ["hub_get_policy_timeline"]);

    const started = context.getRuntimeStore().startRun({
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      actorId: scope.actorA.id,
      surface: "codex",
      task: "M3 policy timeline run"
    });
    context.getRuntimeStore().recordRunEvent({
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      runId: started.run.id,
      actorId: scope.actorB.id,
      surface: "claude-code",
      eventType: "ContextCompiled",
      title: "M3 second-actor policy event"
    });

    const result = parseToolResponse<{ timeline: { items: Array<{ source: string; actorId?: string }> } }>(
      await handlers.hub_get_policy_timeline({ hubToken: tokenA, projectId: scope.projectId, runId: started.run.id })
    );
    const runEventActors = new Set(
      result.timeline.items.filter((item) => item.source === "run_event").map((item) => item.actorId)
    );
    expect(runEventActors.has(scope.actorA.id)).toBe(true);
    expect(runEventActors.has(scope.actorB.id)).toBe(true);
  });

  it("returns structured recovery through governed MCP diagnostics without retrying the failed tool", async () => {
    const scope = demoScope();
    const token = mintToken(scope.workspaceId, scope.actorA.id);
    const { registerRunsTools } = await import("../src/tools/runs.js");
    const { context, handlers } = await loadHandlers(registerRunsTools, ["hub_get_diagnostics_bundle"]);
    const store = context.getRuntimeStore();
    const run = store.startRun({ workspaceId: scope.workspaceId, projectId: scope.projectId, actorId: scope.actorA.id, surface: "codex", sessionId: "session_skeleton" }).run;
    const receipt = store.appendReceipt({ ...createReceipt({ workspaceId: scope.workspaceId, projectId: scope.projectId, actorId: scope.actorA.id, sessionId: "session_skeleton", toolName: "fixture.check", riskLevel: "read", status: "failed", input: {} }), metadata: { verificationOutcome: "behavioral-reject" } });
    store.recordRunEvent({ workspaceId: scope.workspaceId, projectId: scope.projectId, runId: run.id, eventType: "ToolResult", status: "failed", receiptId: receipt.id, surface: "codex", sessionId: "session_skeleton" });
    const before = store.snapshot().receipts.filter((r) => r.toolName === "fixture.check").length;
    const result = parseToolResponse<Record<string, unknown>>(await handlers.hub_get_diagnostics_bundle({ hubToken: token, projectId: scope.projectId, runId: run.id, surface: "codex", sessionId: "session_skeleton" }));
    expect(result).toHaveProperty("bundle.sections.recoveryAdvice.data.items.0.classification", "behavioral-reject");
    expect(result).toHaveProperty("bundle.sections.recoveryAdvice.data.items.0.evidenceRefs", [receipt.id]);
    expect(store.snapshot().receipts.filter((r) => r.toolName === "fixture.check")).toHaveLength(before);
  });

});
