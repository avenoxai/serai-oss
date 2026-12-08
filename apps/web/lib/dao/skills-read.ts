import type { SupabaseClient } from "@supabase/supabase-js";
import {
  canonicalReceiptTimestamp,
  type AdoptionHookEventRow,
  type AdoptionNoSkillCloseoutRow,
  type ResourceVersionRecord,
  type SkillAttributionEvent,
  type SkillOutcomeEvent,
  type ToolCallReceipt
} from "@serai/core";
import { applyGlobalOrProjectScope } from "./scope-kit";
import { mapResourceVersionRow } from "./skills-persistence";
import {
  mapCandidateRow,
  mapClusterRow,
  mapFeedbackRow,
  mapImprovementRow,
  mapUsageRow,
  SKILL_ADOPTION_ATTRIBUTION_ROW_LIMIT,
  SKILL_ADOPTION_EVENT_ROW_LIMIT,
  type ResolvedScope,
  type SkillCandidateDbRow,
  type SkillForgeClusterDbRow,
  type SkillForgeFeedbackDbRow,
  type SkillForgeReviewDbRow,
  type SkillGardenerRunReceiptDbRow,
  type SkillGardenerWorkflowTaskDbRow,
  type SkillImprovementDbRow,
  type SkillResourceMarking,
  type SkillSupportFileDbRow,
  type SkillUsageDbRow
} from "./skills-projection";

// The read half of the web skills DAO (`./skills`): the dashboard record read and the narrow
// live-name read the rename guard uses. Nothing here resolves a request client, a scope or a
// viewer. Every function takes the client and the ResolvedScope of a caller in `./skills` that has
// already cleared its wall, and filters by that scope's workspace on every tenant table it
// touches.

function applySkillProjectScope<T extends { or(filter: string): T; eq(column: string, value: string): T }>(
  query: T,
  projectId?: string
): T {
  return applyGlobalOrProjectScope(query, projectId, { unscoped: "all" });
}

function isMissingTableError(error: { code?: unknown; message?: unknown }): boolean {
  const code = String(error.code ?? "");
  const message = typeof error.message === "string" ? error.message : "";
  return code === "42P01" ||
    code === "PGRST205" ||
    /relation .* does not exist/i.test(message) ||
    /could not find .*table/i.test(message) ||
    (/schema cache/i.test(message) && /skill_attribution_events/i.test(message));
}

// Bound Skill Forge dashboard list reads to generous-but-finite windows so the
// append-only tables are never fetched unbounded, and exclude heavy columns the
// dashboard never renders (embedding vector(1536), draft_manifest/draft_content
// blobs, centroid_embedding). Server-side pagination is the real fix past these caps.
export const SKILL_DASHBOARD_ROW_LIMIT = 500;
const SKILL_IMPROVEMENT_INBOX_LIMIT = 200;
const SKILL_IMPROVEMENT_COLUMNS =
  "id, workspace_id, project_id, scope, skill_id, cluster_id, cluster_revision, recommended_action, skill_name, sources, verdict, status, resolved_by, dismiss_reason, created_at, updated_at";

export async function readSkillRecords(client: SupabaseClient, scope: ResolvedScope) {
  let candidatesQuery = client
    .from("skill_candidates")
    .select(
      "id, workspace_id, project_id, scope, session_id, actor_id, name, description, trigger_reason, status, origin, source_receipt_ids, evidence, metadata, duplicate_of, model_provider, model_name, draft_prompt_hash, validation_result, created_at, updated_at"
    )
    .eq("workspace_id", scope.workspaceId);
  candidatesQuery = applyGlobalOrProjectScope(candidatesQuery, scope.projectId, { unscoped: "global-only" });
  const candidatesPromise = candidatesQuery.order("updated_at", { ascending: false }).limit(SKILL_DASHBOARD_ROW_LIMIT);

  let usageQuery = client
    .from("skill_usage_records")
    .select(
      "id, workspace_id, project_id, scope, skill_id, name, origin, lifecycle_state, agent_created, pinned, view_count, use_count, patch_count, last_viewed_at, last_used_at, last_patched_at, outcomes, last_outcome_at, archived_at, metadata, created_at, updated_at"
    )
    .eq("workspace_id", scope.workspaceId);
  usageQuery = applyGlobalOrProjectScope(usageQuery, scope.projectId, { unscoped: "global-only" });
  const usagePromise = usageQuery.order("updated_at", { ascending: false }).limit(SKILL_DASHBOARD_ROW_LIMIT);

  let reviewsQuery = client
    .from("skill_forge_reviews")
    .select(
      "id, action, target_skill_id, candidate_id, confidence, rationale, no_skill_reason, source_receipt_ids, signals, support_files, evidence, validation, created_at"
    )
    .eq("workspace_id", scope.workspaceId);
  reviewsQuery = applyGlobalOrProjectScope(reviewsQuery, scope.projectId, { unscoped: "global-only" });
  const reviewsPromise = reviewsQuery.order("created_at", { ascending: false }).limit(SKILL_DASHBOARD_ROW_LIMIT);

  let clustersQuery = client
    .from("skill_forge_clusters")
    .select(
      "id, workspace_id, project_id, scope, workflow_fingerprint, correction_hash, observation_ids, observation_count, session_count, actor_ids, signal_kinds, recommended_action, recommended_skill_id, confidence, metadata, created_at, updated_at"
    )
    .eq("workspace_id", scope.workspaceId);
  clustersQuery = applyGlobalOrProjectScope(clustersQuery, scope.projectId, { unscoped: "global-only" });
  const clustersPromise = clustersQuery.order("updated_at", { ascending: false }).limit(SKILL_DASHBOARD_ROW_LIMIT);

  let feedbackQuery = client
    .from("skill_forge_feedback")
    .select(
      "id, workspace_id, project_id, scope, cluster_id, candidate_id, signal_kind, verdict, old_weight, new_weight, merge_threshold, reason_code, created_at, metadata"
    )
    .eq("workspace_id", scope.workspaceId);
  feedbackQuery = applyGlobalOrProjectScope(feedbackQuery, scope.projectId, { unscoped: "global-only" });
  const feedbackPromise = feedbackQuery.order("created_at", { ascending: false }).limit(SKILL_DASHBOARD_ROW_LIMIT);

  const workspacePromise = client
    .from("workspaces")
    .select("settings")
    .eq("id", scope.workspaceId)
    .maybeSingle();

  let gardenerReceiptQuery = client
    .from("tool_call_receipts")
    .select("id, tool_name, status, metadata, started_at, completed_at")
    .eq("workspace_id", scope.workspaceId)
    .eq("tool_name", "hub_gardener_run");
  gardenerReceiptQuery = scope.projectId ? gardenerReceiptQuery.eq("project_id", scope.projectId) : gardenerReceiptQuery.is("project_id", null);
  const gardenerReceiptPromise = gardenerReceiptQuery.order("started_at", { ascending: false }).limit(1);

  let gardenerTasksQuery = client
    .from("workflow_tasks")
    .select("id, status, title, source_receipt_ids, metadata, updated_at")
    .eq("workspace_id", scope.workspaceId);
  gardenerTasksQuery = scope.projectId ? gardenerTasksQuery.eq("project_id", scope.projectId) : gardenerTasksQuery.is("project_id", null);
  const gardenerTasksPromise = gardenerTasksQuery.order("updated_at", { ascending: false }).limit(100);

  let improvementsQuery = client
    .from("skill_improvements")
    .select(SKILL_IMPROVEMENT_COLUMNS)
    .eq("workspace_id", scope.workspaceId);
  improvementsQuery = applyGlobalOrProjectScope(improvementsQuery, scope.projectId, { unscoped: "global-only" });
  const improvementsPromise = improvementsQuery.order("updated_at", { ascending: false }).limit(SKILL_IMPROVEMENT_INBOX_LIMIT);

  let actionableImprovementsQuery = client
    .from("skill_improvements")
    .select(SKILL_IMPROVEMENT_COLUMNS)
    .eq("workspace_id", scope.workspaceId)
    .in("status", ["open", "in-progress"]);
  actionableImprovementsQuery = applyGlobalOrProjectScope(actionableImprovementsQuery, scope.projectId, { unscoped: "global-only" });
  const actionableImprovementsPromise = actionableImprovementsQuery.order("updated_at", { ascending: false }).limit(SKILL_DASHBOARD_ROW_LIMIT);

  // These reads share only the resolved scope. Start them together so dashboard latency is
  // bounded by the slowest base read rather than the sum of ten network round trips. Candidate-
  // dependent overlays remain below, after this phase has supplied the candidate ids they need.
  const [
    candidatesResult,
    usageResult,
    reviewsResult,
    clustersResult,
    feedbackResult,
    workspaceResult,
    gardenerReceiptResult,
    gardenerTasksResult,
    improvementsResult,
    actionableImprovementsResult
  ] = await Promise.all([
    candidatesPromise,
    usagePromise,
    reviewsPromise,
    clustersPromise,
    feedbackPromise,
    workspacePromise,
    gardenerReceiptPromise,
    gardenerTasksPromise,
    improvementsPromise,
    actionableImprovementsPromise
  ]);

  for (const result of [
    candidatesResult,
    usageResult,
    reviewsResult,
    clustersResult,
    feedbackResult,
    workspaceResult,
    gardenerReceiptResult,
    gardenerTasksResult,
    improvementsResult,
    actionableImprovementsResult
  ]) {
    if (result.error) return { error: result.error.message };
  }
  const candidates = ((candidatesResult.data ?? []) as SkillCandidateDbRow[]).map(mapCandidateRow);
  const usage = ((usageResult.data ?? []) as SkillUsageDbRow[]).map(mapUsageRow);
  const workspaceSettings = workspaceResult.data && typeof workspaceResult.data === "object"
    ? (workspaceResult.data as { settings?: Record<string, unknown> | null }).settings ?? {}
    : {};
  const improvementsById = new Map<string, SkillImprovementDbRow>();
  for (const row of [
    ...((improvementsResult.data ?? []) as SkillImprovementDbRow[]),
    ...((actionableImprovementsResult.data ?? []) as SkillImprovementDbRow[])
  ]) {
    improvementsById.set(row.id, row);
  }

  const candidateIds = candidates.map((candidate) => candidate.id);
  let supportFiles: SkillSupportFileDbRow[] = [];
  if (candidateIds.length) {
    const supportQuery = client
      .from("skill_support_files")
      .select("candidate_id, path")
      .eq("workspace_id", scope.workspaceId)
      .in("candidate_id", candidateIds);
    const supportResult = await applySkillProjectScope(supportQuery, scope.projectId);
    if (supportResult.error) return { error: supportResult.error.message };
    supportFiles = (supportResult.data ?? []) as SkillSupportFileDbRow[];
  }

  // D9 adoption evidence: attribution ledger (offers/loads/applications/verified outcomes), hook
  // events (fallback offers + loads), legacy outcome events, and explicit no-skill closeout receipts.
  // Column-narrowed, scope-filtered, newest-first, capped — the readout's windowCoverage reports the
  // cap so a clipped window is legible, never silent.
  let adoptionHookEventsQuery = client
    .from("hook_events")
    .select("id, workspace_id, project_id, scope, actor_id, surface, session_id, event_name, created_at, metadata")
    .eq("workspace_id", scope.workspaceId);
  adoptionHookEventsQuery = applyGlobalOrProjectScope(adoptionHookEventsQuery, scope.projectId, { unscoped: "global-only" });
  const adoptionHookEventsResult = await adoptionHookEventsQuery
    .order("created_at", { ascending: false })
    .limit(SKILL_ADOPTION_EVENT_ROW_LIMIT);
  if (adoptionHookEventsResult.error) return { error: adoptionHookEventsResult.error.message };
  const adoptionHookEvents: AdoptionHookEventRow[] = ((adoptionHookEventsResult.data ?? []) as Array<{
    id: string;
    workspace_id: string;
    project_id: string | null;
    actor_id: string;
    surface: string;
    session_id: string | null;
    event_name: string;
    created_at: string;
    metadata: unknown;
  }>).map((row) => ({
    id: row.id,
    workspaceId: row.workspace_id,
    projectId: row.project_id ?? undefined,
    actorId: row.actor_id,
    surface: row.surface,
    sessionId: row.session_id ?? undefined,
    eventName: row.event_name,
    createdAt: row.created_at,
    metadata: row.metadata && typeof row.metadata === "object" && !Array.isArray(row.metadata)
      ? (row.metadata as Record<string, unknown>)
      : undefined
  }));

  let outcomeEventsQuery = client
    .from("skill_outcome_events")
    .select("id, workspace_id, project_id, scope, skill_id, outcome, recorded_at, session_id, inferred, created_at")
    .eq("workspace_id", scope.workspaceId);
  outcomeEventsQuery = applyGlobalOrProjectScope(outcomeEventsQuery, scope.projectId, { unscoped: "global-only" });
  const outcomeEventsResult = await outcomeEventsQuery
    .order("recorded_at", { ascending: false })
    .limit(SKILL_ADOPTION_EVENT_ROW_LIMIT);
  if (outcomeEventsResult.error) return { error: outcomeEventsResult.error.message };
  const outcomeEvents = ((outcomeEventsResult.data ?? []) as Array<{
    id: string;
    workspace_id: string;
    project_id: string | null;
    scope: string;
    skill_id: string;
    outcome: string;
    recorded_at: string;
    session_id: string | null;
    inferred: boolean | null;
    created_at: string;
  }>).map((row) => ({
    id: row.id,
    workspaceId: row.workspace_id,
    projectId: row.project_id ?? undefined,
    scope: row.scope,
    skillId: row.skill_id,
    outcome: row.outcome,
    recordedAt: row.recorded_at,
    sessionId: row.session_id ?? undefined,
    inferred: row.inferred === true,
    createdAt: row.created_at
  })) as SkillOutcomeEvent[];


  let attributionEventsQuery = client
    .from("skill_attribution_events")
    .select("id, workspace_id, project_id, scope, skill_id, event_kind, evidence_class, source_kind, polarity, confidence, receipt_ids, session_id, run_id, context_snapshot_id, context_render_id, source_event_id, source_hash, metadata, occurred_at, created_at")
    .eq("workspace_id", scope.workspaceId);
  attributionEventsQuery = applyGlobalOrProjectScope(attributionEventsQuery, scope.projectId, { unscoped: "global-only" });
  const attributionEventsResult = await attributionEventsQuery
    .order("occurred_at", { ascending: false })
    .limit(SKILL_ADOPTION_ATTRIBUTION_ROW_LIMIT);
  let skillAttributionEvents: SkillAttributionEvent[] = [];
  if (attributionEventsResult.error) {
    if (!isMissingTableError(attributionEventsResult.error)) return { error: attributionEventsResult.error.message };
  } else {
    skillAttributionEvents = ((attributionEventsResult.data ?? []) as Array<{
      id: string;
      workspace_id: string;
      project_id: string | null;
      scope: string;
      skill_id: string;
      event_kind: string;
      evidence_class: string;
      source_kind: string;
      polarity: string;
      confidence: number | string | null;
      receipt_ids: unknown;
      session_id: string | null;
      run_id: string | null;
      context_snapshot_id: string | null;
      context_render_id: string | null;
      source_event_id: string | null;
      source_hash: string;
      metadata: unknown;
      occurred_at: string;
      created_at: string;
    }>).map((row) => ({
      id: row.id,
      workspaceId: row.workspace_id,
      projectId: row.project_id ?? undefined,
      scope: row.scope as SkillAttributionEvent["scope"],
      skillId: row.skill_id,
      eventKind: row.event_kind as SkillAttributionEvent["eventKind"],
      evidenceClass: row.evidence_class as SkillAttributionEvent["evidenceClass"],
      sourceKind: row.source_kind as SkillAttributionEvent["sourceKind"],
      polarity: row.polarity as SkillAttributionEvent["polarity"],
      confidence: Number.isFinite(Number(row.confidence)) ? Number(row.confidence) : 1,
      receiptIds: Array.isArray(row.receipt_ids) ? row.receipt_ids.map((item) => String(item)).filter(Boolean) : [],
      sessionId: row.session_id ?? undefined,
      runId: row.run_id ?? undefined,
      contextSnapshotId: row.context_snapshot_id ?? undefined,
      contextRenderId: row.context_render_id ?? undefined,
      sourceEventId: row.source_event_id ?? undefined,
      sourceHash: row.source_hash,
      metadata: row.metadata && typeof row.metadata === "object" && !Array.isArray(row.metadata)
        ? row.metadata as Record<string, unknown>
        : undefined,
      occurredAt: row.occurred_at,
      createdAt: row.created_at
    }));
  }
  const applicationReceiptIds = [...new Set(
    skillAttributionEvents
      .filter((event) => event.eventKind === "application" && event.sourceKind === "tool_receipt")
      .flatMap((event) => event.receiptIds)
  )];
  const applicationReceipts: ToolCallReceipt[] = [];
  for (let offset = 0; offset < applicationReceiptIds.length; offset += 200) {
    const ids = applicationReceiptIds.slice(offset, offset + 200);
    const result = await client
      .from("tool_call_receipts")
      .select("id, workspace_id, project_id, actor_id, session_id, tool_name, risk, input_hash, status, started_at, completed_at")
      .eq("workspace_id", scope.workspaceId)
      .in("id", ids);
    if (result.error) return { error: result.error.message };
    applicationReceipts.push(...((result.data ?? []) as Array<{
      id: string;
      workspace_id: string;
      project_id: string | null;
      actor_id: string;
      session_id: string | null;
      tool_name: string;
      risk: string;
      input_hash: string;
      status: string;
      started_at: string;
      completed_at: string | null;
    }>).map((row) => ({
      id: row.id,
      workspaceId: row.workspace_id,
      projectId: row.project_id ?? undefined,
      actorId: row.actor_id,
      sessionId: row.session_id ?? undefined,
      toolName: row.tool_name,
      riskLevel: row.risk as ToolCallReceipt["riskLevel"],
      inputHash: row.input_hash,
      status: row.status as ToolCallReceipt["status"],
      // PostgREST hands back a `timestamptz` as `…+00:00`; the receipt hash was taken over the
      // canonical ISO-Z spelling, so hydrate canonically or recomputeReceiptForInsert (skills-persistence.ts) signs
      // a chain the durable ledger cannot verify.
      startedAt: canonicalReceiptTimestamp(row.started_at),
      completedAt: canonicalReceiptTimestamp(row.completed_at ?? undefined)
    })));
  }
  let noSkillReceiptsQuery = client
    .from("tool_call_receipts")
    .select("actor_id, session_id, metadata, started_at")
    .eq("workspace_id", scope.workspaceId)
    .eq("tool_name", "hub_evaluate_skill_forge");
  noSkillReceiptsQuery = scope.projectId
    ? noSkillReceiptsQuery.eq("project_id", scope.projectId)
    : noSkillReceiptsQuery.is("project_id", null);
  const noSkillReceiptsResult = await noSkillReceiptsQuery
    .order("started_at", { ascending: false })
    .limit(SKILL_ADOPTION_EVENT_ROW_LIMIT);
  if (noSkillReceiptsResult.error) return { error: noSkillReceiptsResult.error.message };
  const noSkillCloseouts: AdoptionNoSkillCloseoutRow[] = ((noSkillReceiptsResult.data ?? []) as Array<{
    actor_id: string;
    session_id: string | null;
    metadata: unknown;
    started_at: string;
  }>)
    .filter((row) => {
      const metadata = row.metadata && typeof row.metadata === "object" && !Array.isArray(row.metadata)
        ? (row.metadata as Record<string, unknown>)
        : undefined;
      return Boolean(metadata?.noSkillReason);
    })
    .map((row) => ({
      actorId: row.actor_id,
      sessionId: row.session_id ?? undefined,
      createdAt: row.started_at
    }));

  // D6: the sharing audience for each skill lives in resource_scope_bindings. Best-effort — audience
  // is a catalog-legibility overlay, so an RLS denial or transient error here must NOT fail the whole
  // dashboard (the projection falls back to the legacy scope for any unmarked/unreadable skill).
  let resourceMarkings: SkillResourceMarking[] = [];
  if (candidateIds.length) {
    const markingResult = await client
      .from("resource_scope_bindings")
      .select("resource_id, audience")
      .eq("workspace_id", scope.workspaceId)
      .eq("resource_kind", "skill")
      .in("resource_id", candidateIds);
    if (!markingResult.error) {
      resourceMarkings = (markingResult.data ?? []) as SkillResourceMarking[];
    }
  }

  // S6 reuse-after-change needs an explicit content-change ledger: `computeSkillAdoption` refuses
  // to guess an edit from `candidate.updatedAt`, so without these rows the readout is permanently
  // `insufficient-data` on this surface. Newest-first and row-capped like every other adoption
  // feed; the window filter inside the readout discards anything older than the requested window.
  // Best-effort for the same reason as the audience overlay above — an RLS denial degrades the
  // one section to insufficient-data rather than failing the whole dashboard.
  let skillResourceVersions: ResourceVersionRecord[] = [];
  {
    let versionsQuery = client
      .from("resource_versions")
      .select("workspace_id, project_id, scope, resource_kind, resource_id, created_at")
      .eq("workspace_id", scope.workspaceId)
      .eq("resource_kind", "skill");
    versionsQuery = applyGlobalOrProjectScope(versionsQuery, scope.projectId, { unscoped: "global-only" });
    const versionsResult = await versionsQuery
      .order("created_at", { ascending: false })
      .limit(SKILL_ADOPTION_EVENT_ROW_LIMIT);
    if (!versionsResult.error) {
      skillResourceVersions = ((versionsResult.data ?? []) as Record<string, unknown>[]).map(mapResourceVersionRow);
    }
  }

  // Alignment preserves raw cluster/improvement evidence only for an agent identity owned by
  // the verified viewing seat. Failure is non-fatal and fails closed to the project-safe view.
  let viewerActorIds: string[] = [];
  if (scope.viewerOwnerId) {
    const viewerActorsResult = await client
      .from("agent_identities")
      .select("id")
      .eq("workspace_id", scope.workspaceId)
      .eq("owner_id", scope.viewerOwnerId)
      .limit(SKILL_DASHBOARD_ROW_LIMIT);
    if (!viewerActorsResult.error) {
      viewerActorIds = ((viewerActorsResult.data ?? []) as Array<{ id?: string }>)
        .map((row) => row.id)
        .filter((id): id is string => Boolean(id));
    }
  }

  return {
    candidates,
    usage,
    reviews: (reviewsResult.data ?? []) as SkillForgeReviewDbRow[],
    clusters: ((clustersResult.data ?? []) as SkillForgeClusterDbRow[]).map(mapClusterRow),
    feedback: ((feedbackResult.data ?? []) as SkillForgeFeedbackDbRow[]).map(mapFeedbackRow),
    skillImprovements: [...improvementsById.values()].map(mapImprovementRow),
    workspaceSettings,
    gardenerRunReceipts: (gardenerReceiptResult.data ?? []) as SkillGardenerRunReceiptDbRow[],
    gardenerWorkflowTasks: (gardenerTasksResult.data ?? []) as SkillGardenerWorkflowTaskDbRow[],
    supportFiles,
    resourceMarkings,
    skillAttributionEvents,
    applicationReceipts,
    adoptionHookEvents,
    outcomeEvents,
    noSkillCloseouts,
    skillResourceVersions,
    viewerActorIds
  };
}

export type SkillRecordSet = Exclude<Awaited<ReturnType<typeof readSkillRecords>>, { error: string }>;

/**
 * Identity + name for every LIVE candidate in scope, newest first, bounded by the dashboard row
 * cap. Deliberately narrow: the slug-collision check needs nothing else, and the two heavy columns
 * (`embedding`, `draft_content`) must not be pulled for it.
 *
 * S6-F1(b): the liveness predicate runs in the DATABASE, not in JS after the fetch. The read is
 * window-bounded, so a predicate applied after `.limit()` lets archived/deprecated rows spend the
 * whole window — a workspace whose newest `SKILL_DASHBOARD_ROW_LIMIT` rows are dead would then
 * report "no live skill owns this slug" for a live one that does, and the caller would mint a
 * second live candidate on that slug. The filter is the same one `saveSkillBody` applies when it
 * resolves a slug (`skill-save.ts` skips archived/deprecated), so the two agree on what "taken"
 * means, and `packages/core/src/supabase/repositories/skills.ts` already spells it this way.
 */
export async function readScopedLiveSkillNames(client: SupabaseClient, scope: ResolvedScope) {
  let query = client
    .from("skill_candidates")
    .select("id, name, status")
    .eq("workspace_id", scope.workspaceId)
    .not("status", "in", "(archived,deprecated)");
  query = applyGlobalOrProjectScope(query, scope.projectId, { unscoped: "global-only" });
  const result = await query.order("updated_at", { ascending: false }).limit(SKILL_DASHBOARD_ROW_LIMIT);
  if (result.error) return { error: result.error.message };
  return {
    rows: ((result.data ?? []) as Record<string, unknown>[]).map((row) => ({
      id: String(row.id ?? ""),
      name: String(row.name ?? ""),
      status: String(row.status ?? "")
    }))
  };
}
