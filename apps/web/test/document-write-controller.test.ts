import { describe, expect, it, vi } from "vitest";
import { createDocumentWriteController } from "../app/app/documents/document-write-controller";

const effects = () => ({ invalidateDetail: vi.fn(), readMode: vi.fn(), select: vi.fn(), reload: vi.fn(), invalidateDashboards: vi.fn() });

describe("document write controller", () => {
  it("preserves the path and revision in full-content saves", async () => {
    const fetcher = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response(JSON.stringify({ document: { id: "doc" } })));
    const saved = await createDocumentWriteController(fetcher as typeof fetch).saveDraft({
      effects: effects(), scopeParams: "workspaceId=w", workspaceId: "w", projectId: "p",
      draft: { documentId: "doc", parentRevisionId: "rev", path: "notes/a.md", title: "A", content: "body" }
    });
    expect(saved.document.id).toBe("doc");
    expect(JSON.parse(fetcher.mock.calls[0]![1]!.body as string)).toEqual({
      workspaceId: "w", projectId: "p", documentId: "doc", parentRevisionId: "rev",
      path: "notes/a.md", title: "A", content: "body"
    });
  });

  it("sends only the structured frontmatter edit for property saves", async () => {
    const fetcher = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response(JSON.stringify({})));
    await createDocumentWriteController(fetcher as typeof fetch).savePropertyEdit({
      effects: effects(), scopeParams: "projectId=p", workspaceId: "w", projectId: "p",
      detail: { document: { id: "doc" }, revision: { id: "rev" } } as never,
      edit: { set: { tags: ["one"] } }
    });
    expect(JSON.parse(fetcher.mock.calls[0]![1]!.body as string)).toEqual({
      workspaceId: "w", projectId: "p", documentId: "doc", parentRevisionId: "rev",
      frontmatterEdit: { set: { tags: ["one"] } }
    });
  });

  it("surfaces endpoint errors without normalizing the two failure labels", async () => {
    const fetcher = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response("{}", { status: 409 }));
    await expect(createDocumentWriteController(fetcher as typeof fetch).saveDraft({
      effects: effects(), scopeParams: "", draft: { path: "", title: "", content: "" }
    })).rejects.toThrow("Save failed (409).");
  });

  it.each(["draft", "property"] as const)("preserves the %s server error and suppresses completion effects", async (kind) => {
    const fetcher = vi.fn(async () => new Response(JSON.stringify({ error: "revision conflict" }), { status: 409 }));
    const completion = effects();
    const controller = createDocumentWriteController(fetcher as typeof fetch);
    const promise = kind === "draft"
      ? controller.saveDraft({ scopeParams: "", draft: { path: "", title: "", content: "" }, effects: completion })
      : controller.savePropertyEdit({ scopeParams: "", detail: { document: { id: "doc" }, revision: { id: "rev" } } as never, edit: { remove: ["tags"] }, effects: completion });
    await expect(promise).rejects.toThrow(/^revision conflict$/);
    for (const callback of Object.values(completion)) expect(callback).not.toHaveBeenCalled();
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("retains the property fallback on a malformed error body", async () => {
    const fetcher = vi.fn(async () => new Response("not json", { status: 500 }));
    await expect(createDocumentWriteController(fetcher as typeof fetch).savePropertyEdit({
      scopeParams: "", detail: { document: { id: "doc" }, revision: { id: "rev" } } as never,
      edit: { remove: ["aliases"] }, effects: effects()
    })).rejects.toThrow(/^Property update failed \(500\)\.$/);
  });

  it("omits empty optional draft fields and scope instead of inventing defaults", async () => {
    const fetcher = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response(JSON.stringify({ document: { id: "new" } })));
    await createDocumentWriteController(fetcher as typeof fetch).saveDraft({
      scopeParams: "", draft: { path: "", title: "", content: "" }, effects: effects()
    });
    expect(JSON.parse(fetcher.mock.calls[0]![1]!.body as string)).toEqual({ content: "" });
  });

});
