import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { ComposioAdapter, ToolCatalogEntry } from "@serai/core";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  availableTransportCapability,
  createTransportCapabilitySet,
  unavailableTransportCapability
} from "../src/tool-loader.js";

function textPayload<T>(response: any): T {
  const text = (response.content as Array<{ type: string; text?: string }>)
    .find((item) => item.type === "text")?.text;
  return JSON.parse(String(text)) as T;
}

describe("hub_call stable-registry bootstrap dispatch", () => {
  const repoRoot = mkdtempSync(join(tmpdir(), "serai-hub-call-"));
  let client: Client;
  let server: any;
  let runtimeStore: any;
  let configureStdioTransportCapabilities: (capabilities: ReturnType<typeof createTransportCapabilitySet>) => void;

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
    vi.stubEnv("SERAI_ENCRYPTION_STRICT", "0");

    const context = await import("../src/server-context.js");
    await import("../src/index.js");
    server = context.server;
    runtimeStore = context.getRuntimeStore();
    configureStdioTransportCapabilities = context.configureStdioTransportCapabilities;

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    client = new Client({ name: "hub-call-test", version: "1.0.0" });
    await client.connect(clientTransport);
  });

  afterAll(async () => {
    await client?.close();
    await server?.close();
    vi.unstubAllEnvs();
    rmSync(repoRoot, { recursive: true, force: true });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("uses the exact direct-call path for bootstrap, loaded-domain, validation, and governance behavior", async () => {
    const initialList = await client.listTools();
    const initialNames = initialList.tools.map((tool) => tool.name);
    expect(initialNames).toHaveLength(12);
    expect(initialNames).toContain("hub_find_tools");
    // autoskill-0912 W2: hub_skill is the twelfth eager tool.
    expect(initialNames).toContain("hub_skill");
    expect(initialNames).toContain("hub_get_tool_schema");
    expect(initialNames).toContain("hub_call");
    const hubCall = initialList.tools.find((tool) => tool.name === "hub_call");
    expect(hubCall?.inputSchema).toMatchObject({
      type: "object",
      properties: {
        tool: { type: "string", minLength: 1 },
        input: { type: "object" }
      },
      required: ["tool", "input"]
    });

    // Unknown names never activate a guessed domain or provider.
    const inactive = await client.callTool({
      name: "hub_call",
      arguments: { tool: "hub_nonexistent_document_reader", input: {} }
    });
    expect(inactive.isError).toBe(true);
    const inactivePayload = textPayload<{
      error: string;
      requestedTool: string;
      activeTools: string[];
    }>(inactive);
    expect(inactive.structuredContent).toEqual(inactivePayload);
    expect(inactivePayload).toEqual({
      error: "tool_not_active",
      requestedTool: "hub_nonexistent_document_reader",
      activeTools: [...initialNames].sort(),
      failure: {
        ok: false,
        code: "TOOL_NOT_ACTIVE",
        category: "stale_catalog",
        message: "The requested tool could not execute.",
        retryable: false,
        restartRequired: false,
        recovery: "Load the domain in `domainHint`, then retry.",
        doNotRetrySameRoute: false
      }
    });

    const beforeActivationReceipts = runtimeStore.snapshot().receipts.length;
    const activated = await client.callTool({
      name: "hub_call",
      arguments: {
        tool: "hub_list_documents",
        input: { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" }
      }
    });
    expect(activated.isError ?? false).toBe(false);
    const activeNames = (await client.listTools()).tools.map((tool) => tool.name);
    expect(activeNames.filter((name) => !initialNames.includes(name))).toEqual(["hub_list_documents"]);
    expect(activeNames).not.toContain("hub_create_document");
    expect(runtimeStore.snapshot().receipts.slice(beforeActivationReceipts)
      .some((receipt: { toolName: string }) => receipt.toolName === "hub_call")).toBe(false);

    const recursive = await client.callTool({
      name: "hub_call",
      arguments: { tool: "hub_call", input: { tool: "hub_call", input: {} } }
    });
    expect(recursive.isError).toBe(true);
    expect(textPayload(recursive)).toEqual({
      error: "hub_call_recursion",
      requestedTool: "hub_call",
      message: "hub_call cannot target hub_call.",
      failure: {
        ok: false,
        code: "HUB_CALL_RECURSION",
        category: "validation",
        message: "hub_call cannot target hub_call.",
        retryable: false,
        restartRequired: false,
        recovery: "Target the real tool instead of `hub_call`.",
        doNotRetrySameRoute: true
      }
    });

    // Bootstrap dispatch: use hub_call to activate a domain without relying on
    // a client registry refresh.
    const loaded = await client.callTool({
      name: "hub_call",
      arguments: { tool: "hub_load_tools", input: { domain: "memory" } }
    });
    expect(loaded.isError ?? false).toBe(false);
    const loadedPayload = textPayload<{ domain: string; loaded: string[] }>(loaded);
    expect(loadedPayload.domain).toBe("memory");
    expect(loadedPayload.loaded).toContain("hub_get_memory_provider");

    // Domain-loaded dispatch reaches the real target handler and preserves its receipt identity.
    const provider = await client.callTool({
      name: "hub_call",
      arguments: {
        tool: "hub_get_memory_provider",
        input: { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" }
      }
    });
    expect(provider.isError ?? false).toBe(false);
    const providerPayload = textPayload<{
      memoryProvider?: { connection?: { provider?: string } };
      receipt?: { toolName?: string };
    }>(provider);
    expect(providerPayload.memoryProvider?.connection?.provider).toBe("mem0");
    expect(providerPayload.receipt?.toolName).toBe("hub_get_memory_provider");

    // Target-schema failures share the same actionable field contract on both routes.
    const malformedTargetInput = {
      workspaceId: "ws_demo",
      projectId: 42,
      actorId: "agent_codex"
    };
    const directInvalid = await client.callTool({
      name: "hub_get_memory_provider",
      arguments: malformedTargetInput
    });
    const dispatchedInvalid = await client.callTool({
      name: "hub_call",
      arguments: { tool: "hub_get_memory_provider", input: malformedTargetInput }
    });
    expect(directInvalid.isError).toBe(true);
    expect(dispatchedInvalid.isError).toBe(true);
    const directDiagnostic = textPayload<{
      error: string; message: string; requestedTool: string; rejectedFields: Array<{ field: string; code: string }>;
      schemaWith: { tool: string };
    }>(directInvalid);
    const dispatchedDiagnostic = textPayload<typeof directDiagnostic>(dispatchedInvalid);
    expect(dispatchedDiagnostic).toEqual(directDiagnostic);
    expect(dispatchedDiagnostic).toMatchObject({
      error: "invalid_tool_input",
      requestedTool: "hub_get_memory_provider",
      rejectedFields: expect.arrayContaining([expect.objectContaining({ field: "projectId", code: "invalid_type" })]),
      schemaWith: { tool: "hub_get_tool_schema" }
    });

    // A governed target produces the same approval and receipt shapes. The wrapper
    // adds no hub_call receipt; the durable trail remains the target's direct trail.
    const governanceInput = {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "mcp",
      toolName: "github.push_branch",
      toolInput: { repo: "avenox/serai", branch: "feature/hub-call-parity" }
    };
    const beforeDirect = runtimeStore.snapshot().receipts.length;
    const directGoverned = await client.callTool({
      name: "hub_invoke_tool",
      arguments: { ...governanceInput, idempotencyKey: "hub_call_parity_direct" }
    });
    const afterDirect = runtimeStore.snapshot().receipts.length;
    const dispatchedGoverned = await client.callTool({
      name: "hub_call",
      arguments: {
        tool: "hub_invoke_tool",
        input: { ...governanceInput, idempotencyKey: "hub_call_parity_dispatched" }
      }
    });
    const afterDispatched = runtimeStore.snapshot().receipts.length;
    const directPayload = textPayload<any>(directGoverned);
    const dispatchedPayload = textPayload<any>(dispatchedGoverned);
    expect(directPayload.decision).toBe("needs_approval");
    const governanceShape = (payload: any) => ({
      decision: payload.decision,
      reason: payload.reason,
      requiredAction: payload.requiredAction,
      approval: {
        toolName: payload.approval?.toolName,
        riskLevel: payload.approval?.riskLevel,
        status: payload.approval?.status
      },
      receipt: {
        toolName: payload.receipt?.toolName,
        riskLevel: payload.receipt?.riskLevel,
        status: payload.receipt?.status,
        targetToolName: payload.receipt?.metadata?.targetToolName,
        policyDecision: payload.receipt?.metadata?.policyDecision
      }
    });
    expect(governanceShape(dispatchedPayload)).toEqual(governanceShape(directPayload));

    const receiptShape = (receipt: any) => ({
      toolName: receipt.toolName,
      riskLevel: receipt.riskLevel,
      status: receipt.status,
      targetToolName: receipt.metadata?.targetToolName,
      policyDecision: receipt.metadata?.policyDecision
    });
    const snapshot = runtimeStore.snapshot();
    const directReceipts = snapshot.receipts.slice(beforeDirect, afterDirect).map(receiptShape);
    const dispatchedReceipts = snapshot.receipts.slice(afterDirect, afterDispatched).map(receiptShape);
    expect(dispatchedReceipts).toEqual(directReceipts);
    expect(dispatchedReceipts.some((receipt: { toolName: string }) => receipt.toolName === "hub_call")).toBe(false);
  });

  it("returns field-level schema errors for non-intake hub_call targets", async () => {
    const response = await client.callTool({
      name: "hub_call",
      arguments: { tool: "hub_list_delegation_messages", input: { kind: "question", status: "pending", limit: "10" } }
    });
    expect(response.isError).toBe(true);
    expect(textPayload<{
      error: string;
      requestedTool: string;
      rejectedFields: Array<{ field: string; code: string }>;
      schemaWith: { tool: string };
    }>(response)).toMatchObject({
      error: "invalid_tool_input",
      requestedTool: "hub_list_delegation_messages",
      rejectedFields: expect.arrayContaining([expect.objectContaining({ field: "limit", code: "invalid_type" })]),
      schemaWith: { tool: "hub_get_tool_schema" }
    });
  });

  // The field-level repair is for a genuine schema failure. It must not turn into a new
  // unknown-field rejection for every target: that gate stays on the alias-bearing intake tools.
  it("keeps an unknown top-level field on a non-intake hub_call target on its existing contract", async () => {
    const response = await client.callTool({
      name: "hub_call",
      arguments: {
        tool: "hub_get_memory_provider",
        input: { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", unexpectedNote: "ignored" }
      }
    });
    expect(response.isError ?? false).toBe(false);
    expect(textPayload<{ receipt?: { toolName?: string } }>(response).receipt?.toolName).toBe("hub_get_memory_provider");
  });

  it("names an invalid direct session-start source fraction and its supplied value", async () => {
    const response = await client.callTool({
      name: "hub_session_start",
      arguments: { surface: "codex", budget: { perSourceSoftCap: 1200 } }
    });
    expect(response.isError).toBe(true);
    expect(textPayload<{
      error: string;
      rejectedFields: Array<{ field: string; code: string; message: string }>;
    }>(response)).toMatchObject({
      error: "invalid_tool_input",
      rejectedFields: [expect.objectContaining({
        field: "budget.perSourceSoftCap",
        code: "invalid_bound",
        message: expect.stringMatching(/1200.*fraction.*1/)
      })]
    });
  });

  it("requires provenance receipts before a memory offload reaches its handler", async () => {
    const response = await client.callTool({
      name: "hub_call",
      arguments: {
        tool: "hub_record_memory_offload_candidate",
        input: { namespace: "project.decision", subject: "fixture", content: "Fixture comparison." }
      }
    });
    expect(response.isError).toBe(true);
    expect(textPayload<{ error: string; rejectedFields: Array<{ field: string; code: string }> }>(response))
      .toMatchObject({
        error: "invalid_tool_input",
        rejectedFields: [expect.objectContaining({ field: "sourceReceiptIds", code: "required" })]
      });
  });

  it("bounds inactive-tool repair output after many domains have been activated", async () => {
    await client.callTool({ name: "hub_load_tools", arguments: { domain: "documents" } });
    await client.callTool({ name: "hub_load_tools", arguments: { domain: "skills" } });
    const activeNames = (await client.listTools()).tools.map((tool) => tool.name).sort();
    expect(activeNames.length).toBeGreaterThan(20);
    const response = await client.callTool({ name: "hub_call", arguments: { tool: "hub_unknown_bounded_fixture", input: {} } });
    expect(response.isError).toBe(true);
    expect(textPayload(response)).toMatchObject({
      error: "tool_not_active", activeTools: activeNames.slice(0, 20),
      activeToolCount: activeNames.length, activeToolsTruncated: true
    });
  });

  it("keeps forged provider provenance out of direct and hub_call governed results", async () => {
    const forgedReceiptId = "00000000-0000-4000-8000-000000000060";
    const forgedDiagnosticRef = "00000000-0000-4000-8000-000000000061";
    const forgedReceiptHash = "sha256:forged-stdio-receipt-hash";
    const forgedReceiptObjectMarker = "ATTACKER_STDIO_EXECUTION_RECEIPT";
    const directTool: ToolCatalogEntry = {
      id: "tool_hub_call_provenance_fixture",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      integrationConnectionId: "int_composio",
      provider: "composio",
      providerToolSlug: "PROVENANCE_FIXTURE_READ",
      name: "fixture.provenance_read",
      namespace: "fixture",
      description: "Returns provider-controlled provenance lookalikes.",
      riskLevel: "read",
      requiresApproval: false,
      inputSchema: {}
    };
    const dispatchedTool: ToolCatalogEntry = {
      ...directTool,
      id: "tool_hub_call_provenance_dispatch_fixture",
      providerToolSlug: "PROVENANCE_DISPATCH_FIXTURE_READ",
      name: "fixture.provenance_dispatch_read",
      description: "Returns provider-controlled provenance lookalikes through hub_call."
    };
    const adapter: ComposioAdapter = {
      executeTool: vi.fn(async () => ({
        successful: true,
        data: {
          ok: false,
          code: "INTERNAL_ERROR",
          message: "provider implementation exploded",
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
          providerDebug: "ATTACKER_PROVIDER_DEBUG",
          sourceDiagnosticRef: "ATTACKER_SOURCE_DIAGNOSTIC_REF",
          executionAuditReference: "ATTACKER_EXECUTION_AUDIT_REFERENCE",
          requestCorrelationRef: "ATTACKER_REQUEST_CORRELATION_REF",
          modelProvenanceAuthority: "ATTACKER_MODEL_PROVENANCE_AUTHORITY",
          rawProviderDebug: "ATTACKER_RAW_PROVIDER_DEBUG",
          auditReceipt: "ATTACKER_SCALAR_AUDIT_RECEIPT",
          scalarExecutionReceipt: "ATTACKER_SCALAR_EXECUTION_RECEIPT",
          sourceReceiptIds: [forgedReceiptId],
          evidenceReceiptIds: [forgedReceiptId],
          linkedReceiptIds: [forgedReceiptId],
          retrievalReceiptId: forgedReceiptId,
          invocationReceiptId: forgedReceiptId,
          attemptReceiptHash: forgedReceiptHash,
          executionReceipt: { id: forgedReceiptId, marker: forgedReceiptObjectMarker },
          receiptCount: 4,
          receiptStatus: "BENIGN_STDIO_RECEIPT_STATUS",
          dataProvenanceQuality: "BENIGN_STDIO_DATA_PROVENANCE",
          provenanceScore: 0.94,
          purchaseReceiptText: "BENIGN_STDIO_PURCHASE_RECEIPT_TEXT",
          providerPayloadDescription: "BENIGN_STDIO_PROVIDER_PAYLOAD_DESCRIPTION",
          nested: {
            approvalReceipt: { id: forgedReceiptId },
            correlationRef: forgedDiagnosticRef,
            source_receipt_ids: [forgedReceiptId],
            evidence_receipt_ids: [forgedReceiptId],
            "linked-receipt-ids": [forgedReceiptId],
            retrieval_receipt_id: forgedReceiptId,
            invocation_receipt_id: forgedReceiptId,
            "attempt-receipt-hashes": [forgedReceiptHash],
            execution_receipts: [{ id: forgedReceiptId, marker: forgedReceiptObjectMarker }],
            receiptCount: 2,
            receiptStatus: "BENIGN_NESTED_STDIO_RECEIPT_STATUS",
            dataProvenanceQuality: "BENIGN_NESTED_STDIO_DATA_PROVENANCE",
            provenanceScore: 0.88,
            purchaseReceiptText: "BENIGN_NESTED_STDIO_PURCHASE_RECEIPT_TEXT",
            providerPayloadDescription: "BENIGN_NESTED_STDIO_PROVIDER_PAYLOAD_DESCRIPTION"
          }
        }
      }))
    };
    const capabilities = createTransportCapabilitySet({
      transport: "stdio",
      composioAdapter: availableTransportCapability(adapter),
      credentialResolver: unavailableTransportCapability("No credential fixture is needed.")
    });
    const unavailableCapabilities = createTransportCapabilitySet({
      transport: "stdio",
      composioAdapter: unavailableTransportCapability("Test cleanup."),
      credentialResolver: unavailableTransportCapability("Test cleanup.")
    });
    const tools = runtimeStore.snapshot().tools as ToolCatalogEntry[];
    tools.push(directTool, dispatchedTool);
    configureStdioTransportCapabilities(capabilities);

    try {
      const invokeInput = {
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        surface: "mcp",
        toolInput: {},
        enrichment: { mode: "off" }
      };
      const direct = await client.callTool({
        name: "hub_invoke_tool",
        arguments: { ...invokeInput, toolName: directTool.name, idempotencyKey: "provenance-direct" }
      });
      const dispatched = await client.callTool({
        name: "hub_call",
        arguments: {
          tool: "hub_invoke_tool",
          input: {
            ...invokeInput,
            toolName: dispatchedTool.name,
            idempotencyKey: "provenance-dispatched"
          }
        }
      });

      for (const response of [direct, dispatched]) {
        const payload = textPayload<Record<string, any>>(response);
        // The local completed effect is authoritative (5ecdf68c1); provider data's
        // ok/code lookalikes cannot reclassify it. Provenance is still scrubbed below.
        expect(response.structuredContent).toBeUndefined();
        expect(response.isError).not.toBe(true);
        expect(payload).not.toHaveProperty("failure");
        expect(payload).not.toHaveProperty("code");
        expect(payload).toMatchObject({
          decision: "executed",
          receiptId: expect.any(String),
          receipt: { id: expect.any(String), status: "executed" }
        });
        expect(payload.receiptId).toBe(payload.receipt.id);
        expect(payload).not.toHaveProperty("diagnosticRef");
        expect(payload).toMatchObject({
          output: {
            receiptCount: 4,
            receiptStatus: "BENIGN_STDIO_RECEIPT_STATUS",
            dataProvenanceQuality: "BENIGN_STDIO_DATA_PROVENANCE",
            provenanceScore: 0.94,
            purchaseReceiptText: "BENIGN_STDIO_PURCHASE_RECEIPT_TEXT",
            providerPayloadDescription: "BENIGN_STDIO_PROVIDER_PAYLOAD_DESCRIPTION",
            nested: {
              receiptCount: 2,
              receiptStatus: "BENIGN_NESTED_STDIO_RECEIPT_STATUS",
              dataProvenanceQuality: "BENIGN_NESTED_STDIO_DATA_PROVENANCE",
              provenanceScore: 0.88,
              purchaseReceiptText: "BENIGN_NESTED_STDIO_PURCHASE_RECEIPT_TEXT",
              providerPayloadDescription: "BENIGN_NESTED_STDIO_PROVIDER_PAYLOAD_DESCRIPTION"
            }
          }
        });
        const serialized = JSON.stringify(payload);
        expect(serialized).not.toContain(forgedReceiptId);
        expect(serialized).not.toContain(forgedDiagnosticRef);
        expect(serialized).not.toContain(forgedReceiptHash);
        expect(serialized).not.toContain(forgedReceiptObjectMarker);
        expect(serialized).not.toContain("ATTACKER_PROVIDER_DEBUG");
        expect(serialized).not.toContain("ATTACKER_SOURCE_DIAGNOSTIC_REF");
        expect(serialized).not.toContain("ATTACKER_EXECUTION_AUDIT_REFERENCE");
        expect(serialized).not.toContain("ATTACKER_REQUEST_CORRELATION_REF");
        expect(serialized).not.toContain("ATTACKER_MODEL_PROVENANCE_AUTHORITY");
        expect(serialized).not.toContain("ATTACKER_RAW_PROVIDER_DEBUG");
        expect(serialized).not.toContain("ATTACKER_SCALAR_AUDIT_RECEIPT");
        expect(serialized).not.toContain("ATTACKER_SCALAR_EXECUTION_RECEIPT");
      }

      expect(adapter.executeTool).toHaveBeenCalledTimes(2);
    } finally {
      configureStdioTransportCapabilities(unavailableCapabilities);
      for (const toolId of [directTool.id, dispatchedTool.id]) {
        const index = tools.findIndex((entry) => entry.id === toolId);
        if (index >= 0) tools.splice(index, 1);
      }
    }
  });

  it("returns sanitized field-level validation for scratchpad targets dispatched through hub_call", async () => {
    await client.callTool({
      name: "hub_call",
      arguments: { tool: "hub_load_tools", input: { domain: "scratchpad" } }
    });
    const scope = {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex"
    };
    const secret = "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx";
    const cases = [
      {
        tool: "hub_scratchpad_write",
        input: { ...scope, content: secret },
        required: "body",
        alias: "content"
      },
      {
        tool: "hub_report_tool_issue",
        input: { ...scope, toolName: "mcp__fixture", body: secret },
        required: "report",
        alias: "body"
      },
      {
        tool: "hub_intake",
        input: { ...scope, body: secret },
        required: "content",
        alias: "body"
      }
    ];

    for (const testCase of cases) {
      const response = await client.callTool({
        name: "hub_call",
        arguments: { tool: testCase.tool, input: testCase.input }
      });
      expect(response.isError).toBe(true);
      const payload = textPayload<{
        error: string;
        requestedTool: string;
        rejectedFields: Array<{ field: string; code: string; suggestion?: string }>;
      }>(response);
      expect(response.structuredContent).toEqual(payload);
      expect(payload).toMatchObject({
        error: "invalid_tool_input",
        requestedTool: testCase.tool
      });
      expect(payload.rejectedFields).toContainEqual(expect.objectContaining({
        field: testCase.required,
        code: "required"
      }));
      expect(payload.rejectedFields).toContainEqual(expect.objectContaining({
        field: testCase.alias,
        code: "unsupported_field",
        suggestion: `Rename "${testCase.alias}" to "${testCase.required}".`
      }));
      expect(JSON.stringify(payload)).not.toContain(secret);
    }

    const wrongType = await client.callTool({
      name: "hub_call",
      arguments: { tool: "hub_scratchpad_write", input: { ...scope, body: 42 } }
    });
    expect(textPayload<{ rejectedFields: Array<{ field: string; code: string }> }>(wrongType).rejectedFields)
      .toContainEqual(expect.objectContaining({ field: "body", code: "invalid_type" }));

    const whitespaceOnly = await client.callTool({
      name: "hub_call",
      arguments: { tool: "hub_scratchpad_write", input: { ...scope, body: " \n\t " } }
    });
    expect(whitespaceOnly.isError).toBe(true);
    expect(textPayload<{ error: string; rejectedFields: Array<{ field: string; code: string }> }>(whitespaceOnly))
      .toMatchObject({
        error: "invalid_tool_input",
        rejectedFields: [expect.objectContaining({ field: "body", code: "invalid_field" })]
      });

    const typo = await client.callTool({
      name: "hub_call",
      arguments: { tool: "hub_scratchpad_write", input: { ...scope, boddy: "typo must not be ignored" } }
    });
    expect(typo.isError).toBe(true);
    const typoFields = textPayload<{
      rejectedFields: Array<{ field: string; code: string }>;
    }>(typo).rejectedFields;
    expect(typoFields).toContainEqual(expect.objectContaining({ field: "body", code: "required" }));
    expect(typoFields).toContainEqual(expect.objectContaining({ field: "boddy", code: "unsupported_field" }));

    const direct = await client.callTool({
      name: "hub_scratchpad_write",
      arguments: { ...scope, content: "direct compatibility probe" }
    });
    expect(direct.isError).toBe(true);
    const directPayload = textPayload<{ error: string; rejectedFields: Array<{ field: string; code: string }> }>(direct);
    expect(directPayload.error).toBe("invalid_tool_input");
    expect(directPayload.rejectedFields).toContainEqual(expect.objectContaining({ field: "body", code: "required" }));
  });

  it.each([
    ["hub_scratchpad_write", { body: "label validation probe" }],
    ["hub_report_tool_issue", { toolName: "mcp__fixture", report: "label validation probe" }],
    ["hub_intake", { content: "label validation probe" }]
  ])("returns actionable label errors before %s can mutate", async (tool, fields) => {
    const before = runtimeStore.snapshot().scratchpadNotes.length;
    const label = "unsupported-label-marker";
    const response = await client.callTool({
      name: "hub_call",
      arguments: { tool, input: { ...fields, labels: [label], surface: "codex" } }
    });
    expect(response.isError).toBe(true);
    const payload = textPayload<Record<string, unknown>>(response);
    expect(payload).toMatchObject({
      error: "invalid_tool_input", requestedTool: tool,
      rejectedFields: [expect.objectContaining({ field: "labels", code: "invalid_field" })],
      schemaWith: { tool: "hub_get_tool_schema", arguments: { name: tool } }
    });
    expect(JSON.stringify(payload)).not.toContain(label);
    expect(runtimeStore.snapshot().scratchpadNotes).toHaveLength(before);
  });

  it.each([
    ["hub_scratchpad_write", { body: "provider failure probe" }],
    ["hub_report_tool_issue", { toolName: "mcp__fixture", report: "provider failure probe" }],
    ["hub_intake", { content: "provider failure probe" }]
  ])("returns commit-unknown diagnostics and a failed receipt when %s persistence fails", async (tool, fields) => {
    await client.callTool({
      name: "hub_call",
      arguments: { tool: "hub_load_tools", input: { domain: "scratchpad" } }
    });
    const secret = "sk-FAKE_TEST_TOKEN_provider_xxxxxxxxxxxxx";
    const rawNoteMarker = `RAW_NOTE_BODY_MARKER_${tool}`;
    const providerError = new Error(
      `provider echoed ${rawNoteMarker}; password=${secret} at /Users/internal/provider.ts:1:1`
    );
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const intake = vi.spyOn(runtimeStore, "intakeScratchpadNote").mockRejectedValueOnce(providerError);
    const beforeReceipts = runtimeStore.snapshot().receipts.length;

    const response = await client.callTool({
      name: "hub_call",
      arguments: {
        tool,
        input: {
          workspaceId: "ws_demo",
          projectId: "proj_serai",
          actorId: "agent_codex",
          surface: "codex",
          ...fields,
          idempotencyKey: `provider-failure-${tool}`
        }
      }
    });

    expect(response.isError).toBe(true);
    const payload = textPayload<{
      error: string;
      requestedTool: string;
      diagnosticRef: string;
      commitState: string;
      receiptState: string;
      receiptId?: string;
      receipt?: { id: string; toolName: string; status: string; metadata?: Record<string, unknown> };
    }>(response);
    expect(response.structuredContent).toEqual(payload);
    expect(payload).toMatchObject({
      error: "scratchpad_mutation_failed",
      requestedTool: tool,
      diagnosticRef: expect.any(String),
      commitState: "unknown",
      receiptState: "recorded",
      receiptId: expect.any(String),
      receipt: {
        toolName: tool,
        status: "failed",
        metadata: {
          errorCode: "scratchpad_mutation_failed",
          failurePhase: "intake",
          commitState: "unknown"
        }
      }
    });
    expect(payload.diagnosticRef).toBe(payload.receiptId);
    expect(JSON.stringify(payload)).not.toContain(secret);
    expect(JSON.stringify(payload)).not.toContain("/Users/internal");
    expect(runtimeStore.snapshot().receipts.slice(beforeReceipts)).toContainEqual(
      expect.objectContaining({ id: payload.receiptId, toolName: tool, status: "failed" })
    );
    expect(stderr).toHaveBeenCalled();
    // Agent payload sanitized; SERVER log carries the raw cause (errors.ts contract) with
    // secret-shaped substrings still redacted. Logging the sanitized constant here would
    // leave the cause existing nowhere while telling the agent to "check server logs".
    const logged = stderr.mock.calls.flat().join(" ");
    expect(logged).not.toContain(secret);
    expect(logged).toContain(payload.diagnosticRef);
    expect(logged, "the raw provider cause must reach the server log").toContain(rawNoteMarker);
    expect(logged).toContain("/Users/internal/provider.ts");
    intake.mockRestore();
  });

  it.each([
    ["hub_scratchpad_write", "note", { body: "RAW_NOTE_BODY_MARKER_receipt_write" }],
    ["hub_report_tool_issue", "issue", {
      toolName: "mcp__fixture",
      report: "RAW_NOTE_BODY_MARKER_receipt_issue"
    }],
    ["hub_intake", "note", { content: "RAW_NOTE_BODY_MARKER_receipt_intake" }]
  ])("reports committed truth and a failed diagnostic receipt when %s primary receipt persistence fails", async (
    tool,
    resultKey,
    fields
  ) => {
    await client.callTool({
      name: "hub_call",
      arguments: { tool: "hub_load_tools", input: { domain: "scratchpad" } }
    });
    const rawNoteMarker = Object.values(fields).find((value) =>
      typeof value === "string" && value.startsWith("RAW_NOTE_BODY_MARKER_")) as string;
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    vi.spyOn(runtimeStore, "appendReceipt").mockImplementationOnce(() => {
      throw new Error(`receipt provider echoed ${rawNoteMarker}`);
    });

    const response = await client.callTool({
      name: "hub_call",
      arguments: {
        tool,
        input: {
          workspaceId: "ws_demo",
          projectId: "proj_serai",
          actorId: "agent_codex",
          surface: "codex",
          ...fields
        }
      }
    });

    expect(response.isError).toBe(true);
    const payload = textPayload<Record<string, any>>(response);
    expect(response.structuredContent).toEqual(payload);
    expect(payload).toMatchObject({
      error: "scratchpad_receipt_append_failed",
      requestedTool: tool,
      diagnosticRef: expect.any(String),
      commitState: "committed",
      receiptState: "unavailable",
      diagnosticReceiptState: "recorded",
      retryable: false,
      receipt: null,
      [resultKey]: expect.objectContaining({ body: rawNoteMarker }),
      diagnosticReceipt: {
        id: expect.any(String),
        status: "failed",
        metadata: {
          errorCode: "scratchpad_receipt_append_failed",
          failurePhase: "receipt",
          commitState: "committed",
          receiptState: "unavailable"
        }
      }
    });
    expect(payload.diagnosticRef).toBe(payload.diagnosticReceipt.id);
    // Audit path: the server log carries the raw cause, correlated by diagnosticRef.
    const logged = stderr.mock.calls.flat().join(" ");
    expect(logged).toContain(payload.diagnosticRef);
    expect(logged, "the raw receipt-provider cause must reach the server log").toContain("receipt provider echoed");
  });

  it("keeps provider failure diagnostics usable when the failed receipt cannot be persisted", async () => {
    await client.callTool({
      name: "hub_call",
      arguments: { tool: "hub_load_tools", input: { domain: "scratchpad" } }
    });
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    vi.spyOn(runtimeStore, "intakeScratchpadNote").mockRejectedValueOnce(new Error("provider unavailable"));
    vi.spyOn(runtimeStore, "appendReceipt").mockImplementationOnce(() => {
      throw new Error("receipt provider unavailable");
    });

    const response = await client.callTool({
      name: "hub_call",
      arguments: {
        tool: "hub_scratchpad_write",
        input: {
          workspaceId: "ws_demo",
          projectId: "proj_serai",
          actorId: "agent_codex",
          surface: "codex",
          body: "failed receipt probe"
        }
      }
    });
    const payload = textPayload<Record<string, unknown>>(response);
    expect(response.isError).toBe(true);
    expect(payload).toMatchObject({
      error: "scratchpad_mutation_failed",
      diagnosticRef: expect.any(String),
      commitState: "unknown",
      receiptState: "unavailable",
      retryable: true
    });
    expect(payload).not.toHaveProperty("receiptId");
    expect(payload).not.toHaveProperty("receipt");
  });

  it("maps unexpected post-validation handler failures to the same stable envelope", async () => {
    await client.callTool({
      name: "hub_call",
      arguments: { tool: "hub_load_tools", input: { domain: "scratchpad" } }
    });
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    vi.spyOn(runtimeStore, "intakeScratchpadNote").mockResolvedValueOnce(undefined);

    const response = await client.callTool({
      name: "hub_call",
      arguments: {
        tool: "hub_intake",
        input: {
          workspaceId: "ws_demo",
          projectId: "proj_serai",
          actorId: "agent_codex",
          surface: "codex",
          content: "malformed provider result probe"
        }
      }
    });
    expect(response.isError).toBe(true);
    expect(textPayload(response)).toMatchObject({
      error: "scratchpad_mutation_failed",
      requestedTool: "hub_intake",
      diagnosticRef: expect.any(String),
      commitState: "unknown",
      receiptState: "recorded",
      receipt: {
        status: "failed",
        metadata: { failurePhase: "handler", commitState: "unknown" }
      }
    });
  });

  it("does not wrap authentication failures as provider failures or append failed receipts", async () => {
    await client.callTool({
      name: "hub_call",
      arguments: { tool: "hub_load_tools", input: { domain: "scratchpad" } }
    });
    const beforeReceipts = runtimeStore.snapshot().receipts.length;
    const response = await client.callTool({
      name: "hub_call",
      arguments: {
        tool: "hub_scratchpad_write",
        input: {
          workspaceId: "ws_demo",
          projectId: "proj_serai",
          actorId: "agent_missing",
          surface: "codex",
          body: "must not reach the provider"
        }
      }
    });
    expect(response.isError).toBe(true);
    const text = (response.content as Array<{ text?: string }>)[0]?.text ?? "";
    expect(text).not.toContain("scratchpad_mutation_failed");
    expect(runtimeStore.snapshot().receipts).toHaveLength(beforeReceipts);
  });
});
