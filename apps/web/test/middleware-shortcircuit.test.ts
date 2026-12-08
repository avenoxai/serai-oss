import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

// Runtime test for the middleware short-circuit:
//  - the marketing apex short-circuits BEFORE any Supabase work (no client, no cookies)
//    and marks HTML with a short deployment-tagged edge cache,
//  - the session check is lazy AND local: only gate-relevant requests (hub pages + /login)
//    check the session, via getClaims() — local JWT verification against the process-cached
//    JWKS, never the per-navigation GoTrue getUser() network round-trip; passthrough hub
//    paths just refresh via getSession(),
//  - the hub still gates a logged-out visitor to /login.
//
// We stub @supabase/ssr + data-source so no network/env is needed and we can spy on
// exactly which auth call (if any) each request triggers.
const h = vi.hoisted(() => {
  type DataSourceFixture = { kind: "supabase"; url: string } | { kind: "demo" };
  const getUser = vi.fn(async () => ({ data: { user: null }, error: null }));
  const getClaims = vi.fn(async () => ({ data: null as { claims: Record<string, unknown> } | null, error: null }));
  const getSession = vi.fn(async () => ({ data: { session: null }, error: null }));
  const createServerClient = vi.fn(() => ({ auth: { getUser, getClaims, getSession } }));
  const detectDataSource = vi.fn<() => DataSourceFixture>(() => ({ kind: "supabase", url: "https://demo.supabase.co" }));
  return { getUser, getClaims, getSession, createServerClient, detectDataSource };
});

vi.mock("@supabase/ssr", () => ({ createServerClient: h.createServerClient }));
vi.mock("@/lib/data-source", async () => ({ ...await vi.importActual("../lib/data-source"), detectDataSource: h.detectDataSource }));

import { config, middleware } from "@/middleware";

function req(url: string, host: string): NextRequest {
  return new NextRequest(new URL(url), { headers: { host } });
}

describe("middleware marketing-apex short-circuit", () => {
  beforeAll(() => {
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "anon_FAKE_TEST_KEY_xxxxxxxxxxxxxxxxxxxx";
    // Short-circuit + auth-gate behavior is defined for the OPEN product. While closed, every
    // one of these paths is replaced by the waitlist rewrite — pinned in middleware-access-gate.
    process.env.SERAI_ACCESS_MODE = "open";
  });
  afterAll(() => {
    delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    delete process.env.SERAI_ACCESS_MODE;
  });
  beforeEach(() => {
    h.createServerClient.mockClear();
    h.getUser.mockClear();
    h.getClaims.mockClear();
    h.getSession.mockClear();
    h.getClaims.mockResolvedValue({ data: null, error: null });
  });

  it("serves the marketing apex without constructing a Supabase client or hitting GoTrue", async () => {
    const res = await middleware(req("https://serai.run/", "serai.run"));
    expect(h.createServerClient).not.toHaveBeenCalled();
    expect(h.getUser).not.toHaveBeenCalled();
    expect(h.getClaims).not.toHaveBeenCalled();
    expect(h.getSession).not.toHaveBeenCalled();
    // Passthrough, not a redirect.
    expect(res.headers.get("location")).toBeNull();
    expect(res.headers.get("cache-control")).toBe("public, max-age=0, s-maxage=300, stale-while-revalidate=3600");
    expect(res.headers.get("cdn-cache-control")).toBe("public, max-age=0, s-maxage=300, stale-while-revalidate=3600");
    expect(res.headers.get("cache-tag")).toBe("serai-marketing-html-local");
    expect(res.headers.get("x-serai-marketing-deployment")).toBe("local");
  });

  it("serves a marketing apex sub-route the same way (no auth round-trip)", async () => {
    await middleware(req("https://serai.run/manifesto", "serai.run"));
    expect(h.createServerClient).not.toHaveBeenCalled();
    expect(h.getUser).not.toHaveBeenCalled();
    expect(h.getClaims).not.toHaveBeenCalled();
  });

  it("preserves app.localhost when rewriting hub pages into the physical /app tree", async () => {
    vi.stubEnv("NODE_ENV", "development");
    h.detectDataSource.mockReturnValueOnce({ kind: "demo" });
    const res = await middleware(req("http://localhost:3092/activity", "app.localhost:3092"));
    expect(res.headers.get("x-middleware-rewrite")).toBe("http://app.localhost:3092/app/activity");
    expect(res.headers.get("location")).toBeNull();
  });

  // Regression for the prod outage: behind the Cloudflare tunnel (cf-ray present) the
  // hub-host rewrite must stay SAME-ORIGIN as the internal nextUrl (which carries the
  // :3091 listen port). The dev-only host fixup re-pinned the PUBLIC origin
  // (https://app.serai.run, no port); the WHATWG host setter kept the stale :3091,
  // producing https://app.serai.run:3091 — a cross-origin target Next proxies to an
  // address the tunnel never exposes (ETIMEDOUT → 500 on every hub page). The rewrite
  // must never carry the public host:port and must remain an internal same-origin rewrite.
  it("keeps the production tunnel hub rewrite same-origin (never proxies app.serai.run:3091)", async () => {
    h.detectDataSource.mockReturnValueOnce({ kind: "demo" });
    const request = new NextRequest(new URL("http://app.localhost:3091/command-center"), {
      headers: {
        host: "app.serai.run",
        "cf-ray": "0000000000000001-XXX",
        "x-forwarded-host": "app.serai.run",
        "x-forwarded-proto": "https"
      }
    });
    const res = await middleware(request);
    const rewrite = res.headers.get("x-middleware-rewrite") ?? "";
    expect(rewrite).not.toContain("app.serai.run:3091");
    // Same-origin as the inbound internal nextUrl → Next rewrites in-process, no proxy hop.
    expect(new URL(rewrite).host).toBe("app.localhost:3091");
    expect(new URL(rewrite).pathname).toBe("/app/command-center");
    expect(res.headers.get("location")).toBeNull();
  });

  it("gates a logged-out hub request to /login via local getClaims — never a getUser round-trip", async () => {
    const res = await middleware(req("https://app.serai.run/agents", "app.serai.run"));
    expect(h.createServerClient).toHaveBeenCalledTimes(1);
    expect(h.getClaims).toHaveBeenCalledTimes(1);
    expect(h.getUser).not.toHaveBeenCalled();
    expect(res.status).toBe(307);
    const location = res.headers.get("location") ?? "";
    expect(location).toContain("/login");
    expect(location).toContain("next=");
  });

  it("lets a verified session through to the hub without redirecting", async () => {
    h.getClaims.mockResolvedValue({
      data: { claims: { sub: "user-1", exp: 4102444800 } },
      error: null
    });
    const res = await middleware(req("https://app.serai.run/agents", "app.serai.run"));
    expect(h.getClaims).toHaveBeenCalledTimes(1);
    expect(h.getUser).not.toHaveBeenCalled();
    expect(res.headers.get("location")).toBeNull();
  });

  it("refreshes a hub passthrough (/auth/*) via getSession WITHOUT a session-verification call", async () => {
    await middleware(req("https://app.serai.run/auth/callback", "app.serai.run"));
    expect(h.createServerClient).toHaveBeenCalledTimes(1);
    expect(h.getUser).not.toHaveBeenCalled();
    expect(h.getClaims).not.toHaveBeenCalled();
    expect(h.getSession).toHaveBeenCalledTimes(1);
  });

  it("checks the session on /login via getClaims so an authed visitor can be bounced to the hub", async () => {
    await middleware(req("https://app.serai.run/login", "app.serai.run"));
    expect(h.getClaims).toHaveBeenCalledTimes(1);
    expect(h.getUser).not.toHaveBeenCalled();
    expect(h.getSession).not.toHaveBeenCalled();
  });
});

// MARKETING_DEPLOYMENT_ID / MARKETING_CACHE_TAG are computed at module load
// (middleware.ts:10-16), so the statically-imported `middleware` above is forever
// keyed to the 'local' fallback — setting the env before invoking it does nothing.
// To exercise the deployment-id keying AND the sanitizer regex (middleware.ts:15),
// this block sets a non-local id with special chars, resets the module registry,
// re-applies the mocks inside the isolated scope, and dynamically re-imports the
// middleware so the consts recompute against the new env.
describe("middleware marketing-apex cache-tag keying + sanitization", () => {
  const PRIOR_DEPLOYMENT_ID = process.env.NEXT_PUBLIC_SERAI_DEPLOYMENT_ID;
  const PRIOR_SERVER_DEPLOYMENT_ID = process.env.SERAI_DEPLOYMENT_ID;
  const PRIOR_CF_COMMIT_SHA = process.env.CF_PAGES_COMMIT_SHA;
  const PRIOR_SERAI_COMMIT = process.env.SERAI_COMMIT;

  beforeAll(() => {
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "anon_FAKE_TEST_KEY_xxxxxxxxxxxxxxxxxxxx";
    // Short-circuit + auth-gate behavior is defined for the OPEN product. While closed, every
    // one of these paths is replaced by the waitlist rewrite — pinned in middleware-access-gate.
    process.env.SERAI_ACCESS_MODE = "open";
  });
  afterAll(() => {
    delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    delete process.env.SERAI_ACCESS_MODE;
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    if (PRIOR_DEPLOYMENT_ID === undefined) {
      delete process.env.NEXT_PUBLIC_SERAI_DEPLOYMENT_ID;
    } else {
      process.env.NEXT_PUBLIC_SERAI_DEPLOYMENT_ID = PRIOR_DEPLOYMENT_ID;
    }
    for (const [key, value] of [
      ["SERAI_DEPLOYMENT_ID", PRIOR_SERVER_DEPLOYMENT_ID],
      ["CF_PAGES_COMMIT_SHA", PRIOR_CF_COMMIT_SHA],
      ["SERAI_COMMIT", PRIOR_SERAI_COMMIT]
    ] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    vi.resetModules();
  });

  it("keys the cache-tag by the deployment id and sanitizes special chars (slash, space → '-')", async () => {
    // A non-local id with chars the sanitizer must strip: '/' and ' ' → '-'.
    process.env.NEXT_PUBLIC_SERAI_DEPLOYMENT_ID = "abc/123 def";
    vi.resetModules();
    // Module registry was reset: re-apply the mocks the re-imported middleware needs.
    vi.doMock("@supabase/ssr", () => ({ createServerClient: h.createServerClient }));
    vi.doMock("@/lib/data-source", async () => ({ ...await vi.importActual("../lib/data-source"), detectDataSource: h.detectDataSource }));
    const { middleware: freshMiddleware } = await import("@/middleware");

    const res = await freshMiddleware(req("https://serai.run/", "serai.run"));
    // Passthrough, not a redirect — same short-circuit as the 'local' case.
    expect(res.headers.get("location")).toBeNull();
    expect(res.headers.get("cache-tag")).toBe("serai-marketing-html-abc-123-def");
    expect(res.headers.get("x-serai-marketing-deployment")).toBe("abc-123-def");
  });

  it("uses the runtime deploy commit for cache tags when no dedicated deployment id is set", async () => {
    delete process.env.NEXT_PUBLIC_SERAI_DEPLOYMENT_ID;
    delete process.env.SERAI_DEPLOYMENT_ID;
    delete process.env.CF_PAGES_COMMIT_SHA;
    process.env.SERAI_COMMIT = "deploy/sha 456";
    vi.resetModules();
    vi.doMock("@supabase/ssr", () => ({ createServerClient: h.createServerClient }));
    vi.doMock("@/lib/data-source", async () => ({ ...await vi.importActual("../lib/data-source"), detectDataSource: h.detectDataSource }));
    const { middleware: freshMiddleware } = await import("@/middleware");

    const res = await freshMiddleware(req("https://serai.run/", "serai.run"));
    expect(res.headers.get("cache-tag")).toBe("serai-marketing-html-deploy-sha-456");
    expect(res.headers.get("x-serai-marketing-deployment")).toBe("deploy-sha-456");
  });

  it.each([
    ["a dedicated deployment id outranks the deploy commit", { SERAI_DEPLOYMENT_ID: "release-7", SERAI_COMMIT: "0123abc" }, "release-7"],
    ["the edge commit outranks the deploy commit", { CF_PAGES_COMMIT_SHA: "edge-9", SERAI_COMMIT: "0123abc" }, "edge-9"],
    ["an empty deploy commit (the compose default) still reads local", { SERAI_COMMIT: "" }, "local"],
    ["a whitespace-only deploy commit still reads local", { SERAI_COMMIT: " \t\n" }, "local"],
    ["a padded deploy commit is trimmed before it becomes the tag", { SERAI_COMMIT: " abc123 " }, "abc123"]
  ] as const)("%s", async (_name, env, expected) => {
    delete process.env.NEXT_PUBLIC_SERAI_DEPLOYMENT_ID;
    delete process.env.SERAI_DEPLOYMENT_ID;
    delete process.env.CF_PAGES_COMMIT_SHA;
    delete process.env.SERAI_COMMIT;
    Object.assign(process.env, env);
    vi.resetModules();
    vi.doMock("@supabase/ssr", () => ({ createServerClient: h.createServerClient }));
    vi.doMock("@/lib/data-source", async () => ({ ...await vi.importActual("../lib/data-source"), detectDataSource: h.detectDataSource }));
    const { middleware: freshMiddleware } = await import("@/middleware");

    const res = await freshMiddleware(req("https://serai.run/", "serai.run"));
    expect(res.headers.get("cache-tag")).toBe(`serai-marketing-html-${expected}`);
    expect(res.headers.get("x-serai-marketing-deployment")).toBe(expected);
  });
});

describe("plaintext upgrade behind the tunnel", () => {
  beforeEach(() => {
    h.createServerClient.mockClear();
    h.detectDataSource.mockClear();
    // Transport upgrade is orthogonal to the launch gate, but one case below asserts the
    // MARKETING cache policy — which only applies once the product is open. While closed the
    // apex serves the waitlist page under a deliberately shorter, SWR-free policy.
    process.env.SERAI_ACCESS_MODE = "open";
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    delete process.env.SERAI_ACCESS_MODE;
  });

  it("includes API routes in the production matcher", () => {
    expect(config.matcher).toContain("/api/:path*");
  });

  it("301s an http visitor to https, preserving path + query, before any other work", async () => {
    const request = new NextRequest(new URL("https://serai.run/some/page?utm=x"), {
      headers: { host: "serai.run", "cf-ray": "0000000000000002-XXX", "x-forwarded-proto": "http" }
    });
    const res = await middleware(request);
    expect(res.status).toBe(301);
    expect(res.headers.get("location")).toBe("https://serai.run/some/page?utm=x");
    // The upgrade happens before host routing and the Supabase session machinery.
    expect(h.createServerClient).not.toHaveBeenCalled();
  });

  it("also upgrades the hub host", async () => {
    const request = new NextRequest(new URL("https://app.serai.run/login"), {
      headers: { host: "app.serai.run", "cf-ray": "0000000000000002-XXX", "x-forwarded-proto": "http" }
    });
    const res = await middleware(request);
    expect(res.status).toBe(301);
    expect(res.headers.get("location")).toBe("https://app.serai.run/login");
  });

  it("upgrades owner API traffic before bearer auth or Supabase work", async () => {
    const request = new NextRequest(new URL("https://app.serai.run/api/owner/v1/workspaces?limit=5"), {
      headers: {
        host: "app.serai.run",
        "cf-ray": "0000000000000002-XXX",
        "x-forwarded-proto": "http",
        authorization: "Bearer serai_pat_FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"
      }
    });

    const res = await middleware(request);

    expect(res.status).toBe(301);
    expect(res.headers.get("location")).toBe("https://app.serai.run/api/owner/v1/workspaces?limit=5");
    expect(h.detectDataSource).not.toHaveBeenCalled();
    expect(h.createServerClient).not.toHaveBeenCalled();
  });

  it("fast-passes HTTPS API traffic without page routing or session work", async () => {
    const request = new NextRequest(new URL("https://app.serai.run/api/owner/v1/workspaces"), {
      headers: {
        host: "app.serai.run",
        "cf-ray": "0000000000000002-XXX",
        "x-forwarded-proto": "https",
        authorization: "Bearer serai_pat_FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"
      }
    });

    const res = await middleware(request);

    expect(res.status).toBe(200);
    expect(res.headers.get("location")).toBeNull();
    expect(res.headers.get("x-middleware-rewrite")).toBeNull();
    expect(h.detectDataSource).not.toHaveBeenCalled();
    expect(h.createServerClient).not.toHaveBeenCalled();
  });

  it("leaves local dev http alone (no tunnel marker)", async () => {
    const request = new NextRequest(new URL("https://serai.run/"), {
      headers: { host: "serai.run", "x-forwarded-proto": "http" }
    });
    const res = await middleware(request);
    // Falls through to the normal marketing short-circuit instead of redirecting.
    expect(res.status).toBe(200);
    expect(res.headers.get("location")).toBeNull();
    expect(res.headers.get("cache-control")).toContain("s-maxage=300");
  });

  it("does not redirect https visitors", async () => {
    const request = new NextRequest(new URL("https://serai.run/"), {
      headers: { host: "serai.run", "cf-ray": "0000000000000002-XXX", "x-forwarded-proto": "https" }
    });
    const res = await middleware(request);
    expect(res.headers.get("location")).toBeNull();
  });
});
