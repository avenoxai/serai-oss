import type { ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GraphSnapshot } from "../lib/dao/graph";

// Execute GraphClient's real hooks, rendered controls and GateEditor onSaved callback.
// This deterministic component/effect seam does not mount React or a browser canvas.
const hooks = vi.hoisted(() => ({
  cursor: 0,
  dirty: false,
  slots: [] as unknown[],
  setters: [] as Array<(next: unknown) => void>,
  layoutEffects: [] as Array<{ index: number; run: () => void | (() => void); deps: unknown[] }>,
  effects: [] as Array<{ index: number; run: () => void | (() => void); deps: unknown[] }>,
  invalidate: vi.fn(),
  scope: { workspaceId: "workspace-a", projectId: "project-a" },
  live: { events: [], latestSequence: 0 }
}));
vi.mock("react", async (importOriginal) => ({
  ...await importOriginal<typeof import("react")>(),
  useState(initial: unknown) {
    const index = hooks.cursor++;
    if (!(index in hooks.slots)) hooks.slots[index] = typeof initial === "function" ? (initial as () => unknown)() : initial;
    hooks.setters[index] ??= (next: unknown) => {
      const value = typeof next === "function" ? (next as (previous: unknown) => unknown)(hooks.slots[index]) : next;
      if (!Object.is(value, hooks.slots[index])) hooks.dirty = true;
      hooks.slots[index] = value;
    };
    return [hooks.slots[index], hooks.setters[index]];
  },
  useRef(initial: unknown) {
    const index = hooks.cursor++;
    return hooks.slots[index] ??= { current: initial };
  },
  useMemo(compute: () => unknown, deps: unknown[]) {
    const index = hooks.cursor++;
    const previous = hooks.slots[index] as { deps: unknown[]; value: unknown } | undefined;
    if (!previous || deps.some((value, i) => !Object.is(value, previous.deps[i]))) hooks.slots[index] = { deps, value: compute() };
    return (hooks.slots[index] as { value: unknown }).value;
  },
  useCallback(callback: unknown, deps: unknown[]) {
    const index = hooks.cursor++;
    const previous = hooks.slots[index] as { deps: unknown[]; value: unknown } | undefined;
    if (!previous || deps.some((value, i) => !Object.is(value, previous.deps[i]))) hooks.slots[index] = { deps, value: callback };
    return (hooks.slots[index] as { value: unknown }).value;
  },
  useEffect(run: () => void | (() => void), deps: unknown[]) {
    const index = hooks.cursor++;
    const previous = hooks.slots[index] as { deps: unknown[] } | undefined;
    if (!previous || deps.some((value, i) => !Object.is(value, previous.deps[i]))) hooks.effects.push({ index, run, deps });
  },
  useLayoutEffect(run: () => void | (() => void), deps: unknown[]) {
    const index = hooks.cursor++;
    const previous = hooks.slots[index] as { deps: unknown[] } | undefined;
    if (!previous || deps.some((value, i) => !Object.is(value, previous.deps[i]))) hooks.layoutEffects.push({ index, run, deps });
  }
}));
vi.mock("next-themes", () => ({ useTheme: () => ({ resolvedTheme: "light" }) }));
vi.mock("@tanstack/react-query", () => ({ useQueryClient: () => ({ invalidateQueries: hooks.invalidate }) }));
vi.mock("../components/app-shell/hub-scope-context", () => ({ useHubScope: () => hooks.scope }));
vi.mock("../app/app/activity/use-war-room-realtime", () => ({ useWarRoomRealtime: () => ({ snapshot: hooks.live, realtimeHealthy: true, caughtUp: true }) }));
vi.mock("../app/app/graph/gate-editor", () => ({ GateEditor: () => null }));
vi.mock("@xyflow/react", async () => {
  const { useState } = await import("react");
  return {
    Background: () => null, Controls: () => null, ReactFlow: () => null, MarkerType: {},
    useNodesState: (initial: unknown[]) => [...useState(initial), vi.fn()]
  };
});

import { ReactFlow } from "@xyflow/react";
import { GraphClient } from "../app/app/graph/graph-client";
import { GateEditor } from "../app/app/graph/gate-editor";

type Element = ReactElement<Record<string, unknown>>;
function elements(value: unknown): Element[] {
  if (Array.isArray(value)) return value.flatMap(elements);
  if (!value || typeof value !== "object" || !("props" in value)) return [];
  const element = value as Element;
  return [element, ...elements(element.props.children)];
}
function snapshot(label: string, projectId = "project-a"): GraphSnapshot {
  return {
    workspaceId: "workspace-a", projectId,
    nodes: [{ id: label, entityId: label, kind: "context_source", lane: "context", label }], edges: [],
    head: { latestWarRoomSequence: 0, resourceVersionHeads: {}, resourceVersionHeadsAuthority: { status: "complete" }, resourceVersionHeadsContinuation: { status: "complete" } },
    live: { events: [], executionLogs: [], liveItems: [], latestSequence: 0 },
    layout: { positions: {}, staleNodeIds: [] }
  } as unknown as GraphSnapshot;
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
type Request = ReturnType<typeof deferred<Response>> & { url: string; init?: RequestInit };
let requests: Request[];
let props: Parameters<typeof GraphClient>[0];
function renderPhase() {
  hooks.cursor = 0;
  hooks.dirty = false;
  return GraphClient(props) as Element;
}
function flushEffects() {
  for (const { index, run, deps } of hooks.effects.splice(0)) {
    (hooks.slots[index] as { cleanup?: () => void } | undefined)?.cleanup?.();
    hooks.slots[index] = { deps, cleanup: run() };
  }
}
function flushLayoutEffects() {
  for (const { index, run, deps } of hooks.layoutEffects.splice(0)) {
    (hooks.slots[index] as { cleanup?: () => void } | undefined)?.cleanup?.();
    hooks.slots[index] = { deps, cleanup: run() };
  }
}
function render() {
  let tree!: Element;
  for (let pass = 0; pass < 10; pass += 1) {
    tree = renderPhase();
    flushLayoutEffects();
    flushEffects();
    if (!hooks.dirty) return tree;
  }
  throw new Error("GraphClient fixture did not settle.");
}
function unmount() {
  for (const slot of hooks.slots) (slot as { cleanup?: () => void } | undefined)?.cleanup?.();
}
function flowNodes() {
  return elements(render()).find((element) => element.type === ReactFlow)!.props.nodes as Array<{ id: string }>;
}
function expectNode(label: string) { expect(flowNodes().map((node) => node.id)).toEqual([label]); }
function savedCallback() {
  const gate = elements(render()).find((element) => element.type === GateEditor)!;
  return gate.props.onSaved as () => Promise<void>;
}
function refresh() { return savedCallback()(); }
function sourceCallback(name: string) {
  const input = elements(render()).find((element) => element.type === "input")!;
  (input.props.onChange as (event: { target: { value: string } }) => void)({ target: { value: name } });
  const button = elements(render()).find((element) => element.type === "button" && JSON.stringify(element.props.children).includes("Add source"))!;
  expect(button.props.disabled).toBe(false);
  return button.props.onClick as () => Promise<void>;
}
function addSource(name: string) { return sourceCallback(name)(); }
async function tick() { for (let i = 0; i < 8; i += 1) await Promise.resolve(); }
async function delayBody(index: number, status = 200) {
  const body = deferred<{ snapshot?: GraphSnapshot; error?: string }>();
  requests[index]!.resolve({ ok: status < 400, status, json: () => body.promise } as Response);
  await tick();
  return body;
}
beforeEach(() => {
  hooks.cursor = 0; hooks.dirty = false; hooks.slots = []; hooks.setters = []; hooks.layoutEffects = []; hooks.effects = [];
  hooks.invalidate.mockReset();
  hooks.scope.workspaceId = "workspace-a"; hooks.scope.projectId = "project-a";
  props = { initialSnapshot: snapshot("Initial"), projectId: "project-a", actorId: "actor-a" };
  requests = [];
  // Ignore transport cancellation deliberately: ownership must also fence late JSON bodies.
  vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
    const request = { ...deferred<Response>(), url, init };
    requests.push(request);
    return request.promise;
  }));
  render();
});
afterEach(() => { unmount(); vi.unstubAllGlobals(); });

function inputValue() {
  return elements(render()).find((element) => element.type === "input")!.props.value;
}
function expectBusy(busy: boolean) {
  expect(elements(render()).find((element) => element.type === GateEditor)!.props.busy).toBe(busy);
}
function expectMessage(message: string, present: boolean) {
  expect(elementsText(render()).includes(message)).toBe(present);
}
function elementsText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(elementsText).join("");
  if (value && typeof value === "object" && "props" in value) return elementsText((value as Element).props.children);
  return "";
}
function changeTarget(target: "project" | "workspace" | "actor" = "project", label = "Current dashboard") {
  const next = snapshot(label, target === "project" ? "project-b" : "project-a");
  if (target === "workspace") next.workspaceId = "workspace-b";
  props = { initialSnapshot: next, projectId: next.projectId, actorId: target === "actor" ? "actor-b" : "actor-a" };
  hooks.scope.workspaceId = next.workspaceId;
  hooks.scope.projectId = next.projectId;
  expectNode(label);
}

describe("GraphClient mutation ownership", () => {
  it.each(["transport", "body"])("keeps project B when project A's successful %s finishes", async (phase) => {
    const pending = addSource("Source A");
    const body = phase === "body" ? await delayBody(0) : undefined;
    changeTarget();
    if (body) body.resolve({ snapshot: snapshot("Obsolete A") });
    else requests[0]!.resolve(Response.json({ snapshot: snapshot("Obsolete A") }));
    await pending;
    expectNode("Current dashboard");
    expect(inputValue()).toBe("Source A");
    expect(hooks.invalidate).not.toHaveBeenCalled();
  });

  it.each(["workspace", "actor"] as const)("fences a successful body after the %s changes", async (target) => {
    const pending = addSource("Source A");
    const body = await delayBody(0);
    changeTarget(target);
    body.resolve({ snapshot: snapshot("Obsolete A") });
    await pending;
    expectNode("Current dashboard");
    expect(hooks.invalidate).not.toHaveBeenCalled();
  });

  it.each([409, 500])("does not display an obsolete HTTP %s response or refresh its scope", async (status) => {
    const pending = addSource("Source A");
    const body = await delayBody(0, status);
    changeTarget();
    body.resolve({ error: "Obsolete mutation failed" });
    await pending;
    expectMessage("Obsolete mutation failed", false);
    expectNode("Current dashboard");
    expect(requests).toHaveLength(1);
    expect(hooks.invalidate).not.toHaveBeenCalled();
  });

  it.each(["transport", "body"])("suppresses an obsolete %s rejection", async (phase) => {
    const pending = addSource("Source A");
    const body = phase === "body" ? await delayBody(0) : undefined;
    changeTarget();
    if (body) body.reject(new Error("Obsolete mutation failed"));
    else requests[0]!.reject(new Error("Obsolete mutation failed"));
    await pending;
    expectMessage("Obsolete mutation failed", false);
    expectBusy(false);
  });

  it("does not revive the first A mutation after A to B to A navigation", async () => {
    const pending = addSource("Source A");
    const body = await delayBody(0);
    changeTarget();
    props = { ...props, projectId: "project-a", initialSnapshot: snapshot("Current A") };
    hooks.scope.projectId = "project-a";
    expectNode("Current A");
    body.resolve({ snapshot: snapshot("Obsolete A") });
    await pending;
    expectNode("Current A");
    expect(hooks.invalidate).not.toHaveBeenCalled();
  });

  it("ignores an old body after the target commits and before passive cleanup", async () => {
    const pending = addSource("Source A");
    const body = await delayBody(0);
    props = { ...props, projectId: "project-b", initialSnapshot: snapshot("Current B", "project-b") };
    renderPhase();
    flushLayoutEffects();
    body.resolve({ snapshot: snapshot("Obsolete A") });
    await pending;
    expect(hooks.invalidate).not.toHaveBeenCalled();
    flushEffects();
    expectNode("Current B");
  });

  it("does not submit retained source or layout callbacks after navigation", async () => {
    const source = sourceCallback("Source A");
    const layout = elements(render()).find((element) => element.type === "button" && elementsText(element).includes("Save layout"))!.props.onClick as () => void;
    changeTarget();
    const pending = source();
    layout();
    const unexpectedCount = requests.length;
    for (const request of requests) request.resolve(Response.json({ snapshot: snapshot("Obsolete A") }));
    await pending;
    await tick();
    expect(unexpectedCount).toBe(0);
    expectBusy(false);
    expectNode("Current dashboard");
  });

  it("keeps a pending mutation current when a different-target render is abandoned", async () => {
    const pending = addSource("Source A");
    const body = await delayBody(0);
    const committedProps = props;
    const committedSlots = [...hooks.slots];
    props = { ...props, projectId: "project-b", initialSnapshot: snapshot("Abandoned B", "project-b") };
    renderPhase();
    props = committedProps;
    hooks.slots = committedSlots;
    hooks.layoutEffects = [];
    hooks.effects = [];
    body.resolve({ snapshot: snapshot("Source A") });
    await pending;
    expectNode("Source A");
    expectBusy(false);
    expect(hooks.invalidate).toHaveBeenCalledTimes(1);
  });

  it("does not invalidate or clear B's busy state when A's conflict refresh finishes", async () => {
    const first = addSource("Source A");
    requests[0]!.resolve(Response.json({ error: "Conflict A" }, { status: 409 }));
    await tick();
    expect(requests).toHaveLength(2);
    const refreshBody = await delayBody(1);
    changeTarget();
    const second = addSource("Source B");
    expect(requests).toHaveLength(3);
    refreshBody.resolve({ snapshot: snapshot("Obsolete A") });
    await first;
    expectBusy(true);
    expectMessage("Conflict A", false);
    expect(hooks.invalidate).not.toHaveBeenCalled();
    requests[2]!.resolve(Response.json({ snapshot: snapshot("Source B", "project-b") }));
    await second;
    expectNode("Source B");
    expectBusy(false);
    expect(hooks.invalidate).toHaveBeenCalledTimes(1);
  });

  it("keeps B's layout save busy when A's source request rejects", async () => {
    const first = addSource("Source A");
    const body = await delayBody(0);
    changeTarget();
    const layout = elements(render()).find((element) => element.type === "button" && elementsText(element).includes("Save layout"))!;
    expect(layout.props.disabled).toBe(false);
    (layout.props.onClick as () => void)();
    expect(requests).toHaveLength(2);
    expect(JSON.parse(requests[1]!.init!.body as string)).toMatchObject({ projectId: "project-b", mutationType: "save_layout" });
    expectBusy(true);
    body.reject(new Error("Obsolete mutation failed"));
    await first;
    expectBusy(true);
    expectMessage("Obsolete mutation failed", false);
    requests[1]!.resolve(Response.json({ snapshot: snapshot("Layout B", "project-b") }));
    await tick();
    expectBusy(false);
    expectNode("Layout B");
    expect(hooks.invalidate).toHaveBeenCalledTimes(1);
  });

  it.each(["success", "conflict", "error", "rejection"])("keeps B's pending mutation busy after A's %s cleanup", async (outcome) => {
    const first = addSource("Source A");
    const body = await delayBody(0, outcome === "conflict" ? 409 : outcome === "error" ? 500 : 200);
    changeTarget();
    const submitB = sourceCallback("Source B");
    const second = submitB();
    expect(requests).toHaveLength(2);
    expect(JSON.parse(requests[1]!.init!.body as string)).toMatchObject({ projectId: "project-b" });
    expectBusy(true);
    if (outcome === "rejection") body.reject(new Error("Obsolete mutation failed"));
    else if (outcome === "success") body.resolve({ snapshot: snapshot("Obsolete A") });
    else body.resolve({ error: "Obsolete mutation failed" });
    await first;
    expectBusy(true);
    expectNode("Current dashboard");
    expectMessage("Obsolete mutation failed", false);
    // This callback captured busy=false before B submitted. A's finally must leave
    // B's synchronous duplicate-submit lock intact as well as its rendered busy flag.
    const duplicate = submitB();
    const requestCount = requests.length;
    for (const request of requests.slice(2)) request.resolve(Response.json({ snapshot: snapshot("Unexpected duplicate", "project-b") }));
    await duplicate;
    expect(requestCount).toBe(2);
    requests[1]!.resolve(Response.json({ snapshot: snapshot("Source B", "project-b") }));
    await second;
    expectBusy(false);
    expectNode("Source B");
    expect(inputValue()).toBe("");
    expect(hooks.invalidate).toHaveBeenCalledTimes(1);
  });

  it.each(["success", "conflict", "rejection"])("does not write state after unmount on %s", async (outcome) => {
    const pending = addSource("Source A");
    const body = await delayBody(0, outcome === "conflict" ? 409 : 200);
    unmount();
    const committedSlots = [...hooks.slots];
    if (outcome === "rejection") body.reject(new Error("Obsolete mutation failed"));
    else if (outcome === "conflict") body.resolve({ error: "Obsolete mutation failed" });
    else {
      const obsolete = snapshot("Obsolete A");
      obsolete.head.resourceVersionHeadsContinuation = { status: "incomplete", nextCursor: "obsolete-cursor" };
      body.resolve({ snapshot: obsolete });
    }
    await pending;
    expect(hooks.slots).toEqual(committedSlots);
    expect(requests).toHaveLength(1);
    expect(hooks.invalidate).not.toHaveBeenCalled();
  });

  it("preserves a current mutation across a same-scope dashboard update", async () => {
    const pending = addSource("Source A");
    const body = await delayBody(0);
    props = { ...props, initialSnapshot: snapshot("Updated dashboard") };
    expectNode("Updated dashboard");
    body.resolve({ snapshot: snapshot("Source A") });
    await pending;
    expectNode("Source A");
    expectBusy(false);
    expect(inputValue()).toBe("");
    expect(hooks.invalidate).toHaveBeenCalledTimes(1);
  });

  it.each(["http", "transport", "body"])("still displays a current %s failure and preserves the source draft", async (phase) => {
    const pending = addSource("Retry source");
    const body = phase === "body" ? await delayBody(0) : undefined;
    expectBusy(true);
    if (body) body.reject(new Error("Current mutation failed"));
    else if (phase === "transport") requests[0]!.reject(new Error("Current mutation failed"));
    else requests[0]!.resolve(Response.json({ error: "Current mutation failed" }, { status: 500 }));
    await pending;
    expectMessage("Current mutation failed", true);
    expectBusy(false);
    expect(inputValue()).toBe("Retry source");
    expectNode("Initial");
  });

  it("still displays and refreshes a current conflict", async () => {
    const pending = addSource("Retry source");
    requests[0]!.resolve(Response.json({ error: "Current conflict" }, { status: 409 }));
    await tick();
    expectMessage("Current conflict", true);
    expectBusy(true);
    expect(requests).toHaveLength(2);
    requests[1]!.resolve(Response.json({ snapshot: snapshot("Latest A") }));
    await pending;
    expectNode("Latest A");
    expectBusy(false);
    expect(inputValue()).toBe("Retry source");
    expect(hooks.invalidate).toHaveBeenCalledTimes(1);
  });
});

describe("GraphClient snapshot refresh ownership", () => {
  it("installs a current refresh and keeps its existing request scope", async () => {
    const pending = refresh();
    expect(requests[0]!.url).toBe("/api/graph/snapshot?projectId=project-a&includeLive=0&actorId=actor-a");
    expect(requests[0]!.init?.cache).toBe("no-store");
    requests[0]!.resolve(Response.json({ snapshot: snapshot("Refreshed") }));
    await pending;
    expectNode("Refreshed");
    expect(hooks.invalidate).toHaveBeenCalledTimes(1);
  });

  it("does not remove a just-added source when an earlier gate refresh body finishes", async () => {
    const pending = refresh();
    const oldBody = await delayBody(0);
    // GateEditor's working flag is local; Add source is an independently enabled parent control.
    const mutation = addSource("New source");
    expect(requests[1]!.url).toBe("/api/graph/mutations");
    expect(JSON.parse(requests[1]!.init!.body as string)).toMatchObject({ projectId: "project-a", mutationType: "register_context_source" });
    requests[1]!.resolve(Response.json({ snapshot: snapshot("New source") }));
    await mutation;
    expectNode("New source");
    oldBody.resolve({ snapshot: snapshot("Old gate snapshot") });
    await pending;
    expectNode("New source");
  });

  it.each(["transport", "body"])("keeps the latest refresh when an older %s finishes last", async (phase) => {
    const first = refresh();
    const body = phase === "body" ? await delayBody(0) : undefined;
    const second = refresh();
    requests[1]!.resolve(Response.json({ snapshot: snapshot("Latest refresh") }));
    await second;
    if (body) body.resolve({ snapshot: snapshot("Obsolete refresh") });
    else requests[0]!.resolve(Response.json({ snapshot: snapshot("Obsolete refresh") }));
    await first;
    expectNode("Latest refresh");
  });

  it.each(["same-project", "other-project"])("keeps a newer %s dashboard snapshot after an old body finishes", async (target) => {
    const pending = refresh();
    const body = await delayBody(0);
    const projectId = target === "other-project" ? "project-b" : "project-a";
    hooks.scope.projectId = projectId;
    props = { ...props, projectId, initialSnapshot: snapshot("Current dashboard", projectId) };
    expectNode("Current dashboard");
    body.resolve({ snapshot: snapshot("Obsolete dashboard") });
    await pending;
    expectNode("Current dashboard");
  });

  it("does not revive the first A refresh after navigating A to B to A", async () => {
    const pending = refresh();
    const body = await delayBody(0);
    props = { ...props, projectId: "project-b", initialSnapshot: snapshot("Project B", "project-b") };
    hooks.scope.projectId = "project-b";
    expectNode("Project B");
    props = { ...props, projectId: "project-a", initialSnapshot: snapshot("Current A") };
    hooks.scope.projectId = "project-a";
    expectNode("Current A");
    body.resolve({ snapshot: snapshot("Obsolete A") });
    await pending;
    expectNode("Current A");
  });

  it("allows a retained same-scope callback to refresh after a dashboard update", async () => {
    const saved = savedCallback();
    props = { ...props, initialSnapshot: snapshot("Updated dashboard") };
    expectNode("Updated dashboard");
    const pending = saved();
    expect(requests).toHaveLength(1);
    requests[0]!.resolve(Response.json({ snapshot: snapshot("Fresh gate snapshot") }));
    await pending;
    expectNode("Fresh gate snapshot");
  });

  it.each(["project", "workspace", "actor"])("does not start an old gate callback's refresh after the %s changes", async (target) => {
    const saved = savedCallback();
    const next = snapshot("Current dashboard", target === "project" ? "project-b" : "project-a");
    if (target === "workspace") next.workspaceId = "workspace-b";
    props = { initialSnapshot: next, projectId: next.projectId, actorId: target === "actor" ? "actor-b" : "actor-a" };
    hooks.scope.workspaceId = next.workspaceId;
    hooks.scope.projectId = next.projectId;
    expectNode("Current dashboard");
    // An old GateEditor save can complete later and call the onSaved captured at submit time.
    const pending = saved();
    const unexpectedCount = requests.length;
    for (const request of requests) request.resolve(Response.json({ snapshot: snapshot("Obsolete callback") }));
    await pending;
    expect(unexpectedCount).toBe(0);
    expectNode("Current dashboard");
  });

  it("rejects the retained old-target callback after commit but before passive cleanup runs", async () => {
    const saved = savedCallback();
    props = { ...props, projectId: "project-b", initialSnapshot: snapshot("Current dashboard", "project-b") };
    hooks.scope.projectId = "project-b";
    renderPhase();
    flushLayoutEffects();
    const pending = saved();
    const unexpectedCount = requests.length;
    for (const request of requests) request.resolve(Response.json({ snapshot: snapshot("Obsolete callback") }));
    await pending;
    flushEffects();
    expect(unexpectedCount).toBe(0);
    expectNode("Current dashboard");
  });

  it("keeps committed callbacks usable when a different-target render is abandoned", async () => {
    const saved = savedCallback();
    const committedProps = props;
    const committedSlots = [...hooks.slots];
    props = { ...props, projectId: "project-b", initialSnapshot: snapshot("Abandoned B", "project-b") };
    renderPhase();
    // React discards work-in-progress hook state/effects, but ref objects are shared with
    // the committed tree. A render-time ref write would incorrectly disable saved here.
    props = committedProps;
    hooks.slots = committedSlots;
    hooks.layoutEffects = [];
    hooks.effects = [];
    const pending = saved();
    const requestCount = requests.length;
    for (const request of requests) request.resolve(Response.json({ snapshot: snapshot("Current A") }));
    await pending;
    expect(requestCount).toBe(1);
    expectNode("Current A");
  });

  it("does not revive a retained callback from the previous A scope incarnation", async () => {
    const saved = savedCallback();
    props = { ...props, projectId: "project-b", initialSnapshot: snapshot("Project B", "project-b") };
    expectNode("Project B");
    props = { ...props, projectId: "project-a", initialSnapshot: snapshot("Current A") };
    expectNode("Current A");
    const pending = saved();
    const unexpectedCount = requests.length;
    for (const request of requests) request.resolve(Response.json({ snapshot: snapshot("Obsolete callback") }));
    await pending;
    expect(unexpectedCount).toBe(0);
    expectNode("Current A");
  });

  it("does not start a retained gate callback's refresh after unmount", async () => {
    const saved = savedCallback();
    unmount();
    const pending = saved();
    const unexpectedCount = requests.length;
    for (const request of requests) request.resolve(Response.json({ snapshot: snapshot("Unmounted callback") }));
    await pending;
    expect(unexpectedCount).toBe(0);
  });

  it.each(["transport", "body"])("suppresses superseded %s errors instead of reporting them on the current graph", async (phase) => {
    const pending = refresh();
    const body = phase === "body" ? await delayBody(0) : undefined;
    const outcome = pending.then(() => "resolved", () => "rejected");
    props = { ...props, initialSnapshot: snapshot("Current dashboard") };
    expectNode("Current dashboard");
    if (body) body.reject(new Error("Obsolete body failure"));
    else requests[0]!.reject(new Error("Obsolete transport failure"));
    expect(await outcome).toBe("resolved");
    expectNode("Current dashboard");
  });

  it.each(["transport", "body"])("still reports a current %s failure to GateEditor", async (phase) => {
    const pending = refresh();
    const body = phase === "body" ? await delayBody(0) : undefined;
    const outcome = pending.catch((error: unknown) => error);
    const error = new Error("Current refresh failed");
    if (body) body.reject(error);
    else requests[0]!.reject(error);
    expect(await outcome).toBe(error);
    expectNode("Initial");
  });

  it("aborts a superseded refresh transport", async () => {
    const first = refresh();
    const firstSignal = requests[0]!.init?.signal;
    const second = refresh();
    expect(firstSignal?.aborted).toBe(true);
    requests[1]!.resolve(Response.json({ snapshot: snapshot("Current") }));
    requests[0]!.resolve(Response.json({ snapshot: snapshot("Old") }));
    await Promise.all([first, second]);
    expectNode("Current");
  });

  it("does not restart continuation reads from an obsolete body after unmount", async () => {
    const pending = refresh();
    const body = await delayBody(0);
    unmount();
    const obsolete = snapshot("Unmounted");
    obsolete.head.resourceVersionHeadsContinuation = { status: "incomplete", nextCursor: "obsolete-cursor" };
    body.resolve({ snapshot: obsolete });
    await pending;
    expect(requests).toHaveLength(1);
  });

  it("does not install a failed HTTP refresh", async () => {
    const pending = refresh();
    requests[0]!.resolve(Response.json({ error: "Unavailable" }, { status: 500 }));
    await pending;
    expectNode("Initial");
  });
});

function editButton(label: string) {
  return elements(render()).find((element) => element.type === "button" && JSON.stringify(element.props.children).includes(label))!;
}
function sourceDraft(name: string) {
  const input = elements(render()).find((element) => element.type === "input")!;
  (input.props.onChange as (event: { target: { value: string } }) => void)({ target: { value: name } });
  return editButton("Add source");
}
function currentBusy() { return elements(render()).find((element) => element.type === GateEditor)!.props.busy; }
function postTypes() {
  return requests.filter((request) => request.init?.method === "POST")
    .map((request) => (JSON.parse(request.init!.body as string) as { mutationType: string }).mutationType);
}
function clickLayout() { (editButton("Save layout").props.onClick as () => void)(); }
async function mutationBody(index: number, status = 200) {
  const body = deferred<{ snapshot?: GraphSnapshot; error?: string }>();
  requests[index]!.resolve({ status, ok: status < 400, json: () => body.promise } as Response);
  await tick();
  return body;
}
function dashboardUpdate(label = "Initial") {
  const next = snapshot(label);
  next.head.latestWarRoomSequence = 1;
  props = { ...props, initialSnapshot: next };
  expectNode(label);
  return next;
}
function sourceSnapshot() {
  const next = snapshot("Initial");
  next.head.latestWarRoomSequence = 2;
  next.nodes.push({ ...next.nodes[0]!, id: "New source", entityId: "New source", label: "New source" });
  return next;
}

describe("GraphClient parent mutation serialization", () => {
  it("keeps a new source visible after a dashboard update and an older layout response", async () => {
    clickLayout();
    const layoutBody = await mutationBody(0);
    // A changed head makes this a new query payload even with structural sharing.
    const layoutSnapshot = dashboardUpdate();
    const add = sourceDraft("New source");
    let source = (add.props.onClick as () => Promise<void>)();
    const overlappingPosts = requests.length;
    if (overlappingPosts === 1) {
      layoutBody.resolve({ snapshot: layoutSnapshot });
      await tick();
      await source;
      source = addSource("New source");
    }
    requests[1]!.resolve(Response.json({ snapshot: sourceSnapshot() }));
    await source;
    expect(flowNodes().map((node) => node.id)).toContain("New source");
    if (overlappingPosts === 2) layoutBody.resolve({ snapshot: layoutSnapshot });
    await tick();
    expect(flowNodes().map((node) => node.id)).toContain("New source");
    expect(overlappingPosts).toBe(1);
    expect(postTypes()).toEqual(["save_layout", "register_context_source"]);
    expect(currentBusy()).toBe(false);
  });

  it.each(["source", "layout"])("retains the %s mutation's lock through a same-scope dashboard update", async (firstKind) => {
    const retainedLayout = editButton("Save layout").props.onClick as () => void;
    const retainedSource = sourceDraft("New source").props.onClick as () => Promise<void>;
    const first = firstKind === "source" ? retainedSource() : retainedLayout();
    const body = await mutationBody(0);
    dashboardUpdate("Updated dashboard");
    const busyAfterDashboard = currentBusy();
    const second = firstKind === "source" ? retainedLayout() : retainedSource();
    const submittedTypes = postTypes();
    for (const request of requests.slice(1)) request.resolve(Response.json({ snapshot: snapshot("Unexpected second write") }));
    body.resolve({ snapshot: snapshot("First write") });
    await Promise.all([first, second]);
    await tick();
    expect(busyAfterDashboard).toBe(true);
    expect(submittedTypes).toEqual([firstKind === "source" ? "register_context_source" : "save_layout"]);
    expectNode("First write");
    expect(currentBusy()).toBe(false);
    // The other editing gesture remains usable once the owner finishes.
    const next = firstKind === "source" ? clickLayout() : addSource("New source");
    requests.at(-1)!.resolve(Response.json({ snapshot: snapshot("Next write") }));
    await next;
    await tick();
    expectNode("Next write");
    expect(currentBusy()).toBe(false);
  });

  it("serializes layout callbacks invoked twice before rerender and permits a later save", async () => {
    const save = editButton("Save layout").props.onClick as () => void;
    save();
    save();
    const submitted = requests.length;
    for (const request of requests) request.resolve(Response.json({ snapshot: snapshot("Saved layout") }));
    await tick();
    expect(submitted).toBe(1);
    expectNode("Saved layout");
    expect(currentBusy()).toBe(false);
    clickLayout();
    expect(requests).toHaveLength(2);
    requests[1]!.resolve(Response.json({ snapshot: snapshot("Later layout") }));
    await tick();
    expectNode("Later layout");
  });

  it("still installs a same-scope dashboard and the current write's completion while busy", async () => {
    clickLayout();
    const body = await mutationBody(0);
    dashboardUpdate("Current dashboard");
    const busyAfterDashboard = currentBusy();
    body.resolve({ snapshot: snapshot("Saved layout") });
    await tick();
    expect(busyAfterDashboard).toBe(true);
    expectNode("Saved layout");
    expect(currentBusy()).toBe(false);
    expect(hooks.invalidate).toHaveBeenCalledTimes(1);
  });

  it.each(["http", "transport", "body"])("releases a failed %s owner's lock for the next gesture", async (phase) => {
    const first = addSource("Retry source");
    const body = phase === "body" ? await mutationBody(0) : undefined;
    dashboardUpdate("Current dashboard");
    const busyAfterDashboard = currentBusy();
    if (body) body.reject(new Error("Write failed"));
    else if (phase === "transport") requests[0]!.reject(new Error("Write failed"));
    else requests[0]!.resolve(Response.json({ error: "Write failed" }, { status: 500 }));
    await first;
    expect(busyAfterDashboard).toBe(true);
    expect(currentBusy()).toBe(false);
    expectNode("Current dashboard");
    expect(elements(render()).find((element) => element.type === "input")!.props.value).toBe("Retry source");
    clickLayout();
    expect(requests).toHaveLength(2);
    requests[1]!.resolve(Response.json({ snapshot: snapshot("Recovered") }));
    await tick();
    expectNode("Recovered");
    expect(currentBusy()).toBe(false);
  });

  it("holds the mutation lock until its conflict refresh finishes", async () => {
    const retainedLayout = editButton("Save layout").props.onClick as () => void;
    const first = addSource("Retry source");
    requests[0]!.resolve(Response.json({ error: "Graph changed" }, { status: 409 }));
    await tick();
    expect(requests[1]!.url).toContain("/api/graph/snapshot?");
    dashboardUpdate("Current dashboard");
    const busyDuringRefresh = currentBusy();
    retainedLayout();
    const submittedTypes = postTypes();
    for (const request of requests.slice(2)) request.resolve(Response.json({ snapshot: snapshot("Unexpected write") }));
    requests[1]!.resolve(Response.json({ snapshot: snapshot("Old refresh") }));
    await first;
    expect(busyDuringRefresh).toBe(true);
    expect(submittedTypes).toEqual(["register_context_source"]);
    expectNode("Current dashboard");
    expect(currentBusy()).toBe(false);
    clickLayout();
    requests.at(-1)!.resolve(Response.json({ snapshot: snapshot("Saved layout") }));
    await tick();
    expectNode("Saved layout");
  });

  it("allows an independent read refresh without releasing a pending mutation", async () => {
    clickLayout();
    const body = await mutationBody(0);
    const read = refresh();
    requests[1]!.resolve(Response.json({ snapshot: snapshot("Refreshed dashboard") }));
    await read;
    expectNode("Refreshed dashboard");
    expect(currentBusy()).toBe(true);
    body.resolve({ snapshot: snapshot("Saved layout") });
    await tick();
    expectNode("Saved layout");
    expect(currentBusy()).toBe(false);
  });

  it("does not release the committed mutation's lock for an abandoned target render", async () => {
    const retainedLayout = editButton("Save layout").props.onClick as () => void;
    clickLayout();
    const body = await mutationBody(0);
    const committedProps = props;
    const committedSlots = [...hooks.slots];
    props = { ...props, projectId: "project-b", initialSnapshot: snapshot("Abandoned B", "project-b") };
    renderPhase();
    props = committedProps;
    hooks.slots = committedSlots;
    hooks.layoutEffects = [];
    hooks.effects = [];
    retainedLayout();
    const submitted = requests.length;
    for (const request of requests.slice(1)) request.resolve(Response.json({ snapshot: snapshot("Unexpected write") }));
    body.resolve({ snapshot: snapshot("Saved layout") });
    await tick();
    expect(submitted).toBe(1);
    expectNode("Saved layout");
    expect(currentBusy()).toBe(false);
  });

  it("lets a new target own its lock without the old request releasing it", async () => {
    clickLayout();
    const firstBody = await mutationBody(0);
    props = { ...props, projectId: "project-b", initialSnapshot: snapshot("Project B", "project-b") };
    hooks.scope.projectId = "project-b";
    expectNode("Project B");
    expect(currentBusy()).toBe(false);
    const saveB = editButton("Save layout").props.onClick as () => void;
    saveB();
    const secondBody = await mutationBody(1);
    expect(currentBusy()).toBe(true);
    firstBody.resolve({ snapshot: snapshot("Old layout") });
    await tick();
    const busyAfterOldCleanup = currentBusy();
    saveB();
    const submitted = requests.length;
    for (const request of requests.slice(2)) request.resolve(Response.json({ snapshot: snapshot("Unexpected write", "project-b") }));
    secondBody.resolve({ snapshot: snapshot("Saved B", "project-b") });
    await tick();
    expect(busyAfterOldCleanup).toBe(true);
    expect(submitted).toBe(2);
    expectNode("Saved B");
    expect(currentBusy()).toBe(false);
  });
});
