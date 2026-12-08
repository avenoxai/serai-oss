import { createHash } from "node:crypto";

/**
 * Canonical, decision-independent data-lifecycle policy.
 *
 * Generic deletion answers only whether a relation's ordinary lifecycle class may
 * be deleted. Exceptional subsets (for example provisional workspaces) and
 * evidence retirement always require an exact operation contract. A contract is
 * descriptive policy; callers still have to present every required guard. Protected
 * cascade effects describe observed database behavior and never authorize direct DML.
 */
export const DATA_LIFECYCLE_POLICY_VERSION = "data-lifecycle.v2";

export const lifecycleClasses = Object.freeze([
  "runtime-cache",
  "raw-telemetry",
  "live-projection",
  "workflow-control",
  "sensitive-payload",
  "derived-index",
  "user-resource",
  "immutable-evidence"
] as const);

export type LifecycleClass = (typeof lifecycleClasses)[number];

export const evidenceGuarantees = Object.freeze([
  "exact",
  "safe-projection",
  "search-header",
  "derived"
] as const);

export type EvidenceGuarantee = (typeof evidenceGuarantees)[number];
export type GenericDeletion = "allowed" | "forbidden";

export type LifecycleTerminalAction =
  | "retain"
  | "archive"
  | "tier"
  | "compact-delete"
  | "delete-after-source"
  | "expire-settle"
  | "delete-safe-envelope"
  | "rebuild-delete";

export interface LifecycleClassPolicy {
  lifecycleClass: LifecycleClass;
  ageSource: string;
  hotWindowDays?: number;
  terminalAction: LifecycleTerminalAction;
  genericDeletion: GenericDeletion;
  sourceOfTruth?: string;
  rebuildSource?: string;
}

export const lifecycleClassPolicies: Readonly<Record<LifecycleClass, LifecycleClassPolicy>> =
  Object.freeze({
    "raw-telemetry": Object.freeze({
      lifecycleClass: "raw-telemetry",
      ageSource: "event timestamp",
      hotWindowDays: 14,
      terminalAction: "compact-delete",
      genericDeletion: "allowed",
      sourceOfTruth: "hourly and daily lifecycle rollups"
    }),
    "live-projection": Object.freeze({
      lifecycleClass: "live-projection",
      ageSource: "event timestamp",
      hotWindowDays: 90,
      terminalAction: "delete-after-source",
      genericDeletion: "allowed",
      sourceOfTruth: "retained source ledger"
    }),
    "workflow-control": Object.freeze({
      lifecycleClass: "workflow-control",
      ageSource: "terminal or expiry timestamp",
      hotWindowDays: 3,
      terminalAction: "expire-settle",
      genericDeletion: "allowed",
      sourceOfTruth: "run events and transition receipts"
    }),
    "sensitive-payload": Object.freeze({
      lifecycleClass: "sensitive-payload",
      ageSource: "expires_at stamped at creation",
      hotWindowDays: 7,
      terminalAction: "delete-safe-envelope",
      genericDeletion: "allowed",
      sourceOfTruth: "content hash, safe envelope, and deletion receipt"
    }),
    "derived-index": Object.freeze({
      lifecycleClass: "derived-index",
      ageSource: "source/model generation",
      hotWindowDays: 30,
      terminalAction: "rebuild-delete",
      genericDeletion: "allowed",
      rebuildSource: "retained source resource plus generation manifest"
    }),
    "immutable-evidence": Object.freeze({
      lifecycleClass: "immutable-evidence",
      ageSource: "sealed monthly boundary",
      hotWindowDays: 365,
      terminalAction: "tier",
      genericDeletion: "forbidden",
      sourceOfTruth: "hash-manifested cold evidence and searchable hot head"
    }),
    "runtime-cache": Object.freeze({
      lifecycleClass: "runtime-cache",
      ageSource: "terminal guard and last activity",
      hotWindowDays: 14,
      terminalAction: "delete-after-source",
      genericDeletion: "allowed",
      sourceOfTruth: "durable receipts, pushed commits, and acknowledged delivery"
    }),
    "user-resource": Object.freeze({
      lifecycleClass: "user-resource",
      ageSource: "explicit archive or supersession",
      terminalAction: "archive",
      genericDeletion: "forbidden",
      sourceOfTruth: "resource head and version history"
    })
  });

/** Canonical migration relations, sorted for mechanical schema reconciliation. */
export const lifecycleDurableRelations = Object.freeze([
  "acp_capability_snapshots",
  "acp_sessions",
  "actor_scope_intents",
  "agent_enrollments",
  "agent_handoffs",
  "agent_harness_profiles",
  "agent_heartbeats",
  "agent_identities",
  "agent_registrations",
  "agent_template_installs",
  "agent_template_versions",
  "agent_templates",
  "approval_consumptions",
  "approval_requests",
  "audit_events",
  "bench_experiment_events",
  "bench_latency_spans",
  "bench_traces",
  "capability_recipe_versions",
  "capability_recipes",
  "checkpoint_items",
  "checkpoints",
  "coach_suppressions",
  "compaction_artifacts",
  "context_exposures",
  "context_sources",
  "dataset_ingests",
  "dataset_rows",
  "datasets",
  "delegation_messages",
  "delegation_records",
  "document_chunks",
  "document_index_jobs",
  "document_revisions",
  "documents",
  "embedding_chats",
  "embedding_docs",
  "embedding_memories",
  "embedding_receipts",
  "embedding_repo_chunks",
  "encrypted_payloads",
  "encryption_key_records",
  "extension_catalog_entries",
  "facts",
  "forge_action_events",
  "goal_profiles",
  "goal_resource_links",
  "health_score_snapshots",
  "hook_closeout_checkpoints",
  "hook_events",
  "inbound_events",
  "integration_connections",
  "join_invitations",
  "mcp_connections",
  "memories",
  "memory_offload_candidates",
  "memory_provider_connections",
  "metric_snapshots",
  "operation_cycles",
  "operation_dataset_links",
  "operations",
  "owner_api_keys",
  "owner_elevation_grants",
  "policy_bundles",
  "policy_decision_events",
  "policy_rules",
  "policy_simulation_runs",
  "policy_test_cases",
  "project_tool_bindings",
  "projects",
  "recipe_run_plans",
  "resource_contributors",
  "resource_crew_members",
  "resource_crews",
  "resource_permissions",
  "resource_promotions",
  "resource_scope_bindings",
  "resource_share_grants",
  "resource_versions",
  "retrieval_maintenance_state",
  "retrieval_receipts",
  "retrieval_usage_records",
  "run_events",
  "runs",
  "scratchpad_note_occurrences",
  "scratchpad_notes",
  "seat_profile_events",
  "seat_profiles",
  "seat_templates",
  "session_extension_activations",
  "sessions",
  "skill_attribution_events",
  "skill_candidates",
  "skill_curation_runs",
  "skill_forge_clusters",
  "skill_forge_feedback",
  "skill_forge_observation_deliveries",
  "skill_forge_observations",
  "skill_forge_reviews",
  "skill_improvements",
  "skill_outcome_events",
  "skill_packages",
  "skill_support_files",
  "skill_sync_state",
  "skill_tombstones",
  "skill_usage_records",
  "skills_embeddings",
  "soul_events",
  "soul_profiles",
  "tool_call_receipts",
  "tool_catalog_entries",
  "tool_enrichment_feedback",
  "tool_invocation_attempts",
  "tool_invocation_sagas",
  "tool_trust_presets",
  "tools_embeddings",
  "trigger_registrations",
  "waitlist_signups",
  "war_room_events",
  "workflow_live_items",
  "workflow_schedules",
  "workflow_tasks",
  "worklog_entries",
  "workspace_extension_installs",
  "workspace_members",
  "workspace_setup_progress",
  "workspace_tuning_overrides",
  "workspaces"
] as const);

export type LifecycleDurableRelation = (typeof lifecycleDurableRelations)[number];

const rawTelemetryRelations = new Set<LifecycleDurableRelation>([
  "bench_experiment_events",
  "bench_latency_spans",
  "bench_traces"
]);

const liveProjectionRelations = new Set<LifecycleDurableRelation>([
  "context_exposures",
  "health_score_snapshots",
  "hook_events",
  "metric_snapshots",
  // Only pure-allow decisions reach this 90-day projection. Non-allow, approval,
  // policy-change, and execution evidence stays in the receipt ledger.
  "policy_decision_events",
  "retrieval_usage_records",
  "war_room_events",
  "workflow_live_items"
]);

const workflowControlRelations = new Set<LifecycleDurableRelation>([
  "acp_sessions",
  "actor_scope_intents",
  "agent_enrollments",
  "agent_heartbeats",
  "approval_requests",
  "delegation_messages",
  "delegation_records",
  "inbound_events",
  "operation_cycles",
  "owner_elevation_grants",
  "recipe_run_plans",
  "runs",
  "session_extension_activations",
  "sessions",
  "trigger_registrations",
  "workflow_schedules",
  "workflow_tasks"
]);

const sensitivePayloadRelations = new Set<LifecycleDurableRelation>(["encrypted_payloads"]);

const derivedIndexRelations = new Set<LifecycleDurableRelation>([
  "acp_capability_snapshots",
  "compaction_artifacts",
  "document_chunks",
  "document_index_jobs",
  "embedding_chats",
  "embedding_docs",
  "embedding_memories",
  "embedding_receipts",
  "embedding_repo_chunks",
  "memory_offload_candidates",
  // A per-scope completion stamp for retrieval-index maintenance (W-36-17): bookkeeping about a
  // derived index, regenerated by the next maintenance pass when absent.
  "retrieval_maintenance_state",
  "skill_forge_clusters",
  "skill_forge_observations",
  "skills_embeddings",
  "tools_embeddings"
]);

// This is retention classification, not a claim that every relation has a database WORM
// trigger. Legacy retrieval receipts stay preserve-only: no mutation contract and no
// direct mutation contract or evidence-guarantee assignment exists for them. Their
// protected workspace-cascade effects remain explicit and non-authorizing below.
const immutableEvidenceRelations = new Set<LifecycleDurableRelation>([
  "approval_consumptions",
  "audit_events",
  "checkpoint_items",
  "checkpoints",
  "document_revisions",
  "forge_action_events",
  "hook_closeout_checkpoints",
  "resource_versions",
  "retrieval_receipts",
  "run_events",
  "scratchpad_note_occurrences",
  "seat_profile_events",
  "skill_attribution_events",
  "skill_curation_runs",
  "skill_forge_feedback",
  "skill_forge_observation_deliveries",
  "skill_forge_reviews",
  "skill_outcome_events",
  "skill_usage_records",
  "soul_events",
  "tool_call_receipts",
  "tool_invocation_attempts",
  "tool_invocation_sagas",
  "worklog_entries"
]);

export interface LifecycleRelationPolicy {
  relation: LifecycleDurableRelation;
  lifecycleClass: LifecycleClass;
  genericDeletion: GenericDeletion;
  evidenceGuarantee?: EvidenceGuarantee;
}

function classForRelation(relation: LifecycleDurableRelation): LifecycleClass {
  if (rawTelemetryRelations.has(relation)) return "raw-telemetry";
  if (liveProjectionRelations.has(relation)) return "live-projection";
  if (workflowControlRelations.has(relation)) return "workflow-control";
  if (sensitivePayloadRelations.has(relation)) return "sensitive-payload";
  if (derivedIndexRelations.has(relation)) return "derived-index";
  if (immutableEvidenceRelations.has(relation)) return "immutable-evidence";
  return "user-resource";
}

export const lifecycleRelationPolicies: readonly LifecycleRelationPolicy[] = Object.freeze(
  lifecycleDurableRelations.map((relation) => {
    const lifecycleClass = classForRelation(relation);
    return Object.freeze({
      relation,
      lifecycleClass,
      genericDeletion: lifecycleClassPolicies[lifecycleClass].genericDeletion
    });
  })
);

const lifecycleRelationPolicyByName = new Map(
  lifecycleRelationPolicies.map((policy) => [policy.relation, policy] as const)
);

export function getLifecycleRelationPolicy(relation: string): LifecycleRelationPolicy | undefined {
  return lifecycleRelationPolicyByName.get(relation as LifecycleDurableRelation);
}

export type LifecycleMutationStatus = "active" | "conditional" | "legacy-disabled";
export const lifecycleMutationKinds = Object.freeze(["delete", "truncate"] as const);
export type LifecycleMutationKind = (typeof lifecycleMutationKinds)[number];

export type LifecycleMutationSelector =
  | "expired-pure-allow-projection"
  | "created-before-bounded-window"
  | "occurred-before-bounded-window"
  | "expired-provisional-enrollment-workspace"
  | "claimed-provisional-enrollment-workspace"
  | "revoked-provisional-enrollment-workspace"
  | "rollup-covered-unpinned-bench-span"
  | "closed-month-exact-receipt-set";

export const lifecycleMutationGuards = Object.freeze([
  "system-maintenance-authority",
  "frozen-boundaries",
  "candidate-coverage-hash",
  "global-lifecycle-hold",
  "pure-allow-producer-route",
  "pending-unclaimed-enrollment",
  "provisional-workspace-reference",
  "target-workspace-owner-or-admin-claim",
  "verified-invitee-invitation-claim",
  "durable-agent-token-possession",
  "enrolling-owner-revocation-authority",
  "provisional-workspace-rehome-complete",
  "rollup-coverage",
  "pinned-release-evidence-exclusion",
  // hook_closeout_checkpoints.hook_event_id is ON DELETE RESTRICT and the checkpoint table is
  // immutable-evidence (genericDeletion forbidden), so a checkpointed hook event can neither
  // be deleted nor cascaded away. The candidate set must exclude it or the whole step aborts
  // with SQLSTATE 23503. Declared as a guard, not left as incidental SQL.
  "closeout-checkpoint-exclusion",
  "workspace-project-scope",
  "closed-month",
  "scoped-lifecycle-hold",
  "candidate-row-id-set",
  "no-dependent-rows",
  "exact-evidence-capability"
] as const);

export type LifecycleMutationGuard = (typeof lifecycleMutationGuards)[number];

export type LifecycleProtectedCascadeHandling =
  | "rehome-required-before-delete"
  | "observed-provisional-discard";

export interface LifecycleProtectedCascadeEffect {
  sourceRelation: "workspaces";
  targetRelation: "retrieval_receipts" | "tool_call_receipts";
  mutation: "delete";
  handling: LifecycleProtectedCascadeHandling;
  /** Effect inventory is descriptive and never creates a direct mutation contract. */
  authorizesDirectMutation: false;
}

export interface LifecycleMutationContract {
  id: string;
  /** Compatibility alias for directDmlOwner; transitive entrypoints are separate. */
  rpcSignature: string;
  directDmlOwner: string;
  transitiveEntrypoints: readonly string[];
  operation: string;
  mutation: LifecycleMutationKind;
  targetRelation: LifecycleDurableRelation;
  selector: LifecycleMutationSelector;
  requiredGuards: readonly LifecycleMutationGuard[];
  protectedCascadeEffects: readonly LifecycleProtectedCascadeEffect[];
  status: LifecycleMutationStatus;
  requiredEvidenceGuarantee?: EvidenceGuarantee;
}

/**
 * Forward reference to the milestone that would make exact evidence mechanically provable.
 * `dependency: "M8"` alone was unresolvable from the tree — its only definition lived in a
 * gitignored `reports/` file — so the label is carried alongside its title and a source path.
 * Anyone who hits `evidence-capability-required` can now find out what they are waiting on
 * without asking.
 *
 * `dependencySource` must stay a GIT-TRACKED path. `adrs/` is gitignored (.gitignore:71) and
 * holds zero tracked files, so pointing there would have reproduced the very defect this
 * change closes: a pointer that resolves on one laptop and nowhere else. The parity test
 * asserts trackedness, not mere presence on disk, for exactly that reason.
 */
export const lifecycleTrustedEvidenceCapability = Object.freeze({
  available: false,
  reason: "trusted-evidence-capability-unavailable" as const,
  dependency: "M8" as const,
  dependencyTitle: "Exact receipt segments and header/payload split" as const,
  dependencySource: "docs/adr-0021-m8-exact-receipt-evidence.md" as const
});

const postgresTypeStarters = new Set([
  "bigint", "bigserial", "bit", "boolean", "bytea", "char", "character", "cidr",
  "date", "decimal", "double", "inet", "integer", "interval", "json", "jsonb",
  "macaddr", "money", "numeric", "oid", "real", "record", "regclass", "serial",
  "smallint", "smallserial", "text", "time", "timestamp", "timestamptz", "timetz",
  "trigger", "tsquery", "tsvector", "uuid", "varbit", "varchar", "void", "xml"
]);

type LifecycleMutationContractInput = Omit<
  LifecycleMutationContract,
  "rpcSignature" | "transitiveEntrypoints" | "protectedCascadeEffects"
> & {
  transitiveEntrypoints?: readonly string[];
  protectedCascadeEffects?: readonly LifecycleProtectedCascadeEffect[];
};

function contract(input: LifecycleMutationContractInput): LifecycleMutationContract {
  const directDmlOwner = normalizeLifecycleRpcSignature(input.directDmlOwner);
  const transitiveEntrypoints = Object.freeze(
    [...new Set((input.transitiveEntrypoints ?? []).map(normalizeLifecycleRpcSignature))].sort()
  );
  const protectedCascadeEffects = Object.freeze(
    (input.protectedCascadeEffects ?? [])
      .map((effect) => Object.freeze({ ...effect }))
      .sort((left, right) => {
        const leftKey = `${left.sourceRelation}|${left.targetRelation}|${left.mutation}|${left.handling}`;
        const rightKey = `${right.sourceRelation}|${right.targetRelation}|${right.mutation}|${right.handling}`;
        return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
      })
  );
  return Object.freeze({
    ...input,
    rpcSignature: directDmlOwner,
    directDmlOwner,
    transitiveEntrypoints,
    requiredGuards: Object.freeze([...input.requiredGuards]),
    protectedCascadeEffects
  });
}

function protectedWorkspaceReceiptEffects(
  handling: LifecycleProtectedCascadeHandling
): readonly LifecycleProtectedCascadeEffect[] {
  return (["retrieval_receipts", "tool_call_receipts"] as const).map((targetRelation) => ({
    sourceRelation: "workspaces",
    targetRelation,
    mutation: "delete",
    handling,
    authorizesDirectMutation: false
  }));
}

/**
 * Exact direct-DML contracts for the currently effective lifecycle RPC surface.
 * Legacy compatibility RPCs that still carry DML are represented so schema drift is visible,
 * but the resolver always denies them. A fail-closed signature with no DML capability (such as
 * purge_expired_hub_events after 20260912060847) has no mutation contract. The tool-receipt
 * contract remains conditional, but no caller-shaped exact capability can satisfy it before
 * the trusted M8 producer exists.
 */
export const lifecycleMutationContracts: readonly LifecycleMutationContract[] = Object.freeze([
  contract({
    id: "legacy-policy-expiry",
    directDmlOwner: "public.purge_expired_policy_decision_events()",
    operation: "purge-expired-policy-events",
    mutation: "delete",
    targetRelation: "policy_decision_events",
    selector: "expired-pure-allow-projection",
    requiredGuards: ["pure-allow-producer-route"],
    status: "legacy-disabled"
  }),
  // 20260912060847 makes purge_expired_hub_events(integer) unconditionally fail closed and
  // revokes service_role execution. It is therefore absent here: retaining a legacy-disabled
  // contract would assert a direct-DML capability the effective SQL no longer has.
  contract({
    id: "legacy-agent-enrollment-expiry:workspaces",
    directDmlOwner: "public.expire_stale_agent_enrollments(integer)",
    operation: "expire-stale-enrollments",
    mutation: "delete",
    targetRelation: "workspaces",
    selector: "expired-provisional-enrollment-workspace",
    requiredGuards: ["pending-unclaimed-enrollment", "provisional-workspace-reference"],
    protectedCascadeEffects: protectedWorkspaceReceiptEffects(
      "observed-provisional-discard"
    ),
    status: "legacy-disabled"
  }),
  contract({
    id: "claim-agent-provisional-workspace",
    directDmlOwner: "public.claim_agent(text,uuid,uuid,uuid)",
    transitiveEntrypoints: [
      "public.claim_agent_with_invitation(text,text,uuid,text,timestamptz)"
    ],
    operation: "claim-provisional-enrollment",
    mutation: "delete",
    targetRelation: "workspaces",
    selector: "claimed-provisional-enrollment-workspace",
    requiredGuards: [
      "pending-unclaimed-enrollment",
      "provisional-workspace-reference",
      "target-workspace-owner-or-admin-claim",
      "provisional-workspace-rehome-complete"
    ],
    protectedCascadeEffects: protectedWorkspaceReceiptEffects(
      "rehome-required-before-delete"
    ),
    status: "active"
  }),
  contract({
    id: "claim-agent-with-invitation-provisional-workspace",
    directDmlOwner: "public.claim_agent_with_invitation_as_invitee(text,text,uuid,text,timestamptz)",
    operation: "claim-provisional-enrollment",
    mutation: "delete",
    targetRelation: "workspaces",
    selector: "claimed-provisional-enrollment-workspace",
    requiredGuards: [
      "pending-unclaimed-enrollment",
      "provisional-workspace-reference",
      "verified-invitee-invitation-claim",
      "provisional-workspace-rehome-complete"
    ],
    protectedCascadeEffects: protectedWorkspaceReceiptEffects(
      "rehome-required-before-delete"
    ),
    status: "active"
  }),
  contract({
    id: "revoke-agent-token-provisional-workspace",
    directDmlOwner: "public.revoke_agent_enrollment_by_token(text)",
    operation: "revoke-provisional-enrollment",
    mutation: "delete",
    targetRelation: "workspaces",
    selector: "revoked-provisional-enrollment-workspace",
    requiredGuards: [
      "provisional-workspace-reference",
      "durable-agent-token-possession"
    ],
    protectedCascadeEffects: protectedWorkspaceReceiptEffects(
      "observed-provisional-discard"
    ),
    status: "active"
  }),
  contract({
    id: "revoke-pending-agent-provisional-workspace",
    directDmlOwner: "public.revoke_pending_agent_enrollment(uuid,uuid)",
    operation: "revoke-provisional-enrollment",
    mutation: "delete",
    targetRelation: "workspaces",
    selector: "revoked-provisional-enrollment-workspace",
    requiredGuards: [
      "pending-unclaimed-enrollment",
      "provisional-workspace-reference",
      "enrolling-owner-revocation-authority"
    ],
    protectedCascadeEffects: protectedWorkspaceReceiptEffects(
      "observed-provisional-discard"
    ),
    status: "active"
  }),
  contract({
    id: "frozen-policy-expiry",
    directDmlOwner: "public.apply_frozen_policy_retention(timestamptz,timestamptz,text)",
    operation: "purge-expired-policy-events",
    mutation: "delete",
    targetRelation: "policy_decision_events",
    selector: "expired-pure-allow-projection",
    requiredGuards: [
      "system-maintenance-authority",
      "frozen-boundaries",
      "candidate-coverage-hash",
      "global-lifecycle-hold",
      "pure-allow-producer-route"
    ],
    status: "active"
  }),
  // The frozen `events` step reclaims hook_events alone. war_room_events used to ride the
  // same candidate set and coverage hash; the 2026-08-24 operator ruling made it retained
  // evidence, so it has no mutation contract here and no executor in registry.ts — it is an
  // explicit `retain-explicit` terminal path instead.
  contract({
    id: "frozen-live-projection-expiry:hook_events",
    directDmlOwner: "public.apply_frozen_hub_event_retention(timestamptz,timestamptz,text)",
    operation: "purge-live-projections",
    mutation: "delete",
    targetRelation: "hook_events",
    selector: "created-before-bounded-window",
    requiredGuards: [
      "system-maintenance-authority",
      "frozen-boundaries",
      "candidate-coverage-hash",
      "global-lifecycle-hold",
      "closeout-checkpoint-exclusion"
    ],
    status: "active"
  }),
  contract({
    id: "frozen-agent-enrollment-expiry:workspaces",
    directDmlOwner: "public.apply_frozen_agent_enrollment_retention(timestamptz,timestamptz,text)",
    operation: "expire-stale-enrollments",
    mutation: "delete",
    targetRelation: "workspaces",
    selector: "expired-provisional-enrollment-workspace",
    requiredGuards: [
      "system-maintenance-authority",
      "frozen-boundaries",
      "candidate-coverage-hash",
      "global-lifecycle-hold",
      "pending-unclaimed-enrollment",
      "provisional-workspace-reference"
    ],
    protectedCascadeEffects: protectedWorkspaceReceiptEffects(
      "observed-provisional-discard"
    ),
    status: "active"
  }),
  contract({
    id: "frozen-bench-compaction:bench_latency_spans",
    directDmlOwner: "public.apply_frozen_bench_telemetry_compaction(timestamptz,timestamptz,text)",
    operation: "compact-raw-bench",
    mutation: "delete",
    targetRelation: "bench_latency_spans",
    selector: "rollup-covered-unpinned-bench-span",
    requiredGuards: [
      "system-maintenance-authority",
      "frozen-boundaries",
      "candidate-coverage-hash",
      "global-lifecycle-hold",
      "rollup-coverage",
      "pinned-release-evidence-exclusion"
    ],
    status: "active"
  }),
  contract({
    id: "conditional-exact-tool-receipt-retirement",
    directDmlOwner:
      "public.drop_frozen_tool_receipt_partition(uuid,uuid,text,text,text,text,bigint,text,text)",
    operation: "retire-closed-tool-receipt-tier",
    mutation: "delete",
    targetRelation: "tool_call_receipts",
    selector: "closed-month-exact-receipt-set",
    requiredGuards: [
      "system-maintenance-authority",
      "workspace-project-scope",
      "closed-month",
      "scoped-lifecycle-hold",
      "candidate-row-id-set",
      "no-dependent-rows",
      "exact-evidence-capability"
    ],
    status: "conditional",
    requiredEvidenceGuarantee: "exact"
  })
]);

function normalizeTypeName(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/\btimestamp with time zone\b/g, "timestamptz")
    .replace(/\btimestamp without time zone\b/g, "timestamp")
    .replace(/\bcharacter varying\b/g, "varchar")
    .replace(/\s+/g, "");
}

export function normalizeLifecycleRpcSignature(value: string): string {
  const normalized = value.trim().toLowerCase().replaceAll('"', "");
  const open = normalized.indexOf("(");
  const close = normalized.lastIndexOf(")");
  if (open <= 0 || close !== normalized.length - 1) return normalized.replace(/\s+/g, "");
  const rawName = normalized.slice(0, open).trim();
  const name = rawName.includes(".") ? rawName : `public.${rawName}`;
  const rawArguments = normalized.slice(open + 1, close).trim();
  if (!rawArguments) return `${name}()`;
  const types = rawArguments.split(",").map((rawArgument) => {
    const withoutDefault = rawArgument.replace(/\s+default\s+[\s\S]*$/i, "").trim();
    const tokens = withoutDefault.split(/\s+/).filter(Boolean);
    while (["in", "out", "inout", "variadic"].includes(tokens[0] ?? "")) tokens.shift();
    const firstToken = tokens[0] ?? "";
    const firstTokenIsType = postgresTypeStarters.has(firstToken) ||
      firstToken.includes(".") || firstToken.endsWith("[]");
    const typeTokens = tokens.length > 1 && !firstTokenIsType && /^[a-z_][a-z0-9_]*$/.test(firstToken)
      ? tokens.slice(1)
      : tokens;
    return normalizeTypeName(typeTokens.join(" "));
  });
  return `${name}(${types.join(",")})`;
}

export interface ResolveLifecycleMutationInput {
  /** Callable entrypoint observed by the caller; may be the direct owner or a declared wrapper. */
  rpcSignature: string;
  /** Effective function whose body owns the direct DML. Defaults to rpcSignature. */
  directDmlOwner?: string;
  operation: string;
  mutation: LifecycleMutationKind;
  targetRelation: string;
  selector: string;
  providedGuards?: Iterable<string>;
  evidenceCapability?: LifecycleEvidenceCapability;
}

export interface LifecycleEvidenceCapability {
  /** Declarative input only; this shape is not a trusted deletion capability. */
  guarantee: EvidenceGuarantee;
  mechanicallyProven: boolean;
  schemaCoverageHash: string;
  restoreVerificationHash: string;
}

export type LifecycleMutationResolution =
  | { allowed: true; contract: LifecycleMutationContract }
  | {
      allowed: false;
      reason:
        | "unknown-contract"
        | "unknown-direct-dml-owner"
        | "unknown-transitive-entrypoint"
        | "unknown-mutation-kind"
        | "mutation-kind-mismatch"
        | "unknown-guards"
        | "legacy-disabled"
        | "selector-mismatch"
        | "missing-required-guards"
        | "evidence-capability-required"
        | "evidence-guarantee-mismatch"
        | "evidence-capability-unproven"
        | "trusted-evidence-capability-unavailable";
      contract?: LifecycleMutationContract;
      missingGuards?: readonly LifecycleMutationGuard[];
      unknownGuards?: readonly string[];
    };

export function resolveLifecycleMutationContract(
  input: ResolveLifecycleMutationInput
): LifecycleMutationResolution {
  if (!lifecycleMutationKinds.includes(input.mutation as LifecycleMutationKind)) {
    return { allowed: false, reason: "unknown-mutation-kind" };
  }
  const entrypoint = normalizeLifecycleRpcSignature(input.rpcSignature);
  const directDmlOwner = normalizeLifecycleRpcSignature(
    input.directDmlOwner ?? input.rpcSignature
  );
  const directOwnerContracts = lifecycleMutationContracts.filter((candidate) =>
    candidate.directDmlOwner === directDmlOwner
  );
  if (directOwnerContracts.length === 0) {
    return { allowed: false, reason: "unknown-direct-dml-owner" };
  }
  const operationContracts = directOwnerContracts.filter((candidate) =>
    candidate.operation === input.operation &&
    candidate.targetRelation === input.targetRelation
  );
  if (operationContracts.length === 0) {
    return { allowed: false, reason: "unknown-contract" };
  }
  const candidates = operationContracts.filter((candidate) =>
    candidate.mutation === input.mutation
  );
  if (candidates.length === 0) {
    return {
      allowed: false,
      reason: "mutation-kind-mismatch",
      contract: operationContracts.length === 1 ? operationContracts[0] : undefined
    };
  }
  const entrypointContracts = candidates.filter((candidate) =>
    entrypoint === candidate.directDmlOwner ||
    candidate.transitiveEntrypoints.includes(entrypoint)
  );
  if (entrypointContracts.length === 0) {
    return {
      allowed: false,
      reason: "unknown-transitive-entrypoint",
      contract: candidates.length === 1 ? candidates[0] : undefined
    };
  }
  const contract = entrypointContracts.find((candidate) => candidate.selector === input.selector);
  if (!contract) {
    return {
      allowed: false,
      reason: "selector-mismatch",
      contract: entrypointContracts.length === 1 ? entrypointContracts[0] : undefined
    };
  }
  if (contract.status === "legacy-disabled") {
    return { allowed: false, reason: "legacy-disabled", contract };
  }
  const providedGuards = new Set(input.providedGuards ?? []);
  const knownGuards = new Set<string>(lifecycleMutationGuards);
  const unknownGuards = [...providedGuards].filter((guard) => !knownGuards.has(guard)).sort();
  if (unknownGuards.length > 0) {
    return { allowed: false, reason: "unknown-guards", contract, unknownGuards };
  }
  const missingGuards = contract.requiredGuards.filter((guard) => !providedGuards.has(guard));
  if (missingGuards.length > 0) {
    return { allowed: false, reason: "missing-required-guards", contract, missingGuards };
  }
  if (contract.requiredEvidenceGuarantee) {
    const capability = input.evidenceCapability;
    if (!capability) {
      return { allowed: false, reason: "evidence-capability-required", contract };
    }
    if (contract.requiredEvidenceGuarantee !== capability.guarantee) {
      return { allowed: false, reason: "evidence-guarantee-mismatch", contract };
    }
    if (
      !capability.mechanicallyProven ||
      !/^[a-f0-9]{64}$/.test(capability.schemaCoverageHash) ||
      !/^[a-f0-9]{64}$/.test(capability.restoreVerificationHash)
    ) {
      return { allowed: false, reason: "evidence-capability-unproven", contract };
    }
    return {
      allowed: false,
      reason: lifecycleTrustedEvidenceCapability.reason,
      contract
    };
  }
  return { allowed: true, contract };
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map((key) =>
    `${JSON.stringify(key)}:${stableJson(record[key])}`
  ).join(",")}}`;
}

export function serializeDataLifecyclePolicy(): string {
  return stableJson({
    version: DATA_LIFECYCLE_POLICY_VERSION,
    evidenceGuarantees,
    mutationKinds: lifecycleMutationKinds,
    trustedEvidenceCapability: lifecycleTrustedEvidenceCapability,
    classPolicies: lifecycleClasses.map((lifecycleClass) => lifecycleClassPolicies[lifecycleClass]),
    relationPolicies: lifecycleRelationPolicies.map((policy) => ({
      ...policy,
      evidenceGuarantee: policy.evidenceGuarantee ?? null
    })),
    mutationContracts: [...lifecycleMutationContracts]
      .sort((left, right) => left.id < right.id ? -1 : left.id > right.id ? 1 : 0)
      .map((mutationContract) => ({
        ...mutationContract,
        transitiveEntrypoints: [...mutationContract.transitiveEntrypoints].sort(),
        protectedCascadeEffects: [...mutationContract.protectedCascadeEffects]
          .sort((left, right) => {
            const leftKey = `${left.sourceRelation}|${left.targetRelation}|${left.mutation}|${left.handling}`;
            const rightKey = `${right.sourceRelation}|${right.targetRelation}|${right.mutation}|${right.handling}`;
            return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
          })
          .map((effect) => ({ ...effect })),
        requiredGuards: [...mutationContract.requiredGuards].sort(),
        requiredEvidenceGuarantee: mutationContract.requiredEvidenceGuarantee ?? null
      }))
  });
}

export const DATA_LIFECYCLE_POLICY_HASH = createHash("sha256")
  .update(serializeDataLifecyclePolicy(), "utf8")
  .digest("hex");
