import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GET } from "../app/api/health/route";

type ComponentStatus = "ok" | "down" | "unknown";

type HealthBody = {
  status: "ok" | "degraded" | "down";
  uptimeMs: number;
  commit: string | null;
  buildCommit: string | null;
  harness: { release: string; bundleVersion: string };
  checkedAt: string;
  components: {
    web: ComponentStatus;
    supabase: ComponentStatus;
    mem0: ComponentStatus;
    mcp: ComponentStatus;
  };
  access: { mode: "closed" | "open"; allowlistCount: number; lockout: boolean };
};

const ENV_KEYS = [
  "NEXT_PUBLIC_SUPABASE_URL",
  "SUPABASE_SERVICE_ROLE_KEY",
  "NEXT_PUBLIC_SUPABASE_ANON_KEY",
  "MEM0_API_KEY",
  "SERAI_MCP_URL",
  "MCP_SERVER_PATH",
  "SERAI_COMMIT",
  "SERAI_BUILD_COMMIT",
  "GIT_SHA",
  "NEXT_PUBLIC_COMMIT_SHA",
  "VERCEL_GIT_COMMIT_SHA",
  "GIT_COMMIT",
  "SERAI_HARNESS_RELEASE",
  "SERAI_HARNESS_BUNDLE",
  "SERAI_ACCESS_MODE",
  "SERAI_ACCESS_ALLOWLIST"
];

function clearEnv() {
  for (const key of ENV_KEYS) {
    delete process.env[key];
  }
}

describe("apps/web /api/health", () => {
  const original: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const key of ENV_KEYS) {
      original[key] = process.env[key];
    }
    clearEnv();
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (original[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = original[key];
      }
    }
  });

  it("returns 200 with a structured body", async () => {
    const res = GET();
    expect(res.status).toBe(200);
    const body = (await res.json()) as HealthBody;
    expect(body).toMatchObject({
      components: expect.objectContaining({ web: "ok" })
    });
  });

  it("marks web as ok unconditionally", async () => {
    const body = (await GET().json()) as HealthBody;
    expect(body.components.web).toBe("ok");
  });

  it("marks supabase ok when both url and a key are set", async () => {
    process.env.NEXT_PUBLIC_SUPABASE_URL = "https://example.supabase.co";
    process.env.SUPABASE_SERVICE_ROLE_KEY = "service-role-key";
    const body = (await GET().json()) as HealthBody;
    expect(body.components.supabase).toBe("ok");
  });

  it("marks supabase down when only one of url/key is set", async () => {
    process.env.NEXT_PUBLIC_SUPABASE_URL = "https://example.supabase.co";
    const body = (await GET().json()) as HealthBody;
    expect(body.components.supabase).toBe("down");
  });

  it("marks supabase unknown when neither url nor key is set", async () => {
    const body = (await GET().json()) as HealthBody;
    expect(body.components.supabase).toBe("unknown");
  });

  it("rolls up to degraded when a required component is unknown", async () => {
    const body = (await GET().json()) as HealthBody;
    expect(body.components.supabase).toBe("unknown");
    expect(body.status).toBe("degraded");
  });

  it("rolls up to ok when only optional mem0 and mcp are unknown", async () => {
    process.env.NEXT_PUBLIC_SUPABASE_URL = "https://example.supabase.co";
    process.env.SUPABASE_SERVICE_ROLE_KEY = "service-role-key";
    // A correctly-configured private beta (closed WITH an allowlist) is not a fault.
    process.env.SERAI_ACCESS_ALLOWLIST = "operator@serai.run";
    const body = (await GET().json()) as HealthBody;
    expect(body.components.mem0).toBe("unknown");
    expect(body.components.mcp).toBe("unknown");
    expect(body.status).toBe("ok");
  });

  it("rolls up to down when any component reports down", async () => {
    process.env.NEXT_PUBLIC_SUPABASE_URL = "https://example.supabase.co";
    const body = (await GET().json()) as HealthBody;
    expect(body.status).toBe("down");
  });

  it("rolls up to ok when every component is ok", async () => {
    process.env.NEXT_PUBLIC_SUPABASE_URL = "https://example.supabase.co";
    process.env.SUPABASE_SERVICE_ROLE_KEY = "service-role-key";
    process.env.MEM0_API_KEY = "mem0-key";
    process.env.SERAI_MCP_URL = "http://localhost:4123";
    process.env.SERAI_ACCESS_ALLOWLIST = "operator@serai.run";
    const body = (await GET().json()) as HealthBody;
    expect(body.status).toBe("ok");
    expect(body.components).toEqual({
      web: "ok",
      supabase: "ok",
      mem0: "ok",
      mcp: "ok"
    });
  });

  describe("pre-launch access posture", () => {
    function healthyComponents() {
      process.env.NEXT_PUBLIC_SUPABASE_URL = "https://example.supabase.co";
      process.env.SUPABASE_SERVICE_ROLE_KEY = "service-role-key";
      process.env.MEM0_API_KEY = "mem0-key";
      process.env.SERAI_MCP_URL = "http://localhost:4123";
    }

    it("reports a configured private beta without degrading the deployment", async () => {
      healthyComponents();
      process.env.SERAI_ACCESS_ALLOWLIST = "a@serai.run, b@serai.run";
      const body = (await GET().json()) as HealthBody;
      expect(body.access).toEqual({ mode: "closed", allowlistCount: 2, lockout: false });
      expect(body.status).toBe("ok");
    });

    it("degrades — but does not take the deployment down — when closed with no allowlist", async () => {
      healthyComponents();
      const body = (await GET().json()) as HealthBody;
      expect(body.access).toEqual({ mode: "closed", allowlistCount: 0, lockout: true });
      // Serving the waitlist page is still correct behavior; failing the probe would roll back
      // a deployment that is working.
      expect(body.status).toBe("degraded");
    });

    it("never reports a lockout once open, even with no allowlist", async () => {
      healthyComponents();
      process.env.SERAI_ACCESS_MODE = "open";
      const body = (await GET().json()) as HealthBody;
      expect(body.access).toEqual({ mode: "open", allowlistCount: 0, lockout: false });
      expect(body.status).toBe("ok");
    });

    it("does not leak the allowlisted addresses on this unauthenticated route", async () => {
      healthyComponents();
      process.env.SERAI_ACCESS_ALLOWLIST = "secret-operator@serai.run";
      const raw = await GET().text();
      expect(raw).not.toContain("secret-operator");
      expect(raw).toContain('"allowlistCount":1');
    });

    it("keeps a real component fault louder than a lockout", async () => {
      process.env.NEXT_PUBLIC_SUPABASE_URL = "https://example.supabase.co";
      const body = (await GET().json()) as HealthBody;
      expect(body.access.lockout).toBe(true);
      expect(body.status).toBe("down");
    });
  });

  it("includes monotonically non-decreasing uptime", async () => {
    const first = (await GET().json()) as HealthBody;
    await new Promise((resolve) => setTimeout(resolve, 5));
    const second = (await GET().json()) as HealthBody;
    expect(second.uptimeMs).toBeGreaterThanOrEqual(first.uptimeMs);
  });

  it("returns an ISO-8601 checkedAt timestamp", async () => {
    const body = (await GET().json()) as HealthBody;
    expect(body.checkedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);
    expect(Number.isNaN(Date.parse(body.checkedAt))).toBe(false);
  });

  it("exposes commit as string or null (never undefined)", async () => {
    const body = (await GET().json()) as { commit: unknown };
    expect(body.commit === null || typeof body.commit === "string").toBe(true);
  });

  describe("commit (deployed-version visibility)", () => {
    const FAKE_SHA = "deadbeefcafe0123456789abcdef0123456789ab";

    it("reports null when no commit env var is set", async () => {
      const body = (await GET().json()) as HealthBody;
      expect(body.commit).toBeNull();
    });

    it("surfaces SERAI_COMMIT when set", async () => {
      process.env.SERAI_COMMIT = FAKE_SHA;
      const body = (await GET().json()) as HealthBody;
      expect(body.commit).toBe(FAKE_SHA);
    });

    it("falls back to GIT_SHA when SERAI_COMMIT is unset", async () => {
      process.env.GIT_SHA = FAKE_SHA;
      const body = (await GET().json()) as HealthBody;
      expect(body.commit).toBe(FAKE_SHA);
    });

    it("falls back to NEXT_PUBLIC_COMMIT_SHA when SERAI_COMMIT and GIT_SHA are unset", async () => {
      process.env.NEXT_PUBLIC_COMMIT_SHA = FAKE_SHA;
      const body = (await GET().json()) as HealthBody;
      expect(body.commit).toBe(FAKE_SHA);
    });

    it("prefers SERAI_COMMIT over the other commit sources", async () => {
      process.env.SERAI_COMMIT = FAKE_SHA;
      process.env.GIT_SHA = "1111111111111111111111111111111111111111";
      process.env.NEXT_PUBLIC_COMMIT_SHA = "2222222222222222222222222222222222222222";
      process.env.VERCEL_GIT_COMMIT_SHA = "3333333333333333333333333333333333333333";
      process.env.GIT_COMMIT = "4444444444444444444444444444444444444444";
      const body = (await GET().json()) as HealthBody;
      expect(body.commit).toBe(FAKE_SHA);
    });

    it("prefers GIT_SHA over NEXT_PUBLIC_COMMIT_SHA when SERAI_COMMIT is unset", async () => {
      process.env.GIT_SHA = FAKE_SHA;
      process.env.NEXT_PUBLIC_COMMIT_SHA = "2222222222222222222222222222222222222222";
      const body = (await GET().json()) as HealthBody;
      expect(body.commit).toBe(FAKE_SHA);
    });

    it("still resolves legacy VERCEL_GIT_COMMIT_SHA as a last-resort source", async () => {
      process.env.VERCEL_GIT_COMMIT_SHA = FAKE_SHA;
      const body = (await GET().json()) as HealthBody;
      expect(body.commit).toBe(FAKE_SHA);
    });

    it("treats an empty-string SERAI_COMMIT as unset (runtime default) and reports null", async () => {
      // Compose defaults runtime SERAI_COMMIT to "" when unset. That empty value must stay
      // harmless: the route trims and reports null rather than a blank string.
      process.env.SERAI_COMMIT = "";
      const body = (await GET().json()) as HealthBody;
      expect(body.commit).toBeNull();
    });

    it("treats a whitespace-only SERAI_COMMIT as unset and reports null", async () => {
      process.env.SERAI_COMMIT = "   ";
      const body = (await GET().json()) as HealthBody;
      expect(body.commit).toBeNull();
    });

    it("trims surrounding whitespace from a resolved commit", async () => {
      process.env.SERAI_COMMIT = `  ${FAKE_SHA}\n`;
      const body = (await GET().json()) as HealthBody;
      expect(body.commit).toBe(FAKE_SHA);
    });

    it("skips an empty SERAI_COMMIT and falls through to the next source", async () => {
      process.env.SERAI_COMMIT = "";
      process.env.GIT_SHA = FAKE_SHA;
      const body = (await GET().json()) as HealthBody;
      expect(body.commit).toBe(FAKE_SHA);
    });

    it("does not leak commit when only unrelated component env vars are set", async () => {
      process.env.NEXT_PUBLIC_SUPABASE_URL = "https://example.supabase.co";
      process.env.MEM0_API_KEY = "mem0-key";
      const body = (await GET().json()) as HealthBody;
      expect(body.commit).toBeNull();
    });
  });

  describe("buildCommit (image provenance, not a deploy-set stamp)", () => {
    const BUILD_SHA = "abc1230000000000000000000000000000000def";
    const RUNTIME_SHA = "deadbeefcafe0123456789abcdef0123456789ab";

    it("reports null when the image predates the build stamp", async () => {
      const body = (await GET().json()) as HealthBody;
      expect(body.buildCommit).toBeNull();
    });

    it("surfaces SERAI_BUILD_COMMIT when the image was built with it", async () => {
      process.env.SERAI_BUILD_COMMIT = BUILD_SHA;
      const body = (await GET().json()) as HealthBody;
      expect(body.buildCommit).toBe(BUILD_SHA);
    });

    it("treats the Dockerfile ARG default of 'unknown' as unset", async () => {
      // `ARG SERAI_BUILD_COMMIT=unknown` means an image built without the build arg
      // carries the literal string. Reporting it verbatim would let a sentinel be
      // mistaken for provenance, so it must resolve to null.
      process.env.SERAI_BUILD_COMMIT = "unknown";
      const body = (await GET().json()) as HealthBody;
      expect(body.buildCommit).toBeNull();
    });

    it.each(["", "   "])("treats %o as unset (compose default stays harmless)", async (value) => {
      process.env.SERAI_BUILD_COMMIT = value;
      const body = (await GET().json()) as HealthBody;
      expect(body.buildCommit).toBeNull();
    });

    it("trims surrounding whitespace", async () => {
      process.env.SERAI_BUILD_COMMIT = `  ${BUILD_SHA}\n`;
      const body = (await GET().json()) as HealthBody;
      expect(body.buildCommit).toBe(BUILD_SHA);
    });

    it("stays independent of the runtime commit stamp", async () => {
      // This is the whole point: a container recreate sets SERAI_COMMIT but cannot
      // change what is baked into the image. The route must report them separately so
      // a deploy can tell "stamped current" apart from "actually running that code".
      process.env.SERAI_COMMIT = RUNTIME_SHA;
      process.env.SERAI_BUILD_COMMIT = BUILD_SHA;
      const body = (await GET().json()) as HealthBody;
      expect(body.commit).toBe(RUNTIME_SHA);
      expect(body.buildCommit).toBe(BUILD_SHA);
    });

    it("does not fall back to the runtime commit sources", async () => {
      // If buildCommit ever inherited SERAI_COMMIT/GIT_SHA, it would become the same
      // tautology it exists to break.
      process.env.SERAI_COMMIT = RUNTIME_SHA;
      process.env.GIT_SHA = RUNTIME_SHA;
      process.env.NEXT_PUBLIC_COMMIT_SHA = RUNTIME_SHA;
      const body = (await GET().json()) as HealthBody;
      expect(body.commit).toBe(RUNTIME_SHA);
      expect(body.buildCommit).toBeNull();
    });

    it("exposes buildCommit as string or null (never undefined)", async () => {
      const body = (await GET().json()) as { buildCommit: unknown };
      expect(body.buildCommit === null || typeof body.buildCommit === "string").toBe(true);
    });
  });

  describe("harness (deployed-harness visibility)", () => {
    const FAKE_BUNDLE = "a".repeat(64);

    it("reports unknown release and bundleVersion when unset", async () => {
      const body = (await GET().json()) as HealthBody;
      expect(body.harness).toEqual({ release: "unknown", bundleVersion: "unknown" });
    });

    it("surfaces SERAI_HARNESS_RELEASE and SERAI_HARNESS_BUNDLE when set", async () => {
      process.env.SERAI_HARNESS_RELEASE = "harness.2026.06.0";
      process.env.SERAI_HARNESS_BUNDLE = FAKE_BUNDLE;
      const body = (await GET().json()) as HealthBody;
      expect(body.harness).toEqual({ release: "harness.2026.06.0", bundleVersion: FAKE_BUNDLE });
    });

    it("treats empty/whitespace harness env as unset (runtime default stays harmless)", async () => {
      process.env.SERAI_HARNESS_RELEASE = "";
      process.env.SERAI_HARNESS_BUNDLE = "   ";
      const body = (await GET().json()) as HealthBody;
      expect(body.harness).toEqual({ release: "unknown", bundleVersion: "unknown" });
    });

    it("never emits undefined harness fields", async () => {
      const body = (await GET().json()) as { harness: { release: unknown; bundleVersion: unknown } };
      expect(typeof body.harness.release).toBe("string");
      expect(typeof body.harness.bundleVersion).toBe("string");
    });
  });
});
