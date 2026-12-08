import { redactSecretsForEmbedding } from "../encryption.js";
import { redactAgentVisibleValue } from "../diagnostics-redaction.js";
import { contextSourceMatchesReference, findContextSourceByReference } from "../context-sources.js";
import { matchesSecretPath } from "../harness-enforcement.js";
import {
  buildObsidianLinkIndex,
  obsidianAliasesFromMetadata,
  OBSIDIAN_LINK_PARSER_VERSION,
  parseObsidianLinks
} from "../obsidian-links.js";
import type { ParsedObsidianLink } from "../obsidian-links.js";
import { sha256 } from "../receipt.js";
import { knobNumber } from "../tuning/index.js";
import type { HubTuning } from "../tuning/index.js";
import {
  canReadResource,
  isAudienceMutable,
  isAudienceReadable,
  isUnknownAudienceMarking,
  resolveResourceMarking,
  resolveResourceViewer,
  resolveResourceViewerByOwner
} from "../sharing.js";
import type { ResourceViewer } from "../sharing.js";
import type { DocumentGraphEdge, DocumentGraphNode } from "../document-graph.js";
import type {
  AgentSurface,
  ContextBundleInput,
  DocumentChunk,
  DocumentExtractionMode,
  DocumentKind,
  DocumentRecord,
  DocumentRevision,
  HubDataset,
  ResourceAudience,
  ResourceMarking,
  ResourceScope,
  RetrievalReceipt,
  UUID
} from "../types.js";
import type { DocumentContextInput, DocumentLineDiff, DocumentSearchInput, DocumentWriteInput } from "./types.js";

export const DEFAULT_MIME_TYPE = "text/markdown";
export const REVISION_VISIBILITY_METADATA_KEY = "revisionVisibility";
export const REVISION_LINK_CACHE_METADATA_KEY = "obsidianLinkCache";

export type DocumentRevisionVisibility = Pick<ResourceMarking, "audience" | "seatOwnerId" | "crewId" | "projectId"> & {
  capturedAt: string;
};

export function buildDocumentLinkIndex(documents: DocumentRecord[]) {
  return buildObsidianLinkIndex(documents.map((document) => ({
    documentId: document.id,
    path: document.path,
    title: document.title,
    aliases: obsidianAliasesFromMetadata(document.metadata)
  })));
}

// Keep raw age here: lifecycle and provenance intentionally use different rounding rules.
export function rawDocumentStaleness(
  document: { updatedAt?: string; lastIndexedAt?: string },
  nowMs: number
): { ageDays: number | undefined; needsReindex: boolean } {
  const updatedAtMs = document.updatedAt ? Date.parse(document.updatedAt) : NaN;
  const indexedAtMs = document.lastIndexedAt ? Date.parse(document.lastIndexedAt) : undefined;
  return {
    ageDays: Number.isFinite(updatedAtMs) ? Math.max(0, (nowMs - updatedAtMs) / (24 * 60 * 60 * 1000)) : undefined,
    // A missing index timestamp still needs indexing, even with an invalid update timestamp.
    needsReindex: indexedAtMs === undefined || (
      Number.isFinite(indexedAtMs) && Number.isFinite(updatedAtMs) && indexedAtMs < updatedAtMs
    )
  };
}

export function scoped(projectId?: UUID): { scope: ResourceScope; projectId?: UUID } {
  return projectId ? { scope: "project", projectId } : { scope: "global" };
}

export function inScope(resource: { workspaceId: UUID; scope: ResourceScope; projectId?: UUID }, workspaceId: UUID, projectId?: UUID): boolean {
  if (resource.workspaceId !== workspaceId) return false;
  if (resource.scope === "global") return true;
  return Boolean(projectId && resource.projectId === projectId);
}

function documentWriteIsCompleteForRead(document: DocumentRecord): boolean {
  const marker = document.metadata?.documentWriteCompleteness;
  if (!marker || typeof marker !== "object" || Array.isArray(marker)) return true;
  return (marker as { status?: unknown }).status !== "pending";
}


export function sameProject(left?: UUID, right?: UUID): boolean {
  return (left ?? "") === (right ?? "");
}

export function inMutationScope(resource: { workspaceId: UUID; projectId?: UUID }, workspaceId: UUID, projectId?: UUID): boolean {
  return resource.workspaceId === workspaceId && sameProject(resource.projectId, projectId);
}

export function assertDocumentMutableInScope(document: DocumentRecord, input: { workspaceId: UUID; projectId?: UUID }): void {
  if (inMutationScope(document, input.workspaceId, input.projectId)) return;
  const owner = document.projectId ? `project ${document.projectId}` : "the global workspace scope";
  throw new Error(`Document ${document.id} is readable here but can only be mutated from ${owner}.`);
}

export function basename(path: string): string {
  return path.split("/").filter(Boolean).pop() ?? path;
}

export function slugPath(value: string): string {
  return value
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\/+/, "")
    .replace(/\s+/g, "-")
    .replace(/[^a-zA-Z0-9._/-]+/g, "-")
    .replace(/\/+/g, "/")
    .replace(/-+/g, "-");
}

export function assertSafeDocumentPath(path: string): string {
  const normalized = slugPath(path);
  if (!normalized || normalized === "." || normalized.includes("..")) {
    throw new Error("Document path must be a non-empty relative path without traversal segments.");
  }
  if (matchesSecretPath(normalized)) {
    throw new Error(`Document path ${normalized} looks secret-bearing; store a vault reference instead.`);
  }
  return normalized;
}

export function extensionFromPath(path: string): string | undefined {
  const name = basename(path).toLowerCase();
  const index = name.lastIndexOf(".");
  return index >= 0 ? name.slice(index + 1) : undefined;
}

export function inferMimeType(path: string, mimeType?: string): string {
  if (mimeType?.trim()) return mimeType.trim().toLowerCase();
  switch (extensionFromPath(path)) {
    case "md":
    case "mdx":
      return "text/markdown";
    case "txt":
      return "text/plain";
    case "html":
    case "htm":
      return "text/html";
    case "json":
      return "application/json";
    case "csv":
      return "text/csv";
    case "ts":
    case "tsx":
    case "js":
    case "jsx":
    case "py":
    case "sol":
    case "rs":
    case "go":
      return "text/x-source";
    case "svg":
      return "image/svg+xml";
    case "png":
      return "image/png";
    case "jpg":
    case "jpeg":
      return "image/jpeg";
    case "webp":
      return "image/webp";
    case "gif":
      return "image/gif";
    case "pdf":
      return "application/pdf";
    case "docx":
      return "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
    default:
      return DEFAULT_MIME_TYPE;
  }
}

export function inferDocumentKind(path: string, mimeType: string): DocumentKind {
  const ext = extensionFromPath(path);
  if (mimeType.includes("markdown") || ext === "md" || ext === "mdx") return "markdown";
  if (mimeType.startsWith("text/html") || ext === "html" || ext === "htm") return "html";
  if (mimeType.includes("json") || ext === "json") return "json";
  if (mimeType.includes("csv") || ext === "csv") return "csv";
  if (mimeType === "text/x-source" || ["ts", "tsx", "js", "jsx", "py", "sol", "rs", "go"].includes(ext ?? "")) return "code";
  if (mimeType.startsWith("text/")) return "text";
  if (mimeType === "image/svg+xml" || ext === "svg") return "image";
  if (mimeType.startsWith("image/")) return "image";
  if (mimeType.includes("pdf") || ext === "pdf") return "pdf";
  if (mimeType.includes("wordprocessingml") || ext === "docx") return "docx";
  return "binary";
}

export function stripHtml(value: string): string {
  return value
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/\s+/g, " ")
    .trim();
}

export function metadataText(metadata: Record<string, unknown> | undefined): string {
  const candidates = ["altText", "caption", "description", "ocrText", "transcript", "summary"]
    .map((key) => metadata?.[key])
    .filter((value): value is string => typeof value === "string" && value.trim().length > 0);
  return candidates.join("\n\n").trim();
}

export function decodeContent(input: DocumentWriteInput): { text?: string; rawHash?: string; byteLength: number } {
  if (input.contentBase64 !== undefined) {
    const bytes = Buffer.from(input.contentBase64, "base64");
    return { text: bytes.toString("utf8"), rawHash: sha256(input.contentBase64), byteLength: bytes.byteLength };
  }
  if (input.content !== undefined) {
    return { text: input.content, rawHash: sha256(input.content), byteLength: Buffer.byteLength(input.content, "utf8") };
  }
  return { byteLength: 0 };
}

export function normalizeContent(input: {
  rawText?: string;
  metadata?: Record<string, unknown>;
  kind: DocumentKind;
  path: string;
  title: string;
  mimeType: string;
}): { content: string; extractionMode: DocumentExtractionMode } {
  const rawText = input.rawText?.replace(/\r\n?/g, "\n");
  if (rawText !== undefined && rawText.length > 0) {
    switch (input.kind) {
      case "markdown":
        return { content: rawText, extractionMode: "markdown" };
      case "html":
        return { content: stripHtml(rawText), extractionMode: "html-stripped" };
      case "json":
        try {
          return { content: JSON.stringify(JSON.parse(rawText), null, 2), extractionMode: "json-stringified" };
        } catch {
          return { content: rawText, extractionMode: "plain-text" };
        }
      case "csv":
        return { content: rawText, extractionMode: "csv-text" };
      case "image":
        return { content: rawText, extractionMode: input.mimeType === "image/svg+xml" ? "svg-text" : "agent-provided" };
      default:
        return { content: rawText, extractionMode: "plain-text" };
    }
  }

  const derived = metadataText(input.metadata);
  if (derived) return { content: derived, extractionMode: "metadata" };

  return {
    content: [`title: ${input.title}`, `path: ${input.path}`, `mime: ${input.mimeType}`, `kind: ${input.kind}`].join("\n"),
    extractionMode: "metadata"
  };
}

export function assertNoSecrets(path: string, content: string, options: { acceptSecretRiskReason?: string } = {}): void {
  if (matchesSecretPath(path)) {
    throw new Error(`Document path ${path} looks secret-bearing; store a vault reference instead.`);
  }
  const redacted = redactSecretsForEmbedding(content);
  if (redacted.redacted && !options.acceptSecretRiskReason?.trim()) {
    throw new Error(`Document content contains secret-looking material (${redacted.types.join(", ")}); store a vault reference instead.`);
  }
}

export function assertNoSecretMetadata(metadata: Record<string, unknown> | undefined): void {
  if (!metadata) return;
  const safe = redactAgentVisibleValue(metadata);
  const serialized = JSON.stringify(safe);
  if (/\[(?:REDACTED:[^\]]+|redacted|unserializable)\]/.test(serialized)) {
    throw new Error("Document metadata contains secret-looking material or unsupported values; store a vault reference instead.");
  }
}

export function assertNoSecretText(label: string, value: string): void {
  const redacted = redactSecretsForEmbedding(value);
  if (redacted.redacted) {
    throw new Error(`Document ${label} contains secret-looking material (${redacted.types.join(", ")}); store a vault reference instead.`);
  }
}

export function assertSafeDocumentSourceUri(sourceUri: string): string {
  const trimmed = sourceUri.trim();
  if (!trimmed) throw new Error("Document sourceUri must be a non-empty reference.");
  try {
    const parsed = new URL(trimmed);
    if (parsed.username || parsed.password) {
      throw new Error("Document sourceUri must not include URL userinfo.");
    }
    if (parsed.search) {
      throw new Error("Document sourceUri must not include query strings.");
    }
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("Document sourceUri")) throw error;
    if (trimmed.includes("?")) {
      throw new Error("Document sourceUri must not include query strings.");
    }
  }
  const redacted = redactSecretsForEmbedding(trimmed);
  if (redacted.redacted) {
    throw new Error(`Document sourceUri contains secret-looking material (${redacted.types.join(", ")}); store raw material behind rawContentRef.`);
  }
  return trimmed;
}

export function normalizeRawContentRef(rawContentRef?: string): string | undefined {
  if (!rawContentRef) return undefined;
  const trimmed = rawContentRef.trim();
  if (!trimmed) return undefined;
  if (!trimmed.startsWith("vault://")) {
    throw new Error("Document rawContentRef must be a vault:// reference.");
  }
  if (trimmed.includes("?")) {
    throw new Error("Document rawContentRef must not include query strings.");
  }
  return trimmed;
}

export function findContextSource(dataset: HubDataset, input: DocumentWriteInput) {
  if (!input.contextSourceId) return undefined;
  const source = findContextSourceByReference({
    dataset,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    contextSourceId: input.contextSourceId,
    enabledOnly: true,
    inScope
  });
  if (!source) throw new Error(`Context source ${input.contextSourceId} was not found in scope.`);
  return source;
}

export function resolveDocumentForWrite(input: DocumentWriteInput, sourceUri: string): DocumentRecord | undefined {
  if (input.documentId) {
    const existing = input.dataset.documents.find((item) => item.id === input.documentId && inScope(item, input.workspaceId, input.projectId));
    if (!existing) throw new Error(`Document ${input.documentId} was not found in scope.`);
    return existing;
  }
  return input.dataset.documents.find(
    (item) =>
      item.workspaceId === input.workspaceId &&
      inMutationScope(item, input.workspaceId, input.projectId) &&
      item.status === "active" &&
      item.sourceUri === sourceUri
  );
}

export function nextVersion(dataset: HubDataset, documentId: UUID): number {
  return Math.max(0, ...dataset.documentRevisions.filter((item) => item.documentId === documentId).map((item) => item.version)) + 1;
}

export function currentRevision(dataset: HubDataset, document: DocumentRecord, revisionId?: UUID): DocumentRevision {
  const id = revisionId ?? document.currentRevisionId;
  const revision = dataset.documentRevisions.find((item) => item.id === id && item.documentId === document.id);
  if (!revision) throw new Error(`Revision ${id} was not found for document ${document.id}.`);
  return revision;
}

export function isResourceAudience(value: unknown): value is ResourceAudience {
  return value === "seat-private" || value === "seat-crew" || value === "project-shared" || value === "workspace-shared";
}

export function documentRevisionVisibilityFromMetadata(revision: DocumentRevision): DocumentRevisionVisibility | undefined {
  const value = revision.metadata?.[REVISION_VISIBILITY_METADATA_KEY];
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const visibility = value as Record<string, unknown>;
  if (!isResourceAudience(visibility.audience)) return undefined;
  return {
    audience: visibility.audience,
    seatOwnerId: typeof visibility.seatOwnerId === "string" ? visibility.seatOwnerId : undefined,
    crewId: typeof visibility.crewId === "string" ? visibility.crewId : undefined,
    projectId: typeof visibility.projectId === "string" ? visibility.projectId : undefined,
    capturedAt: typeof visibility.capturedAt === "string" ? visibility.capturedAt : revision.createdAt
  };
}

const OBSIDIAN_LINK_KINDS = new Set<unknown>(["wiki", "markdown"]);
const OBSIDIAN_ANCHOR_KINDS = new Set<unknown>(["heading", "block"]);

function isCachedObsidianLink(value: unknown): value is ParsedObsidianLink {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const link = value as Record<string, unknown>;
  return (
    typeof link.raw === "string" &&
    typeof link.target === "string" &&
    typeof link.documentTarget === "string" &&
    typeof link.embedded === "boolean" &&
    typeof link.position === "number" &&
    OBSIDIAN_LINK_KINDS.has(link.kind) &&
    (link.label === undefined || typeof link.label === "string") &&
    (link.anchor === undefined || typeof link.anchor === "string") &&
    (link.anchorKind === undefined || OBSIDIAN_ANCHOR_KINDS.has(link.anchorKind))
  );
}

export function buildRevisionLinkCacheMetadata(links: ParsedObsidianLink[]): Record<string, unknown> {
  return { parserVersion: OBSIDIAN_LINK_PARSER_VERSION, links };
}

function revisionLinkCacheFromMetadata(revision: DocumentRevision): ParsedObsidianLink[] | undefined {
  const value = revision.metadata?.[REVISION_LINK_CACHE_METADATA_KEY];
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const cache = value as Record<string, unknown>;
  // A version mismatch (parser changed since the revision was written) or any malformed entry
  // (hand-crafted metadata, lossy round-trip) falls back to a live parse — never a partial cache.
  if (cache.parserVersion !== OBSIDIAN_LINK_PARSER_VERSION) return undefined;
  if (!Array.isArray(cache.links) || !cache.links.every(isCachedObsidianLink)) return undefined;
  return cache.links;
}

// Revisions are immutable, so a (revisionId, contentHash) parse never invalidates — the memo only
// needs an LRU bound, not invalidation. Pre-cache-era revisions pay one parse per process, then
// hit the memo; post-cache revisions read straight from metadata even in fresh CLI/MCP processes.
const PARSED_LINK_MEMO_MAX = 4096;
const parsedLinkMemo = new Map<string, ParsedObsidianLink[]>();

export function parsedLinksForRevision(revision: DocumentRevision): ParsedObsidianLink[] {
  const memoKey = `${revision.id}:${revision.contentHash}`;
  const memoized = parsedLinkMemo.get(memoKey);
  if (memoized) {
    parsedLinkMemo.delete(memoKey);
    parsedLinkMemo.set(memoKey, memoized);
    return memoized;
  }
  // Callers must treat the returned array as immutable — it is shared across calls via the memo.
  const links = revisionLinkCacheFromMetadata(revision) ?? parseObsidianLinks(revision.content);
  if (parsedLinkMemo.size >= PARSED_LINK_MEMO_MAX) {
    const oldest = parsedLinkMemo.keys().next().value;
    if (oldest !== undefined) parsedLinkMemo.delete(oldest);
  }
  parsedLinkMemo.set(memoKey, links);
  return links;
}

export function captureDocumentRevisionVisibility(input: {
  dataset: HubDataset;
  document?: DocumentRecord;
  workspaceId: UUID;
  projectId?: UUID;
  actorId?: UUID;
  documentId: UUID;
  scope: ResourceScope;
  now: string;
}): DocumentRevisionVisibility | undefined {
  if (input.document) {
    const marking = resolveResourceMarking(input.dataset, input.document, "document", input.document.id);
    if (isUnknownAudienceMarking(marking)) return undefined;
    return {
      audience: marking.audience,
      seatOwnerId: marking.seatOwnerId,
      crewId: marking.crewId,
      projectId: marking.projectId,
      capturedAt: input.now
    };
  }

  const viewer = resolveResourceViewer(input.dataset, input.workspaceId, input.actorId, { projectId: input.projectId });
  return {
    audience: "seat-private",
    seatOwnerId: viewer.ownerId,
    projectId: input.projectId,
    capturedAt: input.now
  };
}

// Resolve the audience viewer for a document READ. Session-authenticated web reads pass an
// ownerId (the verified Supabase user) and no actorId, so identity comes from the user, not a
// client-supplied seat; agent reads pass actorId. Owner-keyed resolution wins only when there
// is no actorId, so an agent's reads always resolve through its seat.
export function resolveDocumentViewer(
  dataset: HubDataset,
  input: { workspaceId: UUID; projectId?: UUID; actorId?: UUID; ownerId?: UUID }
): ResourceViewer {
  if (input.actorId == null && input.ownerId != null) {
    return resolveResourceViewerByOwner(dataset, input.workspaceId, input.ownerId, { projectId: input.projectId });
  }
  return resolveResourceViewer(dataset, input.workspaceId, input.actorId, { projectId: input.projectId });
}

export function canReadDocument(dataset: HubDataset, document: DocumentRecord, input: { workspaceId: UUID; projectId?: UUID; actorId?: UUID; ownerId?: UUID; raw?: boolean }): boolean {
  if (!documentWriteIsCompleteForRead(document)) return false;
  const viewer = resolveDocumentViewer(dataset, input);
  return isAudienceReadable({
    dataset,
    viewer,
    resource: document,
    resourceKind: "document",
    resourceId: document.id,
    requiredPermission: input.raw ? "raw-io" : "read"
  });
}

export function canMutateDocument(dataset: HubDataset, document: DocumentRecord, input: { workspaceId: UUID; projectId?: UUID; actorId?: UUID }): boolean {
  const viewer = resolveResourceViewer(dataset, input.workspaceId, input.actorId, { projectId: input.projectId });
  return isAudienceMutable({
    dataset,
    viewer,
    resource: document,
    resourceKind: "document",
    resourceId: document.id
  });
}

export function assertCanMutateDocument(dataset: HubDataset, document: DocumentRecord, input: { workspaceId: UUID; projectId?: UUID; actorId?: UUID }): void {
  if (!canMutateDocument(dataset, document, input)) {
    throw new Error(`Document ${document.id} requires owner, admin, or write-grant mutation access.`);
  }
}

export function isDocumentOwnerOrPrivilegedReader(dataset: HubDataset, document: DocumentRecord, input: { workspaceId: UUID; projectId?: UUID; actorId?: UUID; ownerId?: UUID }): boolean {
  const viewer = resolveDocumentViewer(dataset, input);
  const marking = resolveResourceMarking(dataset, document, "document", document.id);
  if (marking.seatOwnerId && viewer.ownerId && marking.seatOwnerId === viewer.ownerId) return true;
  const creator = document.createdBy
    ? dataset.actors.find((actor) => actor.workspaceId === document.workspaceId && actor.id === document.createdBy)
    : undefined;
  if (creator?.ownerId && viewer.ownerId && creator.ownerId === viewer.ownerId) return true;
  return viewer.workspaceId === marking.workspaceId && (viewer.role === "owner" || viewer.role === "admin");
}

export function canReadDocumentRevision(
  dataset: HubDataset,
  document: DocumentRecord,
  revision: DocumentRevision,
  input: { workspaceId: UUID; projectId?: UUID; actorId?: UUID; ownerId?: UUID; raw?: boolean; now?: string }
): boolean {
  if (revision.id === document.currentRevisionId) return true;
  if (isDocumentOwnerOrPrivilegedReader(dataset, document, input)) return true;

  const visibility = documentRevisionVisibilityFromMetadata(revision);
  if (!visibility) return false;
  const viewer = resolveDocumentViewer(dataset, input);
  const revisionCreatedAt = Date.parse(revision.createdAt);
  const grantsAtRevision = dataset.resourceShareGrants.filter((grant) => Date.parse(grant.grantedAt) <= revisionCreatedAt);
  return canReadResource({
    marking: {
      id: `revision_visibility_${revision.id}`,
      workspaceId: document.workspaceId,
      resourceKind: "document",
      resourceId: document.id,
      audience: visibility.audience,
      seatOwnerId: visibility.seatOwnerId,
      crewId: visibility.crewId,
      projectId: visibility.projectId,
      createdAt: visibility.capturedAt,
      updatedAt: visibility.capturedAt
    },
    viewer,
    grants: grantsAtRevision,
    requiredPermission: input.raw ? "raw-io" : "read",
    now: input.now ? new Date(input.now) : undefined
  });
}

export function assertCanReadDocumentRevision(
  dataset: HubDataset,
  document: DocumentRecord,
  revision: DocumentRevision,
  input: { workspaceId: UUID; projectId?: UUID; actorId?: UUID; ownerId?: UUID; raw?: boolean; now?: string }
): void {
  if (!canReadDocumentRevision(dataset, document, revision, input)) {
    throw new Error(`Revision ${revision.id} is not readable by this actor.`);
  }
}

export function visibleDocument(input: { dataset: HubDataset; workspaceId: UUID; projectId?: UUID; actorId?: UUID; ownerId?: UUID; documentId: UUID; raw?: boolean }): DocumentRecord {
  const document = input.dataset.documents.find((item) => item.id === input.documentId && inScope(item, input.workspaceId, input.projectId));
  if (!document || document.status === "archived") throw new Error(`Document ${input.documentId} was not found in scope.`);
  if (!canReadDocument(input.dataset, document, input)) throw new Error(`Document ${input.documentId} is not readable by this actor.`);
  return document;
}

export function clampDocumentSearchMaxItems(input: { maxItems?: number; tuning?: HubTuning }): number {
  const maxItems = input.maxItems !== undefined && !Number.isNaN(input.maxItems) ? input.maxItems : knobNumber("documents.searchDefaultMaxItems", input.tuning);
  return Math.max(
    1,
    Math.min(knobNumber("documents.searchMaxItems", input.tuning), maxItems)
  );
}

export function clampDocumentContextMaxChunks(input: { maxChunks?: number; tuning?: HubTuning }): number {
  return Math.max(
    1,
    Math.min(knobNumber("documents.contextMaxChunks", input.tuning), input.maxChunks ?? knobNumber("documents.contextDefaultMaxChunks", input.tuning))
  );
}

export function documentMatchesContextSource(dataset: HubDataset, document: DocumentRecord, contextSourceId: UUID | undefined): boolean {
  if (!contextSourceId) return true;
  if (document.contextSourceId === contextSourceId) return true;
  if (!document.contextSourceId) return false;
  const source = dataset.contextSources.find((item) => item.id === document.contextSourceId);
  return source ? contextSourceMatchesReference(source, contextSourceId) : false;
}

// Semantic RPC hits bypass RLS. Both search paths must resolve candidates through this corpus
// before ordering, facets, slicing or counts can expose anything to the viewer.
export function readableDocumentSearchCorpus(input: DocumentSearchInput) {
  const visibleDocuments = input.dataset.documents.filter((document) =>
    document.status === "active" &&
    inScope(document, input.workspaceId, input.projectId) &&
    documentMatchesContextSource(input.dataset, document, input.contextSourceId) &&
    canReadDocument(input.dataset, document, input)
  );
  const documentsById = new Map(visibleDocuments.map((document) => [document.id, document]));
  const currentRevisions = input.dataset.documentRevisions.filter(
    (revision) => documentsById.get(revision.documentId)?.currentRevisionId === revision.id
  );
  const revisionsById = new Map(currentRevisions.map((revision) => [revision.id, revision]));
  const readableChunks = input.dataset.documentChunks.filter((chunk) => documentsById.has(chunk.documentId) && revisionsById.has(chunk.revisionId));
  return { visibleDocuments, documentsById, revisionsById, readableChunks };
}

export function loadReadableContextRevision(input: DocumentContextInput) {
  const document = visibleDocument(input);
  const revision = currentRevision(input.dataset, document, input.revisionId);
  assertCanReadDocumentRevision(input.dataset, document, revision, input);
  const visibleRevision = redactRevisionForRead(input.dataset, document, revision, input);
  const allChunks = chunksForRevision(input.dataset, revision);
  return { document, revision, visibleRevision, allChunks };
}

export function chunksForRevision(dataset: HubDataset, revision: DocumentRevision): DocumentChunk[] {
  return dataset.documentChunks
    .filter((item) => item.documentId === revision.documentId && item.revisionId === revision.id)
    .sort((left, right) => left.chunkIndex - right.chunkIndex);
}

export function createRetrievalReceipt(input: {
  workspaceId: UUID;
  projectId?: UUID;
  actorId?: UUID;
  surface: ContextBundleInput["surface"];
  query: string;
  itemIds: UUID[];
  citationIds: UUID[];
  maxItems: number;
  truncated: boolean;
  now: string;
  metadata?: Record<string, unknown>;
}): RetrievalReceipt {
  return {
    id: `retrieval_${sha256({ query: input.query, itemIds: input.itemIds, now: input.now }).slice(0, 24)}`,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    scope: input.projectId ? "project" : "global",
    actorId: input.actorId,
    surface: input.surface,
    query: input.query,
    budget: {
      tier: "custom",
      maxTokens: 10_000,
      maxItems: Math.max(1, input.maxItems),
      perSourceSoftCap: 1,
      budgetMode: "content"
    },
    itemIds: input.itemIds,
    citationIds: input.citationIds,
    truncated: input.truncated,
    cacheStatus: "miss",
    sourceCounts: { docs: input.itemIds.length },
    createdAt: input.now,
    metadata: input.metadata
  };
}

/**
 * Natural-language tokenizer for the lexical chunk ranker. NOT an identifier sanitizer: the input
 * is the operator's free-form search query on one side and document prose on the other, and the
 * output is never persisted, slugged, or used as a path.
 *
 * The class keeps `\p{L}\p{N}` (so Turkish, German, Cyrillic and CJK words survive as whole
 * tokens instead of shattering into sub-minimum-length fragments) plus `\p{M}`, because
 * `"İ".toLowerCase()` is `i` + U+0307 and without combining marks the token would split at the
 * mark. `._-` stay word-internal exactly as before, so `v1.2.3` and `packages/core` still behave.
 * For pure-ASCII input the class is equivalent to the incumbent `[^a-z0-9._-]+`.
 */
const CHUNK_TOKEN_SEPARATOR = /[^\p{L}\p{N}\p{M}._-]+/u;
const NON_ASCII_TEXT = /[^\u0000-\u007f]/;

/**
 * Lowercase + NFC so a composed `ç` (U+00E7) in the query matches a decomposed `c`+U+0327 in the
 * document body and vice versa; both sides of the comparison go through this one function. NFC is
 * the identity on ASCII, and the ASCII guard keeps it off the hot path entirely for ASCII text.
 */
function normalizeChunkRankingText(value: string): string {
  const lowered = value.toLowerCase();
  return NON_ASCII_TEXT.test(lowered) ? lowered.normalize("NFC") : lowered;
}

/**
 * A token counts as content when it carries a letter or a digit. The one exception is a token made
 * only of the word-internal punctuation the class already kept (`"..."`, `"--"`): the incumbent
 * accepted those and ASCII output must stay byte-identical. A run of bare combining marks is the
 * one thing `\p{M}` newly admits that is not a word, and it is dropped. No ASCII code point is
 * `\p{M}`, so this predicate is a no-op on ASCII input.
 */
function carriesContent(token: string): boolean {
  return /[\p{L}\p{N}]/u.test(token) || !/\p{M}/u.test(token);
}

export function rankChunks(chunks: DocumentChunk[], query: string): Array<{ chunk: DocumentChunk; score: number }> {
  const tokens = normalizeChunkRankingText(query)
    .split(CHUNK_TOKEN_SEPARATOR)
    .filter((token) => token.length >= 2 && carriesContent(token));
  if (!tokens.length) {
    return chunks.map((chunk, index) => ({ chunk, score: 1 / (index + 1) }));
  }
  return chunks
    .map((chunk) => {
      const text = normalizeChunkRankingText(`${chunk.content} ${chunk.scopePath} ${chunk.semanticPath}`);
      const matches = tokens.filter((token) => text.includes(token)).length;
      const score = matches === 0 ? 0 : matches / tokens.length + 1 / (chunk.chunkIndex + 10);
      return { chunk, score };
    })
    .filter((item) => item.score > 0)
    .sort((left, right) => right.score - left.score);
}

export function splitDocumentLines(content: string): { lines: string[]; finalNewline: boolean } {
  const finalNewline = content.endsWith("\n");
  const body = finalNewline ? content.slice(0, -1) : content;
  return { lines: body.length ? body.split("\n") : [], finalNewline };
}

export function joinDocumentLines(lines: string[], finalNewline: boolean): string {
  const body = lines.join("\n");
  return finalNewline && lines.length > 0 ? `${body}\n` : body;
}

export function splitReplacementLines(content: string): string[] {
  if (content.length === 0) return [];
  const body = content.endsWith("\n") ? content.slice(0, -1) : content;
  return body.length ? body.split("\n") : [""];
}

export function createDocumentLineDiff(
  oldContent: string,
  newContent: string,
  maxChangedLines = knobNumber("documents.historyMaxDiffLines")
): DocumentLineDiff {
  const oldLines = splitDocumentLines(oldContent).lines;
  const newLines = splitDocumentLines(newContent).lines;
  let prefix = 0;
  while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) prefix += 1;
  let suffix = 0;
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  const oldChanged = oldLines.slice(prefix, oldLines.length - suffix);
  const newChanged = newLines.slice(prefix, newLines.length - suffix);
  const perSideLimit = Math.max(1, Math.floor(maxChangedLines / 2));
  const oldPreview = oldChanged.slice(0, perSideLimit);
  const newPreview = newChanged.slice(0, perSideLimit);
  return {
    oldStartLine: oldChanged.length ? prefix + 1 : prefix,
    oldEndLine: oldChanged.length ? prefix + oldChanged.length : prefix,
    newStartLine: newChanged.length ? prefix + 1 : prefix,
    newEndLine: newChanged.length ? prefix + newChanged.length : prefix,
    oldLineCount: oldChanged.length,
    newLineCount: newChanged.length,
    oldHash: sha256(oldContent),
    newHash: sha256(newContent),
    oldLines: oldPreview,
    newLines: newPreview,
    contextBefore: oldLines.slice(Math.max(0, prefix - 2), prefix),
    contextAfter: oldLines.slice(oldLines.length - suffix, Math.min(oldLines.length - suffix + 2, oldLines.length)),
    truncated: oldPreview.length < oldChanged.length || newPreview.length < newChanged.length
  };
}

export function resolveDocumentLinkPath(fromPath: string, rawTarget: string): string | undefined {
  const cleaned = rawTarget.trim().replace(/#.*/, "");
  if (!cleaned || /^[a-z][a-z0-9+.-]*:/i.test(cleaned) || cleaned.startsWith("#")) return undefined;
  const fromParts = fromPath.split("/").filter(Boolean);
  fromParts.pop();
  const parts = (cleaned.startsWith("/") ? cleaned.slice(1) : [...fromParts, cleaned].join("/")).split("/");
  const normalized: string[] = [];
  for (const part of parts) {
    if (!part || part === ".") continue;
    if (part === "..") normalized.pop();
    else normalized.push(part);
  }
  return normalized.join("/");
}

export function documentPathCandidates(path: string): string[] {
  return path.endsWith(".md") ? [path] : [path, `${path}.md`, `${path}/index.md`];
}

export function historyPayloadBytes(revisions: DocumentRevision[]): number {
  return Buffer.byteLength(JSON.stringify(revisions.map((revision) => ({
    id: revision.id,
    version: revision.version,
    contentHash: revision.contentHash,
    metadata: revision.metadata
  }))), "utf8");
}

export function visibleParentRevision(input: {
  dataset: HubDataset;
  document: DocumentRecord;
  revision: DocumentRevision;
  revisionsById: Map<UUID, DocumentRevision>;
  workspaceId: UUID;
  projectId?: UUID;
  actorId?: UUID;
  now?: string;
}): DocumentRevision | undefined {
  const parentRevision = input.revision.parentRevisionId ? input.revisionsById.get(input.revision.parentRevisionId) : undefined;
  if (!parentRevision) return undefined;
  return canReadDocumentRevision(input.dataset, input.document, parentRevision, input) ? parentRevision : undefined;
}

export function redactInvisibleParentDiffMetadata(revision: DocumentRevision, parentRevision?: DocumentRevision): DocumentRevision {
  if (parentRevision) return revision;
  const diff = revision.metadata?.documentDiff;
  if (!diff || typeof diff !== "object" || Array.isArray(diff)) return revision;
  return {
    ...revision,
    metadata: {
      ...(revision.metadata ?? {}),
      documentDiff: {
        ...(diff as Record<string, unknown>),
        oldLines: [],
        contextBefore: [],
        contextAfter: []
      }
    }
  };
}

export function redactRevisionForRead(
  dataset: HubDataset,
  document: DocumentRecord,
  revision: DocumentRevision,
  input: { workspaceId: UUID; projectId?: UUID; actorId?: UUID; now?: string; raw?: boolean }
): DocumentRevision {
  const revisionsById = new Map(dataset.documentRevisions.map((item) => [item.id, item]));
  const visibleRevision = redactInvisibleParentDiffMetadata(revision, visibleParentRevision({
    dataset,
    document,
    revision,
    revisionsById,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    now: input.now
  }));
  return input.raw ? visibleRevision : { ...visibleRevision, rawContentRef: undefined };
}

export const DOCUMENT_FACET_KEYS = ["author", "surface", "kind", "path", "since", "run", "tag"] as const;
// field:value where value is "double-quoted", 'single-quoted', or a bare non-space run.
export const DOCUMENT_FACET_TOKEN = /(\w+):(?:"([^"]*)"|'([^']*)'|(\S+))/g;

export function resolveSinceLowerBoundMs(since: string, nowMs: number): number | undefined {
  const relative = since.trim().match(/^(\d+)\s*([hdw])$/i);
  if (relative) {
    const amount = Number(relative[1]);
    const unit = (relative[2] ?? "d").toLowerCase();
    const unitMs = unit === "h" ? 3_600_000 : unit === "w" ? 7 * 86_400_000 : 86_400_000;
    return nowMs - amount * unitMs;
  }
  const parsed = Date.parse(since);
  return Number.isNaN(parsed) ? undefined : parsed;
}

export const DEFAULT_DOCUMENT_GRAPH_MAX_NODES = knobNumber("documents.graphMaxNodes");

// Tally in/out/total degree onto each node from a given edge set. A self-loop (source === target)
// resolves both endpoints to the same node, so it counts once as out and once as in (degree += 2)
// and is never double-emitted. Degree is always derived from the EMITTED, gated edge set so it can
// never reveal a hidden neighbour.
export function applyDocumentGraphDegrees(nodes: DocumentGraphNode[], edges: DocumentGraphEdge[]): void {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  for (const node of nodes) {
    node.degree = 0;
    node.inDegree = 0;
    node.outDegree = 0;
  }
  for (const edge of edges) {
    const source = byId.get(edge.source);
    if (source) {
      source.outDegree += 1;
      source.degree += 1;
    }
    const target = byId.get(edge.target);
    if (target) {
      target.inDegree += 1;
      target.degree += 1;
    }
  }
}
