import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@supabase/ssr", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@supabase/ssr")>();
  return { ...actual, createServerClient: vi.fn(actual.createServerClient) };
});

import { createServerClient } from "@supabase/ssr";
import { normalizeDbProbeError, pingDb, resetDbClientForTesting } from "../lib/db";

const ENV_KEYS = [
  "NEXT_PUBLIC_SUPABASE_URL",
  "SUPABASE_SERVICE_ROLE_KEY",
  "NEXT_PUBLIC_SUPABASE_ANON_KEY",
  "SERAI_FORCE_DEMO"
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

describe("apps/web pingDb readiness regression", () => {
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

  it("uses a bounded GET probe and returns the exact count on success", async () => {
    process.env.NEXT_PUBLIC_SUPABASE_URL = "https://example.supabase.co";
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "test-anon-key";
    const abortSignal = vi.fn().mockResolvedValue({
      count: 8,
      error: null,
      status: 200,
      statusText: "OK"
    });
    const limit = vi.fn(() => ({ abortSignal }));
    const select = vi.fn(() => ({ limit }));
    const from = vi.fn(() => ({ select }));
    vi.mocked(createServerClient).mockReturnValueOnce({ from } as never);

    const result = await pingDb({ timeoutMs: 1000 });

    expect(result).toMatchObject({ kind: "ok", workspaceCount: 8 });
    expect(from).toHaveBeenCalledWith("workspaces");
    expect(select).toHaveBeenCalledWith("id", { count: "exact" });
    expect(limit).toHaveBeenCalledWith(1);
    expect(abortSignal).toHaveBeenCalledWith(expect.any(AbortSignal));
  });

  it("probes with the service-role key when configured, independent of anon RLS/function ACLs", async () => {
    process.env.NEXT_PUBLIC_SUPABASE_URL = "https://example.supabase.co";
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "test-anon-key";
    process.env.SUPABASE_SERVICE_ROLE_KEY = "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxx";
    const abortSignal = vi.fn().mockResolvedValue({ count: 8, error: null, status: 200, statusText: "OK" });
    const limit = vi.fn(() => ({ abortSignal }));
    const select = vi.fn(() => ({ limit }));
    const from = vi.fn(() => ({ select }));
    vi.mocked(createServerClient).mockReturnValueOnce({ from } as never);

    const result = await pingDb({ timeoutMs: 1000 });

    expect(result).toMatchObject({ kind: "ok", workspaceCount: 8 });
    expect(vi.mocked(createServerClient)).toHaveBeenLastCalledWith(
      "https://example.supabase.co",
      "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxx",
      expect.anything()
    );
  });

  it("falls back to the anon auth-wall client when no service-role key is configured", async () => {
    process.env.NEXT_PUBLIC_SUPABASE_URL = "https://example.supabase.co";
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "test-anon-key";
    const abortSignal = vi.fn().mockResolvedValue({ count: 1, error: null, status: 200, statusText: "OK" });
    const limit = vi.fn(() => ({ abortSignal }));
    const select = vi.fn(() => ({ limit }));
    const from = vi.fn(() => ({ select }));
    vi.mocked(createServerClient).mockReturnValueOnce({ from } as never);

    const result = await pingDb({ timeoutMs: 1000 });

    expect(result).toMatchObject({ kind: "ok", workspaceCount: 1 });
    expect(vi.mocked(createServerClient)).toHaveBeenLastCalledWith(
      "https://example.supabase.co",
      "test-anon-key",
      expect.anything()
    );
  });

  it("turns an empty HEAD-style response error into an HTTP-honest non-empty message", async () => {
    process.env.NEXT_PUBLIC_SUPABASE_URL = "https://example.supabase.co";
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "test-anon-key";
    const abortSignal = vi.fn().mockResolvedValue({
      count: null,
      error: { message: "" },
      status: 502,
      statusText: "Bad Gateway"
    });
    const limit = vi.fn(() => ({ abortSignal }));
    const select = vi.fn(() => ({ limit }));
    vi.mocked(createServerClient).mockReturnValueOnce({ from: vi.fn(() => ({ select })) } as never);

    const result = await pingDb({ timeoutMs: 1000 });

    expect(result).toMatchObject({
      kind: "error",
      message: "database probe failed (HTTP 502 Bad Gateway)"
    });
  });

  it("aborts the in-flight request and returns the stable timeout message", async () => {
    vi.useFakeTimers();
    try {
      process.env.NEXT_PUBLIC_SUPABASE_URL = "https://example.supabase.co";
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "test-anon-key";
      let signal: AbortSignal | undefined;
      const abortSignal = vi.fn((value: AbortSignal) => {
        signal = value;
        return new Promise<never>(() => {});
      });
      const limit = vi.fn(() => ({ abortSignal }));
      const select = vi.fn(() => ({ limit }));
      vi.mocked(createServerClient).mockReturnValueOnce({ from: vi.fn(() => ({ select })) } as never);

      const pending = pingDb({ timeoutMs: 25 });
      await vi.advanceTimersByTimeAsync(25);

      await expect(pending).resolves.toMatchObject({
        kind: "error",
        message: "workspaces readiness probe exceeded 25ms"
      });
      expect(signal?.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("apps/web normalizeDbProbeError", () => {
  it("uses the error class and nested cause code when message is empty", () => {
    expect(
      normalizeDbProbeError({
        name: "TypeError",
        message: "",
        cause: { name: "ConnectTimeoutError", code: "UND_ERR_CONNECT_TIMEOUT" }
      })
    ).toBe("TypeError (caused by ConnectTimeoutError [UND_ERR_CONNECT_TIMEOUT])");
  });

  it("uses a nested cause message when it is the only available detail", () => {
    expect(normalizeDbProbeError({ name: "TypeError", message: "", cause: { message: "socket closed" } })).toBe(
      "TypeError (caused by socket closed)"
    );
  });

  it("falls back to a stable message for an empty unstructured error", () => {
    expect(normalizeDbProbeError({ message: "" })).toBe("database probe failed");
  });
});
