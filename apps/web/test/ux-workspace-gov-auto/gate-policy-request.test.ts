import type { ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GateEditor, requestGatePolicyValidation } from "../../app/app/graph/gate-editor.js";

// Stateful hook/effect seam for the real component and its rendered handlers.
// React is not mounted; transport and response-body settlement are deferred explicitly.
type Effect = { index: number; run: () => void | (() => void); deps: unknown[] };
const hooks = vi.hoisted(() => ({ cursor: 0, dirty: false, slots: [] as unknown[], setters: [] as Array<(next: unknown) => void>, layouts: [] as Effect[], effects: [] as Effect[] }));
vi.mock("react", async (importOriginal) => {
  const effect = (queue: Effect[], run: Effect["run"], deps: unknown[]) => {
    const index = hooks.cursor++;
    const previous = hooks.slots[index] as { deps: unknown[] } | undefined;
    if (!previous || deps.some((value, i) => !Object.is(value, previous.deps[i]))) queue.push({ index, run, deps });
  };
  return {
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
    useRef(initial: unknown) { const index = hooks.cursor++; return hooks.slots[index] ??= { current: initial }; },
    useMemo(compute: () => unknown, deps: unknown[]) {
      const index = hooks.cursor++;
      const previous = hooks.slots[index] as { deps: unknown[]; value: unknown } | undefined;
      if (!previous || deps.some((value, i) => !Object.is(value, previous.deps[i]))) hooks.slots[index] = { deps, value: compute() };
      return (hooks.slots[index] as { value: unknown }).value;
    },
    useLayoutEffect: (run: Effect["run"], deps: unknown[]) => effect(hooks.layouts, run, deps),
    useEffect: (run: Effect["run"], deps: unknown[]) => effect(hooks.effects, run, deps)
  };
});

describe("graph gate validation requests", () => {
  it("returns a complete Cedar validation response", async () => {
    const fetchImpl = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) =>
      new Response(JSON.stringify({ validation: { valid: true, errors: [], warnings: ["review scope"] } }), {
        status: 200,
        headers: { "content-type": "application/json" }
      })
    );

    await expect(
      requestGatePolicyValidation("permit(principal, action, resource);", fetchImpl as typeof fetch)
    ).resolves.toEqual({
      ok: true,
      validation: { valid: true, errors: [], warnings: ["review scope"] }
    });
  });

  it("rejects malformed successful responses rather than treating them as valid", async () => {
    const fetchImpl = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) =>
      new Response(JSON.stringify({ validation: { valid: true } }), {
        status: 200,
        headers: { "content-type": "application/json" }
      })
    );

    await expect(requestGatePolicyValidation("permit();", fetchImpl as typeof fetch)).resolves.toEqual({
      ok: false,
      error: "Validation response was incomplete."
    });
  });

  it("turns rejected fetches into visible retry feedback", async () => {
    const fetchImpl = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) => {
      throw new Error("offline");
    });

    await expect(requestGatePolicyValidation("permit();", fetchImpl as typeof fetch)).resolves.toEqual({
      ok: false,
      error: "Validation request failed. Check the connection and retry."
    });
  });
});

type Element = ReactElement<Record<string, unknown>>;
function elements(value: unknown): Element[] {
  if (Array.isArray(value)) return value.flatMap(elements);
  if (!value || typeof value !== "object" || !("props" in value)) return [];
  const element = value as Element;
  return [element, ...elements(element.props.children)];
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
type Request = ReturnType<typeof deferred<Response>> & { url: string; init?: RequestInit };
type Failure = "transport" | "http-body" | "body-rejection";
let requests: Request[];
let props: Parameters<typeof GateEditor>[0];
let parentError: string | null;
const onError = vi.fn((message: string | null) => { parentError = message; });
const onSaved = vi.fn();
function renderPhase() { hooks.cursor = 0; hooks.dirty = false; return GateEditor(props); }
function flush(queue: Effect[]) {
  for (const { index, run, deps } of queue.splice(0)) {
    (hooks.slots[index] as { cleanup?: () => void } | undefined)?.cleanup?.();
    hooks.slots[index] = { deps, cleanup: run() };
  }
}
function render() {
  for (let pass = 0; pass < 10; pass += 1) {
    const tree = renderPhase();
    flush(hooks.layouts); flush(hooks.effects);
    if (!hooks.dirty) return tree;
  }
  throw new Error("GateEditor fixture did not settle.");
}
function unmount() { for (const slot of hooks.slots) (slot as { cleanup?: () => void } | undefined)?.cleanup?.(); }
function button(label = "Save gate") { return elements(render()).find((element) => element.type === "button" && element.props.children === label)!; }
function click(label = "Save gate") { (button(label).props.onClick as () => void)(); }
function text(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(text).join("");
  return value && typeof value === "object" && "props" in value ? text((value as Element).props.children) : "";
}
async function tick() { for (let i = 0; i < 16; i += 1) await Promise.resolve(); }
const valid = () => Response.json({ validation: { valid: true, errors: [], warnings: [] } });
async function startSave() {
  const index = requests.length;
  expect(button().props.disabled).toBe(false);
  click();
  expect(requests[index]!.url).toBe("/api/graph/policy/validate");
  requests[index]!.resolve(valid());
  await tick();
  expect(requests).toHaveLength(index + 2);
  expect(requests[index + 1]!.url).toBe("/api/graph/mutations");
  expect(JSON.parse(requests[index + 1]!.init!.body as string)).toMatchObject({ projectId: props.projectId, actorId: props.actorId, mutationType: "upsert_policy_rule" });
  return index + 1;
}
async function failureBody(index: number, phase: Failure) {
  if (phase === "transport") return undefined;
  const body = deferred<{ error: string }>();
  requests[index]!.resolve({ ok: false, status: 403, json: () => body.promise } as Response);
  await tick();
  return body;
}
function fail(index: number, phase: Failure, body: Awaited<ReturnType<typeof failureBody>>, message: string) {
  if (phase === "transport") requests[index]!.reject(new Error(message));
  else if (phase === "body-rejection") body!.reject(new Error(message));
  else body!.resolve({ error: message });
}
function changeScope(target: "project" | "actor", value = "b") {
  props = { ...props, projectId: target === "project" ? `project-${value}` : props.projectId, actorId: target === "actor" ? `actor-${value}` : props.actorId };
  render();
  // GraphClient retains this setter across a cached-scope transition and clears its error.
  onError(null);
}

describe("GateEditor committed save target", () => {
  beforeEach(() => {
    hooks.cursor = 0; hooks.dirty = false; hooks.slots = []; hooks.setters = []; hooks.layouts = []; hooks.effects = [];
    requests = []; parentError = null; onError.mockClear(); onSaved.mockReset();
    props = { projectId: "project-a", actorId: "actor-a", busy: false, onSaved, onError };
    vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
      const request = { ...deferred<Response>(), url, init };
      requests.push(request);
      return request.promise;
    }));
    render();
  });
  afterEach(() => { unmount(); vi.unstubAllGlobals(); });

  for (const target of ["project", "actor"] as const) {
    it.each<Failure>(["transport", "http-body", "body-rejection"])(`suppresses an obsolete %s error after the ${target} changes`, async (phase) => {
      const index = await startSave();
      const body = await failureBody(index, phase);
      changeScope(target);
      fail(index, phase, body, "Obsolete gate failure");
      await tick();
      expect(parentError).toBeNull();
      expect(onSaved).not.toHaveBeenCalled();
      expect(button().props.disabled).toBe(false);
    });

    it(`does not revive a pending failure after the ${target} changes A to B to A`, async () => {
      const index = await startSave();
      const body = await failureBody(index, "http-body");
      changeScope(target); changeScope(target, "a");
      body!.resolve({ error: "Previous A incarnation" });
      await tick();
      expect(parentError).toBeNull();
      expect(button().props.disabled).toBe(false);
    });
  }

  it.each<Failure>(["transport", "http-body", "body-rejection"])("ignores an obsolete %s completion after unmount", async (phase) => {
    const index = await startSave();
    const body = await failureBody(index, phase);
    unmount();
    const committedSlots = [...hooks.slots];
    onError.mockClear();
    fail(index, phase, body, "Unmounted gate failure");
    await tick();
    expect(onError).not.toHaveBeenCalled();
    expect(hooks.slots).toEqual(committedSlots);
  });

  it.each<Failure>(["transport", "http-body", "body-rejection"])("keeps a useful current %s failure after a same-scope rerender", async (phase) => {
    const index = await startSave();
    const body = await failureBody(index, phase);
    props = { ...props }; render();
    fail(index, phase, body, "Current gate failure");
    await tick();
    expect(parentError).toBe("Current gate failure");
    expect(button().props.disabled).toBe(false);
    expect(onSaved).not.toHaveBeenCalled();
  });

  it.each(["failure", "success"])("keeps B's save working when A's %s finishes", async (outcome) => {
    const first = await startSave();
    changeScope("project");
    const second = await startSave();
    requests[first]!.resolve(outcome === "success" ? Response.json({}) : Response.json({ error: "Old A failure" }, { status: 403 }));
    await tick();
    expect(button().props.disabled).toBe(true);
    expect(parentError).toBeNull();
    expect(onSaved).not.toHaveBeenCalled();
    requests[second]!.resolve(Response.json({}));
    await tick();
    expect(button().props.disabled).toBe(false);
    expect(onSaved).toHaveBeenCalledTimes(1);
  });

  it.each(["valid", "invalid", "http"])("does not continue obsolete %s validation into a save or error", async (outcome) => {
    click();
    changeScope("project");
    requests[0]!.resolve(outcome === "http" ? Response.json({ error: "Unavailable" }, { status: 500 }) : Response.json({ validation: { valid: outcome === "valid", errors: outcome === "invalid" ? ["Old draft invalid"] : [], warnings: [] } }));
    await tick();
    const requestCount = requests.length;
    for (const request of requests.slice(1)) request.resolve(Response.json({}));
    await tick();
    expect(requestCount).toBe(1);
    expect(parentError).toBeNull();
    expect(text(render())).not.toContain("Valid Cedar");
    expect(text(render())).not.toContain("Old draft invalid");
    expect(onSaved).not.toHaveBeenCalled();
  });

  it("still displays current invalid Cedar feedback without submitting a mutation", async () => {
    click();
    requests[0]!.resolve(Response.json({ validation: { valid: false, errors: ["Current draft invalid"], warnings: [] } }));
    await tick();
    expect(requests).toHaveLength(1);
    expect(parentError).toBe("Fix the Cedar errors before saving the gate.");
    expect(text(render())).toContain("Current draft invalid");
    expect(button().props.disabled).toBe(false);
  });

  it("rejects retained save and validate callbacks after a committed target change", async () => {
    const save = button().props.onClick as () => void;
    const validate = button("Validate").props.onClick as () => void;
    props = { ...props, projectId: "project-b" };
    renderPhase(); flush(hooks.layouts);
    save(); validate();
    const unexpectedCount = requests.length;
    for (const request of requests) request.resolve(Response.json({ validation: { valid: false, errors: [], warnings: [] } }));
    await tick(); flush(hooks.effects);
    expect(unexpectedCount).toBe(0);
    expect(parentError).toBeNull();
    expect(button().props.disabled).toBe(false);
  });

  it("keeps a committed failure useful when a different-target render is abandoned", async () => {
    const index = await startSave();
    const body = await failureBody(index, "http-body");
    const committedProps = props;
    const committedSlots = [...hooks.slots];
    props = { ...props, projectId: "project-b" }; renderPhase();
    props = committedProps; hooks.slots = committedSlots; hooks.layouts = []; hooks.effects = [];
    body!.resolve({ error: "Current committed failure" });
    await tick();
    expect(parentError).toBe("Current committed failure");
    expect(button().props.disabled).toBe(false);
  });

  it.each(["current", "new-scope", "unmount"])("handles an onSaved rejection for %s ownership", async (ownership) => {
    const saved = deferred<void>();
    onSaved.mockImplementation(() => saved.promise);
    const index = await startSave();
    requests[index]!.resolve(Response.json({}));
    await tick();
    expect(onSaved).toHaveBeenCalledTimes(1);
    if (ownership === "new-scope") changeScope("project");
    if (ownership === "unmount") unmount();
    onError.mockClear();
    saved.reject(new Error("Refresh failed after save"));
    await tick();
    expect(parentError).toBe(ownership === "current" ? "Refresh failed after save" : null);
    if (ownership !== "current") expect(onError).not.toHaveBeenCalled();
  });

  it("still saves the current draft with unchanged request parameters", async () => {
    const input = elements(render()).find((element) => element.type === "input")!;
    (input.props.onChange as (event: { target: { value: string } }) => void)({ target: { value: " Current gate " } });
    const index = await startSave();
    expect(JSON.parse(requests[index]!.init!.body as string).params).toEqual({ name: "Current gate", policyText: "permit(principal, action, resource);" });
    requests[index]!.resolve(Response.json({}));
    await tick();
    expect(onSaved).toHaveBeenCalledTimes(1);
    expect(parentError).toBeNull();
    expect(button().props.disabled).toBe(false);
  });
});
