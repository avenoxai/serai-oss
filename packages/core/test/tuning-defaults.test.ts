import { describe, expect, it } from "vitest";
import { resolveEmissionProfile, resolveEmissionRawTokenCap } from "../src/emission/index.js";
import { DEFAULT_TUNING, PROMOTED_TUNING_OVERRIDE_KEYS, validateTuningRegistry } from "../src/tuning/index.js";

const EXPECTED = {
  "emission.filesystemSessionStartColdMaxRawTokens": 600,
  "emission.filesystemSessionStartWarmMaxRawTokens": 120,
  "emission.changedPromptMaxRawTokens": 200,
  "emission.mcpSessionStartMaxRawTokens": 4_000,
  "emission.mcpEagerManifestMaxRawTokens": 1_800
} as const;

describe("final-emission profile defaults", () => {
  it("registers the distinct exact-R profiles without relabeling the legacy optional M budget", () => {
    for (const [key, expected] of Object.entries(EXPECTED)) {
      expect(DEFAULT_TUNING.knobs[key]?.value).toBe(expected);
      expect(DEFAULT_TUNING.knobs[key]?.subsystem).toBe("emission");
      expect(PROMOTED_TUNING_OVERRIDE_KEYS).toContain(key);
    }
    expect(DEFAULT_TUNING.knobs["frame.sessionStartInjectionMaxTokens"]?.value).toBe(600);
    expect(DEFAULT_TUNING.knobs["frame.sessionStartInjectionMaxTokens"]?.subsystem).toBe("frame");
    expect(validateTuningRegistry(DEFAULT_TUNING)).toEqual([]);
    expect([...PROMOTED_TUNING_OVERRIDE_KEYS]).toEqual([...PROMOTED_TUNING_OVERRIDE_KEYS].sort());
  });

  it("uses the server default when omitted and only lets a caller tighten it", () => {
    expect(resolveEmissionRawTokenCap("mcp-session-start")).toBe(4_000);
    expect(resolveEmissionRawTokenCap("mcp-session-start", 2_500)).toBe(2_500);
    expect(resolveEmissionRawTokenCap("mcp-session-start", 9_000)).toBe(4_000);
    expect(resolveEmissionProfile("mcp-session-start", { maxEmissionRawTokens: 2_500 }).maxRawTokens).toBe(2_500);
    expect(resolveEmissionProfile("mcp-eager-manifest")).toEqual({
      id: "mcp-eager-manifest",
      maxRawTokens: 1_800,
      maxModelVisibleBytes: undefined
    });
  });

  it.each([[-1], [Number.NaN], [Number.POSITIVE_INFINITY]])("rejects invalid caller cap %s", (value) => {
    expect(() => resolveEmissionRawTokenCap("changed-prompt", value)).toThrow("Invalid emission profile request");
  });
});
