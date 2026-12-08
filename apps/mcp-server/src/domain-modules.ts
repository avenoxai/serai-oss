// Phase 2 (Context Economics) finding #12 — defer DOMAIN MODULE import, not just tool
// activation.
//
// The tool-loader already defers callable tool activation behind hub_load_tools(domain),
// but the previous index.ts still imported all 21 tools/*.ts modules and called all 21
// registerXxxTools() at process startup — paying the parse/evaluate/closure-build cost of every
// one of the ~116 tools up front. Here each domain maps to a DYNAMIC import of exactly one
// module, so startup imports only the bootstrap-bearing domains and every other domain is
// imported the first time hub_load_tools(domain) asks for it.

import type { HubToolDomain } from "./tool-domains.js";

// One dynamic import per domain. Static import() string literals keep the module graph
// statically analyzable for the bundler/loader while still deferring evaluation.
const DOMAIN_MODULE_LOADERS: Record<HubToolDomain, () => Promise<() => void>> = {
  context: async () => (await import("./tools/context.js")).registerContextTools,
  runs: async () => (await import("./tools/runs.js")).registerRunsTools,
  documents: async () => (await import("./tools/documents.js")).registerDocumentsTools,
  souls: async () => (await import("./tools/souls.js")).registerSoulsTools,
  crew: async () => (await import("./tools/crew.js")).registerCrewTools,
  goals: async () => (await import("./tools/goals.js")).registerGoalsTools,
  coach: async () => (await import("./tools/coach.js")).registerCoachTools,
  tools: async () => (await import("./tools/tools.js")).registerToolsTools,
  agents: async () => (await import("./tools/agents.js")).registerAgentsTools,
  templates: async () => (await import("./tools/templates.js")).registerTemplatesTools,
  versions: async () => (await import("./tools/versions.js")).registerVersionsTools,
  workflows: async () => (await import("./tools/workflows.js")).registerWorkflowsTools,
  operations: async () => (await import("./tools/operations.js")).registerOperationsTools,
  invocations: async () => (await import("./tools/invocations.js")).registerInvocationsTools,
  encryption: async () => (await import("./tools/encryption.js")).registerEncryptionTools,
  memory: async () => (await import("./tools/memory.js")).registerMemoryTools,
  scratchpad: async () => (await import("./tools/scratchpad.js")).registerScratchpadTools,
  worklog: async () => (await import("./tools/worklog.js")).registerWorklogTools,
  approvals: async () => (await import("./tools/approvals.js")).registerApprovalsTools,
  skills: async () => (await import("./tools/skills.js")).registerSkillsTools,
  connectors: async () => (await import("./tools/connectors.js")).registerConnectorsTools,
  handoffs: async () => (await import("./tools/handoffs.js")).registerHandoffsTools,
  sharing: async () => (await import("./tools/sharing.js")).registerSharingTools,
  "war-room": async () => (await import("./tools/war-room.js")).registerWarRoomTools,
  triggers: async () => (await import("./tools/triggers.js")).registerTriggersTools,
  admin: async () => (await import("./tools/admin.js")).registerAdminTools,
  health: async () => (await import("./tools/health.js")).registerHealthTools,
  lifecycle: async () => (await import("./tools/lifecycle.js")).registerLifecycleTools,
  elevation: async () => (await import("./tools/elevation.js")).registerElevationTools
};

// Domains whose modules carry one of the BOOTSTRAP_TOOLS. The cardinality is deliberately NOT
// restated in prose here — `BOOTSTRAP_TOOLS.size` (tool-domains.ts) is the only count, because
// the literal that used to sit in this sentence drifted away from the set (W-41-12) and a
// number nobody can execute is not documentation. These MUST be imported and
// registered before the transport connects so their bootstrap tools are in the first ListTools
// manifest. Each module also stashes its non-bootstrap tools in the loader for lazy
// activation without later ListTools mutation. (Mapping of bootstrap tool -> module:
//   context     -> hub_session_start, hub_get_context_frame, hub_hook_event
//   tools       -> hub_load_tools, hub_find_tools, hub_get_tool_schema, hub_call
//   agents      -> hub_identify_agent
//   invocations -> hub_invoke_tool
//   approvals   -> hub_request_approval
//   admin       -> hub_create_hub_token
//   skills      -> hub_skill            [autoskill-0912 W2])
export const BOOTSTRAP_DOMAINS: readonly HubToolDomain[] = [
  "context",
  "tools",
  "agents",
  "invocations",
  "approvals",
  "admin",
  "skills"
];

// Promise-memoized so concurrent callers share one import+register and it runs exactly once.
// registerXxxTools() is NOT idempotent (a second call re-registers the module's bootstrap tools
// and trips the SDK "already registered" throw), so this is the single registration gate. A
// failed import is evicted so a later call can retry.
const domainModulePromises = new Map<HubToolDomain, Promise<void>>();

// W-36-19: the IMPORT half is memoized separately from the REGISTER half. Startup can then pay
// every bootstrap module import concurrently (prefetchDomainModules) and still call register() in
// one caller-chosen deterministic order — registration order is what fixes the bytes of the first
// tools/list response an agent ever sees, so it must never fall out of import-resolution racing.
// Same eviction discipline as the registration map: a failed import is dropped so a later call
// retries instead of inheriting a permanently poisoned entry.
const domainModuleImports = new Map<HubToolDomain, Promise<() => void>>();

function importDomainModule(domain: HubToolDomain): Promise<() => void> {
  let pending = domainModuleImports.get(domain);
  if (!pending) {
    // Async IIFE (not a bare call) so an unknown domain's synchronous TypeError surfaces as a
    // rejection, exactly as it did when the loader call sat inside ensureDomainModule's IIFE.
    pending = (async () => DOMAIN_MODULE_LOADERS[domain]())();
    pending.catch(() => domainModuleImports.delete(domain));
    domainModuleImports.set(domain, pending);
  }
  return pending;
}

/**
 * Import the given domain modules CONCURRENTLY without registering any of them. Registration stays
 * with {@link ensureDomainModule} so the caller keeps ordering control. Rejects with the first
 * failing import, exactly as a sequential ensureDomainModule loop would.
 */
export function prefetchDomainModules(domains: readonly HubToolDomain[]): Promise<void> {
  return Promise.all(domains.map((domain) => importDomainModule(domain))).then(() => undefined);
}

export function ensureDomainModule(domain: HubToolDomain): Promise<void> {
  let pending = domainModulePromises.get(domain);
  if (!pending) {
    pending = (async () => {
      const register = await importDomainModule(domain);
      register();
    })();
    pending.catch(() => domainModulePromises.delete(domain));
    domainModulePromises.set(domain, pending);
  }
  return pending;
}

// Test/diagnostic view of which domain modules have been imported + registered so far.
export function loadedDomainModules(): HubToolDomain[] {
  return [...domainModulePromises.keys()];
}
