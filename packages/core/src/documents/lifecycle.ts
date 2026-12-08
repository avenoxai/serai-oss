import { sha256 } from "../receipt.js";
import { knobNumber } from "../tuning/index.js";
import { resolveObsidianLink } from "../obsidian-links.js";
import { buildBacklinkIndex } from "./queries.js";
import {
  buildDocumentLinkIndex,
  rawDocumentStaleness,
  canReadDocument,
  createRetrievalReceipt,
  inScope,
  parsedLinksForRevision
} from "./internal.js";
import type {
  DocumentGardenerInput,
  DocumentGardenerPlanResult,
  DocumentGardenerRecommendation,
  DocumentGardenerRecommendationAction,
  DocumentGardenerRecommendationSeverity,
  DocumentInjectionScore,
  DocumentLifecycleAssessment,
  DocumentLifecycleState
} from "./types.js";
import type {
  DocumentRecord,
  DocumentRevision,
  HubDataset,
  UUID
} from "../types.js";

function binaryOrder(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function documentClockMs(now: Date): number {
  const time = now.getTime();
  if (!Number.isFinite(time)) throw new Error("Document provenance clock must be a valid date.");
  return time;
}

const RELATION_RECOMMENDATION_THRESHOLD = 3;
const LINK_RECOMMENDATION_THRESHOLD = 4;
const MAX_RELATION_SUGGESTIONS = 20;
const MAX_RELATION_SUGGESTIONS_PER_DOCUMENT = 2;
const RELATION_TOKEN_STOPWORDS = new Set([
  "adr",
  "and",
  "compiled",
  "doc",
  "docs",
  "document",
  "documents",
  "draft",
  "for",
  "from",
  "hub",
  "index",
  "knowledge",
  "markdown",
  "note",
  "notes",
  "prd",
  "raw",
  "readme",
  "serai",
  "that",
  "the",
  "this",
  "with"
]);

interface LifecycleInterlink {
  fromDocumentId: UUID;
  toDocumentId?: UUID;
  resolved: boolean;
}

interface DocumentRelationScore {
  score: number;
  signals: string[];
  sharedTokens: string[];
  sharedTags: string[];
  sharedPathSegments: string[];
}

interface DocumentRelationCandidate {
  source: DocumentRecord;
  target: DocumentRecord;
  relation: DocumentRelationScore;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function metadataString(metadata: Record<string, unknown> | undefined, key: string): string | undefined {
  const value = metadata?.[key];
  return typeof value === "string" && value.trim() ? value : undefined;
}

function metadataBoolean(metadata: Record<string, unknown> | undefined, key: string): boolean {
  return metadata?.[key] === true || metadata?.[key] === "true";
}

function metadataNumber(metadata: Record<string, unknown> | undefined, key: string): number {
  const value = metadata?.[key];
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function documentRole(metadata: Record<string, unknown> | undefined): string | undefined {
  return metadataString(metadata, "documentRole");
}

function isCompiledDocument(document: Pick<DocumentRecord, "metadata">): boolean {
  return documentRole(document.metadata) === "compiled-knowledge";
}

function isCanonicalDocument(document: Pick<DocumentRecord, "metadata">): boolean {
  const role = documentRole(document.metadata);
  return role === "canonical" || role === "canonical-knowledge" || metadataBoolean(document.metadata, "canonical");
}

function compiledSourceRevisionIds(document: Pick<DocumentRecord, "metadata">): UUID[] {
  const raw = document.metadata?.compiledFromSource;
  if (!isRecord(raw) || !Array.isArray(raw.sourceRevisionIds)) return [];
  return raw.sourceRevisionIds.filter((item): item is UUID => typeof item === "string" && item.trim().length > 0);
}

function selectLifecycleDocuments(input: DocumentGardenerInput): DocumentRecord[] {
  return input.dataset.documents
    .filter((document) => {
      if (!inScope(document, input.workspaceId, input.projectId)) return false;
      if (input.contextSourceId && document.contextSourceId !== input.contextSourceId) return false;
      if ((input.status ?? "active") !== "all" && document.status !== (input.status ?? "active")) return false;
      return canReadDocument(input.dataset, document, input);
    })
    .sort((left, right) => binaryOrder(left.path, right.path) || binaryOrder(left.id, right.id));
}

function lifecycleProvenance(input: {
  document: DocumentRecord;
  nowMs: number;
  staleAfterDays: number;
}): { ageDays: number; isStale: boolean; needsReindex: boolean } {
  const signals = rawDocumentStaleness(input.document, input.nowMs);
  const age = signals.ageDays ?? 0;
  return {
    ageDays: round(age),
    isStale: age > input.staleAfterDays,
    needsReindex: signals.needsReindex
  };
}

function extractLifecycleInterlinks(
  documents: DocumentRecord[],
  revisionsById: Map<UUID, DocumentRevision>
): LifecycleInterlink[] {
  const index = buildDocumentLinkIndex(documents);
  const links: LifecycleInterlink[] = [];
  for (const document of documents) {
    const revision = revisionsById.get(document.currentRevisionId);
    if (!revision) continue;
    for (const parsed of parsedLinksForRevision(revision)) {
      const resolution = resolveObsidianLink(index, document.path, parsed);
      links.push({
        fromDocumentId: document.id,
        ...(resolution.status === "resolved" ? { toDocumentId: resolution.documentId } : {}),
        resolved: resolution.status === "resolved" && Boolean(resolution.documentId)
      });
    }
  }
  return links;
}

function indexCompiledDocuments(documents: DocumentRecord[]) {
  const compiledByRevisionId = new Map<UUID, DocumentRecord>();
  const compiledBySource = new Map<UUID, DocumentRecord>();
  for (const document of documents) {
    if (!isCompiledDocument(document) || document.status !== "active") continue;
    if (document.contextSourceId && !compiledBySource.has(document.contextSourceId)) {
      compiledBySource.set(document.contextSourceId, document);
    }
    for (const revisionId of compiledSourceRevisionIds(document)) {
      if (!compiledByRevisionId.has(revisionId)) compiledByRevisionId.set(revisionId, document);
    }
  }
  return { compiledByRevisionId, compiledBySource };
}

function documentInResolutionScope(candidate: DocumentRecord, document: DocumentRecord): boolean {
  if (candidate.workspaceId !== document.workspaceId || candidate.status !== "active") return false;
  if (candidate.scope === "global") return true;
  return Boolean(document.projectId && candidate.projectId === document.projectId);
}

type DocumentInjectionScopeCache = {
  compiledByRevisionId: Map<UUID, DocumentRecord>;
  compiledBySource: Map<UUID, DocumentRecord>;
  linkIndex: ReturnType<typeof buildDocumentLinkIndex>;
};

type DocumentInjectionCorpusCache = {
  documentsRef: HubDataset["documents"];
  documentCount: number;
  revisionsRef: HubDataset["documentRevisions"];
  revisionCount: number;
  retrievalUsageRef: HubDataset["retrievalUsage"];
  retrievalUsageCount: number;
  revisionsById: Map<UUID, DocumentRevision>;
  usageByDocumentId: Map<UUID, NonNullable<HubDataset["retrievalUsage"]>[number]>;
  scopes: Map<string, DocumentInjectionScopeCache>;
  metadataByDocumentId: Map<UUID, {
    documentRef: DocumentRecord;
    currentRevisionId: UUID;
    updatedAt: string;
    metadata: Record<string, unknown>;
  }>;
};

const documentInjectionMetadataCacheStats = {
  corpusBuilds: 0,
  scopeBuilds: 0,
  documentBuilds: 0
};

let documentInjectionMetadataCache = new WeakMap<HubDataset, DocumentInjectionCorpusCache>();

export function clearDocumentInjectionMetadataCache(): void {
  documentInjectionMetadataCache = new WeakMap<HubDataset, DocumentInjectionCorpusCache>();
  documentInjectionMetadataCacheStats.corpusBuilds = 0;
  documentInjectionMetadataCacheStats.scopeBuilds = 0;
  documentInjectionMetadataCacheStats.documentBuilds = 0;
}

export function getDocumentInjectionMetadataCacheStats(): { corpusBuilds: number; scopeBuilds: number; documentBuilds: number } {
  return { ...documentInjectionMetadataCacheStats };
}

function getDocumentInjectionCorpusCache(dataset: HubDataset): DocumentInjectionCorpusCache {
  const existing = documentInjectionMetadataCache.get(dataset);
  const retrievalUsage = dataset.retrievalUsage;
  if (
    existing &&
    existing.documentsRef === dataset.documents &&
    existing.documentCount === dataset.documents.length &&
    existing.revisionsRef === dataset.documentRevisions &&
    existing.revisionCount === dataset.documentRevisions.length &&
    existing.retrievalUsageRef === retrievalUsage &&
    existing.retrievalUsageCount === (retrievalUsage?.length ?? 0)
  ) {
    return existing;
  }

  const cache: DocumentInjectionCorpusCache = {
    documentsRef: dataset.documents,
    documentCount: dataset.documents.length,
    revisionsRef: dataset.documentRevisions,
    revisionCount: dataset.documentRevisions.length,
    retrievalUsageRef: retrievalUsage,
    retrievalUsageCount: retrievalUsage?.length ?? 0,
    revisionsById: new Map(dataset.documentRevisions.map((revision) => [revision.id, revision])),
    usageByDocumentId: new Map(
      (retrievalUsage ?? [])
        .filter((record) => record.sourceKind === "docs")
        .map((record) => [record.sourceId, record])
    ),
    scopes: new Map(),
    metadataByDocumentId: new Map()
  };
  documentInjectionMetadataCache.set(dataset, cache);
  documentInjectionMetadataCacheStats.corpusBuilds += 1;
  return cache;
}

function documentInjectionScopeKey(document: DocumentRecord): string {
  return `${document.workspaceId}:${document.projectId ?? "global"}`;
}

function getDocumentInjectionScopeCache(cache: DocumentInjectionCorpusCache, document: DocumentRecord): DocumentInjectionScopeCache {
  const key = documentInjectionScopeKey(document);
  const existing = cache.scopes.get(key);
  if (existing) return existing;

  const documents = cache.documentsRef.filter((candidate) => documentInResolutionScope(candidate, document));
  const scopeCache = {
    ...indexCompiledDocuments(documents),
    linkIndex: buildDocumentLinkIndex(documents)
  };
  cache.scopes.set(key, scopeCache);
  documentInjectionMetadataCacheStats.scopeBuilds += 1;
  return scopeCache;
}

function documentUnresolvedLinkCount(cache: DocumentInjectionCorpusCache, scopeCache: DocumentInjectionScopeCache, document: DocumentRecord): number {
  const revision = cache.revisionsById.get(document.currentRevisionId);
  if (revision?.documentId !== document.id) return 0;
  if (!revision) return 0;
  let unresolved = 0;
  for (const parsed of parsedLinksForRevision(revision)) {
    const resolution = resolveObsidianLink(scopeCache.linkIndex, document.path, parsed);
    if (resolution.status !== "resolved" || !resolution.documentId) unresolved += 1;
  }
  return unresolved;
}

function metadataStringArray(metadata: Record<string, unknown> | undefined, key: string): string[] {
  const value = metadata?.[key];
  if (typeof value === "string") {
    return value
      .split(/[,;\n]/)
      .map((item) => item.trim())
      .filter(Boolean);
  }
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    .map((item) => item.trim());
}

function normalizeRelationToken(value: string): string | undefined {
  const token = value.toLowerCase().replace(/[^a-z0-9-]/g, "").replace(/^-+|-+$/g, "");
  if (token.length < 3 || RELATION_TOKEN_STOPWORDS.has(token)) return undefined;
  return token;
}

function relationTokens(value: string | undefined): Set<string> {
  if (!value) return new Set();
  const tokens = new Set<string>();
  for (const raw of value.split(/[^a-zA-Z0-9-]+/)) {
    const token = normalizeRelationToken(raw);
    if (token) tokens.add(token);
  }
  return tokens;
}

function relationTags(document: DocumentRecord): Set<string> {
  const tags = new Set<string>();
  for (const key of ["tags", "keywords", "topics", "labels"]) {
    for (const value of metadataStringArray(document.metadata, key)) {
      const normalized = normalizeRelationToken(value.replace(/^#/, ""));
      if (normalized) tags.add(normalized);
    }
  }
  return tags;
}

function pathRelationSegments(path: string): Set<string> {
  const segments = new Set<string>();
  const folders = path.split("/").slice(0, -1);
  for (const folder of folders) {
    const token = normalizeRelationToken(folder);
    if (token) segments.add(token);
  }
  return segments;
}

function documentRelationTokens(document: DocumentRecord): Set<string> {
  const tokens = new Set<string>();
  for (const value of [document.title, document.path.split("/").pop()]) {
    for (const token of relationTokens(value)) tokens.add(token);
  }
  for (const tag of relationTags(document)) tokens.add(tag);
  return tokens;
}

function sortedIntersection(left: Set<string>, right: Set<string>): string[] {
  return [...left].filter((item) => right.has(item)).sort((a, b) => binaryOrder(a, b));
}

function scoreDocumentRelation(left: DocumentRecord, right: DocumentRecord): DocumentRelationScore {
  let score = 0;
  const signals: string[] = [];
  const sharedTokens = sortedIntersection(documentRelationTokens(left), documentRelationTokens(right));
  const sharedTags = sortedIntersection(relationTags(left), relationTags(right));
  const sharedPathSegments = sortedIntersection(pathRelationSegments(left.path), pathRelationSegments(right.path));

  if (left.contextSourceId && left.contextSourceId === right.contextSourceId) {
    score += 2;
    signals.push("same-context-source");
  }
  if (sharedTags.length > 0) {
    score += Math.min(4, sharedTags.length * 2);
    signals.push("shared-tags");
  }
  if (sharedTokens.length > 0) {
    score += Math.min(3, sharedTokens.length);
    signals.push("shared-title-or-path-tokens");
  }
  if (sharedPathSegments.length > 0) {
    score += Math.min(2, sharedPathSegments.length);
    signals.push("shared-path-segments");
  }

  return {
    score: round(score),
    signals,
    sharedTokens,
    sharedTags,
    sharedPathSegments
  };
}

function documentPairKey(leftId: UUID, rightId: UUID): string {
  return binaryOrder(leftId, rightId) <= 0 ? `${leftId}\u0000${rightId}` : `${rightId}\u0000${leftId}`;
}

function directRelationPairIndex(interlinks: LifecycleInterlink[]): Set<string> {
  const pairs = new Set<string>();
  for (const link of interlinks) {
    if (!link.resolved || !link.toDocumentId) continue;
    pairs.add(documentPairKey(link.fromDocumentId, link.toDocumentId));
  }
  return pairs;
}

function relationMetadata(input: {
  source: DocumentRecord;
  target: DocumentRecord;
  relation: DocumentRelationScore;
}): Record<string, unknown> {
  return {
    path: input.source.path,
    relatedPath: input.target.path,
    relationScore: input.relation.score,
    signals: input.relation.signals,
    ...(input.relation.sharedTokens.length > 0 ? { sharedTokens: input.relation.sharedTokens.slice(0, 8) } : {}),
    ...(input.relation.sharedTags.length > 0 ? { sharedTags: input.relation.sharedTags.slice(0, 8) } : {}),
    ...(input.relation.sharedPathSegments.length > 0 ? {
      sharedPathSegments: input.relation.sharedPathSegments.slice(0, 8)
    } : {})
  };
}

function documentRelationCandidates(input: {
  documents: DocumentRecord[];
  assessments: DocumentLifecycleAssessment[];
  interlinks: LifecycleInterlink[];
}): DocumentRelationCandidate[] {
  const assessmentsById = new Map(input.assessments.map((assessment) => [assessment.documentId, assessment]));
  const directPairs = directRelationPairIndex(input.interlinks);
  const eligible = input.documents.filter((document) => {
    const assessment = assessmentsById.get(document.id);
    return Boolean(
      assessment &&
      assessment.status === "active" &&
      !assessment.isCompiled &&
      !assessment.coveredByCompiledDocumentId
    );
  });
  const candidates: DocumentRelationCandidate[] = [];

  for (let leftIndex = 0; leftIndex < eligible.length; leftIndex += 1) {
    for (let rightIndex = leftIndex + 1; rightIndex < eligible.length; rightIndex += 1) {
      const left = eligible[leftIndex]!;
      const right = eligible[rightIndex]!;
      if (directPairs.has(documentPairKey(left.id, right.id))) continue;
      const relation = scoreDocumentRelation(left, right);
      if (relation.score < RELATION_RECOMMENDATION_THRESHOLD) continue;
      const [source, target] = binaryOrder(left.path, right.path) <= 0 ? [left, right] : [right, left];
      candidates.push({ source, target, relation });
    }
  }

  return candidates.sort((left, right) =>
    right.relation.score - left.relation.score ||
    binaryOrder(left.source.path, right.source.path) ||
    binaryOrder(left.target.path, right.target.path) ||
    binaryOrder(left.source.id, right.source.id) ||
    binaryOrder(left.target.id, right.target.id)
  );
}

function relationMaintenanceRecommendations(input: {
  workspaceId: UUID;
  documents: DocumentRecord[];
  assessments: DocumentLifecycleAssessment[];
  interlinks: LifecycleInterlink[];
}): DocumentGardenerRecommendation[] {
  const recommendations: DocumentGardenerRecommendation[] = [];
  const suggestionsByDocument = new Map<UUID, number>();

  for (const candidate of documentRelationCandidates(input)) {
    if (recommendations.length >= MAX_RELATION_SUGGESTIONS) break;
    const used = suggestionsByDocument.get(candidate.source.id) ?? 0;
    if (used >= MAX_RELATION_SUGGESTIONS_PER_DOCUMENT) continue;
    suggestionsByDocument.set(candidate.source.id, used + 1);
    recommendations.push(recommendation({
      workspaceId: input.workspaceId,
      action: "suggest-related",
      severity: "info",
      documentId: candidate.source.id,
      relatedDocumentId: candidate.target.id,
      reason: "Document appears related to another readable document; consider adding it to the maintained relation set.",
      metadata: relationMetadata(candidate)
    }));
    if (
      candidate.relation.score >= LINK_RECOMMENDATION_THRESHOLD &&
      recommendations.length < MAX_RELATION_SUGGESTIONS
    ) {
      recommendations.push(recommendation({
        workspaceId: input.workspaceId,
        action: "suggest-link",
        severity: "low",
        documentId: candidate.source.id,
        relatedDocumentId: candidate.target.id,
        reason: "Documents share strong relation signals but have no direct wiki or markdown link.",
        metadata: relationMetadata(candidate)
      }));
    }
  }

  return recommendations;
}

function round(value: number, digits = 3): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function clampScore(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, value);
}

function recommendationId(input: {
  workspaceId: UUID;
  action: DocumentGardenerRecommendationAction;
  documentId: UUID;
  relatedDocumentId?: UUID;
}): UUID {
  return `doc_gardener_${sha256(input).slice(0, 24)}`;
}

function recommendation(input: {
  workspaceId: UUID;
  action: DocumentGardenerRecommendationAction;
  severity: DocumentGardenerRecommendationSeverity;
  documentId: UUID;
  relatedDocumentId?: UUID;
  reason: string;
  metadata?: Record<string, unknown>;
}): DocumentGardenerRecommendation {
  return {
    id: recommendationId(input),
    action: input.action,
    severity: input.severity,
    documentId: input.documentId,
    ...(input.relatedDocumentId ? { relatedDocumentId: input.relatedDocumentId } : {}),
    reason: input.reason,
    ...(input.metadata ? { metadata: input.metadata } : {})
  };
}

function coveredByCompiledDocument(input: {
  document: DocumentRecord;
  compiledBySource: Map<UUID, DocumentRecord>;
  compiledByRevisionId: Map<UUID, DocumentRecord>;
}): UUID | undefined {
  if (isCompiledDocument(input.document)) return undefined;
  const byRevision = input.compiledByRevisionId.get(input.document.currentRevisionId);
  if (byRevision && byRevision.id !== input.document.id) return byRevision.id;
  if (!input.document.contextSourceId) return undefined;
  const bySource = input.compiledBySource.get(input.document.contextSourceId);
  return bySource && bySource.id !== input.document.id ? bySource.id : undefined;
}

function lifecycleState(input: {
  document: DocumentRecord;
  isStale: boolean;
  needsReindex: boolean;
  isCompiled: boolean;
  isCanonical: boolean;
}): DocumentLifecycleState {
  if (input.document.status === "archived") return "archived";
  if (input.isCompiled) return "compiled";
  if (input.isCanonical) return "canonical";
  if (input.needsReindex) return "needs-reindex";
  if (input.isStale) return "stale";
  return "active";
}

export function scoreDocumentInjectionCandidate(input: {
  retrievalScore: number;
  assessment?: Pick<
    DocumentLifecycleAssessment,
    "state" | "isStale" | "needsReindex" | "isCompiled" | "isCanonical" | "coveredByCompiledDocumentId" | "unresolvedLinkCount"
  >;
  metadata?: Record<string, unknown>;
  now?: Date;
  staleAfterDays?: number;
}): DocumentInjectionScore {
  const factors: Record<string, number> = {};
  const reasons: string[] = [];
  const metadata = input.metadata;
  const now = input.now ?? new Date();
  const staleAfterDays = input.staleAfterDays ?? knobNumber("documents.provenanceStaleAfterDays");
  const role = documentRole(metadata);
  const isCompiled = input.assessment?.isCompiled ?? role === "compiled-knowledge";
  const isCanonical =
    input.assessment?.isCanonical ??
    (role === "canonical" ||
      role === "canonical-knowledge" ||
      metadataBoolean(metadata, "canonical"));
  const documentUpdatedAt = metadataString(metadata, "documentUpdatedAt");
  const documentLastIndexedAt = metadataString(metadata, "documentLastIndexedAt");
  const signals = rawDocumentStaleness({ updatedAt: documentUpdatedAt, lastIndexedAt: documentLastIndexedAt }, documentClockMs(now));
  const ageDays = input.assessment?.isStale === true
    ? staleAfterDays + 1
    : signals.ageDays;
  const isStale = input.assessment?.isStale ?? (ageDays !== undefined && ageDays > staleAfterDays);
  const needsReindex = input.assessment?.needsReindex ?? (
    documentUpdatedAt
      ? signals.needsReindex
      : false
  );
  const state = input.assessment?.state ?? lifecycleState({
    document: { status: "active" } as DocumentRecord,
    isStale,
    needsReindex,
    isCompiled,
    isCanonical
  });
  const coveredByCompiled = Boolean(
    input.assessment?.coveredByCompiledDocumentId ||
    metadataString(metadata, "coveredByCompiledDocumentId")
  );
  const unresolvedLinkCount = input.assessment?.unresolvedLinkCount ?? Number(metadata?.unresolvedLinkCount ?? 0);
  const injectionCount = metadataNumber(metadata, "documentInjectionCount");
  const usedAfterInjectionCount = metadataNumber(metadata, "documentUsedAfterInjectionCount");
  const unusedInjectionCount = metadataNumber(metadata, "documentUnusedInjectionCount");
  const usedWithoutInjectionCount = metadataNumber(metadata, "documentUsedWithoutInjectionCount");

  if (state === "archived") {
    factors.lifecycle = 0;
    reasons.push("archived document is never prompt-injected");
  } else {
    if (usedAfterInjectionCount > 0) {
      factors.usedAfterInjection = Math.min(1.16, 1 + 0.04 * Math.log2(usedAfterInjectionCount + 1));
      reasons.push("document was useful after prompt injection");
    }
    if (usedWithoutInjectionCount > 0) {
      factors.usedWithoutInjection = Math.min(1.12, 1 + 0.03 * Math.log2(usedWithoutInjectionCount + 1));
      reasons.push("document was fetched after missing prompt injection");
    }
    if (unusedInjectionCount > 0 && injectionCount > 0) {
      const unusedRate = Math.min(1, unusedInjectionCount / injectionCount);
      if (unusedInjectionCount >= 2 || unusedRate >= 0.5) {
        factors.injectedButUnused = Math.max(0.72, 1 - 0.24 * unusedRate);
        reasons.push("document was injected without later use");
      }
    }
    if (isCompiled) {
      factors.compiled = 1.18;
      reasons.push("compiled knowledge gets a prompt-injection lift");
    }
    if (isCanonical) {
      factors.canonical = 1.14;
      reasons.push("canonical document gets a prompt-injection lift");
    }
    if (needsReindex) {
      factors.reindex = 0.78;
      reasons.push("document needs reindex");
    }
    if (isStale) {
      factors.stale = 0.82;
      reasons.push("document is stale");
    }
    if (coveredByCompiled) {
      factors.coveredByCompiled = 0.68;
      reasons.push("raw document is covered by compiled knowledge");
    }
    if (unresolvedLinkCount > 0) {
      factors.unresolvedLinks = unresolvedLinkCount >= 3 ? 0.86 : 0.93;
      reasons.push("document has unresolved links");
    }
  }

  const multiplier = Object.values(factors).reduce((product, factor) => product * factor, 1);
  const retrievalScore = clampScore(input.retrievalScore);
  return {
    retrievalScore,
    injectionScore: round(retrievalScore * multiplier, 6),
    multiplier: round(multiplier, 6),
    factors,
    reasons
  };
}

export function assessDocumentLifecycle(input: DocumentGardenerInput): DocumentLifecycleAssessment[] {
  return assessLifecycleCorpus(input).assessments;
}

function assessLifecycleCorpus(input: DocumentGardenerInput) {
  const now = input.now ?? new Date().toISOString();
  const nowMs = Date.parse(now);
  const staleAfterDays = input.staleAfterDays ?? knobNumber("documents.provenanceStaleAfterDays");
  const documents = selectLifecycleDocuments(input);
  const revisionsById = new Map<UUID, DocumentRevision>(
    input.dataset.documentRevisions.map((revision) => [revision.id, revision])
  );
  const provenance = new Map(documents.map((document) => [
    document.id,
    lifecycleProvenance({
      document,
      nowMs: Number.isFinite(nowMs) ? nowMs : Date.now(),
      staleAfterDays
    })
  ]));
  const interlinks = extractLifecycleInterlinks(documents, revisionsById);
  const backlinkIndex = buildBacklinkIndex(interlinks);
  const outgoingByDocument = new Map<UUID, typeof interlinks>();
  for (const link of interlinks) {
    const current = outgoingByDocument.get(link.fromDocumentId);
    if (current) current.push(link);
    else outgoingByDocument.set(link.fromDocumentId, [link]);
  }
  const { compiledBySource, compiledByRevisionId } = indexCompiledDocuments(documents);

  const assessments = documents.map((document): DocumentLifecycleAssessment => {
    const prov = provenance.get(document.id);
    const outgoing = outgoingByDocument.get(document.id) ?? [];
    const unresolvedLinkCount = outgoing.filter((link) => !link.resolved).length;
    const backlinkCount = backlinkIndex.get(document.id)?.length ?? 0;
    const isCompiled = isCompiledDocument(document);
    const isCanonical = isCanonicalDocument(document);
    const covered = coveredByCompiledDocument({ document, compiledBySource, compiledByRevisionId });
    const state = lifecycleState({
      document,
      isStale: prov?.isStale ?? false,
      needsReindex: prov?.needsReindex ?? false,
      isCompiled,
      isCanonical
    });
    const score = scoreDocumentInjectionCandidate({
      retrievalScore: 1,
      assessment: {
        state,
        isStale: prov?.isStale ?? false,
        needsReindex: prov?.needsReindex ?? false,
        isCompiled,
        isCanonical,
        coveredByCompiledDocumentId: covered,
        unresolvedLinkCount
      }
    });
    const reasons = [
      ...(prov?.isStale ? [`older than ${staleAfterDays} days`] : []),
      ...(prov?.needsReindex ? ["edited after last index pass or never indexed"] : []),
      ...(isCompiled ? ["compiled knowledge artifact"] : []),
      ...(isCanonical ? ["canonical knowledge artifact"] : []),
      ...(covered ? ["covered by compiled knowledge artifact"] : []),
      ...(unresolvedLinkCount > 0 ? [`${unresolvedLinkCount} unresolved outbound link(s)`] : [])
    ];
    return {
      documentId: document.id,
      state,
      status: document.status,
      title: document.title,
      path: document.path,
      ...(document.contextSourceId ? { contextSourceId: document.contextSourceId } : {}),
      ...(prov?.ageDays !== undefined ? { ageDays: prov.ageDays } : {}),
      isStale: prov?.isStale ?? false,
      needsReindex: prov?.needsReindex ?? false,
      isCompiled,
      isCanonical,
      ...(covered ? { coveredByCompiledDocumentId: covered } : {}),
      outgoingLinkCount: outgoing.length,
      unresolvedLinkCount,
      backlinkCount,
      injectionScoreMultiplier: score.multiplier,
      reasons
    };
  });
  return { documents, interlinks, assessments };
}

export function planDocumentGardener(input: DocumentGardenerInput): DocumentGardenerPlanResult {
  const now = input.now ?? new Date().toISOString();
  const { documents, interlinks, assessments } = assessLifecycleCorpus({ ...input, now });
  const byDocument = new Map(assessments.map((assessment) => [assessment.documentId, assessment]));
  const recommendations: DocumentGardenerRecommendation[] = [];
  for (const assessment of assessments) {
    if (assessment.status === "archived") continue;
    if (assessment.needsReindex) {
      recommendations.push(recommendation({
        workspaceId: input.workspaceId,
        action: "reindex",
        severity: "high",
        documentId: assessment.documentId,
        reason: "Document was edited after its last index pass or has never been indexed.",
        metadata: { path: assessment.path }
      }));
    }
    if (assessment.isStale) {
      recommendations.push(recommendation({
        workspaceId: input.workspaceId,
        action: "refresh-stale",
        severity: assessment.backlinkCount > 0 ? "medium" : "low",
        documentId: assessment.documentId,
        reason: "Document is stale and should be reviewed before it is promoted into context.",
        metadata: { path: assessment.path, ageDays: assessment.ageDays }
      }));
    }
    if (assessment.unresolvedLinkCount > 0) {
      recommendations.push(recommendation({
        workspaceId: input.workspaceId,
        action: "repair-links",
        severity: assessment.unresolvedLinkCount >= 3 ? "medium" : "low",
        documentId: assessment.documentId,
        reason: "Document has unresolved outbound links that weaken graph recall.",
        metadata: { path: assessment.path, unresolvedLinkCount: assessment.unresolvedLinkCount }
      }));
    }
    if (assessment.coveredByCompiledDocumentId) {
      recommendations.push(recommendation({
        workspaceId: input.workspaceId,
        action: "prefer-compiled",
        severity: "info",
        documentId: assessment.documentId,
        relatedDocumentId: assessment.coveredByCompiledDocumentId,
        reason: "Raw source document is covered by an active compiled knowledge artifact; prompt injection should prefer the compiled artifact.",
        metadata: {
          path: assessment.path,
          compiledPath: byDocument.get(assessment.coveredByCompiledDocumentId)?.path
        }
      }));
    }
    if (!assessment.isCanonical && !assessment.isCompiled && assessment.backlinkCount >= 3 && !assessment.isStale && !assessment.needsReindex) {
      recommendations.push(recommendation({
        workspaceId: input.workspaceId,
        action: "promote-canonical",
        severity: "info",
        documentId: assessment.documentId,
        reason: "Document is fresh, indexed, and heavily linked; consider marking it as canonical rather than letting duplicate notes compete.",
        metadata: { path: assessment.path, backlinkCount: assessment.backlinkCount }
      }));
    }
    if (
      !assessment.isCanonical &&
      !assessment.isCompiled &&
      assessment.backlinkCount === 0 &&
      assessment.outgoingLinkCount === 0 &&
      assessment.isStale
    ) {
      recommendations.push(recommendation({
        workspaceId: input.workspaceId,
        action: "archive-candidate",
        severity: "low",
        documentId: assessment.documentId,
        reason: "Document is stale and isolated. Review it as an archive candidate instead of deleting or editing it automatically.",
        metadata: { path: assessment.path, ageDays: assessment.ageDays }
      }));
    }
  }
  recommendations.push(...relationMaintenanceRecommendations({
    workspaceId: input.workspaceId,
    documents,
    assessments,
    interlinks
  }));
  recommendations.sort((left, right) =>
    severityRank(right.severity) - severityRank(left.severity) ||
    binaryOrder(left.action, right.action) ||
    binaryOrder(left.documentId, right.documentId) ||
    binaryOrder(left.relatedDocumentId ?? "", right.relatedDocumentId ?? "")
  );
  const summary = {
    total: assessments.length,
    byState: {
      active: 0,
      stale: 0,
      "needs-reindex": 0,
      canonical: 0,
      compiled: 0,
      archived: 0
    } satisfies Record<DocumentLifecycleState, number>,
    stale: 0,
    needsReindex: 0,
    unresolvedLinks: 0,
    coveredByCompiled: 0
  };
  for (const assessment of assessments) {
    summary.byState[assessment.state] += 1;
    if (assessment.isStale) summary.stale += 1;
    if (assessment.needsReindex) summary.needsReindex += 1;
    summary.unresolvedLinks += assessment.unresolvedLinkCount;
    if (assessment.coveredByCompiledDocumentId) summary.coveredByCompiled += 1;
  }
  const retrievalReceipt = createRetrievalReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    surface: input.surface,
    query: "document-gardener",
    itemIds: assessments.map((assessment) => assessment.documentId),
    citationIds: recommendations.map((item) => item.id),
    maxItems: assessments.length,
    truncated: false,
    now,
    metadata: {
      mode: "document-gardener",
      status: input.status ?? "active",
      staleAfterDays: input.staleAfterDays,
      recommendationCount: recommendations.length
    }
  });
  return { assessments, recommendations, summary, retrievalReceipt };
}

function severityRank(severity: DocumentGardenerRecommendationSeverity): number {
  switch (severity) {
    case "high":
      return 4;
    case "medium":
      return 3;
    case "low":
      return 2;
    case "info":
      return 1;
  }
}

export function documentInjectionMetadata(input: {
  document: DocumentRecord;
  now?: Date;
  staleAfterDays?: number;
  coveredByCompiledDocumentId?: UUID;
}): Record<string, unknown> {
  const now = input.now ?? new Date();
  const staleAfterDays = input.staleAfterDays ?? knobNumber("documents.provenanceStaleAfterDays");
  const { ageDays, needsReindex } = rawDocumentStaleness(input.document, documentClockMs(now));
  return {
    documentUpdatedAt: input.document.updatedAt,
    ...(input.document.lastIndexedAt ? { documentLastIndexedAt: input.document.lastIndexedAt } : {}),
    ...(input.document.contextSourceId ? { contextSourceId: input.document.contextSourceId } : {}),
    ...(documentRole(input.document.metadata) ? { documentRole: documentRole(input.document.metadata) } : {}),
    ...(isCanonicalDocument(input.document) ? { canonical: true } : {}),
    ...(input.coveredByCompiledDocumentId ? { coveredByCompiledDocumentId: input.coveredByCompiledDocumentId } : {}),
    documentIsStale: ageDays !== undefined && ageDays > staleAfterDays,
    documentNeedsReindex: needsReindex
  };
}

export function attachDocumentInjectionMetadata(dataset: HubDataset, document: DocumentRecord): Record<string, unknown> {
  const corpusCache = getDocumentInjectionCorpusCache(dataset);
  const cached = corpusCache.metadataByDocumentId.get(document.id);
  if (
    cached &&
    cached.documentRef === document &&
    cached.currentRevisionId === document.currentRevisionId &&
    cached.updatedAt === document.updatedAt
  ) {
    return { ...cached.metadata };
  }

  const scopeCache = getDocumentInjectionScopeCache(corpusCache, document);
  const usage = corpusCache.usageByDocumentId.get(document.id);
  const unresolvedLinkCount = documentUnresolvedLinkCount(corpusCache, scopeCache, document);
  const metadata = {
    ...documentInjectionMetadata({
      document,
      coveredByCompiledDocumentId: coveredByCompiledDocument({
        document,
        compiledBySource: scopeCache.compiledBySource,
        compiledByRevisionId: scopeCache.compiledByRevisionId
      })
    }),
    ...(unresolvedLinkCount > 0 ? { unresolvedLinkCount } : {}),
    ...(usage?.injectionCount ? { documentInjectionCount: usage.injectionCount } : {}),
    ...(usage?.usedAfterInjectionCount ? { documentUsedAfterInjectionCount: usage.usedAfterInjectionCount } : {}),
    ...(usage?.unusedInjectionCount ? { documentUnusedInjectionCount: usage.unusedInjectionCount } : {}),
    ...(usage?.usedWithoutInjectionCount ? { documentUsedWithoutInjectionCount: usage.usedWithoutInjectionCount } : {}),
    ...(usage?.lastInjectedAt ? { documentLastInjectedAt: usage.lastInjectedAt } : {}),
    ...(usage?.lastUsedAfterInjectionAt ? { documentLastUsedAfterInjectionAt: usage.lastUsedAfterInjectionAt } : {}),
    ...(usage?.lastUnusedInjectionAt ? { documentLastUnusedInjectionAt: usage.lastUnusedInjectionAt } : {}),
    ...(usage?.lastUsedWithoutInjectionAt ? { documentLastUsedWithoutInjectionAt: usage.lastUsedWithoutInjectionAt } : {})
  };
  corpusCache.metadataByDocumentId.set(document.id, {
    documentRef: document,
    currentRevisionId: document.currentRevisionId,
    updatedAt: document.updatedAt,
    metadata
  });
  documentInjectionMetadataCacheStats.documentBuilds += 1;
  return { ...metadata };
}
