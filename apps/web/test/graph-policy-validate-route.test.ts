import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "../app/api/graph/policy/validate/route";
import type { NextRequest } from "next/server";
import type { DbClient } from "../lib/db";

const mocks = vi.hoisted(() => ({ getRequestDbClient: vi.fn() }));

vi.mock("../lib/request-context", async () => ({
  ...await vi.importActual<typeof import("../lib/request-context")>("../lib/request-context"),
  getRequestDbClient: mocks.getRequestDbClient
}));

function supabaseDb(userId: string | null): DbClient {
  return {
    kind: "supabase",
    url: "https://example.supabase.co",
    client: {
      auth: {
        getUser: async () => userId
          ? { data: { user: { id: userId } }, error: null }
          : { data: { user: null }, error: { message: "no session" } }
      }
    }
  } as unknown as DbClient;
}

// Cedar validation consumes CPU. Only a verified web session may reach parsing and simulation;
// body and batch bounds remain in force for authenticated callers.
function jsonRequest(body: unknown): NextRequest {
  return new Request("http://localhost/api/graph/policy/validate", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body)
  }) as NextRequest;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("SERAI_ACCESS_MODE", "open");
  mocks.getRequestDbClient.mockResolvedValue(supabaseDb("user_avenox"));
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("apps/web /api/graph/policy/validate (H1 hardening)", () => {
  it("returns 401 before reading an anonymous request body", async () => {
    mocks.getRequestDbClient.mockResolvedValue(supabaseDb(null));
    const response = await POST(jsonRequest({ policyText: "a".repeat(70 * 1024) }));
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "Authentication required." });
  });

  it("respects the closed-beta access wall before compiling a draft", async () => {
    vi.stubEnv("SERAI_ACCESS_MODE", "closed");
    vi.stubEnv("SERAI_ACCESS_ALLOWLIST", "allowed@example.com");
    const response = await POST(jsonRequest({ policyText: "permit(principal, action, resource);" }));
    expect(response.status).toBe(403);
  });

  it("validates a normal small draft and returns validation + simulations", async () => {
    const response = await POST(jsonRequest({ policyText: "", cases: [] }));
    expect(response.status).toBe(200);
    const payload = (await response.json()) as { validation?: unknown; simulations?: unknown };
    expect(payload).toHaveProperty("validation");
    expect(Array.isArray(payload.simulations)).toBe(true);
  });

  it("rejects an over-large body with 413 (bounded parse)", async () => {
    const huge = "a".repeat(70 * 1024); // > 64KB cap
    const response = await POST(jsonRequest({ policyText: huge }));
    expect(response.status).toBe(413);
    const payload = (await response.json()) as { error?: string };
    expect(payload.error).toBe("payload_too_large");
  });

  it("rejects a simulation batch beyond the cap with 400 (no unbounded simulate)", async () => {
    const response = await POST(jsonRequest({ policyText: "", cases: Array.from({ length: 65 }, () => ({})) }));
    expect(response.status).toBe(400);
    const payload = (await response.json()) as { error?: string };
    expect(payload.error).toBe("too_many_simulation_cases");
  });

  it("never reflects an internal engine error message (static failure copy)", async () => {
    // A non-string policyText degrades to "" rather than throwing; malformed JSON is rejected by the
    // bounded reader as invalid_json. Either way the response carries only a static, mapped error —
    // never a raw engine/driver detail string.
    const malformed = new Request("http://localhost/api/graph/policy/validate", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{ not json"
    }) as NextRequest;
    const response = await POST(malformed);
    expect(response.status).toBe(400);
    const payload = (await response.json()) as { error?: string };
    expect(payload.error).toBe("invalid_json");
  });
});

describe("apps/web /api/graph/policy/validate non-object bodies", () => {
  it("answers a null body with 400 instead of throwing", async () => {
    const response = await POST(jsonRequest(null));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "invalid_payload" });
  });

  it.each([["[]"], ['"policy"'], ["7"]])("answers the non-object body %s with 400", async (raw) => {
    const request = new Request("http://localhost/api/graph/policy/validate", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: raw
    }) as NextRequest;
    const response = await POST(request);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "invalid_payload" });
  });

  it.each([["null"], ["[]"], ["7"], ["{ not json"]])(
    "answers an anonymous %s body with 401, never a body-shape 400",
    async (raw) => {
      // The shape refusal sits behind the session check: an anonymous caller learns nothing about
      // how the route reads a body.
      mocks.getRequestDbClient.mockResolvedValue(supabaseDb(null));
      const request = new Request("http://localhost/api/graph/policy/validate", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: raw
      }) as NextRequest;
      const response = await POST(request);
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: "Authentication required." });
    }
  );

  it("still validates an object body", async () => {
    const response = await POST(jsonRequest({ policyText: "", cases: [] }));
    expect(response.status).toBe(200);
  });
});
