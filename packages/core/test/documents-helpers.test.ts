import { describe, expect, it } from "vitest";

import {
  buildBacklinkIndex,
  buildDocumentProvenance,
  buildDocumentTree,
  extractDocumentInterlinks
} from "../src/documents.js";
import { createDemoDataset } from "../src/fixtures.js";
import { InMemoryHubStore } from "../src/store.js";
import type { DocumentRecord, DocumentRevision, ToolCallReceipt, UUID } from "../src/types.js";

const WS = "ws_demo";
const PROJ = "proj_serai";
const ACTOR = "agent_codex"; // demo actor, owner user_avenox

function seedLinkedDocs(): { store: InMemoryHubStore; aId: string; bId: string } {
  const store = new InMemoryHubStore(createDemoDataset());
  const b = store.upsertDocument({ workspaceId: WS, projectId: PROJ, actorId: ACTOR, path: "notes/b.md", title: "B", content: "# B\n\nBeta target note." });
  // A links to B by relative wiki path ([[b]] from notes/a.md -> notes/b.md) and to a missing note.
  const a = store.upsertDocument({
    workspaceId: WS,
    projectId: PROJ,
    actorId: ACTOR,
    path: "notes/a.md",
    title: "A",
    content: "# A\n\nSee [[b]] for details, and [[ghost]] which does not exist, and [link](b)."
  });
  return { store, aId: a.document.id, bId: b.document.id };
}

function scopedDocs(store: InMemoryHubStore): { documents: DocumentRecord[]; revisionsById: Map<UUID, DocumentRevision> } {
  const snapshot = store.snapshot();
  const documents = snapshot.documents.filter((doc) => doc.workspaceId === WS && doc.projectId === PROJ && doc.status === "active");
  const revisionsById = new Map(snapshot.documentRevisions.map((rev) => [rev.id, rev]));
  return { documents, revisionsById };
}

describe("extractDocumentInterlinks (pinned behavior, now exported)", () => {
  it("parses [[wiki]] and [md](link), resolves relative targets to document ids, and flags unresolved", () => {
    const { store, aId, bId } = seedLinkedDocs();
    const { documents, revisionsById } = scopedDocs(store);
    const links = extractDocumentInterlinks(documents, revisionsById).filter((link) => link.fromDocumentId === aId);

    // A resolved link's toPath is the target's canonical vault path (with extension), consistent
    // with toDocumentId — not a fabricated relative path. (Unresolved links below still fall back to
    // the relative target.)
    const wikiToB = links.find((link) => link.kind === "wiki" && link.toPath === "notes/b.md");
    expect(wikiToB).toMatchObject({ resolved: true, toDocumentId: bId });

    const mdToB = links.find((link) => link.kind === "markdown" && link.toPath === "notes/b.md");
    expect(mdToB).toMatchObject({ resolved: true, toDocumentId: bId });

    const ghost = links.find((link) => link.toPath === "notes/ghost");
    expect(ghost).toMatchObject({ resolved: false });
    expect(ghost?.toDocumentId).toBeUndefined();
  });

  it("surfaces a real candidate path (not a fabricated relative sibling) for an ambiguous bare-name link", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    store.upsertDocument({ workspaceId: WS, projectId: PROJ, actorId: ACTOR, path: "a/Note.md", title: "Note", content: "# Note\n\nfirst" });
    store.upsertDocument({ workspaceId: WS, projectId: PROJ, actorId: ACTOR, path: "b/Note.md", title: "Note", content: "# Note\n\nsecond" });
    const source = store.upsertDocument({ workspaceId: WS, projectId: PROJ, actorId: ACTOR, path: "c/Source.md", title: "Source", content: "# Source\n\nSee [[Note]]." });

    const { documents, revisionsById } = scopedDocs(store);
    const link = extractDocumentInterlinks(documents, revisionsById).find(
      (l) => l.fromDocumentId === source.document.id && l.kind === "wiki"
    );

    expect(link).toBeDefined();
    expect(link?.resolved).toBe(false);
    expect(link?.toDocumentId).toBeUndefined();
    // Pre-fix this was the fabricated relative sibling "c/Note" (exists in neither candidate set);
    // now it points at a real candidate path that actually exists.
    expect(link?.toPath).not.toBe("c/Note");
    expect(documents.some((doc) => doc.path === link?.toPath)).toBe(true);
  });
});

describe("buildBacklinkIndex", () => {
  it("inverts resolved interlinks into documentId -> inbound links", () => {
    const { store, aId, bId } = seedLinkedDocs();
    const { documents, revisionsById } = scopedDocs(store);
    const index = buildBacklinkIndex(extractDocumentInterlinks(documents, revisionsById));

    const backlinksToB = index.get(bId) ?? [];
    expect(backlinksToB.length).toBeGreaterThanOrEqual(1);
    expect(backlinksToB.every((link) => link.fromDocumentId === aId && link.resolved)).toBe(true);
  });

  it("excludes unresolved (dangling) links — they are outgoing references, not backlinks", () => {
    const dangling = buildBacklinkIndex([
      { fromDocumentId: "a", fromPath: "notes/a.md", toPath: "notes/ghost", kind: "wiki", resolved: false }
    ]);
    expect(dangling.size).toBe(0);
  });

  it("groups multiple inbound links to the same target", () => {
    const index = buildBacklinkIndex([
      { fromDocumentId: "a", fromPath: "a.md", toPath: "t", toDocumentId: "t", kind: "wiki", resolved: true },
      { fromDocumentId: "c", fromPath: "c.md", toPath: "t", toDocumentId: "t", kind: "markdown", resolved: true }
    ]);
    expect((index.get("t") ?? []).map((link) => link.fromDocumentId)).toEqual(["a", "c"]);
  });
});

describe("buildDocumentTree (pinned behavior, now exported)", () => {
  it("nests documents under folders, folders before documents", () => {
    const { store } = seedLinkedDocs();
    const { documents } = scopedDocs(store);
    const tree = buildDocumentTree(documents);
    const notes = tree.find((node) => node.type === "folder" && node.name === "notes");
    expect(notes).toBeTruthy();
    const childPaths = (notes?.children ?? []).map((child) => child.path).sort();
    expect(childPaths).toEqual(expect.arrayContaining(["notes/a.md", "notes/b.md"]));
    // At any level, folder nodes sort before document nodes.
    const firstDocIndex = tree.findIndex((node) => node.type === "document");
    const lastFolderIndex = tree.map((node) => node.type).lastIndexOf("folder");
    if (firstDocIndex !== -1 && lastFolderIndex !== -1) {
      expect(lastFolderIndex).toBeLessThan(firstDocIndex);
    }
  });
});

describe("buildDocumentProvenance", () => {
  const NOW = "2026-05-29T00:00:00.000Z";

  function provenanceInputs(store: InMemoryHubStore) {
    const snapshot = store.snapshot();
    return {
      documents: snapshot.documents.filter((doc) => doc.workspaceId === WS && doc.status === "active"),
      revisionsById: new Map(snapshot.documentRevisions.map((rev) => [rev.id, rev])),
      actorsById: new Map(snapshot.actors.map((actor) => [actor.id, actor])),
      receiptsById: new Map<UUID, ToolCallReceipt>()
    };
  }

  it("resolves the authoring agent from the current revision actor", () => {
    const { store, aId } = seedLinkedDocs();
    const inputs = provenanceInputs(store);
    const prov = buildDocumentProvenance({ ...inputs, now: NOW }).get(aId);
    expect(prov?.authoringActorId).toBe(ACTOR);
    expect(typeof prov?.authoringActorDisplayName).toBe("string");
    expect(prov?.authoringRuntimeFamily).toBeTruthy();
    expect(prov?.authoringSurface).toBeTruthy();
    expect(prov?.version).toBeGreaterThanOrEqual(1);
  });

  it("degrades to undefined authoring identity when the actor was rotated/removed (null-safe)", () => {
    const { store, aId } = seedLinkedDocs();
    const inputs = provenanceInputs(store);
    const prov = buildDocumentProvenance({ ...inputs, actorsById: new Map(), now: NOW }).get(aId);
    expect(prov?.documentId).toBe(aId);
    expect(prov?.authoringActorDisplayName).toBeUndefined();
    expect(prov?.authoringRuntimeFamily).toBeUndefined();
    expect(prov?.sessionId).toBeUndefined();
  });

  it("surfaces the producing run as sessionId from the source receipt, and undefined when GC'd", () => {
    const { store, aId } = seedLinkedDocs();
    const snapshot = store.snapshot();
    const doc = snapshot.documents.find((item) => item.id === aId)!;
    const revision = snapshot.documentRevisions.find((rev) => rev.id === doc.currentRevisionId)!;
    const receiptId = "rcpt_synth";
    const stitchedRevision: DocumentRevision = { ...revision, sourceReceiptId: receiptId };
    const synthReceipt = {
      id: receiptId,
      workspaceId: WS,
      projectId: PROJ,
      actorId: ACTOR,
      sessionId: "sess_run_42",
      toolName: "hub_create_document",
      riskLevel: "write",
      inputHash: "hash",
      status: "executed",
      startedAt: NOW
    } as ToolCallReceipt;

    const withSession = buildDocumentProvenance({
      documents: [doc],
      revisionsById: new Map([[stitchedRevision.id, stitchedRevision]]),
      actorsById: new Map(snapshot.actors.map((actor) => [actor.id, actor])),
      receiptsById: new Map([[receiptId, synthReceipt]]),
      now: NOW
    }).get(aId);
    expect(withSession?.sessionId).toBe("sess_run_42");

    // Same revision but the receipt aged out of the ledger -> sessionId degrades to undefined.
    const withoutReceipt = buildDocumentProvenance({
      documents: [doc],
      revisionsById: new Map([[stitchedRevision.id, stitchedRevision]]),
      actorsById: new Map(),
      receiptsById: new Map<UUID, ToolCallReceipt>(),
      now: NOW
    }).get(aId);
    expect(withoutReceipt?.sessionId).toBeUndefined();
  });

  it("computes age-based staleness and a reindex-needed signal from doctored timestamps", () => {
    const { store, aId } = seedLinkedDocs();
    const snapshot = store.snapshot();
    const realDoc = snapshot.documents.find((item) => item.id === aId)!;
    const staleDoc: DocumentRecord = {
      ...realDoc,
      updatedAt: "2026-01-01T00:00:00.000Z", // ~148 days before NOW
      lastIndexedAt: "2025-12-01T00:00:00.000Z" // indexed before the last edit
    };
    const prov = buildDocumentProvenance({
      documents: [staleDoc],
      revisionsById: new Map(snapshot.documentRevisions.map((rev) => [rev.id, rev])),
      actorsById: new Map(snapshot.actors.map((actor) => [actor.id, actor])),
      receiptsById: new Map<UUID, ToolCallReceipt>(),
      now: NOW,
      staleAfterDays: 30
    }).get(aId);
    expect(prov?.ageDays).toBeGreaterThan(30);
    expect(prov?.isStale).toBe(true);
    expect(prov?.needsReindex).toBe(true);
  });

  it("flags a never-indexed document (no lastIndexedAt) as needsReindex", () => {
    const { store, aId } = seedLinkedDocs();
    const snapshot = store.snapshot();
    const realDoc = snapshot.documents.find((item) => item.id === aId)!;
    const neverIndexed: DocumentRecord = { ...realDoc, updatedAt: NOW, lastIndexedAt: undefined };
    const prov = buildDocumentProvenance({
      documents: [neverIndexed],
      revisionsById: new Map(snapshot.documentRevisions.map((rev) => [rev.id, rev])),
      actorsById: new Map(snapshot.actors.map((actor) => [actor.id, actor])),
      receiptsById: new Map<UUID, ToolCallReceipt>(),
      now: NOW
    }).get(aId);
    expect(prov?.lastIndexedAt).toBeUndefined();
    expect(prov?.needsReindex).toBe(true);
  });

  it("treats a freshly written doc as not stale and not needing reindex", () => {
    const { store, aId } = seedLinkedDocs();
    const snapshot = store.snapshot();
    const realDoc = snapshot.documents.find((item) => item.id === aId)!;
    const freshDoc: DocumentRecord = {
      ...realDoc,
      updatedAt: NOW,
      lastIndexedAt: NOW
    };
    const prov = buildDocumentProvenance({
      documents: [freshDoc],
      revisionsById: new Map(snapshot.documentRevisions.map((rev) => [rev.id, rev])),
      actorsById: new Map(snapshot.actors.map((actor) => [actor.id, actor])),
      receiptsById: new Map<UUID, ToolCallReceipt>(),
      now: NOW
    }).get(aId);
    expect(prov?.isStale).toBe(false);
    expect(prov?.needsReindex).toBe(false);
  });
});
