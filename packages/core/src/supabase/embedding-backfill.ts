import { embeddingSpaceGenerationId } from "../data-lifecycle/compaction.js";
import {
  DEFAULT_EMBEDDING_DIMENSIONS,
  GEMINI_EMBEDDING_INPUT_VERSION,
  type EmbeddingProvider
} from "../embedding.js";
import {
  buildRetrievalDocumentEmbeddingParts,
  RetrievalEmbeddingTextMemo,
  retrievalEmbeddingInputHash
} from "../retrieval/embedding-keys.js";
import {
  buildSearchableRecords,
  retrievalRecordAclStamp,
  SearchableRecordsActorRequiredError,
  type SearchableRecordRedactionMemo,
  searchableRecordsActorRequiredMessage
} from "../retrieval/records.js";
import type { HubStore } from "../store.js";
import { getRuntimeSupabaseClient } from "../store/runtime.js";
import {
  TOKENIZER_LIBRARY,
  TOKENIZER_LIBRARY_VERSION,
  TOKENIZER_NAME
} from "../tokenizer.js";
import type { AgentSurface, UUID } from "../types.js";
import { deterministicUuid, isUuid } from "./row-mappers.js";
import {
  createRetrievalEmbeddingProvider,
  maintainRetrievalEmbeddingTable,
  RETRIEVAL_EMBEDDING_TABLES,
  retrievalEmbeddingTable,
  type RetrievalEmbeddingCandidate,
  type RetrievalEmbeddingClient,
  type RetrievalEmbeddingScope
} from "./retrieval-embeddings.js";

export interface RetrievalEmbeddingBackfillInput {
  store: HubStore;
  workspaceId: UUID;
  projectId?: UUID;
  actorId?: UUID;
  surface?: AgentSurface;
  maxTokens?: number;
  client?: RetrievalEmbeddingClient;
  provider?: EmbeddingProvider;
  now?: Date;
  /**
   * Enable orphan GC only when this store snapshot and candidate enumeration are known to cover
   * every resource in the requested scopes, independent of the actor's audience.
   */
  authoritativeSource?: boolean;
  /** Test seam for the rate-limit backoff sleep; defaults to a real timer. */
  rateLimitSleep?: (ms: number) => Promise<void>;
  /** Optional caller-owned cache, scoped to one immutable snapshot maintenance pass. */
  redactionMemo?: SearchableRecordRedactionMemo;
}

const EMBEDDING_RATE_LIMIT_PATTERN = /\b429\b|RESOURCE_EXHAUSTED|rate.?limit|quota/i;
const EMBEDDING_RATE_LIMIT_ATTEMPTS = 4;

/**
 * Uncapped backfill can push hundreds of embed requests in one burst, which trips
 * per-minute provider quotas (live-proven: Gemini 429 RESOURCE_EXHAUSTED on the first
 * v9 seed, 2026-07-11). Quota windows are per-minute, so sub-minute waits rarely
 * clear them: back off 30s/60s/90s before failing for real. Non-quota errors rethrow
 * immediately.
 */
export function withEmbeddingRateLimitRetry(
  provider: EmbeddingProvider,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
): EmbeddingProvider {
  const retry = async <T>(run: () => Promise<T>): Promise<T> => {
    let lastError: unknown;
    for (let attempt = 0; attempt < EMBEDDING_RATE_LIMIT_ATTEMPTS; attempt++) {
      try {
        return await run();
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (!EMBEDDING_RATE_LIMIT_PATTERN.test(message)) throw error;
        lastError = error;
        if (attempt < EMBEDDING_RATE_LIMIT_ATTEMPTS - 1) await sleep(30_000 * (attempt + 1));
      }
    }
    throw lastError;
  };
  const embedBatch = provider.embedBatch?.bind(provider);
  return {
    name: provider.name,
    defaultModel: provider.defaultModel,
    embed: (request) => retry(() => provider.embed(request)),
    ...(embedBatch ? { embedBatch: (requests: Parameters<typeof embedBatch>[0]) => retry(() => embedBatch(requests)) } : {})
  };
}

export interface RetrievalEmbeddingBackfillResult {
  candidates: number;
  embedded: number;
  deleted: number;
  tokensEmbedded: number;
  deferred: number;
  tables: string[];
}

export function buildRetrievalEmbeddingBackfillCandidates(
  input: Omit<RetrievalEmbeddingBackfillInput, "client" | "maxTokens"> & { provider: EmbeddingProvider }
): Map<string, RetrievalEmbeddingCandidate[]> {
  const dataset = input.store.snapshot();
  const ownerId = dataset.workspaces.find((workspace) => workspace.id === input.workspaceId)?.ownerId;
  if (!ownerId) throw new Error(`Cannot backfill retrieval embeddings: workspace ${input.workspaceId} is not loaded.`);
  // The enumeration below IS the truth an authoritativeSource run reconciles against: every live
  // embedding row it does not enumerate is deleted as an orphan. Records are audience-gated on the
  // viewer resolved from actorId, so an actor-less call enumerates ZERO candidates and the repair
  // pass would GC the entire index it was asked to repair. Refuse rather than return an empty map:
  // unlike a read arm, this caller cannot tell an empty scope from a missing actor, and it acts
  // destructively on the answer.
  if (!input.actorId) {
    throw new SearchableRecordsActorRequiredError(
      searchableRecordsActorRequiredMessage("buildRetrievalEmbeddingBackfillCandidates")
    );
  }
  const now = input.now ?? new Date();
  const nowIso = now.toISOString();
  const records = buildSearchableRecords(dataset, {
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    surface: input.surface ?? "cli",
    task: "retrieval-embedding-backfill"
  }, now, undefined, input.redactionMemo).filter((record) => retrievalEmbeddingTable(record.sourceKind));
  const byTable = new Map<string, RetrievalEmbeddingCandidate[]>();
  // Same recipe and text-step reuse as the Supabase runtime's buildRetrievalEmbeddingCandidates.
  const textMemo = new RetrievalEmbeddingTextMemo();
  const embeddingGenerationId = embeddingSpaceGenerationId({
    provider: input.provider.name,
    model: input.provider.defaultModel,
    dimensions: DEFAULT_EMBEDDING_DIMENSIONS,
    inputVersion: GEMINI_EMBEDDING_INPUT_VERSION
  });

  for (const record of records) {
    const table = retrievalEmbeddingTable(record.sourceKind);
    if (!table) continue;
    const parts = buildRetrievalDocumentEmbeddingParts(record, textMemo);
    const redacted = parts.contentRedaction;
    const embeddingRequest = parts.request;
    const embeddingInputHash = retrievalEmbeddingInputHash(
      embeddingRequest,
      input.provider.name,
      input.provider.defaultModel
    );
    const tokenCount = textMemo.countTokens(embeddingRequest.text, record.sourceKind);
    const candidates = byTable.get(table) ?? [];
    candidates.push({
      id: deterministicUuid(
        `retrieval-record:${record.workspaceId}:${record.projectId ?? "global"}:${record.sourceKind}:${record.id}`
      ),
      embeddingRequest,
      embeddingInputHash,
      rowBase: {
        workspace_id: record.workspaceId,
        project_id: record.projectId ?? null,
        owner_id: ownerId,
        scope: record.scope,
        source_id: isUuid(record.sourceId)
          ? record.sourceId
          : deterministicUuid(`retrieval-source:${record.sourceId}`),
        title: record.title,
        content: parts.cappedContent,
        scope_path: record.scopePath,
        semantic_path: record.semanticPath,
        source_metadata: {
          ...(record.metadata ?? {}),
          retrievalRecordId: record.id,
          originalSourceId: record.sourceId,
          ...(retrievalRecordAclStamp(record) ?? {}),
          redactedForEmbedding: redacted.redacted,
          embeddingInputHash,
          embeddingInputVersion: GEMINI_EMBEDDING_INPUT_VERSION,
          embeddingProvider: input.provider.name,
          embeddingModel: input.provider.defaultModel,
          embeddingDimensions: DEFAULT_EMBEDDING_DIMENSIONS,
          embeddingGenerationId,
          embeddingGeneration: 1,
          embeddingSourceHash: embeddingInputHash,
          embeddingTask: embeddingRequest.task,
          embeddingTitle: embeddingRequest.title
        },
        tokenizer_name: TOKENIZER_NAME,
        tokenizer_library: TOKENIZER_LIBRARY,
        tokenizer_library_version: TOKENIZER_LIBRARY_VERSION,
        embedding_token_count: tokenCount.count,
        chunker_version: "capability-harness-b1-context-orchestrator",
        redacted_for_embedding: redacted.redacted,
        created_at: record.createdAt ?? nowIso,
        updated_at: nowIso
      }
    });
    byTable.set(table, candidates);
  }
  return byTable;
}

/** Eagerly repairs every visible retrieval row; destructive GC requires authoritativeSource. */
export async function backfillRetrievalEmbeddings(
  input: RetrievalEmbeddingBackfillInput
): Promise<RetrievalEmbeddingBackfillResult> {
  const baseProvider = input.provider ?? createRetrievalEmbeddingProvider();
  const provider = withEmbeddingRateLimitRetry(baseProvider, input.rateLimitSleep);
  const client = input.client ?? getRuntimeSupabaseClient();
  const candidatesByTable = buildRetrievalEmbeddingBackfillCandidates({ ...input, provider });
  const scopes: RetrievalEmbeddingScope[] = input.projectId
    ? [{ workspaceId: input.workspaceId }, { workspaceId: input.workspaceId, projectId: input.projectId }]
    : [{ workspaceId: input.workspaceId }];
  const result: RetrievalEmbeddingBackfillResult = {
    candidates: 0,
    embedded: 0,
    deleted: 0,
    tokensEmbedded: 0,
    deferred: 0,
    tables: [...RETRIEVAL_EMBEDDING_TABLES]
  };
  let remaining = input.maxTokens;
  for (const table of RETRIEVAL_EMBEDDING_TABLES) {
    const candidates = candidatesByTable.get(table) ?? [];
    result.candidates += candidates.length;
    const outcome = await maintainRetrievalEmbeddingTable(client, provider, table, candidates, {
      scopes,
      tokenBudget: remaining,
      authoritativeSource: input.authoritativeSource === true
    });
    result.embedded += outcome.embedded;
    result.deleted += outcome.deleted;
    result.tokensEmbedded += outcome.tokensEmbedded;
    result.deferred += outcome.deferred;
    if (remaining !== undefined) remaining = Math.max(0, remaining - outcome.tokensEmbedded);
  }
  return result;
}
