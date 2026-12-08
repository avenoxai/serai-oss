import {
  generateJoinInvitationCode,
  hashClaimCode,
  hashSecret
} from "@serai/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const supabaseMocks = vi.hoisted(() => ({ createClient: vi.fn() }));
vi.mock("@supabase/supabase-js", async (importOriginal) => ({
  ...await importOriginal<typeof import("@supabase/supabase-js")>(),
  createClient: supabaseMocks.createClient
}));

import { GET, POST } from "../app/api/agents/claim/route";
import {
  __anonymousClaimProbeStateForTesting,
  __verificationLookupStateForTesting,
  __claimRateLimiterStateForTesting,
  __resetClaimRateLimiterForTesting
} from "../lib/claim-rate-limiter";
import * as dbModule from "../lib/db";

const CLAIM_CODE = "SERAI-AB23-CD45-EF67";
const TOKEN = "sat_FAKE_TEST_TOKEN_hybrid_join";

type InvitationFixture = {
  id: string;
  workspace_id: string;
  project_id: string;
  seat_role: "operator";
  position_id: null;
  surface: "codex";
  status: "pending" | "claimed";
  expires_at: string;
  created_by_actor_id: string;
  claimed_by_actor_id: string | null;
  claimed_at: string | null;
  invite_email: string | null;
};

function query(result: () => { data: unknown; error: unknown }) {
  return {
    select() { return this; },
    eq() { return this; },
    order() { return this; },
    limit: async () => result(),
    maybeSingle: async () => result()
  };
}

function serviceClient(input: {
  invitation: InvitationFixture;
  enrollment?: { id: string; agent_id: string; status: string; claim_code_hash: string | null };
  enrollmentError?: { message: string };
  rpcError?: { message: string } | null;
}) {
  const rpc = vi.fn(async (name: string) => {
    if (input.rpcError) return { data: null, error: input.rpcError };
    input.invitation.status = "claimed";
    input.invitation.claimed_by_actor_id = input.enrollment?.agent_id ?? "agent_invitee";
    input.invitation.claimed_at = "2026-07-17T13:00:00.000Z";
    return {
      data: [{
        outcome: "claimed",
        invitation_id: input.invitation.id,
        agent_id: input.invitation.claimed_by_actor_id,
        target_workspace_id: input.invitation.workspace_id,
        target_project_id: input.invitation.project_id
      }],
      error: null
    };
  });
  return {
    rpc,
    from: vi.fn((table: string) => {
      if (table === "join_invitations") return query(() => ({ data: input.invitation, error: null }));
      if (table === "agent_enrollments") {
        return query(() => (input.enrollmentError
          ? { data: null, error: input.enrollmentError }
          : { data: input.enrollment ?? null, error: null }));
      }
      if (table === "agent_identities") return query(() => ({
        data: { workspace_id: input.invitation.workspace_id, project_id: input.invitation.project_id },
        error: null
      }));
      if (table === "workspaces") return query(() => ({ data: { name: "Invited Workspace" }, error: null }));
      throw new Error(`unexpected table ${table}`);
    })
  };
}

function invitation(inviteEmail: string | null): InvitationFixture {
  return {
    id: "invite_hybrid",
    workspace_id: "workspace_hybrid",
    project_id: "project_hybrid",
    seat_role: "operator",
    position_id: null,
    surface: "codex",
    status: "pending",
    expires_at: "2030-01-01T00:00:00.000Z",
    created_by_actor_id: "agent_inviter",
    claimed_by_actor_id: null,
    claimed_at: null,
    invite_email: inviteEmail
  };
}

function claimRequest(code: string, options?: { token?: string }): Request {
  return new Request("http://localhost/api/agents/claim", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(options?.token ? { authorization: `Bearer ${options.token}` } : {})
    },
    body: JSON.stringify({ claimCode: CLAIM_CODE, invitationCode: code, surface: "codex" })
  });
}

function browserDb(user?: { id: string; email: string }) {
  const getUser = vi.fn().mockResolvedValue(user
    ? { data: { user }, error: null }
    : { data: { user: null }, error: { message: "no session" } });
  vi.spyOn(dbModule, "getDbClient").mockResolvedValue({
    kind: "supabase",
    url: "https://example.supabase.co",
    client: { auth: { getUser }, rpc: vi.fn() } as never
  });
  return getUser;
}

describe("hybrid /api/agents/claim invitation contract", () => {
  beforeEach(() => {
    process.env.SUPABASE_URL = "https://example.supabase.co";
    process.env.SUPABASE_SERVICE_ROLE_KEY = "sk-FAKE_TEST_SERVICE_ROLE_hybrid_join";
    process.env.SERAI_ACCESS_MODE = "open";
    __resetClaimRateLimiterForTesting();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    supabaseMocks.createClient.mockReset();
    __resetClaimRateLimiterForTesting();
    delete process.env.SUPABASE_URL;
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    delete process.env.SERAI_ACCESS_MODE;
    delete process.env.SERAI_ACCESS_ALLOWLIST;
  });

  it("headlessly claims a bearer invitation without requiring auth.getUser", async () => {
    process.env.SERAI_ACCESS_MODE = "closed";
    process.env.SERAI_ACCESS_ALLOWLIST = "";
    const code = generateJoinInvitationCode();
    const fixture = invitation(null);
    const service = serviceClient({
      invitation: fixture,
      enrollment: {
        id: "enrollment_bearer",
        agent_id: "agent_bearer",
        status: "pending",
        claim_code_hash: hashClaimCode(CLAIM_CODE)
      }
    });
    supabaseMocks.createClient.mockReturnValue(service);
    const getUser = browserDb();

    const response = await POST(claimRequest(code, { token: TOKEN }));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      invitation: { id: fixture.id, status: "claimed", claimedByActorId: "agent_bearer" },
      workspaceId: fixture.workspace_id,
      projectId: fixture.project_id,
      actorId: "agent_bearer",
      ownedBy: "inviter"
    });
    expect(getUser).not.toHaveBeenCalled();
    expect(service.rpc).toHaveBeenCalledWith("claim_agent_with_invitation", expect.objectContaining({
      p_claimant_user_id: null,
      p_claimant_email: null
    }));
    expect(service.from).toHaveBeenCalledWith("agent_enrollments");
    expect(hashSecret(TOKEN)).toHaveLength(64);
  });

  it("requires a signed-in browser for an email-bound invitation", async () => {
    const code = generateJoinInvitationCode();
    const service = serviceClient({ invitation: invitation("invitee@example.test") });
    supabaseMocks.createClient.mockReturnValue(service);
    browserDb();

    const response = await POST(claimRequest(code));

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({
      error: "This invitation must be claimed in a signed-in browser.",
      code: "invitation_requires_browser"
    });
    expect(service.rpc).not.toHaveBeenCalled();
  });

  it("claims an email-bound invitation under the verified invitee session", async () => {
    const code = generateJoinInvitationCode();
    const fixture = invitation("invitee@example.test");
    const service = serviceClient({ invitation: fixture });
    supabaseMocks.createClient.mockReturnValue(service);
    browserDb({ id: "user_invitee", email: "Invitee@Example.Test" });

    const response = await POST(claimRequest(code));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      invitation: { status: "claimed", claimedByActorId: "agent_invitee" },
      actorId: "agent_invitee",
      ownedBy: "invitee"
    });
    expect(service.rpc).toHaveBeenCalledWith("claim_agent_with_invitation_as_invitee", expect.objectContaining({
      p_claimant_user_id: "user_invitee",
      p_claimant_email: "invitee@example.test"
    }));
  });

  it("denies an email-bound invitee session that predates the closed access wall", async () => {
    process.env.SERAI_ACCESS_MODE = "closed";
    process.env.SERAI_ACCESS_ALLOWLIST = "operator@serai.run";
    const code = generateJoinInvitationCode();
    const service = serviceClient({ invitation: invitation("invitee@example.test") });
    supabaseMocks.createClient.mockReturnValue(service);
    browserDb({ id: "user_invitee", email: "invitee@example.test" });

    const response = await POST(claimRequest(code));

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({
      code: "access_closed",
      error: expect.stringMatching(/private beta/i)
    });
    expect(service.rpc).not.toHaveBeenCalled();
  });

  it("rejects a bearer token whose enrollment does not own the claim code", async () => {
    const code = generateJoinInvitationCode();
    const service = serviceClient({
      invitation: invitation(null),
      enrollment: {
        id: "enrollment_foreign",
        agent_id: "agent_foreign",
        status: "pending",
        claim_code_hash: hashClaimCode("SERAI-ZZ99-ZZ99-ZZ99")
      }
    });
    supabaseMocks.createClient.mockReturnValue(service);
    browserDb();

    const response = await POST(claimRequest(code, { token: TOKEN }));

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({ code: "agent_claim_invalid" });
    expect(service.rpc).not.toHaveBeenCalled();
  });

  it("rate-limits repeated bearer claim attempts by enrollment identity", async () => {
    const code = generateJoinInvitationCode();
    const service = serviceClient({
      invitation: invitation(null),
      enrollment: {
        id: "enrollment_rate_limited",
        agent_id: "agent_rate_limited",
        status: "pending",
        claim_code_hash: hashClaimCode(CLAIM_CODE)
      },
      rpcError: { message: "synthetic failure" }
    });
    supabaseMocks.createClient.mockReturnValue(service);
    browserDb();

    const statuses: number[] = [];
    for (let attempt = 0; attempt < 6; attempt += 1) {
      statuses.push((await POST(claimRequest(code, { token: TOKEN }))).status);
    }
    expect(statuses).toEqual([400, 400, 400, 400, 400, 429]);
  });

  it("returns only the safe invitation-type probe fields and never the invited email", async () => {
    const code = generateJoinInvitationCode();
    const email = "private-invitee@example.test";
    const service = serviceClient({ invitation: invitation(email) });
    supabaseMocks.createClient.mockReturnValue(service);

    const response = await GET(new Request(
      `http://localhost/api/agents/claim?invitationCode=${encodeURIComponent(code)}`
    ));

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toEqual({ inviteEmailPresent: true, workspaceName: "Invited Workspace" });
    expect(JSON.stringify(body)).not.toContain(email);
  });
});

// Review F1(b)/F2 (gpfw2-0926): which budget each invitation request is charged to, and that the
// charge happens before the service-role invitation lookup.
describe("/api/agents/claim invitation metering", () => {
  const ADDRESS = "203.0.113.7";

  beforeEach(() => {
    process.env.SUPABASE_URL = "https://example.supabase.co";
    process.env.SUPABASE_SERVICE_ROLE_KEY = "sk-FAKE_TEST_SERVICE_ROLE_hybrid_join";
    process.env.SERAI_ACCESS_MODE = "open";
    __resetClaimRateLimiterForTesting();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    supabaseMocks.createClient.mockReset();
    __resetClaimRateLimiterForTesting();
    delete process.env.SUPABASE_URL;
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    delete process.env.SERAI_ACCESS_MODE;
  });

  function probe(code: string, token?: string): Request {
    return new Request(`http://localhost/api/agents/claim?invitationCode=${encodeURIComponent(code)}`, {
      headers: { "cf-connecting-ip": ADDRESS, ...(token ? { authorization: `Bearer ${token}` } : {}) }
    });
  }

  function addressedClaim(code: string, token?: string): Request {
    const request = claimRequest(code, token ? { token } : undefined);
    request.headers.set("cf-connecting-ip", ADDRESS);
    return request;
  }

  function invitationLookups(service: ReturnType<typeof serviceClient>): number {
    return service.from.mock.calls.filter(([table]) => table === "join_invitations").length;
  }

  it("charges a verified token's resume probe to its enrollment, even after the address's anonymous budget is spent", async () => {
    const fixture = invitation("invitee@example.test");
    fixture.status = "claimed";
    fixture.claimed_by_actor_id = "agent_resume";
    const service = serviceClient({
      invitation: fixture,
      enrollment: { id: "enrollment_resume", agent_id: "agent_resume", status: "claimed", claim_code_hash: null }
    });
    supabaseMocks.createClient.mockReturnValue(service);
    const code = generateJoinInvitationCode();

    for (let i = 0; i < 30; i += 1) expect((await GET(probe(generateJoinInvitationCode()))).status).toBe(200);
    expect((await GET(probe(generateJoinInvitationCode()))).status).toBe(429);

    const resumed = await GET(probe(code, TOKEN));
    expect(resumed.status).toBe(200);
    await expect(resumed.json()).resolves.toMatchObject({ actorId: "agent_resume", ownedBy: "invitee" });
    expect(__claimRateLimiterStateForTesting().has("enrollment_resume")).toBe(true);
  });

  it("charges a token that does not verify as anonymous", async () => {
    const service = serviceClient({ invitation: invitation("invitee@example.test") });
    supabaseMocks.createClient.mockReturnValue(service);

    const response = await GET(probe(generateJoinInvitationCode(), TOKEN));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ inviteEmailPresent: true, workspaceName: "Invited Workspace" });
    expect(__anonymousClaimProbeStateForTesting().has(`cf4:${ADDRESS}`)).toBe(true);
    expect(__verificationLookupStateForTesting().has(`cf4:${ADDRESS}`)).toBe(true);
    expect(__claimRateLimiterStateForTesting().size).toBe(0);

    // Once the address's anonymous budget is spent, an unverified bearer is refused too.
    for (let i = 0; i < 29; i += 1) await GET(probe(generateJoinInvitationCode()));
    expect((await GET(probe(generateJoinInvitationCode(), TOKEN))).status).toBe(429);
  });

  it("meters an unauthenticated POST before the invitation lookup", async () => {
    const service = serviceClient({ invitation: invitation("invitee@example.test") });
    supabaseMocks.createClient.mockReturnValue(service);
    browserDb();

    const statuses: number[] = [];
    for (let i = 0; i < 31; i += 1) statuses.push((await POST(addressedClaim(generateJoinInvitationCode()))).status);

    expect(statuses.slice(0, 30).every((status) => status === 401)).toBe(true);
    expect(statuses[30]).toBe(429);
    // The refused request never reached the service-role lookup.
    expect(invitationLookups(service)).toBe(30);
    expect(service.rpc).not.toHaveBeenCalled();
  });

  it("meters bearer POSTs per address before the invitation lookup", async () => {
    const service = serviceClient({ invitation: invitation(null) });
    supabaseMocks.createClient.mockReturnValue(service);
    const getUser = browserDb();

    const statuses: number[] = [];
    for (let i = 0; i < 31; i += 1) statuses.push((await POST(addressedClaim(generateJoinInvitationCode(), TOKEN))).status);

    // The token never verifies (no enrollment), so each admitted attempt ends in 403.
    expect(statuses.slice(0, 30).every((status) => status === 403)).toBe(true);
    expect(statuses[30]).toBe(429);
    expect(invitationLookups(service)).toBe(30);
    expect(getUser).not.toHaveBeenCalled();
  });

  // Review R2-3: a forged session cookie makes auth.getUser a network call to Supabase Auth, so
  // resolving the session must itself be metered per client network.
  it("meters the session verification call before making it", async () => {
    const service = serviceClient({ invitation: invitation("invitee@example.test") });
    supabaseMocks.createClient.mockReturnValue(service);
    // Production builds one Supabase client per request, and getVerifiedUser memoizes per client,
    // so hand each request a fresh client that shares one getUser spy (a forged cookie each time).
    const getUser = vi.fn().mockResolvedValue({ data: { user: null }, error: { message: "invalid JWT" } });
    vi.spyOn(dbModule, "getDbClient").mockImplementation(async () => ({
      kind: "supabase",
      url: "https://example.supabase.co",
      client: { auth: { getUser }, rpc: vi.fn() } as never
    }));

    const statuses: number[] = [];
    for (let i = 0; i < 40; i += 1) statuses.push((await POST(addressedClaim(generateJoinInvitationCode()))).status);

    expect(statuses.filter((status) => status === 429)).toHaveLength(10);
    expect(getUser).toHaveBeenCalledTimes(30);
  });

  // Review R2-2: a signed-in session (with or without an access grant) used to reach the
  // service-role lookup unmetered, and was charged only after it.
  it("charges a signed-in session before the invitation lookup, exactly once per attempt", async () => {
    const service = serviceClient({
      invitation: invitation("invitee@example.test"),
      rpcError: { message: "synthetic failure" }
    });
    supabaseMocks.createClient.mockReturnValue(service);
    browserDb({ id: "user_session_flood", email: "invitee@example.test" });

    const statuses: number[] = [];
    for (let i = 0; i < 6; i += 1) statuses.push((await POST(addressedClaim(generateJoinInvitationCode()))).status);

    // Five admitted attempts (one charge each), then the sixth is refused before any lookup.
    expect(statuses).toEqual([400, 400, 400, 400, 400, 429]);
    expect(invitationLookups(service)).toBe(5);
    expect(service.rpc).toHaveBeenCalledTimes(5);
    expect(__claimRateLimiterStateForTesting().has("user_session_flood")).toBe(true);
    // The session path never spends the anonymous budget.
    expect(__anonymousClaimProbeStateForTesting().size).toBe(0);
  });

  it("charges a session with no access grant before the lookup too", async () => {
    process.env.SERAI_ACCESS_MODE = "closed";
    process.env.SERAI_ACCESS_ALLOWLIST = "operator@serai.run";
    const service = serviceClient({ invitation: invitation("invitee@example.test") });
    supabaseMocks.createClient.mockReturnValue(service);
    browserDb({ id: "user_no_grant", email: "stranger@example.test" });

    const statuses: number[] = [];
    for (let i = 0; i < 6; i += 1) statuses.push((await POST(addressedClaim(generateJoinInvitationCode()))).status);

    expect(statuses).toEqual([403, 403, 403, 403, 403, 429]);
    expect(invitationLookups(service)).toBe(5);
    delete process.env.SERAI_ACCESS_ALLOWLIST;
  });

  // Review R2-1: the verification budget is keyed like the anonymous one, on the IPv6 /64.
  it("keys the verification budget on the IPv6 /64", async () => {
    const service = serviceClient({ invitation: invitation("invitee@example.test") });
    supabaseMocks.createClient.mockReturnValue(service);

    const inSubnet = (n: number, token: string) => new Request(
      `http://localhost/api/agents/claim?invitationCode=${encodeURIComponent(generateJoinInvitationCode())}`,
      { headers: { "cf-connecting-ip": `2001:db8:77:1::${n.toString(16)}`, authorization: `Bearer ${token}` } }
    );
    const statuses: number[] = [];
    for (let i = 0; i < 40; i += 1) statuses.push((await GET(inSubnet(i + 1, TOKEN))).status);

    expect(statuses.filter((status) => status === 200)).toHaveLength(30);
    expect(statuses.filter((status) => status === 429)).toHaveLength(10);
    expect(__verificationLookupStateForTesting().size).toBe(1);
    expect(__verificationLookupStateForTesting().has("cf6:2001:db8:77:1::/64")).toBe(true);
  });

  // Review R2-5: a transient enrollment-lookup failure is not an invalid invitation.
  it("answers 503 when the enrollment lookup behind a token probe fails", async () => {
    const service = serviceClient({
      invitation: invitation("invitee@example.test"),
      enrollmentError: { message: "synthetic outage" }
    });
    supabaseMocks.createClient.mockReturnValue(service);

    const response = await GET(probe(generateJoinInvitationCode(), TOKEN));

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toMatchObject({ code: "enrollment_auth_failed" });
    expect(invitationLookups(service)).toBe(0);
  });
});
