import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const source = () => readFileSync(new URL("../app/app/documents/documents-browser.tsx", import.meta.url), "utf8");
const pageClientSource = () => readFileSync(new URL("../app/app/documents/page-client.tsx", import.meta.url), "utf8");

describe("DocumentsBrowser source contracts", () => {
  it("aborts superseded search requests so stale results cannot replace a newer query", () => {
    const text = source();

    expect(text).toContain("const controller = new AbortController();");
    expect(text).toContain("signal: controller.signal");
    expect(text).toContain("controller.abort();");
    expect(text).toContain("if (!cancelled) setHits(data.hits);");
  });

  it("encodes selected document ids before using them as graph focus query params", () => {
    expect(source()).toContain("focusDocumentId=${encodeURIComponent(selectedId)}");
    expect(pageClientSource()).toContain("focusDocumentId=${encodeURIComponent(initialSelectedId)}");
  });

  it("owns ⌘K via a capture-phase listener that stops propagation, so the global topbar palette does not also open", () => {
    const text = source();
    // Capture phase (3rd arg `true`) fires ahead of the topbar palette's bubble-phase document
    // listener; stopImmediatePropagation then prevents that listener from seeing the event — so a
    // single ⌘K opens ONLY the reader quick-switcher on this page (no dual stacked palettes).
    expect(text).toContain('window.addEventListener("keydown", onKeyDown, true)');
    expect(text).toContain('window.removeEventListener("keydown", onKeyDown, true)');
    expect(text).toContain("event.stopImmediatePropagation();");
  });

  it("seeds tag navigation with the exact tag: facet (not a free-text over-match)", () => {
    const text = source();
    // ?tag= navigation and the Properties-card tag chips both seed the precise facet.
    expect(text).toContain('setQuery(`tag:"${initialTag}"`)');
    expect(text).toContain('onOpenTag={(tag) => setQuery(`tag:"${tag}"`)}');
  });

  it("mirrors every ?path= navigation, including unresolved paths that clear the stale selection", () => {
    const text = source();
    expect(pageClientSource()).toContain("initialPath={path}");
    expect(text).toContain("initialPath?: string;");
    expect(text).toContain("if (initialPath !== undefined) setSelectedId(initialSelectedId);");
    expect(text).toContain("[initialPath, initialSelectedId]");
  });

  it("wires the structured Properties editor to a server-side frontmatter round-trip save", () => {
    const text = source();
    expect(text).toContain('import type { FrontmatterEdit } from "./document-write-controller"');
    const tree = readFileSync(new URL("../app/app/documents/document-tree-view.tsx", import.meta.url), "utf8");
    expect(tree).toContain('import type { DocumentTreeNode } from "@serai/core"');
    expect(text).not.toContain('import { updateObsidianFrontmatter');
    // The Properties card is editable for writable docs and emits structured edits...
    expect(text).toContain("editable={canEditSelected}");
    expect(text).toContain("onChangeTags={(tags) => void savePropertyEdit({ set: { tags } })}");
    expect(text).toContain("onRemoveProperty={(key) => void savePropertyEdit({ remove: [key] })}");
    // ...which POSTs the structured edit so the server can rebuild frontmatter and save a revision.
    const controller = readFileSync(new URL("../app/app/documents/document-write-controller.ts", import.meta.url), "utf8");
    expect(controller).toContain("frontmatterEdit: edit");
    expect(controller).toContain("parentRevisionId: detail.revision.id");
  });

  it("persists personal pins to localStorage and leads the quick-switcher with them", () => {
    const text = source();
    // Pins load from + write to localStorage under the per-(workspace,project) key.
    expect(text).toContain("readPins(window.localStorage.getItem(pinsKey))");
    expect(text).toContain("window.localStorage.setItem(pinsKey, serializePins(next))");
    expect(text).toContain("togglePin(current, documentId)");
    // Pinned ids (then recents) float to the top of the quick-switcher.
    expect(text).toContain("leadIds={leadIds}");
  });

  it("records opened documents into persisted recents that lead the quick-switcher after pins", () => {
    const text = source();
    expect(text).toContain("readRecents(window.localStorage.getItem(recentsKey))");
    expect(text).toContain("pushRecent(current, selectedId)");
    expect(text).toContain("window.localStorage.setItem(recentsKey, serializeRecents(next))");
    // Lead order is pins first, then recents.
    expect(text).toContain("[...pinnedIds, ...recentIds]");
  });

  it("builds the Outline from the headings the reader reports", () => {
    const text = source();
    const reader = readFileSync(new URL("../components/ui-bits/markdown-document.tsx", import.meta.url), "utf8");
    // The reader hands its headings on after React has committed the render that parsed them...
    expect(reader).toContain("parsed.current = { content, headings };");
    expect(reader).toContain("if (onOutline && parsed.current) onOutline(parsed.current);");
    expect(reader).toContain("}, [content, onOutline]);");
    // ...the page keeps the latest report from the read-mode reader (the edit preview sends none)...
    expect(text).toContain("const [renderedOutline, setRenderedOutline] = useState<RenderedOutline | null>(null);");
    expect(text).toContain("unresolvedPaths={unresolvedPaths} onOutline={setRenderedOutline} />");
    expect(text).toContain("<MarkdownDocument content={deferredDraftContent} />");
    // ...and lists it once it matches the open document; the page itself never scans for headings.
    expect(text).toContain("outlineHeadings(detail.content, renderedOutline)");
    expect(text).toContain("[detail, renderedOutline]");
    expect(text).not.toContain("extractHeadings");
    expect(text).toContain("<DocumentOutline headings={headings} />");
  });

  it("lazy-loads the local graph so React Flow stays out of the initial reader chunk", () => {
    const text = source();
    expect(text).toContain("const LazyLocalGraphCard = dynamic(");
    expect(text).toContain('import("../../../components/ui-bits/local-graph-card")');
    expect(text).not.toContain('import { LocalGraphCard } from "../../../components/ui-bits/local-graph-card"');
    expect(text).toContain("showLocalGraph ? (");
    expect(text).toContain("LocalGraphRevealCard onReveal");
  });

  it("surfaces document gardener recommendations from the dashboard", () => {
    const text = source();
    expect(text).toContain('import { DocumentGardenerCard } from "./document-gardener-card"');
    const gardener = readFileSync(new URL("../app/app/documents/document-gardener-card.tsx", import.meta.url), "utf8");
    expect(gardener).toContain("function DocumentGardenerCard");
    expect(gardener).toContain("dashboard.gardener");
    expect(text).toContain("<DocumentGardenerCard dashboard={dashboard} onOpenDocument={(id) => setSelectedId(id)} />");
  });

  it("caches loaded document detail and invalidates the touched document after saves", () => {
    const text = source();
    expect(text).toContain("createDocumentDetailController()");
    expect(text.match(/invalidateDetail: \(id\) => detailController.invalidate\(detailCacheKey\(id\)\)/g)).toHaveLength(2);
    const detail = readFileSync(new URL("../app/app/documents/document-detail-controller.ts", import.meta.url), "utf8");
    const write = readFileSync(new URL("../app/app/documents/document-write-controller.ts", import.meta.url), "utf8");
    expect(detail).toContain("const DETAIL_CACHE_MAX = 50;");
    expect(detail).toContain("cache.get(cacheKey)");
    expect(detail).toContain("cache.set(cacheKey, detail)");
    expect(detail).toContain("cache.delete(cacheKey)");
    expect(write).toContain("effects.invalidateDetail(saved.document.id)");
    expect(write).toContain("effects.invalidateDetail(detail.document.id)");
  });
});
