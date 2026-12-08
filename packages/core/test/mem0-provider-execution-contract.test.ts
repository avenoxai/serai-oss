import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  bootstrapMem0Agent, createApprovalPlan, createDemoDataset, createMem0ProviderContractAdapter, createReceipt,
  executeGovernedTool, InMemoryHubStore, invokeToolThroughHub, sha256, type Mem0ProviderAdapter
} from "../src/index.js";

function fixture(configured: boolean, credentialRef = "vault://mem0/default") {
  const dataset = createDemoDataset();
  const actor = dataset.actors.find((item) => item.id === "agent_codex")!;
  const workspaceId = actor.workspaceId;
  const projectId = dataset.projects.find((project) => project.workspaceId === workspaceId)!.id;
  dataset.memoryProviderConnections = [];
  if (configured) {
    const { connection } = bootstrapMem0Agent({
      dataset, workspaceId, projectId, actorId: actor.id,
      credentialRef, mem0UserId: "fixture-user", mem0AppId: "fixture-app"
    });
    dataset.memoryProviderConnections.push(connection);
  }
  const store = new InMemoryHubStore(dataset);
  const source = store.appendReceipt(createReceipt({
    workspaceId, projectId, actorId: actor.id, toolName: "fixture.memory-source",
    riskLevel: "read", status: "executed", input: {}, outputHash: sha256("synthetic evidence")
  }));
  const tool = dataset.tools.find((entry) => entry.name === "hub.offload_memory_to_mem0")!;
  expect(tool).toBeDefined();
  return { dataset, store, workspaceId, projectId, actorId: actor.id, tool,
    surface: "mcp" as const, executorBackend: "direct" as const,
    resolveCredential: async () => "fixture-key",
    toolInput: { namespace: "project.decision", subject: "SP-04 fixture", content: "Use scoped provider contracts.", sourceReceiptIds: [source.id] }
  };
}

describe("SP-04 native provider execution (in-memory; no SQL claims)", () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date("2026-09-22T00:00:00.000Z")); });
  afterEach(() => { vi.useRealTimers(); });
  it.each([undefined, []])("rejects missing source receipt ids before provider dispatch: %s", async (sourceReceiptIds) => {
    const input = fixture(true);
    const adapter = { addAndAwaitAcknowledgement: vi.fn() } as Mem0ProviderAdapter;
    const before = input.store.snapshot();
    const result = await executeGovernedTool({
      ...input,
      toolInput: { ...input.toolInput, sourceReceiptIds },
      mem0Adapter: adapter
    });
    expect(result).toMatchObject({
      outcome: "rejected",
      error: "INVALID_TOOL_INPUT",
      output: { field: "sourceReceiptIds", reason: expect.stringContaining("sourceReceiptIds") }
    });
    expect(adapter.addAndAwaitAcknowledgement).not.toHaveBeenCalled();
    expect(input.store.snapshot().memoryOffloadCandidates).toEqual(before.memoryOffloadCandidates);
  });
  it("missing configuration is definitive no-effect, not a generic retryable connector failure", async () => {
    const input = fixture(false);
    const adapter = { addAndAwaitAcknowledgement: vi.fn() } as Mem0ProviderAdapter;
    const before = input.store.snapshot();
    const result = await executeGovernedTool({ ...input, mem0Adapter: adapter });
    // A workspace that never wired mem0 is a setup gap, not a policy refusal of the input.
    expect(result.outcome).toBe("not_configured");
    expect(result.metadata).toMatchObject({ executorOutcome: "not_configured", rejectionCode: "CREDENTIAL_UNRESOLVED" });
    expect(result.output).toMatchObject({ code: "CREDENTIAL_UNRESOLVED", providerDelivery: "not-sent", retryable: false, doNotRetrySameRoute: true });
    expect(adapter.addAndAwaitAcknowledgement).not.toHaveBeenCalled();
    expect(input.store.snapshot().memoryOffloadCandidates).toEqual(before.memoryOffloadCandidates);
    expect(input.store.snapshot().memories).toEqual(before.memories);
  });
  it("blank resolved credentials never reach the provider or stage a candidate", async () => {
    const input = fixture(true);
    const adapter = { addAndAwaitAcknowledgement: vi.fn() } as Mem0ProviderAdapter;
    const result = await executeGovernedTool({ ...input, resolveCredential: async () => "", mem0Adapter: adapter });
    expect(result.outcome).toBe("not_configured");
    expect(result.output).toMatchObject({ code: "CREDENTIAL_UNRESOLVED" });
    expect(adapter.addAndAwaitAcknowledgement).not.toHaveBeenCalled();
  });

  it("a never-provisioned vault://pending/ credential ref is the same definitive setup gap", async () => {
    // resolveMcpCredentialRef refuses a pending ref with "…the vault entry is still pending." —
    // wording the unresolved/missing classifier did not match, so this pre-dispatch setup gap
    // fell through to adapter_failed, an AMBIGUOUS outcome that holds the approval reservation.
    const input = fixture(true, "vault://pending/mem0/fixture");
    expect(input.store.snapshot().memoryProviderConnections[0]?.credentialRef).toBe("vault://pending/mem0/fixture");
    const adapter = { addAndAwaitAcknowledgement: vi.fn() } as Mem0ProviderAdapter;
    const before = input.store.snapshot();
    const result = await executeGovernedTool({ ...input, mem0Adapter: adapter });
    expect(result.outcome).toBe("not_configured");
    expect(result.output).toMatchObject({ code: "CREDENTIAL_UNRESOLVED", providerDelivery: "not-sent" });
    expect(adapter.addAndAwaitAcknowledgement).not.toHaveBeenCalled();
    expect(input.store.snapshot().memoryOffloadCandidates).toEqual(before.memoryOffloadCandidates);
  });

  it("a mem0 ref bound to ANOTHER workspace is an invalid binding, not a missing credential", async () => {
    // resolveMcpCredentialRef refuses a foreign-workspace mem0 ref without asking any host resolver.
    // Its aggregate message happens to contain "resolver", which the old text match read as a
    // missing credential and told the operator to configure one.
    const input = fixture(true, "vault://mem0/ws_foreign/agent_codex");
    expect(input.store.snapshot().memoryProviderConnections[0]?.credentialRef).toBe("vault://mem0/ws_foreign/agent_codex");
    const adapter = { addAndAwaitAcknowledgement: vi.fn() } as Mem0ProviderAdapter;
    const before = input.store.snapshot();
    const result = await executeGovernedTool({ ...input, mem0Adapter: adapter });
    expect(result.outcome).toBe("not_configured");
    expect(result.output).toMatchObject({ code: "CREDENTIAL_BINDING_INVALID", providerDelivery: "not-sent", doNotRetrySameRoute: true });
    expect(String((result.output as { recovery: string }).recovery)).toMatch(/another workspace/);
    expect(adapter.addAndAwaitAcknowledgement).not.toHaveBeenCalled();
    expect(input.store.snapshot().memoryOffloadCandidates).toEqual(before.memoryOffloadCandidates);
  });

  it("a same-workspace ref no custody source answers is still the CREDENTIAL_UNRESOLVED setup gap", async () => {
    const input = fixture(true, `vault://mem0/${"ws_demo"}/agent_codex`);
    const result = await executeGovernedTool({
      ...input,
      resolveCredential: async () => { throw new Error("no host key"); },
      mem0Adapter: { addAndAwaitAcknowledgement: vi.fn() } as Mem0ProviderAdapter
    });
    expect(result.outcome).toBe("not_configured");
    expect(result.output).toMatchObject({ code: "CREDENTIAL_UNRESOLVED" });
  });

  it("a host without the governed provider adapter is not_configured and never stages a candidate", async () => {
    const input = fixture(true);
    const before = input.store.snapshot();
    const result = await executeGovernedTool({ ...input, mem0Adapter: undefined });
    expect(result.outcome).toBe("not_configured");
    expect(result.error).toBe("TRANSPORT_CAPABILITY_UNAVAILABLE");
    expect(result.output).toMatchObject({
      code: "TRANSPORT_CAPABILITY_UNAVAILABLE", providerDelivery: "not-sent",
      nativeMemoryAccepted: false, retryable: false, doNotRetrySameRoute: true
    });
    expect(input.store.snapshot().memoryOffloadCandidates).toEqual(before.memoryOffloadCandidates);
    expect(input.store.snapshot().memories).toEqual(before.memories);
  });
  for (const reason of ["quota-exceeded", "cancelled"] as const) {
    it(`${reason} stays ambiguous after dispatch, never successful memory`, async () => {
      const input = fixture(true);
      const before = input.store.snapshot().memories;
      const adapter = createMem0ProviderContractAdapter({ requestJson: async (request) => request.method === "POST"
        ? { event_id: "evt-fixture" }
        : reason === "quota-exceeded"
          ? { isError: false, structuredContent: { status: "SUCCEEDED", memory_id: "false-success", error: "Usage quota exceeded" } }
          : { status: "CANCELLED", memory_id: "false-success" }
      });
      const result = await executeGovernedTool({ ...input, mem0Adapter: adapter });
      expect(result.outcome).toBe("adapter_failed");
      expect(result.metadata).toMatchObject({ providerFailure: { reason, delivery: "accepted", storageConfirmed: false, retryable: false } });
      expect(input.store.snapshot().memories).toEqual(before);
      expect(input.store.snapshot().memoryOffloadCandidates.at(-1)?.status).toBe("candidate");
    });
  }
  it("the full router keeps the structured setup payload instead of flattening it to a reason", async () => {
    // The orchestrator replaces a non-executed executor output with a generic {reason, ...}
    // envelope. `code` and `recovery` ARE the result for a setup gap, so they must survive the
    // round trip that the agent actually sees.
    const input = fixture(false);
    const before = input.store.snapshot();
    // hub.offload_memory_to_mem0 is write risk, so the router needs an approved approval first.
    const planned = createApprovalPlan({
      workspaceId: input.workspaceId, projectId: input.projectId, actorId: input.actorId,
      surface: input.surface, toolName: "hub.offload_memory_to_mem0",
      reason: "SP-04 fixture", riskLevel: "write", input: input.toolInput
    });
    planned.approval.status = "approved";
    input.store.appendApproval(planned.approval);
    const result = await invokeToolThroughHub({
      store: input.store,
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId,
      surface: input.surface,
      toolName: "hub.offload_memory_to_mem0",
      toolInput: input.toolInput,
      approvalId: planned.approval.id,
      resolveCredential: input.resolveCredential
    }, { mem0Adapter: { addAndAwaitAcknowledgement: vi.fn() } as Mem0ProviderAdapter });
    expect(result.receipt?.metadata?.executorOutcome).toBe("not_configured");
    // The approval was never spent: nothing dispatched, so it stays reusable.
    expect(input.store.snapshot().approvals.find((item) => item.id === planned.approval.id)?.consumedAt).toBeUndefined();
    expect(result.output).toMatchObject({
      code: "CREDENTIAL_UNRESOLVED",
      providerDelivery: "not-sent",
      retryable: false,
      doNotRetrySameRoute: true,
      recovery: "Configure the scoped provider credential before retrying."
    });
    expect(input.store.snapshot().memoryOffloadCandidates).toEqual(before.memoryOffloadCandidates);
    expect(input.store.snapshot().memories).toEqual(before.memories);
  });

  it.each([
    ["accepted", async (request: { method: string }) => request.method === "POST"
      ? { event_id: "evt-fixture" }
      : { isError: false, structuredContent: { error: "Usage quota exceeded" } }],
    ["unknown", async () => { throw new Error("Usage quota exceeded"); }]
  ] as const)("the router output of a %s-delivery offload failure carries the error's no-retry policy", async (delivery, requestJson) => {
    // The receipt's providerFailure says do-not-retry; the agent-visible output used to be the
    // generic {reason, executorOutcome} envelope, which surfaces as the family default "retry".
    const input = fixture(true);
    const planned = createApprovalPlan({
      workspaceId: input.workspaceId, projectId: input.projectId, actorId: input.actorId,
      surface: input.surface, toolName: "hub.offload_memory_to_mem0",
      reason: "SP-04 fixture", riskLevel: "write", input: input.toolInput
    });
    planned.approval.status = "approved";
    input.store.appendApproval(planned.approval);
    const adapter = createMem0ProviderContractAdapter({ requestJson, delay: async () => {} });
    const result = await invokeToolThroughHub({
      store: input.store, workspaceId: input.workspaceId, projectId: input.projectId, actorId: input.actorId,
      surface: input.surface, toolName: "hub.offload_memory_to_mem0", toolInput: input.toolInput,
      approvalId: planned.approval.id, resolveCredential: input.resolveCredential
    }, { mem0Adapter: adapter });
    expect(result.decision).toBe("failed");
    expect(result.receipt?.metadata?.providerFailure).toMatchObject({ delivery, retryable: false, doNotRetrySameRoute: true });
    expect(result.output).toMatchObject({
      executorOutcome: "adapter_failed",
      retryable: false,
      doNotRetrySameRoute: true,
      providerFailure: { reason: "quota-exceeded", delivery, storageConfirmed: false }
    });
  });

  it("provider acknowledgement creates a reconciliation proposal, not native authority", async () => {
    const input = fixture(true);
    const before = input.store.snapshot().memories;
    const adapter = createMem0ProviderContractAdapter({ requestJson: async (request) => request.method === "POST"
      ? { event_id: "evt-fixture" } : { status: "SUCCEEDED", memory_id: "external-fixture" }
    });
    const result = await executeGovernedTool({ ...input, mem0Adapter: adapter });
    expect(result.outcome).toBe("executed");
    expect(result.output).toMatchObject({ providerDelivery: "acknowledged", nativeMemoryAccepted: false, reconciliationRequired: true });
    expect(input.store.snapshot().memories).toEqual(before);
    expect(input.store.snapshot().memoryOffloadCandidates.at(-1)?.status).toBe("offloaded");
  });
});
