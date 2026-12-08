import { schemaV2WritesEnabled } from "../../schema-v2.js";
import type { AppendPersistOptions } from "../../contracts/kernel-ledgers.js";
import { redactDiagnosticsText } from "../../diagnostics-redaction.js";
import { resolveSkillEmbeddingSearchLimit } from "../../skill-forge/retrieval.js";
import type { SkillImprovementWorkItemRecommendation } from "../../skill-gardener.js";
import {
  canonicalEmbeddingModelForSpace,
  canonicalSkillEmbeddingMetadata
} from "../../skill-forge/embeddings.js";
import {
  assertSkillForgeObservationAdmission,
  persistsSkillForgeObservationEmbedding,
  SKILL_FORGE_OBSERVATION_DELIVERY_VERSION
} from "../../skill-forge/observation-admission.js";
import {
  applyAcceptedSkillForgeProjection,
  parseSkillForgeProjectionEnvelope,
  parseSkillForgeProjectionState
} from "../../skill-forge/observation-projection.js";
import type { SearchSkillsByEmbeddingInput } from "../../contracts/repositories.js";
import { stableJson } from "../../receipt.js";
import { StoreDeadlineExceededError, transientErrorMessage } from "../../store/transient-retry.js";
import type {
  HealthScoreSnapshot,
  ForgeActionEvent,
  SkillAttributionEvent,
  SkillCandidate,
  SkillForgeCluster,
  SkillForgeFeedback,
  SkillForgeObservation,
  SkillImprovementRecommendation,
  SkillOutcomeEvent,
  SkillSyncState,
  SkillTombstone,
  SkillUsageRecord,
  UUID
} from "../../types.js";
import type { SupabaseQueryBuilder, SupabaseStoreContext } from "../context.js";
import {
  detectSchemaCapabilities,
  shouldAttemptSchemaCapability,
  markSchemaCapability,
  type SchemaCapabilityName
} from "../schema-capabilities.js";
import {
  chunkArray,
  projectScopedRows,
  deterministicUuid,
  getRowArray,
  getRowNumber,
  getRowNumberArray,
  getRowObject,
  getRowOptionalObject,
  getRowSkillEmbeddingMetadata,
  getRowString,
  isUuid,
  rowScope,
  scopedRow,
  type DbRecord,
  type ScopeRefs
} from "../row-mappers.js";
import { vectorValue } from "../retrieval-embeddings.js";
import { slugifySkillName } from "../../skills.js";

const NON_LIVE_SKILL_STATUSES = new Set<SkillCandidate["status"]>(["archived", "deprecated"]);
const SKILL_CANONICAL_KEY_CONSTRAINT = "skill_candidates_live_canonical_key_unique_idx";
const SKILL_USAGE_SEMANTIC_COLUMNS = [
  "workspace_id",
  "project_id",
  "owner_id",
  "scope",
  "skill_id",
  "name",
  "origin",
  "lifecycle_state",
  "agent_created",
  "pinned",
  "view_count",
  "use_count",
  "patch_count",
  "outcomes",
  "last_outcome_at",
  "created_at",
  "updated_at",
  "last_viewed_at",
  "last_used_at",
  "last_patched_at",
  "archived_at",
  "metadata"
] as const;
const SKILL_OUTCOME_EVENT_SEMANTIC_COLUMNS = [
  "workspace_id",
  "project_id",
  "owner_id",
  "scope",
  "skill_id",
  "outcome",
  "recorded_at",
  "session_id",
  "run_id",
  "receipt_id",
  "inferred",
  "note",
  "created_at"
] as const;

// Ordinary Forge evaluation needs observation evidence but never clusters it. Keep the vector
// off that path; explicit full-history aggregation continues to request `*` below.
export const SKILL_FORGE_OBSERVATION_DIET_COLUMNS = [
  "id",
  "source_observation_id",
  "workspace_id",
  "project_id",
  "owner_id",
  "scope",
  "actor_id",
  "session_id",
  "session_ref",
  "session_ref_kind",
  "surface",
  "event_name",
  "workflow_fingerprint",
  "correction_hash",
  "summary",
  "signal_kinds",
  "source_receipt_ids",
  "embedding_provenance",
  "mint_input_hash",
  "metadata",
  "created_at"
].join(",");

interface PendingSkillUsagePersistence {
  record: SkillUsageRecord;
  compareDurable: boolean;
}

// A mirror drain can replay several cumulative snapshots for one skill before flush(). Persist
// only the newest snapshot. This preserves every semantic counter/outcome delta while turning a
// closeout batch into at most one durable usage write per skill.
const pendingSkillUsagePersistence = new WeakMap<
  SupabaseStoreContext,
  Map<string, PendingSkillUsagePersistence>
>();

function semanticRow(row: DbRecord, columns: readonly string[]): DbRecord {
  return Object.fromEntries(columns.map((column) => [column, row[column]]));
}

function rowsSemanticallyEqual(left: DbRecord, right: DbRecord, columns: readonly string[]): boolean {
  return stableJson(semanticRow(left, columns)) === stableJson(semanticRow(right, columns));
}

function enqueueSkillUsagePersistence(
  ctx: SupabaseStoreContext,
  record: SkillUsageRecord,
  options: { compareDurable: boolean }
): void {
  let pending = pendingSkillUsagePersistence.get(ctx);
  if (!pending) {
    pending = new Map();
    pendingSkillUsagePersistence.set(ctx, pending);
  }
  const key = `${record.workspaceId}:${record.skillId}`;
  const existing = pending.get(key);
  pending.set(key, {
    record,
    compareDurable: options.compareDurable || existing?.compareDurable === true
  });
  if (existing) return;

  ctx.enqueue(async () => {
    const latest = pending?.get(key);
    pending?.delete(key);
    if (!latest) return;
    await persistSkillUsage(ctx, latest.record, { compareDurable: latest.compareDurable });
  });
}

export function durableSkillCanonicalKey(skill: SkillCandidate): string {
  return skill.canonicalKey ?? `${skill.workspaceId}:${skill.projectId ?? "global"}:${slugifySkillName(skill.name)}`;
}

async function findDurableLiveSkillByCanonicalKey(
  ctx: SupabaseStoreContext,
  scoped: DbRecord,
  canonicalKey: string
): Promise<DbRecord | undefined> {
  const rows = await ctx.selectRows("skill_candidates", "*", (builder) => {
    let query = builder
      .eq("workspace_id", scoped.workspace_id)
      .eq("canonical_key", canonicalKey)
      .not("status", "in", "(archived,deprecated)");
    query = scoped.project_id === null
      ? query.is("project_id", null)
      : query.eq("project_id", scoped.project_id);
    return query.limit(1);
  });
  return rows[0];
}

function isSkillCanonicalKeyConflict(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message.includes(SKILL_CANONICAL_KEY_CONSTRAINT) &&
    /(23505|duplicate key|unique constraint|unique violation)/i.test(message);
}

function adoptDurableSkill(ctx: SupabaseStoreContext, requested: SkillCandidate, row: DbRecord): void {
  const previousId = requested.id;
  const durable = mapSkillRow(row);
  const duplicate = ctx.dataset.skills.find((skill) => skill !== requested && skill.id === durable.id);
  Object.assign(requested, duplicate ?? durable);
  ctx.idAliases.set(previousId, durable.id);
  if (duplicate) {
    const requestedIndex = ctx.dataset.skills.indexOf(requested);
    if (requestedIndex >= 0) ctx.dataset.skills.splice(requestedIndex, 1);
  }
}

// Discovery reads deliberately exclude draft_content and both embedding columns. The CLI list
// path needs identity/description/version/provenance plus a cached byte count, not hundreds of KB
// of Markdown or vector(1536) payloads.
export const SKILL_LIST_SELECT_COLUMNS = [
  "id",
  "workspace_id",
  "project_id",
  "actor_id",
  "name",
  "description",
  "trigger_reason",
  "canonical_key",
  "status",
  "origin",
  "metadata",
  "draft_manifest",
  "created_at",
  "updated_at"
].join(",");

// Search needs lexical body text but still never downloads embeddings. `skill-get` uses this
// shape only for the one matched row.
export const SKILL_BODY_SELECT_COLUMNS = [
  SKILL_LIST_SELECT_COLUMNS,
  "source_receipt_ids",
  "evidence",
  "draft_content",
  "duplicate_of",
  "model_provider",
  "model_name",
  "draft_prompt_hash",
  "validation_result"
].join(",");

function skillCandidateCanonicalKeyCollision(input: {
  candidate: SkillCandidate;
  skills: readonly SkillCandidate[];
}): { skill: SkillCandidate; canonicalKey: string; projectKey: string } | undefined {
  if (input.candidate.status === "archived" || input.candidate.status === "deprecated") return undefined;
  const canonicalKey = input.candidate.canonicalKey?.trim().toLowerCase();
  if (!canonicalKey) return undefined;
  const projectKey = input.candidate.projectId ?? "global";
  const collision = input.skills.find((skill) => {
    if (skill.id === input.candidate.id) return false;
    if (skill.status === "archived" || skill.status === "deprecated") return false;
    if (skill.workspaceId !== input.candidate.workspaceId) return false;
    if ((skill.projectId ?? "global") !== projectKey) return false;
    return skill.canonicalKey?.trim().toLowerCase() === canonicalKey;
  });
  return collision ? { skill: collision, canonicalKey, projectKey } : undefined;
}


export function appendSkillUsage(ctx: SupabaseStoreContext, record: SkillUsageRecord, options?: AppendPersistOptions): SkillUsageRecord {
  const index = ctx.dataset.skillUsage.findIndex((item) => item.id === record.id || item.skillId === record.skillId);
  if (index >= 0) {
    const existing = ctx.dataset.skillUsage[index]!;
    if (!options?.forcePersist && JSON.stringify(existing) === JSON.stringify(record)) return existing;
    ctx.dataset.skillUsage[index] = record;
  } else {
    ctx.dataset.skillUsage.push(record);
  }
  enqueueSkillUsagePersistence(ctx, record, { compareDurable: index >= 0 && options?.forcePersist === true });
  return record;
}

export function appendSkillOutcomeEvent(
  ctx: SupabaseStoreContext,
  event: SkillOutcomeEvent,
  options: AppendPersistOptions = {}
): SkillOutcomeEvent {
  const index = ctx.dataset.skillOutcomeEvents.findIndex((item) => item.id === event.id);
  if (index >= 0) {
    const existing = ctx.dataset.skillOutcomeEvents[index]!;
    if (JSON.stringify(existing) !== JSON.stringify(event)) {
      throw new Error(`Skill outcome event ${event.id} already exists and cannot be mutated.`);
    }
    if (options.forcePersist && schemaV2WritesEnabled()) {
      ctx.enqueue(() => persistSkillOutcomeEvent(ctx, existing, { compareDurable: true }));
    }
    return existing;
  }
  ctx.dataset.skillOutcomeEvents.push(event);
  if (schemaV2WritesEnabled()) ctx.enqueue(() => persistSkillOutcomeEvent(ctx, event));
  return event;
}

/**
 * Complete deterministic Forge history without OFFSET. The `(created_at,id)` cursor matches the
 * old ordering exactly, while avoiding repeated scans of every preceding TOAST-heavy page.
 */
export async function selectSkillForgeObservationRowsKeyset(
  ctx: SupabaseStoreContext,
  columns: string,
  build: (query: SupabaseQueryBuilder) => SupabaseQueryBuilder,
  pageSize = 1000,
  table = "skill_forge_observations"
): Promise<DbRecord[]> {
  const rows: DbRecord[] = [];
  let cursor: { createdAt: string; id: string } | undefined;

  for (;;) {
    ctx.recordStoreRead(table, "select");
    let query = build(
      ctx.client
        .from(table)
        .select(columns) as unknown as SupabaseQueryBuilder
    )
      .order("created_at", { ascending: true })
      .order("id", { ascending: true })
      .limit(pageSize);
    if (cursor) {
      query = query.or(
        `created_at.gt.${cursor.createdAt},and(created_at.eq.${cursor.createdAt},id.gt.${cursor.id})`
      );
    }
    const guarded = ctx.withActiveRefreshAbortSignal(query);
    const { data, error } = await guarded as unknown as {
      data: DbRecord[] | null;
      error: { message: string } | null;
    };
    if (error) throw new Error(`${table} select failed: ${error.message}`);
    const page = data ?? [];
    rows.push(...page);
    if (page.length < pageSize) {
      ctx.recordHydrationTableStatus({
        table,
        status: "complete",
        returned: rows.length
      });
      return rows;
    }
    const last = page.at(-1);
    if (!last || typeof last.created_at !== "string" || typeof last.id !== "string") {
      throw new Error("skill_forge_observations keyset page is missing its (created_at,id) cursor.");
    }
    cursor = { createdAt: last.created_at, id: last.id };
  }
}

export function appendSkillAttributionEvent(
  ctx: SupabaseStoreContext,
  event: SkillAttributionEvent,
  options: AppendPersistOptions = {}
): SkillAttributionEvent {
  const index = ctx.dataset.skillAttributionEvents.findIndex((item) =>
    item.id === event.id || item.sourceHash === event.sourceHash
  );
  if (index >= 0) {
    const existing = ctx.dataset.skillAttributionEvents[index]!;
    // Supabase persists stable application ids as UUIDs, while sourceHash remains unchanged.
    // Treat that source hash as the canonical identity so a hydrated replay is a no-op rather
    // than a false attempt to mutate an append-only attribution event.
    if (existing.sourceHash === event.sourceHash) {
      if (options.forcePersist) ctx.enqueue(() => persistSkillAttributionEvent(ctx, existing));
      return existing;
    }
    if (JSON.stringify(existing) !== JSON.stringify(event)) {
      throw new Error(`Skill attribution event ${event.id} already exists and cannot be mutated.`);
    }
    return existing;
  }
  ctx.dataset.skillAttributionEvents.push(event);
  // Attribution events replay through the mirror outbox. A transient PostgREST
  // failure must surface through flush() so drainOutbox keeps the source record
  // queued instead of ACKing an event that never reached Postgres. Deploy-behind
  // remains non-blocking at the narrow persistence boundary below, where an
  // explicitly missing skill_attribution_events table is still ignored.
  ctx.enqueue(() => persistSkillAttributionEvent(ctx, event));
  return event;
}

export function appendForgeActionEvent(
  ctx: SupabaseStoreContext,
  event: ForgeActionEvent,
  options: AppendPersistOptions = {}
): ForgeActionEvent {
  const replay = ctx.dataset.forgeActionEvents.find((item) => item.decisionKey === event.decisionKey);
  if (replay) {
    if (options.forcePersist) ctx.enqueue(() => persistForgeActionEvent(ctx, replay));
    return replay;
  }
  if (ctx.dataset.forgeActionEvents.some((item) => item.id === event.id)) {
    throw new Error(`Forge action event id ${event.id} is already bound to another decision.`);
  }
  ctx.dataset.forgeActionEvents.push(event);
  ctx.enqueue(() => persistForgeActionEvent(ctx, event));
  return event;
}

export const mapSkillAttributionEventRow = (row: DbRecord): SkillAttributionEvent => ({
  ...rowScope(row),
  id: String(row.id),
  skillId: String(row.skill_id),
  eventKind: String(row.event_kind) as SkillAttributionEvent["eventKind"],
  evidenceClass: String(row.evidence_class) as SkillAttributionEvent["evidenceClass"],
  sourceKind: String(row.source_kind) as SkillAttributionEvent["sourceKind"],
  polarity: String(row.polarity) as SkillAttributionEvent["polarity"],
  confidence: getRowNumber(row, "confidence", 1),
  receiptIds: getRowArray(row, "receipt_ids"),
  sessionId: getRowString(row, "session_id"),
  runId: getRowString(row, "run_id"),
  contextSnapshotId: getRowString(row, "context_snapshot_id"),
  contextRenderId: getRowString(row, "context_render_id"),
  sourceEventId: getRowString(row, "source_event_id"),
  sourceHash: String(row.source_hash),
  metadata: getRowObject(row, "metadata"),
  occurredAt: String(row.occurred_at),
  createdAt: String(row.created_at)
});

export const mapForgeActionEventRow = (row: DbRecord): ForgeActionEvent => ({
  ...rowScope(row),
  id: String(row.id),
  decisionKey: String(row.decision_key),
  actionKind: String(row.action_kind) as ForgeActionEvent["actionKind"],
  recommendationId: getRowString(row, "recommendation_id"),
  recommendationRevision: row.recommendation_revision === null || row.recommendation_revision === undefined
    ? undefined
    : getRowNumber(row, "recommendation_revision"),
  targetSkillId: getRowString(row, "target_skill_id"),
  targetSkillRevision: row.target_skill_revision === null || row.target_skill_revision === undefined
    ? undefined
    : getRowNumber(row, "target_skill_revision"),
  candidateId: getRowString(row, "candidate_id"),
  candidateRevision: row.candidate_revision === null || row.candidate_revision === undefined
    ? undefined
    : getRowNumber(row, "candidate_revision"),
  sourceSkillIds: getRowArray(row, "source_skill_ids"),
  actorId: getRowString(row, "actor_id"),
  sessionId: getRowString(row, "session_id"),
  receiptId: getRowString(row, "receipt_id"),
  reason: String(row.reason),
  createdAt: String(row.created_at)
});

// D2 (skills.continuous-learning.v1): store-side ANN over skill_candidates. SQL execution lives
// in the Supabase RPC `search_skill_candidates_by_embedding` (migration 20260705000100) — we only
// CALL it, per the lesson of commit 28769cad (no resurrected TypeScript SQL string builder). The
// RPC enforces scope + status + the embedding-space filter and orders by cosine distance over the
// existing `skill_candidates_embedding_idx`; rows map through the same `mapSkillRow` as every other
// skill read.
export async function searchSkillsByEmbedding(
  ctx: SupabaseStoreContext,
  input: SearchSkillsByEmbeddingInput
): Promise<SkillCandidate[]> {
  if (!input.queryEmbedding?.length) return [];
  const { data, error } = await ctx.client.rpc("search_skill_candidates_by_embedding", {
    arg_query_embedding: vectorValue(input.queryEmbedding),
    arg_target_workspace_id: input.workspaceId,
    arg_target_project_id: input.projectId ?? null,
    arg_embedding_provider: input.queryEmbeddingMetadata.provider,
    // G23: the RPC guard is raw equality against the STORED model, so the query tuple is built in
    // the same canonical form persistSkill writes. Written tuple == queried tuple, always.
    arg_embedding_model: canonicalEmbeddingModelForSpace(
      input.queryEmbeddingMetadata.provider,
      input.queryEmbeddingMetadata.model
    ),
    arg_embedding_input_version: input.queryEmbeddingMetadata.inputVersion,
    arg_embedding_dims: input.queryEmbeddingMetadata.dims,
    arg_match_limit: resolveSkillEmbeddingSearchLimit(input.limit),
    arg_include_archived: input.includeArchived ?? false
  });
  if (error) throw new Error(`search_skill_candidates_by_embedding rpc failed: ${error.message}`);
  return ((data ?? []) as DbRecord[]).map(mapSkillRow);
}

export function appendSkillCandidate(ctx: SupabaseStoreContext, skill: SkillCandidate): SkillCandidate {
  const canonicalKeyCollision = skillCandidateCanonicalKeyCollision({ candidate: skill, skills: ctx.dataset.skills });
  if (canonicalKeyCollision) {
    const collision = canonicalKeyCollision.skill;
    throw new Error(
      `Skill candidate canonical-key collision: live candidate ${skill.id} (${skill.status}) conflicts with live candidate ${collision.id} (${collision.status})` +
      ` for workspace ${skill.workspaceId}, project ${canonicalKeyCollision.projectKey}, canonicalKey ${canonicalKeyCollision.canonicalKey}.` +
      " Archive/deprecate one candidate or update the existing id."
    );
  }
  const index = ctx.dataset.skills.findIndex((item) => item.id === skill.id);
  if (index >= 0) {
    ctx.dataset.skills[index] = skill;
  } else {
    ctx.dataset.skills.push(skill);
  }
  ctx.enqueue(() => persistSkill(ctx, skill));
  return skill;
}

export function upsertSkillSyncState(ctx: SupabaseStoreContext, state: SkillSyncState): SkillSyncState {
  // Fail at the call site, not at flush: the caller still holds the context that produced the id.
  resolveSkillSyncInstallId(state);
  const index = ctx.dataset.skillSyncStates.findIndex((item) =>
    item.id === state.id
    || (
      item.workspaceId === state.workspaceId
      && item.surface === state.surface
      && item.rootPath === state.rootPath
      && item.slug === state.slug
    )
  );
  if (index >= 0) {
    ctx.dataset.skillSyncStates[index] = state;
  } else {
    ctx.dataset.skillSyncStates.push(state);
  }
  ctx.enqueue(() => persistSkillSyncState(ctx, state));
  return state;
}

export function appendSkillTombstone(ctx: SupabaseStoreContext, tombstone: SkillTombstone): SkillTombstone {
  const index = ctx.dataset.skillTombstones.findIndex((item) => item.id === tombstone.id);
  if (index >= 0) {
    const existing = ctx.dataset.skillTombstones[index]!;
    if (JSON.stringify(existing) !== JSON.stringify(tombstone)) {
      throw new Error(`Skill tombstone ${tombstone.id} already exists and cannot be mutated.`);
    }
    return existing;
  }
  ctx.dataset.skillTombstones.push(tombstone);
  ctx.enqueue(() => persistSkillTombstone(ctx, tombstone));
  return tombstone;
}

export function appendSkillImprovement(
  ctx: SupabaseStoreContext,
  recommendation: SkillImprovementRecommendation
): SkillImprovementRecommendation {
  const index = ctx.dataset.skillImprovements.findIndex((item) => item.id === recommendation.id);
  if (index >= 0) {
    ctx.dataset.skillImprovements[index] = recommendation;
  } else {
    ctx.dataset.skillImprovements.push(recommendation);
  }
  ctx.enqueue(() => persistSkillImprovement(ctx, recommendation));
  return recommendation;
}

export function appendHealthScoreSnapshot(ctx: SupabaseStoreContext, snapshot: HealthScoreSnapshot): HealthScoreSnapshot {
  const index = ctx.dataset.healthScoreSnapshots.findIndex((item) => item.id === snapshot.id);
  if (index >= 0) {
    const existing = ctx.dataset.healthScoreSnapshots[index]!;
    if (JSON.stringify(existing) !== JSON.stringify(snapshot)) {
      throw new Error(`Health score snapshot ${snapshot.id} already exists and cannot be mutated.`);
    }
    return existing;
  }
  ctx.dataset.healthScoreSnapshots.push(snapshot);
  if (schemaV2WritesEnabled()) ctx.enqueue(() => persistHealthScoreSnapshot(ctx, snapshot));
  return snapshot;
}

export function appendSkillForgeObservation(ctx: SupabaseStoreContext, observation: SkillForgeObservation): SkillForgeObservation {
  assertSkillForgeObservationAdmission(observation);
  // Pending-only staging: enqueue the immutable original delivery without changing
  // the accepted cache. Only a verified atomic RPC projection or projection refresh
  // may update ctx.dataset.skillForgeObservations.
  ctx.enqueue(() => persistSkillForgeObservation(ctx, observation));
  return observation;
}

export function appendSkillForgeCluster(ctx: SupabaseStoreContext, cluster: SkillForgeCluster): SkillForgeCluster {
  const index = ctx.dataset.skillForgeClusters.findIndex((item) => item.id === cluster.id);
  if (index >= 0) {
    ctx.dataset.skillForgeClusters[index] = cluster;
  } else {
    ctx.dataset.skillForgeClusters.push(cluster);
  }
  ctx.enqueue(() => persistSkillForgeCluster(ctx, cluster));
  return cluster;
}

export function appendSkillForgeFeedback(ctx: SupabaseStoreContext, feedback: SkillForgeFeedback): SkillForgeFeedback {
  const index = ctx.dataset.skillForgeFeedback.findIndex((item) => item.id === feedback.id);
  if (index >= 0) {
    ctx.dataset.skillForgeFeedback[index] = feedback;
  } else {
    ctx.dataset.skillForgeFeedback.push(feedback);
  }
  ctx.enqueue(() => persistSkillForgeFeedback(ctx, feedback));
  return feedback;
}

/** Explicit scoped vector lookup for callers that opt into a corpus projection without vectors. */
export async function readSkillCorpusVectors(
  ctx: SupabaseStoreContext,
  table: "skill_candidates" | "skill_forge_clusters",
  workspaceId: UUID,
  projectId: UUID | undefined,
  ids: readonly UUID[]
): Promise<DbRecord[]> {
  const columns = table === "skill_candidates" ? "id,embedding,embedding_metadata" : "id,centroid_embedding";
  const batches = chunkArray([...new Set(ids)], 200);
  const batchRows: DbRecord[][] = Array.from({ length: batches.length });
  let nextBatch = 0;
  // A failed batch ends the read exactly as it did when batches ran one after another: no worker
  // claims another batch, and the error reported is the one from the earliest failed batch. Every
  // batch before a failed one has already been claimed, so that is the batch a sequential read
  // would have stopped on, whichever request happened to answer first.
  const failures: Array<{ batchIndex: number; error: unknown }> = [];
  const readBatch = async () => {
    while (failures.length === 0 && nextBatch < batches.length) {
      const batchIndex = nextBatch++;
      const batch = batches[batchIndex]!;
      try {
        // Every worker shares the active facet/caller signal and deadline provenance, just like
        // corpus pages. The transport query timeout is per batch; it never resets that signal.
        batchRows[batchIndex] = await ctx.selectRows(table, columns, (query: SupabaseQueryBuilder) =>
          projectScopedRows(query.eq("workspace_id", workspaceId), projectId)
            .in("id", batch).order("id", { ascending: true }).limit(batch.length)
        );
      } catch (error) {
        // Keep authenticated timeout/cancellation provenance visible to facet retry handling.
        failures.push({
          batchIndex,
          error: error instanceof StoreDeadlineExceededError || !(error instanceof Error)
            ? error
            : new Error(`${table} vector select failed: ${error.message}`, { cause: error })
        });
        return;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(2, batches.length) }, () => readBatch()));
  if (failures.length > 0) {
    throw failures.reduce((first, failure) => (failure.batchIndex < first.batchIndex ? failure : first)).error;
  }
  return batchRows.flat();
}

export async function persistSkill(ctx: SupabaseStoreContext, skill: SkillCandidate) {
  const refs = skill.actorId ? await ctx.resolveActorRefs({ workspaceId: skill.workspaceId, projectId: skill.projectId, actorId: skill.actorId }) : await ctx.resolveScope(skill.workspaceId, skill.projectId);
  const canonicalKey = durableSkillCanonicalKey(skill);
  const scoped = scopedRow(refs, skill);
  const row = {
    id: isUuid(skill.id) ? skill.id : deterministicUuid(`skill:${skill.id}`),
    ...scoped,
    owner_id: refs.ownerId,
    session_id: skill.sessionId && isUuid(skill.sessionId) ? skill.sessionId : null,
    actor_id: "actorId" in refs ? refs.actorId : null,
    name: skill.name,
    description: skill.description,
    trigger_reason: skill.triggerReason,
    canonical_key: canonicalKey,
    status: skill.status,
    origin: skill.origin,
    source_receipt_ids: skill.sourceReceiptIds.filter(isUuid),
    evidence: skill.evidence,
    metadata: {
      ...(skill.metadata ?? {}),
      bodySize: Buffer.byteLength(skill.draftContent ?? "", "utf8")
    },
    draft_manifest: skill.draftManifest ?? {},
    draft_content: skill.draftContent ?? null,
    ...(Object.hasOwn(skill, "embedding") ? { embedding: vectorValue(skill.embedding) } : {}),
    // G23 last line of defense: whatever produced this metadata, the row lands in the canonical
    // stored form the ANN guard compares against.
    ...(Object.hasOwn(skill, "embeddingMetadata") ? { embedding_metadata: skill.embeddingMetadata ? canonicalSkillEmbeddingMetadata(skill.embeddingMetadata) : {} } : {}),
    duplicate_of: skill.duplicateOf && isUuid(ctx.resolveAlias(skill.duplicateOf)) ? ctx.resolveAlias(skill.duplicateOf) : null,
    model_provider: skill.modelProvider ?? null,
    model_name: skill.modelName ?? null,
    draft_prompt_hash: skill.draftPromptHash ?? null,
    validation_result: skill.validationResult ?? {},
    created_at: skill.createdAt,
    updated_at: skill.updatedAt
  };
  if (!NON_LIVE_SKILL_STATUSES.has(skill.status)) {
    const durable = await findDurableLiveSkillByCanonicalKey(ctx, scoped, canonicalKey);
    if (durable && String(durable.id) !== String(row.id)) {
      adoptDurableSkill(ctx, skill, durable);
      return;
    }
  }
  try {
    await ctx.upsert("skill_candidates", row);
  } catch (error) {
    if (NON_LIVE_SKILL_STATUSES.has(skill.status) || !isSkillCanonicalKeyConflict(error)) throw error;
    const winner = await findDurableLiveSkillByCanonicalKey(ctx, scoped, canonicalKey);
    if (!winner) throw error;
    adoptDurableSkill(ctx, skill, winner);
  }
}

export async function persistSkillUsage(
  ctx: SupabaseStoreContext,
  record: SkillUsageRecord,
  options: { compareDurable?: boolean } = {}
) {
  const scope = await ctx.resolveScope(record.workspaceId, record.projectId);
  // Converge on the (workspace_id, skill_id) business key, NOT the default `id`
  // conflict target: the web DAO (apps/web/lib/dao/skills-persistence.ts) upserts the same row
  // on (workspace_id, skill_id) with a random id, so an id-keyed upsert here misses
  // that row and the INSERT violates the skill_usage_records_skill_idx unique index
  // - the order-dependent skillsSyncDegraded dup-key (dogfood sig-2). The unique
  // index backs ON CONFLICT and no FK references this id, so the update is safe.
  const row: DbRecord = {
    id: isUuid(record.id) ? record.id : deterministicUuid(`skill-usage:${record.id}`),
    ...scopedRow(scope, record),
    owner_id: scope.ownerId,
    skill_id: isUuid(ctx.resolveAlias(record.skillId)) ? ctx.resolveAlias(record.skillId) : deterministicUuid(`skill:${record.skillId}`),
    name: record.name,
    origin: record.origin,
    lifecycle_state: record.lifecycleState,
    agent_created: record.agentCreated,
    pinned: record.pinned,
    view_count: record.viewCount,
    use_count: record.useCount,
    patch_count: record.patchCount,
    outcomes: record.outcomes ?? {},
    last_outcome_at: record.lastOutcomeAt ?? null,
    created_at: record.createdAt,
    updated_at: record.updatedAt,
    last_viewed_at: record.lastViewedAt ?? null,
    last_used_at: record.lastUsedAt ?? null,
    last_patched_at: record.lastPatchedAt ?? null,
    archived_at: record.archivedAt ?? null,
    metadata: record.metadata ?? {}
  };
  if (options.compareDurable) {
    const durable = (await ctx.selectRows(
      "skill_usage_records",
      SKILL_USAGE_SEMANTIC_COLUMNS.join(","),
      (query) => query
        .eq("workspace_id", row.workspace_id)
        .eq("skill_id", row.skill_id)
        .limit(1)
    ))[0];
    if (durable && rowsSemanticallyEqual(durable, row, SKILL_USAGE_SEMANTIC_COLUMNS)) return;
  }
  await ctx.upsert("skill_usage_records", row, "workspace_id,skill_id");
}

export async function persistSkillOutcomeEvent(
  ctx: SupabaseStoreContext,
  event: SkillOutcomeEvent,
  options: { compareDurable?: boolean } = {}
) {
  const scope = await ctx.resolveScope(event.workspaceId, event.projectId);
  const sourceActorRef = event.receiptId
    ? ctx.dataset.receipts.find((receipt) => receipt.id === event.receiptId)?.actorId
    : undefined;
  const runActorRef = !sourceActorRef && event.runId
    ? ctx.dataset.runs.find((run) => run.id === event.runId)?.actorId
    : undefined;
  const actorId = await resolveMemoizedActorId(ctx, {
    workspaceId: event.workspaceId,
    projectId: event.projectId,
    actorId: sourceActorRef ?? runActorRef
  });
  const sessionId = await resolveDurableSessionId(ctx, scope, actorId, event.sessionId);
  const row: DbRecord = {
    id: isUuid(event.id) ? event.id : deterministicUuid(`skill-outcome-event:${event.id}`),
    ...scopedRow(scope, event),
    owner_id: scope.ownerId,
    skill_id: isUuid(ctx.resolveAlias(event.skillId)) ? ctx.resolveAlias(event.skillId) : deterministicUuid(`skill:${event.skillId}`),
    outcome: event.outcome,
    recorded_at: event.recordedAt,
    session_id: sessionId ?? null,
    run_id: event.runId && isUuid(ctx.resolveAlias(event.runId)) ? ctx.resolveAlias(event.runId) : null,
    receipt_id: event.receiptId && isUuid(ctx.resolveAlias(event.receiptId)) ? ctx.resolveAlias(event.receiptId) : null,
    inferred: event.inferred,
    note: event.note ?? null,
    created_at: event.createdAt
  };
  if (options.compareDurable) {
    const durable = (await ctx.selectRows(
      "skill_outcome_events",
      ["id", ...SKILL_OUTCOME_EVENT_SEMANTIC_COLUMNS].join(","),
      (query) => query.eq("id", row.id).limit(1)
    ))[0];
    if (durable) {
      if (!rowsSemanticallyEqual(durable, row, SKILL_OUTCOME_EVENT_SEMANTIC_COLUMNS)) {
        throw new Error(`Persisted skill outcome event ${event.id} differs from its replay payload.`);
      }
      return;
    }
  }
  // ignoreDuplicates: ids are deterministic, and these appends now ride the mirror
  // outbox — a drain retry after a partial failure replays the same row and must
  // no-op, not wedge the drain on a duplicate-key error.
  ctx.recordStoreWrite("skill_outcome_events", "upsert");
  const { error } = await ctx.client.from("skill_outcome_events").upsert(row, { onConflict: "id", ignoreDuplicates: true });
  if (error) throw new Error(`skill_outcome_events insert failed: ${error.message}`);
}

/**
 * Per-flush memo for the identity resolutions the attribution/outcome writers need.
 *
 * A single hook evaluation enqueues one telemetry event per rendered hint, and every one of them
 * resolves the SAME actor and the SAME session. Resolving per event multiplies awaited work on the
 * hottest append-only path — and because the enqueued writes can overlap, the concurrent misses all
 * land before the store's own `materializedSessions` / `idAliases` caches are populated, so the
 * duplicate work reaches the database. Memoizing the in-flight PROMISE (not just its value)
 * collapses the batch to one resolution per distinct identity.
 *
 * The memo is keyed by store context and scoped to a flush epoch: `queuedWriteSequence` advances
 * whenever new work is enqueued, so a later batch never reads an earlier batch's answers. Resolved
 * ids are deterministic for a given (scope, actor, session ref), so sharing them inside one epoch
 * cannot change what is written.
 */
interface SkillTelemetryIdentityMemo {
  epoch: number;
  actors: Map<string, Promise<string | null | undefined>>;
  sessions: Map<string, Promise<string | undefined>>;
}

const skillTelemetryIdentityMemos = new WeakMap<SupabaseStoreContext, SkillTelemetryIdentityMemo>();

function identityMemoFor(ctx: SupabaseStoreContext): SkillTelemetryIdentityMemo {
  const epoch = typeof ctx.queuedWriteSequence === "number" ? ctx.queuedWriteSequence : 0;
  const existing = skillTelemetryIdentityMemos.get(ctx);
  if (existing && existing.epoch === epoch) return existing;
  const memo: SkillTelemetryIdentityMemo = { epoch, actors: new Map(), sessions: new Map() };
  skillTelemetryIdentityMemos.set(ctx, memo);
  return memo;
}

// NUL separator: session and actor refs are free-form host labels, so a printable separator could
// be forged into a key that collides with a different identity tuple.
function memoKey(...parts: Array<string | null | undefined>): string {
  return parts.map((part) => part ?? "").join("\u0000");
}

/** Memoized `ctx.resolveOptionalActorId` for one flush epoch. Failures are not cached. */
async function resolveMemoizedActorId(
  ctx: SupabaseStoreContext,
  record: { workspaceId: string; projectId?: string; actorId?: string }
): Promise<string | null | undefined> {
  const memo = identityMemoFor(ctx);
  const key = memoKey(record.workspaceId, record.projectId, record.actorId);
  const cached = memo.actors.get(key);
  if (cached) return await cached;
  const pending = ctx.resolveOptionalActorId(record).catch((error: unknown) => {
    // A transient resolution failure must not stick to every later event in the batch.
    if (memo.actors.get(key) === pending) memo.actors.delete(key);
    throw error;
  });
  memo.actors.set(key, pending);
  return await pending;
}

/**
 * Attribution/outcome telemetry must never fail a durable flush: an unresolvable
 * session ref falls back to the raw UUID (or null), it does not throw.
 *
 * Memoized per flush epoch (see SkillTelemetryIdentityMemo). The fallback lives INSIDE the memoized
 * producer, so a memo hit replays the exact same never-throws contract as a memo miss.
 */
async function resolveDurableSessionId(
  ctx: SupabaseStoreContext,
  scope: Awaited<ReturnType<SupabaseStoreContext["resolveScope"]>>,
  actorId: string | null | undefined,
  sessionRef: string | undefined
): Promise<string | undefined> {
  if (!sessionRef) return undefined;
  const memo = identityMemoFor(ctx);
  const key = memoKey(scope.workspaceId, scope.projectId, actorId, sessionRef);
  const cached = memo.sessions.get(key);
  if (cached) return await cached;
  const pending = (async (): Promise<string | undefined> => {
    if (actorId) {
      try {
        return await ctx.resolveSessionId(scope, actorId, sessionRef);
      } catch {
        return isUuid(sessionRef) ? sessionRef : undefined;
      }
    }
    return isUuid(sessionRef) ? sessionRef : undefined;
  })();
  memo.sessions.set(key, pending);
  return await pending;
}

export async function persistSkillAttributionEvent(ctx: SupabaseStoreContext, event: SkillAttributionEvent) {
  const scope = await ctx.resolveScope(event.workspaceId, event.projectId);
  const actorRef = typeof event.metadata?.actorId === "string" && event.metadata.actorId.trim()
    ? event.metadata.actorId.trim()
    : undefined;
  const actorId = await resolveMemoizedActorId(ctx, {
    workspaceId: event.workspaceId,
    projectId: event.projectId,
    actorId: actorRef
  });
  const sessionId = await resolveDurableSessionId(ctx, scope, actorId, event.sessionId);
  const receiptIds = event.receiptIds.map((id) => {
    const resolved = ctx.resolveAlias(id);
    if (!isUuid(resolved)) {
      throw new Error(`Skill attribution event ${event.id} references unresolved receipt ${id}.`);
    }
    return resolved;
  });
  const row = {
    id: isUuid(event.id) ? event.id : deterministicUuid(`skill-attribution-event:${event.id}`),
    ...scopedRow(scope, event),
    owner_id: scope.ownerId,
    skill_id: isUuid(ctx.resolveAlias(event.skillId)) ? ctx.resolveAlias(event.skillId) : deterministicUuid(`skill:${event.skillId}`),
    event_kind: event.eventKind,
    evidence_class: event.evidenceClass,
    source_kind: event.sourceKind,
    polarity: event.polarity,
    confidence: event.confidence,
    receipt_ids: receiptIds,
    session_id: sessionId ?? null,
    run_id: event.runId && isUuid(ctx.resolveAlias(event.runId)) ? ctx.resolveAlias(event.runId) : null,
    context_snapshot_id: event.contextSnapshotId ?? null,
    context_render_id: event.contextRenderId ?? null,
    source_event_id: event.sourceEventId && isUuid(ctx.resolveAlias(event.sourceEventId)) ? ctx.resolveAlias(event.sourceEventId) : null,
    source_hash: event.sourceHash,
    metadata: event.metadata ?? {},
    occurred_at: event.occurredAt,
    created_at: event.createdAt
  };
  ctx.recordStoreWrite("skill_attribution_events", "upsert");
  const { error } = await ctx.client.from("skill_attribution_events").upsert(row, { onConflict: "id", ignoreDuplicates: true });
  if (error) {
    if (ctx.isMissingTableError(error)) return;
    throw new Error(`skill_attribution_events insert failed: ${error.message}`);
  }
}

export async function persistForgeActionEvent(ctx: SupabaseStoreContext, event: ForgeActionEvent): Promise<void> {
  const scope = await ctx.resolveScope(event.workspaceId, event.projectId);
  const actorId = await ctx.resolveOptionalActorId({
    workspaceId: event.workspaceId,
    projectId: event.projectId,
    actorId: event.actorId
  });
  const sessionId = actorId
    ? await ctx.resolveSessionId(scope, actorId, event.sessionId)
    : event.sessionId && isUuid(ctx.resolveAlias(event.sessionId)) ? ctx.resolveAlias(event.sessionId) : undefined;
  const recommendationId = event.recommendationId
    ? isUuid(ctx.resolveAlias(event.recommendationId))
      ? ctx.resolveAlias(event.recommendationId)
      : deterministicUuid(`skill-forge-cluster:${event.recommendationId}`)
    : null;
  const targetSkillId = event.targetSkillId
    ? isUuid(ctx.resolveAlias(event.targetSkillId))
      ? ctx.resolveAlias(event.targetSkillId)
      : deterministicUuid(`skill:${event.targetSkillId}`)
    : null;
  const candidateId = event.candidateId
    ? isUuid(ctx.resolveAlias(event.candidateId))
      ? ctx.resolveAlias(event.candidateId)
      : deterministicUuid(`skill:${event.candidateId}`)
    : null;
  const sourceSkillIds = event.sourceSkillIds.map((id) => {
    const resolved = ctx.resolveAlias(id);
    return isUuid(resolved) ? resolved : deterministicUuid(`skill:${id}`);
  });
  const receiptId = event.receiptId
    ? ctx.resolvePersistedReceiptId(event.receiptId) ??
      (isUuid(ctx.resolveAlias(event.receiptId)) ? ctx.resolveAlias(event.receiptId) : undefined)
    : undefined;
  const row = {
    id: isUuid(event.id) ? event.id : deterministicUuid(`forge-action-event:${event.id}`),
    ...scopedRow(scope, event),
    owner_id: scope.ownerId,
    decision_key: event.decisionKey,
    action_kind: event.actionKind,
    recommendation_id: recommendationId,
    recommendation_revision: event.recommendationRevision ?? null,
    target_skill_id: targetSkillId,
    target_skill_revision: event.targetSkillRevision ?? null,
    candidate_id: candidateId,
    candidate_revision: event.candidateRevision ?? null,
    source_skill_ids: sourceSkillIds,
    actor_id: actorId,
    session_id: sessionId ?? null,
    receipt_id: receiptId ?? null,
    reason: event.reason,
    created_at: event.createdAt
  };
  ctx.recordStoreWrite("forge_action_events", "upsert");
  const { error } = await ctx.client
    .from("forge_action_events")
    .upsert(row, { onConflict: "workspace_id,decision_key", ignoreDuplicates: true });
  if (error) {
    if (ctx.isMissingTableError(error)) return;
    throw new Error(
      `forge_action_events insert failed: ${redactDiagnosticsText(
        transientErrorMessage(error) || "Forge action event persistence failed without a safe diagnostic."
      )}`
    );
  }
}

/** Today's conflict target: one row per (workspace, surface, root_path, slug). */
export const SKILL_SYNC_STATE_LEGACY_CONFLICT_TARGET = "workspace_id,surface,root_path,slug";
/** The per-install key from migration `20260912000100`. */
export const SKILL_SYNC_STATE_INSTALL_CONFLICT_TARGET =
  "workspace_id,enrollment_id,surface,root_path,slug";
const SKILL_SYNC_STATE_LEGACY_INDEX = "skill_sync_state_surface_root_slug_idx";

/** Capabilities one `skill_sync_state` row can need, narrowest first. */
const SKILL_SYNC_STATE_CAPABILITIES = [
  "skill_sync_state.enrollment_id",
  "skill_sync_state.content_sha_v2",
  "skill_sync_state.retired-local"
] as const satisfies readonly SchemaCapabilityName[];

/**
 * Migration `20260912000100` keeps the legacy unique index for one release, and while it exists it
 * is the STRICTER of the two: an install-keyed insert for a slug another install already holds is
 * rejected by it. Narrow on purpose — only a uniqueness failure naming THAT index degrades the key.
 */
function isLegacySkillSyncIndexCollision(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message.includes(SKILL_SYNC_STATE_LEGACY_INDEX)
    && /(23505|duplicate key|unique constraint|unique violation)/i.test(message);
}

/**
 * `enrollment_id` without `skill_sync_state_install_root_slug_idx` — a partially applied
 * `20260912000100`, or a hand-dropped index. Postgres answers 42P10 and its message names neither
 * the column nor the index, so the capability probe cannot classify it; the install key simply
 * cannot be a conflict target in that shape.
 */
function isMissingInstallConflictTarget(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /42P10|no unique or exclusion constraint matching the on conflict/i.test(message);
}

/**
 * A missing install degrades to the shared key; a MALFORMED one must not (§12 N6). Silently
 * dropping a bad id merges two installs onto one base, which is the exact oscillation the
 * per-install key exists to end — and it does it invisibly.
 */
function resolveSkillSyncInstallId(state: SkillSyncState): UUID | undefined {
  const installId = state.installId;
  if (installId === undefined) return undefined;
  if (!isUuid(installId)) {
    throw new TypeError(
      `skill sync state ${state.slug} carries a malformed installId ${redactDiagnosticsText(String(installId))};`
      + " a missing install degrades to the shared ledger key, a malformed one would merge two installs onto one base"
    );
  }
  return installId;
}

/**
 * The status the live CHECK will accept. `retired-local` is only durable once
 * `20260912000100` is applied; before that a local deletion is recorded as `conflict` (§12 N5) so it
 * becomes a human decision instead of a resurrection.
 */
export function skillSyncStateStatusForSchema(status: SkillSyncState["status"], capabilityScope?: object): SkillSyncState["status"] {
  if (status !== "retired-local") return status;
  return shouldAttemptSchemaCapability("skill_sync_state.retired-local", capabilityScope) ? status : "conflict";
}

/**
 * The digest a reader should compare: the forward one when the row carries it, today's otherwise.
 * A row written before `20260912000200` is applied (or before its first touch after) has no v2
 * digest, and must keep converging on exactly today's comparison.
 */
export function preferredSkillSyncContentSha(
  state: Pick<SkillSyncState, "contentSha" | "contentShaV2">
): string {
  return state.contentShaV2 ?? state.contentSha;
}

/** One row plus the conflict target it must be written with, given what the live schema has. */
export function skillSyncStateWritePlan(
  scope: ScopeRefs,
  state: SkillSyncState,
  resolveHubSkillId: (id: string) => string,
  options: { installKey: boolean; capabilityScope?: object }
): { row: DbRecord; onConflict: string } {
  const installId = resolveSkillSyncInstallId(state);
  // `installKey: false` is the SHARED row — the one the retained legacy index forces two installs to
  // share. It must stay ownerless: stamping this install's id on it contradicts the column's own
  // contract ("NULL means install-agnostic") and makes the two installs flip the owner on every
  // pass, so a reader filtering its own ledger row by install sees a synced skill as new.
  const installColumn = options.installKey
    && installId !== undefined
    && shouldAttemptSchemaCapability("skill_sync_state.enrollment_id", options.capabilityScope);
  const row: DbRecord = {
    id: isUuid(state.id) ? state.id : deterministicUuid(`skill-sync:${state.id}`),
    ...scopedRow(scope, state),
    owner_id: scope.ownerId,
    surface: state.surface,
    root_path: state.rootPath,
    slug: state.slug,
    content_sha: state.contentSha,
    hub_skill_id: state.hubSkillId && isUuid(resolveHubSkillId(state.hubSkillId)) ? resolveHubSkillId(state.hubSkillId) : null,
    hub_revision: state.hubRevision ?? null,
    last_synced_at: state.lastSyncedAt,
    status: skillSyncStateStatusForSchema(state.status, options.capabilityScope),
    created_at: state.createdAt,
    updated_at: state.updatedAt
  };
  if (installColumn) row.enrollment_id = installId;
  if (shouldAttemptSchemaCapability("skill_sync_state.content_sha_v2", options.capabilityScope)) {
    // Dual write (A5): `content_sha` stays authoritative this release, `content_sha_v2` and the
    // merge base are filled in on first touch. Undefined fields are omitted rather than nulled so a
    // partial update never erases a base another writer recorded.
    if (state.contentShaV2 !== undefined) row.content_sha_v2 = state.contentShaV2;
    if (state.baseRevision !== undefined) row.base_revision = state.baseRevision;
    if (state.baseSha !== undefined) row.base_sha = state.baseSha;
    if (state.root !== undefined) row.root = state.root;
  }
  return {
    row,
    onConflict: options.installKey && installColumn
      ? SKILL_SYNC_STATE_INSTALL_CONFLICT_TARGET
      : SKILL_SYNC_STATE_LEGACY_CONFLICT_TARGET
  };
}

export async function persistSkillSyncState(ctx: SupabaseStoreContext, state: SkillSyncState) {
  const scope = await ctx.resolveScope(state.workspaceId, state.projectId);
  const resolveHubSkillId = (id: string) => ctx.resolveAlias(id);
  await detectSchemaCapabilities(SKILL_SYNC_STATE_CAPABILITIES, async () => {
    const plan = skillSyncStateWritePlan(scope, state, resolveHubSkillId, { installKey: true, capabilityScope: ctx.client });
    try {
      await ctx.upsert("skill_sync_state", plan.row, plan.onConflict);
    } catch (error) {
      if (plan.onConflict === SKILL_SYNC_STATE_LEGACY_CONFLICT_TARGET) throw error;
      if (isMissingInstallConflictTarget(error)) {
        // The column exists but its unique index does not, so the install key can never be a
        // conflict target in this schema. Remember it: retrying the wide shape on every write would
        // cost two round trips forever.
        markSchemaCapability("skill_sync_state.enrollment_id", "absent", ctx.client);
      } else if (!isLegacySkillSyncIndexCollision(error)) {
        throw error;
      }
      // The retained legacy index still forbids two installs holding one
      // (workspace, surface, root_path, slug). Converge on the ownerless shared row rather than
      // failing the sync; the follow-up that drops that index is what separates the two installs.
      const shared = skillSyncStateWritePlan(scope, state, resolveHubSkillId, { installKey: false, capabilityScope: ctx.client });
      await ctx.upsert("skill_sync_state", shared.row, shared.onConflict);
    }
  }, ctx.client);
}

export async function persistSkillTombstone(ctx: SupabaseStoreContext, tombstone: SkillTombstone) {
  const scope = await ctx.resolveScope(tombstone.workspaceId, tombstone.projectId);
  const row = {
    id: isUuid(tombstone.id) ? tombstone.id : deterministicUuid(`skill-tombstone:${tombstone.id}`),
    ...scopedRow(scope, tombstone),
    owner_id: scope.ownerId,
    slug: tombstone.slug,
    canonical_key: tombstone.canonicalKey,
    archived_skill_id: isUuid(ctx.resolveAlias(tombstone.archivedSkillId)) ? ctx.resolveAlias(tombstone.archivedSkillId) : deterministicUuid(`skill:${tombstone.archivedSkillId}`),
    superseded_by_skill_id: tombstone.supersededBySkillId
      ? isUuid(ctx.resolveAlias(tombstone.supersededBySkillId))
        ? ctx.resolveAlias(tombstone.supersededBySkillId)
        : deterministicUuid(`skill:${tombstone.supersededBySkillId}`)
      : null,
    body_sha: tombstone.bodySha ?? null,
    cause: tombstone.cause,
    reason: tombstone.reason,
    archived_at: tombstone.archivedAt,
    source_receipt_ids: tombstone.sourceReceiptIds.filter(isUuid),
    created_at: tombstone.createdAt
  };
  ctx.recordStoreWrite("skill_tombstones", "insert");
  const { error } = await ctx.client.from("skill_tombstones").insert(row);
  if (error) throw new Error(`skill_tombstones insert failed: ${error.message}`);
}

export async function persistSkillImprovement(ctx: SupabaseStoreContext, recommendation: SkillImprovementRecommendation) {
  const scope = await ctx.resolveScope(recommendation.workspaceId, recommendation.projectId);
  const workItem = recommendation as SkillImprovementWorkItemRecommendation;
  const row = {
    id: isUuid(recommendation.id) ? recommendation.id : deterministicUuid(`skill-improvement:${recommendation.id}`),
    ...scopedRow(scope, recommendation),
    owner_id: scope.ownerId,
    skill_id: recommendation.skillId
      ? isUuid(ctx.resolveAlias(recommendation.skillId))
        ? ctx.resolveAlias(recommendation.skillId)
        : deterministicUuid(`skill:${recommendation.skillId}`)
      : null,
    cluster_id: recommendation.clusterId && isUuid(recommendation.clusterId)
      ? recommendation.clusterId
      : recommendation.clusterId
        ? deterministicUuid(`skill-forge-cluster:${recommendation.clusterId}`)
        : null,
    cluster_revision: recommendation.clusterId ? recommendation.clusterRevision ?? 0 : null,
    recommended_action: recommendation.clusterId ? recommendation.recommendedAction ?? null : null,
    skill_name: recommendation.skillName,
    sources: recommendation.sources,
    kind: workItem.kind ?? null,
    owner_kind: workItem.owner ?? null,
    evidence_hash: workItem.evidenceHash ?? null,
    done_predicate: workItem.donePredicate ?? null,
    ttl_expires_at: workItem.ttlExpiresAt ?? null,
    escalated_at: workItem.escalatedAt ?? null,
    metadata: workItem.metadata ?? {},
    // ctx-audit-v1 P4c: the verdict column is no longer null-only; persist the
    // gardener-attached curation verdict (null until one is decided).
    verdict: recommendation.verdict ?? null,
    status: recommendation.status,
    created_at: recommendation.createdAt,
    updated_at: recommendation.updatedAt,
    resolved_by: recommendation.resolvedBy && isUuid(recommendation.resolvedBy) ? recommendation.resolvedBy : null,
    dismiss_reason: recommendation.dismissReason ?? null
  };
  if (schemaV2WritesEnabled()) {
    Object.assign(row, {
      in_progress_at: recommendation.inProgressAt ?? null,
      resolved_at: recommendation.resolvedAt ?? null,
      dismissed_at: recommendation.dismissedAt ?? null,
      decision_receipt_id: recommendation.decisionReceiptId && isUuid(ctx.resolveAlias(recommendation.decisionReceiptId))
        ? ctx.resolveAlias(recommendation.decisionReceiptId)
        : null
    });
  }
  await ctx.upsert("skill_improvements", row);
}

export async function persistHealthScoreSnapshot(ctx: SupabaseStoreContext, snapshot: HealthScoreSnapshot) {
  const scope = await ctx.resolveScope(snapshot.workspaceId, snapshot.projectId);
  const row = {
    id: isUuid(snapshot.id) ? snapshot.id : deterministicUuid(`health-score-snapshot:${snapshot.id}`),
    ...scopedRow(scope, snapshot),
    owner_id: scope.ownerId,
    axes: snapshot.axes,
    missing_signals: snapshot.missingSignals,
    score_version: snapshot.scoreVersion,
    computed_at: snapshot.computedAt,
    created_at: snapshot.createdAt
  };
  ctx.recordStoreWrite("health_score_snapshots", "insert");
  const { error } = await ctx.client.from("health_score_snapshots").insert(row);
  if (error) throw new Error(`health_score_snapshots insert failed: ${error.message}`);
}

export { persistsSkillForgeObservationEmbedding } from "../../skill-forge/observation-admission.js";

export interface PersistSkillForgeObservationOptions {
  /**
   * Consult the STORED corpus for a same-session repeat before inserting a new row. Set by
   * `appendSkillForgeObservation` when the in-memory observation facet was not hydrated, which is
   * the normal condition of the hook lane; without it the write-time coalescing is inert exactly
   * where the rows are produced.
   */
  dedupeAgainstStoredCorpus?: boolean;
}

export function mapSkillForgeObservationRow(row: DbRecord): SkillForgeObservation {
  const sessionRef = getRowString(row, "session_ref");
  const durableSessionId = getRowString(row, "session_id");
  const sessionRefKind = getRowString(row, "session_ref_kind");
  return {
    ...rowScope(row),
    id: String(row.id),
    sourceObservationId: getRowString(row, "source_observation_id"),
    actorId: String(row.actor_id),
    sessionId: sessionRef ?? durableSessionId,
    durableSessionId,
    sessionRefKind: sessionRefKind === "uuid" || sessionRefKind === "opaque" || sessionRefKind === "unknown"
      ? sessionRefKind
      : undefined,
    surface: String(row.surface) as SkillForgeObservation["surface"],
    eventName: String(row.event_name) as SkillForgeObservation["eventName"],
    workflowFingerprint: String(row.workflow_fingerprint),
    correctionHash: getRowString(row, "correction_hash"),
    summary: String(row.summary),
    signalKinds: getRowArray(row, "signal_kinds") as SkillForgeObservation["signalKinds"],
    sourceReceiptIds: getRowArray(row, "source_receipt_ids"),
    embedding: getRowNumberArray(row, "embedding"),
    embeddingProvenance: getRowSkillEmbeddingMetadata(row, "embedding_provenance"),
    mintInputHash: getRowString(row, "mint_input_hash"),
    createdAt: String(row.created_at),
    metadata: getRowObject(row, "metadata")
  };
}

/**
 * The unique index that makes the observation identity real
 * (supabase/migrations/20260825120100_skill_forge_observation_identity.sql). It covers exactly the
 * mixed-client tuple — workspace, actor, session, event
 * name, workflow fingerprint, correction hash, project — with `correction_hash` and `project_id`
 * coalesced (absence is a value there) and `session_id` left NULLS DISTINCT, because the ingest
 * predicate refuses to merge unknown session provenance.
 */
export const SKILL_FORGE_OBSERVATION_IDENTITY_INDEX = "skill_forge_observations_identity_idx";

/** Versioned atomic delivery boundary. The legacy direct-upsert implementation is intentionally absent. */
export const SKILL_FORGE_OBSERVATION_ATOMIC_RPC = "merge_skill_forge_observation_atomic";
export const SKILL_FORGE_OBSERVATION_PROJECTION_VIEW = "skill_forge_observation_projections";
export const SKILL_FORGE_OBSERVATION_WINDOW_PROJECTION_VIEW = "skill_forge_observation_window_projections";
export {
  SKILL_FORGE_OBSERVATION_DELIVERY_VERSION,
  SKILL_FORGE_OBSERVATION_MAX_RECEIPTS,
  SKILL_FORGE_OBSERVATION_MAX_REQUEST_BYTES
} from "../../skill-forge/observation-admission.js";

function namedObservationPersistenceError(name: "RetryableOutboxError" | "PermanentOutboxError", message: string): Error {
  const error = new Error(message);
  error.name = name;
  return error;
}

function atomicObservationRpcUnavailable(error: { code?: string; message?: string } | null): boolean {
  const message = error?.message ?? "";
  return error?.code === "PGRST202"
    || (/merge_skill_forge_observation_atomic/i.test(message)
      && /(?:schema cache|could not find|does not exist|not found)/i.test(message));
}

function validateAtomicObservationResult(
  data: unknown,
  expected: {
    workspaceId: string;
    projectId?: string;
    ownerId: string;
    actorId: string;
    sourceObservationId: string;
    durableSessionId?: string;
    sessionRef?: string;
    sessionRefKind: "uuid" | "opaque" | "unknown";
    scope: "project" | "global";
    surface: string;
    eventName: string;
    workflowFingerprint: string;
    correctionHash?: string;
  }
): SkillForgeObservation {
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw namedObservationPersistenceError("RetryableOutboxError", "Skill Forge atomic observation RPC returned no verifiable result; retry is required.");
  }
  const result = data as Record<string, unknown>;
  if (result.version !== SKILL_FORGE_OBSERVATION_DELIVERY_VERSION ||
      typeof result.replayed !== "boolean" ||
      !Number.isInteger(result.occurrenceDelta) ||
      ![0, 1].includes(result.occurrenceDelta as number) ||
      !Number.isInteger(result.provenanceDelta) || Number(result.provenanceDelta) < 0 ||
      typeof result.source_observation_id !== "string" ||
      typeof result.canonical_id !== "string" ||
      (result.replayed === true) !== (result.occurrenceDelta === 0)) {
    throw namedObservationPersistenceError("RetryableOutboxError", "Skill Forge atomic observation RPC returned an unsupported result version; retry is required.");
  }
  const projection = parseSkillForgeProjectionEnvelope(result);
  const observation = projection.canonicalRow;
  const mismatch = observation.workspace_id !== expected.workspaceId
    || observation.project_id !== (expected.projectId ?? null)
    || observation.owner_id !== expected.ownerId
    || observation.scope !== expected.scope
    || observation.actor_id !== expected.actorId
    || observation.session_id !== (expected.durableSessionId ?? null)
    || observation.session_ref !== (expected.sessionRef ?? null)
    || observation.session_ref_kind !== expected.sessionRefKind
    || observation.surface !== expected.surface
    || observation.event_name !== expected.eventName
    || observation.workflow_fingerprint !== expected.workflowFingerprint
    || observation.correction_hash !== (expected.correctionHash ?? null)
    || result.source_observation_id !== expected.sourceObservationId
    || result.canonical_id !== observation.id
    || typeof observation.id !== "string"
    || typeof observation.summary !== "string"
    || !Array.isArray(observation.signal_kinds)
    || !Array.isArray(observation.source_receipt_ids)
    || !observation.metadata || typeof observation.metadata !== "object" || Array.isArray(observation.metadata)
    || typeof observation.created_at !== "string";
  if (mismatch) {
    throw namedObservationPersistenceError("RetryableOutboxError", "Skill Forge atomic observation RPC returned mismatched scope, session, source or canonical identity; authoritative refresh is required.");
  }
  return {
    ...mapSkillForgeObservationRow(observation),
    acceptedProjection: projection.state
  };
}

export function mapSkillForgeObservationProjectionRow(row: DbRecord): SkillForgeObservation {
  const projection = parseSkillForgeProjectionEnvelope(row.projection_envelope);
  if (typeof row.id !== "string" || projection.canonicalRow.id !== row.id ||
      projection.canonicalRow.workspace_id !== row.workspace_id ||
      projection.canonicalRow.project_id !== (row.project_id ?? null)) {
    throw namedObservationPersistenceError(
      "RetryableOutboxError",
      "Skill Forge projection view returned mismatched wrapper and canonical identities."
    );
  }
  return {
    ...mapSkillForgeObservationRow(projection.canonicalRow),
    acceptedProjection: projection.state
  };
}

/** Map the bounded reader view without transferring the observation embedding or canonical row. */
export function mapSkillForgeObservationWindowProjectionRow(row: DbRecord): SkillForgeObservation {
  const observation = mapSkillForgeObservationRow(row);
  const acceptedProjection = parseSkillForgeProjectionState({
    codec: row.projection_codec,
    scheme: row.projection_order_scheme,
    revision: row.projection_revision,
    digest: row.projection_digest
  });
  return { ...observation, acceptedProjection };
}

/**
 * Persist exactly one ORIGINAL delivery through the versioned database-atomic boundary.
 *
 * There is intentionally no read/merge/upsert compatibility fallback. A missing migration keeps
 * the mirror record pending through a typed retryable error; a permanent payload refusal is
 * surfaced to the outbox DLQ without truncation or a manufactured occurrence.
 */
export async function persistSkillForgeObservation(
  ctx: SupabaseStoreContext,
  observation: SkillForgeObservation,
  _options: PersistSkillForgeObservationOptions = {}
): Promise<void> {
  const sourceObservationId = observation.sourceObservationId ?? observation.id;
  // Reject deterministic payload breaches before resolving or materializing any durable parents.
  assertSkillForgeObservationAdmission(observation);
  const refs = await ctx.resolveActorRefs({
    workspaceId: observation.workspaceId,
    projectId: observation.projectId,
    actorId: observation.actorId
  });
  const rawSessionId = observation.sessionId;
  const durableSessionId = rawSessionId
    ? await ctx.resolveSessionId(refs, refs.actorId, rawSessionId)
    : undefined;
  const receiptIds = observation.sourceReceiptIds.map((receiptId) => {
    const resolved = ctx.resolvePersistedReceiptId(receiptId) ?? (isUuid(receiptId) ? receiptId : undefined);
    if (!resolved) {
      throw namedObservationPersistenceError(
        "RetryableOutboxError",
        `Skill Forge observation delivery is waiting for source receipt ${receiptId} to become durable.`
      );
    }
    return resolved;
  });
  const keepEmbedding = persistsSkillForgeObservationEmbedding(observation.eventName);
  const payload: DbRecord = {
    version: SKILL_FORGE_OBSERVATION_DELIVERY_VERSION,
    id: isUuid(observation.id) ? observation.id : deterministicUuid(`skill-forge-observation:${observation.id}`),
    source_observation_id: sourceObservationId,
    workspace_id: refs.workspaceId,
    project_id: refs.projectId ?? null,
    owner_id: refs.ownerId,
    scope: refs.projectId ? "project" : "global",
    actor_id: refs.actorId,
    session_id: durableSessionId ?? null,
    session_ref: rawSessionId ?? null,
    session_ref_kind: rawSessionId ? (isUuid(rawSessionId) ? "uuid" : "opaque") : "unknown",
    surface: observation.surface,
    event_name: observation.eventName,
    workflow_fingerprint: observation.workflowFingerprint,
    correction_hash: observation.correctionHash ?? null,
    summary: observation.summary,
    signal_kinds: observation.signalKinds,
    source_receipt_ids: receiptIds,
    embedding: keepEmbedding ? observation.embedding ?? null : null,
    embedding_provenance: keepEmbedding ? observation.embeddingProvenance ?? null : null,
    mint_input_hash: keepEmbedding ? observation.mintInputHash ?? null : null,
    metadata: observation.metadata ?? {},
    observed_at: observation.createdAt
  };
  assertSkillForgeObservationAdmission(observation, payload);
  if (typeof ctx.client.rpc !== "function") {
    throw namedObservationPersistenceError("RetryableOutboxError", "Skill Forge atomic observation RPC is unavailable; the original delivery remains pending.");
  }
  ctx.recordStoreWrite(SKILL_FORGE_OBSERVATION_ATOMIC_RPC, "rpc");
  const { data, error } = await ctx.client.rpc(SKILL_FORGE_OBSERVATION_ATOMIC_RPC, { p_request: payload });
  if (error) {
    if (atomicObservationRpcUnavailable(error)) {
      throw namedObservationPersistenceError("RetryableOutboxError", `Skill Forge atomic observation RPC is unavailable; the original delivery remains pending: ${error.message}`);
    }
    const deterministic = /(?:source_identity_mismatch|surface_identity_mismatch|unknown_observation_capacity_exceeded|observation_|receipt_|scope_|session_)/i.test(error.message ?? "")
      || ["22023", "23503", "23505", "23514", "42501", "P0001"].includes(error.code ?? "");
    throw namedObservationPersistenceError(
      deterministic ? "PermanentOutboxError" : "RetryableOutboxError",
      `Skill Forge atomic observation RPC failed before acceptance: ${error.message ?? "unknown database error"}`
    );
  }
  const durableCanonical = validateAtomicObservationResult(data, {
    workspaceId: refs.workspaceId,
    projectId: refs.projectId,
    ownerId: refs.ownerId,
    actorId: refs.actorId,
    sourceObservationId,
    durableSessionId,
    sessionRef: rawSessionId,
    sessionRefKind: rawSessionId ? (isUuid(rawSessionId) ? "uuid" : "opaque") : "unknown",
    scope: refs.projectId ? "project" : "global",
    surface: observation.surface,
    eventName: observation.eventName,
    workflowFingerprint: observation.workflowFingerprint,
    correctionHash: observation.correctionHash
  });
  const applied = applyAcceptedSkillForgeProjection(ctx.dataset.skillForgeObservations, durableCanonical);
  if (applied.status === "conflict") {
    throw namedObservationPersistenceError(
      "RetryableOutboxError",
      `Skill Forge accepted projection refused ${applied.code}; versioned authoritative refresh is required before delivery ACK.`
    );
  }
}

/**
 * Write a whole cluster row without ever LOWERING its recommendation revision.
 *
 * Every caller writes from its cached snapshot, and several write the full row (aggregation,
 * gardener, flywheel settlement, an ungated advance). A plain `on conflict do update` from a
 * snapshot that predates another writer's advance put the older revision and the older
 * `metadata.actions` back, which silently undid the compare-and-set in
 * {@link compareAndSetSkillForgeCluster}. PostgREST cannot put a condition on an upsert's
 * conflict branch, so the write is two statements: an update that only matches a row at or below
 * the revision being written, then an insert that does nothing when the row already exists.
 * A row that is AHEAD therefore keeps everything it has, and this stale write is dropped whole;
 * the next write from a refreshed snapshot carries the facts.
 */
export async function persistSkillForgeCluster(ctx: SupabaseStoreContext, cluster: SkillForgeCluster) {
  const scope = await ctx.resolveScope(cluster.workspaceId, cluster.projectId);
  const id = isUuid(cluster.id) ? cluster.id : deterministicUuid(`skill-forge-cluster:${cluster.id}`);
  const revision = cluster.revision ?? 0;
  const columns = {
    ...scopedRow(scope, cluster),
    owner_id: scope.ownerId,
    workflow_fingerprint: cluster.workflowFingerprint,
    correction_hash: cluster.correctionHash ?? null,
    observation_ids: cluster.observationIds.filter(isUuid),
    observation_count: cluster.observationCount,
    session_count: cluster.sessionCount,
    actor_ids: cluster.actorIds.filter(isUuid),
    signal_kinds: cluster.signalKinds,
    // A hydrated projection has no centroid. Omitting the column preserves the durable vector;
    // explicit [] still clears it through vectorValue, as before.
    ...(Object.hasOwn(cluster, "centroidEmbedding") ? { centroid_embedding: vectorValue(cluster.centroidEmbedding) } : {}),
    recommended_action: cluster.recommendedAction,
    recommended_skill_id: cluster.recommendedSkillId && isUuid(ctx.resolveAlias(cluster.recommendedSkillId)) ? ctx.resolveAlias(cluster.recommendedSkillId) : null,
    confidence: cluster.confidence,
    revision,
    metadata: cluster.metadata ?? {},
    created_at: cluster.createdAt,
    updated_at: cluster.updatedAt
  };
  ctx.recordStoreWrite("skill_forge_clusters", "update");
  const updated = await ctx.client
    .from("skill_forge_clusters")
    .update(columns)
    .eq("id", id)
    .lte("revision", revision)
    .select("id");
  if (updated.error) throw new Error(`skill_forge_clusters update failed: ${updated.error.message}`);
  if (Array.isArray(updated.data) && updated.data.length > 0) return;
  // Nothing at or below this revision: the cluster is new, or the durable row is ahead of this
  // snapshot. `ignoreDuplicates` inserts the first and leaves the second untouched.
  await ctx.upsert("skill_forge_clusters", { id, ...columns }, "id", { ignoreDuplicates: true });
}

export async function compareAndSetSkillForgeCluster(
  ctx: SupabaseStoreContext,
  cluster: SkillForgeCluster,
  expectedRevision: number
): Promise<boolean> {
  const scope = await ctx.resolveScope(cluster.workspaceId, cluster.projectId);
  ctx.recordStoreWrite("skill_forge_clusters", "update");
  const result = await ctx.client
    .from("skill_forge_clusters")
    .update({
      revision: cluster.revision ?? 0,
      metadata: cluster.metadata ?? {},
      updated_at: cluster.updatedAt
    })
    .eq("id", isUuid(cluster.id) ? cluster.id : deterministicUuid(`skill-forge-cluster:${cluster.id}`))
    .eq("workspace_id", scope.workspaceId)
    .eq("revision", expectedRevision)
    .select("id");
  if (result.error) throw result.error;
  return Array.isArray(result.data) && result.data.length === 1;
}

export async function persistSkillForgeFeedback(ctx: SupabaseStoreContext, feedback: SkillForgeFeedback) {
  const scope = await ctx.resolveScope(feedback.workspaceId, feedback.projectId);
  await ctx.upsert("skill_forge_feedback", {
    id: isUuid(feedback.id) ? feedback.id : deterministicUuid(`skill-forge-feedback:${feedback.id}`),
    ...scopedRow(scope, feedback),
    owner_id: scope.ownerId,
    cluster_id: feedback.clusterId ? (isUuid(feedback.clusterId) ? feedback.clusterId : deterministicUuid(`skill-forge-cluster:${feedback.clusterId}`)) : null,
    candidate_id: feedback.candidateId && isUuid(feedback.candidateId) ? feedback.candidateId : null,
    signal_kind: feedback.signalKind,
    verdict: feedback.verdict,
    old_weight: feedback.oldWeight,
    new_weight: feedback.newWeight,
    merge_threshold: feedback.mergeThreshold,
    reason_code: feedback.reasonCode ?? null,
    metadata: feedback.metadata ?? {},
    created_at: feedback.createdAt
  });
}

export function mapSkillRow(row: DbRecord): SkillCandidate {
  return {
    ...rowScope(row),
    id: String(row.id),
    sessionId: getRowString(row, "session_id"),
    actorId: getRowString(row, "actor_id"),
    name: String(row.name),
    description: String(row.description ?? ""),
    triggerReason: String(row.trigger_reason),
    canonicalKey: getRowString(row, "canonical_key"),
    status: String(row.status) as SkillCandidate["status"],
    origin: String(row.origin) as SkillCandidate["origin"],
    sourceReceiptIds: getRowArray(row, "source_receipt_ids"),
    evidence: getRowObject(row, "evidence"),
    metadata: getRowObject(row, "metadata"),
    draftManifest: getRowObject(row, "draft_manifest"),
    draftContent: getRowString(row, "draft_content"),
    ...("embedding" in row ? { embedding: getRowNumberArray(row, "embedding") } : {}),
    ...("embedding_metadata" in row ? { embeddingMetadata: getRowSkillEmbeddingMetadata(row, "embedding_metadata") } : {}),
    duplicateOf: getRowString(row, "duplicate_of"),
    modelProvider: getRowString(row, "model_provider") as SkillCandidate["modelProvider"],
    modelName: getRowString(row, "model_name"),
    draftPromptHash: getRowString(row, "draft_prompt_hash"),
    validationResult: getRowObject(row, "validation_result") as unknown as SkillCandidate["validationResult"],
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at)
  };
}

export function mapSkillSyncStateRow(row: DbRecord): SkillSyncState {
  return {
    ...rowScope(row),
    id: String(row.id),
    surface: String(row.surface),
    rootPath: String(row.root_path),
    slug: String(row.slug),
    contentSha: String(row.content_sha),
    hubSkillId: getRowString(row, "hub_skill_id"),
    hubRevision: row.hub_revision === null || row.hub_revision === undefined ? undefined : getRowNumber(row, "hub_revision"),
    lastSyncedAt: String(row.last_synced_at),
    status: String(row.status) as SkillSyncState["status"],
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    // Present only once 20260912000100 / 20260912000200 are applied AND the row has been touched
    // since. A pre-migration read returns the same object shape it always did.
    installId: getRowString(row, "enrollment_id"),
    contentShaV2: getRowString(row, "content_sha_v2"),
    baseRevision: row.base_revision === null || row.base_revision === undefined ? undefined : getRowNumber(row, "base_revision"),
    baseSha: getRowString(row, "base_sha"),
    root: getRowString(row, "root")
  };
}

export function mapSkillTombstoneRow(row: DbRecord): SkillTombstone {
  return {
    ...rowScope(row),
    id: String(row.id),
    slug: String(row.slug),
    canonicalKey: String(row.canonical_key),
    archivedSkillId: String(row.archived_skill_id),
    supersededBySkillId: getRowString(row, "superseded_by_skill_id"),
    bodySha: getRowString(row, "body_sha"),
    cause: String(row.cause) as SkillTombstone["cause"],
    reason: String(row.reason),
    archivedAt: String(row.archived_at),
    sourceReceiptIds: getRowArray(row, "source_receipt_ids"),
    createdAt: String(row.created_at)
  };
}

const skillImprovementVerdictKinds = ["keep", "split", "deprecate", "merge"] as const;

// ctx-audit-v1 P4c: parse the curation verdict jsonb. Any row that fails the shape
// (kind in the enum + string reason + string decidedAt) is read back as null so a
// legacy/malformed row can never surface a bogus verdict object.
export function mapSkillImprovementVerdict(value: unknown): SkillImprovementRecommendation["verdict"] {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const kind = record.kind;
  const reason = record.reason;
  const decidedAt = record.decidedAt;
  if (typeof kind !== "string" || !skillImprovementVerdictKinds.includes(kind as (typeof skillImprovementVerdictKinds)[number])) return null;
  if (typeof reason !== "string" || typeof decidedAt !== "string") return null;
  return { kind: kind as (typeof skillImprovementVerdictKinds)[number], reason, decidedAt };
}

export function mapSkillImprovementRow(row: DbRecord): SkillImprovementWorkItemRecommendation {
  const rawSources = row.sources;
  const sources = Array.isArray(rawSources)
    ? rawSources
        .filter((item): item is Record<string, unknown> => typeof item === "object" && item !== null && !Array.isArray(item))
        .map((item) => {
          const rawVerification = item.verification;
          const verification = typeof rawVerification === "object" && rawVerification !== null && !Array.isArray(rawVerification)
            ? rawVerification as Record<string, unknown>
            : undefined;
          const rawRemaining = verification?.remainingSources;
          const remainingSources = Array.isArray(rawRemaining)
            ? rawRemaining
                .filter((source): source is Record<string, unknown> => typeof source === "object" && source !== null && !Array.isArray(source))
                .map((source) => ({
                  kind: String(source.kind) as SkillImprovementRecommendation["sources"][number]["kind"],
                  detail: String(source.detail),
                  evidence: typeof source.evidence === "string" ? source.evidence : undefined
                }))
                .filter((source) => source.detail)
            : undefined;
          const checkedAt = typeof verification?.checkedAt === "string" ? verification.checkedAt : undefined;
          const result = typeof verification?.result === "string" &&
            ["passed", "failed", "pending-outcome-window"].includes(verification.result)
            ? verification.result as NonNullable<SkillImprovementRecommendation["sources"][number]["verification"]>["result"]
            : undefined;
          const detail = typeof verification?.detail === "string" ? verification.detail : undefined;
          return {
            kind: String(item.kind) as SkillImprovementRecommendation["sources"][number]["kind"],
            detail: String(item.detail),
            evidence: typeof item.evidence === "string" ? item.evidence : undefined,
            verification: checkedAt && result && detail
              ? {
                  checkedAt,
                  result,
                  detail,
                  pendingUntil: typeof verification?.pendingUntil === "string" ? verification.pendingUntil : undefined,
                  remainingSources
                }
              : undefined
          };
        })
    : [];
  return {
    ...rowScope(row),
    id: String(row.id),
    skillId: row.skill_id ? String(row.skill_id) : undefined,
    clusterId: row.cluster_id ? String(row.cluster_id) : undefined,
    clusterRevision: row.cluster_revision === null || row.cluster_revision === undefined
      ? undefined
      : Number(row.cluster_revision),
    recommendedAction: row.recommended_action
      ? String(row.recommended_action) as SkillImprovementRecommendation["recommendedAction"]
      : undefined,
    skillName: String(row.skill_name),
    sources,
    kind: typeof row.kind === "string"
      ? row.kind as SkillImprovementWorkItemRecommendation["kind"]
      : undefined,
    owner: typeof row.owner_kind === "string"
      ? row.owner_kind as SkillImprovementWorkItemRecommendation["owner"]
      : undefined,
    evidenceHash: getRowString(row, "evidence_hash"),
    donePredicate: getRowOptionalObject(row, "done_predicate"),
    ttlExpiresAt: getRowString(row, "ttl_expires_at"),
    escalatedAt: getRowString(row, "escalated_at"),
    metadata: getRowObject(row, "metadata"),
    verdict: mapSkillImprovementVerdict(row.verdict),
    status: String(row.status) as SkillImprovementRecommendation["status"],
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    inProgressAt: getRowString(row, "in_progress_at"),
    resolvedAt: getRowString(row, "resolved_at"),
    dismissedAt: getRowString(row, "dismissed_at"),
    decisionReceiptId: getRowString(row, "decision_receipt_id"),
    resolvedBy: getRowString(row, "resolved_by"),
    dismissReason: getRowString(row, "dismiss_reason")
  };
}


/** Exact per-skill counts use the workspace/skill/recorded_at index and return no event bodies. */
export async function countSkillRatingsSince(
  ctx: SupabaseStoreContext,
  input: { workspaceId: UUID; skillIds: UUID[]; since: string }
): Promise<Map<UUID, number>> {
  const counts = new Map<UUID, number>();
  const ids = [...new Set(input.skillIds)].slice(0, 20);
  if (ids.length === 0) return counts;
  const scope = await ctx.resolveScope(input.workspaceId);
  for (const id of ids) {
    const alias = ctx.resolveAlias(id);
    ctx.recordStoreRead("skill_outcome_events", "select");
    const query = ctx.client.from("skill_outcome_events")
      .select("id", { count: "exact", head: true })
      .eq("workspace_id", scope.workspaceId)
      .eq("skill_id", isUuid(alias) ? alias : deterministicUuid(`skill:${alias}`))
      .gte("recorded_at", input.since);
    const { count, error } = await ctx.withActiveRefreshAbortSignal(query);
    if (error) throw new Error("Skill rating count failed", { cause: error });
    if (count === null || !Number.isSafeInteger(count) || count < 0) throw new Error("Skill rating count unavailable");
    counts.set(id, count);
  }
  return counts;
}
