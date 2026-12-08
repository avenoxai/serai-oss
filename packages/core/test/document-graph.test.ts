import { describe, expect, it, vi } from "vitest";

import { buildDocumentGraph } from "../src/documents.js";
import { computeDocumentGraphLayout, type DocumentGraphNode } from "../src/document-graph.js";
import { createDemoDataset } from "../src/fixtures.js";
import { InMemoryHubStore } from "../src/store.js";
import type { HubDataset } from "../src/types.js";

// ws_demo membership (createDemoDataset): user_avenox = owner (privileged), user_ayse = editor,
// user_reader = viewer. agent_codex is owned by user_avenox; agent_ayse (added below) by user_ayse.
// A doc an agent writes defaults to seat-private to its owner — the lever for audience scenarios.
const WS = "ws_demo";
const PROJ = "proj_serai";

function addAyseAgent(dataset: HubDataset): void {
  dataset.actors.push({
    id: "agent_ayse",
    workspaceId: WS,
    projectId: PROJ,
    ownerId: "user_ayse",
    surface: "cli",
    label: "Ayse Agent",
    runtimeFamily: "coding-agent",
    connectionMode: "cli",
    capabilities: ["context-read", "receipt-write"],
    displayName: "Ayse Agent"
  });
}

function freshStore(): InMemoryHubStore {
  const dataset = createDemoDataset();
  addAyseAgent(dataset);
  return new InMemoryHubStore(dataset);
}

function write(store: InMemoryHubStore, actorId: string, path: string, content: string): string {
  return store.upsertDocument({ workspaceId: WS, projectId: PROJ, actorId, path, title: path, content }).document.id;
}

// Build a graph as a given viewer (human ownerId by default, mirroring the web read path).
function graphAs(store: InMemoryHubStore, ownerId: string, maxNodes?: number) {
  return store.buildDocumentGraph({ workspaceId: WS, projectId: PROJ, ownerId, surface: "web", maxNodes });
}

describe("buildDocumentGraph — projection", () => {
  it("turns a resolved link between two visible docs into one directed edge with both nodes", () => {
    const store = freshStore();
    const sourceId = write(store, "agent_codex", "notes/source.md", "# Source\n\nSee [[target]] for details.");
    const targetId = write(store, "agent_codex", "notes/target.md", "# Target\n\nbody");

    const graph = graphAs(store, "user_avenox");
    const ids = graph.nodes.map((node) => node.id);
    expect(ids).toContain(sourceId);
    expect(ids).toContain(targetId);

    const edge = graph.edges.find((candidate) => candidate.source === sourceId && candidate.target === targetId);
    expect(edge).toBeTruthy();
    expect(edge!.id).toBe(`${sourceId}--${targetId}`);
    expect(edge!.kind).toBe("wiki");

    const source = graph.nodes.find((node) => node.id === sourceId)!;
    const target = graph.nodes.find((node) => node.id === targetId)!;
    expect(source.outDegree).toBe(1);
    expect(source.inDegree).toBe(0);
    expect(target.inDegree).toBe(1);
    expect(target.degree).toBe(1);
  });

  it("never turns an unresolved link into an edge", () => {
    const store = freshStore();
    const onlyId = write(store, "agent_codex", "notes/only.md", "# Only\n\nLinks to [[does-not-exist]].");

    const graph = graphAs(store, "user_avenox");
    expect(graph.nodes.some((node) => node.id === onlyId)).toBe(true);
    expect(graph.edges).toHaveLength(0);
    expect(graph.nodes.find((node) => node.id === onlyId)!.degree).toBe(0);
  });

  it("dedupes multiple links between the same ordered pair into a single edge", () => {
    const store = freshStore();
    const sourceId = write(
      store,
      "agent_codex",
      "notes/multi.md",
      "# Multi\n\n[[target]] and again [[target]] and a [markdown link](target.md)."
    );
    const targetId = write(store, "agent_codex", "notes/target.md", "# Target\n\nbody");

    const graph = graphAs(store, "user_avenox");
    const between = graph.edges.filter((edge) => edge.source === sourceId && edge.target === targetId);
    expect(between).toHaveLength(1);
    expect(graph.nodes.find((node) => node.id === sourceId)!.outDegree).toBe(1);
  });

  it("keeps mutual links as two distinct directed edges", () => {
    const store = freshStore();
    const aId = write(store, "agent_codex", "notes/a.md", "# A\n\nlink to [[b]]");
    const bId = write(store, "agent_codex", "notes/b.md", "# B\n\nlink to [[a]]");

    const graph = graphAs(store, "user_avenox");
    const ab = graph.edges.find((edge) => edge.source === aId && edge.target === bId);
    const ba = graph.edges.find((edge) => edge.source === bId && edge.target === aId);
    expect(ab).toBeTruthy();
    expect(ba).toBeTruthy();
    expect(ab!.id).not.toBe(ba!.id);
    const a = graph.nodes.find((node) => node.id === aId)!;
    expect(a.inDegree).toBe(1);
    expect(a.outDegree).toBe(1);
    expect(a.degree).toBe(2);
  });

  it("emits a self-loop as one edge and counts it as degree 2 (in 1, out 1)", () => {
    const store = freshStore();
    const selfId = write(store, "agent_codex", "notes/self.md", "# Self\n\nrefers to [[self]]");

    const graph = graphAs(store, "user_avenox");
    const loops = graph.edges.filter((edge) => edge.source === selfId && edge.target === selfId);
    expect(loops).toHaveLength(1);
    const node = graph.nodes.find((candidate) => candidate.id === selfId)!;
    expect(node.inDegree).toBe(1);
    expect(node.outDegree).toBe(1);
    expect(node.degree).toBe(2);
  });

  it("returns an empty graph (and a valid receipt) for an empty corpus", () => {
    const dataset = createDemoDataset();
    dataset.documents = [];
    dataset.documentRevisions = [];
    const store = new InMemoryHubStore(dataset);

    const graph = store.buildDocumentGraph({ workspaceId: WS, projectId: PROJ, ownerId: "user_avenox", surface: "web" });
    expect(graph.nodes).toEqual([]);
    expect(graph.edges).toEqual([]);
    expect(graph.truncated).toBe(false);
    expect(graph.retrievalReceipt.metadata).toMatchObject({ mode: "document-graph", nodeCount: 0, edgeCount: 0 });
  });
});

describe("buildDocumentGraph — audience gate (narrows, never widens)", () => {
  it("excludes a seat-private doc and its edges from a non-privileged viewer", () => {
    const store = freshStore();
    const aId = write(store, "agent_ayse", "notes/ayse-a.md", "# A\n\nlink to [[ayse-b]]");
    const bId = write(store, "agent_ayse", "notes/ayse-b.md", "# B\n\nbody");

    // The owning human sees both notes + the edge.
    const asAyse = graphAs(store, "user_ayse");
    expect(asAyse.nodes.map((node) => node.id)).toEqual(expect.arrayContaining([aId, bId]));
    expect(asAyse.edges.some((edge) => edge.source === aId && edge.target === bId)).toBe(true);

    // The viewer sees NEITHER node and NO edge referencing them.
    const asReader = graphAs(store, "user_reader");
    expect(asReader.nodes.some((node) => node.id === aId || node.id === bId)).toBe(false);
    expect(asReader.edges.some((edge) => [edge.source, edge.target].includes(aId) || [edge.source, edge.target].includes(bId))).toBe(false);
  });

  it("a link from a VISIBLE doc to an INVISIBLE doc leaks no edge, no node, and no inflated degree", () => {
    const store = freshStore();
    // Ayse's note (visible to user_ayse) links to a codex note (NOT visible to user_ayse).
    const hubId = write(store, "agent_ayse", "notes/ayse-hub.md", "# Hub\n\npoints at [[codex-secret]]");
    const secretId = write(store, "agent_codex", "notes/codex-secret.md", "# Secret\n\nhidden");

    // Privileged viewer sees both + the edge — proves the link DOES resolve (non-vacuous).
    const asAvenox = graphAs(store, "user_avenox");
    expect(asAvenox.nodes.map((node) => node.id)).toEqual(expect.arrayContaining([hubId, secretId]));
    expect(asAvenox.edges.some((edge) => edge.source === hubId && edge.target === secretId)).toBe(true);

    // Ayse sees her hub but not the secret: no edge, the secret never appears as a node, and the
    // hub's degree is NOT inflated by the hidden neighbour (degree is computed from emitted edges).
    const asAyse = graphAs(store, "user_ayse");
    expect(asAyse.nodes.some((node) => node.id === hubId)).toBe(true);
    expect(asAyse.nodes.some((node) => node.id === secretId)).toBe(false);
    expect(asAyse.edges).toHaveLength(0);
    expect(asAyse.nodes.find((node) => node.id === hubId)!.outDegree).toBe(0);
    expect(asAyse.nodes.find((node) => node.id === hubId)!.degree).toBe(0);
  });

  it("excludes a REAL existing doc from the gated node set for a viewer who cannot read it (the focusId guard's real-doc half)", () => {
    const store = freshStore();
    const secretId = write(store, "agent_ayse", "notes/ayse-secret.md", "# Secret\n\nhidden");

    // The web DAO echoes focusId only when result.nodes.some(node => node.id === focusDocumentId).
    // This pins the half the gate actually protects: a REAL, existing document that the viewer cannot
    // read is absent from the gated nodes, so the guard suppresses focusId for it — not merely for
    // non-existent ids. A regression comparing focusDocumentId against the full dataset would slip
    // past the non-existent-id tests but fail here.
    const asReader = graphAs(store, "user_reader");
    expect(asReader.nodes.some((node) => node.id === secretId)).toBe(false);

    // Non-vacuous: the document really exists and is graphable for someone who can read it.
    const asAyse = graphAs(store, "user_ayse");
    expect(asAyse.nodes.some((node) => node.id === secretId)).toBe(true);
  });
});

describe("buildDocumentGraph — truncation (gate first, then cap)", () => {
  it("caps to maxNodes, flags truncated, keeps the highest-degree nodes, and recomputes degree", () => {
    const store = freshStore();
    const hubId = write(store, "agent_codex", "notes/hub.md", "# Hub\n\n[[leaf-a]] [[leaf-b]] [[leaf-c]]");
    write(store, "agent_codex", "notes/leaf-a.md", "# A");
    write(store, "agent_codex", "notes/leaf-b.md", "# B");
    write(store, "agent_codex", "notes/leaf-c.md", "# C");

    const full = graphAs(store, "user_avenox");
    expect(full.truncated).toBe(false);
    expect(full.nodes.find((node) => node.id === hubId)!.degree).toBe(3);

    const capped = graphAs(store, "user_avenox", 2);
    expect(capped.truncated).toBe(true);
    expect(capped.nodes).toHaveLength(2);
    // The hub (unique max degree) is always kept; the second slot is one leaf, so the hub's
    // WITHIN-GRAPH degree recomputes from 3 down to 1 (only the surviving edge counts).
    const hub = capped.nodes.find((node) => node.id === hubId);
    expect(hub).toBeTruthy();
    expect(hub!.degree).toBe(1);
    expect(capped.edges).toHaveLength(1);
    // The single surviving edge must originate from the always-kept hub — edges were re-filtered to
    // kept endpoints, not left stale.
    expect(capped.edges[0]!.source).toBe(hubId);
  });

  it("receipt metadata carries ONLY post-gate/post-truncation counts (no pre-gate total leaks)", () => {
    const store = freshStore();
    write(store, "agent_codex", "notes/hub.md", "# Hub\n\n[[leaf-a]] [[leaf-b]] [[leaf-c]]");
    write(store, "agent_codex", "notes/leaf-a.md", "# A");
    write(store, "agent_codex", "notes/leaf-b.md", "# B");
    write(store, "agent_codex", "notes/leaf-c.md", "# C");

    const capped = graphAs(store, "user_avenox", 2);
    const metadata = capped.retrievalReceipt.metadata ?? {};
    expect(Object.keys(metadata).sort()).toEqual(["edgeCount", "maxNodes", "mode", "nodeCount", "truncated"]);
    expect(metadata.nodeCount).toBe(capped.nodes.length);
    expect(metadata.truncated).toBe(true);
    // No field reveals how many documents exist beyond the cap.
    expect(Object.keys(metadata).some((key) => /total|pre|hidden|all/i.test(key))).toBe(false);
  });
});

describe("buildDocumentGraph — maxNodes boundary clamping", () => {
  function seedFourDocs(): InMemoryHubStore {
    const store = freshStore();
    write(store, "agent_codex", "notes/hub.md", "# Hub\n\n[[leaf-a]] [[leaf-b]] [[leaf-c]]");
    write(store, "agent_codex", "notes/leaf-a.md", "# A");
    write(store, "agent_codex", "notes/leaf-b.md", "# B");
    write(store, "agent_codex", "notes/leaf-c.md", "# C");
    return store;
  }

  it.each([0, -3, 1.9])("clamps maxNodes=%s to a single node and still flags truncation", (maxNodes) => {
    const graph = graphAs(seedFourDocs(), "user_avenox", maxNodes);
    expect(graph.nodes).toHaveLength(1);
    expect(graph.truncated).toBe(true);
  });

  it("falls back to the default (no truncation) for a non-finite maxNodes — a stray NaN cannot disable the cap", () => {
    const graph = graphAs(seedFourDocs(), "user_avenox", Number.NaN);
    expect(graph.truncated).toBe(false);
    expect(graph.nodes.length).toBeGreaterThanOrEqual(4);
  });
});

describe("buildDocumentGraph — receipt", () => {
  it("appends a retrieval receipt with a valid surface and document-graph mode", () => {
    const store = freshStore();
    write(store, "agent_codex", "notes/source.md", "# Source\n\n[[target]]");
    write(store, "agent_codex", "notes/target.md", "# Target");

    const graph = graphAs(store, "user_avenox");
    expect(graph.retrievalReceipt.surface).toBe("web");
    expect(graph.retrievalReceipt.metadata).toMatchObject({ mode: "document-graph" });
    expect(graph.retrievalReceipt.metadata!.nodeCount).toBe(graph.nodes.length);
    expect(graph.retrievalReceipt.metadata!.edgeCount).toBe(graph.edges.length);
  });
});

describe("computeDocumentGraphLayout — pure deterministic geometry", () => {
  function gNode(id: string, degree: number): DocumentGraphNode {
    return { id, path: `${id}.md`, title: id, kind: "markdown", status: "active", degree, inDegree: degree, outDegree: 0 };
  }

  const cx = 600; // default width 1200 / 2
  const cy = 450; // default height 900 / 2
  const distFromCenter = (p: { x: number; y: number }) => Math.hypot(p.x - cx, p.y - cy);

  it("returns {} for an empty node list", () => {
    expect(computeDocumentGraphLayout([])).toEqual({});
  });

  it("centres a single node", () => {
    const positions = computeDocumentGraphLayout([gNode("only", 0)]);
    expect(Object.keys(positions)).toHaveLength(1);
    expect(positions.only).toEqual({ x: cx, y: cy });
  });

  it("is bit-identical across repeated runs (deterministic)", () => {
    const nodes = [gNode("a", 5), gNode("b", 2), gNode("c", 0), gNode("d", 2)];
    expect(computeDocumentGraphLayout(nodes)).toEqual(computeDocumentGraphLayout(nodes));
  });

  it("is independent of input array order (stable id-keyed sort, not array index)", () => {
    const nodes = [gNode("a", 5), gNode("b", 2), gNode("c", 0), gNode("d", 2)];
    const forward = computeDocumentGraphLayout(nodes);
    const shuffled = computeDocumentGraphLayout([...nodes].reverse());
    expect(shuffled).toEqual(forward);
  });

  it("places a high-degree node closer to centre than a degree-0 node", () => {
    const positions = computeDocumentGraphLayout([gNode("hub", 9), gNode("iso", 0)]);
    expect(distFromCenter(positions.hub!)).toBeLessThan(distFromCenter(positions.iso!));
  });

  it("gives every node a finite, non-NaN coordinate (hubs, mid, isolated)", () => {
    const positions = computeDocumentGraphLayout([gNode("a", 9), gNode("b", 3), gNode("c", 1), gNode("d", 0), gNode("e", 0)]);
    for (const position of Object.values(positions)) {
      expect(Number.isFinite(position.x)).toBe(true);
      expect(Number.isFinite(position.y)).toBe(true);
    }
  });

  it("ignores the wall clock (identical output under different system times)", () => {
    vi.useFakeTimers();
    try {
      const nodes = [gNode("a", 4), gNode("b", 1), gNode("c", 0)];
      vi.setSystemTime(new Date("2020-01-01T00:00:00.000Z"));
      const first = computeDocumentGraphLayout(nodes);
      vi.setSystemTime(new Date("2031-12-31T23:59:59.000Z"));
      const second = computeDocumentGraphLayout(nodes);
      expect(second).toEqual(first);
    } finally {
      vi.useRealTimers();
    }
  });
});
