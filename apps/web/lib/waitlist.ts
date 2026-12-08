// Pre-launch waitlist capture: validation, honeypot filtering, and abuse limiting.
//
// Pure + I/O-free so the whole decision surface is unit-testable. The route module does the
// Supabase insert and the Resend sync; everything that decides WHETHER to accept lives here.
//
// This is the one unauthenticated, publicly-reachable write endpoint in the app, so it gets
// its own gate rather than borrowing the authenticated claim limiter.

import { normalizeEmail } from "./access-control";

const WINDOW_MS = 10 * 60 * 1000;
/** Per-IP submissions allowed per window. Generous — a human retypes a typo a few times. */
const MAX_PER_KEY = 8;
/** Global backstop: even if every request rotates its IP, this caps total inserts per window. */
const MAX_GLOBAL = 500;
/** Hard ceiling on distinct buckets so key rotation cannot grow the map without bound. */
const MAX_BUCKETS = 10_000;

const buckets = new Map<string, { count: number; resetAt: number }>();
let globalBucket = { count: 0, resetAt: 0 };

/**
 * Build optional client timing telemetry. The effect that initializes renderedAt runs after
 * hydration, so a submit that reaches the handler before then has no trustworthy duration.
 * This signal is observational only: autofill and password managers can legitimately submit
 * immediately, so elapsed time must never decide whether the server persists an address.
 */
export function waitlistElapsedMs(renderedAt: number, now = Date.now()): number | undefined {
  if (!Number.isFinite(renderedAt) || renderedAt <= 0 || !Number.isFinite(now) || now < renderedAt) {
    return undefined;
  }
  return now - renderedAt;
}

function prune(now: number): void {
  for (const [key, bucket] of buckets) {
    if (bucket.resetAt <= now) buckets.delete(key);
  }
}

/**
 * Per-IP + global sliding gate. Returns false once either limit is hit.
 *
 * The per-key half is best-effort: the key comes from a header, and headers are ultimately
 * client-influenced. That is exactly why the global counter exists — it is unspoofable, so
 * rotating IPs buys volume only up to MAX_GLOBAL per window.
 */
export function waitlistSubmissionAllowed(key: string, now = Date.now()): boolean {
  prune(now);

  if (globalBucket.resetAt <= now) {
    globalBucket = { count: 0, resetAt: now + WINDOW_MS };
  }
  if (globalBucket.count >= MAX_GLOBAL) return false;

  const current = buckets.get(key);
  if (!current || current.resetAt <= now) {
    // Refuse to mint new buckets past the ceiling; the global counter still governs.
    if (!current && buckets.size >= MAX_BUCKETS) {
      globalBucket.count += 1;
      return true;
    }
    buckets.set(key, { count: 1, resetAt: now + WINDOW_MS });
    globalBucket.count += 1;
    return true;
  }
  if (current.count >= MAX_PER_KEY) return false;
  current.count += 1;
  globalBucket.count += 1;
  return true;
}

export function __resetWaitlistLimiterForTesting(): void {
  buckets.clear();
  globalBucket = { count: 0, resetAt: 0 };
}

export function __waitlistLimiterStateForTesting(): { size: number; globalCount: number } {
  return { size: buckets.size, globalCount: globalBucket.count };
}

export type WaitlistVerdict =
  | { action: "accept"; email: string }
  // A bot tripped a trap. Answer 200 as if it worked: telling a scraper exactly which signal
  // caught it is free tuning data for the next attempt.
  | { action: "silent-drop"; reason: "honeypot" }
  | { action: "reject"; status: 400 | 429; error: string };

/**
 * Decide what to do with one submission. Order matters: traps are checked before the rate
 * limiter so bot traffic never consumes a legitimate visitor's budget.
 */
export function evaluateWaitlistSubmission(
  body: unknown,
  options: { rateLimitKey: string; now?: number }
): WaitlistVerdict {
  const input = (body && typeof body === "object" && !Array.isArray(body) ? body : {}) as Record<
    string,
    unknown
  >;

  const honeypot = input.company;
  if (typeof honeypot === "string" && honeypot.trim().length > 0) {
    return { action: "silent-drop", reason: "honeypot" };
  }

  // `elapsedMs` is client telemetry, never an admission signal. Autofill, password managers,
  // hydration races, and synthetic accessibility input can all produce a legitimate zero or
  // near-zero duration.

  if (typeof input.email !== "string") {
    return { action: "reject", status: 400, error: "Enter your email address." };
  }
  const email = normalizeEmail(input.email);
  if (!email) {
    return { action: "reject", status: 400, error: "That doesn't look like a valid email address." };
  }

  if (!waitlistSubmissionAllowed(options.rateLimitKey, options.now)) {
    return { action: "reject", status: 429, error: "Too many attempts. Try again in a few minutes." };
  }

  return { action: "accept", email };
}

/**
 * Best-effort client IP for the limiter. `cf-connecting-ip` is stamped by Cloudflare and, since
 * Serai is reachable ONLY through the tunnel, cannot be set by the origin caller. XFF is the
 * local-dev fallback and is treated as untrusted — hence the global backstop above.
 */
export function waitlistRateLimitKey(headers: Headers): string {
  const cf = headers.get("cf-connecting-ip")?.trim();
  if (cf) return `cf:${cf}`;
  const forwarded = headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  if (forwarded) return `xff:${forwarded}`;
  return "unknown";
}
