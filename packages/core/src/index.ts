export * from "./approvals.js";
export * from "./approval-display.js";
export * from "./access.js";
export * from "./acp.js";
export * from "./agent-first.js";
export * from "./agent-connectivity.js";
export * from "./agent-heartbeats.js";
export * from "./actors.js";
export * from "./agent-enrollment.js";
export * from "./agent-templates.js";
export * from "./sdk-evolution.js";
export * from "./bench-trace/index.js";
export * from "./emission/index.js";
export * from "./compaction-artifacts.js";
export * from "./composio.js";
export * from "./context.js";
export * from "./context-sources.js";
export * from "./glob-match.js";
export * from "./contracts/index.js";
export * from "./crew.js";
export * from "./delegation.js";
export * from "./delegation-messages.js";
export * from "./delegation-watch.js";
export * from "./diagnostics.js";
export * from "./run-recovery.js";
export * from "./diagnostics-redaction.js";
export * from "./roi.js";
export * from "./governance-eligibility.js";
export * from "./documents.js";
// The slim hook reaches the documents barrel; the optional vector engine belongs only on
// the full public entrypoint. SQLite loads its runtime binding explicitly when configured.
export {
  LocalDocumentIndex,
  LOCAL_DOCUMENT_INDEX_BATCH_LIMIT,
  localDocumentEmbeddingSpaceId,
  type LocalDocumentEmbeddingSpace,
  type LocalDocumentQueryEmbedding,
  type LocalDocumentEmbedding,
  type LocalDocumentIndexOptions,
  type LocalDocumentIndexSearchOptions,
  type LocalDocumentIndexCandidate,
  type LocalDocumentIndexSearchResult,
  type LocalDocumentIndexPruneInput,
  type LocalDocumentIndexPruneResult
} from "./documents/local-index.js";
export * from "./document-graph.js";
export * from "./encryption.js";
export * from "./embedding.js";
export * from "./embedding-query-cache.js";
export * from "./enrichment.js";
export * from "./enrichment-request-validation.js";
export * from "./extensions.js";
// The MCP-connection half of the extensions subsystem. Named re-exports (not `export *`) keep the
// public API exactly the set extensions.ts exported before the split; the cross-module helpers the
// split had to export stay internal.
export {
  currentMcpConnectionAdapter,
  mcpConnectionIsOpenable,
  McpCredentialRefError,
  registerMcpConnectionAdapter,
  resolveMcpCredentialRef,
  type McpConnectionAdapter,
  type McpConnectionAdapterInput,
  type McpCredentialRefFailureKind,
  type McpDiscoveredTool,
  type McpToolAnnotations
} from "./extensions/mcp-connections.js";
export {
  MCP_RISK_PIN_REASON_MAX_LENGTH,
  MCP_RISK_PIN_REASON_MIN_LENGTH,
  readMcpToolRiskPin,
  resolveMcpPassthroughToolOnStore,
  syncMcpConnectionToolsOnStore,
  type McpPassthroughToolResolution,
  type McpToolDrift,
  type McpToolRiskPin,
  type McpToolSyncResult
} from "./extensions/mcp-tool-sync.js";
export {
  clearMcpToolRiskPinOnStore,
  pinMcpToolRiskOnStore,
  type McpToolRiskPinResult
} from "./extensions/mcp-risk-pin.js";
export * from "./exa.js";
export * from "./datasets.js";
export * from "./public-operation-contracts.js";
export * from "./facts.js";
export * from "./fixtures.js";
export * from "./tool-catalog-reconcile.js";
export * from "./fleet.js";
export * from "./fleet-supervisor.js";
export * from "./fleet-lanes.js";
export * from "./flywheel-maintenance.js";
export * from "./flywheel-policy.js";
export * from "./style-contracts.js";
export * from "./fleet-conductor/index.js";
export * from "./frontmatter.js";
export * from "./iso-instant.js";
export * from "./graph.js";
export * from "./graph-layout.js";
export * from "./graph-mutations.js";
// The reserved-slug rung every skill-row door shares (`hub add-skill` on the CLI reaches
// `addAgentSkill` directly, so it needs the same refusal and the same blocked receipt).
export {
  appendAddSkillRefusalReceipt,
  reservedAddSkillSlugRefusal,
  type AddSkillRefusal
} from "./graph-mutations/handlers-intake.js";
export * from "./goals.js";
export * from "./operations.js";
export * from "./host-integration.js";
export * from "./skill-hint-delivery.js";
export * from "./session-bootstrap.js";
export * from "./hub-health.js";
export * from "./coach.js";
export * from "./coach-suppression.js";
export * from "./scratchpad.js";
export * from "./latency/index.js";
export * from "./setup-progress.js";
export * from "./handoff.js";
export * from "./harness.js";
export * from "./harness-profile-modes.js";
export * from "./harness-enforcement.js";
export * from "./harness-run.js";
export * from "./hub-token.js";
export * from "./mem0.js";
export * from "./mem0-host.js";
export * from "./mem0-live-search.js";
export * from "./mem0-detect.js";
export * from "./memory.js";
export * from "./members.js";
export * from "./mcp-config.js";
export * from "./modes.js";
export * from "./obsidian-links.js";
export * from "./okf.js";
export * from "./owner-api-keys.js";
export * from "./owner-elevation.js";
export * from "./owner-operations.js";
export * from "./policy.js";
export * from "./policy-authoring.js";
export * from "./policy-cedar.js";
export * from "./policy-timeline.js";
export * from "./receipt.js";
export * from "./recency.js";
export * from "./registry/index.js";
export * from "./recipes.js";
export * from "./task-dependencies.js";
export * from "./retrieval.js";
export {
  buildRetrievalNegativeFeedbackIndex,
  negativeRetrievalSignalsFromEnrichment,
  retrievalNegativeFeedbackPenalty,
  RETRIEVAL_NEGATIVE_FEEDBACK_MAX_PENALTY,
  type RetrievalNegativeFeedbackAggregate,
  type RetrievalNegativeFeedbackCounters,
  type RetrievalNegativeFeedbackIndex,
  type RetrievalNegativeFeedbackOutcome,
  type RetrievalNegativeFeedbackSignal
} from "./retrieval/usage.js";
export * from "./run-events.js";
export * from "./schema-v2.js";
export * from "./scheduler.js";
export * from "./scheduler-runners.js";
export * from "./seat-templates.js";
export * from "./self-service.js";
export * from "./session-intent.js";
export * from "./secrets.js";
export * from "./sharing.js";
export * from "./skill-forge.js";
// autoskill-0912 §13 N23: the lesson-layer contract is exported from the PACKAGE barrel, not from
// `skill-forge/index.ts`. `host-integration.ts` imports the forge barrel and sits on the slim
// `@serai/core/hook` closure, which is at its pinned module ceiling
// (`apps/cli/test/hook-import-graph.test.ts`) — a re-export there put this module on every governed
// tool call's eager graph. This barrel is never on that closure by construction.
export * from "./skill-forge/lesson-layer.js";
export * from "./skill-activation-policy.js";
export * from "./skill-forge-aggregation.js";
export * from "./skill-attention.js";
export * from "./skill-doctor.js";
export * from "./skill-adoption.js";
export * from "./skill-closeout-enforcement.js";
export * from "./session-closeout-overlay.js";
export * from "./skill-gardener.js";
export * from "./skill-evidence-projection.js";
export * from "./skill-attribution.js";
export * from "./skill-resolution.js";
export * from "./skill-search.js";
export * from "./skill-promotion-policy.js";
// skills.continuous-learning.v1 D7: reflectOnSkillForgeCloseout is consumed by the MCP hub_hook_event
// closeout for reflection-lane parity with the CLI. harness.ts already pulls this module into the CLI
// bundle graph (it imports skillReflectionLaneToolBlockReason), and the CLI loads the closeout handler
// via its own external dynamic import, so this re-export stays tree-shaken out of the CLI bundle.
export * from "./skill-reflection.js";
export * from "./skill-trust.js";
// The one composed body-write path (`hub skill save` / `hub_skill_save`): gate, hub revision,
// stamped file, ledger row. Exported so the CLI and the MCP tool compose it identically.
export * from "./skill-save.js";
// adr-skill-body-ledger-v0: skill body history is the version ledger — one recorder for every body
// writer, and the approval-bound single-step rollback over it.
export * from "./skill-body-versions.js";
export * from "./skill-body-rollback.js";
export * from "./skill-package-v1.js";
export * from "./skills.js";
export * from "./skills-merge.js";
export * from "./skills-manifest.js";
export * from "./skill-pull.js";
export * from "./skill-sync.js";
// `hub import` onboards existing on-disk skills and MCP servers.
export * from "./skill-markdown.js";
export * from "./skill-telemetry-scope.js";
export * from "./codex-config.js";
export * from "./import-normalize.js";
export * from "./soul.js";
export * from "./store.js";
export * from "./supabase-store.js";
export * from "./supabase/embedding-backfill.js";
export * from "./supabase/facet-freshness.js";
export * from "./supabase/hydration-flight.js";
export * from "./supabase/natural-key-policy.js";
export * from "./supabase/schema-capabilities.js";
export { ResourceVersionCapabilityError } from "./store/schema-compatibility.js";
export {
  RESOURCE_VERSION_CAS_SQLSTATE,
  ResourceVersionConflictError
} from "./supabase/repositories/versioning.js";
export * from "./chunker.js";
export * from "./starter-content.js";
export * from "./testing-stage.js";
export * from "./tokenizer.js";
export * from "./tool-executors.js";
export {
  isHostOnlyConnectorTool,
  isHostOnlyReadConnectorTool,
  SHELL_EQUIVALENT_TOOL_KEYS,
  shellEquivalentToolKey,
  parseShellCommand,
  shellBasename,
  resolvedGitSubcommandIndex,
  shellCommandInspectsGitHistory,
  toolCallInspectsGitHistory,
  DB_QUERY_SCRIPT_RELATIVE_PATH,
  DB_QUERY_SCRIPT_SHA256,
  shellClauseNextCwd,
  repoRootForBacklogAppendScript,
  resetDbQueryScriptTrustCacheForTest,
  shellClauseIsConfidentReadOnly,
  redactInspectionEvidence,
  inspectToolInvocation,
  createUnavailableInspectionTrace,
  inspectionPolicyContext,
  inspectionMetadata,
  type ToolInspectorKind,
  type ToolInspectionOptions,
  type ToolInspectionInput,
  type ParsedShellClause,
  type ParsedShellCommand,
  type ShellEquivalentToolKey,
  type ConfidentReadOnlyClauseOptions
} from "./tool-inspectors.js";
export * from "./tool-router.js";
export * from "./tool-router/host-command-execution.js";
export * from "./transport-tickets.js";
export * from "./host-commands.js";
export * from "./host-command-runtime.js";
export * from "./trust-presets.js";
export * from "./tuning/index.js";
// Offline tuning-intervention/alias helpers (bench, tuning CLI). Exported here, NOT from the tuning
// barrel: ~20 hook-path modules import that barrel for `knobNumber`, so anything re-exported from it
// enters the slim hook entrypoint's eager import closure (CORE_MODULE_CEILING).
export * from "./tuning/intervention.js";
export { SKILL_ADVERTISEMENT_MODES, type SkillAdvertisementMode } from "./tuning/knobs/hints.js";
export * from "./types.js";
export type { McpLaunchBuildContract } from "./types/mcp-launch.js";
export * from "./triggers.js";
export * from "./vault-export.js";
export * from "./vault-reconcile.js";
export * from "./versioning.js";
export * from "./war-room.js";
export * from "./workflow-runs.js";
export * from "./workflow-lease.js";
export * from "./context-stats.js";
export * from "./context/exposure.js";
export * from "./capability-cards/types.js";
export * from "./capability-cards/registry.js";
export * from "./capability-cards/usage.js";
export * from "./capability-cards/moments.js";
export * from "./capability-cards/adoption.js";
export * from "./worklog.js";
export * from "./capability-outcomes.js";
export * from "./metric-snapshots.js";
export * from "./janitor.js";
export * from "./data-lifecycle/policy.js";
export {
  dataLifecycleRegistry,
  inspectDataLifecycleRegistry,
  assertLifecycleIntegrityRepairsAreDeclared,
  lifecycleIntegrityRepairForRegistryId,
  lifecycleLocalArtifactFamilies,
  type LifecycleIntegrityRepair,
  type LifecycleRegistryEntry,
  type LifecycleScope
} from "./data-lifecycle/registry.js";
export * from "./data-lifecycle/orphan-task-receipts.js";
export * from "./data-lifecycle/bench-span-retention.js";
export * from "./data-lifecycle/plan.js";
export * from "./data-lifecycle/local-cache.js";
export * from "./data-lifecycle/compaction.js";
export * from "./data-lifecycle/cold-tier.js";
export * from "./data-lifecycle/health.js";
export * from "./data-lifecycle/cold-evidence.js";
export * from "./data-lifecycle/compaction-economics.js";
export * from "./join-invitations.js";
export * from "./point-operations.js";
export * from "./proxy-tools.js";
export * from "./attention.js";
export * from "./ops-status.js";
export type { SupabaseRefreshInput } from "./supabase/refresh-config.js";
export { shouldRefreshSection, withResourceAudienceForGatedSections } from "./supabase/refresh-config.js";
// Non-destructive merge for a run-scoped run_events read. Exported so callers
// that model or replay partial refresh use the real semantics, never a
// re-implementation that silently reverts to replace.
export {
  applyPreparedHubRefresh,
  mergeRunEventsById,
  prepareHubDatasetRefresh
} from "./supabase/refresh.js";
export type { PreparedHubRefresh } from "./supabase/refresh.js";
export * from "./error-envelope.js";
export * from "./public-failure.js";
export * from "./store/sqlite-backup.js";
export * from "./store/sqlite-diagnostics.js";
export * from "./store/sqlite-recovery.js";
export * from "./store/sqlite-backup-policy.js";
export {
  summarizeFailureSearchOutboxDeadLetters,
  summarizeFailureSearchOutboxQuarantine
} from "./store/mirror-failure-search-outbox.js";
export * from "./tools/tool-search.js";

export * from "./verification/challenges.js";
export * from "./verification/input-manifest.js";
export * from "./verification/proof.js";
export * from "./delegation-question-packs.js";

export * from "./store/supabase-sqlite-import.js";
export * from "./store/local-authority.js";
