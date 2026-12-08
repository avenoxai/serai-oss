// Drift guard: the public architecture map (lib/architecture/map-data.ts) must mirror the
// skeleton of the internal system map (docs/system-map.html, the `const DATA = {…}` blob):
// same layer and cluster ids, same node ids with the same layer/cluster, the same edge
// multiset (from->to:kind, repeated pairs included), and the same flows with the same
// ordered steps. Prose is free to differ; ids and wiring are not.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { beforeEach, describe, expect, it } from "vitest";
import { ARCHITECTURE_MAP } from "../lib/architecture/map-data";
import { absentFromPublicExport, requireExportedPath } from "./helpers/public-export-absent";

const SYSTEM_MAP_HTML = fileURLToPath(new URL("../../../docs/system-map.html", import.meta.url));
const UPDATE_BOTH =
  "update BOTH docs/system-map.html and apps/web/lib/architecture/map-data.ts in the same change";

interface SourceNode {
  id: string;
  layer: string;
  cluster?: string;
}
interface SourceEdge {
  from: string;
  to: string;
  kind: string;
}
interface SourceFlow {
  id: string;
  steps: { nodeId: string }[];
}
interface SourceMap {
  layers: { id: string }[];
  clusters: { id: string }[];
  nodes: SourceNode[];
  edges: SourceEdge[];
  flows: SourceFlow[];
}

/**
 * Returns the source text of the `{…}` object literal assigned by the line-anchored
 * `const DATA =` statement. Braces inside strings and comments are ignored, and the
 * literal must close with a top-level `};`.
 */
function extractDataLiteral(html: string): string {
  const anchor = /^const DATA\s*=\s*\{/m.exec(html);
  if (!anchor) throw new Error("docs/system-map.html: no line starting with `const DATA = {` was found");
  const start = html.indexOf("{", anchor.index);
  let depth = 0;
  let quote: string | null = null;
  for (let i = start; i < html.length; i += 1) {
    const ch = html[i];
    if (quote) {
      if (ch === "\\") i += 1;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
    } else if (ch === "/" && html[i + 1] === "*") {
      const close = html.indexOf("*/", i + 2);
      if (close === -1) break;
      i = close + 1;
    } else if (ch === "/" && html[i + 1] === "/") {
      const newline = html.indexOf("\n", i + 2);
      if (newline === -1) break;
      i = newline;
    } else if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        if (html[i + 1] !== ";") {
          throw new Error("docs/system-map.html: the DATA object literal is not closed by a top-level `};`");
        }
        return html.slice(start, i + 1);
      }
    }
  }
  throw new Error("docs/system-map.html: the DATA object literal is never closed");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function recordsAt(root: Record<string, unknown>, key: string): Record<string, unknown>[] {
  const list = root[key];
  if (!Array.isArray(list) || !list.every(isRecord)) {
    throw new Error(`docs/system-map.html: DATA.${key} is not an array of objects`);
  }
  return list;
}

function stringAt(item: Record<string, unknown>, key: string, where: string): string {
  const value = item[key];
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`docs/system-map.html: ${where}.${key} is not a non-empty string`);
  }
  return value;
}

function parseSystemMap(html: string): SourceMap {
  const data: unknown = runInNewContext(`(${extractDataLiteral(html)})`, Object.create(null), { timeout: 1_000 });
  if (!isRecord(data)) throw new Error("docs/system-map.html: DATA did not evaluate to an object");
  return {
    layers: recordsAt(data, "layers").map((layer, i) => ({ id: stringAt(layer, "id", `layers[${i}]`) })),
    clusters: recordsAt(data, "clusters").map((cluster, i) => ({ id: stringAt(cluster, "id", `clusters[${i}]`) })),
    nodes: recordsAt(data, "nodes").map((node, i) => {
      const where = `nodes[${i}]`;
      const parsed: SourceNode = { id: stringAt(node, "id", where), layer: stringAt(node, "layer", where) };
      if (node.cluster !== undefined) parsed.cluster = stringAt(node, "cluster", where);
      return parsed;
    }),
    edges: recordsAt(data, "edges").map((edge, i) => ({
      from: stringAt(edge, "from", `edges[${i}]`),
      to: stringAt(edge, "to", `edges[${i}]`),
      kind: stringAt(edge, "kind", `edges[${i}]`),
    })),
    flows: recordsAt(data, "flows").map((flow, i) => ({
      id: stringAt(flow, "id", `flows[${i}]`),
      steps: recordsAt(flow, "steps").map((step, j) => ({ nodeId: stringAt(step, "nodeId", `flows[${i}].steps[${j}]`) })),
    })),
  };
}

/** Human-readable drift lines for two id lists; empty when they match as sets. */
function setDrift(what: string, source: readonly string[], publicMap: readonly string[]): string[] {
  const inSource = new Set(source);
  const inPublic = new Set(publicMap);
  return [
    ...[...inSource]
      .filter((id) => !inPublic.has(id))
      .map((id) => `${what} "${id}" is in docs/system-map.html but missing from map-data.ts; ${UPDATE_BOTH}`),
    ...[...inPublic]
      .filter((id) => !inSource.has(id))
      .map((id) => `${what} "${id}" is in map-data.ts but not in docs/system-map.html; ${UPDATE_BOTH}`),
  ];
}

function countBy(keys: readonly string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const key of keys) counts.set(key, (counts.get(key) ?? 0) + 1);
  return counts;
}

/** Drift lines for two key lists compared as multisets (repeated keys must repeat equally). */
function multisetDrift(what: string, source: readonly string[], publicMap: readonly string[]): string[] {
  const sourceCounts = countBy(source);
  const publicCounts = countBy(publicMap);
  const problems: string[] = [];
  for (const key of new Set([...source, ...publicMap])) {
    const s = sourceCounts.get(key) ?? 0;
    const p = publicCounts.get(key) ?? 0;
    if (s !== p) {
      problems.push(`${what} "${key}" appears ${s}x in docs/system-map.html but ${p}x in map-data.ts; ${UPDATE_BOTH}`);
    }
  }
  return problems;
}

const edgeKey = (edge: { from: string; to: string; kind: string }): string => `${edge.from}->${edge.to}:${edge.kind}`;

// docs/system-map.html is internal and not part of the public export. There the drift checks skip
// with that reason; the empty map below is only ever seen by skipped tests.
const SYSTEM_MAP = "docs/system-map.html";
const systemMapAbsent = absentFromPublicExport(SYSTEM_MAP);
const requireSystemMap = (context: { skip: (note?: string) => void }): void => requireExportedPath(context, SYSTEM_MAP);
const source: SourceMap = systemMapAbsent
  ? { layers: [], clusters: [], nodes: [], edges: [], flows: [] }
  : parseSystemMap(readFileSync(SYSTEM_MAP_HTML, "utf8"));

describe("docs/system-map.html DATA parser", () => {
  it("finds a non-trivial DATA blob, so drift checks cannot pass vacuously", (context) => {
    requireSystemMap(context);
    expect(source.layers.length).toBeGreaterThanOrEqual(5);
    expect(source.clusters.length).toBeGreaterThanOrEqual(5);
    expect(source.nodes.length).toBeGreaterThanOrEqual(50);
    expect(source.edges.length).toBeGreaterThanOrEqual(100);
    expect(source.flows.length).toBeGreaterThanOrEqual(5);
    expect(source.flows.every((flow) => flow.steps.length > 0)).toBe(true);
  });

  it("anchors on the script statement, not on a prose mention of `const DATA`", () => {
    const html = [
      "<p>All content lives in the single `const DATA = {…}` blob below.</p>",
      "<script>",
      'const DATA = { layers: [{ id: "only" }] };',
      "</script>",
    ].join("\n");
    expect(extractDataLiteral(html)).toBe('{ layers: [{ id: "only" }] }');
  });

  it.each([
    ["a brace inside a double-quoted string", 'const DATA = { a: "}{", b: 1 };\nconst NEXT = {};', '{ a: "}{", b: 1 }'],
    ["an escaped quote before a brace", 'const DATA = { a: "\\"}", b: 2 };', '{ a: "\\"}", b: 2 }'],
    ["a `};` inside a block comment", "const DATA = { /* }; */ a: 3 };", "{ /* }; */ a: 3 }"],
    ["a brace inside a line comment", "const DATA = {\n  // } not the end\n  a: 4\n};", "{\n  // } not the end\n  a: 4\n}"],
  ])("ignores %s", (_label, html, expected) => {
    expect(extractDataLiteral(html)).toBe(expected);
  });

  it("throws when the page has no DATA statement", () => {
    expect(() => extractDataLiteral("<p>const DATA = {…}</p>")).toThrow(/no line starting with `const DATA = \{`/);
  });

  it("throws when the literal never closes", () => {
    expect(() => extractDataLiteral("const DATA = { a: [1, 2 ")).toThrow(/never closed/);
  });

  it("throws when the literal is not terminated by a top-level `};`", () => {
    expect(() => extractDataLiteral("const DATA = { a: 1 }\nfoo();")).toThrow(/not closed by a top-level `\};`/);
  });

  it("rejects a blob whose nodes are missing required fields", () => {
    expect(() => parseSystemMap('const DATA = { layers: [], clusters: [], nodes: [{ id: "x" }], edges: [], flows: [] };')).toThrow(
      /nodes\[0\]\.layer is not a non-empty string/,
    );
  });
});

describe("layers", () => {
  beforeEach(requireSystemMap);

  it("has exactly the layer ids of docs/system-map.html", () => {
    expect(setDrift("layer", source.layers.map((l) => l.id), ARCHITECTURE_MAP.layers.map((l) => l.id))).toEqual([]);
  });
});

describe("clusters", () => {
  beforeEach(requireSystemMap);

  it("has exactly the cluster ids of docs/system-map.html", () => {
    expect(setDrift("cluster", source.clusters.map((c) => c.id), ARCHITECTURE_MAP.clusters.map((c) => c.id))).toEqual([]);
  });
});

describe("nodes", () => {
  beforeEach(requireSystemMap);

  it("has exactly the node ids of docs/system-map.html", () => {
    expect(setDrift("node", source.nodes.map((n) => n.id), ARCHITECTURE_MAP.nodes.map((n) => n.id))).toEqual([]);
  });

  it("places every node in the same layer and cluster", () => {
    const publicById = new Map(ARCHITECTURE_MAP.nodes.map((node) => [node.id, node]));
    const problems = source.nodes.flatMap((node) => {
      const mirror = publicById.get(node.id);
      if (!mirror) return [];
      const was = `layer=${node.layer} cluster=${node.cluster ?? "(none)"}`;
      const now = `layer=${mirror.layer} cluster=${mirror.cluster ?? "(none)"}`;
      return was === now
        ? []
        : [`node "${node.id}" is ${was} in docs/system-map.html but ${now} in map-data.ts; ${UPDATE_BOTH}`];
    });
    expect(problems).toEqual([]);
  });
});

describe("edges", () => {
  beforeEach(requireSystemMap);

  it("has the same from->to:kind multiset as docs/system-map.html, repeated pairs included", () => {
    expect(multisetDrift("edge", source.edges.map(edgeKey), ARCHITECTURE_MAP.edges.map(edgeKey))).toEqual([]);
  });
});

describe("flows", () => {
  beforeEach(requireSystemMap);

  it("has exactly the flow ids of docs/system-map.html", () => {
    expect(setDrift("flow", source.flows.map((f) => f.id), ARCHITECTURE_MAP.flows.map((f) => f.id))).toEqual([]);
  });

  if (systemMapAbsent) {
    // No source flows to enumerate: keep a visible, skipped stand-in instead of an empty table.
    it("every flow keeps the same ordered steps", () => {});
  } else {
    it.each(source.flows.map((flow) => [flow.id, flow] as const))("flow %s keeps the same ordered steps", (id, flow) => {
      const mirror = ARCHITECTURE_MAP.flows.find((f) => f.id === id);
      const expected = flow.steps.map((step) => step.nodeId);
      const actual = mirror?.steps.map((step) => step.nodeId) ?? [];
      expect(
        actual,
        `flow ${id} steps differ; docs/system-map.html has [${expected.join(" > ")}] but map-data.ts has [${actual.join(" > ")}]; ${UPDATE_BOTH}`,
      ).toEqual(expected);
    });
  }
});
