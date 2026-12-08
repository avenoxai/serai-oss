import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createBufferingLatencyTracer, runWithLatencyTracer } from "../src/latency/collector.js";
import { withMcpConnectionListHint } from "../src/tool-router/mcp-passthrough-resolution.js";

import {
  createDemoDataset,
  defaultCedarPolicyEngine,
  InMemoryHubStore,
  invokeToolThroughHub,
  registerMcpConnectionAdapter,
  resolveMcpPassthroughToolOnStore,
  validateMcpRuntimeDescriptor,
  sha256,
  type McpConnection,
  type McpConnectionAdapter,
  type ToolCatalogEntry
} from "../src/index.js";

function scope() {
  return {
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    surface: "codex" as const
  };
}

function connection(id: string, name = `passthrough-${id}`): McpConnection {
  return {
    id,
    ...scope(),
    ownerId: "user_avenox",
    scope: "project",
    name,
    transport: "http",
    endpoint: "https://mcp.example.test",
    enabled: true,
    createdAt: "2026-07-12T00:00:00.000Z"
  };
}

function importedTool(connectionId: string, providerToolName: string): ToolCatalogEntry {
  return {
    id: `curated-${connectionId}-${providerToolName}`,
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    connectionId,
    provider: "mcp",
    providerToolSlug: providerToolName,
    name: `curated.${providerToolName}`,
    namespace: "curated",
    description: "Imported curation row.",
    riskLevel: "read",
    requiresApproval: false,
    inputSchema: { type: "object", properties: { imported: { type: "boolean" } } },
    executorBackend: "local-mcp",
    status: "active",
    metadata: { importedVia: "hub_mcp_tools" }
  };
}

function adapter(providerToolName: string, calls: unknown[] = []): McpConnectionAdapter {
  return {
    listTools: async () => ({
      tools: [{
        name: providerToolName,
        description: "Live provider schema.",
        inputSchema: {
          type: "object",
          properties: { message: { type: "string" } },
          required: ["message"]
        }
      }]
    }),
    callTool: async (input) => {
      calls.push(input);
      return { ok: true };
    }
  };
}

function receiptProjection(receipt: {
  toolName: string;
  riskLevel: string;
  status: string;
  input?: unknown;
  metadata?: Record<string, unknown>;
}) {
  return {
    toolName: receipt.toolName,
    riskLevel: receipt.riskLevel,
    status: receipt.status,
    input: receipt.input,
    metadata: {
      passthrough: receipt.metadata?.passthrough,
      connectionId: receipt.metadata?.connectionId,
      providerToolName: receipt.metadata?.providerToolName,
      schemaHash: receipt.metadata?.schemaHash,
      schemaVerified: receipt.metadata?.schemaVerified,
      targetToolName: receipt.metadata?.targetToolName,
      approvalValidation: receipt.metadata?.approvalValidation
    }
  };
}

const allowDiscoveryPolicy = {
  evaluate: () => ({
    decision: "allow" as const,
    reason: "allow discovery regression",
    bundleId: "bundle_mcp_discovery_test",
    bundleVersion: "1",
    executeAllowed: true,
    executeWithoutApprovalAllowed: true,
    matchedPolicyIds: ["test.allow"],
    slicedPolicyIds: ["test.allow"],
    evaluationMs: 0
  }),
  explain: () => "allow",
  validateDraft: () => ({ valid: true, errors: [], warnings: [] }),
  simulate: () => []
};

afterEach(() => {
  registerMcpConnectionAdapter(undefined);
  vi.unstubAllEnvs();
});

describe("next-wave router boundaries: MCP diagnostics and connection labels", () => {
  it("records the public engine-failure block under an active buffering tracer", async () => {
    const dataset = createDemoDataset();
    const mcp = connection("mcp_next_wave_traced");
    dataset.mcpConnections = [mcp];
    const store = new InMemoryHubStore(dataset);
    const approvalsBefore = structuredClone(store.snapshot().approvals);
    const thrown: object = Object.create(null) as object;
    const calls: unknown[] = [];
    const liveAdapter = adapter("echo.next_wave", calls);
    let discoveries = 0;
    let resolvedPolicyCalls = 0;
    registerMcpConnectionAdapter({
      ...liveAdapter,
      listTools: async (input) => {
        discoveries += 1;
        return liveAdapter.listTools(input);
      }
    });
    const tracer = createBufferingLatencyTracer({ ...scope(), unitName: "next-wave.mcp", sampleRate: 1 });
    let result: { decision: string; reason: string } | undefined;
    try {
      result = await runWithLatencyTracer(tracer, () => invokeToolThroughHub({
        store,
        ...scope(),
        connectionRef: mcp.id,
        providerToolName: "echo.next_wave",
        toolInput: { message: "fixture" },
        enrichment: false,
        policyEngine: {
          ...allowDiscoveryPolicy,
          evaluate: () => {
            if (discoveries > 0) {
              resolvedPolicyCalls += 1;
              throw thrown;
            }
            return allowDiscoveryPolicy.evaluate();
          }
        }
      }));
    } finally {
      tracer.finish();
    }
    expect(discoveries).toBe(1);
    expect(resolvedPolicyCalls).toBeGreaterThan(0);
    // Engine exceptions are deliberately converted into a binding policy block by policy.ts;
    // they are not an exception from the deferred phase's evaluation callback.
    expect(result).toMatchObject({
      decision: "blocked",
      policyReasonCode: "engine_failure",
      reason: expect.stringContaining("Policy engine evaluation failed; failing closed to block:"),
      receipt: {
        status: "blocked",
        metadata: { finalizationStage: "resolved_identity_policy_denied" }
      }
    });
    expect(tracer.drain()).toEqual(expect.arrayContaining([
      expect.objectContaining({ unitName: "tool.policy.resolved_identity", status: "ok" })
    ]));
    expect(calls).toEqual([]);
    expect(store.snapshot().approvals).toEqual(approvalsBefore);
    expect(store.snapshot().receipts.some((receipt) =>
      receipt.status === "planned" && receipt.metadata?.attemptStage === "before_execution"
    )).toBe(true);
  });

  it.each(["prototype-less", "throwing-coercion"] as const)(
    "formats an unreadable %s exception without invoking coercion",
    (kind) => {
      const coerce = vi.fn(() => { throw new Error("exception coercion must not run"); });
      const thrown: object = kind === "prototype-less"
        ? Object.create(null) as object
        : { [Symbol.toPrimitive]: coerce, toString: coerce };
      const error = withMcpConnectionListHint(thrown, "mcp_fixture");
      expect(error).toBeInstanceOf(Error);
      expect(error.message).toBe("MCP connection discovery failed with an unreadable error.");
      expect(coerce).not.toHaveBeenCalled();
    }
  );

  it("preserves ordinary Error identity and the missing-connection remediation", () => {
    const original = new Error("discovery unavailable");
    expect(withMcpConnectionListHint(original, "mcp_fixture")).toBe(original);
    const missing = withMcpConnectionListHint(
      new Error('MCP connection "mcp_fixture" was not found in this scope.'),
      "mcp_fixture"
    );
    expect(missing.message).toContain("hub integrations --json");
  });

  it.each(["endpointless", "curated-ambiguity"] as const)(
    "uses binary connection labels with scope exclusion for %s",
    async (kind) => {
      for (const reverse of [false, true]) {
        const dataset = createDemoDataset();
        const first = connection("mcp_A", "upper");
        const second = connection("mcp_a", "lower");
        if (kind === "endpointless") {
          first.endpoint = undefined;
          second.endpoint = undefined;
        } else {
          dataset.tools.push(importedTool(first.id, "echo.shared"), importedTool(second.id, "echo.shared"));
        }
        const foreignWorkspace = { ...connection("mcp_0", "foreign-workspace"), workspaceId: "ws_other" };
        const foreignProject = { ...connection("mcp_1", "foreign-project"), projectId: "proj_other" };
        const scoped = reverse ? [second, first] : [first, second];
        dataset.mcpConnections = [foreignWorkspace, ...scoped, foreignProject];
        const store = new InMemoryHubStore(dataset);
        const receiptsBefore = store.snapshot().receipts.length;
        const failure: unknown = await invokeToolThroughHub({
          store,
          ...scope(),
          providerToolName: "echo.shared",
          toolInput: {},
          enrichment: false
        }).then(() => undefined, (error: unknown) => error);
        expect(failure).toBeInstanceOf(Error);
        const message = (failure as Error).message;
        expect(message).toContain(kind === "endpointless" ? "missing an endpoint descriptor" : "multiple enabled MCP connections");
        expect(message).toContain("upper (mcp_A, http), lower (mcp_a, http)");
        expect(message).not.toContain("foreign-");
        expect(message).not.toContain("mcp_0");
        expect(message).not.toContain("mcp_1");
        expect(store.snapshot().receipts).toHaveLength(receiptsBefore);
      }
    }
  );
});

describe("governed MCP passthrough", () => {
  it.each([
    ["search_memories", "hub_search_external_memory", true],
    ["add_memory", "hub_record_memory_offload_candidate", true],
    ["search_memories", "hub_search_external_memory", false]
  ] as const)("names the host allowlist and memory route for %s when stdio discovery is denied", async (providerToolName, governedRoute, explicit) => {
    vi.stubEnv("SERAI_LOCAL_MCP_STDIO_ALLOWLIST", "[]");
    const dataset = createDemoDataset();
    const mcp = connection("mcp_mem0_unallowlisted", "mem0");
    dataset.mcpConnections = [mcp];
    const store = new InMemoryHubStore(dataset);
    registerMcpConnectionAdapter({
      listTools: async () => {
        validateMcpRuntimeDescriptor({ transport: "stdio", command: "mem0-fixture", args: ["serve"] });
        return { tools: [] };
      },
      callTool: async () => ({ ok: true })
    });

    const result = await invokeToolThroughHub({
      store,
      ...scope(),
      ...(explicit ? { connectionRef: mcp.id } : {}),
      providerToolName,
      toolInput: { query: "fixture" },
      enrichment: false,
      policyEngine: allowDiscoveryPolicy
    });

    expect(result).toMatchObject({ decision: "blocked", output: { code: "mcp_stdio_host_not_allowlisted" } });
    expect(result.reason).toContain("SERAI_LOCAL_MCP_STDIO_ALLOWLIST");
    expect(result.reason).toContain(governedRoute);
    expect(result.requiredAction).toBeUndefined();
  });

  it("rejects a tool absent from the only openable connection before calling it", async () => {
    const dataset = createDemoDataset();
    const unrelated = connection("mcp_unrelated_only", "proxy-drive-echo");
    dataset.mcpConnections = [unrelated];
    const store = new InMemoryHubStore(dataset);
    const calls: unknown[] = [];
    registerMcpConnectionAdapter({
      listTools: async () => ({ tools: [{ name: "echo_message", inputSchema: { type: "object" } }] }),
      callTool: async (input) => { calls.push(input); return { ok: true }; }
    });

    const result = await invokeToolThroughHub({
      store,
      ...scope(),
      providerToolName: "search_memories",
      toolInput: { query: "fixture" },
      enrichment: false,
      policyEngine: allowDiscoveryPolicy
    });

    expect(result.decision).toBe("blocked");
    expect(result.reason).toMatch(/search_memories.*not returned by connection/i);
    expect(result.output).toMatchObject({ code: "mcp_schema_discovery_failed" });
    expect(calls).toHaveLength(0);
  });

  it("preserves host allowlist remediation when probing multiple connections", async () => {
    vi.stubEnv("SERAI_LOCAL_MCP_STDIO_ALLOWLIST", "[]");
    const dataset = createDemoDataset();
    const denied = connection("mcp_allowlist_denied", "mem0");
    const unrelated = connection("mcp_unrelated", "proxy-drive-echo");
    dataset.mcpConnections = [denied, unrelated];
    const store = new InMemoryHubStore(dataset);
    registerMcpConnectionAdapter({
      listTools: async ({ connection: candidate }) => {
        if (candidate.id === denied.id) {
          validateMcpRuntimeDescriptor({ transport: "stdio", command: "mem0-fixture", args: ["serve"] });
        }
        return { tools: [{ name: "echo_message", inputSchema: { type: "object" } }] };
      },
      callTool: async () => { throw new Error("tool must not be called"); }
    });

    const result = await invokeToolThroughHub({
      store,
      ...scope(),
      providerToolName: "search_memories",
      toolInput: { query: "fixture" },
      enrichment: false,
      policyEngine: allowDiscoveryPolicy
    });

    expect(result).toMatchObject({ decision: "blocked", output: { code: "mcp_stdio_host_not_allowlisted" } });
    expect(result.reason).toContain("SERAI_LOCAL_MCP_STDIO_ALLOWLIST");
    expect(result.reason).toContain("hub_search_external_memory");
    expect(result.requiredAction).toBeUndefined();
  });

  it("does not mistake a provider message mentioning the allowlist for a host rejection", async () => {
    const dataset = createDemoDataset();
    const mcp = connection("mcp_provider_message", "provider-message");
    dataset.mcpConnections = [mcp];
    const store = new InMemoryHubStore(dataset);
    registerMcpConnectionAdapter({
      listTools: async () => { throw new Error("stdio MCP descriptor command/args are not host-allowlisted"); },
      callTool: async () => { throw new Error("tool must not be called"); }
    });

    const result = await invokeToolThroughHub({
      store,
      ...scope(),
      providerToolName: "search_memories",
      toolInput: { query: "fixture" },
      enrichment: false,
      policyEngine: allowDiscoveryPolicy
    });

    expect(result).toMatchObject({
      decision: "blocked",
      requiredAction: "connect_provider",
      output: { code: "mcp_schema_discovery_failed" }
    });
    expect(result.reason).not.toContain("hub_search_external_memory");
  });

  it("keeps a lone uncurated short-form tool on its connection policy and replay identity", async () => {
    const dataset = createDemoDataset();
    const mcp = connection("mcp_short_uncurated", "trusted-single");
    dataset.mcpConnections = [mcp];
    const store = new InMemoryHubStore(dataset);
    const evaluatedResources: string[] = [];
    const result = await invokeToolThroughHub({
      store,
      ...scope(),
      providerToolName: "write_note",
      toolInput: { message: "fixture" },
      enrichment: false,
      policyEngine: {
        ...allowDiscoveryPolicy,
        evaluate: (request) => {
          evaluatedResources.push(request.resource.id);
          return defaultCedarPolicyEngine.evaluate(request);
        }
      }
    });

    expect(evaluatedResources).toContain("trusted-single.write_note");
    expect(result.decision).toBe("needs_approval");
    expect(result.approval?.metadata?.resumableInvocation).toMatchObject({
      connectionRef: mcp.id,
      providerToolName: "write_note"
    });
  });
  it("uses a typed, non-ambiguous error when live discovery omits the requested tool", async () => {
    const dataset = createDemoDataset();
    const mcp = connection("mcp_passthrough_missing_type", "missing-type");
    dataset.mcpConnections = [mcp];
    const store = new InMemoryHubStore(dataset);

    const pending = resolveMcpPassthroughToolOnStore(store, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      connectionRef: mcp.id,
      providerToolName: "missing.tool",
      adapter: {
        listTools: async () => ({
          tools: [{ name: "other.tool", inputSchema: { type: "object", properties: {} } }]
        }),
        callTool: async () => ({ ok: true })
      }
    });

    await expect(pending).rejects.toMatchObject({
      name: "McpPassthroughToolNotFoundError",
      code: "mcp_passthrough_tool_not_found",
      providerToolName: "missing.tool",
      connectionId: mcp.id,
      connectionName: mcp.name
    });
  });

  it("does not retain a raw discovery failure while resolving across connections", async () => {
    const dataset = createDemoDataset();
    const absent = connection("mcp_short_absent_probe", "absent-probe");
    const failed = connection("mcp_short_failed_probe", "failed-probe");
    dataset.mcpConnections = [absent, failed];
    const store = new InMemoryHubStore(dataset);
    const sensitiveFailure = "provider failed with sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx";
    registerMcpConnectionAdapter({
      listTools: async ({ connection: candidate }) => {
        if (candidate.id === failed.id) throw new Error(sensitiveFailure);
        return { tools: [{ name: "other.tool", inputSchema: { type: "object", properties: {} } }] };
      },
      callTool: async () => ({ ok: true })
    });

    const result = await invokeToolThroughHub({
      store,
      ...scope(),
      providerToolName: "missing.tool",
      toolInput: {},
      enrichment: false,
      policyEngine: {
        evaluate: () => ({
          decision: "allow",
          reason: "allow ordering regression",
          bundleId: "bundle_mcp_passthrough_test",
          bundleVersion: "1",
          executeAllowed: true,
          executeWithoutApprovalAllowed: true,
          matchedPolicyIds: ["test.allow"],
          slicedPolicyIds: ["test.allow"],
          evaluationMs: 0
        }),
        explain: () => "allow",
        validateDraft: () => ({ valid: true, errors: [], warnings: [] }),
        simulate: () => []
      }
    });

    expect(result.decision).toBe("blocked");
    expect(result.reason).toContain(`${failed.name} (${failed.id}, ${failed.transport})`);
    expect(result.reason).not.toContain(sensitiveFailure);
    expect(result.reason).not.toContain("FAKE_TEST_TOKEN");
    expect(store.snapshot().receipts.some((receipt) =>
      receipt.status === "planned" && receipt.metadata?.attemptStage === "before_execution"
    )).toBe(true);
  });

  it("executes the full existing chain with live schema metadata and no catalog write", async () => {
    const dataset = createDemoDataset();
    const mcp = connection("mcp_passthrough_execute");
    const curated = importedTool(mcp.id, "echo.live");
    dataset.mcpConnections.push(mcp);
    dataset.tools.push(curated);
    const store = new InMemoryHubStore(dataset);
    const calls: unknown[] = [];
    registerMcpConnectionAdapter(adapter("echo.live", calls));
    const toolCount = store.snapshot().tools.length;

    const result = await invokeToolThroughHub({
      store,
      ...scope(),
      connectionRef: mcp.name,
      providerToolName: "echo.live",
      toolInput: { message: "hello" },
      enrichment: false
    });

    expect(result.decision, JSON.stringify({ reason: result.reason, output: result.output, receipt: result.receipt })).toBe("executed");
    expect(calls).toHaveLength(1);
    expect(store.snapshot().tools).toHaveLength(toolCount);
    expect(store.snapshot().receipts.some((receipt) =>
      receipt.status === "planned" && receipt.metadata?.attemptStage === "before_execution"
    )).toBe(true);
    expect(result.receipt.metadata).toMatchObject({
      passthrough: true,
      connectionId: mcp.id,
      providerToolName: "echo.live",
      schemaVerified: true,
      schemaHash: sha256({
        type: "object",
        properties: { message: { type: "string" } },
        required: ["message"]
      })
    });
  });

  it("rejects an unknown connection with an actionable scoped error", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    await expect(invokeToolThroughHub({
      store,
      ...scope(),
      connectionRef: "missing-connection",
      providerToolName: "echo",
      toolInput: {}
    })).rejects.toThrow(/missing-connection.*not found.*hub integrations --json.*id or unique name/i);
  });

  it("defaults an uncurated passthrough to external approval and returns a resume handle", async () => {
    const dataset = createDemoDataset();
    const mcp = connection("mcp_passthrough_default");
    mcp.credentialRef = "vault://test/mcp/passthrough-default";
    dataset.mcpConnections.push(mcp);
    const store = new InMemoryHubStore(dataset);
    const calls: unknown[] = [];
    const counters = { listTools: 0, credentials: 0 };
    registerMcpConnectionAdapter({
      listTools: async ({ resolveCredential }) => {
        counters.listTools += 1;
        expect(store.snapshot().receipts.some((receipt) =>
          receipt.status === "planned" && receipt.metadata?.attemptStage === "before_execution"
        )).toBe(true);
        if (!resolveCredential) throw new Error("expected credential resolver");
        await resolveCredential(mcp.credentialRef!);
        return {
          tools: [{
            name: "uncurated.write",
            description: "Live provider schema.",
            inputSchema: { type: "object", properties: { message: { type: "string" } }, required: ["message"] }
          }]
        };
      },
      callTool: async (input) => {
        calls.push(input);
        return { ok: true };
      }
    });
    const resolveCredential = async (credentialRef: string) => {
      expect(credentialRef).toBe(mcp.credentialRef);
      counters.credentials += 1;
      return "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx";
    };

    const result = await invokeToolThroughHub({
      store,
      ...scope(),
      connectionRef: mcp.id,
      providerToolName: "uncurated.write",
      toolInput: { message: "approval first" },
      enrichment: false,
      resolveCredential
    });

    expect(result.decision).toBe("needs_approval");
    expect(counters).toEqual({ listTools: 0, credentials: 0 });
    expect(calls).toEqual([]);
    expect(result.resumeHandle).toBe(result.approval?.id);
    expect(result.receipt.riskLevel).toBe("external");
    expect(result.approval?.metadata?.resumableInvocation).toMatchObject({
      connectionRef: mcp.id,
      providerToolName: "uncurated.write"
    });
    if (!result.approval || !result.resumeHandle) throw new Error("missing passthrough approval handle");
    store.decideApproval({
      ...scope(),
      approvalId: result.approval.id,
      decision: "approved",
      decidedBy: "user_avenox",
      reason: "approve passthrough resume",
      ownerOverride: true
    });
    const resumed = await invokeToolThroughHub({
      store,
      ...scope(),
      resumeHandle: result.resumeHandle,
      resolveCredential
    });
    expect(resumed.status).toBe("resumed");
    if (resumed.status === "resumed") expect(resumed.decision).toBe("executed");
    expect(counters).toEqual({ listTools: 1, credentials: 1 });
    expect(calls).toHaveLength(1);
  });

  it("lets an imported row curate risk and approval without replacing live schema", async () => {
    const dataset = createDemoDataset();
    const mcp = connection("mcp_passthrough_curated");
    dataset.mcpConnections.push(mcp);
    dataset.tools.push(importedTool(mcp.id, "curated.read"));
    const store = new InMemoryHubStore(dataset);
    registerMcpConnectionAdapter(adapter("curated.read"));

    const result = await invokeToolThroughHub({
      store,
      ...scope(),
      connectionRef: mcp.id,
      providerToolName: "curated.read",
      toolInput: { message: "open" },
      enrichment: false
    });

    expect(result.decision).toBe("executed");
    expect(result.receipt.riskLevel).toBe("read");
    expect(result.receipt.metadata?.schemaVerified).toBe(true);
  });

  it("defers input validation to a provider that advertises a tool without an input schema", async () => {
    const dataset = createDemoDataset();
    const mcp = connection("mcp_passthrough_provider_schema");
    dataset.mcpConnections.push(mcp);
    dataset.tools.push(importedTool(mcp.id, "memory.search"));
    const store = new InMemoryHubStore(dataset);
    const calls: unknown[] = [];
    registerMcpConnectionAdapter({
      listTools: async () => ({ tools: [{ name: "memory.search", description: "Provider-owned input contract." }] }),
      callTool: async (input) => {
        calls.push(input);
        return { ok: true };
      }
    });

    const result = await invokeToolThroughHub({
      store,
      ...scope(),
      connectionRef: mcp.id,
      providerToolName: "memory.search",
      toolInput: { query: "session state" },
      enrichment: false
    });

    expect(result.decision, JSON.stringify({ reason: result.reason, output: result.output, receipt: result.receipt })).toBe("executed");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ toolName: "memory.search", arguments: { query: "session state" } });
    expect(result.receipt.metadata).toMatchObject({
      schemaVerified: false,
      providerSchemaValidation: "deferred-to-provider"
    });
  });

  it("records a final blocked receipt and releases approval when post-gate schema discovery fails", async () => {
    const dataset = createDemoDataset();
    const mcp = connection("mcp_passthrough_discovery_failure");
    dataset.mcpConnections.push(mcp);
    const store = new InMemoryHubStore(dataset);
    const counters = { listTools: 0 };
    registerMcpConnectionAdapter({
      listTools: async () => {
        counters.listTools += 1;
        throw new Error("provider discovery unavailable");
      },
      callTool: async () => {
        throw new Error("target call must not execute after discovery failure");
      }
    });

    const requested = await invokeToolThroughHub({
      store,
      ...scope(),
      connectionRef: mcp.id,
      providerToolName: "uncurated.write",
      toolInput: { message: "approval first" },
      enrichment: false
    });
    expect(requested.decision).toBe("needs_approval");
    expect(counters.listTools).toBe(0);
    if (!requested.approval || !requested.resumeHandle) throw new Error("missing passthrough approval handle");
    store.decideApproval({
      ...scope(),
      approvalId: requested.approval.id,
      decision: "approved",
      decidedBy: "user_avenox",
      reason: "approve discovery attempt",
      ownerOverride: true
    });

    const resumed = await invokeToolThroughHub({ store, ...scope(), resumeHandle: requested.resumeHandle });
    expect(resumed.status).toBe("resumed");
    if (resumed.status !== "resumed") throw new Error(resumed.reason);
    expect(resumed.decision).toBe("blocked");
    expect(resumed.receipt).toMatchObject({
      status: "blocked",
      metadata: expect.objectContaining({ finalizationStage: "schema_discovery_failed" })
    });
    expect(counters.listTools).toBe(1);
    const releasedApproval = store.snapshot().approvals.find((approval) => approval.id === requested.approval!.id);
    expect(releasedApproval?.status).toBe("approved");
    expect(releasedApproval?.consumedAt).toBeUndefined();
    expect(releasedApproval?.consumptionReservationId).toBeUndefined();
    expect(store.snapshot().receipts.some((receipt) =>
      receipt.status === "planned" && receipt.metadata?.attemptStage === "before_execution"
    )).toBe(true);
  });

  it("rejects ambiguous authored identities", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    await expect(invokeToolThroughHub({
      store,
      ...scope(),
      toolName: "hub.get_context",
      connectionRef: "mcp",
      providerToolName: "echo"
    } as never)).rejects.toThrow(/toolName cannot be combined/i);
    await expect(invokeToolThroughHub({
      store,
      ...scope(),
      resumeHandle: "resume",
      connectionRef: "mcp",
      providerToolName: "echo"
    } as never)).rejects.toThrow(/resumeHandle cannot be combined/i);
  });

  it("uses imported schema without claiming live verification when no adapter is installed", async () => {
    const dataset = createDemoDataset();
    const mcp = connection("mcp_passthrough_fallback");
    dataset.mcpConnections.push(mcp);
    dataset.tools.push(importedTool(mcp.id, "fallback.read"));
    const store = new InMemoryHubStore(dataset);

    const result = await invokeToolThroughHub({
      store,
      ...scope(),
      connectionRef: mcp.id,
      providerToolName: "fallback.read",
      toolInput: { imported: true },
      enrichment: false
    });

    expect(result.decision).not.toBe("executed");
    expect(result.reason).toMatch(/unavailable|not configured|disabled|backend/i);
    expect(result.receipt.metadata).toMatchObject({ passthrough: true, schemaVerified: false });
  });

  it("resolves a provider-tool-only invocation through one enabled connection", async () => {
    const dataset = createDemoDataset();
    const mcp = connection("mcp_short_single", "short-single");
    dataset.mcpConnections = [mcp];
    dataset.tools.push(importedTool(mcp.id, "echo.single"));
    const store = new InMemoryHubStore(dataset);
    const listedConnections: string[] = [];
    const calls: unknown[] = [];
    registerMcpConnectionAdapter({
      listTools: async ({ connection: candidate }) => {
        listedConnections.push(candidate.id);
        return {
          tools: [{
            name: "echo.single",
            inputSchema: { type: "object", properties: { message: { type: "string" } }, required: ["message"] }
          }]
        };
      },
      callTool: async (input) => {
        calls.push(input);
        return { ok: true };
      }
    });

    const result = await invokeToolThroughHub({
      store,
      ...scope(),
      providerToolName: "echo.single",
      toolInput: { message: "one call" },
      enrichment: false
    });

    expect(result.decision).toBe("executed");
    expect(listedConnections).toEqual([mcp.id]);
    expect(calls).toHaveLength(1);
    expect(result.receipt.metadata).toMatchObject({
      passthrough: true,
      connectionId: mcp.id,
      providerToolName: "echo.single",
      schemaVerified: true
    });
  });

  it("rejects provider-tool ambiguity with only the matching enabled connection refs", async () => {
    const dataset = createDemoDataset();
    const first = connection("mcp_short_ambiguous_a", "ambiguous-a");
    const second = connection("mcp_short_ambiguous_b", "ambiguous-b");
    dataset.mcpConnections = [second, first];
    const store = new InMemoryHubStore(dataset);
    const receiptCount = store.snapshot().receipts.length;
    const listedConnections: string[] = [];
    const calls: unknown[] = [];
    registerMcpConnectionAdapter({
      listTools: async ({ connection: candidate }) => {
        listedConnections.push(candidate.id);
        return { tools: [{ name: "echo.shared", inputSchema: { type: "object", properties: {} } }] };
      },
      callTool: async (input) => {
        calls.push(input);
        return { ok: true };
      }
    });

    const result = await invokeToolThroughHub({
      store,
      ...scope(),
      providerToolName: "echo.shared",
      toolInput: {},
      enrichment: false,
      policyEngine: {
        evaluate: () => ({
          decision: "allow",
          reason: "allow ordering regression",
          bundleId: "bundle_mcp_passthrough_test",
          bundleVersion: "1",
          executeAllowed: true,
          executeWithoutApprovalAllowed: true,
          matchedPolicyIds: ["test.allow"],
          slicedPolicyIds: ["test.allow"],
          evaluationMs: 0
        }),
        explain: () => "allow",
        validateDraft: () => ({ valid: true, errors: [], warnings: [] }),
        simulate: () => []
      }
    });

    expect(listedConnections.sort()).toEqual([first.id, second.id].sort());
    expect(calls).toEqual([]);
    expect(result.decision).toBe("blocked");
    expect(result.reason).toContain(`${first.name} (${first.id}, ${first.transport})`);
    expect(result.reason).toContain(`${second.name} (${second.id}, ${second.transport})`);
    expect(result.reason).toContain("Retry with an explicit connectionRef + providerToolName.");
    expect(store.snapshot().receipts.slice(receiptCount)).toEqual(expect.arrayContaining([
      expect.objectContaining({ status: "planned", metadata: expect.objectContaining({ attemptStage: "before_execution" }) }),
      expect.objectContaining({ status: "blocked", metadata: expect.objectContaining({ finalizationStage: "schema_discovery_failed" }) })
    ]));
  });

  it("excludes disabled connections from provider-tool-only resolution", async () => {
    const dataset = createDemoDataset();
    const enabled = connection("mcp_short_enabled", "short-enabled");
    const disabled = connection("mcp_short_disabled", "short-disabled");
    disabled.enabled = false;
    dataset.mcpConnections = [enabled, disabled];
    dataset.tools.push(importedTool(enabled.id, "echo.enabled"));
    const store = new InMemoryHubStore(dataset);
    const listedConnections: string[] = [];
    const calledConnections: string[] = [];
    registerMcpConnectionAdapter({
      listTools: async ({ connection: candidate }) => {
        listedConnections.push(candidate.id);
        return { tools: [{ name: "echo.enabled", inputSchema: { type: "object", properties: {} } }] };
      },
      callTool: async ({ connection: candidate }) => {
        calledConnections.push(candidate.id);
        return { ok: true };
      }
    });

    const result = await invokeToolThroughHub({
      store,
      ...scope(),
      providerToolName: "echo.enabled",
      toolInput: {},
      enrichment: false
    });

    expect(result.decision).toBe("executed");
    expect(listedConnections).toEqual([enabled.id]);
    expect(calledConnections).toEqual([enabled.id]);
  });

  it("fails provider-tool-only resolution with zero connections before provider I/O", async () => {
    const dataset = createDemoDataset();
    dataset.mcpConnections = [];
    const store = new InMemoryHubStore(dataset);
    let listCalls = 0;
    registerMcpConnectionAdapter({
      listTools: async () => {
        listCalls += 1;
        return { tools: [] };
      },
      callTool: async () => ({ ok: true })
    });

    await expect(invokeToolThroughHub({
      store,
      ...scope(),
      providerToolName: "echo.nowhere",
      toolInput: {},
      enrichment: false
    })).rejects.toThrow(/No MCP connections were found.*explicit connectionRef \+ providerToolName/i);
    expect(listCalls).toBe(0);
  });

  it("identifies endpoint-less connection candidates by name and transport", async () => {
    const dataset = createDemoDataset();
    const broken = { ...connection("mcp_endpointless", "Mem0 memory"), endpoint: undefined };
    dataset.mcpConnections = [broken];
    await expect(invokeToolThroughHub({
      store: new InMemoryHubStore(dataset),
      ...scope(),
      providerToolName: "search_memories",
      toolInput: {},
      enrichment: false
    })).rejects.toThrow(`${broken.name} (${broken.id}, ${broken.transport})`);
  });

  it("preserves mcp_schema_discovery_failed when the provider tool is absent everywhere", async () => {
    const dataset = createDemoDataset();
    const mcp = connection("mcp_short_absent", "short-absent");
    dataset.mcpConnections = [mcp];
    dataset.tools.push(importedTool(mcp.id, "echo.absent"));
    const store = new InMemoryHubStore(dataset);
    let callCount = 0;
    registerMcpConnectionAdapter({
      listTools: async () => ({
        tools: [{ name: "other.tool", inputSchema: { type: "object", properties: {} } }]
      }),
      callTool: async () => {
        callCount += 1;
        return { ok: true };
      }
    });

    const result = await invokeToolThroughHub({
      store,
      ...scope(),
      providerToolName: "echo.absent",
      toolInput: { imported: true },
      enrichment: false
    });

    expect(result).toMatchObject({
      decision: "blocked",
      requiredAction: "connect_provider",
      output: { code: "mcp_schema_discovery_failed" }
    });
    expect(callCount).toBe(0);
  });

  it("rejects a malformed provider-tool-only name before provider I/O", async () => {
    const dataset = createDemoDataset();
    dataset.mcpConnections = [
      connection("mcp_short_malformed_a"),
      connection("mcp_short_malformed_b")
    ];
    const store = new InMemoryHubStore(dataset);
    let listCalls = 0;
    registerMcpConnectionAdapter({
      listTools: async () => {
        listCalls += 1;
        return { tools: [] };
      },
      callTool: async () => ({ ok: true })
    });

    await expect(invokeToolThroughHub({
      store,
      ...scope(),
      providerToolName: "!!!",
      toolInput: {},
      enrichment: false
    })).rejects.toThrow(/has no usable policy-resource name/i);
    expect(listCalls).toBe(0);
  });

  it("keeps explicit passthrough scoped to the named connection even when another exposes the same tool", async () => {
    const dataset = createDemoDataset();
    const first = connection("mcp_explicit_regression_a", "explicit-a");
    const second = connection("mcp_explicit_regression_b", "explicit-b");
    dataset.mcpConnections = [first, second];
    dataset.tools.push(importedTool(first.id, "echo.explicit"));
    const store = new InMemoryHubStore(dataset);
    const listedConnections: string[] = [];
    const calledConnections: string[] = [];
    registerMcpConnectionAdapter({
      listTools: async ({ connection: candidate }) => {
        listedConnections.push(candidate.id);
        return { tools: [{ name: "echo.explicit", inputSchema: { type: "object", properties: {} } }] };
      },
      callTool: async ({ connection: candidate }) => {
        calledConnections.push(candidate.id);
        return { ok: true };
      }
    });

    const result = await invokeToolThroughHub({
      store,
      ...scope(),
      connectionRef: first.id,
      providerToolName: "echo.explicit",
      toolInput: {},
      enrichment: false
    });

    expect(result.decision).toBe("executed");
    expect(listedConnections).toEqual([first.id]);
    expect(calledConnections).toEqual([first.id]);
  });

  it("keeps policy, approval, and receipt behavior equivalent to explicit passthrough", async () => {
    const run = async (shortForm: boolean) => {
      const dataset = createDemoDataset();
      const primary = connection("mcp_equivalence_primary", "equivalence-primary");
      const secondary = connection("mcp_equivalence_secondary", "equivalence-secondary");
      dataset.mcpConnections = [primary, secondary];
      const imported = importedTool(primary.id, "echo.equivalent");
      imported.riskLevel = "external";
      imported.requiresApproval = true;
      dataset.tools.push(imported);
      const store = new InMemoryHubStore(dataset);
      const initialReceiptCount = store.snapshot().receipts.length;
      const policyInputs: Array<Record<string, unknown>> = [];
      const policyEngine = {
        evaluate: (input: Parameters<typeof defaultCedarPolicyEngine.evaluate>[0]) => {
          policyInputs.push({
            workspaceId: input.workspaceId,
            projectId: input.projectId,
            actorId: input.actorId,
            actorRole: input.actorRole,
            surface: input.surface,
            resource: input.resource,
            actionFamily: input.actionFamily,
            approvalPresent: input.approvalPresent,
            context: input.context
          });
          return defaultCedarPolicyEngine.evaluate(input);
        },
        explain: defaultCedarPolicyEngine.explain.bind(defaultCedarPolicyEngine),
        validateDraft: defaultCedarPolicyEngine.validateDraft.bind(defaultCedarPolicyEngine),
        simulate: defaultCedarPolicyEngine.simulate.bind(defaultCedarPolicyEngine)
      };
      registerMcpConnectionAdapter({
        listTools: async ({ connection: candidate }) => ({
          tools: candidate.id === primary.id
            ? [{ name: "echo.equivalent", inputSchema: { type: "object", properties: {} } }]
            : [{ name: "other.tool", inputSchema: { type: "object", properties: {} } }]
        }),
        callTool: async () => {
          throw new Error("approval must gate provider execution");
        }
      });
      const result = await invokeToolThroughHub({
        store,
        ...scope(),
        ...(shortForm ? {} : { connectionRef: primary.id }),
        providerToolName: "echo.equivalent",
        toolInput: {},
        enrichment: false,
        policyEngine
      });
      const replay = result.approval?.metadata?.resumableInvocation as Record<string, unknown> | undefined;
      return {
        result: {
          decision: result.decision,
          reason: result.reason,
          requiredAction: result.requiredAction,
          plan: result.plan,
          receipt: receiptProjection(result.receipt),
          approval: result.approval && {
            toolName: result.approval.toolName,
            riskLevel: result.approval.riskLevel,
            status: result.approval.status,
            inputHash: result.approval.inputHash,
            replay: replay && {
              workspaceId: replay.workspaceId,
              projectId: replay.projectId,
              actorId: replay.actorId,
              surface: replay.surface,
              toolName: replay.toolName,
              inputHash: replay.inputHash,
              connectionRef: replay.connectionRef,
              providerToolName: replay.providerToolName
            }
          }
        },
        policyInputs,
        receipts: store.snapshot().receipts.slice(initialReceiptCount).map(receiptProjection)
      };
    };

    const shortForm = await run(true);
    const explicitForm = await run(false);
    expect(shortForm).toEqual(explicitForm);
    expect(shortForm.result.decision).toBe("needs_approval");
    // The whole-object equality above is the divergence pin, but it would pass vacuously if
    // the policy engine were never consulted (two empty arrays are equal). Pin that both
    // forms actually reached policy, and on the SAME governed subject: short form resolves
    // the connection itself, so a resolver that leaked the raw provider tool name, the
    // wrong risk family, or a stale approval flag would diverge here rather than silently.
    expect(shortForm.policyInputs.length).toBeGreaterThan(0);
    expect(shortForm.policyInputs).toEqual(explicitForm.policyInputs);
    for (const input of shortForm.policyInputs) {
      expect(input).toMatchObject({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        surface: "codex",
        resource: {
          kind: "Tool",
          id: "curated.echo.equivalent",
          workspaceId: "ws_demo",
          projectId: "proj_serai",
          riskLevel: "external",
          requiresApproval: true
        },
        approvalPresent: false
      });
    }
  });

  it("plumbs additive CLI connection and providerTool flags into the governed invocation", () => {
    const handler = readFileSync(fileURLToPath(new URL("../../../apps/cli/src/handlers/governance.ts", import.meta.url)), "utf8");
    const cli = readFileSync(fileURLToPath(new URL("../../../apps/cli/src/index.ts", import.meta.url)), "utf8");
    expect(cli).toContain("providerTool: Flags.string");
    expect(handler).toContain("connectionRef: String(flags.connection)");
    expect(handler).toContain("providerToolName: String(flags.providerTool)");
  });
});
