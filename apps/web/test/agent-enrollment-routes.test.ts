import { expectedPublicFailure } from "./helpers/public-failure";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { NextRequest } from "next/server";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { AGENT_SURFACES } from "@serai/core";
import { POST as postEnroll } from "../app/api/agents/enroll/route";

// Source-shape contracts for the agent-first enrollment surface that cannot be exercised without
// a real Supabase backend / browser. They pin the security- and behavior-critical edges so a
// refactor that drops one fails loudly. (Same approach as auth-wiring.test.ts.)

const appRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = resolve(appRoot, "../..");

async function readApp(relative: string): Promise<string> {
  return readFile(resolve(appRoot, relative), "utf8");
}

function enrollRequest(body: unknown, key = "test-enroll-key"): NextRequest {
  return new Request("http://localhost/api/agents/enroll", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-serai-enroll-key": key
    },
    body: JSON.stringify(body)
  }) as NextRequest;
}

function rawEnrollRequest(body: string, key = "test-enroll-key"): NextRequest {
  return new Request("http://localhost/api/agents/enroll", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-serai-enroll-key": key
    },
    body
  }) as NextRequest;
}

describe("agent_first_enrollment migration", () => {
  let src = "";
  let rehomeRegistrySrc = "";
  beforeAll(async () => {
    src = await readFile(
      resolve(repoRoot, "supabase/migrations/20260525000100_agent_first_enrollment.sql"),
      "utf8"
    );
    rehomeRegistrySrc = await readFile(
      resolve(repoRoot, "supabase/migrations/20260528000700_agent_enrollment_rehome_registry.sql"),
      "utf8"
    );
  });

  it("creates the agent_enrollments table and status enum", () => {
    expect(src).toContain("create table agent_enrollments");
    expect(src).toMatch(/create type agent_enrollment_status as enum \('pending', 'claimed', 'revoked', 'expired'\)/);
  });

  it("keeps the holding-pen FK as ON DELETE SET NULL so the claim does not delete the enrollment", () => {
    expect(src).toMatch(/provisional_workspace_id uuid references workspaces\(id\) on delete set null/);
  });

  it("structurally forbids storing raw secrets (hashes must be sha256 hex)", () => {
    expect(src).toContain("token_hash ~ '^[0-9a-f]{64}$'");
    expect(src).toContain("claim_code_hash is null or claim_code_hash ~ '^[0-9a-f]{64}$'");
  });

  it("defines the enroll / resolve / claim / revoke functions as SECURITY DEFINER", () => {
    for (const fn of [
      "function public.enroll_agent",
      "function public.resolve_agent_enrollment",
      "function public.claim_agent",
      "function public.revoke_agent_enrollment"
    ]) {
      expect(src).toContain(fn);
    }
    expect(src).toContain("security definer");
    expect(src).toContain("set search_path = public");
  });

  it("parks provisional workspaces under the seeded system innkeeper", () => {
    expect(src).toContain("'00000000-0000-4000-8000-000000000001'");
  });

  it("derives the claim caller from auth.uid() and cannot be impersonated by a client", () => {
    expect(src).toContain("coalesce(auth.uid(), p_caller_id)");
  });

  it("re-homes durable work then retires the holding pen", () => {
    expect(rehomeRegistrySrc).toContain("foreach v_table in array v_tables");
    expect(rehomeRegistrySrc).toMatch(/delete from workspaces where id = v_provisional/);
    expect(rehomeRegistrySrc).toContain("public.agent_enrollment_rehome_tables()");
    // The re-home set covers the high-value durable collections.
    for (const table of [
      "memories",
      "tool_call_receipts",
      "approval_requests",
      "sessions",
      "skill_candidates",
      "runs",
      "run_events",
      "policy_decision_events",
      "war_room_events",
      "workflow_live_items"
    ]) {
      expect(rehomeRegistrySrc).toContain(`'${table}'`);
    }
  });

  it("enrollment is NEVER granted to anon (no public workspace creation)", () => {
    // Check the actual SQL, not the explanatory comments (which mention anon by name).
    const sqlNoComments = src.replace(/--[^\n]*/g, "");
    expect(sqlNoComments).not.toMatch(/\banon\b/);
    expect(sqlNoComments).toMatch(/grant execute on function public\.enroll_agent[\s\S]*?to service_role;/);
    expect(`${sqlNoComments}\n${rehomeRegistrySrc.replace(/--[^\n]*/g, "")}`).toMatch(
      /grant execute on function public\.claim_agent\(text, uuid, uuid\) to authenticated, service_role;/
    );
  });
});

describe("agent_claim_code_reissue migration", () => {
  let src = "";
  beforeAll(async () => {
    src = await readFile(
      resolve(repoRoot, "supabase/migrations/20260525000200_agent_claim_code_reissue.sql"),
      "utf8"
    );
  });

  it("defines reissue_claim_code as a SECURITY DEFINER function keyed on the durable token", () => {
    expect(src).toContain("function public.reissue_claim_code");
    expect(src).toContain("security definer");
    expect(src).toContain("set search_path = public");
    expect(src).toContain("where token_hash = p_token_hash");
  });

  it("treats claimed/revoked enrollments as terminal (cannot re-issue)", () => {
    expect(src).toMatch(/status = 'claimed'[\s\S]*?raise exception/);
    expect(src).toMatch(/status = 'revoked'[\s\S]*?raise exception/);
  });

  it("is granted to service_role ONLY — never anon or authenticated", () => {
    const sqlNoComments = src.replace(/--[^\n]*/g, "");
    expect(sqlNoComments).toMatch(/grant execute on function public\.reissue_claim_code\(text, text, text, integer\) to service_role;/);
    expect(sqlNoComments).not.toMatch(/\banon\b/);
    expect(sqlNoComments).not.toMatch(/\bauthenticated\b/);
  });
});

describe("agent_revoke_and_workspace_create migration", () => {
  let src = "";
  let latestRevokeDefinitionSrc = "";
  let latestRevokeGrantSrc = "";
  beforeAll(async () => {
    src = await readFile(
      resolve(repoRoot, "supabase/migrations/20260527000200_agent_revoke_and_workspace_create.sql"),
      "utf8"
    );
    // The revoke RPC has forward-only successors; the invariant lives in the LATEST migration that
    // defines (or re-grants) it, not in the restored as-applied base file. Derive the carriers from
    // the corpus so the pin survives future successors.
    const { readdir } = await import("node:fs/promises");
    const migrationsDir = resolve(repoRoot, "supabase/migrations");
    const files = (await readdir(migrationsDir)).filter((name) => name.endsWith(".sql")).sort();
    for (const name of files) {
      const sql = await readFile(resolve(migrationsDir, name), "utf8");
      if (/function public\.revoke_agent_enrollment_by_token/.test(sql)) {
        if (/create or replace function public\.revoke_agent_enrollment_by_token/.test(sql)) {
          latestRevokeDefinitionSrc = sql;
        }
        if (/grant execute on function public\.revoke_agent_enrollment_by_token\(text\) to service_role;/.test(sql)) {
          latestRevokeGrantSrc = sql;
        }
      }
    }
  });

  it("requires the durable plaintext token for service-role revoke and retires the holding pen", () => {
    expect(latestRevokeDefinitionSrc).toContain("function public.revoke_agent_enrollment_by_token");
    expect(latestRevokeDefinitionSrc).toContain("v_token_hash := encode(digest(btrim(p_token), 'sha256'), 'hex');");
    expect(latestRevokeDefinitionSrc).toContain("where token_hash = v_token_hash");
    expect(latestRevokeDefinitionSrc).not.toContain("where token_hash = p_token_hash");
    expect(latestRevokeDefinitionSrc).toContain("status = 'revoked'");
    expect(latestRevokeDefinitionSrc).toContain("claim_code_hash = null");
    expect(latestRevokeDefinitionSrc).toMatch(/delete from workspaces where id = v_provisional/);
    expect(latestRevokeGrantSrc).toMatch(/grant execute on function public\.revoke_agent_enrollment_by_token\(text\) to service_role;/);
  });

  it("creates workspace, owner seat, and default project inside one SECURITY DEFINER function", () => {
    expect(src).toContain("function public.create_workspace_with_default_project");
    expect(src).toContain("security definer");
    expect(src).toContain("insert into workspaces");
    expect(src).toContain("insert into workspace_members");
    expect(src).toContain("insert into projects");
    expect(src).toContain("auth.uid()");
  });
});

describe("enroll route", () => {
  let src = "";
  beforeAll(async () => {
    src = await readApp("app/api/agents/enroll/route.ts");
  });

  it("is gated by a bootstrap key with a constant-time comparison", () => {
    expect(src).toContain("SERAI_ENROLL_BOOTSTRAP_KEY");
    expect(src).toContain("timingSafeEqual");
    expect(src).toContain("x-serai-enroll-key");
  });

  it("fails closed (503) when enrollment is not configured", () => {
    expect(src).toContain("status: 503");
    expect(src).toContain("hasSupabaseRuntimeEnv");
  });

  it("generates the secrets server-side and returns them exactly once", () => {
    expect(src).toContain("generateAgentToken");
    expect(src).toContain("generateClaimCode");
    expect(src).toContain("hashSecret");
    expect(src).toContain("hashClaimCode");
    expect(src).toContain("agentToken: token");
    expect(src).toContain("claimCode: code");
  });

  it("returns a fragment claim URL so the plaintext code avoids request logs", () => {
    expect(src).toContain("buildAgentClaimUrl");
    expect(src).not.toContain("/agents?code=");
  });
});

// The public and owner enroll routes carry byte-identical ALLOWED_SURFACES copies.
// Adding the flowly surface updated only the owner route, so the public path rejected
// a surface the owner path accepted. Pin both against the canonical core list rather
// than against each other — matching each other is not enough if both go stale.
describe("enroll route surface allow-lists", () => {
  function parseAllowedSurfaces(source: string): string[] {
    const body = /const ALLOWED_SURFACES = new Set<AgentSurface>\(\[([\s\S]*?)\]\)/.exec(source)?.[1];
    if (!body) throw new Error("ALLOWED_SURFACES literal not found");
    return [...body.matchAll(/"([^"]+)"/g)].flatMap((match) => (match[1] ? [match[1]] : []));
  }

  it.each([
    ["public", "app/api/agents/enroll/route.ts"],
    ["owner", "app/api/owner/v1/agents/enroll/route.ts"]
  ])("the %s enroll route accepts every canonical agent surface", async (_label, relative) => {
    const allowed = parseAllowedSurfaces(await readApp(relative));
    expect([...allowed].sort()).toEqual([...AGENT_SURFACES].sort());
    expect(allowed).toContain("flowly");
  });
});

describe("/api/agents/enroll route behavior", () => {
  const envKeys = [
    "SERAI_ENROLL_BOOTSTRAP_KEY",
    "NEXT_PUBLIC_SUPABASE_URL",
    "SUPABASE_SERVICE_ROLE_KEY",
    "NEXT_PUBLIC_SUPABASE_ANON_KEY",
    "SERAI_FORCE_DEMO"
  ];
  const original: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const key of envKeys) {
      original[key] = process.env[key];
      delete process.env[key];
    }
    process.env.SERAI_ENROLL_BOOTSTRAP_KEY = "test-enroll-key";
  });

  afterEach(() => {
    for (const key of envKeys) {
      if (original[key] === undefined) delete process.env[key];
      else process.env[key] = original[key];
    }
  });

  it("rejects unsupported enum values instead of silently enrolling as cli", async () => {
    const response = await postEnroll(enrollRequest({
      surface: "browser-extension",
      runtimeFamily: "coding-agent",
      connectionMode: "cli"
    }));

    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.error).toMatch(/unsupported surface/i);
  });

  it("rejects an oversized authenticated enrollment body before buffering it", async () => {
    const response = await postEnroll(rawEnrollRequest(JSON.stringify({ padding: "x".repeat(20_000) })));
    expect(response.status).toBe(413);
    await expect(response.json()).resolves.toEqual({ error: "payload_too_large", failure: expectedPublicFailure("INVALID_TOOL_INPUT", "The request body exceeds the allowed size.") });
  });

  // JSON null is valid JSON, so it passes the bounded reader. A body that is not an object (null, an
  // array, a string, a number, a boolean) names no field, so it is refused with the same fixed
  // invalid_payload the owner enroll API answers instead of being read as the empty body and reaching
  // the default cli enrollment. The refusal carries no parser or TypeError text.
  it.each([
    ["a null", null],
    ["an array", ["codex"]],
    ["an array of objects", [{ surface: "codex" }]],
    ["a string", "codex"],
    ["a number", 7],
    ["a zero", 0],
    ["a boolean", true],
    ["a false", false]
  ])("refuses %s body with a fixed invalid_payload", async (_label, value) => {
    const response = await postEnroll(enrollRequest(value));
    const body = await response.json();

    expect(JSON.stringify(body)).not.toContain("Cannot read properties");
    expect({ status: response.status, body }).toEqual({ status: 400, body: { error: "invalid_payload", failure: expectedPublicFailure("INVALID_TOOL_INPUT", "The request body must be a JSON object.") } });
  });

  // The empty-body default survives: an absent body and an empty object both pass the shape check and
  // reach the enrollment itself (here the unconfigured-backend 503; with a backend, a default cli
  // enrollment).
  it.each([
    ["an absent body", ""],
    ["an empty object", "{}"]
  ])("still reads %s as the default enrollment", async (_label, raw) => {
    const response = await postEnroll(rawEnrollRequest(raw));

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({
      error: "Enrollment backend is not configured (service-role key missing)."
    });
  });

  it("answers malformed JSON with invalid_json, distinct from the non-object refusal", async () => {
    const response = await postEnroll(rawEnrollRequest("{not json"));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: "invalid_json", failure: expectedPublicFailure("MALFORMED_REQUEST_BODY", "The request body is not valid JSON.") });
  });

  // A non-object body is refused only after the bootstrap key check: without the key the answer is
  // the key refusal, never the body-shape one.
  it.each([
    ["a null", null],
    ["an array", [{ surface: "not-a-surface" }]]
  ])("still requires the enrollment key when %s body is sent", async (_label, value) => {
    const response = await postEnroll(enrollRequest(value, "wrong-enroll-key"));

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({ error: "Invalid enrollment key." });
  });
});

describe("claim route", () => {
  let src = "";
  beforeAll(async () => {
    src = await readApp("app/api/agents/claim/route.ts");
  });

  it("validates the code shape and hashes it before the RPC", () => {
    expect(src).toContain("isValidClaimCodeShape");
    expect(src).toContain("hashClaimCode");
  });

  it("requires an authenticated user and calls claim_agent", () => {
    expect(src).toContain("getVerifiedUser(db.client)");
    expect(src).toContain("authorizeWebSession(db)");
    expect(src).toContain('rpc("claim_agent"');
  });

  it("never forwards a client-supplied caller id (auth.uid() is the authority)", () => {
    expect(src).not.toContain("p_caller_id");
  });

  it("rate-limits claim attempts per authenticated account, not a spoofable client IP", () => {
    // Security invariant (finding M9): the rate-limit bucket must key on the
    // server-verified auth.uid() alone — never on a client-supplied, spoofable
    // X-Forwarded-For — so rotating the header cannot mint fresh buckets and
    // bypass the per-account brute-force gate on the claim code. The limiter now
    // lives in lib/claim-rate-limiter.ts (a route file may only export handlers);
    // the behavioral proof lives in test/agent-claim-rate-limit.test.ts.
    // Match the import across line wraps: the route imports several limiter entry points.
    expect(src).toMatch(/import \{[^}]*\bclaimAttemptAllowed\b[^}]*\} from "\.\.\/\.\.\/\.\.\/\.\.\/lib\/claim-rate-limiter"/);
    expect(src).not.toContain('request.headers.get("x-forwarded-for")');
    expect(src).toContain("claimAttemptAllowed(verifiedUser.id)");
    expect(src).toContain("status: 429");
  });

  it("delegates claim_agent RPC errors to the leak-free claim-error mapper", () => {
    // RPC failures are mapped to distinct, cause-specific copy via claimRpcErrorMessage
    // (see lib/agent-claim-error.ts + test/agent-claim-route-errors.test.ts); the route
    // never echoes the raw Postgres/PostgREST error string back to the client.
    expect(src).toContain("claimRpcErrorMessage(mutation.error)");
    expect(src).not.toContain("mutation.error.message");
    expect(src).not.toContain("mutation.error.details");
  });
});

describe("agents list DAO + route", () => {
  it("never selects or returns secret hashes, and scopes to the caller's own workspace", async () => {
    const dao = await readApp("lib/dao/agents.ts");
    expect(dao).not.toContain("token_hash");
    expect(dao).not.toContain("claim_code_hash");
    expect(dao).toContain("token_preview");
    expect(dao).toContain("authorizeWebSession(db)");
    expect(dao).toContain('eq("owner_id"');
  });
});

describe("connect-agent panel", () => {
  let src = "";
  beforeAll(async () => {
    src = await readApp("components/panels/panel-connect-agent.tsx");
  });

  it("claims via the API and lists connected agents", () => {
    expect(src).toContain('"/api/agents/claim"');
    expect(src).toContain('"/api/agents"');
    expect(src).toContain("Connected agents");
  });
});
