// Hub sync-bus contract (hub-warp-v1 contract file). Client-safe: no server imports.
//
// One private Supabase Realtime channel per workspace carries change notifications for every
// durable hub table that backs a dashboard surface. Postgres triggers (see
// supabase/migrations/*hub_sync_bus*) call realtime.broadcast_changes into this channel —
// the same mechanism the war room already uses for warroom:project:<id>. The FE subscribes
// once (useHubSync) and maps each table to the dashboard domains whose query keys it
// invalidates. war_room_events stays on its own channel and is deliberately NOT here.

import type { DashboardDomain } from "../query/keys";

export function hubSyncChannelName(workspaceId: string): string {
  return `hub:workspace:${workspaceId}`;
}

// Broadcast event name used by the trigger for every table change on the hub channel.
export const HUB_SYNC_EVENT = "hub_change";

// Payload shape emitted by realtime.broadcast_changes: { table, schema, operation, record, old_record }.
// The FE only needs `table` — invalidation is coarse (domain-level), reconciliation is a refetch.
export type HubSyncPayload = {
  table?: string;
  operation?: string;
};

// table -> dashboard domains to invalidate. Curated: pure-telemetry tables (embeddings,
// bench traces, hook/audit events, heartbeats, retrieval usage, document chunks) are
// intentionally excluded to keep realtime.messages volume sane; receipts already reflect
// the user-visible consequence of most of them.
export const SYNC_INVALIDATION_MAP: Record<string, readonly DashboardDomain[]> = {
  // "health" is added to the four score inputs the command-center health card reads through
  // useDashboardQuery("health"): receipts (governance/reliability), runs + workflow_tasks
  // (reliability), and skill_improvements (skills axis). Without these, a governed call or a
  // finished run left the health card stale until a full refetch.
  tool_call_receipts: ["receipts", "agents", "command-center", "activity", "health", "lifecycle"],
  tool_invocation_attempts: ["receipts", "activity"],
  approval_requests: ["approvals", "agents", "command-center", "lifecycle"],
  approval_consumptions: ["approvals", "receipts"],
  workflow_tasks: ["automations", "agents", "command-center", "activity", "fleet", "health", "lifecycle"],
  workflow_live_items: ["activity", "command-center"],
  workflow_schedules: ["automations", "lifecycle"],
  runs: ["automations", "activity", "agents", "fleet", "health", "lifecycle"],
  run_events: ["activity"],
  delegation_messages: ["agents", "command-center", "fleet"],
  sessions: ["agents", "command-center"],
  documents: ["documents", "documents-graph", "documents-tags", "knowledge"],
  document_revisions: ["documents"],
  memories: ["memory", "knowledge"],
  facts: ["memory", "knowledge"],
  context_sources: ["knowledge"],
  goal_profiles: ["knowledge"],
  goal_resource_links: ["knowledge"],
  skill_candidates: ["skills"],
  skill_packages: ["skills"],
  skill_forge_reviews: ["skills"],
  skill_improvements: ["skills", "health"],
  // The health card's own persisted score snapshots.
  health_score_snapshots: ["health"],
  resource_versions: ["graph", "documents", "activity"],
  checkpoints: ["activity", "graph"],
  agent_identities: ["agents", "crew", "command-center"],
  agent_registrations: ["agents"],
  soul_profiles: ["soul"],
  soul_events: ["soul"],
  seat_profiles: ["crew"],
  seat_profile_events: ["crew"],
  // seat_templates back the positions view (buildPositionsView reads seatTemplates) and the
  // members Position column; workspace_members changes also alter position occupancy.
  seat_templates: ["positions", "members"],
  workspaces: ["workspace"],
  // workspace_setup_progress is folded into the command-center dashboard query (the FE never
  // issues a standalone workspace-setup-progress query), so a step completion refreshes there.
  workspace_setup_progress: ["command-center"],
  projects: ["projects", "workspace"],
  workspace_members: ["members", "workspace", "positions"],
  owner_elevation_grants: ["elevation"],
  integration_connections: ["tools"],
  mcp_connections: ["tools"],
  extension_catalog_entries: ["tools"],
  workspace_extension_installs: ["tools"],
  tool_catalog_entries: ["tools"],
  tool_trust_presets: ["tools"],
  capability_recipes: ["recipes"],
  capability_recipe_versions: ["recipes"],
  recipe_run_plans: ["recipes"],
  trigger_registrations: ["automations"],
  inbound_events: ["automations"]
} as const;

// These high-churn tables deliberately shed per-row Realtime broadcasts. Their mounted
// dashboards poll at a bounded interval instead, preserving external-writer freshness without
// recreating the message-volume incident that motivated the trigger removal.
//
// approval_requests is the deliberate exception: it KEEPS its realtime broadcast (it is still
// in SYNC_INVALIDATION_MAP above) AND appears here. The approvals queue is a load-bearing
// binding surface, so realtime is the fast path but must not be the ONLY path — a silently
// dropped workspace channel would otherwise freeze pending decisions until a manual refetch.
// Listing it here makes dashboardPollFallbackInterval() apply the bounded 30s poll to the
// approvals surface unconditionally, degrading a dead channel to polling instead of a freeze.
export const POLL_FALLBACK_INVALIDATION_MAP: Record<string, readonly DashboardDomain[]> = {
  skill_usage_records: ["skills"],
  skill_outcome_events: ["skills"],
  agent_enrollments: ["agents", "crew", "command-center"],
  approval_requests: ["approvals", "agents", "command-center"],
  metric_snapshots: ["lifecycle"]
} as const;

export const HUB_POLL_FALLBACK_INTERVAL_MS = 30_000;

export function dashboardPollFallbackInterval(domain: DashboardDomain): number | false {
  return Object.values(POLL_FALLBACK_INVALIDATION_MAP).some((domains) => domains.includes(domain))
    ? HUB_POLL_FALLBACK_INTERVAL_MS
    : false;
}

// Tables whose changes should also refresh the shell pickers (workspace/project lists).
export const SHELL_SYNC_TABLES = ["workspaces", "projects", "workspace_members"] as const;

// Client-side invalidation debounce: coalesce bursts (a CLI session writes receipts in
// clusters) into one refetch per domain per window.
export const SYNC_INVALIDATE_DEBOUNCE_MS = 400;
