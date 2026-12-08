import { afterEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { browserBindings, browserCallback, browserEffect, browserSelectionEffect, browserTree } from "./documents-browser-harness";
import { scrollToDocumentHeading } from "../lib/document-heading-navigation";

const detail = { document: { id: "doc", path: "notes/a.md" }, revision: { id: "rev" }, content: "body" };
const scopeParams = "workspaceId=w&projectId=p";
const detailCacheKey = browserCallback<(id: string) => string>("detailCacheKey", { scopeParams });
const response = (value: unknown = detail) => new Response(JSON.stringify(value));
const state = () => ({ setDetail: vi.fn(), setDetailError: vi.fn(), setDetailLoading: vi.fn() });

async function reader(cache = new Map<string, unknown>()) {
  const callbacks = state();
  const load = browserCallback<(id: string, signal?: AbortSignal) => Promise<void>>("loadDetail", {
    ...await browserBindings(cache), ...callbacks, scopeParams, detailCacheKey
  });
  return { load, cache, ...callbacks };
}

async function writer(currentDetail: unknown = detail) {
  const cache = new Map([[detailCacheKey("doc"), detail]]);
  const effects = {
    setSaving: vi.fn(), setSaveError: vi.fn(), setMode: vi.fn(), setSelectedId: vi.fn(),
    setReloadKey: vi.fn(), invalidateDocumentDashboards: vi.fn(), showErrorToast: vi.fn()
  };
  const bindings = {
    ...await browserBindings(cache), ...effects, detailCacheKey, scopeParams,
    dashboard: { workspaceId: "w", projectId: "p" }, detail: currentDetail,
    draft: { documentId: "doc", parentRevisionId: "rev", path: "notes/a.md", title: "A", content: "body" }
  };
  return {
    cache, ...effects,
    save: browserCallback<() => Promise<void>>("saveDraft", bindings),
    property: browserCallback<(edit: { set: { tags: string[] } }) => Promise<void>>("savePropertyEdit", bindings)
  };
}

afterEach(() => vi.unstubAllGlobals());

describe("browser detail behavior before and after extraction", () => {
  it("sends the encoded scoped request and uses cached detail without another fetch", async () => {
    const fetcher = vi.fn(async () => response());
    vi.stubGlobal("fetch", fetcher);
    const view = await reader();
    await view.load("doc/a");
    expect(fetcher).toHaveBeenCalledWith(`/api/documents/content?${scopeParams}&documentId=doc%2Fa`, { signal: undefined });
    expect(view.setDetail).toHaveBeenLastCalledWith(detail);
    expect(view.setDetailLoading.mock.calls).toEqual([[true], [false]]);
    view.setDetailLoading.mockClear();
    await view.load("doc/a");
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(view.setDetailLoading.mock.calls).toEqual([[false]]);
    expect(view.setDetailError).toHaveBeenLastCalledWith(null);
  });

  it("keeps identical ids in different scopes isolated", async () => {
    const fetcher = vi.fn(async () => response());
    vi.stubGlobal("fetch", fetcher);
    const view = await reader(new Map([["workspaceId=other|doc", detail]]));
    await view.load("doc");
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(view.cache.size).toBe(2);
  });

  it("evicts at 51 entries in insertion order, including after a cache hit", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => response()));
    const cache = new Map(Array.from({ length: 50 }, (_, i) => [detailCacheKey(`doc-${i}`), detail]));
    const view = await reader(cache);
    await view.load("doc-0");
    await view.load("new");
    expect(cache.size).toBe(50);
    expect(cache.has(detailCacheKey("doc-0"))).toBe(false);
    expect(cache.has(detailCacheKey("doc-1"))).toBe(true);
    expect(cache.has(detailCacheKey("new"))).toBe(true);
  });

  it.each([[JSON.stringify({ error: "forbidden" }), "forbidden"], ["not json", "Failed to load document (403)."]])(
    "clears detail on rejected HTTP response %s", async (body, message) => {
      vi.stubGlobal("fetch", vi.fn(async () => new Response(body, { status: 403 })));
      const view = await reader();
      await view.load("doc");
      expect(view.setDetail).toHaveBeenLastCalledWith(null);
      expect(view.setDetailError).toHaveBeenLastCalledWith(message);
      expect(view.setDetailLoading).toHaveBeenLastCalledWith(false);
      expect(view.cache.size).toBe(0);
    }
  );

  it("aborts a pending request without completing state over a newer selection", async () => {
    let reject!: (error: Error) => void;
    const fetcher = vi.fn((_url: unknown, init?: RequestInit) => new Promise<Response>((_resolve, fail) => {
      reject = fail;
      expect(init?.signal).toBe(controller.signal);
    }));
    vi.stubGlobal("fetch", fetcher);
    const controller = new AbortController();
    const view = await reader();
    const pending = view.load("old", controller.signal);
    controller.abort();
    reject(new DOMException("aborted", "AbortError"));
    await pending;
    expect(view.setDetail).not.toHaveBeenCalled();
    expect(view.setDetailError.mock.calls).toEqual([[null]]);
    expect(view.setDetailLoading.mock.calls).toEqual([[true]]);
    expect(view.cache.size).toBe(0);
  });

  it("selection/reload effect passes a fresh signal and aborts it on cleanup", () => {
    const loadDetail = vi.fn();
    const setDetail = vi.fn();
    const effect = browserSelectionEffect({ selectedId: "doc", loadDetail, setDetail });
    const cleanup = effect();
    expect(loadDetail).toHaveBeenCalledOnce();
    expect(loadDetail.mock.calls[0]![0]).toBe("doc");
    const signal = loadDetail.mock.calls[0]![1] as AbortSignal;
    expect(signal.aborted).toBe(false);
    cleanup!();
    expect(signal.aborted).toBe(true);
    expect(setDetail).not.toHaveBeenCalled();
  });

  it("clears detail when selection is absent without requesting content", () => {
    const loadDetail = vi.fn();
    const setDetail = vi.fn();
    const cleanup = browserSelectionEffect({ selectedId: undefined, loadDetail, setDetail })();
    expect(cleanup).toBeUndefined();
    expect(setDetail).toHaveBeenCalledWith(null);
    expect(loadDetail).not.toHaveBeenCalled();
  });

  it("retains loading completion for AbortError when the signal is not aborted", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new DOMException("aborted", "AbortError"); }));
    const view = await reader();
    await view.load("doc", new AbortController().signal);
    expect(view.setDetail).not.toHaveBeenCalled();
    expect(view.setDetailError.mock.calls).toEqual([[null]]);
    expect(view.setDetailLoading.mock.calls).toEqual([[true], [false]]);
  });
});

describe("browser write behavior before and after extraction", () => {
  it("preserves full-save payload and completion order, cache invalidation, selection and reload", async () => {
    const fetcher = vi.fn(async () => response({ document: { id: "doc" } }));
    vi.stubGlobal("fetch", fetcher);
    const view = await writer();
    await view.save();
    expect(fetcher).toHaveBeenCalledWith(`/api/documents?${scopeParams}`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ workspaceId: "w", projectId: "p", documentId: "doc", parentRevisionId: "rev", path: "notes/a.md", title: "A", content: "body" })
    });
    expect(view.cache.size).toBe(0);
    expect(view.setMode).toHaveBeenCalledWith("read");
    expect(view.setSelectedId).toHaveBeenCalledWith("doc");
    expect(view.setReloadKey.mock.calls[0]![0](4)).toBe(5);
    expect(view.invalidateDocumentDashboards).toHaveBeenCalledOnce();
    expect(view.setMode.mock.invocationCallOrder[0]).toBeLessThan(view.setSelectedId.mock.invocationCallOrder[0]!);
    expect(view.setSelectedId.mock.invocationCallOrder[0]).toBeLessThan(view.setReloadKey.mock.invocationCallOrder[0]!);
    expect(view.setReloadKey.mock.invocationCallOrder[0]).toBeLessThan(view.invalidateDocumentDashboards.mock.invocationCallOrder[0]!);
    expect(view.setSaving.mock.calls).toEqual([[true], [false]]);
    expect(view.setSaveError.mock.calls).toEqual([[null]]);
  });

  it("property saves send a structured revision edit and reload without changing edit UI or selection", async () => {
    const fetcher = vi.fn(async () => new Response("not json"));
    vi.stubGlobal("fetch", fetcher);
    const view = await writer();
    const edit = { set: { tags: ["one"] } };
    await view.property(edit);
    expect(fetcher).toHaveBeenCalledWith(`/api/documents?${scopeParams}`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ workspaceId: "w", projectId: "p", documentId: "doc", parentRevisionId: "rev", frontmatterEdit: edit })
    });
    expect(view.cache.size).toBe(0);
    expect(view.setReloadKey.mock.calls[0]![0](2)).toBe(3);
    expect(view.invalidateDocumentDashboards).toHaveBeenCalledOnce();
    expect(view.setMode).not.toHaveBeenCalled();
    expect(view.setSelectedId).not.toHaveBeenCalled();
    expect(view.setSaving).not.toHaveBeenCalled();
    expect(view.setSaveError).not.toHaveBeenCalled();
  });

  it.each(["draft", "property"] as const)("keeps cache and reload untouched on %s failure", async (kind) => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("not json", { status: 409 })));
    const view = await writer();
    await (kind === "draft" ? view.save() : view.property({ set: { tags: [] } }));
    expect(view.cache.size).toBe(1);
    expect(view.setMode).not.toHaveBeenCalled();
    expect(view.setSelectedId).not.toHaveBeenCalled();
    expect(view.setReloadKey).not.toHaveBeenCalled();
    expect(view.invalidateDocumentDashboards).not.toHaveBeenCalled();
    if (kind === "draft") {
      expect(view.setSaveError.mock.calls).toEqual([[null], ["Save failed (409)."]]);
      expect(view.setSaving.mock.calls).toEqual([[true], [false]]);
      expect(view.showErrorToast).not.toHaveBeenCalled();
    } else {
      expect(view.showErrorToast).toHaveBeenCalledWith("Property update failed", { description: "Property update failed (409)." });
      expect(view.setSaveError).not.toHaveBeenCalled();
      expect(view.setSaving).not.toHaveBeenCalled();
    }
  });

  it("does not issue a property mutation with no selected detail", async () => {
    const fetcher = vi.fn();
    vi.stubGlobal("fetch", fetcher);
    const view = await writer(null);
    await view.property({ set: { tags: [] } });
    expect(fetcher).not.toHaveBeenCalled();
    expect(view.setReloadKey).not.toHaveBeenCalled();
  });
});

describe("browser tree before and after extraction", () => {
  it("preserves open folders, selection, pinned markup and memoized root and recursive dispatch", async () => {
    const Tree = await browserTree();
    const onSelect = vi.fn();
    const props: Parameters<typeof Tree.type>[0] = { nodes: [
      { type: "folder", path: "notes", name: "Notes", children: [
        { type: "document", path: "notes/a.md", name: "a.md", title: "Alpha", documentId: "a" },
        { type: "document", path: "notes/missing.md", name: "missing.md" }
      ] }
    ], selectedId: "a", pinned: new Set(["a"]), onSelect };
    const html = renderToStaticMarkup(<Tree {...props} />);
    expect(html).toContain('<details open="" class="group">');
    expect(html).toContain("Alpha");
    expect(html).toContain("missing.md");
    expect(html).toContain("bg-secondary text-secondary-foreground");
    expect(html).toContain('aria-label="Pinned"');
    type Element = { type: unknown; key: string | null; props: { children?: Element | Element[]; onClick?: () => void } };
    const root = Tree.type(props) as unknown as Element;
    const folder = (root.props.children as Element[])[0]!;
    const children = (folder.props.children as Element).props.children as Element[];
    const nested = children[1]!.props.children as Element;
    expect(nested.type).toBe(Tree.type);
    expect(folder.key).toBe("notes");
    const files = (Tree.type((nested as unknown as { props: typeof props }).props) as unknown as Element).props.children as Element[];
    expect(files.map((file) => file.key)).toEqual(["notes/a.md", "notes/missing.md"]);
    (files[0]!.props.children as Element).props.onClick!();
    (files[1]!.props.children as Element).props.onClick!();
    expect(onSelect.mock.calls).toEqual([["a"]]);
  });

  it("renders an empty tree and empty folders without adding requests or buttons", async () => {
    const Tree = await browserTree();
    expect(renderToStaticMarkup(<Tree nodes={[]} pinned={new Set()} onSelect={() => {}} />)).toBe('<ul class="space-y-0.5"></ul>');
    const html = renderToStaticMarkup(<Tree nodes={[{ type: "folder", name: "Empty", path: "empty" }]} pinned={new Set()} onSelect={() => {}} />);
    expect(html).toContain("Empty");
    expect(html).not.toContain("<button");
  });
});


describe("document heading hash navigation", () => {
  it.each([null, { content: "previous document", headings: [] }])("waits for the current reader's committed outline", (renderedOutline) => {
    const scrollIntoView = vi.fn();
    const getElementById = vi.fn(() => ({ scrollIntoView }));
    const replaceState = vi.fn();
    browserEffect("[detail, detailLoading, renderedOutline]", {
      detail, detailLoading: false, renderedOutline, scrollToDocumentHeading, document: { getElementById },
      window: { location: { hash: "#setup", pathname: "/documents", search: "?path=note" }, history: { replaceState } }
    })();
    expect(getElementById).not.toHaveBeenCalled();
    expect(scrollIntoView).not.toHaveBeenCalled();
    expect(replaceState).not.toHaveBeenCalled();
  });

  it("reveals an anchor's collapsed callout before scrolling and consuming the hash", () => {
    let open = false;
    const parentElement = {
      tagName: "DETAILS", parentElement: null,
      hasAttribute: (name: string) => name === "open" && open,
      setAttribute: (name: string) => { if (name === "open") open = true; }
    };
    const scrollIntoView = vi.fn(() => { expect(open).toBe(true); });
    const replaceState = vi.fn(() => { expect(open).toBe(true); });
    browserEffect("[detail, detailLoading, renderedOutline]", {
      detail, detailLoading: false, renderedOutline: { content: detail.content, headings: [] }, scrollToDocumentHeading,
      document: { getElementById: () => ({ parentElement, scrollIntoView }) },
      window: { location: { hash: "#hidden", pathname: "/documents", search: "?path=note" }, history: { replaceState } }
    })();
    expect(scrollIntoView).toHaveBeenCalledWith({ behavior: "smooth", block: "start" });
    expect(replaceState).toHaveBeenCalledWith(null, "", "/documents?path=note");
  });

  it.each([
    ["#caf%C3%A9", "café"],
    ["#%E8%AE%BE%E7%BD%AE", "设置"],
    ["#setup-steps", "setup-steps"],
    ["#café", "café"],
    ["#setup%2Dsteps", "setup-steps"],
    ["#bad%escape", "bad%escape"],
    ["#%E0%A4%A", "%E0%A4%A"],
    ["#literal%2520", "literal%20"]
  ])("resolves %s to its DOM id without throwing", (hash, id) => {
    const scrollIntoView = vi.fn();
    const getElementById = vi.fn((candidate: string) => candidate === id ? { scrollIntoView } : null);
    const replaceState = vi.fn();
    const effect = browserEffect("[detail, detailLoading, renderedOutline]", {
      detail, detailLoading: false, renderedOutline: { content: detail.content, headings: [] }, scrollToDocumentHeading, document: { getElementById },
      window: { location: { hash, pathname: "/documents", search: "?path=note" }, history: { replaceState } }
    });
    expect(() => effect()).not.toThrow();
    expect(getElementById).toHaveBeenCalledWith(id);
    expect(scrollIntoView).toHaveBeenCalledWith({ behavior: "smooth", block: "start" });
    expect(replaceState).toHaveBeenCalledWith(null, "", "/documents?path=note");
  });

  it.each([
    [null, false, "#setup"], [detail, true, "#setup"], [detail, false, ""], [detail, false, "#missing"]
  ])("does not consume an anchor before its target exists", (currentDetail, detailLoading, hash) => {
    const getElementById = vi.fn(() => null);
    const replaceState = vi.fn();
    browserEffect("[detail, detailLoading, renderedOutline]", {
      detail: currentDetail, detailLoading, renderedOutline: currentDetail && { content: currentDetail.content, headings: [] }, scrollToDocumentHeading, document: { getElementById },
      window: { location: { hash }, history: { replaceState } }
    })();
    expect(replaceState).not.toHaveBeenCalled();
  });
});
