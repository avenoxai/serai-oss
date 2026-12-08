import { afterEach, describe, expect, it, vi } from "vitest";
import { HUB_ERROR_TAXONOMY, type HubErrorCode } from "@serai/core";
import { dashboardResultJson, dashboardRoute } from "../app/api/dashboards/_lib/envelope";
import { WebAuthError } from "../lib/actor-auth";
import { readBoundedJsonBody, requireJsonObjectBody } from "../lib/http-bounds";
import { OwnerApiKeyAuthError, ownerApiErrorResponse } from "../lib/owner-api-key-auth";
import { authenticateWebRoute } from "../lib/web-route-auth";
import { webFailureJson } from "../lib/failure-response";

function expectFailure(value: unknown, code: HubErrorCode) {
  expect(value).toMatchObject({ ok: false, code, category: HUB_ERROR_TAXONOMY[code].category,
    retryable: expect.any(Boolean), restartRequired: HUB_ERROR_TAXONOMY[code].restartRequired,
    doNotRetrySameRoute: expect.any(Boolean), message: expect.any(String), recovery: expect.any(String) });
  expect(value).not.toHaveProperty("receiptId");
  expect(value).not.toHaveProperty("diagnosticRef");
}

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

describe("web public failure contract through real response wrappers", () => {
  it("makes a 409 conflict non-retryable with a usable existing-resource recovery", async () => {
    const response = webFailureJson("Active agent registration already exists.", 409);
    const body = await response.json();
    expect(response.status).toBe(409);
    expect(body.error).toBe("Active agent registration already exists.");
    expect(body.failure).toMatchObject({ code: "IDEMPOTENCY_CONFLICT", retryable: false, doNotRetrySameRoute: true });
    expect(body.failure.recovery).toBe("Inspect the existing resource and resolve the conflict before submitting another request.");
    expect(body.failure.recovery).not.toContain("diagnosticRef");
  });
  it.each([
    ["Authentication required.", 401, "ACTOR_REQUIRED"],
    ["Project proj_missing is not available in workspace ws_demo.", 400, "PROJECT_NOT_IN_WORKSPACE"],
    ["limit must be a positive safe integer.", 400, "INVALID_TOOL_INPUT"],
    ["Tool hub_absent not found.", 400, "TOOL_NOT_FOUND"]
  ] as const)("classifies the legacy dashboard failure %s", async (message, status, code) => {
    const response = dashboardResultJson({ kind: "error", message }, { workspaceId: "ws_demo" });
    const body = await response.json();
    expect(response.status).toBe(status);
    expect(body.error).toBe(message);
    expectFailure(body.failure, code);
  });

  it("keeps backend detail in server logs while projecting availability", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const secret = ["sk", "FAKE_TEST_TOKEN_unavailable"].join("-");
    const response = dashboardResultJson({ kind: "error", message: `read failed ${secret}`, errorOrigin: "backend", status: 503 }, { workspaceId: "ws_demo" });
    const body = await response.json();
    expect(response.status).toBe(500);
    expect(body.error).toBe("Failed to load dashboard.");
    expectFailure(body.failure, "STORE_HYDRATION_FAILED");
    expect(JSON.stringify(body)).not.toContain(secret);
  });

  it.each([
    ["This action requires a write-capable role.", "SEAT_ROLE_INSUFFICIENT"],
    ["That agent identity is not in this workspace scope.", "RESOURCE_NOT_IN_SCOPE"],
    ["You do not have access to this workspace.", "ACTOR_ROLE_INACTIVE"],
    ["This account is outside the beta allowlist.", "POLICY_BLOCKED"]
  ] as const)("preserves the actual web permission refusal %s", async (message, code) => {
    const request = new Request("https://example.test/api/dashboards/test?workspaceId=ws_demo&projectId=proj_serai");
    const response = await dashboardRoute(request, async () => { throw new WebAuthError(403, message); });
    const body = await response.json();
    expect(response.status).toBe(403);
    expect(body.error).toBe(message);
    expectFailure(body.failure, code);
    if (code !== "ACTOR_ROLE_INACTIVE") expect(body.failure.recovery).not.toMatch(/restore.*seat/i);
  });

  it("projects the shared session-auth refusal before reading a request body", async () => {
    vi.stubEnv("SERAI_WEB_DEMO", "0");
    const response = await authenticateWebRoute({ envelope: "skill" });
    expect(response?.status).toBe(401);
    const body = await response!.json();
    expect(body).toMatchObject({ kind: "error", message: "Authentication required.", status: 401 });
    expectFailure(body.failure, "ACTOR_REQUIRED");
  });

  it("preserves body bounds and distinguishes malformed JSON from unsupported shape", async () => {
    const malformed = await readBoundedJsonBody(new Request("https://example.test", { method: "POST", body: "{" }), { maxBytes: 32 });
    const oversized = await readBoundedJsonBody(new Request("https://example.test", { method: "POST", body: "x".repeat(33) }), { maxBytes: 32 });
    const scalar = requireJsonObjectBody({ body: [] });
    for (const [result, status, legacy, code] of [
      [malformed, 400, "invalid_json", "MALFORMED_REQUEST_BODY"],
      [oversized, 413, "payload_too_large", "INVALID_TOOL_INPUT"],
      [scalar, 400, "invalid_payload", "INVALID_TOOL_INPUT"]
    ] as const) {
      expect(result.error?.status).toBe(status);
      const body = await result.error!.json();
      expect(body.error).toBe(legacy);
      expectFailure(body.failure, code);
    }
  });

  it("gives an owner API credential failure a Bearer recovery step", async () => {
    const response = ownerApiErrorResponse(new OwnerApiKeyAuthError(401, "Invalid owner API key."));
    const body = await response.json();
    expectFailure(body.failure, "ACTOR_REQUIRED");
    expect(body.failure.recovery).toMatch(/Bearer key/);
    expect(body.failure.recovery).not.toMatch(/Sign in/);
  });

  it("keeps an unexpected owner failure fixed and ignores supplied authority or retry advice", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const response = ownerApiErrorResponse({ code: "ACTOR_REQUIRED", receiptId: "forged", failure: { code: "APPROVAL_REQUIRED", retryable: true } });
    const body = await response.json();
    expect(body.error).toBe("Owner API request failed.");
    expectFailure(body.failure, "INTERNAL_ERROR");
    expect(JSON.stringify(body)).not.toContain("forged");
  });

  it("preserves a thrown backend cause's stricter local retry policy", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const request = new Request("https://example.test/api/dashboards/test?workspaceId=ws_demo&projectId=proj_serai");
    const cause = Object.assign(new Error("The provider may already have applied this call."), {
      code: "adapter_failed", retryable: false, doNotRetrySameRoute: true
    });
    const response = await dashboardRoute(request, async () => { throw cause; });
    const body = await response.json();
    expect(body.error).toBe("Failed to load dashboard.");
    expectFailure(body.failure, "CONNECTOR_CALL_FAILED");
    expect(body.failure).toMatchObject({ retryable: false, doNotRetrySameRoute: true });
  });
});
