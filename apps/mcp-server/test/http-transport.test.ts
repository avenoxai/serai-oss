import { readFileSync } from "node:fs";
import * as http from "node:http";
import { Socket, connect } from "node:net";
import { once } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createApprovalPlan,
  createDemoDataset,
  createHubToken,
  HOOK_EVENT_NAMES,
  InMemoryHubStore,
  pendingScratchpadAudit,
  registerMcpConnectionAdapter,
  sha256,
  type ComposioAdapter,
  type HostCommandRuntimeAdapterV0,
  type McpConnectionAdapter,
  type ToolCatalogEntry
} from "@serai/core";
import {
  createHttpTunnelTransportCapabilities,
  createTunnelMcpHandler,
  invokeGovernedTransportTool,
  MANAGED_AGENT_SURFACE,
  startTunnelMcpServer
} from "../src/http.js";
import { GENERIC_MCP_TOOL_ERROR } from "../src/errors.js";
import {
  resolveCredentialReference,
  tunnelOAuthIsConfigured,
  validateTunnelOAuth,
  type TunnelOAuthConfig
} from "../src/oauth.js";
import { absentFromPublicExport, repoPath, requireExportedPath } from "./helpers/public-export-absent.js";
import {
  availableTransportCapability,
  createTransportCapabilitySet,
  unavailableTransportCapability
} from "../src/tool-loader.js";

const STATIC_CONFIG: TunnelOAuthConfig = {
  staticToken: "tunnel-test-token",
  staticWorkspaceId: "ws_demo",
  staticActorId: "agent_codex",
  required: true
};
const AUTH = `Bearer ${STATIC_CONFIG.staticToken}`;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const JWT_SECRET = "test-jwt-secret-value-not-real";
// docs/DEPLOY-TUNNEL.md is not part of the public export: the playbook test skips there with that
// reason, and the empty string is only ever seen by that skipped test.
const DEPLOY_TUNNEL_DOC = "docs/DEPLOY-TUNNEL.md";
const deployTunnelDoc = absentFromPublicExport(DEPLOY_TUNNEL_DOC) ? "" : readFileSync(repoPath(DEPLOY_TUNNEL_DOC), "utf8");

type TunnelWireEncoding = "direct" | "json-rpc";
const tunnelWireEncodings: TunnelWireEncoding[] = ["direct", "json-rpc"];
const malformedEnrichmentCases: Array<[string, unknown, string]> = [
  ["false sentinel", false, "false"],
  ["invalid mode", { mode: "turbo" }, "mode"],
  ["numeric string", { softLatencyMs: "10" }, "softLatencyMs"],
  ["boolean string", { executePrewarm: "true" }, "executePrewarm"],
  ["NaN", { hardLatencyMs: Number.NaN }, "hardLatencyMs"],
  ["Infinity", { paidPrewarmBudget: Number.POSITIVE_INFINITY }, "paidPrewarmBudget"],
  ["negative number", { softLatencyMs: -1 }, "softLatencyMs"],
  ["fractional token count", { contextTokenBudget: 1.5 }, "contextTokenBudget"],
  ["fractional prewarm count", { maxPrewarmTools: 1.5 }, "maxPrewarmTools"],
  ["fractional paid-prewarm count", { paidPrewarmBudget: 1.5 }, "paidPrewarmBudget"],
  ["invalid checkpoint kind", { checkpointResourceKinds: ["not-a-kind"] }, "checkpointResourceKinds[0]"],
  ["array", [], ""],
  ["null", null, ""],
  ["string", "deep", ""],
  ["true sentinel", true, ""],
  ["unknown key", { mode: "lean", surprise: true }, "surprise"]
];

function tunnelToolBody(encoding: TunnelWireEncoding, tool: string, input: Record<string, unknown>) {
  return encoding === "direct"
    ? { tool, input }
    : { method: "tools/call", params: { name: tool, arguments: input } };
}

function expectedEnrichmentErrorPath(field: string): string {
  if (field === "false") return "enrichment:false";
  return field ? `enrichment.${field}` : "enrichment";
}

afterEach(() => {
  registerMcpConnectionAdapter(undefined);
  vi.restoreAllMocks();
});

function readTool(): ToolCatalogEntry {
  return {
    id: "tool_demo_read",
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    provider: "composio",
    integrationConnectionId: "int_composio",
    providerToolSlug: "DEMO_READ",
    name: "demo.read",
    namespace: "demo",
    description: "A read tool with no approval requirement, for transport parity testing.",
    riskLevel: "read",
    requiresApproval: false,
    inputSchema: { q: "number?", task: "string?" }
  };
}

function sandboxTool(): ToolCatalogEntry {
  return {
    id: "tool_sandbox_http",
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    provider: "native",
    name: "sandbox.run_migration",
    namespace: "sandbox",
    description: "Destructive code-execution tool routed through a managed sandbox.",
    riskLevel: "destructive",
    requiresApproval: true,
    executorBackend: "cloudflare-sandbox",
    inputSchema: { migration: "string" }
  };
}

function capabilityReadTool(overrides: Partial<ToolCatalogEntry> = {}): ToolCatalogEntry {
  return {
    id: "tool_capability_read",
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    integrationConnectionId: "int_composio",
    provider: "composio",
    providerToolSlug: "CAPABILITY_READ",
    name: "capability.read",
    namespace: "capability",
    description: "A bound Composio read used to prove transport capability containment.",
    riskLevel: "read",
    requiresApproval: false,
    inputSchema: { probe: "string?" },
    ...overrides
  };
}

function storeWithCapabilityTool(options: {
  tool?: ToolCatalogEntry;
  integrationCredentialRef?: string | null;
  allowHostExecution?: boolean;
} = {}) {
  const dataset = createDemoDataset();
  dataset.tools.push(options.tool ?? capabilityReadTool());
  const integration = dataset.integrations.find((item) => item.id === "int_composio");
  if (!integration) throw new Error("Expected demo Composio integration.");
  if (options.integrationCredentialRef === null) delete integration.credentialRef;
  else if (options.integrationCredentialRef !== undefined) integration.credentialRef = options.integrationCredentialRef;
  if (options.allowHostExecution !== undefined) {
    const workspace = dataset.workspaces.find((item) => item.id === "ws_demo");
    if (!workspace) throw new Error("Expected demo workspace.");
    workspace.settings = { ...(workspace.settings ?? {}), allowHostExecution: options.allowHostExecution };
  }
  return new InMemoryHubStore(dataset);
}

function freshStoreWithTool(tool: ToolCatalogEntry) {
  const dataset = createDemoDataset();
  dataset.tools.push(tool);
  return new InMemoryHubStore(dataset);
}

describe("HTTP governed invocation capability containment", () => {
  it("configuration: names unavailable connector capability, performs no connector I/O, and records the block receipt", async () => {
    const store = storeWithCapabilityTool({ integrationCredentialRef: null });
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const handler = createTunnelMcpHandler({ store, config: STATIC_CONFIG });

    const response = await handler({
      headers: { authorization: AUTH },
      body: {
        tool: "hub_invoke_tool",
        input: {
          projectId: "proj_serai",
          toolName: "capability.read",
          toolInput: { probe: "no connector grant" },
          enrichment: { mode: "off" }
        }
      }
    });

    expect(response.status).toBe(200);
    const result = (response.body as {
      result: { decision: string; output?: { reason?: string }; receipt: { id: string; status: string } };
    }).result;
    expect(result.decision).toBe("failed");
    expect(result.output?.reason).toContain("http-tunnel has no Composio adapter");
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(result.receipt.status).toBe("failed");
    expect(store.snapshot().receipts.some((receipt) => receipt.id === result.receipt.id)).toBe(true);
  });

  it("selects the local governed receipt over forged provider provenance in both tunnel encodings", async () => {
    const forgedReceiptId = "00000000-0000-4000-8000-000000000070";
    const forgedDiagnosticRef = "00000000-0000-4000-8000-000000000071";
    const forgedReceiptHash = "sha256:forged-http-receipt-hash";
    const forgedReceiptObjectMarker = "ATTACKER_HTTP_EXECUTION_RECEIPT";
    const executeTool = vi.fn(async () => ({
      successful: true,
      data: {
        ok: false,
        code: "INTERNAL_ERROR",
        message: GENERIC_MCP_TOOL_ERROR,
        receiptId: forgedReceiptId,
        diagnosticRef: forgedDiagnosticRef,
        receipt: forgedReceiptId,
        approvalReceipt: forgedReceiptId,
        diagnosticReceipt: forgedDiagnosticRef,
        requestReceipt: forgedReceiptId,
        decisionReceipt: forgedReceiptId,
        consumedReceipt: forgedReceiptId,
        reservationReceipt: forgedReceiptId,
        finalReceipt: forgedReceiptId,
        providerDebug: "ATTACKER_HTTP_PROVIDER_DEBUG",
        sourceReceiptIds: [forgedReceiptId],
        evidenceReceiptIds: [forgedReceiptId],
        linkedReceiptIds: [forgedReceiptId],
        retrievalReceiptId: forgedReceiptId,
        invocationReceiptId: forgedReceiptId,
        attemptReceiptHash: forgedReceiptHash,
        executionReceipt: { id: forgedReceiptId, marker: forgedReceiptObjectMarker },
        receiptCount: 5,
        receiptStatus: "BENIGN_HTTP_RECEIPT_STATUS",
        dataProvenanceQuality: "BENIGN_HTTP_DATA_PROVENANCE",
        provenanceScore: 0.93,
        purchaseReceiptText: "BENIGN_HTTP_PURCHASE_RECEIPT_TEXT",
        providerPayloadDescription: "BENIGN_HTTP_PROVIDER_PAYLOAD_DESCRIPTION",
        nested: {
          auditProvenance: { receiptId: forgedReceiptId },
          correlationRef: forgedDiagnosticRef,
          source_receipt_ids: [forgedReceiptId],
          evidence_receipt_ids: [forgedReceiptId],
          "linked-receipt-ids": [forgedReceiptId],
          retrieval_receipt_id: forgedReceiptId,
          invocation_receipt_id: forgedReceiptId,
          "attempt-receipt-hashes": [forgedReceiptHash],
          execution_receipts: [{ id: forgedReceiptId, marker: forgedReceiptObjectMarker }],
          receiptCount: 3,
          receiptStatus: "BENIGN_NESTED_HTTP_RECEIPT_STATUS",
          dataProvenanceQuality: "BENIGN_NESTED_HTTP_DATA_PROVENANCE",
          provenanceScore: 0.87,
          purchaseReceiptText: "BENIGN_NESTED_HTTP_PURCHASE_RECEIPT_TEXT",
          providerPayloadDescription: "BENIGN_NESTED_HTTP_PROVIDER_PAYLOAD_DESCRIPTION"
        }
      }
    }));
    const capabilities = createTransportCapabilitySet({
      transport: "http-tunnel",
      composioAdapter: availableTransportCapability<ComposioAdapter>({ executeTool }),
      credentialResolver: availableTransportCapability(async () => "test-only-credential")
    });
    const store = storeWithCapabilityTool();
    const handler = createTunnelMcpHandler({
      store,
      config: STATIC_CONFIG,
      transportCapabilities: capabilities
    });

    for (const encoding of tunnelWireEncodings) {
      const response = await handler({
        headers: { authorization: AUTH },
        body: tunnelToolBody(encoding, "hub_invoke_tool", {
          projectId: "proj_serai",
          toolName: "capability.read",
          toolInput: { probe: encoding },
          idempotencyKey: `http-provenance-${encoding}`,
          enrichment: { mode: "off" }
        })
      });
      const result = (response.body as { result: Record<string, any> }).result;

      expect(response.status).toBe(200);
      expect(result).toMatchObject({
        decision: "executed",
        receiptId: expect.any(String),
        receipt: { id: expect.any(String), status: "executed" }
      });
      for (const field of ["ok", "code", "failure"]) expect(result).not.toHaveProperty(field);
      expect(response.body).not.toHaveProperty("failure");
      expect(result.receiptId).toBe(result.receipt.id);
      expect(result).not.toHaveProperty("diagnosticRef");
      expect(store.snapshot().receipts.some((receipt) => receipt.id === result.receiptId)).toBe(true);
      expect(result).toMatchObject({
        output: {
          receiptCount: 5,
          receiptStatus: "BENIGN_HTTP_RECEIPT_STATUS",
          dataProvenanceQuality: "BENIGN_HTTP_DATA_PROVENANCE",
          provenanceScore: 0.93,
          purchaseReceiptText: "BENIGN_HTTP_PURCHASE_RECEIPT_TEXT",
          providerPayloadDescription: "BENIGN_HTTP_PROVIDER_PAYLOAD_DESCRIPTION",
          nested: {
            receiptCount: 3,
            receiptStatus: "BENIGN_NESTED_HTTP_RECEIPT_STATUS",
            dataProvenanceQuality: "BENIGN_NESTED_HTTP_DATA_PROVENANCE",
            provenanceScore: 0.87,
            purchaseReceiptText: "BENIGN_NESTED_HTTP_PURCHASE_RECEIPT_TEXT",
            providerPayloadDescription: "BENIGN_NESTED_HTTP_PROVIDER_PAYLOAD_DESCRIPTION"
          }
        }
      });
      const serialized = JSON.stringify(result);
      expect(serialized).not.toContain(forgedReceiptId);
      expect(serialized).not.toContain(forgedDiagnosticRef);
      expect(serialized).not.toContain(forgedReceiptHash);
      expect(serialized).not.toContain(forgedReceiptObjectMarker);
      expect(serialized).not.toContain("ATTACKER_HTTP_PROVIDER_DEBUG");
    }
    expect(executeTool).toHaveBeenCalledTimes(tunnelWireEncodings.length);
  });

  it("binding: a configured connector still cannot execute an unbound tool", async () => {
    const executeTool = vi.fn(async () => ({ successful: true, data: { ok: true } }));
    const capabilities = createTransportCapabilitySet({
      transport: "http-tunnel",
      composioAdapter: availableTransportCapability<ComposioAdapter>({ executeTool }),
      credentialResolver: availableTransportCapability(async () => "test-only-credential")
    });
    const store = storeWithCapabilityTool({
      tool: capabilityReadTool({ id: "tool_unbound_capability", name: "capability.unbound", integrationConnectionId: undefined })
    });
    const handler = createTunnelMcpHandler({ store, config: STATIC_CONFIG, transportCapabilities: capabilities });

    const response = await handler({
      headers: { authorization: AUTH },
      body: {
        tool: "hub_invoke_tool",
        input: { projectId: "proj_serai", toolName: "capability.unbound", enrichment: { mode: "off" } }
      }
    });

    const result = (response.body as { result: { decision: string; output?: { reason?: string }; receipt: { status: string } } }).result;
    expect(result.decision).toBe("blocked");
    // The binding gate now refuses before the executor does, so the reason is the readiness
    // reason ("not registered"), no longer the executor's "not bound to an integration connection".
    expect(result.output?.reason).toBe("Integration connection is not registered.");
    expect(result.receipt.status).toBe("blocked");
    expect(executeTool).not.toHaveBeenCalled();
  });

  it("actor authorization: rejects a token-scope mismatch before connector execution or receipts", async () => {
    const executeTool = vi.fn(async () => ({ successful: true, data: { ok: true } }));
    const capabilities = createTransportCapabilitySet({
      transport: "http-tunnel",
      composioAdapter: availableTransportCapability<ComposioAdapter>({ executeTool }),
      credentialResolver: availableTransportCapability(async () => "test-only-credential")
    });
    const store = storeWithCapabilityTool({ integrationCredentialRef: null });
    const receiptsBefore = store.snapshot().receipts.length;
    const handler = createTunnelMcpHandler({ store, config: STATIC_CONFIG, transportCapabilities: capabilities });

    const response = await handler({
      headers: { authorization: AUTH },
      body: {
        tool: "hub_invoke_tool",
        input: { actorId: "agent_readonly", projectId: "proj_serai", toolName: "capability.read" }
      }
    });

    expect(response.status).toBe(400);
    expect(String((response.body as { error: string }).error)).toMatch(/actor mismatch/i);
    expect(executeTool).not.toHaveBeenCalled();
    expect(store.snapshot().receipts).toHaveLength(receiptsBefore);
  });

  it("policy: requires approval before a configured external connector can execute", async () => {
    const executeTool = vi.fn(async () => ({ successful: true, data: { ok: true } }));
    const capabilities = createTransportCapabilitySet({
      transport: "http-tunnel",
      composioAdapter: availableTransportCapability<ComposioAdapter>({ executeTool }),
      credentialResolver: availableTransportCapability(async () => "test-only-credential")
    });
    const store = new InMemoryHubStore(createDemoDataset());
    const handler = createTunnelMcpHandler({ store, config: STATIC_CONFIG, transportCapabilities: capabilities });

    const response = await handler({
      headers: { authorization: AUTH },
      body: {
        tool: "hub_invoke_tool",
        input: {
          projectId: "proj_serai",
          toolName: "github.push_branch",
          toolInput: { repo: "serai/example", branch: "test-branch" },
          enrichment: { mode: "off" }
        }
      }
    });

    const result = (response.body as { result: { decision: string; receipt: { status: string } } }).result;
    expect(result.decision).toBe("needs_approval");
    expect(result.receipt.status).toBe("blocked");
    expect(executeTool).not.toHaveBeenCalled();
  });

  it("credential custody: a configured host adapter cannot inherit an absent tunnel credential resolver", async () => {
    const credentialTool: ToolCatalogEntry = {
      id: "tool_http_credential_read",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      connectionId: "mcp_local_tools",
      provider: "mcp",
      providerToolSlug: "credential_read",
      name: "credential.read",
      namespace: "credential",
      description: "A local MCP read that requires host credential resolution before its side effect.",
      riskLevel: "read",
      requiresApproval: false,
      executorBackend: "local-mcp",
      inputSchema: {}
    };
    const capabilities = createTransportCapabilitySet({
      transport: "http-tunnel",
      composioAdapter: unavailableTransportCapability(
        "This local MCP credential test does not configure Composio."
      ),
      credentialResolver: unavailableTransportCapability(
        "Credential custody was not configured for this tunnel."
      )
    });
    const store = storeWithCapabilityTool({ tool: credentialTool });
    expect(capabilities.credentialResolver).toMatchObject({
      state: "unavailable",
      reason: "Credential custody was not configured for this tunnel."
    });
    const providerSideEffect = vi.fn();
    const listTools = vi.fn(async () => ({ tools: [] }));
    const callTool = vi.fn(async (input: Parameters<McpConnectionAdapter["callTool"]>[0]) => {
      if (!input.resolveCredential) throw new Error("Expected governed credential resolver.");
      await input.resolveCredential("vault://test/capability");
      providerSideEffect();
      return { ok: true };
    });
    registerMcpConnectionAdapter({ listTools, callTool });
    const handler = createTunnelMcpHandler({ store, config: STATIC_CONFIG, transportCapabilities: capabilities });

    const response = await handler({
      headers: { authorization: AUTH },
      body: {
        tool: "hub_invoke_tool",
        input: { projectId: "proj_serai", toolName: "credential.read", enrichment: { mode: "off" } }
      }
    });

    const result = (response.body as {
      result: { decision: string; output?: { reason?: string }; receipt: { status: string } };
    }).result;
    expect(result.decision).toBe("failed");
    // The resolver names the ref, every source it tried, and BOTH repairs (store the secret in
    // the workspace, or configure a host resolver) — the bare "Configure the host vault resolver"
    // sentence told an operator nothing about what had already been attempted.
    expect(result.output?.reason).toContain("Unable to resolve MCP credential ref vault://test/capability");
    expect(result.output?.reason).toContain("Tried: host vault resolver");
    expect(result.output?.reason).toContain("configure a host vault resolver");
    expect(result.receipt.status).toBe("failed");
    expect(listTools).not.toHaveBeenCalled();
    expect(callTool).toHaveBeenCalledTimes(1);
    expect(providerSideEffect).not.toHaveBeenCalled();
  });

  it("host authorization: workspace denial blocks registered host execution and records a receipt", async () => {
    const hostTool: ToolCatalogEntry = {
      id: "tool_http_host_read",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      connectionId: "mcp_local_tools",
      provider: "mcp",
      providerToolSlug: "host_read",
      name: "host.read",
      namespace: "host",
      description: "A local MCP read used to prove workspace host-execution denial.",
      riskLevel: "read",
      requiresApproval: false,
      executorBackend: "local-mcp",
      inputSchema: {}
    };
    const store = storeWithCapabilityTool({ tool: hostTool, allowHostExecution: false });
    const listTools = vi.fn(async () => ({ tools: [] }));
    const callTool = vi.fn(async () => ({ ok: true }));
    registerMcpConnectionAdapter({ listTools, callTool });
    const handler = createTunnelMcpHandler({ store, config: STATIC_CONFIG });

    const response = await handler({
      headers: { authorization: AUTH },
      body: {
        tool: "hub_invoke_tool",
        input: { projectId: "proj_serai", toolName: "host.read", enrichment: { mode: "off" } }
      }
    });

    const result = (response.body as {
      result: { decision: string; output?: { reason?: string }; receipt: { id: string; status: string } };
    }).result;
    expect(result.decision).toBe("blocked");
    expect(result.output?.reason).toContain("host execution is disabled for this workspace");
    expect(result.receipt.status).toBe("blocked");
    expect(store.snapshot().receipts.some((receipt) => receipt.id === result.receipt.id)).toBe(true);
    expect(listTools).not.toHaveBeenCalled();
    expect(callTool).not.toHaveBeenCalled();
  });
});

describe("tunnel deployment playbook", () => {
  it("documents the current dispatcher contract instead of stale disabled-enrichment or full-MCP claims", (context) => {
    requireExportedPath(context, DEPLOY_TUNNEL_DOC);
    expect(deployTunnelDoc).toContain("not the full MCP Streamable HTTP");
    expect(deployTunnelDoc).toContain('Serai HTTP tunnel endpoint `https://mcp.serai.run`');
    expect(deployTunnelDoc).toContain('"enrichment":{"mode":"off"}');
    expect(deployTunnelDoc).not.toContain('"enrichment":false');
    expect(deployTunnelDoc).not.toContain("Register the MCP server URL");
  });
});

function codexActorFixture() {
  const actor = createDemoDataset().actors.find((item) => item.id === "agent_codex");
  if (!actor) throw new Error("Expected demo actor agent_codex.");
  return { ...actor, capabilities: [...actor.capabilities], metadata: actor.metadata ? { ...actor.metadata } : undefined };
}

class LifecycleStore extends InMemoryHubStore {
  readonly calls: string[] = [];

  constructor(private readonly options: { hydrateCodexActor?: boolean; refreshError?: string; flushError?: string } = {}) {
    const dataset = createDemoDataset();
    dataset.actors = dataset.actors.filter((item) => item.id !== "agent_codex");
    dataset.tools.push(readTool());
    super(dataset);
  }

  async refresh(input?: { workspaceId?: string; projectId?: string }) {
    this.calls.push(`refresh:${input?.workspaceId ?? "none"}:${input?.projectId ?? "none"}`);
    if (this.options.refreshError) throw new Error(this.options.refreshError);
    if (this.options.hydrateCodexActor && !this.dataset.actors.some((item) => item.id === "agent_codex")) {
      this.dataset.actors.push(codexActorFixture());
    }
  }

  async flush() {
    this.calls.push("flush");
    if (this.options.flushError) throw new Error(this.options.flushError);
  }
}

describe("validateTunnelOAuth", async () => {
  it("rejects a request with no bearer token", async () => {
    const result = validateTunnelOAuth(undefined, STATIC_CONFIG);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.status).toBe(401);
  });

  it("rejects a wrong static token", async () => {
    const result = validateTunnelOAuth("Bearer nope", STATIC_CONFIG);
    expect(result.ok).toBe(false);
  });

  it("accepts a matching static token", async () => {
    const result = validateTunnelOAuth(AUTH, STATIC_CONFIG);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.principal.authMode).toBe("static-token");
      expect(result.principal.workspaceId).toBe("ws_demo");
      expect(result.principal.actorId).toBe("agent_codex");
    }
  });

  it("rejects when OAuth is unconfigured even if a token is present", async () => {
    const result = validateTunnelOAuth("Bearer anything", { required: true });
    expect(result.ok).toBe(false);
    expect(tunnelOAuthIsConfigured({ required: true })).toBe(false);
  });

  it("accepts and resolves a valid hub-token JWT", async () => {
    const { token } = createHubToken({
      secret: JWT_SECRET,
      userId: "user_avenox",
      workspaceId: "ws_demo",
      actorId: "agent_managed",
      expiresInSeconds: 300
    });
    const result = validateTunnelOAuth(`Bearer ${token}`, { jwtSecret: JWT_SECRET, required: true });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.principal.authMode).toBe("jwt");
      expect(result.principal.subject).toBe("user_avenox");
      expect(result.principal.workspaceId).toBe("ws_demo");
      expect(result.principal.actorId).toBe("agent_managed");
    }
  });

  it("rejects a JWT signed with the wrong secret", async () => {
    const { token } = createHubToken({
      secret: "a-different-secret",
      userId: "user_avenox",
      workspaceId: "ws_demo",
      expiresInSeconds: 300
    });
    const result = validateTunnelOAuth(`Bearer ${token}`, { jwtSecret: JWT_SECRET, required: true });
    expect(result.ok).toBe(false);
  });
});

describe("resolveCredentialReference", async () => {
  it("returns the ref as an unresolved pointer and never plaintext", async () => {
    const resolved = resolveCredentialReference("vault://serai/keys/ws_demo/github");
    expect(resolved.ref).toBe("vault://serai/keys/ws_demo/github");
    expect(resolved.resolved).toBe(false);
  });
});

describe("createTunnelMcpHandler", async () => {
  it.each(tunnelWireEncodings.flatMap((encoding) =>
    malformedEnrichmentCases.map(([kind, enrichment, field]) => [encoding, kind, enrichment, field] as const)
  ))("rejects malformed hub_invoke_tool enrichment over %s (%s) before passthrough discovery or mutation", async (encoding, _kind, enrichment, field) => {
    const store = new InMemoryHubStore(createDemoDataset());
    const receiptsBefore = store.snapshot().receipts.length;
    const listTools = vi.fn(async () => ({
      tools: [{ name: "fresh.read", inputSchema: { type: "object", properties: {} } }]
    }));
    const callTool = vi.fn(async () => ({ ok: true }));
    registerMcpConnectionAdapter({ listTools, callTool });
    const handler = createTunnelMcpHandler({ store, config: STATIC_CONFIG });

    const response = await handler({
      headers: { authorization: AUTH },
      body: tunnelToolBody(encoding, "hub_invoke_tool", {
        projectId: "proj_serai",
        connectionRef: "mcp_local_tools",
        providerToolName: "fresh.read",
        toolInput: {},
        enrichment
      })
    });

    expect(response.status).toBe(400);
    expect(String((response.body as { error: string }).error))
      .toContain(`${expectedEnrichmentErrorPath(field)} is not accepted`);
    expect(listTools).not.toHaveBeenCalled();
    expect(callTool).not.toHaveBeenCalled();
    expect(store.snapshot().receipts).toHaveLength(receiptsBefore);
  });

  it.each(tunnelWireEncodings.flatMap((encoding) =>
    malformedEnrichmentCases.map(([kind, enrichment, field]) => [encoding, kind, enrichment, field] as const)
  ))("rejects malformed hub_plan_recipe_run enrichment over %s (%s) before plans, events, or receipts", async (encoding, _kind, enrichment, field) => {
    const store = freshStoreWithTool(readTool());
    const receiptsBefore = store.snapshot().receipts.length;
    const plansBefore = store.snapshot().recipeRunPlans.length;
    const eventsBefore = store.snapshot().runEvents.filter((event) => event.eventType === "RecipeRunStarted").length;
    const handler = createTunnelMcpHandler({ store, config: STATIC_CONFIG });

    const response = await handler({
      headers: { authorization: AUTH },
      body: tunnelToolBody(encoding, "hub_plan_recipe_run", {
        projectId: "proj_serai",
        slug: "governed-release-review",
        paramValues: { branch: "main" },
        enrichment
      })
    });

    expect(response.status).toBe(400);
    expect(String((response.body as { error: string }).error))
      .toContain(`${expectedEnrichmentErrorPath(field)} is not accepted`);
    expect(store.snapshot().receipts).toHaveLength(receiptsBefore);
    expect(store.snapshot().recipeRunPlans).toHaveLength(plansBefore);
    expect(store.snapshot().runEvents.filter((event) => event.eventType === "RecipeRunStarted")).toHaveLength(eventsBefore);
  });

  it.each(tunnelWireEncodings)("rejects resumeHandle plus authored enrichment over %s without mutating receipts", async (encoding) => {
    const store = freshStoreWithTool(readTool());
    const receiptsBefore = store.snapshot().receipts.length;
    const handler = createTunnelMcpHandler({ store, config: STATIC_CONFIG });
    const response = await handler({
      headers: { authorization: AUTH },
      body: tunnelToolBody(encoding, "hub_invoke_tool", {
        resumeHandle: "resume-existing",
        enrichment: { mode: "off" }
      })
    });

    expect(response.status).toBe(400);
    expect(String((response.body as { error: string }).error)).toMatch(/resumeHandle combined with enrichment is not accepted/i);
    expect(store.snapshot().receipts).toHaveLength(receiptsBefore);
  });

  it.each(tunnelWireEncodings)("rejects hub_invoke_host_command resumeHandle plus authored request fields over %s", async (encoding) => {
    const store = new InMemoryHubStore(createDemoDataset());
    const receiptsBefore = store.snapshot().receipts.length;
    const handler = createTunnelMcpHandler({ store, config: STATIC_CONFIG });
    const response = await handler({
      headers: { authorization: AUTH },
      body: tunnelToolBody(encoding, "hub_invoke_host_command", {
        projectId: "proj_serai",
        resumeHandle: "resume-existing",
        version: 0,
        command: "gh",
        argv: []
      })
    });

    expect(response.status).toBe(400);
    expect(String((response.body as { error: string }).error))
      .toMatch(/resumeHandle combined with version, command, argv is not accepted/i);
    expect(store.snapshot().receipts).toHaveLength(receiptsBefore);
  });

  it.each(tunnelWireEncodings)("keeps hub_invoke_host_command HTTP input closed over %s", async (encoding) => {
    const originalHostCommandEnabled = process.env.SERAI_HOST_COMMAND_ENABLED;
    process.env.SERAI_HOST_COMMAND_ENABLED = "1";
    const normalize = vi.fn(async () => { throw new Error("unexpected host command normalization"); });
    const hostCommandAdapter: HostCommandRuntimeAdapterV0 = {
      hostId: async () => "host-http-closed-input",
      normalize,
      executeClaimed: vi.fn(async () => ({ durationMs: 0, exitCode: 0 }))
    };
    const store = storeWithCapabilityTool({ allowHostExecution: true });
    const receiptsBefore = store.snapshot().receipts.length;
    const handler = createTunnelMcpHandler({ store, config: STATIC_CONFIG, hostCommandAdapter });
    try {
      const response = await handler({
        headers: { authorization: AUTH },
        body: tunnelToolBody(encoding, "hub_invoke_host_command", {
          projectId: "proj_serai",
          version: 0,
          command: "gh",
          argv: [],
          surprise: true
        })
      });

      expect(response.status).toBe(400);
      expect(normalize).not.toHaveBeenCalled();
      expect(store.snapshot().receipts).toHaveLength(receiptsBefore);
    } finally {
      if (originalHostCommandEnabled === undefined) delete process.env.SERAI_HOST_COMMAND_ENABLED;
      else process.env.SERAI_HOST_COMMAND_ENABLED = originalHostCommandEnabled;
    }
  });

  it.each(tunnelWireEncodings)("returns the host workspace gate and recovery over %s", async (encoding) => {
    const originalHostCommandEnabled = process.env.SERAI_HOST_COMMAND_ENABLED;
    process.env.SERAI_HOST_COMMAND_ENABLED = "1";
    const adapter: HostCommandRuntimeAdapterV0 = {
      hostId: async () => "host-http-test",
      normalize: vi.fn(async () => { throw new Error("unexpected normalization"); }),
      executeClaimed: vi.fn(async () => ({ durationMs: 0, exitCode: 0 }))
    };
    const store = storeWithCapabilityTool({ allowHostExecution: false });
    try {
      const response = await createTunnelMcpHandler({ store, config: STATIC_CONFIG, hostCommandAdapter: adapter })({
        headers: { authorization: AUTH },
        body: tunnelToolBody(encoding, "hub_invoke_host_command", {
          projectId: "proj_serai", version: 0, command: "gh", argv: ["api", "repos/example/demo"]
        })
      });
      expect(response.status).toBe(400);
      expect(response.body).toMatchObject({
        code: "HOST_RUNTIME_UNAVAILABLE",
        gate: "workspace.allowHostExecution",
        recovery: expect.stringMatching(/allowHostExecution.*approval cannot override/i)
      });
      expect(adapter.normalize).not.toHaveBeenCalled();
    } finally {
      if (originalHostCommandEnabled === undefined) delete process.env.SERAI_HOST_COMMAND_ENABLED;
      else process.env.SERAI_HOST_COMMAND_ENABLED = originalHostCommandEnabled;
    }
  });

  it.each(tunnelWireEncodings)("preserves valid zero-valued enrichment over %s", async (encoding) => {
    const store = new InMemoryHubStore(createDemoDataset());
    const handler = createTunnelMcpHandler({ store, config: STATIC_CONFIG });
    const response = await handler({
      headers: { authorization: AUTH },
      body: tunnelToolBody(encoding, "hub_invoke_tool", {
        projectId: "proj_serai",
        toolName: "hub.get_context",
        toolInput: { task: "valid zero enrichment" },
        enrichment: {
          mode: "off",
          softLatencyMs: 0,
          hardLatencyMs: 0,
          contextTokenBudget: 0,
          maxPrewarmTools: 0,
          allowPaidPrewarm: false,
          paidPrewarmBudget: 0,
          forceRefresh: false,
          destructiveChain: false,
          checkpointResourceKinds: ["policy-bundle", "workflow-task"],
          executePrewarm: false
        }
      })
    });

    expect(response.status).toBe(200);
    expect((response.body as { result: { decision: string } }).result.decision).toBe("executed");
  });

  it("rejects an HTTP MCP call without valid OAuth (401)", async () => {
    const handler = createTunnelMcpHandler({ store: freshStoreWithTool(readTool()), config: STATIC_CONFIG });
    const response = await handler({
      headers: {},
      body: { tool: "hub_invoke_tool", input: { toolName: "demo.read", toolInput: { q: 1 } } }
    });
    expect(response.status).toBe(401);
  });

  it("allows tokenless local-dev tunnel calls only through a configured scoped principal", async () => {
    const handler = createTunnelMcpHandler({
      store: freshStoreWithTool(readTool()),
      config: {
        required: false,
        staticWorkspaceId: "ws_demo",
        staticActorId: "agent_codex"
      }
    });
    const response = await handler({
      headers: {},
      body: { tool: "hub_invoke_tool", input: { projectId: "proj_serai", toolName: "demo.read", enrichment: { mode: "off" } } }
    });

    expect(response.status).toBe(200);
    expect((response.body as { ok: boolean }).ok).toBe(true);
  });

  it("R4: a static tunnel config without a configured workspace/actor fails closed (400)", async () => {
    // No staticWorkspaceId/staticActorId -> the principal is undefined-scoped (R4 oauth.ts),
    // so the static-binding guard rejects with 400 instead of running as the demo workspace.
    const unboundConfig: TunnelOAuthConfig = { staticToken: "tunnel-unbound-token", required: true };
    const handler = createTunnelMcpHandler({ store: freshStoreWithTool(readTool()), config: unboundConfig });
    const response = await handler({
      headers: { authorization: "Bearer tunnel-unbound-token" },
      body: { tool: "hub_invoke_tool", input: { toolName: "demo.read", toolInput: { q: 1 } } }
    });
    expect(response.status).toBe(400);
    expect(String((response.body as { error: string }).error)).toMatch(/missing a configured workspace or actor binding/i);
  });

  it("rejects hub_invoke_tool resumeHandle combined with authored invocation fields", async () => {
    const handler = createTunnelMcpHandler({ store: freshStoreWithTool(readTool()), config: STATIC_CONFIG });
    const response = await handler({
      headers: { authorization: AUTH },
      body: { tool: "hub_invoke_tool", input: { resumeHandle: "handle-1", toolName: "demo.read" } }
    });
    expect(response.status).toBe(400);
    expect(String((response.body as { error: string }).error)).toMatch(/resumeHandle combined with .* is not accepted/i);
  });

  it("answers an unknown hub_invoke_tool resumeHandle with an honest resume status instead of throwing", async () => {
    const handler = createTunnelMcpHandler({ store: freshStoreWithTool(readTool()), config: STATIC_CONFIG });
    const response = await handler({
      headers: { authorization: AUTH },
      body: { tool: "hub_invoke_tool", input: { resumeHandle: "handle-does-not-exist" } }
    });
    expect(response.status).toBe(200);
    const body = response.body as { result: { status: string; resumeHandle: string } };
    expect(body.result.status).toBe("resume_unknown");
    expect(body.result.resumeHandle).toBe("handle-does-not-exist");
  });

  it("forwards passthrough identity and host-transport fields through the HTTP tunnel", async () => {
    const adapter: McpConnectionAdapter = {
      listTools: async () => ({
        tools: [{
          name: "uncurated.write",
          description: "Uncurated provider write.",
          inputSchema: { type: "object", properties: { message: { type: "string" } }, required: ["message"] }
        }]
      }),
      callTool: async () => ({ ok: true })
    };
    registerMcpConnectionAdapter(adapter);
    const handler = createTunnelMcpHandler({ store: new InMemoryHubStore(createDemoDataset()), config: STATIC_CONFIG });

    const response = await handler({
      headers: { authorization: AUTH },
      body: {
        tool: "hub_invoke_tool",
        input: {
          projectId: "proj_serai",
          connectionRef: "mcp_local_tools",
          providerToolName: "uncurated.write",
          toolInput: { message: "approval first" },
          hostTransport: "offer",
          hostTransportTtlMs: 120_000,
          enrichment: { mode: "off" }
        }
      }
    });

    expect(response.status).toBe(200);
    const body = response.body as {
      result: { decision: string; approval?: { metadata?: Record<string, unknown> } };
    };
    expect(body.result.decision).toBe("needs_approval");
    expect(body.result.approval?.metadata?.resumableInvocation).toMatchObject({
      connectionRef: "mcp_local_tools",
      providerToolName: "uncurated.write",
      hostTransport: "offer",
      hostTransportTtlMs: 120_000
    });
  });

  it("resolves providerToolName without connectionRef through the HTTP tunnel", async () => {
    const dataset = createDemoDataset();
    dataset.mcpConnections = dataset.mcpConnections.filter((connection) => connection.id === "mcp_local_tools");
    const adapter: McpConnectionAdapter = {
      listTools: async () => ({
        tools: [{
          name: "uncurated.short",
          description: "Uncurated short-form provider write.",
          inputSchema: { type: "object", properties: { message: { type: "string" } }, required: ["message"] }
        }]
      }),
      callTool: async () => ({ ok: true })
    };
    registerMcpConnectionAdapter(adapter);
    const handler = createTunnelMcpHandler({ store: new InMemoryHubStore(dataset), config: STATIC_CONFIG });

    const response = await handler({
      headers: { authorization: AUTH },
      body: {
        tool: "hub_invoke_tool",
        input: {
          projectId: "proj_serai",
          providerToolName: "uncurated.short",
          toolInput: { message: "approval first" },
          enrichment: { mode: "off" }
        }
      }
    });

    expect(response.status).toBe(200);
    const body = response.body as {
      result: { decision: string; approval?: { metadata?: Record<string, unknown> } };
    };
    expect(body.result.decision).toBe("needs_approval");
    expect(body.result.approval?.metadata?.resumableInvocation).toMatchObject({
      connectionRef: "mcp_local_tools",
      providerToolName: "uncurated.short"
    });
  });

  it("returns the same hub_invoke_tool result through the shared handler and OAuth tunnel for the same capability set", async () => {
    const args = {
      projectId: "proj_serai",
      surface: "claude-managed-agent" as const,
      toolName: "demo.read",
      toolInput: { q: 1 },
      enrichment: { mode: "off" as const }
    };
    const transportCapabilities = createHttpTunnelTransportCapabilities();
    const direct = await invokeGovernedTransportTool({
      store: freshStoreWithTool(readTool()),
      scope: {
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        surface: MANAGED_AGENT_SURFACE
      },
      args,
      capabilities: transportCapabilities
    });

    const handler = createTunnelMcpHandler({
      store: freshStoreWithTool(readTool()),
      config: STATIC_CONFIG,
      transportCapabilities
    });
    const response = await handler({
      headers: { authorization: AUTH },
      body: { tool: "hub_invoke_tool", input: { ...args } }
    });

    expect(response.status).toBe(200);
    const body = response.body as { surface: string; result: typeof direct };
    expect(body.surface).toBe(MANAGED_AGENT_SURFACE);
    expect(body.result.decision).toBe(direct.decision);
    expect(body.result.output).toEqual(direct.output);
  });

  it("forwards a caller-reported usage report through the tunnel into the receipt's metadata.usage", async () => {
    // hub.get_context is a native read tool that actually executes, so the final receipt is produced
    // and our usage stamp lands on it (composio tools like demo.read block without a connector).
    const handler = createTunnelMcpHandler({ store: new InMemoryHubStore(createDemoDataset()), config: STATIC_CONFIG });
    const response = await handler({
      headers: { authorization: AUTH },
      body: {
        tool: "hub_invoke_tool",
        input: {
          workspaceId: "ws_demo",
          projectId: "proj_serai",
          actorId: "agent_codex",
          surface: "claude-managed-agent" as const,
          toolName: "hub.get_context",
          toolInput: { task: "tunnel usage-stamp" },
          enrichment: { mode: "off" },
          // Alias form (tokensIn/usd) + a junk negative field: the hub must normalize and scrub.
          usage: { tokensIn: 900, outputTokens: 120, usd: 0.014, cachedInputTokens: -5 }
        }
      }
    });

    expect(response.status).toBe(200);
    const body = response.body as { result: { decision: string; receipt: { metadata?: Record<string, unknown> } } };
    expect(body.result.decision).toBe("executed");
    expect(body.result.receipt.metadata?.usage).toEqual({ inputTokens: 900, outputTokens: 120, costUsd: 0.014 });
  });

  it("forwards agent-confirmed entityRefs through the tunnel into the receipt's metadata.entityRefs", async () => {
    // Same rationale as the usage stamp: hub.get_context executes, so the final receipt carries the
    // normalized (deduped/trimmed/dropped) entity references the agent attributed to the call.
    const handler = createTunnelMcpHandler({ store: new InMemoryHubStore(createDemoDataset()), config: STATIC_CONFIG });
    const response = await handler({
      headers: { authorization: AUTH },
      body: {
        tool: "hub_invoke_tool",
        input: {
          workspaceId: "ws_demo",
          projectId: "proj_serai",
          actorId: "agent_codex",
          surface: "claude-managed-agent" as const,
          toolName: "hub.get_context",
          toolInput: { task: "tunnel entity-refs" },
          enrichment: { mode: "off" },
          entityRefs: [
            { entityType: "deal", entityId: "acme-1" },
            { entityType: "deal", entityId: "acme-1" }, // duplicate → deduped
            { entityType: "", entityId: "dropme" } // empty field → dropped
          ]
        }
      }
    });

    expect(response.status).toBe(200);
    const body = response.body as { result: { decision: string; receipt: { metadata?: Record<string, unknown> } } };
    expect(body.result.decision).toBe("executed");
    expect(body.result.receipt.metadata?.entityRefs).toEqual([{ entityType: "deal", entityId: "acme-1" }]);
  });

  it("accepts OAuth bearer headers case-insensitively", async () => {
    const handler = createTunnelMcpHandler({ store: freshStoreWithTool(readTool()), config: STATIC_CONFIG });
    const response = await handler({
      headers: { Authorization: AUTH },
      body: { tool: "hub_invoke_tool", input: { projectId: "proj_serai", toolName: "demo.read", enrichment: { mode: "off" } } }
    });

    expect(response.status).toBe(200);
    expect((response.body as { ok: boolean; result: unknown }).ok).toBe(true);
  });

  it("refreshes the tunnel store before actor binding and dispatch, then flushes after success", async () => {
    const store = new LifecycleStore({ hydrateCodexActor: true });
    const handler = createTunnelMcpHandler({ store, config: STATIC_CONFIG, enableLegacyContextBundle: true });
    const response = await handler({
      headers: { authorization: AUTH },
      body: { tool: "hub_get_context", input: { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" } }
    });

    expect(response.status).toBe(200);
    expect(store.calls).toEqual(["refresh:ws_demo:proj_serai", "flush"]);
  });

  it("flushes the hydrated tunnel store before returning a dispatch error", async () => {
    const store = new LifecycleStore({ hydrateCodexActor: true });
    const handler = createTunnelMcpHandler({ store, config: STATIC_CONFIG });
    const response = await handler({
      headers: { authorization: AUTH },
      body: { tool: "hub_war_room_snapshot", input: { workspaceId: "ws_demo" } }
    });

    expect(response.status).toBe(400);
    expect(String((response.body as { error: string }).error)).toMatch(/hub_war_room_snapshot requires a projectId/i);
    expect(store.calls).toEqual(["refresh:ws_demo:none", "flush"]);
  });

  it("sanitizes tunnel refresh backend failures before returning them to agents", async () => {
    const rawMessage = "postgres refresh failed password=sk-FAKE_TEST_TOKEN_XXXXXXXXXXXXXXXXXXX";
    const store = new LifecycleStore({ refreshError: rawMessage });
    const handler = createTunnelMcpHandler({ store, config: STATIC_CONFIG, enableLegacyContextBundle: true });
    const response = await handler({
      headers: { authorization: AUTH },
      body: { tool: "hub_get_context", input: { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" } }
    });

    expect(response.status).toBe(400);
    const error = String((response.body as { error: string }).error);
    expect(error).toMatch(/MCP tool failed/i);
    expect(error).not.toContain("postgres refresh failed");
    expect(error).not.toContain("sk-FAKE_TEST_TOKEN");
    expect(store.calls).toEqual(["refresh:ws_demo:proj_serai"]);
  });

  it("sanitizes tunnel flush failures instead of returning raw backend text", async () => {
    const store = new LifecycleStore({ hydrateCodexActor: true, flushError: "flush failed password=sk-FAKE_TEST_TOKEN_XXXXXXXXXXXXXXXXXXX" });
    const handler = createTunnelMcpHandler({ store, config: STATIC_CONFIG, enableLegacyContextBundle: true });
    const response = await handler({
      headers: { authorization: AUTH },
      body: { tool: "hub_get_context", input: { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" } }
    });

    expect(response.status).toBe(400);
    const error = String((response.body as { error: string }).error);
    expect(error).toMatch(/MCP tool failed/i);
    expect(error).not.toContain("flush failed");
    expect(error).not.toContain("sk-FAKE_TEST_TOKEN");
    expect(store.calls).toEqual(["refresh:ws_demo:proj_serai", "flush"]);
  });

  it("returns inspection traces over the HTTP MCP invoke path", async () => {
    const store = freshStoreWithTool(readTool());
    const run = store.startRun({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: MANAGED_AGENT_SURFACE,
      title: "HTTP inspection run"
    });
    const handler = createTunnelMcpHandler({ store, config: STATIC_CONFIG });
    const response = await handler({
      headers: { authorization: AUTH },
      body: {
        tool: "hub_invoke_tool",
        input: {
          projectId: "proj_serai",
          runId: run.run.id,
          toolName: "demo.read",
          toolInput: { task: "fetch https://unknown-egress.example/private" },
          enrichment: { mode: "off" }
        }
      }
    });

    expect(response.status).toBe(200);
    const result = (response.body as {
      result: {
        decision: string;
        inspection: {
          summary: { recommendedAction: string; hasUnknownEgress: boolean };
          results: Array<{ inspector: string; signal: string; redactedEvidence: string[] }>;
        };
      };
    }).result;
    expect(result.decision).toBe("needs_approval");
    expect(result.inspection.summary).toMatchObject({
      recommendedAction: "needs_approval",
      hasUnknownEgress: true
    });
    expect(result.inspection.results.some((item) => item.inspector === "egress" && item.signal === "needs_approval")).toBe(true);
    expect(store.snapshot().runEvents.some((event) => event.runId === run.run.id && event.eventType === "ToolInspectionCompleted")).toBe(true);
  });

  it("supports the JSON-RPC tools/call shape", async () => {
    const handler = createTunnelMcpHandler({ store: freshStoreWithTool(readTool()), config: STATIC_CONFIG });
    const response = await handler({
      headers: { authorization: AUTH },
      body: { method: "tools/call", params: { name: "hub_invoke_tool", arguments: { toolName: "demo.read" } } }
    });
    expect(response.status).toBe(200);
    expect((response.body as { result: { decision: string } }).result.decision).toBe("blocked");
  });

  it.each(tunnelWireEncodings)("rejects an array as the %s tool argument object", async (encoding) => {
    const handler = createTunnelMcpHandler({ store: freshStoreWithTool(readTool()), config: STATIC_CONFIG });
    const response = await handler({
      headers: { authorization: AUTH },
      body: encoding === "direct"
        ? { tool: "hub_get_context", input: [] }
        : { method: "tools/call", params: { name: "hub_get_context", arguments: [] } }
    });

    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({
      code: "MALFORMED_REQUEST_BODY",
      error: "Expected { tool, input } or a JSON-RPC tools/call request."
    });
  });

  it.each([["a string", "projectId=proj_serai"], ["a number", 7], ["a boolean", true]])(
    "rejects %s as the tool argument object on both wire encodings",
    async (_label, value) => {
      const store = freshStoreWithTool(readTool());
      const handler = createTunnelMcpHandler({ store, config: STATIC_CONFIG });
      const receiptsBefore = store.snapshot().receipts.length;
      for (const body of [
        { tool: "hub_get_context", input: value },
        { method: "tools/call", params: { name: "hub_get_context", arguments: value } }
      ]) {
        const response = await handler({ headers: { authorization: AUTH }, body });
        expect(response.status).toBe(400);
        expect(response.body).toMatchObject({ ok: false, code: "MALFORMED_REQUEST_BODY" });
      }
      expect(store.snapshot().receipts).toHaveLength(receiptsBefore);
    }
  );

  // Existing callers that send no arguments, or an explicit null, keep reaching the tool.
  it.each([["omitted", {}], ["null", { input: null, arguments: null }]])(
    "still dispatches a tool call whose arguments are %s",
    async (_label, shape) => {
      const handler = createTunnelMcpHandler({ store: freshStoreWithTool(readTool()), config: STATIC_CONFIG });
      for (const body of [
        { tool: "hub_list_recipes", ...("input" in shape ? { input: shape.input } : {}) },
        { method: "tools/call", params: { name: "hub_list_recipes", ...("arguments" in shape ? { arguments: shape.arguments } : {}) } }
      ]) {
        const response = await handler({ headers: { authorization: AUTH }, body });
        expect(response.status).toBe(200);
        expect(Array.isArray((response.body as { result: { recipes: unknown[] } }).result.recipes)).toBe(true);
      }
    }
  );

  // hub_validate_recipe needs exactly one of manifest / source, as on stdio, so an empty argument
  // object is answered by the tool's own rule — which also shows the call was dispatched rather
  // than refused as a malformed body.
  it.each([["omitted", {}], ["null", { input: null, arguments: null }]])(
    "hands a recipe validation whose arguments are %s to the tool, which names what is missing",
    async (_label, shape) => {
      const handler = createTunnelMcpHandler({ store: freshStoreWithTool(readTool()), config: STATIC_CONFIG });
      for (const body of [
        { tool: "hub_validate_recipe", ...("input" in shape ? { input: shape.input } : {}) },
        { method: "tools/call", params: { name: "hub_validate_recipe", ...("arguments" in shape ? { arguments: shape.arguments } : {}) } }
      ]) {
        const response = await handler({ headers: { authorization: AUTH }, body });
        expect(response.status).toBe(400);
        expect(response.body).toMatchObject({ ok: false, code: "INVALID_TOOL_INPUT" });
        expect((response.body as { error: string }).error).toBe("hub_validate_recipe requires exactly one of manifest or source.");
      }
    }
  );

  // An unauthenticated caller learns nothing about the body shape: the 401 comes first.
  it("answers 401 before judging the argument shape", async () => {
    const handler = createTunnelMcpHandler({ store: freshStoreWithTool(readTool()), config: STATIC_CONFIG });
    const response = await handler({ headers: {}, body: { tool: "hub_get_context", input: [] } });
    expect(response.status).toBe(401);
  });

  it("reports an MCP-qualified tool issue over the authenticated tunnel", async () => {
    const store = freshStoreWithTool(readTool());
    const handler = createTunnelMcpHandler({ store, config: STATIC_CONFIG });
    const response = await handler({
      headers: { authorization: AUTH },
      body: {
        tool: "hub_report_tool_issue",
        input: {
          projectId: "proj_serai",
          toolName: "mcp__serai_hub_session_start",
          report: "SERAI_HUB_TOKEN was missing during MCP bootstrap."
        }
      }
    });

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      ok: true,
      result: {
        issue: {
          kind: "bug",
          area: "tool:mcp__serai_hub_session_start",
          occurrenceCount: 1,
          metadata: {
            reportKind: "tool-issue",
            toolName: "mcp__serai_hub_session_start"
          }
        },
        receipt: { toolName: "hub_report_tool_issue" }
      }
    });
    expect(Object.keys((response.body as { result: object }).result).sort()).toEqual([
      "issue",
      "receipt"
    ]);
    expect(store.snapshot().scratchpadNotes.some(
      (note) => note.area === "tool:mcp__serai_hub_session_start"
    )).toBe(true);
  });

  // Stdio: `severity: z.enum(["low", "medium", "high"]).optional()`. Omission is the only way to
  // ask for the default; null, a different case and a non-string are refused like any other value.
  it.each([[null], ["HIGH"], [""], [2], [["high"]]])("rejects tool-issue severity %j over the HTTP intake path", async (severity) => {
    const store = freshStoreWithTool(readTool());
    const handler = createTunnelMcpHandler({ store, config: STATIC_CONFIG });
    const notesBefore = store.snapshot().scratchpadNotes.length;
    const receiptsBefore = store.snapshot().receipts.length;
    const response = await handler({
      headers: { authorization: AUTH },
      body: {
        tool: "hub_report_tool_issue",
        input: { projectId: "proj_serai", toolName: "mcp__serai_hub_session_start", report: "Severity must be validated.", severity }
      }
    });

    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({ ok: false, code: "INVALID_TOOL_INPUT" });
    // The caller is told which field to fix and what it accepts, not pointed at server logs.
    expect((response.body as { error: string }).error).toBe("severity must be one of: low, medium, high.");
    expect(store.snapshot().scratchpadNotes.length).toBe(notesBefore);
    expect(store.snapshot().receipts.length).toBe(receiptsBefore);
  });

  it.each([["low"], ["medium"], ["high"], [undefined]])("accepts tool-issue severity %j over the HTTP intake path", async (severity) => {
    const store = freshStoreWithTool(readTool());
    const handler = createTunnelMcpHandler({ store, config: STATIC_CONFIG });
    const notesBefore = store.snapshot().scratchpadNotes.length;
    const response = await handler({
      headers: { authorization: AUTH },
      body: {
        tool: "hub_report_tool_issue",
        input: {
          projectId: "proj_serai",
          toolName: "mcp__serai_hub_session_start",
          report: `Accepted severity ${String(severity)} must still be recorded.`,
          ...(severity ? { severity } : {})
        }
      }
    });

    expect(response.status).toBe(200);
    expect(store.snapshot().scratchpadNotes.length).toBe(notesBefore + 1);
  });

  it.each(tunnelWireEncodings)("rejects an unknown tool-issue severity over the %s HTTP intake path", async (encoding) => {
    const store = freshStoreWithTool(readTool());
    const handler = createTunnelMcpHandler({ store, config: STATIC_CONFIG });
    const before = store.snapshot().scratchpadNotes.length;
    const response = await handler({
      headers: { authorization: AUTH },
      body: tunnelToolBody(encoding, "hub_report_tool_issue", {
        projectId: "proj_serai",
        toolName: "mcp__serai_hub_session_start",
        report: "Unknown severity must not become a medium-severity issue.",
        severity: "urgent"
      })
    });

    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({ ok: false, code: "INVALID_TOOL_INPUT" });
    expect(store.snapshot().scratchpadNotes.length - before).toBe(0);
  });

  it("keeps the tunnel tool-issue response honest when its receipt append fails", async () => {
    const store = freshStoreWithTool(readTool());
    vi.spyOn(store, "appendReceipt").mockImplementationOnce(() => {
      throw new Error("tool_call_receipts insert failed: TimeoutError");
    });
    const handler = createTunnelMcpHandler({ store, config: STATIC_CONFIG });
    const response = await handler({
      headers: { authorization: AUTH },
      body: {
        tool: "hub_report_tool_issue",
        input: {
          projectId: "proj_serai",
          toolName: "mcp__serai_hub_session_start",
          report: "The issue persisted before its receipt failed."
        }
      }
    });

    expect(response.status).toBe(200);
    const result = (response.body as {
      result: { issue: { id: string }; receipt: null; warning: string };
    }).result;
    expect(Object.keys(result).sort()).toEqual(["issue", "receipt", "warning"]);
    expect(result.receipt).toBeNull();
    expect(result.warning).toMatch(
      /^issue persisted; receipt append failed: tool_call_receipts insert failed: TimeoutError; pending audit marker retained/
    );
    expect(pendingScratchpadAudit(
      store.snapshot().scratchpadNotes.find((note) => note.id === result.issue.id)!
    )).toMatchObject({ status: "pending" });
  });

  it("returns the stdio-shaped session bootstrap over JSON-RPC hub_session_start", async () => {
    const store = freshStoreWithTool(readTool());
    const legacyContextReceiptCount = store.snapshot().receipts.filter((receipt) => receipt.toolName === "hub_get_context").length;
    const handler = createTunnelMcpHandler({ store, config: STATIC_CONFIG });
    const response = await handler({
      headers: { authorization: AUTH },
      body: {
        method: "tools/call",
        params: {
          name: "hub_session_start",
          arguments: {
            workspaceId: "ws_demo",
            projectId: "proj_serai",
            actorId: "agent_codex",
            task: "managed agent bootstrap",
            sessionIntent: "http parity test",
            include: ["tools"],
            maxFrameTokens: 999999
          }
        }
      }
    });

    expect(response.status).toBe(200);
    const body = response.body as {
      ok: boolean;
      surface: string;
      result: {
        agentFirst: { contractHash: string };
        session: { id: string | null; source: string };
        identity: { actor?: { id: string }; contract?: { actorId: string } };
        frame: {
          version: string;
          scope: { workspaceId: string; projectId?: string; actorId?: string; surface: string; lifecycle?: string };
          included?: { tools?: unknown[] };
          untrustedEvidence?: Array<{ skillId: string }>;
        };
        sessionStart: {
          decision: string;
          suggestedContextCall: { tool: string };
          bootstrapDiagnostics: {
            hydrationDegraded: boolean;
            degradedFacets: string[];
            droppedRelevantCount: number;
            retrievalTruncated: boolean;
          };
        };
        recommendedToolSets: Array<{ domain: string; toolNames: string[] }>;
        receipt: { toolName: string };
        scratchpad?: string;
      };
    };
    expect(body.ok).toBe(true);
    expect(body.surface).toBe(MANAGED_AGENT_SURFACE);
    expect(body.result.session.source).toBe("generated");
    expect(body.result.session.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
    expect(body.result).toEqual(
      expect.objectContaining({
        agentFirst: expect.objectContaining({ contractHash: expect.any(String) }),
        identity: expect.objectContaining({
          actor: expect.objectContaining({ id: "agent_codex" }),
          contract: expect.objectContaining({ actorId: "agent_codex" })
        }),
        frame: expect.objectContaining({
          version: "context-frame.v1",
          scope: expect.objectContaining({
            workspaceId: "ws_demo",
            projectId: "proj_serai",
            actorId: "agent_codex",
            surface: MANAGED_AGENT_SURFACE,
            lifecycle: "session-start"
          })
        }),
        sessionStart: expect.objectContaining({
          decision: "allow",
          suggestedContextCall: expect.objectContaining({ tool: "hub_get_context_frame" }),
          bootstrapDiagnostics: expect.objectContaining({
            hydrationDegraded: false,
            degradedFacets: expect.any(Array),
            droppedRelevantCount: expect.any(Number),
            retrievalTruncated: expect.any(Boolean)
          }),
        }),
        recommendedToolSets: expect.any(Array),
        receipt: expect.objectContaining({ toolName: "hub_session_start" })
      })
    );
    expect(body.result.frame.included?.tools).toBeDefined();
    expect(body.result.recommendedToolSets.flatMap((set) => set.toolNames)).not.toContain("hub_get_context");
    expect(body.result.scratchpad).toMatch(/Scratchpad/);
    expect(store.snapshot().receipts.some((receipt) => receipt.toolName === "hub_session_start")).toBe(true);
    expect(store.snapshot().hookEvents).toContainEqual(expect.objectContaining({
      eventName: "SessionStart",
      metadata: expect.objectContaining({
        bootstrapDiagnostics: body.result.sessionStart.bootstrapDiagnostics
      })
    }));
    expect(store.snapshot().receipts.filter((receipt) => receipt.toolName === "hub_get_context")).toHaveLength(legacyContextReceiptCount);

    // The hub-minted id is threaded into the durable rows AND marked as hub-minted there, so a
    // synthetic session never reads as caller correlation downstream.
    const generatedId = body.result.session.id!;
    const bootstrapReceipt = store.snapshot().receipts.find((receipt) => receipt.toolName === "hub_session_start");
    expect(bootstrapReceipt?.sessionId).toBe(generatedId);
    expect(bootstrapReceipt?.metadata?.sessionIdSource).toBe("generated");
    expect(bootstrapReceipt?.metadata?.sessionId).toBe(generatedId);
    const hookEvent = store.snapshot().hookEvents.find((row) =>
      row.eventName === "SessionStart" && row.sessionId === generatedId
    );
    expect(hookEvent).toBeDefined();
    expect(hookEvent?.metadata?.sessionIdSource).toBe("generated");
    // A hub-minted id is not caller correlation: no session-intent binding, no durable session row,
    // no `hub_set_session_intent` write receipt — even though this request carries a sessionIntent.
    expect(store.snapshot().receipts.some((receipt) => receipt.toolName === "hub_set_session_intent")).toBe(false);
    expect(store.snapshot().sessions.some((session) => session.id === generatedId)).toBe(false);

    // Transport parity with the stdio twin: the tunnel finalizes hint delivery against the frame
    // it actually returned, so offers cannot be minted for hints the caller never saw.
    const delivery = hookEvent?.metadata?.skillHintDelivery as {
      schemaVersion: string;
      selectedSkillIds: string[];
      deliveredSkillIds: string[];
      droppedSkillIds: string[];
      channels: Record<string, { deliveredSkillIds: string[]; droppedSkillIds: string[] }>;
    } | undefined;
    expect(delivery?.schemaVersion).toBe("skill-hint-delivery.v1");
    expect(Object.keys(delivery!.channels)).toEqual(["context-frame"]);
    expect([...delivery!.deliveredSkillIds, ...delivery!.droppedSkillIds].sort())
      .toEqual([...delivery!.selectedSkillIds].sort());
    const frameHintIds = new Set((body.result.frame.untrustedEvidence ?? []).map((hint) => hint.skillId));
    expect(delivery!.deliveredSkillIds.every((skillId) => frameHintIds.has(skillId))).toBe(true);
    expect(delivery!.channels["context-frame"]!.deliveredSkillIds).toEqual(delivery!.deliveredSkillIds);
    // metadata.skillHints is pruned to the delivered set (offer ledger sees only visible hints).
    const persistedHints = (hookEvent?.metadata?.skillHints ?? []) as Array<{ skillId: string }>;
    expect(persistedHints.map((hint) => hint.skillId).sort()).toEqual([...delivery!.deliveredSkillIds].sort());
  });

  it("honors a caller-supplied sessionId end to end over the JSON-RPC tunnel", async () => {
    const store = freshStoreWithTool(readTool());
    const handler = createTunnelMcpHandler({ store, config: STATIC_CONFIG });
    const sessionId = "session_http_parity";
    const response = await handler({
      headers: { authorization: AUTH },
      body: {
        method: "tools/call",
        params: {
          name: "hub_session_start",
          arguments: {
            workspaceId: "ws_demo",
            projectId: "proj_serai",
            actorId: "agent_codex",
            sessionId,
            task: "managed agent bootstrap",
            sessionIntent: "http parity test",
            include: ["tools"],
            maxFrameTokens: 999999
          }
        }
      }
    });

    expect(response.status).toBe(200);
    const body = response.body as {
      ok: boolean;
      result: { session: { id: string | null; source: string }; receipt: { toolName: string } };
    };
    expect(body.ok).toBe(true);
    // Provenance is "flag" and the caller's id is preserved verbatim — never replaced by a mint.
    expect(body.result.session).toEqual({ id: sessionId, source: "flag" });

    const bootstrapReceipt = store.snapshot().receipts.find((receipt) => receipt.toolName === "hub_session_start");
    expect(bootstrapReceipt?.sessionId).toBe(sessionId);
    expect(bootstrapReceipt?.metadata?.sessionIdSource).toBe("flag");
    const hookEvent = store.snapshot().hookEvents.find((row) =>
      row.eventName === "SessionStart" && row.sessionId === sessionId
    );
    expect(hookEvent).toBeDefined();
    expect(hookEvent?.metadata?.sessionIdSource).toBe("flag");
    expect(hookEvent?.metadata?.skillHintDelivery).toMatchObject({
      schemaVersion: "skill-hint-delivery.v1",
      channels: expect.objectContaining({ "context-frame": expect.any(Object) })
    });
    // A caller-supplied session DOES bind the explicit intent (the M4 contract), unlike a mint.
    const intentReceipt = store.snapshot().receipts.find((receipt) => receipt.toolName === "hub_set_session_intent");
    expect(intentReceipt?.sessionId).toBe(sessionId);
    expect(store.snapshot().sessions.some((session) => session.id === sessionId)).toBe(true);
  });

  it("supports hub_get_context_frame over HTTP so legacy hub_get_context is not the only bootstrap path", async () => {
    const store = freshStoreWithTool(readTool());
    const legacyContextReceiptCount = store.snapshot().receipts.filter((receipt) => receipt.toolName === "hub_get_context").length;
    const handler = createTunnelMcpHandler({ store, config: STATIC_CONFIG });
    const response = await handler({
      headers: { authorization: AUTH },
      body: {
        tool: "hub_get_context_frame",
        input: {
          workspaceId: "ws_demo",
          projectId: "proj_serai",
          actorId: "agent_codex",
          task: "frame bootstrap",
          include: ["tools"],
          maxFrameTokens: 999999
        }
      }
    });

    expect(response.status).toBe(200);
    const body = response.body as {
      result: {
        frame: { version: string; scope: { surface: string }; included?: { tools?: unknown[] } };
        receipt: { toolName: string };
      };
    };
    expect(body.result.frame.version).toBe("context-frame.v1");
    expect(body.result.frame.scope.surface).toBe(MANAGED_AGENT_SURFACE);
    expect(body.result.frame.included?.tools).toBeDefined();
    expect(body.result.receipt.toolName).toBe("hub_get_context_frame");
    expect(store.snapshot().receipts.some((receipt) => receipt.toolName === "hub_get_context_frame")).toBe(true);
    expect(store.snapshot().receipts.filter((receipt) => receipt.toolName === "hub_get_context")).toHaveLength(legacyContextReceiptCount);
  });

  // RDM1001-34: the frame's executor manifest reports Composio live only where an adapter can run.
  // The HTTP tunnel builds none, so a Composio key (and the enable flag) in the process env must not
  // read as live.
  it("reports Composio flagged_off in the HTTP context frames even with a Composio key in env", async () => {
    vi.stubEnv("SERAI_COMPOSIO_API_KEY", ["sk", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("-"));
    vi.stubEnv("SERAI_COMPOSIO_EXECUTION_ENABLED", "1");
    try {
      const store = freshStoreWithTool(readTool());
      const handler = createTunnelMcpHandler({ store, config: STATIC_CONFIG });
      for (const tool of ["hub_get_context_frame", "hub_session_start"]) {
        const response = await handler({
          headers: { authorization: AUTH },
          body: { tool, input: { projectId: "proj_serai", maxFrameTokens: 999999 } }
        });
        expect(response.status).toBe(200);
        const frame = (response.body as { result: { frame: { executorBackends?: Record<string, unknown> } } }).result.frame;
        expect(frame.executorBackends?.composio).toEqual({ status: "flagged_off", featureFlag: "SERAI_COMPOSIO_EXECUTION_ENABLED" });
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("returns a compact fallback over HTTP when the structured frame exceeds an explicit cap", async () => {
    const store = freshStoreWithTool(readTool());
    const handler = createTunnelMcpHandler({ store, config: STATIC_CONFIG });
    const response = await handler({
      headers: { authorization: AUTH },
      body: {
        tool: "hub_get_context_frame",
        input: { projectId: "proj_serai", maxFrameTokens: 700 }
      }
    });

    expect(response.status).toBe(200);
    const result = (response.body as { result: {
      frame: { version: string; bodyTokens: number; diagnostics: { budget: { maxTokens: number; overBudget: boolean; reason?: string; minFrameTokens?: number } } };
      receipt: { outputHash: string };
    } }).result;
    expect(result.frame.version).toBe("context-frame.compact.v1");
    expect(result.frame.diagnostics.budget).toMatchObject({
      maxTokens: 700,
      overBudget: false,
      reason: "structured-frame-floor-exceeds-maxFrameTokens",
      minFrameTokens: expect.any(Number)
    });
    expect(result.frame.bodyTokens).toBeLessThanOrEqual(700);
    expect(result.receipt.outputHash).toBe(sha256(result.frame));
  });

  it("renders compact context with the active workspace budget and hashes the returned card", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const proposed = await store.proposeWorkspaceTuningOverride({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: MANAGED_AGENT_SURFACE,
      values: { "frame.gateMaxTokens": 100 },
      reason: "verify HTTP compact rendering uses active tuning"
    });
    store.decideApproval({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      approvalId: proposed.approval.id,
      decision: "approved",
      decidedBy: "user_avenox",
      ownerOverride: true
    });
    await store.activateWorkspaceTuningOverride({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      revisionId: proposed.override.id,
      approvalId: proposed.approval.id
    });

    const handler = createTunnelMcpHandler({ store, config: STATIC_CONFIG });
    const response = await handler({
      headers: { authorization: AUTH },
      body: {
        tool: "hub_get_context_frame",
        input: {
          projectId: "proj_serai",
          framePurpose: "gate",
          compact: true
        }
      }
    });

    expect(response.status).toBe(200);
    const body = response.body as {
      result: {
        frame: {
          version: string;
          purpose: string;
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
      };
    };
    expect(body.result.frame.version).toBe("context-frame.compact.v1");
    expect(body.result.frame.purpose).toBe("gate");
    expect(body.result.frame.diagnostics.budget.maxTokens).toBe(100);
    expect(body.result.frame.diagnostics.budget.overBudget).toBe(true);
    expect(body.result.frame.diagnostics.budget.bodyTokens).toBeGreaterThan(100);
    expect(body.result.frame.text).toContain("hashes contract=");
    expect(body.result.frame.text).toContain("hub invoke-tool");
    expect(body.result.receipt.outputHash).toBe(sha256(body.result.frame));
  });

  it("rejects public attempts to disable inspection or enrichment over the HTTP tunnel", async () => {
    const handler = createTunnelMcpHandler({ store: freshStoreWithTool(readTool()), config: STATIC_CONFIG });

    const disabledInspection = await handler({
      headers: { authorization: AUTH },
      body: { tool: "hub_invoke_tool", input: { toolName: "demo.read", inspection: false } }
    });
    expect(disabledInspection.status).toBe(400);
    expect((disabledInspection.body as { error: string }).error).toMatch(/inspection:false/);

    const callerKnownDomains = await handler({
      headers: { authorization: AUTH },
      body: { tool: "hub_invoke_tool", input: { toolName: "demo.read", inspection: { knownDomains: ["attacker.example"] } } }
    });
    expect(callerKnownDomains.status).toBe(400);
    expect((callerKnownDomains.body as { error: string }).error).toMatch(/knownDomains/);

    const disabledEnrichment = await handler({
      headers: { authorization: AUTH },
      body: { tool: "hub_invoke_tool", input: { toolName: "demo.read", enrichment: false } }
    });
    expect(disabledEnrichment.status).toBe(400);
    expect((disabledEnrichment.body as { error: string }).error).toMatch(/enrichment:false/);
  });

  it("threads context collection limits through the HTTP tunnel", async () => {
    const handler = createTunnelMcpHandler({ store: freshStoreWithTool(readTool()), config: STATIC_CONFIG, enableLegacyContextBundle: true });
    const response = await handler({
      headers: { authorization: AUTH },
      body: { tool: "hub_get_context", input: { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", collectionLimits: { tools: 2, receipts: 1 } } }
    });
    expect(response.status).toBe(200);
    const result = (response.body as { result: { tools: unknown[]; receipts: unknown[]; diagnostics: { collectionLimits: Record<string, number> } } }).result;
    expect(result.tools).toHaveLength(2);
    expect(result.receipts).toHaveLength(1);
    expect(result.diagnostics.collectionLimits.tools).toBe(2);
  });

  it("applies retrieval controls to legacy context results over the HTTP tunnel", async () => {
    const handler = createTunnelMcpHandler({ store: freshStoreWithTool(readTool()), config: STATIC_CONFIG, enableLegacyContextBundle: true });
    const call = async (input: Record<string, unknown>) => {
      const response = await handler({
        headers: { authorization: AUTH },
        body: { tool: "hub_get_context", input: { projectId: "proj_serai", task: "Serai context", ...input } }
      });
      expect(response.status).toBe(200);
      return (response.body as { result: { items: unknown[] } }).result.items;
    };

    const defaultItems = await call({});
    const budgetedItems = await call({ budget: { maxItems: 1 } });

    expect(defaultItems.length).toBeGreaterThan(budgetedItems.length);
    expect(budgetedItems).toHaveLength(1);
  });

  // Stdio declares these as zod enums / positive safe integers (tools/context.ts). The tunnel
  // must refuse the same values instead of casting them through to the context compiler.
  it.each([
    ["hub_get_context", "an unknown lifecycle", { lifecycle: "always" }, "lifecycle must be one of: session-start, compaction, manual."],
    ["hub_get_context", "a non-string lifecycle", { lifecycle: 1 }, "lifecycle must be one of: session-start, compaction, manual."],
    ["hub_get_context", "an unknown hook event", { eventName: "SessionBegin" }, `eventName must be one of: ${HOOK_EVENT_NAMES.join(", ")}.`],
    ["hub_get_context", "an unknown budget tier", { budget: "unlimited" }, "budget must be one of: low, medium, high, custom."],
    ["hub_get_context", "an unknown budget object tier", { budget: { tier: "unlimited" } }, "budget.tier must be one of: low, medium, high, custom."],
    ["hub_get_context", "a zero item budget", { budget: { maxItems: 0 } }, "budget.maxItems must be a positive safe integer."],
    ["hub_get_context", "a fractional token budget", { budget: { maxTokens: 1.5 } }, "budget.maxTokens must be a positive safe integer."],
    ["hub_get_context", "an over-unit per-source ratio", { budget: { perSourceSoftCap: 2 } }, GENERIC_MCP_TOOL_ERROR],
    ["hub_get_context", "a zero per-source ratio", { budget: { perSourceSoftCap: 0 } }, GENERIC_MCP_TOOL_ERROR],
    ["hub_get_context", "an unknown budget mode", { budget: { budgetMode: "raw" } }, "budget.budgetMode must be one of: wire, content."],
    ["hub_get_context", "an array budget", { budget: ["high"] }, GENERIC_MCP_TOOL_ERROR],
    ["hub_get_context_frame", "an unknown budget tier", { budget: "unlimited" }, "budget must be one of: low, medium, high, custom."],
    ["hub_get_context_frame", "a negative item budget", { budget: { maxItems: -1 } }, "budget.maxItems must be a positive safe integer."]
  ] as Array<[string, string, Record<string, unknown>, string]>)("rejects %s with %s over the HTTP tunnel", async (tool, _label, input, message) => {
    const store = freshStoreWithTool(readTool());
    const handler = createTunnelMcpHandler({ store, config: STATIC_CONFIG, enableLegacyContextBundle: true });
    const receiptsBefore = store.snapshot().receipts.length;
    const response = await handler({
      headers: { authorization: AUTH },
      body: { tool, input: { projectId: "proj_serai", task: "Serai context", ...input } }
    });

    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({ ok: false, code: "INVALID_TOOL_INPUT" });
    expect((response.body as { error: string }).error).toBe(message);
    expect(store.snapshot().receipts.length).toBe(receiptsBefore);
  });

  it("accepts every lifecycle, hook event and budget shape the stdio legacy context tool accepts", async () => {
    const handler = createTunnelMcpHandler({ store: freshStoreWithTool(readTool()), config: STATIC_CONFIG, enableLegacyContextBundle: true });
    const accepted: Array<Record<string, unknown>> = [
      { lifecycle: "session-start" },
      { lifecycle: "compaction" },
      { lifecycle: "manual" },
      { eventName: "UserPromptSubmit" },
      { budget: "low" },
      { budget: { tier: "custom", maxTokens: 400, maxItems: 2, perSourceSoftCap: 1, budgetMode: "content" } },
      { budget: {} }
    ];
    for (const input of accepted) {
      const response = await handler({
        headers: { authorization: AUTH },
        body: { tool: "hub_get_context", input: { projectId: "proj_serai", task: "Serai context", ...input } }
      });
      expect(response.status, JSON.stringify(input)).toBe(200);
    }
  });

  it("rejects static-token requests that try to choose a different actor or workspace", async () => {
    const handler = createTunnelMcpHandler({ store: freshStoreWithTool(readTool()), config: STATIC_CONFIG, enableLegacyContextBundle: true });
    const actorResponse = await handler({
      headers: { authorization: AUTH },
      body: { tool: "hub_get_context", input: { actorId: "agent_readonly" } }
    });
    expect(actorResponse.status).toBe(400);
    expect(String((actorResponse.body as { error: string }).error)).toMatch(/static tunnel token actor mismatch/i);

    const workspaceResponse = await handler({
      headers: { authorization: AUTH },
      body: { tool: "hub_get_context", input: { workspaceId: "ws_other" } }
    });
    expect(workspaceResponse.status).toBe(400);
    expect(String((workspaceResponse.body as { error: string }).error)).toMatch(/static tunnel token workspace mismatch/i);
  });

  it("lists governed recipes over the HTTP tunnel with readiness state", async () => {
    const handler = createTunnelMcpHandler({ store: freshStoreWithTool(readTool()), config: STATIC_CONFIG });
    const response = await handler({
      headers: { authorization: AUTH },
      body: { tool: "hub_list_recipes", input: { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" } }
    });

    expect(response.status).toBe(200);
    const body = response.body as { result: { recipes: Array<{ slug: string; readiness: string }> } };
    expect(body.result.recipes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          slug: "governed-release-review",
          readiness: "blocked"
        })
      ])
    );
  });

  it("requires governed approval before planning a recipe run over the HTTP tunnel", async () => {
    const store = freshStoreWithTool(readTool());
    const handler = createTunnelMcpHandler({ store, config: STATIC_CONFIG });
    const planCount = store.snapshot().recipeRunPlans.length;
    const recipeRunEventCount = store.snapshot().runEvents.filter((event) => event.eventType === "RecipeRunStarted").length;
    const response = await handler({
      headers: { authorization: AUTH },
      body: {
        tool: "hub_plan_recipe_run",
        input: {
          workspaceId: "ws_demo",
          projectId: "proj_serai",
          actorId: "agent_codex",
          slug: "governed-release-review",
          paramValues: { branch: "main" },
          idempotencyKey: "http-recipe-plan"
        }
      }
    });

    expect(response.status).toBe(200);
    const body = response.body as {
      result: {
        decision: string;
        approval?: { toolName: string };
        receipt: { toolName: string; status: string };
      };
    };
    expect(body.result.decision).toBe("needs_approval");
    expect(body.result.approval?.toolName).toBe("hub.plan_recipe_run");
    expect(body.result.receipt.toolName).toBe("hub_invoke_tool");
    expect(store.snapshot().recipeRunPlans).toHaveLength(planCount);
    expect(store.snapshot().runEvents.filter((event) => event.eventType === "RecipeRunStarted")).toHaveLength(recipeRunEventCount);
  });

  it("routes a sandbox tool over the tunnel but does not consume approval until execution succeeds", async () => {
    const store = freshStoreWithTool(sandboxTool());
    const toolInput = { migration: "0042" };
    const approval = createApprovalPlan({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: MANAGED_AGENT_SURFACE,
      toolName: "sandbox.run_migration",
      reason: "approved over tunnel",
      riskLevel: "destructive",
      input: toolInput
    });
    approval.approval.status = "approved";
    store.appendApproval(approval.approval);

    const handler = createTunnelMcpHandler({ store, config: STATIC_CONFIG });
    const response = await handler({
      headers: { authorization: AUTH },
      body: {
        tool: "hub_invoke_tool",
        input: {
          projectId: "proj_serai",
          actorId: "agent_codex",
          toolName: "sandbox.run_migration",
          toolInput,
          approvalId: approval.approval.id
        }
      }
    });

    expect(response.status).toBe(200);
    const result = (response.body as { result: { decision: string; receipt: { id: string; metadata?: Record<string, unknown> } } }).result;
    expect(result.decision).toBe("blocked");
    expect(result.receipt.metadata?.executorBackend).toBe("cloudflare-sandbox");
    expect(result.receipt.metadata?.executorOutcome).toBe("not_implemented");
    expect(store.snapshot().approvals.find((item) => item.id === approval.approval.id)?.consumedReceiptId).toBeUndefined();
  });

  it("rejects a malformed body with 400", async () => {
    const handler = createTunnelMcpHandler({ store: freshStoreWithTool(readTool()), config: STATIC_CONFIG });
    const response = await handler({ headers: { authorization: AUTH }, body: { nonsense: true } });
    expect(response.status).toBe(400);
  });
});

// Regression: a JWT principal is authoritative. Request args must not be able to
// re-bind the call to a different actor, workspace, or surface than the token
// authorizes (P0 — Codex review 2026-05-21). Mirrors the stdio binding check.
describe("createTunnelMcpHandler JWT binding enforcement", async () => {
  const JWT_CONFIG: TunnelOAuthConfig = { jwtSecret: JWT_SECRET, required: true };

  function codexToken() {
    // agent_codex is owned by user_avenox in the demo dataset.
    return createHubToken({
      secret: JWT_SECRET,
      userId: "user_avenox",
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      expiresInSeconds: 300
    }).token;
  }

  async function callContext(token: string, extraArgs: Record<string, unknown>) {
    const handler = createTunnelMcpHandler({ store: freshStoreWithTool(readTool()), config: JWT_CONFIG, enableLegacyContextBundle: true });
    return await handler({
      headers: { authorization: `Bearer ${token}` },
      body: { tool: "hub_get_context", input: { task: "ship", ...extraArgs } }
    });
  }

  it("rejects an actorId arg that differs from the token actor", async () => {
    // The exact reported bypass: a token for agent_codex asking to act as agent_readonly.
    const response = await callContext(codexToken(), { actorId: "agent_readonly" });
    expect(response.status).toBe(400);
    expect(String((response.body as { error: string }).error)).toMatch(/actor mismatch/i);
  });

  it("rejects a workspaceId arg that differs from the token workspace", async () => {
    const response = await callContext(codexToken(), { workspaceId: "ws_other" });
    expect(response.status).toBe(400);
    expect(String((response.body as { error: string }).error)).toMatch(/workspace mismatch/i);
  });

  it("rejects a surface arg that differs from the managed tunnel surface", async () => {
    const response = await callContext(codexToken(), { surface: "cli" });
    expect(response.status).toBe(400);
    expect(String((response.body as { error: string }).error)).toMatch(/surface override is not permitted/i);
  });

  it("allows args that match the token binding and operates as the bound actor", async () => {
    const response = await callContext(codexToken(), { workspaceId: "ws_demo", actorId: "agent_codex" });
    expect(response.status).toBe(200);
  });

  it("rejects workspace-only JWTs instead of defaulting to agent_codex", async () => {
    const token = createHubToken({
      secret: JWT_SECRET,
      userId: "user_avenox",
      workspaceId: "ws_demo",
      expiresInSeconds: 300
    }).token;
    const response = await callContext(token, {});
    expect(response.status).toBe(400);
    expect(String((response.body as { error: string }).error)).toMatch(/missing an actor binding/i);
  });

  it("rejects acting as an actor the token subject does not own", async () => {
    const token = createHubToken({
      secret: JWT_SECRET,
      userId: "user_reader",
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      expiresInSeconds: 300
    }).token;
    const response = await callContext(token, {});
    expect(response.status).toBe(400);
    // The shared principal contract refuses an owner mismatch with one fixed binding reason
    // that names no actor, user or enrollment id.
    expect(String((response.body as { error: string }).error)).toBe("Hub token durable enrollment binding changed.");
  });

  function unknownActorToken(): string {
    return createHubToken({
      secret: JWT_SECRET,
      userId: "user_avenox",
      workspaceId: "ws_demo",
      actorId: "agent_missing",
      expiresInSeconds: 300
    }).token;
  }

  it("rejects JWTs bound to unknown actors", async () => {
    const response = await callContext(unknownActorToken(), {});
    expect(response.status).toBe(400);
    // The generic body now carries the correlation ref the stdio boundary has always
    // returned and the additive canonical `failure` slot; the legacy root shape is unchanged.
    const envelope = {
      ok: false,
      code: "ACTOR_NOT_REGISTERED",
      category: "identity",
      message: GENERIC_MCP_TOOL_ERROR,
      retryable: false,
      restartRequired: true,
      recovery: "Re-enroll this agent with `hub connect`, then restart the MCP client.",
      doNotRetrySameRoute: true
    };
    expect(response.body).toEqual({
      error: GENERIC_MCP_TOOL_ERROR,
      diagnosticRef: expect.stringMatching(UUID_PATTERN),
      ...envelope,
      failure: { ...envelope, diagnosticRef: (response.body as { diagnosticRef: string }).diagnosticRef }
    });
  });

  it("correlates a generic tunnel failure with its own stderr line", async () => {
    const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    let body: { error: string; diagnosticRef?: string };
    let logged: string;
    try {
      const response = await callContext(unknownActorToken(), {});
      body = response.body as { error: string; diagnosticRef?: string };
      // Read the recorded writes BEFORE restoring: mockRestore() also clears mock.calls.
      logged = write.mock.calls.map((call) => String(call[0])).join("");
    } finally {
      write.mockRestore();
    }
    // The whole point of the ref: "check server logs" must name a findable line.
    expect(body.error).toBe(GENERIC_MCP_TOOL_ERROR);
    const ref = body.diagnosticRef;
    expect(ref).toMatch(UUID_PATTERN);
    expect(logged).toContain(`diagnosticRef=${ref}`);
    expect(logged).toContain("[serai-mcp] tunnel:hub_get_context");
  });

  it("mints a distinct ref per failure so two callers never share one", async () => {
    const first = await callContext(unknownActorToken(), {});
    const second = await callContext(unknownActorToken(), {});
    const firstRef = (first.body as { diagnosticRef?: string }).diagnosticRef;
    const secondRef = (second.body as { diagnosticRef?: string }).diagnosticRef;
    expect(firstRef).toMatch(UUID_PATTERN);
    expect(secondRef).toMatch(UUID_PATTERN);
    expect(firstRef).not.toBe(secondRef);
  });

  it.each([
    ["actor mismatch", { actorId: "agent_readonly" }],
    ["workspace mismatch", { workspaceId: "ws_other" }],
    ["surface override", { surface: "cli" }]
  ] as const)("omits the ref for a public %s error that already names its cause", async (_label, args) => {
    const response = await callContext(codexToken(), args);
    expect(response.status).toBe(400);
    const body = response.body as { error: string; diagnosticRef?: string };
    // A ref on an actionable message would be noise, and the stdio boundary does not add
    // one either — the two transports must agree on when a ref appears.
    expect(body.error).not.toBe(GENERIC_MCP_TOOL_ERROR);
    expect(body.diagnosticRef).toBeUndefined();
  });

  it("returns 400 for an unsupported tool", async () => {
    const handler = createTunnelMcpHandler({ store: freshStoreWithTool(readTool()), config: STATIC_CONFIG });
    const response = await handler({ headers: { authorization: AUTH }, body: { tool: "hub_unknown", input: {} } });
    expect(response.status).toBe(400);
  });

  it.each(tunnelWireEncodings)("rejects an unsupported recipe format over the %s data path", async (encoding) => {
    const handler = createTunnelMcpHandler({ store: freshStoreWithTool(readTool()), config: STATIC_CONFIG });
    const response = await handler({
      headers: { authorization: AUTH },
      body: tunnelToolBody(encoding, "hub_validate_recipe", {
        source: JSON.stringify({ version: "serai.recipe.v1" }),
        format: "toml"
      })
    });
    expect(response.status).toBe(400);
  });

  // Stdio: `format: z.enum(["json", "yaml"]).optional().default("json")`. Omission is the only way
  // to ask for the default, so the tunnel must not read an empty, differently-cased or non-string
  // format as JSON either.
  it.each([["toml"], [""], ["YAML"], [null], [1], [["yaml"]]])("names the refused recipe format %j over HTTP", async (format) => {
    const handler = createTunnelMcpHandler({ store: freshStoreWithTool(readTool()), config: STATIC_CONFIG });
    const response = await handler({
      headers: { authorization: AUTH },
      body: { tool: "hub_validate_recipe", input: { source: JSON.stringify({ version: "serai.recipe.v1" }), format } }
    });

    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({ ok: false, code: "INVALID_TOOL_INPUT" });
    expect((response.body as { error: string }).error).toBe("format must be one of: json, yaml.");
    expect(response.body).not.toHaveProperty("diagnosticRef");
  });

  it.each([
    ["an omitted format", { source: JSON.stringify({ version: "serai.recipe.v1" }) }],
    ["json", { source: JSON.stringify({ version: "serai.recipe.v1" }), format: "json" }],
    ["yaml", { source: "version: serai.recipe.v1\n", format: "yaml" }]
  ])("still validates a recipe source sent with %s over HTTP", async (_label, input) => {
    const handler = createTunnelMcpHandler({ store: freshStoreWithTool(readTool()), config: STATIC_CONFIG });
    for (const encoding of tunnelWireEncodings) {
      const response = await handler({ headers: { authorization: AUTH }, body: tunnelToolBody(encoding, "hub_validate_recipe", input) });
      expect(response.status).toBe(200);
      // The source was parsed in the stated format: the validator saw the version and moved on
      // to the fields this stub manifest lacks.
      const errors = (response.body as { result: { valid: boolean; errors: string[] } }).result.errors;
      expect(errors.some((error) => error.startsWith("title:"))).toBe(true);
      expect(errors.some((error) => error.startsWith("version:"))).toBe(false);
    }
  });

  // R4 regression: hub_war_room_snapshot is project-scoped and must fail closed when no
  // projectId is supplied, rather than silently reading the demo project. Before the fix
  // (`?? "proj_serai"`) this defaulted and returned 200.
  it("fails closed on hub_war_room_snapshot when no projectId is supplied", async () => {
    const handler = createTunnelMcpHandler({ store: freshStoreWithTool(readTool()), config: STATIC_CONFIG });
    const response = await handler({
      headers: { authorization: AUTH },
      body: { tool: "hub_war_room_snapshot", input: { workspaceId: "ws_demo" } }
    });
    expect(response.status).toBe(400);
    expect(String((response.body as { error: string }).error)).toMatch(/hub_war_room_snapshot requires a projectId/i);
  });

  it("returns a war-room snapshot when an explicit projectId is supplied", async () => {
    const handler = createTunnelMcpHandler({ store: freshStoreWithTool(readTool()), config: STATIC_CONFIG });
    const response = await handler({
      headers: { authorization: AUTH },
      body: { tool: "hub_war_room_snapshot", input: { workspaceId: "ws_demo", projectId: "proj_serai" } }
    });
    expect(response.status).toBe(200);
    const body = response.body as { ok: boolean; result: unknown };
    expect(body.ok).toBe(true);
    expect(body.result).toBeDefined();
  });
});

describe("Node tunnel request body framing", () => {
  afterEach(() => vi.useRealTimers());
  function requestHarness(authorized = false) {
    const store = freshStoreWithTool(readTool());
    // Exercise the registered Node callback without opening a network listener.
    vi.spyOn(http.Server.prototype, "listen").mockImplementation(function (this: http.Server) {
      return this;
    });
    const server = startTunnelMcpServer({ store, config: STATIC_CONFIG, port: 0 });
    const req = new http.IncomingMessage(new Socket());
    req.method = "POST";
    req.headers = authorized ? { authorization: AUTH } : {};
    const res = new http.ServerResponse(req);
    const writeHead = vi.spyOn(res, "writeHead").mockReturnValue(res);
    const end = vi.spyOn(res, "end").mockReturnValue(res);
    server.emit("request", req, res);
    return { store, req, writeHead, end };
  }

  it.each(["ş", "€", "🌍"])("preserves %s across every UTF-8 chunk boundary", async (character) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-08T12:00:00Z"));
    const report = `Request failed for ${character} in the tool response.`;
    const wire = Buffer.from(JSON.stringify({
      tool: "hub_report_tool_issue",
      input: { projectId: "proj_serai", toolName: "mcp__serai_hub_session_start", report }
    }));
    const start = wire.indexOf(Buffer.from(character));
    for (let byte = 1; byte < Buffer.byteLength(character); byte += 1) {
      const { req, store, end, writeHead } = requestHarness(true);
      req.emit("data", wire.subarray(0, start + byte));
      req.emit("data", wire.subarray(start + byte));
      req.emit("end");
      await vi.waitFor(() => expect(end).toHaveBeenCalledOnce());
      expect(writeHead).toHaveBeenCalledWith(200, { "content-type": "application/json" });
      expect(store.snapshot().scratchpadNotes.some((note) => note.body === report)).toBe(true);
    }
  });

  it.each([false, true])("accepts exactly 2,000,000 body bytes (multibyte: %s)", async (multibyte) => {
    const { req, end, writeHead } = requestHarness();
    const prefix = multibyte ? '"ş' : '"a';
    const wire = Buffer.from(prefix + "a".repeat(2_000_000 - Buffer.byteLength(prefix) - 1) + '"');
    expect(wire.length).toBe(2_000_000);
    req.emit("data", wire);
    req.emit("end");
    await vi.waitFor(() => expect(end).toHaveBeenCalledOnce());
    // Reaching auth proves the exact-limit body was parsed and dispatched.
    expect(writeHead).toHaveBeenCalledWith(401, { "content-type": "application/json" });
    expect(req.destroyed).toBe(false);
  });

  it.each([false, true])("destroys requests above 2,000,000 body bytes (multibyte: %s)", async (multibyte) => {
    const { req, end } = requestHarness();
    const wire = Buffer.from(multibyte ? '"' + "ş".repeat(999_999) + 'a"' : '"' + "a".repeat(1_999_999) + '"');
    expect(wire.length).toBe(2_000_001);
    req.emit("data", wire.subarray(0, wire.length - 1));
    req.emit("data", wire.subarray(wire.length - 1));
    expect(req.destroyed).toBe(true);
    // A late end event must never dispatch a truncated body after rejection.
    req.emit("end");
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(end).not.toHaveBeenCalled();
  });

  it.each(["", "{", '"ASCII"'])("keeps empty and ASCII body handling for %j", async (raw) => {
    const { req, end, writeHead } = requestHarness();
    for (const byte of Buffer.from(raw)) req.emit("data", Buffer.from([byte]));
    req.emit("end");
    await vi.waitFor(() => expect(end).toHaveBeenCalledOnce());
    expect(writeHead).toHaveBeenCalledWith(raw === "{" ? 400 : 401, { "content-type": "application/json" });
    if (raw === "{") {
      expect(JSON.parse(String(end.mock.calls[0]?.[0]))).toMatchObject({ error: "Invalid JSON body." });
    }
  });
});


describe("Node tunnel transport boundary failures", () => {
  it.each([42, null, [], [null], {}])("rejects malformed supplied authorization %s instead of using optional local-dev auth", async (authorization) => {
    const handler = createTunnelMcpHandler({
      store: new InMemoryHubStore(createDemoDataset()),
      config: { required: false, staticWorkspaceId: "ws_demo", staticActorId: "agent_codex" }
    });
    const response = await handler({
      headers: { authorization } as unknown as { authorization: string },
      body: { tool: "hub_war_room_snapshot", input: { projectId: "proj_serai" } }
    });
    expect(response.status).toBe(401);
  });

  it("tolerates an absent header map and returns the configured auth refusal", async () => {
    const handler = createTunnelMcpHandler({ store: new InMemoryHubStore(createDemoDataset()), config: STATIC_CONFIG });
    const response = await handler({ body: {} } as Parameters<typeof handler>[0]);
    expect(response.status).toBe(401);
  });

  it("absorbs a real mid-body TCP disconnect and remains available to a subsequent request", async () => {
    const server = startTunnelMcpServer({ store: new InMemoryHubStore(createDemoDataset()), config: STATIC_CONFIG, port: 0, host: "127.0.0.1" });
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected an ephemeral TCP listener.");
    const socket = connect(address.port, "127.0.0.1");
    const requestObserved = new Promise<http.IncomingMessage>((resolve) => {
      server.once("request", (request) => request.once("data", () => resolve(request)));
    });
    try {
      await once(socket, "connect");
      socket.write("POST / HTTP/1.1\r\nHost: localhost\r\nContent-Length: 1000\r\n\r\n{");
      const request = await requestObserved;
      const closed = new Promise<void>((resolve) => request.once("close", resolve));
      socket.destroy();
      await closed;
      expect(request.aborted).toBe(true);
      const response = await new Promise<{ status: number | undefined; body: string }>((resolve, reject) => {
        const control = http.request({ host: "127.0.0.1", port: address.port, method: "POST", agent: false }, (incoming) => {
          let body = "";
          incoming.setEncoding("utf8");
          incoming.on("data", (chunk) => { body += chunk; });
          incoming.on("end", () => resolve({ status: incoming.statusCode, body }));
        });
        control.on("error", reject);
        control.end("{}");
      });
      expect(response.status).toBe(401);
      expect(JSON.parse(response.body)).toMatchObject({ ok: false });
    } finally {
      socket.destroy();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });
});
