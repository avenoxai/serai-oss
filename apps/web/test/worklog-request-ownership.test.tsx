import type { ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Component/effect lifecycle harness, not mounted-browser coverage. Run the actual
// worklog client effects and filter callbacks with controllable timers and network responses.
const hooks = vi.hoisted(() => ({
  cursor: 0,
  slots: [] as unknown[],
  effects: [] as Array<{ index: number; run: () => void | (() => void); deps: unknown[] }>
}));
vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return {
    ...actual,
    useState(initial: unknown) {
      const index = hooks.cursor++;
      if (!(index in hooks.slots)) hooks.slots[index] = typeof initial === "function" ? (initial as () => unknown)() : initial;
      return [hooks.slots[index], (next: unknown) => {
        hooks.slots[index] = typeof next === "function" ? (next as (previous: unknown) => unknown)(hooks.slots[index]) : next;
      }];
    },
    useRef(initial: unknown) {
      const index = hooks.cursor++;
      return hooks.slots[index] ??= { current: initial };
    },
    useMemo(compute: () => unknown, deps: unknown[]) {
      const index = hooks.cursor++;
      const previous = hooks.slots[index] as { deps: unknown[]; value: unknown } | undefined;
      if (!previous || deps.some((value, i) => !Object.is(value, previous.deps[i]))) {
        hooks.slots[index] = { deps, value: compute() };
      }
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
      const previous = hooks.slots[index] as { deps: unknown[]; cleanup?: () => void } | undefined;
      if (!previous || deps.some((value, i) => !Object.is(value, previous.deps[i]))) {
        hooks.effects.push({ index, run, deps });
      }
    }
  };
});

const scope = vi.hoisted(() => ({ workspaceId: "workspace-a", projectId: "project-a" as string | null }));
vi.mock("../components/app-shell/hub-scope-context", () => ({ useHubScope: () => scope }));

import { WorklogPageClient, WorklogPageView } from "../app/app/worklog/page-client";
import WorklogLoading from "../app/app/worklog/loading";
import type { WorklogDashboard } from "../lib/dao/worklog";

type Element = ReactElement<Record<string, unknown>>;
// React renders first and flushes passive effects after the commit. The two halves are separate so a
// test can let a response settle in between, while the previous selection's effect is still live.
function renderPhase() {
  hooks.cursor = 0;
  return WorklogPageClient() as Element;
}
function flushEffects() {
  for (const { index, run, deps } of hooks.effects.splice(0)) {
    (hooks.slots[index] as { cleanup?: () => void } | undefined)?.cleanup?.();
    hooks.slots[index] = { deps, cleanup: run() };
  }
}
function render() {
  const tree = renderPhase();
  flushEffects();
  return tree;
}
function unmount() {
  for (const slot of hooks.slots) (slot as { cleanup?: () => void } | undefined)?.cleanup?.();
}
function descendants(value: unknown): Element[] {
  if (Array.isArray(value)) return value.flatMap(descendants);
  if (!value || typeof value !== "object" || !("props" in value)) return [];
  const element = value as Element;
  return [element, ...descendants(element.props.children)];
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const first: WorklogDashboard = {
  source: "demo", kind: null, limit: 50, total: 1, hasMore: false,
  entries: [{
    id: "old-milestone", kind: "milestone", title: "First project milestone", summary: "Fixture summary",
    actorId: "fixture-actor", actorLabel: "Fixture actor", surface: "codex", scope: "project",
    projectId: "project-a", refs: {}, recordedAt: "2026-10-10T12:00:00Z", createdAt: "2026-10-10T12:00:00Z", relativeAge: "now"
  }]
};
const second: WorklogDashboard = {
  ...first, kind: "decision",
  entries: [{ ...first.entries[0]!, id: "new-decision", kind: "decision", title: "Second project decision", projectId: "project-b" }]
};
let requests: Array<ReturnType<typeof deferred<Response>> & { url: string }>;
beforeEach(() => {
  hooks.cursor = 0;
  hooks.slots = [];
  hooks.effects = [];
  scope.workspaceId = "workspace-a";
  scope.projectId = "project-a";
  requests = [];
  vi.useFakeTimers();
  vi.stubGlobal("fetch", vi.fn((url: string) => {
    if (!url.startsWith("/api/worklog?")) throw new Error("Unexpected fixture URL");
    const request = { ...deferred<Response>(), url };
    requests.push(request);
    return request.promise;
  }));
  render();
});
afterEach(() => { unmount(); vi.useRealTimers(); vi.unstubAllGlobals(); });
async function settle() { await vi.advanceTimersByTimeAsync(0); }
async function respond(index: number, dashboard = first) {
  requests[index]!.resolve(Response.json(dashboard));
  await settle();
}
function expectDashboard(dashboard: WorklogDashboard) {
  const tree = render();
  expect(tree.type).toBe(WorklogPageView);
  expect(tree.props.dashboard).toEqual(dashboard);
}
function chooseFacet(facet: string) {
  const view = render();
  expect(view.type).toBe(WorklogPageView);
  const renderedView = WorklogPageView(view.props as Parameters<typeof WorklogPageView>[0]);
  const button = descendants(renderedView).find((element) => element.type === "button" && element.props.children === facet)!;
  (button.props.onClick as () => void)();
}

describe("worklog request ownership", () => {
  it.each(["workspace", "project", "workspace-wide"])("hides old rows on the first %s change render and while pending", async (selection) => {
    await respond(0);
    expectDashboard(first);
    if (selection === "workspace") scope.workspaceId = "workspace-b";
    else scope.projectId = selection === "workspace-wide" ? null : "project-b";
    expect(render().type).toBe(WorklogLoading);
    expect(render().type).toBe(WorklogLoading);
    expect(requests).toHaveLength(2);
    await respond(1, second);
    expectDashboard(second);
  });

  it("hides old-kind rows when the real filter button selects another kind", async () => {
    await respond(0);
    chooseFacet("decision");
    expect(render().type).toBe(WorklogLoading);
    expect(render().type).toBe(WorklogLoading);
    expect(requests[1]!.url).toContain("kind=decision");
    await respond(1, second);
    expectDashboard(second);
    expect(render().props.facet).toBe("decision");
  });

  it("does not relabel a previous selection's error on the first new-scope render", async () => {
    requests[0]!.reject(new Error("Old scope fixture error"));
    await settle();
    expect(render().type).not.toBe(WorklogLoading);
    scope.projectId = "project-b";
    expect(render().type).toBe(WorklogLoading);
    await respond(1);
    expectDashboard(first);
  });

  it.each(["success", "error"])("ignores a superseded %s after a newer scope resolves", async (outcome) => {
    scope.projectId = "project-b";
    render();
    await respond(1, second);
    if (outcome === "success") await respond(0);
    else { requests[0]!.reject(new Error("Old request fixture error")); await settle(); }
    expectDashboard(second);
  });

  it.each(["success", "error"])("ignores the first A request's %s after an A → B → A switch", async (outcome) => {
    scope.projectId = "project-b";
    render();
    scope.projectId = "project-a";
    expect(render().type).toBe(WorklogLoading);
    await respond(2, second);
    if (outcome === "success") await respond(0);
    else { requests[0]!.reject(new Error("Superseded A fixture error")); await settle(); }
    await respond(1);
    expectDashboard(second);
  });

  it("keeps the previous selection's response hidden when it settles before that effect is cleaned up", async () => {
    scope.projectId = "project-b";
    // First render of the new selection: its effect is queued, the old request is not cancelled yet.
    expect(renderPhase().type).toBe(WorklogLoading);
    await respond(0);
    flushEffects();
    expect(requests).toHaveLength(2);
    expect(requests[1]!.url).toContain("projectId=project-b");
    expect(render().type).toBe(WorklogLoading);
    await respond(1, second);
    expectDashboard(second);
  });

  it("keeps cached rows for the same selection while a return request is pending", async () => {
    await respond(0);
    scope.projectId = "project-b";
    expect(render().type).toBe(WorklogLoading);
    scope.projectId = "project-a";
    expectDashboard(first);
    await respond(1, second);
    expectDashboard(first);
    await respond(2);
    expectDashboard(first);
  });

  it("does not refetch when the selected kind is clicked again", async () => {
    await respond(0);
    chooseFacet("all");
    expectDashboard(first);
    expect(requests).toHaveLength(1);
  });

  it("shows a current failure and recovers after another selection", async () => {
    requests[0]!.reject(new Error("Current fixture error"));
    await settle();
    const errorPanel = descendants(render()).find((element) => "state" in element.props);
    expect(errorPanel?.props.state).toBeDefined();
    scope.projectId = "project-b";
    render();
    await respond(1);
    expectDashboard(first);
  });

  it("keeps pagination bounded and requests the next page", async () => {
    const more = { ...first, total: 75, hasMore: true };
    await respond(0, more);
    const view = render();
    (view.props.onLoadMore as () => void)();
    expectDashboard(more);
    expect(requests[1]!.url).toContain("limit=100");
    const expanded = { ...more, limit: 100, hasMore: false };
    await respond(1, expanded);
    expectDashboard(expanded);
  });

  it("does not update state after unmount", async () => {
    unmount();
    const before = [...hooks.slots];
    await respond(0);
    expect(hooks.slots).toEqual(before);
  });
});
