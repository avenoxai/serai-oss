import type { ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Component/effect lifecycle harness, not mounted-browser coverage. Run the actual
// panel effects and callbacks with controllable timers and network responses.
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

import { ApiKeysPanel } from "../app/app/settings/api-keys-panel";

type Element = ReactElement<Record<string, unknown>>;
function descendants(value: unknown): Element[] {
  if (Array.isArray(value)) return value.flatMap(descendants);
  if (!value || typeof value !== "object" || !("props" in value)) return [];
  const element = value as Element;
  return [element, ...descendants(element.props.children)];
}
function text(value: unknown): string {
  if (Array.isArray(value)) return value.map(text).join("");
  if (value && typeof value === "object" && "props" in value) return text((value as Element).props.children);
  return typeof value === "string" || typeof value === "number" ? String(value) : "";
}
function render() {
  hooks.cursor = 0;
  const tree = ApiKeysPanel();
  for (const { index, run, deps } of hooks.effects.splice(0)) {
    (hooks.slots[index] as { cleanup?: () => void } | undefined)?.cleanup?.();
    hooks.slots[index] = { deps, cleanup: run(), run };
  }
  return descendants(tree);
}
function setLabel(label = "Fixture new key") {
  const input = render().find((element) => element.props["aria-label"] === "API key label")!;
  (input.props.onChange as (event: { target: { value: string } }) => void)({ target: { value: label } });
}
function createButton() { return render().find((element) => element.props.type === "submit")!; }
function submit() {
  const form = render().find((element) => element.type === "form")!;
  return (form.props.onSubmit as (event: { preventDefault: () => void }) => Promise<void>)({ preventDefault() {} });
}
function unmount() {
  for (const slot of hooks.slots) (slot as { cleanup?: () => void } | undefined)?.cleanup?.();
}
function replayEffects() {
  for (const slot of hooks.slots) {
    const effect = slot as { cleanup?: () => void; run?: () => void | (() => void) } | undefined;
    if (effect?.run) { effect.cleanup?.(); effect.cleanup = effect.run() || undefined; }
  }
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const oldKey = { id: "old-key", label: "Existing fixture", keyPreview: "fixture-preview", createdAt: "2026-10-01T00:00:00Z" };
const newKey = { ...oldKey, id: "new-key", label: "Fixture new key" };
const rawKey = ["sk", "FAKE_TEST_TOKEN_xxxx"].join("-");
let requests: Array<ReturnType<typeof deferred<Response>> & { method: string }>;
beforeEach(() => {
  hooks.cursor = 0;
  hooks.slots = [];
  hooks.effects = [];
  requests = [];
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-10-09T12:00:00Z"));
  vi.stubGlobal("fetch", vi.fn((url: string, options?: RequestInit) => {
    if (!url.startsWith("/api/profile/api-keys")) throw new Error("Unexpected fixture URL");
    const request = { ...deferred<Response>(), method: options?.method ?? "GET" };
    requests.push(request);
    return request.promise;
  }));
  render();
});
afterEach(() => { unmount(); vi.useRealTimers(); vi.unstubAllGlobals(); });
async function settle() { await vi.advanceTimersByTimeAsync(0); }
async function resolveLoad(index = 0) {
  requests[index]!.resolve(Response.json({ data: { keys: [oldKey] } }));
  await settle();
}
async function createFixture() {
  setLabel();
  const pending = submit();
  expect(requests.at(-1)!.method).toBe("POST");
  requests.at(-1)!.resolve(Response.json({ data: { key: newKey, rawKey } }));
  await pending;
}

describe("API-key panel initial-load ownership", () => {
  it("blocks button and form submission until the initial list settles", async () => {
    setLabel();
    expect(createButton().props.disabled).toBe(true);
    await submit();
    expect(requests.map((request) => request.method)).toEqual(["GET"]);
    await resolveLoad();
    expect(createButton().props.disabled).toBe(false);
    await createFixture();
    expect(text(render()[0])).toContain(oldKey.label);
    expect(text(render()[0])).toContain(newKey.label);
  });

  it.each(["success", "error"])("ignores a superseded load %s after creation", async (outcome) => {
    replayEffects();
    expect(requests).toHaveLength(2);
    await resolveLoad(1);
    await createFixture();
    if (outcome === "success") requests[0]!.resolve(Response.json({ data: { keys: [] } }));
    else requests[0]!.reject(new Error("Stale fixture error"));
    await settle();
    const tree = render();
    expect(text(tree[0])).toContain(newKey.label);
    expect(text(tree[0])).toContain(oldKey.label);
    expect(text(tree[0])).not.toContain("Stale fixture error");
    expect(text(tree[0])).toContain(rawKey);
    const dismiss = tree.find((element) => element.props.type === "button" && text(element) === "Dismiss")!;
    (dismiss.props.onClick as () => void)();
    expect(text(render()[0])).not.toContain(rawKey);
  });

  it("does not unlock creation when a superseded load finishes first", async () => {
    replayEffects();
    await resolveLoad(0);
    setLabel();
    expect(createButton().props.disabled).toBe(true);
    await submit();
    expect(requests).toHaveLength(2);
    await resolveLoad(1);
    expect(createButton().props.disabled).toBe(false);
  });

  it("shows the current load failure and allows creation afterward", async () => {
    requests[0]!.reject(new Error("Fixture load failed"));
    await settle();
    expect(text(render()[0])).toContain("Fixture load failed");
    setLabel();
    expect(createButton().props.disabled).toBe(false);
    await createFixture();
    expect(text(render()[0])).toContain(newKey.label);
    expect(text(render()[0])).not.toContain("Fixture load failed");
  });

  it("does not update state when the load resolves after unmount", async () => {
    unmount();
    const slots = [...hooks.slots];
    await resolveLoad();
    expect(hooks.slots).toEqual(slots);
  });
});

describe("API-key panel expiration status", () => {
  async function load(keys: Array<typeof oldKey & { expiresAt?: string; revokedAt?: string }>) {
    requests[0]!.resolve(Response.json({ data: { keys } }));
    await settle();
    return render();
  }
  function row(label: string) {
    return render().find((element) => element.props.children instanceof Array && element.props.children.some((child: unknown) => text(child) === label))!;
  }
  it.each([
    ["past", "2026-10-09T11:59:59Z", undefined, "expired", false],
    ["boundary", "2026-10-09T12:00:00Z", undefined, "expired", false],
    ["future", "2026-10-09T12:00:01Z", undefined, "active", false],
    ["no expiry", undefined, undefined, "active", false],
    ["invalid expiry", "invalid-fixture-date", undefined, "expired", false],
    ["revoked", "2026-10-09T11:59:59Z", "2026-10-08T12:00:00Z", "revoked", true]
  ] as const)("classifies %s and preserves revoke availability", async (label, expiresAt, revokedAt, status, disabled) => {
    const tree = await load([{ ...oldKey, label, expiresAt, revokedAt }]);
    expect(text(tree[0])).toContain(status === "active" ? "1 active" : "0 active");
    const keyRow = row(label);
    expect(descendants(keyRow).some((element) => text(element) === status)).toBe(true);
    expect(descendants(keyRow).find((element) => element.props.title === "Revoke key")!.props.disabled).toBe(disabled);
  });

  it("updates a mounted panel at expiry without a new request", async () => {
    await load([{ ...oldKey, expiresAt: "2026-10-09T12:00:01Z" }]);
    expect(text(render()[0])).toContain("1 active");
    await vi.advanceTimersByTimeAsync(999);
    expect(text(render()[0])).toContain("1 active");
    await vi.advanceTimersByTimeAsync(1);
    expect(text(render()[0])).toContain("0 active");
    expect(text(row(oldKey.label))).toContain("expired");
    expect(requests).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("bounds distant expiry timers and cancels them on unmount", async () => {
    await load([{ ...oldKey, expiresAt: "2027-01-01T12:00:00Z" }]);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(2_147_483_647);
    expect(text(render()[0])).toContain("1 active");
    expect(vi.getTimerCount()).toBe(1);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps expired keys revocable through the existing mocked request", async () => {
    await load([{ ...oldKey, expiresAt: "2026-10-09T11:00:00Z" }]);
    const button = descendants(row(oldKey.label)).find((element) => element.props.title === "Revoke key")!;
    expect(button.props.disabled).toBe(false);
    (button.props.onClick as () => void)();
    expect(requests.at(-1)!.method).toBe("DELETE");
    requests.at(-1)!.resolve(Response.json({ data: { key: { ...oldKey, revokedAt: "2026-10-09T12:00:00Z" } } }));
    await settle();
    expect(text(row(oldKey.label))).toContain("revoked");
    expect(descendants(row(oldKey.label)).find((element) => element.props.title === "Revoke key")!.props.disabled).toBe(true);
  });
});
