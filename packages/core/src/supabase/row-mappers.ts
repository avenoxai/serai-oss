// Relocated to ../ids.ts (pure string helpers, no database). Re-exported here so the ~45
// Supabase repositories that already import them from this module stay unchanged.
import { deterministicUuid, isUuid } from "../ids.js";
export { deterministicUuid, isUuid } from "../ids.js";
import type {
  BenchExperimentEventRecord,
  BenchTraceDecisionKind,
  BenchTraceRecord
} from "../bench-trace/index.js";
import type { LatencySpanRecord } from "../latency/index.js";
import { assertLatencyTimestamp } from "../latency/timestamp.js";
import type { PolicyBundleRecord, PolicyRuleRecord } from "../policy-authoring.js";
import type {
  AgentEnrollment,
  AgentEnrollmentStatus,
  ResourceScope,
  RetrievalReceipt,
  SkillCandidate,
  SkillUsageRecord,
  UUID,
  WarRoomEvent
} from "../types.js";
import type { WorkspaceTuningOverrideRecord } from "../tuning/types.js";
// Types for the hydration row mappers relocated from supabase-store.ts (refresh extraction).
import type {
  AcpCapabilitySnapshot,
  AcpSession,
  AgentSurface,
  CoachSuppression,
  ScratchpadNote,
  ScratchpadNoteOccurrence,
  ToolTrustPreset,
  WorkspaceSetupStep
} from "../types.js";

export type DbRecord = Record<string, unknown>;

export type SupabaseResult<T> = { data: T | null; error: { message: string } | null };

export interface ScopeRefs {
  workspaceId: UUID;
  projectId?: UUID;
  ownerId: UUID;
}

export interface ActorRefs extends ScopeRefs {
  actorId: UUID;
}

// Deep-clone a single row with the SAME JSON semantics cloneDataset uses, without
// serializing the entire HubDataset. Used on the hot run/run-event append path
// where only one row needs an immutable snapshot.
export function cloneRow<T>(row: T): T {
  if (row === undefined) return undefined as unknown as T;
  return JSON.parse(JSON.stringify(row)) as T;
}

export function chunkArray<T>(items: T[], size: number): T[][] {
  if (!Number.isFinite(size) || size <= 0) return [items];
  const batches: T[][] = [];
  for (let i = 0; i < items.length; i += size) batches.push(items.slice(i, i + size));
  return batches;
}

export function uniqueBenchRecords<T extends { id: string }>(records: readonly T[]): T[] {
  const seen = new Set<string>();
  const unique: T[] = [];
  for (const record of records) {
    if (seen.has(record.id)) continue;
    seen.add(record.id);
    unique.push(record);
  }
  return unique;
}

export function benchTraceLimit(limit: number | undefined): number {
  if (limit === undefined) return 200;
  if (!Number.isFinite(limit)) return 200;
  return Math.min(1000, Math.max(0, Math.floor(limit)));
}

// Build the war_room_events insert row WITHOUT a `sequence` column. The Postgres
// sequence default (nextval('war_room_event_sequence')) is the sole authority for
// ordering (LG4): omitting the column is what lets concurrent web/mcp/cli writers
// avoid colliding on an app-computed max+1. The caller reads the assigned value back
// and reconciles it onto the in-memory event. Exported so the omission can be unit
// tested without a live database.
export function buildWarRoomEventRow(
  event: WarRoomEvent,
  resolveAlias: (value: UUID) => UUID,
  resolveLiveItemAlias: (value: UUID) => UUID | undefined = resolveAlias
): DbRecord {
  const sessionId = event.sessionId ? resolveAlias(event.sessionId) : undefined;
  const actorId = event.actorId ? resolveAlias(event.actorId) : undefined;
  const liveItemId = event.liveItemId ? resolveLiveItemAlias(event.liveItemId) : undefined;
  const approvalId = event.approvalId ? resolveAlias(event.approvalId) : undefined;
  const receiptId = event.receiptId ? resolveAlias(event.receiptId) : undefined;
  const handoffId = event.handoffId ? resolveAlias(event.handoffId) : undefined;

  return {
    id: isUuid(event.id) ? event.id : deterministicUuid(`war-room-event:${event.id}`),
    // sequence intentionally omitted; assigned by the DB sequence default.
    workspace_id: resolveAlias(event.workspaceId),
    project_id: resolveAlias(event.projectId),
    session_id: sessionId && isUuid(sessionId) ? sessionId : null,
    actor_id: actorId && isUuid(actorId) ? actorId : null,
    seat_owner_id: event.seatOwnerId && isUuid(event.seatOwnerId) ? event.seatOwnerId : null,
    seat_profile_id: event.seatProfileId && isUuid(event.seatProfileId) ? event.seatProfileId : null,
    surface: event.surface,
    event_type: event.eventType,
    live_item_id: liveItemId && isUuid(liveItemId) ? liveItemId : null,
    risk: event.risk ?? null,
    sensitivity: event.sensitivity,
    safe_title: event.safeTitle,
    safe_payload: event.safePayload ?? {},
    payload_ref: event.payloadRef && isUuid(event.payloadRef) ? event.payloadRef : null,
    approval_id: approvalId && isUuid(approvalId) ? approvalId : null,
    receipt_id: receiptId && isUuid(receiptId) ? receiptId : null,
    handoff_id: handoffId && isUuid(handoffId) ? handoffId : null,
    idempotency_key: event.idempotencyKey ?? null,
    occurred_at: event.occurredAt,
    archived_at: event.archivedAt ?? null
  };
}

export function buildBenchTraceRow(record: BenchTraceRecord, resolveAlias: (value: UUID) => UUID = (value) => value): DbRecord {
  return {
    id: isUuid(record.id) ? record.id : deterministicUuid(`bench-trace:${record.id}`),
    at: record.at,
    workspace_id: resolveAlias(record.workspaceId),
    project_id: record.projectId ? resolveAlias(record.projectId) : null,
    actor_id: record.actorId ? resolveAlias(record.actorId) : null,
    surface: record.surface ?? null,
    session_ref: record.sessionRef ?? null,
    decision_kind: record.decisionKind,
    tuning_version: record.tuningVersion,
    code_version: record.codeVersion,
    inputs_ref: record.inputsRef,
    payload: record.payload,
    timing_ms: record.timingMs
  };
}

export function mapBenchTraceRow(row: DbRecord): BenchTraceRecord {
  return {
    id: String(row.id),
    at: String(row.at),
    workspaceId: String(row.workspace_id),
    ...(row.project_id ? { projectId: String(row.project_id) } : {}),
    ...(row.actor_id ? { actorId: String(row.actor_id) } : {}),
    ...(row.surface ? { surface: String(row.surface) as BenchTraceRecord["surface"] } : {}),
    ...(row.session_ref ? { sessionRef: String(row.session_ref) } : {}),
    decisionKind: String(row.decision_kind) as BenchTraceDecisionKind,
    tuningVersion: String(row.tuning_version),
    codeVersion: String(row.code_version),
    inputsRef: getRowObject(row, "inputs_ref") as BenchTraceRecord["inputsRef"],
    payload: getRowObject(row, "payload") as unknown as BenchTraceRecord["payload"],
    timingMs: getRowNumber(row, "timing_ms")
  };
}

export function buildBenchLatencySpanRow(record: LatencySpanRecord, resolveAlias: (value: UUID) => UUID = (value) => value): DbRecord {
  assertLatencyTimestamp(record.at);
  return {
    id: isUuid(record.id) ? record.id : deterministicUuid(`bench-latency-span:${record.id}`),
    trace_id: isUuid(record.traceId) ? record.traceId : deterministicUuid(`bench-latency-trace:${record.traceId}`),
    parent_span_id: record.parentSpanId && isUuid(record.parentSpanId) ? record.parentSpanId : null,
    at: record.at,
    workspace_id: resolveAlias(record.workspaceId),
    project_id: record.projectId ? resolveAlias(record.projectId) : null,
    actor_id: record.actorId ? resolveAlias(record.actorId) : null,
    surface: record.surface ?? null,
    session_ref: record.sessionRef ?? null,
    request_id: record.requestId ?? null,
    unit_kind: record.unitKind,
    unit_name: record.unitName,
    start_offset_ms: record.startOffsetMs,
    duration_ms: record.durationMs,
    status: record.status,
    sample_rate: record.sampleRate,
    code_version: record.codeVersion,
    metadata: record.metadata ?? {}
  };
}

export function mapBenchLatencySpanRow(row: DbRecord): LatencySpanRecord {
  const at = String(row.at);
  assertLatencyTimestamp(at);
  return {
    id: String(row.id),
    traceId: String(row.trace_id),
    ...(row.parent_span_id ? { parentSpanId: String(row.parent_span_id) } : {}),
    at,
    workspaceId: String(row.workspace_id),
    ...(row.project_id ? { projectId: String(row.project_id) } : {}),
    ...(row.actor_id ? { actorId: String(row.actor_id) } : {}),
    ...(row.surface ? { surface: String(row.surface) as LatencySpanRecord["surface"] } : {}),
    ...(row.session_ref ? { sessionRef: String(row.session_ref) } : {}),
    ...(row.request_id ? { requestId: String(row.request_id) } : {}),
    unitKind: String(row.unit_kind) as LatencySpanRecord["unitKind"],
    unitName: String(row.unit_name),
    startOffsetMs: getRowNumber(row, "start_offset_ms"),
    durationMs: getRowNumber(row, "duration_ms"),
    status: String(row.status) as LatencySpanRecord["status"],
    sampleRate: getRowNumber(row, "sample_rate"),
    codeVersion: String(row.code_version),
    metadata: getRowObject(row, "metadata") as Record<string, unknown>
  };
}

export function buildBenchExperimentEventRow(
  record: BenchExperimentEventRecord,
  resolveAlias: (value: UUID) => UUID = (value) => value
): DbRecord {
  return {
    id: isUuid(record.id) ? record.id : deterministicUuid(`bench-experiment-event:${record.id}`),
    at: record.at,
    completed_at: record.completedAt,
    workspace_id: resolveAlias(record.workspaceId),
    project_id: record.projectId ? resolveAlias(record.projectId) : null,
    run_id: record.runId,
    adapter: record.adapter,
    battery: record.battery,
    code_version: record.codeVersion,
    tuning_version: record.tuningVersion,
    run_status: record.runStatus,
    expected_arm_cells: record.expectedArmCells,
    scenario_id: record.scenarioId,
    arm: record.arm,
    scorer_version: record.scorerVersion,
    seed: record.seed ?? null,
    trace_refs: record.traceRefs ?? null,
    metadata: record.metadata ?? null
  };
}

export function mapBenchExperimentEventRow(row: DbRecord): BenchExperimentEventRecord {
  return {
    id: String(row.id),
    at: String(row.at),
    completedAt: String(row.completed_at),
    workspaceId: String(row.workspace_id),
    ...(row.project_id ? { projectId: String(row.project_id) } : {}),
    runId: String(row.run_id),
    adapter: String(row.adapter),
    battery: String(row.battery),
    codeVersion: String(row.code_version),
    tuningVersion: String(row.tuning_version),
    runStatus: String(row.run_status) as BenchExperimentEventRecord["runStatus"],
    expectedArmCells: getRowNumber(row, "expected_arm_cells"),
    scenarioId: String(row.scenario_id),
    arm: String(row.arm) as BenchExperimentEventRecord["arm"],
    scorerVersion: String(row.scorer_version),
    ...(row.seed ? { seed: String(row.seed) } : {}),
    ...(Array.isArray(row.trace_refs) ? { traceRefs: row.trace_refs.map(String) } : {}),
    ...(row.metadata && typeof row.metadata === "object" ? { metadata: row.metadata as Record<string, unknown> } : {})
  };
}

export function scopedRow(scope: ScopeRefs, resource: { scope: ResourceScope }): DbRecord {
  return {
    workspace_id: scope.workspaceId,
    project_id: scope.projectId ?? null,
    owner_id: scope.ownerId,
    scope: resource.scope
  };
}

export function buildWorkspaceTuningOverrideRow(
  record: WorkspaceTuningOverrideRecord,
  resolveAlias: (value: UUID) => UUID = (value) => value
): DbRecord {
  return {
    id: isUuid(record.id) ? record.id : deterministicUuid(`workspace-tuning-override:${record.id}`),
    workspace_id: resolveAlias(record.workspaceId),
    project_id: record.projectId ? resolveAlias(record.projectId) : null,
    revision: record.revision,
    values: record.values,
    status: record.status,
    proposed_by: resolveAlias(record.proposedBy),
    approval_id: record.approvalId && isUuid(resolveAlias(record.approvalId)) ? resolveAlias(record.approvalId) : null,
    proposal_receipt_id: record.proposalReceiptId && isUuid(resolveAlias(record.proposalReceiptId)) ? resolveAlias(record.proposalReceiptId) : null,
    activation_receipt_id: record.activationReceiptId && isUuid(resolveAlias(record.activationReceiptId)) ? resolveAlias(record.activationReceiptId) : null,
    resource_version_id: record.resourceVersionId && isUuid(resolveAlias(record.resourceVersionId)) ? resolveAlias(record.resourceVersionId) : null,
    proposed_at: record.proposedAt,
    activated_at: record.activatedAt ?? null,
    superseded_at: record.supersededAt ?? null,
    superseded_by_id: record.supersededById && isUuid(resolveAlias(record.supersededById)) ? resolveAlias(record.supersededById) : null,
    rejected_at: record.rejectedAt ?? null,
    reason: record.reason ?? null,
    governance_knobs: record.governanceKnobs ?? []
  };
}

export function mapWorkspaceTuningOverrideRow(row: DbRecord): WorkspaceTuningOverrideRecord {
  const governanceKnobs = getRowArray(row, "governance_knobs");
  return {
    id: String(row.id),
    workspaceId: String(row.workspace_id),
    ...(row.project_id ? { projectId: String(row.project_id) } : {}),
    revision: getRowNumber(row, "revision"),
    values: getRowObject(row, "values"),
    status: String(row.status) as WorkspaceTuningOverrideRecord["status"],
    proposedBy: String(row.proposed_by),
    approvalId: getRowString(row, "approval_id"),
    proposalReceiptId: getRowString(row, "proposal_receipt_id"),
    activationReceiptId: getRowString(row, "activation_receipt_id"),
    resourceVersionId: getRowString(row, "resource_version_id"),
    proposedAt: String(row.proposed_at),
    activatedAt: getRowString(row, "activated_at"),
    supersededAt: getRowString(row, "superseded_at"),
    supersededById: getRowString(row, "superseded_by_id"),
    rejectedAt: getRowString(row, "rejected_at"),
    reason: getRowString(row, "reason"),
    ...(governanceKnobs.length > 0 ? { governanceKnobs } : {})
  };
}

export function getRowString(row: DbRecord, key: string): string | undefined {
  const value = row[key];
  return typeof value === "string" ? value : undefined;
}

// Hydrate a timestamptz column that is later compared byte-for-byte against a value Serai
// authored as `Date#toISOString()` (for example the sealed-payload AAD `expiresAt`). PostgREST
// renders timestamptz as `...564+00:00`, so the raw string never equals the authored `...564Z`
// even though both name the same instant. Unparseable input is returned untouched.
export function getRowIsoTimestamp(row: DbRecord, key: string): string | undefined {
  const value = getRowString(row, key);
  if (value === undefined) return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : value;
}

// Hydrate a principal column (created_by / actor_id) whose schema FK is ON DELETE SET
// NULL. A NULL row value means "the principal was deleted" and MUST stay distinct from a
// present id - so map a missing value to null, never to "" (which would also read as
// "unknown/never-set" and let auth/audit conflate the two). See AgentTemplate.createdBy.
export function hydratePrincipalRef(value: string | null | undefined): UUID | null {
  return value ?? null;
}

export function getRowNumber(row: DbRecord, key: string, fallback = 0): number {
  const value = row[key];
  if (value === null || value === undefined || value === "" || (typeof value === "string" && value.trim() === "") || typeof value === "boolean") return fallback;
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

export function getRowBoolean(row: DbRecord, key: string, fallback = false): boolean {
  const value = row[key];
  return typeof value === "boolean" ? value : fallback;
}

export function mapAgentEnrollmentRow(row: DbRecord): AgentEnrollment {
  return {
    id: String(row.id),
    agentId: String(row.agent_id),
    provisionalWorkspaceId: row.provisional_workspace_id ? String(row.provisional_workspace_id) : undefined,
    tokenHash: String(row.token_hash),
    tokenPreview: String(row.token_preview),
    claimCodeHash: row.claim_code_hash ? String(row.claim_code_hash) : undefined,
    claimCodePreview: row.claim_code_preview ? String(row.claim_code_preview) : undefined,
    status: String(row.status) as AgentEnrollmentStatus,
    claimExpiresAt: String(row.claim_expires_at),
    claimedBy: row.claimed_by ? String(row.claimed_by) : undefined,
    claimedWorkspaceId: row.claimed_workspace_id ? String(row.claimed_workspace_id) : undefined,
    createdAt: String(row.created_at),
    claimedAt: row.claimed_at ? String(row.claimed_at) : undefined,
    lastUsedAt: row.last_used_at ? String(row.last_used_at) : undefined,
    revokedAt: row.revoked_at ? String(row.revoked_at) : undefined,
    metadata: (row.metadata as Record<string, unknown> | null) ?? undefined
  };
}

export function getRowArray(row: DbRecord, key: string): string[] {
  const value = row[key];
  return Array.isArray(value) ? value.map((item) => String(item)) : [];
}

export function parseSupabaseVector(value: unknown): number[] | undefined {
  const raw = Array.isArray(value)
    ? value
    : typeof value === "string"
      ? value.trim().replace(/^\[/, "").replace(/\]$/, "").split(",")
      : [];
  const numbers = raw.map((item) => String(item).trim()).filter(Boolean).map((item) => Number(item)).filter((item) => Number.isFinite(item));
  return numbers.length ? numbers : undefined;
}

export function getRowNumberArray(row: DbRecord, key: string): number[] | undefined {
  return parseSupabaseVector(row[key]);
}

export function getRowObject(row: DbRecord, key: string): Record<string, unknown> {
  const value = row[key];
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

export function getRowOptionalObject(row: DbRecord, key: string): Record<string, unknown> | undefined {
  const value = row[key];
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

export function getRowSkillOutcomes(row: DbRecord, key: string): SkillUsageRecord["outcomes"] | undefined {
  const value = getRowOptionalObject(row, key);
  if (!value || Object.keys(value).length === 0) return undefined;
  return {
    helped: typeof value.helped === "number" ? value.helped : 0,
    neutral: typeof value.neutral === "number" ? value.neutral : 0,
    misled: typeof value.misled === "number" ? value.misled : 0,
    stale: typeof value.stale === "number" ? value.stale : 0
  };
}

export function getRowSkillEmbeddingMetadata(row: DbRecord, key: string): SkillCandidate["embeddingMetadata"] | undefined {
  const value = getRowOptionalObject(row, key);
  if (!value || Object.keys(value).length === 0) return undefined;
  if (
    typeof value.provider !== "string"
    || typeof value.model !== "string"
    || typeof value.inputVersion !== "string"
    || typeof value.dims !== "number"
  ) {
    return undefined;
  }
  return {
    provider: value.provider,
    model: value.model,
    inputVersion: value.inputVersion,
    dims: value.dims
  };
}

export function rowScope(row: DbRecord): { workspaceId: UUID; projectId?: UUID; scope: ResourceScope } {
  return {
    workspaceId: String(row.workspace_id),
    projectId: row.project_id ? String(row.project_id) : undefined,
    scope: row.scope === "global" ? "global" : "project"
  };
}

export function mapPolicyBundleRow(row: DbRecord): PolicyBundleRecord {
  return {
    ...rowScope(row),
    id: String(row.id),
    bundleKey: String(row.bundle_key),
    name: String(row.name),
    version: String(row.version),
    namespace: "Vegrun",
    status: String(row.status) as PolicyBundleRecord["status"],
    cedarSchema: getRowObject(row, "cedar_schema"),
    sourceReceiptId: getRowString(row, "source_receipt_id"),
    createdBy: getRowString(row, "created_by"),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at)
  };
}

export function mapPolicyRuleRow(row: DbRecord): PolicyRuleRecord {
  return {
    ...rowScope(row),
    id: String(row.id),
    bundleId: String(row.bundle_id),
    ruleKey: String(row.rule_key),
    effect: String(row.effect) as PolicyRuleRecord["effect"],
    resourceKind: String(row.resource_kind) as PolicyRuleRecord["resourceKind"],
    actionFamily: String(row.action_family) as PolicyRuleRecord["actionFamily"],
    cedarPolicy: String(row.cedar_policy),
    metadata: getRowObject(row, "metadata"),
    createdAt: String(row.created_at)
  };
}

export function mapRetrievalReceiptRow(row: DbRecord): RetrievalReceipt {
  return {
    ...rowScope(row),
    id: String(row.id),
    actorId: getRowString(row, "actor_id"),
    surface: String(row.surface) as RetrievalReceipt["surface"],
    task: getRowString(row, "task"),
    taskHint: getRowString(row, "task_hint"),
    eventName: getRowString(row, "event_name") as RetrievalReceipt["eventName"],
    query: String(row.query),
    budget: getRowObject(row, "budget") as unknown as RetrievalReceipt["budget"],
    itemIds: getRowArray(row, "item_ids"),
    citationIds: getRowArray(row, "citation_ids"),
    truncated: getRowBoolean(row, "truncated"),
    cacheStatus: String(row.cache_status ?? "miss") as RetrievalReceipt["cacheStatus"],
    sourceCounts: getRowObject(row, "source_counts") as RetrievalReceipt["sourceCounts"],
    createdAt: String(row.created_at),
    metadata: getRowObject(row, "metadata")
  };
}

export function nullableEq(query: any, column: string, value: string | undefined): any {
  return value ? query.eq(column, value) : query.is(column, null);
}

export function projectScopedRows(query: any, projectId: string | undefined): any {
  return projectId ? query.or(`project_id.is.null,project_id.eq.${projectId}`) : query.is("project_id", null);
}

// --- Hydration row mappers relocated from SupabaseHubStore (refresh extraction) ---

export function mapToolTrustPresetRow(row: DbRecord): ToolTrustPreset {
  return {
    id: String(row.id),
    workspaceId: String(row.workspace_id),
    projectId: row.project_id ? String(row.project_id) : undefined,
    scope: row.trust_scope ? (String(row.trust_scope) as ToolTrustPreset["scope"]) : (String(row.scope) === "global" ? "workspace" : "project"),
    roleScope: row.role_scope ? (String(row.role_scope) as ToolTrustPreset["roleScope"]) : undefined,
    actorId: row.actor_id ? String(row.actor_id) : undefined,
    surface: row.surface ? (String(row.surface) as AgentSurface) : undefined,
    sessionId: row.session_id ? String(row.session_id) : undefined,
    toolPattern: String(row.tool_pattern),
    riskLevel: row.risk ? (String(row.risk) as ToolTrustPreset["riskLevel"]) : undefined,
    decision: String(row.decision) as ToolTrustPreset["decision"],
    reason: String(row.reason),
    expiresAt: row.expires_at ? String(row.expires_at) : undefined,
    createdBy: row.created_by ? String(row.created_by) : String(row.owner_id),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    cedarPolicyId: String(row.cedar_policy_id),
    policyBundleKey: String(row.policy_bundle_key),
    policyBundleVersion: String(row.policy_bundle_version),
    policyBundleResourceVersionId: row.policy_bundle_version_id ? String(row.policy_bundle_version_id) : "",
    receiptId: row.receipt_id ? String(row.receipt_id) : "",
    metadata: getRowObject(row, "metadata")
  };
}

export function mapAcpSessionRow(row: DbRecord): AcpSession {
  return {
    ...rowScope(row),
    id: String(row.id),
    actorId: String(row.actor_id),
    surface: String(row.surface) as AgentSurface,
    agentSessionId: getRowString(row, "agent_session_id") ?? String(row.id),
    runId: getRowString(row, "run_id"),
    providerAdapter: getRowString(row, "provider_adapter"),
    status: String(row.status) as AcpSession["status"],
    capabilitySnapshotId: String(row.capability_snapshot_id),
    startedAt: String(row.started_at),
    closedAt: getRowString(row, "closed_at"),
    metadata: getRowObject(row, "metadata")
  };
}

export function mapAcpCapabilitySnapshotRow(row: DbRecord): AcpCapabilitySnapshot {
  return {
    ...rowScope(row),
    id: String(row.id),
    actorId: String(row.actor_id),
    surface: String(row.surface) as AgentSurface,
    sessionId: getRowString(row, "session_id"),
    runId: getRowString(row, "run_id"),
    descriptorHash: String(row.descriptor_hash),
    descriptor: getRowObject(row, "descriptor") as unknown as AcpCapabilitySnapshot["descriptor"],
    providerClaims: (Array.isArray(row.provider_claims) ? row.provider_claims : []) as AcpCapabilitySnapshot["providerClaims"],
    diagnostics: (Array.isArray(row.diagnostics) ? row.diagnostics : []) as AcpCapabilitySnapshot["diagnostics"],
    createdAt: String(row.created_at),
    metadata: getRowObject(row, "metadata")
  };
}

export function mapCoachSuppressionRow(row: DbRecord): CoachSuppression {
  return {
    ...rowScope(row),
    id: String(row.id),
    ownerId: String(row.owner_id),
    seatId: getRowString(row, "seat_id"),
    actorId: getRowString(row, "actor_id"),
    suggestionKey: String(row.suggestion_key),
    signalClass: String(row.signal_class) as CoachSuppression["signalClass"],
    status: String(row.status) as CoachSuppression["status"],
    reasonCode: getRowString(row, "reason_code"),
    ttlExpiresAt: getRowString(row, "ttl_expires_at"),
    createdBy: String(row.created_by),
    sourceReceiptIds: getRowArray(row, "source_receipt_ids"),
    metadata: getRowObject(row, "metadata"),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at)
  };
}

export function mapScratchpadNoteRow(row: DbRecord): ScratchpadNote {
  return {
    ...rowScope(row),
    id: String(row.id),
    ownerId: String(row.owner_id),
    createdBy: String(row.created_by),
    surface: String(row.surface) as ScratchpadNote["surface"],
    runtimeFamily: String(row.runtime_family) as ScratchpadNote["runtimeFamily"],
    agentLabel: getRowString(row, "agent_label"),
    sessionId: getRowString(row, "session_id"),
    kind: String(row.kind) as ScratchpadNote["kind"],
    area: getRowString(row, "area"),
    severity: getRowString(row, "severity") as ScratchpadNote["severity"],
    status: String(row.status) as ScratchpadNote["status"],
    title: String(row.title),
    body: String(row.body ?? ""),
    sourceReceiptIds: getRowArray(row, "source_receipt_ids"),
    contentKey: getRowString(row, "content_key"),
    normalizationVersion: row.normalization_version == null
      ? undefined
      : getRowNumber(row, "normalization_version"),
    labels: getRowArray(row, "labels"),
    occurrenceCount: getRowNumber(row, "occurrence_count", 1),
    firstSeenAt: getRowString(row, "first_seen_at"),
    lastSeenAt: getRowString(row, "last_seen_at"),
    reporterActorIds: getRowArray(row, "reporter_actor_ids"),
    reporterSurfaces: getRowArray(row, "reporter_surfaces"),
    duplicateOfId: getRowString(row, "duplicate_of_id"),
    relatedNoteIds: getRowArray(row, "related_note_ids"),
    metadata: getRowObject(row, "metadata"),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at)
  };
}

export function mapScratchpadNoteOccurrenceRow(row: DbRecord): ScratchpadNoteOccurrence {
  return {
    id: String(row.id),
    workspaceId: String(row.workspace_id),
    projectId: getRowString(row, "project_id"),
    noteId: String(row.note_id),
    occurrenceKey: String(row.occurrence_key),
    actorId: String(row.actor_id),
    surface: String(row.surface) as ScratchpadNoteOccurrence["surface"],
    sessionId: getRowString(row, "session_id"),
    sourceReceiptId: getRowString(row, "source_receipt_id"),
    taskId: getRowString(row, "task_id"),
    runId: getRowString(row, "run_id"),
    createdAt: String(row.created_at)
  };
}

export function mapWorkspaceSetupStepRow(row: DbRecord): WorkspaceSetupStep {
  return {
    ...rowScope(row),
    id: String(row.id),
    ownerId: String(row.owner_id),
    stepKey: String(row.step_key) as WorkspaceSetupStep["stepKey"],
    position: Number(row.position ?? 0),
    status: String(row.status) as WorkspaceSetupStep["status"],
    completedAt: getRowString(row, "completed_at"),
    receiptId: getRowString(row, "receipt_id"),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at)
  };
}

/**
 * The refusal for a write whose row id already belongs to another scope. It names only the kind
 * and the caller's own id: the row it collided with may belong to another workspace, and nothing
 * about that workspace may leak through the error.
 */
export function rowScopeBindingRefusal(kind: string, callerId: string, bound = "workspace or owner"): Error {
  return new Error(`${kind} ${callerId} cannot be written: its id is already bound to a different ${bound}.`);
}

/**
 * Fail closed before an upsert that conflicts on `id`.
 *
 * Row ids are derived without the workspace (`deterministicUuid("<kind>:<id>")`, or a caller's own
 * UUID), the store writes as the service role, and a PostgREST upsert on `id` rewrites every
 * column it is given — the scope columns included. So an id that already names another scope's
 * row would move that row. Read it first: an absent row is a create, a row whose `bound` columns
 * all match is an idempotent re-upsert, anything else throws `refusal()` and nothing is written.
 * An unreadable row throws the read error, which also writes nothing.
 *
 * Read-then-upsert is not atomic; only an immutable-scope trigger closes the race (docs/DB_PLAN.md).
 */
export async function assertRowScopeUnchanged(
  ctx: { selectRows(table: string, columns: string, build: (query: any) => any): Promise<DbRecord[]> },
  input: { table: string; id: string; bound: Record<string, string | null>; refusal: () => Error }
): Promise<void> {
  const columns = ["id", ...Object.keys(input.bound)].join(", ");
  const [existing] = await ctx.selectRows(input.table, columns, (query) => query.eq("id", input.id).limit(1));
  if (!existing) return;
  for (const [column, expected] of Object.entries(input.bound)) {
    const actual = existing[column] === null || existing[column] === undefined ? null : String(existing[column]);
    if (actual !== expected) throw input.refusal();
  }
}
