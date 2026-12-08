import { describe, expect, it } from "vitest";
import { createDemoDataset } from "../src/fixtures.js";
import { buildGraphProjection } from "../src/graph.js";
import {
  buildGraphLayoutSnapshot,
  graphLayoutResourceId,
  parseGraphLayoutSnapshot,
  reconcileGraphLayout
} from "../src/graph-layout.js";

const WS = "ws_demo";
const PROJECT = "proj_serai";

function projection() {
  return buildGraphProjection(createDemoDataset(), { workspaceId: WS, projectId: PROJECT });
}

describe("reconcileGraphLayout (LG10 — governed state wins)", () => {
  it("applies a saved position only to a node that still exists", () => {
    const proj = projection();
    const node = proj.nodes[0]!;
    const reconciled = reconcileGraphLayout(
      { positions: { [node.id]: { x: 123, y: 456 }, "tool:ghost": { x: 9, y: 9 } }, savedAt: "2026-05-21T00:00:00.000Z" },
      proj
    );
    expect(reconciled.positions[node.id]).toEqual({ x: 123, y: 456 });
    // a saved position whose backing node is gone is dropped, not resurrected
    expect(reconciled.positions["tool:ghost"]).toBeUndefined();
    expect(reconciled.staleNodeIds).toContain("tool:ghost");
  });

  it("flags every current node as unpositioned when there is no saved layout", () => {
    const proj = projection();
    const reconciled = reconcileGraphLayout(undefined, proj);
    expect(reconciled.unpositionedNodeIds.length).toBe(proj.nodes.length);
    expect(Object.keys(reconciled.positions)).toHaveLength(0);
    expect(reconciled.staleNodeIds).toHaveLength(0);
  });

  it("never enforces a drawing: a stale node is reported, never created", () => {
    const proj = projection();
    expect(proj.nodes.some((n) => n.id === "agent:ghost_agent")).toBe(false);
    const reconciled = reconcileGraphLayout(
      { positions: { "agent:ghost_agent": { x: 1, y: 2 } }, savedAt: "2026-05-21T00:00:00.000Z" },
      proj
    );
    expect(reconciled.positions["agent:ghost_agent"]).toBeUndefined();
    expect(reconciled.staleNodeIds).toEqual(["agent:ghost_agent"]);
  });
});

describe("buildGraphLayoutSnapshot", () => {
  it("keeps only finite positions so a malformed drag cannot poison the lineage", () => {
    const snapshot = buildGraphLayoutSnapshot(
      { a: { x: 1, y: 2 }, b: { x: Number.NaN, y: 3 } },
      new Date("2026-05-21T00:00:00.000Z")
    );
    expect(snapshot.positions).toEqual({ a: { x: 1, y: 2 } });
    expect(snapshot.savedAt).toBe("2026-05-21T00:00:00.000Z");
  });
});

describe("parseGraphLayoutSnapshot", () => {
  it("round-trips a built snapshot", () => {
    const built = buildGraphLayoutSnapshot({ a: { x: 1, y: 2 } }, new Date("2026-05-21T00:00:00.000Z"));
    const parsed = parseGraphLayoutSnapshot(built);
    expect(parsed?.positions).toEqual({ a: { x: 1, y: 2 } });
    expect(parsed?.savedAt).toBe("2026-05-21T00:00:00.000Z");
  });

  it("returns undefined for a missing or malformed snapshot", () => {
    expect(parseGraphLayoutSnapshot(undefined)).toBeUndefined();
    expect(parseGraphLayoutSnapshot({})).toBeUndefined();
    expect(parseGraphLayoutSnapshot({ positions: "nope" } as unknown as Record<string, unknown>)).toBeUndefined();
  });

  it("derives a stable per-user layout resource id (undo lineage, no cross-user overwrite)", () => {
    expect(graphLayoutResourceId(PROJECT)).toBe("graph-layout:proj_serai");
    expect(graphLayoutResourceId(PROJECT, "user_avenox")).toBe("graph-layout:proj_serai:user_avenox");
    // distinct seats get distinct lineages → one member can never overwrite another's layout
    expect(graphLayoutResourceId(PROJECT, "user_avenox")).not.toBe(graphLayoutResourceId(PROJECT, "user_reader"));
  });
});
