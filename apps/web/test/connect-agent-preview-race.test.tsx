import type { ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Component/effect lifecycle harness, not mounted-browser coverage. Run the actual
// panel effects and input callback with controllable timers and network responses.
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

import { PanelConnectAgent } from "../components/panels/panel-connect-agent";

type Element = ReactElement<Record<string, unknown>>;
function descendants(value: unknown): Element[] {
  if (Array.isArray(value)) return value.flatMap(descendants);
  if (!value || typeof value !== "object" || !("props" in value)) return [];
  const element = value as Element;
  return [element, ...descendants(element.props.children)];
}
function render() {
  hooks.cursor = 0;
  const tree = PanelConnectAgent();
  for (const { index, run, deps } of hooks.effects.splice(0)) {
    (hooks.slots[index] as { cleanup?: () => void } | undefined)?.cleanup?.();
    hooks.slots[index] = { deps, cleanup: run() };
  }
  return descendants(tree);
}
function changeCode(code: string) {
  const input = render().find((element) => element.props.placeholder === "SERAI-AB23-CD45-EF67")!;
  (input.props.onChange as (event: { target: { value: string } }) => void)({ target: { value: code } });
  render();
}
function previewState() {
  return render().find((element) => "preview" in element.props && "code" in element.props)!.props;
}
function unmount() {
  for (const slot of hooks.slots) (slot as { cleanup?: () => void } | undefined)?.cleanup?.();
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const CODE_A = "SERAI-AB23-CD45-EF67";
const CODE_B = "SERAI-BC34-DE56-FG78";
const preview = { enrollmentId: "fixture-enrollment", agentDisplayName: "Fixture agent" };
let requests: ReturnType<typeof deferred<Response>>[];
beforeEach(() => {
  hooks.cursor = 0;
  hooks.slots = [];
  hooks.effects = [];
  requests = [];
  vi.useFakeTimers();
  vi.stubGlobal("fetch", vi.fn((url: string) => {
    if (url === "/api/agents/preview") {
      const request = deferred<Response>();
      requests.push(request);
      return request.promise;
    }
    return Promise.resolve(Response.json({ rows: [], data: { agents: [{ enrollmentId: "fixture", agentId: "fixture", displayName: "Fixture", surface: "codex" }] } }));
  }));
  render();
});
afterEach(() => {
  unmount();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
async function settle() { await vi.advanceTimersByTimeAsync(0); }

describe("connect-agent preview request ownership", () => {
  it.each(["", "SERAI-AB23"])("ignores an in-flight success after code changes to %j", async (code) => {
    changeCode(CODE_A);
    await vi.advanceTimersByTimeAsync(600);
    expect(requests).toHaveLength(1);
    changeCode(code);
    requests[0]!.resolve(Response.json({ data: { preview } }));
    await settle();
    expect(previewState()).toMatchObject({ preview: null, error: null, loading: false, code });
  });

  it("ignores an in-flight server error after the code is cleared", async () => {
    changeCode(CODE_A);
    await vi.advanceTimersByTimeAsync(600);
    changeCode("");
    requests[0]!.resolve(Response.json({ error: "Expired fixture code" }, { status: 400 }));
    await settle();
    expect(previewState()).toMatchObject({ preview: null, error: null, loading: false });
  });

  it("keeps the newer request loading when the older request settles", async () => {
    changeCode(CODE_A);
    await vi.advanceTimersByTimeAsync(600);
    changeCode(CODE_B);
    await vi.advanceTimersByTimeAsync(600);
    requests[0]!.resolve(Response.json({ data: { preview } }));
    await settle();
    expect(previewState()).toMatchObject({ preview: null, error: null, loading: true });
    const newer = { ...preview, enrollmentId: "newer-enrollment" };
    requests[1]!.resolve(Response.json({ data: { preview: newer } }));
    await settle();
    expect(previewState()).toMatchObject({ preview: newer, error: null, loading: false });
  });

  it("ignores an old rejection after a newer preview succeeds", async () => {
    changeCode(CODE_A);
    await vi.advanceTimersByTimeAsync(600);
    changeCode(CODE_B);
    await vi.advanceTimersByTimeAsync(600);
    requests[1]!.resolve(Response.json({ data: { preview } }));
    await settle();
    requests[0]!.reject(new Error("Fixture network interruption"));
    await settle();
    expect(previewState()).toMatchObject({ preview, error: null, loading: false, code: CODE_B });
  });

  it("releases loading on a current network failure and accepts a corrected code", async () => {
    changeCode(CODE_A);
    await vi.advanceTimersByTimeAsync(600);
    requests[0]!.reject(new Error("Fixture network interruption"));
    await settle();
    expect(previewState()).toMatchObject({ preview: null, error: null, loading: false });
    changeCode(CODE_B);
    await vi.advanceTimersByTimeAsync(600);
    requests[1]!.resolve(Response.json({ data: { preview } }));
    await settle();
    expect(previewState()).toMatchObject({ preview, error: null, loading: false });
  });

  it("does not update preview state after unmount", async () => {
    changeCode(CODE_A);
    await vi.advanceTimersByTimeAsync(600);
    unmount();
    const states = [...hooks.slots];
    requests[0]!.resolve(Response.json({ data: { preview } }));
    await settle();
    expect(hooks.slots).toEqual(states);
  });

  it("cancels the debounce before a request starts and permits a corrected code", async () => {
    changeCode(CODE_A);
    await vi.advanceTimersByTimeAsync(599);
    changeCode("");
    await vi.advanceTimersByTimeAsync(600);
    expect(requests).toHaveLength(0);
    changeCode(CODE_B);
    await vi.advanceTimersByTimeAsync(600);
    requests[0]!.resolve(Response.json({ data: { preview } }));
    await settle();
    expect(previewState()).toMatchObject({ preview, error: null, loading: false });
  });
});
