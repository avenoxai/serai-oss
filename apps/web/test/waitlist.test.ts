import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  __resetWaitlistLimiterForTesting,
  __waitlistLimiterStateForTesting,
  evaluateWaitlistSubmission,
  waitlistElapsedMs,
  waitlistRateLimitKey,
  waitlistSubmissionAllowed
} from "../lib/waitlist";

const HUMAN = { elapsedMs: 5_000 };

beforeEach(() => {
  __resetWaitlistLimiterForTesting();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("evaluateWaitlistSubmission", () => {
  it("accepts a normal submission and normalizes the address", () => {
    expect(
      evaluateWaitlistSubmission({ email: "  Founder@Example.COM ", ...HUMAN }, { rateLimitKey: "a" })
    ).toEqual({ action: "accept", email: "founder@example.com" });
  });

  it("accepts when the client omits the elapsed stamp entirely", () => {
    // A visitor with JS timing unavailable must not be treated as a bot.
    expect(evaluateWaitlistSubmission({ email: "a@b.com" }, { rateLimitKey: "a" }).action).toBe("accept");
  });

  describe("bot traps", () => {
    it("silently drops a filled honeypot", () => {
      expect(
        evaluateWaitlistSubmission({ email: "a@b.com", company: "Acme", ...HUMAN }, { rateLimitKey: "a" })
      ).toEqual({ action: "silent-drop", reason: "honeypot" });
    });

    it("ignores a honeypot that is present but blank", () => {
      expect(
        evaluateWaitlistSubmission({ email: "a@b.com", company: "   ", ...HUMAN }, { rateLimitKey: "a" }).action
      ).toBe("accept");
    });

    it("checks traps before the rate limiter so bots cannot burn a human's budget", () => {
      for (let i = 0; i < 50; i += 1) {
        evaluateWaitlistSubmission({ email: "bot@b.com", company: "x", ...HUMAN }, { rateLimitKey: "shared" });
      }
      expect(
        evaluateWaitlistSubmission({ email: "human@b.com", ...HUMAN }, { rateLimitKey: "shared" }).action
      ).toBe("accept");
    });
  });

  describe("timing telemetry", () => {
    it.each([
      ["immediate autofill", 0],
      ["near-immediate submit", 3],
      ["backwards client clock", -1],
      ["non-finite client clock", Number.NaN]
    ])("accepts %s instead of silently dropping it", (_label, elapsedMs) => {
      expect(
        evaluateWaitlistSubmission({ email: "autofill@example.com", elapsedMs }, { rateLimitKey: "timing" })
      ).toEqual({ action: "accept", email: "autofill@example.com" });
    });
  });

  describe("validation", () => {
    it.each([
      ["missing", {}],
      ["non-string", { email: 42 }],
      ["null body", null],
      ["array body", []]
    ])("rejects a %s email with 400", (_label, body) => {
      const verdict = evaluateWaitlistSubmission(body, { rateLimitKey: "a" });
      expect(verdict).toMatchObject({ action: "reject", status: 400 });
    });

    it.each(["not-an-email", "a@b", "@b.com", "a b@c.com", ""])("rejects malformed %j", (email) => {
      expect(evaluateWaitlistSubmission({ email, ...HUMAN }, { rateLimitKey: "a" })).toMatchObject({
        action: "reject",
        status: 400
      });
    });

    it("does not consume rate-limit budget on a validation failure", () => {
      for (let i = 0; i < 20; i += 1) {
        evaluateWaitlistSubmission({ email: "bad", ...HUMAN }, { rateLimitKey: "typo" });
      }
      expect(evaluateWaitlistSubmission({ email: "a@b.com", ...HUMAN }, { rateLimitKey: "typo" }).action).toBe(
        "accept"
      );
    });
  });

  it("rejects with 429 once the per-key budget is spent", () => {
    let last = evaluateWaitlistSubmission({ email: "a@b.com", ...HUMAN }, { rateLimitKey: "ip" });
    for (let i = 0; i < 20 && last.action === "accept"; i += 1) {
      last = evaluateWaitlistSubmission({ email: "a@b.com", ...HUMAN }, { rateLimitKey: "ip" });
    }
    expect(last).toMatchObject({ action: "reject", status: 429 });
  });
});

describe("waitlistElapsedMs", () => {
  it("omits timing before the hydration effect initializes the render stamp", () => {
    expect(waitlistElapsedMs(0, 5_000)).toBeUndefined();
  });

  it("returns an elapsed duration once initialized", () => {
    expect(waitlistElapsedMs(1_000, 6_000)).toBe(5_000);
  });

  it("omits invalid or backwards-clock timing instead of manufacturing a bot signal", () => {
    expect(waitlistElapsedMs(Number.NaN, 6_000)).toBeUndefined();
    expect(waitlistElapsedMs(6_000, 5_000)).toBeUndefined();
  });
});

describe("waitlistSubmissionAllowed", () => {
  it("allows a burst then blocks the same key", () => {
    const allowed: boolean[] = [];
    for (let i = 0; i < 10; i += 1) allowed.push(waitlistSubmissionAllowed("k"));
    expect(allowed[0]).toBe(true);
    expect(allowed.at(-1)).toBe(false);
  });

  it("keeps distinct keys independent", () => {
    for (let i = 0; i < 10; i += 1) waitlistSubmissionAllowed("noisy");
    expect(waitlistSubmissionAllowed("quiet")).toBe(true);
  });

  it("refills after the window elapses", () => {
    const start = 1_000_000;
    let blocked = false;
    for (let i = 0; i < 20 && !blocked; i += 1) {
      blocked = !waitlistSubmissionAllowed("k", start);
    }
    expect(blocked).toBe(true);
    expect(waitlistSubmissionAllowed("k", start + 11 * 60 * 1000)).toBe(true);
  });

  it("prunes expired buckets instead of growing forever", () => {
    const start = 2_000_000;
    for (let i = 0; i < 40; i += 1) waitlistSubmissionAllowed(`key-${i}`, start);
    expect(__waitlistLimiterStateForTesting().size).toBe(40);
    waitlistSubmissionAllowed("later", start + 11 * 60 * 1000);
    expect(__waitlistLimiterStateForTesting().size).toBe(1);
  });

  it("caps total volume even when every request rotates its key", () => {
    const start = 3_000_000;
    let allowedCount = 0;
    for (let i = 0; i < 900; i += 1) {
      if (waitlistSubmissionAllowed(`rotating-${i}`, start)) allowedCount += 1;
    }
    // Global backstop bites well before 900 distinct keys get through.
    expect(allowedCount).toBeLessThan(900);
    expect(allowedCount).toBeGreaterThan(0);
  });
});

describe("waitlistRateLimitKey", () => {
  it("prefers the Cloudflare-stamped client IP", () => {
    const headers = new Headers({ "cf-connecting-ip": "203.0.113.7", "x-forwarded-for": "1.2.3.4" });
    expect(waitlistRateLimitKey(headers)).toBe("cf:203.0.113.7");
  });

  it("falls back to the leftmost forwarded address for local dev", () => {
    expect(waitlistRateLimitKey(new Headers({ "x-forwarded-for": "1.2.3.4, 5.6.7.8" }))).toBe("xff:1.2.3.4");
  });

  it("degrades to a single shared bucket when no client hint exists", () => {
    expect(waitlistRateLimitKey(new Headers())).toBe("unknown");
  });

  it("keeps the cf and xff namespaces distinct so one cannot spoof the other's bucket", () => {
    expect(waitlistRateLimitKey(new Headers({ "cf-connecting-ip": "9.9.9.9" }))).not.toBe(
      waitlistRateLimitKey(new Headers({ "x-forwarded-for": "9.9.9.9" }))
    );
  });
});
