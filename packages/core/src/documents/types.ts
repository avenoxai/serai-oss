import type { DocumentGraphEdge, DocumentGraphNode } from "../document-graph.js";
import type { HubTuning } from "../tuning/types.js";
import type { LocalDocumentQueryEmbedding } from "./local-index.js";
import type {
  AgentRuntimeFamily,
  AgentSurface,
  ContextBundleInput,
  DocumentChunk,
  DocumentIndexJob,
  DocumentKind,
  DocumentRecord,
  DocumentRevision,
  DocumentRevisionOperation,
  DocumentStatus,
  HubDataset,
  RetrievalBudgetInput,
  RetrievalReceipt,
  ToolCallReceipt,
  UUID
} from "../types.js";

export interface DocumentWriteInput {
  dataset: HubDataset;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  surface?: AgentSurface;
  sessionId?: UUID;
  runId?: UUID;
  contextSourceId?: UUID;
  documentId?: UUID;
  parentRevisionId?: UUID;
  sourceUri?: string;
  path?: string;
  title?: string;
  mimeType?: string;
  content?: string;
  contentBase64?: string;
  rawContentRef?: string;
  metadata?: Record<string, unknown>;
  embeddingMode?: "default" | "deferred" | "disabled";
  acceptSecretRiskReason?: string;
  operation?: DocumentRevisionOperation;
  idempotencyKey?: string;
  now?: string;
}

export interface DocumentMutationResult {
  document: DocumentRecord;
  revision: DocumentRevision;
  chunks: DocumentChunk[];
  indexJob: DocumentIndexJob;
  receipt: ToolCallReceipt;
  created: boolean;
}

export interface DocumentMoveInput {
  dataset: HubDataset;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  surface?: AgentSurface;
  sessionId?: UUID;
  runId?: UUID;
  documentId: UUID;
  parentRevisionId?: UUID;
  path: string;
  title?: string;
  metadata?: Record<string, unknown>;
  idempotencyKey?: string;
  now?: string;
}

export interface DocumentReadInput {
  dataset: HubDataset;
  workspaceId: UUID;
  projectId?: UUID;
  actorId?: UUID;
  // Owner (user) id for session-authenticated web reads where identity is the verified
  // Supabase user, not an agent seat. When set and actorId is absent, the audience viewer
  // resolves via resolveResourceViewerByOwner, so a logged-in human sees exactly their own
  // access-level slice (and so do their agents through their own actorId).
  ownerId?: UUID;
  documentId: UUID;
  revisionId?: UUID;
  includeRawRef?: boolean;
  now?: string;
}

export interface DocumentContentResult {
  document: DocumentRecord;
  revision: DocumentRevision;
  content: string;
  rawContentRef?: string;
  retrievalReceipt: RetrievalReceipt;
}

export interface DocumentContextInput {
  dataset: HubDataset;
  workspaceId: UUID;
  projectId?: UUID;
  actorId?: UUID;
  ownerId?: UUID;
  surface: ContextBundleInput["surface"];
  documentId: UUID;
  revisionId?: UUID;
  query?: string;
  maxChunks?: number;
  budget?: RetrievalBudgetInput;
  now?: string;
  tuning?: HubTuning;
}

// T3 (context v3): pre-ranked hits from the document-scoped hybrid RPC. Like
// DocumentSemanticSearchInput.hits these are NOT audience-filtered — the consumer re-applies
// the exact getDocumentContext gates before any content is returned.
export interface DocumentContextSemanticInput extends DocumentContextInput {
  hits: DocumentSemanticHit[];
}

export interface DocumentContextResult {
  document: DocumentRecord;
  revision: DocumentRevision;
  chunks: DocumentChunk[];
  content: string;
  retrievalReceipt: RetrievalReceipt;
}

export interface DocumentSearchInput {
  dataset: HubDataset;
  workspaceId: UUID;
  projectId?: UUID;
  actorId?: UUID;
  ownerId?: UUID;
  surface: ContextBundleInput["surface"];
  query: string;
  contextSourceId?: UUID;
  maxItems?: number;
  now?: string;
  tuning?: HubTuning;
}

// A parsed oversight query: free text plus typed facets extracted from `field:value` tokens
// (author:, surface:, kind:, path:, since:, run:). Facets are applied AFTER the per-viewer
// audience gate, so they can only narrow what a viewer may already read — never widen it.
// `since` and `run` are stored raw and resolved at apply time (against `now` / the receipt ledger).
export interface DocumentSearchFacets {
  author?: string;
  surface?: AgentSurface;
  kind?: DocumentKind;
  path?: string;
  since?: string;
  run?: string;
  // Exact (case-insensitive) frontmatter tag match — `tag:runbook`. Matches the note's normalized
  // tags, NOT a free-text substring, so it cannot over-match unrelated body text.
  tag?: string;
}

export interface ParsedDocumentSearchQuery {
  query: string;
  facets: DocumentSearchFacets;
  // Recognized field: keys are stripped into facets; any unrecognized `field:value` token is left
  // in the free-text query AND surfaced here so a caller can warn on a likely typo'd facet.
  unknownFacetTokens: string[];
}

export interface DocumentSearchResult {
  items: Array<{
    document: DocumentRecord;
    revision: DocumentRevision;
    chunk: DocumentChunk;
    // RRF rank-fusion value (typical top hit < 0.15) — not a similarity percentage.
    score: number;
    // Raw cosine (0..1) when the hit came through the pgvector semantic leg; absent on
    // lexical-only hits and on the keyword fallback path.
    semanticSimilarity?: number;
  }>;
  retrievalReceipt: RetrievalReceipt;
}

// A single pre-ranked hit from the semantic (pgvector hybrid) retrieval pipeline. The hybrid
// RPC runs as service_role and its embedding index is only workspace-scoped, so these hits are
// NOT audience-filtered — searchDocumentsFromSemanticHits re-applies the per-viewer document
// audience gate before any content is returned.
export interface DocumentSemanticHit {
  chunkId: UUID;
  score: number;
  // Raw cosine from the RPC's semantic leg (`semantic_score`), when > 0. See DocumentSearchResult.
  semanticSimilarity?: number;
}

export interface DocumentSemanticSearchInput {
  dataset: HubDataset;
  workspaceId: UUID;
  projectId?: UUID;
  actorId?: UUID;
  ownerId?: UUID;
  surface: ContextBundleInput["surface"];
  query: string;
  contextSourceId?: UUID;
  maxItems?: number;
  /** Optional precomputed query vector for a bound local SQLite document index. No provider is called. */
  queryEmbedding?: LocalDocumentQueryEmbedding;
  // Pre-ranked hits from the hybrid retrieval RPC, highest relevance first.
  hits: DocumentSemanticHit[];
  now?: string;
  tuning?: HubTuning;
}

export interface DocumentInventoryInput {
  dataset: HubDataset;
  workspaceId: UUID;
  projectId?: UUID;
  actorId?: UUID;
  ownerId?: UUID;
  surface: ContextBundleInput["surface"];
  contextSourceId?: UUID;
  status?: DocumentStatus | "all";
  now?: string;
}

export interface DocumentTreeNode {
  name: string;
  path: string;
  type: "folder" | "document";
  documentId?: UUID;
  currentRevisionId?: UUID;
  status?: DocumentStatus;
  title?: string;
  children?: DocumentTreeNode[];
}

export interface DocumentInterlink {
  fromDocumentId: UUID;
  fromPath: string;
  toPath: string;
  toDocumentId?: UUID;
  kind: "markdown" | "wiki";
  label?: string;
  anchor?: string;
  anchorKind?: "heading" | "block";
  embedded?: boolean;
  resolutionReason?: string;
  resolved: boolean;
}

export interface DocumentInventoryResult {
  documents: DocumentRecord[];
  tree: DocumentTreeNode[];
  interlinks: DocumentInterlink[];
  retrievalReceipt: RetrievalReceipt;
}

export interface DocumentLineRangeInput extends DocumentReadInput {
  surface?: ContextBundleInput["surface"];
  startLine?: number;
  endLine?: number;
}

export interface DocumentLine {
  lineNumber: number;
  content: string;
}

export interface DocumentLineRangeResult {
  document: DocumentRecord;
  revision: DocumentRevision;
  totalLines: number;
  startLine: number;
  endLine: number;
  lines: DocumentLine[];
  content: string;
  retrievalReceipt: RetrievalReceipt;
}

export interface DocumentLineDiff {
  oldStartLine: number;
  oldEndLine: number;
  newStartLine: number;
  newEndLine: number;
  oldLineCount: number;
  newLineCount: number;
  oldHash: string;
  newHash: string;
  oldLines: string[];
  newLines: string[];
  contextBefore: string[];
  contextAfter: string[];
  truncated: boolean;
}

export interface DocumentLinePatchInput {
  dataset: HubDataset;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  surface?: AgentSurface;
  sessionId?: UUID;
  runId?: UUID;
  documentId: UUID;
  parentRevisionId?: UUID;
  startLine: number;
  endLine?: number;
  replacementContent: string;
  metadata?: Record<string, unknown>;
  idempotencyKey?: string;
  now?: string;
}

export interface DocumentLinePatchResult extends DocumentMutationResult {
  linePatch: {
    startLine: number;
    endLine: number;
    insertedLineCount: number;
    deletedLineCount: number;
    diff: DocumentLineDiff;
  };
}

export interface DocumentHistoryInput {
  dataset: HubDataset;
  workspaceId: UUID;
  projectId?: UUID;
  actorId?: UUID;
  ownerId?: UUID;
  surface: ContextBundleInput["surface"];
  documentId: UUID;
  windowDays?: number;
  maxChanges?: number;
  maxDiffLines?: number;
  now?: string;
}

export interface DocumentHistoryResult {
  document: DocumentRecord;
  currentRevision: DocumentRevision;
  revisions: DocumentRevision[];
  changes: Array<{
    revision: DocumentRevision;
    parentRevision?: DocumentRevision;
    diff: DocumentLineDiff;
  }>;
  retention: {
    selectedBy: "window-days" | "max-changes";
    windowDays: number;
    maxChanges: number;
    windowChangeCount: number;
    maxChangeCount: number;
    windowBytes: number;
    maxChangeBytes: number;
  };
  retrievalReceipt: RetrievalReceipt;
}

export interface DocumentRestoreInput {
  dataset: HubDataset;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  surface?: AgentSurface;
  sessionId?: UUID;
  runId?: UUID;
  documentId: UUID;
  targetRevisionId: UUID;
  parentRevisionId?: UUID;
  metadata?: Record<string, unknown>;
  idempotencyKey?: string;
  now?: string;
}

// Per-document oversight provenance: who authored the current revision, in which run/session, how
// fresh it is. Every field is derived by joining data the hub already stores — but the joins are
// NOT guaranteed: an agent identity can be rotated/revoked (actor missing) and a source receipt can
// be GC'd (no session), so authoring identity and sessionId are optional and degrade to undefined
// rather than throwing. There is no runId on receipts; the producing run is surfaced as sessionId.
export interface DocumentProvenance {
  documentId: UUID;
  version: number;
  createdAt: string;
  updatedAt: string;
  lastIndexedAt?: string;
  authoringActorId?: UUID;
  authoringActorDisplayName?: string;
  authoringRuntimeFamily?: AgentRuntimeFamily;
  authoringSurface?: AgentSurface;
  // The run/session that produced the current revision. Undefined when the source receipt aged out.
  sessionId?: UUID;
  ageDays: number;
  // Age-based staleness signal (older than staleAfterDays).
  isStale: boolean;
  // Content was edited after its last successful index pass (lastIndexedAt < updatedAt).
  needsReindex: boolean;
}

// One inbound link to a document, enriched with the source document's path/title for display.
export interface DocumentBacklink {
  fromDocumentId: UUID;
  fromPath: string;
  fromTitle: string;
  kind: DocumentInterlink["kind"];
}

export interface DocumentBacklinkInput {
  dataset: HubDataset;
  workspaceId: UUID;
  projectId?: UUID;
  actorId?: UUID;
  ownerId?: UUID;
  surface: ContextBundleInput["surface"];
  documentId: UUID;
  now?: string;
}

export interface DocumentBacklinkResult {
  documentId: UUID;
  // The target, echoed only when it is visible to the viewer (undefined otherwise — no existence leak).
  document?: { id: UUID; path: string; title: string };
  backlinks: DocumentBacklink[];
  retrievalReceipt: RetrievalReceipt;
}

export interface DocumentProvenanceInput {
  dataset: HubDataset;
  workspaceId: UUID;
  projectId?: UUID;
  actorId?: UUID;
  ownerId?: UUID;
  surface: ContextBundleInput["surface"];
  documentId?: UUID;
  status?: DocumentStatus | "all";
  staleAfterDays?: number;
  now?: string;
}

export interface DocumentProvenanceResult {
  items: DocumentProvenance[];
  retrievalReceipt: RetrievalReceipt;
}

export type DocumentLifecycleState = "active" | "stale" | "needs-reindex" | "canonical" | "compiled" | "archived";

export type DocumentGardenerRecommendationAction =
  | "refresh-stale"
  | "reindex"
  | "repair-links"
  | "suggest-related"
  | "suggest-link"
  | "prefer-compiled"
  | "promote-canonical"
  | "archive-candidate";

export type DocumentGardenerRecommendationSeverity = "info" | "low" | "medium" | "high";

export interface DocumentLifecycleAssessment {
  documentId: UUID;
  state: DocumentLifecycleState;
  status: DocumentStatus;
  title: string;
  path: string;
  contextSourceId?: UUID;
  ageDays?: number;
  isStale: boolean;
  needsReindex: boolean;
  isCompiled: boolean;
  isCanonical: boolean;
  coveredByCompiledDocumentId?: UUID;
  outgoingLinkCount: number;
  unresolvedLinkCount: number;
  backlinkCount: number;
  injectionScoreMultiplier: number;
  reasons: string[];
}

export interface DocumentGardenerRecommendation {
  id: UUID;
  action: DocumentGardenerRecommendationAction;
  severity: DocumentGardenerRecommendationSeverity;
  documentId: UUID;
  relatedDocumentId?: UUID;
  reason: string;
  metadata?: Record<string, unknown>;
}

export interface DocumentInjectionScore {
  retrievalScore: number;
  injectionScore: number;
  multiplier: number;
  factors: Record<string, number>;
  reasons: string[];
}

export interface DocumentGardenerInput {
  dataset: HubDataset;
  workspaceId: UUID;
  projectId?: UUID;
  actorId?: UUID;
  ownerId?: UUID;
  surface: ContextBundleInput["surface"];
  contextSourceId?: UUID;
  status?: DocumentStatus | "all";
  staleAfterDays?: number;
  now?: string;
}

export interface DocumentGardenerPlanResult {
  assessments: DocumentLifecycleAssessment[];
  recommendations: DocumentGardenerRecommendation[];
  summary: {
    total: number;
    byState: Record<DocumentLifecycleState, number>;
    stale: number;
    needsReindex: number;
    unresolvedLinks: number;
    coveredByCompiled: number;
  };
  retrievalReceipt: RetrievalReceipt;
}

export interface DocumentGraphInput {
  dataset: HubDataset;
  workspaceId: UUID;
  projectId?: UUID;
  actorId?: UUID;
  ownerId?: UUID;
  surface: ContextBundleInput["surface"];
  status?: DocumentStatus | "all";
  now?: string;
  // Hard cap on rendered nodes (default 500). When the gated set is larger we keep the
  // highest-degree nodes and set `truncated`; we never silently drop the rest.
  maxNodes?: number;
}

export interface DocumentGraphResult {
  nodes: DocumentGraphNode[];
  edges: DocumentGraphEdge[];
  truncated: boolean;
  retrievalReceipt: RetrievalReceipt;
}
