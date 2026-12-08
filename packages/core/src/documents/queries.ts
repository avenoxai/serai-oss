import { sha256 } from "../receipt.js";
import { countTokens } from "../tokenizer.js";
import { knobNumber } from "../tuning/index.js";
import { isoInstantToEpochNanos } from "../iso-instant.js";
import { mergeObsidianFrontmatterNormalized, splitObsidianFrontmatter } from "../frontmatter.js";
import { resolveObsidianLink } from "../obsidian-links.js";
import {
  applyDocumentGraphDegrees,
  clampDocumentContextMaxChunks,
  clampDocumentSearchMaxItems,
  documentMatchesContextSource,
  loadReadableContextRevision,
  readableDocumentSearchCorpus,
  buildDocumentLinkIndex,
  rawDocumentStaleness,
  canReadDocument,
  canReadDocumentRevision,
  assertCanReadDocumentRevision,
  createDocumentLineDiff,
  createRetrievalReceipt,
  currentRevision,
  DEFAULT_DOCUMENT_GRAPH_MAX_NODES,
  DOCUMENT_FACET_KEYS,
  DOCUMENT_FACET_TOKEN,
  historyPayloadBytes,
  inScope,
  parsedLinksForRevision,
  rankChunks,
  redactInvisibleParentDiffMetadata,
  redactRevisionForRead,
  resolveDocumentLinkPath,
  resolveSinceLowerBoundMs,
  splitDocumentLines,
  visibleDocument,
  visibleParentRevision
} from "./internal.js";
import type { DocumentGraphEdge, DocumentGraphNode } from "../document-graph.js";
import type {
  DocumentBacklink,
  DocumentBacklinkInput,
  DocumentBacklinkResult,
  DocumentContentResult,
  DocumentContextInput,
  DocumentContextResult,
  DocumentContextSemanticInput,
  DocumentGraphInput,
  DocumentGraphResult,
  DocumentHistoryInput,
  DocumentHistoryResult,
  DocumentInterlink,
  DocumentInventoryInput,
  DocumentInventoryResult,
  DocumentLineRangeInput,
  DocumentLineRangeResult,
  DocumentProvenance,
  DocumentProvenanceInput,
  DocumentProvenanceResult,
  DocumentReadInput,
  DocumentSearchFacets,
  DocumentSearchInput,
  DocumentSearchResult,
  DocumentSemanticSearchInput,
  DocumentTreeNode,
  ParsedDocumentSearchQuery
} from "./types.js";
import type {
  AgentSurface,
  ContextBundleInput,
  DocumentChunk,
  DocumentKind,
  DocumentRecord,
  DocumentRevision,
  DocumentStatus,
  HubActor,
  HubDataset,
  ToolCallReceipt,
  UUID
} from "../types.js";

export function extractDocumentInterlinks(documents: DocumentRecord[], revisionsById: Map<UUID, DocumentRevision>): DocumentInterlink[] {
  const index = buildDocumentLinkIndex(documents);
  const links: DocumentInterlink[] = [];
  for (const document of documents) {
    const revision = revisionsById.get(document.currentRevisionId);
    if (!revision) continue;
    // Write-time cache (revision metadata) or per-revision memo — never a full-content re-parse
    // on the hot path. Resolution below stays live against the current index, so a link to a note
    // created AFTER this revision was written still resolves correctly.
    for (const parsed of parsedLinksForRevision(revision)) {
      const resolution = resolveObsidianLink(index, document.path, parsed);
      const unresolvedPath = resolution.status !== "ambiguous" ? resolution.path : undefined;
      // Use the resolver's vault-global path for ANY resolved link, not just alias matches. A bare
      // name link `[[Note]]` from a subfolder resolves to the note's real path, but the legacy
      // relative resolver would fabricate a sibling path that contradicts the resolved toDocumentId.
      // For an AMBIGUOUS match, surface a real candidate path rather than fabricating a relative
      // sibling that exists in neither candidate set. Fall back to the relative/target path only when
      // the link is genuinely unresolved/skipped.
      const toPath =
        resolution.status === "resolved"
          ? resolution.path
          : resolution.status === "ambiguous"
            ? resolution.candidates[0] ?? parsed.documentTarget
            : resolveDocumentLinkPath(document.path, parsed.documentTarget) ?? unresolvedPath ?? parsed.documentTarget;
      if (!toPath) continue;
      links.push({
        fromDocumentId: document.id,
        fromPath: document.path,
        toPath,
        toDocumentId: resolution.status === "resolved" ? resolution.documentId : undefined,
        kind: parsed.kind,
        label: parsed.label,
        anchor: resolution.anchor,
        anchorKind: resolution.anchorKind,
        embedded: parsed.embedded,
        resolutionReason: resolution.status === "resolved" ? undefined : resolution.reason,
        resolved: resolution.status === "resolved" && Boolean(resolution.documentId)
      });
    }
  }
  return links;
}

export function buildDocumentTree(documents: DocumentRecord[]): DocumentTreeNode[] {
  const root = new Map<string, DocumentTreeNode>();
  const folderMaps = new Map<string, Map<string, DocumentTreeNode>>([["", root]]);
  const ensureFolder = (path: string, name: string, parentPath: string): DocumentTreeNode => {
    const siblings = folderMaps.get(parentPath) ?? root;
    let folder = siblings.get(path);
    if (!folder) {
      folder = { name, path, type: "folder", children: [] };
      siblings.set(path, folder);
      folderMaps.set(path, new Map());
    }
    return folder;
  };

  for (const document of documents) {
    const parts = document.path.split("/").filter(Boolean);
    let parentPath = "";
    for (const name of parts.slice(0, -1)) {
      const path = parentPath ? `${parentPath}/${name}` : name;
      ensureFolder(path, name, parentPath);
      parentPath = path;
    }
    const siblings = folderMaps.get(parentPath) ?? root;
    siblings.set(document.path, {
      name: parts.at(-1) ?? document.path,
      path: document.path,
      type: "document",
      documentId: document.id,
      currentRevisionId: document.currentRevisionId,
      status: document.status,
      title: document.title
    });
  }

  const materialize = (path: string): DocumentTreeNode[] => {
    const siblings = folderMaps.get(path) ?? root;
    return Array.from(siblings.values())
      .sort((left, right) => left.type === right.type ? (left.name < right.name ? -1 : left.name > right.name ? 1 : 0) : left.type === "folder" ? -1 : 1)
      .map((node) => node.type === "folder" ? { ...node, children: materialize(node.path) } : node);
  };
  return materialize("");
}

// Invert outbound interlinks into an inbound (backlink) index: documentId -> links that point AT
// it. Only resolved links (those with a toDocumentId) are indexable as backlinks; unresolved
// links are dangling outbound references and belong to the outgoing-links view, not here. Note
// the known limitation that extractDocumentInterlinks only resolves against in-scope, non-archived,
// current-revision docs — so backlinks from out-of-scope/archived notes are not represented, and
// the caller should label unresolved outbound links as "unresolved" rather than "missing".
export function buildBacklinkIndex<T extends { resolved: boolean; toDocumentId?: UUID }>(interlinks: T[]): Map<UUID, T[]> {
  const index = new Map<UUID, T[]>();
  for (const link of interlinks) {
    if (!link.resolved || !link.toDocumentId) continue;
    const existing = index.get(link.toDocumentId);
    if (existing) existing.push(link);
    else index.set(link.toDocumentId, [link]);
  }
  return index;
}

/**
 * Age/index staleness for one document. Single source of truth for the provenance verb AND the
 * search projection — before this the signals lived only on DocumentProvenance, a verb the
 * searcher never calls, so search hits carried raw timestamps an agent had to date-math itself.
 */
export function documentStalenessSignals(
  document: Pick<DocumentRecord, "updatedAt" | "lastIndexedAt">,
  input: { nowMs: number; staleAfterDays: number }
): { ageDays: number; isStale: boolean; needsReindex: boolean } {
  const signals = rawDocumentStaleness(document, input.nowMs);
  const ageDays = signals.ageDays ?? 0;
  return {
    ageDays: Number(ageDays.toFixed(3)),
    isStale: ageDays > input.staleAfterDays,
    needsReindex: signals.needsReindex
  };
}

export function buildDocumentProvenance(input: {
  documents: DocumentRecord[];
  revisionsById: Map<UUID, DocumentRevision>;
  actorsById: Map<UUID, HubActor>;
  receiptsById: Map<UUID, ToolCallReceipt>;
  now?: string;
  staleAfterDays?: number;
}): Map<UUID, DocumentProvenance> {
  const nowMs = input.now ? Date.parse(input.now) : Date.now();
  const staleAfterDays = input.staleAfterDays ?? knobNumber("documents.provenanceStaleAfterDays");
  const provenance = new Map<UUID, DocumentProvenance>();
  for (const document of input.documents) {
    const revision = input.revisionsById.get(document.currentRevisionId);
    // Prefer the current revision's actor; fall back to the document's updatedBy/createdBy stamp.
    const authoringActorId = revision?.actorId ?? document.updatedBy ?? document.createdBy;
    const actor = authoringActorId ? input.actorsById.get(authoringActorId) : undefined;
    const receipt = revision?.sourceReceiptId ? input.receiptsById.get(revision.sourceReceiptId) : undefined;
    const staleness = documentStalenessSignals(document, { nowMs, staleAfterDays });
    provenance.set(document.id, {
      documentId: document.id,
      version: document.currentVersion,
      createdAt: document.createdAt,
      updatedAt: document.updatedAt,
      lastIndexedAt: document.lastIndexedAt,
      authoringActorId,
      authoringActorDisplayName: actor?.displayName,
      authoringRuntimeFamily: actor?.runtimeFamily,
      authoringSurface: actor?.surface,
      sessionId: receipt?.sessionId,
      ...staleness
    });
  }
  return provenance;
}

export function getDocumentContent(input: DocumentReadInput & { surface?: ContextBundleInput["surface"] }): DocumentContentResult {
  const now = input.now ?? new Date().toISOString();
  const document = visibleDocument({
    dataset: input.dataset,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    ownerId: input.ownerId,
    documentId: input.documentId,
    raw: input.includeRawRef
  });
  const revision = currentRevision(input.dataset, document, input.revisionId);
  assertCanReadDocumentRevision(input.dataset, document, revision, { ...input, raw: input.includeRawRef });
  const visibleRevision = redactRevisionForRead(input.dataset, document, revision, { ...input, raw: input.includeRawRef === true });
  const receipt = createRetrievalReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    surface: input.surface ?? "cli",
    query: `document:${document.id}:content`,
    itemIds: [revision.id],
    citationIds: [`citation_${sha256({ revisionId: revision.id, mode: "content" }).slice(0, 24)}`],
    maxItems: 1,
    truncated: false,
    now,
    metadata: {
      mode: "document-content",
      documentId: document.id,
      revisionId: revision.id,
      includeRawRef: input.includeRawRef === true
    }
  });
  return {
    document,
    revision: visibleRevision,
    content: revision.content,
    rawContentRef: input.includeRawRef ? revision.rawContentRef : undefined,
    retrievalReceipt: receipt
  };
}

function buildDocumentContextResult(
  input: DocumentContextInput,
  options: {
    context: ReturnType<typeof loadReadableContextRevision>;
    chunks: DocumentChunk[];
    candidateCount: number;
    maxChunks: number;
    now: string;
    mode: "document-context" | "document-context-semantic";
    extraMetadata?: Record<string, unknown>;
  }
): DocumentContextResult {
  const { context, chunks, candidateCount, maxChunks, now, mode, extraMetadata = {} } = options;
  const { document, revision, visibleRevision } = context;
  const receipt = createRetrievalReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    surface: input.surface,
    query: input.query ?? `document:${document.id}:context`,
    itemIds: chunks.map((chunk) => chunk.id),
    citationIds: chunks.map((chunk) => `citation_${sha256({ chunkId: chunk.id, mode: "document-context" }).slice(0, 24)}`),
    maxItems: maxChunks,
    truncated: chunks.length < candidateCount,
    now,
    metadata: {
      mode,
      documentId: document.id,
      revisionId: revision.id,
      ...extraMetadata
    }
  });
  return {
    document,
    revision: visibleRevision,
    chunks,
    content: chunks.map((chunk) => chunk.content).join("\n\n"),
    retrievalReceipt: receipt
  };
}

export function getDocumentContext(input: DocumentContextInput): DocumentContextResult {
  const now = input.now ?? new Date().toISOString();
  const context = loadReadableContextRevision(input);
  const maxChunks = clampDocumentContextMaxChunks(input);
  const ranked = rankChunks(context.allChunks, input.query ?? context.document.title);
  return buildDocumentContextResult(input, {
    context,
    chunks: ranked.slice(0, maxChunks).map((item) => item.chunk),
    candidateCount: context.allChunks.length,
    maxChunks,
    now,
    mode: "document-context"
  });
}

// T3 (context v3): map pre-ranked semantic hits from the document-scoped hybrid RPC onto this
// document's readable chunks. Same audience/revision gates as getDocumentContext — the RPC runs
// as service_role, so this re-gate is REQUIRED, not defensive. Hit order (RPC relevance) wins;
// hits pointing at other documents, stale revisions, or unknown chunks are dropped silently.
export function getDocumentContextFromSemanticHits(input: DocumentContextSemanticInput): DocumentContextResult {
  const now = input.now ?? new Date().toISOString();
  const context = loadReadableContextRevision(input);
  const { allChunks } = context;
  const chunksById = new Map(allChunks.map((chunk) => [chunk.id, chunk]));
  const maxChunks = clampDocumentContextMaxChunks(input);
  const seen = new Set<string>();
  const orderedChunks: typeof allChunks = [];
  const rankedHits: Array<{ chunkId: UUID; score: number; semanticSimilarity?: number }> = [];
  for (const hit of input.hits) {
    if (seen.has(hit.chunkId)) continue;
    const chunk = chunksById.get(hit.chunkId);
    if (!chunk) continue; // other document, stale revision, or unknown — drop it.
    seen.add(hit.chunkId);
    orderedChunks.push(chunk);
    rankedHits.push({
      chunkId: chunk.id,
      score: Number(hit.score.toFixed(6)),
      ...(hit.semanticSimilarity !== undefined && hit.semanticSimilarity > 0
        ? { semanticSimilarity: Number(hit.semanticSimilarity.toFixed(6)) }
        : {})
    });
  }
  return buildDocumentContextResult(input, {
    context,
    chunks: orderedChunks.slice(0, maxChunks),
    candidateCount: orderedChunks.length,
    maxChunks,
    now,
    mode: "document-context-semantic",
    extraMetadata: {
      candidateHitCount: orderedChunks.length,
      hits: rankedHits.slice(0, maxChunks)
    }
  });
}

export function documentSearchHasFacets(facets: DocumentSearchFacets): boolean {
  return Boolean(facets.author || facets.surface || facets.kind || facets.path || facets.since || facets.run || facets.tag);
}

// Pure: split a raw oversight query into free text + typed facets. Unrecognized `field:value`
// tokens (e.g. a URL like `https://x`) are intentionally NOT treated as facets — they stay in the
// free-text query and are also reported in `unknownFacetTokens` so callers can flag a typo.
export function parseFacetQuery(raw: string): ParsedDocumentSearchQuery {
  const facets: DocumentSearchFacets = {};
  const unknownFacetTokens: string[] = [];
  const strippedSpans: Array<[number, number]> = [];
  DOCUMENT_FACET_TOKEN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = DOCUMENT_FACET_TOKEN.exec(raw)) !== null) {
    const key = (match[1] ?? "").toLowerCase();
    // Bare (unquoted) values get trailing sentence punctuation trimmed (e.g. `kind:markdown.` in
    // prose) so they still match; quoted values are taken verbatim. We only strip `.,;` — NOT `:` —
    // so colon-bearing values like an ISO `since:2026-01-01T00:00:00Z` survive intact.
    const bare = match[4];
    const value = (match[2] ?? match[3] ?? (bare !== undefined ? bare.replace(/[.,;]+$/, "") : "")).trim();
    if (!value) continue;
    if (!(DOCUMENT_FACET_KEYS as readonly string[]).includes(key)) {
      unknownFacetTokens.push(match[0]);
      continue; // leave unknown tokens in the free text
    }
    switch (key) {
      case "author": facets.author = value; break;
      case "surface": facets.surface = value as AgentSurface; break;
      case "kind": facets.kind = value as DocumentKind; break;
      case "path": facets.path = value; break;
      case "since": facets.since = value; break;
      case "run": facets.run = value; break;
      case "tag": facets.tag = value; break;
    }
    strippedSpans.push([match.index, match.index + match[0].length]);
  }
  let query = raw;
  if (strippedSpans.length) {
    let out = "";
    let cursor = 0;
    for (const [start, end] of strippedSpans) {
      out += raw.slice(cursor, start);
      cursor = end;
    }
    query = out + raw.slice(cursor);
  }
  return { query: query.replace(/\s+/g, " ").trim(), facets, unknownFacetTokens };
}

function documentTagsForFacet(document: DocumentRecord, revision: DocumentRevision): string[] {
  const parsed = splitObsidianFrontmatter(revision.content);
  return mergeObsidianFrontmatterNormalized(parsed, revision.metadata ?? document.metadata).tags;
}

// LEAK GUARD: this MUST run on an already audience-gated item set (post canReadDocument). It only
// drops items, never adds — so facets cannot be used to widen access. author/surface/run join the
// CURRENT revision's authoring actor and source receipt; missing actor/receipt simply fails the
// match (degrade closed) rather than throwing.
export function applyDocumentSearchFacets(input: {
  dataset: HubDataset;
  items: DocumentSearchResult["items"];
  facets: DocumentSearchFacets;
  now?: string;
}): DocumentSearchResult["items"] {
  const { facets } = input;
  if (!documentSearchHasFacets(facets)) return input.items;
  const nowMs = input.now ? Date.parse(input.now) : Date.now();
  const sinceMs = facets.since ? resolveSinceLowerBoundMs(facets.since, Number.isNaN(nowMs) ? Date.now() : nowMs) : undefined;
  const actorsById = (facets.author || facets.surface) ? new Map(input.dataset.actors.map((actor) => [actor.id, actor])) : undefined;
  const receiptsById = facets.run ? new Map(input.dataset.receipts.map((receipt) => [receipt.id, receipt])) : undefined;
  const authorNeedle = facets.author?.toLowerCase();
  const pathNeedle = facets.path?.toLowerCase();
  const tagNeedle = facets.tag?.toLowerCase();
  return input.items.filter((item) => {
    const document = item.document;
    if (facets.kind && document.kind !== facets.kind) return false;
    if (pathNeedle && !document.path.toLowerCase().includes(pathNeedle)) return false;
    if (tagNeedle) {
      // Exact (case-insensitive) match against normalized frontmatter tags. Source-managed
      // vault docs store frontmatter in metadata while revision.content is the stripped body.
      const tags = documentTagsForFacet(item.document, item.revision);
      if (!tags.some((tag) => tag.toLowerCase() === tagNeedle)) return false;
    }
    if (sinceMs !== undefined) {
      const updatedMs = Date.parse(document.updatedAt);
      if (Number.isNaN(updatedMs) || updatedMs < sinceMs) return false;
    }
    if (facets.author || facets.surface || facets.run) {
      const authoringActorId = item.revision.actorId ?? document.updatedBy ?? document.createdBy;
      const actor = authoringActorId ? actorsById?.get(authoringActorId) : undefined;
      if (facets.surface && actor?.surface !== facets.surface) return false;
      if (authorNeedle) {
        const idMatch = authoringActorId?.toLowerCase() === authorNeedle;
        const nameMatch = actor?.displayName?.toLowerCase().includes(authorNeedle) ?? false;
        const labelMatch = actor?.label?.toLowerCase().includes(authorNeedle) ?? false;
        if (!idMatch && !nameMatch && !labelMatch) return false;
      }
      if (facets.run) {
        // receiptsById is guaranteed defined here: it is built iff facets.run is set (same condition
        // gating this branch). The non-null assertion makes that invariant explicit.
        const receipt = item.revision.sourceReceiptId ? receiptsById!.get(item.revision.sourceReceiptId) : undefined;
        if (receipt?.sessionId !== facets.run) return false;
      }
    }
    return true;
  });
}

function buildDocumentSearchReceipt(
  input: DocumentSearchInput,
  options: {
    rankedItems: DocumentSearchResult["items"];
    parsed: ParsedDocumentSearchQuery;
    searchedDocumentCount: number;
    maxItems: number;
    now: string;
    mode: "document-search" | "document-search-semantic";
    extraMetadata?: Record<string, unknown>;
  }
): DocumentSearchResult {
  const { rankedItems, parsed, searchedDocumentCount, maxItems, now, mode, extraMetadata = {} } = options;
  // Facets narrow the audience-gated set BEFORE slicing. Counts and truncation never use
  // the raw RPC hit count: that would expose the existence of forbidden matching chunks.
  const faceted = applyDocumentSearchFacets({ dataset: input.dataset, items: rankedItems, facets: parsed.facets, now });
  const items = faceted.slice(0, maxItems);
  const receipt = createRetrievalReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    surface: input.surface,
    query: input.query,
    itemIds: items.map((item) => item.chunk.id),
    citationIds: items.map((item) => `citation_${sha256({ chunkId: item.chunk.id, query: input.query }).slice(0, 24)}`),
    maxItems,
    truncated: items.length < faceted.length,
    now,
    metadata: {
      mode,
      contextSourceId: input.contextSourceId,
      searchedDocumentCount,
      ...extraMetadata,
      ...(documentSearchHasFacets(parsed.facets) ? { appliedFacets: parsed.facets, textQuery: parsed.query } : {}),
      ...(parsed.unknownFacetTokens.length ? { unknownFacetTokens: parsed.unknownFacetTokens } : {})
    }
  });
  return { items, retrievalReceipt: receipt };
}

export function searchDocuments(input: DocumentSearchInput): DocumentSearchResult {
  const now = input.now ?? new Date().toISOString();
  const maxItems = clampDocumentSearchMaxItems(input);
  const parsed = parseFacetQuery(input.query);
  const { visibleDocuments, documentsById, revisionsById, readableChunks } = readableDocumentSearchCorpus(input);
  const ranked = rankChunks(readableChunks, parsed.query);
  const rankedItems = ranked.map(({ chunk, score }) => {
    const document = documentsById.get(chunk.documentId);
    const revision = revisionsById.get(chunk.revisionId);
    if (!document || !revision) throw new Error(`Search index has an orphan chunk ${chunk.id}.`);
    return { document, revision, chunk, score: Number(score.toFixed(6)) };
  });
  return buildDocumentSearchReceipt(input, {
    rankedItems,
    parsed,
    searchedDocumentCount: visibleDocuments.length,
    maxItems,
    now,
    mode: "document-search"
  });
}

// Map pre-ranked semantic hits (from the hybrid pgvector RPC) onto readable documents. This is
// the audience re-filter the semantic path REQUIRES: the RPC bypasses RLS (service_role) and the
// embedding index is workspace-scoped only, so without this gate a seat-private chunk could leak
// to any workspace member. We keep the exact same audience rules as keyword searchDocuments by
// only resolving hits whose chunk belongs to a document the viewer can read, in scope, at its
// current revision. Hit order (RPC relevance) is preserved.
export function searchDocumentsFromSemanticHits(input: DocumentSemanticSearchInput): DocumentSearchResult {
  const now = input.now ?? new Date().toISOString();
  const maxItems = clampDocumentSearchMaxItems(input);
  const { visibleDocuments, documentsById, revisionsById, readableChunks } = readableDocumentSearchCorpus(input);
  const chunksById = new Map(readableChunks.map((chunk) => [chunk.id, chunk]));
  // Resolve ALL readable hits first (preserving RPC relevance order) so facet filtering sees the
  // full candidate set before the maxItems slice — an early slice could otherwise hide matches.
  const parsed = parseFacetQuery(input.query);
  const ordered: DocumentSearchResult["items"] = [];
  for (const hit of input.hits) {
    const chunk = chunksById.get(hit.chunkId);
    if (!chunk) continue; // hit references a chunk the viewer cannot read, out of scope, or stale — drop it.
    const document = documentsById.get(chunk.documentId);
    const revision = revisionsById.get(chunk.revisionId);
    if (!document || !revision) continue;
    ordered.push({
      document,
      revision,
      chunk,
      score: Number(hit.score.toFixed(6)),
      ...(hit.semanticSimilarity !== undefined && hit.semanticSimilarity > 0
        ? { semanticSimilarity: Number(hit.semanticSimilarity.toFixed(6)) }
        : {})
    });
  }
  return buildDocumentSearchReceipt(input, {
    rankedItems: ordered,
    parsed,
    searchedDocumentCount: visibleDocuments.length,
    maxItems,
    now,
    mode: "document-search-semantic",
    extraMetadata: { candidateHitCount: ordered.length }
  });
}

export function listDocumentInventory(input: DocumentInventoryInput): DocumentInventoryResult {
  const now = input.now ?? new Date().toISOString();
  const status = input.status ?? "active";
  // Inventory also reads archived/all statuses and returns documents without current chunks,
  // so it shares the source/ACL predicates but cannot use the active search corpus.
  const documents = input.dataset.documents
    .filter((document) =>
      inScope(document, input.workspaceId, input.projectId) &&
      documentMatchesContextSource(input.dataset, document, input.contextSourceId) &&
      (status === "all" || document.status === status) &&
      canReadDocument(input.dataset, document, input)
    )
    .sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0) ||
      (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
  const revisionsById = new Map(input.dataset.documentRevisions.map((revision) => [revision.id, revision]));
  const receipt = createRetrievalReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    surface: input.surface,
    query: "document:inventory",
    itemIds: documents.map((document) => document.id),
    citationIds: documents.map((document) => `citation_${sha256({ documentId: document.id, mode: "document-inventory" }).slice(0, 24)}`),
    maxItems: Math.max(1, documents.length || 1),
    truncated: false,
    now,
    metadata: {
      mode: "document-inventory",
      contextSourceId: input.contextSourceId,
      status,
      documentCount: documents.length
    }
  });
  return {
    documents,
    tree: buildDocumentTree(documents),
    interlinks: extractDocumentInterlinks(documents, revisionsById),
    retrievalReceipt: receipt
  };
}

// Inbound links to a document, computed ONLY over the viewer's audience-gated inventory. A source
// document the viewer cannot read can never appear as a backlink (no existence/structure leak), and
// if the target itself is not visible the result is empty with `document` undefined.
// Scope note: backlinks are restricted to the caller's workspace/projectId scope — a link from a
// project-scoped note to a global-scope target is not surfaced when projectId is undefined, because
// the project note is out of inventory scope (a scoping limitation, not an ACL decision).
export function getDocumentBacklinks(input: DocumentBacklinkInput): DocumentBacklinkResult {
  const now = input.now ?? new Date().toISOString();
  const inventory = listDocumentInventory({
    dataset: input.dataset,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    ownerId: input.ownerId,
    surface: input.surface,
    status: "active",
    now
  });
  const documentsById = new Map(inventory.documents.map((document) => [document.id, document]));
  const target = documentsById.get(input.documentId);
  // Inbound links to the target, read directly from the gated inventory's interlinks. A source the
  // viewer cannot read is not in the inventory, so it cannot appear here. (buildBacklinkIndex would
  // allocate a full Map<UUID, ...> just to read one entry; a filter is equivalent and cheaper.)
  const inbound: DocumentInterlink[] = target
    ? inventory.interlinks.filter((link) => link.resolved && link.toDocumentId === input.documentId)
    : [];
  const backlinks: DocumentBacklink[] = inbound.map((link) => {
    const from = link.fromDocumentId ? documentsById.get(link.fromDocumentId) : undefined;
    return {
      fromDocumentId: link.fromDocumentId,
      fromPath: from?.path ?? link.fromPath,
      fromTitle: from?.title ?? from?.path ?? link.fromPath,
      kind: link.kind
    };
  });
  const receipt = createRetrievalReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    surface: input.surface,
    query: `document:${input.documentId}:backlinks`,
    itemIds: backlinks.map((link) => link.fromDocumentId),
    citationIds: backlinks.map((link) => `citation_${sha256({ fromDocumentId: link.fromDocumentId, toDocumentId: input.documentId, mode: "document-backlinks" }).slice(0, 24)}`),
    maxItems: Math.max(1, backlinks.length || 1),
    truncated: false,
    now,
    metadata: {
      mode: "document-backlinks",
      documentId: input.documentId,
      targetVisible: Boolean(target),
      backlinkCount: backlinks.length
    }
  });
  return {
    documentId: input.documentId,
    document: target ? { id: target.id, path: target.path, title: target.title } : undefined,
    backlinks,
    retrievalReceipt: receipt
  };
}

// Per-document oversight provenance for every document visible to the viewer (or one when
// `documentId` is given), in stable inventory (path-sorted) order. Joins run over the full ledger
// so authoring identity / sessionId resolve for old documents too; missing actors/receipts degrade
// to undefined inside buildDocumentProvenance rather than throwing.
export function getDocumentProvenance(input: DocumentProvenanceInput): DocumentProvenanceResult {
  const now = input.now ?? new Date().toISOString();
  const status = input.status ?? "active";
  const inventory = listDocumentInventory({
    dataset: input.dataset,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    ownerId: input.ownerId,
    surface: input.surface,
    status,
    now
  });
  const documents = input.documentId
    ? inventory.documents.filter((document) => document.id === input.documentId)
    : inventory.documents;
  const revisionsById = new Map(input.dataset.documentRevisions.map((revision) => [revision.id, revision]));
  const actorsById = new Map(input.dataset.actors.map((actor) => [actor.id, actor]));
  const receiptsById = new Map(input.dataset.receipts.map((receipt) => [receipt.id, receipt]));
  const provenanceById = buildDocumentProvenance({
    documents,
    revisionsById,
    actorsById,
    receiptsById,
    now,
    staleAfterDays: input.staleAfterDays
  });
  const items = documents
    .map((document) => provenanceById.get(document.id))
    .filter((entry): entry is DocumentProvenance => Boolean(entry));
  const receipt = createRetrievalReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    surface: input.surface,
    query: input.documentId ? `document:${input.documentId}:provenance` : "document:provenance",
    itemIds: items.map((entry) => entry.documentId),
    citationIds: items.map((entry) => `citation_${sha256({ documentId: entry.documentId, mode: "document-provenance" }).slice(0, 24)}`),
    maxItems: Math.max(1, items.length || 1),
    truncated: false,
    now,
    metadata: {
      mode: "document-provenance",
      status,
      documentCount: items.length,
      staleCount: items.filter((entry) => entry.isStale).length,
      needsReindexCount: items.filter((entry) => entry.needsReindex).length
    }
  });
  return { items, retrievalReceipt: receipt };
}

// Build the note-link graph for documents VISIBLE TO THE VIEWER. The SINGLE source of truth is
// listDocumentInventory, which has already applied canReadDocument (the audience gate); this
// function NEVER reads dataset.documents directly for ACL. Nodes = the gated documents; edges =
// resolved interlinks whose BOTH endpoints are in the gated node set. Because extractDocumentInterlinks
// only resolves a link's toDocumentId against the gated path map, an edge can never reveal a node,
// a path, or even the existence of a document the viewer cannot read — the same guarantee
// getDocumentBacklinks ships on. The graph narrows to the visible set; it can never widen it.
export function buildDocumentGraph(input: DocumentGraphInput): DocumentGraphResult {
  const now = input.now ?? new Date().toISOString();
  // Clamp to >= 1, and fall back to the default on a non-finite request so a stray NaN can never
  // silently disable truncation (`length > NaN` is false). Callers validate (MCP/CLI), but
  // buildDocumentGraph is a public core export, so it defends itself.
  const requestedMaxNodes = Math.trunc(input.maxNodes ?? DEFAULT_DOCUMENT_GRAPH_MAX_NODES);
  const maxNodes = Number.isFinite(requestedMaxNodes) ? Math.max(1, requestedMaxNodes) : DEFAULT_DOCUMENT_GRAPH_MAX_NODES;
  const inventory = listDocumentInventory({
    dataset: input.dataset,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    ownerId: input.ownerId,
    surface: input.surface,
    status: input.status ?? "active",
    now
  });

  const nodesById = new Map<UUID, DocumentGraphNode>();
  for (const document of inventory.documents) {
    nodesById.set(document.id, {
      id: document.id,
      path: document.path,
      title: document.title,
      kind: document.kind,
      status: document.status,
      degree: 0,
      inDegree: 0,
      outDegree: 0
    });
  }

  // One edge per directed (source, target) pair. extractDocumentInterlinks emits one interlink per
  // link occurrence, so two markdown+wiki links A→B collapse to a single edge; the first occurrence
  // wins (deterministic — the interlink array is derived from the path-sorted inventory). Mutual
  // A→B / B→A stay distinct (real structure). The dual-membership check is the central audience
  // invariant: an edge exists only when BOTH endpoints are already in the gated node set, and we
  // serialise only the resolved UUIDs (never link.toPath/fromPath, which could name a hidden doc).
  const edgesById = new Map<string, DocumentGraphEdge>();
  for (const link of inventory.interlinks) {
    if (!link.resolved || !link.fromDocumentId || !link.toDocumentId) continue;
    if (!nodesById.has(link.fromDocumentId) || !nodesById.has(link.toDocumentId)) continue;
    const id = `${link.fromDocumentId}--${link.toDocumentId}`;
    if (edgesById.has(id)) continue;
    edgesById.set(id, { id, source: link.fromDocumentId, target: link.toDocumentId, kind: link.kind });
  }

  let nodes = [...nodesById.values()];
  let edges = [...edgesById.values()];
  applyDocumentGraphDegrees(nodes, edges);

  // Truncation runs AFTER the audience gate, on the already-gated set: keep the most-connected
  // nodes. A pre-gate cap would let hidden docs influence which visible nodes survive. We surface
  // `truncated` (never a pre-gate total) so callers can say "showing the top N" without leaking how
  // many documents the viewer cannot see.
  let truncated = false;
  if (nodes.length > maxNodes) {
    truncated = true;
    nodes = [...nodes]
      .sort((left, right) =>
        right.degree !== left.degree
          ? right.degree - left.degree
          : left.id < right.id
            ? -1
            : left.id > right.id
              ? 1
              : 0
      )
      .slice(0, maxNodes);
    const kept = new Set(nodes.map((node) => node.id));
    edges = edges.filter((edge) => kept.has(edge.source) && kept.has(edge.target));
    // Recompute so a kept node whose neighbour was dropped reports its WITHIN-GRAPH degree, keeping
    // the displayed degree self-consistent with the rendered edges.
    applyDocumentGraphDegrees(nodes, edges);
  }

  const receipt = createRetrievalReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    surface: input.surface,
    query: "document:graph",
    itemIds: nodes.map((node) => node.id),
    citationIds: nodes.map((node) => `citation_${sha256({ documentId: node.id, mode: "document-graph" }).slice(0, 24)}`),
    maxItems: Math.max(1, nodes.length || 1),
    truncated,
    now,
    // Post-gate, post-truncation counts ONLY — never a pre-gate total (mirrors listDocumentInventory
    // logging post-gate documents.length; a raw count would leak how many docs are hidden).
    metadata: { mode: "document-graph", nodeCount: nodes.length, edgeCount: edges.length, truncated, maxNodes }
  });

  return { nodes, edges, truncated, retrievalReceipt: receipt };
}

export function getDocumentLines(input: DocumentLineRangeInput): DocumentLineRangeResult {
  const now = input.now ?? new Date().toISOString();
  const document = visibleDocument(input);
  const revision = currentRevision(input.dataset, document, input.revisionId);
  assertCanReadDocumentRevision(input.dataset, document, revision, input);
  const visibleRevision = redactRevisionForRead(input.dataset, document, revision, input);
  const { lines: allLines } = splitDocumentLines(revision.content);
  const totalLines = allLines.length;
  const requestedStart = input.startLine ?? 1;
  const requestedEnd = input.endLine ?? (totalLines || requestedStart);
  if (!Number.isInteger(requestedStart) || !Number.isInteger(requestedEnd) || requestedStart < 1 || requestedEnd < requestedStart) {
    throw new Error("Document line range must use positive 1-based start/end lines.");
  }
  if (totalLines > 0 && requestedEnd > totalLines) {
    throw new Error(`Document ${document.id} has ${totalLines} lines; requested end line ${requestedEnd}.`);
  }
  const selected = totalLines === 0
    ? []
    : allLines.slice(requestedStart - 1, requestedEnd).map((content, index) => ({ lineNumber: requestedStart + index, content }));
  const receipt = createRetrievalReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    surface: input.surface ?? "cli",
    query: `document:${document.id}:lines:${requestedStart}-${requestedEnd}`,
    itemIds: [revision.id],
    citationIds: [`citation_${sha256({ revisionId: revision.id, mode: "document-lines", requestedStart, requestedEnd }).slice(0, 24)}`],
    maxItems: 1,
    truncated: totalLines > selected.length,
    now,
    metadata: {
      mode: "document-lines",
      documentId: document.id,
      revisionId: revision.id,
      startLine: requestedStart,
      endLine: requestedEnd,
      totalLines
    }
  });
  return {
    document,
    revision: visibleRevision,
    totalLines,
    startLine: requestedStart,
    endLine: requestedEnd,
    lines: selected,
    content: selected.map((line) => line.content).join("\n"),
    retrievalReceipt: receipt
  };
}

export function getDocumentHistory(input: DocumentHistoryInput): DocumentHistoryResult {
  const now = input.now ?? new Date().toISOString();
  const nowNanos = isoInstantToEpochNanos(now);
  if (nowNanos === null) throw new Error("Document history now must be a strict ISO-8601 instant.");
  const document = visibleDocument(input);
  const current = currentRevision(input.dataset, document);
  assertCanReadDocumentRevision(input.dataset, document, current, input);
  const windowDays = Math.max(1, input.windowDays ?? knobNumber("documents.historyWindowDays"));
  const maxChanges = Math.max(
    1,
    Math.min(knobNumber("documents.historyMaxChangesCap"), input.maxChanges ?? knobNumber("documents.historyMaxChanges"))
  );
  const maxDiffLines = Math.max(
    2,
    Math.min(knobNumber("documents.historyMaxDiffLinesCap"), input.maxDiffLines ?? knobNumber("documents.historyMaxDiffLines"))
  );
  const revisions = input.dataset.documentRevisions
    .filter((revision) => revision.documentId === document.id)
    .filter((revision) => canReadDocumentRevision(input.dataset, document, revision, input))
    .sort((left, right) => right.version - left.version);
  const windowNanos = windowDays * 86_400_000_000_000;
  const cutoff = Number.isFinite(windowNanos) ? nowNanos - BigInt(Math.trunc(windowNanos)) : undefined;
  const windowRevisions = revisions.filter((revision) => {
    const createdAt = isoInstantToEpochNanos(revision.createdAt);
    // Unknown clocks cannot establish window membership. Preserve the existing
    // unbounded/invalid-duration behavior and the sequence-based count fallback.
    return createdAt !== null && (cutoff === undefined ? windowNanos === Infinity : createdAt >= cutoff);
  });
  const recentWindow = windowRevisions.length ? windowRevisions : revisions.slice(0, 1);
  const recentCount = revisions.slice(0, maxChanges);
  const windowBytes = historyPayloadBytes(recentWindow);
  const maxChangeBytes = historyPayloadBytes(recentCount);
  const selectedBy = windowBytes <= maxChangeBytes ? "window-days" : "max-changes";
  const selected = selectedBy === "window-days" ? recentWindow : recentCount;
  const revisionsById = new Map(input.dataset.documentRevisions.map((revision) => [revision.id, revision]));
  const visibleParentFor = (revision: DocumentRevision) => visibleParentRevision({
    dataset: input.dataset,
    document,
    revision,
    revisionsById,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    now: input.now
  });
  const visibleRevisions = selected.map((revision) =>
    redactInvisibleParentDiffMetadata(revision, visibleParentFor(revision))
  );
  const changes = selected.map((revision, index) => {
    const visibleParent = visibleParentFor(revision);
    const visibleRevision = visibleRevisions[index] ?? revision;
    return {
      revision: visibleRevision,
      parentRevision: visibleParent,
      diff: createDocumentLineDiff(visibleParent?.content ?? "", visibleRevision.content, maxDiffLines)
    };
  });
  const receipt = createRetrievalReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    surface: input.surface,
    query: `document:${document.id}:history`,
    itemIds: selected.map((revision) => revision.id),
    citationIds: selected.map((revision) => `citation_${sha256({ revisionId: revision.id, mode: "document-history" }).slice(0, 24)}`),
    maxItems: selected.length || 1,
    truncated: selected.length < revisions.length,
    now,
    metadata: {
      mode: "document-history",
      documentId: document.id,
      selectedBy,
      windowDays,
      maxChanges
    }
  });
  return {
    document,
    currentRevision: redactInvisibleParentDiffMetadata(current, visibleParentFor(current)),
    revisions: visibleRevisions,
    changes,
    retention: {
      selectedBy,
      windowDays,
      maxChanges,
      windowChangeCount: recentWindow.length,
      maxChangeCount: recentCount.length,
      windowBytes,
      maxChangeBytes
    },
    retrievalReceipt: receipt
  };
}

export function listDocumentsForScope(dataset: HubDataset, workspaceId: UUID, projectId?: UUID, options?: { contextSourceId?: UUID; status?: DocumentStatus }): DocumentRecord[] {
  return dataset.documents
    .filter((document) => inScope(document, workspaceId, projectId))
    .filter((document) => documentMatchesContextSource(dataset, document, options?.contextSourceId))
    .filter((document) => !options?.status || document.status === options.status)
    .sort((left, right) => {
      const a = isoInstantToEpochNanos(left.updatedAt);
      const b = isoInstantToEpochNanos(right.updatedAt);
      if (a !== null && b !== null && a !== b) return a > b ? -1 : 1;
      if ((a === null) !== (b === null)) return a === null ? 1 : -1;
      return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
    });
}

export function documentTokenCount(document: DocumentRecord, revision: DocumentRevision): number {
  return countTokens([document.title, document.path, revision.content].join("\n"), document.kind === "code" ? "code" : "mixed");
}
