import { describe, expect, it } from "vitest";
import { HUB_DEFAULT_PATH, apexOriginFor, isHubHost, resolveApexHandoff, resolveHostRoute } from "../lib/host-route";

describe("isHubHost", () => {
  it.each([
    ["app.serai.run", true],
    ["app.serai.run:443", true],
    ["APP.SERAI.RUN", true],
    ["app.localhost:3000", true],
    ["app", true]
  ])("treats %s as a hub host", (host, expected) => {
    expect(isHubHost(host)).toBe(expected);
  });

  it.each([
    ["serai.run", false],
    ["serai.run:443", false],
    ["www.serai.run", false],
    ["myapp.serai.run", false],
    ["app.evil.example", false],
    ["127.0.0.1:3091", false]
  ])("treats %s as a non-hub host", (host, expected) => {
    expect(isHubHost(host)).toBe(expected);
  });

  it("returns false for null/empty host", () => {
    expect(isHubHost(null)).toBe(false);
    expect(isHubHost(undefined)).toBe(false);
    expect(isHubHost("")).toBe(false);
  });
});

describe("resolveHostRoute — hub subdomain", () => {
  const host = "app.serai.run";

  it("rewrites the root to the default hub page", () => {
    expect(resolveHostRoute(host, "/")).toEqual({
      action: "rewrite",
      pathname: HUB_DEFAULT_PATH
    });
  });

  it.each([
    ["/command-center", "/app/command-center"],
    ["/knowledge", "/app/knowledge"],
    ["/capabilities", "/app/capabilities"],
    ["/automations", "/app/automations"],
    ["/governance", "/app/governance"],
    ["/agents", "/app/agents"],
    ["/worklog", "/app/worklog"],
    ["/templates", "/app/templates"],
    ["/receipts", "/app/receipts"],
    ["/workspace/members", "/app/workspace/members"]
  ])("rewrites %s into the /app tree", (input, expected) => {
    expect(resolveHostRoute(host, input)).toEqual({ action: "rewrite", pathname: expected });
  });

  it.each([
    "/api/health",
    "/api/resources",
    "/_next/static/chunk.js",
    "/_next/data/x.json"
  ])("passes through %s untouched", (input) => {
    expect(resolveHostRoute(host, input)).toEqual({ action: "pass" });
  });

  it.each([
    "/login",
    "/login/",
    "/auth",
    "/auth/callback"
  ])("does not rewrite the top-level auth surface %s into /app", (input) => {
    expect(resolveHostRoute(host, input)).toEqual({ action: "pass" });
  });

  it.each(["/app", "/app/agents"])("does not double-prefix already-/app path %s", (input) => {
    expect(resolveHostRoute(host, input)).toEqual({ action: "pass" });
  });
});

describe("resolveHostRoute — apex (hard cut)", () => {
  const host = "serai.run";

  it.each([
    "/app",
    "/app/agents",
    "/app/receipts/r_1",
    "/login",
    "/login/reset",
    "/auth",
    "/auth/callback"
  ])("redirects app-layer path %s back to the landing root", (input) => {
    expect(resolveHostRoute(host, input)).toEqual({ action: "redirect", pathname: "/" });
  });

  it.each(["/", "/api/health", "/manifesto", "/apps"])(
    "passes through non-app-layer path %s to the marketing site",
    (input) => {
      expect(resolveHostRoute(host, input)).toEqual({ action: "pass" });
    }
  );

  it("does not mistake /apps (no slash boundary) for the hub tree", () => {
    expect(resolveHostRoute(host, "/apps")).toEqual({ action: "pass" });
  });
});

describe("resolveHostRoute: pre-launch waitlist page", () => {
  // /coming-soon is physically top-level and is the middleware's rewrite target on BOTH hosts.
  // Without a passthrough it would be rewritten to the nonexistent /app/coming-soon on the
  // subdomain and 404 for anyone who lands on the URL directly.
  it.each(["app.serai.run", "app.localhost", "app.localhost:3092"])(
    "serves /coming-soon at the top level on %s",
    (host) => {
      expect(resolveHostRoute(host, "/coming-soon")).toEqual({ action: "pass" });
    }
  );

  it("passes /coming-soon through on the marketing apex", () => {
    expect(resolveHostRoute("serai.run", "/coming-soon")).toEqual({ action: "pass" });
  });

  it("still rewrites a lookalike path that is not the waitlist page", () => {
    expect(resolveHostRoute("app.serai.run", "/coming-soon-later")).toEqual({
      action: "rewrite",
      pathname: "/app/coming-soon-later"
    });
  });
});

describe("resolveHostRoute: public apex pages", () => {
  // serai.run/architecture is public and lives on the apex only. On the hub host it would
  // otherwise be rewritten into the /app tree (no such page), so it redirects to the apex copy.
  it.each(["app.serai.run", "app.localhost:3417", "app"])("redirects /architecture on %s to the apex", (host) => {
    expect(resolveHostRoute(host, "/architecture")).toEqual({ action: "redirect", pathname: "/architecture", host: "apex" });
  });

  it.each([
    ["/architecture/", "/app/architecture/"],
    ["/architecture/anything-else", "/app/architecture/anything-else"],
    ["/architecturex", "/app/architecturex"]
  ])("keeps the lookalike %s on the normal hub rewrite", (pathname, rewritten) => {
    expect(resolveHostRoute("app.serai.run", pathname)).toEqual({ action: "rewrite", pathname: rewritten });
  });

  it.each(["serai.run", "www.serai.run", "localhost:3417"])("passes /architecture straight through on %s", (host) => {
    expect(resolveHostRoute(host, "/architecture")).toEqual({ action: "pass" });
  });

  it("leaves the existing apex hard-cut redirect same-host", () => {
    expect(resolveHostRoute("serai.run", "/login")).toEqual({ action: "redirect", pathname: "/" });
  });
});

describe("apexOriginFor", () => {
  it.each([
    ["https://app.serai.run", "https://serai.run"],
    ["https://APP.serai.run", "https://serai.run"],
    ["https://app.staging.example.com", "https://staging.example.com"]
  ])("maps hub origin %s to %s", (hub, apex) => {
    expect(apexOriginFor(hub)).toBe(apex);
    expect(apexOriginFor(hub, { allowLocal: true })).toBe(apex);
  });

  it.each([
    ["http://app.localhost:3417", "http://localhost:3417"],
    ["http://app.localhost", "http://localhost"],
    ["http://app:3000", "http://localhost:3000"]
  ])("maps the local alias %s to %s only when local targets are allowed (development)", (hub, apex) => {
    expect(apexOriginFor(hub, { allowLocal: true })).toBe(apex);
    // Outside development a forwarded-host header naming a local alias must not steer the
    // redirect at a loopback address: it resolves to production instead.
    expect(apexOriginFor(hub)).toBe("https://serai.run");
    expect(apexOriginFor(hub, { allowLocal: false })).toBe("https://serai.run");
  });

  it.each(["https://hub.example.com", "https://serai.run", "not a url", "", "ftp://app.serai.run", "https://app."])(
    "falls back to production for %j rather than inventing a host",
    (hub) => {
      expect(apexOriginFor(hub, { allowLocal: true })).toBe("https://serai.run");
    }
  );
});

describe("resolveApexHandoff", () => {
  const base = { pathname: "/architecture", development: false } as const;

  it("redirects to the production apex with the deep-link params kept", () => {
    expect(
      resolveApexHandoff({ ...base, hubOrigin: "https://app.serai.run", search: "?flow=A&lang=tr", serverOrigin: "http://app.localhost:3091" })
    ).toEqual({ action: "redirect", url: "https://serai.run/architecture?lang=tr&flow=A" });
  });

  it("keeps an empty query off the URL", () => {
    expect(
      resolveApexHandoff({ ...base, hubOrigin: "https://app.serai.run", search: "", serverOrigin: "http://0.0.0.0:3091" })
    ).toEqual({ action: "redirect", url: "https://serai.run/architecture" });
  });

  it.each([
    ["?utm_source=x&node=cli", "https://serai.run/architecture?node=cli"],
    ["?next=%2Fagents&flow=B&lang=en", "https://serai.run/architecture?lang=en&flow=B"],
    ["?code=CLAIM-SECRET", "https://serai.run/architecture"],
    ["?lang=tr&lang=en", "https://serai.run/architecture?lang=tr"],
    ["?node=%0d%0aSet-Cookie:x", "https://serai.run/architecture?node=%0D%0ASet-Cookie%3Ax"]
  ])("carries only lang/node/flow over from %s", (search, url) => {
    expect(resolveApexHandoff({ ...base, hubOrigin: "https://app.serai.run", search, serverOrigin: "http://0.0.0.0:3091" })).toEqual({
      action: "redirect",
      url
    });
  });

  it.each(["http://localhost:3417", "http://127.0.0.1:3417", "http://[::1]:3417"])(
    "serves in place in development when the apex is the dev server's own loopback origin (%s)",
    (serverOrigin) => {
      // Next normalizes loopback hosts and relativizes a same-origin Location; the browser on
      // app.localhost would resolve "/architecture" back onto the hub host and loop forever.
      expect(
        resolveApexHandoff({ ...base, development: true, hubOrigin: "http://app.localhost:3417", search: "?node=cli", serverOrigin })
      ).toEqual({ action: "serve-here" });
    }
  );

  it.each(["http://localhost:3418", "http://127.0.0.1:3418", "https://localhost:3091"])(
    "never serves in place outside development, even for a loopback collision (%s)",
    (serverOrigin) => {
      const port = new URL(serverOrigin).port;
      const protocol = new URL(serverOrigin).protocol;
      // A forged `X-Forwarded-Host: app:<port>` / `app.localhost:<port>` against a production
      // server bound to loopback: still a plain redirect, and to production, not to localhost.
      for (const hubOrigin of [`${protocol}//app:${port}`, `${protocol}//app.localhost:${port}`]) {
        expect(resolveApexHandoff({ ...base, hubOrigin, search: "?flow=A", serverOrigin })).toEqual({
          action: "redirect",
          url: "https://serai.run/architecture?flow=A"
        });
      }
    }
  );

  it.each([
    ["a different dev port", "http://localhost:3000"],
    ["a different protocol", "https://localhost:3417"],
    ["an internal tunnel origin", "http://app.localhost:3417"],
    ["an unparseable server origin", "not a url"]
  ])("redirects to the local apex in development when the server origin is %s", (_label, serverOrigin) => {
    expect(
      resolveApexHandoff({ ...base, development: true, hubOrigin: "http://app.localhost:3417", search: "", serverOrigin })
    ).toEqual({ action: "redirect", url: "http://localhost:3417/architecture" });
  });
});
