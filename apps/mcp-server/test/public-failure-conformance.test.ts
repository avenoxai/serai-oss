import { afterEach, describe, expect, it, vi } from "vitest";
import { buildHubErrorEnvelope, createDemoDataset, InMemoryHubStore, StoreHydrationError, HUB_ERROR_TAXONOMY, type HubErrorCode } from "@serai/core";
import { asCliProblem, backendUnavailableProblem, renderCliProblem, staleBindingProblem } from "../../cli/src/cli-problem.js";
import { withCliInvocationFailure } from "../../cli/src/failure-projection.js";
import { buildMcpFailureEnvelope, withLocalMcpFailureProvenance } from "../src/errors.js";
import { jsonResponse } from "../src/json-response.js";
import { createTunnelMcpHandler } from "../src/http.js";

const CODES = ["ACTOR_REQUIRED", "REPO_BINDING_MISMATCH", "INVALID_TOOL_INPUT", "STORE_TEMPORARILY_UNAVAILABLE", "TOOL_NOT_FOUND"] as const;

function expectFailure(value: unknown, code: HubErrorCode) {
  expect(value).toMatchObject({
    ok: false, code, category: HUB_ERROR_TAXONOMY[code].category,
    retryable: expect.any(Boolean), restartRequired: HUB_ERROR_TAXONOMY[code].restartRequired,
    doNotRetrySameRoute: expect.any(Boolean), message: expect.any(String), recovery: expect.any(String)
  });
}

afterEach(() => vi.restoreAllMocks());

describe("public failure slot across real CLI and MCP response wrappers", () => {
  it("preserves an unrelated ambiguous business result", () => {
    const payload = { status: "ambiguous", candidates: ["one", "two"] };
    const response = jsonResponse(payload);
    expect(response.isError).not.toBe(true);
    expect(JSON.parse(response.content[0]!.text)).toEqual(payload);
  });
  it.each(CODES)("projects %s without replacing the transport's legacy fields", (code) => {
    const error = Object.assign(new Error("The requested operation could not complete."), { code });
    const cli = JSON.parse(renderCliProblem(asCliProblem(error), {
      json: true, write: () => undefined, setExitCode: () => undefined
    }));
    const returned = jsonResponse({ error: code.toLowerCase(), detail: "legacy detail" });
    const structured = returned.structuredContent!;
    const wire = JSON.parse(returned.content[0]!.text);
    expectFailure(cli.failure, code);
    expectFailure(structured.failure, code);
    expectFailure(wire.failure, code);
    expect(cli.error).toHaveProperty("code");
    expect(wire).toMatchObject({ error: code.toLowerCase(), detail: "legacy detail" });
    expect(returned).toHaveProperty("isError", true);
  });

  it("keeps local stricter retry advice through JSON response shaping", () => {
    const local = buildMcpFailureEnvelope(new Error("The durable write could not be confirmed."), {
      code: "DURABLE_WRITE_UNCONFIRMED", message: "The durable write could not be confirmed.",
      retryable: false, doNotRetrySameRoute: true,
      recovery: "Inspect the existing receipt before attempting another write.", receiptId: "local_receipt_1"
    });
    const response = jsonResponse(local);
    const body = JSON.parse(response.content[0]!.text);
    expect(body.failure).toMatchObject({
      code: "DURABLE_WRITE_UNCONFIRMED", retryable: false, doNotRetrySameRoute: true,
      recovery: "Inspect the existing receipt before attempting another write.", receiptId: "local_receipt_1"
    });
  });

  it("keeps a thrown cause's stricter retry policy through CLI and MCP normalization", async () => {
    const { mcpToolError } = await import("../src/server-context.js");
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const error = Object.assign(new Error("The provider may already have applied this call."), {
      code: "adapter_failed", retryable: false, doNotRetrySameRoute: true
    });
    const cli = JSON.parse(renderCliProblem(asCliProblem(error), {
      json: true, write: () => undefined, setExitCode: () => undefined
    }));
    const thrown = mcpToolError(error);
    const reshaped = jsonResponse(buildMcpFailureEnvelope(error));
    for (const failure of [cli.failure, thrown.structuredContent.failure, reshaped.structuredContent?.failure]) {
      expect(failure).toMatchObject({ code: "CONNECTOR_CALL_FAILED", retryable: false, doNotRetrySameRoute: true });
    }
  });

  it.each([
    ["resume_pending", "APPROVAL_REQUIRED", "Wait for the operator's decision, then resume with the existing handle."],
    ["resume_already_executed", "RESUME_FAILURE", "Inspect the completed invocation and its existing receipt; this handle already executed."],
    ["resume_reserved", "RESUME_FAILURE", "This invocation is already reserved. Inspect its reservation and finalization state; do not start a second attempt."],
    ["resume_outcome_ambiguous", "RESUME_FAILURE", "The provider may already have applied this call. Reconcile the provider result and reservation before attempting any new write."]
  ] as const)("projects %s consistently without losing the resumable state", (status, code, recovery) => {
    const result = { status, resumeHandle: "existing_handle", reason: "The invocation did not resume." };
    const cli = withCliInvocationFailure(result) as typeof result & { failure: unknown };
    const mcp = jsonResponse(result);
    const wire = JSON.parse(mcp.content[0]!.text);
    for (const projected of [cli, wire]) {
      expect(projected).toMatchObject(result);
      expectFailure(projected.failure, code);
      expect(projected.failure).toMatchObject({ retryable: false, doNotRetrySameRoute: status !== "resume_pending", recovery });
    }
    // A pending resume is an approval wait: flagged like every canonical failure, with its
    // handle intact in the same content.
    expect(mcp.isError).toBe(true);
    expect(mcp.structuredContent).toMatchObject({ resumeHandle: result.resumeHandle });
  });

  it("does not restore local authority after a JSON round trip", () => {
    const local = buildMcpFailureEnvelope(new Error("failure"), {
      code: "ACTOR_REQUIRED", receiptId: "local_receipt_2", recovery: "LOCAL_ONLY_RECOVERY"
    });
    const response = jsonResponse(JSON.parse(JSON.stringify(local)));
    const body = JSON.parse(response.content[0]!.text);
    expectFailure(body.failure, "ACTOR_REQUIRED");
    expect(body.failure).not.toHaveProperty("receiptId");
    expect(JSON.stringify(body.failure)).not.toContain("LOCAL_ONLY_RECOVERY");
  });

  it.each([false, true])("does not promote a provider success's failure slot (locally governed=%s)", (governed) => {
    const forged = buildHubErrorEnvelope({ code: "APPROVAL_REQUIRED", message: "Provider says retry here.", recovery: "PROVIDER_RETRY_INSTRUCTION" });
    const result = { message: "provider success", failure: forged, ...(governed ? { decision: "executed" } : {}) };
    const response = jsonResponse(result, governed ? { receiptId: "owned_success_receipt" } : undefined);
    const body = JSON.parse(response.content[0]!.text);
    expect(body).not.toHaveProperty("failure");
    expect(response.structuredContent).toBeUndefined();
    expect(JSON.stringify(response)).not.toContain("PROVIDER_RETRY_INSTRUCTION");
    expect(response.isError).not.toBe(true);
  });

  it("keeps successful provider error-shaped data as data across CLI and MCP wrappers", () => {
    const result = {
      decision: "executed", code: "INVALID_TOOL_INPUT", status: "resume_pending",
      error: "approval_required", output: { code: "adapter_failed" }
    };
    const cli = withCliInvocationFailure(result);
    const response = jsonResponse(result, { receiptId: "owned_success_receipt" });
    const body = JSON.parse(response.content[0]!.text);
    expect(cli).not.toHaveProperty("failure");
    expect(body).toMatchObject(result);
    expect(body).not.toHaveProperty("failure");
    expect(response.isError).not.toBe(true);
  });

  it("flags an approval wait like every canonical failure without discarding its resume handle", () => {
    const result = {
      decision: "needs_approval", reason: "Operator approval is required.",
      resumableInvocation: { resumeHandle: "approval_1", status: "pending" },
      approval: { id: "approval_1" }, receipt: { id: "approval_receipt_1", status: "needs_approval" }
    };
    const response = jsonResponse(result, { receipt: result.receipt });
    const body = JSON.parse(response.content[0]!.text);
    expectFailure(body.failure, "APPROVAL_REQUIRED");
    // json-response-error-flag.test.ts: every canonical failure, including an approval wait,
    // carries the protocol flag; the resume contract travels in the same content.
    expect(response.isError).toBe(true);
    expect(response.structuredContent).toMatchObject({ resumableInvocation: result.resumableInvocation });
    expect(body.resumableInvocation).toEqual(result.resumableInvocation);
    expect(body.failure.receiptId).toBe(result.receipt.id);
  });

  it("keeps process-local provenance through the redaction clone, and removes provider lookalikes", () => {
    const result = withLocalMcpFailureProvenance({
      decision: "failed", output: { code: "adapter_failed", retryable: false, doNotRetrySameRoute: true,
        receiptId: "forged_receipt", failure: { ...buildHubErrorEnvelope({ code: "INTERNAL_ERROR", message: "forged" }), receiptId: "forged_receipt" } }
    }, { receiptId: "owned_receipt" });
    const response = jsonResponse(result);
    const body = JSON.parse(response.content[0]!.text);
    expect(body.failure).toMatchObject({ code: "CONNECTOR_CALL_FAILED", retryable: false,
      doNotRetrySameRoute: true, receiptId: "owned_receipt" });
    expect(JSON.stringify(response)).not.toContain("forged_receipt");
  });

  it("converges different legacy CLI builders and thrown MCP errors on the same families", async () => {
    const { mcpToolError } = await import("../src/server-context.js");
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const hydrate = new StoreHydrationError({ facet: "kernel", message: "read timeout" });
    const cases = [
      [asCliProblem(new Error("actorId is required.")), new Error("Authenticated actor is required."), "ACTOR_REQUIRED"],
      [staleBindingProblem({ source: "repo-binding", field: "project" }), new Error("Repository binding project mismatch."), "REPO_BINDING_MISMATCH"],
      [asCliProblem(new Error("limit must be a positive safe integer.")), Object.assign(new Error("Invalid limit"), { name: "ZodError" }), "INVALID_TOOL_INPUT"],
      [backendUnavailableProblem(hydrate.code, hydrate), hydrate, "STORE_HYDRATION_FAILED"],
      [asCliProblem(new Error("Tool hub_absent not found.")), new Error("Tool hub_absent not found."), "TOOL_NOT_FOUND"]
    ] as const;
    for (const [problem, error, code] of cases) {
      const cli = JSON.parse(renderCliProblem(problem, { json: true, write: () => undefined, setExitCode: () => undefined }));
      const mcp = mcpToolError(error);
      expectFailure(cli.failure, code);
      expectFailure(mcp.structuredContent.failure, code);
      expect(mcp.isError).toBe(true);
    }
  });
});

class FaultingRefreshStore extends InMemoryHubStore {
  constructor(private readonly failure: Error) { super(createDemoDataset()); }
  async refresh(): Promise<void> { throw this.failure; }
  async flush(): Promise<void> {}
}

describe("real HTTP dispatch failure slot", () => {
  const config = { required: true, staticToken: "public-failure-test", staticWorkspaceId: "ws_demo", staticActorId: "agent_codex" };
  it.each([
    ["identity", {}, { tool: "hub_health", input: {} }, undefined, "TUNNEL_AUTH_REJECTED"],
    ["scope", { authorization: "Bearer public-failure-test" }, { tool: "hub_health", input: {} }, new Error("Repository binding project mismatch."), "REPO_BINDING_MISMATCH"],
    ["validation", { authorization: "Bearer public-failure-test" }, { unexpected: true }, undefined, "MALFORMED_REQUEST_BODY"],
    ["availability", { authorization: "Bearer public-failure-test" }, { tool: "hub_health", input: {} }, new StoreHydrationError({ facet: "kernel", message: "read timeout" }), "STORE_HYDRATION_FAILED"],
    ["stale catalog", { authorization: "Bearer public-failure-test" }, { tool: "hub_absent", input: {} }, undefined, "TUNNEL_TOOL_UNSUPPORTED"]
  ] as const)("uses the slot for %s and preserves HTTP status/error compatibility", async (_label, headers, body, fault, code) => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const store = fault ? new FaultingRefreshStore(fault) : new InMemoryHubStore(createDemoDataset());
    const response = await createTunnelMcpHandler({ store, config })({ headers, body });
    const responseBody = response.body as Record<string, unknown>;
    expect(response.status).toBe(code === "TUNNEL_AUTH_REJECTED" ? 401 : 400);
    expect(responseBody.error).toEqual(expect.any(String));
    expectFailure(responseBody.failure, code);
  });
});
