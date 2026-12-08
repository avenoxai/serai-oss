import {
  computeDocumentGraphLayout,
  mergeObsidianFrontmatterNormalized,
  splitObsidianFrontmatter,
  updateObsidianFrontmatter,
  type DocumentBacklink,
  type DocumentGardenerPlanResult,
  type DocumentGardenerRecommendation,
  type DocumentGardenerRecommendationAction,
  type DocumentGardenerRecommendationSeverity,
  type ObsidianFrontmatterEdit,
  type DocumentGraphEdge,
  type DocumentGraphNode,
  type DocumentInterlink,
  type DocumentProvenance,
  type DocumentRecord,
  type DocumentRevision,
  type DocumentTreeNode
} from "@serai/core";
import { authorizeWebViewer, isWriteCapableRole } from "../actor-auth";
import { flushRuntimeStore, loadRuntimeStore, loadRuntimeStoreSnapshot, type RuntimeRefreshOptions } from "../runtime-store";
import { requireWebScope } from "../scope-resolver";
import { bfsNeighborhood } from "../graph/document-graph-view";
import { resolveDocumentByPath } from "../document-resolve";
import { getRequestDbClient } from "../request-context";

// The documents surface renders an Obsidian-style browser for "agent managers": a folder tree of
// every document VISIBLE TO THE VIEWER, a reader/editor pane, and oversight panels (backlinks +
// provenance). Reads are keyed by the session viewer's ownerId (resolved by authorizeWebViewer —
// the verified Supabase user, NOT the workspace owner from scope). Writes are attributed to the
// viewer's owned seat actorId (fails closed in the store's per-actor access check if absent).

// loadStore mirrors the war-room DAO: createRuntimeStore selects SupabaseHubStore / JsonlHubStore /
// InMemoryHubStore by env; durable backends expose refresh() and must be hydrated before snapshot.
//
// DELIBERATELY NOT loadRuntimeStoreSnapshot — even the read paths here MUST keep a per-request store.
// The document read methods (store.listDocuments / getDocumentContent / getDocumentBacklinks /
// getDocumentProvenance / planDocumentGardener / buildDocumentGraph / searchDocumentsSemantic) each
// call appendRetrievalReceipt, which MUTATES the store's in-memory dataset (see
// packages/core store: `result.retrievalReceipt = this.appendRetrievalReceipt(...)`). A shared
// snapshot instance would accumulate one request's retrieval receipts and race a concurrent read,
// violating the loadRuntimeStoreSnapshot never-mutated contract. The save paths additionally flush.
async function loadStore(scope: { workspaceId?: string; projectId?: string }, options?: RuntimeRefreshOptions) {
  return loadRuntimeStore(scope, options);
}

// Read paths hydrate only the facets they consume: document rows live in "knowledge", and the
// audience gate (resourceMarkings / resourceShareGrants / resourceCrewMembers) plus provenance
// receipts live in "governance" — dropping governance would silently mis-gate seat-private and
// share-granted docs, so it is load-bearing, not optional. The two save paths stay on a FULL
// refresh: upsertDocument appends a resource version whose parent lookup needs the complete
// version ledger (hydrating without it forks the version chain — see SupabaseRefreshSectionName).
const DOCUMENT_READ_SECTIONS: RuntimeRefreshOptions["sections"] = ["knowledge", "governance"];
const GARDENER_RECOMMENDATION_LIMIT = 8;

export type DocumentSummary = {
  id: string;
  path: string;
  title: string;
  kind: DocumentRecord["kind"];
  status: DocumentRecord["status"];
  updatedAt: string;
  sourceManaged?: SourceManagedDocument;
};

export type SourceManagedDocument = {
  type: "obsidian-vault";
  contextSourceId: string;
};

export type DocumentsDashboard = {
  source: "demo" | "supabase";
  workspaceId: string;
  projectId?: string;
  // Whether the viewer's resolved identity is a real seat with potential write access. The write
  // API still enforces per-actor permission; this only decides whether to show authoring affordances.
  viewerCanWrite: boolean;
  tree: DocumentTreeNode[];
  documents: DocumentSummary[];
  provenance: Record<string, DocumentProvenance>;
  gardener: DocumentGardenerPreview;
};

export type DocumentGardenerSummary = DocumentGardenerPlanResult["summary"];

export type DocumentGardenerSignal = {
  id: string;
  action: DocumentGardenerRecommendationAction;
  severity: DocumentGardenerRecommendationSeverity;
  documentId: string;
  relatedDocumentId?: string;
  path?: string;
  title?: string;
  relatedPath?: string;
  reason: string;
};

export type DocumentGardenerPreview = {
  summary: DocumentGardenerSummary;
  recommendations: DocumentGardenerSignal[];
};

export class SourceManagedDocumentError extends Error {
  status = 403;

  constructor() {
    super("Document is managed by Obsidian vault sync and is read-only in the web editor.");
  }
}

function sourceManagedFor(dataset: { contextSources: Array<{ id: string; type: string }> }, document: DocumentRecord): SourceManagedDocument | undefined {
  if (!document.contextSourceId) return undefined;
  const source = dataset.contextSources.find((item) => item.id === document.contextSourceId);
  return source?.type === "obsidian-vault" ? { type: "obsidian-vault", contextSourceId: source.id } : undefined;
}

function toSummary(dataset: { contextSources: Array<{ id: string; type: string }> }, document: DocumentRecord): DocumentSummary {
  return {
    id: document.id,
    path: document.path,
    title: document.title,
    kind: document.kind,
    status: document.status,
    updatedAt: document.updatedAt,
    sourceManaged: sourceManagedFor(dataset, document)
  };
}

function metadataString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function toGardenerSignal(
  recommendation: DocumentGardenerRecommendation,
  documentsById: Map<string, DocumentSummary>
): DocumentGardenerSignal {
  const document = documentsById.get(recommendation.documentId);
  const relatedDocument = recommendation.relatedDocumentId ? documentsById.get(recommendation.relatedDocumentId) : undefined;
  return {
    id: recommendation.id,
    action: recommendation.action,
    severity: recommendation.severity,
    documentId: recommendation.documentId,
    relatedDocumentId: recommendation.relatedDocumentId,
    path: document?.path ?? metadataString(recommendation.metadata?.path),
    title: document?.title,
    relatedPath: relatedDocument?.path ?? metadataString(recommendation.metadata?.relatedPath) ?? metadataString(recommendation.metadata?.compiledPath),
    reason: recommendation.reason
  };
}

export async function getDocumentsDashboard(
  input: { workspaceId?: string; projectId?: string; status?: "active" | "archived" | "all" } = {}
): Promise<DocumentsDashboard> {
  const db = await getRequestDbClient();
  const scope = await requireWebScope(db, input);
  const { workspaceId, projectId } = scope;
  const store = await loadStore({ workspaceId, projectId }, { sections: DOCUMENT_READ_SECTIONS });
  const dataset = store.snapshot();
  const { ownerId, ownedSeatId, viewer } = await authorizeWebViewer(db, dataset, { workspaceId, projectId });
  const status = input.status ?? "active";

  const inventory = store.listDocuments({ workspaceId, projectId, ownerId, surface: "web", status });
  const provenance = store.getDocumentProvenance({ workspaceId, projectId, ownerId, surface: "web", status });
  const provenanceById: Record<string, DocumentProvenance> = {};
  for (const entry of provenance.items) provenanceById[entry.documentId] = entry;

  const documents = inventory.documents.map((document) => toSummary(dataset, document));
  const documentsById = new Map(documents.map((document) => [document.id, document] as const));
  const gardener = store.planDocumentGardener({
    workspaceId,
    projectId,
    ownerId,
    surface: "web",
    status
  });

  return {
    source: db.kind === "supabase" ? "supabase" : "demo",
    workspaceId,
    projectId,
    // T1-17: the write affordance reflects the viewer's ROLE, not mere seat presence —
    // a viewer-role member with a seat must not be shown save/edit affordances.
    viewerCanWrite: ownedSeatId != null && isWriteCapableRole(viewer.role),
    tree: inventory.tree,
    documents,
    provenance: provenanceById,
    gardener: {
      summary: gardener.summary,
      recommendations: gardener.recommendations
        .slice(0, GARDENER_RECOMMENDATION_LIMIT)
        .map((recommendation) => toGardenerSignal(recommendation, documentsById))
    }
  };
}

// One outgoing link FROM the open document that resolves to a readable target. toDocumentId is only
// ever a document in the viewer's gated inventory (interlinks resolve toDocumentId only against the
// gated path map), so emitting it cannot leak a hidden doc — same guarantee the backlinks card ships.
export type OutgoingLinkView = {
  toDocumentId: string;
  toPath: string;
  title?: string;
  label?: string;
  kind: DocumentInterlink["kind"];
  anchor?: string;
  embedded?: boolean;
};

// A dangling link from the open document that did not resolve to a readable target. Rendered by its
// own link text only (the viewer's own doc wrote it) — non-navigable, never carries a documentId.
export type UnresolvedLinkView = {
  toPath: string;
  label?: string;
  kind: DocumentInterlink["kind"];
  resolutionReason?: string;
};

// Parsed YAML frontmatter for the Properties card. `properties` excludes the reserved
// tags/aliases/cssclasses keys (surfaced separately as chips) to avoid double-display.
export type DocumentMetaView = {
  properties: Record<string, unknown>;
  tags: string[];
  aliases: string[];
  cssclasses: string[];
  parseError?: string;
};

export type DocumentDetail = {
  source: "demo" | "supabase";
  document: DocumentRecord;
  revision: DocumentRevision;
  content: string;
  backlinks: DocumentBacklink[];
  outgoingLinks: OutgoingLinkView[];
  unresolvedLinks: UnresolvedLinkView[];
  meta: DocumentMetaView;
  provenance?: DocumentProvenance;
  sourceManaged?: SourceManagedDocument;
};

// Frontmatter keys surfaced as dedicated chips (tags/aliases/cssclasses), excluded from the generic
// properties list so they are not shown twice. Includes the singular aliases Obsidian also accepts.
const RESERVED_FRONTMATTER_KEYS = new Set(["tags", "tag", "aliases", "alias", "cssclasses", "cssclass"]);

// Project the open document's outgoing interlinks (already computed over the viewer's gated
// inventory) into resolved (navigable) + unresolved (dangling) views, de-duplicated. A resolved
// link's toDocumentId is guaranteed to be in `documentsById` (the gated set) by extractDocumentInterlinks.
export function projectOutgoingLinks(
  interlinks: DocumentInterlink[],
  documentId: string,
  documentsById: Map<string, DocumentRecord>
): { outgoingLinks: OutgoingLinkView[]; unresolvedLinks: UnresolvedLinkView[] } {
  const outgoingLinks: OutgoingLinkView[] = [];
  const unresolvedLinks: UnresolvedLinkView[] = [];
  const seenResolved = new Set<string>();
  const seenUnresolved = new Set<string>();
  for (const link of interlinks) {
    if (link.fromDocumentId !== documentId) continue;
    if (link.resolved && link.toDocumentId) {
      const key = `${link.toDocumentId}#${link.anchor ?? ""}`;
      if (seenResolved.has(key)) continue;
      seenResolved.add(key);
      const target = documentsById.get(link.toDocumentId);
      outgoingLinks.push({
        toDocumentId: link.toDocumentId,
        toPath: target?.path ?? link.toPath,
        title: target?.title,
        label: link.label,
        kind: link.kind,
        anchor: link.anchor,
        embedded: link.embedded
      });
    } else {
      const key = `${link.toPath}|${link.label ?? ""}`;
      if (seenUnresolved.has(key)) continue;
      seenUnresolved.add(key);
      unresolvedLinks.push({
        toPath: link.toPath,
        label: link.label,
        kind: link.kind,
        resolutionReason: link.resolutionReason
      });
    }
  }
  return { outgoingLinks, unresolvedLinks };
}

// Parse a document's YAML frontmatter into the Properties-card view, stripping the reserved
// chip keys from the generic property list. Malformed YAML degrades to empty + a parseError note.
export function documentMetaFromContent(content: string, metadata?: Record<string, unknown>): DocumentMetaView {
  const parsed = splitObsidianFrontmatter(content);
  const normalized = mergeObsidianFrontmatterNormalized(parsed, metadata);
  const properties: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(normalized.properties)) {
    if (!RESERVED_FRONTMATTER_KEYS.has(key)) properties[key] = value;
  }
  return {
    properties,
    tags: normalized.tags,
    aliases: normalized.aliases,
    cssclasses: normalized.cssclasses,
    parseError: parsed.parseError
  };
}

// Full content + oversight for one document. Throws (via the store's audience gate) if the viewer
// cannot read it — the API route maps that to a 403/404 so existence is not leaked.
export async function getDocumentDetail(
  input: { workspaceId?: string; projectId?: string; documentId: string; revisionId?: string }
): Promise<DocumentDetail> {
  const db = await getRequestDbClient();
  const scope = await requireWebScope(db, input);
  const { workspaceId, projectId } = scope;
  const store = await loadStore({ workspaceId, projectId }, { sections: DOCUMENT_READ_SECTIONS });
  const { ownerId } = await authorizeWebViewer(db, store.snapshot(), { workspaceId, projectId });

  // getDocumentContent runs the audience gate and THROWS if the document is not readable, so every
  // projection below only runs for a visible document (the route maps a throw to a static 404).
  const content = store.getDocumentContent({ workspaceId, projectId, ownerId, surface: "web", documentId: input.documentId, revisionId: input.revisionId });
  const backlinks = store.getDocumentBacklinks({ workspaceId, projectId, ownerId, surface: "web", documentId: input.documentId });
  const provenance = store.getDocumentProvenance({ workspaceId, projectId, ownerId, surface: "web", documentId: input.documentId });

  // Outgoing + unresolved links: the gated inventory already carries this document's interlinks
  // (extractDocumentInterlinks runs over the viewer's visible set), so projecting them is the same
  // audience guarantee as the backlinks card — an extra inventory pass we accept for the oversight value.
  const inventory = store.listDocuments({ workspaceId, projectId, ownerId, surface: "web", status: "active" });
  const documentsById = new Map(inventory.documents.map((document) => [document.id, document] as const));
  const { outgoingLinks, unresolvedLinks } = projectOutgoingLinks(inventory.interlinks, input.documentId, documentsById);

  return {
    source: db.kind === "supabase" ? "supabase" : "demo",
    document: content.document,
    revision: content.revision,
    content: content.content,
    backlinks: backlinks.backlinks,
    outgoingLinks,
    unresolvedLinks,
    meta: documentMetaFromContent(content.content, content.revision.metadata ?? content.document.metadata),
    provenance: provenance.items[0],
    sourceManaged: sourceManagedFor(store.snapshot(), content.document)
  };
}

export type DocumentTagCount = { tag: string; count: number };

// All frontmatter tags across the documents VISIBLE TO THE VIEWER, with how many notes carry each,
// for the dedicated tag-index page. Audience-gated: built from the same gated inventory the reader
// uses, reading each visible document's current-revision frontmatter. Sorted by count desc, then tag.
export async function getDocumentTags(
  input: { workspaceId?: string; projectId?: string } = {}
): Promise<{ source: "demo" | "supabase"; tags: DocumentTagCount[] }> {
  const db = await getRequestDbClient();
  const scope = await requireWebScope(db, input);
  const { workspaceId, projectId } = scope;
  const store = await loadStore({ workspaceId, projectId }, { sections: DOCUMENT_READ_SECTIONS });
  const { ownerId } = await authorizeWebViewer(db, store.snapshot(), { workspaceId, projectId });

  const inventory = store.listDocuments({ workspaceId, projectId, ownerId, surface: "web", status: "active" });
  const revisionsById = new Map(store.snapshot().documentRevisions.map((revision) => [revision.id, revision] as const));
  const counts = new Map<string, number>();
  for (const document of inventory.documents) {
    const revision = revisionsById.get(document.currentRevisionId);
    if (!revision) continue;
    for (const tag of documentMetaFromContent(revision.content, revision.metadata ?? document.metadata).tags) {
      counts.set(tag, (counts.get(tag) ?? 0) + 1);
    }
  }
  const tags = [...counts.entries()]
    .map(([tag, count]) => ({ tag, count }))
    .sort((left, right) => right.count - left.count || left.tag.localeCompare(right.tag));
  return { source: db.kind === "supabase" ? "supabase" : "demo", tags };
}

export type DocumentSearchHit = { documentId: string; path: string; title: string; snippet: string; score: number };

// Quick-switcher / search-pane results. Semantic when a vector backend is present, keyword
// otherwise; both audience-gated. De-duplicated to one row per document (best-ranked chunk).
export async function searchDocumentsForViewer(
  input: { workspaceId?: string; projectId?: string; query: string; maxItems?: number }
): Promise<{ source: "demo" | "supabase"; hits: DocumentSearchHit[] }> {
  const db = await getRequestDbClient();
  const scope = await requireWebScope(db, input);
  const { workspaceId, projectId } = scope;
  if (!input.query.trim()) return { source: db.kind === "supabase" ? "supabase" : "demo", hits: [] };
  const store = await loadStore({ workspaceId, projectId }, { sections: DOCUMENT_READ_SECTIONS });
  const { ownerId } = await authorizeWebViewer(db, store.snapshot(), { workspaceId, projectId });

  const result = await store.searchDocumentsSemantic({ workspaceId, projectId, ownerId, surface: "web", query: input.query, maxItems: input.maxItems ?? 20 });
  const seen = new Set<string>();
  const hits: DocumentSearchHit[] = [];
  for (const item of result.items) {
    if (seen.has(item.document.id)) continue;
    seen.add(item.document.id);
    hits.push({
      documentId: item.document.id,
      path: item.document.path,
      title: item.document.title,
      snippet: item.chunk.content.slice(0, 200),
      score: item.score
    });
  }
  return { source: db.kind === "supabase" ? "supabase" : "demo", hits };
}

export type SaveDocumentInput = {
  workspaceId?: string;
  projectId?: string;
  documentId?: string;
  parentRevisionId?: string;
  path?: string;
  title?: string;
  content: string;
};

// The web wall for a document write, for the route to run BEFORE it validates the body's shape:
// a caller with no write-capable seat in the scope is refused without learning which bodies the
// save accepts. It reads only the kernel facet (seats and roles) from the shared never-mutated
// snapshot, so a refused or malformed request never pays the full refresh a save needs. The save
// paths below keep their own wall over the store they write to; this one decides nothing for them.
export async function authorizeDocumentWrite(input: { workspaceId?: string; projectId?: string }): Promise<void> {
  const db = await getRequestDbClient();
  const { workspaceId, projectId } = await requireWebScope(db, input);
  const kernel = await loadRuntimeStoreSnapshot({ workspaceId, projectId }, { sections: ["kernel"] });
  await authorizeWebViewer(db, kernel.snapshot(), { workspaceId, projectId, requireWrite: true });
}

// In-browser authoring. The write is attributed to the viewer's owned seat actorId; the store's
// resolveActorAccess fails closed if that identity lacks write permission in the workspace.
export async function saveDocument(
  input: SaveDocumentInput
): Promise<{ source: "demo" | "supabase"; document: DocumentRecord; revision: DocumentRevision; created: boolean }> {
  const db = await getRequestDbClient();
  const scope = await requireWebScope(db, input);
  const { workspaceId, projectId } = scope;
  const store = await loadStore({ workspaceId, projectId });
  // T1-17: defense in depth — the web wall requires a write-capable role before the
  // store-side actor checks run, matching every other governed web mutation.
  const { ownerId, actorId } = await authorizeWebViewer(db, store.snapshot(), { workspaceId, projectId, requireWrite: true });
  if (input.documentId) {
    const existing = store.getDocumentContent({ workspaceId, projectId, ownerId, surface: "web", documentId: input.documentId });
    if (sourceManagedFor(store.snapshot(), existing.document)) throw new SourceManagedDocumentError();
  }

  const result = store.upsertDocument({
    workspaceId,
    projectId,
    actorId,
    documentId: input.documentId,
    parentRevisionId: input.parentRevisionId,
    path: input.path,
    title: input.title,
    content: input.content
  });
  await flushRuntimeStore(store);
  return { source: db.kind === "supabase" ? "supabase" : "demo", document: result.document, revision: result.revision, created: result.created };
}

// Structured frontmatter edit, applied SERVER-SIDE: load the open document's current content (gated),
// round-trip the frontmatter via updateObsidianFrontmatter, and save the result as a new revision.
// Keeping the YAML round-trip here (not the client) means the browser bundle never imports core's
// Node-dependent barrel. Same source-managed + optimistic-concurrency guards as saveDocument.
export async function saveDocumentFrontmatter(
  input: { workspaceId?: string; projectId?: string; documentId: string; parentRevisionId?: string; edit: ObsidianFrontmatterEdit }
): Promise<{ source: "demo" | "supabase"; document: DocumentRecord; revision: DocumentRevision; created: boolean }> {
  const db = await getRequestDbClient();
  const scope = await requireWebScope(db, input);
  const { workspaceId, projectId } = scope;
  const store = await loadStore({ workspaceId, projectId });
  const { ownerId, actorId } = await authorizeWebViewer(db, store.snapshot(), { workspaceId, projectId, requireWrite: true });

  // Gated read of the current content — throws (mapped to 404 upstream) if not visible.
  const current = store.getDocumentContent({ workspaceId, projectId, ownerId, surface: "web", documentId: input.documentId });
  if (sourceManagedFor(store.snapshot(), current.document)) throw new SourceManagedDocumentError();
  const nextContent = updateObsidianFrontmatter(current.content, input.edit);

  const result = store.upsertDocument({
    workspaceId,
    projectId,
    actorId,
    documentId: input.documentId,
    parentRevisionId: input.parentRevisionId,
    // Preserve the canonical path/title — a frontmatter edit must never re-derive a provisional path.
    path: current.document.path,
    title: current.document.title,
    content: nextContent
  });
  await flushRuntimeStore(store);
  return { source: db.kind === "supabase" ? "supabase" : "demo", document: result.document, revision: result.revision, created: result.created };
}

export type DocumentGraphView = {
  source: "demo" | "supabase";
  // Gated graph nodes carrying a deterministic {x,y} from the pure core layout.
  nodes: Array<DocumentGraphNode & { x: number; y: number }>;
  edges: DocumentGraphEdge[];
  truncated: boolean;
  // Echoed ONLY when the requested doc is visible to the viewer (see the leak guard below).
  focusId?: string;
};

// The note-link graph for documents VISIBLE TO THE VIEWER. Nodes/edges come from the audience-gated
// store.buildDocumentGraph (keyed by the viewer's ownerId — never both ids undefined, which would
// fall to the unauthenticated viewer path); positions are computed by the pure core layout.
// focusId is echoed ONLY when the requested document survives the audience gate — the same non-leak
// guard as getDocumentBacklinks echoing `document` only when visible. A viewer cannot distinguish
// "does not exist" from "exists but not readable".
export async function getDocumentGraph(
  input: { workspaceId?: string; projectId?: string; focusDocumentId?: string } = {}
): Promise<DocumentGraphView> {
  const db = await getRequestDbClient();
  const scope = await requireWebScope(db, input);
  const { workspaceId, projectId } = scope;
  const store = await loadStore({ workspaceId, projectId }, { sections: DOCUMENT_READ_SECTIONS });
  const { ownerId } = await authorizeWebViewer(db, store.snapshot(), { workspaceId, projectId });

  const result = store.buildDocumentGraph({ workspaceId, projectId, ownerId, surface: "web" });
  const positions = computeDocumentGraphLayout(result.nodes);
  const nodes = result.nodes.map((node) => ({
    ...node,
    x: positions[node.id]?.x ?? 0,
    y: positions[node.id]?.y ?? 0
  }));
  const focusId =
    input.focusDocumentId && result.nodes.some((node) => node.id === input.focusDocumentId)
      ? input.focusDocumentId
      : undefined;

  return {
    source: db.kind === "supabase" ? "supabase" : "demo",
    nodes,
    edges: result.edges,
    truncated: result.truncated,
    focusId
  };
}

export type DocumentLocalGraphView = DocumentGraphView & { depth: number };

// The LOCAL (neighborhood) graph: the focus document plus everything within `depth` undirected hops,
// over the viewer's audience-gated graph. Mirrors getDocumentGraph's non-leak guards exactly — the
// full graph is already gated (buildDocumentGraph keys on ownerId), the BFS expands ONLY over the
// emitted (gated) edge set, and focusId is echoed only when the focus survives the gate. A focus the
// viewer cannot read yields an empty graph (indistinguishable from "no neighborhood" — no leak).
export async function getDocumentLocalGraph(
  input: { workspaceId?: string; projectId?: string; focusDocumentId: string; depth?: number }
): Promise<DocumentLocalGraphView> {
  const db = await getRequestDbClient();
  const scope = await requireWebScope(db, input);
  const { workspaceId, projectId } = scope;
  const store = await loadStore({ workspaceId, projectId }, { sections: DOCUMENT_READ_SECTIONS });
  const { ownerId } = await authorizeWebViewer(db, store.snapshot(), { workspaceId, projectId });
  const source = db.kind === "supabase" ? "supabase" : "demo";
  const depth = Math.max(1, Math.min(4, Math.trunc(input.depth ?? 2)));

  const result = store.buildDocumentGraph({ workspaceId, projectId, ownerId, surface: "web" });
  // Focus absent from the gated node set → empty graph, no focusId echo (the existence-leak guard).
  if (!result.nodes.some((node) => node.id === input.focusDocumentId)) {
    return { source, nodes: [], edges: [], truncated: false, focusId: undefined, depth };
  }

  const keep = bfsNeighborhood(result.edges, input.focusDocumentId, depth);
  const subNodes = result.nodes.filter((node) => keep.has(node.id));
  const subEdges = result.edges.filter((edge) => keep.has(edge.source) && keep.has(edge.target));
  // Recompute degree within the rendered subgraph so a kept node whose neighbours were not pulled in
  // reports its WITHIN-GRAPH degree — keeping the displayed node size consistent with drawn edges.
  const degree = new Map<string, number>();
  for (const edge of subEdges) {
    degree.set(edge.source, (degree.get(edge.source) ?? 0) + 1);
    degree.set(edge.target, (degree.get(edge.target) ?? 0) + 1);
  }
  const sizedNodes = subNodes.map((node) => ({ ...node, degree: degree.get(node.id) ?? 0 }));
  const positions = computeDocumentGraphLayout(sizedNodes);
  const nodes = sizedNodes.map((node) => ({ ...node, x: positions[node.id]?.x ?? 0, y: positions[node.id]?.y ?? 0 }));

  return { source, nodes, edges: subEdges, truncated: result.truncated, focusId: input.focusDocumentId, depth };
}

export type DocumentPreview = { source: "demo" | "supabase"; title: string; path: string; excerpt: string };

// Pure: a short PLAIN-TEXT excerpt for the link hover-preview. Strips frontmatter + collapses markdown
// syntax (code, links, headings, list/quote markers, emphasis) to running text, then word-trims to
// maxChars. Plain text only — the popover renders it React-escaped, so no HTML/sanitizer path exists.
export function buildDocumentExcerpt(content: string, maxChars = 280): string {
  const { body } = splitObsidianFrontmatter(content);
  const text = body
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/~~~[\s\S]*?~~~/g, " ")
    .replace(/`[^`]*`/g, " ")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    // Wikilinks and embeds (a leading `!`): keep the label/target text, drop the brackets and `!`.
    .replace(/!?\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, (_match, target: string, label?: string) => label ?? target)
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^[ \t]*#{1,6}[ \t]+/gm, "")
    .replace(/^[ \t]*>+[ \t]?/gm, "")
    .replace(/^[ \t]*[-*+][ \t]+/gm, "")
    .replace(/[*_~]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars).replace(/\s+\S*$/, "")}…`;
}

// Gated excerpt + title for the link hover-preview. Resolves a wikilink `?path=` to a documentId
// within the viewer's gated inventory (a path the viewer cannot see resolves to nothing → throws),
// then reads it through the same audience gate as the reader. The route maps any throw to the SAME
// static 404 the content route uses, so a forbidden target is indistinguishable from a missing one.
export async function getDocumentPreview(
  input: { workspaceId?: string; projectId?: string; path?: string; documentId?: string }
): Promise<DocumentPreview> {
  const db = await getRequestDbClient();
  const scope = await requireWebScope(db, input);
  const { workspaceId, projectId } = scope;
  const store = await loadStore({ workspaceId, projectId }, { sections: DOCUMENT_READ_SECTIONS });
  const { ownerId } = await authorizeWebViewer(db, store.snapshot(), { workspaceId, projectId });

  let documentId = input.documentId;
  if (!documentId) {
    if (!input.path) throw new Error("Document not found.");
    // Resolve within the gated inventory using the SAME resolver the reader's ?path= click uses
    // (exact → normalized → unique basename), so a hover preview never resolves a link a click can't.
    const inventory = store.listDocuments({ workspaceId, projectId, ownerId, surface: "web", status: "active" });
    const match = resolveDocumentByPath(inventory.documents, input.path);
    if (!match) throw new Error("Document not found.");
    documentId = match.id;
  }

  // Gated read — throws if the document is not visible to the viewer (mapped to a static 404 upstream).
  const content = store.getDocumentContent({ workspaceId, projectId, ownerId, surface: "web", documentId });
  return {
    source: db.kind === "supabase" ? "supabase" : "demo",
    title: content.document.title,
    path: content.document.path,
    excerpt: buildDocumentExcerpt(content.content)
  };
}
