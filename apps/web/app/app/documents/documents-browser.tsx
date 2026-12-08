"use client";

import dynamic from "next/dynamic";
import { useCallback, useDeferredValue, useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { useQueryClient } from "@tanstack/react-query";
import { Eye, FilePlus2, Network, Pencil, Save, Search, Star, X } from "lucide-react";

// The structured frontmatter edit the Properties card emits; applied SERVER-SIDE (the YAML round-trip
// lives in the DAO, never the client bundle, which must not pull @serai/core's Node-only barrel).
import type { FrontmatterEdit } from "./document-write-controller";
import type { DocumentDetail, DocumentSearchHit, DocumentsDashboard } from "../../../lib/dao/documents";
import { Card, CardContent, CardHeader, CardTitle } from "../../../components/ui/card";
import { ScrollArea } from "../../../components/ui/scroll-area";
import { StatusPill } from "../../../components/ui-bits/status-pill";
import { OutgoingLinksCard, UnresolvedLinksCard } from "../../../components/ui-bits/document-links-cards";
import { PropertiesCard } from "../../../components/ui-bits/properties-card";
import { showErrorToast } from "../../../components/ui-bits/lazy-toast";
import { ProvenanceCard } from "../../../components/ui-bits/provenance-card";
import { BacklinksCard } from "../../../components/ui-bits/backlinks-card";
import { DocInfoStrip } from "../../../components/ui-bits/doc-info-strip";
import { DocumentOutline } from "../../../components/ui-bits/document-outline";
import { PathBreadcrumb } from "../../../components/ui-bits/path-breadcrumb";
import { useHubScope } from "../../../components/app-shell/hub-scope-context";
import { documentReadingStats, normalizeWikiPath, outlineHeadings, type RenderedOutline } from "../../../lib/markdown-utils";
import { scrollToDocumentHeading } from "../../../lib/document-heading-navigation";
import { pinsStorageKey, readPins, serializePins, togglePin } from "../../../lib/document-pins";
import { pushRecent, readRecents, recentsStorageKey, serializeRecents } from "../../../lib/document-recents";
import { hubKeys, type DashboardDomain } from "../../../lib/query/keys";
import { cn } from "../../../lib/utils";
import { DocumentGardenerCard } from "./document-gardener-card";
import { createDocumentDetailController } from "./document-detail-controller";
import { createDocumentWriteController } from "./document-write-controller";
import { DocumentTreeView } from "./document-tree-view";

const LazyLocalGraphCard = dynamic(
  () => import("../../../components/ui-bits/local-graph-card").then((mod) => mod.LocalGraphCard),
  {
    ssr: false,
    loading: () => <LocalGraphRevealCard loading />
  }
);
const MarkdownDocument = dynamic(
  () => import("../../../components/ui-bits/markdown-document").then((mod) => mod.MarkdownDocument),
  {
    ssr: false,
    loading: () => <p className="text-sm text-muted-foreground">Rendering…</p>
  }
);
const CommandPalette = dynamic(
  () => import("../../../components/ui-bits/command-palette").then((mod) => mod.CommandPalette),
  { ssr: false }
);
const DOCUMENT_WRITE_DOMAINS: DashboardDomain[] = ["documents", "documents-graph", "documents-tags", "knowledge"];

function LocalGraphRevealCard({
  loading = false,
  onReveal
}: {
  loading?: boolean;
  onReveal?: () => void;
}) {
  return (
    <Card>
      <CardHeader className="flex flex-row items-center justify-between gap-2 py-3">
        <CardTitle className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
          Local graph
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-3 px-4 py-4 text-sm text-muted-foreground">
        <div className="flex items-center gap-2">
          <Network className="h-4 w-4" />
          <span>{loading ? "Loading graph..." : "Graph is available for this document."}</span>
        </div>
        {!loading && onReveal && (
          <button
            type="button"
            onClick={onReveal}
            className="inline-flex items-center gap-1.5 rounded-md border border-border bg-background px-2.5 py-1.5 text-xs font-medium text-foreground hover:bg-muted"
          >
            <Network className="h-3.5 w-3.5" />
            Show graph
          </button>
        )}
      </CardContent>
    </Card>
  );
}

export function DocumentsBrowser({
  dashboard,
  initialSelectedId,
  initialPath,
  initialTag
}: {
  dashboard: DocumentsDashboard;
  initialSelectedId?: string;
  initialPath?: string;
  // A #tag / tag-index navigation (`?tag=`) seeds the search box with the precise `tag:"…"` facet so
  // only notes actually tagged that value surface (no free-text over-match).
  initialTag?: string;
}) {
  const [selectedId, setSelectedId] = useState<string | undefined>(initialSelectedId);
  const [detail, setDetail] = useState<DocumentDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const detailController = useMemo(() => createDocumentDetailController(), []);
  const writeController = useMemo(() => createDocumentWriteController(), []);
  const [reloadKey, setReloadKey] = useState(0);
  const [query, setQuery] = useState(initialTag ? `tag:"${initialTag}"` : "");
  const [hits, setHits] = useState<DocumentSearchHit[]>([]);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [paletteActivated, setPaletteActivated] = useState(false);
  // Personal document pins ("favorites"), per-(workspace, project), persisted in localStorage so each
  // viewer keeps their own set with no backend/schema change. Pinned docs lead the quick-switcher.
  const [pinnedIds, setPinnedIds] = useState<string[]>([]);
  const pinsKey = useMemo(
    () => pinsStorageKey(dashboard.workspaceId, dashboard.projectId),
    [dashboard.workspaceId, dashboard.projectId]
  );
  useEffect(() => {
    if (typeof window === "undefined") return;
    setPinnedIds(readPins(window.localStorage.getItem(pinsKey)));
  }, [pinsKey]);
  const pinnedSet = useMemo(() => new Set(pinnedIds), [pinnedIds]);

  // Recently-opened documents, persisted per-(workspace, project) so the quick-switcher leads with
  // them (after pins), Obsidian-style. Recorded whenever a document becomes the selection.
  const [recentIds, setRecentIds] = useState<string[]>([]);
  const recentsKey = useMemo(
    () => recentsStorageKey(dashboard.workspaceId, dashboard.projectId),
    [dashboard.workspaceId, dashboard.projectId]
  );
  useEffect(() => {
    if (typeof window === "undefined") return;
    setRecentIds(readRecents(window.localStorage.getItem(recentsKey)));
  }, [recentsKey]);
  // Pinned first, then recents — the ordered lead list for the quick-switcher (rankDocuments dedupes).
  const leadIds = useMemo(() => [...pinnedIds, ...recentIds], [pinnedIds, recentIds]);
  // Stable projection for the palette so command-palette's rankDocuments memo only re-runs when
  // the document set changes — not on every DocumentsBrowser render (search/save/detail churn).
  const paletteDocuments = useMemo(
    () => dashboard.documents.map((document) => ({
      id: document.id,
      path: document.path,
      title: document.title,
      kind: document.kind,
      updatedAt: document.updatedAt
    })),
    [dashboard.documents]
  );

  const router = useRouter();
  const queryClient = useQueryClient();
  const scope = useHubScope();
  const dashboardScope = useMemo(
    () => ({ workspaceId: scope.workspaceId ?? "", projectId: scope.projectId }),
    [scope.workspaceId, scope.projectId]
  );
  const invalidateDocumentDashboards = useCallback(() => {
    if (!dashboardScope.workspaceId) return;
    for (const domain of DOCUMENT_WRITE_DOMAINS) {
      void queryClient.invalidateQueries({ queryKey: hubKeys.dashboard(dashboardScope, domain) });
    }
  }, [dashboardScope, queryClient]);
  const [mode, setMode] = useState<"read" | "edit">("read");
  const [draft, setDraft] = useState<{ documentId?: string; parentRevisionId?: string; path: string; title: string; content: string }>({
    path: "",
    title: "",
    content: ""
  });
  const [showPreview, setShowPreview] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [showLocalGraph, setShowLocalGraph] = useState(false);
  // Defer the previewed content off the keystroke stream so the full markdown pipeline (gfm +
  // embeds + wikilinks + tags + callouts + sanitize) doesn't re-parse synchronously on every
  // character; the textarea stays at the latest text and the preview catches up a frame later.
  const deferredDraftContent = useDeferredValue(draft.content);

  const scopeParams = useMemo(() => {
    const params = new URLSearchParams();
    if (dashboard.workspaceId) params.set("workspaceId", dashboard.workspaceId);
    if (dashboard.projectId) params.set("projectId", dashboard.projectId);
    return params.toString();
  }, [dashboard.workspaceId, dashboard.projectId]);
  // CommandPalette treats a changed search function as a changed result source. Keep this callback
  // stable across unrelated browser renders so completed remote hits and cmdk selection survive.
  const searchDocuments = useCallback(async (term: string) => {
    const response = await fetch(`/api/documents/search?${scopeParams}&q=${encodeURIComponent(term)}`);
    if (!response.ok) return [];
    const data = (await response.json()) as { hits: DocumentSearchHit[] };
    return data.hits.map((hit) => ({ documentId: hit.documentId, title: hit.title, path: hit.path }));
  }, [scopeParams]);
  const detailCacheKey = useCallback((documentId: string) => `${scopeParams}|${documentId}`, [scopeParams]);

  const loadDetail = useCallback(
    async (documentId: string, signal?: AbortSignal) => {
      await detailController.load({ documentId, scopeParams, cacheKey: detailCacheKey(documentId), signal,
        state: { setDetail, setError: setDetailError, setLoading: setDetailLoading } });
    },
    [detailCacheKey, detailController, scopeParams]
  );

  // Single source of truth for loading the reader: any selection change OR a post-save reloadKey
  // bump re-runs this, and the AbortController cancels a prior in-flight fetch so a slow earlier
  // response can never overwrite a newer selection.
  useEffect(() => {
    if (!selectedId) {
      setDetail(null);
      return;
    }
    const controller = new AbortController();
    void loadDetail(selectedId, controller.signal);
    return () => controller.abort();
  }, [selectedId, reloadKey, loadDetail]);

  // Debounced audience-gated search feeding the result dropdown.
  useEffect(() => {
    if (!query.trim()) {
      setHits([]);
      return;
    }
    const controller = new AbortController();
    let cancelled = false;
    const handle = setTimeout(async () => {
      try {
        const response = await fetch(`/api/documents/search?${scopeParams}&q=${encodeURIComponent(query)}&maxItems=8`, {
          signal: controller.signal
        });
        if (!response.ok) {
          if (!cancelled) setHits([]);
          return;
        }
        const data = (await response.json()) as { hits: DocumentSearchHit[] };
        if (!cancelled) setHits(data.hits);
      } catch (error) {
        if (controller.signal.aborted || (error as Error).name === "AbortError") return;
        if (!cancelled) setHits([]);
      }
    }, 200);
    return () => {
      cancelled = true;
      controller.abort();
      clearTimeout(handle);
    };
  }, [query, scopeParams]);

  // A `?tag=` navigation (inline #tag link or the tag index) re-seeds the search box with the exact
  // tag: facet. Keyed on initialTag so each tag click (a fresh server render) re-applies it.
  useEffect(() => {
    if (initialTag) setQuery(`tag:"${initialTag}"`);
  }, [initialTag]);

  // A [[wikilink]] / search navigation changes ?path= -> a new initialSelectedId prop. A soft
  // navigation does NOT remount this client component, so without this the reader would stay on the
  // previously-selected doc. Mirror every incoming ?path= navigation into the selection: a resolved
  // path selects its document, while an unknown/forbidden path clears the reader. Tree/search/palette
  // picks set selectedId directly and leave the URL path prop unchanged, so this never fights manual
  // selection.
  useEffect(() => {
    if (initialPath !== undefined) setSelectedId(initialSelectedId);
  }, [initialPath, initialSelectedId]);

  // Record each opened document into recents (most-recent-first, persisted). Fires for every
  // selection source — tree, search, palette, wikilink — since they all set selectedId.
  useEffect(() => {
    if (!selectedId || typeof window === "undefined") return;
    setRecentIds((current) => {
      const next = pushRecent(current, selectedId);
      window.localStorage.setItem(recentsKey, serializeRecents(next));
      return next;
    });
  }, [selectedId, recentsKey]);

  const [renderedOutline, setRenderedOutline] = useState<RenderedOutline | null>(null);

  // After the requested document renders, scroll to a heading anchor carried in the URL hash
  // (a [[doc#heading]] link is `/documents?path=doc#heading-slug`; the slug matches the rendered
  // heading id). The hash is consumed once (replaceState) so a later tree/search pick doesn't
  // re-trigger a stale scroll. The lazy reader reports its outline after committing headings;
  // retry then if detail arrived before the reader. A missing anchor is a no-op.
  useEffect(() => {
    if (!detail || detailLoading || renderedOutline?.content !== detail.content || typeof window === "undefined") return;
    let hash = window.location.hash.replace(/^#/, "");
    if (!hash) return;
    // location.hash is URL-encoded, while rendered heading ids retain Unicode. Decode once;
    // malformed escapes can still be literal ids and must not break document navigation.
    try { hash = decodeURIComponent(hash); } catch { /* Keep the original fragment. */ }
    const target = document.getElementById(hash);
    if (!target) return;
    scrollToDocumentHeading(target);
    window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}`);
  }, [detail, detailLoading, renderedOutline]);

  // Cmd/Ctrl-K toggles the quick-switcher / command palette. The palette component is controlled and
  // adds no global listener of its own, so the owner (this browser) wires the hotkey.
  //
  // This page ALSO renders the global TopbarCommandPalette, which registers its own ⌘K listener on
  // `document` (bubble phase). To stop a single ⌘K from opening BOTH palettes stacked, we own the key
  // here: register on `window` in the CAPTURE phase (which fires ahead of any bubble-phase listener)
  // and stopImmediatePropagation so the topbar's listener never sees the event on this page. Every
  // other /app page lacks this listener, so the topbar palette keeps working there.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        event.stopImmediatePropagation();
        setPaletteActivated(true);
        setPaletteOpen((open) => !open);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, []);

  // Outline headings + reading stats derived client-side from the loaded content. The reader reports
  // the headings it rendered, ids included, and the Outline lists those, so every jump has a target;
  // a text scan of the content stands in until the reader has rendered this document.
  const headings = useMemo(() => (detail ? outlineHeadings(detail.content, renderedOutline) : []), [detail, renderedOutline]);
  const readingStats = useMemo(() => (detail ? documentReadingStats(detail.content) : null), [detail]);
  // The viewer's dangling wikilink targets (normalized) so the reader can style them inline. Same
  // audience-gated set the UnresolvedLinks card shows — no new existence info is exposed.
  const unresolvedPaths = useMemo(
    () => new Set((detail?.unresolvedLinks ?? []).map((link) => normalizeWikiPath(link.toPath))),
    [detail]
  );

  const togglePinned = useCallback(
    (documentId: string) => {
      setPinnedIds((current) => {
        const next = togglePin(current, documentId);
        if (typeof window !== "undefined") window.localStorage.setItem(pinsKey, serializePins(next));
        return next;
      });
    },
    [pinsKey]
  );

  const startNew = useCallback(() => {
    setSelectedId(undefined);
    setDraft({ path: "", title: "", content: "" });
    setShowPreview(false);
    setSaveError(null);
    setMode("edit");
  }, []);

  const selectedSummary = selectedId ? dashboard.documents.find((document) => document.id === selectedId) : undefined;
  const sourceManaged = detail?.sourceManaged ?? selectedSummary?.sourceManaged;
  const canEditSelected = dashboard.viewerCanWrite && !sourceManaged;

  const startEdit = useCallback(() => {
    if (!detail || sourceManaged) return;
    setDraft({
      documentId: detail.document.id,
      parentRevisionId: detail.revision.id,
      path: detail.document.path,
      title: detail.document.title,
      content: detail.content
    });
    setShowPreview(false);
    setSaveError(null);
    setMode("edit");
  }, [detail, sourceManaged]);

  const cancelEdit = useCallback(() => {
    setMode("read");
    setSaveError(null);
  }, []);

  const saveDraft = useCallback(async () => {
    setSaving(true);
    setSaveError(null);
    try {
      await writeController.saveDraft({
        scopeParams, workspaceId: dashboard.workspaceId, projectId: dashboard.projectId, draft,
        effects: {
          invalidateDetail: (id) => detailController.invalidate(detailCacheKey(id)),
          readMode: () => setMode("read"),
          select: setSelectedId,
          reload: () => setReloadKey((key) => key + 1),
          invalidateDashboards: invalidateDocumentDashboards
        }
      });
    } catch (error) {
      setSaveError((error as Error).message);
    } finally {
      setSaving(false);
    }
  }, [scopeParams, dashboard.workspaceId, dashboard.projectId, draft, detailCacheKey, detailController, writeController, invalidateDocumentDashboards]);

  // Structured frontmatter edit from the Properties card (read mode): POST the structured edit and
  // let the server apply the YAML round-trip (updateObsidianFrontmatter) against the current content,
  // then reload. The round-trip stays server-side so this client bundle never imports core's Node
  // barrel. Guarded to writable, non-source-managed docs (the card hides edit affordances otherwise).
  const savePropertyEdit = useCallback(
    async (edit: FrontmatterEdit) => {
      if (!detail) return;
      try {
        await writeController.savePropertyEdit({
          scopeParams, workspaceId: dashboard.workspaceId, projectId: dashboard.projectId, detail, edit,
          effects: {
            invalidateDetail: (id) => detailController.invalidate(detailCacheKey(id)),
            reload: () => setReloadKey((key) => key + 1),
            invalidateDashboards: invalidateDocumentDashboards
          }
        });
      } catch (error) {
        // Leave the current detail in place; the next edit re-reads fresh state.
        void showErrorToast("Property update failed", {
          description: error instanceof Error ? error.message : "Could not save the frontmatter change."
        });
      }
    },
    [detail, scopeParams, dashboard.workspaceId, dashboard.projectId, detailCacheKey, detailController, writeController, invalidateDocumentDashboards]
  );

  const provenance = detail?.provenance ?? (selectedId ? dashboard.provenance[selectedId] : undefined);

  // Command-palette actions (the "> " mode). Only surfaces actions the viewer can actually perform;
  // the quick-switcher (bare query) ranges over the gated dashboard.documents passed below.
  const paletteCommands = useMemo(() => {
    const commands: Array<{ id: string; label: string; hint?: string; keywords?: string; run: () => void }> = [];
    if (dashboard.viewerCanWrite) {
      commands.push({ id: "new", label: "New document", keywords: "create add note", run: () => startNew() });
    }
    if (canEditSelected && detail) {
      commands.push({ id: "edit", label: "Edit this document", keywords: "modify update", run: () => startEdit() });
    }
    commands.push({
      id: "graph",
      label: "Open graph view",
      keywords: "links network map",
      run: () => router.push(selectedId ? `/documents/graph?focusDocumentId=${encodeURIComponent(selectedId)}` : "/documents/graph")
    });
    return commands;
  }, [dashboard.viewerCanWrite, canEditSelected, detail, startNew, startEdit, router, selectedId]);

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-card shadow px-3 py-2">
        <div className="relative w-full max-w-sm">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
          <input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Search documents - try tag:runbook kind:markdown author:codex"
            className="w-full rounded-md border border-border bg-background py-1.5 pl-8 pr-2 text-sm outline-none focus:ring-1 focus:ring-ring"
          />
          {hits.length > 0 && (
            <div className="absolute z-20 mt-1 max-h-72 w-full overflow-auto rounded-md border border-border bg-popover shadow-md">
              {hits.map((hit) => (
                <button
                  key={hit.documentId}
                  type="button"
                  onClick={() => {
                    setSelectedId(hit.documentId);
                    setQuery("");
                    setHits([]);
                  }}
                  className="block w-full px-3 py-2 text-left hover:bg-muted"
                >
                  <div className="truncate text-sm font-medium text-foreground">{hit.title}</div>
                  <div className="truncate text-[11px] text-muted-foreground">{hit.path}</div>
                </button>
              ))}
            </div>
          )}
        </div>
        <div className="flex items-center gap-2">
          {dashboard.viewerCanWrite && (
            <button
              type="button"
              onClick={startNew}
              className="inline-flex items-center gap-1 rounded-md border border-border bg-background px-2 py-1 text-xs font-medium hover:bg-muted"
            >
              <FilePlus2 className="h-3.5 w-3.5" /> New
            </button>
          )}
          <StatusPill tone={dashboard.source === "supabase" ? "live" : "neutral"} withDot>
            {dashboard.source === "supabase" ? "live" : "demo"}
          </StatusPill>
        </div>
      </div>

      <div className="grid gap-3 xl:grid-cols-[260px_minmax(0,1fr)_300px]">
        <Card className="overflow-hidden">
          <CardHeader className="border-b border-border py-3">
            <CardTitle className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
              Library · {dashboard.documents.length}
            </CardTitle>
          </CardHeader>
          <CardContent className="p-2">
            <ScrollArea className="h-[40vh] pr-1 xl:h-[60vh]">
              <DocumentTreeView nodes={dashboard.tree} selectedId={selectedId} pinned={pinnedSet} onSelect={setSelectedId} />
            </ScrollArea>
          </CardContent>
        </Card>

        <Card className="overflow-hidden">
          <CardContent className="p-0">
            <ScrollArea className="h-[55vh] xl:h-[60vh]">
              <div className="px-6 py-5">
                {mode === "edit" ? (
                  <div className="space-y-3">
                    <div className="flex items-center justify-between gap-2">
                      <div className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                        {draft.documentId ? "Edit document" : "New document"}
                      </div>
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => setShowPreview((value) => !value)}
                          className="inline-flex items-center gap-1 rounded-md border border-border bg-background px-2 py-1 text-xs hover:bg-muted"
                        >
                          <Eye className="h-3.5 w-3.5" /> {showPreview ? "Write" : "Preview"}
                        </button>
                        <button
                          type="button"
                          onClick={cancelEdit}
                          className="inline-flex items-center gap-1 rounded-md border border-border bg-background px-2 py-1 text-xs hover:bg-muted"
                        >
                          <X className="h-3.5 w-3.5" /> Cancel
                        </button>
                        <button
                          type="button"
                          disabled={saving || !draft.content.trim() || (!draft.documentId && !draft.path.trim())}
                          onClick={() => void saveDraft()}
                          className="inline-flex items-center gap-1 rounded-md bg-primary px-2 py-1 text-xs font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50"
                        >
                          <Save className="h-3.5 w-3.5" /> {saving ? "Saving…" : "Save"}
                        </button>
                      </div>
                    </div>
                    {!draft.documentId && (
                      <input
                        value={draft.path}
                        onChange={(event) => setDraft((current) => ({ ...current, path: event.target.value }))}
                        placeholder="path/to/note.md"
                        className="w-full rounded-md border border-border bg-background px-2 py-1.5 font-mono text-xs outline-none focus:ring-1 focus:ring-ring"
                      />
                    )}
                    <input
                      value={draft.title}
                      onChange={(event) => setDraft((current) => ({ ...current, title: event.target.value }))}
                      placeholder="Title (optional)"
                      className="w-full rounded-md border border-border bg-background px-2 py-1.5 text-sm outline-none focus:ring-1 focus:ring-ring"
                    />
                    {saveError && <p className="text-sm text-rose-600 dark:text-rose-400">{saveError}</p>}
                    {showPreview ? (
                      <div className="rounded-md border border-border p-3">
                        <MarkdownDocument content={deferredDraftContent} />
                      </div>
                    ) : (
                      <textarea
                        value={draft.content}
                        onChange={(event) => setDraft((current) => ({ ...current, content: event.target.value }))}
                        spellCheck={false}
                        rows={20}
                        placeholder={"# Title\n\nWrite markdown. [[wikilinks]] link to other documents."}
                        className="min-h-[50vh] w-full rounded-md border border-border bg-background px-3 py-2 font-mono text-[13px] leading-6 outline-none focus:ring-1 focus:ring-ring"
                      />
                    )}
                  </div>
                ) : (
                  <>
                    {!selectedId && (
                      <p className="text-sm text-muted-foreground">
                        {dashboard.documents.length === 0
                          ? dashboard.viewerCanWrite
                            ? "No documents yet — create one with New."
                            : "No documents are visible to you in this project yet."
                          : "Select a document to read it."}
                      </p>
                    )}
                    {selectedId && detailLoading && <p className="text-sm text-muted-foreground">Loading…</p>}
                    {selectedId && detailError && (
                      <p className="text-sm text-rose-600 dark:text-rose-400">{detailError}</p>
                    )}
                    {detail && !detailLoading && (
                      <>
                        <div className="mb-4 flex items-start justify-between gap-2 border-b border-border pb-3">
                          <div className="min-w-0 space-y-1.5">
                            <h2 className="text-lg font-semibold text-foreground">{detail.document.title}</h2>
                            <PathBreadcrumb path={detail.document.path} onOpenFolder={(prefix) => setQuery(`path:${prefix}`)} />
                            {readingStats && (
                              <DocInfoStrip stats={readingStats} headingCount={headings.length} linkCount={detail.outgoingLinks.length} />
                            )}
                          </div>
                          <div className="flex shrink-0 items-center gap-1.5">
                            {sourceManaged && <StatusPill tone="external">obsidian</StatusPill>}
                            <button
                              type="button"
                              onClick={() => togglePinned(detail.document.id)}
                              aria-pressed={pinnedSet.has(detail.document.id)}
                              title={pinnedSet.has(detail.document.id) ? "Unpin from favorites" : "Pin to favorites"}
                              className="inline-flex shrink-0 items-center gap-1 rounded-md border border-border bg-background px-2 py-1 text-xs hover:bg-muted"
                            >
                              <Star className={cn("h-3.5 w-3.5", pinnedSet.has(detail.document.id) && "fill-current text-amber-500")} />
                            </button>
                            {canEditSelected && (
                              <button
                                type="button"
                                onClick={startEdit}
                                className="inline-flex shrink-0 items-center gap-1 rounded-md border border-border bg-background px-2 py-1 text-xs hover:bg-muted"
                              >
                                <Pencil className="h-3.5 w-3.5" /> Edit
                              </button>
                            )}
                          </div>
                        </div>
                        <MarkdownDocument content={detail.content} scopeParams={scopeParams} unresolvedPaths={unresolvedPaths} onOutline={setRenderedOutline} />
                      </>
                    )}
                  </>
                )}
              </div>
            </ScrollArea>
          </CardContent>
        </Card>

        <div className="space-y-3">
          <DocumentGardenerCard dashboard={dashboard} onOpenDocument={(id) => setSelectedId(id)} />
          {detail && headings.length > 0 && <DocumentOutline headings={headings} />}
          {detail && (
            <PropertiesCard
              properties={detail.meta.properties}
              tags={detail.meta.tags}
              aliases={detail.meta.aliases}
              cssclasses={detail.meta.cssclasses}
              parseError={detail.meta.parseError}
              onOpenTag={(tag) => setQuery(`tag:"${tag}"`)}
              editable={canEditSelected}
              onChangeTags={(tags) => void savePropertyEdit({ set: { tags } })}
              onChangeAliases={(aliases) => void savePropertyEdit({ set: { aliases } })}
              onSetProperty={(key, value) => void savePropertyEdit({ set: { [key]: value } })}
              onRemoveProperty={(key) => void savePropertyEdit({ remove: [key] })}
            />
          )}
          <ProvenanceCard provenance={provenance} />

          <BacklinksCard backlinks={detail?.backlinks ?? []} onOpenDocument={(id) => setSelectedId(id)} />

          {detail && <OutgoingLinksCard links={detail.outgoingLinks} onOpenDocument={(id) => setSelectedId(id)} />}
          {detail && <UnresolvedLinksCard links={detail.unresolvedLinks} />}
          {detail && (
            showLocalGraph ? (
              <LazyLocalGraphCard focusId={selectedId} scopeParams={scopeParams} />
            ) : (
              <LocalGraphRevealCard onReveal={() => setShowLocalGraph(true)} />
            )
          )}
        </div>
      </div>

      {paletteActivated ? (
        <CommandPalette
          open={paletteOpen}
          onOpenChange={setPaletteOpen}
          documents={paletteDocuments}
          onSelectDocument={(id) => setSelectedId(id)}
          commands={paletteCommands}
          leadIds={leadIds}
          onSearch={searchDocuments}
        />
      ) : null}
    </div>
  );
}
