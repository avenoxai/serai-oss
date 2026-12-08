import { afterEach, describe, expect, it, vi } from "vitest";
import { buildContextBundle, buildContextFrameFromBundle } from "../src/context.js";
import { createDemoDataset } from "../src/fixtures.js";
import * as tokenizer from "../src/tokenizer.js";
import { contextFramePurposes } from "../src/context/purpose.js";
import type { ContextBundle, ContextFrameV1 } from "../src/types.js";

// Guard for the under-budget frame-trim path: buildContextFrameFromBundle measures the
// body once and, when a budget is set, runs a trim loop whose FINAL
// remeasure() was previously UNCONDITIONAL — so a frame that already fits paid a second
// full-frame JSON.stringify + countTokens for nothing. The guard skips that final
// remeasure when nothing actually trimmed, while keeping it (the authoritative pass) the
// moment any helper mutates the frame. Explicit caps and compact hydration measure the wire;
// ordinary default-budget frames do not. These tests pin: (1) the saving — an under-budget body tokenizes exactly once;
// (2) the no-op — a trimming frame still re-tokenizes its body; (3) correctness — reported
// bodyTokens stays in sync with the delivered body; and (4) the per-purpose reality.
//
// countTokens is observed via vi.spyOn with CALL-THROUGH (the real gpt-tokenizer runs every
// time) — we count invocations, never fake the result. The bundle is built BEFORE the spy is
// installed so the count isolates the frame build. `bodyOf` separates the body measure from
// the later envelope measure.

const BASE = { workspaceId: "ws_demo", projectId: "proj_serai", surface: "codex" as const };
const ALL_INCLUDES = ["memories", "receipts", "skills", "tools", "contractBody"] as const;

function demoBundle(): ContextBundle {
  return buildContextBundle(createDemoDataset(), BASE as Parameters<typeof buildContextBundle>[1]);
}

type FrameOpts = Parameters<typeof buildContextFrameFromBundle>[1] & { framePurpose?: string };

function frameFrom(bundle: ContextBundle, opts: FrameOpts): ContextFrameV1 {
  return buildContextFrameFromBundle(bundle, opts as Parameters<typeof buildContextFrameFromBundle>[1]);
}

function bodyOf(frame: ContextFrameV1): string {
  const clone = JSON.parse(JSON.stringify(frame)) as Record<string, unknown>;
  delete clone.diagnostics;
  return JSON.stringify(clone);
}

describe("frame trim — under-budget tokenize guard", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("tokenizes the fitting body exactly once and measures the delivered wire envelope", () => {
    const bundle = demoBundle();
    const spy = vi.spyOn(tokenizer, "countTokens");
    const frame = frameFrom(bundle, { include: [...ALL_INCLUDES], framePurpose: "gate", maxFrameTokens: 999_999 });
    // Sanity: a huge budget means the frame fits and nothing is trimmed.
    expect(frame.diagnostics.budget?.overBudget).toBe(false);
    expect(frame.diagnostics.budget?.droppedSections).toEqual([]);
    // The guard skipped the second body tokenize; the separate wire passes are expected.
    expect(spy.mock.calls.filter(([value]) => value === bodyOf(frame))).toHaveLength(1);
    expect(frame.diagnostics.wireTokens).toBe(tokenizer.countTokens(JSON.stringify(frame), "mixed"));
  });

  it("still re-tokenizes (>1) when the frame is over budget and must trim", () => {
    const bundle = demoBundle();
    const spy = vi.spyOn(tokenizer, "countTokens");
    const frame = frameFrom(bundle, { include: [...ALL_INCLUDES], framePurpose: "boot", maxFrameTokens: 50 });
    // A 50-token cap forces real trimming.
    const trimmed = frame.diagnostics.budget?.overBudget === true ||
      (frame.diagnostics.budget?.droppedSections.length ?? 0) > 0;
    expect(trimmed).toBe(true);
    // Count body measurements only: the separate wire-envelope passes must not satisfy
    // this assertion when a trim accidentally skips its body remeasurement.
    const bodyCalls = spy.mock.calls.filter(([value]) => {
      try {
        const measured = JSON.parse(value) as Record<string, unknown>;
        return measured.version === "context-frame.v1" && !("diagnostics" in measured);
      } catch {
        return false;
      }
    });
    expect(bodyCalls.length).toBeGreaterThan(1);
    expect(bodyCalls.at(-1)?.[0]).toBe(bodyOf(frame));
  });

  it("with NO budget at all, the trim block is skipped entirely — a single measure", () => {
    const bundle = demoBundle();
    const spy = vi.spyOn(tokenizer, "countTokens");
    const frame = frameFrom(bundle, { include: [...ALL_INCLUDES] });
    expect(frame.diagnostics.budget).toBeUndefined();
    expect(spy.mock.calls.length).toBe(1);
  });

  it("does not tokenize the wire envelope for an ordinary default-budget frame", () => {
    const bundle = demoBundle();
    const spy = vi.spyOn(tokenizer, "countTokens");
    const frame = frameFrom(bundle, { framePurpose: "gate" });
    expect(frame.diagnostics.budget?.overBudget).toBe(false);
    expect(frame.diagnostics.wireTokens).toBeUndefined();
    expect(spy.mock.calls).toHaveLength(1);
    expect(spy.mock.calls[0]?.[0]).toBe(bodyOf(frame));
  });

  it("keeps reported bodyTokens in sync with the delivered body after the skip", () => {
    // The risk of skipping the final remeasure would be a stale bodyTokens vs the actual
    // delivered body. Assert they match exactly for an under-budget frame.
    const frame = frameFrom(demoBundle(), { include: [...ALL_INCLUDES], framePurpose: "gate", maxFrameTokens: 999_999 });
    expect(frame.diagnostics.budget?.overBudget).toBe(false);
    expect(frame.diagnostics.bodyTokens).toBe(tokenizer.countTokens(bodyOf(frame), "mixed"));
  });

  it("the guard never changes WHICH content ships: a fitting budget yields the same delivered body as an uncapped one (same purpose, same bundle)", () => {
    const bundle = demoBundle();
    const fits = frameFrom(bundle, { include: [...ALL_INCLUDES], framePurpose: "delegate", maxFrameTokens: 999_999 });
    const uncapped = frameFrom(bundle, { include: [...ALL_INCLUDES], framePurpose: "delegate", maxFrameTokens: 5_000_000 });
    expect(fits.diagnostics.budget?.overBudget).toBe(false);
    expect(bodyOf(fits)).toBe(bodyOf(uncapped));
  });

  it("holds the guard invariant for every real default-budget purpose (resolves the trim-frequency question)", () => {
    // For each purpose at its DEFAULT budget over the demo dataset: a frame that is NOT over
    // budget and trimmed NOTHING must have tokenized exactly once (guard engaged). This both
    // proves the guard on the real hot path and records, per purpose, whether it trims.
    const bundle = demoBundle();
    const observed: Record<string, { overBudget: boolean; dropped: number; tokenizeCalls: number }> = {};
    for (const purpose of contextFramePurposes) {
      const spy = vi.spyOn(tokenizer, "countTokens");
      const frame = frameFrom(bundle, { include: [...ALL_INCLUDES], framePurpose: purpose });
      const overBudget = frame.diagnostics.budget?.overBudget === true;
      const dropped = frame.diagnostics.budget?.droppedSections.length ?? 0;
      const calls = spy.mock.calls.length;
      observed[purpose] = { overBudget, dropped, tokenizeCalls: calls };
      // Every purpose carries a default body budget, so body measurement always runs.
      expect(calls).toBeGreaterThanOrEqual(1);
      // Guard contract: an untrimmed, in-budget BODY tokenized exactly once.
      if (!overBudget && dropped === 0) {
        expect(spy.mock.calls.filter(([value]) => value === bodyOf(frame))).toHaveLength(1);
      }
      vi.restoreAllMocks();
    }
    // Sanity: all five purposes built and were observed.
    expect(Object.keys(observed).sort()).toEqual([...contextFramePurposes].sort());
  });
});
