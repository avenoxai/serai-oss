import { expectedPublicFailure } from "./helpers/public-failure";
import { describe, expect, it } from "vitest";
import { POST } from "../app/api/performance/vitals/route";

function request(body: string | Record<string, unknown>, headers: HeadersInit = {}): Request {
  const payload = typeof body === "string" ? body : JSON.stringify(body);
  return new Request("http://localhost/api/performance/vitals", {
    method: "POST",
    body: payload,
    headers: {
      "content-type": "application/json",
      ...headers
    }
  });
}

describe("apps/web /api/performance/vitals", () => {
  it("accepts the opt-in web-vitals beacon shape without persisting payloads", async () => {
    const response = await POST(request({ kind: "web-vital", name: "LCP", value: 123.4, route: "/app" }));

    expect(response.status).toBe(204);
    expect(await response.text()).toBe("");
  });

  it("accepts response-budget telemetry from dashboard envelopes", async () => {
    const response = await POST(request({
      kind: "response-budget",
      name: "dashboard:command-center",
      encodedBytes: 2048,
      decodedBytes: 2048,
      tokenEstimate: 512,
      serializeMs: 2.5
    }));

    expect(response.status).toBe(204);
    expect(await response.text()).toBe("");
  });

  it("rejects unknown metric kinds", async () => {
    const response = await POST(request({ kind: "raw-log", name: "x" }));

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "invalid_metric" });
  });

  it("rejects oversized telemetry bodies before JSON parsing work", async () => {
    const body = JSON.stringify({ kind: "web-vital", name: "LCP", padding: "x".repeat(17 * 1024) });
    const response = await POST(request(body, { "content-length": String(body.length) }));

    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({ error: "payload_too_large", failure: expectedPublicFailure("INVALID_TOOL_INPUT", "The request body exceeds the allowed size.") });
  });
});
