import { isBenchSkillRecord } from "./skill-telemetry-scope.js";
import { getDatasetHydrationDiagnostics } from "./store/hydration.js";
import type { HubDataset, ToolCallReceipt, ToolInvocationOutboxRecord, UUID } from "./types.js";

export const CAPABILITY_OUTCOME_KEYS = [
  "retrieval",
  "tool_routing",
  "storage_durability",
  "skills",
  "delegation",
  "operations_schedule",
  "identity_security",
  "critical_web_journey"
] as const;

export const DEFAULT_CAPABILITY_OUTCOME_WINDOW_DAYS = 7;
export const CAPABILITY_OUTCOME_CONTRACT_VERSION = "capability-outcomes.v2" as const;

const DAY_MS = 24 * 60 * 60 * 1000;
const OUTBOX_PENDING_GRACE_MS = 60 * 60 * 1000;
const delegationHydrationCutoffMs = new WeakMap<HubDataset, number>();
const delegationHydrationRetentionMs = new WeakMap<HubDataset, number>();
const settledTaskHydrationCutoffMs = new WeakMap<HubDataset, number>();

export type CapabilityOutcomeKey = (typeof CAPABILITY_OUTCOME_KEYS)[number];
export interface CapabilityOutcomeGap {
  code: string;
  reason: string;
}

export interface CapabilityOutcomeContract {
  /** Compatibility grouping, not the claim established by successRate. */
  capability: CapabilityOutcomeKey;
  contractVersion: typeof CAPABILITY_OUTCOME_CONTRACT_VERSION;
  evidenceKind: string;
  observedOutcome: string;
  successContract: string;
  failureContract: string;
  denominator: {
    unit: "feedback_event" | "receipt" | "outbox_record" | "skill_outcome_event" | "delegation_record" | "scheduled_task" | "hook_event" | "benchmark_scenario";
    definition: string;
    /** These counts are source records; a frontend record can contain many scenarios. */
    observedRecordCount: number;
    classifiedRecordCount: number;
    unknownRecordCount: number;
    excludedRecordCount: number;
  };
  window: { start: string; end: string; days: number };
  coverage: "retained_snapshot" | "known_partial";
  claims: {
    executionSuccess: "RECORDED" | "UNKNOWN";
    authorizationCorrectness: "UNKNOWN";
    storageDurability: "UNKNOWN";
    agentTaskBenefit: "UNKNOWN";
  };
  /** Null when the requested window is known to be incomplete. */
  successCount: number | null;
  failureCount: number | null;
  sampleCount: number | null;
  /** Also withheld when an eligible source record cannot be classified. */
  successRate: number | null;
  /** Always describes only the classified evidence currently available. */
  observed: { successCount: number; failureCount: number; sampleCount: number; successRate: number | null };
  evidenceDetails: Record<string, number>;
  measurementGaps: CapabilityOutcomeGap[];
  measurementGap?: string;
}

export interface CapabilityOutcomeScope {
  workspaceId: UUID;
  projectId?: UUID;
}

export interface ComputeCapabilityOutcomesOptions {
  now?: string | Date;
  windowDays?: number;
}

type Definition = Pick<CapabilityOutcomeContract, "evidenceKind" | "observedOutcome" | "successContract" | "failureContract"> & {
  unit: CapabilityOutcomeContract["denominator"]["unit"];
  denominator: string;
  tables: readonly string[];
  facets: readonly string[];
  execution: CapabilityOutcomeContract["claims"]["executionSuccess"];
  gaps: readonly CapabilityOutcomeGap[];
};

const TASK_VALUE_GAP = {
  code: "agent_task_benefit_unknown",
  reason: "No outcome here establishes the causal benefit of Serai to an agent task."
} as const;

const DEFINITIONS = {
  retrieval: {
    evidenceKind: "tool_enrichment_feedback", observedOutcome: "reported_retrieval_helpfulness",
    successContract: "An in-window context/retrieval feedback event explicitly reports useful.",
    failureContract: "The feedback explicitly reports missing, stale, wrong, or too_slow; this is a negative report, not a retrieval execution failure.",
    unit: "feedback_event", denominator: "Classified context/retrieval feedback events created in the window, not all retrievals or tasks.",
    tables: ["tool_enrichment_feedback"], facets: ["policy"], execution: "UNKNOWN",
    gaps: [{ code: "feedback_selection_bias", reason: "Unrated retrievals and the propensity to submit feedback are not measured." }]
  },
  tool_routing: {
    evidenceKind: "terminal_governed_receipt", observedOutcome: "recorded_tool_execution_success",
    successContract: "A terminal, non-diagnostic hub receipt reports executed, with no contradictory executor outcome.",
    failureContract: "A terminal hub receipt reports failed; blocks and plans are separate observations.",
    unit: "receipt", denominator: "Executed or failed non-diagnostic hub receipt records whose completedAt (or legacy startedAt) is in the window, not attempts, blocks, all host calls, or tasks.",
    tables: ["tool_call_receipts"], facets: ["receipts"], execution: "RECORDED",
    gaps: [{ code: "authorization_correctness_unknown", reason: "Execution status and a recorded policy decision do not independently establish that authorization was correct." }]
  },
  storage_durability: {
    evidenceKind: "tool_invocation_outbox", observedOutcome: "outbox_settlement_receipt_consistency",
    successContract: "A finalized outbox row has its exact bound executed receipt, or a compensated row has its exact bound blocked/failed receipt.",
    failureContract: "The row needs manual recovery, has been nonterminal for at least one hour, or contradicts its referenced receipt.",
    unit: "outbox_record", denominator: "Terminal or at-least-one-hour-old outbox records updated in the window; fresh pending records are excluded and missing linked receipts are unknown.",
    tables: ["tool_invocation_sagas", "tool_call_receipts"], facets: ["execution", "executionControl", "receipts"], execution: "UNKNOWN",
    gaps: [
      { code: "storage_durability_unknown", reason: "In-memory row/receipt agreement is not a flush, crash-recovery, restore, or independent storage-integrity proof." },
      { code: "outbox_population_limited", reason: "Outbox capture is optional for some invocations; compensation records resolution, not successful external work or an independently verified absence of effects." }
    ]
  },
  skills: {
    evidenceKind: "skill_outcome_event", observedOutcome: "explicit_skill_helpfulness_report",
    successContract: "An outcome event not identified as a benchmark explicitly reports helped with inferred=false.",
    failureContract: "An explicit event reports neutral, misled, or stale; neutral means not reported helpful, not an execution failure.",
    unit: "skill_outcome_event", denominator: "Explicit skill outcome events created in the window, excluding benchmarks identified by the retained candidate catalog and inferred events.",
    tables: ["skill_outcome_events"], facets: ["skillUsage"], execution: "UNKNOWN",
    gaps: [{ code: "skill_use_denominator_unknown", reason: "These are reports, including session/aggregate reports; they do not identify every load, application, or particular exposure that earned credit." }]
  },
  delegation: {
    evidenceKind: "terminal_delegation", observedOutcome: "recorded_delegation_completion",
    successContract: "A delegation record has terminal status succeeded.",
    failureContract: "A terminal delegation record has status failed, cancelled, or blocked; these reasons remain separate in evidenceDetails.",
    unit: "delegation_record", denominator: "Terminal delegation records whose completedAt (or legacy updatedAt) is in the window, not all launched or unfinished delegations.",
    tables: ["delegation_records"], facets: ["execution", "executionControl"], execution: "RECORDED",
    gaps: [{ code: "task_acceptance_unknown", reason: "A lifecycle completion does not establish independent acceptance, correctness, or value of the delegated result." }]
  },
  operations_schedule: {
    evidenceKind: "terminal_scheduled_task", observedOutcome: "recorded_scheduled_task_completion",
    successContract: "A scheduled-run workflow task has terminal status succeeded.",
    failureContract: "A terminal scheduled-run task has status failed, cancelled, or blocked; these reasons remain separate in evidenceDetails.",
    unit: "scheduled_task", denominator: "Terminal scheduled-run tasks whose completedAt (or legacy updatedAt) is in the window, not scheduled opportunities, ticks, or unmaterialized/missed runs.",
    tables: ["workflow_tasks"], facets: ["execution", "executionControl"], execution: "RECORDED",
    gaps: [{ code: "schedule_delivery_unknown", reason: "Completed task rows do not establish that every due schedule fired, ran on time, or met its business objective." }]
  },
  identity_security: {
    evidenceKind: "hook_actor_binding", observedOutcome: "current_hook_actor_owner_binding",
    successContract: "A retained hook event resolves to a current workspace actor whose owner is the workspace owner or an active member.",
    failureContract: "The current snapshot has no such actor/owner binding; this is not a finding about authorization at event time.",
    unit: "hook_event", denominator: "Retained hook events created in the window, assessed against current actor and membership rows, not all authentication/authorization attempts.",
    // `workspaces` is deliberately absent: the store reads the scoped workspace as a one-row
    // point lookup and stamps it "windowed" (1 of 1), so table completeness is the wrong
    // question for it. computeCapabilityOutcomes checks the retained scoped row instead.
    tables: ["hook_events", "agent_identities", "workspace_members"], facets: ["host", "kernel"], execution: "UNKNOWN",
    gaps: [{ code: "historical_authorization_unknown", reason: "Current ownership/membership cannot reconstruct event-time token validity, principal scope, policy, revocation, or authorization correctness." }]
  },
  critical_web_journey: {
    evidenceKind: "frontend_benchmark_scenario", observedOutcome: "recorded_frontend_scenario_result",
    successContract: "An executed/failed frontend benchmark receipt reports nonnegative safe-integer scenario counts with failedScenarioCount <= scenarioCount and status agreeing with failures; successful scenarios are scenarioCount minus failedScenarioCount.",
    failureContract: "A valid terminal benchmark aggregate explicitly counts a failed scenario.",
    unit: "benchmark_scenario", denominator: "Scenarios in valid terminal frontend benchmark aggregates in the window; a wrapper receipt is never substituted for one scenario.",
    tables: ["tool_call_receipts"], facets: ["receipts"], execution: "RECORDED",
    gaps: [{ code: "critical_journey_coverage_unknown", reason: "Aggregate counts do not identify required journeys, scenario uniqueness, profiles, assertions, repetitions, or independent run verification." }]
  }
} as const satisfies Record<CapabilityOutcomeKey, Definition>;

interface Evidence {
  success: number;
  failure: number;
  records: number;
  classified: number;
  unknown: number;
  excluded: number;
  details: Record<string, number>;
  gaps: CapabilityOutcomeGap[];
}

function evidence(): Evidence {
  return { success: 0, failure: 0, records: 0, classified: 0, unknown: 0, excluded: 0, details: {}, gaps: [] };
}

function count(e: Evidence, key: string, amount = 1): void {
  e.details[key] = (e.details[key] ?? 0) + amount;
}

function observe(e: Evidence, disposition: "success" | "failure" | "unknown" | "excluded", detail: string): void {
  e.records++;
  count(e, detail);
  if (disposition === "success" || disposition === "failure") {
    e.classified++;
    e[disposition]++;
  } else e[disposition]++;
}

function scopeMatches(row: { workspaceId: UUID; projectId?: UUID }, scope: CapabilityOutcomeScope): boolean {
  return row.workspaceId === scope.workspaceId && (row.projectId ?? "") === (scope.projectId ?? "");
}

function inWindow(value: string | undefined, startMs: number, nowMs: number): boolean {
  if (!value) return false;
  const at = Date.parse(value);
  return Number.isFinite(at) && at >= startMs && at <= nowMs;
}

function isTerminalReceipt(row: ToolCallReceipt): boolean {
  return row.status === "executed" || row.status === "failed" || row.status === "blocked";
}

function pendingReceiptMarker(row: ToolCallReceipt): boolean {
  return row.metadata?.attemptPurpose === "pre_side_effect_audit" ||
    row.metadata?.attemptPurpose === "post_side_effect_recovery" ||
    row.metadata?.finalizationStage === "after_execution_recovery";
}

function receiptOutboxBinding(receipt: ToolCallReceipt, row: ToolInvocationOutboxRecord): "matched" | "missing" | "mismatched" {
  if (!scopeMatches(receipt, row) || receipt.actorId !== row.actorId) return "mismatched";
  let missing = false;
  if ((receipt.sessionId ?? "") !== (row.sessionId ?? "")) {
    if (receipt.sessionId !== undefined && row.sessionId !== undefined) return "mismatched";
    missing = true;
  }
  if (row.approvalId !== undefined && receipt.approvalId !== row.approvalId) {
    if (receipt.approvalId !== undefined) return "mismatched";
    missing = true;
  }
  const invocationId = receipt.metadata?.invocationId;
  if (invocationId !== undefined && invocationId !== row.id) return "mismatched";
  if (row.outputHash !== undefined && row.outputHash !== receipt.outputHash) {
    if (receipt.outputHash !== undefined) return "mismatched";
    missing = true;
  }
  if (receipt.toolName === row.toolName) return receipt.inputHash !== row.inputHash ? "mismatched" : missing ? "missing" : "matched";
  // Governed receipts hash the invocation envelope, not the target tool's input.
  if (receipt.toolName !== "hub_invoke_tool" && receipt.toolName !== "hub_invoke_host_command") return "mismatched";
  const target = receipt.metadata?.targetToolName;
  const inputHash = receipt.metadata?.targetInputHash;
  if ((typeof target === "string" && target !== row.toolName) || (typeof inputHash === "string" && inputHash !== row.inputHash)) return "mismatched";
  return missing || typeof target !== "string" || typeof inputHash !== "string" ? "missing" : "matched";
}

function hydrationGap(dataset: HubDataset, tables: readonly string[], facets: readonly string[]): CapabilityOutcomeGap | undefined {
  const diagnostics = getDatasetHydrationDiagnostics(dataset);
  if (!diagnostics) return undefined;
  const incomplete = tables.filter((name) => {
    const statuses = diagnostics.tables.filter((table) => table.table === name);
    return statuses.length === 0 || statuses.some((table) =>
      table.status !== "complete" && table.status !== "empty"
    );
  });
  // A failed refresh can preserve complete-looking table stamps from the previous
  // snapshot. A degraded owning facet still makes that retained slice incomplete.
  const degraded = facets.filter((facet) => diagnostics.degradedFacets?.includes(facet));
  if (!incomplete.length && !degraded.length) return undefined;
  return {
    code: "incomplete_hydration",
    reason: "Requested-window evidence is not established: " + [
      ...(incomplete.length ? ["incomplete tables " + incomplete.join(", ")] : []),
      ...(degraded.length ? ["degraded facets " + degraded.join(", ")] : [])
    ].join("; ") + "; observed counts describe only the retained slice."
  };
}

function outcome(
  dataset: HubDataset,
  capability: CapabilityOutcomeKey,
  e: Evidence,
  window: CapabilityOutcomeContract["window"],
  coverageGap?: CapabilityOutcomeGap
): CapabilityOutcomeContract {
  const definition = DEFINITIONS[capability];
  const partialGap = coverageGap ?? hydrationGap(dataset, definition.tables, definition.facets);
  const sampleCount = e.success + e.failure;
  const observed = {
    successCount: e.success, failureCount: e.failure, sampleCount,
    successRate: sampleCount > 0 ? Number((e.success / sampleCount).toFixed(6)) : null
  };
  const gaps: CapabilityOutcomeGap[] = [
    ...(partialGap ? [partialGap] : []),
    ...(e.unknown > 0 ? [{ code: "unclassified_records", reason: String(e.unknown) + " eligible source records cannot be classified; no full-population success rate is reported." }] : []),
    ...(sampleCount === 0 ? [{ code: "no_classified_samples", reason: "No classified " + definition.unit + " samples inside the requested window." }] : []),
    ...e.gaps,
    ...definition.gaps,
    TASK_VALUE_GAP
  ];
  return {
    capability, contractVersion: CAPABILITY_OUTCOME_CONTRACT_VERSION,
    evidenceKind: definition.evidenceKind, observedOutcome: definition.observedOutcome,
    successContract: definition.successContract, failureContract: definition.failureContract,
    denominator: {
      unit: definition.unit, definition: definition.denominator, observedRecordCount: e.records,
      classifiedRecordCount: e.classified, unknownRecordCount: e.unknown, excludedRecordCount: e.excluded
    },
    window, coverage: partialGap ? "known_partial" : "retained_snapshot",
    claims: { executionSuccess: sampleCount > 0 ? definition.execution : "UNKNOWN", authorizationCorrectness: "UNKNOWN", storageDurability: "UNKNOWN", agentTaskBenefit: "UNKNOWN" },
    successCount: partialGap ? null : e.success, failureCount: partialGap ? null : e.failure,
    sampleCount: partialGap ? null : sampleCount,
    successRate: partialGap || e.unknown > 0 ? null : observed.successRate,
    observed, evidenceDetails: e.details, measurementGaps: gaps,
    measurementGap: gaps.map((gap) => gap.reason).join(" ")
  };
}

export function markDelegationHydrationCutoff(dataset: HubDataset, cutoff: string): void {
  const cutoffMs = Date.parse(cutoff);
  if (!Number.isFinite(cutoffMs)) {
    throw new Error("Delegation hydration cutoff must be a valid timestamp: " + String(cutoff) + ".");
  }
  delegationHydrationCutoffMs.set(dataset, cutoffMs);
}

/**
 * @deprecated Hydrating stores should record their selector's exact lower bound with
 * {@link markDelegationHydrationCutoff}. This duration-based marker remains for consumers of
 * the package API that cannot yet supply an exact cutoff.
 */
export function markDelegationHydrationRetention(dataset: HubDataset, retentionMs: number): void {
  if (!Number.isFinite(retentionMs) || retentionMs <= 0) {
    throw new Error("Delegation hydration retention must be a positive finite duration: " + String(retentionMs) + ".");
  }
  delegationHydrationRetentionMs.set(dataset, Math.floor(retentionMs));
}

export function getDelegationHydrationCutoff(dataset: HubDataset): string | undefined {
  const cutoffMs = delegationHydrationCutoffMs.get(dataset);
  return cutoffMs === undefined ? undefined : new Date(cutoffMs).toISOString();
}

/**
 * Exact lower bound used by a hydrating store to read settled (succeeded, failed, cancelled)
 * workflow tasks. The table stamp can still say complete because this is a date filter; recording
 * the selector cutoff distinguishes covered current windows from equally short historical ones.
 */
export function markSettledTaskHydrationCutoff(dataset: HubDataset, cutoff: string): void {
  const cutoffMs = Date.parse(cutoff);
  if (!Number.isFinite(cutoffMs)) {
    throw new Error("Settled workflow-task hydration cutoff must be a valid timestamp: " + String(cutoff) + ".");
  }
  settledTaskHydrationCutoffMs.set(dataset, cutoffMs);
}

export function getSettledTaskHydrationCutoff(dataset: HubDataset): string | undefined {
  const cutoffMs = settledTaskHydrationCutoffMs.get(dataset);
  return cutoffMs === undefined ? undefined : new Date(cutoffMs).toISOString();
}

export function computeCapabilityOutcomes(
  dataset: HubDataset,
  scope: CapabilityOutcomeScope,
  options: ComputeCapabilityOutcomesOptions = {}
): CapabilityOutcomeContract[] {
  const nowMs = options.now instanceof Date ? options.now.getTime() : Date.parse(options.now ?? new Date().toISOString());
  if (!Number.isFinite(nowMs)) throw new Error("Capability outcome now is invalid: " + String(options.now) + ".");
  const windowDays = typeof options.windowDays === "number" && Number.isFinite(options.windowDays) && options.windowDays >= 1
    ? Math.floor(options.windowDays)
    : DEFAULT_CAPABILITY_OUTCOME_WINDOW_DAYS;
  const startMs = nowMs - windowDays * DAY_MS;
  const window = { start: new Date(startMs).toISOString(), end: new Date(nowMs).toISOString(), days: windowDays };
  const receiptsById = new Map(dataset.receipts.map((row) => [row.id, row]));
  const inScope = <T extends { workspaceId: UUID; projectId?: UUID }>(row: T) => scopeMatches(row, scope);
  const retrieval = evidence();
  const retrievalById = new Map(dataset.retrievalReceipts.map((row) => [row.id, row]));
  for (const row of dataset.toolEnrichmentFeedback) {
    if (!inScope(row) || !inWindow(row.createdAt, startMs, nowMs) || (row.component !== "context" && !row.retrievalReceiptId)) continue;
    observe(retrieval, row.verdict === "useful" ? "success" :
      ["missing", "stale", "wrong", "too_slow"].includes(row.verdict) ? "failure" : "unknown", row.verdict);
    const linked = row.retrievalReceiptId ? retrievalById.get(row.retrievalReceiptId) : undefined;
    const linkedAt = linked ? Date.parse(linked.createdAt) : Number.NaN;
    count(retrieval, linked && inScope(linked) && linked.actorId === row.actorId &&
      Number.isFinite(linkedAt) && linkedAt <= Date.parse(row.createdAt) ? "receipt_linked_feedback" : "unlinked_feedback");
  }
  if (retrieval.details.unlinked_feedback) retrieval.gaps.push({
    code: "retrieval_linkage_unknown",
    reason: "Some feedback lacks a matching earlier scoped retrieval receipt/actor; it remains a report, not observed delivery or use."
  });

  const routing = evidence();
  for (const row of dataset.receipts) {
    if (!inScope(row) || !inWindow(row.completedAt ?? row.startedAt, startMs, nowMs) ||
      !row.toolName.startsWith("hub_") || row.toolName.startsWith("hub_bench_") ||
      row.toolName === "hub_metrics_snapshot" || row.metadata?.metricClass === "diagnostic") continue;
    if (pendingReceiptMarker(row) || row.status === "planned" || row.status === "blocked") {
      observe(routing, "excluded", pendingReceiptMarker(row) ? "audit_or_recovery_marker" : row.status);
      continue;
    }
    const executor = row.metadata?.executorOutcome;
    const contradictory = executor !== undefined && (
      (row.status === "executed" && executor !== "executed") ||
      (row.status === "failed" && executor === "executed")
    );
    if (contradictory) observe(routing, "unknown", "contradictory_executor_outcome");
    else {
      observe(routing, row.status === "executed" ? "success" : row.status === "failed" ? "failure" : "unknown", row.status);
      count(routing, typeof executor === "string" ? "executor_outcome_reported" : "receipt_status_only");
      if (!row.completedAt) count(routing, "legacy_started_at_fallback");
    }
  }

  const durability = evidence();
  for (const row of dataset.toolInvocationOutbox ?? []) {
    if (!inScope(row)) continue;
    const terminal = ["finalized", "compensated", "needs_manual"].includes(row.state);
    if (!inWindow(row.updatedAt, startMs, nowMs)) {
      if (!terminal && Number.isFinite(Date.parse(row.updatedAt)) && Date.parse(row.updatedAt) < startMs) count(durability, "unresolved_before_window");
      continue;
    }
    if (!terminal) {
      observe(durability, Date.parse(row.updatedAt) <= nowMs - OUTBOX_PENDING_GRACE_MS ? "failure" : "excluded",
        Date.parse(row.updatedAt) <= nowMs - OUTBOX_PENDING_GRACE_MS ? "stale_nonterminal" : "pending_within_grace");
    } else if (row.state === "needs_manual") observe(durability, "failure", "needs_manual");
    else {
      const receipt = receiptsById.get(row.finalReceiptId);
      if (!receipt || !inWindow(receipt.completedAt ?? receipt.startedAt, Number.NEGATIVE_INFINITY, nowMs)) {
        observe(durability, "unknown", "missing_final_receipt");
      } else {
        const binding = receiptOutboxBinding(receipt, row);
        const executor = receipt.metadata?.executorOutcome;
        if (binding === "mismatched" || !isTerminalReceipt(receipt) || pendingReceiptMarker(receipt) ||
          (row.state === "finalized" ? receipt.status !== "executed" || (executor !== undefined && executor !== "executed") :
            receipt.status === "executed" || executor === "executed")) {
          observe(durability, "failure", "contradictory_final_receipt");
        } else if (binding === "missing") observe(durability, "unknown", "incomplete_final_receipt_binding");
        else observe(durability, "success", row.state === "finalized" ? "finalized_with_receipt" : "compensated_with_receipt");
      }
    }
  }

  // The rate describes the in-window update cohort only. Without this label a clean window
  // reads as "everything settled" while older nonterminal rows are still unresolved.
  if (durability.details.unresolved_before_window) durability.gaps.push({
    code: "outbox_unresolved_before_window",
    reason: String(durability.details.unresolved_before_window) + " nonterminal outbox records last updated before " +
      "the window remain unresolved; they are outside this update cohort and its rate does not describe them."
  });

  const skills = evidence();
  const skillsById = new Map(dataset.skills.filter((row) => row.workspaceId === scope.workspaceId &&
    (!row.projectId || row.projectId === scope.projectId)).map((row) => [row.id, row]));
  for (const row of dataset.skillOutcomeEvents) {
    if (!inScope(row) || !inWindow(row.createdAt, startMs, nowMs)) continue;
    if (isBenchSkillRecord(skillsById.get(row.skillId))) observe(skills, "excluded", "benchmark_outcome");
    else if (row.inferred === true) observe(skills, "excluded", "inferred_outcome");
    else if (row.inferred !== false) observe(skills, "unknown", "unknown_report_provenance");
    else observe(skills, row.outcome === "helped" ? "success" :
      ["neutral", "misled", "stale"].includes(row.outcome) ? "failure" : "unknown", row.outcome);
    if (!skillsById.has(row.skillId)) count(skills, "missing_candidate_provenance");
  }
  if (skills.details.missing_candidate_provenance) skills.gaps.push({
    code: "skill_catalog_provenance_unknown",
    reason: "Some report skill IDs are absent from the retained catalog; their benchmark provenance cannot be classified."
  });

  const delegation = evidence();
  for (const row of dataset.delegationRecords) {
    if (!inScope(row) || !inWindow(row.completedAt ?? row.updatedAt, startMs, nowMs)) continue;
    observe(delegation, row.status === "succeeded" ? "success" :
      ["failed", "cancelled", "blocked"].includes(row.status) ? "failure" : "excluded", row.status);
  }
  const exactDelegationCutoffMs = delegationHydrationCutoffMs.get(dataset);
  const legacyDelegationRetentionMs = delegationHydrationRetentionMs.get(dataset);
  // An exact selector cutoff is authoritative. A later compatibility marker must not replace
  // the coverage boundary proven by the hydrating store.
  const delegationCutoffMs = exactDelegationCutoffMs ??
    (legacyDelegationRetentionMs === undefined ? undefined : nowMs - legacyDelegationRetentionMs);
  const delegationGap = delegationCutoffMs !== undefined && startMs < delegationCutoffMs ? {
    code: "delegation_retention_exceeded",
    reason: "requested " + String(windowDays) + "d delegation outcome window starts before the hydrated delegation-record cutoff " +
      new Date(delegationCutoffMs).toISOString() + "; terminal records completed before it were not read, refusing a partial count"
  } : undefined;

  const schedules = evidence();
  for (const row of dataset.workflowTasks) {
    if (!inScope(row) || row.kind !== "scheduled-run" || !inWindow(row.completedAt ?? row.updatedAt, startMs, nowMs)) continue;
    observe(schedules, row.status === "succeeded" ? "success" :
      ["failed", "cancelled", "blocked"].includes(row.status) ? "failure" : "excluded", row.status);
  }
  const settledCutoffMs = settledTaskHydrationCutoffMs.get(dataset);
  const scheduleGap = settledCutoffMs !== undefined && startMs < settledCutoffMs ? {
    code: "scheduled_task_retention_exceeded",
    reason: "requested " + String(windowDays) + "d scheduled-task outcome window starts before the hydrated settled-task cutoff " +
      new Date(settledCutoffMs).toISOString() + "; succeeded, failed and " +
      "cancelled tasks settled before it were not read (blocked tasks were), refusing a partial count"
  } : undefined;

  const identity = evidence();
  const scopedWorkspace = dataset.workspaces.find((workspace) => workspace.id === scope.workspaceId);
  // The owner join needs exactly one workspace row. On a hydrating backend its absence means
  // the owner binding was not read; a full one-row point read is the complete answer.
  const workspaceRowGap: CapabilityOutcomeGap | undefined =
    getDatasetHydrationDiagnostics(dataset) && !scopedWorkspace ? {
      code: "incomplete_hydration",
      reason: "Requested-window evidence is not established: the scoped workspaces row is not retained, " +
        "so the workspace owner binding is unknown; observed counts describe only the retained slice."
    } : undefined;
  const identityBindingGap = hydrationGap(dataset, ["agent_identities", "workspace_members"], ["kernel"]) ?? workspaceRowGap;
  const identityCoverageGap = hydrationGap(dataset, DEFINITIONS.identity_security.tables, DEFINITIONS.identity_security.facets) ??
    workspaceRowGap;
  const activeUsers = new Set(dataset.members.filter((member) =>
    member.workspaceId === scope.workspaceId && member.status === "active" && member.userId
  ).map((member) => member.userId!));
  const workspaceOwner = scopedWorkspace?.ownerId;
  if (workspaceOwner) activeUsers.add(workspaceOwner);
  const actorsById = new Map(dataset.actors.filter((actor) => actor.workspaceId === scope.workspaceId).map((actor) => [actor.id, actor]));
  for (const row of dataset.hookEvents) {
    if (!inScope(row) || !inWindow(row.createdAt, startMs, nowMs)) continue;
    const actor = actorsById.get(row.actorId);
    observe(identity, actor && activeUsers.has(actor.ownerId) ? "success" : identityBindingGap ? "unknown" : "failure",
      !actor ? "missing_current_actor" : activeUsers.has(actor.ownerId) ? "current_owner_bound" : "current_owner_inactive_or_missing");
    if (actor?.metadata?.retired) count(identity, "currently_retired_actor");
  }

  const web = evidence();
  for (const row of dataset.receipts) {
    if (!inScope(row) || row.toolName !== "hub_bench_frontend_run" || !inWindow(row.completedAt ?? row.startedAt, startMs, nowMs)) continue;
    if (row.status !== "executed" && row.status !== "failed") {
      observe(web, "excluded", "nonterminal_or_blocked_run");
      continue;
    }
    const total = row.metadata?.scenarioCount;
    const failed = row.metadata?.failedScenarioCount;
    if (typeof total !== "number" || !Number.isSafeInteger(total) || total < 0 ||
      typeof failed !== "number" || !Number.isSafeInteger(failed) || failed < 0 || failed > total ||
      ((row.status === "executed") !== (failed === 0)) ||
      !Number.isSafeInteger(web.success + web.failure + total)) {
      observe(web, "unknown", "missing_invalid_or_contradictory_scenario_counts");
      continue;
    }
    web.records++;
    web.classified++;
    web.success += total - failed;
    web.failure += failed;
    count(web, "valid_aggregate_records");
    if (total === 0) count(web, "zero_scenario_records");
  }

  return [
    outcome(dataset, "retrieval", retrieval, window),
    outcome(dataset, "tool_routing", routing, window),
    outcome(dataset, "storage_durability", durability, window),
    outcome(dataset, "skills", skills, window),
    outcome(dataset, "delegation", delegation, window, delegationGap),
    outcome(dataset, "operations_schedule", schedules, window, scheduleGap),
    outcome(dataset, "identity_security", identity, window, identityCoverageGap),
    outcome(dataset, "critical_web_journey", web, window)
  ];
}
