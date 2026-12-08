import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApprovalPlan } from "../src/approvals.js";
import { createDemoDataset } from "../src/fixtures.js";
import { createReceipt } from "../src/receipt.js";
import { InMemoryHubStore, JsonlHubStore, setDatasetHydrationDiagnostics } from "../src/store.js";
import {
  buildToolInvocationEnrichment,
  clearEnrichmentFacetCache,
  defaultToolEnrichmentBudget,
  ENRICHMENT_FACET_CACHE_MAX_ENTRIES,
  getEnrichmentFacetCacheSize,
  recordToolEnrichmentFeedback,
  summarizeEnrichmentEnvelope,
  toolEnrichmentFacets
} from "../src/enrichment.js";
import {
  createBufferingLatencyTracer,
  runWithLatencyTracer
} from "../src/latency/index.js";
import { invokeToolThroughHub } from "../src/tool-router.js";
import type { ToolEnrichmentProviders } from "../src/enrichment.js";
import type { HubDataset, ToolCatalogEntry } from "../src/types.js";

function baseInvocation() {
  return {
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    surface: "codex" as const,
    sessionId: "session_enrichment"
  };
}

function paidReadTool(): ToolCatalogEntry {
  return {
    id: "tool_paid_read",
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    provider: "composio",
    integrationConnectionId: "int_composio",
    providerToolSlug: "PAID_LOOKUP",
    name: "paid.lookup",
    namespace: "paid",
    description: "Paid read lookup used to prove prewarm budget enforcement.",
    riskLevel: "read",
    requiresApproval: false,
    inputSchema: {},
    metadata: { paidPrewarm: true }
  };
}

function destructiveTool(): ToolCatalogEntry {
  return {
    id: "tool_destructive_delete",
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    provider: "native",
    name: "danger.delete_project",
    namespace: "danger",
    description: "Destructive test tool for checkpoint gating.",
    riskLevel: "destructive",
    requiresApproval: false,
    inputSchema: { projectId: "string", attempt: "string?" }
  };
}

describe("buildToolInvocationEnrichment", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-02T00:00:00.000Z"));
    clearEnrichmentFacetCache();
  });

  afterEach(() => {
    clearEnrichmentFacetCache();
    vi.useRealTimers();
  });

  const failureCases = [
    "budget-spent",
    "provider-skipped",
    "provider-omitted",
    "deadline",
    "provider-error"
  ] as const;

  it.each([true, false].flatMap((destructive) =>
    failureCases.map((failure) => ({ destructive, failure }))
  ))("pins checkpoint envelopes for destructive=$destructive, $failure", async ({ destructive, failure }) => {
    const dataset = createDemoDataset();
    const tool = dataset.tools.find((candidate) => candidate.name === "hub.get_context")!;
    expect(tool.riskLevel).toBe("read");
    const data = { marker: "checkpoint payload" };
    const hardLatencyMs = failure === "budget-spent" ? 0 : 50;
    const providers: ToolEnrichmentProviders = Object.fromEntries(
      toolEnrichmentFacets.map((facet) => [facet, () => ({ reason: "Facet available." })])
    );
    let checkpointCalled = false;
    let signal: AbortSignal | undefined;
    providers.checkpoint = (context) => {
      checkpointCalled = true;
      if (failure === "provider-error") throw new Error("checkpoint service unavailable");
      if (failure === "deadline") {
        signal = context.signal;
        return new Promise<never>(() => {});
      }
      return {
        status: failure === "provider-omitted" ? "omitted" : "skipped",
        reason: "checkpoint provider declined to run",
        data
      };
    };

    const pending = buildToolInvocationEnrichment({
      dataset,
      ...baseInvocation(),
      tool,
      toolName: tool.name,
      toolInputHash: "failure-envelope",
      request: { mode: "lean", forceRefresh: true, destructiveChain: destructive, hardLatencyMs },
      providers
    });
    if (failure === "deadline") await vi.advanceTimersByTimeAsync(hardLatencyMs);
    const result = await pending;

    const providerDeclined = failure === "provider-skipped" || failure === "provider-omitted";
    const latencyFailure = failure === "budget-spent" || failure === "deadline";
    const status = destructive ? "blocked" : failure === "provider-skipped" ? "skipped" : "omitted";
    const reason = providerDeclined
      ? destructive
        ? "Destructive checkpoint unavailable: checkpoint provider declined to run"
        : "checkpoint provider declined to run"
      : latencyFailure
        ? destructive
          ? "Destructive checkpoint blocked because enrichment hard latency was exhausted."
          : "Enrichment facet omitted because the hard latency budget was exhausted."
        : destructive
          ? "Destructive checkpoint failed: checkpoint service unavailable"
          : "Enrichment provider failed open: checkpoint service unavailable";
    expect(result.components.checkpoint).toStrictEqual(providerDeclined
      ? {
          facet: "checkpoint", status, reason, data,
          ...(!destructive ? { cache: undefined } : {})
        }
      : { facet: "checkpoint", status, reason });
    const checkpointOmissions = result.omissions.filter((omission) => omission.facet === "checkpoint");
    expect(checkpointOmissions).toStrictEqual(providerDeclined && !destructive ? [] : [{
      facet: "checkpoint",
      code: providerDeclined ? "not_applicable" : latencyFailure ? "hard_latency_exceeded" : "provider_error",
      message: providerDeclined
        ? failure === "provider-skipped"
          ? "Destructive checkpoint facet returned skipped."
          : "Destructive checkpoint facet returned omitted."
        : failure === "budget-spent"
          ? "Hard enrichment latency budget of 0ms was exceeded before checkpoint."
          : failure === "deadline"
            ? "Hard enrichment latency budget of 50ms was exceeded during checkpoint."
            : "checkpoint service unavailable",
      failOpen: !destructive
    }]);
    expect(result.trace.steps.filter((step) => step.facet === "checkpoint")).toStrictEqual([{
      facet: "checkpoint", status, elapsedMs: failure === "deadline" ? 50 : 0, cacheHit: false
    }]);
    expect(result.status).toBe(destructive ? "blocked" : providerDeclined ? "ready" : "degraded");
    expect(checkpointCalled).toBe(failure !== "budget-spent");
    if (failure === "deadline") expect(signal?.aborted).toBe(true);
  });

  it.each([true, false].flatMap((destructive) =>
    [false, true].map((throwsOnSecondConversion) => ({ destructive, throwsOnSecondConversion }))
  ))("coerces a provider error message once for destructive=$destructive, throwsOnSecondConversion=$throwsOnSecondConversion", async ({ destructive, throwsOnSecondConversion }) => {
    const dataset = createDemoDataset();
    const tool = dataset.tools.find((candidate) => candidate.name === "hub.get_context")!;
    expect(tool.riskLevel).toBe("read");
    let conversions = 0;
    const message = {
      toString() {
        conversions += 1;
        if (throwsOnSecondConversion && conversions === 2) throw new Error("Second message conversion must not run.");
        return `provider message conversion ${conversions}`;
      }
    };
    const error = new Error("Original provider error.");
    Object.defineProperty(error, "message", { value: message });
    const providers: ToolEnrichmentProviders = Object.fromEntries(
      toolEnrichmentFacets.map((facet) => [facet, () => ({ reason: "Facet available." })])
    );
    providers.checkpoint = () => { throw error; };

    const result = await buildToolInvocationEnrichment({
      dataset,
      ...baseInvocation(),
      tool,
      toolName: tool.name,
      toolInputHash: "coercible-provider-error",
      request: { mode: "lean", forceRefresh: true, destructiveChain: destructive },
      providers
    });

    expect(conversions).toBe(1);
    expect(result.components.checkpoint).toStrictEqual({
      facet: "checkpoint",
      status: destructive ? "blocked" : "omitted",
      reason: destructive
        ? "Destructive checkpoint failed: provider message conversion 1"
        : "Enrichment provider failed open: provider message conversion 1"
    });
    // The omission message is the converted, redacted string (it used to be the raw thrown
    // `message` object itself): one conversion feeds both the omission and the facet reason.
    expect(result.omissions).toStrictEqual([{
      facet: "checkpoint", code: "provider_error", message: "provider message conversion 1", failOpen: !destructive
    }]);
    expect(typeof result.omissions[0]!.message).toBe("string");
    expect(result.trace.steps.filter((step) => step.facet === "checkpoint")).toStrictEqual([{
      facet: "checkpoint", status: destructive ? "blocked" : "omitted", elapsedMs: 0, cacheHit: false
    }]);
    expect(result.status).toBe(destructive ? "blocked" : "degraded");
    expect(conversions).toBe(1);
  });

  it("redacts provider-returned diagnostics without changing provider data", async () => {
    const dataset = createDemoDataset();
    const tool = dataset.tools.find((candidate) => candidate.name === "hub.get_context")!;
    const secret = ["sk", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("-");
    const providerData = {
      reason: `data remains raw at /home/second-account/private and ${secret}`,
      nested: { path: "/Users/third-account/private" }
    };
    const providers: ToolEnrichmentProviders = Object.fromEntries(
      toolEnrichmentFacets.map((facet) => [facet, () => ({ reason: "Facet available." })])
    );
    providers.context = () => ({
      status: "omitted",
      reason: `provider declined at /home/hostile-account/private with ${secret}`,
      data: providerData,
      omissions: [{
        facet: "context",
        code: "not_applicable",
        message: `provider omission at /Users/other-account/private with ${secret}`,
        failOpen: true
      }]
    });

    const result = await buildToolInvocationEnrichment({
      dataset,
      ...baseInvocation(),
      tool,
      toolName: tool.name,
      toolInputHash: "returned-provider-diagnostics",
      request: { mode: "lean", forceRefresh: true },
      providers
    });

    expect(result.components.context).toMatchObject({
      status: "omitted",
      reason: "provider declined at [redacted-path] with [REDACTED:openai-key]",
      data: providerData
    });
    expect(result.omissions).toContainEqual({
      facet: "context",
      code: "not_applicable",
      message: "provider omission at [redacted-path] with [REDACTED:openai-key]",
      failOpen: true
    });
  });

  it("uses the static fallback for empty provider-returned diagnostics", async () => {
    const dataset = createDemoDataset();
    const tool = dataset.tools.find((candidate) => candidate.name === "hub.get_context")!;
    const providers: ToolEnrichmentProviders = Object.fromEntries(
      toolEnrichmentFacets.map((facet) => [facet, () => ({ reason: "Facet available." })])
    );
    providers.context = () => ({
      status: "omitted",
      reason: "   ",
      omissions: [{ facet: "context", code: "not_applicable", message: "\n\t", failOpen: true }]
    });

    const result = await buildToolInvocationEnrichment({
      dataset,
      ...baseInvocation(),
      tool,
      toolName: tool.name,
      toolInputHash: "empty-returned-provider-diagnostics",
      request: { mode: "lean", forceRefresh: true },
      providers
    });

    expect(result.components.context.reason).toBe("no error detail available");
    expect(result.omissions[0]?.message).toBe("no error detail available");
  });

  it.each(["skipped", "omitted"] as const)(
    "redacts a destructive checkpoint provider's returned %s reason inside the blocked envelope",
    async (status) => {
      const dataset = createDemoDataset();
      const tool = dataset.tools.find((candidate) => candidate.name === "hub.get_context")!;
      const secret = ["sk", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("-");
      const providers: ToolEnrichmentProviders = Object.fromEntries(
        toolEnrichmentFacets.map((facet) => [facet, () => ({ reason: "Facet available." })])
      );
      providers.checkpoint = () => ({
        status,
        reason: `snapshot store at /home/hostile-account/checkpoints refused ${secret}`
      });

      const result = await buildToolInvocationEnrichment({
        dataset,
        ...baseInvocation(),
        tool,
        toolName: tool.name,
        toolInputHash: `destructive-returned-${status}`,
        request: { mode: "lean", forceRefresh: true, destructiveChain: true },
        providers
      });

      expect(result.status).toBe("blocked");
      expect(result.components.checkpoint.reason).toBe(
        "Destructive checkpoint unavailable: snapshot store at [redacted-path] refused [REDACTED:openai-key]"
      );
      expect(JSON.stringify(result)).not.toContain("hostile-account");
      expect(JSON.stringify(result)).not.toContain(secret);
    }
  );

  const nonCheckpointFailureCases = [
    {
      facet: "context", precedingFacet: "skill",
      budgetOmittedFacets: ["context", "prewarm", "pattern", "approver", "tone", "provenance"]
    },
    {
      facet: "pattern", precedingFacet: "checkpoint",
      budgetOmittedFacets: ["pattern", "approver", "tone", "provenance"]
    }
  ] as const;

  it.each(nonCheckpointFailureCases.flatMap((scenario) =>
    (["provider-error", "budget-spent", "deadline"] as const).map((failure) => ({ ...scenario, failure }))
  ))("fails open for a destructive chain's $facet facet on $failure", async ({ facet, precedingFacet, budgetOmittedFacets, failure }) => {
    const dataset = createDemoDataset();
    const tool = dataset.tools.find((candidate) => candidate.name === "hub.get_context")!;
    expect(tool.riskLevel).toBe("read");
    const providers: ToolEnrichmentProviders = Object.fromEntries(
      toolEnrichmentFacets.map((candidate) => [candidate, () => ({ reason: "Facet available." })])
    );
    const message = `${facet} provider unavailable`;
    if (failure === "provider-error") providers[facet] = () => { throw new Error(message); };
    if (failure === "budget-spent") {
      providers[precedingFacet] = () => {
        vi.advanceTimersByTime(1200);
        return { reason: "Facet available." };
      };
    }
    if (failure === "deadline") providers[facet] = () => new Promise<never>(() => {});

    const pending = buildToolInvocationEnrichment({
      dataset,
      ...baseInvocation(),
      tool,
      toolName: tool.name,
      toolInputHash: "non-checkpoint-failure",
      request: { mode: "lean", forceRefresh: true, destructiveChain: true },
      providers
    });
    if (failure === "deadline") await vi.advanceTimersByTimeAsync(1200);
    const result = await pending;

    expect(result.components[facet]).toStrictEqual({
      facet, status: "omitted",
      reason: failure === "provider-error"
        ? `Enrichment provider failed open: ${message}`
        : "Enrichment facet omitted because the hard latency budget was exhausted."
    });
    expect(result.omissions).toStrictEqual(failure === "provider-error"
      ? [{ facet, code: "provider_error", message, failOpen: true }]
      : budgetOmittedFacets.map((omittedFacet) => ({
          facet: omittedFacet, code: "hard_latency_exceeded", failOpen: true,
          message: failure === "deadline" && omittedFacet === facet
            ? `Hard enrichment latency budget of 1200ms was exceeded during ${omittedFacet}.`
            : `Hard enrichment latency budget of 1200ms was exceeded before ${omittedFacet}.`
        })));
    expect(result.components.checkpoint).toStrictEqual({
      facet: "checkpoint", status: "ready", reason: "Facet available.", data: undefined, cache: undefined
    });
    expect(result.trace.steps.filter((step) => step.facet === facet)).toStrictEqual([{
      facet, status: "omitted", elapsedMs: failure === "deadline" ? 1200 : 0, cacheHit: false
    }]);
    expect(result.status).toBe("degraded");
  });

  it.each(["reason", "data"] as const)("preserves a checkpoint decline before a %s getter failure", async (field) => {
    const providers: ToolEnrichmentProviders = Object.fromEntries(
      toolEnrichmentFacets.map((facet) => [facet, () => ({ reason: "Facet available." })])
    );
    const checkpoint = { status: "skipped" as const, reason: "checkpoint provider declined to run" };
    const message = `checkpoint ${field} getter failed`;
    Object.defineProperty(checkpoint, field, {
      get() {
        throw new Error(message);
      }
    });
    providers.checkpoint = () => checkpoint;

    const result = await buildToolInvocationEnrichment({
      dataset: createDemoDataset(),
      ...baseInvocation(),
      toolName: "hub.get_context",
      toolInputHash: "checkpoint-getter-failure",
      request: { mode: "lean", forceRefresh: true, destructiveChain: true },
      providers
    });

    expect(result.omissions).toStrictEqual([
      {
        facet: "checkpoint", code: "not_applicable", failOpen: false,
        message: "Destructive checkpoint facet returned skipped."
      },
      { facet: "checkpoint", code: "provider_error", message, failOpen: false }
    ]);
    expect(result.components.checkpoint).toStrictEqual({
      facet: "checkpoint", status: "blocked",
      reason: `Destructive checkpoint failed: ${message}`
    });
    expect(result.trace.steps.filter((step) => step.facet === "checkpoint")).toStrictEqual([{
      facet: "checkpoint", status: "blocked", elapsedMs: 0, cacheHit: false
    }]);
    expect(result.status).toBe("blocked");
  });

  it.each([
    { name: "mode-derived floor", hardLatencyMs: undefined, checkpointDeadlineMs: 2500, status: "degraded" },
    { name: "explicit lean deadline", hardLatencyMs: 1200, checkpointDeadlineMs: 1200, status: "blocked" }
  ] as const)("honors the $name for a destructive checkpoint", async ({ hardLatencyMs, checkpointDeadlineMs, status }) => {
    const providers: ToolEnrichmentProviders = Object.fromEntries(
      toolEnrichmentFacets.map((facet) => [facet, () => ({ reason: "Facet available." })])
    );
    providers.skill = () => {
      vi.advanceTimersByTime(1200);
      return { reason: "Slow skill lookup completed." };
    };
    let signal: AbortSignal | undefined;
    providers.checkpoint = (context) => {
      signal = context.signal;
      return new Promise<{ reason: string }>((resolve) => {
        setTimeout(() => resolve({ reason: "Checkpoint available." }), 1299);
      });
    };
    const pending = buildToolInvocationEnrichment({
      dataset: createDemoDataset(),
      ...baseInvocation(),
      toolName: "hub.get_context",
      toolInputHash: "checkpoint-floor",
      request: { mode: "lean", forceRefresh: true, destructiveChain: true, hardLatencyMs },
      providers
    });
    await vi.advanceTimersByTimeAsync(checkpointDeadlineMs - 1200);
    const result = await pending;
    expect(result.budget.hardLatencyMs).toBe(1200);
    expect(result.components.checkpoint).toStrictEqual(hardLatencyMs === undefined
      ? { facet: "checkpoint", status: "ready", reason: "Checkpoint available.", data: undefined, cache: undefined }
      : {
          facet: "checkpoint", status: "blocked",
          reason: "Destructive checkpoint blocked because enrichment hard latency was exhausted."
        });
    expect(result.omissions.filter((omission) => omission.facet === "checkpoint")).toStrictEqual(hardLatencyMs === undefined
      ? []
      : [{
          facet: "checkpoint", code: "hard_latency_exceeded", failOpen: false,
          message: "Hard enrichment latency budget of 1200ms was exceeded before checkpoint."
        }]);
    expect(result.trace.steps.find((step) => step.facet === "checkpoint")).toStrictEqual({
      facet: "checkpoint", status: hardLatencyMs === undefined ? "ready" : "blocked",
      elapsedMs: hardLatencyMs === undefined ? 1299 : 0, cacheHit: false
    });
    expect(result.status).toBe(status);
    expect(signal?.aborted).toBe(hardLatencyMs === undefined ? false : undefined);
  });

  it("times out a lean destructive checkpoint at the standard 2500ms floor", async () => {
    const providers: ToolEnrichmentProviders = Object.fromEntries(
      toolEnrichmentFacets.map((facet) => [facet, () => ({ reason: "Facet available." })])
    );
    providers.skill = () => {
      vi.advanceTimersByTime(1200);
      return { reason: "Slow skill lookup completed." };
    };
    let signal: AbortSignal | undefined;
    providers.checkpoint = (context) => {
      signal = context.signal;
      return new Promise<never>(() => {});
    };
    let completed = false;
    const pending = buildToolInvocationEnrichment({
      dataset: createDemoDataset(),
      ...baseInvocation(),
      toolName: "hub.get_context",
      toolInputHash: "checkpoint-floor-deadline",
      request: { mode: "lean", forceRefresh: true, destructiveChain: true },
      providers
    }).then((result) => {
      completed = true;
      return result;
    });
    await vi.advanceTimersByTimeAsync(1299);
    expect(completed).toBe(false);
    expect(signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const result = await pending;
    expect(result.components.checkpoint).toStrictEqual({
      facet: "checkpoint", status: "blocked",
      reason: "Destructive checkpoint blocked because enrichment hard latency was exhausted."
    });
    expect(result.omissions.filter((omission) => omission.facet === "checkpoint")).toStrictEqual([{
      facet: "checkpoint", code: "hard_latency_exceeded", failOpen: false,
      message: "Hard enrichment latency budget of 2500ms was exceeded during checkpoint."
    }]);
    expect(result.trace.steps.find((step) => step.facet === "checkpoint")).toStrictEqual({
      facet: "checkpoint", status: "blocked", elapsedMs: 1300, cacheHit: false
    });
    expect(result.status).toBe("blocked");
    expect(signal?.aborted).toBe(true);
  });
});

describe("hub_invoke_tool enrichment envelope", async () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-02T00:00:00.000Z"));
    clearEnrichmentFacetCache();
  });

  afterEach(() => {
    clearEnrichmentFacetCache();
    vi.useRealTimers();
  });

  it("returns a skipped envelope when enrichment is false", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const result = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "hub.get_context",
      toolInput: { task: "baseline call" },
      enrichment: false
    });

    expect(result.decision).toBe("executed");
    expect(result.enrichment.status).toBe("skipped");
    expect(result.enrichment.requested).toBe(false);
    expect(Object.values(result.enrichment.components).every((component) => component.status === "skipped")).toBe(true);
    expect(result.receipt.metadata?.enrichmentTraceId).toBeUndefined();
  });

  it("keeps enrichment off the invocation response path unless a mode is explicit", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const result = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "hub.get_context",
      toolInput: { task: "default mode call" },
      enrichment: { forceRefresh: true }
    });

    expect(result.decision).toBe("executed");
    expect(result.enrichment.mode).toBe("off");
    expect(result.enrichment.status).toBe("skipped");
    expect(result.enrichment.budget.contextTokenBudget).toBe(0);

    const unspecified = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "hub.get_context",
      toolInput: { task: "fully unspecified enrichment" }
    });
    expect(unspecified.enrichment.mode).toBe("off");
    expect(unspecified.enrichment.status).toBe("skipped");
  });

  it("records requested-enrichment failures without persisting the exception text", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    store.snapshot().resourceVersions.push({
      id: "ver_enrichment_failure",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      resourceKind: "tool",
      resourceId: "tool_context",
      resourceName: "hub.get_context",
      version: 999,
      operation: "update",
      status: "active",
      actorId: "agent_codex",
      sourceReceiptIds: [],
      contentHash: "replaced-by-throwing-getter",
      snapshot: {},
      changeSummary: "Exercise requested-enrichment telemetry failure handling.",
      createdAt: "2026-07-30T00:00:00.000Z"
    });
    const failingVersion = store.snapshot().resourceVersions.at(-1)!;
    Object.defineProperty(failingVersion, "contentHash", {
      get() {
        throw new Error("sensitive enrichment failure sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx");
      }
    });
    const tracer = createBufferingLatencyTracer({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      unitName: "test.enrichment"
    });

    await expect(runWithLatencyTracer(tracer, () => invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "hub.get_context",
      toolInput: { task: "failing explicit enrichment" },
      enrichment: { mode: "lean" }
    }))).rejects.toThrow(/sensitive enrichment failure/i);

    const span = tracer.drain().find((candidate) => candidate.unitName === "tool.enrichment.requested");
    expect(span).toMatchObject({
      status: "error",
      metadata: {
        toolName: "hub.get_context",
        mode: "lean"
      }
    });
    expect(span?.metadata).not.toHaveProperty("error");
    expect(JSON.stringify(span)).not.toContain("FAKE_TEST_TOKEN");
  });

  it("keeps the standard hard-latency floor for an explicitly lean destructive checkpoint", async () => {
    // The lean mode's 1200ms hard budget must not convert enrichment timing into a
    // spurious destructive-chain block: with no explicit hardLatencyMs, the checkpoint
    // facet gets at least the standard (2500ms) deadline even after earlier facets
    // exhausted the lean budget.
    const dataset = createDemoDataset();
    dataset.tools.push(destructiveTool());
    const store = new InMemoryHubStore(dataset);
    const toolInput = { projectId: "proj_serai", attempt: "lean-floor" };
    const approval = createApprovalPlan({
      ...baseInvocation(),
      toolName: "danger.delete_project",
      reason: "approved destructive test",
      riskLevel: "destructive",
      input: toolInput
    });
    approval.approval.status = "approved";
    store.appendApproval(approval.approval);

    const result = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "danger.delete_project",
      toolInput,
      approvalId: approval.approval.id,
      enrichment: { mode: "lean", forceRefresh: true, destructiveChain: true },
      enrichmentProviders: {
        skill: () => {
          // Exhaust the lean (1200ms) budget before the checkpoint facet runs.
          vi.advanceTimersByTime(1250);
          return { reason: "Slow skill lookup completed." };
        }
      }
    });

    expect(result.enrichment.mode).toBe("lean");
    expect(result.enrichment.components.checkpoint.status).toBe("ready");
    expect(result.enrichment.status).not.toBe("blocked");
    // The chain proceeds past the checkpoint gate. (The demo fixture tool has no native
    // executor, so execution itself reports that — what matters here is that the block
    // is NOT the checkpoint facet timing out under the lean budget.)
    expect(result.requiredAction).not.toBe("create_checkpoint");
    expect(result.reason).not.toMatch(/checkpoint/i);
    // Facets between skill and checkpoint were still omitted by the lean budget.
    expect(
      result.enrichment.omissions.some(
        (omission) => omission.facet !== "checkpoint" && omission.code === "hard_latency_exceeded"
      )
    ).toBe(true);
  });

  it("supports off, lean, standard, and deep enrichment modes", async () => {
    const store = new InMemoryHubStore(createDemoDataset());

    const off = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "hub.get_context",
      toolInput: { task: "mode off" },
      enrichment: { mode: "off" }
    });
    expect(off.enrichment.status).toBe("skipped");
    expect(off.enrichment.requested).toBe(false);
    expect(off.enrichment.mode).toBe("off");
    expect(off.enrichment.budget.maxPrewarmTools).toBe(0);

    const lean = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "hub.get_context",
      toolInput: { task: "mode lean" },
      enrichment: { mode: "lean", forceRefresh: true }
    });
    expect(lean.enrichment.status).toBe("ready");
    expect(lean.enrichment.mode).toBe("lean");
    expect(lean.enrichment.budget.contextTokenBudget).toBeLessThan(defaultToolEnrichmentBudget.contextTokenBudget);
    expect(lean.enrichment.budget.maxPrewarmTools).toBe(1);

    const standard = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "hub.get_context",
      toolInput: { task: "mode standard" },
      enrichment: { mode: "standard", forceRefresh: true }
    });
    expect(standard.enrichment.budget).toMatchObject(defaultToolEnrichmentBudget);

    const deep = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "hub.get_context",
      toolInput: { task: "mode deep" },
      enrichment: { mode: "deep", forceRefresh: true }
    });
    expect(deep.enrichment.status).toBe("ready");
    expect(deep.enrichment.mode).toBe("deep");
    expect(deep.enrichment.budget.contextTokenBudget).toBeGreaterThan(defaultToolEnrichmentBudget.contextTokenBudget);
    expect(deep.enrichment.budget.maxPrewarmTools).toBeGreaterThan(defaultToolEnrichmentBudget.maxPrewarmTools);
  });

  it("fails open when pattern, context, and approver providers throw and records omissions", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const result = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "hub.get_context",
      toolInput: { task: "provider errors are advisory only" },
      enrichment: { mode: "lean", forceRefresh: true },
      enrichmentProviders: {
        pattern: () => {
          throw new Error("pattern service unavailable");
        },
        context: () => {
          throw new Error("context prefetch unavailable");
        },
        approver: () => {
          throw new Error("approver service unavailable");
        }
      }
    });

    expect(result.decision).toBe("executed");
    expect(result.enrichment.status).toBe("degraded");
    expect(result.enrichment.components.pattern.status).toBe("omitted");
    expect(result.enrichment.components.context.status).toBe("omitted");
    expect(result.enrichment.components.approver.status).toBe("omitted");
    expect(result.enrichment.omissions.map((omission) => omission.facet)).toEqual(
      expect.arrayContaining(["pattern", "context", "approver"])
    );
    expect(result.enrichment.omissions.every((omission) => omission.failOpen)).toBe(true);
    expect(result.receipt.metadata?.enrichmentTraceId).toBe(result.enrichment.traceId);
  });

  it("omits remaining advisory facets when the hard latency budget is exhausted", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const result = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "hub.get_context",
      toolInput: { task: "hard budget advisory omission" },
      enrichment: { mode: "lean", forceRefresh: true, softLatencyMs: 5, hardLatencyMs: 10 },
      enrichmentProviders: {
        skill: () => {
          vi.advanceTimersByTime(25);
          return { reason: "Slow skill lookup completed." };
        }
      }
    });

    expect(result.decision).toBe("executed");
    expect(result.enrichment.status).toBe("degraded");
    expect(result.enrichment.budgetReport.hardExceeded).toBe(true);
    expect(result.enrichment.components.skill.status).toBe("ready");
    expect(result.enrichment.components.context.status).toBe("omitted");
    expect(result.enrichment.omissions).toContainEqual(
      expect.objectContaining({ facet: "context", code: "hard_latency_exceeded", failOpen: true })
    );
  });

  it("preempts a hung async advisory provider at the hard deadline and aborts its signal", async () => {
    // Regression for the Codex P2: before async support, a slow/hung provider ran to
    // completion regardless of the budget. An async provider must be raced against the
    // wall-clock deadline, abandoned as a fail-open omission, and have its AbortSignal
    // fired so in-flight I/O can cancel.
    const store = new InMemoryHubStore(createDemoDataset());
    let abortObserved = false;
    let pendingTimer: ReturnType<typeof setTimeout> | undefined;

    const pending = invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "hub.get_context",
      toolInput: { task: "async provider preemption" },
      enrichment: { mode: "lean", forceRefresh: true, softLatencyMs: 5, hardLatencyMs: 20 },
      enrichmentProviders: {
        // skill is the first facet, so it receives the full hard budget — the deadline
        // race (not the between-facet check) is what abandons it.
        skill: (ctx) =>
          new Promise((resolve) => {
            pendingTimer = setTimeout(() => resolve({ reason: "slow async skill that should never win" }), 5_000);
            ctx.signal?.addEventListener("abort", () => {
              abortObserved = true;
              if (pendingTimer) clearTimeout(pendingTimer);
            });
          })
      }
    });
    await vi.advanceTimersByTimeAsync(20);
    const result = await pending;

    expect(result.decision).toBe("executed");
    expect(result.enrichment.status).toBe("degraded");
    expect(result.enrichment.components.skill.status).toBe("omitted");
    expect(result.enrichment.omissions).toContainEqual(
      expect.objectContaining({ facet: "skill", code: "hard_latency_exceeded", failOpen: true })
    );
    // The provider's AbortSignal must have fired so a real network call could cancel.
    expect(abortObserved).toBe(true);
    // Once the budget is gone, the remaining advisory facets are omitted too.
    expect(result.enrichment.components.context.status).toBe("omitted");
  });

  it("awaits an async provider that resolves within budget and marks it ready", async () => {
    // Proves async providers are first-class: a promise that settles inside the budget is
    // awaited and integrated, not skipped or treated as a hang.
    const store = new InMemoryHubStore(createDemoDataset());
    const pending = invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "hub.get_context",
      toolInput: { task: "fast async provider" },
      enrichment: { forceRefresh: true, mode: "deep" },
      enrichmentProviders: {
        skill: () =>
          new Promise((resolve) => {
            setTimeout(() => resolve({ reason: "fast async skill resolved", data: { resolvedSkillCount: 1, async: true } }), 5);
          })
      }
    });
    await vi.advanceTimersByTimeAsync(5);
    const result = await pending;

    expect(result.decision).toBe("executed");
    expect(result.enrichment.components.skill.status).toBe("ready");
    expect(result.enrichment.components.skill.reason).toBe("fast async skill resolved");
    expect((result.enrichment.components.skill.data as { async?: boolean }).async).toBe(true);
    expect(
      result.enrichment.omissions.some((omission) => omission.facet === "skill" && omission.code === "hard_latency_exceeded")
    ).toBe(false);
  });

  it("fails a destructive chain CLOSED when an async checkpoint provider is preempted at the deadline", async () => {
    // Security-critical: a hung async destructive checkpoint must block (fail closed),
    // never fail open, when the deadline race abandons it.
    const dataset = createDemoDataset();
    dataset.tools.push(destructiveTool());
    const store = new InMemoryHubStore(dataset);
    let checkpointTimer: ReturnType<typeof setTimeout> | undefined;

    const pending = invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "danger.delete_project",
      toolInput: { projectId: "proj_serai" },
      enrichment: { mode: "lean", forceRefresh: true, destructiveChain: true, softLatencyMs: 20, hardLatencyMs: 80 },
      enrichmentProviders: {
        checkpoint: (ctx) =>
          new Promise((resolve) => {
            checkpointTimer = setTimeout(() => resolve({ reason: "checkpoint that hangs past the deadline" }), 5_000);
            ctx.signal?.addEventListener("abort", () => {
              if (checkpointTimer) clearTimeout(checkpointTimer);
            });
          })
      }
    });
    await vi.advanceTimersByTimeAsync(80);
    const result = await pending;

    expect(result.decision).toBe("blocked");
    expect(result.requiredAction).toBe("create_checkpoint");
    expect(result.receipt.status).toBe("blocked");
    expect(result.enrichment.status).toBe("blocked");
    expect(result.enrichment.components.checkpoint.status).toBe("blocked");
    expect(result.enrichment.omissions).toContainEqual(
      expect.objectContaining({ facet: "checkpoint", code: "hard_latency_exceeded", failOpen: false })
    );
  });

  it("blocks a destructive chain when the checkpoint facet fails", async () => {
    const dataset = createDemoDataset();
    dataset.tools.push(destructiveTool());
    const store = new InMemoryHubStore(dataset);

    const result = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "danger.delete_project",
      toolInput: { projectId: "proj_serai" },
      enrichment: { mode: "lean", forceRefresh: true, destructiveChain: true },
      enrichmentProviders: {
        checkpoint: () => {
          throw new Error("checkpoint write failed");
        }
      }
    });

    expect(result.decision).toBe("blocked");
    expect(result.requiredAction).toBe("create_checkpoint");
    expect(result.receipt.status).toBe("blocked");
    expect(result.enrichment.status).toBe("blocked");
    expect(result.enrichment.components.checkpoint.status).toBe("blocked");
    expect(result.enrichment.omissions).toContainEqual(
      expect.objectContaining({ facet: "checkpoint", code: "provider_error", failOpen: false })
    );
  });

  it("blocks a destructive chain when the checkpoint facet is skipped", async () => {
    const dataset = createDemoDataset();
    dataset.tools.push(destructiveTool());
    const store = new InMemoryHubStore(dataset);
    const toolInput = { projectId: "proj_serai" };
    const approval = createApprovalPlan({
      ...baseInvocation(),
      toolName: "danger.delete_project",
      reason: "approved destructive test",
      riskLevel: "destructive",
      input: toolInput
    });
    approval.approval.status = "approved";
    store.appendApproval(approval.approval);

    const result = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "danger.delete_project",
      toolInput,
      approvalId: approval.approval.id,
      enrichment: { mode: "lean", forceRefresh: true, destructiveChain: true },
      enrichmentProviders: {
        checkpoint: () => ({ status: "skipped", reason: "checkpoint provider declined to run" })
      }
    });

    expect(result.decision).toBe("blocked");
    expect(result.requiredAction).toBe("create_checkpoint");
    expect(result.receipt.status).toBe("blocked");
    expect(result.enrichment.status).toBe("blocked");
    expect(result.enrichment.components.checkpoint.status).toBe("blocked");
    expect(result.enrichment.omissions).toContainEqual(
      expect.objectContaining({ facet: "checkpoint", code: "not_applicable", failOpen: false })
    );
    expect(store.snapshot().approvals.find((item) => item.id === approval.approval.id)?.consumedReceiptId).toBeUndefined();
  });

  it("blocks a destructive chain when the hard latency budget is exhausted before checkpoint", async () => {
    const dataset = createDemoDataset();
    dataset.tools.push(destructiveTool());
    const store = new InMemoryHubStore(dataset);

    const result = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "danger.delete_project",
      toolInput: { projectId: "proj_serai" },
      enrichment: { mode: "lean", forceRefresh: true, destructiveChain: true, softLatencyMs: 5, hardLatencyMs: 10 },
      enrichmentProviders: {
        skill: () => {
          vi.advanceTimersByTime(25);
          return { reason: "Slow skill lookup completed." };
        }
      }
    });

    expect(result.decision).toBe("blocked");
    expect(result.requiredAction).toBe("create_checkpoint");
    expect(result.enrichment.status).toBe("blocked");
    expect(result.enrichment.components.checkpoint.status).toBe("blocked");
    expect(result.enrichment.omissions).toContainEqual(
      expect.objectContaining({ facet: "checkpoint", code: "hard_latency_exceeded", failOpen: false })
    );
  });

  it("blocks a destructive chain when the checkpoint write fails after approval", async () => {
    class FailingCheckpointStore extends InMemoryHubStore {
      override createFeatureCheckpoint(): never {
        throw new Error("checkpoint persistence failed");
      }
    }

    const dataset = createDemoDataset();
    dataset.tools.push(destructiveTool());
    const store = new FailingCheckpointStore(dataset);
    const toolInput = { projectId: "proj_serai" };
    const approval = createApprovalPlan({
      ...baseInvocation(),
      toolName: "danger.delete_project",
      reason: "approved destructive test",
      riskLevel: "destructive",
      input: toolInput
    });
    approval.approval.status = "approved";
    store.appendApproval(approval.approval);

    const result = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "danger.delete_project",
      toolInput,
      approvalId: approval.approval.id,
      enrichment: { mode: "lean", forceRefresh: true, destructiveChain: true }
    });

    expect(result.decision).toBe("blocked");
    expect(result.requiredAction).toBe("create_checkpoint");
    expect(result.receipt.status).toBe("blocked");
    // The caller gets fixed copy; what the store threw is kept on the checkpoint omission only.
    expect(result.reason).toBe("Destructive checkpoint failed: the required checkpoint could not be created.");
    expect(result.reason).not.toMatch(/checkpoint persistence failed/);
    expect(result.enrichment.omissions.find((item) => item.facet === "checkpoint")).toMatchObject({
      code: "provider_error",
      message: expect.stringMatching(/checkpoint persistence failed/),
      failOpen: false
    });
    expect(store.snapshot().approvals.find((item) => item.id === approval.approval.id)?.consumedReceiptId).toBeUndefined();
  });

  it("omits paid prewarm reads unless allowPaidPrewarm and policy budget are present", async () => {
    const dataset = createDemoDataset();
    dataset.tools.push(paidReadTool());
    const store = new InMemoryHubStore(dataset);

    const omitted = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "hub.get_context",
      toolInput: { task: "prewarm budget" },
      enrichment: { mode: "lean", forceRefresh: true, maxPrewarmTools: 20 }
    });

    expect(omitted.enrichment.components.prewarm.status).toBe("ready");
    expect(omitted.enrichment.omissions).toContainEqual(
      expect.objectContaining({ facet: "prewarm", code: "paid_prewarm_disallowed", failOpen: true })
    );
    expect(JSON.stringify(omitted.enrichment.components.prewarm.data)).toContain("paid.lookup");

    const allowed = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "hub.get_context",
      toolInput: { task: "prewarm paid allowed" },
      enrichment: { mode: "lean", forceRefresh: true, maxPrewarmTools: 20, allowPaidPrewarm: true, paidPrewarmBudget: 1 }
    });
    const prewarmData = allowed.enrichment.components.prewarm.data as { calls: Array<{ toolName: string; idempotencyKey: string; paid: boolean }> };
    expect(prewarmData.calls).toContainEqual(
      expect.objectContaining({ toolName: "paid.lookup", paid: true, idempotencyKey: expect.any(String) })
    );
  });

  it("does not reuse paid prewarm cache entries for later calls without paid budget", async () => {
    const dataset = createDemoDataset();
    dataset.tools.push({
      ...paidReadTool(),
      id: "tool_paid_read_cache_guard",
      name: "paid.review_lookup",
      providerToolSlug: "PAID_REVIEW_LOOKUP"
    });
    const store = new InMemoryHubStore(dataset);
    const common = {
      store,
      ...baseInvocation(),
      toolName: "hub.get_context",
      toolInput: { task: "cache paid prewarm policy guard" }
    };

    const allowed = await invokeToolThroughHub({
      ...common,
      enrichment: { mode: "lean", maxPrewarmTools: 20, allowPaidPrewarm: true, paidPrewarmBudget: 1 }
    });
    const allowedData = allowed.enrichment.components.prewarm.data as { calls: Array<{ toolName: string; paid: boolean }> };
    expect(allowedData.calls).toContainEqual(expect.objectContaining({ toolName: "paid.review_lookup", paid: true }));

    const denied = await invokeToolThroughHub({
      ...common,
      enrichment: { mode: "lean" as const, maxPrewarmTools: 20 }
    });
    const deniedData = denied.enrichment.components.prewarm.data as { calls: Array<{ toolName: string; paid: boolean }> };
    expect(deniedData.calls).not.toContainEqual(expect.objectContaining({ toolName: "paid.review_lookup", paid: true }));
    expect(denied.enrichment.omissions).toContainEqual(
      expect.objectContaining({ facet: "prewarm", code: "paid_prewarm_disallowed", failOpen: true })
    );
  });

  it("keeps paid-prewarm omission metadata on denied cache hits", async () => {
    const dataset = createDemoDataset();
    dataset.tools.push({
      ...paidReadTool(),
      id: "tool_paid_read_denied_cache_guard",
      name: "paid.denied_cache_lookup",
      providerToolSlug: "PAID_DENIED_CACHE_LOOKUP"
    });
    const store = new InMemoryHubStore(dataset);
    const common = {
      store,
      ...baseInvocation(),
      toolName: "hub.get_context",
      toolInput: { task: "cache denied paid prewarm policy guard" },
      enrichment: { mode: "lean" as const, maxPrewarmTools: 20 }
    };

    const first = await invokeToolThroughHub(common);
    expect(first.enrichment.status).toBe("degraded");
    expect(first.enrichment.omissions).toContainEqual(
      expect.objectContaining({ facet: "prewarm", code: "paid_prewarm_disallowed", failOpen: true })
    );

    const second = await invokeToolThroughHub(common);
    expect(second.enrichment.components.prewarm.status).toBe("cached");
    expect(second.enrichment.status).toBe("degraded");
    expect(second.enrichment.omissions).toContainEqual(
      expect.objectContaining({ facet: "prewarm", code: "paid_prewarm_disallowed", failOpen: true })
    );
  });

  it.each([
    {
      name: "project-scoped approval to a workspace-scoped invocation",
      invocationPatch: { projectId: undefined }
    },
    {
      name: "workspace-scoped approval to a project-scoped invocation",
      approvalInputPatch: { projectId: undefined }
    },
    {
      name: "another actor's approval",
      approvalPatch: { actorId: "agent_claude_code" }
    },
    {
      name: "another surface's approval",
      approvalPatch: { surface: "claude-code" as const }
    },
    {
      name: "another session's approval",
      approvalPatch: { sessionId: "session_other" }
    },
    {
      name: "a run-bound approval without the matching run context",
      approvalPatch: { runId: "run_other" }
    },
    {
      name: "an expired pending approval",
      approvalPatch: { expiresAt: "2026-05-19T12:00:00.000Z" },
      now: new Date("2026-05-20T12:00:00.000Z")
    }
  ] satisfies Array<{
    name: string;
    approvalInputPatch?: Partial<Parameters<typeof createApprovalPlan>[0]>;
    approvalPatch?: Partial<ReturnType<typeof createApprovalPlan>["approval"]>;
    invocationPatch?: Partial<ReturnType<typeof baseInvocation>>;
    now?: Date;
  }>)("does not surface unusable pending approvals: $name", async ({ approvalInputPatch, approvalPatch, invocationPatch, now }) => {
    const dataset = createDemoDataset();
    const projectApproval = createApprovalPlan({
      ...baseInvocation(),
      toolName: "github.push_branch",
      reason: "project-scoped push approval",
      riskLevel: "write",
      input: { branch: "main" },
      ...approvalInputPatch
    });
    dataset.approvals = [{ ...projectApproval.approval, ...approvalPatch }];
    const invocation = { ...baseInvocation(), ...invocationPatch };

    const result = await buildToolInvocationEnrichment({
      dataset,
      workspaceId: invocation.workspaceId,
      projectId: invocation.projectId,
      actorId: invocation.actorId,
      surface: invocation.surface,
      sessionId: invocation.sessionId,
      toolName: "github.push_branch",
      toolInput: { branch: "main" },
      toolInputHash: "workspace_scope_approval_hash",
      request: { forceRefresh: true, mode: "deep" },
      now
    });
    const approverData = result.components.approver.data as { pendingApprovalId?: string };
    expect(approverData.pendingApprovalId).toBeUndefined();
  });

  it("caches cacheable facets by resource-version head and invalidates after that head changes", async () => {
    const dataset: HubDataset = createDemoDataset();
    clearEnrichmentFacetCache();
    const input = {
      dataset,
      ...baseInvocation(),
      tool: dataset.tools.find((tool) => tool.name === "hub.get_context"),
      toolName: "hub.get_context",
      toolInput: { task: "cache invalidation" },
      toolInputHash: "input_hash_cache_test",
      request: { mode: "lean" as const },
      now: new Date("2026-05-20T12:00:00.000Z")
    };

    const first = await buildToolInvocationEnrichment(input);
    const second = await buildToolInvocationEnrichment({
      ...input,
      now: new Date("2026-05-20T12:00:10.000Z")
    });
    expect(first.components.skill.status).toBe("ready");
    expect(second.components.skill.status).toBe("cached");

    dataset.resourceVersions.push({
      id: "ver_cache_invalidation",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      resourceKind: "tool",
      resourceId: "tool_context",
      resourceName: "hub.get_context",
      version: 99,
      operation: "update",
      status: "active",
      actorId: "agent_codex",
      sourceReceiptIds: ["receipt_context"],
      contentHash: "hash_changed_for_cache_invalidation",
      snapshot: { changed: true },
      changeSummary: "Change resource head to invalidate enrichment cache.",
      createdAt: "2026-05-20T12:00:11.000Z"
    });

    const third = await buildToolInvocationEnrichment({
      ...input,
      now: new Date("2026-05-20T12:00:12.000Z")
    });
    expect(third.components.skill.status).toBe("ready");
    expect(third.cache.resourceVersionHead).not.toBe(second.cache.resourceVersionHead);
  });

  it("bounds the facet cache under many distinct tool inputs", async () => {
    clearEnrichmentFacetCache();
    const dataset: HubDataset = createDemoDataset();
    const base = {
      dataset,
      ...baseInvocation(),
      tool: dataset.tools.find((tool) => tool.name === "hub.get_context"),
      toolName: "hub.get_context",
      request: { mode: "lean" as const },
      now: new Date("2026-05-20T12:00:00.000Z")
    };

    for (let index = 0; index < ENRICHMENT_FACET_CACHE_MAX_ENTRIES + 25; index += 1) {
      await buildToolInvocationEnrichment({
        ...base,
        toolInput: { task: `cache bound ${index}` },
        toolInputHash: `input_hash_bound_${index}`
      });
    }

    expect(getEnrichmentFacetCacheSize()).toBeLessThanOrEqual(ENRICHMENT_FACET_CACHE_MAX_ENTRIES);
  });

  it("prunes expired facet cache entries on later invocations", async () => {
    clearEnrichmentFacetCache();
    const dataset: HubDataset = createDemoDataset();
    const base = {
      dataset,
      ...baseInvocation(),
      tool: dataset.tools.find((tool) => tool.name === "hub.get_context"),
      toolName: "hub.get_context",
      toolInput: { task: "cache expiry" },
      toolInputHash: "input_hash_cache_expiry",
      request: { mode: "lean" as const }
    };

    await buildToolInvocationEnrichment({
      ...base,
      now: new Date("2026-05-20T12:00:00.000Z")
    });
    const warmSize = getEnrichmentFacetCacheSize();
    expect(warmSize).toBeGreaterThan(1);

    await buildToolInvocationEnrichment({
      ...base,
      request: false,
      now: new Date("2026-05-20T12:11:00.000Z")
    });

    expect(getEnrichmentFacetCacheSize()).toBeLessThan(warmSize);
  });

  it("does not use project-scoped receipt heads for workspace-global provenance", async () => {
    clearEnrichmentFacetCache();
    const dataset: HubDataset = createDemoDataset();
    const globalReceipt = createReceipt({
      id: "receipt_global_head",
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      toolName: "hub.global_read",
      riskLevel: "read",
      status: "executed",
      completedAt: "2026-05-20T12:00:00.000Z",
      input: { scope: "global" }
    });
    const projectReceipt = createReceipt({
      id: "receipt_project_b_head",
      workspaceId: "ws_demo",
      projectId: "proj_other",
      actorId: "agent_codex",
      toolName: "hub.project_read",
      riskLevel: "read",
      status: "executed",
      completedAt: "2026-05-20T12:01:00.000Z",
      input: { scope: "project" }
    });
    dataset.receipts = [globalReceipt, projectReceipt];

    const result = await buildToolInvocationEnrichment({
      dataset,
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      surface: "codex",
      sessionId: "session_global_provenance",
      toolName: "hub.get_context",
      toolInput: { task: "global provenance" },
      toolInputHash: "input_hash_global_provenance",
      request: { forceRefresh: true, mode: "lean" },
      now: new Date("2026-05-20T12:02:00.000Z")
    });

    const provenanceData = result.components.provenance.data as {
      receiptLedgerHead?: string;
      receiptCoverage?: { basis: string; complete: boolean };
      receiptLedgerHeadApproximate?: boolean;
    };
    expect(provenanceData.receiptLedgerHead).toBe(globalReceipt.receiptHash);
    expect(provenanceData.receiptLedgerHead).not.toBe(projectReceipt.receiptHash);
    expect(provenanceData.receiptCoverage).toEqual({
      basis: "retained-records",
      complete: true,
      observedSpan: {
        from: globalReceipt.startedAt,
        to: globalReceipt.startedAt
      }
    });
    expect(provenanceData.receiptLedgerHeadApproximate).toBe(false);
  });

  it("marks retained receipt provenance approximate when hydration is windowed", async () => {
    clearEnrichmentFacetCache();
    const dataset = createDemoDataset();
    setDatasetHydrationDiagnostics(dataset, {
      source: "supabase",
      generatedAt: "2026-05-20T12:02:00.000Z",
      degraded: false,
      tables: [{
        table: "tool_call_receipts",
        collection: "receipts",
        status: "windowed",
        returned: dataset.receipts.length,
        window: dataset.receipts.length
      }]
    });

    const result = await buildToolInvocationEnrichment({
      dataset,
      ...baseInvocation(),
      toolName: "hub.get_context",
      toolInput: { task: "retained provenance" },
      toolInputHash: "input_hash_retained_provenance",
      request: { forceRefresh: true, mode: "lean" },
      now: new Date("2026-05-20T12:02:00.000Z")
    });
    const provenance = result.components.provenance;
    const data = provenance.data as {
      receiptCoverage?: { basis: string; complete: boolean };
      receiptLedgerHeadApproximate?: boolean;
    };

    expect(provenance.reason).toContain("receipt history is incomplete");
    expect(data.receiptCoverage).toMatchObject({
      basis: "retained-records",
      complete: false
    });
    expect(data.receiptLedgerHeadApproximate).toBe(true);
  });
});

// P1.B3: the compact wire projection served on allow-path invokes when the caller did not
// explicitly request enrichment. Keeps traceId/status correlation, drops the multi-KB body.
describe("summarizeEnrichmentEnvelope", async () => {
  it("projects status, mode, traceId, per-facet status, and omission codes — nothing heavier", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const result = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "hub.get_context",
      toolInput: { task: "summarize me" },
      enrichment: { mode: "lean", forceRefresh: true }
    });

    const summary = summarizeEnrichmentEnvelope(result.enrichment);
    expect(summary.summarized).toBe(true);
    expect(summary.status).toBe(result.enrichment.status);
    expect(summary.mode).toBe(result.enrichment.mode);
    expect(summary.traceId).toBe(result.enrichment.traceId);
    expect(summary.cacheKey).toBe(result.enrichment.cache.key);
    expect(summary.componentStatus.checkpoint).toBe(result.enrichment.components.checkpoint.status);
    expect(Object.keys(summary.componentStatus).sort()).toEqual(
      Object.keys(result.enrichment.components).sort()
    );
    // The heavy fields must NOT survive the projection.
    expect(summary).not.toHaveProperty("components");
    expect(summary).not.toHaveProperty("trace");
    expect(summary).not.toHaveProperty("budget");
    for (const omission of summary.omissions) {
      expect(Object.keys(omission).sort()).toEqual(["code", "facet"]);
    }
    expect(summary.detailHint).toMatch(/mode.*standard/);
    // The summary is materially smaller than the full envelope.
    expect(JSON.stringify(summary).length).toBeLessThan(JSON.stringify(result.enrichment).length);
  });
});

describe("hub_record_enrichment_feedback", async () => {
  it("creates a trace-linked feedback record and receipt", async () => {
    const result = recordToolEnrichmentFeedback({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      sessionId: "session_enrichment",
      traceId: "trace_feedback",
      component: "context",
      verdict: "useful",
      comment: "context was enough",
      sourceReceiptId: "receipt_context"
    });

    expect(result.feedback.traceId).toBe("trace_feedback");
    expect(result.feedback.component).toBe("context");
    expect(result.receipt.toolName).toBe("hub_record_enrichment_feedback");
    expect(result.receipt.riskLevel).toBe("write");
    expect(result.receipt.metadata).toMatchObject({
      enrichmentTraceId: "trace_feedback",
      enrichmentFeedbackId: result.feedback.id,
      enrichmentComponent: "context",
      verdict: "useful"
    });
  });

  it("persists trace-linked feedback through the JSONL store", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-enrichment-feedback-"));
    const filePath = join(tempDir, "store.jsonl");
    try {
      const first = new JsonlHubStore(createDemoDataset(), filePath);
      const result = recordToolEnrichmentFeedback({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        sessionId: "session_enrichment",
        traceId: "trace_jsonl_feedback",
        component: "prewarm",
        verdict: "missing",
        comment: "paid prewarm was omitted",
        sourceReceiptId: "receipt_context"
      });
      first.appendToolEnrichmentFeedback(result.feedback);
      first.appendReceipt(result.receipt);

      const second = new JsonlHubStore(createDemoDataset(), filePath);
      expect(second.snapshot().toolEnrichmentFeedback).toContainEqual(
        expect.objectContaining({
          id: result.feedback.id,
          traceId: "trace_jsonl_feedback",
          component: "prewarm",
          verdict: "missing"
        })
      );
      expect(second.snapshot().receipts.some((receipt) => receipt.id === result.receipt.id)).toBe(true);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  // P2.A5: usedItems — the retrieval items the agent actually used — ride the feedback
  // record (bounded) and the audit receipt input, feeding the workspace usage aggregates.
  it("carries usedItems on the feedback and the receipt input", () => {
    const result = recordToolEnrichmentFeedback({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      traceId: "trace_used_items",
      verdict: "useful",
      usedItems: [
        { sourceKind: "memories", sourceId: "memory_deploy" },
        { sourceKind: "docs", sourceId: "ctx_adr_0001" }
      ]
    });
    expect(result.feedback.usedItems).toEqual([
      { sourceKind: "memories", sourceId: "memory_deploy" },
      { sourceKind: "docs", sourceId: "ctx_adr_0001" }
    ]);
    // Receipts store hashes, not raw IO: usedItems contribute to the input hash, and the
    // recallable pairs themselves live on the feedback record above.
    expect(result.receipt.inputHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("clamps usedItems to the per-feedback bound and omits the field when empty", () => {
    const flooded = recordToolEnrichmentFeedback({
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      traceId: "trace_flood",
      verdict: "useful",
      usedItems: Array.from({ length: 100 }, (_, index) => ({ sourceKind: "docs" as const, sourceId: `doc_${index}` }))
    });
    expect(flooded.feedback.usedItems).toHaveLength(64);
    const bare = recordToolEnrichmentFeedback({
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      traceId: "trace_bare",
      verdict: "useful",
      usedItems: []
    });
    expect(bare.feedback.usedItems).toBeUndefined();
  });
});

describe("P5.R11 import-graph cycle guard", () => {
  it("enrichment.ts does not import tool-router.ts (prewarm execution lives in the router)", () => {
    const sourcePath = fileURLToPath(new URL("../src/enrichment.ts", import.meta.url));
    const source = readFileSync(sourcePath, "utf8");
    // The planner must stay pure: execution of the prewarm calls is in tool-router.ts, so
    // enrichment.ts must never import the router (that would reintroduce the cycle).
    expect(source).not.toMatch(/from\s+["']\.\/tool-router(\.js)?["']/);
    expect(source).not.toContain("invokeToolThroughHub");
  });
});
