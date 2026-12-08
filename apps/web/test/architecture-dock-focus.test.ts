import { describe, expect, it } from "vitest";
import { dockFocusAfter } from "../lib/architecture/dock-focus";

describe("dockFocusAfter", () => {
  it("focuses Play when a flow opens, wherever it was started from", () => {
    expect(dockFocusAfter({ type: "open" })).toEqual({ kind: "play" });
  });

  it("returns focus to the closed flow's own chip", () => {
    expect(dockFocusAfter({ type: "close", flowId: "C" })).toEqual({ kind: "chip", flowId: "C" });
  });

  it.each([
    // Prev landing on the first step: Prev is now inert, so move to Next.
    [{ via: "prev", stepIndex: 0, total: 7 }, { kind: "next" }],
    // Next landing on the last step: Next is now inert, Play reads Replay.
    [{ via: "next", stepIndex: 6, total: 7 }, { kind: "play" }],
    // Mid-flow: the pressed button is still live, leave focus on it.
    [{ via: "prev", stepIndex: 3, total: 7 }, null],
    [{ via: "next", stepIndex: 1, total: 7 }, null],
    // Dots never disable; focus stays on the dot.
    [{ via: "dot", stepIndex: 0, total: 7 }, null],
    [{ via: "dot", stepIndex: 6, total: 7 }, null],
    // One-step and empty flows: both step buttons are inert, so Play.
    [{ via: "next", stepIndex: 0, total: 1 }, { kind: "play" }],
    [{ via: "prev", stepIndex: 0, total: 0 }, { kind: "play" }],
    // Out-of-range indexes are treated as the bound they passed.
    [{ via: "prev", stepIndex: -3, total: 5 }, { kind: "next" }],
    [{ via: "next", stepIndex: 99, total: 5 }, { kind: "play" }]
  ] as const)("step %j → %j", (step, expected) => {
    expect(dockFocusAfter({ type: "step", ...step })).toEqual(expected);
  });

  it("never moves focus for autoplay", () => {
    expect(dockFocusAfter({ type: "autoplay" })).toBeNull();
  });

  it("never targets <body>: every non-null answer names a dock control", () => {
    const actions = [
      { type: "open" as const },
      { type: "close" as const, flowId: "A" },
      ...(["prev", "next", "dot"] as const).flatMap((via) =>
        [0, 1, 2].map((stepIndex) => ({ type: "step" as const, via, stepIndex, total: 3 }))
      )
    ];
    for (const action of actions) {
      const target = dockFocusAfter(action);
      if (target) expect(["play", "prev", "next", "chip"]).toContain(target.kind);
    }
  });
});
