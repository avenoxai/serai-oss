"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { FileText } from "lucide-react";
import { HoverCard, HoverCardContent, HoverCardTrigger } from "@/components/ui/hover-card";

/**
 * A document preview as returned by GET /api/documents/preview. The API hands us
 * already-plain-text `excerpt` (NOT markdown/HTML) — render it as text only, never
 * via dangerouslySetInnerHTML, and never through MarkdownDocument.
 */
export type DocumentPreview = { title: string; path: string; excerpt: string };

/**
 * Build the preview endpoint URL for a document path under a pre-built scope
 * querystring (e.g. "workspaceId=ws&projectId=proj"). The path is URL-encoded so
 * spaces, slashes, and reserved characters survive transport. When `scopeParams`
 * is empty there is no leading "&", so the querystring stays well-formed.
 */
export function buildPreviewUrl(scopeParams: string, path: string): string {
  const encodedPath = `path=${encodeURIComponent(path)}`;
  const query = scopeParams ? `${scopeParams}&${encodedPath}` : encodedPath;
  return `/api/documents/preview?${query}`;
}

/**
 * Stable cache key combining scope + path. Distinguishes the same path under
 * different scopes and different paths under the same scope without embedding
 * control bytes in this source file.
 */
export function previewCacheKey(scopeParams: string, path: string): string {
  return JSON.stringify([scopeParams, path]);
}

/**
 * Clamp a plain-text excerpt to a sane preview length, trimming on a word
 * boundary when possible and appending an ellipsis. Visual line-clamping is done
 * in CSS; this is a defensive cap so a runaway excerpt can't blow up the card.
 */
export function clampExcerpt(excerpt: string, max = 320): string {
  const text = excerpt.trim();
  if (text.length <= max) return text;
  const slice = text.slice(0, max);
  const lastSpace = slice.lastIndexOf(" ");
  const head = lastSpace > max * 0.6 ? slice.slice(0, lastSpace) : slice;
  return `${head.trimEnd()}…`;
}

/**
 * Module-level memo of fetched previews, keyed by previewCacheKey. A `null` value
 * is a recorded miss (404 / empty / error) so a dead link is never refetched on
 * subsequent hovers. Shared across every LinkHoverCard instance for the session.
 */
const previewCache = new Map<string, DocumentPreview | null>();

/** Test-only seam: lets the pure-helper suite reason about the shared cache. */
export function __previewCacheForTests(): Map<string, DocumentPreview | null> {
  return previewCache;
}

type FetchState =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "ready"; preview: DocumentPreview }
  | { status: "missing" };

/**
 * Hover-preview card for internal document links. Wraps `children` (the link) in a
 * Radix HoverCard. On first open it lazy-fetches the preview exactly once, caching
 * the result (including misses) at module scope. A readable hit shows the title,
 * mono path, and a line-clamped plain-text excerpt; a 404 / empty / error renders
 * NOTHING — an empty, withheld card that is indistinguishable from a dead link so
 * the preview never leaks whether a document exists.
 */
export function LinkHoverCard({
  path,
  scopeParams,
  children
}: {
  path: string;
  scopeParams: string;
  children: React.ReactNode;
}) {
  const cacheKey = previewCacheKey(scopeParams, path);

  const [state, setState] = useState<FetchState>(() => {
    if (previewCache.has(cacheKey)) {
      const cached = previewCache.get(cacheKey);
      return cached ? { status: "ready", preview: cached } : { status: "missing" };
    }
    return { status: "idle" };
  });

  const abortRef = useRef<AbortController | null>(null);
  const fetchedRef = useRef(false);

  // Re-sync from cache when the target changes (a reused instance pointing at a
  // new path) so we never show a stale preview for a different document.
  useEffect(() => {
    fetchedRef.current = false;
    if (previewCache.has(cacheKey)) {
      const cached = previewCache.get(cacheKey);
      setState(cached ? { status: "ready", preview: cached } : { status: "missing" });
    } else {
      setState({ status: "idle" });
    }
  }, [cacheKey]);

  // Abort an in-flight request if the component unmounts mid-fetch.
  useEffect(() => () => abortRef.current?.abort(), []);

  const loadPreview = useCallback(() => {
    if (fetchedRef.current) return;
    fetchedRef.current = true;

    if (previewCache.has(cacheKey)) {
      const cached = previewCache.get(cacheKey);
      setState(cached ? { status: "ready", preview: cached } : { status: "missing" });
      return;
    }

    const controller = new AbortController();
    abortRef.current = controller;
    setState({ status: "loading" });

    fetch(buildPreviewUrl(scopeParams, path), { signal: controller.signal })
      .then(async (res) => {
        if (!res.ok) return null;
        const data = (await res.json()) as Partial<DocumentPreview> | null;
        if (!data || typeof data.title !== "string" || typeof data.path !== "string") return null;
        return {
          title: data.title,
          path: data.path,
          excerpt: typeof data.excerpt === "string" ? data.excerpt : ""
        } satisfies DocumentPreview;
      })
      .then((preview) => {
        previewCache.set(cacheKey, preview);
        setState(preview ? { status: "ready", preview } : { status: "missing" });
      })
      .catch((error: unknown) => {
        // An aborted fetch is not a miss — leave the cache untouched so a later
        // hover can retry. Any other error is treated as a withheld/dead link.
        if (error instanceof DOMException && error.name === "AbortError") {
          fetchedRef.current = false;
          return;
        }
        previewCache.set(cacheKey, null);
        setState({ status: "missing" });
      });
  }, [cacheKey, path, scopeParams]);

  const onOpenChange = useCallback(
    (open: boolean) => {
      if (open) loadPreview();
    },
    [loadPreview]
  );

  return (
    <HoverCard openDelay={120} closeDelay={80} onOpenChange={onOpenChange}>
      <HoverCardTrigger asChild>{children}</HoverCardTrigger>
      <HoverCardContent className="w-80">
        {state.status === "loading" && <p className="text-xs text-muted-foreground">Loading…</p>}
        {state.status === "ready" && (
          <div className="space-y-1.5">
            <div className="flex items-center gap-1.5">
              <FileText className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
              <span className="truncate font-medium">{state.preview.title}</span>
            </div>
            <div className="truncate font-mono text-[11px] text-muted-foreground">{state.preview.path}</div>
            {state.preview.excerpt && (
              <p className="line-clamp-4 text-xs text-muted-foreground">{clampExcerpt(state.preview.excerpt)}</p>
            )}
          </div>
        )}
        {/* idle + missing render nothing: a withheld card, indistinguishable from a dead link. */}
      </HoverCardContent>
    </HoverCard>
  );
}
