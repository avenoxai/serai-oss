import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import nextConfig, { RSC_EDGE_NO_STORE_HEADERS, RSC_EDGE_NO_STORE_RULES } from "../next.config.mjs";

// RSC flight responses must never enter the edge cache under an HTML page's key (Cloudflare keys
// on the URL alone and ignores `Vary: rsc`). Middleware cannot see the signals — Next strips the
// flight headers and `_rsc` from the request it hands middleware — so the guard lives in
// next.config `headers()` rules, which match on the raw request, and uses a header middleware
// never sets (middleware headers would override a config header of the same name).

// Importing next.config.mjs runs its repo-root .env loader, which would re-inject the live
// credentials that setup-env.ts just cleared. Opt out before the (hoisted) import runs.
vi.hoisted(() => {
  process.env.SERAI_IGNORE_DOTENV = "1";
});

const h = vi.hoisted(() => ({
  createServerClient: vi.fn(() => ({
    auth: {
      getClaims: vi.fn(async () => ({ data: null, error: null })),
      getSession: vi.fn(async () => ({ data: { session: null }, error: null })),
      getUser: vi.fn(async () => ({ data: { user: null }, error: null }))
    }
  }))
}));
vi.mock("@supabase/ssr", () => ({ createServerClient: h.createServerClient }));

describe("RSC edge no-store rules", () => {
  it("covers the rsc header, the prefetch header and the _rsc query on every path", () => {
    expect(RSC_EDGE_NO_STORE_RULES.map((rule) => [rule.source, rule.has])).toEqual([
      ["/:path*", [{ type: "header", key: "rsc" }]],
      ["/:path*", [{ type: "header", key: "next-router-prefetch" }]],
      ["/:path*", [{ type: "query", key: "_rsc" }]]
    ]);
  });

  it("tells the edge not to store the response, via Cloudflare's targeted header", () => {
    expect(RSC_EDGE_NO_STORE_HEADERS).toEqual([{ key: "Cloudflare-CDN-Cache-Control", value: "no-store" }]);
    for (const rule of RSC_EDGE_NO_STORE_RULES) expect(rule.headers).toBe(RSC_EDGE_NO_STORE_HEADERS);
  });

  it("is wired into the headers() Next actually serves", async () => {
    const rules = (await nextConfig.headers?.()) ?? [];
    for (const rule of RSC_EDGE_NO_STORE_RULES) expect(rules).toContainEqual(rule);
  });

  it("uses a header name middleware never sets, so middleware cannot override it", () => {
    const middleware = readFileSync(new URL("../middleware.ts", import.meta.url), "utf8");
    expect(middleware).not.toMatch(/Cloudflare-CDN-Cache-Control/i);
  });
});

describe("apex HTML keeps its cache policies", () => {
  // The config rules only ADD a header on flight requests; the HTML policies set by middleware in
  // both apex branches (marketing and gated) are unchanged for page requests.
  async function run(url: string, mode: "open" | "closed") {
    process.env.SERAI_ACCESS_MODE = mode;
    const { middleware } = await import("@/middleware");
    try {
      return await middleware(new NextRequest(new URL(url), { headers: { host: new URL(url).host } }));
    } finally {
      delete process.env.SERAI_ACCESS_MODE;
    }
  }

  it("marketing branch: the public page keeps the marketing policy and tag", async () => {
    const res = await run("https://serai.run/architecture", "closed");
    expect(res.headers.get("cdn-cache-control")).toBe("public, max-age=0, s-maxage=300, stale-while-revalidate=3600");
    expect(res.headers.get("cache-tag")).toBe("serai-marketing-html-local");
    expect(res.headers.get("cloudflare-cdn-cache-control")).toBeNull();
  });

  it("gated branch: the waitlist keeps the short gated policy", async () => {
    const res = await run("https://serai.run/", "closed");
    expect(res.headers.get("cdn-cache-control")).toBe("public, max-age=0, s-maxage=60");
    expect(res.headers.get("cloudflare-cdn-cache-control")).toBeNull();
  });
});

describe("importing next.config stays hermetic", () => {
  // setup-env.ts clears live credentials; the config's repo-root .env loader must not put them
  // back. Only meaningful in a checkout that has a .env (main checkout, deploy clone), which is
  // exactly where a leak would let a test reach the real project.
  it.each(["SUPABASE_SERVICE_ROLE_KEY", "SUPABASE_URL", "NEXT_PUBLIC_SUPABASE_URL", "SERAI_HUB_TOKEN_SECRET"])(
    "leaves %s unset after the config import",
    (key) => {
      expect(process.env.SERAI_IGNORE_DOTENV).toBe("1");
      expect(process.env[key]).toBeUndefined();
    }
  );
});
