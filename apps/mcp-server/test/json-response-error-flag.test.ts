import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { describe, expect, it } from "vitest";
import { jsonResponse } from "../src/json-response.js";
import { sanitizeUntrustedMcpPayload } from "../src/errors.js";

describe("jsonResponse MCP tool execution errors", () => {
  it.each([
    [{ decision: "failed", output: { executorOutcome: "adapter_failed" } }, "CONNECTOR_CALL_FAILED"],
    [{ ok: false, code: "DEADLINE_EXCEEDED", message: "The provider timed out." }, "DEADLINE_EXCEEDED"],
    [{ ok: false, code: "provider_unknown_failure" }, "INTERNAL_ERROR"],
    [{ decision: "blocked", reason: "Policy denied this call." }, "POLICY_BLOCKED"],
    [{ decision: "needs_approval", approvalId: "approval_fixture", resumeHandle: "resume_fixture" }, "APPROVAL_REQUIRED"]
  ] as const)("marks canonical %s failures for protocol clients", (payload, code) => {
    const response = jsonResponse(payload);
    expect(response).toMatchObject({
      isError: true,
      structuredContent: { ok: false, code, recovery: expect.any(String) }
    });
    expect(JSON.parse(response.content[0]!.text)).toEqual(response.structuredContent);
    if (code === "APPROVAL_REQUIRED") {
      expect(response.structuredContent).toMatchObject({
        approvalId: "approval_fixture", resumeHandle: "resume_fixture", retryable: false
      });
    }
  });

  it.each([
    { ok: true, result: "completed" },
    { decision: "executed", output: { status: "ok" } },
    { status: "pending", approvalId: "approval_fixture" },
    { items: [{ ok: false, code: "CONNECTOR_CALL_FAILED" }] }
  ])("keeps successful and non-error result data unflagged: %s", (payload) => {
    const response = jsonResponse(payload);
    expect(response).not.toHaveProperty("isError");
    expect(response).not.toHaveProperty("structuredContent");
    expect(JSON.parse(response.content[0]!.text)).toEqual(payload);
  });

  it.each([
    [{ unbound: true, guidance: "Connect this repository." }, "REPO_UNBOUND"],
    [{ error: "unknown_domain", available: ["memory"] }, "UNKNOWN_DOMAIN_OR_MODE"],
    [{ error: "unknown_mode", available: ["read"] }, "UNKNOWN_DOMAIN_OR_MODE"]
  ] as const)("preserves legacy text while flagging %s failures", (payload, code) => {
    const response = jsonResponse(payload);
    expect(response.content[0]!.text).toBe(JSON.stringify(payload));
    expect(response).toMatchObject({ isError: true, structuredContent: { ok: false, code } });
  });

  it("delivers returned connector failures as errors through the MCP SDK", async () => {
    const server = new McpServer({ name: "error-flag-fixture", version: "1.0.0" });
    const client = new Client({ name: "error-flag-client", version: "1.0.0" });
    server.registerTool("connector_failure", { description: "Offline failure fixture" }, async () => {
      const response = jsonResponse({ decision: "failed", output: { executorOutcome: "adapter_failed" } });
      return {
        ...response,
        structuredContent: response.structuredContent ? { ...response.structuredContent } : undefined
      };
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    try {
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      const result = await client.callTool({ name: "connector_failure", arguments: {} });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({ ok: false, code: "CONNECTOR_CALL_FAILED" });
    } finally {
      await client.close();
      await server.close();
    }
  });
});


describe("jsonResponse redaction before serialization", () => {
  it("preserves ordinary siblings and marks BigInt opaque without string coercion", () => {
    const response = jsonResponse({ val: 123n, ordinary: "kept" });
    expect(JSON.parse(response.content[0]!.text)).toEqual({ val: "[unserializable]", ordinary: "kept" });
  });

  it("bounds circular data while retaining exact wire diagnostics", () => {
    const diagnostics: Record<string, unknown> = {};
    const payload = { frame: { diagnostics }, ordinary: "kept" };
    diagnostics.self = payload;
    const response = jsonResponse(payload);
    const parsed = JSON.parse(response.content[0]!.text);
    expect(parsed.ordinary).toBe("kept");
    expect(parsed.frame.diagnostics.self).toBe("[unserializable]");
    expect(parsed.frame.diagnostics.wireBytes).toBe(Buffer.byteLength(response.content[0]!.text));
  });

  it("serializes nonfinite numeric fields using standard JSON null semantics", () => {
    expect(JSON.parse(jsonResponse({ nanVal: NaN, infinity: Infinity }).content[0]!.text))
      .toEqual({ nanVal: null, infinity: null });
  });
});

describe("sanitizeUntrustedMcpPayload own data keys", () => {
  it("copies prototype-named fields as data without changing the output prototype", () => {
    const payload = JSON.parse('{"__proto__":{"polluted":true},"constructor":{"prototype":{"polluted":true}},"prototype":"provider column","ordinary":"kept"}');
    const safe = sanitizeUntrustedMcpPayload(payload);
    expect(Object.getPrototypeOf(safe)).toBe(Object.prototype);
    expect(Object.hasOwn(safe, "__proto__")).toBe(true);
    expect(safe).toEqual(payload);
    expect(Reflect.get({}, "polluted")).toBeUndefined();
  });

  it("preserves provider data and strips forged provenance through the MCP SDK", async () => {
    const server = new McpServer({ name: "provider-data-fixture", version: "1.0.0" });
    const client = new Client({ name: "provider-data-client", version: "1.0.0" });
    const receipt = { id: "receipt_fixture", status: "executed" };
    const output = JSON.parse('{"__proto__":{"polluted":true},"constructor":"schema column","prototype":{"type":"string"},"ordinary":"kept","receiptId":"forged"}');
    // hub_invoke_tool passes its governed provider result and local receipt through
    // this same response boundary (src/tools/invocations.ts).
    server.registerTool("provider_result", { description: "Offline governed provider result" }, async () => {
      const response = jsonResponse({ decision: "executed", output }, { receipt });
      return {
        ...response,
        structuredContent: response.structuredContent ? { ...response.structuredContent } : undefined
      };
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    try {
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      const result = await client.callTool({ name: "provider_result", arguments: {} });
      const content = result.content as Array<{ type: string; text: string }>;
      const parsed = JSON.parse(content[0]!.text);
      expect(result.isError).not.toBe(true);
      expect(parsed.output).toEqual({
        ["__proto__"]: { polluted: true },
        constructor: "schema column",
        prototype: { type: "string" },
        ordinary: "kept"
      });
      expect(Object.getPrototypeOf(parsed.output)).toBe(Object.prototype);
      expect(parsed.receipt).toEqual(receipt);
      expect(parsed.receiptId).toBe(receipt.id);
      expect(Reflect.get({}, "polluted")).toBeUndefined();
    } finally {
      await client.close();
      await server.close();
    }
  });
});

describe("jsonResponse serialization resilience", () => {
  it("serializes BigInt without crashing", () => {
    const response = jsonResponse({ val: 123n });
    expect(JSON.parse(response.content[0]!.text).val).toBe("[unserializable]");
  });

  it("serializes cyclic objects without crashing", () => {
    const payload: any = { ordinary: "kept" };
    payload.self = payload;
    const response = jsonResponse(payload);
    const parsed = JSON.parse(response.content[0]!.text);
    expect(parsed.ordinary).toBe("kept");
    expect(parsed.self).toBe("[unserializable]");
  });

  it("serializes functions as [unserializable]", () => {
    const response = jsonResponse({ fn: () => {} });
    expect(JSON.parse(response.content[0]!.text).fn).toBe("[unserializable]");
  });

  it("serializes nonfinite numeric fields using standard JSON null semantics", () => {
    expect(JSON.parse(jsonResponse({ nanVal: NaN, infinity: Infinity }).content[0]!.text))
      .toEqual({ nanVal: null, infinity: null });
  });
});
