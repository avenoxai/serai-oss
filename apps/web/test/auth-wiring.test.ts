import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";

// Source-shape contracts for the auth wiring that cannot be exercised without a real browser /
// Supabase backend. These pin the security- and behavior-critical edges so a refactor that drops
// one of them fails loudly. (Same approach as skills-client.test.ts.)

const appRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = resolve(appRoot, "../..");

async function read(relativeToAppRoot: string): Promise<string> {
  return readFile(resolve(appRoot, relativeToAppRoot), "utf8");
}

describe("auth callback route", () => {
  let src = "";
  beforeAll(async () => {
    src = await read("app/auth/callback/route.ts");
  });

  it("handles both the OAuth/PKCE code flow and the email token_hash flow", () => {
    expect(src).toContain("exchangeCodeForSession");
    expect(src).toContain("verifyOtp");
  });

  it("sanitizes the post-login next target (open-redirect guard)", () => {
    expect(src).toContain("sanitizeNextPath");
  });

  it("fails closed onto /login instead of 500-ing on any error", () => {
    expect(src).toContain("LOGIN_PATH");
    expect(src).toMatch(/error=\$\{encodeURIComponent/);
  });

  it("only verifies accepted email OTP types", () => {
    expect(src).toContain("isAcceptedEmailOtpType");
  });
});

describe("signout route", () => {
  let src = "";
  beforeAll(async () => {
    src = await read("app/auth/signout/route.ts");
  });

  it("is POST-only and actually clears the session", () => {
    expect(src).toMatch(/export async function POST/);
    expect(src).not.toMatch(/export async function GET/);
    expect(src).toContain("auth.signOut()");
  });

  it("redirects home with a 303 so POST flips to GET", () => {
    expect(src).toContain("status: 303");
  });
});

describe("login form", () => {
  let src = "";
  beforeAll(async () => {
    src = await read("components/auth/login-form.tsx");
  });

  it("wires all three sign-in methods", () => {
    expect(src).toContain("signInWithOAuth");
    expect(src).toContain("signInWithOtp");
  });

  it("routes every method back through /auth/callback carrying the next param", () => {
    expect(src).toContain("/auth/callback?next=");
    expect(src).toContain("browserSafeOrigin");
    expect(src).toContain("NEXT_PUBLIC_APP_URL");
  });

  it("creates the user on first magic-link sign-in (open self-serve)", () => {
    expect(src).toContain("shouldCreateUser: true");
    expect(src).toContain("emailRedirectTo");
  });

  it("validates the email locally before calling Supabase", () => {
    expect(src).toContain("isValidEmail");
  });

  it("env-gates which OAuth buttons render (no dead unconfigured buttons)", () => {
    expect(src).toContain("parseEnabledProviders");
    expect(src).toContain("process.env.NEXT_PUBLIC_AUTH_PROVIDERS");
  });
});

describe("supabase auth wiring script", () => {
  let src = "";
  beforeAll(async () => {
    src = await readFile(resolve(repoRoot, "scripts/wire-supabase-auth.sh"), "utf8");
  });

  it("pushes GitHub provider + Resend SMTP config to the Management API", () => {
    expect(src).toContain("external_github_secret");
    expect(src).toContain("smtp.resend.com");
    expect(src).toContain("/config/auth");
  });

  it("reads every secret from the environment and bakes none in (committed file)", () => {
    expect(src).toContain("SUPABASE_ACCESS_TOKEN");
    expect(src).not.toMatch(/re_[A-Za-z0-9]{20,}/);
    expect(src).not.toContain("Ov23li");
  });
});

describe("middleware gate", () => {
  let src = "";
  beforeAll(async () => {
    src = await read("middleware.ts");
  });

  it("decides access through the pure, tested helpers", () => {
    expect(src).toContain("decideAuthAccess");
    expect(src).toContain("requestRendersHub");
  });

  it("still refreshes the session: local getClaims on gate paths, getSession on passthrough", () => {
    // getClaims() verifies the JWT locally (JWKS-cached) and refreshes via its internal
    // getSession(); the non-gate branch refreshes explicitly. The per-navigation GoTrue
    // getUser() round-trip must NOT come back — it was the middleware's nav-latency cost.
    expect(src).toContain("supabase.auth.getClaims()");
    expect(src).toContain("supabase.auth.getSession()");
    expect(src).not.toContain("supabase.auth.getUser()");
  });

  it("carries refreshed cookies onto a gate redirect so the session is not dropped", () => {
    expect(src).toMatch(/redirect\.cookies\.set/);
  });

  it("includes the request search string in nextPath while auth-routing strips claim codes", () => {
    // Ordinary query-driven post-login intent should reach the user after sign-in, but
    // one-time agent claim codes must be scrubbed by sanitizeNextPath before they are copied
    // into a redirect URL.
    expect(src).toMatch(/nextUrl\.search/);
  });
});

describe("self-serve provisioning migration", () => {
  let src = "";
  beforeAll(async () => {
    src = await readFile(
      resolve(repoRoot, "supabase/migrations/20260524000100_auth_self_serve_provisioning.sql"),
      "utf8"
    );
  });

  it("fires after every new auth user", () => {
    expect(src).toContain("after insert on auth.users");
    expect(src).toContain("execute function public.handle_new_user()");
  });

  it("grants the new user an ACTIVE OWNER seat in their own workspace", () => {
    expect(src).toContain("insert into public.workspaces");
    expect(src).toMatch(/insert into public\.workspace_members[\s\S]*'owner'[\s\S]*'active'/);
  });

  it("is idempotent and fail-open so it never blocks authentication", () => {
    expect(src).toContain("if exists (select 1 from public.workspaces where owner_id = new.id)");
    expect(src).toContain("raise warning");
  });

  it("runs with elevated privileges to bypass RLS during provisioning", () => {
    expect(src).toContain("security definer");
    expect(src).toContain("set search_path = public");
  });
});
