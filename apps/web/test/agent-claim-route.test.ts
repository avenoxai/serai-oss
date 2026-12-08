import { expectedPublicFailure } from "./helpers/public-failure";
import type { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as postClaim } from "../app/api/agents/claim/route";
import { POST as postPreview } from "../app/api/agents/preview/route";
import * as dbModule from "../lib/db";
import { resetDbClientForTesting } from "../lib/db";

const ENV_KEYS = [
  "NEXT_PUBLIC_SUPABASE_URL",
  "SUPABASE_SERVICE_ROLE_KEY",
  "NEXT_PUBLIC_SUPABASE_ANON_KEY",
  "SERAI_FORCE_DEMO",
  "SERAI_ACCESS_MODE",
  "SERAI_ACCESS_ALLOWLIST"
];

function request(body?: unknown): NextRequest {
  return new Request("http://localhost/api/agents/claim", {
    method: "POST",
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined
  }) as NextRequest;
}

function rawRequest(body: string): NextRequest {
  return new Request("http://localhost/api/agents/claim", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body
  }) as NextRequest;
}

describe("/api/agents/claim route behavior", () => {
  const original: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const key of ENV_KEYS) {
      original[key] = process.env[key];
      delete process.env[key];
    }
    process.env.SERAI_ACCESS_MODE = "open";
    resetDbClientForTesting();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    for (const key of ENV_KEYS) {
      if (original[key] === undefined) delete process.env[key];
      else process.env[key] = original[key];
    }
    resetDbClientForTesting();
  });

  it.each([
    ["claim", postClaim],
    ["preview", postPreview]
  ] as const)("%s answers a null JSON body with 400 instead of throwing", async (_name, handler) => {
    const response = await handler(rawRequest("null"));
    expect(response.status).toBe(400);
  });

  it.each([
    ["claim", postClaim],
    ["preview", postPreview]
  ] as const)("%s answers every non-object JSON body with the claim-code 400 and echoes nothing", async (_name, handler) => {
    for (const raw of ["null", "[]", "[\"SERAI-AB23-CD45-EF67\"]", "\"SERAI-ZZ99-ZZ99-ZZ99\"", "7", "true"]) {
      const response = await handler(rawRequest(raw));
      expect(response.status, raw).toBe(400);
      const payload = await response.json();
      expect(payload.error, raw).toBe("Enter a valid claim code (e.g. SERAI-AB23-CD45-EF67).");
      expect(JSON.stringify(payload), raw).not.toContain("ZZ99");
    }
  });

  it("fails closed in demo mode instead of fabricating a claim success", async () => {
    const response = await postClaim(request({ claimCode: "SERAI-AB23-CD45-EF67" }));
    expect(response.status).toBe(503);
    const body = await response.json();
    expect(body.error).toMatch(/backend is not configured/i);
    expect(JSON.stringify(body)).not.toContain("claimed");
  });

  it("rejects a non-string claim code with 400 instead of throwing", async () => {
    const response = await postClaim(request({ claimCode: 1234 }));
    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.error).toMatch(/valid claim code/i);
  });

  it("rejects an oversized unauthenticated body before buffering it", async () => {
    const response = await postClaim(rawRequest(JSON.stringify({ padding: "x".repeat(20_000) })));
    expect(response.status).toBe(413);
    await expect(response.json()).resolves.toEqual({ error: "payload_too_large", failure: expectedPublicFailure("INVALID_TOOL_INPUT", "The request body exceeds the allowed size.") });
  });

  it("does not disclose raw preview RPC errors to the client", async () => {
    const raw = 'permission denied for function preview_agent_enrollment on schema public';
    const rpc = vi.fn().mockResolvedValue({ data: null, error: { message: raw, code: "42501" } });
    vi.spyOn(dbModule, "getDbClient").mockResolvedValue({
      kind: "supabase",
      url: "https://example.supabase.co",
      client: {
        auth: {
          getUser: vi.fn().mockResolvedValue({ data: { user: { id: "user_test" } }, error: null })
        },
        rpc
      } as any
    });

    const response = await postPreview(request({ claimCode: "SERAI-AB23-CD45-EF67" }));

    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.error).toBe("Could not preview this agent right now.");
    expect(JSON.stringify(body)).not.toContain("preview_agent_enrollment");
    expect(JSON.stringify(body)).not.toContain("schema public");
  });

  it("denies a closed non-allowlisted preview before its enrollment RPC", async () => {
    process.env.SERAI_ACCESS_MODE = "closed";
    process.env.SERAI_ACCESS_ALLOWLIST = "operator@serai.run";
    const rpc = vi.fn();
    vi.spyOn(dbModule, "getDbClient").mockResolvedValue({
      kind: "supabase",
      url: "https://example.supabase.co",
      client: {
        auth: {
          getUser: vi.fn().mockResolvedValue({
            data: {
              user: {
                id: "user_existing",
                email: "stranger@example.com",
                user_metadata: {}
              }
            },
            error: null
          })
        },
        rpc
      } as any
    });

    const response = await postPreview(request({ claimCode: "SERAI-AB23-CD45-EF67" }));

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({
      error: expect.stringMatching(/private beta/i)
    });
    expect(rpc).not.toHaveBeenCalled();
  });

  it("does not disclose raw workspace candidate errors when explicit scope is missing", async () => {
    const raw = 'column workspaces.owner_id does not exist';
    class WorkspaceLookup {
      select() {
        return this;
      }
      order() {
        return this;
      }
      async limit() {
        return { data: null, error: { message: raw, code: "42703" } };
      }
    }
    vi.spyOn(dbModule, "getDbClient").mockResolvedValue({
      kind: "supabase",
      url: "https://example.supabase.co",
      client: {
        auth: {
          getUser: vi.fn().mockResolvedValue({ data: { user: { id: "user_test" } }, error: null })
        },
        from: vi.fn(() => new WorkspaceLookup()),
        rpc: vi.fn()
      } as any
    });

    const response = await postClaim(request({ claimCode: "SERAI-AB23-CD45-EF67" }));

    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.error).toBe("Could not list candidate workspaces for this claim.");
    expect(JSON.stringify(body)).not.toContain("workspaces.owner_id");
    expect(JSON.stringify(body)).not.toContain("42703");
  });

  it("denies a closed non-allowlisted browser claim before the mutation RPC", async () => {
    process.env.SERAI_ACCESS_MODE = "closed";
    process.env.SERAI_ACCESS_ALLOWLIST = "operator@serai.run";
    const rpc = vi.fn();
    vi.spyOn(dbModule, "getDbClient").mockResolvedValue({
      kind: "supabase",
      url: "https://example.supabase.co",
      client: {
        auth: {
          getUser: vi.fn().mockResolvedValue({
            data: {
              user: {
                id: "user_existing",
                email: "stranger@example.com",
                user_metadata: {}
              }
            },
            error: null
          })
        },
        rpc
      } as any
    });

    const response = await postClaim(request({
      claimCode: "SERAI-AB23-CD45-EF67",
      workspaceId: "ws_existing"
    }));

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({ code: "access_closed" });
    expect(rpc).not.toHaveBeenCalled();
  });
});
