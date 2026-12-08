import type { DocumentDetail } from "../../../lib/dao/documents";

export type FrontmatterEdit = { set?: Record<string, string | number | boolean | string[]>; remove?: string[] };
export type DocumentDraft = {
  documentId?: string;
  parentRevisionId?: string;
  path: string;
  title: string;
  content: string;
};

type WriteEffects = {
  invalidateDetail: (documentId: string) => void;
  reload: () => void;
  invalidateDashboards: () => void;
};

type DraftWriteEffects = WriteEffects & {
  readMode: () => void;
  select: (documentId: string) => void;
};

async function postDocument(fetcher: typeof fetch, scopeParams: string, payload: object, failureLabel: string) {
  const response = await fetcher(`/api/documents?${scopeParams}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload)
  });
  if (!response.ok) {
    const body = (await response.json().catch(() => ({}))) as { error?: string };
    throw new Error(body.error ?? `${failureLabel} (${response.status}).`);
  }
  return response;
}

export function createDocumentWriteController(fetcher: typeof fetch = fetch) {
  return {
    async saveDraft({ scopeParams, workspaceId, projectId, draft, effects }: {
      scopeParams: string; workspaceId?: string; projectId?: string; draft: DocumentDraft; effects: DraftWriteEffects;
    }) {
      const response = await postDocument(fetcher, scopeParams, {
        workspaceId, projectId, documentId: draft.documentId,
        parentRevisionId: draft.parentRevisionId,
        // Preserve the path on edits so the server cannot re-derive an "untitled.md" path.
        path: draft.path || undefined,
        title: draft.title || undefined, content: draft.content
      }, "Save failed");
      const saved = (await response.json()) as { document: { id: string } };
      effects.invalidateDetail(saved.document.id);
      effects.readMode();
      effects.select(saved.document.id);
      // Reload even when editing the currently selected document.
      effects.reload();
      effects.invalidateDashboards();
      return saved;
    },
    async savePropertyEdit({ scopeParams, workspaceId, projectId, detail, edit, effects }: {
      scopeParams: string; workspaceId?: string; projectId?: string;
      detail: DocumentDetail; edit: FrontmatterEdit; effects: WriteEffects;
    }) {
      await postDocument(fetcher, scopeParams, {
        workspaceId, projectId, documentId: detail.document.id,
        parentRevisionId: detail.revision.id, frontmatterEdit: edit
      }, "Property update failed");
      effects.invalidateDetail(detail.document.id);
      effects.reload();
      effects.invalidateDashboards();
    }
  };
}
