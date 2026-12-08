import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

// Runtime test for the pre-launch access gate in middleware:
//  - while SERAI_ACCESS_MODE is closed, BOTH hosts serve /coming-soon,
//  - the hub subdomain lets an allowlisted session through and gates everyone else —
//    including an already-existing account that is not on the list,
//  - /login and /auth/* stay reachable so an allowlisted operator is never locked out,
//  - flipping the flag to open restores normal routing.
//
// Same stubbing strategy as middleware-shortcircuit: fake @supabase/ssr + data-source so no
// network or env is needed and the claims payload is fully controllable.
const h = vi.hoisted(() => {
  type DataSourceFixture = { kind: "supabase"; url: string } | { kind: "demo" };
  const getUser = vi.fn(async () => ({ data: { user: null }, error: null }));
  const getClaims = vi.fn(async () => ({ data: null as { claims: Record<string, unknown> } | null, error: null }));
  const getSession = vi.fn(async () => ({ data: { session: null }, error: null }));
  const createServerClient = vi.fn(() => ({ auth: { getUser, getClaims, getSession } }));
  const detectDataSource = vi.fn<() => DataSourceFixture>(() => ({
    kind: "supabase",
    url: "https://demo.supabase.co"
  }));
  return { getUser, getClaims, getSession, createServerClient, detectDataSource };
});

vi.mock("@supabase/ssr", () => ({ createServerClient: h.createServerClient }));
vi.mock("@/lib/data-source", async () => ({ ...await vi.importActual("../lib/data-source"), detectDataSource: h.detectDataSource }));

import { middleware } from "@/middleware";

const OPERATOR = "operator@serai.run";

function req(url: string, host: string): NextRequest {
  return new NextRequest(new URL(url), { headers: { host } });
}

function signedInAs(email: string) {
  h.getClaims.mockResolvedValue({ data: { claims: { sub: "user_1", email } }, error: null });
}

function rewriteTarget(res: Response): string | null {
  const raw = res.headers.get("x-middleware-rewrite");
  return raw ? new URL(raw).pathname : null;
}

describe("middleware pre-launch access gate", () => {
  beforeEach(() => {
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "anon_FAKE_TEST_KEY_xxxxxxxxxxxxxxxxxxxx";
    process.env.SERAI_ACCESS_MODE = "closed";
    process.env.SERAI_ACCESS_ALLOWLIST = OPERATOR;
    h.createServerClient.mockClear();
    h.getClaims.mockClear();
    h.getSession.mockClear();
    h.getClaims.mockResolvedValue({ data: null, error: null });
    h.detectDataSource.mockReturnValue({ kind: "supabase", url: "https://demo.supabase.co" });
  });

  afterEach(() => {
    delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    delete process.env.SERAI_ACCESS_MODE;
    delete process.env.SERAI_ACCESS_ALLOWLIST;
  });

  describe("marketing apex", () => {
    it("serves the waitlist instead of the landing", async () => {
      const res = await middleware(req("https://serai.run/", "serai.run"));
      expect(rewriteTarget(res)).toBe("/coming-soon");
      expect(res.headers.get("location")).toBeNull();
    });

    it("gates every apex sub-route, not just the root", async () => {
      const res = await middleware(req("https://serai.run/manifesto", "serai.run"));
      expect(rewriteTarget(res)).toBe("/coming-soon");
    });

    it("decides without constructing a Supabase client or touching GoTrue", async () => {
      await middleware(req("https://serai.run/", "serai.run"));
      expect(h.createServerClient).not.toHaveBeenCalled();
      expect(h.getClaims).not.toHaveBeenCalled();
      expect(h.getSession).not.toHaveBeenCalled();
    });

    it("caches the waitlist page briefly and never with stale-while-revalidate", async () => {
      // Regression: the gated response first shipped with the MARKETING policy
      // (stale-while-revalidate=3600). Observed live on 2026-07-25 — the apex served a
      // 25-minute-stale landing page after deploy (age=1509, cf-cache-status HIT). The same
      // window applied in reverse would keep serving the waitlist page for up to an hour
      // AFTER the launch flip. Short shared TTL, no SWR.
      const res = await middleware(req("https://serai.run/", "serai.run"));
      const cacheControl = res.headers.get("cache-control");
      expect(cacheControl).toBe("public, max-age=0, s-maxage=60");
      expect(cacheControl).not.toContain("stale-while-revalidate");
      expect(res.headers.get("cdn-cache-control")).toBe("public, max-age=0, s-maxage=60");
      expect(res.headers.get("cache-tag")).toBe("serai-marketing-html-local");
    });

    it("does not hand the gated page the long marketing stale window", async () => {
      const gated = await middleware(req("https://serai.run/", "serai.run"));
      process.env.SERAI_ACCESS_MODE = "open";
      const open = await middleware(req("https://serai.run/", "serai.run"));
      // The open landing keeps the long-lived marketing policy; the gate must not.
      expect(open.headers.get("cache-control")).toContain("stale-while-revalidate=3600");
      expect(gated.headers.get("cache-control")).not.toContain("stale-while-revalidate");
    });

    it("does not loop the coming-soon page through itself", async () => {
      const res = await middleware(req("https://serai.run/coming-soon", "serai.run"));
      expect(rewriteTarget(res)).toBeNull();
      expect(res.headers.get("location")).toBeNull();
    });
  });

  describe("hub subdomain", () => {
    it("shows an anonymous visitor the waitlist rather than advertising /login", async () => {
      const res = await middleware(req("https://app.serai.run/agents", "app.serai.run"));
      expect(rewriteTarget(res)).toBe("/coming-soon");
      // Explicitly NOT the 307 → /login the open product would emit.
      expect(res.headers.get("location")).toBeNull();
    });

    it("lets an allowlisted session reach the hub tree", async () => {
      signedInAs(OPERATOR);
      const res = await middleware(req("https://app.serai.run/agents", "app.serai.run"));
      expect(rewriteTarget(res)).toBe("/app/agents");
    });

    it("matches the allowlist case-insensitively", async () => {
      signedInAs("OPERATOR@Serai.RUN");
      const res = await middleware(req("https://app.serai.run/agents", "app.serai.run"));
      expect(rewriteTarget(res)).toBe("/app/agents");
    });

    it("gates a signed-in account that is not on the list", async () => {
      signedInAs("stranger@example.com");
      const res = await middleware(req("https://app.serai.run/agents", "app.serai.run"));
      expect(rewriteTarget(res)).toBe("/coming-soon");
    });

    it("gates a session whose claims carry no email", async () => {
      h.getClaims.mockResolvedValue({ data: { claims: { sub: "user_1" } }, error: null });
      const res = await middleware(req("https://app.serai.run/agents", "app.serai.run"));
      expect(rewriteTarget(res)).toBe("/coming-soon");
    });

    it("gates the subdomain root too", async () => {
      const res = await middleware(req("https://app.serai.run/", "app.serai.run"));
      expect(rewriteTarget(res)).toBe("/coming-soon");
    });

    it("keeps /login reachable so an allowlisted operator can still sign in", async () => {
      const res = await middleware(req("https://app.serai.run/login", "app.serai.run"));
      expect(rewriteTarget(res)).toBeNull();
      expect(res.headers.get("location")).toBeNull();
    });

    it("keeps the auth callback reachable", async () => {
      const res = await middleware(req("https://app.serai.run/auth/callback?code=x", "app.serai.run"));
      expect(rewriteTarget(res)).toBeNull();
      expect(res.headers.get("location")).toBeNull();
    });

    it("gates the hub when there is no auth backend to check an allowlist against", async () => {
      h.detectDataSource.mockReturnValue({ kind: "demo" });
      const res = await middleware(req("https://app.serai.run/agents", "app.serai.run"));
      expect(rewriteTarget(res)).toBe("/coming-soon");
    });
  });

  describe("public architecture page", () => {
    const MARKETING_POLICY = "public, max-age=0, s-maxage=300, stale-while-revalidate=3600";
    const GATED_POLICY = "public, max-age=0, s-maxage=60";

    it("renders on the apex while closed instead of the waitlist", async () => {
      const res = await middleware(req("https://serai.run/architecture", "serai.run"));
      // A rewrite to the allowlisted constant, never the waitlist and never a raw passthrough.
      expect(rewriteTarget(res)).toBe("/architecture");
      expect(res.headers.get("location")).toBeNull();
      expect(res.status).toBe(200);
    });

    it.each([
      "https://serai.run/foo/../architecture",
      "https://serai.run/foo/%2e%2e/architecture",
      "https://serai.run/./architecture"
    ])("renders only the approved route for the dot-segment form %s", async (url) => {
      // Middleware sees the normalized path; Next routes the raw one. Rewriting to the constant
      // means the exemption can only ever render /architecture, whatever the raw path names.
      const res = await middleware(req(url, "serai.run"));
      expect(rewriteTarget(res)).toBe("/architecture");
      expect(res.headers.get("cache-control")).toBe(MARKETING_POLICY);
    });

    it("keeps the query on the in-place rewrite", async () => {
      const res = await middleware(req("https://serai.run/architecture?lang=tr&node=cli", "serai.run"));
      const raw = res.headers.get("x-middleware-rewrite");
      expect(raw ? new URL(raw).search : null).toBe("?lang=tr&node=cli");
    });

    it("takes the marketing HTML cache policy, not the short gated one", async () => {
      const res = await middleware(req("https://serai.run/architecture", "serai.run"));
      expect(res.headers.get("cache-control")).toBe(MARKETING_POLICY);
      expect(res.headers.get("cdn-cache-control")).toBe(MARKETING_POLICY);
      expect(res.headers.get("cache-tag")).toBe("serai-marketing-html-local");
    });

    it("decides without a Supabase client or any auth call", async () => {
      await middleware(req("https://serai.run/architecture?lang=tr", "serai.run"));
      expect(h.createServerClient).not.toHaveBeenCalled();
      expect(h.getClaims).not.toHaveBeenCalled();
      expect(h.getSession).not.toHaveBeenCalled();
    });

    it.each(["/architecture/anything-else", "/architecturex", "/Architecture", "/", "/other"])(
      "keeps %s on the waitlist with the gated cache policy",
      async (pathname) => {
        const res = await middleware(req(`https://serai.run${pathname}`, "serai.run"));
        expect(rewriteTarget(res)).toBe("/coming-soon");
        expect(res.headers.get("cache-control")).toBe(GATED_POLICY);
      }
    );

    it("sends the hub host's /architecture to the apex page, keeping deep-link params", async () => {
      const res = await middleware(req("https://app.serai.run/architecture?flow=A&lang=tr", "app.serai.run"));
      expect(res.status).toBe(307);
      expect(res.headers.get("location")).toBe("https://serai.run/architecture?lang=tr&flow=A");
      expect(rewriteTarget(res)).toBeNull();
    });

    it("redirects from the hub host without consulting a session", async () => {
      await middleware(req("https://app.serai.run/architecture", "app.serai.run"));
      expect(h.createServerClient).not.toHaveBeenCalled();
      expect(h.getClaims).not.toHaveBeenCalled();
    });

    it("drops every query parameter except lang/node/flow on the hand-off", async () => {
      const res = await middleware(
        req("https://app.serai.run/architecture?code=CLAIM-SECRET&node=cli&next=%2Fagents", "app.serai.run")
      );
      expect(res.headers.get("location")).toBe("https://serai.run/architecture?node=cli");
    });

    describe("under next dev", () => {
      beforeEach(() => {
        vi.stubEnv("NODE_ENV", "development");
      });
      afterEach(() => {
        vi.unstubAllEnvs();
      });

      it("maps a local hub host onto the local apex", async () => {
        const res = await middleware(req("http://app.localhost:3417/architecture", "app.localhost:3417"));
        expect(res.headers.get("location")).toBe("http://localhost:3417/architecture");
      });

      it("serves the page in place when a redirect would loop on the dev server", async () => {
        // `next dev` hands middleware a request URL on its own origin (localhost:<port>) while the
        // browser sits on app.localhost:<port>; a Location back to localhost:<port> would be made
        // relative by Next and bounce straight back to the hub host.
        const res = await middleware(req("http://localhost:3417/architecture?lang=tr", "app.localhost:3417"));
        expect(res.headers.get("location")).toBeNull();
        expect(rewriteTarget(res)).toBe("/architecture");
        expect(h.getClaims).not.toHaveBeenCalled();
      });
    });

    describe("outside next dev", () => {
      // The review's two repros: behind the tunnel over https, and plain http without cf-ray,
      // each against a production server whose own origin is loopback.
      it.each([
        ["app:<port> behind the tunnel", "https://localhost:3418", { "x-forwarded-host": "app:3418", "x-forwarded-proto": "https", "cf-ray": "x" }],
        ["app:<port> over http", "http://localhost:3418", { "x-forwarded-host": "app:3418", "x-forwarded-proto": "http" }],
        ["app.localhost:<port> over http", "http://localhost:3418", { "x-forwarded-host": "app.localhost:3418", "x-forwarded-proto": "http" }]
      ])("still redirects when a request forges %s", async (_label, origin, headers) => {
        const request = new NextRequest(new URL(`${origin}/architecture?flow=A`), { headers: { host: "app.serai.run", ...headers } });
        const res = await middleware(request);
        expect(res.status).toBe(307);
        // Never served in place, and never pointed at a loopback address.
        expect(rewriteTarget(res)).toBeNull();
        expect(res.headers.get("location")).toBe("https://serai.run/architecture?flow=A");
      });

      it("redirects a plain local hub host to production rather than to localhost", async () => {
        const res = await middleware(req("http://app.localhost:3417/architecture", "app.localhost:3417"));
        expect(res.headers.get("location")).toBe("https://serai.run/architecture");
      });
    });

    it.each(["/architecture/anything-else", "/architecturex"])(
      "does not redirect the hub-host lookalike %s (it stays gated)",
      async (pathname) => {
        const res = await middleware(req(`https://app.serai.run${pathname}`, "app.serai.run"));
        expect(res.headers.get("location")).toBeNull();
        expect(rewriteTarget(res)).toBe("/coming-soon");
      }
    );

    describe("once open", () => {
      beforeEach(() => {
        process.env.SERAI_ACCESS_MODE = "open";
      });

      it("still serves the apex page with the marketing cache policy", async () => {
        const res = await middleware(req("https://serai.run/architecture", "serai.run"));
        expect(rewriteTarget(res)).toBe("/architecture");
        expect(res.headers.get("cache-control")).toBe(MARKETING_POLICY);
      });

      it("still redirects the hub host's /architecture to the apex", async () => {
        const res = await middleware(req("https://app.serai.run/architecture", "app.serai.run"));
        expect(res.status).toBe(307);
        expect(res.headers.get("location")).toBe("https://serai.run/architecture");
      });
    });
  });

  describe("empty allowlist", () => {
    it("locks out even a real session rather than failing open", async () => {
      delete process.env.SERAI_ACCESS_ALLOWLIST;
      signedInAs(OPERATOR);
      const res = await middleware(req("https://app.serai.run/agents", "app.serai.run"));
      expect(rewriteTarget(res)).toBe("/coming-soon");
    });
  });

  describe("default posture", () => {
    it("gates when SERAI_ACCESS_MODE is unset entirely", async () => {
      delete process.env.SERAI_ACCESS_MODE;
      const res = await middleware(req("https://serai.run/", "serai.run"));
      expect(rewriteTarget(res)).toBe("/coming-soon");
    });

    it.each(["opne", "true", "1", "yes", ""])("gates on the malformed value %j", async (raw) => {
      process.env.SERAI_ACCESS_MODE = raw;
      const res = await middleware(req("https://serai.run/", "serai.run"));
      expect(rewriteTarget(res)).toBe("/coming-soon");
    });
  });

  describe("flipped open", () => {
    beforeEach(() => {
      process.env.SERAI_ACCESS_MODE = "open";
    });

    it("restores the marketing landing on the apex", async () => {
      const res = await middleware(req("https://serai.run/", "serai.run"));
      expect(rewriteTarget(res)).toBeNull();
    });

    it("restores the normal /login bounce for an anonymous hub visitor", async () => {
      const res = await middleware(req("https://app.serai.run/agents", "app.serai.run"));
      expect(res.status).toBe(307);
      expect(res.headers.get("location") ?? "").toContain("/login");
    });

    it("stops consulting the allowlist at all", async () => {
      signedInAs("anyone@example.com");
      const res = await middleware(req("https://app.serai.run/agents", "app.serai.run"));
      expect(rewriteTarget(res)).toBe("/app/agents");
    });
  });
});
