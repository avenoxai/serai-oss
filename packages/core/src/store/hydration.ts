import { hubStoreFacetNames, type HubStoreFacetName } from "./facets.js";
import {
  contextReadRequirementsForCliCommand,
  contextReadPreflightOptions,
  resolveContextReadRequirements,
  ContextReadRequirementError,
  type ContextReadRequirements
} from "../context/read-requirements.js";
export * from "../context/read-requirements.js";
// The transient-error predicate itself, NOT the Supabase re-export of it
// (`supabase/runtime-config.isTransientHydrationError` is a one-line delegate to exactly this
// function). Importing it through that module pulled `@supabase/supabase-js` — the whole
// Postgres client — onto every graph that reaches hydration, including the slim hook
// entrypoint, which never opens a Supabase connection. Ratcheted by
// `apps/cli/test/hook-import-graph.test.ts`.
import {
  isTransientInfrastructureError,
  storeDeadlineProvenance,
  type StoreDeadlineProvenance
} from "./transient-retry.js";
import type {
  ContextCollectionCount,
  ContextCollectionName,
  ContextHydrationCollectionStatus,
  ContextHydrationDiagnostics,
  ContextHydrationStatus,
  ContextHydrationTableStatus,
  HubDataset,
  ToolCatalogEntry,
  ToolEnrichmentRequest
} from "../types.js";

export type RuntimeHydrationReadStatus = ContextHydrationTableStatus;

export interface RuntimeHydrationDiagnostics {
  source: "derived" | "supabase";
  generatedAt: string;
  degraded: boolean;
  degradedFrom?: string;
  reason?: string;
  degradedFacets?: string[];
  /** Backend-owned evidence from the refresh that produced this exact projection. */
  readCoverage?: {
    workspaceId: string;
    projectId?: string;
    selectedSections: HubStoreHydrationFacetName[];
    appliedSections: HubStoreHydrationFacetName[];
    /** Reuse is recorded only after the backend validates its scope/freshness generation. */
    reusedSections: HubStoreHydrationFacetName[];
  };
  tables: RuntimeHydrationReadStatus[];
}

const datasetHydrationDiagnostics = new WeakMap<HubDataset, RuntimeHydrationDiagnostics>();

const contextHydrationCollections = [
  "contextSources",
  "documents",
  "memories",
  "memoryProviderConnections",
  "memoryOffloadCandidates",
  "goalProfiles",
  "facts",
  "skills",
  "skillForgeClusters",
  "skillImprovements",
  "soulProfiles",
  "soulEvents",
  "seatProfiles",
  "seatProfileEvents",
  "agentRegistrations",
  "mcpConnections",
  "latestVersions",
  "checkpoints",
  "tools",
  "approvals",
  "receipts"
] as const satisfies readonly ContextCollectionName[];

const hydrationTableCollections = {
  context_sources: "contextSources",
  documents: "documents",
  document_revisions: "documents",
  document_chunks: "documents",
  document_index_jobs: "documents",
  memories: "memories",
  memory_provider_connections: "memoryProviderConnections",
  memory_offload_candidates: "memoryOffloadCandidates",
  goal_profiles: "goalProfiles",
  facts: "facts",
  skill_candidates: "skills",
  skill_sync_state: "skills",
  skill_tombstones: "skills",
  skill_improvements: "skillImprovements",
  skill_forge_clusters: "skillForgeClusters",
  soul_profiles: "soulProfiles",
  soul_events: "soulEvents",
  seat_profiles: "seatProfiles",
  seat_profile_events: "seatProfileEvents",
  agent_registrations: "agentRegistrations",
  mcp_connections: "mcpConnections",
  resource_version_heads: "latestVersions",
  resource_versions: "latestVersions",
  checkpoints: "checkpoints",
  checkpoint_items: "checkpoints",
  tool_catalog_entries: "tools",
  project_tool_bindings: "tools",
  integration_connections: "tools",
  extension_catalog_entries: "tools",
  workspace_extension_installs: "tools",
  session_extension_activations: "tools",
  acp_sessions: "tools",
  acp_capability_snapshots: "tools",
  tool_trust_presets: "tools",
  capability_recipes: "tools",
  capability_recipe_versions: "tools",
  recipe_run_plans: "tools",
  agent_templates: "tools",
  agent_template_versions: "tools",
  agent_template_installs: "tools",
  approval_requests: "approvals",
  tool_call_receipts: "receipts"
} as const satisfies Record<string, ContextCollectionName>;

// These are current restrictions, not history. Omitting a more specific profile, deny
// rule, trust preset or explicit marking can widen a fallback. Histories such as
// hook_events, policy_decision_events and terminal approvals are intentionally absent.
const currentAuthorityTableSections: Readonly<Record<string, HubStoreHydrationFacetName>> = {
  // Surface binding requires knowing whether its actor match is unique.
  agent_identities: "kernel",
  agent_harness_profiles: "host",
  tool_trust_presets: "capabilities",
  policy_bundles: "policy",
  policy_rules: "policy",
  resource_scope_bindings: "resourceAudience",
  seat_templates: "workspace",
  workspace_tuning_overrides: "tuning"
};

const hydrationStatusRank = {
  empty: 0,
  complete: 1,
  windowed: 2,
  absent: 3,
  degraded: 4
} as const satisfies Record<ContextHydrationStatus, number>;

export function contextCollectionForHydrationTable(table: string): ContextCollectionName | undefined {
  return hydrationTableCollections[table as keyof typeof hydrationTableCollections];
}

function derivedHydrationStatus(count: ContextCollectionCount): ContextHydrationStatus {
  if (count.truncated) return "windowed";
  if (count.total === 0) return "empty";
  return "complete";
}

function strongerHydrationStatus(left: ContextHydrationStatus, right: ContextHydrationStatus): ContextHydrationStatus {
  return hydrationStatusRank[right] > hydrationStatusRank[left] ? right : left;
}

function normalizeHydrationTableStatus(status: RuntimeHydrationReadStatus): ContextHydrationTableStatus {
  const collection = status.collection ?? contextCollectionForHydrationTable(status.table);
  const facet = status.facet ?? currentAuthorityTableSections[status.table];
  return {
    table: status.table,
    status: status.status,
    returned: status.returned,
    ...(status.window !== undefined ? { window: status.window } : {}),
    ...(status.countsAsSaturation !== undefined
      ? { countsAsSaturation: status.countsAsSaturation }
      : {}),
    ...(status.reason ? { reason: status.reason } : {}),
    ...(facet ? { facet } : {}),
    ...(collection ? { collection } : {})
  };
}

function derivedCollectionHydration(count: ContextCollectionCount): ContextHydrationCollectionStatus {
  return {
    status: derivedHydrationStatus(count),
    returned: count.returned,
    total: count.total,
    ...(count.truncated ? { window: count.returned } : {})
  };
}

function mergeCollectionHydration(
  base: ContextHydrationCollectionStatus,
  table: ContextHydrationTableStatus
): ContextHydrationCollectionStatus {
  const tables = [...(base.tables ?? []), table];
  const status = strongerHydrationStatus(base.status, table.status);
  const window = Math.max(base.window ?? 0, table.window ?? 0);
  const reason = tables.find((candidate) => candidate.status === status && candidate.reason)?.reason ?? base.reason;
  return {
    status,
    returned: base.returned,
    total: base.total,
    ...(window > 0 ? { window } : {}),
    ...(reason ? { reason } : {}),
    tables
  };
}

export function setDatasetHydrationDiagnostics(
  dataset: HubDataset,
  diagnostics: RuntimeHydrationDiagnostics
): void {
  const degradedFacets = diagnostics.degradedFacets?.filter((facet, index, facets) => facet && facets.indexOf(facet) === index);
  datasetHydrationDiagnostics.set(dataset, {
    source: diagnostics.source,
    generatedAt: diagnostics.generatedAt,
    degraded: diagnostics.degraded,
    ...(diagnostics.degradedFrom ? { degradedFrom: diagnostics.degradedFrom } : {}),
    ...(diagnostics.reason ? { reason: diagnostics.reason } : {}),
    ...(degradedFacets?.length ? { degradedFacets } : {}),
    ...(diagnostics.readCoverage ? { readCoverage: {
      workspaceId: diagnostics.readCoverage.workspaceId,
      ...(diagnostics.readCoverage.projectId === undefined ? {} : { projectId: diagnostics.readCoverage.projectId }),
      selectedSections: [...diagnostics.readCoverage.selectedSections],
      appliedSections: [...diagnostics.readCoverage.appliedSections],
      reusedSections: [...diagnostics.readCoverage.reusedSections]
    } } : {}),
    tables: diagnostics.tables.map(normalizeHydrationTableStatus)
  });
}

export function getDatasetHydrationDiagnostics(dataset: HubDataset): RuntimeHydrationDiagnostics | undefined {
  return datasetHydrationDiagnostics.get(dataset);
}

/**
 * Validate actual backend read coverage before compiling or projecting context. Local primary
 * stores own their complete dataset; a Supabase projection needs backend observations. A mirror
 * reaches this boundary only after the runtime's scope, TTL, kernel and harness-profile readiness
 * gates, so its published snapshot is the complete local read authority for this operation.
 * This checks read availability, not source truth, permission grants or model correctness.
 */
export function enforceContextReadRequirements(
  dataset: HubDataset,
  requirements: ContextReadRequirements,
  backendKind: "in-memory" | "jsonl" | "sqlite" | "mirror" | "supabase",
  scope?: { workspaceId?: string; projectId?: string }
): { status: "complete" | "degraded"; missingOptionalSections: HubStoreHydrationFacetName[] } {
  const diagnostics = getDatasetHydrationDiagnostics(dataset);
  const coverage = diagnostics?.readCoverage;
  if (backendKind === "supabase" && !coverage) {
    throw new ContextReadRequirementError("authority-unobserved", requirements.requiredSections);
  }
  if (coverage && scope?.workspaceId) {
    const workspaceMatches = coverage.workspaceId === scope.workspaceId || dataset.workspaces.some(row =>
      row.id === coverage.workspaceId && row.slug === scope.workspaceId);
    const projectMatches = coverage.projectId === scope.projectId || dataset.projects.some(row =>
      row.workspaceId === coverage.workspaceId && row.id === coverage.projectId && row.slug === scope.projectId);
    if (!workspaceMatches || !projectMatches) {
      throw new ContextReadRequirementError("scope-mismatch", requirements.requiredSections);
    }
  }
  const degraded = new Set([
    ...(diagnostics?.degradedFacets ?? []),
    ...(diagnostics?.tables.filter(table =>
      (table.status === "degraded" || table.status === "absent") && table.facet
    ).map(table => table.facet!) ?? [])
  ]);
  const unavailableAuthority = requirements.requiredSections.filter(section => degraded.has(section));
  if (unavailableAuthority.length) throw new ContextReadRequirementError("authority-degraded", unavailableAuthority);
  // The tuning reader independently loads the active revision (limit 1, not a saturation
  // window). Its successful point result proves current tuning even when history is capped.
  const activeTuningRead = diagnostics?.tables.some(table => table.table === "workspace_tuning_overrides" &&
    table.countsAsSaturation === false && table.window === 1 && table.returned <= 1 &&
    ["empty", "complete", "windowed"].includes(table.status));
  const windowedAuthority = [...new Set(diagnostics?.tables.flatMap(table => {
    const section = currentAuthorityTableSections[table.table];
    return table.status === "windowed" && section && requirements.requiredSections.includes(section) &&
      !(section === "tuning" && activeTuningRead) ? [section] : [];
  }) ?? [])];
  if (windowedAuthority.length) throw new ContextReadRequirementError("authority-windowed", windowedAuthority);
  const available = coverage ? new Set([...coverage.appliedSections, ...coverage.reusedSections]) : undefined;
  const unobservedAuthority = available ? requirements.requiredSections.filter(section => !available.has(section)) : [];
  if (unobservedAuthority.length || diagnostics?.degraded && degraded.size === 0 && !coverage) {
    throw new ContextReadRequirementError("authority-unobserved", unobservedAuthority.length ? unobservedAuthority : requirements.requiredSections);
  }
  const missingOptionalSections = requirements.optionalSections.filter(section =>
    degraded.has(section) || available !== undefined && !available.has(section));
  const missingOptionalTables = diagnostics?.tables.some(table => table.status === "absent" || table.status === "degraded") === true;
  const incomplete = missingOptionalSections.length > 0 || missingOptionalTables || diagnostics?.degraded === true;
  if (diagnostics && incomplete) {
    setDatasetHydrationDiagnostics(dataset, {
      ...diagnostics,
      degraded: true,
      reason: diagnostics.reason ?? "context_read_incomplete",
      degradedFacets: [...new Set([...(diagnostics.degradedFacets ?? []), ...missingOptionalSections])]
    });
  }
  return { status: incomplete ? "degraded" : "complete", missingOptionalSections };
}

/** Clone a dataset without widening WeakMap-backed hydration evidence to implicit completeness. */
export function cloneDatasetWithHydrationDiagnostics(dataset: HubDataset): HubDataset {
  const clone = structuredClone(dataset) as HubDataset;
  const diagnostics = getDatasetHydrationDiagnostics(dataset);
  if (diagnostics) setDatasetHydrationDiagnostics(clone, diagnostics);
  return clone;
}

export function setDatasetHydrationFailureDiagnostics(
  dataset: HubDataset,
  input: {
    generatedAt: string;
    error: unknown;
    source?: RuntimeHydrationDiagnostics["source"];
    facet?: string;
    table?: string;
    tables?: RuntimeHydrationReadStatus[];
  }
): void {
  const current = getDatasetHydrationDiagnostics(dataset);
  const errorClass = input.error instanceof Error && input.error.name
    ? input.error.name
    : "UnknownError";
  const tables = [...(input.tables ?? current?.tables ?? [])];
  if (input.table) {
    tables.push({
      table: input.table,
      status: "degraded",
      returned: 0,
      reason: input.error instanceof Error ? input.error.message : String(input.error),
      ...(input.facet ? { facet: input.facet } : {})
    });
  }
  const degradedFacets = [
    ...(input.tables ? [] : current?.degradedFacets ?? []),
    ...(input.facet ? [input.facet] : [])
  ];
  setDatasetHydrationDiagnostics(dataset, {
    source: input.source ?? current?.source ?? "derived",
    generatedAt: input.generatedAt,
    degraded: true,
    degradedFrom: errorClass,
    reason: "hydration-failure",
    ...(degradedFacets.length > 0 ? { degradedFacets } : {}),
    tables
  });
}

// Facets/tables whose degraded hydration makes an EMPTY execution read ambiguous: when the
// runs/workflow_tasks/delegation rows never arrived, "no matching row in the dataset" is not
// evidence of absence. Delegation read paths consult this before converting a miss into
// "not found in scope" — the conversion that produced the 5eac01df false negatives.
const EXECUTION_READ_DEGRADED_FACETS = ["execution", "executionControl", "executionEvents"] as const;
const EXECUTION_READ_DEGRADED_TABLES = new Set([
  "runs",
  "run_events",
  "workflow_tasks",
  "workflow_schedules",
  "delegation_records",
  "delegation_messages"
]);

/**
 * Returns the degraded facet (or table) name when the LAST hydration of this dataset degraded
 * an execution-family read, else undefined. A dataset with no stamped diagnostics (in-memory,
 * JSONL, demo) is authoritative truth and always returns undefined.
 */
export function executionReadDegradedFacet(dataset: HubDataset): string | undefined {
  const diagnostics = getDatasetHydrationDiagnostics(dataset);
  if (!diagnostics?.degraded) return undefined;
  const fromFacets = diagnostics.degradedFacets?.find((facet) =>
    (EXECUTION_READ_DEGRADED_FACETS as readonly string[]).includes(facet)
  );
  if (fromFacets) return fromFacets;
  const fromTables = diagnostics.tables.find((table) =>
    table.status === "degraded" &&
    ((table.facet !== undefined && (EXECUTION_READ_DEGRADED_FACETS as readonly string[]).includes(table.facet)) ||
      EXECUTION_READ_DEGRADED_TABLES.has(table.table))
  );
  return fromTables?.facet ?? fromTables?.table;
}

export function buildContextHydrationDiagnostics(
  dataset: HubDataset,
  counts: Record<ContextCollectionName, ContextCollectionCount>,
  generatedAt: string
): ContextHydrationDiagnostics {
  const runtime = getDatasetHydrationDiagnostics(dataset);
  const tables = runtime?.tables.map(normalizeHydrationTableStatus) ?? [];
  const collections: Partial<Record<ContextCollectionName, ContextHydrationCollectionStatus>> = {};
  for (const collection of contextHydrationCollections) {
    const base = derivedCollectionHydration(counts[collection]);
    collections[collection] = tables
      .filter((table) => table.collection === collection)
      .reduce((status, table) => mergeCollectionHydration(status, table), base);
  }
  // Absent runtime diagnostics on a non-hydrating backend (in-memory/demo/JSONL) mean the
  // counts were derived directly from the live dataset — that is healthy truth, not an unknown.
  // Hydrating backends can no longer be silently diagnostics-free: hard refresh failures stamp
  // failure diagnostics before propagating (setDatasetHydrationFailureDiagnostics).
  return {
    source: runtime?.source ?? "derived",
    generatedAt: runtime?.generatedAt ?? generatedAt,
    degraded: runtime?.degraded ?? false,
    ...(runtime?.degradedFrom ? { degradedFrom: runtime.degradedFrom } : {}),
    ...(runtime?.reason ? { reason: runtime.reason } : {}),
    ...(runtime?.degradedFacets?.length ? { degradedFacets: runtime.degradedFacets } : {}),
    collections,
    ...(tables.length > 0 ? { tables } : {})
  };
}

export const hubStoreHydrationFacetNames = [
  ...hubStoreFacetNames,
  "documents",
  "contextSources",
  "retrieval",
  "memory",
  "skills",
  "skillForgeObservationWindow",
  "skillForgeObservations",
  "skillUsage",
  "worklog",
  "scratchpad",
  "metrics",
  "goals",
  "operations",
  "handoffs",
  "executionControl",
  "executionEvents",
  "tuning",
  "approvals",
  "receipts",
  "policy",
  "resourceAudience",
  "encryption",
  "versionLedger"
] as const;

export type HubStoreHydrationFacetName = typeof hubStoreHydrationFacetNames[number];
export type HubStoreHydrationSections = HubStoreHydrationFacetName[] | undefined;

/**
 * The facets the sync daemon may republish from the previous mirror snapshot when their read
 * degrades (REFRESH-TIMEOUT-0925). The collections each one assigns are listed beside the refresh
 * code (`MIRROR_CARRY_FORWARD_FACET_COLLECTIONS` in supabase/refresh-config.ts), whose type requires
 * exactly these keys. The names live here so the slim hook can recognise a carried facet in a
 * snapshot header without linking the Supabase refresh configuration.
 */
export const MIRROR_CARRY_FORWARD_FACETS = [
  "skillForgeObservationWindow",
  "retrieval",
  "documents"
] as const satisfies readonly HubStoreHydrationFacetName[];

export interface HydrationOperationInput {
  command?: string;
  toolName?: string;
  eventName?: string;
}

export interface RefreshableHydrationStore {
  refresh?: (
    input?: { workspaceId?: string; projectId?: string; runId?: string; sinceSequence?: number },
    options?: {
      sections?: HubStoreHydrationFacetName[];
      degradeOnError?: boolean;
      requiredSections?: HubStoreHydrationFacetName[];
      transientRetry?: TransientHydrationRetryOptions;
      hydrationBudgetMs?: number;
      quietDegrade?: boolean;
    }
  ) => Promise<unknown>;
}

export interface TransientHydrationRetryOptions {
  retries: number;
  baseMs: number;
  jitterMs: number;
  /**
   * W-36-16: the TOTAL wall-clock budget for the whole hydration OPERATION, shared by every
   * attempt — queueing, query, retries and the backoff between them.
   *
   * Without it a retried hydration silently multiplied its own deadline: `retryTransientHydration`
   * re-invokes `store.refresh` with the same `hydrationBudgetMs`, so a verb carrying the 8 s read
   * budget and one jittered retry could spend 8 s + up to 5 s of backoff + another FRESH 8 s. The
   * caller asked for one 8 s operation and got a ~21 s one.
   *
   * Optional, and absent means "no operation deadline" — exactly the pre-W-36-16 posture for a
   * verb that declares no budget. `normalizeTransientHydrationRetryOptions` deliberately does NOT
   * carry it: that projection feeds `hydrationFlightPolicyKey`, where the budget is already keyed
   * separately as `hydrationBudgetMs`.
   */
  budgetMs?: number;
}

function normalizedEffectiveRetryCount(value: number): number {
  // retryTransientHydration historically treats NaN and +Infinity as unbounded because
  // `attempt >= value` never becomes true. Preserve that execution contract explicitly while
  // collapsing every non-positive value (including -Infinity) to the same zero-retry posture.
  if (Number.isNaN(value) || value === Number.POSITIVE_INFINITY) return Number.POSITIVE_INFINITY;
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.ceil(value);
}

function normalizedRetryDelayMs(value: number): number {
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

/** Runtime-effective retry posture shared by execution and hydration-flight identity. */
export function normalizeTransientHydrationRetryOptions(
  options: TransientHydrationRetryOptions
): TransientHydrationRetryOptions {
  const retries = normalizedEffectiveRetryCount(options.retries);
  if (retries === 0) return { retries: 0, baseMs: 0, jitterMs: 0 };
  return {
    retries,
    baseMs: normalizedRetryDelayMs(options.baseMs),
    jitterMs: normalizedRetryDelayMs(options.jitterMs)
  };
}

export interface StoreHydrationFailureInput {
  facet: HubStoreHydrationFacetName;
  table?: string;
  message?: string;
  cause?: unknown;
  workspaceId?: string;
  projectId?: string;
}

export class StoreHydrationError extends Error {
  readonly code = "store_hydration_failed";
  readonly facet: HubStoreHydrationFacetName;
  readonly table?: string;
  readonly workspaceId?: string;
  readonly projectId?: string;
  readonly deadline?: StoreDeadlineProvenance;
  override readonly cause?: unknown;

  constructor(input: StoreHydrationFailureInput) {
    const causeMessage = input.message ?? (input.cause instanceof Error ? input.cause.message : input.cause ? String(input.cause) : "unknown failure");
    super(`store hydrate failed for facet ${input.facet}${input.table ? ` table ${input.table}` : ""}: ${causeMessage}`);
    this.name = "StoreHydrationError";
    this.facet = input.facet;
    this.table = input.table;
    this.workspaceId = input.workspaceId;
    this.projectId = input.projectId;
    this.cause = input.cause;
    this.deadline = storeDeadlineProvenance(input.cause);
  }
}

export function isStoreHydrationError(error: unknown): error is StoreHydrationError {
  return error instanceof StoreHydrationError ||
    Boolean(error && typeof error === "object" && (error as { code?: unknown }).code === "store_hydration_failed");
}

export function hydrationErrorPayload(error: unknown): Record<string, unknown> | undefined {
  if (!isStoreHydrationError(error)) return undefined;
  return {
    code: error.code,
    facet: error.facet,
    table: error.table,
    workspaceId: error.workspaceId,
    projectId: error.projectId,
    deadline: error.deadline
  };
}

export function tableFromSelectError(error: unknown): string | undefined {
  const message = error instanceof Error ? error.message : String(error);
  return message.match(/^([a-z0-9_]+) select failed:/i)?.[1];
}

function sections(...items: HubStoreHydrationFacetName[]): HubStoreHydrationFacetName[] {
  return [...new Set(items)];
}

const KERNEL = sections("kernel");
const AGENT_FIRST_READ = sections("kernel", "host");
const RECEIPT_WRITE = sections("kernel", "receipts");
const APPROVAL_WRITE = sections("kernel", "approvals", "receipts");
const DOCUMENT_READ = sections("kernel", "documents", "retrieval", "resourceAudience");
// `vault status --health` counts the documents the actor may read (canReadDocument), the same
// decision the gardener makes, so the diet names the gardener's visibility inputs itself rather
// than leaning on the refresh chokepoint that adds markings to any gated facet. `retrieval` is
// left out on purpose: the health summary uses the pure assessment and writes no retrieval receipt.
const VAULT_STATUS_READ = sections("kernel", "documents", "resourceAudience");
const DOCUMENT_WRITE = sections("kernel", "documents", "receipts", "versionLedger", "resourceAudience", "workspace");
const EXECUTION_READ = sections("kernel", "execution");
const EXECUTION_WRITE = sections("kernel", "execution", "receipts");
const WORKLOG_READ = sections("kernel", "worklog");
// Delegation writes mint a receipt, but they never SCAN the receipt ledger: the chain head is
// a keyed indexed read (supabase/repositories/receipts.ts appendReceipt), and every snapshot
// read on these paths is a point lookup by id that refresh.ts now keyed-preloads alongside the
// executionControl rows. Carrying the full `receipts` facet here meant hydrating
// tool_call_receipts — 71,945 rows / 129 MB and growing monotonically with hub usage — inside
// the default 1500ms SERAI_SUPABASE_TIMEOUT_MS, so `fleet launch`, `delegate-batch`, and
// previously the task:ask/answer/advise/ack family failed as `backend_unavailable`
// while reporting retryable:true. Same narrowing run_events already got.
// Gate creation reads active workspace TTL tuning without pulling the governance receipt ledger.
const DELEGATION_WRITE = sections("kernel", "executionControl", "approvals", "capabilities", "tuning");
// Metric-snapshot schedules count open scratchpad notes in buildMetricSnapshotBatch.
const SCHEDULE_EXECUTE = sections(...DELEGATION_WRITE, "metrics", "host", "skills", "skillUsage", "retrieval", "scratchpad");
const SKILL_FORGE = sections("kernel", "skills", "skillForgeObservationWindow", "skillUsage", "goals", "memory", "receipts");
const DECLARED_NO_SKILL_FORGE = SKILL_FORGE.filter((section) => section !== "skillForgeObservationWindow");
const SKILL_FORGE_HISTORY = sections("kernel", "skills", "skillForgeObservations", "skillUsage", "goals", "memory", "receipts");
// The two labels that write a skill BODY (`hub skill save` / `hub_skill_save`, and the body-less
// `add-skill` proposal that shares `addAgentSkill`). SKILL_FORGE alone is not enough for a WRITE:
// - `host` carries `agent_harness_profiles`. `addAgentSkill` resolves the activation policy through
//   `resolveSkillActivationPolicy`, whose FIRST source is the scoped harness profile's
//   `rules.skillActivationMode`; the verdict is stamped on the row (`evidence.activationPolicy`)
//   and explained in the agent-facing `reason`. Without the facet that profile is invisible and the
//   resolver falls through to workspace settings and then to the `manual-review` default — so on
//   live Supabase a workspace that configured autonomous activation has every authored body stamped
//   and explained as manual-review governance it never chose. The consequence here is AUDIT-ONLY and
//   that is the whole claim: `canAutonomouslyActivate` also ANDs `promotionGate.allowed`, which is
//   always false for a freshly minted candidate (SKR-39(c)), so no hydration list can make an
//   authored body activate. What the facet decides is whether the record of the decision is true.
// - `resourceAudience` carries `resource_scope_bindings` (→ `dataset.resourceMarkings`) and
//   `resource_share_grants`. `saveSkillBody` re-checks the READ predicate
//   (`isSkillLoadableByActor`) before overwriting an existing row, and that predicate degrades
//   OPEN without those rows: `resolveResourceMarking` falls back to a legacy marking derived from
//   the row's own scope, so a seat-private skill looks project-shared and the cross-seat overwrite
//   the gate exists to refuse is allowed through. A write gate that only holds on the in-memory
//   store is not a gate.
const SKILL_BODY_WRITE = sections(...SKILL_FORGE, "host", "resourceAudience");
// The bare `skill` verb is the LOAD entry point, not a forge read: `case "skill"` resolves an exact
// hub row and then re-enters the handler as `skill-use` / `skill-get` / `skill-find`. Hydration is
// chosen ONCE, by the entry label, so the delegates run on whatever this diet already fetched — and
// all three of them declare `resourceAudience`. Without it `resource_scope_bindings` /
// `resource_share_grants` arrive empty and `isSkillLoadableByActor` degrades OPEN:
// `resolveResourceMarking` synthesises a legacy marking from the row's own scope, so another seat's
// seat-private body reads as project-shared and `hub skill <slug>` serves it. Its own constant
// rather than widening SKILL_FORGE, which the forge/curation verbs share and do not load bodies.
// `host` is here for the SAME reason `skill-use` declares it: the delegated load mints
// `createSkillServeBoundaryCheckpoint`, whose `serveHintTelemetry` joins the load row back to the
// `hook_events` row that OFFERED the skill. Without the facet every load through the FRONT DOOR
// (`hub skill <slug>`, the form the verb's own help page publishes) lands claiming no hint preceded
// it — the hint→load adoption join then under-counts exactly the loads it most needs to see. A
// silent zero, not a degradation. The diet must be a superset of every verb it delegates to.
const SKILL_LOAD = sections(...SKILL_FORGE, "resourceAudience", "host");
const HOST_HOOK = sections("kernel", "host", "receipts");
const POLICY_HOOK = sections("kernel", "capabilities", "approvals", "receipts", "policy", "resourceAudience", "host");
// Full frame, compact preview and bootstrap requirements share one declaration.
const CONTEXT_READ = resolveContextReadRequirements().sections;
const SESSION_BOOT_READ = resolveContextReadRequirements({ mode: "bootstrap" }).sections;

// Governed invocation is deliberately split at the identity decision boundary. A selected
// refresh retains unselected facets, but a cold store has no prior projection, so phase one
// MUST name every facet its decision code reads. The repetition inspector consults the
// receipt ledger before policy evaluation; receipts are therefore decision state, not optional
// execution history.
export const GOVERNED_INVOCATION_PHASE_ONE_SECTIONS = sections(
  "kernel",
  "workspace",
  "capabilities",
  "policy",
  "resourceAudience",
  "receipts"
);

export const GOVERNED_INVOCATION_PHASE_TWO_SECTIONS = sections(
  "documents",
  "retrieval",
  "memory",
  "skills",
  "skillUsage",
  "worklog",
  "goals",
  "operations",
  "handoffs",
  "tuning",
  "approvals",
  "execution",
  "host",
  "encryption",
  "versionLedger"
);

export const GOVERNED_INVOCATION_FULL_SECTIONS = sections(
  ...GOVERNED_INVOCATION_PHASE_ONE_SECTIONS,
  ...GOVERNED_INVOCATION_PHASE_TWO_SECTIONS
);

// This is the old one-shot invocation diet. Keep it for import, whose implementation still
// consumes the complete cross-facet projection, while invoke-tool and hub_invoke_tool use the
// two-phase diet above.
const GOVERNED_TOOL_IMPORT = sections(
  "kernel",
  "documents",
  "retrieval",
  "memory",
  "skills",
  "skillUsage",
  "worklog",
  "goals",
  "handoffs",
  "approvals",
  "receipts",
  "policy",
  "resourceAudience",
  "capabilities",
  "workspace",
  "execution",
  "host",
  "encryption",
  "versionLedger"
);

export const GOVERNED_INVOCATION_PHASE_ONE_FACET_ACCESSES = {
  identityScope: sections("kernel", "workspace"),
  catalogBinding: sections("capabilities", "resourceAudience"),
  inspection: sections("receipts"),
  policy: sections("kernel", "capabilities", "policy", "resourceAudience")
} as const;

export function assertGovernedInvocationPhaseOneFacetAccess(
  accessed: readonly HubStoreHydrationFacetName[]
): void {
  const selected = new Set<HubStoreHydrationFacetName>(GOVERNED_INVOCATION_PHASE_ONE_SECTIONS);
  const phaseTwoRead = accessed.find((facet) => !selected.has(facet));
  if (phaseTwoRead) {
    throw new Error(
      `Governed invocation phase one consulted unselected facet "${phaseTwoRead}". ` +
      "Unselected facets read as empty; move this read after phase-two hydration or add the facet to phase one."
    );
  }
}

export interface GovernedInvocationPhaseTwoInput {
  tool: Pick<
    ToolCatalogEntry,
    "name" | "provider" | "riskLevel" | "requiresApproval" | "connectionId" | "integrationConnectionId" | "executorBackend"
  >;
  policyDecision: "allow" | "needs_approval";
  approvalId?: string;
  runId?: string;
  executorBackend?: ToolCatalogEntry["executorBackend"];
  hostTransport?: "offer";
  useOutboxLedger?: boolean;
  enrichment?: false | ToolEnrichmentRequest;
}

function nativeToolStateSections(toolName: string): HubStoreHydrationFacetName[] {
  if (toolName === "hub.get_agent_first_contract") return [];
  if (toolName.startsWith("hub.operation_") || toolName.startsWith("hub.dataset_")) {
    return sections("operations");
  }
  if (
    toolName.includes("document") ||
    toolName.includes("context_source") ||
    toolName === "hub.create_compaction_artifact"
  ) {
    return sections("documents", "retrieval");
  }
  if (toolName.includes("memory") || toolName === "hub.record_fact") {
    return sections("memory", "retrieval", "resourceAudience", "receipts", "executionControl");
  }
  if (toolName.includes("skill") || toolName.includes("forge")) {
    return sections("skills", "skillUsage", "memory", "goals");
  }
  if (toolName.includes("goal")) return sections("goals");
  if (toolName.includes("handoff")) return sections("handoffs");
  if (
    toolName.includes("workflow") ||
    toolName.includes("delegation") ||
    toolName.includes("run") ||
    toolName.includes("war_room") ||
    toolName.includes("trigger") ||
    toolName.includes("inbound_event")
  ) {
    return sections("execution", "tuning");
  }
  if (toolName.includes("resource_version") || toolName.includes("resource_promotion")) {
    return sections("versionLedger");
  }
  if (toolName.includes("encrypt") || toolName.includes("decrypt")) {
    return sections("encryption");
  }
  // Native handlers span many dataset domains. An unclassified handler must never run against
  // phase-two facets that merely look empty because they were not selected. Narrow identities
  // above as their dependencies are proven; until then, preserve the old full-diet truth after
  // the phase-one decision boundary.
  return [...GOVERNED_INVOCATION_PHASE_TWO_SECTIONS];
}

function enrichmentHydrationSections(
  request: GovernedInvocationPhaseTwoInput["enrichment"]
): HubStoreHydrationFacetName[] {
  if (request === false || request === undefined || request.mode === "off" || request.mode === undefined) return [];
  return sections(
    "documents",
    "retrieval",
    "memory",
    "skills",
    "skillUsage",
    "worklog",
    "goals",
    "handoffs",
    "approvals",
    "versionLedger"
  );
}

export function governedInvocationPhaseTwoSections(
  input: GovernedInvocationPhaseTwoInput
): HubStoreHydrationFacetName[] {
  const selected: HubStoreHydrationFacetName[] = [];
  const needsApproval = input.policyDecision === "needs_approval" || Boolean(input.approvalId);
  const backend = input.executorBackend ?? input.tool.executorBackend;
  const needsProviderState =
    input.tool.provider !== "native" ||
    Boolean(input.tool.connectionId || input.tool.integrationConnectionId) ||
    Boolean(backend && backend !== "direct") ||
    Boolean(input.hostTransport);

  if (input.tool.provider === "native") selected.push(...nativeToolStateSections(input.tool.name));
  if (needsApproval) selected.push("approvals", "encryption");
  if (needsProviderState) selected.push("host", "encryption");
  if (input.runId) selected.push("execution");
  if (input.useOutboxLedger) selected.push("execution");
  if (input.tool.riskLevel === "destructive") selected.push("versionLedger");
  const effectiveEnrichment =
    input.enrichment === undefined && input.tool.riskLevel === "destructive"
      ? { mode: "lean" as const }
      : input.enrichment;
  selected.push(...enrichmentHydrationSections(effectiveEnrichment));

  const phaseTwo = new Set<HubStoreHydrationFacetName>(GOVERNED_INVOCATION_PHASE_TWO_SECTIONS);
  return sections(...selected.filter((facet) => phaseTwo.has(facet)));
}

export async function hydrateGovernedInvocationPhaseTwo(
  store: RefreshableHydrationStore,
  scope: { workspaceId?: string; projectId?: string; runId?: string },
  input: GovernedInvocationPhaseTwoInput
): Promise<HubStoreHydrationFacetName[]> {
  const selected = governedInvocationPhaseTwoSections(input);
  // Passing no diet to refresh means full-workspace hydration. An identity that needs no
  // phase-two state must skip refresh, never call it with an empty/undefined diet.
  if (selected.length === 0 || !store.refresh) return selected;
  // Supabase partial refresh retains unselected collections. JSONL and memory have no
  // refresh method. Keep the decision/authorization facets fresh: kernel membership,
  // catalog bindings, policy, audience grants (including revocations/expiry), and receipt
  // replay/inspection state. Plain provider calls do not consume workspace presentation
  // rows (Souls, seats, registrations) after phase one. Native handlers and enrichment
  // can read those rows, so keep their existing freshness until audited individually.
  const reuseWorkspace = input.tool.provider !== "native"
    && input.tool.riskLevel !== "destructive"
    && (input.enrichment === undefined || input.enrichment === false || input.enrichment.mode === "off");
  const fresh = sections(
    ...GOVERNED_INVOCATION_PHASE_ONE_SECTIONS.filter((facet) => !reuseWorkspace || facet !== "workspace"),
    ...selected
  );
  await store.refresh(scope, { sections: fresh, requiredSections: fresh });
  return selected;
}
const WORKSPACE_MUTATION = sections("kernel", "workspace", "receipts");
const CAPABILITIES = sections("kernel", "capabilities");
const CAPABILITIES_WRITE = sections("kernel", "capabilities", "receipts", "approvals", "policy", "tuning");
// Portable templates now resolve and may materialize the complete governed puzzle:
// seats/Souls (workspace), goals/documents/skills, extensions/recipes/trust presets
// (capabilities), datasets/operations, schedules/tasks (execution), harness posture,
// approvals/policy, actor-visible document backrefs, and version/receipt ledgers.
// Loading only the June-era capabilities facet makes a live Supabase plan reason over
// empty dependency arrays and can falsely create, converge, or block resources.
const TEMPLATE_READ = sections("kernel", "capabilities", "documents", "resourceAudience");
const TEMPLATE_IMPORT = sections("kernel", "capabilities", "receipts", "versionLedger");
const TEMPLATE_LIFECYCLE = sections(
  "kernel",
  "workspace",
  "capabilities",
  "documents",
  "goals",
  "skills",
  "operations",
  "execution",
  "host",
  "approvals",
  "policy",
  "resourceAudience",
  "receipts",
  "versionLedger"
);
// `memory` routes through invokeGovernedCliTool("hub.record_memory"), which resolves the
// native tool from the hydrated tool catalog ("capabilities" → dataset.tools). Without it
// the live store leaves dataset.tools empty and the governed invoke false-blocks the
// catalogued tool with not_found ("Tool is not registered ...") — dogfood B7.
// "approvals" is the B13 fix: record_memory is requiresApproval, so an approved
// `--approvalId` re-invoke must resolve against dataset.approvals (validateApprovalForTool,
// approvals.ts). Without the facet in this CLI-dispatch diet the live refresh skips the
// approval_requests read entirely (supabase-store read() short-circuits any unselected
// facet to []), leaving dataset.approvals empty → false "Unknown approval id" on consume.
const MEMORY_WRITE = sections("kernel", "memory", "receipts", "capabilities", "approvals", "executionControl");
const MEMORY_LIFECYCLE_WRITE = sections(...MEMORY_WRITE, "resourceAudience");
const MEMORY_READ = sections("kernel", "memory", "resourceAudience");
const MEMORY_SEARCH = sections("kernel", "memory", "retrieval", "resourceAudience");
// `grant-share`/`revoke-share`/`promote-resource`/`approve-promotion` resolve the share
// target via resolveShareTarget (sharing/targets.ts), which looks each resource up in ITS
// OWN facet by kind: receipt→dataset.receipts, document/context-source→dataset.documents+
// contextSources ("documents"), memory/fact→dataset.memories+facts ("memory"),
// skill→dataset.skills ("skills"), tool/integration/mcp-connection→dataset.tools+
// integrations+mcpConnections ("capabilities"). Pre-fix the diet selected only receipts
// (+resourceAudience markings), so on the live store every unselected facet read short-
// circuited to [] (supabase-store read() skips any unselected facet) → resolveShareTarget
// threw "Unknown share target <kind>:<id>" for every shareable kind EXCEPT receipt — dogfood
// B15. "documents"/"memory"/"skills"/"capabilities" make all nine shareable kinds resolve;
// these are exactly (and only) the facets recordsForKind reads (actors come from "kernel").
const RESOURCE_AUDIENCE_WRITE = sections(
  "kernel",
  "resourceAudience",
  "receipts",
  "approvals",
  "documents",
  "memory",
  "skills",
  "capabilities"
);
// `version` routes through invokeGovernedCliTool("hub.record_resource_version"); same
// catalog-resolution requirement as MEMORY_WRITE above ("capabilities" → dataset.tools).
// checkpoint/rollback-plan/versions share this diet (version-ledger reads) and tolerate the
// extra cheap facet — keeping one coherent VERSIONING diet over a separate write variant.
// "approvals" is the B13 fix: record_resource_version is requiresApproval, so the approved
// `--approvalId` re-invoke must resolve against dataset.approvals — see MEMORY_WRITE.
const VERSIONING = sections("kernel", "versionLedger", "receipts", "capabilities", "approvals");
// `hub versions` returns snapshots, and a skill version carries the skill's body: the read gate
// (`isResourceVersionReadableByActor`) needs the skill row and its audience marking to decide, and
// refuses a skill version it cannot resolve — so the read diet hydrates both (adr-skill-body-ledger-v0).
const VERSIONS_READ = sections(...VERSIONING, "skills", "resourceAudience");
const SECRET_WRITE = sections("kernel", "receipts", "encryption");
// Operations Layer v1: the "operations" facet carries datasets/dataset_ingests/dataset_rows/
// operations/operation_dataset_links/operation_cycles. Governed writes route through
// invokeGovernedCliTool (hub.dataset_* / hub.operation_*), so like MEMORY_WRITE they need
// "capabilities" (native tool catalog resolution) and "approvals" (approved --approvalId
// re-invoke consumes against dataset.approvals). Create/update/set-status mint resource
// versions ("versionLedger"); cycle open/close/abandon also start/finish runs and mint/complete
// workflow tasks ("execution" → executionControl + executionEvents).
const OPERATIONS_READ = sections("kernel", "operations");
const OPERATIONS_GOVERNED_WRITE = sections("kernel", "operations", "receipts", "capabilities", "approvals", "versionLedger");
const OPERATION_CYCLE_WRITE = sections("kernel", "operations", "receipts", "capabilities", "approvals", "execution");
const VAULT_DOCUMENT_SYNC = DOCUMENT_WRITE;
const CONTEXT_STATS = sections("kernel", "documents", "retrieval", "receipts", "host", "skillUsage");
const HEALTH_READ = sections("kernel", "retrieval", "skills", "skillUsage", "receipts", "executionControl", "executionEvents");
// buildPolicyTimeline joins run/war-room events (executionEvents), approval requests,
// tool-call receipts, policy decisions, and hook events. Exact-session receipt reads
// are first-class timeline items even when no policy_decision_event was recorded, so
// omitting any consumed facet silently turns current governed calls into an empty result.
const POLICY_TIMELINE_READ = sections("kernel", "executionEvents", "approvals", "receipts", "policy", "host");
const MIRROR_SYNC = sections(...hubStoreHydrationFacetNames);
const SKILL_EMBED_BACKFILL = sections("kernel", "skills");
// Both spellings of the staleness+closeout doctor. One constant, two entries — see the comment at
// the `skill-doctor` key for why every facet here is load-bearing.
const SKILL_DOCTOR = sections(
  "kernel",
  "skills",
  "skillUsage",
  "host",
  "receipts",
  "skillForgeObservationWindow"
);
const SKILL_MERGE = sections("kernel", "skills", "skillUsage", "receipts", "versionLedger");
const SKILL_ROLLBACK = sections("kernel", "skills", "skillUsage", "resourceAudience", "receipts", "approvals", "versionLedger");

const CLI_COMMAND_SECTIONS: Record<string, HubStoreHydrationSections> = {
  "hub-token": KERNEL,
  status: sections("kernel", "approvals", "capabilities", "documents", "workspace", "encryption", "host", "receipts", "memory"),
  whoami: KERNEL,
  // The agent-first contract states the workspace's Jev consent, which lives on the global
  // all-surface harness profile ("host"). Without it the contract would read consent as off.
  "agent-first": AGENT_FIRST_READ,
  agents: KERNEL,
  "identify-agent": KERNEL,
  "agent-heartbeat": sections("kernel", "execution", "handoffs"),
  versions: VERSIONS_READ,
  version: VERSIONING,
  checkpoint: VERSIONING,
  "rollback-plan": VERSIONING,
  context: CONTEXT_READ,
  "context-stats": CONTEXT_STATS,
  "context-frame": CONTEXT_READ,
  start: SESSION_BOOT_READ,
  "session-start": SESSION_BOOT_READ,
  import: GOVERNED_TOOL_IMPORT,
  runs: EXECUTION_READ,
  "run-start": EXECUTION_WRITE,
  "run-event": EXECUTION_WRITE,
  "run-timeline": EXECUTION_READ,
  health: HEALTH_READ,
  "hub-health": HEALTH_READ,
  "policy-timeline": POLICY_TIMELINE_READ,
  // buildDiagnosticsBundle (+ buildPolicyTimeline, compactAgentWiring, compactConnectorReadiness)
  // reads runs/run_events/war_room ("execution"), resource_versions/checkpoints ("versionLedger"),
  // approval_requests ("approvals"), tool_call_receipts ("receipts"), policy_decision_events
  // ("policy"), hook_events/agent_harness_profiles ("host"), and tool_catalog/mcp/integration
  // ("capabilities"). Without these the Supabase backend skips the reads and the bundle reports
  // empty sections — the diet must declare every facet the bundle consumes.
  diagnostics: sections("kernel", "governance", "execution", "versionLedger", "approvals", "receipts", "policy", "host", "capabilities"),
  "run-finish": EXECUTION_WRITE,
  "run-fail": EXECUTION_WRITE,
  "run-cancel": EXECUTION_WRITE,
  // Reap reads runs/tasks/delegation messages (executionControl) plus delegate run events
  // (executionEvents, via the "execution" alias) for the stall evaluator, and appends
  // abandon-evidence receipts. Absent from this map it fell back to FULL-workspace hydration,
  // which timed out on the 2026-07-03 live workspace before the reap could even dry-run.
  "runs:reap": EXECUTION_WRITE,
  load: contextReadRequirementsForCliCommand("load")!.sections,
  delegate: DELEGATION_WRITE,
  "delegate-batch": DELEGATION_WRITE,
  "fleet:plan": KERNEL,
  "fleet:run": KERNEL,
  "fleet:attend": KERNEL,
  "fleet:resume": KERNEL,
  "fleet:halt": KERNEL,
  "fleet:launch": DELEGATION_WRITE,
  "fleet:conductor-daemon": sections("kernel", "execution", "receipts", "executionControl", "approvals", "capabilities", "tuning"),
  "fleet:status": EXECUTION_READ,
  "fleet:doctor": EXECUTION_READ,
  "fleet:hosts": KERNEL,
  "fleet:sync": KERNEL,
  "fleet:onboard": KERNEL,
  "fleet:remote": KERNEL,
  "fleet:collect": KERNEL,
  // G167: lane diagnostics derives touchedFiles from the lane's git diff and runs scoped
  // commands — it never reads the runtime store, so identity/scope is the whole need. Without
  // an entry it would fall through to full-workspace hydration (the runs:reap timeout class).
  "lane:diagnostics": KERNEL,
  "lane:env": EXECUTION_READ,
  "lane:status": EXECUTION_READ,
  "lane:note": EXECUTION_WRITE,
  "lane:artifact": EXECUTION_WRITE,
  "lane:done": EXECUTION_WRITE,
  // Authoritative keyed point operations load their task/run/message rows directly.
  // Dispatch needs identity/scope only; hydrating executionControl here recreates the
  // saturation failure these paths are designed to survive.
  "task-status": KERNEL,
  "task-claim": KERNEL,
  "task-complete": KERNEL,
  "task-cancel": EXECUTION_WRITE,
  "task:ask": KERNEL,
  "task:answer": KERNEL,
  "task:advise": KERNEL,
  "task:ack": KERNEL,
  "task:note": KERNEL,
  // brief/messages read the task, its delegation record and its message thread — all
  // executionControl. The wide `execution` alias also pulled executionEvents (run_events,
  // war_room_events), tables neither verb consumes, and a degrade on those turned an
  // otherwise-healthy keyed read into store_temporarily_unavailable while task-status
  // succeeded in the same second. Same narrowing delegate-batch already carries.
  "task:messages": sections("kernel", "executionControl"),
  // Delegation briefs select matching procedural-memory pointers from dataset.skills.
  // Without this facet a fresh CLI process silently renders the new pointer section empty.
  "task:brief": sections("kernel", "executionControl", "skills"),
  // claims-widen reads the task plus its fan-out siblings (executionControl) and mints one
  // receipt whose hash chains off dataset.receipts. It reads no runs or events. Having NO
  // entry at all left it on the full dispatch fallback, where executionEvents was
  // hard-required — so the verb documented as the remedy for a blocked lane died exactly
  // when a struggling hub made it necessary.
  "task:claims-widen": sections("kernel", "executionControl", "receipts"),
  "task:watch": EXECUTION_READ,
  "tasks-list": EXECUTION_READ,
  "tasks:list": EXECUTION_READ,
  schedules: EXECUTION_READ,
  "schedules-list": EXECUTION_READ,
  "schedules:list": EXECUTION_READ,
  "schedules-create": DELEGATION_WRITE,
  "schedules:create": DELEGATION_WRITE,
  "schedules-pause": EXECUTION_WRITE,
  "schedules:pause": EXECUTION_WRITE,
  "schedules-run-now": SCHEDULE_EXECUTE,
  "schedules:run-now": SCHEDULE_EXECUTE,
  "schedules-due": SCHEDULE_EXECUTE,
  "schedules:due": SCHEDULE_EXECUTE,
  "compaction-artifact": sections("kernel", "execution", "receipts"),
  acp: CAPABILITIES,
  "acp-descriptor": CAPABILITIES_WRITE,
  "acp-session": CAPABILITIES_WRITE,
  "acp-invoke": CAPABILITIES_WRITE,
  documents: DOCUMENT_READ,
  "document-create": DOCUMENT_WRITE,
  "document-update": DOCUMENT_WRITE,
  "document-move": DOCUMENT_WRITE,
  "document-content": DOCUMENT_READ,
  "document-context": DOCUMENT_READ,
  "document-search": DOCUMENT_READ,
  "document-reindex": sections("kernel", "documents"),
  "document-compile": DOCUMENT_WRITE,
  "document-lines": DOCUMENT_READ,
  "document-edit-lines": DOCUMENT_WRITE,
  "document-history": DOCUMENT_READ,
  "document-restore": DOCUMENT_WRITE,
  "document-archive": DOCUMENT_WRITE,
  "document-backlinks": DOCUMENT_READ,
  // Provenance joins each current revision's sourceReceiptId to its authoring receipt
  // (documents/queries.ts getDocumentProvenance). Without `receipts` every revision reports an
  // unknown author receipt on the live store (recorded: hydration-dispatch-observed.test.ts).
  "document-provenance": sections(...DOCUMENT_READ, "receipts"),
  "document-graph": DOCUMENT_READ,
  "document-gardener": DOCUMENT_READ,
  // Operations Layer v1 verbs (dataset/operation). Every label — dash, colon, and bare topic —
  // gets an explicit diet: a verb without an entry falls back to full-workspace hydration and
  // times out on production Postgres.
  datasets: OPERATIONS_READ,
  dataset: OPERATIONS_READ,
  "dataset:list": OPERATIONS_READ,
  "dataset:describe": OPERATIONS_READ,
  "dataset:query": OPERATIONS_READ,
  "dataset:create": OPERATIONS_GOVERNED_WRITE,
  "dataset:update": OPERATIONS_GOVERNED_WRITE,
  "dataset:ingest": OPERATIONS_GOVERNED_WRITE,
  "dataset:void-ingest": OPERATIONS_GOVERNED_WRITE,
  operations: OPERATIONS_READ,
  operation: OPERATIONS_READ,
  "operation:brief": OPERATIONS_READ,
  "operation:create": OPERATIONS_GOVERNED_WRITE,
  "operation:update": OPERATIONS_GOVERNED_WRITE,
  "operation:set-status": OPERATIONS_GOVERNED_WRITE,
  "operation:link-dataset": OPERATIONS_GOVERNED_WRITE,
  "operation:cycle-open": OPERATION_CYCLE_WRITE,
  "operation:cycle-close": OPERATION_CYCLE_WRITE,
  "operation:cycle-abandon": OPERATION_CYCLE_WRITE,
  goals: sections("kernel", "goals", "receipts"),
  goal: sections("kernel", "goals", "receipts", "versionLedger"),
  "goal-update": sections("kernel", "goals", "receipts", "versionLedger"),
  // "documents" is load-bearing, not decoration: goal-link resolves the link target out of the
  // hydrated dataset, so without the facet every `--resourceKind document` link would read
  // dataset.documents empty and fail as an unknown resource even with the switch case present.
  "goal-link": sections("kernel", "goals", "receipts", "versionLedger", "documents"),
  "goal-unlink": sections("kernel", "goals", "receipts", "versionLedger"),
  souls: sections("kernel", "workspace"),
  // `soul`/`soul-event` route through invokeGovernedCliTool (hub.create_soul_profile /
  // hub.record_soul_event); the governed invoke resolves the native tool from the hydrated
  // catalog ("capabilities" → dataset.tools), so the diet must include it or the live store
  // false-blocks the catalogued tool with not_found — dogfood B7 (same root cause as version/memory).
  // "approvals" is the B13 fix: these are requiresApproval, so an approved `--approvalId`
  // re-invoke must resolve against dataset.approvals on this CLI-dispatch consume path — see MEMORY_WRITE.
  soul: sections("kernel", "workspace", "receipts", "capabilities", "approvals"),
  "soul-event": sections("kernel", "workspace", "receipts", "capabilities", "approvals"),
  crew: sections("kernel", "workspace", "receipts"),
  "seat-profiles": sections("kernel", "workspace"),
  "seat-profile": sections("kernel", "workspace", "receipts"),
  "seat-profile-event": sections("kernel", "workspace", "receipts"),
  "seat-templates": sections("kernel", "workspace"),
  "seat-template": sections("kernel", "workspace", "receipts"),
  "seat-onboard": sections("kernel", "workspace", "receipts"),
  // Modes read/write tool_trust_presets ("capabilities") and agent_harness_profiles ("host");
  // without those facets mode:set/mode:clear see an empty preset slate and silently no-op
  // while still emitting an executed receipt.
  mode: sections("kernel", "policy", "capabilities", "host"),
  "mode:list": sections("kernel", "policy", "capabilities", "host"),
  "mode:set": sections("kernel", "policy", "capabilities", "host", "receipts"),
  "mode:show": sections("kernel", "policy", "capabilities", "host"),
  "mode:clear": sections("kernel", "policy", "capabilities", "host", "receipts"),
  // Coach's checkpoint nudge counts in-scope checkpoints ("versionLedger") and its receipt-pattern
  // teaching reads prior hook teaching events ("host"). Without them the live nudge fires on every
  // destructive run as if no checkpoint existed (recorded: hydration-dispatch-observed.test.ts).
  coach: sections("kernel", "goals", "skills", "receipts", "host", "versionLedger"),
  "coach:list": sections("kernel", "goals", "skills", "receipts", "host", "versionLedger"),
  "coach:cards": sections("kernel"),
  "coach:card": sections("kernel"),
  "coach:adoption": sections("kernel", "goals", "skills", "receipts", "host"),
  "coach:dismiss": sections("kernel", "goals", "skills", "receipts"),
  "coach:off": sections("kernel", "goals", "skills", "receipts"),
  "coach:on": sections("kernel", "goals", "skills", "receipts"),
  "bind-agent": WORKSPACE_MUTATION,
  "revoke-binding": WORKSPACE_MUTATION,
  "promote-resource": RESOURCE_AUDIENCE_WRITE,
  "approve-promotion": RESOURCE_AUDIENCE_WRITE,
  "grant-share": RESOURCE_AUDIENCE_WRITE,
  "revoke-share": RESOURCE_AUDIENCE_WRITE,
  "record-contribution": RESOURCE_AUDIENCE_WRITE,
  "create-crew": RESOURCE_AUDIENCE_WRITE,
  "add-crew-member": RESOURCE_AUDIENCE_WRITE,
  "war-room-emit": sections("kernel", "execution", "resourceAudience", "receipts"),
  "war-room-snapshot": sections("kernel", "execution", "resourceAudience"),
  // Intake resolves canonical deduplication in the repository, and tool correlation is a scoped
  // recent-note lookup there. Append-only writes need identity only; hydrating the historical
  // scratchpad before the write delays its ack. Read-modify-write variants still hydrate the
  // note facet before changing prior state.
  scratchpad: sections("kernel", "scratchpad"),
  "scratchpad:write": sections("kernel"),
  "scratchpad:list": sections("kernel", "scratchpad"),
  "scratchpad:resolve": sections("kernel", "scratchpad", "executionControl"),
  "scratchpad:reopen": sections("kernel", "scratchpad", "executionControl"),
  "scratchpad:merge": sections("kernel", "scratchpad", "executionControl"),
  "scratchpad:archive": sections("kernel", "scratchpad", "executionControl"),
  "scratchpad:delete": sections("kernel", "scratchpad", "executionControl"),
  // Reconciliation scans durable pending markers from scratchpad_notes, then point-loads only
  // the receipt ids embedded in those markers.
  "scratchpad:reconcile-audits": sections("kernel", "scratchpad", "executionControl"),
  // Unified intake verb serves three faces; the static diet is the union of the
  // scratchpad/tool-issue and harness-report diets so the harness-report face
  // keeps its stronger hydration contract (spr-unify W1b integration).
  "intake": sections("kernel", "scratchpad", "host", "receipts", "skills", "skillUsage"),
  "report-tool-issue": sections("kernel"),
  log: sections("kernel", "worklog"),
  worklog: WORKLOG_READ,
  triggers: EXECUTION_READ,
  "trigger-register": EXECUTION_WRITE,
  "inbound-events": EXECUTION_READ,
  "inbound-event": EXECUTION_WRITE,
  "agent-event": EXECUTION_WRITE,
  "harness-report": sections("kernel", "host", "receipts", "skills", "skillUsage"),
  registrations: sections("kernel", "workspace"),
  // listToolsForContext filters through the audience model: an explicit narrower marking on a tool
  // is honoured only when its markings/grants/crews are hydrated (recorded:
  // hydration-dispatch-observed.test.ts).
  tools: sections(...CAPABILITIES, "resourceAudience"),
  "tool:register": CAPABILITIES_WRITE,
  // Readiness (buildRecipeReadiness) resolves declared context sources ("contextSources") and required
  // skills ("skills") even on list/show; without them every such recipe reads as blocked on the
  // live store. The `recipes:list` / `recipes:show` spellings inherit the parent `recipes` diet
  // (recorded: hydration-dispatch-observed.test.ts).
  recipes: sections(...CAPABILITIES, "contextSources", "skills"),
  "recipes-list": sections(...CAPABILITIES, "contextSources", "skills"),
  "recipes-show": sections(...CAPABILITIES, "contextSources", "skills"),
  "recipes-validate": CAPABILITIES,
  "recipes-import": CAPABILITIES_WRITE,
  "recipes-export": CAPABILITIES,
  "recipes-plan-run": CAPABILITIES_WRITE,
  templates: CAPABILITIES,
  "templates-list": CAPABILITIES,
  "templates-show": TEMPLATE_READ,
  "templates-validate": CAPABILITIES,
  "templates-import": TEMPLATE_IMPORT,
  "templates-export": CAPABILITIES,
  "templates-plan-install": TEMPLATE_LIFECYCLE,
  "templates-install": TEMPLATE_LIFECYCLE,
  "templates-upgrade": TEMPLATE_LIFECYCLE,
  "templates-uninstall": TEMPLATE_LIFECYCLE,
  "templates-status": TEMPLATE_READ,
  tuning: sections("kernel", "governance", "approvals", "receipts", "versionLedger"),
  "tuning:show": sections("kernel", "governance", "versionLedger"),
  "tuning:propose": sections("kernel", "governance", "approvals", "receipts"),
  "tuning:activate": sections("kernel", "governance", "approvals", "receipts", "versionLedger"),
  "tuning:revisions": sections("kernel", "governance", "approvals", "receipts", "versionLedger"),
  "bench-stage-candidate": sections("kernel", "workspace", "governance", "approvals", "receipts", "versionLedger"),
  roi: RECEIPT_WRITE,
  "governance-roi": RECEIPT_WRITE,
  adoption: sections("kernel", "host", "receipts"),
  metrics: sections("kernel", "metrics"),
  "metrics:snapshot": sections("kernel", "metrics", "host", "receipts", "skills", "skillUsage", "retrieval", "execution"),
  "metrics:trend": sections("kernel", "metrics"),
  "invoke-tool": GOVERNED_INVOCATION_PHASE_ONE_SECTIONS,
  "enrichment-feedback": sections("kernel", "policy", "retrieval", "receipts"),
  handoffs: sections("kernel", "handoffs", "receipts"),
  "handoff-open": sections("kernel", "handoffs", "receipts", "resourceAudience"),
  "handoff-load": sections("kernel", "handoffs", "receipts", "resourceAudience"),
  approvals: APPROVAL_WRITE,
  // Requesting an approval validates the named tool against the catalog
  // ("capabilities") and evaluates the policy bundle ("policy"); without those
  // facets every request fails "Tool is not registered" even for catalogued tools.
  approval: sections("kernel", "approvals", "receipts", "capabilities", "policy"),
  "approval:sweep": APPROVAL_WRITE,
  "approval:deny-stale": APPROVAL_WRITE,
  "approval:decide": APPROVAL_WRITE,
  receipts: RECEIPT_WRITE,
  receipt: RECEIPT_WRITE,
  memory: MEMORY_WRITE,
  "memory:record": MEMORY_LIFECYCLE_WRITE,
  "memory:search": MEMORY_SEARCH,
  "memory:list": MEMORY_READ,
  // Delete reuses the catalogued/approval-gated record_memory route with a tombstone payload, so
  // it needs the same optional catalog/approval/receipt snapshot as record. Only kernel is hard-
  // required below; a transient memory/catalog miss degrades or fails closed instead of inventing
  // a successful delete.
  "memory:delete": MEMORY_LIFECYCLE_WRITE,
  // Both build the offload plan, whose scan targets are the enabled context sources ("contextSources");
  // without them the live plan silently falls back to generic targets (recorded:
  // hydration-dispatch-observed.test.ts).
  "mem0-status": sections("kernel", "memory", "contextSources"),
  "mem0-bootstrap": MEMORY_WRITE,
  "mem0-offload-plan": sections("kernel", "memory", "contextSources"),
  "mem0-offload": MEMORY_WRITE,
  "mem0-search": sections("kernel", "memory"),
  "mem0-import": MEMORY_WRITE,
  "mem0-detect": sections("kernel", "memory"),
  "sync-skills": sections("kernel", "skills", "skillUsage", "receipts", "encryption"),
  "hermes-pending": sections("kernel", "skills", "skillUsage", "receipts"),
  "hermes-pending:apply": sections("kernel", "skills", "skillUsage", "receipts"),
  "hermes-pending:drain": sections("kernel", "skills", "skillUsage", "receipts"),
  "sync-daemon": KERNEL,
  "sync-tick": MIRROR_SYNC,
  // skills-mode upserts agent_harness_profiles ("host") only; without an entry it fell
  // back to full-workspace hydration and timed out on the heavy skills facet
  // (skill_candidates carries vector(1536) embeddings + body blobs).
  "skills-mode": sections("kernel", "host"),
  "skill-activation-mode": sections("kernel", "host"),
  // Same shape: testing-stage flips one field of agent_harness_profiles ("host").
  "testing-stage": sections("kernel", "host"),
  // Same shape: jev-consent reads and writes rules.jev on the workspace control profile ("host").
  "jev-consent": sections("kernel", "host"),
  // D9 settings-only write (workspace settings + appended receipt) — keep it off the
  // heavy skills facet like the other mode verbs.
  "skill-closeout-enforcement": KERNEL,
  // D9 adoption readout: hook events (host) + usage/outcomes (skillUsage) + candidates
  // (skills) + forge receipts (receipts) are exactly the evidence families it projects.
  // The "reuse after content change" readout dates each skill's latest change from its resource
  // versions ("versionLedger") and contributions (audience, added with `skills`); without the ledger
  // it reports every change as unknown on the live store (recorded: hydration-dispatch-observed.test.ts).
  "skills-adoption": sections("kernel", "host", "skillUsage", "skills", "receipts", "versionLedger"),
  secret: SECRET_WRITE,
  skill: SKILL_LOAD,
  // `hub skill save` is the one verb that writes a BODY. Without its own entry the colon label fell
  // through to the parent `skill` diet (SKILL_FORGE — no `host`, no `resourceAudience`); see
  // SKILL_BODY_WRITE for what each of those two facets decides on this path. `add-skill` shares
  // `addAgentSkill` with it, so it shares the diet — one constant, because two literals drift.
  "skill:save": SKILL_BODY_WRITE,
  "add-skill": SKILL_BODY_WRITE,
  // Discovery reads use targeted skill_candidates selects in the CLI handler. Hydrating the
  // entire skills facet here downloads bodies, vector(1536) embeddings, and forge tables first.
  "skill-get": sections("kernel", "skillUsage", "resourceAudience"),
  "skill-list": sections("kernel", "resourceAudience"),
  "skill-find": sections("kernel", "resourceAudience"),
  // `host` carries `hook_events`, and the serve-boundary checkpoint this verb mints reads them:
  // `createSkillServeBoundaryCheckpoint` → `serveHintTelemetry` joins the load row back to the hook
  // event that OFFERED the skill (hintSelected/hintDelivered/selectionScore/annStatus/channel).
  // Without the facet every hub-served load lands claiming no hint preceded it, which is the exact
  // evidence the hint→load adoption join measures — a silent zero, not a degradation.
  "skill-use": sections("kernel", "skillUsage", "resourceAudience", "host"),
  "skill-apply": sections("kernel", "skills", "skillUsage", "resourceAudience", "receipts"),
  // `hub skill rate` reads HOOK EVENTS twice — to default `--session` to the id the harness last
  // recorded for this actor/surface, and to resolve the session's loaded-skill slugs that gate the
  // evidence-v2 load/application emissions. `hook_events` live in the `host` facet
  // (`supabase/refresh-config.ts` → `hook_events: ["host"]`), and without an entry here the label
  // fell back to the parent `skill` diet (SKILL_FORGE, no `host`): on live Supabase the default
  // never fired and every rating landed as a self-report with no load evidence.
  "skill:rate": sections("kernel", "skills", "skillUsage", "host", "resourceAudience", "receipts"),
  "skill-forge": SKILL_FORGE,
  "skill-forge-aggregate": SKILL_FORGE_HISTORY,
  "skill-forge-feedback": SKILL_FORGE,
  "skill-forge-dismiss": SKILL_FORGE,
  "skill-curation": SKILL_FORGE,
  // `hub skill doctor` renders the read-time closeout facts for the current session alongside the
  // staleness findings (autoskill-0912 W2-C renderer B), so it must see EVERY source the read-time
  // join reads — `renderSkillCloseoutFactsReport` prints absolute counts with no "partial" register,
  // so a facet the diet omits does not degrade the answer to unknown, it makes it FALSE.
  // - `host` carries `hook_events`: the session default (`skill:rate` carries it for the same two
  //   reasons) and the load boundary.
  // - `receipts` and `skillForgeObservationWindow` carry the other two work-evidence sources
  //   (`skill-closeout-enforcement.ts` reads PostToolUse hook events, skill-forge observations AND
  //   receipts). Without `receipts` a session that pushed a branch prints `governed work followed
  //   0×` and `linkedFailure` can never fire; the bounded `…Window` variant is the right slice for a
  //   read verb (`supabase/refresh-config.ts` maps both onto `skill_forge_observations`).
  "skill-doctor": SKILL_DOCTOR,
  "skill-rollback": SKILL_ROLLBACK,
  "skill:rollback": SKILL_ROLLBACK,
  // `hub skill doctor` (the parent-verb spelling) delegates to `skill-doctor` and must answer
  // byte-identically. Without its own entry the colon label fell through to the parent `skill` diet
  // (SKILL_FORGE — no `host`), so the two spellings hydrated different facets and could print
  // different closeout sections for the same session. It is the SAME constant on purpose: two
  // literals drift.
  "skill:doctor": SKILL_DOCTOR,
  "skill-improvements": sections("kernel", "skills", "receipts"),
  "skill-embed-backfill": SKILL_EMBED_BACKFILL,
  "skill-merge": SKILL_MERGE,
  "gardener-run": SKILL_FORGE_HISTORY,
  "skill-validate": sections("kernel", "skills"),
  "skill-install": sections("kernel", "skills", "receipts"),
  sources: sections("kernel", "documents"),
  vault: sections("kernel", "documents"),
  "vault-connect": DOCUMENT_WRITE,
  "vault:connect": DOCUMENT_WRITE,
  "vault-sync": VAULT_DOCUMENT_SYNC,
  "vault:sync": VAULT_DOCUMENT_SYNC,
  "vault-status": VAULT_STATUS_READ,
  "vault:status": VAULT_STATUS_READ,
  "vault-export": DOCUMENT_READ,
  "vault:export": DOCUMENT_READ,
  integrations: CAPABILITIES,
  catalog: CAPABILITIES,
  "register-mcp": CAPABILITIES,
  "mcp-tools": CAPABILITIES,
  "enable-connector": CAPABILITIES_WRITE,
  extensions: CAPABILITIES,
  "extensions-catalog": CAPABILITIES,
  "extensions:catalog": CAPABILITIES,
  "extensions-install": CAPABILITIES_WRITE,
  "extensions:install": CAPABILITIES_WRITE,
  "extensions-disable": CAPABILITIES_WRITE,
  "extensions:disable": CAPABILITIES_WRITE,
  "extensions-bind": CAPABILITIES_WRITE,
  "extensions:bind": CAPABILITIES_WRITE,
  "extensions-activate": CAPABILITIES_WRITE,
  "extensions:activate": CAPABILITIES_WRITE,
  "extensions-readiness": CAPABILITIES,
  "extensions:readiness": CAPABILITIES,
  members: WORKSPACE_MUTATION,
  seats: WORKSPACE_MUTATION,
  "invite-member": WORKSPACE_MUTATION,
  "activate-member": WORKSPACE_MUTATION,
  "change-role": WORKSPACE_MUTATION,
  "disable-member": WORKSPACE_MUTATION,
  projects: sections("kernel", "workspace"),
  elevation: sections("kernel", "resourceAudience"),
  "elevation-grant": RESOURCE_AUDIENCE_WRITE,
  "elevation-revoke": RESOURCE_AUDIENCE_WRITE,
  "create-project": sections("kernel", "workspace", "resourceAudience", "receipts"),
  "rename-project": sections("kernel", "workspace", "resourceAudience", "receipts"),
  // Supabase serves this command through readHooksTargeted: pre-hydrating `host` would pay for and
  // then post-filter the fixed recent-event window, which cannot satisfy an older --since bound.
  // Snapshot-only backends already hold their complete local host facet.
  hooks: sections("kernel"),
  "hooks:count": sections("kernel"),
  "hook-start": SESSION_BOOT_READ,
  "hook-prompt": sections("kernel", "goals", "skills", "skillUsage", "host", "receipts", "execution"),
  "hook-pretool": POLICY_HOOK,
  "hook-permission-request": POLICY_HOOK,
  "hook-posttool": sections("kernel", "capabilities", "receipts", "skills", "skillUsage", "host"),
  "hook-stop": sections("kernel", "skills", "skillUsage", "goals", "memory", "receipts", "host", "worklog", "execution"),
  "hook-precompact": sections("kernel", "skills", "skillUsage", "goals", "memory", "receipts", "host", "worklog", "execution"),
  "hook-subagent-start": sections("kernel", "receipts", "host"),
  "hook-subagent-stop": sections("kernel", "receipts", "host"),
  "hook-postcompact": CONTEXT_READ,
  encryption: sections("kernel", "encryption"),
  encrypt: sections("kernel", "encryption", "receipts"),
  // `decrypt` routes through invokeGovernedCliTool("hub.decrypt_payload"); the governed invoke
  // resolves the native tool from the hydrated catalog ("capabilities" → dataset.tools), so the
  // diet must include it or the live store false-blocks the catalogued tool with not_found —
  // dogfood B7. (`encrypt` calls encryptPayload() directly, no catalog resolution, so it stays lean.)
  // "approvals" is the B13 fix: decrypt_payload is requiresApproval, so the approved
  // `--approvalId` re-invoke must resolve against dataset.approvals on consume — see MEMORY_WRITE.
  decrypt: sections("kernel", "encryption", "receipts", "capabilities", "approvals"),
  join: sections("kernel", "agentLifecycle", "workspace", "receipts", "host"),
  connect: sections("kernel", "agentLifecycle", "workspace", "receipts", "contextSources"),
  disconnect: sections("kernel", "agentLifecycle", "workspace", "receipts"),
  init: sections("kernel", "workspace", "receipts"),
  onboard: sections("kernel", "workspace", "agentLifecycle", "receipts"),
  doctor: sections("kernel", "host", "skills", "resourceAudience"),
  update: sections("kernel", "host", "receipts"),
  "harness-version": sections("kernel", "host"),
  "bench-l2:frame-report": sections("kernel", "governance", "workspace"),
  "bench-l2-frame-report": sections("kernel", "governance", "workspace"),
  "bench-l2:knob-sweep": sections("kernel", "governance", "workspace", "approvals", "receipts", "versionLedger"),
  "bench-l2-knob-sweep": sections("kernel", "governance", "workspace", "approvals", "receipts", "versionLedger"),
  "bench-l2:paired-battery": sections("kernel"),
  "bench-l2-paired-battery": sections("kernel"),
  "bench-l2:promotion-record": sections("kernel"),
  "bench-l2-promotion-record": sections("kernel"),
  // Janitor reads approval + execution-control candidates and appends report/expiry receipts.
  // SQL retention uses the narrow Supabase RPC seam, so no heavy product facet is required.
  janitor: sections("kernel", "approvals", "receipts", "executionControl")
};

export function hydrationSectionsForHookEvent(eventName: string | undefined): HubStoreHydrationSections {
  switch (eventName) {
    case "PreToolUse":
    case "PermissionRequest":
      return POLICY_HOOK;
    case "PostToolUse":
      return sections("kernel", "capabilities", "receipts", "skills", "skillUsage", "host");
    case "SubagentStart":
    case "SubagentStop":
      return sections("kernel", "receipts", "host");
    case "UserPromptSubmit":
      return sections("kernel", "goals", "skills", "skillUsage", "host", "receipts", "execution");
    case "Stop":
      return CLI_COMMAND_SECTIONS["hook-stop"];
    case "PreCompact":
      return CLI_COMMAND_SECTIONS["hook-precompact"];
    case "SessionStart":
      return SESSION_BOOT_READ;
    case "PostCompact":
      return CONTEXT_READ;
    default:
      return undefined;
  }
}

/**
 * The FULL context-read diet, for store-level and non-CLI callers.
 *
 * `hydrationSectionsForCliCommand("context")` is CLI-command-scoped and now returns the
 * COMPACT diet by default (the `hub context` verb bounds its own payload). Store-level
 * context reads — `SupabaseHubStore.getContextAsync`, the MCP snapshot hydrate, and the MCP
 * domain refresh table — must NOT inherit that bound: they feed frames whose governance
 * facets (approvals, receipts, policy, capabilities, host, execution, worklog, handoffs,
 * skillUsage, workspace) are load-bearing. A cold MCP server that inherits the compact diet
 * builds frames with empty approvals/receipts/tool-catalog/mode. Call this instead.
 */
export function hydrationSectionsForContextRead(): HubStoreHydrationFacetName[] {
  return [...CONTEXT_READ];
}

/**
 * SP-8: verbs whose diet narrows once the caller named a taskId, because the task, its
 * delegation record and its whole message thread then arrive through ONE keyed point read
 * (`readWorkflowTaskPoint` → workflow_tasks/delegation_records/delegation_messages by id) that
 * already outranks the windowed facet projection. Each entry keeps only what the keyed read
 * genuinely cannot answer.
 *
 * `task:messages --taskId` used to hydrate the full workspace executionControl window (runs,
 * workflow_tasks, delegation_records, delegation_messages, trigger_registrations,
 * inbound_events, workflow_schedules) and then throw all of it away: the Supabase read path
 * arbitrates a task-keyed list through the point read unconditionally, because a non-empty
 * snapshot can still lag a newer committed message. Under load that hydration is exactly the
 * read that times out, so the verb went dark on a thread the keyed read could have served.
 *
 * Kernel stays: `assertCliDelegationReadAccess` resolves the caller's seat from
 * workspaces/members/actors, and `shouldRefreshSection` re-reads kernel on every refresh
 * regardless of the named diet anyway (refresh-config.ts). Dialogue point writes explicitly
 * skip the unused sessions window within kernel; keyed reads still verify their task rows.
 */
const CLI_TASK_KEYED_SECTIONS: Readonly<Record<string, readonly HubStoreHydrationFacetName[]>> = {
  "task:note": sections("kernel"),
  "task:messages": sections("kernel"),
  // SP-8-b: a single-task watch reads the same three tables by key, so it drops the whole
  // executionControl window with `task:messages` — but it is NOT kernel-only. Its payload also
  // carries run-event-derived fields the keyed read cannot serve: progress notes, the
  // sequence/`runBounds` cursor, and the delegate-silence liveness projection. Those come from
  // `run_events`, so `executionEvents` stays and only the control window goes.
  "task:watch": sections("kernel", "executionEvents")
};

/**
 * SP-8-b: what a task-keyed `task watch` tick may re-read. The watched task's own state arrives
 * through `readWorkflowTaskPoint`; the only facet a tick still has to pull is the run-event
 * window behind `newProgress`/`runBounds`/liveness. Dropping it entirely would freeze those
 * fields at the boot hydration — and a frozen last-delegate-event timestamp does not merely go
 * stale, it manufactures `silent` stalls that never happened.
 */
export const CLI_TASK_KEYED_WATCH_POLL_SECTIONS: readonly HubStoreHydrationFacetName[] =
  Object.freeze(sections("executionEvents"));

/**
 * W-36-14: one CLI verb's hydration decision, stated explicitly.
 *
 * The resolver used to answer with `HubStoreHydrationSections`, where `undefined` meant BOTH
 * "this verb declares no diet" and "hydrate every facet". Those are opposite intents, and the
 * ambiguity had a measured cost: a verb absent from `CLI_COMMAND_SECTIONS` fell through to the
 * unsectioned refresh — ~70 facet selects (`supabase/runtime-config.ts`) including the full
 * `skill_forge_observations` keyset walk (`supabase/refresh.ts`, which names this exact
 * fallthrough) — with no deadline, purely because nobody had written a diet for it.
 *
 * The plan makes the three outcomes distinguishable at the type level:
 * - `facets` — the verb declares exactly which facets it reads.
 * - `full`   — an unsectioned refresh AND a reason for it. Reachable ONLY through
 *              `FULL_HYDRATION_CLI_COMMANDS`; no other input can produce this variant.
 *              The allowlist is intentionally empty today.
 * - `none`   — core declares no diet for this label. It is never an instruction to hydrate
 *              everything. The CLI refuses a label that is not a command before any store or
 *              network access (`validateCliCommand`, ahead of store selection/auth/hydration),
 *              and bounds a real-but-undieted dispatch label to its parent diet
 *              (`fallbackDispatchHydrationSections`).
 */
export type CliHydrationPlan =
  | { kind: "none" }
  | { kind: "facets"; facets: HubStoreHydrationFacetName[] }
  | { kind: "full"; reason: string };

/** Full hydration requires an explicit operator-command reason; no command needs it today. */
export const FULL_HYDRATION_CLI_COMMANDS: Readonly<Record<string, string>> = Object.freeze({});

/**
 * The hydration plan for a CLI dispatch label. This is the authority; every other resolver in
 * this module is a projection of it.
 */
export function hydrationPlanForCliCommand(
  command: string,
  input: { eventName?: string; lifecycle?: string; verbose?: boolean; include?: unknown; resourceKind?: unknown; contextSnapshotId?: unknown; taskScoped?: boolean; noSkillReason?: unknown; skillCloseoutUnavailable?: unknown } = {}
): CliHydrationPlan {
  if (command === "skill-forge" && (typeof input.noSkillReason === "string" && input.noSkillReason.trim() || input.skillCloseoutUnavailable)) {
    return { kind: "facets", facets: [...DECLARED_NO_SKILL_FORGE] };
  }
  const contextRead = contextReadRequirementsForCliCommand(command, input);
  if (contextRead) return { kind: "facets", facets: [...contextRead.sections] };
  if (input.taskScoped === true) {
    const keyed = Object.hasOwn(CLI_TASK_KEYED_SECTIONS, command) ? CLI_TASK_KEYED_SECTIONS[command] : undefined;
    if (keyed) return { kind: "facets", facets: [...keyed] };
  }
  const direct = Object.hasOwn(CLI_COMMAND_SECTIONS, command) ? CLI_COMMAND_SECTIONS[command] : undefined;
  if (direct) return { kind: "facets", facets: [...direct] };
  if (command.startsWith("hook-")) {
    const hookSections = hydrationSectionsForHookEvent(input.eventName);
    if (hookSections) return { kind: "facets", facets: [...hookSections] };
    // Defence in depth: every currently dispatchable hook has a direct diet or known event.
    // Synthetic/future unknown events fail toward bounded context reads, with a deadline below.
    return { kind: "facets", facets: [...CONTEXT_READ] };
  }
  const declaredFull = Object.hasOwn(FULL_HYDRATION_CLI_COMMANDS, command) ? FULL_HYDRATION_CLI_COMMANDS[command] : undefined;
  if (declaredFull !== undefined) return { kind: "full", reason: declaredFull };
  return { kind: "none" };
}

/**
 * The legacy wire projection of the plan, for `store.refresh({ sections })`.
 *
 * `undefined` here still means "unsectioned refresh" to the Supabase backend, and it is
 * deliberately what BOTH `full` and `none` project to: `normalizeRefreshSections` collapses an
 * empty array back to `undefined` (refresh-config.ts), so the wire format simply cannot express
 * "hydrate nothing". The CLI validates commands before hydration and its bounded-fallback net
 * (`cliDispatchHydrationOptionsForLabel`), which keys on an absent/empty diet, catches
 * every real dispatch label that core has no entry for.
 */
export function hydrationSectionsForCliCommand(
  command: string,
  input: { eventName?: string; lifecycle?: string; verbose?: boolean; include?: unknown; resourceKind?: unknown; contextSnapshotId?: unknown; taskScoped?: boolean; noSkillReason?: unknown; skillCloseoutUnavailable?: unknown } = {}
): HubStoreHydrationSections {
  const plan = hydrationPlanForCliCommand(command, input);
  return plan.kind === "facets" ? plan.facets : undefined;
}

// Identity/policy facets that MUST hydrate for a command to act safely. Enrichment
// facets (documents/memory/skills/goals/retrieval/...) are deliberately NOT here, so a
// transient blip on them degrades to last-known-good instead of hard-failing the
// command. Same essential set the MCP hub_invoke_tool refresh uses (dogfood A1 follow-up).
//
// "approvals" + "policy" are named as FACETS, deliberately NOT the "governance" alias:
// shouldRefreshSection expands aliases inside requiredSections too, and governance ⊇
// approvals+receipts+policy+resourceAudience+encryption — naming it here silently
// hard-required tool_call_receipts (the hottest windowed audit table) for EVERY CLI
// command, so under pool saturation even append-only verbs died on a receipts read they
// never consumed (2026-07-10 fleet-load burst). Only the fail-safe halves stay required:
// acting on stale/empty policy or approval state could ALLOW what should block, while a
// degraded receipts/resourceAudience/encryption facet fails closed (append-only writes,
// not-found reads) and warns on stderr like every other enrichment facet.
export const CLI_DISPATCH_REQUIRED_REFRESH_SECTIONS: HubStoreHydrationFacetName[] = [
  "kernel",
  "approvals",
  "policy",
  "execution",
  "executionControl",
  "executionEvents",
  "capabilities",
  "host"
];

// CLI commands for which execution reads (runs/tasks/delegation state plus run/war-room event
// history) may degrade instead of hard-failing the command. On a workspace with a large run/task
// backlog these reads time out, and with execution universally required EVERY one bricked —
// `context`, `context-stats`, `context-frame`, `doctor`, etc. (dogfood 2026-06-25 A1 regression).
// Two classes qualify: pure READS that only DISPLAY execution state, and APPEND-ONLY writes that
// do not read-modify-write prior execution state (e.g. `scratchpad`, which mints a fresh note with
// a server-generated UUID and reads no existing run/task). For both, last-known-good/empty is
// acceptable; they degrade (a `[serai] refresh degraded` warning on stderr) rather than crash.
//
// Fail-safe by construction: anything NOT in this set keeps execution REQUIRED — so an
// execution-MUTATING command that depends on current state (task:answer, run-finish, delegate,
// runs:reap, …) never acts on a stale operational snapshot, and a read accidentally omitted here
// merely keeps the old crash (annoying, never a silent stale write). `kernel` stays required for
// every command, so identity/scope still resolve before an append.
const CLI_EXECUTION_OPTIONAL_COMMANDS = new Set<string>([
  "context", "context-frame", "context-stats",
  "status", "doctor", "diagnostics",
  "session-start", "start",
  "agents", "agent-first", "identify-agent", "whoami",
  "acp-descriptor", "acp-session",
  "runs", "run-timeline", "policy-timeline",
  // task:watch is a pure-read live-wait: it mutates nothing, its per-tick poll refresh
  // already degrades (POLL_REFRESH_HYDRATION_OPTIONS), and its boot anchor re-reads on the
  // first tick — so a degraded BOOT hydrate is safe. Keeping execution required here killed
  // the watch at startup under fleet load AFTER the tick-skip fix shipped (2026-07-10, second
  // burst): the dispatch hydrate hard-failed on runs before the loop ever ran.
  "tasks-list", "tasks:list", "task-status", "task:messages", "task:brief", "task:watch",
  // Pure notes read: pre-facet-split it rode executionControl's degrade allowance; the dedicated
  // scratchpad facet must keep that posture or `scratchpad list` hard-fails under hub load —
  // exactly the channel that must stay usable when the hub is struggling (review F2, 0821).
  "scratchpad:list",
  "fleet:plan", "fleet:status", "fleet:doctor", "lane:env", "lane:status", "lane:diagnostics",
  "schedules", "schedules-list", "schedules-due",
  "war-room-snapshot", "handoffs", "handoff-load",
  "receipts", "versions", "approvals",
  "goals", "documents", "document-search", "document-content", "document-history",
  "document-backlinks", "document-graph", "document-provenance",
  // Both doctor spellings: `commandVariantFor` mints `skill:doctor` for `hub skill doctor`, and a
  // label missing here keeps `execution` REQUIRED — so the two spellings would degrade differently
  // under hub load (the same reason `tasks-list`/`tasks:list` are both listed above).
  "skill-list", "skill-get", "skill-find", "skill-doctor", "skill:doctor",
  "mode:list", "mode:show", "coach:list", "coach:cards", "coach:card", "coach:adoption",
  // Append-only write: a new note with a fresh UUID, no read-modify-write on execution state.
  // The dogfood feedback channel must not be the thing that breaks under hub degradation.
  "scratchpad",
  "report-tool-issue",
  "log"
]);

const CLI_DISPATCH_REQUIRED_WITHOUT_EXECUTION: HubStoreHydrationFacetName[] =
  CLI_DISPATCH_REQUIRED_REFRESH_SECTIONS.filter((section) =>
    section !== "execution" && section !== "executionControl" && section !== "executionEvents" && section !== "scratchpad");

// These commands persist conclusions derived from the complete Forge corpus. They may still
// degrade unrelated enrichment facets, but history itself is an input precondition: accepting
// last-known-good or empty observations would mint partial clusters/recommendations as complete.
const CLI_COMPLETE_FORGE_HISTORY_COMMANDS = new Set<string>([
  "skill-forge-aggregate",
  "gardener-run"
]);
const CLI_COMPLETE_FORGE_HISTORY_REQUIRED_SECTIONS = sections(
  ...CLI_DISPATCH_REQUIRED_REFRESH_SECTIONS,
  "skillForgeObservations"
);

// Append-only feedback verbs go further: NOTHING beyond kernel is hard-required. They mint
// fresh rows (note + receipt, server-generated UUIDs), read no policy/approval state, and are
// exactly the verbs an agent fires at the moment the hub is struggling — the friction-logging
// channel must never be blocked by a heavyweight facet it does not consume (2026-07-10
// fleet-load burst: `scratchpad write` died on a required tool_call_receipts hydrate).
const CLI_APPEND_ONLY_KERNEL_REQUIRED_COMMANDS = new Set<string>([
  "scratchpad",
  "scratchpad:write",
  "report-tool-issue",
  "log"
]);
const CLI_SCRATCHPAD_READ_MODIFY_WRITE_COMMANDS = new Set<string>([
  "scratchpad:resolve",
  "scratchpad:reopen",
  "scratchpad:merge",
  "scratchpad:archive",
  "scratchpad:delete",
  "scratchpad:reconcile-audits"
]);
const CLI_SCRATCHPAD_READ_MODIFY_WRITE_REQUIRED_SECTIONS = sections(
  ...CLI_DISPATCH_REQUIRED_REFRESH_SECTIONS,
  "scratchpad"
);
const CLI_GOVERNED_INVOCATION_REQUIRED_SECTIONS = [...GOVERNED_INVOCATION_PHASE_ONE_SECTIONS];

const CLI_POINT_OPERATION_KERNEL_REQUIRED_COMMANDS = new Set<string>([
  "task-status",
  "task-claim",
  "task-complete",
  "task:note",
  "task:ask",
  "task:answer",
  "task:advise",
  "task:ack"
]);

// claims-widen writes, so it cannot simply degrade: the sibling-overlap scan is only correct
// against a COMPLETE workflowTasks projection (a partial one would miss a colliding lane and
// admit an overlapping claim), and its receipt hash chains off dataset.receipts. But it reads
// no events, policy, approvals, capabilities or host state — and requiring those is what made
// the documented remedy for a blocked lane die on an unrelated executionEvents blip.
const CLI_LANE_CLAIM_REQUIRED_COMMANDS = new Set<string>(["task:claims-widen"]);
const CLI_LANE_CLAIM_REQUIRED_SECTIONS = sections("kernel", "executionControl", "receipts");

// Memory lifecycle reads disclose degraded hydration in their payloads. Record/delete route
// through the governed tool path, which fails closed when optional policy/catalog state is not
// usable. In every case only identity/scope (kernel) should turn a transient facet outage into a
// hard hydration failure.
const CLI_MEMORY_KERNEL_REQUIRED_COMMANDS = new Set<string>([
  "memory:record",
  "memory:search",
  "memory:list",
  "memory:delete"
]);

export const DELEGATION_HYDRATION_TRANSIENT_RETRY: TransientHydrationRetryOptions = {
  retries: 1,
  baseMs: 2_000,
  jitterMs: 3_000
};

const TRANSIENT_HYDRATION_RETRY_CLI_COMMANDS = new Set<string>([
  "delegate",
  "delegate-batch",
  "task:watch",
  "task:note",
  "task:ask",
  "task:answer",
  // The three read/claim verbs a lane leans on hardest under fleet load had no
  // hydration-level retry at all, so a single transient facet failure killed the command
  // outright. The retry wraps only the refresh (apps/cli/src/runtime-store.ts), never the
  // command body, so the write verb cannot double-apply: hydration fails before the write.
  "task:brief",
  "task:messages",
  "task:claims-widen",
  "task-complete",
  "skill-forge",
  // Closeout hydration keeps the current-session evidence facets lean and leaves the historical
  // skillForgeObservations corpus to explicit Skill Forge/gardener aggregation. Ordinary Forge
  // evaluation hydrates only skillForgeObservationWindow. Retry transient
  // failures on the remaining closeout facets before degrading to last-known-good (2a0026cc).
  "hook-stop",
  "hook-session-end",
  "hook-precompact"
]);

const TRANSIENT_HYDRATION_RETRY_MCP_TOOLS = new Set<string>([
  "hub_delegate_task",
  "hub_delegate_batch",
  "hub_task_watch"
]);

const READ_HYDRATION_BUDGET_CLI_COMMANDS = new Set<string>([
  "context-frame",
  "session-start",
  "invoke-tool",
  "scratchpad",
  "scratchpad:write",
  "report-tool-issue",
  "memory:search",
  "memory:list",
  "skill-get",
  "skill-list",
  "skill-find",
  "metrics:trend"
]);

function cliReadHydrationBudgetMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env.SERAI_READ_HYDRATION_BUDGET_MS);
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 8_000;
}

/** Explicit exceptions preserve existing hydration until a measured deadline decision. */
export const CLI_HYDRATION_BUDGET_EXEMPT: Readonly<Record<string, string>> = Object.freeze({
  "acp-session": "Opening an ACP session is a lifecycle action, not a display-only read.",
  log: "Appending worklog history must not acquire a deadline from optional-execution membership."
});

/** Read/display and append-only diets may degrade, except the explicit lifecycle exemptions. */
const CLI_READ_SHAPED_HYDRATION_COMMANDS: ReadonlySet<string> = new Set<string>([
  ...CLI_EXECUTION_OPTIONAL_COMMANDS,
  ...READ_HYDRATION_BUDGET_CLI_COMMANDS
]);

export function isReadShapedHydrationCommand(command: string): boolean {
  return !Object.hasOwn(CLI_HYDRATION_BUDGET_EXEMPT, command) && CLI_READ_SHAPED_HYDRATION_COMMANDS.has(command);
}

/**
 * Per-command hydration budget overrides, in milliseconds.
 *
 * An entry is an EXPLICIT declaration that one verb needs a different deadline from the shared
 * default, and it may only WIDEN: `cliHydrationBudgetMsForCommand` takes the max of the override
 * and the default, so universalizing the default can never shorten a deadline a verb already had,
 * and an override can never be used to quietly starve a read. Empty today — no verb has been shown
 * to need more than the default — but the seam is the declared place for that evidence to land
 * rather than another hard-coded number at a call site.
 */
export const CLI_HYDRATION_BUDGET_OVERRIDES_MS: Readonly<Record<string, number>> = Object.freeze({});

/**
 * The hydration deadline for one CLI verb: an explicit override (widened to at least the default),
 * else the default for a read-shaped verb, else none.
 */
export function cliHydrationBudgetMsForCommand(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
  overrides: Readonly<Record<string, number>> = CLI_HYDRATION_BUDGET_OVERRIDES_MS,
  input: { eventName?: string } = {}
): number | undefined {
  const defaultMs = cliReadHydrationBudgetMs(env);
  const override = overrides[command];
  if (typeof override === "number" && Number.isFinite(override) && override > 0) {
    return Math.max(Math.floor(override), defaultMs);
  }
  const unknownHook = command.startsWith("hook-")
    && !Object.hasOwn(CLI_COMMAND_SECTIONS, command)
    && !hydrationSectionsForHookEvent(input.eventName);
  return isReadShapedHydrationCommand(command) || unknownHook ? defaultMs : undefined;
}

export function transientHydrationRetryOptionsForOperation(
  operation: HydrationOperationInput
): TransientHydrationRetryOptions | undefined {
  if (operation.command && TRANSIENT_HYDRATION_RETRY_CLI_COMMANDS.has(operation.command)) {
    return { ...DELEGATION_HYDRATION_TRANSIENT_RETRY };
  }
  if (operation.toolName && TRANSIENT_HYDRATION_RETRY_MCP_TOOLS.has(operation.toolName)) {
    return { ...DELEGATION_HYDRATION_TRANSIENT_RETRY };
  }
  return undefined;
}

export function transientHydrationRetryDelayMs(
  options: TransientHydrationRetryOptions,
  attempt: number,
  random: () => number = Math.random
): number {
  return options.baseMs * attempt + Math.floor(Math.max(0, random()) * options.jitterMs);
}

async function waitForTransientHydrationRetry(
  options: TransientHydrationRetryOptions,
  attempt: number,
  maxDelayMs?: number
): Promise<void> {
  const delayMs = transientHydrationRetryDelayMs(options, attempt);
  const bounded = maxDelayMs === undefined ? delayMs : Math.max(0, Math.min(delayMs, maxDelayMs));
  await new Promise((resolve) => setTimeout(resolve, bounded));
}

/** W-36-16: what one attempt of a retried hydration is allowed to know about the shared budget. */
export interface HydrationAttemptContext {
  /** 1-based attempt number; `1` is the first try, not a retry. */
  attempt: number;
  /**
   * What is LEFT of the operation budget for THIS attempt, or `undefined` when the operation
   * declares none. A retry never sees the full budget again — that is the whole contract.
   */
  remainingBudgetMs?: number;
}

function normalizedHydrationOperationBudgetMs(value: number | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined;
}

/**
 * Retry a hydration through the transient class, under ONE operation deadline.
 *
 * Three properties, each pinned by `hydration-deadline-contract.test.ts`:
 * - **Shared budget.** `options.budgetMs` is the budget for the whole operation. Every attempt is
 *   handed only what is left of it (`HydrationAttemptContext.remainingBudgetMs`); a retry never
 *   restarts the clock, and the backoff between attempts is capped by the remainder instead of
 *   being spent on top of it.
 * - **No retry past the deadline.** Once the budget is spent — before or after the backoff — the
 *   last error propagates instead of buying another full-length attempt.
 * - **No retry of a deterministic breach.** A `StoreTemporarilyUnavailableError` whose
 *   `retryDisposition` is `exhausted` (two authenticated query-timeout breaches of the same
 *   table/facet/deadline inside the decay window) is not transient by `isTransientInfrastructureError`,
 *   so it propagates on the first attempt. Re-running a query that is structurally too slow for
 *   the budget only burns the budget again seconds later.
 */
export async function retryTransientHydration<T>(
  run: (attempt: HydrationAttemptContext) => Promise<T>,
  options: TransientHydrationRetryOptions | undefined,
  clock: { now: () => number } = Date
): Promise<T> {
  const effectiveOptions = options
    ? normalizeTransientHydrationRetryOptions(options)
    : undefined;
  const budgetMs = normalizedHydrationOperationBudgetMs(options?.budgetMs);
  const startedAtMs = clock.now();
  const remainingBudgetMs = (): number | undefined =>
    budgetMs === undefined ? undefined : budgetMs - (clock.now() - startedAtMs);
  let attempt = 0;
  for (;;) {
    attempt++;
    const remaining = remainingBudgetMs();
    try {
      return await run({
        attempt,
        ...(remaining === undefined ? {} : { remainingBudgetMs: Math.max(1, remaining) })
      });
    } catch (error) {
      if (!effectiveOptions || attempt > effectiveOptions.retries || !isTransientInfrastructureError(error)) {
        throw error;
      }
      const beforeBackoff = remainingBudgetMs();
      // A fresh attempt here would silently double the deadline the caller asked for.
      if (beforeBackoff !== undefined && beforeBackoff <= 0) throw error;
      await waitForTransientHydrationRetry(effectiveOptions, attempt, beforeBackoff);
      const afterBackoff = remainingBudgetMs();
      if (afterBackoff !== undefined && afterBackoff <= 0) throw error;
    }
  }
}

// The hydration options the CLI `dispatch` path uses for EVERY command: the per-command
// facet diet plus a transient-degrade contract. Before this, dispatch passed only
// `{ sections }`, so a transient timeout on a non-essential facet hard-failed the whole
// command — most visibly bricking session-start (dogfood A1). Now a non-required facet
// degrades on transient or missing-schema errors; a required facet still throws. Pure-read commands
// additionally let `execution` degrade (see CLI_EXECUTION_OPTIONAL_COMMANDS).
export function cliDispatchHydrationOptions(
  command: string,
  input: { eventName?: string; lifecycle?: string; machineOutput?: boolean; verbose?: boolean; include?: unknown; resourceKind?: unknown; contextSnapshotId?: unknown; taskScoped?: boolean; noSkillReason?: unknown; skillCloseoutUnavailable?: unknown } = {}
): {
  sections: HubStoreHydrationSections;
  degradeOnError: true;
  requiredSections: HubStoreHydrationFacetName[];
  transientRetry?: TransientHydrationRetryOptions;
  hydrationBudgetMs?: number;
  quietDegrade?: boolean;
  skipSessionWindow?: boolean;
  contextReadRequirements?: ContextReadRequirements;
  forceFresh?: boolean;
} {
  const transientRetry = transientHydrationRetryOptionsForOperation({ command, eventName: input.eventName });
  const contextReadRequirements = contextReadRequirementsForCliCommand(command, input);
  // W-36-16: the deadline is now the default for every READ-SHAPED verb, not just the eleven that
  // named it, and an explicit override may only widen it.
  const hydrationBudgetMs = cliHydrationBudgetMsForCommand(command, process.env, CLI_HYDRATION_BUDGET_OVERRIDES_MS, input);
  // `quietDegrade` is deliberately NOT extended alongside the budget. It suppresses the
  // `[serai] refresh degraded` stderr warning, and it stays attached to exactly what it was
  // attached to before — machine output, the eleven explicitly-budgeted read verbs, and any verb
  // with a declared override. Universalizing the deadline must not also mute ~50 verbs' degrade
  // warnings; that would be a separate, unasked-for change to what an operator sees.
  const quietDegrade = input.machineOutput === true
    || READ_HYDRATION_BUDGET_CLI_COMMANDS.has(command)
    || Object.prototype.hasOwnProperty.call(CLI_HYDRATION_BUDGET_OVERRIDES_MS, command);
  return {
    sections: hydrationSectionsForCliCommand(command, input),
    degradeOnError: true,
    ...(contextReadRequirements ? { contextReadRequirements, forceFresh: true } : {}),
    requiredSections: contextReadRequirements
      ? [...contextReadRequirements.requiredSections]
      : command === "invoke-tool"
      ? CLI_GOVERNED_INVOCATION_REQUIRED_SECTIONS
      : CLI_COMPLETE_FORGE_HISTORY_COMMANDS.has(command)
      ? CLI_COMPLETE_FORGE_HISTORY_REQUIRED_SECTIONS
      : CLI_SCRATCHPAD_READ_MODIFY_WRITE_COMMANDS.has(command)
      ? CLI_SCRATCHPAD_READ_MODIFY_WRITE_REQUIRED_SECTIONS
      : CLI_APPEND_ONLY_KERNEL_REQUIRED_COMMANDS.has(command)
        || CLI_POINT_OPERATION_KERNEL_REQUIRED_COMMANDS.has(command)
        || CLI_MEMORY_KERNEL_REQUIRED_COMMANDS.has(command)
        ? sections("kernel")
        : CLI_LANE_CLAIM_REQUIRED_COMMANDS.has(command)
          ? CLI_LANE_CLAIM_REQUIRED_SECTIONS
          : CLI_EXECUTION_OPTIONAL_COMMANDS.has(command)
            ? CLI_DISPATCH_REQUIRED_WITHOUT_EXECUTION
            : CLI_DISPATCH_REQUIRED_REFRESH_SECTIONS,
    ...(hydrationBudgetMs ? { hydrationBudgetMs } : {}),
    ...(quietDegrade ? { quietDegrade: true } : {}),
    ...(["task:note", "task:ask", "task:answer", "task:advise", "task:ack"].includes(command)
      ? { skipSessionWindow: true }
      : {}),
    // The retry carries the SAME budget as the refresh it wraps, so both attempts share one
    // operation deadline instead of the retry starting a fresh one (see
    // `TransientHydrationRetryOptions.budgetMs`).
    ...(transientRetry
      ? { transientRetry: hydrationBudgetMs ? { ...transientRetry, budgetMs: hydrationBudgetMs } : transientRetry }
      : {})
  };
}

export function hydrationSectionsForMcpTool(toolName: string, input: Record<string, unknown> = {}): HubStoreHydrationSections {
  switch (toolName) {
    // Reads the Jev consent the contract states ("host") and appends its read receipt.
    case "hub_get_agent_first_contract":
      return sections("kernel", "host", "receipts");
    case "hub_search_memories":
    case "hub_list_memories":
      return [...MEMORY_READ];
    case "hub_create_hub_token":
    case "hub_identify_agent":
    case "hub_list_agents":
    case "hub_load_tools":
      return [...KERNEL];
    case "hub_session_start":
    case "hub_get_context_frame":
    case "hub_get_context":
    case "hub_read_context_resource":
      return contextReadPreflightOptions().sections;
    case "hub_request_approval":
    case "hub_list_pending_approvals":
    case "hub_find_receipt":
    case "hub_record_receipt":
      return [...APPROVAL_WRITE];
    case "hub_record_enrichment_feedback":
      return sections("kernel", "policy", "retrieval", "receipts");
    case "hub_simulate_policy":
      return sections("kernel", "capabilities", "approvals", "receipts", "policy", "resourceAudience");
    case "hub_agent_heartbeat":
      return sections("kernel", "handoffs", "execution");
    case "hub_list_agent_templates":
      return [...CAPABILITIES];
    case "hub_show_agent_template":
    case "hub_template_status":
      return [...TEMPLATE_READ];
    case "hub_import_agent_template":
      return [...TEMPLATE_IMPORT];
    case "hub_plan_agent_template_install":
    case "hub_install_agent_template":
      return [...TEMPLATE_LIFECYCLE];
    case "hub_hook_event":
      return hydrationSectionsForHookEvent(typeof input.eventName === "string" ? input.eventName : undefined);
    case "hub_create_document":
    case "hub_update_document":
    case "hub_patch_document_lines":
    case "hub_restore_document_revision":
      return [...DOCUMENT_WRITE];
    case "hub_list_documents":
    case "hub_get_document_lines":
    case "hub_get_document_context":
    case "hub_search_documents":
    case "hub_get_document_history":
    case "hub_get_document_provenance":
      return [...DOCUMENT_READ];
    case "hub_link_resource_to_goal":
      // linkedResourceForAccess (goals.ts) resolves memory/fact from the memory facet,
      // skill from skills, and tool/integration/mcp-connection from capabilities — a
      // diet missing them makes a COLD MCP process fail goal-linking for those six
      // kinds ("Cannot link unknown resource to goal") while warm processes mask it.
      return sections(
        "kernel",
        "goals",
        "receipts",
        "versionLedger",
        "resourceAudience",
        "documents",
        "memory",
        "skills",
        "capabilities"
      );
    // MCP delegation runs through the governed tool router, which reads the receipt ledger for
    // far more than the delegation rows themselves: replayIdempotentFinalReceipt
    // (tool-router/idempotency.ts) and findPostSideEffectRecoveryReceipt
    // (tool-router/recovery.ts) both resolve by the BARE caller idempotency key, so a cold
    // retry that cannot see them fails closed on the durable attempt reservation instead of
    // replaying; and the enrichment path (context/bundle.ts, retrieval/records.ts, coach.ts,
    // goals.ts, enrichment.ts) silently degrades to a partial ledger. None of that is covered
    // by refresh.ts's id-keyed preload. The CLI verbs carry none of this freight, which is why
    // only they were narrowed on 2026-07-25. Narrowing these too requires keyed reads for the
    // router's own receipts first — tracked in reports/backlog.md.
    case "hub_delegate_task":
    case "hub_create_workflow_task":
    case "hub_complete_workflow_task":
    case "hub_cancel_workflow_task":
    case "hub_delegate_batch":
    case "hub_ask_delegation_question":
    case "hub_answer_delegation_question":
    case "hub_advise_delegation":
    case "hub_acknowledge_delegation_guidance":
    case "hub_note_delegation_progress":
      return [...DELEGATION_WRITE, "receipts"];
    case "hub_build_delegation_brief":
    case "hub_read_workflow_task":
    case "hub_list_delegation_messages":
    case "hub_task_watch":
      return [...EXECUTION_READ];
    case "hub_evaluate_skill_forge":
      return [...((typeof input.noSkillReason === "string" && input.noSkillReason.trim()) || input.skillCloseoutUnavailable ? DECLARED_NO_SKILL_FORGE : SKILL_FORGE)];
    case "hub_record_skill_forge_feedback":
    case "hub_dismiss_forge_recommendation":
      return [...SKILL_FORGE];
    case "hub_run_skill_forge_aggregation":
      return [...SKILL_FORGE_HISTORY];
    case "hub_get_skill":
    case "hub_list_skills":
    case "hub_find_skill":
    case "hub_use_skill":
      return sections("kernel", "skills", "skillUsage", "resourceAudience");
    case "hub_record_skill_application":
      return sections("kernel", "skills", "skillUsage", "resourceAudience", "receipts");
    // autoskill-0912 W2 — the canonical `hub_skill*` MCP verbs. ADDITIVE: the old names
    // above keep their own diets for the one release their aliases stay dispatchable.
    // `hub_skill_save` / `hub_skill_sync` are deliberately absent: they are governed
    // writes whose wrapper needs the broad per-domain diet their twins used.
    case "hub_skill":
    case "hub_skill_get":
    case "hub_skill_find":
    case "hub_skill_list":
      return sections("kernel", "skills", "skillUsage", "resourceAudience");
    case "hub_skill_forge":
      return [...((typeof input.noSkillReason === "string" && input.noSkillReason.trim()) || input.skillCloseoutUnavailable ? DECLARED_NO_SKILL_FORGE : SKILL_FORGE)];
    case "hub_skill_rate":
      // `host` is load-bearing, not decoration: the verdict's causal gate reads
      // dataset.hookEvents through collectSessionLoadedSkillSlugs, and hook_events lives
      // in `host` (see the diagnostics note above). Without it the Supabase backend skips
      // that read, `loadedSkillSlugs` is empty, and every helped/misled verdict silently
      // degrades to a non-promotable self-report for a plumbing reason. `hook-stop`, which
      // computes the same join, declares the same facet.
      return sections("kernel", "skills", "skillUsage", "resourceAudience", "receipts", "host");
    case "hub_skill_doctor":
      // `capabilities` carries the live tool catalog the staleness probe resolves
      // `hub_*` references against; the receipt it appends needs `receipts`.
      // SKR-41: a session-scoped call additionally reads the closeout join's work evidence
      // (hook_events in `host`, the Skill Forge observation window). Only then: the no-session
      // call keeps the bounded diet above.
      return sections(
        "kernel", "skills", "skillUsage", "resourceAudience", "receipts", "capabilities",
        ...(typeof input.sessionId === "string" && input.sessionId.trim()
          ? (["host", "skillForgeObservationWindow"] as const)
          : [])
      );
    case "hub_scratchpad_write":
    case "hub_report_tool_issue":
      return sections("kernel");
    case "hub_intake":
      return input.face === "harness-report"
        ? sections("kernel", "host", "receipts", "skills", "skillUsage")
        : sections("kernel", "scratchpad");
    case "hub_scratchpad_list":
    case "hub_scratchpad_get":
      return sections("kernel", "scratchpad");
    case "hub_scratchpad_resolve":
      return sections("kernel", "scratchpad", "executionControl");
    case "hub_append_worklog":
      return [...EXECUTION_WRITE];
    case "hub_get_worklog":
      return [...WORKLOG_READ];
    case "hub_invoke_tool":
      return [...GOVERNED_INVOCATION_PHASE_ONE_SECTIONS];
    case "hub_evaluate_run_liveness":
      return sections("kernel", "executionControl");
    default:
      return undefined;
  }
}

export function parentHydrationFacet(section: HubStoreHydrationFacetName): HubStoreFacetName | undefined {
  return (hubStoreFacetNames as readonly string[]).includes(section) ? section as HubStoreFacetName : undefined;
}
