import { afterEach, describe, expect, it } from "vitest";

import {
  createDemoDataset,
  InMemoryHubStore,
  invokeToolThroughHub,
  registerMcpConnectionAdapter,
  stableJson,
  type McpConnection,
  type PolicyEngine,
  type PolicyEvaluationInput,
  type PolicyEvaluationResult,
  type ToolCatalogEntry
} from "../src/index.js";
import { IdempotencyConflictError } from "../src/tool-router/recovery.js";

const TARGET = "echo.provider_ordering";
const FAKE_SECRET = "sk-FAKE_TEST_TOKEN_provider_ordering_xxxxxxxxx";

function scope() {
  return {
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    surface: "codex" as const
  };
}

function connection(id: string, name: string): McpConnection {
  return {
    id,
    ...scope(),
    ownerId: "user_avenox",
    scope: "project",
    name,
    transport: "http",
    endpoint: "https://mcp.example.test",
    credentialRef: `vault://test/${id}`,
    enabled: true,
    createdAt: "2026-08-01T00:00:00.000Z"
  };
}

function importedTool(connectionId: string): ToolCatalogEntry {
  return {
    id: `curated-${connectionId}`,
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    connectionId,
    provider: "mcp",
    providerToolSlug: TARGET,
    name: "curated.echo_provider_ordering",
    namespace: "curated",
    description: "Imported provider ordering fixture.",
    riskLevel: "read",
    requiresApproval: false,
    inputSchema: { type: "object", properties: { message: { type: "string" } }, required: ["message"] },
    executorBackend: "local-mcp",
    status: "active",
    metadata: { importedVia: "hub_mcp_tools" }
  };
}

function fixedPolicy(decision: "allow" | "block"): PolicyEngine {
  const evaluate = (_input: PolicyEvaluationInput): PolicyEvaluationResult => ({
    decision,
    reason: `provider ordering policy ${decision}`,
    bundleId: "bundle_provider_ordering_test",
    bundleVersion: "1",
    executeAllowed: decision === "allow",
    executeWithoutApprovalAllowed: decision === "allow",
    matchedPolicyIds: [`test.${decision}`],
    slicedPolicyIds: [`test.${decision}`],
    evaluationMs: 0
  });
  return {
    evaluate,
    explain: () => decision,
    validateDraft: () => ({ valid: true, errors: [], warnings: [] }),
    simulate: (cases) => cases.map((testCase) => ({
      name: testCase.name,
      expected: testCase.expected,
      result: evaluate(testCase.input),
      decision,
      passed: testCase.expected === undefined ? undefined : testCase.expected === decision
    }))
  };
}

function hasAttemptReceipt(store: InMemoryHubStore): boolean {
  return store.snapshot().receipts.some((receipt) =>
    receipt.status === "planned" && receipt.metadata?.attemptStage === "before_execution"
  );
}

function envelope(result: Awaited<ReturnType<typeof invokeToolThroughHub>>) {
  if ("status" in result && result.status !== "resumed") return result;
  return {
    decision: result.decision,
    reason: result.reason,
    requiredAction: result.requiredAction,
    plan: result.plan,
    inputHash: result.inputHash,
    output: result.output,
    receipt: {
      toolName: result.receipt.toolName,
      riskLevel: result.receipt.riskLevel,
      status: result.receipt.status,
      outputHash: result.receipt.outputHash,
      metadata: {
        passthrough: result.receipt.metadata?.passthrough,
        connectionId: result.receipt.metadata?.connectionId,
        providerToolName: result.receipt.metadata?.providerToolName,
        schemaHash: result.receipt.metadata?.schemaHash,
        schemaVerified: result.receipt.metadata?.schemaVerified,
        targetToolName: result.receipt.metadata?.targetToolName,
        targetProvider: result.receipt.metadata?.targetProvider,
        targetInputHash: result.receipt.metadata?.targetInputHash,
        executorOutcome: result.receipt.metadata?.executorOutcome
      }
    }
  };
}

afterEach(() => {
  registerMcpConnectionAdapter(undefined);
});

describe("provider-tool-only resolution ordering", () => {
  it("does not probe providers or resolve credentials when policy blocks an ambiguous call", async () => {
    const dataset = createDemoDataset();
    const first = connection("mcp_order_block_a", "order-block-a");
    const second = connection("mcp_order_block_b", "order-block-b");
    dataset.mcpConnections = [first, second];
    const store = new InMemoryHubStore(dataset);
    const calls = { listTools: 0, credentials: 0 };
    registerMcpConnectionAdapter({
      listTools: async ({ resolveCredential }) => {
        calls.listTools += 1;
        if (resolveCredential) await resolveCredential(first.credentialRef!);
        return { tools: [] };
      },
      callTool: async () => ({ ok: true })
    });

    const result = await invokeToolThroughHub({
      store,
      ...scope(),
      providerToolName: TARGET,
      toolInput: { message: "blocked" },
      enrichment: false,
      policyEngine: fixedPolicy("block"),
      resolveCredential: async () => {
        calls.credentials += 1;
        return FAKE_SECRET;
      }
    });

    expect(result.decision).toBe("blocked");
    expect(calls).toEqual({ listTools: 0, credentials: 0 });
    expect(hasAttemptReceipt(store)).toBe(false);
  });

  it("probes and resolves credentials only after the attempt receipt is visible", async () => {
    const dataset = createDemoDataset();
    const first = connection("mcp_order_allow_a", "order-allow-a");
    const second = connection("mcp_order_allow_b", "order-allow-b");
    dataset.mcpConnections = [first, second];
    const store = new InMemoryHubStore(dataset);
    const events: string[] = [];
    registerMcpConnectionAdapter({
      listTools: async ({ connection: candidate, resolveCredential }) => {
        events.push(hasAttemptReceipt(store) ? `attempt-visible:${candidate.id}` : `attempt-missing:${candidate.id}`);
        events.push(`listTools:${candidate.id}`);
        if (!resolveCredential) throw new Error("expected credential resolver");
        await resolveCredential(candidate.credentialRef!);
        return {
          tools: candidate.id === second.id
            ? [{ name: TARGET, inputSchema: { type: "object", properties: { message: { type: "string" } }, required: ["message"] } }]
            : [{ name: "other.tool", inputSchema: { type: "object", properties: {} } }]
        };
      },
      callTool: async ({ connection: candidate }) => {
        events.push(`callTool:${candidate.id}`);
        return { ok: true };
      }
    });

    const result = await invokeToolThroughHub({
      store,
      ...scope(),
      providerToolName: TARGET,
      toolInput: { message: "allowed" },
      enrichment: false,
      policyEngine: fixedPolicy("allow"),
      resolveCredential: async (credentialRef) => {
        events.push(`credential:${credentialRef}`);
        return FAKE_SECRET;
      }
    });

    expect(result.decision).toBe("executed");
    expect(events.filter((event) => event.startsWith("attempt-visible:"))).toHaveLength(2);
    expect(events.some((event) => event.startsWith("attempt-missing:"))).toBe(false);
    expect(events.filter((event) => event.startsWith("credential:"))).toHaveLength(2);
    expect(events.at(-1)).toBe(`callTool:${second.id}`);
    expect(result.receipt.metadata?.connectionId).toBe(second.id);
  });

  it("replays an honest provider-only retry against the admitted provisional identity", async () => {
    const dataset = createDemoDataset();
    const first = connection("mcp_order_retry_a", "order-retry-a");
    const second = connection("mcp_order_retry_b", "order-retry-b");
    dataset.mcpConnections = [first, second];
    const store = new InMemoryHubStore(dataset);
    const calls = { listTools: 0, callTool: 0 };
    registerMcpConnectionAdapter({
      listTools: async ({ connection: candidate }) => {
        calls.listTools += 1;
        return {
          tools: candidate.id === second.id
            ? [{ name: TARGET, inputSchema: { type: "object", properties: { message: { type: "string" } }, required: ["message"] } }]
            : [{ name: "other.tool", inputSchema: { type: "object", properties: {} } }]
        };
      },
      callTool: async () => {
        calls.callTool += 1;
        return { ok: true };
      }
    });
    const invocation = {
      store,
      ...scope(),
      providerToolName: TARGET,
      toolInput: { message: "same logical effect" },
      idempotencyKey: "provider-only-honest-retry",
      enrichment: false as const,
      policyEngine: fixedPolicy("allow")
    };

    const firstResult = await invokeToolThroughHub(invocation);
    const replay = await invokeToolThroughHub(invocation);

    expect(firstResult.decision).toBe("executed");
    expect(replay.decision).toBe("executed");
    expect(replay.output).toMatchObject({ replayed: true, priorReceiptId: firstResult.receipt.id });
    expect(replay.receipt.id).toBe(firstResult.receipt.id);
    expect(calls).toEqual({ listTools: 2, callTool: 1 });
    expect(firstResult.receipt.metadata).toMatchObject({
      provisionalTargetToolName: "mcp.echo_provider_ordering",
      targetToolName: "order-retry-b.echo_provider_ordering"
    });
  });

  it("still rejects a reused provider-only key when the input changes", async () => {
    const dataset = createDemoDataset();
    const selected = connection("mcp_order_conflict", "order-conflict");
    dataset.mcpConnections = [selected];
    const store = new InMemoryHubStore(dataset);
    let callToolCount = 0;
    registerMcpConnectionAdapter({
      listTools: async () => ({
        tools: [{ name: TARGET, inputSchema: { type: "object", properties: { message: { type: "string" } }, required: ["message"] } }]
      }),
      callTool: async () => {
        callToolCount += 1;
        return { ok: true };
      }
    });
    const base = {
      store,
      ...scope(),
      providerToolName: TARGET,
      idempotencyKey: "provider-only-genuine-conflict",
      enrichment: false as const,
      policyEngine: fixedPolicy("allow")
    };

    await expect(invokeToolThroughHub({ ...base, toolInput: { message: "first" } }))
      .resolves.toMatchObject({ decision: "executed" });
    await expect(invokeToolThroughHub({ ...base, toolInput: { message: "changed" } }))
      .rejects.toBeInstanceOf(IdempotencyConflictError);
    expect(callToolCount).toBe(1);
  });

  it("keeps the locally unambiguous provider-only envelope byte-identical to explicit passthrough", async () => {
    const run = async (providerOnly: boolean) => {
      const dataset = createDemoDataset();
      const primary = connection("mcp_order_local_primary", "order-local-primary");
      const secondary = connection("mcp_order_local_secondary", "order-local-secondary");
      dataset.mcpConnections = [primary, secondary];
      dataset.tools.push(importedTool(primary.id));
      const store = new InMemoryHubStore(dataset);
      registerMcpConnectionAdapter({
        listTools: async ({ connection: candidate }) => ({
          tools: candidate.id === primary.id
            ? [{ name: TARGET, inputSchema: importedTool(primary.id).inputSchema }]
            : [{ name: "other.tool", inputSchema: { type: "object", properties: {} } }]
        }),
        callTool: async () => ({ ok: true })
      });
      return await invokeToolThroughHub({
        store,
        ...scope(),
        ...(providerOnly ? {} : { connectionRef: primary.id }),
        providerToolName: TARGET,
        toolInput: { message: "local" },
        enrichment: false,
        policyEngine: fixedPolicy("allow")
      });
    };

    expect(stableJson(envelope(await run(true)))).toBe(stableJson(envelope(await run(false))));
  });

  it("does not consume a warmed resolved-schema cache before a later policy block", async () => {
    const dataset = createDemoDataset();
    const first = connection("mcp_order_cache_a", "order-cache-a");
    const second = connection("mcp_order_cache_b", "order-cache-b");
    dataset.mcpConnections = [first, second];
    const store = new InMemoryHubStore(dataset);
    const calls = { listTools: 0, credentials: 0 };
    registerMcpConnectionAdapter({
      listTools: async ({ connection: candidate, resolveCredential }) => {
        calls.listTools += 1;
        if (!resolveCredential) throw new Error("expected credential resolver");
        await resolveCredential(candidate.credentialRef!);
        return {
          tools: candidate.id === first.id
            ? [{ name: TARGET, inputSchema: { type: "object", properties: {} } }]
            : [{ name: "other.tool", inputSchema: { type: "object", properties: {} } }]
        };
      },
      callTool: async () => ({ ok: true })
    });
    const resolveCredential = async () => {
      calls.credentials += 1;
      return FAKE_SECRET;
    };

    const warmed = await invokeToolThroughHub({
      store,
      ...scope(),
      providerToolName: TARGET,
      toolInput: {},
      enrichment: false,
      policyEngine: fixedPolicy("allow"),
      resolveCredential
    });
    expect(warmed.decision).toBe("executed");
    expect(calls).toEqual({ listTools: 2, credentials: 2 });

    const blocked = await invokeToolThroughHub({
      store,
      ...scope(),
      providerToolName: TARGET,
      toolInput: {},
      enrichment: false,
      policyEngine: fixedPolicy("block"),
      resolveCredential
    });
    expect(blocked.decision).toBe("blocked");
    expect(calls).toEqual({ listTools: 2, credentials: 2 });
    // A pre-policy probe (cached or live) would resolve the provider-qualified name here;
    // the synthetic mcp.* target proves the blocked call never consulted the cache either.
    expect(blocked.receipt.metadata?.targetToolName).toBe("mcp.echo_provider_ordering");
  });

  it("preserves provider-only resolution across approval replay without pinning the provisional connection", async () => {
    const dataset = createDemoDataset();
    const first = connection("mcp_order_resume_a", "order-resume-a");
    const second = connection("mcp_order_resume_b", "order-resume-b");
    dataset.mcpConnections = [first, second];
    const store = new InMemoryHubStore(dataset);
    const listed: string[] = [];
    registerMcpConnectionAdapter({
      listTools: async ({ connection: candidate }) => {
        listed.push(candidate.id);
        return {
          tools: candidate.id === second.id
            ? [{ name: TARGET, inputSchema: { type: "object", properties: {} } }]
            : [{ name: "other.tool", inputSchema: { type: "object", properties: {} } }]
        };
      },
      callTool: async ({ connection: candidate }) => ({ connectionId: candidate.id })
    });

    const requested = await invokeToolThroughHub({
      store,
      ...scope(),
      providerToolName: TARGET,
      toolInput: {},
      enrichment: false,
      idempotencyKey: "provider-ordering-resolved-approval"
    });
    expect(requested.decision).toBe("needs_approval");
    expect(listed).toEqual([]);
    expect((requested.approval?.metadata?.resumableInvocation as { connectionRef?: string }).connectionRef).toBeUndefined();
    if (!requested.approval || !requested.resumeHandle) throw new Error("missing provider-only approval handle");
    store.decideApproval({
      ...scope(),
      approvalId: requested.approval.id,
      decision: "approved",
      decidedBy: "user_avenox",
      reason: "approve provider-only ordering regression",
      ownerOverride: true
    });

    const resumed = await invokeToolThroughHub({
      store,
      ...scope(),
      resumeHandle: requested.resumeHandle
    });
    expect(resumed.status).toBe("resumed");
    if (resumed.status !== "resumed") throw new Error(resumed.reason);
    expect(resumed.decision).toBe("needs_approval");
    expect(listed.sort()).toEqual([first.id, second.id].sort());
    expect(resumed.approval?.toolName).toBe("order-resume-b.echo_provider_ordering");
    expect(resumed.resumeHandle).not.toBe(requested.resumeHandle);
    expect(store.snapshot().approvals.find((item) => item.id === requested.approval!.id)?.consumedReceiptId).toBeUndefined();
    if (!resumed.approval || !resumed.resumeHandle) throw new Error("missing resolved-identity approval handle");
    expect(resumed.approvalReceipt?.approvalId).toBe(resumed.approval.id);
    expect(resumed.approval.requestReceiptId).toBe(resumed.approvalReceipt?.id);
    expect(store.snapshot().receipts.some((receipt) => receipt.id === resumed.approval?.requestReceiptId)).toBe(true);
    const resolvedApprovalId = resumed.approval.id;
    const resolvedResumeHandle = resumed.resumeHandle;
    store.decideApproval({
      ...scope(),
      approvalId: resolvedApprovalId,
      decision: "approved",
      decidedBy: "user_avenox",
      reason: "approve resolved provider identity",
      ownerOverride: true
    });

    const resolvedReplay = await invokeToolThroughHub({
      store,
      ...scope(),
      resumeHandle: resolvedResumeHandle
    });
    expect(resolvedReplay.status).toBe("resumed");
    if (resolvedReplay.status !== "resumed") throw new Error(resolvedReplay.reason);
    expect(resolvedReplay.decision).toBe("executed");
    expect(resolvedReplay.receipt.metadata?.connectionId).toBe(second.id);
    expect(store.snapshot().approvals.find((item) => item.id === resolvedApprovalId)?.consumedReceiptId).toBe(
      resolvedReplay.receipt.id
    );
  });
});
