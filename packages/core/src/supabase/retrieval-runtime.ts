// Supabase-backed retrieval runtime for SupabaseHubStore, extracted from supabase-store.ts:
// opportunistic embedding-index maintenance (ensure/build/maintain/GC over the embedding_*
// tables) plus the live pgvector hybrid retrieval arm (hybrid_retrieve_embeddings RPC) and
// its transient-retry wrapper. Runs on the SupabaseStoreContext view; the store class keeps
// only the public ensureDocumentEmbeddings contract method and thin call sites.
import {
  DEFAULT_EMBEDDING_DIMENSIONS,
  GEMINI_EMBEDDING_INPUT_VERSION,
  embedRequestsBounded
} from "../embedding.js";
import { embeddingSpaceGenerationId } from "../data-lifecycle/compaction.js";
import { resolveRetrievalBudget } from "../retrieval/classify.js";
import {
  buildRetrievalDocumentEmbeddingParts,
  RetrievalEmbeddingTextMemo,
  retrievalEmbeddingInputHash
} from "../retrieval/embedding-keys.js";
import {
  markRetrievalResultDegraded,
  resolveRetrievalQueryContext,
  retrieveForContext,
  retrieveForContextFromSqlRows
} from "../retrieval/engine.js";
import {
  buildSearchableRecords,
  retrievalRecordAclStamp,
  type SearchableRecordRedactionMemo,
  type SearchableRecord
} from "../retrieval/records.js";
import { buildHybridRetrievalViewerArgs, type HybridRetrievalSqlRow } from "../retrieval/sql.js";
import { resolveResourceViewer } from "../sharing.js";
import type { EnsureDocumentEmbeddingsInput, EnsureDocumentEmbeddingsResult } from "../store.js";
import {
  TOKENIZER_LIBRARY,
  TOKENIZER_LIBRARY_VERSION,
  TOKENIZER_NAME
} from "../tokenizer.js";
import { getTuningKnob, knobNumber, type HubTuning } from "../tuning/index.js";
import type { ContextBundleInput, UUID } from "../types.js";
import type { SupabaseStoreContext } from "./context.js";
import {
  checkRetrievalMaintenanceDue,
  RETRIEVAL_MAINTENANCE_MAX_TRACKED_SCOPES,
  retrievalMaintenanceScopeKey,
  writeRetrievalMaintenanceStamp,
  type RetrievalMaintenanceCheck,
  type RetrievalMaintenanceScope
} from "./retrieval-maintenance.js";
import {
  classifyRetrievalEmbeddingCandidates,
  highVolumeEmbeddingFamily,
  opportunisticRetrievalRepairLimit,
  planRetrievalEmbeddingTokenBudget,
  receiptChatRepairBudget,
  selectRetrievalEmbeddingRowsWithVector,
  validatedRetrievalEmbeddingResult,
  retrievalEmbeddingTable,
  vectorValue,
  type RetrievalEmbeddingCandidate
} from "./retrieval-embeddings.js";
import {
  deterministicUuid,
  getRowNumber,
  isUuid,
  type DbRecord,
  type SupabaseResult
} from "./row-mappers.js";
import { HYDRATE_READ_RETRIES, HYDRATE_RETRY_BASE_MS, retryTransientRead } from "./runtime-config.js";

// Retrieval RPC hardening (dogfood A1 retrieval twin). hybrid_retrieve_embeddings is fast in
// isolation (~1s measured) but shares the connection pool with refresh()'s ~70-facet hydrate
// fan-out, so under context-frame assembly contention it can lose the pool race and breach the
// per-request timeout — at which point both callers SILENTLY degrade to in-memory lexical. The
// hydrate path already bounds + retries (Step 1); this RPC did neither. One transient retry (by
// which point the hydrate has drained and the pool is free) recovers the normal-latency call
// instead of degrading. The happy path is a single attempt, byte-identical — so Codex and every
// other surface get strictly more resilience, never a behavior change. Gated on
// isTransientHydrationError (inside retryTransientRead) so real errors still fail fast.
export async function callHybridRetrievalRpc(ctx: SupabaseStoreContext, args: Record<string, unknown>, signal?: AbortSignal): Promise<SupabaseResult<DbRecord[]>> {
  return retryTransientRead(
    () => {
      signal?.throwIfAborted();
      const query = () => ctx.withActiveRefreshAbortSignal(ctx.client.rpc("hybrid_retrieve_embeddings", args));
      return (signal ? ctx.runWithActiveRefreshAbortSignal(signal, query) : query()) as unknown as Promise<SupabaseResult<DbRecord[]>>;
    },
    { retries: HYDRATE_READ_RETRIES, baseMs: HYDRATE_RETRY_BASE_MS, isAborted: () => signal?.aborted === true }
  );
}

/** Background maintenance window. */
function retrievalMaintenanceIntervalMs(input: ContextBundleInput): number {
  return knobNumber("embedding.maintenanceIntervalMs", input.tuning);
}

/**
 * Resolve the durable scope key for a context read WITHOUT a round trip. `resolveAlias` is the
 * in-memory alias map the store already maintains; a cold map simply returns the caller's ids,
 * which on every real surface are already the durable uuids the retrieval RPC itself is handed.
 */
function retrievalMaintenanceScopeOf(
  ctx: SupabaseStoreContext,
  input: { workspaceId: UUID; projectId?: UUID; actorId?: UUID; surface?: string }
): RetrievalMaintenanceScope {
  return {
    workspaceId: ctx.resolveAlias(input.workspaceId),
    projectId: input.projectId ? ctx.resolveAlias(input.projectId) : undefined,
    actorId: input.actorId ? ctx.resolveAlias(input.actorId) : undefined,
    surface: input.surface
  };
}

/**
 * Host-freshness diagnostic checked after indexed retrieval and by explicit status requests.
 * `signal` cancels the stamp read for a caller that stopped waiting (e.g. `hub status`).
 */
export async function noteRetrievalMaintenanceDue(
  ctx: SupabaseStoreContext,
  input: ContextBundleInput,
  options: { signal?: AbortSignal } = {}
): Promise<RetrievalMaintenanceCheck> {
  return checkRetrievalMaintenanceDue(ctx, retrievalMaintenanceScopeOf(ctx, input), {
    // One default sync-daemon work cycle (120s) to let the host renew an expiring stamp.
    // The job itself keeps the exact interval and never writes on a fresh short-circuit.
    intervalMs: retrievalMaintenanceIntervalMs(input) + 120_000,
    nowMs: Date.now(),
    ...(options.signal ? { signal: options.signal } : {})
  });
}

export interface RetrievalMaintenanceRunResult {
  /** False when the window still held or the scope enumerated no embeddable records. */
  ran: boolean;
  reason?: "fresh" | "no_records";
  tables: number;
  embedded: number;
  tokensEmbedded: number;
  deferred: number;
  /** Failed tables, or host-aggregated identity:<surface> failures; retry next cycle without stamping. */
  degraded: string[];
  /** High-volume record families this pass skipped because their budget is 0 (HUBREV-P9 valve 2). */
  held?: string[];
  completedAtMs?: number;
  /** False when the durable stamp could not be persisted (e.g. migration not applied yet). */
  stamped: boolean;
}

/**
 * THE MAINTENANCE JOB. Identical repair/GC work to what the read path used to do inline —
 * enumerate this scope's searchable records, classify them against the live embedding rows, embed
 * the stale ones under the opportunistic repair limit, then GC superseded document embeddings.
 * Background completion writes a durable actor/surface stamp.
 *
 * Eager write-time indexing is untouched: documents are still embedded at write
 * (`scheduleDocumentWriteEmbedding` / `ensureDocumentEmbeddings`), and a table that degrades here
 * leaves the stamp unwritten so the next cycle retries it.
 */
export async function runRetrievalEmbeddingMaintenance(
  ctx: SupabaseStoreContext,
  input: ContextBundleInput,
  options: {
    force?: boolean;
    nowMs?: number;
    resolveTuning?: () => Promise<HubTuning>;
    /** Share text-step work with other passes over the same records (e.g. one per host identity). */
    textMemo?: RetrievalEmbeddingTextMemo;
    /** Share metadata redaction only within this maintenance pass; ACL filtering still reruns. */
    redactionMemo?: SearchableRecordRedactionMemo;
  } = {}
): Promise<RetrievalMaintenanceRunResult> {
  const nowMs = options.nowMs ?? Date.now();
  const scope = retrievalMaintenanceScopeOf(ctx, input);
  const scopeKey = `job:${retrievalMaintenanceScopeKey(scope)}`;
  // A factory, not a shared constant: every return value owns its own `degraded` array, so two
  // results can never alias one list.
  const empty = (): RetrievalMaintenanceRunResult => ({
    ran: false,
    tables: 0,
    embedded: 0,
    tokensEmbedded: 0,
    deferred: 0,
    degraded: [],
    stamped: false
  });

  // No valid workspace override can shorten the job interval below its registered floor.
  // This check avoids tuning IO without hiding a newly activated shorter interval.
  if (!input.tuning && options.resolveTuning && !options.force) {
    const local = ctx.retrievalEnsureCompletedAt.get(scopeKey);
    const minimum = getTuningKnob("embedding.maintenanceIntervalMs").bounds?.min ?? 0;
    if (local !== undefined && nowMs >= local && nowMs - local < minimum) {
      return { ...empty(), reason: "fresh" };
    }
  }
  if (!input.tuning && options.resolveTuning) input = { ...input, tuning: await options.resolveTuning() };
  const intervalMs = retrievalMaintenanceIntervalMs(input);

  if (!options.force && intervalMs > 0) {
    // The store instance's own record of this pass short-circuits a repeat inside one daemon
    // process before spending the durable read; the durable stamp covers every other process.
    const local = ctx.retrievalEnsureCompletedAt.get(scopeKey);
    if (local !== undefined && nowMs >= local && nowMs - local < intervalMs) return { ...empty(), reason: "fresh" };
    const check = await checkRetrievalMaintenanceDue(ctx, scope, { intervalMs, nowMs });
    if (!check.due) return { ...empty(), reason: "fresh", completedAtMs: check.completedAtMs };
  }

  const records = buildSearchableRecords(ctx.dataset, input, new Date(nowMs), undefined, options.redactionMemo)
    .filter((record) => retrievalEmbeddingTable(record.sourceKind));
  if (!records.length) return { ...empty(), reason: "no_records" };
  // HUBREV-P9 valve 2: tool receipts and hook events are the high-volume families. Under a 0
  // budget their records are dropped before candidate building, so they cost no redaction, no
  // presence SELECT, no embedding call and no write; existing rows stay. Under a raised budget they
  // are maintained as a separate partition capped at that budget. Every other record (worklog,
  // compaction artifacts, scratchpad notes, documents, skills, tools, memories) keeps the general limit.
  const generalLimit = opportunisticRetrievalRepairLimit(input.tuning);
  const highVolumeBudget = receiptChatRepairBudget(input.tuning);
  const heldFamilies = new Set<string>();
  const regularRecords: SearchableRecord[] = [];
  const highVolumeRecords: SearchableRecord[] = [];
  for (const record of records) {
    const family = highVolumeEmbeddingFamily(record);
    if (!family) regularRecords.push(record);
    else if (highVolumeBudget === 0) heldFamilies.add(family);
    else highVolumeRecords.push(record);
  }
  const regularByTable = await buildRetrievalEmbeddingCandidates(ctx, regularRecords, input, options.textMemo);
  const highVolumeByTable = highVolumeRecords.length
    ? await buildRetrievalEmbeddingCandidates(ctx, highVolumeRecords, input, options.textMemo)
    : new Map<string, RetrievalEmbeddingCandidate[]>();
  const tables = [...new Set([...regularByTable.keys(), ...highVolumeByTable.keys()])];
  const held = [...heldFamilies].sort();

  const result: RetrievalMaintenanceRunResult = {
    ...empty(),
    ran: true,
    tables: tables.length,
    ...(held.length ? { held } : {})
  };
  await Promise.all(tables.map(async (table) => {
    try {
      const partitions: Array<[RetrievalEmbeddingCandidate[] | undefined, number]> = [
        [regularByTable.get(table), generalLimit],
        [highVolumeByTable.get(table), highVolumeBudget]
      ];
      for (const [candidates, repairLimit] of partitions) {
        if (!candidates?.length) continue;
        const outcome = await maintainRetrievalEmbeddingTable(ctx, table, candidates, { repairLimit });
        result.embedded += outcome.embedded;
        result.tokensEmbedded += outcome.tokensEmbedded;
        result.deferred += outcome.deferred;
      }
    } catch (err) {
      // Best-effort: retrieval-index maintenance must never fail its host cycle.
      // Degrade to whatever embeddings already exist (the RPC still returns rows).
      result.degraded.push(table);
      console.warn(
        `[serai] retrieval embedding maintenance for ${table} degraded:`,
        err instanceof Error ? err.message : err
      );
    }
  }));

  // Stamp only after the pass ran clean (degraded tables retry on the next cycle).
  if (result.degraded.length) return result;
  const completedAtMs = Date.now();
  ctx.retrievalEnsureCompletedAt.delete(scopeKey);
  ctx.retrievalEnsureCompletedAt.set(scopeKey, completedAtMs);
  while (ctx.retrievalEnsureCompletedAt.size > RETRIEVAL_MAINTENANCE_MAX_TRACKED_SCOPES) {
    const oldest = ctx.retrievalEnsureCompletedAt.keys().next();
    if (oldest.done) break;
    ctx.retrievalEnsureCompletedAt.delete(oldest.value);
  }
  result.completedAtMs = completedAtMs;
  try {
    await writeRetrievalMaintenanceStamp(ctx, scope, completedAtMs);
    result.stamped = true;
  } catch (err) {
    // The stamp table is operator-applied and may lag the code. A missing stamp costs one repeat
    // pass per process, never correctness, so it must not fail the cycle.
    console.warn(
      "[serai] retrieval maintenance stamp not persisted:",
      err instanceof Error ? err.message : err
    );
  }
  return result;
}

export async function ensureDocumentEmbeddingsAfterPersistence(ctx: SupabaseStoreContext, input: EnsureDocumentEmbeddingsInput): Promise<EnsureDocumentEmbeddingsResult> {
  const documentIds = new Set(input.documentIds.map(String));
  const result: EnsureDocumentEmbeddingsResult = {
    requestedDocuments: documentIds.size,
    candidateChunks: 0,
    embedded: 0,
    tokensEmbedded: 0,
    deferred: 0,
    warnings: []
  };
  if (!documentIds.size) return result;
  const records = buildSearchableRecords(ctx.dataset, {
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    surface: "cli",
    task: "eager-document-embedding"
  }).filter((record) =>
    record.resourceKind === "document" &&
    typeof record.metadata?.documentId === "string" &&
    documentIds.has(record.metadata.documentId) &&
    retrievalEmbeddingTable(record.sourceKind)
  );
  result.candidateChunks = records.length;
  if (!records.length) return result;

  const candidatesByTable = await buildRetrievalEmbeddingCandidates(ctx, records, input);
  let remaining = input.maxTokens;
  for (const [table, candidates] of candidatesByTable) {
    try {
      const outcome = await maintainRetrievalEmbeddingTable(ctx, table, candidates, { tokenBudget: remaining });
      result.embedded += outcome.embedded;
      result.tokensEmbedded += outcome.tokensEmbedded;
      result.deferred += outcome.deferred;
      if (remaining !== undefined) remaining = Math.max(0, remaining - outcome.tokensEmbedded);
    } catch (err) {
      result.warnings.push(`${table}: ${err instanceof Error ? err.message : String(err)}`);
      result.deferred += candidates.length;
    }
  }
  return result;
}

/**
 * `textMemo` reuses redaction, content capping and token counts for identical strings. It defaults
 * to one memo per call; a host running several identities over the same records passes one memo
 * through all of them (see RetrievalEmbeddingTextMemo for why that is exact).
 */
export async function buildRetrievalEmbeddingCandidates(ctx: SupabaseStoreContext,
  records: SearchableRecord[],
  input: { workspaceId: UUID; projectId?: UUID },
  textMemo: RetrievalEmbeddingTextMemo = new RetrievalEmbeddingTextMemo()
): Promise<Map<string, RetrievalEmbeddingCandidate[]>> {
  const workspaceScope = await ctx.resolveScope(input.workspaceId);
  const projectScope = input.projectId ? await ctx.resolveScope(input.workspaceId, input.projectId) : undefined;
  const now = new Date().toISOString();
  const candidatesByTable = new Map<string, RetrievalEmbeddingCandidate[]>();
  const embeddingGenerationId = embeddingSpaceGenerationId({
    provider: ctx.retrievalEmbeddingProvider.name,
    model: ctx.retrievalEmbeddingProvider.defaultModel,
    dimensions: DEFAULT_EMBEDDING_DIMENSIONS,
    inputVersion: GEMINI_EMBEDDING_INPUT_VERSION
  });

  for (const record of records) {
    const table = retrievalEmbeddingTable(record.sourceKind);
    if (!table) continue;
    // One redaction and one cap of the content feed both the embed text and the stored row.
    const parts = buildRetrievalDocumentEmbeddingParts(record, textMemo);
    const redacted = parts.contentRedaction;
    const embeddingRequest = parts.request;
    const embeddingInputHash = retrievalEmbeddingInputHash(
      embeddingRequest,
      ctx.retrievalEmbeddingProvider.name,
      ctx.retrievalEmbeddingProvider.defaultModel
    );
    // Count the text that is ACTUALLY embedded — embeddingRequest.text is capped at the model
    // input window (buildRetrievalDocumentEmbeddingRequest) — not the uncapped redacted.text.
    // Counting the raw content over-reports embedding_token_count for oversized records
    // (F-EMBED-CAP-TOKEN-ACCOUNTING-UNCAPPED).
    const tokenCount = textMemo.countTokens(embeddingRequest.text, record.sourceKind);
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
        content: parts.cappedContent,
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

export async function maintainRetrievalEmbeddingTable(ctx: SupabaseStoreContext,
  table: string,
  candidates: RetrievalEmbeddingCandidate[],
  options: { repairLimit?: number; tokenBudget?: number }
): Promise<{ embedded: number; tokensEmbedded: number; deferred: number }> {
  const now = new Date().toISOString();
  // Batched (never one unbounded IN(...) list) and vector-free: presence comes from an
  // `embedding IS NOT NULL` filter, not from downloading every candidate's vector.
  const existing = await selectRetrievalEmbeddingRowsWithVector(
    ctx.client,
    table,
    candidates.map((candidate) => candidate.id)
  );

  const classification = classifyRetrievalEmbeddingCandidates(existing, candidates, ctx.retrievalEmbeddingProvider);
  let stale = classification.vectorCandidates;
  let deferred = 0;

  // Maintenance pass: bound the synchronous re-embed to a fixed budget per pass, deferring
  // the rest to the next maintenance cycle / an eager ensureDocumentEmbeddings pass.
  if (options.repairLimit !== undefined && stale.length > options.repairLimit) {
    console.warn(
      `[serai] retrieval index: ${stale.length} stale ${table} embeddings; repairing ${options.repairLimit} on this pass, deferring the rest`
    );
    deferred = stale.length - options.repairLimit;
    stale = stale.slice(0, options.repairLimit);
  }
  // Eager path: honor an explicit token ceiling instead of a row cap.
  if (options.tokenBudget !== undefined) {
    const take = planRetrievalEmbeddingTokenBudget(
      stale.map((candidate) => getRowNumber(candidate.rowBase, "embedding_token_count", 0)),
      options.tokenBudget
    );
    deferred += stale.length - take;
    stale = stale.slice(0, take);
  }

  let tokensEmbedded = 0;
  if (stale.length) {
    const embeddings = await embedRequestsBounded(
      ctx.retrievalEmbeddingProvider,
      stale.map((candidate) => candidate.embeddingRequest)
    );
    const rows = stale.map((candidate, index) => {
      const embedding = embeddings[index];
      if (!embedding) throw new Error(`Missing embedding result for ${candidate.id}.`);
      const published = validatedRetrievalEmbeddingResult(embedding, candidate, ctx.retrievalEmbeddingProvider);
      return {
        id: candidate.id,
        ...candidate.rowBase,
        // source_metadata is taken verbatim from rowBase (no embeddingModel/embeddingDimensions
        // injected): retrieval reads the embedding_model / embedding_dimensions COLUMNS below as
        // the source of truth, and the metadata-refresh path also writes rowBase.source_metadata
        // unchanged — so injecting derived keys here only made the two upsert paths disagree and
        // dropped those keys on the next metadata refresh. Keeping parity, no dead JSON written.
        embedding: published.embedding,
        embedding_model: published.model,
        embedding_dimensions: published.dimensions,
        updated_at: now
      };
    });

    const { error: upsertError } = await ctx.client.from(table).upsert(rows, { onConflict: "id" });
    if (upsertError) throw new Error(`${table} retrieval embedding upsert failed: ${upsertError.message}`);
    tokensEmbedded = stale.reduce((sum, candidate) => sum + getRowNumber(candidate.rowBase, "embedding_token_count", 0), 0);
  }

  const metadataRefreshRows = classification.metadataRefreshCandidates
    .map((candidate) => ({
      id: candidate.id,
      ...candidate.rowBase,
      embedding_model: candidate.embeddingRequest.model ?? ctx.retrievalEmbeddingProvider.defaultModel,
      embedding_dimensions: candidate.embeddingRequest.dimensions ?? DEFAULT_EMBEDDING_DIMENSIONS,
      updated_at: now
    }));
  if (metadataRefreshRows.length) {
    const { error: refreshError } = await ctx.client.from(table).upsert(metadataRefreshRows, { onConflict: "id" });
    if (refreshError) throw new Error(`${table} retrieval embedding metadata refresh failed: ${refreshError.message}`);
  }

  await gcSupersededDocumentEmbeddings(ctx, table, candidates);
  return { embedded: stale.length, tokensEmbedded, deferred };
}

export async function gcSupersededDocumentEmbeddings(ctx: SupabaseStoreContext, table: string, candidates: RetrievalEmbeddingCandidate[]): Promise<void> {
  const byDocument = new Map<string, {
    workspaceId: string;
    projectId?: string;
    documentId: string;
    activeIds: Set<string>;
  }>();
  for (const candidate of candidates) {
    const metadata = candidate.rowBase.source_metadata as Record<string, unknown> | undefined;
    if (metadata?.resourceKind !== "document" || typeof metadata.documentId !== "string") continue;
    const workspaceId = String(candidate.rowBase.workspace_id ?? "");
    if (!workspaceId) continue;
    const projectId = candidate.rowBase.project_id ? String(candidate.rowBase.project_id) : undefined;
    const key = `${workspaceId}:${projectId ?? "global"}:${metadata.documentId}`;
    const entry = byDocument.get(key) ?? {
      workspaceId,
      projectId,
      documentId: metadata.documentId,
      activeIds: new Set<string>()
    };
    entry.activeIds.add(candidate.id);
    byDocument.set(key, entry);
  }

  await Promise.all(Array.from(byDocument.values()).map(async (entry) => {
    let query = ctx.client
      .from(table)
      .delete()
      .eq("workspace_id", entry.workspaceId)
      .eq("source_metadata->>resourceKind", "document")
      .eq("source_metadata->>documentId", entry.documentId);
    query = entry.projectId ? query.eq("project_id", entry.projectId) : query.is("project_id", null);
    query = query.not("id", "in", `(${Array.from(entry.activeIds).join(",")})`);
    const { error } = await query;
    if (error) throw new Error(`${table} superseded document embedding GC failed: ${error.message}`);
  }));
}

const CONTEXT_RETRIEVAL_DEADLINE_MS = 8_000;

export async function retrieveContextViaPgvector(ctx: SupabaseStoreContext, input: ContextBundleInput, signal?: AbortSignal) {
  signal = signal && input.signal && typeof AbortSignal.any === "function"
    ? AbortSignal.any([signal, input.signal])
    : signal ?? input.signal;
  if (!input.latencyCriticalRead) return retrieveContextViaPgvectorAttempt(ctx, input, signal);
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  const controller = new AbortController();
  const cancel = () => controller.abort(signal?.reason);
  if (signal?.aborted) cancel();
  else signal?.addEventListener("abort", cancel, { once: true });
  try {
    return await Promise.race([
      retrieveContextViaPgvectorAttempt(ctx, input, controller.signal),
      new Promise<never>((_resolve, reject) => {
        deadlineTimer = setTimeout(() => {
          controller.abort(new Error("context retrieval deadline exceeded"));
          reject(new Error("context retrieval deadline exceeded"));
        }, CONTEXT_RETRIEVAL_DEADLINE_MS);
      })
    ]);
  } catch (err) {
    if (input.lifecycle === "session-start") signal?.throwIfAborted();
    console.warn("[serai] pgvector context retrieval degraded to in-memory lexical:", err);
    return markRetrievalResultDegraded(retrieveForContext(ctx.dataset, input), {
      degradedFrom: "supabase_pgvector_rpc",
      reason: err
    });
  } finally {
    if (deadlineTimer) clearTimeout(deadlineTimer);
    signal?.removeEventListener("abort", cancel);
  }
}

async function retrieveContextViaPgvectorAttempt(ctx: SupabaseStoreContext, input: ContextBundleInput, signal?: AbortSignal) {
  // KEEP IN SYNC: engine.ts retrieveForContext + retrieveForContextFromSqlRows. The shared
  // resolver is the single source of the goal/intent-aware semantic query, the base-query
  // exact-anchor boundary, and the tuning+goal+intent-merged source weights — the SQL arm
  // previously hand-rolled this and drifted on both (F-CTX-SQL-EXACT-ANCHOR-DRIFT,
  // F-CTX-SQL-WEIGHTS-TUNING-DRIFT). Session intent reaches the semantic query (so the cache
  // key — PRD §12.4 — varies by intent) but NOT the exact-anchor text: an ADR id/UUID/path
  // present only in intent or goal text must never earn SQL exact-anchor priority. The
  // authoritative TS gate retrieveForContextFromSqlRows below re-resolves intent for the receipt.
  const { rule, sourceWeights, query, exactAnchorQuery, slugAnchor } = resolveRetrievalQueryContext(ctx.dataset, input);
  const budget = resolveRetrievalBudget(input);

  try {
    signal?.throwIfAborted();
    // A context read must use the index as it stands. Even a bounded fallback repair can
    // exhaust the frame deadline when no daemon has published a fresh host stamp (and, for a
    // latency-critical read, outlive the retrieval deadline and keep a CLI process open after
    // JSON is emitted); the maintenance host owns that work instead.
    const queryEmbedding = await ctx.retrievalEmbeddingProvider.embed({
      text: query,
      task: rule.name === "repo-code" || rule.name === "path" ? "code_retrieval_query" : "retrieval_query",
      dimensions: DEFAULT_EMBEDDING_DIMENSIONS,
      signal
    });
    signal?.throwIfAborted();
    // Same per-viewer DB backstop as searchDocumentsSemantic; retrieveForContextFromSqlRows
    // remains the authoritative TS gate after the RPC returns.
    const viewer = resolveResourceViewer(ctx.dataset, input.workspaceId, input.actorId, { projectId: input.projectId });
    const { data, error } = await callHybridRetrievalRpc(ctx, {
      arg_query_text: query,
      arg_exact_anchor_text: exactAnchorQuery,
      arg_query_embedding: vectorValue(queryEmbedding.vector, DEFAULT_EMBEDDING_DIMENSIONS),
      arg_target_workspace_id: input.workspaceId,
      arg_target_project_id: input.projectId ?? null,
      arg_candidate_limit: Math.max(80, budget.maxItems * 6),
      arg_output_limit: Math.max(16, budget.maxItems * 4),
      arg_source_weights: sourceWeights,
      // T2c arm parity: the in-memory arm reads these knobs tuning-aware (engine.ts pureSemantic
      // escape at lexicalTop < boundary, rrf()); pass the SAME tuning so a workspace/session
      // tuning override reaches both arms. Same pass-through as searchDocumentsSemantic, which
      // stays on the global knobs because document search carries no per-request tuning.
      arg_pure_semantic_boundary: knobNumber("retrieval.pureSemanticBoundary", input.tuning),
      arg_exact_match_score_multiplier: knobNumber("retrieval.exactMatchScoreMultiplier", input.tuning),
      arg_rrf_k: knobNumber("retrieval.rrfK", input.tuning),
      arg_slug_exact_enabled: slugAnchor !== undefined,
      arg_fusion_mode: knobNumber("retrieval.fusionMode", input.tuning),
      arg_lexical_idf_enabled: knobNumber("retrieval.lexicalIdfEnabled", input.tuning) > 0,
      ...buildHybridRetrievalViewerArgs(viewer)
    }, signal);
    signal?.throwIfAborted();
    if (error) throw new Error(`hybrid_retrieve_embeddings rpc failed: ${error.message}`);

    const result = retrieveForContextFromSqlRows(
      ctx.dataset,
      input,
      (data ?? []) as unknown as HybridRetrievalSqlRow[]
    );
    // The sync daemon owns maintenance. An unreferenced timer is insufficient here:
    // once its database repair starts, live I/O can keep a short-lived CLI process
    // open after this result is ready. The outer bundle layer may read a memoized
    // stamp for diagnostics after the RPC; this function never starts repair.
    return result;
  } catch (err) {
    // Ordinary context reads remain fail-soft; only an abandoned bootstrap must throw.
    if (input.lifecycle === "session-start") signal?.throwIfAborted();
    // Reliability: a stale index, embedding-provider outage, or RPC failure must not
    // fail the context read (the hook/bootstrap hot path). Degrade to in-memory
    // lexical retrieval instead of throwing, with a diagnostic.
    console.warn(
      "[serai] pgvector context retrieval degraded to in-memory lexical:",
      err instanceof Error ? err.message : err
    );
    return markRetrievalResultDegraded(retrieveForContext(ctx.dataset, input), {
      degradedFrom: "supabase_pgvector_rpc",
      reason: err
    });
  }
}
