// Bounded fixed-window rate limiter for a single server process. It trusts no client address.
//
// Three ceilings, each with a distinct job:
// - `perKey`: admitted requests per key per window (the brute-force gate for one principal).
// - `global`: admitted requests across ALL keys per window. It bounds the total load a rotating
//   set of keys can buy, which the per-key limit cannot.
// - `maxBuckets`: live entries in the bucket map, so a key flood cannot grow memory without bound.
//
// Only an ADMITTED request spends global budget (GPF `61c09fb52`): charging on rejection turned the
// shared ceiling into a denial-of-service lever, because a caller already throttled by its own
// per-key limit (or refused a bucket) kept draining the window every other principal draws from.
export type BoundedWindowPolicy = {
  windowMs: number;
  perKey: number;
  global: number;
  maxBuckets: number;
};

// Expired buckets reclaimed per call. The sweep is bounded so a flood cannot make one request O(n).
const SWEEP_BATCH = 64;
const MAX_KEY_LENGTH = 1024;

export class BoundedWindowLimiter {
  private readonly buckets = new Map<string, { count: number; resetAt: number }>();
  private global = { count: 0, resetAt: 0 };

  constructor(private readonly policy: BoundedWindowPolicy) {}

  allow(key: string, now = Date.now()): boolean {
    if (!Number.isFinite(now) || !key || key.length > MAX_KEY_LENGTH) return false;
    if (this.global.resetAt <= now) this.global = { count: 0, resetAt: now + this.policy.windowMs };
    if (this.global.count >= this.policy.global) return false;
    // Every bucket is (re)inserted with resetAt = now + windowMs, so Map insertion order is expiry
    // order: the sweep can stop at the first live bucket.
    let inspected = 0;
    for (const [candidate, bucket] of this.buckets) {
      if (inspected++ >= SWEEP_BATCH || bucket.resetAt > now) break;
      this.buckets.delete(candidate);
    }
    const current = this.buckets.get(key);
    if (current && current.resetAt > now) {
      if (current.count >= this.policy.perKey) return false;
      current.count += 1;
      this.global.count += 1;
      return true;
    }
    // Delete before re-inserting so a renewed key moves to the tail and keeps the expiry order.
    this.buckets.delete(key);
    if (this.buckets.size >= this.policy.maxBuckets) return false;
    this.buckets.set(key, { count: 1, resetAt: now + this.policy.windowMs });
    this.global.count += 1;
    return true;
  }

  inspect(): { size: number; has: (key: string) => boolean } {
    return { size: this.buckets.size, has: (key: string) => this.buckets.has(key) };
  }

  clear(): void {
    this.buckets.clear();
    this.global = { count: 0, resetAt: 0 };
  }
}
