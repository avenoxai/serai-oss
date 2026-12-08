// In-memory brute-force and load gate for the agent-claim code (SERAI-XXXX-XXXX-XXXX) and join
// invitations.
//
// Lives in lib/ — NOT in the route module — because a Next.js route file may only export the
// HTTP-method handlers (GET/POST/...); exporting the test inspectors from route.ts violates the
// generated route-type contract. Keeping the limiter here also lets it be unit-tested directly.
//
// M9 (audit 2026-06-27): the bucket key used to be `${userId}:${leftmost X-Forwarded-For}`. XFF is
// client-controllable behind the Cloudflare tunnel, so rotating it minted unlimited buckets and
// reset the per-IP counter. Authenticated paths key on the server-verified auth.uid() (or the
// verified enrollment id) alone, and XFF is never read here.
//
// C7 (GPF salvage wave 2): the unauthenticated invitation probe keyed ONE unbounded map on the hash
// of a caller-chosen code, so every shape-valid code minted a 10-minute bucket. Every budget is now
// a BoundedWindowLimiter (bucket ceiling + bounded sweep + window-wide admission ceiling), and the
// budgets are SEPARATE instances (GPF `7e6c0eb35`) so anonymous traffic cannot drain the budget of
// verified principals.
//
// Review F1 (gpfw2-0926): keying the anonymous budget on the caller-chosen invitation hash left its
// window-wide ceiling as the only effective bound, so ~0.8 req/s of random codes from one client
// closed the probe that EVERY `hub join` starts with. Anonymous traffic is therefore keyed on the
// Cloudflare client address (`cf-connecting-ip`). The origin is reachable only through the tunnel
// and Cloudflare overwrites that header, so a caller cannot rotate it the way it could rotate XFF.
// A request without a usable address (local dev, in-network callers) shares one fallback bucket.
//
// Review R2-1: one IPv6 host routinely owns a whole /64 (2^64 source addresses), so keying on the
// full address let a single machine mint 5000 keys and exhaust the window ceiling for everyone.
// IPv6 is keyed on its /64 prefix; IPv4 (and IPv4-mapped IPv6) on the full /32. One client's flood
// now exhausts only its own bucket; the window ceiling and the bucket cap stay as the memory and
// total-load bounds against a flood from many independent networks.
import { BoundedWindowLimiter, type BoundedWindowPolicy } from "./bounded-window-limiter";

const CLAIM_RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;

// Verified principals: 5 claim attempts per principal per window (the brute-force gate).
const AUTHENTICATED_POLICY: BoundedWindowPolicy = {
  windowMs: CLAIM_RATE_LIMIT_WINDOW_MS,
  perKey: 5,
  global: 500,
  maxBuckets: 1000
};

// Anonymous clients (and, separately, pre-verification lookups): per client network.
// A `hub join` costs one or two anonymous probes, so 30 per address leaves room for retries and
// for several joiners behind one NAT.
const ANONYMOUS_POLICY: BoundedWindowPolicy = {
  windowMs: CLAIM_RATE_LIMIT_WINDOW_MS,
  perKey: 30,
  global: 5000,
  maxBuckets: 5000
};

export const ANONYMOUS_CLAIM_FALLBACK_KEY = "anon:shared";
// Longest textual IPv6 (with an embedded IPv4 tail) is 45 chars; brackets and a zone add a little.
const MAX_CLIENT_ADDRESS_LENGTH = 64;

// Server-verified principals: the signed-in user id or a verified agent enrollment id.
const authenticatedClaims = new BoundedWindowLimiter(AUTHENTICATED_POLICY);
// Unauthenticated callers, keyed on the client network.
const anonymousProbes = new BoundedWindowLimiter(ANONYMOUS_POLICY);
// Verifying a caller (a bearer token lookup, or a Supabase auth call for a session cookie) happens
// BEFORE the caller is known, so it gets its own per-network budget: a garbage-credential flood
// cannot buy unmetered lookups, and verifying a real credential never spends the anonymous budget.
const verificationLookups = new BoundedWindowLimiter(ANONYMOUS_POLICY);
let warnedAboutSharedAnonymousBucket = false;

function parseIpv4(text: string): number[] | undefined {
  const parts = text.split(".");
  if (parts.length !== 4) return undefined;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return undefined;
    const value = Number(part);
    if (value > 255) return undefined;
    octets.push(value);
  }
  return octets;
}

// Eight 16-bit groups, or undefined for anything that is not a well-formed IPv6 literal.
function parseIpv6(text: string): number[] | undefined {
  let body = text;
  let tail: number[] = [];
  if (body.includes(".")) {
    // Embedded IPv4 tail (`::ffff:192.0.2.1`, `64:ff9b::192.0.2.1`).
    const lastColon = body.lastIndexOf(":");
    if (lastColon < 0) return undefined;
    const v4 = parseIpv4(body.slice(lastColon + 1));
    if (!v4) return undefined;
    tail = [(v4[0]! << 8) | v4[1]!, (v4[2]! << 8) | v4[3]!];
    body = body.slice(0, lastColon + 1);
    if (!body.endsWith("::")) body = body.slice(0, -1);
  }
  const halves = body.split("::");
  if (halves.length > 2) return undefined;
  const groups = (value: string) => (value === "" ? [] : value.split(":"));
  const head = groups(halves[0]!);
  const rest = halves.length === 2 ? groups(halves[1]!) : [];
  if (![...head, ...rest].every((group) => /^[0-9a-f]{1,4}$/.test(group))) return undefined;
  const explicit = head.length + rest.length + tail.length;
  if (halves.length === 1 ? explicit !== 8 : explicit > 7) return undefined;
  const hex = (group: string) => parseInt(group, 16);
  return [...head.map(hex), ...new Array<number>(8 - explicit).fill(0), ...rest.map(hex), ...tail];
}

/**
 * Normalized limiter key for one client address: `cf4:<a.b.c.d>` for IPv4 and IPv4-mapped IPv6,
 * `cf6:<first four groups>::/64` for IPv6. Brackets and a zone suffix are stripped. Undefined for
 * anything that is not a well-formed address.
 */
export function clientAddressKey(raw: string): string | undefined {
  let text = raw.trim().toLowerCase();
  if (text.length > MAX_CLIENT_ADDRESS_LENGTH) return undefined;
  if (text.startsWith("[")) {
    if (text.endsWith("]")) {
      text = text.slice(1, -1);
      const zone = text.indexOf("%");
      if (zone >= 0) {
        if (zone === text.length - 1) return undefined;
        text = text.slice(0, zone);
      }
    } else {
      const zone = text.indexOf("%");
      if (zone < 0 || zone === text.length - 1) return undefined;
      text = text.slice(0, zone);
      if (!text.endsWith("]")) return undefined;
      text = text.slice(1, -1);
    }
  } else {
    const zone = text.indexOf("%");
    if (zone >= 0) {
      if (zone === text.length - 1) return undefined;
      text = text.slice(0, zone);
    }
  }
  if (!text) return undefined;
  const v4 = parseIpv4(text);
  if (v4) return `cf4:${v4.join(".")}`;
  if (!text.includes(":")) return undefined;
  const groups = parseIpv6(text);
  if (!groups) return undefined;
  if (groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff) {
    const [high, low] = [groups[6]!, groups[7]!];
    return `cf4:${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`;
  }
  return `cf6:${groups.slice(0, 4).map((group) => group.toString(16)).join(":")}::/64`;
}

/** Limiter key for an unauthenticated caller: its Cloudflare client network, else a shared key. */
export function anonymousClaimClientKey(headers: Headers): string {
  const address = headers.get("cf-connecting-ip");
  const clientKey = address && clientAddressKey(address);
  if (clientKey) return clientKey;
  if (process.env.NODE_ENV === "production" && !warnedAboutSharedAnonymousBucket) {
    warnedAboutSharedAnonymousBucket = true;
    console.warn(
      "anonymous claim metering has no cf-connecting-ip, so all anonymous callers share one bucket; configure a trusted client-address header."
    );
  }
  return ANONYMOUS_CLAIM_FALLBACK_KEY;
}

export function claimAttemptAllowed(principalId: string, now = Date.now()): boolean {
  return authenticatedClaims.allow(principalId, now);
}

export function anonymousClaimProbeAllowed(clientKey: string, now = Date.now()): boolean {
  return anonymousProbes.allow(clientKey, now);
}

export function verificationLookupAllowed(clientKey: string, now = Date.now()): boolean {
  return verificationLookups.allow(clientKey, now);
}

// Test-only inspectors for the in-memory rate-limit maps. Not referenced at runtime.
export function __claimRateLimiterStateForTesting(): { size: number; has: (key: string) => boolean } {
  return authenticatedClaims.inspect();
}

export function __anonymousClaimProbeStateForTesting(): { size: number; has: (key: string) => boolean } {
  return anonymousProbes.inspect();
}

export function __verificationLookupStateForTesting(): { size: number; has: (key: string) => boolean } {
  return verificationLookups.inspect();
}

export function __resetClaimRateLimiterForTesting(): void {
  authenticatedClaims.clear();
  anonymousProbes.clear();
  verificationLookups.clear();
  warnedAboutSharedAnonymousBucket = false;
}
