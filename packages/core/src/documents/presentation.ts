import type {
  DocumentChunk,
  DocumentRecord,
  DocumentRevision,
  RetrievalReceipt,
  UUID
} from "../types.js";
import { knobNumber } from "../tuning/index.js";
import { documentStalenessSignals, parseFacetQuery } from "./queries.js";
import type { DocumentSearchResult } from "./types.js";

export const DOCUMENT_SEARCH_SNIPPET_MAX_CHARS = 600;

export interface CompactDocumentSearchSnippet {
  snippet: string;
  snippetMatchKind: "literal-query" | "query-token" | "fallback";
  snippetTruncated: boolean;
  snippetTruncatedAtStart: boolean;
  snippetTruncatedAtEnd: boolean;
}

export interface CompactDocumentSearchItem {
  document: Pick<
    DocumentRecord,
    | "id"
    | "contextSourceId"
    | "sourceUri"
    | "path"
    | "title"
    | "mimeType"
    | "kind"
    | "status"
    | "currentRevisionId"
    | "currentVersion"
    | "contentHash"
    | "scope"
    | "projectId"
    | "createdAt"
    | "updatedAt"
    | "lastIndexedAt"
  >;
  revision: Pick<
    DocumentRevision,
    | "id"
    | "documentId"
    | "version"
    | "operation"
    | "parentRevisionId"
    | "contentHash"
    | "byteLength"
    | "sourceReceiptId"
    | "createdAt"
  >;
  chunk: Pick<
    DocumentChunk,
    | "id"
    | "documentId"
    | "revisionId"
    | "chunkIndex"
    | "contentHash"
    | "tokenCount"
    | "scopePath"
    | "semanticPath"
    | "createdAt"
  > & CompactDocumentSearchSnippet;
  citationId?: UUID;
  score: number;
  semanticSimilarity?: number;
  /** Days since the document's `updatedAt`, derived so a hit does not have to be date-mathed. */
  ageDays: number;
  /** `ageDays` exceeds the `documents.provenanceStaleAfterDays` knob. */
  isStale: boolean;
  /** Content changed after (or was never covered by) its last index pass. */
  needsReindex: boolean;
}

/**
 * Envelope-level honesty about WHY these hits ranked. Without it a result set where every
 * snippet fell back — no literal query match, not even a query token — reads exactly like a set
 * of real answers, because RRF scores cluster in the same band either way.
 */
export interface CompactDocumentSearchMatchQuality {
  /** At least one hit contains the query verbatim. */
  anyLiteralMatch: boolean;
  /** At least one hit contains some query token. */
  anyTokenMatch: boolean;
}

export interface CompactDocumentSearchResult {
  items: CompactDocumentSearchItem[];
  matchQuality: CompactDocumentSearchMatchQuality;
  retrievalReceipt: RetrievalReceipt;
}

interface QueryMatch {
  start: number;
  end: number;
  kind: "literal-query" | "query-token";
}

const QUERY_TOKEN_PATTERN = /[\p{L}\p{N}][\p{L}\p{N}_-]*/gu;
const QUERY_STOP_WORDS = new Set([
  "about",
  "after",
  "and",
  "are",
  "for",
  "from",
  "into",
  "not",
  "that",
  "the",
  "this",
  "with"
]);

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function firstCaseInsensitiveMatch(content: string, candidate: string): { start: number; end: number } | undefined {
  if (!candidate || candidate.length > DOCUMENT_SEARCH_SNIPPET_MAX_CHARS - 2) return undefined;
  const match = new RegExp(escapeRegExp(candidate), "iu").exec(content);
  if (!match) return undefined;
  return { start: match.index, end: match.index + match[0].length };
}

function meaningfulQueryTokens(query: string): string[] {
  const tokens = [...query.matchAll(QUERY_TOKEN_PATTERN)].map((match) => match[0] ?? "");
  const unique = [...new Set(tokens.filter(Boolean))];
  const meaningful = unique.filter((token) => token.length >= 3 && !QUERY_STOP_WORDS.has(token.toLowerCase()));
  return (meaningful.length ? meaningful : unique)
    .filter((token) => token.length <= DOCUMENT_SEARCH_SNIPPET_MAX_CHARS - 2)
    .sort((left, right) => right.length - left.length || query.indexOf(left) - query.indexOf(right));
}

function firstWholeTokenMatch(content: string, token: string): { start: number; end: number } | undefined {
  const pattern = new RegExp(`(?<![\\p{L}\\p{N}_-])${escapeRegExp(token)}(?![\\p{L}\\p{N}_-])`, "iu");
  const match = pattern.exec(content);
  if (!match) return undefined;
  return { start: match.index, end: match.index + match[0].length };
}

function bestQueryMatch(content: string, rawQuery: string): QueryMatch | undefined {
  const query = parseFacetQuery(rawQuery).query.trim();
  const literal = firstCaseInsensitiveMatch(content, query);
  if (literal) return { ...literal, kind: "literal-query" };
  for (const token of meaningfulQueryTokens(query)) {
    const match = firstWholeTokenMatch(content, token);
    if (match) return { ...match, kind: "query-token" };
  }
  return undefined;
}

function windowStartForMatch(contentLength: number, bodyBudget: number, match?: QueryMatch): number {
  const maximumStart = Math.max(0, contentLength - bodyBudget);
  if (!match) return 0;
  const centered = Math.floor((match.start + match.end - bodyBudget) / 2);
  const includesEnd = Math.max(centered, match.end - bodyBudget);
  const includesStart = Math.min(includesEnd, match.start);
  return Math.max(0, Math.min(maximumStart, includesStart));
}

export function buildCompactDocumentSearchSnippet(content: string, query: string): CompactDocumentSearchSnippet {
  const normalized = content.trim();
  const match = bestQueryMatch(normalized, query);
  if (normalized.length <= DOCUMENT_SEARCH_SNIPPET_MAX_CHARS) {
    return {
      snippet: normalized,
      snippetMatchKind: match?.kind ?? "fallback",
      snippetTruncated: false,
      snippetTruncatedAtStart: false,
      snippetTruncatedAtEnd: false
    };
  }

  let bodyBudget = DOCUMENT_SEARCH_SNIPPET_MAX_CHARS - 2;
  let start = 0;
  let truncatedAtStart = false;
  let truncatedAtEnd = true;
  for (let iteration = 0; iteration < 3; iteration += 1) {
    start = windowStartForMatch(normalized.length, bodyBudget, match);
    truncatedAtStart = start > 0;
    truncatedAtEnd = start + bodyBudget < normalized.length;
    bodyBudget = DOCUMENT_SEARCH_SNIPPET_MAX_CHARS - Number(truncatedAtStart) - Number(truncatedAtEnd);
  }
  start = windowStartForMatch(normalized.length, bodyBudget, match);
  truncatedAtStart = start > 0;
  truncatedAtEnd = start + bodyBudget < normalized.length;
  const body = normalized.slice(start, start + bodyBudget);
  const snippet = `${truncatedAtStart ? "…" : ""}${body}${truncatedAtEnd ? "…" : ""}`;
  return {
    snippet,
    snippetMatchKind: match?.kind ?? "fallback",
    snippetTruncated: truncatedAtStart || truncatedAtEnd,
    snippetTruncatedAtStart: truncatedAtStart,
    snippetTruncatedAtEnd: truncatedAtEnd
  };
}

export interface DocumentSearchProjectionOptions {
  /** Deterministic clock for the derived age math. Defaults to now. */
  now?: string;
  /** Overrides the `documents.provenanceStaleAfterDays` knob. */
  staleAfterDays?: number;
}

export function projectDocumentSearchResultForAgent(
  result: DocumentSearchResult,
  query: string,
  includeFullContent: true,
  options?: DocumentSearchProjectionOptions
): DocumentSearchResult;
export function projectDocumentSearchResultForAgent(
  result: DocumentSearchResult,
  query: string,
  includeFullContent?: false,
  options?: DocumentSearchProjectionOptions
): CompactDocumentSearchResult;
export function projectDocumentSearchResultForAgent(
  result: DocumentSearchResult,
  query: string,
  includeFullContent: boolean,
  options?: DocumentSearchProjectionOptions
): CompactDocumentSearchResult | DocumentSearchResult;
export function projectDocumentSearchResultForAgent(
  result: DocumentSearchResult,
  query: string,
  includeFullContent = false,
  options?: DocumentSearchProjectionOptions
): CompactDocumentSearchResult | DocumentSearchResult {
  if (includeFullContent) return result;
  const nowMs = options?.now ? Date.parse(options.now) : Date.now();
  const staleAfterDays = options?.staleAfterDays ?? knobNumber("documents.provenanceStaleAfterDays");
  const matchKinds: CompactDocumentSearchSnippet["snippetMatchKind"][] = [];
  const projected: CompactDocumentSearchResult = {
    items: result.items.map((item, index) => {
      const snippet = buildCompactDocumentSearchSnippet(item.chunk.content, query);
      matchKinds.push(snippet.snippetMatchKind);
      const staleness = documentStalenessSignals(item.document, { nowMs, staleAfterDays });
      return {
      document: {
        id: item.document.id,
        contextSourceId: item.document.contextSourceId,
        sourceUri: item.document.sourceUri,
        path: item.document.path,
        title: item.document.title,
        mimeType: item.document.mimeType,
        kind: item.document.kind,
        status: item.document.status,
        currentRevisionId: item.document.currentRevisionId,
        currentVersion: item.document.currentVersion,
        contentHash: item.document.contentHash,
        scope: item.document.scope,
        projectId: item.document.projectId,
        createdAt: item.document.createdAt,
        updatedAt: item.document.updatedAt,
        lastIndexedAt: item.document.lastIndexedAt
      },
      revision: {
        id: item.revision.id,
        documentId: item.revision.documentId,
        version: item.revision.version,
        operation: item.revision.operation,
        parentRevisionId: item.revision.parentRevisionId,
        contentHash: item.revision.contentHash,
        byteLength: item.revision.byteLength,
        sourceReceiptId: item.revision.sourceReceiptId,
        createdAt: item.revision.createdAt
      },
      chunk: {
        id: item.chunk.id,
        documentId: item.chunk.documentId,
        revisionId: item.chunk.revisionId,
        chunkIndex: item.chunk.chunkIndex,
        contentHash: item.chunk.contentHash,
        tokenCount: item.chunk.tokenCount,
        scopePath: item.chunk.scopePath,
        semanticPath: item.chunk.semanticPath,
        createdAt: item.chunk.createdAt,
        ...snippet
      },
      citationId: result.retrievalReceipt.citationIds[index],
      score: item.score,
      ...(item.semanticSimilarity !== undefined ? { semanticSimilarity: item.semanticSimilarity } : {}),
      ...staleness
      };
    }),
    matchQuality: {
      anyLiteralMatch: matchKinds.includes("literal-query"),
      anyTokenMatch: matchKinds.some((kind) => kind === "literal-query" || kind === "query-token")
    },
    retrievalReceipt: result.retrievalReceipt
  };
  return projected;
}
