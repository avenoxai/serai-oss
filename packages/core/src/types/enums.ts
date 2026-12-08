import type { ResourceShareGrant } from "./runtime-state.js";

export type UUID = string;
export type AgentSurface =
  | "mcp"
  | "cli"
  | "skill"
  | "web"
  | "codex"
  | "claude-code"
  | "chatgpt-desktop"
  | "claude-desktop"
  | "cursor"
  | "hermes"
  | "flowly"
  | "openclaw"
  | "claude-managed-agent";

// Batch 7 / ADR 0013: where a governed tool call physically executes. The hub keeps
// routing, approval consumption, and receipts regardless of backend; managed sandbox
// providers are wrapped as tool-router executor backends behind the same governance.
export type ToolExecutorBackend =
  | "direct"
  | "local-mcp"
  | "host-command"
  | "composio"
  | "cloudflare-sandbox"
  | "daytona"
  | "modal"
  | "vercel";

// P5.R7: honest capability manifest. Each executor backend reports whether it actually has a
// branch in executeGovernedTool (live), is gated behind a feature flag (flagged_off), or is
// declared-but-unwired (not_implemented) — derived from the SAME conditions the executor uses
// so the manifest can never drift from reality.
export type ExecutorBackendStatus = "live" | "flagged_off" | "not_implemented";
export type ExecutorBackendStatusMap = Record<ToolExecutorBackend, { status: ExecutorBackendStatus; featureFlag?: string }>;
export type ToolActivationStatus = "active" | "disabled" | "needs_credentials" | "degraded";
export type AgentRuntimeFamily = "coding-agent" | "desktop-agent" | "automation-runtime" | "ide-agent" | "generic-agent";
export type AgentConnectionMode = "cli" | "mcp" | "skill" | "webhook" | "hybrid";
export type AgentPresenceStatus = "online" | "idle" | "offline";
export type AgentCapability =
  | "context-read"
  | "tool-routing"
  | "receipt-write"
  | "memory-write"
  | "skill-forge"
  | "approval-request"
  | "heartbeat"
  | "webhook-events"
  | "task-origination"
  // Reviewed durable authority for cross-project operation inside one workspace. Missing
  // project/token claims never imply this capability.
  | "workspace-global";
export type RiskLevel = "read" | "write" | "external" | "destructive";
export type ApprovalStatus = "pending" | "approved" | "rejected" | "expired";
export type IntegrationProvider = "composio" | "mcp" | "native" | "manual";
export type ExtensionSourceType =
  | "native"
  | "composio"
  | "mcp-stdio"
  | "mcp-streamable-http"
  | "manual"
  | "acp";
export type AcpMcpServerTransport = "stdio" | "http";
export type AcpSessionStatus = "active" | "closed";
export type AcpProviderCapabilityKind =
  | "mcp-server"
  | "filesystem"
  | "terminal"
  | "model"
  | "custom";
export type ExtensionInstallStatus = "installed" | "disabled";
export type ExtensionReadinessStatus =
  | "ready"
  | "needs_credentials"
  | "disabled"
  | "degraded"
  | "policy_blocked"
  | "down";
// Credential-health-over-time for a connector (PRD operator-activation-loop E2).
// Distinct from the point-in-time ExtensionReadinessStatus: this answers "is the
// credential still good and recently confirmed?" so an operator sees a stale connector
// before a run fails. Computed lazily on read from persisted verification timestamps.
export type ConnectorVerificationStatus = "verified" | "stale" | "needs_credentials" | "failed";
export type ToolInspectionSeverity = "info" | "low" | "medium" | "high" | "critical";
export type ToolInspectionSignal = "allow" | "needs_approval" | "block";
export type CapabilityRecipeStatus = "draft" | "published" | "archived";
export type CapabilityRecipeVersionStatus = "draft" | "published";
export type AgentTemplateStatus = "draft" | "published" | "archived";
export type AgentTemplateVersionStatus = "draft" | "published";
export type AgentTemplateInstallStatus = "installing" | "installed" | "pending_activation" | "failed" | "uninstalled";
export type RecipeParamType = "string" | "number" | "boolean" | "select" | "file" | "json";
export type RecipeStepType = "context" | "tool" | "approval" | "handoff" | "manual";
export type RecipeReadinessStatus = "ready" | "needs_approval" | "blocked";
export type RecipeRunPlanStatus = "waiting_agent" | "waiting_approval" | "blocked";
export type WorkflowScheduleStatus = "active" | "paused" | "archived";
export type WorkflowScheduleTargetKind = "recipe" | "tool" | "workflow" | "gardener" | "operation" | "metric-snapshot" | "janitor";
export type WorkflowTaskKind = "delegation" | "scheduled-run" | "manual" | "triggered-run" | "operation-cycle";
// Operations Layer v1 (ADR adr-operations-layer-v1). Datasets = typed append-only observation
// store; Operations = named living binding + per-cycle ledger.
export type DatasetStatus = "active" | "archived";
export type DatasetIngestStatus = "pending" | "succeeded" | "failed";
export type DatasetRowSchemaType = "number" | "integer" | "string" | "boolean";
export type DatasetQueryOp = "eq" | "neq" | "in" | "gte" | "lte" | "gt" | "lt";
export type DatasetAggregateFn = "sum" | "avg" | "min" | "max" | "count";
export type OperationStatus = "draft" | "active" | "paused" | "archived";
export type OperationCycleStatus = "open" | "completed" | "abandoned";
export type OperationDatasetLinkRole = "read" | "write";
export type KpiDirection = "gte" | "lte";
export type KpiMeasurementSource = "computed" | "agent-reported" | "insufficient-data";
export type WorkflowTaskStatus =
  | "waiting_agent"
  | "waiting_approval"
  | "running"
  | "blocked"
  | "cancelled"
  | "succeeded"
  | "failed";
export type DelegationRecordStatus = "waiting_agent" | "waiting_approval" | "running" | "cancelled" | "succeeded" | "failed" | "blocked";
// Delegation bridge (ADR delegation-bridge.v1): mid-flight dialogue rows. Questions
// resolve to answered (peer) or expired (asker self-resolves to its proposed default
// on TTL); guidance resolves to acknowledged (assigned delegate only).
// "expired-unanswerable" is an expiry with no proposed default. New questions cannot reach it (a
// TTL requires a default), so only legacy rows do. The durable CHECK
// (delegation_messages_resolution_check) does not admit it yet: that needs an operator migration,
// and schema-contract.test.ts pins the gap until it lands.
export type DelegationMessageKind = "question" | "guidance";
export type DelegationMessageStatus = "pending" | "answered" | "acknowledged" | "expired";
export type DelegationMessageResolution = "answered" | "expired-with-default" | "acknowledged" | "expired-unanswerable";
export type LoadableSourceKind =
  | "recipe"
  | "skill"
  | "workflow-task"
  | "workflow-schedule"
  | "run"
  | "diagnostics"
  | "compaction-artifact";
export type CompactionArtifactKind = "run-summary" | "receipt-range" | "tool-output" | "chat-summary" | "retrieval-claim";
export type SkillStatus = "candidate" | "draft" | "testing" | "approved" | "active" | "deprecated" | "archived";
export type SkillOrigin = "human" | "agent" | "background-review" | "imported" | "gardener" | "hub-provided";
export type SoulStatus = "draft" | "active" | "disabled" | "archived";
export type SoulVisibility = "private" | "workspace" | "project";
export type SoulInjectionMode = "off" | "session-start" | "compaction" | "always";
export type SoulInjectionLifecycle = "session-start" | "compaction" | "manual";
export type SoulEventType = "created" | "updated" | "human-note" | "agent-reflection" | "compaction" | "imported";
export type SeatProfileStatus = "draft" | "active" | "archived";
export type SeatProfileVisibility = "private" | "workspace" | "project";
export type SeatProfileInjectionMode = "off" | "session-start" | "compaction" | "always";
export type SeatProfileEventType =
  | "created"
  | "updated"
  | "human-note"
  | "agent-reflection"
  | "imported"
  | "binding-changed";

// Seat templates ("positions"): owner-defined defaults a new seat inherits at
// onboarding — base role, risk ceiling, capability grants, default data-sharing
// audience, and tool allow/ask/deny defaults. `system` templates are built-in and
// available in every workspace without setup; `workspace` templates are owner-authored
// (and may shadow a system key to customise it).
export type SeatTemplateSource = "system" | "workspace";
export type SeatTemplateStatus = "active" | "archived";
export type AgentRegistrationStatus = "active" | "revoked" | "expired";

// Owner elevation ("sudo mode"): an explicit, owner-authorized grant that lets an agent
// perform account-owner-level operations (workspace/project lifecycle, member/seat/identity
// management) that are otherwise unreachable from agent surfaces. Off by default. Tiers are
// strictly inclusive — build ⊂ admin ⊂ root — with `root` = full sudo. A grant is persistent
// (on until revoked); per-action receipts always fire, and a small always-approve set still
// needs a per-action human tap even under `root`. Only the workspace owner may mint a grant
// (the auth.uid() boundary); an agent can never self-grant.
export type OwnerElevationTier = "build" | "admin" | "root";
export type OwnerElevationStatus = "active" | "revoked" | "expired";
export type OwnerElevationCapability =
  | "workspace.create"
  | "workspace.rename"
  | "workspace.delete"
  | "project.create"
  | "project.rename"
  | "project.delete"
  | "member.manage"
  | "seat.manage"
  | "agent.mint"
  | "connector.manage"
  | "policy.manage";
export type GoalStatus = "draft" | "active" | "archived";
export type GoalResourceLinkStatus = "active" | "archived";
export type GoalResourceLinkSource = "human" | "agent" | "imported";
export type GoalActivationSource = "argument" | "auto";
export type ContextStackLayerKind =
  | "workspace"
  | "project"
  | "seat-profile"
  | "soul"
  | "surface"
  | "task";
export type SkillSignalKind =
  | "receipt-threshold"
  | "tool-sequence"
  | "loaded-skill-used"
  | "existing-skill-gap"
  | "user-correction"
  | "workflow-correction"
  | "error-recovery"
  | "integration-pattern"
  | "repo-convention"
  | "explicit-human-request";
export type SkillForgeReviewMode = "off" | "passive" | "active";
export type SkillForgeAction =
  | "update-loaded-skill"
  | "update-existing-skill"
  | "add-support-file"
  | "create-umbrella-skill"
  | "record-no-skill"
  // skr-p0-0905 SKR-2: the lane COULD NOT rate skills (no session scope / no skills loaded /
  // harness cannot report). A plumbing condition, deliberately outside the verdict vocabulary:
  // only `record-no-skill` mints a `forge_action_events` row, so this value keeps an unratable
  // closeout out of the ledger and out of every no-skill count without a DB enum migration.
  | "closeout-unavailable";
export type ForgeActionEventKind = "create" | "update" | "merge" | "abandon" | "no-skill";
export type SkillForgeDedupBand = "duplicate" | "merge-candidate" | "new";
export type SkillForgeObservationEventName = "UserPromptSubmit" | "PostToolUse" | "Stop" | "PreCompact";
export type SkillForgeRecommendedAction =
  | "update-existing-skill"
  | "merge-into-umbrella"
  | "create-umbrella-skill"
  | "create-cross-actor-skill"
  | "record-no-skill";
export type SkillForgeFeedbackVerdict = "approved" | "rejected" | "rejected_duplicate" | "patched" | "ignored";
export type SkillSupportFileKind = "reference" | "template" | "script" | "asset";
export type AgentCreatedSkillLifecycle = "active" | "stale" | "archived" | "pinned";
export type ContextSourceType = "obsidian-vault" | "markdown-folder" | "git-repo" | "mcp-resource" | "manual-upload";
export type ResourceScope = "global" | "project";
export type SeatRole = "owner" | "admin" | "editor" | "operator" | "viewer";
export type MemberStatus = "invited" | "active" | "disabled";
export type PermissionLevel = "read" | "write" | "admin";

// Agent scratchpad: durable, internal-only notes an agent logs about friction or
// improvement ideas while it uses the hub (dogfood signal). `kind` classifies the note,
// `severity` grades issues/bugs, `status` drives operator triage.
export type ScratchpadNoteKind = "friction" | "bug" | "improvement" | "idea" | "praise";
export type ScratchpadNoteSeverity = "low" | "medium" | "high";
export type ScratchpadNoteStatus = "open" | "triaged" | "resolved" | "wontfix";

// Operator first-run activation wizard (PRD operator-activation-loop E3). A workspace's
// guided first run is a fixed 7-step ladder; each step's progress persists per workspace so
// the wizard can resume across a reload. `step_key` names the activation milestone; `status`
// tracks whether the operator has completed, skipped, or not yet reached it.
export type SetupStepKey =
  | "create_project"
  | "connect_agent"
  | "claim_seat"
  | "install_tool"
  | "first_invoke"
  | "first_approval"
  | "view_receipt";
export type SetupStepStatus = "pending" | "complete" | "skipped";

// Serai Coach. The hub deterministically detects teachable moments (under-used
// capabilities, repeated workflows worth forging) and emits advisory suggestions;
// the connected agent decides and acts (verdict stays null — hub proposes, agent
// reasons). A dismissal/suppression record is the durable training signal so a
// rejected suggestion is never regenerated. See docs ADR for the full design.
export type CoachSignalClass =
  | "skill-forge-cluster" // a repeated workflow worth forging into a skill
  | "checkpoint-unused" // destructive work without a safety checkpoint
  | "skill-match" // a strong right-time skill hint that has not been loaded
  | "capability-unused" // a relevant authored capability card whose domains have never been used
  | "capability-moment"; // event-keyed teaching tied to an existing guard or signal
export type CoachSuggestionTier = "live-signal" | "cluster-backed";
export type CoachSuggestionAction = "forge-skill" | "create-checkpoint" | "use-skill" | "adopt-capability";
// Status of a dismissal record. `dismissed`/`accepted` both permanently suppress
// re-surfacing the same suggestionKey; `snoozed` suppresses only until ttlExpiresAt.
export type CoachSuppressionStatus = "dismissed" | "accepted" | "snoozed";

// Multi-seat sharing (Batch 3 / B1). The 4-axis audience model layers over the
// legacy binary ResourceScope as an additive overlay. Cross-org access is NOT an
// audience — it is a ResourceShareGrant TTL overlay.
export type ResourceAudience = "seat-private" | "seat-crew" | "project-shared" | "workspace-shared";
export type SharingMode = "private" | "crew" | "project" | "workspace";
export type ShareableResourceKind =
  | "memory"
  | "skill"
  | "receipt"
  | "tool"
  | "context-source"
  | "document"
  | "fact"
  | "integration"
  | "mcp-connection";
export type SharePermission = "read" | "use" | "write" | "raw-io";
export type ResourceShareGrantStatus = "active" | "revoked" | "expired";
export type ReceiptVisibilityTier = "envelope" | "summary" | "raw-io";
export type ResourcePromotionStatus = "pending" | "approved" | "rejected" | "applied";
export type ResourceContributionKind = "author" | "variant" | "merge";
