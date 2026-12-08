// RETRIEVAL_USAGE_INTEGRITY_SDK_IMPACT classifies touched-counter preflight refusals
// as runtime-only under retrieval/contextAssembler; replay and repository ports stay unchanged.
// PR #1477 SDK impact: Scratchpad updatedSince string cursors require strict zoned instants and compare at nanosecond precision. Date cursors and legacy web Date.parse inputs remain accepted; stored legacy timestamps retain their fallback. This is a runtime-only validation/read correction over scratchpad, with no repository, schema or portable resource added.
// PR #1478 SDK impact: Mode TTL timestamp overflow gains a named diagnostic before mutation; authority ordering, positive-finite validation, defaults and valid finite expiry semantics remain unchanged. This runtime-only modes correction adds no repository, schema or portable resource.
// PR #1481 SDK impact: Custom MCP tunnel invocation and intake paths reject non-string idempotencyKey values before dispatch instead of dropping them. Existing absent, empty and nonempty string behavior and replay-key derivation remain unchanged. This is runtime-only input validation over existing invocation/scratchpad/recipe contracts, with no repository, schema or portable resource added.
// TOOL_INPUT_INSPECTION_SDK_IMPACT classifies typed in-process payload inspection refusal
// as runtime-only within kernel/extensions; no repository or portable contract is added.
// Canonical SDK-consumer capability map.
//
// This file stays type-only: it names every contract that composes HubStore without
// pulling runtime code into the tier-0 contract layer. The bidirectional assertion in
// contracts-conformance.test.ts pins this map to HubStore, so adding a repository,
// ledger, or read model anywhere else fails typecheck until it is classified here.
// HUB_ADOPTION_READOUT_SDK_IMPACT.catalogEvidence classifies catalog-unavailable readout
// evidence as runtime-only; it adds no repository port or portable desired state.

import type { UUID } from "../types.js";
import type { BackendCapabilityContract } from "./backend-capabilities.js";
import type {
  AgentTenancy,
  ContextAssembler,
  DelegationReadModel,
  DiagnosticsReadModel,
  KernelReadModel,
  KernelScopeProbe,
  PolicyTimelineReadModel,
  RunReadModel
} from "./composite-reads.js";
import type { KernelLedgers } from "./kernel-ledgers.js";
import type { JoinInvitationsRepository } from "../join-invitations.js";
import type { PolicyAuthoringRepository } from "./repositories.js";
import type {
  AcpRepository,
  AgentPresenceRepository,
  AgentTemplatesRepository,
  BenchTraceRepository,
  CoachRepository,
  CompactionRepository,
  ContextExposuresRepository,
  ContextSourceRepository,
  CrewRepository,
  DatasetsRepository,
  DelegationRepository,
  DocumentsRepository,
  EnrichmentFeedbackRepository,
  ExtensionsRepository,
  GoalsRepository,
  HandoffRepository,
  HarnessRepository,
  HostHookRepository,
  MemoryRepository,
  MetricSnapshotsRepository,
  ModesRepository,
  OperationsRepository,
  OwnerApiKeyRepository,
  RecipesRepository,
  RetrievalRepository,
  SchedulesRepository,
  ScratchpadRepository,
  SeatTemplateRepository,
  SecretsRepository,
  SessionRepository,
  SetupProgressRepository,
  SharingRepository,
  SkillsRepository,
  SoulsRepository,
  TriggersRepository,
  TrustPresetRepository,
  TuningOverrideRepository,
  WorkflowTasksRepository,
  WorklogRepository,
  WorkspaceMembersRepository,
  WorkspaceRepository
} from "./repositories.js";

/**
 * Runtime-only lifecycle capability. It composes existing durable ledgers,
 * schedule authority, and metric snapshots rather than inventing a portable
 * retention-policy resource or a second persistence contract.
 */
export type DataLifecycleRuntimeContract =
  & KernelLedgers
  & SchedulesRepository
  & MetricSnapshotsRepository;

/** Runtime-only bounded read for doctor verdicts beyond the hydrated outcome window. */
export interface SkillRatingDroughtCountRead {
  countSkillRatingsSince?(input: { workspaceId: UUID; skillIds: UUID[]; since: string }): Promise<Map<UUID, number>>;
}

export interface SdkCapabilityContractMap {
  // IMPORTED_TRUST_PRESET_RISK_SDK_IMPACT: legacy/imported permits require explicit
  // risk at runtime; existing trustPresets storage and portable contracts stay intact.
  // RESTORE_CAPACITY_BOUNDARIES_SDK_IMPACT, OPERATION_LIVE_CLOCK_BOUNDARIES_SDK_IMPACT
  // and TOKEN_MEASUREMENT_INPUT_BOUNDARIES_SDK_IMPACT classify existing runtime
  // ownership, clock and input corrections without a new repository or portable contract.
  // RETRIEVAL_VECTOR_FEEDBACK_BOUNDARIES_SDK_IMPACT, DOCUMENT_HISTORY_ORDERING_SDK_IMPACT,
  // TOOL_ROUTE_SELECTION_BOUNDARIES_SDK_IMPACT, FORGE_REVISION_EVIDENCE_BOUNDARIES_SDK_IMPACT
  // and SCHEDULE_RUNTIME_BOUNDARIES_SDK_IMPACT classify existing runtime validation,
  // evidence ordering and web timer lifecycle; no durable or portable contract is added.
  // ENCRYPTION_MATERIAL_BOUNDARIES_SDK_IMPACT, DELEGATION_OBSERVATION_BOUNDARIES_SDK_IMPACT,
  // STATE_SELECTION_BOUNDARIES_SDK_IMPACT and CONTEXT_RUNTIME_BOUNDARIES_SDK_IMPACT
  // classify reader validation, exact chronology, complete rollback evidence and
  // scoped hint/deadline behavior over existing capabilities; no new store contract.
  // RUNTIME_EVIDENCE_BOUNDARY_CORRECTIONS_SDK_IMPACT: frame/freshness and sync
  // validation, joined persistence, numeric evidence, policy ordering and same-key
  // uncertainty recovery and router-owned receipt identity compose existing
  // capabilities without a new store contract.
  // SEC_03_EXECUTOR_EGRESS_SDK_IMPACT: complete bounded taint matching and the
  // work_limit/invalid_taints opaque reasons are invocation-local projections over
  // kernel, extensions and secrets; no portable resource or authority is added.
  // YOLO_ADVISORY_FAILURE_SDK_IMPACT: scoped policy recommendations, authenticated
  // hook degradation and host execution failures are runtime projections over the
  // existing policy, harness and kernel contracts; no portable authority is added.
  // MCP_LIVENESS_CLOCK_SDK_IMPACT: rejecting an explicit empty clock is a runtime
  // validation fix over the existing harness/kernel liveness projection.
  // POLICY_REASON_CODE_PROPAGATION_SDK_IMPACT: optional engine failure provenance
  // belongs to the live invocation envelope; policy and trust authority stay unchanged.
  // CLOUD_HARNESS_MODE_FIXES_SDK_IMPACT: skill-load evidence and failed web mode
  // responses are runtime projections over existing harness and trustPresets contracts.
  // CLI_SMALL_FIXES_SDK_IMPACT: harness/skills/goals/seatTemplates retain their
  // existing contracts. Scrubbed fleet captures, authored-byte preservation and
  // explicit flag values are CLI runtime corrections, not portable SDK content.
  // SQLITE_SOURCE_MANIFEST_SDK_IMPACT: independent source completeness evidence
  // extends existing local import metadata, not portable resources or capture state.
  // CORE_DEPENDENCY_BOUNDARIES_SDK_IMPACT: additive runtime/runs/decisions and local-store
  // subpaths constrain imports over existing backend, kernel, runReadModel and schedules.
  // RunsSnapshot narrows existing run reads; no new durable repository or template piece.
  // SCHEMA_COMPATIBILITY_SDK_IMPACT: backend owns the read-only compatibility evidence report;
  // kernel owns strict expected-parent requests and the explicit enforcement-proof requirement.
  // Neither schema presence nor SQLite import/engine evidence is portable template content.
  // SUPABASE_BOUNDED_READS_SDK_IMPACT: stable row-window ties, scoped read RPCs and the
  // maintained version-head projection implement existing kernel/skills/retrieval reads.
  // They add no HubStore method, resource kind, portable field or new write authority.
  // SQLITE_PRIMARY_STORE_SDK_IMPACT: backend selection, local import/verification and
  // projection checkpoints are runtime-only operations over existing capabilities.
  // An immutable imported genesis adds local storage metadata, not a portable resource.
  // SUPABASE_IMPORT_RESILIENCE_SDK_IMPACT: count-free keyset capture, bounded read
  // retries, durable local staging/resume and latency/rate progress are runtime-only
  // import operations, including safe moving-source refusals and incomplete-staging
  // verification; no store method or portable checkpoint resource added.
  // SQLITE_RUNTIME_IMAGE_REUSE_SDK_IMPACT: private rollback/commit row reuse changes local
  // allocation cost only; mutable snapshot, journal, capability and schema contracts are unchanged.
  // SQLITE_CHECKPOINT_LINEAGE_SDK_IMPACT: disposable projection hints bind imported genesis
  // and canonical history; sidecars hydrate from their own verified authority. No new resource.
  // SUPABASE_LIVE_IMPORT_SDK_IMPACT: opt-in relation cuts and explicit timestamp
  // tolerance remain local import metadata, not portable authority or resources.
  // SUPABASE_IMPORT_QUARANTINE_SDK_IMPACT: exact source-bound operator attestations
  // withhold contaminated lineages/checkpoints from local genesis; raw rows remain
  // archived. No portable exception, repository method or authority is introduced.
  // IMPORT_RECEIPT_COMPATIBILITY_SDK_IMPACT: versioned historical encodings and per-rule
  // verification counts remain local import/runtime evidence, not portable exceptions.
  // RECEIPT_DURABLE_IDENTITY_SDK_IMPACT: durable receipt identity signing is runtime-only;
  // no portable exception, method or authority.
  // DECISION_REFUSAL_SDK_IMPACT: runtime-only exception classification on existing
  // approval/delegation mutations; no store method, resource or template content added.
  // runtimeStoreFactsFromEnv (decisions/runtime-store.ts) is runtime-only: it is the one environment-to-facts
  // mapping behind backend selection, shared by createRuntimeStore and the web readiness probe. It
  // names a deployment's own process environment, so it is never template content, and it adds no
  // store method, resource kind, manifest piece or installer lifecycle action.
  // DOCTOR_OPERATIONAL_PROFILE_SDK_IMPACT composes existing backend/harness diagnostics into a
  // CLI-only allowlist projection; it adds no capability or repository method.
  // FAILURE_SEARCH_DIAGNOSTICS_SDK_IMPACT: bounded local queue diagnostics are runtime-only;
  // they add no backend method or portable manifest field.
  backend: BackendCapabilityContract;
  // WEB_SKILL_CANDIDATE_CAS_SDK_IMPACT: the database-owned row revision guards dashboard
  // actions; it is installation concurrency state, never template content.
  // DOCTOR_OPERATOR_NOTICES_SDK_IMPACT.doctorNativeAskBypassNotice reads existing scoped
  // receipt metadata only; it adds no capability contract or native enforcement authority.
  // APPROVAL_CURRENT_AUTHORITY_SDK_IMPACT: current decision/expiry principals, bounded grant
  // clocks (strict zoned ISO event and stored inputs) and session attribution tighten runtime semantics without a new operation.
  // MCP_AGENT_DIRECTORY_LIMIT_SDK_IMPACT: bounded MCP inventory and total compose
  // existing scoped identities; no durable or portable capability is added.
  kernel: KernelLedgers;
  // VERIFIER_PROOF_SDK_IMPACT: joined input identity and independently admitted
  // challenge coverage are runtime review evidence. They neither authorize landing
  // nor add a durable repository, resource or portable checker policy.
  // VERIFICATION_INPUT_MANIFEST_SDK_IMPACT: C4 identities/drift are runtime-only
  // evidence composed with kernel, workflowTasks and delegation; no new store method.
  // DATA_LIFECYCLE_EVIDENCE_SDK_IMPACT: terminal outcome projections, bounded compaction
  // economics, and verified cold archive reads compose existing ledgers and backend readers.
  // Direct janitor runs and frozen-plan creation share the same bounded economics veto.
  // They add no portable retention policy, resource kind, or template installer action.
  // FORGE_AGGREGATE_WATERMARK_V2_SDK_IMPACT: versioned cluster metadata and exact legacy
  // verification compose skills and dataLifecycle; old readers fail closed on v2 digests.
  // This changes operational provenance encoding, with no new store or portable contract.
  dataLifecycle: DataLifecycleRuntimeContract;
  // SQLITE_LOCAL_DOCUMENT_INDEX_SDK_IMPACT: optional supplied queryEmbedding and SQLite-only
  // sidecar maintenance compose existing document reads. Source identities, vectors and ANN
  // parameters are installation state, never portable template content or new authority.
  // CLI maintenance inherits actor/scope audience and source/scope-bound cursors.
  // Supplied vector replacements require document mutation authority; archive rebuilds
  // consume integrity-checked stored vectors and keep existing document read authority.
  // DOCUMENT_READ_TUNING_SDK_IMPACT: optional caller tuning selects existing retrieval
  // knobs and context/search limits across lexical, semantic and fallback reads. It adds
  // no repository method, durable tuning activation, manifest piece or audience authority.
  documents: DocumentsRepository;
  memory: MemoryRepository;
  session: SessionRepository;
  coach: CoachRepository;
  /** Active/all list selectors are read projections over this repository; no extra
   * store surface. SCRATCHPAD_ACTIVE_QUEUE_SDK_IMPACT records the runtime-only classification. */
  scratchpad: ScratchpadRepository;
  // CLI_METRICS_WORKLOG_REFUSAL_SDK_IMPACT: runtime-only CLI failure projection; no repository contract change.
  worklog: WorklogRepository;
  // CAPABILITY_OUTCOME_EVIDENCE_SDK_IMPACT: versioned observation/denominator/gap
  // projections distinguish receipt execution, outbox consistency, current bindings
  // and reported helpfulness; no repository method or portable resource is added.
  metricSnapshots: MetricSnapshotsRepository;
  contextExposures: ContextExposuresRepository;
  setupProgress: SetupProgressRepository;
  contextSources: ContextSourceRepository;
  // RETRIEVAL_AUTHORITY_SCOPE_SDK_IMPACT and NATIVE_RETRIEVAL_FALLBACK_SDK_IMPACT:
  // readable authority, advisory recall dedupe and semantic coverage are runtime ranking/receipt projections;
  // no repository method, durable schema or portable manifest piece is added.
  retrieval: RetrievalRepository;
  sharing: SharingRepository;
  // AUTHORIZATION_REFERENCE_POINT_READS_SDK_IMPACT: handoff creation validates write access
  // before target reads; its catalog/receipt risk is write. No new repository or portable field.
  handoffs: HandoffRepository;
  // C3 tightens existing portable dependsOn semantics; adds no repository method or manifest field.
  recipes: RecipesRepository;
  // ACCEPTANCE_CONTRACT_SDK_IMPACT and STRICT_DELEGATION_PREFLIGHT_SDK_IMPACT are runtime-only;
  // no new repository methods, portable criteria fields or installer lifecycle actions.
  // WORKFLOW_LEASE_RECOVERY_SDK_IMPACT: runtime lease ownership/recovery projections and
  // stale-continuation guards compose workflowTasks, schedules, delegation and backend
  // capabilities. No new repository method, durable field or portable recovery policy.
  // FANOUT_LIFECYCLE_SDK_IMPACT: declared verification, registration/inventory evidence,
  // admitted group settlement, protected run completion and supplemental task-watch cursors
  // are runtime state here; batch replay never authorizes a new child generation.
  // CLI_DELEGATION_REFUSAL_SDK_IMPACT: runtime-only CLI failure projection; no repository contract change.
  workflowTasks: WorkflowTasksRepository;
  schedules: SchedulesRepository;
  // TRIGGER_OUTCOME_TRAIL_SDK_IMPACT: acceptance/replay receipts and outcome read models describe
  // installation runtime history, with authoritative hosted event-key reads before dispatch and record-only admission
  // and keyed preload of bounded hub-owned diagnostic references with explicit coverage;
  // the optional async hosted record adapter keeps existing backend primitives and portable fields.
  triggers: TriggersRepository;
  delegation: DelegationRepository;
  compaction: CompactionRepository;
  souls: SoulsRepository;
  crew: CrewRepository;
  // MCP_SEAT_TEMPLATE_LIST_BOUNDS_SDK_IMPACT: limit/total are runtime transport projections;
  // seat-template authority and this repository contract remain unchanged.
  seatTemplates: SeatTemplateRepository;
  // GOAL_LINK_RESOURCE_KIND_SDK_IMPACT: unsupported targets fail before mutation;
  // existing goals/sharing authority and portable contracts remain unchanged.
  goals: GoalsRepository;
  datasets: DatasetsRepository;
  operations: OperationsRepository;
  // PUBLIC_OPERATION_CONTRACTS_SDK_IMPACT: shared transport field shapes/defaults and CLI
  // projections over these existing resources; no new repository, manifest or durable schema.
  extensions: ExtensionsRepository;
  acp: AcpRepository;
  workspaces: WorkspaceRepository;
  workspaceMembers: WorkspaceMembersRepository;
  joinInvitations: JoinInvitationsRepository;
  ownerApiKeys: OwnerApiKeyRepository;
  secrets: SecretsRepository;
  modes: ModesRepository;
  // POLICY_COMPOSITION_SDK_IMPACT: optional runtime binding/pass evidence and the shared
  // policy evaluator use existing harness, trust, authored-policy and kernel capabilities.
  // Whole-call failures in either Cedar pass remain binding runtime policy blocks.
  // No repository method or portable authoring field is added.
  harness: HarnessRepository;
  trustPresets: TrustPresetRepository;
  policyAuthoring: PolicyAuthoringRepository;
  enrichmentFeedback: EnrichmentFeedbackRepository;
  hostHooks: HostHookRepository;
  // MCP_SKILL_LIST_BOUNDS_SDK_IMPACT: limit/total are runtime transport projections;
  // readable skill authority and this repository contract remain unchanged.
  skills: SkillsRepository & SkillRatingDroughtCountRead;
  agentTemplates: AgentTemplatesRepository;
  agentPresence: AgentPresenceRepository;
  // Evaluation telemetry only. HOOK_HYDRATION_DEGRADATION_SDK_IMPACT classifies the local
  // lifecycle degradation ledger and doctor projection as runtime-only diagnostics.
  // Perf-capture metric provenance (measured vs structural,
  // W-36-3) lives inside that telemetry and adds no portable capability surface.
  // VERIFIER_CHALLENGES_SDK_IMPACT: sensitivity observations/verdicts are runtime-only
  // evaluation evidence, with no new repository or portable manifest field.
  // SYSTEM_MEASURE_SDK_IMPACT: the offline bench command/report composes existing runtime
  // scorers, policy, receipts and stores; no portable SDK capability or repository is added.
  // Optional cold-tail collectors extend filesystem evidence only.
  // Optional executed DAO fixture collectors extend filesystem evidence only.
  // Optional store load collectors extend filesystem evidence only.
  // L2_OUTCOME_ANALYSIS_SDK_IMPACT: saved-run subgroup, attrition and economic views are
  // diagnostic evaluation history; they add no store method or portable desired state.
  // MEASUREMENT_EVIDENCE_SDK_IMPACT: input/estimator identities, admission obligations,
  // report replay and offline history lineage remain filesystem evaluation telemetry.
  // MEASUREMENT_CANONICALIZATION_V2_SDK_IMPACT: locale-independent versioned hashes
  // and cross-version refusal change filesystem evidence only, not repository ports.
  // CONTINUOUS_MEASUREMENT_SDK_IMPACT: caller-owned worker observations, bounded local
  // inventory and resumable manifests add no portable SDK capability or hub store method.
  // OFFLINE_CONTEXT_DIAGNOSTICS_SDK_IMPACT: diagnostic coverage, source-held-out corpus
  // audits and strength sweeps are evaluation projections, not new stored capabilities.
  benchTrace: BenchTraceRepository;
  tuningOverrides: TuningOverrideRepository;
  kernelReadModel: KernelReadModel;
  contextAssembler: ContextAssembler;
  // CONTEXT_DELIVERY_CAPTURE_SDK_IMPACT, CONTEXT_READ_REQUIREMENTS_SDK_IMPACT and
  // CONTEXT_CONTINUATION_SDK_IMPACT: runtime read/emission/continuation contracts over
  // existing context, bench trace and compaction capabilities, including admitted named
  // skill selection before presentation limits; no portable manifest piece.
  // CONTEXT_ADMISSION_PARITY_SDK_IMPACT: opt-in scoped admission/collection parity and
  // selection metadata are runtime read projections; no new repository or manifest piece.
  kernelScopeProbe: KernelScopeProbe;
  runReadModel: RunReadModel;
  // Structured run-recovery advice is a runtime projection over scoped receipts/runs.
  // SQLITE_LOCAL_RECOVERY_SDK_IMPACT: explicit-path inspection, isolated restore proof and
  // owned backup generations are local operator utilities, without a new store capability.
  // CLI enum refusal classification: runtime-only under the existing failure projection;
  // no new store capability or portable SDK content.
  // CLI parser refusal classification: runtime-only under the existing failure projection;
  // no new store capability or portable SDK content.
  // CLI overhead benchmark iteration validation: runtime-only under the existing failure projection;
  // no new store capability or portable SDK content.
  // PUBLIC_FAILURE_PROJECTION_SDK_IMPACT: the additive transport failure slot composes
  // existing diagnostics, kernel receipts and extension state; no store contract is added.
  // ROI_EVIDENCE_INTERPRETATION_SDK_IMPACT: denominator/usage coverage and comparison
  // qualifiers are read-only runtime projections; no durable capability is introduced.
  // CLI_FLEET_INPUT_REFUSAL_SDK_IMPACT: runtime-only CLI failure projection; no repository contract change.
  // FLEET_OWNER_LEASE_SDK_IMPACT: explicit local session leases and their diagnostic
  // projection are filesystem coordination; no canonical store capability is added.
  diagnosticsReadModel: DiagnosticsReadModel;
  policyTimelineReadModel: PolicyTimelineReadModel;
  delegationReadModel: DelegationReadModel;
  // PRINCIPAL_SCOPE_CONTRACT_SDK_IMPACT: current JWT enrollment/scope checks and shared
  // agent/human membership and fresh web principal/audience reads are runtime-only;
  // no repository method is added.
  agentTenancy: AgentTenancy;
}

export type SdkCapabilityKey = keyof SdkCapabilityContractMap;

/** Existing capability owners composed by governed-host-command.v0; no new store contract. */
export type GovernedHostCommandV0SdkOwnerCapability = Extract<
  SdkCapabilityKey,
  "kernel" | "harness" | "hostHooks"
>;

/**
 * Runtime inventory owner for tool discovery; no new durable store contract.
 * TOOL_DISCOVERY_SDK_IMPACT.currentCallableContract classifies transport revisions,
 * descriptor cursors and current HTTP exposure as runtime-only observations.
 */
export type ToolDiscoverySdkOwnerCapability = Extract<SdkCapabilityKey, "extensions">;

/** Failure classification and local receipt projection are runtime-only transport behavior. */
export type PublicFailureSdkOwnerCapability = Extract<SdkCapabilityKey, "diagnosticsReadModel" | "kernel" | "extensions">;

/**
 * Existing capability owners composed by the issue-42 Jev typed-scorer substrate: the receipt
 * ledger (kernel), the workspace control profile carrying `rules.jev` (harness) and the vault the
 * key is resolved from (secrets). No new store contract, table, repository or read model.
 */
export type JevSubstrateSdkOwnerCapability = Extract<SdkCapabilityKey, "kernel" | "harness" | "secrets">;

type UnionToIntersection<T> = (
  T extends unknown ? (value: T) => void : never
) extends (value: infer Intersection) => void
  ? Intersection
  : never;

/** The complete SDK-consumer store contract, derived from the named capability map. */
export type SdkCapabilityContract = UnionToIntersection<
  SdkCapabilityContractMap[SdkCapabilityKey]
>;

/** Existing read owners for scoped question packs; no new store repository or template. */
export type QuestionPacksSdkOwnerCapability = Extract<SdkCapabilityKey, "delegationReadModel" | "workflowTasks">;
