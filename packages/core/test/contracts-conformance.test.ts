import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDemoDataset } from "../src/fixtures.js";
import type {
  AcpRepository,
  AgentTemplatesRepository,
  AgentPresenceRepository,
  AgentTenancy,
  ApprovalLedger,
  BackendCapabilityContract,
  BenchTraceRepository,
  CoachRepository,
  ScratchpadRepository,
  SetupProgressRepository,
  CompactionRepository,
  ContextAssembler,
  ContextExposuresRepository,
  ContextSourceRepository,
  CrewRepository,
  DelegationReadModel,
  DelegationRepository,
  DatasetsRepository,
  DiagnosticsReadModel,
  DocumentsRepository,
  EnrichmentFeedbackRepository,
  ExtensionsRepository,
  GoalsRepository,
  OperationsRepository,
  HandoffRepository,
  HarnessRepository,
  HostHookRepository,
  KernelLedgers,
  KernelReadModel,
  KernelScopeProbe,
  MemoryRepository,
  MetricSnapshotsRepository,
  ModesRepository,
  OwnerApiKeyRepository,
  OwnerElevationLedger,
  PolicyLedger,
  PolicyTimelineReadModel,
  PolicyAuthoringRepository,
  ReceiptLedger,
  RecipesRepository,
  RetrievalRepository,
  RunEventBus,
  RunReadModel,
  SdkCapabilityContract,
  SchedulesRepository,
  SeatTemplateRepository,
  SecretsRepository,
  SessionRepository,
  SharingRepository,
  SkillsRepository,
  SoulsRepository,
  TriggersRepository,
  TrustPresetRepository,
  TuningOverrideRepository,
  VersionLedger,
  WarRoomBus,
  WorklogRepository,
  WorkflowTasksRepository,
  WorkspaceMembersRepository,
  WorkspaceRepository
} from "../src/contracts/index.js";
import type { JoinInvitationsRepository } from "../src/join-invitations.js";
import type { HubStoreFacetMap } from "../src/store/facets.js";
import { createEmptyDataset, InMemoryHubStore, JsonlHubStore } from "../src/store.js";
import type { HubStore } from "../src/store.js";
import { SqliteHubStore } from "../src/store/sqlite.js";
import { SupabaseHubStore } from "../src/supabase-store.js";

// The SDK contracts partition (contracts/) re-declares HubStore as an intersection of
// per-capability repositories + the kernel ledgers. This suite is the conformance
// gate: every backend must satisfy every carved interface (compiler-enumerated — no
// regex, no manual member lists), and the kernel mint primitives must stay
// structurally unreachable from a capability handler's deps. When a slice PR moves
// more members into contracts/, extend the type table below.

type Extends<A, B> = A extends B ? true : false;
type Expect<T extends true> = T;

// Compile-time conformance: all four backends against the carved contract. SQLite
// inherits the complete InMemory/EventSourced surface; its explicit pins below catch
// any drift in the kernel, capabilities, or document boundary it overrides.
// A drifting impl (or a carved member losing its optionality) fails `tsc`, which is
// the package's typecheck/lint gate — this test file existing IS the assertion.
type _InMemorySatisfiesKernel = Expect<Extends<InMemoryHubStore, KernelLedgers>>;
type _InMemorySatisfiesBackendCapabilities = Expect<Extends<InMemoryHubStore, BackendCapabilityContract>>;
type _InMemorySatisfiesDocuments = Expect<Extends<InMemoryHubStore, DocumentsRepository>>;
type _JsonlSatisfiesKernel = Expect<Extends<JsonlHubStore, KernelLedgers>>;
type _JsonlSatisfiesBackendCapabilities = Expect<Extends<JsonlHubStore, BackendCapabilityContract>>;
type _JsonlSatisfiesDocuments = Expect<Extends<JsonlHubStore, DocumentsRepository>>;
type _SqliteSatisfiesKernel = Expect<Extends<SqliteHubStore, KernelLedgers>>;
type _SqliteSatisfiesBackendCapabilities = Expect<Extends<SqliteHubStore, BackendCapabilityContract>>;
type _SqliteSatisfiesDocuments = Expect<Extends<SqliteHubStore, DocumentsRepository>>;
type _SupabaseSatisfiesKernel = Expect<Extends<SupabaseHubStore, KernelLedgers>>;
type _SupabaseSatisfiesBackendCapabilities = Expect<Extends<SupabaseHubStore, BackendCapabilityContract>>;
type _SupabaseSatisfiesDocuments = Expect<Extends<SupabaseHubStore, DocumentsRepository>>;
type _InMemorySatisfiesMemory = Expect<Extends<InMemoryHubStore, MemoryRepository>>;
type _JsonlSatisfiesMemory = Expect<Extends<JsonlHubStore, MemoryRepository>>;
type _SupabaseSatisfiesMemory = Expect<Extends<SupabaseHubStore, MemoryRepository>>;
type _InMemorySatisfiesSession = Expect<Extends<InMemoryHubStore, SessionRepository>>;
type _JsonlSatisfiesSession = Expect<Extends<JsonlHubStore, SessionRepository>>;
type _SupabaseSatisfiesSession = Expect<Extends<SupabaseHubStore, SessionRepository>>;
type _InMemorySatisfiesCoach = Expect<Extends<InMemoryHubStore, CoachRepository>>;
type _JsonlSatisfiesCoach = Expect<Extends<JsonlHubStore, CoachRepository>>;
type _SupabaseSatisfiesCoach = Expect<Extends<SupabaseHubStore, CoachRepository>>;

type _InMemorySatisfiesScratchpad = Expect<Extends<InMemoryHubStore, ScratchpadRepository>>;
type _JsonlSatisfiesScratchpad = Expect<Extends<JsonlHubStore, ScratchpadRepository>>;
type _SupabaseSatisfiesScratchpad = Expect<Extends<SupabaseHubStore, ScratchpadRepository>>;

type _InMemorySatisfiesWorklog = Expect<Extends<InMemoryHubStore, WorklogRepository>>;
type _JsonlSatisfiesWorklog = Expect<Extends<JsonlHubStore, WorklogRepository>>;
type _SupabaseSatisfiesWorklog = Expect<Extends<SupabaseHubStore, WorklogRepository>>;
type _InMemorySatisfiesMetricSnapshots = Expect<Extends<InMemoryHubStore, MetricSnapshotsRepository>>;
type _JsonlSatisfiesMetricSnapshots = Expect<Extends<JsonlHubStore, MetricSnapshotsRepository>>;
type _SupabaseSatisfiesMetricSnapshots = Expect<Extends<SupabaseHubStore, MetricSnapshotsRepository>>;
type _InMemorySatisfiesContextExposures = Expect<Extends<InMemoryHubStore, ContextExposuresRepository>>;
type _JsonlSatisfiesContextExposures = Expect<Extends<JsonlHubStore, ContextExposuresRepository>>;
type _SqliteSatisfiesContextExposures = Expect<Extends<SqliteHubStore, ContextExposuresRepository>>;
type _SupabaseSatisfiesContextExposures = Expect<Extends<SupabaseHubStore, ContextExposuresRepository>>;
type _InMemorySatisfiesJoinInvitations = Expect<Extends<InMemoryHubStore, JoinInvitationsRepository>>;
type _JsonlSatisfiesJoinInvitations = Expect<Extends<JsonlHubStore, JoinInvitationsRepository>>;
type _SqliteSatisfiesJoinInvitations = Expect<Extends<SqliteHubStore, JoinInvitationsRepository>>;
type _SupabaseSatisfiesJoinInvitations = Expect<Extends<SupabaseHubStore, JoinInvitationsRepository>>;
type _InMemorySatisfiesPolicyAuthoring = Expect<Extends<InMemoryHubStore, PolicyAuthoringRepository>>;
type _JsonlSatisfiesPolicyAuthoring = Expect<Extends<JsonlHubStore, PolicyAuthoringRepository>>;
type _SqliteSatisfiesPolicyAuthoring = Expect<Extends<SqliteHubStore, PolicyAuthoringRepository>>;
type _SupabaseSatisfiesPolicyAuthoring = Expect<Extends<SupabaseHubStore, PolicyAuthoringRepository>>;

type _InMemorySatisfiesSetupProgress = Expect<Extends<InMemoryHubStore, SetupProgressRepository>>;
type _JsonlSatisfiesSetupProgress = Expect<Extends<JsonlHubStore, SetupProgressRepository>>;
type _SupabaseSatisfiesSetupProgress = Expect<Extends<SupabaseHubStore, SetupProgressRepository>>;
type _InMemorySatisfiesContextSource = Expect<Extends<InMemoryHubStore, ContextSourceRepository>>;
type _JsonlSatisfiesContextSource = Expect<Extends<JsonlHubStore, ContextSourceRepository>>;
type _SupabaseSatisfiesContextSource = Expect<Extends<SupabaseHubStore, ContextSourceRepository>>;
type _InMemorySatisfiesRetrieval = Expect<Extends<InMemoryHubStore, RetrievalRepository>>;
type _JsonlSatisfiesRetrieval = Expect<Extends<JsonlHubStore, RetrievalRepository>>;
type _SupabaseSatisfiesRetrieval = Expect<Extends<SupabaseHubStore, RetrievalRepository>>;
type _InMemorySatisfiesSharing = Expect<Extends<InMemoryHubStore, SharingRepository>>;
type _JsonlSatisfiesSharing = Expect<Extends<JsonlHubStore, SharingRepository>>;
type _SupabaseSatisfiesSharing = Expect<Extends<SupabaseHubStore, SharingRepository>>;
type _InMemorySatisfiesHandoff = Expect<Extends<InMemoryHubStore, HandoffRepository>>;
type _JsonlSatisfiesHandoff = Expect<Extends<JsonlHubStore, HandoffRepository>>;
type _SupabaseSatisfiesHandoff = Expect<Extends<SupabaseHubStore, HandoffRepository>>;
type _InMemorySatisfiesRecipes = Expect<Extends<InMemoryHubStore, RecipesRepository>>;
type _JsonlSatisfiesRecipes = Expect<Extends<JsonlHubStore, RecipesRepository>>;
type _SupabaseSatisfiesRecipes = Expect<Extends<SupabaseHubStore, RecipesRepository>>;
type _InMemorySatisfiesWorkflowTasks = Expect<Extends<InMemoryHubStore, WorkflowTasksRepository>>;
type _JsonlSatisfiesWorkflowTasks = Expect<Extends<JsonlHubStore, WorkflowTasksRepository>>;
type _SupabaseSatisfiesWorkflowTasks = Expect<Extends<SupabaseHubStore, WorkflowTasksRepository>>;
type _InMemorySatisfiesSchedules = Expect<Extends<InMemoryHubStore, SchedulesRepository>>;
type _JsonlSatisfiesSchedules = Expect<Extends<JsonlHubStore, SchedulesRepository>>;
type _SupabaseSatisfiesSchedules = Expect<Extends<SupabaseHubStore, SchedulesRepository>>;
type _InMemorySatisfiesTriggers = Expect<Extends<InMemoryHubStore, TriggersRepository>>;
type _JsonlSatisfiesTriggers = Expect<Extends<JsonlHubStore, TriggersRepository>>;
type _SupabaseSatisfiesTriggers = Expect<Extends<SupabaseHubStore, TriggersRepository>>;
type _InMemorySatisfiesDelegation = Expect<Extends<InMemoryHubStore, DelegationRepository>>;
type _JsonlSatisfiesDelegation = Expect<Extends<JsonlHubStore, DelegationRepository>>;
type _SupabaseSatisfiesDelegation = Expect<Extends<SupabaseHubStore, DelegationRepository>>;
type _InMemorySatisfiesCompaction = Expect<Extends<InMemoryHubStore, CompactionRepository>>;
type _JsonlSatisfiesCompaction = Expect<Extends<JsonlHubStore, CompactionRepository>>;
type _SupabaseSatisfiesCompaction = Expect<Extends<SupabaseHubStore, CompactionRepository>>;
type _InMemorySatisfiesSouls = Expect<Extends<InMemoryHubStore, SoulsRepository>>;
type _JsonlSatisfiesSouls = Expect<Extends<JsonlHubStore, SoulsRepository>>;
type _SupabaseSatisfiesSouls = Expect<Extends<SupabaseHubStore, SoulsRepository>>;
type _InMemorySatisfiesCrew = Expect<Extends<InMemoryHubStore, CrewRepository>>;
type _JsonlSatisfiesCrew = Expect<Extends<JsonlHubStore, CrewRepository>>;
type _SupabaseSatisfiesCrew = Expect<Extends<SupabaseHubStore, CrewRepository>>;
type _InMemorySatisfiesSeatTemplate = Expect<Extends<InMemoryHubStore, SeatTemplateRepository>>;
type _JsonlSatisfiesSeatTemplate = Expect<Extends<JsonlHubStore, SeatTemplateRepository>>;
type _SupabaseSatisfiesSeatTemplate = Expect<Extends<SupabaseHubStore, SeatTemplateRepository>>;
type _InMemorySatisfiesGoals = Expect<Extends<InMemoryHubStore, GoalsRepository>>;
type _JsonlSatisfiesGoals = Expect<Extends<JsonlHubStore, GoalsRepository>>;
type _SupabaseSatisfiesGoals = Expect<Extends<SupabaseHubStore, GoalsRepository>>;
type _InMemorySatisfiesDatasets = Expect<Extends<InMemoryHubStore, DatasetsRepository>>;
type _JsonlSatisfiesDatasets = Expect<Extends<JsonlHubStore, DatasetsRepository>>;
type _SupabaseSatisfiesDatasets = Expect<Extends<SupabaseHubStore, DatasetsRepository>>;
type _InMemorySatisfiesOperations = Expect<Extends<InMemoryHubStore, OperationsRepository>>;
type _JsonlSatisfiesOperations = Expect<Extends<JsonlHubStore, OperationsRepository>>;
type _SupabaseSatisfiesOperations = Expect<Extends<SupabaseHubStore, OperationsRepository>>;
type _InMemorySatisfiesExtensions = Expect<Extends<InMemoryHubStore, ExtensionsRepository>>;
type _JsonlSatisfiesExtensions = Expect<Extends<JsonlHubStore, ExtensionsRepository>>;
type _SupabaseSatisfiesExtensions = Expect<Extends<SupabaseHubStore, ExtensionsRepository>>;
type _InMemorySatisfiesAcp = Expect<Extends<InMemoryHubStore, AcpRepository>>;
type _JsonlSatisfiesAcp = Expect<Extends<JsonlHubStore, AcpRepository>>;
type _SupabaseSatisfiesAcp = Expect<Extends<SupabaseHubStore, AcpRepository>>;
type _InMemorySatisfiesWorkspace = Expect<Extends<InMemoryHubStore, WorkspaceRepository>>;
type _JsonlSatisfiesWorkspace = Expect<Extends<JsonlHubStore, WorkspaceRepository>>;
type _SupabaseSatisfiesWorkspace = Expect<Extends<SupabaseHubStore, WorkspaceRepository>>;
type _InMemorySatisfiesWorkspaceMembers = Expect<Extends<InMemoryHubStore, WorkspaceMembersRepository>>;
type _JsonlSatisfiesWorkspaceMembers = Expect<Extends<JsonlHubStore, WorkspaceMembersRepository>>;
type _SupabaseSatisfiesWorkspaceMembers = Expect<Extends<SupabaseHubStore, WorkspaceMembersRepository>>;
type _InMemorySatisfiesOwnerApiKey = Expect<Extends<InMemoryHubStore, OwnerApiKeyRepository>>;
type _JsonlSatisfiesOwnerApiKey = Expect<Extends<JsonlHubStore, OwnerApiKeyRepository>>;
type _SupabaseSatisfiesOwnerApiKey = Expect<Extends<SupabaseHubStore, OwnerApiKeyRepository>>;
type _InMemorySatisfiesModes = Expect<Extends<InMemoryHubStore, ModesRepository>>;
type _JsonlSatisfiesModes = Expect<Extends<JsonlHubStore, ModesRepository>>;
type _SupabaseSatisfiesModes = Expect<Extends<SupabaseHubStore, ModesRepository>>;
type _InMemorySatisfiesHarness = Expect<Extends<InMemoryHubStore, HarnessRepository>>;
type _JsonlSatisfiesHarness = Expect<Extends<JsonlHubStore, HarnessRepository>>;
type _SupabaseSatisfiesHarness = Expect<Extends<SupabaseHubStore, HarnessRepository>>;
type _InMemorySatisfiesTrustPreset = Expect<Extends<InMemoryHubStore, TrustPresetRepository>>;
type _JsonlSatisfiesTrustPreset = Expect<Extends<JsonlHubStore, TrustPresetRepository>>;
type _SupabaseSatisfiesTrustPreset = Expect<Extends<SupabaseHubStore, TrustPresetRepository>>;
type _InMemorySatisfiesEnrichmentFeedback = Expect<Extends<InMemoryHubStore, EnrichmentFeedbackRepository>>;
type _JsonlSatisfiesEnrichmentFeedback = Expect<Extends<JsonlHubStore, EnrichmentFeedbackRepository>>;
type _SupabaseSatisfiesEnrichmentFeedback = Expect<Extends<SupabaseHubStore, EnrichmentFeedbackRepository>>;
type _InMemorySatisfiesHostHook = Expect<Extends<InMemoryHubStore, HostHookRepository>>;
type _JsonlSatisfiesHostHook = Expect<Extends<JsonlHubStore, HostHookRepository>>;
type _SupabaseSatisfiesHostHook = Expect<Extends<SupabaseHubStore, HostHookRepository>>;
type _InMemorySatisfiesSkills = Expect<Extends<InMemoryHubStore, SkillsRepository>>;
type _JsonlSatisfiesSkills = Expect<Extends<JsonlHubStore, SkillsRepository>>;
type _SupabaseSatisfiesSkills = Expect<Extends<SupabaseHubStore, SkillsRepository>>;
type _InMemorySatisfiesSecrets = Expect<Extends<InMemoryHubStore, SecretsRepository>>;
type _JsonlSatisfiesSecrets = Expect<Extends<JsonlHubStore, SecretsRepository>>;
type _SupabaseSatisfiesSecrets = Expect<Extends<SupabaseHubStore, SecretsRepository>>;
type _InMemorySatisfiesAgentTemplates = Expect<Extends<InMemoryHubStore, AgentTemplatesRepository>>;
type _JsonlSatisfiesAgentTemplates = Expect<Extends<JsonlHubStore, AgentTemplatesRepository>>;
type _SupabaseSatisfiesAgentTemplates = Expect<Extends<SupabaseHubStore, AgentTemplatesRepository>>;
type _InMemorySatisfiesBenchTrace = Expect<Extends<InMemoryHubStore, BenchTraceRepository>>;
type _JsonlSatisfiesBenchTrace = Expect<Extends<JsonlHubStore, BenchTraceRepository>>;
type _SupabaseSatisfiesBenchTrace = Expect<Extends<SupabaseHubStore, BenchTraceRepository>>;
type _InMemorySatisfiesTuningOverride = Expect<Extends<InMemoryHubStore, TuningOverrideRepository>>;
type _JsonlSatisfiesTuningOverride = Expect<Extends<JsonlHubStore, TuningOverrideRepository>>;
type _SupabaseSatisfiesTuningOverride = Expect<Extends<SupabaseHubStore, TuningOverrideRepository>>;
type _InMemorySatisfiesKernelReadModel = Expect<Extends<InMemoryHubStore, KernelReadModel>>;
type _JsonlSatisfiesKernelReadModel = Expect<Extends<JsonlHubStore, KernelReadModel>>;
type _SupabaseSatisfiesKernelReadModel = Expect<Extends<SupabaseHubStore, KernelReadModel>>;
type _InMemorySatisfiesContextAssembler = Expect<Extends<InMemoryHubStore, ContextAssembler>>;
type _JsonlSatisfiesContextAssembler = Expect<Extends<JsonlHubStore, ContextAssembler>>;
type _SupabaseSatisfiesContextAssembler = Expect<Extends<SupabaseHubStore, ContextAssembler>>;
type _InMemorySatisfiesScopeProbe = Expect<Extends<InMemoryHubStore, KernelScopeProbe>>;
type _JsonlSatisfiesScopeProbe = Expect<Extends<JsonlHubStore, KernelScopeProbe>>;
type _SupabaseSatisfiesScopeProbe = Expect<Extends<SupabaseHubStore, KernelScopeProbe>>;
type _InMemorySatisfiesRunReadModel = Expect<Extends<InMemoryHubStore, RunReadModel>>;
type _JsonlSatisfiesRunReadModel = Expect<Extends<JsonlHubStore, RunReadModel>>;
type _SupabaseSatisfiesRunReadModel = Expect<Extends<SupabaseHubStore, RunReadModel>>;
type _InMemorySatisfiesDiagnostics = Expect<Extends<InMemoryHubStore, DiagnosticsReadModel>>;
type _JsonlSatisfiesDiagnostics = Expect<Extends<JsonlHubStore, DiagnosticsReadModel>>;
type _SupabaseSatisfiesDiagnostics = Expect<Extends<SupabaseHubStore, DiagnosticsReadModel>>;
type _InMemorySatisfiesPolicyTimeline = Expect<Extends<InMemoryHubStore, PolicyTimelineReadModel>>;
type _JsonlSatisfiesPolicyTimeline = Expect<Extends<JsonlHubStore, PolicyTimelineReadModel>>;
type _SupabaseSatisfiesPolicyTimeline = Expect<Extends<SupabaseHubStore, PolicyTimelineReadModel>>;
type _InMemorySatisfiesDelegationRead = Expect<Extends<InMemoryHubStore, DelegationReadModel>>;
type _JsonlSatisfiesDelegationRead = Expect<Extends<JsonlHubStore, DelegationReadModel>>;
type _SupabaseSatisfiesDelegationRead = Expect<Extends<SupabaseHubStore, DelegationReadModel>>;
type _InMemorySatisfiesAgentTenancy = Expect<Extends<InMemoryHubStore, AgentTenancy>>;
type _JsonlSatisfiesAgentTenancy = Expect<Extends<JsonlHubStore, AgentTenancy>>;
type _SupabaseSatisfiesAgentTenancy = Expect<Extends<SupabaseHubStore, AgentTenancy>>;
type _InMemorySatisfiesAgentPresence = Expect<Extends<InMemoryHubStore, AgentPresenceRepository>>;
type _JsonlSatisfiesAgentPresence = Expect<Extends<JsonlHubStore, AgentPresenceRepository>>;
type _SupabaseSatisfiesAgentPresence = Expect<Extends<SupabaseHubStore, AgentPresenceRepository>>;

// ---------------------------------------------------------------------------------
// COMPLETENESS: the intersection of every carved contract must cover HubStore in
// BOTH directions. The load-bearing direction is AllContracts -> HubStore: it proves
// the HubStore inline body is empty, and it FAILS the moment someone declares a new
// member inline instead of on the owning contracts/ interface — bucketing every
// future store member is now compiler-enforced, not convention.
// ---------------------------------------------------------------------------------
type AllContracts = SdkCapabilityContract;
type _ContractsCoverHubStore = Expect<Extends<AllContracts, HubStore>>;
type _HubStoreCoversContracts = Expect<Extends<HubStore, AllContracts>>;

// facets ≡ contracts: the operational facet layer (store/facets.ts groups the SAME
// surface for host wiring) must stay derivable from the contracts partition — every
// facet is satisfiable by the contracts intersection alone.
type _ContractsCoverKernelFacet = Expect<Extends<AllContracts, HubStoreFacetMap["kernel"]>>;
type _ContractsCoverKnowledgeFacet = Expect<Extends<AllContracts, HubStoreFacetMap["knowledge"]>>;
type _ContractsCoverGovernanceFacet = Expect<Extends<AllContracts, HubStoreFacetMap["governance"]>>;
type _ContractsCoverExecutionFacet = Expect<Extends<AllContracts, HubStoreFacetMap["execution"]>>;
type _ContractsCoverCapabilitiesFacet = Expect<Extends<AllContracts, HubStoreFacetMap["capabilities"]>>;
type _ContractsCoverWorkspaceFacet = Expect<Extends<AllContracts, HubStoreFacetMap["workspace"]>>;
type _ContractsCoverAgentLifecycleFacet = Expect<Extends<AllContracts, HubStoreFacetMap["agentLifecycle"]>>;
type _ContractsCoverHostFacet = Expect<Extends<AllContracts, HubStoreFacetMap["host"]>>;

// HubStore itself must remain assignable to every sub-ledger — the intersection
// declaration can't silently drop one.
type _HubStoreIsReceiptLedger = Expect<Extends<HubStore, ReceiptLedger>>;
type _HubStoreIsVersionLedger = Expect<Extends<HubStore, VersionLedger>>;
type _HubStoreIsRunEventBus = Expect<Extends<HubStore, RunEventBus>>;
type _HubStoreIsWarRoomBus = Expect<Extends<HubStore, WarRoomBus>>;
type _HubStoreIsApprovalLedger = Expect<Extends<HubStore, ApprovalLedger>>;
type _HubStoreIsPolicyLedger = Expect<Extends<HubStore, PolicyLedger>>;
type _HubStoreIsOwnerElevationLedger = Expect<Extends<HubStore, OwnerElevationLedger>>;

// ---------------------------------------------------------------------------------
// The audit-blind invariant, pinned BEFORE the plugin runtime exists (P1): a future
// capability handler receives repositories and read-only services — never the kernel
// mint primitives. This sketch is the shape CapabilityDeps must keep; each
// expect-error directive below fails `tsc` the moment someone adds a mint
// primitive to the sketch, because the directive becomes unused.
// ---------------------------------------------------------------------------------
interface CapabilityDepsSketch {
  readonly scope: { workspaceId: string; projectId?: string };
  repo<T>(domainKey: string): { get(id: string): T | undefined; list(): T[]; upsert(record: T): T };
  provider<P>(portName: string): P;
}

declare const capabilityDeps: CapabilityDepsSketch;

function kernelPrimitivesAreUnreachableFromCapabilityDeps(): void {
  // @ts-expect-error — receipts are minted by the kernel, never by a capability handler
  capabilityDeps.appendReceipt;
  // @ts-expect-error — approvals are kernel-gated, never capability-issued
  capabilityDeps.requestApproval;
  // @ts-expect-error — resource versions are allocated by the kernel envelope
  capabilityDeps.createResourceVersion;
  // @ts-expect-error — war-room emission is the kernel's broadcast side
  capabilityDeps.emitWarRoomEvent;
  // @ts-expect-error — run lifecycle belongs to the kernel's event bus
  capabilityDeps.startRun;
}

describe("SDK contracts conformance", () => {
  it("a live InMemoryHubStore satisfies KernelLedgers and DocumentsRepository at runtime", () => {
    const store = new InMemoryHubStore(createEmptyDataset());
    const kernel: KernelLedgers = store;
    const documents: DocumentsRepository = store;
    expect(typeof kernel.appendReceipt).toBe("function");
    expect(typeof documents.upsertDocument).toBe("function");
    // Keep the negative-pin function referenced so no-unused checks never prune it.
    expect(kernelPrimitivesAreUnreachableFromCapabilityDeps).toBeTypeOf("function");
  });
});

// The same public read contract on both concrete backends. Supabase's real
// client is deliberately unconnected; these projection reads must perform no IO.
// Durable Supabase integration remains in the disposable-database suite.
describe.each(["sqlite", "supabase"] as const)("%s scoped projection contract", (backend) => {
  it("preserves task privacy and approval/timeline projections across store implementations", () => {
    const directory = mkdtempSync(join(tmpdir(), "serai-store-contract-"));
    const reference = new InMemoryHubStore(createDemoDataset());
    const scope = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "codex" as const };
    const task = reference.createWorkflowTask({ ...scope, kind: "manual", title: "contract", assignedActorId: scope.actorId, now: "2026-10-09T00:00:00.000Z" }).task;
    const seed = reference.snapshot();
    seed.workflowTasks.push({ ...task, id: "other-task", workspaceId: "other-workspace" });
    let store: SqliteHubStore | SupabaseHubStore | undefined;
    try {
      store = backend === "sqlite" ? new SqliteHubStore(seed, join(directory, "hub.sqlite")) : new SupabaseHubStore(seed, { url: "http://127.0.0.1:1", serviceRoleKey: ["sk", "FAKE_TEST_TOKEN_xxxx"].join("-") });
      const query = { workspaceId: scope.workspaceId, projectId: scope.projectId, assignedActorId: scope.actorId };
      expect(store.listWorkflowTasks(query)).toEqual(reference.listWorkflowTasks(query));
      expect(store.listWorkflowTasks(query).map((row) => row.id)).toContain(task.id);
      expect(store.listWorkflowTasks(query).map((row) => row.id)).not.toContain("other-task");
      expect(() => store!.listWorkflowTasks({ workspaceId: scope.workspaceId })).toThrow(/assignedActorId/);
      const clock = "2026-10-09T00:00:00.000Z";
      expect(store.listPendingApprovals({ ...scope, now: clock })).toEqual(reference.listPendingApprovals({ ...scope, now: clock }));
      expect(store.getPolicyTimeline({ ...scope, now: new Date(clock) })).toEqual(reference.getPolicyTimeline({ ...scope, now: new Date(clock) }));
    } finally {
      if (store instanceof SqliteHubStore) store.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
