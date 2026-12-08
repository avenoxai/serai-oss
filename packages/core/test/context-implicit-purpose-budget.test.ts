import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildContextBundle, buildContextFrameFromBundle } from "../src/context.js";
import { contextFramePurposes, defaultMaxFrameTokensForPurpose } from "../src/context/purpose.js";
import { createDemoDataset } from "../src/fixtures.js";
import { clearRetrievalCache } from "../src/retrieval.js";
import {
  DEFAULT_TUNING, applyTuningOverrides, assertValidTuningOverrideValues,
  isPromotedTuningOverrideKey, knobNumber, type HubTuning
} from "../src/tuning/index.js";

const key = "frame.implicitPurposeBudgetEnabled";
function tuning(enabled: number, overrides: Record<string, unknown> = {}): HubTuning {
  return applyTuningOverrides(DEFAULT_TUNING, { [key]: enabled, ...overrides }, 1);
}

// This is a frame-BODY fallback, not a transport cap or a purpose normalization.
describe("implicit-purpose frame budget", () => {
  it.each([false, true])("keeps the legacy unbudgeted path with the gate off (warm=%s)", (warm) => {
    expect(knobNumber(key)).toBe(0);
    expect(defaultMaxFrameTokensForPurpose(undefined, warm)).toBeUndefined();
    expect(defaultMaxFrameTokensForPurpose(undefined, warm, tuning(0))).toBeUndefined();
  });

  it("tolerates a hand-trimmed tuning map", () => {
    // This helper tolerates a missing key; it is not a whole-frame compatibility guarantee.
    const legacy = { ...DEFAULT_TUNING, knobs: { ...DEFAULT_TUNING.knobs } };
    delete legacy.knobs[key];
    expect(defaultMaxFrameTokensForPurpose(undefined, false, legacy)).toBeUndefined();
    expect(defaultMaxFrameTokensForPurpose(undefined, true, legacy)).toBeUndefined();
  });

  it.each([false, true])("uses the existing boot budget when explicitly enabled (warm=%s)", (warm) => {
    const active = tuning(1);
    expect(defaultMaxFrameTokensForPurpose(undefined, warm, active)).toBe(
      knobNumber(warm ? "frame.bootWarmMaxTokens" : "frame.bootColdMaxTokens", active)
    );
  });

  it("uses workspace budget overrides rather than hardcoded twins", () => {
    const active = tuning(1, { "frame.bootWarmMaxTokens": 1200, "frame.bootColdMaxTokens": 2400 });
    expect(defaultMaxFrameTokensForPurpose(undefined, true, active)).toBe(1200);
    expect(defaultMaxFrameTokensForPurpose(undefined, false, active)).toBe(2400);
  });

  it.each(contextFramePurposes)("leaves the explicit %s preset unchanged", (purpose) => {
    for (const warm of [false, true]) {
      expect(defaultMaxFrameTokensForPurpose(purpose, warm, tuning(1))).toBe(
        defaultMaxFrameTokensForPurpose(purpose, warm, tuning(0))
      );
    }
  });

  it("is mutable through the existing promoted workspace override boundary", () => {
    expect(isPromotedTuningOverrideKey(key)).toBe(true);
    expect(DEFAULT_TUNING.knobs[key]).toMatchObject({ value: 0, class: "T", mutable: true });
    expect(() => assertValidTuningOverrideValues({ [key]: 1 })).not.toThrow();
    expect(() => assertValidTuningOverrideValues({ [key]: 0 })).not.toThrow();
    expect(DEFAULT_TUNING.knobs["frame.sectionDropOrder"]?.bounds?.frozenTail).toEqual(["contractBody"]);
  });

  it.each([-1, 2, NaN, Infinity, "1", null])("rejects an invalid override %s", (value) => {
    expect(() => assertValidTuningOverrideValues({ [key]: value })).toThrow(/Invalid tuning override:.*frame\.implicitPurposeBudgetEnabled/);
  });
});

describe("implicit-purpose budget in the actual frame builder", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-20T12:00:00.000Z"));
    clearRetrievalCache();
  });
  afterEach(() => vi.useRealTimers());

  function bundle() {
    return buildContextBundle(createDemoDataset(), {
      workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex",
      surface: "codex", task: "verify context delivery"
    });
  }

  it("matches frame bytes between an explicit zero and a hand-trimmed knob map", () => {
    const source = bundle();
    const off = { ...DEFAULT_TUNING, knobs: { ...DEFAULT_TUNING.knobs, [key]: { ...DEFAULT_TUNING.knobs[key]!, value: 0 } } };
    const legacy = { ...DEFAULT_TUNING, knobs: { ...DEFAULT_TUNING.knobs } };
    delete legacy.knobs[key];
    expect(JSON.stringify(buildContextFrameFromBundle(source, { tuning: off }))).toBe(
      JSON.stringify(buildContextFrameFromBundle(source, { tuning: legacy }))
    );
    expect(buildContextFrameFromBundle(source).diagnostics.budget).toBeUndefined();
  });

  it.each([false, true])("reports the resolved cap and retains the scoped resolver (warm=%s)", (warm) => {
    const source = bundle();
    const active = tuning(1);
    const frame = buildContextFrameFromBundle(source, {
      tuning: active, ...(warm ? { knownContractHash: source.contractHash } : {})
    });
    const maxTokens = knobNumber(warm ? "frame.bootWarmMaxTokens" : "frame.bootColdMaxTokens", active);
    expect(frame.diagnostics.budget?.maxTokens).toBe(maxTokens);
    const unbudgeted = buildContextFrameFromBundle(source, {
      tuning: tuning(0), ...(warm ? { knownContractHash: source.contractHash } : {})
    });
    expect(frame.diagnostics.bodyTokens).toBeLessThan(unbudgeted.diagnostics.bodyTokens);
    expect(frame.diagnostics.trimmed).toBeDefined();
    if (warm) expect(frame.diagnostics.bodyTokens).toBeLessThanOrEqual(maxTokens);
    else {
      // The cold contract is an irreducible floor, not permission to hide overflow.
      expect(frame.diagnostics.bodyTokens).toBeGreaterThan(maxTokens);
      expect(frame.diagnostics.budget?.overBudget).toBe(true);
      expect(frame.contract.status).toBe("included");
    }
    expect(frame.resourceResolver?.rels.length).toBeGreaterThan(0);
    expect(frame.scope).toMatchObject({ workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" });
    expect(frame.contract.hash).toBe(source.contractHash);
  });

  it.each(["memories", "skills", "contractBody"] as const)("keeps explicitly requested %s complete with the implicit gate enabled", (section) => {
    const source = bundle();
    const baseline = buildContextFrameFromBundle(source, { include: [section], tuning: tuning(0) });
    const frame = buildContextFrameFromBundle(source, {
      include: [section], tuning: tuning(1, { "frame.bootColdMaxTokens": 1000 })
    });
    expect(frame.diagnostics.budget).toBeUndefined();
    expect(frame.included?.[section]).toEqual(baseline.included?.[section]);
    expect(frame.included?.[section]).toBeDefined();
  });

  it("keeps multi-section explicit reads unbudgeted while honoring an explicit cap", () => {
    const source = bundle();
    const include = ["memories", "skills", "contractBody"] as const;
    const baseline = buildContextFrameFromBundle(source, { include: [...include], tuning: tuning(0) });
    const frame = buildContextFrameFromBundle(source, {
      include: [...include], tuning: tuning(1, { "frame.bootColdMaxTokens": 1000 })
    });
    expect(frame.diagnostics.budget).toBeUndefined();
    for (const section of include) {
      expect(frame.included?.[section]).toBeDefined();
      expect(frame.included?.[section]).toEqual(baseline.included?.[section]);
    }
    const capped = buildContextFrameFromBundle(source, {
      include: [...include], tuning: tuning(1), maxFrameTokens: 4321
    });
    expect(capped.diagnostics.budget?.maxTokens).toBe(4321);
  });

  it("does not override an explicitly requested maxFrameTokens", () => {
    const frame = buildContextFrameFromBundle(bundle(), { tuning: tuning(1), maxFrameTokens: 4321 });
    expect(frame.diagnostics.budget?.maxTokens).toBe(4321);
  });
});
