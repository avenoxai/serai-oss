import { isValidElement, type ReactNode, type ReactElement } from "react";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { GardenerSettingsCard } from "../app/app/settings/gardener-settings-card";
import { hubKeys } from "../lib/query/keys";

// Exercise the real component and handlers with deterministic hook slots and deferred
// transport. No server, settings store, or @serai/core implementation is mocked.
const hooks = vi.hoisted(() => ({ cursor: 0, slots: [] as unknown[], effects: [] as (() => void)[],
  cleanups: [] as (() => void)[], dirty: false, workspaceId: "ws_a", projectId: "project_a",
  invalidateQueries: vi.fn() }));
vi.mock("react", async (original) => {
  const actual = await original<typeof import("react")>();
  function useState(initial: unknown) {
    const index = hooks.cursor++;
    if (!(index in hooks.slots)) hooks.slots[index] = typeof initial === "function" ? initial() : initial;
    return [hooks.slots[index], (next: unknown) => {
      const value = typeof next === "function" ? next(hooks.slots[index]) : next;
      if (!Object.is(value, hooks.slots[index])) hooks.dirty = true;
      hooks.slots[index] = value;
    }];
  }
  return { ...actual, useState,
    useRef: (initial: unknown) => {
      const index = hooks.cursor++;
      if (!(index in hooks.slots)) hooks.slots[index] = { current: initial };
      return hooks.slots[index];
    },
    useEffect: (effect: () => (() => void) | void, deps: unknown[]) => {
      const index = hooks.cursor++;
      const previous = hooks.slots[index] as unknown[] | undefined;
      if (!previous || deps.some((dep, i) => !Object.is(dep, previous[i]))) {
        hooks.slots[index] = deps;
        hooks.effects.push(() => { hooks.cleanups[index]?.(); hooks.cleanups[index] = effect() || (() => {}); });
      }
    },
    useTransition: () => {
      const [pending, setPending] = useState(false) as [boolean, (value: boolean) => void];
      return [pending, (work: () => Promise<void>) => {
        setPending(true);
        void work().finally(() => setPending(false));
      }];
    }
  };
});
vi.mock("@/components/app-shell/hub-scope-context", () => ({
  useHubScope: () => ({ workspaceId: hooks.workspaceId, projectId: hooks.projectId })
}));
vi.mock("@tanstack/react-query", () => ({ useQueryClient: () => ({ invalidateQueries: hooks.invalidateQueries }) }));
vi.mock("@/components/ui/input", () => ({ Input: "input" }));
vi.mock("@/components/ui/button", () => ({ Button: "button" }));

type Props = { children?: ReactNode; type?: string; value?: string | number; checked?: boolean;
  disabled?: boolean; onClick?: () => void; onChange?: (event: { target: { value: string; checked: boolean } }) => void };
function collect(node: ReactNode, nodes: ReactElement<Props>[] = []): ReactElement<Props>[] {
  if (Array.isArray(node)) { node.forEach((child) => collect(child, nodes)); return nodes; }
  if (!isValidElement<Props>(node)) return nodes;
  nodes.push(node);
  collect(node.props.children, nodes);
  return nodes;
}
function render() {
  let tree: ReactNode;
  do {
    hooks.dirty = false;
    hooks.cursor = 0;
    tree = GardenerSettingsCard();
    hooks.effects.splice(0).forEach((effect) => effect());
  } while (hooks.dirty);
  const nodes = collect(tree);
  return { fields: nodes.filter((node) => node.type === "input").map((node) => node.props),
    button: nodes.find((node) => node.type === "button")!.props,
    notice: nodes.filter((node) => node.type === "p").at(-1)!.props.children };
}
const base = { enabled: false, intervalHours: 168, maxRecommendations: 25, repairAdapter: "codex/gpt-6-astra/high" };
const requests: { url: string; init?: RequestInit; resolve: (response: Response) => void; reject: (error: Error) => void }[] = [];
function at<T>(items: readonly T[], index: number): T {
  const item = items[index];
  if (item === undefined) throw new Error(`Expected fixture item at index ${index}`);
  return item;
}
function reply(index: number, gardener = base, status = 200) {
  at(requests, index).resolve(new Response(JSON.stringify(status === 200 ? { data: { gardener } } : { error: "Denied" }), { status }));
}
async function flush() { for (let i = 0; i < 20; i++) await Promise.resolve(); render(); }
function edit(index: number, value: string | boolean) {
  at(render().fields, index).onChange!({ target: { value: String(value), checked: Boolean(value) } });
}
async function loaded() { render(); reply(0); await flush(); }
function switchWorkspace() { hooks.workspaceId = "ws_b"; hooks.projectId = "project_b"; render(); }
beforeEach(() => {
  hooks.cursor = 0; hooks.slots = []; hooks.effects = []; hooks.cleanups = []; hooks.dirty = false;
  hooks.workspaceId = "ws_a"; hooks.projectId = "project_a"; requests.length = 0; vi.clearAllMocks();
  vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => new Promise<Response>((resolve, reject) => {
    requests.push({ url, init, resolve, reject });
  })));
});
afterEach(() => { hooks.cleanups.forEach((cleanup) => cleanup?.()); vi.unstubAllGlobals(); });

describe("gardener settings draft ownership", () => {
  it("preserves edits made during PATCH and tells the user they remain unsaved", async () => {
    await loaded(); edit(1, "24"); render().button.onClick!(); edit(1, "72");
    expect(JSON.parse(at(requests, 1).init!.body as string).gardener.intervalHours).toBe(24);
    reply(1, { ...base, intervalHours: 24 }); await flush();
    expect(at(render().fields, 1).value).toBe(72);
    expect(render().notice).toMatch(/unsaved/i);
    expect(render().button.disabled).toBe(false);
  });
  it("applies server normalization to an unchanged submitted form", async () => {
    await loaded(); edit(3, " adapter "); render().button.onClick!();
    reply(1, { ...base, repairAdapter: "adapter" }); await flush();
    expect(at(render().fields, 3).value).toBe("adapter");
    expect(render().notice).toBe("Gardener settings saved.");
    expect(hooks.invalidateQueries).toHaveBeenCalledWith({ queryKey: hubKeys.dashboard({ workspaceId: "ws_a", projectId: "project_a" }, "skills") });
  });
  it("preserves typing during initial GET while loading untouched settings", async () => {
    render(); edit(1, "72");
    reply(0, { ...base, enabled: true, intervalHours: 24, maxRecommendations: 50 }); await flush();
    expect(at(render().fields, 1).value).toBe(72);
    expect(at(render().fields, 0).checked).toBe(true);
    expect(at(render().fields, 2).value).toBe(50);
  });
  it("does not save placeholder settings before GET finishes", () => {
    render(); edit(1, "72");
    expect(render().button.disabled).toBe(true);
    render().button.onClick!(); expect(requests).toHaveLength(1);
  });
  it("guards a repeated save before a render", async () => {
    await loaded(); const save = render().button.onClick!; save(); save();
    expect(requests).toHaveLength(2);
    reply(1); await flush();
  });
  it.each(["success", "http error", "network error"])("ignores an old workspace PATCH %s without releasing the new save", async (outcome) => {
    await loaded(); edit(1, "24"); render().button.onClick!();
    switchWorkspace(); reply(2, { ...base, intervalHours: 96 }); await flush();
    edit(1, "120"); render().button.onClick!();
    expect(requests).toHaveLength(4);
    if (outcome === "network error") at(requests, 1).reject(new Error("old offline"));
    else reply(1, { ...base, intervalHours: 24 }, outcome === "success" ? 200 : 403);
    await flush();
    expect(at(render().fields, 1).value).toBe(120);
    expect(render().notice).toBe("");
    expect(render().button.disabled).toBe(true);
    if (outcome === "success") expect(hooks.invalidateQueries).toHaveBeenCalledWith({ queryKey: hubKeys.dashboard({ workspaceId: "ws_a", projectId: "project_a" }, "skills") });
    reply(3, { ...base, intervalHours: 120 }); await flush();
    expect(render().button.disabled).toBe(false);
  });
  it.each(["success", "network error"])("ignores an old workspace GET %s", async (outcome) => {
    render(); switchWorkspace(); reply(1, { ...base, intervalHours: 96 }); await flush();
    if (outcome === "success") reply(0); else at(requests, 0).reject(new Error("old offline"));
    await flush();
    expect(at(render().fields, 1).value).toBe(96); expect(render().notice).toBe("");
  });
  it.each(["success", "http error", "network error"])("does not update component state after unmount on PATCH %s", async (outcome) => {
    await loaded(); render().button.onClick!(); hooks.cleanups.forEach((cleanup) => cleanup?.());
    hooks.dirty = false;
    if (outcome === "network error") at(requests, 1).reject(new Error("offline"));
    else reply(1, base, outcome === "success" ? 200 : 403);
    for (let i = 0; i < 20; i++) await Promise.resolve();
    expect(hooks.dirty).toBe(false);
  });
  it("keeps current edits after a failed save and allows retry", async () => {
    await loaded(); render().button.onClick!(); edit(1, "72"); reply(1, base, 403); await flush();
    expect(at(render().fields, 1).value).toBe(72); expect(render().notice).toBe("Denied");
    expect(render().button.disabled).toBe(false);
  });
  it("keeps a deliberately restored placeholder value when GET completes", async () => {
    render(); edit(1, "72"); edit(1, "168");
    reply(0, { ...base, intervalHours: 24 }); await flush();
    expect(at(render().fields, 1).value).toBe(168);
  });
  it("treats edits made and reverted during save as a new draft", async () => {
    await loaded(); edit(3, " adapter "); render().button.onClick!();
    edit(3, "another"); edit(3, " adapter ");
    reply(1, { ...base, repairAdapter: "adapter" }); await flush();
    expect(at(render().fields, 3).value).toBe(" adapter ");
    expect(render().notice).toMatch(/unsaved/i);
  });
  it("rejects a previous visit's response after switching away and back", async () => {
    await loaded(); render().button.onClick!(); switchWorkspace();
    hooks.workspaceId = "ws_a"; hooks.projectId = "project_a"; render();
    reply(3, { ...base, intervalHours: 96 }); await flush();
    reply(1, { ...base, intervalHours: 24 }); await flush();
    expect(at(render().fields, 1).value).toBe(96); expect(render().notice).toBe("");
    reply(2); await flush(); expect(at(render().fields, 1).value).toBe(96);
  });
  it.each([403, 200])("does not save defaults after a failed or malformed load (%s)", async (status) => {
    render();
    at(requests, 0).resolve(new Response(JSON.stringify(status === 200 ? {} : { error: "Denied" }), { status }));
    await flush(); expect(render().notice).not.toBe("");
    expect(render().button.disabled).toBe(true); render().button.onClick!();
    expect(requests).toHaveLength(1);
  });
  it("preserves current edits on network failure and submits them on retry", async () => {
    await loaded(); render().button.onClick!(); edit(1, "72");
    at(requests, 1).reject(new Error("offline")); await flush();
    expect(at(render().fields, 1).value).toBe(72); expect(render().notice).toBe("offline");
    render().button.onClick!();
    expect(JSON.parse(at(requests, 2).init!.body as string).gardener.intervalHours).toBe(72);
    reply(2, { ...base, intervalHours: 72 }); await flush();
    expect(render().notice).toBe("Gardener settings saved.");
  });

  it.each([
    [false, "{}"], [true, "{}"],
    [false, '{"data":{}}'], [true, '{"data":{}}'],
    [false, '{"data":{"gardener":null}}'], [true, '{"data":{"gardener":null}}'],
    [false, '{"data":{"gardener":[]}}'], [true, '{"data":{"gardener":[]}}'],
    [false, "not json"], [true, "not json"]
  ])("rejects malformed save responses without claiming success (edited=%s, body=%s)", async (edited, body) => {
    await loaded(); edit(1, "24"); render().button.onClick!();
    if (edited) edit(1, "72");
    at(requests, 1).resolve(new Response(body)); await flush();
    expect(at(render().fields, 1).value).toBe(edited ? 72 : 24);
    expect(render().notice).not.toMatch(/saved/i);
    expect(render().notice).not.toBe("");
    expect(render().button.disabled).toBe(false);
    expect(hooks.invalidateQueries).not.toHaveBeenCalled();
  });

  it.each([
    {}, [], "settings", { ...base, enabled: "false" },
    { ...base, intervalHours: "24" }, { ...base, intervalHours: 0 },
    { ...base, maxRecommendations: -1 }, { ...base, maxRecommendations: 2.5 },
    { ...base, repairAdapter: "" }
  ])("refuses incomplete or invalid loaded settings %j before enabling Save", async (gardener) => {
    render(); edit(1, "72");
    at(requests, 0).resolve(Response.json({ data: { gardener } })); await flush();
    expect(at(render().fields, 1).value).toBe(72);
    expect(render().notice).not.toBe(""); expect(render().button.disabled).toBe(true);
    render().button.onClick!(); expect(requests).toHaveLength(1);
  });

  it.each([{}, { enabled: true }, { ...base, intervalHours: null }, { ...base, enabled: "false" }])(
    "refuses an incomplete saved settings object %j without replacing the draft", async (gardener) => {
      await loaded(); edit(1, "24"); render().button.onClick!();
      at(requests, 1).resolve(Response.json({ data: { gardener } })); await flush();
      expect(at(render().fields, 1).value).toBe(24);
      expect(render().notice).not.toMatch(/saved/i); expect(render().notice).not.toBe("");
      expect(hooks.invalidateQueries).not.toHaveBeenCalled(); expect(render().button.disabled).toBe(false);
    }
  );

});
