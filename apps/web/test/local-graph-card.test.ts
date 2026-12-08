import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { buildLocalGraphUrl } from "../components/ui-bits/local-graph-card";

// LocalGraphCard itself is hook + ReactFlow bound and cannot run in the node env; only the pure
// URL builder is exercised here. The integrator's /api/documents/graph route consumes these URLs,
// so this pins the exact querystring contract (local=1, focusDocumentId encoded, depth echoed).

describe("buildLocalGraphUrl", () => {
  it("includes scopeParams, local=1, the focus id, and the depth", () => {
    const url = buildLocalGraphUrl("workspaceId=ws&projectId=proj", "doc_1", 2);
    expect(url).toBe(
      "/api/documents/graph?workspaceId=ws&projectId=proj&local=1&focusDocumentId=doc_1&depth=2"
    );
  });

  it("omits the leading separator when scopeParams is empty", () => {
    const url = buildLocalGraphUrl("", "doc_1", 2);
    expect(url).toBe("/api/documents/graph?local=1&focusDocumentId=doc_1&depth=2");
    // No dangling "&" or "?&" when there is no scope to prepend.
    expect(url).not.toContain("?&");
    expect(url).not.toContain("&&");
  });

  it("always sets local=1 (the flag that scopes the query to a neighborhood)", () => {
    expect(buildLocalGraphUrl("workspaceId=ws", "doc_1", 1)).toContain("local=1");
    expect(buildLocalGraphUrl("", "doc_1", 3)).toContain("local=1");
  });

  it("encodes the focus id so reserved characters survive the querystring", () => {
    const url = buildLocalGraphUrl("workspaceId=ws", "doc/with space&amp=1", 2);
    expect(url).toContain("focusDocumentId=doc%2Fwith%20space%26amp%3D1");
    // The raw, unencoded form must not leak into the URL (it would corrupt the params).
    expect(url).not.toContain("focusDocumentId=doc/with space&amp=1");
  });

  it.each([1, 2, 3])("threads depth=%i through verbatim", (depth) => {
    const url = buildLocalGraphUrl("workspaceId=ws", "doc_1", depth);
    expect(url).toContain(`depth=${depth}`);
    expect(url.endsWith(`depth=${depth}`)).toBe(true);
  });

  it("emits parameters in a stable order: scope, local, focus, depth", () => {
    const url = buildLocalGraphUrl("workspaceId=ws&projectId=proj", "doc_1", 2);
    const localIdx = url.indexOf("local=1");
    const focusIdx = url.indexOf("focusDocumentId=");
    const depthIdx = url.indexOf("depth=");
    expect(url.indexOf("workspaceId=ws")).toBeLessThan(localIdx);
    expect(localIdx).toBeLessThan(focusIdx);
    expect(focusIdx).toBeLessThan(depthIdx);
  });

  it("produces a relative path beginning with the graph API route", () => {
    const url = buildLocalGraphUrl("", "doc_1", 1);
    expect(url.startsWith("/api/documents/graph?")).toBe(true);
  });

  it("parses back into the expected URLSearchParams (round-trip of the querystring)", () => {
    const url = buildLocalGraphUrl("workspaceId=ws&projectId=proj", "doc 1", 3);
    const query = url.slice(url.indexOf("?") + 1);
    const params = new URLSearchParams(query);
    expect(params.get("workspaceId")).toBe("ws");
    expect(params.get("projectId")).toBe("proj");
    expect(params.get("local")).toBe("1");
    expect(params.get("focusDocumentId")).toBe("doc 1");
    expect(params.get("depth")).toBe("3");
  });

  it("does not URL-encode the focus id when it has no reserved characters", () => {
    const url = buildLocalGraphUrl("workspaceId=ws", "doc_plain-123", 2);
    expect(url).toContain("focusDocumentId=doc_plain-123");
  });
});

describe("LocalGraphCard React Flow state contract", () => {
  it("syncs useNodesState when async graph payloads replace the initial node list", () => {
    const source = readFileSync(new URL("../components/ui-bits/local-graph-card.tsx", import.meta.url), "utf8");

    expect(source).toContain("const [nodes, setNodes, onNodesChange] = useNodesState(initialNodes);");
    // The sync effect re-applies the incoming server layout but preserves the user's drag positions.
    expect(source).toMatch(
      /useEffect\(\(\) => \{[\s\S]*?setNodes\(\(current\) => mergeNodePositions\(current, initialNodes\)\);[\s\S]*?\}, \[initialNodes, setNodes\]\)/
    );
  });

  it("memoizes graphNodes/graphEdges on `graph` so a null graph cannot trigger a setNodes render loop", () => {
    // Regression guard: the setNodes sync effect above is safe ONLY while its initialNodes input is
    // referentially stable across renders. If graphNodes falls back to a bare `graph?.nodes ?? []`
    // literal, a null graph re-allocates it every render -> initialNodes recomputes -> the effect
    // calls setNodes with a new array each render -> "Maximum update depth exceeded". Pin the memo.
    const source = readFileSync(new URL("../components/ui-bits/local-graph-card.tsx", import.meta.url), "utf8");

    expect(source).toMatch(/const graphNodes = useMemo\(\(\) => graph\?\.nodes \?\? \[\], \[graph\]\);/);
    expect(source).toMatch(/const graphEdges = useMemo\(\(\) => graph\?\.edges \?\? \[\], \[graph\]\);/);
    // The unstable bare-fallback form must not reappear.
    expect(source).not.toContain("const graphNodes = graph?.nodes ?? [];");
  });

  it("renders on-canvas zoom/fit Controls (matching the full-page graph)", () => {
    const source = readFileSync(new URL("../components/ui-bits/local-graph-card.tsx", import.meta.url), "utf8");
    expect(source).toMatch(/import \{[^}]*\bControls\b[^}]*\} from "@xyflow\/react";/s);
    expect(source).toContain("<Controls showInteractive={false}");
  });
});
