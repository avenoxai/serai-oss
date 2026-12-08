import { mcpToolRefreshSections } from "./refresh-sections.js";
import { HUB_TOOL_DOMAIN_MAP } from "./tool-domains.js";

export type ToolEffect = "read" | "mutate";
export type ToolSettlementPolicy = "deferred" | "sync";

// Reads are intentionally opt-in. The hydration diet establishes that the tool is
// known to the MCP surface; this override is the narrower effect assertion. Any
// registered tool omitted here, and every unknown future tool, fails safe to mutate.
const READ_TOOL_OVERRIDES = new Set<string>([
  "hub_acp_descriptor",
  "hub_build_delegation_brief",
  "hub_check_delegation_answer",
  "hub_check_extension_readiness",
  "hub_coach_cards",
  "hub_coach_suggestions",
  "hub_context_stats",
  "hub_count_hook_events",
  "hub_dataset_describe",
  "hub_dataset_list",
  "hub_dataset_query",
  "hub_document_gardener",
  "hub_document_graph",
  "hub_document_provenance",
  "hub_export_recipe",
  "hub_find_receipt",
  "hub_fleet_lane_status",
  "hub_get_active_mode",
  "hub_get_diagnostics_bundle",
  "hub_get_document_backlinks",
  "hub_get_document_content",
  "hub_get_document_context",
  "hub_get_document_history",
  "hub_get_document_lines",
  "hub_get_encryption_posture",
  "hub_get_governance_roi",
  "hub_get_owner_elevation",
  "hub_get_policy_timeline",
  "hub_get_run_timeline",
  "hub_get_tuning",
  "hub_get_workflow_task",
  "hub_get_worklog",
  "hub_health",
  "hub_lifecycle_inspect",
  "hub_lifecycle_status",
  "hub_list_agents",
  "hub_list_agent_templates",
  "hub_list_delegation_messages",
  "hub_list_documents",
  "hub_list_extension_catalog",
  "hub_list_goals",
  "hub_list_inbound_events",
  "hub_list_members",
  "hub_list_modes",
  "hub_list_pending_approvals",
  "hub_list_recipes",
  "hub_list_run_events",
  "hub_list_seat_profiles",
  "hub_list_seat_templates",
  "hub_list_skill_improvements",
  "hub_list_tools",
  "hub_list_triggers",
  "hub_list_versions",
  "hub_list_workflow_schedules",
  "hub_list_workflow_tasks",
  "hub_load_sources",
  "hub_operation_brief",
  "hub_operation_list",
  "hub_plan_checkpoint_rollback",
  "hub_plan_memory_offload",
  "hub_plan_recipe_run",
  "hub_plan_agent_template_install",
  "hub_plan_skill_curation",
  "hub_read_context_resource",
  "hub_scratchpad_get",
  "hub_scratchpad_list",
  "hub_search_documents",
  "hub_search_external_memory",
  "hub_search_memories",
  "hub_list_memories",
  "hub_show_agent_template",
  // autoskill-0912 W2: the two renamed PURE reads. hub_skill / hub_skill_get stamp usage
  // and a load checkpoint, hub_skill_doctor appends a receipt and hub_skill_sync applies
  // unless dryRun — all four stay on the fail-safe mutate path with the exclusive lock.
  "hub_skill_find",
  "hub_skill_list",
  "hub_simulate_policy",
  "hub_template_status",
  "hub_validate_recipe",
  "hub_validate_skill_package",
  "hub_war_room_snapshot"
]);

// These calls gate an external side effect or the governance ledger itself. Their
// success response must retain the existing flush-before-respond contract.
const SYNC_SETTLEMENT_TOOLS = new Set<string>([
  "hub_hook_event",
  "hub_invoke_host_command",
  "hub_invoke_tool",
  "hub_record_receipt",
  "hub_request_approval"
]);

export function toolEffectFor(
  toolName: string,
  input: Record<string, unknown> = {}
): ToolEffect {
  if (!Object.hasOwn(HUB_TOOL_DOMAIN_MAP, toolName)) return "mutate";
  const hydrationDiet = mcpToolRefreshSections(toolName, input);
  return hydrationDiet?.length && READ_TOOL_OVERRIDES.has(toolName) ? "read" : "mutate";
}

export function toolSettlementPolicyFor(toolName: string): ToolSettlementPolicy {
  return SYNC_SETTLEMENT_TOOLS.has(toolName) ? "sync" : "deferred";
}

export function registeredToolEffects(): Record<string, ToolEffect> {
  return Object.fromEntries(
    Object.keys(HUB_TOOL_DOMAIN_MAP).map((toolName) => [toolName, toolEffectFor(toolName)])
  );
}
