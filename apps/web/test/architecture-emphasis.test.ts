import { describe, expect, it } from "vitest";
import { computeEmphasis } from "../lib/architecture/emphasis";
import { resolveFlowSteps } from "../lib/architecture/flows";
import { buildGraphIndex } from "../lib/architecture/graph";
import { makeFixtureMap } from "./architecture-fixtures";

const map = makeFixtureMap();
const index = buildGraphIndex(map);
const flowA = resolveFlowSteps(map.flows[0]!, index);

describe("computeEmphasis", () => {
  it("rests with nothing emphasised", () => {
    const emphasis = computeEmphasis({ index });
    expect(emphasis).toMatchObject({ reason: "none", active: false });
    expect(emphasis.nodes.size).toBe(0);
    expect(emphasis.edges.size).toBe(0);
  });

  it("spotlights the pointed-at piece, its neighbours and their wires", () => {
    const emphasis = computeEmphasis({ index, pointerId: "policy" });
    expect(emphasis.reason).toBe("pointer");
    expect(emphasis.nodes.get("policy")).toBe("focus");
    expect(emphasis.nodes.get("router")).toBe("lit");
    expect(emphasis.nodes.get("ledger")).toBe("lit");
    expect(emphasis.nodes.has("agent")).toBe(false);
    expect([...emphasis.edges.keys()].sort((a, b) => a - b)).toEqual([2, 3, 7]);
  });

  it("respects hidden kinds in the spotlight", () => {
    const emphasis = computeEmphasis({ index, pointerId: "policy", hiddenKinds: new Set(["event"]) });
    expect(emphasis.nodes.has("ledger")).toBe(false);
    expect(emphasis.edges.has(3)).toBe(false);
  });

  it("ignores an unknown pointer id and falls through to the next signal", () => {
    expect(computeEmphasis({ index, pointerId: "nope" }).reason).toBe("none");
    expect(computeEmphasis({ index, pointerId: "nope", selectedId: "vault" }).reason).toBe("selected");
  });

  it("lights search matches only, with no wires", () => {
    const emphasis = computeEmphasis({ index, searchMatches: new Set(["router", "ghost"]) });
    expect(emphasis.reason).toBe("search");
    expect([...emphasis.nodes]).toEqual([["router", "lit"]]);
    expect(emphasis.edges.size).toBe(0);
  });

  it("dims everything for a search with no matches", () => {
    const emphasis = computeEmphasis({ index, searchMatches: new Set() });
    expect(emphasis.active).toBe(true);
    expect(emphasis.nodes.size).toBe(0);
  });

  it("tones a flow as trail / focus / upcoming around the current step", () => {
    const emphasis = computeEmphasis({ index, flow: { steps: flowA, stepIndex: 3 } });
    expect(emphasis.reason).toBe("flow");
    expect(emphasis.nodes.get("agent")).toBe("trail");
    expect(emphasis.nodes.get("router")).toBe("trail");
    expect(emphasis.nodes.get("policy")).toBe("focus");
    expect(emphasis.nodes.get("ledger")).toBe("upcoming");
    expect(emphasis.nodes.get("saas")).toBe("upcoming");
    expect(emphasis.edges.get(2)).toBe("current");
    expect(emphasis.edges.get(0)).toBe("trail");
    expect(emphasis.edges.get(1)).toBe("trail");
    // Wires of steps not reached yet stay dark.
    expect(emphasis.edges.has(3)).toBe(false);
  });

  it("keeps the strongest tone for a node the flow visits twice", () => {
    const emphasis = computeEmphasis({ index, flow: { steps: flowA, stepIndex: 6 } });
    expect(emphasis.nodes.get("vault")).toBe("focus");
    expect(emphasis.edges.get(4)).toBe("trail");
  });

  it("clamps an out-of-range step to the flow's end", () => {
    const emphasis = computeEmphasis({ index, flow: { steps: flowA, stepIndex: 99 } });
    expect(emphasis.nodes.get("saas")).toBe("focus");
  });

  it("shows flow wires even when their kind is filtered out", () => {
    const emphasis = computeEmphasis({ index, flow: { steps: flowA, stepIndex: 1 }, hiddenKinds: new Set(["read"]) });
    expect(emphasis.edges.get(0)).toBe("current");
  });

  it("falls through an empty flow to the selected piece", () => {
    expect(computeEmphasis({ index, flow: { steps: [], stepIndex: 0 }, selectedId: "cli" }).reason).toBe("selected");
  });

  it.each([
    [{ pointerId: "cli", searchMatches: new Set(["vault"]), flow: { steps: flowA, stepIndex: 0 }, selectedId: "ledger" }, "pointer"],
    [{ searchMatches: new Set(["vault"]), flow: { steps: flowA, stepIndex: 0 }, selectedId: "ledger" }, "search"],
    [{ flow: { steps: flowA, stepIndex: 0 }, selectedId: "ledger" }, "flow"],
    [{ selectedId: "ledger" }, "selected"]
  ] as const)("applies the fixed priority (%#)", (input, reason) => {
    expect(computeEmphasis({ index, ...input }).reason).toBe(reason);
  });
});
