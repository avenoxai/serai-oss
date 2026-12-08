// Phase 2 (Context Economics) — static tool→domain map for the MCP surface.
//
// This is a SURFACE concern, not a hub-brain concern: it groups the hub_* tool
// names this server registers into stable domain tokens so we can (a) tag every
// tool description with a `[domain]` prefix for cheap scanning, (b) lazily defer
// non-bootstrap tools behind hub_load_tools(domain), and (c) project a
// deterministic recommendedToolSets in hub_session_start.
//
// HARD INVARIANTS:
//   • The map is a fixed, hand-maintained projection of the registered tools —
//     NOT derived from listToolsForContext (which only knows user/extension
//     ToolCatalogEntry objects, never hub_* names) and NOT reused from the 13
//     EXPECTED_SUBSKILLS slugs. It lives here, in the surface package, and never
//     in packages/core.
//   • Every tool registered via registerTool() in index.ts MUST have exactly one
//     entry here, and every entry here MUST correspond to a registered tool. The
//     server.test.ts coverage test enforces this set-equality dynamically against
//     source (no pinned count literal), so adding/removing a tool without updating
//     this map fails the suite.
//   • Core's skill doctor needs the tool NAMES (not these domains) where it cannot
//     import this package: @serai/core's HUB_MCP_TOOL_NAMES carries them, and
//     hub-mcp-tool-names-parity.test.ts pins it equal to this map plus the aliases.
//
// R10 surface-unification slice: the three R09 control verbs
// (hub_session_start, hub_invoke_tool, hub_record_enrichment_feedback) no longer
// repeat their domain literal here — their domain is SOURCED from the
// @serai/core control-verb registry (CONTROL_VERB_MCP_DOMAIN_MAP) via the
// CONTROL_VERB_DOMAIN() helper below. Every OTHER tool's domain is still a
// hand-maintained literal; only those three entries are re-sourced. A parity
// test (tool-domains-registry-parity.test.ts) pins that the live map's entries
// for those three verbs equal the registry-derived values, so future drift is
// caught. Values are byte-identical to the pre-R10 literals.

import { CONTROL_VERB_MCP_DOMAIN_MAP } from "@serai/core";

export const HUB_TOOL_DOMAINS = [
  "context",
  "runs",
  "documents",
  "souls",
  "crew",
  "goals",
  "coach",
  "tools",
  "agents",
  "templates",
  "versions",
  "workflows",
  "operations",
  "invocations",
  "proxies",
  "encryption",
  "memory",
  "scratchpad",
  "worklog",
  "approvals",
  "skills",
  "connectors",
  "handoffs",
  "sharing",
  "war-room",
  "triggers",
  "admin",
  "health",
  "lifecycle",
  "elevation"
] as const;

// `proxies` is hydrated from the live catalog and therefore has no static
// tool-name registry entry. HubToolDomain remains the static-map domain type.
export type HubToolDomain = Exclude<(typeof HUB_TOOL_DOMAINS)[number], "proxies">;

const HUB_TOOL_DOMAIN_SET = new Set<string>(HUB_TOOL_DOMAINS);

/**
 * R10 re-source: resolve a control-verb's MCP domain from the @serai/core
 * registry instead of a duplicated literal. Throws if the verb is unknown to the
 * registry or maps to a domain this surface does not model — so a registry/surface
 * drift fails loudly at module load rather than silently mislabeling a tool.
 */
function CONTROL_VERB_DOMAIN(verb: string): HubToolDomain {
  const domain = CONTROL_VERB_MCP_DOMAIN_MAP[verb];
  if (domain === undefined) {
    throw new Error(`tool-domains: control verb ${verb} is not in CONTROL_VERB_MCP_DOMAIN_MAP`);
  }
  if (!HUB_TOOL_DOMAIN_SET.has(domain)) {
    throw new Error(`tool-domains: control verb ${verb} maps to unmodeled domain ${domain}`);
  }
  return domain as HubToolDomain;
}

// Grouped source of truth. The flat HUB_TOOL_DOMAIN_MAP below is derived from this
// so a tool name can never be assigned to two domains by accident.
const TOOLS_BY_DOMAIN: Record<HubToolDomain, readonly string[]> = {
  // hub_session_start is re-sourced from the registry below (R10), so it is
  // intentionally omitted from this literal list.
  context: ["hub_get_context", "hub_get_context_frame", "hub_read_context_resource", "hub_hook_event", "hub_get_tuning", "hub_context_stats"],
  runs: [
    "hub_start_run",
    "hub_append_run_event",
    "hub_list_run_events",
    "hub_get_run_timeline",
    "hub_get_policy_timeline",
    "hub_get_diagnostics_bundle",
    "hub_finish_run",
    "hub_ingest_harness_run_report"
  ],
  documents: [
    "hub_list_documents",
    "hub_create_document",
    "hub_update_document",
    "hub_move_document",
    "hub_compile_context_source",
    "hub_archive_document",
    "hub_get_document_content",
    "hub_get_document_context",
    "hub_search_documents",
    "hub_reindex_documents",
    "hub_get_document_lines",
    "hub_patch_document_lines",
    "hub_get_document_history",
    "hub_restore_document_revision",
    "hub_get_document_backlinks",
    "hub_document_provenance",
    "hub_document_gardener",
    "hub_document_graph"
  ],
  souls: ["hub_get_agent_first_contract", "hub_get_soul_context", "hub_create_soul_profile", "hub_record_soul_event"],
  crew: [
    "hub_resolve_crew_context",
    "hub_list_seat_profiles",
    "hub_create_seat_profile",
    "hub_list_seat_templates",
    "hub_create_seat_template",
    "hub_update_seat_template",
    "hub_onboard_seat_from_template",
    "hub_record_seat_profile_event",
    "hub_bind_agent_to_seat",
    "hub_revoke_agent_registration",
    "hub_list_members",
    "hub_invite_member",
    "hub_activate_member",
    "hub_change_member_role",
    "hub_disable_member"
  ],
  goals: ["hub_list_goals", "hub_create_goal", "hub_update_goal", "hub_link_resource_to_goal", "hub_unlink_resource_from_goal"],
  coach: ["hub_coach_cards", "hub_coach_suggestions", "hub_coach_dismiss"],
  tools: [
    "hub_load_tools",
    "hub_find_tools",
    "hub_get_tool_schema",
    "hub_call",
    "hub_list_tools",
    "hub_list_extension_catalog",
    "hub_install_extension",
    "hub_disable_extension_install",
    "hub_bind_extension_tool",
    "hub_activate_session_extension",
    "hub_check_extension_readiness",
    "hub_acp_descriptor",
    "hub_acp_session",
    "hub_acp_invoke_tool",
    "hub_list_modes",
    "hub_get_active_mode",
    "hub_set_mode",
    "hub_clear_mode"
  ],
  agents: ["hub_list_agents", "hub_identify_agent", "hub_agent_heartbeat", "hub_evaluate_run_liveness"],
  templates: [
    "hub_list_agent_templates",
    "hub_show_agent_template",
    "hub_import_agent_template",
    "hub_plan_agent_template_install",
    "hub_install_agent_template",
    "hub_template_status"
  ],
  versions: ["hub_list_versions", "hub_record_resource_version", "hub_create_checkpoint", "hub_plan_checkpoint_rollback", "hub_apply_checkpoint_rollback"],
  workflows: [
    "hub_list_recipes",
    "hub_validate_recipe",
    "hub_import_recipe",
    "hub_export_recipe",
    "hub_plan_recipe_run",
    "hub_load_sources",
    "hub_delegate_task",
    "hub_delegate_batch",
    "hub_join_fanout",
    "hub_fleet_lane_status",
    "hub_get_workflow_task",
    "hub_complete_workflow_task",
    "hub_cancel_workflow_task",
    "hub_claim_workflow_task",
    "hub_list_workflow_tasks",
    "hub_list_workflow_schedules",
    "hub_create_workflow_schedule",
    "hub_pause_workflow_schedule",
    "hub_run_workflow_schedule_now",
    "hub_run_due_workflow_schedules",
    "hub_create_compaction_artifact",
    "hub_ask_delegation_question",
    "hub_check_delegation_answer",
    "hub_answer_delegation_question",
    "hub_advise_delegation",
    "hub_acknowledge_delegation_guidance",
    "hub_note_delegation_progress",
    "hub_list_delegation_messages",
    "hub_build_delegation_brief"
  ],
  // Operations Layer v1 (ADR adr-operations-layer-v1.md): datasets + operations verbs.
  operations: [
    "hub_dataset_list",
    "hub_dataset_describe",
    "hub_dataset_query",
    "hub_dataset_create",
    "hub_dataset_update",
    "hub_dataset_ingest",
    "hub_dataset_void_ingest",
    "hub_operation_list",
    "hub_operation_brief",
    "hub_operation_create",
    "hub_operation_update",
    "hub_operation_set_status",
    "hub_operation_link_dataset",
    "hub_operation_cycle_open",
    "hub_operation_cycle_close",
    "hub_operation_cycle_abandon"
  ],
  // hub_invoke_tool and hub_record_enrichment_feedback are re-sourced from the
  // registry below (R10), so only hub_simulate_policy remains a literal here.
  invocations: ["hub_simulate_policy", "hub_invoke_host_command"],
  encryption: ["hub_get_encryption_posture", "hub_encrypt_payload", "hub_decrypt_payload"],
  memory: [
    "hub_search_memories",
    "hub_list_memories",
    "hub_record_memory",
    "hub_get_memory_provider",
    "hub_search_external_memory",
    "hub_bootstrap_mem0_agent",
    "hub_plan_memory_offload",
    "hub_record_memory_offload_candidate",
    "hub_confirm_memory_offload"
  ],
  scratchpad: ["hub_intake", "hub_scratchpad_write", "hub_report_tool_issue", "hub_scratchpad_list", "hub_scratchpad_get", "hub_scratchpad_resolve"],
  worklog: ["hub_append_worklog", "hub_get_worklog"],
  approvals: ["hub_request_approval", "hub_list_pending_approvals", "hub_find_receipt", "hub_record_receipt"],
  // autoskill-0912 W2 (DESIGN §3.4 / §10 A9): the agent-facing half of this domain
  // is the nine canonical `hub_skill*` verbs, named EXACTLY like their CLI twins
  // (`hub skill`, `hub skill get`, …) so a procedure transfers between surfaces.
  // The nine old names stay dispatchable for one release as registerToolAlias
  // entries in tools/skills.ts — aliases deliberately do NOT appear here, because
  // they are resolved to their canonical before any domain lookup and because the
  // domain map must keep covering exactly the REGISTERED tools (server.test.ts).
  // The remaining eleven names are the admin/explicit-checkpoint surface and are
  // not renamed.
  skills: [
    "hub_skill",
    "hub_skill_get",
    "hub_skill_save",
    "hub_skill_rate",
    "hub_skill_find",
    "hub_skill_sync",
    "hub_skill_forge",
    "hub_skill_list",
    "hub_skill_doctor",
    "hub_record_skill_application",
    "hub_run_skill_forge_aggregation",
    "hub_dismiss_forge_recommendation",
    "hub_record_skill_forge_feedback",
    "hub_validate_skill_package",
    "hub_install_skill",
    "hub_plan_skill_curation",
    "hub_list_skill_improvements",
    "hub_resolve_skill_improvement",
    "hub_record_skill_contribution",
    "hub_merge_skills"
  ],
  connectors: ["hub_register_mcp_connection", "hub_enable_connector", "hub_register_context_source"],
  handoffs: ["hub_open_handoff", "hub_load_handoff"],
  sharing: [
    "hub_promote_resource",
    "hub_approve_resource_promotion",
    "hub_grant_resource_share",
    "hub_revoke_resource_share",
    "hub_create_resource_crew",
    "hub_add_resource_crew_member"
  ],
  "war-room": ["hub_emit_war_room_event", "hub_war_room_snapshot"],
  triggers: ["hub_list_triggers", "hub_register_trigger", "hub_list_inbound_events", "hub_record_inbound_event", "hub_record_inbound_event_and_dispatch"],
  admin: ["hub_create_hub_token"],
  health: ["hub_health", "hub_get_governance_roi", "hub_count_hook_events"],
  lifecycle: [
    "hub_lifecycle_inspect",
    "hub_lifecycle_plan",
    "hub_lifecycle_apply",
    "hub_lifecycle_status",
    "hub_lifecycle_seal",
    "hub_lifecycle_restore",
    "hub_lifecycle_drop_hot_partition",
    "hub_lifecycle_hold_create",
    "hub_lifecycle_hold_release"
  ],
  elevation: [
    "hub_grant_owner_elevation",
    "hub_revoke_owner_elevation",
    "hub_get_owner_elevation",
    "hub_create_project",
    "hub_rename_project"
  ]
};

// R10: the three control verbs whose domain is sourced from the @serai/core
// registry rather than a literal in TOOLS_BY_DOMAIN. Their tool→domain entries are
// merged into the flat map below from CONTROL_VERB_DOMAIN(). Values are
// byte-identical to the pre-R10 literals (context / invocations / invocations).
export const REGISTRY_SOURCED_CONTROL_VERBS = [
  "hub_session_start",
  "hub_invoke_tool",
  "hub_record_enrichment_feedback"
] as const;

export const HUB_TOOL_DOMAIN_MAP: Record<string, HubToolDomain> = Object.fromEntries([
  ...(Object.entries(TOOLS_BY_DOMAIN) as [HubToolDomain, readonly string[]][]).flatMap(([domain, names]) =>
    names.map((name) => [name, domain] as const)
  ),
  ...REGISTRY_SOURCED_CONTROL_VERBS.map((verb) => [verb, CONTROL_VERB_DOMAIN(verb)] as const)
]) as Record<string, HubToolDomain>;

// The tools registered EAGERLY before transport connect (Phase 2 P2.R1/P2.R2). The set below
// IS the count; no cardinality is restated in prose, because every prose copy of it has
// drifted at least once (W-41-12).
// Everything else is deferred behind hub_load_tools(domain). hub_load_tools and
// hub_session_start self-register as part of the bootstrap set, and both are keyed in
// HUB_TOOL_DOMAIN_MAP: hub_load_tools under TOOLS_BY_DOMAIN.tools, hub_session_start
// through REGISTRY_SOURCED_CONTROL_VERBS.
//
// autoskill-0912 W2: `hub_skill` is the most recent addition and the ONLY skills-domain
// eager tool (SKR-10 / DESIGN §3.4). Loading a skill is a first-move verb — an agent
// that must first call hub_load_tools("skills") to find out that procedural
// memory exists will not call it at all (offer→load was 1.4 %). Every other
// skills tool stays deferred, and the domain module is imported at startup via
// BOOTSTRAP_DOMAINS in domain-modules.ts.
export const BOOTSTRAP_TOOLS = new Set<string>([
  "hub_create_hub_token",
  "hub_get_context_frame",
  "hub_hook_event",
  "hub_invoke_tool",
  "hub_request_approval",
  "hub_load_tools",
  "hub_find_tools",
  "hub_get_tool_schema",
  "hub_call",
  "hub_session_start",
  "hub_identify_agent",
  "hub_skill"
]);

/** Resolve a tool's domain, falling back to the generic "hub" bucket for any
 *  not-yet-mapped name so description tagging never throws. */
export function domainForTool(name: string): HubToolDomain | "hub" {
  return Object.hasOwn(HUB_TOOL_DOMAIN_MAP, name) ? HUB_TOOL_DOMAIN_MAP[name] ?? "hub" : "hub";
}
