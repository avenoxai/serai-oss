import { hubStoreHydrationFacetNames, type HubStoreHydrationFacetName, type MIRROR_CARRY_FORWARD_FACETS, type TransientHydrationRetryOptions } from "../store/hydration.js";
import type { HubDataset, UUID } from "../types.js";
import type { ListRunEventsInput } from "../run-events.js";

// Refresh sections are the store facets plus finer-grained tags: "versionLedger"
// (resource_version_heads + checkpoints + checkpoint_items), "skillForgeObservationWindow"
// (the newest bounded slice of the embedding-heavy skill_forge_observations log), and
// "skillForgeObservations" (the complete corpus reserved for explicit aggregation/gardener
// work). The ledger lives inside the
// governance facet interface-wise. Hydration pages every lineage HEAD from the projection — it
// must never window those heads because an old-but-current lineage would disappear. Historical
// chain rows load on demand for rollback and single-lineage history; DB triggers own write-time
// chain integrity. Hot paths that never touch versioning select "governance" WITHOUT
// "versionLedger" and skip the read; a full (unsectioned) refresh always includes it.
export type SupabaseRefreshSectionName = HubStoreHydrationFacetName;

/**
 * Complete project-mirror refresh without the embedding-heavy historical Forge
 * corpus. The bounded observation window is sufficient for hook/agent runtime
 * decisions; complete history remains exclusive to explicit aggregation and
 * gardener calls. `contextSources` is not a mirror facet either: the mirror reads,
 * degrades, carries and marks source rows as part of `documents`
 * (`contextSourcesReadSection`); the narrow facet exists for CLI read diets.
 */
export const MIRROR_SYNC_REFRESH_SECTIONS: readonly SupabaseRefreshSectionName[] =
  hubStoreHydrationFacetNames.filter((section) => section !== "skillForgeObservations" && section !== "contextSources");

export interface SupabaseRefreshOptions {
  sections?: SupabaseRefreshSectionName[];
  /** Read the selected current state instead of reusing a facet TTL projection. */
  forceFresh?: boolean;
  /** Task-keyed dialogue writes do not consume the workspace sessions projection. */
  skipSessionWindow?: boolean;
  signal?: AbortSignal;
  degradeOnError?: boolean;
  requiredSections?: SupabaseRefreshSectionName[];
  transientRetry?: TransientHydrationRetryOptions;
  hydrationBudgetMs?: number;
  quietDegrade?: boolean;
  /**
   * A caller that has just refreshed `kernel` on this store and is now reading the rest of its
   * diet may ask the store not to read the eight kernel tables a second time. The store honours
   * it only when it can prove the kernel rows it holds are its own complete read of the same
   * resolved scope, committed at most this many milliseconds ago (capped at
   * {@link KERNEL_REUSE_MAX_AGE_MS}) by both the wall and the monotonic clock, and not invalidated since; a refresh that names `kernel`,
   * lists it in `requiredSections`, or names no sections, always reads it. Anything short of that proof reads kernel as before.
   */
  reuseKernelWithinMs?: number;
  /**
   * Set by `SupabaseHubStore.prepareRefresh` once the proof above holds; callers use
   * `reuseKernelWithinMs`. The kernel reads are skipped and the kernel collections are left as
   * the previous commit wrote them.
   */
  kernelReused?: boolean;
  /**
   * Set by `SupabaseHubStore.prepareRefresh`, never by a caller. The rows its own scope
   * resolution read from `workspaces` and `projects` for THIS refresh, selected with the kernel
   * facet's columns. The kernel facet reads the same two rows by the ids that resolution returned,
   * so it takes them from here instead of asking again. Absent when resolution was answered from
   * the scope cache (nothing was read for this refresh) and on a full refresh, which can wait in
   * the machine admission queue between the two reads. Each row is used only when its id is the
   * scope the refresh resolved; anything else is read as before.
   */
  resolvedScopeRows?: ResolvedScopeRows;
}

/** The single rows a scope resolution read, in the kernel facet's column shape. */
export interface ResolvedScopeRows {
  workspace?: Record<string, unknown>;
  project?: Record<string, unknown>;
}

/** Kernel facet columns; scope resolution selects the same ones when its rows are handed on. */
export const KERNEL_WORKSPACE_COLUMNS = "id, owner_id, slug, name, default_sharing_mode, settings, created_at";
export const KERNEL_PROJECT_COLUMNS = "id, workspace_id, owner_id, slug, name, about, created_at, updated_at";

/** Upper bound on {@link SupabaseRefreshOptions.reuseKernelWithinMs}: one request, not a cache. */
export const KERNEL_REUSE_MAX_AGE_MS = 10_000;

/** Scoped read selectors; execution-event pages are fetched before snapshot selection. */
export interface SupabaseRefreshInput extends Partial<ListRunEventsInput> {
  /** Scoped durable identity lookup, independent of the recent event window. */
  eventId?: UUID;
}

// refresh() snapshot bounds for high-churn, append-only audit/event tables (Finding #1) now live
// in ../store/refresh-window.ts — they are pure env-over-default integer reads with non-Supabase
// callers, so they must not drag this module (and the Supabase runtime behind it) onto their
// graphs. Re-exported here so every existing importer of refresh-config keeps working.
export {
  REFRESH_DOCUMENT_ROW_WINDOW,
  REFRESH_EVENT_WINDOW,
  REFRESH_MARKING_CEILING,
  REFRESH_ROW_WINDOW,
  refreshDocumentRowWindow,
  refreshEventWindow,
  refreshMarkingCeiling,
  refreshRowWindow,
  refreshRowWindowForTable
} from "../store/refresh-window.js";
// Newest-first order column for each windowed audit/event table. Verified against the migrations:
// every table read through selectRecentEventRows carries `created_at timestamptz not null default
// now()` EXCEPT tool_call_receipts, whose creation timestamp column is `started_at` (it also has a
// nullable `completed_at`; there is no `created_at`). Ordering receipts by created_at raised
// `column tool_call_receipts.created_at does not exist`, which silently emptied the receipt window
// on the resilient web read path and hard-failed the CLI. A table not listed here defaults to
// created_at.
const DEFAULT_REFRESH_EVENT_ORDER_COLUMN = "created_at";
const REFRESH_EVENT_ORDER_COLUMN_OVERRIDES: Record<string, string> = {
  tool_call_receipts: "started_at",
  skill_outcome_events: "recorded_at",
  health_score_snapshots: "computed_at",
  metric_snapshots: "recorded_at",
  // Usage aggregates: a bounded window must retain recently-USED sources, not recently-created
  // rows; an old aggregate incremented today must stay inside the window.
  retrieval_usage_records: "last_used_at"
};

// Newest-first order column for each row-windowed refresh table. Like the event tables above,
// the column MUST exist in the table's migration: ordering by a column the table does not have
// raises 42703 on every refresh that reads the table, which silently degrades the CLI hook
// fail-open path and hard-fails MCP/web hydration. Verified against supabase/migrations;
// eleven of these tables have no created_at at all (their creation timestamp is started_at /
// bound_at / queued_at / received_at / granted_at / activated_at / installed_at); runs and
// workflow_live_items order by updated_at because recent activity, not creation, is what a
// bounded window must retain. A table not listed here defaults to created_at. Both row-window
// helpers append id DESC after this column: timestamp ties must select the same members on a
// repeated read. Caller orders still lead this suffix (for example tuning revision DESC).
const REFRESH_ROW_ORDER_COLUMN_OVERRIDES: Record<string, string> = {
  workspace_members: "updated_at",
  sessions: "updated_at",
  actor_scope_intents: "updated_at",
  context_sources: "updated_at",
  documents: "updated_at",
  goal_profiles: "updated_at",
  goal_resource_links: "updated_at",
  bench_latency_spans: "at",
  datasets: "updated_at",
  operations: "updated_at",
  operation_cycles: "updated_at",
  dataset_rows: "observed_at",
  coach_suppressions: "updated_at",
  scratchpad_notes: "updated_at",
  workspace_setup_progress: "updated_at",
  tool_invocation_sagas: "updated_at",
  soul_profiles: "updated_at",
  seat_profiles: "updated_at",
  resource_crews: "updated_at",
  acp_sessions: "started_at",
  agent_registrations: "bound_at",
  document_index_jobs: "queued_at",
  inbound_events: "received_at",
  owner_elevation_grants: "granted_at",
  project_tool_bindings: "bound_at",
  resource_share_grants: "granted_at",
  runs: "updated_at",
  session_extension_activations: "activated_at",
  workflow_tasks: "updated_at",
  workflow_live_items: "updated_at",
  workspace_extension_installs: "installed_at"
};

const REFRESH_SECTION_ALIASES: Partial<Record<SupabaseRefreshSectionName, readonly SupabaseRefreshSectionName[]>> = {
  knowledge: ["documents", "contextSources", "retrieval", "memory", "skills", "skillUsage", "goals", "operations", "handoffs"],
  documents: ["contextSources"],
  governance: ["tuning", "approvals", "receipts", "policy", "resourceAudience", "encryption"],
  workspace: ["workspace"],
  execution: ["executionControl", "executionEvents", "scratchpad"],
  executionControl: ["executionControl"],
  executionEvents: ["executionEvents"],
  scratchpad: ["scratchpad"],
  capabilities: ["capabilities"],
  host: ["host"],
  agentLifecycle: ["agentLifecycle"],
  skillForgeObservationWindow: ["skillForgeObservationWindow"],
  skillForgeObservations: ["skillForgeObservations"],
  versionLedger: ["versionLedger"]
};

export const SUPABASE_REFRESH_SECTIONS_BY_TABLE: Readonly<Record<string, readonly SupabaseRefreshSectionName[]>> = {
  acp_capability_snapshots: ["capabilities"],
  acp_sessions: ["capabilities"],
  actor_scope_intents: ["kernel"],
  agent_handoffs: ["handoffs"],
  agent_harness_profiles: ["host"],
  agent_identities: ["kernel"],
  agent_registrations: ["workspace"],
  agent_template_installs: ["capabilities"],
  agent_template_versions: ["capabilities"],
  agent_templates: ["capabilities"],
  approval_requests: ["approvals"],
  capability_recipe_versions: ["capabilities"],
  capability_recipes: ["capabilities"],
  checkpoints: ["versionLedger"],
  checkpoint_items: ["versionLedger"],
  coach_suppressions: ["goals"],
  compaction_artifacts: ["execution"],
  context_sources: ["documents", "contextSources"],
  delegation_messages: ["execution"],
  delegation_records: ["execution"],
  document_chunks: ["documents"],
  document_index_jobs: ["documents"],
  document_revisions: ["documents"],
  documents: ["documents"],
  encrypted_payloads: ["encryption"],
  encryption_key_records: ["encryption"],
  extension_catalog_entries: ["capabilities"],
  facts: ["memory"],
  goal_profiles: ["goals"],
  goal_resource_links: ["goals"],
  datasets: ["operations"],
  dataset_ingests: ["operations"],
  dataset_rows: ["operations"],
  operations: ["operations"],
  operation_dataset_links: ["operations"],
  operation_cycles: ["operations"],
  health_score_snapshots: ["executionControl"],
  metric_snapshots: ["metrics"],
  bench_latency_spans: ["metrics"],
  hook_events: ["host"],
  inbound_events: ["execution"],
  integration_connections: ["capabilities"],
  mcp_connections: ["capabilities"],
  memories: ["memory"],
  memory_offload_candidates: ["memory"],
  memory_provider_connections: ["memory"],
  owner_api_keys: ["kernel"],
  owner_elevation_grants: ["resourceAudience"],
  policy_decision_events: ["policy"],
  project_tool_bindings: ["capabilities"],
  projects: ["kernel"],
  recipe_run_plans: ["capabilities"],
  resource_contributors: ["resourceAudience"],
  resource_crews: ["resourceAudience"],
  resource_crew_members: ["resourceAudience"],
  resource_permissions: ["kernel"],
  resource_promotions: ["resourceAudience"],
  resource_scope_bindings: ["resourceAudience"],
  resource_share_grants: ["resourceAudience"],
  resource_versions: ["versionLedger"],
  retrieval_receipts: ["retrieval"],
  context_exposures: ["retrieval"],
  retrieval_usage_records: ["skillUsage"],
  run_events: ["execution"],
  runs: ["execution"],
  scratchpad_notes: ["scratchpad"],
  seat_profile_events: ["workspace"],
  seat_profiles: ["workspace"],
  seat_templates: ["workspace"],
  session_extension_activations: ["capabilities"],
  sessions: ["kernel"],
  skill_candidates: ["skills"],
  skill_forge_clusters: ["skills"],
  skill_forge_feedback: ["skills"],
  skill_forge_observations: ["skillForgeObservationWindow", "skillForgeObservations"],
  skill_attribution_events: ["skillUsage"],
  forge_action_events: ["skillUsage"],
  skill_improvements: ["skills"],
  skill_outcome_events: ["skillUsage"],
  skill_sync_state: ["skills"],
  skill_tombstones: ["skills"],
  skill_usage_records: ["skillUsage"],
  worklog_entries: ["worklog"],
  soul_events: ["workspace"],
  soul_profiles: ["workspace"],
  tool_call_receipts: ["receipts"],
  tool_catalog_entries: ["capabilities"],
  tool_enrichment_feedback: ["policy"],
  tool_invocation_sagas: ["execution"],
  tool_trust_presets: ["capabilities"],
  trigger_registrations: ["execution"],
  war_room_events: ["execution"],
  workflow_live_items: ["execution"],
  workflow_schedules: ["execution"],
  workflow_tasks: ["execution"],
  workspace_extension_installs: ["capabilities"],
  workspace_members: ["kernel"],
  workspace_setup_progress: ["execution"],
  workspace_tuning_overrides: ["tuning"],
  workspaces: ["kernel"],
  agent_heartbeats: ["executionControl"],
  resource_version_heads: ["versionLedger"]
};

/** Tables written by the Supabase store that are never hydrated into its in-memory dataset. */
export const NON_HYDRATED_WRITE_TABLES: ReadonlySet<string> = new Set([
  "bench_traces",
  "bench_experiment_events",
  "tool_invocation_attempts",
  "agent_enrollments",
  "approval_consumptions",
  "scratchpad_note_occurrences",
  "embedding_docs",
  "embedding_chats",
  "embedding_receipts",
  "embedding_repo_chunks",
  "skills_embeddings",
  "tools_embeddings",
  "embedding_memories"
]);

/** RPC name to the tables it mutates. `*` denotes an unbounded mutation set. */
export const SUPABASE_RPC_WRITE_TABLES: Readonly<Record<string, readonly string[] | "*">> = {
  agent_identity_self_edit: ["agent_identities"],
  agent_identity_register: ["agent_identities"],
  agent_enrollment_promote_scope: ["agent_identities"],
  approval_request_create: ["approval_requests"],
  approval_decide: ["approval_requests"],
  approval_reserve: ["approval_requests"],
  append_resource_version_atomic: ["resource_versions"],
  compare_and_apply_tool_catalog_reconcile: ["tool_catalog_entries"],
  append_run_event: ["run_events", "runs"],
  reserve_approval_once: ["approval_requests", "approval_consumptions"],
  consume_approval_once: ["approval_requests", "approval_consumptions"],
  release_approval_reservation: ["approval_requests", "approval_consumptions"],
  claim_workflow_task_once: ["workflow_tasks"],
  claim_workflow_schedule_once: ["workflow_schedules"],
  create_delegation_task_once: ["workflow_tasks", "delegation_records"],
  scratchpad_intake_atomic: ["scratchpad_notes", "scratchpad_note_occurrences"],
  scratchpad_intake_atomic_v2: ["scratchpad_notes", "scratchpad_note_occurrences"],
  operation_cycle_open_once: ["operation_cycles"],
  record_inbound_event_dispatch_once: ["inbound_events", "workflow_tasks"],
  purge_expired_policy_decision_events: ["policy_decision_events"],
  // purge_expired_hub_events is intentionally absent: 20260912060847 leaves the signature
  // installed only to return a precise fail-closed compatibility error and revokes every
  // runtime grant. It performs no write, so advertising invalidation metadata would falsely
  // preserve a callable lifecycle capability.
  plan_frozen_policy_retention: [],
  plan_frozen_hub_event_retention: [],
  plan_frozen_agent_enrollment_retention: [],
  plan_bench_telemetry_compaction: [],
  apply_frozen_policy_retention: ["policy_decision_events"],
  apply_frozen_bench_telemetry_compaction: ["metric_snapshots", "bench_latency_spans"],
  apply_frozen_hub_event_retention: ["hook_events"],
  // DBG-10 verdict: verified against the effective SQL — this RPC never deletes from
  // agent_enrollments (it UPDATEs status to 'expired'); the only DELETE is
  // `delete from public.workspaces` for the provisional workspace. 116 base tables declare
  // `references workspaces(id) on delete cascade`, so that one DELETE really can touch nearly
  // the whole catalog: the wildcard is the honest declaration, not an unverified placeholder.
  apply_frozen_agent_enrollment_retention: "*",
  drop_frozen_tool_receipt_partition: ["tool_call_receipts"],
  expire_stale_agent_enrollments: "*",
  enroll_agent: "*",
  claim_agent: "*",
  reissue_claim_code: ["agent_enrollments"],
  revoke_agent_enrollment: "*",
  revoke_agent_enrollment_by_token: "*"
};

function normalizeSupabaseRefreshTableName(table: string): string {
  const trimmed = table.trim().toLowerCase().replaceAll('"', "");
  return trimmed.split(".").filter(Boolean).at(-1) ?? trimmed;
}

export function refreshSectionsForSupabaseTable(table: string): SupabaseRefreshSectionName[] {
  return [...(SUPABASE_REFRESH_SECTIONS_BY_TABLE[normalizeSupabaseRefreshTableName(table)] ?? [])];
}

export function refreshSectionsForSupabaseTables(tables: Iterable<string>): SupabaseRefreshSectionName[] {
  const sections = new Set<SupabaseRefreshSectionName>();
  for (const table of tables) {
    for (const section of refreshSectionsForSupabaseTable(table)) sections.add(section);
  }
  return [...sections];
}

let unknownTableFullInvalidationCount = 0;

export function readUnknownTableFullInvalidationCount(): number {
  return unknownTableFullInvalidationCount;
}

export function drainUnknownTableFullInvalidationCount(): number {
  const count = unknownTableFullInvalidationCount;
  unknownTableFullInvalidationCount = 0;
  return count;
}

export function invalidationSectionsForTables(tables: Iterable<string>): {
  sections: SupabaseRefreshSectionName[];
  clearAll: boolean;
} {
  const sections = new Set<SupabaseRefreshSectionName>();
  for (const rawTable of tables) {
    const table = normalizeSupabaseRefreshTableName(rawTable);
    const mapped = SUPABASE_REFRESH_SECTIONS_BY_TABLE[table];
    if (mapped) {
      for (const section of mapped) sections.add(section);
      continue;
    }
    if (!NON_HYDRATED_WRITE_TABLES.has(table)) {
      unknownTableFullInvalidationCount += 1;
      console.warn(`[serai] unknown Supabase write table ${table}; clearing all freshness stamps`);
      return { sections: [...sections], clearAll: true };
    }
  }
  return { sections: [...sections], clearAll: false };
}

export function scopeCacheTtlMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.SERAI_SCOPE_CACHE_TTL_MS;
  if (raw === undefined || raw.trim() === "") return 30_000;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : 30_000;
}

export function scopeCacheKey(workspaceRef: UUID, projectRef?: UUID): string {
  return `${workspaceRef}|${projectRef ?? ""}`;
}

export function normalizeRefreshSections(
  sections: SupabaseRefreshSectionName[] | undefined
): Set<SupabaseRefreshSectionName> | undefined {
  return sections && sections.length > 0 ? new Set(sections) : undefined;
}

export function shouldRefreshSection(
  selected: Set<SupabaseRefreshSectionName> | undefined,
  section: SupabaseRefreshSectionName
): boolean {
  if (!selected || section === "kernel" || selected.has(section)) return true;
  for (const item of selected) {
    if (REFRESH_SECTION_ALIASES[item]?.includes(section)) return true;
  }
  return false;
}

/**
 * The facet a refresh reads `context_sources` under. A refresh that selects `documents` (directly or
 * through `knowledge`) reads sources as part of documents, as it did before the narrow facet existed:
 * the read is required, degraded, reported and carried forward as `documents`, and a failure anywhere
 * in that group leaves sources and document rows unapplied together. A source failure therefore never
 * reaches a mirror cycle as a facet it cannot carry, and never fails the cycle. Only a diet that selects
 * `contextSources` without documents (the mem0 and recipe reads) reads sources under their own name.
 */
export function contextSourcesReadSection(
  selected: Set<SupabaseRefreshSectionName> | undefined
): "documents" | "contextSources" {
  return shouldRefreshSection(selected, "documents") ? "documents" : "contextSources";
}

/**
 * The facets a degraded refresh left unapplied: the degraded facets, plus `contextSources` when
 * `documents` degraded, because that refresh read sources as part of documents
 * (`contextSourcesReadSection`). A freshness stamp must not mark any of them hydrated. The degraded
 * list that is reported stays as it is: `documents` already names the source rows it covers.
 */
export function hydrationFacetsLeftUnapplied(
  degraded: Iterable<SupabaseRefreshSectionName>
): SupabaseRefreshSectionName[] {
  const facets = [...new Set(degraded)];
  if (facets.includes("documents") && !facets.includes("contextSources")) facets.push("contextSources");
  return facets;
}

// Facets whose rows are visibility-gated by audience markings (PRLAND-0923-F10 round 2, F2).
// Receipts are gated too, but ride along on nearly every diet only for the hash chain; their few
// audience reads (context redaction, goal links, sharing, memory evidence) run on diets that
// already select resourceAudience, and a refresh that never loads markings records an
// `unavailable` horizon, so a receipt read from it fails closed instead. Context sources carry
// `context-source` markings, so the narrow source diet is gated like the documents facet that
// still includes them.
export const AUDIENCE_GATED_REFRESH_SECTIONS: readonly SupabaseRefreshSectionName[] = ["documents", "contextSources", "memory", "skills"];

/**
 * A refresh that hydrates audience-gated rows hydrates their markings in the same pass. Dual-read
 * resolves an absent marking to the wider scope audience, so a snapshot holding gated rows without
 * their ACL rows (a diet that named `skills` or `memory` but not `resourceAudience`) served every
 * seat-private row to every seat in scope. Enforcing it here covers every caller (CLI, MCP, web,
 * hooks) instead of trusting each diet. An unsectioned refresh already reads everything.
 */
export function withResourceAudienceForGatedSections(
  sections: SupabaseRefreshSectionName[] | undefined
): SupabaseRefreshSectionName[] | undefined {
  const selected = normalizeRefreshSections(sections);
  if (!selected || !sections) return sections;
  if (shouldRefreshSection(selected, "resourceAudience")) return sections;
  if (!AUDIENCE_GATED_REFRESH_SECTIONS.some((section) => shouldRefreshSection(selected, section))) return sections;
  return [...sections, "resourceAudience"];
}

/**
 * Mirror facets the sync daemon may publish from its last published snapshot when a transient read
 * failure (timeout, network, 5xx) or missing-schema error degrades them, instead of discarding every other facet's fresh rows
 * (REFRESH-TIMEOUT-0925). Each facet lists exactly the dataset collections its refresh assigns
 * (the `apply.<facet>` gates in supabase/refresh.ts); `hydration-degrade.test.ts` pins that a degraded
 * facet leaves precisely these collections untouched.
 *
 * Membership is deliberately small. Each is read-model content whose staleness is advisory: the Forge
 * observation window, retrieval receipts and context exposures, and document rows. Visibility inputs
 * (`resourceAudience`), kernel identity, governance, receipts and execution state stay required, so a
 * failure there still fails the cycle and leaves the whole previous snapshot in place.
 *
 * The keys must be exactly `MIRROR_CARRY_FORWARD_FACETS` (store/hydration.ts), the list the slim
 * hook reads; the `satisfies` clause turns a missing or extra key into a type error.
 */
export const MIRROR_CARRY_FORWARD_FACET_COLLECTIONS = {
  skillForgeObservationWindow: ["skillForgeObservations"],
  retrieval: ["retrievalReceipts", "contextExposures"],
  // `contextSources` is deliberately not a carry-forward facet of its own: the mirror never names it
  // (MIRROR_SYNC_REFRESH_SECTIONS), its rows ride the documents read (`contextSourcesReadSection`),
  // and this entry carries them.
  documents: ["contextSources", "documents", "documentRevisions", "documentChunks", "documentIndexJobs"]
} as const satisfies Record<(typeof MIRROR_CARRY_FORWARD_FACETS)[number], readonly (keyof HubDataset)[]>;

export type MirrorCarryForwardFacet = keyof typeof MIRROR_CARRY_FORWARD_FACET_COLLECTIONS;

export function isMirrorCarryForwardFacet(section: string): section is MirrorCarryForwardFacet {
  return Object.prototype.hasOwnProperty.call(MIRROR_CARRY_FORWARD_FACET_COLLECTIONS, section);
}

/**
 * Carry-forward facets that a mirror refresh of `sections` does NOT read. A facet the previous
 * snapshot marks stale stays carried through such a refresh (a Realtime-targeted cycle), because the
 * daemon store's in-memory rows for it are not this scope's last-known-good rows (REFRESH-TIMEOUT-0925
 * review F1). An undefined or empty diet reads every facet.
 */
export function mirrorCarryForwardFacetsNotRefreshed(
  sections: readonly SupabaseRefreshSectionName[] | undefined
): MirrorCarryForwardFacet[] {
  const selected = normalizeRefreshSections(sections ? [...sections] : undefined);
  return (Object.keys(MIRROR_CARRY_FORWARD_FACET_COLLECTIONS) as MirrorCarryForwardFacet[])
    .filter((facet) => !shouldRefreshSection(selected, facet));
}

/**
 * The `requiredSections` for a mirror refresh of `sections`: every facet the refresh will read,
 * except the carry-forward facets. Alias tags whose expansion names a carry-forward facet
 * (`knowledge` names documents and retrieval) are left out and their other members listed instead,
 * because a required alias would make its carry-forward members required too. Audience markings are
 * added first, so a gated diet cannot leave `resourceAudience` optional. `kernel` is always read and
 * therefore always required, which also keeps the list non-empty (an empty list means "nothing").
 * `contextSources` is left out whenever the diet also selects documents: its rows are then read as
 * part of documents (`contextSourcesReadSection`), so a source failure degrades documents, not the cycle.
 */
export function mirrorRefreshRequiredSections(
  sections: readonly SupabaseRefreshSectionName[] | undefined
): SupabaseRefreshSectionName[] {
  const selected = normalizeRefreshSections(withResourceAudienceForGatedSections(sections ? [...sections] : undefined));
  const carryForward = Object.keys(MIRROR_CARRY_FORWARD_FACET_COLLECTIONS) as SupabaseRefreshSectionName[];
  const sourcesRideDocuments = contextSourcesReadSection(selected) === "documents";
  return hubStoreHydrationFacetNames.filter((section) =>
    shouldRefreshSection(selected, section) &&
    carryForward.every((facet) => !shouldRefreshSection(new Set([section]), facet)) &&
    !(section === "contextSources" && sourcesRideDocuments)
  );
}

/**
 * Did the caller ASK for this section by name (directly or through an alias), as opposed to
 * merely sweeping it up in an unsectioned refresh?
 *
 * `shouldRefreshSection` answers "should this section be read", and it answers TRUE for every
 * section when `selected` is undefined — that is correct for an unsectioned refresh, whose
 * contract is "read everything". But a section whose read is CHEAP when asked for and RUINOUS
 * when merely swept up needs the stricter question. `skill_forge_observations` is the case that
 * forced this: the full-corpus branch is a `SELECT *` keyset walk over the whole table, and
 * because the unsectioned answer was TRUE it ran on every refresh that named no sections.
 *
 * Deliberately does NOT inherit the two shortcuts above. `kernel` is exempt in
 * `shouldRefreshSection` because refresh() always re-reads it; that exemption is meaningless
 * here — asking "was kernel explicitly named" has an honest answer, and hard-coding TRUE would
 * be a lie. And `!selected` returns FALSE rather than TRUE, which is the entire point.
 */
export function isSectionExplicitlySelected(
  selected: Set<SupabaseRefreshSectionName> | undefined,
  section: SupabaseRefreshSectionName
): boolean {
  if (!selected) return false;
  if (selected.has(section)) return true;
  for (const item of selected) {
    if (REFRESH_SECTION_ALIASES[item]?.includes(section)) return true;
  }
  return false;
}

/**
 * Expand an invalidation to the facets it names directly or through an explicit alias.
 *
 * This is deliberately narrower than physical refresh planning: `shouldRefreshSection` adds
 * kernel to every read because hydration needs it, but an unrelated semantic invalidation did
 * not change kernel. Keeping this expansion separate prevents stamp, telemetry, flight, and
 * stale-handle state from claiming that a merely physical prerequisite was invalidated.
 */
export function expandSemanticInvalidationSections(
  sections: Iterable<SupabaseRefreshSectionName>
): SupabaseRefreshSectionName[] {
  const selected = normalizeRefreshSections([...sections]);
  if (!selected) return [];
  return hubStoreHydrationFacetNames.filter((section) =>
    isSectionExplicitlySelected(selected, section)
  );
}

// Resolve the newest-first order column for a windowed refresh read. Exported so the mapping is
// pinned by a regression test and cannot drift back to a column a table does not have.
export function refreshEventOrderColumn(table: string): string {
  return REFRESH_EVENT_ORDER_COLUMN_OVERRIDES[table] ?? DEFAULT_REFRESH_EVENT_ORDER_COLUMN;
}

// Exported like refreshEventOrderColumn so the mapping is pinned by a regression test and
// cannot drift back to a column a table does not have.
export function refreshRowOrderColumn(table: string): string {
  return REFRESH_ROW_ORDER_COLUMN_OVERRIDES[table] ?? "created_at";
}
