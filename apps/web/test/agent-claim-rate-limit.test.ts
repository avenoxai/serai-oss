import type { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { generateJoinInvitationCode } from "@serai/core";
import { GET, POST } from "../app/api/agents/claim/route";
import {
  __anonymousClaimProbeStateForTesting,
  __claimRateLimiterStateForTesting,
  __resetClaimRateLimiterForTesting,
  __verificationLookupStateForTesting,
  ANONYMOUS_CLAIM_FALLBACK_KEY,
  anonymousClaimClientKey,
  anonymousClaimProbeAllowed,
  claimAttemptAllowed,
  clientAddressKey,
  verificationLookupAllowed
} from "../lib/claim-rate-limiter";
import * as dbModule from "../lib/db";

// M9 regression: the claim rate limiter keyed buckets on `${userId}:${leftmost X-Forwarded-For}`.
// XFF is client-controllable behind the Cloudflare tunnel, so rotating it (a) minted unlimited
// buckets (unbounded in-memory growth) and (b) reset the per-IP counter, defeating the
// 5-attempts-per-10-min brute-force gate. The fix keys on the server-verified auth.uid() alone and
// prunes expired buckets.

const CLAIM_CODE = "SERAI-AB23-CD45-EF67";
const TARGET_WS = "ws_target";
const WINDOW_START = new Date("2026-06-27T12:00:00.000Z");
const PAST_WINDOW = new Date("2026-06-27T12:11:00.000Z"); // > 10 minutes later

let getDbSpy: MockInstance<typeof dbModule.getDbClient>;

function resolveAs(userId: string): void {
  getDbSpy.mockResolvedValue({
    kind: "supabase",
    url: "https://example.supabase.co",
    client: {
      auth: {
        getUser: vi.fn().mockResolvedValue({ data: { user: { id: userId } }, error: null })
      },
      // claim succeeds so attempts 1..5 reach 200 and exercise the limiter increment.
      rpc: vi.fn().mockResolvedValue({ data: [{ agent_id: "agent_1", rehomed: {} }], error: null })
    } as never
  } as never);
}

function request(xff: string): NextRequest {
  return new Request("http://localhost/api/agents/claim", {
    method: "POST",
    headers: { "content-type": "application/json", "x-forwarded-for": xff },
    // Explicit workspaceId skips the workspace-lookup branch so the limiter is what gates calls.
    body: JSON.stringify({ claimCode: CLAIM_CODE, workspaceId: TARGET_WS })
  }) as NextRequest;
}

describe("/api/agents/claim rate limiter keyed on the authenticated user", () => {
  beforeEach(() => {
    __resetClaimRateLimiterForTesting();
    vi.useFakeTimers();
    vi.setSystemTime(WINDOW_START);
    // This suite isolates the post-auth rate limiter. Closed-beta denial has its own route
    // regressions and must not short-circuit the attempts this test is counting.
    vi.stubEnv("SERAI_ACCESS_MODE", "open");
    getDbSpy = vi.spyOn(dbModule, "getDbClient");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    vi.useRealTimers();
    __resetClaimRateLimiterForTesting();
  });

  it("does not let a rotating X-Forwarded-For bypass the per-user attempt gate", async () => {
    resolveAs("user_brute");
    const statuses: number[] = [];
    for (let i = 0; i < 6; i += 1) {
      // Each request spoofs a DIFFERENT client IP. Under the old key this minted a fresh bucket
      // per IP and every call returned 200; under the user-keyed limiter the 6th is rate-limited.
      const res = await POST(request(`10.0.0.${i}`));
      statuses.push(res.status);
    }
    expect(statuses.slice(0, 5)).toEqual([200, 200, 200, 200, 200]);
    expect(statuses[5]).toBe(429);
    // One bucket for the user, not one per spoofed IP.
    expect(__claimRateLimiterStateForTesting().size).toBe(1);
    expect(__claimRateLimiterStateForTesting().has("user_brute")).toBe(true);
  });

  it("prunes a bucket once its window has elapsed (no unbounded growth)", async () => {
    resolveAs("user_stale");
    expect((await POST(request("10.0.0.1"))).status).toBe(200);
    expect(__claimRateLimiterStateForTesting().has("user_stale")).toBe(true);
    expect(__claimRateLimiterStateForTesting().size).toBe(1);

    // Advance past the 10-minute window; a different user's request triggers the sweep.
    vi.setSystemTime(PAST_WINDOW);
    resolveAs("user_fresh");
    expect((await POST(request("10.0.0.2"))).status).toBe(200);

    expect(__claimRateLimiterStateForTesting().has("user_stale")).toBe(false);
    expect(__claimRateLimiterStateForTesting().has("user_fresh")).toBe(true);
    expect(__claimRateLimiterStateForTesting().size).toBe(1);
  });

  it("refuses an exhausted client before verifying a non-invitation claim", async () => {
    const getUser = vi.fn().mockResolvedValue({
      data: { user: { id: "user_never_verified" } },
      error: null
    });
    getDbSpy.mockResolvedValue({
      kind: "supabase",
      url: "https://example.supabase.co",
      client: { auth: { getUser }, rpc: vi.fn() } as never
    });
    for (let attempt = 0; attempt < 30; attempt += 1) {
      expect(verificationLookupAllowed(ANONYMOUS_CLAIM_FALLBACK_KEY)).toBe(true);
    }

    const response = await POST(request("203.0.113.7"));

    expect(response.status).toBe(429);
    await expect(response.json()).resolves.toEqual({
      error: "Too many claim attempts. Try again later.",
      code: "rate_limited"
    });
    expect(getUser).not.toHaveBeenCalled();
  });

  // B-WEB-CLAIM-METER: the pre-verification budget is keyed on the Cloudflare client network, so
  // one exhausted network cannot close the non-invitation claim for another, and a rotating
  // X-Forwarded-For neither escapes the budget nor lands in the shared fallback bucket.
  it("charges the non-invitation verification budget to the caller's Cloudflare network", async () => {
    const getUser = vi.fn().mockResolvedValue({ data: { user: { id: "user_other_network" } }, error: null });
    getDbSpy.mockResolvedValue({
      kind: "supabase",
      url: "https://example.supabase.co",
      client: {
        auth: { getUser },
        rpc: vi.fn().mockResolvedValue({ data: [{ agent_id: "agent_1", rehomed: {} }], error: null })
      } as never
    });
    const fromNetwork = (clientAddress: string, xff: string) => new Request("http://localhost/api/agents/claim", {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": clientAddress, "x-forwarded-for": xff },
      body: JSON.stringify({ claimCode: CLAIM_CODE, workspaceId: TARGET_WS })
    });
    for (let attempt = 0; attempt < 30; attempt += 1) {
      expect(verificationLookupAllowed("cf4:203.0.113.7")).toBe(true);
    }

    expect((await POST(fromNetwork("203.0.113.7", "10.9.9.9"))).status).toBe(429);
    expect(getUser).not.toHaveBeenCalled();

    expect((await POST(fromNetwork("198.51.100.23", "10.9.9.9"))).status).toBe(200);
    expect(getUser).toHaveBeenCalledOnce();
    expect(__verificationLookupStateForTesting().has("cf4:198.51.100.23")).toBe(true);
    expect(__verificationLookupStateForTesting().has(ANONYMOUS_CLAIM_FALLBACK_KEY)).toBe(false);
  });
});

// C7 (GPF salvage wave 2): the unauthenticated GET invitation probe keyed the ONE process-wide
// bucket map on the hash of a caller-chosen invitation code. Every shape-valid code minted a fresh
// 10-minute bucket, so an anonymous caller could grow the map without bound.
// Review F1 (gpfw2-0926): the bounded replacement first keyed the anonymous budget on that same
// caller-chosen hash, which left its window-wide ceiling as the only effective limit — one client
// sending ~0.8 req/s of random codes closed the probe every `hub join` starts with. Anonymous
// traffic is now keyed on the Cloudflare client address.
describe("GET /api/agents/claim anonymous probe is bounded per client address", () => {
  beforeEach(() => {
    __resetClaimRateLimiterForTesting();
    vi.useFakeTimers();
    vi.setSystemTime(WINDOW_START);
    // No service-role backend: an admitted probe answers 503, a throttled one 429. Empty strings
    // (not deletes) so an ambient developer .env cannot turn this into a live lookup.
    vi.stubEnv("SUPABASE_URL", "");
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "");
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.useRealTimers();
    __resetClaimRateLimiterForTesting();
  });

  function probe(code: string, clientAddress?: string): Promise<Response> {
    return GET(new Request(`http://localhost/api/agents/claim?invitationCode=${encodeURIComponent(code)}`, {
      headers: clientAddress ? { "cf-connecting-ip": clientAddress } : {}
    }));
  }

  async function statusCounts(requests: Array<() => Promise<Response>>): Promise<Map<number, number>> {
    const counts = new Map<number, number>();
    for (const send of requests) {
      const status = (await send()).status;
      counts.set(status, (counts.get(status) ?? 0) + 1);
    }
    return counts;
  }

  it("lets one address's rotating-code flood exhaust only that address's budget", async () => {
    const flood = await statusCounts(
      Array.from({ length: 100 }, () => () => probe(generateJoinInvitationCode(), "203.0.113.7"))
    );
    expect(flood.get(503)).toBe(30);
    expect(flood.get(429)).toBe(70);
    // A different joiner's first probe is still admitted.
    expect((await probe(generateJoinInvitationCode(), "198.51.100.23")).status).toBe(503);
    // One bucket per address, not one per code.
    expect(__anonymousClaimProbeStateForTesting().size).toBe(2);
  });

  it("holds the bucket cap and the window ceiling under a many-address flood", async () => {
    const flood = await statusCounts(
      Array.from({ length: 6000 }, (_, i) => () => probe(generateJoinInvitationCode(), `10.${(i >> 16) & 255}.${(i >> 8) & 255}.${i & 255}`))
    );
    // Exactly one bucket per admitted request, none for refused ones.
    expect(flood.get(503)).toBe(5000);
    expect(flood.get(429)).toBe(1000);
    expect(__anonymousClaimProbeStateForTesting().size).toBe(5000);
    // The flood never touches the verified-principal map, so signed-in claims stay admitted.
    expect(__claimRateLimiterStateForTesting().size).toBe(0);
    expect(claimAttemptAllowed("user_after_flood")).toBe(true);
  });

  it("puts callers without a client-address header in one shared fallback bucket", async () => {
    const shared = await statusCounts(
      Array.from({ length: 31 }, () => () => probe(generateJoinInvitationCode()))
    );
    expect(shared.get(503)).toBe(30);
    expect(shared.get(429)).toBe(1);
    expect(__anonymousClaimProbeStateForTesting().has(ANONYMOUS_CLAIM_FALLBACK_KEY)).toBe(true);
    // A tunnel-stamped caller is not affected by the exhausted fallback bucket.
    expect((await probe(generateJoinInvitationCode(), "203.0.113.7")).status).toBe(503);
  });

  it("ignores X-Forwarded-For when keying anonymous callers", async () => {
    for (let i = 0; i < 30; i += 1) {
      await GET(new Request(`http://localhost/api/agents/claim?invitationCode=${encodeURIComponent(generateJoinInvitationCode())}`, {
        headers: { "x-forwarded-for": `10.0.0.${i}` }
      }));
    }
    // Rotating XFF did not mint buckets: all 30 landed in the shared fallback bucket.
    expect(__anonymousClaimProbeStateForTesting().size).toBe(1);
    expect((await probe(generateJoinInvitationCode())).status).toBe(429);
  });

  it("reopens an exhausted address once the window rolls", async () => {
    for (let i = 0; i < 30; i += 1) await probe(generateJoinInvitationCode(), "203.0.113.7");
    expect((await probe(generateJoinInvitationCode(), "203.0.113.7")).status).toBe(429);
    vi.setSystemTime(PAST_WINDOW);
    expect((await probe(generateJoinInvitationCode(), "203.0.113.7")).status).toBe(503);
  });

  // Review R2-1: one IPv6 host owns a /64, so per-address keys let it mint thousands of buckets.
  it("treats a whole IPv6 /64 as one client, so it cannot exhaust the window ceiling", async () => {
    const flood = await statusCounts(
      Array.from({ length: 6000 }, (_, i) => () =>
        probe(generateJoinInvitationCode(), `2001:db8:abcd:12:${(i >> 8).toString(16)}:${(i & 255).toString(16)}:0:1`))
    );
    expect(flood.get(503)).toBe(30);
    expect(flood.get(429)).toBe(5970);
    expect(__anonymousClaimProbeStateForTesting().size).toBe(1);
    // Another /64, and an IPv4 joiner, are still admitted.
    expect((await probe(generateJoinInvitationCode(), "2001:db8:abcd:13::1")).status).toBe(503);
    expect((await probe(generateJoinInvitationCode(), "198.51.100.23")).status).toBe(503);
  });
});

describe("clientAddressKey", () => {
  it.each([
    ["203.0.113.7", "cf4:203.0.113.7"],
    ["  203.0.113.7  ", "cf4:203.0.113.7"],
    ["010.000.000.001", "cf4:10.0.0.1"],
    // IPv4-mapped IPv6 is the IPv4 client.
    ["::ffff:203.0.113.7", "cf4:203.0.113.7"],
    ["::FFFF:CB00:7107", "cf4:203.0.113.7"],
    ["[::ffff:203.0.113.7]", "cf4:203.0.113.7"],
    // IPv6 keys on its /64, whatever the spelling.
    ["2001:db8:abcd:12::1", "cf6:2001:db8:abcd:12::/64"],
    ["2001:DB8:ABCD:0012:ffff:ffff:ffff:ffff", "cf6:2001:db8:abcd:12::/64"],
    ["2001:0db8:abcd:0012:0000:0000:0000:0001", "cf6:2001:db8:abcd:12::/64"],
    ["[2001:db8:abcd:12::1]", "cf6:2001:db8:abcd:12::/64"],
    ["fe80::1%en0", "cf6:fe80:0:0:0::/64"],
    ["[fe80::1%25en0]", "cf6:fe80:0:0:0::/64"],
    ["[fe80::1]%en0", "cf6:fe80:0:0:0::/64"],
    ["[::ffff:203.0.113.7]%en0", "cf4:203.0.113.7"],
    ["::1", "cf6:0:0:0:0::/64"],
    ["64:ff9b::203.0.113.7", "cf6:64:ff9b:0:0::/64"],
    ["2001:db8::", "cf6:2001:db8:0:0::/64"]
  ])("keys %j as %s", (raw, key) => {
    expect(clientAddressKey(raw)).toBe(key);
  });

  it.each([
    "",
    "   ",
    "203.0.113",
    "203.0.113.256",
    "203.0.113.7.1",
    "203.0.113.7, 10.0.0.1",
    "2001:db8::1::2",
    "2001:db8:abcd:12:1:2:3:4:5",
    "2001:db8:abcd:12:1:2:3",
    "12345::1",
    "gggg::1",
    ":1:2:3:4:5:6:7",
    "::ffff:203.0.113.256",
    "fe80::1%",
    "[fe80::1%]",
    "[fe80::1%en0",
    "[fe80::1]%",
    "localhost",
    "a".repeat(65)
  ])("rejects %j", (raw) => {
    expect(clientAddressKey(raw)).toBeUndefined();
  });

  it("maps two addresses in one /64 to one key and different /64s to different keys", () => {
    expect(clientAddressKey("2001:db8:1:2::a")).toBe(clientAddressKey("2001:db8:1:2:ffff::b"));
    expect(clientAddressKey("2001:db8:1:2::a")).not.toBe(clientAddressKey("2001:db8:1:3::a"));
  });
});

describe("anonymousClaimClientKey", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    __resetClaimRateLimiterForTesting();
  });

  it.each([
    [{ "cf-connecting-ip": "203.0.113.7" }, "cf4:203.0.113.7"],
    [{ "cf-connecting-ip": "  2001:DB8::1  " }, "cf6:2001:db8:0:0::/64"],
    [{}, ANONYMOUS_CLAIM_FALLBACK_KEY],
    [{ "cf-connecting-ip": "" }, ANONYMOUS_CLAIM_FALLBACK_KEY],
    [{ "cf-connecting-ip": "a".repeat(65) }, ANONYMOUS_CLAIM_FALLBACK_KEY],
    [{ "cf-connecting-ip": "203.0.113.7, 10.0.0.1" }, ANONYMOUS_CLAIM_FALLBACK_KEY],
    [{ "cf-connecting-ip": "not-an-address" }, ANONYMOUS_CLAIM_FALLBACK_KEY],
    [{ "x-forwarded-for": "203.0.113.7" }, ANONYMOUS_CLAIM_FALLBACK_KEY]
  ] as const)("keys %j as %s", (headers, key) => {
    expect(anonymousClaimClientKey(new Headers(headers as Record<string, string>))).toBe(key);
  });

  it("warns once when production callers must share the fallback bucket", () => {
    vi.stubEnv("NODE_ENV", "production");
    const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    expect(anonymousClaimClientKey(new Headers())).toBe(ANONYMOUS_CLAIM_FALLBACK_KEY);
    expect(anonymousClaimClientKey(new Headers({ "cf-connecting-ip": "invalid" }))).toBe(
      ANONYMOUS_CLAIM_FALLBACK_KEY
    );

    expect(warning).toHaveBeenCalledOnce();
    expect(warning).toHaveBeenCalledWith(
      "anonymous claim metering has no cf-connecting-ip, so all anonymous callers share one bucket; configure a trusted client-address header."
    );
  });

  it.each(["test", "development"])("does not warn in %s", (environment) => {
    vi.stubEnv("NODE_ENV", environment);
    const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    anonymousClaimClientKey(new Headers());

    expect(warning).not.toHaveBeenCalled();
  });
});

// Round-1 review BLOCKER-1 (GPF `7e6c0eb35`): the anonymous GET invitation probe shared one
// process-global budget with the authenticated claim paths, so a rotating unauthenticated caller
// could exhaust the window and deny every signed-in user their claim. The budgets are separate
// limiter instances.
describe("claim budgets are separated by principal class", () => {
  const NOW = Date.UTC(2026, 8, 22, 12, 0, 0);

  beforeEach(() => __resetClaimRateLimiterForTesting());
  afterEach(() => __resetClaimRateLimiterForTesting());

  it("does not let anonymous probes drain the authenticated claim budget", () => {
    // Far more rotating anonymous keys than the anonymous window ceiling tolerates.
    for (let i = 0; i < 6000; i += 1) anonymousClaimProbeAllowed(`cf:client-${i}`, NOW);
    expect(claimAttemptAllowed("user_real", NOW)).toBe(true);
  });

  it("does not let authenticated claim traffic drain the anonymous probe budget", () => {
    for (let i = 0; i < 2000; i += 1) claimAttemptAllowed(`user-${i}`, NOW);
    expect(anonymousClaimProbeAllowed("cf:client-fresh", NOW)).toBe(true);
  });

  it("does not let pre-verification bearer lookups drain the anonymous probe budget", () => {
    for (let i = 0; i < 40; i += 1) verificationLookupAllowed("cf:client-shared", NOW);
    expect(verificationLookupAllowed("cf:client-shared", NOW)).toBe(false);
    expect(anonymousClaimProbeAllowed("cf:client-shared", NOW)).toBe(true);
  });

  it("still rate-limits a single anonymous client address", () => {
    const verdicts = Array.from({ length: 31 }, () => anonymousClaimProbeAllowed("cf:client-repeat", NOW));
    expect(verdicts.filter(Boolean)).toHaveLength(30);
    expect(verdicts[30]).toBe(false);
    expect(__anonymousClaimProbeStateForTesting().has("cf:client-repeat")).toBe(true);
    // The authenticated and bearer-lookup maps never saw the anonymous key.
    expect(__claimRateLimiterStateForTesting().has("cf:client-repeat")).toBe(false);
    expect(__verificationLookupStateForTesting().has("cf:client-repeat")).toBe(false);
  });
});
