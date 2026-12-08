import { describe, expect, it } from "vitest";
import { BoundedWindowLimiter } from "../lib/bounded-window-limiter";

describe("bounded process limiter", () => {
  it("caps the bucket map under a rotating key flood and reclaims it next window", () => {
    // Every `false` below is the maxBuckets ceiling, not the global one — the global property
    // has its own case ("stops admitting once the global ceiling is reached").
    const limiter = new BoundedWindowLimiter({ windowMs: 1000, perKey: 2, global: 5, maxBuckets: 3 });
    expect([0,1,2,3,4,5].map((i) => limiter.allow(`key-${i}`, 100))).toEqual([true,true,true,false,false,false]);
    expect(limiter.inspect().size).toBe(3);
    expect(limiter.allow("new-window", 1100)).toBe(true);
    expect(limiter.inspect().size).toBe(1);
  });
  it("retains per-principal limits inside the global budget", () => {
    const limiter = new BoundedWindowLimiter({ windowMs: 1000, perKey: 2, global: 10, maxBuckets: 3 });
    expect([1,2,3].map(() => limiter.allow("principal", 100))).toEqual([true,true,false]);
    expect(limiter.allow("another", 100)).toBe(true);
  });
  it("stops admitting once the global ceiling is reached", () => {
    // maxBuckets is deliberately slack here, so only the global counter can produce the `false`.
    const limiter = new BoundedWindowLimiter({ windowMs: 1000, perKey: 10, global: 3, maxBuckets: 64 });
    expect([0,1,2,3].map((i) => limiter.allow(`key-${i}`, 100))).toEqual([true,true,true,false]);
    // A window roll releases the global budget again.
    expect(limiter.allow("key-3", 1100)).toBe(true);
  });
  it("does not charge the global budget for a request its per-key limit rejects", () => {
    const limiter = new BoundedWindowLimiter({ windowMs: 1000, perKey: 2, global: 10, maxBuckets: 8 });
    // 2 admitted, 8 rejected by the per-key limit. A rejected request must cost nothing globally.
    for (let i = 0; i < 10; i += 1) limiter.allow("noisy", 100);
    expect(limiter.allow("victim", 100)).toBe(true);
  });
  it("does not charge the global budget for a request the bucket ceiling rejects", () => {
    const limiter = new BoundedWindowLimiter({ windowMs: 1000, perKey: 5, global: 4, maxBuckets: 2 });
    expect([0,1,2,3].map((i) => limiter.allow(`key-${i}`, 100))).toEqual([true,true,false,false]);
    // key-2/key-3 were refused for want of a bucket, so the two keys that do hold buckets still
    // have global budget to spend.
    expect([limiter.allow("key-0", 100), limiter.allow("key-1", 100)]).toEqual([true, true]);
  });
  it("keeps one key's throttled traffic from denying a different key", () => {
    // The production claim policy shape: a single rotating caller must not be able to lock the
    // window shut for everyone else.
    const limiter = new BoundedWindowLimiter({ windowMs: 600_000, perKey: 5, global: 20, maxBuckets: 1000 });
    for (let i = 0; i < 100; i += 1) limiter.allow("attacker", 1_000);
    expect(limiter.allow("victim", 1_000)).toBe(true);
  });
});

describe("bounded process limiter edge cases", () => {
  it.each([
    ["an empty key", "", 100],
    ["a key longer than 1024 chars", "k".repeat(1025), 100],
    ["a NaN clock", "key", Number.NaN],
    ["an infinite clock", "key", Number.POSITIVE_INFINITY]
  ])("refuses %s without allocating a bucket or spending budget", (_label, key, now) => {
    const limiter = new BoundedWindowLimiter({ windowMs: 1000, perKey: 5, global: 1, maxBuckets: 4 });
    expect(limiter.allow(key, now)).toBe(false);
    expect(limiter.inspect().size).toBe(0);
    // The single global slot is still free for a well-formed request.
    expect(limiter.allow("well-formed", 100)).toBe(true);
  });

  it("accepts a key of exactly 1024 chars", () => {
    const limiter = new BoundedWindowLimiter({ windowMs: 1000, perKey: 5, global: 5, maxBuckets: 4 });
    expect(limiter.allow("k".repeat(1024), 100)).toBe(true);
  });

  it("reclaims expired buckets in bounded batches rather than in one O(n) pass", () => {
    const limiter = new BoundedWindowLimiter({ windowMs: 1000, perKey: 5, global: 1000, maxBuckets: 200 });
    for (let i = 0; i < 200; i += 1) limiter.allow(`key-${i}`, 100);
    expect(limiter.inspect().size).toBe(200);
    // Every bucket has expired, but one call inspects at most 64 of them.
    expect(limiter.allow("next-window", 1100)).toBe(true);
    expect(limiter.inspect().size).toBe(200 - 64 + 1);
    // Later calls keep draining until only live buckets remain.
    for (let i = 0; i < 3; i += 1) limiter.allow("next-window", 1100);
    expect(limiter.inspect().size).toBe(1);
  });

  it("stops the sweep at the first live bucket and keeps a renewed key in expiry order", () => {
    const limiter = new BoundedWindowLimiter({ windowMs: 1000, perKey: 5, global: 100, maxBuckets: 10 });
    limiter.allow("a", 0);
    limiter.allow("b", 500);
    // `a` expired at 1000: the sweep reclaims it and the renewed `a` lands behind `b`.
    expect(limiter.allow("a", 1000)).toBe(true);
    // At 1500 `b` has expired but the renewed `a` (resets at 2000) has not.
    expect(limiter.allow("c", 1500)).toBe(true);
    expect(limiter.inspect().has("b")).toBe(false);
    expect(limiter.inspect().has("a")).toBe(true);
    expect(limiter.inspect().size).toBe(2);
  });

  it("gives an expired key a fresh per-key allowance", () => {
    const limiter = new BoundedWindowLimiter({ windowMs: 1000, perKey: 1, global: 100, maxBuckets: 10 });
    expect([limiter.allow("k", 100), limiter.allow("k", 200)]).toEqual([true, false]);
    expect(limiter.allow("k", 1100)).toBe(true);
  });

  it("clear() drops every bucket and the spent global budget", () => {
    const limiter = new BoundedWindowLimiter({ windowMs: 1000, perKey: 5, global: 1, maxBuckets: 10 });
    expect([limiter.allow("a", 100), limiter.allow("b", 100)]).toEqual([true, false]);
    limiter.clear();
    expect(limiter.inspect().size).toBe(0);
    expect(limiter.allow("b", 100)).toBe(true);
  });
});
