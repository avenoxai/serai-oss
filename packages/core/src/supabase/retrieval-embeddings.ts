import {
  DEFAULT_EMBEDDING_DIMENSIONS,
  embedRequestsBounded,
  type EmbeddingProvider,
  type EmbeddingRequest,
  type EmbeddingResult
} from "../embedding.js";
import { stableJson } from "../receipt.js";
import type { SearchableRecord } from "../retrieval/records.js";
import { skillForgeEmbeddingDimensions } from "../skill-forge/embeddings.js";
import { knobNumber } from "../tuning/index.js";
import type { HubTuning } from "../tuning/index.js";
import type { UUID } from "../types.js";
import { chunkArray } from "./row-mappers.js";
import { runBoundedBatches } from "./bounded-batches.js";

type DbRecord = Record<string, unknown>;

// Bounds for opportunistic retrieval-index maintenance on the READ path. A context
// read must stay latency-bound: it batches the existing-embedding lookup, repairs at
// most a fixed number of stale embeddings per table per read (deferring the rest),
// and never lets index maintenance fail the read.
export const RETRIEVAL_EMBEDDING_LOOKUP_BATCH = 200;

/**
 * Lookup-row marker: whether the row holds a vector. Maintenance lookups select every column
 * classification reads EXCEPT the vector itself (a ~17.6 KB pgvector string per 1536-d row, which
 * the daemon used to download for every candidate of every host identity only to test it was
 * non-empty; syncbloat-0923 H3) and learn presence from an `embedding IS [NOT] NULL` filter. A
 * pgvector value always has at least one dimension, so non-null is exactly the old non-empty test.
 */
export const RETRIEVAL_EMBEDDING_PRESENT = "embedding_present";

const RETRIEVAL_EMBEDDING_LOOKUP_COLUMNS = "id, source_id, source_metadata, embedding_model, embedding_dimensions";
const RETRIEVAL_EMBEDDING_SCOPED_LOOKUP_COLUMNS =
  "id, workspace_id, project_id, source_id, source_metadata, embedding_model, embedding_dimensions";

export function opportunisticRetrievalRepairLimit(tuning?: HubTuning): number {
  return Math.max(0, Math.floor(knobNumber("retrieval.opportunisticRepairLimit", tuning)));
}

/**
 * HUBREV-P9 valve 2: the two high-volume record families whose background embedding is held to
 * `retrieval.receiptChatRepairLimit`. Every tool receipt and every hook event in the hydration
 * window became an embedding once maintenance moved to the sync daemon (~47k rows, ~0.8 GB in
 * four days). The low-volume records that share their tables (worklog entries and compaction
 * artifacts in `embedding_receipts`, scratchpad notes in `embedding_chats`) stay on the general
 * limit: the local vector mirror still ranks context from them.
 */
export type HeldEmbeddingFamily = "hook-events" | "tool-receipts";

export function highVolumeEmbeddingFamily(record: SearchableRecord): HeldEmbeddingFamily | undefined {
  if (record.sourceKind === "receipts" && record.resourceKind === "receipt") return "tool-receipts";
  if (record.sourceKind === "chats" && record.scopePath.startsWith("hooks/")) return "hook-events";
  return undefined;
}

/**
 * Per-pass repair budget for the high-volume families: the smaller of the general limit and the
 * receipt/chat cap. 0 holds them: the pass does not read, embed or write their records.
 */
export function receiptChatRepairBudget(tuning?: HubTuning): number {
  return Math.min(
    opportunisticRetrievalRepairLimit(tuning),
    Math.max(0, Math.floor(knobNumber("retrieval.receiptChatRepairLimit", tuning)))
  );
}

export interface RetrievalEmbeddingCandidate {
  id: UUID;
  rowBase: DbRecord;
  embeddingRequest: EmbeddingRequest;
  embeddingInputHash: string;
}

export interface RetrievalEmbeddingScope {
  workspaceId: UUID;
  projectId?: UUID;
}

export interface RetrievalEmbeddingMaintenanceOptions {
  scopes: RetrievalEmbeddingScope[];
  repairLimit?: number;
  tokenBudget?: number;
  /**
   * Certifies that `candidates` is the complete source-of-truth enumeration for `scopes`.
   * Required for destructive orphan deletion; viewer-filtered/read-repair candidate sets must
   * leave this false so rows outside that viewer's audience cannot be mistaken for orphans.
   */
  authoritativeSource?: boolean;
}

export interface RetrievalEmbeddingMaintenanceResult {
  embedded: number;
  deleted: number;
  tokensEmbedded: number;
  deferred: number;
}

/** Minimal structural surface used by Supabase and deterministic test clients. */
export interface RetrievalEmbeddingClient {
  from(table: string): any;
}

export function vectorValue(vector: number[] | undefined, dimensions = skillForgeEmbeddingDimensions): string | null {
  if (!vector?.length) return null;
  const normalized = Array.from({ length: dimensions }, (_, index) => vector[index] ?? 0);
  return `[${normalized.map((value) => Number(value.toFixed(8))).join(",")}]`;
}

export function requiredRetrievalVectorValue(
  vector: number[] | undefined,
  candidateId: string,
  dimensions = DEFAULT_EMBEDDING_DIMENSIONS
): string {
  if (!Array.isArray(vector) || vector.length === 0) {
    throw new Error(`Missing non-empty embedding vector for ${candidateId}.`);
  }
  if (vector?.length !== dimensions) {
    throw new Error(`Embedding vector for ${candidateId} has ${vector?.length ?? 0} dimensions; expected ${dimensions}.`);
  }
  const invalidIndex = vector.findIndex((value) => typeof value !== "number" || !Number.isFinite(value));
  if (invalidIndex !== -1) {
    throw new Error(`Embedding vector for ${candidateId} has a non-number or non-finite value at index ${invalidIndex}.`);
  }
  const value = vectorValue(vector, dimensions);
  if (!value) throw new Error(`Missing non-empty embedding vector for ${candidateId}.`);
  return value;
}

export function validatedRetrievalEmbeddingResult(
  result: EmbeddingResult,
  candidate: RetrievalEmbeddingCandidate,
  provider: EmbeddingProvider
): { embedding: string; model: string; dimensions: number } {
  const expectedModel = candidate.embeddingRequest.model ?? provider.defaultModel;
  const expectedDimensions = candidate.embeddingRequest.dimensions ?? DEFAULT_EMBEDDING_DIMENSIONS;
  if (result.model !== expectedModel) {
    throw new Error(`Embedding model for ${candidate.id} was ${result.model}; expected ${expectedModel}.`);
  }
  if (result.dimensions !== expectedDimensions) {
    throw new Error(`Embedding space for ${candidate.id} was ${result.dimensions}; expected ${expectedDimensions}.`);
  }
  return {
    embedding: requiredRetrievalVectorValue(result.vector, candidate.id, expectedDimensions),
    model: result.model,
    dimensions: result.dimensions
  };
}

export function retrievalEmbeddingTable(sourceKind: SearchableRecord["sourceKind"]): string | undefined {
  const tables: Partial<Record<SearchableRecord["sourceKind"], string>> = {
    docs: "embedding_docs",
    chats: "embedding_chats",
    receipts: "embedding_receipts",
    repo_code: "embedding_repo_chunks",
    skills: "skills_embeddings",
    tools: "tools_embeddings",
    // P1.A3: memories + facts both emit sourceKind "memories" (records.ts). Mapping it
    // here auto-wires both into runRetrievalEmbeddingMaintenance, the embedding_all view arm
    // (migration 20260610000100), and hybrid_retrieve_embeddings. Real semantic recall
    // for hub-stored memory instead of token overlap. mem0 stays the federated layer.
    memories: "embedding_memories"
  };
  return tables[sourceKind];
}

export const RETRIEVAL_EMBEDDING_TABLES = [
  "embedding_docs",
  "embedding_chats",
  "embedding_receipts",
  "embedding_repo_chunks",
  "skills_embeddings",
  "tools_embeddings",
  "embedding_memories"
] as const;

// Pure budget split for the eager embedding path: take leading candidates in order until the next
// chunk would exceed the token budget. Strict ceiling: a budget of 0 takes nothing, and a first
// chunk larger than the whole budget is deferred rather than blowing through it. Non-finite or
// negative token counts cost 0 so a malformed row can never wedge the queue.
export function planRetrievalEmbeddingTokenBudget(tokenCounts: number[], tokenBudget: number): number {
  if (!Number.isFinite(tokenBudget) || tokenBudget <= 0) return 0;
  let take = 0;
  let spent = 0;
  for (const tokens of tokenCounts) {
    const cost = Number.isFinite(tokens) && tokens > 0 ? tokens : 0;
    if (spent + cost > tokenBudget) break;
    spent += cost;
    take += 1;
  }
  return take;
}

export function documentWriteEmbeddingBudgetTokens(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.SERAI_DOC_WRITE_EMBED_BUDGET_TOKENS?.trim();
  if (!raw) return 8000;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return 8000;
  return Math.floor(parsed);
}

function comparableJson(value: unknown): string {
  return value === undefined ? "__undefined__" : stableJson(value);
}

function getRowString(row: DbRecord, key: string): string | undefined {
  const value = row[key];
  return typeof value === "string" ? value : undefined;
}

function getRowNumber(row: DbRecord, key: string, fallback = 0): number {
  const value = row[key];
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function getRowObject(row: DbRecord, key: string): Record<string, unknown> {
  const value = row[key];
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function retrievalEmbeddingRowHasVector(row: DbRecord): boolean {
  const present = row[RETRIEVAL_EMBEDDING_PRESENT];
  if (typeof present === "boolean") return present;
  // Rows that carry the vector itself (callers holding a full row, and deterministic test rows).
  const vector = row.embedding;
  return Array.isArray(vector)
    ? vector.length > 0
    : typeof vector === "string" && vector.trim().length > 2 && vector.trim() !== "[]";
}

/**
 * The existing-row lookup for a candidate id set: rows that HOLD a vector, marked present, keyed by
 * id, without transferring the vectors. A row whose vector is NULL is left out on purpose: it
 * classifies exactly like a missing row (it needs a vector, and a row that needs a vector never
 * takes the metadata-refresh path).
 */
export async function selectRetrievalEmbeddingRowsWithVector(
  client: RetrievalEmbeddingClient,
  table: string,
  ids: string[]
): Promise<Map<string, DbRecord>> {
  const existing = new Map<string, DbRecord>();
  for (const idBatch of chunkArray(ids, RETRIEVAL_EMBEDDING_LOOKUP_BATCH)) {
    const { data, error } = await client
      .from(table)
      .select(RETRIEVAL_EMBEDDING_LOOKUP_COLUMNS)
      .not("embedding", "is", null)
      .in("id", idBatch);
    if (error) throw new Error(`${table} retrieval embedding lookup failed: ${error.message}`);
    for (const row of (data ?? []) as DbRecord[]) {
      existing.set(String(row.id), { ...row, [RETRIEVAL_EMBEDDING_PRESENT]: true });
    }
  }
  return existing;
}

export function retrievalEmbeddingNeedsVector(
  row: DbRecord | undefined,
  candidate: RetrievalEmbeddingCandidate,
  provider: EmbeddingProvider
): boolean {
  if (!row) return true;
  if (!retrievalEmbeddingRowHasVector(row)) return true;
  const metadata = getRowObject(row, "source_metadata");
  const hash = typeof metadata.embeddingInputHash === "string" ? metadata.embeddingInputHash : undefined;
  const expectedModel = candidate.embeddingRequest.model ?? provider.defaultModel;
  const expectedDimensions = candidate.embeddingRequest.dimensions ?? DEFAULT_EMBEDDING_DIMENSIONS;
  return hash !== candidate.embeddingInputHash ||
    getRowString(row, "embedding_model") !== expectedModel ||
    getRowNumber(row, "embedding_dimensions", 0) !== expectedDimensions;
}

export function classifyRetrievalEmbeddingCandidates(
  existing: Map<string, DbRecord>,
  candidates: RetrievalEmbeddingCandidate[],
  provider: EmbeddingProvider
): {
  needsVector: Set<UUID>;
  vectorCandidates: RetrievalEmbeddingCandidate[];
  metadataRefreshCandidates: RetrievalEmbeddingCandidate[];
} {
  const needsVector = new Set(
    candidates
      .filter((candidate) => retrievalEmbeddingNeedsVector(existing.get(candidate.id), candidate, provider))
      .map((candidate) => candidate.id)
  );
  return {
    needsVector,
    vectorCandidates: candidates.filter((candidate) => needsVector.has(candidate.id)),
    metadataRefreshCandidates: candidates
      .filter((candidate) => !needsVector.has(candidate.id))
      .filter((candidate) => retrievalEmbeddingNeedsMetadataRefresh(existing.get(candidate.id), candidate))
  };
}

export function retrievalEmbeddingNeedsMetadataRefresh(row: DbRecord | undefined, candidate: RetrievalEmbeddingCandidate): boolean {
  if (!row) return false;
  if (getRowString(row, "source_id") !== String(candidate.rowBase.source_id ?? "")) return true;
  const existingMetadata = getRowObject(row, "source_metadata");
  const nextMetadata = candidate.rowBase.source_metadata as Record<string, unknown> | undefined;
  if (!nextMetadata) return false;
  const keys = [
    "retrievalRecordId",
    "originalSourceId",
    "resourceKind",
    "documentId",
    "revisionId",
    "chunkId",
    "stableEmbeddingKey",
    "chunkIndex",
    "contextSourceId",
    "aclResourceKind",
    "aclResourceId",
    "embeddingInputHash",
    "embeddingInputVersion",
    "embeddingProvider",
    "embeddingModel",
    "embeddingDimensions",
    "embeddingGenerationId",
    "embeddingGeneration",
    "embeddingSourceHash",
    "embeddingTask",
    "embeddingTitle"
  ];
  return keys.some((key) => comparableJson(existingMetadata[key]) !== comparableJson(nextMetadata[key]));
}

/**
 * Every SearchableRecord-stamped row in `scopes`, marked with vector presence, without transferring
 * the vectors. Rows WITHOUT a vector are only needed when orphans may be deleted (they are still
 * orphans); otherwise they classify exactly like missing rows, so that second read is skipped.
 */
async function selectScopedEmbeddingRows(
  client: RetrievalEmbeddingClient,
  table: string,
  scopes: RetrievalEmbeddingScope[],
  includeRowsWithoutVector: boolean
): Promise<DbRecord[]> {
  const rows = new Map<string, DbRecord>();
  const presences = includeRowsWithoutVector ? [true, false] : [true];
  for (const scope of scopes) {
    for (const present of presences) {
      for (let offset = 0; ; offset += RETRIEVAL_EMBEDDING_LOOKUP_BATCH) {
        let query = client
          .from(table)
          .select(RETRIEVAL_EMBEDDING_SCOPED_LOOKUP_COLUMNS)
          .eq("workspace_id", scope.workspaceId);
        query = scope.projectId ? query.eq("project_id", scope.projectId) : query.is("project_id", null);
        query = present ? query.not("embedding", "is", null) : query.is("embedding", null);
        const { data, error } = await query
          .order("id", { ascending: true })
          .range(offset, offset + RETRIEVAL_EMBEDDING_LOOKUP_BATCH - 1);
        if (error) throw new Error(`${table} retrieval embedding lookup failed: ${error.message}`);
        const page = (data ?? []) as DbRecord[];
        for (const row of page) {
          // skills_embeddings also stores non-retrieval vectors; GC only owns rows stamped
          // by the SearchableRecord writer.
          if (typeof getRowObject(row, "source_metadata").retrievalRecordId !== "string") continue;
          rows.set(String(row.id), { ...row, [RETRIEVAL_EMBEDDING_PRESENT]: present });
        }
        if (page.length < RETRIEVAL_EMBEDDING_LOOKUP_BATCH) break;
      }
    }
  }
  return [...rows.values()];
}

/**
 * Reconciles one retrieval embedding table against the current SearchableRecord-derived
 * candidates. Rows absent from a caller-certified authoritative source set are deleted, which
 * covers removed, invalidated, and superseded facts without treating viewer-hidden rows as
 * orphans during read repair or actor-scoped backfills.
 */
export async function maintainRetrievalEmbeddingTable(
  client: RetrievalEmbeddingClient,
  provider: EmbeddingProvider,
  table: string,
  candidates: RetrievalEmbeddingCandidate[],
  options: RetrievalEmbeddingMaintenanceOptions
): Promise<RetrievalEmbeddingMaintenanceResult> {
  const now = new Date().toISOString();
  const scopedRows = await selectScopedEmbeddingRows(client, table, options.scopes, options.authoritativeSource === true);
  const existing = new Map(scopedRows.map((row) => [String(row.id), row]));
  const currentIds = new Set(candidates.map((candidate) => candidate.id));
  let orphanedIds = options.authoritativeSource === true
    ? scopedRows.map((row) => String(row.id)).filter((id) => !currentIds.has(id))
    : [];
  const classification = classifyRetrievalEmbeddingCandidates(existing, candidates, provider);
  let stale = classification.vectorCandidates;
  let deferred = 0;

  if (options.repairLimit !== undefined) {
    const limit = Math.max(0, Math.floor(options.repairLimit));
    if (stale.length > limit) {
      deferred += stale.length - limit;
      stale = stale.slice(0, limit);
    }
    if (orphanedIds.length > limit) {
      deferred += orphanedIds.length - limit;
      orphanedIds = orphanedIds.slice(0, limit);
    }
  }
  if (options.tokenBudget !== undefined) {
    const take = planRetrievalEmbeddingTokenBudget(
      stale.map((candidate) => getRowNumber(candidate.rowBase, "embedding_token_count", 0)),
      options.tokenBudget
    );
    deferred += stale.length - take;
    stale = stale.slice(0, take);
  }

  if (orphanedIds.length) {
    await runBoundedBatches(chunkArray(orphanedIds, RETRIEVAL_EMBEDDING_LOOKUP_BATCH), async (ids) => {
      const { error } = await client.from(table).delete().in("id", ids);
      if (error) throw new Error(`${table} retrieval embedding GC failed: ${error.message}`);
    });
  }

  let tokensEmbedded = 0;
  if (stale.length) {
    const embeddings = await embedRequestsBounded(provider, stale.map((candidate) => candidate.embeddingRequest));
    const rows = stale.map((candidate, index) => {
      const embedding = embeddings[index];
      if (!embedding) throw new Error(`Missing embedding result for ${candidate.id}.`);
      const published = validatedRetrievalEmbeddingResult(embedding, candidate, provider);
      return {
        id: candidate.id,
        ...candidate.rowBase,
        embedding: published.embedding,
        embedding_model: published.model,
        embedding_dimensions: published.dimensions,
        updated_at: now
      };
    });
    const { error } = await client.from(table).upsert(rows, { onConflict: "id" });
    if (error) throw new Error(`${table} retrieval embedding upsert failed: ${error.message}`);
    tokensEmbedded = stale.reduce(
      (sum, candidate) => sum + getRowNumber(candidate.rowBase, "embedding_token_count", 0),
      0
    );
  }

  const metadataRefreshRows = classification.metadataRefreshCandidates
    .map((candidate) => ({
      id: candidate.id,
      ...candidate.rowBase,
      embedding_model: candidate.embeddingRequest.model ?? provider.defaultModel,
      embedding_dimensions: candidate.embeddingRequest.dimensions ?? DEFAULT_EMBEDDING_DIMENSIONS,
      updated_at: now
    }));
  if (metadataRefreshRows.length) {
    const { error } = await client.from(table).upsert(metadataRefreshRows, { onConflict: "id" });
    if (error) throw new Error(`${table} retrieval embedding metadata refresh failed: ${error.message}`);
  }

  return {
    embedded: stale.length,
    deleted: orphanedIds.length,
    tokensEmbedded,
    deferred
  };
}

// The provider factory moved to ../retrieval/embedding-provider.ts (pure env-driven
// construction with an offline caller — the local vector-cache scorer). Re-exported so
// this module's existing importers, including supabase-store, are unchanged.
export { createRetrievalEmbeddingProvider } from "../retrieval/embedding-provider.js";
