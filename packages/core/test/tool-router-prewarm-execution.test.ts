import { describe, expect, it } from "vitest";
import type { HubStore } from "../src/store.js";
import { executePrewarmCalls } from "../src/tool-router/prewarm-execution.js";
import type { EnrichedToolInvocationResult, ToolInvocationInput } from "../src/tool-router/types.js";
import type { ToolInvocationEnrichment } from "../src/types.js";

function invocationInput(overrides: Partial<ToolInvocationInput> = {}): ToolInvocationInput {
  return {
    store: { snapshot: () => ({}) } as unknown as HubStore,
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    surface: "codex",
    sessionId: "session_test",
    runId: "run_test",
    toolName: "github.push_branch",
    executorBackend: "composio",
    resolveCredential: async () => "secret",
    ...overrides
  };
}

function enrichmentWithPrewarm(data: Record<string, unknown> | undefined): ToolInvocationEnrichment {
  return {
    components: {
      prewarm: {
        facet: "prewarm",
        status: "ready",
        reason: "Prepared idempotent read-only prewarm calls.",
        data
      }
    }
  } as unknown as ToolInvocationEnrichment;
}

describe("executePrewarmCalls", () => {
  it("does nothing when the prewarm component is absent or has no calls", async () => {
    let called = false;
    await executePrewarmCalls(invocationInput(), { components: {} } as ToolInvocationEnrichment, async () => {
      called = true;
      return { decision: "executed" };
    });
    expect(called).toBe(false);

    const enrichment = enrichmentWithPrewarm({ calls: [], maxPrewarmTools: 2 });
    await executePrewarmCalls(invocationInput(), enrichment, async () => {
      called = true;
      return { decision: "executed" };
    });
    expect(called).toBe(false);
    expect(enrichment.components.prewarm.data).toEqual({ calls: [], maxPrewarmTools: 2 });
  });

  it("invokes selected prewarm reads without recursive enrichment and records executed outputs only", async () => {
    const input = invocationInput();
    const enrichment = enrichmentWithPrewarm({
      calls: [
        { toolName: "hub.get_context", idempotencyKey: "prewarm_context", paid: false },
        { toolName: "paid.lookup", idempotencyKey: "prewarm_paid", paid: true }
      ],
      maxPrewarmTools: 2
    });
    const invocations: ToolInvocationInput[] = [];

    await executePrewarmCalls(input, enrichment, async (prewarmInput) => {
      invocations.push(prewarmInput);
      return prewarmInput.toolName === "hub.get_context"
        ? ({ decision: "executed", output: { warmed: true } } as Pick<EnrichedToolInvocationResult, "decision" | "output">)
        : ({ decision: "needs_approval", output: { shouldNotPersist: true } } as Pick<EnrichedToolInvocationResult, "decision" | "output">);
    });

    expect(invocations).toEqual([
      expect.objectContaining({
        store: input.store,
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        surface: "codex",
        sessionId: "session_test",
        toolName: "hub.get_context",
        idempotencyKey: "prewarm_context",
        enrichment: false,
        resolveCredential: input.resolveCredential
      }),
      expect.objectContaining({
        toolName: "paid.lookup",
        idempotencyKey: "prewarm_paid",
        enrichment: false
      })
    ]);
    expect(invocations[0]?.executorBackend).toBeUndefined();
    expect(enrichment.components.prewarm.data).toEqual({
      calls: [
        { toolName: "hub.get_context", idempotencyKey: "prewarm_context", paid: false },
        { toolName: "paid.lookup", idempotencyKey: "prewarm_paid", paid: true }
      ],
      maxPrewarmTools: 2,
      executedResults: [
        { toolName: "hub.get_context", idempotencyKey: "prewarm_context", decision: "executed", output: { warmed: true } },
        { toolName: "paid.lookup", idempotencyKey: "prewarm_paid", decision: "needs_approval" }
      ]
    });
  });
});
