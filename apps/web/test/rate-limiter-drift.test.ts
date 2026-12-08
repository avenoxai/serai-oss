import { describe, expect, it } from "vitest";
import { BoundedWindowLimiter } from "../lib/bounded-window-limiter";

// The limiter takes `now` from the caller (Date.now() in production), so a wall clock that is
// stepped backwards reaches it as a smaller `now` than an earlier call saw. These cases pin what
// must hold across such a step: the limiter stays closed and bounded, and it recovers by itself.
describe("BoundedWindowLimiter across a backward clock step", () => {
  it("reclaims expired buckets at the bucket ceiling when the clock only moves forward", () => {
    const limiter = new BoundedWindowLimiter({ windowMs: 1000, perKey: 10, global: 100, maxBuckets: 2 });
    expect([limiter.allow("key1", 100), limiter.allow("key2", 100)]).toEqual([true, true]);
    expect(limiter.allow("key3", 2000)).toBe(true);
    expect(limiter.inspect().size).toBe(1);
  });

  it("does not hand a throttled key a fresh allowance when the clock steps back", () => {
    const limiter = new BoundedWindowLimiter({ windowMs: 1000, perKey: 1, global: 100, maxBuckets: 4 });
    expect(limiter.allow("principal", 10_000)).toBe(true);
    expect([limiter.allow("principal", 5_000), limiter.allow("principal", 0)]).toEqual([false, false]);
  });

  it("does not release the spent global budget when the clock steps back", () => {
    const limiter = new BoundedWindowLimiter({ windowMs: 1000, perKey: 5, global: 2, maxBuckets: 8 });
    expect([limiter.allow("a", 10_000), limiter.allow("b", 10_000)]).toEqual([true, true]);
    expect(limiter.allow("c", 5_000)).toBe(false);
    expect(limiter.inspect().size).toBe(2);
  });

  it("never holds more than maxBuckets entries while the clock moves in both directions", () => {
    const limiter = new BoundedWindowLimiter({ windowMs: 1000, perKey: 5, global: 10_000, maxBuckets: 3 });
    const clock = [10_000, 5_000, 5_500, 9_000, 4_000, 6_100, 12_000, 2_000, 12_500, 13_100];
    clock.forEach((now, step) => {
      for (let i = 0; i < 6; i += 1) limiter.allow(`key-${step}-${i}`, now);
      expect(limiter.inspect().size).toBeLessThanOrEqual(3);
    });
  });

  it("gives a key inserted after the step a fresh allowance once its own window has passed", () => {
    const limiter = new BoundedWindowLimiter({ windowMs: 1000, perKey: 1, global: 100, maxBuckets: 2 });
    limiter.allow("head", 10_000);
    expect([limiter.allow("late", 5_000), limiter.allow("late", 5_500)]).toEqual([true, false]);
    // `late` expired at 6000; `head` (resets at 11000) is still live in front of it.
    expect(limiter.allow("late", 7_000)).toBe(true);
    expect(limiter.inspect().size).toBe(2);
  });

  it("drains every bucket left behind by the step once the clock passes the head's reset", () => {
    const limiter = new BoundedWindowLimiter({ windowMs: 1000, perKey: 5, global: 100, maxBuckets: 2 });
    limiter.allow("head", 10_000);
    limiter.allow("late", 5_000);
    expect(limiter.allow("fresh", 11_000)).toBe(true);
    expect(limiter.inspect().has("head")).toBe(false);
    expect(limiter.inspect().has("late")).toBe(false);
    expect(limiter.inspect().size).toBe(1);
  });

  // TODO(suite-author): possible source limitation — the sweep stops at the first live bucket, so
  // after a backward step a bucket that expired behind a still-live head keeps its slot until the
  // head expires, and a new key can be refused at the ceiling for up to step + windowMs. It fails
  // closed and heals by itself; changing it is a design choice for the limiter's owner.
  it.todo("reclaims a bucket that expired behind a still-live head after a backward clock step");
});
