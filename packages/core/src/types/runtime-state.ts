import type { HostCommandRequestV0 } from "../host-commands.js";
import type {
  AgentSurface,
  ResourceAudience,
  ResourceContributionKind,
  ResourcePromotionStatus,
  ResourceScope,
  ResourceShareGrantStatus,
  RiskLevel,
  SeatRole,
  SharePermission,
  ShareableResourceKind,
  SkillForgeReviewMode,
  UUID
} from "./enums.js";
import type { HookDecision, HookEventName, RunEventKind, RunEventStatus, RunStatus } from "./hooks.js";
import type {
  CheckpointStatus,
  CoachSuggestion,
  ContextSource,
  EncryptionKeyScope,
  EncryptionProvider,
  EncryptionStatus,
  MemoryOffloadCandidate,
  ResourceVersionOperation,
  ResourceVersionStatus,
  ScopedResource,
  SeatProfile,
  SensitivityLevel,
  SkillCandidate,
  SkillAttributionEvent,
  SkillLoadSource,
  SkillCandidateReference,
  SkillForgeEvaluation,
  SkillForgeObservation,
  SkillForgeRecommendation,
  SkillOutcomeEvent,
  SkillUsageRecord,
  ToolCallReceipt,
  VersionedResourceKind
} from "./entities.js";
import type { ContextBundle, ContextBundleInput, HubDataset, RetrievalItem } from "./context.js";
import type { HubTuning } from "../tuning/types.js";

export interface AgentHarnessProfile extends ScopedResource {
  id: UUID;
  surface: AgentSurface | "all";
  enabled: boolean;
  events: HookEventName[];
  rules: {
    requireHubForTools: boolean;
    requireReceipts: boolean;
    blockRawCredentials: boolean;
    skillEveryNToolCalls?: number;
    skillReviewMode?: SkillForgeReviewMode;
    preferSkillUpdates?: boolean;
    /**
     * PreToolUse enforcement posture for this profile. Omitted/`"binding"` is the
     * default for new profiles: hub-default external/destructive/credentialed checks
     * fail closed. `"advisory"` computes inspections + writes the audit trail but emits
     * NO block/ask, preserving legacy profiles only when explicitly selected.
     */
    enforcement?: "advisory" | "binding";
    /**
     * Direct external-MCP posture when Serai can express an executable governed
     * alternative. Omitted defaults to `"deny-rewrite"` in binding mode; `"ask"`
     * preserves the legacy approve-the-direct-call checkpoint. Calls without an
     * executable catalog or passthrough identity always remain ask.
     */
    externalMcpPosture?: "ask" | "deny-rewrite";
    /**
     * The prebuilt mode (`yolo` / `standard` / `safe` / `read-only`) that last
     * provisioned this profile, if any. A marker used to answer "what mode is
     * active" — never read by the policy engine. Lives in the `rules` jsonb so it
     * needs no migration. See `modes.ts`.
     */
    mode?: string;
    /**
     * Local skill-file authority mode. Omitted means advisory for legacy profiles:
     * agents may still edit local skill files, while hub-owned lets the harness
     * redirect writes through hub skill verbs and sync flows.
     */
    skillsMode?: "hub-owned" | "advisory";
    /**
     * Skill Forge activation posture for agent-authored durable skills.
     * Omitted defaults to "manual-review": authored skill bodies land staged.
     * Set "autonomous" only for bounded private auto-promotion paths.
     */
    skillActivationMode?: "autonomous" | "manual-review";
    /**
     * Internal-testing stage for this profile: while enabled, every surface briefs its
     * agent that the hub itself is under test and that logging friction to the scratchpad
     * / tool-issue intake is expected work, then reinforces that at the moments friction
     * actually happens. Advisory only — it never blocks a call or a Stop. Lives in the
     * `rules` jsonb so it needs no migration. Omitted/`enabled: false` means silent, so a
     * workspace that never opted in is never nagged. See `testing-stage.ts`.
     */
    testingStage?: {
      enabled?: boolean;
      /** What is under test this cycle, e.g. "hub v1 internal testing". Surfaced verbatim. */
      label?: string;
      /** Reports the session-start briefing asks for. Clamped to 0..10 on read. */
      minNotesPerSession?: number;
      /** Reinforcement cadence in tool calls. Clamped to 1..100 on read. */
      nudgeEveryNToolCalls?: number;
    };
    /**
     * Serai Coach policy for this profile. Advisory only — Coach never blocks. Lives
     * in the `rules` jsonb so it needs no migration. `enabled` defaults to true; the
     * coach nudge shares the `skillEveryNToolCalls` closeout budget (one counter) and
     * only fires when Skill Forge stays quiet, so the two never double-nudge.
     */
    coach?: {
      enabled?: boolean;
      minClusterConfidence?: number;
      minReceiptsForCheckpointNudge?: number;
      showThreshold?: number;
      maxSuggestions?: number;
      capabilityTeaching?: boolean;
      adoptionWindowDays?: number;
      /**
       * Visible PostToolUse coaching for calls that bypassed governed routing.
       * Omitted defaults to enabled with session-tool-kind dedupe; `everyN`
       * optionally delays the one persisted nudge until that matching bypass count.
       */
      bypassNudge?: {
        enabled?: boolean;
        dedupe?: "session-tool" | "session-tool-kind";
        everyN?: number;
      };
    };
    /**
     * The workspace's master opt-in for the Jev typed scorer (issue-42, ADR
     * jev-typed-scorer.v1). Lives ONLY on the workspace's global all-surface profile (the
     * mode profile), never on a project or surface profile, and never in a template: it is
     * runtime-only consent. Absent, malformed or `enabled: false` means off: no client, no
     * key read, no egress. Written only by `setJevConsentOnStore` (owner/admin, receipted,
     * versioned); read by `workspaceJevConsent` in modes.ts.
     */
    jev?: JevConsentRule;
  };
  createdAt: string;
  updatedAt: string;
}
/** The shape stored under `AgentHarnessProfile.rules.jev`. */
export interface JevConsentRule {
  /** The disclosure the deciding seat acknowledged (`JEV_DISCLOSURE_VERSION`). */
  version: "jev-consent.v1";
  workspaceId: UUID;
  enabled: boolean;
  /** The `hub_jev_consent` receipt that recorded this decision. */
  receiptId: UUID;
  actorId: UUID;
  changedAt: string;
}
export interface HookEventRecord extends ScopedResource {
  id: UUID;
  actorId: UUID;
  surface: AgentSurface;
  sessionId?: UUID;
  runId?: UUID;
  eventName: HookEventName;
  toolName?: string;
  decision: HookDecision;
  reason: string;
  receiptId?: UUID;
  approvalId?: UUID;
  payloadHash?: string;
  createdAt: string;
  metadata?: Record<string, unknown>;
}

// P4.R3: a per-run risk/spend cap enforced AT THE TOOL GATE. The hub GATES (blocks on
// exhaustion with code budget_exhausted); it never auto-approves. maxApprovalsAutoConsumed
// caps how many ALREADY human-granted approvals a session may auto-spend — never hub
// self-approval (§4 principle 4).
export interface SessionBudget {
  maxWrites?: number;
  maxExternal?: number;
  allowDestructive?: boolean;
  maxApprovalsAutoConsumed?: number;
}
export interface SessionBudgetSpend {
  writesUsed: number;
  externalUsed: number;
  approvalsAutoConsumed: number;
}
export interface RunRecord extends ScopedResource {
  id: UUID;
  sessionId?: UUID;
  actorId: UUID;
  surface: AgentSurface;
  status: RunStatus;
  title?: string;
  task?: string;
  idempotencyKey?: string;
  safeSummary: Record<string, unknown>;
  contextSnapshotId?: UUID;
  contractHash?: string;
  stateHash?: string;
  lastSequence: number;
  startedAt: string;
  updatedAt: string;
  finishedAt?: string;
  cancelledAt?: string;
  // P4.R3 risk budget: the cap + the running spend; absent runs are unbudgeted.
  sessionBudget?: SessionBudget;
  sessionBudgetSpend?: SessionBudgetSpend;
  metadata?: Record<string, unknown>;
}
export interface RunEventRecord extends ScopedResource {
  id: UUID;
  runId: UUID;
  sequence: number;
  sessionId?: UUID;
  actorId?: UUID;
  surface?: AgentSurface;
  eventType: RunEventKind;
  status?: RunEventStatus;
  title?: string;
  safePayload: Record<string, unknown>;
  payloadRef?: UUID;
  risk?: RiskLevel;
  sensitivity?: SensitivityLevel;
  toolName?: string;
  receiptId?: UUID;
  approvalId?: UUID;
  policyDecisionEventId?: UUID;
  hookEventId?: UUID;
  warRoomEventId?: UUID;
  contextSnapshotId?: UUID;
  contractHash?: string;
  stateHash?: string;
  idempotencyKey?: string;
  occurredAt: string;
  metadata?: Record<string, unknown>;
}
export interface HookEvaluationInput {
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  surface: AgentSurface;
  sessionId?: UUID;
  /** Fleet role supplied by a host lane before a session-linked run is visible. */
  laneRole?: string;
  runId?: UUID;
  taskId?: UUID;
  eventName: HookEventName;
  cwd?: string;
  /** Canonical repository root supplied by the host for repository-relative write policy. */
  repositoryRoot?: string;
  toolPathResolutions?: Array<{ originalPath: string; resolvedPath?: string; error?: string }>;
  task?: string;
  goalId?: UUID | null;
  taskHint?: string;
  sessionIntent?: string | null;
  toolName?: string;
  toolInput?: unknown;
  toolOutput?: unknown;
  /** Citation ids the agent explicitly used in the result/closeout. */
  usedCitationIds?: UUID[];
  /** Exact retrieval decision that minted usedCitationIds; required for exposure attribution. */
  retrievalReceiptId?: UUID;
  approvalId?: UUID;
  loadedSkillNames?: string[];
  /** Host-observed installed skills; used only to render honest load pointers. */
  skillHintMaterialization?: {
    installedSkillSlugs?: ReadonlySet<string>;
    installedSkillRoot?: string;
    installedSkillPaths?: ReadonlyMap<string, string>;
    /** The caller's home, as a string prefix only: paths under it render as `~`, never read. */
    homeDir?: string;
  };
  loadedSkillSources?: SkillLoadSource[];
  // receiptIds = evidence-model-v2 citations: receipts the agent claims demonstrate the
  // skill's application; resolvable executed same-session citations upgrade the outcome.
  skillOutcomes?: Array<{ slug: string; outcome: "helped" | "neutral" | "misled" | "stale"; note?: string; receiptIds?: string[] }>;
  /**
   * Skill Forge closeout declared by the caller at Stop/PreCompact: why no reusable skill came out
   * of this session, in the caller's own words. Recorded verbatim; the evaluator's derived reason
   * is used only when this is absent. Never inferred from anything else.
   */
  noSkillReason?: string;
  /**
   * The caller could NOT rate skills at this closeout — a governed `SkillCloseoutUnavailableCode`
   * (`no_session_scope` | `no_skills_loaded` | `harness_unsupported`), never free text. It outranks
   * `noSkillReason`: an unratable closeout is a plumbing condition, so it records
   * `action: "closeout-unavailable"`, writes no forge-action ledger row, and is never counted as a
   * no-skill verdict. skr-p0-0905 SKR-2.
   */
  skillCloseoutUnavailable?: string;
  /**
   * CD-32: the id the host will persist this Stop/PreCompact closeout event under when it is
   * stable (the Codex session closeout id, a genuine SessionEnd). The evaluator mints the closeout
   * event with it and keys the declared-verdict Skill Forge receipt on it, so a replay of one
   * closeout is one receipt. Absent: a fresh id per evaluation, as before.
   */
  closeoutEventId?: UUID;
  // Fleet linkage (P3.R5): SubagentStart/SubagentStop carry the parent's fan-out
  // group and the sub-agent's session id so the hub can key a war-room lane.
  fanOutGroupId?: UUID;
  subagentSessionId?: UUID;
  // Resolved workspace tuning (same contract as ContextBundleInput.tuning): knob reads inside
  // hook evaluation honor per-workspace overrides when the caller threads it; absent → defaults.
  tuning?: HubTuning;
}
export interface HookEvaluation {
  decision: HookDecision;
  reason: string;
  requiredAction?: "request_approval" | "route_tool_through_hub" | "record_receipt" | "propose_skill" | "offload_session_state" | "record_memory_offload_candidate";
  event: HookEventRecord;
  receipt?: ToolCallReceipt;
  policyDecisionEvent?: PolicyDecisionEvent;
  contextSnapshotId?: UUID;
  contractHash?: string;
  stateHash?: string;
  suggestedContextCall?: {
    tool: "hub_get_context_frame";
    arguments: Pick<ContextBundleInput, "workspaceId" | "projectId" | "actorId" | "surface" | "goalId" | "task" | "taskHint" | "sessionIntent" | "lifecycle">;
  };
  // Machine-executable route-through-hub rewrite: same shape the enforcement path
  // emits, so verb-mode consumers of the legacy evaluator get rewrite parity.
  governedRewrite?:
    | {
        tool: "hub_invoke_tool";
        input:
          | { toolName: string; toolInput: unknown }
          | { connectionRef: string; providerToolName: string; toolInput: unknown };
        confidence: "exact" | "name-unresolved";
      }
    | {
        tool: "hub_search_external_memory";
        input: { workspaceId?: string; projectId?: string; actorId: string; query: string; filters?: Record<string, unknown>; limit?: number };
        confidence: "exact";
      }
    | {
        tool: "hub_record_memory_offload_candidate";
        input: Record<string, unknown>;
        confidence: "exact";
      }
    | {
        tool: "hub_invoke_host_command";
        input: HostCommandRequestV0 & {
          toolName?: never;
          toolInput?: never;
          connectionRef?: never;
          providerToolName?: never;
        };
        confidence: "exact";
      };
  contextArtifacts?: Pick<ContextBundle, "skillUsage" | "retrievalReceipt" | "items">;
  context?: ContextBundle;
  skillForgeRecommendation?: SkillForgeRecommendation;
  skillCandidate?: SkillCandidate;
  skillCandidateRef?: SkillCandidateReference;
  skillForge?: SkillForgeEvaluation;
  skillForgeObservation?: SkillForgeObservation;
  // P1.R4: when a Stop/PreCompact closeout detects a durable learning *below* the
  // skill bar, the hub assembles a scoped mem0 offload candidate (it never writes
  // memory itself — the agent persists it via hub_record_memory_offload_candidate).
  durableMemoryCandidate?: MemoryOffloadCandidate;
  // P5.R3: on an allowed PreToolUse, a file/tool-keyed recall of relevant prior decisions —
  // advisory context the surface renders as a "relevant prior decisions" block. NON-hashed:
  // it never enters the hook receipt's hashed input, so the receipt hash stays stable.
  proactiveRecall?: RetrievalItem[];
  skillHints?: Array<{
    name: string;
    loadPath: string;
    // Mirrors ContextFrameV1.untrustedEvidence[].why — includes "retrieval-match" for hints selected
    // purely on the semantic retrieval signal (see context/skill-hints.ts whyForScore).
    why: "trigger-match" | "intent-match" | "goal-boost" | "retrieval-match";
  }>;
  skillOutcomeSummary?: {
    applied: Array<{
      slug: string;
      skillId: UUID;
      skillName: string;
      outcome: "helped" | "neutral" | "misled" | "stale";
      note?: string;
    }>;
    ignored: Array<{
      slug: string;
      note: string;
    }>;
    records: SkillUsageRecord[];
    events: SkillOutcomeEvent[];
    attributionEvents: SkillAttributionEvent[];
    observations?: SkillForgeObservation[];
  };
  // DEC0924-C-NEW-2: the evidence an observed Stop/PreCompact closeout writes when no verdict was
  // supplied — at most one `application` (work followed an observed load) and one verdict-free
  // `verified_outcome` row per (session, actor, skill), every row labeled `evidenceKind: "observed"`.
  // Never a rating: no `skill_outcome_events` row and no usage-counter bump ride here. Persisted by
  // the shared closeout spine together with the closeout receipt.
  observedSkillEvidence?: SkillAttributionEvent[];
  // LOAD-REGRESSION-0925 F2: set only when the closeout ran against a lagging store's session
  // overlay. The persist spine writes `observedSkillEvidence` from a lagging store only when this
  // says "complete"; see `session-closeout-overlay.ts`.
  observedSkillEvidenceCoverage?: "complete" | "incomplete";
  // skills.continuous-learning.v1 D7 (MCP closeout parity): a surface-neutral reminder stamped at
  // Stop when the agent LOADED skills this session but rated NONE — nudges it to submit outcomes so
  // the effectiveness loop has data. Transport picks the call form (CLI flag vs MCP param). Both the
  // CLI hook-stop response and the MCP hub_hook_event Stop response carry it via the shared spine.
  // autoskill-0912: `howTo` is now the observed-closeout report plus one correction verb, and
  // `lines` is that same text pre-split so a host renderer never re-parses it.
  skillOutcomesReminder?: {
    loadedSkills: string[];
    howTo: string;
    lines?: string[];
  };
  // skills.continuous-learning.v1 D7: the opportunistic Skill Forge aggregation the shared closeout
  // spine (persistHookEvaluationOnHostStore) runs at Stop when enough scoped observations are newer
  // than the newest cluster. Both the CLI and MCP surfaces carry this result; a triggered pass also
  // emits durable, idempotent cross-actor shared-skill recommendations.
  opportunisticSkillForgeAggregation?: {
    triggered: boolean;
    reason?: string;
    observationCount: number;
    threshold?: number;
    persisted?: number;
    crossActorRecommendations?: number;
    newestObservationAt?: string;
    newestClusterAt?: string;
    previousNewestClusterAt?: string;
    degraded?: boolean;
    error?: string;
  };
  // Serai Coach: on a Stop/PreCompact closeout where Skill Forge stays quiet, the highest
  // expected-value coach suggestion for this scope (under-used capability / repeated workflow
  // worth forging). Advisory and NON-hashed — verdict stays null; the agent decides and acts.
  coachSuggestion?: CoachSuggestion;
  // P3.R5: SubagentStart/SubagentStop produce a pure descriptor of the war-room live
  // item the surface handler should materialize. The evaluator stays pure (it runs
  // over a HubDataset snapshot, not a mutable store), so it never emits the event
  // itself — the MCP/CLI hook handler calls emitWarRoomEvent from this descriptor.
  warRoomLiveItemDescriptor?: {
    kind: "subagent";
    status: WorkflowLiveStatus;
    title: string;
    fanOutGroupId?: UUID;
    subagentSessionId?: UUID;
    safeSummary: Record<string, unknown>;
  };
}
export interface PolicyDecisionEvent extends ScopedResource {
  id: UUID;
  actorId?: UUID;
  sessionId?: UUID;
  bundleKey: string;
  bundleVersion: string;
  decision: "allow" | "block" | "needs_approval";
  resourceKind: "Tool" | "Memory" | "Skill" | "Receipt" | "ContextSource" | "Document";
  resourceId: string;
  actionFamily: string;
  riskLevel?: RiskLevel;
  matchedPolicyIds: string[];
  slicedPolicyIds: string[];
  evaluationMs: number;
  inputHash?: string;
  createdAt: string;
  expiresAt: string;
  metadata?: Record<string, unknown>;
}
/**
 * A per-record data-encryption key (DEK) wrapped (encrypted) by an out-of-band master KEK.
 * Only the wrapped form is ever persisted; a database dump that contains this object cannot
 * derive the plaintext DEK without the master KEK, which lives outside the database (env/KMS).
 */
export interface WrappedKeyMaterial {
  /** Base64 AES-256-GCM ciphertext of the 32-byte data key. */
  ciphertext: string;
  /** Base64 12-byte nonce used to wrap the data key. */
  nonce: string;
  /** Base64 GCM auth tag binding the wrap (AAD binds the owning key record id). */
  authTag: string;
  /** First 16 hex chars of sha256(masterKek) — identifies which master key wrapped this DEK. */
  kekFingerprint: string;
}
export interface KeyRecord extends ScopedResource {
  id: UUID;
  keyScope: EncryptionKeyScope;
  provider: EncryptionProvider;
  keyRef: string;
  /**
   * Present only for the `env-master-kek` provider: the per-record DEK in wrapped form.
   * Withheld from agents (see `redactKeyRecordForAgent`) and never holds plaintext key bytes.
   */
  wrappedKeyMaterial?: WrappedKeyMaterial;
  algorithm: "aes-256-gcm";
  status: EncryptionStatus;
  version: number;
  createdAt: string;
  rotatedAt?: string;
}
export interface EncryptedPayload extends ScopedResource {
  id: UUID;
  resourceType: string;
  resourceId?: UUID;
  sensitivity: SensitivityLevel;
  keyId: UUID;
  algorithm: "aes-256-gcm";
  nonce: string;
  ciphertext: string;
  authTag: string;
  aad: Record<string, unknown>;
  contentHash: string;
  createdAt: string;
  /** Creation-time lifecycle boundary. Undefined only for explicitly retained source truth. */
  expiresAt?: string;
}
export interface ResourceVersionRecord extends ScopedResource {
  id: UUID;
  resourceKind: VersionedResourceKind;
  resourceId: UUID;
  resourceName: string;
  version: number;
  operation: ResourceVersionOperation;
  status: ResourceVersionStatus;
  actorId?: UUID;
  parentVersionId?: UUID;
  sourceReceiptIds: UUID[];
  contentHash: string;
  previousContentHash?: string;
  snapshot: Record<string, unknown>;
  changeSummary: string;
  createdAt: string;
}
export interface FeatureCheckpoint extends ScopedResource {
  id: UUID;
  name: string;
  description?: string;
  actorId?: UUID;
  status: CheckpointStatus;
  resourceKinds: VersionedResourceKind[];
  versionIds: UUID[];
  sourceReceiptIds: UUID[];
  checkpointHash: string;
  previousCheckpointHash?: string;
  createdAt: string;
}
export interface AgentHandoff extends ScopedResource {
  id: UUID;
  ownerId: UUID;
  sourceActorId: UUID;
  sourceSurface: AgentSurface;
  targetActorId?: UUID;
  targetSurface?: AgentSurface;
  task: string;
  summary: string;
  receiptIds: UUID[];
  memoryIds: UUID[];
  fileRefs: string[];
  pendingApprovalIds: UUID[];
  skillIds: UUID[];
  blockers: string[];
  contextSnapshotId?: UUID;
  expiresAt?: string;
  status: "open" | "loaded" | "expired";
  handoffHash: string;
  createdAt: string;
  loadedAt?: string;
  loadedByActorId?: UUID;
  metadata?: Record<string, unknown>;
}
export interface FeatureCheckpointSummary {
  id: UUID;
  name: string;
  status: CheckpointStatus;
  versionCount: number;
  resourceKinds: VersionedResourceKind[];
  createdAt: string;
  checkpointHash: string;
  previousCheckpointHash?: string;
}
export interface VersionLedgerSummary {
  latestVersions: ResourceVersionRecord[];
  checkpoints: FeatureCheckpointSummary[];
  policy: {
    appendOnly: boolean;
    rollbackCreatesNewVersion: boolean;
    receiptsRequired: boolean;
    destructiveRollbackRequiresApproval: boolean;
    maxContextVersions: number;
  };
}
export interface RollbackPlanAction {
  resourceKind: VersionedResourceKind;
  resourceId: UUID;
  resourceName: string;
  fromVersionId?: UUID;
  fromVersion?: number;
  toVersionId: UUID;
  toVersion: number;
  action: "restore" | "recreate" | "no-op";
  reason: string;
}
export interface CheckpointRollbackPlan {
  checkpoint: FeatureCheckpoint;
  actions: RollbackPlanAction[];
  requiresApproval: boolean;
  riskLevel: RiskLevel;
  safety: {
    reversible: boolean;
    deletesCurrentState: false;
    createsRestoreVersions: true;
    secretsBoundary: "snapshot-metadata-only";
  };
}
export interface AgentVisibleEncryptedPayload {
  id: UUID;
  resourceType: string;
  resourceId?: UUID;
  sensitivity: SensitivityLevel;
  keyId: UUID;
  algorithm: "aes-256-gcm";
  contentHash: string;
  createdAt: string;
  expiresAt?: string;
  note: string;
}
export interface AgentVisibleKeyRecord {
  id: UUID;
  scope: ResourceScope;
  projectId?: UUID;
  keyScope: EncryptionKeyScope;
  provider: EncryptionProvider;
  algorithm: "aes-256-gcm";
  status: EncryptionStatus;
  version: number;
  createdAt: string;
  note: string;
}
export interface EncryptionPosture {
  workspaceId: UUID;
  projectId?: UUID;
  activeKeys: AgentVisibleKeyRecord[];
  encryptedPayloads: AgentVisibleEncryptedPayload[];
  policy: {
    defaultSensitiveAtRest: boolean;
    agentReceivesKeys: false;
    credentialStorage: "vault-reference-only";
    plaintextExposure: "scoped-excerpts-only";
  };
}

// A named group of seats for `seat-crew` sharing. Distinct from SeatProfile
// (which is the human persona bound to an agent); a crew groups human seats so a
// resource can be shared with a defined subset of the workspace.
export interface ResourceCrew extends ScopedResource {
  id: UUID;
  name: string;
  slug: string;
  description?: string;
  createdBy: UUID;
  createdAt: string;
  updatedAt?: string;
}
export interface ResourceCrewMember {
  id: UUID;
  workspaceId: UUID;
  crewId: UUID;
  ownerId: UUID;
  memberId?: UUID;
  role?: SeatRole;
  addedBy: UUID;
  createdAt: string;
}

// The audience binding for a resource (persisted as a resource_scope_bindings row).
// When absent, readers fall back to the legacy `scope` via dual-read.
export interface ResourceMarking {
  id: UUID;
  workspaceId: UUID;
  resourceKind: ShareableResourceKind;
  resourceId: UUID;
  audience: ResourceAudience;
  maxAudience?: ResourceAudience;
  seatOwnerId?: UUID;
  crewId?: UUID;
  projectId?: UUID;
  createdBy?: UUID;
  createdAt: string;
  updatedAt: string;
}
// How far `HubDataset.resourceMarkings` can be trusted to prove a resource is UNMARKED, per
// workspace. Dual-read turns an absent marking into the resource's scope audience, which is wider
// than any seat-scoped marking, so an absence only counts as "unmarked" when the snapshot can vouch
// for it. A windowed backend (Supabase) writes one row per hydrated workspace:
// - `complete`: every marking of the workspace was loaded; absence is proof.
// - `truncated`: markings were loaded newest-first and stopped at REFRESH_MARKING_CEILING; a marking
//   created at or before `oldestLoadedAt` may be missing, so absence is proof only for a resource
//   created after that instant.
// - `unavailable`: the markings read failed, or a refresh read no markings, before this snapshot
//   ever loaded the workspace's markings; no absence is proof.
// The Supabase refresh writes a row for every workspace it hydrates. No row for a workspace means
// the backend holds its markings whole (in-memory, JSONL, SQLite). Catalog and connection kinds are
// exempt from the fallback (AUDIENCE_EVIDENCE_EXEMPT_KINDS in sharing/audience.ts).
export type ResourceMarkingHorizonState = "complete" | "truncated" | "unavailable";
export interface ResourceMarkingHorizon {
  workspaceId: UUID;
  state: ResourceMarkingHorizonState;
  /** `truncated` only: created_at of the oldest marking the snapshot holds. */
  oldestLoadedAt?: string;
}
export interface ResourceShareGrant {
  id: UUID;
  workspaceId: UUID;
  resourceKind: ShareableResourceKind;
  resourceId: UUID;
  granteeWorkspaceId: UUID;
  granteeOwnerId?: UUID;
  permission: SharePermission;
  status: ResourceShareGrantStatus;
  grantedBy: UUID;
  grantedAt: string;
  expiresAt: string;
  revokedAt?: string;
  revokedBy?: UUID;
  sourceReceiptIds: UUID[];
  metadata?: Record<string, unknown>;
}
export interface ResourcePromotion {
  id: UUID;
  workspaceId: UUID;
  resourceKind: ShareableResourceKind;
  resourceId: UUID;
  fromAudience: ResourceAudience;
  toAudience: ResourceAudience;
  status: ResourcePromotionStatus;
  policyDecision: "allow" | "block" | "needs_approval";
  requestedBy: UUID;
  decidedBy?: UUID;
  approvalId?: UUID;
  receiptId?: UUID;
  projectId?: UUID;
  crewId?: UUID;
  reason?: string;
  createdAt: string;
  decidedAt?: string;
}

// Evidence-first skill de-dup attribution. Many-to-many: the same canonical skill
// can have multiple contributors and a variant lineage; nothing is silently overwritten.
export interface ResourceContributor {
  id: UUID;
  workspaceId: UUID;
  resourceKind: ShareableResourceKind;
  resourceId: UUID;
  canonicalKey: string;
  contributorOwnerId: UUID;
  contributorActorId?: UUID;
  contentHash: string;
  parentVersionId?: UUID;
  contributionKind: ResourceContributionKind;
  sourceReceiptIds: UUID[];
  createdAt: string;
}

// Audience-aware evolution of ScopedResource. Legacy `scope` is retained for dual-read.
export interface ScopedResourceV2 {
  workspaceId: UUID;
  audience: ResourceAudience;
  projectId?: UUID;
  seatOwnerId?: UUID;
  crewId?: UUID;
  scope: ResourceScope;
}

// War room (Batch 6 / B4). A Postgres-backed live projection streamed through
// Supabase Realtime private Broadcast. `war_room_events` is append-only and carries
// only the safe envelope; raw input/output lives behind `payloadRef` and is expanded
// per-viewer (same-seat or explicit raw-io grant) — never inside the broadcast.
export type WarRoomEventType =
  | "agent_presence_changed"
  | "workflow_state_changed"
  | "tool_call_started"
  | "tool_call_finished"
  | "approval_requested"
  | "approval_decided"
  | "handoff_offered"
  | "receipt_committed"
  | "agent_liveness_escalated"
  | "coach_suggestion_offered"
  | "coach_suggestion_accepted"
  | "coach_suggestion_dismissed"
  | "delegation_question_asked"
  | "delegation_question_answered"
  | "delegation_guidance_issued"
  | "delegation_progress_noted";
export type WorkflowLiveKind = "session" | "tool_call" | "approval" | "handoff" | "checkpoint" | "subagent";
export type WorkflowLiveStatus =
  | "open"
  | "running"
  | "waiting_approval"
  | "blocked"
  | "succeeded"
  | "failed"
  | "cancelled"
  | "stale"
  | "archived";

// The UI connection state for the realtime war room view.
export type WarRoomConnectionState = "live" | "catching-up" | "delayed";
export type WarRoomExecutionLogLane = "timeline" | "execution" | "debug";
export type WarRoomExecutionLogLevel = "debug" | "info" | "warn" | "error";
export interface WorkflowLiveItem {
  id: UUID;
  workspaceId: UUID;
  projectId: UUID;
  sessionId?: UUID;
  actorId?: UUID;
  seatOwnerId?: UUID;
  seatProfileId?: UUID;
  surface: AgentSurface;
  kind: WorkflowLiveKind;
  status: WorkflowLiveStatus;
  title: string;
  risk?: RiskLevel;
  sensitivity: SensitivityLevel;
  safeSummary: Record<string, unknown>;
  toolInvocationAttemptId?: UUID;
  approvalId?: UUID;
  receiptId?: UUID;
  handoffId?: UUID;
  // Fleet linkage (P3.R5): subagent live items key into a fan-out lane so the war
  // room can group a parent's children under one fanOutGroupId.
  fanOutGroupId?: UUID;
  payloadRef?: UUID;
  startedAt: string;
  updatedAt: string;
  lastProgressAt?: string;
  expiresLiveAt: string;
  archivedAt?: string;
}
export interface WarRoomExecutionLog {
  id: UUID;
  eventId: UUID;
  sequence: number;
  workspaceId: UUID;
  projectId: UUID;
  sessionId?: UUID;
  actorId?: UUID;
  seatOwnerId?: UUID;
  surface: AgentSurface;
  lane: WarRoomExecutionLogLane;
  level: WarRoomExecutionLogLevel;
  eventType: WarRoomEventType;
  liveItemId?: UUID;
  risk?: RiskLevel;
  sensitivity: SensitivityLevel;
  message: string;
  safePayload: Record<string, unknown>;
  occurredAt: string;
}
export interface WarRoomEvent {
  id: UUID;
  sequence: number;
  workspaceId: UUID;
  projectId: UUID;
  sessionId?: UUID;
  actorId?: UUID;
  seatOwnerId?: UUID;
  seatProfileId?: UUID;
  surface: AgentSurface;
  eventType: WarRoomEventType;
  liveItemId?: UUID;
  risk?: RiskLevel;
  sensitivity: SensitivityLevel;
  safeTitle: string;
  safePayload: Record<string, unknown>;
  payloadRef?: UUID;
  approvalId?: UUID;
  receiptId?: UUID;
  handoffId?: UUID;
  idempotencyKey?: string;
  occurredAt: string;
  archivedAt?: string;
}

// Per-viewer view of a war room event. `input`/`output` are populated only when the
// viewer is the owning seat or holds an active raw-io grant; cross-seat viewers see
// the safe envelope alone.
export interface WarRoomEventView extends WarRoomEvent {
  redacted: boolean;
  input?: unknown;
  output?: unknown;
}
export interface WarRoomSnapshot {
  generatedAt: string;
  workspaceId: UUID;
  projectId: UUID;
  liveItems: WorkflowLiveItem[];
  events: WarRoomEvent[];
  executionLogs: WarRoomExecutionLog[];
  latestSequence: number;
  sinceSequence?: number;
  window: {
    liveWindowMinutes: number;
    staleAfterMinutes: number;
    maxEvents: number;
  };
  truncated: boolean;
}

// ---------------------------------------------------------------------------
// Unified governed mutation envelope (Logic Graph PRD, Batch 10 — LG3/LG4).
// Every governed change routed through applyGraphMutation produces the same three
// linked artifacts: one hash-chained receipt, one resource_version, one war-room event.
// ---------------------------------------------------------------------------
export type GraphMutationType =
  | "register_mcp_connection"
  | "enable_connector"
  | "install_extension"
  | "bind_extension_tool"
  | "activate_session_extension"
  | "register_context_source"
  | "add_skill"
  | "bind_agent_to_seat"
  | "revoke_agent_registration"
  | "request_approval"
  | "decide_approval"
  | "upsert_policy_rule"
  | "grant_resource_share"
  | "promote_resource"
  | "create_goal"
  | "update_goal"
  | "link_resource_to_goal"
  | "unlink_resource_from_goal"
  | "advance_setup_step"
  | "save_layout"
  | "enqueue_task" // NEW — non-coder intake valve (Gap 1)
  | "start_run"; // NEW — non-coder intake valve (Gap 1)
export interface GraphMutationInput {
  workspaceId: UUID;
  projectId: UUID;
  actorId: UUID;
  mutationType: GraphMutationType;
  // The governed object the gesture targets (for concurrency + version lineage).
  target?: { kind?: VersionedResourceKind; id?: UUID; name?: string };
  params: Record<string, unknown>;
  // Optimistic concurrency: the version the client believes is current. A stale value
  // is rejected before any write (Batch 11 maps the rejection to HTTP 409).
  parentVersionId?: UUID;
  idempotencyKey?: string;
  now?: string;
}
export interface GraphMutationResult {
  mutationType: GraphMutationType;
  // True when the idempotency key matched a prior mutation and nothing new was written.
  idempotent: boolean;
  // False + reason when the dispatched mutator denied the change (receipt only, no
  // version/event because governed state did not change).
  applied: boolean;
  decisionReason?: string;
  receipt: ToolCallReceipt;
  version?: ResourceVersionRecord;
  warRoomEvent?: WarRoomEvent;
  resourceKind?: VersionedResourceKind;
  resourceId?: UUID;
}
