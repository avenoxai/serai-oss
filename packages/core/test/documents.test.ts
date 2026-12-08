import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { buildContextBundle } from "../src/context.js";
import {
  DOCUMENT_CHUNK_STABLE_EMBEDDING_KEY_METADATA,
  DOCUMENT_CHUNK_STABLE_EMBEDDING_OCCURRENCE_METADATA,
  documentChunkStableEmbeddingKey
} from "../src/documents.js";
import { createDemoDataset } from "../src/fixtures.js";
import { buildSearchableRecords } from "../src/retrieval.js";
import { resolveResourceMarking, UNKNOWN_AUDIENCE_MARKING_ID_PREFIX } from "../src/sharing.js";
import * as documentsBarrel from "../src/documents.js";
import { InMemoryHubStore, JsonlHubStore } from "../src/store.js";
import type { HubDataset, SharePermission } from "../src/types.js";

const scope = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex"
};

function addAyseEditorActor(dataset: HubDataset): void {
  dataset.actors.push({
    id: "agent_ayse",
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    ownerId: "user_ayse",
    surface: "cli",
    label: "Ayse Agent",
    runtimeFamily: "coding-agent",
    connectionMode: "cli",
    capabilities: ["context-read", "receipt-write"],
    displayName: "Ayse Agent"
  });
}

describe("document context lifecycle", () => {
  it("creates a receipt-backed, versioned, indexed document that joins context retrieval", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const result = store.upsertDocument({
      ...scope,
      contextSourceId: "ctx_prd",
      path: "architecture/upload-flow.md",
      title: "Upload Flow",
      content: "# Upload Flow\n\nAgents can upload markdown and retrieve indexed context.",
      metadata: { source: "test" }
    });

    expect(result.created).toBe(true);
    expect(result.document.currentRevisionId).toBe(result.revision.id);
    expect(result.document.currentVersion).toBe(1);
    expect(result.chunks.length).toBeGreaterThan(0);
    expect(result.indexJob).toMatchObject({
      status: "succeeded",
      reason: "chunk-only",
      chunkCount: result.chunks.length,
      metadata: expect.objectContaining({
        embeddingBackend: "none",
        embeddingStatus: "not-applicable"
      })
    });
    expect(result.receipt).toMatchObject({ toolName: "hub_create_document", status: "executed" });
    expect(result.version).toMatchObject({
      resourceKind: "document",
      resourceId: result.document.id,
      operation: "create",
      sourceReceiptIds: [result.receipt.id]
    });
    const createdHook = store.snapshot().hookEvents.find((event) => event.receiptId === result.receipt.id);
    expect(createdHook).toMatchObject({
      eventName: "DocumentCreated",
      toolName: "hub.document_created",
      decision: "record",
      surface: "cli",
      workspaceId: result.document.workspaceId,
      projectId: result.document.projectId,
      actorId: result.revision.actorId,
      receiptId: result.receipt.id,
      metadata: expect.objectContaining({
        created: true,
        documentId: result.document.id,
        revisionId: result.revision.id,
        operation: "create",
        path: "architecture/upload-flow.md",
        chunkCount: result.chunks.length,
        indexJobId: result.indexJob.id
      })
    });

    const marking = store.snapshot().resourceMarkings.find((item) => item.resourceKind === "document" && item.resourceId === result.document.id);
    expect(marking).toMatchObject({ audience: "seat-private", seatOwnerId: "user_avenox" });

    const bundle = buildContextBundle(store.snapshot(), {
      ...scope,
      surface: "codex",
      task: "upload indexed markdown context",
      budget: { tier: "high", maxItems: 20, maxTokens: 10_000 },
      collectionLimits: { documents: 10 }
    });
    expect(bundle.documents.map((item) => item.id)).toContain(result.document.id);
    expect(bundle.items.map((item) => item.sourceId)).toEqual(expect.arrayContaining(result.chunks.map((chunk) => chunk.id)));
  });

  it("resolves original vault source ids to durable context source ids on document writes and reads", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const returnedId = "ctx_vault_5e1a0000000000a1";
    const durableId = "550e8400-e29b-41d4-a716-446655440001";
    store.appendContextSource({
      id: durableId,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      type: "obsidian-vault",
      name: "Vault Docs",
      rootUri: `obsidian://${returnedId}`,
      alias: "vault-docs",
      includeGlobs: ["**/*.md"],
      excludeGlobs: ["**/.git/**"],
      indexStrategy: "manual",
      enabled: true,
      metadata: {
        vaultSync: {
          schemaVersion: 1,
          originalSourceId: returnedId,
          syncMode: "folder",
          manifest: {}
        }
      }
    });

    const result = store.upsertDocument({
      ...scope,
      contextSourceId: returnedId,
      path: "notes/round-trip.md",
      title: "Round Trip",
      content: "Vault round trip marker."
    });

    expect(result.document.contextSourceId).toBe(durableId);
    expect(result.document.sourceUri).toBe(`obsidian://${returnedId}/notes/round-trip.md`);

    const searchByReturnedId = store.searchDocuments({
      ...scope,
      surface: "codex",
      contextSourceId: returnedId,
      query: "round trip marker",
      maxItems: 5
    });
    expect(searchByReturnedId.items[0]?.document.id).toBe(result.document.id);
  });

  it("updates through optimistic revisions and keeps stale chunks out of document context", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const first = store.upsertDocument({
      ...scope,
      path: "notes/revisioned.md",
      content: "alpha-only first revision"
    });
    const second = store.upsertDocument({
      ...scope,
      documentId: first.document.id,
      parentRevisionId: first.revision.id,
      path: "notes/revisioned.md",
      content: "beta-only second revision",
      surface: "codex",
      sessionId: "sess_document_lifecycle_test",
      runId: "run_document_lifecycle_test"
    });

    expect(second.created).toBe(false);
    const updatedHook = store.snapshot().hookEvents.find((event) => event.receiptId === second.receipt.id);
    expect(updatedHook).toMatchObject({
      eventName: "DocumentChanged",
      toolName: "hub.document_changed",
      decision: "record",
      surface: "codex",
      sessionId: "sess_document_lifecycle_test",
      runId: "run_document_lifecycle_test",
      receiptId: second.receipt.id,
      metadata: expect.objectContaining({
        created: false,
        documentId: second.document.id,
        revisionId: second.revision.id,
        operation: "update",
        path: "notes/revisioned.md",
        chunkCount: second.chunks.length,
        indexJobId: second.indexJob.id
      })
    });
    expect(second.document.currentVersion).toBe(2);
    expect(second.revision.parentRevisionId).toBe(first.revision.id);
    expect(() =>
      store.upsertDocument({
        ...scope,
        documentId: first.document.id,
        parentRevisionId: first.revision.id,
        path: "notes/revisioned.md",
        content: "stale third revision"
      })
    ).toThrow(/stale parent/);

    const context = store.getDocumentContext({
      ...scope,
      surface: "codex",
      documentId: first.document.id,
      query: "beta-only",
      maxChunks: 5
    });
    expect(context.revision.id).toBe(second.revision.id);
    expect(context.content).toContain("beta-only second revision");
    expect(context.content).not.toContain("alpha-only first revision");
    expect(store.snapshot().retrievalReceipts.map((item) => item.id)).toContain(context.retrievalReceipt.id);
  });

  it("keeps stable embedding keys across unchanged chunks while chunk rows remain revision-scoped", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const first = store.upsertDocument({
      ...scope,
      path: "notes/stable-embedding.md",
      title: "Stable Embedding",
      content: "# Stable Embedding\n\nThis paragraph should keep the same vector key across revisions."
    });
    const second = store.upsertDocument({
      ...scope,
      documentId: first.document.id,
      parentRevisionId: first.revision.id,
      path: "notes/stable-embedding.md",
      title: "Stable Embedding",
      content: "# Stable Embedding\n\nThis paragraph should keep the same vector key across revisions."
    });
    const firstChunk = first.chunks[0];
    const secondChunk = second.chunks[0];
    expect(firstChunk).toBeDefined();
    expect(secondChunk).toBeDefined();
    expect(secondChunk?.id).not.toBe(firstChunk?.id);
    expect(secondChunk?.metadata?.[DOCUMENT_CHUNK_STABLE_EMBEDDING_KEY_METADATA]).toBe(
      firstChunk?.metadata?.[DOCUMENT_CHUNK_STABLE_EMBEDDING_KEY_METADATA]
    );
    expect(secondChunk?.metadata?.[DOCUMENT_CHUNK_STABLE_EMBEDDING_OCCURRENCE_METADATA]).toBe(0);

    const records = buildSearchableRecords(store.snapshot(), { ...scope, surface: "codex" });
    const stableKey = String(secondChunk?.metadata?.[DOCUMENT_CHUNK_STABLE_EMBEDDING_KEY_METADATA]);
    const record = records.find((item) => item.id === `retr_doc_${stableKey}`);
    expect(record).toMatchObject({
      id: `retr_doc_${stableKey}`,
      sourceId: secondChunk?.id,
      resourceId: second.document.id
    });
    expect(record?.metadata).toMatchObject({
      stableEmbeddingKey: stableKey,
      chunkId: secondChunk?.id,
      revisionId: second.revision.id
    });
  });

  it("uses an occurrence ordinal in duplicate-content stable embedding keys", () => {
    const hash = "abc123";
    expect(documentChunkStableEmbeddingKey({ documentId: "doc_a", contentHash: hash, occurrence: 0 })).toBe("doc_a:abc123:0");
    expect(documentChunkStableEmbeddingKey({ documentId: "doc_a", contentHash: hash, occurrence: 1 })).toBe("doc_a:abc123:1");
    expect(() => documentChunkStableEmbeddingKey({ documentId: "doc_a", contentHash: hash, occurrence: -1 })).toThrow(
      /non-negative integer/
    );
  });

  it("moves a document without changing content and keeps alias backlinks resolved", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const target = store.upsertDocument({
      ...scope,
      path: "notes/target.md",
      title: "Target",
      content: "# Target\n\nStable body.",
      metadata: { aliases: ["Target"] }
    });
    const source = store.upsertDocument({
      ...scope,
      path: "notes/source.md",
      title: "Source",
      content: "# Source\n\nSee [[target]] for the details."
    });

    const moved = store.moveDocument({
      ...scope,
      documentId: target.document.id,
      parentRevisionId: target.revision.id,
      path: "archive/renamed-target.md",
      title: "Renamed Target"
    });

    expect(moved.created).toBe(false);
    expect(moved.document).toMatchObject({
      id: target.document.id,
      path: "archive/renamed-target.md",
      title: "Renamed Target",
      contentHash: target.document.contentHash
    });
    expect(moved.revision).toMatchObject({
      operation: "move",
      parentRevisionId: target.revision.id,
      content: target.revision.content
    });
    expect(moved.receipt.toolName).toBe("hub_move_document");
    expect(moved.version).toMatchObject({ operation: "update", sourceReceiptIds: [moved.receipt.id] });
    expect(moved.chunks[0]?.metadata?.[DOCUMENT_CHUNK_STABLE_EMBEDDING_KEY_METADATA]).toBe(
      target.chunks[0]?.metadata?.[DOCUMENT_CHUNK_STABLE_EMBEDDING_KEY_METADATA]
    );

    const backlinks = store.getDocumentBacklinks({ ...scope, surface: "mcp", documentId: target.document.id });
    expect(backlinks.document?.path).toBe("archive/renamed-target.md");
    expect(backlinks.backlinks.map((link) => link.fromDocumentId)).toContain(source.document.id);
    expect(backlinks.backlinks[0]).toMatchObject({ fromPath: "notes/source.md", kind: "wiki" });
    const inventory = store.listDocuments({ ...scope, surface: "mcp", status: "active" });
    expect(inventory.interlinks).toContainEqual(expect.objectContaining({
      fromDocumentId: source.document.id,
      toDocumentId: target.document.id,
      toPath: "archive/renamed-target.md",
      resolved: true
    }));
  });

  it("rejects moving archived documents and active path collisions", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const alpha = store.upsertDocument({ ...scope, path: "notes/alpha.md", title: "Alpha", content: "# Alpha\n\nalpha" });
    const beta = store.upsertDocument({ ...scope, path: "notes/beta.md", title: "Beta", content: "# Beta\n\nbeta" });

    expect(() =>
      store.moveDocument({
        ...scope,
        documentId: alpha.document.id,
        parentRevisionId: alpha.revision.id,
        path: beta.document.path
      })
    ).toThrow(/already used by active document/);

    const archived = store.archiveDocument({ ...scope, documentId: alpha.document.id, parentRevisionId: alpha.revision.id });
    expect(() =>
      store.moveDocument({
        ...scope,
        documentId: alpha.document.id,
        parentRevisionId: archived.revision.id,
        path: "archive/alpha.md"
      })
    ).toThrow(/archived and cannot be moved/);
  });

  it("rejects archiving with a stale parent revision without changing the active document", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const created = store.upsertDocument({
      ...scope,
      path: "notes/archive-cas.md",
      title: "Archive CAS",
      content: "first revision"
    });
    const updated = store.upsertDocument({
      ...scope,
      documentId: created.document.id,
      parentRevisionId: created.revision.id,
      path: created.document.path,
      title: created.document.title,
      content: "second revision"
    });
    const before = store.snapshot();
    const revisionsBefore = before.documentRevisions.filter((item) => item.documentId === created.document.id);

    expect(() =>
      store.archiveDocument({
        ...scope,
        documentId: created.document.id,
        parentRevisionId: created.revision.id
      })
    ).toThrow(`Document ${created.document.id} has current revision ${updated.revision.id}; received stale parent ${created.revision.id}.`);

    const after = store.snapshot();
    expect(after.documents.find((item) => item.id === created.document.id)).toMatchObject({
      status: "active",
      currentRevisionId: updated.revision.id
    });
    expect(after.documentRevisions.filter((item) => item.documentId === created.document.id)).toEqual(revisionsBefore);
  });

  it("archives with the current parent revision, and without one, exactly as before", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const guarded = store.upsertDocument({ ...scope, path: "notes/archive-guarded.md", title: "Guarded", content: "one" });
    const unguarded = store.upsertDocument({ ...scope, path: "notes/archive-unguarded.md", title: "Unguarded", content: "one" });

    const withParent = store.archiveDocument({ ...scope, documentId: guarded.document.id, parentRevisionId: guarded.revision.id });
    const withoutParent = store.archiveDocument({ ...scope, documentId: unguarded.document.id });

    expect(withParent.document.status).toBe("archived");
    expect(withParent.revision.parentRevisionId).toBe(guarded.revision.id);
    expect(withoutParent.document.status).toBe("archived");
    expect(withoutParent.revision.parentRevisionId).toBe(unguarded.revision.id);
  });

  it("replays an archive retried with the same idempotency key and its original parent revision", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const created = store.upsertDocument({ ...scope, path: "notes/archive-retry.md", title: "Archive retry", content: "one" });
    const request = {
      ...scope,
      documentId: created.document.id,
      parentRevisionId: created.revision.id,
      idempotencyKey: "archive-retry-1"
    };

    const first = store.archiveDocument(request);
    const revisionsAfterFirst = store.snapshot().documentRevisions.filter((item) => item.documentId === created.document.id);
    const retried = store.archiveDocument(request);

    // The parent the retry carries is stale only because its own first attempt moved the head.
    expect(retried.revision.id).toBe(first.revision.id);
    expect(retried.document.status).toBe("archived");
    expect(store.snapshot().documentRevisions.filter((item) => item.documentId === created.document.id)).toEqual(revisionsAfterFirst);
    // A different request with that stale parent is still refused.
    expect(() =>
      store.archiveDocument({ ...request, idempotencyKey: "archive-retry-2" })
    ).toThrow(`Document ${created.document.id} has current revision ${first.revision.id}; received stale parent ${created.revision.id}.`);
  });

  it("keeps global documents read-only from project scopes unless they are forked", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const global = store.upsertDocument({
      workspaceId: scope.workspaceId,
      actorId: scope.actorId,
      sourceUri: "serai://documents/shared/global-runbook.md",
      path: "shared/global-runbook.md",
      content: "global line one\nglobal line two\n"
    });

    const projectRead = store.getDocumentLines({
      ...scope,
      surface: "codex",
      documentId: global.document.id,
      startLine: 1,
      endLine: 1
    });
    expect(projectRead.lines).toEqual([{ lineNumber: 1, content: "global line one" }]);

    expect(() =>
      store.upsertDocument({
        ...scope,
        documentId: global.document.id,
        parentRevisionId: global.revision.id,
        sourceUri: global.document.sourceUri,
        path: global.document.path,
        content: "project rewrite"
      })
    ).toThrow(/global workspace scope/);

    expect(() =>
      store.patchDocumentLines({
        ...scope,
        documentId: global.document.id,
        parentRevisionId: global.revision.id,
        startLine: 1,
        endLine: 1,
        replacementContent: "project rewrite"
      })
    ).toThrow(/global workspace scope/);

    expect(() =>
      store.restoreDocumentRevision({
        ...scope,
        documentId: global.document.id,
        targetRevisionId: global.revision.id
      })
    ).toThrow(/global workspace scope/);

    const forked = store.upsertDocument({
      ...scope,
      sourceUri: global.document.sourceUri,
      path: global.document.path,
      content: "project-owned copy"
    });
    const snapshot = store.snapshot();
    const globalAfter = snapshot.documents.find((item) => item.id === global.document.id);

    expect(forked.created).toBe(true);
    expect(forked.document.id).not.toBe(global.document.id);
    expect(forked.document.projectId).toBe(scope.projectId);
    expect(globalAfter).toMatchObject({
      id: global.document.id,
      scope: "global",
      currentRevisionId: global.revision.id
    });
    expect(snapshot.documentRevisions.filter((item) => item.documentId === global.document.id)).toHaveLength(1);
  });

  it("blocks non-audience editors from mutating private documents before reading prior content", () => {
    const dataset = createDemoDataset();
    addAyseEditorActor(dataset);
    const store = new InMemoryHubStore(dataset);
    const privateDocument = store.upsertDocument({
      ...scope,
      path: "notes/private-owner.md",
      content: "owner-only prior content"
    });
    const otherSeatScope = { ...scope, actorId: "agent_ayse" };

    expect(() =>
      store.upsertDocument({
        ...otherSeatScope,
        documentId: privateDocument.document.id,
        parentRevisionId: privateDocument.revision.id,
        path: "notes/private-owner.md",
        content: "replacement from non-audience editor"
      })
    ).toThrow(/requires owner, admin, or write-grant mutation access/);

    expect(() =>
      store.upsertDocument({
        ...otherSeatScope,
        path: "notes/private-owner.md",
        content: "path-based replacement from non-audience editor"
      })
    ).toThrow(/requires owner, admin, or write-grant mutation access/);

    expect(() =>
      store.archiveDocument({
        ...otherSeatScope,
        documentId: privateDocument.document.id
      })
    ).toThrow(/requires owner, admin, or write-grant mutation access/);

    const snapshot = store.snapshot();
    expect(snapshot.documents.find((item) => item.id === privateDocument.document.id)?.currentRevisionId).toBe(
      privateDocument.revision.id
    );
    expect(snapshot.documentRevisions.filter((item) => item.documentId === privateDocument.document.id)).toHaveLength(1);
    expect(snapshot.documentRevisions.map((item) => item.content)).not.toEqual(
      expect.arrayContaining([expect.stringContaining("replacement from non-audience editor")])
    );
  });

  it.each(["read", "use", "raw-io"] satisfies SharePermission[])(
    "does not let a %s share grant mutate private documents",
    (permission) => {
      const dataset = createDemoDataset();
      addAyseEditorActor(dataset);
      const store = new InMemoryHubStore(dataset);
      const privateDocument = store.upsertDocument({
        ...scope,
        path: `notes/private-${permission}.md`,
        content: "owner-only content\nsecond line"
      });
      store.grantResourceShare({
        ...scope,
        resourceKind: "document",
        resourceId: privateDocument.document.id,
        granteeWorkspaceId: "ws_demo",
        granteeOwnerId: "user_ayse",
        permission
      });
      const otherSeatScope = { ...scope, actorId: "agent_ayse" };

      expect(store.getDocumentContent({
        ...otherSeatScope,
        surface: "cli",
        documentId: privateDocument.document.id,
        includeRawRef: permission === "raw-io"
      }).content).toContain("owner-only content");

      expect(() =>
        store.upsertDocument({
          ...otherSeatScope,
          documentId: privateDocument.document.id,
          parentRevisionId: privateDocument.revision.id,
          path: privateDocument.document.path,
          content: "replacement from read-like grant"
        })
      ).toThrow(/requires owner, admin, or write-grant mutation access/);

      expect(() =>
        store.patchDocumentLines({
          ...otherSeatScope,
          documentId: privateDocument.document.id,
          parentRevisionId: privateDocument.revision.id,
          startLine: 1,
          replacementContent: "patched by read-like grant"
        })
      ).toThrow(/requires owner, admin, or write-grant mutation access/);

      expect(() =>
        store.archiveDocument({
          ...otherSeatScope,
          documentId: privateDocument.document.id
        })
      ).toThrow(/requires owner, admin, or write-grant mutation access/);

      expect(() =>
        store.restoreDocumentRevision({
          ...otherSeatScope,
          documentId: privateDocument.document.id,
          targetRevisionId: privateDocument.revision.id,
          parentRevisionId: privateDocument.revision.id
        })
      ).toThrow(/requires owner, admin, or write-grant mutation access/);

      const snapshot = store.snapshot();
      expect(snapshot.documents.find((item) => item.id === privateDocument.document.id)?.currentRevisionId).toBe(
        privateDocument.revision.id
      );
      expect(snapshot.documentRevisions.filter((item) => item.documentId === privateDocument.document.id)).toHaveLength(1);
    }
  );

  it("allows an explicit write share grant to mutate private documents without raw access", () => {
    const dataset = createDemoDataset();
    addAyseEditorActor(dataset);
    const store = new InMemoryHubStore(dataset);
    const privateDocument = store.upsertDocument({
      ...scope,
      path: "notes/private-write-grant.md",
      content: "owner-only content\nsecond line"
    });
    store.grantResourceShare({
      ...scope,
      resourceKind: "document",
      resourceId: privateDocument.document.id,
      granteeWorkspaceId: "ws_demo",
      granteeOwnerId: "user_ayse",
      permission: "write"
    });
    const otherSeatScope = { ...scope, actorId: "agent_ayse" };

    expect(store.getDocumentContent({
      ...otherSeatScope,
      surface: "cli",
      documentId: privateDocument.document.id
    }).content).toContain("owner-only content");
    expect(() =>
      store.getDocumentContent({
        ...otherSeatScope,
        surface: "cli",
        documentId: privateDocument.document.id,
        includeRawRef: true
      })
    ).toThrow(/not readable by this actor/);

    const patched = store.patchDocumentLines({
      ...otherSeatScope,
      documentId: privateDocument.document.id,
      parentRevisionId: privateDocument.revision.id,
      startLine: 2,
      replacementContent: "patched by write grant"
    });

    expect(patched.document.currentVersion).toBe(2);
    expect(patched.revision.content).toBe("owner-only content\npatched by write grant");
  });

  it("does not expose private revision history after a later document share", () => {
    const dataset = createDemoDataset();
    addAyseEditorActor(dataset);
    const store = new InMemoryHubStore(dataset);
    const created = store.upsertDocument({
      ...scope,
      path: "notes/private-history.md",
      content: "secret draft only owner saw",
      now: "2026-05-24T10:00:00.000Z"
    });
    const privateUpdate = store.patchDocumentLines({
      ...scope,
      documentId: created.document.id,
      parentRevisionId: created.revision.id,
      startLine: 1,
      replacementContent: "shared current content",
      now: "2026-05-24T10:05:00.000Z"
    });
    store.grantResourceShare({
      ...scope,
      resourceKind: "document",
      resourceId: created.document.id,
      granteeWorkspaceId: "ws_demo",
      granteeOwnerId: "user_ayse",
      permission: "read"
    });
    const otherSeatScope = { ...scope, actorId: "agent_ayse" };

    expect(store.getDocumentContent({
      ...otherSeatScope,
      surface: "cli",
      documentId: created.document.id
    }).content).toBe("shared current content");
    expect(() =>
      store.getDocumentContent({
        ...otherSeatScope,
        surface: "cli",
        documentId: created.document.id,
        revisionId: created.revision.id
      })
    ).toThrow(/Revision .* is not readable by this actor/);

    const ownerHistory = store.getDocumentHistory({
      ...scope,
      surface: "cli",
      documentId: created.document.id,
      windowDays: 30,
      maxChanges: 5,
      now: "2026-05-24T10:10:00.000Z"
    });
    expect(JSON.stringify(ownerHistory.changes)).toContain("secret draft only owner saw");

    const sharedHistory = store.getDocumentHistory({
      ...otherSeatScope,
      surface: "cli",
      documentId: created.document.id,
      windowDays: 30,
      maxChanges: 5,
      now: "2026-05-24T10:10:00.000Z"
    });
    expect(sharedHistory.revisions.map((revision) => revision.id)).toEqual([privateUpdate.revision.id]);
    expect(JSON.stringify(sharedHistory.changes)).not.toContain("secret draft only owner saw");
    expect(sharedHistory.changes[0]?.parentRevision).toBeUndefined();

    store.grantResourceShare({
      ...scope,
      resourceKind: "document",
      resourceId: created.document.id,
      granteeWorkspaceId: "ws_demo",
      granteeOwnerId: "user_ayse",
      permission: "write"
    });
    expect(() =>
      store.restoreDocumentRevision({
        ...otherSeatScope,
        documentId: created.document.id,
        targetRevisionId: created.revision.id,
        parentRevisionId: privateUpdate.revision.id
      })
    ).toThrow(/Revision .* is not readable by this actor/);
  });

  it("does not persist an unknown audience into revision history while preserving known audiences", () => {
    const initialStore = new InMemoryHubStore(createDemoDataset());
    const created = initialStore.upsertDocument({
      ...scope,
      path: "notes/audience-history.md",
      content: "created with a known audience",
      now: "2026-05-24T10:00:00.000Z"
    });
    expect(created.revision.metadata?.revisionVisibility).toMatchObject({
      audience: "seat-private",
      seatOwnerId: "user_avenox"
    });

    const incompletelyHydrated = initialStore.snapshot();
    incompletelyHydrated.resourceMarkings = incompletelyHydrated.resourceMarkings.filter(
      (marking) => marking.resourceKind !== "document" || marking.resourceId !== created.document.id
    );
    incompletelyHydrated.resourceMarkingHorizons = [{
      workspaceId: scope.workspaceId,
      state: "unavailable"
    }];
    expect(resolveResourceMarking(
      incompletelyHydrated,
      created.document,
      "document",
      created.document.id
    ).id).toBe(`${UNKNOWN_AUDIENCE_MARKING_ID_PREFIX}document_${created.document.id}`);

    const degradedStore = new InMemoryHubStore(incompletelyHydrated);
    const updated = degradedStore.upsertDocument({
      ...scope,
      documentId: created.document.id,
      parentRevisionId: created.revision.id,
      path: created.document.path,
      content: "updated while audience evidence is unavailable",
      now: "2026-05-24T10:05:00.000Z"
    });

    expect(updated.revision.metadata).not.toHaveProperty("revisionVisibility");
    expect(JSON.stringify(updated.revision)).not.toContain(UNKNOWN_AUDIENCE_MARKING_ID_PREFIX);
    const history = degradedStore.getDocumentHistory({
      ...scope,
      surface: "cli",
      documentId: created.document.id,
      windowDays: 30,
      maxChanges: 5,
      now: "2026-05-24T10:10:00.000Z"
    });
    expect(history.revisions.map((revision) => revision.id)).toEqual([
      updated.revision.id,
      created.revision.id
    ]);
    expect(degradedStore.restoreDocumentRevision({
      ...scope,
      documentId: created.document.id,
      targetRevisionId: created.revision.id,
      parentRevisionId: updated.revision.id,
      now: "2026-05-24T10:15:00.000Z"
    }).revision.content).toBe("created with a known audience");
  });

  it("still records a loaded marking's real audience when the completeness evidence is unavailable", () => {
    // Only the synthetic stand-in is withheld. A marking that IS in the snapshot is real evidence
    // whatever the horizon says about the rows that are not, so its audience has to reach history.
    const initialStore = new InMemoryHubStore(createDemoDataset());
    const created = initialStore.upsertDocument({
      ...scope,
      path: "notes/audience-history-loaded-marking.md",
      content: "created with a known audience",
      now: "2026-05-24T10:00:00.000Z"
    });
    const degraded = initialStore.snapshot();
    const marking = degraded.resourceMarkings.find(
      (item) => item.resourceKind === "document" && item.resourceId === created.document.id
    );
    expect(marking).toBeDefined();
    marking!.audience = "project-shared";
    marking!.maxAudience = "project-shared";
    degraded.resourceMarkingHorizons = [{ workspaceId: scope.workspaceId, state: "unavailable" }];

    const updated = new InMemoryHubStore(degraded).upsertDocument({
      ...scope,
      documentId: created.document.id,
      parentRevisionId: created.revision.id,
      path: created.document.path,
      content: "updated while only the horizon is unavailable",
      now: "2026-05-24T10:05:00.000Z"
    });

    expect(updated.revision.metadata?.revisionVisibility).toEqual({
      audience: "project-shared",
      seatOwnerId: marking!.seatOwnerId,
      crewId: marking!.crewId,
      projectId: marking!.projectId,
      capturedAt: "2026-05-24T10:05:00.000Z"
    });
  });

  it("keeps a revision written under an unknown audience closed to a seat that held a read grant", () => {
    // The persisted stand-in used to read back as an ordinary seat-private marking with no seat
    // owner, which no longer refuses grants the way the synthetic marking does. With nothing
    // recorded the historical read fails closed for everyone but the owner and admins.
    const dataset = createDemoDataset();
    addAyseEditorActor(dataset);
    const initialStore = new InMemoryHubStore(dataset);
    const created = initialStore.upsertDocument({
      ...scope,
      path: "notes/audience-history-grant.md",
      content: "created with a known audience",
      now: "2026-05-24T10:00:00.000Z"
    });
    initialStore.grantResourceShare({
      ...scope,
      resourceKind: "document",
      resourceId: created.document.id,
      granteeWorkspaceId: "ws_demo",
      granteeOwnerId: "user_ayse",
      permission: "read"
    });
    const withMarking = initialStore.snapshot();
    // The grant has to predate the revision to count for it; the store stamps it with the wall
    // clock, so place it on the fixture's timeline.
    for (const grant of withMarking.resourceShareGrants) {
      if (grant.resourceId === created.document.id) grant.grantedAt = "2026-05-24T10:01:00.000Z";
    }
    const degraded = structuredClone(withMarking);
    degraded.resourceMarkings = degraded.resourceMarkings.filter(
      (item) => item.resourceKind !== "document" || item.resourceId !== created.document.id
    );
    degraded.resourceMarkingHorizons = [{ workspaceId: scope.workspaceId, state: "unavailable" }];
    const degradedStore = new InMemoryHubStore(degraded);
    const unknownAudienceUpdate = degradedStore.upsertDocument({
      ...scope,
      documentId: created.document.id,
      parentRevisionId: created.revision.id,
      path: created.document.path,
      content: "written while audience evidence is unavailable",
      now: "2026-05-24T10:05:00.000Z"
    });
    const latest = degradedStore.upsertDocument({
      ...scope,
      documentId: created.document.id,
      parentRevisionId: unknownAudienceUpdate.revision.id,
      path: created.document.path,
      content: "current content",
      now: "2026-05-24T10:06:00.000Z"
    });

    // Read back once the marking is hydrated again, so only the revision's own record decides.
    const recovered = degradedStore.snapshot();
    recovered.resourceMarkings = structuredClone(withMarking.resourceMarkings);
    recovered.resourceMarkingHorizons = structuredClone(withMarking.resourceMarkingHorizons);
    const recoveredStore = new InMemoryHubStore(recovered);
    const otherSeatScope = { ...scope, actorId: "agent_ayse" };
    expect(recoveredStore.getDocumentContent({
      ...otherSeatScope,
      surface: "cli",
      documentId: created.document.id
    }).content).toBe("current content");
    expect(() => recoveredStore.getDocumentContent({
      ...otherSeatScope,
      surface: "cli",
      documentId: created.document.id,
      revisionId: unknownAudienceUpdate.revision.id
    })).toThrow(/Revision .* is not readable by this actor/);
    expect(recoveredStore.getDocumentContent({
      ...scope,
      surface: "cli",
      documentId: created.document.id,
      revisionId: unknownAudienceUpdate.revision.id
    }).content).toBe("written while audience evidence is unavailable");
    expect(latest.revision.metadata).not.toHaveProperty("revisionVisibility");
  });

  it("lists documents as a folder tree and resolves markdown/wiki interlinks", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const target = store.upsertDocument({
      ...scope,
      path: "docs/target.md",
      title: "Target",
      content: "target body",
      now: "2026-05-24T10:00:00.000Z"
    });
    const source = store.upsertDocument({
      ...scope,
      path: "docs/source.md",
      title: "Source",
      content: "Read [[target]] and [Target](./target.md).",
      now: "2026-05-24T10:01:00.000Z"
    });

    const inventory = store.listDocuments({
      ...scope,
      surface: "codex",
      now: "2026-05-24T10:02:00.000Z"
    });

    expect(inventory.documents.map((document) => document.path)).toEqual(expect.arrayContaining(["docs/source.md", "docs/target.md"]));
    expect(inventory.tree[0]).toMatchObject({ name: "docs", type: "folder" });
    expect(inventory.interlinks).toEqual(expect.arrayContaining([
      expect.objectContaining({
        fromDocumentId: source.document.id,
        toDocumentId: target.document.id,
        kind: "wiki",
        resolved: true
      }),
      expect.objectContaining({
        fromDocumentId: source.document.id,
        toDocumentId: target.document.id,
        kind: "markdown",
        resolved: true
      })
    ]));
    expect(inventory.retrievalReceipt.metadata?.mode).toBe("document-inventory");
    expect(store.snapshot().retrievalReceipts.map((item) => item.id)).toContain(inventory.retrievalReceipt.id);
  });

  it("reads line ranges, patches specific lines, returns compact history, and restores revisions", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const created = store.upsertDocument({
      ...scope,
      path: "runbooks/line-edits.md",
      title: "Line Edits",
      content: "one\ntwo\nthree\n",
      now: "2026-05-24T10:00:00.000Z"
    });

    const lines = store.getDocumentLines({
      ...scope,
      surface: "codex",
      documentId: created.document.id,
      startLine: 2,
      endLine: 3,
      now: "2026-05-24T10:01:00.000Z"
    });
    expect(lines.lines).toEqual([
      { lineNumber: 2, content: "two" },
      { lineNumber: 3, content: "three" }
    ]);
    expect(lines.totalLines).toBe(3);

    const patched = store.patchDocumentLines({
      ...scope,
      documentId: created.document.id,
      parentRevisionId: created.revision.id,
      startLine: 2,
      endLine: 2,
      replacementContent: "TWO\nand-a-half",
      now: "2026-05-24T10:02:00.000Z"
    });
    expect(patched.document.currentVersion).toBe(2);
    expect(patched.revision.content).toBe("one\nTWO\nand-a-half\nthree\n");
    expect(patched.linePatch).toMatchObject({ startLine: 2, endLine: 2, insertedLineCount: 2, deletedLineCount: 1 });
    expect(patched.revision.metadata?.documentDiff).toEqual(expect.objectContaining({
      oldLines: ["two"],
      newLines: ["TWO", "and-a-half"]
    }));

    const history = store.getDocumentHistory({
      ...scope,
      surface: "codex",
      documentId: created.document.id,
      windowDays: 3,
      maxChanges: 5,
      now: "2026-05-24T10:03:00.000Z"
    });
    expect(history.currentRevision.id).toBe(patched.revision.id);
    expect(history.retention.selectedBy).toMatch(/window-days|max-changes/);
    expect(history.changes[0]?.diff.newLines).toEqual(expect.arrayContaining(["TWO", "and-a-half"]));

    const restored = store.restoreDocumentRevision({
      ...scope,
      documentId: created.document.id,
      targetRevisionId: created.revision.id,
      parentRevisionId: patched.revision.id,
      now: "2026-05-24T10:04:00.000Z"
    });
    expect(restored.document.currentVersion).toBe(3);
    expect(restored.revision.operation).toBe("restore");
    expect(restored.revision.content).toBe("one\ntwo\nthree\n");
    expect(restored.revision.metadata).toMatchObject({
      restoredFromRevisionId: created.revision.id,
      restoredFromVersion: 1
    });
  });

  it("rejects restoring a historical path that is now occupied by another active document", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const original = store.upsertDocument({
      ...scope,
      path: "Areas/One.md",
      title: "One",
      content: "# One\n\nfirst"
    });
    const moved = store.moveDocument({
      ...scope,
      documentId: original.document.id,
      parentRevisionId: original.revision.id,
      path: "Areas/Two.md",
      title: "Two"
    });
    const occupant = store.upsertDocument({
      ...scope,
      path: "Areas/One.md",
      title: "New One",
      content: "# New One\n\nsecond"
    });

    expect(() =>
      store.restoreDocumentRevision({
        ...scope,
        documentId: original.document.id,
        targetRevisionId: original.revision.id,
        parentRevisionId: moved.revision.id
      })
    ).toThrow(/already used by active document/);

    const activeAtOldPath = store.snapshot().documents.filter((document) => document.status === "active" && document.path === "Areas/One.md");
    expect(activeAtOldPath.map((document) => document.id)).toEqual([occupant.document.id]);
  });

  it("replays document writes with the same idempotency key without dangling revision provenance", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const input = {
      ...scope,
      path: "runbooks/idempotent-write.md",
      title: "Idempotent Write",
      content: "# Idempotent Write\n\nsame payload",
      idempotencyKey: "document-write-idempotent-1"
    };

    const first = store.upsertDocument(input);
    const second = store.upsertDocument(input);
    const snapshot = store.snapshot();
    const revisions = snapshot.documentRevisions.filter((revision) => revision.documentId === first.document.id);
    const receiptIds = new Set(snapshot.receipts.map((receipt) => receipt.id));
    const current = snapshot.documents.find((document) => document.id === first.document.id);

    expect(second.document.id).toBe(first.document.id);
    expect(second.revision.id).toBe(first.revision.id);
    expect(second.receipt.id).toBe(first.receipt.id);
    expect(revisions).toHaveLength(1);
    expect(current?.currentVersion).toBe(1);
    expect(revisions[0]?.sourceReceiptId).toBe(first.receipt.id);
    expect(receiptIds.has(revisions[0]!.sourceReceiptId!)).toBe(true);
  });

  it("reports zero deleted lines when patching an empty document", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const created = store.upsertDocument({
      ...scope,
      path: "runbooks/empty.md",
      content: ""
    });
    const currentRevision = store.snapshot().documentRevisions.find((item) => item.id === created.revision.id);
    if (!currentRevision) throw new Error("missing empty document fixture revision");
    currentRevision.content = "";

    const patched = store.patchDocumentLines({
      ...scope,
      documentId: created.document.id,
      parentRevisionId: created.revision.id,
      startLine: 1,
      endLine: 1,
      replacementContent: "first line"
    });

    expect(patched.revision.content).toBe("first line");
    expect(patched.linePatch).toMatchObject({
      startLine: 1,
      endLine: 1,
      insertedLineCount: 1,
      deletedLineCount: 0
    });
    expect(patched.revision.metadata?.linePatch).toMatchObject({ deletedLineCount: 0 });
  });

  it("extracts searchable image context from metadata without storing binary bytes as text", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const result = store.upsertDocument({
      ...scope,
      path: "images/context-map.png",
      title: "Context Map",
      mimeType: "image/png",
      rawContentRef: "vault://blobs/context-map.png",
      metadata: {
        altText: "Architecture diagram showing document upload, chunking, and retrieval."
      }
    });

    expect(result.document.kind).toBe("image");
    expect(result.revision.extractionMode).toBe("metadata");
    expect(result.revision.content).toContain("Architecture diagram");
    expect(result.revision.rawContentRef).toBe("vault://blobs/context-map.png");

    const search = store.searchDocuments({
      ...scope,
      surface: "codex",
      query: "chunking retrieval diagram",
      maxItems: 3
    });
    expect(search.items[0]?.document.id).toBe(result.document.id);
    expect(search.items[0]?.chunk.content).toContain("Architecture diagram");
  });

  it("redacts revision rawContentRef unless raw access is explicitly requested", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const result = store.upsertDocument({
      ...scope,
      path: "images/redacted-context-map.png",
      title: "Redacted Context Map",
      mimeType: "image/png",
      rawContentRef: "vault://blobs/redacted-context-map.png",
      metadata: {
        altText: "Architecture diagram with a raw blob reference."
      }
    });

    const safe = store.getDocumentContent({
      ...scope,
      surface: "codex",
      documentId: result.document.id
    });
    expect(safe.rawContentRef).toBeUndefined();
    expect(safe.revision.rawContentRef).toBeUndefined();
    expect(JSON.stringify(safe)).not.toContain("vault://blobs/redacted-context-map.png");

    const raw = store.getDocumentContent({
      ...scope,
      surface: "codex",
      documentId: result.document.id,
      includeRawRef: true
    });
    expect(raw.rawContentRef).toBe("vault://blobs/redacted-context-map.png");
    expect(raw.revision.rawContentRef).toBe("vault://blobs/redacted-context-map.png");
  });

  it("rejects unsafe document source URIs and raw content refs", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    expect(() =>
      store.upsertDocument({
        ...scope,
        path: "docs/userinfo.md",
        sourceUri: "https://user:password@example.com/docs/userinfo.md",
        content: "safe"
      })
    ).toThrow(/userinfo/i);

    expect(() =>
      store.upsertDocument({
        ...scope,
        path: "docs/signed.md",
        sourceUri: "serai://documents/ws_demo/proj_serai/signed.md?token=secret",
        content: "safe"
      })
    ).toThrow(/query strings/i);

    expect(() =>
      store.upsertDocument({
        ...scope,
        path: "images/raw-ref.png",
        mimeType: "image/png",
        rawContentRef: "https://example.com/raw-ref.png",
        metadata: { altText: "safe image" }
      })
    ).toThrow(/rawContentRef must be a vault:\/\/ reference/i);
  });

  it("blocks secret-looking paths and content instead of indexing them", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    expect(() =>
      store.upsertDocument({
        ...scope,
        path: ".env",
        content: "SAFE_TEST_VALUE=true"
      })
    ).toThrow(/secret-bearing/);

    expect(() =>
      store.upsertDocument({
        ...scope,
        path: "docs/provider-notes.md",
        content: "api_key = sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"
      })
    ).toThrow(/secret-looking material/);
  });

  it("allows smoke-token document content but still blocks real-shaped fake keys", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const safe = store.upsertDocument({
      ...scope,
      path: "docs/smoke-token.md",
      content: "Unique token: smoke-docs-retry-1781203417-1100"
    });
    expect(safe.document.path).toBe("docs/smoke-token.md");

    expect(() =>
      store.upsertDocument({
        ...scope,
        path: "docs/openai-key.md",
        content: "api_key = sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"
      })
    ).toThrow(/secret-looking material/);
  });

  it("records an explicit secret-risk override reason on the document receipt", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const result = store.upsertDocument({
      ...scope,
      path: "docs/override.md",
      content: "api_key = sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx",
      acceptSecretRiskReason: "operator confirmed this is a fake regression fixture"
    });

    expect(result.receipt.metadata).toMatchObject({
      acceptedSecretRisk: true,
      acceptedSecretRiskReason: "operator confirmed this is a fake regression fixture"
    });
    expect(result.document.metadata).toMatchObject({ acceptedSecretRisk: true });
  });

  it("blocks secret-looking metadata across document create, patch, and restore", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const token = "Bearer FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx";

    expect(() =>
      store.upsertDocument({
        ...scope,
        path: "docs/metadata-secret.md",
        content: "Safe document content.",
        metadata: { headers: { Authorization: token } }
      })
    ).toThrow(/metadata contains secret-looking material/);

    const created = store.upsertDocument({
      ...scope,
      path: "docs/metadata-safe.md",
      content: "first line\nsecond line\n",
      metadata: { source: "safe-test" }
    });

    expect(() =>
      store.patchDocumentLines({
        ...scope,
        documentId: created.document.id,
        parentRevisionId: created.revision.id,
        startLine: 1,
        endLine: 1,
        replacementContent: "patched line",
        metadata: { headers: { Authorization: token } }
      })
    ).toThrow(/metadata contains secret-looking material/);

    const patched = store.patchDocumentLines({
      ...scope,
      documentId: created.document.id,
      parentRevisionId: created.revision.id,
      startLine: 1,
      endLine: 1,
      replacementContent: "patched line",
      metadata: { source: "safe-patch" }
    });

    expect(() =>
      store.restoreDocumentRevision({
        ...scope,
        documentId: created.document.id,
        targetRevisionId: created.revision.id,
        parentRevisionId: patched.revision.id,
        metadata: { headers: { Authorization: token } }
      })
    ).toThrow(/metadata contains secret-looking material/);

    expect(JSON.stringify(store.snapshot())).not.toContain(token);
  });

  it("keeps document split internals off the public barrel", async () => {
    const documents = await import("../src/documents.js");

    expect(documents).toHaveProperty("upsertDocument");
    expect(documents).toHaveProperty("searchDocumentsFromSemanticHits");

    for (const internalName of [
      "DEFAULT_MIME_TYPE",
      "assertNoSecrets",
      "canReadDocument",
      "createRetrievalReceipt",
      "DOCUMENT_FACET_TOKEN",
      "rankChunks",
      "resolveDocumentViewer",
      "applyDocumentGraphDegrees"
    ]) {
      expect(documents).not.toHaveProperty(internalName);
    }
  });

  it("replays document lifecycle events from the JSONL runtime store", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-document-store-"));
    const filePath = join(tempDir, "events.jsonl");
    try {
      const first = new JsonlHubStore(createDemoDataset(), filePath);
      const created = first.upsertDocument({
        ...scope,
        path: "runbooks/jsonl.md",
        content: "jsonl document replay probe"
      });

      const second = new JsonlHubStore(createDemoDataset(), filePath);
      const replayed = second.getDocumentContent({
        ...scope,
        surface: "codex",
        documentId: created.document.id
      });

      expect(replayed.content).toBe("jsonl document replay probe");
      expect(second.snapshot().documentRevisions.map((item) => item.id)).toContain(created.revision.id);
      expect(second.snapshot().documentChunks.map((item) => item.documentId)).toContain(created.document.id);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe("documents barrel encapsulation (god-file split guard)", () => {
  // documents.ts was split into documents/{types,internal,write,queries}.ts behind a shim.
  // ALL ~47 private helpers live in the non-barrelled internal.ts; types/write/queries export only
  // public symbols (so the barrel's `export *` cannot leak a private). This guard fails if a public
  // function is dropped from the surface, or if any private helper leaks through the barrel.
  const publicValueExports = [
    "upsertDocument", "archiveDocument", "patchDocumentLines", "restoreDocumentRevision",
    "getDocumentContent", "getDocumentContext", "getDocumentLines", "getDocumentHistory",
    "searchDocuments", "searchDocumentsFromSemanticHits", "listDocumentInventory",
    "getDocumentBacklinks", "getDocumentProvenance", "assessDocumentLifecycle",
    "planDocumentGardener", "scoreDocumentInjectionCandidate", "buildDocumentGraph",
    "extractDocumentInterlinks", "buildDocumentTree", "buildBacklinkIndex", "buildDocumentProvenance",
    "parseFacetQuery", "applyDocumentSearchFacets", "documentSearchHasFacets",
    "listDocumentsForScope", "documentTokenCount", "buildCompactDocumentSearchSnippet",
    "projectDocumentSearchResultForAgent", "DOCUMENT_SEARCH_SNIPPET_MAX_CHARS"
  ];

  // Private helpers (internal.ts) that must NEVER reach @serai/core.
  const mustStayPrivate = [
    "scoped", "inScope", "sameProject", "inMutationScope", "assertDocumentMutableInScope",
    "basename", "slugPath", "assertSafeDocumentPath", "extensionFromPath", "inferMimeType",
    "inferDocumentKind", "stripHtml", "metadataText", "decodeContent", "normalizeContent",
    "assertNoSecrets", "assertNoSecretMetadata", "findContextSource", "resolveDocumentForWrite",
    "nextVersion", "currentRevision", "isResourceAudience", "documentRevisionVisibilityFromMetadata",
    "captureDocumentRevisionVisibility", "resolveDocumentViewer", "canReadDocument", "canMutateDocument",
    "assertCanMutateDocument", "isDocumentOwnerOrPrivilegedReader", "canReadDocumentRevision",
    "assertCanReadDocumentRevision", "visibleDocument", "chunksForRevision", "createRetrievalReceipt",
    "rankChunks", "splitDocumentLines", "joinDocumentLines", "splitReplacementLines",
    "createDocumentLineDiff", "resolveDocumentLinkPath", "documentPathCandidates", "historyPayloadBytes",
    "visibleParentRevision", "redactInvisibleParentDiffMetadata", "redactRevisionForRead",
    "resolveSinceLowerBoundMs", "applyDocumentGraphDegrees",
    "DEFAULT_MIME_TYPE", "REVISION_VISIBILITY_METADATA_KEY", "DOCUMENT_FACET_KEYS",
    "DOCUMENT_FACET_TOKEN", "DEFAULT_DOCUMENT_GRAPH_MAX_NODES"
  ];

  it.each(publicValueExports)("re-exports the public value symbol %s", (name) => {
    expect((documentsBarrel as Record<string, unknown>)[name]).toBeDefined();
  });

  it.each(mustStayPrivate)("does not leak the private helper %s onto the barrel", (name) => {
    expect(Object.prototype.hasOwnProperty.call(documentsBarrel, name)).toBe(false);
  });
});

describe("document source binding is sticky", () => {
  it("preserves contextSourceId across an edit that omits it", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const first = store.upsertDocument({
      ...scope,
      contextSourceId: "ctx_prd",
      path: "Vault/Sticky.md",
      title: "Sticky",
      content: "v1"
    });
    expect(first.document.contextSourceId).toBe("ctx_prd");

    // A web-style edit targets the existing doc by id and does NOT pass contextSourceId; the binding
    // must survive so a source-managed doc cannot be silently unbound (then re-edited freely).
    const second = store.upsertDocument({
      ...scope,
      documentId: first.document.id,
      path: "Vault/Sticky.md",
      title: "Sticky",
      content: "v2"
    });
    expect(second.document.contextSourceId).toBe("ctx_prd");
  });
});

describe("document line patch existing numeric boundary", () => {
  it.each([NaN, Infinity, -Infinity, 0, -1, 1.5, 10])("refuses invalid start line %s without any durable mutation", (startLine) => {
    const store = new InMemoryHubStore(createDemoDataset());
    const written = store.upsertDocument({ ...scope, path: "line-boundary/real.md", content: "first\nsecond\n" });
    const before = structuredClone(store.snapshot());
    expect(() => store.patchDocumentLines({ ...scope, documentId: written.document.id, startLine, replacementContent: "replacement" })).toThrow();
    expect(store.snapshot()).toEqual(before);
  });
});
