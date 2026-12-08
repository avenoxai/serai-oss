import { readFileSync } from "node:fs";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";

// Execute the real component handler with state/toast/network doubles. This checks
// recovery transitions without pretending to provide browser or React DOM coverage.
const source = readFileSync(new URL("../components/workspace/workspace-lifecycle.tsx", import.meta.url), "utf8");
const ast = ts.createSourceFile("workspace-lifecycle.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
let handler: ts.Expression | undefined;
let component: ts.FunctionDeclaration | undefined;
function visit(node: ts.Node) {
  if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === "handleRename") {
    handler = node.initializer;
  }
  if (ts.isFunctionDeclaration(node) && node.name?.text === "WorkspaceLifecyclePanel") component = node;
  ts.forEachChild(node, visit);
}
visit(ast);
if (!handler) throw new Error("Missing workspace rename handler");
const code = ts.transpileModule(`const handle = (${handler.getText(ast)});`, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS }
}).outputText;

if (!component) throw new Error("Missing workspace lifecycle component");
const componentCode = ts.transpileModule(component.getText(ast).replace("export function", "function"), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.React }
}).outputText;
type Element = { type: unknown; props: Record<string, any>; children: unknown[] };
function findElement(tree: unknown, predicate: (element: Element) => boolean): Element | undefined {
  if (!tree || typeof tree !== "object" || !("props" in tree)) return undefined;
  const element = tree as Element;
  if (predicate(element)) return element;
  return element.children.flat(Infinity).map((child) => findElement(child, predicate)).find(Boolean);
}

function harness(fetch: ReturnType<typeof vi.fn>, draft = "  New workspace name  ") {
  const state = { name: "Original workspace", draft, editing: true, saving: false };
  const showErrorToast = vi.fn();
  const showSuccessToast = vi.fn();
  const invalidateWorkspaceLifecycle = vi.fn();
  function rename() {
    const bindings = {
      useCallback: (callback: unknown) => callback,
      workspaceId: "workspace-fixture", name: state.name, draft: state.draft,
      setName: (name: string) => { state.name = name; },
      setDraft: (draft: string) => { state.draft = draft; },
      setEditing: (editing: boolean) => { state.editing = editing; },
      setSaving: (saving: boolean) => { state.saving = saving; },
      showErrorToast, showSuccessToast, invalidateWorkspaceLifecycle, fetch
    };
    return (new Function(...Object.keys(bindings), `${code}\nreturn handle;`)(...Object.values(bindings)) as () => Promise<void>)();
  }
  function render() {
    let slot = 0;
    const keys = ["name", "editing", "draft", "saving"] as const;
    const bindings = {
      React: { createElement: (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]) => ({ type, props: props ?? {}, children }), Fragment: "fragment" },
      useState: (initial: unknown) => {
        const key = keys[slot++];
        return key ? [state[key], (value: never) => { state[key] = value; }] : [initial, vi.fn()];
      },
      useEffect: () => {}, useCallback: (callback: unknown) => callback,
      useHubScope: () => ({ workspaceId: "workspace-fixture", projectId: null }),
      useQueryClient: () => ({ invalidateQueries: invalidateWorkspaceLifecycle }),
      hubKeys: { dashboard: vi.fn(), shell: vi.fn() },
      showErrorToast, showSuccessToast, fetch,
      Button: "button", Input: "input", CreateWorkspaceDialog: "dialog",
      Check: "check", Loader2: "loader", Pencil: "pencil", Plus: "plus", X: "x"
    };
    return new Function(...Object.keys(bindings), `${componentCode}\nreturn WorkspaceLifecyclePanel({ workspaceId: "workspace-fixture", workspaceName: "Original workspace" });`)(...Object.values(bindings));
  }
  return { state, rename, render, showErrorToast, showSuccessToast, invalidateWorkspaceLifecycle };
}

describe("workspace rename recovery", () => {
  it.each([
    ["network rejection", () => Promise.reject(new Error("offline"))],
    ["HTTP rejection", () => Promise.resolve(new Response(JSON.stringify({ error: "Try again" }), { status: 503 }))],
    ["malformed response", () => Promise.resolve(new Response("not JSON", { status: 200 }))],
    ["missing workspace", () => Promise.resolve(Response.json({ data: {} }))],
    ["missing name", () => Promise.resolve(Response.json({ data: { workspace: {} } }))],
    ["non-string name", () => Promise.resolve(Response.json({ data: { workspace: { name: 42 } } }))],
    ["blank name", () => Promise.resolve(Response.json({ data: { workspace: { name: "   " } } }))]
  ])("keeps the exact draft after %s and allows retry", async (_name, failure) => {
    const fetch = vi.fn().mockImplementationOnce(failure).mockResolvedValueOnce(Response.json({
      data: { workspace: { name: "New workspace name" } }
    }));
    const view = harness(fetch);
    await view.rename();
    expect(view.state).toEqual({ name: "Original workspace", draft: "  New workspace name  ", editing: true, saving: false });
    expect(view.showErrorToast).toHaveBeenCalledOnce();
    expect(view.showSuccessToast).not.toHaveBeenCalled();
    expect(view.invalidateWorkspaceLifecycle).not.toHaveBeenCalled();

    await view.rename();
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(JSON.parse(fetch.mock.calls[1]![1].body)).toEqual({ name: "New workspace name" });
    expect(view.state).toEqual({ name: "New workspace name", draft: "New workspace name", editing: false, saving: false });
    expect(view.showSuccessToast).toHaveBeenCalledOnce();
    expect(view.invalidateWorkspaceLifecycle).toHaveBeenCalledOnce();
  });

  it("allows explicit cancel after a failed request without saving again", async () => {
    const fetch = vi.fn().mockRejectedValue(new Error("offline"));
    const view = harness(fetch);
    await view.rename();
    const cancel = findElement(view.render(), (element) => element.props["aria-label"] === "Cancel rename");
    expect(cancel?.props.disabled).toBe(false);
    cancel!.props.onClick();
    expect(view.state).toEqual({ name: "Original workspace", draft: "Original workspace", editing: false, saving: false });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("disables edits, save and cancel while the request is pending", async () => {
    let finish!: (response: Response) => void;
    const fetch = vi.fn().mockReturnValue(new Promise<Response>((resolve) => { finish = resolve; }));
    const view = harness(fetch);
    const pending = view.rename();
    const tree = view.render();
    for (const label of ["Workspace name", "Save workspace name", "Cancel rename"]) {
      expect(findElement(tree, (element) => element.props["aria-label"] === label)?.props.disabled).toBe(true);
    }
    finish(Response.json({ error: "retry" }, { status: 503 }));
    await pending;
    expect(view.state.saving).toBe(false);
  });

  it.each(["   ", "Original workspace"])("closes without a request for an empty or unchanged draft (%s)", async (draft) => {
    const fetch = vi.fn();
    const view = harness(fetch, draft);
    await view.rename();
    expect(fetch).not.toHaveBeenCalled();
    expect(view.state).toEqual({ name: "Original workspace", draft: "Original workspace", editing: false, saving: false });
  });
});
