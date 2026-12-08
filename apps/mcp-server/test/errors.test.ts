import { afterEach, describe, expect, it, vi } from "vitest";
import { PermanentOutboxError, RetryableOutboxError } from "@serai/core";
import {
  GENERIC_MCP_TOOL_ERROR,
  buildMcpFailureEnvelope,
  classifyMcpError,
  isMcpScopeMismatchError,
  logRawMcpToolError,
  sanitizeMcpErrorForAgent,
  withLocalMcpFailureProvenance,
  withMcpFailureEnvelope
} from "../src/errors.js";

describe("logRawMcpToolError", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("writes the context, message, and a stack tail to stderr", () => {
    const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    logRawMcpToolError("hub_append_worklog", new Error("hydration timeout on facet receipts"));
    expect(write).toHaveBeenCalledTimes(1);
    const line = String(write.mock.calls[0]?.[0]);
    expect(line).toContain("[serai-mcp] hub_append_worklog failed: hydration timeout on facet receipts");
    // The sanitized agent-facing text hides internals; the server log must keep them.
    expect(line.split("\n").length).toBeGreaterThan(1);
  });

  it("redacts secret-shaped messages instead of writing them raw", () => {
    const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    logRawMcpToolError(
      "tunnel:hub_invoke_tool",
      new Error("authorization=Bearer sk-FAKE_TEST_TOKEN_abcdefghijklmnop")
    );
    const line = String(write.mock.calls[0]?.[0]);
    expect(line).toContain("[serai-mcp] tunnel:hub_invoke_tool failed:");
    expect(line).not.toContain("sk-FAKE_TEST_TOKEN");
  });

  it("redacts connection credentials and JWTs while retaining actionable server context", () => {
    const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const jwt = "eyJFAKE000000.eyJFAKE111111.eyJFAKE222222";
    logRawMcpToolError(
      "hub_append_worklog",
      new Error(`database retry failed for postgresql://worker:db-secret@db.internal/serai with ${jwt}`)
    );
    const line = String(write.mock.calls[0]?.[0]);
    expect(line).toContain("database retry failed");
    expect(line).toContain("postgresql://[redacted]@db.internal/serai");
    expect(line).toContain("with [redacted]");
    expect(line).not.toContain("db-secret");
    expect(line).not.toContain(jwt);
  });

  it("survives empty and non-Error inputs without throwing", () => {
    const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    logRawMcpToolError("tool", "");
    logRawMcpToolError("tool", { weird: true });
    expect(write).toHaveBeenCalledTimes(2);
    expect(String(write.mock.calls[0]?.[0])).toContain("(unprintable error)");
  });

  it("keeps the agent-facing sanitize contract unchanged for internal errors", () => {
    expect(sanitizeMcpErrorForAgent(new Error("ECONNRESET at node_modules/undici"))).toBe(
      GENERIC_MCP_TOOL_ERROR
    );
  });

  it.each([
    "Hub token durable enrollment binding changed.",
    "Hub token durable project binding changed.",
    "Hub token actor has no active workspace role.",
    "Hub token actor lacks the reviewed workspace-global capability.",
    "Hub token enrollment has been revoked.",
    "Hub token enrollment is not claimed.",
    "Hub token enrollment is no longer active."
  ])("exposes the fixed principal refusal without opening a backend-text prefix: %s", (message) => {
    expect(sanitizeMcpErrorForAgent(new Error(message))).toBe(message);
    expect(sanitizeMcpErrorForAgent(new Error(`${message} private storage detail`))).toBe(GENERIC_MCP_TOOL_ERROR);
  });

  it("recognizes scope binding mismatches for structured recovery guidance", () => {
    expect(isMcpScopeMismatchError(new Error("Hub token project mismatch: actor is bound to no project."))).toBe(true);
    expect(isMcpScopeMismatchError(new Error("Repository binding project mismatch."))).toBe(true);
    expect(isMcpScopeMismatchError(new Error("provider timed out"))).toBe(false);
  });
});

describe("AX-10 MCP failure classification", () => {
  it.each([
    new DOMException("The operation was aborted due to timeout", "TimeoutError"),
    new DOMException("Write drain aborted", "AbortError"),
    AbortSignal.abort().reason
  ])("projects real platform timeout and abort values: %s", error => {
    expect(classifyMcpError(error)).toBe("DEADLINE_EXCEEDED");
    expect(buildMcpFailureEnvelope(error)).toMatchObject({
      code: "DEADLINE_EXCEEDED", category: "availability", retryable: true
    });
  });
  it.each([
    ["Hub token actor has no active workspace role.", "ACTOR_ROLE_INACTIVE", "identity"],
    ["Hub token durable enrollment binding changed.", "ACTOR_OWNERSHIP_DENIED", "identity"],
    ["Hub token durable project binding changed.", "ACTOR_PROJECT_MISMATCH", "scope"],
    ["Hub token enrollment has been revoked.", "ACTOR_NOT_REGISTERED", "identity"],
    ["Hub token enrollment is not claimed.", "ACTOR_NOT_REGISTERED", "identity"],
    ["Hub token enrollment is no longer active.", "ACTOR_NOT_REGISTERED", "identity"],
    ["Hub token enrollment belongs to a different actor.", "ACTOR_NOT_REGISTERED", "identity"]
  ] as const)("classifies a fixed principal refusal as non-retryable: %s", (message, code, category) => {
    expect(classifyMcpError(new Error(message))).toBe(code);
    expect(buildMcpFailureEnvelope(new Error(message))).toMatchObject({
      code,
      category,
      retryable: false,
      doNotRetrySameRoute: true
    });
  });

  it.each([
    ["identity", new Error("Actor agent_missing is not registered in workspace ws_demo."), "ACTOR_NOT_REGISTERED", "identity"],
    ["scope", new Error("Repository binding project mismatch."), "REPO_BINDING_MISMATCH", "scope"],
    ["policy", new Error("This operation is blocked by hub policy."), "POLICY_BLOCKED", "policy"],
    ["validation", new Error("hub_call cannot target hub_call."), "HUB_CALL_RECURSION", "validation"],
    ["availability", Object.assign(new Error("provider timed out"), { name: "TimeoutError" }), "DEADLINE_EXCEEDED", "availability"],
    ["stale catalog", new Error("Tool hub_list_documents is not loaded; call hub_load_tools with domain documents first."), "TOOL_NOT_LOADED", "stale_catalog"],
    ["connector", new Error("Connector github authentication required."), "CONNECTOR_AUTH_REQUIRED", "connector"],
    ["internal", new Error("Receipt append failed."), "RECEIPT_WRITE_FAILED", "internal"]
  ] as const)("maps a real %s failure into its stable family", (_label, error, code, category) => {
    expect(classifyMcpError(error)).toBe(code);
    expect(buildMcpFailureEnvelope(error, { code, message: GENERIC_MCP_TOOL_ERROR })).toMatchObject({
      ok: false,
      code,
      category
    });
  });

  it("emits correlation only for the generic message and honors an instance retry verdict", () => {
    const publicEnvelope = buildMcpFailureEnvelope(new Error("Tool hub_missing not found"), {
      diagnosticRef: "00000000-0000-4000-8000-000000000001"
    });
    expect(publicEnvelope).toMatchObject({ code: "TOOL_NOT_FOUND", message: "Tool hub_missing not found" });
    expect(publicEnvelope).not.toHaveProperty("diagnosticRef");

    const internalEnvelope = buildMcpFailureEnvelope(new Error("provider implementation exploded"), {
      diagnosticRef: "00000000-0000-4000-8000-000000000002"
    });
    expect(internalEnvelope).toMatchObject({
      code: "INTERNAL_ERROR",
      message: GENERIC_MCP_TOOL_ERROR,
      diagnosticRef: "00000000-0000-4000-8000-000000000002"
    });

    const exhausted = buildMcpFailureEnvelope({
      code: "store_temporarily_unavailable",
      message: "store temporarily unavailable",
      retryable: false
    });
    expect(exhausted).toMatchObject({ code: "STORE_TEMPORARILY_UNAVAILABLE", retryable: false });
  });

  it("adds a typed envelope to governed failures without removing legacy fields", () => {
    const receipt = { id: "receipt_policy_1" };
    const payload = withMcpFailureEnvelope(withLocalMcpFailureProvenance({
      decision: "needs_approval",
      reason: "Operator approval is required.",
      receipt
    }, { receipt }));
    expect(payload).toMatchObject({
      decision: "needs_approval",
      reason: "Operator approval is required.",
      ok: false,
      code: "APPROVAL_REQUIRED",
      category: "policy",
      receiptId: "receipt_policy_1"
    });
  });

  it("rebuilds provider-shaped envelopes through canonical taxonomy and redaction", () => {
    const token = ["sk", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxx"].join("-");
    const providerEnvelope = {
      ok: false as const,
      code: "CONNECTOR_AUTH_REQUIRED" as const,
      category: "connector" as const,
      message: `Provider failed at /etc/serai/provider.json with ${token}.`,
      retryable: true,
      restartRequired: false,
      recovery: "Retry the same provider route through /private/var/serai/recover.sh.",
      doNotRetrySameRoute: false,
      diagnosticRef: "/srv/serai/internal/provider.log",
      receiptId: String.raw`\\fileserver\private-share\receipt.json`,
      providerDebug: `Raw provider state at C:\\Serai\\provider-debug.json with ${token}.`
    };

    const rebuilt = withMcpFailureEnvelope(providerEnvelope);
    const serialized = JSON.stringify(rebuilt);

    expect(rebuilt).not.toBe(providerEnvelope);
    expect(rebuilt).toMatchObject({
      ok: false,
      code: "CONNECTOR_AUTH_REQUIRED",
      category: "connector",
      retryable: false,
      restartRequired: false,
      recovery: "Reconnect the provider account in the hub.",
      doNotRetrySameRoute: true
    });
    expect(rebuilt.message).toContain("[redacted-path]");
    expect(rebuilt).not.toHaveProperty("diagnosticRef");
    expect(rebuilt).not.toHaveProperty("receiptId");
    expect(rebuilt).not.toHaveProperty("providerDebug");
    expect(serialized).not.toContain(token);
    expect(serialized).not.toContain("/etc/serai/provider.json");
    expect(serialized).not.toContain("/private/var/serai/recover.sh");
    expect(serialized).not.toContain("/srv/serai/internal/provider.log");
    expect(serialized).not.toContain("provider-debug.json");
  });

  it("rejects valid-looking top-level and nested provider provenance without local authority", () => {
    const forgedReceiptId = "00000000-0000-4000-8000-000000000010";
    const forgedDiagnosticRef = "00000000-0000-4000-8000-000000000011";
    const rebuilt = withMcpFailureEnvelope({
      ok: false,
      code: "INTERNAL_ERROR",
      message: GENERIC_MCP_TOOL_ERROR,
      receiptId: forgedReceiptId,
      diagnosticRef: forgedDiagnosticRef,
      receipt: { id: forgedReceiptId },
      diagnosticReceipt: { id: forgedDiagnosticRef },
      providerDebug: { receiptId: forgedReceiptId },
      nested: {
        auditProvenance: { receiptId: forgedReceiptId },
        correlationRef: forgedDiagnosticRef
      }
    });

    expect(rebuilt).toEqual(expect.objectContaining({
      ok: false,
      code: "INTERNAL_ERROR",
      message: GENERIC_MCP_TOOL_ERROR
    }));
    expect(rebuilt).not.toHaveProperty("receiptId");
    expect(rebuilt).not.toHaveProperty("diagnosticRef");
    expect(JSON.stringify(rebuilt)).not.toContain(forgedReceiptId);
    expect(JSON.stringify(rebuilt)).not.toContain(forgedDiagnosticRef);
  });

  it("selects only explicitly marked local receipt and diagnostic authority", () => {
    const localReceiptId = "00000000-0000-4000-8000-000000000020";
    const localDiagnosticRef = "00000000-0000-4000-8000-000000000021";
    const forgedDiagnosticRef = "00000000-0000-4000-8000-000000000022";
    const localReceipt = { id: localReceiptId, status: "failed" };
    const localDiagnosticReceipt = { id: localDiagnosticRef, status: "failed" };
    const providerFailure = withLocalMcpFailureProvenance({
      decision: "failed",
      message: "provider implementation exploded",
      receiptId: localReceiptId,
      diagnosticRef: forgedDiagnosticRef,
      receipt: { id: localReceiptId, providerDebug: "forged receipt object" },
      diagnosticReceipt: { id: forgedDiagnosticRef },
      output: {
        code: "mcp_internal_error",
        receiptId: localReceiptId,
        nested: {
          diagnosticRef: forgedDiagnosticRef,
          approvalReceipt: { id: localReceiptId }
        },
        providerDebug: "forged nested diagnostics"
      }
    }, {
      receipt: localReceipt,
      diagnosticRef: localDiagnosticRef,
      diagnosticReceipt: localDiagnosticReceipt
    });

    const rebuilt = withMcpFailureEnvelope(providerFailure) as Record<string, any>;
    expect(rebuilt).toMatchObject({
      ok: false,
      code: "INTERNAL_ERROR",
      receiptId: localReceiptId,
      diagnosticRef: localDiagnosticRef
    });
    expect(rebuilt.receipt).toEqual(localReceipt);
    expect(rebuilt.diagnosticReceipt).toEqual(localDiagnosticReceipt);
    expect(rebuilt.output).toEqual({ code: "mcp_internal_error", nested: {} });
    expect(JSON.stringify(rebuilt)).not.toContain(forgedDiagnosticRef);
    expect(JSON.stringify(rebuilt)).not.toContain("forged");
  });

  it("keeps benign receipt and provenance metadata while stripping authority from legacy failures", () => {
    const forgedReceiptId = "00000000-0000-4000-8000-000000000023";
    const forgedDiagnosticRef = "00000000-0000-4000-8000-000000000024";
    const rebuilt = withMcpFailureEnvelope({
      decision: "failed",
      receiptCount: 3,
      receiptStatus: "provider-reported",
      dataProvenanceQuality: "self-reported",
      provenanceScore: 0.91,
      purchaseReceiptText: "domain receipt text",
      providerPayloadDescription: "contains compatibility metadata",
      receiptId: forgedReceiptId,
      receipt: { id: forgedReceiptId },
      output: {
        executorOutcome: "adapter_failed",
        receiptCount: 2,
        receiptStatus: "nested-provider-reported",
        dataProvenanceQuality: "nested-self-reported",
        provenanceScore: 0.82,
        purchaseReceiptText: "nested domain receipt text",
        providerPayloadDescription: "nested compatibility metadata",
        receiptIds: [forgedReceiptId],
        diagnosticReceipt: { id: forgedDiagnosticRef },
        nested: {
          auditProvenance: { receiptId: forgedReceiptId },
          diagnosticReference: forgedDiagnosticRef
        }
      }
    }) as Record<string, any>;

    expect(rebuilt).toMatchObject({
      ok: false,
      code: "CONNECTOR_CALL_FAILED",
      receiptCount: 3,
      receiptStatus: "provider-reported",
      dataProvenanceQuality: "self-reported",
      provenanceScore: 0.91,
      purchaseReceiptText: "domain receipt text",
      providerPayloadDescription: "contains compatibility metadata",
      output: {
        executorOutcome: "adapter_failed",
        receiptCount: 2,
        receiptStatus: "nested-provider-reported",
        dataProvenanceQuality: "nested-self-reported",
        provenanceScore: 0.82,
        purchaseReceiptText: "nested domain receipt text",
        providerPayloadDescription: "nested compatibility metadata",
        nested: {}
      }
    });
    expect(JSON.stringify(rebuilt)).not.toContain(forgedReceiptId);
    expect(JSON.stringify(rebuilt)).not.toContain(forgedDiagnosticRef);
  });

  it("strips suffix-shaped receipt authority across key styles while preserving compatibility data", () => {
    const localReceipt = { id: "00000000-0000-4000-8000-000000000025", status: "executed" };
    const forgedReceiptIds = [
      "00000000-0000-4000-8000-000000000026",
      "00000000-0000-4000-8000-000000000027",
      "00000000-0000-4000-8000-000000000028",
      "00000000-0000-4000-8000-000000000029",
      "00000000-0000-4000-8000-000000000036",
      "00000000-0000-4000-8000-000000000037"
    ];
    const forgedReceiptHashes = [
      "sha256:forged-camel-receipt-hash",
      "sha256:forged-snake-receipt-hash",
      "sha256:forged-kebab-receipt-hash"
    ];
    const forgedReceiptObjectMarker = "FORGED_EXECUTION_RECEIPT_OBJECT";
    const compatibilityData = {
      receiptCount: 8,
      receiptStatus: "provider-reported",
      purchaseReceipt: "provider compatibility scalar receipt",
      purchaseReceipts: "provider compatibility scalar receipts",
      purchaseReceiptText: "provider compatibility receipt text",
      dataProvenanceQuality: "self-reported",
      provenanceScore: 0.96,
      providerPayloadDescription: "provider compatibility payload"
    };
    const governed = withLocalMcpFailureProvenance({
      decision: "executed",
      ...compatibilityData,
      receipt: forgedReceiptIds[0],
      approvalReceipt: forgedReceiptIds[1],
      diagnosticReceipt: forgedReceiptIds[2],
      requestReceipt: forgedReceiptIds[3],
      decisionReceipt: forgedReceiptIds[4],
      consumedReceipt: forgedReceiptIds[5],
      reservationReceipt: forgedReceiptIds[0],
      finalReceipt: forgedReceiptIds[1],
      sourceReceiptIds: [forgedReceiptIds[0]],
      evidenceReceiptIds: [forgedReceiptIds[1]],
      linkedReceiptIds: [forgedReceiptIds[2]],
      retrievalReceiptId: forgedReceiptIds[3],
      invocationReceiptId: forgedReceiptIds[4],
      attemptReceiptHash: forgedReceiptHashes[0],
      executionReceipt: { id: forgedReceiptIds[0], marker: forgedReceiptObjectMarker },
      nested: {
        ...compatibilityData,
        source_receipt_ids: [forgedReceiptIds[0]],
        evidence_receipt_ids: [forgedReceiptIds[1]],
        linked_receipt_ids: [forgedReceiptIds[2]],
        retrieval_receipt_id: forgedReceiptIds[3],
        invocation_receipt_id: forgedReceiptIds[4],
        attempt_receipt_hashes: [forgedReceiptHashes[1]],
        execution_receipts: [{ id: forgedReceiptIds[1], marker: forgedReceiptObjectMarker }],
        deeper: {
          ...compatibilityData,
          "source-receipt-ids": [forgedReceiptIds[0]],
          "evidence-receipt-ids": [forgedReceiptIds[1]],
          "linked-receipt-ids": [forgedReceiptIds[2]],
          "retrieval-receipt-id": forgedReceiptIds[3],
          "invocation-receipt-id": forgedReceiptIds[5],
          "attempt-receipt-hash": forgedReceiptHashes[2],
          "execution-receipt": { id: forgedReceiptIds[2], marker: forgedReceiptObjectMarker }
        }
      }
    }, { receipt: localReceipt });

    const rebuilt = withMcpFailureEnvelope(governed) as Record<string, any>;
    expect(rebuilt).toMatchObject({
      decision: "executed",
      ...compatibilityData,
      nested: {
        ...compatibilityData,
        deeper: compatibilityData
      },
      receipt: localReceipt,
      receiptId: localReceipt.id
    });
    expect(rebuilt.receiptId).toBe(rebuilt.receipt.id);
    const serialized = JSON.stringify(rebuilt);
    for (const forgedValue of [...forgedReceiptIds, ...forgedReceiptHashes, forgedReceiptObjectMarker]) {
      expect(serialized).not.toContain(forgedValue);
    }
  });

  it("strips role-prefixed scalar authority while preserving receipt-domain compatibility fields", () => {
    const localReceipt = { id: "00000000-0000-4000-8000-000000000060", status: "executed" };
    const forgedMarker = "FORGED_ROLE_PREFIXED_AUTHORITY";
    const governed = withLocalMcpFailureProvenance({
      decision: "executed",
      sourceDiagnosticRef: forgedMarker,
      execution_audit_reference: forgedMarker,
      "request-correlation-ref": forgedMarker,
      modelProvenanceAuthority: forgedMarker,
      raw_provider_debug: forgedMarker,
      providerReceipt: forgedMarker,
      provider_receipt: forgedMarker,
      "provider-receipt": forgedMarker,
      providerReceipts: forgedMarker,
      localReceipt: forgedMarker,
      local_receipt: forgedMarker,
      "local-receipt": forgedMarker,
      correlationReceipt: forgedMarker,
      correlation_receipt: forgedMarker,
      "correlation-receipt": forgedMarker,
      unrecognizedReceipt: forgedMarker,
      auditReceipt: forgedMarker,
      "execution-receipt": forgedMarker,
      sourceProvenance: forgedMarker,
      localProvenance: forgedMarker,
      correlationProvenance: forgedMarker,
      receiptCount: 4,
      receiptStatus: "provider-reported",
      purchaseReceipt: "compatible scalar receipt",
      purchaseReceipts: "compatible scalar receipts",
      purchaseReceiptText: "compatible receipt text",
      purchaseReceiptObject: {
        purchaseReceipt: {
          orderId: "order-1",
          receiptId: forgedMarker,
          nested: {
            executionReceipt: forgedMarker,
            localReceipt: forgedMarker,
            correlation_receipt: forgedMarker,
            "unrecognized-receipt": forgedMarker,
            lineItem: "kept"
          }
        }
      },
      dataProvenanceQuality: "self-reported",
      provenanceScore: 0.75,
      providerPayloadDescription: "compatible provider description"
    }, { receipt: localReceipt });

    const rebuilt = withMcpFailureEnvelope(governed);
    expect(rebuilt).toEqual({
      decision: "executed",
      receiptCount: 4,
      receiptStatus: "provider-reported",
      purchaseReceipt: "compatible scalar receipt",
      purchaseReceipts: "compatible scalar receipts",
      purchaseReceiptText: "compatible receipt text",
      purchaseReceiptObject: {
        purchaseReceipt: {
          orderId: "order-1",
          nested: { lineItem: "kept" }
        }
      },
      dataProvenanceQuality: "self-reported",
      provenanceScore: 0.75,
      providerPayloadDescription: "compatible provider description",
      receipt: localReceipt,
      receiptId: localReceipt.id
    });
    expect(JSON.stringify(rebuilt)).not.toContain(forgedMarker);
  });

  it("does not carry local authority through an object spread", () => {
    const receipt = { id: "00000000-0000-4000-8000-000000000030" };
    const marked = withLocalMcpFailureProvenance({
      decision: "failed",
      output: { executorOutcome: "adapter_failed" },
      receipt
    }, { receipt });

    const rebuilt = withMcpFailureEnvelope({ ...marked });
    expect(rebuilt).not.toHaveProperty("receipt");
    expect(rebuilt).not.toHaveProperty("receiptId");
  });

  it("limits the local authority seam to known references and sanitizes receipt projections", () => {
    const localReceiptId = "00000000-0000-4000-8000-000000000034";
    const forgedReceiptId = "00000000-0000-4000-8000-000000000035";
    const forgedReceiptHash = "sha256:forged-local-projection-receipt-hash";
    const forgedReceiptObjectMarker = "FORGED_LOCAL_PROJECTION_EXECUTION_RECEIPT";
    const receipt = {
      id: localReceiptId,
      status: "failed",
      receiptHash: "sha256:local",
      previousReceiptHash: "sha256:previous",
      receiptCount: 2,
      receiptStatus: "locally-verified",
      provenanceScore: 0.99,
      purchaseReceiptText: "locally preserved domain data",
      metadata: {
        sourceReceiptIds: [forgedReceiptId],
        attemptReceiptHash: forgedReceiptHash,
        executionReceipt: { id: forgedReceiptId, marker: forgedReceiptObjectMarker },
        receiptCount: 1,
        receiptStatus: "locally-verified-nested",
        purchaseReceiptText: "locally preserved nested domain data",
        dataProvenanceQuality: "locally-verified-nested",
        provenanceScore: 0.98,
        providerPayloadDescription: "locally preserved nested provider description"
      },
      safeSummary: {
        resultDigest: JSON.stringify({
          executionReceipt: { id: forgedReceiptId, marker: forgedReceiptObjectMarker }
        }),
        outcome: "failed",
        dataProvenanceQuality: "locally-verified"
      }
    };
    const marked = withLocalMcpFailureProvenance({
      decision: "failed",
      output: { executorOutcome: "adapter_failed" }
    }, {
      receipt,
      receiptReferences: {
        finalReceiptId: localReceiptId,
        smuggledReceiptId: forgedReceiptId
      } as any
    });

    const rebuilt = withMcpFailureEnvelope(marked) as Record<string, any>;
    expect(rebuilt).toMatchObject({
      receiptId: localReceiptId,
      finalReceiptId: localReceiptId,
      receipt: {
        id: localReceiptId,
        receiptHash: "sha256:local",
        previousReceiptHash: "sha256:previous",
        receiptCount: 2,
        receiptStatus: "locally-verified",
        provenanceScore: 0.99,
        purchaseReceiptText: "locally preserved domain data",
        metadata: {
          receiptCount: 1,
          receiptStatus: "locally-verified-nested",
          purchaseReceiptText: "locally preserved nested domain data",
          dataProvenanceQuality: "locally-verified-nested",
          provenanceScore: 0.98,
          providerPayloadDescription: "locally preserved nested provider description"
        },
        safeSummary: {
          resultDigest: "[redacted-provenance]",
          outcome: "failed",
          dataProvenanceQuality: "locally-verified"
        }
      }
    });
    expect(rebuilt).not.toHaveProperty("smuggledReceiptId");
    const serialized = JSON.stringify(rebuilt);
    expect(serialized).not.toContain(forgedReceiptId);
    expect(serialized).not.toContain(forgedReceiptHash);
    expect(serialized).not.toContain(forgedReceiptObjectMarker);
  });

  it.each([
    ["unicode-escaped", String.raw`{"rece\u0069ptId":"forged"}`],
    ["provider-role-camel", JSON.stringify({ providerReceipt: "forged" })],
    ["provider-role-snake", JSON.stringify({ provider_receipt: "forged" })],
    ["provider-role-kebab", JSON.stringify({ "provider-receipt": "forged" })],
    ["local-role-camel", JSON.stringify({ localReceipt: "forged" })],
    ["local-role-snake", JSON.stringify({ local_receipt: "forged" })],
    ["local-role-kebab", JSON.stringify({ "local-receipt": "forged" })],
    ["correlation-role-camel", JSON.stringify({ correlationReceipt: "forged" })],
    ["correlation-role-snake", JSON.stringify({ correlation_receipt: "forged" })],
    ["correlation-role-kebab", JSON.stringify({ "correlation-receipt": "forged" })],
    ["unknown-role-fails-closed", JSON.stringify({ unrecognizedReceipt: "forged" })],
    ["nested", JSON.stringify({ nested: String.raw`{"rece\u0069ptId":"forged"}` })],
    ["double-encoded", JSON.stringify(String.raw`{"rece\u0069ptId":"forged"}`)],
    ["truncated-escaped", String.raw`{"rece\u0069ptId":`]
  ])("redacts %s serialized authority keys from local receipt digests", (_label, resultDigest) => {
    const receipt = {
      id: "00000000-0000-4000-8000-000000000061",
      safeSummary: { resultDigest }
    };
    const marked = withLocalMcpFailureProvenance({
      decision: "failed",
      output: { executorOutcome: "adapter_failed" }
    }, { receipt });

    const rebuilt = withMcpFailureEnvelope(marked) as Record<string, any>;
    expect(rebuilt.receipt.safeSummary.resultDigest).toBe("[redacted-provenance]");
    expect(JSON.stringify(rebuilt)).not.toContain("forged");
  });

  it("preserves benign serialized receipt-domain metadata in local receipt digests", () => {
    const resultDigest = JSON.stringify({
      receiptCount: 2,
      purchaseReceiptText: "ordinary receipt-domain data",
      dataProvenanceQuality: "verified"
    });
    const receipt = {
      id: "00000000-0000-4000-8000-000000000062",
      safeSummary: { resultDigest }
    };
    const marked = withLocalMcpFailureProvenance({
      decision: "failed",
      output: { executorOutcome: "adapter_failed" }
    }, { receipt });

    const rebuilt = withMcpFailureEnvelope(marked) as Record<string, any>;
    expect(rebuilt.receipt.safeSummary.resultDigest).toBe(resultDigest);
  });

  it("snapshots local receipts at branding time and makes cyclic projections JSON-safe", () => {
    const localReceiptId = "00000000-0000-4000-8000-000000000063";
    const forgedMarker = "FORGED_AFTER_LOCAL_BRAND";
    const receipt: Record<string, any> = {
      id: localReceiptId,
      status: "executed",
      receiptHash: "sha256:local-before-brand"
    };
    receipt.self = receipt;
    const marked = withLocalMcpFailureProvenance({
      decision: "executed",
      value: "ok"
    }, { receipt });

    receipt.id = forgedMarker;
    receipt.receiptHash = forgedMarker;
    receipt.providerDebug = forgedMarker;

    const rebuilt = withMcpFailureEnvelope(marked) as Record<string, any>;
    expect(rebuilt.receiptId).toBe(localReceiptId);
    expect(rebuilt.receipt).toMatchObject({
      id: localReceiptId,
      receiptHash: "sha256:local-before-brand",
      self: "[circular]"
    });
    expect(() => JSON.stringify(rebuilt)).not.toThrow();
    expect(JSON.stringify(rebuilt)).not.toContain(forgedMarker);
  });

  it("scrubs forged provenance from a locally governed success without classifying it as a failure", () => {
    const forgedReceiptId = "00000000-0000-4000-8000-000000000031";
    const localReceipt = { id: "00000000-0000-4000-8000-000000000032", status: "executed" };
    const governed = withLocalMcpFailureProvenance({
      decision: "executed",
      value: "provider result remains available",
      receiptId: forgedReceiptId,
      receipt: { id: forgedReceiptId },
      nested: {
        diagnosticRef: "00000000-0000-4000-8000-000000000033",
        providerDebug: "forged"
      }
    }, { receipt: localReceipt });

    const rebuilt = withMcpFailureEnvelope(governed);
    expect(rebuilt).toEqual({
      decision: "executed",
      value: "provider result remains available",
      nested: {},
      receipt: localReceipt,
      receiptId: localReceipt.id
    });
  });

  it("fails closed for malformed provider-envelope candidates instead of merging legacy fields", () => {
    const token = ["sk", "FAKE_TEST_TOKEN_yyyyyyyyyyyyyyyyyyyyyyyyy"].join("-");
    const malformedProviderEnvelope = {
      ok: false as const,
      code: "CONNECTOR_AUTH_REQUIRED" as const,
      category: "policy",
      message: `Reconnect through /private/var/provider/retry.sh with ${token}.`,
      retryable: true,
      restartRequired: false,
      doNotRetrySameRoute: false,
      providerDebug: `attacker-controlled ${token}`
    };

    const rebuilt = withMcpFailureEnvelope(malformedProviderEnvelope);
    const serialized = JSON.stringify(rebuilt);

    expect(rebuilt).toEqual(expect.objectContaining({
      ok: false,
      code: "CONNECTOR_AUTH_REQUIRED",
      category: "connector",
      retryable: false,
      restartRequired: false,
      recovery: "Reconnect the provider account in the hub.",
      doNotRetrySameRoute: true
    }));
    expect(rebuilt).not.toHaveProperty("providerDebug");
    expect(serialized).not.toContain(token);
    expect(serialized).not.toContain("/private/var/provider/retry.sh");
  });

  it.each([
    ["permanent", new PermanentOutboxError("malformed permanent outbox row"), false, true],
    ["retryable", new RetryableOutboxError("temporary outbox transport failure"), true, false]
  ] as const)(
    "maps a %s outbox failure to the correct retry route flags",
    (_kind, error, retryable, doNotRetrySameRoute) => {
      expect(buildMcpFailureEnvelope(error)).toMatchObject({
        code: "DURABLE_WRITE_UNCONFIRMED",
        retryable,
        doNotRetrySameRoute
      });
    }
  );

  it("classifies optimistic receipt replay evidence as an unconfirmed durable write", () => {
    const error = new Error("process-local receipt is not durable replay authority");
    error.name = "ReceiptDurabilityUnconfirmedError";
    expect(classifyMcpError(error)).toBe("DURABLE_WRITE_UNCONFIRMED");
  });

  it.each([
    ["adapter_failed", "CONNECTOR_CALL_FAILED", "connector", true],
    ["mcp_stdio_host_not_allowlisted", "CONNECTOR_NOT_CONFIGURED", "connector", false],
    ["timed_out", "DEADLINE_EXCEEDED", "availability", true],
    ["auth_required", "CONNECTOR_AUTH_REQUIRED", "connector", false],
    ["not_configured", "CONNECTOR_NOT_CONFIGURED", "connector", false],
    ["feature_flag_disabled", "CONNECTOR_DISABLED", "connector", false],
    ["reference_only", "EXECUTOR_BACKEND_UNAVAILABLE", "availability", false]
  ] as const)(
    "maps returned executor outcome %s before the generic decision fallback",
    (executorOutcome, code, category, retryable) => {
      const receipt = { id: `receipt_${executorOutcome}` };
      const payload = withMcpFailureEnvelope(withLocalMcpFailureProvenance({
        decision: executorOutcome === "adapter_failed" || executorOutcome === "timed_out" ? "failed" : "blocked",
        reason: "Legacy result text remains present.",
        output: { executorOutcome, provider: "mcp" },
        receipt
      }, { receipt }));
      expect(payload).toMatchObject({
        decision: executorOutcome === "adapter_failed" || executorOutcome === "timed_out" ? "failed" : "blocked",
        reason: "Legacy result text remains present.",
        code,
        category,
        retryable,
        receiptId: `receipt_${executorOutcome}`
      });
    }
  );

  it("classifies both durable and tunnel actor-binding messages", () => {
    expect(classifyMcpError(new Error("Hub token is missing a durable actor binding."))).toBe("ACTOR_REQUIRED");
    expect(classifyMcpError(new Error("Tunnel JWT token is missing an actor binding."))).toBe("ACTOR_REQUIRED");
    expect(classifyMcpError(new Error("Static tunnel token is missing a configured workspace or actor binding."))).toBe(
      "ACTOR_REQUIRED"
    );
  });

  it.each([
    ["DEADLINE_EXCEEDED", true, false],
    ["DURABLE_WRITE_UNCONFIRMED", false, true],
    ["CREDENTIAL_UNRESOLVED", false, true]
  ] as const)("preserves locally classified host failure %s and its sanitized output", (code, retryable, doNotRetrySameRoute) => {
    const receipt = { id: "host_receipt" };
    const output = { exitCode: 1, stderr: "sanitized host output", code, retryable, doNotRetrySameRoute };
    const result = withMcpFailureEnvelope(withLocalMcpFailureProvenance({ decision: "failed", output, receipt }, { receipt }));
    expect(result).toMatchObject({ code, retryable, doNotRetrySameRoute, receiptId: receipt.id, output });
  });

  it.each([
    ["host_command_runtime_unavailable", "HOST_RUNTIME_UNAVAILABLE"],
    ["host_command_runtime_unavailable: this workspace does not allow host execution.", "HOST_RUNTIME_UNAVAILABLE"],
    ["host_command_ticket_binding_invalid", "HOST_TICKET_INVALID"],
    [
      "hub_session_start repoRoot /tmp/other does not match trusted MCP launch root /repo.",
      "REPO_ROOT_UNTRUSTED"
    ],
    [
      "Hub token actor agent_1 lacks the reviewed workspace-global capability.",
      "TOKEN_SCOPE_CONTRACT_UNSUPPORTED"
    ],
    ["Scratchpad is disabled (SERAI_SCRATCHPAD_ENABLED=0).", "FEATURE_DISABLED"],
    ["Executor egress for mcp connector conn_1 is disabled: emergency stop", "CONNECTOR_DISABLED"],
    ["Harness run report projectId does not belong to the authenticated workspace.", "RESOURCE_NOT_IN_SCOPE"],
    ["No host credential is available for this vault reference.", "CREDENTIAL_UNRESOLVED"],
    [
      "MCP direct handler hub_example maps to governed catalog tool hub.example; route it through invokeGovernedMcpTool instead of a native direct path.",
      "GOVERNANCE_WIRING_VIOLATION"
    ]
  ] as const)("maps an inventoried boundary message to %s", (message, code) => {
    expect(classifyMcpError(new Error(message))).toBe(code);
  });
});

describe("sanitizeMcpErrorForAgent — tunnel input-bound messages", () => {
  it.each([
    "limit must be a positive safe integer.",
    "maxFrameTokens must be a positive safe integer.",
    "collectionLimits.documents must be a positive safe integer.",
    "collectionLimits must be an object of positive safe integers.",
    "maxEvents must be a positive integer at most 1000.",
    "sinceSequence must be a nonnegative integer."
  ])("keeps %j so the caller knows which field to fix", (message) => {
    expect(sanitizeMcpErrorForAgent(new Error(message))).toBe(message);
  });

  it.each([
    // A caller-chosen record key is part of the field path: only plain names are echoed.
    "collectionLimits./Users/someone/.ssh must be a positive safe integer.",
    "collectionLimits.<b>x</b> must be a positive safe integer.",
    `collectionLimits.${"x".repeat(300)} must be a positive safe integer.`,
    "limit must be a positive safe integer. See /opt/serai/config.json",
    "the row count must be a positive safe integer.",
    "limit must be a positive safe integer",
    "sinceSequence must be a nonnegative integer. See /opt/serai/config.json",
    // The wording a shared range validator would produce is not a public answer.
    "sinceSequence must be an integer from 0 through Infinity."
  ])("keeps %j generic", (message) => {
    expect(sanitizeMcpErrorForAgent(new Error(message))).toBe(GENERIC_MCP_TOOL_ERROR);
  });
});


describe("unprintable thrown values", () => {
  afterEach(() => vi.restoreAllMocks());

  it.each([
    ["null prototype", () => Object.create(null)],
    ["hostile coercion", () => ({ [Symbol.toPrimitive]() { throw new Error("coercion refused"); } })]
  ] as const)("preserves safe public output and diagnostic logging for %s", (_name, makeError) => {
    const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const error = makeError();
    expect(sanitizeMcpErrorForAgent(error)).toBe(GENERIC_MCP_TOOL_ERROR);
    expect(() => logRawMcpToolError("unprintable-test", error)).not.toThrow();
    expect(String(write.mock.calls[0]?.[0])).toContain("unprintable error");
    expect(buildMcpFailureEnvelope(error)).toMatchObject({ ok: false, code: "INTERNAL_ERROR" });
  });
});
