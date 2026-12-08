import { isValidElement, type ReactNode, type ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CreateProjectDialog } from "../components/projects/create-project-dialog";
import { CreateWorkspaceDialog } from "../components/workspace/create-workspace-dialog";
import { hubKeys } from "../lib/query/keys";

// Real component handlers, deterministic hook slots and deferred fetch. This is a
// callback harness, not a browser/Radix focus, Escape-key or overlay integration test.
const hooks = vi.hoisted(() => ({ cursor: 0, slots: [] as unknown[], effects: [] as (() => void)[],
  cleanups: [] as (() => void)[], dirty: false, workspaceId: "ws_a", projectId: "project_a",
  invalidateQueries: vi.fn(), success: vi.fn(), error: vi.fn() }));
vi.mock("react", async (original) => {
  const actual = await original<typeof import("react")>();
  return { ...actual,
    useState: (initial: unknown) => {
      const index = hooks.cursor++;
      if (!(index in hooks.slots)) hooks.slots[index] = typeof initial === "function" ? initial() : initial;
      return [hooks.slots[index], (next: unknown) => {
        const value = typeof next === "function" ? next(hooks.slots[index]) : next;
        if (!Object.is(value, hooks.slots[index])) hooks.dirty = true;
        hooks.slots[index] = value;
      }];
    },
    useRef: (initial: unknown) => {
      const index = hooks.cursor++;
      if (!(index in hooks.slots)) hooks.slots[index] = { current: initial };
      return hooks.slots[index];
    },
    useCallback: (callback: unknown) => callback,
    useEffect: (effect: () => (() => void) | void, deps: unknown[]) => {
      const index = hooks.cursor++;
      const previous = hooks.slots[index] as unknown[] | undefined;
      if (!previous || deps.some((dep, i) => !Object.is(dep, previous[i]))) {
        hooks.slots[index] = deps;
        hooks.effects.push(() => { hooks.cleanups[index]?.(); hooks.cleanups[index] = effect() || (() => {}); });
      }
    }
  };
});
vi.mock("@/components/app-shell/hub-scope-context", () => ({
  useHubScope: () => ({ workspaceId: hooks.workspaceId, projectId: hooks.projectId })
}));
vi.mock("@tanstack/react-query", () => ({ useQueryClient: () => ({ invalidateQueries: hooks.invalidateQueries }) }));
vi.mock("@/components/ui-bits/lazy-toast", () => ({ showErrorToast: hooks.error, showSuccessToast: hooks.success }));
vi.mock("@/components/ui/input", () => ({ Input: "input" }));
vi.mock("@/components/ui/button", () => ({ Button: "button" }));
vi.mock("@/components/ui/dialog", () => Object.fromEntries([
  "Dialog", "DialogContent", "DialogDescription", "DialogFooter", "DialogHeader", "DialogTitle"
].map((name) => [name, name])));

type NodeProps = { children?: ReactNode; type?: string; value?: string; disabled?: boolean; open?: boolean;
  onSubmit?: (event: { preventDefault: () => void }) => Promise<void>; onOpenChange?: (open: boolean) => void;
  onChange?: (event: { target: { value: string } }) => void };
function collect(node: ReactNode, nodes: ReactElement<NodeProps>[] = []): ReactElement<NodeProps>[] {
  if (Array.isArray(node)) { node.forEach((child) => collect(child, nodes)); return nodes; }
  if (!isValidElement<NodeProps>(node)) return nodes;
  nodes.push(node); collect(node.props.children, nodes); return nodes;
}
const requests: { url: string; init?: RequestInit; resolve: (response: Response) => void; reject: (error: Error) => void }[] = [];
function at<T>(items: readonly T[], index: number): T {
  const item = items[index];
  if (item === undefined) throw new Error(`Expected fixture item at index ${index}`);
  return item;
}
const preventDefault = () => {};
let open = true;
const onCreated = vi.fn();
const onOpenChange = vi.fn((next: boolean) => { open = next; });
let component: typeof CreateProjectDialog | typeof CreateWorkspaceDialog;
let kind: "project" | "workspace";
function render() {
  let tree: ReactNode;
  do {
    hooks.dirty = false; hooks.cursor = 0;
    tree = component({ open, onOpenChange, onCreated });
    hooks.effects.splice(0).forEach((effect) => effect());
  } while (hooks.dirty);
  const nodes = collect(tree);
  return { input: nodes.find((node) => node.type === "input")!.props,
    form: nodes.find((node) => node.type === "form")!.props,
    submit: nodes.find((node) => node.type === "button" && node.props.type === "submit")!.props,
    dialog: nodes.find((node) => String(node.type) === "Dialog")!.props };
}
function edit(value: string) { render().input.onChange!({ target: { value } }); render(); }
function submit() { return render().form.onSubmit!({ preventDefault }); }
function dismiss() { render().dialog.onOpenChange!(false); render(); }
function reopen() { open = true; render(); }
function switchScope(workspaceId = "ws_b", projectId = "project_b") {
  hooks.workspaceId = workspaceId; hooks.projectId = projectId; render();
}
function reply(index: number, status = 200) {
  at(requests, index).resolve(new Response(JSON.stringify(status === 200
    ? { data: { [kind]: { id: `${kind}_${index}`, name: `Created ${index}` } } }
    : { error: "Denied" }), { status }));
}
async function flush() { for (let i = 0; i < 20; i++) await Promise.resolve(); render(); }
async function settle(index: number, outcome: string) {
  if (outcome === "network error") at(requests, index).reject(new Error("offline"));
  else reply(index, outcome === "success" ? 200 : 403);
  await flush();
}
beforeEach(() => {
  hooks.cursor = 0; hooks.slots = []; hooks.effects = []; hooks.cleanups = []; hooks.dirty = false;
  hooks.workspaceId = "ws_a"; hooks.projectId = "project_a"; requests.length = 0; open = true; vi.clearAllMocks();
  vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => new Promise<Response>((resolve, reject) => {
    requests.push({ url, init, resolve, reject });
  })));
});
afterEach(() => { hooks.cleanups.forEach((cleanup) => cleanup?.()); vi.unstubAllGlobals(); });

describe.each(["project", "workspace"] as const)("%s creation request ownership", (dialogKind) => {
  beforeEach(() => {
    kind = dialogKind;
    component = kind === "project" ? CreateProjectDialog : CreateWorkspaceDialog;
  });
  it("does not navigate or close a reopened draft when the previous creation succeeds", async () => {
    edit("Original"); const pending = submit(); dismiss(); reopen(); edit("New draft");
    reply(0); await pending; await flush();
    expect(onCreated).not.toHaveBeenCalled(); expect(open).toBe(true);
    expect(render().input.value).toBe("New draft"); expect(render().submit.disabled).toBe(false);
  });
  it("relinquishes ownership on dismissal before the parent rerenders", async () => {
    edit("Original"); const pending = submit(); render().dialog.onOpenChange!(false);
    reply(0); await pending;
    expect(onCreated).not.toHaveBeenCalled(); expect(onOpenChange).toHaveBeenCalledTimes(1);
  });
  it("also handles a parent-controlled close and reopen", async () => {
    edit("Original"); const pending = submit(); open = false; render(); reopen(); edit("New draft");
    reply(0); await pending; await flush();
    expect(onCreated).not.toHaveBeenCalled(); expect(open).toBe(true); expect(render().input.value).toBe("New draft");
  });
  it("drops a scope response before passive effects run", async () => {
    edit("Original"); const pending = submit(); hooks.workspaceId = "ws_b"; hooks.cursor = 0;
    component({ open, onCreated, onOpenChange });
    reply(0); await pending;
    expect(onCreated).not.toHaveBeenCalled(); expect(onOpenChange).not.toHaveBeenCalled();
  });
  it("keeps the newer draft if dismissal occurs while the response body is pending", async () => {
    edit("Original"); const pending = submit();
    let resolveBody!: (body: unknown) => void;
    const json = vi.fn(() => new Promise((resolve) => { resolveBody = resolve; }));
    at(requests, 0).resolve({ ok: true, json } as unknown as Response);
    for (let i = 0; i < 5; i++) await Promise.resolve();
    expect(json).toHaveBeenCalledTimes(1); dismiss(); reopen(); edit("New draft");
    resolveBody({ data: { [kind]: { id: `${kind}_0`, name: "Original" } } }); await pending; await flush();
    expect(onCreated).not.toHaveBeenCalled(); expect(open).toBe(true); expect(render().input.value).toBe("New draft");
  });
  it.each(["success", "http error", "network error"])("does not release a newer request after stale %s", async (outcome) => {
    edit("Original"); const old = submit(); dismiss(); reopen(); edit("New draft"); const current = submit();
    await settle(0, outcome); await old;
    expect(open).toBe(true); expect(render().input.value).toBe("New draft");
    expect(render().submit.disabled).toBe(true); expect(hooks.error).not.toHaveBeenCalled();
    expect(onCreated).not.toHaveBeenCalled();
    reply(1); await current; await flush(); expect(onCreated).toHaveBeenCalledTimes(1); expect(open).toBe(false);
  });
  it.each(["success", "http error", "network error"])("ignores old scope %s even after switching away and back", async (outcome) => {
    edit("Original"); const old = submit(); switchScope(); switchScope("ws_a", "project_a");
    edit("New draft"); const current = submit();
    expect(requests).toHaveLength(2); await settle(0, outcome); await old;
    expect(render().submit.disabled).toBe(true); expect(onCreated).not.toHaveBeenCalled();
    expect(hooks.error).not.toHaveBeenCalled(); reply(1); await current; await flush();
  });
  it("invalidates confirmed creation in its original scope without aborting the POST on dismissal", async () => {
    edit("Original"); const pending = submit(); dismiss(); switchScope();
    expect(at(requests, 0).init?.signal?.aborted ?? false).toBe(false);
    reply(0); await pending; await flush();
    expect(hooks.invalidateQueries).toHaveBeenCalledWith({ queryKey: hubKeys.shell(kind === "project" ? "ws_a" : undefined) });
    if (kind === "project") expect(hooks.invalidateQueries).toHaveBeenCalledWith({
      queryKey: hubKeys.dashboard({ workspaceId: "ws_a", projectId: "project_a" }, "projects")
    });
    expect(hooks.success).toHaveBeenCalledTimes(1);
    expect(hooks.success.mock.calls[0]?.[1].description).toContain("Original");
    expect(onCreated).not.toHaveBeenCalled();
  });
  it("guards duplicate submits before React renders disabled controls", async () => {
    edit("Original"); const handler = render().form.onSubmit!;
    const first = handler({ preventDefault }); const duplicate = handler({ preventDefault });
    expect(requests).toHaveLength(1); reply(0); await Promise.all([first, duplicate]);
  });
  it.each(["http error", "network error"])("keeps the current draft and permits retry after %s", async (outcome) => {
    edit("  Keep me  "); const pending = submit(); await settle(0, outcome); await pending;
    expect(open).toBe(true); expect(render().input.value).toBe("  Keep me  ");
    expect(render().submit.disabled).toBe(false); expect(hooks.error).toHaveBeenCalledTimes(1);
    expect(hooks.invalidateQueries).not.toHaveBeenCalled(); const retry = submit();
    expect(JSON.parse(at(requests, 1).init!.body as string)).toEqual({ name: "Keep me" });
    reply(1); await retry; await flush(); expect(onCreated).toHaveBeenCalledTimes(1); expect(open).toBe(false);
  });
  it.each(["success", "http error", "network error"])("does not update or navigate the unmounted component after %s", async (outcome) => {
    edit("Original"); const pending = submit(); hooks.cleanups.forEach((cleanup) => cleanup?.()); hooks.dirty = false;
    if (outcome === "network error") at(requests, 0).reject(new Error("offline"));
    else reply(0, outcome === "success" ? 200 : 403);
    await pending;
    expect(hooks.dirty).toBe(false); expect(onCreated).not.toHaveBeenCalled(); expect(onOpenChange).not.toHaveBeenCalled();
    expect(hooks.error).not.toHaveBeenCalled();
  });
});
