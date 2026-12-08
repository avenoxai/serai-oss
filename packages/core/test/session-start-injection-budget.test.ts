import { describe, expect, it } from "vitest";

import { resolveSessionStartInjectionMaxTokens } from "../src/context/injection-budget.js";
import { resolveSessionStartInjectionMaxTokens as fromHookEntry } from "../src/hook.js";
import { resolveSessionStartInjectionMaxTokens as fromBarrel } from "../src/index.js";
import { SESSION_START_INJECTION_BUDGET_SDK_IMPACT } from "../src/sdk-evolution.js";
import { DEFAULT_TUNING, type HubTuning, type HubTuningKnob } from "../src/tuning/index.js";
import { PROMOTED_TUNING_OVERRIDE_KEYS } from "../src/tuning/promoted-overrides.js";
import { applyTuningOverrides, validateTuningOverrideValues, validateTuningRegistry } from "../src/tuning/validate.js";

const KNOB_KEY = "frame.sessionStartInjectionMaxTokens";

function knob(): HubTuningKnob<unknown> {
  const value = DEFAULT_TUNING.knobs[KNOB_KEY];
  if (!value) throw new Error(`missing ${KNOB_KEY} knob`);
  return value;
}

/** Build a tuning snapshot whose value bypasses override validation (registry-shape edge cases). */
function tuningWithRawValue(value: unknown): HubTuning {
  return {
    tuningVersion: DEFAULT_TUNING.tuningVersion,
    knobs: { ...DEFAULT_TUNING.knobs, [KNOB_KEY]: { ...knob(), value } }
  };
}

describe("frame.sessionStartInjectionMaxTokens registry entry", () => {
  it("registers a mutable frame-subsystem budget whose default is the incumbent 600-token ceiling", () => {
    const entry = knob();
    expect(entry.value).toBe(600);
    expect(entry.subsystem).toBe("frame");
    expect(entry.class).toBe("T");
    expect(entry.mutable).toBe(true);
    expect(entry.bounds).toMatchObject({ min: 200, max: 4_000, scale: "log" });
    expect(entry.rationale).toMatch(/SessionStart injection/i);
    // The registry validator is the standing guard that every knob is well-formed; a new
    // entry must not be the one that breaks it.
    expect(validateTuningRegistry(DEFAULT_TUNING)).toEqual([]);
  });

  it("is promoted for workspace override so a starved workspace can raise it", () => {
    expect(PROMOTED_TUNING_OVERRIDE_KEYS).toContain(KNOB_KEY);
    // The allowlist is asserted sorted-equal against every mutable knob by tuning-overrides.test;
    // pin the ordering locally too so an unsorted insert fails here with a readable message.
    expect([...PROMOTED_TUNING_OVERRIDE_KEYS]).toEqual([...PROMOTED_TUNING_OVERRIDE_KEYS].sort());
  });

  it.each([
    [200, 0],
    [600, 0],
    [4_000, 0]
  ])("accepts in-bounds override %i", (value, expectedIssues) => {
    expect(validateTuningOverrideValues({ [KNOB_KEY]: value }, DEFAULT_TUNING)).toHaveLength(expectedIssues);
  });

  it.each([199, 4_001, -1, 0])("rejects out-of-bounds override %i", (value) => {
    const issues = validateTuningOverrideValues({ [KNOB_KEY]: value }, DEFAULT_TUNING);
    expect(issues.length).toBeGreaterThan(0);
    expect(issues[0]?.knobKey).toBe(KNOB_KEY);
  });

  it("rejects a non-numeric override", () => {
    const issues = validateTuningOverrideValues({ [KNOB_KEY]: "600" as unknown as number }, DEFAULT_TUNING);
    expect(issues.length).toBeGreaterThan(0);
  });
});

describe("resolveSessionStartInjectionMaxTokens", () => {
  it("returns the 600-token default when no workspace tuning is supplied", () => {
    expect(resolveSessionStartInjectionMaxTokens()).toBe(600);
    expect(resolveSessionStartInjectionMaxTokens(DEFAULT_TUNING)).toBe(600);
    // Single source of truth: the resolver has no local fallback literal of its own, so the
    // default it hands back is exactly the registry entry. Moving the registry default moves this.
    expect(resolveSessionStartInjectionMaxTokens()).toBe(knob().value);
  });

  it("returns the workspace override when one is active", () => {
    const tuning = applyTuningOverrides(DEFAULT_TUNING, { [KNOB_KEY]: 1_600 }, 1);
    expect(resolveSessionStartInjectionMaxTokens(tuning)).toBe(1_600);
  });

  it("floors a fractional value and clamps a non-positive one to a usable budget", () => {
    expect(resolveSessionStartInjectionMaxTokens(tuningWithRawValue(742.9))).toBe(742);
    expect(resolveSessionStartInjectionMaxTokens(tuningWithRawValue(0))).toBe(1);
    expect(resolveSessionStartInjectionMaxTokens(tuningWithRawValue(-50))).toBe(1);
  });

  it("throws on a non-finite or wrongly typed knob value rather than silently picking a budget", () => {
    expect(() => resolveSessionStartInjectionMaxTokens(tuningWithRawValue(Number.NaN)))
      .toThrow(/frame\.sessionStartInjectionMaxTokens is not a finite number/);
    expect(() => resolveSessionStartInjectionMaxTokens(tuningWithRawValue("600")))
      .toThrow(/frame\.sessionStartInjectionMaxTokens is not a finite number/);
  });

  it("throws when the knob is missing entirely, so a dropped registry entry cannot fail open", () => {
    const { [KNOB_KEY]: _removed, ...rest } = DEFAULT_TUNING.knobs;
    expect(() => resolveSessionStartInjectionMaxTokens({ tuningVersion: "0.0.0", knobs: rest }))
      .toThrow(/Unknown tuning knob: frame\.sessionStartInjectionMaxTokens/);
  });

  it("is reachable from both the slim hook entry and the @serai/core barrel", () => {
    // apps/cli/src/harness-hook-core.ts imports it from "@serai/core/hook" (latency-sensitive hook
    // bundle) while apps/cli/src/handlers/session.ts imports it from "@serai/core".
    expect(fromHookEntry).toBe(resolveSessionStartInjectionMaxTokens);
    expect(fromBarrel).toBe(resolveSessionStartInjectionMaxTokens);
  });
});

describe("SESSION_START_INJECTION_BUDGET_SDK_IMPACT — trim marker and budget knob", () => {
  it("classifies the trim marker as runtime-only honest-truncation copy", () => {
    const entry = SESSION_START_INJECTION_BUDGET_SDK_IMPACT.injectionTrimMarker;
    expect(entry.disposition).toBe("runtime-only");
    expect(entry.reason).toMatch(/trimmed\.spineBlocks/);
    expect(entry.reason).toMatch(/no manifest field, durable resource, store contract, or installer action/i);
  });

  it("classifies the promoted budget knob as runtime-only workspace tuning", () => {
    const entry = SESSION_START_INJECTION_BUDGET_SDK_IMPACT.injectionBudgetKnob;
    expect(entry.disposition).toBe("runtime-only");
    expect(entry.reason).toContain(KNOB_KEY);
    expect(entry.reason).toMatch(/override allowlist/i);
    expect(entry.reason).toMatch(/no new manifest piece, portable template content, or lifecycle action/i);
  });

  it("keeps the original budget-selector decision alongside the new ones", () => {
    expect(SESSION_START_INJECTION_BUDGET_SDK_IMPACT.ownerCapabilities).toEqual(["harness", "hostHooks"]);
    expect(
      SESSION_START_INJECTION_BUDGET_SDK_IMPACT.hostRenderedInjectionBudget.disposition
    ).toBe("runtime-only");
  });
});
