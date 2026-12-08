import {
  hydrationSectionsForContextRead,
  hydrationSectionsForMcpTool,
  contextReadPreflightOptions,
  resolveContextReadRequirements,
  resolveSourceLoadReadRequirements,
  parseContextFrameResourceUri,
  type HubStoreHydrationFacetName
} from "@serai/core";
import { HUB_TOOL_DOMAIN_MAP, type HubToolDomain } from "./tool-domains.js";

type RefreshDiet = readonly HubStoreHydrationFacetName[];

const sections = (...values: HubStoreHydrationFacetName[]): HubStoreHydrationFacetName[] => [...new Set(values)];

// FULL context diet, not the CLI `hub context` compact bound: this table is the upper
// bound for every registered MCP tool in the context/crew/health domains.
const CONTEXT_READ_WITH_EXECUTION_CONTROL = sections(
  ...hydrationSectionsForContextRead(),
  "executionControl"
);

// These are conservative upper bounds for tools that core does not yet name
// individually. Canonical core per-tool diets win first; this domain table
// bounds the remaining registered long tail without risking an empty facet.
const DOMAIN_REFRESH_SECTIONS: Record<HubToolDomain, RefreshDiet> = {
  context: CONTEXT_READ_WITH_EXECUTION_CONTROL,
  runs: sections("kernel", "execution", "executionControl", "executionEvents", "receipts", "policy"),
  documents: sections("kernel", "documents", "retrieval", "resourceAudience", "versionLedger", "receipts", "workspace"),
  souls: sections("kernel", "workspace", "agentLifecycle", "receipts"),
  crew: sections(...CONTEXT_READ_WITH_EXECUTION_CONTROL, "agentLifecycle"),
  goals: sections("kernel", "goals", "receipts", "versionLedger", "resourceAudience"),
  coach: sections("kernel", "skills", "skillUsage", "host", "receipts"),
  tools: sections("kernel", "capabilities", "approvals", "receipts", "policy", "resourceAudience", "executionControl", "host"),
  agents: sections("kernel", "agentLifecycle", "handoffs", "execution", "executionControl", "receipts"),
  templates: sections("kernel", "workspace", "capabilities", "documents", "goals", "skills", "operations", "execution", "host", "approvals", "policy", "resourceAudience", "receipts", "versionLedger"),
  // `skills` so hub_list_versions can resolve a skill version's audience before returning its body.
  versions: sections("kernel", "versionLedger", "receipts", "resourceAudience", "skills"),
  workflows: sections("kernel", "execution", "executionControl", "executionEvents", "approvals", "receipts", "capabilities", "host"),
  operations: sections("kernel", "operations", "metrics", "execution", "executionControl", "receipts"),
  invocations: sections("kernel", "capabilities", "approvals", "receipts", "policy", "resourceAudience", "execution", "executionControl", "host"),
  encryption: sections("kernel", "encryption", "approvals", "receipts", "capabilities"),
  memory: sections("kernel", "memory", "capabilities", "approvals", "receipts"),
  scratchpad: sections("kernel", "execution", "receipts"),
  worklog: sections("kernel", "worklog", "receipts"),
  approvals: sections("kernel", "approvals", "receipts", "policy", "resourceAudience", "encryption"),
  // Both Forge observation facets are deliberately absent from the general skills diet.
  // Canonical core overrides add the bounded window for evaluation and full history only for
  // aggregation.
  skills: sections("kernel", "skills", "skillUsage", "goals", "memory", "receipts", "versionLedger", "capabilities", "workspace"),
  connectors: sections("kernel", "capabilities", "workspace", "receipts", "resourceAudience"),
  handoffs: sections("kernel", "handoffs", "receipts", "resourceAudience"),
  sharing: sections("kernel", "resourceAudience", "receipts", "handoffs", "workspace"),
  "war-room": sections("kernel", "execution", "executionEvents", "receipts"),
  triggers: sections("kernel", "execution", "executionControl", "executionEvents", "receipts", "capabilities"),
  admin: sections("kernel"),
  health: sections(...CONTEXT_READ_WITH_EXECUTION_CONTROL, "metrics", "operations", "executionEvents", "versionLedger", "agentLifecycle", "encryption"),
  lifecycle: sections("kernel", "approvals", "receipts", "execution", "executionControl", "executionEvents", "policy", "host"),
  elevation: sections("kernel", "workspace", "agentLifecycle", "receipts", "approvals", "policy")
};

/**
 * Per-tool store-facet diet for the pre-handler hydrate in materializeTool.
 *
 * The MCP runtime store is a LONG-LIVED singleton (unlike the CLI's
 * fresh-per-process store) and refresh() merges non-destructively: a facet that
 * is not selected keeps whatever rows the last refresh left, it is never wiped.
 * Canonical core tool diets are reused when available; every other registered
 * tool receives a conservative domain diet. Unknown future names receive a
 * CONTEXT_READ-shaped fallback plus executionControl, never a full refresh.
 *
 * Why each scoped facet is load-bearing:
 * - kernel is always re-read by refresh() regardless of sections (scope rows,
 *   actors, members, resource permissions) — listed for legibility only.
 * - governance carries the receipt hash chain: every appendReceipt computes
 *   previousReceiptHash/sequence from the hydrated receipts window, and
 *   approval idempotency scans the hydrated approvals. Every tool that writes
 *   a receipt or approval MUST select governance.
 * - execution carries the war-room window: emitWarRoomEvent dedupes by
 *   idempotencyKey and computes the provisional sequence from the in-memory
 *   warRoomEvents. On this long-lived store a stale window would re-emit
 *   deduped events, so every hook event that can materialize war-room lanes
 *   selects execution (this is the one deliberate difference from the CLI's
 *   harnessRefreshSections, whose fresh-per-process store never had a window
 *   to go stale).
 * - capabilities is the tool catalog + bindings + trust presets the policy
 *   classifier resolves tools against.
 * - host is the harness profile posture + hook-event audit trail.
 */
export function mcpToolRefreshSections(
  toolName: string,
  input?: Record<string, unknown>
): HubStoreHydrationFacetName[] | undefined {
  if (toolName === "hub_load_sources") {
    return resolveSourceLoadReadRequirements(input?.kinds, DOMAIN_REFRESH_SECTIONS.workflows).sections;
  }
  switch (toolName) {
    // Lifecycle status joins existing growth samples with the terminal ledger. No other lifecycle
    // verb needs the metrics facet, and reading status must never capture a new cost snapshot.
    case "hub_lifecycle_status":
      return sections("kernel", "approvals", "receipts", "executionControl", "metrics");
    // Identity/registry reads: actor + access resolution live entirely in kernel.
    case "hub_create_hub_token":
    case "hub_identify_agent":
    case "hub_list_agents":
    case "hub_load_tools":
      return ["kernel"];
    // Context-bundle tools delegate their declared frame/bootstrap read to getContextAsync.
    // A full wrapper hydrate here would be
    // a second back-to-back full refresh on the most user-visible calls.
    // Precondition (verified per handler): nothing reads the snapshot between
    // the wrapper hydrate and getRuntimeContext* — auth is store-free and every
    // snapshot()/appendReceipt read happens after the internal refresh. NOT
    // safe for hub_resolve_crew_context, which uses the sync getContext (no
    // internal refresh) and therefore stays on the full wrapper refresh.
    case "hub_session_start":
    case "hub_get_context_frame":
    case "hub_get_context":
      return contextReadPreflightOptions().sections;
    case "hub_read_context_resource":
      return typeof input?.uri === "string"
        ? resolveContextReadRequirements({ mode: "resource", rel: parseContextFrameResourceUri(input.uri).rel.rel }).sections
        : contextReadPreflightOptions().sections;
    // Governance ledger reads/writes: approvals + hash-chained receipts.
    case "hub_request_approval":
    case "hub_list_pending_approvals":
    case "hub_find_receipt":
    case "hub_record_receipt":
    case "hub_record_enrichment_feedback":
    case "hub_get_tuning":
      return ["kernel", "governance"];
    // Pure policy preview: tool catalog + trust presets + governance bundle. Writes nothing.
    case "hub_simulate_policy":
      return ["kernel", "capabilities", "governance"];
    // Presence + pull-inbox: open handoffs (knowledge), waiting tasks and
    // war-room replay (execution). Pure read; persists nothing.
    case "hub_agent_heartbeat":
      return ["kernel", "knowledge", "execution"];
    // Read-only tools-domain handlers have narrower, audited field dependencies
    // than the domain default shared with approval/receipt writers. Keep audience
    // and host posture facets explicit: dropping either fails open or reports stale
    // enforcement state.
    case "hub_list_tools":
      return sections("kernel", "capabilities", "resourceAudience");
    case "hub_get_active_mode":
    case "hub_list_modes":
      return sections("kernel", "capabilities", "host");
    case "hub_list_extension_catalog":
    case "hub_check_extension_readiness":
    case "hub_acp_descriptor":
      return sections("kernel", "capabilities");
    // Keep stdio on the same GOVERNED_TOOL diet as the HTTP tunnel. Core owns
    // this list so policy/enrichment facet changes cannot drift by surface.
    case "hub_invoke_tool":
      return hydrationSectionsForMcpTool(toolName, input);
    case "hub_invoke_host_command":
      return ["kernel", "capabilities", "approvals", "receipts", "policy", "resourceAudience", "executionControl", "host", "encryption"];
    case "hub_hook_event":
      return hookEventRefreshSections(input?.eventName);
    default: {
      const canonical = hydrationSectionsForMcpTool(toolName, input);
      if (canonical) return [...canonical];
      const domain = HUB_TOOL_DOMAIN_MAP[toolName];
      return domain ? [...DOMAIN_REFRESH_SECTIONS[domain]] : [...CONTEXT_READ_WITH_EXECUTION_CONTROL];
    }
  }
}

/**
 * hub_hook_event diet, keyed by the harness event name. Mirrors the CLI's
 * harnessRefreshSections tiers (apps/cli/src/harness-sections.ts) plus
 * execution, because the MCP handler always persists with
 * materializeWarRoom: true (see the execution note above). Lifecycle events
 * SessionStart still compiles the full context bundle. UserPromptSubmit is a
 * cheap staleness check plus right-time skill hints and therefore scopes to
 * session/governance/knowledge/host plus execution for the MCP war-room window.
 * Lifecycle/compact events reuse core's bounded diets and add execution for
 * MCP war-room materialization. Unknown events use a conservative bounded tier.
 */
function hookEventRefreshSections(eventName: unknown): HubStoreHydrationFacetName[] | undefined {
  switch (eventName) {
    case "PreToolUse":
    case "PermissionRequest":
    case "PostToolUse":
      return ["kernel", "capabilities", "governance", "host", "execution"];
    case "SubagentStart":
    case "SubagentStop":
      return ["kernel", "governance", "host", "execution"];
    case "UserPromptSubmit":
      return ["kernel", "governance", "knowledge", "host", "execution"];
    default: {
      const canonical = hydrationSectionsForMcpTool("hub_hook_event", {
        ...(typeof eventName === "string" ? { eventName } : {})
      });
      return canonical
        ? sections(...canonical, "execution")
        : ["kernel", "governance", "host", "execution", "executionControl"];
    }
  }
}
