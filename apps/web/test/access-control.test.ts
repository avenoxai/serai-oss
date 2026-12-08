import { describe, expect, it } from "vitest";
import {
  CLOSED_BETA_DENIAL,
  COMING_SOON_PATH,
  DEFAULT_ACCESS_MODE,
  decideAccessGate,
  decideSignInAccess,
  PUBLIC_APEX_PATHS,
  isAccessExemptPath,
  isAllowlisted,
  isPublicApexPath,
  publicApexPathFor,
  isLockoutMisconfigured,
  normalizeEmail,
  parseAccessMode,
  parseAllowlist,
  readAccessConfig
} from "../lib/access-control";

const US = ["operator@serai.run"];

describe("parseAccessMode", () => {
  it("defaults to closed so a missing env var cannot open the product", () => {
    expect(DEFAULT_ACCESS_MODE).toBe("closed");
    expect(parseAccessMode(undefined)).toBe("closed");
    expect(parseAccessMode(null)).toBe("closed");
    expect(parseAccessMode("")).toBe("closed");
  });

  it.each(["open", "OPEN", "  Open  ", "oPeN"])("opens on %j", (raw) => {
    expect(parseAccessMode(raw)).toBe("open");
  });

  it.each(["opne", "closed", "true", "1", "yes", "openish", "open,closed"])(
    "fails safe to closed on %j",
    (raw) => {
      expect(parseAccessMode(raw)).toBe("closed");
    }
  );

  it("ignores non-string values", () => {
    expect(parseAccessMode(undefined)).toBe("closed");
  });
});

describe("normalizeEmail", () => {
  it("trims and lowercases", () => {
    expect(normalizeEmail("  Operator@Serai.RUN ")).toBe("operator@serai.run");
  });

  it.each([
    ["empty", ""],
    ["blank", "   "],
    ["no at sign", "operator.serai.run"],
    ["no domain dot", "operator@serai"],
    ["embedded comma", "a@b.com,c@d.com"],
    ["embedded space", "a @b.com"],
    ["missing local part", "@serai.run"],
    ["missing domain", "operator@"]
  ])("rejects %s", (_label, value) => {
    expect(normalizeEmail(value)).toBeUndefined();
  });

  it("rejects absurdly long addresses", () => {
    expect(normalizeEmail(`${"a".repeat(250)}@serai.run`)).toBeUndefined();
  });

  it("rejects non-strings", () => {
    expect(normalizeEmail(null)).toBeUndefined();
    expect(normalizeEmail(undefined)).toBeUndefined();
  });
});

describe("parseAllowlist", () => {
  it("splits on commas, semicolons, whitespace, and newlines", () => {
    const parsed = parseAllowlist("a@x.com, b@x.com;c@x.com\nd@x.com e@x.com");
    expect(parsed).toEqual(["a@x.com", "b@x.com", "c@x.com", "d@x.com", "e@x.com"]);
  });

  it("normalizes case and de-duplicates", () => {
    expect(parseAllowlist("Op@Serai.run, op@serai.RUN")).toEqual(["op@serai.run"]);
  });

  it("drops blank and malformed entries instead of widening the list", () => {
    expect(parseAllowlist(",, ,not-an-email, a@x.com ,")).toEqual(["a@x.com"]);
  });

  it("returns an empty list for unset values", () => {
    expect(parseAllowlist(undefined)).toEqual([]);
    expect(parseAllowlist("")).toEqual([]);
  });
});

describe("isAllowlisted", () => {
  it("matches case-insensitively", () => {
    expect(isAllowlisted("OPERATOR@serai.run", US)).toBe(true);
  });

  it("rejects non-members", () => {
    expect(isAllowlisted("stranger@example.com", US)).toBe(false);
  });

  it.each([undefined, null, "", "   ", "garbage"])("rejects %j", (value) => {
    expect(isAllowlisted(value, US)).toBe(false);
  });

  it("never matches against an empty allowlist", () => {
    expect(isAllowlisted("operator@serai.run", [])).toBe(false);
  });
});

describe("readAccessConfig", () => {
  it("reads mode and allowlist off the supplied env bag", () => {
    expect(
      readAccessConfig({ SERAI_ACCESS_MODE: "open", SERAI_ACCESS_ALLOWLIST: "a@x.com" })
    ).toEqual({ mode: "open", allowlist: ["a@x.com"] });
  });

  it("defaults to a closed, empty config on a bare env", () => {
    expect(readAccessConfig({})).toEqual({ mode: "closed", allowlist: [] });
  });
});

describe("isAccessExemptPath", () => {
  it.each(["/login", "/login/", "/login/check-email", "/auth", "/auth/callback", "/auth/signout", COMING_SOON_PATH])(
    "keeps %s reachable so an allowlisted operator can still sign in",
    (pathname) => {
      expect(isAccessExemptPath(pathname)).toBe(true);
    }
  );

  it.each(["/", "/agents", "/command-center", "/loginish", "/authority"])(
    "gates %s",
    (pathname) => {
      expect(isAccessExemptPath(pathname)).toBe(false);
    }
  );
});

describe("decideAccessGate", () => {
  it("passes everything when open", () => {
    expect(
      decideAccessGate({ mode: "open", isHubHost: false, pathname: "/", allowlist: [] })
    ).toEqual({ action: "pass" });
    expect(
      decideAccessGate({ mode: "open", isHubHost: true, pathname: "/agents", allowlist: [] })
    ).toEqual({ action: "pass" });
  });

  it("serves coming-soon on the marketing apex while closed", () => {
    expect(
      decideAccessGate({ mode: "closed", isHubHost: false, pathname: "/", allowlist: US })
    ).toEqual({ action: "coming-soon" });
  });

  it("serves coming-soon on the apex even for an allowlisted email (no hub on the apex)", () => {
    expect(
      decideAccessGate({
        mode: "closed",
        isHubHost: false,
        pathname: "/",
        viewerEmail: "operator@serai.run",
        allowlist: US
      })
    ).toEqual({ action: "coming-soon" });
  });

  it("lets an allowlisted session through on the hub host", () => {
    expect(
      decideAccessGate({
        mode: "closed",
        isHubHost: true,
        pathname: "/agents",
        viewerEmail: "Operator@Serai.run",
        allowlist: US
      })
    ).toEqual({ action: "pass" });
  });

  it("gates a signed-in stranger on the hub host, not just anonymous visitors", () => {
    expect(
      decideAccessGate({
        mode: "closed",
        isHubHost: true,
        pathname: "/agents",
        viewerEmail: "stranger@example.com",
        allowlist: US
      })
    ).toEqual({ action: "coming-soon" });
  });

  it("gates an anonymous hub visitor", () => {
    expect(
      decideAccessGate({ mode: "closed", isHubHost: true, pathname: "/agents", allowlist: US })
    ).toEqual({ action: "coming-soon" });
  });

  it("keeps /login reachable on the hub host while closed", () => {
    expect(
      decideAccessGate({ mode: "closed", isHubHost: true, pathname: "/login", allowlist: US })
    ).toEqual({ action: "pass" });
  });

  it("does not loop the coming-soon page through itself", () => {
    expect(
      decideAccessGate({ mode: "closed", isHubHost: false, pathname: COMING_SOON_PATH, allowlist: US })
    ).toEqual({ action: "pass" });
  });
});

describe("isPublicApexPath", () => {
  it("allowlists exactly the public architecture page", () => {
    expect(PUBLIC_APEX_PATHS).toEqual(["/architecture"]);
    expect(isPublicApexPath("/architecture")).toBe(true);
  });

  it("cannot be widened at runtime", () => {
    expect(Object.isFrozen(PUBLIC_APEX_PATHS)).toBe(true);
  });

  it.each([
    "/",
    "",
    "/other",
    "/architecture/",
    "/architecture/anything-else",
    "/architecture/x/y",
    "/architecturex",
    "/architecture-v2",
    "/Architecture",
    "/ARCHITECTURE",
    "architecture",
    "//architecture",
    "/./architecture",
    "/architecture%2F",
    "/architecture?lang=tr",
    "/app/architecture",
    "/coming-soon"
  ])("never matches %j by prefix, case or encoding accident", (pathname) => {
    expect(isPublicApexPath(pathname)).toBe(false);
  });

  it("is not a host-agnostic exemption (the hub host never serves it)", () => {
    expect(isAccessExemptPath("/architecture")).toBe(false);
  });
});

describe("publicApexPathFor", () => {
  it("returns the allowlisted constant itself for an exact match", () => {
    const resolved = publicApexPathFor("/architecture");
    expect(resolved).toBe("/architecture");
    expect(PUBLIC_APEX_PATHS).toContain(resolved);
  });

  it.each(["/architecture/", "/architecturex", "/Architecture", "/", ""])("returns nothing for %j", (pathname) => {
    expect(publicApexPathFor(pathname)).toBeUndefined();
  });
});

describe("decideAccessGate: public apex pages", () => {
  it("serves /architecture on the apex while closed", () => {
    expect(
      decideAccessGate({ mode: "closed", isHubHost: false, pathname: "/architecture", allowlist: US })
    ).toEqual({ action: "pass" });
  });

  it("serves it with an empty allowlist too (it is public, not operator-only)", () => {
    expect(
      decideAccessGate({ mode: "closed", isHubHost: false, pathname: "/architecture", allowlist: [] })
    ).toEqual({ action: "pass" });
  });

  it.each(["/", "/other", "/architecture/", "/architecture/anything-else", "/architecturex", "/Architecture"])(
    "keeps %s gated on the apex while closed",
    (pathname) => {
      expect(decideAccessGate({ mode: "closed", isHubHost: false, pathname, allowlist: US })).toEqual({
        action: "coming-soon"
      });
    }
  );

  it("does not exempt the path on the hub host (host routing redirects it to the apex instead)", () => {
    expect(
      decideAccessGate({ mode: "closed", isHubHost: true, pathname: "/architecture", allowlist: US })
    ).toEqual({ action: "coming-soon" });
  });

  it.each([
    [false, "/architecture"],
    [false, "/architecture/anything-else"],
    [false, "/"],
    [true, "/architecture"],
    [true, "/agents"]
  ])("passes everything once open (hub host: %s, path: %s)", (isHubHost, pathname) => {
    expect(decideAccessGate({ mode: "open", isHubHost, pathname, allowlist: [] })).toEqual({ action: "pass" });
  });
});

describe("decideSignInAccess", () => {
  it("allows anyone once open", () => {
    expect(decideSignInAccess({ mode: "open", email: "stranger@example.com", allowlist: [] })).toEqual({
      action: "allow"
    });
  });

  it("allows an allowlisted email while closed", () => {
    expect(decideSignInAccess({ mode: "closed", email: "operator@serai.run", allowlist: US })).toEqual({
      action: "allow"
    });
  });

  it("denies a non-allowlisted email while closed", () => {
    expect(decideSignInAccess({ mode: "closed", email: "stranger@example.com", allowlist: US })).toEqual({
      action: "deny",
      reason: CLOSED_BETA_DENIAL
    });
  });

  it.each([undefined, null, ""])("denies a missing email (%j) while closed", (email) => {
    expect(decideSignInAccess({ mode: "closed", email, allowlist: US }).action).toBe("deny");
  });

  it("denies everyone when closed with an empty allowlist rather than failing open", () => {
    expect(decideSignInAccess({ mode: "closed", email: "operator@serai.run", allowlist: [] }).action).toBe(
      "deny"
    );
  });
});

describe("isLockoutMisconfigured", () => {
  it("flags closed with no allowlist", () => {
    expect(isLockoutMisconfigured({ mode: "closed", allowlist: [] })).toBe(true);
  });

  it("does not flag a closed deployment that named its operators", () => {
    expect(isLockoutMisconfigured({ mode: "closed", allowlist: US })).toBe(false);
  });

  it("does not flag an open deployment", () => {
    expect(isLockoutMisconfigured({ mode: "open", allowlist: [] })).toBe(false);
  });
});
