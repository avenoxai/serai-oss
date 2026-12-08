import { expectedPublicFailure } from "./helpers/public-failure";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { NextRequest } from "next/server";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { resetDbClientForTesting, type DbClient } from "../lib/db";
import { POST as postPreview } from "../app/api/agents/preview/route";

const mocks = vi.hoisted(() => ({ getDbClient: vi.fn() }));

vi.mock("../lib/db", async () => {
  const actual = await vi.importActual<typeof import("../lib/db")>("../lib/db");
  mocks.getDbClient.mockImplementation(actual.getDbClient);
  return { ...actual, getDbClient: mocks.getDbClient };
});

const appRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = resolve(appRoot, "../..");

async function readApp(relative: string): Promise<string> {
  return readFile(resolve(appRoot, relative), "utf8");
}

function request(body?: unknown): NextRequest {
  return new Request("http://localhost/api/agents/preview", {
    method: "POST",
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined
  }) as NextRequest;
}

function rawRequest(body: string): NextRequest {
  return new Request("http://localhost/api/agents/preview", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body
  }) as NextRequest;
}

describe("agent_holding_pen_preview migration", () => {
  let src = "";
  let uuidCastFixSrc = "";
  let rehomeRegistrySrc = "";
  beforeAll(async () => {
    src = await readFile(
      resolve(repoRoot, "supabase/migrations/20260527000100_agent_holding_pen_preview.sql"),
      "utf8"
    );
    uuidCastFixSrc = await readFile(
      resolve(repoRoot, "supabase/migrations/20260528000600_preview_agent_uuid_cast_fix.sql"),
      "utf8"
    );
    rehomeRegistrySrc = await readFile(
      resolve(repoRoot, "supabase/migrations/20260528000700_agent_enrollment_rehome_registry.sql"),
      "utf8"
    );
  });

  it("defines preview_agent_enrollment as SECURITY DEFINER with public search_path", () => {
    expect(src).toContain("create or replace function public.preview_agent_enrollment");
    expect(src).toContain("security definer");
    expect(src).toContain("set search_path = public");
  });

  it("structurally rejects malformed claim-code hashes before any lookup runs", () => {
    expect(src).toMatch(/p_claim_code_hash is null or p_claim_code_hash !~ '\^\[0-9a-f]\{64}\$'/);
  });

  it("only returns rows for pending enrollments and refuses expired ones", () => {
    expect(src).toMatch(/where claim_code_hash = p_claim_code_hash and status = 'pending'/);
    expect(src).toContain("claim_expires_at < now()");
  });

  it("aggregates counts across the exact same v_tables set claim_agent re-homes", () => {
    for (const table of [
      "sessions",
      "memories",
      "runs",
      "run_events",
      "tool_call_receipts",
      "approval_requests",
      "policy_decision_events",
      "war_room_events",
      "workflow_live_items",
      "trigger_registrations",
      "resource_share_grants",
      "skill_candidates",
      "soul_events",
      "documents",
      "document_index_jobs",
      "context_sources",
      "goal_profiles",
      "mcp_connections",
      "hook_events",
      "agent_heartbeats"
    ]) {
      expect(rehomeRegistrySrc).toContain(`'${table}'`);
    }
    expect(rehomeRegistrySrc).toContain("public.agent_enrollment_rehome_tables()");
  });

  it("skips tables that do not have a workspace_id column (defensive against schema drift)", () => {
    expect(src).toContain("information_schema.columns");
    expect(src).toMatch(/column_name = 'workspace_id'/);
  });

  it("casts dynamic workspace_id literals to uuid when counting holding-pen rows", () => {
    expect(uuidCastFixSrc).toContain("create or replace function public.preview_agent_enrollment");
    expect(rehomeRegistrySrc).toContain("create or replace function public.preview_agent_enrollment");
    expect(rehomeRegistrySrc).toContain("where workspace_id = %L::uuid");
  });

  it("is granted to authenticated + service_role, never to anon", () => {
    const sqlNoComments = rehomeRegistrySrc.replace(/--[^\n]*/g, "");
    expect(sqlNoComments).toMatch(
      /grant execute on function public\.preview_agent_enrollment\(text\) to authenticated, service_role;/
    );
    expect(sqlNoComments).toMatch(
      /revoke execute on function public\.preview_agent_enrollment\(text\) from public, anon;/
    );
  });
});

describe("/api/agents/preview route source contract", () => {
  let src = "";
  beforeAll(async () => {
    src = await readApp("app/api/agents/preview/route.ts");
  });

  it("validates the code shape and hashes it before the RPC", () => {
    expect(src).toContain("isValidClaimCodeShape");
    expect(src).toContain("hashClaimCode");
  });

  it("requires the shared private-beta session wall before preview_agent_enrollment", () => {
    expect(src).toContain("authorizeWebSession(db)");
    expect(src).toContain('rpc("preview_agent_enrollment"');
    expect(src.indexOf("authorizeWebSession(db)")).toBeLessThan(
      src.indexOf('rpc("preview_agent_enrollment"')
    );
  });

  it("runs the session wall before the body is read or its shape judged", () => {
    const wall = src.indexOf("authorizeWebSession(db)");
    expect(wall).toBeGreaterThan(-1);
    expect(wall).toBeLessThan(src.indexOf("readBoundedJsonBody(request"));
    expect(wall).toBeLessThan(src.indexOf("isValidClaimCodeShape(claimCode)"));
  });

  it("returns 404 — not partial data — when no pending enrollment matches", () => {
    expect(src).toContain("status: 404");
    expect(src).toMatch(/Code unknown or expired/);
  });

  it("never reads or returns secret hashes — only the user-supplied code is hashed in transit", () => {
    expect(src).not.toContain("token_hash");
    expect(src).not.toContain("agentToken");
    expect(src).not.toContain("claimCode:");
    // The only acceptable use of `claim_code_hash` in this route is the RPC parameter name; the
    // response shape is constructed from the row fields below, none of which carry a hash.
    expect(src).not.toMatch(/claimCodeHash:\s*row\./);
  });
});

const ENV_KEYS = [
  "NEXT_PUBLIC_SUPABASE_URL",
  "SUPABASE_SERVICE_ROLE_KEY",
  "NEXT_PUBLIC_SUPABASE_ANON_KEY",
  "SERAI_FORCE_DEMO"
];

describe("/api/agents/preview route behavior", () => {
  const original: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const key of ENV_KEYS) {
      original[key] = process.env[key];
      delete process.env[key];
    }
    resetDbClientForTesting();
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (original[key] === undefined) delete process.env[key];
      else process.env[key] = original[key];
    }
    resetDbClientForTesting();
  });

  it("rejects a malformed claim code with 400", async () => {
    const response = await postPreview(request({ claimCode: "NOT-A-CODE" }));
    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.error).toMatch(/valid claim code/i);
    expect(body.code).toBe("agent_claim_invalid");
  });

  it("rejects a non-string claim code with 400 instead of throwing", async () => {
    const response = await postPreview(request({ claimCode: 1234 }));
    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.error).toMatch(/valid claim code/i);
    expect(body.code).toBe("agent_claim_invalid");
  });

  it("rejects an empty body with 400", async () => {
    const response = await postPreview(request({}));
    expect(response.status).toBe(400);
    expect((await response.json()).code).toBe("agent_claim_invalid");
  });

  it("rejects an oversized unauthenticated body before buffering it", async () => {
    const response = await postPreview(rawRequest(JSON.stringify({ padding: "x".repeat(20_000) })));
    expect(response.status).toBe(413);
    await expect(response.json()).resolves.toEqual({ error: "payload_too_large", failure: expectedPublicFailure("INVALID_TOOL_INPUT", "The request body exceeds the allowed size.") });
  });

  it("fails closed in demo mode for a well-shaped code", async () => {
    const response = await postPreview(request({ claimCode: "SERAI-AB23-CD45-EF67" }));
    expect(response.status).toBe(503);
    const body = await response.json();
    expect(body.error).toMatch(/backend is not configured/i);
  });

  // Authorization comes before body-shape validation: a caller the session wall refuses learns
  // nothing about which bodies the preview accepts, and the body is not read for them at all.
  function liveSession(user: { id: string; email: string } | null) {
    const rpc = vi.fn(async () => ({ data: null, error: null }));
    mocks.getDbClient.mockResolvedValueOnce({
      kind: "supabase",
      url: "https://example.supabase.co",
      client: {
        auth: { getUser: async () => ({ data: { user: user ? { ...user, user_metadata: {} } : null }, error: null }) },
        rpc
      }
    } as unknown as DbClient);
    return rpc;
  }

  const malformedPreviewBodies: Array<[string, string]> = [
    ["an empty object", "{}"],
    ["a malformed claim code", JSON.stringify({ claimCode: "NOT-A-CODE" })],
    ["a non-string claim code", JSON.stringify({ claimCode: 1234 })],
    ["a null body", "null"],
    ["an array body", "[]"],
    ["invalid JSON", "{"],
    ["an oversized body", JSON.stringify({ padding: "x".repeat(20_000) })]
  ];

  it.each(malformedPreviewBodies)("answers an anonymous request carrying %s with 401, not a body-shape error", async (_label, raw) => {
    const rpc = liveSession(null);

    const response = await postPreview(rawRequest(raw));

    expect({ status: response.status, body: await response.json() }).toEqual({
      status: 401,
      body: { error: "Authentication required." }
    });
    expect(rpc).not.toHaveBeenCalled();
  });

  it.each(malformedPreviewBodies)("answers a signed-in caller outside the private beta carrying %s with 403", async (_label, raw) => {
    vi.stubEnv("SERAI_ACCESS_MODE", "closed");
    vi.stubEnv("SERAI_ACCESS_ALLOWLIST", "operator@serai.run");
    const rpc = liveSession({ id: "user_stranger", email: "stranger@example.invalid" });

    try {
      const response = await postPreview(rawRequest(raw));

      expect(response.status).toBe(403);
      const body = (await response.json()) as { error: string; code?: string };
      expect(body.error).toMatch(/private beta/i);
      expect(body.code).toBeUndefined();
      expect(rpc).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each([
    ["an empty object", "{}", 400, { error: "Enter a valid claim code (e.g. SERAI-AB23-CD45-EF67).", code: "agent_claim_invalid" }],
    ["invalid JSON", "{", 400, { error: "invalid_json", failure: expectedPublicFailure("MALFORMED_REQUEST_BODY", "The request body is not valid JSON.") }],
    ["an oversized body", JSON.stringify({ padding: "x".repeat(20_000) }), 413, { error: "payload_too_large", failure: expectedPublicFailure("INVALID_TOOL_INPUT", "The request body exceeds the allowed size.") }]
  ] as const)("still answers an admitted session carrying %s with its body-shape error", async (_label, raw, status, expected) => {
    vi.stubEnv("SERAI_ACCESS_MODE", "open");
    const rpc = liveSession({ id: "user_avenox", email: "operator@serai.run" });

    try {
      const response = await postPreview(rawRequest(raw));

      expect({ status: response.status, body: await response.json() }).toEqual({ status, body: expected });
      expect(rpc).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("answers a failed preview lookup with 400 and a code", async () => {
    vi.stubEnv("SERAI_ACCESS_MODE", "open");
    mocks.getDbClient.mockResolvedValueOnce({
      kind: "supabase",
      url: "https://example.supabase.co",
      client: {
        auth: { getUser: async () => ({ data: { user: { id: "user_avenox" } }, error: null }) },
        rpc: async () => ({ data: null, error: { message: "boom", code: "XX000" } })
      }
    } as unknown as DbClient);
    const response = await postPreview(request({ claimCode: "SERAI-AB23-CD45-EF67" }));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: "Could not preview this agent right now.",
      code: "agent_preview_failed"
    });
    vi.unstubAllEnvs();
  });
});
