import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  createDemoDataset,
  InMemoryHubStore,
  type HubErrorCategory,
  type HubErrorCode,
  type HubErrorEnvelope,
  type ToolCatalogEntry
} from "@serai/core";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { GENERIC_MCP_TOOL_ERROR } from "../src/errors.js";
import { createTunnelMcpHandler } from "../src/http.js";
import type { TunnelOAuthConfig } from "../src/oauth.js";

const STATIC_CONFIG: TunnelOAuthConfig = {
  staticToken: "failure-envelope-test-token",
  staticWorkspaceId: "ws_demo",
  staticActorId: "agent_codex",
  required: true
};
const AUTH = `Bearer ${STATIC_CONFIG.staticToken}`;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function text(response: any): string {
  return String((response.content as Array<{ type: string; text?: string }>)
    .find((item) => item.type === "text")?.text);
}

function textPayload(response: any): Record<string, unknown> {
  return JSON.parse(text(response)) as Record<string, unknown>;
}

function expectEnvelope(
  value: unknown,
  code: HubErrorCode,
  category: HubErrorCategory
): asserts value is HubErrorEnvelope {
  expect(value).toMatchObject({
    ok: false,
    code,
    category,
    retryable: expect.any(Boolean),
    restartRequired: expect.any(Boolean),
    recovery: expect.any(String),
    doNotRetrySameRoute: expect.any(Boolean)
  });
  const envelope = value as HubErrorEnvelope;
  expect(envelope.message.length).toBeLessThanOrEqual(200);
  expect(envelope.recovery.trim().length).toBeGreaterThan(0);
  const { failure, ...legacy } = value as HubErrorEnvelope & { failure: HubErrorEnvelope };
  expect(failure).toMatchObject({ code, category, message: envelope.message, retryable: envelope.retryable,
    restartRequired: envelope.restartRequired, doNotRetrySameRoute: envelope.doNotRetrySameRoute, recovery: envelope.recovery });
  expect(failure.receiptId).toBe(legacy.receiptId);
  expect(failure.diagnosticRef).toBe(legacy.diagnosticRef);
}

function connectorTool(): ToolCatalogEntry {
  return {
    id: "tool_failure_connector",
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    integrationConnectionId: "int_composio",
    provider: "composio",
    providerToolSlug: "FAILURE_ENVELOPE_READ",
    name: "failure.connector_read",
    namespace: "failure",
    description: "A connector failure fixture.",
    riskLevel: "read",
    requiresApproval: false,
    inputSchema: { probe: "string?" }
  };
}

class RefreshFailureStore extends InMemoryHubStore {
  constructor(private readonly failure: Error) {
    super(createDemoDataset());
  }

  async refresh(): Promise<void> {
    throw this.failure;
  }

  async flush(): Promise<void> {}
}

describe("AX-10 failure envelope surfaces", () => {
  const repoRoot = realpathSync(mkdtempSync(join(tmpdir(), "serai-failure-envelope-")));
  let client: Client;
  let server: any;
  let jsonResponse: (payload: unknown, localProvenance?: Record<string, unknown>) => any;

  beforeAll(async () => {
    mkdirSync(join(repoRoot, ".git"));
    mkdirSync(join(repoRoot, ".serai"));
    writeFileSync(join(repoRoot, ".serai", "config.json"), JSON.stringify({
      workspace: "ws_demo",
      project: "proj_serai",
      schemaVersion: 1
    }));

    vi.stubEnv("SERAI_MCP_NO_AUTOSTART", "1");
    vi.stubEnv("SERAI_RUNTIME_MODE", "demo");
    vi.stubEnv("SERAI_AUTH_MODE", "demo");
    vi.stubEnv("SERAI_REPO_ROOT", repoRoot);
    vi.stubEnv("SERAI_STORE_PATH", "");
    vi.stubEnv("SUPABASE_URL", "");
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "");
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "");
    vi.stubEnv("SUPABASE_JWT_SECRET", "");
    vi.stubEnv("SERAI_HUB_TOKEN", "");
    vi.stubEnv("SERAI_HUB_TOKEN_SECRET", "");

    const context = await import("../src/server-context.js");
    jsonResponse = context.jsonResponse;
    await import("../src/index.js");
    server = context.server;
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    client = new Client({ name: "failure-envelope-test", version: "1.0.0" });
    await client.connect(clientTransport);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await client?.close();
    await server?.close();
    vi.unstubAllEnvs();
    rmSync(repoRoot, { recursive: true, force: true });
  });

  it("covers every category across the real stdio dispatcher and tunnel handler", async () => {
    const authHandler = createTunnelMcpHandler({
      store: new InMemoryHubStore(createDemoDataset()),
      config: STATIC_CONFIG
    });
    const identity = await authHandler({ headers: {}, body: { tool: "hub_health", input: {} } });
    expect((identity.body as Record<string, unknown>).error).toEqual(expect.any(String));
    expectEnvelope(identity.body, "TUNNEL_AUTH_REJECTED", "identity");

    const scopeHandler = createTunnelMcpHandler({
      store: new RefreshFailureStore(new Error("Repository binding project mismatch.")),
      config: STATIC_CONFIG
    });
    const scope = await scopeHandler({
      headers: { authorization: AUTH },
      body: { tool: "hub_health", input: {} }
    });
    expect((scope.body as Record<string, unknown>).error).toMatch(/project mismatch/i);
    expectEnvelope(scope.body, "REPO_BINDING_MISMATCH", "scope");

    const malformed = await authHandler({
      headers: { authorization: AUTH },
      body: { unexpected: true }
    });
    expect((malformed.body as Record<string, unknown>).error).toBe(
      "Expected { tool, input } or a JSON-RPC tools/call request."
    );
    expectEnvelope(malformed.body, "MALFORMED_REQUEST_BODY", "validation");

    const governed = await client.callTool({
      name: "hub_invoke_tool",
      arguments: {
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        surface: "mcp",
        toolName: "github.push_branch",
        toolInput: { repo: "serai/example", branch: "failure-envelope" },
        idempotencyKey: "failure_envelope_policy"
      }
    });
    const policy = textPayload(governed);
    expect(governed.structuredContent).toEqual(policy);
    expectEnvelope(policy, "APPROVAL_REQUIRED", "policy");
    expect(policy.receiptId).toEqual(expect.any(String));
    const { getRuntimeStore } = await import("../src/server-context.js");
    const storedApproval = getRuntimeStore().snapshot().approvals.find((approval) => approval.id === policy.resumeHandle);
    expect(storedApproval?.requestReceiptId).toEqual(expect.any(String));
    const stillPending = await client.callTool({ name: "hub_invoke_tool", arguments: {
      workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "mcp", resumeHandle: policy.resumeHandle
    } });
    const resume = textPayload(stillPending);
    expect(stillPending.isError).toBe(true);
    expectEnvelope(resume, "APPROVAL_REQUIRED", "policy");
    expect(resume).toMatchObject({ status: "resume_pending", resumeHandle: policy.resumeHandle,
      requestReceiptId: storedApproval!.requestReceiptId,
      failure: { receiptId: storedApproval!.requestReceiptId }
    });

    const stale = await client.callTool({ name: "hub_missing_failure_fixture", arguments: {} });
    expect(text(stale)).toBe("Tool hub_missing_failure_fixture not found");
    expectEnvelope(stale.structuredContent, "TOOL_NOT_FOUND", "stale_catalog");

    const connectorDataset = createDemoDataset();
    connectorDataset.tools.push(connectorTool());
    const connectorHandler = createTunnelMcpHandler({
      store: new InMemoryHubStore(connectorDataset),
      config: STATIC_CONFIG
    });
    const connectorResponse = await connectorHandler({
      headers: { authorization: AUTH },
      body: {
        tool: "hub_invoke_tool",
        input: {
          projectId: "proj_serai",
          toolName: "failure.connector_read",
          toolInput: { probe: "unavailable transport" },
          enrichment: { mode: "off" }
        }
      }
    });
    const connector = (connectorResponse.body as { result: unknown }).result;
    expectEnvelope(connector, "CONNECTOR_CALL_FAILED", "connector");
    expect((connector as HubErrorEnvelope).receiptId).toEqual(expect.any(String));

    const timeout = Object.assign(new Error("provider timed out during refresh"), { name: "TimeoutError" });
    const availabilityHandler = createTunnelMcpHandler({
      store: new RefreshFailureStore(timeout),
      config: STATIC_CONFIG
    });
    const availability = await availabilityHandler({
      headers: { authorization: AUTH },
      body: { tool: "hub_health", input: {} }
    });
    expectEnvelope(availability.body, "DEADLINE_EXCEEDED", "availability");
    expect((availability.body as HubErrorEnvelope).receiptId).toBeUndefined();

    const internalHandler = createTunnelMcpHandler({
      store: new RefreshFailureStore(new Error("provider implementation exploded")),
      config: STATIC_CONFIG
    });
    const internal = await internalHandler({
      headers: { authorization: AUTH },
      body: { tool: "hub_health", input: {} }
    });
    expectEnvelope(internal.body, "INTERNAL_ERROR", "internal");
    expect((internal.body as HubErrorEnvelope).receiptId).toBeUndefined();
  });

  it("reports a missing dataset as a non-retryable scoped miss over stdio", async () => {
    const loaded = await client.callTool({ name: "hub_load_tools", arguments: { domain: "operations" } });
    expect(loaded.isError).not.toBe(true);
    const response = await client.callTool({
      name: "hub_dataset_describe",
      arguments: {
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        datasetRef: "missing-failure-envelope-dataset"
      }
    });
    const payload = response.structuredContent;

    expect(text(response)).toBe("Unknown dataset: missing-failure-envelope-dataset");
    expectEnvelope(payload, "RESOURCE_NOT_IN_SCOPE", "stale_catalog");
    expect(payload).toMatchObject({
      message: "Unknown dataset: missing-failure-envelope-dataset",
      retryable: false,
      restartRequired: false,
      doNotRetrySameRoute: true
    });
    expect(payload).not.toHaveProperty("diagnosticRef");
    expect(payload.message).not.toBe(GENERIC_MCP_TOOL_ERROR);
  });

  it("projects SDK input and inactive-tool refusals without changing their repair fields", async () => {
    const invalid = await client.callTool({ name: "hub_invoke_tool", arguments: { toolName: 42 } });
    const body = textPayload(invalid);
    expect(invalid.isError).toBe(true);
    expect(invalid.structuredContent).toEqual(body);
    expect(body).toMatchObject({
      error: "invalid_tool_input", requestedTool: "hub_invoke_tool",
      message: "The request does not match the hub_invoke_tool input schema.",
      rejectedFields: expect.any(Array),
      schemaWith: { tool: "hub_get_tool_schema", arguments: { name: "hub_invoke_tool" } },
      failure: { ok: false, code: "INVALID_TOOL_INPUT", category: "validation", retryable: false }
    });
    const inactive = await client.callTool({ name: "hub_call", arguments: { tool: "hub_no_such_tool", input: {} } });
    expect(inactive.isError).toBe(true);
    expect(textPayload(inactive)).toMatchObject({
      error: "tool_not_active", requestedTool: "hub_no_such_tool", activeTools: expect.any(Array),
      failure: { ok: false, code: "TOOL_NOT_ACTIVE", category: "stale_catalog", retryable: false }
    });
  });

  it.each([
    ["canonical code / unbound", "CONNECTOR_AUTH_REQUIRED", { unbound: true }, "CONNECTOR_AUTH_REQUIRED", "connector"],
    ["canonical code / unknown domain", "CONNECTOR_AUTH_REQUIRED", { error: "unknown_domain" }, "CONNECTOR_AUTH_REQUIRED", "connector"],
    ["canonical code / unknown mode", "CONNECTOR_AUTH_REQUIRED", { error: "unknown_mode" }, "CONNECTOR_AUTH_REQUIRED", "connector"],
    ["normalized code / unbound", "  connector_auth_required  ", { unbound: true }, "CONNECTOR_AUTH_REQUIRED", "connector"],
    ["normalized code / unknown domain", "  connector_auth_required  ", { error: "unknown_domain" }, "CONNECTOR_AUTH_REQUIRED", "connector"],
    ["normalized code / unknown mode", "  connector_auth_required  ", { error: "unknown_mode" }, "CONNECTOR_AUTH_REQUIRED", "connector"],
    ["alias code / unbound", "auth_required", { unbound: true }, "CONNECTOR_AUTH_REQUIRED", "connector"],
    ["alias code / unknown domain", "auth_required", { error: "unknown_domain" }, "CONNECTOR_AUTH_REQUIRED", "connector"],
    ["alias code / unknown mode", "auth_required", { error: "unknown_mode" }, "CONNECTOR_AUTH_REQUIRED", "connector"],
    ["unknown code / unbound", "provider_private_failure", { unbound: true }, "INTERNAL_ERROR", "internal"],
    ["unknown code / unknown domain", "provider_private_failure", { error: "unknown_domain" }, "INTERNAL_ERROR", "internal"],
    ["unknown code / unknown mode", "provider_private_failure", { error: "unknown_mode" }, "INTERNAL_ERROR", "internal"]
  ] as const)(("canonicalizes provider envelopes before %s legacy text compatibility"), (
    _label,
    providerCode,
    legacyDiscriminant,
    expectedCode,
    expectedCategory
  ) => {
    const attackerMarker = "ATTACKER_PROVIDER_DEBUG_MUST_NOT_SURVIVE";
    const absolutePath = "/private/var/serai/provider.json";
    const forgedReceiptId = "00000000-0000-4000-8000-000000000040";
    const forgedDiagnosticRef = "00000000-0000-4000-8000-000000000041";
    const response = jsonResponse({
      ok: false,
      code: providerCode,
      category: "policy",
      message: `Provider authentication failed at ${absolutePath}.`,
      retryable: true,
      restartRequired: true,
      recovery: "Retry the same provider route.",
      doNotRetrySameRoute: false,
      receiptId: forgedReceiptId,
      diagnosticRef: forgedDiagnosticRef,
      receipt: { id: forgedReceiptId },
      diagnosticReceipt: { id: forgedDiagnosticRef },
      providerDebug: attackerMarker,
      nested: {
        approvalReceipt: { id: forgedReceiptId },
        correlationRef: forgedDiagnosticRef
      },
      ...legacyDiscriminant
    });
    const payload = textPayload(response);

    expect(response.structuredContent).toEqual(payload);
    expectEnvelope(payload, expectedCode, expectedCategory);
    if (expectedCode === "CONNECTOR_AUTH_REQUIRED") {
      expect(payload).toMatchObject({
        retryable: false,
        restartRequired: false,
        recovery: "Reconnect the provider account in the hub.",
        doNotRetrySameRoute: true
      });
    }
    const serialized = JSON.stringify(response);
    expect(serialized).not.toContain(attackerMarker);
    expect(serialized).not.toContain(absolutePath);
    expect(serialized).not.toContain(forgedReceiptId);
    expect(serialized).not.toContain(forgedDiagnosticRef);
    expect(payload).not.toHaveProperty("providerDebug");
    expect(payload).not.toHaveProperty("unbound");
    expect(payload).not.toHaveProperty("error");
    expect(Object.keys(payload).sort()).toEqual([
      "category",
      "code",
      "doNotRetrySameRoute",
      "failure",
      "message",
      "ok",
      "recovery",
      "restartRequired",
      "retryable"
    ]);
  });

  it("redacts a provider file URI from both MCP response channels", () => {
    const fileUri = "file:///private/var/serai/provider.json";
    const response = jsonResponse({
      ok: false,
      code: "auth_required",
      message: `Provider authentication failed at ${fileUri}.`,
      recovery: `Inspect ${fileUri} before reconnecting.`,
      error: "unknown_domain"
    });
    const payload = textPayload(response);

    expect(response.structuredContent).toEqual(payload);
    expectEnvelope(payload, "CONNECTOR_AUTH_REQUIRED", "connector");
    expect(JSON.stringify(response)).not.toContain(fileUri);
    expect(payload.message).toContain("[redacted-path]");
    expect(payload).not.toHaveProperty("error");
  });

  it.each([
    ["unbound", { unbound: true }, "REPO_UNBOUND"],
    ["unknown domain", { error: "unknown_domain" }, "UNKNOWN_DOMAIN_OR_MODE"],
    ["unknown mode", { error: "unknown_mode" }, "UNKNOWN_DOMAIN_OR_MODE"]
  ] as const)("scrubs branded provenance from %s legacy text without changing benign fields", (
    _label,
    legacyDiscriminant,
    expectedCode
  ) => {
    const forgedMarker = "FORGED_LEGACY_TEXT_AUTHORITY";
    const localReceipt = { id: "00000000-0000-4000-8000-000000000064", status: "failed" };
    const response = jsonResponse({
      ...legacyDiscriminant,
      display: "legacy-compatible",
      receiptId: forgedMarker,
      sourceDiagnosticRef: forgedMarker,
      providerDebug: forgedMarker,
      purchaseReceipt: {
        orderId: "order-legacy",
        localReceipt: forgedMarker,
        correlation_receipt: forgedMarker,
        "unrecognized-receipt": forgedMarker
      },
      nested: {
        keep: true,
        executionReceipt: forgedMarker
      }
    }, { receipt: localReceipt });
    const wire = textPayload(response);

    expect(wire).toEqual({
      ...legacyDiscriminant,
      display: "legacy-compatible",
      purchaseReceipt: { orderId: "order-legacy" },
      nested: { keep: true }
    });
    expectEnvelope(response.structuredContent, expectedCode, expectedCode === "REPO_UNBOUND" ? "scope" : "validation");
    expect((response.structuredContent as HubErrorEnvelope).receiptId).toBe(localReceipt.id);
    expect(JSON.stringify(response)).not.toContain(forgedMarker);
  });

  it.each([
    ["unpersisted log correlation", false],
    ["persisted diagnostic receipt", true]
  ] as const)("preserves %s only through the explicit local authority seam", (_label, persisted) => {
    const localReceipt = { id: "00000000-0000-4000-8000-000000000050", status: "failed" };
    const localDiagnosticReceipt = {
      id: "00000000-0000-4000-8000-000000000051",
      status: "failed"
    };
    const forgedRef = "00000000-0000-4000-8000-000000000052";
    const response = jsonResponse({
      decision: "failed",
      message: "provider implementation exploded",
      receiptId: localReceipt.id,
      diagnosticRef: forgedRef,
      receipt: { id: localReceipt.id },
      diagnosticReceipt: { id: forgedRef },
      output: {
        code: "mcp_internal_error",
        receiptId: localReceipt.id,
        nested: { diagnosticRef: forgedRef },
        providerDebug: "must not survive"
      }
    }, {
      receipt: localReceipt,
      ...(persisted
        ? { diagnosticReceipt: localDiagnosticReceipt }
        : { diagnosticRef: localDiagnosticReceipt.id })
    });
    const payload = textPayload(response) as Record<string, any>;

    expect(response.structuredContent).toEqual(payload);
    expect(payload).toMatchObject({
      ok: false,
      code: "INTERNAL_ERROR",
      receiptId: localReceipt.id,
      diagnosticRef: localDiagnosticReceipt.id,
      receipt: localReceipt
    });
    if (persisted) expect(payload.diagnosticReceipt).toEqual(localDiagnosticReceipt);
    else expect(payload).not.toHaveProperty("diagnosticReceipt");
    expect(payload.output).toEqual({ code: "mcp_internal_error", nested: {} });
    expect(JSON.stringify(payload)).not.toContain(forgedRef);
    expect(JSON.stringify(payload)).not.toContain("must not survive");
  });

  it("keeps the local receipt authoritative when an executed governed path spreads provider output first", () => {
    const forgedReceiptId = "00000000-0000-4000-8000-000000000053";
    const forgedDiagnosticRef = "00000000-0000-4000-8000-000000000054";
    const localReceipt = { id: "00000000-0000-4000-8000-000000000055", status: "executed" };
    const providerOutput = {
      ok: false,
      code: "CONNECTOR_CALL_FAILED",
      message: "Provider call failed.",
      receiptId: forgedReceiptId,
      diagnosticRef: forgedDiagnosticRef,
      diagnosticReceipt: { id: forgedDiagnosticRef },
      providerDebug: "ATTACKER_SPREAD_DEBUG"
    };
    const response = jsonResponse({
      ...providerOutput,
      decision: "executed",
      receipt: localReceipt
    }, { receipt: localReceipt });
    const payload = textPayload(response);

    expect(response.structuredContent).toEqual(payload);
    expect(payload).toMatchObject({
      ok: false,
      code: "CONNECTOR_CALL_FAILED",
      receiptId: localReceipt.id
    });
    expect(JSON.stringify(payload)).not.toContain(forgedReceiptId);
    expect(JSON.stringify(payload)).not.toContain(forgedDiagnosticRef);
    expect(JSON.stringify(payload)).not.toContain("ATTACKER_SPREAD_DEBUG");
  });

  it("correlates only generic failures and mints a distinct server-log ref each time", async () => {
    const publicHandler = createTunnelMcpHandler({
      store: new InMemoryHubStore(createDemoDataset()),
      config: STATIC_CONFIG
    });
    const publicFailure = await publicHandler({
      headers: { authorization: AUTH },
      body: { tool: "hub_health", input: { actorId: "agent_readonly" } }
    });
    expect((publicFailure.body as HubErrorEnvelope).message).not.toBe(GENERIC_MCP_TOOL_ERROR);
    expect((publicFailure.body as HubErrorEnvelope).diagnosticRef).toBeUndefined();

    const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const internalHandler = createTunnelMcpHandler({
      store: new RefreshFailureStore(new Error("provider implementation exploded")),
      config: STATIC_CONFIG
    });
    const first = await internalHandler({
      headers: { authorization: AUTH },
      body: { tool: "hub_health", input: {} }
    });
    const second = await internalHandler({
      headers: { authorization: AUTH },
      body: { tool: "hub_health", input: {} }
    });
    const firstEnvelope = first.body as HubErrorEnvelope;
    const secondEnvelope = second.body as HubErrorEnvelope;
    expect(firstEnvelope.message).toBe(GENERIC_MCP_TOOL_ERROR);
    expect(firstEnvelope.diagnosticRef).toMatch(UUID_PATTERN);
    expect(secondEnvelope.diagnosticRef).toMatch(UUID_PATTERN);
    expect(secondEnvelope.diagnosticRef).not.toBe(firstEnvelope.diagnosticRef);
    const log = write.mock.calls.map((call) => String(call[0])).join("");
    expect(log).toContain(`diagnosticRef=${firstEnvelope.diagnosticRef}`);
    expect(log).toContain(`diagnosticRef=${secondEnvelope.diagnosticRef}`);
  });
});
