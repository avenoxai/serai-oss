/**
 * Compatibility registry derived from the canonical lifecycle policy.
 *
 * Schema-contract tests still compare `relation` against every forward-only base
 * table. Relation classes, class defaults, generic deletion posture, version, and
 * policy hash live in policy.ts so runtime views cannot drift from mutation policy.
 *
 * Classification alone is not a lifecycle. A relation whose class implies row removal
 * must resolve to a terminal path that can actually run — a bound selector, a named
 * executor, and a cadence that drives it — or to an explicit, costed decision to retain
 * it. "Retain forever" is a statement someone has to write down here; it is never the
 * value produced by forgetting. Omission throws at module load, which is deliberate:
 * adding a durable table without a lifecycle decision must break the build, not go quiet.
 */
import {
  DATA_LIFECYCLE_POLICY_HASH,
  DATA_LIFECYCLE_POLICY_VERSION,
  getLifecycleRelationPolicy,
  lifecycleClassPolicies,
  lifecycleClasses,
  lifecycleDurableRelations,
  lifecycleMutationContracts,
  type LifecycleClass,
  type LifecycleMutationContract,
  type LifecycleRelationPolicy,
  type LifecycleTerminalAction
} from "./policy.js";

import {
  BENCH_SPAN_RETENTION_EXECUTOR,
  BENCH_SPAN_RETENTION_OPERATION,
  BENCH_SPAN_RETENTION_QUERY_ID
} from "./bench-span-retention.js";

export {
  DATA_LIFECYCLE_POLICY_VERSION,
  lifecycleClasses,
  lifecycleDurableRelations,
  type LifecycleClass
} from "./policy.js";

export type LifecycleScope =
  | {
      kind: "workspace";
      workspaceField: string;
      projectField?: string;
    }
  | {
      kind: "system-global";
      authority: "system-maintenance";
    }
  | {
      kind: "host-local";
      authority: "host-operator";
    };

/**
 * Terminal actions that keep the rows in place; retention is the class contract itself.
 * This is the closed list, and everything else counts as row removal — so a terminal
 * action added to policy.ts later arrives needing a lifecycle decision instead of
 * inheriting silence.
 */
export const retainingLifecycleTerminalActions = Object.freeze([
  "retain",
  "archive",
  "tier"
] as const);

export type RetainingLifecycleTerminalAction = (typeof retainingLifecycleTerminalActions)[number];

/**
 * Terminal actions that remove or rewrite rows. A relation classified into one of these
 * has an obligation: something has to be able to execute it, or someone has to say out
 * loud that it never will.
 */
export type MutatingLifecycleTerminalAction = Exclude<
  LifecycleTerminalAction,
  RetainingLifecycleTerminalAction
>;

const retainingTerminalActionSet: ReadonlySet<string> = new Set(retainingLifecycleTerminalActions);

export function isMutatingLifecycleTerminalAction(
  action: LifecycleTerminalAction
): action is MutatingLifecycleTerminalAction {
  return !retainingTerminalActionSet.has(action);
}

/** How a terminal action is actually driven end to end. */
export type LifecycleExecutionDriver =
  | "frozen-window-rpc"
  | "janitor-store-sweep"
  | "local-cache-sweep";

export interface LifecycleExecutionBinding {
  driver: LifecycleExecutionDriver;
  /** Bounded row selectors the executor is allowed to act on. Never "the whole table". */
  selectors: readonly string[];
  /** SQL owners or in-process sweeps that perform the terminal action. */
  executors: readonly string[];
  /** What drives the executor. Contracts live in policy.ts; scheduling does not. */
  cadence: string;
}

export interface LifecycleRetainDecision {
  /** Why nothing can run today. Stated, never inferred from omission. */
  reason: string;
  /** What makes this relation grow. */
  costDriver: string;
  /** The accepted growth bound. "unbounded" is allowed, but it has to be said out loud. */
  writeBound: string;
  /** When the retain decision is re-opened. */
  reviewCadence: string;
}

export type LifecycleTerminalPath =
  | ({
      kind: "executable";
      terminalAction: MutatingLifecycleTerminalAction;
      /** Canonical mutation contracts whose operation resolves to this terminal action. */
      contractIds: readonly string[];
    } & LifecycleExecutionBinding)
  | ({
      kind: "retain-explicit";
      terminalAction: MutatingLifecycleTerminalAction;
    } & LifecycleRetainDecision)
  | {
      kind: "class-terminal";
      terminalAction: RetainingLifecycleTerminalAction;
    };

export interface LifecycleRegistryEntry {
  id: string;
  owner: string;
  storeKind: "supabase-table" | "local-artifact";
  relation?: string;
  artifactPattern?: string;
  lifecycleClass: LifecycleClass;
  scope: LifecycleScope;
  ageSource: string;
  hotWindowDays?: number;
  terminalAction: LifecycleTerminalAction;
  legalHold: "blocks-action";
  hardDelete: boolean;
  sourceOfTruth?: string;
  rebuildSource?: string;
  /** Whether the classified terminal action can actually run, or is deliberately retained. */
  terminalPath: LifecycleTerminalPath;
  planner: string;
  executor: string;
  metrics: readonly string[];
  sdkDisposition: "runtime-only";
}

const systemGlobalRelations = new Set<string>([
  "agent_enrollments",
  "owner_api_keys",
  // Pre-launch waitlist: a signup exists before any workspace does, so the table carries no
  // workspace_id and the default tenant scope would be wrong.
  "waitlist_signups"
]);

function ownerForRelation(relation: string): string {
  if (relation.startsWith("bench_")) return "benchmarking";
  if (relation.startsWith("skill_") || relation === "skills_embeddings") return "skills";
  if (relation.startsWith("embedding_") || relation === "tools_embeddings") return "retrieval";
  if (relation.startsWith("workflow_") || relation === "runs" || relation === "run_events") return "workflows";
  if (relation.startsWith("policy_") || relation.startsWith("approval_") || relation === "tool_trust_presets") return "governance";
  if (relation.startsWith("document_") || relation === "documents") return "documents";
  if (relation.startsWith("memory_") || relation === "memories" || relation === "facts") return "memory";
  if (relation.startsWith("agent_") || relation.startsWith("seat_") || relation.startsWith("soul_")) return "agents";
  if (relation.startsWith("resource_") || relation === "checkpoints" || relation === "checkpoint_items") return "versioning";
  if (relation.startsWith("tool_")) return "tools";
  if (relation.startsWith("dataset_") || relation === "datasets") return "datasets";
  if (relation.startsWith("operation_") || relation === "operations") return "operations";
  if (relation.startsWith("workspace_") || relation === "workspaces" || relation === "projects") return "workspaces";
  if (relation.startsWith("extension_") || relation.startsWith("integration_") || relation.startsWith("mcp_")) return "extensions";
  if (relation.startsWith("retrieval_")) return "retrieval";
  if (relation.startsWith("delegation_")) return "delegation";
  if (relation.startsWith("scratchpad_")) return "scratchpad";
  return "control-plane";
}

/**
 * Exact terminal-action names are the generic contract; the aliases below are the
 * deliberately narrow janitor operations that implement those actions. Declared before
 * the registry is built because terminal-path resolution consumes it during module load.
 */
const lifecyclePlanOperationActions: Readonly<Record<string, LifecycleTerminalAction>> = Object.freeze({
  "purge-expired-policy-events": "delete-after-source",
  "compact-raw-bench": "compact-delete",
  // The rollup-free half of raw-telemetry compact-delete. The operator ruled on 2026-08-24 that
  // latency telemetry may be lossy, and HUBREV-D3 (2026-09-24) turned the valve on; see
  // data-lifecycle/bench-span-retention.ts.
  [BENCH_SPAN_RETENTION_OPERATION]: "compact-delete",
  "purge-live-projections": "delete-after-source",
  "expire-stale-enrollments": "expire-settle",
  expire: "expire-settle",
  "settle-terminal-workflow-runs": "expire-settle"
});

function resolvePlanOperationAction(operation: string): string {
  return lifecyclePlanOperationActions[operation] ?? operation;
}

const JANITOR_CADENCE =
  "janitor run driven by a system-maintenance schedule (workflow_schedules.target_kind = janitor); " +
  "applied only through a frozen lifecycle plan";

/**
 * The complete set of durable relations something can actually act on today. Every key is
 * a deliberate claim that a bound selector, a named executor, and a driver all exist. The
 * reconciliation below refuses stale keys, so this ledger cannot quietly outlive its code.
 */
const lifecycleExecutionBindings: Readonly<Record<string, LifecycleExecutionBinding>> = Object.freeze({
  policy_decision_events: Object.freeze({
    driver: "frozen-window-rpc",
    selectors: ["janitor-policy-expiry-v1"],
    executors: ["public.apply_frozen_policy_retention(timestamptz,timestamptz,text)"],
    cadence: `${JANITOR_CADENCE} — \`policy\` step`
  }),
  hook_events: Object.freeze({
    driver: "frozen-window-rpc",
    selectors: ["janitor-event-retention-v1"],
    executors: ["public.apply_frozen_hub_event_retention(timestamptz,timestamptz,text)"],
    cadence: `${JANITOR_CADENCE} — \`events\` step`
  }),
  // Two executors, one terminal action. The bounded in-process retention sweep (HUBREV-P9) is
  // what runs on the daily cadence; the frozen SQL compactor stays declared but refused unless a
  // caller opts into benchPurge=coverage-gated. `assertBindingIsUsable` still holds the SQL
  // executor to the exact mutation-contract check under this driver.
  bench_latency_spans: Object.freeze({
    driver: "janitor-store-sweep",
    selectors: [BENCH_SPAN_RETENTION_QUERY_ID, "janitor-bench-retention-v1"],
    executors: [
      BENCH_SPAN_RETENTION_EXECUTOR,
      "public.apply_frozen_bench_telemetry_compaction(timestamptz,timestamptz,text)"
    ],
    cadence:
      `${JANITOR_CADENCE} — bounded raw-span retention (at most 50,000 rows per run in 100-row ` +
      "batches, rollup-free, on when the scheduled janitor states benchSpanRetention=bounded); the " +
      "`bench` SQL compaction step stays refused unless the caller opts in with benchPurge=coverage-gated"
  }),
  // Verified against the effective SQL (20260725190000_lifecycle_frozen_system_maintenance.sql):
  // this RPC SETTLES enrollment rows — `update public.agent_enrollments set status = 'expired'`
  // — and the only DELETE it issues is `delete from public.workspaces` for the provisional
  // workspace. That is why this binding resolves to an executable path with EMPTY contractIds:
  // `lifecycleMutationContracts` tracks direct delete/truncate DML, and no row is ever removed
  // from agent_enrollments. The relation's terminal action is `expire-settle`, and the settle
  // is exactly what runs. It is not a missing delete contract.
  agent_enrollments: Object.freeze({
    driver: "frozen-window-rpc",
    selectors: ["janitor-enrollment-expiry-v1"],
    executors: ["public.apply_frozen_agent_enrollment_retention(timestamptz,timestamptz,text)"],
    cadence: `${JANITOR_CADENCE} — \`enrollments\` step`
  }),
  approval_requests: Object.freeze({
    driver: "janitor-store-sweep",
    selectors: ["janitor-expired-approvals-v1"],
    executors: ["sweepExpiredApprovalsOnStore"],
    cadence: `${JANITOR_CADENCE} — \`approvals\` sweep`
  }),
  delegation_messages: Object.freeze({
    driver: "janitor-store-sweep",
    selectors: ["janitor-expired-delegations-v1"],
    executors: ["sweepExpiredDelegationQuestionsOnStore"],
    cadence: `${JANITOR_CADENCE} — \`delegations\` sweep`
  }),
  encrypted_payloads: Object.freeze({
    driver: "janitor-store-sweep",
    selectors: ["janitor-encrypted-payload-expiry-v1"],
    executors: ["LifecycleStore.deleteEncryptedPayload"],
    cadence: `${JANITOR_CADENCE} — per-payload safe-envelope expiry with a deletion receipt`
  }),
  runs: Object.freeze({
    driver: "janitor-store-sweep",
    selectors: ["janitor-terminal-run-reap-72h-v1"],
    executors: ["reapWorkflowRunsOnStore"],
    cadence: `${JANITOR_CADENCE} — \`fleet-reap\` sweep after the terminal-run grace window`
  })
});

const RETAIN_NO_EXECUTOR =
  "Classified for row removal, but no active mutation contract and no janitor sweep targets " +
  "this relation. Retention is the current decision, not an oversight.";

const RETAIN_REVIEW_CADENCE = "re-decided at the next data-lifecycle policy version";

function retain(costDriver: string, writeBound: string): LifecycleRetainDecision {
  return Object.freeze({
    reason: RETAIN_NO_EXECUTOR,
    costDriver,
    writeBound,
    reviewCadence: RETAIN_REVIEW_CADENCE
  });
}

/**
 * Durable relations whose class implies row removal but which nothing can execute. Each
 * key is a deliberate, costed decision to keep the rows: what drives the writes and what
 * bound (if any) the growth respects. A relation missing from BOTH ledgers throws.
 */
const lifecycleRetainDecisions: Readonly<Record<string, LifecycleRetainDecision>> = Object.freeze({
  // live-projection / delete-after-source
  context_exposures: retain(
    "one row per context-frame exposure recorded for a session",
    "unbounded: grows with agent session volume"
  ),
  health_score_snapshots: retain(
    "one row per health scoring run per scope",
    "unbounded: grows with scoring frequency x scope count"
  ),
  metric_snapshots: retain(
    "one row per metric rollup window per scope",
    "unbounded: grows with rollup frequency x scope count"
  ),
  retrieval_usage_records: retain(
    "one row per retrieval hit attributed back to a receipt",
    "unbounded: grows with retrieval call volume"
  ),
  // Not a "nothing targets it" retain: the executors existed and were removed on purpose.
  // Both generic event-retention families once deleted these rows alongside hook_events.
  // `20260825120000_split_hub_event_retention_war_room.sql` removed the war-room half, and
  // `20260912060847_war_room_worm_and_legacy_purge_fence.sql` disabled the remaining unfrozen
  // signature and installed the physical UPDATE/DELETE/TRUNCATE WORM boundary. No
  // `*_war_room_*` twin RPC or mutation exception exists.
  war_room_events: Object.freeze({
    reason:
      "Operator ruling 2026-08-24: war-room rows are retained evidence, not an expiring live " +
      "projection. No mutation contract, janitor sweep, or frozen-window RPC may remove them. " +
      "The database WORM trigger rejects direct UPDATE/DELETE/TRUNCATE and implicit FK SET NULL " +
      "or CASCADE mutations, so the run_events.war_room_event_id provenance pointer survives. " +
      "The relation remains a hot live projection with an explicit retain override; a future " +
      "cold-tier contract may change that class without weakening the WORM boundary.",
    costDriver: "one row per broadcast war-room event per project",
    writeBound:
      "unbounded: grows with war-room activity, but small in practice. Measured live 2026-08-25 " +
      "at 4,226 rows / 4,536 kB against hook_events at 199,594 rows / 181 MB — 2.4% of the " +
      "pair's bytes, which is what makes keeping the audit trail the cheap side of the trade. " +
      "Nothing was actually being reclaimed: zero rows in either relation are past the 90-day " +
      "horizon (oldest 2026-06-10), so the split gives up a future reclaim, not a current one",
    reviewCadence:
      "re-opened only by a new operator ruling, or by a cold-tier/archive contract that can " +
      "move these rows off the hot table without destroying them"
  }),
  workflow_live_items: retain(
    "one row per live workflow board item",
    "unbounded: grows with workflow item volume; terminal items are never reclaimed"
  ),

  // raw-telemetry / compact-delete
  bench_experiment_events: retain(
    "one row per benchmark experiment event",
    "unbounded: grows with benchmark run volume, with no rollup to compact into"
  ),
  bench_traces: retain(
    "one row per benchmark trace",
    "unbounded: grows with benchmark run volume, with no rollup to compact into"
  ),

  // workflow-control / expire-settle
  acp_sessions: retain(
    "one row per ACP session",
    "unbounded: grows with ACP client session volume"
  ),
  actor_scope_intents: retain(
    "one row per declared actor scope intent",
    "unbounded: grows with scope-switch volume"
  ),
  agent_heartbeats: retain(
    "one row per agent heartbeat",
    "unbounded and high-rate: grows with liveness reporting frequency x live agent count"
  ),
  delegation_records: retain(
    "one row per delegation lane record",
    "unbounded: grows with delegated lane volume"
  ),
  inbound_events: retain(
    "one row per inbound trigger event",
    "unbounded: grows with external trigger volume"
  ),
  operation_cycles: retain(
    "one row per operation cycle",
    "unbounded: grows with cycles per operation over time"
  ),
  owner_elevation_grants: retain(
    "one row per owner elevation grant",
    "bounded per owner by elevation frequency; unbounded across time"
  ),
  recipe_run_plans: retain(
    "one row per capability recipe run plan",
    "unbounded: grows with recipe execution volume"
  ),
  session_extension_activations: retain(
    "one row per extension activation inside a session",
    "unbounded: grows with session volume x activated extensions"
  ),
  sessions: retain(
    "one row per agent session",
    "unbounded: grows with session volume across every surface"
  ),
  trigger_registrations: retain(
    "one row per registered trigger",
    "bounded by live trigger registrations per project; revoked rows are retained"
  ),
  workflow_schedules: retain(
    "one row per workflow schedule",
    "bounded by configured schedules per project; retired schedules are retained"
  ),
  workflow_tasks: retain(
    "one row per workflow task",
    "unbounded: grows with task volume; terminal tasks are never settled away"
  ),

  // derived-index / rebuild-delete
  acp_capability_snapshots: retain(
    "one row per ACP capability snapshot generation",
    "unbounded: grows with capability refresh frequency"
  ),
  compaction_artifacts: retain(
    "one row per compaction artifact produced by a compaction run",
    "unbounded: grows with compaction run volume"
  ),
  document_chunks: retain(
    "one row per document chunk per index generation",
    "unbounded: grows with document volume x re-index generations"
  ),
  document_index_jobs: retain(
    "one row per document index job",
    "unbounded: grows with index job volume; completed jobs are retained"
  ),
  embedding_chats: retain(
    "one row per embedded chat segment per model generation",
    "unbounded: grows with chat volume x embedding model generations"
  ),
  embedding_docs: retain(
    "one row per embedded document chunk per model generation",
    "unbounded: grows with document volume x embedding model generations"
  ),
  embedding_memories: retain(
    "one row per embedded memory per model generation",
    "unbounded: grows with memory volume x embedding model generations"
  ),
  embedding_receipts: retain(
    "one row per embedded receipt per model generation",
    "unbounded: grows with receipt volume x embedding model generations"
  ),
  embedding_repo_chunks: retain(
    "one row per embedded repository chunk per model generation",
    "unbounded: grows with indexed repository size x embedding model generations"
  ),
  memory_offload_candidates: retain(
    "one row per memory offload candidate proposed by a scan",
    "unbounded: grows with offload scan frequency"
  ),
  retrieval_maintenance_state: retain(
    "one upserted completion stamp per (workspace, project, actor, surface) job key",
    "bounded per identity: scopes × distinct (actorId, surface) identities that ever ran; rows are not reclaimed on agent revocation or rotation"
  ),
  skill_forge_clusters: retain(
    "one row per forge cluster per clustering run",
    "unbounded: grows with clustering run volume; superseded clusters are retained"
  ),
  skill_forge_observations: retain(
    "one row per forge observation",
    "unbounded: grows with observed session volume"
  ),
  skills_embeddings: retain(
    "one row per skill per embedding model generation",
    "bounded by skill count x embedding model generations"
  ),
  tools_embeddings: retain(
    "one row per tool per embedding model generation",
    "bounded by catalog tool count x embedding model generations"
  )
});

/**
 * A repair is not a lifecycle.
 *
 * Everything above answers "how do this relation's rows END" — the terminal action, who can run
 * it, and what it removes. Some relations also carry an INTEGRITY obligation that removes nothing:
 * a durable row whose audit pointer went missing has to be repairable, and a relation that RETAINS
 * its rows forever is exactly the place where nothing else will ever come along and fix it.
 *
 * These are declared here, under the same discipline the terminal ledgers use — a named operation,
 * a bound selector, a named executor, a cadence, and a stated reason — with one extra invariant
 * enforced at module load: a repair operation may never be an alias for a terminal action. That is
 * what keeps this from becoming a side door through which a delete reaches a retained relation.
 */
export interface LifecycleIntegrityRepair {
  /** Narrow plan operation that implements the repair. Never a terminal-action alias. */
  operation: string;
  /** Bound row selector the executor is allowed to act on. Never "the whole table". */
  queryId: string;
  executors: readonly string[];
  cadence: string;
  /** Stated out loud, and structurally `false`: a repair rewrites in place and removes no row. */
  removesRows: false;
  /** Why the relation needs a repair path at all. */
  reason: string;
}

/**
 * Durable relations with a declared, non-destructive integrity repair.
 *
 * `workflow_tasks` is the first: `createWorkflowTaskOnStore` mints the creation receipt before the
 * task row, but a historical writer did not, leaving rows with a null `receipt_id`.
 * `repairWorkflowTaskCreationReceipt` already rebuilds that evidence — only when a governed
 * mutation touches the task. Terminal tasks are never touched again AND are never settled away
 * (see the retain decision below), so without a sweep the orphan population is permanent.
 */
const lifecycleIntegrityRepairs: Readonly<Record<string, LifecycleIntegrityRepair>> = Object.freeze({
  workflow_tasks: Object.freeze({
    operation: "repair-orphan-task-creation-receipts",
    queryId: "janitor-orphan-task-receipt-repair-v1",
    executors: ["repairWorkflowTaskCreationReceipt"],
    cadence: `${JANITOR_CADENCE} — \`table:workflow_tasks\` creation-receipt repair item`,
    removesRows: false,
    reason:
      "Creation receipts are attached receipt-first today, but rows written by the pre-2026-08-23 " +
      "path carry a null receipt_id. The on-touch repair cannot reach a task that is already " +
      "terminal, and the relation's terminal action is an explicit retain, so nothing else ever " +
      "will. The repair restores the audit pointer and keeps every row."
  })
});

/**
 * Refuse an integrity-repair ledger that is not fully declared, or that aliases a terminal action.
 *
 * Exported and ledger-injectable so the refusal paths are testable without mutating module state —
 * the aliasing clause in particular is the one that keeps this from becoming a side door through
 * which a delete reaches a retained relation, and a guard nobody can exercise is not a guard.
 */
export function assertLifecycleIntegrityRepairsAreDeclared(
  ledger: Readonly<Record<string, LifecycleIntegrityRepair>>,
  durableRelations: readonly string[] = lifecycleDurableRelations
): void {
  const durable = new Set<string>(durableRelations);
  for (const [relation, repair] of Object.entries(ledger)) {
    if (!durable.has(relation)) {
      throw new Error(`Lifecycle integrity repair names ${relation}, which is not a durable relation.`);
    }
    if (Object.prototype.hasOwnProperty.call(lifecyclePlanOperationActions, repair.operation)) {
      throw new Error(
        `Lifecycle integrity repair for ${relation} claims ${repair.operation}, which is a terminal ` +
        "action alias; a repair must never resolve to row removal."
      );
    }
    if (!repair.operation.trim() || !repair.queryId.trim() || !repair.cadence.trim() || !repair.reason.trim()) {
      throw new Error(`Lifecycle integrity repair for ${relation} is not declared; it needs a selector, cadence, and reason.`);
    }
    if (repair.executors.length === 0 || repair.executors.some((value) => !value.trim())) {
      throw new Error(`Lifecycle integrity repair for ${relation} declares no executor.`);
    }
  }
}

/** The declared integrity repair for a registry id, or undefined when the relation has none. */
export function lifecycleIntegrityRepairForRegistryId(
  registryId: string
): LifecycleIntegrityRepair | undefined {
  const relation = registryId.startsWith("table:") ? registryId.slice("table:".length) : undefined;
  if (!relation) return undefined;
  return Object.prototype.hasOwnProperty.call(lifecycleIntegrityRepairs, relation)
    ? lifecycleIntegrityRepairs[relation]
    : undefined;
}

/** Local artifact families share one host-local sweeper, so they share one binding key. */
const LOCAL_ARTIFACT_SUBJECT = "local-artifact-family";

const localArtifactExecutionBindings: Readonly<Record<string, LifecycleExecutionBinding>> =
  Object.freeze({
    [LOCAL_ARTIFACT_SUBJECT]: Object.freeze({
      driver: "local-cache-sweep",
      selectors: ["artifact-pattern-plus-hot-window"],
      executors: ["local-cache-lifecycle"],
      cadence: "host-operator local cache sweep, bounded by the family hot window"
    })
  });

function assertBindingIsUsable(
  subject: string,
  terminalAction: LifecycleTerminalAction,
  binding: LifecycleExecutionBinding,
  contracts: readonly LifecycleMutationContract[]
): void {
  if (binding.selectors.length === 0 || binding.selectors.some((value) => !value.trim())) {
    throw new Error(`Lifecycle execution binding for ${subject} declares no bound selector.`);
  }
  if (binding.executors.length === 0 || binding.executors.some((value) => !value.trim())) {
    throw new Error(`Lifecycle execution binding for ${subject} declares no executor.`);
  }
  if (!binding.cadence.trim()) {
    throw new Error(`Lifecycle execution binding for ${subject} declares no cadence.`);
  }
  if (binding.driver === "frozen-window-rpc") {
    for (const executor of binding.executors) {
      const exactOwner = contracts.some((mutationContract) =>
        mutationContract.status === "active" &&
        mutationContract.targetRelation === subject &&
        resolvePlanOperationAction(mutationContract.operation) === terminalAction &&
        mutationContract.directDmlOwner === executor
      );
      // agent_enrollments is the one settle-only frozen RPC. It updates enrollment state and
      // deletes only the provisional workspace, so no direct-DML contract targets enrollments.
      // Keep this exception exact across relation, action, and executor; it must not become a
      // general escape hatch for globally active owners.
      const exactSettleOnlyExecutor =
        subject === "agent_enrollments" &&
        terminalAction === "expire-settle" &&
        executor === "public.apply_frozen_agent_enrollment_retention(timestamptz,timestamptz,text)";
      if (!exactOwner && !exactSettleOnlyExecutor) {
        throw new Error(
          `Lifecycle execution binding for ${subject} names ${executor}, which does not own the exact ` +
          `${subject} / ${terminalAction} tuple of any active canonical mutation contract.`
        );
      }
    }
  }
  // Any other driver may also name a SQL owner next to its in-process sweeps (bench_latency_spans
  // does). That owner is held to the same exact-contract check; sweep names stay free-form.
  if (binding.driver !== "frozen-window-rpc") {
    for (const executor of binding.executors.filter((value) => /^public\.[a-z_]+\(/.test(value))) {
      const exactOwner = contracts.some((mutationContract) =>
        mutationContract.status === "active" &&
        mutationContract.targetRelation === subject &&
        resolvePlanOperationAction(mutationContract.operation) === terminalAction &&
        mutationContract.directDmlOwner === executor
      );
      if (!exactOwner) {
        throw new Error(
          `Lifecycle execution binding for ${subject} names ${executor}, which does not own the exact ` +
          `${subject} / ${terminalAction} tuple of any active canonical mutation contract.`
        );
      }
    }
  }
}

function assertRetainDecisionIsCosted(subject: string, decision: LifecycleRetainDecision): void {
  const missing = (["reason", "costDriver", "writeBound", "reviewCadence"] as const)
    .filter((field) => !decision[field].trim());
  if (missing.length > 0) {
    throw new Error(
      `Lifecycle retain decision for ${subject} is not costed; missing ${missing.join(", ")}.`
    );
  }
}

export interface ResolveLifecycleTerminalPathInput {
  /** Relation name for durable tables, or the shared local-artifact family key. */
  subject: string;
  lifecycleClass: LifecycleClass;
  terminalAction?: LifecycleTerminalAction;
  bindings?: Readonly<Record<string, LifecycleExecutionBinding>>;
  retainDecisions?: Readonly<Record<string, LifecycleRetainDecision>>;
  contracts?: readonly LifecycleMutationContract[];
}

/**
 * Resolve one subject's terminal path, or refuse. Ledgers are injectable so the refusal
 * paths are testable without mutating module state.
 */
export function resolveLifecycleTerminalPath(
  input: ResolveLifecycleTerminalPathInput
): LifecycleTerminalPath {
  const terminalAction =
    input.terminalAction ?? lifecycleClassPolicies[input.lifecycleClass].terminalAction;
  const bindings = input.bindings ?? lifecycleExecutionBindings;
  const retainDecisions = input.retainDecisions ?? lifecycleRetainDecisions;
  const contracts = input.contracts ?? lifecycleMutationContracts;
  const binding = Object.prototype.hasOwnProperty.call(bindings, input.subject)
    ? bindings[input.subject]
    : undefined;
  const decision = Object.prototype.hasOwnProperty.call(retainDecisions, input.subject)
    ? retainDecisions[input.subject]
    : undefined;

  if (!isMutatingLifecycleTerminalAction(terminalAction)) {
    // Retained classes keep their rows by contract. Exceptional-subset deletes (for
    // example discarding a provisional workspace) run under their own exact contract and
    // never become this relation's ordinary lifecycle.
    if (binding) {
      throw new Error(
        `Lifecycle execution binding for ${input.subject} is stale: ${terminalAction} does not remove rows.`
      );
    }
    if (decision) {
      throw new Error(
        `Lifecycle retain decision for ${input.subject} is stale: ${terminalAction} already retains rows.`
      );
    }
    return Object.freeze({ kind: "class-terminal", terminalAction });
  }

  const contractIds = contracts
    .filter((mutationContract) =>
      mutationContract.status === "active" &&
      mutationContract.targetRelation === input.subject &&
      resolvePlanOperationAction(mutationContract.operation) === terminalAction
    )
    .map((mutationContract) => mutationContract.id)
    .sort();

  if (binding) {
    if (decision) {
      throw new Error(
        `Lifecycle terminal path for ${input.subject} is both executable and retained; pick one.`
      );
    }
    assertBindingIsUsable(input.subject, terminalAction, binding, contracts);
    return Object.freeze({
      kind: "executable",
      terminalAction,
      contractIds: Object.freeze(contractIds),
      driver: binding.driver,
      selectors: Object.freeze([...binding.selectors]),
      executors: Object.freeze([...binding.executors]),
      cadence: binding.cadence
    });
  }

  if (contractIds.length > 0) {
    throw new Error(
      `Lifecycle relation ${input.subject} has active mutation contracts (${contractIds.join(", ")}) ` +
      "but no declared execution binding; nothing drives them."
    );
  }

  if (!decision) {
    throw new Error(
      `Missing executable lifecycle for ${input.subject}. Class ${input.lifecycleClass} implies ` +
      `${terminalAction}, so declare an execution binding (selector + executor + cadence) or an ` +
      "explicit costed retain decision. Silence is not a lifecycle."
    );
  }
  assertRetainDecisionIsCosted(input.subject, decision);
  return Object.freeze({ kind: "retain-explicit", terminalAction, ...decision });
}

// Ledger reconciliation runs before the registry is built: a key that names a relation the
// schema no longer has, or a relation claimed by both ledgers, fails the build immediately.
(function assertLifecycleTerminalLedgers(): void {
  const durable = new Set<string>(lifecycleDurableRelations);
  for (const [ledgerName, keys] of [
    ["execution binding", Object.keys(lifecycleExecutionBindings)],
    ["retain decision", Object.keys(lifecycleRetainDecisions)]
  ] as const) {
    for (const key of keys) {
      if (!durable.has(key)) {
        throw new Error(`Lifecycle ${ledgerName} names ${key}, which is not a durable relation.`);
      }
    }
  }
  for (const key of Object.keys(lifecycleExecutionBindings)) {
    if (Object.prototype.hasOwnProperty.call(lifecycleRetainDecisions, key)) {
      throw new Error(`Lifecycle relation ${key} is both executable and retained; pick one.`);
    }
  }
  assertLifecycleIntegrityRepairsAreDeclared(lifecycleIntegrityRepairs);
})();

function compatibilityPolicy(
  lifecycleClass: LifecycleClass,
  relationPolicy?: LifecycleRelationPolicy
): Pick<
  LifecycleRegistryEntry,
  | "ageSource"
  | "hotWindowDays"
  | "terminalAction"
  | "hardDelete"
  | "sourceOfTruth"
  | "rebuildSource"
  | "terminalPath"
> {
  const classPolicy = lifecycleClassPolicies[lifecycleClass];
  const genericDeletion = relationPolicy?.genericDeletion ?? classPolicy.genericDeletion;
  const terminalPath = relationPolicy
    ? resolveLifecycleTerminalPath({
        subject: relationPolicy.relation,
        lifecycleClass,
        terminalAction: classPolicy.terminalAction
      })
    : resolveLifecycleTerminalPath({
        subject: LOCAL_ARTIFACT_SUBJECT,
        lifecycleClass,
        terminalAction: classPolicy.terminalAction,
        bindings: localArtifactExecutionBindings,
        retainDecisions: {}
      });
  return {
    ageSource: classPolicy.ageSource,
    hotWindowDays: classPolicy.hotWindowDays,
    terminalAction: classPolicy.terminalAction,
    hardDelete: genericDeletion === "allowed",
    sourceOfTruth: classPolicy.sourceOfTruth,
    rebuildSource: classPolicy.rebuildSource,
    terminalPath
  };
}

function tableEntry(relation: string): LifecycleRegistryEntry {
  const relationPolicy = getLifecycleRelationPolicy(relation);
  if (!relationPolicy) throw new Error(`Missing canonical lifecycle policy for ${relation}.`);
  const scope: LifecycleScope = systemGlobalRelations.has(relation)
    ? { kind: "system-global", authority: "system-maintenance" }
    : relation === "workspaces"
      ? { kind: "workspace", workspaceField: "id" }
      : { kind: "workspace", workspaceField: "workspace_id", projectField: "project_id" };
  return {
    id: `table:${relation}`,
    owner: ownerForRelation(relation),
    storeKind: "supabase-table",
    relation,
    lifecycleClass: relationPolicy.lifecycleClass,
    scope,
    ...compatibilityPolicy(relationPolicy.lifecycleClass, relationPolicy),
    legalHold: "blocks-action",
    planner: "data-lifecycle",
    executor: "data-lifecycle",
    metrics: ["eligible_rows", "estimated_bytes", "oldest_eligible_at", "blocked_rows"],
    sdkDisposition: "runtime-only"
  };
}

const genericLifecycleLocalArtifactFamilies: readonly LifecycleRegistryEntry[] = [
  ["snapshot", "snapshot.json", 1],
  ["outbox-open", "outbox.jsonl", 7],
  ["outbox-segments", "outbox.segments/*.jsonl", 7],
  ["outbox-dlq", "outbox.dlq.jsonl", 7],
  ["outbox-retry", "outbox.retry.json", 7],
  ["failure-search-outbox", "failure-search.outbox.jsonl", 7],
  ["failure-search-dlq", "failure-search.dlq.jsonl", 7],
  ["failure-search-quarantine", "failure-search.quarantine.jsonl", 7],
  ["sync-state", "sync.state.json", 7],
  ["embeddings", "embeddings/**", 30],
  ["fleet-state", "fleets/*", 14],
  ["fleet-logs", "fleets/*/logs/**", 14],
  ["fleet-worktrees", "fleets/*/worktrees/**", 1],
  ["conductor-journal", "fleets/*/conductor*.jsonl", 14],
  ["harness-cache", "harness/**", 7]
].map(([id, artifactPattern, hotWindowDays]) => ({
  id: `local:${id}`,
  owner: "host-runtime",
  storeKind: "local-artifact",
  artifactPattern: String(artifactPattern),
  lifecycleClass: "runtime-cache",
  scope: { kind: "host-local", authority: "host-operator" },
  ...compatibilityPolicy("runtime-cache"),
  hotWindowDays: Number(hotWindowDays),
  legalHold: "blocks-action",
  planner: "local-cache-lifecycle",
  executor: "local-cache-lifecycle",
  metrics: ["bytes", "eligible_bytes", "blocked_bytes", "oldest_eligible_at"],
  sdkDisposition: "runtime-only"
}));

/**
 * These three protocol files are one fail-closed safety unit, not independently
 * deletable cache entries. Mirror checkpoint/prune owns their contents and keeps
 * the required marker after establishing the replicated protocol.
 */
const mirrorCloseoutEvidenceSafetyUnit: LifecycleRegistryEntry = {
  id: "local:closeout-evidence-safety-unit",
  owner: "mirror-closeout-checkpoint",
  storeKind: "local-artifact",
  artifactPattern: "closeout-evidence*",
  lifecycleClass: "runtime-cache",
  scope: { kind: "host-local", authority: "host-operator" },
  ageSource: "snapshot coverage under the mirror closeout-evidence lock",
  terminalAction: "retain",
  legalHold: "blocks-action",
  hardDelete: false,
  sourceOfTruth: "closeout-evidence.json, closeout-evidence.backup.json, and closeout-evidence.required remain one safety unit until mirror checkpoint/prune proves snapshot coverage",
  terminalPath: { kind: "class-terminal", terminalAction: "retain" },
  planner: "mirror-closeout-checkpoint",
  executor: "mirror-closeout-checkpoint",
  metrics: ["bytes", "entries"],
  sdkDisposition: "runtime-only"
};

/**
 * LOAD-REGRESSION-0925 review F10: the drain-preserved sidecars the mirror's closeout reads union
 * beside the closeout-evidence unit. Each is bounded and pruned by the mirror itself (age-out and
 * entry cap, plus snapshot-publication coverage for the session rows) and never swept on a window:
 * a missing file only makes the next closeout read incomplete, so readers fail closed.
 */
function mirrorCloseoutSidecar(id: string, artifactPattern: string, sourceOfTruth: string): LifecycleRegistryEntry {
  return {
    id: `local:${id}`,
    owner: "mirror-closeout-checkpoint",
    storeKind: "local-artifact",
    artifactPattern,
    lifecycleClass: "runtime-cache",
    scope: { kind: "host-local", authority: "host-operator" },
    ageSource: "mirror-owned age-out and entry cap under the closeout-evidence lock",
    terminalAction: "retain",
    legalHold: "blocks-action",
    hardDelete: false,
    sourceOfTruth,
    terminalPath: { kind: "class-terminal", terminalAction: "retain" },
    planner: "mirror-closeout-checkpoint",
    executor: "mirror-closeout-checkpoint",
    metrics: ["bytes", "entries"],
    sdkDisposition: "runtime-only"
  };
}

const mirrorCloseoutSidecars: readonly LifecycleRegistryEntry[] = [
  mirrorCloseoutSidecar(
    "closeout-repair-asks",
    "closeout-repair-asks.json",
    "closeout-repair-asks.json carries drained repair-ask markers until the snapshot covers them; the mirror prunes it"
  ),
  mirrorCloseoutSidecar(
    "closeout-session-rows",
    "closeout-session-rows.json",
    "closeout-session-rows.json carries drained closeout session rows with a seq watermark until a published snapshot covers them; the mirror prunes it at publication"
  )
];

export const lifecycleLocalArtifactFamilies: readonly LifecycleRegistryEntry[] = [
  ...genericLifecycleLocalArtifactFamilies,
  mirrorCloseoutEvidenceSafetyUnit,
  ...mirrorCloseoutSidecars
];

export const dataLifecycleRegistry: readonly LifecycleRegistryEntry[] = [
  ...lifecycleDurableRelations.map(tableEntry),
  ...lifecycleLocalArtifactFamilies
];

const dataLifecycleRegistryById = new Map(
  dataLifecycleRegistry.map((entry) => [entry.id, entry] as const)
);

/**
 * Resolve one durable-plan item through the registry and prove its operation agrees with the
 * classified terminal action. Exact terminal-action names are the generic contract; the aliases
 * in `lifecyclePlanOperationActions` are the deliberately narrow janitor operations that
 * implement those actions. An item that asks to APPLY must additionally resolve to a terminal
 * path something can run: a plan that cannot act is diagnosis, not coverage.
 */
export function assertDataLifecyclePlanRegistryOperation(input: {
  registryId: string;
  operation: string;
  applyEnabled?: boolean;
}): LifecycleRegistryEntry {
  const entry = dataLifecycleRegistryById.get(input.registryId);
  if (!entry) {
    throw new Error(`Lifecycle plan registry id ${input.registryId} is not present in the data lifecycle registry.`);
  }
  if (entry.planner !== "data-lifecycle" || entry.storeKind !== "supabase-table") {
    throw new Error(
      `Lifecycle plan registry id ${input.registryId} is owned by ${entry.planner}, not data-lifecycle.`
    );
  }
  // A declared integrity repair is judged on its own terms: it removes nothing, so neither the
  // terminal-action agreement nor the retain-explicit apply refusal below applies to it. Both of
  // those questions are about how rows END, and this item keeps every row it names.
  const repair = lifecycleIntegrityRepairForRegistryId(input.registryId);
  if (repair && input.operation === repair.operation) return entry;
  const terminalAction = resolvePlanOperationAction(input.operation);
  if (terminalAction !== entry.terminalAction) {
    throw new Error(
      `Lifecycle plan registry classification ${entry.lifecycleClass} for ${input.registryId} requires ` +
      `${entry.terminalAction}, not ${input.operation}.`
    );
  }
  if (input.applyEnabled === true && entry.terminalPath.kind === "retain-explicit") {
    throw new Error(
      `Lifecycle plan registry id ${input.registryId} cannot enable apply: ${entry.terminalAction} has no ` +
      "executable lifecycle and is an explicit retain-explicit decision."
    );
  }
  return entry;
}

export function inspectDataLifecycleRegistry(): {
  policyVersion: string;
  policyHash: string;
  entries: readonly LifecycleRegistryEntry[];
  classCounts: Record<LifecycleClass, number>;
  terminalPathCounts: Record<LifecycleTerminalPath["kind"], number>;
} {
  const classCounts = Object.fromEntries(lifecycleClasses.map((value) => [value, 0])) as Record<LifecycleClass, number>;
  const terminalPathCounts: Record<LifecycleTerminalPath["kind"], number> = {
    executable: 0,
    "retain-explicit": 0,
    "class-terminal": 0
  };
  for (const entry of dataLifecycleRegistry) {
    classCounts[entry.lifecycleClass] += 1;
    terminalPathCounts[entry.terminalPath.kind] += 1;
  }
  return {
    policyVersion: DATA_LIFECYCLE_POLICY_VERSION,
    policyHash: DATA_LIFECYCLE_POLICY_HASH,
    entries: dataLifecycleRegistry,
    classCounts,
    terminalPathCounts
  };
}
