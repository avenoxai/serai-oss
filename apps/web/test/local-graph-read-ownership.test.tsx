import { isValidElement, type ReactElement, type ReactNode } from "react";
import type { Node, NodeChange } from "@xyflow/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LocalGraphCard } from "../components/ui-bits/local-graph-card";

// Execute the actual component, its callbacks and passive-effect cleanup with deferred
// HTTP/body responses. React Flow's canvas is a prop seam; this is not a browser test.
const hooks = vi.hoisted(() => ({ cursor: 0, slots: [] as unknown[], effects: [] as (() => void)[],
  cleanups: [] as (() => void)[], dirty: false, writes: 0, push: vi.fn() }));
vi.mock("react", async (original) => {
  const actual = await original<typeof import("react")>();
  function memo(factory: () => unknown, deps: unknown[]) {
    const index = hooks.cursor++;
    const prior = hooks.slots[index] as { deps: unknown[]; value: unknown } | undefined;
    if (!prior || deps.some((dep, i) => !Object.is(dep, prior.deps[i]))) {
      hooks.slots[index] = { deps, value: factory() };
    }
    return (hooks.slots[index] as { value: unknown }).value;
  }
  return { ...actual,
    useState: (initial: unknown) => {
      const index = hooks.cursor++;
      if (!(index in hooks.slots)) {
        const state = { value: typeof initial === "function" ? initial() : initial,
          set: (next: unknown) => {
            hooks.writes++;
            const value = typeof next === "function" ? next(state.value) : next;
            if (!Object.is(value, state.value)) hooks.dirty = true;
            state.value = value;
          } };
        hooks.slots[index] = state;
      }
      const state = hooks.slots[index] as { value: unknown; set: (next: unknown) => void };
      return [state.value, state.set];
    },
    useRef: (initial: unknown) => {
      const index = hooks.cursor++;
      if (!(index in hooks.slots)) hooks.slots[index] = { current: initial };
      return hooks.slots[index];
    },
    useMemo: memo,
    useCallback: (callback: unknown, deps: unknown[]) => memo(() => callback, deps),
    useEffect: (effect: () => (() => void) | void, deps: unknown[]) => {
      const index = hooks.cursor++;
      const prior = hooks.slots[index] as unknown[] | undefined;
      if (!prior || deps.some((dep, i) => !Object.is(dep, prior[i]))) {
        hooks.slots[index] = deps;
        hooks.effects.push(() => { hooks.cleanups[index]?.(); hooks.cleanups[index] = effect() || (() => {}); });
      }
    }
  };
});
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: hooks.push }) }));
vi.mock("next-themes", () => ({ useTheme: () => ({ resolvedTheme: "light" }) }));
vi.mock("@xyflow/react", async (original) => {
  const { useCallback, useState } = await import("react");
  const { applyNodeChanges } = await original<typeof import("@xyflow/react")>();
  return { ReactFlow: "ReactFlow", Background: "Background", Controls: "Controls",
    MarkerType: { ArrowClosed: "arrowclosed" },
    useNodesState: (initial: Node[]) => {
      const [nodes, setNodes] = useState(initial);
      const onNodesChange = useCallback((changes: NodeChange[]) => {
        setNodes((current) => applyNodeChanges(changes, current));
      }, []);
      return [nodes, setNodes, onNodesChange];
    }
  };
});

type Props = { children?: ReactNode; nodes?: Node[]; edges?: { id: string }[];
  onClick?: () => void; onNodesChange?: (changes: NodeChange[]) => void;
  onNodeClick?: (event: unknown, node: Node) => void;
  onNodeMouseEnter?: (event: unknown, node: Node) => void;
  onNodeMouseLeave?: () => void };
function collect(node: ReactNode, nodes: ReactElement<Props>[] = []): ReactElement<Props>[] {
  if (Array.isArray(node)) { node.forEach((child) => collect(child, nodes)); return nodes; }
  if (!isValidElement<Props>(node)) return nodes;
  nodes.push(node); collect(node.props.children, nodes); return nodes;
}
function textOf(node: ReactNode): string {
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (isValidElement<Props>(node)) return textOf(node.props.children);
  return typeof node === "string" || typeof node === "number" ? String(node) : "";
}
function at<T>(items: readonly T[], index: number): T {
  const value = items[index];
  if (value === undefined) throw new Error(`Missing fixture item ${index}`);
  return value;
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const requests: { url: string; signal: AbortSignal; response: ReturnType<typeof deferred<Response>> }[] = [];
let props: { focusId?: string; scopeParams: string };
function render(effects = true) {
  let tree: ReactNode;
  let passes = 0;
  do {
    if (++passes > 20) throw new Error("Component did not settle after 20 renders");
    hooks.cursor = 0; hooks.dirty = false;
    tree = LocalGraphCard(props);
    if (effects) hooks.effects.splice(0).forEach((effect) => effect());
  } while (effects && hooks.dirty);
  const nodes = collect(tree);
  return { text: textOf(tree), flow: nodes.find((node) => String(node.type) === "ReactFlow")?.props,
    depth: (value: number) => nodes.find((node) => node.type === "button" && node.props.children === value)!.props.onClick!() };
}
async function flush() { for (let i = 0; i < 20; i++) await Promise.resolve(); }
function graph(label: string, ids = ["shared", "neighbor"]) {
  return { source: "fixture", focusId: props.focusId, depth: 2, truncated: false,
    nodes: ids.map((id, i) => ({ id, path: `${label}/${id}.md`, title: `${label} ${id}`, kind: "markdown",
      status: "active", degree: 1, inDegree: 1, outDegree: 1, x: i * 100, y: i * 40 })),
    edges: ids.length > 1 ? [{ id: `${label}-edge`, source: ids[0], target: ids[1], kind: "wiki" }] : [] };
}
async function reply(index: number, body: unknown, status = 200) {
  at(requests, index).response.resolve(new Response(JSON.stringify(body), { status }));
  await flush();
}
async function delayBody(index: number, status = 200) {
  const body = deferred<unknown>();
  const response = new Response(null, { status });
  vi.spyOn(response, "json").mockReturnValue(body.promise);
  at(requests, index).response.resolve(response); await flush();
  expect(response.json).toHaveBeenCalledOnce();
  return body;
}
function labels(effects = true) { return render(effects).flow?.nodes?.map((node) => node.data.label) ?? []; }
function expectLoading(effects = true) {
  const view = render(effects);
  expect(view.text).toContain("Loading…");
  expect(view.flow).toBeUndefined();
}
function change(next: Partial<typeof props>, effects = true) { props = { ...props, ...next }; return render(effects); }
function unmount() { hooks.cleanups.forEach((cleanup) => cleanup?.()); hooks.cleanups = []; }
beforeEach(() => {
  hooks.cursor = 0; hooks.slots = []; hooks.effects = []; hooks.cleanups = []; hooks.dirty = false;
  hooks.writes = 0; hooks.push.mockClear(); requests.length = 0;
  props = { focusId: "doc_a", scopeParams: "workspaceId=ws_a&projectId=project_a" };
  vi.stubGlobal("fetch", vi.fn((url: string, init: RequestInit) => {
    const response = deferred<Response>();
    requests.push({ url, signal: init.signal as AbortSignal, response });
    return response.promise; // Deliberately ignores cancellation, as can an already-resolving body.
  }));
});
afterEach(() => { unmount(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe("LocalGraphCard read ownership", () => {
  it("renders loading rather than a false empty result before the first effect", () => {
    expectLoading(false);
  });

  it("loads the scoped graph and keeps node navigation and same-read renders intact", async () => {
    render(); expectLoading();
    expect(at(requests, 0).url).toBe("/api/documents/graph?workspaceId=ws_a&projectId=project_a&local=1&focusDocumentId=doc_a&depth=2");
    await reply(0, graph("Current"));
    const view = render();
    expect(labels()).toEqual(["Current shared", "Current neighbor"]);
    view.flow!.onNodeClick!({}, at(view.flow!.nodes!, 0));
    expect(hooks.push).toHaveBeenCalledWith("/documents?path=Current%2Fshared.md");
    render(); render(); expect(requests).toHaveLength(1);
  });

  it.each([
    ["focus", { focusId: "doc_b" }],
    ["project", { scopeParams: "workspaceId=ws_a&projectId=project_b" }],
    ["workspace", { scopeParams: "workspaceId=ws_b&projectId=project_a" }]
  ])("hides completed nodes immediately when %s changes", async (_name, next) => {
    render(); await reply(0, graph("Old")); render();
    change(next, false); expectLoading(false);
    render(); expectLoading();
    expect(at(requests, 0).signal.aborted).toBe(true);
    await reply(1, graph("New"));
    expect(labels()).toEqual(["New shared", "New neighbor"]);
  });

  it("hides the old depth until its replacement arrives and preserves dragged positions", async () => {
    render(); await reply(0, graph("Shallow"));
    const view = render();
    view.flow!.onNodesChange!([{ id: "shared", type: "position", position: { x: 777, y: 888 } }]); render();
    render().depth(3); expectLoading(false); render(); expectLoading();
    expect(at(requests, 1).url).toContain("depth=3");
    await reply(1, graph("Deep", ["shared", "neighbor", "distant"]));
    // The new depth's nodes must be usable before the separate React Flow sync effect.
    const next = render(false);
    expect(next.flow!.nodes!.map((node) => node.data.label)).toEqual(["Deep shared", "Deep neighbor", "Deep distant"]);
    expect(at(next.flow!.nodes!, 0).position).toEqual({ x: 777, y: 888 });
  });

  it("retains React Flow node changes and stable hover identities on the current graph", async () => {
    render(); await reply(0, graph("Current")); const view = render();
    view.flow!.onNodesChange!([{ id: "shared", type: "select", selected: true }]);
    const selected = render().flow!;
    expect(at(selected.nodes!, 0).selected).toBe(true);
    const neighbor = at(selected.nodes!, 1);
    selected.onNodeMouseEnter!({}, at(selected.nodes!, 0));
    const hovered = render().flow!;
    expect(at(hovered.nodes!, 1)).toBe(neighbor);
    hovered.onNodeMouseLeave!();
    expect(at(render().flow!.nodes!, 0).selected).toBe(true);
    expect(requests).toHaveLength(1);
  });

  it("does not expose the previous selection's error before effect cleanup", async () => {
    render(); await reply(0, { error: "Old graph denied" }, 403); render();
    change({ focusId: "doc_b" }, false);
    expectLoading(false); expect(render(false).text).not.toContain("Old graph denied");
  });

  it("ignores a superseded body that finishes after the newer graph", async () => {
    render(); const old = await delayBody(0);
    change({ focusId: "doc_b" }); await reply(1, graph("New")); render();
    old.resolve(graph("Old")); await flush();
    expect(labels()).toEqual(["New shared", "New neighbor"]);
  });

  it("ignores superseded fetch completion while the current request remains pending", async () => {
    render(); change({ focusId: "doc_b" });
    await reply(0, graph("Old")); expectLoading();
    await reply(1, graph("New")); expect(labels()).toEqual(["New shared", "New neighbor"]);
  });

  it.each(["http", "network", "body"])("does not let a late %s failure erase the current graph", async (kind) => {
    render(); const body = kind === "body" ? await delayBody(0) : undefined;
    change({ focusId: "doc_b" }); await reply(1, graph("New")); render();
    if (kind === "http") await reply(0, { error: "Old denied" }, 403);
    else if (body) body.reject(new Error("Old malformed body"));
    else at(requests, 0).response.reject(new Error("Old offline"));
    await flush(); expect(labels()).toEqual(["New shared", "New neighbor"]);
  });

  it("keeps the newest read through an A-B-A selection cycle", async () => {
    render(); const old = await delayBody(0);
    change({ focusId: "doc_b" }); change({ focusId: "doc_a" });
    await reply(2, graph("Newest")); render();
    old.resolve(graph("First A")); await reply(1, graph("B"));
    expect(labels()).toEqual(["Newest shared", "Newest neighbor"]);
  });

  it("clears completed state when focus is removed and starts fresh when restored", async () => {
    render(); await reply(0, graph("Old")); render();
    change({ focusId: undefined });
    expect(render().text).toContain("Select a document"); expect(requests).toHaveLength(1);
    change({ focusId: "doc_a" }, false); expectLoading(false); render();
    await reply(1, graph("Restored")); expect(labels()).toEqual(["Restored shared", "Restored neighbor"]);
  });

  it("does not commit a deferred body after unmount", async () => {
    render(); const body = await delayBody(0); unmount(); const writes = hooks.writes;
    expect(at(requests, 0).signal.aborted).toBe(true);
    body.resolve(graph("Unmounted")); await flush();
    expect(hooks.writes).toBe(writes);
  });

  it.each([403, 500])("shows a current %s error without obsolete nodes", async (status) => {
    render(); await reply(0, graph("Old")); render(); change({ focusId: "doc_b" });
    await reply(1, { error: "Current graph unavailable" }, status);
    expect(render().text).toContain("Current graph unavailable"); expect(render().flow).toBeUndefined();
  });

  it("shows No links only after a successful empty graph response", async () => {
    render(); expectLoading(); await reply(0, graph("Empty", []));
    expect(render().text).toContain("No links."); expect(render().flow).toBeUndefined();
  });
});
