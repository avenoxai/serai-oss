import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { createEmptyDataset } from "../src/store.js";

// The JSONL dogfood store journals every durable mutation as a StoreEvent and rebuilds
// the dataset by replay. That makes the StoreEvent union the FOURTH hand-maintained
// list-shape of the hub's collections (after the dataset initializer, the Supabase
// persistence fan-out pinned by schema-contract.test.ts, and REHOME_COLLECTIONS pinned
// by agent-enrollment-rehome-contract.test.ts). This suite closes the remaining
// agreement gap: a collection added to createEmptyDataset() without a JSONL journal
// event — or a journal event nobody bookkeeps — fails here instead of silently
// dropping writes on the dogfood backend.

const srcDir = resolve(dirname(fileURLToPath(import.meta.url)), "../src");

function parsedStoreEventTypes(): Set<string> {
  const source = readFileSync(resolve(srcDir, "store/jsonl-events.ts"), "utf8");
  const unionStart = source.indexOf("type StoreEvent =");
  expect(unionStart).toBeGreaterThan(-1);
  const types = new Set<string>();
  const pattern = /^\s*\|\s*\{ type: "([a-z0-9_]+)"/gm;
  for (const match of source.slice(unionStart).matchAll(pattern)) {
    types.add(match[1]!);
  }
  return types;
}

// One entry per dataset collection that is journaled by a dedicated append event.
const COLLECTION_TO_EVENT: Record<string, string> = {
  workspaces: "workspace",
  projects: "project",
  actors: "actor",
  agentHeartbeats: "agent_heartbeat",
  joinInvitations: "join_invitation_record",
  sessions: "session_state",
  actorScopeIntentStates: "actor_scope_intent_state",
  runs: "run",
  runEvents: "run_event",
  triggerRegistrations: "trigger_registration",
  inboundEvents: "inbound_event",
  mcpConnections: "mcp_connection",
  integrations: "integration_connection",
  extensionCatalog: "extension_catalog_entry",
  extensionInstalls: "extension_install",
  projectToolBindings: "project_tool_binding",
  sessionExtensionActivations: "session_extension_activation",
  contextSources: "context_source",
  documents: "document",
  documentRevisions: "document_revision",
  documentChunks: "document_chunk",
  documentIndexJobs: "document_index_job",
  tools: "tool",
  recipes: "recipe",
  recipeVersions: "recipe_version",
  recipeRunPlans: "recipe_run_plan",
  agentTemplates: "agent_template",
  agentTemplateVersions: "agent_template_version",
  agentTemplateInstalls: "agent_template_install",
  workflowSchedules: "workflow_schedule",
  workflowTasks: "workflow_task",
  delegationRecords: "delegation_record",
  delegationMessages: "delegation_message",
  compactionArtifacts: "compaction_artifact",
  acpSessions: "acp_session",
  acpCapabilitySnapshots: "acp_capability_snapshot",
  approvals: "approval",
  toolTrustPresets: "tool_trust_preset",
  receipts: "receipt",
  memories: "memory",
  facts: "fact",
  memoryProviderConnections: "memory_provider_connection",
  memoryOffloadCandidates: "memory_offload_candidate",
  goalProfiles: "goal_profile",
  goalResourceLinks: "goal_resource_link",
  datasets: "dataset",
  datasetIngests: "dataset_ingest",
  datasetRows: "dataset_row",
  operations: "operation",
  operationDatasetLinks: "operation_dataset_link",
  operationCycles: "operation_cycle",
  skills: "skill",
  skillUsage: "skill_usage",
  skillAttributionEvents: "skill_attribution_event",
  forgeActionEvents: "forge_action_event",
  skillSyncStates: "skill_sync_state",
  skillTombstones: "skill_tombstone",
  skillImprovements: "skill_improvement",
  skillForgeObservations: "skill_forge_observation",
  skillForgeClusters: "skill_forge_cluster",
  skillForgeFeedback: "skill_forge_feedback",
  keyRecords: "key_record",
  encryptedPayloads: "encrypted_payload",
  coachSuppressions: "coach_suppression",
  scratchpadNotes: "scratchpad_note",
  scratchpadNoteOccurrences: "scratchpad_note_occurrence",
  worklogEntries: "worklog_entry",
  metricSnapshots: "metric_snapshot",
  contextExposures: "context_exposure_batch",
  workspaceSetupSteps: "workspace_setup_step",
  toolInvocationOutbox: "tool_invocation_outbox",
  toolEnrichmentFeedback: "tool_enrichment_feedback",
  soulProfiles: "soul_profile",
  soulEvents: "soul_event",
  seatProfiles: "seat_profile",
  seatProfileEvents: "seat_profile_event",
  seatTemplates: "seat_template",
  agentRegistrations: "agent_registration",
  ownerElevationGrants: "owner_elevation_grant",
  harnessProfiles: "agent_harness_profile",
  hookEvents: "hook_event",
  policyDecisionEvents: "policy_decision_event",
  policyBundles: "policy_bundle",
  policyRules: "policy_rule",
  retrievalReceipts: "retrieval_receipt",
  retrievalUsage: "retrieval_usage",
  resourceVersions: "resource_version",
  checkpoints: "checkpoint",
  handoffs: "handoff",
  resourceCrews: "resource_crew",
  resourceCrewMembers: "resource_crew_member",
  resourceMarkings: "resource_marking",
  resourceShareGrants: "resource_share_grant",
  resourcePromotions: "resource_promotion",
  resourceContributors: "resource_contributor",
  workflowLiveItems: "workflow_live_item",
  warRoomEvents: "war_room_event",
  members: "workspace_member",
  ownerApiKeys: "owner_api_key",
  // P4 self-improvement v2 history (20260702000100): local JSONL/in-memory write these
  // flag-free; only the live Supabase surface is gated behind SERAI_SCHEMA_V2_WRITES.
  skillOutcomeEvents: "skill_outcome_event",
  healthScoreSnapshots: "health_score_snapshot"
};

// Collections journaled through a composite event rather than a dedicated one:
// agent_enroll carries the holding-pen enrollment plus the associated scope rows for
// the enrollment lifecycle. Workspace/actor writes also have dedicated append events.
const COMPOSITE_EVENT_COVERAGE: Record<string, string[]> = {
  agent_enroll: ["agentEnrollments"],
  scratchpad_intake: ["scratchpadNotes", "scratchpadNoteOccurrences"],
  // One journal append atomically replays versions/retirements, audience markings
  // and the durable invocation result; none may become an independent write.
  memory_reconciliation: ["memories", "resourceMarkings", "toolInvocationOutbox"]
};

// Events that MUTATE previously journaled records (or act on them) instead of
// appending to a collection of their own.
const ACTION_EVENTS = new Set([
  "workspace_member_updated",
  "owner_api_key_updated",
  "memory_offload_candidate_status",
  "agent_registration_revoked",
  "approval_decided",
  "approval_reserved",
  "approval_consumed",
  "approval_released",
  "handoff_loaded",
  "agent_claim",
  "agent_revoke",
  "agent_reissue_claim_code",
  "agent_enrollment_resolved",
  "key_record_deleted",
  "encrypted_payload_replaced",
  "encrypted_payload_deleted",
  "context_exposure_patch"
]);

// Collections with deliberately NO JSONL journal path. Each needs a reason; a
// collection landing here by accident is exactly the drift this suite exists to catch.
const EXCLUDED_COLLECTIONS: Record<string, string> = {
  resourcePermissions: "no runtime write path on any store — permission overrides are seed/demo fixtures only",
  workspaceTuningOverrides: "journaled in the JSONL backend's sibling tuning-overrides ledger file",
  benchLatencySpans: "journaled in the JSONL backend's bounded bench-latency-spans sidecar file",
  resourceMarkingHorizons: "hydration evidence written only by the windowed Supabase refresh; JSONL holds every marking, so it never journals one"
};
// keyRecords/encryptedPayloads were excluded while they had no runtime write path. The
// workspace secret store now writes both; custody comes from the key provider
// (env-master-kek wraps the DEK; local-dev keys are derivable from rows on ANY backend,
// JSONL included — set SERAI_MASTER_KEK for real custody), not from omitting the journal.

describe("JSONL StoreEvent union agrees with the dataset collections", () => {
  const eventTypes = parsedStoreEventTypes();
  const datasetKeys = Object.keys(createEmptyDataset());
  const compositeCovered = new Set(Object.values(COMPOSITE_EVENT_COVERAGE).flat());

  it("parses a plausible StoreEvent union from the source", () => {
    // The union had ~85 variants when this contract was written; a collapse to a
    // handful means the parser broke, not that the store got simpler.
    expect(eventTypes.size).toBeGreaterThan(70);
  });

  it("covers every dataset collection with a journal event, a composite event, or a documented exclusion", () => {
    const uncovered = datasetKeys.filter(
      (key) => !(key in COLLECTION_TO_EVENT) && !compositeCovered.has(key) && !(key in EXCLUDED_COLLECTIONS)
    );
    expect(uncovered).toEqual([]);
  });

  it("maps no collection to both coverage and exclusion", () => {
    const doubleBooked = Object.keys(EXCLUDED_COLLECTIONS).filter(
      (key) => key in COLLECTION_TO_EVENT || compositeCovered.has(key)
    );
    expect(doubleBooked).toEqual([]);
    // And exclusions must be real dataset keys, or they are stale bookkeeping.
    expect(Object.keys(EXCLUDED_COLLECTIONS).filter((key) => !datasetKeys.includes(key))).toEqual([]);
  });

  it("references only event discriminants that exist in the union", () => {
    const mappedEvents = [...Object.values(COLLECTION_TO_EVENT), ...Object.keys(COMPOSITE_EVENT_COVERAGE)];
    const missing = mappedEvents.filter((event) => !eventTypes.has(event));
    expect(missing).toEqual([]);
  });

  it("accounts for every event discriminant in the union", () => {
    const claimed = new Set([
      ...Object.values(COLLECTION_TO_EVENT),
      ...Object.keys(COMPOSITE_EVENT_COVERAGE),
      ...ACTION_EVENTS
    ]);
    const unclaimed = [...eventTypes].filter((event) => !claimed.has(event));
    expect(unclaimed).toEqual([]);
  });

  it("keeps mapped collections to real dataset keys", () => {
    const stale = Object.keys(COLLECTION_TO_EVENT).filter((key) => !datasetKeys.includes(key));
    expect(stale).toEqual([]);
  });
});
