import { describe, expect, it, vi } from "vitest";
import { createDocumentDetailController } from "../app/app/documents/document-detail-controller";

const detail = { document: { id: "doc-1" }, revision: { id: "rev-1" }, content: "hello" } as never;
const callbacks = () => ({ setDetail: vi.fn(), setError: vi.fn(), setLoading: vi.fn() });

describe("document detail controller", () => {
  it("requests scoped, encoded content and reuses the scoped cache", async () => {
    const fetcher = vi.fn(async () => new Response(JSON.stringify(detail), { status: 200 }));
    const controller = createDocumentDetailController({ fetcher: fetcher as typeof fetch });
    const first = callbacks();
    await controller.load({ documentId: "doc/1", scopeParams: "workspaceId=w", cacheKey: "w|doc/1", state: first });
    expect(fetcher).toHaveBeenCalledWith("/api/documents/content?workspaceId=w&documentId=doc%2F1", { signal: undefined });
    expect(first.setDetail).toHaveBeenLastCalledWith(detail);
    const cached = callbacks();
    await controller.load({ documentId: "doc/1", scopeParams: "workspaceId=w", cacheKey: "w|doc/1", state: cached });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(cached.setLoading).toHaveBeenCalledWith(false);
  });

  it("keeps aborted loads from changing detail, error, or loading completion", async () => {
    const abort = new DOMException("aborted", "AbortError");
    const fetcher = vi.fn(async () => { throw abort; });
    const controller = new AbortController();
    controller.abort();
    const state = callbacks();
    await createDocumentDetailController({ fetcher: fetcher as typeof fetch }).load({
      documentId: "doc", scopeParams: "", cacheKey: "|doc", signal: controller.signal, state
    });
    expect(state.setDetail).not.toHaveBeenCalled();
    expect(state.setError).toHaveBeenCalledTimes(1);
    expect(state.setLoading).toHaveBeenCalledTimes(1);
  });

  it("evicts the oldest entry after the 50-entry budget", async () => {
    const cache = new Map(Array.from({ length: 50 }, (_, index) => [`key-${index}`, detail]));
    const fetcher = vi.fn(async () => new Response(JSON.stringify(detail)));
    await createDocumentDetailController({ cache, fetcher: fetcher as typeof fetch }).load({
      documentId: "new", scopeParams: "", cacheKey: "new", state: callbacks()
    });
    expect(cache).toHaveLength(50);
    expect(cache.has("key-0")).toBe(false);
    expect(cache.has("new")).toBe(true);
  });
});
