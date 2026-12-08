import type { ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TemplateCard } from "../lib/dao/templates";

// Executes the real component callbacks with deferred fetches and a hook lifecycle
// harness. This is not mounted React, Radix dismissal, or browser coverage.
const hooks = vi.hoisted(() => ({
  cursor: 0,
  slots: [] as unknown[],
  effects: [] as Array<{ index: number; run: () => void | (() => void); deps: unknown[] }>,
  writes: 0,
  refresh: vi.fn()
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: hooks.refresh }) }));
vi.mock("react", async (importOriginal) => ({
  ...await importOriginal<typeof import("react")>(),
  useId: () => "fixture-sheet",
  useState(initial: unknown) {
    const index = hooks.cursor++;
    if (!(index in hooks.slots)) hooks.slots[index] = initial;
    return [hooks.slots[index], (next: unknown) => {
      hooks.writes++;
      hooks.slots[index] = typeof next === "function" ? (next as (previous: unknown) => unknown)(hooks.slots[index]) : next;
    }];
  },
  useRef(initial: unknown) {
    const index = hooks.cursor++;
    return hooks.slots[index] ??= { current: initial };
  },
  useEffect(run: () => void | (() => void), deps: unknown[]) {
    const index = hooks.cursor++;
    const previous = hooks.slots[index] as { deps: unknown[] } | undefined;
    if (!previous || deps.some((value, i) => !Object.is(value, previous.deps[i]))) hooks.effects.push({ index, run, deps });
  }
}));

import { TemplateInstallSheet } from "../app/app/templates/template-install-sheet";

type Element = ReactElement<Record<string, unknown>>;
function descendants(value: unknown): Element[] {
  if (Array.isArray(value)) return value.flatMap(descendants);
  if (!value || typeof value !== "object" || !("props" in value)) return [];
  const element = value as Element;
  return [element, ...descendants(element.props.children)];
}
const template: TemplateCard = {
  slug: "fixture", displayName: "Fixture", description: "Fixture template", scope: "global", status: "published",
  templateVersion: "1", versionNumber: 1, targetSurfaces: [], installStatus: "not_installed",
  pieces: { connections: 1, recipes: 0, datasets: 0, documents: 0, operations: 0, schedules: 0 }
};
function detail(version: string) {
  return {
    template: { ...template, templateVersion: version }, canInstall: true,
    plan: { status: "ready", steps: [], blockedRefs: [] },
    credentialPrompts: [{ slot: "fixture", label: "Fixture credential", connectionSlug: "fixture", key: "token" }]
  };
}
function render() {
  hooks.cursor = 0;
  const tree = TemplateInstallSheet({ template, workspaceId: "fixture-workspace" });
  for (const { index, run, deps } of hooks.effects.splice(0)) {
    (hooks.slots[index] as { cleanup?: () => void } | undefined)?.cleanup?.();
    hooks.slots[index] = { deps, cleanup: run() };
  }
  return descendants(tree);
}
function open(next: boolean) {
  (render()[0]!.props.onOpenChange as (next: boolean) => void)(next);
  render();
}
function input() { return render().find((element) => element.type === "input"); }
function busy() { return render().find((element) => "aria-busy" in element.props)!.props["aria-busy"]; }
function alert() { return render().find((element) => element.props.role === "alert")?.props.children; }
function unmount() {
  for (const slot of hooks.slots) (slot as { cleanup?: () => void } | undefined)?.cleanup?.();
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
let requests: ReturnType<typeof deferred<Response>>[];
const settle = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
beforeEach(() => {
  hooks.slots = []; hooks.effects = []; hooks.writes = 0; hooks.refresh.mockReset(); requests = [];
  vi.stubGlobal("fetch", vi.fn(() => {
    const request = deferred<Response>(); requests.push(request); return request.promise;
  }));
  render();
});
afterEach(() => { unmount(); vi.unstubAllGlobals(); });

describe("template sheet request lifecycle", () => {
  it("keeps the reopened plan and typed credential when the old request resolves last", async () => {
    open(true); open(false); open(true);
    expect(requests).toHaveLength(2);
    requests[1]!.resolve(Response.json({ data: detail("new") })); await settle();
    const fakeCredential = ["sk", "FAKE_TEST_TOKEN_reopened"].join("-");
    (input()!.props.onChange as (event: { target: { value: string } }) => void)({ target: { value: fakeCredential } });
    requests[0]!.resolve(Response.json({ data: detail("old") })); await settle();
    expect(input()!.props.value).toBe(fakeCredential);
    expect(render().some((element) => JSON.stringify(element.props.children) === '["v","new"]')).toBe(true);
    expect(busy()).toBe(false);
  });

  it.each(["resolve", "reject"] as const)("does not clear the new loading state when the old request %ss first", async (outcome) => {
    open(true); open(false); open(true);
    if (outcome === "resolve") requests[0]!.resolve(Response.json({ data: detail("old") }));
    else requests[0]!.reject(new Error("Old request failed"));
    await settle();
    expect(busy()).toBe(true); expect(input()).toBeUndefined(); expect(alert()).toBeUndefined();
    requests[1]!.resolve(Response.json({ data: detail("new") })); await settle();
    expect(busy()).toBe(false); expect(input()).toBeDefined();
  });

  it("ignores a stale rejection after the current request succeeds", async () => {
    open(true); open(false); open(true);
    requests[1]!.resolve(Response.json({ data: detail("new") })); await settle();
    requests[0]!.reject(new Error("Stale failure")); await settle();
    expect(alert()).toBeUndefined(); expect(input()).toBeDefined(); expect(busy()).toBe(false);
  });

  it("discards a response that finishes while closed and fetches again on reopen", async () => {
    open(true); open(false);
    requests[0]!.resolve(Response.json({ data: detail("old") })); await settle();
    expect(input()).toBeUndefined();
    open(true); expect(requests).toHaveLength(2); expect(busy()).toBe(true);
  });

  it.each(["resolve", "reject"] as const)("does not write state when a request %ss after unmount", async (outcome) => {
    open(true); unmount(); const writes = hooks.writes;
    if (outcome === "resolve") requests[0]!.resolve(Response.json({ data: detail("old") }));
    else requests[0]!.reject(new Error("Unmounted failure"));
    await settle(); expect(hooks.writes).toBe(writes);
  });

  it("fences a response whose JSON body finishes after close and reopen", async () => {
    const body = deferred<unknown>();
    open(true);
    requests[0]!.resolve({ ok: true, json: () => body.promise } as Response);
    await settle(); open(false); open(true);
    body.resolve({ data: detail("old") }); await settle();
    expect(busy()).toBe(true); expect(input()).toBeUndefined();
    requests[1]!.resolve(Response.json({ data: detail("new") })); await settle();
    expect(busy()).toBe(false); expect(input()).toBeDefined();
  });

  it("preserves current server error reporting", async () => {
    open(true);
    requests[0]!.resolve(Response.json({ error: "Fixture permission denied" }, { status: 403 }));
    await settle();
    expect(alert()).toBe("Fixture permission denied"); expect(busy()).toBe(false);
  });

  it("shows a current failure, releases loading, and retries after reopening", async () => {
    open(true); requests[0]!.reject(new Error("Current failure")); await settle();
    expect(alert()).toBe("Current failure"); expect(busy()).toBe(false);
    open(false); open(true); expect(alert()).toBeUndefined();
    requests[1]!.resolve(Response.json({ data: detail("new") })); await settle();
    expect(input()).toBeDefined(); expect(busy()).toBe(false);
  });
});
