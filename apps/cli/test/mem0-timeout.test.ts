import { describe, expect, it } from "vitest";
import {
  mem0BootTimeoutMs,
  MEM0_BOOT_TIMEOUT_DEFAULT_MS,
  MEM0_CONTEXT_TIMEOUT_MS
} from "../src/mem0-timeout.js";

const env = (value?: string): NodeJS.ProcessEnv =>
  value === undefined ? {} : { SERAI_MEM0_BOOT_TIMEOUT_MS: value };

describe("mem0BootTimeoutMs", () => {
  it("returns the default when the override is unset or blank", () => {
    expect(mem0BootTimeoutMs(env())).toBe(MEM0_BOOT_TIMEOUT_DEFAULT_MS);
    expect(mem0BootTimeoutMs(env(""))).toBe(MEM0_BOOT_TIMEOUT_DEFAULT_MS);
    expect(mem0BootTimeoutMs(env("   "))).toBe(MEM0_BOOT_TIMEOUT_DEFAULT_MS);
  });

  it.each(["abc", "NaN", "Infinity", "1e", "12px", "-1", "-500", "0", "0.4"])(
    "falls back to the default on invalid/sub-1 input %p",
    (value) => {
      expect(mem0BootTimeoutMs(env(value))).toBe(MEM0_BOOT_TIMEOUT_DEFAULT_MS);
    }
  );

  it.each([
    ["1", 1],
    ["200", 200],
    ["350.9", 350],
    ["1500", 1500]
  ])("honors a valid override %p (floored to an integer)", (value, expected) => {
    expect(mem0BootTimeoutMs(env(value))).toBe(expected);
  });

  it("clamps an over-large override to the explicit-read deadline (no unbounded timer)", () => {
    expect(mem0BootTimeoutMs(env("1501"))).toBe(MEM0_CONTEXT_TIMEOUT_MS);
    expect(mem0BootTimeoutMs(env("999999"))).toBe(MEM0_CONTEXT_TIMEOUT_MS);
    expect(mem0BootTimeoutMs(env(String(Number.MAX_SAFE_INTEGER)))).toBe(MEM0_CONTEXT_TIMEOUT_MS);
  });

  it("never resolves above the explicit-read deadline or below 1ms (invariant)", () => {
    for (const v of [undefined, "", "abc", "-5", "0", "250", "9e9"]) {
      const ms = mem0BootTimeoutMs(env(v));
      expect(ms).toBeGreaterThanOrEqual(1);
      expect(ms).toBeLessThanOrEqual(MEM0_CONTEXT_TIMEOUT_MS);
    }
  });

  it("keeps the boot default strictly tighter than the explicit-read deadline", () => {
    expect(MEM0_BOOT_TIMEOUT_DEFAULT_MS).toBeLessThan(MEM0_CONTEXT_TIMEOUT_MS);
  });
});
