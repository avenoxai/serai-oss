import {
  applySkillForgeFeedback,
  computeSkillAdoption,
  demoDataset,
  evaluateSkillForge,
  excludeBenchSkills,
  gardenerConfigFromWorkspace,
  planSkillCuration,
  projectSkillForgeClusterForViewer,
  projectSkillImprovementForViewer,
  resolveSkillForgeTuning,
  SKILL_ADOPTION_SNAPSHOT_ATTRIBUTION_CAP,
  SKILL_ADOPTION_SNAPSHOT_EVENT_CAP,
  effectivenessScore as skillEffectivenessScore,
  emptySkillOutcomes,
  skillOutcomeEvidence,
  skillForgeFeedbackVerdictForDismissalReason,
  skillForgeMergeCandidateThreshold,
  toAudience,
  type AdoptionHookEventRow,
  type AdoptionNoSkillCloseoutRow,
  type SkillAttributionEvent,
  type AgentCreatedSkillLifecycle,
  type AgentSurface,
  type HubDataset,
  type ResourceAudience,
  type ResourceVersionRecord,
  type SkillAdoptionReadout,
  type SkillCandidate,
  type SkillCurationAction,
  type SkillCurationPlan,
  type SkillForgeAction,
  type SkillForgeCluster,
  type SkillForgeEvaluation,
  type SkillForgeFeedback,
  type SkillForgeRecommendedAction,
  type SkillImprovementRecommendation,
  type SkillEvidenceProjectionViewer,
  type SkillImprovementVerdict,
  type SkillOutcomeEvent,
  type SkillOutcomeEvidence,
  type SkillOrigin,
  type SkillSignalKind,
  type SkillStatus,
  type ToolCallReceipt,
  type SkillUsageRecord
} from "@serai/core";
import { seedDataset } from "../runtime-dataset";
import { isUuid, normalizeWorkspaceReference, normalizeProjectReference } from "../scope-refs";
import type { DataReason as DaoDataReason } from "./scope-kit";

export { isUuid } from "../scope-refs";

export type DataReason = DaoDataReason | "missing-supabase-scope";
export type JsonRecord = Record<string, unknown>;

const skillStatuses = new Set<SkillStatus>([
  "candidate",
  "draft",
  "testing",
  "approved",
  "active",
  "deprecated",
  "archived"
]);

const skillOrigins = new Set<SkillOrigin>(["human", "agent", "background-review", "imported", "gardener", "hub-provided"]);

const skillForgeActions = new Set<SkillForgeAction>([
  "update-loaded-skill",
  "update-existing-skill",
  "add-support-file",
  "create-umbrella-skill",
  "record-no-skill"
]);

const skillForgeRecommendedActions = new Set<SkillForgeRecommendedAction>([
  "update-existing-skill",
  "merge-into-umbrella",
  "create-umbrella-skill",
  "create-cross-actor-skill",
  "record-no-skill"
]);

const skillSignalKinds = new Set<SkillSignalKind>([
  "receipt-threshold",
  "tool-sequence",
  "loaded-skill-used",
  "existing-skill-gap",
  "user-correction",
  "workflow-correction",
  "error-recovery",
  "integration-pattern",
  "repo-convention",
  "explicit-human-request"
]);

const usageLifecycles = new Set<AgentCreatedSkillLifecycle>(["active", "stale", "archived", "pinned"]);

export const skillForgeRules = [
  "Prefer updating the loaded skill before creating a new one.",
  "Use umbrella skills for workflow classes; add support files for long evidence.",
  "Never store secrets, OAuth tokens, customer blobs, or copied .mcp.json contents.",
  "Record no_skill_reason when the session taught nothing durable."
];

export type SkillLifecycleStep = {
  label: string;
  timestamp: string;
  reached: boolean;
};

export type SkillEffectivenessDashboard = {
  hasOutcomeData: boolean;
  score?: number;
  outcomes: NonNullable<SkillUsageRecord["outcomes"]>;
  lastOutcomeAt?: string;
  lastOutcomeAge?: string;
  evidence: SkillOutcomeEvidence[];
};

export type SkillDashboardRow = {
  id: string;
  name: string;
  description: string;
  status: SkillStatus;
  origin: SkillOrigin;
  // D6 dual-locality: the sharing audience of this skill, resolved from its resource_scope_bindings
  // marking (dual-read fallback to the legacy scope when unmarked). Lets the operator tell a
  // mirrored-local skill (origin imported + seat-private) from a hub-native shared/workspace skill.
  audience: ResourceAudience;
  confidence: number;
  receipts: string[];
  signals: string[];
  supportFiles: string[];
  lifecycle: SkillLifecycleStep[];
  action: SkillForgeAction;
  targetSkill: string;
  effectiveness: SkillEffectivenessDashboard;
  createdAt: string;
  updatedAt: string;
};

export type SkillForgeClusterDashboardRow = {
  id: string;
  kind: "recommendation" | "cluster";
  recommendedAction: SkillForgeRecommendedAction;
  recommendedSkillId?: string;
  candidateName?: string;
  description?: string;
  triggerReason?: string;
  tier?: string;
  confidence: number;
  observationCount: number;
  sessionCount: number;
  signals: string[];
  sourceReceiptIds: string[];
  dismissed: boolean;
  dismissReason?: string;
  updatedAt: string;
};

export type SkillImprovementDashboardSource = {
  kind: SkillImprovementRecommendation["sources"][number]["kind"];
  detail: string;
  evidence?: string;
  verification?: SkillImprovementRecommendation["sources"][number]["verification"];
};

export type SkillImprovementDashboardRow = {
  id: string;
  skillId?: string;
  clusterId?: string;
  clusterRevision?: number;
  recommendedAction?: SkillForgeRecommendedAction;
  skillName: string;
  sources: SkillImprovementDashboardSource[];
  sourceKinds: string[];
  sourceDetails: string[];
  sourceEvidence: string[];
  verdict: SkillImprovementVerdict | null;
  status: SkillImprovementRecommendation["status"];
  createdAt: string;
  updatedAt: string;
  resolvedBy?: string;
  dismissReason?: string;
};

export type SkillStat = {
  label: string;
  value: string;
  detail: string;
};

export type SkillCurationDashboardAction = {
  skill: string;
  action: SkillCurationAction["type"];
  reason: string;
};

export type SkillDashboardData = {
  source: "demo" | "supabase";
  generatedAt: string;
  workspaceId: string;
  projectId?: string;
  workspaceName: string;
  projectName?: string;
  gardener: SkillGardenerDashboard;
  gardenerRun: SkillGardenerRunDashboard;
  skills: SkillDashboardRow[];
  forgeClusters: SkillForgeClusterDashboardRow[];
  skillImprovements: SkillImprovementDashboardRow[];
  skillImprovementInbox: SkillImprovementDashboardRow[];
  /** D9 adoption readout — computed by the SAME core projection the CLI verb uses. */
  skillAdoption: SkillAdoptionReadout;
  stats: SkillStat[];
  rules: string[];
  curationActions: SkillCurationDashboardAction[];
};

/** Row caps for the adoption evidence reads. Attribution is hydrated through the generic row
 * window; hook, outcome, and receipt families use the larger event window. Keep the web DAO and
 * core snapshot on the same family-specific ceilings so windowCoverage cannot overstate either. */
export const SKILL_ADOPTION_EVENT_ROW_LIMIT = SKILL_ADOPTION_SNAPSHOT_EVENT_CAP;
export const SKILL_ADOPTION_ATTRIBUTION_ROW_LIMIT = SKILL_ADOPTION_SNAPSHOT_ATTRIBUTION_CAP;

export type SkillGardenerDashboard = {
  enabled: boolean;
  intervalHours: number;
  maxRecommendations: number;
  repairAdapter: string;
};

export type SkillGardenerRunDashboard = {
  hasRun: boolean;
  receiptId?: string;
  status?: string;
  lastRunAt?: string;
  recommendationCount: number;
  candidateRecommendationCount: number;
  reactivatedRecommendationCount: number;
  delegatedTask?: {
    id: string;
    status: string;
    title?: string;
    updatedAt?: string;
  };
};

export type SkillDashboardResult =
  | { kind: "demo"; reason: DataReason; data: SkillDashboardData }
  | { kind: "ok"; data: SkillDashboardData }
  | { kind: "error"; message: string; status?: number; errorOrigin?: "backend" | "intentional" };

export type SkillsView =
  | { kind: "data"; data: SkillDashboardData }
  | { kind: "error"; message: string };

/**
 * Decide what the Skills page renders from a dashboard result. A live backend
 * failure (kind "error" — RLS denial, schema regression, broken tenant, or a
 * transient PostgREST error) must NEVER be papered over with fabricated demo
 * data, or a broken tenant looks like a fully working app. Demo mode (kind
 * "demo") legitimately renders demo data (the page header tags the source as
 * "demo"); "ok" renders real data. This boundary keeps live error states honest.
 */
export function resolveSkillsView(result: SkillDashboardResult): SkillsView {
  if (result.kind === "error") return { kind: "error", message: result.message };
  return { kind: "data", data: result.data };
}

export type SkillMutationResult<T> =
  | { kind: "demo"; reason: DataReason; result: T; dashboard: SkillDashboardData }
  | { kind: "ok"; result: T; dashboard: SkillDashboardData }
  // `code` is set only for a typed core refusal (its stable refusal code); it is never derived
  // from exception text and is absent on every backend failure.
  | { kind: "error"; message: string; status?: number; errorOrigin?: "backend" | "intentional"; code?: string };

export type ScopeInput = {
  workspaceId?: string;
  projectId?: string;
};

export type ResolvedScope = {
  workspaceId: string;
  projectId?: string;
  ownerId: string;
  /** Verified request owner. Distinct from the workspace/project resource owner. */
  viewerOwnerId?: string;
  workspaceName: string;
  projectName?: string;
};

export type SkillCandidateDbRow = {
  /** Selected for server-side read/modify/write actions; dashboard list reads omit it. */
  revision?: number;
  id: string;
  workspace_id: string;
  project_id: string | null;
  scope: "global" | "project";
  session_id: string | null;
  actor_id: string | null;
  name: string;
  description: string | null;
  trigger_reason: string;
  status: string;
  origin: string;
  source_receipt_ids: string[] | null;
  evidence: unknown;
  metadata: unknown;
  draft_manifest: unknown;
  draft_content: string | null;
  embedding?: unknown;
  duplicate_of?: string | null;
  model_provider?: string | null;
  model_name?: string | null;
  draft_prompt_hash?: string | null;
  validation_result?: unknown;
  created_at: string;
  updated_at: string;
};

export type SkillUsageDbRow = {
  id: string;
  workspace_id: string;
  project_id: string | null;
  scope: "global" | "project";
  skill_id: string;
  name: string;
  origin: string;
  lifecycle_state: string;
  agent_created: boolean;
  pinned: boolean;
  view_count: number | null;
  use_count: number | null;
  patch_count: number | null;
  last_viewed_at: string | null;
  last_used_at: string | null;
  last_patched_at: string | null;
  outcomes: unknown;
  last_outcome_at: string | null;
  archived_at: string | null;
  metadata: unknown;
  created_at: string;
  updated_at: string;
};

export type SkillForgeReviewDbRow = {
  id: string;
  action: string;
  target_skill_id: string | null;
  candidate_id: string | null;
  confidence: number | string | null;
  rationale: string;
  no_skill_reason: string | null;
  source_receipt_ids: string[] | null;
  signals: unknown;
  support_files: unknown;
  evidence: unknown;
  validation: unknown;
  created_at: string;
};

export type SkillForgeClusterDbRow = {
  id: string;
  workspace_id: string;
  project_id: string | null;
  scope: "global" | "project";
  workflow_fingerprint: string;
  correction_hash: string | null;
  observation_ids: string[] | null;
  observation_count: number | string | null;
  session_count: number | string | null;
  actor_ids: string[] | null;
  signal_kinds: string[] | null;
  centroid_embedding?: unknown;
  recommended_action: string;
  recommended_skill_id: string | null;
  confidence: number | string | null;
  metadata: unknown;
  created_at: string;
  updated_at: string;
};

export type SkillForgeFeedbackDbRow = {
  id: string;
  workspace_id: string;
  project_id: string | null;
  scope: "global" | "project";
  cluster_id: string | null;
  candidate_id: string | null;
  signal_kind: string;
  verdict: string;
  old_weight: number | string | null;
  new_weight: number | string | null;
  merge_threshold: number | string | null;
  reason_code: string | null;
  created_at: string;
  metadata: unknown;
};

export type SkillImprovementDbRow = {
  id: string;
  workspace_id: string;
  project_id: string | null;
  scope: "global" | "project";
  skill_id: string | null;
  cluster_id: string | null;
  cluster_revision: number | null;
  recommended_action: SkillForgeRecommendedAction | null;
  skill_name: string;
  sources: unknown;
  verdict: unknown;
  status: string;
  resolved_by: string | null;
  dismiss_reason: string | null;
  created_at: string;
  updated_at: string;
};

export type SkillSupportFileDbRow = {
  candidate_id: string | null;
  path: string;
};

// D6: a resource_scope_bindings row (resource_kind='skill') reduced to what the catalog needs — the
// skill id and its sharing audience. Accepts either the mapped camelCase shape (demo/core markings)
// or a raw DB row's snake_case, so the DAO can pass Supabase rows straight through.
export type SkillResourceMarking = {
  resourceId?: string;
  resource_id?: string;
  audience?: ResourceAudience;
};

export type SkillGardenerRunReceiptDbRow = {
  id: string;
  tool_name: string;
  status: string;
  metadata: unknown;
  started_at: string;
  completed_at: string | null;
};

export type SkillGardenerWorkflowTaskDbRow = {
  id: string;
  status: string;
  title: string | null;
  source_receipt_ids: string[] | null;
  metadata: unknown;
  updated_at: string;
};

export type SkillCandidateInput = ScopeInput & {
  actorId?: string;
  sessionId?: string;
  name: string;
  description: string;
  triggerReason: string;
  sourceReceiptIds?: string[];
  evidence?: JsonRecord;
};

export type SkillForgeReviewInput = ScopeInput & {
  actorId?: string;
  sessionId?: string;
  surface?: AgentSurface;
  task?: string;
  loadedSkillNames?: string[];
  toolCallCount?: number;
  sourceReceiptIds?: string[];
  observations?: string[];
  workflowSummary?: string;
  correction?: string;
  errorRecovery?: string;
  integrationPattern?: string;
  repoConvention?: string;
  explicitHumanRequest?: boolean;
};

export type SkillRecommendationDismissInput = ScopeInput & {
  actorId?: string;
  recommendationId: string;
  reason: string;
  signalKind?: SkillSignalKind;
};

export type SkillCandidateActionInput = ScopeInput & {
  actorId?: string;
  skillId: string;
  action: "edit" | "approve" | "archive" | "restore";
  name?: string;
  description?: string;
  triggerReason?: string;
  draftContent?: string;
};

export type SkillCurationInput = ScopeInput & {
  actorId?: string;
  staleAfterDays?: number;
  archiveAfterDays?: number;
};

export type SkillImprovementDecisionInput = ScopeInput & {
  actorId?: string;
  improvementId: string;
  resolution: "resolved" | "dismissed";
  reason?: string;
};

export function demoReasonForSkillScopeError(input: ScopeInput = {}, message: string): DataReason | undefined {
  if (message !== "Workspace not found." && message !== "Project not found.") return undefined;
  const workspaceRef = normalizeWorkspaceReference(input.workspaceId);
  const projectRef = normalizeProjectReference(input.projectId);
  const isDefaultWorkspace = !workspaceRef || workspaceRef === "northwind";
  const isDefaultProject = !projectRef || projectRef === "serai";
  return isDefaultWorkspace && isDefaultProject ? "missing-supabase-scope" : undefined;
}

function jsonRecord(value: unknown): JsonRecord {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as JsonRecord;
  return {};
}

function jsonArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.map((item) => String(item)).filter(Boolean) : [];
}

function numberArray(value: unknown): number[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const vector = value.map((item) => Number(item));
  return vector.every(Number.isFinite) ? vector : undefined;
}

function parseVector(value: unknown): number[] | undefined {
  if (Array.isArray(value)) return numberArray(value);
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim().replace(/^\[/, "").replace(/\]$/, "");
  if (!trimmed) return undefined;
  return numberArray(trimmed.split(",").map((item) => item.trim()));
}

export function vectorValue(vector: number[] | undefined): string | null {
  return vector?.length ? `[${vector.join(",")}]` : null;
}

export function uuidArray(value: string[] | undefined): string[] {
  return (value ?? []).filter(isUuid);
}

function coerceSkillStatus(value: string): SkillStatus {
  return skillStatuses.has(value as SkillStatus) ? (value as SkillStatus) : "candidate";
}

function coerceSkillOrigin(value: string): SkillOrigin {
  return skillOrigins.has(value as SkillOrigin) ? (value as SkillOrigin) : "agent";
}

function coerceSkillAction(value: unknown): SkillForgeAction {
  return skillForgeActions.has(value as SkillForgeAction) ? (value as SkillForgeAction) : "create-umbrella-skill";
}

function coerceRecommendedAction(value: unknown): SkillForgeRecommendedAction {
  return skillForgeRecommendedActions.has(value as SkillForgeRecommendedAction) ? (value as SkillForgeRecommendedAction) : "create-umbrella-skill";
}

function coerceSignalKind(value: unknown): SkillSignalKind {
  return skillSignalKinds.has(value as SkillSignalKind) ? (value as SkillSignalKind) : "tool-sequence";
}

function coerceUsageLifecycle(value: string): AgentCreatedSkillLifecycle {
  return usageLifecycles.has(value as AgentCreatedSkillLifecycle) ? (value as AgentCreatedSkillLifecycle) : "active";
}

function coerceOutcomes(value: unknown): NonNullable<SkillUsageRecord["outcomes"]> | undefined {
  const record = jsonRecord(value);
  if (!Object.keys(record).length) return undefined;
  return {
    helped: Math.max(0, Math.floor(asFiniteNumber(record.helped, 0))),
    neutral: Math.max(0, Math.floor(asFiniteNumber(record.neutral, 0))),
    misled: Math.max(0, Math.floor(asFiniteNumber(record.misled, 0))),
    stale: Math.max(0, Math.floor(asFiniteNumber(record.stale, 0)))
  };
}

function coerceImprovementStatus(value: string): SkillImprovementRecommendation["status"] {
  if (value === "open" || value === "in-progress" || value === "resolved" || value === "dismissed") return value;
  return "open";
}

const skillImprovementVerdictKinds = ["keep", "split", "deprecate", "merge"] as const;

// Local mirror of core's mapSkillImprovementVerdict (packages/core supabase/repositories/skills.ts).
// ctx-audit-v1 P4c woke the skill_improvements.verdict jsonb column in core + DB, but this web
// projection kept hardcoding null and dropped it. Parse the gardener-attached curation verdict
// here so the dashboard reflects it; any row that fails the shape (kind in the enum + string
// reason + string decidedAt) reads back as null so a legacy/malformed row can't surface a bogus
// object. NOTE(orchestrator): this duplicates core's mapSkillImprovementVerdict — DRY into a
// shared exported core helper later (kept local because this lane may not touch @serai/core).
export function parseSkillImprovementVerdict(value: unknown): SkillImprovementVerdict | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const kind = record.kind;
  const reason = record.reason;
  const decidedAt = record.decidedAt;
  if (typeof kind !== "string" || !skillImprovementVerdictKinds.includes(kind as (typeof skillImprovementVerdictKinds)[number])) {
    return null;
  }
  if (typeof reason !== "string" || typeof decidedAt !== "string") return null;
  return { kind: kind as SkillImprovementVerdict["kind"], reason, decidedAt };
}

function asFiniteNumber(value: unknown, fallback: number): number {
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function shortTimestamp(value: string | undefined): string {
  if (!value) return "-";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "-";
  return new Intl.DateTimeFormat("en", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
    timeZone: "UTC"
  }).format(date);
}

function outcomeTotal(outcomes: NonNullable<SkillUsageRecord["outcomes"]>): number {
  return outcomes.helped + outcomes.neutral + outcomes.misled + outcomes.stale;
}

function relativeAge(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const then = Date.parse(value);
  if (!Number.isFinite(then)) return undefined;
  const elapsedMs = Math.max(0, Date.now() - then);
  const minutes = Math.floor(elapsedMs / (60 * 1000));
  if (minutes < 60) return minutes <= 1 ? "just now" : `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

function lifecycleFor(status: SkillStatus, createdAt: string, updatedAt: string): SkillLifecycleStep[] {
  const order: SkillStatus[] = ["candidate", "draft", "testing", "approved", "active"];
  const rank = order.includes(status) ? order.indexOf(status) : order.length - 1;
  const reachedAt = shortTimestamp(updatedAt || createdAt);
  return order.map((item, index) => ({
    label: item[0] ? `${item[0].toUpperCase()}${item.slice(1)}` : item,
    timestamp: index <= rank ? reachedAt : "-",
    reached: index <= rank
  }));
}

function signalLabels(value: unknown): string[] {
  return jsonArray(value)
    .map((item) => jsonRecord(item).kind)
    .filter((item): item is string => typeof item === "string");
}

function supportFilePaths(value: unknown): string[] {
  return jsonArray(value)
    .map((item) => jsonRecord(item).path)
    .filter((item): item is string => typeof item === "string");
}

function recommendationSignalLabels(value: unknown, fallback: string[]): string[] {
  const labels = signalLabels(value);
  return labels.length ? labels : fallback;
}

const SKILL_SIGNAL_KINDS: ReadonlySet<SkillSignalKind> = new Set([
  "receipt-threshold",
  "tool-sequence",
  "loaded-skill-used",
  "existing-skill-gap",
  "user-correction",
  "workflow-correction",
  "error-recovery",
  "integration-pattern",
  "repo-convention",
  "explicit-human-request"
]);

export function isSkillSignalKind(value: unknown): value is SkillSignalKind {
  return typeof value === "string" && SKILL_SIGNAL_KINDS.has(value as SkillSignalKind);
}

// The dismissal loop tunes the weight of the signal that DROVE the recommendation. Derive it from
// the matched cluster — the highest-weight entry in metadata.signals, else the first declared
// signalKind — instead of hardcoding "tool-sequence", which would corrupt the adaptive attribution
// for clusters driven by any other signal (e.g. integration-pattern, error-recovery).
export function dominantClusterSignalKind(cluster: SkillForgeCluster): SkillSignalKind {
  const weighted = jsonArray((cluster.metadata ?? {}).signals)
    .map((item) => {
      const record = jsonRecord(item);
      return { kind: record.kind, weight: typeof record.weight === "number" ? record.weight : 0 };
    })
    .filter((entry): entry is { kind: SkillSignalKind; weight: number } => isSkillSignalKind(entry.kind));
  if (weighted.length > 0) {
    return weighted.reduce((best, entry) => (entry.weight > best.weight ? entry : best)).kind;
  }
  return cluster.signalKinds.find(isSkillSignalKind) ?? "tool-sequence";
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

export function mapCandidateRow(row: SkillCandidateDbRow): SkillCandidate {
  return {
    id: String(row.id),
    workspaceId: String(row.workspace_id),
    projectId: row.project_id ? String(row.project_id) : undefined,
    scope: row.scope === "global" ? "global" : "project",
    sessionId: row.session_id ? String(row.session_id) : undefined,
    actorId: row.actor_id ? String(row.actor_id) : undefined,
    name: String(row.name),
    description: row.description ? String(row.description) : "",
    triggerReason: String(row.trigger_reason),
    status: coerceSkillStatus(String(row.status)),
    origin: coerceSkillOrigin(String(row.origin)),
    sourceReceiptIds: stringArray(row.source_receipt_ids),
    evidence: jsonRecord(row.evidence),
    metadata: jsonRecord(row.metadata),
    draftManifest: jsonRecord(row.draft_manifest),
    draftContent: row.draft_content ? String(row.draft_content) : undefined,
    embedding: parseVector(row.embedding),
    duplicateOf: row.duplicate_of ? String(row.duplicate_of) : undefined,
    modelProvider:
      row.model_provider === "connected-agent" || row.model_provider === "none" || row.model_provider === "external"
        ? row.model_provider
        : undefined,
    modelName: row.model_name ? String(row.model_name) : undefined,
    draftPromptHash: row.draft_prompt_hash ? String(row.draft_prompt_hash) : undefined,
    validationResult: Object.keys(jsonRecord(row.validation_result)).length
      ? jsonRecord(row.validation_result) as unknown as SkillCandidate["validationResult"]
      : undefined,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at)
  };
}

export function mapClusterRow(row: SkillForgeClusterDbRow): SkillForgeCluster {
  return {
    id: String(row.id),
    workspaceId: String(row.workspace_id),
    projectId: row.project_id ? String(row.project_id) : undefined,
    scope: row.scope === "global" ? "global" : "project",
    workflowFingerprint: String(row.workflow_fingerprint),
    correctionHash: row.correction_hash ? String(row.correction_hash) : undefined,
    observationIds: stringArray(row.observation_ids),
    observationCount: Number(row.observation_count ?? 0),
    sessionCount: Number(row.session_count ?? 0),
    actorIds: stringArray(row.actor_ids),
    signalKinds: stringArray(row.signal_kinds) as SkillForgeCluster["signalKinds"],
    centroidEmbedding: parseVector(row.centroid_embedding),
    recommendedAction: coerceRecommendedAction(row.recommended_action),
    recommendedSkillId: row.recommended_skill_id ? String(row.recommended_skill_id) : undefined,
    confidence: asFiniteNumber(row.confidence, 0),
    metadata: jsonRecord(row.metadata),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at)
  };
}

export function mapFeedbackRow(row: SkillForgeFeedbackDbRow): SkillForgeFeedback {
  return {
    id: String(row.id),
    workspaceId: String(row.workspace_id),
    projectId: row.project_id ? String(row.project_id) : undefined,
    scope: row.scope === "global" ? "global" : "project",
    clusterId: row.cluster_id ? String(row.cluster_id) : undefined,
    candidateId: row.candidate_id ? String(row.candidate_id) : undefined,
    signalKind: coerceSignalKind(row.signal_kind),
    verdict:
      row.verdict === "approved" ||
      row.verdict === "rejected" ||
      row.verdict === "rejected_duplicate" ||
      row.verdict === "patched" ||
      row.verdict === "ignored"
        ? row.verdict
        : "ignored",
    oldWeight: asFiniteNumber(row.old_weight, 0),
    newWeight: asFiniteNumber(row.new_weight, 0),
    mergeThreshold: asFiniteNumber(row.merge_threshold, skillForgeMergeCandidateThreshold()),
    reasonCode: row.reason_code ? String(row.reason_code) : undefined,
    createdAt: String(row.created_at),
    metadata: jsonRecord(row.metadata)
  };
}

export function mapImprovementRow(row: SkillImprovementDbRow): SkillImprovementRecommendation {
  const sources = jsonArray(row.sources)
    .map((item) => {
      const record = jsonRecord(item);
      const kind = String(record.kind ?? "curation") as SkillImprovementRecommendation["sources"][number]["kind"];
      const verificationRecord = jsonRecord(record.verification);
      const remainingSources = jsonArray(verificationRecord.remainingSources)
        .map((source) => {
          const sourceRecord = jsonRecord(source);
          return {
            kind: String(sourceRecord.kind ?? "curation") as SkillImprovementRecommendation["sources"][number]["kind"],
            detail: String(sourceRecord.detail ?? ""),
            evidence: optionalString(sourceRecord.evidence)
          };
        })
        .filter((source) => source.detail);
      const verificationResult = optionalString(verificationRecord.result);
      const verification = optionalString(verificationRecord.checkedAt) &&
        verificationResult &&
        ["passed", "failed", "pending-outcome-window"].includes(verificationResult) &&
        optionalString(verificationRecord.detail)
        ? {
            checkedAt: optionalString(verificationRecord.checkedAt)!,
            result: verificationResult as NonNullable<SkillImprovementRecommendation["sources"][number]["verification"]>["result"],
            detail: optionalString(verificationRecord.detail)!,
            pendingUntil: optionalString(verificationRecord.pendingUntil),
            remainingSources: remainingSources.length ? remainingSources : undefined
          }
        : undefined;
      return {
        kind,
        detail: String(record.detail ?? ""),
        evidence: optionalString(record.evidence),
        verification
      };
    })
    .filter((source) => source.detail);
  return {
    workspaceId: String(row.workspace_id),
    projectId: row.project_id ? String(row.project_id) : undefined,
    scope: row.scope === "global" ? "global" : "project",
    id: String(row.id),
    skillId: row.skill_id ? String(row.skill_id) : undefined,
    clusterId: row.cluster_id ? String(row.cluster_id) : undefined,
    clusterRevision: row.cluster_revision === null ? undefined : Number(row.cluster_revision),
    recommendedAction: row.recommended_action ?? undefined,
    skillName: String(row.skill_name),
    sources,
    verdict: parseSkillImprovementVerdict(row.verdict),
    status: coerceImprovementStatus(String(row.status)),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    resolvedBy: row.resolved_by ? String(row.resolved_by) : undefined,
    dismissReason: row.dismiss_reason ? String(row.dismiss_reason) : undefined
  };
}

export function mapUsageRow(row: SkillUsageDbRow): SkillUsageRecord {
  return {
    id: String(row.id),
    workspaceId: String(row.workspace_id),
    projectId: row.project_id ? String(row.project_id) : undefined,
    scope: row.scope === "global" ? "global" : "project",
    skillId: String(row.skill_id),
    name: String(row.name),
    origin: coerceSkillOrigin(String(row.origin)),
    lifecycleState: coerceUsageLifecycle(String(row.lifecycle_state)),
    agentCreated: Boolean(row.agent_created),
    pinned: Boolean(row.pinned),
    viewCount: Number(row.view_count ?? 0),
    useCount: Number(row.use_count ?? 0),
    patchCount: Number(row.patch_count ?? 0),
    lastViewedAt: row.last_viewed_at ? String(row.last_viewed_at) : undefined,
    lastUsedAt: row.last_used_at ? String(row.last_used_at) : undefined,
    lastPatchedAt: row.last_patched_at ? String(row.last_patched_at) : undefined,
    outcomes: coerceOutcomes(row.outcomes),
    lastOutcomeAt: row.last_outcome_at ? String(row.last_outcome_at) : undefined,
    archivedAt: row.archived_at ? String(row.archived_at) : undefined,
    metadata: jsonRecord(row.metadata),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at)
  };
}

function effectivenessForUsage(record: SkillUsageRecord | undefined): SkillEffectivenessDashboard {
  const outcomes = { ...emptySkillOutcomes(), ...(record?.outcomes ?? {}) };
  const evidence = record ? skillOutcomeEvidence(record) : [];
  if (!record || outcomeTotal(outcomes) === 0) {
    return {
      hasOutcomeData: false,
      outcomes,
      lastOutcomeAt: record?.lastOutcomeAt,
      lastOutcomeAge: relativeAge(record?.lastOutcomeAt),
      evidence
    };
  }
  return {
    hasOutcomeData: true,
    score: skillEffectivenessScore(record, undefined, { now: new Date() }),
    outcomes,
    lastOutcomeAt: record.lastOutcomeAt,
    lastOutcomeAge: relativeAge(record.lastOutcomeAt),
    evidence
  };
}

export function inScope<T extends { workspaceId: string; scope: "global" | "project"; projectId?: string }>(
  item: T,
  workspaceId: string,
  projectId?: string
): boolean {
  if (item.workspaceId !== workspaceId) return false;
  if (item.scope === "global") return true;
  return Boolean(projectId && item.projectId === projectId);
}

function isActionableSkillImprovement(item: SkillImprovementRecommendation): boolean {
  return item.status === "open" || item.status === "in-progress";
}

export function buildTransientDataset(input: {
  scope: ResolvedScope;
  candidates: SkillCandidate[];
  usage: SkillUsageRecord[];
  feedback?: SkillForgeFeedback[];
}): HubDataset {
  const dataset = seedDataset();
  dataset.workspaces = [
    {
      id: input.scope.workspaceId,
      ownerId: input.scope.ownerId,
      slug: "northwind",
      name: input.scope.workspaceName,
      createdAt: new Date().toISOString()
    }
  ];
  dataset.projects = input.scope.projectId
    ? [
        {
          id: input.scope.projectId,
          workspaceId: input.scope.workspaceId,
          ownerId: input.scope.ownerId,
          slug: "serai",
          name: input.scope.projectName ?? "Serai Agent Hub",
          createdAt: new Date().toISOString()
        }
      ]
    : [];
  dataset.skills = input.candidates;
  dataset.skillUsage = input.usage;
  dataset.skillForgeFeedback = input.feedback ?? [];
  dataset.receipts = [];
  dataset.harnessProfiles = dataset.harnessProfiles.map((profile) => ({
    ...profile,
    workspaceId: input.scope.workspaceId,
    projectId: input.scope.projectId,
    scope: input.scope.projectId ? "project" : "global"
  }));
  return dataset;
}

function synthesizeUsage(candidates: SkillCandidate[]): SkillUsageRecord[] {
  return candidates.map((candidate) => ({
    id: `usage_${candidate.id}`,
    workspaceId: candidate.workspaceId,
    projectId: candidate.projectId,
    scope: candidate.scope,
    skillId: candidate.id,
    name: candidate.name,
    origin: candidate.origin,
    lifecycleState: candidate.status === "archived" ? "archived" : "active",
    agentCreated: candidate.origin === "agent" || candidate.origin === "background-review",
    pinned: candidate.origin === "human",
    viewCount: 0,
    useCount: 0,
    patchCount: 0,
    createdAt: candidate.createdAt,
    updatedAt: candidate.updatedAt
  }));
}

function dashboardActions(actions: SkillCurationAction[]): SkillCurationDashboardAction[] {
  return actions.slice(0, 6).map((item) => ({
    skill: item.skillName,
    action: item.type,
    reason: item.reason
  }));
}

function gardenerRunDashboard(
  receipts: SkillGardenerRunReceiptDbRow[] = [],
  tasks: SkillGardenerWorkflowTaskDbRow[] = []
): SkillGardenerRunDashboard {
  const receipt = receipts
    .slice()
    .sort((left, right) => Date.parse(right.started_at) - Date.parse(left.started_at))
    .at(0);
  if (!receipt) {
    return {
      hasRun: false,
      recommendationCount: 0,
      candidateRecommendationCount: 0,
      reactivatedRecommendationCount: 0
    };
  }
  const metadata = jsonRecord(receipt.metadata);
  const task = tasks.find((item) =>
    stringArray(item.source_receipt_ids).includes(receipt.id) ||
    jsonRecord(item.metadata).kind === "gardener-pass"
  );
  return {
    hasRun: true,
    receiptId: receipt.id,
    status: String(receipt.status),
    lastRunAt: receipt.completed_at ? String(receipt.completed_at) : String(receipt.started_at),
    recommendationCount: Math.max(0, Math.floor(asFiniteNumber(metadata.recommendationCount, 0))),
    candidateRecommendationCount: Math.max(0, Math.floor(asFiniteNumber(metadata.candidateRecommendationCount, 0))),
    reactivatedRecommendationCount: Math.max(0, Math.floor(asFiniteNumber(metadata.reactivatedRecommendationCount, 0))),
    delegatedTask: task
      ? {
          id: String(task.id),
          status: String(task.status),
          title: task.title ? String(task.title) : undefined,
          updatedAt: String(task.updated_at)
        }
      : undefined
  };
}

function buildStats(input: {
  skills: SkillDashboardRow[];
  usage: SkillUsageRecord[];
  curation: SkillCurationPlan;
}): SkillStat[] {
  const candidates = input.skills.filter((skill) => skill.status === "candidate" || skill.status === "draft").length;
  const active = input.skills.filter((skill) => skill.status === "active" || skill.status === "approved").length;
  const agentCreated = input.usage.filter((usage) => usage.agentCreated).length;
  const pendingCuration = input.curation.actions.filter((action) => action.type !== "keep").length;
  return [
    { label: "Candidates", value: String(candidates), detail: "Awaiting manual review or authored body" },
    { label: "Active", value: String(active), detail: "Durable procedural memory" },
    { label: "Agent-created", value: String(agentCreated), detail: "Eligible for forge curation" },
    { label: "Curation", value: pendingCuration ? String(pendingCuration) : "Clean", detail: "Stale, archive, or merge actions" }
  ];
}

function clusterDashboardRows(clusters: SkillForgeCluster[] = [], feedback: SkillForgeFeedback[] = []): SkillForgeClusterDashboardRow[] {
  const dismissedByCluster = new Map<string, SkillForgeFeedback>();
  for (const item of feedback.slice().sort((left, right) => right.createdAt.localeCompare(left.createdAt))) {
    if (!item.clusterId || dismissedByCluster.has(item.clusterId)) continue;
    if (item.verdict === "rejected" || item.verdict === "rejected_duplicate" || item.verdict === "ignored") {
      dismissedByCluster.set(item.clusterId, item);
    }
  }
  return clusters
    .slice()
    .sort((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt))
    .map((cluster) => {
      const metadata = jsonRecord(cluster.metadata);
      const dismissed = dismissedByCluster.get(cluster.id);
      return {
        id: cluster.id,
        kind: metadata.kind === "skill-forge-recommendation" ? "recommendation" : "cluster",
        recommendedAction: cluster.recommendedAction,
        recommendedSkillId: cluster.recommendedSkillId,
        candidateName: optionalString(metadata.candidateName),
        description: optionalString(metadata.description),
        triggerReason: optionalString(metadata.triggerReason),
        tier: optionalString(metadata.tier),
        confidence: cluster.confidence,
        observationCount: cluster.observationCount,
        sessionCount: cluster.sessionCount,
        signals: recommendationSignalLabels(metadata.signals, cluster.signalKinds),
        sourceReceiptIds: stringArray(metadata.sourceReceiptIds),
        dismissed: Boolean(dismissed),
        dismissReason: dismissed?.reasonCode,
        updatedAt: cluster.updatedAt
      };
    });
}

function improvementDashboardRows(improvements: SkillImprovementRecommendation[] = []): SkillImprovementDashboardRow[] {
  return improvements
    .slice()
    .sort((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt))
    .map((improvement) => ({
      id: improvement.id,
      skillId: improvement.skillId,
      clusterId: improvement.clusterId,
      clusterRevision: improvement.clusterRevision,
      recommendedAction: improvement.recommendedAction,
      skillName: improvement.skillName,
      sources: improvement.sources.map((source) => ({
        kind: source.kind,
        detail: source.detail,
        evidence: source.evidence,
        verification: source.verification
      })),
      sourceKinds: improvement.sources.map((source) => source.kind),
      sourceDetails: improvement.sources.map((source) => source.detail),
      sourceEvidence: improvement.sources.map((source) => source.evidence).filter((item): item is string => Boolean(item)),
      verdict: improvement.verdict,
      status: improvement.status,
      createdAt: improvement.createdAt,
      updatedAt: improvement.updatedAt,
      resolvedBy: improvement.resolvedBy,
      dismissReason: improvement.dismissReason
    }));
}

export function buildSkillDashboardFromRecords(input: {
  source: "demo" | "supabase";
  scope: ResolvedScope;
  workspaceSettings?: Record<string, unknown>;
  candidates: SkillCandidate[];
  usage?: SkillUsageRecord[];
  reviews?: SkillForgeReviewDbRow[];
  clusters?: SkillForgeCluster[];
  feedback?: SkillForgeFeedback[];
  skillImprovements?: SkillImprovementRecommendation[];
  gardenerRunReceipts?: SkillGardenerRunReceiptDbRow[];
  gardenerWorkflowTasks?: SkillGardenerWorkflowTaskDbRow[];
  supportFiles?: SkillSupportFileDbRow[];
  // D6: skill resource_scope_bindings (kind=skill), so each row can show its real audience.
  resourceMarkings?: SkillResourceMarking[];
  curationPlan?: SkillCurationPlan;
  // D9 adoption evidence (ledger events, hook events, outcome events, explicit no-skill closeouts).
  // Absent feeds (demo path) render an honest insufficient-data readout, never fabricated numbers.
  skillAttributionEvents?: SkillAttributionEvent[];
  applicationReceipts?: ToolCallReceipt[];
  adoptionHookEvents?: AdoptionHookEventRow[];
  outcomeEvents?: SkillOutcomeEvent[];
  noSkillCloseouts?: AdoptionNoSkillCloseoutRow[];
  /**
   * S6 content-change ledger (resource_versions, kind=skill). Absent evidence yields a `null`
   * reuse verdict and an `insufficient-data` section — never a fabricated `false`.
   */
  skillResourceVersions?: ResourceVersionRecord[];
  /** Agent identities owned by the verified viewing seat; absent/failure projects safely. */
  viewerActorIds?: string[];
  adoptionOptions?: { windowDays?: number; topN?: number };
  /**
   * SKR-5: render the `bench-*` golden-corpus fixtures as if they were production skills.
   * Default false — the skills dashboard is the operator's picture of real procedural memory,
   * and on 2026-09-05 bench rows were 46.5% of candidates and 51.9% of loads. Bench tooling
   * and bench-corpus tests set it explicitly.
   */
  includeBench?: boolean;
}): SkillDashboardData {
  const evidenceViewer: SkillEvidenceProjectionViewer = {
    role: input.scope.viewerOwnerId && input.scope.viewerOwnerId === input.scope.ownerId ? "owner" : undefined,
    actorIds: input.viewerActorIds ?? []
  };
  const scopedClusters = (input.clusters ?? []).filter((cluster) =>
    inScope(cluster, input.scope.workspaceId, input.scope.projectId)
  );
  const rawClusterById = new Map(scopedClusters.map((cluster) => [cluster.id, cluster]));
  const projectedClusters = scopedClusters.map((cluster) =>
    projectSkillForgeClusterForViewer(cluster, evidenceViewer)
  );
  const projectImprovement = (item: SkillImprovementRecommendation) =>
    projectSkillImprovementForViewer(
      item,
      evidenceViewer,
      item.clusterId ? rawClusterById.get(item.clusterId) : undefined
    );
  const audienceBySkillId = new Map<string, ResourceAudience>();
  for (const marking of input.resourceMarkings ?? []) {
    const resourceId = marking.resourceId ?? marking.resource_id;
    if (resourceId && marking.audience) audienceBySkillId.set(resourceId, marking.audience);
  }
  // SKR-5: the bench golden corpus seeds `bench-*` skills into a real workspace and every battery
  // load mints a real usage row, so the live dashboard counted roughly half fixture. Filtering both
  // feeds HERE is the choke point for everything projected from them — catalog rows, the stat tiles
  // and the curation plan — so none of them can drift back to counting fixtures. The adoption
  // readout is the one deliberate exception; see the note at its call site below.
  const includeBench = input.includeBench === true;
  const allScopedCandidates = input.candidates
    .filter((candidate) => inScope(candidate, input.scope.workspaceId, input.scope.projectId))
    .sort((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt));
  const allScopedUsage = (input.usage?.length ? input.usage : synthesizeUsage(allScopedCandidates)).filter((record) =>
    inScope(record, input.scope.workspaceId, input.scope.projectId)
  );
  const scopedCandidates = excludeBenchSkills(allScopedCandidates, { includeBench });
  const usage = excludeBenchSkills(allScopedUsage, { includeBench });
  const reviewByCandidate = new Map<string, SkillForgeReviewDbRow>();
  for (const review of input.reviews ?? []) {
    if (review.candidate_id && !reviewByCandidate.has(review.candidate_id)) {
      reviewByCandidate.set(review.candidate_id, review);
    }
  }
  const supportByCandidate = new Map<string, string[]>();
  for (const file of input.supportFiles ?? []) {
    if (!file.candidate_id) continue;
    supportByCandidate.set(file.candidate_id, [...(supportByCandidate.get(file.candidate_id) ?? []), file.path]);
  }
  const usageBySkill = new Map<string, SkillUsageRecord>();
  for (const record of usage) {
    if (!usageBySkill.has(record.skillId)) usageBySkill.set(record.skillId, record);
  }

  const rows = scopedCandidates.map((candidate) => {
    const review = reviewByCandidate.get(candidate.id);
    const forge = jsonRecord(candidate.evidence.skillForge);
    const action = coerceSkillAction(review?.action ?? forge.action);
    const supportFiles = [
      ...supportFilePaths(review?.support_files),
      ...supportFilePaths(forge.supportFiles),
      ...(supportByCandidate.get(candidate.id) ?? [])
    ];
    return {
      id: candidate.id,
      name: candidate.name,
      description: candidate.description,
      status: candidate.status,
      origin: candidate.origin,
      // Explicit marking wins; unmarked skills dual-read to their legacy scope (toAudience), so a
      // catalog with no bindings still renders a sensible audience instead of a blank.
      audience: audienceBySkillId.get(candidate.id) ?? toAudience(candidate.scope),
      confidence: asFiniteNumber(review?.confidence ?? forge.confidence, candidate.origin === "human" ? 0.99 : 0.72),
      receipts: review?.source_receipt_ids?.length ? review.source_receipt_ids : candidate.sourceReceiptIds,
      signals: signalLabels(review?.signals).length ? signalLabels(review?.signals) : signalLabels(forge.signals),
      supportFiles: Array.from(new Set(supportFiles)),
      lifecycle: lifecycleFor(candidate.status, candidate.createdAt, candidate.updatedAt),
      action,
      targetSkill:
        typeof forge.targetSkillName === "string"
          ? forge.targetSkillName
          : typeof forge.targetSkillId === "string"
            ? forge.targetSkillId
            : candidate.name,
      effectiveness: effectivenessForUsage(usageBySkill.get(candidate.id)),
      createdAt: candidate.createdAt,
      updatedAt: candidate.updatedAt
    } satisfies SkillDashboardRow;
  });

  const curation =
    input.curationPlan ??
    planSkillCuration({
      dataset: buildTransientDataset({ scope: input.scope, candidates: scopedCandidates, usage, feedback: input.feedback }),
      workspaceId: input.scope.workspaceId,
      projectId: input.scope.projectId
    });

  return {
    source: input.source,
    generatedAt: new Date().toISOString(),
    workspaceId: input.scope.workspaceId,
    projectId: input.scope.projectId,
    workspaceName: input.scope.workspaceName,
    projectName: input.scope.projectName,
    gardener: (() => {
      const config = gardenerConfigFromWorkspace({ settings: input.workspaceSettings });
      return {
        enabled: config.enabled,
        intervalHours: config.intervalHours,
        maxRecommendations: config.maxRecommendationsPerPass,
        repairAdapter: config.repairProviderAdapter
      };
    })(),
    gardenerRun: gardenerRunDashboard(input.gardenerRunReceipts, input.gardenerWorkflowTasks),
    skills: rows,
    forgeClusters: clusterDashboardRows(
      projectedClusters,
      (input.feedback ?? []).filter((item) => inScope(item, input.scope.workspaceId, input.scope.projectId))
    ),
    skillImprovements: improvementDashboardRows(
      (input.skillImprovements ?? []).filter(
        (item) => inScope(item, input.scope.workspaceId, input.scope.projectId) && isActionableSkillImprovement(item)
      ).map(projectImprovement)
    ),
    skillImprovementInbox: improvementDashboardRows(
      (input.skillImprovements ?? [])
        .filter((item) => inScope(item, input.scope.workspaceId, input.scope.projectId))
        .map(projectImprovement)
    ),
    // D9: the update side of the ratio comes from the forge review log (per-evaluation actions);
    // the create side is counted from candidate rows inside the core projection — no double count.
    skillAdoption: computeSkillAdoption(
      {
        hookEvents: input.adoptionHookEvents ?? [],
        skillAttributionEvents: input.skillAttributionEvents ?? [],
        applicationReceipts: input.applicationReceipts ?? [],
        // Deliberately the UNFILTERED lists: computeSkillAdoption owns the quarantine and needs the
        // bench rows to learn which skillIds are fixtures, because a bench load/rating that arrives
        // through the attribution ledger carries a skillId and no name.
        usageRecords: allScopedUsage,
        outcomeEvents: input.outcomeEvents ?? [],
        candidates: allScopedCandidates,
        resourceVersions: input.skillResourceVersions ?? [],
        forgeActions: (input.reviews ?? [])
          .filter((review) => typeof review.action === "string" && typeof review.created_at === "string")
          .map((review) => ({ action: String(review.action), createdAt: String(review.created_at) })),
        noSkillCloseouts: input.noSkillCloseouts ?? [],
        source: "dao",
        forgeBasis: "forge-review-log",
        caps: {
          hookEvents: SKILL_ADOPTION_EVENT_ROW_LIMIT,
          skillAttributionEvents: SKILL_ADOPTION_ATTRIBUTION_ROW_LIMIT,
          skillOutcomeEvents: SKILL_ADOPTION_EVENT_ROW_LIMIT,
          receipts: SKILL_ADOPTION_EVENT_ROW_LIMIT
        }
      },
      { workspaceId: input.scope.workspaceId, projectId: input.scope.projectId },
      { windowDays: input.adoptionOptions?.windowDays, topN: input.adoptionOptions?.topN, includeBench }
    ),
    stats: buildStats({ skills: rows, usage, curation }),
    rules: skillForgeRules,
    curationActions: dashboardActions(curation.actions)
  };
}

export function buildDemoSkillDashboard(reason: DataReason = "no-supabase-env"): SkillDashboardData {
  const scope: ResolvedScope = {
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    ownerId: "user_avenox",
    viewerOwnerId: "user_avenox",
    workspaceName: "Northwind",
    projectName: "Serai Agent Hub"
  };
  void reason;
  return buildSkillDashboardFromRecords({
    source: "demo",
    scope,
    candidates: demoDataset.skills,
    workspaceSettings: demoDataset.workspaces.find((workspace) => workspace.id === scope.workspaceId)?.settings,
    usage: demoDataset.skillUsage,
    clusters: demoDataset.skillForgeClusters,
    feedback: demoDataset.skillForgeFeedback,
    skillImprovements: demoDataset.skillImprovements,
    skillResourceVersions: demoDataset.resourceVersions.filter((version) => version.resourceKind === "skill"),
    resourceMarkings: demoDataset.resourceMarkings
      .filter((marking) => marking.resourceKind === "skill")
      .map((marking) => ({ resourceId: marking.resourceId, audience: marking.audience })),
    curationPlan: planSkillCuration({
      dataset: demoDataset,
      workspaceId: scope.workspaceId,
      projectId: scope.projectId
    })
  });
}

export function buildDemoForgeReviewMutation(
  input: SkillForgeReviewInput,
  reason: DataReason
): SkillMutationResult<{
  evaluation: SkillForgeEvaluation;
  reviewId?: string;
  candidate?: SkillCandidate;
}> {
  const evaluation = evaluateSkillForge({
    dataset: demoDataset,
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: input.actorId ?? "agent_codex",
    surface: input.surface ?? "codex",
    sessionId: input.sessionId ?? "session_skeleton",
    task: input.task ?? "Dashboard skill candidate review",
    loadedSkillNames: input.loadedSkillNames ?? ["serai-agent-bootstrap", "serai-skill-forge"],
    toolCallCount: input.toolCallCount,
    sourceReceiptIds: input.sourceReceiptIds,
    observations: input.observations,
    workflowSummary: input.workflowSummary ?? "Dashboard operator requested a Skill Forge review.",
    correction: input.correction,
    errorRecovery: input.errorRecovery,
    integrationPattern: input.integrationPattern,
    repoConvention: input.repoConvention,
    explicitHumanRequest: input.explicitHumanRequest ?? true
  });
  return {
    kind: "demo",
    reason,
    result: { evaluation },
    dashboard: buildDemoSkillDashboard(reason)
  };
}

export function buildDemoCurationMutation(
  input: SkillCurationInput,
  reason: DataReason
): SkillMutationResult<{ plan: SkillCurationPlan; runId?: string }> {
  const plan = planSkillCuration({
    dataset: demoDataset,
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    staleAfterDays: input.staleAfterDays,
    archiveAfterDays: input.archiveAfterDays
  });
  return {
    kind: "demo",
    reason,
    result: { plan },
    dashboard: buildDemoSkillDashboard(reason)
  };
}

export function buildDemoCandidateActionMutation(
  input: SkillCandidateActionInput,
  reason: DataReason
): SkillMutationResult<{ action: SkillCandidateActionInput["action"]; skillId: string }> {
  return {
    kind: "demo",
    reason,
    result: { action: input.action, skillId: input.skillId },
    dashboard: buildDemoSkillDashboard(reason)
  };
}

/**
 * The answer for a recommendation id that matches nothing in scope. The id is caller-supplied, so
 * it is never reflected into the message; callers branch on the stable `code`.
 */
export function skillRecommendationNotFound(): {
  kind: "error";
  message: string;
  status: number;
  errorOrigin: "intentional";
  code: string;
} {
  return {
    kind: "error",
    message: "Recommendation was not found in this scope.",
    status: 404,
    errorOrigin: "intentional",
    code: "recommendation_not_found"
  };
}

export function buildDemoRecommendationDismissal(
  input: SkillRecommendationDismissInput,
  reason: DataReason
): SkillMutationResult<{ dismissed: true; recommendationId: string; feedback: SkillForgeFeedback }> {
  const workspaceId = input.workspaceId ?? "ws_demo";
  const projectId = input.projectId ?? "proj_serai";
  const cluster = demoDataset.skillForgeClusters.find((item) => item.id === input.recommendationId && inScope(item, workspaceId, projectId));
  if (!cluster) {
    return skillRecommendationNotFound();
  }
  const tuning = resolveSkillForgeTuning(demoDataset, workspaceId, projectId);
  const result = applySkillForgeFeedback({
    workspaceId,
    projectId,
    clusterId: input.recommendationId,
    signalKind: input.signalKind ?? dominantClusterSignalKind(cluster),
    verdict: skillForgeFeedbackVerdictForDismissalReason(input.reason),
    reasonCode: input.reason,
    weights: tuning.weights,
    mergeThreshold: tuning.mergeThreshold
  });
  return {
    kind: "demo",
    reason,
    result: { dismissed: true, recommendationId: input.recommendationId, feedback: result.feedback },
    dashboard: buildDemoSkillDashboard(reason)
  };
}
