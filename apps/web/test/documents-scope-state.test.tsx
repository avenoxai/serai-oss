import { isValidElement, type ComponentProps, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MarkdownDocument } from "../components/ui-bits/markdown-document";
import type { RenderedOutline } from "../lib/markdown-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DocumentsPageClient } from "../app/app/documents/page-client";
import { DocumentsBrowser } from "../app/app/documents/documents-browser";
import { DocumentTreeView } from "../app/app/documents/document-tree-view";
import { recentsStorageKey } from "../lib/document-recents";
import { hubKeys } from "../lib/query/keys";
import type { DocumentsDashboard } from "../lib/dao/documents";

// Render the real page and browser callbacks with deterministic hook slots. The
// parent element's actual type/key controls instance retention, as in React. This
// exercises cached dashboard transitions without a DOM or browser navigation.
type Instance = { cursor: number; slots: unknown[]; effects: (() => void)[];
  cleanups: (() => void)[]; setters: ((next: unknown) => void)[]; dirty: boolean };
const context = vi.hoisted(() => ({ instance: null as Instance | null,
  workspaceId: "ws_a", projectId: "project_a", params: new URLSearchParams(),
  dashboard: null as DocumentsDashboard | null, invalidateQueries: vi.fn() }));
vi.mock("react", async (original) => {
  const actual = await original<typeof import("react")>();
  return { ...actual,
    useState: (initial: unknown) => {
      const owner = context.instance!;
      const index = owner.cursor++;
      if (!(index in owner.slots)) owner.slots[index] = typeof initial === "function" ? initial() : initial;
      owner.setters[index] ??= (next: unknown) => {
        const value = typeof next === "function" ? next(owner.slots[index]) : next;
        if (!Object.is(value, owner.slots[index])) owner.dirty = true;
        owner.slots[index] = value;
      };
      return [owner.slots[index], owner.setters[index]];
    },
    useRef: (initial: unknown) => {
      const owner = context.instance!;
      const index = owner.cursor++;
      return owner.slots[index] ??= { current: initial };
    },
    useMemo: (factory: () => unknown, deps: unknown[]) => {
      const owner = context.instance!;
      const index = owner.cursor++;
      const previous = owner.slots[index] as { deps: unknown[]; value: unknown } | undefined;
      if (!previous || deps.some((dep, i) => !Object.is(dep, previous.deps[i]))) {
        owner.slots[index] = { deps, value: factory() };
      }
      return (owner.slots[index] as { value: unknown }).value;
    },
    useCallback: (callback: unknown, deps: unknown[]) => {
      const owner = context.instance!;
      const index = owner.cursor++;
      const previous = owner.slots[index] as { deps: unknown[]; value: unknown } | undefined;
      if (!previous || deps.some((dep, i) => !Object.is(dep, previous.deps[i]))) {
        owner.slots[index] = { deps, value: callback };
      }
      return (owner.slots[index] as { value: unknown }).value;
    },
    useDeferredValue: (value: unknown) => value,
    useEffect: (effect: () => (() => void) | void, deps: unknown[]) => {
      const owner = context.instance!;
      const index = owner.cursor++;
      const previous = owner.slots[index] as unknown[] | undefined;
      if (!previous || deps.some((dep, i) => !Object.is(dep, previous[i]))) {
        owner.slots[index] = deps;
        owner.effects.push(() => { owner.cleanups[index]?.(); owner.cleanups[index] = effect() || (() => {}); });
      }
    }
  };
});
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }), useSearchParams: () => context.params }));
vi.mock("next/dynamic", () => ({ default: () => "lazy-component" }));
vi.mock("@/components/app-shell/hub-scope-context", () => ({
  useHubScope: () => ({ workspaceId: context.workspaceId, projectId: context.projectId })
}));
vi.mock("@/lib/query/hooks", () => ({
  // Both scopes are already cached: no pending branch unmounts the browser for us.
  useDashboardQuery: () => ({ isPending: false, isError: false, data: { data: context.dashboard } })
}));
vi.mock("@tanstack/react-query", () => ({ useQueryClient: () => ({ invalidateQueries: context.invalidateQueries }) }));

type NodeProps = { onOutline?: (outline: RenderedOutline) => void; content?: string; children?: ReactNode; value?: string; placeholder?: string; disabled?: boolean;
  selectedId?: string; onClick?: () => void; onSelect?: (id: string) => void;
  onChange?: (event: { target: { value: string } }) => void };
function collect(node: ReactNode, nodes: ReactElement<NodeProps>[] = []): ReactElement<NodeProps>[] {
  if (Array.isArray(node)) { node.forEach((child) => collect(child, nodes)); return nodes; }
  if (!isValidElement<NodeProps>(node)) return nodes;
  nodes.push(node); collect(node.props.children, nodes); return nodes;
}
function text(node: ReactNode): string {
  if (Array.isArray(node)) return node.map(text).join("");
  if (isValidElement<NodeProps>(node)) return text(node.props.children);
  return typeof node === "string" ? node : "";
}
let identity: { type: unknown; key: string | null } | undefined;
const storage = new Map<string, string>();
const requests: { url: string; init?: RequestInit; resolve: (response: Response) => void }[] = [];
function dashboard(workspaceId = context.workspaceId, projectId = context.projectId): DocumentsDashboard {
  return { source: "demo", workspaceId, projectId, viewerCanWrite: true, tree: [],
    documents: [{ id: `doc_${projectId}`, path: "note.md", title: "Note", kind: "markdown", status: "active", updatedAt: "2026-10-09" }],
    provenance: {}, gardener: {} as DocumentsDashboard["gardener"] };
}
function render() {
  const element = collect(DocumentsPageClient()).find((node) => node.type === DocumentsBrowser)!;
  expect(element).toBeDefined();
  if (!identity || identity.type !== element.type || identity.key !== element.key) {
    context.instance?.cleanups.forEach((cleanup) => cleanup?.());
    context.instance = { cursor: 0, slots: [], effects: [], cleanups: [], setters: [], dirty: false };
    identity = { type: element.type, key: element.key };
  }
  const owner = context.instance!;
  let tree: ReactNode;
  let renders = 0;
  do {
    if (++renders > 20) throw new Error("Fixture render did not settle");
    owner.cursor = 0; owner.dirty = false;
    tree = DocumentsBrowser(element.props as unknown as Parameters<typeof DocumentsBrowser>[0]);
    owner.effects.splice(0).forEach((effect) => effect());
  } while (owner.dirty);
  const nodes = collect(tree);
  return { nodes, tree: nodes.find((node) => node.type === DocumentTreeView)!.props,
    button: (label: string) => nodes.find((node) => node.type === "button" && text(node.props.children).trim() === label) };
}
function switchScope(workspaceId: string, projectId: string) {
  context.workspaceId = workspaceId; context.projectId = projectId; context.dashboard = dashboard(); return render();
}
function newDraft(content = "Draft for project A") {
  render().button("New")!.props.onClick!();
  render().nodes.find((node) => node.props.placeholder === "path/to/note.md")!.props.onChange!({ target: { value: "draft.md" } });
  render().nodes.find((node) => node.type === "textarea")!.props.onChange!({ target: { value: content } });
  render();
}
async function flush() { for (let i = 0; i < 20; i++) await Promise.resolve(); return render(); }

beforeEach(() => {
  context.instance = null; identity = undefined; storage.clear(); requests.length = 0;
  context.workspaceId = "ws_a"; context.projectId = "project_a"; context.params = new URLSearchParams();
  context.dashboard = dashboard(); vi.clearAllMocks();
  vi.stubGlobal("window", { localStorage: { getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value) },
    location: { hash: "", pathname: "/documents", search: "?path=note.md" },
    history: { replaceState: vi.fn(() => { window.location.hash = ""; }) }, addEventListener: vi.fn(), removeEventListener: vi.fn() });
  vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => new Promise<Response>((resolve) => requests.push({ url, init, resolve }))));
});
afterEach(() => { context.instance?.cleanups.forEach((cleanup) => cleanup?.()); vi.unstubAllGlobals(); });

describe("document browser scope ownership", () => {
  it.each([["ws_a", "project_b"], ["ws_b", "project_b"]])("clears old selection and isolates recents on cached %s/%s", (workspaceId, projectId) => {
    render().tree.onSelect!("doc_project_a"); render();
    const targetRecents = recentsStorageKey(workspaceId, projectId);
    storage.set(targetRecents, JSON.stringify(["previous_target_doc"]));
    const view = switchScope(workspaceId, projectId);
    expect(view.tree.selectedId).toBeUndefined();
    expect(requests).toHaveLength(1);
    expect(requests[0]!.init!.signal!.aborted).toBe(true);
    expect(storage.get(targetRecents)).toBe(JSON.stringify(["previous_target_doc"]));
  });

  it.each([["ws_a", "project_b"], ["ws_b", "project_b"]])("cannot submit the previous scope's new draft in cached %s/%s", (workspaceId, projectId) => {
    newDraft();
    const view = switchScope(workspaceId, projectId);
    // Exercise a leaked rendered Save if one exists, so baseline records the real wrong-scope payload.
    view.button("Save")?.props.onClick!();
    expect(requests.filter((request) => request.init?.method === "POST")).toEqual([]);
    expect(view.nodes.some((node) => node.type === "textarea")).toBe(false);
    newDraft("New project draft"); render().button("Save")!.props.onClick!();
    const sent = requests.find((request) => request.init?.method === "POST")!;
    expect(JSON.parse(sent.init!.body as string)).toMatchObject({ workspaceId, projectId, content: "New project draft" });
  });

  it("preserves a draft across same-scope dashboard refresh and list-filter changes", () => {
    newDraft(); const before = context.instance;
    context.dashboard = { ...dashboard(), documents: [] }; context.params = new URLSearchParams("status=archived");
    const view = render();
    expect(context.instance).toBe(before);
    expect(view.nodes.find((node) => node.type === "textarea")!.props.value).toBe("Draft for project A");
    expect(view.button("Save")!.props.disabled).toBe(false);
  });

  it("preserves a tree selection across same-scope dashboard refresh", () => {
    render().tree.onSelect!("doc_project_a"); render();
    context.dashboard = dashboard();
    expect(render().tree.selectedId).toBe("doc_project_a");
    expect(requests).toHaveLength(1);
    expect(requests[0]!.init!.signal!.aborted).toBe(false);
  });

  it("resolves a path navigation in the new scope without loading the old scope's selection there", () => {
    context.params = new URLSearchParams("path=note.md"); render();
    const view = switchScope("ws_b", "project_b");
    expect(view.tree.selectedId).toBe("doc_project_b");
    expect(requests.map((request) => request.url)).toEqual([
      "/api/documents/content?workspaceId=ws_a&projectId=project_a&documentId=doc_project_a",
      "/api/documents/content?workspaceId=ws_b&projectId=project_b&documentId=doc_project_b"
    ]);
  });

  it("keeps the new scope's draft when an old-scope save completes", async () => {
    newDraft(); render().button("Save")!.props.onClick!();
    switchScope("ws_b", "project_b"); newDraft("Draft for project B");
    requests[0]!.resolve(new Response(JSON.stringify({ document: { id: "created_a" } })));
    const view = await flush();
    expect(view.nodes.find((node) => node.type === "textarea")?.props.value).toBe("Draft for project B");
    expect(view.tree.selectedId).toBeUndefined();
    expect(context.invalidateQueries).toHaveBeenCalledWith({ queryKey: hubKeys.dashboard({ workspaceId: "ws_a", projectId: "project_a" }, "documents") });
    expect(context.invalidateQueries).not.toHaveBeenCalledWith({ queryKey: hubKeys.dashboard({ workspaceId: "ws_b", projectId: "project_b" }, "documents") });
  });
});


// The lazy reader can remain absent after the detail response. Exercise the browser's real
// MarkdownDocument ref/effect callback only after parsing the real article and exposing its heading
// IDs. Hook slots model render/commit order; this is not React scheduling or browser layout coverage.
describe("document browser delayed reader availability", () => {
  const targets = new Map<string, { parentElement: unknown; scrollIntoView: ReturnType<typeof vi.fn> }>();
  let callout: { tagName: string; parentElement: null; hasAttribute: (name: string) => boolean;
    setAttribute: (name: string) => void } | null;
  let open: boolean;

  beforeEach(() => {
    targets.clear(); callout = null; open = false;
    vi.stubGlobal("document", { getElementById: vi.fn((id: string) => targets.get(id) ?? null) });
  });

  async function load(content: string, documentId = "doc_project_a") {
    if (!identity) { context.params = new URLSearchParams("path=note.md"); render(); }
    else { render().tree.onSelect!(documentId); render(); }
    requests.at(-1)!.resolve(new Response(JSON.stringify({
      document: { id: documentId, path: "note.md", title: "Note" }, revision: { id: "rev" }, content,
      outgoingLinks: [], unresolvedLinks: [], backlinks: [], meta: { properties: {}, tags: [], aliases: [], cssclasses: [] }
    })));
    await flush();
  }

  function exposeReaderHeadings() {
    const reader = render().nodes.find((node) => node.props.onOutline)!;
    expect(reader).toBeDefined();
    const parent = context.instance!;
    const child: Instance = { cursor: 0, slots: [], effects: [], cleanups: [], setters: [], dirty: false };
    context.instance = child;
    try {
      const component = MarkdownDocument as unknown as { type: (props: ComponentProps<typeof MarkdownDocument>) => ReactElement };
      const html = renderToStaticMarkup(component.type(reader.props as ComponentProps<typeof MarkdownDocument>));
      // Parsing must not notify the parent until the reader's commit effect runs.
      expect(parent.dirty).toBe(false);
      targets.clear();
      if (html.includes("<details")) {
        expect(html).not.toMatch(/<details[^>]*\sopen(?:[=>\s])/);
        callout = { tagName: "DETAILS", parentElement: null,
          hasAttribute: (name) => name === "open" && open,
          setAttribute: (name) => { if (name === "open") open = true; } };
      }
      for (const match of html.matchAll(/<h[1-6] id="([^"]+)"/g)) {
        targets.set(match[1]!, { parentElement: callout,
          scrollIntoView: vi.fn(() => { if (callout) expect(open).toBe(true); }) });
      }
      expect(child.effects).toHaveLength(1);
      child.effects.splice(0).forEach((effect) => effect());
      expect(parent.dirty).toBe(true);
      const outline = parent.slots.find((value): value is RenderedOutline =>
        !!value && typeof value === "object" && "headings" in value && "content" in value);
      expect(outline?.content).toBe(reader.props.content);
      expect(outline?.headings.map((heading) => heading.slug)).toEqual([...targets.keys()]);
    } finally {
      context.instance = parent;
    }
    render();
  }

  it.each([["#setup", "## Setup", "setup"], ["#caf%C3%A9", "## Café", "café"],
    ["#setup-1", "## Setup\n\n## Setup", "setup-1"],
    ["#hidden", "> [!note]- Collapsed\n> ## Hidden", "hidden"]])(
    "retries %s when the reader exposes its headings, revealing collapsed callouts", async (hash, content, id) => {
      window.location.hash = hash;
      await load(content);
      expect(window.history.replaceState).not.toHaveBeenCalled();
      expect(targets.size).toBe(0);
      exposeReaderHeadings();
      expect(targets.get(id)!.scrollIntoView).toHaveBeenCalledExactlyOnceWith({ behavior: "smooth", block: "start" });
      expect(window.history.replaceState).toHaveBeenCalledExactlyOnceWith(null, "", "/documents?path=note.md");
      expect(window.location.hash).toBe("");
      render();
      expect(targets.get(id)!.scrollIntoView).toHaveBeenCalledTimes(1);
      expect(requests).toHaveLength(1);
    }
  );

  it("uses the latest selection while the reader is unavailable", async () => {
    window.location.hash = "#latest";
    await load("## Previous");
    await load("## Latest", "doc_latest");
    exposeReaderHeadings();
    expect(targets.has("previous")).toBe(false);
    expect(targets.get("latest")!.scrollIntoView).toHaveBeenCalledTimes(1);
    expect(requests).toHaveLength(2);
  });

  it.each(["", "#missing"])("leaves %s untouched without a matching heading", async (hash) => {
    window.location.hash = hash;
    await load("## Setup");
    exposeReaderHeadings();
    expect(targets.get("setup")!.scrollIntoView).not.toHaveBeenCalled();
    expect(window.history.replaceState).not.toHaveBeenCalled();
    expect(window.location.hash).toBe(hash);
  });
});
