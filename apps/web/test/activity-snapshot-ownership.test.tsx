import type { ReactElement } from "react";
import type { RedactedWarRoomSnapshot } from "@serai/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Offline component/effect harness: actual ActivityPageClient selects the real LiveView.
// Deferred fetch/body promises exercise ownership independently of transport cancellation.
// This does not mount a browser or test WarRoomLive's realtime subscriptions.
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


vi.mock("next/navigation", () => ({ useSearchParams: () => new URLSearchParams() }));
vi.mock("../app/app/activity/war-room-live", () => ({ WarRoomLive: () => null }));
vi.mock("../app/app/activity/run-history", () => ({ RunHistory: () => null }));
vi.mock("../app/app/activity/task-composer", () => ({ TaskComposer: () => null }));

import { ActivityPageClient } from "../app/app/activity/page-client";
import { WarRoomLive } from "../app/app/activity/war-room-live";
import { WarRoomAuthNotice } from "../app/app/activity/auth-notice";
import { DataStatePanel } from "../components/ui-bits/data-state-panel";

type Element = ReactElement<Record<string, unknown>>;
function renderPhase() {
  hooks.cursor = 0;
  const page = ActivityPageClient();
  const live = page.props.children as ReactElement;
  return (live.type as () => Element)();
}
function flushEffects() {
  for (const { index, run, deps } of hooks.effects.splice(0)) {
    (hooks.slots[index] as { cleanup?: () => void } | undefined)?.cleanup?.();
    hooks.slots[index] = { deps, cleanup: run() };
  }
}
function render() { const tree = renderPhase(); flushEffects(); return tree; }
function unmount() {
  for (const slot of hooks.slots) (slot as { cleanup?: () => void } | undefined)?.cleanup?.();
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function snapshot(workspaceId = "workspace-a", projectId = "project-a"): RedactedWarRoomSnapshot {
  return {
    workspaceId, projectId, generatedAt: "2026-10-12T12:00:00.000Z", latestSequence: 1,
    events: [], liveItems: [], executionLogs: [],
    window: { liveWindowMinutes: 60, staleAfterMinutes: 15, maxEvents: 250 }, truncated: false
  };
}
function payload(value = snapshot(), actorId = "actor-a") {
  return { snapshot: value, actorId, ownedSeatId: null };
}
let requests: Array<ReturnType<typeof deferred<Response>> & { url: string; signal: AbortSignal }>;
let skeletonType: Element["type"];
beforeEach(() => {
  hooks.cursor = 0; hooks.slots = []; hooks.effects = [];
  scope.workspaceId = "workspace-a"; scope.projectId = "project-a";
  requests = [];
  vi.stubGlobal("fetch", vi.fn((url: string, options: RequestInit) => {
    if (!url.startsWith("/api/war-room/snapshot?")) throw new Error("Unexpected fixture URL");
    const request = { ...deferred<Response>(), url, signal: options.signal as AbortSignal };
    requests.push(request);
    return request.promise;
  }));
  skeletonType = render().type;
});
afterEach(() => { unmount(); vi.unstubAllGlobals(); });
async function settle() { for (let turn = 0; turn < 12; turn++) await Promise.resolve(); }
async function respond(index: number, body = payload()) {
  requests[index]!.resolve(Response.json(body)); await settle();
}
async function delayedBody(index: number) {
  const body = deferred<ReturnType<typeof payload>>();
  const json = vi.fn(() => body.promise);
  requests[index]!.resolve({ ok: true, status: 200, json } as unknown as Response);
  await settle();
  expect(json).toHaveBeenCalledOnce();
  return body;
}
function expectLive(value = snapshot(), actorId = "actor-a") {
  const tree = render();
  expect(tree.type).toBe(WarRoomLive);
  expect(tree.props).toMatchObject({ initialSnapshot: value, projectId: value.projectId, actorId });
}

describe("Activity live snapshot ownership", () => {
  it.each(["workspace", "project", "workspace-wide"])("hides a completed snapshot on the first %s change render", async (selection) => {
    await respond(0); expectLive();
    if (selection === "workspace") scope.workspaceId = "workspace-b";
    else scope.projectId = selection === "workspace-wide" ? null : "project-b";
    expect(renderPhase().type).toBe(skeletonType);
    flushEffects();
    expect(requests[0]!.signal.aborted).toBe(true);
    expect(render().type).toBe(skeletonType);
    const current = snapshot(scope.workspaceId, scope.projectId ?? "default-project");
    await respond(1, payload(current, "actor-b")); expectLive(current, "actor-b");
    const query = new URL(requests[1]!.url, "https://fixture.invalid").searchParams;
    expect(query.get("workspaceId")).toBe(scope.workspaceId);
    expect(query.get("projectId")).toBe(scope.projectId);
  });

  it.each([401, 403, 500])("does not relabel an old %i error as the new scope's error", async (status) => {
    requests[0]!.resolve(Response.json({ error: "Old scope failed" }, { status })); await settle();
    expect(render().type).toBe(status === 500 ? DataStatePanel : WarRoomAuthNotice);
    scope.projectId = "project-b";
    expect(renderPhase().type).toBe(skeletonType); flushEffects();
    await respond(1, payload(snapshot("workspace-a", "project-b"), "actor-b"));
    expectLive(snapshot("workspace-a", "project-b"), "actor-b");
  });

  it("keeps the current snapshot and actor when a superseded body finishes parsing", async () => {
    const oldBody = await delayedBody(0);
    scope.projectId = "project-b"; render();
    const current = snapshot("workspace-a", "project-b");
    await respond(1, payload(current, "actor-b")); expectLive(current, "actor-b");
    oldBody.resolve(payload()); await settle();
    expectLive(current, "actor-b");
  });

  it("ignores a superseded fetch success even if the transport ignores AbortSignal", async () => {
    scope.projectId = "project-b"; render();
    const current = snapshot("workspace-a", "project-b");
    await respond(1, payload(current, "actor-b"));
    await respond(0); expectLive(current, "actor-b");
  });

  it("ignores an old parsed body after an A-B-A scope transition", async () => {
    const oldBody = await delayedBody(0);
    scope.projectId = "project-b"; render();
    scope.projectId = "project-a"; render();
    await respond(2, payload(snapshot(), "actor-current"));
    oldBody.resolve(payload()); await settle();
    expectLive(snapshot(), "actor-current");
  });

  it("keeps an old response hidden between a scope render and passive effect cleanup", async () => {
    scope.projectId = "project-b";
    expect(renderPhase().type).toBe(skeletonType);
    await respond(0);
    flushEffects();
    expect(render().type).toBe(skeletonType);
    const current = snapshot("workspace-a", "project-b");
    await respond(1, payload(current, "actor-b")); expectLive(current, "actor-b");
  });

  it("keeps the current snapshot after a superseded failure", async () => {
    scope.projectId = "project-b"; render();
    const current = snapshot("workspace-a", "project-b");
    await respond(1, payload(current, "actor-b"));
    requests[0]!.reject(new Error("Old request failed")); await settle();
    expectLive(current, "actor-b");
  });

  it("shows a current network failure instead of leaving the loading state", async () => {
    requests[0]!.reject(new Error("Current request failed")); await settle();
    const tree = render();
    expect(tree.type).toBe(DataStatePanel);
    expect(tree.props.state).toMatchObject({ kind: "error", message: "Live data unavailable." });
  });

  it("never shows the old snapshot when workspace scope is removed", async () => {
    await respond(0); expectLive();
    scope.workspaceId = "";
    expect(renderPhase().type).toBe(DataStatePanel); flushEffects();
    expect(requests).toHaveLength(1);
    expect(requests[0]!.signal.aborted).toBe(true);
  });

  it("keeps a completed snapshot on an ordinary same-scope render without refetching", async () => {
    await respond(0); expectLive(); expectLive();
    expect(requests).toHaveLength(1);
    expect(requests[0]!.signal.aborted).toBe(false);
  });

  it("starts a fresh read when a removed workspace scope is restored", async () => {
    await respond(0); expectLive();
    scope.workspaceId = ""; render();
    scope.workspaceId = "workspace-a";
    expect(renderPhase().type).toBe(skeletonType); flushEffects();
    expect(requests).toHaveLength(2);
    await respond(1, payload(snapshot(), "actor-current"));
    expectLive(snapshot(), "actor-current");
  });

  it("does not update snapshot state after unmount during body parsing", async () => {
    const oldBody = await delayedBody(0);
    unmount();
    const stateBefore = hooks.slots.slice();
    oldBody.resolve(payload()); await settle();
    expect(hooks.slots).toEqual(stateBefore);
    expect(requests[0]!.signal.aborted).toBe(true);
  });
});
