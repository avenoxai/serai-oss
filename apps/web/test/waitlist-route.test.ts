import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const supabaseMocks = vi.hoisted(() => ({ createClient: vi.fn() }));
vi.mock("@supabase/supabase-js", async (importOriginal) => ({
  ...await importOriginal<typeof import("@supabase/supabase-js")>(),
  createClient: supabaseMocks.createClient
}));

import { POST } from "../app/api/waitlist/route";
import { __resetWaitlistLimiterForTesting } from "@/lib/waitlist";

// Route-level behavior covers both the fail-closed no-backend path and a narrowly mocked durable
// store. Resend remains unset except where a test proves it cannot run before Postgres succeeds.

const ENV_KEYS = [
  "SUPABASE_URL",
  "NEXT_PUBLIC_SUPABASE_URL",
  "SUPABASE_SERVICE_ROLE_KEY",
  "RESEND_API_KEY",
  "RESEND_AUDIENCE_ID"
];

function post(body: unknown, headers: Record<string, string> = {}): Request {
  return new Request("https://serai.run/api/waitlist", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body)
  });
}

const original: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const key of ENV_KEYS) {
    original[key] = process.env[key];
    delete process.env[key];
  }
  __resetWaitlistLimiterForTesting();
  supabaseMocks.createClient.mockReset();
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const key of ENV_KEYS) {
    if (original[key] === undefined) delete process.env[key];
    else process.env[key] = original[key];
  }
});

describe("POST /api/waitlist", () => {
  it("reports a clear failure when the address landed nowhere", async () => {
    const res = await POST(post({ email: "founder@example.com", elapsedMs: 5000 }));
    expect(res.status).toBe(503);
    const body = (await res.json()) as { error?: string };
    // The visitor must know to retry — a silent 200 here would lose the signup.
    expect(body.error).toMatch(/try again/i);
  });

  it("never creates a Resend-only contact when Postgres persistence fails", async () => {
    process.env.SUPABASE_URL = "https://example.supabase.co";
    process.env.SUPABASE_SERVICE_ROLE_KEY = "sk-FAKE_TEST_SERVICE_ROLE_waitlist";
    process.env.RESEND_API_KEY = "re_FAKE_TEST_KEY_waitlist";
    process.env.RESEND_AUDIENCE_ID = "aud_FAKE_TEST_waitlist";
    const insert = vi.fn().mockResolvedValue({
      data: null,
      error: { code: "42P01", message: "synthetic missing waitlist table" }
    });
    supabaseMocks.createClient.mockReturnValue({
      from: vi.fn(() => ({ insert }))
    });
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ id: "contact_orphan" }), {
        status: 200,
        headers: { "content-type": "application/json" }
      })
    );

    const res = await POST(post({ email: "founder@example.com", elapsedMs: 5000 }));

    expect(res.status).toBe(503);
    await expect(res.json()).resolves.toMatchObject({ error: expect.stringMatching(/try again/i) });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("persists an immediate autofill before reporting success", async () => {
    process.env.SUPABASE_URL = "https://example.supabase.co";
    process.env.SUPABASE_SERVICE_ROLE_KEY = "sk-FAKE_TEST_SERVICE_ROLE_waitlist";
    const insert = vi.fn().mockResolvedValue({ data: null, error: null });
    const from = vi.fn(() => ({ insert }));
    supabaseMocks.createClient.mockReturnValue({ from });

    const res = await POST(
      post({ email: "  Autofill@Example.COM ", company: "", elapsedMs: 0 })
    );

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ data: { status: "subscribed" } });
    expect(from).toHaveBeenCalledWith("waitlist_signups");
    expect(insert).toHaveBeenCalledWith({
      email: "autofill@example.com",
      source: "apex"
    });
  });

  it("rejects a malformed email with 400", async () => {
    const res = await POST(post({ email: "not-an-email", elapsedMs: 5000 }));
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error?: string };
    expect(body.error).toMatch(/valid email/i);
  });

  it("rejects a missing email with 400", async () => {
    const res = await POST(post({ elapsedMs: 5000 }));
    expect(res.status).toBe(400);
  });

  describe("bot handling", () => {
    it("answers a filled honeypot with a plain 200 and no backend work", async () => {
      const res = await POST(post({ email: "bot@example.com", company: "Acme", elapsedMs: 5000 }));
      // 200 despite there being no store configured: the bot is told nothing.
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ data: { status: "ok" } });
    });
  });

  describe("abuse limiting", () => {
    it("starts rejecting a hammering client with 429", async () => {
      const headers = { "cf-connecting-ip": "203.0.113.9" };
      let status = 0;
      for (let i = 0; i < 12; i += 1) {
        status = (await POST(post({ email: `a${i}@example.com`, elapsedMs: 5000 }, headers))).status;
      }
      expect(status).toBe(429);
    });

    it("keeps a different client unaffected", async () => {
      for (let i = 0; i < 12; i += 1) {
        await POST(post({ email: `a${i}@example.com`, elapsedMs: 5000 }, { "cf-connecting-ip": "203.0.113.9" }));
      }
      const other = await POST(
        post({ email: "fresh@example.com", elapsedMs: 5000 }, { "cf-connecting-ip": "198.51.100.4" })
      );
      expect(other.status).not.toBe(429);
    });
  });

  describe("durable insert retry (A25)", () => {
    // The insert is retried ONLY for classes that are a property of the attempt (statement
    // timeout, connection loss). The honest-capture contract still holds on exhaustion: the
    // visitor gets a 503, never a fabricated success.
    function liveStore(insert: ReturnType<typeof vi.fn>) {
      process.env.SUPABASE_URL = "https://example.supabase.co";
      process.env.SUPABASE_SERVICE_ROLE_KEY = "sk-FAKE_TEST_SERVICE_ROLE_waitlist";
      supabaseMocks.createClient.mockReturnValue({ from: vi.fn(() => ({ insert })) });
    }

    it("retries a 57014 statement timeout and reports the signup once it lands", async () => {
      vi.useFakeTimers();
      const insert = vi
        .fn()
        .mockResolvedValueOnce({ data: null, error: { code: "57014", message: "canceling statement" } })
        .mockResolvedValueOnce({ data: null, error: null });
      liveStore(insert);

      const pending = POST(post({ email: "retry@example.com", elapsedMs: 5000 }));
      await vi.advanceTimersByTimeAsync(1000);
      const res = await pending;

      expect(insert).toHaveBeenCalledTimes(2);
      expect(res.status).toBe(200);
      await expect(res.json()).resolves.toEqual({ data: { status: "subscribed" } });
      vi.useRealTimers();
    });

    it("waits the bounded 100ms/250ms backoff between attempts and no longer", async () => {
      vi.useFakeTimers();
      const insert = vi
        .fn()
        .mockResolvedValue({ data: null, error: { code: "57014", message: "canceling statement" } });
      liveStore(insert);

      const pending = POST(post({ email: "backoff@example.com", elapsedMs: 5000 }));
      await vi.advanceTimersByTimeAsync(0);
      expect(insert).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(99);
      expect(insert).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(insert).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(249);
      expect(insert).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(insert).toHaveBeenCalledTimes(3);

      const res = await pending;
      expect(res.status).toBe(503);
      vi.useRealTimers();
    });

    it("fails closed after the attempt budget is exhausted", async () => {
      vi.useFakeTimers();
      const insert = vi
        .fn()
        .mockResolvedValue({ data: null, error: { code: "57014", message: "canceling statement" } });
      liveStore(insert);

      const pending = POST(post({ email: "exhausted@example.com", elapsedMs: 5000 }));
      await vi.advanceTimersByTimeAsync(5000);
      const res = await pending;

      // Bounded: the budget is 3 attempts, not an unbounded loop.
      expect(insert).toHaveBeenCalledTimes(3);
      expect(res.status).toBe(503);
      await expect(res.json()).resolves.toMatchObject({ error: expect.stringMatching(/try again/i) });
      vi.useRealTimers();
    });

    it("retries a connection-class failure that carries no SQLSTATE or status", async () => {
      vi.useFakeTimers();
      const insert = vi
        .fn()
        .mockResolvedValueOnce({ data: null, error: { message: "fetch failed" } })
        .mockResolvedValueOnce({ data: null, error: null });
      liveStore(insert);

      const pending = POST(post({ email: "transport@example.com", elapsedMs: 5000 }));
      await vi.advanceTimersByTimeAsync(1000);
      const res = await pending;

      expect(insert).toHaveBeenCalledTimes(2);
      expect(res.status).toBe(200);
      vi.useRealTimers();
    });

    // postgrest-js reports `{ message }` with no SQLSTATE for any non-JSON error body, so a
    // gateway/WAF page and a dropped connection look identical in the error alone. The HTTP
    // status is what separates them.
    it.each([
      ["a gateway 401 page", 401, 1],
      ["a WAF 403 page", 403, 1],
      ["a proxy 404", 404, 1],
      ["an upstream 502", 502, 3],
      ["a gateway timeout 504", 504, 3],
      ["a severed connection reported as status 0", 0, 3]
    ])("uses the HTTP status to decide %s", async (_label, httpStatus, attempts) => {
      vi.useFakeTimers();
      const insert = vi
        .fn()
        .mockResolvedValue({ data: null, error: { message: "<html>blocked</html>" }, status: httpStatus });
      liveStore(insert);

      const pending = POST(post({ email: `status-${httpStatus}@example.com`, elapsedMs: 5000 }));
      await vi.advanceTimersByTimeAsync(5000);
      const res = await pending;

      expect(insert).toHaveBeenCalledTimes(attempts);
      expect(res.status).toBe(503);
      vi.useRealTimers();
    });

    it.each([
      ["42P01", "missing waitlist table"],
      ["42501", "insufficient privilege"],
      ["23514", "check constraint violation"]
    ])("never retries the non-transient %s", async (code, message) => {
      vi.useFakeTimers();
      const insert = vi.fn().mockResolvedValue({ data: null, error: { code, message } });
      liveStore(insert);

      const pending = POST(post({ email: `no-retry-${code}@example.com`, elapsedMs: 5000 }));
      await vi.advanceTimersByTimeAsync(5000);
      const res = await pending;

      expect(insert).toHaveBeenCalledTimes(1);
      expect(res.status).toBe(503);
      vi.useRealTimers();
    });

    it("keeps 23505 an immediate already-present success with no second attempt", async () => {
      vi.useFakeTimers();
      const insert = vi
        .fn()
        .mockResolvedValue({ data: null, error: { code: "23505", message: "duplicate key" } });
      liveStore(insert);

      const pending = POST(post({ email: "dup@example.com", elapsedMs: 5000 }));
      await vi.advanceTimersByTimeAsync(5000);
      const res = await pending;

      expect(insert).toHaveBeenCalledTimes(1);
      expect(res.status).toBe(200);
      await expect(res.json()).resolves.toEqual({ data: { status: "already-subscribed" } });
      vi.useRealTimers();
    });

    it("never mirrors into Resend while the retries are still failing", async () => {
      vi.useFakeTimers();
      process.env.RESEND_API_KEY = "re_FAKE_TEST_KEY_waitlist";
      process.env.RESEND_AUDIENCE_ID = "aud_FAKE_TEST_waitlist";
      const insert = vi
        .fn()
        .mockResolvedValue({ data: null, error: { code: "57014", message: "canceling statement" } });
      liveStore(insert);
      const fetchSpy = vi.spyOn(globalThis, "fetch");

      const pending = POST(post({ email: "no-mirror@example.com", elapsedMs: 5000 }));
      await vi.advanceTimersByTimeAsync(5000);
      const res = await pending;

      expect(res.status).toBe(503);
      expect(fetchSpy).not.toHaveBeenCalled();
      vi.useRealTimers();
    });
  });

  it("rejects an oversized body before parsing it", async () => {
    const res = await POST(
      post({ email: "a@b.com", elapsedMs: 5000, padding: "x".repeat(8 * 1024) })
    );
    expect(res.status).toBe(413);
  });

  it("rejects a non-JSON body", async () => {
    const res = await POST(
      new Request("https://serai.run/api/waitlist", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "not json"
      })
    );
    expect(res.status).toBeGreaterThanOrEqual(400);
  });
});
