import type { DocumentDetail } from "../../../lib/dao/documents";

const DETAIL_CACHE_MAX = 50;

export type DetailStateCallbacks = {
  setDetail: (detail: DocumentDetail | null) => void;
  setError: (error: string | null) => void;
  setLoading: (loading: boolean) => void;
};

export function createDocumentDetailController({
  cache = new Map<string, DocumentDetail>(),
  fetcher = fetch
}: {
  cache?: Map<string, DocumentDetail>;
  fetcher?: typeof fetch;
} = {}) {
  return {
    cache,
    invalidate(cacheKey: string) {
      cache.delete(cacheKey);
    },
    async load({
      documentId,
      scopeParams,
      cacheKey,
      signal,
      state
    }: {
      documentId: string;
      scopeParams: string;
      cacheKey: string;
      signal?: AbortSignal;
      state: DetailStateCallbacks;
    }) {
      const cached = cache.get(cacheKey);
      if (cached) {
        state.setDetail(cached);
        state.setError(null);
        state.setLoading(false);
        return;
      }
      state.setLoading(true);
      state.setError(null);
      try {
        const response = await fetcher(
          `/api/documents/content?${scopeParams}&documentId=${encodeURIComponent(documentId)}`,
          { signal }
        );
        if (!response.ok) {
          const body = (await response.json().catch(() => ({}))) as { error?: string };
          throw new Error(body.error ?? `Failed to load document (${response.status}).`);
        }
        const detail = (await response.json()) as DocumentDetail;
        cache.set(cacheKey, detail);
        if (cache.size > DETAIL_CACHE_MAX) {
          const oldestKey = cache.keys().next().value;
          if (oldestKey) cache.delete(oldestKey);
        }
        state.setDetail(detail);
      } catch (error) {
        if (signal?.aborted || (error as Error).name === "AbortError") return;
        state.setDetail(null);
        state.setError((error as Error).message);
      } finally {
        if (!signal?.aborted) state.setLoading(false);
      }
    }
  };
}
