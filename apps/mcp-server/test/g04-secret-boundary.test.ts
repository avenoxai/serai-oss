import { describe, expect, it, vi } from "vitest";

import { jsonResponse } from "../src/server-context.js";
import { sanitizeMcpModelPayload, sanitizeUntrustedMcpPayload } from "../src/errors.js";

const SENTINEL = ["sk", "FAKE_G04_MCP_xxxxxxxxxxxxxxxxxxxxx"].join("-");

describe("G04 MCP complete output boundary", () => {
  it("preserves a native task-claim capability only with final issuer provenance", () => {
    const claimToken = "claim-token-must-reach-the-worker";
    const payload = {
      decision: "executed",
      task: {
        id: "task-1",
        status: "running",
        claimedByActorId: "actor-1",
        claimLeaseExpiresAt: "2099-01-01T00:00:00.000Z",
        claimToken
      },
      receipt: {
        status: "executed",
        toolName: "hub_invoke_tool",
        metadata: {
          finalizationStage: "final",
          executorOutcome: "executed",
          targetToolName: "hub.claim_workflow_task",
          targetProvider: "native"
        }
      },
      diagnostics: {}
    };

    const issued = jsonResponse(payload, undefined, { issuedCapability: "workflow-task-claim" });
    const issuedPayload = JSON.parse(issued.content[0]?.text ?? "{}") as any;
    expect(issuedPayload.task.claimToken).toBe(claimToken);
    expect(issuedPayload.diagnostics.wireBytes).toBe(Buffer.byteLength(issued.content[0]?.text ?? ""));

    const ordinary = JSON.parse(jsonResponse(payload).content[0]?.text ?? "{}") as any;
    expect(ordinary.task.claimToken).toBe("[redacted]");
    const spoofed = JSON.parse(jsonResponse({ ...payload, receipt: { ...payload.receipt, metadata: {
      ...payload.receipt.metadata,
      targetToolName: "caller.supplied"
    } } }, undefined, { issuedCapability: "workflow-task-claim" }).content[0]?.text ?? "{}") as any;
    expect(spoofed.task.claimToken).toBe("[redacted]");
    const nested = JSON.parse(jsonResponse({ ok: true, result: { claimToken } }, undefined, {
      issuedCapability: "workflow-task-claim"
    }).content[0]?.text ?? "{}") as any;
    expect(nested.result.claimToken).toBe("[redacted]");
  });

  it("preserves a minted hub token only in the explicit issuer response shape", () => {
    const token = "header.payload.signature";
    const payload = {
      token,
      authorizationHeader: `Bearer ${token}`,
      claims: { sub: "user-1", workspace_id: "ws-1" }
    };
    const issued = JSON.parse(jsonResponse(payload, undefined, { issuedCapability: "hub-token" }).content[0]?.text ?? "{}") as any;
    expect(issued.token).toBe(token);
    expect(issued.authorizationHeader).toBe(`Bearer ${token}`);
    expect((JSON.parse(jsonResponse(payload).content[0]?.text ?? "{}") as any).token).toBe("[redacted]");
    expect((JSON.parse(jsonResponse({ ...payload, authorizationHeader: "Bearer attacker" }, undefined, {
      issuedCapability: "hub-token"
    }).content[0]?.text ?? "{}") as any).token).toBe("[redacted]");
  });

  it("preserves only explicitly owned JSON Schema structure while scrubbing schema values", () => {
    const inputSchema = {
      type: "object",
      properties: {
        hubToken: {
          type: "string",
          description: `credential supplied by ${SENTINEL}`,
          default: SENTINEL,
          examples: [SENTINEL]
        },
        nested: {
          type: "array",
          items: {
            type: "object",
            properties: {
              apiToken: { type: "string" }
            }
          }
        }
      }
    };
    const callerLookalike = {
      type: "object",
      properties: { hubToken: { type: "string" } }
    };
    const response = jsonResponse({
      inputSchema,
      callerLookalike,
      hubToken: SENTINEL
    }, undefined, { ownedJsonSchemas: [inputSchema] });
    const payload = JSON.parse(response.content[0]?.text ?? "{}") as any;

    expect(payload.inputSchema.properties.hubToken.type).toBe("string");
    expect(payload.inputSchema.properties.nested.items.properties.apiToken).toEqual({ type: "string" });
    expect(payload.inputSchema.properties.hubToken.description).toContain("REDACTED:openai-key");
    expect(payload.inputSchema.properties.hubToken.default).toBe("[redacted]");
    expect(payload.inputSchema.properties.hubToken.examples).toEqual(["[redacted]"]);
    expect(payload.callerLookalike.properties.hubToken).toBe("[redacted]");
    expect(payload.hubToken).toBe("[redacted]");
    expect(response.content[0]?.text).not.toContain(SENTINEL);
  });

  it("scrubs both text content and structuredContent", () => {
    const response = jsonResponse({
      ok: false,
      error: { code: "CONNECTOR_CALL_FAILED", message: `provider error ${SENTINEL}` },
      title: `title ${SENTINEL}`,
      body: `body ${SENTINEL}`,
      path: `/private/${SENTINEL}`,
      sourceUri: `https://example.test/${SENTINEL}`,
      metadata: { citation: SENTINEL },
      reason: `reason ${SENTINEL}`,
      warning: `warning ${SENTINEL}`,
      diagnostics: { providerError: SENTINEL, nested: [{ value: SENTINEL }] }
    });
    expect(JSON.stringify(response)).not.toContain(SENTINEL);
    expect(response.content[0]?.text).toContain("MCP tool failed inside the hub");
    expect(response.structuredContent).toBeDefined();
  });

  it("scrubs ordinary proxy payloads and restored local provenance alike", () => {
    const payload = { ok: true, result: { nested: SENTINEL }, warning: `warning ${SENTINEL}` };
    expect(JSON.stringify(sanitizeUntrustedMcpPayload(payload))).not.toContain(SENTINEL);
    expect(JSON.stringify(sanitizeMcpModelPayload(payload))).not.toContain(SENTINEL);
  });

  it("does not invoke accessors or toJSON and safely terminates cycles", () => {
    const getter = vi.fn(() => SENTINEL);
    const toJSON = vi.fn(() => ({ leaked: SENTINEL }));
    const unsafe = Object.defineProperty({ toJSON }, "value", { enumerable: true, get: getter });
    const inputSchema = { type: "object", properties: { hubToken: { type: "string" } } };
    const payload: Record<string, unknown> = { unsafe, inputSchema };
    payload.self = payload;
    const clean = jsonResponse(payload, undefined, { ownedJsonSchemas: [inputSchema] });
    expect(getter).not.toHaveBeenCalled();
    expect(toJSON).not.toHaveBeenCalled();
    expect(JSON.stringify(clean)).not.toContain(SENTINEL);
    expect(JSON.stringify(clean)).toContain("unserializable");
    expect(JSON.parse(clean.content[0]?.text ?? "{}").inputSchema.properties.hubToken).toEqual({ type: "string" });
  });
});
