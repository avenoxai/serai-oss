import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({
  getDbClient: vi.fn()
}));

import { GET } from "../app/auth/callback/route";
import { getDbClient } from "@/lib/db";

const mockedGetDbClient = vi.mocked(getDbClient);

function request(url: string): NextRequest {
  return new NextRequest(new URL(url));
}

function supabaseDb(options: {
  exchangeError?: { message: string } | null;
  verifyError?: { message: string } | null;
  rpcImpl?: () => Promise<{ data?: number; error: { message: string } | null }>;
} = {}) {
  const exchangeCodeForSession = vi.fn(async () => ({
    data: { session: { access_token: "token" } },
    error: options.exchangeError ?? null
  }));
  const verifyOtp = vi.fn(async () => ({
    data: { session: { access_token: "token" } },
    error: options.verifyError ?? null
  }));
  const rpc = vi.fn(
    options.rpcImpl ??
      (async () => ({
        data: 1,
        error: null
      }))
  );

  return {
    db: {
      kind: "supabase",
      url: "https://example.supabase.co",
      client: {
        auth: { exchangeCodeForSession, verifyOtp },
        rpc
      }
    },
    exchangeCodeForSession,
    verifyOtp,
    rpc
  };
}

describe("auth callback route invite reconciliation", () => {
  let warnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    // These cover the OPEN product: reconciliation only runs for a session the pre-launch gate
    // already admitted. The closed-mode behavior is pinned in its own describe below.
    process.env.SERAI_ACCESS_MODE = "open";
  });

  afterEach(() => {
    vi.restoreAllMocks();
    delete process.env.SERAI_ACCESS_MODE;
  });

  it("reconciles pending invites after a successful code exchange and preserves the next redirect", async () => {
    const fake = supabaseDb();
    mockedGetDbClient.mockResolvedValue(fake.db as never);

    const res = await GET(
      request("https://app.serai.run/auth/callback?code=pkce-code&next=%2Fworkspaces%2Fws_demo%3Ftab%3Dmembers")
    );

    expect(fake.exchangeCodeForSession).toHaveBeenCalledWith("pkce-code");
    expect(fake.rpc).toHaveBeenCalledTimes(1);
    expect(fake.rpc).toHaveBeenCalledWith("reconcile_my_pending_invites");
    expect(res.headers.get("location")).toBe("https://app.serai.run/workspaces/ws_demo?tab=members");
  });

  it("reconciles pending invites after a successful email OTP verification and preserves the next redirect", async () => {
    const fake = supabaseDb();
    mockedGetDbClient.mockResolvedValue(fake.db as never);

    const res = await GET(
      request("https://app.serai.run/auth/callback?token_hash=hash_123&type=magiclink&next=%2Fprojects%2Fproj_serai")
    );

    expect(fake.verifyOtp).toHaveBeenCalledWith({ type: "magiclink", token_hash: "hash_123" });
    expect(fake.rpc).toHaveBeenCalledTimes(1);
    expect(fake.rpc).toHaveBeenCalledWith("reconcile_my_pending_invites");
    expect(res.headers.get("location")).toBe("https://app.serai.run/projects/proj_serai");
  });

  it.each([
    [
      "returns an error object",
      async () => ({ data: 0, error: { message: "function unavailable" } })
    ],
    [
      "throws",
      async () => {
        throw new Error("network failed");
      }
    ]
  ])("keeps login successful when invite reconciliation %s", async (_label, rpcImpl) => {
    const fake = supabaseDb({ rpcImpl });
    mockedGetDbClient.mockResolvedValue(fake.db as never);

    const res = await GET(request("https://app.serai.run/auth/callback?code=pkce-code&next=%2Fagents"));

    expect(fake.rpc).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledWith(
      "[serai] auth callback invite reconciliation failed",
      expect.anything()
    );
    expect(res.headers.get("location")).toBe("https://app.serai.run/agents");
  });

  it("does not reconcile pending invites when the code exchange fails", async () => {
    const fake = supabaseDb({ exchangeError: { message: "invalid code" } });
    mockedGetDbClient.mockResolvedValue(fake.db as never);

    const res = await GET(request("https://app.serai.run/auth/callback?code=bad-code&next=%2Fagents"));

    expect(fake.rpc).not.toHaveBeenCalled();
    expect(res.headers.get("location")).toBe("https://app.serai.run/login?error=invalid%20code");
  });

  it("does not reconcile pending invites in demo mode and preserves the passthrough redirect", async () => {
    mockedGetDbClient.mockResolvedValue({ kind: "demo", reason: "explicit-demo" } as never);

    const res = await GET(request("https://app.serai.run/auth/callback?code=pkce-code&next=%2Fagents"));

    expect(res.headers.get("location")).toBe("https://app.serai.run/agents");
  });
});

// The security half of the pre-launch gate. Magic-link signup still MINTS the Supabase user
// (shouldCreateUser stays true so an allowlisted teammate needs no pre-provisioning), so this
// callback is what makes that user worthless to a stranger.
describe("auth callback route closed-beta gate", () => {
  function gatedDb(email: string | null) {
    const exchangeCodeForSession = vi.fn(async () => ({ data: { session: {} }, error: null }));
    const verifyOtp = vi.fn(async () => ({ data: { session: {} }, error: null }));
    const getUser = vi.fn(async () => ({
      data: { user: email ? { id: "user_1", email, user_metadata: {} } : null },
      error: null
    }));
    const signOut = vi.fn(async () => ({ error: null }));
    const rpc = vi.fn(async () => ({ data: 1, error: null }));
    return {
      db: {
        kind: "supabase",
        url: "https://example.supabase.co",
        client: { auth: { exchangeCodeForSession, verifyOtp, getUser, signOut }, rpc }
      },
      getUser,
      signOut,
      rpc
    };
  }

  beforeEach(() => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    process.env.SERAI_ACCESS_MODE = "closed";
    process.env.SERAI_ACCESS_ALLOWLIST = "operator@serai.run";
  });

  afterEach(() => {
    vi.restoreAllMocks();
    delete process.env.SERAI_ACCESS_MODE;
    delete process.env.SERAI_ACCESS_ALLOWLIST;
  });

  it("revokes the session and bounces a non-allowlisted magic-link user", async () => {
    const fake = gatedDb("stranger@example.com");
    mockedGetDbClient.mockResolvedValue(fake.db as never);

    const res = await GET(request("https://app.serai.run/auth/callback?code=pkce-code&next=%2Fagents"));

    expect(fake.signOut).toHaveBeenCalledTimes(1);
    // Never reconcile an invite for an account we are about to revoke.
    expect(fake.rpc).not.toHaveBeenCalled();
    expect(res.headers.get("location")).toContain("/login?error=");
    expect(decodeURIComponent(res.headers.get("location") ?? "")).toContain("private beta");
  });

  it("revokes a non-allowlisted OTP verification too, not just the PKCE path", async () => {
    const fake = gatedDb("stranger@example.com");
    mockedGetDbClient.mockResolvedValue(fake.db as never);

    const res = await GET(
      request("https://app.serai.run/auth/callback?token_hash=abc&type=magiclink&next=%2Fagents")
    );

    expect(fake.signOut).toHaveBeenCalledTimes(1);
    expect(fake.rpc).not.toHaveBeenCalled();
    expect(res.headers.get("location")).toContain("/login?error=");
  });

  it("lets an allowlisted operator straight through to the hub", async () => {
    const fake = gatedDb("Operator@Serai.RUN");
    mockedGetDbClient.mockResolvedValue(fake.db as never);

    const res = await GET(request("https://app.serai.run/auth/callback?code=pkce-code&next=%2Fagents"));

    expect(fake.signOut).not.toHaveBeenCalled();
    expect(fake.rpc).toHaveBeenCalledWith("reconcile_my_pending_invites");
    expect(res.headers.get("location")).toBe("https://app.serai.run/agents");
  });

  it("denies a session that carries no email at all", async () => {
    const fake = gatedDb(null);
    mockedGetDbClient.mockResolvedValue(fake.db as never);

    const res = await GET(request("https://app.serai.run/auth/callback?code=pkce-code&next=%2Fagents"));

    expect(fake.signOut).toHaveBeenCalledTimes(1);
    expect(res.headers.get("location")).toContain("/login?error=");
  });

  it("denies everyone when closed with an empty allowlist rather than failing open", async () => {
    delete process.env.SERAI_ACCESS_ALLOWLIST;
    const fake = gatedDb("operator@serai.run");
    mockedGetDbClient.mockResolvedValue(fake.db as never);

    const res = await GET(request("https://app.serai.run/auth/callback?code=pkce-code&next=%2Fagents"));

    expect(fake.signOut).toHaveBeenCalledTimes(1);
    expect(res.headers.get("location")).toContain("/login?error=");
  });

  it("still lands the user when signOut itself fails — the other gates re-check anyway", async () => {
    const fake = gatedDb("stranger@example.com");
    fake.signOut.mockRejectedValueOnce(new Error("network"));
    mockedGetDbClient.mockResolvedValue(fake.db as never);

    const res = await GET(request("https://app.serai.run/auth/callback?code=pkce-code&next=%2Fagents"));

    expect(res.headers.get("location")).toContain("/login?error=");
    expect(fake.rpc).not.toHaveBeenCalled();
  });
});
