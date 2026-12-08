import { describe, expect, it } from "vitest";
import {
  DEFAULT_OAUTH_PROVIDERS,
  HUB_HOME,
  LOGIN_PATH,
  OAUTH_PROVIDERS,
  browserSafeOrigin,
  decideAuthAccess,
  isAcceptedEmailOtpType,
  isOAuthProvider,
  isValidEmail,
  parseEnabledProviders,
  requestRendersHub,
  sanitizeNextPath
} from "../lib/auth-routing";

describe("browserSafeOrigin", () => {
  it("keeps normal browser origins unchanged", () => {
    expect(browserSafeOrigin("https://app.serai.run")).toBe("https://app.serai.run");
    expect(browserSafeOrigin("http://app.localhost:3091")).toBe("http://app.localhost:3091");
  });

  it("rewrites bind-only local origins to a browser-safe loopback host", () => {
    expect(browserSafeOrigin("http://0.0.0.0:3091")).toBe("http://localhost:3091");
    expect(browserSafeOrigin("http://0.0.0.0:3091", { localHostname: "app.localhost" })).toBe(
      "http://app.localhost:3091"
    );
    expect(browserSafeOrigin("http://[::]:3091", { localHostname: "app.localhost" })).toBe(
      "http://app.localhost:3091"
    );
  });
});

describe("sanitizeNextPath", () => {
  it("keeps a normal same-site path", () => {
    expect(sanitizeNextPath("/app/agents")).toBe("/app/agents");
  });

  it("keeps a path with a hyphen segment (regression: control-char regex must not be a range)", () => {
    expect(sanitizeNextPath("/app/war-room")).toBe("/app/war-room");
  });

  it("keeps query strings and nested paths", () => {
    expect(sanitizeNextPath("/app/receipts?range=7d")).toBe("/app/receipts?range=7d");
  });

  it("strips one-time agent claim codes before a next path can enter auth redirects", () => {
    expect(sanitizeNextPath("/agents?code=SERAI-XXXX-YYYY-ZZZZ&tab=connect")).toBe(
      "/agents?tab=connect"
    );
    expect(sanitizeNextPath("/app/agents#code=SERAI-XXXX-YYYY-ZZZZ")).toBe("/app/agents");
    expect(sanitizeNextPath("/command-center?code=SERAI-XXXX-YYYY-ZZZZ&tab=connect")).toBe(
      "/command-center?tab=connect"
    );
    expect(sanitizeNextPath("/app/command-center#code=SERAI-XXXX-YYYY-ZZZZ")).toBe(
      "/app/command-center"
    );
  });

  it.each([
    ["null", null],
    ["undefined", undefined],
    ["empty", ""],
    ["whitespace", "   "]
  ])("falls back when the value is %s", (_label, value) => {
    expect(sanitizeNextPath(value)).toBe(HUB_HOME);
  });

  it.each([
    ["protocol-relative", "//evil.com"],
    ["backslash protocol-relative", "/\\evil.com"],
    ["absolute http url", "https://evil.com"],
    ["absolute with no scheme via at-sign", "https:evil.com"],
    ["relative without leading slash", "app/agents"],
    ["bare domain", "evil.com"]
  ])("rejects %s as an open-redirect vector", (_label, value) => {
    expect(sanitizeNextPath(value)).toBe(HUB_HOME);
  });

  it("rejects embedded control characters", () => {
    expect(sanitizeNextPath(`/app${String.fromCharCode(10)}/evil`)).toBe(HUB_HOME);
    expect(sanitizeNextPath(`/app${String.fromCharCode(0)}x`)).toBe(HUB_HOME);
  });

  it.each([
    ["the login page itself", LOGIN_PATH],
    ["a login subpath", "/login/reset"],
    ["the auth callback", "/auth/callback"],
    ["the auth root", "/auth"]
  ])("rejects %s to avoid redirect loops", (_label, value) => {
    expect(sanitizeNextPath(value)).toBe(HUB_HOME);
  });

  it("honours a custom fallback", () => {
    expect(sanitizeNextPath("//evil.com", "/app/workspace")).toBe("/app/workspace");
  });
});

describe("requestRendersHub", () => {
  it("treats a host rewrite as a hub render (subdomain /agents → /app/agents)", () => {
    expect(
      requestRendersHub({ hostRouteAction: "rewrite", isHubHost: true, pathname: "/agents" })
    ).toBe(true);
  });

  it("treats a direct /app hit on the hub host as a hub render", () => {
    expect(
      requestRendersHub({ hostRouteAction: "pass", isHubHost: true, pathname: "/app/war-room" })
    ).toBe(true);
    expect(
      requestRendersHub({ hostRouteAction: "pass", isHubHost: true, pathname: "/app" })
    ).toBe(true);
  });

  it.each([
    ["login on the hub host", { hostRouteAction: "pass" as const, isHubHost: true, pathname: "/login" }],
    ["auth callback on the hub host", { hostRouteAction: "pass" as const, isHubHost: true, pathname: "/auth/callback" }],
    ["an api route on the hub host", { hostRouteAction: "pass" as const, isHubHost: true, pathname: "/api/members" }],
    ["marketing on the apex", { hostRouteAction: "pass" as const, isHubHost: false, pathname: "/" }],
    ["/app on the apex (hard-cut, host route would have redirected)", { hostRouteAction: "pass" as const, isHubHost: false, pathname: "/app/agents" }]
  ])("does not render the hub for %s", (_label, input) => {
    expect(requestRendersHub(input)).toBe(false);
  });
});

describe("decideAuthAccess", () => {
  const base = { isSupabaseMode: true, hasSession: false, rendersHub: false, isLoginPath: false };

  it("always passes in demo mode, even for a hub render without a session", () => {
    expect(
      decideAuthAccess({ ...base, rendersHub: true, isSupabaseMode: false })
    ).toEqual({ action: "pass" });
  });

  it("redirects an unauthenticated hub render to login with an encoded next", () => {
    expect(
      decideAuthAccess({ ...base, rendersHub: true, nextPath: "/war-room" })
    ).toEqual({ action: "redirect", to: `${LOGIN_PATH}?next=${encodeURIComponent("/war-room")}` });
  });

  it("preserves ordinary query params but strips claim codes from auth next redirects", () => {
    const target = "/agents?code=SERAI-XXXX-YYYY-ZZZZ&tab=connect";
    expect(
      decideAuthAccess({ ...base, rendersHub: true, nextPath: target })
    ).toEqual({
      action: "redirect",
      to: `${LOGIN_PATH}?next=${encodeURIComponent("/agents?tab=connect")}`
    });
  });

  it("falls the next back to the hub home when nextPath is unsafe", () => {
    expect(
      decideAuthAccess({ ...base, rendersHub: true, nextPath: "//evil.com" })
    ).toEqual({ action: "redirect", to: `${LOGIN_PATH}?next=${encodeURIComponent(HUB_HOME)}` });
  });

  it("passes an authenticated hub render", () => {
    expect(decideAuthAccess({ ...base, rendersHub: true, hasSession: true })).toEqual({
      action: "pass"
    });
  });

  it("sends an authenticated user away from /login to the configured hub root", () => {
    expect(
      decideAuthAccess({ ...base, isLoginPath: true, hasSession: true, loginRedirectTo: "/" })
    ).toEqual({ action: "redirect", to: "/" });
  });

  it("defaults the login bounce target to the hub home", () => {
    expect(
      decideAuthAccess({ ...base, isLoginPath: true, hasSession: true })
    ).toEqual({ action: "redirect", to: HUB_HOME });
  });

  it("lets an unauthenticated user reach /login", () => {
    expect(decideAuthAccess({ ...base, isLoginPath: true })).toEqual({ action: "pass" });
  });

  it("never gates a non-hub, non-login request (marketing / callback / api)", () => {
    expect(decideAuthAccess({ ...base })).toEqual({ action: "pass" });
    expect(decideAuthAccess({ ...base, hasSession: true })).toEqual({ action: "pass" });
  });
});

describe("provider + otp guards", () => {
  it("exposes exactly google and github as OAuth providers", () => {
    expect([...OAUTH_PROVIDERS]).toEqual(["google", "github"]);
  });

  it.each([
    ["google", true],
    ["github", true],
    ["facebook", false],
    ["", false],
    [42, false]
  ])("isOAuthProvider(%s) === %s", (value, expected) => {
    expect(isOAuthProvider(value)).toBe(expected);
  });

  it.each([
    ["magiclink", true],
    ["signup", true],
    ["recovery", true],
    ["sms", false],
    ["phone_change", false]
  ])("isAcceptedEmailOtpType(%s) === %s", (value, expected) => {
    expect(isAcceptedEmailOtpType(value)).toBe(expected);
  });
});

describe("parseEnabledProviders", () => {
  it.each([
    ["undefined", undefined],
    ["null", null],
    ["empty string", ""],
    ["whitespace", "   "]
  ])("defaults to GitHub-only when %s (Google stays hidden until opted in)", (_label, value) => {
    expect(parseEnabledProviders(value)).toEqual([...DEFAULT_OAUTH_PROVIDERS]);
    expect(parseEnabledProviders(value)).toEqual(["github"]);
  });

  it.each([
    ["google", ["google"]],
    ["github", ["github"]]
  ])("parses a single provider %s", (raw, expected) => {
    expect(parseEnabledProviders(raw)).toEqual(expected);
  });

  it("normalizes to canonical OAUTH_PROVIDERS order, not input order", () => {
    expect(parseEnabledProviders("github,google")).toEqual(["google", "github"]);
    expect(parseEnabledProviders("google,github")).toEqual(["google", "github"]);
  });

  it("trims and lowercases entries", () => {
    expect(parseEnabledProviders("  GitHub , GOOGLE ")).toEqual(["google", "github"]);
  });

  it("dedupes repeated entries", () => {
    expect(parseEnabledProviders("github,github")).toEqual(["github"]);
  });

  it("drops unknown providers but keeps the valid ones", () => {
    expect(parseEnabledProviders("github,facebook,apple")).toEqual(["github"]);
  });

  it.each([
    ["none", "none"],
    ["a single unknown", "facebook"]
  ])("returns [] for an all-invalid value (%s → magic-link-only)", (_label, raw) => {
    expect(parseEnabledProviders(raw)).toEqual([]);
  });
});

describe("isValidEmail", () => {
  it.each(["avenox@serai.run", "a.b+c@sub.domain.io", "  trimmed@serai.run  "])(
    "accepts %s",
    (value) => {
      expect(isValidEmail(value)).toBe(true);
    }
  );

  it.each([
    ["no at-sign", "avenoxserai.run"],
    ["no domain dot", "avenox@serai"],
    ["spaces inside", "ta ha@serai.run"],
    ["empty", ""],
    ["only spaces", "   "],
    ["double at", "a@@b.com"]
  ])("rejects %s", (_label, value) => {
    expect(isValidEmail(value)).toBe(false);
  });

  it("rejects an over-length local part beyond 254 chars", () => {
    const huge = `${"x".repeat(250)}@serai.run`;
    expect(isValidEmail(huge)).toBe(false);
  });
});
