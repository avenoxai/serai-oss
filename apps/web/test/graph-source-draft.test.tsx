import type { ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GraphSnapshot } from "../lib/dao/graph";
import { GraphClient } from "../app/app/graph/graph-client";
import { GateEditor } from "../app/app/graph/gate-editor";

// Run the rendered input and button handlers with stateful hooks; no graph writes or services.
const hooks = vi.hoisted(() => ({
  cursor: 0, slots: [] as unknown[], invalidate: vi.fn(),
  layouts: [] as Array<{ index: number; run: () => void | (() => void); deps: unknown[] }>
}));
vi.mock("react", async (importOriginal) => ({
  ...await importOriginal<typeof import("react")>(),
  useState: (initial: unknown) => {
    const index = hooks.cursor++;
    if (!(index in hooks.slots)) hooks.slots[index] = typeof initial === "function" ? (initial as () => unknown)() : initial;
    return [hooks.slots[index], (next: unknown) => {
      hooks.slots[index] = typeof next === "function" ? (next as (value: unknown) => unknown)(hooks.slots[index]) : next;
    }];
  },
  useRef: (initial: unknown) => {
    const index = hooks.cursor++;
    if (!(index in hooks.slots)) hooks.slots[index] = { current: initial };
    return hooks.slots[index];
  },
  useEffect: () => undefined,
  useLayoutEffect: (run: () => void | (() => void), deps: unknown[]) => {
    const index = hooks.cursor++;
    const previous = hooks.slots[index] as { deps: unknown[] } | undefined;
    if (!previous || deps.some((value, i) => !Object.is(value, previous.deps[i]))) hooks.layouts.push({ index, run, deps });
  },
  useMemo: (create: () => unknown, deps: unknown[]) => {
    const index = hooks.cursor++;
    const previous = hooks.slots[index] as { deps: unknown[]; value: unknown } | undefined;
    if (!previous || deps.some((value, i) => !Object.is(value, previous.deps[i]))) hooks.slots[index] = { deps, value: create() };
    return (hooks.slots[index] as { value: unknown }).value;
  },
  useCallback: (callback: unknown) => callback
}));
vi.mock("next-themes", () => ({ useTheme: () => ({ resolvedTheme: "light" }) }));
vi.mock("@tanstack/react-query", () => ({ useQueryClient: () => ({ invalidateQueries: hooks.invalidate }) }));
vi.mock("../components/app-shell/hub-scope-context", () => ({ useHubScope: () => ({ workspaceId: "ws", projectId: "project" }) }));
vi.mock("../app/app/activity/use-war-room-realtime", () => ({ useWarRoomRealtime: () => ({ snapshot: { events: [], latestSequence: 0 }, realtimeHealthy: true, caughtUp: true }) }));
vi.mock("@xyflow/react", () => ({ Background: () => null, Controls: () => null, ReactFlow: () => null, MarkerType: {}, useNodesState: (nodes: unknown) => [nodes, vi.fn(), vi.fn()] }));

const initialSnapshot = {
  workspaceId: "ws", projectId: "project", nodes: [], edges: [],
  head: { latestWarRoomSequence: 0, resourceVersionHeads: {}, resourceVersionHeadsAuthority: { status: "complete" }, resourceVersionHeadsContinuation: { status: "complete" } },
  live: { events: [], latestSequence: 0 }, layout: { positions: {}, staleNodeIds: [] }
} as unknown as GraphSnapshot;
const savedSnapshot = { ...initialSnapshot, head: { ...initialSnapshot.head, latestWarRoomSequence: 1 } };
type Element = ReactElement<Record<string, any>>;
function elements(node: unknown): Element[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!node || typeof node !== "object" || !("props" in node)) return [];
  const element = node as Element;
  return [element, ...elements(element.props.children)];
}
function render() {
  hooks.cursor = 0;
  const tree = GraphClient({ initialSnapshot, projectId: "project", actorId: "actor" });
  for (const { index, run, deps } of hooks.layouts.splice(0)) {
    (hooks.slots[index] as { cleanup?: () => void } | undefined)?.cleanup?.();
    hooks.slots[index] = { deps, cleanup: run() };
  }
  const all = elements(tree);
  return {
    input: all.find((element) => element.type === "input")!,
    button: all.find((element) => element.type === "button" && elements(element).length > 0 && JSON.stringify(element.props.children).includes("Add source"))!,
    text: JSON.stringify(tree)
  };
}
function type(value: string) { render().input.props.onChange({ target: { value } }); }
function deferred() {
  let resolve!: (value: Response) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<Response>((yes, no) => { resolve = yes; reject = no; });
  const fetcher = vi.fn().mockReturnValue(promise);
  vi.stubGlobal("fetch", fetcher);
  return { resolve, reject, fetcher };
}
const success = () => Response.json({ result: { resourceId: "source-a" }, snapshot: savedSnapshot });
beforeEach(() => { hooks.cursor = 0; hooks.slots = []; hooks.layouts = []; vi.clearAllMocks(); });
afterEach(() => {
  for (const slot of hooks.slots) (slot as { cleanup?: () => void } | undefined)?.cleanup?.();
  vi.unstubAllGlobals();
});

describe("GraphClient Add source draft", () => {
  it("preserves and can submit the next draft while installing the submitted source snapshot", async () => {
    const request = deferred();
    type(" Source A ");
    const pending = render().button.props.onClick();
    expect(JSON.parse(request.fetcher.mock.calls[0]![1].body)).toMatchObject({ projectId: "project", actorId: "actor", mutationType: "register_context_source", params: { name: "Source A", type: "manual-upload" } });
    expect(render().button.props.disabled).toBe(true);
    expect(render().input.props.disabled).not.toBe(true);
    type("Source B");
    request.resolve(success());
    await pending;
    expect(render().input.props.value).toBe("Source B");
    expect(render().button.props.disabled).toBe(false);
    expect(hooks.slots[0]).toEqual(savedSnapshot);
    expect(hooks.invalidate).toHaveBeenCalledTimes(1);
    request.fetcher.mockResolvedValueOnce(success());
    await render().button.props.onClick();
    expect(JSON.parse(request.fetcher.mock.calls[1]![1].body).params.name).toBe("Source B");
    expect(render().input.props.value).toBe("");
  });

  it("clears an unchanged raw draft after success", async () => {
    const request = deferred(); type(" Source A ");
    const pending = render().button.props.onClick();
    request.resolve(success()); await pending;
    expect(render().input.props.value).toBe("");
  });

  it("preserves a raw draft edit even when its trimmed name matches the submitted name", async () => {
    const request = deferred(); type("Source A");
    const pending = render().button.props.onClick(); type(" Source A ");
    request.resolve(success()); await pending;
    expect(render().input.props.value).toBe(" Source A ");
  });

  it("preserves the draft on conflict while refreshing the graph snapshot", async () => {
    const request = deferred(); type("Source A");
    const pending = render().button.props.onClick(); type("Source B");
    request.fetcher.mockResolvedValueOnce(Response.json({ snapshot: savedSnapshot }));
    request.resolve(Response.json({ error: "Graph changed" }, { status: 409 }));
    await pending;
    expect(render().input.props.value).toBe("Source B");
    expect(render().button.props.disabled).toBe(false);
    expect(hooks.slots[0]).toEqual(savedSnapshot);
    expect(hooks.slots[1]).toBe("Graph changed");
    expect(request.fetcher.mock.calls[1]![0]).toContain("/api/graph/snapshot?");
    expect(hooks.invalidate).toHaveBeenCalledTimes(1);
  });

  it("does not submit duplicates before rerender or while pending", async () => {
    const request = deferred(); type("Source A");
    const button = render().button;
    const pending = button.props.onClick();
    const duplicate = button.props.onClick();
    type("Source B");
    const nextDraftWhilePending = render().button.props.onClick();
    const requestCount = request.fetcher.mock.calls.length;
    request.resolve(success()); await Promise.all([pending, duplicate, nextDraftWhilePending]);
    expect(requestCount).toBe(1);
    expect(render().input.props.value).toBe("Source B");
  });

  it.each(["http", "network", "invalid-json"])("retains the next draft after %s failure and allows retry", async (failure) => {
    const request = deferred(); type("Source A");
    const pending = render().button.props.onClick(); type("Source B");
    if (failure === "network") request.reject(new Error("Network unavailable"));
    else request.resolve(failure === "http" ? Response.json({ error: "Mutation rejected" }, { status: 500 }) : new Response("not json"));
    await pending;
    expect(render().input.props.value).toBe("Source B");
    expect(render().button.props.disabled).toBe(false);
    expect(hooks.slots[0]).toBe(initialSnapshot);
    expect(hooks.slots[2]).toEqual(expect.any(String));
    expect(hooks.invalidate).not.toHaveBeenCalled();
    request.fetcher.mockResolvedValueOnce(success());
    await render().button.props.onClick();
    expect(render().input.props.value).toBe("");
  });

  it("does not submit a whitespace-only draft", async () => {
    const request = deferred(); type("   ");
    expect(render().button.props.disabled).toBe(true);
    const pending = render().button.props.onClick();
    request.resolve(success()); await pending;
    expect(request.fetcher).not.toHaveBeenCalled();
  });
});

describe("GateEditor Save validation feedback", () => {
  const onError = vi.fn();
  const onSaved = vi.fn();
  function renderGate() {
    hooks.cursor = 0;
    const tree = GateEditor({ projectId: "project", actorId: "actor", busy: false, onError, onSaved });
    for (const { index, run, deps } of hooks.layouts.splice(0)) {
      (hooks.slots[index] as { cleanup?: () => void } | undefined)?.cleanup?.();
      hooks.slots[index] = { deps, cleanup: run() };
    }
    const all = elements(tree);
    return {
      name: all.find((element) => element.type === "input")!,
      policy: all.find((element) => element.type === "textarea")!,
      save: all.find((element) => element.type === "button" && element.props.children === "Save gate")!,
      text: JSON.stringify(tree)
    };
  }
  async function flush() { for (let i = 0; i < 16; i++) await Promise.resolve(); }

  it.each([
    { failure: "network rejection", error: "Validation request failed. Check the connection and retry.", settle: (request: ReturnType<typeof deferred>) => request.reject(new Error("Network unavailable")) },
    { failure: "HTTP failure", error: "Validation request failed.", settle: (request: ReturnType<typeof deferred>) => request.resolve(Response.json({ error: "Unavailable" }, { status: 503 })) },
    { failure: "incomplete validation", error: "Validation response was incomplete.", settle: (request: ReturnType<typeof deferred>) => request.resolve(Response.json({ validation: { valid: true } })) },
    { failure: "invalid JSON", error: "Validation response was incomplete.", settle: (request: ReturnType<typeof deferred>) => request.resolve(new Response("{")) }
  ])("preserves $failure feedback, blocks the write, and allows a valid retry", async ({ error, settle }) => {
    const request = deferred();
    renderGate().name.props.onChange({ target: { value: " Gate A " } });
    renderGate().save.props.onClick();
    expect(renderGate().save.props.disabled).toBe(true);
    settle(request);
    await flush();
    expect(request.fetcher.mock.calls.map(([url]) => url)).toEqual(["/api/graph/policy/validate"]);
    expect(onSaved).not.toHaveBeenCalled();
    expect(renderGate().save.props.disabled).toBe(false);
    expect(onError).toHaveBeenLastCalledWith(error);
    expect(onError).not.toHaveBeenCalledWith("Fix the Cedar errors before saving the gate.");

    request.fetcher.mockResolvedValueOnce(Response.json({ validation: { valid: true, errors: [], warnings: [] } }));
    request.fetcher.mockResolvedValueOnce(Response.json({}));
    renderGate().save.props.onClick();
    await flush();
    expect(request.fetcher.mock.calls.map(([url]) => url)).toEqual(["/api/graph/policy/validate", "/api/graph/policy/validate", "/api/graph/mutations"]);
    expect(JSON.parse(request.fetcher.mock.calls[2]![1].body)).toEqual({ projectId: "project", actorId: "actor", mutationType: "upsert_policy_rule", params: { name: "Gate A", policyText: "permit(principal, action, resource);" } });
    expect(onSaved).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenLastCalledWith(null);
    expect(renderGate().save.props.disabled).toBe(false);
    expect(renderGate().text).toContain("Valid Cedar");
  });

  it("keeps invalid Cedar feedback and blocks the write after completed validation", async () => {
    const request = deferred();
    renderGate().policy.props.onChange({ target: { value: "permit(" } });
    renderGate().save.props.onClick();
    request.resolve(Response.json({ validation: { valid: false, errors: ["Current Cedar syntax error"], warnings: [] } }));
    await flush();
    expect(request.fetcher.mock.calls.map(([url]) => url)).toEqual(["/api/graph/policy/validate"]);
    expect(JSON.parse(request.fetcher.mock.calls[0]![1].body)).toEqual({ policyText: "permit(" });
    expect(onSaved).not.toHaveBeenCalled();
    expect(onError).toHaveBeenLastCalledWith("Fix the Cedar errors before saving the gate.");
    expect(renderGate().text).toContain("Current Cedar syntax error");
    expect(renderGate().save.props.disabled).toBe(false);
  });
});
