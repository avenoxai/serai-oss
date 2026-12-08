import assert from "node:assert/strict";
import { describe, expect, it, vi } from "vitest";
import { requestMem0Json as cliRequest } from "../../cli/src/mem0-host.js";
import { createMem0ProviderAdapter as cliAdapter } from "../../cli/src/mem0-provider-adapter.js";
import { requestMem0Json as mcpRequest, createMem0ProviderAdapter as mcpAdapter } from "../src/mem0-provider-adapter.js";
import { withMcpFailureEnvelope } from "../src/errors.js";
import {
  bootstrapMem0Agent, createApprovalPlan, createDemoDataset, createMem0ProviderContractAdapter, createReceipt,
  InMemoryHubStore, invokeToolThroughHub, Mem0ProviderError, sha256
} from "@serai/core";

const request = { method: "POST" as const, url: "https://provider.invalid/add", body: { content: "synthetic" } };
async function withFetch<T>(fetcher: typeof fetch, run: () => Promise<T>): Promise<T> {
  const original = globalThis.fetch;
  globalThis.fetch = fetcher;
  try { return await run(); } finally { globalThis.fetch = original; }
}

// Both actual host entrypoints; only the network boundary is replaced. No core/store mocks or HOME.
for (const [surface, send, adapter] of [["cli", cliRequest, cliAdapter], ["mcp", mcpRequest, mcpAdapter]] as const) {
  describe(`SP-04 ${surface} transport`, () => {
    it("classifies HTTP quota, preserves body cause and never retries", async () => {
      let calls = 0;
      await withFetch(async () => { calls += 1; return new Response(JSON.stringify({ error: "Usage quota exceeded" }), { status: 429 }); }, async () => {
        await assert.rejects(send(request, "fixture-key", 1000), (error: unknown) => error instanceof Mem0ProviderError && error.reason === "quota-exceeded");
      });
      assert.equal(calls, 1);
    });
    it("rejects structured errors even under HTTP 200 and isError:false", async () => {
      await withFetch(async () => new Response(JSON.stringify({ isError: false, structuredContent: { error: "Usage quota exceeded", event_id: "evt" } })), async () => {
        await assert.rejects(adapter().addAndAwaitAcknowledgement({ request, credential: "fixture-key" }), (error: unknown) => error instanceof Mem0ProviderError && error.reason === "quota-exceeded");
      });
    });
    it("uses a single POST followed by a GET and returns the confirmed acknowledgement", async () => {
      const methods: string[] = [];
      await withFetch(async (_url, options) => {
        methods.push(String(options?.method));
        assert.equal(options?.redirect, "error");
        return new Response(JSON.stringify(options?.method === "POST"
          ? { event_id: "evt-fixture" }
          : { status: "SUCCEEDED", memory_ids: ["external-fixture"] }));
      }, async () => {
        const ack = await adapter().addAndAwaitAcknowledgement({ request, credential: "fixture-key" });
        assert.deepEqual(ack.externalMemoryIds, ["external-fixture"]);
      });
      assert.deepEqual(methods, ["POST", "GET"]);
    });
    it("cancellation before dispatch makes no request", async () => {
      const controller = new AbortController(); controller.abort("requested");
      let calls = 0;
      await withFetch(async () => { calls += 1; throw new Error("must not dispatch"); }, async () => {
        await assert.rejects(send(request, "fixture-key", 1000, controller.signal), (error: unknown) => error instanceof Mem0ProviderError && error.reason === "cancelled");
      });
      assert.equal(calls, 0);
    });
    it("cancelled delivery cannot become a successful write after a late response", async () => {
      const controller = new AbortController();
      const methods: string[] = [];
      await withFetch(async (_url, options) => {
        methods.push(String(options?.method));
        if (options?.method === "POST") return new Response(JSON.stringify({ event_id: "evt-cancelled" }));
        controller.abort("operator cancelled");
        return new Response(JSON.stringify({ status: "SUCCEEDED", memory_id: "late" }));
      }, async () => {
        await assert.rejects(adapter().addAndAwaitAcknowledgement({ request, credential: "fixture-key", signal: controller.signal }), (error: unknown) =>
          error instanceof Mem0ProviderError && error.reason === "cancelled" && error.delivery === "accepted");
      });
      assert.deepEqual(methods, ["POST", "GET"]);
    });
    it("bounds a JSON body that ignores abort, not only the response headers", async () => {
      vi.useFakeTimers();
      try {
      let bodyStarted = false;
      let signal: AbortSignal | null | undefined;
      await withFetch(async (_url, options) => {
        signal = options?.signal;
        return { ok: true, status: 200, json: () => { bodyStarted = true; return new Promise<never>(() => {}); } } as unknown as Response;
      }, async () => {
        const pending = assert.rejects(send(request, "fixture-key", 100), (error: unknown) => error instanceof Mem0ProviderError && error.reason === "timeout");
        await Promise.resolve();
        assert.equal(bodyStarted, true);
        await vi.advanceTimersByTimeAsync(100);
        await pending;
      });
      assert.equal(signal?.aborted, true);
      } finally { vi.useRealTimers(); }
    });
    it("classifies an aborted body as cancellation, not malformed JSON", async () => {
      await withFetch(async () => ({ ok: true, status: 200, json: async () => { throw new DOMException("aborted", "AbortError"); } } as unknown as Response), async () => {
        await assert.rejects(send(request, "fixture-key", 1000), (error: unknown) => error instanceof Mem0ProviderError && error.reason === "cancelled");
      });
    });
    it("does not expose a non-JSON failure body or raw thrown credentials", async () => {
      await withFetch(async () => new Response("private server details", { status: 503 }), async () => {
        await assert.rejects(send(request, "fixture-key", 1000), (error: unknown) => {
          assert.ok(error instanceof Mem0ProviderError);
          assert.equal(error.reason, "provider-error");
          assert.ok(!error.message.includes("private"));
          return true;
        });
      });
    });
  });
}

describe("SP-04 agent-visible envelope for a failed offload (F31-1)", () => {
  async function failedOffload(requestJson: (request: { method: string }) => Promise<unknown>) {
    const dataset = createDemoDataset();
    const actor = dataset.actors.find((item) => item.id === "agent_codex")!;
    const workspaceId = actor.workspaceId;
    const projectId = dataset.projects.find((project) => project.workspaceId === workspaceId)!.id;
    dataset.memoryProviderConnections = [];
    const { connection } = bootstrapMem0Agent({
      dataset, workspaceId, projectId, actorId: actor.id,
      credentialRef: "vault://mem0/default", mem0UserId: "fixture-user", mem0AppId: "fixture-app"
    });
    dataset.memoryProviderConnections.push(connection);
    const store = new InMemoryHubStore(dataset);
    const source = store.appendReceipt(createReceipt({
      workspaceId, projectId, actorId: actor.id, toolName: "fixture.memory-source",
      riskLevel: "read", status: "executed", input: {}, outputHash: sha256("synthetic evidence")
    }));
    const toolInput = { namespace: "project.decision", subject: "SP-04 fixture", content: "Use scoped provider contracts.", sourceReceiptIds: [source.id] };
    const planned = createApprovalPlan({
      workspaceId, projectId, actorId: actor.id, surface: "mcp", toolName: "hub.offload_memory_to_mem0",
      reason: "SP-04 fixture", riskLevel: "write", input: toolInput
    });
    planned.approval.status = "approved";
    store.appendApproval(planned.approval);
    const result = await invokeToolThroughHub({
      store, workspaceId, projectId, actorId: actor.id, surface: "mcp",
      toolName: "hub.offload_memory_to_mem0", toolInput, approvalId: planned.approval.id,
      resolveCredential: async () => "fixture-key"
    }, { mem0Adapter: createMem0ProviderContractAdapter({ requestJson, delay: async () => {} }) });
    return withMcpFailureEnvelope(structuredClone(result)) as unknown as Record<string, unknown>;
  }

  it.each([
    ["accepted delivery, quota at the event poll", async (request: { method: string }) => request.method === "POST"
      ? { event_id: "evt-fixture" } : { isError: false, structuredContent: { error: "Usage quota exceeded" } }],
    ["accepted delivery, event FAILED", async (request: { method: string }) => request.method === "POST"
      ? { event_id: "evt-fixture" } : { status: "FAILED" }],
    ["unknown delivery, quota at the add", async () => { throw new Error("Usage quota exceeded"); }]
  ] as const)("%s: the envelope forbids a replay instead of saying 'retry the provider call'", async (_label, requestJson) => {
    const envelope = await failedOffload(requestJson);
    expect(envelope.ok).toBe(false);
    expect(envelope.retryable).toBe(false);
    expect(envelope.doNotRetrySameRoute).toBe(true);
    expect(String(envelope.recovery)).not.toMatch(/retry the provider call/i);
    expect(String(envelope.recovery)).toMatch(/do not repeat/i);
  });

  it("never loosens a family default from a provider-shaped output (tightening only)", () => {
    const loose = withMcpFailureEnvelope({
      decision: "blocked",
      output: { executorOutcome: "not_configured", retryable: true, doNotRetrySameRoute: false }
    }) as unknown as Record<string, unknown>;
    expect(loose.code).toBe("CONNECTOR_NOT_CONFIGURED");
    expect(loose.retryable).toBe(false);
    expect(loose.doNotRetrySameRoute).toBe(true);
  });
});

