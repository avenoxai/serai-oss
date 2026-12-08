// Verbatim pre-syncbloat-0923 retrieval candidate builders (packages/core/src at eec53915b):
// the Supabase runtime's buildRetrievalEmbeddingCandidates and the backfill's
// buildRetrievalEmbeddingBackfillCandidates, which redacted and capped each record's content twice
// and repeated every text step for every record and identity, on the old span scanner.
//
// The equivalence oracle for the parts/memo rewrite (test/retrieval-candidate-text-reuse.test.ts).
// Redacted content is persisted and hashed, so the new builders must emit exactly these candidates.
// Do not "fix" this file: its value is that it is exactly the old code.
import { embeddingSpaceGenerationId } from "../../src/data-lifecycle/compaction.js";
import {
  DEFAULT_EMBEDDING_DIMENSIONS,
  GEMINI_EMBEDDING_INPUT_VERSION,
  type EmbeddingProvider,
  type EmbeddingRequest
} from "../../src/embedding.js";
import { capRetrievalEmbeddingContent, retrievalEmbeddingInputHash } from "../../src/retrieval/embedding-keys.js";
import {
  buildSearchableRecords,
  retrievalRecordAclStamp,
  SearchableRecordsActorRequiredError,
  searchableRecordsActorRequiredMessage,
  type SearchableRecord
} from "../../src/retrieval/records.js";
import type { SupabaseStoreContext } from "../../src/supabase/context.js";
import type { RetrievalEmbeddingBackfillInput } from "../../src/supabase/embedding-backfill.js";
import { retrievalEmbeddingTable, type RetrievalEmbeddingCandidate } from "../../src/supabase/retrieval-embeddings.js";
import { deterministicUuid, isUuid } from "../../src/supabase/row-mappers.js";
import { countModelTokens, TOKENIZER_LIBRARY, TOKENIZER_LIBRARY_VERSION, TOKENIZER_NAME } from "../../src/tokenizer.js";
import type { UUID } from "../../src/types.js";
import { legacyRedactSecretsForEmbedding } from "./legacy-secret-spans.js";

export function legacyBuildRetrievalDocumentEmbeddingRequest(record: SearchableRecord): EmbeddingRequest {
  const redactedTitle = legacyRedactSecretsForEmbedding(record.title).text;
  const redactedContent = legacyRedactSecretsForEmbedding(record.content).text;
  const redactedScopePath = legacyRedactSecretsForEmbedding(record.scopePath).text;
  const redactedSemanticPath = legacyRedactSecretsForEmbedding(record.semanticPath).text;
  const cappedContent = capRetrievalEmbeddingContent(redactedContent, record.sourceKind);
  return {
    text: [redactedTitle, cappedContent, redactedScopePath, redactedSemanticPath].filter(Boolean).join("\n"),
    title: redactedTitle,
    task: "retrieval_document",
    dimensions: DEFAULT_EMBEDDING_DIMENSIONS
  };
}

export async function legacyBuildRetrievalEmbeddingCandidates(ctx: SupabaseStoreContext,
  records: SearchableRecord[],
  input: { workspaceId: UUID; projectId?: UUID }
): Promise<Map<string, RetrievalEmbeddingCandidate[]>> {
  const workspaceScope = await ctx.resolveScope(input.workspaceId);
  const projectScope = input.projectId ? await ctx.resolveScope(input.workspaceId, input.projectId) : undefined;
  const now = new Date().toISOString();
  const candidatesByTable = new Map<string, RetrievalEmbeddingCandidate[]>();

  for (const record of records) {
    const table = retrievalEmbeddingTable(record.sourceKind);
    if (!table) continue;
    const redacted = legacyRedactSecretsForEmbedding(record.content);
    const embeddingRequest = legacyBuildRetrievalDocumentEmbeddingRequest(record);
    const embeddingInputHash = retrievalEmbeddingInputHash(
      embeddingRequest,
      ctx.retrievalEmbeddingProvider.name,
      ctx.retrievalEmbeddingProvider.defaultModel
    );
    const embeddingGenerationId = embeddingSpaceGenerationId({
      provider: ctx.retrievalEmbeddingProvider.name,
      model: ctx.retrievalEmbeddingProvider.defaultModel,
      dimensions: DEFAULT_EMBEDDING_DIMENSIONS,
      inputVersion: GEMINI_EMBEDDING_INPUT_VERSION
    });
    // Count the text that is ACTUALLY embedded — embeddingRequest.text is capped at the model
    // input window (buildRetrievalDocumentEmbeddingRequest) — not the uncapped redacted.text.
    // Counting the raw content over-reports embedding_token_count for oversized records
    // (F-EMBED-CAP-TOKEN-ACCOUNTING-UNCAPPED).
    const tokenCount = countModelTokens({
      text: embeddingRequest.text,
      sourceKind: record.sourceKind === "repo_code" ? "code" : "mixed"
    });
    const workspaceId = ctx.resolveAlias(record.workspaceId);
    const projectId = record.projectId ? ctx.resolveAlias(record.projectId) : undefined;
    const scope = projectId ? projectScope ?? await ctx.resolveScope(input.workspaceId, projectId) : workspaceScope;
    const candidates = candidatesByTable.get(table) ?? [];
    candidates.push({
      id: deterministicUuid(`retrieval-record:${workspaceId}:${projectId ?? "global"}:${record.sourceKind}:${record.id}`),
      embeddingRequest,
      embeddingInputHash,
      rowBase: {
        workspace_id: workspaceId,
        project_id: projectId ?? null,
        owner_id: scope.ownerId,
        scope: record.scope,
        source_id: isUuid(record.sourceId) ? record.sourceId : deterministicUuid(`retrieval-source:${record.sourceId}`),
        title: record.title,
        content: capRetrievalEmbeddingContent(redacted.text, record.sourceKind),
        scope_path: record.scopePath,
        semantic_path: record.semanticPath,
        source_metadata: {
          ...(record.metadata ?? {}),
          retrievalRecordId: record.id,
          originalSourceId: record.sourceId,
          // ACL join key for the hybrid_retrieve_embeddings DB backstop. Mirrors the TS
          // post-filter's own key (records.ts: resourceId ?? sourceId) so the RPC can gate
          // each row via can_read_resource_as_viewer. Omitted for kinds with no resourceKind
          // (chats / compaction artifacts), which the RPC lets through and TS re-gates.
          // retrievalRecordAclStamp is the single source of truth for this stamp (pinned by
          // the no-silent-unstamp contract test so a new ShareableResourceKind cannot ship
          // without propagating the ceiling/audience to its embeddings).
          ...(retrievalRecordAclStamp(record) ?? {}),
          redactedForEmbedding: redacted.redacted,
          embeddingInputHash,
          embeddingInputVersion: GEMINI_EMBEDDING_INPUT_VERSION,
          embeddingProvider: ctx.retrievalEmbeddingProvider.name,
          embeddingModel: ctx.retrievalEmbeddingProvider.defaultModel,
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
        created_at: record.createdAt ?? now,
        updated_at: now
      }
    });
    candidatesByTable.set(table, candidates);
  }
  return candidatesByTable;
}

export function legacyBuildRetrievalEmbeddingBackfillCandidates(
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
  }, now).filter((record) => retrievalEmbeddingTable(record.sourceKind));
  const byTable = new Map<string, RetrievalEmbeddingCandidate[]>();

  for (const record of records) {
    const table = retrievalEmbeddingTable(record.sourceKind);
    if (!table) continue;
    const redacted = legacyRedactSecretsForEmbedding(record.content);
    const embeddingRequest = legacyBuildRetrievalDocumentEmbeddingRequest(record);
    const embeddingInputHash = retrievalEmbeddingInputHash(
      embeddingRequest,
      input.provider.name,
      input.provider.defaultModel
    );
    const embeddingGenerationId = embeddingSpaceGenerationId({
      provider: input.provider.name,
      model: input.provider.defaultModel,
      dimensions: DEFAULT_EMBEDDING_DIMENSIONS,
      inputVersion: GEMINI_EMBEDDING_INPUT_VERSION
    });
    const tokenCount = countModelTokens({
      text: embeddingRequest.text,
      sourceKind: record.sourceKind === "repo_code" ? "code" : "mixed"
    });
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
        content: capRetrievalEmbeddingContent(redacted.text, record.sourceKind),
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
