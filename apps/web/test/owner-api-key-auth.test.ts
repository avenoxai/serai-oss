import { expectedPublicFailure } from "./helpers/public-failure";
import { inspect } from "node:util";
import { AgentEnrollmentError } from "@serai/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const createClientMock = vi.hoisted(() => vi.fn());

vi.mock("@supabase/supabase-js", () => ({
  createClient: createClientMock
}));

import type { SupabaseClient } from "@supabase/supabase-js";
import { assertOwnerKeyIssuanceOpen, OwnerApiKeyAuthError, ownerApiErrorResponse, requireOwnerApiKey } from "../lib/owner-api-key-auth";

const ENV_KEYS = [
  "NEXT_PUBLIC_SUPABASE_URL",
  "SUPABASE_SERVICE_ROLE_KEY",
  "NEXT_PUBLIC_SUPABASE_ANON_KEY",
  "SUPABASE_URL",
  "SUPABASE_JWT_SECRET",
  "SERAI_HUB_TOKEN_SECRET",
  "SERAI_FORCE_DEMO",
  "VEGRUN_FORCE_DEMO",
  "SERAI_ACCESS_MODE",
  "SERAI_ACCESS_ALLOWLIST"
];

const OPERATOR_EMAIL = "operator@serai.run";

// Assembled at runtime: a credential-shaped literal must not sit in a tracked file.
const LOG_FAKE_SECRET = ["sk", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("-");
const LOG_FAKE_PASSWORD = ["FAKE", "TEST", "PASSWORD", "xxxxxxxxxxxx"].join("_");
const LOG_FAKE_DB_URL = ["postgres://serai_app", `${LOG_FAKE_PASSWORD}@db.internal:5432/serai`].join(":");
const LOG_HOSTILE = `connect to ${LOG_FAKE_DB_URL} refused for relation "public.owner_api_keys"; upstream echoed ${LOG_FAKE_SECRET}`;

/** Everything a console spy received, Error objects (message, stack, own fields) included. */
function loggedText(spy: { mock: { calls: unknown[][] } }): string {
  return inspect(spy.mock.calls, { depth: 10, breakLength: Infinity, maxStringLength: Infinity });
}

function request(rawKey = "serai_pat_FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"): Request {
  return new Request("https://app.localhost/api/owner/v1/workspaces", {
    headers: { authorization: `Bearer ${rawKey}` }
  });
}

function failingQuery(error: unknown) {
  return {
    select() {
      return this;
    },
    eq() {
      return this;
    },
    maybeSingle() {
      return Promise.resolve({ data: null, error });
    }
  };
}

const OWNER_KEY_ROW = {
  id: "key_1",
  owner_id: "user_avenox",
  label: "CI owner key",
  key_hash: "hash",
  key_preview: "serai_pat_…xxxx",
  created_at: "2026-07-01T00:00:00.000Z",
  last_used_at: null,
  expires_at: null,
  revoked_at: null
};

// A live-Supabase stub for the whole requireOwnerApiKey path: the key lookup, the usage stamp,
// and the auth.admin identity lookup the pre-launch gate reads the owning human's email from.
function supabaseStub(
  identity: { email?: string | null } | { error: true } | { throws: true },
  faults: { workspaceError?: unknown; stampError?: unknown; noWorkspaceRows?: boolean } = {}
) {
  const updateEq = vi.fn(async (_column: string, _value: unknown) => ({ error: faults.stampError ?? null }));
  const update = vi.fn((_patch: Record<string, unknown>) => ({ eq: updateEq }));
  // Table-aware so the key lookup and the token's workspace resolution both resolve; the chain
  // methods are the ones requireOwnerApiKey actually calls.
  const rowsFor: Record<string, unknown> = {
    owner_api_keys: OWNER_KEY_ROW,
    ...(faults.noWorkspaceRows ? {} : { workspace_members: { workspace_id: "ws_demo", created_at: OWNER_KEY_ROW.created_at } })
  };
  const queryFor = (table: string) => ({
    select() {
      return this;
    },
    eq() {
      return this;
    },
    order() {
      return this;
    },
    limit() {
      return this;
    },
    maybeSingle: async () =>
      table === "workspace_members" && faults.workspaceError
        ? { data: null, error: faults.workspaceError }
        : { data: rowsFor[table] ?? null, error: null },
    update
  });
  const getUserById = vi.fn(async () => {
    if ("throws" in identity) throw new Error("admin API unavailable");
    if ("error" in identity) return { data: { user: null }, error: { message: "user not found" } };
    return { data: { user: { id: OWNER_KEY_ROW.owner_id, email: identity.email ?? undefined } }, error: null };
  });
  return {
    stub: { from: vi.fn((table: string) => queryFor(table)), auth: { admin: { getUserById } } },
    getUserById,
    updateEq,
    update
  };
}

describe("owner API key auth helper", () => {
  const original: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const key of ENV_KEYS) {
      original[key] = process.env[key];
      delete process.env[key];
    }
    process.env.NEXT_PUBLIC_SUPABASE_URL = "https://supabase.test";
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "anon-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx";
    process.env.SUPABASE_SERVICE_ROLE_KEY = "service-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx";
    createClientMock.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    for (const key of ENV_KEYS) {
      if (original[key] === undefined) delete process.env[key];
      else process.env[key] = original[key];
    }
  });

  it("does not disclose raw Supabase owner-key lookup errors to clients", async () => {
    const raw = 'relation "public.owner_api_keys" does not exist';
    const backendError = { message: raw, code: "42P01" };
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    createClientMock.mockReturnValue({ from: vi.fn(() => failingQuery(backendError)) });

    let response: Response | undefined;
    try {
      await requireOwnerApiKey(request());
    } catch (error) {
      response = ownerApiErrorResponse(error);
    }

    expect(response?.status).toBe(503);
    const payload = (await response?.json()) as { error?: string } | undefined;
    expect(payload?.error).toBe("Owner API key backend request failed.");
    expect(JSON.stringify(payload)).not.toContain("owner_api_keys");
    expect(JSON.stringify(payload)).not.toContain("42P01");
    expect(consoleError).toHaveBeenCalledWith("[owner-api-key-auth] owner key lookup failed", { name: "object", message: raw, code: "42P01" });
  });

  it("keeps a secret-bearing owner-key lookup error out of the process log (w9-web-log-redaction)", async () => {
    const backendError = { message: LOG_HOSTILE, details: `row (${LOG_FAKE_SECRET})`, hint: LOG_FAKE_DB_URL, code: "42P01" };
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    createClientMock.mockReturnValue({ from: vi.fn(() => failingQuery(backendError)) });

    let response: Response | undefined;
    try {
      await requireOwnerApiKey(request());
    } catch (error) {
      response = ownerApiErrorResponse(error);
    }

    expect(response?.status).toBe(503);
    expect(await response?.text()).toBe(JSON.stringify({ error: "Owner API key backend request failed.", failure: {
      ok: false, code: "STORE_TEMPORARILY_UNAVAILABLE", category: "availability", message: "Owner API key backend request failed.",
      retryable: true, restartRequired: false, recovery: "Retry after a short pause.", doNotRetrySameRoute: false
    } }));
    expect(consoleError).toHaveBeenCalledTimes(1);
    expect(consoleError.mock.calls[0]![0]).toBe("[owner-api-key-auth] owner key lookup failed");
    expect(consoleError.mock.calls[0]![1]).toMatchObject({ name: "object", code: "42P01" });
    const text = loggedText(consoleError);
    expect(text).toContain("public.owner_api_keys");
    expect(text).not.toContain("FAKE_TEST_TOKEN");
    expect(text).not.toContain(LOG_FAKE_PASSWORD);
  });

  // R04: the split-brain guard now routes through assertCoherentDataSource. When the web auth wall
  // resolves demo (no anon key) but a live service-role runtime is configured, owner-key auth must
  // fail closed with the same 503 the route layer already maps.
  it("fails closed with 503 when web auth is demo but a live service-role runtime is present", async () => {
    delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY; // web wall -> demo
    process.env.SUPABASE_URL = "https://runtime.supabase.test"; // runtime -> service-role
    // SUPABASE_SERVICE_ROLE_KEY is still set from beforeEach.

    let response: Response | undefined;
    let status: number | undefined;
    try {
      await requireOwnerApiKey(request());
    } catch (error) {
      status = (error as { status?: number }).status;
      response = ownerApiErrorResponse(error);
    }

    expect(status).toBe(503);
    expect(response?.status).toBe(503);
    const payload = (await response?.json()) as { error?: string } | undefined;
    expect(payload?.error).toMatch(/misconfiguration/i);
    // Never reaches the live Supabase lookup path.
    expect(createClientMock).not.toHaveBeenCalled();
  });

  // The PAT surface never touches authorizeWebViewer — it resolves an owner straight off the key
  // hash and mints its own hub token — so it needs its own copy of the pre-launch gate. Without
  // it a key issued before launch would keep the whole owner API open to a non-allowlisted human.
  describe("pre-launch gate", () => {
    beforeEach(() => {
      process.env.SUPABASE_JWT_SECRET = "jwt-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx";
    });

    it("refuses a non-allowlisted owner with 403 and never mints a token", async () => {
      process.env.SERAI_ACCESS_MODE = "closed";
      process.env.SERAI_ACCESS_ALLOWLIST = OPERATOR_EMAIL;
      const { stub, updateEq } = supabaseStub({ email: "stranger@example.com" });
      createClientMock.mockReturnValue(stub);

      await expect(requireOwnerApiKey(request())).rejects.toMatchObject({
        name: "OwnerApiKeyAuthError",
        status: 403
      });
      // Gated before the usage stamp and before authClient() is built, so a denied attempt
      // neither reads as a successful use nor hands out a working session.
      expect(updateEq).not.toHaveBeenCalled();
      expect(createClientMock).toHaveBeenCalledTimes(1);
    });

    it("admits an allowlisted owner while closed, case-insensitively", async () => {
      process.env.SERAI_ACCESS_MODE = "closed";
      process.env.SERAI_ACCESS_ALLOWLIST = "Operator@Serai.RUN";
      const { stub } = supabaseStub({ email: OPERATOR_EMAIL });
      createClientMock.mockReturnValue(stub);

      const auth = await requireOwnerApiKey(request());

      expect(auth.source).toBe("supabase");
      expect(auth.ownerId).toBe("user_avenox");
    });

    it("denies rather than failing open when the identity lookup errors", async () => {
      process.env.SERAI_ACCESS_MODE = "closed";
      process.env.SERAI_ACCESS_ALLOWLIST = OPERATOR_EMAIL;
      const { stub } = supabaseStub({ error: true });
      createClientMock.mockReturnValue(stub);

      await expect(requireOwnerApiKey(request())).rejects.toMatchObject({ status: 403 });
    });

    it("denies rather than failing open when the identity lookup throws", async () => {
      process.env.SERAI_ACCESS_MODE = "closed";
      process.env.SERAI_ACCESS_ALLOWLIST = OPERATOR_EMAIL;
      const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
      const { stub } = supabaseStub({ throws: true });
      createClientMock.mockReturnValue(stub);

      await expect(requireOwnerApiKey(request())).rejects.toMatchObject({ status: 403 });
      expect(consoleError).toHaveBeenCalledWith(
        "[owner-api-key-auth] owner identity lookup failed",
        { name: "Error", message: "admin API unavailable" }
      );
    });

    it("denies everyone when closed with an empty allowlist", async () => {
      process.env.SERAI_ACCESS_MODE = "closed";
      const { stub } = supabaseStub({ email: OPERATOR_EMAIL });
      createClientMock.mockReturnValue(stub);

      await expect(requireOwnerApiKey(request())).rejects.toMatchObject({ status: 403 });
    });

    it("defaults to closed when SERAI_ACCESS_MODE is unset", async () => {
      process.env.SERAI_ACCESS_ALLOWLIST = OPERATOR_EMAIL;
      const { stub } = supabaseStub({ email: "stranger@example.com" });
      createClientMock.mockReturnValue(stub);

      await expect(requireOwnerApiKey(request())).rejects.toMatchObject({ status: 403 });
    });

    it("consults no identity lookup at all once the flag is open", async () => {
      process.env.SERAI_ACCESS_MODE = "open";
      const { stub, getUserById } = supabaseStub({ email: "anyone@example.com" });
      createClientMock.mockReturnValue(stub);

      const auth = await requireOwnerApiKey(request());

      expect(auth.source).toBe("supabase");
      // The open product must not pay an admin round-trip per PAT request.
      expect(getUserById).not.toHaveBeenCalled();
    });
  });

  // last_used_at is surfaced to the owner by the profile key list, so it must record a request
  // that actually got a working client — never one that ended in a 503 after the gate passed.
  describe("usage stamp ordering", () => {
    const JWT_SECRET = "jwt-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx";
    const NOW = "2026-10-06T08:00:00.000Z";

    beforeEach(() => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date(NOW));
      process.env.SERAI_ACCESS_MODE = "closed";
      process.env.SERAI_ACCESS_ALLOWLIST = OPERATOR_EMAIL;
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it("does not stamp when no JWT secret is configured and the call ends in 503", async () => {
      const { stub, update, updateEq } = supabaseStub({ email: OPERATOR_EMAIL });
      createClientMock.mockReturnValue(stub);

      await expect(requireOwnerApiKey(request())).rejects.toMatchObject({
        name: "OwnerApiKeyAuthError",
        status: 503,
        message: expect.stringMatching(/^Owner API key JWT bridge is not configured\.$/)
      });

      expect(update).not.toHaveBeenCalled();
      expect(updateEq).not.toHaveBeenCalled();
      // Only the service-role client was built; no token-bearing client exists.
      expect(createClientMock).toHaveBeenCalledTimes(1);
    });

    it("does not stamp when the token workspace lookup fails with a backend error", async () => {
      process.env.SUPABASE_JWT_SECRET = JWT_SECRET;
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      const { stub, update } = supabaseStub({ email: OPERATOR_EMAIL }, { workspaceError: { message: "timeout", code: "57014" } });
      createClientMock.mockReturnValue(stub);

      await expect(requireOwnerApiKey(request())).rejects.toMatchObject({ name: "OwnerApiKeyAuthError", status: 503 });

      expect(update).not.toHaveBeenCalled();
      expect(createClientMock).toHaveBeenCalledTimes(1);
    });

    it("stamps exactly once, after the token-bearing client is built, on a successful call", async () => {
      process.env.SUPABASE_JWT_SECRET = JWT_SECRET;
      const { stub, update, updateEq } = supabaseStub({ email: OPERATOR_EMAIL });
      createClientMock.mockReturnValue(stub);

      const auth = await requireOwnerApiKey(request());

      expect(update).toHaveBeenCalledTimes(1);
      expect(update).toHaveBeenCalledWith({ last_used_at: NOW });
      expect(updateEq).toHaveBeenCalledWith("id", OWNER_KEY_ROW.id);
      // The returned record reports the same instant the column was written with.
      expect(auth.key.lastUsedAt).toBe(NOW);
      // Service-role client first, token-bearing client second, and only then the stamp.
      expect(createClientMock).toHaveBeenCalledTimes(2);
      const clientBuilt = createClientMock.mock.invocationCallOrder[1];
      const stamped = update.mock.invocationCallOrder[0];
      expect(clientBuilt).toBeDefined();
      expect(stamped).toBeGreaterThan(clientBuilt as number);
    });

    it("still stamps when the owner has no workspace row and the token falls back", async () => {
      process.env.SUPABASE_JWT_SECRET = JWT_SECRET;
      const { stub, update } = supabaseStub({ email: OPERATOR_EMAIL }, { noWorkspaceRows: true });
      createClientMock.mockReturnValue(stub);

      await expect(requireOwnerApiKey(request())).resolves.toMatchObject({ source: "supabase", ownerId: "user_avenox" });
      expect(update).toHaveBeenCalledTimes(1);
    });

    it("fails the call with 503 and returns no client when the stamp itself fails", async () => {
      process.env.SUPABASE_JWT_SECRET = JWT_SECRET;
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      const { stub, update } = supabaseStub({ email: OPERATOR_EMAIL }, { stampError: { message: "write refused", code: "42501" } });
      createClientMock.mockReturnValue(stub);

      let response: Response | undefined;
      try {
        await requireOwnerApiKey(request());
      } catch (error) {
        response = ownerApiErrorResponse(error);
      }

      expect(response?.status).toBe(503);
      expect(((await response?.json()) as { error?: string }).error).toBe("Owner API key backend request failed.");
      expect(update).toHaveBeenCalledTimes(1);
    });
  });

  // `/api/profile/api-keys` authorizes with getVerifiedUserId (it is user-scoped, not
  // workspace-scoped), so it does not inherit the actor wall's gate and states its own.
  describe("assertOwnerKeyIssuanceOpen", () => {
    // Fresh client object per call: getVerifiedUser memoizes the verification on the instance.
    function sessionClient(email?: string): SupabaseClient {
      return {
        auth: {
          getUser: async () => ({
            data: { user: { id: "user_avenox", email, user_metadata: {} } },
            error: null
          })
        }
      } as unknown as SupabaseClient;
    }

    it("refuses issuance to a non-allowlisted session while closed", async () => {
      process.env.SERAI_ACCESS_MODE = "closed";
      process.env.SERAI_ACCESS_ALLOWLIST = OPERATOR_EMAIL;

      await expect(assertOwnerKeyIssuanceOpen(sessionClient("stranger@example.com"))).rejects.toMatchObject({
        name: "OwnerApiKeyAuthError",
        status: 403
      });
    });

    it("allows an allowlisted operator to issue while closed", async () => {
      process.env.SERAI_ACCESS_MODE = "closed";
      process.env.SERAI_ACCESS_ALLOWLIST = "Operator@Serai.RUN";

      await expect(assertOwnerKeyIssuanceOpen(sessionClient(OPERATOR_EMAIL))).resolves.toBeUndefined();
    });

    it("refuses a session with no readable email while closed", async () => {
      process.env.SERAI_ACCESS_MODE = "closed";
      process.env.SERAI_ACCESS_ALLOWLIST = OPERATOR_EMAIL;

      await expect(assertOwnerKeyIssuanceOpen(sessionClient(undefined))).rejects.toMatchObject({ status: 403 });
    });

    it("refuses everyone when closed with an empty allowlist", async () => {
      process.env.SERAI_ACCESS_MODE = "closed";

      await expect(assertOwnerKeyIssuanceOpen(sessionClient(OPERATOR_EMAIL))).rejects.toMatchObject({ status: 403 });
    });

    it("defaults to closed when SERAI_ACCESS_MODE is unset", async () => {
      process.env.SERAI_ACCESS_ALLOWLIST = OPERATOR_EMAIL;

      await expect(assertOwnerKeyIssuanceOpen(sessionClient("stranger@example.com"))).rejects.toMatchObject({
        status: 403
      });
    });

    it("does not verify the session at all once the flag is open", async () => {
      process.env.SERAI_ACCESS_MODE = "open";
      const getUser = vi.fn();
      const client = { auth: { getUser } } as unknown as SupabaseClient;

      await expect(assertOwnerKeyIssuanceOpen(client)).resolves.toBeUndefined();
      expect(getUser).not.toHaveBeenCalled();
    });

    it("surfaces as a 403 response body through the route error mapper", async () => {
      process.env.SERAI_ACCESS_MODE = "closed";
      process.env.SERAI_ACCESS_ALLOWLIST = OPERATOR_EMAIL;

      let response: Response | undefined;
      try {
        await assertOwnerKeyIssuanceOpen(sessionClient("stranger@example.com"));
      } catch (error) {
        response = ownerApiErrorResponse(error);
      }

      expect(response?.status).toBe(403);
      expect(((await response?.json()) as { error?: string } | undefined)?.error).toMatch(/private beta/i);
    });
  });
});

describe("ownerApiErrorResponse", () => {
  const FIXED = JSON.stringify({ error: "Owner API request failed.", failure: {
    ok: false, code: "INTERNAL_ERROR", category: "internal", message: "Owner API request failed.",
    retryable: true, restartRequired: false,
    recovery: "Use `diagnosticRef` to correlate the server log, then run `hub doctor` if it repeats.",
    doNotRetrySameRoute: false
  } });
  const LOG_TAG = "[owner-api-key-auth] unexpected owner API error";

  afterEach(() => vi.restoreAllMocks());

  it.each([
    [400, "expiresAt must be an ISO-8601 timestamp with a zone.", "INVALID_TOOL_INPUT", undefined],
    [401, "Missing owner API key.", "ACTOR_REQUIRED", "Supply a valid owner API Bearer key, then repeat the request."],
    [403, "Owner API key cannot access this workspace.", "POLICY_BLOCKED", "This account is not authorized for this route; ask the operator to review access."],
    [404, "Workspace not found.", "RESOURCE_NOT_IN_SCOPE", undefined],
    [409, "Active agent registration already exists.", "IDEMPOTENCY_CONFLICT", "Inspect the existing resource and resolve the conflict before submitting another request."],
    [503, "Owner API key backend request failed.", "STORE_TEMPORARILY_UNAVAILABLE", undefined]
  ] as const)("answers a typed refusal with its own status %i and message, and logs nothing", async (status, message, code, recovery) => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);

    const response = ownerApiErrorResponse(new OwnerApiKeyAuthError(status, message));

    expect(response.status).toBe(status);
    await expect(response.json()).resolves.toEqual({ error: message, failure: expectedPublicFailure(code, message, recovery) });
    expect(consoleError).not.toHaveBeenCalled();
  });

  // The demo-backed enroll, claim and revoke paths raise core's enrollment refusal; each message is
  // a fixed sentence written for the claimer and it keeps answering 400.
  it.each([
    ["invalid_or_used_claim_code", "Invalid or already-used claim code.", "INVALID_TOOL_INPUT", "Request a fresh claim code from the agent, then repeat the claim with that code."],
    ["claim_code_expired", "This claim code has expired.", "INVALID_TOOL_INPUT", "Request a fresh claim code from the agent, then repeat the claim with that code."],
    ["not_authorized", "You are not authorized for the target workspace.", "POLICY_BLOCKED", "Ask a workspace owner to review your access to this enrollment."],
    ["project_not_in_workspace", "Target project does not belong to the target workspace.", "PROJECT_NOT_IN_WORKSPACE", undefined],
    ["enrollment_revoked", "This agent enrollment has been revoked.", "ACTOR_NOT_REGISTERED", undefined]
  ] as const)("answers core's enrollment refusal %s with 400 and its own message, and logs nothing", async (code, message, failureCode, recovery) => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);

    const response = ownerApiErrorResponse(new AgentEnrollmentError(code, message));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: message, failure: expectedPublicFailure(failureCode, message, recovery) });
    expect(consoleError).not.toHaveBeenCalled();
  });

  it("treats a subclass of the typed refusal as typed", async () => {
    class Narrower extends OwnerApiKeyAuthError {}
    const response = ownerApiErrorResponse(new Narrower(404, "Project not found."));

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({ error: "Project not found.", failure: expectedPublicFailure("RESOURCE_NOT_IN_SCOPE", "Project not found.") });
  });

  const lookalike = Object.assign(new Error(LOG_HOSTILE), { name: "OwnerApiKeyAuthError", status: 200 });
  const throwingToString = { toString() { throw new Error(LOG_HOSTILE); } };
  const throwingMessage = Object.defineProperty(new Error("x"), "message", { get() { throw new Error(LOG_HOSTILE); } });
  it.each<[string, unknown]>([
    ["a TypeError", new TypeError("Cannot read properties of undefined (reading 'trim')")],
    ["a plain Error carrying backend text", new Error(LOG_HOSTILE)],
    ["a RangeError", new RangeError(`Invalid time value near ${LOG_FAKE_SECRET}`)],
    ["an Error with a cause", new Error("outer", { cause: new Error(LOG_HOSTILE) })],
    ["an Error that only names itself as the typed refusal", lookalike],
    ["a plain object shaped like the typed refusal", { name: "OwnerApiKeyAuthError", status: 403, message: LOG_HOSTILE }],
    ["a plain object shaped like core's enrollment refusal", { name: "AgentEnrollmentError", code: "not_authorized", message: LOG_HOSTILE }],
    ["a backend error object", { message: LOG_HOSTILE, details: `row (${LOG_FAKE_SECRET})`, hint: LOG_FAKE_DB_URL, code: "42P01" }],
    ["a thrown string", LOG_HOSTILE],
    ["a thrown number", 42],
    ["a thrown array", [LOG_HOSTILE]],
    ["null", null],
    ["undefined", undefined],
    ["a symbol", Symbol("owner-api-probe")],
    ["an object whose toString throws", throwingToString],
    ["an Error whose message getter throws", throwingMessage]
  ])("answers %s with the fixed 400 and none of its text", async (_label, thrown) => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);

    const response = ownerApiErrorResponse(thrown);

    expect(response.status).toBe(400);
    expect(await response.text()).toBe(FIXED);
    // The failure is still recorded for the operator, under a fixed tag and through the redacting logger.
    expect(consoleError).toHaveBeenCalledTimes(1);
    expect(consoleError.mock.calls[0]![0]).toBe(LOG_TAG);
    const text = loggedText(consoleError);
    expect(text).not.toContain("FAKE_TEST_TOKEN");
    expect(text).not.toContain(LOG_FAKE_PASSWORD);
  });

  it("answers the same bytes whatever was thrown, so the response tells failures apart by nothing", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const bodies = await Promise.all(
      [new TypeError("a"), new Error("b"), "c", { message: "d" }, null].map((thrown) => ownerApiErrorResponse(thrown).text())
    );

    expect(new Set(bodies)).toEqual(new Set([FIXED]));
  });
});
