import type { HubStoreHydrationFacetName } from "../store/hydration.js";
import type { RiskLevel, VersionedResourceKind } from "../types.js";

/**
 * Every durable resource kind the version ledger can checkpoint and roll back (re-exported by
 * versioning.ts, its public home). It is DEFINED here because this registry must stay a runtime
 * leaf: the enrichment-request schema below enumerates the list at module load, and importing it
 * from versioning.ts closed a module cycle (versioning -> approvals -> ... -> harness-enforcement
 * -> this registry -> versioning) that crashed whichever side a module graph happened to enter
 * first, with "versionedResourceKinds is not iterable" or an undefined
 * HUB_HARNESS_BOOTSTRAP_TOOL_NAMES at load time.
 */
export const versionedResourceKinds: VersionedResourceKind[] = [
  "memory",
  "memory-provider",
  "fact",
  "skill",
  "context-source",
  "mcp-connection",
  "integration",
  "extension-catalog-entry",
  "extension-install",
  "project-tool-binding",
  "session-extension-activation",
  "tool",
  "workflow-state",
  "workflow-schedule",
  "workflow-task",
  "delegation-record",
  "compaction-artifact",
  "acp-session",
  "acp-capability-snapshot",
  "harness-profile",
  "agent-identity",
  "soul-profile",
  "seat-profile",
  "seat-template",
  "agent-registration",
  "goal-profile",
  "goal-resource-link",
  "policy-bundle",
  "recipe",
  "agent_template",
  "workspace-tuning-override",
  "workspace-setup-step",
  "dataset",
  "operation",
  "document"
];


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
  "versions",
  "workflows",
  "invocations",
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
  "elevation"
] as const;

export type HubToolDomain = (typeof HUB_TOOL_DOMAINS)[number];
export type ControlVerbDomain = HubToolDomain;

export interface ControlVerbCapabilityMap {
  context: unknown;
  invocations: unknown;
}

export type JsonSchemaLike = {
  readonly type?: string;
  readonly required?: readonly string[];
  readonly properties?: Readonly<Record<string, JsonSchemaLike>>;
  readonly items?: JsonSchemaLike;
  readonly enum?: readonly unknown[];
  readonly additionalProperties?: boolean | JsonSchemaLike;
  readonly description?: string;
  readonly minimum?: number;
};

export interface CliFlagSpec {
  readonly type: "string" | "boolean" | "json";
  readonly required?: boolean;
  readonly multiple?: boolean;
  readonly description?: string;
}

export interface CliPositionalSpec {
  readonly name: string;
  readonly required?: boolean;
  readonly description?: string;
}

export interface ControlVerbSpec<Name extends string = string> {
  readonly name: Name;
  readonly domain: ControlVerbDomain;
  readonly capability: keyof ControlVerbCapabilityMap;
  readonly riskLevel: RiskLevel;
  readonly bootstrap?: boolean;
  readonly hydration: readonly HubStoreHydrationFacetName[];
  readonly inputSchema: JsonSchemaLike;
  readonly cli?: {
    readonly command: string;
    readonly aliases?: readonly string[];
    readonly flags: Readonly<Record<string, CliFlagSpec>>;
    readonly positionals?: readonly CliPositionalSpec[];
    readonly special?: "mcp-stdio" | "harness-wire" | "local-setup";
  };
  readonly mcp?: {
    readonly toolName?: Name;
    readonly stripServerScope?: boolean;
  };
}

export function defineControlVerbs<const Verbs extends readonly ControlVerbSpec[]>(verbs: Verbs): Verbs {
  return verbs;
}

const scopeProperties = {
  workspaceId: { type: "string" },
  projectId: { type: "string" },
  actorId: { type: "string" },
  surface: { type: "string" }
} as const satisfies Readonly<Record<string, JsonSchemaLike>>;

export const TOOL_ENRICHMENT_REQUEST_JSON_SCHEMA = {
  type: "object",
  properties: {
    mode: { type: "string", enum: ["off", "lean", "standard", "deep"] },
    softLatencyMs: { type: "number", minimum: 0 },
    hardLatencyMs: { type: "number", minimum: 0 },
    contextTokenBudget: { type: "integer", minimum: 0 },
    maxPrewarmTools: { type: "integer", minimum: 0 },
    allowPaidPrewarm: { type: "boolean" },
    paidPrewarmBudget: { type: "integer", minimum: 0 },
    forceRefresh: { type: "boolean" },
    destructiveChain: { type: "boolean" },
    checkpointResourceKinds: {
      type: "array",
      items: { type: "string", enum: [...versionedResourceKinds] }
    },
    executePrewarm: { type: "boolean" }
  },
  additionalProperties: false
} as const satisfies JsonSchemaLike;

export const CONTROL_VERBS = defineControlVerbs([
  {
    name: "hub_session_start",
    domain: "context",
    capability: "context",
    riskLevel: "read",
    bootstrap: true,
    hydration: ["kernel", "knowledge", "governance", "capabilities", "workspace", "execution", "host"],
    inputSchema: {
      type: "object",
      required: ["workspaceId", "actorId", "surface", "task"],
      properties: {
        ...scopeProperties,
        task: { type: "string" },
        sessionIntent: { type: "string" },
        knownContractHash: { type: "string" }
      },
      additionalProperties: false
    },
    cli: {
      command: "session-start",
      flags: {
        workspace: { type: "string", required: true },
        project: { type: "string" },
        actor: { type: "string", required: true },
        surface: { type: "string", required: true },
        task: { type: "string", required: true },
        intent: { type: "string" },
        knownContractHash: { type: "string" }
      }
    },
    mcp: { stripServerScope: true }
  },
  {
    name: "hub_invoke_tool",
    domain: "invocations",
    capability: "invocations",
    riskLevel: "external",
    bootstrap: true,
    hydration: [
      "kernel",
      "knowledge",
      "governance",
      "execution",
      "capabilities",
      "workspace",
      "host",
      "encryption",
      "versionLedger"
    ],
    inputSchema: {
      type: "object",
      required: ["workspaceId", "actorId", "surface", "toolName"],
      properties: {
        ...scopeProperties,
        sessionId: { type: "string" },
        runId: { type: "string" },
        toolName: { type: "string" },
        toolInput: { type: "object", additionalProperties: true },
        approvalId: { type: "string" },
        idempotencyKey: { type: "string" },
        executorBackend: { type: "string" },
        enrichment: TOOL_ENRICHMENT_REQUEST_JSON_SCHEMA,
        inspection: { type: "object", additionalProperties: true }
      },
      additionalProperties: false
    },
    cli: {
      command: "invoke-tool",
      flags: {
        tool: { type: "string", required: true },
        input: { type: "json" },
        subject: { type: "json" },
        approvalId: { type: "string" },
        session: { type: "string" },
        runId: { type: "string" },
        surface: { type: "string" },
        idempotencyKey: { type: "string" },
        executorBackend: { type: "string" }
      }
    },
    mcp: { stripServerScope: true }
  },
  {
    name: "hub_record_enrichment_feedback",
    domain: "invocations",
    capability: "invocations",
    riskLevel: "write",
    hydration: ["kernel", "governance", "retrieval", "receipts", "policy"],
    inputSchema: {
      type: "object",
      required: ["workspaceId", "actorId", "traceId", "verdict"],
      properties: {
        ...scopeProperties,
        sessionId: { type: "string" },
        traceId: { type: "string" },
        component: { type: "string" },
        verdict: { type: "string", enum: ["useful", "missing", "stale", "wrong", "too_slow"] },
        comment: { type: "string" },
        goalId: { type: "string" },
        retrievalReceiptId: { type: "string" },
        contextSnapshotId: { type: "string" },
        usedItems: {
          type: "array",
          items: {
            type: "object",
            required: ["sourceKind", "sourceId"],
            properties: {
              sourceKind: { type: "string" },
              sourceId: { type: "string" }
            },
            additionalProperties: false
          }
        }
      },
      additionalProperties: false
    },
    cli: {
      command: "enrichment-feedback",
      flags: {
        trace: { type: "string", required: true },
        verdict: { type: "string", required: true },
        component: { type: "string" },
        usedItems: { type: "json" },
        comment: { type: "string" },
        goal: { type: "string" },
        retrievalReceipt: { type: "string" },
        contextSnapshotId: { type: "string" }
      }
    },
    mcp: { stripServerScope: true }
  }
] as const);

export type ControlVerbName = typeof CONTROL_VERBS[number]["name"];

export interface CliControlVerbMetadata<Name extends string = string> {
  readonly name: Name;
  readonly command: string;
  readonly aliases: readonly string[];
  readonly flags: Readonly<Record<string, CliFlagSpec>>;
}

export function deriveCliControlVerbMetadata<const Verbs extends readonly ControlVerbSpec[]>(
  verbs: Verbs
): CliControlVerbMetadata<Verbs[number]["name"]>[] {
  return verbs.flatMap((verb) =>
    verb.cli
      ? [{
          name: verb.name,
          command: verb.cli.command,
          aliases: verb.cli.aliases ?? [],
          flags: verb.cli.flags
        }]
      : []
  );
}

export function deriveMcpToolDomainMap<const Verbs extends readonly ControlVerbSpec[]>(
  verbs: Verbs
): Record<string, ControlVerbDomain> {
  return Object.fromEntries(
    verbs
      .filter((verb) => verb.mcp)
      .map((verb) => [verb.mcp?.toolName ?? verb.name, verb.domain])
  ) as Record<string, ControlVerbDomain>;
}

export function deriveBootstrapToolNames<const Verbs extends readonly ControlVerbSpec[]>(
  verbs: Verbs
): Verbs[number]["name"][] {
  return verbs.filter((verb) => verb.bootstrap).map((verb) => verb.name);
}

export function deriveHydrationByMcpTool<const Verbs extends readonly ControlVerbSpec[]>(
  verbs: Verbs
): Record<string, readonly HubStoreHydrationFacetName[]> {
  return Object.fromEntries(
    verbs
      .filter((verb) => verb.mcp)
      .map((verb) => [verb.mcp?.toolName ?? verb.name, verb.hydration])
  ) as Record<string, readonly HubStoreHydrationFacetName[]>;
}

export const CONTROL_VERB_CLI_METADATA = deriveCliControlVerbMetadata(CONTROL_VERBS);
export const CONTROL_VERB_MCP_DOMAIN_MAP = deriveMcpToolDomainMap(CONTROL_VERBS);
export const CONTROL_VERB_BOOTSTRAP_TOOLS = deriveBootstrapToolNames(CONTROL_VERBS);
export const CONTROL_VERB_HYDRATION_BY_MCP_TOOL = deriveHydrationByMcpTool(CONTROL_VERBS);

const HUB_TOOL_NAMES_BY_DOMAIN = {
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
  invocations: ["hub_simulate_policy", "hub_invoke_host_command"],
  encryption: ["hub_get_encryption_posture", "hub_encrypt_payload", "hub_decrypt_payload"],
  memory: [
    "hub_record_memory",
    "hub_search_memories",
    "hub_list_memories",
    "hub_get_memory_provider",
    "hub_search_external_memory",
    "hub_bootstrap_mem0_agent",
    "hub_plan_memory_offload",
    "hub_record_memory_offload_candidate",
    "hub_confirm_memory_offload"
  ],
  scratchpad: ["hub_scratchpad_write", "hub_report_tool_issue", "hub_scratchpad_list", "hub_scratchpad_get", "hub_scratchpad_resolve", "hub_intake"],
  worklog: ["hub_append_worklog", "hub_get_worklog"],
  approvals: ["hub_request_approval", "hub_list_pending_approvals", "hub_find_receipt", "hub_record_receipt"],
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
    "hub_propose_skill",
    "hub_add_skill",
    "hub_get_skill",
    "hub_list_skills",
    "hub_evaluate_skill_forge",
    "hub_run_skill_forge_aggregation",
    "hub_dismiss_forge_recommendation",
    "hub_record_skill_forge_feedback",
    "hub_validate_skill_package",
    "hub_install_skill",
    "hub_plan_skill_sync",
    "hub_apply_skill_sync",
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
  elevation: [
    "hub_grant_owner_elevation",
    "hub_revoke_owner_elevation",
    "hub_get_owner_elevation",
    "hub_create_project",
    "hub_rename_project"
  ]
} as const satisfies Record<HubToolDomain, readonly string[]>;

export const HUB_TOOL_DOMAIN_MAP: Readonly<Record<string, HubToolDomain | undefined>> = Object.freeze(
  Object.fromEntries([
    ...(Object.entries(HUB_TOOL_NAMES_BY_DOMAIN) as [HubToolDomain, readonly string[]][]).flatMap(([domain, names]) =>
      names.map((name) => [name, domain] as const)
    ),
    ...Object.entries(CONTROL_VERB_MCP_DOMAIN_MAP)
  ]) as Record<string, HubToolDomain>
);

/**
 * hub_* names the MCP server answers that `HUB_TOOL_NAMES_BY_DOMAIN` does not model: tools
 * registered after that registry was last synced (several in domains it has no token for), and
 * dispatch-only deprecated aliases it never listed. Kept apart so the domain registry, which
 * decides capability-card domain usage, does not change meaning here. Moving a name into
 * `HUB_TOOL_NAMES_BY_DOMAIN` must remove it from this list (the parity suite refuses an overlap).
 */
export const HUB_MCP_TOOL_NAMES_OUTSIDE_DOMAIN_REGISTRY: readonly string[] = Object.freeze([
  // templates
  "hub_list_agent_templates",
  "hub_show_agent_template",
  "hub_import_agent_template",
  "hub_plan_agent_template_install",
  "hub_install_agent_template",
  "hub_template_status",
  // operations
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
  "hub_operation_cycle_abandon",
  // lifecycle
  "hub_lifecycle_inspect",
  "hub_lifecycle_plan",
  "hub_lifecycle_apply",
  "hub_lifecycle_status",
  "hub_lifecycle_seal",
  "hub_lifecycle_restore",
  "hub_lifecycle_drop_hot_partition",
  "hub_lifecycle_hold_create",
  "hub_lifecycle_hold_release",
  // Dispatch-only deprecated aliases have no capability-card domain assignment.
  "hub_find_skill",
  "hub_use_skill"
]);

/** Catalog-free, read-only discovery/bootstrap calls accepted directly by the host harness. */
export const HUB_HARNESS_BOOTSTRAP_TOOL_NAMES: readonly string[] = Object.freeze([
  "hub_session_start",
  "hub_load_tools",
  "hub_find_tools",
  "hub_get_tool_schema"
]);

/**
 * DEC0924-C-NEW-1: every hub_* name the Serai MCP server answers, meaning each registered tool and
 * each dispatch-only deprecated alias. The skill doctor treats these as live, so a skill body that
 * cites the hub's own contract (`hub_invoke_tool`, `hub_session_start`, ...) is never reported as
 * citing a missing tool.
 *
 * The MCP server owns the registry (`apps/mcp-server/src/tool-domains.ts`, pinned to its
 * `registerTool` calls by `server.test.ts`). Core cannot import an app, and the scheduled gardener
 * runs in the web runtime, which links only `@serai/core`, so core carries the names.
 * `apps/mcp-server/test/hub-mcp-tool-names-parity.test.ts` pins this set EQUAL to the server's live
 * registry and alias table: adding, renaming or retiring an MCP tool fails that suite until this
 * set follows.
 *
 * Hygiene only (skill doctor / gardener). Never an authorization, dispatch or policy allow-list: it
 * includes deprecated aliases and carries no scope or seat semantics; the MCP server's registry and
 * the policy gate own those decisions.
 */
export const HUB_MCP_TOOL_NAMES: readonly string[] = Object.freeze(
  [...new Set([...Object.keys(HUB_TOOL_DOMAIN_MAP), ...HUB_MCP_TOOL_NAMES_OUTSIDE_DOMAIN_REGISTRY])].sort()
);

/**
 * Hub verbs that mutate GOVERNANCE ITSELF — the operating mode, seat membership and roles,
 * agent bindings, owner elevation, and resource sharing. These must never inherit a mode's
 * wildcard `always_allow`, or an agent under a permissive mode could extend, re-grant, or
 * hand out its own authority without a human in the loop.
 *
 * Selected FROM `HUB_TOOL_NAMES_BY_DOMAIN` above, which is the single registry of hub tool
 * names — a hand-typed list drifts into phantom entries that silently protect nothing.
 * `control-verb-registry` coverage pins every entry against the real catalog.
 */
export const GOVERNANCE_MUTATING_HUB_TOOLS = [
  ...HUB_TOOL_NAMES_BY_DOMAIN.tools.filter((name) => name === "hub_set_mode" || name === "hub_clear_mode"),
  ...HUB_TOOL_NAMES_BY_DOMAIN.crew.filter((name) =>
    name === "hub_bind_agent_to_seat" ||
    name === "hub_revoke_agent_registration" ||
    name === "hub_invite_member" ||
    name === "hub_activate_member" ||
    name === "hub_change_member_role" ||
    name === "hub_disable_member"),
  ...HUB_TOOL_NAMES_BY_DOMAIN.elevation.filter((name) =>
    name === "hub_grant_owner_elevation" || name === "hub_revoke_owner_elevation"),
  ...HUB_TOOL_NAMES_BY_DOMAIN.sharing.filter((name) =>
    name === "hub_approve_resource_promotion" ||
    name === "hub_grant_resource_share" ||
    name === "hub_revoke_resource_share")
] as const satisfies readonly string[];

/**
 * Collapse every spelling of a hub verb onto the canonical catalog dot-form. The server label
 * is NOT part of the verb's identity: `hub_set_mode`, `hub.set_mode`, `mcp__serai__hub_set_mode`,
 * `mcp__serai-hub__hub_set_mode` and `serai.hub_set_mode` all key to `hub.set_mode`.
 *
 * Matching only the literal `mcp__serai__` prefix left two live spellings falling through to
 * advisory-allow: a differently-labelled MCP server, and the `<server>.hub_*` shape the harness's
 * OWN normalizer (`normalizeHarnessToolName`) produces from any `mcp__<server>__hub_*` name.
 */
export function canonicalHubToolKey(toolName: string): string {
  const key = toolName.trim().toLowerCase()
    // `mcp__<server>__hub_verb` -> `hub_verb` (server labels may carry `-`/`.`/digits).
    .replace(/^mcp__[a-z0-9._-]+__(?=hub[_.])/, "")
    // `<server>.hub_verb` -> `hub_verb` (the normalized MCP shape).
    .replace(/^[a-z0-9._-]+\.(?=hub[_.])/, "");
  return key.replace(/^hub[_.]/, "hub.");
}

const GOVERNANCE_MUTATING_HUB_TOOL_KEYS: ReadonlySet<string> = new Set(
  GOVERNANCE_MUTATING_HUB_TOOLS.map(canonicalHubToolKey)
);

/** Canonical dot-form catalog names of the governance-mutating verbs. */
export const GOVERNANCE_MUTATING_HUB_TOOL_NAMES: readonly string[] = Object.freeze(
  [...GOVERNANCE_MUTATING_HUB_TOOL_KEYS]
);

export function isGovernanceMutatingHubTool(toolName: string | undefined): boolean {
  return toolName !== undefined && GOVERNANCE_MUTATING_HUB_TOOL_KEYS.has(canonicalHubToolKey(toolName));
}
