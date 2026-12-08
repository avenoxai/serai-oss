import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_DB_PROBE_TIMEOUT_MS,
  getDbClient,
  MAX_DB_PROBE_TIMEOUT_MS,
  pingDb,
  resetDbClientForTesting,
  resolveDbProbeTimeoutMs,
  withTimeout
} from "../lib/db";

const ENV_KEYS = [
  "NEXT_PUBLIC_SUPABASE_URL",
  "SUPABASE_SERVICE_ROLE_KEY",
  "NEXT_PUBLIC_SUPABASE_ANON_KEY",
  "SERAI_FORCE_DEMO",
  "SERAI_DB_PROBE_TIMEOUT_MS"
];

function snapshotEnv(): Record<string, string | undefined> {
  return Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
}

function restoreEnv(snapshot: Record<string, string | undefined>) {
  for (const key of ENV_KEYS) {
    if (snapshot[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = snapshot[key];
    }
  }
}

describe("apps/web getDbClient", () => {
  let original: Record<string, string | undefined> = {};

  beforeEach(() => {
    original = snapshotEnv();
    for (const key of ENV_KEYS) delete process.env[key];
    resetDbClientForTesting();
  });

  afterEach(() => {
    restoreEnv(original);
    resetDbClientForTesting();
  });

  it("returns kind 'demo' with reason no-supabase-env when no env is set", async () => {
    const db = await getDbClient();
    expect(db.kind).toBe("demo");
    if (db.kind === "demo") {
      expect(db.reason).toBe("no-supabase-env");
    }
  });

  it("returns kind 'demo' with reason explicit-demo when SERAI_FORCE_DEMO=1", async () => {
    process.env.NEXT_PUBLIC_SUPABASE_URL = "https://example.supabase.co";
    process.env.SUPABASE_SERVICE_ROLE_KEY = "service-role-key";
    process.env.SERAI_FORCE_DEMO = "1";
    const db = await getDbClient();
    expect(db.kind).toBe("demo");
    if (db.kind === "demo") {
      expect(db.reason).toBe("explicit-demo");
    }
  });

  it("fails closed (split-brain) when a service-role runtime store env is present without an auth wall", async () => {
    // url + service-role but NO anon key and NO force-demo: the auth wall is in demo (no-auth) mode
    // while the runtime store would be the RLS-bypassing service-role SupabaseHubStore over real
    // data. getDbClient must refuse rather than serve every tenant unauthenticated.
    process.env.NEXT_PUBLIC_SUPABASE_URL = "https://example.supabase.co";
    process.env.SUPABASE_SERVICE_ROLE_KEY = "service-role-key";
    await expect(getDbClient()).rejects.toThrow(/misconfiguration/i);
  });

  it("forces a safe demo (no throw) when SERAI_FORCE_DEMO=1 even with service-role env", async () => {
    process.env.NEXT_PUBLIC_SUPABASE_URL = "https://example.supabase.co";
    process.env.SUPABASE_SERVICE_ROLE_KEY = "service-role-key";
    process.env.SERAI_FORCE_DEMO = "1";
    const db = await getDbClient();
    expect(db.kind).toBe("demo");
  });

  it("instantiates a per-request supabase client when url + anon key are set", async () => {
    process.env.NEXT_PUBLIC_SUPABASE_URL = "https://example.supabase.co";
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "anon-key";
    const db = await getDbClient();
    expect(db.kind).toBe("supabase");
    if (db.kind === "supabase") {
      expect(db.url).toBe("https://example.supabase.co");
      expect(db.client).toBeDefined();
      expect(typeof db.client.from).toBe("function");
    }
  });

  it("does not cache supabase SSR clients across requests", async () => {
    process.env.NEXT_PUBLIC_SUPABASE_URL = "https://example.supabase.co";
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "anon-key";
    const a = await getDbClient();
    const b = await getDbClient();
    expect(a).not.toBe(b);
  });
});

describe("apps/web pingDb", () => {
  let original: Record<string, string | undefined> = {};

  beforeEach(() => {
    original = snapshotEnv();
    for (const key of ENV_KEYS) delete process.env[key];
    resetDbClientForTesting();
  });

  afterEach(() => {
    restoreEnv(original);
    resetDbClientForTesting();
  });

  it("returns kind 'demo' with reason no-supabase-env when env is absent", async () => {
    const result = await pingDb();
    expect(result).toEqual({ kind: "demo", reason: "no-supabase-env" });
  });

  it("returns kind 'demo' with reason explicit-demo when SERAI_FORCE_DEMO=1", async () => {
    process.env.NEXT_PUBLIC_SUPABASE_URL = "https://example.supabase.co";
    process.env.SUPABASE_SERVICE_ROLE_KEY = "service-role-key";
    process.env.SERAI_FORCE_DEMO = "1";
    const result = await pingDb();
    expect(result).toEqual({ kind: "demo", reason: "explicit-demo" });
  });
});

describe("apps/web withTimeout (readiness probe bound)", () => {
  it("resolves with the underlying value when it settles before the timeout", async () => {
    await expect(withTimeout(Promise.resolve("ok"), 1000, "should not fire")).resolves.toBe("ok");
  });

  it("propagates a rejection from the underlying promise unchanged", async () => {
    await expect(withTimeout(Promise.reject(new Error("upstream")), 1000, "should not fire")).rejects.toThrow(
      "upstream"
    );
  });

  it("rejects with the timeout message once the budget elapses on a hung promise", async () => {
    vi.useFakeTimers();
    try {
      const pending = withTimeout(new Promise<never>(() => {}), 1000, "probe exceeded 1000ms");
      const assertion = expect(pending).rejects.toThrow("probe exceeded 1000ms");
      await vi.advanceTimersByTimeAsync(1000);
      await assertion;
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("apps/web readiness probe budget", () => {
  it("defaults to five seconds and accepts a positive environment override", () => {
    expect(DEFAULT_DB_PROBE_TIMEOUT_MS).toBe(5000);
    expect(resolveDbProbeTimeoutMs(undefined)).toBe(5000);
    const previous = process.env.SERAI_DB_PROBE_TIMEOUT_MS;
    try {
      process.env.SERAI_DB_PROBE_TIMEOUT_MS = "6200";
      expect(resolveDbProbeTimeoutMs()).toBe(6200);
    } finally {
      if (previous === undefined) delete process.env.SERAI_DB_PROBE_TIMEOUT_MS;
      else process.env.SERAI_DB_PROBE_TIMEOUT_MS = previous;
    }
  });

  it("falls back for invalid values and clamps high values below the compose timeout", () => {
    expect(resolveDbProbeTimeoutMs("not-a-number")).toBe(DEFAULT_DB_PROBE_TIMEOUT_MS);
    expect(resolveDbProbeTimeoutMs("0")).toBe(DEFAULT_DB_PROBE_TIMEOUT_MS);
    expect(resolveDbProbeTimeoutMs("9000")).toBe(MAX_DB_PROBE_TIMEOUT_MS);
    expect(MAX_DB_PROBE_TIMEOUT_MS).toBeLessThan(8000);
  });
});
