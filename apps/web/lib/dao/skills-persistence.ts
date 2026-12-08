import { randomUUID } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  hashReceipt,
  InMemoryHubStore,
  materializeSkillForgeRecommendationCluster,
  type FeatureCheckpoint,
  type HubDataset,
  type ResourceVersionRecord,
  type SkillCandidate,
  type SkillForgeEvaluation,
  type SkillForgeFeedback,
  type SkillTombstone,
  type SkillUsageRecord,
  type ToolCallReceipt
} from "@serai/core";
import { applyGlobalOrProjectScope } from "./scope-kit";
import { skillCandidateWriteConflict } from "./skill-candidate-revision";
import {
  buildTransientDataset,
  isUuid,
  mapCandidateRow,
  mapUsageRow,
  uuidArray,
  vectorValue,
  type ResolvedScope,
  type SkillCandidateDbRow,
  type SkillUsageDbRow
} from "./skills-projection";

// The persistence half of the web skills DAO (`./skills`): durable row mappers, the lineage reads
// that seed a transient lifecycle store, the insert/upsert helpers and the receipt hash chain.
// Nothing here resolves a request client, a scope or a viewer, and nothing here authorizes: every
// function takes the client and the ResolvedScope of a governed action in `./skills` that has
// already cleared the write wall, and stamps that scope on every row it writes.

async function insertSkillUsage(client: SupabaseClient, scope: ResolvedScope, candidate: SkillCandidate) {
  const result = await client.from("skill_usage_records").upsert(
    {
      workspace_id: scope.workspaceId,
      project_id: scope.projectId ?? null,
      owner_id: scope.ownerId,
      scope: scope.projectId ? "project" : "global",
      skill_id: candidate.id,
      name: candidate.name,
      origin: candidate.origin,
      lifecycle_state: candidate.origin === "human" ? "pinned" : "active",
      agent_created: candidate.origin === "agent" || candidate.origin === "background-review",
      pinned: candidate.origin === "human",
      metadata: {
        status: candidate.status,
        triggerReason: candidate.triggerReason
      }
    },
    { onConflict: "workspace_id,skill_id" }
  );
  if (result.error) return { error: result.error.message };
  return { usage: candidate.id };
}

export async function updateSkillCandidate(
  client: SupabaseClient,
  scope: ResolvedScope,
  candidate: SkillCandidate,
  options: { expectedRevision: number; persistEvidence?: boolean }
) {
  if (!Number.isSafeInteger(options.expectedRevision) || options.expectedRevision < 0) {
    return { error: "Skill candidate row revision is unavailable.", status: 503 as const, errorOrigin: "backend" as const };
  }
  const result = await client
    .from("skill_candidates")
    .update({
      name: candidate.name,
      description: candidate.description,
      trigger_reason: candidate.triggerReason,
      status: candidate.status,
      // SKR-15: the governed body edit composes the hub's own trust verdict and a
      // `latestAgentSave` provenance record into `evidence`. Dropping the column from the update
      // payload discarded exactly the audit facts the scan was run to produce.
      //
      // Opt-in (review MINOR-6), because `mapCandidateRow` reads the column through
      // `jsonRecord(row.evidence)`, which yields `{}` for a jsonb array or scalar — so writing it
      // back unconditionally would let approve/archive/restore DESTROY a non-object evidence value
      // it never intended to touch. Only the path that actually composes evidence persists it.
      ...(options.persistEvidence ? { evidence: candidate.evidence ?? {} } : {}),
      metadata: candidate.metadata ?? {},
      draft_manifest: candidate.draftManifest ?? {},
      draft_content: candidate.draftContent ?? null,
      validation_result: candidate.validationResult ?? {},
      updated_at: candidate.updatedAt
    })
    .eq("workspace_id", scope.workspaceId)
    .eq("id", candidate.id)
    .eq("revision", options.expectedRevision)
    .select(
      "id, workspace_id, project_id, scope, session_id, actor_id, name, description, trigger_reason, status, origin, source_receipt_ids, evidence, metadata, draft_manifest, draft_content, embedding, duplicate_of, model_provider, model_name, draft_prompt_hash, validation_result, created_at, updated_at"
    )
    .single();
  const conflict = skillCandidateWriteConflict(result.error, Boolean(result.data));
  if (conflict) return conflict;
  if (result.error) return { error: result.error.message };
  const saved = mapCandidateRow(result.data as SkillCandidateDbRow);
  const usage = await insertSkillUsage(client, scope, saved);
  if ("error" in usage) return { error: usage.error };
  if (saved.status === "archived") {
    const usageUpdate = await client
      .from("skill_usage_records")
      .update({
        lifecycle_state: "archived",
        archived_at: saved.updatedAt,
        updated_at: saved.updatedAt,
        metadata: {
          status: saved.status,
          triggerReason: saved.triggerReason
        }
      })
      .eq("workspace_id", scope.workspaceId)
      .eq("skill_id", saved.id);
    if (usageUpdate.error) return { error: usageUpdate.error.message };
  }
  return { candidate: saved };
}

function synthesizeUsageForCandidate(scope: ResolvedScope, candidate: SkillCandidate, now: string): SkillUsageRecord {
  return {
    id: `usage_${candidate.id}`,
    workspaceId: scope.workspaceId,
    projectId: scope.projectId,
    scope: scope.projectId ? "project" : "global",
    skillId: candidate.id,
    name: candidate.name,
    origin: candidate.origin,
    lifecycleState: candidate.status === "archived" ? "archived" : "active",
    agentCreated: candidate.origin === "agent" || candidate.origin === "background-review" || candidate.origin === "gardener",
    pinned: candidate.origin === "human",
    viewCount: 0,
    useCount: 0,
    patchCount: 0,
    createdAt: candidate.createdAt,
    updatedAt: now
  };
}

async function readSkillUsageForAction(client: SupabaseClient, scope: ResolvedScope, candidate: SkillCandidate) {
  const result = await client
    .from("skill_usage_records")
    .select(
      "id, workspace_id, project_id, scope, skill_id, name, origin, lifecycle_state, agent_created, pinned, view_count, use_count, patch_count, last_viewed_at, last_used_at, last_patched_at, outcomes, last_outcome_at, archived_at, metadata, created_at, updated_at"
    )
    .eq("workspace_id", scope.workspaceId)
    .eq("skill_id", candidate.id)
    .maybeSingle();
  if (result.error) return { error: result.error.message };
  return {
    usage: result.data
      ? mapUsageRow(result.data as SkillUsageDbRow)
      : synthesizeUsageForCandidate(scope, candidate, new Date().toISOString())
  };
}

export function mapResourceVersionRow(row: Record<string, unknown>): ResourceVersionRecord {
  return {
    id: String(row.id),
    workspaceId: String(row.workspace_id),
    projectId: row.project_id ? String(row.project_id) : undefined,
    scope: row.scope === "global" ? "global" : "project",
    resourceKind: String(row.resource_kind) as ResourceVersionRecord["resourceKind"],
    resourceId: String(row.resource_id),
    resourceName: String(row.resource_name),
    version: Number(row.version ?? 1),
    operation: String(row.operation ?? "update") as ResourceVersionRecord["operation"],
    status: String(row.status ?? "active") as ResourceVersionRecord["status"],
    actorId: row.actor_id ? String(row.actor_id) : undefined,
    parentVersionId: row.parent_version_id ? String(row.parent_version_id) : undefined,
    sourceReceiptIds: uuidArray(Array.isArray(row.source_receipt_ids) ? row.source_receipt_ids.map(String) : undefined),
    contentHash: String(row.content_hash),
    previousContentHash: row.previous_content_hash ? String(row.previous_content_hash) : undefined,
    snapshot: typeof row.snapshot === "object" && row.snapshot ? row.snapshot as Record<string, unknown> : {},
    changeSummary: row.change_summary ? String(row.change_summary) : "",
    createdAt: String(row.created_at)
  };
}

function mapCheckpointRow(row: Record<string, unknown>): FeatureCheckpoint {
  return {
    id: String(row.id),
    workspaceId: String(row.workspace_id),
    projectId: row.project_id ? String(row.project_id) : undefined,
    scope: row.scope === "global" ? "global" : "project",
    name: String(row.name),
    description: row.description ? String(row.description) : undefined,
    actorId: row.actor_id ? String(row.actor_id) : undefined,
    status: String(row.status ?? "sealed") as FeatureCheckpoint["status"],
    resourceKinds: Array.isArray(row.resource_kinds) ? row.resource_kinds.map(String) as FeatureCheckpoint["resourceKinds"] : [],
    versionIds: uuidArray(Array.isArray(row.version_ids) ? row.version_ids.map(String) : undefined),
    sourceReceiptIds: uuidArray(Array.isArray(row.source_receipt_ids) ? row.source_receipt_ids.map(String) : undefined),
    checkpointHash: String(row.checkpoint_hash),
    previousCheckpointHash: row.previous_checkpoint_hash ? String(row.previous_checkpoint_hash) : undefined,
    createdAt: String(row.created_at)
  };
}

async function readSkillResourceVersions(client: SupabaseClient, scope: ResolvedScope, skillId: string) {
  // The WHOLE lineage of this one skill, not `global OR <viewer project>`: this dashboard inserts the
  // version number it computes, and resource_versions numbers a lineage per (workspace, kind, id)
  // under a unique key. Writers that stamp the caller's project (approve, lifecycle) leave rows
  // another project's filter cannot see; computing the next number without them collided on that
  // key after the candidate row had already been updated — a 503 for an edit that landed (review
  // F3). The rows only seed the transient store's parent resolution; nothing here returns them.
  const result = await client
    .from("resource_versions")
    .select(
      "id, workspace_id, project_id, scope, resource_kind, resource_id, resource_name, version, operation, status, actor_id, parent_version_id, source_receipt_ids, content_hash, previous_content_hash, snapshot, change_summary, created_at"
    )
    .eq("workspace_id", scope.workspaceId)
    .eq("resource_kind", "skill")
    .eq("resource_id", skillId)
    .order("version", { ascending: false })
    .limit(50);
  if (result.error) return { error: result.error.message };
  return { versions: ((result.data ?? []) as Record<string, unknown>[]).map(mapResourceVersionRow) };
}

async function readLatestCheckpoint(client: SupabaseClient, scope: ResolvedScope) {
  let query = client
    .from("checkpoints")
    .select(
      "id, workspace_id, project_id, scope, name, description, actor_id, status, resource_kinds, source_receipt_ids, checkpoint_hash, previous_checkpoint_hash, created_at"
    )
    .eq("workspace_id", scope.workspaceId);
  query = applyGlobalOrProjectScope(query, scope.projectId, { unscoped: "global-only" });
  const result = await query.order("created_at", { ascending: false }).limit(1);
  if (result.error) return { error: result.error.message };
  return { checkpoints: ((result.data ?? []) as Record<string, unknown>[]).map(mapCheckpointRow) };
}

export async function buildSkillLifecycleStore(
  client: SupabaseClient,
  scope: ResolvedScope,
  candidate: SkillCandidate,
  options: { access?: HubDataset } = {}
) {
  const usage = await readSkillUsageForAction(client, scope, candidate);
  if ("error" in usage) return { error: usage.error };
  const versions = await readSkillResourceVersions(client, scope, candidate.id);
  if ("error" in versions) return { error: versions.error };
  const checkpoints = await readLatestCheckpoint(client, scope);
  if ("error" in checkpoints) return { error: checkpoints.error };

  const dataset = buildTransientDataset({
    scope,
    candidates: [candidate],
    usage: [usage.usage]
  });
  dataset.resourceVersions = versions.versions;
  dataset.checkpoints = checkpoints.checkpoints;
  // A core write gate re-resolves the acting seat's role from the dataset it is handed
  // (`resolveActorAccess` reads actors/members/resourcePermissions). A transient skill dataset
  // carries none of those rows, so a governed body write would fail closed on a seat the web wall
  // had already cleared. Seed the SAME kernel identity facet the wall itself authorized against —
  // this only lets the gate see what it needs to re-check, it never widens the scope.
  if (options.access) {
    dataset.actors = options.access.actors;
    dataset.members = options.access.members;
    dataset.resourcePermissions = options.access.resourcePermissions;
  }
  const baseline = JSON.parse(JSON.stringify(dataset)) as HubDataset;
  return { store: new InMemoryHubStore(dataset, { clone: false }), baseline };
}

function recomputeReceiptForInsert(receipt: ToolCallReceipt, previousReceiptHash: string | undefined, sequence: number): ToolCallReceipt {
  const next = {
    ...receipt,
    previousReceiptHash,
    sequence
  };
  const { receiptHash: _receiptHash, ...hashable } = next;
  return {
    ...next,
    receiptHash: hashReceipt(hashable)
  };
}

export async function insertResourceVersion(client: SupabaseClient, scope: ResolvedScope, version: ResourceVersionRecord) {
  const result = await client.from("resource_versions").insert({
    id: version.id,
    workspace_id: scope.workspaceId,
    project_id: version.projectId ?? null,
    owner_id: scope.ownerId,
    scope: version.scope,
    resource_kind: version.resourceKind,
    resource_id: version.resourceId,
    resource_name: version.resourceName,
    version: version.version,
    operation: version.operation,
    status: version.status,
    actor_id: isUuid(version.actorId) ? version.actorId : null,
    parent_version_id: isUuid(version.parentVersionId) ? version.parentVersionId : null,
    source_receipt_ids: uuidArray(version.sourceReceiptIds),
    content_hash: version.contentHash,
    previous_content_hash: version.previousContentHash ?? null,
    snapshot: version.snapshot,
    change_summary: version.changeSummary,
    created_at: version.createdAt
  });
  if (result.error) return { error: result.error.message };
  return { version };
}

async function insertFeatureCheckpoint(client: SupabaseClient, scope: ResolvedScope, checkpoint: FeatureCheckpoint) {
  const result = await client.from("checkpoints").insert({
    id: checkpoint.id,
    workspace_id: scope.workspaceId,
    project_id: checkpoint.projectId ?? null,
    owner_id: scope.ownerId,
    scope: checkpoint.scope,
    name: checkpoint.name,
    description: checkpoint.description ?? null,
    actor_id: isUuid(checkpoint.actorId) ? checkpoint.actorId : null,
    status: checkpoint.status,
    resource_kinds: checkpoint.resourceKinds,
    source_receipt_ids: uuidArray(checkpoint.sourceReceiptIds),
    checkpoint_hash: checkpoint.checkpointHash,
    previous_checkpoint_hash: checkpoint.previousCheckpointHash ?? null,
    created_at: checkpoint.createdAt
  });
  if (result.error) return { error: result.error.message };
  const validVersionIds = checkpoint.versionIds.filter(isUuid);
  if (validVersionIds.length > 0) {
    const items = validVersionIds.map((versionId) => ({
      id: randomUUID(),
      workspace_id: scope.workspaceId,
      project_id: checkpoint.projectId ?? null,
      scope: checkpoint.scope,
      checkpoint_id: checkpoint.id,
      version_id: versionId
    }));
    const item = await client.from("checkpoint_items").upsert(items, { onConflict: "checkpoint_id,version_id" });
    if (item.error) return { error: item.error.message };
  }
  return { checkpoint };
}

async function insertSkillTombstone(client: SupabaseClient, scope: ResolvedScope, tombstone: SkillTombstone) {
  const result = await client.from("skill_tombstones").insert({
    id: tombstone.id,
    workspace_id: scope.workspaceId,
    project_id: tombstone.projectId ?? null,
    owner_id: scope.ownerId,
    scope: tombstone.scope,
    slug: tombstone.slug,
    canonical_key: tombstone.canonicalKey,
    archived_skill_id: tombstone.archivedSkillId,
    superseded_by_skill_id: tombstone.supersededBySkillId ?? null,
    body_sha: tombstone.bodySha ?? null,
    cause: tombstone.cause,
    reason: tombstone.reason,
    archived_at: tombstone.archivedAt,
    source_receipt_ids: uuidArray(tombstone.sourceReceiptIds),
    created_at: tombstone.createdAt
  });
  if (result.error) return { error: result.error.message };
  return { tombstone };
}

export async function upsertSkillUsageRecord(client: SupabaseClient, scope: ResolvedScope, usage: SkillUsageRecord) {
  const result = await client.from("skill_usage_records").upsert(
    {
      id: usage.id,
      workspace_id: scope.workspaceId,
      project_id: usage.projectId ?? null,
      owner_id: scope.ownerId,
      scope: usage.scope,
      skill_id: usage.skillId,
      name: usage.name,
      origin: usage.origin,
      lifecycle_state: usage.lifecycleState,
      agent_created: usage.agentCreated,
      pinned: usage.pinned,
      view_count: usage.viewCount,
      use_count: usage.useCount,
      patch_count: usage.patchCount,
      last_viewed_at: usage.lastViewedAt ?? null,
      last_used_at: usage.lastUsedAt ?? null,
      last_patched_at: usage.lastPatchedAt ?? null,
      outcomes: usage.outcomes ?? {},
      last_outcome_at: usage.lastOutcomeAt ?? null,
      archived_at: usage.archivedAt ?? null,
      metadata: usage.metadata ?? {},
      created_at: usage.createdAt,
      updated_at: usage.updatedAt
    },
    { onConflict: "workspace_id,skill_id" }
  );
  if (result.error) return { error: result.error.message };
  return { usage };
}

export async function persistSkillLifecycleSnapshot(
  client: SupabaseClient,
  scope: ResolvedScope,
  baseline: HubDataset,
  store: InMemoryHubStore
) {
  const snapshot = store.snapshot();
  const baselineReceiptIds = new Set(baseline.receipts.map((receipt) => receipt.id));
  const baselineVersionIds = new Set(baseline.resourceVersions.map((version) => version.id));
  const baselineCheckpointIds = new Set(baseline.checkpoints.map((checkpoint) => checkpoint.id));
  const baselineTombstoneIds = new Set(baseline.skillTombstones.map((tombstone) => tombstone.id));

  for (const receipt of snapshot.receipts.filter((item) => !baselineReceiptIds.has(item.id))) {
    const inserted = await insertForgeReceipt(client, scope, receipt);
    if ("error" in inserted) return { error: inserted.error };
  }
  for (const version of snapshot.resourceVersions.filter((item) => !baselineVersionIds.has(item.id))) {
    const inserted = await insertResourceVersion(client, scope, version);
    if ("error" in inserted) return { error: inserted.error };
  }
  for (const checkpoint of snapshot.checkpoints.filter((item) => !baselineCheckpointIds.has(item.id))) {
    const inserted = await insertFeatureCheckpoint(client, scope, checkpoint);
    if ("error" in inserted) return { error: inserted.error };
  }
  for (const tombstone of snapshot.skillTombstones.filter((item) => !baselineTombstoneIds.has(item.id))) {
    const inserted = await insertSkillTombstone(client, scope, tombstone);
    if ("error" in inserted) return { error: inserted.error };
  }
  return { snapshot };
}

export async function insertForgeReceipt(client: SupabaseClient, scope: ResolvedScope, receipt: ToolCallReceipt) {
  if (!isUuid(receipt.actorId)) return { error: "Skill Forge receipt actor is not a persisted agent identity." };
  const sessionId = isUuid(receipt.sessionId) ? receipt.sessionId : undefined;
  const approvalId = isUuid(receipt.approvalId) ? receipt.approvalId : undefined;

  for (let attempt = 0; attempt < 3; attempt += 1) {
    let ledgerQuery = client
      .from("tool_call_receipts")
      .select("receipt_hash, sequence")
      .eq("workspace_id", scope.workspaceId)
      .eq("actor_id", receipt.actorId)
      .order("sequence", { ascending: false })
      .limit(1);
    ledgerQuery = scope.projectId ? ledgerQuery.eq("project_id", scope.projectId) : ledgerQuery.is("project_id", null);
    ledgerQuery = sessionId ? ledgerQuery.eq("session_id", sessionId) : ledgerQuery.is("session_id", null);
    const prior = await ledgerQuery.maybeSingle();
    if (prior.error) return { error: prior.error.message };
    const priorRow = (prior.data ?? {}) as Record<string, unknown>;
    const sequence = Number(priorRow.sequence ?? 0) + 1;
    const sequenced = recomputeReceiptForInsert(
      { ...receipt, approvalId },
      priorRow.receipt_hash ? String(priorRow.receipt_hash) : undefined,
      sequence
    );
    const result = await client
      .from("tool_call_receipts")
      .insert({
        id: sequenced.id,
        workspace_id: scope.workspaceId,
        project_id: scope.projectId ?? null,
        owner_id: scope.ownerId,
        scope: scope.projectId ? "project" : "global",
        actor_id: sequenced.actorId,
        session_id: sessionId ?? null,
        approval_id: approvalId ?? null,
        tool_name: sequenced.toolName,
        risk: sequenced.riskLevel,
        input_hash: sequenced.inputHash,
        output_hash: sequenced.outputHash ?? null,
        status: sequenced.status,
        previous_receipt_hash: sequenced.previousReceiptHash ?? null,
        receipt_hash: sequenced.receiptHash,
        idempotency_key: sequenced.idempotencyKey ?? null,
        request_hash: sequenced.requestHash ?? null,
        sequence: sequenced.sequence ?? null,
        safe_summary: sequenced.safeSummary ?? null,
        metadata: sequenced.metadata ?? {},
        started_at: sequenced.startedAt,
        completed_at: sequenced.completedAt ?? null
      });
    if (!result.error) return { receipt: sequenced };
    if (!/duplicate|receipt chain|predecessor/i.test(result.error.message) || attempt === 2) {
      return { error: result.error.message };
    }
  }
  return { error: "Failed to insert sequenced Skill Forge receipt." };
}

export async function insertForgeReview(client: SupabaseClient, scope: ResolvedScope, evaluation: SkillForgeEvaluation) {
  const receipt = await insertForgeReceipt(client, scope, evaluation.receipt);
  if ("error" in receipt) return { error: receipt.error };

  const recommendationCluster = materializeSkillForgeRecommendationCluster(evaluation);
  if (recommendationCluster) {
    const clusterResult = await client.from("skill_forge_clusters").upsert({
      id: recommendationCluster.id,
      workspace_id: scope.workspaceId,
      project_id: scope.projectId ?? null,
      owner_id: scope.ownerId,
      scope: scope.projectId ? "project" : "global",
      workflow_fingerprint: recommendationCluster.workflowFingerprint,
      correction_hash: recommendationCluster.correctionHash ?? null,
      observation_ids: uuidArray(recommendationCluster.observationIds),
      observation_count: recommendationCluster.observationCount,
      session_count: recommendationCluster.sessionCount,
      actor_ids: uuidArray(recommendationCluster.actorIds),
      signal_kinds: recommendationCluster.signalKinds,
      centroid_embedding: vectorValue(recommendationCluster.centroidEmbedding),
      recommended_action: recommendationCluster.recommendedAction,
      recommended_skill_id: isUuid(recommendationCluster.recommendedSkillId) ? recommendationCluster.recommendedSkillId : null,
      confidence: recommendationCluster.confidence,
      metadata: recommendationCluster.metadata ?? {},
      created_at: recommendationCluster.createdAt,
      updated_at: recommendationCluster.updatedAt
    }, { onConflict: "id" });
    if (clusterResult.error) return { error: clusterResult.error.message };
  }

  const reviewId = randomUUID();
  const reviewResult = await client
    .from("skill_forge_reviews")
    .insert({
      id: reviewId,
      workspace_id: scope.workspaceId,
      project_id: scope.projectId ?? null,
      owner_id: scope.ownerId,
      scope: scope.projectId ? "project" : "global",
      session_id: isUuid(evaluation.receipt.sessionId) ? evaluation.receipt.sessionId : null,
      actor_id: isUuid(evaluation.actorId) ? evaluation.actorId : null,
      surface: evaluation.surface,
      task: evaluation.task ?? null,
      action: evaluation.decision.action,
      target_skill_id: isUuid(evaluation.decision.targetSkillId) ? evaluation.decision.targetSkillId : null,
      candidate_id: null,
      confidence: evaluation.decision.confidence,
      rationale: evaluation.decision.rationale,
      no_skill_reason: evaluation.decision.noSkillReason ?? null,
      source_receipt_ids: uuidArray(evaluation.decision.sourceReceiptIds),
      signals: evaluation.decision.signals,
      support_files: evaluation.decision.supportFiles,
      evidence: evaluation.decision.evidence,
      validation: evaluation.recommendation ?? {}
    })
    .select("id")
    .single();
  if (reviewResult.error) return { error: reviewResult.error.message };

  return {
    reviewId: String((reviewResult.data as { id: string }).id)
  };
}

export async function insertSkillForgeFeedback(client: SupabaseClient, scope: ResolvedScope, feedback: SkillForgeFeedback) {
  const result = await client.from("skill_forge_feedback").insert({
    id: feedback.id,
    workspace_id: scope.workspaceId,
    project_id: scope.projectId ?? null,
    owner_id: scope.ownerId,
    scope: scope.projectId ? "project" : "global",
    cluster_id: isUuid(feedback.clusterId) ? feedback.clusterId : null,
    candidate_id: isUuid(feedback.candidateId) ? feedback.candidateId : null,
    signal_kind: feedback.signalKind,
    verdict: feedback.verdict,
    old_weight: feedback.oldWeight,
    new_weight: feedback.newWeight,
    merge_threshold: feedback.mergeThreshold,
    reason_code: feedback.reasonCode ?? null,
    metadata: feedback.metadata ?? {},
    created_at: feedback.createdAt
  });
  if (result.error) return { error: result.error.message };
  return { feedback };
}
