import { describe, expect, it } from "vitest";
import { MICRO_FROZEN_NOW, withFrozenClock } from "../../src/micro/clock.js";

describe("withFrozenClock", () => {
  it("freezes Date.now() and the no-arg new Date() to the fixed instant", () => {
    const fixed = new Date(MICRO_FROZEN_NOW).getTime();
    withFrozenClock(MICRO_FROZEN_NOW, () => {
      expect(Date.now()).toBe(fixed);
      expect(new Date().getTime()).toBe(fixed);
      expect(new Date().toISOString()).toBe(MICRO_FROZEN_NOW);
    });
  });

  it("preserves multi-arg Date construction (no Invalid Date from padded undefineds)", () => {
    withFrozenClock(MICRO_FROZEN_NOW, () => {
      const d = new Date(2026, 5, 17); // 2026-06-17 local
      expect(Number.isNaN(d.getTime())).toBe(false);
      expect(d.getFullYear()).toBe(2026);
      expect(d.getMonth()).toBe(5);
      expect(d.getDate()).toBe(17);
      // 1-arg (ISO) still parses correctly through the frozen subclass.
      expect(new Date("2025-01-02T03:04:05.000Z").getUTCFullYear()).toBe(2025);
    });
  });

  it("restores the real clock afterwards (even if fn throws)", () => {
    const fixed = new Date(MICRO_FROZEN_NOW).getTime();
    expect(() =>
      withFrozenClock(MICRO_FROZEN_NOW, () => {
        throw new Error("boom");
      })
    ).toThrow("boom");
    // After restore the real clock advances and is not pinned to the fixed instant.
    expect(Date.now()).not.toBe(fixed);
  });

  it("returns the function result", () => {
    expect(withFrozenClock(MICRO_FROZEN_NOW, () => 42)).toBe(42);
  });
});
