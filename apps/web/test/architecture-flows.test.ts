import { describe, expect, it } from "vitest";
import { clampStep, findFlow, resolveFlowSteps } from "../lib/architecture/flows";
import { buildGraphIndex } from "../lib/architecture/graph";
import { ARCHITECTURE_MAP } from "../lib/architecture/map-data";
import { makeFixtureMap } from "./architecture-fixtures";

function resolveFixtureFlow(id: string) {
  const map = makeFixtureMap();
  const flow = map.flows.find((candidate) => candidate.id === id);
  if (!flow) throw new Error(`fixture flow ${id} missing`);
  return resolveFlowSteps(flow, buildGraphIndex(map));
}

describe("resolveFlowSteps", () => {
  it("marks the first step as the start with no previous node", () => {
    const [first] = resolveFixtureFlow("A");
    expect(first?.hop).toEqual({ kind: "start" });
    expect(first?.fromNodeId).toBeUndefined();
    expect(first?.node.id).toBe("agent");
  });

  it("resolves a direct forward wire between consecutive steps", () => {
    const steps = resolveFixtureFlow("A");
    expect(steps[1]).toMatchObject({ nodeId: "cli", fromNodeId: "agent", hop: { kind: "direct", edgeIndex: 0, direction: "forward" } });
  });

  it("prefers the first forward wire when a pair has several", () => {
    const steps = resolveFixtureFlow("A");
    expect(steps[3]?.hop).toEqual({ kind: "direct", edgeIndex: 2, direction: "forward" });
  });

  it("uses a reverse wire when only the opposite direction exists", () => {
    const steps = resolveFixtureFlow("A");
    // ledger → vault has no forward wire, but vault → ledger (edge 4) joins the pair.
    expect(steps[5]).toMatchObject({ nodeId: "vault", fromNodeId: "ledger", hop: { kind: "direct", edgeIndex: 4, direction: "reverse" } });
  });

  it("marks a repeated node as staying on the same piece", () => {
    const steps = resolveFixtureFlow("A");
    expect(steps[6]).toMatchObject({ nodeId: "vault", fromNodeId: "vault", hop: { kind: "same" } });
  });

  it("drops steps naming unknown nodes and computes the hop across the gap", () => {
    const steps = resolveFixtureFlow("A");
    expect(steps.map((step) => step.nodeId)).not.toContain("missing");
    // The step after the dropped one is reached from the last surviving step (vault), which has
    // no wire to saas at all: an indirect hop, not a crash and not a wire into nowhere.
    expect(steps.at(-1)).toMatchObject({ nodeId: "saas", fromNodeId: "vault", hop: { kind: "indirect" } });
  });

  it("numbers positions over the playable steps only", () => {
    const steps = resolveFixtureFlow("A");
    expect(steps.map((step) => step.position)).toEqual(steps.map((_, position) => position));
    expect(steps).toHaveLength(8);
  });

  it("resolves a single-step flow to one start step", () => {
    const steps = resolveFixtureFlow("B");
    expect(steps).toHaveLength(1);
    expect(steps[0]?.hop).toEqual({ kind: "start" });
  });

  it("resolves a flow whose every node is unknown to nothing", () => {
    const map = makeFixtureMap();
    const steps = resolveFlowSteps(
      { id: "Z", name: { en: "z", tr: "z" }, summary: { en: "z", tr: "z" }, steps: [{ nodeId: "nope", note: { en: "x", tr: "x" } }] },
      buildGraphIndex(map)
    );
    expect(steps).toEqual([]);
  });

  it("resolves every live flow end to end without losing a step", () => {
    const index = buildGraphIndex(ARCHITECTURE_MAP);
    for (const flow of ARCHITECTURE_MAP.flows) {
      const steps = resolveFlowSteps(flow, index);
      expect(steps, `flow ${flow.id}`).toHaveLength(flow.steps.length);
      for (const step of steps) {
        if (step.hop.kind === "direct") {
          const edge = ARCHITECTURE_MAP.edges[step.hop.edgeIndex];
          const pair = step.hop.direction === "forward" ? [step.fromNodeId, step.nodeId] : [step.nodeId, step.fromNodeId];
          expect([edge?.from, edge?.to], `flow ${flow.id} step ${step.position}`).toEqual(pair);
        }
      }
    }
  });
});

describe("clampStep", () => {
  it.each([
    [0, 5, 0],
    [3, 5, 3],
    [4, 5, 4],
    [5, 5, 4],
    [99, 5, 4],
    [-1, 5, 0],
    [2.7, 5, 2],
    [Number.NaN, 5, 0],
    [Number.POSITIVE_INFINITY, 5, 0],
    [3, 0, 0],
    [0, 1, 0]
  ])("clamps %s into a flow of %s steps as %s", (step, total, expected) => {
    expect(clampStep(step, total)).toBe(expected);
  });
});

describe("findFlow", () => {
  const flows = makeFixtureMap().flows;

  it("finds by exact id", () => {
    expect(findFlow(flows, "B")?.id).toBe("B");
  });

  it.each(["a", " A ", "A"])("finds %j case- and whitespace-insensitively", (id) => {
    expect(findFlow(flows, id)?.id).toBe("A");
  });

  it.each([null, undefined, "", "   ", "Q", "AB"])("returns undefined for %j", (id) => {
    expect(findFlow(flows, id)).toBeUndefined();
  });
});
